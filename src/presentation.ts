export type BrowserPresentationView = {
  start: () => Promise<void>
  close: () => Promise<void>
  focus: () => void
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
