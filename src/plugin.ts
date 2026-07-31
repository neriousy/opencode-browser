import type { PluginOptions } from "@opencode-ai/plugin"
import type { TuiPluginApi, TuiRouteDefinition } from "@opencode-ai/plugin/tui"
import {
  ChromiumBrowser,
  normalizeBrowserUrl,
  type BrowserPage,
  type ChromiumLaunchOptions,
  type ChromiumPageOptions,
} from "opentui-browser"
import { createBrowserController, type ControlledBrowserPage } from "./browser-controller.js"
import {
  BROWSER_MCP_NAMES,
  BROWSER_MODE,
  BROWSER_ROUTE,
  DEFAULT_BROWSER_URL,
  MCP_DISCONNECT_TIMEOUT_MS,
} from "./constants.js"
import { startBrowserControlServer, type BrowserControlHandlers, type BrowserControlServer } from "./control.js"
import {
  addBrowserMcp,
  assertBrowserMcpNamesAvailable,
  browserMcpRegistrations,
  disconnectBrowserMcps,
  markBrowserMcpNameOwned,
} from "./mcp.js"
import { createBrowserRoute } from "./route.js"

type SharedBrowserPage = BrowserPage & ControlledBrowserPage

export type SharedBrowser = {
  readonly webSocketEndpoint: string
  newPage: (options?: ChromiumPageOptions) => Promise<SharedBrowserPage>
  close: () => void | Promise<void>
}

export type BrowserPluginDependencies = {
  launchBrowser: (options: ChromiumLaunchOptions) => Promise<SharedBrowser>
  startControlServer: (handlers: BrowserControlHandlers) => Promise<BrowserControlServer>
  routeFactory: (api: TuiPluginApi, page: BrowserPage) => TuiRouteDefinition["render"]
  registrations: typeof browserMcpRegistrations
  addMcp: typeof addBrowserMcp
  disconnectMcps: typeof disconnectBrowserMcps
  mcpDisconnectTimeoutMs: number
}

export type BrowserPluginRuntime = {
  browser: SharedBrowser
  page: SharedBrowserPage
  control: BrowserControlServer
  mcpNames: readonly string[]
  dispose: () => Promise<void>
}

const defaultDependencies: BrowserPluginDependencies = {
  launchBrowser: (options) => ChromiumBrowser.launch(options),
  startControlServer: startBrowserControlServer,
  routeFactory: createBrowserRoute,
  registrations: browserMcpRegistrations,
  addMcp: addBrowserMcp,
  disconnectMcps: disconnectBrowserMcps,
  mcpDisconnectTimeoutMs: MCP_DISCONNECT_TIMEOUT_MS,
}

export async function initializeBrowserPlugin(
  api: TuiPluginApi,
  input: PluginOptions | undefined,
  dependencyOverrides: Partial<BrowserPluginDependencies> = {},
): Promise<BrowserPluginRuntime> {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides }
  const options = parseOptions(input)
  const unregister: Array<() => void> = []
  const attemptedMcpNames: string[] = []
  let browser: SharedBrowser | undefined
  let page: SharedBrowserPage | undefined
  let control: BrowserControlServer | undefined
  let disposing: Promise<void> | undefined
  let shutdownRequested = api.lifecycle.signal.aborted
  let removeAbortListener = () => {}
  let unregisterLifecycle = () => {}

  const unregisterFromLifecycle = () => {
    const off = unregisterLifecycle
    unregisterLifecycle = () => {}
    try {
      off()
    } catch {}
  }

  const unregisterAll = () => {
    for (const off of unregister.splice(0).reverse()) {
      try {
        off()
      } catch {}
    }
  }

  const cleanupOwnedResources = async () => {
    unregisterAll()
    const tasks: Promise<unknown>[] = []
    if (attemptedMcpNames.length) {
      tasks.push(
        disconnectWithin(dependencies.disconnectMcps, api, [...attemptedMcpNames], dependencies.mcpDisconnectTimeoutMs),
      )
    }
    if (control) tasks.push(Promise.resolve().then(() => control?.close()))
    if (browser) tasks.push(Promise.resolve().then(() => browser?.close()))
    await Promise.allSettled(tasks)
  }

  const dispose = () => {
    shutdownRequested = true
    if (disposing) return disposing
    disposing = (async () => {
      removeAbortListener()
      unregisterFromLifecycle()
      await cleanupOwnedResources()
    })()
    return disposing
  }
  const onAbort = () => void dispose()
  api.lifecycle.signal.addEventListener("abort", onAbort, { once: true })
  removeAbortListener = () => api.lifecycle.signal.removeEventListener("abort", onAbort)
  unregisterLifecycle = api.lifecycle.onDispose(dispose)
  const ensureActive = () => {
    if (shutdownRequested || api.lifecycle.signal.aborted) throw new Error("Browser plugin initialization was disposed")
  }

  try {
    ensureActive()
    await assertBrowserMcpNamesAvailable(api, BROWSER_MCP_NAMES)
    ensureActive()
    browser = await dependencies.launchBrowser({
      executablePath: options.chromeExecutablePath,
      args: options.chromeArgs,
    })
    ensureActive()
    page = await browser.newPage({ url: options.url })
    ensureActive()
    const controller = createBrowserController(api.route, page, options.url)
    control = await dependencies.startControlServer(controller)
    ensureActive()
    const registrations = dependencies.registrations(browser.webSocketEndpoint, control, {
      nodeCommand: options.nodeCommand,
      npxCommand: options.npxCommand,
    })

    for (const registration of registrations) {
      markBrowserMcpNameOwned(api, registration.name)
      attemptedMcpNames.push(registration.name)
      await dependencies.addMcp(api, registration)
      ensureActive()
    }

    unregister.push(
      api.route.register([
        {
          name: BROWSER_ROUTE,
          render: dependencies.routeFactory(api, page),
        },
      ]),
    )
    unregister.push(registerCommands(api, controller))
    unregister.push(
      api.keymap.registerLayer({
        mode: BROWSER_MODE,
        bindings: [
          { key: "ctrl+l", cmd: "browser.location" },
          { key: "ctrl+shift+b", cmd: "browser.hide" },
        ],
      }),
    )

    return {
      browser,
      page,
      control,
      mcpNames: registrations.map((registration) => registration.name),
      dispose,
    }
  } catch (error) {
    shutdownRequested = true
    removeAbortListener()
    unregisterFromLifecycle()
    await cleanupOwnedResources()
    throw error
  }
}

async function disconnectWithin(
  disconnect: BrowserPluginDependencies["disconnectMcps"],
  api: TuiPluginApi,
  names: readonly string[],
  timeoutMs: number,
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new RangeError("mcpDisconnectTimeoutMs must be positive")
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const operation = Promise.resolve(disconnect(api, names, abort.signal)).catch(() => {})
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

function registerCommands(api: TuiPluginApi, controller: BrowserControlHandlers) {
  return api.keymap.registerLayer({
    commands: [
      {
        name: "browser.show",
        title: "Open browser",
        desc: "Show the shared Chromium page",
        category: "Browser",
        namespace: "palette",
        slashName: "browser",
        run() {
          controller.show()
          api.ui.dialog.clear()
        },
      },
      {
        name: "browser.location",
        title: "Open browser location",
        desc: "Navigate the shared Chromium page",
        category: "Browser",
        namespace: "palette",
        run() {
          api.ui.dialog.replace(() =>
            api.ui.DialogPrompt({
              title: "Open browser location",
              placeholder: "https://example.com",
              onConfirm(value) {
                void Promise.resolve(controller.open(value)).then(
                  () => api.ui.dialog.clear(),
                  (error: unknown) => {
                    api.ui.toast({
                      variant: "error",
                      title: "Navigation failed",
                      message: error instanceof Error ? error.message : String(error),
                    })
                  },
                )
              },
              onCancel() {
                api.ui.dialog.clear()
              },
            }),
          )
        },
      },
      {
        name: "browser.hide",
        title: "Hide browser",
        desc: "Return to the previous OpenCode route",
        category: "Browser",
        namespace: "palette",
        run() {
          controller.hide()
          api.ui.dialog.clear()
        },
      },
    ],
  })
}

type BrowserPluginOptions = {
  url: string
  chromeExecutablePath?: string
  chromeArgs?: string[]
  nodeCommand?: string
  npxCommand?: string
}

function parseOptions(input: PluginOptions | undefined): BrowserPluginOptions {
  const url = input?.url === undefined ? DEFAULT_BROWSER_URL : configuredUrl(input.url)
  return {
    url,
    chromeExecutablePath: optionalString(input?.chromeExecutablePath, "chromeExecutablePath"),
    chromeArgs: optionalStringArray(input?.chromeArgs, "chromeArgs"),
    nodeCommand: optionalString(input?.nodeCommand, "nodeCommand"),
    npxCommand: optionalString(input?.npxCommand, "npxCommand"),
  }
}

function configuredUrl(value: unknown) {
  if (typeof value !== "string") throw new TypeError("Browser plugin option url must be a string")
  return normalizeBrowserUrl(value, ["http:", "https:"])
}

function optionalString(value: unknown, name: string) {
  if (value === undefined) return
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`Browser plugin option ${name} must be a non-empty string`)
  }
  return value
}

function optionalStringArray(value: unknown, name: string) {
  if (value === undefined) return
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new TypeError(`Browser plugin option ${name} must be an array of strings`)
  }
  return [...value]
}
