import { randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type Socket } from "node:net"

export const MAX_CONTROL_BODY_BYTES = 8 * 1024
export const MAX_CONTROL_HEADER_BYTES = 8 * 1024
export const MAX_CONTROL_URL_LENGTH = 4 * 1024
export const MAX_CONTROL_TARGET_ID_LENGTH = 512
export const MAX_CONTROL_REQUEST_ID_LENGTH = 128
export const MAX_CONTROL_CONCURRENCY = 8
export const MAX_CONTROL_CONNECTIONS = 16
export const CONTROL_REQUEST_TIMEOUT_MS = 5_000
const MAX_DEDUPLICATED_NEW_TAB_REQUESTS = 128
const DEDUPLICATED_NEW_TAB_TTL_MS = 60_000

export type BrowserControlTab = {
  targetId: string
  title: string
  url: string
  loading: boolean
  selected: boolean
}

export type BrowserControlStatus = {
  visible: boolean
  pageTargetId: string
  currentUrl: string
  expectedUrl: string
  tabs: readonly BrowserControlTab[]
}

export type BrowserControlCommand =
  | { command: "show" }
  | { command: "open"; url: string }
  | { command: "new_tab"; requestId?: string; url?: string }
  | { command: "select_tab"; targetId: string }
  | { command: "close_tab"; targetId?: string }
  | { command: "list_tabs" }
  | { command: "hide" }
  | { command: "status" }

export type BrowserControlHandlers = {
  show: () => BrowserControlStatus | Promise<BrowserControlStatus>
  open: (url: string) => BrowserControlStatus | Promise<BrowserControlStatus>
  newTab?: (url?: string) => BrowserControlStatus | Promise<BrowserControlStatus>
  selectTab?: (targetId: string) => BrowserControlStatus | Promise<BrowserControlStatus>
  closeTab?: (targetId?: string) => BrowserControlStatus | Promise<BrowserControlStatus>
  hide: () => BrowserControlStatus | Promise<BrowserControlStatus>
  status: () => BrowserControlStatus | Promise<BrowserControlStatus>
}

export type BrowserControlServer = {
  endpoint: string
  token: string
  resetRequestCache?: () => void
  close: () => Promise<void>
}

export type BrowserControlServerOptions = {
  token?: string
  maxBodyBytes?: number
  maxConcurrency?: number
  maxConnections?: number
  requestTimeoutMs?: number
}

class HttpControlError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export async function startBrowserControlServer(
  handlers: BrowserControlHandlers,
  options: BrowserControlServerOptions = {},
): Promise<BrowserControlServer> {
  const token = options.token ?? randomBytes(32).toString("base64url")
  if (!token) throw new TypeError("Control token must not be empty")
  const maxBodyBytes = positiveInteger(options.maxBodyBytes, MAX_CONTROL_BODY_BYTES, "maxBodyBytes")
  const maxConcurrency = positiveInteger(options.maxConcurrency, MAX_CONTROL_CONCURRENCY, "maxConcurrency")
  const maxConnections = positiveInteger(options.maxConnections, MAX_CONTROL_CONNECTIONS, "maxConnections")
  const requestTimeoutMs = positiveInteger(options.requestTimeoutMs, CONTROL_REQUEST_TIMEOUT_MS, "requestTimeoutMs")
  const sockets = new Set<Socket>()
  const executor = createBrowserControlExecutor(handlers)
  let active = 0

  const server = createServer((socket) => {
    if (sockets.size >= maxConnections) {
      socket.destroy()
      return
    }

    sockets.add(socket)
    const deadline = setTimeout(() => socket.destroy(), requestTimeoutMs)
    if (typeof deadline === "object" && "unref" in deadline) deadline.unref()
    socket.once("close", () => {
      clearTimeout(deadline)
      sockets.delete(socket)
    })

    void (async () => {
      const request = await readHttpRequest(socket, maxBodyBytes)
      if (active >= maxConcurrency) throw new HttpControlError(503, "Too many concurrent control requests")
      active += 1
      try {
        const result = await handleRequest(request, token, executor.execute)
        sendJson(socket, 200, { ok: true, result })
      } finally {
        active -= 1
      }
    })().catch((error: unknown) => {
      if (socket.destroyed || !socket.writable) return
      const status = error instanceof HttpControlError ? error.status : 500
      const message = error instanceof Error ? error.message : "Control request failed"
      sendJson(socket, status, { ok: false, error: message })
    })
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening)
      reject(error)
    }
    const onListening = () => {
      server.off("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(0, "127.0.0.1", maxConnections)
  })

  const address = server.address()
  if (!address || typeof address === "string") {
    await closeServer(server, sockets)
    throw new Error("Control server did not bind a TCP port")
  }
  let closePromise: Promise<void> | undefined

  return {
    endpoint: `http://127.0.0.1:${address.port}/control`,
    token,
    resetRequestCache: () => executor.clear(),
    close: () =>
      (closePromise ??= closeServer(server, sockets).finally(() => {
        executor.clear()
      })),
  }
}

export async function callBrowserControl(
  endpoint: string,
  token: string,
  command: BrowserControlCommand,
  fetchImplementation: typeof fetch = globalThis.fetch,
): Promise<BrowserControlStatus> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), CONTROL_REQUEST_TIMEOUT_MS)
  if (typeof timeout === "object" && "unref" in timeout) timeout.unref()

  try {
    const response = await fetchImplementation(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(command),
      signal: controller.signal,
    })
    const body = (await response.json()) as unknown
    if (!response.ok) throw new Error(readControlError(body, response.status))
    if (!isRecord(body) || body.ok !== true || !isBrowserControlStatus(body.result)) {
      throw new Error("Control server returned an invalid response")
    }
    return body.result
  } finally {
    clearTimeout(timeout)
  }
}

type ParsedControlRequest = {
  method: string
  url: string
  authorization?: string
  remoteAddress?: string
  body: Buffer
}

async function handleRequest(
  request: ParsedControlRequest,
  token: string,
  execute: (command: BrowserControlCommand) => BrowserControlStatus | Promise<BrowserControlStatus>,
) {
  if (!isLoopbackAddress(request.remoteAddress)) throw new HttpControlError(403, "Loopback clients only")
  if (!authorized(request.authorization, token)) throw new HttpControlError(401, "Unauthorized")
  if (request.method !== "POST") throw new HttpControlError(405, "POST required")
  if (request.url !== "/control") throw new HttpControlError(404, "Not found")

  const command = parseBrowserControlCommand(request.body)
  return execute(command)
}

export function parseBrowserControlCommand(body: Uint8Array | string): BrowserControlCommand {
  const text = typeof body === "string" ? body : new TextDecoder().decode(body)
  let input: unknown
  try {
    input = JSON.parse(text)
  } catch {
    throw new HttpControlError(400, "Control request must be valid JSON")
  }
  if (!isRecord(input) || typeof input.command !== "string") {
    throw new HttpControlError(400, "Control command is required")
  }
  if (
    input.command === "show" ||
    input.command === "hide" ||
    input.command === "status" ||
    input.command === "list_tabs"
  ) {
    return { command: input.command }
  }
  if (input.command === "select_tab") {
    return { command: input.command, targetId: targetId(input.targetId) }
  }
  if (input.command === "close_tab") {
    return input.targetId === undefined
      ? { command: input.command }
      : { command: input.command, targetId: targetId(input.targetId) }
  }
  if (input.command === "new_tab") {
    const id = input.requestId === undefined ? undefined : requestId(input.requestId)
    if (input.url === undefined) {
      return id === undefined ? { command: input.command } : { command: input.command, requestId: id }
    }
    const url = browserUrl(input.url, "new_tab")
    return id === undefined ? { command: input.command, url } : { command: input.command, requestId: id, url }
  }
  if (input.command === "open") return { command: input.command, url: browserUrl(input.url, "open") }
  throw new HttpControlError(400, `Unknown control command: ${input.command}`)
}

function createBrowserControlExecutor(handlers: BrowserControlHandlers) {
  type Entry = {
    readonly signature: string
    readonly operation: Promise<BrowserControlStatus>
    settledAt?: number
  }
  const newTabs = new Map<string, Entry>()

  const prune = () => {
    const expiredBefore = Date.now() - DEDUPLICATED_NEW_TAB_TTL_MS
    for (const [id, entry] of newTabs) {
      if (entry.settledAt !== undefined && entry.settledAt <= expiredBefore) newTabs.delete(id)
    }
    if (newTabs.size < MAX_DEDUPLICATED_NEW_TAB_REQUESTS) return
    for (const [id, entry] of newTabs) {
      if (entry.settledAt === undefined) continue
      newTabs.delete(id)
      if (newTabs.size < MAX_DEDUPLICATED_NEW_TAB_REQUESTS) return
    }
  }

  const execute = (command: BrowserControlCommand): BrowserControlStatus | Promise<BrowserControlStatus> => {
    if (command.command !== "new_tab" || command.requestId === undefined) {
      return executeBrowserControlCommand(handlers, command)
    }

    const signature = command.url ?? ""
    const existing = newTabs.get(command.requestId)
    if (existing) {
      if (existing.signature !== signature) {
        throw new HttpControlError(409, "new_tab requestId was already used with different arguments")
      }
      return existing.operation
    }

    prune()
    if (newTabs.size >= MAX_DEDUPLICATED_NEW_TAB_REQUESTS) {
      throw new HttpControlError(503, "Too many in-flight new_tab requests")
    }

    let operation: Promise<BrowserControlStatus>
    try {
      operation = Promise.resolve(executeBrowserControlCommand(handlers, command))
    } catch (error) {
      operation = Promise.reject(error)
    }
    const entry: Entry = { signature, operation }
    newTabs.set(command.requestId, entry)
    void operation.then(
      () => {
        entry.settledAt = Date.now()
      },
      () => {
        entry.settledAt = Date.now()
      },
    )
    return operation
  }

  return { execute, clear: () => newTabs.clear() }
}

export function executeBrowserControlCommand(
  handlers: BrowserControlHandlers,
  command: BrowserControlCommand,
): BrowserControlStatus | Promise<BrowserControlStatus> {
  if (command.command === "show") return handlers.show()
  if (command.command === "open") return handlers.open(command.url)
  if (command.command === "new_tab") {
    if (!handlers.newTab) throw new Error("new_tab is unavailable")
    return handlers.newTab(command.url)
  }
  if (command.command === "select_tab") {
    if (!handlers.selectTab) throw new Error("select_tab is unavailable")
    return handlers.selectTab(command.targetId)
  }
  if (command.command === "close_tab") {
    if (!handlers.closeTab) throw new Error("close_tab is unavailable")
    return handlers.closeTab(command.targetId)
  }
  if (command.command === "list_tabs") return handlers.status()
  if (command.command === "hide") return handlers.hide()
  return handlers.status()
}

function browserUrl(value: unknown, command: string) {
  if (typeof value !== "string" || value.length === 0) {
    throw new HttpControlError(400, `${command} requires a URL`)
  }
  if (value.length > MAX_CONTROL_URL_LENGTH) throw new HttpControlError(400, "Browser URL is too long")
  return value
}

function targetId(value: unknown) {
  if (typeof value !== "string" || value.length === 0) {
    throw new HttpControlError(400, "targetId must be a non-empty string")
  }
  if (value.length > MAX_CONTROL_TARGET_ID_LENGTH) throw new HttpControlError(400, "targetId is too long")
  return value
}

function requestId(value: unknown) {
  if (typeof value !== "string" || value.length === 0) {
    throw new HttpControlError(400, "requestId must be a non-empty string")
  }
  if (value.length > MAX_CONTROL_REQUEST_ID_LENGTH) throw new HttpControlError(400, "requestId is too long")
  return value
}

function readHttpRequest(socket: Socket, maximumBodyBytes: number): Promise<ParsedControlRequest> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    let headerEnd = -1
    let expectedBytes = -1
    let parsed: Omit<ParsedControlRequest, "body"> | undefined
    let settled = false

    const cleanup = () => {
      socket.off("data", onData)
      socket.off("end", onEnd)
      socket.off("error", onError)
      socket.off("close", onClose)
    }
    const finish = (error?: unknown, request?: ParsedControlRequest) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve(request!)
    }
    const onData = (value: Buffer | string) => {
      try {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
        buffer = Buffer.concat([buffer, chunk])

        if (headerEnd < 0) {
          headerEnd = buffer.indexOf("\r\n\r\n")
          if (headerEnd < 0) {
            if (buffer.byteLength > MAX_CONTROL_HEADER_BYTES) {
              throw new HttpControlError(431, "Control headers are too large")
            }
            return
          }
          if (headerEnd > MAX_CONTROL_HEADER_BYTES) throw new HttpControlError(431, "Control headers are too large")
          const head = parseHttpHead(buffer.subarray(0, headerEnd).toString("latin1"), socket.remoteAddress)
          if (head.contentLength > maximumBodyBytes) throw new HttpControlError(413, "Control request is too large")
          expectedBytes = headerEnd + 4 + head.contentLength
          parsed = head.request
        }

        if (buffer.byteLength > expectedBytes) {
          throw new HttpControlError(400, "Pipelined control requests are not supported")
        }
        if (buffer.byteLength === expectedBytes && parsed) {
          finish(undefined, { ...parsed, body: buffer.subarray(headerEnd + 4, expectedBytes) })
        }
      } catch (error) {
        finish(error)
      }
    }
    const onEnd = () => finish(new HttpControlError(400, "Incomplete control request"))
    const onError = (error: Error) => finish(error)
    const onClose = () => finish(new HttpControlError(400, "Control connection closed"))

    socket.on("data", onData)
    socket.once("end", onEnd)
    socket.once("error", onError)
    socket.once("close", onClose)
  })
}

function parseHttpHead(value: string, remoteAddress: string | undefined) {
  const lines = value.split("\r\n")
  const requestLine = lines.shift()?.match(/^(\S+) (\S+) HTTP\/1\.[01]$/u)
  if (!requestLine) throw new HttpControlError(400, "Invalid control request line")
  const headers = new Map<string, string>()

  for (const line of lines) {
    const separator = line.indexOf(":")
    if (separator <= 0) throw new HttpControlError(400, "Invalid control request header")
    const name = line.slice(0, separator).trim().toLowerCase()
    const headerValue = line.slice(separator + 1).trim()
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/u.test(name) || /[\0\r\n]/u.test(headerValue)) {
      throw new HttpControlError(400, "Invalid control request header")
    }
    if (headers.has(name)) throw new HttpControlError(400, `Duplicate control header: ${name}`)
    headers.set(name, headerValue)
  }

  if (headers.has("transfer-encoding")) throw new HttpControlError(400, "Transfer encoding is not supported")
  const contentLengthValue = headers.get("content-length") ?? "0"
  if (!/^\d+$/u.test(contentLengthValue)) throw new HttpControlError(400, "Invalid Content-Length")
  const contentLength = Number(contentLengthValue)
  if (!Number.isSafeInteger(contentLength)) throw new HttpControlError(413, "Control request is too large")

  return {
    contentLength,
    request: {
      method: requestLine[1]!,
      url: requestLine[2]!,
      authorization: headers.get("authorization"),
      remoteAddress,
    },
  }
}

function authorized(value: string | undefined, token: string) {
  if (!value) return false
  const actual = Buffer.from(value)
  const expected = Buffer.from(`Bearer ${token}`)
  return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected)
}

function isLoopbackAddress(address: string | undefined) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1"
}

function positiveInteger(value: number | undefined, fallback: number, name: string) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`)
  return value
}

function sendJson(socket: Socket, status: number, body: unknown) {
  const json = JSON.stringify(body)
  const reason = HTTP_STATUS_TEXT[status] ?? "Error"
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(json)}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n${json}`,
  )
}

const HTTP_STATUS_TEXT: Record<number, string> = {
  200: "OK",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  413: "Payload Too Large",
  431: "Request Header Fields Too Large",
  500: "Internal Server Error",
  503: "Service Unavailable",
}

function readControlError(value: unknown, status: number) {
  if (isRecord(value) && typeof value.error === "string") return value.error
  return `Control server returned HTTP ${status}`
}

function isBrowserControlStatus(value: unknown): value is BrowserControlStatus {
  return (
    isRecord(value) &&
    typeof value.visible === "boolean" &&
    typeof value.pageTargetId === "string" &&
    typeof value.currentUrl === "string" &&
    typeof value.expectedUrl === "string" &&
    Array.isArray(value.tabs) &&
    value.tabs.every(isBrowserControlTab)
  )
}

function isBrowserControlTab(value: unknown): value is BrowserControlTab {
  return (
    isRecord(value) &&
    typeof value.targetId === "string" &&
    typeof value.title === "string" &&
    typeof value.url === "string" &&
    typeof value.loading === "boolean" &&
    typeof value.selected === "boolean"
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function closeServer(server: ReturnType<typeof createServer>, sockets: Set<Socket>) {
  if (!server.listening) {
    for (const socket of sockets) socket.destroy()
    return
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
    for (const socket of sockets) socket.destroy()
  })
}
