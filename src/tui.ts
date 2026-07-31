import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { initializeBrowserPlugin } from "./plugin.js"

const tui: TuiPlugin = async (api, options) => {
  await initializeBrowserPlugin(api, options)
}

const plugin: TuiPluginModule = {
  id: "opencode-browser",
  tui,
}

export default plugin
