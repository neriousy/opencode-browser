import type { Context, Slot } from "@opencode-ai/plugin/tui/context"
import type { Renderable } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import type { BrowserSession, BrowserSessionPage } from "./browser-session.js"
import type { BrowserTabController, BrowserTabState } from "./browser-tab.js"
import { BrowserWorkspace } from "./browser-workspace.js"

export { BrowserSurface } from "./browser-surface.js"
export { BrowserWorkspace } from "./browser-workspace.js"

export function createBrowserTabSlot(
  context: Context,
  session: BrowserSession,
  tab: BrowserTabState,
  controller: BrowserTabController,
  options: {
    readonly renderSurface?: (props: {
      readonly context: Context
      readonly tabId: string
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
