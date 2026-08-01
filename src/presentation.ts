import { BROWSER_SURFACE_READY_TIMEOUT_MS } from "./constants.js"

export type BrowserPresentationView = {
  start: () => Promise<void>
  close: () => Promise<void>
  focus: () => void
}

type PresentationWaiter = {
  readonly complete: (result: { readonly error?: unknown }) => void
}

function readinessAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Browser Surface readiness was cancelled")
}

/** Coordinates explicit foreground navigation with the exact mounted Browser Surface. */
export function createBrowserPresentationReadiness(timeoutMs = BROWSER_SURFACE_READY_TIMEOUT_MS) {
  const readyPages = new Set<unknown>()
  const failedPages = new Map<unknown, unknown>()
  const waiters = new Map<unknown, Set<PresentationWaiter>>()
  let closed = false

  const settle = (page: unknown, result: { readonly error?: unknown } = {}) => {
    const pending = waiters.get(page)
    if (!pending) return
    waiters.delete(page)
    for (const waiter of pending) waiter.complete(result)
  }

  return {
    wait(page: unknown, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) return Promise.reject(readinessAbortReason(signal))
      if (closed) return Promise.reject(new Error("Browser workspace closed before its surface became ready"))
      if (readyPages.has(page)) return Promise.resolve()
      if (failedPages.has(page)) return Promise.reject(failedPages.get(page))
      return new Promise<void>((resolve, reject) => {
        const pending = waiters.get(page) ?? new Set<PresentationWaiter>()
        let settled = false
        let waiter: PresentationWaiter
        const timer = setTimeout(
          () =>
            waiter.complete({
              error: new Error(`Browser Surface did not become ready within ${timeoutMs}ms`),
            }),
          timeoutMs,
        )
        timer.unref?.()
        const onAbort = () => {
          if (signal) waiter.complete({ error: readinessAbortReason(signal) })
        }
        waiter = {
          complete(result) {
            if (settled) return
            settled = true
            clearTimeout(timer)
            signal?.removeEventListener("abort", onAbort)
            pending.delete(waiter)
            if (pending.size === 0) waiters.delete(page)
            if ("error" in result) reject(result.error)
            else resolve()
          },
        }
        pending.add(waiter)
        waiters.set(page, pending)
        signal?.addEventListener("abort", onAbort, { once: true })
        if (signal?.aborted) onAbort()
      })
    },
    started(page: unknown): void {
      if (closed) return
      failedPages.delete(page)
      readyPages.add(page)
      settle(page)
    },
    failed(page: unknown, error: unknown): void {
      readyPages.delete(page)
      failedPages.set(page, error)
      settle(page, { error })
    },
    unmounted(page: unknown): void {
      readyPages.delete(page)
      failedPages.delete(page)
      settle(page, { error: new Error("Browser Surface unmounted before becoming ready") })
    },
    close(): void {
      if (closed) return
      closed = true
      readyPages.clear()
      failedPages.clear()
      const error = new Error("Browser workspace closed before its surface became ready")
      for (const pending of [...waiters.values()]) {
        for (const waiter of [...pending]) waiter.complete({ error })
      }
      waiters.clear()
    },
  }
}

export function createBrowserPresentationTransitions() {
  const defaultTarget = Symbol("default-browser-presentation")
  const cleanupBarriers = new Map<unknown, Promise<void>>()

  return {
    mount(
      view: BrowserPresentationView,
      disposed: () => boolean,
      shouldAutoFocus: () => boolean = () => true,
      target: unknown = defaultTarget,
    ) {
      const ready = cleanupBarriers.get(target) ?? Promise.resolve()
      return ready.then(async () => {
        if (disposed()) return
        try {
          await view.start()
        } catch (error) {
          if (disposed()) return
          throw error
        }
        if (!disposed() && shouldAutoFocus()) view.focus()
      })
    },
    unmount(view: BrowserPresentationView, target: unknown = defaultTarget) {
      let close: Promise<void>
      try {
        close = Promise.resolve(view.close())
      } catch (error) {
        close = Promise.reject(error)
      }
      const settledClose = close.then(
        () => {},
        () => {},
      )
      const previous = cleanupBarriers.get(target) ?? Promise.resolve()
      const cleanupBarrier = Promise.all([previous, settledClose]).then(() => {})
      cleanupBarriers.set(target, cleanupBarrier)
      void cleanupBarrier.then(() => {
        if (cleanupBarriers.get(target) === cleanupBarrier) cleanupBarriers.delete(target)
      })
      return close
    },
  }
}
