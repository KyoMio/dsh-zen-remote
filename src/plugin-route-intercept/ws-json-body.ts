/**
 * Frame-level JSON-body WebSocket upgrade surrogate handler.
 */

import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { Duplex } from 'node:stream'
import { fromVirtual, isVirtual, toVirtual } from '../virtual-id.js'
import type { RelayClient } from '../relay-client.js'
import { pluginCompatFields } from '../plugin-bridge.js'
import { encodeRfc6455Frame, parseRfc6455FramesFromQueue, type Rfc6455Frame } from '../plugin-tunnel.js'
import { ChunkedByteQueue } from '../chunked-byte-queue.js'
import type { AdapterIdHit, AdapterRemoteVerdict } from '../plugin-adapter-core.js'
import {
  classifyAdapterRequest,
  evaluateAdapterDenyHook,
  evaluateAdapterResponseHook,
  locateAdapterIds,
  rewriteAdapterRequest,
} from '../plugin-adapter-core.js'
import { deepRewriteIds, extractDeclaredRequestHeaders, rewriteIdsAtFields } from './http-pipeline.js'
import { HEADER_END, WS_GUID } from './ws-pipeline.js'
import type { DeclaredUpgrade, ProxyContext } from './types.js'

export function runJsonBodyUpgrade(
  ctx: ProxyContext,
  declared: DeclaredUpgrade,
  originalHandler: unknown,
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
  peer?: unknown,
): Promise<void> {
  return (async () => {
      const plugin = declared.plugin
      const socketGone = (): boolean => socket.destroyed || !socket.writable
      const destroySocket = (): void => {
        try {
          socket.destroy()
        } catch {
        }
      }
      // The post-101 refusal channel: the handshake is OUT, so no HTTP
      // status fits anymore — the refusal is recorded and the socket dies.
      const refuseAndDie = (reason: string): void => {
        ctx.recordRefusal(plugin, reason, false)
        ctx.logRefusal('upgrade', plugin, reason)
        ctx.emitTelemetryWsRefusal(plugin, reason)
        destroySocket()
      }
      // The deny wall (the HTTP halves' current-session rule, pre-101 — the
      // answerUnbridgedSocket answer still fits here): a remote panel never
      // opens this route at all.
      if (declared.deny) {
        const current = ctx.getCurrentSession?.()
        if (current !== undefined && isVirtual(current)) {
          ctx.answerUnbridgedSocket(socket, plugin, 'route-denied')
          return
        }
      }
      if (declared.adapterDeny !== undefined) {
        const denial = evaluateAdapterDenyHook(declared.adapterDeny, {
          pathname: declared.path,
          method: req.method ?? 'GET',
          currentSessionId: ctx.getCurrentSession?.(),
        })
        if (denial !== undefined) {
          ctx.answerUnbridgedSocket(socket, plugin, denial)
          return
        }
      }
      // The two headers the handshake cannot exist without — we answer it
      // OURSELVES this time, so a missing one refuses before anything is
      // written.
      const wsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'] : undefined
      const wsVersion = typeof req.headers['sec-websocket-version'] === 'string' ? req.headers['sec-websocket-version'] : undefined
      if (wsKey === undefined || wsVersion === undefined) {
        ctx.answerUnbridgedSocket(socket, plugin, 'bad-query')
        return
      }
      // The 101 goes out NOW: the browser's onopen fires and its first frame
      // is what decides the route below. Extensions are offered to nobody —
      // not echoed here, not offered upstream (the tunnel opens with the
      // key and version alone) — so every frame stays plain text and the
      // rewrites below can never land on compressed bytes.
      try {
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Accept: ${createHash('sha1').update(wsKey + WS_GUID).digest('base64')}\r\n` +
            `\r\n`,
        )
      } catch {
        return
      }

      let localSocket: Duplex | undefined
      const startLocal = (): void => {
        if (typeof originalHandler !== 'function') {
          destroySocket()
          return
        }
        // The handler's writes arrive through the Duplex's writable side;
        // its reads come from OUR writes. The 101 head the handler produces
        // is stripped (the browser already has one) — every byte after the
        // header end is a WebSocket frame and crosses verbatim.
        const pipe = new Duplex({
          write(chunk: Buffer, _encoding, callback) {
            forwardFromLocal(chunk)
            callback()
          },
          read() {},
        })
        // net.Socket methods the handler may call that a Duplex lacks.
        const socketShaped = pipe as unknown as { setTimeout(): unknown; setNoDelay(): unknown }
        socketShaped.setTimeout = () => {}
        socketShaped.setNoDelay = () => {}
        let headerSeen = false
        let headerBuffer = Buffer.alloc(0)
        const forwardFromLocal = (chunk: Buffer): void => {
          if (socketGone()) return
          if (headerSeen) {
            socket.write(chunk)
            return
          }
          headerBuffer = Buffer.concat([headerBuffer, chunk])
          const end = headerBuffer.indexOf(HEADER_END)
          if (end === -1) return
          headerSeen = true
          const rest = headerBuffer.subarray(end + HEADER_END.length)
          headerBuffer = Buffer.alloc(0)
          if (rest.length > 0) socket.write(rest)
        }
        pipe.on('close', () => destroySocket())
        socket.on('close', () => {
          try {
            pipe.destroy()
          } catch {
          }
        })
        localSocket = pipe
        // The handler owns the exchange from here — its async body runs on
        // its own, exactly as the host would run it.
        const handler = originalHandler as (request: IncomingMessage, sock: Socket, earlyHead: Buffer, admittedPeer?: unknown) => unknown
        void Promise.resolve(
          peer !== undefined
            ? handler(req, pipe as unknown as Socket, Buffer.alloc(0), peer)
            : handler(req, pipe as unknown as Socket, Buffer.alloc(0)),
        ).catch(() => destroySocket())
      }

      let tunnelHandle: { tunnel: string; frames: AsyncIterable<Uint8Array> } | undefined
      // the server the tunnel was opened on — set together with
      // tunnelHandle, the relay every later send and the close travel.
      let tunnelServer: { serverId: string; relay: RelayClient } | undefined
      // The connection-wide real→virtual mapping the rewriteIds deep scan
      // consults: EVERY validated remote frame's ids merge in (a watch list
      // that grows mid-connection makes the later answers rewritable too —
      // the deep scan only knows the ids this exchange has carried).
      const idMapping = new Map<string, string>()
      let upstreamSeq = 0
      let upstreamBroken = false
      let teardownTunnel: () => void = () => {}
      const killExchange = (): void => {
        teardownTunnel()
        destroySocket()
      }
      const sendTextUpstream = async (frame: Rfc6455Frame, parsedJson: unknown, hits: AdapterIdHit[]): Promise<void> => {
        if (upstreamBroken || tunnelHandle === undefined || tunnelServer === undefined) return
        const rewrite = hits.length > 0
          ? rewriteAdapterRequest(declared.view, declared.path, new URLSearchParams(), parsedJson, hits, (virtualId) => fromVirtual(virtualId)!.id)
          : undefined
        const payload = rewrite?.bodyText !== undefined ? Buffer.from(rewrite.bodyText, 'utf8') : frame.payload
        const seq = upstreamSeq
        upstreamSeq += 1
        try {
          await tunnelServer.relay.pluginTunnelSend(tunnelHandle.tunnel, seq, encodeRfc6455Frame(0x1, payload, true, frame.fin))
        } catch {
          killExchange()
        }
      }
      /** The downstream river: the tunnel's byte frames → rewritten text
       * frames on the browser socket. The plugin's 101 head is stripped
       * FIRST (the browser already has ours); each text frame is rewritten
       * (adapter hook, else the cooperative rewriteIds scan) and re-framed
       * UNMASKED (server style); every other frame crosses verbatim. */
      const startDownstream = (opened: { tunnel: string; frames: AsyncIterable<Uint8Array> }, serverId: string): void => {
        void (async () => {
          const downstream = new ChunkedByteQueue()
          let headerSeen = false
          try {
            for await (const chunk of opened.frames) {
              if (socketGone()) break
              downstream.push(chunk)
              if (!headerSeen) {
                const end = downstream.indexOf(HEADER_END)
                if (end === -1) continue
                headerSeen = true
                downstream.discard(end + HEADER_END.length)
              }
              const parsed = parseRfc6455FramesFromQueue(downstream)
              if (parsed.violated) break
              for (const frame of parsed.frames) {
                if (frame.opcode !== 0x1) {
                  socket.write(frame.raw)
                  continue
                }
                let outPayload = frame.payload
                let wsMinted: string[] = []
                try {
                  const parsedJson = JSON.parse(frame.payload.toString('utf8'))
                  const responseHook = declared.adapter?.hooks.client?.response
                  let hooked = false
                  if (responseHook !== undefined) {
                    const serialized = evaluateAdapterResponseHook(responseHook, {
                      status: 200,
                      pathname: declared.path,
                      body: parsedJson,
                      virtualize: (id: string) => toVirtual(serverId, id),
                      isVirtual: (value: unknown) => isVirtual(value),
                    })
                    if (serialized !== undefined) {
                      outPayload = Buffer.from(serialized, 'utf8')
                      hooked = true
                    }
                  } else if (declared.rewriteIds) {
                    const scanned = deepRewriteIds(parsedJson, idMapping, ctx.knownRealIdsOfServer(serverId), serverId)
                    if (declared.rewriteFields !== undefined) {
                      wsMinted = rewriteIdsAtFields(scanned, declared.rewriteFields, serverId)
                    }
                    outPayload = Buffer.from(JSON.stringify(scanned), 'utf8')
                    hooked = true
                  }
                  if (!hooked) outPayload = frame.payload
                } catch {
                  wsMinted = []
                  // A frame that will not parse (or a hook that threw)
                  // crosses untouched — a rewrite is better-than-nothing,
                  // never a reason to mangle a push.
                }
                if (socketGone()) break
                // The re-frame carries the ORIGINAL frame's fin bit — a
                // fragmented push stays fragmented, a whole frame stays
                // whole.
                const written = socket.write(encodeRfc6455Frame(0x1, outPayload, false, frame.fin))
                if (wsMinted.length > 0 && ctx.onMintedVirtualIds !== undefined) {
                  try {
                    ctx.onMintedVirtualIds(wsMinted)
                  } catch {
                  }
                }
                if (!written) {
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
            }
          } catch {
          }
          if (!socketGone()) destroySocket()
        })()
      }
      /** ONE text frame through the walls. The FIRST one decides the
       * exchange's path (local pipe or remote tunnel) and the connection
       * never switches: a frame that would take the OTHER path is a
       * cross-frame mix and kills the exchange (docs/adr/0001, frame by
       * frame). The one exception is the id-LESS frame on a tunnel-bound
       * connection — better-sidebar's `{"op":"watch","threadIds":[]}`
       * unsubscribe-all carries no id and no local meaning, so it keeps
       * riding the tunnel verbatim. */
      const handleTextFrame = async (frame: Rfc6455Frame): Promise<void> => {
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(frame.payload.toString('utf8'))
        } catch {
          refuseAndDie('bad-query')
          return
        }
        let verdict: AdapterRemoteVerdict
        try {
          verdict = classifyAdapterRequest(declared.view, declared.path, new URLSearchParams(), parsedJson)
        } catch {
          refuseAndDie('bad-query')
          return
        }
        if (verdict.kind === 'mixed') {
          refuseAndDie('bad-query')
          return
        }
        const rawHits = locateAdapterIds(declared.view, declared.path, new URLSearchParams(), parsedJson)
        if (verdict.kind === 'local') {
          if (tunnelHandle !== undefined) {
            // Bound to the remote tunnel: the id-less frame stays on it, a
            // REAL local id is a cross-frame mix — never a pivot to the
            // local plugin.
            if (rawHits.length === 0) {
              await sendTextUpstream(frame, parsedJson, [])
              return
            }
            refuseAndDie('bad-query')
            killExchange()
            return
          }
          if (localSocket === undefined) {
            startLocal()
            if (localSocket === undefined) return
          }
          // The browser's frame enters the handler's READ side (push) — the
          // Duplex's write side is the handler's own answer channel.
          localSocket.push(frame.raw)
          return
        }
        // Remote. The FIRST remote frame opens the tunnel; every hit must
        // belong to THIS handshake's server. A connection already bound to
        // the local pipe never pivots to the tunnel.
        if (localSocket !== undefined) {
          refuseAndDie('bad-query')
          try {
            localSocket.destroy()
          } catch {
          }
          return
        }
        // the frame's ids name one served server, and once the tunnel
        // is open every later frame must name the tunnel's own server.
        const home = ctx.serverOfHits(verdict.hits)
        if (home === 'bad-query' || home === 'server-changed' || (tunnelServer !== undefined && home.serverId !== tunnelServer.serverId)) {
          refuseAndDie('server-changed')
          return
        }
        const serverId = home.serverId
        for (const idHit of verdict.hits) idMapping.set(fromVirtual(idHit.value)!.id, idHit.value)
        if (tunnelHandle === undefined) {
          const status = ctx.statusesOfServer(serverId).find((entry) => entry.plugin === plugin)
          if (status === undefined || !status.bridged) {
            refuseAndDie(status?.reason ?? 'not-on-server')
            return
          }
          const controller = new AbortController()
          socket.on('close', () => controller.abort())
          let opened: { tunnel: string; frames: AsyncIterable<Uint8Array> }
          const requestHeaders = extractDeclaredRequestHeaders(req.headers, declared.requestHeaders)
          try {
            ctx.log?.('opening tunnel for %s', declared.path)
            opened = await home.relay.pluginTunnelOpen(
              {
                plugin,
                version: declared.version,
                digest: declared.digest,
                ...pluginCompatFields(declared),
                path: declared.path,
                query: '',
                ...(declared.headerTimeoutMs !== undefined ? { headerTimeoutMs: declared.headerTimeoutMs } : {}),
                ...(requestHeaders !== undefined ? { requestHeaders } : {}),
                wsHeaders: { 'sec-websocket-key': wsKey, 'sec-websocket-version': wsVersion },
              },
              controller.signal,
            )
          } catch (error) {
            const rawCode = (error as { code?: unknown } | null)?.code
            refuseAndDie(typeof rawCode === 'string' && rawCode !== '' ? rawCode : 'offline')
            return
          }
          ctx.noteTunnelOpened()
          tunnelServer = home
          tunnelHandle = opened
          ctx.log?.('tunnel open for %s: %s', declared.path, opened.tunnel)
          teardownTunnel = (): void => {
            if (upstreamBroken) return
            upstreamBroken = true
            ctx.noteTunnelClosed()
            void home.relay.pluginTunnelClose(opened.tunnel).catch(() => {})
          }
          socket.on('close', teardownTunnel)
          socket.on('error', teardownTunnel)
          startDownstream(opened, serverId)
        }
        await sendTextUpstream(frame, parsedJson, verdict.hits)
      }
      const handleFrame = async (frame: Rfc6455Frame): Promise<void> => {
        // Control frames (close/ping/pong) carry no session ids and cross
        // VERBATIM on whichever path exists — the close handshake completes
        // the honest way (the plugin's reply close rides back downstream,
        // the socket-close handlers tear the tunnel down in turn). With no
        // path yet, a close just closes.
        if (frame.opcode !== 0x1 && frame.opcode !== 0x2) {
          if (localSocket !== undefined) {
            localSocket.push(frame.raw)
            return
          }
          if (tunnelHandle !== undefined && tunnelServer !== undefined && !upstreamBroken) {
            const seq = upstreamSeq
            upstreamSeq += 1
            try {
              await tunnelServer.relay.pluginTunnelSend(tunnelHandle.tunnel, seq, frame.raw)
            } catch {
              // The send died: tear the exchange down COMPLETELY — the
              // counter, the close, the browser socket (a bare broken flag
              // would leak `tunnelsCurrent` and hang the browser).
              killExchange()
            }
            return
          }
          if (frame.opcode === 0x8) killExchange()
          return
        }
        await handleTextFrame(frame)
      }
      // ---- frame intake: the early head bytes, then every socket byte ----
      // Complete frames dispatch through ONE serialized chain (the arrival
      // order is the wire order the plugin and the browser both assume); a
      // declared-oversize frame is a broken sender — refused, never awaited.
      const intake = new ChunkedByteQueue()
      if (head.length > 0) intake.push(head)
      let chain: Promise<void> = Promise.resolve()
      socket.on('data', (chunk: Buffer) => {
        if (socketGone()) return
        intake.push(chunk)
        const parsedFrames = parseRfc6455FramesFromQueue(intake)
        if (parsedFrames.violated) {
          refuseAndDie('bad-query')
          return
        }
        for (const frame of parsedFrames.frames) {
          chain = chain
            .then(() => handleFrame(frame))
            .catch(() => destroySocket())
        }
      })
    })().catch(() => {
      try {
        socket.destroy()
      } catch {
      }
    })

}
