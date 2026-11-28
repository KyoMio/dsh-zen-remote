import { CURRENT_SESSION_STORAGE_KEY, currentSessionReportEquals, parseCurrentSessionStorage } from '../client-data/current-session.ts'
import type { CurrentSessionReport } from '../client-data/current-session.ts'
import { probeClientConfigRole } from './remote-share-register.ts'

const CURRENT_SESSION_ROUTE = '/_dsh/zen-remote/client/current-session'

const CHECK_INTERVAL_MS = 1_000

/**
 * How often the current value is re-sent even when unchanged (T66): the
 * reporter otherwise posts only CHANGES, but the backend can be reset
 * underneath the page — a plugin row reload re-runs apply() and drops its
 * stored value — leaving the page convinced it already reported. One
 * unconditional re-post per window keeps the two ends converging without
 * waiting for the user to navigate.
 */
const RESEND_INTERVAL_MS = 30_000

interface StorageLike {
  getItem(key: string): string | null
}

export interface CurrentSessionReporterOptions {
  storage?: StorageLike
  fetchImpl?: (url: string, init: RequestInit) => Promise<unknown>
  probeRole?: () => Promise<'host' | 'client' | 'peer' | undefined>
  route?: string
  intervalMs?: number
  resendIntervalMs?: number
  getLang?: () => 'zh' | 'en' | undefined
}

type ReportableReport = Exclude<CurrentSessionReport, { kind: 'unavailable' }>

export function startCurrentSessionReporter(options: CurrentSessionReporterOptions = {}): () => void {
  const readRaw = (): string | null | undefined => {
    const storage = options.storage ?? (globalThis as { localStorage?: StorageLike | null }).localStorage
    if (storage === null || storage === undefined || typeof storage.getItem !== 'function') return undefined
    try {
      return storage.getItem(CURRENT_SESSION_STORAGE_KEY)
    } catch {
      return undefined
    }
  }
  const readLang = (): 'zh' | 'en' | undefined => {
    if (options.getLang !== undefined) return options.getLang()
    const doc = (globalThis as { document?: { documentElement?: { lang?: unknown } } }).document
    const htmlLang = doc?.documentElement?.lang
    if (typeof htmlLang === 'string' && htmlLang !== '') {
      return htmlLang.toLowerCase().startsWith('zh') ? 'zh' : 'en'
    }
    return undefined
  }
  const post = (report: ReportableReport, lang: 'zh' | 'en' | undefined): Promise<unknown> => {
    const doFetch = options.fetchImpl ?? fetch
    const base = report.kind === 'open' ? { sessionId: report.sessionId } : { sessionId: null }
    const body = lang !== undefined ? { ...base, lang } : base
    return doFetch(options.route ?? CURRENT_SESSION_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    })
  }
  const probeRole = options.probeRole ?? probeClientConfigRole

  let lastReported: CurrentSessionReport | undefined
  let lastReportedLang: 'zh' | 'en' | undefined
  let lastSentAt = 0
  const resendEveryMs = options.resendIntervalMs ?? RESEND_INTERVAL_MS
  let role: 'host' | 'client' | 'peer' | undefined
  let inFlight = false

  const tick = async (): Promise<void> => {
    if (role === undefined) {
      const answer = await probeRole()
      if (answer !== undefined) role = answer
    }
    if (role !== 'client' && role !== 'peer') return
    const report = parseCurrentSessionStorage(readRaw())
    if (report.kind === 'unavailable') return
    const lang = readLang()
    const now = Date.now()
    // T66: inside the re-send window an unchanged value says nothing; once
    // the window passes, the CURRENT value re-posts even unchanged — the
    // backend may have been reset underneath the page.
    const resendDue = now - lastSentAt >= resendEveryMs
    if (
      !resendDue &&
      lastReported !== undefined &&
      currentSessionReportEquals(report, lastReported) &&
      lang === lastReportedLang
    ) {
      return
    }
    try {
      await post(report, lang)
      lastReported = report
      lastReportedLang = lang
      lastSentAt = now
    } catch {
    }
  }
  const tickOnce = (): void => {
    if (inFlight) return
    inFlight = true
    void tick().finally(() => { inFlight = false })
  }

  const globalObj = globalThis as {
    window?: { addEventListener(type: string, fn: () => void): void, removeEventListener(type: string, fn: () => void): void }
    document?: { addEventListener(type: string, fn: () => void): void, removeEventListener(type: string, fn: () => void): void }
  }
  const onStorage = (): void => { tickOnce() }
  const onVisibility = (): void => { tickOnce() }
  globalObj.window?.addEventListener('storage', onStorage)
  globalObj.document?.addEventListener('visibilitychange', onVisibility)
  const timer = setInterval(() => { tickOnce() }, options.intervalMs ?? CHECK_INTERVAL_MS)
  tickOnce()
  return () => {
    clearInterval(timer)
    globalObj.window?.removeEventListener('storage', onStorage)
    globalObj.document?.removeEventListener('visibilitychange', onVisibility)
  }
}

export function mountCurrentSessionReporter(ctx: { effect(fn: () => () => void, name: string): void }, options: CurrentSessionReporterOptions = {}): void {
  ctx.effect(() => startCurrentSessionReporter(options), 'dsh-zen-remote: current-session report')
}
