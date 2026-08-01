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
  type V2McpLocation,
} from "./mcp-v2.js"
import { parseBrowserPluginOptions } from "./options.js"
import { createBrowserTabSlot } from "./tab.js"

export type SharedBrowserPageV2 = BrowserSessionPage

export type SharedBrowserV2 = BrowserSessionSource & {
  readonly webSocketEndpoint: string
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
}

export type BrowserPluginV2Runtime = {
  browser: SharedBrowserV2
  page: SharedBrowserPageV2
  session: BrowserSession
  control: BrowserControlServer
  tab: BrowserTabState
  controller: BrowserTabController
  mcpNames: readonly string[]
  dispose: () => Promise<void>
}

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
}

export async function initializeBrowserPluginV2(
  context: Plugin.Context,
  dependencyOverrides: Partial<BrowserPluginV2Dependencies> = {},
): Promise<BrowserPluginV2Runtime> {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides }
  const options = parseBrowserPluginOptions(context.options)
  const location = dependencies.resolveMcpLocation(context)
  const unregister: Array<() => void> = []
  const attemptedMcpNames: string[] = []
  let browser: SharedBrowserV2 | undefined
  let page: SharedBrowserPageV2 | undefined
  let control: BrowserControlServer | undefined
  let session: BrowserSession | undefined
  let disposing: Promise<void> | undefined

  const unregisterAll = () => {
    for (const off of unregister.splice(0).reverse()) {
      try {
        off()
      } catch {}
    }
  }

  const dispose = () => {
    if (disposing) return disposing
    disposing = (async () => {
      unregisterAll()
      session?.dispose()
      const tasks: Promise<unknown>[] = []
      if (attemptedMcpNames.length) {
        tasks.push(
          removeWithin(
            dependencies.removeMcps,
            context,
            location,
            [...attemptedMcpNames],
            dependencies.mcpCleanupTimeoutMs,
          ),
        )
      }
      if (control) tasks.push(Promise.resolve().then(() => control?.close()))
      if (browser) tasks.push(Promise.resolve().then(() => browser?.close()))
      await Promise.allSettled(tasks)
    })()
    return disposing
  }

  try {
    await dependencies.assertMcpNamesAvailable(context, location, BROWSER_MCP_NAMES)
    browser = await dependencies.launchBrowser({
      executablePath: options.chromeExecutablePath,
      args: options.chromeArgs,
      userDataDirectory: options.userDataDirectory,
      managedCacheDirectory: options.managedCacheDirectory,
    })
    page = await browser.newPage({ url: options.url })
    session = createBrowserSession(browser, page, options.url)
    const tab = createBrowserTabState()
    unregister.push(
      session.subscribe((snapshot) => {
        const selected = snapshot.tabs.find((item) => item.targetId === snapshot.selectedTargetId)
        tab.setLoading(selected?.loading ?? false)
      }),
    )
    const controller = createBrowserTabController(tab, session, options.url)
    control = await dependencies.startControlServer(controller)
    const registrations = dependencies.registrations(browser.webSocketEndpoint, control, {
      nodeCommand: options.nodeCommand,
      npxCommand: options.npxCommand,
    })

    for (const registration of registrations) {
      dependencies.markMcpNameOwned(context, location, registration.name)
      attemptedMcpNames.push(registration.name)
      await dependencies.addMcp(context, location, registration)
    }

    unregister.push(context.ui.slot("app", dependencies.slotFactory(context, session, tab, controller)))
    return {
      browser,
      page,
      session,
      control,
      tab,
      controller,
      mcpNames: registrations.map((registration) => registration.name),
      dispose,
    }
  } catch (error) {
    await dispose()
    throw error
  }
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
