import type { IncomingMessage, ServerResponse } from 'node:http'
import { classifyClaimResponse, CLAIM_PATH, normalizeServerUrl } from '../client-pairing.js'
import type { ClaimOutcome } from '../client-pairing.js'
import { responseJson } from '../http.js'
import type { RelayPool } from '../relay-pool.js'
import type { TelemetryClient } from '../telemetry/client.js'
import type { TelemetryErrorCode } from '../telemetry/schema.js'
import { CLIENT_CLAIM_ROUTE, CLIENT_UNPAIR_ROUTE } from './constants.js'
import {
  CLAIM_TIMEOUT_MS,
  effectiveMaxServers,
  readJsonBody,
  requireSameOriginPost,
  respondNotFound,
  stringOrEmpty,
  type FetchLike,
} from './http-helpers.js'

export interface PairingRoutesContext {
  readonly fetchImpl: FetchLike
  readonly pool?: RelayPool
  readonly getMaxServers?: () => number
  readonly telemetry?: TelemetryClient | undefined
}

function mapClaimOutcomeToTelemetry(code: string): TelemetryErrorCode {
  if (code === 'role-mismatch') return 'claim_role_mismatch'
  if (code === 'bad-code' || code === 'locked') return 'claim_rejected'
  return 'unknown'
}

function respondClaim(res: ServerResponse, outcome: ClaimOutcome, serverUrl: string): void {
  if (outcome.ok) {
    responseJson(res, 200, { ...outcome, serverUrl })
    return
  }
  responseJson(res, 200, outcome)
}

async function handleClaimRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  ctx: PairingRoutesContext,
): Promise<void> {
  requireSameOriginPost(req, res, method)
  const body = await readJsonBody(req)
  const normalized = normalizeServerUrl(stringOrEmpty(body.serverUrl))
  if (!normalized.ok) {
    responseJson(res, 400, { ok: false, code: normalized.reason })
    return
  }
  const pool = ctx.pool
  if (pool !== undefined) {
    const known = pool.entries().some((entry) => entry.serverUrl === normalized.url)
    if (!known && pool.entries().length >= effectiveMaxServers(pool, ctx.getMaxServers)) {
      responseJson(res, 409, { ok: false, code: 'limit-reached' })
      return
    }
  }
  const payload = JSON.stringify({
    code: stringOrEmpty(body.code),
    name: stringOrEmpty(body.name),
  })
  let status: number
  let gatewayBody: unknown
  try {
    // No hand-set body-length (or host/connection/transfer-encoding)
    // header here: DSH swaps the global fetch's dispatcher for its
    // bundled undici 8.x, which refuses any fetch that carries one
    // (UND_ERR_INVALID_ARG -> the whole pairing round-trip answers
    // "unreachable"), while the dispatcher computes the length itself
    // from the string body.
    const response = await ctx.fetchImpl(new URL(CLAIM_PATH, normalized.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: payload,
      // A wrong server must not walk the pairing round-trip through a
      // redirect chain (T16-fix): any 3xx lands in the classifier's
      // `unexpected` bucket instead of being followed.
      redirect: 'manual',
      signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
    })
    status = response.status
    const text = await response.text()
    try {
      gatewayBody = JSON.parse(text)
    } catch {
      gatewayBody = undefined
    }
  } catch {
    ctx.telemetry?.recordError({ subsystem: 'client_claim', errorCode: 'network_error' })
    responseJson(res, 502, { ok: false, code: 'unreachable' })
    return
  }
  const outcome = classifyClaimResponse(status, gatewayBody)
  if (pool === undefined || !outcome.ok) {
    if (!outcome.ok) {
      ctx.telemetry?.recordError({
        subsystem: 'client_claim',
        errorCode: mapClaimOutcomeToTelemetry(outcome.code),
        httpStatus: status,
      })
    }
    respondClaim(res, outcome, normalized.url)
    return
  }
  // Pool mode, redemption succeeded: land the pairing in the state
  // file through the pool (which also starts/refreshes the live
  // client) and answer without the token. The pair() can only refuse
  // past the pre-check on a concurrent writer — the same envelopes.
  const paired = await pool.pair({
    serverUrl: normalized.url,
    token: outcome.token,
    deviceId: outcome.deviceId,
    deviceName: outcome.deviceName,
  })
  if (!paired.ok) {
    responseJson(res, paired.code === 'limit-reached' ? 409 : 400, { ok: false, code: paired.code })
    return
  }
  ctx.telemetry?.notifyStateChanged()
  responseJson(res, 200, {
    ok: true,
    entryId: paired.entry.entryId,
    deviceId: outcome.deviceId,
    deviceName: outcome.deviceName,
    serverUrl: normalized.url,
  })
}

async function handleUnpairRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  ctx: PairingRoutesContext,
): Promise<void> {
  const pool = ctx.pool
  if (pool === undefined) {
    respondNotFound(res)
    return
  }
  requireSameOriginPost(req, res, method)
  const body = await readJsonBody(req)
  if (body.all === true) {
    const removed = pool.unpairAll()
    if (removed > 0) ctx.telemetry?.notifyStateChanged()
    responseJson(res, 200, { ok: true, removed })
    return
  }
  if (typeof body.entryId === 'string' && body.entryId !== '') {
    const removed = pool.unpair(body.entryId)
    if (removed) ctx.telemetry?.notifyStateChanged()
    responseJson(res, 200, { ok: true, removed: removed ? 1 : 0 })
    return
  }
  responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'entryId (non-empty string) or all (true) is required' } })
}

export async function handlePairingRoute(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  method: string,
  ctx: PairingRoutesContext,
): Promise<boolean> {
  if (route === CLIENT_CLAIM_ROUTE) {
    await handleClaimRoute(req, res, method, ctx)
    return true
  }
  if (route === CLIENT_UNPAIR_ROUTE) {
    await handleUnpairRoute(req, res, method, ctx)
    return true
  }
  return false
}
