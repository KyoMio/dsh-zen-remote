// 中继限速与实时速率统计（PG-5）。纯内存、零 I/O；时钟可注入以便测试。
// 1. 令牌桶：按 (networkId, nodeId) 各一桶，速率实时取调用方传入的
//    relayRateKbps * 1024 bytes/s（每次 tryRelay 现算，管理员改设置即刻生效），
//    突发桶容量 = 1 秒的量。超限丢弃（背压从发送方 ACK 缺口自然回传），
//    不做排队——排队只会把打满的带宽延迟变成堆积的内存。
// 2. 5 秒滑动窗口速率：每次成功转发记一条 (时刻, 字节, 归属) 事件，写入与
//    读数时都裁掉窗口外的事件（PC-18：无人订阅读取也保持持有量有界）。
//    PC-17 单位契约：各 liveRelayKbps* 读数（含
//    API 字段 liveRelayKbps / totalLiveRelayKbps / relayKbps）数值都是
//    KB/s = 1024 字节/秒（kilobytes，不是 kilobits），与 relayRateKbps
//    配置和界面 KB/s 文案同单位：读数 = 窗口字节 / (窗口秒) / 1024，不乘 8。
//    支持按全网 / 单节点 / 无序节点对聚合，供 /topology 与 GatewayRuntimeStats。
// 3. pendingRelayBytes：自上次确认起每成员累计的中转字节。PC-19：flush 取稳定
//    批次快照（不清零），经 store.flushMemberTelemetry 落库成功后仅确认该批
//    （confirmFlushed 扣减快照量）；写失败累计原样保留，在途新到字节并入下批。
export interface RelayScope {
  networkId: string;
  nodeId: string;
  /** 可选：转发目标，供节点对聚合 */
  peerNodeId?: string;
}

export interface RateLimiterOptions {
  /** 滑动窗口宽度，默认 5000ms */
  windowMs?: number;
  /** 时钟注入，默认 Date.now */
  now?: () => number;
}

interface WindowEvent {
  at: number;
  bytes: number;
  networkId: string;
  nodeId: string;
  peerNodeId: string | undefined;
}

interface TokenBucket {
  tokens: number;
  updatedAt: number;
}

interface MemberKey {
  networkId: string;
  nodeId: string;
}

const memberKey = (m: MemberKey): string => `${m.networkId}|${m.nodeId}`;
const pairKey = (networkId: string, a: string, b: string): string =>
  a < b ? `${networkId}|${a}|${b}` : `${networkId}|${b}|${a}`;

/** 控制帧（HELLO/ACK/SACK/PING/PONG/RST）独立宽松限速：64 KiB/s 防恶意洪水，正常 SACK/握手永不误丢 */
const CONTROL_BUCKET_RATE_BYTES_PER_SEC = 64 * 1024;
/** 惰性桶清理窗口：超过此时长无流量的桶在周期扫表时淘汰，防长跑内存膨胀 */
const BUCKET_STALE_MS = 10 * 60_000;
const BUCKET_SWEEP_INTERVAL = 256;

export interface NetworkRateSnapshot {
  totalKbps: number;
  byNodeKbps: Map<string, number>;
  byPairKbps: Map<string, number>;
}

export class PeerRateLimiter {
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly trackPending: boolean;
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly controlBuckets = new Map<string, TokenBucket>();
  private readonly pending = new Map<string, { member: MemberKey; bytes: number }>();
  private readonly events: WindowEvent[] = [];
  /** events[head] 起为窗口内事件；head 之前的死引用由摊销压缩统一释放 */
  private head = 0;
  private bucketSweepCalls = 0;

  constructor(options: RateLimiterOptions & { trackPending?: boolean } = {}) {
    this.windowMs = options.windowMs ?? 5000;
    this.now = options.now ?? Date.now;
    this.trackPending = options.trackPending ?? true;
  }

  private consumeBucket(
    map: Map<string, TokenBucket>,
    key: string,
    bytes: number,
    rateBytesPerSec: number,
    now: number,
  ): boolean {
    this.bucketSweepCalls += 1;
    if (this.bucketSweepCalls % BUCKET_SWEEP_INTERVAL === 0) {
      this.sweepStaleBuckets(now);
    }
    const capacity = rateBytesPerSec; // 突发 = 1 秒量
    const bucket = map.get(key) ?? { tokens: capacity, updatedAt: now };
    const elapsedSec = Math.max(0, (now - bucket.updatedAt) / 1000);
    bucket.tokens = Math.min(capacity, bucket.tokens + elapsedSec * rateBytesPerSec);
    bucket.updatedAt = now;
    if (bucket.tokens < bytes) {
      map.set(key, bucket);
      return false;
    }
    bucket.tokens -= bytes;
    map.set(key, bucket);
    return true;
  }

  private sweepStaleBuckets(now: number): void {
    const cutoff = now - BUCKET_STALE_MS;
    for (const [k, b] of this.buckets) {
      if (b.updatedAt < cutoff) this.buckets.delete(k);
    }
    for (const [k, b] of this.controlBuckets) {
      if (b.updatedAt < cutoff) this.controlBuckets.delete(k);
    }
  }

  private recordAccepted(scope: RelayScope, key: string, bytes: number, now: number): void {
    if (!this.trackPending) return;
    this.events.push({ at: now, bytes, networkId: scope.networkId, nodeId: scope.nodeId, peerNodeId: scope.peerNodeId });
    this.pruneWindow(); // PC-18：写入路径同样淘汰窗口外事件，无人读取也保持有界
    const pending = this.pending.get(key) ?? { member: { networkId: scope.networkId, nodeId: scope.nodeId }, bytes: 0 };
    pending.bytes += bytes;
    this.pending.set(key, pending);
  }

  /**
   * 尝试按令牌桶放行一次 DATA 转发。速率每次现取（bytes/s = rateKbps * 1024），
   * 成功时记滑窗事件并累加 pending 字节；桶不够直接丢弃返回 false。
   */
  tryRelay(scope: RelayScope, bytes: number, rateKbps: number, networkWide = false): boolean {
    if (!Number.isFinite(bytes) || bytes <= 0 || !Number.isFinite(rateKbps) || rateKbps <= 0) return false;
    const now = this.now();
    const key = memberKey(scope);
    const bucketKey = networkWide ? `${scope.networkId}|` : key;
    if (!this.consumeBucket(this.buckets, bucketKey, bytes, rateKbps * 1024, now)) return false;
    this.recordAccepted(scope, key, bytes, now);
    return true;
  }

  /**
   * 尝试放行控制帧（HELLO/ACK/SACK/PING/PONG/RST）：与 DATA 桶完全隔离，
   * 仅受独立宽松高频安全阀约束，避免切中转突发大数据时误丢 52B SACK/HELLO。
   */
  tryRelayControl(scope: RelayScope, bytes: number, maxBytesPerSec = CONTROL_BUCKET_RATE_BYTES_PER_SEC): boolean {
    if (!Number.isFinite(bytes) || bytes <= 0 || !Number.isFinite(maxBytesPerSec) || maxBytesPerSec <= 0) return false;
    const now = this.now();
    const key = memberKey(scope);
    if (!this.consumeBucket(this.controlBuckets, key, bytes, maxBytesPerSec, now)) return false;
    this.recordAccepted(scope, key, bytes, now);
    return true;
  }

  /** 节点断线或被移除时释放限流桶（保留 pending 字节待 flush 确认落库） */
  removeNode(networkId: string, nodeId: string): void {
    const key = memberKey({ networkId, nodeId });
    this.buckets.delete(key);
    this.controlBuckets.delete(key);
  }

  /** 网络被删除时释放该网下全部限流桶 */
  removeNetwork(networkId: string): void {
    const prefix = `${networkId}|`;
    for (const k of this.buckets.keys()) {
      if (k.startsWith(prefix)) this.buckets.delete(k);
    }
    for (const k of this.controlBuckets.keys()) {
      if (k.startsWith(prefix)) this.controlBuckets.delete(k);
    }
  }

  hasNodeBucket(networkId: string, nodeId: string): boolean {
    const key = memberKey({ networkId, nodeId });
    return this.buckets.has(key) || this.controlBuckets.has(key);
  }

  /**
   * 裁掉滑窗外的旧事件（读路径与写路径共用）。头游标前移跳过过期事件——每个
   * 事件一生只被跳过一次，无逐包拷贝；死前缀过半时一次性摊销压缩（splice 把
   * 活事件搬到表头），过期事件引用随之释放，持有量始终有界（约 ≤ 2× 单窗口
   * 内容），无人订阅持续转发也不会无限增长。
   */
  private pruneWindow(): void {
    const cutoff = this.now() - this.windowMs;
    let head = this.head;
    while (head < this.events.length && (this.events[head] as WindowEvent).at <= cutoff) head++;
    this.head = head;
    if (head > 0 && head * 2 >= this.events.length) {
      this.events.splice(0, head);
      this.head = 0;
    }
  }

  private sumWhere(filter: (e: WindowEvent) => boolean): number {
    this.pruneWindow();
    let total = 0;
    for (let i = this.head; i < this.events.length; i++) {
      const e = this.events[i] as WindowEvent;
      if (filter(e)) total += e.bytes;
    }
    return total;
  }

  /** 全网关实时中转速率（KB/s，1024 字节/秒；字段名沿用 kbps 后缀保持 API 兼容） */
  liveRelayKbpsTotal(): number {
    return this.kbPerSec(this.sumWhere(() => true));
  }

  /** 单个虚拟网络的实时中转速率（KB/s，1024 字节/秒） */
  liveRelayKbpsByNetwork(networkId: string): number {
    return this.kbPerSec(this.sumWhere((e) => e.networkId === networkId));
  }

  /** 单成员（作为发送方）的实时速率（KB/s，1024 字节/秒） */
  liveRelayKbpsByNode(networkId: string, nodeId: string): number {
    return this.kbPerSec(this.sumWhere((e) => e.networkId === networkId && e.nodeId === nodeId));
  }

  /** 无序节点对的实时速率（KB/s，1024 字节/秒）：A→B 与 B→A 合并计 */
  liveRelayKbpsPair(networkId: string, a: string, b: string): number {
    const wanted = pairKey(networkId, a, b);
    return this.kbPerSec(
      this.sumWhere((e) => e.networkId === networkId && pairKey(networkId, e.nodeId, e.peerNodeId ?? '') === wanted),
    );
  }

  /** 单遍聚合成员/链路/全网实时速率，供 renderTopology 消除 (M + L + 1) 次全扫 */
  snapshotNetworkRates(networkId: string): NetworkRateSnapshot {
    this.pruneWindow();
    let totalBytes = 0;
    const byNodeBytes = new Map<string, number>();
    const byPairBytes = new Map<string, number>();
    for (let i = this.head; i < this.events.length; i++) {
      const e = this.events[i] as WindowEvent;
      if (e.networkId !== networkId) continue;
      totalBytes += e.bytes;
      byNodeBytes.set(e.nodeId, (byNodeBytes.get(e.nodeId) ?? 0) + e.bytes);
      if (e.peerNodeId !== undefined) {
        const pk = pairKey(networkId, e.nodeId, e.peerNodeId);
        byPairBytes.set(pk, (byPairBytes.get(pk) ?? 0) + e.bytes);
      }
    }
    const byNodeKbps = new Map<string, number>();
    for (const [nodeId, bytes] of byNodeBytes) byNodeKbps.set(nodeId, this.kbPerSec(bytes));
    const byPairKbps = new Map<string, number>();
    for (const [pk, bytes] of byPairBytes) byPairKbps.set(pk, this.kbPerSec(bytes));
    return { totalKbps: this.kbPerSec(totalBytes), byNodeKbps, byPairKbps };
  }

  /** Single-pass aggregation of live relay KB/s across all networks in the sliding window. */
  snapshotAllNetworkRates(): Map<string, number> {
    this.pruneWindow();
    const byNetworkBytes = new Map<string, number>();
    for (let i = this.head; i < this.events.length; i++) {
      const e = this.events[i] as WindowEvent;
      byNetworkBytes.set(e.networkId, (byNetworkBytes.get(e.networkId) ?? 0) + e.bytes);
    }
    const byNetworkKbps = new Map<string, number>();
    for (const [networkId, bytes] of byNetworkBytes) {
      byNetworkKbps.set(networkId, this.kbPerSec(bytes));
    }
    return byNetworkKbps;
  }

  /** 窗口字节 → KB/s（1024 字节/秒）。绝不乘 8：那是把单位变成 kilobits 的老错 */
  private kbPerSec(windowBytes: number): number {
    return windowBytes / (this.windowMs / 1000) / 1024;
  }

  /** 自上次确认起某成员累计的中转字节 */
  pendingRelayBytes(networkId: string, nodeId: string): number {
    return this.pending.get(memberKey({ networkId, nodeId }))?.bytes ?? 0;
  }

  /**
   * 稳定批次快照（PC-19）：读走当前全部待刷盘累计但**不清零**——调用方写库
   * 成功后经 confirmFlushed 只确认这一批；写失败时累计原样保留可重试，写库
   * 在途新到的字节不属于本批、确认后留待下批。每成员各一个小整数累计，重试
   * 逐次合并，不堆批次日志。
   */
  snapshotAllPending(): Array<{ networkId: string; nodeId: string; bytes: number }> {
    return [...this.pending.values()].map((p) => ({
      networkId: p.member.networkId,
      nodeId: p.member.nodeId,
      bytes: p.bytes,
    }));
  }

  /**
   * 确认一个已成功落库的批次（PC-19）：逐成员只扣减快照时刻的字节量。与
   * 串行化 flush 配对使用（同一时刻只有一个在途批次），快照后在途新到的
   * 字节保留待下批。
   */
  confirmFlushed(batch: ReadonlyArray<{ networkId: string; nodeId: string; bytes: number }>): void {
    for (const item of batch) {
      const key = memberKey(item);
      const pending = this.pending.get(key);
      if (pending === undefined) continue;
      pending.bytes -= item.bytes;
      if (pending.bytes <= 0) this.pending.delete(key);
    }
  }
}
