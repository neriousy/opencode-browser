import type { Plugin } from "@opencode-ai/plugin/tui"
import type { Slot } from "@opencode-ai/plugin/tui/context"
import { ChromiumBrowser, type ChromiumLaunchOptions } from "opentui-browser"
import {
  createBrowserSession,
  type BrowserSession,
  type BrowserSessionPage,
  type BrowserSessionSource,
} from "./browser-session.js"
import {
  createBrowserTabController,
  createBrowserTabState,
  type BrowserTabController,
  type BrowserTabState,
} from "./browser-tab.js"
import { BROWSER_MCP_NAMES, MCP_DISCONNECT_TIMEOUT_MS } from "./constants.js"
import { startBrowserControlServer, type BrowserControlHandlers, type BrowserControlServer } from "./control.js"
import {
  addBrowserMcpV2,
  assertBrowserMcpNamesAvailableV2,
  browserMcpRegistrationsV2,
  markBrowserMcpNameOwnedV2,
  removeBrowserMcpsV2,
  resolveBrowserMcpLocationV2,
  type V2McpRegistration,
  type V2McpLocation,
} from "./mcp-v2.js"
import { parseBrowserPluginOptions } from "./options.js"
import { createBrowserTabSlot } from "./tab.js"

export type SharedBrowserPageV2 = BrowserSessionPage

export type SharedBrowserV2 = BrowserSessionSource & {
  readonly webSocketEndpoint: string
  readonly closed?: boolean
  onDisconnect?: (listener: (error: Error) => void) => () => void
  close: () => void | Promise<void>
}

export type BrowserPluginV2Dependencies = {
  launchBrowser: (options: ChromiumLaunchOptions) => Promise<SharedBrowserV2>
  startControlServer: (handlers: BrowserControlHandlers) => Promise<BrowserControlServer>
  slotFactory: (
    context: Plugin.Context,
    session: BrowserSession,
    tab: BrowserTabState,
    controller: BrowserTabController,
  ) => Slot<"app">
  resolveMcpLocation: typeof resolveBrowserMcpLocationV2
  registrations: typeof browserMcpRegistrationsV2
  assertMcpNamesAvailable: typeof assertBrowserMcpNamesAvailableV2
  markMcpNameOwned: typeof markBrowserMcpNameOwnedV2
  addMcp: typeof addBrowserMcpV2
  removeMcps: typeof removeBrowserMcpsV2
  mcpCleanupTimeoutMs: number
  recoveryMaxAttempts: number
  recoveryBackoffMs: number
}

export type BrowserPluginV2Runtime = {
  browser: SharedBrowserV2
  page: SharedBrowserPageV2
  session: BrowserSession
  control: BrowserControlServer
  tab: BrowserTabState
  controller: BrowserTabController
  mcpNames: readonly string[]
  readonly generation: number
  settleRecovery: () => Promise<void>
  dispose: () => Promise<void>
}

type BrowserGeneration = {
  readonly id: number
  readonly browser: SharedBrowserV2
  readonly page: SharedBrowserPageV2
  readonly session: BrowserSession
  readonly tab: BrowserTabState
  readonly controller: BrowserTabController
  lastUrl: string
  disconnected?: Error
  offDisconnect?: () => void
  offSession?: () => void
  offSlot?: () => void
  deactivated: boolean
  closePromise?: Promise<void>
}

type BrowserGenerationIntent = {
  readonly url: string
  readonly open: boolean
  readonly active: boolean
}

const DEFAULT_RECOVERY_MAX_ATTEMPTS = 3
const DEFAULT_RECOVERY_BACKOFF_MS = 100
const MAX_RECOVERY_BACKOFF_MS = 2_000

const defaultDependencies: BrowserPluginV2Dependencies = {
  launchBrowser: (options) => ChromiumBrowser.launch(options),
  startControlServer: startBrowserControlServer,
  slotFactory: createBrowserTabSlot,
  resolveMcpLocation: resolveBrowserMcpLocationV2,
  registrations: browserMcpRegistrationsV2,
  assertMcpNamesAvailable: assertBrowserMcpNamesAvailableV2,
  markMcpNameOwned: markBrowserMcpNameOwnedV2,
  addMcp: addBrowserMcpV2,
  removeMcps: removeBrowserMcpsV2,
  mcpCleanupTimeoutMs: MCP_DISCONNECT_TIMEOUT_MS,
  recoveryMaxAttempts: DEFAULT_RECOVERY_MAX_ATTEMPTS,
  recoveryBackoffMs: DEFAULT_RECOVERY_BACKOFF_MS,
}

export async function initializeBrowserPluginV2(
  context: Plugin.Context,
  dependencyOverrides: Partial<BrowserPluginV2Dependencies> = {},
): Promise<BrowserPluginV2Runtime> {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides }
  const options = parseBrowserPluginOptions(context.options)
  const location = dependencies.resolveMcpLocation(context)
  if (!Number.isSafeInteger(dependencies.recoveryMaxAttempts) || dependencies.recoveryMaxAttempts <= 0) {
    throw new RangeError("recoveryMaxAttempts must be a positive integer")
  }
  if (!Number.isSafeInteger(dependencies.recoveryBackoffMs) || dependencies.recoveryBackoffMs < 0) {
    throw new RangeError("recoveryBackoffMs must be a non-negative integer")
  }
  const recoveryMaxAttempts = dependencies.recoveryMaxAttempts
  const recoveryBackoffMs = dependencies.recoveryBackoffMs
  const attemptedMcpNames = new Set<string>()
  const installedMcpSignatures = new Map<string, string>()
  const launchOptions: ChromiumLaunchOptions = {
    executablePath: options.chromeExecutablePath,
    args: options.chromeArgs,
    userDataDirectory: options.userDataDirectory,
    managedCacheDirectory: options.managedCacheDirectory,
  }
  const shutdown = new AbortController()
  let active: BrowserGeneration | undefined
  let building: BrowserGeneration | undefined
  let control: BrowserControlServer | undefined
  let mcpNames: readonly string[] = []
  let nextGeneration = 0
  let lifecycle = 0
  let recoveryIntent: BrowserGenerationIntent = { url: options.url, open: false, active: false }
  let recoveryError: unknown
  let recovery: Promise<void> | undefined
  let disposed = false
  let disposing: Promise<void> | undefined

  const deactivateGeneration = (generation: BrowserGeneration) => {
    if (generation.deactivated) return
    generation.deactivated = true
    for (const off of [generation.offSlot, generation.offDisconnect, generation.offSession]) {
      try {
        off?.()
      } catch {}
    }
    generation.offSlot = undefined
    generation.offDisconnect = undefined
    generation.offSession = undefined
    generation.tab.close()
    generation.session.dispose()
  }

  const closeGeneration = (generation: BrowserGeneration) => {
    return (generation.closePromise ??= Promise.resolve()
      .then(() => generation.browser.close())
      .then(() => {}))
  }

  const assertGenerationUsable = (generation: BrowserGeneration) => {
    if (generation.disconnected) throw generation.disconnected
    if (generation.browser.closed) throw new Error("Chromium disconnected while the browser generation was starting")
  }

  const startGeneration = async (
    intent: BrowserGenerationIntent,
    expectedLifecycle: number,
  ): Promise<BrowserGeneration> => {
    let browser: SharedBrowserV2 | undefined
    let generation: BrowserGeneration | undefined
    try {
      browser = await dependencies.launchBrowser(launchOptions)
      if (disposed || lifecycle !== expectedLifecycle) throw new BrowserRecoveryCancelledError()
      const page = await browser.newPage({ url: intent.url })
      if (disposed || lifecycle !== expectedLifecycle) throw new BrowserRecoveryCancelledError()
      const session = createBrowserSession(browser, page, options.url)
      const tab = createBrowserTabState()
      if (intent.open) {
        tab.show()
        if (!intent.active) tab.hide()
      }
      const controller = createBrowserTabController(tab, session, options.url)
      const created: BrowserGeneration = {
        id: ++nextGeneration,
        browser,
        page,
        session,
        tab,
        controller,
        lastUrl: page.url || intent.url,
        deactivated: false,
      }
      generation = created
      const updateTab = (snapshot: ReturnType<BrowserSession["snapshot"]>) => {
        const selected = snapshot.tabs.find((item) => item.targetId === snapshot.selectedTargetId)
        if (selected?.url) created.lastUrl = selected.url
        tab.setLoading(selected?.loading ?? false)
      }
      updateTab(session.snapshot())
      created.offSession = session.subscribe(updateTab)
      created.offDisconnect = browser.onDisconnect?.((error) => {
        created.disconnected = error
        if (active === created) void scheduleRecovery(created, error).catch(() => {})
      })
      assertGenerationUsable(created)
      building = created
      return created
    } catch (error) {
      if (generation) deactivateGeneration(generation)
      if (browser) {
        await Promise.resolve()
          .then(() => browser?.close())
          .catch(() => {})
      }
      throw error
    }
  }

  const registrationsFor = (generation: BrowserGeneration) =>
    dependencies.registrations(generation.browser.webSocketEndpoint, requireControl(control), {
      nodeCommand: options.nodeCommand,
      npxCommand: options.npxCommand,
    })

  const synchronizeMcps = async (
    registrations: readonly V2McpRegistration[],
    generation: BrowserGeneration,
    expectedLifecycle: number,
  ) => {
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
      // Retry removal after a timeout or failed replacement add. The external registry may still own a name even
      // when this process no longer has a confirmed signature for it.
      const ownedChanged = [...changed].filter(
        (name) => installedMcpSignatures.has(name) || attemptedMcpNames.has(name),
      )
      if (ownedChanged.length) {
        await removeWithin(dependencies.removeMcps, context, location, ownedChanged, dependencies.mcpCleanupTimeoutMs)
        for (const name of ownedChanged) installedMcpSignatures.delete(name)
      }

      for (const registration of registrations) {
        if (!changed.has(registration.name)) continue
        if (disposed || lifecycle !== expectedLifecycle) throw new BrowserRecoveryCancelledError()
        assertGenerationUsable(generation)
        dependencies.markMcpNameOwned(context, location, registration.name)
        attemptedMcpNames.add(registration.name)
        await dependencies.addMcp(context, location, registration, shutdown.signal)
        installedMcpSignatures.set(registration.name, registrationSignature(registration))
      }
    }

    for (const name of [...installedMcpSignatures.keys()]) {
      if (!nextNames.has(name)) installedMcpSignatures.delete(name)
    }
    assertGenerationUsable(generation)
  }

  const installGeneration = (generation: BrowserGeneration, expectedLifecycle: number) => {
    if (disposed || lifecycle !== expectedLifecycle) throw new BrowserRecoveryCancelledError()
    assertGenerationUsable(generation)
    generation.offSlot = context.ui.slot(
      "app",
      dependencies.slotFactory(context, generation.session, generation.tab, generation.controller),
    )
    assertGenerationUsable(generation)
    control?.resetRequestCache?.()
    active = generation
    building = undefined
    recoveryIntent = intentFrom(generation)
    recoveryError = undefined
  }

  const recover = async (failed: BrowserGeneration | undefined, reason: unknown, expectedLifecycle: number) => {
    if (failed) {
      if (active !== failed) return
      recoveryIntent = intentFrom(failed)
      active = undefined
      deactivateGeneration(failed)
      await closeGeneration(failed).catch(() => {})
    }
    if (disposed || lifecycle !== expectedLifecycle) return

    let lastError = reason
    for (let attempt = 0; attempt < recoveryMaxAttempts; attempt += 1) {
      if (attempt > 0) {
        const delayMs = Math.min(recoveryBackoffMs * 2 ** (attempt - 1), MAX_RECOVERY_BACKOFF_MS)
        await waitForRecovery(delayMs, shutdown.signal)
      }
      if (disposed || lifecycle !== expectedLifecycle) return

      let candidate: BrowserGeneration | undefined
      try {
        candidate = await startGeneration(recoveryIntent, expectedLifecycle)
        await synchronizeMcps(registrationsFor(candidate), candidate, expectedLifecycle)
        installGeneration(candidate, expectedLifecycle)
        return
      } catch (error) {
        lastError = error
        if (candidate) {
          if (building === candidate) building = undefined
          deactivateGeneration(candidate)
          await closeGeneration(candidate).catch(() => {})
        }
        if (error instanceof BrowserRecoveryCancelledError || disposed || lifecycle !== expectedLifecycle) return
      }
    }
    recoveryError = lastError
    throw new Error(`Failed to recover the browser after ${recoveryMaxAttempts} attempts: ${errorMessage(lastError)}`, {
      cause: lastError,
    })
  }

  function scheduleRecovery(failed?: BrowserGeneration, reason: unknown = recoveryError) {
    if (disposed) return Promise.reject(new Error("Browser plugin is disposed"))
    if (failed && active !== failed) return Promise.resolve()
    if (recovery) return recovery
    const expectedLifecycle = lifecycle
    const operation = recover(failed, reason, expectedLifecycle)
    const tracked = operation.finally(() => {
      if (recovery === tracked) recovery = undefined
    })
    recovery = tracked
    return tracked
  }

  const currentController = async () => {
    if (!active) await scheduleRecovery(undefined, recoveryError)
    if (!active) throw new Error(`Browser is unavailable: ${errorMessage(recoveryError)}`)
    return active.controller
  }

  const stableControlHandlers: BrowserControlHandlers = {
    show: async () => (await currentController()).show(),
    open: async (url) => (await currentController()).open(url),
    newTab: async (url) => (await currentController()).newTab(url),
    selectTab: async (targetId) => (await currentController()).selectTab(targetId),
    closeTab: async (targetId) => (await currentController()).closeTab(targetId),
    hide: async () => (await currentController()).hide(),
    status: async () => (await currentController()).status(),
  }

  const dispose = () => {
    if (disposing) return disposing
    disposed = true
    lifecycle += 1
    shutdown.abort()
    const generations = [...new Set([active, building].filter((value): value is BrowserGeneration => !!value))]
    active = undefined
    building = undefined
    for (const generation of generations) deactivateGeneration(generation)
    const pendingRecovery = recovery
    const tasks: Promise<unknown>[] = []
    if (control) tasks.push(Promise.resolve().then(() => control?.close()))
    for (const generation of generations) tasks.push(closeGeneration(generation))
    const synchronizationSettled =
      pendingRecovery?.then(
        () => {},
        () => {},
      ) ?? Promise.resolve()
    tasks.push(
      synchronizationSettled.then(() => {
        if (!attemptedMcpNames.size) return
        return removeWithin(
          dependencies.removeMcps,
          context,
          location,
          [...attemptedMcpNames],
          dependencies.mcpCleanupTimeoutMs,
        )
      }),
    )
    disposing = Promise.allSettled(tasks).then(() => {})
    return disposing
  }

  try {
    await dependencies.assertMcpNamesAvailable(context, location, BROWSER_MCP_NAMES)
    const expectedLifecycle = lifecycle
    const initial = await startGeneration(recoveryIntent, expectedLifecycle)
    control = await dependencies.startControlServer(stableControlHandlers)
    const registrations = registrationsFor(initial)
    await synchronizeMcps(registrations, initial, expectedLifecycle)
    mcpNames = registrations.map((registration) => registration.name)
    installGeneration(initial, expectedLifecycle)

    const requireActive = () => {
      if (!active) throw new Error(`Browser is recovering: ${errorMessage(recoveryError)}`)
      return active
    }

    for (const registration of registrations) {
      attemptedMcpNames.add(registration.name)
    }
    return {
      get browser() {
        return requireActive().browser
      },
      get page() {
        return requireActive().page
      },
      get session() {
        return requireActive().session
      },
      control,
      get tab() {
        return requireActive().tab
      },
      get controller() {
        return requireActive().controller
      },
      get generation() {
        return active?.id ?? 0
      },
      mcpNames,
      settleRecovery: async () => {
        while (recovery) await recovery
      },
      dispose,
    }
  } catch (error) {
    await dispose()
    throw error
  }
}

class BrowserRecoveryCancelledError extends Error {
  constructor() {
    super("Browser recovery was cancelled")
  }
}

function requireControl(control: BrowserControlServer | undefined) {
  if (!control) throw new Error("Browser control server is not available")
  return control
}

function intentFrom(generation: BrowserGeneration): BrowserGenerationIntent {
  const tab = generation.tab.snapshot()
  return {
    url: generation.lastUrl,
    open: tab.open,
    active: tab.active,
  }
}

function registrationSignature(registration: V2McpRegistration) {
  return JSON.stringify(registration.config)
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "unknown error"
}

async function waitForRecovery(delayMs: number, signal: AbortSignal) {
  if (signal.aborted) throw new BrowserRecoveryCancelledError()
  if (delayMs === 0) return
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new BrowserRecoveryCancelledError())
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, delayMs)
    if (typeof timer === "object" && "unref" in timer) timer.unref()
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

async function removeWithin(
  remove: BrowserPluginV2Dependencies["removeMcps"],
  context: Plugin.Context,
  location: V2McpLocation,
  names: readonly string[],
  timeoutMs: number,
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new RangeError("mcpCleanupTimeoutMs must be positive")
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const operation = Promise.resolve(remove(context, location, names, abort.signal)).catch(() => {})
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      abort.abort()
      resolve()
    }, timeoutMs)
    if (typeof timer === "object" && "unref" in timer) timer.unref()
  })
  try {
    await Promise.race([operation, deadline])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
