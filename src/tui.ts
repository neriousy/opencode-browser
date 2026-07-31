import type { Plugin } from "@opencode-ai/plugin/tui"
import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/v1/tui"
import { initializeBrowserPlugin } from "./plugin.js"
import { initializeBrowserPluginV2 } from "./plugin-v2.js"

const tui: TuiPlugin = async (api, options) => {
  await initializeBrowserPlugin(api, options)
}

const setup: Plugin.Definition["setup"] = async (context) => {
  const runtime = await initializeBrowserPluginV2(context)
  return runtime.dispose
}

const plugin = {
  id: "opencode-browser",
  setup,
  tui,
} satisfies Plugin.Definition & TuiPluginModule

export default plugin
