import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { RawData, WebSocket } from 'ws';

import type { MemberRecord, NatType } from '../store/types.js';
import type { ParsedCidr } from '../http/auth.js';
import { ipInCidr } from '../http/auth.js';
import { isHostedFrameBuffer } from '../pwa-tunnel/protocol.js';
import type { RelayAdmission } from './relay-authority.js';
import { parseSemver } from '../update/version.js';

export const PATH_REPORT_PATHS: readonly string[] = ['lan', 'p2p', 'relay', 'blocked'];
export type PeerReportPath = (typeof PATH_REPORT_PATHS)[number];

export const KICK_GRACE_MS = 250;
const MAX_LAN_ENDPOINTS = 16;

export interface ConnState {
  relayCapable: boolean;
  runtimeId?: string;
  continuityId?: string;
  relayAdmission?: RelayAdmission;
  ws: WebSocket;
  /** Opaque STUN generation; replacements with the same identity get a new token. */
  stunAdmission: symbol;
  /** Process-local monotonic connection sequence assigned on auth or resume. */
  connSeq: number;
  lastAliveAt: number;
  pingTimer: NodeJS.Timeout | null;
  pongTimer: NodeJS.Timeout | null;
  state: 'hanging' | 'authorized' | 'paused' | 'closed';
  networkId: string;
  nodeId: string;
  ownerId: string;
  deviceRole: MemberRecord['deviceRole'];
  maxPeers: number;
  peerDirectMaxRttMs: number;
  publicKeyHex: string;
  name: string | null;
  lanEndpoints: string[];
  natType: NatType;
  portDelta: number | null;
  reflexive: { ip: string; port: number } | null;
  remoteIp: string | null;
  connectedAt: number;
  pluginVersion: string | null;
  recommendedGatewayVersion: string | null;
  pathReports: Map<string, { path: PeerReportPath; rttMs: number | null }>;
}

export interface PeerView {
  nodeId: string;
  publicKeyHex: string;
  name: string | null;
  lanEndpoints: string[];
  natType: NatType;
  portDelta?: number | null;
  reflexiveEndpoint: string | null;
  connSeq: number;
  continuityId?: string;
  pluginVersion: string | null;
}

export interface ReconnectingEntry {
  conn: ConnState;
  deadline: number;
  timer: NodeJS.Timeout;
}

export const connKey = (networkId: string, nodeId: string): string => `${networkId}|${nodeId}`;

/** A port stride is the difference between two 16-bit UDP ports, so it can never exceed ±65534. */
export function isValidPortDelta(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value !== 0 && Math.abs(value) <= 65534;
}

export function endpointString(reflexive: { ip: string; port: number } | null): string | null {
  if (reflexive === null) return null;
  const host = reflexive.ip.includes(':') && !(reflexive.ip.startsWith('[') && reflexive.ip.endsWith(']'))
    ? `[${reflexive.ip}]`
    : reflexive.ip;
  return `${host}:${reflexive.port}`;
}

export function peerView(conn: ConnState, stripDirectEndpoints = false): PeerView {
  return {
    nodeId: conn.nodeId,
    publicKeyHex: conn.publicKeyHex,
    name: conn.name,
    lanEndpoints: stripDirectEndpoints ? [] : conn.lanEndpoints,
    natType: conn.natType,
    ...(conn.natType === 'symmetric' ? { portDelta: stripDirectEndpoints ? null : conn.portDelta } : {}),
    reflexiveEndpoint: stripDirectEndpoints ? null : endpointString(conn.reflexive),
    connSeq: conn.connSeq,
    ...(conn.continuityId !== undefined ? { continuityId: conn.continuityId } : {}),
    pluginVersion: conn.pluginVersion,
  };
}

export function sendJson(ws: WebSocket, message: Record<string, unknown>): void {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify(message), () => { /* write failures are handled by close/error events */ });
}

export function deny(ws: WebSocket, reason: string): void {
  sendJson(ws, { type: 'denied', reason });
  ws.close(1008, reason.slice(0, 120));
}

export function denyWithVersion(ws: WebSocket, reason: string, gatewayVersion: string | null): void {
  sendJson(ws, {
    type: 'denied',
    reason,
    ...(gatewayVersion !== null ? { gatewayVersion } : {}),
  });
  ws.close(1008, reason.slice(0, 120));
}

export function parseVersionField(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, 32);
  return parseSemver(trimmed)?.normalized ?? null;
}

export function toBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof Buffer) return data;
  return Buffer.from(data as ArrayBuffer);
}

export function parseJsonObject(data: RawData): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(toBuffer(data).toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseLanEndpoints(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length < 1 || trimmed.length > 64) continue;
    out.push(trimmed);
    if (out.length >= MAX_LAN_ENDPOINTS) break;
  }
  return out;
}

export function parseName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 64) return null;
  return trimmed;
}

export function normalizeIp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    const stripped = trimmed.slice(7);
    return isIP(stripped) === 4 ? stripped : null;
  }
  return isIP(trimmed) !== 0 ? trimmed : null;
}

export function resolvePreAuthClientIp(
  req: IncomingMessage,
  trustedProxies: readonly ParsedCidr[],
): string | null {
  const socketIp = normalizeIp(req.socket.remoteAddress);
  if (socketIp === null || !trustedProxies.some((cidr) => ipInCidr(socketIp, cidr))) {
    return socketIp;
  }
  const realIpRaw = req.headers['x-real-ip'];
  if (typeof realIpRaw !== 'string') return socketIp;
  const realIp = normalizeIp(realIpRaw);
  return realIp ?? socketIp;
}

export interface HubConnectionManagerDeps {
  now: () => number;
  isClosed: () => boolean;
  pingIntervalMs: number;
  pongTimeoutMs: number;
  reconnectGraceMs: number;
  preAuthTimeoutMs: number;
  maxPreAuthSockets: number;
  maxPreAuthPerIp: number;
  onAuth: (
    ws: WebSocket,
    message: Record<string, unknown>,
    challengeHex: string,
    remoteIp: string | null,
    isAborted: () => boolean,
  ) => Promise<ConnState | null>;
  onRelayBinary: (conn: ConnState | null, buf: Buffer) => void;
  onHostedFrame: (networkId: string, nodeId: string, buf: Buffer) => void;
  onRelayControl: (conn: ConnState, admission: RelayAdmission, message: Record<string, unknown>) => void;
  onPathReport: (conn: ConnState, message: Record<string, unknown>) => void;
  onRename: (conn: ConnState, message: Record<string, unknown>) => Promise<void>;
  onRemoveRelayAdmission: (admission: RelayAdmission) => void;
  onRemoveLimiterNode: (networkId: string, nodeId: string) => void;
  onPeerDisconnectedHostedPwa: (networkId: string, nodeId: string) => void;
  onPublishTopology: (networkId: string) => void;
}

export class HubConnectionManager {
  readonly conns = new Map<string, Map<string, ConnState>>();
  readonly reconnecting = new Map<string, ReconnectingEntry>();
  readonly hanging = new Map<string, ConnState>();
  readonly pausedConns = new Map<string, ConnState>();
  readonly acceptedSockets = new Set<WebSocket>();
  readonly preAuthSockets = new Set<WebSocket>();
  readonly preAuthCountByIp = new Map<string, number>();

  private readonly deps: HubConnectionManagerDeps;
  private inFlightAuthGlobal = 0;
  private readonly inFlightAuthByIp = new Map<string, number>();
  private readonly preAuthTimers = new Map<WebSocket, NodeJS.Timeout>();
  private nextConnSeq = 0;
  pingIntervalMs: number;
  pongTimeoutMs: number;
  readonly reconnectGraceMs: number;
  preAuthTimeoutMs: number;
  maxPreAuthSockets: number;
  maxPreAuthPerIp: number;

  constructor(deps: HubConnectionManagerDeps) {
    this.deps = deps;
    this.pingIntervalMs = deps.pingIntervalMs;
    this.pongTimeoutMs = deps.pongTimeoutMs;
    this.reconnectGraceMs = deps.reconnectGraceMs;
    this.preAuthTimeoutMs = deps.preAuthTimeoutMs;
    this.maxPreAuthSockets = deps.maxPreAuthSockets;
    this.maxPreAuthPerIp = deps.maxPreAuthPerIp;
  }

  allocateConnSeq(): number {
    this.nextConnSeq += 1;
    return this.nextConnSeq;
  }

  getAuthorizedConn(networkId: string, nodeId: string): ConnState | undefined {
    return this.conns.get(networkId)?.get(nodeId);
  }

  setAuthorizedConn(conn: ConnState): void {
    let net = this.conns.get(conn.networkId);
    if (net === undefined) {
      net = new Map();
      this.conns.set(conn.networkId, net);
    }
    net.set(conn.nodeId, conn);
  }

  setupConnection(ws: WebSocket, remoteIp: string | null): void {
    if (this.deps.isClosed()) {
      ws.close(1013, 'gateway shutting down');
      return;
    }
    const ipKey = remoteIp ?? 'unknown';
    const idleIpCount = this.preAuthCountByIp.get(ipKey) ?? 0;
    const inFlightIpCount = this.inFlightAuthByIp.get(ipKey) ?? 0;
    if (
      this.preAuthSockets.size + this.inFlightAuthGlobal >= this.maxPreAuthSockets ||
      idleIpCount + inFlightIpCount >= this.maxPreAuthPerIp
    ) {
      ws.close(1013, 'too many pending connections');
      return;
    }
    this.acceptedSockets.add(ws);
    this.preAuthSockets.add(ws);
    this.preAuthCountByIp.set(ipKey, idleIpCount + 1);
    const challengeHex = randomBytes(32).toString('hex');
    const slot = this.createPreAuthSlot(ws, ipKey);
    let conn: ConnState | null = null;
    let phase: 'preauth' | 'authenticating' | 'authed' | 'closed' = 'preauth';

    const preAuthTimer = setTimeout(() => {
      this.preAuthTimers.delete(ws);
      if (phase !== 'preauth' && phase !== 'authenticating') return;
      phase = 'closed';
      slot.releaseIdle();
      ws.close(1008, 'auth timeout');
    }, this.preAuthTimeoutMs);
    preAuthTimer.unref?.();
    this.preAuthTimers.set(ws, preAuthTimer);
    sendJson(ws, { type: 'challenge', challengeHex, ...(this.reconnectGraceMs > 0 ? { peerReconnectVersion: 1 } : {}) });

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (phase === 'closed') return;
      if (conn !== null && conn.state === 'closed') return;
      if (conn !== null) this.touchConnAlive(conn);
      if (isBinary) {
        if (phase !== 'authed') return;
        const buf = toBuffer(data);
        if (isHostedFrameBuffer(buf)) {
          if (conn !== null && conn.state === 'authorized') {
            this.deps.onHostedFrame(conn.networkId, conn.nodeId, buf);
          }
          return;
        }
        this.deps.onRelayBinary(conn, buf);
        return;
      }
      const message = parseJsonObject(data);
      if (message === null) return;
      if (phase === 'preauth') {
        if (message['type'] !== 'auth') return;
        phase = 'authenticating';
        slot.acquireInFlight();
        slot.releaseIdle();
        const isAborted = (): boolean => phase === 'closed' || this.deps.isClosed() || ws.readyState !== ws.OPEN;
        void this.deps.onAuth(ws, message, challengeHex, remoteIp, isAborted)
          .then((state) => {
            if (state !== null && !isAborted()) {
              phase = 'authed';
              conn = state;
            } else if (phase === 'authenticating') {
              phase = 'closed';
            }
          })
          .finally(() => {
            slot.clearTimer();
            slot.releaseInFlight();
          });
        return;
      }
      if (phase !== 'authed' || conn === null || conn.state !== 'authorized') return;
      this.dispatchAuthedTextMessage(conn, message);
    });

    ws.on('pong', () => {
      if (conn !== null && conn.state !== 'closed') this.touchConnAlive(conn);
    });
    ws.on('error', () => {
      ws.terminate();
    });
    ws.on('close', (code) => {
      phase = 'closed';
      this.acceptedSockets.delete(ws);
      slot.clearTimer();
      slot.releaseIdle();
      if (conn !== null) this.clearConnHeartbeat(conn);
      this.teardown(conn, code);
    });
  }

  private createPreAuthSlot(ws: WebSocket, ipKey: string): {
    clearTimer: () => void;
    releaseIdle: () => void;
    acquireInFlight: () => void;
    releaseInFlight: () => void;
  } {
    let releasedIdle = false;
    let acquiredInFlight = false;
    let releasedInFlight = false;
    return {
      clearTimer: () => {
        const timer = this.preAuthTimers.get(ws);
        if (timer !== undefined) {
          clearTimeout(timer);
          this.preAuthTimers.delete(ws);
        }
      },
      releaseIdle: () => {
        if (releasedIdle) return;
        releasedIdle = true;
        this.preAuthSockets.delete(ws);
        const count = this.preAuthCountByIp.get(ipKey) ?? 0;
        if (count <= 1) this.preAuthCountByIp.delete(ipKey);
        else this.preAuthCountByIp.set(ipKey, count - 1);
      },
      acquireInFlight: () => {
        if (acquiredInFlight) return;
        acquiredInFlight = true;
        this.inFlightAuthGlobal += 1;
        this.inFlightAuthByIp.set(ipKey, (this.inFlightAuthByIp.get(ipKey) ?? 0) + 1);
      },
      releaseInFlight: () => {
        if (!acquiredInFlight || releasedInFlight) return;
        releasedInFlight = true;
        if (this.inFlightAuthGlobal > 0) this.inFlightAuthGlobal -= 1;
        const count = this.inFlightAuthByIp.get(ipKey) ?? 0;
        if (count <= 1) this.inFlightAuthByIp.delete(ipKey);
        else this.inFlightAuthByIp.set(ipKey, count - 1);
      },
    };
  }

  private dispatchAuthedTextMessage(conn: ConnState, message: Record<string, unknown>): void {
    const type = message['type'];
    if (conn.relayAdmission !== undefined && (type === 'relay-catalog' || type === 'relay-ticket')) {
      this.deps.onRelayControl(conn, conn.relayAdmission, message);
      return;
    }
    if (type === 'path-report') {
      this.deps.onPathReport(conn, message);
      return;
    }
    if (type === 'rename') {
      void this.deps.onRename(conn, message);
    }
  }

  clearConnHeartbeat(conn: ConnState): void {
    if (conn.pingTimer !== null) {
      clearInterval(conn.pingTimer);
      conn.pingTimer = null;
    }
    if (conn.pongTimer !== null) {
      clearTimeout(conn.pongTimer);
      conn.pongTimer = null;
    }
  }

  touchConnAlive(conn: ConnState): void {
    conn.lastAliveAt = this.deps.now();
    if (conn.pongTimer !== null) {
      clearTimeout(conn.pongTimer);
      conn.pongTimer = null;
    }
  }

  startConnHeartbeat(conn: ConnState): void {
    if (this.pingIntervalMs === 0 || this.deps.isClosed() || conn.state === 'closed' || conn.ws.readyState !== conn.ws.OPEN) return;
    conn.lastAliveAt = this.deps.now();
    const checkTimeout = (): void => {
      if (this.deps.isClosed() || conn.state === 'closed' || conn.ws.readyState !== conn.ws.OPEN) return;
      if (this.deps.now() - conn.lastAliveAt > this.pingIntervalMs + this.pongTimeoutMs) {
        console.warn(`[gateway] ws keepalive timeout; terminating peer=${conn.nodeId} net=${conn.networkId}`);
        this.clearConnHeartbeat(conn);
        conn.ws.terminate();
      }
    };
    conn.pingTimer = setInterval(() => {
      if (this.deps.isClosed() || conn.state === 'closed' || conn.ws.readyState !== conn.ws.OPEN) return;
      const elapsed = this.deps.now() - conn.lastAliveAt;
      const deadlineMs = this.pingIntervalMs + this.pongTimeoutMs;
      if (elapsed > deadlineMs) {
        checkTimeout();
        return;
      }
      try {
        conn.ws.ping();
      } catch {
        /* close/error handler will clean up */
      }
      if (conn.pongTimer === null) {
        const waitMs = Math.max(1, deadlineMs - elapsed + 5);
        conn.pongTimer = setTimeout(() => {
          conn.pongTimer = null;
          checkTimeout();
        }, waitMs);
        conn.pongTimer.unref?.();
      }
    }, this.pingIntervalMs);
    conn.pingTimer.unref?.();
  }

  restartAllHeartbeats(): void {
    for (const net of this.conns.values()) {
      for (const conn of net.values()) {
        this.clearConnHeartbeat(conn);
        this.startConnHeartbeat(conn);
      }
    }
    for (const conn of this.hanging.values()) {
      this.clearConnHeartbeat(conn);
      this.startConnHeartbeat(conn);
    }
    for (const conn of this.pausedConns.values()) {
      this.clearConnHeartbeat(conn);
      this.startConnHeartbeat(conn);
    }
  }

  teardown(conn: ConnState | null, code: number): void {
    if (conn === null) return;
    this.clearConnHeartbeat(conn);
    if (conn.state === 'authorized') {
      const net = this.conns.get(conn.networkId);
      if (net !== undefined && net.get(conn.nodeId) === conn) {
        this.removeFromRouting(conn);
        this.deps.onRemoveLimiterNode(conn.networkId, conn.nodeId);
        for (const other of this.conns.get(conn.networkId)?.values() ?? []) {
          other.pathReports.delete(conn.nodeId);
        }
        const left = { type: 'peer-left', nodeId: conn.nodeId };
        if (!this.deps.isClosed() && (code === 1006 || code === 1012) && conn.continuityId !== undefined) {
          const key = connKey(conn.networkId, conn.nodeId);
          const timer = setTimeout(() => this.finishReconnectGrace(key, true), this.reconnectGraceMs);
          timer.unref();
          this.reconnecting.set(key, { conn, timer, deadline: this.deps.now() + this.reconnectGraceMs });
          this.broadcast(conn.networkId, left, conn.nodeId, 'legacy');
        } else {
          this.broadcast(conn.networkId, left, conn.nodeId);
        }
        this.deps.onPublishTopology(conn.networkId);
      }
      return;
    }
    if (conn.state === 'paused') {
      const key = connKey(conn.networkId, conn.nodeId);
      if (this.pausedConns.get(key) === conn) this.pausedConns.delete(key);
      return;
    }
    const key = connKey(conn.networkId, conn.nodeId);
    if (this.hanging.get(key) === conn) {
      this.hanging.delete(key);
      this.deps.onPublishTopology(conn.networkId);
    }
  }

  finishReconnectGrace(key: string, notify: boolean, type: 'peer-left' | 'peer-paused' = 'peer-left'): void {
    const entry = this.reconnecting.get(key);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    this.reconnecting.delete(key);
    if (notify) this.broadcast(entry.conn.networkId, { type, nodeId: entry.conn.nodeId }, entry.conn.nodeId, 'continuity');
  }

  assignContinuity(conn: ConnState): void {
    const key = connKey(conn.networkId, conn.nodeId);
    const live = this.conns.get(conn.networkId)?.get(conn.nodeId);
    const grace = this.reconnecting.get(key);
    const previous = live ?? (grace !== undefined && this.deps.now() < grace.deadline ? grace.conn : undefined);
    if (conn.runtimeId !== undefined) {
      const same = previous?.runtimeId === conn.runtimeId && previous.publicKeyHex === conn.publicKeyHex;
      conn.continuityId = (same ? previous.continuityId : undefined) ?? randomBytes(16).toString('hex');
    }
    const resumed = conn.continuityId !== undefined && previous?.continuityId === conn.continuityId;
    this.finishReconnectGrace(key, !resumed);
  }

  replaceExisting(networkId: string, nodeId: string): void {
    const old = this.conns.get(networkId)?.get(nodeId);
    if (old !== undefined) this.killConn(old, 'replaced by a new connection');
    const hangKey = connKey(networkId, nodeId);
    const oldHang = this.hanging.get(hangKey);
    if (oldHang !== undefined) this.killConn(oldHang, 'replaced by a new connection');
    const oldPaused = this.pausedConns.get(hangKey);
    if (oldPaused !== undefined) this.killConn(oldPaused, 'replaced by a new connection');
  }

  demoteToPaused(conn: ConnState): void {
    conn.state = 'paused';
    this.removeFromRouting(conn);
    conn.pathReports.clear();
    conn.stunAdmission = Symbol();
    sendJson(conn.ws, { type: 'paused' });
    if (conn.continuityId !== undefined) {
      conn.state = 'closed';
      this.clearConnHeartbeat(conn);
      conn.ws.close(1000, 'membership paused');
      const timer = setTimeout(() => conn.ws.terminate(), KICK_GRACE_MS);
      timer.unref();
      return;
    }
    this.pausedConns.set(connKey(conn.networkId, conn.nodeId), conn);
  }

  removeFromRouting(conn: ConnState): void {
    const net = this.conns.get(conn.networkId);
    if (net !== undefined && net.get(conn.nodeId) === conn) {
      net.delete(conn.nodeId);
      if (net.size === 0) this.conns.delete(conn.networkId);
      this.deps.onPeerDisconnectedHostedPwa(conn.networkId, conn.nodeId);
    }
    if (conn.relayAdmission !== undefined) {
      this.deps.onRemoveRelayAdmission(conn.relayAdmission);
      conn.relayAdmission = undefined;
    }
  }

  killConn(conn: ConnState, reason: string): void {
    if (conn.state === 'closed') return;
    conn.state = 'closed';
    this.clearConnHeartbeat(conn);
    this.removeFromRouting(conn);
    const key = connKey(conn.networkId, conn.nodeId);
    if (this.hanging.get(key) === conn) this.hanging.delete(key);
    if (this.pausedConns.get(key) === conn) this.pausedConns.delete(key);
    conn.pathReports.clear();
    sendJson(conn.ws, { type: 'denied', reason });
    conn.ws.close(1008, reason.slice(0, 120));
    const killer = setTimeout(() => {
      try {
        conn.ws.terminate();
      } catch {
      }
    }, KICK_GRACE_MS);
    killer.unref?.();
  }

  broadcast(networkId: string, message: Record<string, unknown>, excludeNodeId?: string, audience?: 'legacy' | 'continuity'): void {
    for (const conn of this.conns.get(networkId)?.values() ?? []) {
      if (excludeNodeId !== undefined && conn.nodeId === excludeNodeId) continue;
      if (audience !== undefined && (conn.continuityId !== undefined) !== (audience === 'continuity')) continue;
      sendJson(conn.ws, message);
    }
  }

  isPeerOnline(networkId: string, nodeId: string): boolean {
    const conn = this.conns.get(networkId)?.get(nodeId);
    return !this.deps.isClosed() && conn !== undefined && conn.state === 'authorized' && conn.ws.readyState === conn.ws.OPEN;
  }

  getOnlineCountByNetwork(networkId: string): number {
    return this.conns.get(networkId)?.size ?? 0;
  }

  getOnlineCountByUser(userId: string): number {
    let total = 0;
    for (const net of this.conns.values()) {
      for (const conn of net.values()) {
        if (conn.ownerId === userId) total += 1;
      }
    }
    return total;
  }

  closeNetworkConnections(networkId: string, reason: string): void {
    for (const [key, entry] of this.reconnecting) {
      if (entry.conn.networkId === networkId) this.finishReconnectGrace(key, true);
    }
    const net = this.conns.get(networkId);
    if (net !== undefined) {
      for (const conn of [...net.values()]) this.killConn(conn, reason);
    }
    for (const [, conn] of [...this.hanging]) {
      if (conn.networkId === networkId) this.killConn(conn, reason);
    }
    for (const [, conn] of [...this.pausedConns]) {
      if (conn.networkId === networkId) this.killConn(conn, reason);
    }
  }

  closeAll(): void {
    for (const { timer } of this.reconnecting.values()) clearTimeout(timer);
    this.reconnecting.clear();
    for (const timer of this.preAuthTimers.values()) clearTimeout(timer);
    this.preAuthTimers.clear();
    this.preAuthSockets.clear();
    this.preAuthCountByIp.clear();
    for (const ws of this.acceptedSockets) ws.terminate();
    this.acceptedSockets.clear();
    for (const net of this.conns.values()) {
      for (const conn of net.values()) {
        this.clearConnHeartbeat(conn);
        if (conn.relayAdmission !== undefined) this.deps.onRemoveRelayAdmission(conn.relayAdmission);
        conn.ws.terminate();
      }
    }
    for (const conn of this.hanging.values()) {
      this.clearConnHeartbeat(conn);
      conn.ws.terminate();
    }
    for (const conn of this.pausedConns.values()) {
      this.clearConnHeartbeat(conn);
      conn.ws.terminate();
    }
    this.conns.clear();
    this.hanging.clear();
    this.pausedConns.clear();
  }
}
