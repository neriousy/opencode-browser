import { chmod, readFile, rm } from "node:fs/promises"
import { createSolidTransformPlugin } from "@opentui/solid/bun-plugin"
import { spawnSync } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const outdir = resolve(root, "dist")
const tuiHostExternals = [
  "@opencode-ai/client",
  "@opencode-ai/plugin",
  "@opencode-ai/plugin/tui",
  "@opencode-ai/plugin/tui/context",
  "@opencode-ai/plugin/v1/tui",
  "@opencode-ai/sdk",
  "@opencode-ai/theme",
  "@opencode-ai/theme/tui",
  "@opentui/core",
  "@opentui/keymap",
  "@opentui/solid",
  "solid-js",
] as const

await rm(outdir, { recursive: true, force: true })

await build({
  entrypoints: [resolve(root, "src/tui.ts")],
  outdir,
  target: "bun",
  format: "esm",
  sourcemap: "linked",
  plugins: [createSolidTransformPlugin()],
  external: [...tuiHostExternals],
})

await build({
  entrypoints: [resolve(root, "src/controller-mcp.ts")],
  outdir,
  target: "node",
  format: "esm",
  sourcemap: "linked",
  packages: "external",
})

const declarations = spawnSync("bunx", ["--no-install", "tsc", "-p", resolve(root, "tsconfig.build.json")], {
  cwd: root,
  stdio: "inherit",
})
if (declarations.status !== 0) process.exit(declarations.status ?? 1)

const tui = await readFile(resolve(outdir, "tui.js"), "utf8")
if (tui.includes("@opentui/solid/jsx-dev-runtime") || tui.includes("@opentui/solid/jsx-runtime")) {
  throw new Error("dist/tui.js must be compiled with the Solid transform so reactive JSX is not evaluated eagerly")
}
if (/from\s+["']opentui-browser["']/u.test(tui)) {
  throw new Error("dist/tui.js must bundle opentui-browser")
}
for (const runtime of ["@opentui/core", "@opentui/solid", "solid-js"]) {
  if (!tui.includes(`from \"${runtime}\"`) && !tui.includes(`from '${runtime}'`)) {
    throw new Error(`dist/tui.js must keep ${runtime} external to share the OpenCode host runtime`)
  }
}
await chmod(resolve(outdir, "controller-mcp.js"), 0o755)

async function build(options: Parameters<typeof Bun.build>[0]) {
  const result = await Bun.build(options)
  if (result.success) return
  result.logs.forEach((log) => console.error(log))
  process.exit(1)
}
