import {
  CONTROL_REQUEST_TIMEOUT_MS,
  decodeBrowserControlSuccessResponse,
  readControlError,
  type BrowserControlCommand,
  type BrowserControlStatus,
} from "./protocol.js"

export async function callBrowserControl(
  endpoint: string,
  token: string,
  command: BrowserControlCommand,
  fetchImplementation: typeof fetch = globalThis.fetch,
): Promise<BrowserControlStatus> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), CONTROL_REQUEST_TIMEOUT_MS)
  timeout.unref?.()

  try {
    const response = await fetchImplementation(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(command),
      signal: controller.signal,
    })
    const body = (await response.json()) as unknown
    if (!response.ok) throw new Error(readControlError(body, response.status))
    try {
      return decodeBrowserControlSuccessResponse(body)
    } catch {
      throw new Error("Control server returned an invalid response")
    }
  } finally {
    clearTimeout(timeout)
  }
}
