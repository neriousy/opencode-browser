import { Schema } from "effect"

export const MAX_CONTROL_BODY_BYTES = 8 * 1024
export const MAX_CONTROL_HEADER_BYTES = 8 * 1024
export const MAX_CONTROL_URL_LENGTH = 4 * 1024
export const MAX_CONTROL_TAB_ID_LENGTH = 128
export const MAX_CONTROL_REQUEST_ID_LENGTH = 128
export const MAX_CONTROL_CONCURRENCY = 8
export const MAX_CONTROL_CONNECTIONS = 16
export const CONTROL_REQUEST_TIMEOUT_MS = 5_000

export const BrowserControlTab = Schema.Struct({
  tabId: Schema.String,
  targetId: Schema.String,
  title: Schema.String,
  url: Schema.String,
  loading: Schema.Boolean,
  selected: Schema.Boolean,
})
export type BrowserControlTab = typeof BrowserControlTab.Type

export const BrowserControlStatus = Schema.Struct({
  visible: Schema.Boolean,
  tabId: Schema.String,
  targetId: Schema.String,
  currentUrl: Schema.String,
  expectedUrl: Schema.String,
  tabs: Schema.Array(BrowserControlTab),
})
export type BrowserControlStatus = typeof BrowserControlStatus.Type

const controlUrl = (command: "open" | "new_tab") =>
  Schema.String.annotate({ message: `${command} requires a URL` }).check(
    Schema.isNonEmpty({ message: `${command} requires a URL` }),
    Schema.isMaxLength(MAX_CONTROL_URL_LENGTH, { message: "Browser URL is too long" }),
  )

const ControlTabId = Schema.String.annotate({ message: "tabId must be a non-empty string" }).check(
  Schema.isNonEmpty({ message: "tabId must be a non-empty string" }),
  Schema.isMaxLength(MAX_CONTROL_TAB_ID_LENGTH, { message: "tabId is too long" }),
)

const ControlRequestId = Schema.String.annotate({ message: "requestId must be a non-empty string" }).check(
  Schema.isNonEmpty({ message: "requestId must be a non-empty string" }),
  Schema.isMaxLength(MAX_CONTROL_REQUEST_ID_LENGTH, { message: "requestId is too long" }),
)

export const BrowserControlCommand = Schema.Union([
  Schema.Struct({ command: Schema.Literal("show") }),
  Schema.Struct({
    command: Schema.Literal("open"),
    url: controlUrl("open").annotateKey({ messageMissingKey: "open requires a URL" }),
  }),
  Schema.Struct({
    command: Schema.Literal("new_tab"),
    requestId: Schema.optionalKey(ControlRequestId),
    url: Schema.optionalKey(controlUrl("new_tab")),
  }),
  Schema.Struct({
    command: Schema.Literal("select_tab"),
    tabId: ControlTabId.annotateKey({ messageMissingKey: "tabId must be a non-empty string" }),
  }),
  Schema.Struct({ command: Schema.Literal("close_tab"), tabId: Schema.optionalKey(ControlTabId) }),
  Schema.Struct({ command: Schema.Literal("list_tabs") }),
  Schema.Struct({ command: Schema.Literal("hide") }),
  Schema.Struct({ command: Schema.Literal("status") }),
])
export type BrowserControlCommand = typeof BrowserControlCommand.Type

export const BrowserControlSuccessResponse = Schema.Struct({
  ok: Schema.Literal(true),
  result: BrowserControlStatus,
})

const BrowserControlErrorPayload = Schema.Struct({ error: Schema.String })
const ControlCommandEnvelope = Schema.Struct({ command: Schema.String })
const decodeJson = Schema.decodeUnknownSync(Schema.UnknownFromJsonString)
const decodeCommandEnvelope = Schema.decodeUnknownSync(ControlCommandEnvelope)
const decodeCommand = Schema.decodeUnknownSync(BrowserControlCommand)
const decodeStatus = Schema.decodeUnknownSync(BrowserControlStatus)
const decodeSuccessResponse = Schema.decodeUnknownSync(BrowserControlSuccessResponse)
const isErrorPayload = Schema.is(BrowserControlErrorPayload)

const CONTROL_COMMAND_NAMES = new Set<BrowserControlCommand["command"]>([
  "show",
  "open",
  "new_tab",
  "select_tab",
  "close_tab",
  "list_tabs",
  "hide",
  "status",
])

export class HttpControlError extends Error {
  public constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export function parseBrowserControlCommand(body: Uint8Array | string): BrowserControlCommand {
  const text = typeof body === "string" ? body : new TextDecoder().decode(body)
  let input: unknown
  try {
    input = decodeJson(text)
  } catch {
    throw new HttpControlError(400, "Control request must be valid JSON")
  }

  try {
    return decodeCommand(input)
  } catch (error) {
    let command: string
    try {
      command = decodeCommandEnvelope(input).command
    } catch {
      throw new HttpControlError(400, "Control command is required")
    }
    if (!CONTROL_COMMAND_NAMES.has(command as BrowserControlCommand["command"])) {
      throw new HttpControlError(400, `Unknown control command: ${command}`)
    }
    throw new HttpControlError(400, commandErrorMessage(command, error))
  }
}

export function decodeBrowserControlStatus(value: unknown): BrowserControlStatus {
  return decodeStatus(value)
}

export function decodeBrowserControlSuccessResponse(value: unknown): BrowserControlStatus {
  return decodeSuccessResponse(value).result
}

export function readControlError(value: unknown, status: number): string {
  if (isErrorPayload(value)) return value.error
  return `Control server returned HTTP ${status}`
}

export const isBrowserControlStatus = Schema.is(BrowserControlStatus)

function commandErrorMessage(command: string, error: unknown): string {
  if (!Schema.isSchemaError(error)) return "Control command is invalid"
  return error.message.split("\n", 1)[0] || `${command} command is invalid`
}
