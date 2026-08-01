import { describe, expect, test } from "bun:test"
import type { ChromiumPageState, ChromiumPageStateListener } from "opentui-browser"
import { createBrowserSession, type BrowserSessionPage, type BrowserSessionSource } from "../src/browser-session.js"

class FakePage implements BrowserSessionPage {
  readonly stateListeners = new Set<ChromiumPageStateListener>()
  closed = false
  loading = false

  constructor(
    readonly targetId: string,
    public url: string,
    public title = "",
    readonly openerTargetId?: string,
  ) {}

  onStateChange(listener: ChromiumPageStateListener): () => void {
    this.stateListeners.add(listener)
    listener(this.state())
    return () => this.stateListeners.delete(listener)
  }

  update(update: Partial<Pick<ChromiumPageState, "title" | "url" | "loading">>) {
    Object.assign(this, update)
    for (const listener of this.stateListeners) listener(this.state())
  }

  state(): ChromiumPageState {
    return {
      targetId: this.targetId,
      title: this.title,
      url: this.url,
      loading: this.loading,
      ...(this.openerTargetId === undefined ? {} : { openerTargetId: this.openerTargetId }),
    }
  }

  async goto(url: string) {
    this.update({ url })
    return {}
  }
  async reload() {}
  async goBack() {
    return false
  }
  async goForward() {
    return false
  }
  async stop() {}
  async startScreencast() {}
  async stopScreencast() {}
  async setViewport() {}
  async dispatchKeyEvent() {}
  async insertText() {}
  async dispatchMouseEvent() {}
  async close() {
    this.closed = true
  }
}

class FakeBrowser implements BrowserSessionSource {
  readonly pages: FakePage[] = []
  readonly listeners = new Set<(event: { type: "created" | "closed"; page: BrowserSessionPage }) => void>()
  nextPage = 1

  onPageLifecycle(listener: (event: { type: "created" | "closed"; page: BrowserSessionPage }) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async newPage(options: { url?: string } = {}): Promise<FakePage> {
    const page = new FakePage(`page-${this.nextPage++}`, options.url ?? "about:blank")
    this.pages.push(page)
    this.emit({ type: "created", page })
    return page
  }

  popup(opener: FakePage, url: string): FakePage {
    const page = new FakePage(`page-${this.nextPage++}`, url, "Popup", opener.targetId)
    this.pages.push(page)
    this.emit({ type: "created", page })
    return page
  }

  destroy(page: BrowserSessionPage): void {
    const fake = page as FakePage
    const index = this.pages.indexOf(fake)
    if (index >= 0) this.pages.splice(index, 1)
    fake.closed = true
    this.emit({ type: "closed", page: fake })
  }

  private emit(event: { type: "created" | "closed"; page: BrowserSessionPage }): void {
    for (const listener of this.listeners) listener(event)
  }
}

describe("browser session", () => {
  test("adopts and selects popup pages while retaining live per-tab metadata", async () => {
    const browser = new FakeBrowser()
    const first = await browser.newPage({ url: "https://first.test" })
    first.title = "First"
    const session = createBrowserSession(browser, first, "https://welcome.test")

    const popup = browser.popup(first, "https://popup.test")
    expect(session.snapshot()).toEqual({
      selectedTargetId: popup.targetId,
      tabs: [
        { targetId: first.targetId, title: "First", url: "https://first.test", loading: false },
        {
          targetId: popup.targetId,
          openerTargetId: first.targetId,
          title: "Popup",
          url: "https://popup.test",
          loading: false,
        },
      ],
    })

    popup.update({ title: "Popup result", loading: true })
    expect(session.snapshot().tabs[1]).toMatchObject({ title: "Popup result", loading: true })
    session.dispose()
  })

  test("selects an adjacent page after external closure and recreates a welcome page after the last target closes", async () => {
    const browser = new FakeBrowser()
    const first = await browser.newPage({ url: "https://first.test" })
    const session = createBrowserSession(browser, first, "https://welcome.test")
    const second = await session.newTab("https://second.test")
    const third = await session.newTab("https://third.test")

    browser.destroy(third)
    expect(session.snapshot().selectedTargetId).toBe(second.targetId)
    browser.destroy(second)
    expect(session.snapshot().selectedTargetId).toBe(first.targetId)
    browser.destroy(first)
    await session.settle()

    expect(session.snapshot().tabs).toHaveLength(1)
    expect(session.snapshot().tabs[0]?.url).toBe("https://welcome.test")
    expect(session.snapshot().selectedTargetId).toBe(session.snapshot().tabs[0]?.targetId)
    session.dispose()
  })

  test("gives an explicit new tab its own target and tombstones a late implicit replacement", async () => {
    const browser = new FakeBrowser()
    const first = await browser.newPage({ url: "https://first.test" })
    const session = createBrowserSession(browser, first, "https://welcome.test")
    const createPage = browser.newPage.bind(browser)
    let releaseFallback!: () => void
    const fallbackGate = new Promise<void>((resolve) => {
      releaseFallback = resolve
    })
    let releaseExplicit!: () => void
    const explicitGate = new Promise<void>((resolve) => {
      releaseExplicit = resolve
    })
    let replacementRequests = 0
    browser.newPage = async (options = {}) => {
      replacementRequests += 1
      await (replacementRequests === 1 ? fallbackGate : explicitGate)
      return createPage(options)
    }
    const observed: ReturnType<typeof session.snapshot>[] = []
    session.subscribe((snapshot) => observed.push(snapshot))

    browser.destroy(first)
    const opened = session.newTab("https://explicit.test")

    expect(replacementRequests).toBe(2)
    releaseExplicit()
    const explicit = await opened
    releaseFallback()
    await session.settle()

    expect(replacementRequests).toBe(2)
    expect(session.snapshot()).toEqual({
      selectedTargetId: explicit.targetId,
      tabs: [{ targetId: explicit.targetId, title: "", url: "https://explicit.test", loading: false }],
    })
    expect(browser.pages.filter((page) => page.url === "https://welcome.test")).toHaveLength(1)
    expect(browser.pages.find((page) => page.url === "https://welcome.test")?.closed).toBe(true)
    expect(observed.flatMap((snapshot) => snapshot.tabs).some((tab) => tab.url === "https://welcome.test")).toBe(false)
    session.dispose()
  })

  test("cycles, selects, and closes real page targets", async () => {
    const browser = new FakeBrowser()
    const first = await browser.newPage({ url: "https://first.test" })
    const session = createBrowserSession(browser, first, "https://welcome.test")
    const second = await session.newTab("https://second.test")
    const third = await session.newTab("https://third.test")

    expect(session.select(first.targetId)).toBe(true)
    expect(session.cycle(1)?.targetId).toBe(second.targetId)
    expect(session.cycle(-1)?.targetId).toBe(first.targetId)
    await session.closeTab(first.targetId)
    expect(first.closed).toBe(true)
    expect(session.snapshot().tabs.map((tab) => tab.targetId)).toEqual([second.targetId, third.targetId])

    session.dispose()
  })

  test("replaces a poisoned page without exposing it again or waiting for its slow close", async () => {
    const browser = new FakeBrowser()
    const poisoned = await browser.newPage({ url: "https://poisoned.test/work" })
    const session = createBrowserSession(browser, poisoned, "https://welcome.test")
    const createPage = browser.newPage.bind(browser)
    let releaseReplacement!: () => void
    const replacementGate = new Promise<void>((resolve) => {
      releaseReplacement = resolve
    })
    browser.newPage = async (options = {}) => {
      await replacementGate
      return createPage(options)
    }
    let releaseClose!: () => void
    poisoned.close = async () => {
      poisoned.closed = true
      await new Promise<void>((resolve) => {
        releaseClose = resolve
      })
    }

    const replacing = session.replaceTab(poisoned.targetId, poisoned.url)
    await Promise.resolve()

    expect(session.page(poisoned.targetId)).toBeUndefined()
    expect(session.snapshot()).toEqual({ tabs: [] })
    expect(poisoned.closed).toBe(true)

    releaseReplacement()
    const replacement = await replacing

    expect(replacement.targetId).not.toBe(poisoned.targetId)
    expect(session.page(poisoned.targetId)).toBeUndefined()
    expect(session.snapshot()).toEqual({
      selectedTargetId: replacement.targetId,
      tabs: [{ targetId: replacement.targetId, title: "", url: poisoned.url, loading: false }],
    })

    releaseClose()
    await session.settle()
    session.dispose()
  })
})
