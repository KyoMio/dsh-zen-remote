# 规则与机器门禁索引（dsh-zen-remote）

本页集中登记已编码为脚本与架构护栏单测的规则，供排查或新增门禁时查阅。新增机器门禁请直接写入测试与本页，不要回写根 `AGENTS.md`（受 `AGENTS.md` 体积门禁约束）。

## 机器门禁对照

| 规则 | 机器执行位置（触发方式） |
| --- | --- |
| 根 `AGENTS.md` 索引预算（≤ 80 行且 ≤ 6000 字节）与活跃文档断链 | `test/architecture-guardrails.test.cjs` ⑲（`pnpm test`） |
| `lib/` 与源码严格一一对应，无残留过期产物 | `scripts/check-orphan-lib.mjs`（`pnpm verify`） |
| 未引用导出与孤儿源文件（只拦新增，历史基线白名单） | `scripts/check-dead-code.mjs` + `scripts/dead-code-gate.config.json`（`pnpm verify`） |
| 禁止借口类注释、死 `eslint-disable`、`@ts-ignore`/`@ts-nocheck`/无理由 `@ts-expect-error` 与生产站点词汇（扫描覆盖 `.css`） | `scripts/check-excuse-comments.mjs`（`pnpm verify`）+ `test/architecture-guardrails.test.cjs` ⑥（`pnpm test`） |
| 生产代码评审过程噪音零容忍，存量工单/轮次标注只降不升 | `scripts/check-excuse-comments.mjs` + `scripts/comment-noise-baseline.json`（`pnpm verify`） |
| 非测试 `src/` 文件进入 `tsconfig` 编译闭包 | `test/architecture-guardrails.test.cjs` ①（`pnpm test`） |
| 网关保持子进程边界，仅 `lan-gate.mjs` 引用 | `test/architecture-guardrails.test.cjs` ②（`pnpm test`） |
| 禁止无豁免深层直系链与嵌套 `:has()` 猜层；固定定位浮层容器（`wrap`/`overlay`/`toast`/`stack`/`dock`，非模态/遮罩）须声明 `pointer-events: none` 且禁 `pointer-events: auto` | `test/architecture-guardrails.test.cjs` ③ + `test/css-depth-allowlist.json`（`pnpm test`） |
| `via` 网关拒止墙与共享路由/工作区代理双开关例外完整性 | `test/architecture-guardrails.test.cjs` ④、`test/client-workspace-routes.test.cjs`（`pnpm test`） |
| `apply()` 禁止解构 volatile `Config` | `test/architecture-guardrails.test.cjs` ⑤（`pnpm test`） |
| iOS 独立 PWA 禁用 `black-translucent` 与 `viewport-fit=cover` | `test/architecture-guardrails.test.cjs` ⑦ + `test/gateway.test.cjs`（`pnpm test`） |
| 输入框统一经 `src/client/compat/composer-input.ts` 识别（禁止裸 `textarea`） | `test/architecture-guardrails.test.cjs` ⑧（`pnpm test`） |
| WebRTC DataChannel 单点入队发包、无 `sendMessage` 返回值重发、128 KiB 线长硬上限、`lastPongAt` 先刷新与 `DirectAwareWebSocket` 常量 | `test/architecture-guardrails.test.cjs` ⑨ + `test/hosted-pwa-direct.test.cjs`（`pnpm test`） |
| SWR 会话目录权威 `phase === 'ready'` 门控（`isLiveCatalogReady`）与 `dsh-pwa-auth-lost` 全量清理导出的持久缓存键 | `test/architecture-guardrails.test.cjs` ⑩ + `test/dsh-023-alpha3-compat.test.mjs`（`pnpm test`） |
| 全量 `pwa/icons/*` 预缓存、0-RTT `NAV_CACHE` `<base href="/">` / `accept: 'text/html'` 与 `#dsh-zen-boot` 跳过 `[data-dsh-boot]` 及层级顺序 | `test/architecture-guardrails.test.cjs` ⑪ + `test/sw.test.cjs` + `test/gateway.test.cjs`（`pnpm test`） |
| 重启后原图标首开：`NAV_CACHE` 为 `dsh-mobile-pwa-nav-v7`（激活清旧 `v6`），800ms 短竞态优先交付新文档，超时回退完整缓存壳，鉴权恢复中与撤权禁释旧脚本 | `test/sw.test.cjs`、`test/phase2-resilience.test.mjs`（`pnpm test`） |
| 缓存页脚本预加载与脚本同核版本；版本确认即交付，写盘与预热走后台，撤权后旧写入不可恢复启动页或重启预热 | `test/sw.test.cjs`、`test/phase2-resilience.test.mjs`（`pnpm test`） |
| 启动脚本可预取会话，列表展示只归 `MobileHome`，不展示简版列表或灰色骨架 | `test/architecture-guardrails.test.cjs` ⑪（`pnpm test`）+ `test/helpers/pwa-startup.mjs` |
| CLI 官方 OAuth 取消隔离、Web/CLI `/edge/v1/ping` 探测安全齐平、`setup` 参数透传与预检前选语言、命令层零裸 ANSI | `test/architecture-guardrails.test.cjs` ⑫ + `test/cli-peer-commands.test.cjs` + `test/cli-setup.test.cjs`（`pnpm test`） |
| 手机 PWA 界面去术语、Peer/Host 通道 UI 隔离、内置证书泛域只读锁定、`DeviceDetail` 6 栏网格 + 独立 `PwaMobileCard` 与 `builtInPwaTunnel` 可选装配边界 | `test/architecture-guardrails.test.cjs` ⑬ + `gateway-server/test/pwa-tunnel.test.mjs`（`pnpm test`） |
| `isPlainObject` / `isRecord` / `isLoopbackOrPrivateHostname` / `isPwaAuthLost` / `isIosUserAgent` / `isValidWorkspaceRootSyntax`（单一事实源 `src/client-data/remote-path.ts`）共享单源；两处顶栏共用 `src/client/frame-scheduler.ts` | `test/architecture-guardrails.test.cjs` ⑭（`pnpm test`） |
| 网关插件清单解析辅助函数单源：禁止在 `lan-gate-server.cjs` 与除 `lan-gate/plugin-parts.cjs` 之外的 `lan-gate/*.cjs` 中重复定义 `isSafePluginId` / `isSafePluginRev` / `dedupePluginEntries` / `normalizeRouteKey` / `parseBootManifestFromGraph` / `parseBootManifestFromHtml` | `test/architecture-guardrails.test.cjs` ⑭b（`pnpm test`） |
| VAPID 热 IPC 保留本机/via 墙、托管 ICE 不进 `pwaBoot` 只经 `/pwa/direct/ice` 下发、透传线路遥测走公开 API | `test/architecture-guardrails.test.cjs` ⑮（`pnpm test`） |
| 内置默认 VAPID 接线与 PWA 提醒/WebView/iOS 文案不变量 | `test/architecture-guardrails.test.cjs` ⑯（`pnpm test`） |
| CI 测试健壮性：禁真实 `<100ms` 微期限、禁 `closeBudgetMs < 300`（无注入关停延迟基线）且同测试关停钩子注入延迟后净余量须 `>= 500ms`（须用 `telemetryCloseBudgetMs` 解耦遥测上限并放大 `closeBudgetMs`）、POSIX 权限断言守卫 `win32`、禁 `t.after()` 先删临时目录后停资源倒置、禁手工拼接托管证书存储路径（须走 `ensureHostedKeyMaterial(home)`）、禁测试内重复定义 `waitFor`/`waitUntil`（统一走 `test/helpers/wait.cjs` 单调时钟）、`http/https.createServer` 测试须带 keep-alive 收尾（`closeServerGracefully()` / `closeAllConnections` / `keepAliveTimeout = 0`）、突变测试基线前置门控（`assertSingleSeamMutation`）与并发上限 | `test/architecture-guardrails.test.cjs` ⑰ + `test/dsh-host-surface.test.mjs` + `scripts/run-tests.mjs` + `docs/testing.md`（`pnpm test`） |
| 跨平台原子写盘统一走 `lan-gate/fs-atomic-core.cjs`（`src/fs-atomic.ts` 委托复用）与 `gateway-server/src/shared/fs-atomic.ts`，禁在 `src/`、`gateway-server/src/`、`lan-gate/`、`bin/` 与根入口脚本裸调 `renameSync` | `test/architecture-guardrails.test.cjs` ⑱ + `test/shared-core-parity.test.mjs`（`pnpm test`） |
| 活跃文档本地引用存在且未被 `.gitignore` 忽略，`docs/codebase-map.md` 覆盖全部非测试 `src/` 源码 | `test/architecture-guardrails.test.cjs` ⑲（`pnpm test`） |
| 网卡枚举统一走 `src/network-interfaces.ts` 的 `safeNetworkInterfaces()`，禁在 `src/`、`gateway-server/src/`、`lan-gate/`、`bin/` 与根入口脚本直调 `node:os` `networkInterfaces()` | `test/architecture-guardrails.test.cjs` ⑳（`pnpm test`） |
| PWA 192px `any` 与 `maskable` 图标分离、PNG 快捷方式图标、不透明 `maskable` 资产与 `lan-gate-server.cjs` `APPLE_TOUCH` 不变量 | `test/architecture-guardrails.test.cjs` ㉑（`pnpm test`） |
| `compat-window.json`、`package.json#files`、`src/compat-window-defaults.ts`、`DEFAULT_COMPAT_POLICY` 与 DSH `engines.dsh` / `peerDependencies` 兼容下限同步，以及 `test/compat-sunset-registry.cjs` 兼容垫片退场期限与源码锚点保鲜校验 | `scripts/sync-doc-version.mjs --check` + `test/architecture-guardrails.test.cjs` ㉒（`pnpm test`） |
| 剪贴板访问收口于 `src/client/clipboard.ts` / `gateway-server/src/web/clipboard.ts` 与 `useCopyFeedback`（禁裸调 `navigator.clipboard` / `document.execCommand('copy')`），且 `.tsx` 禁丢弃 `setTimeout` 返回句柄 | `test/architecture-guardrails.test.cjs` ㉓ + `test/shared-core-parity.test.mjs`（`pnpm test`） |
| DSH 0.4 Cordis 服务键兼容：非 slot 的 `ctx.get` / `ctx.reflect.get` / `ctx.inject` 使用 `'timer'` 或点号键 `'a.b'` 时须与冒号键 `'std:timer'` / `'a:b'` 配对（优先冒号键回退旧键，或走 `src/cordis-service.ts`） | `test/architecture-guardrails.test.cjs` ㉔ + `test/header-status.test.mjs`（`pnpm test`） |
| `GatewayStore` 双后端契约覆盖：`gateway-server/src/store/types.ts` 中 `export interface GatewayStore` 除 `close()` 外的全部方法必须在 `gateway-server/test/helpers/store-contract.mjs` 中覆盖（防 SQLite/PG 漂移） | `test/architecture-guardrails.test.cjs` ㉕ + `gateway-server/test/store.test.mjs`（`pnpm test`、`pnpm --dir gateway-server test`） |
| `HostedPwaManager` 区分错误契约与磁盘证书 FQDN / 作用域边界：禁留 `T \| null` 的 `#peerRequest`（全部调用方须显式消费 `#peerRequestResult<T>()` 判别联合），磁盘证书读取须经 `loadCertMatchingFqdn(material, expectedFqdn, expectedScope?)` 校验 FQDN 与指定作用域，新证书签发成功后由 `HostedPwaManager` 持久化 `networkId`/`routeId` 作用域元数据并覆盖全量故障矩阵 | `test/hosted-pwa-manager.test.cjs`（`pnpm test`） |
| 远程投影统一故障闭合重写：所有远程投影出口（`session/follow` 实时/缓存、`session/list`、`session/control` 基线/增量、`session/projections`）统一经 `src/merge-streams.ts` 的 `rewriteRemoteProjectionValue`（`{ kind: 'value' \| 'omit' }`）重写，无论 `asOfSeq` 取值均禁止将未选中的 `{ lastUsed: null, next: null }` 透传到客户端（冷启动等待目录有界解析、缺省未就绪时省略） | `test/remote-projection-matrix.test.cjs`、`test/merge-streams.test.cjs`（`pnpm test`） |
| 类 `*Timer` 槽位禁多方法复用与共享定时器/向上退避/单次结算原语：扫描 `src/` 与 `gateway-server/src/`，禁止任何类 `/Timer$/` 字段在 `>= 2` 个不同方法体中直接写入 `setTimeout(...)`，须拆分独立字段或改用 `src/timer-primitives.ts`（`createTimerSlot` / `computeBackoffDelay` / `createAttemptMetricGuard`） | `test/architecture-guardrails.test.cjs` ㉖ + `test/timer-primitives.test.cjs`（`pnpm test`） |
| 异步代次门控与最新操作 Hook：`src/async-gate.ts` 的 `createAsyncGenerationGate()` 与 `src/client/use-latest-async-action.ts` 的 `useLatestAsyncAction(resetDeps?)` 统一保障重入中止、依赖切换/卸载自动失效及乱序响应丢弃（覆盖 `src/client/client-config.ts`、`src/client-data/remote-status.ts` 与 `src/client/wizard/GatewayWizard.tsx`） | `test/async-gate.test.cjs`、`test/compat-warnings.test.mjs`、`test/remote-status-store.test.cjs`、`test/wizard-ui.test.mjs`（`pnpm test`） |
| 远程访问方法双表同步、插件适配器可插拔 | `test/intercept-core.test.cjs`、`test/adapters-pluggable.test.cjs`（`pnpm test`） |
| 会话顶栏共用 `src/client/compat/conversation-header.ts` 的 `CONVERSATION_HEADER`；消息顶部渐隐只由手机前台非空会话顶栏 `::after` 绘制 | `test/architecture-guardrails.test.cjs` ③、`test/native-trigger-overlay.test.cjs`、`test/mobile-css-contracts.test.mjs`（`pnpm test`） |
| 状态栏背衬手机端挂载与独立模式实色、安全区、实色 `sticky` 顶栏与隐藏浮动底部面板开关 | `test/mobile-viewport-compat.test.mjs`、`test/mobile-css-contracts.test.mjs`（`pnpm test`） |

## PWA 冷启动手工验收清单

- 保留配对，分别记录桌面图标首开、再次打开与 DSH 重启后首次连接，注明入口、浏览器与样本数，局域网与托管域名分开统计。
- 用已有长列表的隔离 Playwright 页面调用 `test/helpers/pwa-startup.mjs` 的 `measurePwaStartup(page, startUrl)`，计入重定向与自动重试，仅报正式列表可命中且可滚动的耗时，出现后继续观察 20 秒并复测滚动。
- 空目录另验正常空态；真机须用原主屏图标核对，第二次打开成功不能替代第一次。
