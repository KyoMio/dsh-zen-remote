<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/dsh-zen-remote-horizontal-dark.svg">
    <img src="assets/logo/dsh-zen-remote-horizontal-adaptive.svg" alt="dsh-zen-remote" width="420">
  </picture>
</p>

<p align="center">
  <b>一个 DeepSeek Harness 插件、三种角色——手机远程控制与多机端到端加密互联。</b><br>
  手机远程控制通过 iOS / Android PWA 扫码即开，免装 App、免公网 IP，支持锁屏 Web Push 推送。多机端到端加密互联在统一桌面侧边栏挂载远程工作区，并通过 Plugin Bridge 跨机同步 dsh-better-sidebar 等插件面板。单机场景仍可用 host 模式独立配对，无需网关。
</p>

<p align="center">
<a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/v/dsh-zen-remote?style=flat-square&color=5B4CF0&logo=npm&label=npm" alt="npm version"></a>
<a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/dm/dsh-zen-remote?style=flat-square&color=0B7285&label=downloads" alt="npm downloads"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0B7285?style=flat-square" alt="MIT"></a>
<a href="https://dsh-plugin.org/plugins/kyomio/dsh-zen-remote"><img src="https://dsh-plugin.org/badges/listed.svg" alt="Listed on dsh-plugin.org"></a>
<a href="https://www.opensourcealternatives.to/item/dsh-zen-remote"><img src="https://www.opensourcealternatives.to/badge-osa.svg" alt="As seen on Open Source Alternatives" height="20"></a>
<br>
<img src="https://img.shields.io/badge/DeepSeek%20Harness-0.2.1%20%E2%80%93%200.4.0--alpha.1-4D6BFE?style=flat-square" alt="DeepSeek Harness 0.2.1 – 0.4.0-alpha.1">
<img src="https://img.shields.io/node/v/dsh-zen-remote?style=flat-square&color=339933&logo=nodedotjs&logoColor=white" alt="Node">
<img src="https://img.shields.io/badge/E2EE-X25519%20%2B%20AES--GCM-0D9488?style=flat-square" alt="E2EE X25519 + AES-GCM">
<img src="https://img.shields.io/badge/P2P%20Mesh-UDP%20%2B%20Relay-5B4CF0?style=flat-square" alt="P2P Mesh UDP + Relay">
<img src="https://img.shields.io/badge/PWA-Web%20Push-5A0FC8?style=flat-square&logo=pwa&logoColor=white" alt="PWA + Web Push">
</p>

<p align="center"><a href="https://zen-remote.com/">官方网站</a> · <a href="https://zen-remote.com/docs/quickstart">在线文档与快速上手</a> · <a href="https://zen-remote.com/docs/self-hosted-quickstart">独立配对与自建教程</a> · <a href="CONTRIBUTING.md#中文贡献指南">参与贡献</a> · <a href="README.md">English</a></p>

**dsh-zen-remote 是什么？** `dsh-zen-remote` 是一个开源的 DeepSeek Harness（DSH）插件，用于手机远程控制与多机端到端加密互联。手机远程控制免装 App，在 iOS Safari 或 Android Chrome 扫码即开 PWA，工作设备免公网 IP，并接收端到端加密的锁屏 Web Push 通知。多机端到端加密互联把多台电脑连成一张虚拟网络。统一的桌面侧边栏将远程工作区与本地工作区一并挂载，Plugin Bridge 跨机同步 `dsh-better-sidebar` 等插件面板。你可以自建开源中继网关（`gateway-server/`），也可以使用官方托管网关服务（[zen-remote.com](https://zen-remote.com/)），支持一键 OAuth 登录、多边缘节点择优接入与手机扫码即开 PWA。单机 `host` 与桌面客户端配对无需网关。在 DSH「插件」页添加 `dsh-zen-remote` 安装，无头服务器可运行 `npx dsh-zen-remote setup`。MIT 开源。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/01-mobile-pwa-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/01-mobile-pwa-zh-light.webp">
    <img src="docs/images/showcase/01-mobile-pwa-zh-light.webp" alt="离开电脑，手机主屏独立 PWA 即开即用直连 DeepSeek Harness 工作区" width="920">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/arch-mesh-zh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/arch-mesh-zh-light.png">
    <img src="docs/images/arch-mesh-zh-light.png" alt="dsh-zen-remote 节点虚拟组网与三角色架构" width="920">
  </picture>
</p>

| 角色 | 适用场景 | 会话共享方向 | 手机 PWA 与锁屏推送 | 需要公网 IP？ |
| --- | --- | --- | --- | --- |
| **节点端（`peer`）** | 多台电脑跨局域网 / NAT 双向互通，或免公网 IP 手机操控 | **双向互通**（挂载对端 + 共享本机） | **通过网关开箱即用**（官方网关或自建泛域名网关直登，无需另开 Host / 3088） | **不需要**（直连打洞 + 端到端加密网关中转） |
| **主服务端（`host`，默认）** | 不部署/不用网关时，单台主机直连手机或指定桌面端 | 主动共享选定会话（`1 → N`） | 支持（本地网关 `:3088` + Web Push） | 可选（Caddy / Tunnel / 反代 / 局域网） |
| **桌面客户端（`client`）** | 辅助电脑，把指定主机的会话挂进本机侧边栏 | 最多同时接入 **8 台主服务端**（`N → 1`） | 不启用（不监听 `3088` 端口） | 不需要 |

| 自建网关控制台（`Studio-Mesh`） | 节点网络设备管理 |
| --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/gateway-console-dark.png"><source media="(prefers-color-scheme: light)" srcset="docs/images/gateway-console.png"><img src="docs/images/gateway-console.png" alt="自建网关控制台展示 Studio-Mesh 网络、准入审批与双端直连/中转拓扑"></picture> | ![管理网络设备弹窗](docs/images/peer-devices-modal.png) |

<details>
<summary>展开查看官方网关接入与自建网关接入操作演示（动图）</summary>

**官方网关接入（OAuth 登录 + 多边缘择优 + 远程工作区置顶）**

<p align="center">
  <img src="docs/images/peer-mesh-official-demo.gif" alt="官方网关三步接入与远程工作区演示" width="880">
</p>

**自建网关接入（控制台生成 `zr-net://` + 展开高级选项 + 远程工作区置顶）**

<p align="center">
  <img src="docs/images/peer-mesh-demo.gif" alt="自建网关接入与节点组网演示" width="880">
</p>

</details>

<details>
<summary>展开查看移动端原始界面截图（390×844 视口）</summary>

| 手机会话列表 | 手机会话页 | 会话信息卡 | 配对页 |
| --- | --- | --- | --- |
| ![会话列表主屏](assets/home.png) | ![会话页](assets/session.png) | ![会话信息卡](assets/info.png) | ![配对页](assets/pairing.png) |

> 手机端截图为 390×844 浅色视口；网关控制台、移动端界面与配对页均自适应深浅主题。

</details>

---

## 目录

1. [安装](#1-安装)
2. [配对与组网模式](#2-配对与组网模式)
   - [模式 A：节点端虚拟网络互通（`peer`，推荐主推）](#模式-a节点端虚拟网络互通peer推荐主推)
   - [模式 B：单机主服务端（`host`，手机 PWA 与点对点共享）](#模式-b单机主服务端host手机-pwa-与点对点共享)
   - [模式 C：桌面客户端（`client`，连接最多 8 台主机）](#模式-c桌面客户端client连接最多-8-台主机)
3. [跨端日常使用、已接入官方接口与插件兼容](#3-跨端日常使用已接入官方接口与插件兼容)
4. [插件桥协议（Plugin Bridge）](#4-插件桥协议plugin-bridge)
5. [手机 PWA 与锁屏推送](#5-手机-pwa-与锁屏推送)
6. [进阶配置与字段参考](#6-进阶配置与字段参考)
7. [架构、安全模型与已知说明](#7-架构安全模型与已知说明)
8. [开发与贡献](#开发与贡献)

---

## 1. 安装

### 界面保姆级安装（推荐，桌面端 App 与 Web 端通用）

1. 打开 DSH 左侧「**插件**」页面，点击右上角「**+ 添加插件**」。
2. 在包名输入框填写 **`dsh-zen-remote`**，点击「**安装**」。
3. 安装完成后点击「**立即启用**」，然后**重启 DSH 桌面端 App**（或重启 `dsh web`）。
4. 重启后再次进入「**插件**」→ **`dsh-zen-remote`**，向下滚动到底部即可看到「**远程访问与设备配对**」向导卡片，按提示选择角色（多机虚拟网络 Peer / 单机主机 Host / 桌面客户端 Client）即可开始配对。

<p align="center">
  <img src="docs/images/install-plugin.png" alt="DSH 添加插件弹窗填写 dsh-zen-remote 安装" width="760" />
</p>

> 桌面端的 `desktop` profile 由 App 独占管理，命令行会拒绝 `--profile desktop`，桌面端请直接使用上面的界面安装。

### Web 服务命令行安装（无头服务器 `dsh web`）

```sh
dsh plugin --profile web add dsh-zen-remote
# 然后重启 dsh web，或直接运行同包命令行向导，一键完成安装、角色配置与入网验证：
npx dsh-zen-remote setup
dsh-zen-remote status
```

> 装完重启 `dsh web` 后，运行 `npx dsh-zen-remote setup` 可在终端交互选语言、完成 OAuth 授权登录（桌面终端支持浏览器一键授权，SSH 无头终端支持设备码 + 终端二维码）并自动测速选节点，也支持凭自建网关的 `zr-net://` 链接直接入网或生成手机扫码配对二维码。

<details>
<summary>高级安装：完整 CLI 子命令（<code>peer</code> / <code>host</code> / <code>client</code>）、手动 <code>link:</code> 开发装法、升级与卸载</summary>

#### 无头服务器 CLI 工具（`dsh-zen-remote`）

CLI 通过本机 `0600` 权限的 IPC socket（`~/.dsh/zen-remote-cli.sock`）驱动运行中的插件进程，Caddy 与 `cloudflared` 始终由插件进程托管；`setup` 在未显式传入 `--lang zh|en` 或 `ZEN_REMOTE_LANG` 时会先在终端交互选择界面语言，TTY 下支持方向键（`↑/↓`、`Space`、`Enter`）操作，非交互脚本可加 `--yes` 附带参数零提问完成。

```sh
# 节点端命令（role 为 peer 时可用，支持 OAuth 授权入网或自建 zr-net:// 邀请链接）
npx dsh-zen-remote setup --role peer                             # 交互向导：选语言 → OAuth（浏览器 / 设备码）或 zr-net:// → 测速选节点
dsh-zen-remote peer join --oauth-device [--network <id>] [--relay <id|auto>]
dsh-zen-remote peer join --oauth-browser [--network <id>] [--relay <id|auto>]
npx dsh-zen-remote setup --role peer --invite "zr-net://gw.example.com/0123456789abcdef#join-key" [--yes]
dsh-zen-remote peer join "zr-net://gw.example.com/0123456789abcdef#join-key" [--name My-Mac] [--yes]
dsh-zen-remote peer status                                     # 查看 nodeId、准入状态、网内设备、实时连接路径与 RTT（支持 --json）
dsh-zen-remote peer trust <nodeId>                             # 对端身份变更拦截后，在本机显式信任新身份
dsh-zen-remote peer leave [--yes]                              # 退出虚拟网络

# 主服务端命令（role 为 host 时可用）
dsh-zen-remote host device pair --device-role web              # 生成手机/浏览器配对二维码与 8 位码（或 desktop-client）
dsh-zen-remote host device list                                # 列出全部已配对设备（支持 --json）
dsh-zen-remote host device revoke <id|--all> [--yes]           # 吊销单台或全部已配对设备
dsh-zen-remote host ingress start --mode lan                   # 配置并启动入口（caddy | cloudflared | external | lan）
dsh-zen-remote host ingress stop [--yes]                       # 停止托管的 Caddy / Cloudflare Tunnel 进程
dsh-zen-remote host ingress verify [--no-wait]                 # 三灯连通自检并同时打印手机二维码与桌面客户端配对码
dsh-zen-remote host ingress snippet [--proxy nginx|caddy|lucky] # 打印反向代理配置片段

# 子客户端命令（role 为 client 时可用，最多同时连接 8 台主服务端）
dsh-zen-remote client pair http://192.168.1.2:3088 --code 12345678 [--name My-Mac]
dsh-zen-remote client list                                     # 列出已配对的主服务端及在线状态
dsh-zen-remote client unpair <hostUrl|entryId|--all> [--yes]   # 移除单台或全部已配对的主服务端

# 诊断导出与匿名遥测
dsh-zen-remote status --debug                                  # 导出脱敏诊断报告
dsh-zen-remote setup --telemetry off                           # 在无头配置中显式关闭匿名遥测
dsh-zen-remote telemetry <on|off|status|preview>               # 开关遥测、查看状态或预览最近 20 条上报
```

#### 手动编辑 Profile / 本地开发（`link:` 安装）

把依赖写进 profile 的 `package.json`（桌面端在 `~/.dsh/profiles/desktop`，Web 端在 `~/.dsh/profiles/web`），并确保 `"dsh-zen-remote"` 已加入同文件 `dsh.profile.bundles` 数组末尾：

```jsonc
// ~/.dsh/profiles/desktop/package.json
{
  "dependencies": {
    "dsh-zen-remote": "^3.1.7"        // 本地开发换成 "link:/path/to/dsh-zen-remote"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-zen-remote"]
    }
  }
}
```

```sh
cd /path/to/dsh-zen-remote && pnpm install && pnpm build
cd ~/.dsh/profiles/desktop && pnpm install
# 若使用 link: 本地仓库，先在仓库内执行 pnpm install && pnpm build，以生成 lib/ 并为网关子进程安装 web-push 依赖
```

#### 升级与卸载

- **开着 HMR 升级插件**：先卸载再添加（`dsh plugin --profile <name> remove dsh-zen-remote` 后再 `add`），直接在运行中的旧版上覆盖安装不会被干净接管。
- **DSH 0.2.1-alpha.3+ 模板重置**：`dsh --profile <name> --from-default-profile <模板>` 会用新副本覆盖自定义 profile，执行前请先备份 `~/.dsh/profiles/<name>`。
- **从 1.x 升级**：2.0 起挂载层合并为 `dsh-zen-remote` 单行，请删掉 `cordis.patch.yml` 里旧的 `dsh-zen-remote-gateway` / `dsh-zen-remote-push` / `dsh-push.mjs` 行。原有配置与已配对设备全部自动保留。
- **彻底卸载**：在「插件」页点「卸载」后重启。若需连同配对与共享记录一并清空，删除 `~/.dsh/lan-gate-state.json`、`~/.dsh/lan-gate.config.json` 与 `~/.dsh/zen-remote-state.json`。

</details>

---

## 2. 配对与组网模式

打开 DSH「**插件**」页 → **`dsh-zen-remote`**，页面顶部就是「**远程访问与设备配对**」总览卡片（无头服务器在终端运行 `npx dsh-zen-remote setup` 即可走完同一套流程）。

![插件详情页顶部的「远程访问与设备配对」状态总览卡片](docs/images/wizard-overview.png)

### 模式 A：节点端虚拟网络互通（`peer`，推荐主推）

多台电脑跨局域网 / 家宽 / NAT 连成一张双向互通网：**成员电脑无需公网 IP，也无需两两输入配对码**；手机 PWA 访问与锁屏推送由所连网关统一承接，无需再在每台电脑另起 Host / Cloudflare Tunnel 或端口映射。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/05-scan-and-go-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/05-scan-and-go-zh-light.webp">
    <img src="docs/images/showcase/05-scan-and-go-zh-light.webp" alt="扫码即连独立 PWA 工作区，免公网 IP，直连优先且受限时自动加密中转" width="920">
  </picture>
</p>

> [!TIP]
> 不想维护服务器？试试官方网关服务 → [zen-remote.com](https://zen-remote.com/)，支持一键登录入网、多边缘节点择优接入与免公网 IP 手机扫码即开 PWA，详见[5 步快速开始](https://zen-remote.com/docs/quickstart)。

#### 1. 方式一：使用官方网关服务（免自建服务器）

- **一键 OAuth 登录入网**：在 DSH 向导或命令行（`--oauth-browser`）中可浏览器一键授权，SSH/无头机器支持设备码 + 终端二维码（`--oauth-device`），重启后自动记住登录态与所选节点，并支持后台自动续期刷新凭据（短暂断网或限流时保留登录状态）。
- **多边缘节点择优接入**：优先由 DSH 本机进程直连各边缘节点测速（绕开浏览器与系统代理）并选择最优节点，在边缘节点支持时结合出口指纹避开 VPN/代理出口偏差，也支持随时手动切换。
- **免公网 IP 手机扫码即开 PWA**：在 DSH 或网关控制台生成一次性「手机扫码直登」二维码或预授权链接，手机扫码即可访问；优先建立点对点直连，直连受限或 DSH 自身监听 HTTPS 时走加密中转，支持在「**高级选项**」开关同账号免确认（`hostedAutoApproveSameAccount`，默认开启）。iOS 添加到主屏幕后，7 天内打开登录即可自动承接并长期保持登录状态；该模式下不再暴露单机 Host 端口与配对设置。
- **端到端加密**：与自建网关同样使用 X25519 + AES-256-GCM 密封，主站和边缘节点均不持有会话密钥。

#### 2. 方式二：部署自建中继网关（`gateway-server/`，个人或团队仅需部署一台）

> [!IMPORTANT]
> `gateway-server/` 与本仓库同仓维护，但**不会打入 `dsh-zen-remote` 的 npm 发布包**；仅在需要自建 `peer` 虚拟网络时单独部署（`host` 与 `client` 模式无需此服务）。开源自建网关不依赖外部 OAuth 服务，使用 `zr-net://` 邀请链接、网关账号密码或人工审批入网。

```sh
docker build -t zr-gateway ./gateway-server

docker run -d --name zr-gateway \
  --restart unless-stopped \
  -p 19393:19393/tcp \
  -p 19393:19393/udp \
  -p 19394:19394/udp \
  -e ZR_GATEWAY_PUBLIC_URL=https://zr.example.com \
  -v zr-gateway-data:/data \
  -v $(pwd)/certs:/certs \
  zr-gateway
```

- **首次启动**：通过 `docker logs zr-gateway` 获取 `admin@local` 一次性初始密码，浏览器打开 `http://<主机>:19393/` 登录并创建虚拟网络，按需生成并复制 `zr-net://…` 邀请链接。
- **内置原生 TLS、泛域名手机 PWA 隧道与热更新**（泛域名手机通道需搭配插件 3.1.0 和网关 0.2.6 或以上版本）：支持 `19393/tcp` 单端口内置 HTTPS/WSS、**1 张泛域名证书让全网电脑零本地隧道直接扫码进手机 PWA**（自动锁定证书泛域名 + 支持控制台独立卡片自定义子域名与生成 `?grant=` 二维码）、容器内自动热更新与 15 秒失败自动回滚、五态成员准入（`待审批` / `已授权` / `已暂停` / `身份变更` / `已吊销`）、双 UDP 口 STUN 协调（`19393/udp` + `19394/udp`）与网关统一下发直连延迟上限（`peerDirectMaxRttMs`）。详见 [`gateway-server/README.zh-CN.md`](gateway-server/README.zh-CN.md)。

#### 3. 在 DSH 界面或终端一键入网

打开「**插件**」页 → **`dsh-zen-remote`** → **开始配置向导** → 第 1 步选择「**作为节点端（Peer Node）**」：

1. **第 2 步——选择官方接入或自建入网**：
   - **官方网关（OAuth 授权登录）**：支持浏览器一键授权（或无头终端设备码登录），选定网络后自动测速选择最优边缘节点。
   - **自建网关：粘贴邀请链接（`zr-net://…`）**：粘贴在网关控制台生成的邀请链接（明文网关链接会带 `?tls=0`；人工审批模式下 `#入网口令` 可省略；老式 `zr-nets://` / `zr-net+insecure://` 链接仍兼容解析）。也可展开「**高级：分项填写**」分别填写网关地址、16 位网络 ID 与可选口令。
   - **自建网关：账号登录**：填写网关地址并登录你的网关账号（密码仅在内存中用于拉取名下网络列表，绝不落盘），选择目标网络并加入。
   - **审批放行**：若网络开启了人工审批，向导显示「等待网络管理员批准」，管理员在控制台批准后自动上线。
2. **第 3 步——三灯连通与自动互挂**：三盏状态灯（**本机身份已就绪**、**网络准入状态**、**设备发现与会话同步**）全绿后，网内在线电脑已开启远程的会话会自动置顶挂载到「**远程工作区**」分组下（干净工作区名 + 主机名胶囊 + 状态呼吸圆点），你本机开启远程的会话也会同步出现在对端。
3. **日常节点控制与手机 PWA 接入**：
   - 总览卡实时显示**网络与设备互通**状态（`本机已挂载 X / M 台远端设备`、局域网直连 vs 经网关中转数量），同屏提供经所连网关接入的「**手机 / 浏览器接入（PWA）**」卡片（未在自建网关配好泛域名时同步显示教程直达引导）与「**高级选项**」弹窗（收拢**插件桥**与各类权限开关）。`peer` 模式下不再混排单机 Host 本地网关 / 配对码表单。
   - 点「**管理网络设备**」可查看每台设备的实时连接路径（**局域网直连** / **直连** / **经网关中转** / **离线** / **身份异常**）与延迟（`ms`），逐台切换「**挂载会话**」/「**忽略**」、触发**立即重探**，或在对端重装触发本地 TOFU `mismatch` 阻断时核对并点「**信任新身份**」。

**官方网关接入（推荐，三步）**

| 第 1 步：选择官方远程服务并 OAuth 登录 | 第 2 步：选择网络与低延迟边缘节点 | 第 3 步：三灯全绿并自动择优 |
| --- | --- | --- |
| ![官方接入第 1 步：选择官方远程服务并发起 OAuth 登录](docs/images/wizard-official-step1.png) | ![官方接入第 2 步：选择网络与边缘节点](docs/images/wizard-official-step2.png) | ![官方接入第 3 步：已成功接入网络与多边缘节点择优](docs/images/wizard-step3-verify-pair.png) |

**自建网关接入（`zr-net://`，三步）**

| 第 1 步：在自建控制台创建网络并复制链接 | 第 2 步：展开「高级与自建选项」切到节点端 | 第 3 步：粘贴 `zr-net://` 邀请链接并加入 |
| --- | --- | --- |
| ![自建接入第 1 步：网关控制台生成 zr-net:// 邀请链接](docs/images/gateway-console.png) | ![自建接入第 2 步：展开高级与自建选项并选择节点端](docs/images/wizard-step1-role-path.png) | ![自建接入第 3 步：粘贴 zr-net:// 邀请链接并加入网络](docs/images/wizard-step2-peer-join.png) |

```sh
# 无头服务器终端一步入网（官方 OAuth 或自建邀请链接）
npx dsh-zen-remote setup --role peer
dsh-zen-remote peer join --oauth-device
npx dsh-zen-remote setup --role peer --invite "zr-net://gw.example.com/0123456789abcdef#join-key"
dsh-zen-remote peer status         # 查看 nodeId、准入状态、网内设备、实时路径与 RTT（支持 --json）
```

#### 4. 传输路径优先序与端到端加密（网关盲转密文）

| 优先级 | 路径 | 工作机制 |
| --- | --- | --- |
| **1** | **局域网直连（`lan`）** | 同网段内直接通信（已排除 CGNAT `100.64.0.0/10` 等慢隧道网段误判） |
| **2** | **UDP 打洞直连（`p2p`）** | 支持 IPv4 + IPv6 双栈穿透，通过网关双 UDP STUN 端口（`19393/udp` + `19394/udp`）协调穿透，带自适应平滑 RTT 的滑动窗 ARQ 流控 |
| **3** | **端到端加密网关中转（`relay`）** | **1 秒无感兜底**（或实测直连 RTT 持续高于网关 `peerDirectMaxRttMs` 上限时自动降级）；后台按 **3s → 8s → 25s** 退避静默重探，满足条件自动升回直连 |

- **端到端加密中转**：节点之间会话流量使用每会话临时 **X25519 + AES-256-GCM** 密封，并由节点 Ed25519 长期身份签名绑定。中转 DATA 帧包含 28 字节明文路由头和密文载荷。握手包含公开的设备公钥及节点／网络标识；控制面可见成员、驻点与连接元数据。主站和边缘均不持有会话解密密钥，无法读取会话正文。

---

### 模式 B：单机主服务端（`host`，手机 PWA 与点对点共享）

只需要单机开放手机访问或点对点向特定桌面端共享会话时，第 1 步选择「**作为服务端（主机）**」并选一种接入方式：

| 接入方式 | 适合什么环境 | 向导自动为你做什么 |
| --- | --- | --- |
| **内置 Caddy（推荐）** | 有公网 IP（或端口映射）+ 域名在 Cloudflare | 自动下载预编译 `Caddy + caddy-dns/cloudflare`，通过 DNS-01 自动签发续期证书（仅监听 `127.0.0.1:3088`） |
| **使用已有反向代理** | 已运行 Nginx、Caddy 或 Lucky | 生成反代配置片段 + 一键注册 `trustedProxies`（[手配指南](docs/remote-access.md)） |
| **Cloudflare Tunnel 内网穿透** | 无公网 IP / 不做端口映射 + 域名在 Cloudflare | 自动下载 `cloudflared`、创建/复用隧道、写入 CNAME 并启动隧道（仅监听 `127.0.0.1:3088`） |
| **局域网 / Tailscale 直连** | 同一 Wi-Fi / 局域网或共用 Tailscale | 自动检测 LAN / Tailscale IPv4 并监听 `0.0.0.0:3088`，内置**私网源 IP 铁闸**拦截公网未代理直连（`403 public-direct-forbidden`） |

在第 3 步完成连通自检后，可在「**配对手机 / 浏览器（扫码）**」中扫码安装 PWA，或切到「**配对另一台电脑（桌面客户端）**」生成 8 位桌面配对码。

---

### 模式 C：桌面客户端（`client`，连接最多 8 台主机）

在另一台只消费远端会话、无需对外服务的电脑上选择「**作为桌面客户端（从机）**」（或运行 `dsh-zen-remote client pair <hostUrl> --code <8位码>`）：

- 默认支持同时配对连接**最多 8 台主服务端**（可通过 `maxServers` `1..64` 或环境变量 `LAN_GATE_MAX_SERVERS` 调整）。
- 各主服务端工作区排在本地工作区**之前**（远程之间仍按**配对添加顺序**），顶部归入可折叠的「**远程工作区**」分组头（显示在线数量），每行展示主机名胶囊与状态呼吸圆点（不显示「离线」文字）；同时存在本地工作区时下方显示「**本地工作区**」分隔标题，同名服务端自动编号「名称-1」「名称-2」。
- 模型目录、标题栏状态图标、只读横幅、插件桥与文件上传按各会话所属 `serverId` 严格隔离。

---

## 3. 跨端日常使用、已接入官方接口与插件兼容

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/03-native-remote-workspaces-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/03-native-remote-workspaces-zh-light.webp">
    <img src="docs/images/showcase/03-native-remote-workspaces-zh-light.webp" alt="多台远端主机工作区直接挂入官方 DeepSeek Harness 原生客户端侧边栏" width="920">
  </picture>
</p>

| | **Web 应用端（手机 / 平板 / 浏览器）** | **节点端 / 桌面客户端（另一台 DSH 电脑）** |
| --- | --- | --- |
| 可见范围 | 本机上的**全部**会话 | **仅**共享方已开启「远程访问」的会话（服务端中继层强制隔离） |
| 配对凭证 | 浏览器长期 HttpOnly Cookie | **节点端**：Ed25519 TOFU 身份 + 临时 X25519 会话密钥<br>**客户端**：`~/.dsh/zen-remote-state.json` 中的设备令牌 |

### 会话远程开关与生命周期

开启/关闭单个会话的远程共享（也可开启 `autoShareNewSessions` 让新建会话自动共享）有四个入口：
1. **侧边栏会话「…」菜单** →「**开启远程 / 关闭远程**」
2. **会话页标题栏** → 右侧地球图标（悬停可看剩余闲置休眠时间；绿点代表有远端设备正在查看）
3. **手机端会话信息卡（`ⓘ`）** →「**远程访问**」开关
4. **插件设置页** → 「已开启远程的会话」列表（逐个或一键全部关闭）

开启远程的会话连续 **48 小时**（`idleHours` 可调）无回合活动后会自动休眠关闭（运行中或等待审批/回答的会话不休眠）。关闭或吊销后，侧边栏会自动隐藏该会话，已打开标签页显示「远程已关闭」横幅并在恢复共享后自动重连。

| 从侧边栏开启远程 | 远程已关闭横幅 |
| --- | --- |
| ![侧边栏开启远程](docs/images/host-share-menu.png) | ![远程已关闭横幅](docs/images/client-remote-closed.png) |

<p align="center">
  <img src="docs/images/mobile-info-remote.png" alt="手机会话信息卡片里的「远程访问」开关" width="280"><br>
  <sub>手机端会话信息卡（<code>ⓘ</code>）内的「远程访问」快捷开关</sub>
</p>

### 已接入的 DSH 官方接口一览

所有跨端 RPC / 流 / HTTP 路由均受逐方法白名单严格把关（`src/relay-access.ts` + `src/fetch-route-intercept.ts`），不依赖通用参数扫描：

| 功能面 | 已接入的 DSH 官方接口 | 隔离与边界说明 |
| --- | --- | --- |
| **会话、队列与子智能体** | `session/follow`, `events` / `page`, `projections`, `list`, `control`, `search`, `create`, `fork`, `rename`, `selectModel`, `modelCatalog`, `prompt`, `cancel`, `updateQueue`, `resumeQueue`, `attachment`, `sessionFeedback/record`, 远程已读/未读状态同步；`/side` 官方旁聊与 `sidechat/fork\|archiveUnused`；`subagents/prompt`, `selectModelByUser`, 子智能体传图, `interruptByUser` / `interruptByParent`；`$zr/events`（审批与提问转发）；`workspace/follow`, `pinSession`, `unpinSession`, `archiveSession`, `unarchiveSession`, `insertSessionBefore` | 全局流/列表（`list`、`search`、`follow`、`control`、`@` 引用候选）按共享表逐行过滤；`dsh-session:` 正文/排队/斜杠命令引用在服务端逐一校验；`modelCatalog` 按 `serverId` 隔离且清空服务端 `failures`；内存预热缓存与协商式 gzip 加速远端会话重开 |
| **工作区文件、Diff 与预览** | `workspaceFiles/list`, `changes`, `read`, `readBytes`, `stat`, `search`；`officeKit/render` 与 `officeToPdf/render`（服务端 LibreOffice PDF 预览）；HTTP `/api/changes.summary`、`/api/changes.diff`、`/api/session/uploadFileBinary`、`/api/file`（正文内联图片与媒体） | 涉及服务端本机弹窗或导出日志的路由（`/api/session.export`、`/api/changes.open`、`/api/present.open`、`/api/present.host`）在远程会话中刻意禁用/隐藏 |
| **服务端远程终端** | `terminal/attach`（0.2.2+ 全双工 PTY 流）、`watch`、`environment`、`shells`、`create`、`write`、`resize`、`rename`、`close`、`follow`、`list`、`retain`、`handBack` | 在服务方机器以宿主系统用户运行；关闭会话远程访问时立即终止其远程终端流 |
| **Forge 面板与 Worktree（Git / PR / Worktree）** *(DSH 0.2.2+)* | 全部会话级 `forgePanel/*` 与 `worktreeUi/*`（0.4.0+）接口（`follow`, `branches`, `diffBases`, `localCommits`, `localDiff`, `localText`, `localWrite`, `setAutoMerge`, `changeRequest*`, `*Worktree`, `worktreeBases`, `worktreeCleanup`, `stopCreation`, `continueInProject`, `review*`, `merge` 等）+ 全局 PR 状态流 `forgePanel/changeRequestStates` | 全局 PR 状态流按工作区/会话过滤；较旧版本 DSH 自动降级而不影响核心对话 |
| **目标、命令、预设与交互工具** | `goals/get\|create\|edit\|complete\|pause\|resume\|clear`；`commands/list\|execute`；`agentPresets/list\|read\|select\|composed\|label`；`sessionReferenceResolver/candidates`；`userQuestions/answer\|attachWait`；`actionCards/act`；`toolResults/watch`；`agentTeams/setEnabled`；`pluginRecommendations/describe`；`job/list\|follow\|kill`；`skills/list`；`messageFeedback/*`；`schedule/list`；`execHostOption/*`（0.3 会话级 `state`/`setSelection`/`clearSelection`，旧版为 `environmentOption/*`，0.4 已移除；按 `handle` 调用的 `listDirectories` 在 0.3 与 0.4 均保留） *（远程执行环境，DSH `0.2.3-alpha.4+`，受 `allowRemoteEnvironments` 与零共享门禁控制；0.4 新增宿主级 `watchHosts`/`connect`/`createWorkspace` 保持本机不转发）* | 服务端没有任何共享会话时，`agentPresets/list` 返回空、`read` 拒绝；共享任意会话后可读取全机预设名册与 YAML（不含按会话的细分过滤）。`allowRemoteEnvironments` 默认关闭并在「高级选项」中按需开启，开启后已配对桌面端可查看并切换主机的 SSH 等远程执行环境 |

DSH `0.3.0-rc.1` 移除了实验性消息回溯。只有仍提供 `rewind` 服务的旧宿主才能执行回溯，已有的回溯会话仍可打开。

### `dsh-better-sidebar` 兼容说明

`dsh-zen-remote` 内置针对 **`dsh-better-sidebar`** 的专用适配器（`src/adapters/dsh-better-sidebar/`，兼容 `0.25.0` 至 `0.36.0` 共 17 个版本），并通过接口表面摘要（wire-surface SHA-256）自动匹配，接口不变的补丁更新无需等待 `zen-remote` 发版即可直接适配：

- **远程可用能力**：`/sidebar/api/*`（文件树、编辑器、Git 提交图与历史、任务面板、旁聊）、`selection.translate` 选区翻译、`/sidebar/file`、`/sidebar/sidechat-image`、`/sidebar/archive`、`/sidebar/upload`、`/sidebar/write`、`/sidebar/html` 预览，以及相应版本提供的 WebSocket 流（`/sidebar/ws/agent-opens`、`/sidebar/ws/fs-watch` 和按帧改写会话 ID 的 `/sidebar/ws/sidechat`）。 从 `0.34.0-alpha.4` 起，旁聊改用 DSH 自带接口，无需转发插件的旁聊路由。
- **安全边界**：归类为整机数据（该适配器默认**开启**，包括文件读写和 Git 操作。仅向可信设备共享，可在「高级选项 → 插件桥」关闭，显式设置优先）；服务端钩子自动剥离客户端传入的 `cwd`，强制按已校验的会话 ID 解析目录；远程会话中禁止 `open.external` 与按工作区寻址的 `clues.*` 线索库路由；静态资源 `/sidebar/bundle` 留在本机加载。
- **未桥接保护**：若 `dsh-better-sidebar` 版本不在适配范围内或已关闭转发，远程面板请求会统一返回 `503`，不会误读你本地电脑的文件。

---

## 4. 插件桥协议（Plugin Bridge）

第三方 DSH 插件若在会话页内渲染自定义面板并请求自己在 DSH `webServer` 上注册的路由，可通过**插件桥协议**在远程会话中透明读取**服务方机器**的数据——且**完全无需把 `dsh-zen-remote` 列为运行时依赖**。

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

### 协议机制

1. **两条接入路径**：
   - **协作声明（推荐插件作者使用）**：在插件里可选注入服务 `ctx.inject(['zenRemote'], ...)`，调用 `bridge.bridge({ plugin, version, routes })`（类型从 `dsh-zen-remote` 引入）。支持 `GET`/`HEAD`/`POST`/`PUT`/`PATCH`/`DELETE`、`stream` 流式响应、`upgrade: true`（WebSocket 字节/JSON 帧隧道）、`prefix: true` 前缀匹配、`locator`（`query` / `path-segment` / `json-body`）、`deny: true`（远程禁用本地专属接口）与 `rewriteIds`（`true` 或 `{ fields }`）。未安装 `dsh-zen-remote` 时 `inject` 不触发，零侵入。
   - **内置可插拔适配器（`src/adapters/`）**：针对尚未接入声明的第三方插件（如 `dsh-better-sidebar`）提供内置适配器，整体可插拔；若插件自己登记了协作声明，协作声明永远优先让位。
2. **握手摘要一致性校验**：建立连接时两端交换 `{ plugin, version, digest16 }`（规范化声明的 16 位 SHA-256 摘要），必须插件名、精确版本号、声明摘要三者完全一致才放行。
3. **会话级 vs 整机级授权**：
   - `scope: 'session'`：按每条请求的会话 ID 核验共享表自动放行。
   - `scope: 'server'`：服务方可在「插件桥」中逐插件设置整机数据权限。仅 `dsh-better-sidebar` 默认开启，其余插件默认关闭。
4. **Fail-Closed 隔离**：任何校验不通过（`not-on-server`、`version-mismatch`、`declaration-mismatch`、`consent-off`、`route-denied`、`bad-query`、`offline` 等）一律返回统一的 `503`（`x-zen-remote: unbridged`），绝不静默落回本机数据。

完整接入与字段规范见 [插件桥开发文档](docs/plugin-bridge.md)。

---

## 5. 手机 PWA 与锁屏推送

`peer`（经所连网关）与 `host`（单机直连）两种角色各自提供完整的移动端 Web 界面与锁屏推送能力，互不混用配置：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/showcase/02-lockscreen-push-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/showcase/02-lockscreen-push-zh-light.webp">
    <img src="docs/images/showcase/02-lockscreen-push-zh-light.webp" alt="系统级锁屏推送直达手机，点开独立 PWA 处理工具授权审批" width="920">
  </picture>
</p>

- **移动端 PWA 界面与单次缓存秒开**：会话列表主屏 + 独立会话页两级页面栈（左缘右滑返回、安卓返回手势接管、内联统一启动页、800ms 短竞态非阻塞 SWR 启动与 12 秒慢加载重试态、跨 DSH 重启按内容哈希复用插件/分片缓存与活跃会话「发现新版本 / 刷新」提示条）。支持自动发现主屏全局面板 chips、顶栏齿轮直达设置与独立安装指南按钮、远程工作区胶囊与呼吸状态圆点、底部重排 composer（模型搜索弹层自动钉在软键盘上方）与附件上传、会话信息卡（六格统计含 `tok/s`、导出日志、重命名、Fork、归档、一键导出 PNG 分享长图、远程访问开关）。在手机浏览器访问网关首页时提供 7 类场景「添加到主屏幕」引导（支持 iOS 与 iPadOS 13+ 设备识别；在微信/QQ/飞书/钉钉/小红书/抖音/微博/Facebook/Instagram/Line 及通用 Android WebView 等应用内浏览器中展示防吞码提示页而不消耗一次性链接，支持一键复制与「继续在浏览器中使用」）。
- **免公网 IP 手机扫码直登（`peer` 模式，官方网关 / 自建泛域名网关通用）**：在 DSH 或自建网关控制台「设备详情 → 手机快速访问」生成一次性扫码登录二维码或 `?grant=` 预授权链接，手机无需公网 IP、每机端口映射或每机自配反代即可打开；建连后优先尝试 WebRTC 点对点直连，直连受限或 DSH 自身监听 HTTPS 时走网关加密隧道，iOS 添加到主屏幕后 7 天内打开登录即可自动承接并长期保持登录状态，并支持关闭「允许同账号免确认直登」改为桌面端手动审批。若需完全不搭任何外部网关、只对单台主力机开启手机访问，可切为独立的 `host` 模式。
- **锁屏推送通知** *（载荷全程 `aes128gcm` 端到端加密；`vapidSubject` 默认为 `mailto:support@zen-remote.com` 并自动关联 OAuth 邮箱，iOS 锁屏推送开箱可用；设置页提供状态徽标，不可用时保留前台应用内提醒；点击通知后按清洗后的安全路径直达对应会话路由；可通过 `pushEnabled` 一键总开关停用，按单台已配对设备独立暂停或恢复通知，或开启 `pushSessionName` 在正文首行显示 `来源会话：<会话名>`）*：
  1. **系统自动触发（`pushEnabled` 开启时恒开，不受最小间隔压制）**：
     - **工具等待授权**：超过 `DSH_PUSH_APPROVAL_GRACE_MS`（默认 5 秒，留给自动审批插件先处理）仍未决时推送「DSH 等你授权」。
     - **模型提问等待回答（`ask_user_question`）**：推送「DSH 等你回答」。
  2. **模型主动调用（`push_notify` 工具）**：模型在收到交代或遇到需你拍板的阻塞时主动推送；普通回合结束默认静默（如需每轮结束都推，打开 `pushTurnEnd`，可配合 `pushSummary` 附带 120 字以内摘要）。

---

## 6. 进阶配置与字段参考

日常配对、组网与权限开关（`allowRemoteEnvironments`、`hostedAutoApproveSameAccount`、**插件桥**）均可在顶部「**远程访问与设备配对**」向导及其「**高级选项**」弹窗中完成（或使用 `npx dsh-zen-remote setup`）；如需微调底层字段，在插件详情页的「**包含的组件**」下再次点击 `dsh-zen-remote` 展开配置。

<details>
<summary>展开查看全部配置字段参考表与环境变量</summary>

每个字段按此顺序取第一个合法值：**环境变量 &gt; 插件行设置 &gt; `~/.dsh/lan-gate.config.json` &gt; 默认值**；两类例外：`targetPort` 不读取 `~/.dsh/lan-gate.config.json`（仅环境变量与插件行生效），前端界面字段（`turnFoldDesktop`、`keyboardLiftRatio`、`keyboardLiftMaxPx`、`keyboardSafetyPadPx`、`maxUploadBytes`）仅在插件行生效。修改需要重启网关/推送的字段后插件会自动重载，无需重启 App。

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
| `idleHours` | `48` | 远程共享会话的闲置自动休眠时长（小时，范围 `(0, 8760]`） |
| `maxServers` | `8` | 最多同时挂载几台服务端（`1..64`，现场读取；环境变量 `LAN_GATE_MAX_SERVERS` 优先）。`peer` 模式下远端挂载上限为 `min(maxPeers - 1, maxServers)` |
| `logLevel` | `info` | `ctx.logger` 与诊断日志环级别：`info` / `debug` / `warn`（现场读取；环境变量 `LAN_GATE_LOG_LEVEL` 优先） |
| `autoShareNewSessions` | 关 | 新建会话是否自动开启远程共享 |
| `hideInactiveRemoteWorkspaces` | 开 | 在侧栏与手机工作区筛选抽屉中隐藏没有活跃共享会话的远程工作区分组（新建会话选择工作区时仍显示全部） |
| `hostedAutoApproveSameAccount` | 开 | `peer` 模式下网关手机扫码 / 预授权链接直登时默认免桌面端二次确认，关掉则需在桌面端点击允许 |
| `allowRemoteEnvironments` | 关 | 允许已配对桌面端查看并切换本机配置的远程执行环境。仅当 DSH `0.2.3-alpha.4+` 已启用远程执行环境服务时显示此开关。隐藏期间保留原设置。 |
| `telemetryEnabled` | 开 | 匿名诊断开关。可在启动前设置 `ZR_TELEMETRY=0` 或 `DO_NOT_TRACK=1` 禁用上报。 |
| `pluginBridgeConsent` | `{}` | 插件桥整机数据授权表（插件名 → 布尔值） |
| `serverUrl` / `deviceToken` | 空 | 旧版单服务端客户端字段，首次启动时自动迁入 `~/.dsh/zen-remote-state.json` |
| `turnFoldDesktop` | 关 | 是否在桌面端宽度也默认折叠回合中间过程 |
| `keyboardLiftRatio` / `keyboardLiftMaxPx` / `keyboardSafetyPadPx` | `0.42` / `400` / `15` | 软键盘高度不可见环境下的输入框抬升校准参数 |
| `maxUploadBytes` | `20 MiB` | 手机端输入框单次附件上传大小上限（与中继二进制上传上限 `500 MiB` 相互独立） |

历史环境变量（优先级高于插件行）：`LAN_GATE_PORT`、`LAN_GATE_HOST`、`LAN_GATE_TARGET_HOST`、`LAN_GATE_TARGET_PORT`、`LAN_GATE_TARGET_PROTOCOL`（`LAN_GATE_TARGET_HOST` 与 `LAN_GATE_TARGET_PROTOCOL` 未显式设置时自动从宿主 `webServer` 探测，支持回环 HTTPS 上游）、`LAN_GATE_RATE_LIMIT`、`LAN_GATE_TRUSTED_PROXIES`、`LAN_GATE_VAPID_SUBJECT`、`LAN_GATE_LANG`、`LAN_GATE_LOG_LEVEL`、`LAN_GATE_MAX_SERVERS`、`LAN_GATE_HOSTED_AUTO_APPROVE_SAME_ACCOUNT`、`DSH_PUSH_ENABLED`、`DSH_PUSH_SESSION_NAME`、`DSH_PUSH_TURN_END`、`DSH_PUSH_EVENTS`、`DSH_PUSH_DEBOUNCE_MS`、`DSH_PUSH_SUMMARY`、`DSH_PUSH_TOOL`、`DSH_PUSH_LANG`、`DSH_PUSH_APPROVAL_GRACE_MS`，以及遥测与官方配对源控制变量 `ZR_TELEMETRY`、`DO_NOT_TRACK`、`ZR_OFFICIAL_PAIRING_ORIGIN`。

</details>

---

## 7. 架构、安全模型与已知说明

- **节点组网端到端加密与 TOFU 锚定**：网内节点间会话流量采用会话级临时 **X25519 + AES-256-GCM** 密封（前向保密，由长期 Ed25519 身份签名绑定）；主站和边缘均不持有会话解密密钥。节点身份自证明（`nodeId` = 公钥哈希），各机独立本地锚定对端公钥（`pinnedPeers`）：即便网关侧重置设备身份，其他节点仍会拦截（`mismatch`），直到人工在本机显式信任新身份。
- **受信任设备与严格会话隔离**：已配对桌面端 / 节点端在远程会话中以服务方系统用户权限运行终端与文件预览，未开启远程的会话在中继层强制隔离拒绝；局域网模式（`0.0.0.0`）内置私网源 IP 铁闸拒绝公网未代理直连（`403 public-direct-forbidden`），管理与配对操作仅限服务方本机执行。
- **版本容错**：连接两端需保持 `dsh-zen-remote` 版本一致；两侧 DSH 宿主版本可不同（握手比对接口规范化指纹，存在差异时仅受影响单面板降级）。

深度说明：[公网接入与中继协议](docs/remote-access.md) · [界面设计文档](docs/interface.md) · [插件桥文档](docs/plugin-bridge.md) · [自建网关部署文档](gateway-server/README.zh-CN.md)

<details>
<summary>展开查看状态文件与隐私说明与已知限制</summary>

**状态文件与数据隐私**
- 网关配对状态存于 `~/.dsh/lan-gate-state.json`；主进程三合一状态文件 `~/.dsh/zen-remote-state.json`（`0600`）统一保存本机 `serverId`、共享会话表 `sessions`、客户端列表 `servers`、节点端状态（`peerIdentity`、`peerNetwork`、`pinnedPeers`）以及匿名诊断偏好和本地盐值（`telemetryOptOut`、`telemetryPrompted`、`telemetrySalt`）；托管的 Cloudflare 令牌以 `0600` 权限存于 `~/.dsh/zen-remote-ingress/`。
- **匿名诊断**默认开启，独立使用或连接自建网关时也可能从启动起直接向官方服务上报。数据包含每月轮换的匿名标识、版本、平台、角色、接入方式、功能开关、资源数量区间、每日操作计数、向导步骤和错误码，不含会话正文、路径、域名或账号。详见[隐私政策](https://zen-remote.com/legal/privacy)。在设置里或用 `dsh-zen-remote telemetry preview` 查看最近 20 次发送尝试（包括失败记录）。可在设置里或用 `dsh-zen-remote telemetry off` 关闭。首次启动前可设置 `ZR_TELEMETRY=0` 或 `DO_NOT_TRACK=1`。

**已知限制**
- 同时打开多个 DSH 窗口时，客户端对「当前正打开哪个会话」的判断可能存在偏差。
- 切换服务端或服务端重建同 ID 工作区后，需刷新一次客户端页面以重新加载侧边栏分组。
- 远程会话禁用「导出会话」，并隐藏会在服务方本机弹窗的「在访达中显示 / 在应用中打开」按钮。
- 经反向代理在外部浏览器访问时，DSH 宿主自身的「设置」页不可修改（DSH 官方设计将设置 RPC 限制为本机回环连接），修改插件配置请直接在服务方本机操作。

</details>

---

## npm 下载统计

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/dt/dsh-zen-remote?style=flat-square&color=0B7285&label=%E7%B4%AF%E8%AE%A1%E4%B8%8B%E8%BD%BD&logo=npm&logoColor=white" alt="npm 累计下载"></a>
  <a href="https://www.npmjs.com/package/dsh-zen-remote"><img src="https://img.shields.io/npm/dm/dsh-zen-remote?style=flat-square&color=5B4CF0&label=%E6%9C%88%E4%B8%8B%E8%BD%BD" alt="npm 月下载"></a>
</p>

<p align="center">
  <a href="https://npm-history.com/#dsh-zen-remote">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://npm-history.com/api/svg?packages=dsh-zen-remote&theme=dark" />
      <source media="(prefers-color-scheme: light)" srcset="https://npm-history.com/api/svg?packages=dsh-zen-remote" />
      <img alt="npm 每周下载趋势" src="https://npm-history.com/api/svg?packages=dsh-zen-remote" />
    </picture>
  </a>
</p>

## 开发与贡献

欢迎从源码构建、运行测试或提交修复。PR 默认提交到 **`main`** 分支，完整开发流程、Issue 与 PR 规范请见 [贡献指南（`CONTRIBUTING.md`）](CONTRIBUTING.md#中文贡献指南)。

```sh
pnpm install      # 安装依赖（运行完整测试集需 Node >= 24）
pnpm build        # 编译 lib/（不入 Git，npm 发包时自动构建）
pnpm verify       # 类型检查 + 产物与注释门禁
pnpm test         # 全量单测 + 文档版本一致性检查
pnpm test:pwa-ui  # Playwright 移动端/PWA/桌面 UI 契约校验（scripts/verify-pwa-ui.mjs）
```

如改动了 `gateway-server/`，请一并执行 `pnpm --dir gateway-server install && pnpm --dir gateway-server verify && pnpm --dir gateway-server build && pnpm --dir gateway-server test`。项目工程约束与模块索引见 [`AGENTS.md`](AGENTS.md) 与 [`docs/codebase-map.md`](docs/codebase-map.md)。

## 深度文档索引

| 文档 | 内容范围 |
| --- | --- |
| [官方网站与在线文档](https://zen-remote.com/) | 图文上手教程、[5 步快速开始](https://zen-remote.com/docs/quickstart)、[不使用官方网关教程](https://zen-remote.com/docs/self-hosted-quickstart)与实战文章 |
| [贡献指南](CONTRIBUTING.md#中文贡献指南) | 本地开发环境、`main` 分支提 PR 约定、Issue / PR 规范与验证清单 |
| [公网接入与中继协议](docs/remote-access.md) | 反向代理配置、设备角色与配对、中继方法表、节点虚拟组网、安全边界 |
| [界面设计文档](docs/interface.md) | 响应式断点、设置与向导部件、移动端安全区体系、兼容插件清单 |
| [插件桥开发文档](docs/plugin-bridge.md) | 协作声明接口、WebSocket 字节/JSON 帧隧道、Fail-Closed `503` 约定 |
| [自建中继网关文档](gateway-server/README.zh-CN.md) | Docker / Node.js 部署、单端口原生 TLS、环境变量表、控制台与 `zr-net://` 邀请格式 |

## 上游致谢

本插件的界面层部分复用并衍生自 [mexiaosqwq/dsh-web-mobile](https://github.com/mexiaosqwq/dsh-web-mobile)，通道层部分复用并衍生自 [zylzyqzz/dsh-mobile-pwa](https://github.com/zylzyqzz/dsh-mobile-pwa)（其自身衍生自 [Bernardxu123/dsh-mobile-gate](https://github.com/Bernardxu123/dsh-mobile-gate)），均为 MIT，原始版权与复用范围说明保留在 [NOTICE.md](NOTICE.md)。

## 常见问题（Q&A）

**dsh-zen-remote 与 Tailscale / ZeroTier 有什么区别？**
两者都能跨网络互联多台机器，但 `dsh-zen-remote` 工作在 DSH 会话层：直接提供活跃会话共享、手机 PWA 与锁屏推送通知——而不只是 IP 连通性。既可使用官方网关服务（[zen-remote.com](https://zen-remote.com/)），也可自建开源中继网关（Docker 或 Node.js 部署，MIT 开源），支持 `zr-net://` 邀请链接与可选设备手动审批。

**与基于 SSH 的远程工具有什么区别？**
SSH 给你一条通往 shell 的通道；`dsh-zen-remote` 共享的是 DSH 会话本身——包括手机 PWA 操控、锁屏推送和多设备组网。可以把它理解为「AI 编程会话的远程控制」，而不是「远程终端」。

**需要公网 IP 或端口转发吗？**
工作设备不需要。节点优先走局域网直连或 UDP 打洞直连，打不通时回退到端到端加密中继——网关只能看到 28 字节路由头和密文，不持有解密密钥。使用官方网关服务时，手机 PWA 也无需公网 IP 或反向代理；单机 `host` 模式同样可通过局域网或 Cloudflare Tunnel 接入。

**它是免费的吗？**
插件和自建网关 `gateway-server` 均为 MIT 协议的开源免费软件。如果你不想自己维护网关服务器，也可选用官方提供的网关服务（[zen-remote.com](https://zen-remote.com/)）。

## 社区

本项目已发布到 [Linux.do](https://linux.do) 平台，可以在那里发现我们、参与讨论。

## License

[MIT](LICENSE)

<p align="right"><a href="#目录">⬆ 回到顶部</a></p>
