#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { Schema } from "effect"
import { realpathSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import { CONTROL_ENDPOINT_ENV, CONTROL_TOKEN_ENV } from "./constants.js"
import { MAX_CONTROL_TAB_ID_LENGTH } from "./control/protocol.js"
import {
  MAX_CONTROL_REQUEST_ID_LENGTH,
  MAX_CONTROL_URL_LENGTH,
  callBrowserControl,
  type BrowserControlCommand,
  type BrowserControlStatus,
} from "./control.js"

const SHOW_TOOL = {
  name: "show",
  description: "Show the selected browser page in OpenCode's integrated tab strip without creating a new page.",
  inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
} as const
const OPEN_TOOL = {
  name: "open",
  description:
    "Default navigation tool. Reuse the selected tracked browser tab, navigate it to an HTTP(S) URL, and show the Browser workspace. Use this for ordinary single-page requests such as open, visit, search, watch, or play.",
  inputSchema: {
    type: "object" as const,
    properties: { url: { type: "string", minLength: 1, maxLength: MAX_CONTROL_URL_LENGTH } },
    required: ["url"],
    additionalProperties: false,
  },
} as const
const TAB_TOOL_DEFINITIONS = [
  {
    name: "new_tab",
    description:
      "Create an additional tracked browser tab and select it. Use only when the user explicitly asks for a new, additional, or separate tab, or when the task must keep multiple pages open concurrently; otherwise use open. requestId is a caller-generated idempotency key; reuse it when retrying the same request.",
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
    description: "List every tracked browser tab and identify the tab selected in the TUI.",
    inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
  },
  {
    name: "select_tab",
    description: "Select a tracked browser tab by its stable OpenCode Browser tab ID and show the Browser workspace.",
    inputSchema: {
      type: "object" as const,
      properties: { tabId: { type: "string", minLength: 1, maxLength: MAX_CONTROL_TAB_ID_LENGTH } },
      required: ["tabId"],
      additionalProperties: false,
    },
  },
  {
    name: "close_tab",
    description: "Close a tracked browser tab by its stable OpenCode Browser tab ID.",
    inputSchema: {
      type: "object" as const,
      properties: { tabId: { type: "string", minLength: 1, maxLength: MAX_CONTROL_TAB_ID_LENGTH } },
      required: ["tabId"],
      additionalProperties: false,
    },
  },
] as const
const HIDE_TOOL = {
  name: "hide",
  description: "Return to OpenCode without closing any browser page.",
  inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
} as const
const STATUS_TOOL = {
  name: "status",
  description:
    "Report browser visibility, live current URL, last controller-requested URL, stable logical tab identity, and current CDP target identity. Neither tabId nor targetId is the Chrome DevTools MCP numeric pageId.",
  inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
} as const

export const CONTROL_TOOL_DEFINITIONS = [SHOW_TOOL, OPEN_TOOL, ...TAB_TOOL_DEFINITIONS, HIDE_TOOL, STATUS_TOOL] as const

export const ControllerOpenArguments = Schema.Struct({
  url: Schema.String.annotate({ message: "open requires a URL" })
    .check(
      Schema.isNonEmpty({ message: "open requires a URL" }),
      Schema.isMaxLength(MAX_CONTROL_URL_LENGTH, { message: "Browser URL is too long" }),
    )
    .annotateKey({ messageMissingKey: "open requires a URL" }),
}).annotate({ message: "open requires a URL" })
export type ControllerOpenArguments = typeof ControllerOpenArguments.Type

export const ControllerNewTabArguments = Schema.Struct({
  requestId: Schema.String.annotate({ message: "new_tab requires requestId" })
    .check(
      Schema.isNonEmpty({ message: "new_tab requires requestId" }),
      Schema.isMaxLength(MAX_CONTROL_REQUEST_ID_LENGTH, { message: "new_tab requestId is too long" }),
    )
    .annotateKey({ messageMissingKey: "new_tab requires requestId" }),
  url: Schema.optionalKey(
    Schema.String.annotate({ message: "new_tab url must be a string" }).check(
      Schema.isNonEmpty({ message: "new_tab url must be a string" }),
      Schema.isMaxLength(MAX_CONTROL_URL_LENGTH, { message: "Browser URL is too long" }),
    ),
  ),
}).annotate({ message: "new_tab requires requestId" })
export type ControllerNewTabArguments = typeof ControllerNewTabArguments.Type

export const ControllerSelectTabArguments = Schema.Struct({
  tabId: Schema.String.annotate({ message: "select_tab requires tabId" })
    .check(
      Schema.isNonEmpty({ message: "select_tab requires tabId" }),
      Schema.isMaxLength(MAX_CONTROL_TAB_ID_LENGTH, { message: "select_tab tabId is too long" }),
    )
    .annotateKey({ messageMissingKey: "select_tab requires tabId" }),
}).annotate({ message: "select_tab requires tabId" })
export type ControllerSelectTabArguments = typeof ControllerSelectTabArguments.Type

export const ControllerCloseTabArguments = Schema.Struct({
  tabId: Schema.String.annotate({ message: "close_tab tabId must be a string" })
    .check(
      Schema.isNonEmpty({ message: "close_tab tabId must be a string" }),
      Schema.isMaxLength(MAX_CONTROL_TAB_ID_LENGTH, { message: "close_tab tabId is too long" }),
    )
    .annotateKey({ messageMissingKey: "close_tab requires tabId" }),
}).annotate({ message: "close_tab requires tabId" })
export type ControllerCloseTabArguments = typeof ControllerCloseTabArguments.Type

const decodeOpenArguments = Schema.decodeUnknownSync(ControllerOpenArguments)
const decodeNewTabArguments = Schema.decodeUnknownSync(ControllerNewTabArguments)
const decodeSelectTabArguments = Schema.decodeUnknownSync(ControllerSelectTabArguments)
const decodeCloseTabArguments = Schema.decodeUnknownSync(ControllerCloseTabArguments)

export type ControllerCall = (command: BrowserControlCommand) => BrowserControlStatus | Promise<BrowserControlStatus>

export async function executeControllerTool(name: string, args: unknown, call: ControllerCall) {
  const command = toolCommand(name, args)
  const status = await call(command)
  const result = {
    ...status,
    chromeDevtoolsMcp: devtoolsGuidance(),
  }
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
  }
}

export function createControllerMcpServer(endpoint: string, token: string) {
  assertControlEndpoint(endpoint)
  if (!token) throw new Error(`${CONTROL_TOKEN_ENV} is required`)
  const allowedTools = new Set<string>(CONTROL_TOOL_DEFINITIONS.map((tool) => tool.name))

  const server = new Server(
    { name: "opencode-browser-controller", version: "0.4.2" },
    {
      capabilities: { tools: {} },
      instructions: controllerInstructions(),
    },
  )
  const call = (command: BrowserControlCommand) => callBrowserControl(endpoint, token, command)

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...CONTROL_TOOL_DEFINITIONS],
  }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      if (!allowedTools.has(request.params.name)) {
        throw new Error(`Unknown browser controller tool: ${request.params.name}`)
      }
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
  if (name === "show" || name === "hide" || name === "status" || name === "list_tabs") return { command: name }
  if (name === "new_tab") {
    const input = decodeToolArguments(decodeNewTabArguments, args)
    if (input.url === undefined) return { command: name, requestId: input.requestId }
    return { command: name, requestId: input.requestId, url: input.url }
  }
  if (name === "select_tab") {
    const input = decodeToolArguments(decodeSelectTabArguments, args)
    return { command: name, tabId: input.tabId }
  }
  if (name === "close_tab") {
    const input = decodeToolArguments(decodeCloseTabArguments, args)
    return { command: name, tabId: input.tabId }
  }
  if (name !== "open") throw new Error(`Unknown browser controller tool: ${name}`)
  const input = decodeToolArguments(decodeOpenArguments, args)
  return { command: "open", url: input.url }
}

function decodeToolArguments<A>(decode: (input: unknown) => A, input: unknown): A {
  try {
    return decode(input)
  } catch (error) {
    if (!Schema.isSchemaError(error)) throw error
    throw new Error(error.message.split("\n", 1)[0], { cause: error })
  }
}

function controllerInstructions() {
  return `These tools control the tracked browser tabs displayed in the OpenCode TUI Browser workspace. A selected tracked browser tab always exists. For any ordinary single-destination request, use open so the selected tab—including the initial welcome tab—is reused. Use new_tab only when the user explicitly requests another tab or the task must keep multiple pages open at the same time. Do not use new_tab merely because the destination differs from the selected page. ${devtoolsGuidance()}`
}

function devtoolsGuidance() {
  return "Call Chrome DevTools MCP list_pages and match by URL/title, then pass its numeric pageId. Do not pass this controller's tabId or targetId as pageId. tabId is the stable OpenCode Browser identity used by select_tab and close_tab; targetId is current CDP metadata and can change when a failed page is recovered. URL/title matching is ambiguous when pages share both values; there is no deterministic targetId-to-pageId conversion. Chrome DevTools MCP must not create or close pages. Navigate the selected tracked page with this controller's open tool. Use this controller's new_tab and close_tab tools only to create an additional tracked page or close a tracked page. expectedUrl may be stale after Chrome DevTools navigation."
}

function assertControlEndpoint(endpoint: string) {
  const url = new URL(endpoint)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/control") {
    throw new Error(`${CONTROL_ENDPOINT_ENV} must be an http://127.0.0.1 loopback control URL`)
  }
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
