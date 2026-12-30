import { useCallback, useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

import {
  CLIENT_PEER_LEAVE_ROUTE,
  CLIENT_PEER_PAIRING_ROUTE,
  CLIENT_PEER_STATUS_ROUTE,
  derivePeerStatusView,
  type GatewayHostedStatus,
  type HostedPwaPresentation,
  type PeerStatusView,
} from '../../client-data/settings-form.ts'
import { WIZARD_RELAY_PROBE_ROUTE } from '../../client-data/wizard.ts'
import { copyTextToClipboard } from '../clipboard.ts'
import type { NS } from '../locales.ts'
import { useAnnouncer } from '../LiveRegion.tsx'
import { PeerSuccess, RelayProbeChips, type HostedSuccessTicket } from './PeerSuccess.tsx'

declare const __zrOfficialPairingOrigin: string
export const OFFICIAL_GATEWAY = typeof __zrOfficialPairingOrigin === 'string' ? __zrOfficialPairingOrigin : ''
type Network = { id: string; name: string; admissionMode: 'key' | 'manual' | 'both'; frozen?: boolean | undefined }
type RelayDescriptor = { relayId: string; origin: string; name?: string | undefined }
type RelayProbe = { relayId: string; name?: string | undefined; rttMs: number | null }
type HostProbeOutcome =
  | { kind: 'ok'; probes: RelayProbe[] }
  | { kind: 'unsupported' }
  | { kind: 'failed' }
  | { kind: 'cancelled' }
export type PeerOAuthStage = 'input' | 'authorize' | 'select' | 'joining' | 'online'

const HOST_PROBE_TIMEOUT_MS = 15_000

export type PeerOAuthFooterState = {
  stage: PeerOAuthStage
  busy: boolean
  canJoin: boolean
  selectedName: string
  transientError?: boolean | undefined
}

export type PeerOAuthActions = {
  cancel: () => void
  join: () => void
  backToSelect: () => void
  backToStart: () => void
  startBrowser?: (() => void) | undefined
  retryHydration?: (() => void) | undefined
}

async function pairing<T>(action: string, input: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  const res = await fetch(CLIENT_PEER_PAIRING_ROUTE, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...input }), signal: signal ?? null,
  })
  let data: { ok?: unknown; error?: { code?: unknown } } | null = null
  try { data = await res.json() as { ok?: unknown; error?: { code?: unknown } } | null } catch { data = null }
  if (!res.ok || data?.ok !== true) {
    const rawCode = typeof data?.error?.code === 'string' && data.error.code !== '' ? data.error.code : ''
    const code = rawCode !== ''
      ? rawCode
      : (res.status === 429 ? 'rate_limited' : res.status >= 500 ? 'gateway-unavailable' : 'network')
    const error = new Error(code) as Error & { status?: number }
    error.status = res.status
    throw error
  }
  return data as T
}

const TRANSIENT_PAIRING_CODES = new Set([
  'gateway-unavailable',
  'temporarily_unavailable',
  'rate_limited',
  'network',
  'timeout',
  'transient',
])

function pairingErrorCode(error: unknown): string {
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message
  if (error !== null && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  return ''
}

function isTransientPairingError(error: unknown): boolean {
  if (error instanceof TypeError) return true
  const code = pairingErrorCode(error)
  if (TRANSIENT_PAIRING_CODES.has(code)) return true
  if (error !== null && typeof error === 'object') {
    const status = (error as { status?: unknown }).status
    if (typeof status === 'number' && (status === 429 || status >= 500)) return true
  }
  return /failed to fetch|fetch failed|networkerror|network error|load failed|timed out|timeout/i.test(code)
}

function isNotPeerRouteError(error: unknown): boolean {
  const code = pairingErrorCode(error)
  return code === 'not-found' || code === 'peer-unavailable'
}

const DETERMINISTIC_START_REJECTIONS = new Set([
  'oauth-unavailable',
  'invalid-mode',
  'invalid-gateway',
  'invalid-device-response',
  'invalid-authorization-response',
  'invalid-request',
  'invalid-action',
  'access_denied',
  'expired_token',
])

function isDeterministicStartRejection(error: unknown): boolean {
  return DETERMINISTIC_START_REJECTIONS.has(pairingErrorCode(error))
}

async function probeRelaysOnHost(relays: readonly RelayDescriptor[], signal: AbortSignal): Promise<HostProbeOutcome> {
  if (signal.aborted) return { kind: 'cancelled' }
  const controller = new AbortController()
  const onAbort = (): void => { controller.abort() }
  signal.addEventListener('abort', onAbort, { once: true })
  const timeout = setTimeout(() => { controller.abort() }, HOST_PROBE_TIMEOUT_MS)
  try {
    const res = await fetch(WIZARD_RELAY_PROBE_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      body: JSON.stringify({ relays }),
      signal: controller.signal,
    })
    if (controller.signal.aborted) return signal.aborted ? { kind: 'cancelled' } : { kind: 'failed' }
    if (res.status === 404 || res.status === 501) {
      try { await res.body?.cancel() } catch {}
      return { kind: 'unsupported' }
    }
    if (!res.ok) {
      try { await res.body?.cancel() } catch {}
      return { kind: 'failed' }
    }
    const data = await res.json() as { ok?: unknown; probes?: unknown } | null
    if (controller.signal.aborted) return signal.aborted ? { kind: 'cancelled' } : { kind: 'failed' }
    if (data?.ok !== true || !Array.isArray(data.probes)) return { kind: 'failed' }
    const byId = new Map<string, number | null>()
    for (const item of data.probes) {
      if (item === null || typeof item !== 'object') continue
      const row = item as { relayId?: unknown; rttMs?: unknown; p50Ms?: unknown }
      if (typeof row.relayId !== 'string') continue
      const raw = typeof row.rttMs === 'number' && Number.isFinite(row.rttMs) && row.rttMs >= 0
        ? row.rttMs
        : (typeof row.p50Ms === 'number' && Number.isFinite(row.p50Ms) && row.p50Ms >= 0 ? row.p50Ms : null)
      byId.set(row.relayId, raw === null ? null : Math.round(raw))
    }
    if (byId.size === 0 && relays.length > 0) return { kind: 'failed' }
    const probes = relays.map(({ relayId, name }): RelayProbe => {
      const trimmedName = typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined
      return { relayId, ...(trimmedName ? { name: trimmedName } : {}), rttMs: byId.get(relayId) ?? null }
    })
    return { kind: 'ok', probes }
  } catch {
    return signal.aborted ? { kind: 'cancelled' } : { kind: 'failed' }
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', onAbort)
  }
}

async function fetchEdgePingOnce(url: URL, origin: string, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  if (url.origin !== origin) return false
  try {
    const response = await fetch(new URL('/edge/v1/ping', url), {
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    })
    try { await response.body?.cancel() } catch {}
    return response.ok
  } catch {
    return false
  }
}

async function probeRelaysInBrowser(relays: readonly RelayDescriptor[], signal: AbortSignal): Promise<RelayProbe[]> {
  return await Promise.all(relays.map(async ({ relayId, origin, name }): Promise<RelayProbe> => {
    const trimmedName = typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined
    const base = { relayId, ...(trimmedName ? { name: trimmedName } : {}) }
    try {
      const url = new URL(origin)
      if (!/^https?:$/.test(url.protocol) || url.origin !== origin) return { ...base, rttMs: null }
      const warm = await fetchEdgePingOnce(url, origin, 4000, signal)
      if (!warm) return { ...base, rttMs: null }
      const started = performance.now()
      const steady = await fetchEdgePingOnce(url, origin, 2000, signal)
      return { ...base, rttMs: steady ? Math.round(performance.now() - started) : null }
    } catch {
      return { ...base, rttMs: null }
    }
  }))
}

function hostFromOrigin(origin: string): string {
  if (origin === '') return ''
  try {
    return new URL(origin).hostname.replace(/^console\./i, '')
  } catch {
    return origin
  }
}

/** Multi-step OAuth pairing flow for connecting a peer node via the official gateway. */
export function PeerOAuthPairing({
  t,
  active,
  selectedRole = true,
  resumeToSelect = false,
  initialNetworkId,
  initialPreferredRelayId,
  onSelectRole,
  prepare,
  onStep,
  onDone,
  onRetestLive,
  onSelectRelay,
  actionsRef,
  hideInlineActions = false,
  onStateChange,
  hostedStatus,
  hostedStatusNetworkId,
  hostedPresentation,
  hostedTicket,
  hostedTicketBusy,
  hostedTicketFailed,
  onMintHostedTicket,
  onNetworkContextChange,
  disabled,
}: PropsLocale<typeof NS> & {
  active: boolean
  selectedRole?: boolean | undefined
  resumeToSelect?: boolean | undefined
  initialNetworkId?: string | undefined
  initialPreferredRelayId?: string | null | undefined
  onSelectRole?: (() => void) | undefined
  prepare: () => Promise<void>
  onStep: (step: number) => void
  onDone: () => void
  onRetestLive?: (() => Promise<void>) | undefined
  onSelectRelay?: ((relayId: string | null) => Promise<void>) | undefined
  actionsRef?: { current: PeerOAuthActions | null } | undefined
  hideInlineActions?: boolean | undefined
  onStateChange?: ((state: PeerOAuthFooterState) => void) | undefined
  hostedStatus?: GatewayHostedStatus | null | undefined
  hostedStatusNetworkId?: string | null | undefined
  hostedPresentation?: HostedPwaPresentation | undefined
  hostedTicket?: HostedSuccessTicket | null | undefined
  hostedTicketBusy?: boolean | undefined
  hostedTicketFailed?: boolean | undefined
  onMintHostedTicket?: (() => void) | undefined
  onNetworkContextChange?: ((networkId: string | null) => void) | undefined
  disabled?: boolean | undefined
}) {
  const [stage, setStage] = useState<PeerOAuthStage>('input')
  const [hydrateAttempt, setHydrateAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [authorizationUrl, setAuthorizationUrl] = useState('')
  const [userCode, setUserCode] = useState('')
  const [copiedCode, setCopiedCode] = useState(false)
  const [copyCodeFailed, setCopyCodeFailed] = useState(false)
  const { announce, announcer } = useAnnouncer()
  const [account, setAccount] = useState('')
  const [networks, setNetworks] = useState<Network[]>([])
  const [selected, setSelected] = useState('')
  const [name, setName] = useState('')
  const [rename, setRename] = useState('')
  const [renaming, setRenaming] = useState('')
  const [creating, setCreating] = useState(false)
  const [admissionMode, setAdmissionMode] = useState<'both' | 'manual'>('both')
  const [pending, setPending] = useState(false)
  const [clockSkew, setClockSkew] = useState(false)
  const [preview, setPreview] = useState<RelayProbe[] | null>(null)
  const [preferredRelayId, setPreferredRelayId] = useState<string | null>(null)
  const [retest, setRetest] = useState(0)
  const [retestLiveBusy, setRetestLiveBusy] = useState(false)
  const [live, setLive] = useState<PeerStatusView>()
  const started = useRef(false)
  const handshakeNeedsCleanupRef = useRef(false)
  const hydratedRef = useRef(false)
  const signedOutRef = useRef(false)
  const onStateChangeRef = useRef(onStateChange)
  onStateChangeRef.current = onStateChange
  const onSelectRoleRef = useRef(onSelectRole)
  onSelectRoleRef.current = onSelectRole
  const prepareRef = useRef(prepare)
  prepareRef.current = prepare
  const tRef = useRef(t)
  tRef.current = t
  const stageRef = useRef<PeerOAuthStage>(stage)
  stageRef.current = stage
  const joiningNetworkIdRef = useRef<string | null>(null)
  const initialNetworkIdRef = useRef(initialNetworkId)
  initialNetworkIdRef.current = initialNetworkId
  const initialPreferredRelayIdRef = useRef(initialPreferredRelayId)
  initialPreferredRelayIdRef.current = initialPreferredRelayId
  const flow = useRef<AbortController | null>(null)
  const hydrateAbortRef = useRef<AbortController | null>(null)
  const authEpochRef = useRef(0)
  const probeCache = useRef<{ key: string; retest: number; probes: RelayProbe[] } | null>(null)
  const copyCodeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyAttemptRef = useRef(0)
  const mountedRef = useRef(true)

  const clearCopyCodeTimer = useCallback(() => {
    if (copyCodeTimerRef.current !== null) {
      clearTimeout(copyCodeTimerRef.current)
      copyCodeTimerRef.current = null
    }
  }, [])

  const resetCopyCodeState = useCallback(() => {
    copyAttemptRef.current += 1
    clearCopyCodeTimer()
    setCopiedCode(false)
    setCopyCodeFailed(false)
  }, [clearCopyCodeTimer])

  const officialHost = hostFromOrigin(OFFICIAL_GATEWAY)

  const transientError = error !== '' && isTransientPairingError(error)
  const errorText = error === 'expired' || error === 'expired_token'
    ? (t('wizard.peer.pairing.timeout'))
    : error === 'denied'
      ? (t('wizard.peer.pairing.denied'))
      : error === 'oauth-unavailable'
        ? (t('wizard.peer.pairing.unavailable'))
        : error === 'ENTITLEMENT_REQUIRED'
          ? (t('wizard.peer.pairing.entitlementRequired'))
          : error === 'QUOTA_EXCEEDED'
            ? (t('wizard.peer.pairing.quotaExceeded'))
            : error === 'network-changed'
              ? (t('wizard.peer.pairing.networkChanged'))
            : transientError
              ? (t('wizard.peer.pairing.transient'))
            : (t('wizard.peer.pairing.failed'))

  const retryHydration = useCallback((): void => {
    if (busy) return
    hydratedRef.current = false
    setError('')
    setHydrateAttempt((value) => value + 1)
  }, [busy])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      authEpochRef.current += 1
      hydrateAbortRef.current?.abort()
      hydrateAbortRef.current = null
      flow.current?.abort()
      flow.current = null
      copyAttemptRef.current += 1
      clearCopyCodeTimer()
    }
  }, [clearCopyCodeTimer])

  useEffect(() => {
    if (!active || !selectedRole) return
    return () => {
      authEpochRef.current += 1
      hydrateAbortRef.current?.abort()
      hydrateAbortRef.current = null
      flow.current?.abort()
      flow.current = null
      resetCopyCodeState()
      // Only cancel/revoke on unmount if an interactive authorization handshake
      // was still in progress; once ready/authorized, preserve the OAuth session
      // so reopening "Change network / rejoin" jumps straight to Step 2.
      if (handshakeNeedsCleanupRef.current || stageRef.current === 'authorize') {
        void pairing('cancel', { onlyIfPending: true }).catch(() => {})
      }
      handshakeNeedsCleanupRef.current = false
      started.current = false
      hydratedRef.current = false
      joiningNetworkIdRef.current = null
      const hadStage = stageRef.current
      stageRef.current = 'input'
      if (hadStage !== 'input') setStage('input')
      onStateChangeRef.current?.({ stage: 'input', busy: false, canJoin: false, selectedName: '', transientError: false })
    }
  }, [active, selectedRole])

  useEffect(() => {
    if (!active || !selectedRole) return
    if (hydratedRef.current || signedOutRef.current) return
    if (stageRef.current !== 'input') return
    hydrateAbortRef.current?.abort()
    const abort = new AbortController()
    hydrateAbortRef.current = abort
    const epoch = ++authEpochRef.current
    const isStale = () => abort.signal.aborted || authEpochRef.current !== epoch || signedOutRef.current
    void (async () => {
      try {
        const { state } = await pairing<{ state: string }>('status', {}, abort.signal)
        if (isStale()) return
        if (state === 'pending' && authorizationUrl.trim() !== '') {
          hydratedRef.current = true
          started.current = true
          handshakeNeedsCleanupRef.current = true
          setError('')
          setStage('authorize')
          return
        }
        if (state !== 'ready') {
          hydratedRef.current = true
          setError('')
          return
        }
        const result = await pairing<{ networks: Network[] }>('networks', {}, abort.signal)
        if (isStale()) return
        const profile = await pairing<{ email: string }>('profile', {}, abort.signal).catch(() => null)
        if (isStale()) return
        setAccount(profile?.email ?? '')
        setNetworks(result.networks)
        const currentNetworkId = initialNetworkIdRef.current
        const preselected = currentNetworkId !== undefined && result.networks.some((network) => network.id === currentNetworkId)
          ? currentNetworkId
          : (result.networks[0]?.id ?? '')
        setSelected(preselected)
        setPreferredRelayId(initialPreferredRelayIdRef.current ?? null)
        if (result.networks.length === 0) {
          setCreating(true)
          setName((current) => current.trim() === '' ? tRef.current('wizard.peer.pairing.defaultNetworkName') : current)
        } else {
          setCreating(false)
        }
        setError('')
        started.current = true
        handshakeNeedsCleanupRef.current = false
        setStage('select')
        hydratedRef.current = true
      } catch (error) {
        if (isStale()) return
        if (isNotPeerRouteError(error)) {
          hydratedRef.current = true
          setError('')
          setStage('input')
          return
        }
        setError(isTransientPairingError(error) ? 'transient' : (pairingErrorCode(error) || 'failed'))
        setStage('input')
      } finally {
        if (hydrateAbortRef.current === abort) hydrateAbortRef.current = null
      }
    })()
    return () => {
      abort.abort()
      if (hydrateAbortRef.current === abort) hydrateAbortRef.current = null
      if (authEpochRef.current === epoch) authEpochRef.current += 1
    }
  }, [active, selectedRole, resumeToSelect, hydrateAttempt])

  useEffect(() => {
    if (active && selectedRole) onStep(stage === 'online' ? 2 : stage === 'select' || stage === 'joining' ? 1 : 0)
  }, [active, selectedRole, onStep, stage])

  useEffect(() => {
    if (stage === 'select' || stage === 'online') handshakeNeedsCleanupRef.current = false
    if (stage !== 'authorize') resetCopyCodeState()
  }, [stage, resetCopyCodeState])

  useEffect(() => {
    if (!active || !selectedRole || stage !== 'select' || selected === '') {
      setPreview(null)
      return
    }
    const abort = new AbortController()
    void pairing<{ relays: RelayDescriptor[] }>('relays', { networkId: selected }, abort.signal)
      .then(async ({ relays }) => {
        if (abort.signal.aborted) return
        const relayKey = relays.map((entry) => `${entry.relayId}=${entry.origin}=${entry.name ?? ''}`).sort().join('|')
        const cached = probeCache.current
        if (cached !== null && cached.key === relayKey && cached.retest === retest) {
          setPreview(cached.probes)
          return
        }
        setPreview(null)
        const descriptors: RelayDescriptor[] = relays.map(({ relayId, origin, name }) => ({
          relayId,
          origin,
          ...(typeof name === 'string' && name.trim() !== '' ? { name: name.trim() } : {}),
        }))
        const hostOutcome = await probeRelaysOnHost(descriptors, abort.signal)
        if (abort.signal.aborted || hostOutcome.kind === 'cancelled') return
        let samples: RelayProbe[]
        if (hostOutcome.kind === 'ok') {
          samples = hostOutcome.probes
        } else if (hostOutcome.kind === 'unsupported') {
          samples = await probeRelaysInBrowser(descriptors, abort.signal)
        } else {
          samples = descriptors.map(({ relayId, name }): RelayProbe => ({
            relayId,
            ...(name === undefined ? {} : { name }),
            rttMs: null,
          }))
        }
        if (abort.signal.aborted) return
        probeCache.current = { key: relayKey, retest, probes: samples }
        setPreview(samples)
      }).catch(() => { if (!abort.signal.aborted) setPreview([]) })
    return () => abort.abort()
  }, [active, selectedRole, stage, selected, retest])

  useEffect(() => {
    if (!active || !selectedRole || (stage !== 'authorize' && stage !== 'joining' && stage !== 'online')) return
    const abort = new AbortController()
    let interval: ReturnType<typeof setTimeout> | undefined
    const deadline = Date.now() + 10 * 60_000
    const poll = async () => {
      try {
        if (stage === 'authorize') {
          const { state } = await pairing<{ state: string }>('status', {}, abort.signal)
          if (abort.signal.aborted) return
          if (state === 'ready') {
            const result = await pairing<{ networks: Network[] }>('networks', {}, abort.signal)
            if (abort.signal.aborted) return
            const profile = await pairing<{ email: string }>('profile', {}, abort.signal).catch(() => null)
            if (abort.signal.aborted) return
            setAccount(profile?.email ?? '')
            setNetworks(result.networks)
            const currentNetworkId = initialNetworkIdRef.current
            const preselected = currentNetworkId !== undefined && result.networks.some((network) => network.id === currentNetworkId)
              ? currentNetworkId
              : (result.networks[0]?.id ?? '')
            setSelected(preselected)
            setPreferredRelayId(initialPreferredRelayIdRef.current ?? null)
            if (result.networks.length === 0) {
              setCreating(true)
              setName((current) => current.trim() === '' ? t('wizard.peer.pairing.defaultNetworkName') : current)
            } else {
              setCreating(false)
            }
            setStage('select')
            return
          }
          if (state !== 'pending') throw new Error(state)
        } else {
          const res = await fetch(CLIENT_PEER_STATUS_ROUTE, { signal: abort.signal, cache: 'no-store' })
          const status = res.ok ? derivePeerStatusView(await res.json()) : null
          if (abort.signal.aborted) return
          if (stage === 'online') {
            if (status !== null && (status.networkId !== selected ||
              ['revoked', 'incompatible', 'paused', 'mismatch'].includes(status.gatewayState))) {
              throw new Error('denied')
            }
            if (status !== null) setLive(status)
            interval = setTimeout(() => void poll(), 1000)
            return
          }
          if (status?.networkId === selected && status?.gatewayState === 'authorized' && status.nodeId) {
            joiningNetworkIdRef.current = null
            onNetworkContextChange?.(status.networkId ?? null)
            setLive(status)
            setStage('online')
            return
          }
          if (status?.gatewayState === 'revoked' || status?.gatewayState === 'incompatible' || status?.gatewayState === 'paused' || status?.gatewayState === 'mismatch') throw new Error('denied')
          setPending(status?.gatewayState === 'pending-approval')
          setClockSkew(status?.clockSkew === true)
        }
        if (Date.now() >= deadline) throw new Error('expired')
        interval = setTimeout(() => void poll(), 1000)
      } catch (err) {
        if (abort.signal.aborted) return
        if (stage === 'online' && (!(err instanceof Error) || err.message !== 'denied')) {
          interval = setTimeout(() => void poll(), 1000)
          return
        }
        setError(isTransientPairingError(err) ? 'transient' : (err instanceof Error ? err.message : 'network'))
        joiningNetworkIdRef.current = null
        if (stage === 'online') onNetworkContextChange?.(null)
        setStage(stage === 'joining' || stage === 'online' ? 'select' : 'input')
      }
    }
    void poll()
    return () => { abort.abort(); if (interval !== undefined) clearTimeout(interval) }
  }, [active, selectedRole, stage, selected])

  const run = useCallback(async (effect: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try { await effect() }
    catch (err) { setError(err instanceof Error ? err.message : 'network') }
    finally { setBusy(false) }
  }, [])

  const start = useCallback((mode: 'browser' | 'device') => {
    signedOutRef.current = false
    hydratedRef.current = true
    hydrateAbortRef.current?.abort()
    hydrateAbortRef.current = null
    flow.current?.abort()
    flow.current = null
    const epoch = ++authEpochRef.current
    onSelectRoleRef.current?.()
    const browser = mode === 'browser' ? window.open('about:blank', '_blank') : null
    if (browser !== null) browser.opener = null
    void run(async () => {
      const abort = new AbortController()
      flow.current = abort
      const close = () => { browser?.close() }
      const detachClose = () => { abort.signal.removeEventListener('abort', close) }
      const isStale = () => abort.signal.aborted || authEpochRef.current !== epoch
      const bailIfStale = (): boolean => {
        if (!isStale()) return false
        detachClose()
        close()
        return true
      }
      abort.signal.addEventListener('abort', close, { once: true })
      try {
        await prepareRef.current()
        if (bailIfStale()) return
        // After switching the row into Peer, probe the persisted OAuth
        // session before starting a fresh handshake. A ready session resumes
        // straight into network selection instead of being overwritten.
        try {
          const probe = await pairing<{ state: string }>('status', {}, abort.signal)
          if (bailIfStale()) return
          if (probe.state === 'ready') {
            const result = await pairing<{ networks: Network[] }>('networks', {}, abort.signal)
            if (bailIfStale()) return
            const profile = await pairing<{ email: string }>('profile', {}, abort.signal).catch(() => null)
            if (bailIfStale()) return
            detachClose()
            close()
            setAccount(profile?.email ?? '')
            setNetworks(result.networks)
            const currentNetworkId = initialNetworkIdRef.current
            const preselected = currentNetworkId !== undefined && result.networks.some((network) => network.id === currentNetworkId)
              ? currentNetworkId
              : (result.networks[0]?.id ?? '')
            setSelected(preselected)
            setPreferredRelayId(initialPreferredRelayIdRef.current ?? null)
            if (result.networks.length === 0) {
              setCreating(true)
              setName((current) => current.trim() === '' ? tRef.current('wizard.peer.pairing.defaultNetworkName') : current)
            } else {
              setCreating(false)
            }
            setError('')
            started.current = true
            handshakeNeedsCleanupRef.current = false
            hydratedRef.current = true
            setStage('select')
            return
          }
        } catch (probeError) {
          detachClose()
          close()
          if (isStale()) return
          if (isNotPeerRouteError(probeError)) {
            setError('')
          } else if (isTransientPairingError(probeError)) {
            setError('transient')
          } else {
            setError(pairingErrorCode(probeError) || 'failed')
          }
          setStage('input')
          hydratedRef.current = false
          return
        }
        started.current = true
        handshakeNeedsCleanupRef.current = true
        setAuthorizationUrl('')
        setUserCode('')
        resetCopyCodeState()
        const result = await pairing<{ authorizationUrl: string; userCode?: string }>('start', { mode }, abort.signal)
        if (bailIfStale()) return
        if (browser !== null && !browser.closed) browser.location.replace(result.authorizationUrl)
        setAuthorizationUrl(result.authorizationUrl)
        setUserCode(result.userCode ?? '')
        resetCopyCodeState()
        setStage('authorize')
        detachClose()
      } catch (err) {
        if (!isStale()) {
          started.current = false
          if (isDeterministicStartRejection(err)) handshakeNeedsCleanupRef.current = false
        }
        detachClose()
        close()
        if (isStale()) return
        throw err
      } finally {
        if (flow.current === abort) flow.current = null
      }
    })
  }, [resetCopyCodeState, run])

  const cancel = useCallback(() => {
    const isJoining = stage === 'joining'
    const expectedNetworkId = joiningNetworkIdRef.current ?? (selected.trim() || null)
    return run(async () => {
      if (isJoining) {
        const leaveRes = await fetch(CLIENT_PEER_LEAVE_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(expectedNetworkId ? { expectedNetworkId } : {}),
        }).catch(() => null)
        const leaveBody = leaveRes !== null
          ? (await leaveRes.json().catch(() => ({}))) as { ok?: boolean; error?: { code?: string } }
          : null
        if (leaveRes === null || !leaveRes.ok || leaveBody?.ok !== true) {
          joiningNetworkIdRef.current = null
          const statusRes = await fetch(CLIENT_PEER_STATUS_ROUTE, { cache: 'no-store' }).catch(() => null)
          if (statusRes?.ok) {
            const latest = derivePeerStatusView(await statusRes.json().catch(() => null))
            if (latest !== null) {
              setLive(latest)
              onNetworkContextChange?.(latest.networkId ?? null)
            }
          }
          setStage('select')
          const code = leaveRes === null
            ? 'network'
            : leaveRes.status === 409 || leaveBody?.error?.code === 'network-changed'
              ? 'network-changed'
              : 'failed'
          throw new Error(code)
        }
      }
      signedOutRef.current = true
      hydratedRef.current = true
      joiningNetworkIdRef.current = null
      authEpochRef.current += 1
      hydrateAbortRef.current?.abort()
      hydrateAbortRef.current = null
      flow.current?.abort()
      flow.current = null
      await pairing('cancel')
      handshakeNeedsCleanupRef.current = false
      setAuthorizationUrl('')
      setUserCode('')
      resetCopyCodeState()
      started.current = false
      setCreating(false)
      setRenaming('')
      setPreferredRelayId(null)
      setStage('input')
    })
  }, [onNetworkContextChange, resetCopyCodeState, run, selected, stage])

  const joinSelected = useCallback(() => {
    if (stage !== 'select' || selected === '') return
    const targetNetworkId = selected
    onNetworkContextChange?.(null)
    void run(async () => {
      await pairing('join', {
        networkId: targetNetworkId,
        preferredRelayId,
      })
      joiningNetworkIdRef.current = targetNetworkId
      setPending(false)
      setClockSkew(false)
      setStage('joining')
    })
  }, [onNetworkContextChange, preferredRelayId, run, selected, stage])

  useEffect(() => {
    if (actionsRef !== undefined) {
      actionsRef.current = {
        cancel: () => { void cancel() },
        join: joinSelected,
        backToSelect: () => {
          joiningNetworkIdRef.current = null
          onNetworkContextChange?.(null)
          setStage('select')
        },
        backToStart: () => {
          onNetworkContextChange?.(null)
          setCreating(false)
          setRenaming('')
          setError('')
          setStage('input')
        },
        startBrowser: () => { start('browser') },
        retryHydration,
      }
    }
    onStateChange?.({
      stage,
      busy,
      canJoin: stage === 'select' && selected !== '' && networks.find((network) => network.id === selected)?.frozen !== true,
      selectedName: networks.find((network) => network.id === selected)?.name ?? '',
      transientError,
    })
  }, [actionsRef, busy, cancel, joinSelected, networks, onNetworkContextChange, onStateChange, retryHydration, selected, stage, start, transientError])

  const best = preview?.reduce<RelayProbe | undefined>((current, probe) =>
    probe.rttMs !== null && (current?.rttMs == null || probe.rttMs < current.rttMs) ? probe : current, undefined)
  const pinnedProbe = preferredRelayId !== null ? preview?.find((probe) => probe.relayId === preferredRelayId) : undefined

  const submitCreate = () => {
    if (busy || name.trim() === '') return
    void run(async () => {
      const { network } = await pairing<{ network: Network }>('create', { name: name.trim(), admissionMode })
      setNetworks((current) => [...current, network])
      setSelected(network.id)
      setName('')
      setCreating(false)
    })
  }

  const handleCopyCode = () => {
    const attempt = ++copyAttemptRef.current
    clearCopyCodeTimer()
    setCopiedCode(false)
    setCopyCodeFailed(false)
    const isAttemptActive = () => mountedRef.current && copyAttemptRef.current === attempt
    void copyTextToClipboard(userCode, { shouldContinue: isAttemptActive }).then((ok) => {
      if (!isAttemptActive()) return
      if (ok) {
        setCopyCodeFailed(false)
        setCopiedCode(true)
        announce(t('wizard.peer.pairing.copiedCode'))
        clearCopyCodeTimer()
        copyCodeTimerRef.current = setTimeout(() => {
          copyCodeTimerRef.current = null
          if (!mountedRef.current) return
          setCopiedCode(false)
        }, 1500)
      } else {
        setCopiedCode(false)
        setCopyCodeFailed(true)
      }
    })
  }

  const stepOneDone = stage === 'select' || stage === 'joining' || stage === 'online'
  const stepTwoDone = stage === 'online'
  const stepThreeDone = stage === 'online' && live?.gatewayState === 'authorized'

  return (
    <div className="zr-wizard-formStack">
      <div className="zr-wizard-peerCardHead">
        <div className="zr-wizard-peerTitleGroup">
          <h2>{t('wizard.role.peer')}</h2>
          {officialHost !== '' && (
            <span className="zr-wizard-peerBadge">{t('wizard.peer.pairing.officialBadge', { host: officialHost })}</span>
          )}
        </div>
        <div className="zr-wizard-miniSteps" aria-hidden="true">
          <span className="zr-wizard-miniStep" data-active={stage === 'input' || stage === 'authorize'} data-done={stepOneDone}>
            {t('wizard.peer.pairing.miniStep1')}
          </span>
          <span className="zr-wizard-miniStep" data-active={stage === 'select' || stage === 'joining'} data-done={stepTwoDone}>
            {t('wizard.peer.pairing.miniStep2')}
          </span>
          <span className="zr-wizard-miniStep" data-active={stage === 'online' && !stepThreeDone} data-done={stepThreeDone}>
            {t('wizard.peer.pairing.miniStep3')}
          </span>
        </div>
      </div>
      {error !== '' && <p className="zr-wizard-notice" data-tone="error" role="alert">{errorText}</p>}
      {stage === 'input' && (
        transientError ? (
          !hideInlineActions ? (
            <div className="zr-wizard-formStack">
              <button
                type="button"
                className="zr-wizard-btn zr-wizard-btnPrimary"
                disabled={busy}
                onClick={retryHydration}
              >
                {t('wizard.peer.pairing.retry')}
              </button>
            </div>
          ) : (
            <p className="zr-wizard-stepIntro">{t('wizard.peer.pairing.intro')}</p>
          )
        ) : (
        <>
          <p className="zr-wizard-stepIntro">{t('wizard.peer.pairing.intro')}</p>
          {!hideInlineActions && (
            <button
              type="button"
              className="zr-wizard-btn zr-wizard-btnPrimary"
              disabled={busy}
              onClick={() => start('browser')}
            >
              {busy ? (
                <>
                  <span className="zr-wizard-spinner" aria-hidden="true" />
                  <span>{t('wizard.peer.pairing.starting')}</span>
                </>
              ) : (
                t('wizard.peer.pairing.authorizeCta')
              )}
            </button>
          )}
          <div className="zr-wizard-inlineLinks" onClick={(event) => event.stopPropagation()}>
            {OFFICIAL_GATEWAY !== '' && (
              <>
                <a href={OFFICIAL_GATEWAY + '/signin?mode=signup'} target="_blank" rel="noopener noreferrer">{t('wizard.peer.pairing.signup')}</a>
                <a href={OFFICIAL_GATEWAY + '/signin?mode=reset'} target="_blank" rel="noopener noreferrer">{t('wizard.peer.pairing.reset')}</a>
              </>
            )}
            <button type="button" className="zr-wizard-link" disabled={busy} onClick={() => start('device')}>
              {t('wizard.peer.pairing.device')}
            </button>
          </div>
        </>
        )
      )}
      {stage === 'authorize' && (
        <div className="zr-wizard-formStack">
          <p className="zr-wizard-stepIntro" role="status">{userCode !== ''
            ? (t('wizard.peer.pairing.deviceInstructions'))
            : (t('wizard.peer.pairing.browserInstructions'))}</p>
          {userCode !== '' && (
            <>
              <div className="zr-wizard-codeBlock">
                <code className="zr-wizard-code">{userCode}</code>
                <button
                  type="button"
                  className="zr-wizard-linkBtn"
                  onClick={handleCopyCode}
                >
                  {copiedCode ? t('wizard.peer.pairing.copiedCode') : t('wizard.peer.pairing.copyCode')}
                </button>
              </div>
              {copyCodeFailed && (
                <p className="zr-wizard-notice" data-tone="error" role="alert">
                  {t('wizard.peer.pairing.copyCodeFailed')}
                </p>
              )}
            </>
          )}
          <div className="zr-wizard-row">
            <a className="zr-wizard-btn zr-wizard-btnPrimary" href={authorizationUrl} target="_blank" rel="noopener noreferrer">
              {t('wizard.peer.pairing.openBrowser')}
            </a>
            <button type="button" className="zr-wizard-btn" disabled={busy} onClick={() => void cancel()}>
              {t('wizard.peer.pairing.cancel')}
            </button>
          </div>
        </div>
      )}
      {stage === 'select' && (
        <>
          <div className="zr-wizard-accountBar">
            <span className="zr-wizard-accountInfo">
              <span className="zr-wizard-liveDot" aria-hidden="true" />
              <span>{t('wizard.peer.pairing.account')}: {account || (t('wizard.peer.pairing.noAccount'))}</span>
            </span>
            <button type="button" className="zr-wizard-linkBtn" disabled={busy} onClick={() => void cancel()}>
              {t('wizard.peer.pairing.signOut')}
            </button>
          </div>
          <div className="zr-wizard-networkHeader">
            <h3>{t('wizard.peer.pairing.networks')}</h3>
            <button type="button" className="zr-wizard-linkBtn" disabled={busy} onClick={() => setCreating((value) => !value)}>
              {creating ? t('wizard.peer.pairing.cancel') : t('wizard.peer.pairing.showCreate')}
            </button>
          </div>
          {creating && (
            <form
              className="zr-wizard-createPanel"
              onSubmit={(event) => {
                event.preventDefault()
                submitCreate()
              }}
            >
              {networks.length === 0 && (
                <div className="zr-wizard-formStack" style={{ marginBottom: 8 }}>
                  <strong>{t('wizard.peer.pairing.firstNetworkTitle')}</strong>
                  <p className="zr-wizard-hint" style={{ margin: 0 }}>{t('wizard.peer.pairing.firstNetworkHint')}</p>
                </div>
              )}
              <div className="zr-wizard-fieldGrid2">
                <div className="zr-wizard-field">
                  <label className="zr-wizard-label" htmlFor="zr-pairing-network-name">{t('wizard.peer.pairing.newName')}</label>
                  <input
                    id="zr-pairing-network-name"
                    className="zr-wizard-input"
                    autoFocus
                    value={name}
                    maxLength={32}
                    disabled={busy}
                    onChange={(event) => setName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.stopPropagation()
                        setCreating(false)
                      }
                    }}
                  />
                </div>
                <div className="zr-wizard-field">
                  <label className="zr-wizard-label" htmlFor="zr-pairing-admission">{t('wizard.peer.pairing.admission')}</label>
                  <select
                    id="zr-pairing-admission"
                    className="zr-wizard-select"
                    value={admissionMode}
                    disabled={busy}
                    onChange={(event) => setAdmissionMode(event.target.value === 'manual' ? 'manual' : 'both')}
                  >
                    <option value="both">{t('wizard.peer.pairing.automatic')}</option>
                    <option value="manual">{t('wizard.peer.pairing.manualAdmin')}</option>
                  </select>
                </div>
              </div>
              <div className="zr-wizard-row" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="zr-wizard-btn" disabled={busy} onClick={() => setCreating(false)}>
                  {t('wizard.peer.pairing.cancel')}
                </button>
                <button type="submit" className="zr-wizard-btn zr-wizard-btnPrimary" disabled={busy || name.trim() === ''}>
                  {t('wizard.peer.pairing.create')}
                </button>
              </div>
            </form>
          )}
          {networks.length === 0 ? (
            <p className="zr-wizard-notice">{t('wizard.peer.pairing.emptyNetworks')}</p>
          ) : (
            <div className="zr-wizard-networkGrid">
              {networks.map((network) => (
                <div
                  className="zr-wizard-networkCard"
                  data-selected={network.id === selected}
                  key={network.id}
                  onClick={() => {
                    if (!busy && renaming === '') setSelected(network.id)
                  }}
                >
                  <div className="zr-wizard-networkCardHead">
                    <label className="zr-wizard-networkNameBtn" onClick={(event) => event.stopPropagation()}>
                      <input
                        type="radio"
                        name="zr-oauth-network"
                        checked={network.id === selected}
                        disabled={busy}
                        onChange={() => setSelected(network.id)}
                      />
                      <span>{network.name}</span>
                    </label>
                    {network.frozen === true && (
                      <span className="zr-wizard-peerBadge">{t('wizard.peer.pairing.frozenBadge')}</span>
                    )}
                    {renaming !== network.id && network.frozen !== true && (
                      <button
                        type="button"
                        className="zr-wizard-link"
                        disabled={busy}
                        onClick={(event) => {
                          event.stopPropagation()
                          setRename(network.name)
                          setRenaming(network.id)
                        }}
                      >
                        {t('wizard.peer.pairing.rename')}
                      </button>
                    )}
                  </div>
                  <div className="zr-wizard-networkMeta">
                    {network.admissionMode === 'manual'
                      ? (t('wizard.peer.pairing.manual'))
                      : network.admissionMode === 'both'
                        ? (t('wizard.peer.pairing.both'))
                        : (t('wizard.peer.pairing.passphrase'))}
                  </div>
                  {renaming === network.id && (
                    <form
                      className="zr-wizard-field"
                      onClick={(event) => event.stopPropagation()}
                      onSubmit={(event) => {
                        event.preventDefault()
                        if (busy || rename.trim() === '') return
                        void run(async () => {
                          const result = await pairing<{ network: Network }>('rename', { networkId: network.id, name: rename.trim() })
                          setNetworks((current) => current.map((item) => item.id === result.network.id ? result.network : item))
                          setRenaming('')
                        })
                      }}
                    >
                      <input
                        aria-label={t('wizard.peer.pairing.name')}
                        className="zr-wizard-input"
                        autoFocus
                        value={rename}
                        maxLength={32}
                        disabled={busy}
                        onChange={(event) => setRename(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape') {
                            event.stopPropagation()
                            setRenaming('')
                          }
                        }}
                      />
                      <div className="zr-wizard-row">
                        <button type="submit" className="zr-wizard-btn zr-wizard-btnPrimary" disabled={busy || rename.trim() === ''}>{t('wizard.peer.pairing.save')}</button>
                        <button type="button" className="zr-wizard-btn" disabled={busy} onClick={() => setRenaming('')}>{t('wizard.peer.pairing.cancel')}</button>
                      </div>
                    </form>
                  )}
                </div>
              ))}
            </div>
          )}
          {selected !== '' && (preview === null || preview.length > 0) && (
            <section className="zr-wizard-probeBox">
              <div className="zr-wizard-probeHead">
                <div className="zr-wizard-row">
                  <span className="zr-wizard-probeTitle">{t('wizard.peer.pairing.latency')}</span>
                  {preferredRelayId !== null ? (
                    <span className="zr-wizard-probeSummary">
                      {t('wizard.peer.pairing.manualSelected')}: {pinnedProbe?.name || preferredRelayId}
                      {pinnedProbe !== undefined ? ` · ${pinnedProbe.rttMs === null ? t('wizard.peer.pairing.unreachable') : `${pinnedProbe.rttMs} ms`}` : ''}
                    </span>
                  ) : best !== undefined && best.rttMs !== null ? (
                    <span className="zr-wizard-probeSummary">{t('wizard.peer.pairing.recommended')}: {best.name || best.relayId} · {best.rttMs} ms</span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="zr-wizard-linkBtn"
                  onClick={() => setRetest((value) => value + 1)}
                >
                  {t('wizard.peer.pairing.retest')}
                </button>
              </div>
              <p className="zr-wizard-probeNote">{t('wizard.peer.pairing.latencyNote')}</p>
              {preview === null
                ? <p role="status" className="zr-wizard-hint">{t('wizard.peer.pairing.measuring')}</p>
                : preview.length === 0
                  ? <p className="zr-wizard-hint">{t('wizard.peer.pairing.noMeasurements')}</p>
                  : <RelayProbeChips
                      t={t}
                      values={preview}
                      recommended={best?.relayId}
                      selected={preferredRelayId}
                      onSelect={setPreferredRelayId}
                    />}
            </section>
          )}
          {!hideInlineActions && (
            <div className="zr-wizard-row" style={{ justifyContent: 'space-between' }}>
              <button type="button" className="zr-wizard-btn" disabled={busy} onClick={() => void cancel()}>{t('wizard.peer.pairing.backRoles')}</button>
              <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" disabled={busy || selected === ''} onClick={joinSelected}>{t('wizard.peer.pairing.join')}</button>
            </div>
          )}
        </>
      )}
      {stage === 'joining' && (
        <div className="zr-wizard-formStack">
          <div className="zr-wizard-row" role="status">
            <span className="zr-wizard-spinner" aria-hidden="true" />
            <span>{pending ? (t('wizard.peer.pairing.pending')) : (t('wizard.peer.pairing.connecting'))}</span>
          </div>
          {clockSkew && (
            <p className="zr-wizard-notice" data-tone="warn" role="status">
              {t('wizard.peer.clockSkewBanner')}
            </p>
          )}
          {!hideInlineActions && (
            <div>
              <button type="button" className="zr-wizard-btn" disabled={busy} onClick={() => void cancel()}>{t('wizard.peer.pairing.cancel')}</button>
            </div>
          )}
        </div>
      )}
      {stage === 'online' && live !== undefined && <PeerSuccess
        t={t}
        status={live}
        networkLabel={networks.find((network) => network.id === selected)?.name}
        backLabel={t('wizard.peer.pairing.backNetworks')}
        onBack={() => {
          onNetworkContextChange?.(null)
          setStage('select')
        }}
        onDone={onDone}
        onRetest={onRetestLive !== undefined ? () => {
          setRetestLiveBusy(true)
          void onRetestLive().finally(() => setRetestLiveBusy(false))
        } : undefined}
        onSelectRelay={onSelectRelay !== undefined ? (relayId) => {
          setRetestLiveBusy(true)
          void onSelectRelay(relayId).finally(() => setRetestLiveBusy(false))
        } : undefined}
        retestBusy={retestLiveBusy}
        hideActions={hideInlineActions}
        hostedStatus={hostedStatus}
        hostedStatusNetworkId={hostedStatusNetworkId}
        hostedPresentation={hostedPresentation}
        hostedTicket={hostedTicket}
        hostedTicketBusy={hostedTicketBusy}
        hostedTicketFailed={hostedTicketFailed}
        onMintHostedTicket={onMintHostedTicket}
        disabled={disabled}
      />}
      {announcer}
    </div>
  )
}
