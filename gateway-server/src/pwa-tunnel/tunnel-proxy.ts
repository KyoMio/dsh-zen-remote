import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { Duplex } from 'node:stream';

import { matchPwaRequestLabel, type PwaTunnelState } from './domain.js';
import {
  HOSTED_CREDIT_THRESHOLD_RATIO,
  HOSTED_DEFAULT_WINDOW_BYTES,
  HOSTED_MAX_CONNS_PER_DEVICE,
  HOSTED_MAX_PAYLOAD_BYTES,
  HostedFrameType,
  decodeHostedFrame,
  encodeHostedFrame,
  encodeOpenPayload,
  type HostedFrame,
} from './protocol.js';
import type { MemberStatus } from '../store/types.js';

const OPEN_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 5 * 60_000;
const RATE_RETRY_MAX_WAIT_MS = 15_000;

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function normalizeTunnelHost(rawHost: string): string | null {
  if (rawHost.length === 0 || rawHost !== rawHost.trim() || /[\s/\\@#?]/.test(rawHost)) {
    return null;
  }
  try {
    const parsed = new URL(`https://${rawHost}`);
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin === 'null' ||
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.pathname !== '/' ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0
    ) {
      return null;
    }
    return parsed.host.toLowerCase();
  } catch {
    return null;
  }
}

function parseTunnelOriginHost(rawOrigin: string | string[] | undefined): string | null {
  if (
    typeof rawOrigin !== 'string' ||
    rawOrigin.length === 0 ||
    rawOrigin !== rawOrigin.trim() ||
    rawOrigin.toLowerCase() === 'null'
  ) {
    return null;
  }
  const schemeEnd = rawOrigin.indexOf('://');
  if (schemeEnd < 0 || rawOrigin.indexOf('/', schemeEnd + 3) >= 0) return null;
  try {
    const parsed = new URL(rawOrigin);
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin === 'null' ||
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.pathname !== '/' ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0
    ) {
      return null;
    }
    return parsed.host.toLowerCase();
  } catch {
    return null;
  }
}

function isSameOriginHeaderForHost(
  rawOrigin: string | string[] | undefined,
  hostHeader: string,
): boolean {
  const originHost = parseTunnelOriginHost(rawOrigin);
  if (originHost === null) return false;
  const expectedHost = normalizeTunnelHost(hostHeader);
  return expectedHost !== null && originHost === expectedHost;
}

function isSameOriginRefererForHost(
  rawReferer: string | string[] | undefined,
  hostHeader: string,
): boolean {
  if (typeof rawReferer !== 'string' || rawReferer.length === 0) return false;
  const expectedHost = normalizeTunnelHost(hostHeader);
  if (expectedHost === null) return false;
  try {
    const parsed = new URL(rawReferer);
    if (parsed.protocol !== 'https:' || parsed.origin === 'null') {
      return false;
    }
    return parsed.host.toLowerCase() === expectedHost;
  } catch {
    return false;
  }
}

export function isCrossOriginTunnelRequest(
  rawHeaders: IncomingMessage['headers'],
  hostHeader: string,
): boolean {
  const rawFetchSite = rawHeaders['sec-fetch-site'];
  const fetchSite =
    typeof rawFetchSite === 'string'
      ? rawFetchSite.trim().toLowerCase()
      : rawFetchSite === undefined
        ? ''
        : '__invalid__';
  if (fetchSite === 'cross-site' || fetchSite === 'same-site' || fetchSite === '__invalid__') {
    return true;
  }
  if (rawHeaders['origin'] !== undefined) {
    return !isSameOriginHeaderForHost(rawHeaders['origin'], hostHeader);
  }
  return !(fetchSite === '' || fetchSite === 'same-origin' || fetchSite === 'none');
}

export interface ConsumeTrafficResult {
  allowed: boolean;
  retryAfterMs: number;
  deferred?: boolean;
  reason?: 'quota' | 'rate' | 'unavailable';
}

export interface PwaTunnelHubBridge {
  isPeerOnline(networkId: string, nodeId: string): boolean;
  sendHostedFrame(networkId: string, nodeId: string, buf: Buffer): boolean;
  consumeTunnelTraffic?(
    networkId: string,
    nodeId: string,
    bytes: number,
    onLeaseSettled?: (ready: boolean) => void,
  ): ConsumeTrafficResult;
}

export interface PwaTunnelTarget {
  networkId: string;
  nodeId: string;
  status: MemberStatus;
  name: string | null;
  pwaSubdomain: string | null;
}

export interface RouteReadinessRecord {
  routeId: string;
  networkId: string;
  nodeId: string;
  ready: boolean;
  generation: number;
  updatedAt: number;
}

export function sanitizeCookieHeader(rawCookie: string | string[] | undefined): string | undefined {
  const combined = Array.isArray(rawCookie) ? rawCookie.join('; ') : rawCookie;
  if (typeof combined !== 'string' || combined.trim().length === 0) return undefined;
  const kept: string[] = [];
  for (const part of combined.split(';')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const eq = trimmed.indexOf('=');
    const cookieName = (eq === -1 ? trimmed : trimmed.slice(0, eq)).trim().toLowerCase();
    if (cookieName === 'zr_gw_session') continue;
    kept.push(trimmed);
  }
  return kept.length > 0 ? kept.join('; ') : undefined;
}

export function sanitizeTunnelRequestHeaders(
  rawHeaders: IncomingMessage['headers'],
  opts: {
    clientIp: string;
    hostHeader: string;
    preserveUpgrade: boolean;
  },
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [rawKey, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (key === 'cookie') continue;
    if (key.startsWith('x-zen-remote-')) continue;
    if (!opts.preserveUpgrade && HOP_BY_HOP_HEADERS.has(key)) continue;
    if (opts.preserveUpgrade && (key === 'proxy-connection' || key === 'keep-alive' || key === 'te' || key === 'trailer')) {
      continue;
    }
    if (
      key === 'x-forwarded-for' ||
      key === 'x-forwarded-proto' ||
      key === 'x-forwarded-host' ||
      key === 'host'
    ) {
      continue;
    }
    if (key === 'origin' && !isSameOriginHeaderForHost(value, opts.hostHeader)) {
      continue;
    }
    if (key === 'referer' && !isSameOriginRefererForHost(value, opts.hostHeader)) {
      continue;
    }
    out[key] = value;
  }

  const cleanCookie = sanitizeCookieHeader(rawHeaders['cookie']);
  if (cleanCookie !== undefined) {
    out['cookie'] = cleanCookie;
  }

  out['host'] = opts.hostHeader;
  const prevXff = rawHeaders['x-forwarded-for'];
  const prevXffStr = Array.isArray(prevXff) ? prevXff.join(', ') : (prevXff ?? '');
  out['x-forwarded-for'] =
    prevXffStr.trim().length > 0 && opts.clientIp.length > 0
      ? `${prevXffStr.trim()}, ${opts.clientIp}`
      : opts.clientIp;
  out['x-forwarded-proto'] = 'https';
  out['x-forwarded-host'] = opts.hostHeader;
  return out;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderTunnelErrorHtml(opts: {
  status: 403 | 404 | 503;
  titleZh: string;
  titleEn: string;
  bodyZh: string;
  bodyEn: string;
  detail?: string;
}): string {
  const detailHtml =
    opts.detail !== undefined && opts.detail.length > 0
      ? `<p class="detail"><code>${escapeHtml(opts.detail)}</code></p>`
      : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f8fafc">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0f172a">
<title>${opts.status} · ${escapeHtml(opts.titleZh)} / ${escapeHtml(opts.titleEn)}</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #0f172a; color: #e2e8f0; }
  .card { max-width: 460px; width: 100%; border-radius: 12px; border: 1px solid #334155; background: #1e293b; padding: 24px; box-sizing: border-box; }
  .code { font-size: 13px; font-weight: 600; opacity: 0.7; margin: 0 0 8px; }
  h1 { font-size: 18px; margin: 0 0 12px; line-height: 1.4; }
  p { margin: 0 0 10px; line-height: 1.6; font-size: 14px; opacity: 0.9; }
  .detail { margin-top: 14px; font-size: 12px; opacity: 0.7; word-break: break-all; }
  @media (prefers-color-scheme: light) { body { background: #f8fafc; color: #0f172a; } .card { background: #ffffff; border-color: #e2e8f0; } }
</style>
</head>
<body>
  <main class="card">
    <p class="code">HTTP ${opts.status}</p>
    <h1>${escapeHtml(opts.titleZh)} · ${escapeHtml(opts.titleEn)}</h1>
    <p>${escapeHtml(opts.bodyZh)}</p>
    <p>${escapeHtml(opts.bodyEn)}</p>
    ${detailHtml}
  </main>
</body>
</html>`;
}

function sendHtmlError(
  res: ServerResponse,
  status: 403 | 404 | 503,
  titleZh: string,
  titleEn: string,
  bodyZh: string,
  bodyEn: string,
  detail?: string,
): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const html = renderTunnelErrorHtml({ status, titleZh, titleEn, bodyZh, bodyEn, detail });
  res.statusCode = status;
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(html);
}

function writeRawUpgradeError(socket: Duplex, status: 403 | 404 | 503, reason: string, html: string): void {
  if (socket.destroyed) return;
  const payload = Buffer.from(html, 'utf8');
  const head =
    `HTTP/1.1 ${status} ${reason}\r\n` +
    'Content-Type: text/html; charset=utf-8\r\n' +
    `Content-Length: ${payload.length}\r\n` +
    'Cache-Control: no-store\r\n' +
    'Connection: close\r\n\r\n';
  socket.write(head);
  socket.end(payload);
}

interface PendingWriteEntry {
  chunk: Buffer;
  offset: number;
  cb: (err?: Error | null) => void;
}

class TunnelDuplex extends Duplex {
  readonly streamKey: string;
  readonly networkId: string;
  readonly nodeId: string;
  readonly connHash: number;
  readonly remoteAddress = '127.0.0.1';
  readonly remotePort = 80;
  readonly connecting = false;

  private readonly owner: SelfHostedPwaTunnel;
  private peerSendCredit = 0;
  private sendSeq = 0;
  private unackedRecv = 0;
  private readingPaused = false;
  private readonly pendingOut: PendingWriteEntry[] = [];
  private readonly pendingIn: Buffer[] = [];
  private awaitingInLease = false;
  private awaitingOutLease = false;
  private finalCb: ((err?: Error | null) => void) | null = null;
  private opened = false;
  private localEnded = false;
  private remoteEnded = false;
  private streamClosed = false;
  private openTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private creditRetryTimer: NodeJS.Timeout | null = null;
  private outRetryTimer: NodeJS.Timeout | null = null;
  private retryWaitMs = 0;
  private onOpenResolve: ((duplex: TunnelDuplex) => void) | null = null;
  private onOpenReject: ((err: Error) => void) | null = null;

  constructor(
    owner: SelfHostedPwaTunnel,
    params: { streamKey: string; networkId: string; nodeId: string; connHash: number },
  ) {
    super({ highWaterMark: HOSTED_DEFAULT_WINDOW_BYTES });
    this.owner = owner;
    this.streamKey = params.streamKey;
    this.networkId = params.networkId;
    this.nodeId = params.nodeId;
    this.connHash = params.connHash;
  }

  waitForOpen(): Promise<TunnelDuplex> {
    return new Promise((resolve, reject) => {
      this.onOpenResolve = resolve;
      this.onOpenReject = reject;
      this.openTimer = setTimeout(() => {
        this.failOpen(new Error('peer tunnel open timeout'));
      }, OPEN_TIMEOUT_MS);
      this.openTimer.unref?.();
    });
  }

  setNoDelay(): this {
    return this;
  }

  setKeepAlive(): this {
    return this;
  }

  setTimeout(ms: number, listener?: () => void): this {
    if (listener !== undefined) {
      this.once('timeout', listener);
    }
    this.resetIdleTimer(ms > 0 ? ms : IDLE_TIMEOUT_MS);
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  destroySoon(): void {
    this.end();
  }

  private resetIdleTimer(ms = IDLE_TIMEOUT_MS): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    if (this.streamClosed) return;
    this.idleTimer = setTimeout(() => {
      this.emit('timeout');
      this.destroy(new Error('tunnel stream idle timeout'));
    }, ms);
    this.idleTimer.unref?.();
  }

  private clearTimers(): void {
    if (this.openTimer !== null) {
      clearTimeout(this.openTimer);
      this.openTimer = null;
    }
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.creditRetryTimer !== null) {
      clearTimeout(this.creditRetryTimer);
      this.creditRetryTimer = null;
    }
    if (this.outRetryTimer !== null) {
      clearTimeout(this.outRetryTimer);
      this.outRetryTimer = null;
    }
  }

  private failOpen(err: Error): void {
    if (this.openTimer !== null) {
      clearTimeout(this.openTimer);
      this.openTimer = null;
    }
    const reject = this.onOpenReject;
    this.onOpenResolve = null;
    this.onOpenReject = null;
    this.destroy(err);
    reject?.(err);
  }

  handleFrame(frame: HostedFrame): void {
    if (this.streamClosed) return;
    this.resetIdleTimer();

    switch (frame.type) {
      case HostedFrameType.OPEN_OK: {
        if (this.opened) return;
        this.opened = true;
        this.peerSendCredit = frame.streamSeq > 0 ? frame.streamSeq : HOSTED_DEFAULT_WINDOW_BYTES;
        if (this.openTimer !== null) {
          clearTimeout(this.openTimer);
          this.openTimer = null;
        }
        const resolve = this.onOpenResolve;
        this.onOpenResolve = null;
        this.onOpenReject = null;
        resolve?.(this);
        this.flushOut();
        return;
      }
      case HostedFrameType.CREDIT: {
        this.peerSendCredit += frame.streamSeq;
        this.flushOut();
        return;
      }
      case HostedFrameType.DATA: {
        if (!this.opened) return;
        if (frame.payload.length === 0) return;
        this.pendingIn.push(frame.payload);
        this.flushIn();
        return;
      }
      case HostedFrameType.FIN: {
        this.remoteEnded = true;
        this.flushIn();
        return;
      }
      case HostedFrameType.RST: {
        this.abortWithError(new Error('peer reset tunnel stream'));
        return;
      }
      default:
        return;
    }
  }

  private flushIn(): void {
    if (this.streamClosed || this.awaitingInLease) return;
    while (this.pendingIn.length > 0) {
      const next = this.pendingIn[0]!;
      const traffic = this.owner.consumeTraffic(this.networkId, this.nodeId, next.length, (ready) => {
        this.awaitingInLease = false;
        if (!ready) {
          if (!this.streamClosed) this.destroy(new Error('monthly relay quota exceeded'));
          return;
        }
        this.flushIn();
      });
      if (traffic.deferred) {
        this.awaitingInLease = true;
        return;
      }
      if (!traffic.allowed && traffic.retryAfterMs === 0) {
        this.destroy(
          new Error(
            traffic.reason === 'unavailable' ? 'relay meter or peer unavailable' : 'monthly relay quota exceeded',
          ),
        );
        return;
      }
      this.pendingIn.shift();
      this.unackedRecv += next.length;
      const wantsMore = this.push(next);
      if (!wantsMore) {
        this.readingPaused = true;
      }
      const threshold = Math.floor(HOSTED_DEFAULT_WINDOW_BYTES * HOSTED_CREDIT_THRESHOLD_RATIO);
      if (wantsMore && this.unackedRecv >= threshold) {
        this.scheduleOrEmitCredit(traffic.allowed ? 0 : traffic.retryAfterMs);
      }
    }
    if (this.remoteEnded && this.pendingIn.length === 0) {
      this.push(null);
      if (this.localEnded && this.pendingOut.length === 0) {
        this.closeWithoutRst();
      }
    }
  }

  private scheduleOrEmitCredit(delayMs: number): void {
    if (this.streamClosed || this.unackedRecv <= 0) return;
    if (delayMs > 0) {
      if (this.creditRetryTimer !== null) return;
      this.creditRetryTimer = setTimeout(() => {
        this.creditRetryTimer = null;
        this.emitCredit();
      }, delayMs);
      this.creditRetryTimer.unref?.();
      return;
    }
    this.emitCredit();
  }

  private emitCredit(): void {
    if (this.streamClosed || this.unackedRecv <= 0) return;
    if (this.creditRetryTimer !== null) {
      clearTimeout(this.creditRetryTimer);
      this.creditRetryTimer = null;
    }
    const delta = this.unackedRecv;
    this.unackedRecv = 0;
    const ok = this.owner.sendFrame(
      this.networkId,
      this.nodeId,
      encodeHostedFrame(HostedFrameType.CREDIT, this.connHash, delta),
    );
    if (!ok) {
      this.destroy(new Error('peer tunnel control link disconnected'));
    }
  }

  override _read(_size: number): void {
    if (this.streamClosed) return;
    if (this.readingPaused) {
      this.readingPaused = false;
      if (this.unackedRecv > 0) {
        this.emitCredit();
      }
    }
  }

  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.streamClosed) {
      callback(new Error('tunnel stream closed'));
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    if (buf.length === 0) {
      callback();
      return;
    }
    this.resetIdleTimer();
    this.pendingOut.push({ chunk: buf, offset: 0, cb: callback });
    this.flushOut();
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (this.streamClosed) {
      callback();
      return;
    }
    this.finalCb = callback;
    this.flushOut();
  }

  private flushOut(): void {
    if (this.streamClosed || !this.opened || this.awaitingOutLease) return;
    while (this.pendingOut.length > 0 && this.peerSendCredit > 0) {
      const head = this.pendingOut[0]!;
      const remaining = head.chunk.length - head.offset;
      const allow = Math.min(remaining, HOSTED_MAX_PAYLOAD_BYTES, this.peerSendCredit);
      if (allow <= 0) break;

      const traffic = this.owner.consumeTraffic(this.networkId, this.nodeId, allow, (ready) => {
        this.awaitingOutLease = false;
        if (!ready) {
          if (!this.streamClosed) this.destroy(new Error('monthly relay quota exceeded'));
          return;
        }
        this.flushOut();
      });
      if (traffic.deferred) {
        this.awaitingOutLease = true;
        return;
      }
      if (!traffic.allowed) {
        if (traffic.retryAfterMs === 0) {
          this.destroy(
            new Error(
              traffic.reason === 'unavailable' ? 'relay meter or peer unavailable' : 'monthly relay quota exceeded',
            ),
          );
          return;
        }
        this.retryWaitMs += traffic.retryAfterMs;
        if (this.retryWaitMs > RATE_RETRY_MAX_WAIT_MS) {
          this.destroy(new Error('tunnel rate limit exceeded'));
          return;
        }
        if (this.outRetryTimer === null) {
          this.outRetryTimer = setTimeout(() => {
            this.outRetryTimer = null;
            this.flushOut();
          }, traffic.retryAfterMs);
          this.outRetryTimer.unref?.();
        }
        return;
      }

      this.retryWaitMs = 0;
      const slice = head.chunk.subarray(head.offset, head.offset + allow);
      head.offset += allow;
      this.peerSendCredit -= allow;
      const frame = encodeHostedFrame(HostedFrameType.DATA, this.connHash, this.sendSeq++, slice);
      if (!this.owner.sendFrame(this.networkId, this.nodeId, frame)) {
        this.destroy(new Error('peer tunnel disconnected'));
        return;
      }
      if (head.offset >= head.chunk.length) {
        this.pendingOut.shift();
        head.cb(null);
      }
    }

    if (this.pendingOut.length === 0 && this.finalCb !== null && !this.localEnded) {
      this.localEnded = true;
      const ok = this.owner.sendFrame(
        this.networkId,
        this.nodeId,
        encodeHostedFrame(HostedFrameType.FIN, this.connHash, this.sendSeq++),
      );
      const cb = this.finalCb;
      this.finalCb = null;
      cb(ok ? null : new Error('peer tunnel disconnected'));
      if (!ok) {
        this.destroy(new Error('peer tunnel disconnected'));
        return;
      }
      if (this.remoteEnded) {
        this.closeWithoutRst();
      }
    }
  }

  private rejectPendingWrites(err: Error): void {
    while (this.pendingOut.length > 0) {
      const entry = this.pendingOut.shift()!;
      entry.cb(err);
    }
    if (this.finalCb !== null) {
      const cb = this.finalCb;
      this.finalCb = null;
      cb(err);
    }
  }

  private closeWithoutRst(): void {
    if (this.streamClosed) return;
    this.streamClosed = true;
    this.clearTimers();
    this.owner.deleteStream(this.streamKey, this.networkId, this.nodeId);
  }

  abortFromDisconnect(err: Error): void {
    this.abortWithError(err);
  }

  private abortWithError(err: Error): void {
    if (this.streamClosed) return;
    this.streamClosed = true;
    this.clearTimers();
    this.owner.deleteStream(this.streamKey, this.networkId, this.nodeId);
    if (!this.opened) {
      const reject = this.onOpenReject;
      this.onOpenResolve = null;
      this.onOpenReject = null;
      reject?.(err);
    }
    this.rejectPendingWrites(err);
    if (!this.destroyed) {
      super.destroy(err);
    }
  }

  override _destroy(err: Error | null, callback: (error?: Error | null) => void): void {
    const clean = this.localEnded && this.remoteEnded && err === null;
    if (!this.streamClosed) {
      this.streamClosed = true;
      this.clearTimers();
      this.owner.deleteStream(this.streamKey, this.networkId, this.nodeId);
      if (!clean) {
        this.owner.sendFrame(
          this.networkId,
          this.nodeId,
          encodeHostedFrame(HostedFrameType.RST, this.connHash, 0),
        );
      }
    }
    this.rejectPendingWrites(err ?? new Error('tunnel stream destroyed'));
    if (!this.opened && this.onOpenReject !== null) {
      const reject = this.onOpenReject;
      this.onOpenResolve = null;
      this.onOpenReject = null;
      reject(err ?? new Error('tunnel stream destroyed'));
    }
    callback(err);
  }
}

function memberCountKey(networkId: string, nodeId: string): string {
  return `${networkId}|${nodeId}`;
}

export class SelfHostedPwaTunnel {
  private readonly hub: PwaTunnelHubBridge;
  private readonly streams = new Map<string, TunnelDuplex>();
  private readonly streamsByMember = new Map<string, Set<TunnelDuplex>>();
  private readonly routes = new Map<string, RouteReadinessRecord>();

  constructor(hub: PwaTunnelHubBridge) {
    this.hub = hub;
  }

  setRouteReady(routeId: string, networkId: string, nodeId: string, ready: boolean, generation = 1): void {
    this.routes.set(routeId, {
      routeId,
      networkId,
      nodeId,
      ready,
      generation: Number.isInteger(generation) && generation >= 1 ? generation : 1,
      updatedAt: Date.now(),
    });
  }

  getRouteGeneration(routeId: string): number {
    return this.routes.get(routeId)?.generation ?? 1;
  }

  isRouteReady(routeId: string, networkId: string, nodeId: string): boolean {
    if (!this.hub.isPeerOnline(networkId, nodeId)) return false;
    const rec = this.routes.get(routeId);
    return rec !== undefined && rec.networkId === networkId && rec.nodeId === nodeId && rec.ready;
  }

  handlePeerBinaryFrame(networkId: string, nodeId: string, buf: Buffer): boolean {
    const frame = decodeHostedFrame(buf);
    if (frame === null) return false;
    const key = `${networkId}|${nodeId}|${frame.connHash >>> 0}`;
    const stream = this.streams.get(key);
    if (stream === undefined) {
      if (frame.type !== HostedFrameType.RST) {
        this.hub.sendHostedFrame(
          networkId,
          nodeId,
          encodeHostedFrame(HostedFrameType.RST, frame.connHash >>> 0, 0),
        );
      }
      return true;
    }
    stream.handleFrame(frame);
    return true;
  }

  onPeerDisconnected(networkId: string, nodeId: string): void {
    for (const [routeId, rec] of this.routes) {
      if (rec.networkId === networkId && rec.nodeId === nodeId) {
        this.routes.set(routeId, { ...rec, ready: false, updatedAt: Date.now() });
      }
    }
    const mKey = memberCountKey(networkId, nodeId);
    const active = this.streamsByMember.get(mKey);
    if (active === undefined) return;
    for (const stream of [...active]) {
      stream.abortFromDisconnect(new Error('peer disconnected'));
    }
  }

  /** @internal */
  sendFrame(networkId: string, nodeId: string, buf: Buffer): boolean {
    return this.hub.sendHostedFrame(networkId, nodeId, buf);
  }

  /** @internal */
  consumeTraffic(
    networkId: string,
    nodeId: string,
    bytes: number,
    onLeaseSettled?: (ready: boolean) => void,
  ): ConsumeTrafficResult {
    return (
      this.hub.consumeTunnelTraffic?.(networkId, nodeId, bytes, onLeaseSettled) ?? {
        allowed: true,
        retryAfterMs: 0,
      }
    );
  }

  /** @internal */
  deleteStream(streamKey: string, networkId: string, nodeId: string): void {
    const stream = this.streams.get(streamKey);
    if (stream === undefined) return;
    this.streams.delete(streamKey);
    const mKey = memberCountKey(networkId, nodeId);
    const set = this.streamsByMember.get(mKey);
    if (set !== undefined) {
      set.delete(stream);
      if (set.size === 0) this.streamsByMember.delete(mKey);
    }
  }

  private allocateConnHash(networkId: string, nodeId: string): number | null {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = randomBytes(4).readUInt32BE(0) || 1;
      const key = `${networkId}|${nodeId}|${candidate}`;
      if (!this.streams.has(key)) return candidate;
    }
    return null;
  }

  private async openStream(opts: {
    networkId: string;
    nodeId: string;
    routeId: string;
    generation: number;
    sni: string;
    clientIp: string;
  }): Promise<TunnelDuplex> {
    const mKey = memberCountKey(opts.networkId, opts.nodeId);
    const active = this.streamsByMember.get(mKey);
    if (active !== undefined && active.size >= HOSTED_MAX_CONNS_PER_DEVICE) {
      throw new Error('too many concurrent tunnel connections for device');
    }
    const connHash = this.allocateConnHash(opts.networkId, opts.nodeId);
    if (connHash === null) {
      throw new Error('failed to allocate tunnel connection hash');
    }
    const streamKey = `${opts.networkId}|${opts.nodeId}|${connHash}`;
    const duplex = new TunnelDuplex(this, {
      streamKey,
      networkId: opts.networkId,
      nodeId: opts.nodeId,
      connHash,
    });
    this.streams.set(streamKey, duplex);
    let memberSet = this.streamsByMember.get(mKey);
    if (memberSet === undefined) {
      memberSet = new Set();
      this.streamsByMember.set(mKey, memberSet);
    }
    memberSet.add(duplex);

    const connId = randomBytes(8).toString('hex');
    const openPayload = encodeOpenPayload({
      v: 1,
      routeId: opts.routeId,
      generation: opts.generation,
      connId,
      sni: opts.sni,
      clientIp: opts.clientIp,
      transport: 'plain-http',
    });
    const openFrame = encodeHostedFrame(HostedFrameType.OPEN, connHash, HOSTED_DEFAULT_WINDOW_BYTES, openPayload);
    if (!this.hub.sendHostedFrame(opts.networkId, opts.nodeId, openFrame)) {
      duplex.abortFromDisconnect(new Error('peer offline'));
      throw new Error('peer offline');
    }
    return duplex.waitForOpen();
  }

  private checkTargetAvailability(
    target: PwaTunnelTarget | null,
    routeId: string,
    state: PwaTunnelState,
  ): { ok: true } | { ok: false; status: 404 | 503; titleZh: string; titleEn: string; bodyZh: string; bodyEn: string } {
    if (state.status !== 'ready') {
      return {
        ok: false,
        status: 503,
        titleZh: '手机 PWA 隧道未就绪',
        titleEn: 'Mobile PWA Tunnel Not Ready',
        bodyZh: '网关的泛域名手机访问尚未就绪，请联系网关管理员完成配置。',
        bodyEn: 'Wildcard mobile PWA access is not ready on this gateway. Please contact the administrator.',
      };
    }
    if (target === null || target.status === 'revoked') {
      return {
        ok: false,
        status: 404,
        titleZh: '设备未找到',
        titleEn: 'Device Not Found',
        bodyZh: '该子域名未绑定任何有效设备，请检查访问链接或设备列表中的最新地址。',
        bodyEn: 'No active device matches this subdomain. Please verify the address from the device console.',
      };
    }
    if (target.status !== 'authorized') {
      return {
        ok: false,
        status: 503,
        titleZh: '设备当前不可用',
        titleEn: 'Device Unavailable',
        bodyZh: '目标设备当前处于待审批或暂停状态，暂无法建立手机连接。',
        bodyEn: 'This device is currently paused or awaiting approval and cannot accept mobile sessions.',
      };
    }
    if (!this.hub.isPeerOnline(target.networkId, target.nodeId)) {
      return {
        ok: false,
        status: 503,
        titleZh: '桌面端当前离线',
        titleEn: 'Desktop Offline',
        bodyZh: '请确保目标电脑已开机、运行 Zen Remote 并保持网络连接，页面恢复后可重试。',
        bodyEn: 'Please ensure Zen Remote is running and online on the target desktop, then retry.',
      };
    }
    const rec = this.routes.get(routeId);
    if (rec !== undefined && !rec.ready) {
      return {
        ok: false,
        status: 503,
        titleZh: '桌面端隧道尚未就绪',
        titleEn: 'Desktop Tunnel Starting',
        bodyZh: '目标设备已连上网关，正在初始化本地服务，请稍候几秒后刷新重试。',
        bodyEn: 'The desktop is connected and initializing its local endpoint. Refresh in a few seconds.',
      };
    }
    return { ok: true };
  }

  private async openPreparedTarget(opts: {
    req: IncomingMessage;
    target: PwaTunnelTarget | null;
    routeId: string | null;
    state: PwaTunnelState;
    fqdn: string;
    clientIp: string;
    fallbackEn: string;
    fallbackZh: string;
  }): Promise<
    | { ok: true; duplex: TunnelDuplex; target: PwaTunnelTarget; routeId: string; hostHeader: string }
    | { ok: false; status: 404 | 503; titleZh: string; titleEn: string; bodyZh: string; bodyEn: string; detail?: string }
  > {
    const routeKey = opts.routeId ?? '';
    const check = this.checkTargetAvailability(opts.target, routeKey, opts.state);
    if (!check.ok) return check;
    const target = opts.target!;
    const routeId = opts.routeId!;
    const hostHeader = typeof opts.req.headers['host'] === 'string' && opts.req.headers['host'].length > 0 ? opts.req.headers['host'] : opts.fqdn;
    try {
      const duplex = await this.openStream({
        networkId: target.networkId,
        nodeId: target.nodeId,
        routeId,
        generation: this.getRouteGeneration(routeId),
        sni: opts.fqdn,
        clientIp: opts.clientIp,
      });
      return { ok: true, duplex, target, routeId, hostHeader };
    } catch (err) {
      return {
        ok: false,
        status: 503,
        titleZh: '桌面端暂时无法连接',
        titleEn: 'Desktop Unreachable',
        bodyZh: opts.fallbackZh,
        bodyEn: opts.fallbackEn,
        detail: err instanceof Error ? err.message : undefined,
      };
    }
  }

  async handleHttpRequest(opts: {
    req: IncomingMessage;
    res: ServerResponse;
    target: PwaTunnelTarget | null;
    routeId: string | null;
    state: PwaTunnelState;
    fqdn: string;
    clientIp: string;
  }): Promise<void> {
    const { req, res } = opts;
    const requestHostHeader =
      typeof req.headers['host'] === 'string' && req.headers['host'].length > 0 ? req.headers['host'] : opts.fqdn;
    const method = (req.method ?? 'GET').toUpperCase();
    if (!SAFE_HTTP_METHODS.has(method) && isCrossOriginTunnelRequest(req.headers, requestHostHeader)) {
      sendHtmlError(
        res,
        403,
        '跨源请求被拒绝',
        'Cross-Origin Request Blocked',
        '该请求来源与当前设备域名不一致，已被网关拦截。',
        'This request origin does not match the target device host and was blocked by the gateway.',
      );
      return;
    }
    const prepared = await this.openPreparedTarget({
      ...opts,
      fallbackZh: '无法连接到目标桌面端本地服务，请确认桌面端正常运行后刷新。',
      fallbackEn: 'Failed to reach the desktop endpoint over the gateway link.',
    });
    if (!prepared.ok) {
      sendHtmlError(res, prepared.status, prepared.titleZh, prepared.titleEn, prepared.bodyZh, prepared.bodyEn, prepared.detail);
      return;
    }
    const { duplex, hostHeader } = prepared;

    const sanitizedHeaders = sanitizeTunnelRequestHeaders(req.headers, {
      clientIp: opts.clientIp,
      hostHeader,
      preserveUpgrade: false,
    });
    sanitizedHeaders['connection'] = 'close';

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };

      const proxyReq = http.request(
        {
          method: req.method ?? 'GET',
          path: req.url ?? '/',
          headers: sanitizedHeaders,
          createConnection: () => duplex,
        },
        (proxyRes) => {
          if (res.headersSent) {
            proxyRes.resume();
            done();
            return;
          }
          res.statusCode = proxyRes.statusCode ?? 502;
          for (const [key, value] of Object.entries(proxyRes.headers)) {
            if (value === undefined) continue;
            if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
            res.setHeader(key, value);
          }
          proxyRes.on('aborted', () => {
            if (!res.destroyed) res.destroy();
            done();
          });
          proxyRes.on('error', () => {
            if (!res.destroyed) res.destroy();
            done();
          });
          proxyRes.on('close', () => {
            if (!proxyRes.complete && !res.destroyed) res.destroy();
            done();
          });
          res.on('close', done);
          proxyRes.pipe(res);
        },
      );

      proxyReq.on('error', (err) => {
        if (!res.headersSent) {
          sendHtmlError(
            res,
            503,
            '连接桌面端时中断',
            'Upstream Stream Interrupted',
            '桌面端处理请求时连接中断，请刷新重试。',
            'Connection to the desktop endpoint was interrupted.',
            err.message,
          );
        } else if (!res.destroyed) {
          res.destroy();
        }
        done();
      });

      res.on('close', () => {
        if (!res.writableEnded && !proxyReq.destroyed) {
          proxyReq.destroy();
        }
        done();
      });

      req.on('aborted', () => {
        if (!proxyReq.destroyed) proxyReq.destroy();
        if (!duplex.destroyed) duplex.destroy();
        done();
      });

      req.pipe(proxyReq);
    });
  }

  async handleUpgradeRequest(opts: {
    req: IncomingMessage;
    socket: Duplex;
    head: Buffer;
    target: PwaTunnelTarget | null;
    routeId: string | null;
    state: PwaTunnelState;
    fqdn: string;
    clientIp: string;
  }): Promise<void> {
    const { req, socket, head } = opts;
    const requestHostHeader =
      typeof req.headers['host'] === 'string' && req.headers['host'].length > 0 ? req.headers['host'] : opts.fqdn;
    if (isCrossOriginTunnelRequest(req.headers, requestHostHeader)) {
      const html = renderTunnelErrorHtml({
        status: 403,
        titleZh: '跨源连接被拒绝',
        titleEn: 'Cross-Origin Upgrade Blocked',
        bodyZh: '该 WebSocket 来源与当前设备域名不一致，已被网关拦截。',
        bodyEn: 'This WebSocket origin does not match the target device host and was blocked by the gateway.',
      });
      writeRawUpgradeError(socket, 403, 'Forbidden', html);
      return;
    }
    const prepared = await this.openPreparedTarget({
      ...opts,
      fallbackZh: '无法建立实时 WebSocket 隧道。',
      fallbackEn: 'Failed to open WebSocket tunnel stream.',
    });
    if (!prepared.ok) {
      const html = renderTunnelErrorHtml(prepared);
      writeRawUpgradeError(socket, prepared.status, prepared.status === 404 ? 'Not Found' : 'Service Unavailable', html);
      return;
    }
    const { duplex, hostHeader } = prepared;

    const sanitizedHeaders = sanitizeTunnelRequestHeaders(req.headers, {
      clientIp: opts.clientIp,
      hostHeader,
      preserveUpgrade: true,
    });
    const headerLines: string[] = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`];
    for (const [key, value] of Object.entries(sanitizedHeaders)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) headerLines.push(`${key}: ${item}`);
      } else {
        headerLines.push(`${key}: ${value}`);
      }
    }
    const rawUpgradeHead = Buffer.from(`${headerLines.join('\r\n')}\r\n\r\n`, 'latin1');

    if (socket.destroyed) {
      duplex.destroy();
      return;
    }

    duplex.write(rawUpgradeHead);
    if (head.length > 0) {
      duplex.write(head);
    }

    const closeBoth = (): void => {
      if (!duplex.destroyed) duplex.destroy();
      if (!socket.destroyed) socket.destroy();
    };
    socket.on('error', closeBoth);
    socket.once('close', closeBoth);
    duplex.on('error', closeBoth);
    duplex.once('close', closeBoth);
    socket.pipe(duplex);
    duplex.pipe(socket);
  }
}
