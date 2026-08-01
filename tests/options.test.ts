import { describe, expect, test } from "bun:test"
import { parseBrowserPluginOptions } from "../src/options.js"

describe("browser plugin options", () => {
  test("uses a terminal-friendly frame rate by default", () => {
    expect(parseBrowserPluginOptions({}).frameRate).toBe(30)
  })

  test("retains the dedicated Electron runtime options", () => {
    expect(
      parseBrowserPluginOptions({
        electronExecutablePath: "/Applications/Electron.app/Contents/MacOS/Electron",
        userDataDirectory: "/tmp/opencode-browser-profile",
        frameRate: 30,
      }),
    ).toMatchObject({
      electronExecutablePath: "/Applications/Electron.app/Contents/MacOS/Electron",
      userDataDirectory: "/tmp/opencode-browser-profile",
      frameRate: 30,
    })
  })

  test("rejects empty browser-owned paths", () => {
    expect(() => parseBrowserPluginOptions({ userDataDirectory: "" })).toThrow("userDataDirectory")
    expect(() => parseBrowserPluginOptions({ electronExecutablePath: "" })).toThrow("electronExecutablePath")
  })

  test("decodes every untrusted option through the canonical schema", () => {
    expect(() => parseBrowserPluginOptions({ url: 42 })).toThrow("option url must be a string")
    expect(() => parseBrowserPluginOptions({ frameRate: 0 })).toThrow("frameRate must be a positive integer")
    expect(() => parseBrowserPluginOptions({ frameRate: 241 })).toThrow("frameRate must not exceed 240")
    expect(() => parseBrowserPluginOptions({ nodeCommand: false })).toThrow("nodeCommand must be a non-empty string")
    expect(() => parseBrowserPluginOptions([] as unknown as Record<string, unknown>)).toThrow(
      "options must be an object",
    )
  })

  test("rejects unknown keys", () => {
    expect(() => parseBrowserPluginOptions({ unexpected: true })).toThrow()
  })
})
