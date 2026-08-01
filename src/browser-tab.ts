import { normalizeBrowserUrl } from "opentui-browser"
import type { BrowserSession } from "./browser-session.js"
import type { BrowserControlStatus } from "./control.js"

export type BrowserTabSnapshot = {
  readonly open: boolean
  readonly active: boolean
  readonly loading: boolean
}

export type BrowserTabState = {
  snapshot: () => BrowserTabSnapshot
  subscribe: (listener: (snapshot: BrowserTabSnapshot) => void) => () => void
  show: () => BrowserTabSnapshot
  hide: () => BrowserTabSnapshot
  close: () => BrowserTabSnapshot
  setLoading: (loading: boolean) => BrowserTabSnapshot
}

export type BrowserTabController = {
  show: () => BrowserControlStatus
  open: (url: string) => Promise<BrowserControlStatus>
  newTab: (url?: string) => Promise<BrowserControlStatus>
  recoverTab: (tabId: string) => Promise<BrowserControlStatus>
  selectTab: (tabId: string) => BrowserControlStatus
  closeTab: (tabId?: string) => Promise<BrowserControlStatus>
  cycleTab: (direction: 1 | -1) => BrowserControlStatus
  back: () => Promise<BrowserControlStatus>
  forward: () => Promise<BrowserControlStatus>
  reload: () => Promise<BrowserControlStatus>
  stop: () => Promise<BrowserControlStatus>
  hide: () => BrowserControlStatus
  status: () => BrowserControlStatus
}

export function createBrowserTabState(): BrowserTabState {
  let snapshot: BrowserTabSnapshot = { open: false, active: false, loading: false }
  const listeners = new Set<(snapshot: BrowserTabSnapshot) => void>()

  const update = (next: BrowserTabSnapshot) => {
    if (next.open === snapshot.open && next.active === snapshot.active && next.loading === snapshot.loading) {
      return snapshot
    }
    snapshot = next
    for (const listener of [...listeners]) listener(snapshot)
    return snapshot
  }

  return {
    snapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      let subscribed = true
      return () => {
        if (!subscribed) return
        subscribed = false
        listeners.delete(listener)
      }
    },
    show: () => update({ ...snapshot, open: true, active: true }),
    hide: () => update({ ...snapshot, active: false }),
    close: () => update({ open: false, active: false, loading: false }),
    setLoading: (loading) => update({ ...snapshot, loading }),
  }
}

export function createBrowserTabController(
  tab: BrowserTabState,
  session: BrowserSession,
  initialUrl: string,
): BrowserTabController {
  const expectedUrls = new Map<string, string>()
  for (const item of session.snapshot().tabs) expectedUrls.set(item.tabId, item.url || initialUrl)

  const status = (): BrowserControlStatus => {
    const snapshot = session.snapshot()
    const selectedTabId = snapshot.selectedTabId
    const selected = selectedTabId ? session.page(selectedTabId) : undefined
    const currentTabIds = new Set(snapshot.tabs.map((item) => item.tabId))
    for (const tabId of expectedUrls.keys()) {
      if (!currentTabIds.has(tabId)) expectedUrls.delete(tabId)
    }
    for (const item of snapshot.tabs) {
      if (!expectedUrls.has(item.tabId)) expectedUrls.set(item.tabId, item.url || initialUrl)
    }
    const currentUrl = selected?.url || initialUrl
    return {
      visible: tab.snapshot().active,
      tabId: selectedTabId ?? "",
      targetId: selected?.targetId ?? "",
      currentUrl,
      expectedUrl: selectedTabId ? (expectedUrls.get(selectedTabId) ?? currentUrl) : initialUrl,
      tabs: snapshot.tabs.map((item) => ({
        tabId: item.tabId,
        targetId: item.targetId,
        title: item.title,
        url: item.url,
        loading: item.loading,
        selected: item.tabId === selectedTabId,
      })),
    }
  }
  const selectedTab = () => {
    const tabId = session.snapshot().selectedTabId
    const page = tabId ? session.page(tabId) : undefined
    if (!tabId || !page) throw new Error("No browser tab is selected")
    return { tabId, page }
  }
  const open = async (url: string) => {
    const normalized = normalizeBrowserUrl(url, ["http:", "https:"])
    tab.show()
    tab.setLoading(true)
    const page = session.selectedPage()
    if (!page) {
      try {
        const created = await session.newTab(normalized)
        expectedUrls.set(created.tabId, normalized)
        tab.setLoading(created.page.loading)
        return status()
      } catch (error) {
        tab.setLoading(false)
        throw error
      }
    }
    const tabId = session.snapshot().selectedTabId
    if (!tabId) throw new Error("No browser tab is selected")
    expectedUrls.set(tabId, normalized)
    try {
      await page.goto(normalized)
      return status()
    } catch (error) {
      tab.setLoading(false)
      throw error
    }
  }

  return {
    show() {
      tab.show()
      return status()
    },
    open: (url) => open(url),
    async newTab(url) {
      const normalized = url === undefined ? initialUrl : normalizeBrowserUrl(url, ["http:", "https:"])
      tab.show()
      const created = await session.newTab(normalized)
      expectedUrls.set(created.tabId, normalized)
      return status()
    },
    async recoverTab(tabId) {
      const failed = session.page(tabId)
      if (!failed) throw new Error(`Browser tab not found: ${tabId}`)
      const replacementUrl = expectedUrls.get(tabId) ?? failed.url ?? initialUrl
      tab.show()
      tab.setLoading(true)
      try {
        const replacement = await session.replaceTab(tabId, replacementUrl)
        expectedUrls.set(tabId, replacementUrl)
        tab.setLoading(replacement.page.loading)
        return status()
      } catch (error) {
        tab.setLoading(false)
        throw error
      }
    },
    selectTab(tabId) {
      if (!session.select(tabId)) throw new Error(`Browser tab not found: ${tabId}`)
      tab.show()
      return status()
    },
    async closeTab(tabId) {
      const before = session.snapshot()
      const previousTab = tab.snapshot()
      const closingTabId = tabId ?? before.selectedTabId
      const closingFinalTab = before.tabs.length === 1 && before.tabs[0]?.tabId === closingTabId
      const closedTab = closingFinalTab ? tab.close() : undefined
      const restoreTab = () => {
        if (!closedTab || tab.snapshot() !== closedTab || !previousTab.open) return
        tab.show()
        if (!previousTab.active) tab.hide()
        if (previousTab.loading) tab.setLoading(true)
      }
      let closed: boolean
      try {
        closed = await session.closeTab(tabId)
      } catch (error) {
        restoreTab()
        throw error
      }
      if (!closed) {
        restoreTab()
        throw new Error(`Browser tab not found: ${tabId ?? "selected"}`)
      }
      await session.settle()
      return status()
    },
    cycleTab(direction) {
      if (!session.cycle(direction)) throw new Error("No browser tab is available")
      tab.show()
      return status()
    },
    async back() {
      const { tabId, page } = selectedTab()
      await page.goBack()
      expectedUrls.set(tabId, page.url)
      return status()
    },
    async forward() {
      const { tabId, page } = selectedTab()
      await page.goForward()
      expectedUrls.set(tabId, page.url)
      return status()
    },
    async reload() {
      await selectedTab().page.reload()
      return status()
    },
    async stop() {
      await selectedTab().page.stop()
      return status()
    },
    hide() {
      tab.hide()
      return status()
    },
    status,
  }
}
