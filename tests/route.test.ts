import { expect, test } from "bun:test"
import {
  BROWSER_IDLE_FOOTER,
  createBrowserNavigationFooter,
  createBrowserRouteNavigationOptions,
  createBrowserViewTransitions,
  type BrowserNavigationFooterScheduler,
  type BrowserRouteView,
} from "../src/route.js"

class TestFooterScheduler implements BrowserNavigationFooterScheduler {
  readonly callbacks = new Map<number, () => void>()
  readonly cleared: number[] = []
  nextId = 1

  setInterval(callback: () => void): number {
    const id = this.nextId++
    this.callbacks.set(id, callback)
    return id
  }

  clearInterval(id: unknown): void {
    if (typeof id !== "number") throw new Error("Expected a numeric test timer")
    this.cleared.push(id)
    this.callbacks.delete(id)
  }

  tick() {
    for (const callback of [...this.callbacks.values()]) callback()
  }
}

test("disables the renderable's centered indicator so the last page frame stays visible", () => {
  const states: Array<{ url: string; loading: boolean }> = []

  const options = createBrowserRouteNavigationOptions((state) => states.push(state))

  expect(options.showLoadingIndicator).toBe(false)
  options.onNavigationStateChange({ url: "https://example.com", loading: true })
  expect(states).toEqual([{ url: "https://example.com", loading: true }])
})

test("shows an immediate animated loading footer and restores shortcuts when navigation stops", () => {
  const scheduler = new TestFooterScheduler()
  const view = { bottomTitle: undefined as string | undefined }
  const footer = createBrowserNavigationFooter(view, scheduler)

  footer.update({ url: "https://example.com/next", loading: true })

  expect(view.bottomTitle).toMatch(/^ ⠋ loading… $/u)
  expect(scheduler.callbacks.size).toBe(1)
  const firstFrame = view.bottomTitle
  scheduler.tick()
  expect(view.bottomTitle).not.toBe(firstFrame)

  footer.update({ url: "https://example.com/next", loading: false })
  expect(view.bottomTitle).toBe(BROWSER_IDLE_FOOTER)
  expect(scheduler.callbacks.size).toBe(0)
  expect(scheduler.cleared).toEqual([1])

  footer.dispose()
})

test("owns one timer for the route lifetime and ignores late navigation callbacks", () => {
  const scheduler = new TestFooterScheduler()
  const view = { bottomTitle: undefined as string | undefined }
  const footer = createBrowserNavigationFooter(view, scheduler)

  footer.update({ url: "https://example.com/a", loading: true })
  footer.update({ url: "https://example.com/b", loading: true })
  expect(scheduler.callbacks.size).toBe(1)

  footer.dispose()
  footer.dispose()
  expect(scheduler.callbacks.size).toBe(0)
  expect(view.bottomTitle).toBe(BROWSER_IDLE_FOOTER)

  footer.update({ url: "https://example.com/late", loading: true })
  expect(scheduler.callbacks.size).toBe(0)
  expect(view.bottomTitle).toBe(BROWSER_IDLE_FOOTER)
})

test("starts with the shortcut footer without allocating a timer", () => {
  const scheduler = new TestFooterScheduler()
  const view = { bottomTitle: undefined as string | undefined }

  const footer = createBrowserNavigationFooter(view, scheduler)

  expect(view.bottomTitle).toBe(BROWSER_IDLE_FOOTER)
  expect(scheduler.callbacks.size).toBe(0)
  footer.dispose()
})

test("closes a disposed view immediately and gates the next mount on that cleanup", async () => {
  const transitions = createBrowserViewTransitions()
  const events: string[] = []
  let releaseStart = () => {}
  let releaseClose = () => {}
  const first: BrowserRouteView = {
    async start() {
      events.push("first:start")
      await new Promise<void>((resolve) => {
        releaseStart = resolve
      })
    },
    async close() {
      events.push("first:close")
      await new Promise<void>((resolve) => {
        releaseClose = resolve
      })
    },
    focus() {
      events.push("first:focus")
    },
  }
  const second: BrowserRouteView = {
    async start() {
      events.push("second:start")
    },
    async close() {
      events.push("second:close")
    },
    focus() {
      events.push("second:focus")
    },
  }
  let firstDisposed = false

  const firstMount = transitions.mount(first, () => firstDisposed)
  await Promise.resolve()
  firstDisposed = true
  const firstUnmount = transitions.unmount(first)
  await Promise.resolve()
  expect(events).toEqual(["first:start", "first:close"])

  const secondMount = transitions.mount(second, () => false)
  await Promise.resolve()
  expect(events).toEqual(["first:start", "first:close"])

  releaseClose()
  await Promise.all([firstUnmount, secondMount])
  expect(events).toEqual(["first:start", "first:close", "second:start", "second:focus"])

  releaseStart()
  await firstMount

  expect(events).toEqual(["first:start", "first:close", "second:start", "second:focus"])
})

test("does not let a poisoned target's slow cleanup block a different target", async () => {
  const transitions = createBrowserViewTransitions()
  const events: string[] = []
  let releasePoisonedClose = () => {}
  const poisoned: BrowserRouteView = {
    async start() {},
    async close() {
      events.push("poisoned:close")
      await new Promise<void>((resolve) => {
        releasePoisonedClose = resolve
      })
    },
    focus() {},
  }
  const replacement: BrowserRouteView = {
    async start() {
      events.push("replacement:start")
    },
    async close() {},
    focus() {
      events.push("replacement:focus")
    },
  }

  await transitions.mount(
    poisoned,
    () => false,
    () => false,
    "target-a",
  )
  const poisonedClose = transitions.unmount(poisoned, "target-a")
  await transitions.mount(
    replacement,
    () => false,
    () => true,
    "target-b",
  )

  expect(events).toEqual(["poisoned:close", "replacement:start", "replacement:focus"])
  releasePoisonedClose()
  await poisonedClose
})

test("does not auto-focus after delayed start when the caller's focus target changed", async () => {
  const transitions = createBrowserViewTransitions()
  const events: string[] = []
  let releaseStart = () => {}
  let shouldAutoFocus = true
  const view: BrowserRouteView = {
    async start() {
      events.push("start")
      await new Promise<void>((resolve) => {
        releaseStart = resolve
      })
    },
    async close() {},
    focus() {
      events.push("focus")
    },
  }

  const mounted = transitions.mount(
    view,
    () => false,
    () => shouldAutoFocus,
  )
  await Promise.resolve()
  shouldAutoFocus = false
  releaseStart()
  await mounted

  expect(events).toEqual(["start"])
})

test("suppresses a start error caused by teardown but preserves live startup failures", async () => {
  const transitions = createBrowserViewTransitions()
  let rejectStart = (_error: Error) => {}
  let disposed = false
  const teardownView: BrowserRouteView = {
    start: () =>
      new Promise<void>((_resolve, reject) => {
        rejectStart = reject
      }),
    async close() {},
    focus() {},
  }

  const mount = transitions.mount(teardownView, () => disposed)
  await Promise.resolve()
  disposed = true
  await transitions.unmount(teardownView)
  rejectStart(new Error("closed while starting"))
  await expect(mount).resolves.toBeUndefined()

  const startupError = new Error("chromium unavailable")
  const failedView: BrowserRouteView = {
    async start() {
      throw startupError
    },
    async close() {},
    focus() {},
  }
  await expect(transitions.mount(failedView, () => false)).rejects.toBe(startupError)
})
