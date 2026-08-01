import { Plugin } from "@opencode-ai/plugin/tui"
import { initializeBrowserPlugin } from "./plugin.js"

export default Plugin.define({
  id: "opencode-browser",
  async setup(context) {
    const runtime = await initializeBrowserPlugin(context)
    return runtime.dispose
  },
})
