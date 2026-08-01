import type { Context } from "@opencode-ai/plugin/tui/context"
import { TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { For, Show, createMemo, createSignal } from "solid-js"
import type { BrowserSession } from "./browser-session.js"
import type { BrowserTabController, BrowserTabState } from "./browser-tab.js"

type BrowserTabItem =
  | {
      readonly type: "host"
      readonly id: string
      readonly title: string
      readonly active: boolean
      readonly busy: boolean
      readonly attention: boolean
      readonly unread?: "activity" | "error"
      readonly select: () => void
    }
  | {
      readonly type: "browser"
      readonly id: string
      readonly title: string
      readonly active: boolean
      readonly busy: boolean
      readonly attention: false
      readonly unread?: undefined
      readonly select: () => void
      readonly close: () => void
    }

function browserPageLabel(title: string, url: string): string {
  const cleanTitle = title.replace(/[\u0000-\u001f\u007f]/gu, " ").trim()
  if (cleanTitle) return cleanTitle
  try {
    const parsed = new URL(url)
    return parsed.hostname || "New tab"
  } catch {
    return "New tab"
  }
}

export function BrowserTabStrip(props: {
  readonly context: Context
  readonly tab: BrowserTabState
  readonly controller: BrowserTabController
  readonly snapshot: () => ReturnType<BrowserTabState["snapshot"]>
  readonly sessionSnapshot: () => ReturnType<BrowserSession["snapshot"]>
}) {
  const dimensions = useTerminalDimensions()
  const [hovered, setHovered] = createSignal<string>()
  const route = () => props.context.ui.router.current()
  const items = createMemo<BrowserTabItem[]>(() => {
    const tabsEnabled = props.context.ui.tabs.enabled()
    const sessions: BrowserTabItem[] = (tabsEnabled ? props.context.ui.tabs.list() : []).map((item) => ({
      type: "host",
      id: item.sessionID,
      title: item.title ?? "Untitled session",
      active: !props.snapshot().active && item.active,
      busy: item.busy,
      attention: item.attention,
      unread: item.unread,
      select() {
        props.tab.hide()
        props.context.ui.tabs.focus(item.sessionID)
      },
    }))
    const current = route()
    const currentMissing = current.type === "session" && !sessions.some((item) => item.id === current.sessionID)
    const routeTabs: BrowserTabItem[] =
      current.type === "home"
        ? [
            {
              type: "host",
              id: "opencode-home",
              title: "New session",
              active: !props.snapshot().active,
              busy: false,
              attention: false,
              select: props.tab.hide,
            },
          ]
        : currentMissing
          ? [
              {
                type: "host",
                id: `opencode-session:${current.sessionID}`,
                title: "OpenCode",
                active: !props.snapshot().active,
                busy: false,
                attention: false,
                select: props.tab.hide,
              },
            ]
          : current.type === "plugin"
            ? [
                {
                  type: "host",
                  id: "opencode-plugin",
                  title: "OpenCode",
                  active: !props.snapshot().active,
                  busy: false,
                  attention: false,
                  select: props.tab.hide,
                },
              ]
            : []
    const browserTabs: BrowserTabItem[] = props.snapshot().open
      ? props.sessionSnapshot().tabs.map((item) => ({
          type: "browser",
          id: `browser:${item.tabId}`,
          title: browserPageLabel(item.title, item.url),
          active: props.snapshot().active && item.tabId === props.sessionSnapshot().selectedTabId,
          busy: item.loading || (props.snapshot().loading && item.tabId === props.sessionSnapshot().selectedTabId),
          attention: false,
          select() {
            try {
              props.controller.selectTab(item.tabId)
            } catch (error) {
              showBrowserTabError(props.context, error)
            }
          },
          close() {
            void props.controller
              .closeTab(item.tabId)
              .catch((error: unknown) => showBrowserTabError(props.context, error))
          },
        }))
      : []
    if (props.snapshot().open && browserTabs.length === 0) {
      browserTabs.push({
        type: "browser",
        id: "browser:pending",
        title: "Browser",
        active: props.snapshot().active,
        busy: true,
        attention: false,
        select: props.tab.show,
        close: props.tab.close,
      })
    }
    return [...routeTabs, ...sessions, ...browserTabs]
  })
  const addButtonWidth = () => (props.snapshot().open ? 4 : 0)
  const width = () =>
    Math.max(6, Math.min(32, Math.floor((dimensions().width - addButtonWidth()) / Math.max(1, items().length))))

  return (
    <box
      position="absolute"
      top={0}
      left={0}
      right={0}
      height={1}
      zIndex={999}
      flexDirection="row"
      backgroundColor={props.context.theme.background.default}
      onMouseDown={(event) => event.stopPropagation()}
      onMouseUp={(event) => event.stopPropagation()}
    >
      <For each={items()}>
        {(item, index) => {
          const active = () => item.active
          const feedback = () => {
            if (item.attention) return props.context.theme.text.feedback.warning.default
            if (item.unread === "error") return props.context.theme.text.feedback.error.default
            if (item.busy || item.unread === "activity") return props.context.theme.text.action.primary.default
            return active() ? props.context.theme.text.default : props.context.theme.text.subdued
          }
          return (
            <box
              id={item.type === "browser" ? `opencode-browser-tab-${item.id.slice("browser:".length)}` : undefined}
              width={width()}
              height={1}
              flexShrink={1}
              flexDirection="row"
              backgroundColor={
                active() || hovered() === item.id
                  ? props.context.theme.background.surface.offset
                  : props.context.theme.background.default
              }
              onMouseOver={() => setHovered(item.id)}
              onMouseOut={() => setHovered(undefined)}
              onMouseDown={(event) => event.stopPropagation()}
              onMouseUp={(event) => {
                event.stopPropagation()
                item.select()
              }}
            >
              <text
                width={3}
                fg={feedback()}
                selectable={false}
                attributes={active() ? TextAttributes.BOLD : undefined}
              >
                {item.busy ? " ● " : ` ${index() + 1} `}
              </text>
              <text
                flexGrow={1}
                minWidth={1}
                fg={active() ? props.context.theme.text.default : props.context.theme.text.subdued}
                selectable={false}
                wrapMode="none"
                truncate
                attributes={active() ? TextAttributes.BOLD : undefined}
              >
                {item.title}
              </text>
              <Show when={item.type === "browser"}>
                <text
                  id={
                    item.type === "browser"
                      ? `opencode-browser-tab-close-${item.id.slice("browser:".length)}`
                      : undefined
                  }
                  width={2}
                  fg={props.context.theme.text.subdued}
                  selectable={false}
                  onMouseUp={(event) => {
                    event.stopPropagation()
                    if (item.type === "browser") item.close()
                  }}
                >
                  ×
                </text>
              </Show>
            </box>
          )
        }}
      </For>
      <Show when={props.snapshot().open}>
        <text
          id="opencode-browser-tab-new"
          width={4}
          fg={props.context.theme.text.subdued}
          selectable={false}
          onMouseDown={(event) => event.stopPropagation()}
          onMouseUp={(event) => {
            event.stopPropagation()
            void props.controller.newTab().catch((error: unknown) => showBrowserTabError(props.context, error))
          }}
        >
          ＋
        </text>
      </Show>
    </box>
  )
}

function showBrowserTabError(context: Context, error: unknown): void {
  context.ui.toast.show({
    variant: "error",
    title: "Browser tab",
    message: error instanceof Error ? error.message : String(error),
  })
}
