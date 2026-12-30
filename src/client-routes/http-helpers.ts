import type { IncomingMessage, ServerResponse } from 'node:http'
import { responseJson, sameOriginPost } from '../http.js'
import { readJsonObjectBody } from '../http-json-body.js'
import { MAX_PAIRED_SERVERS } from '../relay-pool.js'
import type { RelayPool } from '../relay-pool.js'
import type { TelemetryErrorCode } from '../telemetry/schema.js'

export const CLAIM_TIMEOUT_MS = 10_000

export const PROBE_TIMEOUT_MS = 5_000

const MAX_BODY_BYTES = 16 * 1024

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>

export class ClientRouteError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ClientRouteError'
    this.status = status
    this.code = code
  }
}

/**
 * Read the whole body under the cap and demand one JSON object. Same contract
 * as the admin routes' reader: an empty body counts as `{}`, a declared
 * oversized body length is refused before a byte is read, and the streaming
 * cap stays as the chunked-body guard.
 */
export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const result = await readJsonObjectBody(req, {
    maxBytes: MAX_BODY_BYTES,
    emptyBodyMode: 'trimmed-whitespace',
    oversizeMode: 'abort',
  })
  if (result.kind === 'too-large') {
    throw new ClientRouteError(400, 'bad-request', `request body exceeds the ${MAX_BODY_BYTES}-byte limit`)
  }
  if (result.kind === 'invalid') {
    throw new ClientRouteError(
      400,
      'bad-request',
      result.reason === 'not-object' ? 'request body must be a JSON object' : 'request body must be valid JSON',
    )
  }
  return result.body
}

export function stringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function requireMethod(res: ServerResponse, method: string, allowed: 'GET' | 'POST'): void {
  if (method !== allowed) {
    res.setHeader('Allow', allowed)
    throw new ClientRouteError(405, 'method-not-allowed', `Use ${allowed}`)
  }
}

function requireSameOrigin(req: IncomingMessage): void {
  if (!sameOriginPost(req)) {
    throw new ClientRouteError(403, 'origin-rejected', 'The request must originate from this DSH Web application')
  }
}

export function requireSameOriginPost(req: IncomingMessage, res: ServerResponse, method: string): void {
  requireMethod(res, method, 'POST')
  requireSameOrigin(req)
}

export function respondNotFound(res: ServerResponse): void {
  responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } })
}

export function createLangResolver(lang: 'zh' | 'en' | (() => 'zh' | 'en') | undefined): () => 'zh' | 'en' {
  return () => {
    const value = typeof lang === 'function' ? lang() : lang
    return value === 'en' ? 'en' : 'zh'
  }
}

export function createMismatchMessage(resolveLang: () => 'zh' | 'en'): () => string {
  return () =>
    resolveLang() === 'en' ? 'This remote session belongs to another server' : '此远程会话属于其他主服务端'
}

/**
 * The EFFECTIVE pairing cap for a pool-mode mount: the pool's own
 * `maxServers()` is the one synthesis point that folds the peer mode's
 * network-reported `maxPeersFromGateway` into the configured value, and
 * `pool.pair()` enforces exactly that number — so the status body and the
 * claim pre-check must read the SAME source, not the raw config value (two
 * truths would let the pre-check admit what pair refuses, or the reverse).
 * The live config getter (then the historic constant) answers only when
 * there is no pool, or the pool predates the getter (test stubs).
 */
export function effectiveMaxServers(pool: RelayPool | undefined, getMaxServers: (() => number) | undefined): number {
  if (pool !== undefined && typeof pool.maxServers === 'function') return pool.maxServers()
  return getMaxServers?.() ?? MAX_PAIRED_SERVERS
}

export function mapPairingErrorToTelemetry(code: string): TelemetryErrorCode {
  const lower = code.toLowerCase()
  if (lower.includes('denied') || lower.includes('reject')) return 'oauth_denied'
  if (lower.includes('expir')) return 'oauth_expired'
  if (lower.includes('cancel')) return 'oauth_canceled'
  if (lower.includes('timeout')) return 'timeout'
  if (lower.includes('network') || lower.includes('unreach') || lower.includes('unavailable')) return 'network_error'
  return 'oauth_failed'
}
