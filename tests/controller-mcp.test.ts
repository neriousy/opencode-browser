import { describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { createControllerMcpServer, executeControllerTool } from "../src/controller-mcp.js"

const packageManifest = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as { version: string }

describe("browser controller MCP", () => {
  test("controller output distinguishes stable tabId, current targetId, and Chrome's numeric pageId", async () => {
    const commands: unknown[] = []
    const result = await executeControllerTool("status", {}, (command) => {
      commands.push(command)
      return {
        visible: false,
        tabId: "browser-tab",
        targetId: "cdp-target",
        currentUrl: "https://devtools.example/changed",
        expectedUrl: "data:text/html,OpenCode",
        tabs: [
          {
            tabId: "browser-tab",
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
    expect(result.structuredContent).toMatchObject({ tabId: "browser-tab", targetId: "cdp-target" })
    expect(result.structuredContent.tabs).toEqual([
      {
        tabId: "browser-tab",
        targetId: "cdp-target",
        title: "Changed in DevTools",
        url: "https://devtools.example/changed",
        loading: false,
        selected: true,
      },
    ])
    expect(result.structuredContent.chromeDevtoolsMcp).toContain("numeric pageId")
    expect(result.structuredContent.chromeDevtoolsMcp).toContain("Do not pass this controller's tabId or targetId")
    expect(result.structuredContent.chromeDevtoolsMcp).toContain("targetId is current CDP metadata")
    expect(result.structuredContent.chromeDevtoolsMcp).toContain("expectedUrl may be stale")
  })

  test("maps MCP lifecycle tools to controller commands without losing optional arguments", async () => {
    const commands: unknown[] = []
    const call = (command: unknown) => {
      commands.push(command)
      return {
        visible: true,
        tabId: "tab-2",
        targetId: "target-2",
        currentUrl: "https://second.example.test",
        expectedUrl: "https://second.example.test",
        tabs: [],
      }
    }

    await executeControllerTool("new_tab", { requestId: "new-1" }, call)
    await executeControllerTool("new_tab", { requestId: "new-2", url: "https://second.example.test" }, call)
    await executeControllerTool("list_tabs", {}, call)
    await executeControllerTool("select_tab", { tabId: "tab-2" }, call)
    await executeControllerTool("close_tab", { tabId: "tab-2" }, call)

    expect(commands).toEqual([
      { command: "new_tab", requestId: "new-1" },
      { command: "new_tab", requestId: "new-2", url: "https://second.example.test" },
      { command: "list_tabs" },
      { command: "select_tab", tabId: "tab-2" },
      { command: "close_tab", tabId: "tab-2" },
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
    await expect(executeControllerTool("select_tab", {}, unreachable)).rejects.toThrow("select_tab requires tabId")
    await expect(executeControllerTool("close_tab", {}, unreachable)).rejects.toThrow("close_tab requires tabId")
    await expect(executeControllerTool("close_tab", { tabId: 1 }, unreachable)).rejects.toThrow(
      "close_tab tabId must be a string",
    )
  })

  test("preserves tool-specific validation for malformed MCP argument payloads", async () => {
    const unreachable = () => {
      throw new Error("controller should not be called")
    }
    const longRequestId = "r".repeat(129)
    const longTabId = "t".repeat(129)
    const longUrl = "u".repeat(4 * 1024 + 1)

    await expect(executeControllerTool("open", null, unreachable)).rejects.toThrow("open requires a URL")
    await expect(executeControllerTool("open", { url: 1 }, unreachable)).rejects.toThrow("open requires a URL")
    await expect(executeControllerTool("open", { url: longUrl }, unreachable)).rejects.toThrow(
      "Browser URL is too long",
    )
    await expect(executeControllerTool("new_tab", [], unreachable)).rejects.toThrow("new_tab requires requestId")
    await expect(executeControllerTool("new_tab", { requestId: longRequestId }, unreachable)).rejects.toThrow(
      "new_tab requestId is too long",
    )
    await expect(
      executeControllerTool("new_tab", { requestId: "new-long-url", url: longUrl }, unreachable),
    ).rejects.toThrow("Browser URL is too long")
    await expect(executeControllerTool("select_tab", { tabId: 1 }, unreachable)).rejects.toThrow(
      "select_tab requires tabId",
    )
    await expect(executeControllerTool("select_tab", { tabId: longTabId }, unreachable)).rejects.toThrow(
      "select_tab tabId is too long",
    )
    await expect(executeControllerTool("close_tab", null, unreachable)).rejects.toThrow("close_tab requires tabId")
    await expect(executeControllerTool("close_tab", { tabId: "" }, unreachable)).rejects.toThrow(
      "close_tab tabId must be a string",
    )
    await expect(executeControllerTool("close_tab", { tabId: longTabId }, unreachable)).rejects.toThrow(
      "close_tab tabId is too long",
    )
  })

  test("controller MCP advertises tracked-tab ownership and exposes lifecycle tools", async () => {
    const server = createControllerMcpServer("http://127.0.0.1:1234/control", "secret")
    const client = new Client({ name: "test-client", version: "1.0.0" })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)

      const instructions = client.getInstructions()
      expect(client.getServerVersion()?.version).toBe(packageManifest.version)
      expect(instructions).toContain("For any ordinary single-destination request, use open")
      expect(instructions).toContain("Use new_tab only")
      expect(instructions).toContain("Do not use new_tab merely")
      expect(instructions).toContain("in the background")
      expect(instructions).toContain("never changes the active OpenCode workspace")
      expect(instructions).toContain("controller's new_tab and close_tab")
      expect(instructions).toContain("numeric pageId")
      expect(instructions).toContain("expectedUrl may be stale")
      const tools = (await client.listTools()).tools
      expect(tools.map((tool) => tool.name)).toEqual([
        "open",
        "new_tab",
        "list_tabs",
        "select_tab",
        "close_tab",
        "status",
      ])
      expect(tools.find((tool) => tool.name === "open")?.description).toContain("Default background navigation tool")
      expect(tools.find((tool) => tool.name === "open")?.description).toContain("ordinary single-page requests")
      expect(tools.find((tool) => tool.name === "open")?.description).toContain("background")
      expect(tools.find((tool) => tool.name === "new_tab")?.description).toContain("additional tracked browser tab")
      expect(tools.find((tool) => tool.name === "new_tab")?.description).toContain("otherwise use open")
      expect(tools.find((tool) => tool.name === "select_tab")?.description).toContain("without showing")
      expect(tools.find((tool) => tool.name === "select_tab")?.inputSchema).toMatchObject({
        properties: { tabId: { type: "string" } },
        required: ["tabId"],
      })
      expect(tools.find((tool) => tool.name === "select_tab")?.inputSchema.properties).not.toHaveProperty("targetId")
    } finally {
      await client.close()
      await server.close()
    }
  })
})
