---
name: opencode-browser-architecture
description: Preserve opencode-browser's OpenCode V2 domain architecture, one shared Electron Managed Browser Runtime, Shared Browser Page identity, scoped recovery, direct Chrome DevTools MCP registration, Host Chrome, Browser Surface, and Presentation ownership.
---

# OpenCode Browser Architecture

## Start With The Model

Read the repository `AGENTS.md` and `CONTEXT.md` completely. Identify the affected named domain and its owner before
editing. Inspect `../opencode/packages/core/src/plugin.ts`, `../opencode/packages/core/src/plugin/supervisor.ts`, or
`../opencode/packages/core/src/plugin/promise.ts` only when the change needs an OpenCode lifecycle precedent.

Use this ownership hierarchy:

```text
Browser Plugin root scope
├── Browser Control
├── MCP Registry Lease
└── Browser Generation child scope
    ├── background Electron Managed Browser Runtime
    │   └── one or more Shared Browser Pages
    ├── Browser Session and listeners
    └── OpenCode app slot → Host Chrome → Browser Surface → Presentation
```

One generation pays the Electron main/GPU/network/profile/DevTools cost once and shares it across every Browser Session
tab. Each logical tab adds a Shared Browser Page. Only the selected visible page owns an active Presentation. Preserve
that shape; do not launch one runtime per page or surface.

Keep `tabId` stable across Shared Browser Page replacement. Treat CDP `targetId` as volatile transport identity, and
treat Chrome DevTools MCP's numeric `pageId` as a separate process-local identity. Keep the control endpoint and MCP
names root-scoped and stable while routing to the current generation.

Version process-local MCP leases across plugin reactivation. A late mutation from a disposed root must either clean its
own name or let the current lease reassert its configuration; it must never delete the current root's fixed name. Only
bypass OpenCode's availability check for exact names whose retired process-local lease still has ambiguous work.
Definitive cleanup must expire that ownership so later third-party registrations remain protected.

## Preserve The Runtime Path

The browser engine is the installed Electron dependency. The Presentation path is owned by bundled `opentui-browser`:

```text
Electron offscreen paint → raw RGBA file → Kitty image → terminal placement
```

Do not add system-Chrome discovery, managed Chrome installers or caches, Chrome argument policy, CDP screencast pixels,
popup-adoption policy, or alternate browser backends. Host Chrome means terminal-owned browser controls; it is not an
Electron or DevTools window.

Chrome DevTools MCP is a direct installed dependency. Resolve its package entry and launch it with Node.js against the
current generation's loopback Electron WebSocket endpoint. Do not use `npx`, a first-run package fetch, or an npm command
cache. DevTools shares the live pages but owns neither Browser Session identity nor Presentation.

Browser Control owns agent-facing `new_tab` and `close_tab` lifecycle. Chrome DevTools MCP owns inspection and page
operations. Keep this division so Browser Session and Host Chrome never drift from the real Shared Browser Pages.

## Implement A Domain Change

1. State which domain owns the behavior and which scope owns every acquired resource.
2. Reuse an existing domain seam. If a new lifecycle owner is required, create a named module with `Interface`,
   `Context.Service`, `layer`, and named `Effect.fn("Domain.operation")` operations.
3. Bind yielded services once to named variables. Keep synchronous parsing and pure state transitions synchronous.
4. Use `Effect.acquireRelease`, finalizers, scoped forks, and child scopes for owned work. Close a failed or superseded
   generation even if acquisition completes after interruption.
5. Detach and close a disconnected generation before recovery. Build each replacement in a candidate child scope;
   publish it only after the runtime, initial Shared Browser Page, listeners, and slot are usable, and close the
   candidate on failure. Reject stale generation callbacks.
6. Decode options and remote control/MCP payloads once at ingress with Effect Schema. Do not use `isRecord`,
   `typeof value === "object"` plus property probing, or unchecked response casts as validation. Preserve causes in
   tagged domain errors and translate them to Promise rejections only in explicit TUI/control adapters.

## Protect The Hot Path

Do not put Effect into Solid components, Presentation callbacks, Kitty/frame delivery, resize, keyboard, mouse, or
scroll handling. Keep those paths as typed TypeScript and Promises. Browser Surface owns only mounting; Presentation
owns only view start/focus/close. Neither may acquire or close a Shared Browser Page.

Treat the default 30 fps `frameRate` and viewport area as the first performance controls. Hiding or unmounting a Browser
Surface must stop its Presentation without closing the page. Keep background pages live in the shared runtime without
running multiple terminal Presentations.

Do not add generic utility modules, an OpenCode `LayerNode` graph, `LocationServiceMap`, Turbo, or monorepo machinery.
Extract only a real domain concept or reused complex boundary.

## Verify Ownership

For fixes, first add a focused regression test of observable behavior. Include the relevant adversarial case:

- interruption during acquisition;
- partial startup or registration;
- stale disconnect after replacement;
- bounded recovery and retry serialization;
- disposal while recovery is pending;
- late completion after disposal;
- cleanup order and repeated disposal;
- stable `tabId` across `targetId` replacement;
- selected-page Presentation teardown before page or generation cleanup.

Assert release of listeners, slots, Browser Sessions, Presentations, Shared Browser Pages, Electron runtimes, the control
server, and MCP leases. Prefer injected domain dependencies over global mocks.

Run the narrowest Bun test first. Then run `bun run typecheck`, `bun test`, `bun run build`, and `bun run test:packed`
as the change requires. Run `bun run test:mcp` for the direct Electron/Chrome DevTools MCP integration and `bun run check`
for a release-sized change. Inspect the final diff for duplicated ownership, a second browser runtime path, Effect in hot
paths, swallowed non-cleanup failures, and unbounded external work.
