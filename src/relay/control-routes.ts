import type { IncomingMessage, ServerResponse } from 'node:http'
import { isPlainObject } from '../plain-object.js'
import type { ServerPluginEntry } from '../plugin-bridge.js'
import { decideHttpRoute, parseEventResultBody } from '../relay-access.js'
import type { ShareStore } from '../share-store.js'
import {
  deviceNameHeaderOf,
  errorEnvelopeOf,
  hangUpOf,
  headerValue,
  type RelayGateway,
  type RelayServerInfo,
  type RelaySubHandler,
} from './http-helpers.js'
import type { EventsSubscription } from './runtime-state.js'

export interface ControlRoutesHandlerOptions {
  readonly prefix: string
  readonly relayProtocol: number
  readonly store: ShareStore
  readonly gateway: RelayGateway
  readonly serverInfo: RelayServerInfo
  readonly liveEventSubscriptions: ReadonlySet<EventsSubscription>
  readonly isAccessible: (sessionId: string) => boolean
  readonly getPeer?: () => unknown
  readonly getAllowRemoteWorkspaceManage?: () => boolean
  readonly hasWorkspaceManageSupport?: () => boolean
  readonly getApiFetch?: () => ((request: Request) => Promise<Response>) | undefined
  readonly canonicalHome: () => string
  readonly readBody: (req: IncomingMessage, res: ServerResponse) => Promise<Record<string, unknown> | undefined>
  readonly sendJson: (res: ServerResponse, status: number, body: unknown) => void
}

export function createControlRoutesHandler(options: ControlRoutesHandlerOptions): RelaySubHandler {
  const {
    prefix,
    relayProtocol,
    store,
    gateway,
    serverInfo,
    liveEventSubscriptions,
    isAccessible,
    getPeer,
    getAllowRemoteWorkspaceManage,
    hasWorkspaceManageSupport,
    getApiFetch,
    canonicalHome,
    readBody,
    sendJson,
  } = options

  async function handleHandshake(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, res)
    if (body === undefined) return
    let fingerprints: Record<string, string> = {}
    try {
      fingerprints = (await serverInfo.fingerprints?.()) ?? {}
    } catch {
      fingerprints = {}
    }
    const deviceHeader = headerValue(req, 'x-zen-remote-device') ?? ''
    let plugins: Record<string, ServerPluginEntry> = {}
    try {
      plugins = serverInfo.plugins?.(deviceHeader) ?? {}
    } catch {
      plugins = {}
    }
    const allowWorkspaceManage = getAllowRemoteWorkspaceManage?.() === true
    const capabilities = ['models/catalog', 'plugin-bridge/v3']
    if (allowWorkspaceManage) {
      capabilities.push('directory-picker/browse')
      if (hasWorkspaceManageSupport?.() === true) {
        capabilities.push('workspace/manage')
      }
    }
    const deviceName = deviceNameHeaderOf(req)
    sendJson(res, 200, {
      ok: true,
      relayProtocol,
      serverId: serverInfo.serverId,
      serverName: serverInfo.serverName(),
      dshVersion: serverInfo.dshVersion,
      fingerprints,
      plugins,
      // Advertise supported relay capabilities so upgraded clients can target
      // `models/catalog` directly while older relays stay on `session/modelCatalog`.
      capabilities,
      ...(allowWorkspaceManage ? { hostPlatform: process.platform, hostHome: canonicalHome() } : {}),
      ...(deviceName !== undefined ? { deviceName } : {}),
    })
  }

  async function handleUnshare(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, res)
    if (body === undefined) return
    const sessionId = body.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') {
      sendJson(res, 400, { ok: false, error: { code: 'bad-request' } })
      return
    }
    if (!store.isShared(sessionId)) {
      sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
      return
    }
    store.unshare(sessionId, 'client')
    sendJson(res, 200, { ok: true })
  }

  async function handleEventResult(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, res)
    if (body === undefined) return
    const parsed = parseEventResultBody(body)
    if (parsed === undefined) {
      sendJson(res, 400, { ok: false, error: { code: 'bad-request' } })
      return
    }
    const separator = parsed.eventId.indexOf('.')
    const token = separator === -1 ? '' : parsed.eventId.slice(0, separator)
    const originalEventId = separator === -1 ? '' : parsed.eventId.slice(separator + 1)
    let owner: { clientId: string; agentId: string } | undefined
    if (token !== '' && originalEventId !== '') {
      const device = headerValue(req, 'x-zen-remote-device') ?? ''
      for (const sub of liveEventSubscriptions) {
        if (sub.token !== token) continue
        if (sub.device !== device) break
        const agentId = sub.events.get(originalEventId)
        if (agentId !== undefined && sub.clientId !== undefined) {
          owner = { clientId: sub.clientId, agentId }
        }
        break
      }
    }
    if (owner === undefined) {
      sendJson(res, 403, { ok: false, error: { code: 'unknown-event' } })
      return
    }
    if (!isAccessible(owner.agentId)) {
      sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
      return
    }
    const dispatch = gateway.dispatchRpc
    if (typeof dispatch !== 'function') {
      sendJson(res, 200, {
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
        gateway,
        '$events/result',
        { args: { clientId: owner.clientId, eventId: originalEventId, outcome: parsed.result } },
        hangUp.signal,
        getPeer?.(),
      )) as unknown
      sendJson(res, 200, isPlainObject(envelope) ? envelope : { ok: false, error: { code: 'internal' } })
    } catch (error) {
      sendJson(res, 200, errorEnvelopeOf(error))
    } finally {
      res.off('close', onClientGone)
    }
  }

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, res)
    if (body === undefined) return
    if (body.body !== undefined) {
      sendJson(res, 400, { ok: false, error: { code: 'bad-request' } })
      return
    }
    const route = body.route
    const query = body.query
    if (typeof route !== 'string' || typeof query !== 'string') {
      sendJson(res, 400, { ok: false, error: { code: 'bad-request' } })
      return
    }
    const decision = decideHttpRoute(route, query, isAccessible)
    if (!decision.allow) {
      const status =
        decision.reason === 'unknown-route'
          ? 404
          : decision.reason === 'not-shared'
            ? 403
            : 400
      sendJson(res, status, { ok: false, error: { code: decision.reason } })
      return
    }
    const dispatch = getApiFetch?.()
    if (dispatch === undefined) {
      sendJson(res, 501, { ok: false, error: { code: 'unsupported' } })
      return
    }
    let request: Request
    try {
      request = new Request(`http://relay.local/api/${route}?${decision.query}`, {
        method: 'GET',
        signal: hangUpOf(res),
      })
    } catch {
      sendJson(res, 400, { ok: false, error: { code: 'bad-request' } })
      return
    }
    try {
      const upstream = await dispatch(request)
      const bodyText = await upstream.text()
      const contentType = upstream.headers.get('content-type') ?? undefined
      sendJson(res, 200, {
        ok: true,
        value: { status: upstream.status, ...(contentType !== undefined ? { contentType } : {}), body: bodyText },
      })
    } catch {
      sendJson(res, 502, { ok: false, error: { code: 'internal' } })
    }
  }

  return function handleControlRoutes(req, res, pathname): Promise<void> | false {
    if (req.method === 'GET' && pathname === `${prefix}/ping`) {
      sendJson(res, 200, { ok: true })
      return Promise.resolve()
    }
    if (req.method !== 'POST') return false
    if (pathname === `${prefix}/v1/handshake`) return handleHandshake(req, res)
    if (pathname === `${prefix}/v1/unshare`) return handleUnshare(req, res)
    if (pathname === `${prefix}/v1/event-result`) return handleEventResult(req, res)
    if (pathname === `${prefix}/v1/http`) return handleHttp(req, res)
    return false
  }
}
