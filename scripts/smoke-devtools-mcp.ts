import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { ChromiumBrowser } from "opentui-browser"
import { createServer } from "node:http"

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

const browser = await ChromiumBrowser.launch()
let client: Client | undefined

try {
  const page = await browser.newPage({ url: pageUrl })
  const transport = new StdioClientTransport({
    command: "npx",
    args: [
      "-y",
      "chrome-devtools-mcp@1.6.0",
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

  client = new Client({ name: "opencode-browser-smoke", version: "0.1.0" })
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

function textContent(content: unknown) {
  if (!Array.isArray(content)) return ""
  return content
    .filter((item): item is { type: "text"; text: string } => {
      return !!item && typeof item === "object" && item.type === "text" && typeof item.text === "string"
    })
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
