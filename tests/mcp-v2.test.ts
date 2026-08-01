import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode-ai/plugin/tui"
import {
  CONTROLLER_MCP_MODE_MULTI_TAB,
  CONTROL_MCP_MODE_ENV,
  CONTROL_MCP_NAME,
  DEVTOOLS_MCP_NAME,
} from "../src/constants.js"
import {
  addBrowserMcpV2,
  assertBrowserMcpNamesAvailableV2,
  assertLoopbackWebSocketEndpointV2,
  browserMcpRegistrationsV2,
  markBrowserMcpNameOwnedV2,
  removeBrowserMcpsV2,
  resolveBrowserMcpLocationV2,
  type V2McpLocation,
} from "../src/mcp-v2.js"

type McpClient = Plugin.Context["client"]["mcp"]

function contextWithMcp(
  mcp: Partial<McpClient>,
  location: V2McpLocation | null = { directory: "/workspace" },
  defaultLocation: V2McpLocation = { directory: "/default" },
) {
  return {
    location: location ?? undefined,
    client: { mcp },
    data: { location: { default: () => defaultLocation } },
  } as unknown as Plugin.Context
}

function listOutput(
  data: Array<{
    name: string
    status:
      | { status: "connected" }
      | { status: "pending" }
      | { status: "disabled" }
      | { status: "failed"; error: string }
  }>,
) {
  return {
    location: {
      directory: "/workspace",
      project: { id: "project", directory: "/workspace", canonical: "/workspace" },
    },
    data,
  }
}

describe("v2 MCP registration", () => {
  test("uses fixed names, v2 config fields, and the shared loopback browser endpoint", () => {
    const registrations = browserMcpRegistrationsV2(
      "ws://127.0.0.1:9222/devtools/browser/browser-1",
      { endpoint: "http://127.0.0.1:1234/control", token: "secret" },
      { nodeCommand: "/node", npxCommand: "/npx" },
    )

    expect(registrations.map((item) => item.name)).toEqual([CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME])
    expect(registrations[0]?.config).toEqual({
      type: "local",
      command: ["/node", expect.stringContaining("controller-mcp.js")],
      environment: {
        OPENCODE_BROWSER_CONTROL_ENDPOINT: "http://127.0.0.1:1234/control",
        [CONTROL_MCP_MODE_ENV]: CONTROLLER_MCP_MODE_MULTI_TAB,
        OPENCODE_BROWSER_CONTROL_TOKEN: "secret",
      },
      disabled: false,
      timeout: { catalog: 10_000 },
    })
    expect(registrations[1]?.config).toEqual({
      type: "local",
      command: [
        "/npx",
        "-y",
        "chrome-devtools-mcp@1.6.0",
        "--wsEndpoint=ws://127.0.0.1:9222/devtools/browser/browser-1",
        "--experimentalPageIdRouting",
        "--no-usage-statistics",
        "--no-performance-crux",
      ],
      disabled: false,
      timeout: { catalog: 30_000 },
    })
    expect("enabled" in registrations[0]!.config).toBe(false)
  })

  test("rejects remote and encrypted DevTools endpoints", () => {
    expect(() => assertLoopbackWebSocketEndpointV2("ws://example.com/devtools/browser/1")).toThrow("loopback")
    expect(() => assertLoopbackWebSocketEndpointV2("wss://127.0.0.1/devtools/browser/1")).toThrow("loopback")
  })

  test("captures a stable location and maps workspaceID to the v2 MCP query", async () => {
    const calls: unknown[] = []
    const current = { directory: "/workspace", workspaceID: "workspace-1" }
    const context = contextWithMcp(
      {
        list: async (input: unknown) => {
          calls.push(input)
          return listOutput([])
        },
      },
      current,
    )
    const location = resolveBrowserMcpLocationV2(context)
    current.directory = "/changed"
    current.workspaceID = "workspace-2"

    await assertBrowserMcpNamesAvailableV2(context, location, [CONTROL_MCP_NAME])

    expect(location).toEqual({ directory: "/workspace", workspaceID: "workspace-1" })
    expect(calls).toEqual([{ location: { directory: "/workspace", workspace: "workspace-1" } }])
  })

  test("falls back to the data default when no current location exists", () => {
    const context = contextWithMcp({}, null, { directory: "/default", workspaceID: "workspace-default" })
    expect(resolveBrowserMcpLocationV2(context)).toEqual({
      directory: "/default",
      workspaceID: "workspace-default",
    })
  })

  test("refuses a pre-existing fixed server before registration", async () => {
    let addCalls = 0
    let removeCalls = 0
    const context = contextWithMcp({
      list: async () => listOutput([{ name: CONTROL_MCP_NAME, status: { status: "connected" } }]),
      add: async () => {
        addCalls++
      },
      remove: async () => {
        removeCalls++
      },
    })
    const location = resolveBrowserMcpLocationV2(context)

    await expect(assertBrowserMcpNamesAvailableV2(context, location, [CONTROL_MCP_NAME])).rejects.toThrow(
      `will not replace pre-existing MCP server: ${CONTROL_MCP_NAME}`,
    )
    expect(addCalls).toBe(0)
    expect(removeCalls).toBe(0)
  })

  test("uses add then list, checks connected status, and removes only owned servers", async () => {
    const calls: Array<{ operation: string; input: unknown; signal?: AbortSignal }> = []
    const context = contextWithMcp({
      add: async (input: unknown, options?: { signal?: AbortSignal }) => {
        calls.push({ operation: "add", input, ...(options?.signal ? { signal: options.signal } : {}) })
      },
      list: async (input: unknown, options?: { signal?: AbortSignal }) => {
        calls.push({ operation: "list", input, ...(options?.signal ? { signal: options.signal } : {}) })
        return listOutput([{ name: CONTROL_MCP_NAME, status: { status: "connected" } }])
      },
      remove: async (input: unknown, options?: { signal?: AbortSignal }) => {
        calls.push({ operation: "remove", input, signal: options?.signal })
      },
    })
    const location = { directory: "/workspace", workspaceID: "workspace-1" }
    const registration = browserMcpRegistrationsV2("ws://127.0.0.1:9222/devtools/browser/1", {
      endpoint: "http://127.0.0.1:1234/control",
      token: "secret",
    })[0]!
    const abort = new AbortController()

    await removeBrowserMcpsV2(context, location, [CONTROL_MCP_NAME])
    markBrowserMcpNameOwnedV2(context, location, CONTROL_MCP_NAME)
    await addBrowserMcpV2(context, location, registration, abort.signal)
    await assertBrowserMcpNamesAvailableV2(context, location, [CONTROL_MCP_NAME])
    await removeBrowserMcpsV2(context, location, [CONTROL_MCP_NAME, CONTROL_MCP_NAME], abort.signal)

    expect(calls).toEqual([
      {
        operation: "add",
        input: {
          server: CONTROL_MCP_NAME,
          location: { directory: "/workspace", workspace: "workspace-1" },
          config: registration.config,
        },
        signal: abort.signal,
      },
      {
        operation: "list",
        input: { location: { directory: "/workspace", workspace: "workspace-1" } },
        signal: abort.signal,
      },
      {
        operation: "list",
        input: { location: { directory: "/workspace", workspace: "workspace-1" } },
      },
      {
        operation: "remove",
        input: { server: CONTROL_MCP_NAME, location: { directory: "/workspace", workspace: "workspace-1" } },
        signal: abort.signal,
      },
    ])
  })

  test("keeps ownership isolated by location on a shared client", async () => {
    const context = contextWithMcp({
      list: async () => listOutput([{ name: CONTROL_MCP_NAME, status: { status: "connected" } }]),
    })
    const first = { directory: "/workspace", workspaceID: "first" }
    const second = { directory: "/workspace", workspaceID: "second" }
    markBrowserMcpNameOwnedV2(context, first, CONTROL_MCP_NAME)

    await expect(assertBrowserMcpNamesAvailableV2(context, first, [CONTROL_MCP_NAME])).resolves.toBeUndefined()
    await expect(assertBrowserMcpNamesAvailableV2(context, second, [CONTROL_MCP_NAME])).rejects.toThrow(
      "will not replace pre-existing MCP server",
    )
  })

  test("keeps a failed registration owned so cleanup removes its runtime entry", async () => {
    const removed: string[] = []
    const context = contextWithMcp({
      add: async () => {},
      list: async () => listOutput([{ name: CONTROL_MCP_NAME, status: { status: "failed", error: "boom" } }]),
      remove: async ({ server }: { server: string }) => {
        removed.push(server)
      },
    })
    const location = resolveBrowserMcpLocationV2(context)
    const registration = browserMcpRegistrationsV2("ws://127.0.0.1:9222/devtools/browser/1", {
      endpoint: "http://127.0.0.1:1234/control",
      token: "secret",
    })[0]!
    markBrowserMcpNameOwnedV2(context, location, registration.name)

    await expect(addBrowserMcpV2(context, location, registration)).rejects.toThrow(
      `${CONTROL_MCP_NAME} is failed: boom`,
    )
    await removeBrowserMcpsV2(context, location, [registration.name])

    expect(removed).toEqual([CONTROL_MCP_NAME])
  })

  test("treats an already-absent owned server as successfully cleaned up", async () => {
    let listCalls = 0
    const context = contextWithMcp({
      list: async () => {
        listCalls++
        return listOutput([{ name: CONTROL_MCP_NAME, status: { status: "connected" } }])
      },
      remove: async () => {
        throw { _tag: "McpServerNotFoundError", server: CONTROL_MCP_NAME, message: "missing" }
      },
    })
    const location = resolveBrowserMcpLocationV2(context)
    markBrowserMcpNameOwnedV2(context, location, CONTROL_MCP_NAME)

    await expect(removeBrowserMcpsV2(context, location, [CONTROL_MCP_NAME])).resolves.toBeUndefined()
    await expect(assertBrowserMcpNamesAvailableV2(context, location, [CONTROL_MCP_NAME])).rejects.toThrow(
      "will not replace pre-existing MCP server",
    )
    expect(listCalls).toBe(1)
  })

  test("preserves ownership when removal fails so cleanup can retry", async () => {
    let removeCalls = 0
    const context = contextWithMcp({
      remove: async () => {
        removeCalls++
        if (removeCalls === 1) throw new Error("offline")
      },
    })
    const location = resolveBrowserMcpLocationV2(context)
    markBrowserMcpNameOwnedV2(context, location, CONTROL_MCP_NAME)

    await expect(removeBrowserMcpsV2(context, location, [CONTROL_MCP_NAME])).rejects.toThrow(
      `Failed to remove ${CONTROL_MCP_NAME}: offline`,
    )
    await expect(removeBrowserMcpsV2(context, location, [CONTROL_MCP_NAME])).resolves.toBeUndefined()
    expect(removeCalls).toBe(2)
  })
})
