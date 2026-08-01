import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode-ai/plugin/tui"
import { CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME } from "../src/constants.js"
import {
  addBrowserMcp,
  assertBrowserMcpNamesAvailable,
  assertLoopbackWebSocketEndpoint,
  browserMcpRegistrations,
  removeBrowserMcps,
  resolveBrowserMcpLocation,
  type McpLocation,
} from "../src/mcp.js"

type McpClient = Plugin.Context["client"]["mcp"]

function contextWithMcp(
  mcp: Partial<McpClient>,
  location: McpLocation | null = { directory: "/workspace" },
  defaultLocation: McpLocation = { directory: "/default" },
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

describe("OpenCode MCP registration", () => {
  test("uses fixed names, v2 config fields, and the shared loopback browser endpoint", () => {
    const registrations = browserMcpRegistrations(
      "ws://127.0.0.1:9222/devtools/browser/browser-1",
      { endpoint: "http://127.0.0.1:1234/control", token: "secret" },
      { nodeCommand: "/node" },
    )

    expect(registrations.map((item) => item.name)).toEqual([CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME])
    expect(registrations[0]?.config).toEqual({
      type: "local",
      command: ["/node", expect.stringContaining("controller-mcp.js")],
      environment: {
        OPENCODE_BROWSER_CONTROL_ENDPOINT: "http://127.0.0.1:1234/control",
        OPENCODE_BROWSER_CONTROL_TOKEN: "secret",
      },
      disabled: false,
      timeout: { catalog: 10_000 },
    })
    expect(registrations[1]?.config).toEqual({
      type: "local",
      command: [
        "/node",
        expect.stringContaining("chrome-devtools-mcp.js"),
        "--wsEndpoint=ws://127.0.0.1:9222/devtools/browser/browser-1",
        "--experimentalPageIdRouting",
        "--no-usage-statistics",
        "--no-performance-crux",
        "--screenshot-format=webp",
        "--screenshot-quality=80",
        "--screenshot-max-width=640",
        "--screenshot-max-height=640",
      ],
      environment: {
        CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1",
      },
      disabled: false,
      timeout: { catalog: 30_000 },
    })
    expect("enabled" in registrations[0]!.config).toBe(false)
  })

  test("rejects remote and encrypted DevTools endpoints", () => {
    expect(() => assertLoopbackWebSocketEndpoint("ws://example.com/devtools/browser/1")).toThrow("loopback")
    expect(() => assertLoopbackWebSocketEndpoint("wss://127.0.0.1/devtools/browser/1")).toThrow("loopback")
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
    const location = resolveBrowserMcpLocation(context)
    current.directory = "/changed"
    current.workspaceID = "workspace-2"

    await assertBrowserMcpNamesAvailable(context, location, [CONTROL_MCP_NAME])

    expect(location).toEqual({ directory: "/workspace", workspaceID: "workspace-1" })
    expect(calls).toEqual([{ location: { directory: "/workspace", workspace: "workspace-1" } }])
  })

  test("uses the data default when no current location exists", () => {
    const context = contextWithMcp({}, null, { directory: "/default", workspaceID: "workspace-default" })
    expect(resolveBrowserMcpLocation(context)).toEqual({
      directory: "/default",
      workspaceID: "workspace-default",
    })
  })

  test("rejects malformed MCP list payloads at the client boundary", async () => {
    const context = contextWithMcp({
      list: async () => ({ data: [{ name: CONTROL_MCP_NAME, status: { status: "failed" } }] }),
    })
    const location = resolveBrowserMcpLocation(context)

    await expect(assertBrowserMcpNamesAvailable(context, location, [CONTROL_MCP_NAME])).rejects.toThrow(
      "OpenCode returned an invalid MCP server list",
    )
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
    const location = resolveBrowserMcpLocation(context)

    await expect(assertBrowserMcpNamesAvailable(context, location, [CONTROL_MCP_NAME])).rejects.toThrow(
      `will not replace pre-existing MCP server: ${CONTROL_MCP_NAME}`,
    )
    expect(addCalls).toBe(0)
    expect(removeCalls).toBe(0)
  })

  test("uses add then list, checks connected status, and deduplicates explicit cleanup", async () => {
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
    const registration = browserMcpRegistrations("ws://127.0.0.1:9222/devtools/browser/1", {
      endpoint: "http://127.0.0.1:1234/control",
      token: "secret",
    })[0]!
    const abort = new AbortController()

    await addBrowserMcp(context, location, registration, abort.signal)
    await removeBrowserMcps(context, location, [CONTROL_MCP_NAME, CONTROL_MCP_NAME], abort.signal)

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
        operation: "remove",
        input: { server: CONTROL_MCP_NAME, location: { directory: "/workspace", workspace: "workspace-1" } },
        signal: abort.signal,
      },
    ])
  })

  test("does not let process-local state bypass fixed-name conflicts", async () => {
    const context = contextWithMcp({
      list: async () => listOutput([{ name: CONTROL_MCP_NAME, status: { status: "connected" } }]),
    })
    const first = { directory: "/workspace", workspaceID: "first" }
    const second = { directory: "/workspace", workspaceID: "second" }
    await expect(assertBrowserMcpNamesAvailable(context, first, [CONTROL_MCP_NAME])).rejects.toThrow(
      "will not replace pre-existing MCP server",
    )
    await expect(assertBrowserMcpNamesAvailable(context, second, [CONTROL_MCP_NAME])).rejects.toThrow(
      "will not replace pre-existing MCP server",
    )
  })

  test("lets the root lease clean up a failed registration attempt", async () => {
    const removed: string[] = []
    const context = contextWithMcp({
      add: async () => {},
      list: async () => listOutput([{ name: CONTROL_MCP_NAME, status: { status: "failed", error: "boom" } }]),
      remove: async ({ server }: { server: string }) => {
        removed.push(server)
      },
    })
    const location = resolveBrowserMcpLocation(context)
    const registration = browserMcpRegistrations("ws://127.0.0.1:9222/devtools/browser/1", {
      endpoint: "http://127.0.0.1:1234/control",
      token: "secret",
    })[0]!
    await expect(addBrowserMcp(context, location, registration)).rejects.toThrow(`${CONTROL_MCP_NAME} is failed: boom`)
    await removeBrowserMcps(context, location, [registration.name])

    expect(removed).toEqual([CONTROL_MCP_NAME])
  })

  test("rejects malformed post-registration MCP status payloads", async () => {
    const context = contextWithMcp({
      add: async () => {},
      list: async () => ({ data: "connected" }),
    })
    const location = resolveBrowserMcpLocation(context)
    const registration = browserMcpRegistrations("ws://127.0.0.1:9222/devtools/browser/1", {
      endpoint: "http://127.0.0.1:1234/control",
      token: "secret",
    })[0]!

    await expect(addBrowserMcp(context, location, registration)).rejects.toThrow(
      "OpenCode returned an invalid MCP server list",
    )
  })

  test("treats an already-absent leased server as successfully cleaned up", async () => {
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
    const location = resolveBrowserMcpLocation(context)
    await expect(removeBrowserMcps(context, location, [CONTROL_MCP_NAME])).resolves.toBeUndefined()
    await expect(assertBrowserMcpNamesAvailable(context, location, [CONTROL_MCP_NAME])).rejects.toThrow(
      "will not replace pre-existing MCP server",
    )
    expect(listCalls).toBe(1)
  })

  test("allows the root lease to retry cleanup after a removal failure", async () => {
    let removeCalls = 0
    const context = contextWithMcp({
      remove: async () => {
        removeCalls++
        if (removeCalls === 1) throw new Error("offline")
      },
    })
    const location = resolveBrowserMcpLocation(context)
    await expect(removeBrowserMcps(context, location, [CONTROL_MCP_NAME])).rejects.toThrow(
      `Failed to remove ${CONTROL_MCP_NAME}: offline`,
    )
    await expect(removeBrowserMcps(context, location, [CONTROL_MCP_NAME])).resolves.toBeUndefined()
    expect(removeCalls).toBe(2)
  })
})
