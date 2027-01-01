/**
 * GatewayWizard (GW-10): the unified three-step remote-access & device-pairing
 * guide at the top of the plugin detail page (`plugins.bundle.config`,
 * `key: 'dsh-zen-remote'`).
 *
 * Covers both deployment roles in one entry point:
 * - Server (`host`): choose the ingress method (Caddy / Reverse Proxy /
 *   Cloudflare Tunnel / LAN & Tailscale), configure parameters + server
 *   display name & auto-share, verify connectivity, and pair either a
 *   Phone/Browser (QR code) or another Desktop DSH Client (8-character
 *   desktop pairing code + live paired-client list).
 * - Desktop Client (`client`): enter the server gateway URL + 8-character
 *   desktop pairing code to claim a device token, and verify live
 *   connection & session-sync status.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { useFocusTrap } from '../a11y/useFocusTrap.ts'
import { confirmDialog } from '../ConfirmDialog.tsx'
import { useLatestAsyncAction } from '../use-latest-async-action.ts'
import { useVisibilityClock, useVisibilityPolling } from '../visibility-polling.ts'
import { FormField } from '../FormField.tsx'
import { RadioGroup, TabList, TabPanel, useRovingList } from '../a11y/roving.tsx'
import { REMOTE_STATUS_ROUTE } from '../../client-data/remote-status.ts'
import type {
  AdminStatusBody,
  ClaimRouteBody,
  ClientConnectionView,
  ClientServerView,
  ClientStatusBody,
  SettingsDeviceView,
  ZenRemoteSettingsForm,
} from '../../client-data/settings-form.ts'
import {
  ADMIN_ACTION_ROUTE,
  ADMIN_HOSTED_TICKET_ROUTE,
  ADMIN_PAIR_ROUTE,
  ADMIN_PLUGIN_BRIDGE_ROUTE,
  ADMIN_STATUS_ROUTE,
  CLIENT_CLAIM_ROUTE,
  CLIENT_CONFIG_ROUTE,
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
  CLIENT_TELEMETRY_STEP_ROUTE,
  CLIENT_UNPAIR_ROUTE,
  IDLE_HOURS_MAX,
  awaitClientStatusReady,
  canSubmitClientPairing,
  claimDeviceNameOf,
  deriveClientStatusView,
  derivePeerStatusView,
  deriveSettingsView,
  hoursField,
  intField,
  normalizePairingCode,
  normalizeValidWorkspaceRoots,
  resolveHostedPwaPresentation,
  sanitizeHostedLoginUrl,
  shouldReloadAfterClientActivation,
  shouldShowPeerVersionPrompt,
  shouldShowRemoteEnvironments,
  workspaceRootsField,
  type GatewayHostedStatus,
  type HostedPwaGuidance,
  type PeerStatusView,
  type SettingsFieldName,
  type SettingsFieldView,
  type TelemetryPreviewBody,
} from '../../client-data/settings-form.ts'
import { qrPngDataUrl } from '../../client-data/qr.ts'
import { readAdminBridgeRow, togglePluginConsent, type AdminBridgeRowView } from '../../client-data/plugin-bridge.ts'
import {
  WIZARD_CADDY_START_ROUTE,
  WIZARD_CADDY_STATUS_ROUTE,
  WIZARD_CADDY_STOP_ROUTE,
  WIZARD_CF_TOKEN_ROUTE,
  WIZARD_STATUS_ROUTE,
  WIZARD_TUNNEL_CHECK_ROUTE,
  WIZARD_TUNNEL_SETUP_ROUTE,
  WIZARD_TUNNEL_STATUS_ROUTE,
  WIZARD_TUNNEL_STOP_ROUTE,
  WIZARD_VERIFY_ROUTE,
  caddyFailureCopy,
  configureReadiness,
  deriveClientOverviewSummary,
  deriveClientServerLights,
  deriveClientWizardLights,
  derivePeerOverviewSummary,
  derivePeerWizardLights,
  deriveWizardLights,
  formSeedOf,
  initialStep,
  isValidPort,
  isVerifyPairingForUrl,
  isWizardConfigured,
  normalizeVerifyUrl,
  resolveActiveVerifyPairing,
  type ActiveVerifyPairing,
  pairingSecondsLeft,
  stepAfterPick,
  targetHostSaveRole,
  tunnelCheckCopy,
  tunnelFailureCopy,
  upstreamPortOf,
  type CaddyState,
  type PeerDeviceView,
  type TunnelCheckWire,
  type TunnelSetupWire,
  type LightState,
  type WizardPath,
  type WizardRole,
  type WizardStatusBody,
  type WizardStep,
  type WizardVerifyPoll,
  type WizardVerifyStart,
} from '../../client-data/wizard.ts'
import { NS } from '../locales.ts'
import { clientConfig, notifyClientConfigChanged } from '../client-config.ts'
import { useCopyFeedback } from '../use-copy-feedback.ts'
import { FormError, StatusNotice, useAnnouncer } from '../LiveRegion.tsx'
import {
  OPEN_WIZARD_EVENT,
  consumePendingOpenWizardFocus,
  notifyOnboardingRefresh,
  type OpenWizardEventDetail,
  type OpenWizardFocus,
} from '../../client-data/desktop-onboarding.ts'
import { OFFICIAL_GATEWAY, PeerOAuthPairing, type PeerOAuthActions, type PeerOAuthFooterState } from './PeerOAuthPairing.tsx'
import { emptyPeerJoin, isPeerAdvancedSubmitDisabled, PeerAdvancedJoin, PeerAdvancedPanel, validatePeerJoin, type PeerJoinConfig } from './PeerAdvancedJoin.tsx'
import { assembleInviteUri, parseInviteUri } from '../../peer/invite.ts'
import { PeerSuccess, ticketMatchesReadyUrl, type HostedSuccessTicket } from './PeerSuccess.tsx'
import { MigrateCard } from './cards/MigrateCard.tsx'
import { PortForwardCard } from './cards/PortForwardCard.tsx'
import { ProxyCard } from './cards/ProxyCard.tsx'
import { TokenCard } from './cards/TokenCard.tsx'

export interface GatewayWizardProps extends PropsRuntime<'plugins.bundle.config'>, PropsLocale<typeof NS> {
  config: ZenRemoteSettingsForm
  /** One atomic row write (the wiring stages through configForms.mutate). */
  saveRowFields: (fields: Record<string, unknown>, options?: { unset?: readonly string[] }) => Promise<void>
}

type StartFailureKey = 'wizard.startFailedProbe' | 'wizard.startFailedRuntime' | 'wizard.startFailedGateway' | 'wizard.startFailedPair' | 'wizard.startFailedUrl'

const IDLE_HOURS_FIELD_SPEC = hoursField('idleHours', IDLE_HOURS_MAX)
const PUSH_DEBOUNCE_FIELD_SPEC = intField('pushDebounceMs', 0, Number.MAX_SAFE_INTEGER)
const WORKSPACE_ROOTS_FIELD_SPEC = workspaceRootsField('remoteWorkspaceRoots')
const PUSH_LANG_OPTIONS = ['auto', 'zh', 'en'] as const

const isBooleanValue = (value: unknown): value is boolean => typeof value === 'boolean'
const isValidWorkspaceRootsValue = (value: unknown): value is string[] | string =>
  normalizeValidWorkspaceRoots(value) !== undefined

function normalizeWorkspaceRootsArray(value: unknown): string[] {
  return normalizeValidWorkspaceRoots(value) ?? []
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx])
}
const isValidIdleHours = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= IDLE_HOURS_MAX
const isValidDebounceMs = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0
const isValidPushLang = (value: unknown): value is 'auto' | 'zh' | 'en' =>
  value === 'auto' || value === 'zh' || value === 'en'

function startFailureCopy(result: Extract<WizardVerifyStart, { ok: false }>): { key: StartFailureKey; params: Record<string, string> } {
  switch (result.reason) {
    case 'bad-public-url':
    case 'no-public-url':
      return { key: 'wizard.startFailedUrl', params: {} }
    case 'runtime-not-ready':
      return { key: 'wizard.startFailedRuntime', params: {} }
    case 'gateway-unreachable':
      return { key: 'wizard.startFailedGateway', params: {} }
    case 'pair-refused':
      return { key: 'wizard.startFailedPair', params: { detail: String(result.detail ?? '') } }
    case 'probe-failed': {
      const detail = result.detail as { kind?: string; root?: string; admin?: string; reason?: string } | undefined
      const shape = detail === undefined || detail.kind !== 'reached'
        ? String(detail?.reason ?? 'network')
        : `root=${detail.root} admin=${detail.admin}`
      return { key: 'wizard.startFailedProbe', params: { detail: shape } }
    }
  }
}

const LIGHT_ORDER: readonly { key: 'wizard.verify.gateway' | 'wizard.verify.public' | 'wizard.verify.pairing'; light: keyof ReturnType<typeof deriveWizardLights> }[] = [
  { key: 'wizard.verify.gateway', light: 'gateway' },
  { key: 'wizard.verify.public', light: 'publicUrl' },
  { key: 'wizard.verify.pairing', light: 'pairing' },
]

const CLIENT_LIGHT_ORDER: readonly { key: 'wizard.client.lightCredential' | 'wizard.client.lightConnection' | 'wizard.client.lightSync'; light: keyof ReturnType<typeof deriveClientWizardLights> }[] = [
  { key: 'wizard.client.lightCredential', light: 'credential' },
  { key: 'wizard.client.lightConnection', light: 'connection' },
  { key: 'wizard.client.lightSync', light: 'sync' },
]

const LIGHT_LABEL: Record<LightState, 'wizard.light.pass' | 'wizard.light.pending' | 'wizard.light.fail'> = {
  pass: 'wizard.light.pass',
  pending: 'wizard.light.pending',
  fail: 'wizard.light.fail',
}

const STEP_ORDER: readonly WizardStep[] = ['pick', 'configure', 'verify']

const ROLE_OPTIONS = [
  ['host', 'wizard.role.host', 'wizard.role.hostDesc'],
  ['client', 'wizard.role.client', 'wizard.role.clientDesc'],
  ['peer', 'wizard.role.peer', 'wizard.role.peerDesc'],
] as const

const PEER_JOIN_RESUME = 'zr-wizard-peer-join-resume'

type PeerInlineView = 'choose' | 'self-hosted' | 'advanced'

type OverviewDegradedBanner =
  | { kind: 'none' }
  | {
      kind: 'degraded'
      reason: string
      retrying: boolean
      onRetry: () => void
    }

function renderExceptionDot(state: 'pass' | 'pending' | 'fail' | 'idle'): ReactNode {
  if (state === 'fail' || state === 'pending') {
    return <span className="zr-wizard-dot" data-state={state} />
  }
  return null
}

function setPeerLayerActive(element: HTMLElement | null, active: boolean): void {
  if (element !== null) element.inert = !active
}

function PeerPaneSwitch({ official, label, shortLabel, caption, active, disabled, onClick }: {
  official: boolean; label: string; shortLabel: string; caption?: string; active: boolean; disabled?: boolean; onClick: () => void
}) {
  return <button type="button" className="zr-wizard-peerStrip" data-active={active} ref={(element) => setPeerLayerActive(element, active)}
    aria-label={label} disabled={disabled} onClick={onClick}>
    <span className="zr-wizard-peerChevron" aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d={official ? 'M9 18l6-6-6-6' : 'M15 18l-6-6 6-6'} strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
    <span className="zr-wizard-peerStripLabel">{label}</span>
    <span className="zr-wizard-peerStripLabelShort">{shortLabel}</span>
    {(caption !== undefined || official) && <span className="zr-wizard-peerStripCaption">{caption ?? shortLabel}</span>}
  </button>
}

/** One network device's dot + path copy + tone: `pass` on the usable
 * paths, `fail` on a locally blocked identity, `pending` while offline. */
function peerDeviceDot(path: PeerDeviceView['path']): 'pass' | 'pending' | 'fail' {
  if (path === 'lan' || path === 'p2p' || path === 'relay') return 'pass'
  return path === 'mismatch' ? 'fail' : 'pending'
}

function peerDevicePathCopy(path: PeerDeviceView['path'], t: GatewayWizardProps['t']): string {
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

function peerStateCopy(
  state: string,
  t: GatewayWizardProps['t'],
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

function peerJoinFailCopy(code: string, t: GatewayWizardProps['t']): string {
  switch (code) {
    case 'invalid-invite': return t('wizard.peer.joinInvalid')
    case 'bad-adv-gateway': return t('wizard.peer.advancedBadGateway')
    case 'bad-adv-network-id': return t('wizard.peer.advancedBadNetworkId')
    case 'bad-adv-join-key': return t('wizard.peer.advancedBadJoinKey')
    case 'invalid-gateway': return t('wizard.peer.joinGatewayInvalid')
    case 'gateway-unreachable': return t('wizard.peer.joinGatewayUnreachable')
    case 'no-network': return t('wizard.peer.joinNoNetwork')
    case 'manual-disabled': return t('wizard.peer.joinManualDisabled')
    case 'select-network': return t('wizard.peer.selectNetworkHint')
    case 'credentials-required': return t('wizard.peer.joinCredentialsRequired')
    case 'auth-failed': return t('wizard.peer.joinAuthFailed')
    case 'selection-expired': return t('wizard.peer.joinSelectionExpired')
    case 'rate-limited': return t('wizard.peer.joinRateLimited')
    case 'official-gateway-use-oauth': return t('wizard.peer.officialBlockBody')
    default: return t('wizard.peer.joinFailed', { reason: code })
  }
}

const PATH_OPTIONS = [
  ['caddy', 'wizard.path.caddy', 'wizard.path.caddyDesc'],
  ['external', 'wizard.path.external', 'wizard.path.externalDesc'],
  ['cloudflared', 'wizard.path.cloudflared', 'wizard.path.cloudflaredDesc'],
  ['lan', 'wizard.path.lan', 'wizard.path.lanDesc'],
] as const

function claimFailCopy(code: string, retryAfterMs: number | undefined, t: GatewayWizardProps['t']): string {
  switch (code) {
    case 'invalid': return t('settings.client.failInvalid')
    case 'insecure-http': return t('settings.client.failInsecureHttp')
    case 'bad-code': return t('settings.client.failBadCode')
    case 'locked': {
      const minutes = Math.max(1, Math.ceil((retryAfterMs ?? 0) / 60000))
      return t('settings.client.failLocked', { minutes })
    }
    case 'unreachable': return t('settings.client.failUnreachable')
    case 'role-mismatch': return t('settings.client.failRoleMismatch')
    case 'limit-reached': return t('settings.client.failLimitReached')
    default: return t('settings.client.failUnexpected')
  }
}

/** The verdicts that will not recover on their own (MS-8): a pool row's dot
 * turns red on these, amber on everything else, green only when connected. */
const SERVER_DEAD_STATES: ReadonlySet<ClientServerView['state']> = new Set(['revoked', 'incompatible', 'invalid-url'])

function serverDotState(state: ClientServerView['state']): 'pass' | 'pending' | 'fail' {
  if (state === 'connected') return 'pass'
  return SERVER_DEAD_STATES.has(state) ? 'fail' : 'pending'
}

/**
 * One paired server's badge copy + tone (MS-8): the settings page's
 * per-server wording on the same keys, so the wizard's management modal and
 * the settings block cannot drift apart in what a state is CALLED.
 */
function serverBadgeCopy(server: ClientServerView, now: number, t: GatewayWizardProps['t']): { text: string; tone: 'live' | 'warn' | 'invalid' | undefined } {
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

export function GatewayWizard(props: GatewayWizardProps): ReactNode {
  const { t, config } = props

  const [modalOpen, setModalOpen] = useState(false)
  const { announce, announcer } = useAnnouncer()
  const [devicesModalOpen, setDevicesModalOpen] = useState(false)
  const [advancedModalOpen, setAdvancedModalOpen] = useState(false)
  const [step, setStep] = useState<WizardStep>('pick')
  const [wizardRole, setWizardRole] = useState<WizardRole>('host')
  const [path, setPath] = useState<WizardPath>('caddy')
  const [domain, setDomain] = useState('')
  const [httpsPort, setHttpsPort] = useState('443')
  const [cfToken, setCfToken] = useState('')
  const [serverUrl, setServerUrl] = useState('')
  const [hostName, setHostName] = useState('')
  const [autoShare, setAutoShare] = useState(true)
  const [allowRemoteEnvironments, setAllowRemoteEnvironments] = useState(false)
  const [allowRemoteEnvsBusy, setAllowRemoteEnvsBusy] = useState(false)
  const [allowRemoteWorkspaceManage, setAllowRemoteWorkspaceManage] = useState(true)
  const allowRemoteWorkspaceManageTouchedRef = useRef(false)
  const [hostWorkspaceRootsDraft, setHostWorkspaceRootsDraft] = useState('')
  const [hostWorkspaceRootsInvalid, setHostWorkspaceRootsInvalid] = useState(false)
  const hostWorkspaceRootsTouchedRef = useRef(false)
  const [showRemoteEnvironments, setShowRemoteEnvironments] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [formErrorSeq, setFormErrorSeq] = useState(0)
  const [savingConfig, setSavingConfig] = useState(false)
  const [hostSavedInSession, setHostSavedInSession] = useState(false)
  const [wizardStatus, setWizardStatus] = useState<WizardStatusBody | undefined>()
  const [gatewayReachable, setGatewayReachable] = useState(false)
  const [remoteStatus, setRemoteStatus] = useState<AdminStatusBody | {
    hosted: true
    peerOverview: AdminStatusBody['peerOverview']
  }>()
  const [statusFailed, setStatusFailed] = useState(false)
  const viaGateway = remoteStatus !== undefined
  const hosted = viaGateway && 'hosted' in remoteStatus
  const [allDevices, setAllDevices] = useState<readonly SettingsDeviceView[]>([])
  const [deviceBusy, setDeviceBusy] = useState(false)
  const [deviceError, setDeviceError] = useState(false)
  const [renamingDevice, setRenamingDevice] = useState<{ id: string; draft: string } | null>(null)
  const [pairTarget, setPairTarget] = useState<'web' | 'desktop-client'>('web')
  const [desktopPairing, setDesktopPairing] = useState<{ code: string; expiresAt: number } | undefined>()
  const [desktopPairBusy, setDesktopPairBusy] = useState(false)
  const [desktopPairFailed, setDesktopPairFailed] = useState(false)
  const desktopPairAction = useLatestAsyncAction([modalOpen, step, pairTarget, wizardRole])
  const clientUnpairAction = useLatestAsyncAction([modalOpen, step, pairTarget, wizardRole])
  const desktopCopy = useCopyFeedback({ resetMs: 1800, onCopied: () => announce(t('wizard.card.copied')) })
  const [hostedStatus, setHostedStatus] = useState<GatewayHostedStatus | null>(null)
  const [hostedGuidance, setHostedGuidance] = useState<HostedPwaGuidance | null>(null)
  const [hostedTicketModal, setHostedTicketModal] = useState<HostedSuccessTicket | null>(null)
  const [inlineHostedTicket, setInlineHostedTicket] = useState<HostedSuccessTicket | null>(null)
  const [hostedTicketBusy, setHostedTicketBusy] = useState(false)
  const [hostedTicketFailed, setHostedTicketFailed] = useState(false)
  const [inlineHostedTicketFailed, setInlineHostedTicketFailed] = useState(false)
  const inlineTicketSeqRef = useRef(0)
  const inlineMintScopeRef = useRef<string | null>(null)
  const prevInlineScopeRef = useRef<string | null>(null)
  const modalTicketSeqRef = useRef(0)
  const activeOAuthNetworkRef = useRef<string | null>(null)
  const [activeOAuthNetworkId, setActiveOAuthNetworkId] = useState<string | null>(null)
  const prevPeerNetworkIdRef = useRef<string | undefined>(undefined)
  const [advancedDetailsOpen, setAdvancedDetailsOpen] = useState(() => OFFICIAL_GATEWAY === '')
  const lanAutoVerifiedRef = useRef(false)
  const verifyOpSeqRef = useRef(0)
  const startVerificationRef = useRef<() => Promise<void>>(async () => {})
  const hostedUrlCopy = useCopyFeedback({ resetMs: 1800, onCopied: () => announce(t('wizard.card.copied')) })
  const hostedTicketCopy = useCopyFeedback({ resetMs: 1800, onCopied: () => announce(t('wizard.card.copied')) })
  const [hostedWebPair, setHostedWebPair] = useState<{ code: string; expiresAt: number } | null>(null)
  const [hostedWebPairBusy, setHostedWebPairBusy] = useState(false)
  const [hostedWebPairFailed, setHostedWebPairFailed] = useState(false)
  const hostedWebPairSeqRef = useRef(0)
  const hostedOverviewErrorSeqRef = useRef(0)
  const hostedWebPairCopy = useCopyFeedback({ resetMs: 1800, onCopied: () => announce(t('wizard.card.copied')) })
  const [hostedAutoApproveBusy, setHostedAutoApproveBusy] = useState(false)
  const [hostedActionBusyId, setHostedActionBusyId] = useState<string | null>(null)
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
  const [startResult, setStartResult] = useState<WizardVerifyStart | undefined>()
  const [activePairing, setActivePairing] = useState<ActiveVerifyPairing | null>(null)
  const [probingUrl, setProbingUrl] = useState(false)
  const [webPairRequested, setWebPairRequested] = useState(false)
  const [poll, setPoll] = useState<WizardVerifyPoll | undefined>()
  const [notWired, setNotWired] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [card, setCard] = useState<'proxy' | 'token' | 'migrate' | 'portforward' | undefined>()
  const [tokenNotice, setTokenNotice] = useState<'saved' | 'failed' | undefined>()
  const [caddyState, setCaddyState] = useState<CaddyState | undefined>()
  const [caddyBusy, setCaddyBusy] = useState(false)
  const [caddyStartError, setCaddyStartError] = useState<ReturnType<typeof caddyFailureCopy> | undefined>()
  const [tunnelState, setTunnelState] = useState<CaddyState | undefined>()
  const [tunnelBusy, setTunnelBusy] = useState(false)
  const [tunnelResult, setTunnelResult] = useState<TunnelSetupWire | undefined>()
  const [tunnelCheck, setTunnelCheck] = useState<TunnelCheckWire | undefined>()
  const [adoptTunnelId, setAdoptTunnelId] = useState<string | undefined>()
  const [probedRole, setProbedRole] = useState<'host' | 'client' | 'peer' | null>(null)
  const [peerView, setPeerView] = useState<PeerStatusView | undefined>()
  const peerViewRef = useRef<PeerStatusView | undefined>(peerView)
  peerViewRef.current = peerView
  const [peerStatusFailed, setPeerStatusFailed] = useState(false)
  const [peerRefreshing, setPeerRefreshing] = useState(false)
  const [clientStatusFailed, setClientStatusFailed] = useState(false)
  const [hostRefreshing, setHostRefreshing] = useState(false)
  const [peerDismissBusy, setPeerDismissBusy] = useState(false)
  const [telemetryPreview, setTelemetryPreview] = useState<TelemetryPreviewBody | null>(null)
  const [telemetryViaBlocked, setTelemetryViaBlocked] = useState(false)
  const [telemetryModalSaveError, setTelemetryModalSaveError] = useState<'saveFailed' | 'rowSyncFailed' | null>(null)
  const flowIdRef = useRef<string | null>(null)
  if (flowIdRef.current === null) {
    const bytes = new Uint8Array(8)
    if (typeof globalThis.crypto?.getRandomValues === 'function') {
      globalThis.crypto.getRandomValues(bytes)
    } else {
      for (let i = 0; i < 8; i += 1) bytes[i] = Math.floor(Math.random() * 256)
    }
    flowIdRef.current = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  }
  const emitSetupStep = useCallback((stepInput: {
    role?: 'host' | 'client' | 'peer'
    path: 'official_oauth' | 'self_hosted_invite' | 'caddy' | 'cloudflared' | 'external' | 'lan' | 'desktop_pair'
    stage:
      | 'role_picked'
      | 'oauth_started'
      | 'oauth_completed'
      | 'invite_entered'
      | 'caddy_setup'
      | 'cf_setup'
      | 'verify_started'
      | 'verify_completed'
      | 'device_paired'
      | 'setup_completed'
    outcome: 'enter' | 'ok' | 'fail' | 'cancel'
    errorCode?: string
    durationBucket?: 'lt1s' | '1-5s' | '5-30s' | '30-120s' | 'gt120s'
  }): void => {
    const flowId = flowIdRef.current
    if (flowId === null) return
    void fetch(CLIENT_TELEMETRY_STEP_ROUTE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flowId, surface: 'web_wizard', ...stepInput }),
    }).catch(() => {})
  }, [])
  const refreshTelemetryPreview = useCallback(async (): Promise<TelemetryPreviewBody | null> => {
    try {
      const response = await fetch(CLIENT_TELEMETRY_PREVIEW_ROUTE)
      if (response.status === 403) {
        setTelemetryViaBlocked(true)
        return null
      }
      if (!response.ok) return null
      const body = (await response.json().catch(() => null)) as TelemetryPreviewBody | null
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
  const [peerJoin, setPeerJoin] = useState<PeerJoinConfig>(() => emptyPeerJoin('invite'))
  const peerJoinMode = peerJoin.mode
  const [peerInlineView, setPeerInlineView] = useState<PeerInlineView>('choose')
  const peerSelfHosted = peerInlineView !== 'choose'
  const selfHostedAdvancedOpen = peerInlineView === 'advanced'
  const setPeerSelfHosted = useCallback((selfHosted: boolean): void => {
    setPeerInlineView(selfHosted ? 'self-hosted' : 'choose')
  }, [])
  const [peerResumeToSelect, setPeerResumeToSelect] = useState(false)
  const [peerOAuthGeneration, setPeerOAuthGeneration] = useState(0)
  const [peerStep, setPeerStep] = useState(0)
  const [peerOAuthUi, setPeerOAuthUi] = useState<PeerOAuthFooterState>({ stage: 'input', busy: false, canJoin: false, selectedName: '', transientError: false })
  const peerOAuthActionsRef = useRef<PeerOAuthActions | null>(null)
  const hasOfficialGateway = OFFICIAL_GATEWAY !== ''
  const showSelfHosted = !hasOfficialGateway || peerSelfHosted
  const [peerGatewayUrl, setPeerGatewayUrl] = useState('')
  const [peerGatewayEmail, setPeerGatewayEmail] = useState('')
  const [peerGatewayPassword, setPeerGatewayPassword] = useState('')
  const [peerSelectionToken, setPeerSelectionToken] = useState('')
  const [peerLeaveNote, setPeerLeaveNote] = useState<string | undefined>()
  const [peerCandidateNetworks, setPeerCandidateNetworks] = useState<readonly { id: string; name: string }[]>([])
  const [peerSelectedNetId, setPeerSelectedNetId] = useState('')
  const [peerBusy, setPeerBusy] = useState(false)
  const [peerFail, setPeerFail] = useState<string | null>(null)
  const peerCloseLocked = peerBusy
    || ((wizardRole === 'peer' && !showSelfHosted)
      && (peerOAuthUi.busy || peerOAuthUi.stage === 'authorize' || peerOAuthUi.stage === 'joining'))
  const [peerNotice, setPeerNotice] = useState<'trustOk' | undefined>()
  const [peerBusyNode, setPeerBusyNode] = useState<string | null>(null)
  const [peerActionFailed, setPeerActionFailed] = useState(false)
  const [peerDevicesModalOpen, setPeerDevicesModalOpen] = useState(false)
  const [renamingSelfDraft, setRenamingSelfDraft] = useState<string | null>(null)
  const [renamingSelfBusy, setRenamingSelfBusy] = useState(false)
  const [bridgeRows, setBridgeRows] = useState<readonly AdminBridgeRowView[]>([])
  const [bridgeBusyPlugin, setBridgeBusyPlugin] = useState<string | null>(null)
  const [adminFields, setAdminFields] = useState<Partial<Record<SettingsFieldName, SettingsFieldView>> | undefined>()
  const [clientHideInactive, setClientHideInactive] = useState<boolean | undefined>()
  const [advBusyField, setAdvBusyField] = useState<string | null>(null)
  const [advOverrides, setAdvOverrides] = useState<Partial<Record<SettingsFieldName, unknown>>>({})
  const [idleHoursDraft, setIdleHoursDraft] = useState('48')
  const [idleHoursInvalid, setIdleHoursInvalid] = useState(false)
  const [pushDebounceDraft, setPushDebounceDraft] = useState('15000')
  const [pushDebounceInvalid, setPushDebounceInvalid] = useState(false)
  const [workspaceRootsDraft, setWorkspaceRootsDraft] = useState('')
  const [workspaceRootsInvalid, setWorkspaceRootsInvalid] = useState(false)
  // The role-keep flag. The phone-PWA flows run under
  // wizardRole 'host' — when the user entered them from a PEER surface the
  // channel saves must write `role: 'peer'` (targetHostSaveRole), or the
  // machine leaves its virtual network. A deliberate pick of host on the
  // role cards clears it.
  const [keepPeerRole, setKeepPeerRole] = useState(false)

  const selectPath = useCallback((nextPath: WizardPath): void => {
    setFormError(null)
    setPath((prev) => {
      if (prev !== nextPath) {
        setCaddyStartError(undefined)
        setTunnelResult(undefined)
        setTunnelCheck(undefined)
        setAdoptTunnelId(undefined)
        setStartResult(undefined)
        setActivePairing(null)
        setPoll(undefined)
        setWebPairRequested(false)
      }
      return nextPath
    })
  }, [])

  const webDeviceCount = useMemo(() => allDevices.filter((d) => d.role === 'web').length, [allDevices])
  const desktopDevices = useMemo(() => allDevices.filter((d) => d.role === 'desktop-client'), [allDevices])

  const [clientDeviceName, setClientDeviceName] = useState('')
  const [clientServerUrl, setClientServerUrl] = useState('')
  const [clientPairCode, setClientPairCode] = useState('')
  const [clientClaimBusy, setClientClaimBusy] = useState(false)
  const [clientClaimFail, setClientClaimFail] = useState<{ code: string; retryAfterMs?: number } | null>(null)
  const [clientView, setClientView] = useState<ClientConnectionView | undefined>()
  const [clientRefreshing, setClientRefreshing] = useState(false)
  const [clientUnpairBusy, setClientUnpairBusy] = useState(false)
  const [clientUnpairFailed, setClientUnpairFailed] = useState(false)
  const [serversModalOpen, setServersModalOpen] = useState(false)
  const [activeClientEntryId, setActiveClientEntryId] = useState<string | undefined>()
  const [serverBusyEntry, setServerBusyEntry] = useState<string | null>(null)
  const [serverActionFailed, setServerActionFailed] = useState(false)

  const roleSnapshot = useSyncExternalStore(
    useCallback((cb: () => void) => config.subscribe(cb), [config]),
    () => config.getSnapshot(),
  )
  const savedClient = config.savedRoleIsClient()
  const savedPeer = config.savedRoleIsPeer()
  const effectiveClient = savedClient || (probedRole === 'client' && !config.rowRoleKnown())
  const effectivePeer = hosted || remoteStatus?.config?.values?.role === 'peer' || savedPeer || (probedRole === 'peer' && !config.rowRoleKnown())

  useEffect(() => {
    if (config.rowRoleKnown()) return
    let cancelled = false
    fetch(CLIENT_CONFIG_ROUTE)
      .then((response) => (response.ok ? response.json() : undefined))
      .then((body: { role?: unknown } | undefined) => {
        if (cancelled) return
        setProbedRole(body?.role === 'client' ? 'client' : body?.role === 'peer' ? 'peer' : 'host')
      })
      .catch(() => {
        if (!cancelled) setProbedRole('host')
      })
    return () => { cancelled = true }
  }, [config, roleSnapshot])

  const rowSeededRef = useRef(false)
  useEffect(() => {
    if (rowSeededRef.current || roleSnapshot.scopeStatus === 'loading') return
    if (!config.rowRoleKnown() && probedRole === null) return
    rowSeededRef.current = true
    const rowName = typeof config.rowValue('serverName') === 'string' ? (config.rowValue('serverName') as string) : ''
    const rowAutoShare = config.rowValue('autoShareNewSessions')
    const rowAllowRemoteEnvs = config.rowValue('allowRemoteEnvironments')
    const rowClientUrl = typeof config.rowValue('serverUrl') === 'string' ? (config.rowValue('serverUrl') as string) : ''
    if (rowName !== '') {
      setHostName(rowName)
      setClientDeviceName(rowName)
    }
    if (typeof rowAutoShare === 'boolean') setAutoShare(rowAutoShare)
    if (typeof rowAllowRemoteEnvs === 'boolean') setAllowRemoteEnvironments(rowAllowRemoteEnvs)
    if (rowClientUrl !== '') setClientServerUrl(rowClientUrl)
    if (effectiveClient) {
      setWizardRole('client')
      setStep(roleSnapshot.deviceToken.configured || rowClientUrl !== '' ? 'verify' : 'configure')
    } else if (effectivePeer) {
      setWizardRole('peer')
    } else {
      setWizardRole('host')
    }
  }, [roleSnapshot, probedRole, effectiveClient, effectivePeer, config])

  useEffect(() => {
    if (roleSnapshot.scopeStatus === 'loading' || modalOpen || allowRemoteEnvsBusy) return
    const rowAllowRemoteEnvs = config.rowValue('allowRemoteEnvironments')
    if (typeof rowAllowRemoteEnvs === 'boolean') setAllowRemoteEnvironments(rowAllowRemoteEnvs)
  }, [roleSnapshot, modalOpen, allowRemoteEnvsBusy, config])

  const effectiveAllowRemoteWsManage = adminFields?.allowRemoteWorkspaceManage?.locked === true
    && typeof adminFields.allowRemoteWorkspaceManage.value === 'boolean'
    ? adminFields.allowRemoteWorkspaceManage.value
    : typeof config.rowValue('allowRemoteWorkspaceManage') === 'boolean'
      ? (config.rowValue('allowRemoteWorkspaceManage') as boolean)
      : typeof adminFields?.allowRemoteWorkspaceManage?.value === 'boolean'
        ? adminFields.allowRemoteWorkspaceManage.value
        : undefined
  const effectiveHostWorkspaceRoots = adminFields?.remoteWorkspaceRoots?.locked === true
    && isValidWorkspaceRootsValue(adminFields.remoteWorkspaceRoots.value)
    ? adminFields.remoteWorkspaceRoots.value
    : isValidWorkspaceRootsValue(config.rowValue('remoteWorkspaceRoots'))
      ? config.rowValue('remoteWorkspaceRoots')
      : isValidWorkspaceRootsValue(adminFields?.remoteWorkspaceRoots?.value)
        ? adminFields.remoteWorkspaceRoots.value
        : undefined
  const effectiveHostWorkspaceRootsArray = normalizeWorkspaceRootsArray(effectiveHostWorkspaceRoots)
  const effectiveHostWorkspaceRootsText = effectiveHostWorkspaceRoots !== undefined
    ? WORKSPACE_ROOTS_FIELD_SPEC.format(effectiveHostWorkspaceRootsArray)
    : ''

  useEffect(() => {
    if (allowRemoteWorkspaceManageTouchedRef.current || savingConfig || advBusyField === 'allowRemoteWorkspaceManage') return
    if (effectiveAllowRemoteWsManage !== undefined) {
      setAllowRemoteWorkspaceManage(effectiveAllowRemoteWsManage)
    }
  }, [effectiveAllowRemoteWsManage, modalOpen, savingConfig, advBusyField])

  useEffect(() => {
    if (hostWorkspaceRootsTouchedRef.current || savingConfig || advBusyField === 'remoteWorkspaceRoots') return
    setHostWorkspaceRootsDraft(effectiveHostWorkspaceRootsText)
    setHostWorkspaceRootsInvalid(false)
  }, [effectiveHostWorkspaceRootsText, modalOpen, savingConfig, advBusyField])

  const clientTicketRef = useRef(0)
  const clientManualCountRef = useRef(0)
  const loadClientStatus = useCallback(async (options?: { manual?: boolean; signal?: AbortSignal }): Promise<void> => {
    const manual = options?.manual === true
    const mine = ++clientTicketRef.current
    if (manual) {
      clientManualCountRef.current += 1
      setClientRefreshing(true)
    }
    try {
      const response = await fetch(CLIENT_STATUS_ROUTE, { signal: options?.signal ?? null })
      if (response.ok) {
        const body = (await response.json()) as ClientStatusBody
        if (!options?.signal?.aborted && mine === clientTicketRef.current) {
          setClientStatusFailed(false)
          setClientView(deriveClientStatusView(body))
        }
      } else if (!options?.signal?.aborted && mine === clientTicketRef.current) {
        setClientStatusFailed(true)
      }
    } catch {
      if (!options?.signal?.aborted && mine === clientTicketRef.current) {
        setClientStatusFailed(true)
      }
    } finally {
      if (manual) {
        clientManualCountRef.current = Math.max(0, clientManualCountRef.current - 1)
        if (clientManualCountRef.current === 0) setClientRefreshing(false)
      }
    }
  }, [])

  // The peer node's status poll — same shape as the client's, against
  // the peer status route. A non-peer row answers 503; the view then stays
  // undefined and the overview renders the not-joined copy.
  const peerTicketRef = useRef(0)
  const peerManualCountRef = useRef(0)
  const loadPeerStatus = useCallback(async (options?: { manual?: boolean; signal?: AbortSignal }): Promise<void> => {
    const manual = options?.manual === true
    const mine = ++peerTicketRef.current
    if (manual) {
      peerManualCountRef.current += 1
      setPeerRefreshing(true)
    }
    try {
      const response = await fetch(CLIENT_PEER_STATUS_ROUTE, { signal: options?.signal ?? null })
      if (response.ok) {
        const body = await response.json()
        if (!options?.signal?.aborted && mine === peerTicketRef.current) {
          setPeerStatusFailed(false)
          setPeerView(derivePeerStatusView(body))
        }
      } else if (!options?.signal?.aborted && mine === peerTicketRef.current) {
        setPeerStatusFailed(true)
      }
    } catch {
      if (!options?.signal?.aborted && mine === peerTicketRef.current) {
        setPeerStatusFailed(true)
      }
    } finally {
      if (manual) {
        peerManualCountRef.current = Math.max(0, peerManualCountRef.current - 1)
        if (peerManualCountRef.current === 0) setPeerRefreshing(false)
      }
    }
  }, [])

  useEffect(() => {
    if (modalOpen) return
    inlineTicketSeqRef.current += 1
    activeOAuthNetworkRef.current = null
    setActiveOAuthNetworkId(null)
    setInlineHostedTicket(null)
    setInlineHostedTicketFailed(false)
    setDesktopPairBusy(false)
    setDesktopPairFailed(false)
    desktopCopy.reset()
    setClientUnpairBusy(false)
    setClientUnpairFailed(false)
    setPeerInlineView('choose')
    setPeerStep(0)
    setPeerJoin(emptyPeerJoin('invite'))
    setPeerOAuthUi({ stage: 'input', busy: false, canJoin: false, selectedName: '', transientError: false })
    setPeerGatewayPassword('')
    setPeerSelectionToken('')
    setPeerCandidateNetworks([])
    setPeerSelectedNetId('')
  }, [modalOpen, desktopCopy.reset])

  useEffect(() => {
    setInlineHostedTicketFailed(false)
    setDesktopPairBusy(false)
    setDesktopPairFailed(false)
    desktopCopy.reset()
    setClientUnpairBusy(false)
    setClientUnpairFailed(false)
  }, [step, pairTarget, wizardRole, desktopCopy.reset])

  useEffect(() => {
    if (!effectivePeer) return
    try {
      const mode = sessionStorage.getItem(PEER_JOIN_RESUME)
      sessionStorage.removeItem(PEER_JOIN_RESUME)
      if (mode !== 'gateway' && mode !== 'invite' && mode !== 'advanced') return
      setPeerJoin(emptyPeerJoin(mode))
      setPeerSelfHosted(true)
      setWizardRole('peer')
      setStep('verify')
      setModalOpen(true)
    } catch {}
  }, [effectivePeer])

  const preparePeerRole = async (): Promise<void> => {
    const trimmedName = hostName.trim()
    const currentRowName = typeof config.rowValue('serverName') === 'string' ? (config.rowValue('serverName') as string).trim() : ''
    if (!effectivePeer) {
      await props.saveRowFields({ role: 'peer', ...(trimmedName !== '' ? { serverName: trimmedName } : {}) })
      for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 350))
        try {
          const probe = await fetch(CLIENT_PEER_STATUS_ROUTE)
          if (probe.ok) {
            setProbedRole('peer')
            break
          }
        } catch {}
      }
      notifyOnboardingRefresh()
    } else if (trimmedName !== '' && trimmedName !== currentRowName) {
      await props.saveRowFields({ serverName: trimmedName })
    }
  }

  const runPeerReprobe = async (): Promise<void> => {
    try {
      await fetch(CLIENT_PEER_REPROBE_ROUTE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      await loadPeerStatus()
    } catch {
    }
  }

  const runPeerSelectRelay = async (relayId: string | null): Promise<void> => {
    try {
      await fetch(CLIENT_PEER_REPROBE_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferredRelayId: relayId }),
      })
      await loadPeerStatus()
    } catch {
    }
  }

  const prevOAuthStageRef = useRef<PeerOAuthFooterState['stage']>('input')
  useEffect(() => {
    const prev = prevOAuthStageRef.current
    const cur = peerOAuthUi.stage
    if (prev === cur) return
    prevOAuthStageRef.current = cur
    if (cur === 'authorize') {
      emitSetupStep({ role: 'peer', path: 'official_oauth', stage: 'oauth_started', outcome: 'enter' })
    } else if (cur === 'select') {
      emitSetupStep({ role: 'peer', path: 'official_oauth', stage: 'oauth_completed', outcome: 'ok' })
    } else if (cur === 'online') {
      emitSetupStep({ role: 'peer', path: 'official_oauth', stage: 'setup_completed', outcome: 'ok' })
    }
  }, [peerOAuthUi.stage, emitSetupStep])

  const runPeerJoin = async (): Promise<void> => {
    setFormError(null)
    setPeerFail(null)
    setWizardRole('peer')
    emitSetupStep({ role: 'peer', path: 'self_hosted_invite', stage: 'invite_entered', outcome: 'enter' })
    const usingSelectionStep = peerJoinMode === 'gateway' && peerSelectionToken !== '' && peerSelectedNetId !== ''
    const rawInput = peerGatewayUrl.trim()
    const advancedError = validatePeerJoin(peerJoin)
    if (advancedError !== null) {
      setPeerFail(advancedError)
      return
    }
    if (peerJoinMode === 'gateway' && !usingSelectionStep && rawInput === '') {
      setPeerFail('invalid-gateway')
      return
    } else if (peerJoinMode === 'gateway' && !usingSelectionStep && (peerGatewayEmail.trim() === '' || peerGatewayPassword === '')) {
      setPeerFail('credentials-required')
      return
    }
    setPeerBusy(true)
    const wasEffectivePeer = effectivePeer
    try {
      try { await preparePeerRole() } catch {}
      const payload = peerJoin.mode !== 'gateway' ? peerJoin
        : usingSelectionStep
          ? { selectionToken: peerSelectionToken, networkId: peerSelectedNetId }
          : { gatewayUrl: rawInput, email: peerGatewayEmail.trim(), password: peerGatewayPassword }
      const response = await fetch(CLIENT_PEER_JOIN_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean
        error?: { code?: string }
        selectionToken?: string
        networks?: Array<{ id: string; name: string }>
      }
      if (response.ok && body.ok === true) {
        emitSetupStep({ role: 'peer', path: 'self_hosted_invite', stage: 'device_paired', outcome: 'ok' })
        setPeerInlineView('self-hosted')
        setPeerJoin(emptyPeerJoin('invite'))
        setPeerGatewayPassword('')
        setPeerSelectionToken('')
        setPeerCandidateNetworks([])
        setPeerSelectedNetId('')
        setPeerLeaveNote(undefined)
        if (!wasEffectivePeer) {
          // First peer activation: the row just reloaded under the page, and
          // its resident global streams opened unwrapped — the same UX-1
          // reload the client pairing applies (peer installs the intercept
          // half too).
          await awaitClientStatusReady()
          try {
            sessionStorage.setItem(PEER_JOIN_RESUME, peerJoinMode)
          } catch {}
          window.location.reload()
          return
        }
        setPeerView(undefined)
        setStep('verify')
        await loadPeerStatus()
        notifyOnboardingRefresh()
      } else if (peerJoinMode === 'gateway' && body?.error?.code === 'select-network' && Array.isArray(body.networks) && body.networks.length > 0) {
        setPeerGatewayPassword('')
        setPeerSelectionToken(typeof body.selectionToken === 'string' ? body.selectionToken : '')
        setPeerCandidateNetworks(body.networks)
        setPeerSelectedNetId(body.networks[0]?.id ?? '')
        setPeerFail(null)
      } else {
        const errCode = body?.error?.code ?? 'unexpected'
        if (errCode === 'selection-expired') {
          setPeerSelectionToken('')
          setPeerCandidateNetworks([])
          setPeerSelectedNetId('')
        }
        setPeerFail(errCode === 'invalid-invite' && peerJoinMode === 'gateway' ? 'invalid-gateway' : errCode)
        emitSetupStep({
          role: 'peer',
          path: 'self_hosted_invite',
          stage: 'device_paired',
          outcome: 'fail',
          errorCode: errCode.includes('timeout') ? 'timeout' : 'unknown',
        })
      }
    } catch {
      setPeerFail('unexpected')
      emitSetupStep({ role: 'peer', path: 'self_hosted_invite', stage: 'device_paired', outcome: 'fail', errorCode: 'network_error' })
    } finally {
      setPeerBusy(false)
    }
  }

  const runPeerLeave = async (expectedNetworkId?: string): Promise<boolean> => {
    setPeerActionFailed(false)
    try {
      const normalizedExpected = typeof expectedNetworkId === 'string' && expectedNetworkId.trim() !== ''
        ? expectedNetworkId.trim()
        : undefined
      const response = await fetch(CLIENT_PEER_LEAVE_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(normalizedExpected !== undefined ? { expectedNetworkId: normalizedExpected } : {}),
      })
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; gatewaySynced?: boolean }
      const ok = response.ok && body.ok === true
      setPeerActionFailed(!ok)
      if (ok) {
        setPeerLeaveNote(body.gatewaySynced === false ? t('wizard.peer.leaveOfflineNote') : undefined)
      }
      await loadPeerStatus()
      return ok
    } catch {
      setPeerActionFailed(true)
      return false
    }
  }

  const confirmPeerLeave = (options?: { closeModalOnSuccess?: boolean }): void => {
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
      void runPeerLeave(targetNetworkId).then((ok) => {
        if (ok && options?.closeModalOnSuccess === true) {
          setModalOpen(false)
        }
      })
    })
  }

  const dismissPeerRevoked = async (): Promise<void> => {
    setPeerActionFailed(false)
    setPeerDismissBusy(true)
    try {
      const response = await fetch(CLIENT_PEER_DISMISS_REVOKED_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean }
      if (!response.ok || body.ok !== true) setPeerActionFailed(true)
      await loadPeerStatus()
    } catch {
      setPeerActionFailed(true)
    } finally {
      setPeerDismissBusy(false)
    }
  }

  const runPeerNodeAction = async (route: string, nodeId: string, payload: Record<string, unknown>): Promise<void> => {
    setPeerBusyNode(nodeId)
    setPeerActionFailed(false)
    setPeerNotice(undefined)
    try {
      const response = await fetch(route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean }
      if (!response.ok || body.ok !== true) setPeerActionFailed(true)
      if (route === CLIENT_PEER_TRUST_ROUTE && response.ok && body.ok === true) setPeerNotice('trustOk')
    } catch {
      setPeerActionFailed(true)
    } finally {
      setPeerBusyNode(null)
    }
    await loadPeerStatus()
  }

  const hostTicketRef = useRef(0)
  const loadHostStatus = useCallback(async (options?: { signal: AbortSignal }): Promise<void> => {
    const mine = ++hostTicketRef.current
    try {
      const [wizardResponse, adminResponse, bridgeResponse] = await Promise.all([
        viaGateway ? undefined : fetch(WIZARD_STATUS_ROUTE, options).catch(() => undefined),
        hosted ? undefined : fetch(ADMIN_STATUS_ROUTE, options),
        viaGateway ? undefined : fetch(ADMIN_PLUGIN_BRIDGE_ROUTE, options).catch(() => undefined),
      ])
      // Hosted HTTP and WebRTC both deny admin routes. After that explicit
      // verdict, poll only the authenticated, read-only peer summary.
      if (hosted || (adminResponse?.status === 403 && (await adminResponse.json())?.reason === 'hosted-forbidden')) {
        const summary = await fetch(REMOTE_STATUS_ROUTE, options)
          .then(response => response.ok ? response.json() : undefined)
          .catch(() => undefined)
        if (options?.signal.aborted || mine !== hostTicketRef.current) return
        const connected = summary?.peerMode === true
        setStatusFailed(!connected)
        setRemoteStatus({ hosted: true, peerOverview: connected ? summary.peerOverview : undefined })
        return
      }
      if (wizardResponse?.ok) {
        const body = (await wizardResponse.json()) as WizardStatusBody
        if (!options?.signal.aborted && mine === hostTicketRef.current && body?.ok === true) setWizardStatus(body)
      }
      const body = adminResponse?.ok ? (await adminResponse.json()) as AdminStatusBody : undefined
      if (!options?.signal.aborted && mine === hostTicketRef.current) {
        setShowRemoteEnvironments(shouldShowRemoteEnvironments(body))
        setStatusFailed(body?.ok !== true)
        if (body?.ok === true) {
          setGatewayReachable(body.gatewayReachable === true)
          setRemoteStatus(body.viaGateway === true ? body : undefined)
          setHostedStatus(body.gateway?.hosted ?? null)
          setHostedGuidance(body.hostedGuidance ?? null)
          const derived = deriveSettingsView(body, { now: Date.now() })
          if (body.config !== undefined) setAdminFields(derived.fields)
          setAllDevices(derived.devices)
          if (derived.pairing?.role === 'desktop-client' && typeof body.gateway?.pairing?.expiresAt === 'number') {
            setDesktopPairing({ code: derived.pairing.code, expiresAt: body.gateway.pairing.expiresAt })
          }
        }
      }
      if (bridgeResponse?.ok === true) {
        const body = (await bridgeResponse.json().catch(() => undefined)) as { value?: { plugins?: unknown } } | undefined
        if (!options?.signal.aborted && mine === hostTicketRef.current && Array.isArray(body?.value?.plugins)) {
          const parsed: AdminBridgeRowView[] = []
          for (const item of body.value.plugins) {
            const row = readAdminBridgeRow(item)
            if (row !== undefined) parsed.push(row)
          }
          setBridgeRows(parsed)
        }
      }
    } catch {
      if (!options?.signal.aborted && mine === hostTicketRef.current) {
        setShowRemoteEnvironments(false)
        setStatusFailed(true)
      }
    }
  }, [viaGateway, hosted])

  const refreshPeerOverview = useCallback(async (): Promise<void> => {
    if (viaGateway) {
      setPeerRefreshing(true)
      try { await loadHostStatus() } finally { setPeerRefreshing(false) }
      return
    }
    await Promise.all([loadPeerStatus({ manual: true }), loadHostStatus()])
  }, [viaGateway, loadPeerStatus, loadHostStatus])

  const refreshHostOverview = useCallback(async (): Promise<void> => {
    setHostRefreshing(true)
    try { await loadHostStatus() } finally { setHostRefreshing(false) }
  }, [loadHostStatus])

  const saveSelfDeviceName = async (draft: string): Promise<void> => {
    const trimmed = draft.trim()
    setRenamingSelfBusy(true)
    try {
      await props.saveRowFields(
        trimmed !== '' ? { serverName: trimmed } : {},
        trimmed === '' ? { unset: ['serverName'] } : undefined,
      )
      setHostName(trimmed)
      setClientDeviceName(trimmed)
      setRenamingSelfDraft(null)
      await loadPeerStatus()
    } catch {
    } finally {
      setRenamingSelfBusy(false)
    }
  }

  const toggleWizardPluginConsent = async (plugin: string, allow: boolean): Promise<void> => {
    setBridgeBusyPlugin(plugin)
    const prevRows = bridgeRows
    setBridgeRows((rows) => rows.map((row) => (row.plugin === plugin ? { ...row, consent: allow } : row)))
    try {
      let current: Record<string, boolean> = {}
      const raw = config.rowValue('pluginBridgeConsent') ?? adminFields?.pluginBridgeConsent?.value
      if (typeof raw === 'string' && raw.trim() !== '') {
        try {
          const parsed: unknown = JSON.parse(raw)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            current = parsed as Record<string, boolean>
          }
        } catch {}
      } else if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
        current = raw as Record<string, boolean>
      }
      const next = togglePluginConsent(current, plugin, allow)
      await props.saveRowFields({ pluginBridgeConsent: next })
      await loadHostStatus()
    } catch {
      setBridgeRows(prevRows)
    } finally {
      setBridgeBusyPlugin(null)
    }
  }

  // Poll the role's own status route: client status on a client, the peer
  // node's network status on a peer — PLUS the host wizard + admin
  // routes, because a peer's lower PWA section renders the gateway /
  // ingress / device facts from exactly those; the host wizard +
  // admin routes otherwise.
  const checkingPeerResult = modalOpen && step === 'verify' && wizardRole === 'peer'
  const pollActivePeerHosted = effectivePeer || (modalOpen && wizardRole === 'peer' && (peerStep > 0 || step === 'verify'))
  const peerStatusPollActive = (!effectiveClient && effectivePeer && !viaGateway) || checkingPeerResult
  const peerStatusIntervalMs = checkingPeerResult ? 2000 : 5000
  const hostStatusPollActive = (!effectiveClient && !effectivePeer) || pollActivePeerHosted
  const hostStatusIntervalMs = pollActivePeerHosted && hostedStatus?.enabled === true ? 2500 : 5000

  useVisibilityPolling(loadClientStatus, 5000, {
    enabled: effectiveClient,
    immediate: true,
  })
  useVisibilityPolling(loadPeerStatus, peerStatusIntervalMs, {
    enabled: peerStatusPollActive,
    immediate: true,
  })
  useVisibilityPolling(loadHostStatus, hostStatusIntervalMs, {
    enabled: hostStatusPollActive,
    scope: hosted ? 'hosted' : viaGateway ? 'gateway' : effectivePeer ? 'peer' : 'host',
  })

  const runDeviceAction = async (payload: Record<string, unknown>): Promise<void> => {
    setDeviceBusy(true)
    setDeviceError(false)
    try {
      const response = await fetch(ADMIN_ACTION_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean }
      if (response.ok && body.ok === true) {
        await loadHostStatus()
      } else {
        setDeviceError(true)
      }
    } catch {
      setDeviceError(true)
    } finally {
      setDeviceBusy(false)
    }
  }

  // Presence of the hosted ticket dialog is one condition, read by both the
  // focus trap and the dialog's render gate. A ticket that expires, or whose
  // ready URL no longer matches its network, unmounts the dialog, so the trap
  // must leave the stack in the same commit instead of holding its top slot
  // and swallowing Tab/Escape for the dialogs underneath.
  const hostedStatusNetworkId = hostedStatus === null
    ? null
    : (hostedStatus.networkId === undefined ? undefined : hostedStatus.networkId)
  const overviewPeerNetworkId: string | null | undefined = viaGateway || peerView === undefined
    ? undefined
    : (peerView.configured === true && typeof peerView.networkId === 'string' && peerView.networkId !== ''
        ? peerView.networkId
        : null)
  const hostedPresentation = resolveHostedPwaPresentation({
    role: effectivePeer ? 'peer' : 'host',
    hostedStatus,
    hostedGuidance,
    peerNetworkId: activeOAuthNetworkId ?? overviewPeerNetworkId,
  })
  const hostedOverviewReady = !effectivePeer
    || hostedStatusNetworkId === undefined
    || overviewPeerNetworkId === undefined
    || (overviewPeerNetworkId !== null && hostedStatusNetworkId === overviewPeerNetworkId)
  const overviewReadyUrl = hostedOverviewReady ? hostedPresentation.readyUrl : null
  const inlineHostedScopeKey = hostedPresentation.readyUrl === null
    ? null
    : `${activeOAuthNetworkId ?? peerView?.networkId ?? ''}|${hostedStatus?.networkId ?? ''}|${hostedStatus?.routeId ?? ''}|${hostedPresentation.readyUrl}`
  const liveInlineScopeRef = useRef<string | null>(inlineHostedScopeKey)
  liveInlineScopeRef.current = inlineHostedScopeKey
  const higherOverlayOpen = card !== undefined || (modalOpen && selfHostedAdvancedOpen)
  const activeHostedTicketModal = hostedTicketModal !== null
    && !higherOverlayOpen
    && hostedTicketModal.expiresAt > now
    && overviewReadyUrl !== null
    && ticketMatchesReadyUrl(
      hostedTicketModal,
      overviewReadyUrl,
      effectivePeer ? peerView?.networkId : (hostedStatus?.networkId ?? undefined),
      hostedStatus?.routeId ?? null,
    )
    ? hostedTicketModal
    : null
  const activeHostedTicketLoginUrl = activeHostedTicketModal?.loginUrl ?? null
  const activeHostedWebPairCode = hostedWebPair !== null && hostedWebPair.expiresAt > now ? hostedWebPair.code : null
  const closeHostedTicketModal = useCallback((): void => {
    hostedTicketCopy.reset()
    setHostedTicketModal(null)
  }, [hostedTicketCopy.reset])

  useEffect(() => {
    hostedTicketCopy.reset()
  }, [activeHostedTicketLoginUrl, hostedTicketCopy.reset])

  useEffect(() => {
    hostedWebPairCopy.reset()
  }, [activeHostedWebPairCode, hostedWebPairCopy.reset])

  useEffect(() => {
    hostedUrlCopy.reset()
  }, [overviewReadyUrl, peerView?.networkId, hostedStatus?.networkId, hostedStatus?.routeId, hostedUrlCopy.reset])

  const advancedModalBusy = allowRemoteEnvsBusy || hostedAutoApproveBusy || bridgeBusyPlugin !== null
  const mainModalRef = useRef<HTMLDivElement>(null)
  const devicesModalRef = useRef<HTMLDivElement>(null)
  const serversModalRef = useRef<HTMLDivElement>(null)
  const peerDevicesModalRef = useRef<HTMLDivElement>(null)
  const hostedTicketModalRef = useRef<HTMLDivElement>(null)
  const advancedModalRef = useRef<HTMLDivElement>(null)

  const closeSelfHostedAdvanced = useCallback((): void => {
    setPeerInlineView('self-hosted')
    setPeerFail(null)
    if (peerJoin.mode === 'advanced' && peerJoin.gatewayAddress !== '' && peerJoin.networkId !== '') {
      const assembled = assembleInviteUri({
        gatewayAddress: peerJoin.gatewayAddress,
        networkId: peerJoin.networkId,
        joinKey: peerJoin.joinKey,
      })
      setPeerJoin({ mode: 'invite', inviteUri: assembled.ok ? assembled.inviteUri : '' })
    } else if (peerJoin.mode !== 'invite') {
      setPeerJoin(emptyPeerJoin('invite'))
    }
  }, [peerJoin])

  useFocusTrap(mainModalRef, {
    active: modalOpen,
    onEscape: () => {
      if (selfHostedAdvancedOpen) {
        closeSelfHostedAdvanced()
        return
      }
      setModalOpen(false)
    },
    escapeDisabled: savingConfig || clientClaimBusy || peerCloseLocked,
  })
  useFocusTrap(devicesModalRef, {
    active: devicesModalOpen,
    onEscape: () => {
      if (renamingDevice !== null) {
        setRenamingDevice(null)
        return
      }
      setDevicesModalOpen(false)
    },
    escapeDisabled: deviceBusy,
  })
  useFocusTrap(serversModalRef, {
    active: serversModalOpen,
    onEscape: () => setServersModalOpen(false),
    escapeDisabled: serverBusyEntry !== null,
  })
  useFocusTrap(peerDevicesModalRef, {
    active: peerDevicesModalOpen,
    onEscape: () => setPeerDevicesModalOpen(false),
    escapeDisabled: peerBusyNode !== null,
  })
  useFocusTrap(advancedModalRef, {
    active: advancedModalOpen,
    onEscape: () => setAdvancedModalOpen(false),
    escapeDisabled: advancedModalBusy,
  })
  useFocusTrap(hostedTicketModalRef, {
    active: activeHostedTicketModal !== null,
    onEscape: closeHostedTicketModal,
  })

  // Seed the entry step AND the configure forms from the FIRST ready
  // wizard status on a host deployment — and on a PEER deployment too
  // Its lower PWA section reads the same ingress facts, while
  // the wizard itself stays at pick (the network overview is resident).
  const seededRef = useRef(false)
  useEffect(() => {
    if (seededRef.current || wizardStatus === undefined || effectiveClient) return
    seededRef.current = true
    if (!effectivePeer) setStep(initialStep(wizardStatus))
    const seed = formSeedOf(wizardStatus)
    if (seed.path !== undefined) setPath(seed.path)
    else if (wizardStatus.publicUrl !== '') setPath('lan')
    if (seed.domain !== '') setDomain(seed.domain)
    if (seed.httpsPort !== '') setHttpsPort(seed.httpsPort)
    if (seed.serverUrl !== '') {
      setServerUrl(seed.serverUrl)
    } else if (wizardStatus.mode === 'off' && wizardStatus.lanAddress !== undefined && wizardStatus.lanAddress !== '') {
      setServerUrl(`http://${wizardStatus.lanAddress}:${upstreamPortOf(wizardStatus)}`)
    }
  }, [wizardStatus, effectiveClient, effectivePeer])

  const pollVerdict = poll?.result
  const prevPollVerdictRef = useRef<WizardVerifyPoll['result'] | undefined>(undefined)
  useEffect(() => {
    if (pollVerdict === prevPollVerdictRef.current) return
    prevPollVerdictRef.current = pollVerdict
    const stepPath: 'caddy' | 'cloudflared' | 'external' | 'lan' = path
    const saveRole = targetHostSaveRole(keepPeerRole)
    if (pollVerdict === 'pass') {
      emitSetupStep({ role: saveRole, path: stepPath, stage: 'verify_completed', outcome: 'ok' })
      emitSetupStep({ role: saveRole, path: stepPath, stage: 'setup_completed', outcome: 'ok' })
    } else if (pollVerdict === 'cookie-insecure' || pollVerdict === 'code-expired' || pollVerdict === 'stale') {
      emitSetupStep({
        role: saveRole,
        path: stepPath,
        stage: 'verify_completed',
        outcome: 'fail',
        errorCode: pollVerdict === 'code-expired' ? 'token_expired' : 'probe_failed',
      })
    }
  }, [pollVerdict, path, keepPeerRole, emitSetupStep])
  const disabled = !effectiveClient && viaGateway
  const tokenSaved = wizardStatus?.cfTokenConfigured === true || tokenNotice === 'saved'
  const effectiveCfToken = cfToken.trim() !== '' ? cfToken : (tokenSaved ? '__SAVED__' : '')
  const readiness = useMemo(
    () => configureReadiness(path, { domain, httpsPort, cfToken: effectiveCfToken, serverUrl }),
    [path, domain, httpsPort, effectiveCfToken, serverUrl],
  )

  const resolvedVerifyUrl = useMemo(() => {
    let raw = ''
    if (path === 'external' || path === 'lan') {
      const trimmed = serverUrl.trim()
      if (trimmed !== '') raw = trimmed
    }
    if (raw === '' && readiness.ok && readiness.publicUrl !== '') raw = readiness.publicUrl
    if (raw === '' && wizardStatus?.publicUrl !== undefined && wizardStatus.publicUrl !== '') raw = wizardStatus.publicUrl
    if (raw === '' && path === 'lan') {
      const lanHost = wizardStatus?.lanAddress !== undefined && wizardStatus.lanAddress !== ''
        ? wizardStatus.lanAddress
        : '127.0.0.1'
      raw = `http://${lanHost}:${upstreamPortOf(wizardStatus)}`
    }
    return normalizeVerifyUrl(raw)
  }, [path, serverUrl, readiness, wizardStatus])

  const visiblePairing = resolveActiveVerifyPairing(activePairing, resolvedVerifyUrl, now)
  const verifySession = isVerifyPairingForUrl(activePairing, resolvedVerifyUrl) ? activePairing : null

  const verifyPollActive = webPairRequested
    && verifySession !== null
    && (pollVerdict === undefined || pollVerdict === 'not-started' || pollVerdict === 'pending')
  useEffect(() => {
    if (!verifyPollActive || verifySession === null) return
    let cancelled = false
    let finished = false
    let inFlight = false
    let pendingBeat = false
    let postExpiryAttempts = 0
    let handle: ReturnType<typeof setInterval> | undefined
    let expiryTimeout: ReturnType<typeof setTimeout> | undefined
    let activeController: AbortController | undefined
    const stop = (): void => {
      finished = true
      pendingBeat = false
      if (handle !== undefined) {
        clearInterval(handle)
        handle = undefined
      }
      if (expiryTimeout !== undefined) {
        clearTimeout(expiryTimeout)
        expiryTimeout = undefined
      }
      if (activeController !== undefined) {
        activeController.abort()
        activeController = undefined
      }
    }
    const beat = async (): Promise<void> => {
      if (cancelled || finished) return
      if (inFlight) {
        pendingBeat = true
        return
      }
      const pastExpiry = Date.now() >= verifySession.expiresAt
      if (pastExpiry && postExpiryAttempts >= 2) {
        stop()
        setPoll({ result: 'code-expired' })
        return
      }
      if (pastExpiry) postExpiryAttempts += 1
      inFlight = true
      const controller = new AbortController()
      activeController = controller
      const timeoutId = setTimeout(() => { controller.abort() }, 8000)
      try {
        const pollUrl = `${WIZARD_VERIFY_ROUTE}?code=${encodeURIComponent(verifySession.pairingCode)}`
        const response = await fetch(pollUrl, { signal: controller.signal })
        if (cancelled || finished) return
        if (response.ok) {
          const body = (await response.json()) as WizardVerifyPoll
          if (!cancelled && !finished && body?.result !== undefined) {
            setPoll(body)
            if (body.result !== 'not-started' && body.result !== 'pending') {
              stop()
              return
            }
          }
        }
      } catch {
      } finally {
        clearTimeout(timeoutId)
        if (activeController === controller) activeController = undefined
        inFlight = false
      }
      if (cancelled || finished) return
      if (Date.now() >= verifySession.expiresAt && postExpiryAttempts >= 2) {
        stop()
        setPoll({ result: 'code-expired' })
        return
      }
      if (pendingBeat) {
        pendingBeat = false
        void beat()
      }
    }
    handle = setInterval(() => { void beat() }, 3000)
    const remainingMs = verifySession.expiresAt - Date.now()
    if (remainingMs > 0) {
      expiryTimeout = setTimeout(() => { void beat() }, remainingMs + 100)
    }
    void beat()
    return () => {
      cancelled = true
      stop()
    }
  }, [verifyPollActive, verifySession])

  const hasActiveCountdown = (webPairRequested && visiblePairing !== null)
    || (desktopPairing !== undefined && desktopPairing.expiresAt > now)
    || (hostedTicketModal !== null && hostedTicketModal.expiresAt > now)
    || (hostedWebPair !== null && hostedWebPair.expiresAt > now)
    || (hostedStatus?.pendingApprovals?.length ?? 0) > 0
    || clientView?.nextRetryAt !== undefined
  useVisibilityClock(setNow, 1000, { enabled: hasActiveCountdown })

  const probeAccessUrl = useCallback(async (urlToProbe: string): Promise<void> => {
    if (urlToProbe === '') return
    const seq = ++verifyOpSeqRef.current
    setNotWired(false)
    setProbingUrl(true)
    try {
      const sendProbe = () => fetch(WIZARD_VERIFY_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ publicUrl: urlToProbe, probeOnly: true }),
      })
      let response = await sendProbe()
      for (let attempt = 0; attempt < 2; attempt++) {
        if (seq !== verifyOpSeqRef.current) return
        if (response.status === 404) {
          await new Promise((resolve) => setTimeout(resolve, 900))
          response = await sendProbe()
          continue
        }
        const clone = (await response.clone().json().catch(() => undefined)) as WizardVerifyStart | undefined
        if (clone !== undefined && !clone.ok && clone.reason === 'gateway-unreachable') {
          await new Promise((resolve) => setTimeout(resolve, 900))
          response = await sendProbe()
          continue
        }
        break
      }
      if (seq !== verifyOpSeqRef.current) return
      if (response.status === 501) {
        setNotWired(true)
        return
      }
      const body = (await response.json()) as WizardVerifyStart
      if (seq !== verifyOpSeqRef.current) return
      if (body.ok) {
        setGatewayReachable(true)
        if (body.pairingCode !== '') {
          setActivePairing({ publicUrl: body.publicUrl, pairingCode: body.pairingCode, expiresAt: body.expiresAt })
        }
      }
      setStartResult(body)
    } catch {
      if (seq !== verifyOpSeqRef.current) return
      setStartResult({ ok: false, reason: 'gateway-unreachable' })
    } finally {
      if (seq === verifyOpSeqRef.current) {
        setProbingUrl(false)
      }
    }
  }, [])

  useEffect(() => {
    if (!modalOpen || step !== 'verify' || wizardRole !== 'host') {
      lanAutoVerifiedRef.current = false
      return
    }
    if (disabled || resolvedVerifyUrl === '') return
    if (path === 'lan' && pairTarget === 'web' && !webPairRequested && !lanAutoVerifiedRef.current) {
      lanAutoVerifiedRef.current = true
      void startVerificationRef.current()
      return
    }
    if (webPairRequested) return
    void probeAccessUrl(resolvedVerifyUrl)
  }, [modalOpen, step, wizardRole, path, pairTarget, webPairRequested, disabled, resolvedVerifyUrl, caddyState, tunnelState, probeAccessUrl])

  const buildHostWorkspaceManageSavePayload = ():
    | { ok: true; fields: Record<string, unknown>; unset: string[] }
    | { ok: false; error: 'bad-workspace-roots' } => {
    const fields: Record<string, unknown> = {}
    const unset: string[] = []
    if (allowRemoteWorkspaceManageTouchedRef.current && adminFields?.allowRemoteWorkspaceManage?.locked !== true) {
      fields.allowRemoteWorkspaceManage = allowRemoteWorkspaceManage
    }
    if (
      hostWorkspaceRootsTouchedRef.current
      && allowRemoteWorkspaceManage
      && adminFields?.remoteWorkspaceRoots?.locked !== true
      && hostWorkspaceRootsDraft !== effectiveHostWorkspaceRootsText
    ) {
      const parsed = WORKSPACE_ROOTS_FIELD_SPEC.parse(hostWorkspaceRootsDraft)
      if (parsed === undefined) {
        return { ok: false, error: 'bad-workspace-roots' }
      }
      if (parsed.kind === 'clear') {
        if (config.rowValue('remoteWorkspaceRoots') !== undefined) unset.push('remoteWorkspaceRoots')
      } else {
        const nextRoots = parsed.value as string[]
        if (!sameStringList(nextRoots, effectiveHostWorkspaceRootsArray)) {
          fields.remoteWorkspaceRoots = nextRoots
        }
      }
    }
    return { ok: true, fields, unset }
  }

  const saveTokenValue = async (rawToken: string): Promise<boolean> => {
    try {
      const response = await fetch(WIZARD_CF_TOKEN_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: rawToken }),
      })
      if (response.status === 404 && effectiveClient) {
        const wsPayload = buildHostWorkspaceManageSavePayload()
        if (!wsPayload.ok) {
          setHostWorkspaceRootsInvalid(true)
          setFormErrorSeq((seq) => seq + 1)
          setFormError(wsPayload.error)
          return false
        }
        await props.saveRowFields(
          {
            role: targetHostSaveRole(keepPeerRole),
            autoShareNewSessions: autoShare,
            ...wsPayload.fields,
            ...(showRemoteEnvironments ? { allowRemoteEnvironments } : {}),
            ...(hostName.trim() !== '' ? { serverName: hostName.trim() } : {}),
          },
          wsPayload.unset.length > 0 ? { unset: wsPayload.unset } : undefined,
        )
        allowRemoteWorkspaceManageTouchedRef.current = false
        hostWorkspaceRootsTouchedRef.current = false
        setProbedRole(keepPeerRole ? 'peer' : 'host')
        for (let i = 0; i < 6; i++) {
          await new Promise((resolve) => setTimeout(resolve, 650))
          const retry = await fetch(WIZARD_CF_TOKEN_ROUTE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: rawToken }),
          })
          if (retry.status !== 404) {
            const ok = retry.ok
            setTokenNotice(ok ? 'saved' : 'failed')
            if (ok) setCfToken('')
            return ok
          }
        }
      }
      const ok = response.ok
      setTokenNotice(ok ? 'saved' : 'failed')
      if (ok) setCfToken('')
      return ok
    } catch {
      setTokenNotice('failed')
      return false
    }
  }

  const advanceFromConfigure = async (): Promise<void> => {
    setFormError(null)
    if (!readiness.ok) {
      setFormErrorSeq((seq) => seq + 1)
      setFormError(readiness.error)
      return
    }
    const wsPayload = buildHostWorkspaceManageSavePayload()
    if (!wsPayload.ok) {
      setHostWorkspaceRootsInvalid(true)
      setFormErrorSeq((seq) => seq + 1)
      setFormError(wsPayload.error)
      return
    }
    setSavingConfig(true)
    const wasClient = effectiveClient
    const currentHostSetting = typeof config.rowValue('host') === 'string' ? (config.rowValue('host') as string).trim() : ''
    const needsLanHostBind = path === 'lan' && currentHostSetting !== '0.0.0.0' && currentHostSetting !== '::'
    try {
      try {
        // A peer that came here for its phone channel keeps its
        // row role — only a deliberate host pick on the role cards writes
        // 'host' (targetHostSaveRole over the keep flag).
        const baseFields: Record<string, unknown> = {
          role: targetHostSaveRole(keepPeerRole),
          autoShareNewSessions: autoShare,
          ...wsPayload.fields,
          ...(showRemoteEnvironments ? { allowRemoteEnvironments } : {}),
          ...(hostName.trim() !== '' ? { serverName: hostName.trim() } : {}),
        }
        if (path === 'lan') {
          // LAN / Tailscale direct connections arrive on the machine's LAN or
          // Tailscale interface, so the gateway child binds to `0.0.0.0` (with
          // lan-gate's private-IP wall blocking any unproxied public IP).
          const lanUnset = [
            ...(readiness.publicUrl === '' ? ['ingressPublicUrl'] : []),
            ...wsPayload.unset,
          ]
          await props.saveRowFields(
            {
              ...baseFields,
              host: '0.0.0.0',
              ingressMode: 'off',
              ...(readiness.publicUrl !== '' ? { ingressPublicUrl: readiness.publicUrl } : {}),
            },
            lanUnset.length > 0 ? { unset: lanUnset } : undefined,
          )
        } else if (path === 'external') {
          await props.saveRowFields(
            {
              ...baseFields,
              ingressMode: 'external',
              ingressPublicUrl: readiness.publicUrl,
            },
            wsPayload.unset.length > 0 ? { unset: wsPayload.unset } : undefined,
          )
        } else {
          // Managed Caddy and Cloudflare Tunnel both run on the same host and
          // connect to the gateway over loopback, so reset `host` back to
          // `127.0.0.1` in case the user previously enabled LAN mode.
          await props.saveRowFields(
            {
              ...baseFields,
              host: '127.0.0.1',
              ingressMode: path,
              ingressDomain: domain.trim(),
              ingressHttpsPort: readiness.httpsPort,
            },
            wsPayload.unset.length > 0 ? { unset: wsPayload.unset } : undefined,
          )
        }
      } catch {
        setFormErrorSeq((seq) => seq + 1)
        setFormError('save-failed')
        return
      }
      allowRemoteWorkspaceManageTouchedRef.current = false
      hostWorkspaceRootsTouchedRef.current = false
      if (wasClient || needsLanHostBind) {
        setProbedRole(keepPeerRole ? 'peer' : 'host')
        if (needsLanHostBind && !wasClient) {
          await new Promise((resolve) => setTimeout(resolve, 900))
        }
        for (let i = 0; i < 6; i++) {
          await new Promise((resolve) => setTimeout(resolve, 650))
          try {
            const res = await fetch(ADMIN_STATUS_ROUTE)
            if (res.ok) {
              const body = (await res.json()) as AdminStatusBody
              if (body?.ok === true && body.gatewayReachable === true) break
            }
          } catch {
          }
        }
        try {
          await loadHostStatus()
        } catch {
        }
      }
      if ((path === 'caddy' || path === 'cloudflared') && cfToken.trim() !== '') {
        const saved = await saveTokenValue(cfToken.trim())
        if (!saved) return
      }
      // Mode-switch process synchronization: stop any managed ingress process
      // that does not belong to the newly saved path so an old tunnel or
      // Caddy child never keeps running across a mode change.
      if (path !== 'caddy') {
        fetch(WIZARD_CADDY_STOP_ROUTE, { method: 'POST' }).catch(() => {})
        setCaddyState('stopped')
        setCaddyStartError(undefined)
      }
      if (path !== 'cloudflared') {
        fetch(WIZARD_TUNNEL_STOP_ROUTE, { method: 'POST' }).catch(() => {})
        setTunnelState('stopped')
        setTunnelResult(undefined)
        setTunnelCheck(undefined)
        setAdoptTunnelId(undefined)
      }
      await loadHostStatus()
      notifyOnboardingRefresh()
      emitSetupStep({
        role: targetHostSaveRole(keepPeerRole),
        path,
        stage: 'role_picked',
        outcome: 'ok',
      })
      setHostSavedInSession(true)
      setStep('verify')
    } finally {
      setSavingConfig(false)
    }
  }

  const startVerification = async (): Promise<void> => {
    const seq = ++verifyOpSeqRef.current
    const publicUrl = resolvedVerifyUrl
    const verifyPath: 'caddy' | 'cloudflared' | 'external' | 'lan' = path
    const verifyRole = targetHostSaveRole(keepPeerRole)
    emitSetupStep({ role: verifyRole, path: verifyPath, stage: 'verify_started', outcome: 'enter' })
    setNotWired(false)
    setWebPairRequested(true)
    setProbingUrl(true)
    try {
      const response = await fetch(WIZARD_VERIFY_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ publicUrl }),
      })
      if (seq !== verifyOpSeqRef.current) return
      if (response.status === 501) {
        setNotWired(true)
        setActivePairing(null)
        return
      }
      const body = (await response.json()) as WizardVerifyStart
      if (seq !== verifyOpSeqRef.current) return
      if (body.ok) setGatewayReachable(true)
      emitSetupStep({
        role: verifyRole,
        path: verifyPath,
        stage: 'verify_started',
        outcome: body.ok ? 'ok' : 'fail',
        ...(body.ok ? {} : {
          errorCode: body.reason === 'gateway-unreachable' ? 'gateway_unavailable' : 'probe_failed',
        }),
      })
      setStartResult(body)
      setActivePairing(body.ok && body.pairingCode !== ''
        ? { publicUrl: body.publicUrl, pairingCode: body.pairingCode, expiresAt: body.expiresAt }
        : null)
      setPoll(body.ok ? { result: 'not-started' } : undefined)
    } catch {
      if (seq !== verifyOpSeqRef.current) return
      emitSetupStep({ role: verifyRole, path: verifyPath, stage: 'verify_started', outcome: 'fail', errorCode: 'network_error' })
      setStartResult({ ok: false, reason: 'gateway-unreachable' })
      setActivePairing(null)
      setPoll(undefined)
    } finally {
      if (seq === verifyOpSeqRef.current) {
        setProbingUrl(false)
      }
    }
  }
  startVerificationRef.current = startVerification

  const runDesktopPair = async (): Promise<void> => {
    const attempt = desktopPairAction.begin()
    setDesktopPairBusy(true)
    desktopCopy.reset()
    setDesktopPairFailed(false)
    try {
      const response = await fetch(ADMIN_PAIR_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'desktop-client' }),
        signal: attempt.signal,
      })
      if (!attempt.isCurrent()) return
      if (response.ok) {
        const body = (await response.json()) as { ok?: unknown; code?: unknown; expiresAt?: unknown }
        if (!attempt.isCurrent()) return
        if (body?.ok === true && typeof body.code === 'string' && typeof body.expiresAt === 'number') {
          desktopCopy.reset()
          setDesktopPairing({ code: body.code, expiresAt: body.expiresAt })
        } else {
          setDesktopPairFailed(true)
        }
      } else {
        setDesktopPairFailed(true)
      }
    } catch {
      if (!attempt.isCurrent()) return
      setDesktopPairFailed(true)
    } finally {
      if (attempt.isCurrent()) {
        setDesktopPairBusy(false)
      }
    }
  }

  const resolvedHostEndpoint = useMemo(() => {
    if (path === 'external' || path === 'lan') {
      const trimmed = serverUrl.trim()
      if (trimmed !== '') return trimmed
    }
    if (readiness.ok && readiness.publicUrl !== '') return readiness.publicUrl
    if (wizardStatus?.publicUrl !== undefined && wizardStatus.publicUrl !== '') return wizardStatus.publicUrl
    const port = upstreamPortOf(wizardStatus)
    if (wizardStatus?.lanAddress !== undefined && wizardStatus.lanAddress !== '') {
      return `http://${wizardStatus.lanAddress}:${port}`
    }
    return t('wizard.desktop.addressFallback', { port: String(port) })
  }, [path, serverUrl, readiness, wizardStatus, t])

  const activeDesktopPairingCode = desktopPairing !== undefined && desktopPairing.expiresAt > now
    ? desktopPairing.code
    : null

  useEffect(() => {
    desktopCopy.reset()
  }, [activeDesktopPairingCode, resolvedHostEndpoint, desktopCopy.reset])

  const copyDesktopInfo = async (): Promise<void> => {
    if (desktopPairBusy || desktopPairing === undefined || desktopPairing.expiresAt <= now) return
    const text = t('wizard.desktop.copiedText', { address: resolvedHostEndpoint, code: desktopPairing.code })
    await desktopCopy.copy(text)
  }

  const runClientClaim = async (): Promise<void> => {
    setFormError(null)
    setClientClaimFail(null)
    // UX-1: the facts that decide the post-pairing reload — whether the page
    // opened as an already-effective client, and whether the backend's
    // stream interceptor was already active (from the last client/status
    // diagnostics). Captured BEFORE the role switch and the claim below.
    const wasEffectiveClient = effectiveClient
    const streamInterceptAlreadyActive = clientView?.intercept?.installed === true
    const trimmedUrl = clientServerUrl.trim()
    const normalizedCode = normalizePairingCode(clientPairCode)
    if (trimmedUrl === '' || !/^https?:\/\//i.test(trimmedUrl)) {
      setFormErrorSeq((seq) => seq + 1)
      setFormError('bad-client-url')
      return
    }
    if (normalizedCode === '') {
      setFormErrorSeq((seq) => seq + 1)
      setFormError('bad-client-code')
      return
    }
    if (claimGate.blockedByLimit) {
      setClientClaimFail({ code: 'limit-reached' })
      return
    }
    setClientClaimBusy(true)
    try {
      if (!effectiveClient) {
        try {
          await props.saveRowFields({
            role: 'client',
            ...(clientDeviceName.trim() !== '' ? { serverName: clientDeviceName.trim() } : {}),
          })
          await new Promise((resolve) => setTimeout(resolve, 1600))
        } catch {
        }
      }
      const deviceName = claimDeviceNameOf(clientDeviceName, t('settings.client.deviceNameDefault'))
      const response = await fetch(CLIENT_CLAIM_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverUrl: trimmedUrl,
          code: normalizedCode,
          name: deviceName,
        }),
      })
      const body = (await response.json()) as ClaimRouteBody
      if (body?.ok === true) {
        if (typeof body.entryId === 'string' && body.entryId !== '') {
          // Pool mode: the pairing landed straight in the pool store (the
          // token never rides the answer) — remember WHICH entry the wizard
          // just touched so step 3 opens on it.
          setActiveClientEntryId(body.entryId)
        } else if (typeof body.token === 'string' && body.token !== '') {
          // Legacy single-server route: the token rides the answer and the
          // row is the store.
          const urlToWrite = typeof body.serverUrl === 'string' && body.serverUrl !== '' ? body.serverUrl : trimmedUrl
          const echoed = typeof body.deviceName === 'string' && body.deviceName.trim() !== '' ? body.deviceName.trim() : deviceName
          await config.writeClientPairing(urlToWrite, body.token, echoed)
        }
        if (shouldReloadAfterClientActivation({
          wasEffectiveClient,
          nowClientRole: true,
          savedOrPaired: true,
          streamInterceptAlreadyActive,
        })) {
          // UX-1: this was the FIRST client activation while the page's three
          // resident global streams were opened unwrapped — wait out the
          // backend's row-reload window, then reload so the streams reopen
          // wrapped and the server's shared sessions enter the sidebar.
          await awaitClientStatusReady()
          window.location.reload()
          return
        }
        setClientPairCode('')
        emitSetupStep({ role: 'client', path: 'desktop_pair', stage: 'device_paired', outcome: 'ok' })
        emitSetupStep({ role: 'client', path: 'desktop_pair', stage: 'setup_completed', outcome: 'ok' })
        await loadClientStatus()
        setStep('verify')
      } else {
        const failReason = body && typeof body.code === 'string' ? body.code : 'unexpected'
        const retryAfterMs = body && typeof body.retryAfterMs === 'number' ? body.retryAfterMs : undefined
        emitSetupStep({
          role: 'client',
          path: 'desktop_pair',
          stage: 'device_paired',
          outcome: 'fail',
          errorCode: failReason === 'role-mismatch' ? 'claim_role_mismatch' : 'claim_rejected',
        })
        setClientClaimFail(retryAfterMs === undefined ? { code: failReason } : { code: failReason, retryAfterMs })
      }
    } catch {
      emitSetupStep({ role: 'client', path: 'desktop_pair', stage: 'device_paired', outcome: 'fail', errorCode: 'network_error' })
      setClientClaimFail({ code: 'unreachable' })
    } finally {
      setClientClaimBusy(false)
    }
  }

  const runClientUnpair = async (): Promise<void> => {
    const attempt = clientUnpairAction.begin()
    setClientUnpairBusy(true)
    setClientUnpairFailed(false)
    try {
      const landed = await config.clearDeviceToken()
      if (!attempt.isCurrent()) return
      if (!landed) {
        setClientUnpairFailed(true)
        return
      }
      await loadClientStatus()
      if (!attempt.isCurrent()) return
      setStep('configure')
    } catch {
      if (!attempt.isCurrent()) return
      setClientUnpairFailed(true)
    } finally {
      if (attempt.isCurrent()) {
        setClientUnpairBusy(false)
      }
    }
  }

  const runServerAction = async (route: string, entryId: string, payload: Record<string, unknown>): Promise<void> => {
    setServerBusyEntry(entryId)
    setServerActionFailed(false)
    try {
      const response = await fetch(route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!response.ok) setServerActionFailed(true)
    } catch {
      setServerActionFailed(true)
    } finally {
      setServerBusyEntry(null)
    }
    await loadClientStatus()
  }

  // Managed-Caddy & Tunnel controls (GW-13a / GW-13b): keyed strictly off the
  // currently selected `path` so switching away from Tunnel or Caddy never
  // leaves the previous mode's status bar or notices on screen.
  const caddyPath = wizardRole === 'host' && path === 'caddy'
  const tunnelPath = wizardRole === 'host' && path === 'cloudflared'
  const pollIngressState = async (route: string, apply: (state: CaddyState) => void, signal: AbortSignal): Promise<void> => {
    try {
      const response = await fetch(route, { signal })
      if (!response.ok) return
      const body = (await response.json()) as { state?: unknown }
      if (signal.aborted) return
      if (body?.state === 'running' || body?.state === 'stopped' || body?.state === 'never-started') apply(body.state)
    } catch {
    }
  }
  const pollCaddyState = useCallback(
    ({ signal }: { signal: AbortSignal }): Promise<void> => pollIngressState(WIZARD_CADDY_STATUS_ROUTE, setCaddyState, signal),
    [],
  )
  const pollTunnelState = useCallback(
    ({ signal }: { signal: AbortSignal }): Promise<void> => pollIngressState(WIZARD_TUNNEL_STATUS_ROUTE, setTunnelState, signal),
    [],
  )
  useVisibilityPolling(pollCaddyState, 3000, {
    enabled: step === 'verify' && caddyPath,
    immediate: true,
  })
  useVisibilityPolling(pollTunnelState, 3000, {
    enabled: step === 'verify' && tunnelPath,
    immediate: true,
  })

  const startCaddy = async (): Promise<void> => {
    setCaddyStartError(undefined)
    setCaddyBusy(true)
    const caddyRole = targetHostSaveRole(keepPeerRole)
    emitSetupStep({ role: caddyRole, path: 'caddy', stage: 'caddy_setup', outcome: 'enter' })
    try {
      const parsedPort = Number(httpsPort.trim())
      const response = await fetch(WIZARD_CADDY_START_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          domain: domain.trim(),
          ...(Number.isSafeInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? { httpsPort: parsedPort } : {}),
        }),
      })
      const body = (await response.json()) as { ok?: unknown; error?: unknown; detail?: unknown; installUrl?: unknown }
      if (body?.ok === true) {
        setCaddyState('running')
        setTunnelState('stopped')
        emitSetupStep({ role: caddyRole, path: 'caddy', stage: 'caddy_setup', outcome: 'ok' })
        return
      }
      if (response.status === 501) {
        setNotWired(true)
        return
      }
      const errStr = String(body?.error ?? '')
      emitSetupStep({
        role: caddyRole,
        path: 'caddy',
        stage: 'caddy_setup',
        outcome: 'fail',
        errorCode: errStr.includes('install') ? 'caddy_install_failed' : errStr.includes('crash') ? 'caddy_crash_loop' : 'caddy_start_failed',
      })
      setCaddyStartError(caddyFailureCopy(errStr, typeof body?.detail === 'string' ? body.detail : undefined, typeof body?.installUrl === 'string' ? body.installUrl : undefined))
    } catch {
      emitSetupStep({ role: caddyRole, path: 'caddy', stage: 'caddy_setup', outcome: 'fail', errorCode: 'caddy_start_failed' })
      setCaddyStartError({ key: 'wizard.caddy.failSpawn', params: {} })
    } finally {
      setCaddyBusy(false)
    }
  }

  const stopCaddy = async (): Promise<void> => {
    try {
      await fetch(WIZARD_CADDY_STOP_ROUTE, { method: 'POST' })
      setCaddyState('stopped')
    } catch {
    }
  }

  // Tunnel path (GW-13b): the check-domain probe (the migration card's
  // re-check) and the full setup. A conflict carries the same-name list —
  // each entry offers adoption, which re-runs setup with its tunnelId.
  const checkDomain = async (): Promise<void> => {
    const targetDomain = path === 'external' ? serverUrl.trim() : domain.trim()
    setTunnelCheck(undefined)
    try {
      const response = await fetch(WIZARD_TUNNEL_CHECK_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain: targetDomain }),
      })
      const body = (await response.json()) as TunnelCheckWire
      setTunnelCheck(body)
    } catch {
      setTunnelCheck({ ok: false, reason: 'network' })
    }
  }

  const setupTunnelNow = async (tunnelId?: string): Promise<void> => {
    setTunnelBusy(true)
    const tunnelRole = targetHostSaveRole(keepPeerRole)
    emitSetupStep({ role: tunnelRole, path: 'cloudflared', stage: 'cf_setup', outcome: 'enter' })
    try {
      const response = await fetch(WIZARD_TUNNEL_SETUP_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain: domain.trim(), ...(tunnelId !== undefined ? { tunnelId } : {}) }),
      })
      const body = (await response.json()) as TunnelSetupWire
      setTunnelResult(body)
      if (body.ok) {
        setTunnelState('running')
        setCaddyState('stopped')
        emitSetupStep({ role: tunnelRole, path: 'cloudflared', stage: 'cf_setup', outcome: 'ok' })
      } else {
        emitSetupStep({ role: tunnelRole, path: 'cloudflared', stage: 'cf_setup', outcome: 'fail', errorCode: 'cf_start_failed' })
      }
    } catch {
      emitSetupStep({ role: tunnelRole, path: 'cloudflared', stage: 'cf_setup', outcome: 'fail', errorCode: 'network_error' })
      setTunnelResult({ ok: false, reason: 'network' })
    } finally {
      setTunnelBusy(false)
    }
  }

  const subject = (props as { subject?: { kind?: string; pkg?: { name?: string } } }).subject
  if (subject !== undefined && (subject.kind === 'row' || (subject.pkg?.name !== undefined && subject.pkg.name !== 'dsh-zen-remote'))) {
    return null
  }

  const baseHostLights = deriveWizardLights({ gatewayReachable, poll, startResult })
  const lights = pairTarget === 'desktop-client' && desktopDevices.length > 0
    ? { ...baseHostLights, pairing: 'pass' as const }
    : baseHostLights
  const clientLights = deriveClientWizardLights({
    tokenConfigured: roleSnapshot.deviceToken.configured || clientView?.state === 'connected',
    clientState: clientView?.state,
    interceptInstalled: clientView?.intercept?.installed,
  })
  // MS-8: the paired-server pool as the overview grid, wizard steps 2-3 and
  // the management modal all read it. The step-3 selection falls back to the
  // first row (pairing order) when nothing is recorded yet or the recorded
  // entry was removed.
  const serverRows = clientView?.servers ?? []
  const poolSummary = deriveClientOverviewSummary(serverRows, clientView?.maxServers)
  const activeServer = serverRows.find((server) => server.entryId === activeClientEntryId) ?? serverRows[0]
  const serverLights = deriveClientServerLights(activeServer)
  // The pairing form's cap gate (MS-8): blockedByLimit is true only for a NEW
  // address at a full pool — an already-paired address never trips it.
  const claimGate = canSubmitClientPairing({
    pairUrl: clientServerUrl,
    pairCode: clientPairCode,
    servers: serverRows,
    ...(clientView !== undefined ? { maxServers: clientView.maxServers } : {}),
  })
  const requestHostedTicket = async (scope?: {
    networkId?: string | null
    routeId?: string | null
    readyUrl?: string | null
  }): Promise<
    | { kind: 'ok'; ticket: HostedSuccessTicket }
    | { kind: 'ignored' }
    | { kind: 'failed' }
  > => {
    if (hostedTicketBusy || disabled) return { kind: 'ignored' }
    setHostedTicketBusy(true)
    hostedTicketCopy.reset()
    try {
      const response = await fetch(ADMIN_HOSTED_TICKET_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(scope?.networkId ? { networkId: scope.networkId } : {}),
          ...(scope?.routeId ? { routeId: scope.routeId } : {}),
        }),
      })
      if (response.ok) {
        const body = (await response.json()) as {
          ok?: unknown
          loginUrl?: unknown
          expiresAt?: unknown
          networkId?: unknown
          routeId?: unknown
        }
        if (body?.ok === true && typeof body.loginUrl === 'string' && body.loginUrl !== '' && typeof body.expiresAt === 'number') {
          const responseNetId = typeof body.networkId === 'string' && body.networkId !== '' ? body.networkId : null
          const responseRouteId = typeof body.routeId === 'string' && body.routeId !== '' ? body.routeId : null
          if (scope?.networkId && responseNetId !== null && responseNetId !== scope.networkId) return { kind: 'ignored' }
          if (scope?.routeId && responseRouteId !== null && responseRouteId !== scope.routeId) return { kind: 'ignored' }
          const safeLoginUrl = sanitizeHostedLoginUrl(body.loginUrl, scope?.readyUrl)
          if (safeLoginUrl === null) return { kind: 'failed' }
          const ticket: HostedSuccessTicket = {
            loginUrl: safeLoginUrl,
            qrDataUrl: qrPngDataUrl(safeLoginUrl, { scale: 6, margin: 4 }),
            expiresAt: body.expiresAt,
            ...(responseNetId !== null ? { networkId: responseNetId } : scope?.networkId ? { networkId: scope.networkId } : {}),
            ...(responseRouteId !== null ? { routeId: responseRouteId } : scope?.routeId ? { routeId: scope.routeId } : {}),
          }
          setNow(Date.now())
          return { kind: 'ok', ticket }
        }
      }
      return { kind: 'failed' }
    } catch (err) {
      console.warn('[dsh-zen-remote] hosted ticket mint failed:', err)
      return { kind: 'failed' }
    } finally {
      setHostedTicketBusy(false)
    }
  }

  const mintHostedTicket = async (): Promise<void> => {
    if (higherOverlayOpen) return
    if (effectivePeer && hostedStatus === null) return
    if (overviewReadyUrl === null) return
    const expectedNetId = effectivePeer ? (peerView?.networkId ?? null) : (hostedStatus?.networkId ?? null)
    if (effectivePeer && hostedStatus?.networkId !== undefined && (expectedNetId === null || expectedNetId === '' || hostedStatus.networkId !== expectedNetId)) return
    const expectedRouteId = hostedStatus?.routeId ?? null
    const scopeNetworkId = hostedStatus?.networkId === undefined ? undefined : expectedNetId
    const seq = ++modalTicketSeqRef.current
    const errorSeq = ++hostedOverviewErrorSeqRef.current
    setHostedTicketFailed(false)
    setHostedWebPairFailed(false)
    const result = await requestHostedTicket({
      ...(scopeNetworkId !== undefined ? { networkId: scopeNetworkId } : {}),
      routeId: expectedRouteId,
      readyUrl: overviewReadyUrl,
    })
    if (seq !== modalTicketSeqRef.current) return
    if (result.kind === 'failed') {
      if (errorSeq === hostedOverviewErrorSeqRef.current) {
        setHostedTicketFailed(true)
      }
      return
    }
    if (result.kind !== 'ok') return
    const ticket = result.ticket
    if (expectedNetId !== null && ticket.networkId !== undefined && ticket.networkId !== null && ticket.networkId !== expectedNetId) return
    setHostedTicketModal({
      ...ticket,
      ...(ticket.networkId !== undefined ? { networkId: ticket.networkId } : scopeNetworkId ? { networkId: scopeNetworkId } : {}),
      ...(ticket.routeId !== undefined ? { routeId: ticket.routeId } : expectedRouteId ? { routeId: expectedRouteId } : {}),
    })
  }

  const handlePeerNetworkContextChange = useCallback((nextNetworkId: string | null): void => {
    if (activeOAuthNetworkRef.current !== nextNetworkId) {
      inlineTicketSeqRef.current += 1
      inlineMintScopeRef.current = null
      modalTicketSeqRef.current += 1
      hostedWebPairSeqRef.current += 1
      hostedOverviewErrorSeqRef.current += 1
      activeOAuthNetworkRef.current = nextNetworkId
      setActiveOAuthNetworkId(nextNetworkId)
      setInlineHostedTicket(null)
      setInlineHostedTicketFailed(false)
      hostedTicketCopy.reset()
      hostedWebPairCopy.reset()
      hostedUrlCopy.reset()
      setHostedTicketModal(null)
      setHostedTicketFailed(false)
      setHostedWebPair(null)
      setHostedWebPairBusy(false)
      setHostedWebPairFailed(false)
    }
  }, [hostedTicketCopy.reset, hostedWebPairCopy.reset, hostedUrlCopy.reset])

  useEffect(() => {
    const nextId = peerView?.configured === true ? peerView.networkId : undefined
    const prevId = prevPeerNetworkIdRef.current
    prevPeerNetworkIdRef.current = nextId
    if (prevId !== undefined && prevId !== nextId) {
      modalTicketSeqRef.current += 1
      hostedWebPairSeqRef.current += 1
      hostedOverviewErrorSeqRef.current += 1
      hostedTicketCopy.reset()
      hostedWebPairCopy.reset()
      hostedUrlCopy.reset()
      setHostedTicketModal(null)
      setHostedTicketFailed(false)
      setHostedWebPair(null)
      setHostedWebPairBusy(false)
      setHostedWebPairFailed(false)
      if (activeOAuthNetworkRef.current === null) {
        if (inlineMintScopeRef.current !== liveInlineScopeRef.current) {
          inlineTicketSeqRef.current += 1
          inlineMintScopeRef.current = null
        }
        setInlineHostedTicket(null)
        setInlineHostedTicketFailed(false)
      }
    }
  }, [peerView?.configured, peerView?.networkId, hostedTicketCopy.reset, hostedWebPairCopy.reset, hostedUrlCopy.reset])

  useEffect(() => {
    const leftReady = inlineHostedScopeKey === null
    const switchedFromReady = prevInlineScopeRef.current !== null && prevInlineScopeRef.current !== inlineHostedScopeKey
    prevInlineScopeRef.current = inlineHostedScopeKey
    if (leftReady || inlineMintScopeRef.current !== inlineHostedScopeKey) {
      inlineTicketSeqRef.current += 1
      inlineMintScopeRef.current = null
    }
    if (leftReady || switchedFromReady) {
      setInlineHostedTicket(null)
      setInlineHostedTicketFailed(false)
    }
    modalTicketSeqRef.current += 1
    hostedWebPairSeqRef.current += 1
    hostedOverviewErrorSeqRef.current += 1
    hostedTicketCopy.reset()
    hostedWebPairCopy.reset()
    hostedUrlCopy.reset()
    setHostedTicketModal(null)
    setHostedTicketFailed(false)
    setHostedWebPair(null)
    setHostedWebPairBusy(false)
    setHostedWebPairFailed(false)
  }, [
    peerView?.networkId,
    hostedStatus?.networkId,
    hostedStatus?.routeId,
    hostedStatus?.ready,
    inlineHostedScopeKey,
    hostedTicketCopy.reset,
    hostedWebPairCopy.reset,
    hostedUrlCopy.reset,
  ])

  useEffect(() => {
    if (!higherOverlayOpen) return
    modalTicketSeqRef.current += 1
    hostedWebPairSeqRef.current += 1
    hostedOverviewErrorSeqRef.current += 1
    hostedTicketCopy.reset()
    hostedWebPairCopy.reset()
    setHostedTicketModal(null)
    setHostedTicketFailed(false)
    setHostedWebPairBusy(false)
    setHostedWebPairFailed(false)
  }, [higherOverlayOpen, hostedTicketCopy.reset, hostedWebPairCopy.reset])

  const mintInlineHostedTicket = async (): Promise<void> => {
    if (hostedStatus === null || hostedPresentation.readyUrl === null || inlineHostedScopeKey === null) return
    const expectedNetId = activeOAuthNetworkRef.current ?? peerView?.networkId ?? null
    if (hostedStatus.networkId !== undefined && (expectedNetId === null || expectedNetId === '' || hostedStatus.networkId !== expectedNetId)) return
    const expectedRouteId = hostedStatus.routeId ?? null
    const scopeNetworkId = hostedStatus.networkId === undefined ? undefined : expectedNetId
    const mintScopeKey = inlineHostedScopeKey
    const seq = ++inlineTicketSeqRef.current
    inlineMintScopeRef.current = mintScopeKey
    setInlineHostedTicketFailed(false)
    const result = await requestHostedTicket({
      ...(scopeNetworkId !== undefined ? { networkId: scopeNetworkId } : {}),
      routeId: expectedRouteId,
      readyUrl: hostedPresentation.readyUrl,
    })
    if (seq !== inlineTicketSeqRef.current || liveInlineScopeRef.current !== mintScopeKey) return
    if (result.kind === 'failed') {
      setInlineHostedTicketFailed(true)
      return
    }
    if (result.kind !== 'ok') return
    const ticket = result.ticket
    if (expectedNetId !== null && ticket.networkId !== undefined && ticket.networkId !== null && ticket.networkId !== expectedNetId) return
    if (activeOAuthNetworkRef.current !== null && activeOAuthNetworkRef.current !== expectedNetId) return
    setInlineHostedTicket({
      ...ticket,
      ...(ticket.networkId !== undefined ? { networkId: ticket.networkId } : scopeNetworkId ? { networkId: scopeNetworkId } : {}),
      ...(ticket.routeId !== undefined ? { routeId: ticket.routeId } : expectedRouteId ? { routeId: expectedRouteId } : {}),
    })
  }

  const mintHostedWebPair = async (): Promise<void> => {
    if (hostedWebPairBusy || disabled) return
    if (higherOverlayOpen) return
    if (effectivePeer && hostedStatus === null) return
    const expectedNetId = effectivePeer ? (peerView?.networkId ?? null) : (hostedStatus?.networkId ?? null)
    if (effectivePeer && hostedStatus?.networkId !== undefined && (expectedNetId === null || expectedNetId === '' || hostedStatus.networkId !== expectedNetId)) return
    const seq = ++hostedWebPairSeqRef.current
    const errorSeq = ++hostedOverviewErrorSeqRef.current
    setHostedWebPairBusy(true)
    hostedWebPairCopy.reset()
    setHostedWebPairFailed(false)
    setHostedTicketFailed(false)
    try {
      const response = await fetch(ADMIN_PAIR_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'web' }),
      })
      if (seq !== hostedWebPairSeqRef.current) return
      if (response.ok) {
        const body = (await response.json()) as { ok?: unknown; code?: unknown; expiresAt?: unknown }
        if (seq !== hostedWebPairSeqRef.current) return
        if (body?.ok === true && typeof body.code === 'string' && typeof body.expiresAt === 'number') {
          hostedWebPairCopy.reset()
          setHostedWebPair({ code: body.code, expiresAt: body.expiresAt })
          setNow(Date.now())
        } else if (errorSeq === hostedOverviewErrorSeqRef.current) {
          setHostedWebPairFailed(true)
        }
      } else if (errorSeq === hostedOverviewErrorSeqRef.current) {
        setHostedWebPairFailed(true)
      }
    } catch (err) {
      console.warn('[dsh-zen-remote] hosted web pair failed:', err)
      if (seq === hostedWebPairSeqRef.current && errorSeq === hostedOverviewErrorSeqRef.current) {
        setHostedWebPairFailed(true)
      }
    } finally {
      if (seq === hostedWebPairSeqRef.current) {
        setHostedWebPairBusy(false)
      }
    }
  }

  const toggleHostedAutoApprove = async (next: boolean): Promise<void> => {
    if (hostedAutoApproveBusy || disabled) return
    setHostedAutoApproveBusy(true)
    setHostedStatus((prev) => (prev ? { ...prev, autoApproveSameAccount: next } : prev))
    try {
      await props.saveRowFields({ hostedAutoApproveSameAccount: next })
      await fetch(ADMIN_ACTION_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'set-hosted-auto-approve', enabled: next }),
      })
      await loadHostStatus()
    } catch {
      await loadHostStatus()
    } finally {
      setHostedAutoApproveBusy(false)
    }
  }

  const toggleAllowRemoteEnvironments = async (next: boolean): Promise<void> => {
    if (!showRemoteEnvironments || allowRemoteEnvsBusy || disabled) return
    const prev = allowRemoteEnvironments
    setAllowRemoteEnvironments(next)
    setAllowRemoteEnvsBusy(true)
    try {
      await props.saveRowFields({ allowRemoteEnvironments: next })
    } catch {
      setAllowRemoteEnvironments(prev)
    } finally {
      setAllowRemoteEnvsBusy(false)
    }
  }

  const decideHostedPending = async (pendingId: string, action: 'approve-hosted' | 'reject-hosted'): Promise<void> => {
    if (hostedActionBusyId !== null || disabled) return
    setHostedActionBusyId(pendingId)
    try {
      await fetch(ADMIN_ACTION_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, pendingId }),
      })
      await loadHostStatus()
    } catch {
    } finally {
      setHostedActionBusyId(null)
    }
  }

  const verified = poll?.result === 'pass'
  const qrImgUrl = visiblePairing !== null ? qrPngDataUrl(visiblePairing.publicUrl, { scale: 6, margin: 4 }) : null

  const stepLabel = (name: WizardStep): string => wizardRole === 'peer'
    ? name === 'pick' ? (t('wizard.peer.pairing.stepRole'))
      : name === 'configure' ? (t('wizard.peer.pairing.stepNetwork'))
        : (t('wizard.peer.pairing.stepVerify'))
    : t(name === 'pick' ? 'wizard.step.pick' : name === 'configure' ? 'wizard.step.configure' : 'wizard.step.verify')
  const currentStepIndex = step !== 'verify' && wizardRole === 'peer' ? peerStep : STEP_ORDER.indexOf(step)
  const peerWizardComplete = (wizardRole === 'peer' && peerStep === 2 && peerOAuthUi.stage === 'online')
    || (checkingPeerResult && peerView?.configured === true && peerView.gatewayState === 'authorized')
  const pathName = (value: WizardPath): string => t(
    value === 'caddy'
      ? 'wizard.path.caddy'
      : value === 'external'
        ? 'wizard.path.external'
        : value === 'cloudflared'
          ? 'wizard.path.cloudflared'
          : 'wizard.path.lan',
  )

  const hasSavedHostConfig = hostSavedInSession
    || config.rowValue('role') === 'host'
    || (typeof config.rowValue('ingressPublicUrl') === 'string' && (config.rowValue('ingressPublicUrl') as string).trim() !== '')
  const configured = viaGateway || isWizardConfigured({
    effectiveClient,
    wizardStatus,
    pairedDeviceCount: webDeviceCount + desktopDevices.length,
    hasSavedHostConfig,
    tokenConfigured: roleSnapshot.deviceToken.configured,
    clientServerUrl,
    clientState: clientView?.state,
    pairedServerCount: serverRows.length,
    peerConfigured: effectivePeer,
  })

  const statusSummary = (() => {
    if (viaGateway) {
      return statusFailed
        ? { state: 'pending' as const, text: t('wizard.statusUnavailable') }
        : { state: 'pass' as const, text: t('wizard.pwaConnected') }
    }
    if (effectivePeer) {
      // The header badge mirrors the network admission state — green
      // once authorized, amber while joining or reconnecting, red on the
      // terminal verdicts.
      if (peerView === undefined) return { state: 'pending' as const, text: t('wizard.statusUnavailable') }
      const state = peerView.gatewayState
      const light = state === 'authorized' ? 'pass' : state === 'mismatch' || state === 'revoked' || state === 'paused' || state === 'identity-error' ? 'fail' : 'pending'
      return {
        state: light as 'pass' | 'pending' | 'fail',
        text: (peerView?.configured === true || state === 'identity-error')
          ? peerStateCopy(state, t, peerView?.deniedReason, peerView?.pauseReason)
          : t('wizard.peer.notJoined'),
      }
    }
    if (effectiveClient) {
      if (poolSummary.totalCount > 0) {
        return {
          state: (poolSummary.onlineCount > 0 ? 'pass' : 'pending') as 'pass' | 'pending',
          text: `${t('wizard.role.client')} · ${t('wizard.overview.clientOnlineCount', { online: poolSummary.onlineCount, total: poolSummary.totalCount })}`,
        }
      }
      if (clientView?.state === 'connected') {
        const label = clientView.serverName !== '' ? clientView.serverName : (clientView.serverUrl || t('wizard.role.client'))
        return { state: 'pass' as const, text: `${t('wizard.role.client')} · ${label}` }
      }
      if (roleSnapshot.deviceToken.configured) {
        return { state: 'pending' as const, text: t('wizard.role.client') }
      }
      return { state: 'idle' as const, text: t('settings.client.statusUnpaired') }
    }
    if (wizardStatus === undefined || wizardStatus.mode === 'off') {
      if (configured && gatewayReachable) {
        return { state: 'pass' as const, text: t('wizard.path.lan') }
      }
      return { state: 'idle' as const, text: t('wizard.off') }
    }
    if (wizardStatus.mode === 'caddy') {
      const running = caddyState === 'running' || (caddyState === undefined && wizardStatus.caddyRunning)
      return { state: running ? 'pass' as const : 'pending' as const, text: t(running ? 'wizard.caddy.running' : 'wizard.caddy.stopped') }
    }
    if (wizardStatus.mode === 'cloudflared') {
      const running = tunnelState === 'running' || (tunnelState === undefined && wizardStatus.cloudflaredRunning)
      return { state: running ? 'pass' as const : 'pending' as const, text: t(running ? 'wizard.tunnel.running' : 'wizard.tunnel.stopped') }
    }
    return { state: 'pass' as const, text: wizardStatus.publicUrl || t('wizard.path.external') }
  })()

  // The peer node's derived overview + lights, read
  // off the polled peer status view (the view rows are structurally the
  // wizard's PeerDeviceView). The mount-capacity facts are the body's OWN
  // mount-capacity fields — the display never divides the raw network cap by anything
  // nor counts the discovered rows; before the first poll answers (or on an
  // old body without the fields) every fact is unknown and says so.
  // the third light rides the body's OWN sync facts — a non-empty peers list
  // or a lan path never turns it green; an old body reads the explicit
  // unknown copy (peerView.sync undefined), and `ready` means the remote
  // handshakes completed and syncing MAY START, never that session data has
  // finished synchronizing.
  const peerDevices: readonly PeerDeviceView[] = peerView?.peers ?? []
  const remotePeer = remoteStatus?.peerOverview
  const peerGatewayState = viaGateway ? remotePeer?.gatewayState : peerView?.gatewayState
  const peerSelfJoined = peerGatewayState === 'authorized' || peerGatewayState === 'paused'
  const peerSummary = derivePeerOverviewSummary(peerDevices, {
    maxServers: peerView?.maxServers,
    mountedCount: peerView?.mountedCount,
    limitReached: peerView?.limitReached,
    maxPeers: peerView?.maxPeers,
  }, { includeSelf: peerSelfJoined })
  // A missing remote summary (e.g. an older host) says nothing about
  // membership. Keep the read-only counts separate from the local roster.
  const peerCounts = viaGateway ? remotePeer : peerView && { ...peerSummary, peerCount: peerDevices.length }
  const networkCount = viaGateway
    ? remotePeer && peerSelfJoined ? remotePeer.peerCount + 1 : undefined
    : peerView && peerSummary.totalCount
  const onlineCount = peerCounts && peerCounts.directCount + peerCounts.relayCount
  const peerNetworkName = (viaGateway ? remotePeer?.networkName : peerView?.networkName)?.trim() || ''
  const peerNetworkId = (viaGateway ? remotePeer?.networkId : peerView?.networkId)?.trim() || ''
  const peerNetworkText = peerGatewayState === undefined ? undefined
    : peerGatewayState === 'unconfigured' ? t('wizard.overview.peerNetworkNone')
    : viaGateway && peerGatewayState === 'authorized' ? t('wizard.peer.pairing.online')
    : peerStateCopy(peerGatewayState, t, peerView?.deniedReason, peerView?.pauseReason)
  const allPeersOnline = remotePeer && remotePeer.peerCount > 0 && onlineCount === remotePeer.peerCount
  const peerConnectionLight = viaGateway ? (allPeersOnline ? 'pass' : 'pending') : peerSummary.connectionLight
  const currentOrigin = viaGateway && typeof window !== 'undefined' ? window.location?.origin : undefined
  const overviewDegradedBanner: OverviewDegradedBanner = (() => {
    if (!configured) return { kind: 'none' }
    if (effectivePeer) {
      if (viaGateway && statusFailed) {
        return {
          kind: 'degraded',
          reason: t('settings.refreshFailed'),
          retrying: peerRefreshing,
          onRetry: () => { void refreshPeerOverview() },
        }
      }
      if (!viaGateway && (peerStatusFailed || statusFailed)) {
        return {
          kind: 'degraded',
          reason: peerStatusFailed ? t('wizard.overview.degradedReason') : t('settings.refreshFailed'),
          retrying: peerRefreshing,
          onRetry: () => { void refreshPeerOverview() },
        }
      }
      return { kind: 'none' }
    }
    if (effectiveClient) {
      if (clientStatusFailed) {
        return {
          kind: 'degraded',
          reason: t('wizard.overview.degradedReason'),
          retrying: clientRefreshing,
          onRetry: () => { void loadClientStatus({ manual: true }) },
        }
      }
      return { kind: 'none' }
    }
    if (statusFailed) {
      return {
        kind: 'degraded',
        reason: t('settings.refreshFailed'),
        retrying: hostRefreshing,
        onRetry: () => { void refreshHostOverview() },
      }
    }
    return { kind: 'none' }
  })()
  const overviewIsDegraded = overviewDegradedBanner.kind === 'degraded'
  const gatewayPort = hosted ? undefined : viaGateway ? remoteStatus.gateway?.port : upstreamPortOf(wizardStatus)
  const peerLights = derivePeerWizardLights({
    identityReady: (peerView?.nodeId ?? '') !== '',
    gatewayState: peerGatewayState ?? 'unconfigured',
    mismatchCount: peerSummary.mismatchCount,
    limitReached: peerSummary.limitReached,
    sync: peerView?.sync,
  })
  const serverScopeBridges = useMemo(() => bridgeRows.filter((row) => row.hasServerScope), [bridgeRows])

  useEffect(() => {
    if (!advancedModalOpen || !effectiveClient) return
    let cancelled = false
    void clientConfig().then((cfg) => {
      if (!cancelled) setClientHideInactive(cfg.hideInactiveRemoteWorkspaces)
    })
    return () => { cancelled = true }
  }, [advancedModalOpen, effectiveClient])

  const readModalField = useCallback(<T,>(
    field: SettingsFieldName,
    isValid: (v: unknown) => v is T,
    fallback: T,
  ): { value: T; locked: boolean; fromFile: boolean } => {
    const fv = adminFields?.[field]
    const locked = fv?.locked === true
    const fromFile = fv?.fromFile === true
    const candidates: unknown[] = locked
      ? [fv?.value, config.rowValue(field), fallback]
      : [
          Object.hasOwn(advOverrides, field) ? advOverrides[field] : undefined,
          config.rowValue(field),
          fv?.value,
          field === 'hideInactiveRemoteWorkspaces' ? clientHideInactive : undefined,
          fallback,
        ]
    for (const candidate of candidates) {
      if (isValid(candidate)) return { value: candidate, locked, fromFile }
    }
    return { value: fallback, locked, fromFile }
  }, [adminFields, advOverrides, clientHideInactive, config])

  const hideInactiveState = readModalField('hideInactiveRemoteWorkspaces', isBooleanValue, true)
  const telemetryEnabledState = readModalField('telemetryEnabled', isBooleanValue, true)
  const idleHoursState = readModalField('idleHours', isValidIdleHours, 48)
  const autoShareModalState = readModalField('autoShareNewSessions', isBooleanValue, false)
  const allowRemoteWorkspaceManageModalState = readModalField('allowRemoteWorkspaceManage', isBooleanValue, true)
  const workspaceRootsState = readModalField('remoteWorkspaceRoots', isValidWorkspaceRootsValue, [] as string[])
  const workspaceRootsBaseline = normalizeWorkspaceRootsArray(workspaceRootsState.value)
  const workspaceRootsText = WORKSPACE_ROOTS_FIELD_SPEC.format(workspaceRootsBaseline)
  const pushEnabledState = readModalField('pushEnabled', isBooleanValue, true)
  const pushSessionNameState = readModalField('pushSessionName', isBooleanValue, false)
  const pushSummaryState = readModalField('pushSummary', isBooleanValue, false)
  const pushTurnEndState = readModalField('pushTurnEnd', isBooleanValue, false)
  const pushToolState = readModalField('pushTool', isBooleanValue, true)
  const pushDebounceState = readModalField('pushDebounceMs', isValidDebounceMs, 15000)
  const langState = readModalField('lang', isValidPushLang, 'auto')
  const pushOff = !pushEnabledState.value

  const prevAdvModalOpenRef = useRef(false)
  const lastSyncedIdleRef = useRef(48)
  const lastSyncedDebounceRef = useRef(15000)
  const lastSyncedRootsRef = useRef('')
  useEffect(() => {
    if (!advancedModalOpen) {
      if (prevAdvModalOpenRef.current) {
        prevAdvModalOpenRef.current = false
        setAdvOverrides({})
        setIdleHoursInvalid(false)
        setPushDebounceInvalid(false)
        setWorkspaceRootsInvalid(false)
        setTelemetryModalSaveError(null)
      }
      return
    }
    const justOpened = !prevAdvModalOpenRef.current
    prevAdvModalOpenRef.current = true
    if (justOpened) {
      void refreshTelemetryPreview()
    }
    if (justOpened || lastSyncedIdleRef.current !== idleHoursState.value) {
      lastSyncedIdleRef.current = idleHoursState.value
      setIdleHoursDraft(String(idleHoursState.value))
      setIdleHoursInvalid(false)
    }
    if (justOpened || lastSyncedDebounceRef.current !== pushDebounceState.value) {
      lastSyncedDebounceRef.current = pushDebounceState.value
      setPushDebounceDraft(String(pushDebounceState.value))
      setPushDebounceInvalid(false)
    }
    if (justOpened || lastSyncedRootsRef.current !== workspaceRootsText) {
      lastSyncedRootsRef.current = workspaceRootsText
      setWorkspaceRootsDraft(workspaceRootsText)
      setWorkspaceRootsInvalid(false)
    }
  }, [advancedModalOpen, idleHoursState.value, pushDebounceState.value, workspaceRootsText, refreshTelemetryPreview])

  const saveModalBoolean = async (
    field:
      | 'hideInactiveRemoteWorkspaces'
      | 'autoShareNewSessions'
      | 'allowRemoteWorkspaceManage'
      | 'pushEnabled'
      | 'pushSessionName'
      | 'pushSummary'
      | 'pushTurnEnd'
      | 'pushTool'
      | 'telemetryEnabled',
    next: boolean,
  ): Promise<void> => {
    if (disabled || advBusyField !== null) return
    if (adminFields?.[field]?.locked === true) return
    const hadOverride = Object.hasOwn(advOverrides, field)
    const prevOverride = advOverrides[field]
    if (field === 'telemetryEnabled') {
      if (telemetryViaBlocked || telemetryPreview?.envDisabled === true) return
      setTelemetryModalSaveError(null)
      setAdvBusyField('telemetryEnabled')
      try {
        if (!next) {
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
            const refreshed = ackPreview === null ? await refreshTelemetryPreview() : ackPreview
            if (refreshed?.effectiveEnabled === false) {
              setAdvOverrides((prev) => ({ ...prev, telemetryEnabled: false }))
            }
            setTelemetryModalSaveError('saveFailed')
            return
          }
          setAdvOverrides((prev) => ({ ...prev, telemetryEnabled: false }))
          try {
            await props.saveRowFields({ telemetryEnabled: false })
            if (!effectiveClient) await loadHostStatus()
          } catch {
            const refreshed = await refreshTelemetryPreview()
            const effective = (refreshed ?? ackPreview)?.effectiveEnabled
            if (effective === false) {
              setAdvOverrides((prev) => ({ ...prev, telemetryEnabled: false }))
            } else {
              setAdvOverrides((prev) => {
                const copy = { ...prev }
                if (hadOverride) copy.telemetryEnabled = prevOverride
                else delete copy.telemetryEnabled
                return copy
              })
            }
            setTelemetryModalSaveError(effective === false ? 'rowSyncFailed' : 'saveFailed')
          }
          return
        }

        setAdvOverrides((prev) => ({ ...prev, telemetryEnabled: true }))
        try {
          await props.saveRowFields({ telemetryEnabled: true })
        } catch {
          await refreshTelemetryPreview()
          setAdvOverrides((prev) => {
            const copy = { ...prev }
            if (hadOverride) copy.telemetryEnabled = prevOverride
            else delete copy.telemetryEnabled
            return copy
          })
          setTelemetryModalSaveError('saveFailed')
          return
        }
        try {
          const res = await fetch(CLIENT_TELEMETRY_ACK_ROUTE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: true, persist: true, disclosed: true }),
          })
          const body = (await res.json().catch(() => null)) as (TelemetryPreviewBody & { data?: TelemetryPreviewBody }) | null
          const ackPreview = res.ok ? (body?.ok === true ? body : null) : (body?.data?.ok === true ? body.data : null)
          if (ackPreview !== null) setTelemetryPreview(ackPreview)
          if (!res.ok || body?.ok !== true || body?.applied === false) {
            const refreshed = ackPreview === null ? await refreshTelemetryPreview() : ackPreview
            if (refreshed?.effectiveEnabled !== true) {
              setAdvOverrides((prev) => {
                const copy = { ...prev }
                if (hadOverride) copy.telemetryEnabled = prevOverride
                else delete copy.telemetryEnabled
                return copy
              })
            }
            setTelemetryModalSaveError('saveFailed')
            return
          }
          if (!effectiveClient) await loadHostStatus()
        } catch {
          await refreshTelemetryPreview()
          setAdvOverrides((prev) => {
            const copy = { ...prev }
            if (hadOverride) copy.telemetryEnabled = prevOverride
            else delete copy.telemetryEnabled
            return copy
          })
          setTelemetryModalSaveError('saveFailed')
        }
      } finally {
        setAdvBusyField(null)
      }
      return
    }
    const prevAutoShare = autoShare
    const prevAllowRemoteWsManage = allowRemoteWorkspaceManage
    setAdvOverrides((prev) => ({ ...prev, [field]: next }))
    if (field === 'autoShareNewSessions') setAutoShare(next)
    if (field === 'allowRemoteWorkspaceManage') setAllowRemoteWorkspaceManage(next)
    setAdvBusyField(field)
    try {
      await props.saveRowFields({ [field]: next })
      if (field === 'allowRemoteWorkspaceManage') allowRemoteWorkspaceManageTouchedRef.current = false
      if (field === 'hideInactiveRemoteWorkspaces') {
        setClientHideInactive(next)
        notifyClientConfigChanged()
      }
      if (!effectiveClient) await loadHostStatus()
    } catch {
      if (field === 'autoShareNewSessions') setAutoShare(prevAutoShare)
      if (field === 'allowRemoteWorkspaceManage') setAllowRemoteWorkspaceManage(prevAllowRemoteWsManage)
      setAdvOverrides((prev) => {
        const copy = { ...prev }
        if (hadOverride) copy[field] = prevOverride
        else delete copy[field]
        return copy
      })
    } finally {
      setAdvBusyField(null)
    }
  }

  const saveModalSelect = async (field: 'lang', next: string): Promise<void> => {
    if (disabled || advBusyField !== null) return
    if (!isValidPushLang(next)) return
    if (adminFields?.[field]?.locked === true) return
    const hadOverride = Object.hasOwn(advOverrides, field)
    const prevOverride = advOverrides[field]
    setAdvOverrides((prev) => ({ ...prev, [field]: next }))
    setAdvBusyField(field)
    try {
      await props.saveRowFields({ [field]: next })
      if (!effectiveClient) await loadHostStatus()
    } catch {
      setAdvOverrides((prev) => {
        const copy = { ...prev }
        if (hadOverride) copy[field] = prevOverride
        else delete copy[field]
        return copy
      })
    } finally {
      setAdvBusyField(null)
    }
  }

  const commitNumericField = async (field: 'idleHours' | 'pushDebounceMs', rawText: string): Promise<void> => {
    if (disabled || advBusyField !== null) return
    if (adminFields?.[field]?.locked === true) return
    const spec = field === 'idleHours' ? IDLE_HOURS_FIELD_SPEC : PUSH_DEBOUNCE_FIELD_SPEC
    const currentValue = field === 'idleHours' ? idleHoursState.value : pushDebounceState.value
    const setInvalid = field === 'idleHours' ? setIdleHoursInvalid : setPushDebounceInvalid
    const setDraft = field === 'idleHours' ? setIdleHoursDraft : setPushDebounceDraft
    const parsed = spec.parse(rawText)
    if (parsed === undefined) {
      setInvalid(true)
      return
    }
    setInvalid(false)
    if (parsed.kind === 'set' && parsed.value === currentValue) {
      setDraft(String(currentValue))
      return
    }
    const hadOverride = Object.hasOwn(advOverrides, field)
    const prevOverride = advOverrides[field]
    setAdvBusyField(field)
    try {
      if (parsed.kind === 'clear') {
        setAdvOverrides((prev) => {
          const copy = { ...prev }
          delete copy[field]
          return copy
        })
        await props.saveRowFields({}, { unset: [field] })
        const fallbackValue = field === 'idleHours' ? 48 : 15000
        setDraft(String(fallbackValue))
      } else {
        const nextNum = parsed.value as number
        setAdvOverrides((prev) => ({ ...prev, [field]: nextNum }))
        setDraft(String(nextNum))
        await props.saveRowFields({ [field]: nextNum })
      }
      if (!effectiveClient) await loadHostStatus()
    } catch {
      setAdvOverrides((prev) => {
        const copy = { ...prev }
        if (hadOverride) copy[field] = prevOverride
        else delete copy[field]
        return copy
      })
    } finally {
      setAdvBusyField(null)
    }
  }

  const modalFieldMeta = (field: SettingsFieldName): ReactNode => {
    const fv = adminFields?.[field]
    if (fv === undefined || (!fv.fromFile && !fv.locked)) return null
    return (
      <>
        {fv.fromFile ? <span className="zr-wizard-hint">{t('settings.sourceFileBadge')}</span> : null}
        {fv.locked ? <span className="zr-wizard-advError" data-invalid="true">{t('settings.sourceEnvBadge')}</span> : null}
      </>
    )
  }

  const commitWorkspaceRootsField = async (rawText: string): Promise<void> => {
    if (disabled || advBusyField !== null) return
    if (adminFields?.remoteWorkspaceRoots?.locked === true) return
    if (rawText === workspaceRootsText) {
      setWorkspaceRootsInvalid(false)
      return
    }
    const parsed = WORKSPACE_ROOTS_FIELD_SPEC.parse(rawText)
    if (parsed === undefined) {
      setWorkspaceRootsInvalid(true)
      return
    }
    setWorkspaceRootsInvalid(false)
    const nextText = parsed.kind === 'clear' ? '' : WORKSPACE_ROOTS_FIELD_SPEC.format(parsed.value)
    const parsedArray = parsed.kind === 'clear' ? [] : (parsed.value as string[])
    if (sameStringList(parsedArray, workspaceRootsBaseline)) {
      setWorkspaceRootsDraft(workspaceRootsText)
      return
    }
    const hadOverride = Object.hasOwn(advOverrides, 'remoteWorkspaceRoots')
    const prevOverride = advOverrides.remoteWorkspaceRoots
    setAdvBusyField('remoteWorkspaceRoots')
    try {
      if (parsed.kind === 'clear') {
        setAdvOverrides((prev) => {
          const copy = { ...prev }
          delete copy.remoteWorkspaceRoots
          return copy
        })
        await props.saveRowFields({}, { unset: ['remoteWorkspaceRoots'] })
        setWorkspaceRootsDraft('')
        lastSyncedRootsRef.current = ''
      } else {
        const nextRoots = parsed.value as string[]
        setAdvOverrides((prev) => ({ ...prev, remoteWorkspaceRoots: nextRoots }))
        setWorkspaceRootsDraft(nextText)
        lastSyncedRootsRef.current = nextText
        await props.saveRowFields({ remoteWorkspaceRoots: nextRoots })
      }
      hostWorkspaceRootsTouchedRef.current = false
      if (!effectiveClient) await loadHostStatus()
    } catch {
      setAdvOverrides((prev) => {
        const copy = { ...prev }
        if (hadOverride) copy.remoteWorkspaceRoots = prevOverride
        else delete copy.remoteWorkspaceRoots
        return copy
      })
    } finally {
      setAdvBusyField(null)
    }
  }

  const idleHoursDirty = idleHoursDraft !== String(idleHoursState.value) && !idleHoursInvalid
  const pushDebounceDirty = pushDebounceDraft !== String(pushDebounceState.value) && !pushDebounceInvalid
  const parsedWorkspaceRootsDraft = workspaceRootsDraft === workspaceRootsText
    ? undefined
    : WORKSPACE_ROOTS_FIELD_SPEC.parse(workspaceRootsDraft)
  const workspaceRootsDirty = workspaceRootsDraft === workspaceRootsText
    ? false
    : parsedWorkspaceRootsDraft === undefined
      ? true
      : !sameStringList(
          parsedWorkspaceRootsDraft.kind === 'clear' ? [] : (parsedWorkspaceRootsDraft.value as string[]),
          workspaceRootsBaseline,
        )

  // Opening Advanced options supersedes any lingering hosted ticket dialog so
  // the old ticket never paints under the newer modal.
  const openAdvancedModal = (): void => {
    setHostedTicketModal(null)
    setAdvancedModalOpen(true)
  }

  // WizardCard overlays render at z-index 1000; opening any of them must
  // invalidate an in-flight overview ticket request so a late response cannot
  // steal focus/Escape from the card on top.
  const openWizardCard = (next: 'proxy' | 'token' | 'migrate' | 'portforward'): void => {
    modalTicketSeqRef.current += 1
    setHostedTicketModal(null)
    setCard(next)
  }

  const openWizardAt = (targetStep: WizardStep, options?: { role?: WizardRole; target?: 'web' | 'desktop-client'; keepPeerRole?: boolean; resumePeerSelect?: boolean }): void => {
    setFormError(null)
    setPeerInlineView((current) => (current === 'advanced' ? 'self-hosted' : current))
    setPeerResumeToSelect(options?.resumePeerSelect ?? true)
    allowRemoteWorkspaceManageTouchedRef.current = false
    hostWorkspaceRootsTouchedRef.current = false
    const nextRole = targetStep === 'pick' ? (options?.role ?? 'peer') : (options?.role ?? wizardRole)
    if (targetStep === 'pick') setWizardRole(nextRole)
    else if (options?.role !== undefined) setWizardRole(options.role)
    if (options?.target !== undefined) setPairTarget(options.target)
    if (options?.keepPeerRole !== undefined) setKeepPeerRole(options.keepPeerRole)
    setAdvancedDetailsOpen(
      OFFICIAL_GATEWAY === ''
      || nextRole === 'client'
      || (nextRole === 'host' && path !== 'lan'),
    )
    setStep(targetStep)
    setModalOpen(true)
  }

  const openWizardFromOnboardingRef = useRef<(focus: OpenWizardFocus) => void>(() => {})
  openWizardFromOnboardingRef.current = (focus: OpenWizardFocus): void => {
    setPeerFail(null)
    if (focus === 'official_oauth') {
      setPeerSelfHosted(false)
      setPeerOAuthGeneration((generation) => generation + 1)
      openWizardAt('pick', { role: 'peer', resumePeerSelect: true })
      setAdvancedDetailsOpen(false)
    } else {
      openWizardAt('pick', { role: 'peer' })
    }
  }

  useEffect(() => {
    const pending = consumePendingOpenWizardFocus()
    if (pending !== null) openWizardFromOnboardingRef.current(pending)
    const onOpenWizard = (event: Event): void => {
      const detail = (event as CustomEvent<OpenWizardEventDetail | undefined>).detail
      consumePendingOpenWizardFocus()
      openWizardFromOnboardingRef.current(detail?.focus ?? 'default')
    }
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    window.addEventListener(OPEN_WIZARD_EVENT, onOpenWizard)
    return () => window.removeEventListener?.(OPEN_WIZARD_EVENT, onOpenWizard)
  }, [])

  // MS-8: 「+ 添加服务端」 — a BLANK pairing form on step 2, so a stale
  // address or code from an earlier pairing can never ride into the new one.
  const openAddServerWizard = (): void => {
    setClientServerUrl('')
    setClientPairCode('')
    setClientClaimFail(null)
    openWizardAt('configure', { role: 'client' })
  }

  const goalDisabled = disabled || peerBusy
  const selectGoal = useCallback((goal: 'official' | 'lan'): void => {
    if (goal === 'official') {
      setFormError(null)
      setPeerFail(null)
      setWizardRole('peer')
      setPeerInlineView('choose')
    } else {
      setFormError(null)
      setWizardRole('host')
      setKeepPeerRole(false)
      selectPath('lan')
    }
  }, [selectPath])
  const goalActiveValue = wizardRole === 'peer' && !showSelfHosted
    ? 'official'
    : wizardRole === 'host' && path === 'lan'
      ? 'lan'
      : null
  const goalRoving = useRovingList<'official' | 'lan'>({
    items: [
      ...(hasOfficialGateway ? [{ value: 'official' as const, disabled: goalDisabled }] : []),
      { value: 'lan' as const, disabled: goalDisabled },
    ],
    activeValue: goalActiveValue,
    onSelect: selectGoal,
  })

  const nonPeerRoleOptions = ROLE_OPTIONS.filter(([role]) => role !== 'peer')
  const selectAdvancedRole = useCallback((nextRole: 'peer-self-hosted' | (typeof ROLE_OPTIONS)[number][0]): void => {
    setFormError(null)
    if (nextRole === 'peer-self-hosted') {
      setWizardRole('peer')
      setPeerInlineView('self-hosted')
    } else {
      setWizardRole(nextRole)
      setKeepPeerRole(false)
    }
  }, [])
  const roleRoving = useRovingList<'peer-self-hosted' | (typeof ROLE_OPTIONS)[number][0]>({
    items: [
      ...(hasOfficialGateway ? [{ value: 'peer-self-hosted' as const, disabled }] : []),
      ...nonPeerRoleOptions.map(([roleValue]) => ({ value: roleValue, disabled })),
    ],
    activeValue: goalActiveValue !== null
      ? null
      : wizardRole === 'peer' && showSelfHosted
        ? 'peer-self-hosted'
        : wizardRole === 'peer'
          ? null
          : wizardRole,
    onSelect: selectAdvancedRole,
  })

  const pathRoving = useRovingList<(typeof PATH_OPTIONS)[number][0]>({
    items: PATH_OPTIONS.map(([value]) => ({ value, disabled })),
    activeValue: path,
    onSelect: selectPath,
  })

  return (
    <div data-zen-remote="wizard">
      <div className="zr-wizard-header">
        <div className="zr-wizard-headerText">
          <p className="zr-wizard-title">{t('wizard.title')}</p>
          <p className="zr-wizard-subtitle">{t('wizard.subtitle')}</p>
        </div>
        <div className="zr-wizard-statusBadge" data-state={statusSummary.state}>
          {renderExceptionDot(statusSummary.state)}
          <span>{statusSummary.text}</span>
        </div>
      </div>

      {viaGateway && !statusFailed ? <p className="zr-wizard-notice">
        {t('wizard.remoteOnly')}
      </p> : null}
      {notWired ? <p className="zr-wizard-notice">{t('wizard.notWired')}</p> : null}
      {overviewDegradedBanner.kind === 'degraded' ? (
        <div className="zr-wizard-degradedBanner" data-zen-remote="overview-degraded-banner" role="alert">
          <div className="zr-wizard-degradedBody">
            {renderExceptionDot('pending')}
            <span>{overviewDegradedBanner.reason}</span>
          </div>
          <button
            type="button"
            className="zr-wizard-btn"
            disabled={overviewDegradedBanner.retrying}
            onClick={overviewDegradedBanner.onRetry}
          >
            {overviewDegradedBanner.retrying ? t('settings.client.statusRefreshing') : t('wizard.peer.pairing.retry')}
          </button>
        </div>
      ) : null}

      {configured ? (
        effectiveClient ? (
          <>
            <div className="zr-wizard-overviewGrid" data-degraded={overviewIsDegraded ? 'true' : undefined}>
              <div className="zr-wizard-overviewItem">
                <p className="zr-wizard-overviewLabel">{t('wizard.overview.roleLabel')}</p>
                <p className="zr-wizard-overviewValue">{t('wizard.role.client')}</p>
                <p className="zr-wizard-overviewSub">{clientDeviceName.trim() !== '' ? clientDeviceName : t('settings.client.deviceNameDefault')}</p>
              </div>
              <div className="zr-wizard-overviewItem">
                <p className="zr-wizard-overviewLabel">{t('wizard.overview.clientSyncLabel')}</p>
                <p className="zr-wizard-overviewValue">
                  {renderExceptionDot(clientLights.sync)}
                  <span>
                    {clientLights.sync === 'pass'
                      ? t('wizard.overview.syncOk')
                      : clientLights.sync === 'fail'
                        ? t('wizard.overview.syncBad')
                        : t('wizard.overview.syncPending')}
                  </span>
                </p>
                <p className="zr-wizard-overviewSub">{t(LIGHT_LABEL[clientLights.sync])}</p>
              </div>
              <div className="zr-wizard-overviewItem">
                <p className="zr-wizard-overviewLabel">{t('wizard.overview.clientConnLabel')}</p>
                <p className="zr-wizard-overviewValue">
                  {renderExceptionDot(poolSummary.connectionLight)}
                  <span>{t('wizard.overview.clientOnlineCount', { online: poolSummary.onlineCount, total: poolSummary.totalCount })}</span>
                </p>
                <p className="zr-wizard-overviewSub">
                  {poolSummary.totalCount === 0
                    ? t('settings.client.statusUnpaired')
                    : poolSummary.offlineCount === 0 && poolSummary.revokedCount === 0
                      ? t('wizard.overview.clientAllOnline')
                      : (
                        <span className="zr-wizard-metaRow">
                          {poolSummary.offlineCount > 0 ? <span>{t('wizard.overview.clientOfflineCount', { count: poolSummary.offlineCount })}</span> : null}
                          {poolSummary.revokedCount > 0 ? <span>{t('wizard.overview.clientRevokedCount', { count: poolSummary.revokedCount })}</span> : null}
                        </span>
                      )}
                </p>
              </div>
              <div className="zr-wizard-overviewItem">
                <div className="zr-wizard-overviewHead">
                  <p className="zr-wizard-overviewLabel">{t('wizard.overview.clientServersLabel')}</p>
                  <button
                    type="button"
                    className="zr-wizard-linkBtn"
                    onClick={() => {
                      setServerActionFailed(false)
                      setServersModalOpen(true)
                    }}
                  >
                    {t('wizard.overview.manageServers')}
                  </button>
                </div>
                <p className="zr-wizard-overviewValue" data-limit={poolSummary.limitReached ? 'true' : undefined}>
                  {renderExceptionDot(poolSummary.serversLight)}
                  <span>
                    {poolSummary.limitReached
                      ? t('wizard.overview.clientPairedFull', { count: poolSummary.totalCount, max: poolSummary.maxServers })
                      : t('settings.client.poolCount', { count: poolSummary.totalCount, max: poolSummary.maxServers })}
                  </span>
                </p>
                <p className="zr-wizard-overviewSub" data-limit={poolSummary.limitReached ? 'true' : undefined}>
                  {poolSummary.limitReached
                    ? t('wizard.overview.limitNote', { max: poolSummary.maxServers })
                    : serverRows.length === 0
                      ? t('settings.client.serversEmpty', { max: poolSummary.maxServers })
                      : t('wizard.overview.clientPairedNames', {
                          names: serverRows.map((server) => (server.displayName !== '' ? server.displayName : server.serverUrl)).join('、'),
                          max: poolSummary.maxServers,
                        })}
                </p>
              </div>
            </div>

            <div className="zr-wizard-footer">
              <div className="zr-wizard-row">
                <button
                  type="button"
                  className="zr-wizard-btn"
                  disabled={clientRefreshing}
                  onClick={() => { void loadClientStatus({ manual: true }) }}
                >
                  {clientRefreshing ? t('settings.client.statusRefreshing') : t('settings.client.statusRefresh')}
                </button>
                <button
                  type="button"
                  className="zr-wizard-btn"
                  onClick={() => openWizardAt('pick', { role: 'client' })}
                >
                  {t('wizard.overview.reconfigure')}
                </button>
                <button
                  type="button"
                  className="zr-wizard-btn"
                  onClick={() => openAdvancedModal()}
                >
                  {t('wizard.advancedOptions')}
                </button>
              </div>
              <div className="zr-wizard-row">
                <button
                  type="button"
                  className="zr-wizard-btn zr-wizard-btnPrimary"
                  disabled={poolSummary.limitReached}
                  onClick={openAddServerWizard}
                >
                  {t('wizard.overview.addServer')}
                </button>
              </div>
            </div>
          </>
        ) : effectivePeer ? (
          /* --- the peer node's resident network overview: the mesh
              half on top; the phone-PWA half keeps rendering BELOW through
              the shared `!clientRole` settings surfaces, and the wizard's
              own host tiles are simply not this machine's --- */
          <>
            {hasOfficialGateway && peerView?.joinedOfficialViaInvite === true ? (
              <div
                className="zr-wizard-notice"
                data-tone="warn"
                role="status"
                data-zen-remote="peer-invite-migration-banner"
                style={{ marginBottom: 12 }}
              >
                <p style={{ margin: '0 0 4px', fontWeight: 600 }}>{t('wizard.peer.inviteMigrationTitle')}</p>
                <p style={{ margin: '0 0 8px' }}>{t('wizard.peer.inviteMigrationBody')}</p>
                <button
                  type="button"
                  className="zr-wizard-btn zr-wizard-btnPrimary"
                  disabled={disabled}
                  onClick={() => {
                    setPeerFail(null)
                    setPeerSelfHosted(false)
                    setPeerOAuthGeneration((generation) => generation + 1)
                    openWizardAt('pick', { role: 'peer', resumePeerSelect: true })
                  }}
                >
                  {t('wizard.peer.inviteMigrationCta')}
                </button>
              </div>
            ) : null}
            {peerView?.revokedNotice !== undefined ? (
              <div className="zr-wizard-notice zr-wizard-row" data-tone="error" role="alert" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <span>{t('wizard.peer.revokedBanner', { name: peerView.revokedNotice.deviceName })}</span>
                <button
                  type="button"
                  className="zr-wizard-btn"
                  disabled={peerDismissBusy}
                  onClick={() => { void dismissPeerRevoked() }}
                >
                  {t('wizard.peer.dismissRevoked')}
                </button>
              </div>
            ) : null}
            {peerLeaveNote !== undefined ? (
              <p className="zr-wizard-notice" style={{ marginBottom: 12 }}>{peerLeaveNote}</p>
            ) : null}
            <div className="zr-wizard-overviewGrid" data-degraded={overviewIsDegraded ? 'true' : undefined}>
              <div className="zr-wizard-overviewItem">
                <div className="zr-wizard-overviewHead">
                  <p className="zr-wizard-overviewLabel">{t('wizard.overview.roleLabel')}</p>
                  {renamingSelfDraft === null ? (
                    <button
                      type="button"
                      className="zr-wizard-linkBtn"
                      disabled={disabled || renamingSelfBusy}
                      onClick={() => setRenamingSelfDraft(hostName.trim())}
                    >
                      {t('settings.deviceRename')}
                    </button>
                  ) : null}
                </div>
                <p className="zr-wizard-overviewValue">{t('wizard.role.peer')}</p>
                {renamingSelfDraft !== null ? (
                  <div className="zr-wizard-row" style={{ marginTop: 6 }}>
                    <input
                      className="zr-wizard-input"
                      style={{ flex: 1, minWidth: 110 }}
                      aria-label={t('wizard.client.deviceName')}
                      placeholder={t('wizard.client.deviceNamePlaceholder')}
                      maxLength={64}
                      value={renamingSelfDraft}
                      disabled={renamingSelfBusy}
                      autoFocus
                      onChange={(event) => setRenamingSelfDraft(event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') void saveSelfDeviceName(renamingSelfDraft)
                        if (event.key === 'Escape') setRenamingSelfDraft(null)
                      }}
                    />
                    <button
                      type="button"
                      className="zr-wizard-btn zr-wizard-btnPrimary"
                      disabled={renamingSelfBusy}
                      onClick={() => { void saveSelfDeviceName(renamingSelfDraft) }}
                    >
                      {t('settings.renameSave')}
                    </button>
                    <button
                      type="button"
                      className="zr-wizard-btn"
                      disabled={renamingSelfBusy}
                      onClick={() => setRenamingSelfDraft(null)}
                    >
                      {t('settings.renameCancel')}
                    </button>
                  </div>
                ) : (
                  <p className="zr-wizard-overviewSub">
                    {viaGateway ? (
                      hostName.trim() || currentOrigin || '—'
                    ) : hostName.trim() !== '' ? (
                      <span className="zr-wizard-metaRow">
                        <span>{hostName.trim()}</span>
                        {peerView?.nodeId ? <code className="zr-wizard-monoId">{peerView.nodeId}</code> : null}
                      </span>
                    ) : peerView?.configured === false ? (
                      t('wizard.peer.notJoined')
                    ) : peerView?.nodeId ? (
                      <code className="zr-wizard-monoId">{peerView.nodeId}</code>
                    ) : (
                      '—'
                    )}
                  </p>
                )}
              </div>
              <div className="zr-wizard-overviewItem">
                <p className="zr-wizard-overviewLabel">{t('wizard.overview.peerNetworkLabel')}</p>
                <p className="zr-wizard-overviewValue">
                  {peerNetworkText !== undefined ? renderExceptionDot(peerLights.admission) : null}
                  <span>{peerNetworkText === undefined ? '—' : (peerNetworkName !== '' ? peerNetworkName : peerNetworkText)}</span>
                </p>
                <p className="zr-wizard-overviewSub">
                  {peerNetworkName !== '' ? (
                    <span className="zr-wizard-metaRow">
                      {peerNetworkText !== undefined ? <span>{peerNetworkText}</span> : null}
                      {peerNetworkId !== '' ? <code className="zr-wizard-monoId">{peerNetworkId}</code> : null}
                    </span>
                  ) : (
                    peerNetworkId !== '' ? <code className="zr-wizard-monoId">{peerNetworkId}</code> : ''
                  )}
                </p>
                {peerView?.gatewayState === 'paused' && peerView.pauseReason === 'quota' ? (
                  <div className="zr-wizard-notice" data-tone="warn" role="status" style={{ marginTop: 8 }}>
                    <p style={{ margin: '0 0 6px' }}>{t('wizard.peer.pausedQuotaHint')}</p>
                    <div className="zr-wizard-row" style={{ gap: 8 }}>
                      {(peerView.versionSync?.gatewayConsoleUrl || safeGatewayHref(peerView.gatewayOrigin)) ? (
                        <a
                          className="zr-wizard-link"
                          href={peerView.versionSync?.gatewayConsoleUrl || safeGatewayHref(peerView.gatewayOrigin) || undefined}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {t('wizard.peer.pausedQuotaConsole')}
                        </a>
                      ) : null}
                      <button
                        type="button"
                        className="zr-wizard-btn"
                        disabled={peerBusyNode !== null}
                        onClick={() => { void runPeerNodeAction(CLIENT_PEER_REPROBE_ROUTE, 'all', {}) }}
                      >
                        {t('wizard.peer.pausedQuotaRetry')}
                      </button>
                    </div>
                  </div>
                ) : null}
                {peerView?.clockSkew === true ? (
                  <p className="zr-wizard-notice" data-tone="warn" role="status" style={{ marginTop: 8 }}>
                    {t('wizard.peer.clockSkewBanner')}
                  </p>
                ) : null}
                {peerView?.gatewayState === 'authorized' && peerView.relayQuotaExhausted === true ? (
                  <p className="zr-wizard-notice" data-tone="warn" role="status" style={{ marginTop: 8 }}>
                    {t('wizard.peer.relayQuotaExhaustedBanner')}
                  </p>
                ) : null}
              </div>
              <div className="zr-wizard-overviewItem">
                <p className="zr-wizard-overviewLabel">{t('wizard.overview.peerConnLabel')}</p>
                <p className="zr-wizard-overviewValue">
                  {peerCounts === undefined ? (
                    <span>—</span>
                  ) : onlineCount === 0 ? (
                    <>
                      {renderExceptionDot(peerConnectionLight)}
                      <span>{t('wizard.overview.peerConnNone')}</span>
                    </>
                  ) : (
                    <>
                      {renderExceptionDot(peerConnectionLight)}
                      <span className="zr-wizard-metaRow">
                        <span>{t('wizard.overview.peerConnDirect', { count: String(peerCounts.directCount) })}</span>
                        <span>{t('wizard.overview.peerConnRelay', { count: String(peerCounts.relayCount) })}</span>
                      </span>
                    </>
                  )}
                </p>
                <p className="zr-wizard-overviewSub">
                  {peerCounts && peerCounts.peerCount > 0 && networkCount !== undefined
                    ? t('wizard.overview.peerDiscoveredCount', { total: String(peerCounts.peerCount) })
                    : ''}
                </p>
              </div>
              <div className="zr-wizard-overviewItem">
                <div className="zr-wizard-overviewHead">
                  <p className="zr-wizard-overviewLabel">{t('wizard.overview.peerDevicesLabel')}</p>
                  <button
                    type="button"
                    className="zr-wizard-linkBtn"
                    disabled={disabled}
                    onClick={() => {
                      setPeerActionFailed(false)
                      setPeerNotice(undefined)
                      setPeerDevicesModalOpen(true)
                    }}
                  >
                    {t('wizard.peer.devicesModalTitle')}
                  </button>
                </div>
                <p className="zr-wizard-overviewValue" data-limit={peerSummary.limitReached ? 'true' : undefined}>
                  {networkCount !== undefined ? (
                    <>
                      {renderExceptionDot(viaGateway ? peerLights.admission : peerSummary.devicesLight)}
                      <span>{t('wizard.overview.peerNetworkCount', { count: String(networkCount) })}</span>
                    </>
                  ) : peerGatewayState === 'unconfigured' ? (
                    <>
                      {renderExceptionDot(viaGateway ? peerLights.admission : peerSummary.devicesLight)}
                      <span>{t('wizard.overview.peerNetworkNone')}</span>
                    </>
                  ) : (
                    <span>—</span>
                  )}
                </p>
                {peerCounts?.mountedCount !== undefined ? (
                  <p className="zr-wizard-overviewSub">
                    {t('wizard.overview.peerMountedCount', { count: String(peerCounts.mountedCount) })}
                  </p>
                ) : null}
                {peerSummary.limitReached === true || peerSummary.mismatchCount > 0 ? (
                  <p className="zr-wizard-overviewSub" data-limit={peerSummary.limitReached ? 'true' : undefined}>
                    {peerSummary.limitReached === true
                      ? t('wizard.overview.peerMountFull', { max: String(peerSummary.maxServers ?? '') })
                      : t('wizard.peer.devicePathMismatch')}
                  </p>
                ) : null}
                {peerSummary.limitReached === true && peerSummary.maxPeers !== undefined ? (
                  <p className="zr-wizard-overviewSub">
                    {t('wizard.overview.peerNetworkCapNote', { max: String(peerSummary.maxPeers) })}
                  </p>
                ) : null}
              </div>
            </div>

            <FormError className="zr-wizard-notice" data-tone="error" style={{ marginTop: 8 }}>
              {peerView?.gatewayState === 'incompatible' ? t('wizard.peer.incompatibleHint') : null}
            </FormError>

            {(() => {
              const peerVersionPrompt = shouldShowPeerVersionPrompt(peerView, isVersionDismissed)
              if (!peerVersionPrompt.showGateway && !peerVersionPrompt.showPlugin) return null
              return (
                <div className="zr-wizard-versionStack">
                  {peerVersionPrompt.showGateway && peerVersionPrompt.gatewayDismissKey !== null ? (
                    <div className="zr-wizard-versionPill" data-zen-remote="version-pill">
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
                      <div className="zr-wizard-row">
                        {peerVersionPrompt.consoleUrl !== null ? (
                          <a
                            className="zr-wizard-linkBtn"
                            href={peerVersionPrompt.consoleUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {t('wizard.peer.versionOpenConsole')}
                          </a>
                        ) : null}
                        <button
                          type="button"
                          className="zr-wizard-linkBtn"
                          onClick={() => dismissVersionKey(peerVersionPrompt.gatewayDismissKey)}
                        >
                          {t('wizard.peer.versionDismiss')}
                        </button>
                      </div>
                    </div>
                  ) : null}
                  {peerVersionPrompt.showPlugin && peerVersionPrompt.pluginTarget !== null && peerVersionPrompt.pluginDismissKey !== null ? (
                    <div className="zr-wizard-versionPill" data-zen-remote="version-pill">
                      <span>{t('wizard.peer.versionPluginBanner', { latest: peerVersionPrompt.pluginTarget })}</span>
                      <button
                        type="button"
                        className="zr-wizard-linkBtn"
                        onClick={() => dismissVersionKey(peerVersionPrompt.pluginDismissKey)}
                      >
                        {t('wizard.peer.versionDismiss')}
                      </button>
                    </div>
                  ) : null}
                </div>
              )
            })()}

            <div className="zr-wizard-footer">
              <div className="zr-wizard-row">
                <button
                  type="button"
                  className="zr-wizard-btn"
                  disabled={peerRefreshing}
                  onClick={() => { void refreshPeerOverview() }}
                >
                  {peerRefreshing ? t('settings.client.statusRefreshing') : t('settings.client.statusRefresh')}
                </button>
                <button
                  type="button"
                  className="zr-wizard-btn"
                  disabled={disabled}
                  onClick={() => openWizardAt('pick', { role: 'peer' })}
                >
                  {t('wizard.peer.switchRole')}
                </button>
                <button
                  type="button"
                  className="zr-wizard-btn"
                  disabled={disabled}
                  onClick={() => {
                    setPeerFail(null)
                    let isOfficialPeer = false
                    if (hasOfficialGateway) {
                      const peerOrigin = peerView?.gatewayOrigin ?? ''
                      try {
                        isOfficialPeer = peerOrigin === '' || new URL(peerOrigin).origin === new URL(OFFICIAL_GATEWAY).origin
                      } catch {
                        isOfficialPeer = false
                      }
                    }
                    if (isOfficialPeer) {
                      setPeerSelfHosted(false)
                      setPeerOAuthGeneration((generation) => generation + 1)
                      openWizardAt('pick', { role: 'peer', resumePeerSelect: true })
                    } else {
                      if (hasOfficialGateway) setPeerSelfHosted(true)
                      openWizardAt('pick', { role: 'peer', resumePeerSelect: true })
                    }
                  }}
                >
                  {t('wizard.peer.rejoin')}
                </button>
                <button
                  type="button"
                  className="zr-wizard-btn"
                  onClick={() => openAdvancedModal()}
                >
                  {t('wizard.advancedOptions')}
                </button>
              </div>
              <div className="zr-wizard-row zr-wizard-footerDangerGroup">
                <button
                  type="button"
                  className="zr-wizard-btn zr-wizard-btnDanger"
                  disabled={disabled || peerView?.configured !== true}
                  onClick={() => { confirmPeerLeave() }}
                >
                  {t('wizard.peer.leave')}
                </button>
              </div>
            </div>
            <FormError className="zr-wizard-notice" data-tone="error" style={{ marginTop: 8 }}>
              {peerActionFailed ? t('wizard.peer.actionFailed') : null}
            </FormError>

            {/* The peer page's LOWER section — phone / browser
                (PWA) access. This machine still runs the gateway half, so
                the QR pairing, the channel configuration and the device
                management stay reachable; the flows run under wizardRole
                'host' with keepPeerRole set, so every save writes
                `role: 'peer'` (targetHostSaveRole). */}
            <div className="zr-wizard-phoneSection" data-zen-remote="wizard-phone">
              <p className="zr-wizard-sectionTitle">{t('wizard.peer.pwaSectionTitle')}</p>
              {(hostedStatus?.pendingApprovals?.length ?? 0) > 0 ? (
                <div className="zr-wizard-inlineCard" data-zen-remote="wizard-hosted-pending">
                  <p className="zr-wizard-label">
                    {t('wizard.peer.pwaPendingTitle', { count: String(hostedStatus!.pendingApprovals!.length) })}
                  </p>
                  <ul className="zr-wizard-pendingList">
                    {hostedStatus!.pendingApprovals!.map((req) => (
                      <li key={req.id} className="zr-wizard-pendingItem">
                        <div className="zr-wizard-bridgeMeta">
                          <span className="zr-wizard-lightName">{req.name || t('wizard.peer.pwaPendingFallbackName')}</span>
                          <span className="zr-wizard-hint">
                            {[req.ip, t('wizard.pairingSeconds', { seconds: String(pairingSecondsLeft(req.expiresAt, now)) })].filter(Boolean).join(' · ')}
                          </span>
                        </div>
                        <div className="zr-wizard-row">
                          <button
                            type="button"
                            className="zr-wizard-btn zr-wizard-btnPrimary"
                            disabled={disabled || hostedActionBusyId !== null}
                            onClick={() => { void decideHostedPending(req.id, 'approve-hosted') }}
                          >
                            {t('wizard.peer.pwaApprove')}
                          </button>
                          <button
                            type="button"
                            className="zr-wizard-btn"
                            disabled={disabled || hostedActionBusyId !== null}
                            onClick={() => { void decideHostedPending(req.id, 'reject-hosted') }}
                          >
                            {t('wizard.peer.pwaReject')}
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {overviewReadyUrl !== null ? (
                <>
                  <div className="zr-wizard-serviceInfo">
                    <span className="zr-wizard-lightName">
                      {t('wizard.peer.pwaHostedReadyLabel')}
                    </span>
                    <code className="zr-wizard-urlChip">{overviewReadyUrl}</code>
                    <button
                      type="button"
                      className="zr-wizard-linkBtn"
                      onClick={() => {
                        void hostedUrlCopy.copy(overviewReadyUrl)
                      }}
                    >
                      {hostedUrlCopy.copied ? t('wizard.card.copied') : t('wizard.peer.pwaCopyUrl')}
                    </button>
                  </div>
                  {!viaGateway && statusFailed ? (
                    <p className="zr-wizard-hint" data-zen-remote="wizard-phone-degraded-note" role="status">
                      {t('wizard.overview.degradedPwaNote')}
                    </p>
                  ) : null}
                  {hostedUrlCopy.failed ? (
                    <p className="zr-wizard-notice" data-tone="error" role="alert">
                      {t('wizard.card.copyFailed')}
                    </p>
                  ) : null}
                  {allDevices.length > 0 ? (
                    <div className="zr-wizard-hint zr-wizard-metaRow">
                      <span>{t('wizard.overview.devicesWebCount', { count: String(webDeviceCount) })}</span>
                      <span>{t('wizard.overview.devicesDesktopCount', { count: String(desktopDevices.length) })}</span>
                    </div>
                  ) : (
                    <p className="zr-wizard-hint">{t('wizard.overview.devicesNone')}</p>
                  )}
                  <div className="zr-wizard-row">
                    <button
                      type="button"
                      className="zr-wizard-btn zr-wizard-btnPrimary"
                      disabled={disabled || hostedTicketBusy}
                      onClick={() => { void mintHostedTicket() }}
                    >
                      {hostedTicketBusy ? t('settings.pairingGenerating') : t('wizard.peer.pwaDirectQr')}
                    </button>
                    <button
                      type="button"
                      className="zr-wizard-btn"
                      disabled={disabled || hostedWebPairBusy}
                      onClick={() => { void mintHostedWebPair() }}
                    >
                      {hostedWebPairBusy ? t('settings.pairingGenerating') : t('wizard.peer.pwaPairCode')}
                    </button>
                    <button
                      type="button"
                      className="zr-wizard-btn"
                      onClick={() => {
                        setDeviceError(false)
                        setRenamingDevice(null)
                        setDevicesModalOpen(true)
                      }}
                    >
                      {t('wizard.peer.managePairedDevices')}
                    </button>
                  </div>
                  <FormError className="zr-wizard-notice" data-tone="error">
                    {hostedTicketFailed || hostedWebPairFailed ? t('wizard.peer.actionFailed') : null}
                  </FormError>
                  {hostedWebPair !== null && hostedWebPair.expiresAt > now ? (
                    <div className="zr-wizard-inlineCard" data-zen-remote="wizard-hosted-pair-code">
                      <div className="zr-wizard-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                        <span className="zr-wizard-label">{t('wizard.peer.pwaPairCodeBoxTitle')}</span>
                        <span className="zr-wizard-countdown">
                          {t('wizard.pairingSeconds', { seconds: String(pairingSecondsLeft(hostedWebPair.expiresAt, now)) })}
                        </span>
                      </div>
                      <div className="zr-wizard-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                        <p className="zr-wizard-code" style={{ margin: 0 }}>{hostedWebPair.code}</p>
                        <button
                          type="button"
                          className="zr-wizard-btn"
                          disabled={disabled || hostedWebPairBusy}
                          onClick={() => {
                            if (hostedWebPairBusy) return
                            void hostedWebPairCopy.copy(hostedWebPair.code)
                          }}
                        >
                          {hostedWebPairCopy.copied ? t('wizard.card.copied') : t('wizard.card.copy')}
                        </button>
                      </div>
                      {hostedWebPairCopy.failed ? (
                        <p className="zr-wizard-notice" data-tone="error" role="alert">
                          {t('wizard.card.copyFailed')}
                        </p>
                      ) : null}
                      <p className="zr-wizard-hint" style={{ margin: 0 }}>{t('wizard.peer.pwaPairCodeHint')}</p>
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  {hostedPresentation.guidanceReasonKey !== null ? (
                    <div className="zr-wizard-guidance" data-zen-remote="pwa-hosted-guidance">
                      <div className="zr-wizard-serviceInfo">
                        <span
                          className="zr-wizard-dot"
                          data-state={hostedPresentation.guidance?.status === 'misconfigured' ? 'fail' : 'pending'}
                        />
                        <span className="zr-wizard-lightName">
                          {t(hostedPresentation.guidanceTitleKey ?? 'wizard.peer.pwaNotConfiguredTitle')}
                        </span>
                      </div>
                      <p className="zr-wizard-hint" style={{ margin: 0 }}>
                        {hostedPresentation.guidanceReasonKey === 'wizard.peer.pwaGuideRouteLimitReached'
                          && hostedPresentation.hostedRoutesUsed !== null
                          && hostedPresentation.hostedRoutesLimit !== null
                          ? t('wizard.peer.pwaGuideRouteLimitReachedWithCount', {
                              used: String(hostedPresentation.hostedRoutesUsed),
                              limit: String(hostedPresentation.hostedRoutesLimit),
                            })
                          : t(hostedPresentation.guidanceReasonKey)}
                      </p>
                      {!viaGateway && statusFailed ? (
                        <p className="zr-wizard-hint" data-zen-remote="wizard-phone-degraded-note" role="status">
                          {t('wizard.overview.degradedPwaNote')}
                        </p>
                      ) : null}
                      <div className="zr-wizard-row">
                        {hostedPresentation.showSelfHostedTutorial ? (
                          <>
                            <a
                              className="zr-wizard-btn zr-wizard-btnPrimary"
                              href={hostedPresentation.tutorialUrl ?? t('wizard.peer.pwaTutorialUrl')}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              {t('wizard.peer.pwaOpenTutorial')}
                            </a>
                            {hostedPresentation.consoleUrl !== null ? (
                              <a
                                className="zr-wizard-btn"
                                href={hostedPresentation.consoleUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                {t('wizard.peer.pwaOpenGatewayConsole')}
                              </a>
                            ) : null}
                          </>
                        ) : hostedPresentation.consoleUrl !== null ? (
                          <a
                            className="zr-wizard-btn zr-wizard-btnPrimary"
                            href={hostedPresentation.consoleUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {t('wizard.peer.pwaOpenConsole')}
                          </a>
                        ) : null}
                        {allDevices.length > 0 ? (
                          <button
                            type="button"
                            className="zr-wizard-btn"
                            onClick={() => {
                              setDeviceError(false)
                              setRenamingDevice(null)
                              setDevicesModalOpen(true)
                            }}
                          >
                            {t('wizard.peer.managePairedDevices')}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="zr-wizard-serviceInfo">
                        {overviewIsDegraded || (!viaGateway && peerView === undefined) ? (
                          <span className="zr-wizard-hint">{t('wizard.overview.degradedPwaNote')}</span>
                        ) : viaGateway ? (
                          <>
                            {renderExceptionDot(statusSummary.state)}
                            <span className="zr-wizard-lightName">{statusSummary.text}</span>
                          </>
                        ) : (
                          <>
                            {renderExceptionDot('pending')}
                            <span className="zr-wizard-lightName">{t('wizard.peer.pwaAwaitingGateway')}</span>
                          </>
                        )}
                      </div>
                      {allDevices.length > 0 ? (
                        <div className="zr-wizard-row">
                          <button
                            type="button"
                            className="zr-wizard-btn"
                            onClick={() => {
                              setDeviceError(false)
                              setRenamingDevice(null)
                              setDevicesModalOpen(true)
                            }}
                          >
                            {t('wizard.peer.managePairedDevices')}
                          </button>
                        </div>
                      ) : null}
                    </>
                  )}
                </>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="zr-wizard-overviewGrid" data-degraded={overviewIsDegraded ? 'true' : undefined}>
              <div className="zr-wizard-overviewItem">
                <p className="zr-wizard-overviewLabel">{t('wizard.overview.roleLabel')}</p>
                <p className="zr-wizard-overviewValue">{t('wizard.role.host')}</p>
                <p className="zr-wizard-overviewSub">{hostName.trim() !== '' ? hostName : t('settings.sourceDefault')}</p>
              </div>
              <div className="zr-wizard-overviewItem">
                <p className="zr-wizard-overviewLabel">{t('wizard.overview.gatewayLabel')}</p>
                <p className="zr-wizard-overviewValue">
                  {renderExceptionDot(gatewayReachable ? 'pass' : 'fail')}
                  <span>
                    {gatewayReachable
                      ? t('wizard.overview.gatewayReady', { port: String(gatewayPort ?? '—') })
                      : t('wizard.overview.gatewayDown')}
                  </span>
                </p>
                <p className="zr-wizard-overviewSub">{autoShare ? t('wizard.autoShare') : t('settings.fieldAutoShare')}</p>
              </div>
              <div className="zr-wizard-overviewItem">
                <p className="zr-wizard-overviewLabel">{t('wizard.overview.ingressLabel')}</p>
                <p className="zr-wizard-overviewValue">
                  {renderExceptionDot(statusSummary.state === 'pass' ? 'pass' : 'pending')}
                  <span>{viaGateway ? statusSummary.text : pathName(path)}</span>
                </p>
                <p className="zr-wizard-overviewSub">{viaGateway ? currentOrigin : resolvedHostEndpoint}</p>
              </div>
              <div className="zr-wizard-overviewItem">
                <div className="zr-wizard-overviewHead">
                  <p className="zr-wizard-overviewLabel">{t('wizard.overview.devicesLabel')}</p>
                  <button
                    type="button"
                    className="zr-wizard-linkBtn"
                    disabled={disabled}
                    onClick={() => {
                      setDeviceError(false)
                      setRenamingDevice(null)
                      setDevicesModalOpen(true)
                    }}
                  >
                    {t('wizard.overview.manageDevices')}
                  </button>
                </div>
                <p className="zr-wizard-overviewValue">
                  {renderExceptionDot(allDevices.length > 0 ? 'pass' : 'pending')}
                  {allDevices.length > 0 ? (
                    <span className="zr-wizard-metaRow">
                      <span>{t('wizard.overview.devicesWebCount', { count: String(webDeviceCount) })}</span>
                      <span>{t('wizard.overview.devicesDesktopCount', { count: String(desktopDevices.length) })}</span>
                    </span>
                  ) : (
                    <span>{t('wizard.overview.devicesNone')}</span>
                  )}
                </p>
                {!viaGateway ? <p className="zr-wizard-overviewSub">{statusSummary.text}</p> : null}
              </div>
            </div>

            <div className="zr-wizard-footer">
              <div className="zr-wizard-row">
                <button
                  type="button"
                  className="zr-wizard-btn"
                  disabled={disabled}
                  onClick={() => openWizardAt('pick', { role: 'host' })}
                >
                  {t('wizard.overview.reconfigure')}
                </button>
                <button
                  type="button"
                  className="zr-wizard-btn"
                  onClick={() => openAdvancedModal()}
                >
                  {t('wizard.advancedOptions')}
                </button>
              </div>
              <div className="zr-wizard-row">
                <button
                  type="button"
                  className="zr-wizard-btn"
                  disabled={disabled}
                  onClick={() => openWizardAt('verify', { role: 'host', target: 'desktop-client' })}
                >
                  {t('wizard.overview.pairDesktop')}
                </button>
                <button
                  type="button"
                  className="zr-wizard-btn zr-wizard-btnPrimary"
                  disabled={disabled}
                  onClick={() => openWizardAt('verify', { role: 'host', target: 'web' })}
                >
                  {t('wizard.overview.pairPhone')}
                </button>
              </div>
            </div>
          </>
        )
      ) : (
        <div className="zr-wizard-emptyBanner">
          <p className="zr-wizard-emptyText">{t('wizard.overview.emptyIntro')}</p>
          <button
            type="button"
            className="zr-wizard-btn zr-wizard-btnPrimary"
            disabled={disabled}
            onClick={() => openWizardAt('pick')}
          >
            {t('wizard.overview.startSetup')}
          </button>
        </div>
      )}

      {modalOpen ? (
        <div
          data-zen-remote="wizard-modal"
          data-peer-flow={wizardRole === 'peer' || step === 'pick'}
          onClick={() => {
            if (!savingConfig && !clientClaimBusy && !peerCloseLocked) setModalOpen(false)
          }}
        >
          <div
            ref={mainModalRef}
            className="zr-wizard-modalDialog"
            data-peer-flow={wizardRole === 'peer' || step === 'pick'}
            role="dialog"
            aria-modal="true"
            aria-label={t('wizard.modal.title')}
            tabIndex={-1}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="zr-wizard-modalHeader">
              <p className="zr-wizard-modalTitle">{t('wizard.modal.title')}</p>
              <button
                type="button"
                className="zr-wizard-cardCloseIcon"
                aria-label={t('wizard.card.close')}
                disabled={savingConfig || clientClaimBusy || peerCloseLocked}
                onClick={() => setModalOpen(false)}
              >
                ×
              </button>
            </div>

            <ol className="zr-wizard-stepper" aria-label={t('wizard.modal.title')}>
              {STEP_ORDER.map((name, index) => {
                const state = currentStepIndex > index || (index === 2 && peerWizardComplete) ? 'done' : currentStepIndex === index ? 'current' : 'upcoming'
                return (
                  <li key={name} style={{ display: 'contents' }}>
                    <div className="zr-wizard-stepItem" data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
                      <span className="zr-wizard-stepCircle" aria-hidden="true">
                        {state === 'done' ? (
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                            <path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        ) : (
                          index + 1
                        )}
                      </span>
                      <div className="zr-wizard-stepText">
                        <span className="zr-wizard-stepName">{stepLabel(name)}</span>
                      </div>
                    </div>
                    {index < STEP_ORDER.length - 1 ? (
                      <div className="zr-wizard-stepConnector" data-done={currentStepIndex > index} aria-hidden="true" />
                    ) : null}
                  </li>
                )
              })}
            </ol>

            {step === 'pick' || (step === 'configure' && wizardRole === 'peer') ? (
              <>
                <div className="zr-wizard-modalBody">
                  {peerStep === 0 && selfHostedAdvancedOpen ? (
                    <PeerAdvancedPanel
                      t={t}
                      config={peerJoin}
                      hostName={hostName}
                      gatewayUrl={peerGatewayUrl}
                      gatewayEmail={peerGatewayEmail}
                      gatewayPassword={peerGatewayPassword}
                      selectionToken={peerSelectionToken}
                      candidateNetworks={peerCandidateNetworks}
                      selectedNetId={peerSelectedNetId}
                      busy={peerBusy}
                      error={peerFail}
                      onChange={(next) => {
                        setPeerJoin(next)
                        if (peerFail !== null) setPeerFail(null)
                      }}
                      onHostNameChange={setHostName}
                      onGatewayUrlChange={(value) => {
                        setPeerGatewayUrl(value)
                        setPeerSelectionToken('')
                        setPeerCandidateNetworks([])
                        setPeerSelectedNetId('')
                        if (peerFail !== null) setPeerFail(null)
                      }}
                      onGatewayEmailChange={(value) => {
                        setPeerGatewayEmail(value)
                        setPeerSelectionToken('')
                        setPeerCandidateNetworks([])
                        setPeerSelectedNetId('')
                        if (peerFail !== null) setPeerFail(null)
                      }}
                      onGatewayPasswordChange={(value) => {
                        setPeerGatewayPassword(value)
                        if (peerFail !== null) setPeerFail(null)
                      }}
                      onSelectedNetIdChange={setPeerSelectedNetId}
                      onSwitchToOfficialOAuth={hasOfficialGateway ? () => {
                        setPeerFail(null)
                        setWizardRole('peer')
                        setPeerInlineView('choose')
                        setPeerOAuthGeneration((generation) => generation + 1)
                      } : undefined}
                      errorCopy={(code) => peerJoinFailCopy(code, t)}
                    />
                  ) : (
                    <>
                      {peerStep === 0 && (
                        <>
                          <p className="zr-wizard-stepIntro">{t('wizard.pick.simpleTitle')}</p>
                          <p className="zr-wizard-hint" style={{ margin: 0 }}>{t('wizard.pick.simpleHint')}</p>
                          <RadioGroup className="zr-wizard-goalGrid" ariaLabel={t('wizard.pick.simpleTitle')}>
                            {hasOfficialGateway && (
                              <button
                                type="button"
                                role="radio"
                                aria-checked={wizardRole === 'peer' && !showSelfHosted}
                                className="zr-wizard-goalCard"
                                data-goal="official"
                                data-selected={wizardRole === 'peer' && !showSelfHosted}
                                disabled={goalDisabled}
                                {...goalRoving.getItemProps(0)}
                                onClick={() => selectGoal('official')}
                              >
                                <div className="zr-wizard-pathHead">
                                  <span className="zr-wizard-pathRadio" data-selected={wizardRole === 'peer' && !showSelfHosted} aria-hidden="true" />
                                  <span className="zr-wizard-pathName">{t('wizard.pick.officialTitle')}</span>
                                  <span className="zr-wizard-goalBadge" data-tone="primary">{t('wizard.pick.officialBadge')}</span>
                                </div>
                                <p className="zr-wizard-pathDesc">{t('wizard.pick.officialDesc')}</p>
                              </button>
                            )}
                            <button
                              type="button"
                              role="radio"
                              aria-checked={wizardRole === 'host' && path === 'lan'}
                              className="zr-wizard-goalCard"
                              data-goal="lan"
                              data-selected={wizardRole === 'host' && path === 'lan'}
                              disabled={goalDisabled}
                              {...goalRoving.getItemProps(hasOfficialGateway ? 1 : 0)}
                              onClick={() => selectGoal('lan')}
                              onDoubleClick={() => {
                                if (goalDisabled) return
                                selectGoal('lan')
                                setStep(stepAfterPick())
                              }}
                            >
                              <div className="zr-wizard-pathHead">
                                <span className="zr-wizard-pathRadio" data-selected={wizardRole === 'host' && path === 'lan'} aria-hidden="true" />
                                <span className="zr-wizard-pathName">{t('wizard.pick.lanTitle')}</span>
                                <span className="zr-wizard-goalBadge">{t('wizard.pick.lanBadge')}</span>
                              </div>
                              <p className="zr-wizard-pathDesc">{t('wizard.pick.lanDesc')}</p>
                            </button>
                          </RadioGroup>
                        </>
                      )}
                      <section
                        className="zr-wizard-peerCard zr-wizard-peerSplitCard"
                        data-selected={wizardRole === 'peer'}
                        hidden={peerStep === 0 && wizardRole !== 'peer'}
                        onClick={() => {
                          if (wizardRole !== 'peer') setWizardRole('peer')
                        }}
                      >
                        <div className="zr-wizard-peerSplit" data-self-hosted={showSelfHosted} data-focused={!hasOfficialGateway || peerStep > 0}>
                          {hasOfficialGateway && <div className="zr-wizard-peerPane" data-side="official">
                            <div className="zr-wizard-peerFull" data-active={!showSelfHosted} ref={(element) => setPeerLayerActive(element, !showSelfHosted)}>
                              <PeerOAuthPairing
                                key={peerOAuthGeneration}
                                active={!showSelfHosted && wizardRole === 'peer'}
                                selectedRole={wizardRole === 'peer'}
                                resumeToSelect={peerResumeToSelect}
                                initialNetworkId={peerView?.networkId}
                                initialPreferredRelayId={peerView?.preferredRelayId ?? null}
                                onSelectRole={() => setWizardRole('peer')}
                                actionsRef={peerOAuthActionsRef}
                                hideInlineActions
                                onStateChange={setPeerOAuthUi}
                                onRetestLive={runPeerReprobe}
                                onSelectRelay={runPeerSelectRelay}
                                hostedStatus={hostedStatus}
                                hostedStatusNetworkId={hostedStatusNetworkId}
                                hostedPresentation={hostedPresentation}
                                hostedTicket={inlineHostedTicket}
                                hostedTicketBusy={hostedTicketBusy}
                                hostedTicketFailed={inlineHostedTicketFailed}
                                onMintHostedTicket={() => { void mintInlineHostedTicket() }}
                                onNetworkContextChange={handlePeerNetworkContextChange}
                                disabled={disabled}
                                t={t}
                                prepare={async () => { setWizardRole('peer'); await preparePeerRole() }}
                                onStep={setPeerStep}
                                onDone={() => {
                                  notifyOnboardingRefresh()
                                  setModalOpen(false)
                                }}
                              />
                            </div>
                            {peerStep === 0 && <PeerPaneSwitch official active={showSelfHosted} disabled={peerBusy}
                              label={t('wizard.peer.pairing.official')} shortLabel={t('wizard.peer.pairing.officialShort')}
                              onClick={() => {
                                handlePeerNetworkContextChange(null)
                                setWizardRole('peer')
                                setPeerOAuthGeneration((generation) => generation + 1)
                                setPeerInlineView('choose')
                              }} />}
                          </div>}
                          <div className="zr-wizard-peerPane" data-side="self-hosted" hidden={peerStep > 0}>
                            <div className="zr-wizard-peerFull" data-active={showSelfHosted} ref={(element) => setPeerLayerActive(element, showSelfHosted)}>
                              <div className="zr-wizard-peerCardHead">
                                <div className="zr-wizard-peerTitleGroup">
                                  <h2>{t('wizard.role.peer')}</h2>
                                  <span className="zr-wizard-peerBadge">{t('wizard.peer.pairing.selfHostedBadge')}</span>
                                </div>
                              </div>
                              {peerView?.revokedNotice !== undefined ? (
                                <div className="zr-wizard-notice zr-wizard-row" data-tone="error" role="alert" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                                  <span>{t('wizard.peer.revokedBanner', { name: peerView.revokedNotice.deviceName })}</span>
                                  <button
                                    type="button"
                                    className="zr-wizard-btn"
                                    disabled={peerDismissBusy}
                                    onClick={() => { void dismissPeerRevoked() }}
                                  >
                                    {t('wizard.peer.dismissRevoked')}
                                  </button>
                                </div>
                              ) : null}
                              <PeerAdvancedJoin
                                t={t}
                                config={peerJoin}
                                busy={peerBusy}
                                error={selfHostedAdvancedOpen ? null : peerFail}
                                onChange={(next) => {
                                  setPeerJoin(next)
                                  if (peerFail !== null) setPeerFail(null)
                                }}
                                onJoin={() => { void runPeerJoin() }}
                                onSwitchToOfficialOAuth={hasOfficialGateway ? () => {
                                  setPeerFail(null)
                                  setWizardRole('peer')
                                  setPeerInlineView('choose')
                                  setPeerOAuthGeneration((generation) => generation + 1)
                                } : undefined}
                                onOpenAdvanced={() => {
                                  modalTicketSeqRef.current += 1
                                  setHostedTicketModal(null)
                                  setWizardRole('peer')
                                  setPeerFail(null)
                                  const inviteText = peerJoin.mode === 'invite' ? peerJoin.inviteUri : ''
                                  const parsed = parseInviteUri(inviteText)
                                  if (parsed !== null) {
                                    setPeerJoin({
                                      mode: 'advanced',
                                      gatewayAddress: `${parsed.defaultTls ? 'https' : 'http'}://${parsed.rawHost}:${parsed.port}`,
                                      networkId: parsed.networkId,
                                      joinKey: parsed.joinKey ?? '',
                                    })
                                  } else if (peerJoin.mode === 'invite') {
                                    setPeerJoin(emptyPeerJoin('advanced'))
                                  }
                                  setPeerInlineView('advanced')
                                }}
                                errorCopy={(code) => peerJoinFailCopy(code, t)}
                              />
                            </div>
                            {hasOfficialGateway && <PeerPaneSwitch official={false} active={!showSelfHosted} disabled={peerBusy}
                              label={t('wizard.peer.pairing.selfHostedStrip')} shortLabel={t('wizard.peer.pairing.selfHostedShort')} caption="zr-net"
                              onClick={() => {
                                setWizardRole('peer')
                                setPeerInlineView('self-hosted')
                              }} />}
                          </div>
                          {hasOfficialGateway && peerStep === 0 && <div className="zr-wizard-peerDivider" />}
                        </div>
                      </section>
                      {peerStep === 0 && (
                        <details
                          className="zr-wizard-advancedDetails"
                          open={advancedDetailsOpen}
                          onToggle={(event) => setAdvancedDetailsOpen(event.currentTarget.open)}
                        >
                          <summary>{t('wizard.pick.advancedSummary')}</summary>
                          <div className="zr-wizard-advancedBody">
                            <p className="zr-wizard-sectionTitle">{t('wizard.role.sectionTitle')}</p>
                            <RadioGroup className="zr-wizard-roleGrid" ariaLabel={t('wizard.role.sectionTitle')}>
                              {hasOfficialGateway && (
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={wizardRole === 'peer' && showSelfHosted}
                                  className="zr-wizard-path"
                                  data-selected={wizardRole === 'peer' && showSelfHosted}
                                  disabled={disabled}
                                  {...roleRoving.getItemProps(0)}
                                  onClick={() => selectAdvancedRole('peer-self-hosted')}
                                >
                                  <div className="zr-wizard-pathHead">
                                    <span className="zr-wizard-pathRadio" data-selected={wizardRole === 'peer' && showSelfHosted} aria-hidden="true" />
                                    <span className="zr-wizard-pathName">{t('wizard.role.peer')} · zr-net://</span>
                                  </div>
                                  <p className="zr-wizard-pathDesc">{t('wizard.role.peerDesc')}</p>
                                </button>
                              )}
                              {nonPeerRoleOptions.map(([roleValue, nameKey, descKey], index) => {
                                const selected = goalActiveValue === null && wizardRole === roleValue
                                return (
                                  <button
                                    key={roleValue}
                                    type="button"
                                    role="radio"
                                    aria-checked={selected}
                                    className="zr-wizard-path"
                                    data-selected={selected}
                                    disabled={disabled}
                                    {...roleRoving.getItemProps((hasOfficialGateway ? 1 : 0) + index)}
                                    onClick={() => selectAdvancedRole(roleValue)}
                                  >
                                    <div className="zr-wizard-pathHead">
                                      <span className="zr-wizard-pathRadio" data-selected={selected} aria-hidden="true" />
                                      <span className="zr-wizard-pathName">{t(nameKey)}</span>
                                    </div>
                                    <p className="zr-wizard-pathDesc">{t(descKey)}</p>
                                  </button>
                                )
                              })}
                            </RadioGroup>

                            {wizardRole === 'host' ? (
                              <>
                                <p className="zr-wizard-sectionTitle">{t('wizard.ingressSectionTitle')}</p>
                                <RadioGroup className="zr-wizard-paths" ariaLabel={t('wizard.ingressSectionTitle')}>
                                  {PATH_OPTIONS.map(([value, nameKey, descKey], index) => {
                                    const selected = path === value
                                    return (
                                      <button
                                        key={value}
                                        type="button"
                                        role="radio"
                                        aria-checked={selected}
                                        className="zr-wizard-path"
                                        data-selected={selected}
                                        disabled={disabled}
                                        {...pathRoving.getItemProps(index)}
                                        onClick={() => {
                                          selectPath(value)
                                        }}
                                        onDoubleClick={() => {
                                          if (disabled) return
                                          selectPath(value)
                                          setStep(stepAfterPick())
                                        }}
                                      >
                                        <div className="zr-wizard-pathHead">
                                          <span className="zr-wizard-pathRadio" data-selected={selected} aria-hidden="true" />
                                          <span className="zr-wizard-pathName">{t(nameKey)}</span>
                                        </div>
                                        <p className="zr-wizard-pathDesc">{t(descKey)}</p>
                                      </button>
                                    )
                                  })}
                                </RadioGroup>
                              </>
                            ) : wizardRole === 'client' ? (
                              <p className="zr-wizard-notice">{t('wizard.role.clientPickNote')}</p>
                            ) : (
                              <p className="zr-wizard-notice">{t('wizard.role.peerPickNote')}</p>
                            )}
                          </div>
                        </details>
                      )}
                    </>
                  )}
                </div>

                <div className="zr-wizard-modalFooter">
                  {peerStep === 0 && selfHostedAdvancedOpen ? (
                    <div className="zr-wizard-row">
                      <button
                        type="button"
                        className="zr-wizard-btn"
                        disabled={peerBusy}
                        onClick={closeSelfHostedAdvanced}
                      >
                        {t('wizard.back')}
                      </button>
                      <button
                        type="button"
                        className="zr-wizard-btn zr-wizard-btnPrimary"
                        disabled={isPeerAdvancedSubmitDisabled({
                          config: peerJoin,
                          gatewayUrl: peerGatewayUrl,
                          gatewayEmail: peerGatewayEmail,
                          gatewayPassword: peerGatewayPassword,
                          selectionToken: peerSelectionToken,
                          selectedNetId: peerSelectedNetId,
                          busy: peerBusy,
                        })}
                        onClick={() => { void runPeerJoin() }}
                      >
                        {peerBusy
                          ? t('wizard.peer.joining')
                          : peerJoin.mode === 'gateway'
                            ? t('wizard.peer.requestJoin')
                            : t('wizard.peer.join')}
                      </button>
                    </div>
                  ) : peerStep === 0 ? (
                    <>
                      <span className="zr-wizard-footerHint">
                        {wizardRole === 'host'
                          ? `${t('wizard.role.host')} (${pathName(path)})`
                          : wizardRole === 'peer'
                            ? t('wizard.role.peer')
                            : t('wizard.role.client')}
                      </span>
                      <div className="zr-wizard-row">
                        <button
                          type="button"
                          className="zr-wizard-btn"
                          disabled={peerCloseLocked}
                          onClick={() => setModalOpen(false)}
                        >
                          {t('wizard.modal.cancel')}
                        </button>
                        {wizardRole !== 'peer' ? (
                          <button
                            type="button"
                            className="zr-wizard-btn zr-wizard-btnPrimary"
                            disabled={disabled}
                            onClick={() => {
                              setFormError(null)
                              setStep(stepAfterPick())
                            }}
                          >
                            {t('wizard.next')}
                          </button>
                        ) : !showSelfHosted && peerOAuthUi.stage === 'input' ? (
                          peerOAuthUi.transientError ? (
                            <button
                              type="button"
                              className="zr-wizard-btn zr-wizard-btnPrimary"
                              disabled={peerOAuthUi.busy}
                              onClick={() => peerOAuthActionsRef.current?.retryHydration?.()}
                            >
                              {t('wizard.peer.pairing.retry')}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="zr-wizard-btn zr-wizard-btnPrimary"
                              disabled={peerOAuthUi.busy}
                              onClick={() => peerOAuthActionsRef.current?.startBrowser?.()}
                            >
                              {peerOAuthUi.busy ? (
                                <>
                                  <span className="zr-wizard-spinner" aria-hidden="true" />
                                  <span>{t('wizard.peer.pairing.starting')}</span>
                                </>
                              ) : (
                                t('wizard.peer.pairing.authorizeCta')
                              )}
                            </button>
                          )
                        ) : null}
                      </div>
                    </>
                  ) : peerStep === 1 ? (
                    <div className="zr-wizard-row">
                      <button
                        type="button"
                        className="zr-wizard-btn"
                        disabled={peerOAuthUi.busy}
                        onClick={() => {
                          setPeerResumeToSelect(false)
                          if (peerOAuthUi.stage === 'select') peerOAuthActionsRef.current?.backToStart()
                          else peerOAuthActionsRef.current?.cancel()
                        }}
                      >
                        {peerOAuthUi.stage === 'joining' ? t('wizard.peer.pairing.cancel') : t('wizard.peer.pairing.backRoles')}
                      </button>
                      <button
                        type="button"
                        className="zr-wizard-btn zr-wizard-btnPrimary"
                        disabled={!peerOAuthUi.canJoin || peerOAuthUi.busy}
                        onClick={() => peerOAuthActionsRef.current?.join()}
                      >
                        {t('wizard.peer.pairing.join')}
                      </button>
                    </div>
                  ) : (
                    <div className="zr-wizard-row">
                      <button
                        type="button"
                        className="zr-wizard-btn"
                        onClick={() => peerOAuthActionsRef.current?.backToSelect()}
                      >
                        {t('wizard.peer.pairing.backNetworks')}
                      </button>
                      <button
                        type="button"
                        className="zr-wizard-btn zr-wizard-btnPrimary"
                        onClick={() => setModalOpen(false)}
                      >
                        {t('wizard.peer.pairing.done')}
                      </button>
                    </div>
                  )}
                </div>
              </>
            ) : null}

            {step === 'configure' && wizardRole !== 'peer' ? (
              <>
                <div className="zr-wizard-modalBody">
                  <p className="zr-wizard-stepIntro">{t('wizard.modal.step2Desc')}</p>
                  <div className="zr-wizard-selectedBar">
                    <span className="zr-wizard-selectedLabel">
                      {t('wizard.modal.selectedPlan', {
                        plan: wizardRole === 'host'
                          ? `${t('wizard.role.host')} · ${pathName(path)}`
                          : t('wizard.role.client'),
                      })}
                    </span>
                  </div>

                  {wizardRole === 'host' ? (
                    <>
                      <div className="zr-wizard-formStack">
                        <div className="zr-wizard-field">
                          <label className="zr-wizard-label" htmlFor="zr-wizard-host-name">{t('wizard.hostName')}</label>
                          <input
                            id="zr-wizard-host-name"
                            className="zr-wizard-input"
                            type="text"
                            placeholder={t('wizard.hostNamePlaceholder')}
                            value={hostName}
                            disabled={disabled}
                            onChange={(event) => {
                              setHostName(event.target.value)
                              if (formError === 'save-failed') setFormError(null)
                            }}
                          />
                          <p className="zr-wizard-hint">{t('wizard.hostNameHint')}</p>
                        </div>

                        <label className="zr-wizard-checkRow">
                          <input
                            type="checkbox"
                            checked={autoShare}
                            disabled={disabled}
                            onChange={(event) => {
                              setAutoShare(event.target.checked)
                              if (formError === 'save-failed') setFormError(null)
                            }}
                          />
                          <span>{t('wizard.autoShare')}</span>
                        </label>

                        <label className="zr-wizard-checkRow">
                          <input
                            type="checkbox"
                            checked={allowRemoteWorkspaceManage}
                            disabled={disabled || adminFields?.allowRemoteWorkspaceManage?.locked === true}
                            onChange={(event) => {
                              allowRemoteWorkspaceManageTouchedRef.current = true
                              setAllowRemoteWorkspaceManage(event.target.checked)
                              if ((!event.target.checked && formError === 'bad-workspace-roots') || formError === 'save-failed') {
                                setFormError(null)
                              }
                            }}
                          />
                          <span>{t('wizard.allowRemoteWorkspaceManage')}</span>
                        </label>
                        <p className="zr-wizard-hint">{t('wizard.allowRemoteWorkspaceManageHint')}</p>

                        <div className="zr-wizard-field">
                          <FormField
                            id="zr-wizard-host-remoteWorkspaceRoots"
                            className="zr-wizard-bridgeMeta"
                            label={t('settings.fieldRemoteWorkspaceRoots')}
                            labelClassName="zr-wizard-label"
                            hint={t('settings.fieldRemoteWorkspaceRootsHint')}
                            hintClassName="zr-wizard-hint"
                            error={allowRemoteWorkspaceManage && hostWorkspaceRootsInvalid ? t('settings.invalidWorkspaceRoots') : undefined}
                            errorClassName="zr-wizard-advError"
                            invalid={allowRemoteWorkspaceManage && hostWorkspaceRootsInvalid}
                          >
                            {(fieldProps) => (
                              <textarea
                                {...fieldProps}
                                className="zr-wizard-input zr-wizard-textarea"
                                rows={3}
                                placeholder={t('settings.remoteWorkspaceRootsPlaceholder')}
                                data-invalid={allowRemoteWorkspaceManage && hostWorkspaceRootsInvalid ? 'true' : undefined}
                                disabled={disabled || !allowRemoteWorkspaceManage || adminFields?.remoteWorkspaceRoots?.locked === true}
                                value={hostWorkspaceRootsDraft}
                                onChange={(event) => {
                                  const nextText = event.currentTarget.value
                                  hostWorkspaceRootsTouchedRef.current = true
                                  setHostWorkspaceRootsDraft(nextText)
                                  setHostWorkspaceRootsInvalid(WORKSPACE_ROOTS_FIELD_SPEC.parse(nextText) === undefined)
                                  if (formError === 'bad-workspace-roots' || formError === 'save-failed') {
                                    setFormError(null)
                                  }
                                }}
                              />
                            )}
                          </FormField>
                        </div>

                        {showRemoteEnvironments && (
                          <>
                            <label className="zr-wizard-checkRow">
                              <input
                                type="checkbox"
                                checked={allowRemoteEnvironments}
                                disabled={disabled}
                                onChange={(event) => {
                                  setAllowRemoteEnvironments(event.target.checked)
                                  if (formError === 'save-failed') setFormError(null)
                                }}
                              />
                              <span>{t('wizard.allowRemoteEnvironments')}</span>
                              <span className="zr-wizard-deviceBadge">{t('settings.remoteEnvsMinVersionBadge')}</span>
                            </label>
                            <p className="zr-wizard-hint">{t('wizard.allowRemoteEnvironmentsHint')}</p>
                          </>
                        )}
                      </div>

                      {path === 'lan' ? (
                        <div className="zr-wizard-field">
                          <label className="zr-wizard-label" htmlFor="zr-wizard-lan-url">{t('wizard.lanUrl')}</label>
                          <input
                            id="zr-wizard-lan-url"
                            className="zr-wizard-input"
                            type="url"
                            placeholder={t('wizard.lanUrlPlaceholder')}
                            value={serverUrl}
                            disabled={disabled}
                            onChange={(event) => {
                              setServerUrl(event.target.value)
                              if (formError === 'save-failed') setFormError(null)
                            }}
                          />
                          <p className="zr-wizard-hint">{t('wizard.lanUrlHint')}</p>
                        </div>
                      ) : path === 'external' ? (
                        <div className="zr-wizard-field">
                          <label className="zr-wizard-label" htmlFor="zr-wizard-server-url">{t('wizard.serverUrl')}</label>
                          <input
                            id="zr-wizard-server-url"
                            className="zr-wizard-input"
                            type="url"
                            placeholder="https://dsh.example.com"
                            value={serverUrl}
                            disabled={disabled}
                            onChange={(event) => {
                              setServerUrl(event.target.value)
                              if (formError === 'save-failed') setFormError(null)
                            }}
                          />
                          <p className="zr-wizard-hint">{t('wizard.serverUrlHint')}</p>
                          <div className="zr-wizard-row">
                            <button type="button" className="zr-wizard-linkBtn" disabled={disabled} onClick={() => openWizardCard('proxy')}>
                              {t('wizard.proxySnippet')}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="zr-wizard-formStack">
                          <div className="zr-wizard-formGrid">
                            <div className="zr-wizard-field">
                              <label className="zr-wizard-label" htmlFor="zr-wizard-domain">{t('wizard.domain')}</label>
                              <input
                                id="zr-wizard-domain"
                                className="zr-wizard-input"
                                type="text"
                                placeholder="dsh.example.com"
                                value={domain}
                                disabled={disabled}
                                onChange={(event) => {
                                  setDomain(event.target.value)
                                  if (formError === 'save-failed') setFormError(null)
                                }}
                              />
                              <p className="zr-wizard-hint">{t('wizard.domainHint')}</p>
                            </div>
                            <div className="zr-wizard-field zr-wizard-fieldPort">
                              <label className="zr-wizard-label" htmlFor="zr-wizard-port">{t('wizard.httpsPort')}</label>
                              <input
                                id="zr-wizard-port"
                                className="zr-wizard-input"
                                type="text"
                                inputMode="numeric"
                                value={httpsPort}
                                disabled={disabled}
                                onChange={(event) => {
                                  setHttpsPort(event.target.value)
                                  if (formError === 'save-failed') setFormError(null)
                                }}
                              />
                            </div>
                          </div>

                          {path === 'caddy' && isValidPort(httpsPort.trim()) && httpsPort.trim() !== '443' ? (
                            <div className="zr-wizard-row">
                              <button type="button" className="zr-wizard-linkBtn" disabled={disabled} onClick={() => openWizardCard('portforward')}>
                                {t('wizard.portForwardEntry')}
                              </button>
                            </div>
                          ) : null}

                          <div className="zr-wizard-field">
                            <div className="zr-wizard-labelRow">
                              <label className="zr-wizard-label" htmlFor="zr-wizard-token">{t('wizard.cfToken')}</label>
                              {tokenSaved ? <span className="zr-wizard-savedTag">{t('wizard.token.saved')}</span> : null}
                            </div>
                            <input
                              id="zr-wizard-token"
                              className="zr-wizard-input"
                              type="password"
                              placeholder={tokenSaved ? '••••••••••••••••' : ''}
                              value={cfToken}
                              disabled={disabled}
                              onChange={(event) => {
                                setCfToken(event.target.value)
                                if (formError === 'save-failed') setFormError(null)
                              }}
                            />
                            <p className="zr-wizard-hint">{t('wizard.cfTokenHint')}</p>
                            <div className="zr-wizard-row">
                              <button type="button" className="zr-wizard-linkBtn" disabled={disabled} onClick={() => openWizardCard('token')}>
                                {t('wizard.cfTokenHowTo')}
                              </button>
                              {path === 'cloudflared' ? (
                                <button type="button" className="zr-wizard-linkBtn" disabled={disabled} onClick={() => openWizardCard('migrate')}>
                                  {t('wizard.migrateEntry')}
                                </button>
                              ) : null}
                            </div>
                          </div>
                        </div>
                      )}

                      <FormError className="zr-wizard-notice" data-tone="error">
                        {tokenNotice === 'failed' ? t('wizard.token.saveFailed') : null}
                      </FormError>
                      <FormError className="zr-wizard-notice" data-tone="error" announceSeq={formErrorSeq}>
                        {formError !== null
                          ? t(
                              formError === 'bad-domain'
                                ? 'wizard.badDomain'
                                : formError === 'bad-port'
                                  ? 'wizard.badPort'
                                  : formError === 'missing-token'
                                    ? 'wizard.missingToken'
                                    : formError === 'bad-workspace-roots'
                                      ? 'settings.invalidWorkspaceRoots'
                                      : formError === 'save-failed'
                                        ? 'settings.saveFailed'
                                        : 'wizard.badServerUrl',
                            )
                          : null}
                      </FormError>
                    </>
                  ) : (
                    <>
                      {/* MS-8: the pool cap is stated on EVERY entry into a
                          new pairing, and a full pool shouts in red. */}
                      <p className="zr-wizard-notice">
                        {t('wizard.client.poolCapNote', { count: serverRows.length, max: poolSummary.maxServers })}
                      </p>
                      <FormError className="zr-wizard-notice" data-tone="error">
                        {poolSummary.limitReached ? t('wizard.overview.limitNote', { max: poolSummary.maxServers }) : null}
                      </FormError>
                      <div className="zr-wizard-formStack">
                        <div className="zr-wizard-field">
                          <label className="zr-wizard-label" htmlFor="zr-wizard-client-device">{t('wizard.client.deviceName')}</label>
                          <input
                            id="zr-wizard-client-device"
                            className="zr-wizard-input"
                            type="text"
                            placeholder={t('wizard.client.deviceNamePlaceholder')}
                            value={clientDeviceName}
                            disabled={clientClaimBusy}
                            onChange={(event) => setClientDeviceName(event.target.value)}
                          />
                          <p className="zr-wizard-hint">{t('wizard.client.deviceNameHint')}</p>
                        </div>

                        <div className="zr-wizard-field">
                          <label className="zr-wizard-label" htmlFor="zr-wizard-client-url">{t('wizard.client.serverUrl')}</label>
                          <input
                            id="zr-wizard-client-url"
                            className="zr-wizard-input"
                            type="url"
                            placeholder={t('wizard.client.serverUrlPlaceholder')}
                            value={clientServerUrl}
                            disabled={clientClaimBusy}
                            onChange={(event) => setClientServerUrl(event.target.value)}
                          />
                          <p className="zr-wizard-hint">{t('wizard.client.serverUrlHint')}</p>
                        </div>

                        <div className="zr-wizard-field">
                          <label className="zr-wizard-label" htmlFor="zr-wizard-client-code">{t('wizard.client.pairingCode')}</label>
                          <input
                            id="zr-wizard-client-code"
                            className="zr-wizard-input"
                            type="text"
                            autoComplete="off"
                            spellCheck={false}
                            placeholder={t('wizard.client.pairingCodePlaceholder')}
                            value={clientPairCode}
                            disabled={clientClaimBusy}
                            onChange={(event) => setClientPairCode(normalizePairingCode(event.target.value))}
                          />
                          <p className="zr-wizard-hint">{t('wizard.client.pairingCodeHint')}</p>
                        </div>
                      </div>

                      <FormError className="zr-wizard-notice" data-tone="error" announceSeq={formErrorSeq}>
                        {formError === 'bad-client-url' ? t('settings.client.failInvalid') : null}
                      </FormError>
                      <FormError className="zr-wizard-notice" data-tone="error" announceSeq={formErrorSeq}>
                        {formError === 'bad-client-code' ? t('settings.client.failBadCode') : null}
                      </FormError>
                      <FormError className="zr-wizard-notice" data-tone="error">
                        {clientClaimFail !== null ? claimFailCopy(clientClaimFail.code, clientClaimFail.retryAfterMs, t) : null}
                      </FormError>
                    </>
                  )}
                </div>

                <div className="zr-wizard-modalFooter">
                  <div className="zr-wizard-row">
                    <button
                      type="button"
                      className="zr-wizard-btn"
                      disabled={disabled || savingConfig || clientClaimBusy || peerBusy}
                      onClick={() => {
                        setFormError(null)
                        setStep('pick')
                      }}
                    >
                      {t('wizard.back')}
                    </button>
                    {wizardRole === 'host' ? (
                      <button
                        type="button"
                        className="zr-wizard-btn zr-wizard-btnPrimary"
                        disabled={disabled || savingConfig}
                        onClick={() => { void advanceFromConfigure() }}
                      >
                        {t('wizard.modal.saveAndNext')}
                      </button>
                    ) : (
                      <>
                        {roleSnapshot.deviceToken.configured ? (
                          <button type="button" className="zr-wizard-btn" disabled={clientClaimBusy} onClick={() => setStep('verify')}>
                            {t('wizard.client.skipToStatus')}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="zr-wizard-btn zr-wizard-btnPrimary"
                          disabled={clientClaimBusy || claimGate.blockedByLimit}
                          onClick={() => { void runClientClaim() }}
                        >
                          {clientClaimBusy ? t('wizard.client.pairingBusy') : t('wizard.client.pairAndConnect')}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </>
            ) : null}

            {checkingPeerResult ? (
              <>
                <div className="zr-wizard-modalBody">
                  <section className="zr-wizard-peerCard">
                    <div className="zr-wizard-peerCardHead">
                      <div className="zr-wizard-peerTitleGroup">
                        <h2>{t('wizard.role.peer')}</h2>
                        <span className="zr-wizard-peerBadge">{t('wizard.peer.pairing.selfHostedBadge')}</span>
                      </div>
                    </div>
                    {peerView?.configured === true && peerView.gatewayState === 'authorized' ? (
                      <PeerSuccess
                        t={t}
                        status={peerView}
                        networkLabel={peerView.networkId}
                        backLabel={t(peerJoinMode === 'gateway' ? 'wizard.peer.pairing.backSelfHosted' : 'wizard.peer.pairing.backInvite')}
                        onBack={() => {
                          setStep('pick')
                          setPeerSelfHosted(true)
                        }}
                        onDone={() => setModalOpen(false)}
                        hostedStatus={hostedStatus}
                        hostedStatusNetworkId={hostedStatusNetworkId}
                        hostedPresentation={hostedPresentation}
                        hostedTicket={inlineHostedTicket}
                        hostedTicketBusy={hostedTicketBusy}
                        hostedTicketFailed={inlineHostedTicketFailed}
                        onMintHostedTicket={() => { void mintInlineHostedTicket() }}
                        disabled={disabled}
                        hideEdgeSelector
                        hideActions
                      />
                    ) : (
                      <div className="zr-wizard-formStack">
                        <p role="status">{peerView === undefined
                          ? t('wizard.peer.pairing.connecting')
                          : peerStateCopy(peerView.gatewayState, t, peerView.deniedReason, peerView.pauseReason)}</p>
                        {peerView?.clockSkew === true ? (
                          <p className="zr-wizard-notice" data-tone="warn" role="status">
                            {t('wizard.peer.clockSkewBanner')}
                          </p>
                        ) : null}
                        <div className="zr-wizard-row">
                          <button type="button" className="zr-wizard-btn" onClick={() => setStep('pick')}>{t('wizard.back')}</button>
                          {peerView?.configured === true && <button
                            type="button"
                            className="zr-wizard-btn"
                            disabled={peerBusyNode !== null}
                            onClick={() => { confirmPeerLeave({ closeModalOnSuccess: true }) }}
                          >{t('wizard.peer.leave')}</button>}
                        </div>
                        <FormError className="zr-wizard-notice" data-tone="error">
                          {peerActionFailed ? t('wizard.peer.actionFailed') : null}
                        </FormError>
                      </div>
                    )}
                  </section>
                </div>
                {peerView?.configured === true && peerView.gatewayState === 'authorized' && (
                  <div className="zr-wizard-modalFooter">
                    <div className="zr-wizard-row">
                      <button
                        type="button"
                        className="zr-wizard-btn"
                        onClick={() => {
                          setStep('pick')
                          setPeerSelfHosted(true)
                        }}
                      >
                        {t(peerJoinMode === 'gateway' ? 'wizard.peer.pairing.backSelfHosted' : 'wizard.peer.pairing.backInvite')}
                      </button>
                      <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" onClick={() => setModalOpen(false)}>
                        {t('wizard.peer.pairing.done')}
                      </button>
                    </div>
                  </div>
                )}
              </>
            ) : null}

            {step === 'verify' && wizardRole !== 'peer' ? (
              <>
                <div className="zr-wizard-modalBody">
                  <p className="zr-wizard-stepIntro">{t('wizard.modal.step3Desc')}</p>
                  {wizardRole === 'host' ? (
                    <>
                      {caddyPath ? (
                        <div className="zr-wizard-serviceBar" data-zen-remote="wizard-caddy-controls">
                          <div className="zr-wizard-serviceInfo">
                            <span className="zr-wizard-dot" data-state={caddyState === 'running' ? 'pass' : 'pending'} />
                            <span className="zr-wizard-label">{t('wizard.ingress')}</span>
                            <span className="zr-wizard-hint">
                              {caddyBusy
                                ? t('wizard.caddy.starting')
                                : t(caddyState === 'running' ? 'wizard.caddy.running' : caddyState === 'stopped' ? 'wizard.caddy.stopped' : 'wizard.caddy.neverStarted')}
                            </span>
                          </div>
                          <div className="zr-wizard-row">
                            <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" disabled={disabled || caddyBusy || caddyState === 'running'} onClick={() => { void startCaddy() }}>
                              {caddyBusy ? t('wizard.caddy.starting') : t('wizard.caddy.start')}
                            </button>
                            <button type="button" className="zr-wizard-btn" disabled={disabled || caddyBusy || caddyState !== 'running'} onClick={() => { void stopCaddy() }}>
                              {t('wizard.caddy.stop')}
                            </button>
                          </div>
                        </div>
                      ) : null}
                      {tunnelPath ? (
                        <div className="zr-wizard-serviceBar" data-zen-remote="wizard-tunnel-controls">
                          <div className="zr-wizard-serviceInfo">
                            <span className="zr-wizard-dot" data-state={tunnelState === 'running' ? 'pass' : 'pending'} />
                            <span className="zr-wizard-label">{t('wizard.ingress')}</span>
                            <span className="zr-wizard-hint">
                              {t(tunnelState === 'running' ? 'wizard.tunnel.running' : tunnelState === 'stopped' ? 'wizard.tunnel.stopped' : 'wizard.tunnel.neverStarted')}
                            </span>
                          </div>
                          <div className="zr-wizard-row">
                            <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" disabled={disabled || tunnelBusy} onClick={() => { void setupTunnelNow(adoptTunnelId) }}>
                              {tunnelBusy ? t('wizard.tunnel.checking') : tunnelState === 'running' ? t('wizard.reverify') : t('wizard.tunnel.setup')}
                            </button>
                            <button type="button" className="zr-wizard-btn" disabled={disabled || tunnelState !== 'running'} onClick={() => { void (async () => {
                              try {
                                await fetch(WIZARD_TUNNEL_STOP_ROUTE, { method: 'POST' })
                                setTunnelState('stopped')
                              } catch {}
                            })() }}>{t('wizard.tunnel.stop')}</button>
                          </div>
                        </div>
                      ) : null}
                      {(() => {
                        const copy = tunnelPath && tunnelCheck !== undefined ? tunnelCheckCopy(tunnelCheck) : null
                        const text = copy === null
                          ? null
                          : copy.key === 'wizard.check.failed'
                            ? t('wizard.check.failed', { reason: tunnelCheck && !tunnelCheck.ok ? String(tunnelCheck.reason) : '' })
                            : t(copy.key as Parameters<typeof t>[0])
                        return (
                          <>
                            <FormError className="zr-wizard-notice" data-tone="error">
                              {copy?.tone === 'error' ? text : null}
                            </FormError>
                            <StatusNotice className="zr-wizard-notice">
                              {copy !== null && copy.tone !== 'error' ? text : null}
                            </StatusNotice>
                          </>
                        )
                      })()}
                      {tunnelPath && tunnelResult !== undefined && !tunnelResult.ok && tunnelResult.reason === 'tunnel-conflict' && tunnelResult.existing !== undefined ? (
                        <div className="zr-wizard-field">
                          <p className="zr-wizard-label">{t('wizard.tunnel.conflict')}</p>
                          <div className="zr-wizard-row">
                            {tunnelResult.existing.map((tunnel) => (
                              <button key={tunnel.id} type="button" className="zr-wizard-linkBtn" disabled={disabled || tunnelBusy}
                                onClick={() => { setAdoptTunnelId(tunnel.id); void setupTunnelNow(tunnel.id) }}>
                                {t('wizard.tunnel.useExisting')}: {tunnel.name} ({tunnel.status})
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : null}
                      <StatusNotice className="zr-wizard-notice">
                        {tunnelPath && tunnelResult !== undefined && tunnelResult.ok ? t('wizard.tunnel.ok') : null}
                      </StatusNotice>
                      <FormError className="zr-wizard-notice" data-tone="error">
                        {tunnelPath && tunnelResult !== undefined && !tunnelResult.ok && tunnelResult.reason !== 'tunnel-conflict'
                          ? (() => {
                              const copy = tunnelFailureCopy(tunnelResult.reason, tunnelResult.detail)
                              return t(copy.key as Parameters<typeof t>[0], copy.params)
                            })()
                          : null}
                      </FormError>
                      <FormError className="zr-wizard-notice" data-tone="error">
                        {caddyPath && caddyStartError !== undefined ? (
                          <>
                            {t('wizard.caddy.startFailed', { reason: t(caddyStartError.key as Parameters<typeof t>[0], caddyStartError.params) })}
                            {caddyStartError.installUrl !== undefined ? (
                              <> <a className="zr-wizard-link" href={caddyStartError.installUrl} target="_blank" rel="noreferrer">{caddyStartError.installUrl}</a></>
                            ) : null}
                          </>
                        ) : null}
                      </FormError>

                      <ul className="zr-wizard-lights">
                        {LIGHT_ORDER.map(({ key, light }) => {
                          const state = lights[light]
                          const labelText = light === 'publicUrl' && probingUrl
                            ? t('wizard.light.probing')
                            : t(LIGHT_LABEL[state])
                          return (
                            <li key={key} className="zr-wizard-light" data-state={state}>
                              <div className="zr-wizard-lightMain">
                                <span className="zr-wizard-dot" data-state={state} />
                                <span className="zr-wizard-lightName">{t(key)}</span>
                              </div>
                              <span className="zr-wizard-lightState" data-state={state}>{labelText}</span>
                            </li>
                          )
                        })}
                      </ul>

                      <FormError className="zr-wizard-notice" data-tone="error">
                        {startResult !== undefined && !startResult.ok
                          ? (() => {
                              const copy = startFailureCopy(startResult)
                              return t('wizard.startFailed', { reason: t(copy.key, copy.params) })
                            })()
                          : null}
                      </FormError>

                      <TabList
                        idPrefix="zr-wizard-pair-target"
                        ariaLabel={t('wizard.pairTarget.label')}
                        className="zr-wizard-targetTabs"
                        tabClassName="zr-wizard-targetTab"
                        disabled={disabled}
                        value={pairTarget}
                        onChange={setPairTarget}
                        tabs={[
                          { value: 'web', label: t('wizard.pairTarget.web') },
                          { value: 'desktop-client', label: t('wizard.pairTarget.desktop') },
                        ]}
                      />

                      <TabPanel idPrefix="zr-wizard-pair-target" value={pairTarget} className="zr-wizard-formStack">
                        {pairTarget === 'web' ? (
                        <>
                          {webPairRequested && visiblePairing !== null ? (
                            <div className="zr-wizard-pairPanel">
                              {qrImgUrl !== null ? (
                                <img
                                  className="zr-wizard-qr"
                                  data-usable="true"
                                  src={qrImgUrl}
                                  alt={t('wizard.qrHint')}
                                  width={156}
                                  height={156}
                                />
                              ) : null}
                              <div className="zr-wizard-pairMeta">
                                <span className="zr-wizard-label">{t('wizard.pairingCode')}</span>
                                <p className="zr-wizard-code">{visiblePairing.pairingCode}</p>
                                <p className="zr-wizard-countdown">{t('wizard.pairingSeconds', { seconds: String(pairingSecondsLeft(visiblePairing.expiresAt, now)) })}</p>
                                <p className="zr-wizard-hint">{t('wizard.qrHint')}</p>
                              </div>
                            </div>
                          ) : null}

                          <StatusNotice className="zr-wizard-notice" data-tone="ok">
                            {poll?.result === 'pass' ? t('wizard.verifyPass', { deviceId: poll.deviceId }) : null}
                          </StatusNotice>
                          <FormError className="zr-wizard-notice" data-tone="error">
                            {poll?.result === 'cookie-insecure'
                              ? t('wizard.verifyCookieInsecure')
                              : poll?.result === 'code-expired'
                                ? t('wizard.verifyExpired')
                                : poll?.result === 'stale'
                                  ? t('wizard.verifyStale')
                                  : null}
                          </FormError>
                          <StatusNotice className="zr-wizard-hint">
                            {webPairRequested && (poll?.result === 'pending' || poll?.result === 'not-started')
                              ? t('wizard.verifyPending')
                              : !webPairRequested && poll === undefined
                                ? t('wizard.verifyNotStarted')
                                : null}
                          </StatusNotice>
                        </>
                      ) : (
                        <div className="zr-wizard-desktopBox">
                          <p className="zr-wizard-hint">{t('wizard.desktop.guide')}</p>
                          <div className="zr-wizard-field">
                            <span className="zr-wizard-label">{t('wizard.desktop.addressLabel')}</span>
                            <code className="zr-wizard-input">{resolvedHostEndpoint}</code>
                          </div>
                          {desktopPairing !== undefined && desktopPairing.expiresAt > now ? (
                            <div className="zr-wizard-pairMeta">
                              <span className="zr-wizard-label">{t('wizard.pairingCode')}</span>
                              <p className="zr-wizard-code">{desktopPairing.code}</p>
                              <p className="zr-wizard-countdown">
                                {t('wizard.pairingSeconds', { seconds: String(pairingSecondsLeft(desktopPairing.expiresAt, now)) })}
                              </p>
                            </div>
                          ) : null}
                          <div className="zr-wizard-row">
                            <button
                              type="button"
                              className="zr-wizard-btn zr-wizard-btnPrimary"
                              disabled={disabled || desktopPairBusy}
                              onClick={() => { void runDesktopPair() }}
                            >
                              {desktopPairing !== undefined && desktopPairing.expiresAt > now ? t('wizard.desktop.regenerate') : t('wizard.desktop.generate')}
                            </button>
                            {desktopPairing !== undefined && desktopPairing.expiresAt > now ? (
                              <button
                                type="button"
                                className="zr-wizard-btn"
                                disabled={disabled || desktopPairBusy}
                                onClick={() => { void copyDesktopInfo() }}
                              >
                                {desktopCopy.copied ? t('wizard.card.copied') : t('wizard.desktop.copyInfo')}
                              </button>
                            ) : null}
                          </div>
                          {desktopPairing !== undefined && desktopPairing.expiresAt > now && desktopCopy.failed ? (
                            <p className="zr-wizard-notice" data-tone="error" role="alert">
                              {t('wizard.card.copyFailed')}
                            </p>
                          ) : null}
                          <FormError className="zr-wizard-notice" data-tone="error">
                            {desktopPairFailed ? t('wizard.peer.actionFailed') : null}
                          </FormError>
                        </div>
                      )}
                      </TabPanel>
                    </>
                  ) : (
                    <>
                      {/* MS-8: with more than one paired server the step
                          switches between them; the selection defaults to the
                          entry the last pairing (or the management modal)
                          touched. */}
                      {serverRows.length > 1 ? (
                        <TabList
                          idPrefix="zr-wizard-client-server"
                          ariaLabel={t('wizard.client.serverPicker')}
                          className="zr-wizard-targetTabs"
                          tabClassName="zr-wizard-targetTab"
                          value={activeServer?.entryId ?? serverRows[0]?.entryId ?? ''}
                          onChange={setActiveClientEntryId}
                          tabs={serverRows.map((server) => ({
                            value: server.entryId,
                            label: server.displayName !== '' ? server.displayName : server.serverUrl,
                          }))}
                        />
                      ) : null}

                      {(() => {
                        const serverBody = (
                          <>
                            {activeServer !== undefined ? (
                              <div className="zr-wizard-serviceInfo">
                                <span className="zr-wizard-dot" data-state={serverDotState(activeServer.state)} />
                                <span className="zr-wizard-lightName">{activeServer.displayName !== '' ? activeServer.displayName : activeServer.serverUrl}</span>
                                <span className="zr-wizard-hint">{activeServer.serverUrl}</span>
                              </div>
                            ) : null}

                            <ul className="zr-wizard-lights">
                              {CLIENT_LIGHT_ORDER.map(({ key, light }) => (
                                <li key={key} className="zr-wizard-light" data-state={serverLights[light]}>
                                  <div className="zr-wizard-lightMain">
                                    <span className="zr-wizard-dot" data-state={serverLights[light]} />
                                    <span className="zr-wizard-lightName">{t(key)}</span>
                                  </div>
                                  <span className="zr-wizard-lightState" data-state={serverLights[light]}>{t(LIGHT_LABEL[serverLights[light]])}</span>
                                </li>
                              ))}
                            </ul>

                            {activeServer !== undefined ? (
                              <div className="zr-wizard-row">
                                {activeServer.nextRetryAt !== undefined ? (
                                  <button
                                    type="button"
                                    className="zr-wizard-btn zr-wizard-btnPrimary"
                                    disabled={serverBusyEntry !== null}
                                    onClick={() => { void runServerAction(CLIENT_RECONNECT_ROUTE, activeServer.entryId, { entryId: activeServer.entryId }) }}
                                  >
                                    {serverBusyEntry === activeServer.entryId ? t('settings.client.reconnectBusy') : t('settings.client.reconnect')}
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  className="zr-wizard-btn"
                                  disabled={serverBusyEntry !== null}
                                  onClick={() => {
                                    const entryId = activeServer.entryId
                                    void confirmDialog({
                                      title: t('settings.client.serverRemove'),
                                      body: t('settings.client.unpairServerConfirm'),
                                      confirmLabel: t('settings.client.serverRemove'),
                                      cancelLabel: t('confirmDialog.cancel'),
                                      tone: 'danger',
                                    }).then((confirmed) => {
                                      if (!confirmed) return
                                      void runServerAction(CLIENT_UNPAIR_ROUTE, entryId, { entryId }).then(() => {
                                        setActiveClientEntryId((current) => (current === entryId ? undefined : current))
                                      })
                                    })
                                  }}
                                >
                                  {t('settings.client.serverRemove')}
                                </button>
                              </div>
                            ) : null}
                          </>
                        )
                        if (serverRows.length > 1) {
                          return (
                            <TabPanel
                              idPrefix="zr-wizard-client-server"
                              value={activeServer?.entryId ?? serverRows[0]?.entryId ?? ''}
                              className="zr-wizard-formStack"
                            >
                              {serverBody}
                            </TabPanel>
                          )
                        }
                        return serverBody
                      })()}

                      {/* Legacy row-token fallback: a pre-pool pairing kept
                          its token in the row — unpairing it stays possible
                          even with no pool rows on screen. */}
                      {serverRows.length === 0 && roleSnapshot.deviceToken.configured ? (
                        <>
                          <div className="zr-wizard-row">
                            <button
                              type="button"
                              className="zr-wizard-btn"
                              disabled={clientUnpairBusy}
                              onClick={() => { void runClientUnpair() }}
                            >
                              {clientUnpairBusy ? t('settings.client.unpairBusy') : t('settings.client.unpair')}
                            </button>
                          </div>
                          <FormError className="zr-wizard-notice" data-tone="error">
                            {clientUnpairFailed ? t('wizard.peer.actionFailed') : null}
                          </FormError>
                        </>
                      ) : null}
                    </>
                  )}
                </div>

                <div className="zr-wizard-modalFooter">
                  <div className="zr-wizard-row">
                    <button
                      type="button"
                      className="zr-wizard-btn"
                      disabled={disabled}
                      onClick={() => setStep('configure')}
                    >
                      {t('wizard.back')}
                    </button>
                    {wizardRole === 'host' && resolvedVerifyUrl !== '' ? (
                      <button
                        type="button"
                        className="zr-wizard-btn"
                        disabled={disabled || probingUrl}
                        onClick={() => { void probeAccessUrl(resolvedVerifyUrl) }}
                      >
                        {probingUrl ? t('wizard.light.probing') : t('wizard.devicesModal.retest')}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="zr-wizard-btn"
                      onClick={() => setModalOpen(false)}
                    >
                      {t('wizard.modal.finish')}
                    </button>
                    {wizardRole === 'host' && pairTarget === 'web' ? (
                      <button
                        type="button"
                        className="zr-wizard-btn zr-wizard-btnPrimary"
                        disabled={disabled || probingUrl}
                        onClick={() => { void startVerification() }}
                      >
                        {verified ? t('wizard.reverify') : t('wizard.startVerify')}
                      </button>
                    ) : null}
                    {wizardRole === 'host' && pairTarget === 'desktop-client' ? (
                      <button
                        type="button"
                        className="zr-wizard-btn zr-wizard-btnPrimary"
                        disabled={disabled || desktopPairBusy}
                        onClick={() => { void runDesktopPair() }}
                      >
                        {desktopPairing !== undefined && desktopPairing.expiresAt > now ? t('wizard.desktop.regenerate') : t('wizard.desktop.generate')}
                      </button>
                    ) : null}
                    {/* MS-8: keep adding servers without leaving the wizard —
                        until the pool is full. */}
                    {wizardRole === 'client' && !poolSummary.limitReached ? (
                      <button
                        type="button"
                        className="zr-wizard-btn zr-wizard-btnPrimary"
                        onClick={openAddServerWizard}
                      >
                        {t('wizard.client.continueAdd')}
                      </button>
                    ) : null}
                  </div>
                </div>
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {devicesModalOpen ? (
        <div
          data-zen-remote="wizard-modal"
          onClick={() => {
            if (!deviceBusy) setDevicesModalOpen(false)
          }}
        >
          <div
            ref={devicesModalRef}
            className="zr-wizard-modalDialog"
            role="dialog"
            aria-modal="true"
            aria-label={t('wizard.devicesModal.title')}
            tabIndex={-1}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="zr-wizard-modalHeader">
              <div className="zr-wizard-headerText">
                <p className="zr-wizard-modalTitle">{t('wizard.devicesModal.title')}</p>
                <p className="zr-wizard-subtitle">{t('wizard.devicesModal.subtitle')}</p>
              </div>
              <button
                type="button"
                className="zr-wizard-cardCloseIcon"
                aria-label={t('wizard.card.close')}
                disabled={deviceBusy}
                onClick={() => setDevicesModalOpen(false)}
              >
                ×
              </button>
            </div>

            <div className="zr-wizard-modalBody">
              <FormError className="zr-wizard-notice" data-tone="error">
                {deviceError ? t('settings.actionFail') : null}
              </FormError>

              {allDevices.length === 0 ? (
                <p className="zr-wizard-notice">{t('settings.devicesEmpty')}</p>
              ) : (
                <ul className="zr-wizard-deviceList">
                  {allDevices.map((device) => (
                    <li key={device.id} className="zr-wizard-deviceItem">
                      <div className="zr-wizard-deviceHead">
                        <div className="zr-wizard-deviceTitleRow">
                          <span className="zr-wizard-lightName">{device.name}</span>
                          <span className="zr-wizard-deviceBadge">
                            {device.role === 'web' ? t('settings.deviceRoleWeb') : t('settings.deviceRoleDesktop')}
                          </span>
                          {device.role === 'web' ? (
                            <span className="zr-wizard-deviceBadge">
                              {!device.hasPush ? t('settings.devicePushOff') : device.pushEnabled ? t('settings.devicePushOn') : t('settings.devicePushPaused')}
                            </span>
                          ) : null}
                        </div>
                        <span className="zr-wizard-hint">
                          {t('settings.deviceLastSeen', { time: new Date(device.lastSeen).toLocaleString() })}
                        </span>
                      </div>

                      <div className="zr-wizard-deviceActions">
                        {device.role === 'web' ? (
                          <>
                            <select
                              className="zr-wizard-select"
                              aria-label={t('settings.deviceKindSelect', { name: device.name })}
                              disabled={disabled || deviceBusy}
                              value={device.kind}
                              onChange={(event) => {
                                void runDeviceAction({ action: 'set-kind', id: device.id, kind: event.currentTarget.value })
                              }}
                            >
                              <option value="auto">{t('settings.kindAuto')}</option>
                              <option value="phone">{t('settings.kindPhone')}</option>
                              <option value="desktop">{t('settings.kindDesktop')}</option>
                            </select>
                            <button
                              type="button"
                              className="zr-wizard-linkBtn"
                              aria-label={t('settings.devicePushToggle', { name: device.name })}
                              disabled={disabled || deviceBusy}
                              onClick={() => {
                                void runDeviceAction({ action: 'set-push', id: device.id, enabled: !device.pushEnabled })
                              }}
                            >
                              {device.pushEnabled ? t('settings.devicePushPause') : t('settings.devicePushResume')}
                            </button>
                          </>
                        ) : null}
                        <button
                          type="button"
                          className="zr-wizard-linkBtn"
                          disabled={disabled || deviceBusy}
                          onClick={() => setRenamingDevice({ id: device.id, draft: device.name })}
                        >
                          {t('settings.deviceRename')}
                        </button>
                        <button
                          type="button"
                          className="zr-wizard-linkBtn"
                          disabled={disabled || deviceBusy}
                          onClick={() => {
                            const deviceId = device.id
                            void confirmDialog({
                              title: t('settings.deviceRevoke'),
                              body: t('settings.revokeConfirm'),
                              confirmLabel: t('settings.deviceRevoke'),
                              cancelLabel: t('confirmDialog.cancel'),
                              tone: 'danger',
                            }).then((confirmed) => {
                              if (confirmed) void runDeviceAction({ action: 'revoke', id: deviceId })
                            })
                          }}
                        >
                          {t('settings.deviceRevoke')}
                        </button>
                      </div>

                      {renamingDevice?.id === device.id ? (
                        <div className="zr-wizard-row">
                          <input
                            className="zr-wizard-input"
                            style={{ flex: 1, minWidth: 160 }}
                            aria-label={t('settings.renamePrompt')}
                            maxLength={40}
                            value={renamingDevice.draft}
                            autoFocus
                            onChange={(event) => setRenamingDevice({ id: device.id, draft: event.currentTarget.value })}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') {
                                const trimmed = renamingDevice.draft.trim()
                                setRenamingDevice(null)
                                if (trimmed !== '' && trimmed !== device.name) {
                                  void runDeviceAction({ action: 'rename', id: device.id, name: trimmed })
                                }
                              }
                              if (event.key === 'Escape') setRenamingDevice(null)
                            }}
                          />
                          <button
                            type="button"
                            className="zr-wizard-btn zr-wizard-btnPrimary"
                            disabled={deviceBusy}
                            onClick={() => {
                              const trimmed = renamingDevice.draft.trim()
                              setRenamingDevice(null)
                              if (trimmed !== '' && trimmed !== device.name) {
                                void runDeviceAction({ action: 'rename', id: device.id, name: trimmed })
                              }
                            }}
                          >
                            {t('settings.renameSave')}
                          </button>
                          <button
                            type="button"
                            className="zr-wizard-btn"
                            disabled={deviceBusy}
                            onClick={() => setRenamingDevice(null)}
                          >
                            {t('settings.renameCancel')}
                          </button>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="zr-wizard-modalFooter">
              <div className="zr-wizard-row">
                {allDevices.length > 0 ? (
                  <button
                    type="button"
                    className="zr-wizard-btn zr-wizard-btnDanger"
                    disabled={disabled || deviceBusy}
                    onClick={() => {
                      void confirmDialog({
                        title: t('settings.revokeAll'),
                        body: t('settings.revokeAllConfirm'),
                        confirmLabel: t('settings.revokeAll'),
                        cancelLabel: t('confirmDialog.cancel'),
                        tone: 'danger',
                      }).then((confirmed) => {
                        if (confirmed) void runDeviceAction({ action: 'revoke-all' })
                      })
                    }}
                  >
                    {t('settings.revokeAll')}
                  </button>
                ) : null}
              </div>
              <div className="zr-wizard-row">
                <button
                  type="button"
                  className="zr-wizard-btn"
                  disabled={deviceBusy}
                  onClick={() => setDevicesModalOpen(false)}
                >
                  {t('wizard.card.close')}
                </button>
                <button
                  type="button"
                  className="zr-wizard-btn"
                  disabled={disabled || deviceBusy}
                  onClick={() => {
                    setDevicesModalOpen(false)
                    openWizardAt('verify', { role: 'host', target: 'desktop-client' })
                  }}
                >
                  {t('wizard.overview.pairDesktop')}
                </button>
                <button
                  type="button"
                  className="zr-wizard-btn zr-wizard-btnPrimary"
                  disabled={disabled || deviceBusy}
                  onClick={() => {
                    setDevicesModalOpen(false)
                    openWizardAt('verify', { role: 'host', target: 'web' })
                  }}
                >
                  {t('wizard.overview.pairPhone')}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {serversModalOpen ? (
        <div
          data-zen-remote="wizard-modal"
          onClick={() => {
            if (serverBusyEntry === null) setServersModalOpen(false)
          }}
        >
          <div
            ref={serversModalRef}
            className="zr-wizard-modalDialog"
            role="dialog"
            aria-modal="true"
            aria-label={t('wizard.serversModal.title')}
            tabIndex={-1}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="zr-wizard-modalHeader">
              <div className="zr-wizard-headerText">
                <p className="zr-wizard-modalTitle">{t('wizard.serversModal.title')}</p>
                <p className="zr-wizard-subtitle" data-limit={poolSummary.limitReached ? 'true' : undefined}>
                  {t('wizard.serversModal.subtitle', { count: serverRows.length, max: poolSummary.maxServers })}
                </p>
              </div>
              <button
                type="button"
                className="zr-wizard-cardCloseIcon"
                aria-label={t('wizard.card.close')}
                disabled={serverBusyEntry !== null}
                onClick={() => setServersModalOpen(false)}
              >
                ×
              </button>
            </div>

            <div className="zr-wizard-modalBody">
              {/* MS-8: a full pool shouts here too — this is the surface a
                  user at 8/8 lands on when they try to add one more. */}
              <FormError className="zr-wizard-notice" data-tone="error">
                {poolSummary.limitReached ? t('wizard.overview.limitNote', { max: poolSummary.maxServers }) : null}
              </FormError>
              <FormError className="zr-wizard-notice" data-tone="error">
                {serverActionFailed ? t('settings.actionFail') : null}
              </FormError>

              {serverRows.length === 0 ? (
                <p className="zr-wizard-notice">{t('settings.client.serversEmpty', { max: poolSummary.maxServers })}</p>
              ) : (
                <ul className="zr-wizard-deviceList">
                  {serverRows.map((server) => {
                    const badge = serverBadgeCopy(server, now, t)
                    const name = server.displayName !== '' ? server.displayName : server.serverUrl
                    return (
                      <li key={server.entryId} className="zr-wizard-deviceItem">
                        <div className="zr-wizard-deviceHead">
                          <div className="zr-wizard-deviceTitleRow">
                            <span className="zr-wizard-dot" data-state={serverDotState(server.state)} />
                            <span className="zr-wizard-lightName">{name}</span>
                            <span className="zr-wizard-deviceBadge" data-tone={badge.tone}>
                              {badge.text}
                            </span>
                          </div>
                          <span className="zr-wizard-hint">{server.serverUrl}</span>
                        </div>

                        <div className="zr-wizard-deviceActions">
                          <button
                            type="button"
                            className="zr-wizard-linkBtn"
                            disabled={serverBusyEntry !== null}
                            onClick={() => {
                              setServersModalOpen(false)
                              setActiveClientEntryId(server.entryId)
                              openWizardAt('verify', { role: 'client' })
                            }}
                          >
                            {t('wizard.serversModal.viewStatus')}
                          </button>
                          {server.nextRetryAt !== undefined ? (
                            <button
                              type="button"
                              className="zr-wizard-linkBtn"
                              disabled={serverBusyEntry !== null}
                              onClick={() => { void runServerAction(CLIENT_RECONNECT_ROUTE, server.entryId, { entryId: server.entryId }) }}
                            >
                              {serverBusyEntry === server.entryId ? t('settings.client.reconnectBusy') : t('settings.client.reconnect')}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="zr-wizard-linkBtn"
                            disabled={serverBusyEntry !== null}
                            onClick={() => {
                              // 覆盖重配 pre-fills the entry's own address, so
                              // it stays usable at a FULL pool (an already-paired
                              // address never trips the cap).
                              setServersModalOpen(false)
                              setClientServerUrl(server.serverUrl)
                              setClientPairCode('')
                              setClientClaimFail(null)
                              openWizardAt('configure', { role: 'client' })
                            }}
                          >
                            {t('settings.client.repair')}
                          </button>
                          <button
                            type="button"
                            className="zr-wizard-linkBtn"
                            disabled={serverBusyEntry !== null}
                            onClick={() => {
                              const entryId = server.entryId
                              void confirmDialog({
                                title: t('settings.client.serverRemove'),
                                body: t('settings.client.unpairServerConfirm'),
                                confirmLabel: t('settings.client.serverRemove'),
                                cancelLabel: t('confirmDialog.cancel'),
                                tone: 'danger',
                              }).then((confirmed) => {
                                if (!confirmed) return
                                void runServerAction(CLIENT_UNPAIR_ROUTE, entryId, { entryId }).then(() => {
                                  setActiveClientEntryId((current) => (current === entryId ? undefined : current))
                                })
                              })
                            }}
                          >
                            {t('settings.client.serverRemove')}
                          </button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>

            <div className="zr-wizard-modalFooter">
              <div className="zr-wizard-row">
                {serverRows.length > 0 ? (
                  <button
                    type="button"
                    className="zr-wizard-btn zr-wizard-btnDanger"
                    disabled={serverBusyEntry !== null}
                    onClick={() => {
                      void confirmDialog({
                        title: t('settings.client.unpairAllServers'),
                        body: t('settings.client.unpairAllServersConfirm'),
                        confirmLabel: t('settings.client.unpairAllServers'),
                        cancelLabel: t('confirmDialog.cancel'),
                        tone: 'danger',
                      }).then((confirmed) => {
                        if (!confirmed) return
                        void runServerAction(CLIENT_UNPAIR_ROUTE, 'all', { all: true }).then(() => {
                          setActiveClientEntryId(undefined)
                        })
                      })
                    }}
                  >
                    {t('settings.client.unpairAllServers')}
                  </button>
                ) : null}
              </div>
              <div className="zr-wizard-row">
                <button
                  type="button"
                  className="zr-wizard-btn"
                  disabled={serverBusyEntry !== null}
                  onClick={() => setServersModalOpen(false)}
                >
                  {t('wizard.card.close')}
                </button>
                <button
                  type="button"
                  className="zr-wizard-btn zr-wizard-btnPrimary"
                  disabled={poolSummary.limitReached || serverBusyEntry !== null}
                  onClick={() => {
                    setServersModalOpen(false)
                    openAddServerWizard()
                  }}
                >
                  {t('wizard.overview.addServer')}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {peerDevicesModalOpen ? (
        <div
          data-zen-remote="wizard-modal"
          onClick={() => {
            if (peerBusyNode === null) setPeerDevicesModalOpen(false)
          }}
        >
          <div
            ref={peerDevicesModalRef}
            className="zr-wizard-modalDialog"
            role="dialog"
            aria-modal="true"
            aria-label={t('wizard.peer.devicesModalTitle')}
            tabIndex={-1}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="zr-wizard-modalHeader">
              <div className="zr-wizard-headerText">
                <p className="zr-wizard-modalTitle">{t('wizard.peer.devicesModalTitle')}</p>
                <p className="zr-wizard-subtitle" data-limit={peerSummary.limitReached ? 'true' : undefined}>
                  {t('wizard.peer.devicesModalSubtitle')}
                </p>
              </div>
              <button
                type="button"
                className="zr-wizard-cardCloseIcon"
                aria-label={t('wizard.card.close')}
                disabled={peerBusyNode !== null}
                onClick={() => setPeerDevicesModalOpen(false)}
              >
                ×
              </button>
            </div>

            <div className="zr-wizard-modalBody">
              {/* The modal states the SAME mount facts as the
                  tile — the local N / M line (a plain unknown word before the
                  first poll answers) and the raw network cap on its OWN line
                  whenever the body carried one, full or not. */}
              {peerView?.configured === true ? (
                <>
                  <p className="zr-wizard-subtitle" data-limit={peerSummary.limitReached ? 'true' : undefined}>
                    {peerSummary.mountedCount !== undefined && peerSummary.maxServers !== undefined
                      ? t('wizard.overview.peerMountCount', { count: String(peerSummary.mountedCount), max: String(peerSummary.maxServers) })
                      : '—'}
                  </p>
                  {peerSummary.limitReached === true && peerSummary.maxPeers !== undefined ? (
                    <p className="zr-wizard-subtitle">
                      {t('wizard.overview.peerNetworkCapNote', { max: String(peerSummary.maxPeers) })}
                    </p>
                  ) : null}
                </>
              ) : null}
              {peerView?.revokedNotice !== undefined ? (
                <div className="zr-wizard-notice zr-wizard-row" data-tone="error" role="alert" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <span>{t('wizard.peer.revokedBanner', { name: peerView.revokedNotice.deviceName })}</span>
                  <button
                    type="button"
                    className="zr-wizard-btn"
                    disabled={peerDismissBusy}
                    onClick={() => { void dismissPeerRevoked() }}
                  >
                    {t('wizard.peer.dismissRevoked')}
                  </button>
                </div>
              ) : null}
              <FormError className="zr-wizard-notice" data-tone="error">
                {peerSummary.limitReached === true ? t('wizard.overview.peerMountFull', { max: String(peerSummary.maxServers ?? '') }) : null}
              </FormError>
              <FormError className="zr-wizard-notice" data-tone="error">
                {peerActionFailed ? t('wizard.peer.actionFailed') : null}
              </FormError>
              <StatusNotice className="zr-wizard-notice" data-tone="ok">
                {peerNotice === 'trustOk' ? t('wizard.peer.trustOk') : null}
              </StatusNotice>

              {peerDevices.length === 0 ? (
                <p className="zr-wizard-notice">{t('wizard.peer.devicesModalEmpty')}</p>
              ) : (
                <ul className="zr-wizard-deviceList">
                  {peerDevices.map((device) => {
                    const dot = peerDeviceDot(device.path)
                    return (
                      <li key={device.nodeId} className="zr-wizard-deviceItem">
                        <div className="zr-wizard-deviceHead">
                          <div className="zr-wizard-deviceTitleRow">
                            <span className="zr-wizard-dot" data-state={dot} />
                            <span className="zr-wizard-lightName">{device.name !== '' ? device.name : device.nodeId}</span>
                            <span className="zr-wizard-deviceBadge" data-tone={device.path === 'mismatch' ? 'invalid' : dot === 'pass' ? 'live' : 'warn'}>
                              {peerDevicePathCopy(device.path, t)}
                            </span>
                            {device.path !== 'mismatch' && device.path !== 'offline' && device.rttMs !== null ? (
                              <span className="zr-wizard-deviceBadge">{t('wizard.peer.deviceRtt', { ms: String(device.rttMs) })}</span>
                            ) : null}
                            {device.path !== 'mismatch' && !device.mounted ? (
                              <span className="zr-wizard-deviceBadge">{t('wizard.peer.deviceIgnore')}</span>
                            ) : null}
                          </div>
                          <span className="zr-wizard-hint">{device.nodeId}</span>
                        </div>

                        <FormError className="zr-wizard-notice" data-tone="error">
                          {device.path === 'mismatch' ? t('wizard.peer.mismatchNote') : null}
                        </FormError>
                        {device.path === 'mismatch' ? (
                          <>
                            <div className="zr-wizard-deviceActions">
                              <button
                                type="button"
                                className="zr-wizard-btn zr-wizard-btnPrimary"
                                disabled={peerBusyNode !== null}
                                onClick={() => { void runPeerNodeAction(CLIENT_PEER_TRUST_ROUTE, device.nodeId, { nodeId: device.nodeId }) }}
                              >
                                {t('wizard.peer.trustNew')}
                              </button>
                            </div>
                          </>
                        ) : (
                          <div className="zr-wizard-deviceActions">
                            <label className="zr-wizard-checkRow">
                              <input
                                type="checkbox"
                                checked={device.mounted}
                                disabled={peerBusyNode !== null}
                                onChange={(event) => {
                                  void runPeerNodeAction(CLIENT_PEER_TOGGLE_MOUNT_ROUTE, device.nodeId, { nodeId: device.nodeId, mounted: event.currentTarget.checked })
                                }}
                              />
                              <span>{t('wizard.peer.deviceMount')}</span>
                            </label>
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>

            <div className="zr-wizard-modalFooter">
              <div className="zr-wizard-row">
                <button
                  type="button"
                  className="zr-wizard-btn"
                  disabled={peerBusyNode !== null}
                  onClick={() => setPeerDevicesModalOpen(false)}
                >
                  {t('wizard.card.close')}
                </button>
                <button
                  type="button"
                  className="zr-wizard-btn"
                  disabled={peerBusyNode !== null}
                  onClick={() => { void runPeerNodeAction(CLIENT_PEER_REPROBE_ROUTE, 'all', {}) }}
                >
                  {t('wizard.devicesModal.retest')}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {card === 'proxy' ? (
        <ProxyCard
          t={t}
          domain={(() => {
            if (domain.trim() !== '') return domain.trim()
            try {
              const parsed = new URL(serverUrl.trim())
              if (parsed.hostname !== '') return parsed.hostname
            } catch {}
            return 'dsh.example.com'
          })()}
          upstreamPort={upstreamPortOf(wizardStatus)}
          onCheck={() => {
            setStep('verify')
            void startVerification()
          }}
          onClose={() => setCard(undefined)}
        />
      ) : null}

      {card === 'token' ? (
        <TokenCard
          t={t}
          onUse={(token) => {
            void (async () => {
              await saveTokenValue(token)
              setCard(undefined)
            })()
          }}
          onClose={() => setCard(undefined)}
        />
      ) : null}

      {card === 'migrate' ? (
        <MigrateCard
          t={t}
          onRecheck={() => {
            setCard(undefined)
            void checkDomain()
          }}
          onClose={() => setCard(undefined)}
        />
      ) : null}

      {card === 'portforward' ? (
        <PortForwardCard t={t} port={Number(httpsPort.trim()) || 8443} onClose={() => setCard(undefined)} />
      ) : null}

      {advancedModalOpen ? (
        <div
          data-zen-remote="wizard-modal"
          onClick={() => {
            if (!advancedModalBusy) setAdvancedModalOpen(false)
          }}
        >
          <div
            ref={advancedModalRef}
            className="zr-wizard-modalDialog"
            role="dialog"
            aria-modal="true"
            aria-label={t('wizard.advancedModal.title')}
            tabIndex={-1}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="zr-wizard-modalHeader">
              <div className="zr-wizard-headerText">
                <p className="zr-wizard-modalTitle">{t('wizard.advancedModal.title')}</p>
                <p className="zr-wizard-subtitle">{t('wizard.advancedModal.subtitle')}</p>
              </div>
              <button
                type="button"
                className="zr-wizard-cardCloseIcon"
                aria-label={t('wizard.card.close')}
                disabled={advancedModalBusy}
                onClick={() => setAdvancedModalOpen(false)}
              >
                ×
              </button>
            </div>

            <div className="zr-wizard-modalBody">
              {(effectivePeer || effectiveClient) ? (
                <section className="zr-wizard-advGroup" data-group="display">
                  <div className="zr-wizard-advGroupHead">
                    <p className="zr-wizard-advGroupTitle">{t('wizard.advancedModal.groupDisplay')}</p>
                  </div>
                  <div className="zr-wizard-advGroupCard">
                    <div className="zr-wizard-advItem" data-disabled={hideInactiveState.locked ? 'true' : undefined}>
                      <div className="zr-wizard-advSwitchRow">
                        <div className="zr-wizard-bridgeMeta">
                          <span className="zr-wizard-lightName">{t('settings.fieldHideInactiveRemoteWorkspaces')}</span>
                          <span className="zr-wizard-hint">{t('settings.fieldHideInactiveRemoteWorkspacesHint')}</span>
                        </div>
                        <Switch
                          checked={hideInactiveState.value}
                          disabled={disabled || hideInactiveState.locked || advBusyField !== null}
                          label={t('settings.fieldHideInactiveRemoteWorkspaces')}
                          onChange={(next) => { void saveModalBoolean('hideInactiveRemoteWorkspaces', next) }}
                        />
                      </div>
                      {modalFieldMeta('hideInactiveRemoteWorkspaces')}
                    </div>
                  </div>
                </section>
              ) : null}

              {!effectiveClient ? (
                <>
                  <section className="zr-wizard-advGroup" data-group="share">
                    <div className="zr-wizard-advGroupHead">
                      <p className="zr-wizard-advGroupTitle">{t('settings.shareTitle')}</p>
                    </div>
                    <div className="zr-wizard-advGroupCard">
                      <div className="zr-wizard-advItem" data-disabled={idleHoursState.locked ? 'true' : undefined}>
                        <FormField
                          id="zr-wizard-idleHours"
                          className="zr-wizard-bridgeMeta"
                          label={t('settings.fieldIdleHours')}
                          labelClassName="zr-wizard-lightName"
                          hint={t('settings.fieldIdleHoursHint')}
                          hintClassName="zr-wizard-hint"
                          hintAs="span"
                          error={idleHoursInvalid ? t('settings.invalidHours') : undefined}
                          errorClassName="zr-wizard-advError"
                          invalid={idleHoursInvalid}
                        >
                          {(fieldProps) => (
                            <div className="zr-wizard-advControlRow">
                              <input
                                {...fieldProps}
                                type="text"
                                inputMode="decimal"
                                className="zr-wizard-input zr-wizard-advInput"
                                aria-label={t('settings.fieldIdleHours')}
                                data-invalid={idleHoursInvalid ? 'true' : undefined}
                                disabled={disabled || idleHoursState.locked || advBusyField === 'idleHours'}
                                value={idleHoursDraft}
                                onChange={(event) => {
                                  const nextText = event.currentTarget.value
                                  setIdleHoursDraft(nextText)
                                  setIdleHoursInvalid(IDLE_HOURS_FIELD_SPEC.parse(nextText) === undefined)
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') {
                                    event.preventDefault()
                                    void commitNumericField('idleHours', idleHoursDraft)
                                  }
                                }}
                                onBlur={() => { void commitNumericField('idleHours', idleHoursDraft) }}
                              />
                              {idleHoursDirty ? (
                                <button
                                  type="button"
                                  className="zr-wizard-btn"
                                  disabled={disabled || idleHoursState.locked || advBusyField !== null}
                                  onMouseDown={(event) => event.preventDefault()}
                                  onClick={() => { void commitNumericField('idleHours', idleHoursDraft) }}
                                >
                                  {advBusyField === 'idleHours' ? t('settings.saving') : t('settings.save')}
                                </button>
                              ) : null}
                            </div>
                          )}
                        </FormField>
                        {modalFieldMeta('idleHours')}
                      </div>

                      <div className="zr-wizard-advItem" data-disabled={autoShareModalState.locked ? 'true' : undefined}>
                        <div className="zr-wizard-advSwitchRow">
                          <div className="zr-wizard-bridgeMeta">
                            <span className="zr-wizard-lightName">{t('settings.fieldAutoShare')}</span>
                            <span className="zr-wizard-hint">{t('settings.fieldAutoShareHint')}</span>
                          </div>
                          <Switch
                            checked={autoShareModalState.value}
                            disabled={disabled || autoShareModalState.locked || advBusyField !== null}
                            label={t('settings.fieldAutoShare')}
                            onChange={(next) => { void saveModalBoolean('autoShareNewSessions', next) }}
                          />
                        </div>
                        {modalFieldMeta('autoShareNewSessions')}
                      </div>

                      {showRemoteEnvironments && (
                        <div className="zr-wizard-advItem" data-disabled={disabled || allowRemoteEnvsBusy ? 'true' : undefined}>
                          <div className="zr-wizard-advSwitchRow">
                            <div className="zr-wizard-bridgeMeta">
                              <div className="zr-wizard-switchTitleRow">
                                <span className="zr-wizard-lightName">{t('settings.fieldAllowRemoteEnvironments')}</span>
                                <span className="zr-wizard-deviceBadge">{t('settings.remoteEnvsMinVersionBadge')}</span>
                              </div>
                              <span className="zr-wizard-hint">{t('wizard.allowRemoteEnvironmentsHint')}</span>
                            </div>
                            <Switch
                              checked={allowRemoteEnvironments}
                              disabled={disabled || allowRemoteEnvsBusy}
                              label={t('settings.fieldAllowRemoteEnvironments')}
                              onChange={(next) => { void toggleAllowRemoteEnvironments(next) }}
                            />
                          </div>
                          {modalFieldMeta('allowRemoteEnvironments')}
                        </div>
                      )}

                      <div className="zr-wizard-advItem" data-disabled={allowRemoteWorkspaceManageModalState.locked ? 'true' : undefined}>
                        <div className="zr-wizard-advSwitchRow">
                          <div className="zr-wizard-bridgeMeta">
                            <span className="zr-wizard-lightName">{t('settings.fieldAllowRemoteWorkspaceManage')}</span>
                            <span className="zr-wizard-hint">{t('settings.fieldAllowRemoteWorkspaceManageHint')}</span>
                          </div>
                          <Switch
                            checked={allowRemoteWorkspaceManageModalState.value}
                            disabled={disabled || allowRemoteWorkspaceManageModalState.locked || advBusyField !== null}
                            label={t('settings.fieldAllowRemoteWorkspaceManage')}
                            onChange={(next) => { void saveModalBoolean('allowRemoteWorkspaceManage', next) }}
                          />
                        </div>
                        {modalFieldMeta('allowRemoteWorkspaceManage')}
                      </div>

                      <div
                        className="zr-wizard-advItem"
                        data-disabled={workspaceRootsState.locked || !allowRemoteWorkspaceManageModalState.value ? 'true' : undefined}
                      >
                        <FormField
                          id="zr-wizard-remoteWorkspaceRoots"
                          className="zr-wizard-bridgeMeta"
                          label={t('settings.fieldRemoteWorkspaceRoots')}
                          labelClassName="zr-wizard-lightName"
                          hint={t('settings.fieldRemoteWorkspaceRootsHint')}
                          hintClassName="zr-wizard-hint"
                          hintAs="span"
                          error={workspaceRootsInvalid ? t('settings.invalidWorkspaceRoots') : undefined}
                          errorClassName="zr-wizard-advError"
                          invalid={workspaceRootsInvalid}
                        >
                          {(fieldProps) => (
                            <div className="zr-wizard-advControlRow">
                              <textarea
                                {...fieldProps}
                                className="zr-wizard-input zr-wizard-textarea"
                                rows={3}
                                aria-label={t('settings.fieldRemoteWorkspaceRoots')}
                                placeholder={t('settings.remoteWorkspaceRootsPlaceholder')}
                                data-invalid={workspaceRootsInvalid ? 'true' : undefined}
                                disabled={disabled || workspaceRootsState.locked || !allowRemoteWorkspaceManageModalState.value || advBusyField === 'remoteWorkspaceRoots'}
                                value={workspaceRootsDraft}
                                onChange={(event) => {
                                  const nextText = event.currentTarget.value
                                  setWorkspaceRootsDraft(nextText)
                                  setWorkspaceRootsInvalid(WORKSPACE_ROOTS_FIELD_SPEC.parse(nextText) === undefined)
                                }}
                                onBlur={() => { void commitWorkspaceRootsField(workspaceRootsDraft) }}
                              />
                              {workspaceRootsDirty ? (
                                <button
                                  type="button"
                                  className="zr-wizard-btn"
                                  disabled={disabled || workspaceRootsState.locked || !allowRemoteWorkspaceManageModalState.value || advBusyField !== null}
                                  onMouseDown={(event) => event.preventDefault()}
                                  onClick={() => { void commitWorkspaceRootsField(workspaceRootsDraft) }}
                                >
                                  {advBusyField === 'remoteWorkspaceRoots' ? t('settings.saving') : t('settings.save')}
                                </button>
                              ) : null}
                            </div>
                          )}
                        </FormField>
                        {modalFieldMeta('remoteWorkspaceRoots')}
                      </div>

                      {effectivePeer && overviewReadyUrl !== null ? (
                        <div className="zr-wizard-advItem">
                          <div className="zr-wizard-advSwitchRow">
                            <div className="zr-wizard-bridgeMeta">
                              <span className="zr-wizard-lightName">{t('wizard.peer.pwaAutoApprove')}</span>
                              <span className="zr-wizard-hint">{t('wizard.peer.pwaAutoApproveHint')}</span>
                            </div>
                            <Switch
                              checked={hostedStatus?.autoApproveSameAccount !== false}
                              disabled={disabled || hostedAutoApproveBusy}
                              label={t('wizard.peer.pwaAutoApprove')}
                              onChange={(next) => { void toggleHostedAutoApprove(next) }}
                            />
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </section>

                  <section className="zr-wizard-advGroup" data-group="push">
                    <div className="zr-wizard-advGroupHead">
                      <p className="zr-wizard-advGroupTitle">{t('settings.pushTitle')}</p>
                      <p className="zr-wizard-hint">{t('settings.reloadNote')}</p>
                    </div>
                    <div className="zr-wizard-advGroupCard">
                      <div className="zr-wizard-advItem" data-disabled={pushEnabledState.locked ? 'true' : undefined}>
                        <div className="zr-wizard-advSwitchRow">
                          <div className="zr-wizard-bridgeMeta">
                            <span className="zr-wizard-lightName">{t('settings.fieldPushEnabled')}</span>
                            <span className="zr-wizard-hint">{t('settings.fieldPushEnabledHint')}</span>
                          </div>
                          <Switch
                            checked={pushEnabledState.value}
                            disabled={disabled || pushEnabledState.locked || advBusyField !== null}
                            label={t('settings.fieldPushEnabled')}
                            onChange={(next) => { void saveModalBoolean('pushEnabled', next) }}
                          />
                        </div>
                        {modalFieldMeta('pushEnabled')}
                      </div>

                      {([
                        ['pushSessionName', pushSessionNameState, 'settings.fieldPushSessionName', 'settings.fieldPushSessionNameHint'],
                        ['pushSummary', pushSummaryState, 'settings.fieldPushSummary', 'settings.fieldPushSummaryHint'],
                        ['pushTurnEnd', pushTurnEndState, 'settings.fieldPushTurnEnd', 'settings.fieldPushTurnEndHint'],
                        ['pushTool', pushToolState, 'settings.fieldPushTool', 'settings.fieldPushToolHint'],
                      ] as const).map(([field, state, labelKey, hintKey]) => (
                        <div key={field} className="zr-wizard-advItem" data-disabled={pushOff || state.locked ? 'true' : undefined}>
                          <div className="zr-wizard-advSwitchRow">
                            <div className="zr-wizard-bridgeMeta">
                              <span className="zr-wizard-lightName">{t(labelKey)}</span>
                              <span className="zr-wizard-hint">{t(hintKey)}</span>
                            </div>
                            <Switch
                              checked={!pushOff && state.value}
                              disabled={disabled || state.locked || pushOff || advBusyField !== null}
                              label={t(labelKey)}
                              onChange={(next) => { void saveModalBoolean(field, next) }}
                            />
                          </div>
                          {modalFieldMeta(field)}
                        </div>
                      ))}

                      <div className="zr-wizard-advItem" data-disabled={pushDebounceState.locked ? 'true' : undefined}>
                        <FormField
                          id="zr-wizard-pushDebounceMs"
                          className="zr-wizard-bridgeMeta"
                          label={t('settings.fieldPushDebounceMs')}
                          labelClassName="zr-wizard-lightName"
                          hint={t('settings.fieldPushDebounceMsHint')}
                          hintClassName="zr-wizard-hint"
                          hintAs="span"
                          error={pushDebounceInvalid ? t('settings.invalidNonNegativeInt') : undefined}
                          errorClassName="zr-wizard-advError"
                          invalid={pushDebounceInvalid}
                        >
                          {(fieldProps) => (
                            <div className="zr-wizard-advControlRow">
                              <input
                                {...fieldProps}
                                type="text"
                                inputMode="numeric"
                                className="zr-wizard-input zr-wizard-advInput"
                                aria-label={t('settings.fieldPushDebounceMs')}
                                data-invalid={pushDebounceInvalid ? 'true' : undefined}
                                disabled={disabled || pushDebounceState.locked || advBusyField === 'pushDebounceMs'}
                                value={pushDebounceDraft}
                                onChange={(event) => {
                                  const nextText = event.currentTarget.value
                                  setPushDebounceDraft(nextText)
                                  setPushDebounceInvalid(PUSH_DEBOUNCE_FIELD_SPEC.parse(nextText) === undefined)
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') {
                                    event.preventDefault()
                                    void commitNumericField('pushDebounceMs', pushDebounceDraft)
                                  }
                                }}
                                onBlur={() => { void commitNumericField('pushDebounceMs', pushDebounceDraft) }}
                              />
                              {pushDebounceDirty ? (
                                <button
                                  type="button"
                                  className="zr-wizard-btn"
                                  disabled={disabled || pushDebounceState.locked || advBusyField !== null}
                                  onMouseDown={(event) => event.preventDefault()}
                                  onClick={() => { void commitNumericField('pushDebounceMs', pushDebounceDraft) }}
                                >
                                  {advBusyField === 'pushDebounceMs' ? t('settings.saving') : t('settings.save')}
                                </button>
                              ) : null}
                            </div>
                          )}
                        </FormField>
                        {modalFieldMeta('pushDebounceMs')}
                      </div>

                      <div className="zr-wizard-advItem" data-disabled={langState.locked ? 'true' : undefined}>
                        <FormField
                          id="zr-wizard-lang"
                          className="zr-wizard-bridgeMeta"
                          label={t('settings.fieldLang')}
                          labelClassName="zr-wizard-lightName"
                          hint={t('settings.fieldLangHint')}
                          hintClassName="zr-wizard-hint"
                          hintAs="span"
                        >
                          {(fieldProps) => (
                            <div className="zr-wizard-advControlRow">
                              <select
                                {...fieldProps}
                                className="zr-wizard-advSelect"
                                aria-label={t('settings.fieldLang')}
                                disabled={disabled || langState.locked || advBusyField !== null}
                                value={langState.value}
                                onChange={(event) => { void saveModalSelect('lang', event.currentTarget.value) }}
                              >
                                {PUSH_LANG_OPTIONS.map((option) => (
                                  <option key={option} value={option}>
                                    {option === 'auto' ? t('settings.langAuto') : option === 'zh' ? t('settings.langZh') : t('settings.langEn')}
                                  </option>
                                ))}
                              </select>
                            </div>
                          )}
                        </FormField>
                        {modalFieldMeta('lang')}
                      </div>
                    </div>
                  </section>

                  <section className="zr-wizard-advGroup" data-group="bridge">
                    <div className="zr-wizard-advGroupHead">
                      <p className="zr-wizard-advGroupTitle">{t('settings.bridge.title')}</p>
                      <p className="zr-wizard-hint">{t('settings.bridge.consentHint')}</p>
                    </div>
                    <div className="zr-wizard-advGroupCard">
                      {serverScopeBridges.length > 0 ? (
                        serverScopeBridges.map((row) => (
                          <div key={row.plugin} className="zr-wizard-advItem">
                            <div className="zr-wizard-advSwitchRow">
                              <div className="zr-wizard-bridgeMeta">
                                <span className="zr-wizard-lightName">{row.plugin}</span>
                                <span className="zr-wizard-bridgeDesc">{t('settings.bridge.consentToggle')}</span>
                              </div>
                              <Switch
                                checked={row.consent}
                                disabled={disabled || bridgeBusyPlugin !== null}
                                label={`${row.plugin} · ${t('settings.bridge.consentToggle')}`}
                                onChange={(checked) => { void toggleWizardPluginConsent(row.plugin, checked) }}
                              />
                            </div>
                          </div>
                        ))
                      ) : (
                        <p className="zr-wizard-advEmpty">{t('settings.bridge.empty')}</p>
                      )}
                    </div>
                  </section>
                </>
              ) : null}

              <section className="zr-wizard-advGroup" data-group="privacy">
                <div className="zr-wizard-advGroupHead">
                  <p className="zr-wizard-advGroupTitle">{t('wizard.advancedModal.groupPrivacy')}</p>
                </div>
                <div className="zr-wizard-advGroupCard">
                  <div
                    className="zr-wizard-advItem"
                    data-disabled={(telemetryViaBlocked || telemetryEnabledState.locked || telemetryPreview?.envDisabled === true) ? 'true' : undefined}
                  >
                    <div className="zr-wizard-advSwitchRow">
                      <div className="zr-wizard-bridgeMeta">
                        <span className="zr-wizard-lightName">{t('settings.telemetry.toggle')}</span>
                        <span className="zr-wizard-hint">
                          {t('settings.telemetry.hint')}{' '}
                          <a className="zr-wizard-link" href={t('settings.telemetry.privacyPolicyUrl')} target="_blank" rel="noreferrer">
                            {t('settings.telemetry.privacyPolicy')}
                          </a>
                        </span>
                        {telemetryPreview?.envDisabled === true ? (
                          <span className="zr-wizard-hint">
                            {t('settings.telemetry.envDisabled', { reason: telemetryPreview.envDisabledReason ?? 'env' })}
                          </span>
                        ) : null}
                        {telemetryModalSaveError !== null ? (
                          <span className="zr-wizard-advError" data-invalid="true" role="alert">
                            {t(telemetryModalSaveError === 'rowSyncFailed' ? 'settings.telemetry.rowSyncFailed' : 'settings.telemetry.saveFailed')}
                          </span>
                        ) : null}
                      </div>
                      <Switch
                        checked={telemetryPreview?.envDisabled === true ? false : (telemetryPreview?.effectiveEnabled ?? telemetryEnabledState.value)}
                        disabled={disabled || telemetryViaBlocked || telemetryEnabledState.locked || telemetryPreview?.envDisabled === true || advBusyField !== null}
                        label={t('settings.telemetry.toggle')}
                        onChange={(next) => { void saveModalBoolean('telemetryEnabled', next) }}
                      />
                    </div>
                  </div>
                </div>
              </section>
            </div>

            <div className="zr-wizard-modalFooter">
              <div className="zr-wizard-row">
                <button
                  type="button"
                  className="zr-wizard-btn"
                  disabled={advancedModalBusy}
                  onClick={() => setAdvancedModalOpen(false)}
                >
                  {t('wizard.card.close')}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
      {activeHostedTicketModal !== null ? (
        <div
          data-zen-remote="wizard-modal"
          onClick={closeHostedTicketModal}
        >
          <div
            ref={hostedTicketModalRef}
            className="zr-wizard-modalDialog"
            role="dialog"
            aria-modal="true"
            aria-label={t('wizard.peer.pwaTicketTitle')}
            tabIndex={-1}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="zr-wizard-modalHeader">
              <div className="zr-wizard-headerText">
                <p className="zr-wizard-modalTitle">{t('wizard.peer.pwaTicketTitle')}</p>
                <p className="zr-wizard-subtitle">{t('wizard.peer.pwaTicketSub')}</p>
              </div>
              <button
                type="button"
                className="zr-wizard-cardCloseIcon"
                aria-label={t('wizard.card.close')}
                onClick={closeHostedTicketModal}
              >
                ×
              </button>
            </div>
            <div className="zr-wizard-modalBody">
              <div className="zr-wizard-pairPanel">
                {activeHostedTicketModal.qrDataUrl !== null ? (
                  <img
                    className="zr-wizard-qr"
                    data-usable="true"
                    src={activeHostedTicketModal.qrDataUrl}
                    alt={t('wizard.peer.pwaTicketTitle')}
                    width={176}
                    height={176}
                  />
                ) : null}
                <div className="zr-wizard-pairMeta">
                  <p className="zr-wizard-countdown">
                    {t('wizard.pairingSeconds', { seconds: String(pairingSecondsLeft(activeHostedTicketModal.expiresAt, now)) })}
                  </p>
                  <p className="zr-wizard-urlChip">{activeHostedTicketModal.loginUrl}</p>
                  <div className="zr-wizard-row">
                    <button
                      type="button"
                      className="zr-wizard-btn zr-wizard-btnPrimary"
                      onClick={() => {
                        void hostedTicketCopy.copy(activeHostedTicketModal.loginUrl)
                      }}
                    >
                      {hostedTicketCopy.copied ? t('wizard.card.copied') : t('wizard.peer.pwaTicketCopy')}
                    </button>
                  </div>
                  {hostedTicketCopy.failed ? (
                    <p className="zr-wizard-notice" data-tone="error" role="alert">
                      {t('wizard.card.copyFailed')}
                    </p>
                  ) : null}
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : null}
      {announcer}
    </div>
  )
}
