import { describe, expect, test } from "bun:test"
import type { BrowserSession, BrowserSessionPage } from "../src/browser-session.js"
import { createBrowserTabController, createBrowserTabState } from "../src/browser-tab.js"

const TAB_ID = "browser-tab-1"

function singlePageSession(page: BrowserSessionPage, events: string[] = []): BrowserSession {
  return {
    snapshot: () => ({
      tabs: [
        {
          tabId: TAB_ID,
          targetId: page.targetId,
          title: page.title,
          url: page.url,
          loading: page.loading,
        },
      ],
      selectedTabId: TAB_ID,
    }),
    subscribe: () => () => {},
    selectedPage: () => page,
    page: (tabId) => (tabId === TAB_ID ? page : undefined),
    select: (tabId) => tabId === TAB_ID,
    cycle: (direction) => {
      events.push(`cycle:${direction}`)
      return page
    },
    newTab: async () => ({ tabId: TAB_ID, page }),
    replaceTab: async (tabId, url) => {
      events.push(`replace:${tabId}:${url ?? "current"}`)
      return { tabId, page }
    },
    closeTab: async (tabId) => tabId === undefined || tabId === TAB_ID,
    async settle() {},
    dispose() {},
  }
}

function controlledPage(input: {
  getUrl: () => string
  goto: (url: string) => Promise<void>
  events?: string[]
}): BrowserSessionPage {
  return {
    targetId: "electron-target-1",
    title: "Browser",
    get url() {
      return input.getUrl()
    },
    loading: false,
    closed: false,
    presentation: {
      async start() {},
      async stop() {},
    },
    onStateChange(listener) {
      listener({
        targetId: this.targetId,
        title: this.title,
        url: this.url,
        loading: this.loading,
      })
      return () => {}
    },
    goto: input.goto,
    async reload() {
      input.events?.push("reload")
    },
    async goBack() {
      input.events?.push("back")
      return false
    },
    async goForward() {
      input.events?.push("forward")
      return false
    },
    async stop() {
      input.events?.push("stop")
    },
    async setViewport() {},
    async dispatchKeyEvent() {},
    async insertText() {},
    async dispatchMouseEvent() {},
    async close() {},
  }
}

function setup() {
  const tab = createBrowserTabState()
  const urls: string[] = []
  let pageUrl = "data:text/html,OpenCode%20Browser#opencode-browser"
  const controller = createBrowserTabController(
    tab,
    singlePageSession(
      controlledPage({
        getUrl: () => pageUrl,
        async goto(url) {
          urls.push(url)
          pageUrl = url
        },
      }),
    ),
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

    expect(result.controller.show()).toMatchObject({ visible: true, tabId: TAB_ID, targetId: "electron-target-1" })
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
      singlePageSession(
        controlledPage({
          getUrl: () => "https://before.example",
          async goto(url) {
            urls.push(url)
            await new Promise<void>((resolve) => {
              release = resolve
            })
          },
        }),
      ),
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
      singlePageSession(
        controlledPage({
          getUrl: () => "https://before.example",
          async goto() {
            throw new Error("navigation failed")
          },
        }),
      ),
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

  test("owns browser history, reload, stop, and tab cycling actions", async () => {
    const tab = createBrowserTabState()
    const events: string[] = []
    const page = controlledPage({
      getUrl: () => "https://example.test",
      async goto() {},
      events,
    })
    const controller = createBrowserTabController(tab, singlePageSession(page, events), page.url)
    controller.show()

    await controller.back()
    await controller.forward()
    await controller.reload()
    await controller.stop()
    controller.cycleTab(1)
    controller.cycleTab(-1)

    expect(events).toEqual(["back", "forward", "reload", "stop", "cycle:1", "cycle:-1"])
    expect(controller.status()).toMatchObject({ visible: true, tabId: TAB_ID, targetId: page.targetId })
  })

  test("recovers a failed presentation by replacing the poisoned target at its expected URL", async () => {
    const tab = createBrowserTabState()
    const events: string[] = []
    const page = controlledPage({
      getUrl: () => "https://partially-loaded.example",
      async goto() {},
    })
    const controller = createBrowserTabController(tab, singlePageSession(page, events), "https://initial.example")

    await controller.open("https://expected.example")
    await expect(controller.recoverTab(TAB_ID)).resolves.toMatchObject({ visible: true, tabId: TAB_ID })

    expect(events).toContain(`replace:${TAB_ID}:https://expected.example/`)
  })
})
