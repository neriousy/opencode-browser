import { describe, expect, test } from "bun:test"
import type { TuiPluginApi, TuiRouteCurrent } from "@opencode-ai/plugin/v1/tui"
import { createBrowserController } from "../src/browser-controller.js"

function setup(initial: TuiRouteCurrent = { name: "home" }) {
  let current = initial
  const navigations: Array<{ name: string; params?: Record<string, unknown> }> = []
  const route = {
    register() {
      return () => {}
    },
    navigate(name: string, params?: Record<string, unknown>) {
      navigations.push({ name, params })
      current = params ? { name, params } : { name }
    },
    get current() {
      return current
    },
  } as TuiPluginApi["route"]
  const urls: string[] = []
  let pageUrl = "data:text/html,OpenCode%20Browser#opencode-browser"
  const controller = createBrowserController(
    route,
    {
      targetId: "cdp-target-1",
      get url() {
        return pageUrl
      },
      async goto(url) {
        urls.push(url)
        pageUrl = url
        return {}
      },
    },
    "data:text/html,OpenCode%20Browser#opencode-browser",
  )
  return {
    controller,
    navigations,
    urls,
    setPageUrl(url: string) {
      pageUrl = url
    },
  }
}

describe("browser controller", () => {
  test("show and hide restore the previous route", () => {
    const setupResult = setup({ name: "session", params: { sessionID: "session-1" } })

    expect(setupResult.controller.show()).toMatchObject({
      visible: true,
      pageTargetId: "cdp-target-1",
    })
    expect(setupResult.controller.hide()).toMatchObject({ visible: false })
    expect(setupResult.navigations).toEqual([
      { name: "browser", params: undefined },
      { name: "session", params: { sessionID: "session-1" } },
    ])
  })

  test("open normalizes HTTP(S), navigates the existing page, and shows it", async () => {
    const setupResult = setup()

    const result = await setupResult.controller.open("example.com/path")

    expect(setupResult.urls).toEqual(["https://example.com/path"])
    expect(result).toMatchObject({
      visible: true,
      pageTargetId: "cdp-target-1",
      currentUrl: "https://example.com/path",
      expectedUrl: "https://example.com/path",
    })
    expect(setupResult.navigations).toEqual([{ name: "browser", params: undefined }])
  })

  test("open rejects local and active-content protocols", async () => {
    const setupResult = setup()

    expect(setupResult.controller.open("file:///tmp/private")).rejects.toThrow("file:")
    expect(setupResult.controller.open("javascript:alert(1)")).rejects.toThrow("javascript:")
    expect(setupResult.urls).toEqual([])
  })

  test("reports the page's live URL after Chrome DevTools navigation", () => {
    const setupResult = setup()

    setupResult.setPageUrl("https://devtools.example/changed")

    expect(setupResult.controller.status()).toMatchObject({
      currentUrl: "https://devtools.example/changed",
      expectedUrl: "data:text/html,OpenCode%20Browser#opencode-browser",
    })
  })
})
