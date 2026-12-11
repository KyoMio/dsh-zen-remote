// 虚拟网络与五态成员管理路由（PG-4）。
// joinUri 拼装：`zr-net://<publicHost>/<networkId>[?tls=0|1]#<joinKey>`，publicHost
// 优先取 config.publicUrl 的 host:port（反代后的对外可达地址），缺省取请求 Host 头。
// GC-1b：一律 `zr-net://`，传输方式只在偏离主机默认推断时以 `?tls=0|1` 附加
// （与插件端 `src/peer/crypto.ts` 的统一规则对称）。明文 joinKey 只在归属者
// 视角的响应里出现，库中永远是 AES-256-GCM 密文。
import { randomBytes } from 'node:crypto';

import { decryptSecret, encryptSecret } from '../master-key.js';
import { validateDeviceSubdomain } from '../pwa-tunnel/domain.js';
import { computePwaTunnelState } from '../pwa-tunnel/routes.js';
import {
  normalizeNetworkId,
  normalizeNodeId,
  normalizePublicKeyHex,
  verifyGatewayLeaveSignature,
} from '../peer-hub/peer-crypto.js';
import {
  ApiError,
  SlidingWindowRateLimiter,
  readJsonObjectBody,
  requestClientIp,
  requestIsHttps,
  requireUser,
  runHook,
  sendOk,
} from './auth.js';
import type { RouteContext, RouteDef } from './auth.js';
import {
  DEFAULT_INVITE_MAX_USES,
  DEFAULT_INVITE_TTL_MINUTES,
  MAX_INVITE_TTL_MINUTES,
  MIN_INVITE_TTL_MINUTES,
  PEER_DIRECT_MAX_RTT_MS_MAX,
  PEER_DIRECT_MAX_RTT_MS_MIN,
} from '../store/types.js';
import { parseStoredAdvancedTuning } from '../store/advanced-tuning.js';
import type {
  AdmissionMode,
  MemberProfilePatch,
  MemberRecord,
  NetworkPatch,
  NetworkRecord,
  TransitionAction,
  UserRecord,
} from '../store/types.js';

const ADMISSION_MODES: readonly AdmissionMode[] = ['key', 'manual', 'both'];

/** 高熵 joinKey：32B 随机 hex（64 字符） */
function generateJoinKey(): string {
  return randomBytes(32).toString('hex');
}

function readInviteOptions(body: Record<string, unknown>): { inviteTtlMinutes: number; inviteMaxUses: number } {
  const rawMinutes = body['inviteTtlMinutes'];
  const rawHours = body['inviteTtlHours'];
  if (rawMinutes !== undefined && rawHours !== undefined) {
    throw new ApiError(400, 'INVALID_REQUEST', 'specify either inviteTtlMinutes or inviteTtlHours, not both');
  }
  let inviteTtlMinutes: number = DEFAULT_INVITE_TTL_MINUTES;
  if (rawMinutes !== undefined) {
    if (!Number.isInteger(rawMinutes) || typeof rawMinutes !== 'number' ||
        rawMinutes < MIN_INVITE_TTL_MINUTES || rawMinutes > MAX_INVITE_TTL_MINUTES) {
      throw new ApiError(
        400,
        'INVALID_REQUEST',
        `inviteTtlMinutes must be an integer in ${MIN_INVITE_TTL_MINUTES}..${MAX_INVITE_TTL_MINUTES}`,
      );
    }
    inviteTtlMinutes = rawMinutes;
  } else if (rawHours !== undefined) {
    if (!Number.isInteger(rawHours) || typeof rawHours !== 'number' || rawHours < 1 || rawHours > 720) {
      throw new ApiError(400, 'INVALID_REQUEST', 'inviteTtlHours must be an integer in 1..720');
    }
    inviteTtlMinutes = rawHours * 60;
  }
  const inviteMaxUses = body['inviteMaxUses'] === undefined ? DEFAULT_INVITE_MAX_USES : body['inviteMaxUses'];
  if (!Number.isInteger(inviteMaxUses) || typeof inviteMaxUses !== 'number' || inviteMaxUses < 1 || inviteMaxUses > 1000) {
    throw new ApiError(400, 'INVALID_REQUEST', 'inviteMaxUses must be an integer in 1..1000');
  }
  return { inviteTtlMinutes, inviteMaxUses };
}

function isLoopbackOrPrivateHostname(hostname: string): boolean {
  const h = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1).toLowerCase() : hostname.toLowerCase();
  if (h === 'localhost' || h === '::1') return true;
  if (h.endsWith('.local') || h.endsWith('.lan')) return true; // mDNS 名 / 家用路由后缀（与 src/peer/crypto.ts 对齐）
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4 !== null) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a > 255 || b > 255) return false;
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  return false;
}

function extractHostname(hostHeader: string): string {
  if (hostHeader.startsWith('[')) {
    const close = hostHeader.indexOf(']');
    return close === -1 ? hostHeader : hostHeader.slice(1, close);
  }
  const colon = hostHeader.indexOf(':');
  return colon === -1 ? hostHeader : hostHeader.slice(0, colon);
}

/**
 * 拼装 joinUri 的各段（GC-1b：与插件端 `parseInviteUri` / `formatInviteUri` 的统一规则完全对称——
 * 协议头一律 `zr-net://`，传输方式只在偏离主机默认推断时以 `?tls=0|1` 附加）：
 * - 主机默认推断（`isLoopbackOrPrivateHostname`）：回环、RFC1918 私网 IPv4、RFC4193 ULA /
 *   RFC4291 Link-Local IPv6、Tailscale CGNAT（100.64.0.0/10）与 `.local` / `.lan` 后缀视为内网
 *   （默认明文）；其余公网地址默认 TLS——公网路径需要反代证书才有意义；
 * - 配置了 `publicUrl` 时：严格遵循其 `https:` / `http:` 协议为实际传输；若未显式写端口
 *   （如反代 443/80），补齐默认端口，防止节点端把无端口邀请链接误回落到 19393（`zr-net://`
 *   省略 `:port` 一律默认 19393）；
 * - 未配 `publicUrl` 时：从 `X-Forwarded-Proto` 与 `Host` 推断实际传输。
 * 实际传输与主机默认一致时不带 query；相反时附 `?tls=0` 或 `?tls=1`。
 */
function buildJoinEndpoint(ctx: RouteContext): {
  scheme: 'zr-net';
  authority: string;
  gatewayUrl: string;
  query: string;
} {
  let isTls: boolean;
  let isPrivate: boolean;
  let authority: string;
  let gatewayUrl: string;
  if (ctx.config.publicUrl !== undefined) {
    const pub = new URL(ctx.config.publicUrl);
    isTls = pub.protocol === 'https:';
    isPrivate = isLoopbackOrPrivateHostname(pub.hostname);
    authority = pub.port !== '' ? pub.host : `${pub.hostname}:${isTls ? '443' : '80'}`;
    gatewayUrl = pub.origin;
  } else {
    authority = ctx.req.headers['host'] ?? '';
    const hostname = extractHostname(authority);
    isTls = requestIsHttps(ctx.req);
    isPrivate = hostname === '' || isLoopbackOrPrivateHostname(hostname);
    gatewayUrl = authority !== '' ? `${isTls ? 'https' : 'http'}://${authority}` : '';
  }
  const inferredTls = !isPrivate;
  const query = isTls === inferredTls ? '' : isTls ? '?tls=1' : '?tls=0';
  return { scheme: 'zr-net', authority, gatewayUrl, query };
}

export function parseName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ApiError(400, 'INVALID_REQUEST', 'name must be a string');
  }
  const name = value.trim();
  if (name.length < 1 || name.length > 32) {
    throw new ApiError(400, 'INVALID_REQUEST', 'name must be 1..32 characters');
  }
  return name;
}

function parseAdmissionMode(value: unknown): AdmissionMode {
  if (typeof value !== 'string' || !ADMISSION_MODES.includes(value as AdmissionMode)) {
    throw new ApiError(400, 'INVALID_REQUEST', 'admissionMode must be one of: key, manual, both');
  }
  return value as AdmissionMode;
}

function parseMaxPeers(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 2 || value > 64) {
    throw new ApiError(400, 'INVALID_REQUEST', 'maxPeers must be an integer in [2, 64]');
  }
  return value;
}

function parsePeerDirectMaxRttMs(value: unknown): number {
  if (
    typeof value !== 'number' || !Number.isInteger(value)
    || value < PEER_DIRECT_MAX_RTT_MS_MIN || value > PEER_DIRECT_MAX_RTT_MS_MAX
  ) {
    throw new ApiError(
      400,
      'INVALID_REQUEST',
      `peerDirectMaxRttMs must be an integer in [${PEER_DIRECT_MAX_RTT_MS_MIN}, ${PEER_DIRECT_MAX_RTT_MS_MAX}]`,
    );
  }
  return value;
}

/** 归属者视角的网络视图：仅在存在有效邀请时解密 joinKey 拼完整 joinUri，附带设备统计 */
async function networkView(ctx: RouteContext, network: NetworkRecord): Promise<Record<string, unknown>> {
  const hasInvite = network.joinKeyEnc !== '' && network.joinKeyExpiresAt !== null;
  const inviteExpired = hasInvite && (
    Date.now() >= Date.parse(network.joinKeyExpiresAt!) || network.joinKeyUses >= network.joinKeyMaxUses
  );
  const inviteActive = hasInvite && !inviteExpired;
  const joinKey = inviteActive ? decryptSecret(network.joinKeyEnc, ctx.masterKey) : null;
  const members = await ctx.store.listMembers(network.id);
  let totalDevices = 0; // 占席位成员：authorized + paused + mismatch
  let pendingCount = 0;
  for (const m of members) {
    if (m.status === 'authorized' || m.status === 'paused' || m.status === 'mismatch') {
      totalDevices += 1;
    } else if (m.status === 'pending') {
      pendingCount += 1;
    }
  }
  const endpoint = buildJoinEndpoint(ctx);
  // PAS-1b：manual（所有设备都需要批准）模式生成无 #joinKey 邀请链接；
  // key/both 模式仅在有未过期的有效邀请时才返回 joinKey 与 joinUri。
  const baseUri = `${endpoint.scheme}://${endpoint.authority}/${network.id}${endpoint.query}`;
  const joinUri = network.admissionMode === 'manual'
    ? baseUri
    : (joinKey !== null ? `${baseUri}#${joinKey}` : null);
  return {
    id: network.id,
    name: network.name,
    admissionMode: network.admissionMode,
    maxPeers: network.maxPeers,
    peerDirectMaxRttMs: network.peerDirectMaxRttMs,
    createdAt: network.createdAt,
    joinKey,
    inviteExpiresAt: hasInvite ? network.joinKeyExpiresAt : null,
    inviteMaxUses: hasInvite ? network.joinKeyMaxUses : 0,
    inviteUses: hasInvite ? network.joinKeyUses : 0,
    inviteExpired,
    joinUri,
    gatewayUrl: endpoint.gatewayUrl,
    onlineDevices: ctx.runtime.getOnlineCountByNetwork(network.id),
    totalDevices,
    pendingCount,
  };
}

/** 归属校验：不存在或他人网络一律 404（防枚举） */
export async function loadOwnedNetwork(ctx: RouteContext, userId: string, networkId: string): Promise<NetworkRecord> {
  const network = await ctx.store.getNetwork(networkId);
  if (network === null || network.ownerId !== userId) {
    throw new ApiError(404, 'NOT_FOUND', 'network not found');
  }
  return network;
}

async function handleListNetworks(ctx: RouteContext): Promise<void> {
  const user = await requireUser(ctx);
  const networks = await ctx.store.listNetworksByOwner(user.id);
  const views = [];
  for (const network of networks) {
    views.push(await networkView(ctx, network));
  }
  sendOk(ctx.res, views);
}

export async function createOwnedNetwork(ctx: RouteContext, user: UserRecord, body: Record<string, unknown>): Promise<NetworkRecord> {
  const name = parseName(body['name']);
  const admissionMode = body['admissionMode'] === undefined ? 'both' : parseAdmissionMode(body['admissionMode']);
  // GC-3：容量按角色取值——admin 用系统 defaultMaxPeers / 自定值；普通用户受所在
  // 有效组的 maxPeersPerNetwork 约束（省略取组值，显式超组值直接 400）。
  // 网络数配额仍由 store.createNetwork 事务内校验，超限经 storeErrorToApiError 映射
  // 409 QUOTA_EXCEEDED（rest-api.test.mjs 的既有断言钉死这个状态码）。
  let maxPeers: number;
  if (user.role === 'admin') {
    const settings = await ctx.store.getSettings();
    maxPeers = body['maxPeers'] === undefined ? settings.defaultMaxPeers : parseMaxPeers(body['maxPeers']);
  } else {
    const quota = await ctx.store.resolveEffectiveUserQuota(user.id);
    if (body['maxPeers'] === undefined) {
      maxPeers = quota.group.maxPeersPerNetwork;
    } else {
      maxPeers = parseMaxPeers(body['maxPeers']);
      if (maxPeers > quota.group.maxPeersPerNetwork) {
        throw new ApiError(
          400,
          'PEER_LIMIT_EXCEEDED_BY_GROUP',
          `maxPeers exceeds the user group limit (${quota.group.maxPeersPerNetwork})`,
        );
      }
    }
  }
  const ext = await ctx.store.getExtendedSettings();
  const defaultPeerDirectMaxRttMs = parseStoredAdvancedTuning(ext.advancedTuningJson).gateway.defaultPeerDirectMaxRttMs;
  const wantsInvite = body['inviteTtlMinutes'] !== undefined || body['inviteTtlHours'] !== undefined || body['inviteMaxUses'] !== undefined;
  const inviteInput = wantsInvite
    ? { joinKeyEnc: encryptSecret(generateJoinKey(), ctx.masterKey), ...readInviteOptions(body) }
    : {};
  return await ctx.store.createNetwork({
    ownerId: user.id,
    name,
    admissionMode,
    ...inviteInput,
    maxPeers,
    peerDirectMaxRttMs: defaultPeerDirectMaxRttMs,
  });
}

async function handleCreateNetwork(ctx: RouteContext): Promise<void> {
  const user = await requireUser(ctx);
  const body = await readJsonObjectBody(ctx.req);
  const network = await createOwnedNetwork(ctx, user, body);
  sendOk(ctx.res, await networkView(ctx, network));
}

async function handlePatchNetwork(ctx: RouteContext, params: Record<string, string>): Promise<void> {
  const user = await requireUser(ctx);
  const networkId = params['id'] ?? '';
  const existing = await loadOwnedNetwork(ctx, user.id, networkId);
  const body = await readJsonObjectBody(ctx.req);
  const patch: NetworkPatch = {};
  if (body['name'] !== undefined) patch.name = parseName(body['name']);
  if (body['admissionMode'] !== undefined) patch.admissionMode = parseAdmissionMode(body['admissionMode']);
  if (body['maxPeers'] !== undefined) {
    patch.maxPeers = parseMaxPeers(body['maxPeers']);
    // GC-3（SPEC 5.2.2 #4 祖父存量保护）：普通用户调容受组上限约束；既有网络
    // 原本已超出当前组上限时不自动拆网——允许保持或向下缩容（<= 原值），只有
    // 调高至超过组上限才拒绝。admin 不受限。
    if (user.role !== 'admin') {
      const quota = await ctx.store.resolveEffectiveUserQuota(user.id);
      const groupCap = quota.group.maxPeersPerNetwork;
      const grandfatheredShrink = existing.maxPeers > groupCap && patch.maxPeers <= existing.maxPeers;
      if (patch.maxPeers > groupCap && !grandfatheredShrink) {
        throw new ApiError(
          400,
          'PEER_LIMIT_EXCEEDED_BY_GROUP',
          `maxPeers exceeds the user group limit (${groupCap})`,
        );
      }
    }
  }
  if (body['peerDirectMaxRttMs'] !== undefined) {
    // 全网统一下发的 RTT 上限：无组限额语义，任一角色按区间校验即可
    patch.peerDirectMaxRttMs = parsePeerDirectMaxRttMs(body['peerDirectMaxRttMs']);
  }
  const updated = await ctx.store.updateNetwork(networkId, patch);
  if (updated === null) {
    throw new ApiError(404, 'NOT_FOUND', 'network not found');
  }
  // PC-08a：容量/RTT 上限变化才通知实时层——仅改 name/admissionMode 不伪造容量事实；
  // 接收方（ws-hub）以库中最新事实为准收敛，重复同值 PATCH 不产生重复推送
  if (patch.maxPeers !== undefined || patch.peerDirectMaxRttMs !== undefined) {
    await runHook(ctx.hooks.onNetworkUpdated, networkId, updated.maxPeers, updated.peerDirectMaxRttMs);
  }
  sendOk(ctx.res, await networkView(ctx, updated));
}

async function handleDeleteNetwork(ctx: RouteContext, params: Record<string, string>): Promise<void> {
  const user = await requireUser(ctx);
  const networkId = params['id'] ?? '';
  await loadOwnedNetwork(ctx, user.id, networkId);
  await ctx.store.deleteNetwork(networkId); // network_members 由 store 级联清除
  await runHook(ctx.hooks.onNetworkDeleted, networkId); // PG-5 据此断开在线 WS 节点
  sendOk(ctx.res, { id: networkId, deleted: true });
}

async function handleRotateKey(ctx: RouteContext, params: Record<string, string>): Promise<void> {
  const user = await requireUser(ctx);
  const networkId = params['id'] ?? '';
  await loadOwnedNetwork(ctx, user.id, networkId);
  const joinKey = generateJoinKey();
  const options = readInviteOptions(await readJsonObjectBody(ctx.req));
  await ctx.store.rotateNetworkJoinKey(networkId, encryptSecret(joinKey, ctx.masterKey), options);
  const updated = await ctx.store.getNetwork(networkId);
  if (updated === null) {
    throw new ApiError(404, 'NOT_FOUND', 'network not found');
  }
  // 不影响已 authorized 成员：只换入网口令，成员表不动
  sendOk(ctx.res, await networkView(ctx, updated));
}

/** 五态操作公共体：归属校验 → store 状态机 → onMemberChanged 钩子 → 返回迁移后成员 */
async function handleMemberTransition(
  ctx: RouteContext,
  params: Record<string, string>,
  action: TransitionAction,
): Promise<void> {
  const user = await requireUser(ctx);
  const networkId = params['id'] ?? '';
  await loadOwnedNetwork(ctx, user.id, networkId);
  const nodeId = params['nodeId'] ?? '';
  // GC-3 / GC-fix-batch1 R1：普通用户批准 pending 成员会新增占席位——有效席位上限
  // 取 min(网络容量, 组 maxPeersPerNetwork)，经 maxPeersCap 交给 store 在同一事务内
  // 原子判定（并发 POST /approve 的 TOCTOU 超限在事务里被挡，满额抛 409 LIMIT_REACHED）。
  // 占席内的迁移（resume / repin / 幂等 approve）与祖父超额存量不受影响；admin 拥有的
  // 网络传 undefined 豁免组上限。loadOwnedNetwork 已保证 network.ownerId === user.id，
  // user.role 即网络拥有者角色。
  let maxPeersCap: number | undefined;
  if (action === 'approve' && user.role !== 'admin') {
    const quota = await ctx.store.resolveEffectiveUserQuota(user.id);
    maxPeersCap = quota.group.maxPeersPerNetwork;
  }
  const member: MemberRecord = await ctx.store.transitionMemberStatus(networkId, nodeId, action, maxPeersCap);
  await runHook(ctx.hooks.onMemberChanged, {
    networkId: member.networkId,
    nodeId: member.nodeId,
    action,
    status: member.status,
  });
  sendOk(ctx.res, { member });
}

async function handlePatchMember(ctx: RouteContext, params: Record<string, string>): Promise<void> {
  const user = await requireUser(ctx);
  const networkId = params['id'] ?? '';
  await loadOwnedNetwork(ctx, user.id, networkId);
  const nodeId = params['nodeId'] ?? '';
  const body = await readJsonObjectBody(ctx.req);
  const patch: MemberProfilePatch = {};
  if ('name' in body) {
    if (body['name'] === null) {
      patch.name = null;
    } else if (typeof body['name'] === 'string') {
      const trimmed = body['name'].trim();
      if (trimmed.length < 1 || trimmed.length > 64) {
        throw new ApiError(400, 'INVALID_REQUEST', 'name must be 1..64 characters');
      }
      patch.name = trimmed;
    } else {
      throw new ApiError(400, 'INVALID_REQUEST', 'name must be a string or null');
    }
  }
  if ('note' in body) {
    if (body['note'] === null) {
      patch.note = null;
    } else if (typeof body['note'] === 'string') {
      const trimmed = body['note'].trim();
      if (trimmed.length > 120) {
        throw new ApiError(400, 'INVALID_REQUEST', 'note must be at most 120 characters');
      }
      patch.note = trimmed === '' ? null : trimmed;
    } else {
      throw new ApiError(400, 'INVALID_REQUEST', 'note must be a string or null');
    }
  }
  if ('pwaSubdomain' in body) {
    if (ctx.pwaTunnel === undefined) {
      throw new ApiError(404, 'PWA_TUNNEL_UNAVAILABLE', 'mobile PWA tunnel is not enabled');
    }
    const ext = await ctx.store.getExtendedSettings();
    if (user.role !== 'admin' && !ext.pwaAllowUserSubdomain) {
      throw new ApiError(403, 'USER_SUBDOMAIN_DISABLED', 'custom device subdomains are disabled by the administrator');
    }
    const tunnelState = await computePwaTunnelState({
      store: ctx.store,
      tls: ctx.tls,
      configPublicUrl: ctx.config.publicUrl,
      req: ctx.req,
      observedPublicUrl: ctx.pwaTunnel.getObservedConsoleUrl?.(),
      fallbackPublicPort: ctx.pwaTunnel.getFallbackPublicPort?.(),
    });
    const validation = validateDeviceSubdomain(body['pwaSubdomain'], {
      baseDomain: tunnelState.baseDomain ?? tunnelState.configuredBaseDomain,
      consoleHost: tunnelState.consoleHost,
    });
    if (!validation.ok) {
      throw new ApiError(400, validation.code, validation.message);
    }
    patch.pwaSubdomain = validation.value;
  }
  if (!('name' in patch) && !('note' in patch) && !('pwaSubdomain' in patch)) {
    throw new ApiError(400, 'INVALID_REQUEST', 'at least one of name, note, or pwaSubdomain is required');
  }
  const member = await ctx.store.updateMemberProfile(networkId, nodeId, patch);
  if ('name' in patch || 'note' in patch) {
    await runHook(ctx.hooks.onMemberChanged, {
      networkId: member.networkId,
      nodeId: member.nodeId,
      action: 'rename',
      status: member.status,
      name: member.name,
    });
  }
  if ('pwaSubdomain' in patch) {
    await runHook(ctx.hooks.onHostedPwaUpdated, member.networkId, member.nodeId);
  }
  sendOk(ctx.res, { member });
}

async function handleDeleteMember(ctx: RouteContext, params: Record<string, string>): Promise<void> {
  const user = await requireUser(ctx);
  const networkId = params['id'] ?? '';
  await loadOwnedNetwork(ctx, user.id, networkId);
  const nodeId = params['nodeId'] ?? '';
  const members = await ctx.store.listMembers(networkId);
  if (!members.some((m) => m.nodeId === nodeId)) {
    throw new ApiError(404, 'NOT_FOUND', 'member not found');
  }
  await ctx.store.removeMember(networkId, nodeId);
  await runHook(ctx.hooks.onMemberChanged, { networkId, nodeId, action: 'remove', status: 'revoked' });
  sendOk(ctx.res, { networkId, nodeId, removed: true });
}

const LEAVE_WINDOW_MS = 5 * 60_000;
const LEAVE_REPLAY_TTL_MS = 10 * 60_000;
const LEAVE_REPLAY_MAX_ENTRIES = 4096;
const SIGNATURE_HEX_PATTERN = /^[0-9a-fA-F]{128}$/;

function createLeaveReplayCache(): Map<string, number> {
  return new Map();
}

function pruneAndRememberLeaveSignature(cache: Map<string, number>, key: string, now: number): boolean {
  const cutoff = now - LEAVE_REPLAY_TTL_MS;
  for (const [k, seenAt] of cache) {
    if (seenAt < cutoff) cache.delete(k);
  }
  if (cache.has(key)) return false;
  while (cache.size >= LEAVE_REPLAY_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, now);
  return true;
}

/** 无业务数据探活端点（PAS-1b）：仅用于客户端探测 HTTP/HTTPS 连通性，不暴露任何网络或租户信息 */
async function handlePeerPing(ctx: RouteContext): Promise<void> {
  sendOk(ctx.res, { gateway: true });
}

const PEER_LEAVE_RATE_WINDOW_MS = 15 * 60_000;
const PEER_LEAVE_RATE_MAX = 60;

/** 节点主动退网注销端点（PAS-1b）：Ed25519 自证签名 + 时间窗 + 有界防重放 + createdAt 防过期踢人 */
function makeHandlePeerLeave(
  seenLeaveSignatures: Map<string, number>,
  leaveRateLimiter: SlidingWindowRateLimiter,
) {
  return async function handlePeerLeave(ctx: RouteContext): Promise<void> {
    if (!leaveRateLimiter.tryConsume(requestClientIp(ctx.req))) {
      ctx.res.setHeader('retry-after', String(Math.ceil(PEER_LEAVE_RATE_WINDOW_MS / 1000)));
      throw new ApiError(429, 'RATE_LIMITED', 'too many leave requests, try again later');
    }
    const body = await readJsonObjectBody(ctx.req);
    const networkId = normalizeNetworkId(body['networkId']);
    const nodeId = normalizeNodeId(body['nodeId']);
    const publicKeyHex = normalizePublicKeyHex(body['publicKeyHex']);
    const timestamp = body['timestamp'];
    const signatureRaw = body['signatureHex'];
    if (
      networkId === null ||
      nodeId === null ||
      publicKeyHex === null ||
      typeof timestamp !== 'number' ||
      !Number.isInteger(timestamp) ||
      typeof signatureRaw !== 'string' ||
      !SIGNATURE_HEX_PATTERN.test(signatureRaw)
    ) {
      throw new ApiError(400, 'INVALID_REQUEST', 'malformed leave payload');
    }

    const now = Date.now();
    if (Math.abs(now - timestamp) > LEAVE_WINDOW_MS) {
      throw new ApiError(400, 'INVALID_TIMESTAMP', 'leave timestamp out of window');
    }

    const signatureHex = signatureRaw.toLowerCase();
    if (!verifyGatewayLeaveSignature({ networkId, nodeId, publicKeyHex, timestamp, signatureHex })) {
      throw new ApiError(401, 'INVALID_SIGNATURE', 'invalid leave signature');
    }

    const replayKey = `${networkId}:${nodeId}:${signatureHex}`;
    if (!pruneAndRememberLeaveSignature(seenLeaveSignatures, replayKey, now)) {
      throw new ApiError(409, 'REPLAYED_SIGNATURE', 'leave signature already used');
    }

    const network = await ctx.store.getNetwork(networkId);
    if (network === null) {
      sendOk(ctx.res, { networkId, nodeId, removed: false });
      return;
    }

    const members = await ctx.store.listMembers(networkId);
    const member = members.find((m) => m.nodeId === nodeId);
    if (!member) {
      sendOk(ctx.res, { networkId, nodeId, removed: false });
      return;
    }

    const pubLower = publicKeyHex.toLowerCase();
    if (member.publicKeyHex.toLowerCase() !== pubLower) {
      throw new ApiError(403, 'KEY_MISMATCH', 'public key does not match member record');
    }

    // 防止 5 分钟时间窗内重入网产生的新成员记录被旧退网签名包误删
    const createdMs = Date.parse(member.createdAt);
    if (Number.isFinite(createdMs) && timestamp < createdMs - 5000) {
      sendOk(ctx.res, { networkId, nodeId, removed: false, stale: true });
      return;
    }

    await ctx.store.removeMember(networkId, nodeId);
    await runHook(ctx.hooks.onMemberChanged, { networkId, nodeId, action: 'remove', status: 'revoked' });
    sendOk(ctx.res, { networkId, nodeId, removed: true });
  };
}

export function buildNetworkRoutes(): RouteDef[] {
  const seenLeaveSignatures = createLeaveReplayCache();
  const leaveRateLimiter = new SlidingWindowRateLimiter(PEER_LEAVE_RATE_WINDOW_MS, PEER_LEAVE_RATE_MAX);
  return [
    { method: 'GET', path: '/peer/v1/ping', handler: handlePeerPing },
    { method: 'POST', path: '/peer/v1/leave', handler: makeHandlePeerLeave(seenLeaveSignatures, leaveRateLimiter) },
    { method: 'GET', path: '/api/v1/networks', handler: handleListNetworks },
    { method: 'POST', path: '/api/v1/networks', handler: handleCreateNetwork },
    { method: 'PATCH', path: '/api/v1/networks/:id', handler: handlePatchNetwork },
    { method: 'DELETE', path: '/api/v1/networks/:id', handler: handleDeleteNetwork },
    { method: 'POST', path: '/api/v1/networks/:id/rotate-key', handler: handleRotateKey },
    { method: 'POST', path: '/api/v1/networks/:id/members/:nodeId/approve', handler: (ctx, p) => handleMemberTransition(ctx, p, 'approve') },
    { method: 'POST', path: '/api/v1/networks/:id/members/:nodeId/reject', handler: (ctx, p) => handleMemberTransition(ctx, p, 'reject') },
    { method: 'POST', path: '/api/v1/networks/:id/members/:nodeId/pause', handler: (ctx, p) => handleMemberTransition(ctx, p, 'pause') },
    { method: 'POST', path: '/api/v1/networks/:id/members/:nodeId/resume', handler: (ctx, p) => handleMemberTransition(ctx, p, 'resume') },
    { method: 'POST', path: '/api/v1/networks/:id/members/:nodeId/repin', handler: (ctx, p) => handleMemberTransition(ctx, p, 'repin') },
    { method: 'PATCH', path: '/api/v1/networks/:id/members/:nodeId', handler: handlePatchMember },
    { method: 'DELETE', path: '/api/v1/networks/:id/members/:nodeId', handler: handleDeleteMember },
  ];
}
