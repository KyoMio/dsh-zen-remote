import type { IncomingMessage } from 'node:http';

import {
  ApiError,
  SlidingWindowRateLimiter,
  readJsonObjectBody,
  requestClientIp,
  requestIsHttps,
  requireAdmin,
  requireUser,
  runHook,
  sendOk,
  type RouteContext,
  type RouteDef,
  type TopologyPwaTunnelSummary,
} from '../http/auth.js';
import { loadOwnedNetwork } from '../http/routes-networks.js';
import {
  normalizeNetworkId,
  normalizeNodeId,
  verifyEd25519,
} from '../peer-hub/peer-crypto.js';
import type {
  ExtendedSystemSettings,
  GatewayStore,
  MemberRecord,
} from '../store/types.js';
import { sanitizeRedirectHost, type GatewayTlsBridge } from '../tls/dual-protocol-server.js';
import {
  deriveHostedRouteId,
  evaluatePwaTunnelState,
  extractHostnameFromHeader,
  matchPwaRequestLabel,
  normalizeBaseDomain,
  resolveDevicePwaAddress,
  type PwaTunnelState,
} from './domain.js';
import { verifyWildcardDomain } from './probe.js';
import type { PwaTunnelTarget } from './tunnel-proxy.js';

const PEER_AUTH_TIMESTAMP_WINDOW_MS = 5 * 60_000;
const SIGNATURE_HEX_RE = /^[0-9a-fA-F]{128}$/;
const ROUTE_ID_RE = /^[a-f0-9]{16,32}$/;
const STATUS_RATE_WINDOW_MS = 60_000;
const STATUS_RATE_MAX = 120;

export interface MemberPwaTopologyFields {
  pwaRouteId: string;
  pwaSubdomain: string | null;
  pwaFqdn: string | null;
  pwaUrl: string | null;
}

export interface EffectivePublicUrlResolution {
  url: string | null;
  source: 'settings' | 'env' | 'request' | 'none';
}

export interface IncomingPwaRouteMatch {
  hostname: string;
  state: PwaTunnelState;
  label: string;
  fqdn: string;
  routeId: string | null;
  target: PwaTunnelTarget | null;
}

export function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === '::1' || hostname === 'localhost';
}

export function extractTrustedConsoleOrigin(req: IncomingMessage): string | null {
  if (!requestIsHttps(req)) return null;
  const rawHost = readSingleHeader(req, 'host');
  const safeHost = sanitizeRedirectHost(rawHost);
  if (safeHost === null) return null;
  const hostname = extractHostnameFromHeader(safeHost);
  if (hostname === null || isLoopbackHostname(hostname)) return null;
  if (hostname.startsWith('d-') || hostname.startsWith('zr-probe-')) return null;
  return `https://${safeHost}`;
}

export async function resolvePwaTunnelRequestState(opts: {
  req: IncomingMessage;
  store: GatewayStore;
  tls?: Pick<GatewayTlsBridge, 'getRuntimeFlags' | 'getActiveCertSan'>;
  configPublicUrl?: string;
  lastConsoleUrl?: string | null;
  fallbackPublicPort?: number | null;
  ext?: ExtendedSystemSettings;
}): Promise<{ ext: ExtendedSystemSettings; state: PwaTunnelState }> {
  const ext = opts.ext ?? await opts.store.getExtendedSettings();
  const tlsEnabled = opts.tls?.getRuntimeFlags().tlsEnabled ?? false;
  const certSan = opts.tls?.getActiveCertSan?.() ?? [];
  const effectiveUrl =
    typeof ext.publicUrl === 'string' && ext.publicUrl.length > 0
      ? ext.publicUrl
      : typeof opts.configPublicUrl === 'string' && opts.configPublicUrl.length > 0
        ? opts.configPublicUrl
        : opts.lastConsoleUrl ?? null;

  const state = evaluatePwaTunnelState({
    pwaTunnelEnabled: ext.pwaTunnelEnabled,
    pwaBaseDomain: ext.pwaBaseDomain,
    pwaAllowUserSubdomain: ext.pwaAllowUserSubdomain,
    pwaExternalProxyVerifiedBase: ext.pwaExternalProxyVerifiedBase,
    pwaExternalProxyVerifiedAt: ext.pwaExternalProxyVerifiedAt,
    effectivePublicUrl: effectiveUrl,
    fallbackPublicPort: opts.fallbackPublicPort,
    transportIsHttps: tlsEnabled || requestIsHttps(opts.req),
    tlsEnabled,
    certSan,
    locale: 'zh',
  });
  return { ext, state };
}

export async function resolveIncomingPwaTarget(opts: {
  req: IncomingMessage;
  store: GatewayStore;
  tls?: Pick<GatewayTlsBridge, 'getRuntimeFlags' | 'getActiveCertSan'>;
  configPublicUrl?: string;
  lastConsoleUrl?: string | null;
  fallbackPublicPort?: number | null;
  ext?: ExtendedSystemSettings;
  state?: PwaTunnelState;
}): Promise<IncomingPwaRouteMatch | null> {
  const hostname = extractHostnameFromHeader(opts.req.headers['host']);
  if (hostname === null || isLoopbackHostname(hostname)) return null;

  const state =
    opts.state ??
    (await resolvePwaTunnelRequestState({
      req: opts.req,
      store: opts.store,
      tls: opts.tls,
      configPublicUrl: opts.configPublicUrl,
      lastConsoleUrl: opts.lastConsoleUrl,
      fallbackPublicPort: opts.fallbackPublicPort,
      ext: opts.ext,
    })).state;

  const candidateBase = state.baseDomain ?? state.configuredBaseDomain;
  const label = matchPwaRequestLabel(hostname, {
    baseDomain: candidateBase,
    consoleHost: state.consoleHost,
  });
  if (label === null || label.startsWith('zr-probe-') || candidateBase === null) {
    return null;
  }

  const target = state.status === 'ready' ? await opts.store.findMemberByPwaLabel(label) : null;
  if (target === null && state.consoleHost === null && !label.startsWith('d-')) {
    return null;
  }
  const routeId = target !== null ? deriveHostedRouteId(target.networkId, target.nodeId) : null;
  return {
    hostname,
    state,
    label,
    fqdn: `${label}.${candidateBase}`,
    routeId,
    target,
  };
}

export function resolveEffectivePublicUrl(opts: {
  extPublicUrl: string | null;
  configPublicUrl?: string;
  req?: IncomingMessage;
  observedPublicUrl?: string | null;
}): EffectivePublicUrlResolution {
  if (typeof opts.extPublicUrl === 'string' && opts.extPublicUrl.length > 0) {
    return { url: opts.extPublicUrl, source: 'settings' };
  }
  if (typeof opts.configPublicUrl === 'string' && opts.configPublicUrl.length > 0) {
    return { url: opts.configPublicUrl, source: 'env' };
  }
  if (opts.req !== undefined) {
    const rawHost = opts.req.headers['host'];
    const hostHeader = Array.isArray(rawHost) ? rawHost[0] : rawHost;
    if (typeof hostHeader === 'string' && hostHeader.trim().length > 0) {
      const proto = requestIsHttps(opts.req) ? 'https' : 'http';
      return { url: `${proto}://${hostHeader.trim()}`, source: 'request' };
    }
  }
  if (typeof opts.observedPublicUrl === 'string' && opts.observedPublicUrl.length > 0) {
    return { url: opts.observedPublicUrl, source: 'request' };
  }
  return { url: null, source: 'none' };
}

function resolveRequestLocale(ctx: RouteContext): 'zh' | 'en' {
  const rawUrl = ctx.req.url ?? '';
  const queryStart = rawUrl.indexOf('?');
  if (queryStart !== -1) {
    const qLocale = new URLSearchParams(rawUrl.slice(queryStart + 1)).get('locale')?.trim().toLowerCase();
    if (qLocale === 'en') return 'en';
    if (qLocale === 'zh') return 'zh';
  }
  const acceptLang = ctx.req.headers['accept-language'];
  const first = Array.isArray(acceptLang) ? acceptLang[0] : acceptLang;
  if (typeof first === 'string' && /^en\b/i.test(first.trim())) return 'en';
  return 'zh';
}

export async function computePwaTunnelState(opts: {
  store: GatewayStore;
  tls?: Pick<GatewayTlsBridge, 'getRuntimeFlags' | 'getActiveCertSan'>;
  configPublicUrl?: string;
  req?: IncomingMessage;
  observedPublicUrl?: string | null;
  fallbackPublicPort?: number | null;
  locale?: 'zh' | 'en';
}): Promise<PwaTunnelState> {
  const ext = await opts.store.getExtendedSettings();
  const effective = resolveEffectivePublicUrl({
    extPublicUrl: ext.publicUrl,
    configPublicUrl: opts.configPublicUrl,
    req: opts.req,
    observedPublicUrl: opts.observedPublicUrl,
  });
  const tlsEnabled = opts.tls?.getRuntimeFlags().tlsEnabled ?? false;
  const certSan = opts.tls?.getActiveCertSan?.() ?? [];
  return evaluatePwaTunnelState({
    pwaTunnelEnabled: ext.pwaTunnelEnabled,
    pwaBaseDomain: ext.pwaBaseDomain,
    pwaAllowUserSubdomain: ext.pwaAllowUserSubdomain,
    pwaExternalProxyVerifiedBase: ext.pwaExternalProxyVerifiedBase,
    pwaExternalProxyVerifiedAt: ext.pwaExternalProxyVerifiedAt,
    effectivePublicUrl: effective.url,
    fallbackPublicPort: opts.fallbackPublicPort,
    transportIsHttps: tlsEnabled || (opts.req !== undefined && requestIsHttps(opts.req)),
    tlsEnabled,
    certSan,
    locale: opts.locale ?? 'zh',
  });
}

export function toTopologyPwaTunnelSummary(state: PwaTunnelState): TopologyPwaTunnelSummary {
  return {
    mode: state.mode,
    status: state.status,
    reason: state.reason,
    tlsMode: state.tlsMode,
    baseDomain: state.baseDomain,
    suggestedBaseDomain: state.suggestedBaseDomain,
    consoleHost: state.consoleHost,
    publicPort: state.publicPort,
    allowUserSubdomain: state.allowUserSubdomain,
    tutorialUrl: state.tutorialUrl,
  };
}

export function buildTopologyPwaFields(
  members: ReadonlyArray<MemberRecord>,
  state: PwaTunnelState,
): {
  pwaTunnel: TopologyPwaTunnelSummary;
  byNodeId: Map<string, MemberPwaTopologyFields>;
} {
  const byNodeId = new Map<string, MemberPwaTopologyFields>();
  for (const member of members) {
    const routeId = deriveHostedRouteId(member.networkId, member.nodeId);
    if (state.status === 'ready' && member.status !== 'revoked') {
      const addr = resolveDevicePwaAddress({
        networkId: member.networkId,
        nodeId: member.nodeId,
        pwaSubdomain: member.pwaSubdomain,
        baseDomain: state.baseDomain,
        publicPort: state.publicPort,
      });
      byNodeId.set(member.nodeId, {
        pwaRouteId: routeId,
        pwaSubdomain: member.pwaSubdomain,
        pwaFqdn: addr.fqdn,
        pwaUrl: addr.publicUrl,
      });
    } else {
      byNodeId.set(member.nodeId, {
        pwaRouteId: routeId,
        pwaSubdomain: member.pwaSubdomain,
        pwaFqdn: null,
        pwaUrl: null,
      });
    }
  }
  return {
    pwaTunnel: toTopologyPwaTunnelSummary(state),
    byNodeId,
  };
}

function readSingleHeader(req: IncomingMessage, name: string): string {
  const value = req.headers[name];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

async function verifyHostedPeerRequest(ctx: RouteContext): Promise<{
  networkId: string;
  nodeId: string;
  member: MemberRecord;
}> {
  const networkId = normalizeNetworkId(readSingleHeader(ctx.req, 'x-zr-network-id'));
  const nodeId = normalizeNodeId(readSingleHeader(ctx.req, 'x-zr-node-id'));
  const tsRaw = readSingleHeader(ctx.req, 'x-zr-timestamp');
  const sigRaw = readSingleHeader(ctx.req, 'x-zr-signature');

  if (networkId === null || nodeId === null || !/^\d+$/.test(tsRaw) || !SIGNATURE_HEX_RE.test(sigRaw)) {
    throw new ApiError(401, 'UNAUTHORIZED', 'missing or malformed hosted peer credentials');
  }
  const timestamp = Number(tsRaw);
  if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() - timestamp) > PEER_AUTH_TIMESTAMP_WINDOW_MS) {
    throw new ApiError(401, 'INVALID_TIMESTAMP', 'hosted peer auth timestamp out of window');
  }

  const network = await ctx.store.getNetwork(networkId);
  if (network === null) {
    throw new ApiError(403, 'FORBIDDEN', 'network not found');
  }
  const members = await ctx.store.listMembers(networkId);
  const member = members.find((m) => m.nodeId === nodeId);
  if (member === undefined || member.status !== 'authorized') {
    throw new ApiError(403, 'NOT_AUTHORIZED', 'device is not authorized in this network');
  }

  const url = new URL(ctx.req.url ?? '/', 'http://gateway.internal');
  const method = (ctx.req.method ?? 'GET').toUpperCase();
  const canonical = `zr-hosted-auth-v1|${networkId}|${nodeId}|${method}|${url.pathname}|${timestamp}`;
  if (!verifyEd25519(Buffer.from(canonical, 'utf8'), member.publicKeyHex, sigRaw.toLowerCase())) {
    throw new ApiError(401, 'INVALID_SIGNATURE', 'invalid hosted peer signature');
  }

  ctx.pwaTunnel?.observeConsoleRequest?.(ctx.req);
  return { networkId, nodeId, member };
}

function buildPublicStunServers(ctx: RouteContext, state: PwaTunnelState): string[] {
  const host = state.consoleHost;
  const meta = ctx.config.runtimeMeta;
  if (host === null || meta === undefined || meta.udpPort <= 0) return [];
  const servers = [`stun:${host}:${meta.udpPort}`];
  if (meta.udpAltPort > 0 && meta.udpAltPort !== meta.udpPort) {
    servers.push(`stun:${host}:${meta.udpAltPort}`);
  }
  return servers;
}

async function handleGetHostedAssignment(ctx: RouteContext): Promise<void> {
  const { networkId, nodeId, member } = await verifyHostedPeerRequest(ctx);
  const locale = resolveRequestLocale(ctx);
  const state = await computePwaTunnelState({
    store: ctx.store,
    tls: ctx.tls,
    configPublicUrl: ctx.config.publicUrl,
    req: ctx.req,
    observedPublicUrl: ctx.pwaTunnel?.getObservedConsoleUrl?.(),
    fallbackPublicPort: ctx.pwaTunnel?.getFallbackPublicPort?.(),
    locale,
  });

  if (state.status !== 'ready') {
    sendOk(ctx.res, {
      enabled: false,
      mode: state.mode,
      status: state.status,
      reason: state.reason,
      tlsMode: state.tlsMode,
      baseDomain: state.baseDomain,
      suggestedBaseDomain: state.suggestedBaseDomain,
      tutorialUrl: state.tutorialUrl,
    });
    return;
  }

  const addr = resolveDevicePwaAddress({
    networkId,
    nodeId,
    pwaSubdomain: member.pwaSubdomain,
    baseDomain: state.baseDomain,
    publicPort: state.publicPort,
  });
  const portSuffix = state.publicPort !== null && state.publicPort !== 443 ? `:${state.publicPort}` : '';
  const statusOrigin = state.consoleHost !== null ? `https://${state.consoleHost}${portSuffix}` : '';
  const statusUrl = `${statusOrigin}/api/v1/hosted-pwa/status?routeId=${encodeURIComponent(addr.routeId)}`;
  const generation = ctx.pwaTunnel?.tunnel?.getRouteGeneration(addr.routeId) ?? 1;

  sendOk(ctx.res, {
    enabled: true,
    mode: state.mode,
    status: state.status,
    reason: state.reason,
    tlsMode: state.tlsMode,
    baseDomain: state.baseDomain,
    routeId: addr.routeId,
    generation,
    fqdn: addr.fqdn,
    publicUrl: addr.publicUrl,
    statusUrl,
    vapidSubject: state.consoleHost !== null ? `mailto:pwa@${state.consoleHost}` : 'mailto:pwa@localhost',
    stunServers: buildPublicStunServers(ctx, state),
    tutorialUrl: state.tutorialUrl,
  });
}

async function handlePutHostedReadiness(ctx: RouteContext, params: Record<string, string>): Promise<void> {
  const { networkId, nodeId } = await verifyHostedPeerRequest(ctx);
  const routeId = (params['routeId'] ?? '').trim().toLowerCase();
  const expectedRouteId = deriveHostedRouteId(networkId, nodeId);
  if (!ROUTE_ID_RE.test(routeId) || routeId !== expectedRouteId) {
    throw new ApiError(403, 'FORBIDDEN', 'routeId does not match peer identity');
  }
  const body = await readJsonObjectBody(ctx.req);
  if (typeof body['ready'] !== 'boolean') {
    throw new ApiError(400, 'INVALID_REQUEST', 'ready must be a boolean');
  }
  const rawGen = body['generation'];
  const generation = typeof rawGen === 'number' && Number.isInteger(rawGen) && rawGen >= 1 ? rawGen : 1;
  ctx.pwaTunnel?.tunnel?.setRouteReady(routeId, networkId, nodeId, body['ready'], generation);
  sendOk(ctx.res, { routeId, ready: body['ready'] });
}

function setPublicStatusCorsHeaders(ctx: RouteContext): void {
  ctx.res.setHeader('access-control-allow-origin', '*');
  ctx.res.setHeader('access-control-allow-methods', 'GET, OPTIONS');
  ctx.res.setHeader('access-control-allow-headers', 'content-type');
  ctx.res.setHeader('cache-control', 'no-store');
}

function makeHandleGetHostedStatus(limiter: SlidingWindowRateLimiter) {
  return async function handleGetHostedStatus(ctx: RouteContext): Promise<void> {
    setPublicStatusCorsHeaders(ctx);
    if (!limiter.tryConsume(requestClientIp(ctx.req))) {
      ctx.res.setHeader('retry-after', String(Math.ceil(STATUS_RATE_WINDOW_MS / 1000)));
      throw new ApiError(429, 'RATE_LIMITED', 'too many status requests, try again later');
    }
    const url = new URL(ctx.req.url ?? '/', 'http://gateway.internal');
    const routeId = (url.searchParams.get('routeId') ?? '').trim().toLowerCase();
    if (!ROUTE_ID_RE.test(routeId)) {
      throw new ApiError(400, 'INVALID_REQUEST', 'routeId must be a valid hex route identifier');
    }
    const member = await ctx.store.findMemberByHostedRouteId(routeId);
    const checkedAt = new Date().toISOString();
    if (member === null || member.status === 'revoked') {
      sendOk(ctx.res, { state: 'not_found', checkedAt });
      return;
    }
    const tunnelReady = ctx.pwaTunnel?.tunnel?.isRouteReady(routeId, member.networkId, member.nodeId) ?? false;
    const online = ctx.pwaTunnel?.isPeerOnline !== undefined
      ? ctx.pwaTunnel.isPeerOnline(member.networkId, member.nodeId)
      : tunnelReady;
    const state = member.status === 'authorized' && online && tunnelReady ? 'ready' : 'desktop_offline';
    sendOk(ctx.res, { state, checkedAt });
  };
}

async function handleOptionsHostedStatus(ctx: RouteContext): Promise<void> {
  setPublicStatusCorsHeaders(ctx);
  ctx.res.statusCode = 204;
  ctx.res.end();
}

async function handleAdminVerifyWildcard(ctx: RouteContext): Promise<void> {
  await requireAdmin(ctx);
  const body = await readJsonObjectBody(ctx.req);
  const state = await computePwaTunnelState({
    store: ctx.store,
    tls: ctx.tls,
    configPublicUrl: ctx.config.publicUrl,
    req: ctx.req,
    observedPublicUrl: ctx.pwaTunnel?.getObservedConsoleUrl?.(),
    fallbackPublicPort: ctx.pwaTunnel?.getFallbackPublicPort?.(),
  });

  let targetBase: string | null = state.baseDomain ?? state.configuredBaseDomain;
  if (body['baseDomain'] !== undefined) {
    if (typeof body['baseDomain'] !== 'string') {
      throw new ApiError(400, 'INVALID_REQUEST', 'baseDomain must be a string');
    }
    const normalized = normalizeBaseDomain(body['baseDomain']);
    if (normalized === null) {
      throw new ApiError(400, 'INVALID_DOMAIN', 'baseDomain must be a valid DNS domain');
    }
    targetBase = normalized;
  }

  if (targetBase === null) {
    throw new ApiError(400, 'PWA_BASE_DOMAIN_REQUIRED', 'pwaBaseDomain is required before running wildcard verification');
  }
  if (ctx.pwaTunnel?.probeRegistry === undefined) {
    throw new ApiError(500, 'INTERNAL', 'probe registry is not available');
  }

  const result = await verifyWildcardDomain({
    baseDomain: targetBase,
    publicPort: state.publicPort,
    registry: ctx.pwaTunnel.probeRegistry,
    requestFn: ctx.pwaTunnel.probeRequestFn,
  });

  if (!result.ok) {
    sendOk(ctx.res, {
      verified: false,
      fqdn: result.fqdn,
      baseDomain: targetBase,
      code: result.code,
      message: result.message,
    });
    return;
  }

  await ctx.store.updateExtendedSettings({
    pwaExternalProxyVerifiedBase: targetBase,
    pwaExternalProxyVerifiedAt: result.verifiedAt,
  });
  await runHook(ctx.hooks.onHostedPwaUpdated);

  sendOk(ctx.res, {
    verified: true,
    fqdn: result.fqdn,
    baseDomain: targetBase,
    verifiedAt: result.verifiedAt,
  });
}

async function handleCreatePwaGrant(ctx: RouteContext, params: Record<string, string>): Promise<void> {
  const user = await requireUser(ctx);
  const network = await loadOwnedNetwork(ctx, user.id, params['id'] ?? '');
  const nodeId = normalizeNodeId(params['nodeId'] ?? '');
  if (nodeId === null) {
    throw new ApiError(404, 'MEMBER_NOT_FOUND', 'device not found');
  }
  const member = (await ctx.store.listMembers(network.id)).find((m) => m.nodeId === nodeId);
  if (member === undefined) {
    throw new ApiError(404, 'MEMBER_NOT_FOUND', 'device not found');
  }
  if (member.status !== 'authorized') {
    throw new ApiError(409, 'MEMBER_NOT_AUTHORIZED', 'device is not authorized');
  }
  const grants = ctx.pwaTunnel?.grants;
  if (grants === undefined) {
    throw new ApiError(503, 'PWA_TUNNEL_UNAVAILABLE', 'mobile PWA grant store is not available');
  }
  const state = await computePwaTunnelState({
    store: ctx.store,
    tls: ctx.tls,
    configPublicUrl: ctx.config.publicUrl,
    req: ctx.req,
    observedPublicUrl: ctx.pwaTunnel?.getObservedConsoleUrl?.(),
    fallbackPublicPort: ctx.pwaTunnel?.getFallbackPublicPort?.(),
    locale: resolveRequestLocale(ctx),
  });
  if (state.status !== 'ready') {
    throw new ApiError(409, 'PWA_TUNNEL_NOT_READY', 'mobile PWA tunnel is not ready');
  }
  if (ctx.pwaTunnel?.isPeerOnline !== undefined && !ctx.pwaTunnel.isPeerOnline(network.id, member.nodeId)) {
    throw new ApiError(409, 'PEER_OFFLINE', 'device is offline');
  }
  const body = await readJsonObjectBody(ctx.req);
  if (body['autoApprove'] !== undefined && typeof body['autoApprove'] !== 'boolean') {
    throw new ApiError(400, 'INVALID_REQUEST', 'autoApprove must be a boolean');
  }
  if (body['deviceLabel'] !== undefined && typeof body['deviceLabel'] !== 'string') {
    throw new ApiError(400, 'INVALID_REQUEST', 'deviceLabel must be a string');
  }
  const autoApprove = body['autoApprove'] !== false;
  const deviceLabel = typeof body['deviceLabel'] === 'string' && body['deviceLabel'].trim().length > 0
    ? body['deviceLabel'].trim().slice(0, 40)
    : null;
  const addr = resolveDevicePwaAddress({
    networkId: network.id,
    nodeId: member.nodeId,
    pwaSubdomain: member.pwaSubdomain,
    baseDomain: state.baseDomain,
    publicPort: state.publicPort,
  });
  const created = grants.createGrant({
    routeId: addr.routeId,
    networkId: network.id,
    nodeId: member.nodeId,
    ownerId: user.id,
    autoApprove,
    deviceLabel,
  });
  sendOk(ctx.res, {
    grantId: created.grantId,
    routeId: addr.routeId,
    fqdn: addr.fqdn,
    publicUrl: addr.publicUrl,
    token: created.rawToken,
    loginUrl: `${addr.publicUrl}/lan-gate/hosted/redeem?grant=${encodeURIComponent(created.rawToken)}`,
    autoApprove: created.autoApprove,
    expiresAt: created.expiresAt,
  }, 201);
}

async function handleRedeemPwaGrant(ctx: RouteContext): Promise<void> {
  const { networkId, nodeId } = await verifyHostedPeerRequest(ctx);
  const body = await readJsonObjectBody(ctx.req);
  const routeId = typeof body['routeId'] === 'string' ? body['routeId'].trim().toLowerCase() : '';
  const token = typeof body['token'] === 'string' ? body['token'] : '';
  const expectedRouteId = deriveHostedRouteId(networkId, nodeId);
  if (routeId !== expectedRouteId || token.length < 16) {
    throw new ApiError(404, 'GRANT_NOT_FOUND', 'grant not found or expired');
  }
  const redeemed = ctx.pwaTunnel?.grants?.redeemGrant(routeId, token) ?? null;
  if (redeemed === null) {
    throw new ApiError(404, 'GRANT_NOT_FOUND', 'grant not found or expired');
  }
  sendOk(ctx.res, {
    grantId: redeemed.grantId,
    routeId: redeemed.routeId,
    autoApprove: redeemed.autoApprove,
    deviceLabel: redeemed.deviceLabel,
    redeemedAt: redeemed.redeemedAt,
  });
}

export function buildPwaTunnelRoutes(): RouteDef[] {
  const statusRateLimiter = new SlidingWindowRateLimiter(STATUS_RATE_WINDOW_MS, STATUS_RATE_MAX);
  return [
    { method: 'GET', path: '/api/v1/hosted-pwa/assignment', handler: handleGetHostedAssignment },
    { method: 'PUT', path: '/api/v1/hosted-pwa/routes/:routeId/readiness', handler: handlePutHostedReadiness },
    { method: 'POST', path: '/api/v1/hosted-pwa/grants/redeem', handler: handleRedeemPwaGrant },
    { method: 'GET', path: '/api/v1/hosted-pwa/status', handler: makeHandleGetHostedStatus(statusRateLimiter) },
    { method: 'OPTIONS', path: '/api/v1/hosted-pwa/status', handler: handleOptionsHostedStatus },
    { method: 'POST', path: '/api/v1/networks/:id/members/:nodeId/pwa-grant', handler: handleCreatePwaGrant },
    { method: 'POST', path: '/api/v1/admin/pwa-tunnel/verify', handler: handleAdminVerifyWildcard },
  ];
}
