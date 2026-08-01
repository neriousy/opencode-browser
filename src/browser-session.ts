import { randomUUID } from "node:crypto"
import type {
  BrowserPageOptions,
  ElectronPageState,
  ElectronPageStateListener,
  SharedBrowserPage,
} from "opentui-browser"

export type BrowserSessionPage = SharedBrowserPage & {
  readonly targetId: string
  readonly title: string
  readonly url: string
  readonly loading: boolean
  readonly closed: boolean
  onStateChange(listener: ElectronPageStateListener): () => void
  close(): Promise<void>
}

export type BrowserSessionSource = {
  readonly pages: readonly BrowserSessionPage[]
  newPage(options?: BrowserPageOptions): Promise<BrowserSessionPage>
  onPageLifecycle(listener: (event: { type: "created" | "closed"; page: BrowserSessionPage }) => void): () => void
}

export type BrowserSessionTab = ElectronPageState & {
  readonly tabId: string
}

export type BrowserSessionPageHandle = {
  readonly tabId: string
  readonly page: BrowserSessionPage
}

export type BrowserSessionSnapshot = {
  readonly tabs: readonly BrowserSessionTab[]
  readonly selectedTabId?: string
}

export type BrowserSession = {
  snapshot(): BrowserSessionSnapshot
  subscribe(listener: (snapshot: BrowserSessionSnapshot) => void): () => void
  selectedPage(): BrowserSessionPage | undefined
  page(tabId: string): BrowserSessionPage | undefined
  select(tabId: string): boolean
  cycle(direction: 1 | -1): BrowserSessionPage | undefined
  newTab(url?: string): Promise<BrowserSessionPageHandle>
  replaceTab(tabId: string, url?: string): Promise<BrowserSessionPageHandle>
  closeTab(tabId?: string): Promise<boolean>
  settle(): Promise<void>
  dispose(): void
}

type BrowserSessionEntry = {
  readonly tabId: string
  page: BrowserSessionPage
  state: BrowserSessionTab
  revision: number
  unsubscribe?: () => void
}

export function createBrowserSession(
  browser: BrowserSessionSource,
  initialPage: BrowserSessionPage,
  newTabUrl: string,
): BrowserSession {
  const tabs = new Map<string, BrowserSessionEntry>()
  const tabIdByTargetId = new Map<string, string>()
  const listeners = new Set<(snapshot: BrowserSessionSnapshot) => void>()
  const operations = new Set<Promise<unknown>>()
  const queuedCreatedPages = new Map<string, BrowserSessionPage>()
  let order: string[] = []
  let selectedTabId: string | undefined
  let disposed = false
  let ensuringPage: Promise<BrowserSessionPageHandle | undefined> | undefined
  let ensureGeneration = 0
  let explicitPageCreations = 0
  let localPageCreations = 0

  const snapshot = (): BrowserSessionSnapshot => ({
    tabs: order.flatMap((tabId) => {
      const entry = tabs.get(tabId)
      return entry ? [{ ...entry.state }] : []
    }),
    ...(selectedTabId === undefined ? {} : { selectedTabId }),
  })

  const notify = () => {
    const next = snapshot()
    for (const listener of [...listeners]) listener(next)
  }

  const track = <Value>(operation: Promise<Value>): Promise<Value> => {
    operations.add(operation)
    void operation.finally(() => operations.delete(operation)).catch(() => {})
    return operation
  }

  const stateOf = (tabId: string, page: BrowserSessionPage, state?: ElectronPageState): BrowserSessionTab => ({
    tabId,
    targetId: state?.targetId ?? page.targetId,
    title: state?.title ?? page.title,
    url: state?.url ?? page.url,
    loading: state?.loading ?? page.loading,
  })

  const detachPage = (entry: BrowserSessionEntry) => {
    entry.unsubscribe?.()
    entry.unsubscribe = undefined
    if (tabIdByTargetId.get(entry.page.targetId) === entry.tabId) {
      tabIdByTargetId.delete(entry.page.targetId)
    }
  }

  const bindPage = (entry: BrowserSessionEntry, page: BrowserSessionPage) => {
    detachPage(entry)
    entry.page = page
    entry.state = stateOf(entry.tabId, page)
    tabIdByTargetId.set(page.targetId, entry.tabId)
    let subscribing = true
    entry.unsubscribe = page.onStateChange((state) => {
      if (disposed || tabs.get(entry.tabId) !== entry || entry.page !== page) return
      entry.state = stateOf(entry.tabId, page, state)
      if (!subscribing) notify()
    })
    subscribing = false
  }

  const addPage = (page: BrowserSessionPage, select: boolean, tabId = randomUUID()): BrowserSessionPageHandle => {
    const existingTabId = tabIdByTargetId.get(page.targetId)
    if (existingTabId) {
      if (select || selectedTabId === undefined) selectedTabId = existingTabId
      notify()
      return { tabId: existingTabId, page }
    }
    const entry: BrowserSessionEntry = {
      tabId,
      page,
      state: stateOf(tabId, page),
      revision: 0,
    }
    tabs.set(tabId, entry)
    order = [...order, tabId]
    bindPage(entry, page)
    if (select || selectedTabId === undefined) selectedTabId = tabId
    notify()
    return { tabId, page }
  }

  const flushQueuedCreatedPages = () => {
    if (localPageCreations > 0) return
    for (const page of queuedCreatedPages.values()) addPage(page, false)
    queuedCreatedPages.clear()
  }

  const createLocalPage = async (options: BrowserPageOptions): Promise<BrowserSessionPage> => {
    localPageCreations += 1
    try {
      const page = await browser.newPage(options)
      queuedCreatedPages.delete(page.targetId)
      return page
    } finally {
      localPageCreations -= 1
      flushQueuedCreatedPages()
    }
  }

  const closePageBestEffort = (page: BrowserSessionPage) => {
    void Promise.resolve()
      .then(() => page.close())
      .catch(() => {})
  }

  const ensurePage = (): Promise<BrowserSessionPageHandle | undefined> => {
    if (ensuringPage) return ensuringPage
    const generation = ensureGeneration
    let tombstoned = false
    const operation = createLocalPage({ url: newTabUrl })
      .then((page) => {
        if (disposed || generation !== ensureGeneration || explicitPageCreations > 0 || order.length > 0) {
          tombstoned = true
          closePageBestEffort(page)
          return
        }
        return addPage(page, true)
      })
      .finally(() => {
        if (ensuringPage === operation) ensuringPage = undefined
        if (tombstoned && !disposed && explicitPageCreations === 0 && order.length === 0) {
          void ensurePage().catch(() => {})
        }
      })
    ensuringPage = track(operation)
    return ensuringPage
  }

  const removeEntry = (entry: BrowserSessionEntry, ensureReplacement = true) => {
    const index = order.indexOf(entry.tabId)
    if (index < 0 || tabs.get(entry.tabId) !== entry) return
    entry.revision += 1
    detachPage(entry)
    tabs.delete(entry.tabId)
    order = order.filter((tabId) => tabId !== entry.tabId)
    if (selectedTabId === entry.tabId) {
      selectedTabId = order[Math.min(index, order.length - 1)]
    }
    notify()
    if (ensureReplacement && !disposed && order.length === 0) void ensurePage().catch(() => {})
  }

  const removePage = (page: BrowserSessionPage, ensureReplacement = true) => {
    const tabId = tabIdByTargetId.get(page.targetId)
    const entry = tabId ? tabs.get(tabId) : undefined
    if (!entry || entry.page !== page) return
    removeEntry(entry, ensureReplacement)
  }

  const onPageLifecycle = (event: { type: "created" | "closed"; page: BrowserSessionPage }) => {
    if (disposed) return
    if (event.type === "created") {
      if (localPageCreations > 0) {
        queuedCreatedPages.set(event.page.targetId, event.page)
        return
      }
      addPage(event.page, true)
      return
    }
    if (queuedCreatedPages.delete(event.page.targetId)) return
    removePage(event.page)
  }

  let unsubscribeLifecycle = () => {}
  try {
    for (const page of browser.pages) addPage(page, page.targetId === initialPage.targetId)
    if (!tabIdByTargetId.has(initialPage.targetId)) addPage(initialPage, true)
    selectedTabId = tabIdByTargetId.get(initialPage.targetId)
    unsubscribeLifecycle = browser.onPageLifecycle(onPageLifecycle)
  } catch (error) {
    for (const entry of tabs.values()) detachPage(entry)
    tabs.clear()
    tabIdByTargetId.clear()
    order = []
    selectedTabId = undefined
    queuedCreatedPages.clear()
    listeners.clear()
    throw error
  }

  return {
    snapshot,
    subscribe(listener) {
      listeners.add(listener)
      let subscribed = true
      return () => {
        if (!subscribed) return
        subscribed = false
        listeners.delete(listener)
      }
    },
    selectedPage: () => (selectedTabId ? tabs.get(selectedTabId)?.page : undefined),
    page: (tabId) => tabs.get(tabId)?.page,
    select(tabId) {
      if (!tabs.has(tabId)) return false
      if (selectedTabId === tabId) return true
      selectedTabId = tabId
      notify()
      return true
    },
    cycle(direction) {
      if (order.length === 0) return
      const currentIndex = selectedTabId ? order.indexOf(selectedTabId) : -1
      const nextIndex = currentIndex < 0 ? 0 : (currentIndex + direction + order.length) % order.length
      selectedTabId = order[nextIndex]
      notify()
      return selectedTabId ? tabs.get(selectedTabId)?.page : undefined
    },
    async newTab(url = newTabUrl) {
      if (disposed) throw new Error("Browser session is disposed")
      ensureGeneration += 1
      explicitPageCreations += 1
      try {
        const page = await track(createLocalPage({ url }))
        if (disposed) {
          closePageBestEffort(page)
          throw new Error("Browser session is disposed")
        }
        return addPage(page, true)
      } finally {
        explicitPageCreations -= 1
        if (!disposed && explicitPageCreations === 0 && order.length === 0 && !ensuringPage) {
          void ensurePage().catch(() => {})
        }
      }
    },
    async replaceTab(tabId, url) {
      if (disposed) throw new Error("Browser session is disposed")
      const entry = tabs.get(tabId)
      if (!entry) throw new Error(`Browser tab not found: ${tabId}`)
      const replaced = entry.page
      const replacementUrl = url ?? replaced.url ?? newTabUrl
      const revision = ++entry.revision
      ensureGeneration += 1
      explicitPageCreations += 1
      detachPage(entry)
      closePageBestEffort(replaced)
      try {
        const replacement = await track(createLocalPage({ url: replacementUrl }))
        if (disposed || tabs.get(tabId) !== entry || entry.revision !== revision) {
          closePageBestEffort(replacement)
          throw new Error(`Browser tab is no longer available: ${tabId}`)
        }
        bindPage(entry, replacement)
        notify()
        return { tabId, page: replacement }
      } catch (error) {
        if (!disposed && tabs.get(tabId) === entry && entry.revision === revision) removeEntry(entry)
        throw error
      } finally {
        explicitPageCreations -= 1
        if (!disposed && explicitPageCreations === 0 && order.length === 0 && !ensuringPage) {
          void ensurePage().catch(() => {})
        }
      }
    },
    async closeTab(tabId = selectedTabId) {
      if (!tabId) return false
      const entry = tabs.get(tabId)
      if (!entry) return false
      const page = entry.page
      await track(Promise.resolve(page.close()))
      if (tabs.get(tabId) === entry) removeEntry(entry)
      return true
    },
    async settle() {
      while (operations.size > 0) await Promise.allSettled([...operations])
    },
    dispose() {
      if (disposed) return
      disposed = true
      ensureGeneration += 1
      unsubscribeLifecycle()
      for (const entry of tabs.values()) detachPage(entry)
      queuedCreatedPages.clear()
      listeners.clear()
    },
  }
}
