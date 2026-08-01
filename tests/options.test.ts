import { describe, expect, test } from "bun:test"
import { parseBrowserPluginOptions } from "../src/options.js"

describe("browser plugin options", () => {
  test("retains dedicated profile and managed Chrome cache paths", () => {
    expect(
      parseBrowserPluginOptions({
        userDataDirectory: "/tmp/opencode-browser-profile",
        managedCacheDirectory: "/tmp/opencode-browser-chrome",
      }),
    ).toMatchObject({
      userDataDirectory: "/tmp/opencode-browser-profile",
      managedCacheDirectory: "/tmp/opencode-browser-chrome",
    })
  })

  test("rejects empty browser-owned paths", () => {
    expect(() => parseBrowserPluginOptions({ userDataDirectory: "" })).toThrow("userDataDirectory")
    expect(() => parseBrowserPluginOptions({ managedCacheDirectory: "" })).toThrow("managedCacheDirectory")
  })
})
