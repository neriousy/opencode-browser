import { chmod, readFile, rm } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const outdir = resolve(root, "dist")

await rm(outdir, { recursive: true, force: true })

await build({
  entrypoints: [resolve(root, "src/tui.ts")],
  outdir,
  target: "bun",
  format: "esm",
  sourcemap: "linked",
  external: [
    "@opencode-ai/plugin",
    "@opencode-ai/plugin/tui",
    "@opentui/core",
    "@opentui/keymap",
    "@opentui/solid",
    "solid-js",
  ],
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
if (/from\s+["']opentui-browser["']/u.test(tui)) {
  throw new Error("dist/tui.js must bundle opentui-browser")
}
await chmod(resolve(outdir, "controller-mcp.js"), 0o755)

async function build(options: Parameters<typeof Bun.build>[0]) {
  const result = await Bun.build(options)
  if (result.success) return
  result.logs.forEach((log) => console.error(log))
  process.exit(1)
}
