import type { Context, Slot } from "@opencode-ai/plugin/tui/context"
import { CliRenderEvents, TextAttributes, type Renderable } from "@opentui/core"
import { useTerminalDimensions, type JSX } from "@opentui/solid"
import {
  BrowserRenderable,
  type BrowserPage,
  type BrowserRenderableOptions,
  type ChromiumNavigationState,
} from "opentui-browser"
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import type { BrowserTabController, BrowserTabState } from "./browser-tab.js"
import { BROWSER_MODE } from "./constants.js"
import {
  BROWSER_IDLE_FOOTER,
  createBrowserNavigationFooter,
  createBrowserRouteNavigationOptions,
  createBrowserViewTransitions,
} from "./route.js"

type BrowserTabItem =
  | {
      readonly type: "host"
      readonly id: string
      readonly title: string
      readonly active: boolean
      readonly busy: boolean
      readonly attention: boolean
      readonly unread?: "activity" | "error"
      readonly select: () => void
    }
  | {
      readonly type: "browser"
      readonly id: "browser"
      readonly title: "Browser"
      readonly active: boolean
      readonly busy: boolean
      readonly attention: false
      readonly unread?: undefined
      readonly select: () => void
    }

export function createBrowserTabSlot(
  context: Context,
  page: BrowserPage,
  tab: BrowserTabState,
  controller: BrowserTabController,
  options: {
    readonly renderSurface?: (props: {
      readonly context: Context
      readonly page: BrowserPage
      readonly tab: BrowserTabState
      readonly restoreFocus: () => Renderable | undefined
    }) => JSX.Element
  } = {},
): Slot<"app"> {
  return () => (
    <BrowserWorkspace
      context={context}
      page={page}
      tab={tab}
      controller={controller}
      renderSurface={options.renderSurface}
    />
  )
}

export function BrowserWorkspace(props: {
  readonly context: Context
  readonly page: BrowserPage
  readonly tab: BrowserTabState
  readonly controller: BrowserTabController
  readonly renderSurface?: (props: {
    readonly context: Context
    readonly page: BrowserPage
    readonly tab: BrowserTabState
    readonly restoreFocus: () => Renderable | undefined
  }) => JSX.Element
}) {
  const [snapshot, setSnapshot] = createSignal(props.tab.snapshot())
  const route = () => props.context.ui.router.current()
  const tabs = () => props.context.ui.tabs.list()
  const showStrip = () =>
    snapshot().active || (snapshot().open && props.context.ui.tabs.enabled() && route().type !== "plugin")
  let restoreFocus: Renderable | undefined

  const onFocusedRenderable = (current: Renderable | null) => {
    if (snapshot().active || !current || current.isDestroyed) return
    restoreFocus = current
  }
  props.context.renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, onFocusedRenderable)
  onCleanup(() => props.context.renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, onFocusedRenderable))

  onMount(() => {
    setSnapshot(props.tab.snapshot())
    onCleanup(props.tab.subscribe(setSnapshot))
  })

  let popMode: (() => void) | undefined
  createEffect(() => {
    if (snapshot().active) {
      popMode ??= props.context.keymap.mode.push(BROWSER_MODE)
      return
    }
    popMode?.()
    popMode = undefined
  })
  onCleanup(() => popMode?.())

  let selectedRoute: string | undefined
  createEffect(() => {
    const current = route()
    const identity =
      current.type === "home"
        ? "home"
        : current.type === "session"
          ? `session:${current.sessionID}`
          : `plugin:${current.id}:${current.name}:${JSON.stringify(current.data ?? {})}`
    if (!snapshot().active) {
      selectedRoute = undefined
      return
    }
    if (selectedRoute === undefined) {
      selectedRoute = identity
      return
    }
    if (selectedRoute !== identity) props.tab.hide()
  })

  const showError = (title: string, error: unknown) =>
    props.context.ui.toast.show({
      variant: "error",
      title,
      message: error instanceof Error ? error.message : String(error),
    })

  const show = () => {
    props.controller.show()
    props.context.ui.dialog.clear()
  }
  const open = async (value: string) => {
    await props.controller.open(value).catch((error: unknown) => showError("Navigation failed", error))
    props.context.ui.dialog.clear()
  }
  const promptLocation = async () => {
    const value = await props.context.ui.dialog.prompt({
      title: "Open browser location",
      placeholder: "https://example.com",
      value: props.controller.status().currentUrl.startsWith("http") ? props.controller.status().currentUrl : undefined,
    })
    if (value === undefined) return
    await open(value)
  }

  props.context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "browser.show",
        title: "Open browser tab",
        description: "Show the shared Chromium page in the OpenCode tab strip",
        group: "Browser",
        palette: true,
        slash: { name: "browser", arguments: true },
        run(input) {
          const value = input?.trim()
          if (value) return open(value)
          show()
        },
      },
      {
        id: "browser.location",
        title: "Open browser location",
        description: "Navigate the shared Chromium page",
        group: "Browser",
        palette: true,
        bind: false,
        run: promptLocation,
      },
      {
        id: "browser.hide",
        title: "Return to OpenCode",
        description: "Select the OpenCode tab without closing Chromium",
        group: "Browser",
        palette: true,
        bind: false,
        enabled: () => snapshot().active,
        run() {
          props.controller.hide()
          props.context.ui.dialog.clear()
        },
      },
      {
        id: "browser.close",
        title: "Close browser tab",
        description: "Remove the Browser tab while keeping the plugin ready to reopen",
        group: "Browser",
        palette: true,
        bind: false,
        enabled: () => snapshot().open,
        run() {
          props.tab.close()
          props.context.ui.dialog.clear()
        },
      },
    ],
  }))

  props.context.keymap.layer(() => ({
    mode: "global",
    enabled: snapshot().active,
    priority: 100,
    commands: [
      {
        title: "Open browser location",
        description: "Navigate the shared Chromium page",
        group: "Browser",
        bind: "ctrl+l",
        run: promptLocation,
      },
      {
        title: "Return to OpenCode",
        description: "Select the previous OpenCode view",
        group: "Browser",
        bind: "ctrl+shift+b",
        run() {
          props.controller.hide()
        },
      },
    ],
  }))

  return (
    <>
      <Show when={showStrip()}>
        <BrowserTabStrip context={props.context} tab={props.tab} snapshot={snapshot} />
      </Show>
      <Show when={snapshot().active}>
        <box
          position="absolute"
          top={1}
          bottom={0}
          left={0}
          right={0}
          zIndex={998}
          backgroundColor={props.context.theme.background.default}
        >
          {props.renderSurface ? (
            props.renderSurface({
              context: props.context,
              page: props.page,
              tab: props.tab,
              restoreFocus: () => restoreFocus,
            })
          ) : (
            <BrowserSurface
              context={props.context}
              page={props.page}
              tab={props.tab}
              restoreFocus={() => restoreFocus}
            />
          )}
        </box>
      </Show>
    </>
  )
}

function BrowserTabStrip(props: {
  readonly context: Context
  readonly tab: BrowserTabState
  readonly snapshot: () => ReturnType<BrowserTabState["snapshot"]>
}) {
  const dimensions = useTerminalDimensions()
  const [hovered, setHovered] = createSignal<string>()
  const route = () => props.context.ui.router.current()
  const items = createMemo<BrowserTabItem[]>(() => {
    const tabsEnabled = props.context.ui.tabs.enabled()
    const sessions: BrowserTabItem[] = (tabsEnabled ? props.context.ui.tabs.list() : []).map((item) => ({
      type: "host",
      id: item.sessionID,
      title: item.title ?? "Untitled session",
      active: !props.snapshot().active && item.active,
      busy: item.busy,
      attention: item.attention,
      unread: item.unread,
      select() {
        props.tab.hide()
        props.context.ui.tabs.focus(item.sessionID)
      },
    }))
    const current = route()
    const currentMissing = current.type === "session" && !sessions.some((item) => item.id === current.sessionID)
    const fallback: BrowserTabItem[] =
      current.type === "home"
        ? [
            {
              type: "host",
              id: "opencode-home",
              title: "New session",
              active: !props.snapshot().active,
              busy: false,
              attention: false,
              select: props.tab.hide,
            },
          ]
        : currentMissing
          ? [
              {
                type: "host",
                id: `opencode-session:${current.sessionID}`,
                title: "OpenCode",
                active: !props.snapshot().active,
                busy: false,
                attention: false,
                select: props.tab.hide,
              },
            ]
          : current.type === "plugin"
            ? [
                {
                  type: "host",
                  id: "opencode-plugin",
                  title: "OpenCode",
                  active: !props.snapshot().active,
                  busy: false,
                  attention: false,
                  select: props.tab.hide,
                },
              ]
            : []
    return [
      ...fallback,
      ...sessions,
      {
        type: "browser",
        id: "browser",
        title: "Browser",
        active: props.snapshot().active,
        busy: props.snapshot().loading,
        attention: false,
        select: props.tab.show,
      },
    ]
  })
  const width = () => Math.max(6, Math.min(32, Math.floor(dimensions().width / Math.max(1, items().length))))

  return (
    <box
      position="absolute"
      top={0}
      left={0}
      right={0}
      height={1}
      zIndex={999}
      flexDirection="row"
      backgroundColor={props.context.theme.background.default}
      onMouseDown={(event) => event.stopPropagation()}
      onMouseUp={(event) => event.stopPropagation()}
    >
      <For each={items()}>
        {(item, index) => {
          const active = () => item.active
          const feedback = () => {
            if (item.attention) return props.context.theme.text.feedback.warning.default
            if (item.unread === "error") return props.context.theme.text.feedback.error.default
            if (item.busy || item.unread === "activity") return props.context.theme.text.action.primary.default
            return active() ? props.context.theme.text.default : props.context.theme.text.subdued
          }
          return (
            <box
              width={width()}
              height={1}
              flexShrink={1}
              flexDirection="row"
              backgroundColor={
                active() || hovered() === item.id
                  ? props.context.theme.background.surface.offset
                  : props.context.theme.background.default
              }
              onMouseOver={() => setHovered(item.id)}
              onMouseOut={() => setHovered(undefined)}
              onMouseDown={(event) => event.stopPropagation()}
              onMouseUp={(event) => {
                event.stopPropagation()
                item.select()
              }}
            >
              <text
                width={3}
                fg={feedback()}
                selectable={false}
                attributes={active() ? TextAttributes.BOLD : undefined}
              >
                {item.busy ? " ● " : ` ${index() + 1} `}
              </text>
              <text
                flexGrow={1}
                minWidth={1}
                fg={active() ? props.context.theme.text.default : props.context.theme.text.subdued}
                selectable={false}
                wrapMode="none"
                truncate
                attributes={active() ? TextAttributes.BOLD : undefined}
              >
                {item.title}
              </text>
              <Show when={item.type === "browser"}>
                <text
                  width={2}
                  fg={props.context.theme.text.subdued}
                  selectable={false}
                  onMouseUp={(event) => {
                    event.stopPropagation()
                    props.tab.close()
                  }}
                >
                  ×
                </text>
              </Show>
            </box>
          )
        }}
      </For>
    </box>
  )
}

function BrowserSurface(props: {
  readonly context: Context
  readonly page: BrowserPage
  readonly tab: BrowserTabState
  readonly restoreFocus: () => Renderable | undefined
}) {
  const transitions = createBrowserViewTransitions()
  let navigationFooter: ReturnType<typeof createBrowserNavigationFooter> | undefined
  let latestNavigationState: ChromiumNavigationState | undefined
  let view: BrowserRenderable
  const options: BrowserRenderableOptions & {
    showLoadingIndicator: false
    onNavigationStateChange: (state: ChromiumNavigationState) => void
  } = {
    ...createBrowserRouteNavigationOptions((state) => {
      latestNavigationState = state
      props.tab.setLoading(state.loading)
      navigationFooter?.update(state)
    }),
    page: props.page,
    width: "100%",
    height: "100%",
    flexGrow: 1,
    minHeight: 0,
    border: true,
    borderColor: props.context.theme.border.default,
    focusedBorderColor: props.context.theme.text.action.primary.focused,
    title: " OpenCode Browser ",
    titleColor: props.context.theme.text.action.primary.default,
    bottomTitle: BROWSER_IDLE_FOOTER,
    bottomTitleAlignment: "right",
    onKeyDown(key) {
      view.handleKeyPress(key)
    },
    onPaste(event) {
      view.handlePaste(event)
    },
    onError(error) {
      props.context.ui.toast.show({ variant: "error", title: "Browser", message: error.message })
    },
  }
  view = new BrowserRenderable(props.context.renderer, options)
  let disposed = false

  onMount(() => {
    navigationFooter = createBrowserNavigationFooter(view)
    if (latestNavigationState) navigationFooter.update(latestNavigationState)
    void transitions
      .mount(view, () => disposed)
      .catch((error: unknown) => {
        props.tab.setLoading(false)
        props.context.ui.toast.show({
          variant: "error",
          title: "Browser failed to start",
          message: error instanceof Error ? error.message : String(error),
        })
      })
  })

  onCleanup(() => {
    disposed = true
    navigationFooter?.dispose()
    void transitions.unmount(view).finally(() => {
      const target = props.restoreFocus()
      if (!props.tab.snapshot().active && target && !target.isDestroyed) target.focus()
    })
  })

  return view as unknown as JSX.Element
}
