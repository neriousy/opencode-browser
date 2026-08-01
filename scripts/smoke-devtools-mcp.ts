import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { Schema } from "effect"
import { ElectronBrowser, type ElectronPage } from "opentui-browser"
import { createServer } from "node:http"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const devtoolsMcpEntry = require.resolve("chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js")

const McpTextContent = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
})
const McpContent = Schema.Array(Schema.Unknown)
const decodeMcpContent = Schema.decodeUnknownSync(McpContent)
const isMcpTextContent = Schema.is(McpTextContent)

const marker = `opencode-browser-mcp-${crypto.randomUUID()}`
const server = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
  response.end(
    `<!doctype html><title>OpenCode Browser MCP Smoke</title><script>globalThis.__mcpMarker=${JSON.stringify(marker)}</script>`,
  )
})

await new Promise<void>((resolve, reject) => {
  server.once("error", reject)
  server.listen(0, "127.0.0.1", resolve)
})

const address = server.address()
if (!address || typeof address === "string") throw new Error("Smoke server did not bind a TCP port")
const pageUrl = `http://127.0.0.1:${address.port}/shared-page`

const browser = await ElectronBrowser.launch()
let client: Client | undefined

try {
  const page = await browser.newPage({ url: pageUrl })
  await waitForPage(page, pageUrl)
  const transport = new StdioClientTransport({
    command: process.env.OPENCODE_BROWSER_NODE_COMMAND ?? "node",
    args: [
      devtoolsMcpEntry,
      `--wsEndpoint=${browser.webSocketEndpoint}`,
      "--experimentalPageIdRouting",
      "--no-usage-statistics",
      "--no-performance-crux",
    ],
    stderr: "pipe",
  })
  let stderr = ""
  transport.stderr?.on("data", (chunk) => {
    stderr += String(chunk)
  })

  client = new Client({ name: "opencode-browser-smoke", version: "0.4.0" })
  await client.connect(transport)

  const listedTools = await client.listTools()
  for (const required of ["list_pages", "evaluate_script"]) {
    if (!listedTools.tools.some((tool) => tool.name === required)) {
      throw new Error(`chrome-devtools-mcp did not expose ${required}\n${stderr}`)
    }
  }

  const pages = await client.callTool({ name: "list_pages", arguments: {} })
  const pagesText = textContent(pages.content)
  const pageId = findPageId(pagesText, pageUrl)
  if (pageId === undefined) {
    throw new Error(`Shared page ${pageUrl} was not returned by list_pages:\n${pagesText}\n${stderr}`)
  }

  const evaluated = await client.callTool({
    name: "evaluate_script",
    arguments: {
      pageId,
      function: "() => ({ marker: globalThis.__mcpMarker, title: document.title, url: location.href })",
    },
  })
  if (evaluated.isError) throw new Error(textContent(evaluated.content))
  const evaluationText = textContent(evaluated.content)
  if (!evaluationText.includes(marker) || !evaluationText.includes(pageUrl)) {
    throw new Error(`DevTools evaluated the wrong page:\n${evaluationText}`)
  }

  console.log(
    JSON.stringify({
      chromeDevtoolsMcp: "1.6.0",
      pageId,
      targetId: page.targetId,
      url: pageUrl,
      marker,
    }),
  )
} finally {
  await client?.close().catch(() => {})
  await browser.close()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

function waitForPage(page: ElectronPage, expectedUrl: string, timeoutMs = 10_000): Promise<void> {
  if (page.url === expectedUrl && !page.loading) return Promise.resolve()
  return new Promise((resolve, reject) => {
    let settled = false
    let unsubscribe = () => {}
    const finish = (operation: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribe()
      operation()
    }
    const timer = setTimeout(
      () =>
        finish(() => reject(new Error(`Electron page did not finish loading ${expectedUrl} within ${timeoutMs}ms`))),
      timeoutMs,
    )
    unsubscribe = page.onStateChange((state) => {
      if (state.url === expectedUrl && !state.loading) finish(resolve)
    })
    if (settled) unsubscribe()
  })
}

function textContent(content: unknown) {
  let items: ReadonlyArray<unknown>
  try {
    items = decodeMcpContent(content)
  } catch {
    return ""
  }
  return items
    .filter(isMcpTextContent)
    .map((item) => item.text)
    .join("\n")
}

function findPageId(output: string, url: string) {
  for (const line of output.split("\n")) {
    if (!line.includes(url)) continue
    const match = line.match(/^\s*(\d+):/)
    if (match) return Number(match[1])
  }
}
