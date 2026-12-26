/**
 * Session-sharing data for the browser half (T33b + T33b-fix): the
 * shared-session table behind the three entry points (session "…" menu
 * item, title-row remote icon, settings-page shared list).
 * Browser-import-free so test/shares-store.test.mjs drives it directly with a
 * fake fetch:
 *
 * - `parseSharesBody(body, now)` maps the `GET /_dsh/zen-remote/admin/shares`
 *   body (T33a: `{ ok, shares:[{ sessionId, sharedAt, lastActivityAt, busy,
 *   remainingMs(null=忙碌), viewers, title }] }`) into tolerant view entries,
 *   each stamped with the parse time so `describeShare` can let the idle
 *   countdown tick between polls;
 * - `describeShare(entry, now, t?)` maps one entry (or the absence of one)
 *   to the icon's three states — off / on / watched (a desktop client is
 *   viewing) — plus the hover line (idle time left, or the busy copy);
 * - `shareFailText(outcome, action, t)` maps a refused share/unshare to the
 *   one-line `window.alert` copy, keyed by the server's error code;
 * - `createSharesStore(fetchImpl, visibility?, pollMs?)` is the subscription
 *   store every part shares. The ROLE gates everything (T33b-fix): until
 *   the registration wires a role nothing polls and nothing renders; only
 *   a host polls. A failed GET — 404 during a plugin reload, a dropped
 *   connection, anything — fails exactly its own round: the last table
 *   stays on screen and the next tick asks again; no latch, no permanent
 *   shutdown. The poll cadence is visibility-shaped: the timer only runs
 *   while the page is visible, becoming visible pulls once immediately;
 * - `getSharesStore()` is the page-wide singleton the registered components
 *   read, so exactly one poll loop exists no matter how many parts mount.
 */

import { isVirtual } from '../virtual-id.ts'
import { createLatestGate } from './settings-form.ts'
import { zh } from '../client/locales.ts'

export const ADMIN_SHARES_ROUTE = '/_dsh/zen-remote/admin/shares'

export interface ShareEntryView {
  sessionId: string
  sharedAt: number
  lastActivityAt: number
  busy: boolean
  remainingMs: number | null
  viewers: number
  title: string | null
  asOf: number
}

export interface SharesSnapshot {
  role: 'unknown' | 'host' | 'client'
  /** One GET has answered ok — parts render nothing before this. */
  ready: boolean
  entries: readonly ShareEntryView[]
}

export type ShareTextKey =
  | 'shareRemoteStateOff'
  | 'shareRemoteBusy'
  | 'shareRemoteRemainingHours'
  | 'shareRemoteRemainingMinutes'
  | 'settings.shareViewers'

export type ShareTextFormatter = (key: ShareTextKey, params?: Record<string, number>) => string

function interpolate(text: string, params: Record<string, number> | undefined): string {
  return params === undefined ? text : text.replace(/\{(\w+)\}/g, (raw, key: string) => (
    Object.hasOwn(params, key) ? String(params[key]) : raw
  ))
}

export function createZhShareFormatter(): ShareTextFormatter {
  return (key, params) => interpolate(zh[key], params)
}

export interface ShareDescription {
  state: 'off' | 'on' | 'watched'
  remainingText: string
  viewerText?: string
}

export function describeShare(
  entry: ShareEntryView | undefined | null,
  now: number,
  t: ShareTextFormatter = createZhShareFormatter(),
): ShareDescription {
  if (entry === undefined || entry === null) return { state: 'off', remainingText: t('shareRemoteStateOff') }
  const remaining = entry.remainingMs
  const viewers = entry.viewers
  if (entry.busy || remaining === null) {
    const remainingText = t('shareRemoteBusy')
    if (viewers > 0) {
      return { state: 'watched', remainingText, viewerText: t('settings.shareViewers', { count: viewers }) }
    }
    return { state: 'on', remainingText }
  }
  const left = Math.max(0, remaining - Math.max(0, now - entry.asOf))
  const minutes = Math.max(1, Math.ceil(left / 60_000))
  const remainingText = minutes >= 60
    ? t('shareRemoteRemainingHours', { count: Math.round(left / 3_600_000) })
    : t('shareRemoteRemainingMinutes', { count: minutes })
  if (viewers > 0) {
    return { state: 'watched', remainingText, viewerText: t('settings.shareViewers', { count: viewers }) }
  }
  return { state: 'on', remainingText }
}

export function parseSharesBody(body: unknown, now: number): ShareEntryView[] {
  const raw = body !== null && typeof body === 'object'
    ? (body as { shares?: unknown }).shares
    : undefined
  if (!Array.isArray(raw)) return []
  const entries: ShareEntryView[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    if (typeof row.sessionId !== 'string' || row.sessionId === '') continue
    const finite = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) ? value : undefined
    const remaining = row.remainingMs === null ? null : finite(row.remainingMs) ?? null
    entries.push({
      sessionId: row.sessionId,
      sharedAt: finite(row.sharedAt) ?? 0,
      lastActivityAt: finite(row.lastActivityAt) ?? 0,
      // On the wire remainingMs is null exactly when the session is busy.
      busy: row.busy === true || remaining === null,
      remainingMs: remaining,
      viewers: Math.max(0, Math.trunc(finite(row.viewers) ?? 0)),
      title: typeof row.title === 'string' && row.title !== '' ? row.title : null,
      asOf: now,
    })
  }
  return entries
}

export type ShareActionOutcome =
  | { ok: true }
  | { ok: false, code?: string, message?: string }

export type ShareAction = 'share' | 'unshare' | 'unshare-all'

export type ShareFailTextKey = 'shareRemoteFailSubagent' | 'shareRemoteFailEmpty' | 'shareRemoteFailGeneric'
export type ShareFailTextFormatter = (key: ShareFailTextKey) => string

export function shareFailText(outcome: { ok: boolean, code?: string }, action: ShareAction, t: ShareFailTextFormatter): string {
  if (action === 'share') {
    if (outcome.code === 'subagent-session') return t('shareRemoteFailSubagent')
    if (outcome.code === 'no-session') return t('shareRemoteFailEmpty')
  }
  return t('shareRemoteFailGeneric')
}

export type ShareCardFormatterKey =
  | ShareTextKey
  | 'shareRemoteStateOn'
  | 'settings.shareViewers'
export type ShareCardFormatter = (key: ShareCardFormatterKey, params?: Record<string, unknown>) => string

export interface ShareCardRemoteView {
  visible: boolean
  shared: boolean
  line: string
}

export function shareCardRemoteView(args: {
  sessionId?: string | undefined
  ready: boolean
  role: SharesSnapshot['role']
  subagent: boolean
  entry: ShareEntryView | undefined
  now: number
  t: ShareCardFormatter
}): ShareCardRemoteView {
  if (!args.ready || args.role !== 'host' || args.subagent || (args.sessionId !== undefined && isVirtual(args.sessionId))) {
    return { visible: false, shared: false, line: '' }
  }
  const entry = args.entry
  const shared = entry !== undefined
  const parts: string[] = [shared ? args.t('shareRemoteStateOn') : args.t('shareRemoteStateOff')]
  if (entry !== undefined) {
    if (entry.viewers > 0) parts.push(args.t('settings.shareViewers', { count: entry.viewers }))
    parts.push(describeShare(entry, args.now, args.t).remainingText)
  }
  return { visible: true, shared, line: parts.join(' · ') }
}

/** Whether the page is currently visible, plus change notifications — the
 * seam that keeps the poll cadence visibility-shaped while staying
 * testable (the check script injects a controllable source). */
export interface VisibilitySource {
  visible(): boolean
  subscribe(listener: () => void): () => void
}

export const documentVisibility: VisibilitySource = {
  visible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  subscribe: (listener) => {
    if (typeof document === 'undefined') return () => {}
    document.addEventListener('visibilitychange', listener)
    return () => { document.removeEventListener('visibilitychange', listener) }
  },
}

export interface SharesStore {
  getSnapshot(): SharesSnapshot
  subscribe(listener: () => void): () => void
  setRole(role: 'host' | 'client'): void
  refresh(): Promise<boolean>
  share(sessionId: string): Promise<ShareActionOutcome>
  unshare(sessionId: string): Promise<ShareActionOutcome>
  unshareAll(): Promise<ShareActionOutcome>
}

export const SHARES_POLL_MS = 30_000

/**
 * Build one store over an injectable fetch and visibility source. The GET is
 * latest-wins (T16's gate): an earlier request answering late never
 * overwrites a newer table. Every GET failure fails its own round only —
 * the last ready table stays up and the next tick retries (a plugin reload
 * serving a few 404s must not blind the page until reload). The timer is
 * real while visible and gone while hidden; becoming visible pulls once
 * immediately. `pollMs` exists for the check script: the shipped cadence is
 * far too slow for a test to observe, so tests run a few cycles at 5 ms.
 */
export function createSharesStore(
  fetchImpl: typeof fetch,
  visibility: VisibilitySource = documentVisibility,
  pollMs: number = SHARES_POLL_MS,
): SharesStore {
  const gate = createLatestGate()
  const listeners = new Set<() => void>()
  let role: SharesSnapshot['role'] = 'unknown'
  let snapshot: SharesSnapshot = Object.freeze({ role, ready: false, entries: Object.freeze([]) })
  let timer: ReturnType<typeof setInterval> | undefined
  let offVisibility: (() => void) | undefined

  const publish = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const shareEntriesEqual = (a: readonly ShareEntryView[], b: readonly ShareEntryView[]): boolean => {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      const left = a[i]!
      const right = b[i]!
      if (
        left.sessionId !== right.sessionId
        || left.sharedAt !== right.sharedAt
        || left.lastActivityAt !== right.lastActivityAt
        || left.busy !== right.busy
        || left.remainingMs !== right.remainingMs
        || left.viewers !== right.viewers
        || left.title !== right.title
      ) {
        return false
      }
    }
    return true
  }

  const applyBody = (body: unknown): void => {
    const nextEntries = parseSharesBody(body, Date.now())
    if (snapshot.ready && snapshot.role === role && shareEntriesEqual(snapshot.entries, nextEntries)) {
      return
    }
    snapshot = Object.freeze({
      role,
      ready: true,
      entries: Object.freeze(nextEntries),
    })
    publish()
  }

  const refresh = async (): Promise<boolean> => {
    if (role !== 'host') return false
    const ticket = gate.next()
    try {
      const res = await fetchImpl(ADMIN_SHARES_ROUTE, { cache: 'no-store' })
      if (!gate.isLatest(ticket)) return false
      if (!res.ok) return false
      const body = await res.json().catch(() => undefined) as unknown
      if (body === undefined || (body as { ok?: unknown }).ok !== true) return false
      if (!gate.isLatest(ticket)) return false
      applyBody(body)
      return true
    } catch {
      return false
    }
  }

  const post = async (payload: Record<string, unknown>): Promise<ShareActionOutcome> => {
    let outcome: ShareActionOutcome = { ok: false }
    try {
      const res = await fetchImpl(ADMIN_SHARES_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = await res.json().catch(() => ({})) as { ok?: unknown, error?: { code?: unknown, message?: unknown } }
      if (res.ok && body.ok === true) outcome = { ok: true }
      else {
        outcome = { ok: false }
        const error = body.error !== null && typeof body.error === 'object' ? body.error : {}
        if (typeof error.code === 'string') outcome.code = error.code
        if (typeof error.message === 'string') outcome.message = error.message
      }
    } catch {
      outcome = { ok: false }
    }
    if (outcome.ok) await refresh()
    return outcome
  }

  const startTimer = (): void => {
    if (timer === undefined) timer = setInterval(() => { void refresh() }, pollMs)
  }

  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  const onVisibility = (): void => {
    if (role !== 'host' || listeners.size === 0) return
    if (visibility.visible()) {
      void refresh()
      startTimer()
    } else {
      stopTimer()
    }
  }

  const syncPolling = (): void => {
    const shouldRun = role === 'host' && listeners.size > 0
    if (!shouldRun) {
      stopTimer()
      if (offVisibility !== undefined) {
        offVisibility()
        offVisibility = undefined
      }
      return
    }
    if (offVisibility === undefined) offVisibility = visibility.subscribe(onVisibility)
    if (!visibility.visible()) {
      stopTimer()
      return
    }
    if (timer === undefined) {
      void refresh()
      startTimer()
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      syncPolling()
      return () => {
        listeners.delete(listener)
        syncPolling()
      }
    },
    setRole(next: 'host' | 'client'): void {
      if (role === next) return
      role = next
      syncPolling()
      snapshot = Object.freeze({ ...snapshot, role })
      publish()
    },
    refresh,
    share: (sessionId: string) => post({ action: 'share', sessionId }),
    unshare: (sessionId: string) => post({ action: 'unshare', sessionId }),
    unshareAll: () => post({ action: 'unshare-all' }),
  }
}

let singleton: SharesStore | undefined

export function getSharesStore(): SharesStore {
  singleton ??= createSharesStore((input, init) => fetch(input, init))
  return singleton
}

/**
 * The subscribe face the title-row icon hands `useSyncExternalStore`: on
 * the phone shell (a non-desktop-shell viewport at or under 767px) the
 * mobile stylesheet blanket-hides every `conversation.session.header.actions`
 * entry (styles/header.css.ts), so the icon would never be seen — it does
 * not subscribe either, and a subscription that never opens never polls.
 * Pure over (store, phoneShell) so the desktop-gate test drives it with a
 * counting fake fetch.
 */
export function subscribeIfNotPhoneShell(store: SharesStore, phoneShell: boolean, listener: () => void): () => void {
  return phoneShell ? () => {} : store.subscribe(listener)
}

/**
 * The subscribe face the info-card row (T67) hands `useSyncExternalStore`:
 * the shares table is subscribed ONLY while the sheet is open — a
 * subscription is what keeps the 30 s admin/shares poll alive, and the
 * phone shell must not keep that polling through the gateway. Pure over
 * (store, open) so behavior tests drive it with a counting fake fetch;
 * closing the sheet returns the no-op unsubscribes and the poll stops.
 */
export function subscribeWhileOpen(store: SharesStore, open: boolean, listener: () => void): () => void {
  return open ? store.subscribe(listener) : () => {}
}
