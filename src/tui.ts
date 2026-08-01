import type { Plugin } from "@opencode-ai/plugin/tui"
import { initializeBrowserPlugin } from "./plugin.js"

const plugin = {
  id: "opencode-browser",
  async setup(context) {
    const runtime = await initializeBrowserPlugin(context)
    return runtime.dispose
  },
} satisfies Plugin.Definition

export default plugin
