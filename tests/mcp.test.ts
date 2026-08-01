import { describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { TuiPluginApi } from "@opencode-ai/plugin/v1/tui"
import {
  CONTROLLER_MCP_MODE_MULTI_TAB,
  CONTROLLER_MCP_MODE_SINGLE_PAGE,
  CONTROL_MCP_MODE_ENV,
  CONTROL_MCP_NAME,
  DEVTOOLS_MCP_NAME,
} from "../src/constants.js"
import { createControllerMcpServer, executeControllerTool } from "../src/controller-mcp.js"
import { addBrowserMcp, assertLoopbackWebSocketEndpoint, browserMcpRegistrations } from "../src/mcp.js"

describe("MCP registration", () => {
  test("uses fixed names and routes official Chrome DevTools MCP to the shared browser", () => {
    const registrations = browserMcpRegistrations(
      "ws://127.0.0.1:9222/devtools/browser/browser-1",
      { endpoint: "http://127.0.0.1:1234/control", token: "secret" },
      { nodeCommand: "/node", npxCommand: "/npx" },
    )

    expect(registrations.map((item) => item.name)).toEqual([CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME])
    expect(registrations[0]?.config.command[0]).toBe("/node")
    expect(registrations[0]?.config.environment?.[CONTROL_MCP_MODE_ENV]).toBe(CONTROLLER_MCP_MODE_SINGLE_PAGE)
    expect(registrations[1]?.config.command).toEqual([
      "/npx",
      "-y",
      "chrome-devtools-mcp@1.6.0",
      "--wsEndpoint=ws://127.0.0.1:9222/devtools/browser/browser-1",
      "--experimentalPageIdRouting",
      "--no-usage-statistics",
      "--no-performance-crux",
    ])
  })

  test("rejects non-loopback and unencrypted DevTools endpoints", () => {
    expect(() => assertLoopbackWebSocketEndpoint("ws://example.com/devtools/browser/1")).toThrow("loopback")
    expect(() => assertLoopbackWebSocketEndpoint("wss://127.0.0.1/devtools/browser/1")).toThrow("loopback")
  })

  test("controller tool output distinguishes CDP targetId from Chrome's numeric pageId", async () => {
    const commands: unknown[] = []
    const result = await executeControllerTool("status", {}, (command) => {
      commands.push(command)
      return {
        visible: false,
        pageTargetId: "cdp-target",
        currentUrl: "https://devtools.example/changed",
        expectedUrl: "data:text/html,OpenCode",
        tabs: [
          {
            targetId: "cdp-target",
            title: "Changed in DevTools",
            url: "https://devtools.example/changed",
            loading: false,
            selected: true,
          },
        ],
      }
    })

    expect(commands).toEqual([{ command: "status" }])
    expect(result.structuredContent.pageTargetId).toBe("cdp-target")
    expect(result.structuredContent.tabs).toEqual([
      {
        targetId: "cdp-target",
        title: "Changed in DevTools",
        url: "https://devtools.example/changed",
        loading: false,
        selected: true,
      },
    ])
    expect(result.structuredContent.chromeDevtoolsMcp).toContain("numeric pageId")
    expect(result.structuredContent.chromeDevtoolsMcp).toContain("Do not pass a targetId")
    expect(result.structuredContent.chromeDevtoolsMcp).toContain("expectedUrl may be stale")
  })

  test("maps MCP lifecycle tools to controller commands without losing optional arguments", async () => {
    const commands: unknown[] = []
    const call = (command: unknown) => {
      commands.push(command)
      return {
        visible: true,
        pageTargetId: "target-2",
        currentUrl: "https://second.example.test",
        expectedUrl: "https://second.example.test",
        tabs: [],
      }
    }

    await executeControllerTool("new_tab", { requestId: "new-1" }, call)
    await executeControllerTool("new_tab", { requestId: "new-2", url: "https://second.example.test" }, call)
    await executeControllerTool("list_tabs", {}, call)
    await executeControllerTool("select_tab", { targetId: "target-2" }, call)
    await executeControllerTool("close_tab", { targetId: "target-2" }, call)

    expect(commands).toEqual([
      { command: "new_tab", requestId: "new-1" },
      { command: "new_tab", requestId: "new-2", url: "https://second.example.test" },
      { command: "list_tabs" },
      { command: "select_tab", targetId: "target-2" },
      { command: "close_tab", targetId: "target-2" },
    ])
  })

  test("rejects invalid MCP lifecycle arguments before contacting the controller", async () => {
    const unreachable = () => {
      throw new Error("controller should not be called")
    }

    await expect(executeControllerTool("new_tab", { requestId: "new-1", url: "" }, unreachable)).rejects.toThrow(
      "new_tab url must be a string",
    )
    await expect(executeControllerTool("new_tab", {}, unreachable)).rejects.toThrow("new_tab requires requestId")
    await expect(executeControllerTool("select_tab", {}, unreachable)).rejects.toThrow("select_tab requires targetId")
    await expect(executeControllerTool("close_tab", {}, unreachable)).rejects.toThrow("close_tab requires targetId")
    await expect(executeControllerTool("close_tab", { targetId: 1 }, unreachable)).rejects.toThrow(
      "close_tab targetId must be a string",
    )
  })

  test("controller MCP advertises tracked-tab ownership and exposes lifecycle tools", async () => {
    const server = createControllerMcpServer("http://127.0.0.1:1234/control", "secret", CONTROLLER_MCP_MODE_MULTI_TAB)
    const client = new Client({ name: "test-client", version: "1.0.0" })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)

      expect(client.getInstructions()).toContain("controller's new_tab and close_tab")
      expect(client.getInstructions()).toContain("numeric pageId")
      expect(client.getInstructions()).toContain("expectedUrl may be stale")
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
        "show",
        "open",
        "new_tab",
        "list_tabs",
        "select_tab",
        "close_tab",
        "hide",
        "status",
      ])
    } finally {
      await client.close()
      await server.close()
    }
  })

  test("controller MCP limits V1 to the single-page contract", async () => {
    const server = createControllerMcpServer("http://127.0.0.1:1234/control", "secret", CONTROLLER_MCP_MODE_SINGLE_PAGE)
    const client = new Client({ name: "test-client", version: "1.0.0" })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)

      expect(client.getInstructions()).toContain("one shared Chromium page")
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["show", "open", "hide", "status"])
      const unsupported = await client.callTool({
        name: "new_tab",
        arguments: { requestId: "must-not-run" },
      })
      expect(unsupported.isError).toBe(true)
      expect(unsupported.content).toEqual([
        { type: "text", text: "new_tab is unavailable in the single-page controller" },
      ])
    } finally {
      await client.close()
      await server.close()
    }
  })

  test("checks both transport errors and returned MCP status", async () => {
    const registration = browserMcpRegistrations("ws://127.0.0.1:9222/devtools/browser/browser-1", {
      endpoint: "http://127.0.0.1:1234/control",
      token: "secret",
    })[0]!
    const apiError = {
      client: { mcp: { add: async () => ({ error: { message: "bad request" } }) } },
    } as unknown as TuiPluginApi
    const apiFailed = {
      client: {
        mcp: {
          add: async () => ({ data: { [registration.name]: { status: "failed", error: "boom" } } }),
        },
      },
    } as unknown as TuiPluginApi

    expect(addBrowserMcp(apiError, registration)).rejects.toThrow("bad request")
    expect(addBrowserMcp(apiFailed, registration)).rejects.toThrow("failed: boom")
  })
})
