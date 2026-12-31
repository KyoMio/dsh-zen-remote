import type { IncomingMessage, ServerResponse } from 'node:http'
import { responseJson } from '../http.js'
import { isPlainObject } from '../plain-object.js'
import { RELAY_HTTP_ROUTES } from '../relay-access.js'
import { RelayError } from '../relay-client.js'
import type { RelayClient, RelayDirResourceInput, RelayHttpResult, RelayJsonResult } from '../relay-client.js'
import type { RelayPool } from '../relay-pool.js'
import { fromVirtual, toVirtual } from '../virtual-id.js'
import { CLIENT_HTTP_ROUTE_PREFIX, CLIENT_SERVERS_PREFIX } from './constants.js'
import { readJsonBody, requireMethod, requireSameOriginPost, respondNotFound } from './http-helpers.js'

export interface WorkspaceProxyContext {
  readonly pool?: RelayPool
  readonly getRelayClient?: () => RelayClient | undefined
  readonly virtualizeWorkspaceId?: (serverId: string, rawWorkspaceId: string) => string
  readonly mismatchMessage: () => string
}

type WorkspaceProxyAction =
  | 'fs/list'
  | 'fs/mkdir'
  | 'workspaces/create'
  | 'workspaces/check-resources'
  | 'workspaces/edit'
  | 'workspaces/delete'

interface WorkspaceProxySpec {
  readonly requiredCapability: 'directory-picker/browse' | 'workspace/manage'
  readonly unsupportedMessage: string
  readonly hasWorkspaceId: boolean
}

const WORKSPACE_PROXY_SPECS: Record<WorkspaceProxyAction, WorkspaceProxySpec> = {
  'fs/list': {
    requiredCapability: 'directory-picker/browse',
    unsupportedMessage: 'Remote directory browsing is not available on this server',
    hasWorkspaceId: false,
  },
  'fs/mkdir': {
    requiredCapability: 'directory-picker/browse',
    unsupportedMessage: 'Remote directory browsing is not available on this server',
    hasWorkspaceId: false,
  },
  'workspaces/create': {
    requiredCapability: 'workspace/manage',
    unsupportedMessage: 'Remote workspace management is not available on this server',
    hasWorkspaceId: false,
  },
  'workspaces/check-resources': {
    requiredCapability: 'workspace/manage',
    unsupportedMessage: 'Remote workspace management is not available on this server',
    hasWorkspaceId: true,
  },
  'workspaces/edit': {
    requiredCapability: 'workspace/manage',
    unsupportedMessage: 'Remote workspace management is not available on this server',
    hasWorkspaceId: true,
  },
  'workspaces/delete': {
    requiredCapability: 'workspace/manage',
    unsupportedMessage: 'Remote workspace management is not available on this server',
    hasWorkspaceId: true,
  },
}

const WORKSPACE_PROXY_ROUTE_RE = /^([^/]+)\/(fs\/list|fs\/mkdir|workspaces\/create|workspaces\/check-resources|workspaces\/edit|workspaces\/delete)$/

export function isWorkspaceProxyRoute(route: string): boolean {
  if (!route.startsWith(CLIENT_SERVERS_PREFIX)) return false
  const match = WORKSPACE_PROXY_ROUTE_RE.exec(route.slice(CLIENT_SERVERS_PREFIX.length))
  if (match === null) return false
  const action = match[2] as WorkspaceProxyAction
  return Object.prototype.hasOwnProperty.call(WORKSPACE_PROXY_SPECS, action)
}

function isDirResourceArray(value: unknown): value is readonly RelayDirResourceInput[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => isPlainObject(entry) && entry.kind === 'dir' && typeof entry.path === 'string')
  )
}

/**
 * Write one relayed upstream answer (T41b): the underlying `/api` route's
 * status with its body as received, and a content type held to JSON — the
 * two registered routes answer JSON, and a compromised server must not land
 * a scriptable type (`text/html`) on this same-origin browser path (T41b-fix),
 * so anything else downgrades to inert `text/plain`. `nosniff` backs the
 * downgrade up, and the no-store discipline every route here answers with.
 */
function respondUpstream(res: ServerResponse, result: RelayHttpResult): void {
  const bytes = Buffer.from(result.body, 'utf8')
  const mediaType = result.contentType?.split(';', 1)[0]?.trim().toLowerCase()
  const contentType =
    mediaType === 'application/json' && result.contentType !== undefined ? result.contentType : 'text/plain; charset=utf-8'
  res.setHeader('Content-Type', contentType)
  res.setHeader('Content-Length', String(bytes.length))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.writeHead(result.status)
  res.end(bytes)
}

/**
 * Map one relay failure onto the plain-HTTP answer (T41b): the four
 * link-level codes mean "the server chain is not usable" (503
 * `remote-offline`); a refusal the relay route itself answered keeps ITS
 * status and code (an unshared session is the relay's 403 `not-shared`,
 * verbatim); anything else is a bug and answers a bare 502.
 */
function respondRelayFailure(res: ServerResponse, error: unknown): void {
  if (error instanceof RelayError) {
    if (error.code === 'offline' || error.code === 'unpaired' || error.code === 'revoked' || error.code === 'incompatible') {
      responseJson(res, 503, { ok: false, error: { code: 'remote-offline' } })
      return
    }
    if (error.status !== undefined && error.status >= 400 && error.status <= 599) {
      responseJson(res, error.status, { ok: false, error: { code: error.code } })
      return
    }
  }
  responseJson(res, 502, { ok: false, error: { code: 'internal' } })
}

function respondWorkspaceRelayError(res: ServerResponse, error: unknown): void {
  if (error instanceof RelayError) {
    if (error.code === 'aborted') return
    if (error.code === 'offline' || error.code === 'unpaired') {
      responseJson(res, 409, { ok: false, error: { code: 'remote-offline', message: error.message } })
      return
    }
    if (error.code === 'revoked') {
      responseJson(res, 401, { ok: false, error: { code: 'revoked', message: error.message } })
      return
    }
    if (error.code === 'incompatible') {
      responseJson(res, 409, { ok: false, error: { code: 'incompatible', message: error.message } })
      return
    }
    if (error.code === 'timeout' || error.code === 'request-timeout') {
      responseJson(res, 504, { ok: false, error: { code: 'timeout', message: error.message } })
      return
    }
    if (error.status !== undefined && error.status >= 400 && error.status <= 599) {
      responseJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
  }
  responseJson(res, 502, { ok: false, error: { code: 'internal', message: 'Unexpected relay error' } })
}

function mapWorkspaceProxyFailure(res: ServerResponse, error: unknown): void {
  if (res.writableEnded || res.destroyed) return
  respondWorkspaceRelayError(res, error)
}

async function dispatchWorkspaceProxy(
  client: RelayClient,
  action: WorkspaceProxyAction,
  body: Record<string, unknown>,
  rawWorkspaceId: string | undefined,
  signal: AbortSignal,
): Promise<{ status: number; body: Record<string, unknown> } | { badRequest: string }> {
  switch (action) {
    case 'fs/list': {
      if (body.path !== undefined && typeof body.path !== 'string') {
        return { badRequest: 'path must be a string' }
      }
      if (body.includeHidden !== undefined && typeof body.includeHidden !== 'boolean') {
        return { badRequest: 'includeHidden must be a boolean' }
      }
      return await client.fsList(
        {
          ...(body.path !== undefined ? { path: body.path } : {}),
          ...(body.includeHidden !== undefined ? { includeHidden: body.includeHidden } : {}),
        },
        signal,
      )
    }
    case 'fs/mkdir': {
      if (typeof body.path !== 'string' || typeof body.name !== 'string') {
        return { badRequest: 'path and name must be strings' }
      }
      return await client.fsMkdir({ path: body.path, name: body.name }, signal)
    }
    case 'workspaces/create': {
      if (typeof body.path !== 'string') {
        return { badRequest: 'path must be a string' }
      }
      if (body.title !== undefined && typeof body.title !== 'string') {
        return { badRequest: 'title must be a string' }
      }
      return await client.workspaceCreate(
        {
          path: body.path,
          ...(body.title !== undefined ? { title: body.title } : {}),
        },
        signal,
      )
    }
    case 'workspaces/check-resources': {
      if (!isDirResourceArray(body.resources)) {
        return { badRequest: 'resources must be an array of dir entries' }
      }
      return await client.workspaceCheckResources({ workspaceId: rawWorkspaceId!, resources: body.resources }, signal)
    }
    case 'workspaces/edit': {
      if (body.title !== undefined && typeof body.title !== 'string') {
        return { badRequest: 'title must be a string' }
      }
      if (body.resources !== undefined && !isDirResourceArray(body.resources)) {
        return { badRequest: 'resources must be an array of dir entries' }
      }
      return await client.workspaceEdit(
        {
          workspaceId: rawWorkspaceId!,
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.resources !== undefined ? { resources: body.resources } : {}),
        },
        signal,
      )
    }
    case 'workspaces/delete': {
      return await client.workspaceDelete({ workspaceId: rawWorkspaceId! }, signal)
    }
  }
}

function rewriteWorkspaceProxyBody(
  action: WorkspaceProxyAction,
  serverId: string,
  requestBody: Record<string, unknown>,
  result: RelayJsonResult,
  virtualizeWorkspaceId: ((serverId: string, rawWorkspaceId: string) => string) | undefined,
  targetVirtualWorkspaceId?: string,
): Record<string, unknown> {
  if (result.body.ok !== true) return result.body
  const virtWs = (rawId: string): string => virtualizeWorkspaceId?.(serverId, rawId) ?? toVirtual(serverId, rawId)
  if (action === 'workspaces/create') {
    const workspace = isPlainObject(result.body.workspace) ? result.body.workspace : undefined
    const rawWsId = workspace !== undefined && typeof workspace.workspaceId === 'string' && workspace.workspaceId !== ''
      ? workspace.workspaceId
      : undefined
    const rawSessionId = typeof result.body.sessionId === 'string' && result.body.sessionId !== ''
      ? result.body.sessionId
      : undefined
    return {
      ...result.body,
      ...(rawWsId !== undefined ? { virtualWorkspaceId: virtWs(rawWsId) } : {}),
      virtualSessionId: rawSessionId !== undefined ? toVirtual(serverId, rawSessionId) : null,
    }
  }
  if (action === 'workspaces/edit') {
    const workspace = isPlainObject(result.body.workspace) ? result.body.workspace : undefined
    const rawWsId = workspace !== undefined && typeof workspace.workspaceId === 'string' && workspace.workspaceId !== ''
      ? workspace.workspaceId
      : undefined
    return {
      ...result.body,
      ...(rawWsId !== undefined
        ? {
            virtualWorkspaceId:
              targetVirtualWorkspaceId !== undefined && fromVirtual(targetVirtualWorkspaceId)?.id.replace(/^#\d+~/, '') === rawWsId
                ? targetVirtualWorkspaceId
                : virtWs(rawWsId),
          }
        : {}),
    }
  }
  if (action === 'workspaces/delete') {
    const unsharedIds = Array.isArray(result.body.unsharedSessionIds)
      ? result.body.unsharedSessionIds.filter((id): id is string => typeof id === 'string' && id !== '')
      : []
    return {
      ...result.body,
      virtualWorkspaceId: targetVirtualWorkspaceId ?? requestBody.workspaceId,
      unsharedVirtualSessionIds: unsharedIds.map((id) => toVirtual(serverId, id)),
    }
  }
  return result.body
}

async function handleServersWorkspaceProxy(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  method: string,
  ctx: WorkspaceProxyContext,
): Promise<void> {
  const match = WORKSPACE_PROXY_ROUTE_RE.exec(route.slice(CLIENT_SERVERS_PREFIX.length))
  if (match === null) {
    respondNotFound(res)
    return
  }
  const action = match[2] as WorkspaceProxyAction
  if (!Object.prototype.hasOwnProperty.call(WORKSPACE_PROXY_SPECS, action)) {
    respondNotFound(res)
    return
  }
  const spec = WORKSPACE_PROXY_SPECS[action]
  requireSameOriginPost(req, res, method)
  let serverId: string
  try {
    serverId = decodeURIComponent(match[1]!)
  } catch {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid serverId' } })
    return
  }
  const pool = ctx.pool
  const client = pool !== undefined
    ? pool.getByServerId(serverId)?.client
    : (() => {
        const relay = ctx.getRelayClient?.()
        return relay?.handshakeInfo?.serverId === serverId ? relay : undefined
      })()
  if (client === undefined) {
    responseJson(res, 404, { ok: false, error: { code: 'server-not-found', message: 'Server not found' } })
    return
  }
  if (client.state !== 'online') {
    responseJson(res, 409, { ok: false, error: { code: 'remote-offline', message: 'Remote server is offline' } })
    return
  }
  if (
    req.headers['x-zen-remote-via'] !== undefined
    && client.handshakeInfo?.capabilities?.includes('workspace/manage') !== true
  ) {
    responseJson(res, 403, {
      ok: false,
      error: {
        code: 'remote-unsupported',
        message: WORKSPACE_PROXY_SPECS['workspaces/create'].unsupportedMessage,
      },
    })
    return
  }
  if (client.handshakeInfo?.capabilities?.includes(spec.requiredCapability) !== true) {
    responseJson(res, 403, { ok: false, error: { code: 'remote-unsupported', message: spec.unsupportedMessage } })
    return
  }
  const body = await readJsonBody(req)
  let rawWorkspaceId: string | undefined
  if (spec.hasWorkspaceId) {
    if (typeof body.workspaceId !== 'string' || body.workspaceId === '') {
      responseJson(res, 400, { ok: false, error: { code: 'remote-mismatch', message: 'Workspace does not belong to the target server' } })
      return
    }
    const parts = fromVirtual(body.workspaceId)
    if (parts === undefined || parts.serverId !== serverId) {
      responseJson(res, 400, { ok: false, error: { code: 'remote-mismatch', message: 'Workspace does not belong to the target server' } })
      return
    }
    rawWorkspaceId = parts.id.replace(/^#\d+~/, '')
    if (rawWorkspaceId === '') {
      responseJson(res, 400, { ok: false, error: { code: 'remote-mismatch', message: 'Workspace does not belong to the target server' } })
      return
    }
  }
  const targetVirtualWorkspaceId =
    rawWorkspaceId !== undefined
      ? ctx.virtualizeWorkspaceId?.(serverId, rawWorkspaceId) ?? toVirtual(serverId, rawWorkspaceId)
      : undefined
  const hangUp = new AbortController()
  const onClose = (): void => {
    if (!res.writableEnded) hangUp.abort()
  }
  res.once('close', onClose)
  try {
    const outcome = await dispatchWorkspaceProxy(client, action, body, rawWorkspaceId, hangUp.signal)
    if ('badRequest' in outcome) {
      responseJson(res, 400, { ok: false, error: { code: 'gateway/bad-request', message: outcome.badRequest } })
      return
    }
    if (res.writableEnded || res.destroyed) return
    const responseBody = rewriteWorkspaceProxyBody(
      action,
      serverId,
      body,
      outcome,
      ctx.virtualizeWorkspaceId,
      targetVirtualWorkspaceId,
    )
    responseJson(res, outcome.status, responseBody)
  } catch (error) {
    mapWorkspaceProxyFailure(res, error)
  } finally {
    res.off('close', onClose)
  }
}

async function handleHttpForward(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  method: string,
  ctx: WorkspaceProxyContext,
): Promise<void> {
  requireMethod(res, method, 'GET')
  const httpRoute = route.slice(CLIENT_HTTP_ROUTE_PREFIX.length)
  // Registry lookup by hasOwnProperty, never a bare index: `route` is
  // a wire string, and `constructor` must not resolve through the
  // object prototype.
  if (httpRoute === '' || !Object.prototype.hasOwnProperty.call(RELAY_HTTP_ROUTES, httpRoute)) {
    responseJson(res, 404, { ok: false, error: { code: 'unknown-route' } })
    return
  }
  const url = new URL(req.url ?? '/', 'http://dsh.internal')
  const sessionIds = url.searchParams.getAll('sessionId')
  const virtualId = sessionIds.length === 1 ? sessionIds[0] : undefined
  if (virtualId === undefined || virtualId === '') {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required exactly once' } })
    return
  }
  const parts = fromVirtual(virtualId)
  if (parts === undefined) {
    responseJson(res, 400, { ok: false, error: { code: 'not-virtual', message: 'sessionId is not a remote session id' } })
    return
  }
  const pool = ctx.pool
  if (pool !== undefined) {
    const entry = pool.getByServerId(parts.serverId)
    if (entry === undefined) {
      responseJson(res, 400, { ok: false, error: { code: 'remote-mismatch', message: ctx.mismatchMessage() } })
      return
    }
    if (entry.client.state !== 'online') {
      responseJson(res, 503, { ok: false, error: { code: 'remote-offline' } })
      return
    }
    url.searchParams.set('sessionId', parts.id)
    // A browser walk-off cancels the round-trip mid-flight; the write
    // guard in the catch keeps a settled answer from racing the close.
    const hangUp = new AbortController()
    res.once('close', () => {
      if (!res.writableEnded) hangUp.abort()
    })
    try {
      const result = await entry.client.http(httpRoute, url.searchParams.toString(), hangUp.signal)
      respondUpstream(res, result)
    } catch (error) {
      if (!res.writableEnded && !res.destroyed) respondRelayFailure(res, error)
    }
    return
  }
  const relay = ctx.getRelayClient?.()
  if (relay === undefined || relay.state !== 'online') {
    responseJson(res, 503, { ok: false, error: { code: 'remote-offline' } })
    return
  }
  if (relay.handshakeInfo?.serverId !== parts.serverId) {
    responseJson(res, 400, { ok: false, error: { code: 'remote-mismatch', message: ctx.mismatchMessage() } })
    return
  }
  url.searchParams.set('sessionId', parts.id)
  const hangUp = new AbortController()
  res.once('close', () => {
    if (!res.writableEnded) hangUp.abort()
  })
  try {
    const result = await relay.http(httpRoute, url.searchParams.toString(), hangUp.signal)
    respondUpstream(res, result)
  } catch (error) {
    if (!res.writableEnded && !res.destroyed) respondRelayFailure(res, error)
  }
}

export async function handleWorkspaceProxyRoute(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  method: string,
  ctx: WorkspaceProxyContext,
): Promise<boolean> {
  if (route.startsWith(CLIENT_SERVERS_PREFIX)) {
    await handleServersWorkspaceProxy(req, res, route, method, ctx)
    return true
  }
  if (route.startsWith(CLIENT_HTTP_ROUTE_PREFIX)) {
    await handleHttpForward(req, res, route, method, ctx)
    return true
  }
  return false
}
