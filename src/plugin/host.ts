import type { Plugin } from "@opencode-ai/plugin/tui"
import type { Slot } from "@opencode-ai/plugin/tui/context"
import { ElectronBrowser, type ElectronLaunchOptions } from "opentui-browser"
import { Electron as ElectronService } from "opentui-browser/effect"
import { Context, Effect, Layer, Scope } from "effect"
import type { BrowserSession } from "../browser-session.js"
import type { BrowserTabController, BrowserTabState } from "../browser-tab.js"
import { MCP_DISCONNECT_TIMEOUT_MS } from "../constants.js"
import { startBrowserControlServer, type BrowserControlHandlers, type BrowserControlServer } from "../control.js"
import {
  addBrowserMcp,
  assertBrowserMcpNamesAvailable,
  browserMcpRegistrations,
  removeBrowserMcps,
  resolveBrowserMcpLocation,
  type McpLocation,
  type McpRegistration,
} from "../mcp.js"
import { parseBrowserPluginOptions, type BrowserPluginOptions } from "../options.js"
import { createBrowserTabSlot } from "../tab.js"
import { OperationError } from "./error.js"

export type SharedBrowserPage = import("../browser-session.js").BrowserSessionPage

export type SharedBrowser = import("../browser-session.js").BrowserSessionSource & {
  readonly webSocketEndpoint: string
  readonly closed?: boolean
  onDisconnect?: (listener: (error: Error) => void) => () => void
  close: () => void | Promise<void>
}

export type Dependencies = {
  launchBrowser: (options: ElectronLaunchOptions) => Promise<SharedBrowser>
  startControlServer: (handlers: BrowserControlHandlers) => Promise<BrowserControlServer>
  slotFactory: (
    context: Plugin.Context,
    session: BrowserSession,
    tab: BrowserTabState,
    controller: BrowserTabController,
  ) => Slot<"app">
  resolveMcpLocation: typeof resolveBrowserMcpLocation
  registrations: typeof browserMcpRegistrations
  assertMcpNamesAvailable: typeof assertBrowserMcpNamesAvailable
  addMcp: typeof addBrowserMcp
  removeMcps: typeof removeBrowserMcps
  mcpCleanupTimeoutMs: number
  recoveryMaxAttempts: number
  recoveryBackoffMs: number
}

export type ManagedBrowserRuntime = {
  readonly browser: SharedBrowser
  readonly newPage: (url: string) => Effect.Effect<SharedBrowserPage, OperationError>
}

export interface Interface {
  readonly context: Plugin.Context
  readonly dependencies: Dependencies
  readonly options: BrowserPluginOptions
  readonly location: McpLocation
  readonly acquireBrowserRuntime: Effect.Effect<ManagedBrowserRuntime, OperationError, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@opencode-browser/PluginHost") {}

export const DEFAULT_RECOVERY_MAX_ATTEMPTS = 3
export const DEFAULT_RECOVERY_BACKOFF_MS = 100

const defaults: Dependencies = {
  launchBrowser: (options) => ElectronBrowser.launch(options),
  startControlServer: startBrowserControlServer,
  slotFactory: createBrowserTabSlot,
  resolveMcpLocation: resolveBrowserMcpLocation,
  registrations: browserMcpRegistrations,
  assertMcpNamesAvailable: assertBrowserMcpNamesAvailable,
  addMcp: addBrowserMcp,
  removeMcps: removeBrowserMcps,
  mcpCleanupTimeoutMs: MCP_DISCONNECT_TIMEOUT_MS,
  recoveryMaxAttempts: DEFAULT_RECOVERY_MAX_ATTEMPTS,
  recoveryBackoffMs: DEFAULT_RECOVERY_BACKOFF_MS,
}

export function layer(context: Plugin.Context, overrides: Partial<Dependencies> = {}) {
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const dependencies = { ...defaults, ...overrides }
      const options = yield* syncOperation("Browser option parsing", () => parseBrowserPluginOptions(context.options))
      const location = yield* syncOperation("MCP location resolution", () => dependencies.resolveMcpLocation(context))
      yield* syncOperation("Recovery option validation", () => validateRecoveryOptions(dependencies))

      const launchOptions: ElectronLaunchOptions = {
        electronExecutablePath: options.electronExecutablePath,
        userDataDirectory: options.userDataDirectory,
        frameRate: options.frameRate,
      }

      const acquireBrowserRuntime =
        overrides.launchBrowser === undefined
          ? acquireFromElectronService(launchOptions)
          : acquireFromAdapter(dependencies.launchBrowser, launchOptions)

      return Service.of({ context, dependencies, options, location, acquireBrowserRuntime })
    }),
  )
}

export function operation<A>(name: string, run: () => PromiseLike<A>): Effect.Effect<A, OperationError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => new OperationError({ operation: name, cause }),
  })
}

export function syncOperation<A>(name: string, run: () => A): Effect.Effect<A, OperationError> {
  return Effect.try({
    try: run,
    catch: (cause) => new OperationError({ operation: name, cause }),
  })
}

function acquireFromElectronService(
  launchOptions: ElectronLaunchOptions,
): Effect.Effect<ManagedBrowserRuntime, OperationError, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Scope.Scope
    const electronContext = yield* Layer.buildWithScope(ElectronService.layer(launchOptions), scope).pipe(
      Effect.mapError((cause) => new OperationError({ operation: "Electron launch", cause })),
    )
    const electron = Context.get(electronContext, ElectronService.Service)
    return {
      browser: electron.browser,
      newPage: (url) =>
        electron
          .newPage({ url })
          .pipe(Effect.mapError((cause) => new OperationError({ operation: "Initial page creation", cause }))),
    }
  })
}

function acquireFromAdapter(
  launchBrowser: Dependencies["launchBrowser"],
  launchOptions: ElectronLaunchOptions,
): Effect.Effect<ManagedBrowserRuntime, OperationError, Scope.Scope> {
  return Effect.acquireRelease(
    operation("Electron launch", () => launchBrowser(launchOptions)),
    (browser) => operation("Electron close", async () => browser.close()).pipe(Effect.ignore),
  ).pipe(
    Effect.map((browser) => ({
      browser,
      newPage: (url: string) => lateClosingPageOperation(browser, url),
    })),
  )
}

function lateClosingPageOperation(
  browser: SharedBrowser,
  url: string,
): Effect.Effect<SharedBrowserPage, OperationError> {
  return Effect.tryPromise({
    try: (signal) => {
      const pending = Promise.resolve().then(() => browser.newPage({ url }))
      const closeLatePage = () => {
        void pending.then((page) => page.close()).catch(() => {})
      }
      if (signal.aborted) closeLatePage()
      else signal.addEventListener("abort", closeLatePage, { once: true })
      return pending
    },
    catch: (cause) => new OperationError({ operation: "Initial page creation", cause }),
  })
}

function validateRecoveryOptions(dependencies: Dependencies) {
  if (!Number.isSafeInteger(dependencies.recoveryMaxAttempts) || dependencies.recoveryMaxAttempts <= 0) {
    throw new RangeError("recoveryMaxAttempts must be a positive integer")
  }
  if (!Number.isSafeInteger(dependencies.recoveryBackoffMs) || dependencies.recoveryBackoffMs < 0) {
    throw new RangeError("recoveryBackoffMs must be a non-negative integer")
  }
  if (!Number.isSafeInteger(dependencies.mcpCleanupTimeoutMs) || dependencies.mcpCleanupTimeoutMs <= 0) {
    throw new RangeError("mcpCleanupTimeoutMs must be positive")
  }
}

export function registrationSignature(registration: McpRegistration) {
  return JSON.stringify(registration.config)
}
