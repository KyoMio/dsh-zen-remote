import { MAX_PAIRED_SERVERS } from './settings-form.ts'
import type { ClientServerView, PeerSyncReadinessView } from './settings-form.ts'

export const WIZARD_STATUS_ROUTE = '/_dsh/zen-remote/admin/wizard/status'
export const WIZARD_VERIFY_ROUTE = '/_dsh/zen-remote/admin/wizard/verify'
export const WIZARD_CF_TOKEN_ROUTE = '/_dsh/zen-remote/admin/wizard/cf-token'
export const WIZARD_TUNNEL_TOKEN_ROUTE = '/_dsh/zen-remote/admin/wizard/tunnel-token'
export const WIZARD_RELAY_PROBE_ROUTE = '/_dsh/zen-remote/admin/wizard/relay-probe'
export const WIZARD_CADDY_START_ROUTE = '/_dsh/zen-remote/admin/wizard/caddy/start'
export const WIZARD_CADDY_STOP_ROUTE = '/_dsh/zen-remote/admin/wizard/caddy/stop'
export const WIZARD_CADDY_STATUS_ROUTE = '/_dsh/zen-remote/admin/wizard/caddy/status'
export const WIZARD_TUNNEL_CHECK_ROUTE = '/_dsh/zen-remote/admin/wizard/tunnel/check-domain'
export const WIZARD_TUNNEL_SETUP_ROUTE = '/_dsh/zen-remote/admin/wizard/tunnel/setup'
export const WIZARD_TUNNEL_STOP_ROUTE = '/_dsh/zen-remote/admin/wizard/tunnel/stop'
export const WIZARD_TUNNEL_STATUS_ROUTE = '/_dsh/zen-remote/admin/wizard/tunnel/status'

export type CaddyState = 'running' | 'stopped' | 'never-started'

export interface TunnelExisting {
  id: string
  name: string
  status: string
}

export type TunnelSetupWire =
  | { ok: true; tunnelId: string; publicUrl: string }
  | { ok: false; reason: string; detail?: string; existing?: TunnelExisting[] }

export type TunnelCheckWire =
  | { ok: true; onCloudflare: boolean; zoneId: string | null }
  | { ok: false; reason: string; detail?: string }

export function tunnelFailureCopy(reason: string, detail?: string): { key: string; params: Record<string, string> } {
  switch (reason) {
    case 'tunnel-conflict':
      return { key: 'wizard.tunnel.conflict', params: {} }
    case 'zone-not-found':
      return { key: 'wizard.tunnel.zoneNotFound', params: {} }
    case 'dns-conflict':
      return { key: 'wizard.tunnel.dnsConflict', params: { detail: detail ?? '' } }
    case 'auth':
      return { key: 'wizard.tunnel.auth', params: {} }
    case 'network':
      return { key: 'wizard.tunnel.network', params: {} }
    case 'no-token':
      return { key: 'wizard.tunnel.noToken', params: {} }
    case 'bad-domain':
      return { key: 'wizard.tunnel.badDomain', params: {} }
    case 'spawn-failed':
      return { key: 'wizard.tunnel.spawnFailed', params: { detail: detail ?? '' } }
    default:
      return { key: 'wizard.tunnel.api', params: { detail: detail ?? reason } }
  }
}

export function tunnelCheckCopy(result: TunnelCheckWire): { key: string; tone: 'ok' | 'error' } {
  if (result.ok) {
    return result.onCloudflare
      ? { key: 'wizard.check.okOnCf', tone: 'ok' }
      : { key: 'wizard.check.okNotOnCf', tone: 'error' }
  }
  return { key: 'wizard.check.failed', tone: 'error' }
}

export interface WizardStatusBody {
  ok: true
  mode: 'off' | 'caddy' | 'external' | 'cloudflared'
  domain: string
  httpsPort: number
  publicUrl: string
  cfTokenConfigured: boolean
  tunnelTokenConfigured: boolean
  caddyRunning: boolean
  cloudflaredRunning: boolean
  gatewayActualPort: number | null
  lanAddress?: string
  lastHostProbe: { result: string; deviceId: string | null; at: number | null } | null
  lastExternalVerification: { result: string; deviceId: string | null; at: number | null } | null
  lastForwardedSource: { ip: string; at: number } | null
}

export type WizardVerifyPoll =
  | { result: 'not-started' }
  | { result: 'stale' }
  | { result: 'code-expired' }
  | { result: 'pending' }
  | { result: 'cookie-insecure'; deviceId: string }
  | { result: 'pass'; deviceId: string; at: number }

export type WizardVerifyStart =
  | { ok: true; pairingCode: string; publicUrl: string; expiresAt: number }
  | { ok: false; reason: 'no-public-url' | 'bad-public-url' | 'runtime-not-ready' | 'gateway-unreachable' | 'probe-failed' | 'pair-refused'; detail?: unknown }

export type WizardRole = 'host' | 'client' | 'peer'

/**
 * The row role a channel-config save writes (PG-9-fix): the phone-PWA
 * flows (Caddy / Cloudflare Tunnel / reverse proxy / LAN) run under
 * `wizardRole: 'host'`, and a peer that opened them from its lower PWA
 * section must keep its row role — writing `'host'` there would kick the
 * machine out of its virtual network. `keepPeerRole` is set exactly when
 * the user ENTERED the host-flow from a peer surface; a deliberate pick of
 * 「作为主服务端」 on the role cards clears it.
 */
export function targetHostSaveRole(keepPeerRole: boolean): 'host' | 'peer' {
  return keepPeerRole ? 'peer' : 'host'
}

export type WizardStep = 'pick' | 'configure' | 'verify'

export type WizardPath = 'caddy' | 'external' | 'cloudflared' | 'lan'

export function initialStep(status: WizardStatusBody | undefined): WizardStep {
  return status !== undefined && status.mode !== 'off' ? 'verify' : 'pick'
}

/**
 * Whether the inline overview card should render the configured status
 * dashboard instead of the first-time setup prompt. MS-6: the paired pool's
 * size is the client's first-class signal — since MS-5 a claim lands in the
 * pool store and never touches the row's `serverUrl` / `deviceToken`, so a
 * freshly multi-paired machine with an empty row must still read as
 * configured. `> 0` answers true no matter what the other inputs say; the
 * field is optional and an omitted one (or a zero) changes nothing.
 */
export function isWizardConfigured(input: {
  effectiveClient: boolean
  wizardStatus: WizardStatusBody | undefined
  pairedDeviceCount: number
  hasSavedHostConfig: boolean
  tokenConfigured: boolean
  clientServerUrl: string
  clientState: string | undefined
  pairedServerCount?: number
  peerConfigured?: boolean
}): boolean {
  if (input.peerConfigured === true) return true
  if ((input.pairedServerCount ?? 0) > 0) return true
  if (input.effectiveClient) {
    return input.tokenConfigured || input.clientServerUrl.trim() !== '' || input.clientState === 'connected'
  }
  if (input.wizardStatus !== undefined && (input.wizardStatus.mode !== 'off' || input.wizardStatus.publicUrl !== '')) {
    return true
  }
  return input.pairedDeviceCount > 0 || input.hasSavedHostConfig
}

export interface WizardFormSeed {
  domain: string
  httpsPort: string
  serverUrl: string
  path: WizardPath | undefined
}

/**
 * The configure-form seed from one wizard status projection (GW-fix-3/M1):
 * the projection (wizard/status) is the ONLY surface that carries the
 * ingress fields — admin/status strips them by design, so the form must
 * seed from here. Empty values leave the form untouched.
 */
export function formSeedOf(status: WizardStatusBody | undefined): WizardFormSeed {
  if (status === undefined || status.mode === 'off') {
    return { domain: '', httpsPort: '', serverUrl: '', path: undefined }
  }
  return {
    domain: status.domain,
    httpsPort: String(status.httpsPort),
    serverUrl: status.publicUrl,
    path: status.mode,
  }
}

/**
 * The reverse-proxy snippet's upstream port: the gateway's ACTUAL port as
 * the wizard runtime reports it, falling back to the configured default
 * 3088 when no status has landed yet (GW-fix-3/M2).
 */
export function upstreamPortOf(status: WizardStatusBody | undefined): number {
  return typeof status?.gatewayActualPort === 'number' && status.gatewayActualPort >= 1 && status.gatewayActualPort <= 65535
    ? status.gatewayActualPort
    : 3088
}

export function stepAfterPick(): WizardStep {
  return 'configure'
}

const HOSTNAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/

export function isValidHostname(value: string): boolean {
  return value.length <= 253 && HOSTNAME_PATTERN.test(value)
}

export function isValidPort(value: string): boolean {
  if (!/^\d+$/.test(value)) return false
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535
}

export function publicUrlFrom(domain: string, httpsPort: number): string {
  return httpsPort === 443 ? `https://${domain}` : `https://${domain}:${httpsPort}`
}

export function configureReadiness(
  path: WizardPath,
  form: { domain: string; httpsPort: string; cfToken: string; serverUrl: string },
): { ok: true; publicUrl: string; httpsPort: number } | { ok: false; error: 'bad-domain' | 'bad-port' | 'missing-token' | 'bad-server-url' } {
  if (path === 'lan') {
    const trimmed = form.serverUrl.trim().replace(/\/+$/u, '')
    if (trimmed === '') return { ok: true, publicUrl: '', httpsPort: 443 }
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return { ok: false, error: 'bad-server-url' }
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || (parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search !== '' || parsed.hash !== '') {
      return { ok: false, error: 'bad-server-url' }
    }
    return { ok: true, publicUrl: parsed.origin, httpsPort: 443 }
  }
  if (path === 'external') {
    // The user's own reverse proxy: the public origin is the one thing to
    // get right (same admission the probe applies — https, root path).
    const trimmed = form.serverUrl.trim().replace(/\/+$/u, '')
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return { ok: false, error: 'bad-server-url' }
    }
    if (parsed.protocol !== 'https:' || (parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search !== '' || parsed.hash !== '') {
      return { ok: false, error: 'bad-server-url' }
    }
    return { ok: true, publicUrl: parsed.origin, httpsPort: 443 }
  }
  if (!isValidHostname(form.domain.trim())) return { ok: false, error: 'bad-domain' }
  if (!isValidPort(form.httpsPort.trim())) return { ok: false, error: 'bad-port' }
  const port = Number(form.httpsPort.trim())
  if ((path === 'caddy' || path === 'cloudflared') && form.cfToken.trim() === '') return { ok: false, error: 'missing-token' }
  return { ok: true, publicUrl: publicUrlFrom(form.domain.trim(), port), httpsPort: port }
}

export type LightState = 'pass' | 'pending' | 'fail'

export interface WizardLights {
  gateway: LightState
  publicUrl: LightState
  pairing: LightState
}

const VERIFY_PENDING_RESULTS: ReadonlySet<string> = new Set(['not-started', 'pending', 'stale', 'code-expired'])

/**
 * The three progress lights, derived from the admin/status reachability
 * plus the verification poll result. Before a session is started the poll
 * answers `not-started`, which is a pending state — the public and pairing
 * lights stay amber (nothing has been tried, so red would just shout);
 * once started, an amber poll keeps them amber, a wrong-shape answer
 * (redirect, someone else's server) turns the public light red, and an
 * insecure cookie turns the pairing light red without ever passing.
 */
export function deriveWizardLights(input: {
  gatewayReachable: boolean
  poll: WizardVerifyPoll | undefined
  startResult?: WizardVerifyStart | undefined
}): WizardLights {
  const { poll, startResult } = input
  const startProbeFailed = startResult !== undefined && !startResult.ok
    && (startResult.reason === 'probe-failed' || startResult.reason === 'bad-public-url' || startResult.reason === 'no-public-url')
  const startProbePassed = startResult?.ok === true && poll?.result !== 'stale' && poll?.result !== 'cookie-insecure'
  const publicFail = startProbeFailed || (poll !== undefined && poll.result !== 'pass' && !VERIFY_PENDING_RESULTS.has(poll.result))
  return {
    gateway: input.gatewayReachable ? 'pass' : 'fail',
    publicUrl: startProbeFailed ? 'fail' : (poll?.result === 'pass' || startProbePassed) ? 'pass' : publicFail ? 'fail' : 'pending',
    pairing: poll?.result === 'pass' ? 'pass' : poll?.result === 'cookie-insecure' ? 'fail' : 'pending',
  }
}

export interface ClientWizardLights {
  credential: LightState
  connection: LightState
  sync: LightState
}

const CLIENT_FAIL_STATES: ReadonlySet<string> = new Set([
  'unreachable',
  'revoked',
  'incompatible',
  'invalid-url',
  'unexpected',
])

/**
 * The view states that will NOT come back on their own (MS-6): a revoked
 * token, an incompatible interface, an address that no longer parses — each
 * needs the settings page before that server serves again. They turn the
 * overview's connection light red; a merely `unreachable` server is mid-retry
 * and stays amber.
 */
const CLIENT_DEAD_STATES: ReadonlySet<string> = new Set(['revoked', 'incompatible', 'invalid-url'])

export interface WizardOverviewSummary {
  totalCount: number
  onlineCount: number
  offlineCount: number
  revokedCount: number
  maxServers: number
  limitReached: boolean
  connectionLight: LightState
  serversLight: LightState
}

export function deriveClientOverviewSummary(
  servers: readonly ClientServerView[],
  maxServers: number = MAX_PAIRED_SERVERS,
): WizardOverviewSummary {
  const totalCount = servers.length
  let onlineCount = 0
  let revokedCount = 0
  let deadCount = 0
  for (const server of servers) {
    if (server.state === 'connected') onlineCount += 1
    if (server.state === 'revoked') revokedCount += 1
    if (CLIENT_DEAD_STATES.has(server.state)) deadCount += 1
  }
  const offlineCount = totalCount - onlineCount - revokedCount
  const limitReached = totalCount >= maxServers
  const connectionLight: LightState = totalCount === 0
    ? 'pending'
    : onlineCount === totalCount
      ? 'pass'
      : deadCount > 0 ? 'fail' : 'pending'
  const serversLight: LightState = limitReached ? 'fail' : totalCount > 0 ? 'pass' : 'pending'
  return { totalCount, onlineCount, offlineCount, revokedCount, maxServers, limitReached, connectionLight, serversLight }
}

export function deriveClientWizardLights(input: {
  tokenConfigured: boolean
  clientState: string | undefined
  interceptInstalled?: boolean | undefined
}): ClientWizardLights {
  const connected = input.clientState === 'connected'
  const failed = input.clientState !== undefined && CLIENT_FAIL_STATES.has(input.clientState)
  return {
    credential: (input.tokenConfigured || connected) ? 'pass' : input.clientState === 'revoked' ? 'fail' : 'pending',
    connection: connected ? 'pass' : failed ? 'fail' : 'pending',
    sync: connected ? (input.interceptInstalled === false ? 'fail' : 'pass') : 'pending',
  }
}

export function deriveClientServerLights(server: ClientServerView | undefined): ClientWizardLights {
  if (server === undefined) return { credential: 'pending', connection: 'pending', sync: 'pending' }
  const connected = server.state === 'connected'
  return {
    credential: server.state === 'revoked' ? 'fail' : 'pass',
    connection: connected ? 'pass' : CLIENT_FAIL_STATES.has(server.state) ? 'fail' : 'pending',
    sync: connected ? ((server.compat?.mismatchedGroups.length ?? 0) > 0 ? 'fail' : 'pass') : 'pending',
  }
}

export type PeerDevicePath = 'lan' | 'p2p' | 'relay' | 'mismatch' | 'offline'

export interface PeerDeviceView {
  nodeId: string
  name: string
  mounted: boolean
  path: PeerDevicePath
  rttMs: number | null
}

export interface PeerCapacityFacts {
  maxServers?: number | undefined
  mountedCount?: number | undefined
  limitReached?: boolean | undefined
  maxPeers?: number | undefined
}

export interface PeerOverviewSummary {
  totalCount: number
  directCount: number
  relayCount: number
  mismatchCount: number
  offlineCount: number
  /** PC-11a: this machine's mounted remotes, verbatim from the body — NOT
   * the discovered count and never derived from the rows here (unknown
   * stays unknown). */
  mountedCount: number | undefined
  maxServers: number | undefined
  maxPeers: number | undefined
  /** PC-11a tri-state: `true` at (or over) the local mount cap — an
   * over-cap stock after a downscale stays `true` with the count shown
   * unclamped — and `undefined` while the cap or the count is unknown
   * (`false` would claim room that may not exist). */
  limitReached: boolean | undefined
  connectionLight: LightState
  devicesLight: LightState
}

export function derivePeerOverviewSummary(
  peers: readonly PeerDeviceView[],
  capacity: PeerCapacityFacts = {},
  options?: { includeSelf?: boolean },
): PeerOverviewSummary {
  let directCount = 0
  let relayCount = 0
  let mismatchCount = 0
  let offlineCount = 0
  for (const peer of peers) {
    if (peer.path === 'lan' || peer.path === 'p2p') directCount += 1
    else if (peer.path === 'relay') relayCount += 1
    else if (peer.path === 'mismatch') mismatchCount += 1
    else offlineCount += 1
  }
  const peerCount = peers.length
  const totalCount = peerCount + (options?.includeSelf ? 1 : 0)
  const usable = directCount + relayCount
  const mountedCount = capacity.mountedCount
  const maxServers = capacity.maxServers
  const limitReached = capacity.limitReached !== undefined
    ? capacity.limitReached
    : mountedCount !== undefined && maxServers !== undefined
      ? mountedCount >= maxServers
      : undefined
  const connectionLight: LightState = mismatchCount > 0
    ? 'fail'
    : peerCount === 0 || usable === 0
      ? 'pending'
      : usable === peerCount ? 'pass' : 'pending'
  const devicesLight: LightState = mismatchCount > 0 || limitReached === true
    ? 'fail'
    : limitReached === false && totalCount > 0 ? 'pass' : 'pending'
  return {
    totalCount,
    directCount,
    relayCount,
    mismatchCount,
    offlineCount,
    mountedCount,
    maxServers,
    maxPeers: capacity.maxPeers,
    limitReached,
    connectionLight,
    devicesLight,
  }
}

/** The third light's copy vocabulary (PC-14a) — exactly the locale keys the
 * derived verdicts may render, kept as a literal union so the component's
 * typed `t` accepts it and a typo fails the build instead of rendering
 * #MISSING. Every key here exists in BOTH dictionaries. */
export type PeerDiscoveryCopyKey =
  | 'wizard.peer.syncReady'
  | 'wizard.peer.syncWaitingPeers'
  | 'wizard.peer.syncIgnored'
  | 'wizard.peer.syncPartialReady'
  | 'wizard.peer.syncBlocked'
  | 'wizard.peer.syncGatewayHold'
  | 'wizard.peer.notJoined'

export interface PeerDiscoveryLightView {
  light: LightState
  copyKey: PeerDiscoveryCopyKey
  copyParams?: Record<string, string>
}

/**
 * The third peer wizard light (设备发现与会话同步) off `gatewayState` and
 * the 5 non-negative sync counts (PS-3a): network admission no longer blocks
 * when the network is empty or all discovered peers are ignored (`pass`), nor
 * when `limitReached` leaves extra candidates unmounted after mounted ones
 * are ready. Active handshakes in progress remain `pending` with counts;
 * when all candidates are blocked by TOFU mismatch, it stays `fail`.
 */
export function derivePeerDiscoveryLight(input: {
  gatewayState: string
  mismatchCount: number
  limitReached?: boolean | undefined
  sync?: PeerSyncReadinessView | undefined
}): PeerDiscoveryLightView {
  const { sync } = input
  const mismatch = Math.max(input.mismatchCount, sync?.mismatchCount ?? 0)
  if (input.gatewayState === 'unconfigured') {
    return { light: 'pending', copyKey: 'wizard.peer.notJoined' }
  }
  if (input.gatewayState !== 'authorized') {
    return mismatch > 0
      ? { light: 'fail', copyKey: 'wizard.peer.syncBlocked' }
      : { light: 'pending', copyKey: 'wizard.peer.syncGatewayHold' }
  }
  const readyCount = sync?.readyCount
  const mountedCandidateCount = sync?.mountedCandidateCount
  const candidateCount = sync?.candidateCount
  const ignoredCount = sync?.ignoredCount ?? 0
  if (
    sync === undefined
    || readyCount === undefined
    || mountedCandidateCount === undefined
    || candidateCount === undefined
  ) {
    return mismatch > 0
      ? { light: 'fail', copyKey: 'wizard.peer.syncBlocked' }
      : { light: 'pending', copyKey: 'wizard.peer.syncGatewayHold' }
  }
  if (candidateCount === 0 && mismatch === 0) {
    return {
      light: 'pass',
      copyKey: ignoredCount > 0 ? 'wizard.peer.syncIgnored' : 'wizard.peer.syncWaitingPeers',
    }
  }
  if (mismatch > 0 && mountedCandidateCount === 0) {
    return { light: 'fail', copyKey: 'wizard.peer.syncBlocked' }
  }
  if (
    (mountedCandidateCount > 0 && readyCount >= mountedCandidateCount)
    || (candidateCount > 0 && mountedCandidateCount === 0 && input.limitReached === true)
  ) {
    return { light: 'pass', copyKey: 'wizard.peer.syncReady' }
  }
  const total = mountedCandidateCount > 0 ? mountedCandidateCount : candidateCount
  return {
    light: 'pending',
    copyKey: 'wizard.peer.syncPartialReady',
    copyParams: { ready: String(readyCount), total: String(total) },
  }
}

export interface PeerWizardLights {
  identity: LightState
  admission: LightState
  discovery: LightState
}

/** The admission verdicts that need the network administrator or a local
 * repair before they come back — red, never amber. */
const PEER_ADMISSION_DEAD_STATES: ReadonlySet<string> = new Set(['mismatch', 'revoked', 'paused', 'identity-error'])

export function derivePeerWizardLights(input: {
  identityReady: boolean
  gatewayState: string
  mismatchCount: number
  limitReached?: boolean | undefined
  sync?: PeerSyncReadinessView | undefined
}): PeerWizardLights {
  const authorized = input.gatewayState === 'authorized'
  const identity: LightState = input.gatewayState === 'identity-error'
    ? 'fail'
    : input.identityReady ? 'pass' : 'pending'
  const admission: LightState = authorized
    ? 'pass'
    : PEER_ADMISSION_DEAD_STATES.has(input.gatewayState) ? 'fail' : 'pending'
  return {
    identity,
    admission,
    discovery: derivePeerDiscoveryLight({
      gatewayState: input.gatewayState,
      mismatchCount: input.mismatchCount,
      ...(input.limitReached !== undefined ? { limitReached: input.limitReached } : {}),
      ...(input.sync !== undefined ? { sync: input.sync } : {}),
    }).light,
  }
}

export type PeerAdvancedJoinError = 'bad-adv-gateway' | 'bad-adv-network-id' | 'bad-adv-join-key'

export function pairingSecondsLeft(expiresAt: number, now: number): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 1000))
}

export function caddyFailureCopy(
  error: string,
  detail?: string,
  installUrl?: string,
): { key: string; params: Record<string, string>; installUrl?: string } {
  switch (error) {
    case 'missing-token':
      return { key: 'wizard.caddy.failMissingToken', params: {} }
    case 'already-running':
      return { key: 'wizard.caddy.failAlreadyRunning', params: {} }
    case 'bad-config':
      return { key: 'wizard.caddy.failBadConfig', params: { detail: detail ?? '' } }
    case 'download-failed':
      return { key: 'wizard.caddy.failDownload', params: {}, ...(installUrl !== undefined ? { installUrl } : {}) }
    case 'validate-failed':
      return { key: 'wizard.caddy.failValidate', params: {} }
    default:
      return { key: 'wizard.caddy.failSpawn', params: {} }
  }
}

export interface SnippetInput {
  domain: string
  upstreamHost: string
  upstreamPort: number
  lang?: 'zh' | 'en' | undefined
}

function valid(input: SnippetInput): { domain: string; upstream: string; port: number } | null {
  if (!isValidHostname(input.domain)) return null
  if (!isValidHostname(input.upstreamHost)) return null
  if (!Number.isInteger(input.upstreamPort) || input.upstreamPort < 1 || input.upstreamPort > 65535) return null
  return { domain: input.domain, upstream: input.upstreamHost, port: input.upstreamPort }
}

export function nginxSnippetText(input: SnippetInput): string | null {
  const parts = valid(input)
  if (parts === null) return null
  const headerComment = input.lang === 'en'
    ? '# Place this in the http {} block (skip if you already have this map)'
    : '# 这段放在 http {} 层（若已有同名 map 则跳过）'
  return [
    headerComment,
    'map $http_upgrade $connection_upgrade {',
    '    default upgrade;',
    "    ''      close;",
    '}',
    '',
    'server {',
    '    listen 443 ssl;',
    `    server_name ${parts.domain};`,
    '',
    '    location / {',
    `        proxy_pass http://${parts.upstream}:${parts.port};`,
    '        proxy_http_version 1.1;',
    '        proxy_set_header Upgrade $http_upgrade;',
    '        proxy_set_header Connection $connection_upgrade;',
    '        proxy_set_header Host $host;',
    '        proxy_set_header X-Real-IP $remote_addr;',
    '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    '        proxy_set_header X-Forwarded-Proto $scheme;',
    '        proxy_buffering off;',
    '        client_max_body_size 512m;',
    '        proxy_read_timeout 3600s;',
    '        proxy_send_timeout 3600s;',
    '    }',
    '}',
    '',
  ].join('\n')
}

export function caddySnippetText(input: SnippetInput): string | null {
  const parts = valid(input)
  if (parts === null) return null
  return `${parts.domain} {\n    reverse_proxy ${parts.upstream}:${parts.port}\n}\n`
}

export function luckyStepTexts(input: SnippetInput): string[] | null {
  const parts = valid(input)
  if (parts === null) return null
  if (input.lang === 'en') {
    return [
      'In Lucky "Web Service", create a new rule listening on port 443 and bind your domain.',
      `Set the backend (reverse proxy target) to http://${parts.upstream}:${parts.port} and enable WebSocket support.`,
      'Turn on the catch-all switch to allow all paths, then save.',
    ]
  }
  return [
    '在 Lucky 的「Web 服务」里新建一条规则，监听 443 端口，绑定你的域名。',
    `后端（反代目标）填 http://${parts.upstream}:${parts.port}，开启 WebSocket 支持。`,
    '打开「万事大吉」开关（放行全部路径），保存即可生效。',
  ]
}

export const SNIPPET_KINDS = ['nginx', 'caddy', 'lucky'] as const
export type SnippetKind = (typeof SNIPPET_KINDS)[number]

export interface ActiveVerifyPairing {
  publicUrl: string
  pairingCode: string
  expiresAt: number
}

/** Normalize http(s) origin-only URLs identically to backend normalizeServerUrl (stripping trailing slashes and default ports). */
export function normalizeVerifyUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, '')
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && parsed.pathname === '/'
      && parsed.search === ''
      && parsed.hash === ''
      && parsed.username === ''
      && parsed.password === '') {
      return parsed.origin
    }
  } catch {
  }
  return trimmed
}

/** Return true when `pairing` carries a non-empty code matching `resolvedUrl` after URL normalization. */
export function isVerifyPairingForUrl(
  pairing: ActiveVerifyPairing | null | undefined,
  resolvedUrl: string,
): pairing is ActiveVerifyPairing {
  if (pairing === null || pairing === undefined || pairing.pairingCode === '') return false
  const pairingUrl = normalizeVerifyUrl(pairing.publicUrl)
  const targetUrl = normalizeVerifyUrl(resolvedUrl)
  return pairingUrl !== '' && pairingUrl === targetUrl
}

/** Resolve active pairing metadata only when unexpired and matching the normalized verified URL. */
export function resolveActiveVerifyPairing(
  pairing: ActiveVerifyPairing | null | undefined,
  resolvedUrl: string,
  nowMs: number,
): ActiveVerifyPairing | null {
  if (!isVerifyPairingForUrl(pairing, resolvedUrl) || pairing.expiresAt <= nowMs) {
    return null
  }
  return pairing
}
