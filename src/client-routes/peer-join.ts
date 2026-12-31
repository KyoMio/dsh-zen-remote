import { randomBytes } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { responseJson } from '../http.js'
import { OFFICIAL_PAIRING_ORIGIN } from '../official-pairing-origin.js'
import {
  assembleInviteUri,
  buildKeylessInviteUri,
  formatInviteUri,
  isLoopbackOrPrivateHostname,
  isOfficialGatewayHost,
  parseGatewayJoinInput,
  parseInviteUri,
} from '../peer/crypto.js'
import type { PeerEngine } from '../peer/engine.js'
import type { TelemetryClient } from '../telemetry/client.js'
import { CLAIM_TIMEOUT_MS, stringOrEmpty, type FetchLike } from './http-helpers.js'

const GATEWAY_SELECTION_TTL_MS = 5 * 60_000
const MAX_GATEWAY_SELECTIONS = 32

interface GatewayNetworkCandidate {
  id: string
  name: string
  admissionMode: string
  joinKey?: string
  ownerPermit?: string
}

export interface GatewaySelectionEntry {
  expiresAt: number
  rawHost: string
  hostname: string
  port: number
  tls: boolean
  networks: GatewayNetworkCandidate[]
}

interface PeerJoinContext {
  readonly fetchImpl: FetchLike
  readonly officialPairingOrigin?: string | undefined
  readonly telemetry?: TelemetryClient | undefined
  readonly selectionCache: Map<string, GatewaySelectionEntry>
}

interface ParsedGatewayHost {
  readonly rawHost: string
  readonly hostname: string
  readonly port: number
  readonly schemeMode: 'https' | 'http' | 'auto'
  readonly networkId?: string
}

interface ReachableGateway {
  readonly tls: boolean
  readonly origin: string
}

type GatewayLoginOutcome =
  | { readonly ok: true; readonly sessionCookie: string; readonly loginRes: Response }
  | { readonly ok: false; readonly status: number; readonly code: string }

type GatewayNetworksOutcome =
  | { readonly ok: true; readonly networks: GatewayNetworkCandidate[] }
  | { readonly ok: false; readonly status: number; readonly code: string }

async function isValidGatewayPing(res: Response): Promise<boolean> {
  if (res.status !== 200) return false
  try {
    const rawJson = JSON.parse(await res.text()) as unknown
    if (rawJson === null || typeof rawJson !== 'object' || Array.isArray(rawJson)) return false
    const record = rawJson as Record<string, unknown>
    if (record.ok !== true) return false
    if (record.gateway === true) return true
    const data = record.data
    return data !== null && typeof data === 'object' && !Array.isArray(data) && (data as Record<string, unknown>).gateway === true
  } catch {
    return false
  }
}

function extractGatewaySessionCookie(headers: Headers): string | undefined {
  const withGetSetCookie = headers as unknown as { getSetCookie?: () => string[] }
  const lines = typeof withGetSetCookie.getSetCookie === 'function'
    ? withGetSetCookie.getSetCookie()
    : (() => {
        const single = headers.get('set-cookie')
        return single !== null && single !== '' ? [single] : []
      })()
  for (const line of lines) {
    const match = /(?:^|[,\s])(zr_gw_session=[^;\s,]+)/u.exec(line)
    if (match) return match[1]
  }
  for (const line of lines) {
    const first = line.split(';', 1)[0]?.trim()
    if (first && first.includes('=') && !/^(expires|path|domain|max-age|samesite|secure|httponly)=/i.test(first)) {
      return first
    }
  }
  return undefined
}

function extractRawNetworkList(rawJson: unknown): unknown {
  if (rawJson === null) return undefined
  if (Array.isArray(rawJson)) return rawJson
  if (typeof rawJson !== 'object') return undefined
  const record = rawJson as Record<string, unknown>
  if (record.ok === true && Array.isArray(record.data)) return record.data
  if (
    record.ok === true
    && record.data !== null
    && typeof record.data === 'object'
    && !Array.isArray(record.data)
    && Array.isArray((record.data as Record<string, unknown>).networks)
  ) {
    return (record.data as Record<string, unknown>).networks
  }
  if (Array.isArray(record.networks)) return record.networks
  return undefined
}

function extractNetworkJoinKey(row: Record<string, unknown>, admissionMode: string): string | undefined {
  if (admissionMode === 'manual') return undefined
  if (typeof row.joinKey === 'string' && row.joinKey !== '') return row.joinKey
  if (typeof row.joinUri === 'string') return parseInviteUri(row.joinUri)?.joinKey
  return undefined
}

function parseGatewayNetworkList(rawJson: unknown): GatewayNetworkCandidate[] | null {
  const rawList = extractRawNetworkList(rawJson)
  if (!Array.isArray(rawList)) return null
  const networks: GatewayNetworkCandidate[] = []
  for (const item of rawList) {
    if (
      item === null
      || typeof item !== 'object'
      || Array.isArray(item)
      || typeof (item as { id?: unknown }).id !== 'string'
      || !/^[0-9a-f]{16}$/i.test((item as { id: string }).id)
      || typeof (item as { name?: unknown }).name !== 'string'
    ) {
      return null
    }
    const row = item as Record<string, unknown>
    const admissionMode = typeof row.admissionMode === 'string' && row.admissionMode !== '' ? row.admissionMode : 'manual'
    const joinKey = extractNetworkJoinKey(row, admissionMode)
    networks.push({
      id: (row.id as string).toLowerCase(),
      name: row.name as string,
      admissionMode,
      ...(joinKey !== undefined && joinKey !== '' ? { joinKey } : {}),
    })
  }
  return networks
}

function synthesizeGatewayInvite(
  host: { rawHost: string; hostname: string; port: number; tls: boolean },
  network: GatewayNetworkCandidate,
): string {
  if (network.ownerPermit === undefined && network.admissionMode !== 'manual' && network.joinKey !== undefined && network.joinKey !== '') {
    return formatInviteUri({
      host: `${host.rawHost}:${host.port}`,
      networkId: network.id,
      tls: host.tls,
      joinKey: network.joinKey,
    })
  }
  return buildKeylessInviteUri({
    rawHost: host.rawHost,
    hostname: host.hostname,
    port: host.port,
    tls: host.tls,
    networkId: network.id,
  })
}

function pruneExpiredSelections(selectionCache: Map<string, GatewaySelectionEntry>, nowMs: number): void {
  for (const [token, entry] of selectionCache) {
    if (entry.expiresAt <= nowMs) selectionCache.delete(token)
  }
}

async function completeSynthesizedJoin(
  res: ServerResponse,
  engine: PeerEngine,
  host: { rawHost: string; hostname: string; port: number; tls: boolean },
  matched: GatewayNetworkCandidate,
  telemetry: TelemetryClient | undefined,
): Promise<void> {
  const synthesizedUri = synthesizeGatewayInvite(host, matched)
  const outcome = matched.ownerPermit === undefined
    ? await engine.joinNetwork(synthesizedUri)
    : await engine.joinNetwork(synthesizedUri, matched.ownerPermit)
  if (outcome.ok) {
    telemetry?.notifyStateChanged()
    responseJson(res, 200, {
      ok: true,
      networkId: matched.id,
      manualApproval: matched.admissionMode === 'manual',
    })
    return
  }
  responseJson(res, 400, { ok: false, error: { code: outcome.code } })
}

async function handleAdvancedJoin(
  res: ServerResponse,
  engine: PeerEngine,
  body: Record<string, unknown>,
  officialOrigin: string,
  telemetry: TelemetryClient | undefined,
): Promise<void> {
  if (typeof body.gatewayAddress !== 'string') {
    responseJson(res, 400, { ok: false, error: { code: 'bad-adv-gateway' } })
    return
  }
  if (typeof body.networkId !== 'string') {
    responseJson(res, 400, { ok: false, error: { code: 'bad-adv-network-id' } })
    return
  }
  if (body.joinKey !== undefined && typeof body.joinKey !== 'string') {
    responseJson(res, 400, { ok: false, error: { code: 'bad-adv-join-key' } })
    return
  }
  if (isOfficialGatewayHost(body.gatewayAddress, officialOrigin)) {
    responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } })
    return
  }
  const assembled = assembleInviteUri({
    gatewayAddress: body.gatewayAddress,
    networkId: body.networkId,
    ...(body.joinKey !== undefined ? { joinKey: body.joinKey } : {}),
  })
  if (!assembled.ok) {
    responseJson(res, 400, { ok: false, error: { code: assembled.code } })
    return
  }
  if (isOfficialGatewayHost(assembled.inviteUri, officialOrigin)) {
    responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } })
    return
  }
  const outcome = await engine.joinNetwork(assembled.inviteUri)
  if (outcome.ok) {
    telemetry?.notifyStateChanged()
    responseJson(res, 200, { ok: true })
    return
  }
  responseJson(res, 400, { ok: false, error: { code: outcome.code } })
}

async function handleSelectionTokenJoin(
  res: ServerResponse,
  engine: PeerEngine,
  selectionCache: Map<string, GatewaySelectionEntry>,
  selectionToken: string,
  requestedNetworkId: string,
  nowMs: number,
  officialOrigin: string,
  telemetry: TelemetryClient | undefined,
): Promise<void> {
  if (!/^[0-9a-f]{16}$/.test(requestedNetworkId)) {
    responseJson(res, 400, { ok: false, error: { code: 'invalid-invite' } })
    return
  }
  const selectedEntry = selectionCache.get(selectionToken)
  if (selectedEntry === undefined || selectedEntry.expiresAt <= nowMs) {
    selectionCache.delete(selectionToken)
    responseJson(res, 400, { ok: false, error: { code: 'selection-expired' } })
    return
  }
  if (isOfficialGatewayHost(selectedEntry.hostname, officialOrigin)) {
    selectionCache.delete(selectionToken)
    responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } })
    return
  }
  const matched = selectedEntry.networks.find((n) => n.id === requestedNetworkId)
  if (!matched) {
    responseJson(res, 404, { ok: false, error: { code: 'no-network' } })
    return
  }
  selectionCache.delete(selectionToken)
  await completeSynthesizedJoin(res, engine, selectedEntry, matched, telemetry)
}

function buildProbeCandidates(parsed: ParsedGatewayHost): ReachableGateway[] {
  if (parsed.schemeMode === 'https') {
    return [{ tls: true, origin: `https://${parsed.rawHost}:${parsed.port}` }]
  }
  if (parsed.schemeMode === 'http') {
    return [{ tls: false, origin: `http://${parsed.rawHost}:${parsed.port}` }]
  }
  if (isLoopbackOrPrivateHostname(parsed.hostname)) {
    return [
      { tls: true, origin: `https://${parsed.rawHost}:${parsed.port}` },
      { tls: false, origin: `http://${parsed.rawHost}:${parsed.port}` },
    ]
  }
  return [{ tls: true, origin: `https://${parsed.rawHost}:${parsed.port}` }]
}

async function tryPingOrigin(fetchImpl: FetchLike, origin: string): Promise<Response | null> {
  try {
    return await fetchImpl(`${origin}/peer/v1/ping`, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
    })
  } catch {
    return null
  }
}

async function probeGatewayOrigin(
  fetchImpl: FetchLike,
  parsed: ParsedGatewayHost,
): Promise<ReachableGateway | null> {
  for (const candidate of buildProbeCandidates(parsed)) {
    const probeRes = await tryPingOrigin(fetchImpl, candidate.origin)
    if (probeRes === null) continue
    if (probeRes.status === 426 && !candidate.tls) {
      const upgradedOrigin = `https://${parsed.rawHost}:${parsed.port}`
      const upgradedRes = await tryPingOrigin(fetchImpl, upgradedOrigin)
      if (upgradedRes !== null && await isValidGatewayPing(upgradedRes)) {
        return { tls: true, origin: upgradedOrigin }
      }
      continue
    }
    if (await isValidGatewayPing(probeRes)) {
      return candidate
    }
  }
  return null
}

async function loginToGateway(
  fetchImpl: FetchLike,
  origin: string,
  email: string,
  password: string,
  engine: PeerEngine,
): Promise<GatewayLoginOutcome> {
  let loginRes: Response
  try {
    const devicePublicKeyHex = engine.pairingIdentity().publicKeyHex
    loginRes = await fetchImpl(`${origin}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, devicePublicKeyHex }),
      redirect: 'manual',
      signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
    })
  } catch {
    return { ok: false, status: 502, code: 'gateway-unreachable' }
  }
  if (loginRes.status === 401 || loginRes.status === 403) {
    return { ok: false, status: 401, code: 'auth-failed' }
  }
  if (loginRes.status === 429) {
    return { ok: false, status: 429, code: 'rate-limited' }
  }
  if (!loginRes.ok) {
    return { ok: false, status: 502, code: 'gateway-unreachable' }
  }
  const sessionCookie = extractGatewaySessionCookie(loginRes.headers)
  if (sessionCookie === undefined) {
    return { ok: false, status: 502, code: 'gateway-unreachable' }
  }
  return { ok: true, sessionCookie, loginRes }
}

function attachOwnerPermits(
  networks: GatewayNetworkCandidate[],
  ownerPermits: Record<string, unknown> | undefined,
): boolean {
  if (ownerPermits === undefined) return true
  return networks.every((network) => {
    const permit = ownerPermits[network.id]
    if (typeof permit !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(permit)) return false
    network.ownerPermit = permit
    return true
  })
}

async function fetchGatewayNetworksAndLogout(
  fetchImpl: FetchLike,
  origin: string,
  sessionCookie: string,
  loginRes: Response,
): Promise<GatewayNetworksOutcome> {
  try {
    const login = await loginRes.json().catch(() => null) as { data?: { ownerPermits?: Record<string, unknown> } } | null
    const listRes = await fetchImpl(`${origin}/api/v1/networks`, {
      method: 'GET',
      headers: { cookie: sessionCookie },
      redirect: 'manual',
      signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
    })
    if (listRes.status === 401 || listRes.status === 403) {
      return { ok: false, status: 401, code: 'auth-failed' }
    }
    if (!listRes.ok) {
      return { ok: false, status: 502, code: 'gateway-unreachable' }
    }
    const rawJson = JSON.parse(await listRes.text()) as unknown
    const networks = parseGatewayNetworkList(rawJson)
    if (networks === null || !attachOwnerPermits(networks, login?.data?.ownerPermits)) {
      return { ok: false, status: 502, code: 'gateway-unreachable' }
    }
    return { ok: true, networks }
  } catch {
    return { ok: false, status: 502, code: 'gateway-unreachable' }
  } finally {
    await fetchImpl(`${origin}/api/v1/auth/logout`, {
      method: 'POST',
      headers: { cookie: sessionCookie },
      redirect: 'manual',
      signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
    }).catch(() => {})
  }
}

function selectOrCacheNetwork(
  res: ServerResponse,
  selectionCache: Map<string, GatewaySelectionEntry>,
  parsed: ParsedGatewayHost,
  reachable: ReachableGateway,
  networks: GatewayNetworkCandidate[],
  explicitNetId: string,
  loginStartedAt: number,
): GatewayNetworkCandidate | null {
  if (explicitNetId !== '') {
    if (!/^[0-9a-f]{16}$/.test(explicitNetId)) {
      responseJson(res, 400, { ok: false, error: { code: 'invalid-invite' } })
      return null
    }
    const found = networks.find((n) => n.id === explicitNetId)
    if (!found) {
      responseJson(res, 404, { ok: false, error: { code: 'no-network' } })
      return null
    }
    return found
  }
  if (networks.length === 0) {
    responseJson(res, 404, { ok: false, error: { code: 'no-network' } })
    return null
  }
  if (networks.length === 1) {
    return networks[0]
  }
  if (selectionCache.size >= MAX_GATEWAY_SELECTIONS) {
    const oldestKey = selectionCache.keys().next().value
    if (oldestKey !== undefined) selectionCache.delete(oldestKey)
  }
  const nextToken = randomBytes(24).toString('hex')
  selectionCache.set(nextToken, {
    expiresAt: loginStartedAt + GATEWAY_SELECTION_TTL_MS,
    rawHost: parsed.rawHost,
    hostname: parsed.hostname,
    port: parsed.port,
    tls: reachable.tls,
    networks,
  })
  responseJson(res, 409, {
    ok: false,
    error: { code: 'select-network' },
    selectionToken: nextToken,
    networks: networks.map(({ id, name, admissionMode }) => ({ id, name, admissionMode })),
  })
  return null
}

export async function handlePeerJoinRoute(
  res: ServerResponse,
  engine: PeerEngine,
  body: Record<string, unknown>,
  ctx: PeerJoinContext,
): Promise<void> {
  const officialOrigin = ctx.officialPairingOrigin ?? OFFICIAL_PAIRING_ORIGIN
  if (body.mode === 'advanced') {
    await handleAdvancedJoin(res, engine, body, officialOrigin, ctx.telemetry)
    return
  }

  const nowMs = Date.now()
  pruneExpiredSelections(ctx.selectionCache, nowMs)
  const selectionToken = stringOrEmpty(body.selectionToken).trim()
  const requestedNetworkId = stringOrEmpty(body.networkId).trim().toLowerCase()
  if (selectionToken !== '') {
    await handleSelectionTokenJoin(
      res,
      engine,
      ctx.selectionCache,
      selectionToken,
      requestedNetworkId,
      nowMs,
      officialOrigin,
      ctx.telemetry,
    )
    return
  }

  const rawInput = (stringOrEmpty(body.inviteUri) || stringOrEmpty(body.gatewayUrl)).trim()
  if (rawInput === '') {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'inviteUri or gatewayUrl (non-empty string) is required' } })
    return
  }
  if (isOfficialGatewayHost(rawInput, officialOrigin)) {
    responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } })
    return
  }
  if (/^zr-net/i.test(rawInput)) {
    const outcome = await engine.joinNetwork(rawInput)
    if (outcome.ok) {
      ctx.telemetry?.notifyStateChanged()
      responseJson(res, 200, { ok: true })
    } else {
      responseJson(res, 400, { ok: false, error: { code: outcome.code } })
    }
    return
  }

  const parsed = parseGatewayJoinInput(rawInput)
  if (parsed === null || parsed.kind === 'invite') {
    responseJson(res, 400, { ok: false, error: { code: 'invalid-invite' } })
    return
  }
  if (isOfficialGatewayHost(parsed.hostname, officialOrigin)) {
    responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } })
    return
  }

  // Path A: authenticate transiently with the gateway owner account,
  // fetch only that account's networks, and logout immediately in
  // `finally`. Bare public hostnames strictly require HTTPS so
  // credentials are never sent in plaintext HTTP.
  const email = stringOrEmpty(body.email).trim()
  const password = typeof body.password === 'string' ? body.password : ''
  if (email === '' || password === '') {
    responseJson(res, 400, { ok: false, error: { code: 'credentials-required' } })
    return
  }

  const reachable = await probeGatewayOrigin(ctx.fetchImpl, parsed)
  if (reachable === null) {
    responseJson(res, 502, { ok: false, error: { code: 'gateway-unreachable' } })
    return
  }

  const loginStartedAt = Date.now()
  const login = await loginToGateway(
    ctx.fetchImpl,
    reachable.origin,
    email,
    password,
    engine,
  )
  if (!login.ok) {
    responseJson(res, login.status, { ok: false, error: { code: login.code } })
    return
  }

  const listed = await fetchGatewayNetworksAndLogout(ctx.fetchImpl, reachable.origin, login.sessionCookie, login.loginRes)
  if (!listed.ok) {
    responseJson(res, listed.status, { ok: false, error: { code: listed.code } })
    return
  }

  const explicitNetId = requestedNetworkId !== '' ? requestedNetworkId : (parsed.networkId ?? '')
  const matched = selectOrCacheNetwork(
    res,
    ctx.selectionCache,
    parsed,
    reachable,
    listed.networks,
    explicitNetId,
    loginStartedAt,
  )
  if (matched === null) return

  await completeSynthesizedJoin(
    res,
    engine,
    { rawHost: parsed.rawHost, hostname: parsed.hostname, port: parsed.port, tls: reachable.tls },
    matched,
    ctx.telemetry,
  )
}
