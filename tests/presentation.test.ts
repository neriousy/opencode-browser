import { expect, test } from "bun:test"
import {
  createBrowserPresentationReadiness,
  createBrowserPresentationTransitions,
  type BrowserPresentationView,
} from "../src/presentation.js"

test("waits for the exact Browser Surface and invalidates it when unmounted", async () => {
  const readiness = createBrowserPresentationReadiness()
  const firstPage = {}
  const replacementPage = {}
  let firstReady = false
  const waiting = readiness.wait(firstPage).then(() => {
    firstReady = true
  })

  await Promise.resolve()
  expect(firstReady).toBe(false)
  readiness.started(replacementPage)
  await Promise.resolve()
  expect(firstReady).toBe(false)

  readiness.started(firstPage)
  await waiting
  expect(firstReady).toBe(true)
  await expect(readiness.wait(firstPage)).resolves.toBeUndefined()

  readiness.unmounted(firstPage)
  const afterUnmount = readiness.wait(firstPage)
  const failure = new Error("Browser Surface failed")
  readiness.failed(firstPage, failure)
  await expect(afterUnmount).rejects.toBe(failure)
})

test("treats unmount as a fresh lifecycle after a failed Presentation", async () => {
  const readiness = createBrowserPresentationReadiness()
  const page = {}
  const failure = new Error("Presentation failed")

  readiness.failed(page, failure)
  await expect(readiness.wait(page)).rejects.toBe(failure)
  readiness.unmounted(page)

  const remount = readiness.wait(page)
  readiness.started(page)
  await expect(remount).resolves.toBeUndefined()
})

test("bounds and cancels Browser Surface readiness waits", async () => {
  const readiness = createBrowserPresentationReadiness(5)
  await expect(readiness.wait({})).rejects.toThrow("did not become ready within 5ms")

  const page = {}
  const controller = new AbortController()
  const cancelled = readiness.wait(page, controller.signal)
  const reason = new Error("superseded")
  controller.abort(reason)
  await expect(cancelled).rejects.toBe(reason)

  const next = readiness.wait(page)
  readiness.started(page)
  await expect(next).resolves.toBeUndefined()
})

test("lets cancellation win over the ready fast path", async () => {
  const readiness = createBrowserPresentationReadiness()
  const page = {}
  readiness.started(page)
  const controller = new AbortController()
  const reason = new Error("stale foreground request")
  controller.abort(reason)

  await expect(readiness.wait(page, controller.signal)).rejects.toBe(reason)
})

test("closes a disposed presentation immediately and gates the next mount on that cleanup", async () => {
  const transitions = createBrowserPresentationTransitions()
  const events: string[] = []
  let releaseStart = () => {}
  let releaseClose = () => {}
  const first: BrowserPresentationView = {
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
  const second: BrowserPresentationView = {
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
  const transitions = createBrowserPresentationTransitions()
  const events: string[] = []
  let releasePoisonedClose = () => {}
  const poisoned: BrowserPresentationView = {
    async start() {},
    async close() {
      events.push("poisoned:close")
      await new Promise<void>((resolve) => {
        releasePoisonedClose = resolve
      })
    },
    focus() {},
  }
  const replacement: BrowserPresentationView = {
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
  const transitions = createBrowserPresentationTransitions()
  const events: string[] = []
  let releaseStart = () => {}
  let shouldAutoFocus = true
  const view: BrowserPresentationView = {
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
  const transitions = createBrowserPresentationTransitions()
  let rejectStart = (_error: Error) => {}
  let disposed = false
  const teardownView: BrowserPresentationView = {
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

  const startupError = new Error("electron unavailable")
  const failedView: BrowserPresentationView = {
    async start() {
      throw startupError
    },
    async close() {},
    focus() {},
  }
  await expect(transitions.mount(failedView, () => false)).rejects.toBe(startupError)
})
