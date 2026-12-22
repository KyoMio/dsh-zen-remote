# 配置字段与环境变量参考

> [中文首页](../README.zh-CN.md) · [CLI 与手动安装](cli-and-setup.md) · [接口与插件兼容](api-and-compatibility.md) · [界面图文演示](visual-walkthrough.md) · [English](configuration.en.md)

日常配对、组网与权限开关（`allowRemoteEnvironments`、`hostedAutoApproveSameAccount`、**插件桥**）均可在顶部「**远程访问与设备配对**」向导及其「**高级选项**」弹窗中完成（或使用 `npx dsh-zen-remote setup`）；如需微调底层字段，在插件详情页的「**包含的组件**」下再次点击 `dsh-zen-remote` 展开配置。

## 取值优先级与生效方式

每个字段按此顺序取第一个合法值：**环境变量 > 插件行设置 > `~/.dsh/lan-gate.config.json` > 默认值**。修改需要重启网关/推送的字段后插件会自动重载，无需重启 App；标注为**现场读取**的字段每次请求实时读取，修改不会触发插件行重载。

## 全部配置字段（覆盖 `src/config.ts` 全部 37 项 `Config` 字段）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `role` | `host` | `peer` 加入官方或自建虚拟网络（跨机互联 + 经网关提供手机 PWA 与推送）；`host` 运行独立单机本地网关（`:3088`）+ 推送 + 点对点共享；`client` 仅作为桌面客户端连接远端 |
| `serverName` | 电脑名 | **设备名称**（≤ 40 字），作工作区侧边栏前缀或登记名（客户端改名会向已配对服务端单向广播） |
| `port` | `3088` | 本地网关端口；被占用时自动向上递增重试（最多 `+20`） |
| `host` | `127.0.0.1` | 网关监听地址；本机反代/隧道保持 `127.0.0.1`，局域网/Tailscale 直连设为 `0.0.0.0` |
| `targetPort` | （自动） | 本机 DSH Web UI 端口，留空自动探测宿主实际监听端口 |
| `rateLimit` | `120` | 未配对请求每分钟速率上限（按真实客户端 IP 计数） |
| `trustedProxies` | 空 | 逗号分隔的受信任反代 IP（反代不在本机时配置） |
| `vapidSubject` | `mailto:support@zen-remote.com` | Web Push 联系标识；内置默认值可路由、iOS 开箱即用，需要时可改为自己的 `mailto:` 邮箱或 `https://` 网址 |
| `lang` | `auto` | 网关页面与通知语言：`auto`（跟随浏览器）、`zh`、`en` |
| `pushEnabled` | 开 | 会话通知总开关；关闭后停用全部自动推送及 `push_notify` 工具 |
| `pushSessionName` | 关 | 推送正文第一行加 `来源会话：<会话名>` |
| `pushTurnEnd` | 关 | 普通回合结束时是否也发送推送 |
| `pushEvents` | `agent/turn-stopping` | 触发回合结束推送的事件名（逗号分隔） |
| `pushDebounceMs` | `15000` | 两条自动推送之间的最小间隔毫秒数 |
| `pushSummary` | 关 | 推送正文是否附带 120 字以内的最终回复摘要 |
| `pushTool` | 开 | 是否向模型注册 `push_notify` 工具 |
| `idleHours` | `48` | 远程共享会话的闲置自动休眠时长（小时，范围 `(0, 8760]`，现场读取） |
| `maxServers` | `8` | 最多同时挂载几台服务端（`1..64`，现场读取；环境变量 `LAN_GATE_MAX_SERVERS` 优先）。`peer` 模式下远端挂载上限为 `min(maxPeers - 1, maxServers)` |
| `logLevel` | `info` | `ctx.logger` 与诊断日志环级别：`info` / `debug` / `warn`（现场读取；环境变量 `LAN_GATE_LOG_LEVEL` 优先） |
| `autoShareNewSessions` | 关 | 新建会话是否自动开启远程共享 |
| `hideInactiveRemoteWorkspaces` | 开 | 在侧栏与手机工作区筛选抽屉中隐藏没有活跃共享会话的远程工作区分组（新建会话选择工作区时仍显示全部，现场读取） |
| `hostedAutoApproveSameAccount` | 开 | `peer` 模式下网关手机扫码 / 预授权链接直登时默认免桌面端二次确认，关掉则需在桌面端点击允许 |
| `allowRemoteEnvironments` | 关 | 允许已配对桌面端查看并切换本机配置的远程执行环境（仅当 DSH `0.2.3-alpha.4+` 已启用远程执行环境服务时显示，隐藏期间保留原设置） |
| `telemetryEnabled` | 开 | 匿名诊断开关。可在启动前设置 `ZR_TELEMETRY=0` 或 `DO_NOT_TRACK=1` 禁用上报 |
| `pluginBridgeConsent` | `{}` | 插件桥整机数据授权表（插件名 → 布尔值，现场读取） |
| `ingressMode` | `off` | 网关向导托管的公网入口模式（`off` / `caddy` / `external` / `cloudflared`）。由向导路由现场读取，修改不触发插件行重载 |
| `ingressDomain` | `""`（空） | 公网入口纯域名（如 `dsh.example.com`，不含协议和路径）。由向导路由现场读取，修改不触发插件行重载 |
| `ingressHttpsPort` | `443` | 插件托管 Caddy 监听的 HTTPS 端口（`1..65535`）。由向导路由现场读取，修改不触发插件行重载 |
| `ingressAcmeEmail` | `""`（空） | 托管 Caddy 申请证书时的 ACME 联系邮箱。由向导路由现场读取，修改不触发插件行重载 |
| `ingressPublicUrl` | `""`（空） | 连通性校验通过后的公网根地址（`协议 + 域名 + 可选端口`）。由向导路由现场读取，修改不触发插件行重载 |
| `serverUrl` | `""`（空） | 旧版单服务端客户端地址，首次启动时自动迁入 `~/.dsh/zen-remote-state.json` |
| `deviceToken` | `""`（空） | 旧版单服务端客户端配对令牌（`role('secret')`），首次启动时自动迁入 `~/.dsh/zen-remote-state.json` |
| `turnFoldDesktop` | 关 | 是否在桌面端宽度也默认折叠回合中间过程（现场读取） |
| `keyboardLiftRatio` | `0.42` | 软键盘高度不可见环境下的输入框抬升比例校准（现场读取） |
| `keyboardLiftMaxPx` | `400` | 软键盘抬升最大像素值（现场读取） |
| `keyboardSafetyPadPx` | `15` | 软键盘上方的额外安全留白像素（现场读取） |
| `maxUploadBytes` | `20 MB` | 手机端单次附件上传大小上限（现场读取） |

## 环境变量

历史环境变量（优先级高于插件行设置）：

- **网关**：`LAN_GATE_PORT`、`LAN_GATE_HOST`、`LAN_GATE_TARGET_PORT`、`LAN_GATE_RATE_LIMIT`、`LAN_GATE_TRUSTED_PROXIES`、`LAN_GATE_VAPID_SUBJECT`、`LAN_GATE_LANG`、`LAN_GATE_LOG_LEVEL`、`LAN_GATE_MAX_SERVERS`
- **Web Push**：`DSH_PUSH_ENABLED`、`DSH_PUSH_SESSION_NAME`、`DSH_PUSH_TURN_END`、`DSH_PUSH_EVENTS`、`DSH_PUSH_DEBOUNCE_MS`、`DSH_PUSH_SUMMARY`、`DSH_PUSH_TOOL`、`DSH_PUSH_LANG`、`DSH_PUSH_APPROVAL_GRACE_MS`
- **遥测硬关闭**：`ZR_TELEMETRY`、`DO_NOT_TRACK`
