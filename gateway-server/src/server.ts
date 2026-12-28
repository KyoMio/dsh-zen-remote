// HTTP Server 组装（PG-4）：路由表汇集、同源写保护、统一信封与错误映射。
// PG-5 的 WS/SSE 与入网协议入口在此基础上扩展，不改变这里的分发语义。
import http from 'node:http';
import { IncomingMessage, ServerResponse } from 'node:http';

import type { GatewayIceServer } from './config.js';
import { NOOP_RUNTIME_STATS } from './shared/runtime-contracts.js';
import type {
  ApiServerConfig,
  GatewayHooks,
  GatewayRuntimeMeta,
  GatewayRuntimeStats,
  TopologyProvider,
} from './shared/runtime-contracts.js';
import {
  bindRequestTrustedProxies,
  parseTrustedProxyCidrs,
  requestClientIp,
} from './shared/trusted-proxy.js';
import type { TrustedProxyEntries } from './shared/trusted-proxy.js';
import {
  ApiError,
  matchRoute,
  sendError,
  storeErrorToApiError,
} from './http/primitives.js';
import type { RouteContext, RouteDef } from './http/primitives.js';
import { buildAuthRoutes } from './http/routes-auth.js';
import { isCrossSiteWrite } from './http/session-guard.js';
import { buildAccountRoutes } from './http/routes-account.js';
import { buildNetworkRoutes } from './http/routes-networks.js';
import { buildRelayControlRoutes } from './http/routes-relay-control.js';
import type { NatObservation } from './peer-hub/udp-stun.js';
import type { OwnerPermits } from './peer-hub/owner-permits.js';
import type { RelayAuthority } from './peer-hub/relay-authority.js';
import { buildAdminRoutes } from './http/routes-admin.js';
import { buildTopologyRoutes } from './http/routes-topology.js';
import { createStaticHost } from './http/static-host.js';
import type { StaticHost } from './http/static-host.js';
import type { GatewayTlsBridge } from './tls/dual-protocol-server.js';
import type { GatewayUpdateBridge } from './update/update-manager.js';
import { extractHostnameFromHeader } from './pwa-tunnel/domain.js';
import { PwaGrantStore } from './pwa-tunnel/grants.js';
import { WildcardProbeRegistry, type ProbeRequestFn } from './pwa-tunnel/probe.js';
import {
  buildPwaTunnelRoutes,
  isLoopbackHostname,
  resolveIncomingPwaTarget,
  resolvePwaTunnelRequestState,
} from './pwa-tunnel/routes.js';
import type { SelfHostedPwaTunnel } from './pwa-tunnel/tunnel-proxy.js';
import { PgStore } from './store/pg-store.js';
import { StoreError } from './store/types.js';
import type { ExtendedSystemSettings, GatewayStore, PwaMemberLookup } from './store/types.js';

export type { GatewayTlsBridge } from './tls/dual-protocol-server.js';

const SETTINGS_CACHE_TTL_MS = 2000;
const MEMBER_ROUTE_POSITIVE_TTL_MS = 3000;
const MEMBER_ROUTE_NEGATIVE_TTL_MS = 1500;
const MEMBER_ROUTE_POSITIVE_MAX_ENTRIES = 1024;
const MEMBER_ROUTE_NEGATIVE_MAX_ENTRIES = 1024;

const SETTINGS_MUTATOR_METHODS = [
  'updateExtendedSettings',
  'updateSettings',
  'updateUserGroup',
  'deleteUserGroup',
] as const satisfies readonly (keyof GatewayStore)[];

// `flushMemberTelemetry` is intentionally excluded: it only updates telemetry/usage columns
// (`cumulative_relay_bytes`, `last_ip`, `nat_type`, `last_seen_at`) and never modifies routing
// fields (`hosted_route_id`, `pwa_subdomain`, `status`), so periodic telemetry flushes must not
// evict the member route cache.
const MEMBER_ROUTE_MUTATOR_METHODS = [
  'updateMemberProfile',
  'transitionMemberStatus',
  'upsertMemberJoinAttempt',
  'removeMember',
  'deleteNetwork',
  'deleteUser',
] as const satisfies readonly (keyof GatewayStore)[];

interface InvalidatorRegistryEntry {
  listeners: Set<() => void>;
  allAttached: boolean;
}

const storeSettingsInvalidators = new WeakMap<GatewayStore, InvalidatorRegistryEntry>();
const storeMemberRouteInvalidators = new WeakMap<GatewayStore, InvalidatorRegistryEntry>();
const cachedGatewayStores = new WeakSet<GatewayStore>();

function attachMethodInvalidators(
  store: GatewayStore,
  registry: WeakMap<GatewayStore, InvalidatorRegistryEntry>,
  methods: readonly (keyof GatewayStore)[],
  invalidate: () => void,
): boolean {
  let entry = registry.get(store);
  if (entry === undefined) {
    entry = { listeners: new Set(), allAttached: true };
    registry.set(store, entry);
    const currentEntry = entry;
    const wrapMutator = (method: keyof GatewayStore): boolean => {
      const orig = (store[method] as unknown) as ((...args: unknown[]) => Promise<unknown>) | undefined;
      if (typeof orig !== 'function') return true;
      try {
        Object.defineProperty(store, method, {
          configurable: true,
          writable: true,
          value: async (...args: unknown[]) => {
            try {
              return await orig.apply(store, args);
            } finally {
              for (const cb of currentEntry.listeners) cb();
            }
          },
        });
        return true;
      } catch {
        return false;
      }
    };
    for (const method of methods) {
      if (!wrapMutator(method)) {
        currentEntry.allAttached = false;
      }
    }
  }
  if (!entry.allAttached) {
    return false;
  }
  entry.listeners.add(invalidate);
  return true;
}

export interface CachedGatewayStoreOptions {
  /**
   * Extended system settings cache TTL in ms. Defaults to `0` (disabled) when backed by a
   * potentially multi-process `PgStore` so cross-replica tunnel toggles and domain updates take
   * effect immediately on HTTP and WebSocket upgrades; defaults to `2000` ms otherwise.
   */
  settingsTtlMs?: number;
  /**
   * Positive member-route cache TTL in ms. In-process write invalidation only clears the local
   * process cache, so when backed by a potentially multi-process `PgStore` this defaults to `0`
   * (disabled) to prevent stale cross-replica misrouting on subdomain reassignment. Set explicitly
   * (e.g. via `ZR_GATEWAY_MEMBER_ROUTE_CACHE_TTL_MS`) only for single-process deployments or when
   * a bounded staleness window is acceptable.
   */
  memberPositiveTtlMs?: number;
  memberNegativeTtlMs?: number;
  /** Max entries for the positive member-route LRU cache (defaults to `memberMaxEntries` or 1024). */
  memberPositiveMaxEntries?: number;
  /** Max entries for the negative (`null`) member-route LRU cache (defaults to `memberMaxEntries` or 1024). */
  memberNegativeMaxEntries?: number;
  /** Shared fallback max entries for both positive and negative member-route caches. */
  memberMaxEntries?: number;
  /**
   * Whether the backing store may be shared across multiple gateway processes.
   * Defaults to `store instanceof PgStore`.
   */
  multiProcessStore?: boolean;
  now?: () => number;
}

interface PositiveMemberRouteCacheEntry {
  value: PwaMemberLookup;
  expiresAt: number;
}

function setBoundedLruEntry<V>(cache: Map<string, V>, maxEntries: number, key: string, entry: V): void {
  cache.delete(key);
  while (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
  cache.set(key, entry);
}

export function createCachedGatewayStore(
  store: GatewayStore,
  options: CachedGatewayStoreOptions = {},
): GatewayStore {
  if (cachedGatewayStores.has(store)) {
    return store;
  }

  const isMultiProcessStore = options.multiProcessStore ?? (store instanceof PgStore);
  const settingsTtlMs = options.settingsTtlMs ?? (isMultiProcessStore ? 0 : SETTINGS_CACHE_TTL_MS);
  const memberPositiveTtlMs =
    options.memberPositiveTtlMs ?? (isMultiProcessStore ? 0 : MEMBER_ROUTE_POSITIVE_TTL_MS);
  const memberNegativeTtlMs = options.memberNegativeTtlMs ?? MEMBER_ROUTE_NEGATIVE_TTL_MS;
  const memberPositiveMaxEntries =
    options.memberPositiveMaxEntries ?? options.memberMaxEntries ?? MEMBER_ROUTE_POSITIVE_MAX_ENTRIES;
  const memberNegativeMaxEntries =
    options.memberNegativeMaxEntries ?? options.memberMaxEntries ?? MEMBER_ROUTE_NEGATIVE_MAX_ENTRIES;
  const nowFn = options.now ?? Date.now;

  let cachedSettings: ExtendedSystemSettings | null = null;
  let cachedSettingsAt = 0;
  let settingsEpoch = 0;
  let settingsInFlight: Promise<ExtendedSystemSettings> | null = null;
  const invalidateSettingsCache = (): void => {
    settingsEpoch += 1;
    cachedSettings = null;
    cachedSettingsAt = 0;
    settingsInFlight = null;
  };
  const settingsInvalidatorsAttached = attachMethodInvalidators(
    store,
    storeSettingsInvalidators,
    SETTINGS_MUTATOR_METHODS,
    invalidateSettingsCache,
  );

  let memberEpoch = 0;
  let memberReadSeq = 0;
  const positiveMemberCache = new Map<string, PositiveMemberRouteCacheEntry>();
  const negativeMemberCache = new Map<string, number>();
  const memberLatestPositiveSeq = new Map<string, number>();
  const memberLatestPositiveSeqMaxEntries = Math.max(memberPositiveMaxEntries, MEMBER_ROUTE_POSITIVE_MAX_ENTRIES);
  const memberInFlight = new Map<string, Promise<PwaMemberLookup | null>>();
  const invalidateMemberRouteCache = (): void => {
    memberEpoch += 1;
    positiveMemberCache.clear();
    negativeMemberCache.clear();
    memberLatestPositiveSeq.clear();
    memberInFlight.clear();
  };
  const memberRouteInvalidatorsAttached = attachMethodInvalidators(
    store,
    storeMemberRouteInvalidators,
    MEMBER_ROUTE_MUTATOR_METHODS,
    invalidateMemberRouteCache,
  );

  const canCacheSettings =
    settingsInvalidatorsAttached && typeof store.getExtendedSettings === 'function';
  const canCacheHostedRoute =
    memberRouteInvalidatorsAttached && typeof store.findMemberByHostedRouteId === 'function';
  const canCachePwaLabel =
    memberRouteInvalidatorsAttached && typeof store.findMemberByPwaLabel === 'function';

  if (!canCacheSettings && !canCacheHostedRoute && !canCachePwaLabel) {
    return store;
  }

  const getExtendedSettingsCached = (): Promise<ExtendedSystemSettings> => {
    if (settingsTtlMs <= 0) {
      return store.getExtendedSettings();
    }
    const now = nowFn();
    if (cachedSettings !== null && now - cachedSettingsAt < settingsTtlMs) {
      return Promise.resolve(cachedSettings);
    }
    if (settingsInFlight !== null) return settingsInFlight;
    const readEpoch = settingsEpoch;
    const reqPromise = store
      .getExtendedSettings()
      .then((ext) => {
        if (readEpoch === settingsEpoch) {
          cachedSettings = ext;
          cachedSettingsAt = nowFn();
        }
        return ext;
      })
      .finally(() => {
        if (settingsInFlight === reqPromise) settingsInFlight = null;
      });
    settingsInFlight = reqPromise;
    return reqPromise;
  };

  const setMemberCacheEntry = (cacheKey: string, value: PwaMemberLookup | null, readSeq: number): void => {
    if (value !== null) {
      const prevPositiveSeq = memberLatestPositiveSeq.get(cacheKey) ?? 0;
      if (readSeq > prevPositiveSeq) {
        setBoundedLruEntry(memberLatestPositiveSeq, memberLatestPositiveSeqMaxEntries, cacheKey, readSeq);
      }
      negativeMemberCache.delete(cacheKey);
      if (memberPositiveMaxEntries <= 0 || memberPositiveTtlMs <= 0) return;
      setBoundedLruEntry(positiveMemberCache, memberPositiveMaxEntries, cacheKey, {
        value,
        expiresAt: nowFn() + memberPositiveTtlMs,
      });
      return;
    }
    const latestPositiveSeq = memberLatestPositiveSeq.get(cacheKey) ?? 0;
    if (readSeq < latestPositiveSeq) {
      return;
    }
    positiveMemberCache.delete(cacheKey);
    if (memberNegativeMaxEntries <= 0 || memberNegativeTtlMs <= 0) return;
    setBoundedLruEntry(negativeMemberCache, memberNegativeMaxEntries, cacheKey, nowFn() + memberNegativeTtlMs);
  };

  const lookupMemberCached = (
    prefix: 'route:' | 'label:',
    rawKey: string,
    fetcher: (normalized: string) => Promise<PwaMemberLookup | null>,
  ): Promise<PwaMemberLookup | null> => {
    const normalized = rawKey.trim().toLowerCase();
    const cacheKey = `${prefix}${normalized}`;
    const now = nowFn();

    const positiveHit = positiveMemberCache.get(cacheKey);
    if (positiveHit !== undefined) {
      if (now < positiveHit.expiresAt) {
        positiveMemberCache.delete(cacheKey);
        positiveMemberCache.set(cacheKey, positiveHit);
        return Promise.resolve(positiveHit.value);
      }
      positiveMemberCache.delete(cacheKey);
    }

    const negativeExpiresAt = negativeMemberCache.get(cacheKey);
    if (negativeExpiresAt !== undefined) {
      if (now < negativeExpiresAt) {
        negativeMemberCache.delete(cacheKey);
        negativeMemberCache.set(cacheKey, negativeExpiresAt);
        return Promise.resolve(null);
      }
      negativeMemberCache.delete(cacheKey);
    }

    if (memberPositiveTtlMs > 0) {
      const existing = memberInFlight.get(cacheKey);
      if (existing !== undefined) return existing;
    }

    const readEpoch = memberEpoch;
    const readSeq = ++memberReadSeq;
    const reqPromise = fetcher(normalized)
      .then((result) => {
        if (readEpoch === memberEpoch) {
          setMemberCacheEntry(cacheKey, result, readSeq);
        }
        return result;
      })
      .finally(() => {
        if (memberInFlight.get(cacheKey) === reqPromise) {
          memberInFlight.delete(cacheKey);
        }
      });
    if (memberPositiveTtlMs > 0) {
      memberInFlight.set(cacheKey, reqPromise);
    }
    return reqPromise;
  };

  const findMemberByHostedRouteIdCached = canCacheHostedRoute
    ? (routeId: string) =>
        lookupMemberCached('route:', routeId, (normalized) => store.findMemberByHostedRouteId(normalized))
    : null;
  const findMemberByPwaLabelCached = canCachePwaLabel
    ? (label: string) =>
        lookupMemberCached('label:', label, (normalized) => store.findMemberByPwaLabel(normalized))
    : null;

  const cachedStore = new Proxy(Object.create(store) as GatewayStore, {
    get(_target, prop) {
      if (prop === 'getExtendedSettings' && canCacheSettings) {
        return getExtendedSettingsCached;
      }
      if (prop === 'findMemberByHostedRouteId' && findMemberByHostedRouteIdCached !== null) {
        return findMemberByHostedRouteIdCached;
      }
      if (prop === 'findMemberByPwaLabel' && findMemberByPwaLabelCached !== null) {
        return findMemberByPwaLabelCached;
      }
      const value = Reflect.get(store, prop, store);
      if (typeof value === 'function' && prop !== 'constructor') {
        return (...args: unknown[]) => value.apply(store, args);
      }
      return value;
    },
    set(_target, prop, value) {
      return Reflect.set(store, prop, value, store);
    },
  });
  cachedGatewayStores.add(cachedStore);
  return cachedStore;
}

export interface GatewayApiServerOptions {
  store: GatewayStore;
  /** 秘密加密主密钥（loadOrCreateMasterKey / deriveMasterKeyFromSecret 的产物） */
  masterKey: Buffer;
  /** 对外可达基础 URL；缺省时 joinUri 取请求 Host 头 */
  publicUrl?: string;
  /** Optional public STUN hostname/IP fallback when consoleHost is null */
  publicStunHost?: string;
  /** Optional static ICE/TURN server entries for hosted PWA assignments */
  iceServers?: readonly GatewayIceServer[];
  /** GC-6a 只读运行态元信息（/admin/runtime 展示与安全告警）；缺省按保守值呈现 */
  runtimeMeta?: GatewayRuntimeMeta;
  /** PG-5 运行时统计注入（在线设备数 / 实时中转速率）；缺省全 0 */
  runtime?: GatewayRuntimeStats;
  /** PG-5 实时钩子；缺省无钩子 */
  hooks?: GatewayHooks;
  /** PG-5 拓扑实时层（ws-hub）；提供后注册 /topology 与 /events 路由 */
  topology?: TopologyProvider;
  /** PG-6b 控制台静态托管根目录（vite 产物 dist/public）；缺省不托管，纯 API 语义不变 */
  staticRoot?: string;
  /** GT-2/GT-3 原生单端口 TLS 控制器（/admin/runtime 与 /admin/tls* 使用） */
  tls?: GatewayTlsBridge;
  /** T5 容器内热更新控制器（/admin/runtime 与 /admin/update* 使用） */
  update?: GatewayUpdateBridge;
  /** Per-instance trusted proxy entries (raw or parsed); bound to each request so instances stay isolated */
  trustedProxies?: TrustedProxyEntries;
  ownerPermits?: OwnerPermits;
  relayAuthority?: RelayAuthority;
  onRelayNat?: (record: NatObservation) => void;
  pwaTunnel?: {
    tunnel?: SelfHostedPwaTunnel;
    probeRegistry?: WildcardProbeRegistry;
    grants?: PwaGrantStore;
    isPeerOnline?: (networkId: string, nodeId: string) => boolean;
    probeRequestFn?: ProbeRequestFn;
    getFallbackPublicPort?: () => number | null;
  };
}

export type ApiServerOptions = GatewayApiServerOptions;

/**
 * 该不该由静态层接手：GET/HEAD 且第一个路径段不是 `api` / `peer`。
 * WS 升级请求走 server 的 upgrade 事件，与这里的分发无关。
 */
function isConsolePath(req: IncomingMessage): boolean {
  const method = req.method ?? '';
  if (method !== 'GET' && method !== 'HEAD') return false;
  try {
    const { pathname } = new URL(req.url ?? '/', 'http://gateway.internal');
    const first = pathname.slice(1).split('/', 1)[0] ?? '';
    return first !== 'api' && first !== 'peer';
  } catch {
    return true; // 解析不了的 URL 交给静态层回 404
  }
}

function isHostedPwaStatusRequest(req: IncomingMessage): boolean {
  const method = (req.method ?? '').toUpperCase();
  if (method !== 'GET' && method !== 'OPTIONS') return false;
  try {
    const { pathname } = new URL(req.url ?? '/', 'http://gateway.internal');
    return pathname === '/api/v1/hosted-pwa/status';
  } catch {
    return false;
  }
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function readAuthorizationHeader(req: IncomingMessage): string {
  const value = req.headers.authorization;
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

interface DispatchDeps {
  routes: readonly RouteDef[];
  ctx: Omit<RouteContext, 'req' | 'res'>;
}

async function dispatch(req: IncomingMessage, res: ServerResponse, deps: DispatchDeps): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://gateway.internal');
  const segments = url.pathname
    .split('/')
    .filter((s) => s.length > 0)
    .map(safeDecodeSegment);

  // 同源写保护顶在最前：跨站写请求在读路由、读体之前直接 403。
  // 豁免：带 Authorization: Bearer 的 /api/v1/ 写请求跳过同源检查——浏览器跨站
  // 请求带不上自定义 Authorization 头（CORS 预检必拦），且 /api/v1/ 全部路由的
  // Bearer 通道都绝不回退 Cookie，因此该通道天然免疫 CSRF。
  const isBearerApi =
    /^Bearer(?:\s|$)/i.test(readAuthorizationHeader(req).trim()) && url.pathname.startsWith('/api/v1/');
  if (!isBearerApi && isCrossSiteWrite(req)) {
    sendError(res, 403, 'FORBIDDEN_ORIGIN', 'cross-site write requests are rejected');
    return;
  }

  const match = matchRoute(deps.routes, req.method ?? 'GET', segments);
  if (match === null) {
    sendError(res, 404, 'NOT_FOUND', 'no such API route');
    return;
  }

  // GC-6a：逐请求热读 settings.publicUrl（管理员改完即刻生效，无需重启）——
  // 覆盖 env 配置值；settings 未配（null）时回落 options.publicUrl，再回落请求头推断。
  const ext = await deps.ctx.store.getExtendedSettings();
  const config: ApiServerConfig =
    ext.publicUrl !== null && ext.publicUrl.length > 0
      ? { ...deps.ctx.config, publicUrl: ext.publicUrl }
      : deps.ctx.config;

  const ctx: RouteContext = { req, res, ...deps.ctx, config };
  try {
    await match.handler(ctx, match.params);
  } catch (err) {
    if (err instanceof ApiError) {
      sendError(res, err.status, err.code, err.message);
    } else if (err instanceof StoreError) {
      const mapped = storeErrorToApiError(err);
      sendError(res, mapped.status, mapped.code, mapped.message);
    } else {
      // 内部错误脱敏：不向客户端泄漏堆栈或消息
      sendError(res, 500, 'INTERNAL', 'internal server error');
    }
  } finally {
    req.resume(); // 未读的请求体直接丢弃，保住 keep-alive 连接复用
  }
}

/** 产出可直接交给 http.createServer 的请求 handler（PG-5 反代/挂载可复用） */
export function createApiRequestHandler(options: GatewayApiServerOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const config: ApiServerConfig = {
    publicUrl: options.publicUrl,
    runtimeMeta: options.runtimeMeta,
    ...(options.publicStunHost !== undefined ? { publicStunHost: options.publicStunHost } : {}),
    ...(options.iceServers !== undefined ? { iceServers: options.iceServers } : {}),
  };
  const cachedStore = createCachedGatewayStore(options.store);

  const hasPwaTunnel = options.pwaTunnel !== undefined;
  const probeRegistry = hasPwaTunnel ? (options.pwaTunnel?.probeRegistry ?? new WildcardProbeRegistry()) : null;
  const grantStore = hasPwaTunnel ? (options.pwaTunnel?.grants ?? new PwaGrantStore()) : undefined;
  const pwaTunnel = hasPwaTunnel ? options.pwaTunnel?.tunnel : undefined;
  const fallbackPort =
    options.runtimeMeta !== undefined &&
    Number.isInteger(options.runtimeMeta.listenPort) &&
    options.runtimeMeta.listenPort > 0
      ? options.runtimeMeta.listenPort
      : null;
  const getFallbackPublicPort = options.pwaTunnel?.getFallbackPublicPort ?? (() => fallbackPort);

  const deps: DispatchDeps = {
    routes: [
      ...buildAuthRoutes(),
      ...buildAccountRoutes(),
      ...buildNetworkRoutes(),
      ...(options.relayAuthority !== undefined ? buildRelayControlRoutes(options.relayAuthority, options.onRelayNat) : []),
      ...buildAdminRoutes(),
      ...(hasPwaTunnel ? buildPwaTunnelRoutes() : []),
      ...(options.topology !== undefined ? buildTopologyRoutes() : []),
    ],
    ctx: {
      store: cachedStore,
      ownerPermits: options.ownerPermits,
      masterKey: options.masterKey,
      config,
      runtime: options.runtime ?? NOOP_RUNTIME_STATS,
      hooks: options.hooks ?? {},
      topology: options.topology,
      tls: options.tls,
      update: options.update,
      ...(hasPwaTunnel && probeRegistry !== null ? {
        pwaTunnel: {
          probeRegistry,
          tunnel: pwaTunnel,
          grants: grantStore,
          isPeerOnline: options.pwaTunnel?.isPeerOnline,
          probeRequestFn: options.pwaTunnel?.probeRequestFn,
          getFallbackPublicPort,
        },
      } : {}),
    },
  };
  const staticHost: StaticHost | null = options.staticRoot !== undefined ? createStaticHost(options.staticRoot) : null;
  const trustedProxies = parseTrustedProxyCidrs(options.trustedProxies);
  const runDispatch = (req: IncomingMessage, res: ServerResponse): void => {
    dispatch(req, res, deps).catch(() => {
      sendError(res, 500, 'INTERNAL', 'internal server error');
    });
  };
  const runConsoleOrDispatch = (req: IncomingMessage, res: ServerResponse): void => {
    if (staticHost === null || !isConsolePath(req)) {
      runDispatch(req, res);
      return;
    }
    void staticHost(req, res).then((handled) => {
      if (!handled) runDispatch(req, res);
    });
  };
  const tryHandlePwaHost = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const hostname = extractHostnameFromHeader(req.headers['host']);
    if (hostname === null || isLoopbackHostname(hostname)) return false;

    const { ext, state } = await resolvePwaTunnelRequestState({
      store: cachedStore,
      tls: options.tls,
      configPublicUrl: options.publicUrl,
      fallbackPublicPort: getFallbackPublicPort(),
    });
    const probeBase = state.baseDomain ?? ext.pwaBaseDomain ?? state.suggestedBaseDomain;
    if (probeRegistry !== null && probeRegistry.tryRespondProbe(req, res, hostname, probeBase)) {
      return true;
    }
    if (isHostedPwaStatusRequest(req)) {
      return false;
    }
    if (pwaTunnel !== undefined) {
      const matched = await resolveIncomingPwaTarget({
        req,
        store: cachedStore,
        ext,
        state,
      });
      if (matched !== null) {
        await pwaTunnel.handleHttpRequest({
          req,
          res,
          target: matched.target,
          routeId: matched.routeId,
          state: matched.state,
          fqdn: matched.fqdn,
          clientIp: requestClientIp(req),
        });
        return true;
      }
    }
    return false;
  };
  return (req, res) => {
    bindRequestTrustedProxies(req, trustedProxies);
    const hostname = hasPwaTunnel ? extractHostnameFromHeader(req.headers['host']) : null;
    if (!hasPwaTunnel || hostname === null || isLoopbackHostname(hostname)) {
      runConsoleOrDispatch(req, res);
      return;
    }
    void tryHandlePwaHost(req, res)
      .then((handled) => {
        if (!handled) runConsoleOrDispatch(req, res);
      })
      .catch(() => {
        if (!res.headersSent) sendError(res, 500, 'INTERNAL', 'internal server error');
      });
  };
}

export function createGatewayApiServer(options: GatewayApiServerOptions): http.Server {
  return http.createServer(createApiRequestHandler(options));
}
