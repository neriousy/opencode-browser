import type { Context } from "@opencode-ai/plugin/tui/context"
import { CliRenderEvents, InputRenderable, type Renderable } from "@opentui/core"
import { createEffect, createSignal, onCleanup } from "solid-js"
import type { BrowserSessionPage } from "./browser-session.js"
import type { BrowserTabController } from "./browser-tab.js"
import { browserAddressValue } from "./browser-ui.js"

export function BrowserToolbar(props: {
  readonly context: Context
  readonly state: () => Pick<BrowserSessionPage, "url" | "loading">
  readonly controller: BrowserTabController
  readonly navigate: BrowserTabController["open"]
  readonly focusBrowserSurface: () => void
  readonly registerAddressInput: (input: InputRenderable) => () => void
}) {
  const [address, setAddress] = createSignal(browserAddressValue(props.state().url))
  const [editing, setEditing] = createSignal(false)
  let input: InputRenderable | undefined
  let releaseInput: (() => void) | undefined
  let submissionGeneration = 0

  const showError = (title: string, error: unknown) =>
    props.context.ui.toast.show({
      variant: "error",
      title,
      message: error instanceof Error ? error.message : String(error),
    })
  const run = (title: string, operation: () => unknown | Promise<unknown>) => {
    try {
      return Promise.resolve(operation()).catch((error: unknown) => showError(title, error))
    } catch (error) {
      showError(title, error)
    }
  }
  const submit = async (value: string) => {
    const generation = ++submissionGeneration
    try {
      const status = await props.navigate(value)
      if (generation !== submissionGeneration || input?.isDestroyed) return
      setAddress(browserAddressValue(status.currentUrl))
      input?.blur()
      props.focusBrowserSurface()
    } catch (error) {
      if (generation !== submissionGeneration || input?.isDestroyed) return
      showError("Navigation failed", error)
      input?.focus()
      input?.selectAll()
    }
  }

  createEffect(() => {
    const current = browserAddressValue(props.state().url)
    if (!editing() && current !== address()) setAddress(current)
  })
  const onFocusedRenderable = (current: Renderable | null) => setEditing(current === input)
  props.context.renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, onFocusedRenderable)
  onCleanup(() => {
    submissionGeneration += 1
    releaseInput?.()
    props.context.renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, onFocusedRenderable)
  })

  return (
    <box
      height={1}
      flexGrow={0}
      flexShrink={0}
      flexDirection="row"
      backgroundColor={props.context.theme.background.default}
      onMouseDown={(event) => event.stopPropagation()}
      onMouseUp={(event) => event.stopPropagation()}
    >
      <BrowserToolbarButton
        id="opencode-browser-back"
        label="←"
        context={props.context}
        action={() => run("Back failed", () => props.controller.back())}
      />
      <BrowserToolbarButton
        id="opencode-browser-forward"
        label="→"
        context={props.context}
        action={() => run("Forward failed", () => props.controller.forward())}
      />
      <BrowserToolbarButton
        id="opencode-browser-reload"
        label={props.state().loading ? "■" : "↻"}
        context={props.context}
        action={() =>
          run(props.state().loading ? "Stop failed" : "Reload failed", () =>
            props.state().loading ? props.controller.stop() : props.controller.reload(),
          )
        }
      />
      <box
        height={1}
        minWidth={8}
        flexGrow={1}
        flexShrink={1}
        backgroundColor={props.context.theme.background.surface.offset}
      >
        <input
          id="opencode-browser-address"
          ref={(value: InputRenderable) => {
            releaseInput?.()
            input = value
            releaseInput = props.registerAddressInput(value)
          }}
          width="100%"
          value={address()}
          maxLength={4096}
          placeholder="Enter address"
          backgroundColor={props.context.theme.background.surface.offset}
          focusedBackgroundColor={props.context.theme.background.surface.offset}
          textColor={props.context.theme.text.default}
          focusedTextColor={props.context.theme.text.default}
          placeholderColor={props.context.theme.text.subdued}
          onInput={(value) => {
            submissionGeneration += 1
            setAddress(value)
          }}
          onSubmit={(value) => {
            if (typeof value === "string") void submit(value)
          }}
        />
      </box>
      <text
        width={11}
        fg={props.state().loading ? props.context.theme.text.action.primary.default : props.context.theme.text.subdued}
        selectable={false}
      >
        {props.state().loading ? " ● loading  " : "           "}
      </text>
    </box>
  )
}

function BrowserToolbarButton(props: {
  readonly id: string
  readonly label: string
  readonly context: Context
  readonly action: () => unknown
}) {
  const [hovered, setHovered] = createSignal(false)
  return (
    <box
      id={props.id}
      width={3}
      backgroundColor={
        hovered() ? props.context.theme.background.surface.offset : props.context.theme.background.default
      }
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      onMouseDown={(event) => event.stopPropagation()}
      onMouseUp={(event) => {
        event.stopPropagation()
        props.action()
      }}
    >
      <text
        width={3}
        fg={hovered() ? props.context.theme.text.default : props.context.theme.text.subdued}
        selectable={false}
      >
        {` ${props.label} `}
      </text>
    </box>
  )
}
