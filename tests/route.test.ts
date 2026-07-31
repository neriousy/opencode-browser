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

test("serializes old view cleanup before a shared page is mounted again", async () => {
  const transitions = createBrowserViewTransitions()
  const events: string[] = []
  let releaseStart = () => {}
  const first: BrowserRouteView = {
    async start() {
      events.push("first:start")
      await new Promise<void>((resolve) => {
        releaseStart = resolve
      })
    },
    async close() {
      events.push("first:close")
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
  const secondMount = transitions.mount(second, () => false)
  expect(events).toEqual(["first:start"])

  releaseStart()
  await Promise.all([firstMount, firstUnmount, secondMount])

  expect(events).toEqual(["first:start", "first:close", "second:start", "second:focus"])
})
