import { expect, test } from "bun:test"
import { createBrowserPresentationTransitions, type BrowserPresentationView } from "../src/presentation.js"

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
