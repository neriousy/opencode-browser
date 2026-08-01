#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { realpathSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  CONTROLLER_MCP_MODE_MULTI_TAB,
  CONTROLLER_MCP_MODE_SINGLE_PAGE,
  CONTROL_ENDPOINT_ENV,
  CONTROL_MCP_MODE_ENV,
  CONTROL_TOKEN_ENV,
  type ControllerMcpMode,
} from "./constants.js"
import {
  MAX_CONTROL_REQUEST_ID_LENGTH,
  MAX_CONTROL_TARGET_ID_LENGTH,
  MAX_CONTROL_URL_LENGTH,
  callBrowserControl,
  type BrowserControlCommand,
  type BrowserControlStatus,
} from "./control.js"

const SHOW_TOOL = {
  name: "show",
  description: "Select the existing OpenCode TUI Browser tab without creating a new Chrome page.",
  inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
} as const
const OPEN_TOOL = {
  name: "open",
  description: "Navigate the selected Chromium tab to an HTTP(S) URL and show the OpenCode Browser workspace.",
  inputSchema: {
    type: "object" as const,
    properties: { url: { type: "string", minLength: 1, maxLength: MAX_CONTROL_URL_LENGTH } },
    required: ["url"],
    additionalProperties: false,
  },
} as const
const MULTI_TAB_TOOL_DEFINITIONS = [
  {
    name: "new_tab",
    description:
      "Create and select a tracked Chromium tab. requestId is a caller-generated idempotency key; reuse it when retrying the same request.",
    inputSchema: {
      type: "object" as const,
      properties: {
        requestId: { type: "string", minLength: 1, maxLength: MAX_CONTROL_REQUEST_ID_LENGTH },
        url: { type: "string", minLength: 1, maxLength: MAX_CONTROL_URL_LENGTH },
      },
      required: ["requestId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_tabs",
    description: "List every tracked Chromium tab and identify the tab selected in the TUI.",
    inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
  },
  {
    name: "select_tab",
    description: "Select a tracked Chromium tab by its stable CDP target ID and show the Browser workspace.",
    inputSchema: {
      type: "object" as const,
      properties: { targetId: { type: "string", minLength: 1, maxLength: MAX_CONTROL_TARGET_ID_LENGTH } },
      required: ["targetId"],
      additionalProperties: false,
    },
  },
  {
    name: "close_tab",
    description: "Close a tracked Chromium tab by its stable target ID.",
    inputSchema: {
      type: "object" as const,
      properties: { targetId: { type: "string", minLength: 1, maxLength: MAX_CONTROL_TARGET_ID_LENGTH } },
      required: ["targetId"],
      additionalProperties: false,
    },
  },
] as const
const HIDE_TOOL = {
  name: "hide",
  description: "Return to OpenCode without closing the Browser tab or its shared Chromium page.",
  inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
} as const
const STATUS_TOOL = {
  name: "status",
  description:
    "Report browser visibility, live current URL, last controller-requested URL, and CDP target identity. The CDP targetId is not the Chrome DevTools MCP numeric pageId.",
  inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
} as const

export const SINGLE_PAGE_CONTROL_TOOL_DEFINITIONS = [SHOW_TOOL, OPEN_TOOL, HIDE_TOOL, STATUS_TOOL] as const
export const CONTROL_TOOL_DEFINITIONS = [
  SHOW_TOOL,
  OPEN_TOOL,
  ...MULTI_TAB_TOOL_DEFINITIONS,
  HIDE_TOOL,
  STATUS_TOOL,
] as const

export type ControllerCall = (command: BrowserControlCommand) => BrowserControlStatus | Promise<BrowserControlStatus>

export async function executeControllerTool(
  name: string,
  args: unknown,
  call: ControllerCall,
  mode: ControllerMcpMode = CONTROLLER_MCP_MODE_MULTI_TAB,
) {
  const command = toolCommand(name, args)
  const status = await call(command)
  const result = {
    ...status,
    chromeDevtoolsMcp: devtoolsGuidance(mode),
  }
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
  }
}

export function createControllerMcpServer(
  endpoint: string,
  token: string,
  mode: ControllerMcpMode = CONTROLLER_MCP_MODE_SINGLE_PAGE,
) {
  assertControlEndpoint(endpoint)
  if (!token) throw new Error(`${CONTROL_TOKEN_ENV} is required`)
  const tools = mode === CONTROLLER_MCP_MODE_MULTI_TAB ? CONTROL_TOOL_DEFINITIONS : SINGLE_PAGE_CONTROL_TOOL_DEFINITIONS
  const allowedTools = new Set<string>(tools.map((tool) => tool.name))

  const server = new Server(
    { name: "opencode-browser-controller", version: "0.3.0" },
    {
      capabilities: { tools: {} },
      instructions: controllerInstructions(mode),
    },
  )
  const call = (command: BrowserControlCommand) => callBrowserControl(endpoint, token, command)

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...tools],
  }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      if (!allowedTools.has(request.params.name)) {
        throw new Error(`${request.params.name} is unavailable in the ${mode} controller`)
      }
      return await executeControllerTool(request.params.name, request.params.arguments, call, mode)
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
  if (name === "show" || name === "hide" || name === "status" || name === "list_tabs") return { command: name }
  if (name === "new_tab") {
    if (!isRecord(args) || typeof args.requestId !== "string" || args.requestId.length === 0) {
      throw new Error("new_tab requires requestId")
    }
    if (args.requestId.length > MAX_CONTROL_REQUEST_ID_LENGTH) throw new Error("new_tab requestId is too long")
    if (args.url === undefined) return { command: name, requestId: args.requestId }
    if (typeof args.url !== "string" || args.url.length === 0) throw new Error("new_tab url must be a string")
    return { command: name, requestId: args.requestId, url: args.url }
  }
  if (name === "select_tab") {
    if (!isRecord(args) || typeof args.targetId !== "string" || args.targetId.length === 0) {
      throw new Error("select_tab requires targetId")
    }
    return { command: name, targetId: args.targetId }
  }
  if (name === "close_tab") {
    if (!isRecord(args) || args.targetId === undefined) throw new Error("close_tab requires targetId")
    if (typeof args.targetId !== "string" || args.targetId.length === 0)
      throw new Error("close_tab targetId must be a string")
    return { command: name, targetId: args.targetId }
  }
  if (name !== "open") throw new Error(`Unknown browser controller tool: ${name}`)
  if (!isRecord(args) || typeof args.url !== "string" || args.url.length === 0) {
    throw new Error("open requires a URL")
  }
  return { command: "open", url: args.url }
}

function controllerInstructions(mode: ControllerMcpMode) {
  if (mode === CONTROLLER_MCP_MODE_SINGLE_PAGE) {
    return `These tools control one shared Chromium page displayed in the OpenCode TUI Browser. ${devtoolsGuidance(mode)}`
  }
  return `These tools control the tracked Chromium tabs displayed in the OpenCode TUI Browser workspace. ${devtoolsGuidance(mode)}`
}

function devtoolsGuidance(mode: ControllerMcpMode) {
  const lifecycle =
    mode === CONTROLLER_MCP_MODE_MULTI_TAB
      ? " Use this controller's new_tab and close_tab tools for page lifecycle."
      : " Do not create or close the shared page with Chrome DevTools MCP."
  return `Call Chrome DevTools MCP list_pages and match by URL/title, then pass its numeric pageId. Do not pass a targetId as pageId. URL/title matching is ambiguous when pages share both values; there is no deterministic targetId-to-pageId conversion.${lifecycle} expectedUrl may be stale after Chrome DevTools navigation.`
}

export function parseControllerMcpMode(value: string | undefined): ControllerMcpMode {
  if (value === undefined || value === CONTROLLER_MCP_MODE_SINGLE_PAGE) return CONTROLLER_MCP_MODE_SINGLE_PAGE
  if (value === CONTROLLER_MCP_MODE_MULTI_TAB) return CONTROLLER_MCP_MODE_MULTI_TAB
  throw new Error(
    `${CONTROL_MCP_MODE_ENV} must be ${CONTROLLER_MCP_MODE_SINGLE_PAGE} or ${CONTROLLER_MCP_MODE_MULTI_TAB}`,
  )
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

  const server = createControllerMcpServer(endpoint, token, parseControllerMcpMode(process.env[CONTROL_MCP_MODE_ENV]))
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
