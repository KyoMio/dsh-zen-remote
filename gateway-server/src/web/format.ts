// 控制台纯格式化函数：速率、字节、延迟区间、相对时间、连接路径
// 分类与成员状态展示。零 DOM 依赖：后端 tsc 编译进 dist/web/（测试可 import），
// 浏览器半边经 tsconfig.web.json 类型检查——两边共享同一份实现。

import type { Locale, TranslateFn } from './i18n/locales.js';
import type { MemberStatus, NetworkView, TopologyLink, TopologyMemberRow, UserQuotaSummary } from './store/console-store.js';

export function missingPluginVersionLabel(member: { online?: boolean }, t: TranslateFn): string {
  return t(member.online === true ? 'devices.pluginVersionUnknown'
    : member.online === false ? 'devices.pluginVersionOffline' : 'devices.pluginVersionUnavailable');
}

export type NetworkSettingsValues = Pick<NetworkView, 'name' | 'maxPeers' | 'peerDirectMaxRttMs' | 'admissionMode'>;

export interface NetworkSettingsDraft {
  name: string;
  maxPeers: string;
  peerDirectMaxRttMs: string;
  admissionMode: NetworkSettingsValues['admissionMode'];
}

export type NetworkNameError = 'empty' | 'tooLong';
export type NetworkMaxPeersError = 'invalid' | 'belowMin' | 'aboveCap';
export type NetworkDirectRttError = 'empty' | 'invalid' | 'outOfRange';

export interface NetworkSettingsValidation {
  valid: boolean;
  maxPeersCap: number;
  name: NetworkNameError | null;
  maxPeers: NetworkMaxPeersError | null;
  peerDirectMaxRttMs: NetworkDirectRttError | null;
}

export function validateNetworkSettingsDraft(
  name: string,
  peers: string,
  rtt: string,
  peerCap: number,
): NetworkSettingsValidation {
  const maxPeersCap = Math.min(64, peerCap);
  const trimmedName = name.trim();
  const nameError: NetworkNameError | null =
    trimmedName.length === 0 ? 'empty' : trimmedName.length > 32 ? 'tooLong' : null;

  const trimmedPeers = peers.trim();
  const count = Number(trimmedPeers);
  const maxPeersError: NetworkMaxPeersError | null =
    trimmedPeers === '' || !Number.isInteger(count)
      ? 'invalid'
      : count < 2
        ? 'belowMin'
        : count > maxPeersCap
          ? 'aboveCap'
          : null;

  const trimmedRtt = rtt.trim();
  const latency = Number(trimmedRtt);
  const rttError: NetworkDirectRttError | null =
    trimmedRtt === ''
      ? 'empty'
      : !Number.isInteger(latency)
        ? 'invalid'
        : latency < 0 || latency > 10000
          ? 'outOfRange'
          : null;

  return {
    valid: nameError === null && maxPeersError === null && rttError === null,
    maxPeersCap,
    name: nameError,
    maxPeers: maxPeersError,
    peerDirectMaxRttMs: rttError,
  };
}

export function buildNetworkSettingsPatch(baseline: NetworkSettingsValues, draft: NetworkSettingsDraft, peerCap: number): Partial<NetworkSettingsValues> | null {
  const patch: Partial<NetworkSettingsValues> = {};
  const name = draft.name.trim();
  const peers = Number(draft.maxPeers);
  const rtt = Number(draft.peerDirectMaxRttMs);
  if (name !== baseline.name) patch.name = name;
  if (peers !== baseline.maxPeers || draft.maxPeers.trim() === '') patch.maxPeers = peers;
  if (rtt !== baseline.peerDirectMaxRttMs || draft.peerDirectMaxRttMs.trim() === '') patch.peerDirectMaxRttMs = rtt;
  if (draft.admissionMode !== baseline.admissionMode) patch.admissionMode = draft.admissionMode;
  if (!validNetworkSettingsDraft(patch.name ?? baseline.name,
    patch.maxPeers === undefined ? '2' : draft.maxPeers,
    patch.peerDirectMaxRttMs === undefined ? '0' : draft.peerDirectMaxRttMs, peerCap)) return null;
  return patch;
}

export function validNetworkSettingsDraft(name: string, peers: string, rtt: string, peerCap: number): boolean {
  return validateNetworkSettingsDraft(name, peers, rtt, peerCap).valid;
}

/**
 * 实时中转速率：'0 KB/s'、'12 KB/s'、'1.5 MB/s'（等宽大字展示）。
 * 入参单位契约：KB/s = 1024 字节/秒——即拓扑 API 里 liveRelayKbps /
 * totalLiveRelayKbps / relayKbps 字段的数值（kilobytes，不是 kilobits），
 * 与 relayRateKbps 配置同单位；字段名的 kbps 后缀只是历史拼写，不乘 8。
 */
export function formatRate(kbps: number): string {
  if (!Number.isFinite(kbps) || kbps <= 0) return '0 KB/s';
  if (kbps < 1024) return `${Math.round(kbps)} KB/s`;
  const mbps = kbps / 1024;
  return `${mbps >= 100 ? Math.round(mbps) : Math.round(mbps * 10) / 10} MB/s`;
}

/** 累计中转字节：'0 KB'、'800 KB'、'64.2 MB'、'1.3 GB' */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  const kb = bytes / 1024;
  if (kb < 1) return `${Math.round(bytes)} B`;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`;
  const gb = mb / 1024;
  return `${gb >= 100 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`;
}

/**
 * 配额字节的展示串：null（不限）给固定双语「不限 / Unlimited」；整数字节按
 * KB / MB / GB / TB 升单位，与 formatBytes 的区别是小于 1 KB 也按 KB 口径
 * （配额语义下不出现 B 档，最小显示 '<1 KB'）。locale 形参是调用面契约
 * （组件按当前语言传入），但返回值刻意语言无关——单位与数字格式两种
 * 语言通用，不限额的双语文案也是同一串。
 */
export function formatBytesQuota(bytes: number | null, locale: Locale): string {
  if (bytes === null) return '不限 / Unlimited';
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  const kb = bytes / 1024;
  if (kb < 1) return '<1 KB';
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`;
  const gb = mb / 1024;
  if (gb < 1024) return `${gb >= 100 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`;
  const tb = gb / 1024;
  return `${tb >= 100 ? Math.round(tb) : Math.round(tb * 10) / 10} TB`;
}

/**
 * 用量百分比（钳位 0..100，四舍五入到一位小数避免浮点毛刺）。契约：
 * - limit 为 null（不限额）或非正数 → null，调用方据此不渲染进度条；
 * - 超限（used >= limit）时钳位显示 100，是否真超限用 isQuotaExceeded 判定，
 *   进度条档位用 quotaUsageLevel 判定——三者同源不互相臆造。
 */
export function computeUsagePercent(used: number, limit: number | null): number | null {
  if (limit === null || !Number.isFinite(limit) || limit <= 0) return null;
  if (!Number.isFinite(used) || used <= 0) return 0;
  const percent = (used / limit) * 100;
  if (percent <= 0) return 0;
  return Math.min(100, Math.round(percent * 10) / 10);
}

/** 超限判定（与 computeUsagePercent 同一契约）：used >= limit 且限额有效时为 true */
export function isQuotaExceeded(used: number, limit: number | null): boolean {
  if (limit === null || !Number.isFinite(limit) || limit <= 0) return false;
  return Number.isFinite(used) && used >= limit;
}

/** 进度条档位（Dot Rule 之外配额条专用的三档）：>=100% danger，>=80% warn，否则 ok */
export type UsageLevel = 'ok' | 'warn' | 'danger';

export function quotaUsageLevel(used: number, limit: number | null): UsageLevel {
  const percent = computeUsagePercent(used, limit);
  if (percent === null) return 'ok';
  if (percent >= 100) return 'danger';
  if (percent >= 80) return 'warn';
  return 'ok';
}

export type InviteLinkState = 'manual' | 'active' | 'inactive';

export function inviteExpiryDelay(iso: string | null, now = Date.now()): number {
  const expiresAt = iso === null ? NaN : Date.parse(iso);
  return Number.isFinite(expiresAt) ? Math.min(2_147_483_647, Math.max(0, expiresAt - now)) : 0;
}

export function resolveInviteLinkState(
  network: Pick<NetworkView, 'admissionMode' | 'joinKey' | 'joinUri' | 'inviteExpired' | 'inviteExpiresAt'>,
  now = Date.now(),
): InviteLinkState {
  if (network.admissionMode === 'manual') return 'manual';
  if (
    network.joinUri !== null
    && network.joinKey !== null
    && !network.inviteExpired
    && inviteExpiryDelay(network.inviteExpiresAt, now) > 0
  ) {
    return 'active';
  }
  return 'inactive';
}

export function isInviteLinkExpired(
  network: Pick<NetworkView, 'admissionMode' | 'inviteExpired' | 'inviteExpiresAt'>,
  now = Date.now(),
): boolean {
  if (network.admissionMode === 'manual') return false;
  if (network.inviteExpiresAt === null) return network.inviteExpired;
  return network.inviteExpired || inviteExpiryDelay(network.inviteExpiresAt, now) === 0;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 统一 UTC 日期格式：YYYY-MM-DD（用于配额到期与创建日期等无时分字段） */
export function formatDate(iso: string | null): string {
  if (iso === null || iso === '') return '—';
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '—';
  const d = new Date(at);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** 统一本地日期时间格式：YYYY-MM-DD HH:mm（24 小时制，跨中英文一致） */
export function formatDateTime(iso: string | null): string {
  if (iso === null || iso === '') return '—';
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '—';
  const d = new Date(at);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 永久有效判定：null 或哨兵年份（UTC >= 9999）均视为无到期时间 */
export function isPermanentExpiry(iso: string | null): boolean {
  if (iso === null) return true;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return false;
  return new Date(at).getUTCFullYear() >= 9999;
}

export function formatInviteExpiry(iso: string | null, _locale: Locale): string {
  return formatDateTime(iso);
}

/**
 * 用户组到期时间 → 展示串（日期取 ISO 的 UTC 年月日，与管理端录入口径一致）：
 * null 或哨兵年份（>= 9999）→ 「永久有效 / No expiry」；无法解析 → '—'；
 * 已到 nowMs（含当天起算时刻之后）→ 日期尾缀「（已到期）/(expired)」。nowMs 缺省取当前时间，测试可注入。
 */
export function formatQuotaExpiry(iso: string | null, locale: Locale, nowMs: number = Date.now()): string {
  if (iso === null) return locale === 'en' ? 'No expiry' : '永久有效';
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '—';
  if (new Date(at).getUTCFullYear() >= 9999) return locale === 'en' ? 'No expiry' : '永久有效';
  const date = formatDate(iso);
  if (at <= nowMs) return locale === 'en' ? `${date} (expired)` : `${date}（已到期）`;
  return date;
}

/**
 * 延迟读数：单值 '12 ms'，区间取最值 '12–30 ms'，无数据 '—'。
 * null（未知——中继/阻断路径没有测速协议）与实测 0 是两种观测：先滤掉
 * null 与契约外的 junk 值（负数等）再取最值，绝不走 Math.min(null)=0 的
 * 强转老路；实测 0 是真实数字，原样显示 '0 ms'。
 */
export function formatLatencyRange(rttMsValues: readonly (number | null)[]): string {
  const known = rttMsValues.filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0);
  if (known.length === 0) return '—';
  const round = (v: number): number => Math.round(v * 10) / 10;
  const min = round(Math.min(...known));
  const max = round(Math.max(...known));
  return min === max ? `${min} ms` : `${min}–${max} ms`;
}

export type RelativeTime =
  | { kind: 'now' }
  | { kind: 'minutes'; minutes: number }
  | { kind: 'hours'; hours: number }
  | { kind: 'days'; days: number };

/** ISO 时间 → 相对时间档位（组件据此选 time.* 词条）；无效/null 一律按「刚刚」 */
export function relativeTime(iso: string | null, now: number): RelativeTime {
  if (iso === null) return { kind: 'now' };
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return { kind: 'now' };
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return { kind: 'now' };
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return { kind: 'minutes', minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { kind: 'hours', hours };
  return { kind: 'days', days: Math.floor(hours / 24) };
}

/** 相对时间 → 本地化文案（配 time.* 词条） */
export function relativeText(t: TranslateFn, rt: RelativeTime): string {
  switch (rt.kind) {
    case 'now':
      return t('time.justNow');
    case 'minutes':
      return t('time.minutesAgo', { n: rt.minutes });
    case 'hours':
      return t('time.hoursAgo', { n: rt.hours });
    case 'days':
      return t('time.daysAgo', { n: rt.days });
  }
}

/**
 * 节点自报路径 → 五类连接（lan=局域网直连 / direct=直连 / relay=经网关中转 /
 * blocked=节点本机阻断 / unknown=白名单外未知）。blocked 与 unknown 各自独立：
 * 阻断不是中转，未知也不伪装成任何已知连接方式（PC16b）。
 */
export type LinkKind = 'lan' | 'direct' | 'relay' | 'blocked' | 'unknown';

export function classifyLinkPath(path: string): LinkKind {
  if (path === 'lan') return 'lan';
  if (path === 'p2p' || path === 'direct') return 'direct';
  if (path === 'relay') return 'relay';
  if (path === 'blocked') return 'blocked';
  return 'unknown';
}

/** 设备展示名：无名字的设备落「未命名设备」 */
export function displayName(member: TopologyMemberRow, t: TranslateFn): string {
  return member.name ?? t('devices.unnamed');
}

export type StatusDot = 'ok' | 'warn' | 'danger' | 'muted';

/** 成员五态 + 在线位 → 圆点档位与状态词（Dot Rule：圆点只这四档；Warn 只留给中转连接点与加入申请） */
export function memberStatusView(status: MemberStatus, online: boolean, t: TranslateFn): { dot: StatusDot; word: string } {
  switch (status) {
    case 'authorized':
      return online ? { dot: 'ok', word: t('status.online') } : { dot: 'muted', word: t('status.offline') };
    case 'pending':
      return { dot: 'warn', word: t('status.pending') };
    case 'paused':
      return { dot: 'muted', word: t('status.paused') };
    case 'mismatch':
      return { dot: 'danger', word: t('status.mismatch') };
    case 'revoked':
      return { dot: 'muted', word: t('status.revoked') };
  }
}

/**
 * 邀请链接只掩入网口令：保留 # 之前的 zr-net://<host>/<networkId>（设备名、
 * 网络标识要看得见），统一链接可带 ?tls=0|1 查询串，同样在 # 之前原样保留；
 * # 之后整体换成圆点（掩码位数与 NetworkView 口令行的 8 圆点惯例一致）；
 * 不含 # 时原样返回。老格式输入（无 ?tls、老前缀）天然兼容——一切以第一个
 * # 为界，界前不动、界后掩码。
 */
export function maskInviteUri(joinUri: string): string {
  const hashIndex = joinUri.indexOf('#');
  if (hashIndex === -1) return joinUri;
  return `${joinUri.slice(0, hashIndex)}#••••••••`;
}

/**
 * 无头接入命令（ui-ux-spec §5.5：网络分项复制的第 4 项）。统一链接放进双引号
 * 里交给 shell，须先转义双引号内的注入面：反斜杠、双引号、$、反引号，防止
 * 口令里出现这些字符时命令被截断或展开。
 */
export function buildHeadlessJoinCommand(joinUri: string): string {
  const safe = joinUri.replace(/[\\"$`]/g, (ch) => `\\${ch}`);
  return `dsh-zen-remote setup --role peer --invite "${safe}"`;
}

/**
 * 底部设备表与设备详情连接表只看占席位成员（authorized / paused / mismatch）：
 * pending 只出现在概览「加入申请」格，revoked 已移除，都不该混进设备列表。
 */
export function filterJoinedMembers(members: readonly TopologyMemberRow[]): TopologyMemberRow[] {
  return members.filter((m) => m.status === 'authorized' || m.status === 'paused' || m.status === 'mismatch');
}

/**
 * 生效的单网设备上限（网络与用户组联动）：
 * 普通用户所属用户组的 maxPeersPerNetwork 下调时，后端立即按
 * Math.min(network.maxPeers, group.maxPeersPerNetwork) 准入；前端概览与
 * 切换器统一走同一公式，避免仍展示过期的 network.maxPeers（8）而误以为组上限未生效。
 * 管理员（quota.maxNetworks === null）或未接线配额时保留网络本身上限。
 */
export function effectiveNetworkMaxPeers(
  rawMaxPeers: number,
  quota: UserQuotaSummary | null | undefined,
): number {
  if (quota === null || quota === undefined || quota.maxNetworks === null) return rawMaxPeers;
  return Math.min(rawMaxPeers, quota.maxPeersPerNetwork);
}

/** 「到其他设备的连接」表的一行：圆点档位 + 连接方式词 + 固定平实原因 + 等宽延迟 */
export interface PeerConnRow {
  dot: StatusDot;
  kindWord: string;
  reason: string;
  latency: string;
}

/** 双向归并连接状态（概览、设备表行与设备详情三处共用唯一真值） */
export type PairLinkState = 'lan' | 'direct' | 'relay' | 'blocked' | 'unknown' | 'not-connected';

export type PairNotConnectedReason =
  | 'other-paused'
  | 'self-paused'
  | 'both-offline'
  | 'self-offline'
  | 'other-offline'
  | 'idle';

export interface ResolvedPairLink {
  state: PairLinkState;
  blockedBy?: 'mismatch' | 'node';
  notConnectedReason?: PairNotConnectedReason;
  /** 仅双端均上报 lan/p2p 时保留两方向有效 RTT；中转/阻断/未连接为空 */
  rttMsValues: readonly (number | null)[];
  /** 中转态下取双侧观测到的最大有限非负速率 */
  relayKbps: number;
}

/** 有向链路只读索引：srcNodeId → peerNodeId → 首条命中 TopologyLink（保持 links.find 语义） */
export type TopologyLinkIndex = ReadonlyMap<string, ReadonlyMap<string, TopologyLink>>;

/** 单次 O(L) 构建有向链路索引；遇到重复边时保留首条记录以严格保持 Array.prototype.find 语义 */
export function buildTopologyLinkIndex(links: readonly TopologyLink[]): TopologyLinkIndex {
  const index = new Map<string, Map<string, TopologyLink>>();
  for (const link of links) {
    let peers = index.get(link.srcNodeId);
    if (peers === undefined) {
      peers = new Map<string, TopologyLink>();
      index.set(link.srcNodeId, peers);
    }
    if (!peers.has(link.peerNodeId)) {
      peers.set(link.peerNodeId, link);
    }
  }
  return index;
}

function lookupDirectedLink(
  links: readonly TopologyLink[],
  srcNodeId: string,
  peerNodeId: string,
  linkIndex?: TopologyLinkIndex,
): TopologyLink | undefined {
  if (linkIndex !== undefined) {
    return linkIndex.get(srcNodeId)?.get(peerNodeId);
  }
  return links.find((l) => l.srcNodeId === srcNodeId && l.peerNodeId === peerNodeId);
}

/**
 * 双向连接归并唯一真值（SPEC §5.8）：
 * 1. mismatch / paused / !online 成员门禁优先于链路观测；
 * 2. 双方均 authorized && online 时，任一方 blocked → blocked（最高优先）；
 * 3. 仅当 A→B 与 B→A 两条观测均存在且均属 {'lan','direct'} 时才算直连
 *    （双 lan → lan，否则 → direct，延迟取双方向实测）；
 * 4. 任一方向为 relay，或仅单侧上报 lan/direct（过渡态）→ relay（延迟强制 —）；
 * 5. 仅含 unknown 路径 → unknown；无链路 → not-connected('idle')。
 */
export function resolvePairLink(
  self: TopologyMemberRow,
  other: TopologyMemberRow,
  links: readonly TopologyLink[],
  linkIndex?: TopologyLinkIndex,
): ResolvedPairLink {
  if (self.status === 'mismatch' || other.status === 'mismatch') {
    return { state: 'blocked', blockedBy: 'mismatch', rttMsValues: [], relayKbps: 0 };
  }
  if (other.status === 'paused') {
    return { state: 'not-connected', notConnectedReason: 'other-paused', rttMsValues: [], relayKbps: 0 };
  }
  if (self.status === 'paused') {
    return { state: 'not-connected', notConnectedReason: 'self-paused', rttMsValues: [], relayKbps: 0 };
  }
  if (!self.online && !other.online) {
    return { state: 'not-connected', notConnectedReason: 'both-offline', rttMsValues: [], relayKbps: 0 };
  }
  if (!self.online) {
    return { state: 'not-connected', notConnectedReason: 'self-offline', rttMsValues: [], relayKbps: 0 };
  }
  if (!other.online) {
    return { state: 'not-connected', notConnectedReason: 'other-offline', rttMsValues: [], relayKbps: 0 };
  }
  if (self.status !== 'authorized' || other.status !== 'authorized') {
    return { state: 'not-connected', notConnectedReason: 'idle', rttMsValues: [], relayKbps: 0 };
  }

  const ab = lookupDirectedLink(links, self.nodeId, other.nodeId, linkIndex);
  const ba = lookupDirectedLink(links, other.nodeId, self.nodeId, linkIndex);
  if (ab === undefined && ba === undefined) {
    return { state: 'not-connected', notConnectedReason: 'idle', rttMsValues: [], relayKbps: 0 };
  }

  const kindA = ab !== undefined ? classifyLinkPath(ab.path) : null;
  const kindB = ba !== undefined ? classifyLinkPath(ba.path) : null;

  if (kindA === 'blocked' || kindB === 'blocked') {
    return { state: 'blocked', blockedBy: 'node', rttMsValues: [], relayKbps: 0 };
  }

  const isDirectKind = (k: LinkKind | null): boolean => k === 'lan' || k === 'direct';
  if (ab !== undefined && ba !== undefined && isDirectKind(kindA) && isDirectKind(kindB)) {
    return {
      state: kindA === 'lan' && kindB === 'lan' ? 'lan' : 'direct',
      rttMsValues: [ab.rttMs, ba.rttMs],
      relayKbps: 0,
    };
  }

  if (kindA === 'relay' || kindB === 'relay' || isDirectKind(kindA) || isDirectKind(kindB)) {
    const kbpsA = ab !== undefined && Number.isFinite(ab.liveRelayKbps) && ab.liveRelayKbps > 0 ? ab.liveRelayKbps : 0;
    const kbpsB = ba !== undefined && Number.isFinite(ba.liveRelayKbps) && ba.liveRelayKbps > 0 ? ba.liveRelayKbps : 0;
    return {
      state: 'relay',
      rttMsValues: [],
      relayKbps: Math.max(kbpsA, kbpsB),
    };
  }

  return { state: 'unknown', rttMsValues: [], relayKbps: 0 };
}

function hasAnyLinkBetween(index: TopologyLinkIndex, a: string, b: string): boolean {
  return index.get(a)?.has(b) === true || index.get(b)?.has(a) === true;
}

/** 概览第 3 格统计：对占席位在线/观测到的无序设备对按双向口径统计 total 与 direct */
export function summarizeNetworkPairs(
  members: readonly TopologyMemberRow[],
  links: readonly TopologyLink[],
  linkIndex?: TopologyLinkIndex,
): { total: number; direct: number } {
  if (members.length < 2) {
    return { total: 0, direct: 0 };
  }
  const index = linkIndex ?? buildTopologyLinkIndex(links);
  let total = 0;
  let direct = 0;
  for (let i = 0; i < members.length; i += 1) {
    for (let j = i + 1; j < members.length; j += 1) {
      const a = members[i]!;
      const b = members[j]!;
      if (a.nodeId === b.nodeId) continue;
      if (!hasAnyLinkBetween(index, a.nodeId, b.nodeId)) continue;
      const resolved = resolvePairLink(a, b, links, index);
      if (resolved.state === 'not-connected') continue;
      total += 1;
      if (resolved.state === 'lan' || resolved.state === 'direct') {
        direct += 1;
      }
    }
  }
  return { total, direct };
}

/** 设备列表行连接汇总：仅在线 authorized 成员统计 direct / relay / blocked 与双向直连延迟 */
export function summarizeMemberConnections(
  member: TopologyMemberRow,
  allMembers: readonly TopologyMemberRow[],
  links: readonly TopologyLink[],
  linkIndex?: TopologyLinkIndex,
): { direct: number; relay: number; blocked: number; latency: string } {
  if (member.status !== 'authorized' || !member.online) {
    return { direct: 0, relay: 0, blocked: 0, latency: '—' };
  }
  const index = linkIndex ?? buildTopologyLinkIndex(links);
  let direct = 0;
  let relay = 0;
  let blocked = 0;
  const directRttValues: (number | null)[] = [];
  for (const other of allMembers) {
    if (other.nodeId === member.nodeId) continue;
    if (!hasAnyLinkBetween(index, member.nodeId, other.nodeId)) continue;
    const resolved = resolvePairLink(member, other, links, index);
    if (resolved.state === 'lan' || resolved.state === 'direct') {
      direct += 1;
      directRttValues.push(...resolved.rttMsValues);
    } else if (resolved.state === 'relay') {
      relay += 1;
    } else if (resolved.state === 'blocked') {
      blocked += 1;
    }
  }
  return {
    direct,
    relay,
    blocked,
    latency: formatLatencyRange(directRttValues),
  };
}

/**
 * 固定原因文案表（对齐 ui-ux-spec §3.5）：身份异常阻断最优先，其次对方暂停 /
 * 本机暂停 / 离线，再才是双向归并的链路观测（节点本机阻断 / 局域网 / 直连 /
 * 中转 / 未知路径），最后是空闲未连接。
 */
export function derivePeerConnRow(
  t: TranslateFn,
  self: TopologyMemberRow,
  other: TopologyMemberRow,
  links: readonly TopologyLink[],
  linkIndex?: TopologyLinkIndex,
): PeerConnRow {
  const notConnected = (reason: string): PeerConnRow => ({
    dot: 'muted',
    kindWord: t('device.notConnected'),
    reason,
    latency: '—',
  });

  const resolved = resolvePairLink(self, other, links, linkIndex);
  switch (resolved.state) {
    case 'blocked':
      return {
        dot: 'danger',
        kindWord: t('device.blocked'),
        reason: resolved.blockedBy === 'mismatch' ? t('device.reasonMismatchBlocked') : t('device.reasonNodeBlocked'),
        latency: '—',
      };
    case 'not-connected':
      switch (resolved.notConnectedReason) {
        case 'other-paused':
          return notConnected(t('device.reasonPeerPaused'));
        case 'self-paused':
          return notConnected(t('device.blockedReasonPaused'));
        case 'both-offline':
          return notConnected(t('device.notConnectedBothOffline'));
        case 'self-offline':
          return notConnected(t('device.notConnectedSelfOffline'));
        case 'other-offline':
          return notConnected(t('device.notConnectedOffline'));
        default:
          return notConnected(t('device.notConnectedIdle'));
      }
    case 'lan':
      return {
        dot: 'ok',
        kindWord: t('path.lan'),
        reason: t('device.reasonLan'),
        latency: formatLatencyRange(resolved.rttMsValues),
      };
    case 'direct':
      return {
        dot: 'ok',
        kindWord: t('path.direct'),
        reason: t('device.reasonDirect'),
        latency: formatLatencyRange(resolved.rttMsValues),
      };
    case 'relay': {
      const rate = formatRate(resolved.relayKbps);
      const reason =
        self.natType === 'symmetric'
          ? t('device.reasonRelaySelf', { rate })
          : other.natType === 'symmetric'
            ? t('device.reasonRelayPeer', { rate })
            : t('device.reasonRelay', { rate });
      return { dot: 'warn', kindWord: t('path.relay'), reason, latency: '—' };
    }
    case 'unknown':
      return { dot: 'muted', kindWord: t('path.unknown'), reason: t('device.reasonUnknownPath'), latency: '—' };
  }
}

interface ParsedSemverParts {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly string[];
}

function parseSemverParts(raw: string | null | undefined): ParsedSemverParts | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^v/i, '').split('+')[0] ?? '';
  const [corePart = '', prePart] = trimmed.split('-', 2);
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(corePart);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: prePart ? prePart.split('.') : [],
  };
}

/** 比较两个 semver 字符串；无法解析时返回 null */
export function compareSemverStrings(a: string | null | undefined, b: string | null | undefined): number | null {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (pa === null || pb === null) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const segA = pa.prerelease[i];
    const segB = pb.prerelease[i];
    if (segA === undefined) return -1;
    if (segB === undefined) return 1;
    const numA = /^\d+$/.test(segA) ? Number(segA) : null;
    const numB = /^\d+$/.test(segB) ? Number(segB) : null;
    if (numA !== null && numB !== null) {
      if (numA !== numB) return numA < numB ? -1 : 1;
    } else if (numA !== null || numB !== null) {
      return numA !== null ? -1 : 1;
    } else if (segA !== segB) {
      return segA < segB ? -1 : 1;
    }
  }
  return 0;
}

/** 计算网络内节点及已知最新插件版本中的最高版本号 */
export function highestPluginVersion(
  members: ReadonlyArray<{ pluginVersion?: string | null }>,
  fallbackLatest?: string | null,
): string | null {
  let best: string | null = parseSemverParts(fallbackLatest) !== null ? (fallbackLatest ?? null) : null;
  for (const m of members) {
    if (parseSemverParts(m.pluginVersion) === null) continue;
    const v = m.pluginVersion as string;
    if (best === null || (compareSemverStrings(v, best) ?? 0) > 0) {
      best = v;
    }
  }
  return best;
}

/** 节点携带了有效的旧版插件版本号且严格落后于目标最高版本时返回 true */
export function isMemberPluginOutdated(
  memberVersion: string | null | undefined,
  targetLatestVersion: string | null | undefined,
): boolean {
  const cmp = compareSemverStrings(memberVersion, targetLatestVersion);
  return cmp !== null && cmp < 0;
}
