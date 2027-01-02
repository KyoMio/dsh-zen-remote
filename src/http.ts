/**
 * Shared HTTP plumbing for the host-side route modules: the one JSON response
 * envelope and the one same-origin gate every state-changing browser route
 * applies. Both lived in the main entry until the admin routes (T14) needed
 * the exact same pair; importing the entry from a route module would be an
 * import cycle, so the definitions live here and the entry re-exports the
 * same-origin gate its public surface has carried since S7.
 */

import { PassThrough } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isPlainObject } from './plain-object.js'
import type { ViaGatewayRefusalRule } from './plugin-adapter-core.js'
import { isHeaderSafeBridgeReason } from './plugin-bridge.js'
import { buildExistingPathKeys, isExistingStoredPath } from './relay-workspace.js'
import {
  createRemoteDirectory,
  listRemoteDirectory,
  RemoteFsError,
  resolveAllowedRoots,
  validateRemoteDirectoryPath,
  type RemoteFsLimiter,
  type RemoteFsPolicy,
} from './remote-fs.js'

/** Maximum JSON body read to recover a Typert correlation id from a guarded RPC. */
const MAX_GUARD_RPC_BODY_BYTES = 64 * 1024
/** Maximum JSON body read for workspace/directory RPC interception and replay. */
const MAX_WORKSPACE_RPC_BODY_BYTES = 256 * 1024
const WORKSPACE_DISABLED_MESSAGE = 'Remote workspace management is disabled on this host'
const OUTSIDE_ROOTS_MESSAGE = 'Directory is outside allowed workspace roots'

const DIRECTORY_PICKER_BROWSE_RPCS = new Set([
  '/api/directoryPicker/list',
  '/api/directoryPicker/createDirectory',
])

const WORKSPACE_MANAGE_RPCS = new Set([
  '/api/workspace/create',
  '/api/workspace/rename',
  '/api/workspace/delete',
  '/api/workspace/updateEnvironment',
  '/api/workspace/checkResources',
])

const WORKSPACE_ROOT_ERROR_CODE: Readonly<Record<string, string>> = {
  '/api/workspace/create': 'workspace/invalid-path',
  '/api/workspace/updateEnvironment': 'workspace/environment-resources-invalid',
  '/api/workspace/checkResources': 'directory-picker/unreadable',
}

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

function readBoundedBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let overflow = false
    let settled = false
    const finish = (value: Buffer | null): void => {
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
      finish(overflow ? null : Buffer.concat(chunks, size))
    }
    const onAbort = (): void => {
      finish(null)
    }
    if (req.readableEnded) {
      finish(Buffer.alloc(0))
      return
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onAbort)
    req.on('aborted', onAbort)
  })
}

function readBoundedUtf8(req: IncomingMessage, maxBytes: number): Promise<string | null> {
  return readBoundedBuffer(req, maxBytes).then((buf) => (buf === null ? null : buf.toString('utf8')))
}

function replayRequestBody(req: IncomingMessage, raw: Buffer): void {
  const pass = new PassThrough()
  pass.end(raw)
  const dataEvents = new Set<string | symbol>(['data', 'end', 'readable', 'close', 'error'])
  const origOn = req.on.bind(req)
  const origOnce = req.once.bind(req)
  const origOff = req.off.bind(req)
  const origAddListener = req.addListener.bind(req)
  const origRemoveListener = req.removeListener.bind(req)
  const origDestroy = req.destroy.bind(req)
  origOn('error', () => {})
  const passInternal = pass as unknown as { _readableState?: unknown }
  Object.defineProperties(req, {
    _readableState: { get: () => passInternal._readableState, configurable: true },
    readable: { get: () => pass.readable, configurable: true },
    readableEnded: { get: () => pass.readableEnded, configurable: true },
    readableLength: { get: () => pass.readableLength, configurable: true },
    readableFlowing: { get: () => pass.readableFlowing, configurable: true },
    readableHighWaterMark: { get: () => pass.readableHighWaterMark, configurable: true },
    readableObjectMode: { get: () => pass.readableObjectMode, configurable: true },
    destroyed: { get: () => pass.destroyed, configurable: true },
    closed: { get: () => pass.closed, configurable: true },
    errored: { get: () => pass.errored, configurable: true },
    complete: { value: true, configurable: true },
    read: { value: (size?: number) => pass.read(size), configurable: true },
    pause: { value: () => { pass.pause(); return req }, configurable: true },
    resume: { value: () => { pass.resume(); return req }, configurable: true },
    pipe: {
      value: <T extends NodeJS.WritableStream>(dest: T, opts?: { end?: boolean }) => pass.pipe(dest, opts),
      configurable: true,
    },
    unpipe: { value: (dest?: NodeJS.WritableStream) => { pass.unpipe(dest); return req }, configurable: true },
    [Symbol.asyncIterator]: { value: () => pass[Symbol.asyncIterator](), configurable: true },
    on: {
      value: (event: string | symbol, listener: (...args: unknown[]) => void) => {
        if (dataEvents.has(event)) { pass.on(event, listener); return req }
        return origOn(event, listener)
      },
      configurable: true,
    },
    once: {
      value: (event: string | symbol, listener: (...args: unknown[]) => void) => {
        if (dataEvents.has(event)) { pass.once(event, listener); return req }
        return origOnce(event, listener)
      },
      configurable: true,
    },
    off: {
      value: (event: string | symbol, listener: (...args: unknown[]) => void) => {
        if (dataEvents.has(event)) { pass.off(event, listener); return req }
        return origOff(event, listener)
      },
      configurable: true,
    },
    addListener: {
      value: (event: string | symbol, listener: (...args: unknown[]) => void) => {
        if (dataEvents.has(event)) { pass.addListener(event, listener); return req }
        return origAddListener(event, listener)
      },
      configurable: true,
    },
    removeListener: {
      value: (event: string | symbol, listener: (...args: unknown[]) => void) => {
        if (dataEvents.has(event)) { pass.removeListener(event, listener); return req }
        return origRemoveListener(event, listener)
      },
      configurable: true,
    },
    destroy: {
      value: (err?: Error) => {
        pass.destroy(err)
        return origDestroy()
      },
      configurable: true,
    },
  })
}

function parseTypertEnvelope(text: string): { rpcId: string; args: Record<string, unknown> } | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isPlainObject(parsed)) return null
  const rpcId = parsed.rpcId
  if (typeof rpcId !== 'string' || rpcId.length === 0) return null
  if (!isPlainObject(parsed.payload) || !isPlainObject(parsed.payload.args)) return null
  return { rpcId, args: parsed.payload.args }
}

function replyTypertOk(res: ServerResponse, rpcId: string, value: unknown): void {
  if (res.writableEnded || res.destroyed || res.headersSent) return
  responseJson(res, 200, { type: 'server-response', rpcId, result: { ok: true, value } })
}

function replyTypertError(
  res: ServerResponse,
  rpcId: string,
  code: string,
  message: string,
  details: Readonly<Record<string, unknown>> = {},
): void {
  if (res.writableEnded || res.destroyed || res.headersSent) return
  responseJson(res, 200, { type: 'server-response', rpcId, result: { ok: false, error: { code, message, details } } })
}

function extractDirPathsForGuard(path: string, args: Record<string, unknown>): string[] | null {
  const request = isPlainObject(args.request) ? args.request : args
  if (path === '/api/workspace/create') {
    return typeof request.path === 'string' ? [request.path] : null
  }
  const resources = request.resources
  if (!Array.isArray(resources)) return null
  const out: string[] = []
  for (const entry of resources) {
    if (!isPlainObject(entry)) return null
    if (entry.kind !== 'dir') continue
    if (typeof entry.path !== 'string') return null
    out.push(entry.path)
  }
  return out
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

export interface WorkspaceManagePolicy {
  readonly allow: boolean
  readonly roots: readonly string[]
  readonly homeDir?: string
  readonly platform?: NodeJS.Platform
}

export interface RemoteConnectionGuardOptions {
  extraRefusals?: readonly ViaGatewayRefusalRule[]
  getExtraRefusals?: () => readonly ViaGatewayRefusalRule[]
  admit?: (req: IncomingMessage) => { readonly ok: boolean }
  getWorkspaceManagePolicy?: () => WorkspaceManagePolicy
  getExistingWorkspacePaths?: (requestBody: Record<string, unknown>) => Promise<ReadonlySet<string> | null>
  fsLimiter?: RemoteFsLimiter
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
 * `/api/pluginManager/*` is intentionally left reachable over `via-gateway`
 * so direct phone PWA users can inspect and manage host plugins in DSH Settings.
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
    const guardedRpc = Object.prototype.hasOwnProperty.call(GUARDED_RPCS, path)
      ? GUARDED_RPCS[path]
      : undefined
    if (guardedRpc !== undefined) {
      await guardedRpcResponse(req, res, guardedRpc)
      return
    }
    if (options?.getWorkspaceManagePolicy !== undefined && DIRECTORY_PICKER_BROWSE_RPCS.has(path)) {
      if (!options.admit || !options.admit(req).ok) return next()
      if (req.method !== 'POST' || !sameOriginPost(req)) {
        refuseViaGateway(res)
        return
      }
      const raw = await readBoundedBuffer(req, MAX_WORKSPACE_RPC_BODY_BYTES)
      if (raw === null) {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
        return
      }
      const envelope = parseTypertEnvelope(raw.toString('utf8'))
      if (envelope === null) {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
        return
      }
      const policy = options.getWorkspaceManagePolicy()
      if (!policy.allow) {
        replyTypertError(res, envelope.rpcId, 'via-gateway', WORKSPACE_DISABLED_MESSAGE)
        return
      }
      const fsPolicy: RemoteFsPolicy = {
        allowedRoots: policy.roots,
        homeDir: policy.homeDir,
        platform: policy.platform,
      }
      const hangUp = new AbortController()
      const onClientGone = (): void => {
        if (!res.writableEnded) hangUp.abort()
      }
      res.on('close', onClientGone)
      try {
        if (path === '/api/directoryPicker/list') {
          if (envelope.args.path !== undefined && typeof envelope.args.path !== 'string') {
            replyTypertError(res, envelope.rpcId, 'gateway/bad-request', 'Directory path must be a string')
            return
          }
          const listing = await listRemoteDirectory(envelope.args.path, fsPolicy, {
            includeHidden: true,
            signal: hangUp.signal,
            limiter: options.fsLimiter,
          })
          replyTypertOk(res, envelope.rpcId, listing)
        } else {
          if (typeof envelope.args.path !== 'string' || typeof envelope.args.name !== 'string') {
            replyTypertError(res, envelope.rpcId, 'gateway/bad-request', 'Directory path and name must be strings')
            return
          }
          const created = await createRemoteDirectory(envelope.args.path, envelope.args.name, fsPolicy, {
            signal: hangUp.signal,
            limiter: options.fsLimiter,
          })
          replyTypertOk(res, envelope.rpcId, created)
        }
      } catch (error) {
        if (error instanceof RemoteFsError) {
          const code = error.code === 'too-many-invokes' ? 'directory-picker/unavailable' : error.code
          replyTypertError(res, envelope.rpcId, code, error.message, error.details)
        } else {
          replyTypertError(res, envelope.rpcId, 'directory-picker/unreadable', 'Directory operation failed')
        }
      } finally {
        res.off('close', onClientGone)
      }
      return
    }
    if (options?.getWorkspaceManagePolicy !== undefined && WORKSPACE_MANAGE_RPCS.has(path)) {
      const policy = options.getWorkspaceManagePolicy()
      if (!policy.allow) {
        if (!options.admit || !options.admit(req).ok) return next()
        await guardedRpcResponse(req, res, { kind: 'error', message: WORKSPACE_DISABLED_MESSAGE })
        return
      }
      const rootErrCode = WORKSPACE_ROOT_ERROR_CODE[path]
      if (policy.roots.length === 0 || rootErrCode === undefined) return next()
      if (!options.admit || !options.admit(req).ok) return next()
      if (req.method !== 'POST' || !sameOriginPost(req)) {
        refuseViaGateway(res)
        return
      }
      const raw = await readBoundedBuffer(req, MAX_WORKSPACE_RPC_BODY_BYTES)
      if (raw === null) {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
        return
      }
      const envelope = parseTypertEnvelope(raw.toString('utf8'))
      if (envelope === null) {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
        return
      }
      const candidatePaths = extractDirPathsForGuard(path, envelope.args)
      if (candidatePaths === null) {
        replyTypertError(res, envelope.rpcId, rootErrCode, OUTSIDE_ROOTS_MESSAGE)
        return
      }
      const platform = policy.platform ?? process.platform
      const hangUp = new AbortController()
      const onClientGone = (): void => {
        if (!res.writableEnded) hangUp.abort()
      }
      res.on('close', onClientGone)
      try {
        const existingPaths = path === '/api/workspace/updateEnvironment'
          ? await options.getExistingWorkspacePaths?.(envelope.args)
          : null
        const validateCandidates = async (): Promise<void> => {
          const existingKeys = existingPaths ? await buildExistingPathKeys(existingPaths, platform) : null
          const fsPolicy: RemoteFsPolicy = {
            allowedRoots: policy.roots,
            homeDir: policy.homeDir,
            platform,
          }
          let resolvedRoots: readonly string[] | undefined
          for (const candidate of candidatePaths) {
            if (existingKeys !== null && (await isExistingStoredPath(candidate, existingKeys, platform))) {
              continue
            }
            if (resolvedRoots === undefined) {
              resolvedRoots = await resolveAllowedRoots(policy.roots, { platform, signal: hangUp.signal })
            }
            await validateRemoteDirectoryPath(candidate, fsPolicy, { signal: hangUp.signal, resolvedRoots })
          }
        }
        await (options.fsLimiter !== undefined ? options.fsLimiter.run(validateCandidates) : validateCandidates())
      } catch (error) {
        const unavailable = error instanceof RemoteFsError
          && (error.code === 'directory-picker/unavailable' || error.code === 'too-many-invokes')
        const code = unavailable ? 'directory-picker/unavailable' : rootErrCode
        const message = unavailable ? error.message : OUTSIDE_ROOTS_MESSAGE
        replyTypertError(res, envelope.rpcId, code, message)
        return
      } finally {
        res.off('close', onClientGone)
      }
      replayRequestBody(req, raw)
      return next()
    }
    for (const rule of extraRefusals) {
      if (matchesViaGatewayRefusal(rule, path, req.method)) {
        refuseViaGateway(res, rule.status ?? 403)
        return
      }
    }
    const dynamicRefusals = options?.getExtraRefusals?.()
    if (dynamicRefusals !== undefined) {
      for (const rule of dynamicRefusals) {
        if (matchesViaGatewayRefusal(rule, path, req.method)) {
          refuseViaGateway(res, rule.status ?? 403)
          return
        }
      }
    }
    return next()
  }
}

export interface DesktopOpenInAppGuardOptions {
  admit?: (req: IncomingMessage) => boolean | { readonly ok: boolean } | Promise<boolean | { readonly ok: boolean }>
  isDisjointRemotePath: (candidatePath: string) => boolean
  lang?: () => 'zh' | 'en'
}

export function createDesktopOpenInAppGuard(
  options: DesktopOpenInAppGuardOptions,
): (req: IncomingMessage, res: ServerResponse, next: () => Promise<void>) => Promise<void> {
  return async function desktopOpenInAppGuard(
    req: IncomingMessage,
    res: ServerResponse,
    next: () => Promise<void>,
  ): Promise<void> {
    if (req.headers['x-zen-remote-via'] !== undefined) return next()
    if (req.method !== 'POST') return next()
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://dsh.internal')
    } catch {
      return next()
    }
    if (url.pathname !== '/open-in-app/open') return next()
    if (options.admit !== undefined) {
      let admitted = false
      try {
        const result = await options.admit(req)
        admitted = result === true || (isPlainObject(result) && result.ok === true)
      } catch {
        admitted = false
      }
      if (!admitted) return next()
    }
    const raw = await readBoundedBuffer(req, MAX_GUARD_RPC_BODY_BYTES)
    if (raw === null) {
      if (!res.writableEnded && !res.destroyed && !res.headersSent) {
        responseJson(res, 413, { ok: false, error: { code: 'payload-too-large' } })
      }
      return
    }
    let candidatePath: string | undefined
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'))
      if (isPlainObject(parsed) && typeof parsed.path === 'string') {
        candidatePath = parsed.path
      }
    } catch {
      candidatePath = undefined
    }
    if (candidatePath !== undefined && options.isDisjointRemotePath(candidatePath)) {
      const lang = options.lang?.() === 'en' ? 'en' : 'zh'
      const message = lang === 'en'
        ? 'Files inside a remote workspace cannot be opened on this device — download them first'
        : '远程工作区的文件无法在本机打开，请先下载到本地'
      responseJson(res, 403, { ok: false, error: { code: 'remote-unsupported', message } })
      return
    }
    replayRequestBody(req, raw)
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
  const safeCode = isHeaderSafeBridgeReason(code) ? code : 'internal'
  res.setHeader('x-zen-remote-error', safeCode)
  responseJson(res, status, { ok: false, error: { code: safeCode } })
}
