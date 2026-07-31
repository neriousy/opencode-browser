#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { realpathSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import { CONTROL_ENDPOINT_ENV, CONTROL_TOKEN_ENV } from "./constants.js"
import { callBrowserControl, type BrowserControlCommand, type BrowserControlStatus } from "./control.js"

export const CONTROL_TOOL_DEFINITIONS = [
  {
    name: "show",
    description: "Select the existing OpenCode TUI Browser tab without creating a new Chrome page.",
    inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
  },
  {
    name: "open",
    description: "Navigate the existing OpenCode TUI Browser tab to an HTTP(S) URL and select it.",
    inputSchema: {
      type: "object" as const,
      properties: { url: { type: "string", minLength: 1, maxLength: 4096 } },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "hide",
    description: "Return to OpenCode without closing the Browser tab or its shared Chromium page.",
    inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
  },
  {
    name: "status",
    description:
      "Report browser visibility, live current URL, last controller-requested URL, and CDP target identity. The CDP targetId is not the Chrome DevTools MCP numeric pageId.",
    inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
  },
] as const

export type ControllerCall = (command: BrowserControlCommand) => BrowserControlStatus | Promise<BrowserControlStatus>

export async function executeControllerTool(name: string, args: unknown, call: ControllerCall) {
  const command = toolCommand(name, args)
  const status = await call(command)
  const result = {
    ...status,
    chromeDevtoolsMcp:
      "Call list_pages, match the existing displayed page by currentUrl/title, then pass that tool's numeric pageId. Do not pass pageTargetId as pageId. expectedUrl may be stale after Chrome DevTools navigation.",
  }
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
  }
}

export function createControllerMcpServer(endpoint: string, token: string) {
  assertControlEndpoint(endpoint)
  if (!token) throw new Error(`${CONTROL_TOKEN_ENV} is required`)

  const server = new Server(
    { name: "opencode-browser-controller", version: "0.2.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "These tools control the one shared page displayed in the OpenCode TUI Browser tab. Use Chrome DevTools MCP list_pages to find it by currentUrl/title and obtain its separate numeric pageId; expectedUrl may be stale after Chrome DevTools navigation. Never call new_page or close_page for the shared page, and never pass its CDP pageTargetId as a Chrome DevTools MCP pageId.",
    },
  )
  const call = (command: BrowserControlCommand) => callBrowserControl(endpoint, token, command)

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...CONTROL_TOOL_DEFINITIONS],
  }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      return await executeControllerTool(request.params.name, request.params.arguments, call)
    } catch (error) {
      return {
        isError: true,
        content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      }
    }
  })
  return server
}

function toolCommand(name: string, args: unknown): BrowserControlCommand {
  if (name === "show" || name === "hide" || name === "status") return { command: name }
  if (name !== "open") throw new Error(`Unknown browser controller tool: ${name}`)
  if (!isRecord(args) || typeof args.url !== "string" || args.url.length === 0) {
    throw new Error("open requires a URL")
  }
  return { command: "open", url: args.url }
}

function assertControlEndpoint(endpoint: string) {
  const url = new URL(endpoint)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/control") {
    throw new Error(`${CONTROL_ENDPOINT_ENV} must be an http://127.0.0.1 loopback control URL`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function main() {
  const endpoint = process.env[CONTROL_ENDPOINT_ENV]
  const token = process.env[CONTROL_TOKEN_ENV]
  if (!endpoint) throw new Error(`${CONTROL_ENDPOINT_ENV} is required`)
  if (!token) throw new Error(`${CONTROL_TOKEN_ENV} is required`)

  const server = createControllerMcpServer(endpoint, token)
  const transport = new StdioServerTransport(process.stdin, process.stdout, {
    maxBufferSize: 1024 * 1024,
  })
  const close = () => void server.close().catch(() => {})
  process.once("SIGINT", close)
  process.once("SIGTERM", close)
  process.once("SIGHUP", close)
  await server.connect(transport)
}

export function isMainModule(entry: string | undefined, moduleUrl: string) {
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return pathToFileURL(entry).href === moduleUrl
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
