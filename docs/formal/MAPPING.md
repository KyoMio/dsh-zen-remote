# ZR-7 形式化模型 ↔ 源码实现逐条对照（R3 修订版，Sync 基线 `dev@140d7c88` + KMN-22）

本文记录 `docs/formal/` 下 3 份 TLA+ 规约与 `dsh-zen-remote` 源码的逐动作对照、反向变异（able-to-fail）结果、R2 发现与 R3 修复对照，以及模型边界与未建模假设。

- **分支 / 同步基线**：`dev@140d7c88`（KMN-22 开源网关鉴权与代理信任对齐改动后的工作树行号）
- **工具**：TLC `2.19`（`/opt/homebrew/bin/tlc` + OpenJDK 17）与 `$pstack-statechart`
- **R2 修订说明**：消除 `CompleteProbe` 残留硬编码，并以 `ResolveHttpIsHttps` / `ResolveHttpClientIp` 算子把 Gap #3a/#3b 挂接到 cookie 签发与用户限流路径。
- **R3 修订说明（KMN-22）**：`AuthorizeHttp` 对齐全路由 Bearer 优先且无效/空 Bearer 绝不回退 Cookie（受保护路由 `401`、`/auth/me` 匿名 `200`、`/auth/logout` 仅处理 Bearer 且不清理不匹配 Cookie）；`ResolveHttpIsHttps` / `ResolveHttpClientIp` 对齐 `trustedProxies`（支持 IPv4/IPv6 CIDR、IPv4-mapped IPv6 与 `cloudflare` 关键字展开，HTTP 侧按请求绑定 WeakMap 隔离多实例）；新增显式活跃管理员 `reset_password`（发信、吊销全部 Cookie/Bearer 会话、`otpMintedSession = FALSE`）与已存在管理员 `signup` 拒发（`otpDelivered = FALSE`、`otpSessionsRevoked = FALSE`、`otpMintedSession = FALSE`）两个 OTP 分支，HTTP 鉴权请求与 OTP 请求为互斥请求通道（`HttpAuthCase` 前置 `otpPurpose = "none"`，`OtpCase` 前置 `reqRouteKind = "none"`），`OtpRequest` 为两分支并集；`InvAdminOtpOnlyResetWithoutSession` 同时断言两个管理员分支，取代旧 `InvAdminRefusedAllOtpDelivery`。4 份 TLC 配置全部 exit 0、0 反例（`GatewayRateLimitAuth` 两个配置均为 273 distinct states）。

---

## 一、子系统 1：`PairingWizardReconnect.tla` ↔ 实现

| TLA+ 动作 | 实现位置 | 语义对照与抽象说明 |
|---|---|---|
| `WizardOpenWithoutRestart` | `src/client/wizard/GatewayWizard.tsx:1127-1146`、`src/client-data/wizard.ts:112-114` | 首个 ready 的 `wizardStatus` 直接决定初始步骤并回填配置表单（`initialStep`：mode 非 off 进入 `verify`，否则 `pick`）；重启字段未变化时不触发 reload。 |
| `WizardEditRestartField` | `src/restart-watcher.ts:83-129` (`startRestartWatcher`)、`src/restart-fields.ts:19-35` (`RESTART_FIELDS`)、`src/wizard/verify.ts:42-51,162,189-191` (`verificationFingerprint` 漂移判 `stale`)、`src/index.ts:2925-2947` (`reload` 调 `fiber.restart()`) | 配对前或配对后改写重启字段均使 `VerificationSession` 作废（`fingerprint` 漂移 -> `stale`），关闭现有 WS 隧道并停止连接，等待 `fiber.restart()` 完成。 |
| `CompleteRowReload` | `src/index.ts:2925-2942` (`reload` / `fiber.restart()` 于 `:2936`)、`src/client/wizard/GatewayWizard.tsx:1127-1146` | 插件行重启完成且新子网关/状态就绪后，首个 ready `wizardStatus` 回填步骤与配置表单并进入 `verify`/`pick`。 |
| `MintPairingCode` | `src/wizard/verify.ts:130-172` (`createVerificationManager.start`，POST `/lan-gate/pair` 于 `:150`，session/fingerprint 于 `:157-163`)、`src/client/wizard/GatewayWizard.tsx:1518-1567` (`startVerification`)、`src/index.ts:1432-1444` (装配) | 仅在向导就绪且运行时就绪时向网关 `POST /lan-gate/pair` 铸造配对码并绑定配置指纹。 |
| `ClaimPairing` | `src/client-pairing.ts:155-181` (`classifyClaimResponse`)、`lib/lan-gate-server.cjs:778-811` (`pairClaim`)、`:803-806` (`lastWebClaim`/Cookie)、`:2511-2512` (路由分发) | 兑换当前代次配对码使 `relayState' = "online"`；`viewState` 不原子更新，保持滞后至下一次 `StatusPollSync`。 |
| `RejectUnauthWsUpgrade` | `lib/lan-gate-server.cjs:2599-2613` (`handleUpgradeRequest` 准入，未认证 403 于 `:2613`) | 远端未认证请求（`!local && device === undefined`）直接返回 `HTTP/1.1 403 Forbidden` 并关闭 socket。 |
| `WsUpgradeStart` | `lib/lan-gate-server.cjs:2609-2634` | 第一阶段准入仅校验 `local` 或 `device` 已认证（与子客户端 `relayState` 解耦），记录 `admittedRole` 并进入 `connectUpstream`。 |
| `WsUpstreamReady` | `lib/lan-gate-server.cjs:2643-2656` (`live !== device \|\| live.role !== admittedRole` 于 `:2649-2650`；注册 socket 于 `:2653`) | 上游连接回调阶段二次核验设备仍有效（防 `RevokeDevice`/set-role 在建连窗口并发落地造成 TOCTOU 漏杀）；通过才注册设备 socket 并桥接。 |
| `RevokeDevice` | `lib/lan-gate-server.cjs:1206-1216` (`revokeDevice`，`killDeviceSockets` 于 `:1213`)、`:985-990` (`killDeviceSockets`)、`src/relay-client.ts:842-869` (`setState`) | 吊销设备立即拆断已开 `open` WS socket 并重置设备记录；在飞 `upgrading` socket 留待 `WsUpstreamReady` 复检拒止。 |
| `TransportDrop` | `src/relay-client.ts:842-869` (`setState`)、`:1322-1325,1340-1343,1402-1404,1451-1453` (offline 迁移)、`src/client-data/remote-status.ts:415-436` (仅 poll 刷新快照) | 传输断开使 `relayState` 降为 `"offline"`，浏览器 `snapshot.view?.state` 仍暂留旧 `"online"` 至下一次 `StatusPollSync`。 |
| `StatusPollSync` | `src/client-data/remote-status.ts:415-436` (`refresh`/`applyBody`)、`:463-506` (轮询定时器与可见性同步) | `RemoteStatusStore` 轮询同步 `viewState` 至当前 `relayState`（可发生在在线态视图滞后或离线态视图滞后窗口）。 |
| `HintSuppressedWhileOnline` | `src/client-data/remote-status.ts:520-525` (`if (snapshot.view?.state === 'online') return` 于 `:525`) | `viewState === "online"` 时健康链路门控吞掉 hint，不发 `POST /client/network-hint`。 |
| `SendNetworkHint` | `src/client-data/remote-status.ts:520-542` → `src/client-routes.ts:1260-1291` → `src/relay-client.ts:1611-1658` | 仅受 `viewState /= "online"`、在飞槽位与 3s 间隔门控，记录 `lastHintAt` 并发起正交的 `probeHealth()`（可与 `ManualRetry` / `connecting` / `online` 并发交错）。 |
| `CompleteProbe` (`ProbeSucceeds` / `ProbeFails`) | `src/client-routes.ts:1284-1290`、`src/relay-client.ts:1611-1646` (`probeHealth`)、`:1650-1658` (`networkRestored`) | `probeHealth()` 返回 `true` 才调用 `networkRestored()`（仅当 `relayState = "offline"` 且超过 3s 间隔才推进 `connecting`）；失败直接返回 `reachable: false`，绝不调用 `networkRestored()`。 |
| `ManualRetry` / `ConnectSucceeds` / `ConnectFails` | `src/client-routes.ts:1214-1258`、`src/relay-client.ts:1322-1325,1402-1404,1455-1458,1598-1603` | 手动重连可与在飞 `hintInFlight` 交错；`reconnect()` 只对 `offline` 生效，成功路径 `setState('online')`（`viewState` 仍由 `StatusPollSync` 异步追平）。 |

- **模型验证结果**：251 distinct states，1265 states generated，深度 15，5 条不变量 + `NoDeadlock` 全通过（0 反例，exit 0）。
- **状态图**：[pairing-wizard-reconnect.mmd](./pairing-wizard-reconnect.mmd)（13 态 / 41 边）。

---

## 二、子系统 2：`PluginBridgeRouting.tla` ↔ 实现

| TLA+ 动作 | 实现位置 | 语义对照与抽象说明 |
|---|---|---|
| `AdapterRegister` | `src/index.ts:820-875` (`ADAPTERS` 循环；`normalizeAdapter` 于 `:868`；`registerNormalized` 于 `:873`；`adapters.push` 于 `:874`)、`src/plugin-bridge.ts:466-476` (`registerNormalized`) | 仅当 `registry.get(plugin) === undefined` 时由内置适配器注册 `(v1, d1)`。注：`src/index.ts:873` 生产接线丢弃返回值，未在运行期保留 `dispose` 句柄；`adapterHandleAlive` 同时建模 `createBridgeRegistry().registerNormalized` 的带身份保护 disposer 语义。 |
| `AdapterYieldsToPlugin` | `src/index.ts:791` (`zenRemote.bridge` -> `registry.register`)、`:869-872` (已存在则 warn 并 `continue`) | 若插件已先行通过 `zenRemote.bridge(...)` 登记，适配器主动让位并保留插件条目。 |
| `PluginSelfRegister` | `src/plugin-bridge.ts:454-465` (`register`)、`src/index.ts:791` | 插件自身调用 `zenRemote.bridge(...)` 时无条件覆盖同名适配器条目并更新 `(v2, d2)` 摘要。 |
| `StaleAdapterDispose` | `src/plugin-bridge.ts:460-464,471-475` (`byPlugin.get(...) !== normalized` 引用相等守卫) | 当槽位不再属于适配器（`regOwner /= "adapter"`，含被插件覆盖或插件注销后），旧 disposer 引用相等守卫使其成为安全 no-op。 |
| `ActiveAdapterDispose` / `PluginDispose` | `src/plugin-bridge.ts:460-464,471-475` | 当前持有者注销时清空槽位并回到 `unregistered`。 |
| `HandshakeSync` | `src/plugin-bridge.ts:534-555` (`compareBridges`)、`src/index.ts:2359` (调用点) | 按 `offline → server-too-old → not-on-server → version-mismatch → declaration-mismatch → consent-off → bridged` 裁决，仅名+精确版本+精确摘要+授权全一致才进入 `bridged`。 |
| `HandleVirtualRequest` | `src/plugin-route-intercept.ts:616-650` (`answerUnbridgedSocket`/`answerUnbridged`)、`:1016-1118` (`surrogateHandler` 虚拟 ID 门控与拒止墙)、`:1278-1440` (`surrogateV2Handler`)、`:1969-2010` (`wrappedMatch`)、`:2675-2692` (`wrappedUpgradesGet`) | 已注册路由遇到 `zr~` 虚拟 ID 时，若非 `bridged` 态一律返回统一 `503`（`x-zen-remote: unbridged`），绝不落入本机 `originalHandler`。 |
| `ServerRefusesBridgedCall` | `src/plugin-tunnel.ts:51-112` (`validatePluginCall`)、`src/plugin-route-intercept.ts:1207-1212,1517-1522,1829-1834` (`x-zen-remote-error` 拒回) | 即使子客户端缓存为 `bridged`，服务端复核（如 `consent-off` / `plugin-mismatch`）仍以 `x-zen-remote-error` 拒回 `503`，不落本机。 |
| `HandleUnregisteredRoute` | `src/plugin-route-intercept.ts:1969-2010` (`wrappedMatch` 未命中直接返回原 `route`)、`:2675-2692` (`wrappedUpgradesGet` 未命中直接返回原 `entry`) | **未注册边界如实声明**：当插件从未注册或已注销（`regOwner = "none"` / `bridgeState = "unregistered"`）时，拦截包装器原样返回宿主原路由，透传至 `originalHandler`（而非返回 503）。 |
| `HandleLocalRequest` | `src/plugin-route-intercept.ts:1018-1029` (`surrogateHandler` passthrough)、`:1602-1620` (`adapterSurrogateHandler` passthrough) | 不含 `zr~` 虚拟 ID 的本机请求直接透传本机原处理器。 |

- **模型验证结果**：94 distinct states，925 states generated，深度 6，4 条不变量 + `NoDeadlock` 全通过（0 反例，exit 0）。
- **状态图**：[plugin-bridge-routing.mmd](./plugin-bridge-routing.mmd)（9 态 / 30 边）。

---

## 三、子系统 3：`GatewayRateLimitAuth.tla` ↔ 实现

| TLA+ 动作 / 算子 | 实现位置 | 语义对照与抽象说明 |
|---|---|---|
| `ResolvePreAuthIp` / `WsConnectUntrusted` / `WsConnectTrustedProxy` | `gateway-server/src/peer-hub/ws-hub.ts:345-357` (`resolvePreAuthClientIp`)、`:513` (`parseTrustedProxyCidrs` 实例级解析)、`:589-590` (`attach` upgrade)、`:715-752` (`setupConnection` 预认证槽位/上限) | `trustedProxies` 经 `parseTrustedProxyCidrs` 支持精确 IP、IPv4/IPv6 CIDR、IPv4-mapped IPv6 与 `cloudflare` 关键字展开，按 hub 实例持有；`socketIp` 未命中时无视伪造 `x-real-ip`/`x-forwarded-for`/`cf-connecting-ip` 归入 `"direct"` 桶；命中时只采纳合法 `x-real-ip` 分桶；超 per-IP 或全局上限均以 WS `1013` 拒连。 |
| `WsReleasePreAuth` | `gateway-server/src/peer-hub/ws-hub.ts:745-752` (`releaseIdlePreAuth`，调用点 `:773,802,847`)、`:755-760` (`acquireInFlightAuth`，调用点 `:801`)、`:761-768` (`releaseInFlightAuth`，调用点 `:815` 认证完成/失败后的 `finally`) | `ws-hub.ts` 分两段占用预认证配额：空闲预认证占用由 `releaseIdlePreAuth` 在认证开始时（`:802`，紧接 `:801` 的 `acquireInFlightAuth`）、超时（`:773`）或关闭（`:847`）时释放；异步认证期间改由在途槽位占用，`acquireInFlightAuth` 于 `:801` 获取，`releaseInFlightAuth` 于 `:815` 释放。TLA+ 模型将空闲与在途预认证占用折叠为单一受 `MaxPreAuthPerIp` / `MaxPreAuthGlobal` 约束的预认证槽位，并在认证结束、超时或关闭时由 `WsReleasePreAuth` 释放。 |
| `AuthorizeHttp` / `ResolveHttpIsHttps` / `ResolveHttpClientIp` / `HttpAuthRequest` | `gateway-server/src/http/auth.ts:454-516` (`parseIpBytes`/`parseCidr`/`ipInCidr`，含 IPv4 `%zone` 拒绝、畸形 IPv6 `%zone`/括号拒绝与 IPv4-mapped CIDR)、`:518-600` (`expandTrustedProxyEntries`/`parseTrustedProxyCidrs`/`resolveTrustedProxyCidrs`（`:569-571` 仅为 `parseTrustedProxyCidrs` 的导出别名）/`bindRequestTrustedProxies`/`configureTrustedProxies`/`resetTrustedProxies`/`isTrustedProxyIp`)、`:602-633` (`normalizeForwardedIp`/`requestIsHttps`)、`:666-682` (`requireUser`)、`:701-741` (`readBearerToken`/`hasBearerAuthorization`/`requireAdmin`)、`:787-813` (`currentSessionTokenHash`/`requestClientIp`)、`:1396-1427` (`handleLogout`/`handleMe`)；`gateway-server/src/server.ts:111,172-174,298,350` (`trustedProxies` 选项、`isBearerApi`、`parseTrustedProxyCidrs(options.trustedProxies)` 与逐请求 `bindRequestTrustedProxies`)；`gateway-server/src/main.ts:140,243,316` (实例级 `parseTrustedProxyCidrs(config.trustedProxies)`、`onUnhandledUpgrade` 入口 `bindRequestTrustedProxies`、向 HTTP 组装传入 `trustedProxies`)；`gateway-server/src/config.ts:39,81-85,115`；`gateway-server/src/http/routes-account.ts:74-88`；`gateway-server/src/http/routes-networks.ts:107-133`；`gateway-server/src/http/routes-admin.ts:1013-1027` | admin 与受保护 user 全部 `/api/v1/` 路由统一 Bearer 优先：有效 Bearer 解析为 `api_admin`（admin API Key）或 `bearer_user`（会话令牌）；空 Bearer（`hasBearerAuthorization` 为真且 `readBearerToken` 为 `null`）与非空无效 Bearer（`hasBearerAuthorization` 为真且 `readBearerToken` 非空但在管理员 API Key / 用户会话校验中未命中）在受保护路由均直接 `401` 绝不回退 Cookie；无 Bearer 才回落 Cookie。`/auth/me` 在无效/空 Bearer 下返回匿名 `200`（含公开策略，不回退 Cookie）；`/auth/logout` 下，仅非空 Bearer 会调用 `deleteSession(hashToken(bearer))`，空 Bearer 不删会话，两者均绝不清理或删除不匹配的 Cookie（仅当 Cookie token 与 Bearer token 相等时才清理 Cookie）。`requestIsHttps` 保留直连 TLS 判定，仅当 socket 对端命中当前请求绑定的可信代理列表（WeakMap 优先，未绑定 standalone 请求回落进程级配置）时才采信 `x-forwarded-proto` 首跳 `https`；`requestClientIp` 对未信任 socket 忽略全部转发头，对可信代理按 `cf-connecting-ip` → `x-real-ip` → `x-forwarded-for` 首跳取首个合法 IP（IPv4 `%zone`、畸形 IPv6 `%zone`/未配对括号等非法值跳过并回落下一头），否则回落 socket 地址。`startGateway`（`main.ts:140`）调用 `parseTrustedProxyCidrs(config.trustedProxies)`，`server.ts:298` 与 `ws-hub.ts:513` 分别调用 `parseTrustedProxyCidrs(options.trustedProxies)`；同一实例列表分别在 HTTP（`server.ts:350` 逐请求绑定）、PWA WS upgrade（`main.ts:243` `onUnhandledUpgrade` 入口绑定）与 Peer WS（`ws-hub.ts` 实例自有列表匹配）生效，全程不调用进程级 `configureTrustedProxies`。`resolveTrustedProxyCidrs` 仅是 `auth.ts:569-571` 中 `parseTrustedProxyCidrs` 的导出别名，当前启动路径未调用它；`configureTrustedProxies` / `resetTrustedProxies` 仍导出，仅供 standalone helper 调用者/测试使用。`server.ts` 的 Bearer CSRF 豁免匹配大小写不敏感的 `Bearer` 前缀（后接空白或行尾）并覆盖 `/api/v1/`。 |
| `OtpRequest` (`OtpCase("signup", "admin")` / `OtpCase("reset_password", "admin")`) | `gateway-server/src/http/auth.ts:1069-1156` (`issueAndSendOtp`，`deliver` 参数于 `:1076`、`!deliver` 早退于 `:1104-1107`)、`:1433-1472` (`handleSendOtp`，`signup` 分支按 `existing === null` 传 `deliver` 于 `:1457`，`reset_password` 分支按 `existing !== null && existing.active` 传 `deliver` 于 `:1466`)、`:1478-1512` (`handleResetPassword`，`updateUserPassword` 不传 `keepTokenHash` 于 `:1507`) | `OtpRequest == OtpCase("signup", "admin") \/ OtpCase("reset_password", "admin")`，与 `HttpAuthCase` 互斥（`HttpAuthCase` 前置 `otpPurpose = "none"`，`OtpCase` 前置 `reqRouteKind = "none"`）。活跃 admin 的 `reset_password` 正常发信（`otpDelivered = TRUE`），验证码核销后 `updateUserPassword` 不传 `keepTokenHash` 立即吊销该用户全部 Cookie 与 Bearer 会话（`otpSessionsRevoked = TRUE`），且整个流程绝不签发会话 Cookie（`otpMintedSession = FALSE`）。已存在 admin 的 `signup` 因 `existing !== null` 传入 `deliver = FALSE`（`:1457`），模型断言 `otpDelivered = FALSE`、`otpSessionsRevoked = FALSE`、`otpMintedSession = FALSE`；`InvAdminOtpOnlyResetWithoutSession` 同时覆盖两个 admin 分支。 |

- **通过配置验证结果（`GatewayRateLimitAuth.cfg`）**：273 distinct states，1727 states generated，深度 5，13 条不变量 + `NoDeadlock` 全通过（0 反例，exit 0）。
- **发现探针配置验证结果（`GatewayRateLimitAuth-finding.cfg`）**：273 distinct states，1727 states generated，深度 5，16 条不变量 + `NoDeadlock` 全通过（0 反例，exit 0）。
- **状态图**：[gateway-rate-limit-auth.mmd](./gateway-rate-limit-auth.mmd)（17 态 / 35 边，3 个正交区域：WS 限流、HTTP 鉴权、Admin OTP；statechart 报告记录 TLC 273 states / 1583 steps，195 步留在同一图状态内未绘制；WS 单槽占用标签按剩余槽位 `preAuthDirect > 0` 判定，不依赖 `WsReleasePreAuth` 已重置的 `wsReqFromTrusted`）。

---

## 四、R2 开源发现与 R3 修复对照（全部关闭，模型未弱化）

R2 的 `GatewayRateLimitAuth-finding.cfg` 曾捕获 3 处开源代码行为差异；KMN-22 在代码与模型中同步修复并重新验证：

1. **Finding #1（`InvAllRoutesBearerOverridesCookie` 已成立）**
   - **R2 现象**：仅 `requireAdmin` 校验 `Authorization: Bearer`；非 admin 路由只读 Cookie，同时携带 Bearer 与 Cookie 时会忽略 Bearer。
   - **R3 修复**：`requireUser`、`requireAdmin`、`currentSessionTokenHash`、`handleLogout`、`handleMe` 全部按 `hasBearerAuthorization` + `readBearerToken` 优先 Bearer；空/无效 Bearer 绝不回退 Cookie：受保护路由 `401`、`/auth/me` 匿名 `200`、`/auth/logout` 幂等 `200` 且仅处理 Bearer。`server.ts` Bearer CSRF 豁免扩至 `/api/v1/` 并匹配 `/^Bearer(?:\s|$)/i`。新增 `InvProtectedRoutesRejectInvalidBearer`、`InvAuthMeInvalidBearerAnonymous`、`InvLogoutMismatchedCookiePreserved`、`InvLogoutCookieClearOnlyNoBearerOrMatch`、`InvLogoutNoBearerClearsCookie`、`InvLogoutNeverDeletesCookieSessionWithBearer`、`InvLogoutBearerDeleteOnlyNonEmpty` 与 `InvInvalidBearerNeverFallsBackToCookie`。
2. **Finding #2（`InvAdminOtpOnlyResetWithoutSession` 已成立）**
   - **R2 现象**：原不变量 `InvAdminRefusedAllOtpDelivery` 要求 admin 一律不发信，但活跃 admin 的 `reset_password` 实际会发信并改密（且不发会话 Cookie）。
   - **R3 修复**：按真实产品语义显式建模两个 admin OTP 分支：活跃 admin `reset_password`（`otpDelivered = TRUE`、`otpSessionsRevoked = TRUE`、`otpMintedSession = FALSE`）与已存在 admin `signup` 拒发（`otpDelivered = FALSE`、`otpSessionsRevoked = FALSE`、`otpMintedSession = FALSE`），并把 HTTP 鉴权请求与 OTP 请求设为互斥通道以保持状态空间 `< 500`；`InvAdminOtpOnlyResetWithoutSession` 同时断言两个分支。回归测试 `gateway-server/test/auth-proxy-trust.test.mjs:846-890` 验证活跃 admin `reset_password` 发信、全部 Cookie/Bearer 会话吊销且响应无 `Set-Cookie`；已存在用户（含 admin）`signup` 的 `deliver = FALSE` 由 `gateway-server/src/http/auth.ts:1451-1461` 实现，并由 `gateway-server/test/auth-smtp.test.mjs:718-765` 对已存在用户的防枚举分支覆盖（该测试夹具为普通用户，未单独以 admin 角色断言 `signup` 拒发）。
3. **Finding #3 / Gap #3a/#3b（`InvHttpProxyTrustConsistent` 已成立）**
   - **R2 现象**：`requestIsHttps` 无条件信任 `X-Forwarded-Proto: https`；`requestClientIp` 始终返回 socket 地址，忽略 `trustedProxies`。
   - **R3 修复**：`auth.ts` 新增 `parseIpBytes` / `parseCidr` / `ipInCidr` / `CLOUDFLARE_IPS` / `TRUSTED_PROXY_KEYWORD_CLOUDFLARE` / `expandTrustedProxyEntries` / `parseTrustedProxyCidrs` / `resolveTrustedProxyCidrs`（`:569-571` 仅为 `parseTrustedProxyCidrs` 的导出别名）/ `bindRequestTrustedProxies` / `configureTrustedProxies` / `resetTrustedProxies` / `isTrustedProxyIp`；`requestIsHttps` 与 `requestClientIp` 优先读取按 `IncomingMessage` 绑定的 per-instance 可信代理列表（未绑定 standalone 调用才回落进程级配置）。`startGateway`（`main.ts:140`）与 `server.ts:298`、`ws-hub.ts:513` 均直接调用 `parseTrustedProxyCidrs` 解析每实例 trusted proxy CIDR（`main.ts` 用 `config.trustedProxies`，`server.ts` / `ws-hub.ts` 用 `options.trustedProxies`），其中 HTTP（`server.ts:350`）与 PWA WS upgrade（`main.ts:243` 的 `onUnhandledUpgrade`）通过 `bindRequestTrustedProxies`（WeakMap）逐请求绑定解析后的列表，而 Peer WS（`ws-hub.ts:513, 589`）将 `this.trustedProxies` 存在 hub 实例上并直接传给 `resolvePreAuthClientIp(req, this.trustedProxies)`；`resolveTrustedProxyCidrs` 仅为导出别名，当前启动路径未调用；全程不调用进程级 `configureTrustedProxies`，`configureTrustedProxies` / `resetTrustedProxies` 仅保留导出给 standalone helper 调用者与测试。IPv4 `%zone`、空/非法 IPv6 `%zone` 与未配对 IPv6 括号输入均被拒绝，IPv4-mapped IPv6 CIDR（`::ffff:a.b.c.d/N`）按 `N-96` 归一为 IPv4 前缀。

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

---

## 六、未建模项与假设边界（如实声明）

1. **有界模型参数**：子系统 1 重启代次限定为 `{0, 1}`；子系统 2 仅建模单个代表性插件及离散化服务端握手结果；子系统 3 取 `MaxPreAuthPerIp = 1, MaxPreAuthGlobal = 2`（控制全图 `< 500` 态以渲染完整状态图，当前 273 态）。
2. **HTTP 动作抽象**：`ResolveHttpIsHttps` / `ResolveHttpClientIp` 将 `cf-connecting-ip` → `x-real-ip` → `x-forwarded-for` 的优先级链折叠为 `httpHasForwardedIp` 布尔输入，并显式保留 `httpHasXfpHttps`；`InvHttpProxyTrustConsistent` 以 `(httpSurface /= "none") => (httpIsHttps = (httpFromTrusted /\ httpHasXfpHttps))` 与 `(httpSurface = "ratelimit_user") => (httpClientIp = IF (httpFromTrusted /\ httpHasForwardedIp) THEN "real_ip" ELSE "socket")` 同时约束信任与头有效性。`HttpAuthRequest` 精确枚举 `HttpAuthCase(routeKind, bearerKind, hasCookie, cookieMatchesBearer, surface, fromTrusted, hasXfp, hasRealIp)` 的 10 个组合（`GatewayRateLimitAuth.tla:261-271`）：`("admin", "valid_key", TRUE, FALSE, "bearer_api", TRUE, TRUE, FALSE)`、`("admin", "bad_key", TRUE, FALSE, "bearer_api", FALSE, TRUE, FALSE)`、`("user", "valid_key", TRUE, FALSE, "ratelimit_user", TRUE, TRUE, TRUE)`、`("user", "valid_key", TRUE, FALSE, "ratelimit_user", TRUE, FALSE, FALSE)`、`("user", "bad_key", TRUE, FALSE, "ratelimit_user", FALSE, TRUE, TRUE)`、`("user", "empty_bearer", TRUE, FALSE, "ratelimit_user", FALSE, TRUE, TRUE)`、`("me", "bad_key", TRUE, FALSE, "auth_me", FALSE, TRUE, FALSE)`、`("logout", "valid_key", TRUE, FALSE, "auth_logout", FALSE, FALSE, FALSE)`、`("logout", "empty_bearer", TRUE, FALSE, "auth_logout", FALSE, FALSE, FALSE)`、`("logout", "none", TRUE, FALSE, "auth_logout", FALSE, FALSE, FALSE)`。这 10 个样本全部 `hasCookie = TRUE` 且 `cookieMatchesBearer = FALSE`；模型未覆盖的组合（如 admin `empty_bearer`、`/auth/me` `empty_bearer`、logout `cookieMatchesBearer = TRUE`）由 `gateway-server/test/auth-proxy-trust.test.mjs` 回归测试覆盖（admin `empty_bearer` 于 `:594-601`、`/auth/me` `empty_bearer` 于 `:503-524`、logout 匹配 Bearer+Cookie 于 `:639-652`），而非由 TLC 覆盖。直连 TLS 标记（`TLSSocket` / `socket.encrypted` / `ZR_NATIVE_TLS_SYMBOL`）在模型外恒为真，模型只覆盖代理头信任门控；代表性回归用例（Bearer 优先/空 Bearer fail-closed、代理信任头、WeakMap/PWA upgrade 每实例隔离、IPv4-mapped CIDR 解析）由 `gateway-server/test/auth-proxy-trust.test.mjs` 覆盖，有效 admin API Key 与普通用户 Cookie 共存由 `gateway-server/test/rest-api.test.mjs:1832-1839` 覆盖；这些测试不是对全部参数组合的穷举验证。为把状态空间控制在 `< 500` 态并渲染完整状态图，模型将 HTTP 鉴权请求与 HTTP OTP 请求建模为互斥请求通道（`HttpAuthCase` 前置 `otpPurpose = "none"`，`OtpCase` 前置 `reqRouteKind = "none"`）；真实网关的并发请求交错未建模。
3. **OTP 范围**：子系统 3 显式建模活跃管理员 `reset_password`（发信、吊销全部会话、不发会话 Cookie）与已存在管理员 `signup` 拒发（不发信、不吊销、不发会话 Cookie；OTP 区 3 态）；普通用户 `signup` 会话签发分支未纳入本模型以控制状态数，由 `gateway-server/test/auth-smtp.test.mjs:691-716` 覆盖；活跃 admin `reset_password` 由 `gateway-server/test/auth-proxy-trust.test.mjs:846-890` 覆盖；已存在用户 `signup` 不重发信分支由 `gateway-server/test/auth-smtp.test.mjs:718-765` 覆盖（夹具为普通用户，未单独以 admin 角色断言 `signup` 拒发）。
4. **定时器与退避抖动**：`T43` 指数退避、`NETWORK_HINT_MIN_GAP_MS = 3000` 与 `SlidingWindowRateLimiter` 时间窗未展开为连续时钟。
5. **多节点并发与 `PeerRateLimiter`**：`RelayPool` 多服务端实例折叠为单实例；`gateway-server/src/peer-hub/rate-limiter.ts` 为已建立会话后的 DATA/控制帧令牌桶与 5s 遥测滑窗限速器，正交于建连前预认证与 HTTP 鉴权状态机，未纳入本模型。
