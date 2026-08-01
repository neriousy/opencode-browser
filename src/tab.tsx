import type { Context, Slot } from "@opencode-ai/plugin/tui/context"
import { CliRenderEvents, InputRenderable, TextAttributes, type Renderable } from "@opentui/core"
import { useTerminalDimensions, type JSX } from "@opentui/solid"
import { BrowserRenderable, type BrowserRenderableOptions } from "opentui-browser"
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import type { BrowserSession, BrowserSessionPage } from "./browser-session.js"
import type { BrowserTabController, BrowserTabState } from "./browser-tab.js"
import { BROWSER_MODE } from "./constants.js"
import { BROWSER_IDLE_FOOTER, createBrowserViewTransitions } from "./route.js"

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
  session: BrowserSession,
  tab: BrowserTabState,
  controller: BrowserTabController,
  options: {
    readonly renderSurface?: (props: {
      readonly context: Context
      readonly page: BrowserSessionPage
      readonly tab: BrowserTabState
      readonly restoreFocus: () => Renderable | undefined
    }) => JSX.Element
  } = {},
): Slot<"app"> {
  return () => (
    <BrowserWorkspace
      context={context}
      session={session}
      tab={tab}
      controller={controller}
      renderSurface={options.renderSurface}
    />
  )
}

export function BrowserWorkspace(props: {
  readonly context: Context
  readonly session: BrowserSession
  readonly tab: BrowserTabState
  readonly controller: BrowserTabController
  readonly renderSurface?: (props: {
    readonly context: Context
    readonly page: BrowserSessionPage
    readonly tab: BrowserTabState
    readonly restoreFocus: () => Renderable | undefined
  }) => JSX.Element
}) {
  const surfaceTransitions = createBrowserViewTransitions()
  const [snapshot, setSnapshot] = createSignal(props.tab.snapshot())
  const [sessionSnapshot, setSessionSnapshot] = createSignal(props.session.snapshot())
  const selectedPage = createMemo(() => {
    const targetId = sessionSnapshot().selectedTargetId
    return targetId ? props.session.page(targetId) : undefined
  })
  const selectedPageState = createMemo(() => {
    const targetId = sessionSnapshot().selectedTargetId
    return sessionSnapshot().tabs.find((item) => item.targetId === targetId)
  })
  const route = () => props.context.ui.router.current()
  const showStrip = () =>
    snapshot().active || (snapshot().open && props.context.ui.tabs.enabled() && route().type !== "plugin")
  let restoreFocus: Renderable | undefined
  let addressInput: InputRenderable | undefined
  let browserSurface: BrowserRenderable | undefined
  let automaticRecoveryArmed = true
  let recovery: Promise<unknown> | undefined

  const currentAddressInput = () =>
    addressInput && !addressInput.isDestroyed
      ? addressInput
      : (props.context.renderer.root.findDescendantById("opencode-browser-address") as InputRenderable | undefined)
  const focusAddress = () => {
    const input = currentAddressInput()
    if (!input || input.isDestroyed) return false
    input.value = selectedPageState()?.url ?? props.controller.status().currentUrl
    input.focus()
    input.selectAll()
    return true
  }
  const focusBrowserSurface = () => {
    if (!browserSurface || browserSurface.isDestroyed) return
    browserSurface.focus()
  }
  const cancelAddress = () => {
    const input = currentAddressInput()
    if (!input?.focused) return false
    input.value = selectedPageState()?.url ?? props.controller.status().currentUrl
    input.blur()
    focusBrowserSurface()
    return true
  }
  const registerAddressInput = (input: InputRenderable) => {
    addressInput = input
    return () => {
      if (addressInput === input) addressInput = undefined
    }
  }
  const registerBrowserSurface = (surface: BrowserRenderable) => {
    browserSurface = surface
    return () => {
      if (browserSurface === surface) browserSurface = undefined
    }
  }

  const onFocusedRenderable = (current: Renderable | null) => {
    if (snapshot().active || !current || current.isDestroyed) return
    restoreFocus = current
  }
  props.context.renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, onFocusedRenderable)
  onCleanup(() => props.context.renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, onFocusedRenderable))

  onMount(() => {
    setSnapshot(props.tab.snapshot())
    setSessionSnapshot(props.session.snapshot())
    onCleanup(props.tab.subscribe(setSnapshot))
    onCleanup(props.session.subscribe(setSessionSnapshot))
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
  const runBrowserAction = <Value,>(title: string, action: () => Value | Promise<Value>): Promise<void> | undefined => {
    try {
      return Promise.resolve(action()).then(
        () => {},
        (error: unknown) => showError(title, error),
      )
    } catch (error) {
      showError(title, error)
    }
  }
  const recoverFailedSurface = (page: BrowserSessionPage, error: unknown) => {
    if (props.session.page(page.targetId) !== page) return
    if (!automaticRecoveryArmed || recovery) {
      showError("Browser failed to start", error)
      return
    }
    automaticRecoveryArmed = false
    const operation = props.controller.recoverTab(page.targetId)
    recovery = operation
    void operation
      .catch((recoveryError: unknown) => {
        showError(
          "Browser recovery failed",
          new Error(
            `${error instanceof Error ? error.message : String(error)}; ${
              recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
            }`,
          ),
        )
      })
      .finally(() => {
        if (recovery === operation) recovery = undefined
      })
  }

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
        id: "browser.location.shortcut",
        title: "Open browser location",
        description: "Navigate the shared Chromium page",
        group: "Browser",
        bind: "ctrl+l,super+l",
        run() {
          if (!focusAddress()) return promptLocation()
        },
      },
      {
        id: "browser.tab.new",
        title: "New browser tab",
        description: "Create and select a Chromium tab",
        group: "Browser",
        bind: "ctrl+t,super+t",
        run() {
          return runBrowserAction("New tab failed", () => props.controller.newTab())
        },
      },
      {
        id: "browser.tab.reset",
        title: "Reset browser page",
        description: "Replace the selected Chromium page when its presentation becomes unresponsive",
        group: "Browser",
        palette: true,
        bind: "ctrl+shift+r,super+shift+r",
        run() {
          const page = selectedPage()
          if (!page) return
          automaticRecoveryArmed = false
          return runBrowserAction("Browser reset failed", () => props.controller.recoverTab(page.targetId))
        },
      },
      {
        id: "browser.tab.close",
        title: "Close browser page",
        description: "Close the selected Chromium tab",
        group: "Browser",
        bind: "ctrl+w",
        enabled: () => !currentAddressInput()?.focused,
        run() {
          return runBrowserAction("Close tab failed", () => props.controller.closeTab())
        },
      },
      {
        id: "browser.tab.close.mac",
        title: "Close browser page",
        description: "Close the selected Chromium tab",
        group: "Browser",
        bind: "super+w",
        run() {
          return runBrowserAction("Close tab failed", () => props.controller.closeTab())
        },
      },
      {
        id: "browser.tab.next",
        title: "Next browser page",
        description: "Select the next Chromium tab",
        group: "Browser",
        bind: "ctrl+tab",
        run() {
          return runBrowserAction("Tab switch failed", () => props.controller.cycleTab(1))
        },
      },
      {
        id: "browser.tab.previous",
        title: "Previous browser page",
        description: "Select the previous Chromium tab",
        group: "Browser",
        bind: "ctrl+shift+tab",
        run() {
          return runBrowserAction("Tab switch failed", () => props.controller.cycleTab(-1))
        },
      },
      {
        id: "browser.reload",
        title: "Reload browser page",
        description: "Reload the selected Chromium tab, or stop its current navigation",
        group: "Browser",
        bind: "ctrl+r,super+r",
        run() {
          const stopping = selectedPageState()?.loading ?? false
          return runBrowserAction(stopping ? "Stop failed" : "Reload failed", () =>
            stopping ? props.controller.stop() : props.controller.reload(),
          )
        },
      },
      {
        id: "browser.back",
        title: "Back in browser history",
        description: "Navigate the selected Chromium tab backward",
        group: "Browser",
        bind: "super+[,alt+left",
        run() {
          return runBrowserAction("Back failed", () => props.controller.back())
        },
      },
      {
        id: "browser.forward",
        title: "Forward in browser history",
        description: "Navigate the selected Chromium tab forward",
        group: "Browser",
        bind: "super+],alt+right",
        run() {
          return runBrowserAction("Forward failed", () => props.controller.forward())
        },
      },
      {
        id: "browser.location.cancel",
        title: "Cancel browser location edit",
        description: "Restore the selected page URL and focus the page",
        group: "Browser",
        bind: "escape",
        enabled: () => currentAddressInput()?.focused ?? false,
        run() {
          cancelAddress()
        },
      },
      {
        id: "browser.return",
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
          flexDirection="column"
        >
          <BrowserPageTabStrip context={props.context} controller={props.controller} snapshot={sessionSnapshot} />
          <Show when={selectedPage()} keyed>
            {(page) => (
              <>
                <BrowserToolbar
                  context={props.context}
                  state={() => selectedPageState() ?? page}
                  controller={props.controller}
                  focusBrowserSurface={focusBrowserSurface}
                  registerAddressInput={registerAddressInput}
                />
                {props.renderSurface ? (
                  props.renderSurface({
                    context: props.context,
                    page,
                    tab: props.tab,
                    restoreFocus: () => restoreFocus,
                  })
                ) : (
                  <BrowserSurface
                    context={props.context}
                    page={page}
                    tab={props.tab}
                    transitions={surfaceTransitions}
                    restoreFocus={() => restoreFocus}
                    registerSurface={registerBrowserSurface}
                    shouldAutoFocus={() => !(currentAddressInput()?.focused ?? false)}
                    onStarted={() => {
                      automaticRecoveryArmed = true
                    }}
                    onStartFailure={recoverFailedSurface}
                  />
                )}
              </>
            )}
          </Show>
        </box>
      </Show>
    </>
  )
}

function BrowserToolbar(props: {
  readonly context: Context
  readonly state: () => Pick<BrowserSessionPage, "url" | "loading">
  readonly controller: BrowserTabController
  readonly focusBrowserSurface: () => void
  readonly registerAddressInput: (input: InputRenderable) => () => void
}) {
  const [address, setAddress] = createSignal(props.state().url)
  const [editing, setEditing] = createSignal(false)
  let input: InputRenderable | undefined
  let releaseInput: (() => void) | undefined
  let submissionGeneration = 0

  const showError = (title: string, error: unknown) =>
    props.context.ui.toast.show({
      variant: "error",
      title,
      message: error instanceof Error ? error.message : String(error),
    })
  const run = (title: string, operation: () => unknown | Promise<unknown>) => {
    try {
      return Promise.resolve(operation()).catch((error: unknown) => showError(title, error))
    } catch (error) {
      showError(title, error)
    }
  }
  const submit = async (value: string) => {
    const generation = ++submissionGeneration
    try {
      const status = await props.controller.open(value)
      if (generation !== submissionGeneration || input?.isDestroyed) return
      setAddress(status.currentUrl)
      input?.blur()
      props.focusBrowserSurface()
    } catch (error) {
      if (generation !== submissionGeneration || input?.isDestroyed) return
      showError("Navigation failed", error)
      input?.focus()
      input?.selectAll()
    }
  }

  createEffect(() => {
    const current = props.state().url
    if (!editing() && current !== address()) setAddress(current)
  })
  const onFocusedRenderable = (current: Renderable | null) => setEditing(current === input)
  props.context.renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, onFocusedRenderable)
  onCleanup(() => {
    submissionGeneration += 1
    releaseInput?.()
    props.context.renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, onFocusedRenderable)
  })

  return (
    <box
      height={1}
      flexGrow={0}
      flexShrink={0}
      flexDirection="row"
      backgroundColor={props.context.theme.background.default}
      onMouseDown={(event) => event.stopPropagation()}
      onMouseUp={(event) => event.stopPropagation()}
    >
      <BrowserToolbarButton
        id="opencode-browser-back"
        label="←"
        context={props.context}
        action={() => run("Back failed", () => props.controller.back())}
      />
      <BrowserToolbarButton
        id="opencode-browser-forward"
        label="→"
        context={props.context}
        action={() => run("Forward failed", () => props.controller.forward())}
      />
      <BrowserToolbarButton
        id="opencode-browser-reload"
        label={props.state().loading ? "■" : "↻"}
        context={props.context}
        action={() =>
          run(props.state().loading ? "Stop failed" : "Reload failed", () =>
            props.state().loading ? props.controller.stop() : props.controller.reload(),
          )
        }
      />
      <box
        height={1}
        minWidth={8}
        flexGrow={1}
        flexShrink={1}
        backgroundColor={props.context.theme.background.surface.offset}
      >
        <input
          id="opencode-browser-address"
          ref={(value: InputRenderable) => {
            releaseInput?.()
            input = value
            releaseInput = props.registerAddressInput(value)
          }}
          width="100%"
          value={address()}
          maxLength={4096}
          placeholder="Enter address"
          backgroundColor={props.context.theme.background.surface.offset}
          focusedBackgroundColor={props.context.theme.background.surface.offset}
          textColor={props.context.theme.text.default}
          focusedTextColor={props.context.theme.text.default}
          placeholderColor={props.context.theme.text.subdued}
          onInput={(value) => {
            submissionGeneration += 1
            setAddress(value)
          }}
          onSubmit={(value) => {
            if (typeof value === "string") void submit(value)
          }}
        />
      </box>
      <text
        width={11}
        fg={props.state().loading ? props.context.theme.text.action.primary.default : props.context.theme.text.subdued}
        selectable={false}
      >
        {props.state().loading ? " ● loading  " : "           "}
      </text>
    </box>
  )
}

function BrowserToolbarButton(props: {
  readonly id: string
  readonly label: string
  readonly context: Context
  readonly action: () => unknown
}) {
  const [hovered, setHovered] = createSignal(false)
  return (
    <box
      id={props.id}
      width={3}
      backgroundColor={
        hovered() ? props.context.theme.background.surface.offset : props.context.theme.background.default
      }
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      onMouseDown={(event) => event.stopPropagation()}
      onMouseUp={(event) => {
        event.stopPropagation()
        props.action()
      }}
    >
      <text
        width={3}
        fg={hovered() ? props.context.theme.text.default : props.context.theme.text.subdued}
        selectable={false}
      >
        {` ${props.label} `}
      </text>
    </box>
  )
}

function BrowserPageTabStrip(props: {
  readonly context: Context
  readonly controller: BrowserTabController
  readonly snapshot: () => ReturnType<BrowserSession["snapshot"]>
}) {
  const dimensions = useTerminalDimensions()
  const [hovered, setHovered] = createSignal<string>()
  const width = () =>
    Math.max(8, Math.min(28, Math.floor((dimensions().width - 4) / Math.max(1, props.snapshot().tabs.length))))
  const showError = (error: unknown) =>
    props.context.ui.toast.show({
      variant: "error",
      title: "Browser tab",
      message: error instanceof Error ? error.message : String(error),
    })

  return (
    <box
      height={1}
      flexGrow={0}
      flexShrink={0}
      flexDirection="row"
      backgroundColor={props.context.theme.background.default}
      onMouseDown={(event) => event.stopPropagation()}
      onMouseUp={(event) => event.stopPropagation()}
    >
      <For each={props.snapshot().tabs}>
        {(item) => {
          const selected = () => item.targetId === props.snapshot().selectedTargetId
          return (
            <box
              width={width()}
              minWidth={8}
              height={1}
              flexShrink={1}
              flexDirection="row"
              backgroundColor={
                selected() || hovered() === item.targetId
                  ? props.context.theme.background.surface.offset
                  : props.context.theme.background.default
              }
              onMouseOver={() => setHovered(item.targetId)}
              onMouseOut={() => setHovered(undefined)}
              onMouseDown={(event) => event.stopPropagation()}
              onMouseUp={(event) => {
                event.stopPropagation()
                try {
                  props.controller.selectTab(item.targetId)
                } catch (error) {
                  showError(error)
                }
              }}
            >
              <text
                width={2}
                fg={item.loading ? props.context.theme.text.action.primary.default : props.context.theme.text.subdued}
                selectable={false}
              >
                {item.loading ? "● " : "  "}
              </text>
              <text
                minWidth={1}
                flexGrow={1}
                fg={selected() ? props.context.theme.text.default : props.context.theme.text.subdued}
                attributes={selected() ? TextAttributes.BOLD : undefined}
                selectable={false}
                wrapMode="none"
                truncate
              >
                {browserPageLabel(item.title, item.url)}
              </text>
              <text
                width={2}
                fg={props.context.theme.text.subdued}
                selectable={false}
                onMouseDown={(event) => event.stopPropagation()}
                onMouseUp={(event) => {
                  event.stopPropagation()
                  void props.controller.closeTab(item.targetId).catch(showError)
                }}
              >
                ×
              </text>
            </box>
          )
        }}
      </For>
      <text
        width={4}
        fg={props.context.theme.text.subdued}
        selectable={false}
        onMouseDown={(event) => event.stopPropagation()}
        onMouseUp={(event) => {
          event.stopPropagation()
          void props.controller.newTab().catch(showError)
        }}
      >
        ＋
      </text>
    </box>
  )
}

function browserPageLabel(title: string, url: string): string {
  const cleanTitle = title.replace(/[\u0000-\u001f\u007f]/gu, " ").trim()
  if (cleanTitle) return cleanTitle
  try {
    const parsed = new URL(url)
    return parsed.hostname || "New tab"
  } catch {
    return "New tab"
  }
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

export function BrowserSurface(props: {
  readonly context: Context
  readonly page: BrowserSessionPage
  readonly tab: BrowserTabState
  readonly transitions: ReturnType<typeof createBrowserViewTransitions>
  readonly restoreFocus: () => Renderable | undefined
  readonly registerSurface: (surface: BrowserRenderable) => () => void
  readonly shouldAutoFocus: () => boolean
  readonly onStarted?: (page: BrowserSessionPage) => void
  readonly onStartFailure?: (page: BrowserSessionPage, error: unknown) => void
  readonly createRenderable?: (renderer: Context["renderer"], options: BrowserRenderableOptions) => BrowserRenderable
}) {
  let view: BrowserRenderable
  const options: BrowserRenderableOptions = {
    showLoadingIndicator: false,
    page: props.page,
    width: "100%",
    height: "auto",
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
    border: true,
    borderColor: props.context.theme.border.default,
    focusedBorderColor: props.context.theme.text.action.primary.focused,
    title: " browser ",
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
        // The first retry lets ChromiumPage reconcile an ambiguous Page.startScreencast timeout in place.
        await mount()
      }
      if (!disposed) props.onStarted?.(props.page)
    })().catch((error: unknown) => {
      if (disposed) return
      if (props.onStartFailure) {
        props.onStartFailure(props.page, error)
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
    releaseSurface()
    const restore = () => {
      const target = props.restoreFocus()
      if (!props.tab.snapshot().active && target && !target.isDestroyed) target.focus()
    }
    void props.transitions.unmount(view, props.page.targetId).then(restore, restore)
  })

  return view as unknown as JSX.Element
}
