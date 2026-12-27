import {
  HOST_WORKSPACE_VIEW_KEY,
  REMOTE_GROUP_EXPANSION_KEY,
  parseExpansionRecord,
  parseHostGroupExpansion,
  planRemoteGroupExpansion,
} from '../client-data/remote-group-expansion.ts'
import { documentVisibility, type VisibilitySource } from '../client-data/remote-status.ts'
import { probeClientConfigRole } from './remote-share-register.ts'

const CHECK_INTERVAL_MS = 1_000

const ROW_SELECTOR = '[role="treeitem"][data-row-key^="workspace:zr~"]'
const ROW_KEY_PREFIX = 'workspace:'

interface RowElement {
  getAttribute(name: string): string | null
  click(): void
}

interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

interface DocumentLike {
  querySelectorAll(selectors: string): Iterable<Element>
}

interface RowHandle {
  key: string
  expanded: boolean
  click(): void
}

export interface RemoteGroupExpansionKeeperOptions {
  /** Both storage reads and writes. Default: the page's localStorage; a
   * broken or absent one makes every tick a no-op. */
  storage?: StorageLike
  /** The role probe. Default: the shared cached client-config probe. */
  probeRole?: () => Promise<'host' | 'client' | 'peer' | undefined>
  /** The sidebar's server group rows. Default: the real DOM query — rows
   * without a readable `aria-expanded` are skipped. Tests inject fake rows
   * with click recorders. */
  queryRows?: () => RowHandle[]
  /** The re-check interval; default 1000ms. */
  intervalMs?: number
  /** Visibility source used to pause the 1s timer while hidden; default documentVisibility. */
  visibility?: VisibilitySource
}

/**
 * Start the keeper loop. Returns the disposer (interval) the mounting
 * effect calls on teardown.
 */
export function startRemoteGroupExpansionKeeper(options: RemoteGroupExpansionKeeperOptions = {}): () => void {
  const readStorage = (): StorageLike | undefined => {
    const storage = options.storage ?? (globalThis as { localStorage?: StorageLike | null }).localStorage
    return storage !== null && storage !== undefined && typeof storage.getItem === 'function' && typeof storage.setItem === 'function'
      ? storage
      : undefined
  }
  const probeRole = options.probeRole ?? probeClientConfigRole
  const queryRows = options.queryRows ?? (() => {
    const doc = (globalThis as { document?: DocumentLike }).document
    if (doc === undefined) return []
    const out: RowHandle[] = []
    for (const el of doc.querySelectorAll(ROW_SELECTOR)) {
      const row = el as unknown as RowElement
      const rowKey = row.getAttribute('data-row-key')
      const expanded = row.getAttribute('aria-expanded')
      if (rowKey === null || expanded === null) continue
      out.push({ key: rowKey.slice(ROW_KEY_PREFIX.length), expanded: expanded === 'true', click: () => row.click() })
    }
    return out
  })

  const visibility = options.visibility ?? documentVisibility
  const intervalMs = options.intervalMs ?? CHECK_INTERVAL_MS
  let role: 'host' | 'client' | 'peer' | undefined
  const clickedOnce = new Set<string>()
  let inFlight = false
  let disposed = false
  let timer: ReturnType<typeof setInterval> | undefined
  let offVisibility: (() => void) | undefined

  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    stopTimer()
    if (offVisibility !== undefined) {
      offVisibility()
      offVisibility = undefined
    }
  }

  // T66: a storage write/read can throw (a private-mode quota, a poisoned
  const readKey = (storage: StorageLike, key: string): string | null => {
    try {
      return storage.getItem(key)
    } catch {
      return null
    }
  }
  const writeKey = (storage: StorageLike, key: string, value: string): void => {
    try {
      storage.setItem(key, value)
    } catch {
    }
  }

  const tick = async (): Promise<void> => {
    if (disposed) return
    if (role === undefined) {
      const answer = await probeRole()
      if (disposed) return
      if (answer !== undefined) role = answer
    }
    if (role === 'host') {
      dispose()
      return
    }
    if (role !== 'client' && role !== 'peer') return
    if (!visibility.visible()) return
    const storage = readStorage()
    if (storage === undefined) return
    const hostRecord = parseHostGroupExpansion(readKey(storage, HOST_WORKSPACE_VIEW_KEY))
    const pluginRecord = parseExpansionRecord(readKey(storage, REMOTE_GROUP_EXPANSION_KEY))
    const rowHandles = queryRows()
    const presentKeys = new Set(rowHandles.map((handle) => handle.key))
    for (const key of [...clickedOnce]) {
      if (!presentKeys.has(key)) clickedOnce.delete(key)
    }
    const plan = planRemoteGroupExpansion({
      hostRecord,
      pluginRecord,
      rows: rowHandles.map(({ key, expanded }) => ({ key, expanded })),
    })
    const nextRecordJson = JSON.stringify(plan.record)
    if (nextRecordJson !== JSON.stringify(pluginRecord)) {
      writeKey(storage, REMOTE_GROUP_EXPANSION_KEY, nextRecordJson)
    }
    for (const key of plan.clicks) {
      if (clickedOnce.has(key)) continue
      clickedOnce.add(key)
      rowHandles.find((candidate) => candidate.key === key)?.click()
    }
  }
  const tickOnce = (): void => {
    if (disposed || inFlight) return
    inFlight = true
    void tick().finally(() => { inFlight = false })
  }

  const startTimer = (): void => {
    if (disposed || timer !== undefined) return
    timer = setInterval(() => { tickOnce() }, intervalMs)
  }

  const onVisibility = (): void => {
    if (disposed) return
    if (visibility.visible()) {
      tickOnce()
      startTimer()
    } else {
      stopTimer()
    }
  }

  offVisibility = visibility.subscribe(onVisibility)
  if (visibility.visible()) {
    tickOnce()
    startTimer()
  }
  return dispose
}

/**
 * Mount the keeper as one page-lifetime effect, beside the current-session
 * reporter (T62): before the desktop-shell gate in apply(), same client-role
 * probe, same 1s cadence — its own timer, its own file.
 */
export function mountRemoteGroupExpansionKeeper(ctx: { effect(fn: () => () => void, name: string): void }, options: RemoteGroupExpansionKeeperOptions = {}): void {
  ctx.effect(() => startRemoteGroupExpansionKeeper(options), 'dsh-zen-remote: remote group expansion keeper')
}
