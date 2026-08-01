import type { McpLocation } from "../mcp.js"

type LeaseRecord = {
  readonly retired: Promise<void>
  readonly takeoverNames: Set<string>
  reconcile: (name: string) => Promise<boolean>
  retire: (takeoverNames: ReadonlySet<string>) => void
  active: boolean
}

export interface McpRegistryLease {
  readonly takeoverNames: ReadonlySet<string>
  readonly current: () => boolean
  readonly settleLateRegistration: (name: string, remove: () => Promise<void>) => Promise<boolean>
  readonly settleLateRemoval: (name: string, definitive: boolean) => Promise<boolean>
  readonly retire: (takeoverNames: ReadonlySet<string>) => void
}

const leasesByClient = new WeakMap<object, Map<string, LeaseRecord>>()

export function acquireMcpRegistryLease(
  client: object,
  location: McpLocation,
  reconcile: (name: string) => Promise<boolean>,
): McpRegistryLease {
  const key = locationKey(location)
  let leases = leasesByClient.get(client)
  if (!leases) {
    leases = new Map()
    leasesByClient.set(client, leases)
  }

  const existing = leases.get(key)
  if (existing?.active) throw new Error("An opencode-browser MCP registry lease is already active for this location")
  const takeoverNames = new Set(existing?.takeoverNames ?? [])

  let resolveRetired!: () => void
  const record: LeaseRecord = {
    active: true,
    takeoverNames: new Set(takeoverNames),
    reconcile,
    retired: new Promise<void>((resolve) => {
      resolveRetired = resolve
    }),
    retire: (names: ReadonlySet<string>) => {
      if (!record.active) return
      record.takeoverNames.clear()
      for (const name of names) record.takeoverNames.add(name)
      record.active = false
      record.reconcile = async () => false
      resolveRetired()
    },
  }
  leases.set(key, record)

  return {
    takeoverNames,
    current: () => leases.get(key) === record && record.active,
    retire: record.retire,
    settleLateRegistration: async (name, remove) => {
      try {
        const settled = await settleLateRegistration(leases, key, record, name, remove)
        if (settled) record.takeoverNames.delete(name)
        return settled
      } catch {
        return false
      }
    },
    settleLateRemoval: async (name, definitive) => {
      const current = leases.get(key)
      if (current && current !== record && current.active) {
        const reconciled = await reconcileCurrent(current, name)
        if (reconciled) {
          record.takeoverNames.delete(name)
          return true
        }
        if (current.active) return false
      }
      if (definitive) {
        record.takeoverNames.delete(name)
        return true
      }
      return false
    },
  }
}

async function settleLateRegistration(
  leases: Map<string, LeaseRecord>,
  key: string,
  source: LeaseRecord,
  name: string,
  remove: () => Promise<void>,
): Promise<boolean> {
  const current = leases.get(key)
  if (current && current !== source && current.active) {
    if (await reconcileCurrent(current, name)) return true
    if (current.active) return false
  }

  await remove()

  // A replacement may have claimed and installed the fixed name while the
  // stale removal was in flight. Make the current lease the final writer.
  const replacement = leases.get(key)
  if (replacement && replacement !== source && replacement.active) {
    return reconcileCurrent(replacement, name)
  }
  return true
}

async function reconcileCurrent(current: LeaseRecord, name: string): Promise<boolean> {
  try {
    const reconciled = await current.reconcile(name)
    if (reconciled) return true
  } catch {
    // The current root owns recovery policy. Never delete its fixed name after
    // a failed reconciliation attempt from an obsolete root.
  }
  if (!current.active) await current.retired
  return false
}

function locationKey(location: McpLocation): string {
  return `${location.directory}\0${location.workspaceID ?? ""}`
}
