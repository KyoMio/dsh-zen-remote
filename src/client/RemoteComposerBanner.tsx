import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { deriveSessionHardCompatBanner } from '../client-data/compat-warnings.ts'
import { bannerText, resolveServerStatusView, subscribeIfVirtual } from '../client-data/remote-status.ts'
import type { RemoteStatusStore, RemoteStatusView } from '../client-data/remote-status.ts'
import { CLIENT_RECONNECT_ROUTE } from '../client-data/settings-form.ts'
import { fromVirtual, isVirtual } from '../virtual-id.ts'
import { formatCompatWarningCopy } from './compat-warning-copy.ts'
import { NS } from './locales.ts'
import { isHostConnBannerVisible, subscribeHostConnBanner } from './notifications/banner-arbiter.ts'
import { NoticeIcon } from './notifications/NoticeIcon.tsx'
import { showZenToast } from './notifications/toast-bus.ts'
import { isViaGatewayContext } from './pwa-install-guide.ts'

const OFFLINE_PENDING_HYSTERESIS_MS = 1500

type SessionBannerKind = 'offline' | 'revoked' | 'unpaired' | 'closed'

type OfflineHysteresisPhase = 'initial' | 'online' | 'pending' | 'shown'

interface OfflineHysteresisState {
  readonly sessionId: string
  readonly phase: OfflineHysteresisPhase
}

interface BannerVisual {
  readonly kind: SessionBannerKind
  readonly tone: 'caution' | 'danger' | 'neutral'
  readonly icon: 'offline' | 'danger' | 'info'
}

function classifySessionBanner(
  view: RemoteStatusView | undefined | null,
  sessionId: string,
): BannerVisual | undefined {
  if (view === undefined || view === null) return undefined
  if (view.closed[sessionId] !== undefined) {
    return { kind: 'closed', tone: 'neutral', icon: 'info' }
  }
  const server = resolveServerStatusView(view, sessionId)
  if (server === undefined) return undefined
  if (server.state === 'revoked') {
    return { kind: 'revoked', tone: 'danger', icon: 'danger' }
  }
  if (server.state === 'unpaired') {
    return { kind: 'unpaired', tone: 'danger', icon: 'danger' }
  }
  if (server.state === 'offline') {
    return { kind: 'offline', tone: 'caution', icon: 'offline' }
  }
  return undefined
}

function isDuplicateTransportBanner(kind: SessionBannerKind | undefined): boolean {
  return kind === 'offline' || kind === 'revoked' || kind === 'unpaired'
}

export interface RemoteComposerBannerProps extends PropsRuntime<'conversation.input.dock'>, PropsLocale<typeof NS> {
  status: RemoteStatusStore
  /** Raise or clear THIS session's composer block (the host conversation
   * service's `blocks.set`, bound per session by the registration). `undefined`
   * clears. A composition whose conversation service is absent (no composer)
   * gets a no-op binding — the banner still renders, the disable degrades. */
  setComposerBlock: (reason: string | undefined) => void
}

export function RemoteComposerBanner({ sessionId, status, t, setComposerBlock }: RemoteComposerBannerProps) {
  const snap = useSyncExternalStore(
    useCallback(
      (onStoreChange: () => void) => subscribeIfVirtual(status, sessionId, onStoreChange),
      [status, sessionId],
    ),
    () => status.getSnapshot(),
  )
  const hostConnBannerActive = useSyncExternalStore(
    subscribeHostConnBanner,
    isHostConnBannerVisible,
  )
  const [reconnecting, setReconnecting] = useState(false)
  const [hysteresis, setHysteresis] = useState<OfflineHysteresisState>(() => ({
    sessionId,
    phase: 'initial',
  }))
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const virtual = isVirtual(sessionId)
  const text = virtual && snap.ready ? bannerText(snap.view, sessionId, t) : undefined
  const visual = virtual && snap.ready && text !== undefined
    ? classifySessionBanner(snap.view, sessionId)
    : undefined
  const hardCompat = virtual && snap.ready && text === undefined
    ? deriveSessionHardCompatBanner(snap.view, sessionId)
    : undefined
  const visualKind = visual?.kind

  useEffect(() => {
    if (!virtual || !snap.ready) return
    if (text === undefined) {
      setHysteresis((prev) => (
        prev.sessionId === sessionId && prev.phase === 'online'
          ? prev
          : { sessionId, phase: 'online' }
      ))
      return
    }
    if (visualKind === 'offline') {
      setHysteresis((prev) => {
        if (prev.sessionId !== sessionId) return { sessionId, phase: 'initial' }
        if (prev.phase === 'online') return { sessionId, phase: 'pending' }
        return prev
      })
      return
    }
    setHysteresis((prev) => (
      prev.sessionId === sessionId && prev.phase === 'shown'
        ? prev
        : { sessionId, phase: 'shown' }
    ))
  }, [virtual, snap.ready, text, visualKind, sessionId])

  const inOfflinePending = virtual
    && snap.ready
    && visualKind === 'offline'
    && hysteresis.sessionId === sessionId
    && (hysteresis.phase === 'online' || hysteresis.phase === 'pending')

  useEffect(() => {
    if (!inOfflinePending) return
    const timer = setTimeout(() => {
      setHysteresis((prev) => (
        prev.sessionId === sessionId && (prev.phase === 'online' || prev.phase === 'pending')
          ? { sessionId, phase: 'shown' }
          : prev
      ))
    }, OFFLINE_PENDING_HYSTERESIS_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [inOfflinePending, sessionId])

  useEffect(() => {
    if (visualKind !== 'offline') {
      setReconnecting(false)
    }
  }, [visualKind, sessionId])

  useLayoutEffect(() => {
    if (text === undefined) return
    setComposerBlock(text)
    return () => {
      setComposerBlock(undefined)
    }
  }, [text, sessionId, setComposerBlock])

  const viaGateway = typeof window !== 'undefined'
    && isViaGatewayContext(window, typeof document !== 'undefined' ? document : undefined)
  const serverId = virtual ? fromVirtual(sessionId)?.serverId : undefined

  const handleReconnect = useCallback(async (): Promise<void> => {
    if (reconnecting || serverId === undefined || typeof fetch !== 'function') return
    setReconnecting(true)
    let ok = false
    try {
      const res = await fetch(CLIENT_RECONNECT_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId }),
      })
      if (res.ok || res.status === 409) {
        const body = await res.json().catch(() => ({})) as { ok?: unknown }
        ok = res.status === 409 ? true : body?.ok !== false
      }
    } catch {
      ok = false
    } finally {
      if (mountedRef.current) setReconnecting(false)
    }
    if (!ok) {
      showZenToast({
        message: t('remoteBannerReconnectFailed'),
        tone: 'danger',
        source: 'remote-banner-reconnect-toast',
      })
    }
    if (typeof status.refresh === 'function') {
      void status.refresh()
    }
  }, [reconnecting, serverId, status, t])

  if (!virtual || !snap.ready) return null
  if (text !== undefined) {
    if (inOfflinePending) return null
    if (hostConnBannerActive && isDuplicateTransportBanner(visualKind)) return null
    const tone = visual?.tone ?? 'neutral'
    const iconKind = reconnecting ? 'spin' : (visual?.icon ?? 'info')
    const showReconnect = visualKind === 'offline' && !viaGateway && serverId !== undefined
    return (
      <div
        className="zr-remote-banner"
        data-zen-remote="remote-banner"
        data-tone={tone}
        data-banner-kind={visualKind}
        role="status"
      >
        <NoticeIcon kind={iconKind} className="zr-remote-bannerIcon" />
        <span className="zr-remote-bannerText">{text}</span>
        {showReconnect ? (
          <button
            type="button"
            className="zr-remote-bannerAction"
            disabled={reconnecting}
            aria-busy={reconnecting || undefined}
            onClick={() => { void handleReconnect() }}
          >
            {t(reconnecting ? 'remoteBannerReconnecting' : 'remoteBannerReconnect')}
          </button>
        ) : null}
      </div>
    )
  }
  if (hardCompat === undefined) return null
  const copy = formatCompatWarningCopy(hardCompat, t)
  return (
    <div
      className="zr-remote-banner"
      data-zen-remote="remote-banner"
      data-tone="danger"
      data-compat-severity="hard"
      role="status"
    >
      <NoticeIcon kind="danger" className="zr-remote-bannerIcon" />
      <span className="zr-remote-bannerBody">
        <strong className="zr-remote-bannerTitle">{copy.title}</strong>
        <span className="zr-remote-bannerDetail">{copy.detail}</span>
      </span>
    </div>
  )
}
