import { describe, expect, test } from "bun:test"
import { createBrowserTabController, createBrowserTabState } from "../src/browser-tab.js"

function setup() {
  const tab = createBrowserTabState()
  const urls: string[] = []
  let pageUrl = "data:text/html,OpenCode%20Browser#opencode-browser"
  const controller = createBrowserTabController(
    tab,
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
    pageUrl,
  )
  return {
    tab,
    controller,
    urls,
    setPageUrl(url: string) {
      pageUrl = url
    },
  }
}

describe("v2 browser tab controller", () => {
  test("opens, selects, hides, and closes a persistent browser tab without changing the host route", () => {
    const result = setup()
    const snapshots: Array<{ open: boolean; active: boolean; loading: boolean }> = []
    const unsubscribe = result.tab.subscribe((snapshot) => snapshots.push(snapshot))

    expect(result.controller.show()).toMatchObject({ visible: true, pageTargetId: "cdp-target-1" })
    expect(result.tab.snapshot()).toEqual({ open: true, active: true, loading: false })

    expect(result.controller.hide()).toMatchObject({ visible: false })
    expect(result.tab.snapshot()).toEqual({ open: true, active: false, loading: false })

    result.controller.show()
    result.tab.close()
    expect(result.tab.snapshot()).toEqual({ open: false, active: false, loading: false })
    expect(snapshots).toEqual([
      { open: true, active: true, loading: false },
      { open: true, active: false, loading: false },
      { open: true, active: true, loading: false },
      { open: false, active: false, loading: false },
    ])

    unsubscribe()
    unsubscribe()
  })

  test("shows the tab before navigation completes and normalizes HTTP(S) input", async () => {
    const tab = createBrowserTabState()
    let release = () => {}
    const urls: string[] = []
    const controller = createBrowserTabController(
      tab,
      {
        targetId: "cdp-target-1",
        url: "https://before.example",
        async goto(url) {
          urls.push(url)
          await new Promise<void>((resolve) => {
            release = resolve
          })
          return {}
        },
      },
      "https://before.example",
    )

    const opening = controller.open("example.com/path")
    await Promise.resolve()
    expect(tab.snapshot()).toEqual({ open: true, active: true, loading: true })
    expect(urls).toEqual(["https://example.com/path"])

    release()
    await expect(opening).resolves.toMatchObject({ visible: true, expectedUrl: "https://example.com/path" })
    tab.setLoading(false)
  })

  test("clears the immediate loading state when controller navigation fails", async () => {
    const tab = createBrowserTabState()
    const controller = createBrowserTabController(
      tab,
      {
        targetId: "cdp-target-1",
        url: "https://before.example",
        async goto() {
          throw new Error("navigation failed")
        },
      },
      "https://before.example",
    )

    await expect(controller.open("https://after.example")).rejects.toThrow("navigation failed")
    expect(tab.snapshot()).toEqual({ open: true, active: true, loading: false })
  })

  test("rejects local and active-content protocols before selecting the tab", async () => {
    const result = setup()

    expect(result.controller.open("file:///tmp/private")).rejects.toThrow("file:")
    expect(result.controller.open("javascript:alert(1)")).rejects.toThrow("javascript:")
    expect(result.urls).toEqual([])
    expect(result.tab.snapshot()).toEqual({ open: false, active: false, loading: false })
  })

  test("reports the page's live URL after Chrome DevTools navigation", () => {
    const result = setup()
    result.setPageUrl("https://devtools.example/changed")

    expect(result.controller.status()).toMatchObject({
      currentUrl: "https://devtools.example/changed",
      expectedUrl: "data:text/html,OpenCode%20Browser#opencode-browser",
    })
  })
})
