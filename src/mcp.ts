import type { Plugin } from "@opencode-ai/plugin/tui"
import { Schema } from "effect"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { CONTROL_ENDPOINT_ENV, CONTROL_MCP_NAME, CONTROL_TOKEN_ENV, DEVTOOLS_MCP_NAME } from "./constants.js"
import type { BrowserControlServer } from "./control.js"

export type McpLocation = {
  readonly directory: string
  readonly workspaceID?: string
}

export type LocalMcpConfig = {
  readonly type: "local"
  readonly command: readonly string[]
  readonly environment?: Readonly<Record<string, string>>
  readonly disabled: false
  readonly timeout: {
    readonly catalog: number
  }
}

export type McpRegistration = {
  readonly name: string
  readonly config: LocalMcpConfig
}

const require = createRequire(import.meta.url)
const DEVTOOLS_MCP_ENTRY = require.resolve("chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js")
export const DEVTOOLS_SCREENSHOT_ARGUMENTS = [
  "--screenshot-format=webp",
  "--screenshot-quality=80",
  "--screenshot-max-width=640",
  "--screenshot-max-height=640",
] as const

export const McpServer = Schema.Struct({
  name: Schema.String,
  status: Schema.Union([
    Schema.Struct({ status: Schema.Literal("connected") }),
    Schema.Struct({ status: Schema.Literal("pending") }),
    Schema.Struct({ status: Schema.Literal("disabled") }),
    Schema.Struct({ status: Schema.Literal("failed"), error: Schema.String }),
    Schema.Struct({ status: Schema.Literal("needs_auth") }),
    Schema.Struct({ status: Schema.Literal("needs_client_registration"), error: Schema.String }),
  ]),
})
export type McpServer = typeof McpServer.Type

export const McpListOutput = Schema.Struct({ data: Schema.Array(McpServer) })
export type McpListOutput = typeof McpListOutput.Type

const decodeMcpListOutput = Schema.decodeUnknownSync(McpListOutput)
const McpServerNotFoundError = Schema.Struct({ _tag: Schema.Literal("McpServerNotFoundError") })
const ErrorWithMessage = Schema.Struct({ message: Schema.String })
const isMcpServerNotFoundError = Schema.is(McpServerNotFoundError)
const isErrorWithMessage = Schema.is(ErrorWithMessage)
const isErrorString = Schema.is(Schema.String)

export function resolveBrowserMcpLocation(context: Plugin.Context): McpLocation {
  const location = context.location ?? context.data.location.default()
  return {
    directory: location.directory,
    ...(location.workspaceID === undefined ? {} : { workspaceID: location.workspaceID }),
  }
}

export function browserMcpRegistrations(
  webSocketEndpoint: string,
  control: Pick<BrowserControlServer, "endpoint" | "token">,
  options: { nodeCommand?: string } = {},
): McpRegistration[] {
  assertLoopbackWebSocketEndpoint(webSocketEndpoint)
  return [
    {
      name: CONTROL_MCP_NAME,
      config: {
        type: "local",
        command: [options.nodeCommand ?? "node", fileURLToPath(new URL("./controller-mcp.js", import.meta.url))],
        environment: {
          [CONTROL_ENDPOINT_ENV]: control.endpoint,
          [CONTROL_TOKEN_ENV]: control.token,
        },
        disabled: false,
        timeout: { catalog: 10_000 },
      },
    },
    {
      name: DEVTOOLS_MCP_NAME,
      config: {
        type: "local",
        command: [
          options.nodeCommand ?? "node",
          DEVTOOLS_MCP_ENTRY,
          `--wsEndpoint=${webSocketEndpoint}`,
          "--experimentalPageIdRouting",
          "--no-usage-statistics",
          "--no-performance-crux",
          ...DEVTOOLS_SCREENSHOT_ARGUMENTS,
        ],
        environment: {
          CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1",
        },
        disabled: false,
        timeout: { catalog: 30_000 },
      },
    },
  ]
}

export async function assertBrowserMcpNamesAvailable(
  context: Plugin.Context,
  location: McpLocation,
  names: readonly string[],
) {
  let servers: McpListOutput
  try {
    servers = decodeMcpList(await context.client.mcp.list({ location: queryLocation(location) }))
  } catch (error) {
    throw new Error(`Failed to inspect existing MCP servers: ${formatError(error)}`, { cause: error })
  }

  const existing = new Set(servers.data.map((server) => server.name))
  const conflicts = names.filter((name) => existing.has(name))
  if (conflicts.length) {
    throw new Error(
      `opencode-browser will not replace pre-existing MCP server${conflicts.length === 1 ? "" : "s"}: ${conflicts.join(", ")}`,
    )
  }
}

export async function addBrowserMcp(
  context: Plugin.Context,
  location: McpLocation,
  registration: McpRegistration,
  signal?: AbortSignal,
) {
  const inputLocation = queryLocation(location)
  try {
    await context.client.mcp.add(
      {
        server: registration.name,
        location: inputLocation,
        config: registration.config,
      },
      signal ? { signal } : undefined,
    )
  } catch (error) {
    throw new Error(`Failed to register ${registration.name}: ${formatError(error)}`, { cause: error })
  }

  let servers: McpListOutput
  try {
    servers = decodeMcpList(await context.client.mcp.list({ location: inputLocation }, signal ? { signal } : undefined))
  } catch (error) {
    throw new Error(`Failed to inspect status for ${registration.name}: ${formatError(error)}`, { cause: error })
  }

  const server = servers.data.find((item) => item.name === registration.name)
  if (!server) throw new Error(`OpenCode did not return status for ${registration.name}`)
  if (server.status.status === "connected") return
  const detail = "error" in server.status ? `: ${server.status.error}` : ""
  throw new Error(`${registration.name} is ${server.status.status}${detail}`)
}

export async function removeBrowserMcps(
  context: Plugin.Context,
  location: McpLocation,
  names: readonly string[],
  signal?: AbortSignal,
) {
  await Promise.all(
    [...new Set(names)].map(async (name) => {
      try {
        await context.client.mcp.remove(
          { server: name, location: queryLocation(location) },
          signal ? { signal } : undefined,
        )
      } catch (error) {
        if (!isMcpServerNotFoundError(error)) {
          throw new Error(`Failed to remove ${name}: ${formatError(error)}`, { cause: error })
        }
      }
    }),
  )
}

export function assertLoopbackWebSocketEndpoint(endpoint: string) {
  const url = new URL(endpoint)
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "::1"
  if (url.protocol !== "ws:" || !loopback) {
    throw new Error("Electron DevTools endpoint must be an unencrypted loopback WebSocket URL")
  }
}

function queryLocation(location: McpLocation) {
  return {
    directory: location.directory,
    ...(location.workspaceID === undefined ? {} : { workspace: location.workspaceID }),
  }
}

function decodeMcpList(value: unknown): McpListOutput {
  try {
    return decodeMcpListOutput(value)
  } catch (error) {
    throw new Error("OpenCode returned an invalid MCP server list", { cause: error })
  }
}

function formatError(error: unknown) {
  if (isErrorString(error)) return error
  if (isErrorWithMessage(error)) return error.message
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}
