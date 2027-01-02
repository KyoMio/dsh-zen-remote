/**
 * Cooperative v1 (query-locator) HTTP surrogate handler.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable, Transform } from 'node:stream'
import { fromVirtual, isVirtual } from '../virtual-id.js'
import { extractDeclaredRequestHeaders, streamCooperativeResponse } from './http-pipeline.js'
import type { DeclaredHit, OriginalHttpHandler, ProxyContext } from './types.js'

export function createSurrogateV1Handler(
  ctx: ProxyContext,
  surrogateV2Handler: (declared: DeclaredHit, originalHandler: OriginalHttpHandler | undefined) => OriginalHttpHandler,
  declared: DeclaredHit,
  originalHandler: OriginalHttpHandler | undefined,
): OriginalHttpHandler {
  return async (req: IncomingMessage, res: ServerResponse, peer?: unknown): Promise<void> => {
      const passthrough = (): Promise<void> => ctx.passthroughOr404(originalHandler, req, res, peer)
      if (!ctx.isInstalled() || ctx.isLoopbackBypass(req)) {
        await passthrough()
        return
      }
      // a v2 locator (path-segment / json-body) runs the adapter-core
      // pipeline in its own half — the query locator keeps THIS code path
      // verbatim. The dispatch sits after the installed check, so the v2
      // half never runs chained-over either.
      if (declared.locator.in !== 'query') {
        await surrogateV2Handler(declared, originalHandler)(req, res, peer)
        return
      }
      // ONE parse of the query (the session parameter's home — `match` only
      // ever saw the pathname): everything below reads THIS parse. The
      // parameter NAME is the effective locator's (the 2.1 sessionParam for
      // a route that declared no locator — the same value routeLocatorOf
      // reads back out).
      let requestUrl: URL
      try {
        requestUrl = new URL(req.url ?? '/', 'http://local')
      } catch {
        ctx.answerUnbridged(res, declared.plugin, 'bad-query')
        return
      }
      const searchParams = requestUrl.searchParams
      const values = searchParams.getAll(declared.locator.name)
      // The parameter appearing MORE than once is a shape violation the
      // bridge refuses (bad-query) — never a passthrough, and never a
      // forward of whichever duplicate a parser happens to keep. Its TOTAL
      // absence, though, is the LOCAL route's business (a whole-machine
      // route may simply not take one).
      if (values.length > 1) {
        ctx.answerUnbridged(res, declared.plugin, 'bad-query')
        return
      }
      const value = values.length === 1 ? values[0] : undefined
      // a `deny: true` route refuses a REMOTE context outright — the
      // request locating a virtual id, or the browser's CURRENT session
      // being one ('s signal; requests like open.external carry no id of
      // their own). The uniform 503 with the route's own reason: the local
      // handler is never reached, and the forward path below is unreachable
      // for this route. A local session's request without a virtual id falls
      // through — `deny` must not touch local behavior.
      if (declared.deny) {
        const current = ctx.getCurrentSession?.()
        if ((current !== undefined && isVirtual(current)) || (value !== undefined && value.startsWith('zr~'))) {
          ctx.answerUnbridged(res, declared.plugin, 'route-denied')
          return
        }
      }
      // A LOCAL id (or none at all): the original route's business — its
      // handler runs exactly as if we were never here.
      if (value === undefined || value === '' || !value.startsWith('zr~')) {
        await passthrough()
        return
      }
      const parts = fromVirtual(value)
      if (parts === undefined || parts.id === '') {
        ctx.answerUnbridged(res, declared.plugin, 'bad-query')
        return
      }
      const targetRelay = ctx.relayOfServer(parts.serverId)
      if (targetRelay === undefined) {
        ctx.answerUnbridged(res, declared.plugin, 'server-changed')
        return
      }
      // the method must be one the route declared — the write surface
      // is exactly as explicit as the read one was in 2.1, and an undeclared
      // method never reaches the local plugin OR the relay.
      const method = req.method ?? 'GET'
      if (!declared.methods.includes(method)) {
        ctx.answerUnbridged(res, declared.plugin, 'method-not-bridged')
        return
      }
      // the body gate, BEFORE a byte moves — a declared
      // Content-Length past the route's `maxBody` is refused locally (the
      // relay would refuse it at the streaming count anyway; refusing here
      // saves the round-trip and keeps the plugin out of it entirely).
      const hasBody = method !== 'GET' && method !== 'HEAD'
      const declaredLength = Number(req.headers['content-length'])
      if (hasBody && Number.isFinite(declaredLength) && declaredLength > declared.maxBody) {
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.writeHead(413)
        res.end(JSON.stringify({ ok: false, error: { code: 'zr-plugin-body-too-large' } }))
        ctx.recordRefusal(declared.plugin, 'body-too-large')
        ctx.log?.('plugin request for %s refused locally: body-too-large (%s declared)', declared.path, req.headers['content-length'])
        return
      }
      const status = ctx.statusesOfServer(parts.serverId).find((entry) => entry.plugin === declared.plugin)
      if (status === undefined || !status.bridged) {
        ctx.answerUnbridged(res, declared.plugin, status?.reason ?? 'not-on-server')
        return
      }
      ctx.incForwarded()
      // Logged HERE, after the virtual-id gate : a local panel
      // polling its route every second must not log a line a second — the
      // bridge only speaks when a request actually leaves for the relay (or
      // is refused below, which answerUnbridged logs).
      ctx.debug?.('plugin route %s forwards for %s', declared.path, declared.plugin)
      // The session id rides the CHECKED parse, restored to its ORIGINAL
      // form, re-serialized once — what was judged is what is forwarded.
      searchParams.set(declared.locator.name, parts.id)
      // the request's own real→virtual pair — the READ-ONLY mapping a
      // rewriteIds route's answer scan consults (`zr~` carries the real id
      // inside, so the ids this very request named are exactly the ones the
      // answer may hand back). the scan consults ONE more source
      // beside this mapping — the known-real-session inventory, read live at
      // the answer (never copied here) and consumed read-only; nothing here
      // writes any session table.
      const idMapping: ReadonlyMap<string, string> = new Map([[parts.id, value]])
      const controller = new AbortController()
      // The counting gate's failure has its OWN abort signal (, the
      // mirror of the relay route's bodyGateError): tripping the gate is a
      // LOCAL verdict — it must tear the relay round-trip down AND be
      // readable in the catch below without depending on the error MESSAGE
      // surviving undici's fetch rejection. It also tells the relay client
      // (through the aborted signal) that this is a caller abort, never a
      // transport death.
      let bodyGateFailed = false
      const bodyAbort = new AbortController()
      const forwardSignal = AbortSignal.any([controller.signal, bodyAbort.signal])
      const onClientGone = (): void => {
        if (!res.writableEnded) controller.abort()
      }
      res.on('close', onClientGone)
      try {
        const accept = typeof req.headers.accept === 'string' ? req.headers.accept : undefined
        const range = typeof req.headers.range === 'string' ? req.headers.range : undefined
        const requestContentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined
        const requestHeaders = extractDeclaredRequestHeaders(req.headers, declared.requestHeaders)
        // the request body streams through a counting Transform —
        // node's pipe owns the backpressure, and the route's `maxBody` is
        // enforced ON THE STREAM for a chunked body (no Content-Length for
        // the pre-check above to read). Past the cap the gate errors, which
        // aborts the relay round-trip mid-flight and answers the local 413
        // below (the browser's headers are not out — nothing ever started).
        let bodyStream: ReadableStream<Uint8Array> | null = null
        if (hasBody) {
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
          // The fetch body must be a WEB ReadableStream (undici's contract);
          // Readable.toWeb adapts the counting gate, preserving backpressure.
          bodyStream = Readable.toWeb(gate) as ReadableStream<Uint8Array>
          req.pipe(gate)
        }
        const response = await targetRelay.pluginRequest(
          {
            plugin: declared.plugin,
            version: declared.version,
            digest: declared.digest,
            // A prefix route  forwards its FULL matched pathname —
            // the declared base alone would lose the variable tail; an
            // exact route's pathname IS the declared path, the bytes that
            // always travelled.
            path: declared.prefix ? requestUrl.pathname : declared.path,
            query: searchParams.toString(),
            method,
            ...(hasBody ? { body: bodyStream } : {}),
            ...(hasBody && requestContentType !== undefined ? { contentType: requestContentType } : {}),
            ...(hasBody && Number.isFinite(declaredLength) && declaredLength > 0 ? { contentLength: declaredLength } : {}),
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
          plugin: declared.plugin,
          serverId: parts.serverId,
          rewriteIds: declared.rewriteIds,
          rewriteFields: declared.rewriteFields,
          responseHeaders: declared.responseHeaders,
          idMapping,
        })
      } catch (error) {
        ctx.handleHttpProxyError({
          res,
          plugin: declared.plugin,
          error,
          bodyGateFailed,
          aborted: controller.signal.aborted,
        })
      } finally {
        res.off('close', onClientGone)
      }
    }
}
