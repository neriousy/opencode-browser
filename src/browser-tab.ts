import { normalizeBrowserUrl, type ChromiumNavigationResult } from "opentui-browser"
import type { BrowserControlStatus } from "./control.js"

export type ControlledBrowserTabPage = {
  readonly targetId: string
  readonly url?: string
  goto: (url: string) => Promise<ChromiumNavigationResult>
}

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
  page: ControlledBrowserTabPage,
  initialUrl: string,
): BrowserTabController {
  let expectedUrl = initialUrl

  const status = (): BrowserControlStatus => ({
    visible: tab.snapshot().active,
    pageTargetId: page.targetId,
    currentUrl: page.url || expectedUrl,
    expectedUrl,
  })

  return {
    show() {
      tab.show()
      return status()
    },
    async open(url) {
      const normalized = normalizeBrowserUrl(url, ["http:", "https:"])
      expectedUrl = normalized
      tab.show()
      tab.setLoading(true)
      try {
        await page.goto(normalized)
        return status()
      } catch (error) {
        tab.setLoading(false)
        throw error
      }
    },
    hide() {
      tab.hide()
      return status()
    },
    status,
  }
}
