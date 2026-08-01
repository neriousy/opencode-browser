# @neriousy/opencode-browser

https://github.com/user-attachments/assets/1e992f43-5872-4612-9ee0-f8c5bccfff4d

A Chromium browser tab for the OpenCode V2 TUI. The page is rendered through the Kitty graphics protocol by
[`opentui-browser`](https://github.com/neriousy/opentui-browser), while mouse, keyboard, hover, links, forms, and scrolling
remain interactive.

The browser occupies OpenCode's content area without navigating away from the current OpenCode route. Chromium pages
stay alive when you switch back to a session, so an agent and the user can continue working in the same tabs.

## Requirements

- OpenCode V2 `0.0.0-next-16650` or a newer compatible `@next` build, launched as `opencode2`.
- A supported system Chrome/Chromium/Edge, or the package-pinned managed Chrome for Testing build.
- A local terminal with Kitty graphics support. Ghostty is the primary tested terminal.
- Node.js and `npx` for the controller and Chrome DevTools MCP sidecars.
- Bun 1.3+ only when building this package from source.

The OpenCode TUI, Chrome, and the OpenCode server must run on the same machine. Remote `opencode attach` sessions are not
supported because the browser, controller, and DevTools endpoints are bound to loopback. Terminal multiplexers such as
tmux and screen are not supported by the browser renderer.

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

The plugin first looks for a package-managed Chrome and then for a supported system installation. To install the pinned
Chrome for Testing build explicitly:

```sh
npx --yes opentui-browser@0.2.1 install
```

OpenCode deliberately installs plugins with package lifecycle scripts disabled, so browser provisioning is never hidden
inside `postinstall`. A custom managed cache can be installed with `--cache-dir` and selected with the
`managedCacheDirectory` option below.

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
      "package": "@neriousy/opencode-browser@0.3.2",
      "options": {
        "url": "https://example.com"
      }
    }
  ]
}
```

OpenCode resolves the package's `./tui` export, so there is no separate MCP or server-plugin installation step. If no
options are needed, the shorter `"plugins": ["@neriousy/opencode-browser@0.3.2"]` form also works.

Native session tabs are optional in OpenCode, but enabling them is recommended: the plugin can then keep each Chromium
page beside the session items after you return to OpenCode. Mouse capture defaults to enabled; the explicit `mouse`
setting above documents the required behavior.

Supported plugin options are:

| Option                  | Purpose                                                                      |
| ----------------------- | ---------------------------------------------------------------------------- |
| `url`                   | Initial HTTP(S) URL and new-tab page. Defaults to a local welcome page.      |
| `chromeExecutablePath`  | Explicit Chrome executable path.                                             |
| `managedCacheDirectory` | Managed Chrome cache installed with `opentui-browser install --cache-dir`.   |
| `userDataDirectory`     | Dedicated persistent Chrome profile for cookies, logins, history, and cache. |
| `chromeArgs`            | Extra Chrome launch arguments. Profile and debugging flags remain managed.   |
| `nodeCommand`           | Override the `node` executable used by the controller MCP.                   |
| `npxCommand`            | Override the `npx` executable used to launch Chrome DevTools MCP.            |

Without `userDataDirectory`, each plugin activation uses a private temporary profile that is deleted during cleanup.
Only point `userDataDirectory` at a directory dedicated to this plugin; do not reuse the profile of a running desktop
Chrome. One Chrome process can own a profile at a time.

Restart `opencode2` after changing the package or its options.

## Use

- Run `/browser` or choose **Open browser tab** from the command palette to show the shared page.
- Run `/browser https://example.com` to navigate and show it in one step.
- Use the address field, back/forward buttons, and reload/stop button directly in the browser toolbar.
- Click `+`, or press `Ctrl-T`/`Cmd-T`, to create a Chromium tab. `Ctrl-W`/`Cmd-W` closes the selected page; while the
  address is focused, `Ctrl-W` retains terminal word-deletion behavior and `Cmd-W` still closes the page.
- Press `Ctrl-L`/`Cmd-L` to focus and select the address. `Escape` abandons an edit and restores the live page URL.
- Press `Ctrl-Tab` and `Ctrl-Shift-Tab` to cycle Chromium tabs. `Cmd-[`/`Cmd-]` and `Alt-Left`/`Alt-Right` navigate
  history.
- Press `Ctrl-Shift-R`/`Cmd-Shift-R`, or choose **Reset browser page**, to replace an unresponsive Chromium target.
- Press `Ctrl-Shift-B`, select **Return to OpenCode**, or click an OpenCode session tab to hide the browser without
  closing Chrome.
- Click a browser page's `×` to close that Chromium target. Choose **Remove browser tabs from strip** to hide every
  browser page item without closing Chrome; `/browser` restores them.

Clicks, hover states, typing, pasting, page scrolling, and link navigation are forwarded to Chrome. During a main-frame
navigation, that page's top-level tab and the fixed-width toolbar status show a loading indicator. Links using
`target="_blank"` and `window.open()` are adopted as top-level browser tabs and selected in the TUI; closing a page
selects its adjacent tab, and closing the final page creates a fresh welcome tab.

If a Presentation start times out, the plugin first retries it on the same Shared Browser Page and then replaces only
that target if it is still unresponsive. If the root CDP connection dies, the plugin retires the entire generation,
waits for its Chrome process and profile cleanup, launches a fresh generation, and refreshes the DevTools MCP endpoint.

### What “browser tab” means in V2

OpenCode V2's public `ui.tabs` API currently exposes session tabs only; it does not let a plugin register an arbitrary
native tab. This plugin therefore uses the global app slot to render one composite strip containing both host sessions
and individual Chromium pages, with the selected browser page layered over the content area. Browser page labels and
loading state update live from CDP.

The result behaves like a browser tab for the normal workflow: the current home/session route stays mounted, session
tabs remain clickable, focus is restored when the browser hides, and changing the host route hides the browser. Browser
pages are not native session-tab objects, so host persistence, drag/reorder, and session close semantics do not apply
to them; the plugin owns their selection and lifecycle in the shared strip.

`opentui-browser` owns CDP target discovery, popup attachment, page metadata, Presentation lifetime, and target cleanup.
This package owns tab order and selection, browser chrome, shortcuts, OpenCode visibility, and agent-facing tab policy.
Only the selected visible page runs a Kitty screencast.

## Agent access and Chrome DevTools MCP

Both MCP integrations are registered automatically when the TUI plugin starts:

- `opencode-browser-control` provides `show`, `open`, `new_tab`, `list_tabs`, `select_tab`, `close_tab`, `hide`, and
  `status` for the tracked Chromium tabs.
- `opencode-browser-devtools` exposes the official `chrome-devtools-mcp@1.6.0` tools against that same Chrome instance.

You do not need to add either server to OpenCode's MCP configuration. The Chrome DevTools MCP package is not copied into
this npm package: the plugin launches the pinned version with `npx -y`, so its first activation can require network
access while npm fills its cache.

For reliable agent automation:

1. Call the controller's `list_tabs`, `new_tab`, or `open` tool to select the intended TUI tab and obtain its live URL,
   title, and stable CDP `targetId`. Give `new_tab` a caller-generated `requestId` and reuse that value if the call times
   out and must be retried; pass an explicit `targetId` to `close_tab`.
2. Call Chrome DevTools `list_pages` and match that tab by URL/title.
3. Pass the numeric `pageId` returned by Chrome DevTools to page-scoped tools.

The controller's `targetId` is a CDP target identity, not the numeric DevTools MCP `pageId`, and there is no deterministic
conversion between them. Do not pass it as a `pageId`; Chrome DevTools MCP owns its own process-local numbering. Matching
by URL/title is ambiguous when multiple pages share both values, so do not infer identity from list order. Use the
controller's `new_tab` and `close_tab` for page lifecycle so the TUI selection and fallback policy stay coherent. If the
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
Useful manual checks are clicking and hovering a link, quickly reversing scroll direction, opening a `_blank` link,
closing and cycling browser tabs, following a link while watching the loading state, editing the address while an agent
navigates another tab, switching to a session tab and back, and asking an agent to call both MCP servers.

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
`OPENCODE_REPO=/absolute/path/to/opencode` when the V2 checkout is elsewhere. `test:mcp` launches real Chrome and the
pinned Chrome DevTools MCP.

## Cleanup and security

**Remove browser tabs from strip** hides the browser workspace; it intentionally keeps Chrome and its pages ready for a
fast reopen. The `×` on an individual browser page closes that real target. To stop the browser completely, deactivate
`opencode-browser` from OpenCode's **Plugins** view, or remove it from `cli.json` and restart `opencode2`.

Plugin deactivation unregisters its app slot, removes the two runtime MCP registrations, closes the authenticated
loopback controller, and closes Chrome. Cleanup is idempotent and bounded so a stuck MCP removal cannot hang TUI
shutdown.

Chrome uses a fresh temporary profile unless a dedicated persistent profile is configured, and exposes DevTools only on
`127.0.0.1`. The controller also binds only to `127.0.0.1`, requires a random bearer token passed only to its stdio
sidecar, bounds input-driven work, and accepts only HTTP(S) navigation.

## Legacy V1 compatibility

The package's `./tui` export is dual-shaped so existing OpenCode V1 hosts can still invoke the legacy TUI hook. V1 uses
the older full-screen plugin route, and its controller MCP exposes only `show`, `open`, `hide`, and `status`. The V2
definition, `cli.json` configuration, composite tab UI, multi-tab tools, and runtime MCP lifecycle documented above are
the primary interface.

## Publishing

```sh
bun run check
bun run test:packed
bun run test:mcp
npm publish --access public
```

The TUI build bundles `opentui-browser` while externalizing OpenCode, OpenTUI, and Solid host runtimes. This keeps one
copy of each UI runtime in the host and ships the browser implementation with the plugin.
