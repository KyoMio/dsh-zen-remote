import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { isVirtual } from './virtual-id.js'
import { ensureSharesMigrated, readStateFile, STATE_FILE_NAME, writeStateFile } from './state-store.js'
import { isPlainObject } from './plain-object.js'
import { renameWithRetrySync } from './fs-atomic.js'

/** One row of the table, as `list()` reports it. */
export interface ShareEntry {
  sessionId: string
  /** When remote was first enabled (repeat `share` does not move it). */
  sharedAt: number
  /** Last activity the caller announced via `touch()` (or busy-end). */
  lastActivityAt: number
  /** Memory-only: never persisted, always false after a restart. */
  busy: boolean
}

/** Why a session left the table. `manual` = server-side close, `client` =
 * desktop-client close, `idle` = automatic idle shutdown. */
export type UnshareReason = 'manual' | 'client' | 'idle'

export type ShareEvent =
  | { type: 'shared'; sessionId: string }
  | { type: 'unshared'; sessionId: string; reason: UnshareReason }

export interface ShareStoreOptions {
  /** Absolute path of the persistence file. */
  file: string
  /** Idle budget in hours; must be 0 < x ≤ 8760, anything else falls back
   * to 48. Changeable later via `setIdleHours`. */
  idleHours: number
  /** Injectable clock; defaults to Date.now. */
  now?: () => number
}

export interface ShareStore {
  /** Enable remote for a session. True when newly shared; false when it was
   * already shared (sharedAt stays put, lastActivityAt refreshes to now). */
  share(sessionId: string): boolean
  /** Remove a session from the table. True when it was actually removed. */
  unshare(sessionId: string, reason: UnshareReason): boolean
  /** Remove every session from the table in a single persisted write,
   * emitting `unshared` events in deterministic order. Returns removed ids. */
  unshareAll(reason: UnshareReason): string[]
  /** Last persistence failure, or undefined once a write succeeds. */
  getLastWriteError?(): unknown
  /** Whether the session itself is in the table (inheritance NOT applied). */
  isShared(sessionId: string): boolean
  /** Whether the session is reachable for remote access: itself shared, or
   * some ancestor within 16 `parentOf` hops shared. */
  isAccessible(sessionId: string, parentOf: (id: string) => string | undefined): boolean
  /** Announce activity. No-op for sessions not in the table. */
  touch(sessionId: string): void
  /** Announce running/waiting state. No-op for sessions not in the table.
   * busy true→false restarts the idle clock from now. */
  setBusy(sessionId: string, busy: boolean): void
  /** Close every expired session now. Returns the closed ids, sorted. */
  sweep(): string[]
  /** undefined when not shared; Infinity while busy; otherwise how many ms
   * are left before this session would idle out (never negative). */
  remainingMs(sessionId: string): number | undefined
  /** Snapshot of the table, sharedAt ascending (ties broken by id). */
  list(): ShareEntry[]
  /** Replace the idle budget. Invalid values are ignored; takes effect
   * immediately for subsequent sweep/remainingMs calls. */
  setIdleHours(hours: number): void
  /** Observe share/unshare events. Listener errors are swallowed. Returns
   * an unsubscribe function. */
  subscribe(listener: (event: ShareEvent) => void): () => void
}

const FILE_VERSION = 1

const DEFAULT_IDLE_HOURS = 48

const MAX_IDLE_HOURS = 8760

const HOUR_MS = 3_600_000

const MAX_ID_LENGTH = 200

const MAX_ANCESTOR_DEPTH = 16

const ACTIVITY_FLUSH_INTERVAL_MS = 60_000

interface PersistedRow {
  sharedAt: number
  lastActivityAt: number
}

interface Row extends PersistedRow {
  busy: boolean
}

function isValidId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function normalizeIdleHours(hours: unknown): number {
  return typeof hours === 'number' && Number.isFinite(hours) && hours > 0 && hours <= MAX_IDLE_HOURS
    ? hours
    : DEFAULT_IDLE_HOURS
}

export function createShareStore(options: ShareStoreOptions): ShareStore {
  const file = options.file
  const now = options.now ?? Date.now
  let idleHours = normalizeIdleHours(options.idleHours)

  const sessions = new Map<string, Row>()

  let lastActivityFlushAt: number | undefined
  let activityDirty = false
  let structuralDirty = false
  let batchDepth = 0
  let batchWriteNeeded = false
  const pendingRemovals = new Set<string>()
  const pendingAdds = new Set<string>()

  const listeners = new Set<(event: ShareEvent) => void>()

  let lastWriteError: unknown

  const isStateFile = basename(file) === STATE_FILE_NAME
  if (isStateFile) {
    try {
      ensureSharesMigrated(file)
    } catch {
    }
    const state = readStateFile(file)
    if (state.sessions !== undefined) {
      for (const [id, value] of Object.entries(state.sessions)) {
        if (!isValidId(id) || !isPlainObject(value)) continue
        const { sharedAt, lastActivityAt } = value
        if (!isFiniteNumber(sharedAt) || !isFiniteNumber(lastActivityAt)) continue
        sessions.set(id, { sharedAt, lastActivityAt, busy: false })
      }
    }
  } else {
    let raw: string | null = null
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      raw = null
    }
    if (raw !== null) {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        parsed = undefined
      }
      if (isPlainObject(parsed) && parsed.version === FILE_VERSION && isPlainObject(parsed.sessions)) {
        for (const [id, value] of Object.entries(parsed.sessions)) {
          if (!isValidId(id) || !isPlainObject(value)) continue
          const { sharedAt, lastActivityAt } = value
          if (!isFiniteNumber(sharedAt) || !isFiniteNumber(lastActivityAt)) continue
          sessions.set(id, { sharedAt, lastActivityAt, busy: false })
        }
      } else {
        try {
          renameWithRetrySync(file, `${file}.corrupt-${now()}`)
        } catch {
        }
      }
    }
  }

  function emit(event: ShareEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
      }
    }
  }

  function persist(t?: number, structural = false, deferredStructural = false): void {
    if (structural) structuralDirty = true
    if (batchDepth > 0) {
      batchWriteNeeded = true
      return
    }
    const write = (): boolean => {
      try {
        writeStateFile(file, (current) => {
          if (!structural || deferredStructural) {
            const nextSessions: Record<string, PersistedRow> = Object.create(null)
            for (const [id, diskRow] of Object.entries(current.sessions ?? {})) {
              if (!isPlainObject(diskRow)) continue
              const { sharedAt, lastActivityAt } = diskRow
              if (!isFiniteNumber(sharedAt) || !isFiniteNumber(lastActivityAt)) continue
              if (deferredStructural && pendingRemovals.has(id)) continue
              const memRow = sessions.get(id)
              nextSessions[id] = {
                sharedAt,
                lastActivityAt: memRow === undefined ? lastActivityAt : Math.max(lastActivityAt, memRow.lastActivityAt),
              }
            }
            if (deferredStructural) {
              for (const id of pendingAdds) {
                if (nextSessions[id] !== undefined) continue
                const memRow = sessions.get(id)
                if (memRow === undefined) continue
                nextSessions[id] = { sharedAt: memRow.sharedAt, lastActivityAt: memRow.lastActivityAt }
              }
            }
            return { ...current, version: FILE_VERSION, sessions: nextSessions }
          }
          const fileSessions: Record<string, PersistedRow> = Object.create(null)
          for (const [id, row] of sessions) {
            fileSessions[id] = { sharedAt: row.sharedAt, lastActivityAt: row.lastActivityAt }
          }
          return { ...current, version: FILE_VERSION, sessions: fileSessions }
        })
        lastWriteError = undefined
        activityDirty = false
        structuralDirty = false
        if (structural) {
          pendingRemovals.clear()
          pendingAdds.clear()
        }
        lastActivityFlushAt = t ?? now()
        return true
      } catch (error) {
        lastWriteError = error
        return false
      }
    }
    if (write()) return
    if (structural) write()
  }

  function flushActivity(t: number): void {
    if (structuralDirty) {
      persist(t, true, true)
      return
    }
    if (!activityDirty) return
    if (lastActivityFlushAt !== undefined && t - lastActivityFlushAt < ACTIVITY_FLUSH_INTERVAL_MS) return
    persist(t)
  }

  function removeBatch(targets: Array<[string, Row]>, reason: UnshareReason, t: number): string[] {
    const removed: string[] = []
    batchDepth += 1
    try {
      for (const [id, snapshotRow] of targets) {
        if (sessions.get(id) !== snapshotRow) continue
        sessions.delete(id)
        pendingAdds.delete(id)
        pendingRemovals.add(id)
        batchWriteNeeded = true
        removed.push(id)
        emit({ type: 'unshared', sessionId: id, reason })
      }
    } finally {
      batchDepth -= 1
      if (batchDepth === 0 && batchWriteNeeded) {
        batchWriteNeeded = false
        persist(t, true)
      }
    }
    return removed
  }

  const store: ShareStore = {
    share(sessionId) {
      if (isVirtual(sessionId)) return false
      if (!isValidId(sessionId)) return false
      const t = now()
      const existing = sessions.get(sessionId)
      if (existing !== undefined) {
        sessions.set(sessionId, { ...existing, lastActivityAt: t })
        persist(t, true)
        return false
      }
      sessions.set(sessionId, { sharedAt: t, lastActivityAt: t, busy: false })
      pendingRemovals.delete(sessionId)
      pendingAdds.add(sessionId)
      persist(t, true)
      emit({ type: 'shared', sessionId })
      return true
    },

    unshare(sessionId, reason) {
      if (!isValidId(sessionId) || !sessions.has(sessionId)) return false
      sessions.delete(sessionId)
      pendingAdds.delete(sessionId)
      pendingRemovals.add(sessionId)
      persist(now(), true)
      emit({ type: 'unshared', sessionId, reason })
      return true
    },

    unshareAll(reason) {
      if (sessions.size === 0) {
        if (structuralDirty) persist(now(), true, true)
        return []
      }
      const targets = [...sessions.entries()]
        .sort((a, b) => a[1].sharedAt - b[1].sharedAt || (a[0] < b[0] ? -1 : 1))
      return removeBatch(targets, reason, now())
    },

    isShared(sessionId) {
      return isValidId(sessionId) && sessions.has(sessionId)
    },

    isAccessible(sessionId, parentOf) {
      if (!isValidId(sessionId)) return false
      if (sessions.has(sessionId)) return true
      const seen = new Set<string>([sessionId])
      let current = sessionId
      for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
        let parent: string | undefined
        try {
          parent = parentOf(current)
        } catch {
          return false
        }
        if (parent === undefined || !isValidId(parent)) return false
        if (seen.has(parent)) return false
        seen.add(parent)
        if (sessions.has(parent)) return true
        current = parent
      }
      return false
    },

    touch(sessionId) {
      const row = isValidId(sessionId) ? sessions.get(sessionId) : undefined
      if (row === undefined) return
      const t = now()
      row.lastActivityAt = t
      activityDirty = true
      flushActivity(t)
    },

    setBusy(sessionId, busy) {
      const row = isValidId(sessionId) ? sessions.get(sessionId) : undefined
      if (row === undefined || row.busy === busy) return
      row.busy = busy
      if (!busy) {
        const t = now()
        row.lastActivityAt = t
        activityDirty = true
        flushActivity(t)
      }
    },

    sweep() {
      const t = now()
      const idleMs = idleHours * HOUR_MS
      const targets: Array<[string, Row]> = []
      for (const [id, row] of sessions) {
        if (!row.busy && t - row.lastActivityAt >= idleMs) targets.push([id, row])
      }
      if (targets.length === 0) {
        flushActivity(t)
        return []
      }
      targets.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      return removeBatch(targets, 'idle', t)
    },

    remainingMs(sessionId) {
      const row = isValidId(sessionId) ? sessions.get(sessionId) : undefined
      if (row === undefined) return undefined
      if (row.busy) return Infinity
      return Math.max(0, row.lastActivityAt + idleHours * HOUR_MS - now())
    },

    list() {
      return [...sessions.entries()]
        .map(([id, row]) => ({
          sessionId: id,
          sharedAt: row.sharedAt,
          lastActivityAt: row.lastActivityAt,
          busy: row.busy,
        }))
        .sort((a, b) => a.sharedAt - b.sharedAt || (a.sessionId < b.sessionId ? -1 : 1))
    },

    setIdleHours(hours) {
      if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0 || hours > MAX_IDLE_HOURS) {
        return
      }
      idleHours = hours
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    getLastWriteError() {
      return lastWriteError
    },
  }

  Object.defineProperty(store, 'lastWriteError', {
    get: () => lastWriteError,
    enumerable: false,
  })

  return store
}
