/**
 * Shared WebSocket upgrade takeover base: handshake accept generation,
 * socket teardown, refusal reporting, and tracked tunnel lifecycle helpers.
 */

import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import type { ProxyContext } from './types.js'

/** RFC 6455 §1.3 WebSocket handshake GUID. */
export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** Delimiter separating HTTP upgrade response headers from framed bytes. */
export const HEADER_END = Buffer.from('\r\n\r\n', 'utf8')

export function destroySocketQuietly(socket: Socket): void {
  try {
    socket.destroy()
  } catch {
  }
}

export function isSocketGone(socket: Socket): boolean {
  return socket.destroyed || !socket.writable
}

export function readRequiredWsHandshakeHeaders(
  req: IncomingMessage,
): { wsKey: string; wsVersion: string } | undefined {
  const wsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'] : undefined
  const wsVersion = typeof req.headers['sec-websocket-version'] === 'string' ? req.headers['sec-websocket-version'] : undefined
  if (wsKey === undefined || wsVersion === undefined) return undefined
  return { wsKey, wsVersion }
}

export function writeWebSocketAcceptHandshake(socket: Socket, wsKey: string): boolean {
  try {
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Accept: ${createHash('sha1').update(wsKey + WS_GUID).digest('base64')}\r\n` +
        `\r\n`,
    )
    return true
  } catch {
    return false
  }
}

export function createTunnelTracker(ctx: ProxyContext): {
  markOpened(): void
  markClosed(): void
} {
  let opened = false
  let closed = false
  return {
    markOpened(): void {
      if (opened) return
      opened = true
      ctx.noteTunnelOpened()
    },
    markClosed(): void {
      if (!opened || closed) return
      closed = true
      ctx.noteTunnelClosed()
    },
  }
}
