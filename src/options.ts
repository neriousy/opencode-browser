import { normalizeBrowserUrl } from "opentui-browser"
import { DEFAULT_BROWSER_URL } from "./constants.js"

export type BrowserPluginOptions = {
  url: string
  chromeExecutablePath?: string
  chromeArgs?: string[]
  userDataDirectory?: string
  managedCacheDirectory?: string
  nodeCommand?: string
  npxCommand?: string
}

export function parseBrowserPluginOptions(input: Readonly<Record<string, unknown>> | undefined): BrowserPluginOptions {
  const url = input?.url === undefined ? DEFAULT_BROWSER_URL : configuredUrl(input.url)
  return {
    url,
    chromeExecutablePath: optionalString(input?.chromeExecutablePath, "chromeExecutablePath"),
    chromeArgs: optionalStringArray(input?.chromeArgs, "chromeArgs"),
    userDataDirectory: optionalString(input?.userDataDirectory, "userDataDirectory"),
    managedCacheDirectory: optionalString(input?.managedCacheDirectory, "managedCacheDirectory"),
    nodeCommand: optionalString(input?.nodeCommand, "nodeCommand"),
    npxCommand: optionalString(input?.npxCommand, "npxCommand"),
  }
}

function configuredUrl(value: unknown) {
  if (typeof value !== "string") throw new TypeError("Browser plugin option url must be a string")
  return normalizeBrowserUrl(value, ["http:", "https:"])
}

function optionalString(value: unknown, name: string) {
  if (value === undefined) return
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`Browser plugin option ${name} must be a non-empty string`)
  }
  return value
}

function optionalStringArray(value: unknown, name: string) {
  if (value === undefined) return
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new TypeError(`Browser plugin option ${name} must be an array of strings`)
  }
  return [...value]
}
