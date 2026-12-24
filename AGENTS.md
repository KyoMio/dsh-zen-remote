# AGENTS.md — dsh-zen-remote

单一 npm 包 `dsh-zen-remote`，DSH（DeepSeek Harness）的 bundle 插件：host 半边（网关 / 中继 / 推送 / CLI）与 client 半边（浏览器 UI）同包分发，**对用户是一个插件**——文档、安装说明、README 一律不按「两个包」叙述（2026-08-17 合仓；旧包名 `dsh-mobile-pwa`、`@dsh-external/dsh-mobile-nav` 作废）。

## 命令

```sh
pnpm install
pnpm build     # 清理并编译 lib/（scripts/clean-build.mjs + scripts/sync-doc-version.mjs + tsc host + tsc client + scripts/build-client.mjs → lib/；产物不入 Git，仅随 npm 发包构建）
pnpm verify    # 两个 tsconfig 的 --noEmit + scripts/check-orphan-lib.mjs 死产物门禁 + scripts/check-excuse-comments.mjs 注释门禁
pnpm test      # scripts/run-tests.mjs 全量 test/*.test.{cjs,mjs} + 文档版本一致性检查；ZR_TEST_CONCURRENCY=2 可低并发压测
node --test test/<file>                                         # 主仓单文件
pnpm --dir gateway-server verify && pnpm --dir gateway-server build && pnpm --dir gateway-server test   # 网关三件套（pretest 自动 build）
node --experimental-sqlite --test gateway-server/test/<file>    # 网关单文件
```

完成判据：改动 src 后重跑 build、verify 与 test 全绿；动了 `gateway-server/` 就单独跑完它的三件套。

## 按任务找入口

| 做什么 | 先读 |
| --- | --- |
| 改通道半边（反代 / 配对 / 中继协议 / 推送 / 安全边界） | `docs/remote-access.md` |
| 改界面半边（断点 / 设置区块 / 远程部件 / 调试徽章 / 安全区） | `docs/interface.md` |
| 查某个文件的职责与非显然注记 | `docs/codebase-map.md` |
| 接入或维护插件桥 / 第三方插件适配器 | `docs/plugin-bridge.md` |
| 适配第三方插件 | `docs/interface.md`「兼容插件」清单 + `src/client/styles/compat.css.ts` 现有段落 |
| 写测试或改测试夹具 | `docs/testing.md` |
| 改版本号、热更新纪元或发版 | `docs/release.md` |
| 部署网关子包 | `gateway-server/README.md` |
| 开源贡献流程与 PR 规范 | `CONTRIBUTING.md` |
| 做推广物料 | 项目级 skill `dsh-promo-video`（`.agents/skills/` 与 `.claude/skills/`，本地不入库） |

## 硬约束

真机事故攒出来的，改相关代码前逐条对照。

> 架构与产物边界由 `test/architecture-guardrails.test.cjs` 与 `scripts/check-orphan-lib.mjs` 机器强制（挂入 `pnpm verify`/`pnpm test`）：lib 死产物、tsconfig 漏网、lan-gate-server 进程边界、宿主层数猜想选择器、via 拒止墙完整性、volatile config 快照、生产站点脱敏、测试健壮性、跨平台原子写盘、活跃文档断链与源码地图覆盖、安全网卡枚举、PWA 图标与 manifest 不变量——报错即含修复方案，下列散文只留机器判不了的取舍与经验。

### 产物与构建

- **`lib/` 是构建产物，不入 Git、不手改**：改 `src/` → 跑 `pnpm build`（先经 `scripts/clean-build.mjs` 清旧产物再重建 `lib/`，供本地 `pnpm test`、`link:` 联调与 `prepack` 发包使用，不纳入版本库）；手写维护的网关服务端脚本位于根目录 `lan-gate-server.cjs`。`scripts/check-orphan-lib.mjs` 仍挂在 `pnpm verify` 中拦截本地残留的过期产物。
- **`gateway-server/` 不进发布包**：`package.json` 的 `files` 白名单刻意不含它，主仓 `pnpm build`/`pnpm verify` 不构建网关子包；但 `.github/workflows/gateway-ci.yml` 会先构建主仓 `lib/` 以供 `gateway-server/test/peer-client-e2e.test.mjs` 导入 `../../lib/`，主仓 `test/peer-edge-relay.test.mjs`、`test/shared-core-parity.test.mjs`、`test/live-region-parity.test.mjs` 与 `test/hostname-privacy-parity.test.mjs` 也会读取网关源码做跨包协议与共享逻辑一致性校验。严禁 `git add -f` 被 `.gitignore` 忽略的设计 / 原型 / 过程文档（网关子包下的设计稿、原型目录与产品/设计文档，以及本地规划笔记）。

### 进程与安全边界

- **网关是子进程**：`lan-gate.mjs` 只负责 spawn + 生命周期；进程边界由护栏②机器钉死。
- **中继共享密钥不落地**：主入口每次 apply 现生成 `LAN_GATE_RELAY_SECRET`，只经环境变量交给网关子进程（无条件覆盖、缺失即删除），中继路由逐请求 `timingSafeEqual` 校验；不外部指定、不进日志和状态文件。
- **访问控制按方法登记，两张表同步**：新增远程方法同时登记 `src/relay-access.ts` 的 `RELAY_METHODS`（服务端）与 `src/intercept.ts` 的 `CLIENT_METHOD_FIELDS`（客户端），一致性由 `test/intercept-core.test.cjs` 逐方法钉住；插件桥另走一条（声明注册表 + exact 与 `prefix: true` 路由匹配 + 会话共享；`src/plugin-route-intercept.ts` 为薄门面，核心 HTTP/WS 代理流水线已拆分为 `src/plugin-route-intercept/` 下 8 个子模块）。**禁止「从参数里通用扫描会话 id」**——DSH 会悄悄丢掉不认识的参数名，扫描会被诱饵字段骗过；全局读（`session/list` 等）的安全靠输出过滤，不靠输入判定。
- **适配器必须可插拔**：服务端 `src/adapters/` 整目录删掉后其余功能一字不改——框架只消费 `src/plugin-adapter-core.ts`，接线只有 `src/index.ts` 一处 import，且 `src/adapters/index.ts` 在模块加载期对 `ADAPTERS` 执行 `assertValidAdapters` 冲突与形态校验；客户端声明式适配器注册表 `src/client/adapter-rules/` 遵循对称的单门可插拔边界（仅由 `src/client/index.tsx` 导入，核心客户端文件零硬编码插件字面量），并在加载期执行 `assertValidClientAdapterRules` 槽位与 CSS 变量冲突校验；改框架两半时不得新增对适配器目录的 import（`test/adapters-pluggable.test.cjs` 静态扫描钉住）；插件自己登记的协作声明永远优先于适配器。

### 桌面端与宿主形状

- **桌面端请求没有 `Origin`/`Sec-Fetch-Site`**：DSH 桌面端主进程校验过 `Origin: dsh-app://app` 后删掉 `host`/`origin`/`cookie`/`sec-fetch-site`。所以 `src/http.ts` 的 `sameOriginPost` 对「两个头都缺」**放行**——改成「缺 Origin 即拒」会挡掉桌面窗口的全部变更请求。真正要拒的是可辨认的跨站（`Sec-Fetch-Site: cross-site`、Origin 与 Host 不符）。
- **桌面必须 no-op**：≥1024px 逐像素与未安装时一致。
- **volatile 字段在使用时现场读取**：`Config` 每个字段都是 volatile（loader 交给 `apply()` 的是 `{ get() }` 包装），`RESTART_FIELDS` 之外的字段改了不重载行，不现场读就永久拿到旧值。读行配置走 `unwrapVolatile`（单字段）或 `resolveConfig`（整组）；顶层解构快照由护栏⑤机器拦截。
- **别用 `:has()` 写死宿主 DOM 层数**：深度猜错的选择器**静默失效**（如 `flowItem > seat > AssistantMarkdown root > body > 块` 实测多了一层就失效）——测试全绿、控制台干净，只有真界面能量出来。多层深链与嵌套 `:has()` 由护栏③机器拦截（豁免登记在 `test/css-depth-allowlist.json`）；结构判断用 JS 沿父节点上溯（`foldsWholeRows` 写法），不假设层数。

### 界面时序与缓存

- **要藏宿主刚渲染出来的东西，别用 `requestAnimationFrame`**：React 在该帧 rAF 阶段之后才提交 DOM，mutation 里排的 rAF 落在下一帧，中间帧已上屏（三次事故：2026-08-18 回复晚出、08-22 工具行先显后折、08-25 流式抖动）。选择器能表达的交给样式表（`src/client/styles/turn-fold.css.ts` 的 `BORN_FOLDED`，读宿主自己的 `data-chat-flow-kind`/`data-variant`，第一帧即隐藏）；表达不了的放进 MutationObserver 回调同步做（微任务，先于渲染）；rAF 只留给容忍晚一帧的活（全量重扫、插 chip、改文案）。
- **首帧壳只能内联注入**：网关 `injectBootShell` 将 `#dsh-zen-boot` 写进首帧 HTML，保留“首次加载需耐心等待，后续加载将会更快”。手机首页在真实列表或已确认的空状态可用时同步接管，深链可以直接进入会话。不能以 `#root` 有子节点或网络已连接为准。移除无条件 30 秒 CSS 淡出（避免慢网露出白屏），正常接管与内联兜底统一在 12 秒进入慢加载态并提供可点击重试按钮。显式桌面设备不注入，≥1024px 隐藏。
- **长缓存只给内容寻址 URL**：网关只给 `/assets/` 下**哈希形状**（8+ 位且含数字或大小写混合，排除 `vendor-bootstrap` 这类普通词）且非 HTML 的响应补 `immutable`（上游已有缓存头让上游说话）；service worker 只对同一判定与 `?rev=<hex>` 插件批次缓存优先；响应类型必须与 URL 声明一致，HTML/错误页不进资源缓存。给无哈希 URL 做长缓存就是重演 v2「新 DOM + 旧 CSS」事故。
- **CSS 分工**：排版规则在 `src/client/styles/`；`pwa/app.css` 只留壳级（iOS 防缩放、安全区滚动补偿、代码块横滚）。两边抢同一元素是历史事故根源，加规则前先确认归属。

### 联调与验证

- **同机联调必须用局域网 IP 连网关**：回环地址且无转发头被判定「本机直连」，不校验设备令牌——同机同时跑服务端与子客户端时 `serverUrl` 填局域网 IP。日常两台机器使用不受影响。
- **改了界面就去真界面上量**：合成 DOM 猜不对宿主包裹层，静态自建页面会假阳性；打开 `127.0.0.1:3080` 读现有会话的 `getComputedStyle` 即可。**不要为验证建会话或发消息**（耗真实 token）。后台标签 rAF 不触发、chip 计 0 是观测假象，不是回归。
- **PWA 启动验收**：保留配对，分别记录桌面图标首开、再次打开、DSH 重启后首次连接。记录入口、浏览器和样本数，局域网与托管域名分开。用已有长列表的隔离 Playwright 页面调用 `test/helpers/pwa-startup.mjs` 的 `measurePwaStartup(page, startUrl)`，计入重定向和自动重试，只报正式列表可命中且可滚动的耗时。空目录另验正常空态。真机还要用原图标核对，第二次打开成功不能替代第一次。

### 规则与机器门禁对照

| 规则 | 机器执行位置（触发方式） |
| --- | --- |
| `lib/` 与源码严格一一对应，无残留过期产物 | `scripts/check-orphan-lib.mjs`（`pnpm verify`） |
| 禁止借口类注释、死 `eslint-disable`、`@ts-ignore`/`@ts-nocheck`/无理由 `@ts-expect-error` 与生产站点词汇（扫描覆盖 `.css`） | `scripts/check-excuse-comments.mjs`（`pnpm verify`）+ `test/architecture-guardrails.test.cjs` ⑥（`pnpm test`） |
| 生产代码评审过程噪音零容忍，存量工单/轮次标注只降不升 | `scripts/check-excuse-comments.mjs` + `scripts/comment-noise-baseline.json`（`pnpm verify`） |
| 非测试 `src/` 文件进入 `tsconfig` 编译闭包 | `test/architecture-guardrails.test.cjs` ①（`pnpm test`） |
| 网关保持子进程边界，仅 `lan-gate.mjs` 引用 | `test/architecture-guardrails.test.cjs` ②（`pnpm test`） |
| 禁止无豁免深层直系链与嵌套 `:has()` 猜层 | `test/architecture-guardrails.test.cjs` ③ + `test/css-depth-allowlist.json`（`pnpm test`） |
| `via` 网关拒止墙与共享路由例外完整性 | `test/architecture-guardrails.test.cjs` ④（`pnpm test`） |
| `apply()` 禁止解构 volatile `Config` | `test/architecture-guardrails.test.cjs` ⑤（`pnpm test`） |
| iOS 独立 PWA 禁用 `black-translucent` 与 `viewport-fit=cover` | `test/architecture-guardrails.test.cjs` ⑦ + `test/gateway.test.cjs`（`pnpm test`） |
| 输入框统一经 `src/client/compat/composer-input.ts` 识别（禁止裸 `textarea`） | `test/architecture-guardrails.test.cjs` ⑧（`pnpm test`） |
| WebRTC DataChannel 单点入队发包、无 `sendMessage` 返回值重发、128 KiB 线长硬上限、`lastPongAt` 先刷新与 `DirectAwareWebSocket` 常量 | `test/architecture-guardrails.test.cjs` ⑨ + `test/hosted-pwa-direct.test.cjs`（`pnpm test`） |
| SWR 会话目录权威 `phase === 'ready'` 门控（`isLiveCatalogReady`）与 `dsh-pwa-auth-lost` 全量清理导出的持久缓存键 | `test/architecture-guardrails.test.cjs` ⑩ + `test/dsh-023-alpha3-compat.test.mjs`（`pnpm test`） |
| 全量 `pwa/icons/*` 预缓存、0-RTT `NAV_CACHE` `<base href="/">` / `accept: 'text/html'` 与 `#dsh-zen-boot` 跳过 `[data-dsh-boot]` 及层级顺序 | `test/architecture-guardrails.test.cjs` ⑪ + `test/sw.test.cjs` + `test/gateway.test.cjs`（`pnpm test`） |
| 重启后原图标首次打开，`NAV_CACHE` 升级至 `dsh-mobile-pwa-nav-v6`（激活自动清理旧 `v5` 缓存页）；缓存启动页先显示，800ms 短竞态优先交付核验后新文档，普通慢网超时回退完整缓存壳非阻塞启动，未知页面结构使用已核对的新文档，鉴权恢复中与撤权禁止释放旧脚本，后台按单调代次校验更新 | `test/sw.test.cjs`、`test/phase2-resilience.test.mjs`（`pnpm test`） |
| 缓存页的脚本预加载与脚本一起核对版本。保留首帧样式，切换版本时不请求旧插件 | `test/sw.test.cjs` 检查首段 HTML、换版响应和版本一致时的预加载顺序（`pnpm test`） |
| 版本确认后立即交付页面，缓存写入和资源预热只在后台执行。撤权后旧写入不能恢复启动页或重启预热 | `test/sw.test.cjs` 阻塞写入并模拟撤权、`test/phase2-resilience.test.mjs`（`pnpm test`） |
| 启动脚本可预取会话，列表展示只归 `MobileHome`。不展示简版列表或灰色骨架，正式首页出现后继续观察 20 秒并复测滚动 | `test/architecture-guardrails.test.cjs` ⑪（`pnpm test`）检查重复订阅、读取目录和占位行，`test/helpers/pwa-startup.mjs` 在真实页面检查可操作性和稳定性（手动联调） |
| CLI 官方 OAuth 取消隔离（不复用已中止 `abortSignal`、仅挂起握手清理）、Web/CLI `/edge/v1/ping` 探测安全齐平、`setup` 参数透传与预检前语言选择、命令层零裸 ANSI | `test/architecture-guardrails.test.cjs` ⑫ + `test/cli-peer-commands.test.cjs` + `test/cli-setup.test.cjs`（`pnpm test`） |
| 手机 PWA 界面去术语、Peer/Host 通道 UI 隔离、内置证书泛域只读锁定、`DeviceDetail` 6 栏网格 + 独立 `PwaMobileCard` 与 `builtInPwaTunnel` 可选装配边界 | `test/architecture-guardrails.test.cjs` ⑬ + `gateway-server/test/pwa-tunnel.test.mjs`（`pnpm test`） |
| `isPlainObject` / `isRecord` / `isLoopbackOrPrivateHostname` / `isPwaAuthLost` / `isIosUserAgent` 共享单源（`src/plain-object.ts`、`gateway-server/src/plain-object.ts`、`src/peer/invite.ts`、`gateway-server/src/http/hostname.ts`、`src/client/pwa-auth-lost.ts`、`src/client/ios-user-agent.ts`），各模块不得重复定义；两处顶栏共用 `src/client/frame-scheduler.ts` | `test/architecture-guardrails.test.cjs` ⑭（`pnpm test`） |
| VAPID 热 IPC 保留本机/via 墙、托管 ICE 配置不进 `pwaBoot` 且只经 `/pwa/direct/ice` 下发、透传线路遥测走公开 API | `test/architecture-guardrails.test.cjs` ⑮（`pnpm test`） |
| 内置默认 VAPID 接线与 PWA 提醒/WebView/iOS 文案不变量 | `test/architecture-guardrails.test.cjs` ⑯（`pnpm test`） |
| CI 测试健壮性：禁真实 `<100ms` 微期限、禁 `closeBudgetMs < 300`、POSIX 权限位断言须守卫 `win32`、Windows CI 默认并发 ≤2 / 非 Windows CI ≤4 / 本地 ≤6 | `test/architecture-guardrails.test.cjs` ⑰ + `scripts/run-tests.mjs` + `docs/testing.md`（`pnpm test`） |
| 跨平台原子写盘统一走 `src/fs-atomic.ts`，禁止在 `src/` 其他文件裸调 `renameSync` | `test/architecture-guardrails.test.cjs` ⑱（`pnpm test`） |
| 活跃文档本地文件引用真实存在且未被 `.gitignore` 忽略，`docs/codebase-map.md` 覆盖全部非测试 `src/` 源码 | `test/architecture-guardrails.test.cjs` ⑲（`pnpm test`） |
| 网卡枚举统一走 `src/network-interfaces.ts` 的 `safeNetworkInterfaces()`，禁止在 `src/` 其他文件直接或经别名调用 `node:os` 的 `networkInterfaces()`（Windows 瞬态 `ERR_SYSTEM_ERROR` 会从定时器逃逸终止宿主进程） | `test/architecture-guardrails.test.cjs` ⑳（`pnpm test`） |
| PWA 192px `any` 与 `maskable` 图标分离、PNG 快捷方式图标、不透明 `maskable` 资产与 `lan-gate-server.cjs` 的 `APPLE_TOUCH` 常量不变量 | `test/architecture-guardrails.test.cjs` ㉑（`pnpm test`） |
| 远程访问方法双表同步、服务端与客户端插件适配器可插拔边界及加载期校验（`assertValidAdapters` / `assertValidClientAdapterRules`） | `test/intercept-core.test.cjs`、`test/adapters-pluggable.test.cjs`（`pnpm test`） |
| 会话顶栏排版、标签和按钮查找共用 `src/client/compat/conversation-header.ts` 的 `CONVERSATION_HEADER`，提问卡片的 `header` 保留宿主样式 | `test/architecture-guardrails.test.cjs` ③、`test/native-trigger-overlay.test.cjs`（`pnpm test`） |
| 消息顶部渐隐只由手机前台非空会话顶栏 `::after` 绘制，滚动区禁用遮罩，首页与 PWA 外壳不重复绘制 | `test/architecture-guardrails.test.cjs` ③ 扫描完整样式与 `pwa/app.css`，`test/mobile-css-contracts.test.mjs` 检查位置（`pnpm test`） |
| 状态栏背衬在手机端挂载，独立模式下零安全区也保持实色。升级 DSH 时复核 AppFrame、首页和背衬的层级 | `test/mobile-viewport-compat.test.mjs` 检查挂载与清理，`test/mobile-css-contracts.test.mjs` 对照宿主样式（`pnpm test`） |
| 手机/平板安全区、实色 `sticky` 顶栏、`standalone` 底栏留白与手机端隐藏浮动底部面板开关（`[data-dsh-dock-fallback]` / `[data-dsh-bottom-toggle]`） | `test/mobile-css-contracts.test.mjs`（`pnpm test`） |

## 深度文档

| 文件 | 内容 |
| --- | --- |
| `docs/remote-access.md` | 通道半边：反代配置、设备角色与配对、环境变量表、管理 API、中继协议、推送、安全边界 |
| `docs/interface.md` | 界面半边：断点策略、设置区块与远程部件、调试徽章、安全区体系、兼容插件清单（含更新日志） |
| `docs/codebase-map.md` | 逐文件职责与非显然注记 |
| `docs/plugin-bridge.md` | 插件桥与适配器：协作声明字段表、WebSocket 路由、未桥接 503 形状与内部适配器声明/登记规则 |
| `docs/testing.md` | 测试分层、防膨胀约定与时钟/子进程/网络测试铁律（`test/*.test.{cjs,mjs}`、`gateway-server/test/*.mjs`） |
| `docs/release.md` | 双轨版本管理、`scripts/sync-doc-version.mjs`、`CURRENT_BASE_COMPAT_EPOCH`、发版流水线与历史踩坑 |
