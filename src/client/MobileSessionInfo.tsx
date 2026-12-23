import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  IconArchiveOutlineRegular,
  IconBranchOutlineRegular,
  IconCloseOutlineRegular,
  IconDownloadOutlineRegular,
  IconEditOutlineRegular,
  IconShareOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { shareCardRemoteView, shareFailText, subscribeWhileOpen } from '../client-data/shares.ts'
import type { SharesStore } from '../client-data/shares.ts'
import { useFocusTrap } from './a11y/useFocusTrap.ts'
import { workspaceTitleOf } from './compat/store.ts'
import { agentPresetOf } from './compat/types.ts'
import type { RenameResult, SessionId, UseJobs } from './compat/types.ts'
import { NS } from './locales.ts'
import { FormError } from './LiveRegion.tsx'
import { GO_HOME_EVENT, SESSION_INFO_EVENT } from './nav-store.ts'
import { hasLayer, popLayer, pushLayer, unwindFromLayer } from './history-nav.ts'
import { fetchShareExport, ShareFetchError } from './share/fetch-share.ts'
import type { ShareExportData, ShareRange } from './share/fetch-share.ts'
import { deliverShareImage, deliverShareImages } from './share/share-flow.ts'
import { stitchSliceBlobs, supportsPngStitch } from './share/png-stitch.ts'
import { rasterizeShareCard, ShareRasterizeError } from './share/rasterize.ts'
import { ShareCard } from './share/share-card.tsx'
import type { ShareCardCopy } from './share/share-card.tsx'
import { ShareRangeSheet } from './share/share-sheet.tsx'
import type { SharePreset } from './share/share-sheet.tsx'

/** Layer id for the info sheet, so Android back closes it before leaving the session. */
const INFO_LAYER = 'session-info'
/**
 * Layer id for the share-range sheet. Pushed ON TOP of the info layer's own
 * entry, so one back gesture closes exactly the picker — never both layers
 * at once (the one-direction rule in history-nav.ts).
 */
const SHARE_LAYER = 'session-info-share'
import { useViewTabs } from './MobileSessionHeader.tsx'

const PHONE_QUERY = '(max-width: 767px)'

function readIsPhone(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(PHONE_QUERY).matches
    : true
}

/** Live phone-breakpoint flag; non-browser environments default to phone so existing tests stay phone-scoped. */
function useIsPhone(): boolean {
  const [isPhone, setIsPhone] = useState(() => readIsPhone())
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(PHONE_QUERY)
    const onChange = (event: MediaQueryListEvent): void => setIsPhone(event.matches)
    setIsPhone(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return isPhone
}

// Type-only: pulls the 'sessionStats' / 'tokenUsage' SessionProjectionMap
// merges into the program so useProjection('sessionStats' | 'tokenUsage')
// below type-checks (see appendix D: the official StatsLine, the only other
// consumer, lives in dsh-client-ui-conversation but never re-exports these
// merges from a file this package's type graph reaches — devDependencies +
// tsconfig.client.json path entries added for exactly this).
import type {} from '@deepseek-ai/dsh-session-stats/client'
import type {} from '@deepseek-ai/dsh-token-meter/client'

export type MobileSessionInfoProps =
  & PropsRuntime<'conversation.session.header.utilities'>
  & PropsLocale<typeof NS>
  & {
    forkSession: (sessionId: SessionId) => Promise<SessionId>
    /** Bound ctx.uiWorkspace.openSession(id) — lands on the freshly forked session. */
    openSession: (id: SessionId) => void
    /** Bound ctx.sessions.binding(id)?.session.rename(title); undefined when the binding is gone. */
    renameSession: (sessionId: SessionId, title: string) => RenameResult | undefined
    archiveSession: (sessionId: SessionId) => Promise<void>
    /** Bound ctx.sessionLogDownload.download(sessionId) — owns its own progress/result modal. */
    downloadSessionLog: (sessionId: SessionId) => Promise<void>
    /**
     * Job-roster hook, always present (fixed empty source when the `jobs`
     * service is absent — see index.tsx activityInject — so the hook is
     * called on every render and the hook count never varies).
     */
    useJobs: UseJobs
    watchRows: (sessionId: SessionId) => () => void
    /**
     * The page-wide shares store (T67) — the SAME singleton the title-row
     * icon and the menu item read, so this row adds no second poll loop.
     * Subscribed ONLY while the sheet is open (the phone shell must not
     * keep a 30 s admin/shares GET alive behind the gateway — the same
     * rule that keeps the icon unsubscribed there).
     */
    shares: SharesStore
  }

/* ---- StatsLine-identical formatting -------------------------------------
 * Ported (not imported — the source functions are module-private to
 * StatsLine.tsx) from dsh-client-ui-conversation lib/client.js:2755-2787
 * (verified 2026-08-17). The "口径对齐官方" requirement is digit-for-digit,
 * not just look-alike, so the algorithm is copied exactly. */

function formatTokens(n: number): string {
  const scaled = (v: number) => (v >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10))
  if (n < 1e3) return String(n)
  if (n < 1e6) return `${scaled(n / 1e3)}K`
  return `${scaled(n / 1e6)}M`
}

function formatDuration(ms: number): string {
  const s = ms / 1e3
  if (s < 60) return `${Math.round(s * 10) / 10}s`
  const whole = Math.round(s)
  return `${Math.floor(whole / 60)}m${whole % 60}s`
}

/**
 * Decode-throughput figure: whole tokens from ten up, one decimal below.
 * Ported digit-for-digit from dsh-client-ui-chat lib/client.js
 * formatTokensPerSecond (DSH 0.2.x TurnUsagePanel; verified 2026-10-30),
 * which also owns the "{tps} tok/s" unit the cell appends.
 */
function formatTokensPerSecond(tps: number): string {
  const clamped = Math.max(0, tps)
  return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10)
}

function billedInputTokens(usage: { uncachedInputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }): number {
  return usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
}

/**
 * Cache-hit share of prompt-side input over the whole durable log; null when
 * nothing was billed. Returned unrounded — the cell is the headline figure
 * now and shows one decimal, so rounding here would throw that digit away.
 */
function cacheHitPercent(usage: { cacheReadTokens: number; uncachedInputTokens: number; cacheWriteTokens: number }): number | null {
  const denominator = billedInputTokens(usage)
  return denominator === 0 ? null : (usage.cacheReadTokens / denominator) * 100
}

const NA = '—'

/**
 * Session-info sheet: the bottom sheet that gathers everything S3 pulled off
 * the composer (the official stats strip) and everything S2 left out of the
 * header (Chat/Trajectory as a real control, badges, session actions).
 *
 * Registered as a SECOND entry on `conversation.session.header.utilities` —
 * session scope, sibling to the ⓘ button that opens it
 * (MobileSessionHeader.tsx dispatches {@link SESSION_INFO_EVENT}).
 *
 * Mount-point choice (the plan's own tradeoff to weigh): this needs
 * `useProjection`/`sessionId` for the stats grid, and those are
 * session-scope-only standard props — `header.utilities` has them,
 * `shell.overlay` (S1's other option) does not. `shell.overlay` would have
 * gained nothing in exchange (GlobalStandardProps — `useSessions` for the
 * badges/subagent-count — is unconditional on every slot per
 * `PropsRuntime`, so this component gets it here for free too) while
 * running into a real problem: shell.overlay content renders inside the
 * `pI_x6G_overlayLayer`, a z-index:20 stacking context (AGENTS.md), and the
 * composer's own permission/model bottom sheets sit at z:60 — a
 * shell.overlay-hosted info sheet would render BEHIND an open composer
 * menu. Mounting inside the header's own DOM (outside that capped layer)
 * lets this sheet's z-index clear every other phone-shell float.
 */
export function MobileSessionInfo({
  sessionId,
  useSessions,
  useProjection,
  forkSession,
  openSession,
  renameSession,
  archiveSession,
  downloadSessionLog,
  useJobs,
  watchRows,
  shares,
  t,
}: MobileSessionInfoProps) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(busy)
  busyRef.current = busy
  const [error, setError] = useState<string | null>(null)
  // Degraded-outcome notice (review 07+08): the multi-file delivery SUCCEEDED,
  // so "操作失败：…" would lie — this row says what the user actually got,
  // without the error template. Rendered in its own row (below), never through
  // setError.
  const [notice, setNotice] = useState<string | null>(null)
  const [shareOpen, setShareOpen] = useState(false)
  const [shareData, setShareData] = useState<ShareExportData | null>(null)
  const shareCardHostRef = useRef<HTMLDivElement>(null)
  // T67: the remote-access row's own busy flag — distinct from the sheet's
  // global one, so a slow share/unshare POST greys only this switch.
  const [remoteBusy, setRemoteBusy] = useState(false)
  const isPhone = useIsPhone()
  const wasPhoneRef = useRef(isPhone)
  const shareRunSeqRef = useRef(0)
  const shareDataSeqRef = useRef(0)
  // T68: the description line's id, so the switch can name it for screen
  // readers (aria-describedby) — the line is the state explanation the
  // switch itself carries no visible text for.
  const remoteDescId = useId()

  // T67: the shares table is subscribed ONLY while the sheet is open — a
  // subscription is what keeps the store's 30 s admin/shares poll running,
  // and the phone shell must not keep that alive behind the gateway (the
  // same rule that leaves the title-row icon unsubscribed here). Opening
  // also pulls once right away: the row must show the CURRENT table, not
  // wait out the cadence.
  const shareSnap = useSyncExternalStore(
    useCallback(
      (onStoreChange: () => void) => subscribeWhileOpen(shares, open, onStoreChange),
      [shares, open],
    ),
    () => shares.getSnapshot(),
  )
  useEffect(() => {
    if (!open) return
    void shares.refresh()
  }, [open, shares])

  // Desktop / tablet breakpoints (>= 768px) are the official shell's own
  // surface: the info sheet and its share-range picker belong to the phone
  // shell only. Trigger on the true -> false edge only (deps = [isPhone]) so
  // a re-render before the delayed popstate cannot rewind history twice.
  useEffect(() => {
    const wasPhone = wasPhoneRef.current
    wasPhoneRef.current = isPhone
    if (isPhone || !wasPhone) return
    shareRunSeqRef.current += 1
    if (hasLayer(INFO_LAYER)) unwindFromLayer(INFO_LAYER)
    else if (hasLayer(SHARE_LAYER)) popLayer(SHARE_LAYER)
    setShareOpen(false)
    setShareData(null)
    setBusy(false)
    setOpen(false)
  }, [isPhone])

  useEffect(() => () => {
    shareRunSeqRef.current += 1
    shareDataSeqRef.current += 1
  }, [])

  useEffect(() => {
    const onOpen = (): void => {
      if (!readIsPhone()) return
      setError(null)
      setNotice(null)
      setOpen(true)
      // Stack a history entry on top of the session's: Android back now
      // closes this sheet first and only then leaves the session.
      pushLayer({
        id: INFO_LAYER,
        close: () => {
          shareRunSeqRef.current += 1
          shareDataSeqRef.current += 1
          setOpen(false)
        },
        isBusy: () => busyRef.current
          || document.querySelector('[data-mobile-nav="info-sheet"]')?.getAttribute('aria-busy') === 'true',
      })
    }
    window.addEventListener(SESSION_INFO_EVENT, onOpen)
    return () => window.removeEventListener(SESSION_INFO_EVENT, onOpen)
  }, [])

  const tabs = useViewTabs()
  const row = useSessions((s) => s.byId[sessionId])
  /* 0.1.7 sources — 0.1.5's per-parent subagent / per-session job snapshots
     are deleted. The catalog is read straight off the explicit-read
     projection store, no refresh from here (the official lineage reads the
     same way; a refresh call would register this session for a re-read on
     every reconnect); job rows come from the renderer-bound
     useJobs hook, with a fixed empty source when the service is absent. */
  useEffect(() => watchRows(sessionId), [sessionId, watchRows])
  const subagentCount = useSessions((s) => s.projectionsBySession[sessionId]?.values.subagentCatalog?.length ?? 0)
  const jobCount = useJobs((s) => s.rows[sessionId]?.length ?? 0)
  const stats = useProjection('sessionStats')
  const usage = useProjection('tokenUsage')

  /* ---- share-image flow (ticket 05) --------------------------------------
   * The range sheet renders INSIDE this info layer's DOM — a DIRECT child of
   * the layer, a sibling of the info card, never inside the card itself (a
   * card-internal mount clipped the mask to the card's box, anchored the
   * sheet's bottom to the card's scrollable area, and let outside taps fall
   * through to the info mask, closing both layers at once and stranding
   * SHARE_LAYER as a dead history entry; review 2026-09-10): info.css.ts's
   * ≥768px display:none covers it (this feature adds no page CSS), and the
   * info layer's own z:70 header promotion carries it. Its history entry
   * sits above INFO_LAYER's, so back closes the picker alone. These helpers
   * live before the `if (!open) return null` below because the pipeline
   * effect may still be settling when the sheet unmounts. */

  // Rewind rather than flip the flag — same one-direction rule as `close`.
  const closeShare = (): void => {
    shareRunSeqRef.current += 1
    setBusy(false)
    if (hasLayer(SHARE_LAYER)) popLayer(SHARE_LAYER)
    else setShareOpen(false)
  }

  // Errors land on the info sheet's existing error row (ticket 05); the
  // share sheet closes first so the row is not hidden behind its mask.
  const shareErrorMessage = (err: unknown): string => {
    if (err instanceof ShareFetchError) {
      switch (err.code) {
        case 'route-missing': return t('shareErrRouteMissing')
        case 'session-not-found': return t('shareErrSessionNotFound')
        case 'bad-request': return t('shareErrBadRequest')
        case 'network': return t('shareErrNetwork')
        case 'server': return t('shareErrServer')
        case 'bad-body': return t('shareErrBody')
      }
    }
    if (err instanceof ShareRasterizeError) {
      if (err.code === 'probe-failed') return t('shareErrProbe')
      if (err.code === 'slice-over-budget') return t('shareErrSliceBudget')
      return t('shareErrRender')
    }
    return err instanceof Error ? err.message : String(err)
  }

  const shareFailed = (err: unknown): void => {
    setBusy(false)
    setShareData(null)
    closeShare()
    setError(shareErrorMessage(err))
  }

  // Pipeline stage two. Stage one (onShareConfirm below) fetches and commits
  // the data, which renders the hidden ShareCard; this effect then runs
  // AFTER that commit, when the card element exists. The state → render →
  // effect gap is the React-idiomatic bridge over "DOM ready" without
  // react-dom (not in the client externals whitelist). Ticket 07: when the
  // browser can stitch (CompressionStream), the slices are planned with the
  // unified global width/ratio and concatenated into ONE PNG before delivery;
  // a runtime stitch failure falls back to the legacy per-slice multi-file
  // delivery, and either degraded form lands on the notice row below (never
  // the error row — the delivery itself succeeded, review 07+08).
  useEffect(() => {
    if (shareData === null || !isPhone) return
    const runSeq = shareDataSeqRef.current
    if (shareRunSeqRef.current !== runSeq) return
    const card = shareCardHostRef.current?.querySelector<HTMLElement>('[data-share-card]') ?? null
    if (card === null) {
      shareFailed(new Error(t('shareErrRender')))
      return
    }
    const stitch = supportsPngStitch()
    rasterizeShareCard(card, {
      pixelRatioCap: Math.min(window.devicePixelRatio || 1, 2),
      truncatedNote: (droppedTurns) => t('shareTruncatedNote', { count: droppedTurns }),
      unified: stitch,
    })
      .then(async (result): Promise<string | null> => {
        if (shareRunSeqRef.current !== runSeq) return null
        const title = row?.displayTitle ?? ''
        if (stitch && result.stitchWidth !== undefined) {
          try {
            const png = await stitchSliceBlobs(result.slices, result.stitchWidth)
            if (shareRunSeqRef.current !== runSeq) return null
            await deliverShareImage(png, title, {
              isCancelled: () => shareRunSeqRef.current !== runSeq,
            })
            return null
          } catch (err) {
            if (shareRunSeqRef.current !== runSeq) return null
            // Runtime stitch failure (a slice decoded at the wrong size, a
            // compressor error, …) — the rasterized slices are finished PNGs
            // either way, so deliver them multi-file instead of failing the
            // whole export. The original error stays on the console for
            // diagnosis; the notice row tells the user what they got (no
            // "操作失败" prefix — the delivery succeeded, review 07+08).
            console.error('[dsh-zen-remote] share-image: stitch failed — delivering the painted slices as multiple images instead', err)
            await deliverShareImages(result.slices, title, {
              isCancelled: () => shareRunSeqRef.current !== runSeq,
            })
            return t('shareStitchFailed')
          }
        }
        if (shareRunSeqRef.current !== runSeq) return null
        await deliverShareImages(result.slices, title, {
          isCancelled: () => shareRunSeqRef.current !== runSeq,
        })
        return t('shareStitchUnsupported')
      })
      .then((degraded) => {
        if (shareRunSeqRef.current !== runSeq) return
        setBusy(false)
        setShareData(null)
        closeShare()
        setNotice(degraded)
      })
      .catch((err) => {
        if (shareRunSeqRef.current !== runSeq) return
        shareFailed(err)
      })
  }, [shareData, isPhone])

  const sheetRef = useRef<HTMLDivElement>(null)
  // Rewind rather than flip the flag — see the one-direction rule in
  // history-nav.ts. Falls back to a plain close if the layer is gone (the
  // sheet was opened before this wiring existed, or pushState is unavailable).
  const close = useCallback((): void => {
    if (hasLayer(INFO_LAYER)) popLayer(INFO_LAYER)
    else setOpen(false)
  }, [])

  useFocusTrap(sheetRef, {
    active: open && isPhone,
    onEscape: close,
    escapeDisabled: busy,
  })

  if (!open || !isPhone) return null

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const onRename = (): void => {
    const next = window.prompt(t('infoRenamePrompt'), row?.displayTitle ?? '')
    if (next === null) return
    const title = next.trim()
    if (title === '') return
    void run(async () => {
      const result = await renameSession(sessionId, title)
      if (result === undefined) throw new Error(t('infoRename'))
      if (!result.ok) throw new Error(result.error.message)
    })
  }

  const onFork = (): void => {
    void run(async () => {
      const forkedId = await forkSession(sessionId)
      openSession(forkedId)
      close()
    })
  }

  const onArchive = (): void => {
    if (!window.confirm(t('infoArchiveConfirm'))) return
    void run(async () => {
      await archiveSession(sessionId)
      window.dispatchEvent(new CustomEvent(GO_HOME_EVENT))
      close()
    })
  }

  const onExport = (): void => {
    void downloadSessionLog(sessionId)
  }

  const onShare = (): void => {
    setError(null)
    setNotice(null)
    setShareData(null)
    setShareOpen(true)
    pushLayer({
      id: SHARE_LAYER,
      close: () => {
        shareRunSeqRef.current += 1
        shareDataSeqRef.current += 1
        setBusy(false)
        setShareData(null)
        setShareOpen(false)
      },
      isBusy: () => busyRef.current
        || document.querySelector('[data-mobile-nav="share-range-sheet"]')?.getAttribute('aria-busy') === 'true',
    })
  }

  // Pipeline stage one: fetch the selected range. Stage two (rasterize +
  // deliver) lives in the shareData effect above — the hidden card must be
  // committed to the DOM before the rasterizer can clone it.
  const onShareConfirm = (choice: SharePreset): void => {
    const range: ShareRange = choice === 'all' ? { kind: 'all' } : { kind: 'last', turns: choice }
    const runSeq = ++shareRunSeqRef.current
    setBusy(true)
    setError(null)
    // Session id straight off the useSessions row (its branded
    // session-<uuid> form — a bare uuid 404s, PLAN §2), slot prop as backup.
    fetchShareExport(row?.id ?? sessionId, range)
      .then((data) => {
        if (shareRunSeqRef.current !== runSeq) return
        if (data.turns.length === 0) throw new Error(t('shareErrEmpty'))
        shareDataSeqRef.current = runSeq
        setShareData(data)
      })
      .catch((err) => {
        if (shareRunSeqRef.current !== runSeq) return
        shareFailed(err)
      })
  }

  const cacheHit = usage === undefined ? null : cacheHitPercent(usage)
  const tokensEmpty = usage === undefined || (billedInputTokens(usage) === 0 && usage.outputTokens === 0)
  const cwd = row?.cwd === undefined || row.cwd === '' ? undefined : workspaceTitleOf(row.cwd)
  const preset = agentPresetOf(row)
  // Known-empty sessions (stats observed, zero turns) disable the share
  // button outright; unknown-stats sessions stay enabled and let the fetch's
  // empty-turns guard speak. Known 口径 gap, accepted for v1: the projection
  // counts a turn only once one of its steps has CLOSED (the fold increments
  // on step/end — dsh-session-stats projection.js), so a session whose only
  // content is a still-streaming turn, or user messages with no assistant
  // step yet, also reads turns === 0 and is over-disabled here. Wrong
  // direction but fail-safe: the button is merely greyed (no misleading
  // error), and every session that passes through still meets the fetch-side
  // empty-turns guard (shareErrEmpty below), which is exact.
  const shareEmpty = stats !== undefined && stats.turns === 0
  const shareCardCopy: ShareCardCopy = {
    turnsLabel: (count: number) => t('shareCardTurns', { count }),
    generatedBy: t('shareCardGeneratedBy'),
    image: t('shareCardImage'),
  }

  // T67: the row's derived view (visibility gate + description line), and
  // the toggle — share / unshare with the row's own busy window, failures
  // landing on the sheet's existing error row via the shared shareFailText
  // copy. No confirm: the sheet's other destructive action (archive) has a
  // window.confirm, but remote access is reversible with one more tap and
  // the switch itself states the outcome.
  const remoteRow = shareCardRemoteView({
    sessionId,
    ready: shareSnap.ready,
    role: shareSnap.role,
    subagent: row?.origin === 'subagent',
    entry: shareSnap.entries.find((candidate) => candidate.sessionId === sessionId),
    now: Date.now(),
    t,
  })
  const onToggleRemote = (): void => {
    if (remoteBusy) return
    setRemoteBusy(true)
    setError(null)
    const action = remoteRow.shared ? shares.unshare(sessionId) : shares.share(sessionId)
    void action.then((outcome) => {
      setRemoteBusy(false)
      if (!outcome.ok) setError(shareFailText(outcome, remoteRow.shared ? 'unshare' : 'share', t))
    })
  }

  const cells: Array<{ label: string; value: string; sub: string | undefined }> = [
    /* Turns and steps share one cell ("3 / 12") so the grid stays 2×3 with
       output speed taking the freed slot (UI-1, 2026-10-30). */
    {
      label: t('infoStatTurnsSteps'),
      value: stats === undefined ? NA : `${stats.turns} / ${stats.steps}`,
      sub: undefined,
    },
    /* Same guard and formula as the official TurnUsagePanel: decodeMs > 0
       is its "we have a throughput reading" test, so a session with no
       usage-reporting step shows the placeholder, never "0 tok/s". */
    {
      label: t('infoStatSpeed'),
      value:
        stats === undefined || stats.decodeMs <= 0
          ? NA
          : `${formatTokensPerSecond(stats.decodeTokens / (stats.decodeMs / 1e3))} tok/s`,
      sub: undefined,
    },
    {
      label: t('infoStatTtft'),
      value: stats === undefined || stats.ttftSteps === 0 ? NA : formatDuration(stats.ttftMs / stats.ttftSteps),
      sub: undefined,
    },
    {
      label: t('infoStatLlm'),
      value: stats === undefined || stats.llmMs === 0 ? NA : formatDuration(stats.llmMs),
      sub: undefined,
    },
    {
      label: t('infoStatTool'),
      value: stats === undefined || stats.toolMs === 0 ? NA : formatDuration(stats.toolMs),
      sub: undefined,
    },
    /* Cache hit is the headline, token flow the sub-line (2026-08-20): on a
       long session the ratio is the number worth glancing at — it moves, and
       it is what the bill turns on — while the absolute in→out figure is
       reference detail. One decimal, because "100%" and "99.6%" are very
       different answers and integer rounding hid that. */
    {
      label: t('infoStatCacheHit'),
      value: cacheHit === null ? NA : `${cacheHit.toFixed(1)}%`,
      sub: tokensEmpty || usage === undefined
        ? undefined
        : t('infoTokenFlow', {
          io: `${formatTokens(billedInputTokens(usage))}→${formatTokens(usage.outputTokens)}`,
        }),
    },
  ]

  return (
    <div data-mobile-nav="info-layer">
      <div
        data-mobile-nav="info-mask"
        role="button"
        tabIndex={-1}
        aria-label={t('infoClose')}
        onClick={close}
      />
      <div
        ref={sheetRef}
        data-mobile-nav="info-sheet"
        role="dialog"
        aria-modal="true"
        aria-busy={busy ? 'true' : undefined}
        aria-label={t('sessionInfo')}
        tabIndex={-1}
      >
        <div data-mobile-nav="info-head">
          {tabs.length > 1 && (
            // Deliberately NOT role="tablist"/role="tab": readViewTabs()
            // (MobileSessionHeader.tsx) locates the OFFICIAL tablist with
            // `header [role="tablist"]`, and this control also renders
            // inside <header> (the header.utilities slot) — reusing that
            // role here made the query match this control instead of the
            // real one once the sheet was open, so a tap "switched" this
            // already-open segmented control rather than the official tabs
            // underneath (found via HTMLElement.prototype.click patching:
            // tab.el.click() was recursing into its own button). A plain
            // button group with aria-pressed avoids the collision entirely.
            <div data-mobile-nav="info-tabs" role="group" aria-label={t('switchView')}>
              {tabs.map((tab) => (
                <button
                  key={tab.label}
                  type="button"
                  aria-pressed={tab.active}
                  data-mobile-nav="info-tab"
                  data-selected={tab.active ? '' : undefined}
                  onClick={() => {
                    if (!tab.active) tab.el.click()
                    close()
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          )}
          <button type="button" data-mobile-nav="info-close" aria-label={t('infoClose')} onClick={close}>
            <IconCloseOutlineRegular size={16} />
          </button>
        </div>

        <div data-mobile-nav="info-badges">
          {preset !== undefined && <span data-mobile-nav="info-badge">{preset}</span>}
          {subagentCount > 0 && (
            <span data-mobile-nav="info-badge">{t('infoSubagents', { count: subagentCount })}</span>
          )}
          {/* The header activity chip points here, so the count it shows has
              to be readable here too — otherwise tapping it explains nothing. */}
          {jobCount > 0 && (
            <span data-mobile-nav="info-badge">{t('infoJobs', { count: jobCount })}</span>
          )}
          <span data-mobile-nav="info-badge-cwd">{cwd ?? t('infoCwdFallback')}</span>
        </div>

        <div data-mobile-nav="info-stats">
          {cells.map((cell) => (
            <div key={cell.label} data-mobile-nav="info-stat">
              <span data-mobile-nav="info-stat-value">{cell.value}</span>
              <span data-mobile-nav="info-stat-label">{cell.label}</span>
              {cell.sub !== undefined && <span data-mobile-nav="info-stat-sub">{cell.sub}</span>}
            </div>
          ))}
        </div>

        {/* T67: the remote-access row — the same visibility gate as the
            title-row icon and the menu item (host role, answered table,
            never a subagent session), decided in shareCardRemoteView. */}
        {remoteRow.visible && (
          <div data-mobile-nav="info-remote">
            <div data-mobile-nav="info-remote-text">
              <span data-mobile-nav="info-remote-label">{t('infoRemoteAccess')}</span>
              <span data-mobile-nav="info-remote-desc" id={remoteDescId}>{remoteRow.line}</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={remoteRow.shared}
              aria-label={t('infoRemoteAccess')}
              aria-describedby={remoteDescId}
              data-mobile-nav="info-remote-switch"
              data-on={remoteRow.shared ? '' : undefined}
              disabled={remoteBusy}
              onClick={onToggleRemote}
            />
          </div>
        )}

        <FormError as="div" data-mobile-nav="info-error">
          {error !== null ? t('infoActionError', { message: error }) : null}
        </FormError>
        {/* Degraded-outcome notice (review 07+08): same container metrics as
            the error row, but informational colors and no prefix template —
            the export itself succeeded, only the single-long-image form did
            not. Layout stays inline; colors live in info.css.ts so the
            dark-theme fallback tokens stay paired. role="status" so assistive
            tech announces it as a polite status, not an alert. */}
        {notice !== null && (
          <div
            data-mobile-nav="info-notice"
            role="status"
            style={{
              marginBottom: 8,
              padding: '8px 10px',
              borderRadius: 10,
              fontSize: 12,
              lineHeight: 1.4,
            }}
          >
            {notice}
          </div>
        )}

        <div data-mobile-nav="info-actions">
          <button type="button" data-mobile-nav="info-action" disabled={busy} onClick={onExport}>
            <IconDownloadOutlineRegular size={16} />
            <span>{t('infoExport')}</span>
          </button>
          <button type="button" data-mobile-nav="info-action" disabled={busy} onClick={onRename}>
            <IconEditOutlineRegular size={16} />
            <span>{t('infoRename')}</span>
          </button>
          <button type="button" data-mobile-nav="info-action" disabled={busy} onClick={onFork}>
            <IconBranchOutlineRegular size={16} />
            <span>{t('infoFork')}</span>
          </button>
          <button
            type="button"
            data-mobile-nav="info-action"
            data-mobile-nav-danger=""
            disabled={busy}
            onClick={onArchive}
          >
            <IconArchiveOutlineRegular size={20} />
            <span>{t('infoArchive')}</span>
          </button>
          <button
            type="button"
            data-mobile-nav="info-action"
            disabled={busy || shareEmpty}
            onClick={onShare}
          >
            <IconShareOutlineRegular size={16} />
            <span>{t('shareAction')}</span>
          </button>
        </div>

        {/* Offscreen render host for the share card (ticket 05). The
            rasterizer clones this tree into its own shadow-root sandbox, so
            the card never has to be visible — only attached. position:fixed
            offscreen keeps it laid out but unpainted, and the info layer's
            ≥768px display:none keeps the desktop clean. */}
        {shareData !== null && (
          <div
            ref={shareCardHostRef}
            aria-hidden="true"
            style={{ position: 'fixed', left: '-9999px', top: 0, pointerEvents: 'none' }}
          >
            <ShareCard
              title={row?.displayTitle ?? t('sessionInfo')}
              {...(preset !== undefined ? { subtitle: preset } : {})}
              {...(shareData.createdAt !== undefined ? { createdAt: shareData.createdAt } : {})}
              turns={shareData.turns}
              copy={shareCardCopy}
            />
          </div>
        )}
      </div>

      {/* Share-range picker (ticket 05): a DIRECT child of the info layer —
          sibling of the card, never inside it. With the fixed layer as the
          containing block, the picker's own absolute inset:0 overlay is a
          fullscreen mask that sits above the info mask and the card: a tap
          outside the card reaches IT (popLayer(SHARE_LAYER)) and closes only
          the picker, never both layers at once; the sheet bottom anchors to
          the viewport's safe area (not the card's box, no double count) and
          stays put when the card scrolls. Its own history entry means a back
          gesture, likewise, closes it alone. */}
      {shareOpen && (
        <ShareRangeSheet busy={busy} onConfirm={onShareConfirm} onClose={closeShare} t={t} />
      )}
    </div>
  )
}
