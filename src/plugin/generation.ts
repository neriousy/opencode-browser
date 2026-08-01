import { Context, Effect, Layer } from "effect"
import { createBrowserSession, type BrowserSession } from "../browser-session.js"
import {
  createBrowserTabController,
  createBrowserTabState,
  type BrowserTabController,
  type BrowserTabState,
} from "../browser-tab.js"
import { OperationError } from "./error.js"
import { Service as Host, syncOperation, type SharedBrowser, type SharedBrowserPage } from "./host.js"

export type Intent = {
  readonly url: string
  readonly open: boolean
  readonly active: boolean
}

export interface Interface {
  readonly id: number
  readonly browser: SharedBrowser
  readonly page: SharedBrowserPage
  readonly session: BrowserSession
  readonly tab: BrowserTabState
  readonly controller: BrowserTabController
  readonly installSlot: Effect.Effect<void, OperationError>
  readonly deactivate: Effect.Effect<void>
  readonly assertUsable: Effect.Effect<void, OperationError>
  readonly intent: () => Intent
}

export class Service extends Context.Service<Service, Interface>()("@opencode-browser/BrowserGeneration") {}

export function layer(input: {
  readonly id: number
  readonly intent: Intent
  readonly onDisconnect: (id: number, error: Error) => void
}) {
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const host = yield* Host
      const runtime = yield* host.acquireBrowserRuntime
      const browser = runtime.browser
      const page = yield* runtime.newPage(input.intent.url)
      const session = yield* Effect.acquireRelease(
        syncOperation("Browser session creation", () => createBrowserSession(browser, page, host.options.url)),
        (session) => Effect.sync(() => session.dispose()),
      )
      const tab = yield* Effect.acquireRelease(
        syncOperation("Browser tab state creation", createBrowserTabState),
        (tab) => Effect.sync(() => tab.close()),
      )
      if (input.intent.open) {
        tab.show()
        if (!input.intent.active) tab.hide()
      }
      const controller = yield* syncOperation("Browser tab controller creation", () =>
        createBrowserTabController(tab, session, host.options.url),
      )
      let lastUrl = page.url || input.intent.url
      let disconnected: Error | undefined
      let offDisconnect: (() => void) | undefined
      let offSession: (() => void) | undefined
      let offSlot: (() => void) | undefined
      let slotInstalled = false
      let deactivated = false

      const deactivate = Effect.sync(() => {
        if (deactivated) return
        deactivated = true
        for (const release of [offSlot, offDisconnect, offSession]) {
          try {
            release?.()
          } catch {}
        }
        offSlot = undefined
        offDisconnect = undefined
        offSession = undefined
      })
      yield* Effect.addFinalizer(() => deactivate)

      const updateTab = (snapshot: ReturnType<BrowserSession["snapshot"]>) => {
        if (snapshot.tabs.length === 0) {
          tab.close()
          return
        }
        const selected = snapshot.tabs.find((item) => item.tabId === snapshot.selectedTabId)
        if (selected?.url) lastUrl = selected.url
        tab.setLoading(selected?.loading ?? false)
      }
      updateTab(session.snapshot())
      offSession = yield* syncOperation("Browser session subscription", () => session.subscribe(updateTab))
      offDisconnect = yield* syncOperation(
        "Electron disconnect subscription",
        () =>
          browser.onDisconnect?.((error) => {
            disconnected = error
            input.onDisconnect(input.id, error)
          }) ?? (() => {}),
      )

      const assertUsable = Effect.suspend(() => {
        const cause = disconnected ?? (browser.closed ? new Error("Electron disconnected") : undefined)
        return cause
          ? Effect.fail(
              new OperationError({
                operation: "Browser generation startup",
                cause,
              }),
            )
          : Effect.void
      })

      const installSlot = Effect.gen(function* () {
        if (slotInstalled) return
        yield* assertUsable
        offSlot = yield* syncOperation("Browser TUI slot registration", () =>
          host.context.ui.slot("app", host.dependencies.slotFactory(host.context, session, tab, controller)),
        )
        slotInstalled = true
        yield* assertUsable
      })

      yield* assertUsable
      return Service.of({
        id: input.id,
        browser,
        page,
        session,
        tab,
        controller,
        installSlot,
        deactivate,
        assertUsable,
        intent: () => {
          const snapshot = tab.snapshot()
          return {
            url: lastUrl,
            open: snapshot.open,
            active: snapshot.active,
          }
        },
      })
    }),
  )
}
