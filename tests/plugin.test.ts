import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode-ai/plugin/tui"
import type { BrowserPageOptions } from "opentui-browser"
import { CONTROL_MCP_NAME, DEFAULT_BROWSER_URL, DEVTOOLS_MCP_NAME } from "../src/constants.js"
import { callBrowserControl, startBrowserControlServer } from "../src/control.js"
import { initializeBrowserPlugin, type BrowserPluginDependencies, type SharedBrowser } from "../src/plugin.js"

function fakePage(events?: string[], targetId = "target-1", initialUrl = "https://example.com") {
  let url = initialUrl
  return {
    targetId,
    title: "Example",
    get url() {
      return url
    },
    loading: false,
    closed: false,
    presentation: {
      async start() {},
      async stop() {},
    },
    async setViewport() {},
    async goto(nextUrl: string) {
      url = nextUrl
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
      listener({ targetId, title: "Example", url, loading: false })
      return () => {
        events?.push("page:state:off")
      }
    },
  }
}

type DisconnectableFakeBrowser = SharedBrowser & {
  disconnect(error: Error): void
  closePage(page: ReturnType<typeof fakePage>): void
}

function fakeContext(events: string[], options: Record<string, unknown> = {}) {
  const slots: Array<() => unknown> = []
  const context = {
    options,
    location: { directory: "/workspace", workspaceID: "workspace-1" },
    client: {},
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
  pages: BrowserPageOptions[],
  id = 1,
  closeBrowser: () => void | Promise<void> = () => {},
): DisconnectableFakeBrowser {
  const browserPages: ReturnType<typeof fakePage>[] = []
  const listeners = new Set<Parameters<SharedBrowser["onPageLifecycle"]>[0]>()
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
    closePage(page) {
      const index = browserPages.indexOf(page)
      if (index < 0) return
      browserPages.splice(index, 1)
      for (const listener of listeners) listener({ type: "closed", page })
    },
    async newPage(options) {
      pages.push(options ?? {})
      events.push("page:new")
      pageNumber += 1
      const page = fakePage(
        events,
        pageNumber === 1 ? `target-${id}` : `target-${id}-${pageNumber}`,
        options?.url ?? "about:blank",
      )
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
  pages: BrowserPageOptions[],
  overrides: Partial<BrowserPluginDependencies> = {},
): Partial<BrowserPluginDependencies> {
  return {
    resolveMcpLocation: () => ({ directory: "/workspace", workspaceID: "workspace-1" }),
    async assertMcpNamesAvailable(_context, location, names) {
      events.push(`mcp:assert:${location.workspaceID}:${names.join(",")}`)
    },
    async launchBrowser(options) {
      events.push(
        `browser:launch:${options.electronExecutablePath ?? "default"}:${options.userDataDirectory ?? "temporary"}:${options.frameRate ?? "default-rate"}`,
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
        config: { type: "local", command: ["node", "devtools"], disabled: false, timeout: { catalog: 30_000 } },
      },
    ],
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

describe("TUI plugin initialization", () => {
  test("reuses the bootstrap target through open while every new-tab command appends", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const runtime = await initializeBrowserPlugin(
      setup.context,
      dependencies(events, pages, {
        startControlServer: (handlers) => startBrowserControlServer(handlers, { token: "secret" }),
      }),
    )

    const initialTargetId = runtime.page.targetId
    const opened = await callBrowserControl(runtime.control.endpoint, runtime.control.token, {
      command: "open",
      url: "https://www.youtube.com/watch?v=video",
    })

    expect(opened).toMatchObject({ targetId: initialTargetId, currentUrl: "https://www.youtube.com/watch?v=video" })
    expect(pages).toEqual([{ url: DEFAULT_BROWSER_URL }])

    const controlled = await callBrowserControl(runtime.control.endpoint, runtime.control.token, {
      command: "new_tab",
      requestId: "first-browser-control-tab",
      url: "https://example.com/second",
    })

    expect(controlled).toMatchObject({ targetId: "target-1-2", currentUrl: "https://example.com/second" })
    expect(pages).toEqual([{ url: DEFAULT_BROWSER_URL }, { url: "https://example.com/second" }])

    await runtime.controller.newTab()
    expect(pages).toEqual([
      { url: DEFAULT_BROWSER_URL },
      { url: "https://example.com/second" },
      { url: DEFAULT_BROWSER_URL },
    ])

    await runtime.dispose()
  })

  test("keeps Browser Control new-tab commands additive from a pristine welcome page", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const runtime = await initializeBrowserPlugin(
      setup.context,
      dependencies(events, pages, {
        startControlServer: (handlers) => startBrowserControlServer(handlers, { token: "secret" }),
      }),
    )

    const withUrl = await callBrowserControl(runtime.control.endpoint, runtime.control.token, {
      command: "new_tab",
      requestId: "browser-control-tab-with-url",
      url: "https://example.com/second",
    })
    expect(withUrl).toMatchObject({ targetId: "target-1-2", currentUrl: "https://example.com/second" })

    const withoutUrl = await callBrowserControl(runtime.control.endpoint, runtime.control.token, {
      command: "new_tab",
      requestId: "browser-control-tab-without-url",
    })
    expect(withoutUrl).toMatchObject({ targetId: "target-1-3", currentUrl: DEFAULT_BROWSER_URL })
    expect(pages).toEqual([
      { url: DEFAULT_BROWSER_URL },
      { url: "https://example.com/second" },
      { url: DEFAULT_BROWSER_URL },
    ])

    await runtime.dispose()
  })

  test("closes a partially acquired generation when listener installation fails", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)

    await expect(
      initializeBrowserPlugin(
        setup.context,
        dependencies(events, pages, {
          async launchBrowser() {
            const browser = fakeBrowser(events, pages)
            browser.onDisconnect = () => {
              throw new Error("injected disconnect listener failure")
            }
            return browser
          },
        }),
      ),
    ).rejects.toThrow("injected disconnect listener failure")

    expect(events).toContain("page:state:off")
    expect(events).toContain("browser:close")
    expect(events).not.toContain("control:start")
    expect(events).not.toContain("slot:register")
  })

  test("releases partial session listeners and preserves a typed error when lifecycle subscription fails", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const failure = await initializeBrowserPlugin(
      setup.context,
      dependencies(events, pages, {
        async launchBrowser() {
          const browser = fakeBrowser(events, pages)
          browser.onPageLifecycle = () => {
            throw new Error("injected page lifecycle listener failure")
          }
          return browser
        },
      }),
    ).then(
      () => {
        throw new Error("expected browser session creation to fail")
      },
      (error: unknown) => error,
    )

    expect(failure).toMatchObject({
      _tag: "BrowserPlugin.OperationError",
      operation: "Browser session creation",
      cause: { message: "injected page lifecycle listener failure" },
    })
    expect(events).toContain("page:state:off")
    expect(events).toContain("browser:close")
    expect(events).not.toContain("control:start")
    expect(events).not.toContain("slot:register")
  })

  test("replaces a disconnected browser generation without replacing the control endpoint", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const browsers: DisconnectableFakeBrowser[] = []
    const registrationEndpoints: string[] = []
    let releaseOldBrowser!: () => void
    const oldBrowserClosed = new Promise<void>((resolve) => {
      releaseOldBrowser = resolve
    })

    const runtime = await initializeBrowserPlugin(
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
                command: ["node", `--wsEndpoint=${endpoint}`],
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
    expect((await callBrowserControl(control.endpoint, control.token, repeatedCommand)).targetId).toBe("target-1-2")
    browsers[0]!.disconnect(new Error("Electron control connection failed"))
    await Promise.resolve()
    expect(browsers).toHaveLength(1)

    releaseOldBrowser()
    await runtime.settleRecovery()

    expect(browsers).toHaveLength(2)
    expect(runtime.generation).toBe(2)
    expect(runtime.browser).toBe(browsers[1]!)
    expect(runtime.page.targetId).toBe("target-2")
    expect(runtime.control).toBe(control)
    expect((await callBrowserControl(control.endpoint, control.token, repeatedCommand)).targetId).toBe("target-2-2")
    expect(setup.slots).toHaveLength(2)
    expect(registrationEndpoints).toEqual([
      "ws://127.0.0.1:9222/devtools/browser/browser-1",
      "ws://127.0.0.1:9222/devtools/browser/browser-2",
    ])
    expect(events.indexOf("browser:close")).toBeLessThan(events.indexOf("browser:launch:2"))
    expect(events.filter((event) => event === "control:start")).toHaveLength(1)
    expect(events).toContain(`mcp:remove:workspace-1:${DEVTOOLS_MCP_NAME}`)

    browsers[0]!.disconnect(new Error("late disconnect from retired generation"))
    await Promise.resolve()
    await runtime.settleRecovery()
    expect(browsers).toHaveLength(2)
    expect(runtime.generation).toBe(2)

    await runtime.dispose()
  })

  test("coalesces repeated disconnect signals into one replacement generation", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const browsers: DisconnectableFakeBrowser[] = []
    let releaseOldBrowser!: () => void
    const oldBrowserClosed = new Promise<void>((resolve) => {
      releaseOldBrowser = resolve
    })
    const runtime = await initializeBrowserPlugin(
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

    browsers[0]!.disconnect(new Error("first CDP disconnect"))
    browsers[0]!.disconnect(new Error("duplicate CDP disconnect"))
    await Promise.resolve()
    expect(browsers).toHaveLength(1)

    releaseOldBrowser()
    await runtime.settleRecovery()

    expect(browsers).toHaveLength(2)
    expect(runtime.generation).toBe(2)
    expect(events.filter((event) => event === "control:start")).toHaveLength(1)
    expect(events.filter((event) => event === "slot:register")).toHaveLength(2)
    await runtime.dispose()
  })

  test("does not resurrect a browser generation when disposal wins a pending recovery", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const browsers: DisconnectableFakeBrowser[] = []
    let releaseOldBrowser!: () => void
    const oldBrowserClosed = new Promise<void>((resolve) => {
      releaseOldBrowser = resolve
    })
    const runtime = await initializeBrowserPlugin(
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

    browsers[0]!.disconnect(new Error("Electron control connection failed"))
    const disposal = runtime.dispose()
    releaseOldBrowser()
    await disposal
    await Promise.resolve()

    expect(browsers).toHaveLength(1)
    expect(setup.slots).toHaveLength(1)
    expect(events.filter((event) => event === "slot:register")).toHaveLength(1)
  })

  test("closes a replacement browser acquired after disposal interrupts recovery", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const browsers: DisconnectableFakeBrowser[] = []
    let finishReplacementLaunch!: () => void
    let markReplacementStarted!: () => void
    const replacementStarted = new Promise<void>((resolve) => {
      markReplacementStarted = resolve
    })
    const replacementLaunch = new Promise<DisconnectableFakeBrowser>((resolve) => {
      finishReplacementLaunch = () => {
        const replacement = fakeBrowser(events, pages, 2)
        browsers.push(replacement)
        resolve(replacement)
      }
    })
    const runtime = await initializeBrowserPlugin(
      setup.context,
      dependencies(events, pages, {
        async launchBrowser() {
          if (browsers.length === 0) {
            const initial = fakeBrowser(events, pages, 1)
            browsers.push(initial)
            return initial
          }
          markReplacementStarted()
          return replacementLaunch
        },
        recoveryBackoffMs: 0,
      }),
    )

    browsers[0]!.disconnect(new Error("Electron control connection failed"))
    await replacementStarted
    const disposal = runtime.dispose()
    finishReplacementLaunch()
    await disposal

    expect(browsers).toHaveLength(2)
    expect(events.filter((event) => event === "browser:close")).toHaveLength(2)
    expect(events.filter((event) => event === "slot:register")).toHaveLength(1)
  })

  test("closes a replacement page acquired after disposal interrupts recovery", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const browsers: DisconnectableFakeBrowser[] = []
    let resolveReplacementPage!: (page: ReturnType<typeof fakePage>) => void
    let markReplacementPageStarted!: () => void
    let markLatePageClosed!: () => void
    const replacementPageStarted = new Promise<void>((resolve) => {
      markReplacementPageStarted = resolve
    })
    const replacementPage = new Promise<ReturnType<typeof fakePage>>((resolve) => {
      resolveReplacementPage = resolve
    })
    const latePageClosed = new Promise<void>((resolve) => {
      markLatePageClosed = resolve
    })
    const runtime = await initializeBrowserPlugin(
      setup.context,
      dependencies(events, pages, {
        async launchBrowser() {
          const id = browsers.length + 1
          const browser = fakeBrowser(events, pages, id)
          if (id === 2) {
            browser.newPage = async () => {
              markReplacementPageStarted()
              return replacementPage
            }
          }
          browsers.push(browser)
          return browser
        },
        recoveryBackoffMs: 0,
      }),
    )

    browsers[0]!.disconnect(new Error("Electron control connection failed"))
    await replacementPageStarted
    await runtime.dispose()

    const latePage = {
      ...fakePage(events, "target-2"),
      async close() {
        events.push("late-page:close")
        markLatePageClosed()
      },
    }
    resolveReplacementPage(latePage)
    await latePageClosed

    expect(events.filter((event) => event === "browser:close")).toHaveLength(2)
    expect(events).toContain("late-page:close")
    expect(events.filter((event) => event === "slot:register")).toHaveLength(1)
  })

  test("performs final MCP cleanup after an in-flight recovery add settles during disposal", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const browsers: DisconnectableFakeBrowser[] = []
    let devtoolsAdds = 0
    let devtoolsRemovals = 0
    let devtoolsRegistered = false
    let recoveryAddStarted!: () => void
    const recoveryAdd = new Promise<void>((resolve) => {
      recoveryAddStarted = resolve
    })
    const runtime = await initializeBrowserPlugin(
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
                command: ["node", `--wsEndpoint=${endpoint}`],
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

    browsers[0]!.disconnect(new Error("Electron control connection failed"))
    await recoveryAdd

    await runtime.dispose()

    expect(devtoolsRegistered).toBe(false)
    expect(devtoolsRemovals).toBe(2)
    expect(events.indexOf("mcp:add:ambiguous-after-abort")).toBeLessThan(events.lastIndexOf("mcp:remove:devtools:2"))
    expect(events).toContain("control:close")
    expect(events.filter((event) => event === "browser:close")).toHaveLength(2)
  })

  test("does not let an uncooperative MCP add block scoped disposal", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const browsers: DisconnectableFakeBrowser[] = []
    let devtoolsAdds = 0
    let markRecoveryAddStarted!: () => void
    const recoveryAddStarted = new Promise<void>((resolve) => {
      markRecoveryAddStarted = resolve
    })
    const runtime = await initializeBrowserPlugin(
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
                command: ["node", `--wsEndpoint=${endpoint}`],
                disabled: false,
                timeout: { catalog: 30_000 },
              },
            },
          ]
        },
        async addMcp(_context, _location, registration) {
          if (registration.name !== DEVTOOLS_MCP_NAME) return
          devtoolsAdds += 1
          if (devtoolsAdds === 1) return
          markRecoveryAddStarted()
          return new Promise<void>(() => {})
        },
        mcpCleanupTimeoutMs: 10,
        recoveryBackoffMs: 0,
      }),
    )

    browsers[0]!.disconnect(new Error("Electron control connection failed"))
    await recoveryAddStarted
    await runtime.dispose()

    expect(events).toContain("control:close")
    expect(events.filter((event) => event === "browser:close")).toHaveLength(2)
    expect(events).toContain(`mcp:remove:workspace-1:${CONTROL_MCP_NAME}`)
    expect(events).toContain(`mcp:remove:workspace-1:${DEVTOOLS_MCP_NAME}`)
  })

  test("reaps an MCP registration that commits after bounded disposal", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const browsers: DisconnectableFakeBrowser[] = []
    let devtoolsAdds = 0
    let devtoolsRemovals = 0
    let devtoolsRegistered = false
    let markRecoveryAddStarted!: () => void
    let releaseRecoveryAdd!: () => void
    let markLateRemoval!: () => void
    const recoveryAddStarted = new Promise<void>((resolve) => {
      markRecoveryAddStarted = resolve
    })
    const recoveryAdd = new Promise<void>((resolve) => {
      releaseRecoveryAdd = resolve
    })
    const lateRemoval = new Promise<void>((resolve) => {
      markLateRemoval = resolve
    })
    const runtime = await initializeBrowserPlugin(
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
                command: ["node", `--wsEndpoint=${endpoint}`],
                disabled: false,
                timeout: { catalog: 30_000 },
              },
            },
          ]
        },
        async addMcp(_context, _location, registration) {
          if (registration.name !== DEVTOOLS_MCP_NAME) return
          devtoolsAdds += 1
          if (devtoolsAdds === 1) {
            devtoolsRegistered = true
            return
          }
          markRecoveryAddStarted()
          await recoveryAdd
          devtoolsRegistered = true
          events.push("mcp:add:late-commit")
        },
        async removeMcps(_context, _location, names) {
          if (!names.includes(DEVTOOLS_MCP_NAME)) return
          devtoolsRemovals += 1
          devtoolsRegistered = false
          events.push(`mcp:remove:devtools:${devtoolsRemovals}`)
          if (events.includes("mcp:add:late-commit")) markLateRemoval()
        },
        mcpCleanupTimeoutMs: 10,
        recoveryBackoffMs: 0,
      }),
    )

    browsers[0]!.disconnect(new Error("Electron control connection failed"))
    await recoveryAddStarted
    await runtime.dispose()
    expect(devtoolsRegistered).toBe(false)

    releaseRecoveryAdd()
    await lateRemoval

    expect(devtoolsRegistered).toBe(false)
    expect(events.indexOf("mcp:add:late-commit")).toBeLessThan(
      events.lastIndexOf(`mcp:remove:devtools:${devtoolsRemovals}`),
    )
    expect(events).toContain("control:close")
    expect(events.filter((event) => event === "browser:close")).toHaveLength(2)
  })

  test("lets the current MCP lease repair a stale completion from a disposed root", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const firstBrowsers: DisconnectableFakeBrowser[] = []
    let firstDevtoolsAdds = 0
    let activeDevtoolsOwner: "first" | "first-late" | "second" | undefined
    let markLateAddStarted!: () => void
    let releaseLateAdd!: () => void
    const lateAddStarted = new Promise<void>((resolve) => {
      markLateAddStarted = resolve
    })
    const lateAdd = new Promise<void>((resolve) => {
      releaseLateAdd = resolve
    })

    const first = await initializeBrowserPlugin(
      setup.context,
      dependencies(events, pages, {
        async launchBrowser() {
          const browser = fakeBrowser(events, pages, firstBrowsers.length + 1)
          firstBrowsers.push(browser)
          return browser
        },
        registrations(endpoint) {
          return [
            {
              name: CONTROL_MCP_NAME,
              config: {
                type: "local",
                command: ["node", "first-control"],
                disabled: false,
                timeout: { catalog: 10_000 },
              },
            },
            {
              name: DEVTOOLS_MCP_NAME,
              config: {
                type: "local",
                command: ["node", `--first=${endpoint}`],
                disabled: false,
                timeout: { catalog: 30_000 },
              },
            },
          ]
        },
        async addMcp(_context, _location, registration) {
          if (registration.name !== DEVTOOLS_MCP_NAME) return
          firstDevtoolsAdds += 1
          if (firstDevtoolsAdds === 1) {
            activeDevtoolsOwner = "first"
            return
          }
          markLateAddStarted()
          await lateAdd
          activeDevtoolsOwner = "first-late"
        },
        async removeMcps(_context, _location, names) {
          if (names.includes(DEVTOOLS_MCP_NAME)) activeDevtoolsOwner = undefined
        },
        mcpCleanupTimeoutMs: 10,
        recoveryBackoffMs: 0,
      }),
    )

    firstBrowsers[0]!.disconnect(new Error("Electron control connection failed"))
    await lateAddStarted
    await first.dispose()

    let secondDevtoolsAdds = 0
    let markSecondReconciled!: () => void
    const secondReconciled = new Promise<void>((resolve) => {
      markSecondReconciled = resolve
    })
    const second = await initializeBrowserPlugin(
      setup.context,
      dependencies(events, pages, {
        registrations(endpoint) {
          return [
            {
              name: CONTROL_MCP_NAME,
              config: {
                type: "local",
                command: ["node", "second-control"],
                disabled: false,
                timeout: { catalog: 10_000 },
              },
            },
            {
              name: DEVTOOLS_MCP_NAME,
              config: {
                type: "local",
                command: ["node", `--second=${endpoint}`],
                disabled: false,
                timeout: { catalog: 30_000 },
              },
            },
          ]
        },
        async addMcp(_context, _location, registration) {
          if (registration.name !== DEVTOOLS_MCP_NAME) return
          secondDevtoolsAdds += 1
          activeDevtoolsOwner = "second"
          if (secondDevtoolsAdds === 2) markSecondReconciled()
        },
        async removeMcps(_context, _location, names) {
          if (names.includes(DEVTOOLS_MCP_NAME)) activeDevtoolsOwner = undefined
        },
      }),
    )

    expect(activeDevtoolsOwner).toBe("second")
    releaseLateAdd()
    await secondReconciled

    expect(secondDevtoolsAdds).toBe(2)
    expect(activeDevtoolsOwner).toBe("second")
    expect(second.generation).toBe(1)

    await second.dispose()
    expect(activeDevtoolsOwner).toBeUndefined()
  })

  test("repairs a current MCP lease after an obsolete removal settles late", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    let activeDevtoolsOwner: "first" | "second" | undefined
    const inspected: string[][] = []
    let markRemovalStarted!: () => void
    let releaseRemoval!: () => void
    const removalStarted = new Promise<void>((resolve) => {
      markRemovalStarted = resolve
    })
    const delayedRemoval = new Promise<void>((resolve) => {
      releaseRemoval = resolve
    })
    const first = await initializeBrowserPlugin(
      setup.context,
      dependencies(events, pages, {
        async addMcp(_context, _location, registration) {
          if (registration.name === DEVTOOLS_MCP_NAME) activeDevtoolsOwner = "first"
        },
        async removeMcps(_context, _location, names) {
          if (!names.includes(DEVTOOLS_MCP_NAME)) return
          markRemovalStarted()
          await delayedRemoval
          activeDevtoolsOwner = undefined
        },
        mcpCleanupTimeoutMs: 10,
      }),
    )

    const firstDisposal = first.dispose()
    await removalStarted
    await firstDisposal

    let secondDevtoolsAdds = 0
    let markSecondReconciled!: () => void
    const secondReconciled = new Promise<void>((resolve) => {
      markSecondReconciled = resolve
    })
    const second = await initializeBrowserPlugin(
      setup.context,
      dependencies(events, pages, {
        async assertMcpNamesAvailable(_context, _location, names) {
          inspected.push([...names])
          if (names.includes(DEVTOOLS_MCP_NAME) && activeDevtoolsOwner) {
            throw new Error(`pre-existing ${DEVTOOLS_MCP_NAME}`)
          }
        },
        async addMcp(_context, _location, registration) {
          if (registration.name !== DEVTOOLS_MCP_NAME) return
          secondDevtoolsAdds += 1
          activeDevtoolsOwner = "second"
          if (secondDevtoolsAdds === 2) markSecondReconciled()
        },
        async removeMcps(_context, _location, names) {
          if (names.includes(DEVTOOLS_MCP_NAME)) activeDevtoolsOwner = undefined
        },
      }),
    )

    releaseRemoval()
    await secondReconciled

    expect(secondDevtoolsAdds).toBe(2)
    expect(activeDevtoolsOwner).toBe("second")
    expect(inspected).toEqual([[CONTROL_MCP_NAME]])

    await second.dispose()
    expect(activeDevtoolsOwner).toBeUndefined()
  })

  test("retries DevTools MCP removal after an ambiguous registry failure", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const browsers: DisconnectableFakeBrowser[] = []
    let devtoolsRegistered = false
    let recoveryRemovals = 0
    const runtime = await initializeBrowserPlugin(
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
                command: ["node", `--wsEndpoint=${endpoint}`],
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

    browsers[0]!.disconnect(new Error("Electron control connection failed"))
    await runtime.settleRecovery()

    expect(recoveryRemovals).toBe(2)
    expect(browsers).toHaveLength(3)
    expect(runtime.generation).toBe(3)
    expect(runtime.browser).toBe(browsers[2]!)
    await runtime.dispose()
  })

  test("bounds an automatic recovery burst and lets the stable control handler retry later", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    let launches = 0
    let controlHandlers: Parameters<BrowserPluginDependencies["startControlServer"]>[0] | undefined
    let firstBrowser: DisconnectableFakeBrowser | undefined
    const runtime = await initializeBrowserPlugin(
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

    firstBrowser?.disconnect(new Error("Electron control connection failed"))
    await expect(runtime.settleRecovery()).rejects.toThrow("Failed to recover the browser after 2 attempts")
    expect(launches).toBe(3)
    expect(runtime.generation).toBe(0)

    expect((await controlHandlers?.status())?.targetId).toBe("target-4")
    expect(launches).toBe(4)
    expect(runtime.generation).toBe(2)
    await runtime.dispose()
  })

  test("installs a persistent app-slot tab and returns an idempotent cleanup", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events, {
      url: "example.com/start",
      electronExecutablePath: "/Applications/Electron.app/Contents/MacOS/Electron",
      userDataDirectory: "/tmp/opencode-browser-profile",
      frameRate: 30,
    })
    const runtime = await initializeBrowserPlugin(setup.context, dependencies(events, pages))

    expect(pages).toEqual([{ url: "https://example.com/start" }])
    expect(setup.slots).toHaveLength(1)
    expect(runtime.mcpNames).toEqual([CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME])
    expect(await runtime.controller.show()).toMatchObject({ visible: true, targetId: "target-1" })
    expect(runtime.tab.snapshot()).toEqual({ open: true, active: true, loading: false })
    expect(events).toEqual([
      `mcp:assert:workspace-1:${CONTROL_MCP_NAME},${DEVTOOLS_MCP_NAME}`,
      "browser:launch:/Applications/Electron.app/Contents/MacOS/Electron:/tmp/opencode-browser-profile:30",
      "page:new",
      "page:state:subscribe",
      "control:start",
      `mcp:add:${CONTROL_MCP_NAME}`,
      `mcp:add:${DEVTOOLS_MCP_NAME}`,
      "slot:register",
    ])

    await runtime.dispose()
    await runtime.dispose()
    expect(events.slice(-6)).toEqual([
      "slot:off",
      "page:state:off",
      "browser:close",
      "control:close",
      `mcp:remove:workspace-1:${CONTROL_MCP_NAME}`,
      `mcp:remove:workspace-1:${DEVTOOLS_MCP_NAME}`,
    ])
  })

  test("closes Host Chrome when an external lifecycle event removes the final page", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const runtime = await initializeBrowserPlugin(setup.context, dependencies(events, pages))

    await runtime.controller.show()
    expect(runtime.tab.snapshot()).toEqual({ open: true, active: true, loading: false })

    ;(runtime.browser as DisconnectableFakeBrowser).closePage(runtime.page as ReturnType<typeof fakePage>)

    expect(runtime.controller.status()).toMatchObject({ tabId: "", tabs: [] })
    expect(runtime.tab.snapshot()).toEqual({ open: false, active: false, loading: false })

    await runtime.dispose()
  })

  test("refuses fixed-name conflicts before launching Electron", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)

    await expect(
      initializeBrowserPlugin(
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

  test("does not let two live plugin roots share one MCP registry lease", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const first = await initializeBrowserPlugin(setup.context, dependencies(events, pages))
    const launches = events.filter((event) => event.startsWith("browser:launch")).length

    await expect(initializeBrowserPlugin(setup.context, dependencies(events, pages))).rejects.toThrow(
      "MCP registry lease is already active",
    )

    expect(events.filter((event) => event.startsWith("browser:launch"))).toHaveLength(launches)
    await first.dispose()
  })

  test("expires process-local ownership after definitive cleanup", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const first = await initializeBrowserPlugin(setup.context, dependencies(events, pages))
    await first.dispose()

    const inspected: string[][] = []
    await expect(
      initializeBrowserPlugin(
        setup.context,
        dependencies(events, pages, {
          async assertMcpNamesAvailable(_context, _location, names) {
            inspected.push([...names])
            throw new Error(`pre-existing ${CONTROL_MCP_NAME}`)
          },
        }),
      ),
    ).rejects.toThrow(`pre-existing ${CONTROL_MCP_NAME}`)

    expect(inspected).toEqual([[CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME]])
  })

  test("takes over only names whose retired cleanup remained ambiguous", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)

    await expect(
      initializeBrowserPlugin(
        setup.context,
        dependencies(events, pages, {
          async addMcp(_context, _location, registration) {
            if (registration.name === CONTROL_MCP_NAME) throw new Error("injected control registration failure")
          },
          removeMcps: () => new Promise<void>(() => {}),
          mcpCleanupTimeoutMs: 10,
        }),
      ),
    ).rejects.toThrow("injected control registration failure")

    const inspected: string[][] = []
    const replacement = await initializeBrowserPlugin(
      setup.context,
      dependencies(events, pages, {
        async assertMcpNamesAvailable(_context, _location, names) {
          inspected.push([...names])
        },
      }),
    )

    expect(inspected).toEqual([[DEVTOOLS_MCP_NAME]])
    await replacement.dispose()
  })

  test("carries over only the name whose final cleanup failed within a multi-name lease", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const registered = new Map<string, "plugin" | "external">()
    const first = await initializeBrowserPlugin(
      setup.context,
      dependencies(events, pages, {
        async addMcp(_context, _location, registration) {
          registered.set(registration.name, "plugin")
        },
        async removeMcps(_context, _location, names) {
          for (const name of names) {
            if (name === DEVTOOLS_MCP_NAME) throw new Error("injected DevTools cleanup failure")
            registered.delete(name)
          }
        },
      }),
    )

    await first.dispose()
    registered.set(CONTROL_MCP_NAME, "external")

    const inspected: string[][] = []
    const failure = await initializeBrowserPlugin(
      setup.context,
      dependencies(events, pages, {
        async assertMcpNamesAvailable(_context, _location, names) {
          inspected.push([...names])
          const conflict = names.find((name) => registered.get(name) === "external")
          if (conflict) throw new Error(`pre-existing ${conflict}`)
        },
        async addMcp(_context, _location, registration) {
          registered.set(registration.name, "plugin")
        },
        async removeMcps(_context, _location, names) {
          for (const name of names) registered.delete(name)
        },
      }),
    ).then(
      async (runtime) => {
        await runtime.dispose()
        return undefined
      },
      (error: unknown) => error,
    )

    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toContain(`pre-existing ${CONTROL_MCP_NAME}`)
    expect(inspected).toEqual([[CONTROL_MCP_NAME]])
  })

  test("removes every attempted MCP and closes partial resources after a registration failure", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)

    await expect(
      initializeBrowserPlugin(
        setup.context,
        dependencies(events, pages, {
          async addMcp(_context, _location, registration) {
            events.push(`mcp:add:${registration.name}`)
            if (registration.name === DEVTOOLS_MCP_NAME) throw new Error("injected MCP failure")
          },
        }),
      ),
    ).rejects.toThrow("injected MCP failure")

    expect(events).toContain(`mcp:remove:workspace-1:${CONTROL_MCP_NAME}`)
    expect(events).toContain(`mcp:remove:workspace-1:${DEVTOOLS_MCP_NAME}`)
    expect(events).toContain("control:close")
    expect(events).toContain("browser:close")
    expect(events).not.toContain("slot:register")
  })

  test("does not let a hanging MCP removal delay control and Electron cleanup", async () => {
    const events: string[] = []
    const pages: BrowserPageOptions[] = []
    const setup = fakeContext(events)
    const runtime = await initializeBrowserPlugin(
      setup.context,
      dependencies(events, pages, {
        removeMcps: () => new Promise<void>(() => {}),
        mcpCleanupTimeoutMs: 10,
      }),
    )

    const disposal = runtime.dispose()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(events).toContain("slot:off")
    expect(events).toContain("control:close")
    expect(events).toContain("browser:close")
    await expect(disposal).resolves.toBeUndefined()
  })
})
