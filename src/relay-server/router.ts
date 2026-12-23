import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RelayServerContext } from './context.js'
import { deviceNameHeaderOf, headerValue, responseJson } from './http-utils.js'

export interface RelayRequestContext {
  readonly req: IncomingMessage
  readonly res: ServerResponse
  readonly pathname: string
  readonly device: string
  readonly deviceName: string | undefined
  readonly ctx: RelayServerContext
}

export type RelayRouteHandler = (request: RelayRequestContext) => Promise<void> | void

export interface RelayRoute {
  readonly method: 'GET' | 'POST'
  readonly path: string
  readonly handler: RelayRouteHandler
}

export type RelayMiddleware = (request: RelayRequestContext, next: () => Promise<void>) => Promise<void>

export function secretsMatch(provided: string | undefined, secret: string): boolean {
  if (secret === '' || provided === undefined) return false
  const left = Buffer.from(provided, 'utf8')
  const right = Buffer.from(secret, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * Verify gateway secret and required marking headers (`x-zen-remote-via`,
 * `x-zen-remote-role`). Failures answer a uniform 401 so callers cannot probe
 * which check failed.
 */
export function authenticateRelayRequest(req: IncomingMessage, secret: string): boolean {
  return (
    secretsMatch(headerValue(req, 'x-zen-remote-secret'), secret) &&
    headerValue(req, 'x-zen-remote-via') === 'gateway' &&
    headerValue(req, 'x-zen-remote-role') === 'desktop-client'
  )
}

/**
 * Default preflight middleware: authenticates every relay request and records
 * the caller's latest device display name in `ctx.deviceNames`.
 */
export const relayAuthMiddleware: RelayMiddleware = async (request, next) => {
  if (!authenticateRelayRequest(request.req, request.ctx.secret)) {
    responseJson(request.res, 401, { ok: false, error: { code: 'relay-unauthorized' } })
    return
  }
  if (request.device !== '' && request.deviceName !== undefined) {
    request.ctx.deviceNames.set(request.device, request.deviceName)
  }
  await next()
}

export interface RelayRouter {
  readonly routes: readonly RelayRoute[]
  match(method: string | undefined, pathname: string): RelayRoute | undefined
  dispatch(req: IncomingMessage, res: ServerResponse): Promise<void>
}

export function createRelayRouter(
  ctx: RelayServerContext,
  prefix: string,
  routes: readonly RelayRoute[],
  middlewares: readonly RelayMiddleware[] = [relayAuthMiddleware],
): RelayRouter {
  const table = new Map<string, RelayRoute>()
  for (const route of routes) {
    table.set(`${route.method} ${prefix}${route.path}`, route)
  }

  const match = (method: string | undefined, pathname: string): RelayRoute | undefined => {
    if (method === undefined) return undefined
    return table.get(`${method} ${pathname}`)
  }

  const dispatch = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const device = headerValue(req, 'x-zen-remote-device') ?? ''
    const deviceName = deviceNameHeaderOf(req)

    const runRoute = async (request: RelayRequestContext): Promise<void> => {
      let pathname = ''
      try {
        pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
      } catch {
        responseJson(res, 404, { ok: false, error: { code: 'not-found' } })
        return
      }
      const route = match(req.method, pathname)
      if (route === undefined) {
        responseJson(res, 404, { ok: false, error: { code: 'not-found' } })
        return
      }
      await route.handler({ ...request, pathname })
    }

    const requestContext: RelayRequestContext = { req, res, pathname: '', device, deviceName, ctx }
    let index = -1
    const invokeNext = async (i: number): Promise<void> => {
      if (i <= index) throw new Error('relay middleware called next() multiple times')
      index = i
      const mw = middlewares[i]
      if (mw === undefined) {
        await runRoute(requestContext)
        return
      }
      await mw(requestContext, () => invokeNext(i + 1))
    }
    await invokeNext(0)
  }

  return { routes, match, dispatch }
}
