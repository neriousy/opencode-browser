/** @jsxImportSource @opentui/solid */

import { expect, test } from "bun:test"
import type { Context } from "@opencode-ai/plugin/tui/context"
import { RGBA } from "@opentui/core"
import { createTestRenderer, setRendererCapabilities } from "@opentui/core/testing"
import { render } from "@opentui/solid"
import type { BrowserPage } from "opentui-browser"
import { createSignal } from "solid-js"
import { createBrowserTabController, createBrowserTabState } from "../src/browser-tab.js"
import { createBrowserTabSlot } from "../src/tab.js"

function fakePage(): BrowserPage & { readonly targetId: string; readonly url: string } {
  return {
    targetId: "target-1",
    url: "https://example.com",
    async startScreencast() {},
    async stopScreencast() {},
    async setViewport() {},
    async goto() {
      return {}
    },
    async reload() {},
    async goBack() {
      return false
    },
    async goForward() {
      return false
    },
    async stop() {},
    async dispatchKeyEvent() {},
    async insertText() {},
    async dispatchMouseEvent() {},
    async close() {},
  }
}

test("v2 app slot renders a persistent Browser tab over the session strip without changing routes", async () => {
  const setup = await createTestRenderer({ width: 60, height: 16, screenMode: "alternate-screen" })
  setRendererCapabilities(setup.renderer, { kitty_graphics: true, rgb: true, unicode: "unicode" })
  const tab = createBrowserTabState()
  const page = fakePage()
  const controller = createBrowserTabController(tab, page, page.url)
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
    const slot = createBrowserTabSlot(context, page, tab, controller, {
      renderSurface: () =>
        (() => {
          surfaceRenders += 1
          return (
            <box width="100%" height="100%">
              <text>OpenCode Browser</text>
            </box>
          )
        })(),
    })
    await render(() => slot({}), setup.renderer)
    await setup.flush()
    expect(setup.captureCharFrame()).not.toContain("Browser")
    expect(surfaceRenders).toBe(0)
    expect(layers).toHaveLength(2)

    tab.show()
    await setup.flush()
    const active = setup.captureCharFrame()
    expect(active).toContain("Agent session")
    expect(active).toContain("Browser")
    expect(active).toContain("OpenCode Browser")
    expect(surfaceRenders).toBe(1)
    expect(pushes).toBe(1)
    expect(routeReads).toBeGreaterThan(0)

    tab.hide()
    await setup.flush()
    expect(setup.captureCharFrame()).toContain("Browser")
    expect(pops).toBe(1)

    tab.show()
    await setup.flush()
    setCurrentRoute({ type: "home" })
    await setup.flush()
    expect(tab.snapshot().active).toBe(false)
    expect(pops).toBe(2)

    setCurrentRoute({ type: "session", sessionID: "session-1" })
    setTabsEnabled(false)
    tab.show()
    await setup.flush()
    const tabsDisabled = setup.captureCharFrame()
    expect(tabsDisabled).toContain("OpenCode")
    expect(tabsDisabled).toContain("Browser")
    expect(tabsDisabled).not.toContain("Agent session")

    tab.hide()
    await setup.flush()
    expect(setup.captureCharFrame()).not.toContain("Browser")
    expect(pops).toBe(3)

    tab.close()
    await setup.flush()
    expect(setup.captureCharFrame()).not.toContain("Browser")
  } finally {
    setup.renderer.destroy()
  }
})
