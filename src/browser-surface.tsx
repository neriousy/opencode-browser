import type { Context } from "@opencode-ai/plugin/tui/context"
import type { Renderable } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import { BrowserRenderable, type BrowserRenderableOptions } from "opentui-browser"
import { onCleanup, onMount } from "solid-js"
import type { BrowserSessionPage } from "./browser-session.js"
import type { BrowserTabState } from "./browser-tab.js"
import { BROWSER_IDLE_FOOTER } from "./browser-ui.js"
import { createBrowserPresentationTransitions } from "./presentation.js"

export function BrowserSurface(props: {
  readonly context: Context
  readonly tabId: string
  readonly page: BrowserSessionPage
  readonly tab: BrowserTabState
  readonly transitions: ReturnType<typeof createBrowserPresentationTransitions>
  readonly restoreFocus: () => Renderable | undefined
  readonly registerSurface: (surface: BrowserRenderable) => () => void
  readonly shouldAutoFocus: () => boolean
  readonly onStarted?: (tabId: string, page: BrowserSessionPage) => void
  readonly onStartFailure?: (tabId: string, page: BrowserSessionPage, error: unknown) => void
  readonly onStopped?: (page: BrowserSessionPage) => void
  readonly createRenderable?: (renderer: Context["renderer"], options: BrowserRenderableOptions) => BrowserRenderable
}) {
  let view: BrowserRenderable
  const options: BrowserRenderableOptions = {
    showLoadingIndicator: true,
    page: props.page,
    width: "100%",
    height: "auto",
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
    border: ["left", "right", "bottom"],
    borderColor: props.context.theme.border.default,
    focusedBorderColor: props.context.theme.text.action.primary.focused,
    bottomTitle: BROWSER_IDLE_FOOTER,
    bottomTitleAlignment: "right",
    onError(error) {
      props.context.ui.toast.show({ variant: "error", title: "Browser", message: error.message })
    },
  }
  view =
    props.createRenderable?.(props.context.renderer, options) ?? new BrowserRenderable(props.context.renderer, options)
  const releaseSurface = props.registerSurface(view)
  let disposed = false

  onMount(() => {
    const mount = () => props.transitions.mount(view, () => disposed, props.shouldAutoFocus, props.page.targetId)
    void (async () => {
      try {
        await mount()
      } catch {
        if (disposed) return
        // The first retry lets the Shared Browser Page reconcile an ambiguous Presentation start in place.
        await mount()
      }
      if (!disposed) props.onStarted?.(props.tabId, props.page)
    })().catch((error: unknown) => {
      if (disposed) return
      if (props.onStartFailure) {
        props.onStartFailure(props.tabId, props.page, error)
        return
      }
      props.context.ui.toast.show({
        variant: "error",
        title: "Browser failed to start",
        message: error instanceof Error ? error.message : String(error),
      })
    })
  })

  onCleanup(() => {
    disposed = true
    props.onStopped?.(props.page)
    releaseSurface()
    const restore = () => {
      const target = props.restoreFocus()
      if (!props.tab.snapshot().active && target && !target.isDestroyed) target.focus()
    }
    void props.transitions.unmount(view, props.page.targetId).then(restore, restore)
  })

  return view as unknown as JSX.Element
}
