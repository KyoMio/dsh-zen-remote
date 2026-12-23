import { createHash, randomBytes } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { ServerOptions } from 'node:https';
import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import type { RelayLease, RelayUsageBatch } from '../store/types.js';
import type { RelayAdmission, RelayResidence, RelaySnapshot } from './relay-authority.js';
import { PeerRateLimiter } from './rate-limiter.js';
import { readRelayHeader, RELAY_MAX_NON_HELLO_CONTROL_FRAME_BYTES, RELAY_FRAME_TYPE_HELLO } from './relay-frame.js';
import { RELAY_AUTH_TTL_MS, RELAY_ID_PATTERN, relayPublicKey, verifyRelayProof, verifyRelayTicket } from './relay-ticket.js';
import type { RelayTicketClaims } from './relay-ticket.js';
import { RelayUsageMeter } from './relay-usage-meter.js';
import { UdpStunService } from './udp-stun.js';

const EDGE_PATH = '/edge/v1/ws';
const EGRESS_TAG_DOMAIN = 'zr-edge-egress-v1|';
const MAX_BUFFERED = 4 * 1024 * 1024;
const MAX_SOCKETS = 2048;
const MAX_PENDING = 128;
const HEARTBEAT_MS = 4000;
const IDLE_SEND_MS = 60_000;
const DATA = 0x03;
const scopeKey = (networkId: string, nodeId: string) => `${networkId}:${nodeId}`;
const receiverKey = (networkId: string, nodeId: string, generation: number) => `${scopeKey(networkId, nodeId)}:${generation}`;

function ipv4Octets(raw: string): [number, number, number, number] | null {
  const parts = raw.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    out.push(value);
  }
  return [out[0]!, out[1]!, out[2]!, out[3]!];
}

function ipv6Bytes(raw: string): Buffer | null {
  let text = raw.trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zoneAt = text.indexOf('%');
  if (zoneAt >= 0) text = text.slice(0, zoneAt);
  if (text.length === 0) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const groups: number[] = [];
    for (const token of part.split(':')) {
      if (token === '') return null;
      if (token.includes('.')) {
        const octets = ipv4Octets(token);
        if (octets === null) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      groups.push(parseInt(token, 16));
    }
    return groups;
  };
  const head = parseGroups(halves[0] ?? '');
  const tail = halves.length === 2 ? parseGroups(halves[1] ?? '') : [];
  if (head === null || tail === null) return null;
  let groups: number[];
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    groups = head;
  } else {
    if (head.length + tail.length >= 8) return null;
    groups = [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail];
  }
  const bytes = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = (groups[i] ?? 0) >> 8;
    bytes[i * 2 + 1] = (groups[i] ?? 0) & 0xff;
  }
  return bytes;
}

/**
 * Stateless egress fingerprint: IPv4 /24 or IPv6 /48 prefix under a fixed
 * public domain separator. It never contains the raw address and lets a peer
 * compare what two edges saw with its own STUN mapped address.
 */
export function egressTagForIp(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const value = raw.trim();
  const v4 = ipv4Octets(value);
  if (v4 !== null) {
    return createHash('sha256').update(`${EGRESS_TAG_DOMAIN}v4|${v4[0]}.${v4[1]}.${v4[2]}.0`).digest('hex').slice(0, 12);
  }
  const v6 = ipv6Bytes(value);
  if (v6 === null) return null;
  const mapped = v6.subarray(0, 10).every((byte) => byte === 0) && v6[10] === 0xff && v6[11] === 0xff;
  if (mapped) {
    return createHash('sha256').update(`${EGRESS_TAG_DOMAIN}v4|${v6[12]}.${v6[13]}.${v6[14]}.0`).digest('hex').slice(0, 12);
  }
  return createHash('sha256').update(`${EGRESS_TAG_DOMAIN}v6|${v6.subarray(0, 6).toString('hex')}`).digest('hex').slice(0, 12);
}

export interface RelayEdgeOptions {
  relayId: string;
  authority: string | ((boundPort: number) => string | Promise<string>);
  credential: string;
  host: string;
  port: number;
  tls?: ServerOptions;
  stun?: { primaryPort: number; altPort: number | null };
  journalPath: string;
  now?: () => number;
  onError?: (message: string) => void;
}

interface EdgeSocket {
  ws: WebSocket;
  claims: RelayTicketClaims;
  expiresAt: number;
  lastActivity: number;
  misses: Map<string, number>;
  stunToken: symbol;
}

function toBuffer(data: RawData): Buffer {
  return Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}

function json(ws: WebSocket, data: object): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function parseAuthorityUrl(raw: string): URL {
  const url = new URL(raw);
  const localAuthority = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.origin !== raw || (url.protocol !== 'https:' && !(localAuthority && url.protocol === 'http:'))) {
    throw new Error('invalid relay edge configuration');
  }
  return url;
}

export async function startRelayEdge(options: RelayEdgeOptions) {
  if (!RELAY_ID_PATTERN.test(options.relayId) || !/^[A-Za-z0-9_-]{43,96}$/.test(options.credential)) {
    throw new Error('invalid relay edge configuration');
  }
  let authority: URL | undefined = typeof options.authority === 'string'
    ? parseAuthorityUrl(options.authority)
    : undefined;
  const now = options.now ?? Date.now;
  const keys = new Map<string, KeyObject>();
  const members = new Map<string, RelayAdmission>();
  let rates: Record<string, number> = {};
  const limiter = new PeerRateLimiter({ now, trackPending: false });
  const sockets = new Map<WebSocket, EdgeSocket>();
  const receivers = new Map<string, Map<number, EdgeSocket>>();
  let expiresAt = 0;
  let draining = false;
  let stopped = false;
  let pending = 0;
  let heartbeat: Promise<void> | undefined;
  const background = new AbortController();
  const call = async <T>(action: string, body: object): Promise<T> => {
    if (authority === undefined) throw new Error('relay edge authority not initialized');
    const result = await fetch(new URL(`/api/v1/relay-control/${options.relayId}/${action}`, authority), {
      method: 'POST',
      headers: { authorization: `Bearer ${options.credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(2500), background.signal]),
    });
    if (!result.ok) throw new Error(`relay control ${action} returned ${result.status}`);
    const envelope = await result.json() as { ok?: boolean; data: T };
    if (envelope.ok !== true) throw new Error('invalid relay control response');
    return envelope.data;
  };
  const meter = new RelayUsageMeter(options.journalPath, options.relayId, {
    reserve: (input) => call<RelayLease | null>('lease', input),
    settle: (input) => call<RelayUsageBatch>('usage', input),
  }, { now, ...(options.onError === undefined ? {} : { onError: options.onError }) });
  const allowed = (claims: RelayAdmission): boolean => {
    const live = members.get(scopeKey(claims.networkId, claims.nodeId));
    return !stopped && now() < expiresAt && live?.memberVersion === claims.memberVersion && live.publicKeyHex === claims.publicKeyHex;
  };
  const drop = (conn: EdgeSocket): void => {
    sockets.delete(conn.ws);
    if (conn.claims.purpose !== 'receive') return;
    const scope = scopeKey(conn.claims.networkId, conn.claims.nodeId);
    const local = receivers.get(scope);
    if (local?.get(conn.claims.generation) === conn) local.delete(conn.claims.generation);
    if (local?.size === 0) receivers.delete(scope);
  };
  const sweep = (): void => {
    const time = now();
    for (const conn of sockets.values()) {
      if (time >= conn.expiresAt || !allowed(conn.claims) ||
          (conn.claims.purpose === 'send' && time - conn.lastActivity >= IDLE_SEND_MS)) {
        drop(conn);
        conn.ws.close(1008, 'relay authorization ended');
      }
    }
  };
  const stun = options.stun === undefined ? null : new UdpStunService({
    ...options.stun, host: options.host, now,
    admitProbe: (networkId, nodeId, publicKeyHex, generation) => {
      if (generation === undefined) return null;
      const conn = receivers.get(scopeKey(networkId, nodeId))?.get(generation);
      return conn !== undefined && conn.ws.readyState === WebSocket.OPEN && conn.expiresAt > now() &&
        conn.claims.publicKeyHex === publicKeyHex && allowed(conn.claims) ? conn.stunToken : null;
    },
    onNatDetected: (record) => { void call('stun', record).catch(() => {}); },
  });
  let stunPorts: Awaited<ReturnType<UdpStunService['bind']>> | undefined;
  const refresh = (): Promise<void> => {
    if (heartbeat !== undefined) return heartbeat;
    heartbeat = (async () => {
      const start = now();
      const live = [...sockets.values()].filter(({ claims }) => claims.purpose === 'receive').map(({ claims }) =>
        ({ networkId: claims.networkId, nodeId: claims.nodeId, generation: claims.generation }));
      const snapshot = await call<RelaySnapshot>('heartbeat', { draining, live });
      rates = snapshot.rates ?? {};
      const updatedKeys = snapshot.keys.map((item) => [item.id, relayPublicKey(item)] as const);
      const confirmed = new Map(snapshot.residences.map((r) => [receiverKey(r.networkId, r.nodeId, r.generation), r]));
      keys.clear();
      for (const [id, key] of updatedKeys) keys.set(id, key);
      members.clear();
      for (const admission of snapshot.members) members.set(scopeKey(admission.networkId, admission.nodeId), admission);
      expiresAt = Math.min(start + RELAY_AUTH_TTL_MS, snapshot.expiresAt);
      for (const conn of sockets.values()) {
        const { networkId, nodeId, generation, purpose } = conn.claims;
        const residence = confirmed.get(receiverKey(networkId, nodeId, generation));
        if (purpose === 'receive' && residence !== undefined) {
          conn.expiresAt = Math.min(expiresAt, residence.expiresAt);
        } else if (purpose === 'send') {
          conn.expiresAt = expiresAt;
        } else if (conn.lastActivity <= start) {
          conn.expiresAt = 0;
        }
      }
      sweep();
    })().catch(() => options.onError?.('relay authority heartbeat failed')).finally(() => { heartbeat = undefined; });
    return heartbeat;
  };
  const forward = (conn: EdgeSocket, frame: Buffer, expected?: EdgeSocket): void => {
    if (sockets.get(conn.ws) !== conn || conn.ws.readyState !== WebSocket.OPEN ||
        conn.expiresAt <= now() || !allowed(conn.claims)) return;
    const header = readRelayHeader(frame);
    if (header === null || header.srcNodeId !== conn.claims.nodeId || header.dstNodeId === conn.claims.nodeId) return;
    const isData = header.frameType === DATA;
    if (!isData && header.frameType !== RELAY_FRAME_TYPE_HELLO && frame.length > RELAY_MAX_NON_HELLO_CONTROL_FRAME_BYTES) return;
    conn.lastActivity = now();
    const choices = receivers.get(scopeKey(conn.claims.networkId, header.dstNodeId));
    let dst: EdgeSocket | undefined;
    for (const candidate of choices?.values() ?? []) {
      if (candidate.ws.readyState !== WebSocket.OPEN || candidate.expiresAt <= now() || !allowed(candidate.claims)) continue;
      if (dst === undefined || candidate.claims.generation > dst.claims.generation) dst = candidate;
    }
    if (dst === undefined) {
      if (conn.lastActivity - (conn.misses.get(header.dstNodeId) ?? -Infinity) >= 400) {
        if (conn.misses.size >= 64) conn.misses.clear();
        conn.misses.set(header.dstNodeId, conn.lastActivity);
        json(conn.ws, { type: 'relay-miss', nodeId: header.dstNodeId });
      }
      return;
    }
    if (expected !== undefined && dst !== expected) return;
    if (dst.ws.bufferedAmount > (isData ? MAX_BUFFERED : MAX_BUFFERED * 2)) return;
    const rate = rates[conn.claims.networkId] ?? 0;
    const scope = { networkId: conn.claims.networkId, nodeId: conn.claims.nodeId, peerNodeId: header.dstNodeId };
    try {
      const charge = meter.reserveFrame(conn.claims.networkId, frame.length, isData, conn.claims.direction);
      if (charge === null) {
        const target = dst;
        if (expected === undefined) meter.deferFrame(conn.claims.networkId, frame.length, isData,
          () => forward(conn, frame, target));
        return;
      }
      if (isData ? !limiter.tryRelay(scope, frame.length, rate, true)
        : !limiter.tryRelayControl(scope, frame.length, 64 * 1024)) return;
      charge();
      dst.ws.send(frame, { binary: true });
    } catch {
      options.onError?.('relay forwarding or usage journal failed');
    }
  };
  const server = options.tls === undefined ? createServer() : createTlsServer(options.tls);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  server.on('request', (req, res) => {
    const isProbe = req.method === 'GET' && req.url === '/edge/v1/ping';
    const status = isProbe ? (draining || now() >= expiresAt ? 503 : 204) : 404;
    const egressTag = isProbe && status === 204 ? egressTagForIp(req.socket.remoteAddress) : null;
    const relayHeaders = isProbe && status === 204
      ? {
          'access-control-expose-headers': 'x-zr-relay-id, x-zr-egress-tag',
          'x-zr-relay-id': options.relayId,
          ...(egressTag === null ? {} : { 'x-zr-egress-tag': egressTag }),
        }
      : {};
    res.writeHead(status, {
      'cache-control': 'no-store',
      ...(isProbe ? {
        'access-control-allow-origin': '*',
        ...relayHeaders,
      } : {}),
    });
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== EDGE_PATH || stopped || expiresAt <= now() || wss.clients.size >= MAX_SOCKETS || pending >= MAX_PENDING) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      pending += 1;
      let authenticating = false;
      let released = false;
      const release = () => { if (!released) { pending -= 1; released = true; } };
      const timer = setTimeout(() => ws.close(1008, 'relay authentication timeout'), 3000);
      timer.unref();
      const challengeHex = randomBytes(32).toString('hex');
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        clearTimeout(timer);
        release();
        const conn = sockets.get(ws);
        if (conn !== undefined) drop(conn);
      });
      json(ws, { type: 'challenge', challengeHex });
      ws.on('message', (message: RawData, binary: boolean) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const conn = sockets.get(ws);
        if (conn !== undefined) {
          if (binary && conn.claims.purpose === 'send') forward(conn, toBuffer(message));
          return;
        }
        if (binary || authenticating || draining) return;
        authenticating = true;
        void (async () => {
          let auth: { type?: unknown; ticket?: unknown; proof?: unknown };
          try { auth = JSON.parse(toBuffer(message).toString('utf8')); }
          catch { throw new Error('invalid relay authentication'); }
          const claims = verifyRelayTicket(auth?.ticket, options.relayId, keys, now());
          if (auth?.type !== 'auth' || claims === null || typeof auth.ticket !== 'string' ||
              !allowed(claims) || !verifyRelayProof(claims, challengeHex, auth.ticket, auth.proof)) {
            throw new Error('invalid relay authentication');
          }
          const connection: EdgeSocket = { ws, claims, expiresAt, lastActivity: now(), misses: new Map(), stunToken: Symbol() };
          if (claims.purpose === 'receive') {
            const scope = scopeKey(claims.networkId, claims.nodeId);
            const local = receivers.get(scope) ?? new Map<number, EdgeSocket>();
            if (local.has(claims.generation)) throw new Error('relay ticket reused');
            local.set(claims.generation, connection);
            receivers.set(scope, local);
            sockets.set(ws, connection);
            const residence = await call<RelayResidence>('residence', { ticket: auth.ticket });
            if (ws.readyState !== WebSocket.OPEN || !allowed(claims) || residence.generation !== claims.generation) {
              throw new Error('stale relay admission');
            }
            connection.expiresAt = Math.min(expiresAt, residence.expiresAt);
            connection.lastActivity = now();
            try { meter.prepareNetwork(claims.networkId, false); }
            catch { options.onError?.('relay usage journal failed'); }
          } else {
            sockets.set(ws, connection);
          }
          clearTimeout(timer);
          release();
          json(ws, { type: 'ready', generation: claims.generation, purpose: claims.purpose,
            ...(claims.purpose === 'receive' && stunPorts !== undefined ? { stun: stunPorts } : {}) });
        })().catch(() => {
          const installed = sockets.get(ws);
          if (installed !== undefined) drop(installed);
          ws.close(1008, 'relay authentication rejected');
        });
      });
    });
  });
  try {
    stunPorts = await stun?.bind();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port, options.host, () => { server.off('error', reject); resolve(); });
    });
    if (typeof options.authority === 'function') {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('relay edge failed to resolve listening port');
      }
      authority = parseAuthorityUrl(await options.authority(address.port));
    }
  } catch (error) {
    await stun?.close().catch(() => {});
    await meter.close().catch(() => {});
    wss.close();
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    throw error;
  }
  await refresh();
  const timer = setInterval(() => void refresh(), HEARTBEAT_MS);
  const sweeper = setInterval(sweep, 250);
  timer.unref();
  sweeper.unref();
  return {
    server,
    refresh,
    async drain(): Promise<void> {
      draining = true;
      await heartbeat;
      await refresh();
      for (const conn of sockets.values()) if (conn.claims.purpose === 'receive') json(conn.ws, { type: 'drain' });
    },
    async close(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      clearInterval(sweeper);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await stun?.close().catch(() => {});
      try { await meter.close(); }
      finally {
        background.abort();
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      }
    },
  };
}
