import type { IncomingMessage, ServerResponse } from 'node:http'
import { withPeer } from '../owner-peer.js'
import { decideInvoke } from '../relay-access.js'
import { isEndpointMissingError } from '../catalog-compat.js'
import {
  filterModelCatalogResult,
  filterSessionListResult,
  filterSessionSearchResult,
  filterWorkspaceValueResult,
} from '../relay-filter.js'
import {
  BINARY_ENVELOPE_ENCODING,
  BINARY_ENVELOPE_REQUEST_HEADER,
  INVOKE_BINARY_RESULT_METHODS,
  encodeBinaryEnvelope,
  markInvokeBinary,
} from '../invoke-binary.js'
import { IF_VERSION_HEADER } from '../preview-cache.js'
import { isPlainObject } from '../plain-object.js'
import {
  MAX_INVOKES_PER_DEVICE,
  acquireDeviceSlot,
  releaseDeviceSlot,
  type RelayServerContext,
} from './context.js'
import {
  errorEnvelopeOf,
  filterAccessibleCandidateRows,
  headerValue,
  readBodyOrRespond,
  responseCompressedJson,
  responseJson,
} from './http-utils.js'
import {
  evaluateInvokePostRewindAcl,
  evaluateInvokePreAcl,
  evaluateInvokeReferences,
  evaluateInvokeRewindErrorAcl,
  sanitizeSessionCreateRequest,
} from './invoke-acl.js'
import type { RelayRequestContext, RelayRoute } from './router.js'

function applyInvokeResultFilter(
  filter: string | undefined,
  value: unknown,
  isAccessible: (sessionId: string) => boolean,
): unknown {
  if (filter === 'session-list') return filterSessionListResult(value, isAccessible)
  if (filter === 'session-reference-candidates') return filterAccessibleCandidateRows(value, isAccessible)
  if (filter === 'model-catalog') return filterModelCatalogResult(value)
  if (filter === 'workspace-value') return filterWorkspaceValueResult(value, isAccessible)
  if (filter === 'session-search') return filterSessionSearchResult(value, isAccessible)
  return value
}

async function runPreAclChecks(
  ctx: RelayServerContext,
  res: ServerResponse,
  namespace: string,
  method: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<boolean> {
  const pre = evaluateInvokePreAcl(namespace, method, args, {
    isAccessible: ctx.isAccessible,
    sharedCount: () => ctx.store.list().length,
    allowRemoteEnvironments: () => ctx.options.getAllowRemoteEnvironments?.() === true,
    hasRewind: () => ctx.options.hasRewind?.() !== false,
  })
  if (pre.kind === 'allow') return true
  if (pre.kind === 'deny') {
    responseJson(res, pre.status, { ok: false, error: { code: pre.code } })
    return false
  }
  if (pre.kind === 'short-circuit') {
    responseJson(res, pre.status, pre.body)
    return false
  }
  if (pre.kind === 'require-job-ownership') {
    if (!(await ctx.ownsJob(pre.sessionId, pre.jobId, signal))) {
      responseJson(res, 403, { ok: false, error: { code: 'forbidden' } })
      return false
    }
    if (!ctx.isAccessible(pre.sessionId)) {
      responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
      return false
    }
  } else if (pre.kind === 'require-workspace') {
    if (!(await ctx.workspaceExists(pre.workspaceId, signal))) {
      responseJson(res, 403, { ok: false, error: { code: 'workspace/not-found' } })
      return false
    }
    if (pre.revalidateInvoke && !decideInvoke(namespace, method, args, ctx.isAccessible).allow) {
      responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
      return false
    }
    if (pre.sanitizeCreateRequest) {
      args.request = sanitizeSessionCreateRequest(pre.workspaceId, args.request)
    }
  }
  const refCheck = evaluateInvokeReferences(namespace, method, args, ctx.isAccessible)
  if (!refCheck.allow) {
    responseJson(res, refCheck.status, { ok: false, error: { code: refCheck.code } })
    return false
  }
  return true
}

async function invokeGatewayCall(
  ctx: RelayServerContext,
  namespace: string,
  method: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  onRewindTracker: (unshared: Set<string>) => void,
): Promise<unknown> {
  if ((namespace === 'models' && method === 'catalog') || (namespace === 'session' && method === 'modelCatalog')) {
    const alt = namespace === 'models' ? { namespace: 'session', method: 'modelCatalog' } : { namespace: 'models', method: 'catalog' }
    try {
      return await ctx.gateway.invoke(withPeer({ namespace, method, args, signal }, ctx.options.getPeer))
    } catch (error) {
      if (!isEndpointMissingError(error)) throw error
      return await ctx.gateway.invoke(withPeer({ ...alt, args, signal }, ctx.options.getPeer))
    }
  }
  if (namespace === 'rewind' && method === 'rewind') {
    const rewindSourceId =
      isPlainObject(args.request) && typeof args.request.sessionId === 'string' ? args.request.sessionId : ''
    const releaseRewind = ctx.deferredRewinds.acquire(rewindSourceId)
    const unshared = new Set<string>()
    onRewindTracker(unshared)
    const unsubRewind = ctx.store.subscribe((ev) => {
      if (ev.type === 'unshared') unshared.add(ev.sessionId)
      else if (ev.type === 'shared') unshared.delete(ev.sessionId)
    })
    try {
      return await ctx.gateway.invoke(withPeer({ namespace, method, args, signal }, ctx.options.getPeer))
    } finally {
      unsubRewind()
      releaseRewind()
    }
  }
  return await ctx.gateway.invoke(withPeer({ namespace, method, args, signal }, ctx.options.getPeer))
}

async function sendInvokeResult(
  req: IncomingMessage,
  res: ServerResponse,
  namespace: string,
  method: string,
  travels: unknown,
): Promise<void> {
  const isBinaryMethod = INVOKE_BINARY_RESULT_METHODS.has(`${namespace}/${method}`)
  if (isBinaryMethod) {
    const ifVersion = headerValue(req, IF_VERSION_HEADER)?.trim()
    if (
      ifVersion !== undefined &&
      ifVersion !== '' &&
      isPlainObject(travels) &&
      typeof travels.version === 'string' &&
      travels.version !== '' &&
      travels.version === ifVersion
    ) {
      responseJson(res, 200, { ok: true, notModified: true, version: travels.version })
      return
    }
  }
  if (isBinaryMethod && headerValue(req, BINARY_ENVELOPE_REQUEST_HEADER) === '1') {
    let envelope: Buffer | null = null
    try {
      envelope = encodeBinaryEnvelope(travels)
    } catch {
      envelope = null
    }
    if (envelope !== null) {
      res.setHeader('Content-Type', 'application/octet-stream')
      res.setHeader('Content-Length', String(envelope.byteLength))
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
      res.setHeader('x-zr-content-encoding', BINARY_ENVELOPE_ENCODING)
      res.writeHead(200)
      res.end(envelope)
      return
    }
  }
  const wire = isBinaryMethod ? markInvokeBinary(travels) : travels
  await responseCompressedJson(req, res, 200, { ok: true, value: wire })
}

async function handlePostInvokeSharing(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RelayServerContext,
  namespace: string,
  method: string,
  args: Record<string, unknown>,
  value: unknown,
  unsharedDuringRewind: Set<string> | undefined,
): Promise<boolean> {
  if ((namespace === 'session' && (method === 'create' || method === 'fork')) || (namespace === 'sidechat' && method === 'fork')) {
    const created = isPlainObject(value) && typeof value.sessionId === 'string' ? value.sessionId : undefined
    if (created !== undefined) ctx.store.share(created)
    return true
  }
  if (namespace !== 'rewind' || method !== 'rewind') return true
  const post = evaluateInvokePostRewindAcl(args, value, unsharedDuringRewind, ctx.isAccessible)
  if (post.kind === 'deny') {
    if (post.status === 200) await responseCompressedJson(req, res, 200, { ok: false, error: { code: post.code } })
    else responseJson(res, post.status, { ok: false, error: { code: post.code } })
    return false
  }
  ctx.store.share(post.createdSessionId)
  if (!ctx.isAccessible(post.createdSessionId)) {
    responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
    return false
  }
  return true
}

async function handleInvokeError(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RelayServerContext,
  namespace: string,
  method: string,
  args: Record<string, unknown>,
  error: unknown,
  unsharedDuringRewind: Set<string> | undefined,
): Promise<void> {
  const env = errorEnvelopeOf(error)
  if (namespace !== 'rewind' || method !== 'rewind') {
    await responseCompressedJson(req, res, 200, env)
    return
  }
  const errAcl = evaluateInvokeRewindErrorAcl(args, env, unsharedDuringRewind, ctx.isAccessible)
  if (errAcl.kind === 'deny') {
    if (errAcl.status === 200) await responseCompressedJson(req, res, 200, { ok: false, error: { code: errAcl.code } })
    else responseJson(res, errAcl.status, { ok: false, error: { code: errAcl.code } })
    return
  }
  await responseCompressedJson(req, res, 200, env)
}

export async function handleInvoke(request: RelayRequestContext): Promise<void> {
  const { req, res, device, ctx } = request
  const body = await readBodyOrRespond(req, res, ctx.maxInvokeBodyBytes)
  if (body === undefined) return
  const namespace = body.namespace
  const method = body.method
  const args = body.args
  if (typeof namespace !== 'string' || namespace === '' || typeof method !== 'string' || method === '' || !isPlainObject(args)) {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
    return
  }
  const decision = decideInvoke(namespace, method, args, ctx.isAccessible)
  if (!decision.allow) {
    responseJson(res, 403, { ok: false, error: { code: decision.reason } })
    return
  }
  if (!acquireDeviceSlot(ctx.invokesByDevice, device, MAX_INVOKES_PER_DEVICE)) {
    responseJson(res, 429, { ok: false, error: { code: 'too-many-invokes' } })
    return
  }
  const hangUp = new AbortController()
  const onClientGone = (): void => {
    if (!res.writableEnded) hangUp.abort()
  }
  res.on('close', onClientGone)
  let unsharedDuringRewind: Set<string> | undefined
  try {
    const allowed = await runPreAclChecks(ctx, res, namespace, method, args, hangUp.signal)
    if (!allowed) return
    const value = await invokeGatewayCall(ctx, namespace, method, args, hangUp.signal, (set) => {
      unsharedDuringRewind = set
    })
    const ok = await handlePostInvokeSharing(req, res, ctx, namespace, method, args, value, unsharedDuringRewind)
    if (!ok) return
    const travels = applyInvokeResultFilter(decision.filter, value, ctx.isAccessible)
    await sendInvokeResult(req, res, namespace, method, travels)
  } catch (error) {
    await handleInvokeError(req, res, ctx, namespace, method, args, error, unsharedDuringRewind)
  } finally {
    res.off('close', onClientGone)
    releaseDeviceSlot(ctx.invokesByDevice, device)
  }
}

export function createInvokeRoutes(): readonly RelayRoute[] {
  return [{ method: 'POST', path: '/v1/invoke', handler: handleInvoke }]
}
