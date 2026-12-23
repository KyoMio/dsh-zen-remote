import type { ServerPluginEntry } from '../plugin-bridge.js'
import { isPlainObject } from '../plain-object.js'
import { parseEventResultBody } from '../relay-access.js'
import type { RelayServerContext } from './context.js'
import {
  RELAY_PROTOCOL,
  deviceNameHeaderOf,
  errorEnvelopeOf,
  readBodyOrRespond,
  responseJson,
} from './http-utils.js'
import type { RelayRequestContext, RelayRoute } from './router.js'

export function handlePing(request: RelayRequestContext): void {
  responseJson(request.res, 200, { ok: true })
}

export async function handleHandshake(request: RelayRequestContext): Promise<void> {
  const { req, res, device, ctx } = request
  const body = await readBodyOrRespond(req, res)
  if (body === undefined) return
  let fingerprints: Record<string, string> = {}
  try {
    fingerprints = (await ctx.serverInfo.fingerprints?.()) ?? {}
  } catch {
    fingerprints = {}
  }
  let plugins: Record<string, ServerPluginEntry> = {}
  try {
    plugins = ctx.serverInfo.plugins?.(device) ?? {}
  } catch {
    plugins = {}
  }
  const deviceName = deviceNameHeaderOf(req)
  responseJson(res, 200, {
    ok: true,
    relayProtocol: RELAY_PROTOCOL,
    serverId: ctx.serverInfo.serverId,
    serverName: ctx.serverInfo.serverName(),
    dshVersion: ctx.serverInfo.dshVersion,
    fingerprints,
    plugins,
    capabilities: ['models/catalog'],
    ...(deviceName !== undefined ? { deviceName } : {}),
  })
}

export async function handleUnshare(request: RelayRequestContext): Promise<void> {
  const { req, res, ctx } = request
  const body = await readBodyOrRespond(req, res)
  if (body === undefined) return
  const sessionId = body.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
    return
  }
  if (!ctx.store.isShared(sessionId)) {
    responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
    return
  }
  ctx.store.unshare(sessionId, 'client')
  responseJson(res, 200, { ok: true })
}

function findEventOwner(
  ctx: RelayServerContext,
  device: string,
  token: string,
  originalEventId: string,
): { clientId: string; agentId: string } | undefined {
  if (token === '' || originalEventId === '') return undefined
  for (const sub of ctx.liveEventSubscriptions) {
    if (sub.token !== token) continue
    if (sub.device !== device) return undefined
    const agentId = sub.events.get(originalEventId)
    if (agentId !== undefined && sub.clientId !== undefined) {
      return { clientId: sub.clientId, agentId }
    }
    return undefined
  }
  return undefined
}

export async function handleEventResult(request: RelayRequestContext): Promise<void> {
  const { req, res, device, ctx } = request
  const body = await readBodyOrRespond(req, res)
  if (body === undefined) return
  const parsed = parseEventResultBody(body)
  if (parsed === undefined) {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
    return
  }
  const separator = parsed.eventId.indexOf('.')
  const token = separator === -1 ? '' : parsed.eventId.slice(0, separator)
  const originalEventId = separator === -1 ? '' : parsed.eventId.slice(separator + 1)
  const owner = findEventOwner(ctx, device, token, originalEventId)
  if (owner === undefined) {
    responseJson(res, 403, { ok: false, error: { code: 'unknown-event' } })
    return
  }
  if (!ctx.isAccessible(owner.agentId)) {
    responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
    return
  }
  const dispatch = ctx.gateway.dispatchRpc
  if (typeof dispatch !== 'function') {
    responseJson(res, 200, {
      ok: false,
      error: { code: 'gateway/service-unavailable', message: 'forwarded Remote event source is unavailable' },
    })
    return
  }
  const hangUp = new AbortController()
  const onClientGone = (): void => {
    if (!res.writableEnded) hangUp.abort()
  }
  res.on('close', onClientGone)
  try {
    const envelope = (await dispatch.call(
      ctx.gateway,
      '$events/result',
      { args: { clientId: owner.clientId, eventId: originalEventId, outcome: parsed.result } },
      hangUp.signal,
      ctx.options.getPeer?.(),
    )) as unknown
    responseJson(res, 200, isPlainObject(envelope) ? envelope : { ok: false, error: { code: 'internal' } })
  } catch (error) {
    responseJson(res, 200, errorEnvelopeOf(error))
  } finally {
    res.off('close', onClientGone)
  }
}

export function createControlRoutes(): readonly RelayRoute[] {
  return [
    { method: 'GET', path: '/ping', handler: handlePing },
    { method: 'POST', path: '/v1/handshake', handler: handleHandshake },
    { method: 'POST', path: '/v1/unshare', handler: handleUnshare },
    { method: 'POST', path: '/v1/event-result', handler: handleEventResult },
  ]
}
