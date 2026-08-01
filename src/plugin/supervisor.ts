import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Scope, Semaphore } from "effect"
import type { BrowserControlHandlers, BrowserControlServer } from "../control.js"
import { BROWSER_MCP_NAMES } from "../constants.js"
import type { BrowserTabController } from "../browser-tab.js"
import type { McpRegistration } from "../mcp.js"
import { DisposedError, RecoveryCancelledError, RecoveryError, UnavailableError } from "./error.js"
import {
  layer as generationLayer,
  Service as Generation,
  type Interface as BrowserGeneration,
  type Intent,
} from "./generation.js"
import { operation, registrationSignature, Service as Host, syncOperation } from "./host.js"
import { acquireMcpRegistryLease, type McpRegistryLease } from "./mcp-lease.js"

type GenerationEntry = {
  readonly scope: Scope.Closeable
  readonly service: BrowserGeneration
}

type RecoveryState = {
  readonly gate: Deferred.Deferred<void, Error>
  fiber?: Fiber.Fiber<void, Error>
}

export interface Interface {
  readonly control: BrowserControlServer
  readonly mcpNames: readonly string[]
  readonly current: () => BrowserGeneration
  readonly generation: () => number
  readonly settleRecovery: Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode-browser/BrowserSupervisor") {}

const MAX_RECOVERY_BACKOFF_MS = 2_000

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const host = yield* Host
    const rootScope = yield* Scope.Scope
    const installedMcpSignatures = new Map<string, string>()
    const desiredMcpRegistrations = new Map<string, McpRegistration>()
    const attemptedMcpNames = new Set<string>()
    const pendingMcpAdds = new Map<Promise<void>, string>()
    const pendingMcpRemovals = new Map<Promise<void>, readonly string[]>()
    const uncertainMcpNames = new Set<string>()
    const recoveryLock = Semaphore.makeUnsafe(1)
    const shutdown = new AbortController()
    let active: GenerationEntry | undefined
    let building: GenerationEntry | undefined
    let control: BrowserControlServer | undefined
    let mcpNames: readonly string[] = []
    let nextGeneration = 0
    let lifecycle = 0
    let recoveryIntent: Intent = { url: host.options.url, open: false, active: false }
    let recoveryFailure: Error | undefined
    let recovery: RecoveryState | undefined
    let disposed = false
    let cleanupStarted = false
    let finalMcpRemovalStarted = false
    const definitivelyRemovedMcpNames = new Set<string>()
    let mcpLease: McpRegistryLease | undefined
    let mcpLeaseReadySettled = false
    let cleanupCompleted = false
    let resolveMcpLeaseReady!: (ready: boolean) => void
    let resolveCleanupCompleted!: () => void
    const mcpLeaseReady = new Promise<boolean>((resolve) => {
      resolveMcpLeaseReady = resolve
    })
    const cleanupCompletion = new Promise<void>((resolve) => {
      resolveCleanupCompleted = resolve
    })

    const settleMcpLeaseReady = (ready: boolean) => {
      if (mcpLeaseReadySettled) return
      mcpLeaseReadySettled = true
      resolveMcpLeaseReady(ready)
    }

    const ensureLifecycle = (expected: number) =>
      Effect.suspend(() =>
        disposed || lifecycle !== expected ? Effect.fail(new RecoveryCancelledError()) : Effect.void,
      )

    const closeGeneration = Effect.fn("BrowserGeneration.close")((entry: GenerationEntry) =>
      entry.service.deactivate.pipe(
        Effect.andThen(Scope.close(entry.scope, Exit.void)),
        Effect.catchCause(() => Effect.void),
      ),
    )

    const buildGeneration = Effect.fn("BrowserGeneration.build")(function* (intent: Intent) {
      const id = nextGeneration + 1
      const child = yield* Scope.fork(rootScope)
      const context = yield* Layer.buildWithScope(
        generationLayer({
          id,
          intent,
          onDisconnect: (generation, error) => {
            void Effect.runPromise(scheduleRecovery(generation, error)).catch(() => {})
          },
        }).pipe(Layer.provide(Layer.succeed(Host, host))),
        child,
      ).pipe(Effect.onError((cause) => Scope.close(child, Exit.failCause(cause))))
      nextGeneration = id
      return { scope: child, service: Context.get(context, Generation) } satisfies GenerationEntry
    })

    const requireControl = () => {
      if (!control) throw new Error("Browser control server is not available")
      return control
    }

    const registrationsFor = (generation: GenerationEntry) =>
      host.dependencies.registrations(generation.service.browser.webSocketEndpoint, requireControl(), {
        nodeCommand: host.options.nodeCommand,
      })

    const removeWithin = Effect.fn("BrowserPlugin.removeMcps")(function* (names: readonly string[]) {
      const abort = new AbortController()
      const request = Promise.resolve().then(() =>
        host.dependencies.removeMcps(host.context, host.location, names, abort.signal),
      )
      const settleRemoval = (definitive: boolean) => {
        pendingMcpRemovals.delete(tracked)
        for (const name of names) {
          void mcpLease
            ?.settleLateRemoval(name, definitive)
            .then((safe) => {
              if (!safe) uncertainMcpNames.add(name)
            })
            .catch(() => uncertainMcpNames.add(name))
        }
      }
      const tracked = request.then(
        () => settleRemoval(true),
        (error) => {
          settleRemoval(false)
          throw error
        },
      )
      pendingMcpRemovals.set(tracked, [...names])
      const removal = operation("MCP removal", () => tracked).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      )
      const deadline = Effect.sleep(host.dependencies.mcpCleanupTimeoutMs).pipe(
        Effect.tap(() => Effect.sync(() => abort.abort())),
        Effect.as(false),
      )
      return yield* Effect.raceFirst(removal, deadline)
    })

    const addMcp = Effect.fn("BrowserPlugin.addMcp")((registration: McpRegistration) => {
      const request = Promise.resolve().then(() =>
        host.dependencies.addMcp(host.context, host.location, registration, shutdown.signal),
      )
      const tracked = request.finally(() => {
        pendingMcpAdds.delete(tracked)
        if (!finalMcpRemovalStarted) return

        // An HTTP client can observe cancellation before OpenCode finishes the
        // registry mutation. Reap that ambiguous late completion after the
        // bounded synchronous cleanup has already returned.
        const remove = async () => {
          const definitive = await Effect.runPromise(removeWithin([registration.name]))
          if (!definitive) throw new Error(`Late cleanup for ${registration.name} was not definitive`)
        }
        void (mcpLease?.settleLateRegistration(registration.name, remove) ?? remove())
          .then((safe) => {
            if (safe === false) uncertainMcpNames.add(registration.name)
          })
          .catch(() => uncertainMcpNames.add(registration.name))
      })
      pendingMcpAdds.set(tracked, registration.name)
      return operation("MCP registration", () => tracked)
    })

    const settlePendingMcpAdds = Effect.fn("BrowserPlugin.settlePendingMcpAdds")(() => {
      const pending = [...pendingMcpAdds.keys()]
      if (pending.length === 0) return Effect.void
      return Effect.raceFirst(
        Effect.promise(() => Promise.allSettled(pending)).pipe(Effect.asVoid),
        Effect.sleep(host.dependencies.mcpCleanupTimeoutMs),
      )
    })

    const synchronizeMcps = Effect.fn("BrowserPlugin.synchronizeMcps")(function* (
      registrations: readonly McpRegistration[],
      generation: GenerationEntry,
      expectedLifecycle: number,
    ) {
      const nextNames = new Set(registrations.map((registration) => registration.name))
      const changed = new Set<string>()
      for (const [name, signature] of installedMcpSignatures) {
        const replacement = registrations.find((registration) => registration.name === name)
        if (!replacement || registrationSignature(replacement) !== signature) changed.add(name)
      }
      for (const registration of registrations) {
        if (installedMcpSignatures.get(registration.name) !== registrationSignature(registration)) {
          changed.add(registration.name)
        }
      }

      if (changed.size) {
        const ownedChanged = [...changed].filter(
          (name) => installedMcpSignatures.has(name) || attemptedMcpNames.has(name),
        )
        if (ownedChanged.length) {
          yield* removeWithin(ownedChanged)
          for (const name of ownedChanged) installedMcpSignatures.delete(name)
        }

        for (const registration of registrations) {
          if (!changed.has(registration.name)) continue
          yield* ensureLifecycle(expectedLifecycle)
          yield* generation.service.assertUsable
          attemptedMcpNames.add(registration.name)
          yield* addMcp(registration)
          installedMcpSignatures.set(registration.name, registrationSignature(registration))
        }
      }

      for (const name of [...installedMcpSignatures.keys()]) {
        if (!nextNames.has(name)) installedMcpSignatures.delete(name)
      }
      yield* generation.service.assertUsable
    })

    const installGeneration = Effect.fn("BrowserGeneration.install")(function* (
      generation: GenerationEntry,
      expectedLifecycle: number,
    ) {
      yield* ensureLifecycle(expectedLifecycle)
      yield* generation.service.assertUsable
      yield* generation.service.installSlot
      yield* generation.service.assertUsable
      yield* syncOperation("Browser control request cache reset", () => control?.resetRequestCache?.())
      active = generation
      building = undefined
      recoveryIntent = generation.service.intent()
      recoveryFailure = undefined
    })

    const recover = Effect.fn("BrowserSupervisor.recover")(function* (
      failedGeneration: number | undefined,
      reason: unknown,
      expectedLifecycle: number,
    ) {
      if (failedGeneration !== undefined) {
        const failed = active
        if (!failed || failed.service.id !== failedGeneration) return
        recoveryIntent = failed.service.intent()
        active = undefined
        yield* closeGeneration(failed)
      }
      if (disposed || lifecycle !== expectedLifecycle) return

      let lastError = reason
      for (let attempt = 0; attempt < host.dependencies.recoveryMaxAttempts; attempt += 1) {
        if (attempt > 0) {
          const delay = Math.min(host.dependencies.recoveryBackoffMs * 2 ** (attempt - 1), MAX_RECOVERY_BACKOFF_MS)
          yield* Effect.sleep(delay)
        }
        if (disposed || lifecycle !== expectedLifecycle) return

        let candidate: GenerationEntry | undefined
        const outcome = yield* Effect.gen(function* () {
          const next = yield* buildGeneration(recoveryIntent)
          candidate = next
          building = next
          const registrations = yield* syncOperation("Browser MCP registration construction", () =>
            registrationsFor(next),
          )
          for (const registration of registrations) desiredMcpRegistrations.set(registration.name, registration)
          yield* synchronizeMcps(registrations, next, expectedLifecycle)
          yield* installGeneration(next, expectedLifecycle)
        }).pipe(Effect.exit)
        if (Exit.isSuccess(outcome)) return

        lastError = Cause.squash(outcome.cause)
        if (candidate) {
          if (building === candidate) building = undefined
          yield* closeGeneration(candidate)
        }
        if (disposed || lifecycle !== expectedLifecycle || Cause.hasInterruptsOnly(outcome.cause)) return
      }
      const failure = new RecoveryError({ attempts: host.dependencies.recoveryMaxAttempts, cause: lastError })
      recoveryFailure = failure
      return yield* Effect.fail(failure)
    })

    function scheduleRecovery(
      failedGeneration?: number,
      reason: unknown = recoveryFailure,
    ): Effect.Effect<void, Error> {
      return Effect.gen(function* () {
        const allocation = yield* recoveryLock.withPermit(
          Effect.sync(() => {
            if (disposed) return { type: "disposed" as const }
            if (recovery) return { type: "existing" as const, recovery }
            if (failedGeneration !== undefined && active?.service.id !== failedGeneration) {
              return { type: "ignored" as const }
            }
            const state: RecoveryState = { gate: Deferred.makeUnsafe<void, Error>() }
            recovery = state
            return { type: "created" as const, recovery: state, expectedLifecycle: lifecycle }
          }),
        )

        if (allocation.type === "disposed") return yield* Effect.fail(new DisposedError())
        if (allocation.type === "ignored") return
        if (allocation.type === "created") {
          const state = allocation.recovery
          const work = recover(failedGeneration, reason, allocation.expectedLifecycle).pipe(
            Effect.onExit((exit) =>
              Deferred.done(state.gate, exit).pipe(
                Effect.andThen(
                  recoveryLock.withPermit(
                    Effect.sync(() => {
                      if (recovery === state) recovery = undefined
                    }),
                  ),
                ),
              ),
            ),
          )
          const fiber = yield* Effect.forkIn(work, rootScope, { startImmediately: true })
          yield* recoveryLock.withPermit(
            Effect.sync(() => {
              if (recovery === state) state.fiber = fiber
            }),
          )
        }
        return yield* Deferred.await(allocation.recovery.gate)
      })
    }

    const currentController = Effect.gen(function* () {
      if (!active) yield* scheduleRecovery(undefined, recoveryFailure)
      if (!active) return yield* Effect.fail(new UnavailableError({ cause: recoveryFailure }))
      return active.service.controller
    })

    const invokeController = <A>(name: string, invoke: (controller: BrowserTabController) => A | PromiseLike<A>) =>
      Effect.runPromise(
        currentController.pipe(Effect.flatMap((controller) => operation(name, async () => invoke(controller)))),
      )

    const stableControlHandlers: BrowserControlHandlers = {
      show: () => invokeController("Browser show command", (controller) => controller.show()),
      open: (url) => invokeController("Browser open command", (controller) => controller.open(url)),
      newTab: (url) => invokeController("Browser new-tab command", (controller) => controller.newTab(url)),
      selectTab: (tabId) => invokeController("Browser select-tab command", (controller) => controller.selectTab(tabId)),
      closeTab: (tabId) => invokeController("Browser close-tab command", (controller) => controller.closeTab(tabId)),
      hide: () => invokeController("Browser hide command", (controller) => controller.hide()),
      status: () => invokeController("Browser status command", (controller) => controller.status()),
    }

    const cleanup = Effect.uninterruptible(
      Effect.suspend(() => {
        if (cleanupStarted) return Effect.void
        cleanupStarted = true
        disposed = true
        lifecycle += 1
        shutdown.abort()
        const pending = recovery
        return Effect.gen(function* () {
          if (pending?.fiber) yield* Fiber.interrupt(pending.fiber)
          else if (pending) yield* Deferred.done(pending.gate, Exit.fail(new RecoveryCancelledError()))

          const generations = [...new Set([active, building].filter((entry): entry is GenerationEntry => !!entry))]
          active = undefined
          building = undefined
          for (const generation of generations) yield* generation.service.deactivate
          yield* Effect.all(generations.map(closeGeneration), { concurrency: "unbounded", discard: true })
          if (control) {
            yield* operation("Browser control server close", async () => control?.close()).pipe(Effect.ignore)
          }
          yield* settlePendingMcpAdds()
          finalMcpRemovalStarted = true
          const removalOutcomes = yield* Effect.all(
            [...attemptedMcpNames].map((name) =>
              removeWithin([name]).pipe(Effect.map((definitive) => [name, definitive] as const)),
            ),
            { concurrency: "unbounded" },
          )
          for (const [name, definitive] of removalOutcomes) {
            if (definitive) definitivelyRemovedMcpNames.add(name)
          }
        }).pipe(
          Effect.catchCause(() => Effect.void),
          Effect.ensuring(
            Effect.sync(() => {
              settleMcpLeaseReady(false)
              const takeoverNames = new Set(uncertainMcpNames)
              for (const name of attemptedMcpNames) {
                if (!definitivelyRemovedMcpNames.has(name)) takeoverNames.add(name)
              }
              for (const name of pendingMcpAdds.values()) takeoverNames.add(name)
              for (const names of pendingMcpRemovals.values()) {
                for (const name of names) takeoverNames.add(name)
              }
              mcpLease?.retire(takeoverNames)
              if (!cleanupCompleted) {
                cleanupCompleted = true
                resolveCleanupCompleted()
              }
            }),
          ),
        )
      }),
    )

    const reconcileCurrentMcp = async (name: string): Promise<boolean> => {
      const ready = await mcpLeaseReady
      if (!ready) return false
      if (disposed) {
        await cleanupCompletion
        return false
      }
      if (!mcpLease?.current()) return false
      const registration = desiredMcpRegistrations.get(name)
      if (!registration) return false

      for (let attempt = 0; attempt < host.dependencies.recoveryMaxAttempts; attempt += 1) {
        try {
          await Effect.runPromise(addMcp(registration))
          if (disposed || !mcpLease.current()) return false
          installedMcpSignatures.set(name, registrationSignature(registration))
          return true
        } catch {
          if (disposed) {
            await cleanupCompletion
            return false
          }
          if (attempt + 1 < host.dependencies.recoveryMaxAttempts) {
            const delay = Math.min(host.dependencies.recoveryBackoffMs * 2 ** attempt, MAX_RECOVERY_BACKOFF_MS)
            await Effect.runPromise(Effect.sleep(delay))
          }
        }
      }
      return false
    }

    mcpLease = yield* syncOperation("MCP registry lease acquisition", () =>
      acquireMcpRegistryLease(host.context.client, host.location, reconcileCurrentMcp),
    )
    for (const name of mcpLease.takeoverNames) attemptedMcpNames.add(name)

    const initialized = yield* Effect.gen(function* () {
      const namesToInspect = BROWSER_MCP_NAMES.filter((name) => !mcpLease?.takeoverNames.has(name))
      if (namesToInspect.length) {
        yield* operation("MCP name availability check", () =>
          host.dependencies.assertMcpNamesAvailable(host.context, host.location, namesToInspect),
        )
      }
      const expectedLifecycle = lifecycle
      const initial = yield* buildGeneration(recoveryIntent)
      building = initial
      control = yield* operation("Browser control server start", () =>
        host.dependencies.startControlServer(stableControlHandlers),
      )
      const registrations = yield* syncOperation("Browser MCP registration construction", () =>
        registrationsFor(initial),
      )
      for (const registration of registrations) desiredMcpRegistrations.set(registration.name, registration)
      yield* synchronizeMcps(registrations, initial, expectedLifecycle)
      mcpNames = registrations.map((registration) => registration.name)
      yield* installGeneration(initial, expectedLifecycle)
      for (const registration of registrations) attemptedMcpNames.add(registration.name)
    }).pipe(Effect.exit)

    if (Exit.isFailure(initialized)) {
      yield* cleanup
      return yield* Effect.failCause(initialized.cause)
    }
    settleMcpLeaseReady(true)
    yield* Effect.addFinalizer(() => cleanup)

    return Service.of({
      get control() {
        return requireControl()
      },
      get mcpNames() {
        return mcpNames
      },
      current() {
        if (!active) throw new UnavailableError({ cause: recoveryFailure })
        return active.service
      },
      generation: () => active?.service.id ?? 0,
      settleRecovery: Effect.suspend(() => {
        const pending = recovery
        if (pending) return Deferred.await(pending.gate)
        return recoveryFailure ? Effect.fail(recoveryFailure) : Effect.void
      }),
    })
  }),
)
