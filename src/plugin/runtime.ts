import type { Plugin } from "@opencode-ai/plugin/tui"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import type { BrowserSession } from "../browser-session.js"
import type { BrowserTabController, BrowserTabState } from "../browser-tab.js"
import type { BrowserControlServer } from "../control.js"
import {
  layer as hostLayer,
  type Dependencies,
  type SharedBrowser as HostBrowser,
  type SharedBrowserPage as HostBrowserPage,
} from "./host.js"
import { layer as supervisorLayer, Service as Supervisor } from "./supervisor.js"

export type SharedBrowserPage = HostBrowserPage
export type SharedBrowser = HostBrowser
export type BrowserPluginDependencies = Dependencies

export type BrowserPluginRuntime = {
  browser: SharedBrowser
  page: SharedBrowserPage
  session: BrowserSession
  control: BrowserControlServer
  tab: BrowserTabState
  controller: BrowserTabController
  mcpNames: readonly string[]
  readonly generation: number
  settleRecovery: () => Promise<void>
  dispose: () => Promise<void>
}

export async function initializeBrowserPlugin(
  context: Plugin.Context,
  dependencyOverrides: Partial<BrowserPluginDependencies> = {},
): Promise<BrowserPluginRuntime> {
  const rootScope = await Effect.runPromise(Scope.make())
  let disposing: Promise<void> | undefined
  try {
    const services = await Effect.runPromise(
      Layer.buildWithScope(supervisorLayer.pipe(Layer.provide(hostLayer(context, dependencyOverrides))), rootScope),
    )
    const supervisor = Context.get(services, Supervisor)
    const dispose = () =>
      (disposing ??= Effect.runPromise(Scope.close(rootScope, Exit.void)).then(() => {
        return undefined
      }))

    return {
      get browser() {
        return supervisor.current().browser
      },
      get page() {
        return supervisor.current().page
      },
      get session() {
        return supervisor.current().session
      },
      control: supervisor.control,
      get tab() {
        return supervisor.current().tab
      },
      get controller() {
        return supervisor.current().controller
      },
      get mcpNames() {
        return supervisor.mcpNames
      },
      get generation() {
        return supervisor.generation()
      },
      settleRecovery: () => Effect.runPromise(supervisor.settleRecovery),
      dispose,
    }
  } catch (error) {
    await Effect.runPromise(Scope.close(rootScope, Exit.void)).catch(() => {})
    throw error
  }
}
