import type { TuiPluginApi } from "@opencode-ai/plugin/v1/tui"
import { fileURLToPath } from "node:url"
import {
  CONTROLLER_MCP_MODE_SINGLE_PAGE,
  CONTROL_ENDPOINT_ENV,
  CONTROL_MCP_MODE_ENV,
  CONTROL_MCP_NAME,
  CONTROL_TOKEN_ENV,
  DEVTOOLS_MCP_NAME,
} from "./constants.js"
import type { BrowserControlServer } from "./control.js"

const ownedMcpNames = new WeakMap<object, Set<string>>()

export type LocalMcpConfig = {
  type: "local"
  command: string[]
  environment?: Record<string, string>
  enabled: true
  timeout: number
}

export type McpRegistration = {
  name: string
  config: LocalMcpConfig
}

export function browserMcpRegistrations(
  webSocketEndpoint: string,
  control: Pick<BrowserControlServer, "endpoint" | "token">,
  options: { nodeCommand?: string; npxCommand?: string } = {},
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
          [CONTROL_MCP_MODE_ENV]: CONTROLLER_MCP_MODE_SINGLE_PAGE,
          [CONTROL_TOKEN_ENV]: control.token,
        },
        enabled: true,
        timeout: 10_000,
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
        enabled: true,
        timeout: 30_000,
      },
    },
  ]
}

export async function addBrowserMcp(api: TuiPluginApi, registration: McpRegistration) {
  const result = await api.client.mcp.add({ name: registration.name, config: registration.config })
  if (result.error) throw new Error(`Failed to register ${registration.name}: ${formatError(result.error)}`)
  const status = result.data?.[registration.name]
  if (!status) throw new Error(`OpenCode did not return status for ${registration.name}`)
  if (status.status === "connected") return
  const detail = "error" in status ? `: ${status.error}` : ""
  throw new Error(`${registration.name} is ${status.status}${detail}`)
}

export async function assertBrowserMcpNamesAvailable(api: TuiPluginApi, names: readonly string[]) {
  const result = await api.client.mcp.status()
  if (result.error) throw new Error(`Failed to inspect existing MCP servers: ${formatError(result.error)}`)
  const status = result.data ?? {}
  const owned = ownedMcpNames.get(api.client)
  const conflicts = names.filter((name) => status[name] !== undefined && !owned?.has(name))
  if (conflicts.length) {
    throw new Error(
      `opencode-browser will not replace pre-existing MCP server${conflicts.length === 1 ? "" : "s"}: ${conflicts.join(", ")}`,
    )
  }
}

export function markBrowserMcpNameOwned(api: TuiPluginApi, name: string) {
  let owned = ownedMcpNames.get(api.client)
  if (!owned) {
    owned = new Set()
    ownedMcpNames.set(api.client, owned)
  }
  owned.add(name)
}

export async function disconnectBrowserMcps(api: TuiPluginApi, names: readonly string[], signal?: AbortSignal) {
  await Promise.all(
    names.map(async (name) => {
      const result = await api.client.mcp.disconnect({ name }, signal ? { signal } : undefined)
      if (result.error) throw new Error(`Failed to disconnect ${name}: ${formatError(result.error)}`)
    }),
  )
}

export function assertLoopbackWebSocketEndpoint(endpoint: string) {
  const url = new URL(endpoint)
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "::1"
  if (url.protocol !== "ws:" || !loopback) {
    throw new Error("Chromium DevTools endpoint must be an unencrypted loopback WebSocket URL")
  }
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
