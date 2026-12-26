# codebase-map — 逐文件职责与非显然注记

配合根目录 `AGENTS.md` 使用：那边是命令、硬约束与流程；这边是「改某个文件前需要知道的注记」。
标注与 `AGENTS.md` 硬约束重复的两条（adapters 可插拔、gateway-server 不进发布包）以 AGENTS.md 为准。

| 路径 | 作用与非显然注记 |
| --- | --- |
| `package.json` | 单包声明：`dsh.bundle.patch` → `cordis.patch.yml`，`dsh.client` → `exports["./client"]` |
| `cordis.patch.yml` | 组合层，**一行** insert（`dsh-zen-remote`）；网关与推送由主入口按角色加载，不各占一行 |
| `src/index.ts` → `lib/index.js` | 主入口（插件行 `dsh-zen-remote`）：读 `role`，host 就 `ctx.plugin()` 加载网关与推送子插件，并挂 host 路由（附件上传 / 客户端配置 / 分享导出 / 管理 / 子客户端 / 中继）；监听 `workspace/session-deleted`（DSH `0.4.0-alpha.2`）清理已删会话的共享与手动停享状态；按规范化 `stateFile` 路径维护进程级引用计数共享 `PairingOAuthClient` 单例（覆盖重叠热重载）；也是 `src/adapters/` 的唯一接线点 |
| `src/config.ts` | 配置模型：四层回退（env > 插件行 > `<DSH_HOME>/lan-gate.config.json` > 默认值）、loader 的 `Config` schema（全 volatile）、`resolveRole`（`host` / `client` / `peer`，非精确串降级 host）、`servesRole`（host+peer）/ `connectsRole`（client+peer）两个角色闸 |
| `src/http.ts` | host 路由共用 JSON 响应封装、同源 POST 门（桌面端无 Origin 头的放行语义见 AGENTS.md 硬约束）与 `createRemoteConnectionGuard` 经网关拒止墙（消费适配器声明的 `viaGatewayRefusals` / `extraRefusals`） |
| `src/mime-types.ts` | 纯模块零 Node 依赖：文件名 MIME 精确登记表（`mimeTypeForFileName`）、剥离 Bidi/控制符/路径分隔符与首尾点空白的 `sanitizeFileName`、RFC 6266 `buildAttachmentDisposition`（ASCII fallback + RFC 5987 `filename*`）；host 下载路由与浏览器保存/分享共用 |
| `src/remote-fs.ts` | 共享 Host 文件系统内核（纯 `node:fs/promises`，零 DSH 依赖）：`resolveAllowedRoots`（失效全闭合拒 `directory-picker/unavailable`）、`validateRemoteDirectoryPath`（统一 `realpath` 与可选白名单包含校验、无存在性泄露）、`listRemoteDirectory`（流式 `maxEntries` 截断、符号链接越界过滤、多白名单根虚拟入口、超时 `raceAbort` 与中断非阻塞 `close`）与 `createRemoteDirectory`（单段围栏、`mkdir({ recursive: false })`、`EEXIST` 映射及创建后 `lstat`/`realpath` 复核，无 `rmdir`），内置并发信号量 `createRemoteFsLimiter` |
| `src/relay-workspace.ts` | 宿主中继工作区与目录浏览路由（`/_dsh/zen-remote/relay/v1/{fs,workspaces}/*`）：复用 `src/remote-fs.ts`、实时开关与每设备/并发限流、新建自动创建并共享首个空会话、两阶段编辑（忽略线上 `environmentId`、保留既有白名单外目录豁免、返回 `renamed`/`foldersUpdated`/`invalidPaths`）与删除前原子活跃会话守卫及 `shareStore` 清理；导出 `readWorkspaceSnapshot` / `collectStoredResourcePaths` 供 `src/index.ts` 的 `via` 白名单豁免复用 |
| `src/file-download.ts` | host 流式文件交接路由：`POST /_dsh/zen-remote/file-ticket`（admit + sameOriginPost + 拒虚拟会话 + 活跃/持久化会话工作区解析 + `ctx.fs.contains`/realpath 边界校验 + 仅普通文件 + 2 分钟同会话可复用有界 ticket Map）与 `GET/HEAD /_dsh/zen-remote/file-download`（ticket 校验 + TOCTOU 二次边界/规范路径核验 + 安全响应头 + Range 206/416 + 背压流式输出） |
| `src/admin-routes.ts` | 设置页管理后端 `/_dsh/zen-remote/admin/*`：代调网关本机 API（配对 / 设备 / 测试推送）+ 共享开关；`GET /admin/shares` 走单次冷安全 `session/list`（`{ _request: {} }`）摘要优先（保留显式 `null`）与处理器实例级两级单飞 + 上限 3 FIFO 回退池，`POST` 变更即时失效在飞列表 |
| `src/client-routes.ts` | 子客户端路由 `/_dsh/zen-remote/client/*`：remote-status（三角色都挂，含 `capabilities`/`workspaceManage`/`hostHome`/`hostPlatform`；`host` 角色在通过准入与 `via-gateway`（`403 via-gateway`）前置校验后，仅放行 `remote-status`、`debug-report` 与 `telemetry-{preview,ack,step}`，其余 404）、配对代理、设置页诊断、plain-HTTP 转发 `client/http/*`（改动摘要 / diff）、6 条显式 `serverId` 远程工作区代理路由（`client/servers/<serverId>/{fs/list,fs/mkdir,workspaces/create,workspaces/check-resources,workspaces/edit,workspaces/delete}`，本机 `allowRemoteWorkspaceManage` 开启时获 `via-gateway` 豁免）与 `debug-report`（脱敏诊断报告，via 墙先于分派，CU-3） |
| `src/client-pairing.ts` | 子客户端配对纯逻辑：服务端地址归一化（http 仅限内网段）、claim/探针结果分类 |
| `src/state-store.ts` | 主进程三合一状态存储（MS-1）：`~/.dsh/zen-remote-state.json`（0600、tmp+rename 原子写）承载 `serverId`、共享表、已配对服务端（上限 `maxServers` 默认 8）与一次性迁移；PG-2 起另承载 peer 四块：`peerIdentity`（自证明 Ed25519，读时校验 nodeId=hash(key)，坏块丢弃重建）、`peerNetwork`、`pinnedPeers`（TOFU 锚定，`verifyOrPinPeerKey` 绝不自动覆盖、`repinPeerKey` 仅显式调用换锚）与 `pairingOAuth`（`gateway` / `token` / `expiresAt` / `refreshToken` / `refreshExpiresAt` / `grantId` / `generation`） |
| `src/share-store.ts` | 共享会话表（读写 state 文件 `sessions` 段，重启恢复；全局 60s 合并活动写盘、`sweep`/`unshareAll` 批量单次写盘），中继访问控制的事实来源 |
| `src/activity.ts` | 会话活动统计 + 闲置休眠扫描（`idleHours`，运行中/等待中不计时） |
| `src/share-ops.ts` | `agent/created` 的自动共享 / 分叉跟随 / busy 恢复 |
| `src/share-export.ts` | 分享图路由 `GET /_dsh/mobile-nav/share-export`（完整日志折叠人类转写） |
| `src/relay-server.ts` | 服务端中继路由 `/_dsh/zen-remote/relay/*`：ping / handshake / invoke（含 DSH `0.4.0-alpha.1` / `0.4.0-alpha.2` 双兼容：`session/events` ↔ `session/page` 缺端点双向回退、`forgePanel/requestWorktree` → `worktreeUi/requestWorktree` 及 `FORGE_TO_WORKTREE_UI_METHODS` 单向回退与错误码回映、`workspaceFiles/*` `path` ↔ `location:{path}` 双向桥接且对显式 `location.hostId` 闭环不剥离、`session/search` ↔ `session/searchStream` 双向回退）/ NDJSON stream（含 `knownCursor` 增量 `snapshot-sync`、`workspaceFiles/changes` 参数桥接、`session/searchStream` 零帧回退与 `writeChain` 串行 gzip 封装）/ `v1/session-snapshot`（冷安全单帧快照与增量，每设备上限 2 / 跨设备全局上限 3）/ event-result / `v1/http`（plain-HTTP 直通，进程内交宿主 `/api` 共享 handler）/ `v1/upload`（附件字节转宿主暂存）/ unshare |
| `src/relay-access.ts` | 中继按方法登记访问控制表（服务端那张，含 DSH `0.4.0-alpha.1` 新增的 `session/events`、`session/resumeQueue`、`agentPresets/label` 与 `worktreeUi/*` 10 条工作树方法，以及 `0.4.0-alpha.2` 的 `session/searchStream` 流式搜索过滤登记，与 `forgePanel/*` 双兼容）；`v1/http` 按路由登记表也在这里 |
| `src/upload-limits.ts` | 单一载荷上限真相源：`MAX_UPLOAD_BYTES`（500 MiB）、`DEFAULT_MAX_UPLOAD_BYTES`（20 MiB，手机端附件默认上限）、`MAX_INVOKE_BODY_BYTES`（72 MiB，容纳 50 MiB base64 内联图片）、`MAX_FILE_MEDIA_BYTES`（20 MiB，单次转发媒体上限） |
| `src/relay-filter.ts` | 全局流与列表的输出过滤（`workspace/follow` / `session/control` / `session/list` / `session/searchStream`；`@` 引用候选行过滤在 `src/relay-server.ts`），对 DSH `0.4.0-alpha.1` 只读 `workspace/follow` `environments` 提供快照字段保留、`environment` / `environmentRemoved` 增量帧透传与状态跟踪，对 `0.4.0-alpha.2` `session/searchStream` 提供逐帧命中收敛与 `done` 透传 |
| `src/session-reference.ts` | 两端共用 `dsh-session:` 引用编解码与「可注入文本」扫描规则（prompt content、排队 edit、`commands/execute` 字符串）：服务端照它校验、子客户端照它改写，同一份规则防漂移 |
| `src/session-history-cache.ts` | 纯内存远程会话历史缓存（不落盘）：四级预算（全进程 `64 MiB` / 单设备 `24 MiB` & `32` 会话 / 单快照 `8 MiB` / `session/page` 与 `session/events` 分页缓存 `16 MiB` & `128` 页，分页键支持 `beforeSeq` 与 `throughSeq`）、双层 LRU（`prewarmed` 先于 `visited` 淘汰）、`600` 条整轮裁头（原地追加 + 逻辑队头批量压缩，避免高频数组拷贝）、`peekSnapshotMeta` 只读轻量元信息查询、`30 min` 离线回收与 `2,000 ms` 一次性交接槽 |
| `src/session-prewarm.ts` | 冷安全后台自动预热调度器：按 `updatedAt` 降序、每在线设备 `concurrency = 1` 预热 Top `16` 根会话（跳过 `subagent`），前沿请求即刻 `abort()`、空闲 `300 ms` 后恢复，联动 `workspace/follow` 移出、`session/control` 水印、`api-session/status` 及 `404`/`403` 降级 |
| `src/relay-client.ts` | 子客户端中继客户端：握手、接口指纹比对、退避重连、吊销识别、`O(N)` `Uint8Array` 流式行切分（`64 MiB` 上限）、协商式 `gzip` 解压与 `64 MiB` 防炸弹、`/v1/session-snapshot` 与 `knownCursor` 流参数；全调用路径（含 `connect` / `postEventResult` / `unshare` / `http` / `pluginRequest` / `pluginTunnelOpen` / `pluginTunnelSend` / `streamLines` 上行等）统一叠加 `peerRecoveryMarginMs` 恢复裕量，仅 `probeHealth` 保持 `<= 8s` 封顶防阻塞连接池巡检 |
| `src/relay-client/stream-parser.ts` | 中继流增量 NDJSON 行切分器 `NdjsonLineAccumulator`：`O(N)` `Uint8Array` 逐行生成器、跨块累积字节上限校验与尾部截断释放 |
| `src/relay-pool.ts` | 多服务端连接池（最多 8 台）：同 `serverId` 去重（保留最新配对）、重名显示名派生 `-1`/`-2`（`deriveDisplayServerNames`）、按 entryId/serverId 定位、单台/全部重连、有界并发离线探活（`probeAndRestoreAll`，上限 8）与改名广播 |
| `src/peer/` | 节点端双路径组网引擎：`src/peer/wire.ts` 线协议（完整密封帧含 28B 明文路由头和 16B 认证标签，UDP 上限 1200B，WS 中继协商上限 16384B）、`src/peer/crypto.ts` 自证明身份（`nodeId = sha256(pub)[0..8]`）、`zr-net://` 邀请链接与会话级 X25519+AES-256-GCM AEAD（兼容 OpenSSL 与 BoringSSL）、`src/peer/arq.ts` 滑动窗口可靠流（依托 `onRto` 的零额外定时器 `stallSuspectMs` 零 SACK 停滞检测，区分长流空闲与背压零推进 SACK，回调同步 `flushInflight()` 重入早退防泄漏）、`src/peer/punch.ts` 双 UDP STUN 打洞（忽略非致命 ICMP socket 错误、引擎默认 `3s / 8s / 25s` 静默重探且独立模块默认 `5s / 15s / 60s`、`lan`/`p2p` 分类、2 槽 `pendingPings` 环区分跨周期清空与同周期 `preservePrevious` 保留、可选 `pingRetryDelayMs` ~3s 双 miss 降级且保持 15s `onDirectLost` 唯一拆会话判据、延迟打洞抖动宽限与过期保留候选、活跃/反射端点上限槽位保留及无损候选同步、5s 冷却 `triggerFastProbe`）、`src/peer/mux.ts` 虚拟 HTTP 复用（晋升宽限期内，按最近一次 UDP 收包时间计算 WS 乱序宽限，默认 2000ms，可调 500–10000ms、`setRelayPath(id, sendDemoteBeacon)` 显式 WS `PING(streamId=0)` 0ms 穿透降级信标、宽限期防重放 `HELLO` 不清 `ciphers` 与换钥序号重置、`relayHandlerWaitMs` 冷启动 50ms 轮询门控）、`src/peer/engine-mounts.ts` 远端虚拟服务器挂载生命周期与离线对端跟踪、`src/peer/engine.ts` 网关信令（`/peer/v1/ws` 挑战应答、`lan-endpoints-update` 就地刷新控制消息——健康直连链路评估对端候选差异时新增候选不重锚、仅活跃端点移除才触发，但保活超时与本机网络纪元变化仍可触发重锚、`promoteDirect` 0 字节 UDP `ACK(streamId=0)` 解锁帧与 `triggerFastProbe` 双边收敛、故障降级 vs 重锚信标区分、`punch-coordinate` 缺省保留 `pluginVersion`）与独立 TOFU 锚定 |
| `src/peer/edge-relay.ts` | 中继边缘发现、探测与路径切换：边缘证据签名校验、直连/中转切换与 ARQ 遥测上报，供引擎与向导复用 |
| `src/peer/invite.ts` | `zr-net://` 邀请链接解析与网络 ID 校验；内网/回环主机判定与 `gateway-server/src/http/hostname.ts` 由 `test/hostname-privacy-parity.test.mjs` 对齐 |
| `src/peer/ws-client.ts` | 零依赖 RFC6455 WebSocket 客户端（基于 Node http/https upgrade，避开 Node 全局代理对局域网/自建中继的劫持） |
| `src/peer/pairing-oauth.ts` → `lib/peer/pairing-oauth.js` | 官方配对 OAuth 凭证客户端（浏览器 PKCE + 设备码）：Single-Flight 单飞刷新锁、先原子落盘再切内存态、主动预续签 + 休眠跳变检测 + `401` 按需刷新重试、严格区分终态（`invalid_grant` 清盘）与瞬态（`5xx`/`429`/网络错保盘退避）、跨账号/外部写盘代次隔离与旧单 token 网关平滑降级；并发状态机由 `docs/formal/OAuthTokenRenewal.tla` 形式化检验 |
| `src/intercept.ts` | 子客户端本机拦截：包装 `typertGateway`、远程调用走中继、虚拟 id 改写、面板判定（客户端字段表在这里，含 DSH `0.4.0-alpha.1` / `0.4.0-alpha.2` 双兼容：`session/events`、`worktreeUi/*`、`throughSeq`、`worktreeUi/follow` 断线重开、只读 `workspace/follow` `environments` 同步、`workspaceFiles/*` `location.hostId` 路由与解包、`session/searchStream` 多端流式归并以及追踪 `workingDirectoryHost` 供 `/api/file` 携带 `hostId`），以及 `session/follow` SWR 0ms 秒开三路追平、`session/page` / `session/events` 缓存、前台忙碌追踪与自动预热调度接线 |
| `src/intercept-shape.ts` | 被包装方法形态检测，不符即拒绝安装远程拦截（本地行为不受影响） |
| `src/plugin-bridge.ts` | 插件桥纯逻辑（PB-1）：桥接声明校验/规范化与 16 位摘要、`zenRemote` 注册表、两端 `compareBridges`；不 import DSH、不碰 I/O |
| `src/plugin-loopback.ts` | 插件桥回环执行器（PB-3）：本机回环 GET 插件路由，token 换 cookie（401 重换一次），cookie 只存内存；https 仅对字面 127.0.0.1 放宽证书校验 |
| `src/plugin-route-intercept.ts` | 子客户端改道薄门面（PB-4）：校验宿主 webServer 形态（`checkWebServerShape`）并组合 `src/plugin-route-intercept/` 统一 HTTP/WS 代理流水线与拦截句柄生命周期 |
| `src/plugin-route-intercept/` | 插件路由拦截器内部模块：`src/plugin-route-intercept/types.ts`（共享类型、诊断快照与选项契约）、`src/plugin-route-intercept/http-pipeline.ts`（单点拒绝计数/5 分钟窗口日志节流、回环旁路、统一 413/503 错误处理与深度 id 改写）、`src/plugin-route-intercept/ws-pipeline.ts`（WebSocket 升级匹配、隧道握手与帧转发流水线）、`src/plugin-route-intercept/surrogate-v1.ts`（HTTP 声明式代理路由 v1）、`src/plugin-route-intercept/surrogate-v2.ts`（HTTP 流式代理路由 v2）、`src/plugin-route-intercept/surrogate-adapter.ts`（适配器 HTTP 代理路由）、`src/plugin-route-intercept/ws-json-body.ts`（WS JSON 帧体 id 定位与改写）、`src/plugin-route-intercept/ws-surrogate.ts`（WS 声明/适配器替身连接） |
| `src/plugin-adapter-core.ts` | 适配器框架核心（PB-11 / PB-27）：路由/定位器校验、三种定位（query/路径段/JSON 体）的「远程/本地/混合」判定与双向改写、`requiresSurface` 代次门（`string \| readonly string[]`、入表前严格校验 + 有 `surfaces` 时的 fail-closed 白名单闭包，不入路由表摘要）、通用 `surfaceExtractor` 校验（`validateSurfaceExtractor`）、服务端加载期冲突与形态校验（`assertValidAdapters`）、静态 `viaGatewayRefusals` 与 `refusalTelemetry` 校验/聚合（`collectViaGatewayRefusals` / `collectRefusalTelemetry`）、`AdapterVerdict.headerTimeoutMs` 逐次响应头超时覆写、摘要与让位判定；纯逻辑，框架两半只 import 这里 |
| `src/adapters/` | 适配器目录（`src/adapters/index.ts` 只导出 `ADAPTERS` 并在加载期调用 `assertValidAdapters`，`src/adapters/types.ts` 放作者接口）——可插拔铁律见 AGENTS.md 硬约束 |
| `src/adapters/dsh-better-sidebar/index.ts` | `dsh-better-sidebar` 适配器定义，覆盖 `0.25.0–0.36.0` 共 17 个版本，声明 `surfaceExtractor` / `viaGatewayRefusals` / `refusalTelemetry`，将 `/sidebar/api` 与 `/sidebar/write` 等路由转发到远程会话 |
| `src/adapters/dsh-better-sidebar/methods.ts` | better-sidebar `/sidebar/api` 多版本方法表（覆盖已适配版本集合），未登记方法在远程会话一律拒绝 |
| `src/adapters/dsh-better-sidebar/surface.ts` | better-sidebar 线面提取器：从已安装插件构建产物提取路由与方法集合并计算摘要，用于版本线面白名单 |
| `src/client-data/plugin-bridge.ts` | 设置页纯函数（PB-5）：桥接状态 → 文案键、整机数据同意表切换；浏览器半边，不 import 主包 |
| `src/fetch-route-intercept.ts` | 拦截第二半：包装宿主 `fetchRoutes` 的上传、媒体读取与导出——非图片附件经 `relay/v1/upload` 流式转服务端（超限本地拒、失败回宿主 200 失败信封）、`/api/file` 远程媒体支持 `RemoteFileScope.hostId` 与 `workspaceFiles/{stat,readBytes}` `location` ↔ `path` 自愈缓存（显式 `hostId` 闭环不剥离，`host-not-authorized`/`host-unavailable` 映射 `403`/`503`）、虚拟 id 导出后台 403（形态检测、懒装重试、卸载守卫） |
| `src/virtual-id.ts` | `zr~<serverId>~<id>` 虚拟 id 算术（纯函数零依赖；client-data 半边许可 import，先例 remote-drop / remote-status） |
| `src/log-ring.ts` | 诊断导出内存日志环（CU-1）：上限 300 条不落盘；两分支 logWarn/logInfo 收口双写（logger + 环），生命周期事件 push 进环 |
| `src/debug-report.ts` + `src/debug-redact.ts` | 诊断报告装配与脱敏（CU-2，纯逻辑零 DSH import）：五板块、配置按字段名挑选（秘密构造性缺席）；脱敏 URL 走哨兵摘出-还原（userinfo→`<token>@`、host→地址类型、端口 path 保留、query 长值 token 化）、家目录折叠先于 token 趟；`test/debug-report.test.mjs` 真值表钉住 |
| `src/telemetry/schema.ts`、`src/telemetry/env.ts`、`src/telemetry/client.ts`、`src/telemetry/bridge-refusal.ts` | 默认开启、可随时关闭的闭集匿名遥测与诊断：`src/telemetry/schema.ts` 定义全部闭集枚举、按月 UTC 轮换 `installHash` 与严格 `parseTelemetryBatch`；`src/telemetry/env.ts` 解析 `ZR_TELEMETRY` / `DO_NOT_TRACK` 与固定官方源 `OFFICIAL_PAIRING_ORIGIN`；`src/telemetry/client.ts` 实现先门控再建盐、内存退订锁存 + 持久化确认再清提示状态、跨午夜保留持久化计数器仅按日重置错误预算、热开关清队列与退避定时器、15min 同键去重 + 50/day 错误上限、1 次/UTC 日心跳、最近 20 条全部出站尝试预览环（含结果态与 HTTP 状态）及离线静默丢弃 `60s..6h` 指数退避；`src/telemetry/bridge-refusal.ts` 把插件桥拒绝码映射为闭集遥测错误码（`mapBridgeRefusalToTelemetryCode` 支持合并适配器 `extraMappings` 映射，核心规则优先） |
| `src/merge-streams.ts` | 三条全局流/列表的本地 + 远程合并状态机（侧边栏远程分组），含 DSH `0.4.0-alpha.1` `chat` 预设名称映射（聊天模式 / Chat mode）、只读 `workspace/follow` `environments`（含 `defaultEnvironmentId`）同步，以及 `0.4.0-alpha.2` `session/searchStream` 请求拆分、命中虚拟化与 `done` 帧归并 |
| `src/fingerprint.ts` | DSH 接口指纹：规范化描述符 → 分组 JSON Schema 哈希，供握手比对 |
| `src/catalog-compat.ts` | 模型目录 RPC 双端点兼容：按握手 `capabilities` 选择 `models/catalog` 或回退旧 `session/modelCatalog`，仅对明确缺端点错误回退 |
| `src/fs-atomic.ts` | 跨平台原子写盘单源：`atomicWriteFileSync` 与 `renameWithRetrySync` 对 Windows 临时占用错误（EPERM/EACCES/EBUSY）重试；`src/` 其他文件禁止裸 `renameSync`（护栏 ⑱） |
| `src/network-interfaces.ts` | 跨平台安全网卡枚举单源：`safeNetworkInterfaces()` 捕获 Windows `ERR_SYSTEM_ERROR` 等瞬态故障并返回 `null`（与真实空表 `{}` 区分）；`src/` 其他文件禁止直接或经别名调用 `networkInterfaces()`（护栏 ⑳） |
| `src/invoke-binary.ts` | `v1/invoke` 二进制结果线上标记（`$zr-u8`）编解码，`INVOKE_BINARY_RESULT_METHODS` 两端共用单表 |
| `src/official-pairing-origin.ts` | 官方配对源解析（`ZR_OFFICIAL_PAIRING_ORIGIN` 覆写，`none`/`off` 关闭）；公开仓文档不展开默认值 |
| `src/owner-peer.ts` | DSH 0.2.1-alpha.3 起为插件自身网关调用解析 owner Peer（缓存 `createPeer`，回退 `browserPeer`） |
| `src/plain-object.ts` | host 侧 `isPlainObject` 唯一实现；`isRecord` 只是调用方别名，其他模块不得重复定义（护栏 ⑭） |
| `src/shared/events-forward-guard.ts` | `$events` 转发帧白名单守卫单源（`isEventId` / `isForwardableWaterfall` / `isForwardableCancel` / `parseForwardableSessionEmit`），供 `src/intercept.ts` 与 `src/relay-server.ts` 共用 |
| `src/chunked-byte-queue.ts` | 共享分块字节队列：`ChunkedByteQueue` 维护队头游标与阈值压缩，支持零拷贝单块切片、跨块 `peekHeader`/`indexOf` 与按需线性拼接 |
| `src/rfc6455-frame-parser.ts` | 零依赖共享 RFC 6455 帧编解码器：提供单次分配 + 4096B 池化掩码 + 32 位字长 XOR 的统一帧编码（`encodeRfc6455Frame`），以及基于 `ChunkedByteQueue` 的流式帧解析（仅窥探 2/4/10 字节帧头、超限即拒、32 位字长解掩码，支持调用方上限、`includeRaw` 与 `copyPayload`），供 `src/hosted-pwa/direct-bridge.ts`、`src/peer/ws-client.ts` 与 `src/plugin-tunnel.ts` 共用 |
| `src/plugin-tunnel.ts` | 插件桥升级请求隧道转发：复用校验链、路由定位与方法校验，并经 `ChunkedByteQueue` 流式解析 RFC 6455 帧与泵送下游背压队列 |
| `src/preview-cache.ts` | 条件 `v1/invoke` 二进制预览的纯内存 LRU：字节/条目上限、克隆隔离、禁用原型污染键 |
| `src/upstream-token.ts` | 上游浏览器认证 token URL 解析：兼容 DSH 移除 `authenticatedUrl` 后的 `webserver/entry-url` 事件 |
| `src/restart-fields.ts` / `src/restart-watcher.ts` | 需重启字段的指纹监测，变化即重载插件行 |
| `src/client/**` → `lib/client.js` | 浏览器半边（经 `dsh.client` 发现）：app 外壳、slot、样式、`MobileHome`（`openSettings` 优先走 `0.4.0-alpha.2` `settingsNavigation.open({ section: 'general' })` 并保留 `0.3.x` DOM 点击与 `HOME-SETTINGS` 契约回退）、设置区块（`src/client/settings/`）、配对向导（`src/client/wizard/GatewayWizard.tsx` 与 `src/client/wizard/PeerOAuthPairing.tsx` 全入口 OAuth 水合门控及瞬态保盘重试）、远程部件（`remote-*` / `Remote*`）、`src/client/effects/legacy-gateway-prompt.ts`（桌面门前挂载的旧版 `0.1.0` 网关一次性引导弹窗） |
| `src/client/remote-file-save.ts` + `src/client/RemoteFileDownload.tsx` | 远程与跨执行主机文件下载/Web Share 交接：兼容 `0.3.x` 字符串 `path` 与 `0.4.0-alpha.2` `WorkspaceFileLocation`（`{ path, hostId? }`）、经 `remote:workspaceFiles` 优先查找与 `typert.remotes` 零往返探测 + `WeakMap` 双向自愈；支持文档槽位 `hostId` 透传与 `workingDirectoryHost` 投影回退（带 `hostId` 时闭环不剥离、跳过本机 `file-ticket` 并按 `hostId` 隔离 `readyCache`） |
| `src/client/FormField.tsx` | 客户端通用表单字段包装器：基于 `useId()` 关联 `<label>`、提示文案与校验错误（`htmlFor` / `aria-invalid` / `aria-describedby`），供设置页与向导表单共用 |
| `src/client/a11y/roving.tsx` | 客户端自定义复合控件共享键盘导航原语：`useRovingList`、`RadioGroup`、`RadioOption`、`TabList`、`TabPanel`（roving `tabIndex`、Arrow/Home/End 键与禁用项跳过） |
| `src/client/DesktopOnboardingPill.tsx` | 桌面端首设 / 官方邀请迁移提示药丸入口（可关闭与暂缓，挂载到宿主侧栏底部操作槽位 `sidebar.footer.action`） |
| `src/client/visibility-polling.ts` | 共享可见性感知单飞轮询与时钟原语（`isDocumentVisible` / `useSingleFlight` / `useVisibilityPolling` / `useVisibilityClock`）：隐藏标签页暂停定时器、切回前台单飞补拉并在途去重，供 `DesktopOnboardingPill`、`GatewayWizard` 与 `SettingsSection` 共用 |
| `src/client/a11y/useFocusTrap.ts` | 模态对话框栈感知焦点陷阱 Hook 与可聚焦元素查询工具：仅栈顶陷阱接管 Tab/Shift+Tab 与 Escape，支持忙碌锁抑制与关闭后焦点恢复 |
| `src/client/a11y/ModalDialog.tsx` | 原地渲染的无障碍模态对话框包装器（无 `react-dom` portal）：统一 `role="dialog"`、`aria-modal="true"`、`closeDisabled` 自动映射 `aria-busy="true"`、必需可访问名称与 `useFocusTrap` |
| `src/client/LiveRegion.tsx` | 共享 ARIA 实时区域原语（`FormError` / `StatusNotice` / `useAnnouncer`）：持久挂载 `role="alert"` 与 `role="status"` 容器、内联 `.sr-only` 样式保桌面 `>=1024px` 零全局样式副作用、重复同文案先清空后下一帧回填；纯文本签名逻辑与 `gateway-server/src/web/components/LiveRegion.tsx` 由 `test/live-region-parity.test.mjs` 对齐 |
| `src/client/RemoteBadgeIcon.tsx` | 远程连接与共享状态共用的带角标地球图标（`dot` / `slash` / `warning` / `check` / `none` 五形，不单靠颜色区分状态，保持 `16x16` 避免挤压 `28x28` 顶栏槽位） |
| `src/client/frame-scheduler.ts` | 客户端按帧合批调度器单源（`createFrameScheduler`，护栏 ⑭）：供 `MobileNavToggle` 与 `MobileSessionHeader` 共用，每帧最多触发一次回调、断连自动取消、无 `requestAnimationFrame` 时同步回退 |
| `src/client/ios-user-agent.ts` | 客户端忽略大小写的 iOS / iPadOS User-Agent 判定单源（`isIosUserAgent`，护栏 ⑭）：供 `remote-file-save` 与 `pwa-install-guide` 共用（`src/client/effects/phone-chrome.ts` 的区分大小写 `isIosDevice` 与 `pwa/inject.js` 的 `isIOS` 有意保持独立） |
| `src/client/pwa-auth-lost.ts` | 客户端配对吊销状态单源（`markPwaAuthLost` / `isPwaAuthLost`，护栏 ⑭）：监听 `dsh-pwa:auth-lost` 并读取 `window.__DSH_PWA__.authLost`，避免撤权后晚到目录帧或 DOM 变更回填持久缓存 |
| `src/client/styles/a11y-tokens.css.ts` | 客户端无障碍亮/暗回退色板令牌（`--zr-*` 与纯色常量导出，供 `src/client/share/share-card.tsx` 等无样式表场景复用）、集中式亮暗表面色板令牌（`THEME_LIGHT_SURFACE_TOKENS` / `THEME_DARK_SURFACE_TOKENS`）与严格限定在自有选择器下的 `:focus-visible` 规则（不覆盖宿主桌面端焦点环） |
| `src/client/compat/conversation-header.ts` | 会话顶栏槽位选择器 `CONVERSATION_HEADER` 唯一来源，避免误选提问卡片（护栏 ③） |
| `src/client/compat/host-contracts.ts` | 手机/PWA 依赖的宿主选择器与 DOM 契约单源（会话面板、旧触发器等），不含 React 与样式依赖 |
| `src/client/effects/remote-workspace-sidebar.ts` | 桌面侧栏远程工作区增强：状态徽标/标题槽、隐藏与折叠策略，仅在存在远程工作区行时注入样式 |
| `src/client/effects/remote-workspace-guard.ts` | 远程工作区管理入口守卫（桌面门前挂载，`host` 角色静默且不订阅状态轮询）：`reveal` 类本地文件管理器操作始终拦截提示；`viaGateway` 下额外校验 `snap?.view?.workspaceManage === true`，所属主机在线且具备 `workspace/manage` 时接管 `edit`/`rename`/`delete` 打开远程弹窗，否则平滑退化至只读提示 |
| `src/client/workspace-manage/CompactRemoteDirectoryBrowser.tsx` | DSH `0.3.x` 回退远端目录浏览器弹窗（实现 `DirectoryBrowserDialogProps`：面包屑、路径直输、隐藏文件切换、受控新建子目录、序列号防竞态、语义列表 `ul[role="list"]` / `aria-pressed` / roving `tabIndex`、`ArrowUp`/`ArrowDown`/`Home`/`End`/`ArrowRight` 键盘导航、IME 安全的 `Escape` 处理、焦点陷阱与焦点恢复） |
| `src/client/workspace-manage/RemoteWorkspaceHeaderAction.tsx` | 侧栏工作区头部 `sidebar.workspaces.header.action` 远端新建分体下拉按钮（`data-split="chevron"`、`aria-controls="zr-remote-ws-add-menu"`；`host` 角色不订阅状态轮询并返回空） |
| `src/client/workspace-manage/RemoteWorkspaceModals.tsx` | `shell.overlay` 统一工作区管理弹窗与 `#zr-remote-ws-add-menu` 头部新建菜单（同时支持远程与本机 PWA `target: 'local'`、新建/编辑/删除与编辑→删除跳转、复用 `renderFactorySlot('directory.browser.dialog')` 与 `CompactRemoteDirectoryBrowser` 回退、两阶段编辑重试、删除活跃会话拒绝与 `awaiting-follow-remove`、能力热撤锁控） |
| `src/client/styles/workspace-dialogs.css.ts` | 窄屏 `<768px` 官方 `DirectoryBrowser` 与 `EditProjectDialog` 响应修正（单栏化 Miller 视图、两行底栏与 `>=44px` 触控热区，全量包裹于 `@media (max-width: 767px)`，桌面端严格无操作） |
| `src/client/styles/workspace-manage.css.ts` | 远程工作区管理弹窗、回退目录浏览器与侧栏头部按钮样式（严格作用域限定、兼容亮暗与强制高对比主题、`<768px` 与横屏矮屏视口高度/安全区适配、`16px` 输入/选择框字号防 iOS 自动缩放、窄屏 `>=44px` 触控热区与 `.zr-ws-folderRow` 纵向堆叠） |
| `src/client/effects/dom-observer-bus.ts` | 移动端共享按帧批处理 `document.body` `MutationObserver` 调度器：合并容忍一帧延迟的订阅方、`requestAnimationFrame` 合帧派发、按节点/属性过滤并在零订阅时自动断开；`MAX_PENDING_RECORDS = 256` 队列硬上限与 `document.hidden` 后台折叠为单次全量重扫，防后台标签无界积压 |
| `src/client/effects/session-panel-bridge.ts` | 手机活动药丸与会话面板的桥接状态机（0.2.x 无面板时交回旧触发 overlay） |
| `src/client/mobile-workspace-list.ts` | 手机 PWA 工作区列表整形纯函数（本地/远程分组、标题与状态摘要、目录订阅判定） |
| `src/client/styles/remote-workspace-sidebar.css.ts` | 桌面远程工作区侧栏样式（只锚定自有 `data-zr-*` 标记，不猜宿主 DOM 层数） |
| `src/client/remote-fetch.ts` | 浏览器端通用 `window.fetch` 拦截器：虚拟 `zr~` 请求路径与 body id 改写，以及可插拔的请求拦截与本机面板注解规则引擎（零具体插件字面量，与 `Request.headers` 保留/大小写去重） |
| `src/client/adapter-rules/index.ts`、`src/client/adapter-rules/types.ts`、`src/client/adapter-rules/dsh-better-sidebar.ts` | 客户端可插拔适配器规则单门注册表（`CLIENT_ADAPTER_RULES`，加载期执行 `assertValidClientAdapterRules` 校验 `plugin`、`bridgeStampAttribute` 与 `unbridgedNote.cssVar` 冲突）、作者侧类型重导出与 `dsh-better-sidebar` 声明式规则模块（fetch 线索拦截、WebSocket 守卫、远程会话隐藏样式表与双语未桥接提示），仅由 `src/client/index.tsx` 装配 |
| `src/peer/version-sync.ts` → `lib/peer/version-sync.js` | 零依赖纯逻辑双向版本同步判定（semver 比较、旧 `0.1.0` 网关推断、脱敏 `sanitizeConsoleOrigin`、`versionDismissKey`），供 `PeerEngine` 与 `/client/peer/status` 共享，与网关侧副本由 `test/shared-core-parity.test.mjs` 对齐 |
| `src/client-data/current-session.ts` + `src/client/current-session-report.ts` | 当前会话信号浏览器上报（T62）：拦截层读不到浏览器 localStorage，由浏览器端解析宿主选择存储、变化时 POST `client/current-session`；纯函数（解析 + 变化判定）与上报循环分居 |
| `src/client-data/remote-group-expansion.ts` + `src/client/remote-group-expansion.ts` | 服务端分组展开记忆与恢复（T64）：宿主 retainAccountKeys 每次加载清掉 zr~ 分组记录，浏览器端镜像进自己存储、按记录（默认展开）点击行恢复；纯函数与 keeper 循环分居 |
| `src/client-data/desktop-onboarding.ts` | 桌面端新手引导 / 官方邀请迁移状态机与本地存储标记（配合 `src/client/DesktopOnboardingPill.tsx`） |
| `src/client-data/model-group-side.ts` | 模型菜单分组归属判定纯函数（区分本地/远程侧，供 `src/client/effects/model-group-side.ts` 消费） |
| `src/client-data/new-session.ts` | 手机首页新建会话 FAB 决策纯函数（按已选/可用工作区决定直接新建或先弹工作区抽屉） |
| `src/client-data/qr.ts` | 纯函数二维码编码器（字节模式 v1–v8、ECC L、固定掩码，返回模块矩阵或 null） |
| `src/client-data/remote-drop.ts` | 远程会话拖拽决策纯函数（识别虚拟会话并重包 File，去掉本机快路径路径避免远端坏附件） |
| `src/client-data/remote-path.ts` | 零 Node 依赖跨平台路径纯函数（host 与 client 共用）：`isFullyQualifiedPath`（POSIX 与 Win32 盘符/UNC，拒设备命名空间与相对路径）、`validateDirectorySegment`（控制符/UTF-8 255B/Win32 保留名与尾点空格）、`isPathContained`（严格段边界与大小写折叠）、`abbreviateRemotePath` 与 `buildPathCrumbs` |
| `src/client-data/remote-status.ts` | 子客户端连接状态轮询存储与解析（多服务端映射、按会话解析各自服务端状态） |
| `src/client-data/remote-workspace-sidebar.ts` | 远程工作区侧栏/手机列表共享的标题解析、状态描述与折叠存储纯函数 |
| `src/client-data/remote-workspace-guard.ts` | 远程工作区上下文菜单操作分类（含 `edit`/`rename`/`delete`/`reveal`）与中英双语提示文案纯函数 |
| `src/client-data/workspace-manage.ts` | 远程与本机工作区管理纯客户端数据层、事件总线、能力/主机发现、两阶段编辑状态机（`I-EDIT-1`..`I-EDIT-3`）、强类型远程 HTTP 客户端与本机 Typert 目录/工作区封装（`createLocalTypertDirectoryApi` / `createLocalWorkspaceApi`） |
| `src/client-data/remote-workspace-visibility.ts` | 侧栏隐藏远程工作区行判定与 DOM 标记属性（`data-zr-hidden-ws`） |
| `src/client-data/settings-form.ts` | 设置页表单与状态投影纯逻辑（配置来源、设备、宿主 PWA 引导视图） |
| `src/client-data/shares.ts` | 共享会话轮询存储与状态解析（供远程分享入口与设置页共享列表使用） |
| `src/client-data/wizard.ts` | 设置向导浏览器端状态与路由常量（配置向导各步骤请求） |
| `src/wizard/relay-probe.ts` | 设置向导中继探测目标解析与探测执行（校验公网 HTTPS origin 与 relay id，限制数量防开放代理） |
| `src/wizard/` | 设置向导后端：`src/wizard/routes.ts`（经 via 网关拒止墙，护栏 ④ 行为测试）、`src/wizard/binary.ts`、`src/wizard/binary-io.ts`、`src/wizard/caddy.ts`、`src/wizard/caddy-process.ts`、`src/wizard/cloudflare.ts`、`src/wizard/cloudflared.ts`、`src/wizard/probe.ts`、`src/wizard/proxy-snippets.ts`、`src/wizard/source-detect.ts`、`src/wizard/status.ts`、`src/wizard/token-store.ts`、`src/wizard/tunnel-orchestrator.ts`、`src/wizard/verify.ts` |
| `src/hosted-pwa/` | 托管 PWA 引擎：`src/hosted-pwa/csr.ts` 密钥材料与 CSR、`src/hosted-pwa/direct-bridge.ts` WebRTC 直连与 ICE 边界（远端 ICE 候选逐条解析容错、桌面 STUN 对象映射与 `stuns:` 过滤、TURN 感知 ICE 收集截断、信令/ICE/超时可观测性）、`src/hosted-pwa/guidance.ts` ICE 规范化、`src/hosted-pwa/manager.ts` 分配与证书管理、`src/hosted-pwa/protocol.ts` 隧道帧协议（与 `gateway-server/src/pwa-tunnel/protocol.ts` 由 `test/shared-core-parity.test.mjs` 对齐）、`src/hosted-pwa/splice-client.ts` 拼接客户端 |
| `lan-gate.mjs` | 网关子插件入口（host 角色加载）：只 spawn + 生命周期，共享密钥与 `LAN_GATE_TARGET_PROTOCOL` 经它进子进程，并消费监听端口回调 |
| `lan-gate-server.cjs` | 网关本体（独立 Node 子进程，stdlib + `web-push`）：设备角色、标记头与共享密钥、desktop-client 只放行中继前缀、`0o600` 原子写盘与 `.corrupt.*` 备份、900s 上传超时放宽、`https:` 上游与 `<DSH_HOME>/lan-gate-runtime.json` 实际端口探测、请求路径异步 `zlib.gzip` 与启动预加载/预压缩 `pwa/` 静态资源缓存（弱 ETag + `304 Not Modified`） |
| `dsh-push.mjs` | 推送子插件（与网关一起加载）：回合结束推送 + `push_notify` 工具；动态从 `<DSH_HOME>/lan-gate-runtime.json` 读实际端口并校验 `pid` 存活；`onTurnEnd` 前置短路资格/去抖，`resolveSessionName` 优先经 `ctx.reflect.get('sessionProjections')` 直读并支持 `''` 负缓存（仅非空 `session/title` 覆写），开摘要时与 `turnSummary` 复用单次 `evs` |
| `bin/zen-remote.mjs` + `src/cli/**` → `lib/cli/` | CLI `dsh-zen-remote`：插件进程内 0600 IPC socket 服务端与客户端、防遮蔽配置写入（`src/cli/config-writer.ts`）、双语 i18n（`src/cli/args.ts` / `src/cli/i18n.ts`）、`src/cli/peer-oauth.ts`（经宿主 IPC 复用水合与静默续签并区分瞬态网络错）、`status`/`host *`/`client *`/`peer *` 子命令、`setup` 三步向导与角色切换联动（`src/cli/command-setup.ts`）、多 profile 安装与 DSH 自动拉起（`src/cli/bootstrap.ts`）；全部经 IPC 驱动插件进程，CLI 绝不 spawn caddy / cloudflared |
| `gateway-server/` | 独立中继网关与 Web 控制台子包——不进发布包、独立三件套与流水线，细则见 AGENTS.md 硬约束与 `gateway-server/README.md`：虚拟网络管理、五态成员准入（`pending`/`authorized`/`paused`/`mismatch`/`revoked`）、双端口 UDP STUN 协调、零知识 E2EE 中转（网关无私钥只路由密文帧）、PID-1 热更新守护（`gateway-server/src/bootstrap.ts`）与版本检查/校验解包/空闲调度模块（`gateway-server/src/update/archive.ts`、`gateway-server/src/update/version.ts`、`gateway-server/src/update/update-manager.ts`）、Docker 交付 |
| `gateway-server/src/plain-object.ts` | 网关子包内 `isPlainObject` 唯一实现；子包不引用主仓 src，故单独保留一份（护栏 ⑭） |
| `gateway-server/src/http/hostname.ts` | 子包内网/回环主机名判定唯一实现；与主仓对应实现的一致性由 `test/hostname-privacy-parity.test.mjs` 钉住 |
| `gateway-server/src/main.ts`、`gateway-server/src/server.ts`、`gateway-server/src/config.ts`、`gateway-server/src/master-key.ts` | 网关入口、HTTP/WS 服务装配、配置与主密钥管理 |
| `gateway-server/src/http/` | HTTP 路由与鉴权层：`gateway-server/src/http/auth.ts`、`gateway-server/src/http/password-policy.ts`、`gateway-server/src/http/routes-account.ts`、`gateway-server/src/http/routes-admin.ts`、`gateway-server/src/http/routes-networks.ts`、`gateway-server/src/http/routes-relay-control.ts`、`gateway-server/src/http/routes-topology.ts`、`gateway-server/src/http/static-host.ts` |
| `gateway-server/src/store/` | 存储层：`gateway-server/src/store/sqlite-store.ts`、`gateway-server/src/store/pg-store.ts`、`gateway-server/src/store/relay-ledger.ts`、`gateway-server/src/store/advanced-tuning.ts`、`gateway-server/src/store/types.ts` |
| `gateway-server/src/peer-hub/` | 节点枢纽：`gateway-server/src/peer-hub/egress-tag.ts`、`gateway-server/src/peer-hub/hub-relay-quota.ts`、`gateway-server/src/peer-hub/owner-permits.ts`、`gateway-server/src/peer-hub/peer-crypto.ts`、`gateway-server/src/peer-hub/rate-limiter.ts`、`gateway-server/src/peer-hub/relay-authority.ts`、`gateway-server/src/peer-hub/relay-edge.ts`、`gateway-server/src/peer-hub/relay-frame.ts`、`gateway-server/src/peer-hub/relay-ticket.ts`、`gateway-server/src/peer-hub/relay-usage-meter.ts`、`gateway-server/src/peer-hub/udp-stun.ts`、`gateway-server/src/peer-hub/ws-hub.ts` |
| `gateway-server/src/pwa-tunnel/` | 内置证书泛域 PWA 隧道：`gateway-server/src/pwa-tunnel/domain.ts`、`gateway-server/src/pwa-tunnel/grants.ts`、`gateway-server/src/pwa-tunnel/probe.ts`、`gateway-server/src/pwa-tunnel/protocol.ts`、`gateway-server/src/pwa-tunnel/routes.ts`、`gateway-server/src/pwa-tunnel/tunnel-proxy.ts` |
| `gateway-server/src/tls/` | TLS 双协议服务与证书管理：`gateway-server/src/tls/dual-protocol-server.ts`、`gateway-server/src/tls/tls-manager.ts` |
| `gateway-server/src/mail/` | 邮件通知：`gateway-server/src/mail/smtp-client.ts`、`gateway-server/src/mail/templates.ts` |
| `gateway-server/src/web/` | Web 控制台（`gateway-server/src/web/App.tsx`、`gateway-server/src/web/main.tsx` 及组件、i18n、store、样式）；与插件客户端 UI 不同层，仅随网关构建 |
| `pwa/manifest.json`、`pwa/sw.js`、`pwa/inject.js`、`pwa/direct-client.js`、`pwa/offline.html`、`pwa/touch-gestures.js`、`pwa/app.css`、`pwa/icons/` | 壳级 PWA 资产：manifest / service worker / 注入脚本 / 直连客户端（`pwa/direct-client.js` 含 DataChannel 出站背压队列、非幂等请求重放守卫、二进制体快照与取消清理、TURN 感知重连中继回退与信令/ICE/超时可观测性）/ 离线页 / 手势 / 壳级 CSS / 图标（CSS 分工铁律见 AGENTS.md） |
| `test/*.test.cjs` + `test/*.test.mjs` + `test/helpers/*.cjs` + `test/helpers/*.mjs` | 主仓统一 `node:test` 测试集（分层归属与测试规范见 `docs/testing.md`；跨包一致性校验含 `test/peer-edge-relay.test.mjs`、`test/shared-core-parity.test.mjs`、`test/live-region-parity.test.mjs` 与 `test/hostname-privacy-parity.test.mjs`） |
| `scripts/run-tests.mjs` | 自适应并发测试运行器：按 `ZR_TEST_CONCURRENCY`（默认 Windows `CI` 下 `min(availableParallelism(), 2)`、非 Windows `CI` 下 `min(availableParallelism(), 4)`、本地 `min(availableParallelism(), 6)`）、`LPT_PRIORITY_FILES` 长耗时优先调度与 `DEFAULT_TEST_TIMEOUT_MS`（300 秒）单文件超时驱动 `node --test` |
| `scripts/clean-build.mjs` | 跨平台清理 `lib/` 与 `.client-build/`（`pnpm build` 入口步骤，防止本地残留过期编译产物） |
| `scripts/check-orphan-lib.mjs` | 本地死产物门禁：比对 `lib/` 与源码产物，拦截未清理的过期产物（挂 `pnpm verify`） |
| `scripts/check-excuse-comments.mjs` | 注释治理门禁：借口注释、生产站点词（支持仓外词表注入）、死 `eslint-disable`、TS 抑制注释与评审过程噪音棘轮（挂 `pnpm verify`） |
| `scripts/comment-noise-baseline.json` | 生产代码存量工单/评审轮次标注上限基线（只降不升，归零移出） |
| `scripts/sync-doc-version.mjs` | 同步根 `gatewayVersion`、`docs/remote-access*.md` 依赖示例版本与两份 README 的 DSH 支持版本徽章；`--check` 漏同步报错，`npm version` 期间告警网关 tag/提交 |
| `scripts/extract-dsh-host-surface.mjs` | 宿主 UI 表面快照抽取与离线校验（从安装的 app.asar 或仓库快照对照 node_modules） |
| `scripts/verify-pwa-ui.mjs` | 隔离真实 DSH + Playwright 的 PWA UI 契约验证（`pnpm test:pwa-ui`） |
| `scripts/verify-better-sidebar-tarballs.mjs` | 离线维护者脚本：校验 `/tmp/bs-versions/` 历史 tarball 与 better-sidebar 适配器表（不进默认 `npm test`） |
| `scripts/verify-fingerprint-live.mjs` | 活体指纹校验：对真实闭包按插件 registry 层同一路径算分组哈希，DSH 版本适配 PR 用它现场复算 |
| `scripts/build-client.mjs` | client 打包器（内联相对模块 → `__ModuleLoader__.load({id:"dsh-zen-remote"})`） |
| `docs/**` | 深度文档，见 AGENTS.md「深度文档」表 |
