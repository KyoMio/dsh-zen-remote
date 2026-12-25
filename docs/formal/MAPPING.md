# ZR-7 形式化模型 ↔ 源码实现逐条对照（R3 修订版，TLC 基线 `140d7c88` / `bd920bc7` / `dcf64d1d`，子系统 1–4 行号同步至 `dev@3e681f3c`，子系统 5 行号同步至 `feat/workspace-management@dcf64d1d`）

本文记录 `docs/formal/` 下 5 份 TLA+ 规约（`PairingWizardReconnect.tla`、`PluginBridgeRouting.tla`、`GatewayRateLimitAuth.tla`、`OAuthTokenRenewal.tla`、`WorkspaceManagement.tla`）与 `dsh-zen-remote` 源码的逐动作对照、反向变异（able-to-fail）结果、R2 发现与 R3 修复对照，以及模型边界与未建模假设。

- **分支 / 同步基线**：子系统 1–3 行号同步基线 `dev@3e681f3c`（原 TLC 基线 `dev@140d7c88`），子系统 4 行号同步基线 `dev@3e681f3c`（原 TLC 基线 `dev@bd920bc7`），子系统 5（`WorkspaceManagement.tla`）TLC 与行号基线均为 `feat/workspace-management@dcf64d1d`；全部 6 项 TLC 配置已于 `feat/workspace-management@dcf64d1d` 重跑通过（exit 0，0 反例）。
- **工具**：TLC `2.19`（`/opt/homebrew/bin/tlc` + OpenJDK 17）与 `$pstack-statechart`
- **R2 修订说明**：消除 `CompleteProbe` 残留硬编码，并以 `ResolveHttpIsHttps` / `ResolveHttpClientIp` 算子把 Gap #3a/#3b 挂接到 cookie 签发与用户限流路径。
- **R3 修订说明（KMN-22）**：`AuthorizeHttp` 对齐全路由 Bearer 优先且无效/空 Bearer 绝不回退 Cookie（受保护路由 `401`、`/auth/me` 匿名 `200`、`/auth/logout` 仅处理 Bearer 且不清理不匹配 Cookie）；`ResolveHttpIsHttps` / `ResolveHttpClientIp` 对齐 `trustedProxies`（支持 IPv4/IPv6 CIDR、IPv4-mapped IPv6 与 `cloudflare` 关键字展开，HTTP 侧按请求绑定 WeakMap 隔离多实例）；新增显式活跃管理员 `reset_password`（发信、吊销全部 Cookie/Bearer 会话、`otpMintedSession = FALSE`）与已存在管理员 `signup` 拒发（`otpDelivered = FALSE`、`otpSessionsRevoked = FALSE`、`otpMintedSession = FALSE`）两个 OTP 分支，HTTP 鉴权请求与 OTP 请求为互斥请求通道（`HttpAuthCase` 前置 `otpPurpose = "none"`，`OtpCase` 前置 `reqRouteKind = "none"`），`OtpRequest` 为两分支并集；`InvAdminOtpOnlyResetWithoutSession` 同时断言两个管理员分支，取代旧 `InvAdminRefusedAllOtpDelivery`。4 份 TLC 配置全部 exit 0、0 反例（`GatewayRateLimitAuth` 两个配置均为 273 distinct states）。

---

## 一、子系统 1：`PairingWizardReconnect.tla` ↔ 实现

| TLA+ 动作 | 实现位置 | 语义对照与抽象说明 |
|---|---|---|
| `WizardOpenWithoutRestart` | `src/client/wizard/GatewayWizard.tsx:1182-1197`（`initialStep` 决策于 `:1186`）、`src/client-data/wizard.ts:113-115` | 首个 ready 的 `wizardStatus` 直接决定初始步骤并回填配置表单（`initialStep`：mode 非 off 进入 `verify`，否则 `pick`）；重启字段未变化时不触发 reload。 |
| `WizardEditRestartField` | `src/restart-watcher.ts:102-149` (`startRestartWatcher`)、`src/restart-fields.ts:19-35` (`RESTART_FIELDS`)、`src/wizard/verify.ts:42-52,162,189-191` (`verificationFingerprint` 漂移判 `stale`)、`src/index.ts:3474-3491` (`reload` 调 `fiber.restart()` 于 `:3485`) | 配对前或配对后改写重启字段均使 `VerificationSession` 作废（`fingerprint` 漂移 -> `stale`），关闭现有 WS 隧道并停止连接，等待 `fiber.restart()` 完成。 |
| `CompleteRowReload` | `src/index.ts:3474-3491` (`reload` / `fiber.restart()` 于 `:3485`)、`src/client/wizard/GatewayWizard.tsx:1182-1197` | 插件行重启完成且新子网关/状态就绪后，首个 ready `wizardStatus` 回填步骤与配置表单并进入 `verify`/`pick`。 |
| `MintPairingCode` | `src/wizard/verify.ts:130-172` (`createVerificationManager.start`，POST `/lan-gate/pair` 于 `:150`，session/fingerprint 于 `:157-163`)、`src/client/wizard/GatewayWizard.tsx:1570-1619` (`startVerification`)、`src/index.ts:1972-1984` (装配) | 仅在向导就绪且运行时就绪时向网关 `POST /lan-gate/pair` 铸造配对码并绑定配置指纹。 |
| `ClaimPairing` | `src/client-pairing.ts:155-181` (`classifyClaimResponse`)、`lan-gate-server.cjs:1185-1222` (`pairClaim`，`lastWebClaim`/Cookie 于 `:1218-1219`) | 兑换当前代次配对码使 `relayState' = "online"`；`viewState` 不原子更新，保持滞后至下一次 `StatusPollSync`。 |
| `RejectUnauthWsUpgrade` | `lan-gate-server.cjs:4631-4651` (`handleUpgradeRequest` 准入：`isHostedForbiddenPath` 403 于 `:4637-4640`、未认证限流 `overRate` 429 于 `:4643`、未认证 403 于 `:4645`) | 托管入口先拦截 `isHostedForbiddenPath` 返回 `HTTP/1.1 403 Forbidden`；远端未认证请求（`!local && !device`）命中 `overRate(client.ip)` 返回 `HTTP/1.1 429 Too Many Requests`，其余未认证请求（`!local && device === undefined`）直接返回 `HTTP/1.1 403 Forbidden` 并关闭 socket。 |
| `WsUpgradeStart` | `lan-gate-server.cjs:4641-4666` (`admittedRole` 于 `:4658`，`connectUpstream` 于 `:4664`) | 第一阶段准入仅校验 `local` 或 `device` 已认证（与子客户端 `relayState` 解耦），记录 `admittedRole` 并进入 `connectUpstream`。 |
| `WsUpstreamReady` | `lan-gate-server.cjs:4675-4692` (`live !== device \|\| live.role !== admittedRole` 于 `:4682`；注册 socket 于 `:4685`) | 上游连接回调阶段二次核验设备仍有效（防 `RevokeDevice`/set-role 在建连窗口并发落地造成 TOCTOU 漏杀）；通过才注册设备 socket 并桥接。 |
| `RevokeDevice` | `lan-gate-server.cjs:1732-1742` (`revokeDevice`，`delete state.pushSubscriptions[id]` 于 `:1737`、`revokeInstallHandoffsForDevice` 于 `:1738`、`killDeviceSockets` 于 `:1739`、`notifyHostedDirectRevoke` 于 `:1740`)、`:1510-1515` (`killDeviceSockets`)、`src/relay-client.ts:842-869` (`setState`) | 吊销设备立即删除设备记录、清理该设备的 `pushSubscriptions`、吊销关联安装交接（`revokeInstallHandoffsForDevice`）、拆断已开 `open` WS socket，并通过 `notifyHostedDirectRevoke` 通知托管 WebRTC 直连桥吊销；在飞 `upgrading` socket 留待 `WsUpstreamReady` 复检拒止。 |
| `TransportDrop` | `src/relay-client.ts:842-869` (`setState`)、`:1322-1325,1340-1344,1402-1404,1451-1453` (offline 迁移)、`src/client-data/remote-status.ts:452-473` (仅 poll 刷新快照) | 传输断开使 `relayState` 降为 `"offline"`，浏览器 `snapshot.view?.state` 仍暂留旧 `"online"` 至下一次 `StatusPollSync`。 |
| `StatusPollSync` | `src/client-data/remote-status.ts:452-473` (`applyBody`/`refresh`)、`:500-543` (轮询定时器与可见性同步) | `RemoteStatusStore` 轮询同步 `viewState` 至当前 `relayState`（可发生在在线态视图滞后或离线态视图滞后窗口）。 |
| `HintSuppressedWhileOnline` | `src/client-data/remote-status.ts:557-562` (`if (snapshot.view?.state === 'online') return` 于 `:562`) | `viewState === "online"` 时健康链路门控吞掉 hint，不发 `POST /client/network-hint`。 |
| `SendNetworkHint` | `src/client-data/remote-status.ts:557-579` → `src/client-routes.ts:1280-1312` → `src/relay-client.ts:1611-1665` | 仅受 `viewState /= "online"`、在飞槽位与 3s 间隔门控，记录 `lastHintAt` 并发起正交的 `probeHealth()`（可与 `ManualRetry` / `connecting` / `online` 并发交错）。 |
| `CompleteProbe` (`ProbeSucceeds` / `ProbeFails`) | `src/client-routes.ts:1304-1311`、`src/relay-client.ts:1611-1653` (`healthProbeEpoch` / `invalidateHealthProbe` / `probeHealth`)、`:1657-1665` (`networkRestored`)、`:1683,1712` (`credentialsChanged` / `stop` 调 `invalidateHealthProbe`) | `probeHealth()` 在单调递增的 `healthProbeEpoch` 代次内去重并在返回前校验 `healthProbeEpoch === epoch && response.ok`；`credentialsChanged()`（`:1683`）与 `stop()`（`:1712`）调用 `invalidateHealthProbe()` 作废在途探针。仅当 `probeHealth()` 返回 `true` 才调用 `networkRestored()`（仅当 `relayState = "offline"` 且超过 3s 间隔才推进 `connecting`）；失败或代次作废直接返回 `reachable: false`，绝不调用 `networkRestored()`。 |
| `ManualRetry` / `ConnectSucceeds` / `ConnectFails` | `src/client-routes.ts:1234-1279`、`src/relay-client.ts:1322-1325,1402-1404,1455-1458,1598-1603` | 手动重连可与在飞 `hintInFlight` 交错；`reconnect()` 只对 `offline` 生效，成功路径 `setState('online')`（`viewState` 仍由 `StatusPollSync` 异步追平）。 |

- **模型验证结果**：251 distinct states，1265 states generated，深度 15，5 条不变量 + `NoDeadlock` 全通过（0 反例，exit 0）。
- **状态图**：[pairing-wizard-reconnect.mmd](./pairing-wizard-reconnect.mmd)（13 态 / 41 边）。

---

## 二、子系统 2：`PluginBridgeRouting.tla` ↔ 实现

| TLA+ 动作 | 实现位置 | 语义对照与抽象说明 |
|---|---|---|
| `AdapterRegister` | `src/index.ts:789-851` (`resolveAdapterSurfaceDigest`)、`:1015-1058` (`ADAPTERS` 循环；`resolveAdapterSurfaceDigest` 于 `:1043`；`normalizeAdapter` 于 `:1044`；`registerNormalized` 于 `:1049`；`adapters.push` 于 `:1050`)、`src/plugin-adapter-core.ts:173-184,247-274` (`AdapterSurfaceExtractor` / `validateSurfaceExtractor`)、`src/plugin-bridge.ts:466-476` (`registerNormalized`) | 仅当 `registry.get(plugin) === undefined` 时由内置适配器注册 `(v1, d1)`。PR #146/#147/#148 将硬编码表面提取替换为通用 `BridgeAdapter.surfaceExtractor`：宿主经 `validateSurfaceExtractor` 校验后由 `resolveAdapterSurfaceDigest` 读取目标插件入口文件并提取 16 位 hex 表面摘要，供 `normalizeAdapter` 校验未列明版本或 `requiresSurface` 路由（异常或不可识别表面一律 fail-closed）。注：`src/index.ts:1049` 生产接线丢弃返回值，未在运行期保留 `dispose` 句柄；`adapterHandleAlive` 同时建模 `createBridgeRegistry().registerNormalized` 的带身份保护 disposer 语义。 |
| `AdapterYieldsToPlugin` | `src/index.ts:989` (`zenRemote.bridge` -> `registry.register`)、`:1045-1048` (已存在则 warn 并 `continue`) | 若插件已先行通过 `zenRemote.bridge(...)` 登记，适配器主动让位并保留插件条目。 |
| `PluginSelfRegister` | `src/plugin-bridge.ts:454-465` (`register`)、`src/index.ts:989` | 插件自身调用 `zenRemote.bridge(...)` 时无条件覆盖同名适配器条目并更新 `(v2, d2)` 摘要。 |
| `StaleAdapterDispose` | `src/plugin-bridge.ts:460-464,471-475` (`byPlugin.get(...) !== normalized` 引用相等守卫) | 当槽位不再属于适配器（`regOwner /= "adapter"`，含被插件覆盖或插件注销后），旧 disposer 引用相等守卫使其成为安全 no-op。 |
| `ActiveAdapterDispose` / `PluginDispose` | `src/plugin-bridge.ts:460-464,471-475` | 当前持有者注销时清空槽位并回到 `unregistered`。 |
| `HandshakeSync` | `src/plugin-bridge.ts:534-555` (`compareBridges`)、`src/index.ts:2906` (调用点) | 按 `offline → server-too-old → not-on-server → version-mismatch → declaration-mismatch → consent-off → bridged` 裁决，仅名+精确版本+精确摘要+授权全一致才进入 `bridged`。 |
| `HandleVirtualRequest` | `src/plugin-route-intercept.ts:616-650` (`answerUnbridgedSocket`/`answerUnbridged`)、`:1016-1118` (`surrogateHandler` 虚拟 ID 门控与拒止墙)、`:1278-1440` (`surrogateV2Handler`)、`:1969-2010` (`wrappedMatch`)、`:2675-2692` (`wrappedUpgradesGet`)、`src/index.ts:1255-1256,3347` (`collectViaGatewayRefusals` / `collectRefusalTelemetry`) | 已注册路由遇到 `zr~` 虚拟 ID 时，若非 `bridged` 态一律返回统一 `503`（`x-zen-remote: unbridged`），绝不落入本机 `originalHandler`。服务端宿主接线同时通过 `collectViaGatewayRefusals(ADAPTERS)`（`src/index.ts:1255-1256`）将适配器声明的 `viaGatewayRefusals` 注入远程连接拒止墙，并在客户端拦截层通过 `collectRefusalTelemetry(ADAPTERS)`（`src/index.ts:3347`）采集适配器拒止遥测码。 |
| `ServerRefusesBridgedCall` | `src/plugin-tunnel.ts:51-112` (`validatePluginCall`)、`src/plugin-route-intercept.ts:1207-1212,1517-1522,1829-1834` (`x-zen-remote-error` 拒回)、`src/index.ts:3347` (`collectRefusalTelemetry`) | 即使子客户端缓存为 `bridged`，服务端复核（如 `consent-off` / `plugin-mismatch`）仍以 `x-zen-remote-error` 拒回 `503`，不落本机，并按 `refusalTelemetry` 映射记录拒止遥测。 |
| `HandleUnregisteredRoute` | `src/plugin-route-intercept.ts:1969-2010` (`wrappedMatch` 未命中直接返回原 `route`)、`:2675-2692` (`wrappedUpgradesGet` 未命中直接返回原 `entry`) | **未注册边界如实声明**：当插件从未注册或已注销（`regOwner = "none"` / `bridgeState = "unregistered"`）时，拦截包装器原样返回宿主原路由，透传至 `originalHandler`（而非返回 503）。 |
| `HandleLocalRequest` | `src/plugin-route-intercept.ts:1018-1029` (`surrogateHandler` passthrough)、`:1591-1620` (`adapterSurrogateHandler` passthrough) | 不含 `zr~` 虚拟 ID 的本机请求直接透传本机原处理器。 |

- **模型验证结果**：94 distinct states，925 states generated，深度 6，4 条不变量 + `NoDeadlock` 全通过（0 反例，exit 0）。
- **状态图**：[plugin-bridge-routing.mmd](./plugin-bridge-routing.mmd)（9 态 / 30 边）。

---

## 三、子系统 3：`GatewayRateLimitAuth.tla` ↔ 实现

| TLA+ 动作 / 算子 | 实现位置 | 语义对照与抽象说明 |
|---|---|---|
| `ResolvePreAuthIp` / `WsConnectUntrusted` / `WsConnectTrustedProxy` | `gateway-server/src/peer-hub/ws-hub.ts:359-371` (`resolvePreAuthClientIp`)、`:527` (`parseTrustedProxyCidrs` 实例级解析)、`:603-604` (`attach` upgrade)、`:729-766` (`setupConnection` 预认证槽位/上限) | `trustedProxies` 经 `parseTrustedProxyCidrs` 支持精确 IP、IPv4/IPv6 CIDR、IPv4-mapped IPv6 与 `cloudflare` 关键字展开，按 hub 实例持有；`socketIp` 未命中时无视伪造 `x-real-ip`/`x-forwarded-for`/`cf-connecting-ip` 归入 `"direct"` 桶；命中时只采纳合法 `x-real-ip` 分桶；超 per-IP 或全局上限均以 WS `1013` 拒连。 |
| `WsReleasePreAuth` | `gateway-server/src/peer-hub/ws-hub.ts:759-766` (`releaseIdlePreAuth`，调用点 `:787,816,861`)、`:769-774` (`acquireInFlightAuth`，调用点 `:815`)、`:775-782` (`releaseInFlightAuth`，调用点 `:829` 认证完成/失败后的 `finally`) | `ws-hub.ts` 分两段占用预认证配额：空闲预认证占用由 `releaseIdlePreAuth` 在认证开始时（`:816`，紧接 `:815` 的 `acquireInFlightAuth`）、超时（`:787`）或关闭（`:861`）时释放；异步认证期间改由在途槽位占用，`acquireInFlightAuth` 于 `:815` 获取，`releaseInFlightAuth` 于 `:829` 释放。TLA+ 模型将空闲与在途预认证占用折叠为单一受 `MaxPreAuthPerIp` / `MaxPreAuthGlobal` 约束的预认证槽位，并在认证结束、超时或关闭时由 `WsReleasePreAuth` 释放。 |
| `AuthorizeHttp` / `ResolveHttpIsHttps` / `ResolveHttpClientIp` / `HttpAuthRequest` | `gateway-server/src/http/auth.ts:476-538` (`parseIpBytes`/`parseCidr`/`ipInCidr`，含 IPv4 `%zone` 拒绝、畸形 IPv6 `%zone`/括号拒绝与 IPv4-mapped CIDR)、`:540-622` (`expandTrustedProxyEntries`/`parseTrustedProxyCidrs`/`resolveTrustedProxyCidrs`（`:591-593` 仅为 `parseTrustedProxyCidrs` 的导出别名）/`bindRequestTrustedProxies`/`configureTrustedProxies`/`resetTrustedProxies`/`isTrustedProxyIp`)、`:624-655` (`normalizeForwardedIp`/`requestIsHttps`)、`:688-704` (`requireUser`)、`:723-763` (`readBearerToken`/`hasBearerAuthorization`/`requireAdmin`)、`:809-835` (`currentSessionTokenHash`/`requestClientIp`)、`:1418-1449` (`handleLogout`/`handleMe`)；`gateway-server/src/server.ts:116,177-179,305,357` (`trustedProxies` 选项、`isBearerApi`、`parseTrustedProxyCidrs(options.trustedProxies)` 与逐请求 `bindRequestTrustedProxies`)；`gateway-server/src/main.ts:140,243,319` (实例级 `parseTrustedProxyCidrs(config.trustedProxies)`、`onUnhandledUpgrade` 入口 `bindRequestTrustedProxies`、向 HTTP 组装传入 `trustedProxies`)；`gateway-server/src/config.ts:47,277-280,317`；`gateway-server/src/http/routes-account.ts:74-89`；`gateway-server/src/http/routes-networks.ts:108-134`；`gateway-server/src/http/routes-admin.ts:1089-1103` | admin 与受保护 user 全部 `/api/v1/` 路由统一 Bearer 优先：有效 Bearer 解析为 `api_admin`（admin API Key）或 `bearer_user`（会话令牌）；空 Bearer（`hasBearerAuthorization` 为真且 `readBearerToken` 为 `null`）与非空无效 Bearer（`hasBearerAuthorization` 为真且 `readBearerToken` 非空但在管理员 API Key / 用户会话校验中未命中）在受保护路由均直接 `401` 绝不回退 Cookie；无 Bearer 才回落 Cookie。`/auth/me` 在无效/空 Bearer 下返回匿名 `200`（含公开策略，不回退 Cookie）；`/auth/logout` 下，仅非空 Bearer 会调用 `deleteSession(hashToken(bearer))`，空 Bearer 不删会话，两者均绝不清理或删除不匹配的 Cookie（仅当 Cookie token 与 Bearer token 相等时才清理 Cookie）。`requestIsHttps` 保留直连 TLS 判定，仅当 socket 对端命中当前请求绑定的可信代理列表（WeakMap 优先，未绑定 standalone 请求回落进程级配置）时才采信 `x-forwarded-proto` 首跳 `https`；`requestClientIp` 对未信任 socket 忽略全部转发头，对可信代理按 `cf-connecting-ip` → `x-real-ip` → `x-forwarded-for` 首跳取首个合法 IP（IPv4 `%zone`、畸形 IPv6 `%zone`/未配对括号等非法值跳过并回落下一头），否则回落 socket 地址。`startGateway`（`main.ts:140`）调用 `parseTrustedProxyCidrs(config.trustedProxies)`，`server.ts:305` 与 `ws-hub.ts:527` 分别调用 `parseTrustedProxyCidrs(options.trustedProxies)`；同一实例列表分别在 HTTP（`server.ts:357` 逐请求绑定）、PWA WS upgrade（`main.ts:243` `onUnhandledUpgrade` 入口绑定）与 Peer WS（`ws-hub.ts` 实例自有列表匹配）生效，全程不调用进程级 `configureTrustedProxies`。`resolveTrustedProxyCidrs` 仅是 `auth.ts:591-593` 中 `parseTrustedProxyCidrs` 的导出别名，当前启动路径未调用它；`configureTrustedProxies` / `resetTrustedProxies` 仍导出，仅供 standalone helper 调用者/测试使用。`server.ts` 的 Bearer CSRF 豁免匹配大小写不敏感的 `Bearer` 前缀（后接空白或行尾）并覆盖 `/api/v1/`。 |
| `OtpRequest` (`OtpCase("signup", "admin")` / `OtpCase("reset_password", "admin")`) | `gateway-server/src/http/auth.ts:1091-1178` (`issueAndSendOtp`，`deliver` 参数于 `:1098`、`!deliver` 早退于 `:1126-1129`)、`:1455-1494` (`handleSendOtp`，`signup` 分支按 `existing === null` 传 `deliver` 于 `:1479`，`reset_password` 分支按 `existing !== null && existing.active` 传 `deliver` 于 `:1488`)、`:1500-1534` (`handleResetPassword`，`updateUserPassword` 不传 `keepTokenHash` 于 `:1529`) | `OtpRequest == OtpCase("signup", "admin") \/ OtpCase("reset_password", "admin")`，与 `HttpAuthCase` 互斥（`HttpAuthCase` 前置 `otpPurpose = "none"`，`OtpCase` 前置 `reqRouteKind = "none"`）。活跃 admin 的 `reset_password` 正常发信（`otpDelivered = TRUE`），验证码核销后 `updateUserPassword` 不传 `keepTokenHash` 立即吊销该用户全部 Cookie 与 Bearer 会话（`otpSessionsRevoked = TRUE`），且整个流程绝不签发会话 Cookie（`otpMintedSession = FALSE`）。已存在 admin 的 `signup` 因 `existing !== null` 传入 `deliver = FALSE`（`:1479`），模型断言 `otpDelivered = FALSE`、`otpSessionsRevoked = FALSE`、`otpMintedSession = FALSE`；`InvAdminOtpOnlyResetWithoutSession` 同时覆盖两个 admin 分支。 |

- **通过配置验证结果（`GatewayRateLimitAuth.cfg`）**：273 distinct states，1727 states generated，深度 5，13 条不变量 + `NoDeadlock` 全通过（0 反例，exit 0）。
- **发现探针配置验证结果（`GatewayRateLimitAuth-finding.cfg`）**：273 distinct states，1727 states generated，深度 5，16 条不变量 + `NoDeadlock` 全通过（0 反例，exit 0）。
- **状态图**：[gateway-rate-limit-auth.mmd](./gateway-rate-limit-auth.mmd)（17 态 / 35 边，3 个正交区域：WS 限流、HTTP 鉴权、Admin OTP；statechart 报告记录 TLC 273 states / 1583 steps，195 步留在同一图状态内未绘制；WS 单槽占用标签按剩余槽位 `preAuthDirect > 0` 判定，不依赖 `WsReleasePreAuth` 已重置的 `wsReqFromTrusted`）。

---

## 三之二、子系统 4：`OAuthTokenRenewal.tla` ↔ 实现

| TLA+ 动作 | 实现位置 | 语义对照与抽象说明 |
|---|---|---|
| `AccessExpires` | `src/peer/pairing-oauth.ts:805-809` (`#needsRefresh`) | 访问令牌进入提前续签窗口（`earlyExpiry`）或已过期，或重启水合后即处于过期状态。 |
| `UseAccessToken` | 网关业务接口校验与消费访问令牌（对应 `serverAccessConsumed` 标志） | 仅业务接口真实使用新代次访问令牌时置位 `serverAccessConsumed`；客户端本地落盘（`PersistSuccessReply`）不视为服务端消费。 |
| `StartRefresh` / `JoinInFlight` | `src/peer/pairing-oauth.ts:165` (`#refreshInFlight`)、`:1129-1190` (`#refreshFlow`)、`src/index.ts:273-298,1106` (`acquireSharedPairingClient` 按 `stateFile` 引用计数共享单例) | 并发调用方共享同一在飞 `#refreshInFlight` Promise，最多发出 1 条刷新请求（`inFlightRequests <= 1`），后续调用方排队挂载而非并发轮转。 |
| `ServerRotateRefresh` / `ServerRefreshSameGen` / `ServerGraceRetry` | 网关 OAuth 刷新接口契约（30s 未消费宽限窗） | 有效 refresh token 轮转至下一代并打开 30s 未消费宽限窗；响应丢失后在宽限窗内且新 access token 未被业务消费前，重放旧 refresh token 幂等返回当前代次。 |
| `ServerReplayOldRefresh` / `ServerRejectExpiredOldRefresh` / `ServerRefuseRevokedFamily` / `LeewayExpire` / `AccountSecurityEvent` | 网关 OAuth 重放检测与授权族吊销契约 | 宽限窗关闭或新 access token 已被消费后重放历史 refresh token 触发整族复用吊销（`revoked`），安全事件触发 `revoked_security`，已吊销家族对后续刷新一律返回终态错误。 |
| `ServerTransientFailure` / `GatewayOutage` / `GatewayRecover` / `LoseReply` / `RequestDropped` | `src/peer/pairing-oauth.ts:811-815` (`#isTerminalRefreshError`)、`:1033-1127` (`#doRefresh`) | `5xx`/`429`/网络超时或丢包视为瞬态故障：不清空已存凭据、不吊销授权族，进入退避等待。 |
| `PersistSuccessReply` / `PersistFailure` / `SwapMemoryFromDisk` | `src/peer/pairing-oauth.ts:215-228` (`#safeSaveStorage`)、`:1033-1127` (`#doRefresh`)、`src/state-store.ts:844-846` (`writePairingOAuth` 原子写盘) | 严格先落盘再切内存（`InvPersistBeforeSwap`）：原子写盘成功后才切换内存令牌并唤醒等待方；磁盘写入失败（如 `EIO`/`EACCES`）则丢弃本次响应并保留旧盘/旧内存凭据退避重试。 |
| `ClientReceivesTerminalReply` / `ClientReceivesStaleTerminalReply` | `src/peer/pairing-oauth.ts:308-338` (`#clearStorageIfMatchesSnapshot`)、`:821-837` (`#expireFlow`)、`src/state-store.ts:866-874` (`clearPairingOAuthIfMatches`) | 终态错误停止重试并清空内存凭据；磁盘仅在当前快照仍与发起刷新时的快照一致时条件清除，防止跨账号切换或外部写入后的新凭据被过期终态响应误删（`InvExternalWriteSurvivesStaleTerminal`）。 |
| `ClientReceivesTransientReply` / `BackoffRetry` | `src/peer/pairing-oauth.ts:898-907` (`#scheduleBackoff`)、`src/client/wizard/PeerOAuthPairing.tsx`（瞬态保盘重试） | 瞬态错误保留凭据并按有界指数退避调度重试。 |
| `ExplicitCancel` | `src/peer/pairing-oauth.ts:230-243` (`#safeClearStorage`)、`:1421-1501` (`cancel`) | 显式登出/取消立即清空内存与磁盘凭据并终止在飞刷新。 |
| `ExternalWriteOrAccountSwitch` / `ClientRestart` | `src/peer/pairing-oauth.ts:518-579` (`#syncFromStorage`)、`src/state-store.ts:840-842` (`readPairingOAuth`)、`src/cli/peer-oauth.ts`（IPC 水合复用） | 外部写入/切号推进磁盘代次；进程重启丢弃易失在飞态并从磁盘精确水合内存快照（`InvRestartHydratesFromDisk`）。 |

- **模型验证结果（`OAuthTokenRenewal.cfg`，TLC 实测基线 `dev@bd920bc7`，源码行号同步至 `dev@3e681f3c`）**：17,536 distinct states，138,847 states generated，深度 22，12 条不变量 + `TypeOK` 全通过（0 反例，exit 0，13 个关键动作覆盖数均 > 0）。

---

## 三之三、子系统 5：`WorkspaceManagement.tla` ↔ 实现

| TLA+ 动作 | 实现位置（`feat/workspace-management@dcf64d1d`） | 语义对照与抽象说明 |
|---|---|---|
| `HostSessionToggle` | `src/relay-workspace.ts:1152-1231`（会话活跃状态读取）、`src/relay-workspace.ts:478-480` (`isSessionActive`) | 工作区存在且管理可用、删除确认弹窗空闲时，宿主会话可在 `"idle"` 与 `"active"` 间切换。 |
| `HostDisableManage` | `src/relay-workspace.ts:546-550` (`policy.allow !== true` -> `403 forbidden-method`)、`src/relay-server.ts:1254-1259,1311-1318` (实时读取 `allowRemoteWorkspaceManage` 并动态计算 `capabilities`) | 宿主热关闭 `allowRemoteWorkspaceManage` 后，`hostAccess` 迁至 `"disabled"`；后续写请求在入口即返回 `403 forbidden-method`，不触碰注册表或 `shareStore`。 |
| `HostRevokeDevice` | `src/relay-server.ts:1267-1275` (`handleRelay` 校验密钥与角色 -> `401 relay-unauthorized`)、`src/client-routes.ts:1772-1779` (离线 `409 remote-offline` / 无能力 `403 remote-unsupported`) | 吊销设备配对后，`hostAccess` 迁至 `"revoked"`；后续中继写请求在鉴权门禁返回 `401`，零写入。 |
| `ClientRefreshCapability` | `src/relay-client.ts:1169-1267` (`refreshInfo` 按 `canonicalJson` 比对更新 `capabilities`/`hostPlatform`/`hostHome`)、`src/client/workspace-manage/RemoteWorkspaceModals.tsx:239-248,511-528` (`wasManageableRef` 翻转触发 `abortInFlightNetwork`、`setDeletePhase(prev === 'deleting' ? 'confirm' : prev)` 与 `setCapabilityDropped(true)`) | 闲置或弹窗打开期间刷新感知失能，立即中止在途请求（使旧响应落入 `staleRespPending`）、将 `deleting` 退回 `confirm` 并锁定弹窗控件。 |
| `ClientShowWorkspace` | `src/merge-streams.ts:391-405` (`forwardVisible` 将工作区登记进 `shown`) | 仅在客户端已连接且允许展示时才把工作区写入 `shown`；未经过此步的隐藏缓存项保持 `wsShown = FALSE`。 |
| `HostExternalRemove` | `src/relay-workspace.ts:1130-1248`（他端或本机删除工作区） | 宿主空闲工作区被外部删除，置 `wsOnHost = FALSE`、`hostSharesPresent = FALSE` 并清空先前请求结果（供 `ClientFollowRemove` 与 `404` 路径复现）。 |
| `ClientFollowRemove` | `src/merge-streams.ts:202-211` (`emitRemove` 仅对 `shown.get(id) !== undefined` 递增 `removedWorkspaceEpochs`)、`:743-810` (`case 'remove'` 清理 `sessionHome`/`closedAt`/`remoteArchived`/`remotePinned`/`hiddenSessions`)、`src/intercept.ts:4703-4797` (`purgeRemovedWorkspaceSessions` 清理 `attachedChildrenByParent`/`activeRemoteFollows`/`knownVirtualSessionsByServer`/`remoteSessionCwds`/`closedSessions`/`lastFollowedSession`/`historyCache.deleteSessionFamily`/`workspaceSessionRemovalSinks`)、`src/client/workspace-manage/RemoteWorkspaceModals.tsx:566-569` (编辑弹窗 `workspace === undefined` 时 `closeModal()`) | 单工作区 `remove` 级联清空全部客户端跟踪映射（`clientMapsDirty' = FALSE`），仅在 `wsShown = TRUE` 时递增 `removedEpoch`；若编辑弹窗曾看到该工作区，则立即中止在途请求并关闭弹窗。 |
| `OpenEditModal` / `OpenDeleteModal` / `UserCloseModal` | `src/client/workspace-manage/RemoteWorkspaceModals.tsx:250-302,675-678` (`closeModal` / `openRequest` 递增 `requestSeqRef` 并调 `abortInFlightNetwork()`；`modalCloseDisabled = controlsLocked && !capabilityDropped`) | 单一 `request` 槽位同一时刻仅打开一种弹窗；关闭弹窗递增代次并中止在途请求（使旧请求转入 `staleRespPending`），重置 `capabilityDropped`。`awaiting_remove` 阶段仅在 `capabilityDropped = TRUE` 时解锁允许用户关闭（置 `lastCloseReason' = "none"`，不伪造 `"delete_done"`）。 |
| `ClientSubmitEdit` (`Clean` / `UntrustedEnv`) | `src/client-data/workspace-manage.ts:139-150` (`computeEditDiff`)、`src/client/workspace-manage/RemoteWorkspaceModals.tsx:752-780` (`handleEditSubmit` 远端模式不传 `defaultEnvironmentId`) | 覆盖客户端正常请求与伪造/过期 `clientEnvArg = "untrusted"` 两种线上载荷。 |
| `HostAndClientEdit` (`EditSucceeds` / `EditFoldersFailPartial`) | `src/relay-workspace.ts:831-1122` (`withWorkspaceLock`、`hostResolvedEnvId = existingWorkspace.defaultEnvironmentId` 于 `:875-877`、`workspace/rename` 于 `:912-917`、`workspace/updateEnvironment` 于 `:1052-1057` 返回 `{ ok: false, renamed, foldersUpdated: false, error: { ..., invalidPaths } }`)、`src/client-data/workspace-manage.ts:152-171` (`applyWorkspaceEditFailure` 推进 `baselineTitle`) | 入口校验 `hostAccess`（`403`/`401`）与工作区存在性（`404`）；始终由 `workspaceId` 反查 `defaultEnvironmentId`（忽略 `clientEnvArg`）。阶段 1 改名成功后即使阶段 2 目录更新失败也返回 `edit_partial` 并推进 `baselineTitle' = "new"`，二次重试仅发 `updateEnvironment`，绝不重复 `rename`（`renameCount <= 1`）。 |
| `ClientSubmitDelete` / `HostAndClientDelete` | `src/client/workspace-manage/RemoteWorkspaceModals.tsx:803-842` (`setDeletePhase('deleting')` -> `'awaiting-follow-remove'`)、`src/relay-workspace.ts:1124-1263` (`openLiveWorkspaceTracker`、循环校验 `session/list` + `checkSessionActivity`/`session/state`、活跃返回 `409 workspace/sessions-active` 零写入、空闲后执行 `workspace/delete` 并逐个调 `options.store.unshare(sessionId, 'manual')`) | 入口校验 `hostAccess`（`403`/`401`）与存在性（`404`）；活跃会话检查原子阻断删除且不改动注册表与 `shareStore`；空闲删除完成后清理宿主分享并让弹窗保持 `awaiting_remove`，不提前关闭。 |
| `ClientCloseAfterDeleteFollow` | `src/client/workspace-manage/RemoteWorkspaceModals.tsx:574-579` (`!workspacePresent` 时 `closeModal()`) | 仅在客户端投影移除该工作区后关闭删除弹窗，避免关闭瞬间残留幽灵行。 |
| `DiscardStaleResponse` | `src/client/workspace-manage/RemoteWorkspaceModals.tsx:783,818` (`actionSeq !== actionSeqRef.current \|\| reqSeq !== requestSeqRef.current \|\| controller?.signal.aborted` 丢弃晚到响应) | 已被中止、关闭、消失或失能锁定的旧请求响应到达后直接丢弃，不修改任何弹窗或草稿状态（`staleApplied = FALSE`）。 |
| `QuiescentDone` | — | 终态（工作区已删且客户端已移除，或宿主已禁/吊销且客户端已同步）自环，避免 `CHECK_DEADLOCK TRUE` 误报合法终态。 |

- **模型验证结果（`WorkspaceManagement.cfg`，TLC 基线 `feat/workspace-management@dcf64d1d`）**：375 distinct states，1,412 states generated，深度 14，10 条领域不变量 + `TypeOK` + `NoDeadlock` 全通过（0 反例，exit 0；全部 17 个关键动作分支均有 > 0 覆盖，含 `EditFirstTrySucceeds`、`EditRetryAfterPartialSucceeds`、`EditReopenSucceeds`、`EditFoldersFailPartial` 与 `UserCloseAwaitingAfterDrop`）。
- **状态图**：[workspace-management.mmd](./workspace-management.mmd)（17 态 / 42 边，3 个正交区域：`宿主权限与工作区`、`弹窗操作状态机`、`客户端投影与缓存`；报告见 [workspace-management-statechart-report.md](./workspace-management-statechart-report.md)，记录 TLC 375 states / 1,153 steps，90 步留在同一图状态内未绘制，视图隐藏 165 步：`ClientRefreshCapability` 未锁定分支、`DiscardStaleResponse`、`QuiescentDone`）。

---

## 四、R2 开源发现与 R3 修复对照（全部关闭，模型未弱化）

R2 的 `GatewayRateLimitAuth-finding.cfg` 曾捕获 3 处开源代码行为差异；KMN-22 在代码与模型中同步修复并重新验证：

1. **Finding #1（`InvAllRoutesBearerOverridesCookie` 已成立）**
   - **R2 现象**：仅 `requireAdmin` 校验 `Authorization: Bearer`；非 admin 路由只读 Cookie，同时携带 Bearer 与 Cookie 时会忽略 Bearer。
   - **R3 修复**：`requireUser`、`requireAdmin`、`currentSessionTokenHash`、`handleLogout`、`handleMe` 全部按 `hasBearerAuthorization` + `readBearerToken` 优先 Bearer；空/无效 Bearer 绝不回退 Cookie：受保护路由 `401`、`/auth/me` 匿名 `200`、`/auth/logout` 幂等 `200` 且仅处理 Bearer。`server.ts` Bearer CSRF 豁免扩至 `/api/v1/` 并匹配 `/^Bearer(?:\s|$)/i`。新增 `InvProtectedRoutesRejectInvalidBearer`、`InvAuthMeInvalidBearerAnonymous`、`InvLogoutMismatchedCookiePreserved`、`InvLogoutCookieClearOnlyNoBearerOrMatch`、`InvLogoutNoBearerClearsCookie`、`InvLogoutNeverDeletesCookieSessionWithBearer`、`InvLogoutBearerDeleteOnlyNonEmpty` 与 `InvInvalidBearerNeverFallsBackToCookie`。
2. **Finding #2（`InvAdminOtpOnlyResetWithoutSession` 已成立）**
   - **R2 现象**：原不变量 `InvAdminRefusedAllOtpDelivery` 要求 admin 一律不发信，但活跃 admin 的 `reset_password` 实际会发信并改密（且不发会话 Cookie）。
   - **R3 修复**：按真实产品语义显式建模两个 admin OTP 分支：活跃 admin `reset_password`（`otpDelivered = TRUE`、`otpSessionsRevoked = TRUE`、`otpMintedSession = FALSE`）与已存在 admin `signup` 拒发（`otpDelivered = FALSE`、`otpSessionsRevoked = FALSE`、`otpMintedSession = FALSE`），并把 HTTP 鉴权请求与 OTP 请求设为互斥通道以保持状态空间 `< 500`；`InvAdminOtpOnlyResetWithoutSession` 同时断言两个分支。回归测试 `gateway-server/test/auth-proxy-trust.test.mjs:846-890` 验证活跃 admin `reset_password` 发信、全部 Cookie/Bearer 会话吊销且响应无 `Set-Cookie`；已存在用户（含 admin）`signup` 的 `deliver = FALSE` 由 `gateway-server/src/http/auth.ts:1473-1484` 实现，并由 `gateway-server/test/auth-smtp.test.mjs:718-765` 对已存在用户的防枚举分支覆盖（该测试夹具为普通用户，未单独以 admin 角色断言 `signup` 拒发）。
3. **Finding #3 / Gap #3a/#3b（`InvHttpProxyTrustConsistent` 已成立）**
   - **R2 现象**：`requestIsHttps` 无条件信任 `X-Forwarded-Proto: https`；`requestClientIp` 始终返回 socket 地址，忽略 `trustedProxies`。
   - **R3 修复**：`auth.ts` 新增 `parseIpBytes` / `parseCidr` / `ipInCidr` / `CLOUDFLARE_IPS` / `TRUSTED_PROXY_KEYWORD_CLOUDFLARE` / `expandTrustedProxyEntries` / `parseTrustedProxyCidrs` / `resolveTrustedProxyCidrs`（`:591-593` 仅为 `parseTrustedProxyCidrs` 的导出别名）/ `bindRequestTrustedProxies` / `configureTrustedProxies` / `resetTrustedProxies` / `isTrustedProxyIp`；`requestIsHttps` 与 `requestClientIp` 优先读取按 `IncomingMessage` 绑定的 per-instance 可信代理列表（未绑定 standalone 调用才回落进程级配置）。`startGateway`（`main.ts:140`）与 `server.ts:305`、`ws-hub.ts:527` 均直接调用 `parseTrustedProxyCidrs` 解析每实例 trusted proxy CIDR（`main.ts` 用 `config.trustedProxies`，`server.ts` / `ws-hub.ts` 用 `options.trustedProxies`），其中 HTTP（`server.ts:357`）与 PWA WS upgrade（`main.ts:243` 的 `onUnhandledUpgrade`）通过 `bindRequestTrustedProxies`（WeakMap）逐请求绑定解析后的列表，而 Peer WS（`ws-hub.ts:527, 603`）将 `this.trustedProxies` 存在 hub 实例上并直接传给 `resolvePreAuthClientIp(req, this.trustedProxies)`；`resolveTrustedProxyCidrs` 仅为导出别名，当前启动路径未调用；全程不调用进程级 `configureTrustedProxies`，`configureTrustedProxies` / `resetTrustedProxies` 仅保留导出给 standalone helper 调用者与测试。IPv4 `%zone`、空/非法 IPv6 `%zone` 与未配对 IPv6 括号输入均被拒绝，IPv4-mapped IPv6 CIDR（`::ffff:a.b.c.d/N`）按 `N-96` 归一为 IPv4 前缀。

---

## 五、反向变异验证（Able-to-Fail）

子系统 1/2 的 8 项变异与 R2 相同（模型未改动）。子系统 3 的变异按 R3 更新后的模型重新实测，全部 exit 12：

| 编号 | 破坏的真实守卫 / 逻辑 | 捕获不变量 | TLC 结果 |
|---|---|---|---|
| **Mut1A** | `CompleteProbe` 仅删除 `ok /\` 守卫（失败分支误走重连） | `InvProbeFailNeverAutoReconnects` | exit 12（48 distinct states） |
| **Mut1B** | `SendNetworkHint` 去掉 `/\ viewState /= "online"` 门控 | `InvHintGatedByOnlineView` | exit 12（25 distinct states） |
| **Mut1C** | `MintPairingCode` 允许在 `reloading` 态直接铸码 | `InvPairingCodeOnlyAfterReload` | exit 12（6 distinct states） |
| **Mut1D** | `WsUpstreamReady` 去掉 `/\ paired` 二次核验（TOCTOU 漏放已吊销连接） | `InvUnauthWsUpgradeRejected` | exit 12（41 distinct states） |
| **Mut2A** | `ComputeBridge` 对 `bad_digest` 误放行 `"bridged"` | `InvBridgedRequiresExactTriplet` | exit 12（16 distinct states） |
| **Mut2B** | `HandleVirtualRequest` 非 `bridged` 态回落 `local_handler` | `InvNonBridgedVirtualAlways503` | exit 12（18 distinct states） |
| **Mut2C** | `AdapterYieldsToPlugin` 反向覆盖插件自声明 | `InvPluginSelfDeclOverridesAdapter` | exit 12（20 distinct states） |
| **Mut2D** | `StaleAdapterDispose` 去掉引用相等守卫并清空槽位 | `InvPluginSelfDeclOverridesAdapter` | exit 12（34 distinct states） |
| **Mut3A** | `ResolvePreAuthIp` 去掉 `fromTrusted` 检查直接采信伪造头 | `InvTrustedProxyHeaderGate` | exit 12（2 distinct states） |
| **Mut3B** | `WsConnect` 去掉 `bucketCount >= MaxPreAuthPerIp` 检查 | `TypeOK`（TLC 首报；该反例 `preAuthDirect = 2` 同时违反 `InvPreAuthLimitsBounded`） | exit 12（17 distinct states） |
| **Mut3C** | `AuthorizeHttp` 在 admin `bad_key` 时回退 `hasCookie` | `InvAdminBearerNeverFallsBackToCookie` | exit 12（6 distinct states） |
| **Mut3D** | `OtpCase` 允许 `reset_password` 也签发会话 | `InvAdminNeverIssuedOtpSession`（TLC 首报；该反例同时违反 `InvAdminOtpOnlyResetWithoutSession`） | exit 12（16 distinct states） |
| **Mut3E** | `ResolveHttpIsHttps` 去掉 `fromTrusted` 检查 | `InvHttpProxyTrustConsistent` | exit 12（6 distinct states） |
| **Mut3F** | `ResolveHttpClientIp` 恒返回 `"socket"` 忽略可信代理 | `InvHttpProxyTrustConsistent` | exit 12（7 distinct states） |
| **Mut3G** | `AuthorizeHttp` 在 user `valid_key` 时回落 `cookie_user` | `InvAllRoutesBearerOverridesCookie` | exit 12（7 distinct states） |
| **Mut3H** | `LogoutClearsCookie` 对任意 Bearer 都清理 Cookie | `InvLogoutMismatchedCookiePreserved` | exit 12（12 distinct states） |
| **Mut3I** | `AuthorizeHttp` 在 user `empty_bearer` 时回落 `cookie_user` | `InvProtectedRoutesRejectInvalidBearer` | exit 12（10 distinct states） |
| **Mut3J** | `OtpCase` 对 admin `signup` 置 `otpDelivered = TRUE`（模型变异） | `InvAdminOtpOnlyResetWithoutSession` | exit 12（15 distinct states） |
| **Mut5A** | `HostAndClientEdit` 重试忽略 `baselineTitle` 无条件重跑 `rename`（反例 State 7 `renameCount = 2`） | `InvEditRetryNeverRepeatsRename` | exit 12（386 generated / 165 distinct states） |
| **Mut5B** | `HostAndClientDelete` 跳过 `wsSession = "active"` 检查 | `InvActiveSessionBlocksDelete` | exit 12（234 generated / 110 distinct states） |
| **Mut5C** | `ClientFollowRemove` 在 `~wsShown` 时仍递增 `removedEpoch` | `InvHiddenRemoveNeverBumpsEpoch` | exit 12（18 generated / 15 distinct states） |
| **Mut5D** | `HostAndClientEdit` 跳过 `hostAccess = "disabled"` 守卫 | `InvRevokedOrDisabledBlocksWrite` | exit 12（147 generated / 76 distinct states） |
| **Mut5E** | `DiscardStaleResponse` 违规应用晚到响应（`staleApplied' = TRUE`） | `InvStaleResponseDiscarded` | exit 12（273 generated / 123 distinct states） |
| **Mut5F** | `HostAndClientEdit` 在 `clientEnvArg = "untrusted"` 时采信客户端 `environmentId` | `InvHostResolvesEnvironment` | exit 12（113 generated / 62 distinct states） |
| **Mut5G** | `HostAndClientDelete` 在 `clientHasWs = TRUE` 时立即关闭删除弹窗 | `InvNoGhostRowAfterDeleteClose` | exit 12（122 generated / 66 distinct states） |
| **Mut5H** | `ClientFollowRemove` 跳过 `clientMapsDirty` 级联清理 | `InvDeletePurgesClientMaps` | exit 12（18 generated / 15 distinct states） |
| **Mut5I** | `ClientFollowRemove` 在工作区消失后仍保留编辑弹窗开启 | `InvDisappearAbortsAndCloses` | exit 12（98 generated / 55 distinct states） |

---

## 六、未建模项与假设边界（如实声明）

1. **有界模型参数**：子系统 1 重启代次限定为 `{0, 1}`；子系统 2 仅建模单个代表性插件及离散化服务端握手结果；子系统 3 取 `MaxPreAuthPerIp = 1, MaxPreAuthGlobal = 2`（控制全图 `< 500` 态以渲染完整状态图，当前 273 态）；子系统 4（`OAuthTokenRenewal.cfg`）取 `MaxGen = 2, MaxCallers = 2, MaxBackoff = 2, MaxGeneration = 4`（`CHECK_DEADLOCK FALSE`，17,536 distinct states）。
2. **HTTP 动作抽象**：`ResolveHttpIsHttps` / `ResolveHttpClientIp` 将 `cf-connecting-ip` → `x-real-ip` → `x-forwarded-for` 的优先级链折叠为 `httpHasForwardedIp` 布尔输入，并显式保留 `httpHasXfpHttps`；`InvHttpProxyTrustConsistent` 以 `(httpSurface /= "none") => (httpIsHttps = (httpFromTrusted /\ httpHasXfpHttps))` 与 `(httpSurface = "ratelimit_user") => (httpClientIp = IF (httpFromTrusted /\ httpHasForwardedIp) THEN "real_ip" ELSE "socket")` 同时约束信任与头有效性。`HttpAuthRequest` 精确枚举 `HttpAuthCase(routeKind, bearerKind, hasCookie, cookieMatchesBearer, surface, fromTrusted, hasXfp, hasRealIp)` 的 10 个组合（`GatewayRateLimitAuth.tla:261-271`）：`("admin", "valid_key", TRUE, FALSE, "bearer_api", TRUE, TRUE, FALSE)`、`("admin", "bad_key", TRUE, FALSE, "bearer_api", FALSE, TRUE, FALSE)`、`("user", "valid_key", TRUE, FALSE, "ratelimit_user", TRUE, TRUE, TRUE)`、`("user", "valid_key", TRUE, FALSE, "ratelimit_user", TRUE, FALSE, FALSE)`、`("user", "bad_key", TRUE, FALSE, "ratelimit_user", FALSE, TRUE, TRUE)`、`("user", "empty_bearer", TRUE, FALSE, "ratelimit_user", FALSE, TRUE, TRUE)`、`("me", "bad_key", TRUE, FALSE, "auth_me", FALSE, TRUE, FALSE)`、`("logout", "valid_key", TRUE, FALSE, "auth_logout", FALSE, FALSE, FALSE)`、`("logout", "empty_bearer", TRUE, FALSE, "auth_logout", FALSE, FALSE, FALSE)`、`("logout", "none", TRUE, FALSE, "auth_logout", FALSE, FALSE, FALSE)`。这 10 个样本全部 `hasCookie = TRUE` 且 `cookieMatchesBearer = FALSE`；模型未覆盖的组合（如 admin `empty_bearer`、`/auth/me` `empty_bearer`、logout `cookieMatchesBearer = TRUE`）由 `gateway-server/test/auth-proxy-trust.test.mjs` 回归测试覆盖（admin `empty_bearer` 于 `:594-601`、`/auth/me` `empty_bearer` 于 `:503-524`、logout 匹配 Bearer+Cookie 于 `:639-652`），而非由 TLC 覆盖。直连 TLS 标记（`TLSSocket` / `socket.encrypted` / `ZR_NATIVE_TLS_SYMBOL`）在模型外恒为真，模型只覆盖代理头信任门控；代表性回归用例（Bearer 优先/空 Bearer fail-closed、代理信任头、WeakMap/PWA upgrade 每实例隔离、IPv4-mapped CIDR 解析）由 `gateway-server/test/auth-proxy-trust.test.mjs` 覆盖，有效 admin API Key 与普通用户 Cookie 共存由 `gateway-server/test/rest-api.test.mjs:1835-1842` 覆盖；这些测试不是对全部参数组合的穷举验证。为把状态空间控制在 `< 500` 态并渲染完整状态图，模型将 HTTP 鉴权请求与 HTTP OTP 请求建模为互斥请求通道（`HttpAuthCase` 前置 `otpPurpose = "none"`，`OtpCase` 前置 `reqRouteKind = "none"`）；真实网关的并发请求交错未建模。
3. **OTP 范围**：子系统 3 显式建模活跃管理员 `reset_password`（发信、吊销全部会话、不发会话 Cookie）与已存在管理员 `signup` 拒发（不发信、不吊销、不发会话 Cookie；OTP 区 3 态）；普通用户 `signup` 会话签发分支未纳入本模型以控制状态数，由 `gateway-server/test/auth-smtp.test.mjs:691-716` 覆盖；活跃 admin `reset_password` 由 `gateway-server/test/auth-proxy-trust.test.mjs:846-890` 覆盖；已存在用户 `signup` 不重发信分支由 `gateway-server/test/auth-smtp.test.mjs:718-765` 覆盖（夹具为普通用户，未单独以 admin 角色断言 `signup` 拒发）。
4. **定时器与退避抖动**：`T43` 指数退避、`NETWORK_HINT_MIN_GAP_MS = 3000` 与 `SlidingWindowRateLimiter` 时间窗未展开为连续时钟。
5. **多节点并发与 `PeerRateLimiter`**：`RelayPool` 多服务端实例折叠为单实例；`gateway-server/src/peer-hub/rate-limiter.ts` 为已建立会话后的 DATA/控制帧令牌桶与 5s 遥测滑窗限速器，正交于建连前预认证与 HTTP 鉴权状态机，未纳入本模型。
6. **子系统 4 OAuth 抽象边界**：连续时钟（access token 提前续签阈值、30s 宽限窗计时、指数退避抖动）离散化为 `AccessExpires`、`LeewayExpire` 与 `BackoffRetry`；多进程并发写盘折叠为单调递增的 `diskGeneration` 与 `ExternalWriteOrAccountSwitch`；实际网关 HTTP 往返与多账号明细折叠为单授权族代次状态机。
7. **PR #101 / #143 / #150–#158 新增或重写的并发状态机（未纳入现有 4 份 TLA+ 规约）**：以下近期演进的子系统不在 `PairingWizardReconnect.tla`、`PluginBridgeRouting.tla`、`GatewayRateLimitAuth.tla` 或 `OAuthTokenRenewal.tla` 的建模范围内，目前由单元测试、集成测试与架构护栏覆盖：
   - **Peer UDP 打洞管理器与 STUN 刷新**（PR #153/#155/#156/#157/#158）：`src/peer/punch.ts`（`PeerPunchManager` UDP socket 所有权与故障恢复、网卡/丢包/空闲触发 STUN 刷新、迟到反射端点重置打洞窗口、`startAfterMs` 对齐及有界端口预测喷射）与 `src/peer/engine.ts`（中继保持定时器去重与阶段诊断）。
   - **托管 WebRTC 直连桥**（PR #150/#151/#152/#158）：`src/hosted-pwa/direct-bridge.ts` 与 `pwa/direct-client.js`（自适应 ICE 收集截止、收集完成后候选排空防抖、桌面侧会话上限与客户端恢复状态机）。
   - **双栈 UDP STUN 与静态 TURN 配置**（PR #154）：`gateway-server/src/peer-hub/udp-stun.ts`、`gateway-server/src/config.ts` 与 `gateway-server/src/pwa-tunnel/routes.ts`（IPv4/IPv6 双栈 UDP STUN、STUN 主机回退及静态 TURN 凭据下发）。
   - **Web Push SSRF 校验与订阅续订流程**（PR #101/#143）：`lan-gate-server.cjs`（Web Push 端点与 DNS 解析 IP 的 SSRF 校验及异步订阅竞态防护）、`dsh-push.mjs`、`pwa/inject.js` 与 `pwa/sw.js`（VAPID 密钥变更感知重同步与订阅续订队列/代次控制）。
8. **子系统 5（`WorkspaceManagement.tla`）未建模边界（如实声明）**：
   - **入口鉴权与在途配置热切换窗口**：`src/relay-workspace.ts:546-550` 在请求入口检查 `policy.allow`；若请求通过入口校验后 `allowRemoteWorkspaceManage` 才热翻转为 `false`，当前请求仍可能完成，下一请求立即返回 `403 forbidden-method`，且客户端 `refreshInfo()` 感知后立即锁定弹窗。
   - **React 提交微任务与兜底超时**：`RemoteWorkspaceModals.tsx:566-569` 的消失关窗 `useEffect` 在 React commit 微任务运行（渲染层 `:1035` 已同帧卸载编辑表单）；`RemoteWorkspaceModals.tsx:580-584` 的 `deleteFollowTimeoutMs`（默认 `3000ms`）兜底防卡死定时器未建模为连续时钟；模型将 `check-resources` 与 `edit_save` 的中止路径合并为 `inFlight = "edit_save"`。
   - **单工作区抽象与单调失能**：模型覆盖单个代表性工作区、单弹窗槽位、单调 `hostAccess`（`"ok" -> "disabled" | "revoked"`）与有界 `removedEpoch \in {0, 1}`，未展开 `workspace/create` 自动创建空会话、`src/remote-fs.ts` 文件系统路径/白名单校验、多客户端并发以及 `eventRemovalSinks`（注：`eventRemovalSinks` 仅在整机移除 `purgeRemovedServer` `:4701` 触发，单工作区移除走 `workspaceSessionRemovalSinks` `:4795`）。
   - **运行态 `src/relay-workspace.ts:1249` `waitForRemove(500)`**：宿主删除后的 500ms 等待窗口折叠为 `HostAndClientDelete` 内的 `unshare` 清理步骤；实际实现中若 follow 流卡顿超过 500ms 仍会继续执行 `unshare` 并返回 `200`。
   - **全量 6 项 TLC 配置重跑记录（`feat/workspace-management@dcf64d1d`）**：`WorkspaceManagement.cfg`（1,412 generated / 375 distinct / depth 14，审计修正 `renameCount'` 冲突与 `capabilityDropped` 解锁关窗后重跑）、`PairingWizardReconnect.cfg`（1,265 / 251 / 15）、`PluginBridgeRouting.cfg`（925 / 94 / 6）、`GatewayRateLimitAuth.cfg`（1,727 / 273 / 5）、`GatewayRateLimitAuth-finding.cfg`（1,727 / 273 / 5）、`OAuthTokenRenewal.cfg`（138,847 / 17,536 / 22），均 exit 0、0 反例。
