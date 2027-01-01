import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { Button, SettingsForm, SettingsValueField, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SettingsFormLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import { useFocusTrap } from '../a11y/useFocusTrap.ts'
import { confirmDialog } from '../ConfirmDialog.tsx'
import type { ConfirmDialogRequest } from '../ConfirmDialog.tsx'
import { showZenToast } from '../notifications/toast-bus.ts'
import { useVisibilityClock, useVisibilityPolling } from '../visibility-polling.ts'
import { FormField } from '../FormField.tsx'
import { notifyClientConfigChanged } from '../client-config.ts'
import {
  ADMIN_ACTION_ROUTE,
  ADMIN_HOSTED_TICKET_ROUTE,
  ADMIN_PAIR_ROUTE,
  ADMIN_PLUGIN_BRIDGE_ROUTE,
  ADMIN_PUSH_TEST_ROUTE,
  ADMIN_STATUS_ROUTE,
  CLIENT_CLAIM_ROUTE,
  CLIENT_CONFIG_ROUTE,
  CLIENT_DEBUG_REPORT_ROUTE,
  CLIENT_PEER_DISMISS_REVOKED_ROUTE,
  CLIENT_PEER_JOIN_ROUTE,
  CLIENT_PEER_LEAVE_ROUTE,
  CLIENT_PEER_REPROBE_ROUTE,
  CLIENT_PEER_STATUS_ROUTE,
  CLIENT_PEER_TOGGLE_MOUNT_ROUTE,
  CLIENT_PEER_TRUST_ROUTE,
  CLIENT_RECONNECT_ROUTE,
  CLIENT_STATUS_ROUTE,
  CLIENT_TELEMETRY_ACK_ROUTE,
  CLIENT_TELEMETRY_PREVIEW_ROUTE,
  CLIENT_UNPAIR_ROUTE,
  MAX_PAIRED_SERVERS,
  awaitClientStatusReady,
  debugExportFileName,
  canSubmitClientPairing,
  claimDeviceNameOf,
  createLatestGate,
  clientStatusLineOf,
  deriveClientStatusView,
  derivePeerStatusView,
  deriveRelayQuotaWarning,
  deriveSettingsView,
  formatQuotaBytes,
  localOpsAllowed,
  normalizePairingCode,
  relayQuotaCopyParts,
  resolveHostedPwaPresentation,
  sanitizeHostedLoginUrl,
  shouldReloadAfterClientActivation,
  shouldShowPeerVersionPrompt,
  shouldShowRemoteEnvironments,
  ticketMatchesReadyUrl,
  isRttCapDemotion,
  type PeerStatusDeviceView,
  type PeerStatusView,
} from '../../client-data/settings-form.ts'
import {
  DEFAULT_COMPAT_POLICY,
  evaluateAdapterSupport,
  getAdapterCompatPolicy,
  type AdapterCompatWindowPolicy,
} from '../../compat-policy.ts'
import { deriveCompatWarnings } from '../../client-data/compat-warnings.ts'
import { bridgeSectionState, pluginBridgeHintKey, togglePluginConsent } from '../../client-data/plugin-bridge.ts'
import type { PluginBridgeStatusView } from '../../client-data/plugin-bridge.ts'
import { formatCompatWarningCopy } from '../compat-warning-copy.ts'
import { derivePeerOverviewSummary } from '../../client-data/wizard.ts'
import { CURRENT_SESSION_STORAGE_KEY, parseCurrentSessionStorage } from '../../client-data/current-session.ts'
import { isRemoteSessionId } from '../../client-data/remote-drop.ts'
import type {
  AdminStatusBody,
  ClaimRouteBody,
  ClientConfigBody,
  ClientConnectionView,
  ClientServerView,
  ClientStatusBody,
  HostedSuccessTicket,
  SettingsDeviceView,
  SettingsFieldState,
  SettingsFieldView,
  SettingsPairingView,
  TelemetryPreviewBody,
  VapidSubjectStatus,
  ZenRemoteSettingsForm,
} from '../../client-data/settings-form.ts'
import { NS } from '../locales.ts'
import { useCopyFeedback } from '../use-copy-feedback.ts'
import { FormError, useAnnouncer } from '../LiveRegion.tsx'
import { qrPngDataUrl } from '../../client-data/qr.ts'
import { remoteDropDiagnostics } from '../effects/remote-drop.ts'
import { describeShare } from '../../client-data/shares.ts'
import type { ShareEntryView, SharesStore } from '../../client-data/shares.ts'

function BridgeDiagnosticRow({
  row,
  withPrefix,
  policy,
  t,
}: {
  row: PluginBridgeStatusView
  withPrefix: boolean
  policy?: AdapterCompatWindowPolicy | undefined
  t: PropsLocale<typeof NS>['t']
}) {
  const isDriftedBridge = row.stateKey === 'settings.bridge.stateBridged' && row.compatibility !== undefined
  const statusText = row.stateKey === 'settings.bridge.stateVersionMismatch'
    ? t(row.stateKey, { version: row.serverVersion ?? '?' })
    : isDriftedBridge
      ? t('settings.bridge.stateBridgedDrift', { version: row.serverVersion ?? '?' })
      : t(row.stateKey)
  const hintKey = pluginBridgeHintKey(row.stateKey)
  const hintText = row.stateKey === 'settings.bridge.stateVersionMismatch'
    ? row.olderSide === 'local'
      ? t('settings.bridge.hintVersionMismatchOlderLocal')
      : row.olderSide === 'server'
        ? t('settings.bridge.hintVersionMismatchOlderServer')
        : t('settings.bridge.hintVersionMismatch')
    : isDriftedBridge
      ? row.olderSide === 'local'
        ? t('settings.bridge.hintDriftOlderLocal')
        : row.olderSide === 'server'
          ? t('settings.bridge.hintDriftOlderServer')
          : t('settings.bridge.hintDriftUnknown')
      : hintKey !== undefined
        ? t(hintKey)
        : undefined
  const hasPolicy = policy !== undefined && row.plugin === policy.plugin
  const localSupport = hasPolicy && row.localVersion !== ''
    ? evaluateAdapterSupport(row.localVersion, policy)
    : row.localSupport
  const serverSupport = hasPolicy && row.serverVersion !== undefined && row.serverVersion !== ''
    ? evaluateAdapterSupport(row.serverVersion, policy)
    : row.serverSupport
  const localUnsupported = localSupport === 'unsupported'
  const serverUnsupported = serverSupport === 'unsupported'
  const unsupportedText = policy === undefined
    ? undefined
    : localUnsupported && serverUnsupported
      ? t('settings.bridge.unsupportedBoth', { min: policy.minSupported })
      : localUnsupported
        ? t('settings.bridge.unsupportedLocal', {
          version: row.localVersion !== '' ? row.localVersion : '?',
          min: policy.minSupported,
        })
        : serverUnsupported
          ? t('settings.bridge.unsupportedServer', {
            version: row.serverVersion ?? '?',
            min: policy.minSupported,
          })
          : undefined
  const localDeprecated = localSupport === 'deprecated'
  const serverDeprecated = serverSupport === 'deprecated'
  const sunsetText = policy === undefined
    ? undefined
    : localDeprecated && serverDeprecated
      ? t('settings.bridge.sunsetBoth', {
        nextMin: policy.nextMinSupported,
        trigger: policy.nextMinTrigger,
      })
      : localDeprecated
        ? t('settings.bridge.sunsetLocal', {
          version: row.localVersion !== '' ? row.localVersion : '?',
          nextMin: policy.nextMinSupported,
          trigger: policy.nextMinTrigger,
        })
        : serverDeprecated
          ? t('settings.bridge.sunsetServer', {
            version: row.serverVersion ?? '?',
            nextMin: policy.nextMinSupported,
            trigger: policy.nextMinTrigger,
          })
          : undefined
  return (
    <div data-zen-remote="bridge-diagnostic-row" data-plugin={row.plugin}>
      <p className="zr-settings-hint" data-invalid={hintKey !== undefined ? 'true' : undefined}>
        {withPrefix ? `${t('settings.bridge.title')} · ` : ''}
        {row.plugin} · {row.localVersion !== '' ? `v${row.localVersion}` : '—'} · {statusText}
      </p>
      {hintText !== undefined && <p className="zr-settings-hint">{hintText}</p>}
      {unsupportedText !== undefined && <p className="zr-settings-hint" data-invalid="true">{unsupportedText}</p>}
      {sunsetText !== undefined && <p className="zr-settings-hint">{sunsetText}</p>}
    </div>
  )
}

export interface SettingsSectionProps extends PropsRuntime<'plugins.row.config'>, PropsLocale<typeof NS> {
  config: ZenRemoteSettingsForm
  shares: SharesStore
}

const PAIR_ROLES = ['web', 'desktop-client'] as const
type PairRole = (typeof PAIR_ROLES)[number]

const DEVICE_KINDS = ['auto', 'phone', 'desktop'] as const

const DEVICE_NAME_MAX = 40

type PushTest =
  | { state: 'idle' }
  | { state: 'busy' }
  | { state: 'ok', sent: number, failed: number }
  | { state: 'fail' }

/** One admin-status load's outcome; `error.status` is undefined for network /
 * non-JSON failures. `stale` keeps the last ready body on screen after a
 * failed refresh (T15-fix 1). */
type Load =
  | { state: 'loading' }
  | { state: 'ready', body: AdminStatusBody }
  | { state: 'stale', body: AdminStatusBody }
  | { state: 'error', status: number | undefined }

/** One client-status load's outcome, same stale contract as {@link Load}. */
type ClientLoad =
  | { state: 'loading' }
  | { state: 'ready', view: ClientConnectionView }
  | { state: 'stale', view: ClientConnectionView }
  | { state: 'error' }

/** One pairing attempt's classified failure, rendered by code. */
interface PairFail {
  code: string
  retryAfterMs?: number
}

/** Which peer-join fields carry a field-level error for a given failure code.
 * Form-level failures (rate-limited, gateway-unreachable, unexpected, ...)
 * stay in the role="alert" container and mark no input invalid. */
function peerJoinInvalidFields(fail: string | null): {
  input: boolean
  email: boolean
  password: boolean
  net: boolean
} {
  switch (fail) {
    case 'invalid-invite':
    case 'invalid-gateway':
      return { input: true, email: false, password: false, net: false }
    case 'email-required':
      return { input: false, email: true, password: false, net: false }
    case 'password-required':
      return { input: false, email: false, password: true, net: false }
    case 'credentials-required':
    case 'auth-failed':
      return { input: false, email: true, password: true, net: false }
    default:
      return { input: false, email: false, password: false, net: false }
  }
}

async function postJson(url: string, payload: Record<string, unknown>): Promise<{ ok: boolean, sent: number, failed: number }> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const body = await res.json().catch(() => ({})) as { ok?: boolean, sent?: unknown, failed?: unknown }
    return {
      ok: res.ok && body.ok === true,
      sent: typeof body.sent === 'number' ? body.sent : 0,
      failed: typeof body.failed === 'number' ? body.failed : 0,
    }
  } catch {
    return { ok: false, sent: 0, failed: 0 }
  }
}

function showDebugToast(text: string, isError = false): void {
  showZenToast({
    message: text,
    tone: isError ? 'danger' : 'positive',
    source: 'debug-export-toast',
    durationMs: 3000,
  })
}

export function SettingsSection(props: SettingsSectionProps) {
  if (props.view === 'summary') {
    return (
      <div data-zen-remote="settings">
        <p className="zr-settings-summary">{props.t('settings.summary')}</p>
      </div>
    )
  }
  return <SettingsSectionPage {...props} />
}

class StatusError extends Error {
  readonly status: number | undefined

  constructor(status: number | undefined) {
    super(status === undefined ? 'status unavailable' : `status ${status}`)
    this.name = 'StatusError'
    this.status = status
  }
}

type SectionT = SettingsSectionProps['t']

function clientStatusText(view: ClientConnectionView, now: number, t: SectionT): string {
  const line = clientStatusLineOf(view, now)
  switch (line.kind) {
    case 'connectedName': return t('settings.client.statusConnectedName', { serverName: line.serverName })
    case 'connected': return t('settings.client.statusConnected', { serverUrl: line.serverUrl })
    case 'offlineRetry': return t('settings.client.statusOfflineRetry', { seconds: line.seconds })
    case 'offlineRetrySoon': return t('settings.client.statusOfflineRetrySoon')
    case 'unreachable': return t('settings.client.statusUnreachable')
    case 'revoked': return t('settings.client.statusRevoked')
    case 'incompatible': return t('settings.client.statusIncompatible')
    case 'unexpected': return t('settings.client.statusUnexpected')
    case 'invalidUrl': return t('settings.client.statusInvalidUrl')
    default: return t('settings.client.statusUnpaired')
  }
}

/**
 * Copy for a discrete connection transition. The retry countdown is excluded:
 * it changes every second, and announcing it would queue a new message each
 * tick. The state string, not the clock, drives when this is spoken.
 */
function clientAnnouncementText(view: ClientConnectionView, t: SectionT): string {
  const line = clientStatusLineOf(view, 0)
  switch (line.kind) {
    case 'offlineRetry':
    case 'offlineRetrySoon':
      return view.state === 'unexpected' ? t('settings.client.statusUnexpected') : t('settings.client.statusUnreachable')
    default:
      return clientStatusText(view, 0, t)
  }
}

function pairFailText(fail: PairFail, t: SectionT): string {
  switch (fail.code) {
    case 'invalid': return t('settings.client.failInvalid')
    case 'insecure-http': return t('settings.client.failInsecureHttp')
    case 'bad-code': return t('settings.client.failBadCode')
    case 'locked': {
      const minutes = Math.max(1, Math.ceil((fail.retryAfterMs ?? 0) / 60000))
      return t('settings.client.failLocked', { minutes })
    }
    case 'unreachable': return t('settings.client.failUnreachable')
    case 'role-mismatch': return t('settings.client.failRoleMismatch')
    case 'limit-reached': return t('settings.client.failLimitReached')
    default: return t('settings.client.failUnexpected')
  }
}

function serverHasDiag(server: ClientServerView): boolean {
  return server.lastError !== '' || server.compat !== undefined || server.pluginBridge.length > 0
}

function serverStateBadge(server: ClientServerView, now: number, t: SectionT): { text: string, tone: 'live' | 'warn' | 'invalid' | undefined } {
  switch (server.state) {
    case 'connected': return { text: t('settings.client.serverStateConnected'), tone: 'live' }
    case 'unreachable':
    case 'unexpected': {
      if (server.nextRetryAt === undefined) return { text: t('settings.client.serverStateOffline'), tone: 'warn' }
      const seconds = Math.max(0, Math.ceil((server.nextRetryAt - now) / 1000))
      return {
        text: seconds > 0 ? t('settings.client.serverStateRetry', { seconds }) : t('settings.client.serverStateRetrySoon'),
        tone: 'warn',
      }
    }
    case 'revoked': return { text: t('settings.client.serverStateRevoked'), tone: 'invalid' }
    case 'incompatible': return { text: t('settings.client.serverStateIncompatible'), tone: 'invalid' }
    case 'invalid-url': return { text: t('settings.client.serverStateInvalidUrl'), tone: 'invalid' }
    default: return { text: t('settings.client.serverStateUnpaired'), tone: undefined }
  }
}

function peerDevicePathCopyOf(path: PeerStatusDeviceView['path'], t: SectionT): string {
  switch (path) {
    case 'lan': return t('wizard.peer.devicePathLan')
    case 'p2p': return t('wizard.peer.devicePathP2p')
    case 'relay': return t('wizard.peer.devicePathRelay')
    case 'mismatch': return t('wizard.peer.devicePathMismatch')
    default: return t('wizard.peer.devicePathOffline')
  }
}

function safeGatewayHref(origin?: string): string | null {
  if (origin === undefined || origin === '') return null
  try {
    const parsed = new URL(origin)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : null
  } catch {
    return null
  }
}

function peerStateCopyOf(
  state: string,
  t: SectionT,
  deniedReason?: string,
  pauseReason?: 'member' | 'quota',
): string {
  switch (state) {
    case 'authorized': return t('wizard.light.pass')
    case 'pending-approval': return t('wizard.peer.pendingApproval')
    case 'connecting': return t('wizard.peer.connecting')
    case 'offline': return t('wizard.peer.offline')
    case 'mismatch': return t('wizard.peer.mismatch')
    case 'identity-error': return t('wizard.peer.identityError')
    case 'incompatible': return t('wizard.peer.incompatible')
    case 'paused':
      return pauseReason === 'quota' ? t('wizard.peer.pausedQuota') : t('wizard.peer.revoked')
    case 'revoked': {
      if (deniedReason === 'join key rejected') return t('wizard.peer.deniedBadKey')
      if (deniedReason === 'network is full') return t('wizard.peer.deniedFull')
      if (deniedReason === 'network not found') return t('wizard.peer.deniedNoNetwork')
      return t('wizard.peer.revoked')
    }
    default: return t('wizard.peer.notJoined')
  }
}

function PeerDeviceRow(props: {
  device: PeerStatusDeviceView
  busy: boolean
  cap: string
  onToggle: (mounted: boolean) => void
  onTrust: () => void
  t: SectionT
}): ReactNode {
  const { device, busy, cap, onToggle, onTrust, t } = props
  const usable = device.path === 'lan' || device.path === 'p2p' || device.path === 'relay'
  return (
    <div className="zr-settings-device">
      <div className="zr-settings-device-head">
        <span className="zr-settings-device-name">{device.name !== '' ? device.name : device.nodeId}</span>
        <span
          className="zr-settings-badge"
          data-live={usable ? 'true' : undefined}
          data-invalid={device.path === 'mismatch' ? 'true' : undefined}
        >
          {isRttCapDemotion(device)
            ? t('wizard.peer.devicePathRelayDemoted', { rtt: String(device.directRttMs), cap })
            : peerDevicePathCopyOf(device.path, t)}
        </span>
        {usable && device.rttMs !== null ? (
          <span className="zr-settings-badge">{t('wizard.peer.deviceRtt', { ms: String(device.rttMs) })}</span>
        ) : null}
        {device.path !== 'mismatch' && !device.mounted ? (
          <span className="zr-settings-badge">{t('wizard.peer.deviceIgnore')}</span>
        ) : null}
        <span className="zr-settings-hint">{device.nodeId}</span>
      </div>
      {device.path === 'mismatch' ? (
        <>
          <p className="zr-settings-hint" data-invalid="true">{t('wizard.peer.mismatchNote')}</p>
          <div className="zr-settings-device-actions">
            <Button variant="outline" size="sm" disabled={busy} onClick={onTrust}>{t('wizard.peer.trustNew')}</Button>
          </div>
        </>
      ) : (
        <div className="zr-settings-device-actions">
          <Switch
            checked={device.mounted}
            disabled={busy}
            onChange={onToggle}
            label={t('wizard.peer.deviceMount')}
          />
        </div>
      )}
    </div>
  )
}

function SettingsSectionPage({ config, shares, t }: SettingsSectionProps) {
  const form = useSyncExternalStore(
    useCallback((cb: () => void) => config.subscribe(cb), [config]),
    () => config.getSnapshot(),
  )

  const statusGate = useMemo(createLatestGate, [])
  const clientGate = useMemo(createLatestGate, [])

  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const { announce, announcer } = useAnnouncer()
  const [clientLoad, setClientLoad] = useState<ClientLoad>({ state: 'loading' })
  const [now, setNow] = useState(() => Date.now())
  const [pairRole, setPairRole] = useState<PairRole>('web')
  const [pairBusy, setPairBusy] = useState(false)
  const [pairFailed, setPairFailed] = useState(false)
  const [freshPairing, setFreshPairing] = useState<{ code: string, expiresAt: number, role: 'web' | 'desktop-client' } | null>(null)
  const [deviceBusy, setDeviceBusy] = useState(false)
  const [deviceFailed, setDeviceFailed] = useState(false)
  // The device row currently renamed in place (Electron lacks the blocking
  // JS dialog methods, so renames edit inline).
  const [renaming, setRenaming] = useState<{ id: string, draft: string } | null>(null)
  const [pushTest, setPushTest] = useState<PushTest>({ state: 'idle' })
  const [debugBusy, setDebugBusy] = useState(false)
  const [telemetryPreview, setTelemetryPreview] = useState<TelemetryPreviewBody | null>(null)
  const [telemetryViaBlocked, setTelemetryViaBlocked] = useState(false)
  const [telemetryBusy, setTelemetryBusy] = useState(false)
  const [telemetrySaveError, setTelemetrySaveError] = useState<'saveFailed' | 'rowSyncFailed' | null>(null)
  const [telemetryModalOpen, setTelemetryModalOpen] = useState(false)
  const telemetryDialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(telemetryDialogRef, {
    active: telemetryModalOpen,
    onEscape: () => setTelemetryModalOpen(false),
  })
  const hostedUrlCopy = useCopyFeedback({ resetMs: 1800, onCopied: () => announce(t('wizard.card.copied')) })
  const [hostedTicketBusy, setHostedTicketBusy] = useState(false)
  const [hostedTicketFailed, setHostedTicketFailed] = useState(false)
  const hostedTicketCopy = useCopyFeedback({ resetMs: 1800, onCopied: () => announce(t('wizard.card.copied')) })
  const [hostedTicketBox, setHostedTicketBox] = useState<HostedSuccessTicket | null>(null)
  const hostedTicketSeqRef = useRef(0)

  const [pairUrl, setPairUrl] = useState('')
  const [pairUrlTouched, setPairUrlTouched] = useState(false)
  const [pairCode, setPairCode] = useState('')
  const [claimBusy, setClaimBusy] = useState(false)
  const [claimFail, setClaimFail] = useState<PairFail | null>(null)
  const [unpairBusy, setUnpairBusy] = useState(false)
  const [unpairDone, setUnpairDone] = useState(false)
  const [unpairFailed, setUnpairFailed] = useState(false)
  const unpairSeqRef = useRef(0)
  const [reconnectBusy, setReconnectBusy] = useState(false)
  const [reconnectFailed, setReconnectFailed] = useState(false)
  const reconnectSeqRef = useRef(0)
  const deviceTokenConfiguredRef = useRef(form.deviceToken.configured)
  deviceTokenConfiguredRef.current = form.deviceToken.configured
  const [entryBusy, setEntryBusy] = useState<string | null>(null)
  const [entryActionFailed, setEntryActionFailed] = useState(false)
  const pairCodeRef = useRef<HTMLInputElement | null>(null)

  const loadStatus = useCallback((options?: { signal: AbortSignal }): Promise<void> => {
    const ticket = statusGate.next()
    return fetch(ADMIN_STATUS_ROUTE, options)
      .then((res) => {
        if (!res.ok) return Promise.reject(new StatusError(res.status))
        return res.json() as Promise<AdminStatusBody>
      })
      .then((body) => {
        // A 200 whose body is not ok:true is a FAILED load (T16-fix2): it
        // throws into the catch, which keeps the last ready data instead of
        // letting a broken body overwrite it.
        if (body?.ok !== true) throw new StatusError(undefined)
        if (options?.signal.aborted || !statusGate.isLatest(ticket)) return
        setLoad({ state: 'ready', body })
        setNow(Date.now())
        setFreshPairing(null)
      })
      .catch((error: unknown) => {
        if (!statusGate.isLatest(ticket)) return
        if (options?.signal.aborted && options.signal.reason?.name !== 'TimeoutError') return
        // T15-fix 1: a failed REFRESH keeps the last ready data on screen and
        // says so; only a failed FIRST load enters the error state. Saving a
        // restart-required field reloads the plugin row (T17), so the first
        // post-save refresh can land inside that reload window — the second
        // pull (1.5s later) then lands the fresh values.
        setLoad((prev) => prev.state === 'ready' || prev.state === 'stale'
          ? { state: 'stale', body: prev.body }
          : { state: 'error', status: error instanceof StatusError ? error.status : undefined })
      })
  }, [statusGate])

  const loadClientStatus = useCallback((options?: { signal: AbortSignal }): Promise<void> => {
    const ticket = clientGate.next()
    return fetch(CLIENT_STATUS_ROUTE, options)
      .then((res) => {
        if (!res.ok) return Promise.reject(new StatusError(res.status))
        return res.json() as Promise<ClientStatusBody>
      })
      .then((body) => {
        if (options?.signal.aborted || !clientGate.isLatest(ticket)) return
        setClientLoad({ state: 'ready', view: deriveClientStatusView(body) })
      })
      .catch(() => {
        if (!clientGate.isLatest(ticket)) return
        if (options?.signal.aborted && options.signal.reason?.name !== 'TimeoutError') return
        setClientLoad((prev) => prev.state === 'ready' || prev.state === 'stale'
          ? { state: 'stale', view: prev.view }
          : { state: 'error' })
      })
  }, [clientGate])

  const clientView = clientLoad.state === 'ready' || clientLoad.state === 'stale' ? clientLoad.view : undefined
  const adminBody = (load.state === 'ready' || load.state === 'stale') ? load.body : undefined
  const hostedGateway = adminBody?.gateway?.hosted
  const showRemoteEnvironments = load.state === 'ready' && shouldShowRemoteEnvironments(load.body)
  const serverRows: readonly ClientServerView[] = clientView?.servers ?? []
  // #56: the 立即重连 entries key off the REAL offline state, never the
  // presence of a scheduled retry — the ladder can legitimately sit
  // offline with no timer armed (a handshake a retry joined just died),
  // and gating on nextRetryAt disabled every manual entrance in exactly
  // that state. View 'unreachable' is the wire 'offline' (T55 alias);
  // online / connecting / unpaired / revoked / incompatible stay closed,
  // matching the route's offline-only contract.
  const entryReconnectable = (server: ClientServerView): boolean => server.state === 'unreachable'
  const anyReconnectable = clientView !== undefined
    && (serverRows.length > 0 ? serverRows.some(entryReconnectable) : clientView.state === 'unreachable')
  const maxServers = clientView?.maxServers ?? MAX_PAIRED_SERVERS
  const dropDiag = remoteDropDiagnostics()
  const clientRetryAt = [clientView?.nextRetryAt, ...serverRows.map((server) => server.nextRetryAt)]
    .reduce<number | undefined>((soonest, at) => (at !== undefined && (soonest === undefined || at < soonest) ? at : soonest), undefined)
  const statusPoll = config.statusPoll()
  const runClientStatus = useVisibilityPolling(loadClientStatus, clientView?.state === 'connected' ? 15_000 : null, {
    enabled: statusPoll === 'client',
  })
  const clientCountingDown = statusPoll === 'client' && clientRetryAt !== undefined
  const legacyTopDiag = clientView !== undefined && serverRows.length === 0
  const hasServerDiag = serverRows.some(serverHasDiag)
  const diagVisible = clientView !== undefined && (
    clientView.intercept !== undefined
    || clientView.pluginRouteIntercept !== undefined
    || clientView.uploadProbe !== undefined
    || dropDiag.installed
    || dropDiag.notInstalledReason !== undefined
    || hasServerDiag
    || (legacyTopDiag && (clientView.lastError !== '' || clientView.compat !== undefined || (clientView.pluginBridge?.length ?? 0) > 0))
  )

  // Announce only discrete connection transitions. The visible line below
  // carries a per-second retry countdown, so giving it a live region would
  // queue one announcement per second; the wire state is the stable key.
  const announcedStateRef = useRef<string | null>(null)
  useEffect(() => {
    if (clientView === undefined) {
      announcedStateRef.current = null
      return
    }
    if (announcedStateRef.current === clientView.state) return
    announcedStateRef.current = clientView.state
    announce(clientAnnouncementText(clientView, t))
  }, [clientView, announce, t])

  useEffect(() => {
    if (!clientCountingDown) return
    const timer = window.setTimeout(runClientStatus, Math.max(0, clientRetryAt + 1500 - Date.now()))
    return () => { window.clearTimeout(timer) }
  }, [clientCountingDown, clientRetryAt, runClientStatus])

  const runReconnect = async (): Promise<void> => {
    const seq = ++reconnectSeqRef.current
    setReconnectBusy(true)
    setReconnectFailed(false)
    try {
      const res = await fetch(CLIENT_RECONNECT_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      if (seq !== reconnectSeqRef.current) return
      if (res.ok) {
        loadClientStatus()
        refreshTimers.current.push(window.setTimeout(() => { loadClientStatus() }, 1500))
      } else {
        setReconnectFailed(true)
      }
    } catch {
      if (seq !== reconnectSeqRef.current) return
      setReconnectFailed(true)
    } finally {
      if (seq === reconnectSeqRef.current) {
        setReconnectBusy(false)
      }
    }
  }

  const data = load.state === 'ready' || load.state === 'stale'
    ? deriveSettingsView(load.body, { now, rowUser: config.rowUser() })
    : undefined
  const compatPolicy = data?.compatPolicy ?? clientView?.compatPolicy ?? DEFAULT_COMPAT_POLICY
  const localCompatWarnings = deriveCompatWarnings({
    localDshVersion: data?.dshVersion ?? clientView?.localDshVersion,
    localPlugins: data?.localPlugins ?? clientView?.localPlugins,
    compatPolicy,
  })
  const localCompatSeverity: 'hard' | 'soft' = localCompatWarnings.some((item) => item.severity === 'hard')
    ? 'hard'
    : 'soft'
  const clientRole = config.savedRoleIsClient()
  const peerRole = config.savedRoleIsPeer()

  const [peerView, setPeerView] = useState<PeerStatusView | undefined>()
  const peerViewRef = useRef<PeerStatusView | undefined>(peerView)
  peerViewRef.current = peerView
  const [peerBusyNode, setPeerBusyNode] = useState<string | null>(null)
  const [peerActionFailed, setPeerActionFailed] = useState(false)
  const [peerJoinMode, setPeerJoinMode] = useState<'invite' | 'gateway'>('invite')
  const [peerJoinInput, setPeerJoinInput] = useState('')
  const [peerGatewayEmail, setPeerGatewayEmail] = useState('')
  const [peerGatewayPassword, setPeerGatewayPassword] = useState('')
  const [peerSelectionToken, setPeerSelectionToken] = useState('')
  const [peerCandidateNetworks, setPeerCandidateNetworks] = useState<readonly { id: string; name: string }[]>([])
  const [peerSelectedNetId, setPeerSelectedNetId] = useState('')
  const [peerJoinBusy, setPeerJoinBusy] = useState(false)
  const [peerJoinFail, setPeerJoinFail] = useState<string | null>(null)
  const peerJoinErrorId = useId()
  const peerJoinFields = peerJoinInvalidFields(peerJoinFail)
  const [peerLeaveNote, setPeerLeaveNote] = useState<string | undefined>()
  const [, setVersionDismissTick] = useState(0)
  const isVersionDismissed = (key: string): boolean => {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem(key) === '1'
    } catch {
      return false
    }
  }
  const dismissVersionKey = (key: string | null): void => {
    if (key === null) return
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(key, '1')
    } catch {}
    setVersionDismissTick((n) => n + 1)
  }
  const peerStatusTicket = useMemo(createLatestGate, [])
  const loadPeerStatus = useCallback((options?: { signal: AbortSignal }): Promise<void> => {
    const ticket = peerStatusTicket.next()
    return fetch(CLIENT_PEER_STATUS_ROUTE, options)
      .then((res) => {
        if (!res.ok) return Promise.reject(new StatusError(res.status))
        return res.json() as Promise<PeerStatusView>
      })
      .then((body) => {
        if (options?.signal.aborted || !peerStatusTicket.isLatest(ticket)) return
        setPeerView(derivePeerStatusView(body))
      })
      .catch(() => {})
  }, [peerStatusTicket])
  useVisibilityPolling(loadPeerStatus, 5000, {
    enabled: peerRole,
    immediate: true,
  })

  const hostedPresentation = resolveHostedPwaPresentation({
    role: peerRole ? 'peer' : clientRole ? 'client' : 'host',
    hostedStatus: hostedGateway,
    hostedGuidance: adminBody?.hostedGuidance,
    peerNetworkId: peerView?.networkId ?? null,
  })
  const hostedMatchesPeer = !peerRole
    || hostedGateway?.networkId === undefined
    || (peerView?.networkId !== undefined && peerView.networkId !== '' && hostedGateway.networkId === peerView.networkId)
  const effectiveHostedReadyUrl = hostedMatchesPeer ? hostedPresentation.readyUrl : null
  const activeHostedTicketBox = hostedTicketBox !== null
    && hostedTicketBox.expiresAt > now
    && effectiveHostedReadyUrl !== null
    && ticketMatchesReadyUrl(
      hostedTicketBox,
      effectiveHostedReadyUrl,
      peerRole ? peerView?.networkId : (hostedGateway?.networkId ?? undefined),
      hostedGateway?.routeId ?? null,
    )
    ? hostedTicketBox
    : null
  const activeHostedTicketLoginUrl = activeHostedTicketBox?.loginUrl ?? null
  useEffect(() => {
    hostedTicketSeqRef.current += 1
    setHostedTicketBusy(false)
    setHostedTicketBox(null)
    setHostedTicketFailed(false)
    hostedUrlCopy.reset()
    hostedTicketCopy.reset()
  }, [clientRole, peerRole, peerView?.networkId, hostedGateway?.networkId, hostedGateway?.routeId, effectiveHostedReadyUrl, hostedUrlCopy.reset, hostedTicketCopy.reset])

  useEffect(() => {
    hostedTicketCopy.reset()
  }, [activeHostedTicketLoginUrl, hostedTicketCopy.reset])

  useEffect(() => () => {
    hostedTicketSeqRef.current += 1
    reconnectSeqRef.current += 1
    unpairSeqRef.current += 1
  }, [])

  useEffect(() => {
    reconnectSeqRef.current += 1
    unpairSeqRef.current += 1
    setReconnectBusy(false)
    setReconnectFailed(false)
    setUnpairBusy(false)
    setUnpairFailed(false)
  }, [clientRole])

  useEffect(() => {
    reconnectSeqRef.current += 1
    setReconnectBusy(false)
    setReconnectFailed(false)
    if (form.deviceToken.configured) {
      unpairSeqRef.current += 1
      setUnpairBusy(false)
      setUnpairFailed(false)
    } else {
      setUnpairFailed(false)
    }
  }, [form.deviceToken.configured])

  const peerSummary = peerView !== undefined
    ? derivePeerOverviewSummary(peerView.peers, {
        maxServers: peerView.maxServers,
        mountedCount: peerView.mountedCount,
        limitReached: peerView.limitReached,
        maxPeers: peerView.maxPeers,
      })
    : undefined
  const peerVersionPrompt = shouldShowPeerVersionPrompt(peerView, isVersionDismissed)
  const peerQuotaWarning = peerView?.gatewayState === 'authorized'
    ? deriveRelayQuotaWarning(
        peerView.relayQuotaState,
        peerView.relayQuotaExhausted,
        [peerView.gatewayOrigin, peerView.versionSync?.gatewayConsoleUrl],
      )
    : null

  const runPeerNodeAction = async (route: string, nodeId: string, payload: Record<string, unknown>): Promise<void> => {
    setPeerBusyNode(nodeId)
    setPeerActionFailed(false)
    try {
      const res = await fetch(route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; gatewaySynced?: boolean }
      const ok = res.ok && body.ok === true
      setPeerActionFailed(!ok)
      if (ok && route === CLIENT_PEER_LEAVE_ROUTE) {
        setPeerLeaveNote(body.gatewaySynced === false ? t('wizard.peer.leaveOfflineNote') : undefined)
      }
    } catch {
      setPeerActionFailed(true)
    } finally {
      setPeerBusyNode(null)
    }
    loadPeerStatus()
  }

  const dismissSettingsPeerRevoked = async (): Promise<void> => {
    setPeerActionFailed(false)
    try {
      const res = await fetch(CLIENT_PEER_DISMISS_REVOKED_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean }
      if (!res.ok || body.ok !== true) setPeerActionFailed(true)
    } catch {
      setPeerActionFailed(true)
    }
    loadPeerStatus()
  }

  const runSettingsPeerJoin = async (): Promise<void> => {
    setPeerJoinFail(null)
    const usingSelectionStep = peerJoinMode === 'gateway' && peerSelectionToken !== '' && peerSelectedNetId !== ''
    const raw = peerJoinInput.trim()
    if (!usingSelectionStep && raw === '') {
      setPeerJoinFail(peerJoinMode === 'gateway' ? 'invalid-gateway' : 'invalid-invite')
      return
    }
    if (peerJoinMode === 'gateway' && !usingSelectionStep) {
      if (peerGatewayEmail.trim() === '') {
        setPeerJoinFail('email-required')
        return
      }
      if (peerGatewayPassword === '') {
        setPeerJoinFail('password-required')
        return
      }
    }
    setPeerJoinBusy(true)
    try {
      const payload = usingSelectionStep
        ? { selectionToken: peerSelectionToken, networkId: peerSelectedNetId }
        : peerJoinMode === 'gateway'
          ? { gatewayUrl: raw, email: peerGatewayEmail.trim(), password: peerGatewayPassword }
          : { inviteUri: raw }
      const res = await fetch(CLIENT_PEER_JOIN_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        error?: { code?: string }
        selectionToken?: string
        networks?: Array<{ id: string; name: string }>
      }
      if (res.ok && body.ok === true) {
        setPeerJoinInput('')
        setPeerGatewayPassword('')
        setPeerSelectionToken('')
        setPeerCandidateNetworks([])
        setPeerSelectedNetId('')
        setPeerLeaveNote(undefined)
        loadPeerStatus()
      } else if (body?.error?.code === 'select-network' && Array.isArray(body.networks) && body.networks.length > 0) {
        setPeerGatewayPassword('')
        setPeerJoinMode('gateway')
        setPeerSelectionToken(typeof body.selectionToken === 'string' ? body.selectionToken : '')
        setPeerCandidateNetworks(body.networks)
        setPeerSelectedNetId(body.networks[0]?.id ?? '')
      } else {
        const code = body?.error?.code ?? 'unexpected'
        if (code === 'selection-expired') {
          setPeerSelectionToken('')
          setPeerCandidateNetworks([])
          setPeerSelectedNetId('')
        }
        setPeerJoinFail(code === 'invalid-invite' && peerJoinMode === 'gateway' ? 'invalid-gateway' : code)
      }
    } catch {
      setPeerJoinFail('unexpected')
    } finally {
      setPeerJoinBusy(false)
    }
  }

  const [bridgeLoad, setBridgeLoad] = useState<{ state: 'loading' | 'error' | 'ready', rows: { plugin: string, version: string, hasServerScope: boolean, consent: boolean }[] }>({ state: 'loading', rows: [] })
  const loadBridge = useCallback(() => {
    setBridgeLoad((prev) => ({ state: 'loading', rows: prev.rows }))
    fetch(ADMIN_PLUGIN_BRIDGE_ROUTE)
      .then((res) => {
        if (!res.ok) return Promise.reject(new Error(String(res.status)))
        return res.json() as Promise<{ value?: { plugins?: unknown } }>
      })
      .then((body) => {
        const plugins = body?.value?.plugins
        if (!Array.isArray(plugins)) return
        setBridgeLoad({
          state: 'ready',
          rows: plugins.filter((row): row is { plugin: string, version: string, hasServerScope: boolean, consent: boolean } =>
            row !== null && typeof row === 'object' && typeof (row as { plugin?: unknown }).plugin === 'string'),
        })
      })
      .catch(() => { setBridgeLoad((prev) => ({ state: 'error', rows: prev.rows })) })
  }, [])
  useEffect(() => {
    if (!clientRole) loadBridge()
  }, [clientRole, loadBridge])
  const bridgeState = bridgeSectionState(bridgeLoad.state, bridgeLoad.rows)
  const scopeStatus = form.scopeStatus
  const roleKnown = config.rowRoleKnown()
  useEffect(() => {
    if (scopeStatus === 'loading' || roleKnown) return
    let cancelled = false
    fetch(CLIENT_CONFIG_ROUTE)
      .then((res) => (res.ok ? (res.json() as Promise<ClientConfigBody>) : undefined))
      .then((body) => {
        if (!cancelled) config.setProbedRole(body?.role === 'client' ? 'client' : body?.role === 'peer' ? 'peer' : 'host')
      })
      .catch(() => {
        if (!cancelled) config.setProbedRole('host')
      })
    return () => { cancelled = true }
  }, [scopeStatus, roleKnown, config])

  // Feed the effective values the fields display (and compare drafts against)
  // — but ONLY while the page actually polls the admin source (T55): a role
  // switch leaves the host page's kept status load (and its fed baseline) in
  // place forever, because a client page never refreshes admin/status again.
  // The form also refuses the baseline under a client poll, but the stale
  // values are dropped here as well, so the fields fall back to the row's
  // stored values the moment the row moves.
  useEffect(() => {
    if (statusPoll !== 'admin') {
      config.setBaseline(undefined)
      return
    }
    if (load.state !== 'ready') return
    config.setBaseline(load.body.config?.values)
  }, [load, config, statusPoll])

  const pairingShown = data?.pairing !== null && data?.pairing !== undefined
    || (freshPairing !== null && freshPairing.expiresAt > now)
  const hasPendingHosted = (hostedGateway?.pendingApprovals?.length ?? 0) > 0
  const hasActiveHostedTicket = activeHostedTicketBox !== null
  useVisibilityClock(setNow, 1000, {
    enabled: clientCountingDown || (statusPoll === 'admin' && (pairingShown || hasPendingHosted || hasActiveHostedTicket)),
  })

  const adminStatusIntervalMs = hostedGateway?.enabled === true
    ? 2500
    : peerRole
      ? 5000
      : null
  useVisibilityPolling(loadStatus, adminStatusIntervalMs, {
    enabled: statusPoll === 'admin',
    scope: peerRole ? 'peer' : 'host',
  })

  const loadTelemetryPreview = useCallback(async (): Promise<TelemetryPreviewBody | null> => {
    try {
      const res = await fetch(CLIENT_TELEMETRY_PREVIEW_ROUTE)
      if (res.status === 403) {
        setTelemetryViaBlocked(true)
        return null
      }
      if (!res.ok) return null
      const body = (await res.json()) as TelemetryPreviewBody
      if (body?.ok === true) {
        setTelemetryViaBlocked(false)
        setTelemetryPreview(body)
        return body
      }
      return null
    } catch {
      return null
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    fetch(CLIENT_TELEMETRY_PREVIEW_ROUTE)
      .then(async (res) => {
        if (cancelled) return
        if (res.status === 403) {
          setTelemetryViaBlocked(true)
          return
        }
        if (!res.ok) return
        const body = (await res.json()) as TelemetryPreviewBody
        if (!cancelled && body?.ok === true) {
          setTelemetryViaBlocked(false)
          setTelemetryPreview(body)
        }
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (!telemetryModalOpen) return
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setTelemetryModalOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey) }
  }, [telemetryModalOpen])

  const telemetryEnvDisabled = telemetryPreview?.envDisabled === true
  const telemetryLocked = telemetryEnvDisabled || form.telemetryEnabled.locked || telemetryViaBlocked || data?.viaGateway === true
  const telemetryChecked = telemetryEnvDisabled
    ? false
    : telemetryPreview?.effectiveEnabled ?? (form.telemetryEnabled.text !== 'false')

  const toggleTelemetry = async (checked: boolean): Promise<void> => {
    if (telemetryBusy || telemetryLocked) return
    setTelemetryBusy(true)
    setTelemetrySaveError(null)
    try {
      if (!checked) {
        let ackPreview: TelemetryPreviewBody | null = null
        let ackOk = false
        try {
          const res = await fetch(CLIENT_TELEMETRY_ACK_ROUTE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: false, persist: true }),
          })
          const body = (await res.json().catch(() => null)) as (TelemetryPreviewBody & { data?: TelemetryPreviewBody }) | null
          ackPreview = res.ok ? (body?.ok === true ? body : null) : (body?.data?.ok === true ? body.data : null)
          if (ackPreview !== null) setTelemetryPreview(ackPreview)
          ackOk = res.ok && body?.ok === true && body?.applied !== false
        } catch {
          ackOk = false
        }
        if (!ackOk) {
          if (ackPreview === null) await loadTelemetryPreview()
          setTelemetrySaveError('saveFailed')
          return
        }
        if (form.writable) {
          const rowWrote = await config.writeField('telemetryEnabled', false)
          if (!rowWrote) {
            const refreshed = await loadTelemetryPreview()
            const effective = (refreshed ?? ackPreview)?.effectiveEnabled
            setTelemetrySaveError(effective === false ? 'rowSyncFailed' : 'saveFailed')
            return
          }
        }
        return
      }

      if (form.writable) {
        const rowWrote = await config.writeField('telemetryEnabled', true)
        if (!rowWrote) {
          await loadTelemetryPreview()
          setTelemetrySaveError('saveFailed')
          return
        }
      }
      const res = await fetch(CLIENT_TELEMETRY_ACK_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true, persist: true, disclosed: true }),
      })
      const body = (await res.json().catch(() => null)) as (TelemetryPreviewBody & { data?: TelemetryPreviewBody }) | null
      const ackPreview = res.ok ? (body?.ok === true ? body : null) : (body?.data?.ok === true ? body.data : null)
      if (ackPreview !== null) setTelemetryPreview(ackPreview)
      if (!res.ok || body?.ok !== true || body?.applied === false) {
        if (ackPreview === null) await loadTelemetryPreview()
        setTelemetrySaveError('saveFailed')
        return
      }
    } catch {
      await loadTelemetryPreview()
      setTelemetrySaveError('saveFailed')
    } finally {
      setTelemetryBusy(false)
    }
  }

  const fieldEntries = data === undefined ? [] : Object.entries(data.fields)
  const lockedKey = fieldEntries
    .filter(([, fv]) => fv.locked)
    .map(([field]) => field)
    .join(',')
  const rowInvalidKey = fieldEntries
    .filter(([, fv]) => fv.savedRowInvalid)
    .map(([field]) => field)
    .join(',')
  useEffect(() => {
    const locked = lockedKey === '' ? [] : lockedKey.split(',')
    // A draft from before the service was disabled must not ride along with another edit.
    if (!showRemoteEnvironments) locked.push('allowRemoteEnvironments')
    config.setLockedFields(locked)
  }, [lockedKey, showRemoteEnvironments, config])
  useEffect(() => {
    config.setRowInvalidFields(rowInvalidKey === '' ? [] : rowInvalidKey.split(','))
  }, [rowInvalidKey, config])

  const refreshTimers = useRef<number[]>([])
  const debugRevokeTimers = useRef<Array<{ timer: number; url: string }>>([])
  useEffect(() => () => {
    for (const timer of refreshTimers.current) window.clearTimeout(timer)
    refreshTimers.current = []
    for (const entry of debugRevokeTimers.current) {
      window.clearTimeout(entry.timer)
      URL.revokeObjectURL(entry.url)
    }
    debugRevokeTimers.current = []
  }, [])

  const localOps = localOpsAllowed(data)
  const localBusy = pairBusy || deviceBusy

  const runPair = async (): Promise<void> => {
    setPairBusy(true)
    setPairFailed(false)
    try {
      const res = await fetch(ADMIN_PAIR_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: pairRole }),
      })
      const body = await res.json().catch(() => ({})) as { ok?: boolean, code?: unknown, expiresAt?: unknown, role?: unknown }
      if (res.ok && body.ok === true && typeof body.code === 'string' && body.code !== '' && typeof body.expiresAt === 'number') {
        setFreshPairing({
          code: body.code,
          expiresAt: body.expiresAt,
          role: body.role === 'desktop-client' ? 'desktop-client' : 'web',
        })
        setNow(Date.now())
        loadStatus()
      } else {
        setPairFailed(true)
      }
    } catch {
      setPairFailed(true)
    }
    setPairBusy(false)
  }

  const runDeviceAction = async (payload: Record<string, unknown>): Promise<void> => {
    setDeviceBusy(true)
    setDeviceFailed(false)
    const result = await postJson(ADMIN_ACTION_ROUTE, payload)
    if (result.ok) loadStatus()
    else setDeviceFailed(true)
    setDeviceBusy(false)
  }

  const commitRename = (device: SettingsDeviceView): void => {
    if (renaming === null || renaming.id !== device.id) return
    const name = renaming.draft.trim()
    setRenaming(null)
    if (name === '' || name === device.name) return
    void runDeviceAction({ action: 'rename', id: device.id, name })
  }

  const runPushTest = async (): Promise<void> => {
    setPushTest({ state: 'busy' })
    const result = await postJson(ADMIN_PUSH_TEST_ROUTE, {})
    setPushTest(result.ok ? { state: 'ok', sent: result.sent, failed: result.failed } : { state: 'fail' })
  }

  const runDebugExport = async (): Promise<void> => {
    setDebugBusy(true)
    try {
      const res = await fetch(CLIENT_DEBUG_REPORT_ROUTE)
      if (!res.ok) throw new StatusError(res.status)
      const report = await res.json() as Record<string, unknown>
      let remote = false
      try {
        const current = parseCurrentSessionStorage(window.localStorage.getItem(CURRENT_SESSION_STORAGE_KEY))
        remote = current.kind === 'open' && isRemoteSessionId(current.sessionId)
      } catch { /* storage unreadable: report not-remote */ }
      const merged = {
        ...report,
        browser: {
          remoteDrop: remoteDropDiagnostics(),
          currentSession: { remote },
        },
      }
      const blob = new Blob([`${JSON.stringify(merged, null, 2)}\n`], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = debugExportFileName(clientRole ? 'client' : peerRole ? 'peer' : 'host', new Date())
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      const entry = { timer: 0, url }
      entry.timer = window.setTimeout(() => {
        debugRevokeTimers.current = debugRevokeTimers.current.filter((item) => item !== entry)
        URL.revokeObjectURL(url)
      }, 0)
      debugRevokeTimers.current.push(entry)
      showDebugToast(t('settings.debug.done'), false)
    } catch {
      showDebugToast(t('settings.debug.fail'), true)
    }
    setDebugBusy(false)
  }

  const rowServerUrl = typeof config.rowValue('serverUrl') === 'string' ? config.rowValue('serverUrl') as string : ''
  useEffect(() => {
    if (pairUrlTouched || pairUrl !== '' || rowServerUrl === '') return
    setPairUrl(rowServerUrl)
  }, [pairUrlTouched, pairUrl, rowServerUrl])

  const codeNormalized = normalizePairingCode(pairCode)
  const claimVerdict = canSubmitClientPairing({
    pairUrl,
    pairCode: codeNormalized,
    servers: serverRows,
    maxServers,
    busy: claimBusy,
    deviceNameInvalid: form.serverName.invalid,
  })
  const claimAllowed = form.available && form.writable && claimVerdict.allowed

  const runClaim = async (): Promise<void> => {
    setClaimBusy(true)
    setClaimFail(null)
    // UX-1: captured BEFORE the pairing — whether the page ran as client, and
    // whether the backend's stream interceptor was already active per the
    // last client/status diagnostics.
    const wasEffectiveClient = clientRole
    const streamInterceptAlreadyActive = clientView?.intercept?.installed === true
    const claimName = claimDeviceNameOf(form.serverName.text, t('settings.client.deviceNameDefault'))
    try {
      const res = await fetch(CLIENT_CLAIM_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverUrl: pairUrl.trim(),
          code: codeNormalized,
          name: claimName,
        }),
      })
      const body = await res.json().catch(() => ({})) as ClaimRouteBody
      if (res.ok && body.ok === true) {
        // MS-5/MS-7: the backend landed the pairing straight into
        // zen-remote-state.json (the token never reaches the browser), so
        // there is nothing to write here — only the FIRST activation still
        // reloads, so the page's resident global streams reopen wrapped.
        if (shouldReloadAfterClientActivation({
          wasEffectiveClient,
          nowClientRole: true,
          savedOrPaired: true,
          streamInterceptAlreadyActive,
        })) {
          setClaimBusy(false)
          void awaitClientStatusReady().then(() => window.location.reload())
          return
        }
        setPairCode('')
        if (typeof body.serverUrl === 'string' && body.serverUrl !== '') setPairUrl(body.serverUrl)
        reconnectSeqRef.current += 1
        unpairSeqRef.current += 1
        setReconnectBusy(false)
        setUnpairBusy(false)
        setUnpairDone(false)
        setUnpairFailed(false)
        setReconnectFailed(false)
        loadClientStatus()
      } else {
        const fail: PairFail = { code: typeof body.code === 'string' && body.code !== '' ? body.code : 'unexpected' }
        if (typeof body.retryAfterMs === 'number') fail.retryAfterMs = body.retryAfterMs
        setClaimFail(fail)
      }
    } catch {
      setClaimFail({ code: 'unexpected' })
    }
    setClaimBusy(false)
  }

  const runUnpair = async (): Promise<void> => {
    const snap = config.getSnapshot()
    if (!form.available || !form.writable || form.saving || unpairBusy || !snap.available || !snap.writable || snap.saving) return
    const req: ConfirmDialogRequest = {
      title: t('settings.client.unpair'),
      body: t('settings.client.unpairConfirm'),
      confirmLabel: t('settings.client.unpair'),
      cancelLabel: t('confirmDialog.cancel'),
      tone: 'danger',
    }
    if (!(await confirmDialog(req))) return
    const latest = config.getSnapshot()
    if (!latest.available || !latest.writable || latest.saving) return
    const seq = ++unpairSeqRef.current
    setUnpairBusy(true)
    setUnpairFailed(false)
    try {
      const landed = await config.clearDeviceToken()
      if (seq !== unpairSeqRef.current) return
      if (landed) {
        reconnectSeqRef.current += 1
        setReconnectBusy(false)
        setReconnectFailed(false)
        setUnpairDone(true)
        loadClientStatus()
      } else if (deviceTokenConfiguredRef.current) {
        setUnpairFailed(true)
      }
    } catch {
      if (seq !== unpairSeqRef.current) return
      if (deviceTokenConfiguredRef.current) {
        setUnpairFailed(true)
      }
    } finally {
      if (seq === unpairSeqRef.current) {
        setUnpairBusy(false)
      }
    }
  }

  const postClientRoute = async (route: string, payload: string): Promise<boolean> => {
    try {
      const res = await fetch(route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      })
      return res.ok
    } catch {
      return false
    }
  }

  const runEntryReconnect = async (entryId: string): Promise<void> => {
    setEntryBusy(entryId)
    setEntryActionFailed(false)
    if (await postClientRoute(CLIENT_RECONNECT_ROUTE, JSON.stringify({ entryId }))) {
      loadClientStatus()
      refreshTimers.current.push(window.setTimeout(() => { loadClientStatus() }, 1500))
    } else {
      setEntryActionFailed(true)
    }
    setEntryBusy(null)
  }

  const runUnpairEntry = async (entryId: string): Promise<void> => {
    if (!(await confirmDialog({
      title: t('settings.client.serverRemove'),
      body: t('settings.client.unpairServerConfirm'),
      confirmLabel: t('settings.client.serverRemove'),
      cancelLabel: t('confirmDialog.cancel'),
      tone: 'danger',
    }))) return
    setEntryBusy(entryId)
    setEntryActionFailed(false)
    if (await postClientRoute(CLIENT_UNPAIR_ROUTE, JSON.stringify({ entryId }))) loadClientStatus()
    else setEntryActionFailed(true)
    setEntryBusy(null)
  }

  const runUnpairAllServers = async (): Promise<void> => {
    if (!(await confirmDialog({
      title: t('settings.client.unpairAllServers'),
      body: t('settings.client.unpairAllServersConfirm'),
      confirmLabel: t('settings.client.unpairAllServers'),
      cancelLabel: t('confirmDialog.cancel'),
      tone: 'danger',
    }))) return
    setEntryBusy('all')
    setEntryActionFailed(false)
    if (await postClientRoute(CLIENT_UNPAIR_ROUTE, JSON.stringify({ all: true }))) loadClientStatus()
    else setEntryActionFailed(true)
    setEntryBusy(null)
  }

  const repurposeServer = (server: ClientServerView): void => {
    setPairUrl(server.serverUrl)
    setPairUrlTouched(true)
    setPairCode('')
    setClaimFail(null)
    pairCodeRef.current?.focus()
  }

  const formDisabled = !form.available || !form.writable

  const reloadPending = form.restartPending

  const vapidStatus: VapidSubjectStatus = data?.vapidSubjectStatus ?? 'missing'
  const effectiveVapidSubject = data?.vapidSubject ?? ''
  const showVapidStatus = data !== undefined
  const vapidBadgeTone: 'live' | 'warn' | undefined =
    vapidStatus === 'configured' || vapidStatus === 'oauth-auto'
      ? 'live'
      : vapidStatus === 'missing'
        ? 'warn'
        : undefined
  const vapidBadgeKey:
    | 'settings.vapidStatusBadgeConfigured'
    | 'settings.vapidStatusBadgeOauthAuto'
    | 'settings.vapidStatusBadgeHostedFallback'
    | 'settings.vapidStatusBadgeMissing' =
    vapidStatus === 'configured'
      ? 'settings.vapidStatusBadgeConfigured'
      : vapidStatus === 'oauth-auto'
        ? 'settings.vapidStatusBadgeOauthAuto'
        : vapidStatus === 'hosted-fallback'
          ? 'settings.vapidStatusBadgeHostedFallback'
          : 'settings.vapidStatusBadgeMissing'
  const focusVapidSubject = (): void => {
    if (typeof document === 'undefined') return
    const el = document.getElementById('zr-settings-vapidSubject')
    if (el !== null && typeof (el as HTMLElement).focus === 'function') (el as HTMLElement).focus()
  }

  const shownPairing: SettingsPairingView | null = data?.pairing
    ?? (freshPairing !== null && freshPairing.expiresAt > now
      ? {
          code: freshPairing.code,
          role: freshPairing.role,
          remainingSeconds: Math.max(0, Math.ceil((freshPairing.expiresAt - now) / 1000)),
        }
      : null)

  const labels: SettingsFormLabels = {
    unavailable: t('settings.unavailable'),
    readOnly: t('settings.readOnly'),
    saveFailed: t('settings.saveFailed'),
    save: t('settings.save'),
    saving: t('settings.saving'),
  }

  const annotations = (field: string): ReactNode => {
    const fv: SettingsFieldView | undefined = data?.fields[field as keyof typeof data.fields]
    if (fv === undefined) return null
    return (
      <>
        {fv.fromFile && <p className="zr-settings-hint">{t('settings.sourceFileBadge')}</p>}
        {fv.locked && <p className="zr-settings-hint" data-invalid="true">{t('settings.sourceEnvBadge')}</p>}
        {fv.savedRowInvalid && (
          <p className="zr-settings-hint" data-invalid="true">
            {t('settings.savedInvalid', { source: sourceName(fv.source, t) })}
          </p>
        )}
      </>
    )
  }

  const clearPreviewNote = (state: SettingsFieldState): ReactNode =>
    state.cleared ? <p className="zr-settings-hint">{t('settings.resetPreview')}</p> : null

  const text = (state: SettingsFieldState, field: string, label: string, hint: string, invalidLabel: string, numeric = false, note?: string) => (
    <div className="zr-settings-field" key={field}>
      <SettingsValueField
        id={`zr-settings-${field}`}
        label={label}
        hint={hint}
        numeric={numeric}
        overriddenLabel={t('settings.overridden')}
        resetLabel={t('settings.reset')}
        invalidLabel={invalidLabel}
        disabled={formDisabled || state.locked}
        text={state.text}
        overridden={state.overridden}
        invalid={state.invalid}
        onEdit={(value) => { config.stage(field, value) }}
        onReset={() => { config.resetField(field) }}
      />
      {note !== undefined && <p className="zr-settings-hint">{note}</p>}
      {clearPreviewNote(state)}
      {annotations(field)}
    </div>
  )

  const select = (state: SettingsFieldState, field: string, label: string, hint: string, options: readonly string[], optionLabel: (option: string) => string) => (
    <div className="zr-settings-field" key={field}>
      <div className="zr-settings-head">
        <label htmlFor={`zr-settings-${field}`}>{label}</label>
        {state.overridden && <span className="zr-settings-badge">{t('settings.overridden')}</span>}
        {state.overridden && (
          <button type="button" className="zr-settings-reset" disabled={formDisabled || state.locked} onClick={() => { config.resetField(field) }}>{t('settings.reset')}</button>
        )}
      </div>
      <select
        id={`zr-settings-${field}`}
        className="zr-settings-input"
        disabled={formDisabled || state.locked}
        value={state.text}
        onChange={(e) => { config.stage(field, e.currentTarget.value) }}
      >
        {options.map((option) => <option key={option} value={option}>{optionLabel(option)}</option>)}
      </select>
      {hint !== '' && <p className="zr-settings-hint">{hint}</p>}
      {clearPreviewNote(state)}
      {annotations(field)}
    </div>
  )

  const textarea = (
    state: SettingsFieldState,
    field: string,
    label: string,
    hint: string,
    placeholder: string,
    invalidText: string,
    parentDisabled = false,
  ) => {
    const controlDisabled = formDisabled || state.locked || parentDisabled
    return (
      <div className="zr-settings-field" key={field} data-disabled={parentDisabled ? 'true' : undefined}>
        <FormField
          id={`zr-settings-${field}`}
          className="zr-settings-field-body"
          headClassName="zr-settings-head"
          label={label}
          headExtra={state.overridden ? (
            <>
              <span className="zr-settings-badge">{t('settings.overridden')}</span>
              <button type="button" className="zr-settings-reset" disabled={controlDisabled} onClick={() => { config.resetField(field) }}>{t('settings.reset')}</button>
            </>
          ) : undefined}
          hint={hint}
          hintClassName="zr-settings-hint"
          error={state.invalid ? invalidText : undefined}
          errorClassName="zr-settings-hint"
          invalid={state.invalid}
        >
          {(fieldProps) => (
            <textarea
              {...fieldProps}
              className="zr-settings-input zr-settings-textarea"
              rows={3}
              placeholder={placeholder}
              disabled={controlDisabled}
              value={state.text}
              onChange={(e) => { config.stage(field, e.currentTarget.value) }}
            />
          )}
        </FormField>
        {clearPreviewNote(state)}
        {annotations(field)}
      </div>
    )
  }

  const bool = (
    state: SettingsFieldState,
    field: string,
    label: string,
    hint: string,
    parentDisabled = false,
    badge?: string,
  ) => {
    const controlDisabled = formDisabled || state.locked || parentDisabled
    return (
      <div className="zr-settings-field" key={field} data-disabled={parentDisabled ? 'true' : undefined}>
        <div className="zr-settings-head">
          <span className="zr-settings-head-title">{label}</span>
          {badge && <span className="zr-settings-badge">{badge}</span>}
          {state.overridden && <span className="zr-settings-badge">{t('settings.overridden')}</span>}
          {state.overridden && (
            <button type="button" className="zr-settings-reset" disabled={controlDisabled} onClick={() => { config.resetField(field) }}>{t('settings.reset')}</button>
          )}
          <Switch
            disabled={controlDisabled}
            checked={!parentDisabled && state.text === 'true'}
            label={label}
            onChange={(checked) => { config.stage(field, checked ? 'true' : 'false') }}
          />
        </div>
        <p className="zr-settings-hint">{hint}</p>
        {clearPreviewNote(state)}
        {annotations(field)}
      </div>
    )
  }
  const pushOff = form.pushEnabled.text !== 'true'

  const deviceRow = (device: SettingsDeviceView) => (
    <div className="zr-settings-device" key={device.id}>
      <div className="zr-settings-device-head">
        <span className="zr-settings-device-name">{device.name}</span>
        <span className="zr-settings-badge">{device.role === 'web' ? t('settings.deviceRoleWeb') : t('settings.deviceRoleDesktop')}</span>
        <span className="zr-settings-badge">
          {!device.hasPush ? t('settings.devicePushOff') : device.pushEnabled ? t('settings.devicePushOn') : t('settings.devicePushPaused')}
        </span>
        <span className="zr-settings-hint">{t('settings.deviceLastSeen', { time: new Date(device.lastSeen).toLocaleString() })}</span>
      </div>
      <div className="zr-settings-device-actions">
        <select
          className="zr-settings-input"
          aria-label={t('settings.deviceRoleSelect', { name: device.name })}
          disabled={!localOps || localBusy}
          value={device.role}
          onChange={(e) => { void runDeviceAction({ action: 'set-role', id: device.id, role: e.currentTarget.value }) }}
        >
          <option value="web">{t('settings.deviceRoleWeb')}</option>
          <option value="desktop-client">{t('settings.deviceRoleDesktop')}</option>
        </select>
        <select
          className="zr-settings-input"
          aria-label={t('settings.deviceKindSelect', { name: device.name })}
          disabled={!localOps || localBusy}
          value={device.kind}
          onChange={(e) => { void runDeviceAction({ action: 'set-kind', id: device.id, kind: e.currentTarget.value }) }}
        >
          {DEVICE_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {kind === 'auto' ? t('settings.kindAuto') : kind === 'phone' ? t('settings.kindPhone') : t('settings.kindDesktop')}
            </option>
          ))}
        </select>
        {device.role === 'web' && (
          <Button
            variant="ghost"
            size="sm"
            aria-label={t('settings.devicePushToggle', { name: device.name })}
            disabled={!localOps || localBusy}
            onClick={() => { void runDeviceAction({ action: 'set-push', id: device.id, enabled: !device.pushEnabled }) }}
          >
            {device.pushEnabled ? t('settings.devicePushPause') : t('settings.devicePushResume')}
          </Button>
        )}
        <Button variant="ghost" size="sm" disabled={!localOps || localBusy} onClick={() => { setRenaming({ id: device.id, draft: device.name }) }}>
          {t('settings.deviceRename')}
        </Button>
        <Button variant="ghost" size="sm" disabled={!localOps || localBusy} onClick={() => {
          void confirmDialog({
            title: t('settings.deviceRevoke'),
            body: t('settings.revokeConfirm'),
            confirmLabel: t('settings.deviceRevoke'),
            cancelLabel: t('confirmDialog.cancel'),
            tone: 'danger',
          }).then((confirmed) => {
            if (confirmed) void runDeviceAction({ action: 'revoke', id: device.id })
          })
        }}>{t('settings.deviceRevoke')}</Button>
      </div>
      {renaming?.id === device.id && (
        <div className="zr-settings-row">
          {/* Electron lacks the blocking JS dialog methods: the rename edits in place. */}
          <input
            className="zr-settings-input"
            aria-label={t('settings.renamePrompt')}
            maxLength={DEVICE_NAME_MAX}
            value={renaming.draft}
            autoFocus
            onChange={(e) => { setRenaming({ id: device.id, draft: e.currentTarget.value }) }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitRename(device)
              if (e.key === 'Escape') setRenaming(null)
            }}
          />
          <Button variant="outline" size="sm" disabled={localBusy} onClick={() => { commitRename(device) }}>{t('settings.renameSave')}</Button>
          <Button variant="ghost" size="sm" disabled={localBusy} onClick={() => { setRenaming(null) }}>{t('settings.renameCancel')}</Button>
        </div>
      )}
    </div>
  )

  const saveReloadsRow = (): boolean => config.getSnapshot().restartPending
  const saveLanded = (reloadsRow: boolean): void => {
    if (config.savedRoleIsClient()) setLoad({ state: 'loading' })
    else setClientLoad({ state: 'loading' })
    const refresh = config.savedRoleIsClient() ? loadClientStatus : loadStatus
    refresh()
    if (!config.savedRoleIsClient()) loadBridge()
    const pulls: readonly number[] = reloadsRow ? [1500, 3000, 6000] : [1500]
    for (const delay of pulls) {
      refreshTimers.current.push(window.setTimeout(() => {
        if (config.savedRoleIsClient()) loadClientStatus()
        else loadStatus()
      }, delay))
    }
  }

  return (
    <div data-zen-remote="settings">
      {!clientRole && load.state === 'error' && (
        <p className="zr-settings-hint" data-invalid="true">
          {load.status === undefined
            ? t('settings.statusUnknown')
            : t('settings.statusUnavailable', { code: load.status })}
        </p>
      )}
      {!clientRole && load.state === 'stale' && (
        <p className="zr-settings-hint" data-invalid="true">{t('settings.refreshFailed')}</p>
      )}
      {clientRole && clientLoad.state === 'error' && (
        <p className="zr-settings-hint" data-invalid="true">{t('settings.statusUnknown')}</p>
      )}
      {clientRole && clientLoad.state === 'stale' && (
        <p className="zr-settings-hint" data-invalid="true">{t('settings.refreshFailed')}</p>
      )}
      {data?.viaGateway === true && <p className="zr-settings-notice">{t('settings.remoteNotice')}</p>}
      {localCompatWarnings.length > 0 && (
        <div
          className="zr-settings-compat"
          data-zen-remote="settings-compat"
          data-severity={localCompatSeverity}
          role="status"
        >
          <div className="zr-settings-compat-head">
            <span className="zr-settings-compat-dot" aria-hidden="true" />
            <span className="zr-settings-compat-title">
              {t(localCompatSeverity === 'hard' ? 'settings.compat.hardTitle' : 'settings.compat.softTitle')}
            </span>
          </div>
          {localCompatWarnings.map((item) => {
            const copy = formatCompatWarningCopy(item, t)
            return (
              <div key={item.id} className="zr-settings-compat-item">
                <p className="zr-settings-compat-item-title">{copy.title}</p>
                <p className="zr-settings-compat-item-detail">{copy.detail}</p>
              </div>
            )
          })}
        </div>
      )}

      <div className="zr-settings-card">
        <SettingsForm
          labels={labels}
          state={form}
          onSave={() => {
            const reloadsRow = saveReloadsRow()
            const wasEffectiveClient = clientRole || peerRole
            const streamInterceptAlreadyActive = clientView?.intercept?.installed === true
            void config.save().then((landed) => {
              if (!landed) return
              notifyClientConfigChanged()
              if (shouldReloadAfterClientActivation({
                wasEffectiveClient,
                nowClientRole: config.savedRoleIsClient() || config.savedRoleIsPeer(),
                savedOrPaired: true,
                streamInterceptAlreadyActive,
              })) {
                void awaitClientStatusReady().then(() => window.location.reload())
                return
              }
              saveLanded(reloadsRow)
            })
          }}
          onDiscard={() => { config.discard() }}
        >
          <h3 className="zr-settings-card-title">{t('settings.roleTitle')}</h3>
          {select(form.role, 'role', t('settings.role'), t('settings.roleHint'), ['host', 'client', 'peer'], (option) => (
            option === 'host' ? t('settings.roleHost') : option === 'peer' ? t('settings.rolePeer') : t('settings.roleClient')
          ))}
          {text(
            form.serverName,
            'serverName',
            t('settings.fieldServerName'),
            t(clientRole ? 'settings.fieldServerNameHintClient' : 'settings.fieldServerNameHint'),
            t('settings.invalidName'),
          )}
          {(clientRole || peerRole) && bool(
            form.hideInactiveRemoteWorkspaces,
            'hideInactiveRemoteWorkspaces',
            t('settings.fieldHideInactiveRemoteWorkspaces'),
            t('settings.fieldHideInactiveRemoteWorkspacesHint'),
          )}
          {reloadPending && <p className="zr-settings-status-line">{t('settings.reloadNote')}</p>}

          {!clientRole && (
            <>
              {!peerRole && (
                <>
                  <h3 className="zr-settings-card-title">{t('settings.gatewayTitle')}</h3>
                  {text(form.host, 'host', t('settings.fieldHost'), t('settings.fieldHostHint'), '', false, t('settings.fieldHostNote'))}
                  {text(form.port, 'port', t('settings.fieldPort'), t('settings.fieldPortHint'), t('settings.invalidPort'), true)}
                  {text(form.trustedProxies, 'trustedProxies', t('settings.fieldTrustedProxies'), t('settings.fieldTrustedProxiesHint'), '')}
                  {text(form.rateLimit, 'rateLimit', t('settings.fieldRateLimit'), t('settings.fieldRateLimitHint'), t('settings.invalidPositiveInt'), true)}
                </>
              )}

              <div className="zr-settings-push-card" data-zen-remote="settings-push">
                <div className="zr-settings-push-head">
                  <div className="zr-settings-push-heading">
                    <h3 className="zr-settings-card-title">{t('settings.pushTitle')}</h3>
                    <p className="zr-settings-push-subtitle">{t('settings.pushSubtitle')}</p>
                  </div>
                  {showVapidStatus && (
                    <span
                      className="zr-settings-badge zr-settings-push-badge"
                      data-live={vapidBadgeTone === 'live' ? 'true' : undefined}
                      data-warn={vapidBadgeTone === 'warn' ? 'true' : undefined}
                    >
                      {t(vapidBadgeKey)}
                    </span>
                  )}
                </div>
                {showVapidStatus && vapidStatus === 'oauth-auto' && (
                  <div className="zr-settings-push-status" data-tone="positive" role="status" data-zen-remote="settings-vapid-oauth-auto">
                    <span className="zr-settings-push-status-title">{t('settings.vapidStatusOauthAuto')}</span>
                    {effectiveVapidSubject !== '' && (
                      <span className="zr-settings-push-status-detail">
                        {t('settings.vapidStatusOauthAutoDetail', { subject: effectiveVapidSubject })}
                      </span>
                    )}
                  </div>
                )}
                {showVapidStatus && vapidStatus === 'hosted-fallback' && (
                  <div className="zr-settings-push-status" data-tone="neutral" role="status" data-zen-remote="settings-vapid-hosted-fallback">
                    <span className="zr-settings-push-status-title">{t('settings.vapidStatusHostedFallback')}</span>
                    {effectiveVapidSubject !== '' && (
                      <span className="zr-settings-push-status-detail">
                        {t('settings.vapidStatusHostedFallbackDetail', { subject: effectiveVapidSubject })}
                      </span>
                    )}
                  </div>
                )}
                {showVapidStatus && vapidStatus === 'missing' && (
                  <div className="zr-settings-push-status" data-tone="warn" role="alert" data-zen-remote="settings-vapid-missing">
                    <span className="zr-settings-push-status-title">{t('settings.vapidStatusMissingTitle')}</span>
                    <span className="zr-settings-push-status-detail">{t('settings.vapidStatusMissing')}</span>
                    <button type="button" className="zr-settings-push-status-action" onClick={focusVapidSubject}>
                      {t('settings.vapidStatusMissingAction')}
                    </button>
                  </div>
                )}
                {text(form.vapidSubject, 'vapidSubject', t('settings.fieldVapidSubject'), t('settings.fieldVapidSubjectHint'), '')}
                {bool(form.pushEnabled, 'pushEnabled', t('settings.fieldPushEnabled'), t('settings.fieldPushEnabledHint'))}
                {bool(form.pushSessionName, 'pushSessionName', t('settings.fieldPushSessionName'), t('settings.fieldPushSessionNameHint'), pushOff)}
                {bool(form.pushSummary, 'pushSummary', t('settings.fieldPushSummary'), t('settings.fieldPushSummaryHint'), pushOff)}
                {bool(form.pushTurnEnd, 'pushTurnEnd', t('settings.fieldPushTurnEnd'), t('settings.fieldPushTurnEndHint'), pushOff)}
                {bool(form.pushTool, 'pushTool', t('settings.fieldPushTool'), t('settings.fieldPushToolHint'), pushOff)}
                {text(form.pushDebounceMs, 'pushDebounceMs', t('settings.fieldPushDebounceMs'), t('settings.fieldPushDebounceMsHint'), t('settings.invalidNonNegativeInt'), true)}
                {select(form.lang, 'lang', t('settings.fieldLang'), t('settings.fieldLangHint'), ['auto', 'zh', 'en'], (option) => (
                  option === 'auto' ? t('settings.langAuto') : option === 'zh' ? t('settings.langZh') : t('settings.langEn')
                ))}
                {select(form.logLevel, 'logLevel', t('settings.fieldLogLevel'), t('settings.fieldLogLevelHint'), ['info', 'debug', 'warn'], (option) => (
                  option === 'debug' ? t('settings.logLevelDebug') : option === 'warn' ? t('settings.logLevelWarn') : t('settings.logLevelInfo')
                ))}
                <div className="zr-settings-field zr-settings-push-test">
                  <div className="zr-settings-head">
                    <span className="zr-settings-head-title">{t('settings.pushTestLabel')}</span>
                    <Button variant="outline" size="sm" disabled={!localOps || pushTest.state === 'busy'} onClick={() => { void runPushTest() }}>
                      {pushTest.state === 'busy' ? t('settings.pushTestRunning') : t('settings.pushTestRun')}
                    </Button>
                  </div>
                  {pushTest.state === 'ok' && <p className="zr-settings-hint">{t('settings.pushTestOk', { sent: pushTest.sent, failed: pushTest.failed })}</p>}
                  {pushTest.state === 'fail' && <p className="zr-settings-hint" data-invalid="true">{t('settings.pushTestFail')}</p>}
                </div>
              </div>

              <h3 className="zr-settings-card-title">{t('settings.shareTitle')}</h3>
              {text(form.idleHours, 'idleHours', t('settings.fieldIdleHours'), t('settings.fieldIdleHoursHint'), t('settings.invalidHours'), true)}
              {bool(form.autoShareNewSessions, 'autoShareNewSessions', t('settings.fieldAutoShare'), t('settings.fieldAutoShareHint'))}
              {showRemoteEnvironments && bool(form.allowRemoteEnvironments, 'allowRemoteEnvironments',
                t('settings.fieldAllowRemoteEnvironments'),
                t('settings.fieldAllowRemoteEnvironmentsHint'),
                false,
                t('settings.remoteEnvsMinVersionBadge'),
              )}
              {bool(form.allowRemoteWorkspaceManage, 'allowRemoteWorkspaceManage',
                t('settings.fieldAllowRemoteWorkspaceManage'),
                t('settings.fieldAllowRemoteWorkspaceManageHint'),
              )}
              {textarea(form.remoteWorkspaceRoots, 'remoteWorkspaceRoots',
                t('settings.fieldRemoteWorkspaceRoots'),
                t('settings.fieldRemoteWorkspaceRootsHint'),
                t('settings.remoteWorkspaceRootsPlaceholder'),
                t('settings.invalidWorkspaceRoots'),
                form.allowRemoteWorkspaceManage.text !== 'true',
              )}

              <h3 className="zr-settings-card-title">{t('settings.bridge.title')}</h3>
              {bridgeState === 'loading' && <p className="zr-settings-hint">{t('settings.bridge.loading')}</p>}
              {bridgeState === 'error' && <p className="zr-settings-hint" data-invalid="true">{t('settings.bridge.loadFailed')}</p>}
              {bridgeState === 'empty' && <p className="zr-settings-hint">{t('settings.bridge.empty')}</p>}
              {bridgeLoad.rows.map((row) => {
                let current: Record<string, boolean> = {}
                try {
                  const parsed: unknown = JSON.parse(form.pluginBridgeConsent.text)
                  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    current = parsed as Record<string, boolean>
                  }
                } catch {}
                return (
                  <div className="zr-settings-field" key={row.plugin}>
                    <div className="zr-settings-head">
                      <span className="zr-settings-head-title">{row.plugin}</span>
                      <span className="zr-settings-badge">{row.version}</span>
                    </div>
                    {row.hasServerScope ? (
                      <>
                        <div className="zr-settings-head">
                          <label>{t('settings.bridge.consentToggle')}</label>
                          <Switch
                            checked={Object.hasOwn(current, row.plugin) ? current[row.plugin] === true : row.consent}
                            onChange={(checked) => {
                              config.stage('pluginBridgeConsent', JSON.stringify(togglePluginConsent(current, row.plugin, checked)))
                            }}
                            label={t('settings.bridge.consentToggle')}
                          />
                        </div>
                        <p className="zr-settings-hint">{t('settings.bridge.consentHint')}</p>
                      </>
                    ) : (
                      <p className="zr-settings-hint">{t('settings.bridge.sessionOnly')}</p>
                    )}
                  </div>
                )
              })}
            </>
          )}
        </SettingsForm>
      </div>

      {peerRole && (
        <div className="zr-settings-card">
          <h3 className="zr-settings-card-title">{t('settings.peer.title')}</h3>
          <p className="zr-settings-hint" style={{ paddingTop: 4 }}>{t('settings.peer.subtitle')}</p>
          {peerView?.revokedNotice !== undefined && (
            <div className="zr-settings-row" role="alert" style={{ justifyContent: 'space-between', alignItems: 'center', paddingTop: 8, paddingBottom: 4 }}>
              <span className="zr-settings-hint" data-invalid="true">
                {t('wizard.peer.revokedBanner', { name: peerView.revokedNotice.deviceName })}
              </span>
              <Button variant="ghost" size="sm" onClick={() => { void dismissSettingsPeerRevoked() }}>
                {t('wizard.peer.dismissRevoked')}
              </Button>
            </div>
          )}
          {peerLeaveNote !== undefined && (
            <p className="zr-settings-hint" style={{ paddingTop: 4 }}>{peerLeaveNote}</p>
          )}
          {peerView?.gatewayState === 'identity-error' ? (
            <div className="zr-settings-field">
              <div className="zr-settings-head">
                <span className="zr-settings-head-title">{t('wizard.overview.peerNodeLabel')}</span>
                <span className="zr-settings-badge" data-invalid="true">
                  {peerStateCopyOf('identity-error', t)}
                </span>
              </div>
              <p className="zr-settings-hint">{t('wizard.peer.identityError')}</p>
            </div>
          ) : !peerView?.configured ? (
            <p className="zr-settings-hint" style={{ padding: '8px 0 12px' }}>{t('settings.peer.notConfigured')}</p>
          ) : (
            <>
              <div className="zr-settings-field">
                <div className="zr-settings-head">
                  <span className="zr-settings-head-title">{t('wizard.overview.peerNetworkLabel')}</span>
                  <span
                    className="zr-settings-badge"
                    data-live={peerView.gatewayState === 'authorized' ? 'true' : undefined}
                    data-invalid={peerView.gatewayState === 'mismatch' || peerView.gatewayState === 'revoked' || peerView.gatewayState === 'paused' || peerView.gatewayState === 'incompatible' ? 'true' : undefined}
                  >
                    {peerStateCopyOf(peerView.gatewayState, t, peerView.deniedReason, peerView.pauseReason)}
                  </span>
                </div>
                <p className="zr-settings-hint">
                  {t('wizard.overview.peerNodeLabel')} · {peerView.nodeId !== '' ? peerView.nodeId : '—'}
                  {peerView.networkId !== undefined ? ` · ${peerView.networkId}` : ''}
                </p>
                {peerView.gatewayState === 'paused' && peerView.pauseReason === 'quota' && (
                  <div className="zr-settings-version-pill" data-zen-remote="quota-paused-pill">
                    <span>{t('wizard.peer.pausedQuotaHint')}</span>
                    <div className="zr-settings-version-actions">
                      {(peerView.versionSync?.gatewayConsoleUrl || safeGatewayHref(peerView.gatewayOrigin)) && (
                        <a
                          className="zr-settings-version-link"
                          href={peerView.versionSync?.gatewayConsoleUrl || safeGatewayHref(peerView.gatewayOrigin) || undefined}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {t('wizard.peer.pausedQuotaConsole')}
                        </a>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={peerBusyNode !== null}
                        onClick={() => { void runPeerNodeAction(CLIENT_PEER_REPROBE_ROUTE, 'all', {}) }}
                      >
                        {t('wizard.peer.pausedQuotaRetry')}
                      </Button>
                    </div>
                  </div>
                )}
                {peerView.clockSkew === true && (
                  <p className="zr-settings-hint" data-invalid="true" style={{ paddingTop: 4 }}>
                    {t('wizard.peer.clockSkewBanner')}
                  </p>
                )}
                {peerQuotaWarning !== null && (() => {
                  const quotaCopy = relayQuotaCopyParts(peerQuotaWarning)
                  return (
                  <div
                    className="zr-settings-version-pill zr-settings-quota-pill"
                    data-zen-remote="relay-quota-pill"
                    data-tone={peerQuotaWarning.tone}
                    data-pool={peerQuotaWarning.activePool}
                    role="status"
                  >
                    <div className="zr-settings-quota-main">
                      <span className="zr-settings-quota-title">
                        {t(quotaCopy.titleKey, quotaCopy.titleParams)}
                      </span>
                      {peerQuotaWarning.pct !== null
                        && peerQuotaWarning.usedBytes !== null
                        && peerQuotaWarning.baseQuotaBytes !== null
                        && peerQuotaWarning.packRemainingBytes !== null && (
                        <>
                          <div
                            className="zr-settings-quota-bar"
                            role="progressbar"
                            aria-label={t(quotaCopy.titleKey, quotaCopy.titleParams)}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={Math.min(100, Math.max(0, peerQuotaWarning.pct))}
                          >
                            <div
                              className="zr-settings-quota-barFill"
                              style={{ width: `${Math.min(100, Math.max(0, peerQuotaWarning.pct))}%` }}
                            />
                          </div>
                          {peerQuotaWarning.activePool === 'pack' ? (
                            <span className="zr-settings-quota-meta">
                              {t(quotaCopy.detailKey, quotaCopy.detailParams)}
                            </span>
                          ) : (
                            <>
                              <span className="zr-settings-quota-meta">
                                {t('quota.meta.usedBase', {
                                  used: formatQuotaBytes(peerQuotaWarning.usedBytes),
                                  base: formatQuotaBytes(peerQuotaWarning.baseQuotaBytes),
                                })}
                              </span>
                              {peerQuotaWarning.packRemainingBytes > 0 && (
                                <span className="zr-settings-quota-meta">
                                  {t('quota.meta.packRemaining', {
                                    pack: formatQuotaBytes(peerQuotaWarning.packRemainingBytes),
                                  })}
                                </span>
                              )}
                            </>
                          )}
                        </>
                      )}
                      {peerQuotaWarning.activePool === 'exhausted' && (
                        <span className="zr-settings-quota-meta">
                          {t(quotaCopy.detailKey, quotaCopy.detailParams)}
                        </span>
                      )}
                    </div>
                    {peerQuotaWarning.actionHref !== null && (
                      <div className="zr-settings-version-actions">
                        <a
                          className="zr-settings-version-link"
                          href={peerQuotaWarning.actionHref}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {t(peerQuotaWarning.actionKind === 'topup' ? 'quota.action.topup' : 'quota.action.upgrade')}
                        </a>
                      </div>
                    )}
                  </div>
                  )
                })()}
                {peerView.gatewayState === 'incompatible' && (
                  <p className="zr-settings-hint" data-invalid="true" style={{ paddingTop: 4 }}>
                    {t('wizard.peer.incompatibleHint')}
                  </p>
                )}
                {peerVersionPrompt.showGateway && peerVersionPrompt.gatewayDismissKey !== null && (
                  <div className="zr-settings-version-pill" data-zen-remote="version-pill">
                    <span>
                      {peerVersionPrompt.inferredLegacyGateway
                        ? t('wizard.peer.versionGatewayLegacyBanner', {
                            current: peerVersionPrompt.gatewayVersion ?? '0.1.0',
                            recommended: peerVersionPrompt.gatewayTarget,
                          })
                        : t('wizard.peer.versionGatewayBanner', {
                            current: peerVersionPrompt.gatewayVersion ?? '—',
                            recommended: peerVersionPrompt.gatewayTarget,
                          })}
                    </span>
                    <div className="zr-settings-version-actions">
                      {peerVersionPrompt.consoleUrl !== null && (
                        <a
                          className="zr-settings-version-link"
                          href={peerVersionPrompt.consoleUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {t('wizard.peer.versionOpenConsole')}
                        </a>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => dismissVersionKey(peerVersionPrompt.gatewayDismissKey)}
                      >
                        {t('wizard.peer.versionDismiss')}
                      </Button>
                    </div>
                  </div>
                )}
                {peerVersionPrompt.showPlugin && peerVersionPrompt.pluginTarget !== null && peerVersionPrompt.pluginDismissKey !== null && (
                  <div className="zr-settings-version-pill" data-zen-remote="version-pill">
                    <span>{t('wizard.peer.versionPluginBanner', { latest: peerVersionPrompt.pluginTarget })}</span>
                    <div className="zr-settings-version-actions">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => dismissVersionKey(peerVersionPrompt.pluginDismissKey)}
                      >
                        {t('wizard.peer.versionDismiss')}
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              <div className="zr-settings-field">
                <div className="zr-settings-head">
                  <span className="zr-settings-head-title">{t('wizard.overview.peerDevicesLabel')}</span>
                  {peerSummary !== undefined ? (
                    <span
                      className="zr-settings-badge"
                      data-invalid={peerSummary.limitReached === true ? 'true' : undefined}
                      data-live={peerSummary.limitReached === false ? 'true' : undefined}
                    >
                      {peerSummary.mountedCount !== undefined && peerSummary.maxServers !== undefined
                        ? t('wizard.overview.peerMountCount', { count: String(peerSummary.mountedCount), max: String(peerSummary.maxServers) })
                        : '—'}
                    </span>
                  ) : null}
                </div>
                {peerSummary?.limitReached === true ? (
                  <>
                    <p className="zr-settings-hint" data-invalid="true" style={{ paddingTop: 4 }}>
                      {t('wizard.overview.peerMountFull', { max: String(peerSummary.maxServers ?? '') })}
                    </p>
                    {peerSummary.maxPeers !== undefined ? (
                      <p className="zr-settings-hint" style={{ paddingTop: 4 }}>
                        {t('wizard.overview.peerNetworkCapNote', { max: String(peerSummary.maxPeers) })}
                      </p>
                    ) : null}
                  </>
                ) : null}
                {peerView.peers.length === 0 ? (
                  <p className="zr-settings-hint" style={{ padding: '8px 0 12px' }}>{t('wizard.peer.devicesModalEmpty')}</p>
                ) : (
                  peerView.peers.map((device) => (
                    <PeerDeviceRow
                      key={device.nodeId}
                      device={device}
                      cap={peerView?.directCapMs !== undefined ? String(peerView.directCapMs) : '—'}
                      busy={peerBusyNode !== null}
                      onToggle={(mounted) => { void runPeerNodeAction(CLIENT_PEER_TOGGLE_MOUNT_ROUTE, device.nodeId, { nodeId: device.nodeId, mounted }) }}
                      onTrust={() => { void runPeerNodeAction(CLIENT_PEER_TRUST_ROUTE, device.nodeId, { nodeId: device.nodeId }) }}
                      t={t}
                    />
                  ))
                )}
                {peerActionFailed && <p className="zr-settings-hint" data-invalid="true">{t('wizard.peer.actionFailed')}</p>}
                <div className="zr-settings-row" style={{ paddingBottom: 12 }}>
                  <Button variant="ghost" size="sm" disabled={peerBusyNode !== null} onClick={() => { void runPeerNodeAction(CLIENT_PEER_REPROBE_ROUTE, 'all', {}) }}>
                    {t('wizard.devicesModal.retest')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={peerBusyNode !== null}
                    onClick={() => {
                      const targetNetworkId = peerViewRef.current?.networkId?.trim() || undefined
                      void confirmDialog({
                        title: t('wizard.peer.leave'),
                        body: t('wizard.peer.leaveConfirm'),
                        confirmLabel: t('wizard.peer.leave'),
                        cancelLabel: t('confirmDialog.cancel'),
                        tone: 'danger',
                      }).then((confirmed) => {
                        if (!confirmed) return
                        const currentNetworkId = peerViewRef.current?.networkId?.trim() || undefined
                        if (peerViewRef.current?.configured !== true || currentNetworkId !== targetNetworkId) {
                          setPeerActionFailed(true)
                          void loadPeerStatus()
                          return
                        }
                        const payload = targetNetworkId !== undefined ? { expectedNetworkId: targetNetworkId } : {}
                        void runPeerNodeAction(CLIENT_PEER_LEAVE_ROUTE, 'leave', payload)
                      })
                    }}
                  >
                    {t('wizard.peer.leave')}
                  </Button>
                </div>
              </div>

            </>
          )}

          <div className="zr-settings-field" style={{ paddingTop: 4 }}>
            <div className="zr-settings-role-cards" style={{ paddingBottom: 8 }}>
              <label className="zr-settings-role-card" data-active={peerJoinMode === 'invite' ? 'true' : undefined}>
                <span className="zr-settings-role-card-title">
                  <input
                    type="radio"
                    name="zr-settings-peer-join-mode"
                    checked={peerJoinMode === 'invite'}
                    onChange={() => {
                      setPeerJoinMode('invite')
                      setPeerJoinFail(null)
                    }}
                  />
                  {t('wizard.peer.modeInvite')}
                </span>
              </label>
              <label className="zr-settings-role-card" data-active={peerJoinMode === 'gateway' ? 'true' : undefined}>
                <span className="zr-settings-role-card-title">
                  <input
                    type="radio"
                    name="zr-settings-peer-join-mode"
                    checked={peerJoinMode === 'gateway'}
                    onChange={() => {
                      setPeerJoinMode('gateway')
                      setPeerJoinFail(null)
                    }}
                  />
                  {t('wizard.peer.modeGateway')}
                </span>
              </label>
            </div>
            <FormField
              id="zr-settings-peer-input"
              headClassName="zr-settings-head"
              style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
              label={peerJoinMode === 'gateway' ? t('wizard.peer.gatewayUrl') : t('wizard.peer.inviteUri')}
              hint={peerJoinMode === 'gateway' ? t('wizard.peer.gatewayUrlHint') : t('wizard.peer.inviteUriHint')}
              hintClassName="zr-settings-hint"
              invalid={peerJoinFields.input}
              describedBy={peerJoinFields.input ? peerJoinErrorId : undefined}
            >
              {(fieldProps) => (
                <input
                  {...fieldProps}
                  className="zr-settings-input"
                  type="text"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder={peerJoinMode === 'gateway' ? t('wizard.peer.gatewayUrlPlaceholder') : t('wizard.peer.inviteUriPlaceholder')}
                  value={peerJoinInput}
                  disabled={peerJoinBusy}
                  onChange={(e) => {
                    setPeerJoinInput(e.currentTarget.value)
                    setPeerSelectionToken('')
                    setPeerCandidateNetworks([])
                    setPeerSelectedNetId('')
                    if (peerJoinFail !== null) setPeerJoinFail(null)
                  }}
                />
              )}
            </FormField>
            {peerJoinMode === 'gateway' && (
              <>
                <FormField
                  id="zr-settings-peer-email"
                  headClassName="zr-settings-head"
                  style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8 }}
                  label={t('wizard.peer.gatewayEmail')}
                  invalid={peerJoinFields.email}
                  describedBy={peerJoinFields.email ? peerJoinErrorId : undefined}
                >
                  {(fieldProps) => (
                    <input
                      {...fieldProps}
                      className="zr-settings-input"
                      type="email"
                      autoComplete="username"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder={t('wizard.peer.gatewayEmailPlaceholder')}
                      value={peerGatewayEmail}
                      disabled={peerJoinBusy}
                      onChange={(e) => {
                        setPeerGatewayEmail(e.currentTarget.value)
                        setPeerSelectionToken('')
                        setPeerCandidateNetworks([])
                        setPeerSelectedNetId('')
                        if (peerJoinFail !== null) setPeerJoinFail(null)
                      }}
                    />
                  )}
                </FormField>
                {peerSelectionToken === '' && (
                  <FormField
                    id="zr-settings-peer-password"
                    headClassName="zr-settings-head"
                    style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8 }}
                    label={t('wizard.peer.gatewayPassword')}
                    invalid={peerJoinFields.password}
                    describedBy={peerJoinFields.password ? peerJoinErrorId : undefined}
                  >
                    {(fieldProps) => (
                      <input
                        {...fieldProps}
                        className="zr-settings-input"
                        type="password"
                        autoComplete="current-password"
                        placeholder={t('wizard.peer.gatewayPasswordPlaceholder')}
                        value={peerGatewayPassword}
                        disabled={peerJoinBusy}
                        onChange={(e) => {
                          setPeerGatewayPassword(e.currentTarget.value)
                          if (peerJoinFail !== null) setPeerJoinFail(null)
                        }}
                      />
                    )}
                  </FormField>
                )}
              </>
            )}
            {peerJoinMode === 'gateway' && peerCandidateNetworks.length > 1 && (
              <FormField
                id="zr-settings-peer-net"
                headClassName="zr-settings-head"
                style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8 }}
                label={t('wizard.peer.selectNetwork')}
                hint={t('wizard.peer.selectNetworkHint')}
                hintClassName="zr-settings-hint"
                invalid={peerJoinFields.net}
                describedBy={peerJoinFields.net ? peerJoinErrorId : undefined}
              >
                {(fieldProps) => (
                  <select
                    {...fieldProps}
                    className="zr-settings-input"
                    disabled={peerJoinBusy}
                    value={peerSelectedNetId}
                    onChange={(e) => setPeerSelectedNetId(e.currentTarget.value)}
                  >
                    {peerCandidateNetworks.map((net) => (
                      <option key={net.id} value={net.id}>
                        {net.name} ({net.id})
                      </option>
                    ))}
                  </select>
                )}
              </FormField>
            )}
            <div className="zr-settings-row" style={{ paddingTop: 8, paddingBottom: 8 }}>
              <Button
                variant="outline"
                size="sm"
                disabled={
                  peerJoinBusy ||
                  (peerJoinMode === 'gateway' && (
                    peerSelectionToken !== ''
                      ? peerSelectedNetId.trim() === ''
                      : (peerJoinInput.trim() === '' || peerGatewayEmail.trim() === '' || peerGatewayPassword === '')
                  ))
                }
                onClick={() => { void runSettingsPeerJoin() }}
              >
                {peerJoinBusy
                  ? t('wizard.peer.joining')
                  : peerJoinMode === 'gateway'
                    ? t('wizard.peer.requestJoin')
                    : peerView?.configured
                      ? t('wizard.peer.rejoin')
                      : t('wizard.peer.join')}
              </Button>
              <FormError as="span" id={peerJoinErrorId} className="zr-settings-hint" data-invalid="true">
                {peerJoinFail !== null
                  ? (peerJoinFail === 'invalid-invite'
                    ? t('wizard.peer.joinInvalid')
                    : peerJoinFail === 'invalid-gateway'
                      ? t('wizard.peer.joinGatewayInvalid')
                      : peerJoinFail === 'gateway-unreachable'
                        ? t('wizard.peer.joinGatewayUnreachable')
                        : peerJoinFail === 'no-network'
                          ? t('wizard.peer.joinNoNetwork')
                          : peerJoinFail === 'manual-disabled'
                            ? t('wizard.peer.joinManualDisabled')
                            : peerJoinFail === 'credentials-required'
                              ? t('wizard.peer.joinCredentialsRequired')
                              : peerJoinFail === 'email-required' || peerJoinFail === 'password-required'
                                ? t('wizard.peer.joinCredentialsRequired')
                                : peerJoinFail === 'auth-failed'
                                  ? t('wizard.peer.joinAuthFailed')
                                  : peerJoinFail === 'selection-expired'
                                    ? t('wizard.peer.joinSelectionExpired')
                                    : peerJoinFail === 'rate-limited'
                                      ? t('wizard.peer.joinRateLimited')
                                      : t('wizard.peer.joinFailed', { reason: peerJoinFail }))
                  : null}
              </FormError>
            </div>
          </div>
        </div>
      )}

      {!clientRole && (
        <div className="zr-settings-card">
          {effectiveHostedReadyUrl !== null ? (
            <div className="zr-settings-field" data-zen-remote="settings-hosted-ready">
              <div className="zr-settings-head">
                <span className="zr-settings-head-title">
                  {t('wizard.peer.pwaHostedReady', { url: effectiveHostedReadyUrl })}
                </span>
              </div>
              <div className="zr-settings-device-actions">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!localOps || hostedTicketBusy}
                  onClick={() => {
                    if (hostedTicketBusy || !localOps) return
                    const expectedNetId = peerRole ? (peerView?.networkId ?? null) : (hostedGateway?.networkId ?? null)
                    if (peerRole && hostedGateway?.networkId !== undefined && (expectedNetId === null || expectedNetId === '' || hostedGateway.networkId !== expectedNetId)) return
                    const expectedRouteId = hostedGateway?.routeId ?? null
                    const expectedReadyUrl = effectiveHostedReadyUrl
                    const scopeNetworkId = hostedGateway?.networkId === undefined ? undefined : expectedNetId
                    const seq = ++hostedTicketSeqRef.current
                    setHostedTicketBusy(true)
                    hostedTicketCopy.reset()
                    setHostedTicketFailed(false)
                    void fetch(ADMIN_HOSTED_TICKET_ROUTE, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        ...(scopeNetworkId ? { networkId: scopeNetworkId } : {}),
                        ...(expectedRouteId ? { routeId: expectedRouteId } : {}),
                      }),
                    })
                      .then(async (res) => {
                        if (seq !== hostedTicketSeqRef.current) return
                        if (!res.ok) {
                          setHostedTicketFailed(true)
                          return
                        }
                        const body = (await res.json()) as {
                          ok?: unknown
                          loginUrl?: unknown
                          expiresAt?: unknown
                          networkId?: unknown
                          routeId?: unknown
                        }
                        if (seq !== hostedTicketSeqRef.current) return
                        if (body?.ok === true && typeof body.loginUrl === 'string' && body.loginUrl !== '' && typeof body.expiresAt === 'number') {
                          const responseNetId = typeof body.networkId === 'string' && body.networkId !== '' ? body.networkId : null
                          const responseRouteId = typeof body.routeId === 'string' && body.routeId !== '' ? body.routeId : null
                          if (expectedNetId && responseNetId !== null && responseNetId !== expectedNetId) return
                          if (expectedRouteId && responseRouteId !== null && responseRouteId !== expectedRouteId) return
                          const safeLoginUrl = sanitizeHostedLoginUrl(body.loginUrl, expectedReadyUrl)
                          if (safeLoginUrl === null) {
                            setHostedTicketFailed(true)
                            return
                          }
                          hostedTicketCopy.reset()
                          setHostedTicketBox({
                            loginUrl: safeLoginUrl,
                            qrDataUrl: qrPngDataUrl(safeLoginUrl, { scale: 5, margin: 3 }),
                            expiresAt: body.expiresAt,
                            ...(responseNetId !== null ? { networkId: responseNetId } : scopeNetworkId ? { networkId: scopeNetworkId } : {}),
                            ...(responseRouteId !== null ? { routeId: responseRouteId } : expectedRouteId ? { routeId: expectedRouteId } : {}),
                          })
                          setHostedTicketFailed(false)
                          setNow(Date.now())
                        } else {
                          setHostedTicketFailed(true)
                        }
                      })
                      .catch((err) => {
                        console.warn('[dsh-zen-remote] hosted ticket mint failed:', err)
                        if (seq === hostedTicketSeqRef.current) setHostedTicketFailed(true)
                      })
                      .finally(() => {
                        if (seq === hostedTicketSeqRef.current) setHostedTicketBusy(false)
                      })
                  }}
                >
                  {hostedTicketBusy ? t('settings.pairingGenerating') : t('wizard.peer.pwaDirectQr')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    void hostedUrlCopy.copy(effectiveHostedReadyUrl)
                  }}
                >
                  {hostedUrlCopy.copied ? t('wizard.card.copied') : t('wizard.peer.pwaCopyUrl')}
                </Button>
              </div>
              {hostedUrlCopy.failed && (
                <p className="zr-settings-hint" data-invalid="true" role="alert">
                  {t('wizard.card.copyFailed')}
                </p>
              )}
              <FormError className="zr-settings-hint" data-invalid="true">
                {hostedTicketFailed ? t('wizard.peer.actionFailed') : null}
              </FormError>
              {activeHostedTicketBox !== null && (
                <div className="zr-settings-ticket" data-zen-remote="settings-hosted-ticket">
                  <span className="zr-settings-head-title">{t('wizard.peer.pwaTicketTitle')}</span>
                  {activeHostedTicketBox.qrDataUrl !== null && (
                    <img
                      src={activeHostedTicketBox.qrDataUrl}
                      alt={t('wizard.peer.pwaTicketTitle')}
                      width={148}
                      height={148}
                    />
                  )}
                  <span className="zr-settings-hint">{activeHostedTicketBox.loginUrl}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={hostedTicketBusy}
                    onClick={() => {
                      if (hostedTicketBusy) return
                      void hostedTicketCopy.copy(activeHostedTicketBox.loginUrl)
                    }}
                  >
                    {hostedTicketCopy.copied ? t('wizard.card.copied') : t('wizard.peer.pwaTicketCopy')}
                  </Button>
                  {hostedTicketCopy.failed && (
                    <p className="zr-settings-hint" data-invalid="true" role="alert">
                      {t('wizard.card.copyFailed')}
                    </p>
                  )}
                </div>
              )}
            </div>
          ) : (
            <>
              {hostedPresentation.guidanceReasonKey !== null && (
                <div className="zr-settings-version-pill" data-zen-remote="pwa-hosted-guidance">
                  <div>
                    {hostedPresentation.guidanceTitleKey !== null && (
                      <strong style={{ display: 'block', marginBottom: 2 }}>
                        {t(hostedPresentation.guidanceTitleKey)}
                      </strong>
                    )}
                    <span>
                      {hostedPresentation.guidanceReasonKey === 'wizard.peer.pwaGuideRouteLimitReached'
                        && hostedPresentation.hostedRoutesUsed !== null
                        && hostedPresentation.hostedRoutesLimit !== null
                        ? t('wizard.peer.pwaGuideRouteLimitReachedWithCount', {
                            used: String(hostedPresentation.hostedRoutesUsed),
                            limit: String(hostedPresentation.hostedRoutesLimit),
                          })
                        : t(hostedPresentation.guidanceReasonKey)}
                    </span>
                  </div>
                  {(hostedPresentation.showSelfHostedTutorial || hostedPresentation.consoleUrl !== null) && (
                    <div className="zr-settings-version-actions">
                      {hostedPresentation.showSelfHostedTutorial ? (
                        <>
                          <a
                            className="zr-settings-version-link"
                            href={hostedPresentation.tutorialUrl ?? t('wizard.peer.pwaTutorialUrl')}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {t('wizard.peer.pwaOpenTutorial')}
                          </a>
                          {hostedPresentation.consoleUrl !== null && (
                            <a
                              className="zr-settings-version-link"
                              href={hostedPresentation.consoleUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              {t('wizard.peer.pwaOpenGatewayConsole')}
                            </a>
                          )}
                        </>
                      ) : hostedPresentation.consoleUrl !== null ? (
                        <a
                          className="zr-settings-version-link"
                          href={hostedPresentation.consoleUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {t('wizard.peer.pwaOpenConsole')}
                        </a>
                      ) : null}
                    </div>
                  )}
                </div>
              )}
              {!peerRole ? (
                <p className="zr-settings-status-line" data-down={data !== undefined && !data.gatewayReachable && !data.gatewayAbnormal ? 'true' : undefined}>
                  {data === undefined
                    ? ''
                    : data.gatewayAbnormal
                      ? t('settings.gatewayAbnormal', { code: data.gatewayStatus })
                      : data.gatewayReachable
                        ? t('settings.gatewayRunning', { port: data.gatewayPort ?? '?', target: data.gatewayTarget ?? '?' })
                        : t('settings.gatewayDown')}
                </p>
              ) : hostedPresentation.guidanceReasonKey === null ? (
                <p className="zr-settings-hint">{t('wizard.peer.pwaAwaitingGateway')}</p>
              ) : null}
            </>
          )}

          {(hostedGateway?.pendingApprovals?.length ?? 0) > 0 && (
            <div className="zr-settings-field" data-zen-remote="hosted-pending-approvals">
              <div className="zr-settings-head">
                <span className="zr-settings-head-title">
                  {t('wizard.peer.pwaPendingTitle', { count: hostedGateway!.pendingApprovals!.length })}
                </span>
              </div>
              {hostedGateway!.pendingApprovals!.map((req) => {
                const remain = Math.max(0, Math.ceil((req.expiresAt - now) / 1000))
                return (
                  <div className="zr-settings-device" key={req.id}>
                    <div className="zr-settings-device-head">
                      <span className="zr-settings-device-name">{req.name || t('wizard.peer.pwaPendingFallbackName')}</span>
                      <span className="zr-settings-badge" data-warn="true">{t('settings.pairingRemaining', { count: remain })}</span>
                      {req.ip !== '' && <span className="zr-settings-hint">{req.ip}</span>}
                    </div>
                    <div className="zr-settings-device-actions">
                      <Button variant="outline" size="sm" disabled={!localOps || localBusy} onClick={() => { void runDeviceAction({ action: 'approve-hosted', pendingId: req.id }) }}>
                        {t('wizard.peer.pwaApprove')}
                      </Button>
                      <Button variant="ghost" size="sm" disabled={!localOps || localBusy} onClick={() => { void runDeviceAction({ action: 'reject-hosted', pendingId: req.id }) }}>
                        {t('wizard.peer.pwaReject')}
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {!peerRole && (
            <>
              <h3 className="zr-settings-card-title">{t('settings.pairingTitle')}</h3>
              <div className="zr-settings-role-cards">
                {PAIR_ROLES.map((role) => (
                  <label className="zr-settings-role-card" key={role} data-active={pairRole === role ? 'true' : undefined}>
                    <span className="zr-settings-role-card-title">
                      <input
                        type="radio"
                        name="zr-settings-pair-role"
                        checked={pairRole === role}
                        onChange={() => { setPairRole(role) }}
                      />
                      {role === 'web' ? t('settings.deviceRoleWeb') : t('settings.deviceRoleDesktop')}
                    </span>
                    <span className="zr-settings-hint">
                      {role === 'web' ? t('settings.pairingWebGuide') : t('settings.pairingDesktopGuide')}
                    </span>
                  </label>
                ))}
              </div>
              <div className="zr-settings-row" style={{ paddingBottom: 12 }}>
                <Button variant="outline" size="sm" disabled={!localOps || pairBusy} onClick={() => { void runPair() }}>
                  {pairBusy ? t('settings.pairingGenerating') : t('settings.pairingGenerate')}
                </Button>
                <FormError as="span" className="zr-settings-hint" data-invalid="true">
                  {pairFailed ? t('settings.pairingFail') : null}
                </FormError>
              </div>
              {shownPairing !== null && (
                <div className="zr-settings-field">
                  <div className="zr-settings-head">
                    <span className="zr-settings-head-title">{t('settings.pairingCodeLabel')}</span>
                    <span className="zr-settings-badge">{shownPairing.role === 'web' ? t('settings.deviceRoleWeb') : t('settings.deviceRoleDesktop')}</span>
                    <span className="zr-settings-badge" data-warn="true">{t('settings.pairingRemaining', { count: shownPairing.remainingSeconds })}</span>
                  </div>
                  <p className="zr-settings-pair-code">{shownPairing.code}</p>
                </div>
              )}
            </>
          )}

          <h3 className="zr-settings-card-title">{t('settings.devicesTitle')}</h3>
          {(data?.devices.length ?? 0) === 0 && <p className="zr-settings-hint">{t('settings.devicesEmpty')}</p>}
          {data?.devices.map(deviceRow)}
          <FormError className="zr-settings-hint" data-invalid="true">
            {deviceFailed ? t('settings.actionFail') : null}
          </FormError>
          {(data?.devices.length ?? 0) > 0 && (
            <div className="zr-settings-row" style={{ paddingBottom: 12 }}>
              <Button variant="ghost" size="sm" disabled={!localOps || localBusy} onClick={() => {
                void confirmDialog({
                  title: t('settings.revokeAll'),
                  body: t('settings.revokeAllConfirm'),
                  confirmLabel: t('settings.revokeAll'),
                  cancelLabel: t('confirmDialog.cancel'),
                  tone: 'danger',
                }).then((confirmed) => {
                  if (confirmed) void runDeviceAction({ action: 'revoke-all' })
                })
              }}>{t('settings.revokeAll')}</Button>
            </div>
          )}

          <SharesList shares={shares} t={t} />
        </div>
      )}

      {clientRole && (
        <div className="zr-settings-card">
          <h3 className="zr-settings-card-title">
            {t('settings.client.connectTitle')}
            <span className="zr-settings-badge" data-invalid={clientView?.limitReached === true ? 'true' : undefined}>{t('settings.client.poolCount', { count: serverRows.length, max: maxServers })}</span>
          </h3>
          <p className="zr-settings-hint" style={{ paddingTop: 4 }}>{t('settings.client.poolCapNote', { max: maxServers })}</p>
          <FormError className="zr-settings-limit-alert" data-invalid="true">
            {clientView?.limitReached === true
              ? t('settings.client.limitReached', { count: serverRows.length, max: maxServers })
              : null}
          </FormError>
          <div className="zr-settings-field">
            <div className="zr-settings-head">
              <label htmlFor="zr-settings-client-server">{t('settings.client.serverUrl')}</label>
            </div>
            <input
              id="zr-settings-client-server"
              className="zr-settings-input"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={pairUrl}
              onChange={(e) => { setPairUrl(e.currentTarget.value); setPairUrlTouched(true) }}
            />
            <p className="zr-settings-hint">{t('settings.client.serverUrlHint')}</p>
          </div>
          <div className="zr-settings-field">
            <div className="zr-settings-head">
              <label htmlFor="zr-settings-client-code">{t('settings.client.pairingCode')}</label>
            </div>
            <input
              id="zr-settings-client-code"
              ref={pairCodeRef}
              className="zr-settings-input zr-settings-code-input"
              type="text"
              autoComplete="off"
              spellCheck={false}
              // No maxLength: the draft is normalized (uppercased, spaces and
              // hyphens stripped) on every keystroke, and only the
              // NORMALIZED length gates the pair button — a code pasted with
              // separators must survive pasting intact.
              value={pairCode}
              onChange={(e) => { setPairCode(normalizePairingCode(e.currentTarget.value)) }}
            />
            <p className="zr-settings-hint">{t('settings.client.pairingCodeHint')}</p>
          </div>
          <div className="zr-settings-row" style={{ paddingBottom: 12 }}>
            <Button variant="outline" size="sm" disabled={!claimAllowed} onClick={() => { void runClaim() }}>
              {claimBusy ? t('settings.client.pairing') : t('settings.client.pair')}
            </Button>
            <FormError as="span" className="zr-settings-hint" data-invalid="true">
              {form.serverName.invalid ? t('settings.client.fixDeviceName') : null}
            </FormError>
            <FormError as="span" className="zr-settings-hint" data-invalid="true">
              {claimFail !== null ? pairFailText(claimFail, t) : null}
            </FormError>
          </div>

          <h3 className="zr-settings-card-title">{t('settings.client.serversTitle')}</h3>
          {serverRows.length === 0 && (
            <p className="zr-settings-hint" style={{ padding: '8px 0 12px' }}>{t('settings.client.serversEmpty', { max: maxServers })}</p>
          )}
          {serverRows.map((server) => {
            const badge = serverStateBadge(server, now, t)
            return (
              <div className="zr-settings-device" key={server.entryId}>
                <div className="zr-settings-device-head">
                  <span className="zr-settings-device-name">{server.displayName !== '' ? server.displayName : server.serverUrl}</span>
                  <span
                    className="zr-settings-badge"
                    data-live={badge.tone === 'live' ? 'true' : undefined}
                    data-warn={badge.tone === 'warn' ? 'true' : undefined}
                    data-invalid={badge.tone === 'invalid' ? 'true' : undefined}
                  >
                    {badge.text}
                  </span>
                  <span className="zr-settings-hint">{server.serverUrl}</span>
                </div>
                <div className="zr-settings-device-actions">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={entryBusy !== null || !entryReconnectable(server)}
                    onClick={() => { void runEntryReconnect(server.entryId) }}
                  >
                    {entryBusy === server.entryId ? t('settings.client.reconnectBusy') : t('settings.client.reconnect')}
                  </Button>
                  <Button variant="ghost" size="sm" disabled={entryBusy !== null} onClick={() => { repurposeServer(server) }}>
                    {t('settings.client.repair')}
                  </Button>
                  <Button variant="ghost" size="sm" disabled={entryBusy !== null} onClick={() => { void runUnpairEntry(server.entryId) }}>
                    {t('settings.client.serverRemove')}
                  </Button>
                </div>
              </div>
            )
          })}
          <FormError className="zr-settings-hint" data-invalid="true">
            {entryActionFailed ? t('settings.actionFail') : null}
          </FormError>
          {serverRows.length > 0 && (
            <div className="zr-settings-row" style={{ paddingBottom: 12 }}>
              <Button variant="ghost" size="sm" disabled={entryBusy !== null} onClick={() => { void runUnpairAllServers() }}>
                {t('settings.client.unpairAllServers')}
              </Button>
            </div>
          )}

          <h3 className="zr-settings-card-title">{t('settings.client.statusTitle')}</h3>
          <div className="zr-settings-row" style={{ paddingBottom: 4 }}>
            <p
              className="zr-settings-status-line"
              style={{ flex: 1 }}
              data-down={clientView !== undefined && (clientView.state === 'unreachable' || clientView.state === 'unexpected' || clientView.state === 'revoked' || clientView.state === 'invalid-url' || clientView.state === 'incompatible') ? 'true' : undefined}
            >
              {clientView === undefined ? '' : clientStatusText(clientView, now, t)}
            </p>
            {/* T43 立即重连（#56 重订资格）：按钮看真实 offline 状态
                （'unreachable' = wire 'offline'），不再要求 nextRetryAt ——
                梯子可能恰好没有计时器在排（刚加入的握手死掉），那正是
                最需要手动入口的时刻；路由对非 offline 本就 409。 */}
            <Button
              variant="outline"
              size="sm"
              disabled={clientView === undefined || !anyReconnectable || reconnectBusy}
              onClick={() => { void runReconnect() }}
            >
              {reconnectBusy ? t('settings.client.reconnectBusy') : t('settings.client.reconnect')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={clientLoad.state === 'loading'}
              onClick={() => {
                reconnectSeqRef.current += 1
                unpairSeqRef.current += 1
                setReconnectBusy(false)
                setReconnectFailed(false)
                setUnpairBusy(false)
                setUnpairFailed(false)
                runClientStatus()
              }}
            >
              {clientLoad.state === 'loading' ? t('settings.client.statusRefreshing') : t('settings.client.statusRefresh')}
            </Button>
          </div>
          <FormError className="zr-settings-hint" data-invalid="true">
            {reconnectFailed ? t('settings.actionFail') : null}
          </FormError>
          {form.deviceToken.configured && (
            <div className="zr-settings-row" style={{ paddingBottom: 12 }}>
              <span className="zr-settings-badge">{t('settings.client.tokenSet')}</span>
              <Button variant="ghost" size="sm" disabled={!form.available || !form.writable || form.saving || unpairBusy} onClick={() => { void runUnpair() }}>
                {unpairBusy ? t('settings.client.unpairBusy') : t('settings.client.unpair')}
              </Button>
            </div>
          )}
          <FormError className="zr-settings-hint" data-invalid="true">
            {unpairFailed ? t('settings.actionFail') : null}
          </FormError>
          {unpairDone && <p className="zr-settings-hint" style={{ paddingBottom: 12 }}>{t('settings.client.unpairDone')}</p>}

          {diagVisible && clientView !== undefined && (
            <>
              <h3 className="zr-settings-card-title">{t('settings.client.diagTitle')}</h3>
              {legacyTopDiag && clientView.lastError !== '' && (
                <p className="zr-settings-hint" data-invalid={clientView.state === 'unreachable' ? 'true' : undefined}>
                  {t('settings.client.diagLastError', { code: clientView.lastError })}
                </p>
              )}
              {clientView.intercept !== undefined && (
                <>
                  <p className="zr-settings-hint">
                    {clientView.intercept.installed
                      ? t('settings.client.diagInterceptInstalled')
                      : t('settings.client.diagInterceptMissing')}
                  </p>
                  {clientView.intercept.reasons.length > 0 && (
                    <p className="zr-settings-hint" data-invalid="true">
                      {t('settings.client.diagInterceptDisabled')}
                      {clientView.intercept.reasons.map((reason, index) => (
                        <span key={index} className="zr-settings-hint">{reason}</span>
                      ))}
                    </p>
                  )}
                  {clientView.intercept.recentFailures.length > 0 && (
                    <div className="zr-settings-field">
                      <div className="zr-settings-head">
                        <label>{t('settings.client.diagRecentFailures')}</label>
                      </div>
                      {clientView.intercept.recentFailures.map((failure, index) => (
                        <p key={index} className="zr-settings-hint">
                          {new Date(failure.time).toLocaleString()} · {failure.method !== '' ? failure.method : '—'} · {failure.code}
                        </p>
                      ))}
                    </div>
                  )}
                </>
              )}
              {(dropDiag.installed || dropDiag.notInstalledReason !== undefined) && (
                <div className="zr-settings-field">
                  <div className="zr-settings-head">
                    <label>{t('settings.client.diagRemoteDrop')}</label>
                  </div>
                  <p className="zr-settings-hint">
                    {dropDiag.installed
                      ? t('settings.client.diagRemoteDropOk', {
                        intercepted: dropDiag.intercepted,
                        redispatched: dropDiag.redispatched,
                        blocked: dropDiag.blockedDirectories,
                        passthrough: dropDiag.passthrough,
                        failed: dropDiag.rewrapFailed,
                      })
                      : t('settings.client.diagRemoteDropOff', { reason: dropDiag.notInstalledReason ?? '—' })}
                  </p>
                  {dropDiag.installed && (
                    <p className="zr-settings-hint">
                      {t('settings.client.diagRemoteDropEntries', {
                        dropI: dropDiag.interceptedBy.drop,
                        pickerI: dropDiag.interceptedBy.picker,
                        pasteI: dropDiag.interceptedBy.paste,
                        dropP: dropDiag.passthroughBy.drop,
                        pickerP: dropDiag.passthroughBy.picker,
                        pasteP: dropDiag.passthroughBy.paste,
                      })}
                    </p>
                  )}
                </div>
              )}
              {clientView?.uploadProbe !== undefined && (() => {
                const probe = clientView.uploadProbe as {
                  uploadInjectSeen?: unknown
                  connectionService?: unknown
                  fileUploadsService?: unknown
                  fetchRoute?: { installed?: unknown; uploadWrapped?: unknown; shape?: { reasons?: unknown } }
                }
                const seen = probe.uploadInjectSeen === true
                const refused = seen && probe.fetchRoute?.shape?.reasons instanceof Array && (probe.fetchRoute.shape.reasons as string[]).length > 0
                const wrapped = probe.fetchRoute?.uploadWrapped === true
                const text = wrapped
                  ? t('settings.client.diagUploadRedirectOk')
                  : refused
                    ? t('settings.client.diagUploadRedirectRefused', { reason: (probe.fetchRoute?.shape?.reasons as string[]).join('; ') })
                    : t('settings.client.diagUploadRedirectPending', {
                      connection: typeof probe.connectionService === 'string' ? probe.connectionService : '—',
                      fileUploads: typeof probe.fileUploadsService === 'string' ? probe.fileUploadsService : '—',
                    })
                return (
                  <div className="zr-settings-field">
                    <div className="zr-settings-head">
                      <label>{t('settings.client.diagUploadRedirect')}</label>
                    </div>
                    <p className="zr-settings-hint">{text}</p>
                  </div>
                )
              })()}
              {legacyTopDiag && clientView.compat !== undefined && (
                <>
                  {clientView.compat.mismatchedGroups.length > 0 && (
                    <p className="zr-settings-hint" data-invalid="true">
                      {t('settings.client.diagCompatGroups', { groups: clientView.compat.mismatchedGroups.join(', ') })}
                    </p>
                  )}
                  {clientView.compat.recentCalls.length > 0 && (
                    <div className="zr-settings-field">
                      <div className="zr-settings-head">
                        <label>{t('settings.client.diagCompatCalls')}</label>
                      </div>
                      {clientView.compat.recentCalls.map((failure, index) => (
                        <p key={index} className="zr-settings-hint">
                          {new Date(failure.time).toLocaleString()} · {failure.method !== '' ? failure.method : '—'} · {failure.code}
                        </p>
                      ))}
                    </div>
                  )}
                </>
              )}
              {legacyTopDiag && (clientView.pluginBridge?.length ?? 0) > 0 && clientView.pluginBridge !== undefined && (
                <div className="zr-settings-field">
                  <div className="zr-settings-head">
                    <label>{t('settings.bridge.title')}</label>
                  </div>
                  {clientView.pluginBridge.map((row: PluginBridgeStatusView) => (
                    <BridgeDiagnosticRow key={row.plugin} row={row} withPrefix={false} policy={getAdapterCompatPolicy(compatPolicy, row.plugin)} t={t} />
                  ))}
                </div>
              )}
              {clientView.pluginRouteIntercept !== undefined && !clientView.pluginRouteIntercept.installed && (
                <p className="zr-settings-hint" data-invalid="true">
                  {t('settings.bridge.interceptOff', { reason: clientView.pluginRouteIntercept.reasons.join('; ') || '—' })}
                </p>
              )}
              {hasServerDiag && (
                <div className="zr-settings-field">
                  <div className="zr-settings-head">
                    <label>{t('settings.client.serverDiagTitle')}</label>
                  </div>
                  {serverRows.filter(serverHasDiag).map((server) => (
                    <div className="zr-settings-device" key={server.entryId}>
                      <span className="zr-settings-device-name">{server.displayName !== '' ? server.displayName : server.serverUrl}</span>
                      {server.lastError !== '' && (
                        <p className="zr-settings-hint" data-invalid={server.state === 'unreachable' ? 'true' : undefined}>
                          {t('settings.client.diagLastError', { code: server.lastError })}
                        </p>
                      )}
                      {server.compat !== undefined && server.compat.mismatchedGroups.length > 0 && (
                        <p className="zr-settings-hint" data-invalid="true">
                          {t('settings.client.diagCompatGroups', { groups: server.compat.mismatchedGroups.join(', ') })}
                        </p>
                      )}
                      {server.compat?.recentCalls.map((failure, index) => (
                        <p key={index} className="zr-settings-hint">
                          {t('settings.client.diagCompatCalls')} · {new Date(failure.time).toLocaleString()} · {failure.method !== '' ? failure.method : '—'} · {failure.code}
                        </p>
                      ))}
                      {server.pluginBridge.map((row: PluginBridgeStatusView) => (
                        <BridgeDiagnosticRow key={row.plugin} row={row} withPrefix policy={getAdapterCompatPolicy(compatPolicy, row.plugin)} t={t} />
                      ))}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <div className="zr-settings-card" data-zen-remote="settings-telemetry">
        <div className="zr-settings-field" data-disabled={telemetryLocked ? 'true' : undefined}>
          <div className="zr-settings-head">
            <span className="zr-settings-head-title">{t('settings.telemetry.title')}</span>
            <span style={{ flex: 1 }} />
            <Button
              variant="outline"
              size="sm"
              disabled={telemetryViaBlocked || data?.viaGateway === true}
              onClick={() => {
                setTelemetryModalOpen(true)
                void loadTelemetryPreview()
              }}
            >
              {t('settings.telemetry.preview')}
            </Button>
          </div>
          <div className="zr-settings-head">
            <span className="zr-settings-hint" style={{ margin: 0 }}>{t('settings.telemetry.toggle')}</span>
            <span style={{ flex: 1 }} />
            <Switch
              checked={telemetryChecked}
              disabled={telemetryBusy || telemetryLocked || (!form.writable && telemetryPreview === null)}
              label={t('settings.telemetry.toggle')}
              onChange={(checked) => { void toggleTelemetry(checked) }}
            />
          </div>
          <p className="zr-settings-hint">
            {t('settings.telemetry.hint')}{' '}
            <a className="zr-settings-link" href={t('settings.telemetry.privacyPolicyUrl')} target="_blank" rel="noreferrer">
              {t('settings.telemetry.privacyPolicy')}
            </a>
          </p>
          {telemetryEnvDisabled && (
            <p className="zr-settings-hint">
              {t('settings.telemetry.envDisabled', { reason: telemetryPreview?.envDisabledReason ?? 'env' })}
            </p>
          )}
          {telemetrySaveError !== null && (
            <p className="zr-settings-hint" data-invalid="true" role="alert">
              {t(telemetrySaveError === 'rowSyncFailed' ? 'settings.telemetry.rowSyncFailed' : 'settings.telemetry.saveFailed')}
            </p>
          )}
        </div>
      </div>

      {telemetryModalOpen && (
        <div
          className="zr-settings-modalBackdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('settings.telemetry.previewTitle')}
          onClick={(e) => {
            if (e.target === e.currentTarget) setTelemetryModalOpen(false)
          }}
        >
          <div ref={telemetryDialogRef} className="zr-settings-modal" tabIndex={-1}>
            <div className="zr-settings-modalHead">
              <span className="zr-settings-head-title">{t('settings.telemetry.previewTitle')}</span>
              <span style={{ flex: 1 }} />
              <Button variant="ghost" size="sm" onClick={() => setTelemetryModalOpen(false)}>
                {t('settings.telemetry.close')}
              </Button>
            </div>
            {telemetryPreview && telemetryPreview.effectiveEnabled === false && (
              <p className="zr-settings-hint">{t('settings.telemetry.previewDisabled')}</p>
            )}
            {telemetryPreview?.recentPayloads?.length ? (
              telemetryPreview.recentPayloads.map((entry, idx) => (
                <div key={`${entry.sentAt}-${idx}`}>
                  <p className="zr-settings-hint">
                    {t('settings.telemetry.previewSentAt', { time: new Date(entry.sentAt).toLocaleString() })}
                    {' · '}
                    {entry.outcome === 'http_error'
                      ? t('settings.telemetry.outcomeHttpError', { status: String(entry.httpStatus ?? '?') })
                      : entry.outcome === 'network_error'
                        ? t('settings.telemetry.outcomeNetworkError')
                        : t('settings.telemetry.outcomeOk', { status: String(entry.httpStatus ?? 202) })}
                  </p>
                  <pre className="zr-settings-pre">{JSON.stringify(entry.batch, null, 2)}</pre>
                </div>
              ))
            ) : telemetryPreview?.nextSampleBatch ? (
              <>
                <p className="zr-settings-hint">{t('settings.telemetry.previewSample')}</p>
                <pre className="zr-settings-pre">{JSON.stringify(telemetryPreview.nextSampleBatch, null, 2)}</pre>
              </>
            ) : (
              <p className="zr-settings-hint">{t('settings.telemetry.previewEmpty')}</p>
            )}
          </div>
        </div>
      )}

      <div className="zr-settings-card">
        <div className="zr-settings-field">
          <div className="zr-settings-head">
            <span className="zr-settings-head-title">{t('settings.debug.title')}</span>
            <span style={{ flex: 1 }} />
            <Button variant="outline" size="sm" disabled={debugBusy} onClick={() => { void runDebugExport() }}>
              {debugBusy ? t('settings.debug.exporting') : t('settings.debug.export')}
            </Button>
          </div>
          <p className="zr-settings-hint">{t('settings.debug.hint')}</p>
        </div>
      </div>
      {announcer}
    </div>
  )
}

function sourceName(source: SettingsFieldView['source'], t: SectionT): string {
  if (source === 'env') return t('settings.sourceEnv')
  if (source === 'file') return t('settings.sourceFile')
  return t('settings.sourceDefault')
}

function SharesList({ shares, t }: { shares: SharesStore, t: SectionT }) {
  const snap = useSyncExternalStore(
    useCallback((onStoreChange: () => void) => shares.subscribe(onStoreChange), [shares]),
    () => shares.getSnapshot(),
  )
  const [shareBusy, setShareBusy] = useState(false)
  const [shareFailed, setShareFailed] = useState(false)

  if (!snap.ready || snap.role !== 'host') return null
  const entries = snap.entries
  // Fresh clock per render — the 30 s poll replaces the snapshot, which is
  // the re-render that keeps every countdown text within one poll of truth.
  const now = Date.now()

  const runUnshare = async (sessionId: string): Promise<void> => {
    setShareBusy(true)
    setShareFailed(false)
    const outcome = await shares.unshare(sessionId)
    if (!outcome.ok) setShareFailed(true)
    setShareBusy(false)
  }

  const runUnshareAll = async (): Promise<void> => {
    const confirmed = await confirmDialog({
      title: t('settings.shareCloseAll'),
      body: t('settings.shareCloseAllConfirm'),
      confirmLabel: t('settings.shareCloseAll'),
      cancelLabel: t('confirmDialog.cancel'),
      tone: 'danger',
    })
    if (!confirmed) return
    setShareBusy(true)
    setShareFailed(false)
    const outcome = await shares.unshareAll()
    if (!outcome.ok) setShareFailed(true)
    setShareBusy(false)
  }

  const shareRow = (entry: ShareEntryView) => (
    <div className="zr-settings-share-row" key={entry.sessionId}>
      <div className="zr-settings-device-head">
        <span className="zr-settings-device-name">{entry.title ?? entry.sessionId}</span>
        {entry.viewers > 0 && (
          <span className="zr-settings-badge" data-live="true">
            {t('settings.shareViewers', { count: entry.viewers })}
          </span>
        )}
        <span className="zr-settings-hint">{describeShare(entry, now, t).remainingText}</span>
      </div>
      <Button variant="ghost" size="sm" disabled={shareBusy} onClick={() => { void runUnshare(entry.sessionId) }}>
        {t('settings.shareClose')}
      </Button>
    </div>
  )

  return (
    <>
      <h3 className="zr-settings-card-title">{t('settings.shareListTitle')}</h3>
      {entries.length === 0 && <p className="zr-settings-hint">{t('settings.shareListEmpty')}</p>}
      {entries.map(shareRow)}
      <FormError className="zr-settings-hint" data-invalid="true">
        {shareFailed ? t('settings.shareActionFail') : null}
      </FormError>
      {entries.length > 0 && (
        <div className="zr-settings-row" style={{ paddingBottom: 12 }}>
          <Button variant="ghost" size="sm" disabled={shareBusy} onClick={() => { void runUnshareAll() }}>
            {t('settings.shareCloseAll')}
          </Button>
        </div>
      )}
    </>
  )
}
