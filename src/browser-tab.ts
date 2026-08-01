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
  recoverTab: (targetId: string) => Promise<BrowserControlStatus>
  selectTab: (targetId: string) => BrowserControlStatus
  closeTab: (targetId?: string) => Promise<BrowserControlStatus>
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
  for (const item of session.snapshot().tabs) expectedUrls.set(item.targetId, item.url || initialUrl)

  const status = (): BrowserControlStatus => {
    const selected = session.selectedPage()
    const snapshot = session.snapshot()
    const currentTargets = new Set(snapshot.tabs.map((item) => item.targetId))
    for (const targetId of expectedUrls.keys()) {
      if (!currentTargets.has(targetId)) expectedUrls.delete(targetId)
    }
    for (const item of snapshot.tabs) {
      if (!expectedUrls.has(item.targetId)) expectedUrls.set(item.targetId, item.url || initialUrl)
    }
    const currentUrl = selected?.url || initialUrl
    return {
      visible: tab.snapshot().active,
      pageTargetId: selected?.targetId ?? "",
      currentUrl,
      expectedUrl: selected ? (expectedUrls.get(selected.targetId) ?? currentUrl) : initialUrl,
      tabs: snapshot.tabs.map((item) => ({
        targetId: item.targetId,
        title: item.title,
        url: item.url,
        loading: item.loading,
        selected: item.targetId === snapshot.selectedTargetId,
      })),
    }
  }
  const selectedPage = () => {
    const page = session.selectedPage()
    if (!page) throw new Error("No browser tab is selected")
    return page
  }

  return {
    show() {
      tab.show()
      return status()
    },
    async open(url) {
      const normalized = normalizeBrowserUrl(url, ["http:", "https:"])
      tab.show()
      tab.setLoading(true)
      const page = session.selectedPage()
      if (!page) {
        try {
          const created = await session.newTab(normalized)
          expectedUrls.set(created.targetId, normalized)
          tab.setLoading(created.loading)
          return status()
        } catch (error) {
          tab.setLoading(false)
          throw error
        }
      }
      expectedUrls.set(page.targetId, normalized)
      try {
        await page.goto(normalized)
        return status()
      } catch (error) {
        tab.setLoading(false)
        throw error
      }
    },
    async newTab(url) {
      const normalized = url === undefined ? initialUrl : normalizeBrowserUrl(url, ["http:", "https:"])
      tab.show()
      const page = await session.newTab(normalized)
      expectedUrls.set(page.targetId, normalized)
      return status()
    },
    async recoverTab(targetId) {
      const failed = session.page(targetId)
      if (!failed) throw new Error(`Browser tab not found: ${targetId}`)
      const replacementUrl = expectedUrls.get(targetId) ?? failed.url ?? initialUrl
      tab.show()
      tab.setLoading(true)
      try {
        const replacement = await session.replaceTab(targetId, replacementUrl)
        expectedUrls.delete(targetId)
        expectedUrls.set(replacement.targetId, replacementUrl)
        tab.setLoading(replacement.loading)
        return status()
      } catch (error) {
        tab.setLoading(false)
        throw error
      }
    },
    selectTab(targetId) {
      if (!session.select(targetId)) throw new Error(`Browser tab not found: ${targetId}`)
      tab.show()
      return status()
    },
    async closeTab(targetId) {
      if (!(await session.closeTab(targetId))) throw new Error(`Browser tab not found: ${targetId ?? "selected"}`)
      await session.settle()
      return status()
    },
    cycleTab(direction) {
      if (!session.cycle(direction)) throw new Error("No browser tab is available")
      tab.show()
      return status()
    },
    async back() {
      const page = selectedPage()
      await page.goBack()
      expectedUrls.set(page.targetId, page.url)
      return status()
    },
    async forward() {
      const page = selectedPage()
      await page.goForward()
      expectedUrls.set(page.targetId, page.url)
      return status()
    },
    async reload() {
      await selectedPage().reload()
      return status()
    },
    async stop() {
      await selectedPage().stop()
      return status()
    },
    hide() {
      tab.hide()
      return status()
    },
    status,
  }
}
