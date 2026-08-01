import type { BrowserPage, ChromiumPageOptions, ChromiumPageState, ChromiumPageStateListener } from "opentui-browser"

export type BrowserSessionPage = BrowserPage & {
  readonly targetId: string
  readonly title: string
  readonly url: string
  readonly loading: boolean
  readonly openerTargetId?: string
  readonly closed: boolean
  onStateChange(listener: ChromiumPageStateListener): () => void
  close(): Promise<void>
}

export type BrowserSessionSource = {
  readonly pages: readonly BrowserSessionPage[]
  newPage(options?: ChromiumPageOptions): Promise<BrowserSessionPage>
  onPageLifecycle(listener: (event: { type: "created" | "closed"; page: BrowserSessionPage }) => void): () => void
}

export type BrowserSessionTab = ChromiumPageState

export type BrowserSessionSnapshot = {
  readonly tabs: readonly BrowserSessionTab[]
  readonly selectedTargetId?: string
}

export type BrowserSession = {
  snapshot(): BrowserSessionSnapshot
  subscribe(listener: (snapshot: BrowserSessionSnapshot) => void): () => void
  selectedPage(): BrowserSessionPage | undefined
  page(targetId: string): BrowserSessionPage | undefined
  select(targetId: string): boolean
  cycle(direction: 1 | -1): BrowserSessionPage | undefined
  newTab(url?: string): Promise<BrowserSessionPage>
  closeTab(targetId?: string): Promise<boolean>
  settle(): Promise<void>
  dispose(): void
}

export function createBrowserSession(
  browser: BrowserSessionSource,
  initialPage: BrowserSessionPage,
  newTabUrl: string,
): BrowserSession {
  const pages = new Map<string, BrowserSessionPage>()
  const pageStates = new Map<string, BrowserSessionTab>()
  const pageUnsubscribers = new Map<string, () => void>()
  const listeners = new Set<(snapshot: BrowserSessionSnapshot) => void>()
  const operations = new Set<Promise<unknown>>()
  let order: string[] = []
  let selectedTargetId: string | undefined
  let disposed = false
  let ensuringPage: Promise<BrowserSessionPage> | undefined

  const snapshot = (): BrowserSessionSnapshot => ({
    tabs: order.flatMap((targetId) => {
      const state = pageStates.get(targetId)
      return state ? [{ ...state }] : []
    }),
    ...(selectedTargetId === undefined ? {} : { selectedTargetId }),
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

  const stateOf = (page: BrowserSessionPage): BrowserSessionTab => ({
    targetId: page.targetId,
    title: page.title,
    url: page.url,
    loading: page.loading,
    ...(page.openerTargetId === undefined ? {} : { openerTargetId: page.openerTargetId }),
  })

  const addPage = (page: BrowserSessionPage, select: boolean) => {
    if (disposed || page.closed) return
    if (!pages.has(page.targetId)) {
      pages.set(page.targetId, page)
      order = [...order, page.targetId]
      pageStates.set(page.targetId, stateOf(page))
      pageUnsubscribers.set(
        page.targetId,
        page.onStateChange((state) => {
          if (disposed || pages.get(page.targetId) !== page) return
          pageStates.set(page.targetId, { ...state })
          notify()
        }),
      )
    }
    if (select || selectedTargetId === undefined) selectedTargetId = page.targetId
    notify()
  }

  const ensurePage = (): Promise<BrowserSessionPage> => {
    if (ensuringPage) return ensuringPage
    const operation = browser
      .newPage({ url: newTabUrl })
      .then((page) => {
        addPage(page, true)
        return page
      })
      .finally(() => {
        if (ensuringPage === operation) ensuringPage = undefined
      })
    ensuringPage = track(operation)
    return ensuringPage
  }

  const removePage = (page: BrowserSessionPage) => {
    const index = order.indexOf(page.targetId)
    if (index < 0) return
    pageUnsubscribers.get(page.targetId)?.()
    pageUnsubscribers.delete(page.targetId)
    pages.delete(page.targetId)
    pageStates.delete(page.targetId)
    order = order.filter((targetId) => targetId !== page.targetId)
    if (selectedTargetId === page.targetId) {
      selectedTargetId = order[Math.min(index, order.length - 1)]
    }
    notify()
    if (!disposed && order.length === 0) void ensurePage().catch(() => {})
  }

  for (const page of browser.pages) addPage(page, page.targetId === initialPage.targetId)
  if (!pages.has(initialPage.targetId)) addPage(initialPage, true)
  selectedTargetId = initialPage.targetId

  const unsubscribeLifecycle = browser.onPageLifecycle((event) => {
    if (disposed) return
    if (event.type === "created") {
      addPage(event.page, event.page.openerTargetId !== undefined)
      return
    }
    removePage(event.page)
  })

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
    selectedPage: () => (selectedTargetId ? pages.get(selectedTargetId) : undefined),
    page: (targetId) => pages.get(targetId),
    select(targetId) {
      if (!pages.has(targetId)) return false
      if (selectedTargetId === targetId) return true
      selectedTargetId = targetId
      notify()
      return true
    },
    cycle(direction) {
      if (order.length === 0) return
      const currentIndex = selectedTargetId ? order.indexOf(selectedTargetId) : -1
      const nextIndex = currentIndex < 0 ? 0 : (currentIndex + direction + order.length) % order.length
      selectedTargetId = order[nextIndex]
      notify()
      return selectedTargetId ? pages.get(selectedTargetId) : undefined
    },
    async newTab(url = newTabUrl) {
      if (disposed) throw new Error("Browser session is disposed")
      const replacement = ensuringPage
      if (replacement) {
        const page = await replacement
        if (page.url !== url) await track(Promise.resolve(page.goto(url)))
        addPage(page, true)
        return page
      }
      const page = await track(browser.newPage({ url }))
      addPage(page, true)
      return page
    },
    async closeTab(targetId = selectedTargetId) {
      if (!targetId) return false
      const page = pages.get(targetId)
      if (!page) return false
      await track(Promise.resolve(page.close()))
      removePage(page)
      return true
    },
    async settle() {
      while (operations.size > 0) await Promise.allSettled([...operations])
    },
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribeLifecycle()
      for (const unsubscribe of pageUnsubscribers.values()) unsubscribe()
      pageUnsubscribers.clear()
      listeners.clear()
    },
  }
}
