# @neriousy/opencode-browser

A full-screen Chromium browser for the OpenCode TUI, rendered in terminals with Kitty graphics through
[`opentui-browser`](https://github.com/neriousy/opentui-browser).

This package is deliberately TUI-only. It exports only `./tui`; it has no OpenCode server plugin, legacy `./server`
entrypoint, desktop integration, or web-app integration.

## Requirements

- OpenCode `>=1.18.10 <2`. The TUI plugin surface first appeared in the `1.18.4` line; this release is built and tested
  against the current `1.18.10` API.
- Bun 1.3+ to build the package, plus Node.js and `npx` to run the two stdio MCP servers.
- Current stable Google Chrome. Chromium-family browsers may work, but `chrome-devtools-mcp` officially supports Chrome.
- A local Ghostty terminal session with Kitty graphics support and OpenCode's alternate screen. The v0 browser surface
  rejects remote renderers and terminal multiplexers.

There is currently no `@opencode-ai/plugin/v2/tui` entrypoint. The modern TUI API is
`@opencode-ai/plugin/tui`; this plugin uses its current `api.keymap`, `api.mode`, route, lifecycle, and v2-backed client
interfaces. It never uses deprecated `api.command`.

## Local development

```sh
bun install
bun run check
```

Add the built package directory to a project `.opencode/tui.json` or the global `~/.config/opencode/tui.json`:

```json
{
  "plugin": [
    [
      "/absolute/path/to/opencode-browser",
      {
        "url": "http://localhost:3000"
      }
    ]
  ]
}
```

For the published package, use `"@neriousy/opencode-browser"` in the same `plugin` array. OpenCode detects its
`./tui` package export.

Supported options are:

- `url`: initial HTTP(S) URL. Without it, the plugin creates a distinctive, self-contained `data:` welcome page rather
  than an ambiguous `about:blank` target.
- `chromeExecutablePath`: explicit Chrome executable.
- `chromeArgs`: additional launch arguments. Profile and remote-debugging flags remain owned by `opentui-browser`.
- `nodeCommand` and `npxCommand`: executable overrides for unusual installations.

Restart OpenCode after changing the plugin or its options.

Once the package is published, OpenCode can install and add it to the global TUI config directly:

```sh
opencode plugin @neriousy/opencode-browser --global
```

Edit `~/.config/opencode/tui.json` afterward if you want to add the options above.

## Use

- `/browser` or the **Open browser** command shows the existing shared page.
- `Ctrl-L` opens a URL prompt.
- `Ctrl-Shift-B` returns to the previous OpenCode route.
- Main-frame navigation from clicks, the controller, or Chrome DevTools immediately shows a small animated loading
  label in the bottom border; it never covers the page and returns to the shortcut footer when idle.
- Hiding the route destroys only its `BrowserRenderable`. Chromium and its one page stay alive; a serialized transition
  prevents a late old-view cleanup from stopping a newly mounted screencast.

This is a single full-screen TUI route, not a native OpenCode tab or a Chromium tab strip. The current TUI plugin API
exposes routes rather than host tabs, so `/browser` swaps to the browser route and `Ctrl-Shift-B` swaps back. The plugin
owns exactly one Chromium page.

The plugin eagerly launches an isolated, temporary Chrome profile and registers two fixed, process-local MCP servers
before TUI plugin initialization completes:

- `opencode-browser-control`: `show`, `open`, `hide`, and `status` tools for the displayed page.
- `opencode-browser-devtools`: the official `chrome-devtools-mcp@1.6.0`, connected to the same browser WebSocket with
  `--experimentalPageIdRouting`, usage statistics disabled, and performance CrUX disabled.

OpenCode discovers MCP tools for an agent at a turn boundary. A normal agent turn started after TUI startup sees both
servers immediately; if this plugin is installed or activated during an existing agent turn, use the next agent turn.

For Chrome DevTools calls:

1. Use controller `status` or `open` to learn the live `currentUrl` and show the page. `expectedUrl` is only the last
   controller-requested URL and may be stale after Chrome DevTools navigation.
2. Call Chrome DevTools `list_pages` and identify the existing **OpenCode Browser** page by `currentUrl`/title.
3. Pass the numeric `pageId` returned by Chrome DevTools to page-scoped tools.

The controller's `pageTargetId` is the CDP target identity, not the numeric Chrome DevTools MCP `pageId`. Do not pass it
as `pageId`. In v0, do not call Chrome MCP `new_page` or close the shared page; operate on the existing non-blank page.

## Security and lifecycle

Chrome runs with a fresh temporary profile and a DevTools listener bound by `opentui-browser` to `127.0.0.1`. The
controller is also bound only to `127.0.0.1`, requires a random bearer token passed solely to its stdio sidecar, bounds
connections/body size/concurrency/time, and accepts only HTTP(S) navigation.

Remote `opencode attach` sessions are not supported. The browser and controller loopback endpoints live beside the
local TUI, while MCP processes are launched by the attached OpenCode server; on different machines their `127.0.0.1`
addresses do not refer to each other. Run the TUI and OpenCode server on the same local host for this plugin.

Deactivation unregisters the route/keymap layers, disconnects both fixed MCP names, closes the token server, and then
closes Chrome. OpenCode currently has no dynamic MCP remove endpoint, so `disconnect` can leave disabled entries for the
two fixed names in process state; reactivation replaces those same names rather than accumulating entries.

## Verification and publishing

```sh
bun run check
bun run test:packed
bun run test:mcp
```

`test:packed` also runs a host-runtime integration smoke against a sibling `../opencode` checkout. Set
`OPENCODE_REPO=/absolute/path/to/opencode` when the checkout is elsewhere.

`test:mcp` launches a real Chrome instance and the pinned official `chrome-devtools-mcp`, finds the shared page by its
numeric page ID, and evaluates JavaScript on that exact target.

The TUI build bundles `opentui-browser` while externalizing OpenCode, OpenTUI, and Solid host runtimes. OpenCode's
runtime shim supplies those optional peers as host singletons. This keeps the published package self-contained and
prevents duplicate Solid owners from breaking `onMount`/`onCleanup`.
