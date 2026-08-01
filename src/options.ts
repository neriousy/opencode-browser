import { Schema } from "effect"
import { normalizeBrowserUrl } from "opentui-browser"
import { DEFAULT_BROWSER_FRAME_RATE, DEFAULT_BROWSER_URL } from "./constants.js"

const nonEmptyOption = (name: string) =>
  Schema.String.annotate({ message: `Browser plugin option ${name} must be a non-empty string` }).check(
    Schema.isNonEmpty({ message: `Browser plugin option ${name} must be a non-empty string` }),
  )

const FrameRate = Schema.Int.check(
  Schema.isGreaterThan(0, { message: "Browser plugin option frameRate must be a positive integer" }),
  Schema.isLessThanOrEqualTo(240, { message: "Browser plugin option frameRate must not exceed 240" }),
)

export const BrowserPluginOptionsInput = Schema.Struct({
  url: Schema.optionalKey(Schema.String.annotate({ message: "Browser plugin option url must be a string" })),
  electronExecutablePath: Schema.optionalKey(nonEmptyOption("electronExecutablePath")),
  userDataDirectory: Schema.optionalKey(nonEmptyOption("userDataDirectory")),
  frameRate: Schema.optionalKey(FrameRate),
  nodeCommand: Schema.optionalKey(nonEmptyOption("nodeCommand")),
}).annotate({ message: "Browser plugin options must be an object" })

export const BrowserPluginOptions = Schema.Struct({
  url: Schema.String,
  electronExecutablePath: Schema.optionalKey(Schema.String),
  userDataDirectory: Schema.optionalKey(Schema.String),
  frameRate: FrameRate,
  nodeCommand: Schema.optionalKey(Schema.String),
})

export type BrowserPluginOptions = typeof BrowserPluginOptions.Type

const decodeInput = Schema.decodeUnknownSync(BrowserPluginOptionsInput, { onExcessProperty: "error" })

export function parseBrowserPluginOptions(input: Readonly<Record<string, unknown>> | undefined): BrowserPluginOptions {
  let configured: typeof BrowserPluginOptionsInput.Type
  try {
    configured = decodeInput(input ?? {})
  } catch (error) {
    throw optionError(error)
  }

  return {
    url: configured.url === undefined ? DEFAULT_BROWSER_URL : normalizeBrowserUrl(configured.url, ["http:", "https:"]),
    ...(configured.electronExecutablePath === undefined
      ? {}
      : { electronExecutablePath: configured.electronExecutablePath }),
    ...(configured.userDataDirectory === undefined ? {} : { userDataDirectory: configured.userDataDirectory }),
    frameRate: configured.frameRate ?? DEFAULT_BROWSER_FRAME_RATE,
    ...(configured.nodeCommand === undefined ? {} : { nodeCommand: configured.nodeCommand }),
  }
}

function optionError(error: unknown): TypeError {
  if (!Schema.isSchemaError(error)) return new TypeError("Browser plugin options are invalid", { cause: error })
  return new TypeError(error.message.split("\n", 1)[0], { cause: error })
}
