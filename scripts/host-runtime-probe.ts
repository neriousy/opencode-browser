import { BaseRenderable } from "@opentui/core"
import { onMount } from "solid-js"
import { createBrowserRoute } from "../src/route.js"

export const runtimeIdentity = {
  BaseRenderable,
  onMount,
}

export { createBrowserRoute }
