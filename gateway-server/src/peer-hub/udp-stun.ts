// 双 UDP 端口轻量 STUN 与打洞协调（PG-5）。
// 绑定主端口（默认与 HTTP 同号的 19393/udp）与可选辅助端口（默认 19394/udp，
// 传 0 跳过）。节点发来签过名的 JSON 探测包，网关校验自证明签名（防伪造
// 反射更新）后「原路回包」它的反射地址；同一 (networkId, nodeId) 在短窗口内
// 先后命中主、辅两个端口时按端口映射行为分类 NAT：
//   两次反射 (ip, port) 完全一致            → 'cone'（与节点上报 lanEndpoints
//                                             完全一致则为 'public'——地址不
//                                             经 NAT，探测只是自我确认）
//   反射 ip 一致而 port 不同（或 ip 也变）  → 'symmetric'（每目标新映射，
//                                             打洞命中率极低，走中继为主）
// 判定结果经 onNatDetected 回调交给 ws-hub（更新内存端点与 natType、排入
// 遥测刷盘、推控制台 SSE）。解析失败的包静默丢弃——UDP 上垃圾是常态。
import { createSocket } from 'node:dgram';
import type { RemoteInfo, Socket, SocketOptions } from 'node:dgram';
import net from 'node:net';

import { normalizeNetworkId, normalizeNodeId, normalizePublicKeyHex, verifyStunProbeSignature } from './peer-crypto.js';

export type ServerPortRole = 'primary' | 'alt';

export interface UdpStunDropCounters {
  oversized: number;
  empty: number;
  malformedJson: number;
  invalidProbeFields: number;
  binaryRateLimited: number;
  invalidBinaryStun: number;
  expiredTimestamp: number;
  unadmittedNode: number;
  invalidSignature: number;
  /** Valid probes whose admission token rotated between signature verification
   *  and the post-send admission re-check (regardless of whether `socket.send`
   *  succeeded or errored); the NAT observation is discarded. */
  staleAdmission: number;
}

export interface UdpStunStats {
  receivedPackets: number;
  /** RFC 5389 binding requests whose reply `socket.send` callback succeeded. */
  binaryStunReplied: number;
  /** Signed JSON `stun-probe` requests whose reply `socket.send` callback succeeded. */
  jsonProbesReplied: number;
  /** Reply sends that failed (async callback error or synchronous throw). These
   *  never increment the two replied counters above. */
  replySendErrors: number;
  drops: UdpStunDropCounters;
}

export interface NatObservation {
  networkId: string;
  nodeId: string;
  natType: 'cone' | 'symmetric' | 'public' | 'unknown';
  reflexiveIp: string;
  reflexivePort: number;
  serverPortRole: ServerPortRole;
  portDelta?: number;
  generation?: number;
}

export interface UdpStunOptions {
  /** 主 UDP 端口（0 交由内核分配——测试用） */
  primaryPort: number;
  /** 辅助 UDP 端口：null/undefined = 不开辅助口（主口探测照常应答并立即发布
   *  反射端点，natType=unknown，判不出 NAT 分类）；0 = 内核分配随机端口；
   *  正数 = 固定端口。配置层 `udpAltPort === 0 表示关闭` 的语义由组合根映射成
   *  null */
  altPort?: number | null;
  /** 绑定地址，缺省双栈 '::'（IPv6 不可用时自动回退 '0.0.0.0'） */
  host?: string;
  /** Optional socket factory override for tests */
  createSocket?: typeof createSocket;
  /** 同一节点主/辅两次探测的最大间隔，默认 10000ms */
  windowMs?: number;
  /** 时间戳新鲜度窗口（±，默认 5 分钟，与入网签名一致） */
  timestampWindowMs?: number;
  now?: () => number;
  /** NAT 判定回调；抛错只记一次判定失败，不影响 UDP 服务 */
  onNatDetected: (record: NatObservation) => void;
  /** Production must bind the hub's live admission check. Omission is standalone
   * stateless STUN mode (also used by isolated protocol tests), not gateway authorization.
   * Return a stable token for this connection, a new token on replacement, or null to deny. */
  admitProbe?: (networkId: string, nodeId: string, publicKeyHex: string, generation?: number) => symbol | null;
  /** 查询节点上报的 lanEndpoints（`ip:port` 字符串数组），用于 public 判定 */
  lanEndpointsLookup?: (networkId: string, nodeId: string) => readonly string[];
}

interface ProbeSlot {
  admission: symbol;
  nonce: string;
  at: number;
  probeAt: number;
  ip: string;
  port: number;
}

/** 一个 (networkId|nodeId) 的双端口探测槽位；NAT 分类只由当前新鲜的主辅
 *  配对现场计算，无跨窗口缓存（PC-02 fix1） */
interface SlotEntry {
  primary?: ProbeSlot;
  alt?: ProbeSlot;
}

const MAX_PACKET_BYTES = 1024;
const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_RESPONSE = 0x0101;
const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;

function parseIpv4Bytes(ip: string): Buffer | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out = Buffer.allocUnsafe(4);
  for (let i = 0; i < 4; i += 1) {
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out[i] = n;
  }
  return out;
}

function parseIpv6Bytes(raw: string): Buffer | null {
  const ip = raw.split('%')[0] ?? raw;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const out = Buffer.allocUnsafe(16);
  for (let i = 0; i < 8; i += 1) {
    const val = parseInt(groups[i]!, 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
    out.writeUInt16BE(val, i * 2);
  }
  return out;
}

export function buildRfc5389BindingResponse(buf: Buffer, rinfo: { address: string; port: number }): Buffer | null {
  if (buf.length < 20) return null;
  const msgType = buf.readUInt16BE(0);
  if ((msgType & 0xc000) !== 0 || msgType !== STUN_BINDING_REQUEST) return null;
  const msgLen = buf.readUInt16BE(2);
  if (msgLen % 4 !== 0 || 20 + msgLen !== buf.length) return null;
  if (buf.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;

  const normalizedIp = rinfo.address.replace(/^::ffff:/i, '');
  const ipv4 = parseIpv4Bytes(normalizedIp);
  const ipv6 = ipv4 === null ? parseIpv6Bytes(normalizedIp) : null;
  if (ipv4 === null && ipv6 === null) return null;

  const xPort = (rinfo.port ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff;
  const attrLen = ipv4 !== null ? 8 : 20;
  const resp = Buffer.allocUnsafe(20 + 4 + attrLen);
  resp.writeUInt16BE(STUN_BINDING_RESPONSE, 0);
  resp.writeUInt16BE(4 + attrLen, 2);
  resp.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  buf.copy(resp, 8, 8, 20);

  resp.writeUInt16BE(STUN_ATTR_XOR_MAPPED_ADDRESS, 20);
  resp.writeUInt16BE(attrLen, 22);
  resp.writeUInt8(0x00, 24);
  resp.writeUInt8(ipv4 !== null ? 0x01 : 0x02, 25);
  resp.writeUInt16BE(xPort, 26);

  if (ipv4 !== null) {
    const cookieBytes = buf.subarray(4, 8);
    for (let i = 0; i < 4; i += 1) resp[28 + i] = ipv4[i]! ^ cookieBytes[i]!;
  } else {
    const mask = buf.subarray(4, 20);
    for (let i = 0; i < 16; i += 1) resp[28 + i] = ipv6![i]! ^ mask[i]!;
  }
  return resp;
}

const STUN_BINARY_WINDOW_MS = 10_000;
const STUN_BINARY_MAX_PACKETS = 30;
const STUN_BINARY_MAX_IPS = 10_000;
const IPV6_UNAVAILABLE_CODES = new Set([
  'EAFNOSUPPORT',
  'EPROTONOSUPPORT',
  'EADDRNOTAVAIL',
  'EINVAL',
  'ENOPROTOOPT',
]);

export function normalizePeerAddress(address: string): string {
  const match = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return match !== null ? match[1]! : address;
}

function isIpv6UnavailableError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && IPV6_UNAVAILABLE_CODES.has(code);
}

function closeSocketQuietly(socket: Socket | null): void {
  if (socket === null) return;
  try {
    socket.close();
  } catch {
  }
}

export class UdpStunService {
  private readonly options: UdpStunOptions;
  private readonly windowMs: number;
  private readonly timestampWindowMs: number;
  private readonly now: () => number;
  private readonly standaloneAdmission = Symbol();
  private primary: Socket | null = null;
  private alt: Socket | null = null;
  /** (networkId|nodeId) → 主/辅两个端口最近一次探测与代次内已判出的分类 */
  private readonly slots = new Map<string, SlotEntry>();
  /** Per-IP window counters for binary RFC 5389 STUN packets. */
  private readonly binaryStunRates = new Map<string, { windowStart: number; count: number }>();
  private receivedPackets = 0;
  private binaryStunReplied = 0;
  private jsonProbesReplied = 0;
  private replySendErrors = 0;
  private readonly drops: UdpStunDropCounters = {
    oversized: 0,
    empty: 0,
    malformedJson: 0,
    invalidProbeFields: 0,
    binaryRateLimited: 0,
    invalidBinaryStun: 0,
    expiredTimestamp: 0,
    unadmittedNode: 0,
    invalidSignature: 0,
    staleAdmission: 0,
  };

  constructor(options: UdpStunOptions) {
    this.options = options;
    this.windowMs = options.windowMs ?? 10_000;
    this.timestampWindowMs = options.timestampWindowMs ?? 5 * 60_000;
    this.now = options.now ?? Date.now;
  }

  getStats(): UdpStunStats {
    return {
      receivedPackets: this.receivedPackets,
      binaryStunReplied: this.binaryStunReplied,
      jsonProbesReplied: this.jsonProbesReplied,
      replySendErrors: this.replySendErrors,
      drops: { ...this.drops },
    };
  }

  /**
   * Send one reply and report whether the socket accepted it. The replied
   * counters only advance for `true`; every failure path (callback error or
   * synchronous throw) increments `replySendErrors` exactly once.
   */
  private sendReply(socket: Socket, payload: Buffer, rinfo: RemoteInfo): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        if (!ok) this.replySendErrors += 1;
        resolve(ok);
      };
      try {
        socket.send(payload, rinfo.port, rinfo.address, (err?: Error | null) => finish(!err));
      } catch {
        finish(false);
      }
    });
  }

  /** 绑定两个（或单个）UDP 端口，返回实际端口（port=0 时为内核分配值） */
  async bind(): Promise<{ primaryPort: number; altPort: number | null }> {
    const explicitHost = this.options.host;
    const altPort = this.options.altPort;

    if (explicitHost === undefined) {
      try {
        return await this.bindPair({ type: 'udp6', ipv6Only: false }, '::', altPort);
      } catch (err) {
        if (!isIpv6UnavailableError(err)) throw err;
        return await this.bindPair({ type: 'udp4' }, '0.0.0.0', altPort);
      }
    }

    const strippedHost =
      explicitHost.startsWith('[') && explicitHost.endsWith(']')
        ? explicitHost.slice(1, -1)
        : explicitHost;
    if (net.isIPv6(strippedHost)) {
      return await this.bindPair(
        { type: 'udp6', ipv6Only: strippedHost !== '::' },
        strippedHost,
        altPort,
      );
    }
    return await this.bindPair({ type: 'udp4' }, strippedHost, altPort);
  }

  private async bindPair(
    socketOptions: SocketOptions,
    host: string,
    altPort: number | null | undefined,
  ): Promise<{ primaryPort: number; altPort: number | null }> {
    const makeSocket = this.options.createSocket ?? createSocket;
    let primary: Socket | null = null;
    let alt: Socket | null = null;
    try {
      primary = makeSocket(socketOptions);
      primary.on('message', (buf, rinfo) => void this.handlePacket(primary as Socket, 'primary', buf, rinfo));
      primary.on('error', () => {/* 单包错误不影响服务；socket 级错误下次 bind 暴露 */});
      await this.listen(primary, this.options.primaryPort, host);

      if (altPort !== null && altPort !== undefined) {
        alt = makeSocket(socketOptions);
        alt.on('message', (buf, rinfo) => void this.handlePacket(alt as Socket, 'alt', buf, rinfo));
        alt.on('error', () => {});
        await this.listen(alt, altPort, host);
      }
    } catch (err) {
      closeSocketQuietly(alt);
      closeSocketQuietly(primary);
      throw err;
    }
    this.primary = primary;
    this.alt = alt;
    return {
      primaryPort: this.primary.address().port,
      altPort: this.alt !== null ? this.alt.address().port : null,
    };
  }

  private listen(socket: Socket, port: number, host: string): Promise<void> {
    return new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(port, host, () => {
        socket.removeListener('error', reject);
        resolve();
      });
    });
  }

  private allowBinaryStun(address: string, now: number): boolean {
    const existing = this.binaryStunRates.get(address);
    if (existing !== undefined && now - existing.windowStart < STUN_BINARY_WINDOW_MS) {
      if (existing.count >= STUN_BINARY_MAX_PACKETS) return false;
      existing.count += 1;
      return true;
    }
    if (existing !== undefined) {
      this.binaryStunRates.delete(address);
    } else if (this.binaryStunRates.size >= STUN_BINARY_MAX_IPS) {
      for (const [key, entry] of this.binaryStunRates) {
        if (now - entry.windowStart >= STUN_BINARY_WINDOW_MS) {
          this.binaryStunRates.delete(key);
        }
        if (this.binaryStunRates.size < STUN_BINARY_MAX_IPS) break;
      }
      while (this.binaryStunRates.size >= STUN_BINARY_MAX_IPS) {
        const oldest = this.binaryStunRates.keys().next().value;
        if (oldest === undefined) break;
        this.binaryStunRates.delete(oldest);
      }
    }
    this.binaryStunRates.set(address, { windowStart: now, count: 1 });
    return true;
  }

  private async handlePacket(socket: Socket, role: ServerPortRole, buf: Buffer, rinfo: RemoteInfo): Promise<void> {
    this.receivedPackets += 1;
    if (buf.length > MAX_PACKET_BYTES) {
      this.drops.oversized += 1;
      return;
    }
    if (buf.length === 0) {
      this.drops.empty += 1;
      return;
    }
    const peerIp = normalizePeerAddress(rinfo.address);
    if (buf[0] !== 0x7b) {
      if (!this.allowBinaryStun(peerIp, this.now())) {
        this.drops.binaryRateLimited += 1;
        return;
      }
      const stunReply = buildRfc5389BindingResponse(buf, rinfo);
      if (stunReply !== null) {
        if (await this.sendReply(socket, stunReply, rinfo)) this.binaryStunReplied += 1;
      } else {
        this.drops.invalidBinaryStun += 1;
      }
      return;
    }
    let parsed: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(buf.toString('utf8'));
      if (typeof value !== 'object' || value === null) {
        this.drops.malformedJson += 1;
        return;
      }
      parsed = value as Record<string, unknown>;
    } catch {
      this.drops.malformedJson += 1;
      return;
    }
    if (parsed['type'] !== 'stun-probe') {
      this.drops.invalidProbeFields += 1;
      return;
    }
    const networkId = normalizeNetworkId(parsed['networkId']);
    const nodeId = normalizeNodeId(parsed['nodeId']);
    const publicKeyHex = normalizePublicKeyHex(parsed['publicKeyHex']);
    const nonce = typeof parsed['nonce'] === 'string' ? parsed['nonce'] : null;
    const timestamp = typeof parsed['timestamp'] === 'number' ? parsed['timestamp'] : null;
    const signatureHex = typeof parsed['signatureHex'] === 'string' ? parsed['signatureHex'] : null;
    const generation = parsed['generation'];
    if (generation !== undefined && (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation <= 0)) {
      this.drops.invalidProbeFields += 1;
      return;
    }
    if (networkId === null || nodeId === null || publicKeyHex === null) {
      this.drops.invalidProbeFields += 1;
      return;
    }
    if (nonce === null || timestamp === null || signatureHex === null) {
      this.drops.invalidProbeFields += 1;
      return;
    }
    if (!Number.isFinite(timestamp) || Math.abs(this.now() - timestamp) > this.timestampWindowMs) {
      this.drops.expiredTimestamp += 1;
      return;
    }

    const admitted = () => this.options.admitProbe === undefined
      ? this.standaloneAdmission : this.options.admitProbe(networkId, nodeId, publicKeyHex, generation);
    const admission = admitted();
    if (admission === null) {
      this.drops.unadmittedNode += 1;
      return;
    }

    if (!verifyStunProbeSignature({
      networkId,
      nodeId,
      publicKeyHex,
      nonce,
      timestamp,
      signatureHex,
      generation,
    })) {
      this.drops.invalidSignature += 1;
      return;
    }

    const normalizedNonce = nonce.toLowerCase();
    // 先原路回包再分类——反射应答不依赖对方是否探测过另一个端口
    const reply = Buffer.from(JSON.stringify({
      type: 'stun-reply',
      nonce: normalizedNonce,
      reflexiveIp: peerIp,
      reflexivePort: rinfo.port,
      serverPortRole: role,
    }));
    if (await this.sendReply(socket, reply, rinfo)) this.jsonProbesReplied += 1;

    // A disable/re-enable or same-identity reconnect invalidates this pending reply.
    if (admitted() !== admission) {
      this.drops.staleAdmission += 1;
      return;
    }
    this.classify(networkId, nodeId, role, peerIp, rinfo.port, admission, normalizedNonce, timestamp, generation);
  }

  /**
   * 记录本次探测并发布 NAT 观察（PC-02）：
   *
   * - 主口观察：路由反射端点的唯一事实来源，无论辅口是否配对都立即发布——
   *   配对成功发布 cone/public/symmetric，未配对发布 unknown。
   * - 辅助口观察：只记槽位等主口配对；配对成功补充分类，端点仍取主口观察，
   *   绝不冒充主口端点发布。
   * - 配对要求：两端口观察同代（同一连接准入 token）、同轮（同一 nonce）
   *   且都在窗口内（fix1：分类无跨窗口缓存，过窗即诚实降级 unknown）。
   */
  private classify(
    networkId: string,
    nodeId: string,
    role: ServerPortRole,
    ip: string,
    port: number,
    admission: symbol,
    nonce: string,
    probeAt: number,
    generation?: number,
  ): void {
    const key = `${networkId}|${nodeId}`;
    const entry: SlotEntry = this.slots.get(key) ?? {};
    const now = this.now();
    // 惰性清扫：条目一多就顺手裁掉窗口外的，防长期运行内存缓涨
    if (this.slots.size > 1024) {
      for (const [k, v] of this.slots) {
        const fresh = (v.primary !== undefined && now - v.primary.at <= this.windowMs)
          || (v.alt !== undefined && now - v.alt.at <= this.windowMs);
        if (!fresh) this.slots.delete(k);
      }
    }
    if (role === 'alt') {
      const freshPrimary =
        entry.primary !== undefined &&
        entry.primary.admission === admission &&
        now - entry.primary.at <= this.windowMs
          ? entry.primary
          : undefined;
      const freshAlt =
        entry.alt !== undefined &&
        entry.alt.admission === admission &&
        now - entry.alt.at <= this.windowMs
          ? entry.alt
          : undefined;
      const matchesCurrentPrimary =
        freshPrimary !== undefined &&
        freshPrimary.nonce === nonce &&
        (freshAlt === undefined || freshPrimary.at >= freshAlt.at);
      const staleAgainstAlt =
        freshAlt !== undefined &&
        freshAlt.nonce !== nonce &&
        probeAt < freshAlt.probeAt;
      const staleAgainstPrimary =
        freshPrimary !== undefined &&
        freshPrimary.nonce !== nonce &&
        probeAt < freshPrimary.probeAt;
      if (!matchesCurrentPrimary && (staleAgainstAlt || staleAgainstPrimary)) {
        return;
      }
    }
    entry[role] = { admission, nonce, at: now, probeAt, ip, port };
    this.slots.set(key, entry);

    const primary = entry['primary'];
    const alt = entry['alt'];
    if (
      primary === undefined || alt === undefined ||
      primary.admission !== alt.admission ||
      primary.nonce !== alt.nonce ||
      now - primary.at > this.windowMs ||
      now - alt.at > this.windowMs
    ) {
      // 未配对（缺另一口 / 跨代次 / 跨轮次 / 超窗）。只辅助口可达不发布——等主口；
      // 主口立即发布（反射端点是路由事实，分类未定时 natType=unknown）
      if (role !== 'primary') return;
      this.publish(networkId, nodeId, 'unknown', ip, port, role, generation);
      return;
    }

    const natType = this.comparePair(networkId, nodeId, primary, alt);
    const portDelta = primary.ip === alt.ip && primary.port !== alt.port
      ? alt.port - primary.port
      : undefined;
    // 反射端点一律取主口观察（NAT 分类才比较主辅结果）
    this.publish(networkId, nodeId, natType, primary.ip, primary.port, role, generation, portDelta);
  }

  /** 主辅两次反射比对判定 NAT 类型（判定口径不变） */
  private comparePair(networkId: string, nodeId: string, primary: ProbeSlot, alt: ProbeSlot): 'cone' | 'symmetric' | 'public' {
    if (primary.ip === alt.ip && primary.port === alt.port) {
      const lan = this.options.lanEndpointsLookup?.(networkId, nodeId) ?? [];
      const isPublic =
        lan.includes(`${primary.ip}:${primary.port}`) ||
        (primary.ip.includes(':') && lan.includes(`[${primary.ip}]:${primary.port}`));
      return isPublic ? 'public' : 'cone';
    }
    return 'symmetric';
  }

  /** 发布一条 NAT 观察；观察方故障不影响 UDP 服务 */
  private publish(
    networkId: string,
    nodeId: string,
    natType: NatObservation['natType'],
    ip: string,
    port: number,
    role: ServerPortRole,
    generation?: number,
    portDelta?: number,
  ): void {
    try {
      this.options.onNatDetected({
        networkId,
        nodeId,
        natType,
        reflexiveIp: ip,
        reflexivePort: port,
        serverPortRole: role,
        ...(portDelta === undefined ? {} : { portDelta }),
        ...(generation === undefined ? {} : { generation }),
      });
    } catch {
    }
  }

  async close(): Promise<void> {
    const sockets = [this.primary, this.alt].filter((s): s is Socket => s !== null);
    this.primary = null;
    this.alt = null;
    this.slots.clear();
    await Promise.all(
      sockets.map(
        (socket) =>
          new Promise<void>((resolve) => {
            socket.close(() => resolve());
          }),
      ),
    );
  }
}
