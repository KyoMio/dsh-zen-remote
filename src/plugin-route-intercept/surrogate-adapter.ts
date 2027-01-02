/**
 * Non-cooperative adapter HTTP surrogate handler.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { PassThrough, Readable, Transform } from 'node:stream'
import { fromVirtual, isVirtual, toVirtual } from '../virtual-id.js'
import type {
  AdapterRemoteVerdict,
  AdapterRewrite,
  NormalizedAdapter,
  NormalizedAdapterRoute,
} from '../plugin-adapter-core.js'
import {
  ADAPTER_RESPONSE_HEADER_ALLOWLIST,
  AdapterMultiValueQueryError,
  MAX_ADAPTER_RESPONSE_BUFFER_BYTES,
  classifyAdapterRequest,
  evaluateAdapterDenyHook,
  evaluateAdapterRequestHook,
  evaluateAdapterResponseHook,
  locateServerTarget,
  rewriteAdapterRequest,
} from '../plugin-adapter-core.js'
import type { RelayClient } from '../relay-client.js'
import { pluginCompatFields } from '../plugin-bridge.js'
import { pumpResponse, writeChunksWithBackpressure } from './http-pipeline.js'
import type { OriginalHttpHandler, ProxyContext } from './types.js'

export function createAdapterSurrogateHandler(
  ctx: ProxyContext,
  adapter: NormalizedAdapter,
  route: NormalizedAdapterRoute,
  originalHandler: OriginalHttpHandler | undefined,
): OriginalHttpHandler {
  return async (req: IncomingMessage, res: ServerResponse, peer?: unknown): Promise<void> => {
      const plugin = adapter.plugin
      // The local passthrough. A body-locating route has ALREADY consumed
      // the request body by the time this runs, so the replay hands the
      // buffered bytes back behind the original request's metadata — the
      // shape a local handler actually reads (method/url/headers/pipe).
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
      if (!ctx.isInstalled() || ctx.isLoopbackBypass(req)) {
        await passthrough()
        return
      }
      let controller: AbortController | undefined
      const onClientGone = (): void => {
        if (controller !== undefined && !res.writableEnded) controller.abort()
      }
      res.on('close', onClientGone)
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

        //  r4: the browser wrapper's per-request truth, SCOPED. The
        // deny hooks' `currentSessionId` is the backend's LAST REPORT —
        // shared process-wide and up to a second stale across a session
        // switch — so the first uncached clue load after switching back to
        // a local session would be refused off the previous window's remote
        // value (the r2 verdict's finding). The page knows its own truth in
        // the same frame the attribute flips and annotates its clue calls
        // with `x-zen-remote-panel-session: local`; read it HERE, strip it
        // so the annotation never reaches the local plugin (the passthrough
        // replays the request's own headers), and pass it to the hooks as
        // `panelHint` — but ONLY the clue surface's hooks read it: every
        // other hook judges by the report alone, so the hint can never
        // weaken a non-clue refusal (the r3 finding).
        const panelHint = typeof req.headers['x-zen-remote-panel-session'] === 'string' ? req.headers['x-zen-remote-panel-session'] : undefined
        delete req.headers['x-zen-remote-panel-session']

        // The route's deny hook runs BEFORE any id locating: a request the
        // adapter refuses on path grounds (better-sidebar's open.external
        // from a remote panel, the side-chat methods) answers here — these
        // requests often carry NO session field, so the classify below
        // would otherwise read them as local and let them through.
        //  r4: the report rides UNMODIFIED — the annotation never
        // blanks it (the r3 regression blanked it for every hook, letting
        // an annotated open.external pass as "no remote panel"). The hint
        // rides along as its own field; whether it counts is EACH HOOK's
        // decision — only better-sidebar's clue surface reads it.
        if (route.deny !== undefined) {
          const denial = evaluateAdapterDenyHook(route.deny, { pathname, method, currentSessionId: ctx.getCurrentSession?.(), ...(panelHint !== undefined ? { panelHint } : {}) })
          if (denial !== undefined) {
            ctx.answerUnbridged(res, plugin, denial)
            return
          }
        }

        let bufferedBody: Buffer | undefined
        let parsedBody: unknown
        let bodyGiven = false
        let serverId: string
        let targetRelay: RelayClient
        let rewrite: AdapterRewrite

        if (route.locator.in === 'server') {
          const target = locateServerTarget(route.locator, searchParams, req.headers)
          if (target.kind === 'local') {
            await passthrough()
            return
          }
          if (target.kind === 'invalid') {
            ctx.answerUnbridged(res, plugin, 'bad-query')
            return
          }
          if (!route.methods.includes(method)) {
            ctx.answerUnbridged(res, plugin, 'method-not-bridged')
            return
          }
          const relay = ctx.relayOfServer(target.serverId)
          if (relay === undefined) {
            ctx.answerUnbridged(res, plugin, 'server-changed')
            return
          }
          serverId = target.serverId
          targetRelay = relay
          const status = ctx.statusesOfServer(serverId).find((entry) => entry.plugin === plugin)
          if (status === undefined || !status.bridged) {
            ctx.answerUnbridged(res, plugin, status?.reason ?? 'not-on-server')
            return
          }
          const rewrittenQuery = new URLSearchParams(searchParams)
          if (route.locator.from === 'query') rewrittenQuery.delete(route.locator.name)
          rewrite = { pathname, query: rewrittenQuery, bodyText: undefined }
        } else {
          // A body-locating route buffers the request body up front (bounded
          // by the route's own maxBody — the cooperative 413 shape, answered
          // locally, the plugin never reached). Any other locator's body
          // streams through the cooperative counting gate below.
          if (hasBody && route.locator.in === 'json-body') {
            const chunks: Buffer[] = []
            let size = 0
            let over = false
            for await (const chunk of req) {
              size += (chunk as Buffer).length
              if (size > route.maxBody) {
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
              return
            }
            bufferedBody = Buffer.concat(chunks)
          }
          // A present body must be a JSON object when the route locates in
          // the body: a remote request with a corrupted body refuses rather
          // than falling through to the local plugin.
          if (hasBody && route.locator.in === 'json-body' && bufferedBody !== undefined && bufferedBody.length > 0) {
            try {
              parsedBody = JSON.parse(bufferedBody.toString('utf8'))
              bodyGiven = true
            } catch {
              ctx.answerUnbridged(res, plugin, 'bad-query')
              return
            }
          }

          // The remote/local verdict on the ids as they arrived. A duplicated
          // query id refuses rather than silently collapsing ( review).
          let verdict: AdapterRemoteVerdict
          try {
            verdict = classifyAdapterRequest(route, pathname, searchParams, bodyGiven ? parsedBody : undefined)
          } catch (error) {
            if (error instanceof AdapterMultiValueQueryError) {
              ctx.answerUnbridged(res, plugin, 'bad-query')
              return
            }
            throw error
          }
          if (verdict.kind === 'local') {
            await passthrough(bufferedBody)
            return
          }
          if (verdict.kind === 'mixed') {
            ctx.answerUnbridged(res, plugin, 'bad-query')
            return
          }
          if (!route.methods.includes(method)) {
            ctx.answerUnbridged(res, plugin, 'method-not-bridged')
            return
          }
          const home = ctx.serverOfHits(verdict.hits)
          if (home === 'bad-query' || home === 'server-changed') {
            ctx.answerUnbridged(res, plugin, home)
            return
          }
          serverId = home.serverId
          targetRelay = home.relay
          const status = ctx.statusesOfServer(serverId).find((entry) => entry.plugin === plugin)
          if (status === undefined || !status.bridged) {
            ctx.answerUnbridged(res, plugin, status?.reason ?? 'not-on-server')
            return
          }

          rewrite = rewriteAdapterRequest(route, pathname, searchParams, bodyGiven ? parsedBody : undefined, verdict.hits, (virtualId) => fromVirtual(virtualId)!.id)
        }
        // The client hook: refuse, or replace the parsed body wholesale.
        // The hook sees the REWRITTEN body — the ids are already real (the
        // design's order: locate → rewrite → hook → forward). an
        // allow verdict may also name this forward's header-wait override
        // (selection.translate outlives the plain 15 s budget) — a per-call
        // performance fact, never wire shape, so it rides the verdict and
        // not the route table.
        let hookHeaderTimeoutMs: number | undefined
        const hook = adapter.hooks.client?.request
        if (hook !== undefined) {
          const hookedBody = bodyGiven && rewrite.bodyText !== undefined ? JSON.parse(rewrite.bodyText) : bodyGiven ? parsedBody : undefined
          const hookVerdict = evaluateAdapterRequestHook(hook, { method, pathname, route, query: rewrite.query, body: hookedBody })
          if (!hookVerdict.allow) {
            ctx.answerUnbridged(res, plugin, hookVerdict.reason)
            return
          }
          if (hookedBody !== undefined && hookVerdict.bodyText !== undefined) {
            rewrite.bodyText = hookVerdict.bodyText
          }
          if (hookVerdict.query !== undefined) {
            rewrite.query = hookVerdict.query
          }
          if (hookVerdict.headerTimeoutMs !== undefined) {
            hookHeaderTimeoutMs = hookVerdict.headerTimeoutMs
          }
        }

        controller = new AbortController()
        ctx.incAdapterForwarded()
        const accept = typeof req.headers.accept === 'string' ? req.headers.accept : undefined
        const range = typeof req.headers.range === 'string' ? req.headers.range : undefined
        const requestContentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined
        let bodyStream: ReadableStream<Uint8Array> | null = null
        let contentLength: number | undefined
        if (hasBody && route.locator.in === 'json-body') {
          const payload = rewrite.bodyText !== undefined ? Buffer.from(rewrite.bodyText, 'utf8') : bufferedBody ?? Buffer.alloc(0)
          contentLength = payload.length
          bodyStream = Readable.toWeb(Readable.from(payload)) as ReadableStream<Uint8Array>
        } else if (hasBody) {
          let pumped = 0
          const gate = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              pumped += chunk.length
              if (pumped > route.maxBody) {
                callback(new Error('zr-plugin-body-too-large'))
                return
              }
              callback(null, chunk)
            },
          })
          gate.on('error', () => controller?.abort())
          bodyStream = Readable.toWeb(gate) as ReadableStream<Uint8Array>
          req.pipe(gate)
        }
        const response = await targetRelay.pluginRequest(
          {
            plugin,
            version: adapter.declaration.version,
            digest: adapter.digest,
            ...pluginCompatFields(adapter.declaration),
            path: rewrite.pathname,
            query: rewrite.query.toString(),
            method,
            ...(bodyStream !== null ? { body: bodyStream } : {}),
            ...(bodyStream !== null && requestContentType !== undefined ? { contentType: requestContentType } : {}),
            ...(bodyStream !== null && contentLength !== undefined ? { contentLength } : {}),
            ...(accept !== undefined ? { accept } : {}),
            ...(range !== undefined ? { range } : {}),
            ...(hookHeaderTimeoutMs !== undefined ? { headerTimeoutMs: hookHeaderTimeoutMs } : {}),
          },
          controller.signal,
        )
        const refusal = response.headers.get('x-zen-remote-error')
        if (refusal !== null) {
          await response.body?.cancel().catch(() => {})
          ctx.answerUnbridged(res, plugin, refusal)
          return
        }
        const contentType = response.headers.get('content-type')
        const responseLength = response.headers.get('content-length')
        const cacheControl = response.headers.get('cache-control')
        // The adapter header allowlist : beyond the three cooperative
        // headers, the answers adapters carry may need their own — the HTML
        // preview's CSP sandbox, download dispositions, range headers. The
        // plugin wrote them; the browser needs them.
        const allowlistedHeaders = ADAPTER_RESPONSE_HEADER_ALLOWLIST.flatMap((name) => {
          const value = response.headers.get(name)
          return value !== null ? [{ [name]: value }] : []
        })
        const responseHook = adapter.hooks.client?.response
        const rewriteCandidate = responseHook !== undefined && !route.stream && contentType !== null && contentType.includes('application/json')
        if (!rewriteCandidate) {
          res.writeHead(response.status, {
            ...(contentType !== null ? { 'content-type': contentType } : {}),
            ...(responseLength !== null ? { 'content-length': responseLength } : {}),
            ...(cacheControl !== null ? { 'cache-control': cacheControl } : {}),
            ...Object.assign({}, ...allowlistedHeaders),
          })
          const reader = response.body?.getReader()
          if (reader !== undefined) await pumpResponse(res, reader)
          res.end()
          return
        }
        const reader = response.body!.getReader()
        const chunks: Buffer[] = []
        let size = 0
        let overflow = false
        while (true) {
          if (res.destroyed) {
            await reader.cancel().catch(() => {})
            return
          }
          const { done, value } = await reader.read()
          if (done) break
          size += value.length
          // The over-cap chunk ITSELF is body content — it lands in the
          // passthrough buffer too; only the REWRITE is cancelled.
          chunks.push(Buffer.from(value))
          if (size > MAX_ADAPTER_RESPONSE_BUFFER_BYTES) {
            overflow = true
            break
          }
        }
        if (res.destroyed) {
          await reader.cancel().catch(() => {})
          return
        }
        if (overflow) {
          ctx.incAdapterResponsePassthroughs()
          res.writeHead(response.status, {
            ...(contentType !== null ? { 'content-type': contentType } : {}),
            ...(responseLength !== null ? { 'content-length': responseLength } : {}),
            ...(cacheControl !== null ? { 'cache-control': cacheControl } : {}),
            ...Object.assign({}, ...allowlistedHeaders),
          })
          if (await writeChunksWithBackpressure(res, chunks)) {
            await pumpResponse(res, reader)
            if (!res.destroyed) res.end()
          } else {
            await reader.cancel().catch(() => {})
          }
          return
        }
        const text = Buffer.concat(chunks).toString('utf8')
        let parsedResponse: unknown
        let parseOk = true
        try {
          parsedResponse = JSON.parse(text)
        } catch {
          parseOk = false
        }
        // every id the hook virtualizes is a row the browser is
        // about to learn of (sidechat.start's childId) — collected here,
        // reported only once the hook's answer is what the browser gets.
        const minted = new Set<string>()
        const serializedBody = parseOk
          ? evaluateAdapterResponseHook(responseHook, {
              status: response.status,
              pathname,
              body: parsedResponse,
              virtualize: (id: string) => {
                const virtualId = toVirtual(serverId, id)
                if (isVirtual(virtualId)) minted.add(virtualId)
                return virtualId
              },
              isVirtual: (value: unknown) => isVirtual(value),
            })
          : undefined
        if (serializedBody === undefined) {
          ctx.incAdapterResponsePassthroughs()
          const passthroughBody = Buffer.from(text, 'utf8')
          res.writeHead(response.status, {
            ...(contentType !== null ? { 'content-type': contentType } : {}),
            ...(cacheControl !== null ? { 'cache-control': cacheControl } : {}),
            ...Object.assign({}, ...allowlistedHeaders),
            'content-length': String(passthroughBody.length),
          })
          res.end(passthroughBody)
          return
        }
        ctx.incAdapterResponseRewrites()
        const outBody = Buffer.from(serializedBody, 'utf8')
        res.writeHead(response.status, {
          ...(contentType !== null ? { 'content-type': contentType } : {}),
          ...(cacheControl !== null ? { 'cache-control': cacheControl } : {}),
          ...Object.assign({}, ...allowlistedHeaders),
          'content-length': String(outBody.length),
        })
        res.end(outBody)
        if (minted.size > 0 && ctx.onMintedVirtualIds !== undefined) {
          try {
            ctx.onMintedVirtualIds([...minted])
          } catch {
            // Sidebar bookkeeping — never a reason to fail an answer the
            // browser already has.
          }
        }
      } catch (error) {
        if (controller?.signal.aborted || res.destroyed || res.headersSent) {
          try {
            res.destroy()
          } catch {
          }
          return
        }
        const code = typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : 'offline'
        ctx.answerUnbridged(res, plugin, code === 'aborted' ? 'offline' : code)
      } finally {
        res.off('close', onClientGone)
      }
    }

  /** The wrapped match: original verdict first, then the adapter routes
   * ( — BEFORE the declaration lookup: the adapter's registry entry
   * IS a declaration, and the cooperative surrogate's query-sessionParam
   * logic is not how an adapter request is judged), then the declaration
   * lookup — exact paths plus  a declared prefix route's full
   * match. An undeclared pathname returns whatever the original match
   * answered, untouched. */
}
