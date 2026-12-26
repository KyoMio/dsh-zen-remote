/**
 * Cooperative WebSocket upgrade surrogate handler (query-locator + v2 dispatch).
 */

import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { fromVirtual, isVirtual } from '../virtual-id.js'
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
        if (declared.locator.in !== 'query') {
          await runJsonBodyUpgrade(ctx, declared, originalHandler, req, socket, head, peer)
          return
        }
      const socketGone = (): boolean => socket.destroyed || !socket.writable
      const passthrough = (): void => {
        callOriginalUpgrade()
      }
      try {
        let searchParams: URLSearchParams
        try {
          searchParams = new URL(req.url ?? '/', 'http://local').searchParams
        } catch {
          ctx.answerUnbridgedSocket(socket, declared.plugin, 'bad-query')
          return
        }
        const values = searchParams.getAll(declared.sessionParam)
        if (values.length > 1) {
          ctx.answerUnbridgedSocket(socket, declared.plugin, 'bad-query')
          return
        }
        const value = values.length === 1 ? values[0] : undefined
        // the deny wall on the tunnel — the HTTP surrogate's rule
        // verbatim. A remote context (the request's own virtual id, or the
        // browser's reported current session) never opens a byte tunnel into
        // a route declared `deny: true`; a local session's upgrade passes
        // through untouched.
        if (declared.deny) {
          const current = ctx.getCurrentSession?.()
          if ((current !== undefined && isVirtual(current)) || (value !== undefined && value.startsWith('zr~'))) {
            ctx.answerUnbridgedSocket(socket, declared.plugin, 'route-denied')
            return
          }
        }
        // A LOCAL session (or no parameter at all): the original upgrade
        // handler's business, the head bytes untouched.
        if (value === undefined || value === '' || !value.startsWith('zr~')) {
          passthrough()
          return
        }
        const parts = fromVirtual(value)
        if (parts === undefined || parts.id === '') {
          ctx.answerUnbridgedSocket(socket, declared.plugin, 'bad-query')
          return
        }
        const tunnelRelay = ctx.relayOfServer(parts.serverId)
        if (tunnelRelay === undefined) {
          ctx.answerUnbridgedSocket(socket, declared.plugin, 'server-changed')
          return
        }
        // The  bridge verdict, the SAME wall the HTTP surrogate raises:
        // the tunnel opens only for a plugin bridged RIGHT NOW — an absent
        // or unbridged status refuses with its own reason, and the local
        // plugin handler is never reached.
        const bridgeStatus = ctx.statusesOfServer(parts.serverId).find((entry) => entry.plugin === declared.plugin)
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
        const query = new URLSearchParams(searchParams)
        query.set(declared.sessionParam, parts.id)
        let tunnel: { tunnel: string; frames: AsyncIterable<Uint8Array> }
        try {
          ctx.log?.('opening tunnel for %s', declared.path)
          tunnel = await tunnelRelay.pluginTunnelOpen(
            {
              plugin: declared.plugin,
              version: declared.version,
              digest: declared.digest,
              ...(declared.adapterCompat === true ? { adapterCompat: true } : {}),
              ...(declared.routeTableDigest !== undefined ? { routeTableDigest: declared.routeTableDigest } : {}),
              ...(declared.surfaceDigest !== undefined ? { surfaceDigest: declared.surfaceDigest } : {}),
              ...(declared.backendDigest !== undefined ? { backendDigest: declared.backendDigest } : {}),
              path: declared.path,
              query: query.toString(),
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
