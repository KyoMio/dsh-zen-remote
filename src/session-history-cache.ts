/**
 * Pure in-memory cache for remote session snapshots and immutable `session/page`
 * windows (T2: `session-history-store`).
 *
 * Zero disk I/O and zero dependency on DSH internals:
 * - Four-tier quotas: global total bytes (`64 MiB`, snapshots + pages),
 *   per-server snapshot bytes (`24 MiB`), per-session snapshot admission cap
 *   (`8 MiB`, oversized snapshots bypass without evicting warm entries),
 *   per-server session count (`32`), and an independent `session/page`
 *   sub-budget (`16 MiB` / `128` pages, `4 MiB` single-page cap).
 * - Dual-tier LRU: `prewarmed` snapshots are always evicted before `visited`
 *   snapshots; a `visited` session refreshed by prewarm never downgrades.
 * - Contiguous live-stream appending with turn- and `sourceEventSeqs`-safe
 *   prefix trimming at `maxRecordsPerSession` (`600`).
 * - Injectable clock for offline server TTL (`30 min`) and one-shot handoff
 *   slots (`2,000 ms`) that auto-close unconsumed upstream iterators.
 */

import { isPlainObject as isRecord } from './plain-object.js'

export const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024
export const DEFAULT_MAX_BYTES_PER_SERVER = 24 * 1024 * 1024
export const DEFAULT_MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024
export const DEFAULT_MAX_PAGE_BYTES = 16 * 1024 * 1024
export const DEFAULT_MAX_SINGLE_PAGE_BYTES = 4 * 1024 * 1024
export const DEFAULT_MAX_PAGES = 128
export const DEFAULT_MAX_SESSIONS_PER_SERVER = 32
export const DEFAULT_MAX_RECORDS_PER_SESSION = 600
export const DEFAULT_OFFLINE_TTL_MS = 30 * 60 * 1000
export const DEFAULT_HANDOFF_TTL_MS = 2_000

export type CacheTier = 'visited' | 'prewarmed'
export type EvictPolicy = 'any' | 'prewarmed-only' | 'none'
export type PutSnapshotOutcome = 'stored' | 'invalid' | 'oversized' | 'quota-server' | 'quota-global'

export interface PutSnapshotOptions {
  evictPolicy?: EvictPolicy
  onOutcome?: (outcome: Exclude<PutSnapshotOutcome, 'invalid'>) => void
}

export interface CacheClock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const defaultClock: CacheClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms)
    if (typeof timer.unref === 'function') timer.unref()
    return timer
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

export type SessionAddressInput =
  | string
  | { kind: 'session'; sessionId: string }
  | { kind: 'subagent'; parentSessionId: string; childSessionId: string; mode?: string }

export interface NormalizedSessionAddress {
  addressKey: string
  sessionId: string
  parentSessionId?: string
  kind: 'session' | 'subagent'
  mode?: string
}

export interface CachedSnapshotFrame {
  type: 'snapshot'
  header?: unknown
  cursor: number
  records: unknown[]
  hasMore: boolean
  projections?: unknown
  assistantStream?: { revision: number }
  [key: string]: unknown
}

export interface CachedSnapshotEntry {
  serverId: string
  addressKey: string
  sessionId: string
  parentSessionId?: string
  tier: CacheTier
  cursor: number
  stale: boolean
  truncatedUnsafe: boolean
  byteLength: number
  snapshot: CachedSnapshotFrame
}

export interface PageCacheKeyParams {
  beforeSeq?: number
  throughSeq?: number
  maxMessages?: number
  minMessages?: number
  minTurns?: number
}

export interface SnapshotDeltaInput {
  baseCursor: number
  cursor: number
  records: unknown[]
  hasMore?: boolean
  projections?: unknown
  assistantStream?: unknown
}

export interface ClosableIterator {
  return?: () => unknown
}

export interface HandoffPayload {
  snapshot: unknown
  upstreamIterator?: ClosableIterator
  iterator?: ClosableIterator
  upstream?: ClosableIterator
  cleanup?: () => unknown
  [key: string]: unknown
}

export interface SessionHistoryCacheStats {
  totalBytes: number
  snapshotBytes: number
  pageBytes: number
  snapshotCount: number
  pageCount: number
  handoffCount: number
  serverCount: number
  prewarmedCount: number
  visitedCount: number
}

export interface SessionHistoryCacheOptions {
  maxTotalBytes?: number
  maxBytesPerServer?: number
  maxSnapshotBytes?: number
  maxPageBytes?: number
  maxSinglePageBytes?: number
  maxPages?: number
  maxSessionsPerServer?: number
  maxRecordsPerSession?: number
  offlineTtlMs?: number
  handoffTtlMs?: number
  clock?: CacheClock
}

export interface SessionHistoryCache {
  putSnapshot(serverId: string, address: SessionAddressInput, rawSnapshot: unknown, tier: CacheTier): boolean
  putSnapshotWithOutcome(
    serverId: string,
    address: SessionAddressInput,
    rawSnapshot: unknown,
    tier: CacheTier,
    options?: PutSnapshotOptions,
  ): PutSnapshotOutcome
  getSnapshot(
    serverId: string,
    address: SessionAddressInput,
    options?: { promoteToVisited?: boolean },
  ): CachedSnapshotEntry | undefined
  peekSnapshotMeta(
    serverId: string,
    address: SessionAddressInput,
  ): { cursor: number; stale: boolean; tier: CacheTier } | undefined
  appendRecord(
    serverId: string,
    address: SessionAddressInput,
    event: unknown,
    options?: PutSnapshotOptions,
  ): boolean
  applyDelta(
    serverId: string,
    address: SessionAddressInput,
    delta: SnapshotDeltaInput,
    options?: PutSnapshotOptions,
  ): CachedSnapshotFrame | undefined
  updateProjections(
    serverId: string,
    address: SessionAddressInput,
    projections: unknown,
    options?: PutSnapshotOptions,
  ): boolean
  markStale(serverId: string, address: SessionAddressInput): void
  getPage(serverId: string, address: SessionAddressInput, params: PageCacheKeyParams): unknown | undefined
  putPage(serverId: string, address: SessionAddressInput, params: PageCacheKeyParams, value: unknown): boolean
  markServerOffline(serverId: string): void
  markServerOnline(serverId: string): void
  deleteSessionFamily(
    serverId: string,
    rootOrChildId: string,
    childrenOf?: (id: string) => Iterable<string> | undefined,
  ): void
  deleteServer(serverId: string): void
  clearAll(): void
  parkHandoff(serverId: string, address: SessionAddressInput, payload: HandoffPayload): void
  takeHandoff(serverId: string, address: SessionAddressInput): HandoffPayload | undefined
  stats(): SessionHistoryCacheStats
  reclaimSeq(): number
  serverReclaimSeq(serverId: string): number
  subscribeReclaim(listener: (serverId?: string) => void): () => void
}

/**
 * Normalize a string sessionId or DSH address object (`session` / `subagent`)
 * into a collision-free key while preserving `sessionId` and `parentSessionId`.
 */
export function normalizeSessionAddress(input: unknown): NormalizedSessionAddress | undefined {
  if (typeof input === 'string') {
    if (input === '') return undefined
    return {
      kind: 'session',
      sessionId: input,
      addressKey: `session:${input}`,
    }
  }
  if (!isRecord(input)) return undefined
  if (input.kind === 'session') {
    if (typeof input.sessionId !== 'string' || input.sessionId === '') return undefined
    return {
      kind: 'session',
      sessionId: input.sessionId,
      addressKey: `session:${input.sessionId}`,
    }
  }
  if (input.kind === 'subagent') {
    if (
      typeof input.parentSessionId !== 'string' ||
      input.parentSessionId === '' ||
      typeof input.childSessionId !== 'string' ||
      input.childSessionId === ''
    ) {
      return undefined
    }
    const mode = typeof input.mode === 'string' && input.mode !== '' ? input.mode : undefined
    return {
      kind: 'subagent',
      sessionId: input.childSessionId,
      parentSessionId: input.parentSessionId,
      ...(mode !== undefined ? { mode } : {}),
      addressKey: `subagent:${JSON.stringify([input.parentSessionId, input.childSessionId, mode ?? ''])}`,
    }
  }
  return undefined
}

/**
 * Approximate in-memory weight of an arbitrary JSON-like JS value without
 * paying `JSON.stringify` CPU cost. Protects against cycles and extreme depth.
 */
export function estimateValueBytes(value: unknown, maxDepth = 32): number {
  const seen = new WeakSet<object>()
  const walk = (node: unknown, depth: number): number => {
    if (node === null || node === undefined) return 8
    const t = typeof node
    if (t === 'string') return (node as string).length * 2 + 24
    if (t === 'number' || t === 'boolean' || t === 'symbol' || t === 'function') return 8
    if (t === 'bigint') return 16
    if (typeof node !== 'object') return 8
    const obj = node as object
    if (obj instanceof ArrayBuffer) return obj.byteLength + 32
    if (ArrayBuffer.isView(obj)) return obj.byteLength + 32
    if (depth >= maxDepth) return 64
    if (seen.has(obj)) return 8
    seen.add(obj)
    if (Array.isArray(obj)) {
      let total = 32 + obj.length * 8
      for (let i = 0; i < obj.length; i += 1) {
        total += walk(obj[i], depth + 1)
      }
      return total
    }
    let total = 48
    const entries = Object.entries(obj as Record<string, unknown>)
    for (let i = 0; i < entries.length; i += 1) {
      const [key, val] = entries[i]!
      total += key.length * 2 + 24 + walk(val, depth + 1)
    }
    return total
  }
  return walk(value, 0)
}

function compositeKey(serverId: string, addressKey: string): string {
  return JSON.stringify([serverId, addressKey])
}

function pageCompositeKey(serverId: string, addressKey: string, params: PageCacheKeyParams): string {
  return JSON.stringify([
    serverId,
    addressKey,
    params.beforeSeq ?? null,
    params.throughSeq ?? null,
    params.maxMessages ?? null,
    params.minMessages ?? null,
    params.minTurns ?? null,
  ])
}

function isValidSnapshotShape(raw: Record<string, unknown>): boolean {
  return (
    raw.type === 'snapshot' &&
    typeof raw.cursor === 'number' &&
    Number.isSafeInteger(raw.cursor) &&
    raw.cursor >= -1 &&
    Array.isArray(raw.records)
  )
}

function sanitizeSnapshotFrame(raw: Record<string, unknown>): CachedSnapshotFrame {
  const records = (raw.records as unknown[]).slice()
  const cursor = raw.cursor as number
  const hasMore = Boolean(raw.hasMore)
  const out: CachedSnapshotFrame = {
    ...raw,
    type: 'snapshot',
    cursor,
    records,
    hasMore,
  }
  if ('assistantStream' in raw && raw.assistantStream !== undefined) {
    out.assistantStream = { revision: 0 }
  }
  return out
}

function snapshotOverheadBytes(frame: CachedSnapshotFrame): number {
  const { records: _records, ...rest } = frame
  return estimateValueBytes(rest)
}

function unwrapRecordEvent(record: unknown): Record<string, unknown> | undefined {
  if (!isRecord(record)) return undefined
  if (record.type === 'event' && isRecord(record.event)) return record.event
  return record
}

function normalizeWireRecord(record: unknown): { wire: Record<string, unknown>; event: Record<string, unknown> } | undefined {
  if (!isRecord(record)) return undefined
  if (record.type === 'event' && isRecord(record.event)) {
    return { wire: record, event: record.event }
  }
  return { wire: { type: 'event', event: record }, event: record }
}

function isTurnStartRecord(record: unknown): boolean {
  const ev = unwrapRecordEvent(record)
  return ev !== undefined && ev.type === 'turn/start'
}

function seqOfRecord(record: unknown): number | undefined {
  const ev = unwrapRecordEvent(record)
  if (ev === undefined) return undefined
  return typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) ? ev.seq : undefined
}

function sourceSeqBoundsOf(record: unknown): { maxOwn: number; minDep: number } {
  let maxOwn = -Infinity
  let minDep = Infinity
  const ev = unwrapRecordEvent(record)
  if (ev === undefined) return { maxOwn, minDep }
  if (typeof ev.seq === 'number' && Number.isFinite(ev.seq)) {
    maxOwn = Math.max(maxOwn, ev.seq)
  }
  if (Array.isArray(ev.sourceEventSeqs)) {
    for (const item of ev.sourceEventSeqs) {
      if (typeof item === 'number' && Number.isFinite(item)) {
        maxOwn = Math.max(maxOwn, item)
        minDep = Math.min(minDep, item)
      }
    }
  }
  return { maxOwn, minDep }
}

function unrefTimer(handle: unknown): void {
  if (handle !== null && typeof handle === 'object' && typeof (handle as { unref?: unknown }).unref === 'function') {
    ;(handle as { unref: () => void }).unref()
  }
}

function runHandoffCleanup(payload: HandoffPayload): void {
  if (typeof payload.cleanup === 'function') {
    try {
      void Promise.resolve(payload.cleanup()).catch(() => {})
    } catch {
    }
  }
  const iter = payload.upstreamIterator ?? payload.iterator ?? payload.upstream
  if (iter !== undefined && typeof iter.return === 'function') {
    try {
      void Promise.resolve(iter.return()).catch(() => {})
    } catch {
    }
  }
}

interface InternalSnapshotEntry {
  key: string
  serverId: string
  addressKey: string
  sessionId: string
  parentSessionId?: string
  tier: CacheTier
  cursor: number
  stale: boolean
  truncatedUnsafe: boolean
  head: number
  overheadBytes: number
  recordSizes: number[]
  recordMaxOwn: number[]
  recordMinDep: number[]
  recordIsTurnStart: boolean[]
  byteLength: number
  snapshot: CachedSnapshotFrame
}

interface InternalPageEntry {
  key: string
  serverId: string
  addressKey: string
  sessionId: string
  parentSessionId?: string
  byteLength: number
  value: unknown
}

interface InternalHandoffSlot {
  key: string
  serverId: string
  addressKey: string
  sessionId: string
  parentSessionId?: string
  payload: HandoffPayload
  timer: unknown
}

export function createSessionHistoryCache(options: SessionHistoryCacheOptions = {}): SessionHistoryCache {
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  const maxBytesPerServer = options.maxBytesPerServer ?? DEFAULT_MAX_BYTES_PER_SERVER
  const maxSnapshotBytes = options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES
  const maxPageBytes = options.maxPageBytes ?? DEFAULT_MAX_PAGE_BYTES
  const maxSinglePageBytes = options.maxSinglePageBytes ?? DEFAULT_MAX_SINGLE_PAGE_BYTES
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES
  const maxSessionsPerServer = options.maxSessionsPerServer ?? DEFAULT_MAX_SESSIONS_PER_SERVER
  const maxRecordsPerSession = options.maxRecordsPerSession ?? DEFAULT_MAX_RECORDS_PER_SESSION
  const offlineTtlMs = options.offlineTtlMs ?? DEFAULT_OFFLINE_TTL_MS
  const handoffTtlMs = options.handoffTtlMs ?? DEFAULT_HANDOFF_TTL_MS
  const clock = options.clock ?? defaultClock

  const snapshots = new Map<string, InternalSnapshotEntry>()
  const serverSnapshotMaps = new Map<string, Map<string, InternalSnapshotEntry>>()
  const serverBytes = new Map<string, number>()
  const pages = new Map<string, InternalPageEntry>()
  const handoffs = new Map<string, InternalHandoffSlot>()
  const offlineTimers = new Map<string, unknown>()

  let snapshotBytesTotal = 0
  let pageBytesTotal = 0
  let prewarmedCount = 0
  let visitedCount = 0
  let globalReclaimSeq = 0
  let baseServerReclaimSeq = 0
  let maxServerReclaimSeq = 0
  const serverReclaimSeqs = new Map<string, number>()
  const reclaimListeners = new Set<(serverId?: string) => void>()

  function reclaimSeq(): number {
    return globalReclaimSeq
  }

  function serverReclaimSeq(serverId: string): number {
    return serverReclaimSeqs.get(serverId) ?? baseServerReclaimSeq
  }

  function bumpServerReclaim(serverId: string): void {
    const next = (serverReclaimSeqs.get(serverId) ?? baseServerReclaimSeq) + 1
    serverReclaimSeqs.set(serverId, next)
    if (next > maxServerReclaimSeq) maxServerReclaimSeq = next
  }

  function notifyReclaim(serverId?: string): void {
    for (const listener of [...reclaimListeners]) {
      try {
        listener(serverId)
      } catch {
      }
    }
  }

  function bumpReclaim(opts: { serverId?: string; serverIds?: Iterable<string>; global: boolean }): void {
    const ids = new Set<string>()
    if (opts.serverId !== undefined) ids.add(opts.serverId)
    if (opts.serverIds !== undefined) {
      for (const id of opts.serverIds) ids.add(id)
    }
    if (!opts.global && ids.size === 0) return
    if (opts.global) globalReclaimSeq += 1
    for (const id of ids) bumpServerReclaim(id)
    notifyReclaim(ids.size === 1 ? [...ids][0] : undefined)
  }

  function subscribeReclaim(listener: (serverId?: string) => void): () => void {
    reclaimListeners.add(listener)
    return () => {
      reclaimListeners.delete(listener)
    }
  }

  function maybeBumpNetShrink(
    serverId: string,
    prevSrvBytes: number,
    prevSrvCount: number,
    prevTotalBytes: number,
    evictedServers?: ReadonlySet<string>,
  ): void {
    const shrunkServers = new Set<string>()
    if (evictedServers !== undefined) {
      for (const evictedId of evictedServers) {
        if (evictedId !== serverId) shrunkServers.add(evictedId)
      }
    }
    const nextSrvCount = serverSnapshotMaps.get(serverId)?.size ?? 0
    if ((serverBytes.get(serverId) ?? 0) < prevSrvBytes || nextSrvCount < prevSrvCount) {
      shrunkServers.add(serverId)
    }
    const totalShrank = snapshotBytesTotal + pageBytesTotal < prevTotalBytes
    if (shrunkServers.size > 0 || totalShrank) {
      bumpReclaim({ serverIds: shrunkServers, global: totalShrank })
    }
  }

  function isOversizedSnapshot(byteLength: number): boolean {
    return byteLength > maxSnapshotBytes || byteLength > maxBytesPerServer || byteLength > maxTotalBytes
  }

  function touchSnapshotLru(entry: InternalSnapshotEntry): void {
    snapshots.delete(entry.key)
    snapshots.set(entry.key, entry)
    const srvMap = serverSnapshotMaps.get(entry.serverId)
    if (srvMap !== undefined) {
      srvMap.delete(entry.key)
      srvMap.set(entry.key, entry)
    }
  }

  function touchPageLru(entry: InternalPageEntry): void {
    pages.delete(entry.key)
    pages.set(entry.key, entry)
  }

  function removeSnapshot(entry: InternalSnapshotEntry): void {
    if (!snapshots.delete(entry.key)) return
    snapshotBytesTotal -= entry.byteLength
    if (entry.tier === 'prewarmed') prewarmedCount -= 1
    else visitedCount -= 1
    const srvMap = serverSnapshotMaps.get(entry.serverId)
    if (srvMap !== undefined) {
      srvMap.delete(entry.key)
      if (srvMap.size === 0) serverSnapshotMaps.delete(entry.serverId)
    }
    const nextSrvBytes = (serverBytes.get(entry.serverId) ?? 0) - entry.byteLength
    if (nextSrvBytes <= 0) serverBytes.delete(entry.serverId)
    else serverBytes.set(entry.serverId, nextSrvBytes)
  }

  function removePage(entry: InternalPageEntry): void {
    if (!pages.delete(entry.key)) return
    pageBytesTotal -= entry.byteLength
  }

  function findEvictableSnapshot(
    map: Map<string, InternalSnapshotEntry>,
    tier: CacheTier,
    protectedKey?: string,
  ): InternalSnapshotEntry | undefined {
    for (const entry of map.values()) {
      if (entry.key !== protectedKey && entry.tier === tier) return entry
    }
    return undefined
  }

  function findEvictablePage(protectedKey?: string): InternalPageEntry | undefined {
    for (const entry of pages.values()) {
      if (entry.key !== protectedKey) return entry
    }
    return undefined
  }

  function evictOneFromServer(serverId: string, protectedKey?: string): boolean {
    const srvMap = serverSnapshotMaps.get(serverId)
    if (srvMap === undefined) return false
    const victim =
      findEvictableSnapshot(srvMap, 'prewarmed', protectedKey) ??
      findEvictableSnapshot(srvMap, 'visited', protectedKey)
    if (victim === undefined) return false
    removeSnapshot(victim)
    return true
  }

  function enforceServerSnapshotQuotas(serverId: string, protectedKey?: string): void {
    while ((serverSnapshotMaps.get(serverId)?.size ?? 0) > maxSessionsPerServer) {
      if (!evictOneFromServer(serverId, protectedKey)) break
    }
    while ((serverBytes.get(serverId) ?? 0) > maxBytesPerServer) {
      if (!evictOneFromServer(serverId, protectedKey)) break
    }
  }

  function enforcePageSubBudget(protectedPageKey?: string): void {
    while (pages.size > maxPages || pageBytesTotal > maxPageBytes) {
      const victim = findEvictablePage(protectedPageKey)
      if (victim === undefined) break
      removePage(victim)
    }
  }

  function enforceGlobalQuota(
    protectedSnapshotKey?: string,
    protectedPageKey?: string,
    evictedServers?: Set<string>,
  ): void {
    while (snapshotBytesTotal + pageBytesTotal > maxTotalBytes) {
      const prewarmVictim = findEvictableSnapshot(snapshots, 'prewarmed', protectedSnapshotKey)
      if (prewarmVictim !== undefined) {
        evictedServers?.add(prewarmVictim.serverId)
        removeSnapshot(prewarmVictim)
        continue
      }
      const pageVictim = findEvictablePage(protectedPageKey)
      if (pageVictim !== undefined) {
        removePage(pageVictim)
        continue
      }
      const visitedVictim = findEvictableSnapshot(snapshots, 'visited', protectedSnapshotKey)
      if (visitedVictim !== undefined) {
        evictedServers?.add(visitedVictim.serverId)
        removeSnapshot(visitedVictim)
        continue
      }
      break
    }
  }

  function checkNoEvictQuota(
    nextServerCount: number,
    nextServerBytes: number,
    nextTotalBytes: number,
  ): 'ok' | 'quota-server' | 'quota-global' {
    if (nextServerCount > maxSessionsPerServer || nextServerBytes > maxBytesPerServer) {
      return 'quota-server'
    }
    if (nextTotalBytes > maxTotalBytes) {
      return 'quota-global'
    }
    return 'ok'
  }

  function planPrewarmedOnlyEvictions(
    serverId: string,
    protectedKey: string,
    nextServerCount: number,
    nextServerBytes: number,
    nextTotalBytes: number,
  ): { ok: true; victims: InternalSnapshotEntry[] } | { ok: false; outcome: 'quota-server' | 'quota-global' } {
    if (checkNoEvictQuota(nextServerCount, nextServerBytes, nextTotalBytes) === 'ok') {
      return { ok: true, victims: [] }
    }

    const victims: InternalSnapshotEntry[] = []
    const selected = new Set<string>()
    let projSrvCount = nextServerCount
    let projSrvBytes = nextServerBytes
    let projTotalBytes = nextTotalBytes

    const srvMap = serverSnapshotMaps.get(serverId)
    if (srvMap !== undefined) {
      for (const entry of srvMap.values()) {
        if (projSrvCount <= maxSessionsPerServer && projSrvBytes <= maxBytesPerServer) break
        if (entry.key === protectedKey || entry.tier !== 'prewarmed') continue
        victims.push(entry)
        selected.add(entry.key)
        projSrvCount -= 1
        projSrvBytes -= entry.byteLength
        projTotalBytes -= entry.byteLength
      }
    }
    if (projSrvCount > maxSessionsPerServer || projSrvBytes > maxBytesPerServer) {
      return { ok: false, outcome: 'quota-server' }
    }

    if (projTotalBytes > maxTotalBytes) {
      for (const entry of snapshots.values()) {
        if (projTotalBytes <= maxTotalBytes) break
        if (entry.key === protectedKey || entry.tier !== 'prewarmed' || selected.has(entry.key)) continue
        victims.push(entry)
        selected.add(entry.key)
        projTotalBytes -= entry.byteLength
      }
    }
    if (projTotalBytes > maxTotalBytes) {
      return { ok: false, outcome: 'quota-global' }
    }

    return { ok: true, victims }
  }

  function enforcePolicyForWrite(
    serverId: string,
    key: string,
    evictPolicy: EvictPolicy,
    isNewEntry: boolean,
    deltaBytes: number,
    evictedServers?: Set<string>,
  ): 'ok' | 'quota-server' | 'quota-global' {
    if (evictPolicy === 'any') return 'ok'
    const srvCount = serverSnapshotMaps.get(serverId)?.size ?? 0
    const srvBytes = serverBytes.get(serverId) ?? 0
    const totalBytes = snapshotBytesTotal + pageBytesTotal
    const nextServerCount = isNewEntry ? srvCount + 1 : srvCount
    const nextServerBytes = srvBytes + deltaBytes
    const nextTotalBytes = totalBytes + deltaBytes
    if (evictPolicy === 'none') {
      return checkNoEvictQuota(nextServerCount, nextServerBytes, nextTotalBytes)
    }
    const plan = planPrewarmedOnlyEvictions(serverId, key, nextServerCount, nextServerBytes, nextTotalBytes)
    if (!plan.ok) {
      return plan.outcome
    }
    for (const victim of plan.victims) {
      evictedServers?.add(victim.serverId)
      removeSnapshot(victim)
    }
    return 'ok'
  }

  function adjustSnapshotBytes(entry: InternalSnapshotEntry, deltaBytes: number): void {
    if (deltaBytes === 0) return
    entry.byteLength += deltaBytes
    snapshotBytesTotal += deltaBytes
    const nextSrvBytes = (serverBytes.get(entry.serverId) ?? 0) + deltaBytes
    if (nextSrvBytes <= 0) serverBytes.delete(entry.serverId)
    else serverBytes.set(entry.serverId, nextSrvBytes)
  }

  const trimSuffixMinDep: number[] = []

  function activeRecordCount(entry: InternalSnapshotEntry): number {
    return entry.snapshot.records.length - entry.head
  }

  function maybeCompactEntryRecords(entry: InternalSnapshotEntry): boolean {
    if (entry.head <= 0) return false
    const len = entry.snapshot.records.length
    if (entry.head >= maxRecordsPerSession || (entry.head >= 256 && entry.head * 2 >= len)) {
      entry.snapshot.records = entry.snapshot.records.slice(entry.head)
      entry.recordSizes = entry.recordSizes.slice(entry.head)
      entry.recordMaxOwn = entry.recordMaxOwn.slice(entry.head)
      entry.recordMinDep = entry.recordMinDep.slice(entry.head)
      entry.recordIsTurnStart = entry.recordIsTurnStart.slice(entry.head)
      entry.head = 0
      return true
    }
    return false
  }

  /**
   * Trim prefix records when active count exceeds `limit` along the earliest
   * `turn/start` that does not sever `sourceEventSeqs` references of retained
   * records; falls back to the earliest `sourceEventSeqs`-safe cut if the whole
   * window belongs to a single turn, or `minDrop` as last resort.
   */
  function computeTrimCut(
    recordCount: number,
    recordMaxOwn: number[],
    recordMinDep: number[],
    recordIsTurnStart: boolean[],
    head: number,
    limit: number,
    hasExtra = false,
    extraMaxOwn = -Infinity,
    extraMinDep = Infinity,
    extraIsTurnStart = false,
  ): { cut: number; truncatedUnsafe: boolean } | undefined {
    const baseLen = recordCount - head
    const len = hasExtra ? baseLen + 1 : baseLen
    if (len <= limit) return undefined
    const minDrop = len - limit

    let runningMin = Infinity
    for (let i = len - 1; i >= minDrop; i -= 1) {
      const minDep = i < baseLen ? recordMinDep[head + i]! : extraMinDep
      if (minDep < runningMin) runningMin = minDep
      trimSuffixMinDep[i] = runningMin
    }

    let runningMax = -Infinity
    for (let i = 0; i < minDrop; i += 1) {
      const maxOwn = i < baseLen ? recordMaxOwn[head + i]! : extraMaxOwn
      if (maxOwn > runningMax) runningMax = maxOwn
    }

    let chosenCut = -1
    let fallbackCut = -1
    for (let cut = minDrop; cut < len; cut += 1) {
      if (trimSuffixMinDep[cut]! > runningMax) {
        const turnStart = cut < baseLen ? recordIsTurnStart[head + cut]! : extraIsTurnStart
        if (turnStart) {
          chosenCut = cut
          break
        }
        if (fallbackCut === -1) fallbackCut = cut
      }
      const maxOwn = cut < baseLen ? recordMaxOwn[head + cut]! : extraMaxOwn
      if (maxOwn > runningMax) runningMax = maxOwn
    }

    if (trimSuffixMinDep.length > 4096) {
      trimSuffixMinDep.length = 0
    }

    if (chosenCut !== -1) {
      return { cut: chosenCut, truncatedUnsafe: false }
    }
    if (fallbackCut !== -1) {
      return { cut: fallbackCut, truncatedUnsafe: false }
    }
    return { cut: minDrop, truncatedUnsafe: true }
  }

  function snapshotView(entry: InternalSnapshotEntry): CachedSnapshotEntry {
    return {
      serverId: entry.serverId,
      addressKey: entry.addressKey,
      sessionId: entry.sessionId,
      ...(entry.parentSessionId !== undefined ? { parentSessionId: entry.parentSessionId } : {}),
      tier: entry.tier,
      cursor: entry.cursor,
      stale: entry.stale,
      truncatedUnsafe: entry.truncatedUnsafe,
      byteLength: entry.byteLength,
      snapshot: {
        ...entry.snapshot,
        records: entry.snapshot.records.slice(entry.head),
      },
    }
  }

  function putSnapshotWithOutcome(
    serverId: string,
    address: SessionAddressInput,
    rawSnapshot: unknown,
    tier: CacheTier,
    options?: PutSnapshotOptions,
  ): PutSnapshotOutcome {
    if (typeof serverId !== 'string' || serverId === '' || !isRecord(rawSnapshot) || !isValidSnapshotShape(rawSnapshot)) {
      return 'invalid'
    }
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return 'invalid'

    const sanitized = sanitizeSnapshotFrame(rawSnapshot)
    const overheadBytes = snapshotOverheadBytes(sanitized)
    const recordCount = sanitized.records.length
    const recordSizes = new Array<number>(recordCount)
    const recordMaxOwn = new Array<number>(recordCount)
    const recordMinDep = new Array<number>(recordCount)
    const recordIsTurnStart = new Array<boolean>(recordCount)
    let recordsBytes = 0
    for (let i = 0; i < recordCount; i += 1) {
      const rec = sanitized.records[i]
      const sz = estimateValueBytes(rec)
      recordSizes[i] = sz
      recordsBytes += sz
      const bounds = sourceSeqBoundsOf(rec)
      recordMaxOwn[i] = bounds.maxOwn
      recordMinDep[i] = bounds.minDep
      recordIsTurnStart[i] = isTurnStartRecord(rec)
    }
    const byteLength = overheadBytes + recordsBytes

    const key = compositeKey(serverId, norm.addressKey)
    const existing = snapshots.get(key)
    if (isOversizedSnapshot(byteLength)) {
      if (existing !== undefined) {
        removeSnapshot(existing)
        bumpReclaim({ serverId, global: true })
      }
      options?.onOutcome?.('oversized')
      return 'oversized'
    }

    const evictPolicy = options?.evictPolicy ?? (tier === 'visited' ? 'any' : 'prewarmed-only')
    const prevSrvCount = serverSnapshotMaps.get(serverId)?.size ?? 0
    const prevSrvBytes = serverBytes.get(serverId) ?? 0
    const prevTotalBytes = snapshotBytesTotal + pageBytesTotal
    const evictedServers = new Set<string>()
    const deltaBytes = existing !== undefined ? byteLength - existing.byteLength : byteLength
    const policyOutcome = enforcePolicyForWrite(
      serverId,
      key,
      evictPolicy,
      existing === undefined,
      deltaBytes,
      evictedServers,
    )
    if (policyOutcome !== 'ok') {
      options?.onOutcome?.(policyOutcome)
      return policyOutcome
    }

    const effectiveTier: CacheTier = existing?.tier === 'visited' ? 'visited' : tier
    if (existing !== undefined) {
      removeSnapshot(existing)
    }

    const entry: InternalSnapshotEntry = {
      key,
      serverId,
      addressKey: norm.addressKey,
      sessionId: norm.sessionId,
      ...(norm.parentSessionId !== undefined ? { parentSessionId: norm.parentSessionId } : {}),
      tier: effectiveTier,
      cursor: sanitized.cursor,
      stale: false,
      truncatedUnsafe: false,
      head: 0,
      overheadBytes,
      recordSizes,
      recordMaxOwn,
      recordMinDep,
      recordIsTurnStart,
      byteLength,
      snapshot: sanitized,
    }

    snapshots.set(key, entry)
    let srvMap = serverSnapshotMaps.get(serverId)
    if (srvMap === undefined) {
      srvMap = new Map()
      serverSnapshotMaps.set(serverId, srvMap)
    }
    srvMap.set(key, entry)
    serverBytes.set(serverId, (serverBytes.get(serverId) ?? 0) + byteLength)
    snapshotBytesTotal += byteLength
    if (effectiveTier === 'prewarmed') prewarmedCount += 1
    else visitedCount += 1

    if (evictPolicy === 'any') {
      enforceServerSnapshotQuotas(serverId, key)
      enforceGlobalQuota(key, undefined, evictedServers)
    }
    if (evictPolicy !== 'none' || existing !== undefined) {
      maybeBumpNetShrink(serverId, prevSrvBytes, prevSrvCount, prevTotalBytes, evictedServers)
    }
    options?.onOutcome?.('stored')
    return 'stored'
  }

  function putSnapshot(
    serverId: string,
    address: SessionAddressInput,
    rawSnapshot: unknown,
    tier: CacheTier,
  ): boolean {
    return putSnapshotWithOutcome(serverId, address, rawSnapshot, tier) === 'stored'
  }

  function getSnapshot(
    serverId: string,
    address: SessionAddressInput,
    opts?: { promoteToVisited?: boolean },
  ): CachedSnapshotEntry | undefined {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return undefined
    const entry = snapshots.get(compositeKey(serverId, norm.addressKey))
    if (entry === undefined) return undefined
    if (opts?.promoteToVisited === true && entry.tier === 'prewarmed') {
      entry.tier = 'visited'
      prewarmedCount -= 1
      visitedCount += 1
    }
    touchSnapshotLru(entry)
    return snapshotView(entry)
  }

  function peekSnapshotMeta(
    serverId: string,
    address: SessionAddressInput,
  ): { cursor: number; stale: boolean; tier: CacheTier } | undefined {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return undefined
    const entry = snapshots.get(compositeKey(serverId, norm.addressKey))
    if (entry === undefined) return undefined
    return { cursor: entry.cursor, stale: entry.stale, tier: entry.tier }
  }

  function appendRecord(
    serverId: string,
    address: SessionAddressInput,
    event: unknown,
    options?: PutSnapshotOptions,
  ): boolean {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return false
    const entry = snapshots.get(compositeKey(serverId, norm.addressKey))
    if (entry === undefined || entry.stale) return false

    const normalized = normalizeWireRecord(event)
    const seq = normalized !== undefined ? seqOfRecord(normalized.wire) : undefined
    if (normalized === undefined || seq === undefined) {
      entry.stale = true
      return false
    }
    if (seq <= entry.cursor) {
      return true
    }
    if (seq > entry.cursor + 1) {
      entry.stale = true
      return false
    }

    const recSize = estimateValueBytes(normalized.wire)
    const bounds = sourceSeqBoundsOf(normalized.wire)
    const recIsTurnStart = normalized.event.type === 'turn/start'
    const baseLen = activeRecordCount(entry)
    const trimResult =
      baseLen + 1 > maxRecordsPerSession
        ? computeTrimCut(
            entry.snapshot.records.length,
            entry.recordMaxOwn,
            entry.recordMinDep,
            entry.recordIsTurnStart,
            entry.head,
            maxRecordsPerSession,
            true,
            bounds.maxOwn,
            bounds.minDep,
            recIsTurnStart,
          )
        : undefined

    let removedBytes = 0
    if (trimResult !== undefined) {
      for (let i = 0; i < trimResult.cut; i += 1) {
        removedBytes += i < baseLen ? (entry.recordSizes[entry.head + i] ?? 0) : recSize
      }
    }

    const deltaBytes = recSize - removedBytes
    const nextByteLength = entry.byteLength + deltaBytes

    if (isOversizedSnapshot(nextByteLength)) {
      removeSnapshot(entry)
      bumpReclaim({ serverId, global: true })
      options?.onOutcome?.('oversized')
      return false
    }

    const prevSrvCount = serverSnapshotMaps.get(serverId)?.size ?? 0
    const prevSrvBytes = serverBytes.get(serverId) ?? 0
    const prevTotalBytes = snapshotBytesTotal + pageBytesTotal
    const evictedServers = new Set<string>()
    const evictPolicy = options?.evictPolicy ?? (entry.tier === 'prewarmed' ? 'prewarmed-only' : 'any')
    const policyOutcome = enforcePolicyForWrite(serverId, entry.key, evictPolicy, false, deltaBytes, evictedServers)
    if (policyOutcome !== 'ok') {
      options?.onOutcome?.(policyOutcome)
      return false
    }

    entry.snapshot.records.push(normalized.wire)
    entry.recordSizes.push(recSize)
    entry.recordMaxOwn.push(bounds.maxOwn)
    entry.recordMinDep.push(bounds.minDep)
    entry.recordIsTurnStart.push(recIsTurnStart)
    if (trimResult !== undefined) {
      const oldHead = entry.head
      const newHead = oldHead + trimResult.cut
      entry.head = newHead
      entry.snapshot.hasMore = true
      if (trimResult.truncatedUnsafe) entry.truncatedUnsafe = true
      if (!maybeCompactEntryRecords(entry)) {
        for (let i = oldHead; i < newHead; i += 1) {
          entry.snapshot.records[i] = undefined
        }
      }
    }
    entry.cursor = seq
    entry.snapshot.cursor = seq
    adjustSnapshotBytes(entry, deltaBytes)
    if (evictPolicy === 'any') {
      enforceServerSnapshotQuotas(serverId, entry.key)
      enforceGlobalQuota(entry.key, undefined, evictedServers)
    }
    maybeBumpNetShrink(serverId, prevSrvBytes, prevSrvCount, prevTotalBytes, evictedServers)
    options?.onOutcome?.('stored')
    return true
  }

  function applyDelta(
    serverId: string,
    address: SessionAddressInput,
    delta: SnapshotDeltaInput,
    options?: PutSnapshotOptions,
  ): CachedSnapshotFrame | undefined {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return undefined
    const entry = snapshots.get(compositeKey(serverId, norm.addressKey))
    if (entry === undefined || entry.stale) return undefined
    if (delta.baseCursor > entry.cursor) {
      entry.stale = true
      return undefined
    }

    let nextCursor = entry.cursor
    let nextRecords = entry.snapshot.records.slice(entry.head)
    let nextRecordSizes = entry.recordSizes.slice(entry.head)
    let nextRecordMaxOwn = entry.recordMaxOwn.slice(entry.head)
    let nextRecordMinDep = entry.recordMinDep.slice(entry.head)
    let nextRecordIsTurnStart = entry.recordIsTurnStart.slice(entry.head)
    let recordsBytes = entry.byteLength - entry.overheadBytes

    for (const rec of delta.records) {
      const normalized = normalizeWireRecord(rec)
      const seq = normalized !== undefined ? seqOfRecord(normalized.wire) : undefined
      if (normalized === undefined || seq === undefined) {
        entry.stale = true
        return undefined
      }
      if (seq <= nextCursor) continue
      if (seq > nextCursor + 1) {
        entry.stale = true
        return undefined
      }
      const recSize = estimateValueBytes(normalized.wire)
      const bounds = sourceSeqBoundsOf(normalized.wire)
      nextRecords.push(normalized.wire)
      nextRecordSizes.push(recSize)
      nextRecordMaxOwn.push(bounds.maxOwn)
      nextRecordMinDep.push(bounds.minDep)
      nextRecordIsTurnStart.push(normalized.event.type === 'turn/start')
      recordsBytes += recSize
      nextCursor = seq
    }

    if (delta.cursor > nextCursor) {
      nextCursor = delta.cursor
    }
    let nextHasMore = entry.snapshot.hasMore
    const firstSeqAfter = nextRecords.length > 0 ? seqOfRecord(nextRecords[0]) : undefined
    if (firstSeqAfter === 0) nextHasMore = false
    else if (delta.hasMore === true) nextHasMore = true
    else if (delta.hasMore === false && !nextHasMore) nextHasMore = false

    const nextFrame: CachedSnapshotFrame = {
      ...entry.snapshot,
      cursor: nextCursor,
      records: nextRecords,
      hasMore: nextHasMore,
      ...(delta.projections !== undefined ? { projections: delta.projections } : {}),
      ...('assistantStream' in delta && delta.assistantStream !== undefined
        ? { assistantStream: { revision: 0 } }
        : {}),
    }

    let nextTruncatedUnsafe = entry.truncatedUnsafe
    const trimResult = computeTrimCut(
      nextRecords.length,
      nextRecordMaxOwn,
      nextRecordMinDep,
      nextRecordIsTurnStart,
      0,
      maxRecordsPerSession,
    )
    if (trimResult !== undefined) {
      if (trimResult.truncatedUnsafe) nextTruncatedUnsafe = true
      for (let i = 0; i < trimResult.cut; i += 1) {
        recordsBytes -= nextRecordSizes[i] ?? 0
      }
      nextRecords = nextRecords.slice(trimResult.cut)
      nextRecordSizes = nextRecordSizes.slice(trimResult.cut)
      nextRecordMaxOwn = nextRecordMaxOwn.slice(trimResult.cut)
      nextRecordMinDep = nextRecordMinDep.slice(trimResult.cut)
      nextRecordIsTurnStart = nextRecordIsTurnStart.slice(trimResult.cut)
      nextFrame.records = nextRecords
      nextFrame.hasMore = true
    }

    const nextOverhead = snapshotOverheadBytes(nextFrame)
    const nextByteLength = nextOverhead + recordsBytes
    if (isOversizedSnapshot(nextByteLength)) {
      removeSnapshot(entry)
      bumpReclaim({ serverId, global: true })
      options?.onOutcome?.('oversized')
      return undefined
    }

    const prevSrvCount = serverSnapshotMaps.get(serverId)?.size ?? 0
    const prevSrvBytes = serverBytes.get(serverId) ?? 0
    const prevTotalBytes = snapshotBytesTotal + pageBytesTotal
    const evictedServers = new Set<string>()
    const evictPolicy = options?.evictPolicy ?? (entry.tier === 'prewarmed' ? 'prewarmed-only' : 'any')
    const deltaBytes = nextByteLength - entry.byteLength
    const policyOutcome = enforcePolicyForWrite(serverId, entry.key, evictPolicy, false, deltaBytes, evictedServers)
    if (policyOutcome !== 'ok') {
      options?.onOutcome?.(policyOutcome)
      return undefined
    }

    entry.cursor = nextCursor
    entry.truncatedUnsafe = nextTruncatedUnsafe
    entry.head = 0
    entry.overheadBytes = nextOverhead
    entry.recordSizes = nextRecordSizes
    entry.recordMaxOwn = nextRecordMaxOwn
    entry.recordMinDep = nextRecordMinDep
    entry.recordIsTurnStart = nextRecordIsTurnStart
    entry.snapshot = nextFrame
    adjustSnapshotBytes(entry, deltaBytes)
    touchSnapshotLru(entry)
    if (evictPolicy === 'any') {
      enforceServerSnapshotQuotas(serverId, entry.key)
      enforceGlobalQuota(entry.key, undefined, evictedServers)
    }
    maybeBumpNetShrink(serverId, prevSrvBytes, prevSrvCount, prevTotalBytes, evictedServers)
    options?.onOutcome?.('stored')
    return snapshotView(entry).snapshot
  }

  function updateProjections(
    serverId: string,
    address: SessionAddressInput,
    projections: unknown,
    options?: PutSnapshotOptions,
  ): boolean {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return false
    const entry = snapshots.get(compositeKey(serverId, norm.addressKey))
    if (entry === undefined) return false

    const nextFrame: CachedSnapshotFrame = {
      ...entry.snapshot,
      projections,
    }
    const nextOverhead = snapshotOverheadBytes(nextFrame)
    const deltaBytes = nextOverhead - entry.overheadBytes
    const nextByteLength = entry.byteLength + deltaBytes
    if (isOversizedSnapshot(nextByteLength)) {
      removeSnapshot(entry)
      bumpReclaim({ serverId, global: true })
      options?.onOutcome?.('oversized')
      return false
    }

    const prevSrvCount = serverSnapshotMaps.get(serverId)?.size ?? 0
    const prevSrvBytes = serverBytes.get(serverId) ?? 0
    const prevTotalBytes = snapshotBytesTotal + pageBytesTotal
    const evictedServers = new Set<string>()
    const evictPolicy = options?.evictPolicy ?? (entry.tier === 'prewarmed' ? 'prewarmed-only' : 'any')
    const policyOutcome = enforcePolicyForWrite(serverId, entry.key, evictPolicy, false, deltaBytes, evictedServers)
    if (policyOutcome !== 'ok') {
      options?.onOutcome?.(policyOutcome)
      return false
    }

    entry.snapshot.projections = projections
    adjustSnapshotBytes(entry, deltaBytes)
    entry.overheadBytes = nextOverhead
    if (evictPolicy === 'any') {
      enforceServerSnapshotQuotas(serverId, entry.key)
      enforceGlobalQuota(entry.key, undefined, evictedServers)
    }
    maybeBumpNetShrink(serverId, prevSrvBytes, prevSrvCount, prevTotalBytes, evictedServers)
    options?.onOutcome?.('stored')
    return true
  }

  function markStale(serverId: string, address: SessionAddressInput): void {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return
    const entry = snapshots.get(compositeKey(serverId, norm.addressKey))
    if (entry !== undefined) entry.stale = true
  }

  function getPage(serverId: string, address: SessionAddressInput, params: PageCacheKeyParams): unknown | undefined {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return undefined
    const entry = pages.get(pageCompositeKey(serverId, norm.addressKey, params))
    if (entry === undefined) return undefined
    touchPageLru(entry)
    return entry.value
  }

  function putPage(
    serverId: string,
    address: SessionAddressInput,
    params: PageCacheKeyParams,
    value: unknown,
  ): boolean {
    if (typeof serverId !== 'string' || serverId === '') return false
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return false

    const byteLength = estimateValueBytes(value)
    if (byteLength > maxSinglePageBytes || byteLength > maxPageBytes || byteLength > maxTotalBytes) {
      return false
    }

    const prevTotalBytes = snapshotBytesTotal + pageBytesTotal
    const key = pageCompositeKey(serverId, norm.addressKey, params)
    const existing = pages.get(key)
    if (existing !== undefined) removePage(existing)

    const entry: InternalPageEntry = {
      key,
      serverId,
      addressKey: norm.addressKey,
      sessionId: norm.sessionId,
      ...(norm.parentSessionId !== undefined ? { parentSessionId: norm.parentSessionId } : {}),
      byteLength,
      value,
    }
    pages.set(key, entry)
    pageBytesTotal += byteLength

    const evictedServers = new Set<string>()
    enforcePageSubBudget(key)
    enforceGlobalQuota(undefined, key, evictedServers)
    const totalShrank = snapshotBytesTotal + pageBytesTotal < prevTotalBytes
    if (evictedServers.size > 0 || totalShrank) {
      bumpReclaim({ serverIds: evictedServers, global: totalShrank })
    }
    return true
  }

  function clearOfflineTimer(serverId: string): void {
    const existing = offlineTimers.get(serverId)
    if (existing !== undefined) {
      clock.clearTimeout(existing)
      offlineTimers.delete(serverId)
    }
  }

  function markServerOffline(serverId: string): void {
    if (typeof serverId !== 'string' || serverId === '') return
    clearOfflineTimer(serverId)
    const timer = clock.setTimeout(() => {
      offlineTimers.delete(serverId)
      deleteServer(serverId)
    }, offlineTtlMs)
    unrefTimer(timer)
    offlineTimers.set(serverId, timer)
  }

  function markServerOnline(serverId: string): void {
    clearOfflineTimer(serverId)
  }

  function removeHandoffSlot(slot: InternalHandoffSlot, cleanup: boolean): void {
    if (!handoffs.delete(slot.key)) return
    clock.clearTimeout(slot.timer)
    if (cleanup) runHandoffCleanup(slot.payload)
  }

  function parkHandoff(serverId: string, address: SessionAddressInput, payload: HandoffPayload): void {
    const norm = normalizeSessionAddress(address)
    if (typeof serverId !== 'string' || serverId === '' || norm === undefined) {
      runHandoffCleanup(payload)
      return
    }
    const key = compositeKey(serverId, norm.addressKey)
    const existing = handoffs.get(key)
    if (existing !== undefined) removeHandoffSlot(existing, true)

    let slot!: InternalHandoffSlot
    const timer = clock.setTimeout(() => {
      if (handoffs.get(key) !== slot) return
      removeHandoffSlot(slot, true)
    }, handoffTtlMs)
    unrefTimer(timer)
    slot = {
      key,
      serverId,
      addressKey: norm.addressKey,
      sessionId: norm.sessionId,
      ...(norm.parentSessionId !== undefined ? { parentSessionId: norm.parentSessionId } : {}),
      payload,
      timer,
    }
    handoffs.set(key, slot)
  }

  function takeHandoff(serverId: string, address: SessionAddressInput): HandoffPayload | undefined {
    const norm = normalizeSessionAddress(address)
    if (norm === undefined) return undefined
    const key = compositeKey(serverId, norm.addressKey)
    const slot = handoffs.get(key)
    if (slot === undefined) return undefined
    removeHandoffSlot(slot, false)
    return slot.payload
  }

  function deleteSessionFamily(
    serverId: string,
    rootOrChildId: string,
    childrenOf?: (id: string) => Iterable<string> | undefined,
  ): void {
    if (typeof rootOrChildId !== 'string' || rootOrChildId === '') return
    const familyIds = new Set<string>([rootOrChildId])
    if (childrenOf !== undefined) {
      const queue = [rootOrChildId]
      while (queue.length > 0) {
        const current = queue.shift()!
        const children = childrenOf(current)
        if (children === undefined) continue
        for (const child of children) {
          if (typeof child === 'string' && child !== '' && !familyIds.has(child)) {
            familyIds.add(child)
            queue.push(child)
          }
        }
      }
    }

    const matchesFamily = (item: { serverId: string; sessionId: string; parentSessionId?: string }): boolean =>
      item.serverId === serverId &&
      (familyIds.has(item.sessionId) || (item.parentSessionId !== undefined && familyIds.has(item.parentSessionId)))

    let removedSnapshot = false
    let removedPage = false
    const srvMap = serverSnapshotMaps.get(serverId)
    if (srvMap !== undefined) {
      for (const entry of [...srvMap.values()]) {
        if (matchesFamily(entry)) {
          removeSnapshot(entry)
          removedSnapshot = true
        }
      }
    }
    for (const page of [...pages.values()]) {
      if (matchesFamily(page)) {
        removePage(page)
        removedPage = true
      }
    }
    for (const slot of [...handoffs.values()]) {
      if (matchesFamily(slot)) removeHandoffSlot(slot, true)
    }
    if (removedSnapshot) bumpReclaim({ serverId, global: true })
    else if (removedPage) bumpReclaim({ global: true })
  }

  function deleteServer(serverId: string): void {
    clearOfflineTimer(serverId)
    let removedSnapshot = false
    let removedPage = false
    const srvMap = serverSnapshotMaps.get(serverId)
    if (srvMap !== undefined) {
      for (const entry of [...srvMap.values()]) {
        removeSnapshot(entry)
        removedSnapshot = true
      }
    }
    for (const page of [...pages.values()]) {
      if (page.serverId === serverId) {
        removePage(page)
        removedPage = true
      }
    }
    for (const slot of [...handoffs.values()]) {
      if (slot.serverId === serverId) removeHandoffSlot(slot, true)
    }
    if (removedSnapshot) bumpReclaim({ serverId, global: true })
    else if (removedPage) bumpReclaim({ global: true })
  }

  function clearAll(): void {
    for (const serverId of [...offlineTimers.keys()]) {
      clearOfflineTimer(serverId)
    }
    for (const slot of [...handoffs.values()]) {
      removeHandoffSlot(slot, true)
    }
    const removedAny = snapshots.size > 0 || pages.size > 0
    snapshots.clear()
    serverSnapshotMaps.clear()
    serverBytes.clear()
    pages.clear()
    snapshotBytesTotal = 0
    pageBytesTotal = 0
    prewarmedCount = 0
    visitedCount = 0
    if (removedAny) {
      maxServerReclaimSeq += 1
      baseServerReclaimSeq = maxServerReclaimSeq
      serverReclaimSeqs.clear()
      globalReclaimSeq += 1
      notifyReclaim(undefined)
    }
  }

  function stats(): SessionHistoryCacheStats {
    return {
      totalBytes: snapshotBytesTotal + pageBytesTotal,
      snapshotBytes: snapshotBytesTotal,
      pageBytes: pageBytesTotal,
      snapshotCount: snapshots.size,
      pageCount: pages.size,
      handoffCount: handoffs.size,
      serverCount: serverSnapshotMaps.size,
      prewarmedCount,
      visitedCount,
    }
  }

  return {
    putSnapshot,
    putSnapshotWithOutcome,
    getSnapshot,
    peekSnapshotMeta,
    appendRecord,
    applyDelta,
    updateProjections,
    markStale,
    getPage,
    putPage,
    markServerOffline,
    markServerOnline,
    deleteSessionFamily,
    deleteServer,
    clearAll,
    parkHandoff,
    takeHandoff,
    stats,
    reclaimSeq,
    serverReclaimSeq,
    subscribeReclaim,
  }
}
