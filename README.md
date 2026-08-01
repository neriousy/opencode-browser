# @neriousy/opencode-browser

https://github.com/user-attachments/assets/1e992f43-5872-4612-9ee0-f8c5bccfff4d

An interactive browser workspace for the OpenCode V2 TUI. One background Electron Managed Browser Runtime hosts all
Shared Browser Pages. [`opentui-browser`](https://github.com/neriousy/opentui-browser) presents the selected page through
the Kitty graphics protocol, while mouse, keyboard, hover, links, forms, and scrolling remain interactive.

The browser occupies OpenCode's content area without navigating away from the current OpenCode route. Pages stay alive
when you return to a session, so an agent and the user can continue working in the same tabs. Electron does not open a
second application window; the visible toolbar and tab strip are Host Chrome rendered inside the terminal.

## Requirements

- OpenCode V2 `0.0.0-next-16650` or a newer compatible `@next` build, launched as `opencode2`.
- A local terminal with Kitty graphics support. Ghostty is the primary tested terminal.
- Node.js 22 or newer for the controller and Chrome DevTools MCP subprocesses.
- Bun 1.3 or newer only when building this package from source.

Electron 43 is a package dependency. If the host skipped Electron's install script, first activation provisions its
platform binary asynchronously in a bounded worker before the Browser Generation starts. That first activation needs
either a cached binary or network access and can take longer; later activations use the installed executable directly.
No system browser, separate installer, browser cache option, or browser launch-argument policy is required.

The OpenCode TUI, Electron, and the OpenCode server must run on the same machine. Remote `opencode attach` sessions are
not supported because the browser, controller, and DevTools endpoints are bound to loopback. Terminal multiplexers such
as tmux and screen are not supported by the browser renderer.

## Install OpenCode V2

Install the tested V2 prerelease and allow its postinstall script to download the platform binary:

```sh
npm install -g @opencode-ai/cli@next --allow-scripts='@opencode-ai/cli'
opencode2 --version
```

If npm already installed the package but quarantined its postinstall, rebuild that global package once:

```sh
npm rebuild -g @opencode-ai/cli --allow-scripts='@opencode-ai/cli'
opencode2 --version
```

`npm approve-scripts --allow-scripts-pending` inspects the project in the current directory and can list unrelated
dependencies. The scoped global command above only authorizes the OpenCode CLI package.

The V2 plugin API is still beta. This release is tested against plugin API `0.0.0-next-16650`; upgrade OpenCode and this
plugin together when that API changes.

## Configure the plugin

OpenCode V2 reads TUI configuration from `~/.config/opencode/cli.json`, or from
`$OPENCODE_CONFIG_DIR/cli.json` when that environment variable is set. Add the published package to `plugins`:

```json
{
  "tabs": {
    "enabled": true,
    "scope": "global"
  },
  "mouse": true,
  "plugins": [
    {
      "package": "@neriousy/opencode-browser@0.4.0",
      "options": {
        "url": "https://example.com"
      }
    }
  ]
}
```

OpenCode resolves the package's `./tui` export, so there is no separate MCP or server-plugin installation step. If no
options are needed, the shorter `"plugins": ["@neriousy/opencode-browser@0.4.0"]` form also works.

Native session tabs are optional in OpenCode, but enabling them is recommended: the plugin can then keep each browser
page beside the session items after you return to OpenCode. Mouse capture defaults to enabled; the explicit `mouse`
setting above documents the required behavior.

Supported plugin options are:

| Option                   | Purpose                                                                                |
| ------------------------ | -------------------------------------------------------------------------------------- |
| `url`                    | Initial HTTP(S) URL and new-tab page. Defaults to a local welcome page.                |
| `electronExecutablePath` | Explicit Electron executable. Normally resolved from the installed `electron` package. |
| `userDataDirectory`      | Dedicated persistent Electron profile for cookies, logins, history, and cache.         |
| `frameRate`              | Electron offscreen paint ceiling from 1 to 240 fps. Defaults to 30.                    |
| `nodeCommand`            | Override the Node.js executable used by both local MCP subprocesses.                   |

Without `userDataDirectory`, each Browser Generation uses a private temporary Electron profile that is deleted during
cleanup. Only point `userDataDirectory` at a directory dedicated to this plugin; do not share it with another running
Electron process. Restart `opencode2` after changing the package or its options.

## Use

- Run `/browser` or choose **Open browser tab** from the command palette to show the selected Shared Browser Page.
- Run `/browser https://example.com` to navigate and show it in one step.
- Use the address field, back/forward buttons, and reload/stop button directly in the browser toolbar.
- Click `+`, or press `Ctrl-T`/`Cmd-T`, to create a browser tab. `Ctrl-W`/`Cmd-W` closes the selected page; while the
  address is focused, `Ctrl-W` retains terminal word-deletion behavior and `Cmd-W` still closes the page.
- Press `Ctrl-L`/`Cmd-L` to focus and select the address. `Escape` abandons an edit and restores the live page URL.
- Press `Ctrl-Tab` and `Ctrl-Shift-Tab` to cycle browser tabs. `Cmd-[`/`Cmd-]` and `Alt-Left`/`Alt-Right` navigate
  history.
- Press `Ctrl-Shift-R`/`Cmd-Shift-R`, or choose **Reset browser page**, to replace an unresponsive Shared Browser Page.
- Press `Ctrl-Shift-B`, select **Return to OpenCode**, or click an OpenCode session tab to hide the browser without
  closing the Managed Browser Runtime or its pages.
- Click a browser page's `×` to close that page. Choose **Remove browser tabs from strip** to hide every browser page
  item without closing the runtime; `/browser` restores them.

Clicks, hover states, typing, pasting, page scrolling, and link navigation are forwarded to the selected Shared Browser
Page. During a main-frame navigation, that page's top-level tab and the fixed-width toolbar status show a loading
indicator.

New windows are deliberately not adopted as browser tabs. `target="_blank"` and `window.open()` do not create a tracked
page; use `+` or the controller's `new_tab` tool when a separate Shared Browser Page is required. Closing the final
tracked page creates a fresh welcome tab.

If a Presentation start times out, the plugin first retries it on the same Shared Browser Page and then replaces only
that page if it is still unresponsive. If the Electron control connection dies, the plugin retires the entire Browser
Generation, waits for its runtime and profile cleanup, launches a fresh generation, and refreshes the Chrome DevTools
MCP endpoint.

### What “browser tab” means in V2

OpenCode V2's public `ui.tabs` API currently exposes session tabs only; it does not let a plugin register an arbitrary
native tab. The plugin therefore uses the global app slot to render Host Chrome: one composite strip containing host
sessions and logical browser tabs, with the selected Shared Browser Page layered over the content area.

The result behaves like a browser tab for the normal workflow: the current home/session route stays mounted, session
tabs remain clickable, focus is restored when the browser hides, and changing the host route hides the browser. Browser
tabs are not native session-tab objects, so host persistence, drag/reorder, and session close semantics do not apply to
them; Browser Session owns their order, selection, and lifecycle.

`opentui-browser` owns the background Electron process, its Shared Browser Pages, page metadata, DevTools targets, and
raw RGBA-to-Kitty Presentation path. This package owns Browser Session policy, Host Chrome, shortcuts, OpenCode
visibility, control, and MCP registration. Only the selected visible page has an active Presentation; background pages
remain live, idle their offscreen paint rate at 1 fps, and do not send frames to Kitty.

## Resource use

The plugin pays Electron's main, GPU, network-service, profile, and DevTools costs once per Browser Generation. Every
logical browser tab adds a Shared Browser Page and page-dependent renderer memory. All tabs share the same runtime; do
not create an independent Electron runtime per tab in host integrations.

The active Presentation cost scales with pixel area and `frameRate`. Each raw frame contains `width × height × 4`
bytes. At the default 30 fps, 960×600 is about 66 MiB/s of raw frame data and 1920×1080 is about 237 MiB/s. Increasing
`frameRate` to 60 doubles those ceilings to about 132 MiB/s and 475 MiB/s. This is local frame traffic, not network
traffic. The 30 fps default avoids paying the full 60 fps conversion and file-I/O cost unless the host explicitly wants
the smoother tradeoff.

As a rough reference, a short macOS arm64 measurement with Electron 43 used about 94 MiB of aggregate physical
footprint for a ready runtime, about 123 MiB with one trivial static page, and roughly 275–290 MiB while presenting an
animated page at 60 fps. Real websites, extra pages, video, WebGL, and the terminal's own image storage can use more.
Electron's installed binary was about 295 MiB on that platform.

## Agent access and Chrome DevTools MCP

Both MCP integrations are registered automatically when the TUI plugin starts:

- `opencode-browser-control` provides `show`, `open`, `new_tab`, `list_tabs`, `select_tab`, `close_tab`, `hide`, and
  `status` for the tracked browser tabs.
- `opencode-browser-devtools` exposes the official `chrome-devtools-mcp@1.6.0` tools against the same Electron Managed
  Browser Runtime.

You do not need to add either server to OpenCode's MCP configuration. `chrome-devtools-mcp` is a direct package
dependency: the plugin resolves its installed entry point and launches it with Node.js. It does not run `npx`, download
an MCP package during first activation, or use an npm command cache.

For reliable agent automation:

1. Call the controller's `list_tabs`, `new_tab`, or `open` tool to select the intended TUI tab and obtain its live URL,
   title, stable logical `tabId`, and current CDP `targetId`. Give `new_tab` a caller-generated `requestId` and reuse
   that value if the call times out and must be retried; pass the logical `tabId` to `select_tab` and `close_tab`.
2. Call Chrome DevTools MCP `list_pages` and match that tab by URL/title.
3. Pass the numeric `pageId` returned by Chrome DevTools MCP to page-scoped tools.

The controller's `tabId` is the plugin-owned identity used by Host Chrome and controller tools. It remains stable when
the underlying Shared Browser Page must be replaced. `targetId` is the current Electron `webContents` CDP target and
can therefore change; it is metadata for matching and diagnosis, not the numeric Chrome DevTools MCP `pageId`. There
is no deterministic conversion to a `pageId`, because Chrome DevTools MCP owns its process-local numbering.

Matching by URL/title is ambiguous when multiple pages share both values, so do not infer identity from list order. Use
the controller's `new_tab` and `close_tab` for page lifecycle so Browser Session and Host Chrome stay coherent. If the
plugin becomes active during an existing agent turn, start a new turn so OpenCode can refresh the MCP tool catalog.

The two MCP names are reserved while the plugin is active. Startup fails instead of replacing another MCP server with
either name.

## Test a local checkout

Build and verify the package:

```sh
cd /Users/neriousy/programming/opencode-browser
bun install
bun run check
```

For a local V2 test, point `plugins` at the built entry file, not the repository directory:

```json
{
  "tabs": {
    "enabled": true,
    "scope": "global"
  },
  "plugins": [
    {
      "package": "/Users/neriousy/programming/opencode-browser/dist/tui.js",
      "options": {
        "url": "https://example.com"
      }
    }
  ]
}
```

Then launch the V2 TUI from the project you want OpenCode to operate on:

```sh
cd /absolute/path/to/project
opencode2
```

Open the command palette and choose **Plugins** to confirm that `opencode-browser` is active, then run `/browser`.
Useful manual checks are clicking and hovering a link, quickly reversing scroll direction, closing and cycling browser
tabs, following a link while watching the loading state, editing the address while an agent navigates another tab,
switching to a session tab and back, and asking an agent to call both MCP servers.

For an isolated test, place the same JSON in a temporary directory as `cli.json` and launch with
`OPENCODE_CONFIG_DIR=/absolute/path/to/that/directory opencode2`. Do not configure the plugin through both `cli.json`
and project-local `.opencode/plugins/tui` discovery, or it will be loaded twice. Project-local discovery also cannot pass
the plugin options shown above.

Additional integration checks are:

```sh
bun run test:packed
bun run test:mcp
```

`test:packed` runs a host-runtime smoke test against a sibling `../opencode` checkout. Set
`OPENCODE_REPO=/absolute/path/to/opencode` when the V2 checkout is elsewhere. `test:mcp` launches the real background
Electron runtime and the directly installed Chrome DevTools MCP.

## Cleanup and security

**Remove browser tabs from strip** hides the browser workspace; it intentionally keeps the Managed Browser Runtime and
its pages ready for a fast reopen. The `×` on an individual browser page closes that Shared Browser Page. To stop the
browser completely, deactivate `opencode-browser` from OpenCode's **Plugins** view, or remove it from `cli.json` and
restart `opencode2`.

Plugin deactivation unregisters its app slot, removes both runtime MCP registrations, closes the authenticated loopback
controller, and closes Electron. Cleanup is idempotent and bounded so a stuck MCP removal cannot hang TUI shutdown.

Electron uses a fresh temporary profile unless a dedicated persistent profile is configured. Its DevTools server binds
only to loopback. The controller also binds only to `127.0.0.1`, requires a random bearer token passed only to its stdio
sidecar, bounds input-driven work, and accepts only HTTP(S) navigation.

## Publishing

```sh
bun run check
bun run test:packed
bun run test:mcp
npm publish --access public
```

The TUI build bundles `opentui-browser` and its Electron sidecar while keeping Electron, OpenCode, OpenTUI, Effect, and
Solid host runtimes external where required. Chrome DevTools MCP is shipped as a direct dependency, so runtime startup
does not depend on `npx`.
