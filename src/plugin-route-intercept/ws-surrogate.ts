/**
 * Cooperative WebSocket upgrade surrogate handler (query-locator + v2 dispatch).
 */

import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { locateServerTarget } from '../plugin-adapter-core.js'
import { pluginCompatFields } from '../plugin-bridge.js'
import { fromVirtual, isVirtual } from '../virtual-id.js'
import { extractDeclaredRequestHeaders } from './http-pipeline.js'
import { runJsonBodyUpgrade } from './ws-json-body.js'
import type { DeclaredUpgrade, ProxyContext } from './types.js'

export function createSurrogateUpgradeHandler(
  ctx: ProxyContext,
  declared: DeclaredUpgrade,
  originalHandler: unknown,
) {
  return (req: IncomingMessage, socket: Socket, head: Buffer, peer?: unknown): void => {
      const callOriginalUpgrade = (): void => {
        if (typeof originalHandler === 'function') {
          const fn = originalHandler as (
            request: IncomingMessage,
            sock: Socket,
            earlyHead: Buffer,
            admittedPeer?: unknown,
          ) => unknown
          if (peer !== undefined) fn(req, socket, head, peer)
          else fn(req, socket, head)
          return
        }
        try { socket.destroy() } catch {}
      }
      // The host never awaits an upgrade handler — the async body runs on
      // its own and every failure path owns the socket's teardown.
      void (async () => {
        if (!ctx.isInstalled() || ctx.isLoopbackBypass(req)) {
          callOriginalUpgrade()
          return
        }
        ctx.log?.('upgrade entered for %s', declared.path)
        // a json-body upgrade's ids ride the POST-HANDSHAKE frames —
        // there is no session query parameter for the byte-tunnel half below
        // to read, so the frame-level half owns the whole exchange.
        if (declared.locator.in === 'json-body') {
          await runJsonBodyUpgrade(ctx, declared, originalHandler, req, socket, head, peer)
          return
        }
      const socketGone = (): boolean => socket.destroyed || !socket.writable
      const passthrough = (): void => {
        callOriginalUpgrade()
      }
      try {
        if (declared.adapterDeny !== undefined) {
          let denial: string | undefined
          try {
            denial = declared.adapterDeny({
              pathname: declared.path,
              method: req.method ?? 'GET',
              currentSessionId: ctx.getCurrentSession?.(),
            })
          } catch {
            ctx.answerUnbridgedSocket(socket, declared.plugin, 'internal')
            return
          }
          if (denial !== undefined) {
            ctx.answerUnbridgedSocket(socket, declared.plugin, denial)
            return
          }
        }
        let searchParams: URLSearchParams
        try {
          searchParams = new URL(req.url ?? '/', 'http://local').searchParams
        } catch {
          ctx.answerUnbridgedSocket(socket, declared.plugin, 'bad-query')
          return
        }
        let targetServerId: string
        const query = new URLSearchParams(searchParams)
        if (declared.locator.in === 'server') {
          const target = locateServerTarget(declared.locator, searchParams, req.headers)
          if (declared.deny) {
            const current = ctx.getCurrentSession?.()
            if ((current !== undefined && isVirtual(current)) || target.kind !== 'local') {
              ctx.answerUnbridgedSocket(socket, declared.plugin, 'route-denied')
              return
            }
          }
          if (target.kind === 'local') {
            passthrough()
            return
          }
          if (target.kind === 'invalid') {
            ctx.answerUnbridgedSocket(socket, declared.plugin, 'bad-query')
            return
          }
          targetServerId = target.serverId
          if (declared.locator.from === 'query') query.delete(declared.locator.name)
        } else {
          const paramName = declared.locator.in === 'query' ? declared.locator.name : declared.sessionParam
          const values = searchParams.getAll(paramName)
          if (values.length > 1) {
            ctx.answerUnbridgedSocket(socket, declared.plugin, 'bad-query')
            return
          }
          const value = values.length === 1 ? values[0] : undefined
          if (declared.deny) {
            const current = ctx.getCurrentSession?.()
            if ((current !== undefined && isVirtual(current)) || (value !== undefined && value.startsWith('zr~'))) {
              ctx.answerUnbridgedSocket(socket, declared.plugin, 'route-denied')
              return
            }
          }
          if (value === undefined || value === '' || !value.startsWith('zr~')) {
            passthrough()
            return
          }
          const parts = fromVirtual(value)
          if (parts === undefined || parts.id === '') {
            ctx.answerUnbridgedSocket(socket, declared.plugin, 'bad-query')
            return
          }
          targetServerId = parts.serverId
          query.set(paramName, parts.id)
        }
        const tunnelRelay = ctx.relayOfServer(targetServerId)
        if (tunnelRelay === undefined) {
          ctx.answerUnbridgedSocket(socket, declared.plugin, 'server-changed')
          return
        }
        const bridgeStatus = ctx.statusesOfServer(targetServerId).find((entry) => entry.plugin === declared.plugin)
        if (bridgeStatus === undefined || !bridgeStatus.bridged) {
          ctx.answerUnbridgedSocket(socket, declared.plugin, bridgeStatus?.reason ?? 'not-on-server')
          return
        }
        const controller = new AbortController()
        socket.on('close', () => controller.abort())
        const wsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'] : undefined
        const wsVersion = typeof req.headers['sec-websocket-version'] === 'string' ? req.headers['sec-websocket-version'] : undefined
        if (wsKey === undefined || wsVersion === undefined) {
          ctx.answerUnbridgedSocket(socket, declared.plugin, 'bad-query')
          return
        }
        const protocol = typeof req.headers['sec-websocket-protocol'] === 'string' ? req.headers['sec-websocket-protocol'] : undefined
        const extensions = typeof req.headers['sec-websocket-extensions'] === 'string' ? req.headers['sec-websocket-extensions'] : undefined
        const excludedServerHeader =
          declared.locator.in === 'server' && declared.locator.from === 'header'
            ? declared.locator.name
            : undefined
        const requestHeaders = extractDeclaredRequestHeaders(req.headers, declared.requestHeaders, excludedServerHeader)
        let tunnel: { tunnel: string; frames: AsyncIterable<Uint8Array> }
        try {
          ctx.log?.('opening tunnel for %s', declared.path)
          tunnel = await tunnelRelay.pluginTunnelOpen(
            {
              plugin: declared.plugin,
              version: declared.version,
              digest: declared.digest,
              ...pluginCompatFields(declared),
              path: declared.path,
              query: query.toString(),
              ...(declared.headerTimeoutMs !== undefined ? { headerTimeoutMs: declared.headerTimeoutMs } : {}),
              ...(requestHeaders !== undefined ? { requestHeaders } : {}),
              wsHeaders: {
                'sec-websocket-key': wsKey,
                'sec-websocket-version': wsVersion,
                ...(protocol !== undefined ? { 'sec-websocket-protocol': protocol } : {}),
                ...(extensions !== undefined ? { 'sec-websocket-extensions': extensions } : {}),
              },
              ...(head.length > 0 ? { head: head.toString('base64') } : {}),
            },
            controller.signal,
          )
        } catch (error) {
          // The relay refused the open (unbridged walls arrive with their
          // code in the error). The browser's handshake never completes.
          const rawCode = (error as { code?: unknown } | null)?.code
          const code = typeof rawCode === 'string' && rawCode !== '' ? rawCode : 'offline'
          ctx.answerUnbridgedSocket(socket, declared.plugin, code)
          return
        }
        ctx.noteTunnelOpened()
        ctx.log?.('tunnel open for %s: %s', declared.path, tunnel.tunnel)
        void (async () => {
          try {
            for await (const chunk of tunnel.frames) {
              if (socketGone()) break
              if (!socket.write(chunk)) {
                // Real backpressure: the NEXT frame is not pulled until the
                // browser socket drained — the tunnel's server half pauses
                // its upstream read in turn (the same discipline the NDJSON
                // streams run).
                await new Promise<void>((resolve) => {
                  const settled = (): void => {
                    socket.off('drain', settled)
                    socket.off('close', settled)
                    resolve()
                  }
                  socket.once('drain', settled)
                  socket.once('close', settled)
                })
                if (socketGone()) break
              }
            }
          } catch {
            // The tunnel died (transport or server-side failure) — the
            // browser socket follows, below.
          }
          // Upstream is over: the browser's WebSocket ends here. A WebSocket
          // close frame cannot be synthesized (this is a byte tunnel — the
          // upstream's own close bytes, when the plugin sent any, already
          // travelled as data), so the socket is cut the honest way.
          if (!socketGone()) socket.destroy()
        })()
        let sendSeq = 0
        let upstreamBroken = false
        let pending = Promise.resolve()
        socket.on('data', (chunk: Buffer) => {
          let offset = 0
          while (offset < chunk.length) {
            const part = chunk.subarray(offset, Math.min(offset + 65536, chunk.length))
            offset += part.length
            const bytes = new Uint8Array(part)
            const seq = sendSeq
            sendSeq += 1
            pending = pending.then(async () => {
              if (upstreamBroken) return
              try {
                await tunnelRelay.pluginTunnelSend(tunnel.tunnel, seq, bytes, controller.signal)
              } catch {
                upstreamBroken = true
              }
            })
          }
        })
        const teardownTunnel = (): void => {
          upstreamBroken = true
          ctx.noteTunnelClosed()
          void tunnelRelay.pluginTunnelClose(tunnel.tunnel).catch(() => {})
        }
        socket.on('close', teardownTunnel)
        socket.on('error', teardownTunnel)
        } catch {
          try {
            socket.destroy()
          } catch {
          }
        }
      })().catch(() => {
        try {
          socket.destroy()
        } catch {
        }
      })
      void originalHandler
    }
}
