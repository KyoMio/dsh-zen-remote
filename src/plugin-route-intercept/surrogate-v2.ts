/**
 * Cooperative v2 (path-segment / json-body locator) HTTP surrogate handler.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { PassThrough, Readable, Transform } from 'node:stream'
import { fromVirtual, isVirtual } from '../virtual-id.js'
import type { AdapterRemoteVerdict } from '../plugin-adapter-core.js'
import {
  AdapterMultiValueQueryError,
  classifyAdapterRequest,
  locateServerTarget,
  rewriteAdapterRequest,
} from '../plugin-adapter-core.js'
import type { RelayClient } from '../relay-client.js'
import { extractDeclaredRequestHeaders, streamCooperativeResponse } from './http-pipeline.js'
import type { DeclaredHit, OriginalHttpHandler, ProxyContext } from './types.js'

export function createSurrogateV2Handler(
  ctx: ProxyContext,
  declared: DeclaredHit,
  originalHandler: OriginalHttpHandler | undefined,
): OriginalHttpHandler {
  return async (req: IncomingMessage, res: ServerResponse, peer?: unknown): Promise<void> => {
      const plugin = declared.plugin
      // The local passthrough. A json-body route has ALREADY consumed the
      // request body by the time this runs (the classify needs the parsed
      // body), so the replay hands the buffered bytes back behind the
      // original request's metadata — the shape a local handler actually
      // reads (method/url/headers/pipe).
      const passthrough = async (replayBody?: Buffer): Promise<void> => {
        if (originalHandler === undefined) {
          res.writeHead(404)
          res.end()
          return
        }
        if (replayBody !== undefined) {
          const replay = new PassThrough()
          replay.end(replayBody)
          Object.assign(replay, { method: req.method, url: req.url, headers: req.headers })
          await ctx.callOriginalHttp(originalHandler, replay as unknown as IncomingMessage, res, peer)
          return
        }
        await ctx.callOriginalHttp(originalHandler, req, res, peer)
      }
      let controller: AbortController | undefined
      const onClientGone = (): void => {
        if (controller !== undefined && !res.writableEnded) controller.abort()
      }
      res.on('close', onClientGone)
      // The counting gate's LOCAL flag (the query half's  shape): a
      // tripped gate answers the local 413 in the catch below — never an
      // offline verdict, never a half-written response.
      let bodyGateFailed = false
      const bodyAbort = new AbortController()
      try {
        let url: URL
        try {
          url = new URL(req.url ?? '/', 'http://local')
        } catch {
          ctx.answerUnbridged(res, plugin, 'bad-query')
          return
        }
        const pathname = url.pathname
        const searchParams = url.searchParams
        const method = req.method ?? 'GET'
        const hasBody = method !== 'GET' && method !== 'HEAD'

        let bufferedBody: Buffer | undefined
        let locatedServerId: string
        let targetRelay: RelayClient
        let forwardPathname: string
        let forwardQuery: URLSearchParams
        let bodyText: string | undefined
        const idMapping = new Map<string, string>()

        if (declared.locator.in === 'server') {
          const target = locateServerTarget(declared.locator, searchParams, req.headers)
          if (declared.deny) {
            const current = ctx.getCurrentSession?.()
            if ((current !== undefined && isVirtual(current)) || target.kind !== 'local') {
              ctx.answerUnbridged(res, plugin, 'route-denied')
              return
            }
          }
          if (target.kind === 'local') {
            await passthrough()
            return
          }
          if (target.kind === 'invalid') {
            ctx.answerUnbridged(res, plugin, 'bad-query')
            return
          }
          if (!declared.methods.includes(method)) {
            ctx.answerUnbridged(res, plugin, 'method-not-bridged')
            return
          }
          const relay = ctx.relayOfServer(target.serverId)
          if (relay === undefined) {
            ctx.answerUnbridged(res, plugin, 'server-changed')
            return
          }
          const status = ctx.statusesOfServer(target.serverId).find((entry) => entry.plugin === plugin)
          if (status === undefined || !status.bridged) {
            ctx.answerUnbridged(res, plugin, status?.reason ?? 'not-on-server')
            return
          }
          const rewrittenQuery = new URLSearchParams(searchParams)
          if (declared.locator.from === 'query') rewrittenQuery.delete(declared.locator.name)
          locatedServerId = target.serverId
          targetRelay = relay
          forwardPathname = pathname
          forwardQuery = rewrittenQuery
        } else {
          // the deny wall's current-session half — a remote panel is
          // the request's origin even when it carries no id of its own
          // (open.external's shape). Refused before any body byte is read.
          if (declared.deny) {
            const current = ctx.getCurrentSession?.()
            if (current !== undefined && isVirtual(current)) {
              ctx.answerUnbridged(res, plugin, 'route-denied')
              return
            }
          }

          // A json-body route buffers the request body up front, bounded by
          // the route's own maxBody — the cooperative 413 shape, answered
          // locally, the plugin never reached. A path-segment route's body is
          // never consumed by locating; it streams through the counting gate
          // at the forward.
          if (hasBody && declared.locator.in === 'json-body') {
            const chunks: Buffer[] = []
            let size = 0
            let over = false
            for await (const chunk of req) {
              size += (chunk as Buffer).length
              if (size > declared.maxBody) {
                over = true
                break
              }
              chunks.push(Buffer.from(chunk as Uint8Array))
            }
            if (over) {
              res.setHeader('content-type', 'application/json; charset=utf-8')
              res.writeHead(413)
              res.end(JSON.stringify({ ok: false, error: { code: 'zr-plugin-body-too-large' } }))
              ctx.recordRefusal(plugin, 'body-too-large')
              ctx.log?.('plugin request for %s refused locally: body-too-large (%s buffered)', declared.path, size)
              return
            }
            bufferedBody = Buffer.concat(chunks)
          }
          // A present body must parse as JSON when the route locates in it —
          // a corrupted body refuses rather than falling through to the local
          // plugin with a body the locate could not judge (the adapter half's
          // shared rule).
          let parsedBody: unknown
          let bodyGiven = false
          if (hasBody && declared.locator.in === 'json-body' && bufferedBody !== undefined && bufferedBody.length > 0) {
            try {
              parsedBody = JSON.parse(bufferedBody.toString('utf8'))
              bodyGiven = true
            } catch {
              ctx.answerUnbridged(res, plugin, 'bad-query')
              return
            }
          }
          // The remote/local verdict on the ids as they arrived — the
          // adapter-core classify (locate inside), no second copy of the
          // rule: every id virtual → forward, none → local, a mix → the
          // uniform refusal (docs/adr/0001: a remote session never reaches a
          // local plugin).
          let verdict: AdapterRemoteVerdict
          try {
            verdict = classifyAdapterRequest(declared.view, pathname, searchParams, bodyGiven ? parsedBody : undefined)
          } catch (error) {
            if (error instanceof AdapterMultiValueQueryError) {
              ctx.answerUnbridged(res, plugin, 'bad-query')
              return
            }
            throw error
          }
          // the deny wall's request half — the locate found a virtual
          // id (a remote verdict, or a mixed one: that too means a virtual id
          // sat in the request). This route never serves a remote context, so
          // the answer is the route's own refusal, not the mixed shape.
          if (declared.deny && verdict.kind !== 'local') {
            ctx.answerUnbridged(res, plugin, 'route-denied')
            return
          }
          if (verdict.kind === 'local') {
            await passthrough(bufferedBody)
            return
          }
          if (verdict.kind === 'mixed') {
            ctx.answerUnbridged(res, plugin, 'bad-query')
            return
          }
          // Remote: the route's method wall, then the per-id server walls —
          // the query half's gates, re-run per located id.
          if (!declared.methods.includes(method)) {
            ctx.answerUnbridged(res, plugin, 'method-not-bridged')
            return
          }
          const home = ctx.serverOfHits(verdict.hits)
          if (home === 'bad-query' || home === 'server-changed') {
            ctx.answerUnbridged(res, plugin, home)
            return
          }
          locatedServerId = home.serverId
          targetRelay = home.relay
          for (const idHit of verdict.hits) idMapping.set(fromVirtual(idHit.value)!.id, idHit.value)
          const status = ctx.statusesOfServer(locatedServerId).find((entry) => entry.plugin === plugin)
          if (status === undefined || !status.bridged) {
            ctx.answerUnbridged(res, plugin, status?.reason ?? 'not-on-server')
            return
          }
          const rewrite = rewriteAdapterRequest(declared.view, pathname, searchParams, bodyGiven ? parsedBody : undefined, verdict.hits, (virtualId) => fromVirtual(virtualId)!.id)
          forwardPathname = rewrite.pathname
          forwardQuery = rewrite.query
          bodyText = rewrite.bodyText
        }
        ctx.incForwarded()
        ctx.debug?.('plugin route %s forwards for %s', forwardPathname, plugin)
        controller = new AbortController()
        const forwardSignal = AbortSignal.any([controller.signal, bodyAbort.signal])
        const accept = typeof req.headers.accept === 'string' ? req.headers.accept : undefined
        const range = typeof req.headers.range === 'string' ? req.headers.range : undefined
        const requestContentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined
        const excludedServerHeader =
          declared.locator.in === 'server' && declared.locator.from === 'header'
            ? declared.locator.name
            : undefined
        const requestHeaders = extractDeclaredRequestHeaders(req.headers, declared.requestHeaders, excludedServerHeader)
        const declaredLength = Number(req.headers['content-length'])
        let bodyStream: ReadableStream<Uint8Array> | null = null
        let contentLength: number | undefined
        if (hasBody && declared.locator.in === 'json-body') {
          const payload = bodyText !== undefined ? Buffer.from(bodyText, 'utf8') : bufferedBody ?? Buffer.alloc(0)
          contentLength = payload.length
          bodyStream = Readable.toWeb(Readable.from(payload)) as ReadableStream<Uint8Array>
        } else if (hasBody) {
          if (Number.isFinite(declaredLength) && declaredLength > declared.maxBody) {
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.writeHead(413)
            res.end(JSON.stringify({ ok: false, error: { code: 'zr-plugin-body-too-large' } }))
            ctx.recordRefusal(plugin, 'body-too-large')
            ctx.log?.('plugin request for %s refused locally: body-too-large (%s declared)', declared.path, req.headers['content-length'])
            return
          }
          let pumped = 0
          const gate = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              pumped += chunk.length
              if (pumped > declared.maxBody) {
                callback(new Error('zr-plugin-body-too-large'))
                return
              }
              callback(null, chunk)
            },
          })
          req.on('error', (error) => gate.destroy(error))
          gate.on('error', () => {
            if (!bodyGateFailed) bodyGateFailed = true
            bodyAbort.abort()
          })
          bodyStream = Readable.toWeb(gate) as ReadableStream<Uint8Array>
          req.pipe(gate)
          if (Number.isFinite(declaredLength) && declaredLength > 0) contentLength = declaredLength
        }
        const response = await targetRelay.pluginRequest(
          {
            plugin,
            version: declared.version,
            digest: declared.digest,
            path: forwardPathname,
            query: forwardQuery.toString(),
            method,
            ...(bodyStream !== null ? { body: bodyStream } : {}),
            ...(bodyStream !== null && requestContentType !== undefined ? { contentType: requestContentType } : {}),
            ...(bodyStream !== null && contentLength !== undefined ? { contentLength } : {}),
            ...(accept !== undefined ? { accept } : {}),
            ...(range !== undefined ? { range } : {}),
            ...(declared.headerTimeoutMs !== undefined ? { headerTimeoutMs: declared.headerTimeoutMs } : {}),
            ...(requestHeaders !== undefined ? { requestHeaders } : {}),
          },
          forwardSignal,
        )
        await streamCooperativeResponse({
          ctx,
          res,
          response,
          plugin,
          serverId: locatedServerId,
          rewriteIds: declared.rewriteIds,
          rewriteFields: declared.rewriteFields,
          responseHeaders: declared.responseHeaders,
          idMapping,
        })
      } catch (error) {
        ctx.handleHttpProxyError({
          res,
          plugin,
          error,
          bodyGateFailed,
          aborted: Boolean(controller?.signal.aborted),
        })
      } finally {
        res.off('close', onClientGone)
      }
    }
}
