import { Plugin } from "@opencode-ai/plugin/tui"
import { DEFAULT_THEME, resolveThemeDocument } from "@opencode-ai/theme/tui"
import { BaseRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { onMount } from "solid-js"
import { createBrowserSession } from "../src/browser-session.js"
import { createBrowserTabController, createBrowserTabState } from "../src/browser-tab.js"
import { createBrowserRoute } from "../src/route.js"
import { createBrowserTabSlot } from "../src/tab.js"

export const runtimeIdentity = {
  BaseRenderable,
  pluginDefine: Plugin.define,
  resolveThemeDocument,
  onMount,
  useTerminalDimensions,
}

export const createResolvedTheme = () => resolveThemeDocument(DEFAULT_THEME, "dark")

export {
  createBrowserRoute,
  createBrowserSession,
  createBrowserTabController,
  createBrowserTabSlot,
  createBrowserTabState,
}
