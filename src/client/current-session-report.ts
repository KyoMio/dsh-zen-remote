import { CURRENT_SESSION_STORAGE_KEY, currentSessionReportEquals, parseCurrentSessionStorage } from '../client-data/current-session.ts'
import type { CurrentSessionReport } from '../client-data/current-session.ts'
import { documentVisibility, type VisibilitySource } from '../client-data/remote-status.ts'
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
  visibility?: VisibilitySource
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
  const visibility = options.visibility ?? documentVisibility
  const intervalMs = options.intervalMs ?? CHECK_INTERVAL_MS

  type TickMode = 'visible' | 'hidden-change-only'

  let lastReported: CurrentSessionReport | undefined
  let lastReportedLang: 'zh' | 'en' | undefined
  let lastSentAt = 0
  const resendEveryMs = options.resendIntervalMs ?? RESEND_INTERVAL_MS
  let role: 'host' | 'client' | 'peer' | undefined
  let inFlight = false
  let pendingMode: TickMode | undefined
  let wasVisible = visibility.visible()
  let disposed = false
  let timer: ReturnType<typeof setInterval> | undefined
  let offVisibility: (() => void) | undefined

  const globalObj = globalThis as {
    window?: { addEventListener(type: string, fn: () => void): void, removeEventListener(type: string, fn: () => void): void }
  }

  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  const onStorage = (): void => {
    if (!disposed && visibility.visible()) tickOnce('visible', true)
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    pendingMode = undefined
    stopTimer()
    globalObj.window?.removeEventListener('storage', onStorage)
    if (offVisibility !== undefined) {
      offVisibility()
      offVisibility = undefined
    }
  }

  const tick = async (mode: TickMode): Promise<void> => {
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
    if (mode === 'visible' && !visibility.visible()) return
    const report = parseCurrentSessionStorage(readRaw())
    if (report.kind === 'unavailable') return
    const lang = readLang()
    const now = Date.now()
    // T66: inside the re-send window an unchanged value says nothing; once
    // the window passes, the CURRENT value re-posts even unchanged — the
    // backend may have been reset underneath the page. On visible -> hidden,
    // only sync actual changes so backgrounding never triggers a resend POST.
    const resendDue = mode === 'visible' && now - lastSentAt >= resendEveryMs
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

  const startTick = (mode: TickMode): void => {
    inFlight = true
    void tick(mode).finally(() => {
      inFlight = false
      if (disposed || pendingMode === undefined) {
        pendingMode = undefined
        return
      }
      const nextMode = pendingMode
      pendingMode = undefined
      if (nextMode === 'visible' && !visibility.visible()) return
      startTick(nextMode)
    })
  }

  const tickOnce = (mode: TickMode = 'visible', queueIfBusy = false): void => {
    if (disposed) return
    if (inFlight) {
      if (queueIfBusy) pendingMode = mode
      return
    }
    startTick(mode)
  }

  const startTimer = (): void => {
    if (disposed || timer !== undefined) return
    timer = setInterval(() => { tickOnce('visible') }, intervalMs)
  }

  const onVisibility = (): void => {
    if (disposed) return
    const nextVisible = visibility.visible()
    if (nextVisible) {
      wasVisible = true
      tickOnce('visible', true)
      startTimer()
    } else {
      stopTimer()
      if (wasVisible) {
        wasVisible = false
        tickOnce('hidden-change-only', true)
      }
    }
  }

  globalObj.window?.addEventListener('storage', onStorage)
  offVisibility = visibility.subscribe(onVisibility)
  if (wasVisible) {
    tickOnce('visible')
    startTimer()
  }
  return dispose
}

export function mountCurrentSessionReporter(ctx: { effect(fn: () => () => void, name: string): void }, options: CurrentSessionReporterOptions = {}): void {
  ctx.effect(() => startCurrentSessionReporter(options), 'dsh-zen-remote: current-session report')
}
