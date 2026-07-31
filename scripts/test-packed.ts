import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const temporary = await mkdtemp(join(tmpdir(), "opencode-browser-packed-"))

try {
  const packed = spawnSync("npm", ["pack", root, "--pack-destination", temporary, "--ignore-scripts", "--json"], {
    cwd: root,
    encoding: "utf8",
  })
  if (packed.status !== 0) throw new Error(packed.stderr || packed.stdout || "npm pack failed")
  const packResult = JSON.parse(packed.stdout) as Array<{ filename?: string }>
  const filename = packResult[0]?.filename
  if (!filename) throw new Error("npm pack did not report a tarball")

  const application = join(temporary, "application")
  await mkdir(application)
  await Bun.write(
    join(application, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: {
        "@neriousy/opencode-browser": `file:${join(temporary, filename)}`,
        "@opencode-ai/plugin": "1.18.10",
        "@opentui/core": "0.4.5",
        "@opentui/keymap": "0.4.5",
        "@opentui/solid": "0.4.5",
        "solid-js": "1.9.12",
      },
    }),
  )
  run("bun", ["install"], application)

  const manifest = JSON.parse(
    await readFile(join(application, "node_modules", "@neriousy", "opencode-browser", "package.json"), "utf8"),
  ) as {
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

  run(
    "node",
    ["--check", join(application, "node_modules", "@neriousy", "opencode-browser", "dist", "controller-mcp.js")],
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
      'const mod = await import("@neriousy/opencode-browser/tui"); if (mod.default?.id !== "opencode-browser" || typeof mod.default?.tui !== "function") throw new Error("invalid TUI module"); let rootFailed = false; try { await import("@neriousy/opencode-browser") } catch { rootFailed = true } if (!rootFailed) throw new Error("package root must not be exported")',
    ],
    application,
  )

  await runHostRuntimeSmoke(application)
} finally {
  await rm(temporary, { recursive: true, force: true })
}

async function runHostRuntimeSmoke(application: string) {
  const repository = process.env.OPENCODE_REPO ? resolve(process.env.OPENCODE_REPO) : resolve(root, "../opencode")
  const host = join(repository, "packages", "opencode")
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
    external: [
      "@opencode-ai/plugin",
      "@opencode-ai/plugin/tui",
      "@opentui/core",
      "@opentui/keymap",
      "@opentui/solid",
      "solid-js",
    ],
  })
  if (!probe.success) throw new Error(probe.logs.map(String).join("\n"))

  const pluginUrl = pathToFileURL(join(installed, "dist", "tui.js")).href
  const probeUrl = pathToFileURL(join(installed, "dist", "host-runtime-probe.js")).href
  const source = `
    import { BaseRenderable } from "@opentui/core"
    import { createTestRenderer } from "@opentui/core/testing"
    import { runtimeModules as keymapRuntimeModules } from "@opentui/keymap/runtime-modules"
    import { ensureRuntimePluginSupport } from "@opentui/solid/runtime-plugin-support/configure"
    import { createRoot, onMount } from "solid-js"

    ensureRuntimePluginSupport({ additional: keymapRuntimeModules })

    const plugin = await import(${JSON.stringify(pluginUrl)})
    if (plugin.default?.id !== "opencode-browser" || typeof plugin.default?.tui !== "function") {
      throw new Error("OpenCode runtime could not import the packed TUI plugin")
    }

    const probe = await import(${JSON.stringify(probeUrl)})
    if (probe.runtimeIdentity.BaseRenderable !== BaseRenderable) {
      throw new Error("Plugin @opentui/core did not resolve to the OpenCode host runtime")
    }
    if (probe.runtimeIdentity.onMount !== onMount) {
      throw new Error("Plugin solid-js did not resolve to the OpenCode host runtime")
    }

    const setup = await createTestRenderer({ width: 80, height: 24 })
    let pushes = 0
    let pops = 0
    const api = {
      renderer: setup.renderer,
      theme: {
        current: {
          borderSubtle: "#666666",
          borderActive: "#ffffff",
          primary: "#00ffff",
        },
      },
      mode: {
        push(mode) {
          if (mode !== "opencode-browser") throw new Error("Unexpected browser mode")
          pushes += 1
          return () => {
            pops += 1
          }
        },
      },
      ui: {
        toast() {},
      },
    }
    const page = {
      async startScreencast() {},
      async stopScreencast() {},
      async setViewport() {},
      async goto() {
        return { frameId: "frame" }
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
      async close() {},
    }
    const route = probe.createBrowserRoute(api, page)
    let view
    let dispose
    createRoot((rootDispose) => {
      dispose = rootDispose
      view = route()
    })
    await Promise.resolve()
    if (!(view instanceof BaseRenderable)) {
      throw new Error("Browser route did not create a host-compatible renderable")
    }
    if (pushes !== 1) throw new Error("Browser route onMount did not run in the host Solid owner")
    dispose()
    await Promise.resolve()
    if (pops !== 1) throw new Error("Browser route onCleanup did not run in the host Solid owner")
    setup.renderer.destroy()
  `
  run("bun", ["--eval", source], host)
}

function run(command: string, args: string[], cwd: string) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
