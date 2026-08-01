import { describe, expect, test } from "bun:test"
import { createConnection, type Socket } from "node:net"
import {
  MAX_CONTROL_URL_LENGTH,
  MAX_CONTROL_REQUEST_ID_LENGTH,
  callBrowserControl,
  parseBrowserControlCommand,
  startBrowserControlServer,
  type BrowserControlStatus,
} from "../src/control.js"
import { MAX_CONTROL_TAB_ID_LENGTH } from "../src/control/protocol.js"

function status(visible = false): BrowserControlStatus {
  return {
    visible,
    tabId: "tab-1",
    targetId: "target-1",
    currentUrl: "data:text/html,OpenCode%20Browser#opencode-browser",
    expectedUrl: "data:text/html,OpenCode%20Browser#opencode-browser",
    tabs: [
      {
        tabId: "tab-1",
        targetId: "target-1",
        title: "OpenCode Browser",
        url: "data:text/html,OpenCode%20Browser#opencode-browser",
        loading: false,
        selected: true,
      },
    ],
  }
}

describe("browser control server", () => {
  test("requires its bearer token and does not expose it in errors", async () => {
    const server = await startBrowserControlServer(
      {
        show: () => status(true),
        open: () => status(true),
        hide: () => status(),
        status,
      },
      { token: "secret-token" },
    )

    try {
      const missing = await fetch(server.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command: "status" }),
      })
      const wrong = await fetch(server.endpoint, {
        method: "POST",
        headers: { authorization: "Bearer wrong", "content-type": "application/json" },
        body: JSON.stringify({ command: "status" }),
      })

      expect(missing.status).toBe(401)
      expect(wrong.status).toBe(401)
      expect(await wrong.text()).not.toContain("secret-token")
      expect(new URL(server.endpoint).hostname).toBe("127.0.0.1")
    } finally {
      await server.close()
    }
  })

  test("dispatches visibility, navigation, and tracked-tab lifecycle commands", async () => {
    const calls: string[] = []
    const server = await startBrowserControlServer(
      {
        show() {
          calls.push("show")
          return status(true)
        },
        open(url) {
          calls.push(`open:${url}`)
          return { ...status(true), expectedUrl: url }
        },
        newTab(url) {
          calls.push(`new_tab:${url ?? "default"}`)
          return status(true)
        },
        selectTab(tabId) {
          calls.push(`select_tab:${tabId}`)
          return status(true)
        },
        closeTab(tabId) {
          calls.push(`close_tab:${tabId ?? "selected"}`)
          return status(true)
        },
        hide() {
          calls.push("hide")
          return status()
        },
        status() {
          calls.push("status")
          return status()
        },
      },
      { token: "secret-token" },
    )

    try {
      expect((await callBrowserControl(server.endpoint, server.token, { command: "show" })).visible).toBe(true)
      expect(
        (
          await callBrowserControl(server.endpoint, server.token, {
            command: "open",
            url: "https://example.test",
          })
        ).expectedUrl,
      ).toBe("https://example.test")
      await callBrowserControl(server.endpoint, server.token, {
        command: "new_tab",
        url: "https://second.example.test",
      })
      await callBrowserControl(server.endpoint, server.token, { command: "new_tab" })
      expect((await callBrowserControl(server.endpoint, server.token, { command: "list_tabs" })).tabs).toHaveLength(1)
      await callBrowserControl(server.endpoint, server.token, { command: "select_tab", tabId: "tab-2" })
      await callBrowserControl(server.endpoint, server.token, { command: "close_tab", tabId: "tab-2" })
      await callBrowserControl(server.endpoint, server.token, { command: "close_tab" })
      expect((await callBrowserControl(server.endpoint, server.token, { command: "hide" })).visible).toBe(false)
      expect(await callBrowserControl(server.endpoint, server.token, { command: "status" })).toMatchObject({
        tabId: "tab-1",
        targetId: "target-1",
      })
      expect(calls).toEqual([
        "show",
        "open:https://example.test",
        "new_tab:https://second.example.test",
        "new_tab:default",
        "status",
        "select_tab:tab-2",
        "close_tab:tab-2",
        "close_tab:selected",
        "hide",
        "status",
      ])
    } finally {
      await server.close()
    }
  })

  test("bounds request bodies and URL arguments", async () => {
    const server = await startBrowserControlServer(
      {
        show: () => status(true),
        open: () => status(true),
        hide: () => status(),
        status,
      },
      { token: "secret-token", maxBodyBytes: 8 * 1024 },
    )

    try {
      const oversized = await fetch(server.endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        body: JSON.stringify({ command: "status", padding: "x".repeat(9 * 1024) }),
      })
      const longUrl = await fetch(server.endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        body: JSON.stringify({ command: "open", url: "x".repeat(MAX_CONTROL_URL_LENGTH + 1) }),
      })

      expect(oversized.status).toBe(413)
      expect(longUrl.status).toBe(400)
    } finally {
      await server.close()
    }
  })

  test("validates lifecycle URLs and logical tab IDs before dispatch", () => {
    expect(() => parseBrowserControlCommand('{"command":"new_tab","url":""}')).toThrow("new_tab requires a URL")
    expect(() =>
      parseBrowserControlCommand(JSON.stringify({ command: "new_tab", url: "x".repeat(MAX_CONTROL_URL_LENGTH + 1) })),
    ).toThrow("Browser URL is too long")
    expect(() => parseBrowserControlCommand('{"command":"select_tab"}')).toThrow("tabId must be a non-empty string")
    expect(() => parseBrowserControlCommand('{"command":"close_tab","tabId":""}')).toThrow(
      "tabId must be a non-empty string",
    )
    expect(() =>
      parseBrowserControlCommand(
        JSON.stringify({ command: "select_tab", tabId: "x".repeat(MAX_CONTROL_TAB_ID_LENGTH + 1) }),
      ),
    ).toThrow("tabId is too long")
    expect(() =>
      parseBrowserControlCommand(
        JSON.stringify({ command: "new_tab", requestId: "x".repeat(MAX_CONTROL_REQUEST_ID_LENGTH + 1) }),
      ),
    ).toThrow("requestId is too long")

    expect(parseBrowserControlCommand('{"command":"new_tab"}')).toEqual({ command: "new_tab" })
    expect(parseBrowserControlCommand('{"command":"new_tab","requestId":"new-1"}')).toEqual({
      command: "new_tab",
      requestId: "new-1",
    })
    expect(parseBrowserControlCommand('{"command":"close_tab"}')).toEqual({ command: "close_tab" })
  })

  test("maps malformed command schema failures to stable HTTP errors", () => {
    expect(() => parseBrowserControlCommand("not-json")).toThrow("Control request must be valid JSON")
    expect(() => parseBrowserControlCommand("null")).toThrow("Control command is required")
    expect(() => parseBrowserControlCommand('{"command":"open","url":42}')).toThrow("open requires a URL")
    expect(() => parseBrowserControlCommand('{"command":"new_tab","requestId":42}')).toThrow(
      "requestId must be a non-empty string",
    )
    expect(() => parseBrowserControlCommand('{"command":"close_tab","tabId":42}')).toThrow(
      "tabId must be a non-empty string",
    )
  })

  test("deduplicates timed-out new_tab retries by caller requestId", async () => {
    let calls = 0
    let resolveTab: ((value: BrowserControlStatus) => void) | undefined
    let started: (() => void) | undefined
    const didStart = new Promise<void>((resolve) => {
      started = resolve
    })
    const pending = new Promise<BrowserControlStatus>((resolve) => {
      resolveTab = resolve
    })
    const server = await startBrowserControlServer(
      {
        show: () => status(true),
        open: () => status(true),
        newTab() {
          calls += 1
          started?.()
          return pending
        },
        hide: () => status(),
        status,
      },
      { token: "secret-token", requestTimeoutMs: 20 },
    )
    const command = { command: "new_tab", requestId: "agent-new-1", url: "https://example.test" } as const

    try {
      const first = callBrowserControl(server.endpoint, server.token, command)
      await didStart
      await expect(first).rejects.toThrow()

      const retry = callBrowserControl(server.endpoint, server.token, command)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(calls).toBe(1)
      resolveTab?.(status(true))
      expect((await retry).visible).toBe(true)
      expect((await callBrowserControl(server.endpoint, server.token, command)).visible).toBe(true)
      expect(calls).toBe(1)

      await expect(
        callBrowserControl(server.endpoint, server.token, {
          ...command,
          url: "https://different.example.test",
        }),
      ).rejects.toThrow("requestId was already used")
      expect(calls).toBe(1)
    } finally {
      resolveTab?.(status(true))
      await server.close()
    }
  })

  test("invalidates deduplicated new-tab results when the browser generation changes", async () => {
    let generation = 1
    let calls = 0
    const server = await startBrowserControlServer(
      {
        show: () => status(true),
        open: () => status(true),
        newTab() {
          calls += 1
          const current = status(true)
          return { ...current, tabId: `tab-${generation}`, targetId: `target-${generation}` }
        },
        hide: () => status(),
        status,
      },
      { token: "secret-token" },
    )
    const command = { command: "new_tab", requestId: "agent-new-generation" } as const

    try {
      expect(await callBrowserControl(server.endpoint, server.token, command)).toMatchObject({
        tabId: "tab-1",
        targetId: "target-1",
      })
      generation = 2
      expect(await callBrowserControl(server.endpoint, server.token, command)).toMatchObject({
        tabId: "tab-1",
        targetId: "target-1",
      })

      server.resetRequestCache!()

      expect(await callBrowserControl(server.endpoint, server.token, command)).toMatchObject({
        tabId: "tab-2",
        targetId: "target-2",
      })
      expect(calls).toBe(2)
    } finally {
      await server.close()
    }
  })

  test("rejects malformed tracked-tab state returned by the controller", async () => {
    const malformed = {
      ...status(),
      tabs: [{ ...status().tabs[0], selected: "yes" }],
    }
    const fetchImplementation = async () => Response.json({ ok: true, result: malformed })

    await expect(
      callBrowserControl(
        "http://127.0.0.1:1234/control",
        "secret-token",
        { command: "status" },
        fetchImplementation as unknown as typeof fetch,
      ),
    ).rejects.toThrow("invalid response")
  })

  test("rejects target-only status payloads missing stable tab identity", async () => {
    const targetOnly = { ...status() } as Record<string, unknown>
    delete targetOnly.tabId
    const fetchImplementation = async () => Response.json({ ok: true, result: targetOnly })

    await expect(
      callBrowserControl(
        "http://127.0.0.1:1234/control",
        "secret-token",
        { command: "status" },
        fetchImplementation as unknown as typeof fetch,
      ),
    ).rejects.toThrow("invalid response")
  })

  test("rejects malformed success envelopes before exposing controller state", async () => {
    const fetchImplementation = async () => Response.json({ ok: "yes", result: status() })

    await expect(
      callBrowserControl(
        "http://127.0.0.1:1234/control",
        "secret-token",
        { command: "status" },
        fetchImplementation as unknown as typeof fetch,
      ),
    ).rejects.toThrow("invalid response")
  })

  test("rejects unknown commands", async () => {
    const server = await startBrowserControlServer(
      {
        show: () => status(true),
        open: () => status(true),
        hide: () => status(),
        status,
      },
      { token: "secret-token" },
    )

    try {
      const response = await fetch(server.endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        body: JSON.stringify({ command: "destroy" }),
      })
      expect(response.status).toBe(400)
    } finally {
      await server.close()
    }
  })

  test("does not admit a raw request beyond the pre-request connection cap", async () => {
    let calls = 0
    const server = await startBrowserControlServer(
      {
        show: () => status(true),
        open: () => status(true),
        hide: () => status(),
        status() {
          calls += 1
          return status()
        },
      },
      { token: "secret-token", maxConnections: 1 },
    )
    const port = Number(new URL(server.endpoint).port)
    const first = await connectSocket(port)
    await new Promise<void>((resolve) => setImmediate(resolve))
    const second = await connectSocket(port)

    try {
      second.write(
        "POST /control HTTP/1.1\r\n" +
          "Host: 127.0.0.1\r\n" +
          "Authorization: Bearer secret-token\r\n" +
          "Content-Type: application/json\r\n" +
          "Content-Length: 20\r\n\r\n" +
          '{"command":"status"}',
      )
      expect(await rawSocketOutcome(second, 100)).not.toBe("response")
      expect(calls).toBe(0)
      expect(first.destroyed).toBe(false)
    } finally {
      first.destroy()
      second.destroy()
      await server.close()
    }
  })
})

function connectSocket(port: number) {
  const socket = createConnection({ host: "127.0.0.1", port })
  return new Promise<Socket>((resolve, reject) => {
    socket.once("connect", () => resolve(socket))
    socket.once("error", reject)
  })
}

async function rawSocketOutcome(socket: Socket, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<"closed" | "pending" | "response">((resolve) => {
      socket.once("data", () => resolve("response"))
      socket.once("close", () => resolve("closed"))
      socket.once("error", () => resolve("closed"))
      timer = setTimeout(() => resolve("pending"), timeoutMs)
    })
  } finally {
    if (timer) clearTimeout(timer)
  }
}
