import type { TuiPluginApi, TuiRouteCurrent } from "@opencode-ai/plugin/v1/tui"
import { normalizeBrowserUrl, type ChromiumNavigationResult } from "opentui-browser"
import { BROWSER_ROUTE } from "./constants.js"
import type { BrowserControlHandlers, BrowserControlStatus } from "./control.js"

export type ControlledBrowserPage = {
  readonly targetId: string
  readonly url?: string
  goto: (url: string) => Promise<ChromiumNavigationResult>
}

export function createBrowserController(
  route: TuiPluginApi["route"],
  page: ControlledBrowserPage,
  initialUrl: string,
): BrowserControlHandlers {
  let returnRoute: TuiRouteCurrent | undefined
  let expectedUrl = initialUrl

  const status = (): BrowserControlStatus => {
    const currentUrl = page.url || expectedUrl
    return {
      visible: route.current.name === BROWSER_ROUTE,
      pageTargetId: page.targetId,
      currentUrl,
      expectedUrl,
      tabs: [{ targetId: page.targetId, title: "Browser", url: currentUrl, loading: false, selected: true }],
    }
  }

  const show = () => {
    if (route.current.name !== BROWSER_ROUTE) returnRoute = copyRoute(route.current)
    route.navigate(BROWSER_ROUTE)
    return { ...status(), visible: true }
  }

  return {
    show,
    async open(url) {
      const normalized = normalizeBrowserUrl(url, ["http:", "https:"])
      await page.goto(normalized)
      expectedUrl = normalized
      return show()
    },
    hide() {
      if (route.current.name !== BROWSER_ROUTE) return status()
      const target = returnRoute ?? { name: "home" as const }
      returnRoute = undefined
      route.navigate(target.name, "params" in target ? target.params : undefined)
      return { ...status(), visible: false }
    },
    status,
  }
}

function copyRoute(route: TuiRouteCurrent): TuiRouteCurrent {
  if (!("params" in route)) return { name: route.name }
  return { name: route.name, params: route.params ? { ...route.params } : undefined }
}
