import { describe, expect, test } from "bun:test"
import type { ElectronPageState, ElectronPageStateListener } from "opentui-browser"
import { createBrowserSession, type BrowserSessionPage, type BrowserSessionSource } from "../src/browser-session.js"

class FakePage implements BrowserSessionPage {
  readonly stateListeners = new Set<ElectronPageStateListener>()
  readonly presentation = {
    async start() {},
    async stop() {},
  }
  closed = false
  loading = false

  constructor(
    readonly targetId: string,
    public url: string,
    public title = "",
  ) {}

  onStateChange(listener: ElectronPageStateListener): () => void {
    this.stateListeners.add(listener)
    listener(this.state())
    return () => this.stateListeners.delete(listener)
  }

  update(update: Partial<Pick<ElectronPageState, "title" | "url" | "loading">>) {
    Object.assign(this, update)
    for (const listener of this.stateListeners) listener(this.state())
  }

  state(): ElectronPageState {
    return {
      targetId: this.targetId,
      title: this.title,
      url: this.url,
      loading: this.loading,
    }
  }

  async goto(url: string) {
    this.update({ url })
  }
  async reload() {}
  async goBack() {
    return false
  }
  async goForward() {
    return false
  }
  async stop() {}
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

  externalPage(url: string): FakePage {
    const page = new FakePage(`page-${this.nextPage++}`, url, "External page")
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
  test("adopts externally created Electron pages while retaining live per-tab metadata", async () => {
    const browser = new FakeBrowser()
    const first = await browser.newPage({ url: "https://first.test" })
    first.title = "First"
    const session = createBrowserSession(browser, first, "https://welcome.test")

    const external = browser.externalPage("https://external.test")
    const [firstTab, externalTab] = session.snapshot().tabs
    expect(session.snapshot()).toEqual({
      selectedTabId: externalTab!.tabId,
      tabs: [
        { tabId: firstTab!.tabId, targetId: first.targetId, title: "First", url: "https://first.test", loading: false },
        {
          tabId: externalTab!.tabId,
          targetId: external.targetId,
          title: "External page",
          url: "https://external.test",
          loading: false,
        },
      ],
    })

    external.update({ title: "External result", loading: true })
    expect(session.snapshot().tabs[1]).toMatchObject({ title: "External result", loading: true })
    session.dispose()
  })

  test("selects an adjacent page and leaves the session empty after the final target closes", async () => {
    const browser = new FakeBrowser()
    const first = await browser.newPage({ url: "https://first.test" })
    const session = createBrowserSession(browser, first, "https://welcome.test")
    const second = await session.newTab({ url: "https://second.test" })
    const third = await session.newTab({ url: "https://third.test" })
    const firstTabId = session.snapshot().tabs[0]!.tabId

    browser.destroy(third.page)
    expect(session.snapshot().selectedTabId).toBe(second.tabId)
    browser.destroy(second.page)
    expect(session.snapshot().selectedTabId).toBe(firstTabId)
    browser.destroy(first)
    await session.settle()

    expect(session.snapshot()).toEqual({ tabs: [] })

    const reopened = await session.newTab()
    expect(reopened.page.url).toBe("https://welcome.test")
    expect(session.snapshot().selectedTabId).toBe(reopened.tabId)
    session.dispose()
  })

  test("retries an explicit reopen after page creation fails without inventing a hidden replacement", async () => {
    const browser = new FakeBrowser()
    const first = await browser.newPage({ url: "https://first.test" })
    const session = createBrowserSession(browser, first, "https://welcome.test")
    const createPage = browser.newPage.bind(browser)
    let attempts = 0
    browser.newPage = async (options = {}) => {
      attempts += 1
      if (attempts === 1) throw new Error("injected page creation failure")
      return createPage(options)
    }

    browser.destroy(first)
    await session.settle()
    expect(session.snapshot()).toEqual({ tabs: [] })

    await expect(session.newTab()).rejects.toThrow("injected page creation failure")
    expect(session.snapshot()).toEqual({ tabs: [] })

    const reopened = await session.newTab()
    expect(attempts).toBe(2)
    expect(reopened.page.url).toBe("https://welcome.test")
    expect(session.snapshot().selectedTabId).toBe(reopened.tabId)
    session.dispose()
  })

  test("cycles, selects, and closes real page targets", async () => {
    const browser = new FakeBrowser()
    const first = await browser.newPage({ url: "https://first.test" })
    const session = createBrowserSession(browser, first, "https://welcome.test")
    const second = await session.newTab({ url: "https://second.test" })
    const third = await session.newTab({ url: "https://third.test" })
    const firstTabId = session.snapshot().tabs[0]!.tabId

    expect(session.select(firstTabId)).toBe(true)
    expect(session.cycle(1)?.targetId).toBe(second.page.targetId)
    expect(session.cycle(-1)?.targetId).toBe(first.targetId)
    await session.closeTab(firstTabId)
    expect(first.closed).toBe(true)
    expect(session.snapshot().tabs.map((tab) => tab.targetId)).toEqual([second.page.targetId, third.page.targetId])

    session.dispose()
  })

  test("discards an uncommitted page from session state even when target close fails", async () => {
    const browser = new FakeBrowser()
    const page = await browser.newPage({ url: "https://stale.test" })
    const session = createBrowserSession(browser, page, "https://welcome.test")
    const tabId = session.snapshot().selectedTabId!
    page.close = async () => {
      throw new Error("injected target close failure")
    }

    expect(await session.closeTab(tabId, { discard: true })).toBe(true)
    expect(session.snapshot()).toEqual({ tabs: [] })
    await session.settle()
    session.dispose()
  })

  test("replaces a poisoned page and settles state without waiting for its detached slow close", async () => {
    const browser = new FakeBrowser()
    const poisoned = await browser.newPage({ url: "https://poisoned.test/work" })
    const session = createBrowserSession(browser, poisoned, "https://welcome.test")
    const tabId = session.snapshot().tabs[0]!.tabId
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

    const replacing = session.replaceTab(tabId, poisoned.url)
    await Promise.resolve()

    expect(session.page(tabId)).toBe(poisoned)
    expect(session.snapshot()).toMatchObject({ selectedTabId: tabId, tabs: [{ tabId, targetId: poisoned.targetId }] })
    expect(poisoned.closed).toBe(true)

    releaseReplacement()
    const replacement = await replacing

    expect(replacement.tabId).toBe(tabId)
    expect(replacement.page.targetId).not.toBe(poisoned.targetId)
    expect(session.page(tabId)).toBe(replacement.page)
    expect(session.snapshot()).toEqual({
      selectedTabId: tabId,
      tabs: [{ tabId, targetId: replacement.page.targetId, title: "", url: poisoned.url, loading: false }],
    })

    expect(await session.closeTab(tabId)).toBe(true)
    const stateSettledBeforeDetachedCleanup = await Promise.race([
      session.settle().then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 50)),
    ])
    releaseClose()
    await session.settle()

    expect(stateSettledBeforeDetachedCleanup).toBe(true)
    expect(session.snapshot()).toEqual({ tabs: [] })
    const reopened = await session.newTab()
    expect(reopened.page.url).toBe("https://welcome.test")
    session.dispose()
  })
})
