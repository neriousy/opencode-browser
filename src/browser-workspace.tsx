import type { Context } from "@opencode-ai/plugin/tui/context"
import { CliRenderEvents, InputRenderable, type Renderable } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import type { BrowserRenderable } from "opentui-browser"
import { Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import type { BrowserSession, BrowserSessionPage } from "./browser-session.js"
import { BrowserSurface } from "./browser-surface.js"
import { BrowserTabStrip } from "./browser-tab-strip.js"
import type { BrowserTabController, BrowserTabState } from "./browser-tab.js"
import { BrowserToolbar } from "./browser-toolbar.js"
import { browserAddressValue } from "./browser-ui.js"
import { BROWSER_MODE } from "./constants.js"
import { createBrowserPresentationReadiness, createBrowserPresentationTransitions } from "./presentation.js"

export function BrowserWorkspace(props: {
  readonly context: Context
  readonly session: BrowserSession
  readonly tab: BrowserTabState
  readonly controller: BrowserTabController
  readonly renderSurface?: (props: {
    readonly context: Context
    readonly tabId: string
    readonly page: BrowserSessionPage
    readonly tab: BrowserTabState
    readonly restoreFocus: () => Renderable | undefined
  }) => JSX.Element
}) {
  const surfaceTransitions = createBrowserPresentationTransitions()
  const surfaceReadiness = createBrowserPresentationReadiness()
  const [snapshot, setSnapshot] = createSignal(props.tab.snapshot())
  const [sessionSnapshot, setSessionSnapshot] = createSignal(props.session.snapshot())
  const selectedTab = createMemo(
    () => {
      const tabId = sessionSnapshot().selectedTabId
      const page = tabId ? props.session.page(tabId) : undefined
      return tabId && page ? { tabId, page } : undefined
    },
    undefined,
    {
      equals: (previous, next) => previous?.tabId === next?.tabId && previous?.page === next?.page,
    },
  )
  const selectedPage = () => selectedTab()?.page
  const selectedPageState = createMemo(() => {
    const tabId = sessionSnapshot().selectedTabId
    return sessionSnapshot().tabs.find((item) => item.tabId === tabId)
  })
  const route = () => props.context.ui.router.current()
  const showStrip = () =>
    snapshot().active || (snapshot().open && props.context.ui.tabs.enabled() && route().type !== "plugin")
  let restoreFocus: Renderable | undefined
  let addressInput: InputRenderable | undefined
  let browserSurface: BrowserRenderable | undefined
  let automaticRecoveryArmed = true
  let recovery: Promise<unknown> | undefined
  let activeForegroundNavigation: AbortController | undefined
  const cancelForegroundNavigation = (message: string) => {
    activeForegroundNavigation?.abort(new Error(message))
  }

  const currentAddressInput = () =>
    addressInput && !addressInput.isDestroyed
      ? addressInput
      : (props.context.renderer.root.findDescendantById("opencode-browser-address") as InputRenderable | undefined)
  const focusAddress = () => {
    const input = currentAddressInput()
    if (!input || input.isDestroyed) return false
    input.value = browserAddressValue(selectedPageState()?.url ?? props.controller.status().currentUrl)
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
    input.value = browserAddressValue(selectedPageState()?.url ?? props.controller.status().currentUrl)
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
    onCleanup(
      props.tab.subscribe((next) => {
        const wasActive = snapshot().active
        setSnapshot(next)
        if (wasActive && !next.active) {
          cancelForegroundNavigation("Browser navigation was cancelled because the Browser workspace was hidden")
        }
      }),
    )
    onCleanup(props.session.subscribe(setSessionSnapshot))
  })
  onCleanup(() => {
    cancelForegroundNavigation("Browser workspace closed")
    surfaceReadiness.close()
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
  let observedRoute: string | undefined
  createEffect(() => {
    const current = route()
    const identity =
      current.type === "home"
        ? "home"
        : current.type === "session"
          ? `session:${current.sessionID}`
          : `plugin:${current.id}:${current.name}:${JSON.stringify(current.data ?? {})}`
    if (observedRoute !== undefined && observedRoute !== identity) {
      cancelForegroundNavigation("Browser navigation was cancelled because the OpenCode route changed")
    }
    observedRoute = identity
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
  const recoverFailedSurface = (tabId: string, page: BrowserSessionPage, error: unknown) => {
    surfaceReadiness.failed(page, error)
    if (props.session.page(tabId) !== page) return
    if (!automaticRecoveryArmed || recovery) {
      showError("Browser failed to start", error)
      return
    }
    automaticRecoveryArmed = false
    const operation = props.controller.recoverTab(tabId)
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

  const show = async () => {
    props.context.ui.dialog.clear()
    try {
      await props.controller.show()
    } catch (error) {
      showError("Open browser failed", error)
    }
  }
  const waitForSurface = (page: BrowserSessionPage, signal: AbortSignal) =>
    props.renderSurface ? Promise.resolve() : surfaceReadiness.wait(page, signal)
  const runForegroundNavigation = (
    operation: (signal: AbortSignal) => ReturnType<BrowserTabController["open"]>,
  ): ReturnType<BrowserTabController["open"]> => {
    cancelForegroundNavigation("Browser navigation was superseded by a newer request")
    const request = new AbortController()
    activeForegroundNavigation = request
    return operation(request.signal)
      .catch((error: unknown) => {
        if (request.signal.aborted) return props.controller.status()
        throw error
      })
      .finally(() => {
        if (activeForegroundNavigation === request) activeForegroundNavigation = undefined
      })
  }
  const navigate = (value: string) =>
    runForegroundNavigation((signal) =>
      props.controller.open(value, {
        signal,
        beforeNavigate: async (page) => {
          props.tab.show()
          await waitForSurface(page, signal)
        },
      }),
    )
  const open = async (value: string) => {
    props.context.ui.dialog.clear()
    await navigate(value).catch((error: unknown) => showError("Navigation failed", error))
  }
  const newTab = async (value?: string) => {
    props.context.ui.dialog.clear()
    try {
      if (value) {
        await runForegroundNavigation((signal) =>
          props.controller.newTab(value, {
            signal,
            beforeNavigate: async (page) => {
              props.tab.show()
              await waitForSurface(page, signal)
            },
          }),
        )
      } else {
        cancelForegroundNavigation("Browser navigation was superseded by a new tab")
        await props.controller.newTab()
        props.tab.show()
      }
    } catch (error) {
      showError("New tab failed", error)
    }
  }
  const selectTab = async (tabId: string) => {
    if (props.session.snapshot().selectedTabId === tabId) {
      props.tab.show()
      return props.controller.status()
    }
    cancelForegroundNavigation("Browser navigation was cancelled because another tab was selected")
    const next = await props.controller.selectTab(tabId)
    props.tab.show()
    return next
  }
  const cycleTab = (direction: 1 | -1) => {
    const current = props.session.snapshot()
    if (current.tabs.length === 0) return Promise.reject(new Error("No browser tab is available"))
    const index = current.selectedTabId ? current.tabs.findIndex((item) => item.tabId === current.selectedTabId) : -1
    const nextIndex = index < 0 ? 0 : (index + direction + current.tabs.length) % current.tabs.length
    const next = current.tabs[nextIndex]
    if (!next) return Promise.reject(new Error("No browser tab is available"))
    return selectTab(next.tabId)
  }
  const closeTab = async (requestedTabId?: string) => {
    const tabId = requestedTabId ?? props.session.snapshot().selectedTabId
    if (!tabId) throw new Error("No browser tab is selected")
    cancelForegroundNavigation("Browser navigation was cancelled because its tab was closed")
    try {
      return await props.controller.closeTab(tabId)
    } catch (error) {
      if (!props.session.page(tabId)) return props.controller.status()
      throw error
    }
  }
  const closeSelectedTab = () => closeTab()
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
        description: "Show the shared browser page in the OpenCode tab strip",
        group: "Browser",
        palette: true,
        slash: { name: "browser", arguments: true },
        run(input) {
          const value = input?.trim()
          if (value) return open(value)
          return show()
        },
      },
      {
        id: "browser.tab.new.global",
        title: "New browser tab",
        description: "Create and show a new browser tab",
        group: "Browser",
        palette: true,
        slash: { name: "browser-new", arguments: true },
        run(input) {
          const value = input?.trim()
          return newTab(value || undefined)
        },
      },
      {
        id: "browser.location",
        title: "Open browser location",
        description: "Navigate the shared browser page",
        group: "Browser",
        palette: true,
        bind: false,
        run: promptLocation,
      },
      {
        id: "browser.hide",
        title: "Return to OpenCode",
        description: "Select the OpenCode tab without closing the browser runtime",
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
        title: "Remove browser tabs from strip",
        description: "Remove every browser page from the tab strip while keeping Electron ready to reopen",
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
        description: "Navigate the shared browser page",
        group: "Browser",
        bind: "ctrl+l,super+l",
        run() {
          if (!focusAddress()) return promptLocation()
        },
      },
      {
        id: "browser.tab.new",
        title: "New browser tab",
        description: "Create and select a browser tab",
        group: "Browser",
        bind: "ctrl+t,super+t",
        run() {
          return newTab()
        },
      },
      {
        id: "browser.tab.reset",
        title: "Reset browser page",
        description: "Replace the selected browser page when its presentation becomes unresponsive",
        group: "Browser",
        palette: true,
        bind: "ctrl+shift+r,super+shift+r",
        run() {
          const tabId = sessionSnapshot().selectedTabId
          const page = selectedPage()
          if (!tabId || !page) return
          automaticRecoveryArmed = false
          return runBrowserAction("Browser reset failed", () => props.controller.recoverTab(tabId))
        },
      },
      {
        id: "browser.tab.close",
        title: "Close browser page",
        description: "Close the selected browser tab",
        group: "Browser",
        bind: "ctrl+w",
        enabled: () => !currentAddressInput()?.focused,
        run() {
          return runBrowserAction("Close tab failed", closeSelectedTab)
        },
      },
      {
        id: "browser.tab.close.mac",
        title: "Close browser page",
        description: "Close the selected browser tab",
        group: "Browser",
        bind: "super+w",
        run() {
          return runBrowserAction("Close tab failed", closeSelectedTab)
        },
      },
      {
        id: "browser.tab.next",
        title: "Next browser page",
        description: "Select the next browser tab",
        group: "Browser",
        bind: "ctrl+tab",
        run() {
          return runBrowserAction("Tab switch failed", () => cycleTab(1))
        },
      },
      {
        id: "browser.tab.previous",
        title: "Previous browser page",
        description: "Select the previous browser tab",
        group: "Browser",
        bind: "ctrl+shift+tab",
        run() {
          return runBrowserAction("Tab switch failed", () => cycleTab(-1))
        },
      },
      {
        id: "browser.reload",
        title: "Reload browser page",
        description: "Reload the selected browser tab, or stop its current navigation",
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
        description: "Navigate the selected browser tab backward",
        group: "Browser",
        bind: "super+[,alt+left",
        run() {
          return runBrowserAction("Back failed", () => props.controller.back())
        },
      },
      {
        id: "browser.forward",
        title: "Forward in browser history",
        description: "Navigate the selected browser tab forward",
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
        <BrowserTabStrip
          context={props.context}
          tab={props.tab}
          newTab={newTab}
          selectTab={selectTab}
          closeTab={closeTab}
          snapshot={snapshot}
          sessionSnapshot={sessionSnapshot}
        />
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
          <Show when={selectedTab()} keyed>
            {(selected) => (
              <>
                <BrowserToolbar
                  context={props.context}
                  state={() => selectedPageState() ?? selected.page}
                  controller={props.controller}
                  navigate={navigate}
                  focusBrowserSurface={focusBrowserSurface}
                  registerAddressInput={registerAddressInput}
                />
                {props.renderSurface ? (
                  props.renderSurface({
                    context: props.context,
                    tabId: selected.tabId,
                    page: selected.page,
                    tab: props.tab,
                    restoreFocus: () => restoreFocus,
                  })
                ) : (
                  <BrowserSurface
                    context={props.context}
                    tabId={selected.tabId}
                    page={selected.page}
                    tab={props.tab}
                    transitions={surfaceTransitions}
                    restoreFocus={() => restoreFocus}
                    registerSurface={registerBrowserSurface}
                    shouldAutoFocus={() => !(currentAddressInput()?.focused ?? false)}
                    onStarted={() => {
                      automaticRecoveryArmed = true
                      surfaceReadiness.started(selected.page)
                    }}
                    onStartFailure={recoverFailedSurface}
                    onStopped={(page) => surfaceReadiness.unmounted(page)}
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
