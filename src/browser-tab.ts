import { normalizeBrowserUrl } from "opentui-browser"
import type { BrowserSession, BrowserSessionPage } from "./browser-session.js"
import type { BrowserControlStatus } from "./control.js"

export type BrowserTabSnapshot = {
  readonly open: boolean
  readonly active: boolean
  readonly loading: boolean
}

export type BrowserTabState = {
  snapshot: () => BrowserTabSnapshot
  subscribe: (listener: (snapshot: BrowserTabSnapshot) => void) => () => void
  ensureOpen: () => BrowserTabSnapshot
  show: () => BrowserTabSnapshot
  hide: () => BrowserTabSnapshot
  close: () => BrowserTabSnapshot
  setLoading: (loading: boolean) => BrowserTabSnapshot
}

export type BrowserTabController = {
  show: () => Promise<BrowserControlStatus>
  open: (url: string, options?: BrowserNavigationOptions) => Promise<BrowserControlStatus>
  newTab: (url?: string, options?: BrowserNavigationOptions) => Promise<BrowserControlStatus>
  recoverTab: (tabId: string) => Promise<BrowserControlStatus>
  selectTab: (tabId: string) => Promise<BrowserControlStatus>
  closeTab: (tabId?: string) => Promise<BrowserControlStatus>
  cycleTab: (direction: 1 | -1) => Promise<BrowserControlStatus>
  back: () => Promise<BrowserControlStatus>
  forward: () => Promise<BrowserControlStatus>
  reload: () => Promise<BrowserControlStatus>
  stop: () => Promise<BrowserControlStatus>
  hide: () => BrowserControlStatus
  status: () => BrowserControlStatus
}

export type BrowserNavigationOptions = {
  readonly beforeNavigate?: (page: BrowserSessionPage) => Promise<void>
  readonly signal?: AbortSignal
}

function navigationAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Browser navigation was cancelled")
}

function throwIfNavigationAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw navigationAbortReason(signal)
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
    ensureOpen: () => update({ ...snapshot, open: true }),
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
  let loadingRequest = 0
  let mutationTail = Promise.resolve()
  for (const item of session.snapshot().tabs) expectedUrls.set(item.tabId, item.url || initialUrl)

  const serializeMutation = <Value>(operation: () => Promise<Value>): Promise<Value> => {
    const result = mutationTail.then(operation)
    mutationTail = result.then(
      () => {},
      () => {},
    )
    return result
  }

  const beginLoading = () => {
    loadingRequest += 1
    tab.setLoading(true)
    return loadingRequest
  }
  const finishLoading = (request: number, loading: boolean) => {
    if (loadingRequest === request) tab.setLoading(loading)
  }
  const invalidateLoadingRequest = () => {
    loadingRequest += 1
  }
  const discardCreatedTab = async (tabId: string) => {
    expectedUrls.delete(tabId)
    const discarded = await session.closeTab(tabId, { discard: true })
    if (!discarded && session.page(tabId)) throw new Error(`Browser tab could not be discarded: ${tabId}`)
  }
  const restoreClosedTabAfterEmptyCreation = (previous: BrowserTabSnapshot) => {
    if (!previous.open && session.snapshot().tabs.length === 0) tab.close()
  }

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
  const performOpen = async (url: string, options: BrowserNavigationOptions = {}) => {
    throwIfNavigationAborted(options.signal)
    const normalized = normalizeBrowserUrl(url, ["http:", "https:"])
    const previousTab = tab.snapshot()
    tab.ensureOpen()
    const loading = beginLoading()
    const page = session.selectedPage()
    if (!page) {
      let createdTabId: string | undefined
      try {
        const created = await session.newTab(options.beforeNavigate ? {} : { url: normalized })
        createdTabId = created.tabId
        throwIfNavigationAborted(options.signal)
        expectedUrls.set(created.tabId, normalized)
        if (options.beforeNavigate) {
          await options.beforeNavigate(created.page)
          throwIfNavigationAborted(options.signal)
          await created.page.goto(normalized)
          throwIfNavigationAborted(options.signal)
        }
        finishLoading(loading, created.page.loading)
        return status()
      } catch (error) {
        if (createdTabId && options.signal?.aborted) {
          await discardCreatedTab(createdTabId)
          restoreClosedTabAfterEmptyCreation(previousTab)
          finishLoading(loading, false)
          throw navigationAbortReason(options.signal)
        }
        restoreClosedTabAfterEmptyCreation(previousTab)
        finishLoading(loading, false)
        throw error
      }
    }
    const tabId = session.snapshot().selectedTabId
    if (!tabId) {
      finishLoading(loading, false)
      throw new Error("No browser tab is selected")
    }
    try {
      await options.beforeNavigate?.(page)
      throwIfNavigationAborted(options.signal)
      expectedUrls.set(tabId, normalized)
      await page.goto(normalized)
      throwIfNavigationAborted(options.signal)
      return status()
    } catch (error) {
      finishLoading(loading, false)
      throw error
    }
  }
  const open: BrowserTabController["open"] = (url, options) => serializeMutation(() => performOpen(url, options))

  return {
    show() {
      return serializeMutation(async () => {
        if (!session.selectedPage()) await session.newTab()
        tab.show()
        return status()
      })
    },
    open,
    newTab(url, options = {}) {
      return serializeMutation(async () => {
        throwIfNavigationAborted(options.signal)
        const normalized = url === undefined ? initialUrl : normalizeBrowserUrl(url, ["http:", "https:"])
        const previousTab = tab.snapshot()
        tab.ensureOpen()
        const loading = options.beforeNavigate ? beginLoading() : undefined
        if (loading === undefined) invalidateLoadingRequest()
        let createdTabId: string | undefined
        try {
          const created = await session.newTab(options.beforeNavigate ? {} : { url: normalized })
          createdTabId = created.tabId
          throwIfNavigationAborted(options.signal)
          expectedUrls.set(created.tabId, normalized)
          if (!options.beforeNavigate) {
            return status()
          }
          await options.beforeNavigate(created.page)
          throwIfNavigationAborted(options.signal)
          await created.page.goto(normalized)
          throwIfNavigationAborted(options.signal)
          return status()
        } catch (error) {
          if (createdTabId && options.signal?.aborted) {
            await discardCreatedTab(createdTabId)
            restoreClosedTabAfterEmptyCreation(previousTab)
            if (loading !== undefined) finishLoading(loading, false)
            throw navigationAbortReason(options.signal)
          }
          restoreClosedTabAfterEmptyCreation(previousTab)
          if (loading !== undefined) finishLoading(loading, false)
          throw error
        }
      })
    },
    recoverTab(tabId) {
      return serializeMutation(async () => {
        const failed = session.page(tabId)
        if (!failed) throw new Error(`Browser tab not found: ${tabId}`)
        const replacementUrl = expectedUrls.get(tabId) ?? failed.url ?? initialUrl
        tab.ensureOpen()
        const loading = beginLoading()
        try {
          const replacement = await session.replaceTab(tabId, replacementUrl)
          expectedUrls.set(tabId, replacementUrl)
          finishLoading(loading, replacement.page.loading)
          return status()
        } catch (error) {
          finishLoading(loading, false)
          throw error
        }
      })
    },
    selectTab(tabId) {
      return serializeMutation(async () => {
        if (!session.select(tabId)) throw new Error(`Browser tab not found: ${tabId}`)
        invalidateLoadingRequest()
        tab.ensureOpen()
        return status()
      })
    },
    closeTab(tabId) {
      return serializeMutation(async () => {
        invalidateLoadingRequest()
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
      })
    },
    cycleTab(direction) {
      return serializeMutation(async () => {
        if (!session.cycle(direction)) throw new Error("No browser tab is available")
        invalidateLoadingRequest()
        tab.show()
        return status()
      })
    },
    back() {
      return serializeMutation(async () => {
        const { tabId, page } = selectedTab()
        await page.goBack()
        expectedUrls.set(tabId, page.url)
        return status()
      })
    },
    forward() {
      return serializeMutation(async () => {
        const { tabId, page } = selectedTab()
        await page.goForward()
        expectedUrls.set(tabId, page.url)
        return status()
      })
    },
    reload() {
      return serializeMutation(async () => {
        await selectedTab().page.reload()
        return status()
      })
    },
    stop() {
      return serializeMutation(async () => {
        await selectedTab().page.stop()
        return status()
      })
    },
    hide() {
      tab.hide()
      return status()
    },
    status,
  }
}
