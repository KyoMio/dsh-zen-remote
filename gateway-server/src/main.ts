// 组装根（PG-6b）：把 store（SQLite WAL / PG）、主密钥、WS hub、双 UDP STUN、
// REST API 与控制台静态托管装进同一个 http.Server，并管好生命周期——
// `node --experimental-sqlite dist/main.js` 直接启动；测试经 startGateway
// 拿到句柄并逐层 close()（hub → udp → server → store），不留悬挂句柄。
// 主密钥来源与初始管理员：master.key / env secret 由 loadOrCreateMasterKey
// 决定；管理员账号经 store.ensureBootstrapAdmin 引导——空库且未给
// ZR_GATEWAY_ADMIN_PASSWORD 时生成 16 位随机密码，仅在创建成功的输出里
// 打印一次（result.generatedPassword），已建库重启绝不重复创建或改密。
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveGatewayConfig } from './config.js';
import type { GatewayConfig } from './config.js';
import { OwnerPermits, type VerifyJoinPermit } from './peer-hub/owner-permits.js';
import { loadRelayAuthority } from './peer-hub/relay-authority.js';
import { loadOrCreateMasterKey } from './master-key.js';
import { createApiRequestHandler, createCachedGatewayStore } from './server.js';
import type { GatewayTlsBridge } from './server.js';
import { PgStore } from './store/pg-store.js';
import { SqliteStore } from './store/sqlite-store.js';
import type { BootstrapAdminResult, ExtendedSystemSettings, GatewayStore, SystemSettings } from './store/types.js';
import { PeerWsHub } from './peer-hub/ws-hub.js';
import { startRelayEdge } from './peer-hub/relay-edge.js';
import { RelayUsageMeter } from './peer-hub/relay-usage-meter.js';
import { UdpStunService } from './peer-hub/udp-stun.js';
import { createDualProtocolServer } from './tls/dual-protocol-server.js';
import { TlsManager } from './tls/tls-manager.js';
import {
  IdleAutoUpdateScheduler,
  UpdateManager,
  createGatewayUpdateBridge,
  type UpdateManagerOptions,
} from './update/update-manager.js';
import { readPackageVersion, resolveAppRootPackagePath } from './update/version.js';
import { bindRequestTrustedProxies, parseTrustedProxyCidrs, requestClientIp } from './shared/trusted-proxy.js';
import { PwaGrantStore } from './pwa-tunnel/grants.js';
import { WildcardProbeRegistry } from './pwa-tunnel/probe.js';
import {
  buildTopologyPwaFields,
  computePwaTunnelState,
  resolveIncomingPwaTarget,
} from './pwa-tunnel/routes.js';
import { SelfHostedPwaTunnel } from './pwa-tunnel/tunnel-proxy.js';

/** Convention exit code consumed by `bootstrap.ts` to hot-swap without exiting PID 1. */
export const UPDATE_RESTART_EXIT_CODE = 75;

export interface GatewayInstance {
  readonly config: GatewayConfig;
  readonly store: GatewayStore;
  readonly tls: TlsManager;
  readonly hub: PeerWsHub;
  readonly udp: UdpStunService;
  readonly server: http.Server;
  readonly updateManager: UpdateManager;
  /** 引导管理员的结果：created=false 表示复用已有账号（数据库已初始化过） */
  readonly admin: BootstrapAdminResult;
  /** HTTP/TLS 实际监听端口（config.port=0 时为内核分配值） */
  readonly port: number;
  /** UDP 实际端口；altPort=null 表示辅助口已按配置关闭 */
  readonly udpPorts: { primaryPort: number; altPort: number | null };
  /** 本机回环访问入口（打印与测试用，随初始 TLS 状态为 http:// 或 https://） */
  readonly base: string;
  /** 注册由管理台触发热更新重启时的回调（主要由 main() 挂接 exit 75 停机链） */
  setOnUpdateRestart(fn: (() => void) | null): void;
  /** 逐层关停（PC-19 第二片）：UDP → WS（末批遥测刷盘确认后才过）→ HTTP/TLS → 数据库；共享墙钟预算与同一真实结果 */
  close(): Promise<void>;
}

export interface StartGatewayOptions {
  /** 控制台静态托管根目录；缺省取 dist/main.js 旁的 dist/public */
  staticRoot?: string;
  /**
   * 关停墙钟预算（毫秒，PC-19 第二片），覆盖末批刷盘与 store 关闭在内的整条
   * 逐层关停链；缺省 5000。预算耗尽即如实拒绝（非零结果，报告未确认累计），
   * 绝不假称成功——生产信号入口把它映射为非零退出码。
   */
  closeBudgetMs?: number;
  /**
   * 关停阶段末批遥测刷盘的独立上限（毫秒，可选）；缺省为 Math.floor(closeBudgetMs * 0.5)。
   * 传入有限数值时会被钳制在 [0, Math.floor(closeBudgetMs * 0.5)] 区间内，
   * 避免突破尾段保护的同时允许在总预算充裕时单独收紧遥测截止时间。
   */
  telemetryCloseBudgetMs?: number;
  /**
   * 失败兜底路径上每一步资源停止的独立短预算（毫秒，默认 1000）。
   */
  abortStepBudgetMs?: number;
  /** 覆盖 UpdateManager 构造参数（测试注入 releasesApiUrl / fetchImpl / selfCheckRunner 等） */
  updateManagerOptions?: Partial<UpdateManagerOptions>;
  /** 覆盖是否处于 bootstrap.ts 守护态（缺省读 ZR_GATEWAY_SUPERVISED === '1'） */
  supervisorManaged?: boolean;
  /** 覆盖激活来源（缺省读 ZR_GATEWAY_ACTIVE_SOURCE === 'hot-update' ? 'hot-update' : 'base'） */
  activeSource?: 'hot-update' | 'base';
  /** 触发更新重启回调 */
  onUpdateRestart?: () => void;
  verifyJoinPermit?: VerifyJoinPermit;
  /** Enable the built-in self-hosted wildcard PWA tunnel (default true). */
  builtInPwaTunnel?: boolean;
  /** Let the OS assign an auxiliary UDP port. By default a configured zero disables it. */
  ephemeralUdpAltPort?: boolean;
}

/** 关停墙钟预算缺省值：末批一小批 + 逐层关闭的正常量级，余量给慢盘 */
const DEFAULT_CLOSE_BUDGET_MS = 5_000;
/**
 * 失败兜底路径上每一步资源停止的独立短预算（PC-19 shutdown fix1）：兜底绝不
 * 包含无期限 await——任何一步（含原卡点重入）超预算即放弃。清理总宽限上界 =
 * ABORT_STEP_BUDGET_MS × 关停层数（4），随失败错误一并报告。
 */
const ABORT_STEP_BUDGET_MS = 1_000;

function listen(server: net.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

async function openStore(config: GatewayConfig): Promise<GatewayStore> {
  // 部署配置作为播种初始值进两种存储：空库按本轮配置播种、已有键不被覆盖、
  // 缺键逐键补齐（两种 store 同一语义），重启绝不推翻控制台改过的持久化设置。
  const seed: Partial<ExtendedSystemSettings> = {
    allowSignup: config.allowSignup,
    maxNetworksPerUser: config.maxNetworksPerUser,
    defaultMaxPeers: config.defaultMaxPeers,
    relayRateKbps: config.relayRateKbps,
    ...(config.autoUpdateEnabled !== undefined ? { autoUpdateEnabled: config.autoUpdateEnabled } : {}),
    ...(config.pwaBaseDomain !== undefined ? { pwaBaseDomain: config.pwaBaseDomain, pwaTunnelEnabled: true } : {}),
  };
  if (config.databaseUrl !== undefined) {
    return PgStore.connect(config.databaseUrl, seed);
  }
  return new SqliteStore({ path: path.join(config.dataDir, 'gateway.sqlite'), seed });
}

/**
 * 组装并启动完整网关。不安装信号处理器、不退出进程——那是 main() 的职责；
 * 测试可以开多个实例、逐个 close()。
 */
export async function startGateway(config: GatewayConfig, options: StartGatewayOptions = {}): Promise<GatewayInstance> {
  const instanceTrustedProxies = parseTrustedProxyCidrs(config.trustedProxies);
  const masterKey = loadOrCreateMasterKey(config.dataDir);
  const store = await openStore(config);
  const certDir = config.certDir ?? path.join(config.dataDir, 'certs');
  const tlsManager = new TlsManager({ certDir });
  let closedStore = false;
  let relayMeter: RelayUsageMeter | undefined;
  try {
    const admin = await store.ensureBootstrapAdmin({ email: config.adminUser, password: config.adminPassword });
    // Fail-Closed：TLS 初始化早于绑定 UDP/TCP 监听口，若已开 TLS 但证书缺失/损坏直接拒起，且 catch 负责关 store
    await tlsManager.bootstrap(store);

    // hub 先于 UDP 构造（PC-01a fix1）：udp-stun 先绑主口并装好 message 回调、
    // 再 await 辅助口绑定，主口绑成后即可投递 UDP 事件——若把 hub 放到
    // await udp.bind() 之后，「主口已绑、辅助口未完成」的启动窗口里回调会
    // 访问未初始化的 hub。先建 hub 让全部 UDP 回调自安装起就转发已初始化对象：
    // 窗口内无连接，admitStunProbe 明确返回 null（不退回无准入 standalone 模式）、
    // 查询为空、通知无业务状态；真实绑定端口在 bind 完成后经供给器供给
    // welcome（PC-01a），不把配置值或 HTTP 端口当 UDP 端口。
    let udpPorts: { primaryPort: number; altPort: number | null } | null = null;
    const supervisorManaged =
      options.supervisorManaged ?? process.env['ZR_GATEWAY_SUPERVISED'] === '1';
    const activeSource: 'hot-update' | 'base' =
      options.activeSource ??
      (process.env['ZR_GATEWAY_ACTIVE_SOURCE'] === 'hot-update' ? 'hot-update' : 'base');
    const updateManager = new UpdateManager({
      dataDir: config.dataDir,
      ...options.updateManagerOptions,
    });
    let onUpdateRestart: (() => void) | null = options.onUpdateRestart ?? null;

    const ownerPermits = new OwnerPermits();
    const relayAuthority = config.relayAuthorityFile !== undefined
      ? loadRelayAuthority(config.relayAuthorityFile, (residence, admission) => hub.announceRelayResidence(residence, admission))
      : undefined;
    relayMeter = new RelayUsageMeter(path.join(config.dataDir, 'primary-relay-usage.sqlite3'), 'primary', {
      reserve: (input) => store.reserveRelayLease(input),
      settle: (input) => store.settleRelayBatch(input),
    }, { onError: (message) => console.warn(`[gateway] ${message}`) });
    const tlsBridge: GatewayTlsBridge = {
      getRuntimeFlags: () => tlsManager.getRuntimeFlags(),
      getStatus: () => tlsManager.getStatus(),
      putCertificate: (input) => tlsManager.applyCertificateUpload(store, input),
      updateSettings: (input) => tlsManager.applySettings(store, input),
      reload: () => tlsManager.reloadFromDisk(),
      getActiveCertSan: () => tlsManager.getActiveCertSan(),
    };
    const enableBuiltInPwaTunnel = options.builtInPwaTunnel !== false;
    const probeRegistry = enableBuiltInPwaTunnel ? new WildcardProbeRegistry() : undefined;
    const grantStore = enableBuiltInPwaTunnel ? new PwaGrantStore() : undefined;
    const pwaTunnel: SelfHostedPwaTunnel | undefined = enableBuiltInPwaTunnel
      ? new SelfHostedPwaTunnel({
          isPeerOnline: (networkId, nodeId) => hub.isPeerOnline(networkId, nodeId),
          sendHostedFrame: (networkId, nodeId, buf) => hub.sendHostedFrame(networkId, nodeId, buf),
          consumeTunnelTraffic: (networkId, nodeId, bytes, onLeaseSettled) =>
            hub.consumeTunnelTraffic(networkId, nodeId, bytes, onLeaseSettled),
        })
      : undefined;
    let boundListenPort: number | null = config.port > 0 ? config.port : null;
    const cachedStore = createCachedGatewayStore(
      store,
      config.memberRouteCacheTtlMs !== undefined
        ? { memberPositiveTtlMs: config.memberRouteCacheTtlMs }
        : undefined,
    );
    const loadPwaState = () =>
      computePwaTunnelState({
        store: cachedStore,
        tls: tlsBridge,
        configPublicUrl: config.publicUrl,
        fallbackPublicPort: boundListenPort,
      });
    const hub: PeerWsHub = new PeerWsHub({
      store,
      masterKey,
      verifyJoinPermit: async (value, binding) =>
        ownerPermits.consume(value, binding) ?? await options.verifyJoinPermit?.(value, binding) ?? null,
      relayAuthority,
      relayMeter,
      stunPorts: () => udpPorts,
      getLatestKnownPluginVersion: () => updateManager.getLatestPluginVersion(),
      ...(config.trustedProxies !== undefined ? { trustedProxies: config.trustedProxies } : {}),
      ...(config.maxPreAuthPerIp !== undefined ? { maxPreAuthPerIp: config.maxPreAuthPerIp } : {}),
      ...(config.peerReconnectGraceMs !== undefined ? { reconnectGraceMs: config.peerReconnectGraceMs } : {}),
      ...(enableBuiltInPwaTunnel && pwaTunnel !== undefined ? {
        hostedPwa: {
          getWelcomeSummary: async () => {
            const s = await loadPwaState();
            return {
              mode: s.mode,
              status: s.status,
              reason: s.reason,
              tlsMode: s.tlsMode,
              baseDomain: s.baseDomain,
              tutorialUrl: s.tutorialUrl,
            };
          },
          onHostedFrame: (networkId, nodeId, buf) => {
            pwaTunnel.handlePeerBinaryFrame(networkId, nodeId, buf);
          },
          onPeerDisconnected: (networkId, nodeId) => {
            pwaTunnel.onPeerDisconnected(networkId, nodeId);
          },
          getTopologyExtension: async (_networkId, members) => {
            const s = await loadPwaState();
            return buildTopologyPwaFields(members, s);
          },
        },
        onUnhandledUpgrade: (req, socket, head) => {
          bindRequestTrustedProxies(req, instanceTrustedProxies);
          void resolveIncomingPwaTarget({
            req,
            store: cachedStore,
            tls: tlsBridge,
            configPublicUrl: config.publicUrl,
            fallbackPublicPort: boundListenPort,
          })
            .then((matched) => {
              if (matched === null) {
                socket.destroy();
                return;
              }
              return pwaTunnel.handleUpgradeRequest({
                req,
                socket,
                head,
                target: matched.target,
                routeId: matched.routeId,
                state: matched.state,
                fqdn: matched.fqdn,
                clientIp: requestClientIp(req),
              });
            })
            .catch(() => {
              if (!socket.destroyed) socket.destroy();
            });
        },
      } : {}),
    });
    const udp = new UdpStunService({
      primaryPort: config.port,
      altPort: options.ephemeralUdpAltPort === true
        ? 0
        : (config.udpAltPort === 0 ? null : config.udpAltPort),
      admitProbe: (networkId, nodeId, publicKeyHex) => hub.admitStunProbe(networkId, nodeId, publicKeyHex),
      lanEndpointsLookup: (networkId, nodeId) => hub.getLanEndpoints(networkId, nodeId),
      onNatDetected: (record) => hub.applyNatObservation(record),
    });
    udpPorts = await udp.bind();

    const staticRoot = options.staticRoot ?? fileURLToPath(new URL('./public', import.meta.url));
    const updateBridge = createGatewayUpdateBridge({
      updateManager,
      supervisorManaged,
      activeSource,
      getOfflinePeerRecommendedVersion: () => hub.getObservedRecommendedGatewayVersion(),
      getHighestObservedPluginVersion: () => hub.getRecommendedPluginVersion(),
      onScheduleRestart: () => {
        onUpdateRestart?.();
      },
    });
    const requestHandler = createApiRequestHandler({
      store: cachedStore,
      masterKey,
      ownerPermits,
      relayAuthority,
      onRelayNat: (record) => hub.applyNatObservation(record),
      publicUrl: config.publicUrl,
      ...(config.publicStunHost !== undefined ? { publicStunHost: config.publicStunHost } : {}),
      ...(config.iceServers !== undefined ? { iceServers: config.iceServers } : {}),
      // GC-6a：只读运行态元信息（/admin/runtime 展示与安全告警）。UDP 两口取实际
      // 绑定值（bind 已完成）；HTTP listenPort 用配置值（port=0 内核分配时实际
      // 端口以 GatewayInstance.port 为准）；主密钥来源与 loadOrCreateMasterKey 的
      // env 优先判定同源——ZR_GATEWAY_SECRET 非空即 env，否则 master.key 文件。
      runtimeMeta: {
        listenPort: config.port,
        udpPort: udpPorts.primaryPort,
        udpAltPort: udpPorts.altPort ?? 0,
        storageDriver: config.databaseUrl !== undefined ? 'postgres' : 'sqlite',
        secretSource:
          typeof process.env['ZR_GATEWAY_SECRET'] === 'string' && process.env['ZR_GATEWAY_SECRET'].length > 0
            ? 'env'
            : 'file',
        publicUrlFromEnv: config.publicUrl,
        getUdpStunStats: () => udp.getStats(),
      },
      trustedProxies: config.trustedProxies,
      runtime: hub,
      hooks: {
        ...hub.hooks,
        ...(grantStore !== undefined ? {
          onMemberChanged: async (event) => {
            if (event.status !== 'authorized') {
              grantStore.revokeMember(event.networkId, event.nodeId);
            }
            await hub.hooks.onMemberChanged?.(event);
          },
          onNetworkDeleted: async (networkId) => {
            grantStore.revokeNetwork(networkId);
            await hub.hooks.onNetworkDeleted?.(networkId);
          },
        } : {}),
        onQuotaChanged: (userId?: string) => hub.refreshQuota(userId),
        onUserDeleted: (userId: string) => hub.evictUser(userId),
      },
      topology: hub,
      staticRoot,
      tls: tlsBridge,
      update: updateBridge,
      ...(enableBuiltInPwaTunnel && probeRegistry !== undefined && grantStore !== undefined && pwaTunnel !== undefined ? {
        pwaTunnel: {
          tunnel: pwaTunnel,
          probeRegistry,
          grants: grantStore,
          isPeerOnline: (networkId: string, nodeId: string) => hub.isPeerOnline(networkId, nodeId),
          getFallbackPublicPort: () => boundListenPort,
        },
      } : {}),
    });
    const dualServer = createDualProtocolServer({
      requestHandler,
      initialMode: {
        enabled: tlsManager.isEnabled(),
        secureContext: tlsManager.getSecureContext(),
      },
    });
    tlsManager.setHooks({
      onContextChange: (next) => {
        dualServer.setMode(next);
        if (enableBuiltInPwaTunnel) {
          hub.notifyHostedPwaUpdated();
        }
      },
    });
    const server = dualServer.httpServer;
    hub.attach(server);
    await listen(dualServer.netServer, config.port);
    tlsManager.startWatching();

    const address = server.address();
    const port = address !== null && typeof address === 'object' ? address.port : config.port;
    boundListenPort = port;
    if (enableBuiltInPwaTunnel && config.port === 0) {
      hub.notifyHostedPwaUpdated();
    }
    const base = `${tlsManager.isEnabled() ? 'https' : 'http'}://127.0.0.1:${port}`;
    const closeBudgetMs = options.closeBudgetMs ?? DEFAULT_CLOSE_BUDGET_MS;
    const abortStepBudgetMs = options.abortStepBudgetMs ?? ABORT_STEP_BUDGET_MS;
    let closePromise: Promise<void> | null = null;

    // PC-19 第二片：逐层关停（PC-19 第二片顺序）——先停 UDP 摄入与证书 watch，
    // 再停 WS 并由 hub.close 经第一片的同一串行入口补末批（末批确认后 hub.close 才 resolve），
    // 随后双协议 HTTP/TLS server 与 store；末批开跑前全部摄入源已关，关 store 前无待确认批次。
    // 每层共享同一墙钟预算；重复/并发 close 共享同一真实结果（共享 closePromise）。
    const closeGateway = async (): Promise<void> => {
      tlsManager.close();
      const deadline = performance.now() + closeBudgetMs;
      const bounded = async (label: string, op: () => Promise<void>): Promise<void> => {
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          throw new Error(`gateway close budget (${closeBudgetMs}ms) exhausted before ${label}`);
        }
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            op(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`${label} did not complete within gateway close budget (${closeBudgetMs}ms)`)),
                Math.ceil(remaining),
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      };
      // PC-19 shutdown fix1：关停开始（t0）即停止新连接接收——netServer.close()
      // 的「拒新」效果立即生效，存量连接的收尾等待放在后面的有界 HTTP 层；
      // 不等末批完成才停接收。
      let serverClosed: Promise<void> | null = null;
      const stopAcceptingHttp = (): Promise<void> => {
        if (serverClosed === null) {
          serverClosed = new Promise<void>((resolve) => {
            server.closeIdleConnections?.();
            server.close(() => resolve());
          });
        }
        return serverClosed;
      };
      const closeServer = async (): Promise<void> => {
        await dualServer.close();
        await stopAcceptingHttp();
      };
      stopAcceptingHttp(); // t0 即拒新连接（拒绝效果立即生效，不等任何阶段）
      // 失败兜底：每一步独立短预算，任何一步（含原卡点重入）超预算即放弃，
      // 绝不覆盖原始错误；库函数失败不称资源已全部释放（错误里如实注明
      // best-effort 与清理宽限总上界）。
      const abortStep = async (label: string, op: () => Promise<void>): Promise<void> => {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            op(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`${label} exceeded ${abortStepBudgetMs}ms cleanup cap`)), abortStepBudgetMs);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      };
      try {
        await bounded('udp shutdown', () => udp.close());
        await bounded('ws hub shutdown', () => {
          const tailReserveMs = Math.min(200, Math.floor(closeBudgetMs * 0.45));
          const defaultMaxTelemetryBudgetMs = Math.floor(closeBudgetMs * 0.5);
          const maxTelemetryBudgetMs =
            options.telemetryCloseBudgetMs !== undefined && Number.isFinite(options.telemetryCloseBudgetMs)
              ? Math.min(defaultMaxTelemetryBudgetMs, Math.max(0, options.telemetryCloseBudgetMs))
              : defaultMaxTelemetryBudgetMs;
          const telemetryDeadlineMs = Math.min(deadline - tailReserveMs, performance.now() + maxTelemetryBudgetMs);
          return hub.close({ telemetryDeadlineMs });
        });
        await bounded('http server close', closeServer);
        if (relayMeter !== undefined) await bounded('relay usage close', () => relayMeter!.close());
        await bounded('store close', () => store.close());
        closedStore = true;
      } catch (error) {
        const cleanupGraceMs = abortStepBudgetMs * 4;
        await abortStep('abort: udp shutdown', () => udp.close()).catch(() => {});
        // hub.close 的拆除（闸门/定时器/socket terminate）在调用时同步完成，
        // 即使末批刷盘超预算被放弃，WS 也已全部摘除
        await abortStep('abort: ws hub shutdown', () => hub.close()).catch(() => {});
        await abortStep('abort: http server close', closeServer).catch(() => {});
        if (relayMeter !== undefined) await abortStep('abort: relay usage close', () => relayMeter!.close()).catch(() => {});
        // store 可能不可取消（写挂死）——短预算内尝试后如实放弃，挂起查询随
        // 进程退出消亡，未完成状态由抛出的错误如实报告
        await abortStep('abort: store close', () => store.close()).catch(() => {});
        const summary = hub.pendingTelemetrySummary();
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `gateway close failed (budget ${closeBudgetMs}ms, cleanup grace ≤ ${cleanupGraceMs}ms): ${message}; unconfirmed telemetry: ${summary.bytes} bytes across ${summary.members} members, ${summary.natObservations} NAT observations; resources stopped best-effort within cleanup grace`,
          { cause: error },
        );
      }
    };

    return {
      config,
      store,
      tls: tlsManager,
      hub,
      udp,
      server,
      updateManager,
      admin,
      port,
      udpPorts,
      base,
      setOnUpdateRestart: (fn: (() => void) | null): void => {
        onUpdateRestart = fn;
      },
      close: (): Promise<void> => {
        if (closePromise === null) closePromise = closeGateway();
        return closePromise;
      },
    };
  } catch (err) {
    // 半组装状态退出前把手头的资源关掉，不留悬挂句柄
    tlsManager.close();
    await relayMeter?.close().catch(() => {});
    if (!closedStore) await store.close().catch(() => {});
    throw err;
  }
}

/** CLI 入口：读 env、启动、打印入口地址与一次性初始密码，SIGINT/SIGTERM 优雅停机 */
export async function main(env: NodeJS.ProcessEnv = process.env, argv: readonly string[] = process.argv): Promise<void> {
  if (argv.includes('--relay-edge')) {
    const relayId = env['ZR_EDGE_ID'];
    const authority = env['ZR_EDGE_AUTHORITY'];
    const credentialFile = env['ZR_EDGE_CREDENTIAL_FILE'];
    const journalPath = env['ZR_EDGE_JOURNAL'];
    const host = env['ZR_EDGE_HOST'] ?? '127.0.0.1';
    const port = Number(env['ZR_EDGE_PORT'] ?? 19401);
    const stunAltPort = Number(env['ZR_EDGE_STUN_ALT_PORT'] ?? 0);
    const cert = env['ZR_EDGE_CERT'];
    const key = env['ZR_EDGE_KEY'];
    const loopback = ['127.0.0.1', '::1', 'localhost'].includes(host);
    if (!relayId || !authority || !credentialFile || !journalPath || !Number.isSafeInteger(port) ||
        port <= 0 || port > 65535 || !Number.isSafeInteger(stunAltPort) || stunAltPort < 0 || stunAltPort > 65535 ||
        ((cert === undefined || key === undefined) && (!loopback || cert !== key))) {
      throw new Error('invalid relay edge environment');
    }
    const edge = await startRelayEdge({
      relayId, authority, credential: fs.readFileSync(credentialFile, 'utf8').trim(), journalPath, host, port,
      stun: { primaryPort: port, altPort: stunAltPort === 0 ? null : stunAltPort },
      ...(cert !== undefined && key !== undefined ? { tls: { cert: fs.readFileSync(cert), key: fs.readFileSync(key) } } : {}),
      onError: (message) => console.warn(`[relay edge] ${message}`),
    });
    const rawDrainWait = Number(env['ZR_EDGE_DRAIN_WAIT_MS'] ?? 2000);
    const drainWaitMs = Number.isFinite(rawDrainWait) ? Math.max(0, Math.min(5000, Math.trunc(rawDrainWait))) : 2000;
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      let exitCode = 0;
      try {
        await edge.drain();
        if (drainWaitMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, drainWaitMs));
        }
        await edge.close();
      } catch {
        console.error('[relay edge] failed to close cleanly');
        exitCode = 1;
      } finally {
        process.exit(exitCode);
      }
    };
    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
    process.on('message', (msg: unknown) => {
      if (typeof msg === 'object' && msg !== null && (msg as { type?: unknown }).type === 'zr-shutdown') {
        void shutdown();
      }
    });
    console.log(`[relay edge] listening on ${host}:${port}`);
    return;
  }
  if (argv.includes('--self-check')) {
    const publicIndex = fileURLToPath(new URL('./public/index.html', import.meta.url));
    if (!fs.existsSync(publicIndex) || !fs.statSync(publicIndex).isFile()) {
      console.error(`[gateway] self-check failed: missing ${publicIndex}`);
      process.exit(1);
    }
    if (
      typeof startGateway !== 'function' ||
      typeof createApiRequestHandler !== 'function' ||
      typeof PeerWsHub !== 'function'
    ) {
      console.error('[gateway] self-check failed: core exports missing');
      process.exit(1);
    }
    process.exit(0);
  }

  const config = resolveGatewayConfig(env);
  const supervisorManaged = env['ZR_GATEWAY_SUPERVISED'] === '1';
  const activeSource: 'hot-update' | 'base' =
    env['ZR_GATEWAY_ACTIVE_SOURCE'] === 'hot-update' ? 'hot-update' : 'base';
  const gw = await startGateway(config, { supervisorManaged, activeSource });

  let shuttingDown = false;
  let scheduler: IdleAutoUpdateScheduler | null = null;
  const shutdown = (signal: string, exitCode = 0): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    scheduler?.stop();
    console.log(`[gateway] received ${signal}, shutting down`);
    void gw
      .close()
      .then(() => process.exit(exitCode))
      .catch((err: unknown) => {
        console.error('[gateway] shutdown failed:', err);
        process.exit(1);
      });
  };
  gw.setOnUpdateRestart(() => shutdown('update-apply', UPDATE_RESTART_EXIT_CODE));
  scheduler = new IdleAutoUpdateScheduler({
    updateManager: gw.updateManager,
    supervisorManaged,
    isAutoUpdateEnabled: async () => (await gw.store.getExtendedSettings()).autoUpdateEnabled,
    getTotalLiveRelayKbps: () => gw.hub.getTotalLiveRelayKbps(),
    onRestart: () => shutdown('auto-update', UPDATE_RESTART_EXIT_CODE),
  });
  scheduler.start();
  process.on('SIGINT', () => shutdown('SIGINT', 0));
  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('message', (msg: unknown) => {
    if (typeof msg === 'object' && msg !== null && (msg as { type?: unknown }).type === 'zr-shutdown') {
      shutdown('IPC:zr-shutdown', 0);
    }
  });

  const currentVersion = readPackageVersion(resolveAppRootPackagePath(import.meta.url));
  if (typeof process.send === 'function') {
    process.send({ type: 'zr-gateway-ready', version: currentVersion });
  }

  console.log('Zen Remote gateway ready');
  console.log(`  console  ${gw.base}/`);
  console.log(`  tls      ${gw.tls.isEnabled() ? 'enabled (single-port https/wss)' : 'disabled (http/ws)'}`);
  console.log(`  udp      ${gw.udpPorts.primaryPort}/udp${gw.udpPorts.altPort !== null ? ` + ${gw.udpPorts.altPort}/udp` : ' (alt disabled)'}`);
  console.log(`  data     ${config.dataDir}`);
  console.log(`  certs    ${gw.config.certDir ?? path.join(config.dataDir, 'certs')}`);
  if (gw.admin.created) {
    console.log(`  admin    ${gw.admin.email}`);
    if (gw.admin.generatedPassword !== undefined) {
      console.log(`  initial password (shown once, change it after login): ${gw.admin.generatedPassword}`);
    }
  }
}

// 直接执行 dist/main.js 时启动；被测试/其他模块 import 时不做任何事
const entry = process.argv[1] !== undefined ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (entry === import.meta.url) {
  const logFatal = (event: string, err: unknown): void => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'fatal', event, message }));
  };
  process.on('uncaughtException', (err) => {
    logFatal('uncaught_exception', err);
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    logFatal('unhandled_rejection', reason);
    process.exit(1);
  });
  main().catch((err: unknown) => {
    logFatal('main_failed', err);
    process.exit(1);
  });
}
