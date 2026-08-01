import { describe, expect, test } from "bun:test"
import type { BrowserSession, BrowserSessionPage } from "../src/browser-session.js"
import { createBrowserTabController, createBrowserTabState } from "../src/browser-tab.js"
import { DEFAULT_BROWSER_URL } from "../src/constants.js"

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
    newTab: async (options) => {
      events.push(`newTab:${options?.url ?? "blank"}`)
      return { tabId: TAB_ID, page }
    },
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
  const events: string[] = []
  let pageUrl = DEFAULT_BROWSER_URL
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
      events,
    ),
    pageUrl,
  )
  return {
    tab,
    controller,
    events,
    urls,
    setPageUrl(url: string) {
      pageUrl = url
    },
  }
}

describe("v2 browser tab controller", () => {
  test("opens, selects, hides, and closes a persistent browser tab without changing the host route", async () => {
    const result = setup()
    const snapshots: Array<{ open: boolean; active: boolean; loading: boolean }> = []
    const unsubscribe = result.tab.subscribe((snapshot) => snapshots.push(snapshot))

    expect(await result.controller.show()).toMatchObject({
      visible: true,
      tabId: TAB_ID,
      targetId: "electron-target-1",
    })
    expect(result.tab.snapshot()).toEqual({ open: true, active: true, loading: false })

    expect(result.controller.hide()).toMatchObject({ visible: false })
    expect(result.tab.snapshot()).toEqual({ open: true, active: false, loading: false })

    await result.controller.show()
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

  test("stages the tab without activating it before background navigation completes", async () => {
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
    for (let pass = 0; pass < 4; pass += 1) await Promise.resolve()
    expect(tab.snapshot()).toEqual({ open: true, active: false, loading: true })
    expect(urls).toEqual(["https://example.com/path"])

    release()
    await expect(opening).resolves.toMatchObject({ visible: false, expectedUrl: "https://example.com/path" })
    tab.setLoading(false)
  })

  test("keeps an already visible browser visible during background navigation", async () => {
    const result = setup()
    await result.controller.show()

    await result.controller.open("https://example.com/visible")

    expect(result.tab.snapshot()).toEqual({ open: true, active: true, loading: true })
  })

  test("holds foreground navigation until the exact Browser Surface is ready", async () => {
    const result = setup()
    let release = () => {}
    let gatedPage: BrowserSessionPage | undefined
    await result.controller.show()

    const opening = result.controller.open("https://www.youtube.com", {
      beforeNavigate: (page) => {
        gatedPage = page
        return new Promise<void>((resolve) => {
          release = resolve
        })
      },
    })
    await Promise.resolve()

    expect(gatedPage?.targetId).toBe("electron-target-1")
    expect(result.urls).toEqual([])
    expect(result.tab.snapshot()).toEqual({ open: true, active: true, loading: true })

    release()
    await opening
    expect(result.urls).toEqual(["https://www.youtube.com/"])
  })

  test("orders a later Back command after a readiness-gated navigation", async () => {
    const tab = createBrowserTabState()
    const events: string[] = []
    let pageUrl = "https://before.example"
    const page = controlledPage({
      getUrl: () => pageUrl,
      events,
      async goto(url) {
        events.push(`goto:${url}`)
        pageUrl = url
      },
    })
    const controller = createBrowserTabController(tab, singlePageSession(page), pageUrl)
    let releaseGate = () => {}
    let markGateEntered = () => {}
    const gateEntered = new Promise<void>((resolve) => {
      markGateEntered = resolve
    })

    const opening = controller.open("https://after.example", {
      beforeNavigate: () => {
        markGateEntered()
        return new Promise<void>((resolve) => {
          releaseGate = resolve
        })
      },
    })
    await gateEntered
    const backing = controller.back()
    await Promise.resolve()
    expect(events).toEqual([])

    releaseGate()
    await opening
    await backing

    expect(events).toEqual(["goto:https://after.example/", "back"])
  })

  test("does not let a cancelled readiness gate navigate or clear a newer loading state", async () => {
    const result = setup()
    const firstRequest = new AbortController()
    let releaseFirst = () => {}
    let releaseSecond = () => {}

    const first = result.controller.open("https://stale.example", {
      signal: firstRequest.signal,
      beforeNavigate: () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve
        }),
    })
    await Promise.resolve()
    const second = result.controller.open("https://latest.example", {
      beforeNavigate: () =>
        new Promise<void>((resolve) => {
          releaseSecond = resolve
        }),
    })
    await Promise.resolve()

    const reason = new Error("superseded")
    queueMicrotask(() => firstRequest.abort(reason))
    releaseFirst()
    await expect(first).rejects.toBe(reason)
    expect(result.urls).toEqual([])
    expect(result.tab.snapshot().loading).toBe(true)

    releaseSecond()
    await second
    expect(result.urls).toEqual(["https://latest.example/"])
  })

  test("does not retain a destination cancelled before its readiness gate", async () => {
    const result = setup()
    const request = new AbortController()
    let release = () => {}
    const opening = result.controller.open("https://cancelled.example", {
      signal: request.signal,
      beforeNavigate: () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    })
    await Promise.resolve()

    const reason = new Error("cancelled")
    request.abort(reason)
    release()
    await expect(opening).rejects.toBe(reason)

    expect(result.controller.status()).toMatchObject({
      currentUrl: DEFAULT_BROWSER_URL,
      expectedUrl: DEFAULT_BROWSER_URL,
    })
  })

  test("discards a superseded tab that finishes opening after the newer tab", async () => {
    const tab = createBrowserTabState()
    const firstRequest = new AbortController()
    const closedTabs: string[] = []
    const staleUrls: string[] = []
    const latestUrls: string[] = []
    const stalePage = Object.assign(
      controlledPage({
        getUrl: () => "about:blank",
        async goto(url) {
          staleUrls.push(url)
        },
      }),
      { targetId: "stale-target" },
    )
    const latestPage = Object.assign(
      controlledPage({
        getUrl: () => "about:blank",
        async goto(url) {
          latestUrls.push(url)
        },
      }),
      { targetId: "latest-target" },
    )
    const pages = new Map<string, BrowserSessionPage>()
    let selectedTabId: string | undefined
    let creation = 0
    let releaseStale = () => {}
    let releaseLatest = () => {}
    let markStaleEntered = () => {}
    const staleEntered = new Promise<void>((resolve) => {
      markStaleEntered = resolve
    })
    let markLatestEntered = () => {}
    const latestEntered = new Promise<void>((resolve) => {
      markLatestEntered = resolve
    })
    const session: BrowserSession = {
      snapshot: () => ({
        tabs: [...pages].map(([tabId, page]) => ({
          tabId,
          targetId: page.targetId,
          title: page.title,
          url: page.url,
          loading: page.loading,
        })),
        ...(selectedTabId ? { selectedTabId } : {}),
      }),
      subscribe: () => () => {},
      selectedPage: () => (selectedTabId ? pages.get(selectedTabId) : undefined),
      page: (tabId) => pages.get(tabId),
      select(tabId) {
        if (!pages.has(tabId)) return false
        selectedTabId = tabId
        return true
      },
      cycle: () => undefined,
      async newTab() {
        creation += 1
        if (creation === 1) markStaleEntered()
        else markLatestEntered()
        const tabId = creation === 1 ? "stale-tab" : "latest-tab"
        const page = creation === 1 ? stalePage : latestPage
        return new Promise((resolve) => {
          const release = () => {
            pages.set(tabId, page)
            selectedTabId = tabId
            resolve({ tabId, page })
          }
          if (creation === 1) releaseStale = release
          else releaseLatest = release
        })
      },
      async replaceTab() {
        throw new Error("not used")
      },
      async closeTab(tabId = selectedTabId) {
        if (!tabId || !pages.delete(tabId)) return false
        closedTabs.push(tabId)
        if (selectedTabId === tabId) selectedTabId = [...pages.keys()].at(-1)
        return true
      },
      async settle() {},
      dispose() {},
    }
    const controller = createBrowserTabController(tab, session, DEFAULT_BROWSER_URL)

    const stale = controller.newTab("https://stale.example", {
      signal: firstRequest.signal,
      beforeNavigate: async () => {},
    })
    await staleEntered
    const reason = new Error("superseded")
    firstRequest.abort(reason)
    const latest = controller.newTab("https://latest.example", {
      beforeNavigate: async () => {},
    })

    releaseStale()
    await expect(stale).rejects.toBe(reason)
    await latestEntered
    releaseLatest()
    await latest

    expect(staleUrls).toEqual([])
    expect(latestUrls).toEqual(["https://latest.example/"])
    expect(closedTabs).toEqual(["stale-tab"])
    expect(session.snapshot().selectedTabId).toBe("latest-tab")
  })

  test("finishes cancelled new-tab rollback before a newer open chooses its page", async () => {
    const tab = createBrowserTabState()
    const request = new AbortController()
    const originalUrls: string[] = []
    const staleUrls: string[] = []
    const original = controlledPage({
      getUrl: () => "https://original.example",
      async goto(url) {
        originalUrls.push(url)
      },
    })
    const stale = Object.assign(
      controlledPage({
        getUrl: () => "about:blank",
        async goto(url) {
          staleUrls.push(url)
        },
      }),
      { targetId: "stale-target" },
    )
    const pages = new Map<string, BrowserSessionPage>([["original-tab", original]])
    let selectedTabId: string | undefined = "original-tab"
    const session: BrowserSession = {
      snapshot: () => ({
        tabs: [...pages].map(([tabId, page]) => ({
          tabId,
          targetId: page.targetId,
          title: page.title,
          url: page.url,
          loading: page.loading,
        })),
        ...(selectedTabId ? { selectedTabId } : {}),
      }),
      subscribe: () => () => {},
      selectedPage: () => (selectedTabId ? pages.get(selectedTabId) : undefined),
      page: (tabId) => pages.get(tabId),
      select: () => false,
      cycle: () => undefined,
      async newTab() {
        pages.set("stale-tab", stale)
        selectedTabId = "stale-tab"
        return { tabId: "stale-tab", page: stale }
      },
      async replaceTab() {
        throw new Error("not used")
      },
      async closeTab(tabId = selectedTabId) {
        if (!tabId || !pages.delete(tabId)) return false
        if (selectedTabId === tabId) selectedTabId = [...pages.keys()].at(-1)
        return true
      },
      async settle() {},
      dispose() {},
    }
    const controller = createBrowserTabController(tab, session, DEFAULT_BROWSER_URL)
    let releaseGate = () => {}
    let markGateEntered = () => {}
    const gateEntered = new Promise<void>((resolve) => {
      markGateEntered = resolve
    })
    const openingStale = controller.newTab("https://stale.example", {
      signal: request.signal,
      beforeNavigate: () => {
        markGateEntered()
        return new Promise<void>((resolve) => {
          releaseGate = resolve
        })
      },
    })
    await gateEntered

    const reason = new Error("superseded")
    request.abort(reason)
    const openingLatest = controller.open("https://latest.example")
    releaseGate()

    await expect(openingStale).rejects.toBe(reason)
    await openingLatest
    expect(staleUrls).toEqual([])
    expect(originalUrls).toEqual(["https://latest.example/"])
    expect(session.snapshot().selectedTabId).toBe("original-tab")
  })

  test("creates a blank first page and navigates it only after its surface is ready", async () => {
    const tab = createBrowserTabState()
    const urls: string[] = []
    const page = controlledPage({
      getUrl: () => "about:blank",
      async goto(url) {
        urls.push(url)
      },
    })
    const newPageOptions: unknown[] = []
    let selected = false
    const session: BrowserSession = {
      snapshot: () => ({
        tabs: selected
          ? [{ tabId: TAB_ID, targetId: page.targetId, title: page.title, url: page.url, loading: page.loading }]
          : [],
        ...(selected ? { selectedTabId: TAB_ID } : {}),
      }),
      subscribe: () => () => {},
      selectedPage: () => (selected ? page : undefined),
      page: (tabId) => (selected && tabId === TAB_ID ? page : undefined),
      select: () => false,
      cycle: () => undefined,
      async newTab(options) {
        newPageOptions.push(options)
        selected = true
        return { tabId: TAB_ID, page }
      },
      async replaceTab() {
        return { tabId: TAB_ID, page }
      },
      async closeTab() {
        return false
      },
      async settle() {},
      dispose() {},
    }
    const controller = createBrowserTabController(tab, session, DEFAULT_BROWSER_URL)
    let release = () => {}
    let markGateEntered = () => {}
    const gateEntered = new Promise<void>((resolve) => {
      markGateEntered = resolve
    })

    const opening = controller.open("https://first.example", {
      beforeNavigate: () => {
        markGateEntered()
        return new Promise<void>((resolve) => {
          release = resolve
        })
      },
    })
    await gateEntered

    expect(newPageOptions).toEqual([{}])
    expect(urls).toEqual([])
    release()
    await opening
    expect(urls).toEqual(["https://first.example/"])
  })

  test("navigates the page created by a gated new-tab request even if selection changes", async () => {
    const tab = createBrowserTabState()
    const createdUrls: string[] = []
    const otherUrls: string[] = []
    const createdPage = Object.assign(
      controlledPage({
        getUrl: () => "about:blank",
        async goto(url) {
          createdUrls.push(url)
        },
      }),
      { targetId: "created-target" },
    )
    const otherPage = Object.assign(
      controlledPage({
        getUrl: () => "https://other.example",
        async goto(url) {
          otherUrls.push(url)
        },
      }),
      { targetId: "other-target" },
    )
    let selectedTabId = "other-tab"
    const session: BrowserSession = {
      snapshot: () => ({
        tabs: [
          {
            tabId: "created-tab",
            targetId: createdPage.targetId,
            title: createdPage.title,
            url: createdPage.url,
            loading: false,
          },
          {
            tabId: "other-tab",
            targetId: otherPage.targetId,
            title: otherPage.title,
            url: otherPage.url,
            loading: false,
          },
        ],
        selectedTabId,
      }),
      subscribe: () => () => {},
      selectedPage: () => (selectedTabId === "created-tab" ? createdPage : otherPage),
      page: (tabId) => (tabId === "created-tab" ? createdPage : tabId === "other-tab" ? otherPage : undefined),
      select(tabId) {
        selectedTabId = tabId
        return true
      },
      cycle: () => otherPage,
      async newTab(options) {
        expect(options).toEqual({})
        selectedTabId = "created-tab"
        return { tabId: "created-tab", page: createdPage }
      },
      async replaceTab() {
        return { tabId: "created-tab", page: createdPage }
      },
      async closeTab() {
        return false
      },
      async settle() {},
      dispose() {},
    }
    const controller = createBrowserTabController(tab, session, DEFAULT_BROWSER_URL)
    let release = () => {}
    let markGateEntered = () => {}
    const gateEntered = new Promise<void>((resolve) => {
      markGateEntered = resolve
    })

    const opening = controller.newTab("https://created.example", {
      beforeNavigate: () => {
        markGateEntered()
        return new Promise<void>((resolve) => {
          release = resolve
        })
      },
    })
    await gateEntered
    selectedTabId = "other-tab"
    release()
    await opening

    expect(createdUrls).toEqual(["https://created.example/"])
    expect(otherUrls).toEqual([])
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
    expect(tab.snapshot()).toEqual({ open: true, active: false, loading: false })
  })

  test("reuses the selected welcome page through open and keeps new-tab actions additive", async () => {
    const result = setup()

    await result.controller.open("https://www.youtube.com/watch?v=video")

    expect(result.urls).toEqual(["https://www.youtube.com/watch?v=video"])
    expect(result.events).toEqual([])

    await result.controller.newTab("https://example.com/second")

    expect(result.events).toEqual(["newTab:https://example.com/second"])
    expect(result.tab.snapshot()).toEqual({ open: true, active: false, loading: true })
  })

  test("keeps Host Chrome new-tab actions append-only", async () => {
    const result = setup()

    await result.controller.newTab()

    expect(result.urls).toEqual([])
    expect(result.events).toEqual([`newTab:${DEFAULT_BROWSER_URL}`])
  })

  test("selects a controlled page without switching away from OpenCode", async () => {
    const result = setup()

    expect(await result.controller.selectTab(TAB_ID)).toMatchObject({ visible: false, tabId: TAB_ID })
    expect(result.tab.snapshot()).toEqual({ open: true, active: false, loading: false })
  })

  test("closes the browser workspace when its final tracked page is closed", async () => {
    const result = setup()
    await result.controller.show()

    await result.controller.closeTab()

    expect(result.tab.snapshot()).toEqual({ open: false, active: false, loading: false })
  })

  test("does not let a slow final-tab close hide a newer tab", async () => {
    const tab = createBrowserTabState()
    const events: string[] = []
    const page = controlledPage({ getUrl: () => DEFAULT_BROWSER_URL, async goto() {} })
    let releaseClose = () => {}
    const session: BrowserSession = {
      ...singlePageSession(page, events),
      closeTab: async () =>
        new Promise<boolean>((resolve) => {
          releaseClose = () => resolve(true)
        }),
    }
    const controller = createBrowserTabController(tab, session, DEFAULT_BROWSER_URL)
    await controller.show()

    const closing = controller.closeTab()
    await Promise.resolve()
    const opening = controller.newTab("https://newer.example")
    await Promise.resolve()
    releaseClose()
    await closing
    await opening
    await controller.show()

    expect(tab.snapshot()).toEqual({ open: true, active: true, loading: false })
  })

  test("waits for a final-tab close before navigating a durable replacement", async () => {
    const tab = createBrowserTabState()
    const doomedUrls: string[] = []
    const replacementUrls: string[] = []
    const doomed = controlledPage({
      getUrl: () => "https://doomed.example",
      async goto(url) {
        doomedUrls.push(url)
      },
    })
    const replacement = Object.assign(
      controlledPage({
        getUrl: () => "about:blank",
        async goto(url) {
          replacementUrls.push(url)
        },
      }),
      { targetId: "replacement-target" },
    )
    const pages = new Map<string, BrowserSessionPage>([["doomed-tab", doomed]])
    let selectedTabId: string | undefined = "doomed-tab"
    let releaseClose = () => {}
    const session: BrowserSession = {
      snapshot: () => ({
        tabs: [...pages].map(([tabId, page]) => ({
          tabId,
          targetId: page.targetId,
          title: page.title,
          url: page.url,
          loading: page.loading,
        })),
        ...(selectedTabId ? { selectedTabId } : {}),
      }),
      subscribe: () => () => {},
      selectedPage: () => (selectedTabId ? pages.get(selectedTabId) : undefined),
      page: (tabId) => pages.get(tabId),
      select: () => false,
      cycle: () => undefined,
      async newTab(options) {
        if (options?.url) replacementUrls.push(options.url)
        pages.set("replacement-tab", replacement)
        selectedTabId = "replacement-tab"
        return { tabId: "replacement-tab", page: replacement }
      },
      async replaceTab() {
        throw new Error("not used")
      },
      async closeTab(tabId = selectedTabId) {
        if (!tabId || !pages.has(tabId)) return false
        await new Promise<void>((resolve) => {
          releaseClose = resolve
        })
        pages.delete(tabId)
        if (selectedTabId === tabId) selectedTabId = undefined
        return true
      },
      async settle() {},
      dispose() {},
    }
    const controller = createBrowserTabController(tab, session, DEFAULT_BROWSER_URL)
    await controller.show()

    const closing = controller.closeTab()
    await Promise.resolve()
    const opening = controller.open("https://requested.example")
    await Promise.resolve()

    expect(doomedUrls).toEqual([])
    releaseClose()
    await closing
    await opening

    expect(doomedUrls).toEqual([])
    expect(replacementUrls).toEqual(["https://requested.example/"])
    expect(session.snapshot().selectedTabId).toBe("replacement-tab")
  })

  test("closes Host Chrome when overlapping closes remove the last two tabs", async () => {
    const tab = createBrowserTabState()
    const firstPage = controlledPage({ getUrl: () => "https://first.example", async goto() {} })
    const secondPage = Object.assign(controlledPage({ getUrl: () => "https://second.example", async goto() {} }), {
      targetId: "second-target",
    })
    const pages = new Map<string, BrowserSessionPage>([
      ["first-tab", firstPage],
      ["second-tab", secondPage],
    ])
    let selectedTabId: string | undefined = "second-tab"
    const releases = new Map<string, () => void>()
    const session: BrowserSession = {
      snapshot: () => ({
        tabs: [...pages].map(([tabId, page]) => ({
          tabId,
          targetId: page.targetId,
          title: page.title,
          url: page.url,
          loading: page.loading,
        })),
        ...(selectedTabId ? { selectedTabId } : {}),
      }),
      subscribe: () => () => {},
      selectedPage: () => (selectedTabId ? pages.get(selectedTabId) : undefined),
      page: (tabId) => pages.get(tabId),
      select: () => false,
      cycle: () => undefined,
      async newTab() {
        throw new Error("not used")
      },
      async replaceTab() {
        throw new Error("not used")
      },
      async closeTab(tabId = selectedTabId) {
        if (!tabId || !pages.has(tabId)) return false
        await new Promise<void>((resolve) => releases.set(tabId, resolve))
        pages.delete(tabId)
        if (selectedTabId === tabId) selectedTabId = [...pages.keys()].at(-1)
        return true
      },
      async settle() {},
      dispose() {},
    }
    const controller = createBrowserTabController(tab, session, DEFAULT_BROWSER_URL)
    await controller.show()

    const closeFirst = controller.closeTab("first-tab")
    const closeSecond = controller.closeTab("second-tab")
    await Promise.resolve()
    releases.get("first-tab")?.()
    await closeFirst
    await Promise.resolve()
    releases.get("second-tab")?.()
    await closeSecond

    expect(session.snapshot().tabs).toEqual([])
    expect(tab.snapshot()).toEqual({ open: false, active: false, loading: false })
  })

  test("rechecks page state when plain show follows a pending final-tab close", async () => {
    const tab = createBrowserTabState()
    const doomed = controlledPage({ getUrl: () => "https://doomed.example", async goto() {} })
    const replacement = Object.assign(controlledPage({ getUrl: () => DEFAULT_BROWSER_URL, async goto() {} }), {
      targetId: "replacement-target",
    })
    const pages = new Map<string, BrowserSessionPage>([["doomed-tab", doomed]])
    let selectedTabId: string | undefined = "doomed-tab"
    let releaseClose = () => {}
    let markCloseEntered = () => {}
    const closeEntered = new Promise<void>((resolve) => {
      markCloseEntered = resolve
    })
    let newTabCalls = 0
    const session: BrowserSession = {
      snapshot: () => ({
        tabs: [...pages].map(([tabId, page]) => ({
          tabId,
          targetId: page.targetId,
          title: page.title,
          url: page.url,
          loading: page.loading,
        })),
        ...(selectedTabId ? { selectedTabId } : {}),
      }),
      subscribe: () => () => {},
      selectedPage: () => (selectedTabId ? pages.get(selectedTabId) : undefined),
      page: (tabId) => pages.get(tabId),
      select: () => false,
      cycle: () => undefined,
      async newTab() {
        newTabCalls += 1
        pages.set("replacement-tab", replacement)
        selectedTabId = "replacement-tab"
        return { tabId: "replacement-tab", page: replacement }
      },
      async replaceTab() {
        throw new Error("not used")
      },
      async closeTab(tabId = selectedTabId) {
        if (!tabId || !pages.has(tabId)) return false
        markCloseEntered()
        await new Promise<void>((resolve) => {
          releaseClose = resolve
        })
        pages.delete(tabId)
        if (selectedTabId === tabId) selectedTabId = undefined
        return true
      },
      async settle() {},
      dispose() {},
    }
    const controller = createBrowserTabController(tab, session, DEFAULT_BROWSER_URL)
    await controller.show()

    const closing = controller.closeTab()
    await closeEntered
    const showing = controller.show()
    await Promise.resolve()
    expect(newTabCalls).toBe(0)

    releaseClose()
    await closing
    await showing

    expect(newTabCalls).toBe(1)
    expect(session.snapshot().selectedTabId).toBe("replacement-tab")
    expect(tab.snapshot()).toEqual({ open: true, active: true, loading: false })
  })

  test("does not create an extra welcome page when show follows an empty-session open", async () => {
    const tab = createBrowserTabState()
    let pageUrl = "https://requested.example/"
    const requested = controlledPage({
      getUrl: () => pageUrl,
      async goto(url) {
        pageUrl = url
      },
    })
    let selected = false
    let newTabCalls = 0
    let releaseCreation = () => {}
    let markCreationEntered = () => {}
    const creationEntered = new Promise<void>((resolve) => {
      markCreationEntered = resolve
    })
    const session: BrowserSession = {
      snapshot: () => ({
        tabs: selected
          ? [
              {
                tabId: "requested-tab",
                targetId: requested.targetId,
                title: requested.title,
                url: requested.url,
                loading: requested.loading,
              },
            ]
          : [],
        ...(selected ? { selectedTabId: "requested-tab" } : {}),
      }),
      subscribe: () => () => {},
      selectedPage: () => (selected ? requested : undefined),
      page: (tabId) => (selected && tabId === "requested-tab" ? requested : undefined),
      select: () => false,
      cycle: () => undefined,
      async newTab(options) {
        newTabCalls += 1
        expect(options).toEqual({ url: "https://requested.example/" })
        markCreationEntered()
        await new Promise<void>((resolve) => {
          releaseCreation = resolve
        })
        selected = true
        return { tabId: "requested-tab", page: requested }
      },
      async replaceTab() {
        throw new Error("not used")
      },
      async closeTab() {
        return false
      },
      async settle() {},
      dispose() {},
    }
    const controller = createBrowserTabController(tab, session, DEFAULT_BROWSER_URL)

    const opening = controller.open("https://requested.example")
    await creationEntered
    const showing = controller.show()
    await Promise.resolve()
    expect(newTabCalls).toBe(1)

    releaseCreation()
    await opening
    await showing

    expect(newTabCalls).toBe(1)
    expect(session.snapshot().selectedTabId).toBe("requested-tab")
    expect(tab.snapshot()).toEqual({ open: true, active: true, loading: false })
  })

  test("applies a tab selection after a slow new-tab creation completes", async () => {
    const tab = createBrowserTabState()
    const first = controlledPage({ getUrl: () => "https://first.example", async goto() {} })
    const created = Object.assign(controlledPage({ getUrl: () => "https://created.example", async goto() {} }), {
      targetId: "created-target",
    })
    const pages = new Map<string, BrowserSessionPage>([["first-tab", first]])
    let selectedTabId = "first-tab"
    let selectCalls = 0
    let releaseCreation = () => {}
    let markCreationEntered = () => {}
    const creationEntered = new Promise<void>((resolve) => {
      markCreationEntered = resolve
    })
    const session: BrowserSession = {
      snapshot: () => ({
        tabs: [...pages].map(([tabId, page]) => ({
          tabId,
          targetId: page.targetId,
          title: page.title,
          url: page.url,
          loading: page.loading,
        })),
        selectedTabId,
      }),
      subscribe: () => () => {},
      selectedPage: () => pages.get(selectedTabId),
      page: (tabId) => pages.get(tabId),
      select(tabId) {
        selectCalls += 1
        if (!pages.has(tabId)) return false
        selectedTabId = tabId
        return true
      },
      cycle: () => undefined,
      async newTab() {
        markCreationEntered()
        await new Promise<void>((resolve) => {
          releaseCreation = resolve
        })
        pages.set("created-tab", created)
        selectedTabId = "created-tab"
        return { tabId: "created-tab", page: created }
      },
      async replaceTab() {
        throw new Error("not used")
      },
      async closeTab() {
        return false
      },
      async settle() {},
      dispose() {},
    }
    const controller = createBrowserTabController(tab, session, DEFAULT_BROWSER_URL)

    const opening = controller.newTab("https://created.example")
    await creationEntered
    const selecting = controller.selectTab("first-tab")
    await Promise.resolve()
    expect(selectCalls).toBe(0)

    releaseCreation()
    await opening
    await selecting

    expect(selectCalls).toBe(1)
    expect(session.snapshot().selectedTabId).toBe("first-tab")
  })

  test("does not reopen Host Chrome when selecting the final tab during its close", async () => {
    const tab = createBrowserTabState()
    const page = controlledPage({ getUrl: () => "https://closing.example", async goto() {} })
    let selected = true
    let selectCalls = 0
    let releaseClose = () => {}
    let markCloseEntered = () => {}
    const closeEntered = new Promise<void>((resolve) => {
      markCloseEntered = resolve
    })
    const session: BrowserSession = {
      snapshot: () => ({
        tabs: selected
          ? [
              {
                tabId: "closing-tab",
                targetId: page.targetId,
                title: page.title,
                url: page.url,
                loading: page.loading,
              },
            ]
          : [],
        ...(selected ? { selectedTabId: "closing-tab" } : {}),
      }),
      subscribe: () => () => {},
      selectedPage: () => (selected ? page : undefined),
      page: (tabId) => (selected && tabId === "closing-tab" ? page : undefined),
      select(tabId) {
        selectCalls += 1
        return selected && tabId === "closing-tab"
      },
      cycle: () => (selected ? page : undefined),
      async newTab() {
        throw new Error("not used")
      },
      async replaceTab() {
        throw new Error("not used")
      },
      async closeTab() {
        markCloseEntered()
        await new Promise<void>((resolve) => {
          releaseClose = resolve
        })
        selected = false
        return true
      },
      async settle() {},
      dispose() {},
    }
    const controller = createBrowserTabController(tab, session, DEFAULT_BROWSER_URL)
    await controller.show()

    const closing = controller.closeTab()
    await closeEntered
    const selecting = controller.selectTab("closing-tab")
    await Promise.resolve()
    expect(selectCalls).toBe(0)

    releaseClose()
    await closing
    await expect(selecting).rejects.toThrow("Browser tab not found: closing-tab")

    expect(selectCalls).toBe(1)
    expect(tab.snapshot()).toEqual({ open: false, active: false, loading: false })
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
      expectedUrl: DEFAULT_BROWSER_URL,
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
    await controller.show()

    await controller.back()
    await controller.forward()
    await controller.reload()
    await controller.stop()
    await controller.cycleTab(1)
    await controller.cycleTab(-1)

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

    await controller.show()
    await controller.open("https://expected.example")
    await expect(controller.recoverTab(TAB_ID)).resolves.toMatchObject({ visible: true, tabId: TAB_ID })

    expect(events).toContain(`replace:${TAB_ID}:https://expected.example/`)
  })
})
