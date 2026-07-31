import { describe, expect, test } from "bun:test"
import { createConnection, type Socket } from "node:net"
import {
  MAX_CONTROL_URL_LENGTH,
  callBrowserControl,
  startBrowserControlServer,
  type BrowserControlStatus,
} from "../src/control.js"

function status(visible = false): BrowserControlStatus {
  return {
    visible,
    pageTargetId: "target-1",
    currentUrl: "data:text/html,OpenCode%20Browser#opencode-browser",
    expectedUrl: "data:text/html,OpenCode%20Browser#opencode-browser",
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

  test("dispatches show, open, hide, and status", async () => {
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
      expect((await callBrowserControl(server.endpoint, server.token, { command: "hide" })).visible).toBe(false)
      expect((await callBrowserControl(server.endpoint, server.token, { command: "status" })).pageTargetId).toBe(
        "target-1",
      )
      expect(calls).toEqual(["show", "open:https://example.test", "hide", "status"])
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
