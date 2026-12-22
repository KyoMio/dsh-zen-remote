/**
 * Shared HTTP plumbing for the host-side route modules: the one JSON response
 * envelope and the one same-origin gate every state-changing browser route
 * applies. Both lived in the main entry until the admin routes (T14) needed
 * the exact same pair; importing the entry from a route module would be an
 * import cycle, so the definitions live here and the entry re-exports the
 * same-origin gate its public surface has carried since S7.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ViaGatewayRefusalRule } from './plugin-adapter-core.js'

/** Maximum JSON body read to recover a Typert correlation id from a guarded RPC. */
const MAX_GUARD_RPC_BODY_BYTES = 64 * 1024

type GuardedRpcOutcome =
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'error'; readonly message: string }

/** Host-side desktop operations a web browser must reach only on this machine. */
const GUARDED_RPCS: Readonly<Record<string, GuardedRpcOutcome>> = {
  '/api/desktopFiles/canOpen': { kind: 'value', value: false },
  '/api/desktopFiles/applications': { kind: 'value', value: [] },
  '/api/desktopFiles/open': {
    kind: 'error',
    message: 'Host desktop file actions are unavailable over remote access',
  },
  '/api/directoryPicker/pick': {
    kind: 'error',
    message: 'Native host directory picker is unavailable over remote access',
  },
  '/api/settings/openSettingsDocument': {
    kind: 'error',
    message: 'Opening host configuration files is unavailable over remote access',
  },
}

function refuseViaGateway(res: ServerResponse, status = 403): void {
  responseJson(res, status, { ok: false, error: { code: 'via-gateway' } })
}

function readBoundedUtf8(req: IncomingMessage, maxBytes: number): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let overflow = false
    let settled = false
    const finish = (value: string | null): void => {
      if (settled) return
      settled = true
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onAbort)
      req.off('aborted', onAbort)
      resolve(value)
    }
    const onData = (chunk: Buffer | string): void => {
      if (overflow) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.byteLength
      if (size > maxBytes) {
        overflow = true
        chunks.length = 0
        return
      }
      chunks.push(buffer)
    }
    const onEnd = (): void => {
      finish(overflow ? null : Buffer.concat(chunks, size).toString('utf8'))
    }
    const onAbort = (): void => {
      finish(null)
    }
    if (req.readableEnded) {
      finish('')
      return
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onAbort)
    req.on('aborted', onAbort)
  })
}

async function guardedRpcResponse(req: IncomingMessage, res: ServerResponse, outcome: GuardedRpcOutcome): Promise<void> {
  if (req.method !== 'POST') {
    refuseViaGateway(res)
    return
  }
  const text = await readBoundedUtf8(req, MAX_GUARD_RPC_BODY_BYTES)
  if (text === null) {
    refuseViaGateway(res)
    return
  }
  let rpcId: string | undefined
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const candidate = (parsed as { rpcId?: unknown }).rpcId
      if (typeof candidate === 'string' && candidate.length > 0) rpcId = candidate
    }
  } catch {
    rpcId = undefined
  }
  if (rpcId === undefined) {
    refuseViaGateway(res)
    return
  }
  const result = outcome.kind === 'value'
    ? { ok: true, value: outcome.value }
    : {
        ok: false,
        error: {
          code: 'via-gateway',
          message: outcome.message,
          details: {},
        },
      }
  responseJson(res, 200, { type: 'server-response', rpcId, result })
}

/** The one JSON response envelope every host route speaks: no-store (admin
 * surfaces and pairing codes must never sit in a shared cache), nosniff, and
 * a default-src 'none' CSP since no route serves executable content. */
export function responseJson(res: ServerResponse, status: number, body: unknown): void {
  const bytes = Buffer.from(JSON.stringify(body))
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', String(bytes.length))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
  res.writeHead(status)
  res.end(bytes)
}

export interface RemoteConnectionGuardOptions {
  extraRefusals?: readonly ViaGatewayRefusalRule[]
}

function matchesViaGatewayRefusal(rule: ViaGatewayRefusalRule, path: string, method: string | undefined): boolean {
  const pathMatches = rule.match === 'prefix'
    ? (path === rule.path || path.startsWith(`${rule.path}/`))
    : path === rule.path
  if (!pathMatches) return false
  if (rule.methods !== undefined && rule.methods.length > 0) {
    return method !== undefined && rule.methods.includes(method)
  }
  return true
}

/**
 * Create the via-gateway HTTP guard middleware. DSH sees the gateway's
 * authenticated browser as an owner; keep its native login invitations,
 * approvals, and host-local desktop operations local, plus any caller-supplied
 * plugin refusal rules. Both PWA transports set `x-zen-remote-via`.
 */
export function createRemoteConnectionGuard(
  options?: RemoteConnectionGuardOptions,
): (req: IncomingMessage, res: ServerResponse, next: () => Promise<void>) => Promise<void> {
  const extraRefusals: readonly ViaGatewayRefusalRule[] = options?.extraRefusals ? [...options.extraRefusals] : []
  return async function guard(req: IncomingMessage, res: ServerResponse, next: () => Promise<void>): Promise<void> {
    if (req.headers['x-zen-remote-via'] === undefined) return next()
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://dsh.internal')
    } catch {
      responseJson(res, 400, { ok: false, error: { code: 'invalid-url' } })
      return
    }
    const path = url.pathname
    // DSH refreshes this credential-free status on every browser reconnect,
    // even when Settings is closed. All other methods stay local by default.
    if (path === '/api/remoteConnection/status') return next()
    if (
      path === '/api/remoteConnection' || path.startsWith('/api/remoteConnection/') ||
      path.startsWith('/pairing/') ||
      (path === '/' && req.method === 'POST' && url.searchParams.get('login') === 'qr')
    ) {
      responseJson(res, 403, { ok: false, error: { code: 'via-gateway' } })
      return
    }
    // Desktop-side file opening, directory picking, application launching and
    // host configuration opening all act on the machine running DSH. A browser
    // reaching DSH through the gateway must never trigger any of them.
    if (path === '/api/present.open' || path === '/api/changes.open') {
      if (req.method === 'GET') {
        responseJson(res, 200, [])
        return
      }
      refuseViaGateway(res)
      return
    }
    if (path === '/open-in-app/apps') {
      if (req.method === 'GET') {
        responseJson(res, 200, { apps: [] })
        return
      }
      refuseViaGateway(res)
      return
    }
    if (path === '/open-in-app/open') {
      refuseViaGateway(res)
      return
    }
    if (path === '/open-in-app/icon' || path.startsWith('/open-in-app/icon/')) {
      refuseViaGateway(res, 404)
      return
    }
    for (const rule of extraRefusals) {
      if (matchesViaGatewayRefusal(rule, path, req.method)) {
        refuseViaGateway(res, rule.status ?? 403)
        return
      }
    }
    const guardedRpc = Object.prototype.hasOwnProperty.call(GUARDED_RPCS, path)
      ? GUARDED_RPCS[path]
      : undefined
    if (guardedRpc !== undefined) {
      await guardedRpcResponse(req, res, guardedRpc)
      return
    }
    return next()
  }
}

const defaultRemoteConnectionGuard = createRemoteConnectionGuard()

/**
 * DSH sees the gateway's authenticated browser as an owner. Keep its native
 * login invitations and approvals local, including the anonymous redemption
 * routes which run before the /api dispatcher. Both PWA transports set via.
 */
export async function guardRemoteConnection(req: IncomingMessage, res: ServerResponse, next: () => Promise<void>): Promise<void> {
  return defaultRemoteConnectionGuard(req, res, next)
}

/**
 * Accept a state-changing request only from this DSH Web application's origin.
 *
 * The gateway half rewrites `Origin`/`Host` to the upstream origin
 * before forwarding (lan-gate-server.cjs `cleanHeaders`), so a phone request
 * that already cleared the pairing wall presents here as same-origin; a
 * request with neither header falls back to the Fetch metadata.
 *
 * When BOTH `Origin` and `Sec-Fetch-Site` are absent the request is ACCEPTED
 * (T16-fix): the DSH desktop app's main process forwards window requests to
 * the local backend after verifying `Origin: dsh-app://app` itself, and
 * strips `host`, `origin`, `cookie` and `sec-fetch-site` on the way (its
 * `forwardWebRequest`), so such requests arrive with neither header. A
 * curl-style local tool sends neither either. Neither shape is a
 * browser-direct cross-site POST. What stands in front of an accepted
 * headerless request depends on the route module: the admin routes (T14) and
 * the client routes (T16) run `connection.admit` FIRST, so such a request has
 * still cleared DSH's login wall before this check runs; since T17 the
 * upload and share-export routes run the same `connection.admit` first, so
 * every state-changing route this gate fronts is admission-covered and this
 * acceptance never stands alone. Everything
 * identifiable as cross-site (`Sec-Fetch-Site: cross-site`, or an `Origin`
 * that disagrees with `Host`) is still refused.
 * @param req - the inbound request.
 * @returns true when the request may mutate the workspace.
 */
export function sameOriginPost(req: IncomingMessage): boolean {
  const fetchSite = req.headers['sec-fetch-site']
  if (fetchSite === 'cross-site') return false
  const origin = req.headers.origin
  if (origin === undefined) {
    if (fetchSite === undefined) return true
    return fetchSite === 'same-origin' || fetchSite === 'same-site' || fetchSite === 'none'
  }
  const host = req.headers.host
  if (host === undefined) return false
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === host
  } catch {
    return false
  }
}


/**
 * One plugin-bridge refusal (PB-3): the standard JSON envelope plus the
 * `x-zen-remote-error` marker header — the sub-client's passthrough layer
 * classifies a refusal off the header alone, because the success path
 * streams opaque plugin bytes and must never have to parse a body.
 */
export function pluginBridgeError(res: ServerResponse, status: number, code: string): void {
  res.setHeader('x-zen-remote-error', code)
  responseJson(res, status, { ok: false, error: { code } })
}
