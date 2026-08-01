import type { Plugin } from "@opencode-ai/plugin/tui"
import { fileURLToPath } from "node:url"
import {
  CONTROLLER_MCP_MODE_MULTI_TAB,
  CONTROL_ENDPOINT_ENV,
  CONTROL_MCP_MODE_ENV,
  CONTROL_MCP_NAME,
  CONTROL_TOKEN_ENV,
  DEVTOOLS_MCP_NAME,
} from "./constants.js"
import type { BrowserControlServer } from "./control.js"

export type V2McpLocation = {
  readonly directory: string
  readonly workspaceID?: string
}

export type V2LocalMcpConfig = {
  readonly type: "local"
  readonly command: readonly string[]
  readonly environment?: Readonly<Record<string, string>>
  readonly disabled: false
  readonly timeout: {
    readonly catalog: number
  }
}

export type V2McpRegistration = {
  readonly name: string
  readonly config: V2LocalMcpConfig
}

type V2McpServer = {
  readonly name: string
  readonly status:
    | { readonly status: "connected" }
    | { readonly status: "pending" }
    | { readonly status: "disabled" }
    | { readonly status: "failed"; readonly error: string }
    | { readonly status: "needs_auth" }
    | { readonly status: "needs_client_registration"; readonly error: string }
}

type V2McpListOutput = {
  readonly data: readonly V2McpServer[]
}

const ownedMcpNames = new WeakMap<object, Map<string, Set<string>>>()

export function resolveBrowserMcpLocationV2(context: Plugin.Context): V2McpLocation {
  const location = context.location ?? context.data.location.default()
  return {
    directory: location.directory,
    ...(location.workspaceID === undefined ? {} : { workspaceID: location.workspaceID }),
  }
}

export function browserMcpRegistrationsV2(
  webSocketEndpoint: string,
  control: Pick<BrowserControlServer, "endpoint" | "token">,
  options: { nodeCommand?: string; npxCommand?: string } = {},
): V2McpRegistration[] {
  assertLoopbackWebSocketEndpointV2(webSocketEndpoint)
  return [
    {
      name: CONTROL_MCP_NAME,
      config: {
        type: "local",
        command: [options.nodeCommand ?? "node", fileURLToPath(new URL("./controller-mcp.js", import.meta.url))],
        environment: {
          [CONTROL_ENDPOINT_ENV]: control.endpoint,
          [CONTROL_MCP_MODE_ENV]: CONTROLLER_MCP_MODE_MULTI_TAB,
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
          options.npxCommand ?? "npx",
          "-y",
          "chrome-devtools-mcp@1.6.0",
          `--wsEndpoint=${webSocketEndpoint}`,
          "--experimentalPageIdRouting",
          "--no-usage-statistics",
          "--no-performance-crux",
        ],
        disabled: false,
        timeout: { catalog: 30_000 },
      },
    },
  ]
}

export async function assertBrowserMcpNamesAvailableV2(
  context: Plugin.Context,
  location: V2McpLocation,
  names: readonly string[],
) {
  let servers: V2McpListOutput
  try {
    servers = (await context.client.mcp.list({ location: queryLocation(location) })) as V2McpListOutput
  } catch (error) {
    throw new Error(`Failed to inspect existing MCP servers: ${formatError(error)}`, { cause: error })
  }

  const existing = new Set(servers.data.map((server) => server.name))
  const owned = ownedNames(context, location)
  const conflicts = names.filter((name) => existing.has(name) && !owned?.has(name))
  if (conflicts.length) {
    throw new Error(
      `opencode-browser will not replace pre-existing MCP server${conflicts.length === 1 ? "" : "s"}: ${conflicts.join(", ")}`,
    )
  }
}

export function markBrowserMcpNameOwnedV2(context: Plugin.Context, location: V2McpLocation, name: string) {
  const client = context.client as object
  let byLocation = ownedMcpNames.get(client)
  if (!byLocation) {
    byLocation = new Map()
    ownedMcpNames.set(client, byLocation)
  }

  const key = locationKey(location)
  let names = byLocation.get(key)
  if (!names) {
    names = new Set()
    byLocation.set(key, names)
  }
  names.add(name)
}

export async function addBrowserMcpV2(
  context: Plugin.Context,
  location: V2McpLocation,
  registration: V2McpRegistration,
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

  let servers: V2McpListOutput
  try {
    servers = (await context.client.mcp.list(
      { location: inputLocation },
      signal ? { signal } : undefined,
    )) as V2McpListOutput
  } catch (error) {
    throw new Error(`Failed to inspect status for ${registration.name}: ${formatError(error)}`, { cause: error })
  }

  const server = servers.data.find((item) => item.name === registration.name)
  if (!server) throw new Error(`OpenCode did not return status for ${registration.name}`)
  if (server.status.status === "connected") return
  const detail = "error" in server.status ? `: ${server.status.error}` : ""
  throw new Error(`${registration.name} is ${server.status.status}${detail}`)
}

export async function removeBrowserMcpsV2(
  context: Plugin.Context,
  location: V2McpLocation,
  names: readonly string[],
  signal?: AbortSignal,
) {
  const owned = ownedNames(context, location)
  if (!owned) return

  await Promise.all(
    [...new Set(names)].map(async (name) => {
      if (!owned.has(name)) return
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
      releaseOwnedName(context, location, name)
    }),
  )
}

export function assertLoopbackWebSocketEndpointV2(endpoint: string) {
  const url = new URL(endpoint)
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "::1"
  if (url.protocol !== "ws:" || !loopback) {
    throw new Error("Chromium DevTools endpoint must be an unencrypted loopback WebSocket URL")
  }
}

function queryLocation(location: V2McpLocation) {
  return {
    directory: location.directory,
    ...(location.workspaceID === undefined ? {} : { workspace: location.workspaceID }),
  }
}

function locationKey(location: V2McpLocation) {
  return JSON.stringify([location.directory, location.workspaceID ?? null])
}

function ownedNames(context: Plugin.Context, location: V2McpLocation) {
  return ownedMcpNames.get(context.client as object)?.get(locationKey(location))
}

function releaseOwnedName(context: Plugin.Context, location: V2McpLocation, name: string) {
  const byLocation = ownedMcpNames.get(context.client as object)
  if (!byLocation) return
  const key = locationKey(location)
  const names = byLocation.get(key)
  if (!names) return
  names.delete(name)
  if (names.size === 0) byLocation.delete(key)
  if (byLocation.size === 0) ownedMcpNames.delete(context.client as object)
}

function isMcpServerNotFoundError(error: unknown) {
  return Boolean(error && typeof error === "object" && Reflect.get(error, "_tag") === "McpServerNotFoundError")
}

function formatError(error: unknown) {
  if (typeof error === "string") return error
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message
  }
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}
