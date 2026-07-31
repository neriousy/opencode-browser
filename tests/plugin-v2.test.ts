import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode-ai/plugin/tui"
import type { ChromiumPageOptions } from "opentui-browser"
import { CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME } from "../src/constants.js"
import { initializeBrowserPluginV2, type BrowserPluginV2Dependencies, type SharedBrowserV2 } from "../src/plugin-v2.js"

function fakePage(events?: string[]) {
  return {
    targetId: "target-1",
    url: "https://example.com",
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
    onNavigationStateChange(listener: (state: { url: string; loading: boolean }) => void) {
      events?.push("page:navigation:subscribe")
      listener({ url: "https://example.com", loading: false })
      return () => events?.push("page:navigation:off")
    },
  }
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

function fakeBrowser(events: string[], pages: ChromiumPageOptions[]): SharedBrowserV2 {
  return {
    webSocketEndpoint: "ws://127.0.0.1:9222/devtools/browser/browser-1",
    async newPage(options) {
      pages.push(options ?? {})
      events.push("page:new")
      return fakePage(events)
    },
    async close() {
      events.push("browser:close")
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
      events.push(`browser:launch:${options.executablePath ?? "default"}`)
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
  test("installs a persistent app-slot tab and returns an idempotent cleanup", async () => {
    const events: string[] = []
    const pages: ChromiumPageOptions[] = []
    const setup = fakeContext(events, {
      url: "example.com/start",
      chromeExecutablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    })
    const runtime = await initializeBrowserPluginV2(setup.context, dependencies(events, pages))

    expect(pages).toEqual([{ url: "https://example.com/start" }])
    expect(setup.slots).toHaveLength(1)
    expect(runtime.mcpNames).toEqual([CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME])
    expect(runtime.controller.show()).toMatchObject({ visible: true, pageTargetId: "target-1" })
    expect(runtime.tab.snapshot()).toEqual({ open: true, active: true, loading: false })
    expect(events).toEqual([
      `mcp:assert:workspace-1:${CONTROL_MCP_NAME},${DEVTOOLS_MCP_NAME}`,
      "browser:launch:/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "page:new",
      "page:navigation:subscribe",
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
      "page:navigation:off",
      `mcp:remove:workspace-1:${CONTROL_MCP_NAME},${DEVTOOLS_MCP_NAME}`,
      "control:close",
      "browser:close",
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
