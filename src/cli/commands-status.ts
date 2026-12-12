/**
 * CLI-3: the `status` command — one identity read (ping) plus whatever the
 * role actually answers, rendered either as pretty JSON (`--json`) or as
 * bilingual terminal lines. `--debug` is its own branch: fetch the plugin
 * process's redacted diagnostic report over IPC and write it to a file
 * (explicit path or a `zen-remote-debug-<role>-<yyyymmdd-hhmm>.json` in the
 * working directory).
 *
 * Per SPEC the IPC channel only carries structured data — every terminal
 * string is rendered here through the translator. The per-server line
 * renderer is shared with `commands-client.ts` (`client list` prints the
 * same rows), so the two surfaces cannot drift.
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ADMIN_STATUS_ROUTE, ADMIN_SHARES_ROUTE } from '../admin-routes.js'
import { WIZARD_STATUS_ROUTE } from '../wizard/routes.js'
import {
  CLIENT_PEER_STATUS_ROUTE,
  CLIENT_STATUS_ROUTE,
  CLIENT_TELEMETRY_ACK_ROUTE,
  CLIENT_TELEMETRY_PREVIEW_ROUTE,
  CLIENT_TELEMETRY_STEP_ROUTE,
} from '../client-routes.js'
import type { CliIpcClient, CliIpcRequestResult, CliPingResponse } from './ipc-client.js'
import type { CliTranslator } from './i18n.js'
import type { CliExecutionContext } from './context.js'

/** One pool `servers` row (client/status), defensively typed — the command
 * layer renders whatever shape arrived, it never trusts it. */
export type ServerRow = Record<string, unknown>

/**
 * Fetch one JSON object over IPC; every failure mode (transport error,
 * error status, non-object body) is `null` — a broken surface means "no
 * information" for a status view, never a failed command.
 */
export async function fetchBody(run: () => Promise<CliIpcRequestResult>): Promise<ServerRow | null> {
  try {
    const result = await run()
    if (result.status < 200 || result.status >= 300) return null
    return plainOf(result.body)
  } catch {
    return null
  }
}

export function plainOf(value: unknown): ServerRow | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as ServerRow)
    : null
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function stateLabelOf(t: CliTranslator, value: unknown): string {
  switch (value) {
    case 'online': return t('status.online')
    case 'connecting': return t('status.connecting')
    case 'offline': return t('status.offline')
    case 'revoked': return t('status.state.revoked')
    case 'incompatible': return t('status.state.incompatible')
    case 'unpaired': return t('status.unpaired')
    default: return stringOf(value) === '' ? t('status.offline') : String(value)
  }
}

export function compatLabelOf(t: CliTranslator, value: unknown): string {
  const compat = plainOf(value)
  if (compat === null) return t('status.client.compatUnavailable')
  const different = arrayOf(compat.different).length
  if (different > 0) return t('status.client.compatDiff', { count: different })
  if (arrayOf(compat.unavailable).length > 0) return t('status.client.compatUnavailable')
  return t('status.client.compatOk')
}

export function bridgeLabelOf(t: CliTranslator, value: unknown): string {
  const plugins = arrayOf(value)
  const bridged = plugins.filter((entry) => plainOf(entry)?.bridged === true).length
  return t('status.client.bridgeCount', { count: bridged })
}

/** The peer gateway admission label (PG-10): the seven engine states
 * translated, an unknown value rendered as-is. Shared with the `peer`
 * command family's own renderings. */
export function gatewayStateLabel(t: CliTranslator, value: unknown): string {
  switch (value) {
    case 'idle': return t('peer.gateway.idle')
    case 'connecting': return t('peer.gateway.connecting')
    case 'pending-approval': return t('peer.gateway.pending-approval')
    case 'authorized': return t('peer.gateway.authorized')
    case 'paused': return t('peer.gateway.paused')
    case 'revoked': return t('peer.gateway.revoked')
    case 'identity-error': return t('peer.gateway.identity-error')
    case 'offline': return t('peer.gateway.offline')
    default: return stringOf(value) === '' ? t('peer.gateway.offline') : String(value)
  }
}

/** The peer connection-path label: 局域网直连 / 直连 / 经网关中转 / 身份异常 /
 * 离线. Unknown values render as 离线, the engine's default verdict. */
export function peerPathLabelOf(t: CliTranslator, value: unknown): string {
  switch (value) {
    case 'lan': return t('peer.path.lan')
    case 'p2p': return t('peer.path.p2p')
    case 'relay': return t('peer.path.relay')
    case 'mismatch': return t('peer.path.mismatch')
    default: return t('peer.path.offline')
  }
}

// ===========================================================================
// Peer mount-capacity facts (PC-11c) — one normalization and one line
// renderer shared by `peer status` and the total `status` peer section, so
// the two surfaces cannot disagree about the same body. The semantics mirror
// the settings page's derive (PC-11a / PC-11b / PC-11a-fix1): `undefined`
// means the body carried no usable fact — unknown renders as unknown, it is
// never guessed from `maxPeers - 1` or the historic pairing constant.
// ===========================================================================

export interface PeerCapacityFacts {
  /** The network's announced device cap INCLUDING this machine — the raw
   * `maxPeers` verbatim when it answered a finite number. NOT the mount cap. */
  maxPeers: number | undefined
  /** This machine's EFFECTIVE remote-mount cap: a safe integer in the
   * config's own 1..64 band; a fractional or out-of-band word is protocol
   * junk and stays unknown. */
  maxServers: number | undefined
  /** This machine's actual mounted remotes: the body's count when it is a
   * non-negative safe integer (never clamped — an over-cap stock after a
   * downscale stays visible); without one, the per-row `mounted` flags count
   * only when EVERY row of the list carries a boolean (an explicit empty
   * list is a real zero; a list with missing flags stays unknown). */
  mountedCount: number | undefined
  /** `mountedCount >= maxServers` once BOTH facts are known; `undefined`
   * otherwise — `false` would claim room that may not exist. */
  limitReached: boolean | undefined
}

/** Normalize one peer status body's capacity facts. Pure, defensive: a junk
 * body yields all-unknown, never a plausible-looking guess. */
export function peerCapacityOf(body: ServerRow | null): PeerCapacityFacts {
  const raw = body === null ? {} : body
  const maxPeers = typeof raw.maxPeers === 'number' && Number.isFinite(raw.maxPeers) ? raw.maxPeers : undefined
  const maxServersRaw = raw.maxServers
  const maxServers = typeof maxServersRaw === 'number' && Number.isSafeInteger(maxServersRaw) && maxServersRaw >= 1 && maxServersRaw <= 64
    ? maxServersRaw
    : undefined
  const rows = Array.isArray(raw.peers) ? raw.peers : undefined
  const listCountable = rows !== undefined && rows.every((row) => {
    const record = plainOf(row)
    return record !== null && typeof record.mounted === 'boolean'
  })
  const mountedRaw = raw.mountedCount
  const mountedCount = typeof mountedRaw === 'number' && Number.isSafeInteger(mountedRaw) && mountedRaw >= 0
    ? mountedRaw
    : listCountable
      ? rows.filter((row) => plainOf(row)?.mounted === true).length
      : undefined
  return {
    maxPeers,
    maxServers,
    mountedCount,
    limitReached: mountedCount !== undefined && maxServers !== undefined ? mountedCount >= maxServers : undefined,
  }
}

export function peerCapacityLines(t: CliTranslator, body: ServerRow | null): string[] {
  const facts = peerCapacityOf(body)
  const lines: string[] = [
    `  ${facts.mountedCount !== undefined && facts.maxServers !== undefined
      ? t('peer.status.mountCount', { count: facts.mountedCount, max: facts.maxServers })
      : t('peer.status.mountUnknown')}`,
  ]
  if (facts.limitReached === true) {
    lines.push(`  ${t('peer.status.mountFull', { max: facts.maxServers ?? '' })}`)
    if (facts.maxPeers !== undefined) {
      lines.push(`  ${t('peer.status.networkCap', { max: facts.maxPeers })}`)
    }
  }
  return lines
}

export function serverLineText(t: CliTranslator, row: ServerRow): string {
  const name = stringOf(row.displayName) !== '' ? stringOf(row.displayName) : stringOf(row.serverName)
  return `[${stringOf(row.entryId)}] ${name}  ${stringOf(row.serverUrl)}  ${stateLabelOf(t, row.state)}  ${compatLabelOf(t, row.compat)} · ${bridgeLabelOf(t, row.pluginBridge)}`
}

function defaultDebugPath(role: string, now: Date, cwd: string): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
  return join(cwd, `zen-remote-debug-${role}-${stamp}.json`)
}

async function debugReportFlow(ctx: CliExecutionContext, ping: CliPingResponse): Promise<number> {
  const { t, ipc, args } = ctx
  const out = ctx.stdout
  let report: unknown
  try {
    report = await ipc.getDebugReport()
  } catch (error) {
    out.write(`${t('status.debugFailed', { error: error instanceof Error ? error.message : String(error) })}\n`)
    return 1
  }
  // The route answers HTTP error statuses as JSON envelopes ({ ok: false,
  // error }) — a 503 no-handler or a 404 must never land in a file dressed
  // up as a report (CLI-3-fix). Only a real report shape proceeds to disk.
  const reportRecord = plainOf(report)
  if (reportRecord === null || reportRecord.ok === false || !('_meta' in reportRecord)) {
    const error = plainOf(reportRecord?.error)
    const detail = typeof error?.code === 'string'
      ? error.code
      : reportRecord === null ? 'not an object' : 'missing _meta'
    out.write(`${t('status.debugFailed', { error: detail })}\n`)
    return 1
  }
  const outPath = args.options.debugPath ?? defaultDebugPath(ping.role, ctx.now?.() ?? new Date(), ctx.cwd ?? process.cwd())
  try {
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  } catch (error) {
    out.write(`${t('status.debugWriteFailed', { error: error instanceof Error ? error.message : String(error) })}\n`)
    return 1
  }
  if (args.options.json) {
    out.write(`${JSON.stringify({ ok: true, path: outPath, report }, null, 2)}\n`)
  }
  out.write(`${t('status.debugWritten', { path: outPath })}\n`)
  return 0
}

function hostJsonSection(admin: ServerRow | null, wizard: ServerRow | null, shares: ServerRow | null): ServerRow {
  const gateway = admin === null ? null : plainOf(admin.gateway)
  const reachable = admin?.gatewayReachable === true
  const port = typeof gateway?.port === 'number'
    ? gateway.port
    : typeof wizard?.gatewayActualPort === 'number' ? wizard.gatewayActualPort : null
  const devices = gateway === null ? [] : arrayOf(gateway.devices)
  const deviceList = devices
    .map((device) => plainOf(device))
    .filter((device): device is ServerRow => device !== null)
    .map((device) => ({ name: stringOf(device.name), role: stringOf(device.role) }))
  return {
    gateway: { reachable, port },
    ingress: {
      mode: stringOf(wizard?.mode) === '' ? 'off' : stringOf(wizard?.mode),
      publicUrl: stringOf(wizard?.publicUrl),
      caddyRunning: wizard?.caddyRunning === true,
      cloudflaredRunning: wizard?.cloudflaredRunning === true,
    },
    devices: { count: deviceList.length, list: deviceList },
    sharedSessions: arrayOf(shares?.shares).length,
  }
}

function renderHostSection(t: CliTranslator, admin: ServerRow | null, wizard: ServerRow | null, shares: ServerRow | null): string[] {
  const lines: string[] = [t('status.host.title')]
  const gateway = admin === null ? null : plainOf(admin.gateway)
  if (admin?.gatewayReachable === true && gateway !== null) {
    const port = typeof gateway.port === 'number' ? gateway.port : wizard?.gatewayActualPort
    lines.push(`  ${typeof port === 'number' ? t('status.host.gatewayUp', { port }) : t('status.host.gatewayUpNoPort')}`)
  } else {
    lines.push(`  ${t('status.host.gatewayDown')}`)
  }
  const mode = stringOf(wizard?.mode) === '' ? 'off' : stringOf(wizard?.mode)
  lines.push(`  ${t('status.host.ingress', { mode })}`)
  const publicUrl = stringOf(wizard?.publicUrl)
  if (publicUrl !== '') lines.push(`  ${t('status.host.publicUrl', { publicUrl })}`)
  if (mode === 'caddy') {
    lines.push(`  ${t('status.host.processCaddy', { state: wizard?.caddyRunning === true ? t('status.process.running') : t('status.process.stopped') })}`)
  }
  if (mode === 'cloudflared') {
    lines.push(`  ${t('status.host.processTunnel', { state: wizard?.cloudflaredRunning === true ? t('status.process.running') : t('status.process.stopped') })}`)
  }
  const devices = gateway === null ? [] : arrayOf(gateway.devices)
  lines.push(`  ${t('status.host.devices', { count: devices.length })}`)
  for (const device of devices) {
    const record = plainOf(device)
    if (record === null) continue
    const name = stringOf(record.name)
    if (name === '') continue
    lines.push(t('status.host.deviceLine', { name, deviceRole: stringOf(record.role) }))
  }
  lines.push(`  ${t('status.host.sharedSessions', { count: arrayOf(shares?.shares).length })}`)
  return lines
}

function renderClientSection(t: CliTranslator, client: ServerRow): string[] {
  const lines: string[] = [t('status.client.title')]
  const servers = arrayOf(client.servers)
    .map((row) => plainOf(row))
    .filter((row): row is ServerRow => row !== null)
  const max = typeof client.maxServers === 'number' ? client.maxServers : 8
  lines.push(`  ${t('status.client.pairedCount', { count: servers.length, max })}`)
  if (servers.length >= max) lines.push(`  ${t('client.limitReached')}`)
  for (const row of servers) {
    lines.push(`  ${serverLineText(t, row)}`)
    const lastError = stringOf(row.lastError)
    if (lastError !== '') lines.push(`      ${t('status.client.lastError', { error: lastError })}`)
  }
  return lines
}

/** The terminal peer section (PG-10): the node's virtual-network facts —
 * node id, joined network + gateway, admission state, and one row per
 * network device. A missing engine answer renders nothing (the section title
 * alone) instead of failing the command. */
export function renderPeerSection(t: CliTranslator, peer: ServerRow | null): string[] {
  const lines: string[] = [t('peer.status.title')]
  if (peer === null) return lines
  const nodeId = typeof peer.nodeId === 'string' ? peer.nodeId : ''
  lines.push(`  ${t('peer.status.nodeId', { nodeId })}`)
  if (peer.gatewayState === 'identity-error') {
    lines.push(`  ${t('peer.status.gatewayState', { state: gatewayStateLabel(t, peer.gatewayState) })}`)
    lines.push(`  ${t('peer.status.identityError')}`)
    return lines
  }
  if (peer.configured !== true) {
    lines.push(`  ${t('peer.status.notJoined')}`)
    return lines
  }
  const networkId = typeof peer.networkId === 'string' ? peer.networkId : ''
  const origin = typeof peer.gatewayOrigin === 'string' && peer.gatewayOrigin !== '' ? peer.gatewayOrigin : '—'
  lines.push(`  ${t('peer.status.joined', { networkId, origin })}`)
  lines.push(`  ${t('peer.status.gatewayState', { state: gatewayStateLabel(t, peer.gatewayState) })}`)
  if (peer.forceRelay === true) {
    lines.push(`  ${t('peer.status.forceRelay')}`)
  }
  lines.push(...peerCapacityLines(t, peer))
  const peers = arrayOf(peer.peers)
    .map((row) => plainOf(row))
    .filter((row): row is ServerRow => row !== null)
  lines.push(`  ${t('peer.status.deviceCount', { count: peers.length })}`)
  for (const row of peers) {
    const rttMs = row.rttMs
    const rtt = typeof rttMs === 'number' && Number.isFinite(rttMs) ? t('peer.status.rtt', { rttMs }) : '—'
    const directRtt = typeof row.directRttMs === 'number' && Number.isFinite(row.directRttMs) ? row.directRttMs : undefined
    // T5: the cap is a real status fact now (directCapMs, gateway-owned);
    // absent on older daemons — render the suffix only when it is readable.
    const capMs = typeof peer.directCapMs === 'number' && Number.isFinite(peer.directCapMs) ? peer.directCapMs : undefined
    const capSuffix = capMs === undefined ? '' : t('peer.path.capSuffix', { cap: String(capMs) })
    // Only an RTT-cap demotion may read "over the cap"; a lost direct path
    // (or the peer's demote beacon) is plain relay. Old daemons send no reason.
    const reason = row.directDemoteReason
    const capDemoted = reason === undefined || reason === null || reason === 'rtt-cap'
    const path = row.directDemoted === true && directRtt !== undefined && capDemoted
      ? t('peer.path.relayDemoted', { rtt: String(directRtt), cap: capSuffix })
      : peerPathLabelOf(t, row.path)
    lines.push(t('peer.status.deviceLine', {
      name: typeof row.name === 'string' ? row.name : '',
      nodeId: typeof row.nodeId === 'string' ? row.nodeId : '',
      path,
      rtt,
      mounted: row.mounted === true ? t('peer.mounted.yes') : t('peer.mounted.no'),
    }))
  }
  const vs = plainOf(peer.versionSync)
  if (vs !== null) {
    const gatewayVer = typeof vs.gatewayVersion === 'string' && vs.gatewayVersion !== '' ? vs.gatewayVersion : '—'
    const recommendedVer = typeof vs.recommendedGatewayVersion === 'string' && vs.recommendedGatewayVersion !== '' ? vs.recommendedGatewayVersion : '—'
    const consoleUrl = typeof vs.gatewayConsoleUrl === 'string' && vs.gatewayConsoleUrl !== '' ? vs.gatewayConsoleUrl : '—'
    if (peer.gatewayState === 'incompatible') {
      lines.push(`  ${t('peer.status.versionIncompatibleHint', { gateway: gatewayVer, recommended: recommendedVer })}`)
    } else if (vs.gatewayOutdated === true) {
      lines.push(
        vs.inferredLegacyGateway === true
          ? `  ${t('peer.status.legacyGatewayHint', { recommended: recommendedVer, consoleUrl })}`
          : `  ${t('peer.status.gatewayOutdatedHint', { current: gatewayVer, recommended: recommendedVer })}`,
      )
    }
    if (vs.pluginOutdated === true && typeof vs.newerPluginVersion === 'string' && vs.newerPluginVersion !== '') {
      const currentPlugin = typeof vs.pluginVersion === 'string' && vs.pluginVersion !== '' ? vs.pluginVersion : '—'
      lines.push(`  ${t('peer.status.pluginOutdatedHint', { current: currentPlugin, latest: vs.newerPluginVersion })}`)
    }
  } else if (peer.gatewayState === 'incompatible') {
    lines.push(`  ${t('peer.status.versionIncompatibleHint', { gateway: '—', recommended: '—' })}`)
  }
  return lines
}

function statusJsonBody(
  ping: CliPingResponse,
  admin: ServerRow | null,
  wizard: ServerRow | null,
  shares: ServerRow | null,
  client: ServerRow | null,
  peer: ServerRow | null,
  telemetry: ServerRow | null,
): ServerRow {
  const body: ServerRow = {
    experimental: true,
    role: ping.role,
    pluginVersion: ping.pluginVersion,
    pid: ping.pid,
    serverName: ping.serverName,
  }
  if (ping.serves) body.host = hostJsonSection(admin, wizard, shares)
  if (ping.connects && client !== null) {
    body.client = { maxServers: typeof client.maxServers === 'number' ? client.maxServers : 8, servers: arrayOf(client.servers) }
  }
  if (ping.role === 'peer' && peer !== null) body.peer = peer
  if (telemetry !== null) body.telemetry = telemetry
  return body
}

function renderTelemetryStatusLine(t: CliTranslator, telemetry: ServerRow): string {
  if (telemetry.envDisabled === true) {
    const reason = typeof telemetry.envDisabledReason === 'string' && telemetry.envDisabledReason !== ''
      ? telemetry.envDisabledReason
      : 'env'
    return t('status.telemetry.label', { state: t('status.telemetry.envDisabled', { reason }) })
  }
  if (telemetry.enabled === false || telemetry.effectiveEnabled === false || telemetry.optedOut === true) {
    return t('status.telemetry.label', { state: t('status.telemetry.disabled') })
  }
  if (telemetry.prompted !== true) {
    return t('status.telemetry.label', { state: t('status.telemetry.unprompted') })
  }
  return t('status.telemetry.label', { state: t('status.telemetry.enabled') })
}

/**
 * `dsh-zen-remote status [--json] [--debug [outPath]] [--telemetry-preview]`. Identity from one
 * ping; the host surfaces (admin status, wizard status, share list), the
 * client pool status, and — on a peer node — the peer engine snapshot are
 * each fetched only when the role answers them. Exit codes: 0 on any
 * answered status, 1 when the ping itself or the debug round-trip failed.
 */
export async function runStatusCommand(ctx: CliExecutionContext): Promise<number> {
  const { t, ipc, args } = ctx
  const out = ctx.stdout
  let ping: CliPingResponse
  try {
    ping = await ipc.ping()
  } catch {
    out.write(`${t('status.notRunning')}\n`)
    return 1
  }

  if (args.options.telemetryPreview) {
    const preview = await fetchBody(() => ipc.request('GET', CLIENT_TELEMETRY_PREVIEW_ROUTE))
    if (preview === null) {
      out.write(`${t('status.telemetry.previewUnavailable')}\n`)
      return 1
    }
    out.write(`${JSON.stringify(preview, null, 2)}\n`)
    return 0
  }

  if (args.options.debug || args.options.debugPath !== undefined) {
    return await debugReportFlow(ctx, ping)
  }

  // The role decides which surfaces exist; fetches run concurrently and any
  // failure degrades to "no information" rather than failing the command.
  const [admin, wizard, shares, client, peer, telemetry] = await Promise.all([
    ping.serves ? fetchBody(() => ipc.request('GET', ADMIN_STATUS_ROUTE)) : Promise.resolve(null),
    ping.serves ? fetchBody(() => ipc.request('GET', WIZARD_STATUS_ROUTE)) : Promise.resolve(null),
    ping.serves ? fetchBody(() => ipc.request('GET', ADMIN_SHARES_ROUTE)) : Promise.resolve(null),
    ping.connects ? fetchBody(() => ipc.request('GET', CLIENT_STATUS_ROUTE)) : Promise.resolve(null),
    ping.role === 'peer' ? fetchBody(() => ipc.request('GET', CLIENT_PEER_STATUS_ROUTE)) : Promise.resolve(null),
    fetchBody(() => ipc.request('GET', CLIENT_TELEMETRY_PREVIEW_ROUTE)),
  ])

  if (telemetry !== null) {
    try {
      await ipc.request('POST', CLIENT_TELEMETRY_STEP_ROUTE, { kind: 'counter', counter: 'cliStatusRuns' })
    } catch {}
  }

  if (args.options.json) {
    out.write(`${JSON.stringify(statusJsonBody(ping, admin, wizard, shares, client, peer, telemetry), null, 2)}\n`)
    return 0
  }

  const lines = [
    t('status.line.role', { role: t(`status.role.${ping.role}`) }),
    t('status.machineName', { name: ping.serverName }),
    t('status.pluginVersion', { version: ping.pluginVersion }),
  ]
  if (ping.profileName !== undefined) lines.push(t('status.profile', { profile: ping.profileName }))
  if (ping.role === 'peer') lines.push(...renderPeerSection(t, peer))
  if (ping.serves) lines.push(...renderHostSection(t, admin, wizard, shares))
  if (ping.connects && client !== null) lines.push(...renderClientSection(t, client))
  if (telemetry !== null) lines.push(renderTelemetryStatusLine(t, telemetry))
  out.write(`${lines.join('\n')}\n`)
  return 0
}

export async function requestTelemetryAck(
  ipc: CliIpcClient,
  enabled: boolean,
  disclosed = false,
): Promise<{ ok: true; body: ServerRow } | { ok: false; envDisabledReason?: string }> {
  try {
    const ackRes = await ipc.request('POST', CLIENT_TELEMETRY_ACK_ROUTE, {
      enabled,
      ...(disclosed ? { disclosed: true } : {}),
    })
    const body = plainOf(ackRes.body)
    if (ackRes.status >= 200 && ackRes.status < 300 && body?.ok === true && body.applied === true) {
      return { ok: true, body }
    }
    const detail = plainOf(body?.data) ?? body
    if (detail?.envDisabled === true && typeof detail.envDisabledReason === 'string') {
      return { ok: false, envDisabledReason: detail.envDisabledReason }
    }
    return { ok: false }
  } catch {
    return { ok: false }
  }
}

export async function runTelemetryCommand(
  ctx: CliExecutionContext,
  action: 'on' | 'off' | 'status' | 'preview',
): Promise<number> {
  const { t, ipc, args } = ctx
  const out = ctx.stdout
  if (action === 'preview' || action === 'status') {
    const preview = await fetchBody(() => ipc.request('GET', CLIENT_TELEMETRY_PREVIEW_ROUTE))
    if (preview === null) {
      out.write(`${t('status.telemetry.previewUnavailable')}\n`)
      return 1
    }
    if (action === 'preview' || args.options.json) {
      out.write(`${JSON.stringify(preview, null, 2)}\n`)
      return 0
    }
    out.write(`${renderTelemetryStatusLine(t, preview)}\n`)
    return 0
  }
  const enabled = action === 'on'
  let disclosed = false
  if (enabled) {
    const preview = await fetchBody(() => ipc.request('GET', CLIENT_TELEMETRY_PREVIEW_ROUTE))
    if (preview === null || (preview.prompted !== true && preview.envDisabled !== true)) {
      const disclosureOut = args.options.json ? (ctx.stderr ?? process.stderr) : out
      disclosureOut.write(`${t('setup.telemetry.disclosure')}\n`)
      disclosed = preview?.envDisabled !== true
    } else if (preview.prompted === true) {
      disclosed = true
    }
  }
  const ack = await requestTelemetryAck(ipc, enabled, disclosed)
  if (!ack.ok) {
    if (ack.envDisabledReason !== undefined) {
      out.write(`${t('status.telemetry.envDisabled', { reason: ack.envDisabledReason })}\n`)
    } else {
      out.write(`${t('setup.telemetry.ackFailed')}\n`)
    }
    return 1
  }
  if (args.options.json) {
    out.write(`${JSON.stringify(ack.body, null, 2)}\n`)
    return 0
  }
  out.write(`${t(enabled ? 'setup.telemetry.kept' : 'setup.telemetry.disabled')}\n`)
  return 0
}
