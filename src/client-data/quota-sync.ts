import { parseRelayQuotaState, type RelayQuotaState } from '../peer/version-sync.ts'

export const QUOTA_SYNC_EVENT = 'dsh-zen-quota-status-sync'

const QUOTA_SYNC_KEY = '__DSH_ZEN_QUOTA_SYNC__'

type QuotaSyncSource = 'pwa' | 'store' | 'pill'

interface SharedQuotaPayload {
  readonly relayQuotaState?: RelayQuotaState
  readonly relayQuotaExhausted: boolean
  readonly relayQuotaActionOrigins: readonly string[]
}

interface SharedQuotaSyncState {
  nextReqId: number
  appliedReqId: number
  seq: number
  latest: SharedQuotaPayload | null
}

function resolveSyncHost(explicitWin?: unknown): (Record<string, unknown> & {
  dispatchEvent?: (ev: Event) => boolean
}) | undefined {
  if (explicitWin !== undefined && explicitWin !== null && typeof explicitWin === 'object') {
    return explicitWin as Record<string, unknown> & { dispatchEvent?: (ev: Event) => boolean }
  }
  if (typeof window !== 'undefined' && window !== null) {
    return window as unknown as Record<string, unknown> & { dispatchEvent?: (ev: Event) => boolean }
  }
  return undefined
}

function getOrCreateSyncState(host: Record<string, unknown>): SharedQuotaSyncState | null {
  try {
    const existing = host[QUOTA_SYNC_KEY]
    if (existing !== null && existing !== undefined && typeof existing === 'object' && !Array.isArray(existing)) {
      const record = existing as Partial<SharedQuotaSyncState>
      if (typeof record.nextReqId !== 'number' || !Number.isFinite(record.nextReqId)) record.nextReqId = 0
      if (typeof record.appliedReqId !== 'number' || !Number.isFinite(record.appliedReqId)) record.appliedReqId = 0
      if (typeof record.seq !== 'number' || !Number.isFinite(record.seq)) record.seq = 0
      if (record.latest === undefined) record.latest = null
      return record as SharedQuotaSyncState
    }
    const created: SharedQuotaSyncState = { nextReqId: 0, appliedReqId: 0, seq: 0, latest: null }
    host[QUOTA_SYNC_KEY] = created
    return created
  } catch {
    return null
  }
}

function normalizeOrigins(raw: unknown, gatewayOrigin?: unknown, gatewayConsoleUrl?: unknown): string[] {
  const out: string[] = []
  const add = (candidate: unknown): void => {
    if (typeof candidate !== 'string') return
    const trimmed = candidate.trim()
    if (trimmed === '') return
    try {
      const parsed = new URL(trimmed)
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== 'null' && !out.includes(parsed.origin)) {
        out.push(parsed.origin)
      }
    } catch {
    }
  }
  if (Array.isArray(raw)) {
    for (const item of raw) add(item)
  }
  add(gatewayOrigin)
  add(gatewayConsoleUrl)
  return out
}

function normalizePayload(raw: unknown): SharedQuotaPayload | null {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const origins = normalizeOrigins(
    record.relayQuotaActionOrigins,
    record.gatewayOrigin,
    record.gatewayConsoleUrl,
  )
  const parsedState = parseRelayQuotaState(record.relayQuotaState, origins) ?? undefined
  return {
    ...(parsedState !== undefined ? { relayQuotaState: parsedState } : {}),
    relayQuotaExhausted: record.relayQuotaExhausted === true,
    relayQuotaActionOrigins: origins,
  }
}

export function beginQuotaSyncRequest(explicitWin?: unknown): number {
  const host = resolveSyncHost(explicitWin)
  if (host === undefined) return 0
  const state = getOrCreateSyncState(host)
  if (state === null) return 0
  state.nextReqId += 1
  return state.nextReqId
}

export function publishQuotaSyncPayload(
  reqId: number,
  rawPayload: unknown,
  source: QuotaSyncSource,
  _storeView?: object,
  explicitWin?: unknown,
): void {
  const host = resolveSyncHost(explicitWin)
  if (host === undefined) return
  const state = getOrCreateSyncState(host)
  if (state === null) return
  if (reqId > 0 && reqId < state.appliedReqId) return
  if (reqId > state.appliedReqId) {
    state.appliedReqId = reqId
  }
  state.seq += 1
  state.latest = normalizePayload(rawPayload)
  try {
    if (typeof host.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      host.dispatchEvent(new CustomEvent(QUOTA_SYNC_EVENT, { detail: { seq: state.seq, source } }))
    }
  } catch {
  }
}

interface QuotaSyncReadResult {
  readonly initialized: boolean
  readonly payload: SharedQuotaPayload | null
}

export function readQuotaSyncState(explicitWin?: unknown): QuotaSyncReadResult {
  const host = resolveSyncHost(explicitWin)
  if (host === undefined) return { initialized: false, payload: null }
  try {
    const existing = host[QUOTA_SYNC_KEY]
    if (existing === null || existing === undefined || typeof existing !== 'object' || Array.isArray(existing)) {
      return { initialized: false, payload: null }
    }
    const record = existing as Partial<SharedQuotaSyncState>
    if (typeof record.seq !== 'number' || !Number.isFinite(record.seq) || record.seq <= 0) {
      return { initialized: false, payload: null }
    }
    const latest = record.latest
    if (latest === null || latest === undefined) {
      return { initialized: true, payload: null }
    }
    return { initialized: true, payload: normalizePayload(latest) }
  } catch {
    return { initialized: false, payload: null }
  }
}
