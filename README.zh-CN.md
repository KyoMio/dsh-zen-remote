<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/dsh-zen-remote-horizontal-dark.svg">
    <img src="assets/logo/dsh-zen-remote-horizontal-adaptive.svg" alt="dsh-zen-remote" width="380">
  </picture>
</p>

<p align="center">
  <b>DeepSeek Harness 手机远程控制与多台电脑加密互联插件。</b><br>
  手机浏览器扫码打开独立 PWA，无需商店下载，无需公网 IP，支持锁屏推送与多机原生侧边栏工作区同步。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/v/dsh-zen-remote?style=flat-square&color=5B4CF0&logo=npm&label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/dm/dsh-zen-remote?style=flat-square&color=0B7285&label=downloads" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0B7285?style=flat-square" alt="MIT"></a>
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-0.2.1%20%E2%80%93%200.4.1--alpha.1-4D6BFE?style=flat-square" alt="DeepSeek Harness 0.2.1 to 0.4.1-alpha.1">
  <a href="https://dsh-plugin.org/plugins/kyomio/dsh-zen-remote"><img src="https://dsh-plugin.org/badges/listed.svg" alt="Listed on dsh-plugin.org"></a>
</p>

<p align="center">
  <a href="https://zen-remote.com/">官方网站</a> ·
  <a href="https://zen-remote.com/docs/quickstart">5 步上手教程</a> ·
  <a href="gateway-server/README.zh-CN.md">自建网关</a> ·
  <a href="CONTRIBUTING.md#中文贡献指南">参与贡献</a> ·
  <a href="README.md">English</a>
</p>

`dsh-zen-remote` 是一个 MIT 协议开源的 DeepSeek Harness (DSH) 单包插件，提供手机远程控制与多台电脑跨网互联。你可以直接用 iPhone Safari 或 Android Chrome 扫码进入独立 PWA，在锁屏界面接收工具审批与提问推送，也可以把公司电脑或 Linux 服务器上的工作区挂载到另一台电脑的官方 DSH 原生侧边栏。连接默认使用官方托管网关（[zen-remote.com](https://zen-remote.com/)），也支持单 Docker 容器完整自建同源开源网关 `gateway-server`，或在不部署网关的情况下通过局域网、Tailscale、Caddy 与 Cloudflare Tunnel 单机直连。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/01-mobile-pwa-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/01-mobile-pwa-zh-light.webp">
    <img src="docs/images/showcase/01-mobile-pwa-zh-light.webp" alt="离开电脑，手机即开即用。无需商店下载，主屏独立 PWA 应用直连电脑上的 DeepSeek Harness 工作区" width="920">
  </picture>
</p>

## 安装与 2 分钟上手

在运行 DSH 的电脑上安装同一个 npm 包 `dsh-zen-remote`，即可开启手机远程访问或多机互联。

### 桌面端 App 与 Web UI 安装

1. 打开 DSH 左侧 **插件** 页面，点击右上角 **+ 添加插件**。
2. 输入包名 `dsh-zen-remote` 并点击 **安装**。
3. 安装完成后点击 **立即启用**，重启 DSH 桌面端 App 或 `dsh web`。
4. 重新进入 **插件**，打开 **dsh-zen-remote**，点击顶部 **开始配置向导** 完成一键 OAuth 登录。

### Linux 无头服务器命令行安装

在运行 `dsh web` 的无头服务器上执行以下命令完成安装与入网：

```sh
dsh plugin --profile web add dsh-zen-remote
# 重启 dsh web 后，运行交互式终端向导（支持 SSH 设备码登录与终端二维码）
npx dsh-zen-remote setup
```

> DSH 桌面端的 `desktop` profile 由桌面应用独占管理，命令行会拒绝 `--profile desktop`，桌面端请使用界面安装。

### 完成首次连接

1. 在向导中选择 **官方网关服务** 并完成浏览器一键登录（SSH 终端使用设备码扫码授权），向导会自动测速并接入最低延迟边缘节点。
2. 手机操控时，点击 **手机 / 浏览器接入（PWA）** 生成一次性二维码，用 iPhone Safari 或 Android Chrome 扫码即可打开，添加到主屏幕即可长期保持登录。
3. 多台电脑互联时，在第二台电脑安装 `dsh-zen-remote` 并登录同一账号，两台电脑即可互相发现并在侧边栏自动挂载已开启远程的会话。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/05-scan-and-go-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/05-scan-and-go-zh-light.webp">
    <img src="docs/images/showcase/05-scan-and-go-zh-light.webp" alt="一扫即连，无需公网配置。登录网关后打开二维码，手机一扫直达独立 PWA 工作区" width="920">
  </picture>
</p>

## 支持的端与平台

`dsh-zen-remote` 覆盖手机、平板、桌面浏览器、另一台 DSH 电脑以及 Linux 无头服务器，手机端无需等待应用商店审核或内测名额。

| 设备与平台 | 访问形态 | 额外安装要求 | 说明 |
| --- | --- | --- | --- |
| iOS 手机与 iPad | Safari 独立 PWA | 无（无需 App Store 或 TestFlight） | 扫码打开后添加到主屏幕，7 天内打开自动承接登录，支持系统锁屏 Web Push |
| Android 手机与平板 | Chrome 独立 PWA | 无（无需安装 APK） | 扫码即用，支持主屏安装、返回手势接管与系统锁屏 Web Push |
| 任意桌面浏览器 | Web 页面 | 无 | 扫码或打开预授权链接即可查看会话与处理审批 |
| 另一台 DSH 电脑（macOS / Windows / Linux） | 官方 DSH 原生侧边栏 | 安装 `dsh-zen-remote` | 远程工作区置顶挂入原生侧边栏，复用本地界面、终端与插件桥 |
| Linux 无头服务器（`dsh web`） | CLI 与本机守护 | `npx dsh-zen-remote setup` | 通过 SSH 终端完成设备码登录或自建 `zr-net://` 入网 |

## 核心能力

### 放心锁屏，关键审批按需推送

`dsh-zen-remote` 使用端到端加密的 Web Push（`aes128gcm`）将系统通知直达手机锁屏，无需手机保持前台亮屏。

- **工具等待授权时自动推送。** 当工具调用超过 5 秒仍未处理时，手机收到授权提醒，点击通知直达对应会话并一键允许或拒绝。
- **模型向你提问时自动推送。** 当模型触发 `ask_user_question` 等待输入时立即提醒，不受普通通知防抖间隔抑制。
- **长任务完成由模型按需通知。** 插件向模型注册了 `push_notify` 工具，任务遇到阻塞或达到里程碑时主动推送，普通回合结束默认静默（可在设置中按需开启 `pushTurnEnd` 与 120 字摘要）。
- **面向移动端重排的独立应用壳。** 包含会话列表主屏、左滑返回手势、软键盘上方模型搜索、相机与文件附件上传、会话统计与分享长图导出，并支持在微信、QQ、飞书等应用内浏览器中防吞码跳转。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/02-lockscreen-push-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/02-lockscreen-push-zh-light.webp">
    <img src="docs/images/showcase/02-lockscreen-push-zh-light.webp" alt="放心锁屏，提醒按需推送。需要工具授权或长任务完成时，系统级锁屏推送直达手机" width="920">
  </picture>
</p>

### 多台电脑的工作区直接挂入官方侧边栏

`dsh-zen-remote` 把远端电脑上的 DSH 工作区原生挂载到当前电脑的官方客户端侧边栏，所有执行、文件读写和终端都留在目标工作电脑上。

- **按会话粒度精准共享。** 只有你在服务方机器显式开启「远程访问」的会话才会出现在其他电脑侧边栏，未开启的会话在中继层直接拒绝访问。
- **闲置 48 小时自动休眠。** 开启远程的会话连续 48 小时无活动后自动关闭远程入口（运行中或等待审批的会话不休眠），也可以随时从侧边栏、标题栏地球图标或手机信息卡手动开关。
- **多主机并行管理。** 默认可同时挂载最多 8 台远端主机（上限可调至 64），各主机的模型目录、状态指示和文件上传严格隔离。
- **远程工作区创建与管理。** 支持在已配对电脑侧边栏或手机 PWA 中直接浏览远端主机目录，并新建、编辑或删除远端工作区；服务端默认开启 `allowRemoteWorkspaceManage`，也可按需通过 `remoteWorkspaceRoots` 限定允许操作的根目录范围。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/03-native-remote-workspaces-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/03-native-remote-workspaces-zh-light.webp">
    <img src="docs/images/showcase/03-native-remote-workspaces-zh-light.webp" alt="多个远程工作区，尽在原生客户端。各台远端主机的工作区自动挂入官方 DeepSeek Harness 侧边栏" width="920">
  </picture>
</p>

### 远端终端、文件与第三方插件照常可用

切换到远端电脑的工作区后，`dsh-zen-remote` 转发全套会话能力并通过插件桥协议（Plugin Bridge）让第三方扩展面板跨机工作。

- **官方会话与开发能力全链路可用。** 覆盖对话流、队列与子智能体、`/side` 旁聊、工作区文件树与 Diff、Office/PDF 预览、全双工远端终端 PTY 以及 Git / PR / Worktree 面板。
- **内置 `dsh-better-sidebar` 适配。** 切到远端会话后，文件树、代码编辑器、Git 提交图谱和任务面板直接读写远端工作区，并通过接口指纹自动适配小版本更新。
- **零依赖开放插件桥协议。** 第三方 DSH 插件通过可选注入 `zenRemote` 声明路由即可跨机同步面板，无需把 `dsh-zen-remote` 写成运行时依赖。版本或权限不匹配时统一返回 `503`，绝不误读本地磁盘。详情见 [插件桥开发文档](docs/plugin-bridge.md)。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/04-remote-workspace-plugins-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/04-remote-workspace-plugins-zh-light.webp">
    <img src="docs/images/showcase/04-remote-workspace-plugins-zh-light.webp" alt="连上远端，本地插件照常用。切到远端电脑的工作区后，本地终端、代码编辑与 Git 面板照常直接操作" width="920">
  </picture>
</p>

## 接入方式与自建选项

`dsh-zen-remote` 同时支持官方托管网关、完整自建开源网关和零网关单机直连，所有模式共用同一套端到端加密与单包插件。

| 接入方式 | 适用场景 | 电脑需公网 IP | 手机扫码 PWA 与锁屏推送 | 上手文档 |
| --- | --- | --- | --- | --- |
| 官方网关服务（`peer` 推荐） | 不想维护服务器，快速跨网连手机与多台电脑 | 不需要 | 开箱可用 | [5 步上手教程](https://zen-remote.com/docs/quickstart) |
| 自建开源网关 `gateway-server`（`peer`） | 个人或团队拥有一台 VPS，要求全链路自主掌控 | 仅网关需要 | 配置 1 张泛域名证书即可同等可用 | [自建网关文档](gateway-server/README.zh-CN.md) |
| 零网关单机直连（`host` / `client`） | 不经外部网关，通过局域网、Tailscale、Caddy 或 Cloudflare Tunnel 直连单台主力机 | 可选 | 支持（本地 `:3088` 入口） | [不使用官方网关教程](https://zen-remote.com/docs/self-hosted-quickstart) |

自建网关只需单 Docker 容器即可跑起中继、双端口 UDP STUN 与 Web 控制台（`gateway-server/` 随本仓库开源维护，不打入插件 npm 包）：

```sh
docker build -t zr-gateway ./gateway-server
docker run -d --name zr-gateway --restart unless-stopped \
  -p 19393:19393/tcp -p 19393:19393/udp -p 19394:19394/udp \
  -e ZR_GATEWAY_PUBLIC_URL=https://zr.example.com \
  -v zr-gateway-data:/data -v $(pwd)/certs:/certs zr-gateway
```

## 工作原理与安全边界

`dsh-zen-remote` 优先在设备间建立直连通道，仅在穿透受限时由网关转发端到端加密密文，工作电脑无需暴露公网端口。

```text
手机独立 PWA / 另一台 DSH 电脑
  <-> 1. 局域网直连 -> 2. IPv4/IPv6 UDP 打洞直连 -> 3. E2EE 加密网关中转（1 秒自动兜底）
目标电脑上的 dsh-zen-remote 插件（按方法白名单与共享表鉴权）
  <-> 本地 DSH 工作区、终端与插件面板
```

- **直连优先与 1 秒自动兜底。** 节点间按「局域网直连，UDP 双栈打洞，加密网关中转」顺序建连。直连 1 秒内未通或延迟过高时自动切入中转且不中断会话，后台按 3 秒、8 秒、25 秒、60 秒、120 秒、300 秒（300 秒封顶）静默重探并在条件满足时自动升回直连。
- **网关盲转密文，无法读取会话正文。** 节点流量使用每会话临时 `X25519 + AES-256-GCM` 端到端加密，并由长期 `Ed25519` 身份签名绑定。中转 DATA 帧仅携带 28 字节明文路由头与密文载荷，网关与边缘节点均不持有解密密钥。
- **本地 TOFU 身份锚定与受信任设备边界。** 每台机器在本地独立锚定对端公钥指纹，即便网关侧重置设备身份也会被拦截，直到本机人工显式信任。请注意已配对桌面端在共享会话中以服务方系统用户权限运行终端与文件预览，远程工作区管理（`allowRemoteWorkspaceManage`，默认开启）也可在主机侧关闭或通过 `remoteWorkspaceRoots` 限定允许目录，仅向你信任的设备授权。

## 常见问题

### 手机端需要安装 iOS TestFlight 或 Android APK 吗？

不需要。`dsh-zen-remote` 在手机端提供标准独立 PWA，iPhone 用 Safari、Android 用 Chrome 扫码即可打开，添加到主屏幕后像独立应用一样运行并支持系统锁屏 Web Push，不依赖应用商店上架或 TestFlight 内测名额。

### 工作电脑没有公网 IP、也不能做路由器端口映射能用吗？

可以。在 `peer` 模式下，工作电脑主动向外连接网关并优先尝试局域网与 UDP 打洞直连，受限时自动走端到端加密中转，手机同样通过网关扫码直连。如果不使用任何网关，单机 `host` 模式也支持通过局域网、Tailscale 或内置 Cloudflare Tunnel 接入。

### 网关服务器能看到我的对话、代码或工作区文件吗？

不能。节点与手机之间的业务流量采用临时 `X25519 + AES-256-GCM` 端到端加密，网关中转层只能看到 28 字节路由头、成员关系与连接元数据，不持有解密密钥，也无法查看消息正文、代码文件或路径。

### 另一台电脑连上来后，能看到我本机的所有会话吗？

不能。对另一台 DSH 电脑而言，只能看到你显式开启「远程访问」的会话，未开启的会话会在服务端中继层强制过滤和拒绝。而通过手机 PWA 配对接入本机时，默认可访问本机全部会话以便离座兜底。

### 可以完全自建，不依赖官方服务器吗？

可以，且提供两种完全自主的方案。个人或团队可以用单 Docker 容器自建 MIT 开源的 `gateway-server`（完整包含控制台、双端口 UDP STUN 与泛域名手机 PWA 通道），单机场景也可以切到零网关的 `host` 模式配合局域网或反向代理使用。

### 两台电脑的 DSH 或插件版本必须一致吗？

连接两端需要安装相同版本的 `dsh-zen-remote`。两侧的 DeepSeek Harness 宿主版本允许不同，握手时会自动比对接口指纹，遇到接口差异仅对不匹配的单个面板降级。当前支持的 DSH 与 Node.js 版本范围以 [package.json](package.json) 中的 `engines` 字段为准。

### `dsh-zen-remote` 与 Tailscale 或 ZeroTier 有什么区别？

Tailscale 和 ZeroTier 解决网络层 IP 互通，`dsh-zen-remote` 工作在 DSH 会话与应用层。它在免公网 IP 跨网互联之外，直接提供移动端适配 PWA、系统锁屏审批推送、按会话粒度隔离的多机原生侧边栏挂载以及第三方插件桥。如果你已有 Tailscale 网络，也可以在 `host` 模式下直接复用。

### `dsh-zen-remote` 与 SSH 或远程桌面有什么区别？

SSH 只提供命令行终端，远程桌面需要持续传输整屏画面且在小屏手机上难以操作。`dsh-zen-remote` 只加密传输 DSH 原生会话、文件预览与终端数据流，保持低带宽占用与移动端原生交互，并在需要工具审批时通过锁屏通知唤醒你。

### 它是开源免费的吗？

是的。`dsh-zen-remote` 插件与自建网关 `gateway-server` 均以 MIT 协议开源免费使用。如果你不想自行维护公网服务器，也可以选择官方部署的托管网关服务（[zen-remote.com](https://zen-remote.com/)）。

## 深入文档

| 文档 | 内容范围 |
| --- | --- |
| [官方网站与在线文档](https://zen-remote.com/) | [5 步快速开始](https://zen-remote.com/docs/quickstart)、[不使用官方网关教程](https://zen-remote.com/docs/self-hosted-quickstart)、[CLI 与配置参考](https://zen-remote.com/docs/reference)与实战文章 |
| [公网接入、CLI 与配置参考](docs/remote-access.md) | 反代配置片段、三角色与配对细节、完整 CLI 命令、插件配置字段与环境变量、安全边界 |
| [界面设计与兼容插件](docs/interface.md) | 移动端断点、安全区体系、向导部件与 `dsh-better-sidebar` 等第三方插件兼容说明 |
| [插件桥开发文档](docs/plugin-bridge.md) | 第三方插件协作声明 API、WebSocket 隧道与 Fail-Closed `503` 约定 |
| [自建中继网关部署指南](gateway-server/README.zh-CN.md) | Docker / Node.js 部署、单端口原生 TLS、泛域名手机通道、环境变量与 `zr-net://` 格式 |
| [贡献指南](CONTRIBUTING.md#中文贡献指南) | 本地开发环境、PR 规范与验证清单 |

## 开发、致谢与协议

本地从源码构建与验证详见 [CONTRIBUTING.md](CONTRIBUTING.md#中文贡献指南)：

```sh
pnpm install && pnpm build && pnpm verify && pnpm test
```

上游复用与第三方版权声明见 [NOTICE.md](NOTICE.md)。社区交流发布于 [Linux.do](https://linux.do)。

本仓库以 [MIT](LICENSE) 协议开源。
