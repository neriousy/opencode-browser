import { describe, expect, test } from "bun:test"
import type { TuiPluginApi } from "@opencode-ai/plugin/v1/tui"
import type { ChromiumPageOptions } from "opentui-browser"
import { BROWSER_MODE, CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME } from "../src/constants.js"
import { initializeBrowserPlugin, type SharedBrowser } from "../src/plugin.js"

type Layer = {
  mode?: string
  bindings?: Array<{ key: string; cmd: string }>
  commands?: Array<{ name: string; slashName?: string }>
}

function fakePage() {
  return {
    targetId: "target-1",
    async startScreencast() {},
    async stopScreencast() {},
    async setViewport() {},
    async goto() {
      return {}
    },
    async reload() {},
    async goBack() {
      return true
    },
    async goForward() {
      return true
    },
    async stop() {},
    async dispatchKeyEvent() {},
    async insertText() {},
    async dispatchMouseEvent() {},
    async close() {},
  }
}

function fakeApi(
  events: string[],
  initialMcpStatus: Record<string, { status: string }> = {},
  options: { throwOnBrowserModeUnregister?: boolean } = {},
) {
  const layers: Layer[] = []
  const routes: Array<{ name: string }> = []
  const lifecycleCallbacks: Array<() => void | Promise<void>> = []
  const abort = new AbortController()
  let mcpStatus = initialMcpStatus
  const api = {
    client: {
      mcp: {
        async status() {
          return { data: mcpStatus }
        },
      },
    },
    route: {
      current: { name: "home" },
      navigate() {},
      register(items: Array<{ name: string }>) {
        routes.push(...items)
        events.push("route:register")
        return () => events.push("route:off")
      },
    },
    keymap: {
      registerLayer(layer: Layer) {
        layers.push(layer)
        events.push("keymap:register")
        return () => {
          events.push(layer.mode === BROWSER_MODE ? "keymap:mode:off" : "keymap:commands:off")
          if (options.throwOnBrowserModeUnregister && layer.mode === BROWSER_MODE) {
            throw new Error("injected unregister failure")
          }
        }
      },
    },
    lifecycle: {
      signal: abort.signal,
      onDispose(callback: () => void | Promise<void>) {
        lifecycleCallbacks.push(callback)
        events.push("lifecycle:register")
        return () => {
          const index = lifecycleCallbacks.indexOf(callback)
          if (index >= 0) lifecycleCallbacks.splice(index, 1)
        }
      },
    },
    ui: {
      dialog: { clear() {}, replace() {} },
      DialogPrompt() {
        return null
      },
    },
  } as unknown as TuiPluginApi
  return {
    api,
    layers,
    routes,
    lifecycleCallbacks,
    abort,
    setMcpStatus(value: Record<string, { status: string }>) {
      mcpStatus = value
    },
  }
}

function fakeBrowser(events: string[], pages: ChromiumPageOptions[]) {
  const page = fakePage()
  const browser: SharedBrowser = {
    webSocketEndpoint: "ws://127.0.0.1:9222/devtools/browser/browser-1",
    async newPage(options) {
      pages.push(options ?? {})
      events.push("page:new")
      return page
    },
    async close() {
      events.push("browser:close")
    },
  }
  return browser
}

describe("TUI plugin initialization", () => {
  test("eagerly registers the route, modern commands, and both fixed MCPs", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeApi(events)
    const added: string[] = []
    const disconnected: string[][] = []
    const runtime = await initializeBrowserPlugin(setup.api, undefined, {
      async launchBrowser() {
        expect(events).toContain("lifecycle:register")
        events.push("browser:launch")
        return fakeBrowser(events, pages)
      },
      async startControlServer() {
        events.push("control:start")
        return {
          endpoint: "http://127.0.0.1:1234/control",
          token: "secret",
          async close() {
            events.push("control:close")
          },
        }
      },
      routeFactory: () => () => null as never,
      async addMcp(_api, registration) {
        added.push(registration.name)
        events.push(`mcp:add:${registration.name}`)
      },
      async disconnectMcps(_api, names) {
        disconnected.push([...names])
        events.push("mcp:disconnect")
      },
    })

    expect(pages).toHaveLength(1)
    expect(pages[0]?.url).toContain("OpenCode%20Browser")
    expect(pages[0]?.url).not.toBe("about:blank")
    expect(added).toEqual([CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME])
    expect(setup.routes.map((route) => route.name)).toEqual(["browser"])
    const commands = setup.layers.flatMap((layer) => layer.commands ?? [])
    expect(commands.find((command) => command.name === "browser.show")?.slashName).toBe("browser")
    expect(commands.map((command) => command.name)).toContain("browser.location")
    expect(setup.layers.find((layer) => layer.mode === "opencode-browser")?.bindings).toEqual([
      { key: "ctrl+l", cmd: "browser.location" },
      { key: "ctrl+shift+b", cmd: "browser.hide" },
    ])

    await setup.lifecycleCallbacks[0]!()
    await runtime.dispose()
    expect(disconnected).toEqual([[CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME]])
    expect(events.filter((event) => event === "control:close")).toHaveLength(1)
    expect(events.filter((event) => event === "browser:close")).toHaveLength(1)
  })

  test("cleans all partial resources when an eager MCP registration fails", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeApi(events)
    const attempted: string[] = []
    const disconnected: string[][] = []

    await expect(
      initializeBrowserPlugin(setup.api, undefined, {
        launchBrowser: async () => fakeBrowser(events, pages),
        async startControlServer() {
          return {
            endpoint: "http://127.0.0.1:1234/control",
            token: "secret",
            async close() {
              events.push("control:close")
            },
          }
        },
        routeFactory: () => () => null as never,
        async addMcp(_api, registration) {
          attempted.push(registration.name)
          if (registration.name === DEVTOOLS_MCP_NAME) throw new Error("injected MCP failure")
        },
        async disconnectMcps(_api, names) {
          disconnected.push([...names])
        },
      }),
    ).rejects.toThrow("injected MCP failure")

    expect(attempted).toEqual([CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME])
    expect(disconnected).toEqual([[CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME]])
    expect(events).toContain("control:close")
    expect(events).toContain("browser:close")
    expect(setup.routes).toEqual([])
    expect(setup.lifecycleCallbacks).toEqual([])
  })

  test("disposal requested during launch closes the late browser", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeApi(events)
    let release = (_browser: SharedBrowser) => {}
    let markLaunchStarted = () => {}
    const launchStarted = new Promise<void>((resolve) => {
      markLaunchStarted = resolve
    })
    const launching = new Promise<SharedBrowser>((resolve) => {
      release = resolve
    })
    const initialization = initializeBrowserPlugin(setup.api, undefined, {
      launchBrowser() {
        markLaunchStarted()
        return launching
      },
      routeFactory: () => () => null as never,
    })

    await launchStarted
    expect(setup.lifecycleCallbacks).toHaveLength(1)
    await setup.lifecycleCallbacks[0]!()
    release(fakeBrowser(events, pages))

    await expect(initialization).rejects.toThrow("disposed")
    expect(events).toContain("browser:close")
    expect(pages).toEqual([])
  })

  test("refuses to replace a pre-existing MCP and never disconnects it", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeApi(events, { [CONTROL_MCP_NAME]: { status: "connected" } })
    let launched = false
    let disconnected = false

    await expect(
      initializeBrowserPlugin(setup.api, undefined, {
        async launchBrowser() {
          launched = true
          return fakeBrowser(events, pages)
        },
        async disconnectMcps() {
          disconnected = true
        },
      }),
    ).rejects.toThrow(CONTROL_MCP_NAME)

    expect(launched).toBe(false)
    expect(disconnected).toBe(false)
    expect(setup.lifecycleCallbacks).toEqual([])
  })

  test("closes owned resources without waiting indefinitely for MCP disconnect", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeApi(events)
    const runtime = await initializeBrowserPlugin(setup.api, undefined, {
      launchBrowser: async () => fakeBrowser(events, pages),
      async startControlServer() {
        return {
          endpoint: "http://127.0.0.1:1234/control",
          token: "secret",
          async close() {
            events.push("control:close")
          },
        }
      },
      routeFactory: () => () => null as never,
      async addMcp() {},
      disconnectMcps: () => new Promise<void>(() => {}),
      mcpDisconnectTimeoutMs: 10,
    })

    const disposal = runtime.dispose()
    await Promise.resolve()
    expect(events).toContain("control:close")
    expect(events).toContain("browser:close")
    await disposal
  })

  test("continues disposal when a TUI unregister callback throws", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeApi(events, {}, { throwOnBrowserModeUnregister: true })
    const runtime = await initializeBrowserPlugin(setup.api, undefined, {
      launchBrowser: async () => fakeBrowser(events, pages),
      async startControlServer() {
        return {
          endpoint: "http://127.0.0.1:1234/control",
          token: "secret",
          async close() {
            events.push("control:close")
          },
        }
      },
      routeFactory: () => () => null as never,
      async addMcp() {},
      async disconnectMcps() {
        events.push("mcp:disconnect")
      },
    })

    await expect(runtime.dispose()).resolves.toBeUndefined()
    expect(events).toContain("keymap:mode:off")
    expect(events).toContain("keymap:commands:off")
    expect(events).toContain("route:off")
    expect(events).toContain("mcp:disconnect")
    expect(events).toContain("control:close")
    expect(events).toContain("browser:close")
  })

  test("manual disposal unregisters the host lifecycle callback", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeApi(events)
    const runtime = await initializeBrowserPlugin(setup.api, undefined, {
      launchBrowser: async () => fakeBrowser(events, pages),
      async startControlServer() {
        return {
          endpoint: "http://127.0.0.1:1234/control",
          token: "secret",
          async close() {},
        }
      },
      routeFactory: () => () => null as never,
      async addMcp() {},
      async disconnectMcps() {},
    })

    expect(setup.lifecycleCallbacks).toHaveLength(1)
    await runtime.dispose()
    expect(setup.lifecycleCallbacks).toEqual([])
  })
})
