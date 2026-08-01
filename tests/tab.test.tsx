/** @jsxImportSource @opentui/solid */

import { expect, test } from "bun:test"
import type { Context } from "@opencode-ai/plugin/tui/context"
import { BoxRenderable, InputRenderable, RGBA } from "@opentui/core"
import { createTestRenderer, setRendererCapabilities } from "@opentui/core/testing"
import { render } from "@opentui/solid"
import type { BrowserRenderable, BrowserRenderableOptions } from "opentui-browser"
import { Show, createSignal } from "solid-js"
import type { BrowserSession, BrowserSessionPage } from "../src/browser-session.js"
import { createBrowserTabController, createBrowserTabState } from "../src/browser-tab.js"
import { createBrowserPresentationTransitions } from "../src/presentation.js"
import { BrowserSurface, createBrowserTabSlot } from "../src/tab.js"

function fakePage(events: string[] = []): BrowserSessionPage {
  return {
    targetId: "target-1",
    title: "Example",
    url: "https://example.com",
    loading: false,
    closed: false,
    presentation: {
      async start() {},
      async stop() {},
    },
    onStateChange(listener) {
      listener({
        targetId: "target-1",
        title: "Example",
        url: "https://example.com",
        loading: false,
      })
      return () => {}
    },
    async setViewport() {},
    async goto(url) {
      events.push(`goto:${url}`)
    },
    async reload() {
      events.push("reload")
    },
    async goBack() {
      events.push("back")
      return false
    },
    async goForward() {
      events.push("forward")
      return false
    },
    async stop() {
      events.push("stop")
    },
    async dispatchKeyEvent() {},
    async insertText() {},
    async dispatchMouseEvent() {},
    async close() {},
  }
}

function fakeSession(
  page: BrowserSessionPage,
  events: string[] = [],
): BrowserSession & {
  updatePage(update: Partial<Pick<BrowserSessionPage, "title" | "url" | "loading">>): void
  addPage(nextPage: BrowserSessionPage): void
  replacePage(tabId: string, nextPage: BrowserSessionPage): void
} {
  const listeners = new Set<(snapshot: ReturnType<BrowserSession["snapshot"]>) => void>()
  const pages: BrowserSessionPage[] = [page]
  const tabIds = new Map<BrowserSessionPage, string>([[page, "tab-1"]])
  let selectedTabId = "tab-1"
  const snapshot = () => ({
    tabs: pages.map((item) => ({
      tabId: tabIds.get(item)!,
      targetId: item.targetId,
      title: item.title,
      url: item.url,
      loading: item.loading,
    })),
    selectedTabId,
  })
  const notify = () => {
    const next = snapshot()
    for (const listener of listeners) listener(next)
  }
  return {
    snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    selectedPage: () => pages.find((item) => tabIds.get(item) === selectedTabId),
    page: (tabId) => pages.find((item) => tabIds.get(item) === tabId),
    select: (tabId) => {
      events.push(`select:${tabId}`)
      if (![...tabIds.values()].includes(tabId)) return false
      selectedTabId = tabId
      notify()
      return true
    },
    cycle: (direction) => {
      events.push(`cycle:${direction}`)
      return page
    },
    newTab: async (url) => {
      events.push(`new-tab:${url ?? "default"}`)
      return { tabId: selectedTabId, page }
    },
    replaceTab: async (tabId, url) => {
      events.push(`replace-tab:${tabId}:${url ?? "current"}`)
      return { tabId, page }
    },
    closeTab: async (tabId) => {
      events.push(`close-tab:${tabId ?? "selected"}`)
      return true
    },
    async settle() {},
    dispose() {},
    updatePage(update) {
      Object.assign(page, update)
      notify()
    },
    addPage(nextPage) {
      pages.push(nextPage)
      tabIds.set(nextPage, `tab-${tabIds.size + 1}`)
      notify()
    },
    replacePage(tabId, nextPage) {
      const index = pages.findIndex((item) => tabIds.get(item) === tabId)
      if (index < 0) throw new Error(`Missing fake browser tab: ${tabId}`)
      const previous = pages[index]!
      pages[index] = nextPage
      tabIds.delete(previous)
      tabIds.set(nextPage, tabId)
      notify()
    },
  }
}

test("v2 app slot integrates live Electron pages into the OpenCode tab strip", async () => {
  const setup = await createTestRenderer({ width: 60, height: 16, screenMode: "alternate-screen" })
  setRendererCapabilities(setup.renderer, { kitty_graphics: true, rgb: true, unicode: "unicode" })
  const tab = createBrowserTabState()
  const browserEvents: string[] = []
  const page = fakePage(browserEvents)
  const session = fakeSession(page, browserEvents)
  const controller = createBrowserTabController(tab, session, page.url)
  const layers: Array<() => unknown> = []
  let pushes = 0
  let pops = 0
  let routeReads = 0
  let surfaceRenders = 0
  const [tabsEnabled, setTabsEnabled] = createSignal(true)
  const [currentRoute, setCurrentRoute] = createSignal<
    { readonly type: "home" } | { readonly type: "session"; readonly sessionID: string }
  >({ type: "session", sessionID: "session-1" })
  const color = RGBA.fromValues(220, 220, 220, 255)
  const background = RGBA.fromValues(20, 20, 20, 255)
  const context = {
    renderer: setup.renderer,
    theme: {
      border: { default: color },
      text: {
        default: color,
        subdued: RGBA.fromValues(130, 130, 130, 255),
        action: { primary: { default: color, focused: color } },
        feedback: {
          warning: { default: color },
          error: { default: color },
        },
      },
      background: {
        default: background,
        surface: { offset: RGBA.fromValues(45, 45, 45, 255) },
      },
    },
    keymap: {
      layer(layer: () => unknown) {
        layers.push(layer)
      },
      mode: {
        push(mode: string) {
          expect(mode).toBe("opencode-browser")
          pushes += 1
          return () => {
            pops += 1
          }
        },
      },
    },
    ui: {
      dialog: {
        clear() {},
        async prompt() {
          return undefined
        },
      },
      toast: { show() {} },
      router: {
        current() {
          routeReads += 1
          return currentRoute()
        },
      },
      tabs: {
        enabled: tabsEnabled,
        list: () => [
          {
            sessionID: "session-1",
            title: "Agent session",
            active: true,
            busy: false,
            attention: false,
          },
        ],
        focus: () => true,
      },
    },
  } as unknown as Context

  try {
    const slot = createBrowserTabSlot(context, session, tab, controller, {
      renderSurface: () =>
        (() => {
          surfaceRenders += 1
          return (
            <box width="100%" height="100%">
              <text>Embedded page</text>
            </box>
          )
        })(),
    })
    await render(() => slot({}), setup.renderer)
    await setup.flush()
    expect(setup.captureCharFrame()).not.toContain("Example")
    expect(surfaceRenders).toBe(0)
    expect(layers).toHaveLength(2)

    tab.show()
    await setup.flush()
    const active = setup.captureCharFrame()
    expect(active).toContain("Agent session")
    expect(active).toContain("Embedded page")
    expect(active.split("\n")[0]).toContain("Example")
    expect(active.split("\n")[0]).not.toContain("Browser")
    expect(active.split("\n")[1]).not.toContain("Example")
    const address = setup.renderer.root.findDescendantById("opencode-browser-address")
    expect(address).toBeInstanceOf(InputRenderable)
    expect((address as InputRenderable).value).toBe("https://example.com")
    ;(address as InputRenderable).focus()
    ;(address as InputRenderable).selectAll()
    ;(address as InputRenderable).insertText("example.org")
    expect((address as InputRenderable).submit()).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(browserEvents).toContain("goto:https://example.org/")
    expect(address?.isDestroyed).toBe(false)
    expect(setup.renderer.root.findDescendantById("opencode-browser-address")).toBe(address)
    const addressWidth = address?.width
    session.updatePage({ loading: true })
    await setup.flush()
    expect(address?.width).toBe(addressWidth)
    expect(setup.captureCharFrame()).toContain("loading")
    session.updatePage({ loading: false })
    await setup.flush()
    expect(address?.width).toBe(addressWidth)
    session.updatePage({ title: "OpenCode Docs" })
    await setup.flush()
    expect(setup.captureCharFrame().split("\n")[0]).toContain("OpenCode Docs")
    expect(setup.captureCharFrame().split("\n")[0]).not.toContain("Example")

    const browserLayerFactory = layers[1]
    if (!browserLayerFactory) throw new Error("Missing active browser keymap layer")
    const browserLayer = browserLayerFactory() as {
      readonly commands: ReadonlyArray<{
        readonly id?: string
        readonly bind?: string
        readonly enabled?: () => boolean
        readonly run: () => unknown
      }>
    }
    const runBinding = async (binding: string) => {
      const command = browserLayer.commands.find((item) => item.bind?.split(",").includes(binding))
      expect(command).toBeDefined()
      if (!command) throw new Error(`Missing browser binding: ${binding}`)
      if (command.enabled && !command.enabled()) throw new Error(`Disabled browser binding: ${binding}`)
      await command.run()
    }
    session.updatePage({ url: "https://external.example/one" })
    await setup.flush()
    expect((address as InputRenderable).value).toBe("https://external.example/one")
    await runBinding("ctrl+l")
    if (!(address as InputRenderable).focused) throw new Error("Ctrl-L did not focus the browser address")
    const ctrlW = browserLayer.commands.find((item) => item.bind === "ctrl+w")
    expect(ctrlW?.enabled?.()).toBe(false)
    ;(address as InputRenderable).selectAll()
    ;(address as InputRenderable).insertText("unfinished.example")
    session.updatePage({ url: "https://external.example/two" })
    await setup.flush()
    expect((address as InputRenderable).value).toBe("unfinished.example")
    await runBinding("escape")
    expect((address as InputRenderable).value).toBe("https://external.example/two")
    expect((address as InputRenderable).focused).toBe(false)
    expect(browserLayer.commands.some((item) => item.bind?.includes("super+l"))).toBe(true)
    expect(browserLayer.commands.some((item) => item.bind?.includes("super+t"))).toBe(true)
    expect(browserLayer.commands.some((item) => item.bind === "super+w")).toBe(true)
    await runBinding("ctrl+t")
    await runBinding("ctrl+w")
    await runBinding("ctrl+tab")
    await runBinding("ctrl+shift+tab")
    await runBinding("ctrl+r")
    expect(browserEvents).toContain("new-tab:https://example.com")
    expect(browserEvents).toContain("close-tab:selected")
    expect(browserEvents).toContain("cycle:1")
    expect(browserEvents).toContain("cycle:-1")
    expect(browserEvents).toContain("reload")
    expect(surfaceRenders).toBe(2)
    expect(pushes).toBe(2)
    expect(routeReads).toBeGreaterThan(0)

    const secondPage = fakePage(browserEvents)
    Object.assign(secondPage, {
      targetId: "target-2",
      title: "MDN Docs",
      url: "https://developer.mozilla.org",
    })
    session.addPage(secondPage)
    await setup.flush()
    const integratedTabs = setup.captureCharFrame().split("\n")[0]
    expect(integratedTabs).toContain("OpenCode Docs")
    expect(integratedTabs).toContain("MDN Docs")
    expect(integratedTabs).toContain("＋")
    expect(setup.captureCharFrame().split("\n")[1]).not.toContain("MDN Docs")

    const secondBrowserTab = setup.renderer.root.findDescendantById("opencode-browser-tab-tab-2")
    expect(secondBrowserTab).toBeDefined()
    if (!secondBrowserTab) throw new Error("Missing integrated browser tab")
    await setup.mockMouse.click(secondBrowserTab.x + 1, secondBrowserTab.y)
    await setup.flush()
    expect(browserEvents).toContain("select:tab-2")
    expect(
      (setup.renderer.root.findDescendantById("opencode-browser-address") as InputRenderable | undefined)?.value,
    ).toBe("https://developer.mozilla.org")

    const replacementPage = fakePage(browserEvents)
    Object.assign(replacementPage, {
      targetId: "target-3",
      title: "MDN Docs recovered",
      url: "https://developer.mozilla.org/en-US",
    })
    session.replacePage("tab-2", replacementPage)
    await setup.flush()
    expect(controller.status()).toMatchObject({ tabId: "tab-2", targetId: "target-3" })
    expect(setup.renderer.root.findDescendantById("opencode-browser-tab-tab-2")).toBeDefined()
    expect(setup.renderer.root.findDescendantById("opencode-browser-tab-target-3")).toBeUndefined()
    expect(
      (setup.renderer.root.findDescendantById("opencode-browser-address") as InputRenderable | undefined)?.value,
    ).toBe("https://developer.mozilla.org/en-US")

    const closeSecondBrowserTab = setup.renderer.root.findDescendantById("opencode-browser-tab-close-tab-2")
    expect(closeSecondBrowserTab).toBeDefined()
    if (!closeSecondBrowserTab) throw new Error("Missing integrated browser tab close button")
    await setup.mockMouse.click(closeSecondBrowserTab.x, closeSecondBrowserTab.y)
    expect(browserEvents).toContain("close-tab:tab-2")

    const newBrowserTab = setup.renderer.root.findDescendantById("opencode-browser-tab-new")
    expect(newBrowserTab).toBeDefined()
    if (!newBrowserTab) throw new Error("Missing integrated browser new-tab button")
    const newTabEventsBefore = browserEvents.filter((event) => event.startsWith("new-tab:")).length
    await setup.mockMouse.click(newBrowserTab.x, newBrowserTab.y)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(browserEvents.filter((event) => event.startsWith("new-tab:"))).toHaveLength(newTabEventsBefore + 1)

    tab.hide()
    await setup.flush()
    expect(setup.captureCharFrame().split("\n")[0]).toContain("OpenCode Docs")
    expect(pops).toBe(2)

    tab.show()
    await setup.flush()
    setCurrentRoute({ type: "home" })
    await setup.flush()
    expect(tab.snapshot().active).toBe(false)
    expect(pops).toBe(3)

    setCurrentRoute({ type: "session", sessionID: "session-1" })
    setTabsEnabled(false)
    tab.show()
    await setup.flush()
    const tabsDisabled = setup.captureCharFrame()
    expect(tabsDisabled).toContain("OpenCode")
    expect(tabsDisabled.split("\n")[0]).toContain("OpenCode Docs")
    expect(tabsDisabled).not.toContain("Agent session")

    tab.hide()
    await setup.flush()
    expect(setup.captureCharFrame()).not.toContain("OpenCode Docs")
    expect(pops).toBe(4)

    tab.close()
    await setup.flush()
    expect(setup.captureCharFrame()).not.toContain("OpenCode Docs")
  } finally {
    setup.renderer.destroy()
  }
})

test("the delayed browser surface preserves address focus without writing tab loading state", async () => {
  const setup = await createTestRenderer({ width: 60, height: 16, screenMode: "alternate-screen" })
  setRendererCapabilities(setup.renderer, { kitty_graphics: true, rgb: true, unicode: "unicode" })
  const page = fakePage()
  let markStartEntered = () => {}
  const startEntered = new Promise<void>((resolve) => {
    markStartEntered = resolve
  })
  let releaseStart = () => {}
  const state = createBrowserTabState()
  state.show()
  const loadingWrites: boolean[] = []
  const tab = {
    ...state,
    setLoading(loading: boolean) {
      loadingWrites.push(loading)
      return state.setLoading(loading)
    },
  }
  const color = RGBA.fromValues(220, 220, 220, 255)
  const context = {
    renderer: setup.renderer,
    theme: {
      border: { default: color },
      text: {
        default: color,
        subdued: RGBA.fromValues(130, 130, 130, 255),
        action: { primary: { default: color, focused: color } },
      },
      background: {
        default: RGBA.fromValues(20, 20, 20, 255),
        surface: { offset: RGBA.fromValues(45, 45, 45, 255) },
      },
    },
    ui: { toast: { show() {} } },
  } as unknown as Context
  let addressInput: InputRenderable | undefined
  let renderableOptions: BrowserRenderableOptions | undefined
  const [visible, setVisible] = createSignal(true)

  try {
    await render(
      () => (
        <Show when={visible()}>
          <box width="100%" height="100%" flexDirection="column">
            <input id="delayed-address" ref={(value: InputRenderable) => (addressInput = value)} value="example.com" />
            <BrowserSurface
              context={context}
              tabId="tab-1"
              page={page}
              tab={tab}
              transitions={createBrowserPresentationTransitions()}
              restoreFocus={() => undefined}
              registerSurface={() => () => {}}
              shouldAutoFocus={() => !(addressInput?.focused ?? false)}
              createRenderable={(renderer, options) => {
                renderableOptions = options
                const surface = new BoxRenderable(
                  renderer,
                  options as unknown as ConstructorParameters<typeof BoxRenderable>[1],
                )
                return Object.assign(surface, {
                  async start() {
                    options.onNavigationStateChange?.({ url: page.url, loading: true })
                    markStartEntered()
                    await new Promise<void>((resolve) => {
                      releaseStart = resolve
                    })
                  },
                  async close() {},
                  handleKeyPress() {},
                  handlePaste() {},
                }) as unknown as BrowserRenderable
              }}
            />
          </box>
        </Show>
      ),
      setup.renderer,
    )
    await setup.flush()
    await startEntered
    addressInput?.focus()
    releaseStart()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await setup.flush()

    expect(addressInput?.focused).toBe(true)
    expect(loadingWrites).toEqual([])
    expect(renderableOptions?.title).toBeUndefined()
    expect(renderableOptions?.border).toEqual(["left", "right", "bottom"])
    expect(renderableOptions?.onKeyDown).toBeUndefined()
    expect(renderableOptions?.onPaste).toBeUndefined()
  } finally {
    setVisible(false)
    await setup.flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
    setup.renderer.destroy()
  }
})

test("a browser surface reports a startup failure for target replacement", async () => {
  const setup = await createTestRenderer({ width: 60, height: 16, screenMode: "alternate-screen" })
  setRendererCapabilities(setup.renderer, { kitty_graphics: true, rgb: true, unicode: "unicode" })
  const page = fakePage()
  const tab = createBrowserTabState()
  tab.show()
  const failures: Array<{ page: BrowserSessionPage; error: unknown }> = []
  let starts = 0
  const color = RGBA.fromValues(220, 220, 220, 255)
  const context = {
    renderer: setup.renderer,
    theme: {
      border: { default: color },
      text: {
        default: color,
        subdued: color,
        action: { primary: { default: color, focused: color } },
      },
      background: { default: color, surface: { offset: color } },
    },
    ui: { toast: { show() {} } },
  } as unknown as Context

  try {
    await render(
      () => (
        <BrowserSurface
          context={context}
          tabId="tab-1"
          page={page}
          tab={tab}
          transitions={createBrowserPresentationTransitions()}
          restoreFocus={() => undefined}
          registerSurface={() => () => {}}
          shouldAutoFocus={() => true}
          onStartFailure={(_tabId, failedPage, error) =>
            failures.push({ page: failedPage as BrowserSessionPage, error })
          }
          createRenderable={(renderer, options) => {
            const surface = new BoxRenderable(
              renderer,
              options as unknown as ConstructorParameters<typeof BoxRenderable>[1],
            )
            return Object.assign(surface, {
              async start() {
                starts += 1
                throw new Error("Electron Presentation start timed out after 10000ms")
              },
              async close() {},
              handleKeyPress() {},
              handlePaste() {},
            }) as unknown as BrowserRenderable
          }}
        />
      ),
      setup.renderer,
    )
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(failures).toHaveLength(1)
    expect(starts).toBe(2)
    expect(failures[0]?.page).toBe(page)
    expect(failures[0]?.error).toEqual(new Error("Electron Presentation start timed out after 10000ms"))
  } finally {
    setup.renderer.destroy()
  }
})

test("a browser surface retries its Presentation before replacing the Shared Browser Page", async () => {
  const setup = await createTestRenderer({ width: 60, height: 16, screenMode: "alternate-screen" })
  setRendererCapabilities(setup.renderer, { kitty_graphics: true, rgb: true, unicode: "unicode" })
  const page = fakePage()
  const tab = createBrowserTabState()
  tab.show()
  const failures: unknown[] = []
  let starts = 0
  let started = 0
  const color = RGBA.fromValues(220, 220, 220, 255)
  const context = {
    renderer: setup.renderer,
    theme: {
      border: { default: color },
      text: {
        default: color,
        subdued: color,
        action: { primary: { default: color, focused: color } },
      },
      background: { default: color, surface: { offset: color } },
    },
    ui: { toast: { show() {} } },
  } as unknown as Context

  try {
    await render(
      () => (
        <BrowserSurface
          context={context}
          tabId="tab-1"
          page={page}
          tab={tab}
          transitions={createBrowserPresentationTransitions()}
          restoreFocus={() => undefined}
          registerSurface={() => () => {}}
          shouldAutoFocus={() => true}
          onStarted={() => {
            started += 1
          }}
          onStartFailure={(_tabId, _failedPage, error) => failures.push(error)}
          createRenderable={(renderer, options) => {
            const surface = new BoxRenderable(
              renderer,
              options as unknown as ConstructorParameters<typeof BoxRenderable>[1],
            )
            return Object.assign(surface, {
              async start() {
                starts += 1
                if (starts === 1) throw new Error("ambiguous Presentation start")
              },
              async close() {},
              handleKeyPress() {},
              handlePaste() {},
            }) as unknown as BrowserRenderable
          }}
        />
      ),
      setup.renderer,
    )
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(starts).toBe(2)
    expect(started).toBe(1)
    expect(failures).toEqual([])
  } finally {
    setup.renderer.destroy()
  }
})
