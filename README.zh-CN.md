<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/dsh-zen-remote-horizontal-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/logo/dsh-zen-remote-horizontal-adaptive.svg">
    <img src="assets/logo/dsh-zen-remote-horizontal-adaptive.svg" alt="dsh-zen-remote" width="420">
  </picture>
</p>

<p align="center">
  <b>一个 DeepSeek Harness 插件、三种角色——手机远程控制与多机端到端加密互联。</b><br>
  免装 App 扫码即开 iOS / Android PWA 与锁屏 Web Push，统一桌面侧边栏挂载远程工作区，支持 Plugin Bridge。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/v/dsh-zen-remote?style=flat-square&color=5B4CF0&logo=npm&label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/dm/dsh-zen-remote?style=flat-square&color=0B7285&label=downloads" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0B7285?style=flat-square" alt="MIT"></a>
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-0.2.1%20%E2%80%93%200.3.0--rc.4-4D6BFE?style=flat-square" alt="DeepSeek Harness 0.2.1 – 0.3.0-rc.4">
  <img src="https://img.shields.io/badge/E2EE-X25519%20%2B%20AES--GCM-0D9488?style=flat-square" alt="E2EE X25519 + AES-GCM">
  <img src="https://img.shields.io/badge/PWA-Web%20Push-5A0FC8?style=flat-square&logo=pwa&logoColor=white" alt="PWA + Web Push">
</p>

<p align="center"><a href="https://zen-remote.com/">官方网站</a> · <a href="https://zen-remote.com/docs/quickstart">在线文档与快速上手</a> · <a href="https://zen-remote.com/docs/self-hosted-quickstart">独立配对与自建教程</a> · <a href="CONTRIBUTING.md#中文贡献指南">参与贡献</a> · <a href="README.md">English</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/01-mobile-pwa-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/01-mobile-pwa-zh-light.webp">
    <img src="docs/images/showcase/01-mobile-pwa-zh-light.webp" alt="离开电脑，手机主屏独立 PWA 即开即用直连 DeepSeek Harness 工作区" width="920">
  </picture>
</p>

## 快速开始

### 安装

**桌面端 App 与 Web 端（推荐）** — 打开 DSH 左侧「**插件**」→「**+ 添加插件**」，安装 **`dsh-zen-remote`**，点击「**立即启用**」并重启 DSH。首次安装未配置时，直接点击**桌面侧边栏底部的配置引导入口**（配完或选择「不再提示」后自动隐藏），或进入「**插件**」→ **`dsh-zen-remote`** 打开配置向导。

**无头服务器 `dsh web`（命令行）** — 桌面端 `desktop` profile 由 App 独占管理，无头服务器请用 CLI：

```sh
dsh plugin --profile web add dsh-zen-remote
npx dsh-zen-remote setup
dsh-zen-remote status
```

- 完整 CLI 子命令（`peer` / `host` / `client`）、手动 `link:` 开发装法、升级与卸载见 [CLI 与手动安装指南](docs/cli-and-setup.md)。
- 界面安装、配网向导与操作动图见 [界面图文演示](docs/visual-walkthrough.md#安装)。

## 部署与组网模式

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/arch-mesh-zh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/arch-mesh-zh-light.png">
    <img src="docs/images/arch-mesh-zh-light.png" alt="dsh-zen-remote 节点虚拟组网与三角色架构" width="920">
  </picture>
</p>

| 角色 | 适用场景 | 会话共享方向 | 手机 PWA 与锁屏推送 | 需要公网 IP？ |
| --- | --- | --- | --- | --- |
| **节点端（`peer`）** | 多台电脑跨局域网 / NAT 双向互通，或免公网 IP 手机操控 | **双向互通** | **通过网关开箱即用**（官方网关或自建泛域名网关） | **不需要**（局域网 / 打洞 + 加密中转） |
| **主服务端（`host`，默认）** | 不部署网关时，单台主机直连手机或指定桌面端 | 主动共享（`1 → N`） | 支持（本地 `:3088` + Web Push） | 可选（Caddy / Tunnel / 局域网） |
| **桌面客户端（`client`）** | 辅助电脑，把指定主机的会话挂进本机侧边栏 | 最多 **8 台主机**（`N → 1`） | 不启用（不监听 `3088`） | 不需要 |

### 模式 A：节点端虚拟网络（`peer`，推荐）

多台电脑跨局域网与 NAT 双向互通：**成员电脑免公网 IP，无需两两输配对码**。路径按 **局域网直连** → **UDP 打洞 P2P** → **1 秒无感降级 E2EE 网关中转**（`X25519 + AES-256-GCM`）自动切换并在后台重探升级。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/05-scan-and-go-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/05-scan-and-go-zh-light.webp">
    <img src="docs/images/showcase/05-scan-and-go-zh-light.webp" alt="扫码即连独立 PWA 工作区，免公网 IP，直连优先且受限时自动加密中转" width="920">
  </picture>
</p>

- **官方网关服务（[zen-remote.com](https://zen-remote.com/)）**：支持浏览器一键 OAuth 或 SSH 设备码登录（`--oauth-device`）、多边缘节点自动测速择优与免公网 IP 手机扫码即开 PWA。详见 [5 步快速开始](https://zen-remote.com/docs/quickstart)。
- **自建中继网关（`gateway-server/`）**：MIT 开源 Docker / Node.js 网关（不打入 npm 包），支持 `19393/tcp` 单端口原生 TLS、泛域名证书手机 PWA 隧道、五态成员准入与 `zr-net://` 邀请链接。详见 [`gateway-server/README.zh-CN.md`](gateway-server/README.zh-CN.md)。
- **向导与设备管理**：支持 OAuth、`zr-net://` 链接或自建账号入网，在设备管理弹窗查看路径/RTT 与 TOFU 身份核对，见 [界面图文演示](docs/visual-walkthrough.md#官方网关接入三步--动图演示)。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/gateway-console-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/gateway-console.png">
    <img src="docs/images/gateway-console.png" alt="自建网关控制台展示 Studio-Mesh 网络、准入审批与双端直连/中转拓扑" width="840">
  </picture>
</p>

### 模式 B：单机主服务端（`host`）与模式 C：桌面客户端（`client`）

- **单机主服务端（`host`）**：无需外部虚拟网络网关，本地运行 `:3088`。向导自动化配置 **内置 Caddy（DNS-01）**、**Cloudflare Tunnel**、**已有反向代理**（Nginx/Caddy/Lucky，详见 [公网接入指南](docs/remote-access.md)）或 **局域网 / Tailscale 直连**（内置私网源 IP 铁闸）。
- **桌面客户端（`client`）**：通过 8 位码或 `dsh-zen-remote client pair` 最多挂载 **8 台主机**（`maxServers` `1..64`）。远程工作区按配对顺序置顶显示，模型目录、插件桥与文件上传按 `serverId` 严格隔离。

## 跨端使用与侧边栏插件兼容

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/03-native-remote-workspaces-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/03-native-remote-workspaces-zh-light.webp">
    <img src="docs/images/showcase/03-native-remote-workspaces-zh-light.webp" alt="多台远端主机工作区直接挂入官方 DeepSeek Harness 原生客户端侧边栏" width="920">
  </picture>
</p>

- **会话远程共享**：Web 端（手机/浏览器）可见全部会话；节点端/桌面客户端**仅见**已开启远程的会话（服务端强制过滤）。支持从侧边栏「…」菜单、标题栏地球图标、手机信息卡（`ⓘ`）与插件设置页开关，闲置 `48h`（`idleHours`）自动休眠（[操作截图](docs/visual-walkthrough.md#会话远程共享控制)）。
- **已接入官方接口**：逐方法白名单覆盖会话、队列、子智能体、`/side` 旁聊、工作区文件/Diff/PDF 预览、全双工 PTY 终端、Forge 面板（31+ 接口）、目标、预设与 `execHostOption/*`（`allowRemoteEnvironments`）。
- **`dsh-better-sidebar` 兼容**：内置可插拔适配器支持 `0.33.x`、`0.34.x` 与 `0.35.x`（`0.35.0` 和 `0.35.1`），通过接口摘要自动匹配，服务端强制剥离 `cwd`，版本不符或关闭授权时统一 `503` 失败关闭。
- 完整接口白名单与适配器细节见 [已接入官方接口与插件兼容](docs/api-and-compatibility.md)。

## 插件桥（Plugin Bridge）

第三方 DSH 插件无需把 `dsh-zen-remote` 列为运行时依赖，通过可选注入 `ctx.inject(['zenRemote'], ...)` 协作声明或内置可插拔适配器（`src/adapters/`），即可让远程会话透明访问服务方后端路由。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/04-remote-workspace-plugins-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/04-remote-workspace-plugins-zh-light.webp">
    <img src="docs/images/showcase/04-remote-workspace-plugins-zh-light.webp" alt="切到远程工作区后本地终端、代码编辑与 Git 面板继续直接可用" width="920">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/arch-bridge-zh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/arch-bridge-zh-light.png">
    <img src="docs/images/arch-bridge-zh-light.png" alt="插件桥协议请求流转" width="920">
  </picture>
</p>

- 建连时两端核验 `{ plugin, version, digest16 }` 摘要。`scope: 'session'` 按共享会话自动放行；`scope: 'server'` 由服务方逐插件授权（仅 `dsh-better-sidebar` 默认开启）。任何校验失败统一返回 `503`（`x-zen-remote: unbridged`）。
- 详细说明：[接口与插件兼容](docs/api-and-compatibility.md#插件桥协议plugin-bridge) · [插件桥开发文档](docs/plugin-bridge.md)。

## 手机 PWA 与锁屏推送

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/02-lockscreen-push-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/02-lockscreen-push-zh-light.webp">
    <img src="docs/images/showcase/02-lockscreen-push-zh-light.webp" alt="系统级锁屏推送直达手机，点开独立 PWA 处理工具授权审批" width="920">
  </picture>
</p>

- **移动端 PWA 秒开**：800ms 短竞态非阻塞 SWR 启动、跨重启内容哈希缓存、7 类场景「添加到主屏幕」引导（应用内浏览器防吞一次性链接）、适配软键盘的模型搜索弹层与会话信息卡（`tok/s` 统计、导出日志、长图分享、远程开关）。
- **远程文件下载与系统分享（`v3.1.6`）**：可将远程文件直接下载到手机，或调起系统分享菜单转发、用其他应用打开。
- **离线状态与自动重连（`v3.1.2`）**：电脑离线时，手机离线页显示最近在线时间与排查建议，并在电脑恢复在线后自动重连进入。
- **锁屏 Web Push**：端到端加密 `aes128gcm`，iOS 开箱可用（`vapidSubject` 默认为 `mailto:support@zen-remote.com` 并自动关联 OAuth 邮箱）。工具授权（`DSH_PUSH_APPROVAL_GRACE_MS` 默认 `5s`）、`ask_user_question` 提问与模型调用 `push_notify` 自动推送（可选 `pushTurnEnd` / `pushSummary`）。
- 390×844 移动端原始截图见 [界面图文演示](docs/visual-walkthrough.md#移动端原始界面截图390844-视口)。

## 安全模型与配置

- **端到端加密与 TOFU 锚定**：节点间流量使用临时 **X25519 + AES-256-GCM** 并绑定 Ed25519 身份签名，网关不持有会话密钥；各机本地锚定 `pinnedPeers`，对端身份变更时自动拦截（`mismatch`）直至显式信任。
- **隔离与边界**：未共享会话在中继层强制拒绝；局域网模式（`0.0.0.0`）内置私网源 IP 铁闸（`403 public-direct-forbidden`）；管理接口仅限本机回环；连接两端需保持 `dsh-zen-remote` 版本一致，DSH 宿主版本可不同。
- **配置与状态**：全部 37 项 `Config` 字段（含向导现场读取的 `ingress*` 字段）与环境变量见 [配置字段参考](docs/configuration.md)；状态文件、匿名诊断（`ZR_TELEMETRY=0` / `DO_NOT_TRACK=1`）与已知限制见 [CLI 与手动安装](docs/cli-and-setup.md#状态文件与匿名诊断)。

## 文档索引

| 文档 | 内容范围 |
| --- | --- |
| [官方网站与在线文档](https://zen-remote.com/) | [5 步快速开始](https://zen-remote.com/docs/quickstart)、[不使用官方网关教程](https://zen-remote.com/docs/self-hosted-quickstart)与实战文章 |
| [CLI 与手动安装](docs/cli-and-setup.md) | 完整 CLI 子命令、手动 `link:` 开发装法、升级卸载、状态文件与已知限制 |
| [配置字段参考](docs/configuration.md) | 全部 37 项 `Config` 字段（含现场读取的 `ingress*` 字段）与环境变量表 |
| [接口与插件兼容](docs/api-and-compatibility.md) | DSH 官方接口白名单、`dsh-better-sidebar`（`0.33.x`–`0.35.x`）与插件桥总览 |
| [界面图文演示](docs/visual-walkthrough.md) | 界面安装、配网向导、设备管理、会话共享、移动端 390×844 截图与动图演示 |
| [公网接入与中继协议](docs/remote-access.md) | 反向代理配置、设备角色与配对、中继协议、节点虚拟组网与安全边界 |
| [界面设计文档](docs/interface.md) | 响应式断点、设置与向导部件、移动端安全区体系与兼容插件清单 |
| [插件桥开发文档](docs/plugin-bridge.md) | 协作声明接口、WebSocket 字节/JSON 帧隧道与 Fail-Closed `503` 约定 |
| [自建中继网关文档](gateway-server/README.zh-CN.md) | Docker / Node.js 部署、单端口原生 TLS、环境变量表、控制台与 `zr-net://` 链接 |
| [贡献指南](CONTRIBUTING.md#中文贡献指南) | 本地开发、`main` 分支 PR 流程、验证清单、[`AGENTS.md`](AGENTS.md) 与 [`docs/codebase-map.md`](docs/codebase-map.md) |

## 开发与开源协议

```sh
pnpm install && pnpm build && pnpm verify && pnpm test
```

PR 默认提交到 **`main`** 分支（[`CONTRIBUTING.md`](CONTRIBUTING.md#中文贡献指南)）。采用 [MIT](LICENSE) 协议开源，已发布至 [Linux.do](https://linux.do)。

部分实现衍生自 [mexiaosqwq/dsh-web-mobile](https://github.com/mexiaosqwq/dsh-web-mobile)、[zylzyqzz/dsh-mobile-pwa](https://github.com/zylzyqzz/dsh-mobile-pwa) 与 [Bernardxu123/dsh-mobile-gate](https://github.com/Bernardxu123/dsh-mobile-gate)（见 [NOTICE.md](NOTICE.md)）。
