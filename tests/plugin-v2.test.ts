import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode-ai/plugin/tui"
import type { ChromiumPageOptions } from "opentui-browser"
import { CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME } from "../src/constants.js"
import { callBrowserControl, startBrowserControlServer } from "../src/control.js"
import { initializeBrowserPluginV2, type BrowserPluginV2Dependencies, type SharedBrowserV2 } from "../src/plugin-v2.js"

function fakePage(events?: string[], targetId = "target-1") {
  return {
    targetId,
    title: "Example",
    url: "https://example.com",
    loading: false,
    closed: false,
    async startScreencast() {},
    async stopScreencast() {},
    async setViewport() {},
    async goto() {
      return {}
    },
    async reload() {},
    async goBack() {
      return false
    },
    async goForward() {
      return false
    },
    async stop() {},
    async dispatchKeyEvent() {},
    async insertText() {},
    async dispatchMouseEvent() {},
    async close() {},
    onStateChange(listener: (state: { targetId: string; title: string; url: string; loading: boolean }) => void) {
      events?.push("page:state:subscribe")
      listener({ targetId, title: "Example", url: "https://example.com", loading: false })
      return () => {
        events?.push("page:state:off")
      }
    },
  }
}

type DisconnectableFakeBrowser = SharedBrowserV2 & {
  disconnect(error: Error): void
}

function fakeContext(events: string[], options: Record<string, unknown> = {}) {
  const slots: Array<() => unknown> = []
  const context = {
    options,
    location: { directory: "/workspace", workspaceID: "workspace-1" },
    ui: {
      slot(name: string, render: () => unknown) {
        expect(name).toBe("app")
        slots.push(render)
        events.push("slot:register")
        return () => events.push("slot:off")
      },
    },
  } as unknown as Plugin.Context
  return { context, slots }
}

function fakeBrowser(
  events: string[],
  pages: ChromiumPageOptions[],
  id = 1,
  closeBrowser: () => void | Promise<void> = () => {},
): DisconnectableFakeBrowser {
  const browserPages: ReturnType<typeof fakePage>[] = []
  const listeners = new Set<Parameters<SharedBrowserV2["onPageLifecycle"]>[0]>()
  const disconnectListeners = new Set<(error: Error) => void>()
  let pageNumber = 0
  return {
    webSocketEndpoint: `ws://127.0.0.1:9222/devtools/browser/browser-${id}`,
    get pages() {
      return browserPages
    },
    onPageLifecycle(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onDisconnect(listener) {
      disconnectListeners.add(listener)
      return () => disconnectListeners.delete(listener)
    },
    disconnect(error) {
      for (const listener of [...disconnectListeners]) listener(error)
    },
    async newPage(options) {
      pages.push(options ?? {})
      events.push("page:new")
      pageNumber += 1
      const page = fakePage(events, pageNumber === 1 ? `target-${id}` : `target-${id}-${pageNumber}`)
      browserPages.push(page)
      for (const listener of listeners) listener({ type: "created", page })
      return page
    },
    async close() {
      events.push("browser:close")
      await closeBrowser()
    },
  }
}

function dependencies(
  events: string[],
  pages: ChromiumPageOptions[],
  overrides: Partial<BrowserPluginV2Dependencies> = {},
): Partial<BrowserPluginV2Dependencies> {
  return {
    resolveMcpLocation: () => ({ directory: "/workspace", workspaceID: "workspace-1" }),
    async assertMcpNamesAvailable(_context, location, names) {
      events.push(`mcp:assert:${location.workspaceID}:${names.join(",")}`)
    },
    async launchBrowser(options) {
      events.push(
        `browser:launch:${options.executablePath ?? "default"}:${options.userDataDirectory ?? "temporary"}:${options.managedCacheDirectory ?? "default-cache"}`,
      )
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
    registrations: () => [
      {
        name: CONTROL_MCP_NAME,
        config: { type: "local", command: ["node", "control"], disabled: false, timeout: { catalog: 10_000 } },
      },
      {
        name: DEVTOOLS_MCP_NAME,
        config: { type: "local", command: ["npx", "devtools"], disabled: false, timeout: { catalog: 30_000 } },
      },
    ],
    markMcpNameOwned(_context, _location, name) {
      events.push(`mcp:own:${name}`)
    },
    async addMcp(_context, _location, registration) {
      events.push(`mcp:add:${registration.name}`)
    },
    async removeMcps(_context, location, names) {
      events.push(`mcp:remove:${location.workspaceID}:${names.join(",")}`)
    },
    slotFactory: () => () => null as never,
    mcpCleanupTimeoutMs: 1_000,
    ...overrides,
  }
}

describe("v2 TUI plugin initialization", () => {
  test("replaces a disconnected browser generation without replacing the control endpoint", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeContext(events)
    const browsers: DisconnectableFakeBrowser[] = []
    const registrationEndpoints: string[] = []
    let releaseOldBrowser!: () => void
    const oldBrowserClosed = new Promise<void>((resolve) => {
      releaseOldBrowser = resolve
    })

    const runtime = await initializeBrowserPluginV2(
      setup.context,
      dependencies(events, pages, {
        async launchBrowser() {
          const id = browsers.length + 1
          events.push(`browser:launch:${id}`)
          const browser = fakeBrowser(events, pages, id, id === 1 ? () => oldBrowserClosed : undefined)
          browsers.push(browser)
          return browser
        },
        async startControlServer(handlers) {
          events.push("control:start")
          const server = await startBrowserControlServer(handlers, { token: "secret" })
          return {
            ...server,
            async close() {
              events.push("control:close")
              await server.close()
            },
          }
        },
        registrations(endpoint) {
          registrationEndpoints.push(endpoint)
          return [
            {
              name: CONTROL_MCP_NAME,
              config: { type: "local", command: ["node", "control"], disabled: false, timeout: { catalog: 10_000 } },
            },
            {
              name: DEVTOOLS_MCP_NAME,
              config: {
                type: "local",
                command: ["npx", `--wsEndpoint=${endpoint}`],
                disabled: false,
                timeout: { catalog: 30_000 },
              },
            },
          ]
        },
        recoveryBackoffMs: 0,
      }),
    )

    const control = runtime.control
    const repeatedCommand = { command: "new_tab", requestId: "same-agent-request" } as const
    expect((await callBrowserControl(control.endpoint, control.token, repeatedCommand)).pageTargetId).toBe("target-1-2")
    browsers[0]!.disconnect(new Error("root CDP socket failed"))
    await Promise.resolve()
    expect(browsers).toHaveLength(1)

    releaseOldBrowser()
    await runtime.settleRecovery()

    expect(browsers).toHaveLength(2)
    expect(runtime.generation).toBe(2)
    expect(runtime.browser).toBe(browsers[1]!)
    expect(runtime.page.targetId).toBe("target-2")
    expect(runtime.control).toBe(control)
    expect((await callBrowserControl(control.endpoint, control.token, repeatedCommand)).pageTargetId).toBe("target-2-2")
    expect(setup.slots).toHaveLength(2)
    expect(registrationEndpoints).toEqual([
      "ws://127.0.0.1:9222/devtools/browser/browser-1",
      "ws://127.0.0.1:9222/devtools/browser/browser-2",
    ])
    expect(events.indexOf("browser:close")).toBeLessThan(events.indexOf("browser:launch:2"))
    expect(events.filter((event) => event === "control:start")).toHaveLength(1)
    expect(events).toContain(`mcp:remove:workspace-1:${DEVTOOLS_MCP_NAME}`)

    await runtime.dispose()
  })

  test("does not resurrect a browser generation when disposal wins a pending recovery", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeContext(events)
    const browsers: DisconnectableFakeBrowser[] = []
    let releaseOldBrowser!: () => void
    const oldBrowserClosed = new Promise<void>((resolve) => {
      releaseOldBrowser = resolve
    })
    const runtime = await initializeBrowserPluginV2(
      setup.context,
      dependencies(events, pages, {
        async launchBrowser() {
          const id = browsers.length + 1
          const browser = fakeBrowser(events, pages, id, id === 1 ? () => oldBrowserClosed : undefined)
          browsers.push(browser)
          return browser
        },
        recoveryBackoffMs: 0,
      }),
    )

    browsers[0]!.disconnect(new Error("root CDP socket failed"))
    await Promise.resolve()
    const disposal = runtime.dispose()
    releaseOldBrowser()
    await disposal
    await Promise.resolve()

    expect(browsers).toHaveLength(1)
    expect(setup.slots).toHaveLength(1)
    expect(events.filter((event) => event === "slot:register")).toHaveLength(1)
  })

  test("performs final MCP cleanup after an in-flight recovery add settles during disposal", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeContext(events)
    const browsers: DisconnectableFakeBrowser[] = []
    let devtoolsAdds = 0
    let devtoolsRemovals = 0
    let devtoolsRegistered = false
    let recoveryAddStarted!: () => void
    const recoveryAdd = new Promise<void>((resolve) => {
      recoveryAddStarted = resolve
    })
    const runtime = await initializeBrowserPluginV2(
      setup.context,
      dependencies(events, pages, {
        async launchBrowser() {
          const browser = fakeBrowser(events, pages, browsers.length + 1)
          browsers.push(browser)
          return browser
        },
        registrations(endpoint) {
          return [
            {
              name: CONTROL_MCP_NAME,
              config: { type: "local", command: ["node", "control"], disabled: false, timeout: { catalog: 10_000 } },
            },
            {
              name: DEVTOOLS_MCP_NAME,
              config: {
                type: "local",
                command: ["npx", `--wsEndpoint=${endpoint}`],
                disabled: false,
                timeout: { catalog: 30_000 },
              },
            },
          ]
        },
        async addMcp(_context, _location, registration, signal) {
          if (registration.name !== DEVTOOLS_MCP_NAME) return
          devtoolsAdds += 1
          if (devtoolsAdds === 1) {
            devtoolsRegistered = true
            return
          }
          recoveryAddStarted()
          await new Promise<void>((_resolve, reject) => {
            let settled = false
            const failAmbiguously = () => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              // The server may have completed registration just as cancellation reached the client.
              devtoolsRegistered = true
              events.push("mcp:add:ambiguous-after-abort")
              reject(new Error("MCP add was aborted after the registry changed"))
            }
            const timer = setTimeout(failAmbiguously, 5)
            if (signal?.aborted) failAmbiguously()
            else signal?.addEventListener("abort", failAmbiguously, { once: true })
          })
        },
        async removeMcps(_context, _location, names) {
          if (!names.includes(DEVTOOLS_MCP_NAME)) return
          devtoolsRemovals += 1
          devtoolsRegistered = false
          events.push(`mcp:remove:devtools:${devtoolsRemovals}`)
        },
        recoveryBackoffMs: 0,
      }),
    )

    browsers[0]!.disconnect(new Error("root CDP socket failed"))
    await recoveryAdd

    await runtime.dispose()

    expect(devtoolsRegistered).toBe(false)
    expect(devtoolsRemovals).toBe(2)
    expect(events.indexOf("mcp:add:ambiguous-after-abort")).toBeLessThan(events.lastIndexOf("mcp:remove:devtools:2"))
    expect(events).toContain("control:close")
    expect(events.filter((event) => event === "browser:close")).toHaveLength(2)
  })

  test("retries DevTools MCP removal after an ambiguous registry failure", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeContext(events)
    const browsers: DisconnectableFakeBrowser[] = []
    let devtoolsRegistered = false
    let recoveryRemovals = 0
    const runtime = await initializeBrowserPluginV2(
      setup.context,
      dependencies(events, pages, {
        async launchBrowser() {
          const browser = fakeBrowser(events, pages, browsers.length + 1)
          browsers.push(browser)
          return browser
        },
        registrations(endpoint) {
          return [
            {
              name: CONTROL_MCP_NAME,
              config: { type: "local", command: ["node", "control"], disabled: false, timeout: { catalog: 10_000 } },
            },
            {
              name: DEVTOOLS_MCP_NAME,
              config: {
                type: "local",
                command: ["npx", `--wsEndpoint=${endpoint}`],
                disabled: false,
                timeout: { catalog: 30_000 },
              },
            },
          ]
        },
        async addMcp(_context, _location, registration) {
          if (registration.name !== DEVTOOLS_MCP_NAME) return
          if (devtoolsRegistered) throw new Error("DevTools MCP name is still registered")
          devtoolsRegistered = true
        },
        async removeMcps(_context, _location, names) {
          if (!names.includes(DEVTOOLS_MCP_NAME)) return
          recoveryRemovals += 1
          if (recoveryRemovals === 1) throw new Error("registry removal outcome is unknown")
          devtoolsRegistered = false
        },
        recoveryBackoffMs: 0,
      }),
    )

    browsers[0]!.disconnect(new Error("root CDP socket failed"))
    await runtime.settleRecovery()

    expect(recoveryRemovals).toBe(2)
    expect(browsers).toHaveLength(3)
    expect(runtime.generation).toBe(3)
    expect(runtime.browser).toBe(browsers[2]!)
    await runtime.dispose()
  })

  test("bounds an automatic recovery burst and lets the stable control handler retry later", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeContext(events)
    let launches = 0
    let controlHandlers: Parameters<BrowserPluginV2Dependencies["startControlServer"]>[0] | undefined
    let firstBrowser: DisconnectableFakeBrowser | undefined
    const runtime = await initializeBrowserPluginV2(
      setup.context,
      dependencies(events, pages, {
        async launchBrowser() {
          launches += 1
          if (launches === 2 || launches === 3) throw new Error(`injected launch failure ${launches}`)
          const browser = fakeBrowser(events, pages, launches)
          firstBrowser ??= browser
          return browser
        },
        async startControlServer(handlers) {
          controlHandlers = handlers
          return {
            endpoint: "http://127.0.0.1:1234/control",
            token: "secret",
            async close() {},
          }
        },
        recoveryMaxAttempts: 2,
        recoveryBackoffMs: 0,
      }),
    )

    firstBrowser?.disconnect(new Error("root CDP socket failed"))
    await expect(runtime.settleRecovery()).rejects.toThrow("Failed to recover the browser after 2 attempts")
    expect(launches).toBe(3)
    expect(runtime.generation).toBe(0)

    expect((await controlHandlers?.status())?.pageTargetId).toBe("target-4")
    expect(launches).toBe(4)
    expect(runtime.generation).toBe(2)
    await runtime.dispose()
  })

  test("installs a persistent app-slot tab and returns an idempotent cleanup", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeContext(events, {
      url: "example.com/start",
      chromeExecutablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      userDataDirectory: "/tmp/opencode-browser-profile",
      managedCacheDirectory: "/tmp/opencode-browser-chrome",
    })
    const runtime = await initializeBrowserPluginV2(setup.context, dependencies(events, pages))

    expect(pages).toEqual([{ url: "https://example.com/start" }])
    expect(setup.slots).toHaveLength(1)
    expect(runtime.mcpNames).toEqual([CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME])
    expect(runtime.controller.show()).toMatchObject({ visible: true, pageTargetId: "target-1" })
    expect(runtime.tab.snapshot()).toEqual({ open: true, active: true, loading: false })
    expect(events).toEqual([
      `mcp:assert:workspace-1:${CONTROL_MCP_NAME},${DEVTOOLS_MCP_NAME}`,
      "browser:launch:/Applications/Google Chrome.app/Contents/MacOS/Google Chrome:/tmp/opencode-browser-profile:/tmp/opencode-browser-chrome",
      "page:new",
      "page:state:subscribe",
      "control:start",
      `mcp:own:${CONTROL_MCP_NAME}`,
      `mcp:add:${CONTROL_MCP_NAME}`,
      `mcp:own:${DEVTOOLS_MCP_NAME}`,
      `mcp:add:${DEVTOOLS_MCP_NAME}`,
      "slot:register",
    ])

    await runtime.dispose()
    await runtime.dispose()
    expect(events.slice(-5)).toEqual([
      "slot:off",
      "page:state:off",
      "control:close",
      "browser:close",
      `mcp:remove:workspace-1:${CONTROL_MCP_NAME},${DEVTOOLS_MCP_NAME}`,
    ])
  })

  test("refuses fixed-name conflicts before launching Chrome", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeContext(events)

    await expect(
      initializeBrowserPluginV2(
        setup.context,
        dependencies(events, pages, {
          async assertMcpNamesAvailable() {
            events.push("mcp:conflict")
            throw new Error(`pre-existing ${CONTROL_MCP_NAME}`)
          },
        }),
      ),
    ).rejects.toThrow(`pre-existing ${CONTROL_MCP_NAME}`)

    expect(events).toEqual(["mcp:conflict"])
    expect(pages).toEqual([])
  })

  test("removes every attempted MCP and closes partial resources after a registration failure", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeContext(events)

    await expect(
      initializeBrowserPluginV2(
        setup.context,
        dependencies(events, pages, {
          async addMcp(_context, _location, registration) {
            events.push(`mcp:add:${registration.name}`)
            if (registration.name === DEVTOOLS_MCP_NAME) throw new Error("injected MCP failure")
          },
        }),
      ),
    ).rejects.toThrow("injected MCP failure")

    expect(events).toContain(`mcp:remove:workspace-1:${CONTROL_MCP_NAME},${DEVTOOLS_MCP_NAME}`)
    expect(events).toContain("control:close")
    expect(events).toContain("browser:close")
    expect(events).not.toContain("slot:register")
  })

  test("does not let a hanging MCP removal delay control and Chrome cleanup", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeContext(events)
    const runtime = await initializeBrowserPluginV2(
      setup.context,
      dependencies(events, pages, {
        removeMcps: () => new Promise<void>(() => {}),
        mcpCleanupTimeoutMs: 10,
      }),
    )

    const disposal = runtime.dispose()
    await Promise.resolve()
    expect(events).toContain("slot:off")
    expect(events).toContain("control:close")
    expect(events).toContain("browser:close")
    await expect(disposal).resolves.toBeUndefined()
  })
})
