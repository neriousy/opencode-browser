import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { createSolidTransformPlugin } from "@opentui/solid/bun-plugin"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const temporary = await mkdtemp(join(tmpdir(), "opencode-browser-packed-"))
const sourceManifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
  dependencies?: Record<string, string>
}
const tuiHostExternals = [
  "@opencode-ai/client",
  "@opencode-ai/plugin",
  "@opencode-ai/plugin/tui",
  "@opencode-ai/plugin/tui/context",
  "@opencode-ai/sdk",
  "@opencode-ai/theme",
  "@opencode-ai/theme/tui",
  "@opentui/core",
  "@opentui/keymap",
  "@opentui/solid",
  "electron",
  "effect",
  "solid-js",
] as const

try {
  const packed = spawnSync("npm", ["pack", root, "--pack-destination", temporary, "--ignore-scripts", "--json"], {
    cwd: root,
    encoding: "utf8",
  })
  if (packed.status !== 0) throw new Error(packed.stderr || packed.stdout || "npm pack failed")
  const packResult = JSON.parse(packed.stdout) as Array<{
    filename?: string
    files?: Array<{ path?: string }>
  }>
  const filename = packResult[0]?.filename
  if (!filename) throw new Error("npm pack did not report a tarball")
  const packedPaths = new Set(packResult[0]?.files?.flatMap((file) => (file.path ? [file.path] : [])) ?? [])
  for (const required of ["dist/tui.js", "dist/sidecar.js", "dist/sidecar.js.map", "dist/controller-mcp.js"]) {
    if (!packedPaths.has(required)) throw new Error(`Packed package is missing ${required}`)
  }

  const application = join(temporary, "application")
  await mkdir(application)
  await Bun.write(
    join(application, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: {
        "@neriousy/opencode-browser": `file:${join(temporary, filename)}`,
        "@opencode-ai/plugin": await installedVersion("@opencode-ai/plugin"),
        "@opencode-ai/theme": await installedVersion("@opencode-ai/theme"),
        "@opentui/core": await installedVersion("@opentui/core"),
        "@opentui/keymap": await installedVersion("@opentui/keymap"),
        "@opentui/solid": await installedVersion("@opentui/solid"),
        "solid-js": await installedVersion("solid-js"),
      },
    }),
  )
  run("bun", ["install", "--ignore-scripts"], application)

  const installed = join(application, "node_modules", "@neriousy", "opencode-browser")
  const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8")) as {
    name?: string
    bin?: Record<string, string>
    exports?: Record<string, unknown>
    dependencies?: Record<string, string>
  }
  if (manifest.name !== "@neriousy/opencode-browser") throw new Error("Packed package has the wrong name")
  if (manifest.bin?.["opencode-browser-controller-mcp"] !== "dist/controller-mcp.js") {
    throw new Error("Packed package does not expose the controller MCP executable")
  }
  if (JSON.stringify(Object.keys(manifest.exports ?? {})) !== JSON.stringify(["./tui"])) {
    throw new Error("Packed package must export only ./tui")
  }
  if (manifest.dependencies?.["opentui-browser"]) throw new Error("Packed package retained a local browser dependency")
  for (const dependency of ["electron", "chrome-devtools-mcp"] as const) {
    if (manifest.dependencies?.[dependency] !== sourceManifest.dependencies?.[dependency]) {
      throw new Error(`Packed ${dependency} dependency does not match the source manifest`)
    }
  }

  const tuiEntry = join(installed, "dist", "tui.js")
  const sidecarEntry = join(installed, "dist", "sidecar.js")
  const tuiSource = await readFile(tuiEntry, "utf8")
  const sidecarSource = await readFile(sidecarEntry, "utf8")
  if (/from\s+["']@opencode-ai\/plugin(?:\/[^"']*)?["']/u.test(tuiSource)) {
    throw new Error("Packed TUI bundle retained an OpenCode plugin SDK runtime import")
  }
  if (!tuiSource.includes("sidecar.js")) {
    throw new Error("Packed TUI bundle does not resolve its Electron sidecar beside dist/tui.js")
  }
  if (!tuiSource.includes('"electron"') && !tuiSource.includes("'electron'")) {
    throw new Error("Packed TUI bundle did not retain Electron as an external dependency")
  }
  if (!sidecarSource.includes('"electron"') && !sidecarSource.includes("'electron'")) {
    throw new Error("Packed Electron sidecar does not load the Electron runtime")
  }

  run("node", ["--check", join(installed, "dist", "controller-mcp.js")], application)
  run("node", ["--check", sidecarEntry], application)
  run(
    "node",
    [
      "--check",
      join(application, "node_modules", "chrome-devtools-mcp", "build", "src", "bin", "chrome-devtools-mcp.js"),
    ],
    application,
  )

  const controllerBin = join(
    application,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "opencode-browser-controller-mcp.cmd" : "opencode-browser-controller-mcp",
  )
  const controller = spawnSync(controllerBin, [], { cwd: application, encoding: "utf8" })
  if (controller.status === 0 || !controller.stderr.includes("OPENCODE_BROWSER_CONTROL_ENDPOINT is required")) {
    throw new Error(
      `Packed controller bin did not execute through its package-manager shim:\n${controller.stderr || controller.stdout}`,
    )
  }

  run(
    "bun",
    [
      "--eval",
      'const mod = await import("@neriousy/opencode-browser/tui"); if (mod.default?.id !== "opencode-browser" || typeof mod.default?.setup !== "function" || "tui" in mod.default) throw new Error("invalid V2 TUI module"); let rootFailed = false; try { await import("@neriousy/opencode-browser") } catch { rootFailed = true } if (!rootFailed) throw new Error("package root must not be exported")',
    ],
    application,
  )

  await runHostRuntimeSmoke(application)
} finally {
  await rm(temporary, { recursive: true, force: true })
}

async function runHostRuntimeSmoke(application: string) {
  const repository = process.env.OPENCODE_REPO ? resolve(process.env.OPENCODE_REPO) : resolve(root, "../opencode")
  const host = join(repository, "packages", "tui")
  const hostManifest = Bun.file(join(host, "package.json"))
  if (!(await hostManifest.exists())) {
    throw new Error(`OpenCode host checkout not found at ${repository}; set OPENCODE_REPO or use sibling ../opencode`)
  }

  const installed = join(application, "node_modules", "@neriousy", "opencode-browser")
  const probe = await Bun.build({
    entrypoints: [resolve(root, "scripts/host-runtime-probe.ts")],
    outdir: join(installed, "dist"),
    naming: "host-runtime-probe.js",
    target: "bun",
    format: "esm",
    plugins: [createSolidTransformPlugin()],
    external: [...tuiHostExternals],
  })
  if (!probe.success) throw new Error(probe.logs.map(String).join("\n"))

  const probeSource = await readFile(join(installed, "dist", "host-runtime-probe.js"), "utf8")
  for (const runtime of ["@opencode-ai/plugin/tui", "@opencode-ai/theme/tui"]) {
    if (!probeSource.includes(`from \"${runtime}\"`) && !probeSource.includes(`from '${runtime}'`)) {
      throw new Error(`Host runtime probe bundled ${runtime} instead of resolving the v2 host SDK`)
    }
  }

  const pluginUrl = pathToFileURL(join(installed, "dist", "tui.js")).href
  const probeUrl = pathToFileURL(join(installed, "dist", "host-runtime-probe.js")).href
  const source = `
    import { BaseRenderable } from "@opentui/core"
    import { createTestRenderer } from "@opentui/core/testing"
    import { runtimeModules as keymapRuntimeModules } from "@opentui/keymap/runtime-modules"
    import { ensureRuntimePluginSupport } from "@opentui/solid/runtime-plugin-support/configure"
    import { render, useTerminalDimensions } from "@opentui/solid"
    import { onMount } from "solid-js"

    ensureRuntimePluginSupport({ additional: keymapRuntimeModules })

    const plugin = await import(${JSON.stringify(pluginUrl)})
    if (
      plugin.default?.id !== "opencode-browser" ||
      typeof plugin.default?.setup !== "function" ||
      "tui" in plugin.default
    ) {
      throw new Error("OpenCode runtime could not import the packed TUI plugin")
    }

    const probe = await import(${JSON.stringify(probeUrl)})
    if (probe.runtimeIdentity.BaseRenderable !== BaseRenderable) {
      throw new Error("Plugin @opentui/core did not resolve to the OpenCode host runtime")
    }
    if (probe.runtimeIdentity.onMount !== onMount) {
      throw new Error("Plugin solid-js did not resolve to the OpenCode host runtime")
    }
    if (probe.runtimeIdentity.useTerminalDimensions !== useTerminalDimensions) {
      throw new Error("Plugin @opentui/solid did not resolve to the OpenCode host runtime")
    }
    if (typeof probe.runtimeIdentity.pluginDefine !== "function") {
      throw new Error("Plugin could not resolve the v2 OpenCode plugin SDK")
    }
    if (typeof probe.runtimeIdentity.resolveThemeDocument !== "function") {
      throw new Error("Plugin could not resolve the v2 OpenCode theme SDK")
    }

    const lifecycleListeners = new Set()
    const pages = []
    let nextPage = 1
    const createPage = (url, title) => {
      const stateListeners = new Set()
      const page = {
        targetId: "page-" + nextPage++,
        title,
        url,
        loading: false,
        closed: false,
        presentation: {
          async start() {},
          async stop() {},
        },
        onStateChange(listener) {
          stateListeners.add(listener)
          listener({
            targetId: this.targetId,
            title: this.title,
            url: this.url,
            loading: this.loading,
          })
          return () => stateListeners.delete(listener)
        },
        async setViewport() {},
        async goto(url) {
          this.url = url
          for (const listener of stateListeners) {
            listener({
              targetId: this.targetId,
              title: this.title,
              url: this.url,
              loading: this.loading,
            })
          }
        },
        async reload() {},
        async goBack() {
          return false
        },
        async goForward() {
          return false
        },
        async stop() {},
        async dispatchKeyEvent() {},
        async insertText() {},
        async dispatchMouseEvent() {},
        async close() {
          if (this.closed) return
          this.closed = true
          const index = pages.indexOf(this)
          if (index >= 0) pages.splice(index, 1)
          for (const listener of lifecycleListeners) listener({ type: "closed", page: this })
        },
      }
      return page
    }
    const page = createPage("https://example.com", "Example")
    pages.push(page)
    const browser = {
      pages,
      async newPage(options = {}) {
        const created = createPage(options.url ?? "about:blank", "New tab")
        pages.push(created)
        for (const listener of lifecycleListeners) listener({ type: "created", page: created })
        return created
      },
      onPageLifecycle(listener) {
        lifecycleListeners.add(listener)
        return () => lifecycleListeners.delete(listener)
      },
    }
    const slotSetup = await createTestRenderer({ width: 80, height: 24 })
    const tab = probe.createBrowserTabState()
    const session = probe.createBrowserSession(browser, page, page.url)
    const initialTabId = session.snapshot().selectedTabId
    const temporary = await session.newTab({ url: "https://temporary.example" })
    if (session.snapshot().selectedTabId !== temporary.tabId || temporary.page.targetId === page.targetId) {
      throw new Error("Packed BrowserSession did not select a newly created page")
    }
    if (temporary.page.url !== "https://temporary.example") {
      throw new Error("Packed BrowserSession did not forward the new page URL")
    }
    if (!(await session.closeTab(temporary.tabId)) || session.snapshot().selectedTabId !== initialTabId) {
      throw new Error("Packed BrowserSession did not reconcile a closed page")
    }
    const controller = probe.createBrowserTabController(tab, session, page.url)
    const layers = []
    let slotPushes = 0
    let slotPops = 0
    let surfaceRenders = 0
    const context = {
      renderer: slotSetup.renderer,
      theme: probe.createResolvedTheme(),
      keymap: {
        layer(input) {
          layers.push(input)
        },
        mode: {
          push(mode) {
            if (mode !== "opencode-browser") throw new Error("Unexpected v2 browser mode")
            slotPushes += 1
            return () => {
              slotPops += 1
            }
          },
        },
      },
      ui: {
        dialog: {
          clear() {},
          async prompt() {
            return undefined
          },
        },
        toast: { show() {} },
        router: {
          current() {
            return { type: "session", sessionID: "session-1" }
          },
        },
        tabs: {
          enabled: () => true,
          list: () => [{
            sessionID: "session-1",
            title: "Host session",
            active: true,
            busy: false,
            attention: false,
          }],
          focus: () => true,
        },
      },
    }
    tab.show()
    tab.hide()
    const slot = probe.createBrowserTabSlot(context, session, tab, controller, {
      renderSurface() {
        surfaceRenders += 1
        return null
      },
    })
    await render(() => slot({}), slotSetup.renderer)
    await slotSetup.flush()
    const frame = slotSetup.captureCharFrame()
    const topStrip = frame.split("\\n")[0] ?? ""
    if (!topStrip.includes("Host session") || !topStrip.includes("Example") || !topStrip.includes("＋")) {
      process.exitCode = 1
      throw new Error(
        "V2 app slot did not integrate the titled browser page with host session tabs: " + JSON.stringify(frame),
      )
    }
    if (layers.length !== 2) {
      process.exitCode = 1
      throw new Error("V2 app slot did not register its host keymap layers")
    }
    if (slotPushes !== 0) {
      process.exitCode = 1
      throw new Error("Inactive V2 browser slot pushed its host keymap mode")
    }
    if (surfaceRenders !== 0) {
      process.exitCode = 1
      throw new Error("Inactive V2 browser tab eagerly mounted its browser surface")
    }
    tab.show()
    await slotSetup.flush()
    if (slotPushes !== 1 || surfaceRenders !== 1) {
      process.exitCode = 1
      throw new Error("Active V2 browser tab did not mount one surface and push one host keymap mode")
    }
    tab.hide()
    await slotSetup.flush()
    if (slotPops !== 1) {
      process.exitCode = 1
      throw new Error("Hidden V2 browser tab did not pop its host keymap mode")
    }
    session.dispose()
    slotSetup.renderer.destroy()
  `
  run("bun", ["--eval", source], host)
}

async function installedVersion(packageName: string) {
  const manifest = JSON.parse(
    await readFile(join(root, "node_modules", ...packageName.split("/"), "package.json"), "utf8"),
  ) as { version?: string }
  if (!manifest.version) throw new Error(`Installed package ${packageName} has no version`)
  return manifest.version
}

function run(command: string, args: string[], cwd: string) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
