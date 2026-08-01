import { HttpControlError, type BrowserControlCommand, type BrowserControlStatus } from "./protocol.js"

const MAX_DEDUPLICATED_NEW_TAB_REQUESTS = 128
const DEDUPLICATED_NEW_TAB_TTL_MS = 60_000

export type BrowserControlHandlers = {
  show: () => BrowserControlStatus | Promise<BrowserControlStatus>
  open: (url: string) => BrowserControlStatus | Promise<BrowserControlStatus>
  newTab?: (url?: string) => BrowserControlStatus | Promise<BrowserControlStatus>
  selectTab?: (tabId: string) => BrowserControlStatus | Promise<BrowserControlStatus>
  closeTab?: (tabId?: string) => BrowserControlStatus | Promise<BrowserControlStatus>
  hide: () => BrowserControlStatus | Promise<BrowserControlStatus>
  status: () => BrowserControlStatus | Promise<BrowserControlStatus>
}

type DeduplicatedRequest = {
  readonly signature: string
  readonly operation: Promise<BrowserControlStatus>
  settledAt?: number
}

/** Owns bounded new-tab idempotency state for one control server. */
export function createBrowserControlExecutor(handlers: BrowserControlHandlers) {
  const newTabs = new Map<string, DeduplicatedRequest>()

  const prune = () => {
    const expiredBefore = Date.now() - DEDUPLICATED_NEW_TAB_TTL_MS
    for (const [id, entry] of newTabs) {
      if (entry.settledAt !== undefined && entry.settledAt <= expiredBefore) newTabs.delete(id)
    }
    if (newTabs.size < MAX_DEDUPLICATED_NEW_TAB_REQUESTS) return
    for (const [id, entry] of newTabs) {
      if (entry.settledAt === undefined) continue
      newTabs.delete(id)
      if (newTabs.size < MAX_DEDUPLICATED_NEW_TAB_REQUESTS) return
    }
  }

  const execute = (command: BrowserControlCommand): BrowserControlStatus | Promise<BrowserControlStatus> => {
    if (command.command !== "new_tab" || command.requestId === undefined) {
      return executeBrowserControlCommand(handlers, command)
    }

    const signature = command.url ?? ""
    const existing = newTabs.get(command.requestId)
    if (existing) {
      if (existing.signature !== signature) {
        throw new HttpControlError(409, "new_tab requestId was already used with different arguments")
      }
      return existing.operation
    }

    prune()
    if (newTabs.size >= MAX_DEDUPLICATED_NEW_TAB_REQUESTS) {
      throw new HttpControlError(503, "Too many in-flight new_tab requests")
    }

    let operation: Promise<BrowserControlStatus>
    try {
      operation = Promise.resolve(executeBrowserControlCommand(handlers, command))
    } catch (error) {
      operation = Promise.reject(error)
    }
    const entry: DeduplicatedRequest = { signature, operation }
    newTabs.set(command.requestId, entry)
    void operation.then(
      () => {
        entry.settledAt = Date.now()
      },
      () => {
        entry.settledAt = Date.now()
      },
    )
    return operation
  }

  return { execute, clear: () => newTabs.clear() }
}

export function executeBrowserControlCommand(
  handlers: BrowserControlHandlers,
  command: BrowserControlCommand,
): BrowserControlStatus | Promise<BrowserControlStatus> {
  if (command.command === "show") return handlers.show()
  if (command.command === "open") return handlers.open(command.url)
  if (command.command === "new_tab") {
    if (!handlers.newTab) throw new Error("new_tab is unavailable")
    return handlers.newTab(command.url)
  }
  if (command.command === "select_tab") {
    if (!handlers.selectTab) throw new Error("select_tab is unavailable")
    return handlers.selectTab(command.tabId)
  }
  if (command.command === "close_tab") {
    if (!handlers.closeTab) throw new Error("close_tab is unavailable")
    return handlers.closeTab(command.tabId)
  }
  if (command.command === "list_tabs") return handlers.status()
  if (command.command === "hide") return handlers.hide()
  return handlers.status()
}
