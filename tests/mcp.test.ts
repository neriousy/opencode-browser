import { describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { TuiPluginApi } from "@opencode-ai/plugin/v1/tui"
import { createControllerMcpServer, executeControllerTool } from "../src/controller-mcp.js"
import { CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME } from "../src/constants.js"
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
      }
    })

    expect(commands).toEqual([{ command: "status" }])
    expect(result.structuredContent.pageTargetId).toBe("cdp-target")
    expect(result.structuredContent.chromeDevtoolsMcp).toContain("numeric pageId")
    expect(result.structuredContent.chromeDevtoolsMcp).toContain("Do not pass pageTargetId")
    expect(result.structuredContent.chromeDevtoolsMcp).toContain("currentUrl")
    expect(result.structuredContent.chromeDevtoolsMcp).toContain("expectedUrl may be stale")
  })

  test("controller MCP advertises page ownership instructions and only the four control tools", async () => {
    const server = createControllerMcpServer("http://127.0.0.1:1234/control", "secret")
    const client = new Client({ name: "test-client", version: "1.0.0" })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)

      expect(client.getInstructions()).toContain("Never call new_page or close_page")
      expect(client.getInstructions()).toContain("numeric pageId")
      expect(client.getInstructions()).toContain("expectedUrl may be stale")
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["show", "open", "hide", "status"])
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
