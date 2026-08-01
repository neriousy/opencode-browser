import type { TuiPluginApi, TuiRouteDefinition } from "@opencode-ai/plugin/v1/tui"
import type { JSX } from "@opentui/solid"
import {
  BrowserRenderable,
  type BrowserPage,
  type BrowserRenderableOptions,
  type ChromiumNavigationState,
} from "opentui-browser"
import { onCleanup, onMount } from "solid-js"
import { BROWSER_MODE } from "./constants.js"

export const BROWSER_IDLE_FOOTER = " ctrl+l location · ctrl+shift+b back "
const BROWSER_LOADING_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const
const BROWSER_LOADING_FRAME_MS = 80

type BrowserNavigationFooterView = {
  bottomTitle: string | undefined
}

type BrowserRouteRenderableOptions = BrowserRenderableOptions & {
  showLoadingIndicator: false
  onNavigationStateChange: (state: ChromiumNavigationState) => void
}

export function createBrowserRouteNavigationOptions(
  onNavigationStateChange: (state: ChromiumNavigationState) => void,
): Pick<BrowserRouteRenderableOptions, "showLoadingIndicator" | "onNavigationStateChange"> {
  return {
    showLoadingIndicator: false,
    onNavigationStateChange,
  }
}

export type BrowserNavigationFooterScheduler = {
  setInterval: (callback: () => void, milliseconds: number) => unknown
  clearInterval: (timer: unknown) => void
}

export type BrowserNavigationFooter = {
  update: (state: ChromiumNavigationState) => void
  dispose: () => void
}

const browserNavigationFooterScheduler: BrowserNavigationFooterScheduler = {
  setInterval(callback, milliseconds) {
    const timer = setInterval(callback, milliseconds)
    if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref()
    return timer
  },
  clearInterval(timer) {
    clearInterval(timer as ReturnType<typeof setInterval>)
  },
}

export function createBrowserRoute(api: TuiPluginApi, page: BrowserPage): TuiRouteDefinition["render"] {
  const transitions = createBrowserViewTransitions()

  return (): JSX.Element => {
    let navigationFooter: BrowserNavigationFooter | undefined
    let latestNavigationState: ChromiumNavigationState | undefined
    let view: BrowserRenderable
    const options: BrowserRouteRenderableOptions = {
      ...createBrowserRouteNavigationOptions((state) => {
        latestNavigationState = state
        navigationFooter?.update(state)
      }),
      page,
      width: "100%",
      height: "100%",
      flexGrow: 1,
      minHeight: 0,
      border: true,
      borderColor: api.theme.current.borderSubtle,
      focusedBorderColor: api.theme.current.borderActive,
      title: " OpenCode Browser ",
      titleColor: api.theme.current.primary,
      bottomTitle: BROWSER_IDLE_FOOTER,
      bottomTitleAlignment: "right",
      onKeyDown(key) {
        view.handleKeyPress(key)
      },
      onPaste(event) {
        view.handlePaste(event)
      },
      onError(error) {
        api.ui.toast({ variant: "error", title: "Browser", message: error.message })
      },
    }
    view = new BrowserRenderable(api.renderer, options)
    let popMode: (() => void) | undefined
    let disposed = false

    onMount(() => {
      navigationFooter = createBrowserNavigationFooter(view)
      if (latestNavigationState) navigationFooter.update(latestNavigationState)
      popMode = api.mode.push(BROWSER_MODE)
      void transitions
        .mount(view, () => disposed)
        .then(
          () => {},
          (error: unknown) => {
            api.ui.toast({
              variant: "error",
              title: "Browser failed to start",
              message: error instanceof Error ? error.message : String(error),
            })
          },
        )
    })

    onCleanup(() => {
      disposed = true
      popMode?.()
      navigationFooter?.dispose()
      void transitions.unmount(view)
    })

    return view as unknown as JSX.Element
  }
}

export function createBrowserNavigationFooter(
  view: BrowserNavigationFooterView,
  scheduler: BrowserNavigationFooterScheduler = browserNavigationFooterScheduler,
): BrowserNavigationFooter {
  let disposed = false
  let loading = false
  let frame = 0
  let timer: unknown
  let timerActive = false

  const stopTimer = () => {
    if (!timerActive) return
    timerActive = false
    scheduler.clearInterval(timer)
    timer = undefined
  }
  const showIdle = () => {
    loading = false
    stopTimer()
    view.bottomTitle = BROWSER_IDLE_FOOTER
  }
  const showLoadingFrame = () => {
    view.bottomTitle = ` ${BROWSER_LOADING_FRAMES[frame]} loading… `
    frame = (frame + 1) % BROWSER_LOADING_FRAMES.length
  }
  const update = (state: ChromiumNavigationState) => {
    if (disposed) return
    if (!state.loading) {
      showIdle()
      return
    }
    if (loading) return
    loading = true
    frame = 0
    showLoadingFrame()
    timer = scheduler.setInterval(showLoadingFrame, BROWSER_LOADING_FRAME_MS)
    timerActive = true
  }

  view.bottomTitle = BROWSER_IDLE_FOOTER
  return {
    update,
    dispose() {
      if (disposed) return
      disposed = true
      showIdle()
    },
  }
}

export type BrowserRouteView = {
  start: () => Promise<void>
  close: () => Promise<void>
  focus: () => void
}

export function createBrowserViewTransitions() {
  const defaultTarget = Symbol("default-browser-view")
  const cleanupBarriers = new Map<unknown, Promise<void>>()

  return {
    mount(
      view: BrowserRouteView,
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
    unmount(view: BrowserRouteView, target: unknown = defaultTarget) {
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
