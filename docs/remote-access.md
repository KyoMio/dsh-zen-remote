# 公网接入（通道半边详解）

> `dsh-zen-remote` 的通道半边完整文档：反代对接、设备角色与配对流程、环境变量、管理 API、远程中继、节点组网、推送、安全边界。
> 安装与快速上手见[根 README](../README.zh-CN.md)；界面侧细节见 [interface.md](interface.md)。
> 网关基座衍生自 MIT 的 [`dsh-mobile-gate`](https://github.com/Bernardxu123/dsh-mobile-gate)。

---

## ✨ 特性

| 模块 | 说明 |
| --- | --- |
| 🔑 **公网身份** | 网关只监听 `127.0.0.1`，放在你自己的反代后面；新设备用配对码换取长期设备令牌（Web 应用端存 Cookie `lg_device`，桌面应用端拿 JSON 令牌），身份跟着令牌走，与来源 IP 完全无关 |
| 👥 **设备角色** | 配对码生成时绑定角色：**Web 应用端**（手机/平板/浏览器，经网关访问全部会话）与**桌面应用端**（另一台 DSH 桌面端、zen-remote 子客户端角色，只能访问中继前缀、只见已共享会话）。拿错通道用码会被明确拒绝且不消耗码 |
| 📡 **远程中继** | 桌面应用端与主服务端之间走 zen-remote 自己的中继协议（HTTP 单次调用 + NDJSON 流式订阅），服务端按「方法允许清单」逐请求复核会话归属，未共享会话的数据一步都出不来 |
| 🕸️ **节点组网** | `role: peer`：一条 `zr-net://` 邀请链接加入自建虚拟网络，网内电脑自动双向发现并把已开启远程的会话挂进彼此侧边栏；局域网 / UDP 打洞直连优先，1 秒无感降级网关端到端加密中转；详见下方[「节点端（peer）与虚拟网络组网」](#️-节点端peer与虚拟网络组网) |
| 📱 **真 PWA** | `manifest.json` + service worker：反代带来 HTTPS 后，手机浏览器「添加到主屏」真正生效，全屏独立窗口运行，带图标/启动屏/主题色；冷启动时直接呈现统一启动页 |
| 🌐 **离线可用** | service worker（`SHELL_CACHE` v8 / `NAV_CACHE` v7 / `PLUGIN_CACHE` v1）：静态壳与**所有内容寻址 URL**（Vite 文件名哈希、DSH 带 `?rev=<构建修订>`（mtime/ctime/size 的 sha1 截断）的插件批次）缓存优先，二次冷启动走 800ms 短竞态非阻塞 SWR 交付壳，其余（无哈希 JS/CSS、API、页面 HTML）一律网络优先——新版本换 URL 而不是换同一个 URL 下的内容，手机上既快又不会残留旧 CSS |
| ⚡ **首帧不白屏** | 网关把启动页内联进首帧 HTML，手机首页有可用的会话列表或已确认的空状态时直接切换。显式桌面设备不注入，宽度达到 1024px 时隐藏 |
| 👆 **触屏手势** | 捏合缩放字体（可重置）；左缘返回手势已让位给界面半边（见下方「分工」），下拉刷新已整体移除（误触发全页重载会把人从对话中间弹回列表） |
| 🔔 **卡住了就推送** | 真 Web Push（VAPID 签名 + aes128gcm 加密）。默认只在**真正需要你**的时候推：某个工具在等授权、模型在等你回答问题。「回合结束」默认不推（设 `DSH_PUSH_TURN_END=1` 打开）。通知里默认不带对话内容 |
| 🛎️ **`push_notify` 工具** | 模型可主动调用的推送工具（由推送半边注册）：任务中途要用户拿主意、跑到关键节点、或出错需要人来处理时，模型自己决定推一条到锁屏。纪律写在工具描述里明确要求模型别高频用；宿主侧再兜底限流（同会话 60 秒最多 1 条、全局每小时最多 20 条），超额直接不发送、不报错。同样是 aes128gcm 端到端加密，推送服务器只见密文，暴露面只有你自己的锁屏。`pushTool` 关掉（或 `DSH_PUSH_TOOL=0`）可整体关闭；宿主没装工具注册服务（`ctx.tools`）时自动跳过，不影响插件其余功能 |
| 📐 **触屏布局** | 本仓库只留壳级规则（iOS 输入框防缩放、安全区滚动补偿、代码横向滚动）——排版类规则（44px 触摸目标、弹窗、composer 外观等）已交给界面半边，见下方「分工」——桌面零影响 |
| 🔒 **桌面不受影响** | 所有规则都以 `html:not([data-lan-device="desktop"])`（或带同样排除条件的 `@media`）为根——只有显式标成「桌面」才会被排除，其余（包括真机默认的「自动」）都生效 |
| 🛡️ **管理面本机独占** | 生成配对码、管理设备、触发推送——这些接口只认本机直连，经反代进来的请求一律 403。2.0 起管理操作全部从 DSH「插件」页的设置区块发起（插件后台代为调用），`/lan-gate/admin` 页面只剩一段指向设置页的说明 |

---

## 🏗️ 架构

```
公网设备(手机/电脑) --HTTPS--> 你自己的反代(nginx/Caddy，负责 TLS 终结)
                                       │  HTTP + X-Forwarded-For/Proto
                                       ▼
                     网关(独立 Node 子进程 · 默认只监听 127.0.0.1:3088)
                                       │
        ┌──────────────────┬───────────┴──────────────┬─────────────────────────┐
        │                  │                          │                         │
   未配对设备         Web 应用端(已配对)              桌面应用端(已配对)          本机直连(无 X-Forwarded-* 头)
   → 任意路径都跳配对页  → 反代到 DSH(自动发现的          → 只放行中继前缀             → 管理页(只剩说明)/管理 API
     提交配对码换令牌     实际端口)，带设备标记头            /_dsh/zen-remote/relay/*     /lan-gate/status /action /pair
                       + Bearer 共享密钥，其余路径 403    (含共享密钥与设备标记头)       /pwa/push/send
```

- 网关是独立子进程，与 DSH 主进程隔离：挂掉不影响主服务，插件停止时自动终止；主进程若死于非正常退出（崩溃、`kill -9`），子进程每 5 秒自检一次父进程存活，发现不在就自己退出，不占着端口。
- DSH 主服务默认监听 `127.0.0.1`，网关不改它的任何配置，也不碰它 `/api` 的信任栅栏。转发目标端口、主机与协议默认从宿主 `webServer` 自动发现（桌面端构建的 Web UI 端口可配置，通配符主机自动映射到回环地址），也支持通过 `LAN_GATE_TARGET_HOST` / `LAN_GATE_TARGET_PROTOCOL`（及文件层 `targetHost` / `targetProtocol`）自定义上游主机与协议；当上游使用 HTTPS 且目标为回环主机（`127.0.0.1`、`localhost`、`::1`）时，网关自动启用回环 HTTPS TLS 转发并放宽自签证书校验（非回环 HTTPS 上游仍严格校验证书）。
- 唯一保留的「按 IP 信任」：回环 socket 且不带任何 `X-Forwarded-*` 头、且 **Host 去掉端口后是 `127.0.0.1` / `localhost` / `[::1]` 之一**的请求，判定为坐在这台机器前面的本机用户——这是管理面的唯一入口。经反代进来的请求一定带转发头，天然进不去。Host 检查挡的是 DNS 重绑定：攻击者自己的域名解析到 127.0.0.1 时，请求虽然从回环进来，Host 却不是回环名，进不了管理面。**注意这也是已知限制的根源**：同机联调时子客户端必须用局域网 IP 连网关，回环地址会被当成「本机直连」而不校验令牌。

---

## 🧩 与界面半边的分工

同一个插件里两半代码的边界是：

- **本仓库只管「壳」和「通道」**：配对认证、令牌、限流、PWA 安装清单、service worker、首帧安全区注入；
- **排版全部交给界面半边**：字号、弹窗、composer 外观、气泡样式这些「长什么样」的规则一律不在本仓库管。

这不是设计初衷，是一次热修的结果：`pwa/app.css` 早期有 163 行,和界面半边抢同一批元素的样式,裁剪剥离排版规则后目前保留约 155 行壳级规则(浏览器行为保护、安全区滚动补偿、overscroll 抑制、pinch 缩放变量、iOS 输入框防缩放与代码块横向滚动；启动页与离线页样式分别由 `lan-gate-server.cjs` 与 `pwa/offline.html` 内联)。裁剪时漏了一处——网关 `lan-gate-server.cjs` 里还内联着一份没人记得的 `DEVICE_CSS` 副本,和裁剪前的 `app.css` 一样,其中一条「全屏弹窗」规则会把**任何**带 `role="dialog" aria-modal="true"` 的浮层撑满整个视口,包括界面半边自己的会话信息卡——症状是「经网关访问时信息卡整卡溢出屏幕、直连 DSH 却正常」,看着像内核差异,其实是网关注入的这份死代码在捣鬼。这份 `DEVICE_CSS` 现已整体删除。

手势也重新分了工:下拉刷新已经从 `touch-gestures.js` 里整体移除(用户反馈:不小心多滑一下就触发全页重载,把人从对话中间弹回会话列表);左缘右滑返回的 24px 边缘热区也让了出来,现在归界面半边的手势系统(关掉打开的浮层、或回到会话列表),本仓库这边原来的边缘返回本来就对 DSH 的前端路由不起作用(`history.back()` 在单页应用里是空操作)。捏合缩放字体保留在本仓库。

---

## 📲 安装细节的几处修复

- **manifest 不再被上游标签挡住**:DSH 自己的页面已经带了一个 `<link rel="manifest">`,浏览器只认页面里第一个 manifest 链接——网关这边手机定制的 manifest(正确图标、背景色、安装名)以前排在后面,被上游那份通用 manifest 静默盖掉。现在网关会把上游的 manifest 标签剥掉,只留自己注入的这份。
- **manifest 与图标享有凭证豁免**:manifest 和它引用的 5 个图标（192/512 `any`、192/512 `maskable` 与 96 `monochrome`）现在不挡在配对墙后面——浏览器抓取 manifest/图标时按规范是不带 Cookie 的,挡在墙后会让 Chrome/Android 直接看不到安装按钮(iOS Safari 因为这次请求照样带 Cookie,所以之前只有 iOS 能装,不是巧合是 bug)。
- **service worker 作用域修复**:注册时显式声明 `scope: '/'`,网关也在 `sw.js` 响应上带 `Service-Worker-Allowed: /`——以前没声明作用域,SW 默认只管它自己所在的 `/pwa/` 目录,从来没真正接管过整个 app。
- **安装名固定为「Zen Remote」**:`pwa/manifest.json` 的 `short_name` 就是安装到主屏后图标下面显示的名字。
- **首帧规范化视口元标签**:网关第一帧 HTML 统一规范为标准 `<meta name="viewport" content="width=device-width, initial-scale=1">`（不附带 `viewport-fit=cover`，并移除旧版 `black-translucent`），让 iOS 26/27 独立 PWA 在安全区内排版并配合客户端实色顶栏消除顶部系统模糊带，同时不破坏桌面端（`kind=desktop`）原有标签。

---

## ⚡ 冷启动：品牌启动屏、0-RTT 壳缓存与传输压缩

DSH 的网页外壳是一个空的 `<div id="root">`，冷启动需等 HTML、壳资源及应用/插件 JS 下载执行完毕才渲染界面。本插件从三层压缩冷启动等待与白屏空档：

- **统一启动页** `#dsh-zen-boot` 随首帧 HTML 内联。常规启动保留“首次加载需耐心等待，后续加载将会更快”，底栏轻量展示当前网关路径与缓存状态并在正式 UI 挂载后自动移除。等待 8 秒后显示准备提示，12 秒后进入慢加载态并提供可点击重试按钮（内联兜底与正常接管统一为 12 秒，移除无条件 30 秒 CSS 淡出白屏）。确认离线时立即提示原因。宿主的 `[data-dsh-boot]` 占位节点不会关闭启动页，真实界面挂载后才移除。桌面设备不注入，宽度达到 1024px 时隐藏。
- **手机桌面图标启动** 已配对的设备直接校验首页，缺少设备凭据时才重新交接。加载期间只显示统一启动页。正式首页可以使用已缓存的真实会话，同时后台更新目录。没有可显示的缓存时，等会话和工作区就绪后再显示正式列表或空状态。进入应用后，短暂断线不会重新遮住页面，断线持续 3 秒才在顶部提示。
- **网关静态资源预缓存、Gzip 压缩与客户端瘦身**：网关启动时通过 `loadPwaAssetCache()` 将全部 `pwa/*` 文件一次性预加载到内存，并对 ≥1024 字节的可压缩文本资源预计算 gzip 产物与弱 ETag（直接支持 `If-None-Match` → `304` 响应）；对动态 HTML 响应也在客户端支持 `Accept-Encoding: gzip` 且体积 ≥1024 字节时自动压缩输出并带 `Vary: Accept-Encoding`；构建期同步剥离 `lib/client.js` 中的 TS 与 CSS 注释（保留声明文件 `lib/types/` 注释）。
- **`t=0` 会话目录预取与 SWR 本地秒开（`pwa/inject.js` + `session-list-cache.ts`）**：非桌面设备在解析 `<head>` 时立即并发预取全量 `POST /api/session/list` 与插件 JS 包同跑，DSH 启动后首笔未过滤列表请求直接命中内存预取结果（同步重写 `rpcId`）；同时手机端 `localStorage` 按最近 80 条缓存会话目录，冷启动主屏挂载即绘出会话列表并在远端同步后无感替换（收到 `dsh-pwa-auth-lost` 时一并清理本地目录缓存）。
- **Service Worker 壳缓存与预热（`NAV_CACHE` `v7` + `SHELL_CACHE` + `RUNTIME_CACHE` + `PLUGIN_CACHE`）**：首访落地 `/` 后，网关侧写入的引导脚本在 WebSocket 就绪后（含 10 秒兜底）触发带 `launchId` 隔离的 `{ type: 'dsh-warm-shell' }`，异步缓存剥离 `?handoff=` 且将 `<base href="./">` 归一化为 `<base href="/">` 的 app shell（`dsh-mobile-pwa-nav-v7`，激活时自动淘汰旧版 `v6` 等导航缓存，以确保网关对目录选择器 `'browse'` 后端的改写生效），并后台预热 `<head>` 声明的不可变 `/assets/*`、`/plugins/??*rev=*` 批次与 `/pwa/{app.css,touch-gestures.js,direct-client.js}`（`SHELL_CACHE` `v8` 同步预缓存全量 PWA 图标）。
- **800ms 短竞态 + 非阻塞 SWR 启动**：二次从桌面图标冷启动 `/lan-gate/pwa-handoff` 或 `/` 时，Service Worker 并发携带 `Accept: text/html` 校验 `/` 并与 800ms 短竞态窗口竞速——800ms 内拿到新文档或匹配 `304` 立即交付并按单调代次更新缓存；普通慢网超过 800ms 则直接交付完整缓存壳非阻塞启动，后台静默校验并在版本变更时通知刷新（同版页面去重不二次自刷）。若首次根检查已返回 `401/403` 进入 `handoff` 鉴权恢复或最终撤权，**严格禁止**释放旧可执行脚本；最终撤权立即清空四类缓存并广播 `dsh-pwa-auth-lost` 退回配对墙，同时取消页面侧预热兜底。重试导航（`?__dsh_pwa_retry=1`）已与绕过 `PLUGIN_CACHE`/`RUNTIME_CACHE` 解耦，且收到 `401/403` 同样触发撤权清理。

## 🚀 快速开始

### 1. 安装插件

桌面端 App 与 Web 端都可以在左侧「插件」页 →「添加插件」→ 输入 `dsh-zen-remote` → 点「立即启用」；无头机器上的 Web 服务也可以用命令行：

```bash
dsh plugin --profile web add dsh-zen-remote
```

装完重启桌面端 App 或 `dsh web`。命令行不接受 `--profile desktop`（桌面端 profile 由 App 独占管理）；不走插件管理的静态挂载见 [`cordis.patch.yml.example`](../cordis.patch.yml.example)。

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
    "dsh-zen-remote": "^3.1.14"        // 本地开发换成 "link:/path/to/dsh-zen-remote"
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
```

#### 升级与卸载

- **DSH 滚动支持窗口与前台兼容提醒**：本插件按 RC 对齐的滚动支持窗口维护兼容基线（默认值集中声明在根 `compat-window.json`）——当前最低支持 `DSH >= 0.2.1-alpha.2`，并计划在 `DSH 0.5.0-rc` 起将最低支持基线滚动至 `>= 0.3.0`（`dsh-better-sidebar` 同步滚动至 `>= 0.34.0`），并支持通过 `ZR_COMPAT_*` 环境变量在运行期覆写。仍在 `0.2.x` / 即将退场版本或跨端插件版本偏移时，桌面侧栏、手机/平板 PWA 首页与设置页诊断区会展示统一的前台升级提醒（软提醒支持本次会话忽略或 7 天暂缓，版本变化立即重置；硬阻断不可永久关闭）。经网关访问（`via-gateway`）时故意保留 `/api/pluginManager/*` 放行，方便直连手机/浏览器 PWA 用户在 DSH 插件页查看并升级宿主插件。
- **开着 HMR 升级插件**：先卸载再添加（`dsh plugin --profile <name> remove dsh-zen-remote` 后再 `add`），直接在运行中的旧版上覆盖安装不会被干净接管。
- **DSH 0.2.1-alpha.3+ 模板重置**：`dsh --profile <name> --from-default-profile <模板>` 会用新副本覆盖自定义 profile，执行前请先备份 `~/.dsh/profiles/<name>`。
- **从 1.x 升级**：2.0 起挂载层合并为 `dsh-zen-remote` 单行，请删掉 `cordis.patch.yml` 里旧的 `dsh-zen-remote-gateway` / `dsh-zen-remote-push` / `dsh-push.mjs` 行。原有配置与已配对设备全部自动保留。
- **彻底卸载**：在「插件」页点「卸载」后重启。若需连同配对与共享记录一并清空，删除 `~/.dsh/lan-gate-state.json`、`~/.dsh/lan-gate.config.json` 与 `~/.dsh/zen-remote-state.json`。

### 2. 配你自己的反代

网关默认只监听 `127.0.0.1:3088`，不会自己裸奔到公网。想从手机或别的电脑访问，你需要在能连到它的机器上跑一个反代来终结 HTTPS，再把流量转给网关。下面两份配置可以直接抄。

#### nginx

```nginx
# http {} 块里加一次即可，多个 server 复用
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    server_name dsh.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name dsh.example.com;

    ssl_certificate     /etc/letsencrypt/live/dsh.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/dsh.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3088;
        proxy_http_version 1.1;

        # WebSocket 升级——DSH Web UI 需要
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;

        # 网关靠这两个头识别真实客户端和协议，缺了它们配对/推送都会出问题
        # 保留公开主机名和非默认端口，供 HTTP 和 WebSocket 核对来源。
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # 长连接/流式响应建议关掉缓冲，避免响应被攒着不发
        proxy_buffering off;
        proxy_read_timeout 3600s;

        # 必须加：nginx 默认 client_max_body_size 只有 1m，而中继的 JSON
        # invoke（远程会话带图消息，上限 72 MiB）和附件二进制上传
        # （relay/v1/upload，上限 500MiB）都远超——缺了这条，文字消息正常、
        # 一发图片就被掐断，子客户端界面报一个没有内容的错误（实测 2026-10-10）。
        client_max_body_size 512m;
    }
}
```

#### Caddy

Caddy 默认自带 HTTPS 证书签发、WebSocket 转发和转发头，一行 `reverse_proxy` 就够：

```
dsh.example.com {
    reverse_proxy 127.0.0.1:3088
}
```

> 反代和网关不在同一台机器上（比如反代跑在另一个容器/服务器）？网关默认只信任回环地址发来的 `X-Forwarded-For`，这种情况要把反代的出口 IP 加进 `LAN_GATE_TRUSTED_PROXIES`，见下面环境变量表。

#### Lucky

[Lucky](https://github.com/gdy666/lucky) 是软硬路由/NAS 上常用的公网工具箱（DDNS + ACME 证书 + 反代一体，后台默认 `http://<设备IP>:16601`）。前置：先在 Lucky 的 DDNS 和安全证书模块把域名解析、证书签发做好（ACME 自动续期）。然后：

1. **Web 服务 → 添加 Web 服务规则**：监听端口 `443`，开启 TLS 并关联你的域名证书。
2. **规则下添加子规则**：服务类型选「反向代理」，前端地址填你的域名（如 `dsh.example.com`），后端地址按部署形态填：
   - Lucky 和 DSH **同一台机器**：`127.0.0.1:3088`，网关侧零配置。
   - Lucky 跑在**路由器/NAS 上**（更常见）：填 `DSH机器的局域网IP:3088`，同时给网关设两个环境变量——`LAN_GATE_HOST=0.0.0.0`（让 Lucky 能连到网关；此时局域网内其他设备也只能看到配对页，门禁仍然有效）和 `LAN_GATE_TRUSTED_PROXIES=Lucky所在设备的局域网IP`（网关才会信任它带来的转发头）。
3. **子规则里把「万事大吉」开关打开**——它负责自动添加 `X-Forwarded-For` 等常用请求头。**同机部署时这个开关是安全边界的一部分**：不开的话，经 Lucky 进来的请求源地址是回环又不带转发头，会被网关当成「本机用户」直通，等于把管理面暴露给公网。开了就没这个问题。
4. WebSocket 是自动透传的，不需要单独设置；如果对话流卡住，优先把 Lucky 升级到新版本。

> 具体开关名称可能随 Lucky 版本略有差异，认准三样东西即可：HTTPS 证书、反向代理到 3088、转发头（万事大吉）。

#### Cloudflare Tunnel（没有公网 IP 时的接入方式）

家宽运营商不给公网 IP（大多数国内宽带的现状）、或者不想在路由器上开端口映射时，用 Cloudflare Tunnel：`cloudflared` 从你这台机器**主动向外**建一条长连接，Cloudflare 负责域名解析、TLS 证书和公网入口，再把请求从这条连接送回本机的 `127.0.0.1:3088`。路由器一个端口都不用开，家里的 IP 也不暴露。免费版就够用。

前置条件只有一个：域名托管在 Cloudflare（NS 指向 Cloudflare）。

网关这边**零改动**：`LAN_GATE_HOST` 保持默认的 `127.0.0.1` 就行，`cloudflared` 与它同机。

##### 方式一：Zero Trust 控制台的 token 流（推荐）

隧道配置存在 Cloudflare 那边，本机只存一个 token，改配置不用碰机器。

1. 打开 [Zero Trust 控制台](https://one.dash.cloudflare.com/) → **Networks → Tunnels → Create a tunnel** → 选 **Cloudflared**，起个名字。
2. 创建完页面会给出一条带 token 的安装命令，在跑 DSH 的机器上执行：

   ```sh
   cloudflared service install eyJhIjoi...你的token
   ```

   这会把 `cloudflared` 装成常驻服务并开机自启。macOS 上装之前先 `brew install cloudflared`，Debian/Ubuntu 用官方 `.deb`。

3. 回到隧道详情页 → **Public Hostname** → **Add a public hostname**：

   | 字段 | 填什么 |
   | --- | --- |
   | Subdomain | `dsh` |
   | Domain | `example.com` |
   | Path | 留空 |
   | Service Type | `HTTP` |
   | URL | `127.0.0.1:3088` |

   保存即生效，DNS 记录 Cloudflare 自动建，证书自动签。

4. 直接跳到下一节做 403 自检。

##### 方式二：命令行 + config.yml（进阶）

想把隧道配置也放进版本管理、或者一条隧道要挂多个服务时用这个流程：

```sh
cloudflared tunnel login                      # 浏览器里授权域名，证书落到 ~/.cloudflared/
cloudflared tunnel create dsh                 # 记下输出里的 <TUNNEL-ID>
cloudflared tunnel route dns dsh dsh.example.com
```

`~/.cloudflared/config.yml`：

```yaml
tunnel: <TUNNEL-ID>
credentials-file: /home/you/.cloudflared/<TUNNEL-ID>.json

ingress:
  - hostname: dsh.example.com
    service: http://127.0.0.1:3088
  - service: http_status:404          # 兜底规则，必须是最后一条
```

```sh
cloudflared tunnel run dsh            # 先前台跑通
sudo cloudflared service install      # 通了再装成常驻服务
```

##### 为什么隧道场景下自检格外重要

`cloudflared` 是从**本机回环**连到网关的，也就是说网关看到的 socket 来源永远是 `127.0.0.1`。网关区分「公网访客」和「坐在这台电脑前的人」，靠的是请求里有没有 `X-Forwarded-*` 转发头（判定见 `lan-gate-server.cjs` 的 `isLocalDirect`：带任何转发头就一定不是本机用户）。`cloudflared` 默认会带上 `X-Forwarded-For` 和 `X-Forwarded-Proto`，所以配对墙正常生效；但**万一你的版本或某条 ingress 配置把它去掉了，公网请求就会被当成本机管理员，管理页直接对外**。这个风险 nginx/Caddy 同机部署时同样存在（Lucky 的「万事大吉」开关就是这件事），只是隧道场景下更容易被忽略，因为你没有亲手写过任何一行转发头配置。

**不需要设 `LAN_GATE_TRUSTED_PROXIES=127.0.0.1`**：网关的 `resolveClient()` 本来就把回环来的连接当作可信反代（`isLoopbackIp(sockIp) || TRUSTED_PROXIES.indexOf(sockIp) >= 0`），填 `127.0.0.1` 是个空操作，既不会报错也不会改变任何行为——更要紧的是它**不能**替代下面的自检。这条语义有测试钉住（`test/auth.test.cjs` 的 `same-host tunnel:` 两个用例，填与不填结果完全一致）。`LAN_GATE_TRUSTED_PROXIES` 真正要填的场合只有一个：反代/隧道进程**不在**这台机器上（比如跑在路由器或另一台服务器），那时来源 IP 不是回环，必须把它列进来网关才会信任它带来的转发头。

##### 常见坑

- **`Error 1033` / 隧道离线**：`cloudflared` 服务没起来或 token 过期。`cloudflared tunnel info <名字>` 看连接数，`sudo launchctl list | grep cloudflared`（macOS）或 `systemctl status cloudflared`（Linux）看服务状态。
- **502 Bad Gateway**：隧道通了但回源失败——网关没在跑，或 Public Hostname 的 URL 写成了 `3080`（DSH 本体）而不是 `3088`（网关）。写 3080 会绕开整个配对墙，**等于把 DSH 裸奔到公网**，务必确认是 3088。
- **对话流卡住 / 消息不出来**：WebSocket 没通。Cloudflare 免费版支持 WebSocket，一般是 Zero Trust 里给这个 hostname 挂了 Access 策略拦住了升级请求，或者 ingress 里写了 `disableChunkedEncoding`。
- **上传大文件失败**：中继通道的附件上传上限是 500MiB，已超 Cloudflare 免费版单请求体 100MB 的墙——走 CF Tunnel 时，超过 100MB 的上传会先被 Cloudflare 拒掉（HTTP 413），与插件配置无关；要么调 Cloudflare 套餐，要么让大文件走不经 CF 的通道。
- **想再收紧一层**：可以在 Zero Trust → Access 里给这个 hostname 加一条策略（邮箱 OTP 之类），叠在配对码之前。不是必须的，配对墙本身已经是一道认证。

#### 配好后自检（任何反代都做一遍）

用**手机流量**（不要连家里 Wi-Fi）访问 `https://你的域名/lan-gate/admin`——正确结果是 **403**。如果居然能看到管理页，说明反代没有带上 `X-Forwarded-*` 转发头，网关把公网请求误判成了本机用户，**立即回去检查转发头配置**（nginx 检查 `proxy_set_header` 两行；Lucky 检查「万事大吉」；Cloudflare Tunnel 见上一节）。自检通过后再开始配对设备。

### 配置引导：不想手配？让插件带你走完

> 位置：DSH「插件」页 → dsh-zen-remote → 详情页的**「让手机连上来」**组件。仅主服务端（host 角色）显示；页面经网关/远程打开时只读（所有操作只在服务端本机生效）。

配置引导把上面「配你自己的反代」整章收进一个三步流程（选路 → 配置 → 验证）。三条路：

| 路 | 适合谁 | 插件做什么 | 你要提供什么 |
| --- | --- | --- | --- |
| **托管 Caddy** | 有域名 + Cloudflare 账号，不想手写反代 | 自动下载带 Cloudflare DNS 模块的 Caddy、生成 Caddyfile 并校验、前台运行 | 域名、HTTPS 端口（默认 443）、Cloudflare API Token |
| **已有反代** | 已经在用 nginx / Caddy / Lucky | 按反代类型生成配置片段（nginx 含 WebSocket map 与转发头；上游端口自动填网关**实际**端口），配好后再做验证 | 公网地址 |
| **Cloudflare Tunnel** | 没有公网 IP | 用 Cloudflare API 全自动完成：创建隧道 → 配置 ingress → 写 CNAME，再下载并运行 cloudflared | 域名 + API Token（域名需托管在 Cloudflare） |

**DNS-01 说明**（托管 Caddy 路）：证书签发走 Cloudflare API 写 TXT 记录（DNS-01 挑战），80/443 **不需要**对外可达即可出证书；但 HTTPS 服务端口本身仍要对公网可达——用了非 443 端口时，引导里带路由器端口映射步骤。

**Cloudflare API 自动化说明**（隧道路）：查账户、查 Zone（含「域名在父域 zone 下」的匹配）、创建/列出隧道、配置 ingress、写 CNAME 记录全部走 API v4，不需要去 Cloudflare 控制台点任何东西。API Token 只存在服务端本机（0600 文件），不进配置、不进日志；界面上只在 Token 创建教程卡片里出现「粘贴」框。

**验证语义**：引导的最后一步不做假绿灯。三盏灯（网关运行 / 公网地址可达 / 手机配对成功）全部真实探测：服务端本机沿公开地址各访问一次根路径与管理面（配对页 401 + 管理面 403 两个形状都对才算通），然后生成 Web 应用端配对码，等你用手机**真的配对成功**才算完成；配对后还会检查反代有没有正确转发 `X-Forwarded-Proto: https`（没转发的话 Cookie 缺 Secure 标记，验证会明确报出来而不是放过）。入口模式、域名、端口、公网地址、网关实际端口或信任代理列表任何一处变化后，验证结果作废，需要重新验证。

**来源 IP 自动检测**：如果你的反代从别的机器连过来（转发头被网关拒绝），向导会探测到那个来源 IP 并提供一键加进信任列表；已有反代片段和 QR 码里的上游端口也会跟着网关的实际端口走（端口被占时网关会自动上移）。

### 3. 生成配对码、配对设备

2.0 起配对码从 DSH「插件」页 → dsh-zen-remote 设置区块生成（旧地址 `/lan-gate/admin` 只剩一段指向设置页的说明，仍只认本机直连）：

1. 反代配好后，在**这台机器本机**打开 DSH「插件」页，展开 dsh-zen-remote 的设置区块。
2. 选设备角色（Web 应用端 / 桌面应用端），点生成，得到一个 8 位码，10 分钟内有效，只能用一次。**码与角色绑定**：Web 应用端的码拿到桌面端去用会被拒绝，反之亦然；拿错的码不被消耗、也不计入错码锁定。
3. Web 应用端：手机或另一台电脑的浏览器打开你反代的 HTTPS 域名，在配对页输入配对码（可选填设备名）。
4. 桌面应用端：在另一台 DSH 桌面端的插件设置区块里把角色切成「子客户端」，填服务端地址与配对码。地址必须 https，只有内网/回环/Tailscale 段（`192.168.x`、`10.x`、`172.16–31.x`、`100.64.x`、`127.x`、`localhost`/`*.local`、IPv6 `::1`/`fc00::/7`/`fe80::/10`）才允许 http。一台子客户端最多同时配对 **8 台主服务端**：配对成功的一台进入已配对列表，之后在插件设置区块（或插件页顶栏向导）里「添加服务端」逐台配对、重连或移除；多台服务端重名时，侧边栏的远程分组按配对顺序自动编号为「名称-1」「名称-2」，改名不再重名后编号自动消失。
5. 配对成功后自动进入 DSH Web UI（已注入 PWA），身份保存在长期 Cookie 里，换 Wi-Fi/换 IP 都不会掉线。
6. 手机上通过浏览器菜单「添加到主屏幕」，就能像原生 App 一样独立打开。
7. 页面会提示开启「任务完成推送」，同意通知权限后，agent 干完活即使切到别的 App 也能收到系统通知。

在设置区块还可以：改设备名、改设备角色（`set-role`）、单独/全部吊销设备。吊销立即生效——那台设备当前的连接与推送订阅一并销毁。桌面应用端够不到任何管理接口：网关只把它的请求转进中继前缀，其余路径（包括 DSH 页面和 `/api`）一律 403（`reason: 'relay-only'`）。

---

## ⚙️ 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LAN_GATE_PORT` | `3088` | 网关监听端口；被占用会自动往上 +1 重试（最多 +20） |
| `LAN_GATE_HOST` | `127.0.0.1` | 网关监听地址。留默认值 + 反代是推荐做法；只有你清楚自己在干什么时才改成别的 |
| `LAN_GATE_TARGET_HOST` | （自动发现，回退 `127.0.0.1`） | 上游 DSH Web UI 主机地址（自动发现时将 `*`/`0.0.0.0` 映射为 `127.0.0.1`，`::` 映射为 `::1`；支持 `lan-gate.config.json` 的 `targetHost`） |
| `LAN_GATE_TARGET_PROTOCOL` | （自动发现，回退 `http:`） | 上游 DSH Web UI 协议（`http:` 或 `https:`；支持 `lan-gate.config.json` 的 `targetProtocol`）。为 `https:` 且上游主机是 `127.0.0.1`、`localhost` 或 `::1` 时自动启用回环 HTTPS TLS 转发并跳过自签证书校验 |
| `LAN_GATE_TARGET_PORT` | （自动发现，回退 `3080`） | 本机 DSH Web UI 端口，网关反代到这里（默认从宿主实际监听端口自动发现；仅通过环境变量或插件行覆盖，不从 `lan-gate.config.json` 读取） |
| `LAN_GATE_RATE_LIMIT` | `120` | **只对未配对/未认证请求**按真实客户端 IP 计的每分钟上限（保护配对页和配对接口）。本机和已配对设备不受限——它们的防线是令牌与吊销 |
| `LAN_GATE_TRUSTED_PROXIES` | 空 | 逗号分隔的 IP 列表。反代和网关不在同一台机器（回环地址）时，把反代的出口 IP 填进来，网关才会信任它带来的 `X-Forwarded-For`/`X-Forwarded-Proto` |
| `LAN_GATE_VAPID_SUBJECT` | `mailto:support@zen-remote.com` | Web Push 的 VAPID 联系人字段；默认值可路由，iOS 推送开箱即用。显式填错（如 `mailto:admin@localhost` 或非法格式）时启动日志告警、状态显示缺失并安全回退到默认值；留空恢复默认 |
| `LAN_GATE_LANG` | `auto` | 网关自己那几个页面（配对页、限流页、管理页）和注入到应用里的推送开关卡片用什么语言。`auto` 按请求的 `Accept-Language` 决定——配对访客唯一会主动交出的语言信号；没有这个头就用中文。`zh`/`en` 写死，不再看浏览器 |
| `LAN_GATE_MAX_SERVERS` | `8` | 子客户端（`client`/`peer` 角色）最多同时配对几台服务端；整数 `1..64`。现场读取：改了不用重载插件行，下一次配对/状态查询就生效。peer 模式下网络下发上限包含本机：此变量未设置时远端上限为 `maxPeersFromGateway - 1`，设置过则取此变量与 `maxPeersFromGateway - 1` 的较小值 |
| `LAN_GATE_LOG_LEVEL` | `info` | `ctx.logger` 与诊断日志环的日志级别：`info` / `debug` / `warn`；`debug` 额外记录逐请求明细行。现场读取，改了不用重载插件行 |
| `LAN_GATE_RELAY_SECRET` | （自动生成） | 中继共享密钥，2.0 起桌面应用端的请求靠它向 DSH 的中继路由自证「标记头是网关写的」。**由插件在每次加载主入口时现生成**（32 字节随机数经环境变量交给网关子进程，无条件覆盖），**不可由外部指定**——宿主环境里手工设置的值会在子进程启动时被覆盖或删除；插件没带（client 角色、旧式独立加载）时密钥功能关闭，网关对空密钥不加头 |
| `LAN_GATE_HOSTED_AUTO_APPROVE_SAME_ACCOUNT` | `true`（裸跑网关默认 `false`） | 设 `true` / `1` 允许网关托管手机 PWA 的同账号免确认自动放行，设 `false` / `0`（或其余非空值）改为需桌面端手动审批（对应配置键 `hostedAutoApproveSameAccount`，也可在控制台或设置页切换） |
| `LAN_GATE_REMOTE_WORKSPACE_ROOTS` | 空 | 允许远程目录浏览与工作区管理访问的根目录列表（以逗号、分号或换行分隔的绝对路径，不按冒号 `:` 拆分以保留 Windows 盘符前缀；现场读取，覆盖插件行与文件层的 `remoteWorkspaceRoots`；环境变量留空、纯空白或含非法路径时回退到插件行、文件层与默认值，不会清空下层限制——仅当最终生效的根目录列表为空时，才允许服务进程可读的任意目录） |
| `DSH_PUSH_ENABLED` | `true` | 设 `0` 关闭宿主自动事件推送（仅精确 `0` 生效；对应配置键 `pushEnabled`） |
| `DSH_PUSH_SESSION_NAME` | `false` | 设 `1` 在推送通知正文首行附带会话标题（仅精确 `1` 生效；对应配置键 `pushSessionName`） |
| `DSH_PUSH_LANG` | `zh` | 推送通知本身的文案语言（等授权 / 等回答 / 回合完成）。2.0 起它只是对设置里 `lang` 的环境变量覆盖；都不设时中文。这里**不做自动探测**：通知是宿主进程生成的，既没有请求头，`launchd` 也不给它 `LANG`（中文用户的机器上 `Intl` 照样报 `en-US`）。要英文就显式设 `en` |
| `ZR_TELEMETRY` | `1`（默认开启） | 设为 `0`/`false`/`off`/`no` 时**强制关闭**全部匿名遥测与统计上报（现场清空内存队列、取消定时器，设置页开关禁用且零出站请求；设为 `1`/`true` 不会覆盖用户已持久化关闭的设置） |
| `DO_NOT_TRACK` | 未设置 | 设为 `1`/`true` 时与 `ZR_TELEMETRY=0` 同样强制关闭全部匿名遥测 |
| `ZR_OFFICIAL_PAIRING_ORIGIN` | （构建默认） | 运行期覆盖官方配对/遥测源地址；设为 `none` 或 `off` 时关闭官方配对源与匿名遥测上报 |
| `ZR_COMPAT_DSH_MIN` / `ZR_COMPAT_DSH_SUNSET` / `ZR_COMPAT_DSH_NEXT_MIN` | （`compat-window.json` 默认） | 运行期按 SemVer 覆写 DSH 最低支持版本、退场预警阈值与下阶段最低支持版本（非法值回退默认，且按 `minSupported <= sunsetBefore <= nextMinSupported` 单调归一），实时生效并同步下发至前台兼容提示与设置页诊断 |
| `ZR_COMPAT_ADAPTER_<UPPER_SLUG>_MIN` / `_SUNSET` / `_NEXT_MIN` | （`compat-window.json` 默认） | 运行期按 SemVer 覆写任意 `compat-window.json#adapters` 适配器的最低支持版本、退场预警阈值与下阶段最低支持版本（插件名转大写下划线，例如 `ZR_COMPAT_ADAPTER_DSH_BETTER_SIDEBAR_MIN`；以 `dsh-` 开头的插件同时按低优先级兼容短名变量如 `ZR_COMPAT_BETTER_SIDEBAR_*`；非法值回退默认，同按单调顺序归一） |
| `ZR_COMPAT_NEXT_TRIGGER` / `ZR_COMPAT_DSH_NEXT_TRIGGER` / `ZR_COMPAT_ADAPTER_<UPPER_SLUG>_NEXT_TRIGGER` | `0.5.0-rc` | 运行期覆写下一窗口触发版本文案（≤ 32 字符可见 ASCII，不含空白或控制符）；`ZR_COMPAT_NEXT_TRIGGER` 同时作用于 DSH 与全部适配器，分目标变量优先（`dsh-` 前缀插件同时兼容低优先级短名变量如 `ZR_COMPAT_BETTER_SIDEBAR_NEXT_TRIGGER`） |

除了环境变量，**推荐在 DSH「插件」页的设置区块里改配置**（完整字段见下表）；`~/.dsh/lan-gate.config.json` 作为旧配置仍然生效。每个字段的优先级是 **环境变量 > 插件行设置 > `lan-gate.config.json` > 默认值**，某层的值不合法时该层视为未设置（手写坏 `port: "abc"` 会露出文件层的端口，而不是报错）。文件键名 = 环境变量去掉前缀转小驼峰：

### 插件行配置字段参考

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
| `allowRemoteEnvironments` | 关 | 允许已配对桌面端查看并切换本机配置的远程执行环境（仅宿主启用该服务时显示，隐藏期间保留原设置） |
| `allowRemoteWorkspaceManage` | 开 | 允许已配对桌面端与已配对 Web/手机端经网关浏览目录并创建、编辑或删除本机工作区（默认开启，现场读取，无需重载插件行） |
| `remoteWorkspaceRoots` | `[]` | 限制远程目录浏览与工作区管理可访问的根目录绝对路径列表（默认 `[]` 表示不额外限制，现场读取；环境变量 `LAN_GATE_REMOTE_WORKSPACE_ROOTS` 优先；校验时经 `realpath` 阻止符号链接逃逸） |
| `telemetryEnabled` | 开 | 匿名诊断开关；可在启动前设置 `ZR_TELEMETRY=0` 或 `DO_NOT_TRACK=1` 禁用上报 |
| `pluginBridgeConsent` | `{}` | 插件桥整机数据授权表（插件名 → 布尔值） |
| `serverUrl` / `deviceToken` | 空 | 旧版单服务端客户端字段，首次启动时自动迁入 `~/.dsh/zen-remote-state.json` |
| `turnFoldDesktop` | 关 | 是否在桌面端宽度也默认折叠回合中间过程（仅插件行生效） |
| `keyboardLiftRatio` / `keyboardLiftMaxPx` / `keyboardSafetyPadPx` | `0.42` / `400` / `15` | 软键盘高度不可见环境下的输入框抬升校准参数（仅插件行生效） |
| `maxUploadBytes` | `20 MiB` | 手机端输入框单次附件上传大小上限（仅插件行生效，与中继二进制上传上限 `500 MiB` 独立） |

```json
{
  "host": "0.0.0.0",
  "trustedProxies": "192.168.1.2",
  "rateLimit": 600,
  "pushSummary": true
}
```

推送半边另有 `pushEnabled` / `pushSessionName` / `pushTurnEnd` / `pushEvents` / `pushDebounceMs` / `pushSummary` / `pushTool`，语言只有一个键 `lang`，两边共用：网关认 `auto`（跟随浏览器）/`zh`/`en`，推送半边只认 `en`，其余一律中文——所以 `"lang": "auto"` 的意思是「页面跟随浏览器、通知保持中文」。不在设置面板里的隐藏键是 `pushApprovalGraceMs`（等授权推送的等待窗口，默认 `5000` 毫秒，也可用环境变量 `DSH_PUSH_APPROVAL_GRACE_MS`）。`lan-gate.config.json` 文件层同样读取 `targetHost`、`targetProtocol`、`role`（`host`/`client`/`peer`）、`serverName`、`idleHours`、`maxServers`、`autoShareNewSessions`、`pluginBridgeConsent`、`ingress*`（`ingressMode`/`ingressDomain`/`ingressHttpsPort`/`ingressAcmeEmail`/`ingressPublicUrl`）、`logLevel`、`hideInactiveRemoteWorkspaces`、`hostedAutoApproveSameAccount`、`allowRemoteEnvironments`、`allowRemoteWorkspaceManage`、`remoteWorkspaceRoots` 与 `telemetryEnabled`；例外是 `targetPort`（仅环境变量与插件行生效，不从文件层读取），而 `serverUrl` / `deviceToken` 仅属于旧版单机迁移字段，不在当前 `ZenRemoteConfig` 文件层键中。

改完需要重启网关/推送的字段（`role`、`port`、`host`、`targetPort`、`rateLimit`、`trustedProxies`、`vapidSubject`、`lang` 与推送各字段），插件自己检测指纹变化并重载插件行，网关子进程随之重启——不用手动重启 App。

2.0 起网关与推送**不再各占一行**：包自带的 `cordis.patch.yml` 只挂 `dsh-zen-remote` 一行，主入口按 `role` 用 `ctx.plugin()` 加载这两个子插件，并把合并后的生效配置传给它们。profile 补丁里残留的旧 `dsh-zen-remote-gateway` / `dsh-zen-remote-push` 行会被 loader 警告并跳过，删掉即可——照老例子再手挂一行网关会拉起第二个网关进程抢端口。

---

## 🔌 管理 API

以下接口全部**仅限本机直连**：请求的 socket 必须是回环地址、且不带任何 `X-Forwarded-*` 头、且 Host 是回环名（见上）。在这道判定之外还有两道针对浏览器的门（网页发出的跨站 POST 不需要预检，光靠 socket/Host 判定挡不住）：请求带 `Origin` 头一律 403，带请求体但 `Content-Type` 不是 `application/json` 一律 415——插件后台的代调用和脚本 `curl`（带 JSON 头、无 Origin）都不受影响。只要请求经过反代（一定带转发头），一律返回 403——公网碰不到这些接口。2.0 起这些接口的调用方从浏览器管理页换成了插件后台：设置页发起的请求走 DSH 同源路由 `/_dsh/zen-remote/admin/*`，由主服务端进程以「本机直连」的身份代调下面这些网关接口（带 `x-zen-remote-via` 标记的转发请求只许查看、拒绝变更——唯一例外是 `/_dsh/zen-remote/admin/shares` 的开关会话远程：Web 应用端（手机）可以开关，手机会话信息卡片里的「远程访问」开关就走这条）。其中 `GET /_dsh/zen-remote/admin/shares` 的会话标题优先走单次冷安全 `session/list`（`{ _request: {} }`）投影摘要并保留未命名会话的显式 `title: null` 不回退；仅在摘要缺失或旧宿主降级时对缺失子集通过处理器实例级两级请求合并与上限 **3** 的 FIFO 并发池回退 `session/projections`（使用独立内部超时信号，不因单个并发 `GET` 断连中断同批次其他请求）；`POST /_dsh/zen-remote/admin/shares` 变更共享表后立即使在飞 `session/list` 槽位失效，且 `busy`/`remainingMs`/`viewers` 每次现算。

| 接口 | 方法 | 作用 | 参数 |
| --- | --- | --- | --- |
| `/lan-gate/pair` | POST | 生成一个新的一次性配对码（10 分钟有效）。**码与角色绑定** | `role`（可选）：`desktop-client` 生成桌面应用端码；缺省/无法解析时为 Web 应用端码。响应带 `role` |
| `/lan-gate/status` | GET | 查看运行状态、当前配对码、已配对设备列表（每台带 `role`） | 无 |
| `/lan-gate/action` | POST | 管理设备与托管登录审批 | `action`: `set-role` / `set-kind` / `set-push` / `rename` / `revoke` / `revoke-all` / `approve-hosted` / `reject-hosted` / `set-hosted-auto-approve`（以及仅限本机直连、不经 `src/admin-routes.ts` 转发的 `new-code`）；`id`: 设备 id（`revoke-all` / `set-hosted-auto-approve` 不需要，`approve-hosted` / `reject-hosted` 接受 `pendingId` 或 `id`）；`set-role` 需 `role`（`web`/`desktop-client`，改成 `desktop-client` 时推送订阅一并删除）；`set-kind` 需 `kind`（`phone`/`desktop`/`auto`）；`set-push` 与 `set-hosted-auto-approve` 需 `enabled`（布尔）；`rename` 需 `name`（`approve-hosted` 可选传 `name`） |
| `/pwa/push/send` | POST | 给所有已订阅设备发一条推送 | `title`、`body`（由调用方提供的纯文字）；可选 `tag`（通知分组/去重标签，默认 `dsh-agent-done`）、`url`（点击通知跳转的同源相对路径，默认 `/`）与 `sessionId`（目标会话 ID，供点击通知按会话路由；`url` 与 `sessionId` 也可放在 `data` 对象内） |

配对兑换入口是仅有的对外开放例外，靠码本身（一次性、10 分钟过期）和失败锁定（连续 5 次错码锁该 IP 15 分钟）防护，不需要本机身份，两个通道各认各的角色：

- `/lan-gate/pair/claim`（POST）——浏览器配对页用，只收 **Web 应用端**码，成功发 Cookie；
- `/lan-gate/pair/claim-desktop`（POST）——子客户端配对用，只收**桌面应用端**码，令牌放在 JSON 响应体里（`{ok, id, name, token}`），从不种 Cookie。

角色不匹配的兑换返回 403 `role-mismatch` 和一段本地化的提示文案；错通道的码不消耗、也不计锁定。

---

## 📡 远程中继（桌面应用端的数据通道）

桌面应用端没有 DSH 的登录 Cookie，也不直接转发 DSH 的原生 `/api` 和 WebSocket——它和主服务端之间走 zen-remote 自己的中继协议：**单次调用是普通 HTTP POST，每条流式订阅是一个 HTTP 流式响应**，全部挂在主服务端插件的专用前缀 `/_dsh/zen-remote/relay/` 下，经网关进出。插件不自己实现 WebSocket；客户端中止请求即取消订阅。

**三道门，逐请求复核**：

1. **网关设备认证**：请求必须带有效的桌面应用端设备令牌（Bearer），网关只放行它去中继前缀；
2. **标记头 + 共享密钥**：网关给每个放行的转发请求盖上 `x-zen-remote-via: gateway`、`x-zen-remote-role`、`x-zen-remote-device` 和 `x-zen-remote-secret`（共享密钥）四个头（客户端伪造的同名头在入口就被剥掉）；中继路由逐次校验密钥与三个标记头，任何一项不对一律 401。没有这道密钥，本机其他进程可以直连 `127.0.0.1` 伪造标记头冒充网关；
3. **按方法登记的访问控制**：每个允许的方法登记它的会话归属字段，授权只看登记的字段，表里没有的方法一律拒绝——**不是**「从参数里通用扫描会话 id」（那种写法会被诱饵字段骗过：塞一个已共享会话的 id 进不认识的名字里，DSH 的参数校验会悄悄丢掉它）。

**路由一览**（前缀 `/_dsh/zen-remote/relay`）：

| 路由 | 方法 | 作用 |
| --- | --- | --- |
| `/ping` | GET | 存活探测，`{ok:true}` |
| `/v1/handshake` | POST | 握手：交换中继协议版本、服务端 id / 显示名、DSH 版本号、21+1 分组接口指纹表（`session`、`workspace`、`job`、`files`、`subagent`、`goal`、`terminal`、`officeKit`、`agentTeam`、`userQuestions`、`actionCards`、`trajectory`、`forge`、`sessionStatus`、`models`、`fileReferences`、`sidechat`、`environmentOption`、`execHostOption`、`rewind`、`agentPresets` 及转发事件组 `events`）。中继协议版本不一致即拒绝连接；回包带 `serverName`（服务端显示名）、`deviceName`（本设备在服务端记录里的名字）、`capabilities`（始终含 `'models/catalog'`；当 `allowRemoteWorkspaceManage` 开启时追加 `'directory-picker/browse'`，且在宿主支持工作区管理（`hasWorkspaceManageSupport`）时再追加 `'workspace/manage'`），以及仅在 `allowRemoteWorkspaceManage` 开启时附带的 `hostPlatform` 与 `hostHome` |
| `/v1/device/name` | POST | 设备改名：**网关自己处理、不转发给 DSH**——只对已配对的桌面应用端开放，只改调用者自己的设备记录；请求体 `{"name":"…"}`（1–40 字），改名经流心跳（约 15 秒）与握手刷新（约 30 秒）同步到对端 |
| `/v1/invoke` | POST | 在已共享会话上执行一次 DSH 远程调用（单次，JSON 进出；请求体上限 72 MiB 以容纳 50 MiB base64 图片内联；`workspaceFiles/readBytes` 这类二进制结果以 `{"$zr-u8": <base64>}` 标记承载，子客户端还原成 `Uint8Array`——见 `src/invoke-binary.ts`） |
| `/v1/stream` | POST | 打开一条 DSH 流式订阅。**NDJSON 格式**：响应体每行一条 JSON；`{"type":"ping"}` 心跳行（默认 15 秒一条）防止反代把闲置流掐掉，每条都带当下的 `serverName` / `deviceName`（服务端改名约 15 秒内到达所有客户端）；共享关闭/订阅失效时补一行 `{"type":"error","error":{"code":"unshared"}}` 再结束。**增量恢复**：对 `session/follow` 支持可选 `knownCursor` 请求字段，命中或小步可追平时首帧输出 `{"type":"snapshot-sync","mode":"unchanged"|"delta",...}` 避免重传完整历史窗口（旧服务端忽略该字段直接回全量 `snapshot`）。**双工流**：方法声明带 uplink 且请求体带 `uplink: true` 时，服务端先写出一行 `{"type":"uplink","streamId":"<32-hex>"}` 握手行再转发任何帧，此后客户端可经 `/v1/stream-uplink` 向这条流上行帧；不认识这行的旧客户端自动忽略，单向流（不带 `uplink: true`）行为一字不变 |
| `/v1/session-snapshot` | POST | 冷安全拉取单个已共享会话的首帧历史快照（支持可选 `knownCursor` 增量模式，返回 `full` / `unchanged` / `delta`）。服务端经网关打开 `session/follow` 后**仅调用一次 `next()`** 取首帧并在 `finally` 立即 `return()`，不触发 `promote()` 唤醒远端 `Agent`、不计入 `viewers` 且不刷新闲置休眠计时；每设备并发上限 **2**、跨设备全局并发上限 **3**（严格低于 DSH 5 槽冷会话缓存，超出任一上限均回 429 `too-many-snapshots`）；旧版服务端未挂载此路由返回 404 时，子客户端对当前连接停用后台主动预热、平滑降级为按需缓存 |
| `/v1/stream-uplink` | POST | 双工流的上行通道：请求体 `{streamId, seq, items?, end?}`——`items` 是本次批量上行帧（一次网络往返可合批多条），`end: true` 半关闭上行；服务端按 `streamId` 找到活跃流后过四道闸——设备归属（跨设备 404 `unknown-stream`）、会话仍共享（403 `not-shared`）、传输序号严格递增（乱序 409 `out-of-order`）、未消费缓冲不超 256 KiB（超限 413 `uplink-overflow` 并中止该流）。客户端侧是**单飞行合批泵**：同一时刻最多一个上行 POST 在途，飞行期间读到的帧攒成本地批次，既天然严格保序（避免并发请求乱序触发宿主 `Terminal input sequence has a gap`）又把快速输入的往返次数降到最低 |
| `/v1/event-result` | POST | 审批/提问这类「需要应答事件」的应答回传（`{eventId, result}`），服务端按转发记录核对归属后转交 |
| `/v1/http` | POST | 改动摘要 / diff 面板的 plain-HTTP 长尾：请求体 `{route, query}` 只登记 `changes.summary` / `changes.diff` 两条、只转发 GET（查询串是这次调用的坐标，不是要转发的请求体）；查询串按允许清单**规范化重建**——只保留 `sessionId`（恰好一次，过共享表）与 `seq` / `index`（至多一次、十进制非负整数），未知参数丢弃，合成 URL 只由规范化结果拼成（两次解析对控制字符的处理差异曾是越权读取口子）——随后**进程内**交给宿主 `/api` 共享 fetch handler，不走回环 HTTP |
| `/v1/upload` | POST | 远程会话的**非图片附件**上传：请求体是原始字节流（不是 JSON）；查询串按允许清单规范化重建——只保留 `sessionId`（恰好一次、过共享表，未共享 403）、`name`（至多一次）与可选 `mediaType`（至多一次，裁剪空白并做 MIME 格式校验）；上限 500 MiB，`Content-Length` 预检加流式计数双保险，超限 413（先回拒绝再排空尾部字节）；每设备并发 8（超出 429）；随后与 `/v1/http` 一样**进程内**交给宿主 `/api` 共享 handler——上传回执落进的会话与之后 `session/prompt` 解析附件引用的会话是同一个 |
| `/v1/unshare` | POST | 子客户端主动关闭某会话的远程（只认共享表内的会话） |
| `/v1/fs/list` | POST | 列出服务端目录内容（受 `allowRemoteWorkspaceManage` 与 `remoteWorkspaceRoots` `realpath` 根目录边界约束） |
| `/v1/fs/mkdir` | POST | 在服务端允许的根目录边界内新建子目录（受 `allowRemoteWorkspaceManage` 与 `remoteWorkspaceRoots` 约束） |
| `/v1/workspaces/create` | POST | 在服务端创建工作区（校验目录位于允许根目录内，受 `allowRemoteWorkspaceManage` 约束） |
| `/v1/workspaces/check-resources` | POST | 检查服务端工作区目录资源的可达性与根目录合规性（工作区既有已存目录豁免白名单、仅检查可读性；非既有目录受允许根目录边界约束） |
| `/v1/workspaces/edit` | POST | 修改服务端工作区标题或关联目录资源（工作区既有已存目录保留豁免，新增目录校验根目录边界，并按工作区串行加锁） |
| `/v1/workspaces/delete` | POST | 删除服务端工作区（若工作区存在活跃会话则以 `workspace/sessions-active` 拒绝，按工作区串行加锁） |

**协商式传输压缩、纯内存会话缓存与自动预热**：

- **协商式 gzip 压缩**：客户端在 `/v1/invoke`、`/v1/session-snapshot` 与 `/v1/stream` 附带 `x-zr-accept-encoding: gzip`（不使用标准 `Content-Encoding: gzip`，以兼容自建节点虚端口流式直读并避免反代重压缩缓冲）。服务端对状态 `200` 且原始 UTF-8 ≥ 1024 字节的 JSON 响应在压缩体积严格更小时改写头 `x-zr-content-encoding: gzip`（配 `application/octet-stream` 与 `nosniff`）；在 `/v1/stream` 的串行 `writeChain` 队列内部对非尾单帧大 JSON（≥ 1024 字节且压缩更小）封装为 `{"type":"gz","b64":"…"}` 单行写出以严格保证 FIFO 顺序。客户端解压强制施加 `64 MiB` 单帧/单响应输出上限（`gunzip` `maxOutputLength` 与 `streamLines` 单行上限一致），超限或损坏立即拒绝。
- **纯内存缓存与双层 LRU**：子客户端与节点端在内存中维护受四级预算约束的会话历史缓存（不落盘）——全进程总上限 **`64 MiB`**（其中 `session/page` 不可变历史页独立上限 **`16 MiB` / `128` 页**）、单设备快照上限 **`24 MiB` / `32` 会话**、单会话快照准入上限 **`8 MiB`**（超出直接旁路）、单会话流式追加保留上限 `600` 条并按 `turn/start`（兼顾 `sourceEventSeqs`）整轮裁头。淘汰时先逐最久未使用的 `prewarmed` 条目，再逐 `visited`（用户打开过）条目；切换命中缓存的远程会话时先以缓存首帧秒开，后台携带 `knownCursor` 按 `unchanged`、`delta` 或一次性 `2,000 ms` 原子交接槽无感追平并平移 `assistantStream.revision`。
- **冷安全后台预热与即时清存**：在线设备在无前台请求时按 `updatedAt` 降序、每设备 `concurrency = 1` 后台冷安全预热最近 **Top `16`** 个根会话（跳过 `subagent`）；任意前台 RPC 或未首帧流到达立即 `abort()` 在途预热，全部前台请求完成后等待 `300 ms` 空闲防抖窗再恢复；`session/control` 水印推进或 `api-session/status` `running: true → false` 触发低优先级增量刷新。收到 `unshared`/`not-shared`、`workspace/follow` 会话消失、`unpaired`/`revoked`、节点移除或插件卸载时即时清除对应内存缓存；设备离线超过 `30 分钟` 自动回收。

**允许清单里的方法**（其余一律 `forbidden-method`）：会话读写（`session/follow`、`session/page`、`session/events`、`session/prompt`、`session/cancel`、`session/rename`、`session/selectModel`、`session/updateQueue`、`session/resumeQueue`、`session/attachment`、`session/projections`）、已读/未读状态同步（`sessionStatus/mark`，以及全局流 `sessionStatus/follow`）、新建与分叉（`session/create`、`session/fork`，结果自动共享）、旁聊与回退（`sidechat/fork`、`sidechat/archiveUnused`、`rewind/rewind`）、子智能体（`subagents/prompt`、`subagents/selectModelByUser`、`subagents/interruptByParent`（0.2.2-rc.1，按父+子会话判定）、`subagents/interruptByUser`（0.2.2-rc.2 起，仅按子会话判定））、附件与 @ 引用（`fileUploads/upload`、`fileReferences/list`、`sessionReferenceResolver/candidates`）、面板长尾（`goals/*` 七个、`commands/list|execute`、`agentPresets/list|read|select|composed|label`、`sessionFeedback/record`、`agentTeams/setEnabled`、`userQuestions/answer|attachWait|holdTimeout|watchTimeout`、`actionCards/act`、`pluginRecommendations/describe`、`toolResults/watch`）、环境与执行宿主选项（`environmentOption/state|listDirectories|setSelection|clearSelection`、`execHostOption/state|listDirectories|setSelection|clearSelection`，均受 `allowRemoteEnvironments` 开关及零共享隐私门禁约束）、Forge 面板（`forgePanel/*` 37 个会话级方法，含 `forgePanel/follow|changesLens` 流与 `forgePanel/branches|diffBases|worktreeBases|localWrite|setAutoMerge|revisit|reviewStage|…` 读写；全局工作台 `forgePanel/review*` 与 `forgePanel/extensions` 保持不中转）、工作树（`worktreeUi/*` 10 个会话级方法，含 `worktreeUi/follow` 流及 `worktreeUi/revisit|worktreeCleanup|worktreeBases|requestWorktree|cancelWorktree|stopCreation|retryWorktree|restoreWorktree|continueInProject`）、文件树与预览（`workspaceFiles/list|changes|read|readBytes|stat|search`，以及 `officeToPdf/render` 与 0.2.2-rc.2 的 `officeKit/render`）、终端（`terminal/*`，含 0.2.2-rc.2 的 `terminal/attach|watch`）、任务（`job/list|follow|kill`）、`skills/list`、消息反馈（`messageFeedback/*`）、`schedule/list`、工作区会话操作（`workspace/pinSession|unpinSession|archiveSession|unarchiveSession|insertSessionBefore`）、以及十一个全局读：`session/control` 流、`session/list`、`workspace/follow` 流、`forgePanel/changeRequestStates` 流、`sessionStatus/follow` 流、`session/search`、`session/searchStream` 流、`session/modelCatalog`、`models/catalog`、`environmentOption/listDirectories`、`execHostOption/listDirectories` 与受零共享隐私门禁约束的 `agentPresets/list|read`（`agentPresets/select`、`agentPresets/composed` 与 `agentPresets/label` 为按 `agentId` 校验共享表的会话级方法）。`session/control`、`session/list`、`workspace/follow`、`session/search`、`forgePanel/changeRequestStates` 与 `sessionStatus/follow` 不带会话参数，安全靠**输出过滤**：每一帧/每一行/每张 PR 状态/每条已读记录只按共享表（`forgePanel/changeRequestStates` 按已共享会话的未忽略 `forgeChangeRequests` PR URL 绑定）放行，未共享会话的内容到不了客户端；`session/list` 结果行里指向不可访问会话的 `parentSessionId` 字段也会被删掉（行的其余部分照常透传）。`session/searchStream` 同样不以单个会话 ID 作为授权依据（登记为全局过滤流），但它并非完全无参数——请求可选携带 `request.seen`，客户端按本机与各服务端拆分并将虚拟会话 ID 还原为对应服务端的真实 ID 后转发，服务端对 `matches.items` 按共享表逐项过滤、在 `done` 完成帧中保留搜索状态（`hasMore`/`available`/`complete`）。`session/modelCatalog` 与 `models/catalog` 同样无参数、全局只读——服务端会把结果里的 `failures` 数组清空。`environmentOption/listDirectories` 与 `execHostOption/listDirectories` 额外要求 `allowRemoteEnvironments` 已开启且至少存在一个已共享会话（否则拒绝）。`agentPresets/list|read` 在主服务端没有任何已共享会话时受零共享隐私门禁保护（`list` 返回空预设数组、`read` 返回 `403 not-shared`；`agentPresets/select`、`agentPresets/composed` 与 `agentPresets/label` 为按 `agentId` 校验的会话级方法，始终要求对应会话已共享）；**一旦共享任意一个会话**，这道门即完全打开：已配对设备可以读取全机预设名册（自定义预设的名称、描述与失效原因），并按预设 id 读取任意预设的完整 YAML 文档（内容含系统提示词与子插件清单）——不存在逐预设或按共享会话归属的过滤，共享会话即视为同意开放全部预设资料。`sessionReferenceResolver/candidates`（@ 引用候选）同样走行级输出过滤，只放行已共享会话的行。审批/提问事件经 `$zr/events` 订阅转发，逐事件按 `agentId` 判定可达性；已共享会话（含其子会话）的 5 条会话级 emit（`api-session/status`、`api-session/activity`、`api-session/error`、`agent-preset/selected`、`goal/activation-changed`）也经同一条订阅按会话可达性过滤并转发；此外，宿主侧 5 类目录/配置/凭证变更事件（`llm/adapters-updated`、`llm/models-updated`、`settings/document-updated`、`credentials/record-updated`、`credentials/reference-updated`）会被折叠为无参 `llm/adapters-updated`（`args: []`）线帧经同一条订阅转发，其余全局 emit 一律丢弃。

`/v1/http` 那条路由是另一张按**路由名**登记的允许清单（不是方法表的一部分），纪律相同：表外路由一律 404，登记的路由只按声明的会话参数判定；子客户端一侧的对应入口是 `GET /_dsh/zen-remote/client/http/<route>`——浏览器 fetch 包装拦下的 `/api/changes.*` 虚拟 id 请求改道到这里，还原原始 id 后经中继转发，上游 Content-Type 只认 JSON，其余一律降级为 `text/plain` + `nosniff`。

`/v1/upload` 这条路由的起点在**子客户端本机**：DSH 的非图片附件上传走 Web Worker 里发出的请求，`window.fetch` 包装与 typert 拦截都够不到它，所以插件在子客户端本机后台包装宿主连接服务 `fetchRoutes` 表里的上传路由（`/api/session/uploadFileBinary`）把请求接住——带虚拟会话 id 的上传经中继流式转到服务端（本机 id 的上传原样放行、请求体一个字节不碰），超上限在子客户端本地直接拒，慢链路受客户端侧 300 秒超时约束且上传的超时与传输失败不改连接状态。本地失败也按宿主自己的「200 + 失败信封」格式回给界面，中文错误文案直接落在附件卡片上。导出（`/api/session.export`）是同一次包装的另一项：虚拟 id 的导出请求后台直接 403 `remote-unsupported`（界面里菜单项也已隐藏）。

**安全边界**：

- 中继执行时用的是 DSH 网关服务的公开调用方法，身份是操作者身份，**不在服务端替换任何 DSH 内部方法**；
- 子智能体/分叉会话不单独落表，可达性按「祖先链上有已共享会话」判定；
- `dsh-session:` 会话引用也会被扫描：DSH 会在**发消息**（`session/prompt` / `subagents/prompt` 的 content 文本块）、**改写排队消息**（`session/updateQueue` 的 edit 内容）与**斜杠命令**（`commands/execute` 参数里的全部字符串——命令处理器会把原始输入拼进下一条用户消息）这三条路径上注入被引用会话的内容，且注入时不再做权限检查，所以引用指向未共享会话的调用在服务端直接 403；@ 引用候选（`sessionReferenceResolver/candidates`）的答案也只放行已共享会话的行；
- 终端是有意开放的（桌面应用端是可信设备）：开的是**服务端**的 PTY，以服务端用户身份运行、不受智能体沙箱与审批限制；关闭会话的远程时终端流一并终止。DSH 0.2.2+ 的 `terminal/attach` 是双工流：下行是 `snapshot` / `output` / `state` / `ack` 帧，上行经 `/v1/stream-uplink` 送 `write` / `resize` 命令——拦截器不半关闭宿主的上行收件箱，而是把它和 mux 的上行窗口（形状校验，畸形丢弃）一起交给中继客户端的泵；≤ 0.2.1 的 `terminal/follow|write|resize` 三件套保留登记，两代 DSH 都能远程终端；
- `workspaceFiles/read` 等文件预览接口不限制在会话目录内（DSH 自身就不限制），服务端进程可读的文件都能读——信任前提与终端相同；
- **远程目录浏览与工作区管理边界**：网关侧 `relayPathOk` 在入口拒绝任何含百分号编码的 `/_dsh/zen-remote/relay/*` 路径（要求 `decodeURIComponent(raw) === raw`），并在 `viaGateway === true` 时将首帧 HTML 中的 `__DSH_DIRECTORY_PICKER_BACKEND__` 从 `'native'` 改写为 `'browse'`，引导经网关访问的界面改走服务端目录浏览流程；宿主侧 `src/http.ts` 对目录浏览与工作区管理 RPC 施加已鉴权 `x-zen-remote-via` 守卫（关闭 `allowRemoteWorkspaceManage` 时拒绝经网关调用），并通过 `src/remote-fs.ts`（`resolveAllowedRoots` / `validateRemoteDirectoryPath`）对目录浏览、新建目录、新建工作区以及编辑工作区时新增的目录执行 `realpath` 归一化与根目录边界校验，在配置了 `remoteWorkspaceRoots` / `LAN_GATE_REMOTE_WORKSPACE_ROOTS` 时拒绝越界路径与符号链接逃逸（工作区既有的已存目录在 `check-resources` 与 `edit` / `workspace/updateEnvironment` 中享有白名单豁免，以便已有白名单外目录保持可读与可保留）；
- 服务方在「插件桥」中逐插件管理整机数据权限。所有角色均以显式设置为准。未设置时，仅 `dsh-better-sidebar` 默认开启，其余插件默认关闭。回环执行带操作者 cookie，插件接口看到的权限与本机浏览器相同，因此桥接的边界就是声明登记的路径（exact 相等，`prefix: true` 路由含其子路径，前缀尾巴还要过原样字节形状红线）加会话共享表，**不做**参数级扫描；
- **适配器（better-sidebar）**：协作声明之外，zen-remote 为 `dsh-better-sidebar` **0.25.0 至 0.37.0 之间的十八个版本**内置了一个适配器（`src/adapters/`，不配合的第三方插件由它代为桥接，路由按前缀/路径段匹配、会话 id 在 JSON 体与路径段里改写；0.30.1 与 0.33.0 均与 0.30.0 同接口面，以同一摘要 `394de9f588d37092` 直接登记；0.34.0-alpha.0 新增 `selection.translate` 选区翻译（会话级写，随会话转发）与整个 `clues.*` 线索库方法族；0.34.0/0.34.1/0.35.0/0.35.1 与 0.36.0/0.37.0 持续扩展至四组 `CLUES_SHARE_SURFACES` 摘要，其中 `7614a30a431915da` 补充了 `git.init` 与 `git.commit-info`，`2a00a0507b8e4e25`（0.36.0/0.37.0，其中 0.37.0 面向 DSH `>=0.4.0-rc.1`、与 0.36.0 共享同一线面摘要）新增 `media.list`、`fs.realpath`、`git.repositories`、`git.publish` 与 `selection.rewrite`，并为六项长耗时调用放宽响应头等待超时：`selection.translate` / `selection.rewrite` 120 秒，`git.publish` / `git.push` / `git.pull` / `git.suggest-message` 60 秒——线索按 workspaceId 寻址、不带会话 id，桥接的定位/授权/改写全部以会话 id 为轴、没有可映射的授权单位，所以**远程会话里线索面整体拒绝**（`remote-clues-unsupported`，子客户端路由 `deny`、`client.request` 转发墙与主服务端 `server.request` 钩子三层对称把关，宁缺毋滥，不让子客户端本机的线索库混进远程会话视图），四条 `requiresSurface` 分代门控的 clue pack 分享路由同例（只在 `0.34+` 代次表面摘要下入表，且列举版本带门控路由时对 `surfaces` 白名单同样失败关闭；浏览器端由通用 `remote-fetch` 配合独立规则模块在远程会话拦截、且仅 `client`/`peer` 角色为本机线索请求加面板注解，`host` 角色零触碰，同时隐藏全部线索标签、入口及含外层 `[data-floating-window]` 壳与详情窗在内的五类浮窗）；本机会话不受任何影响）。前缀命中的尾巴过形状红线：`?`/`#`/`..`（含编码形态）或空白一律 400 `bad-request`（与协作段同一条）。**开启整机数据转发（默认开启），等于让已配对的桌面应用端读写主服务端整盘文件、执行 git 写操作（提交、推送、回滚……），并通过提交信息生成消耗主服务端的模型额度**——产品上的决定就是「读写都接、不加路径围栏」，主服务端主人应当把它当成给对方一台本机终端级别的信任，不需要时应关闭；`open.external`（在宿主机起进程）对远程会话拒绝，`settings.*` 与 `/sidebar/bundle` 留在子客户端本机；0.34.0-alpha.4 改用 DSH 原生旁聊接口，不再桥接插件的旁聊路由。较旧版本的三条 WebSocket（`/sidebar/ws/fs-watch` 文件树监视、`/sidebar/ws/agent-opens` 打开推送、`/sidebar/ws/sidechat` 侧聊推送）经字节隧道桥接——前两条的升级 URL 带会话 query，帧原样透传（浏览器不消费推送里的会话 id）；`ws/sidechat` 的升级 URL 不带任何参数，会话 id 在连接建立后的 JSON 文本帧里（`{"op":"watch","threadIds":[…]}`），走逐帧闸门：客户端把 watch 帧里的虚拟 id 逐个还原成真实 id 再转发（空数组 = 全部退订，原样放行），服务端对每个文本帧先按共享表核对、通过才交给插件（未共享的线程 id 到不了插件，连接即断），插件推回的 `{"threadId":…}` 顶层 id 换算回虚拟 id 才给浏览器（better-sidebar 的订阅比对要求虚拟 id 精确匹配）；侧聊（`sidechat.*`）转发——侧聊子会话带 `meta.parentSession`，按祖先链自动继承父会话的共享，`sidechat.start` 响应里的 `childId` 会换算成虚拟 id 回给浏览器；0.28（alpha.0 与正式版）的 `changes.ops` 长轮询（`wait: true`，最长挂 25 秒，超过中继 15 秒的响应头等待）在服务端去掉 `wait`，远程会话的「本轮文件」退回 0.26 的 2.5 秒轮询；`sidechat.models` 的模型选择器显示的是**子客户端本机**的模型目录，而选择经 `sidechat.model` 作用在**服务端**——两机目录不一致时以服务端实际生效为准；
- 每台设备并发流数有上限（32）、同时在途的 invoke 数也有上限（32，超出 429 `too-many-invokes`）；`*/internal` 形状的错误码（`gateway/internal` 等）只回码不带消息——那类消息引用的是服务端内部细节。事件应答按「转发时的订阅 + 设备」核对归属。审批/提问的转发是**先到先得**：服务端自己的界面和子客户端谁先应答谁生效，后答的一方被网关拒绝、同步成「已处理」。中继**不代答**：未共享会话的审批/提问事件不会被转发，服务端界面也不在线时这个审批就一直等待——网关会把仍未应答的事件转交给下一个连上来的订阅，等，而不是替你拒绝（代答会把整批待审批一次性判死，砸掉「推送 → 唤醒 → 审批」链路）。未共享会话的**通知类**事件（EMIT 帧：会话列表摘要、账号到期之类的服务端全局状态）一律不转发；例外仅限两类：一是已共享会话（含其子会话）的 5 条会话级事件（`api-session/status`、`api-session/activity`、`api-session/error`、`agent-preset/selected`、`goal/activation-changed`），它们只描述单个会话的运行状态、活动时间、错误信息、所选预设与目标激活，逐帧按共享表判定后虚拟化转发（断线期间的运行状态由重连后补拉列表纠正）；二是宿主侧 5 类目录/配置/凭证变更事件（`llm/adapters-updated`、`llm/models-updated`、`settings/document-updated`、`credentials/record-updated`、`credentials/reference-updated`），它们不携带原始参数，统一折叠为无参 `llm/adapters-updated`（`args: []`）线帧转发，其余全局 emit 一律丢弃。


**better-sidebar 混合版本矩阵**——桥接与否逐端判定：桥不桥看**服务端**装的 better-sidebar 版本（在适配器版本表里 + 主人同意）；界面发什么请求看**子客户端**自己的版本（UI 在本机加载）；两端 zen-remote 不同版则适配器摘要比对失败、退隐藏档：

| 两端 zen-remote | 服务端 BS | 客户端 BS | 结果 |
| --- | --- | --- | --- |
| 新（含 0.26 适配） | 0.26 | 0.26 | 全量桥接，新功能全可用 |
| 新 | 0.25 | 0.25 | 照常桥接，行为与旧版一致 |
| 新 | 0.25 | 0.26 | 桥接；0.26 新方法与 `/sidebar/write` 被 0.25 服务端 404，`ws/sidechat` 因 0.25 服务端没有该升级路由而开而即断、退回 15s 轮询——单功能降级，核心侧聊通，不误路由不写本机 |
| 新 | 0.26 | 0.25 | 桥接；UI 不发新请求，等同 0.25 体验 |
| 旧（≤ 2.2.1） | 0.26 | 任意 | 不在适配器版本表 → 未桥接隐藏档 |
| 旧 | 0.25 | 0.26 | 按 0.25 桥接；新方法被适配器以 `adapter-method-unknown` 拒绝，`/sidebar/write` 带虚拟 id 落本机插件报错（不写文件）——单功能降级 |
| 一新一旧 | 任意 | 任意 | 核心远程会话可用，适配器摘要不同 → 桥接比对失败 → 隐藏档，直到两端同版 |

### 插件桥：`POST /v1/plugin`

已桥接插件的面板请求改道（子客户端本机后台的 `match` 包装，见 `docs/plugin-bridge.md`）到达服务端后，走这条路由：坐标在请求头，**无请求体**（有体 400）。

| 请求头 | 含义 |
| --- | --- |
| `x-zr-plugin` / `x-zr-plugin-version` / `x-zr-plugin-digest` | 插件名、子客户端的插件版本、声明摘要 |
| `x-zr-path` | 插件路由路径（不含 query），原样不解码 |
| `x-zr-query` | query 字符串（不带 `?`，会话参数已是真实 id） |
| `accept`、`range` | 唯二透传给插件的请求头 |

**校验次序**（任一失败即返回，响应带头 `x-zen-remote-error: <code>`）：网关密钥与标记 → 请求体必须为空 → 坐标头形状 → 插件在本机注册表 → 版本与摘要都等于本机 → `x-zr-path` 与声明路由匹配——exact 路由完全相等，`prefix: true` 路由同时收更深子路径（与适配器段同规则；多条命中按声明次序取第一条，`x-zr-path` 原样不解码），前缀命中的尾巴还要过形状红线（适配器段同一条）：声明路径之后的尾巴（原样字节）出现 `?`、`#`、`..`（含任意 `%2e`/`%2E` 编码点，混合形态 `.%2e.` 一并堵住）或空白 → 400 `bad-request`——尾巴原样进回环请求行，`?` 会破坏 parse-once 纪律，`..` 能否逃出声明子树取决于宿主做不做 URL 规范化（此前提不钉死，故按原样字节出现即拒、不做解码后判：`.` 是无需编码的字符，合法编码器不会产出 `%2e`；`%252e` 放行同理是有意的——它是字面 `%2e` 文件名的唯一合法编码，宿主解码深度 ≤1，解出来就是普通段名）→ query 只解析一次，会话墙按路由的**有效 locator** 判：query 约定（2.1 的 `sessionParam` 或显式 `locator: { in: 'query' }`）要求该参数恰好一个且非空，过共享表（含祖先链）查的就是它；v2 locator（路径段 / JSON 体）按与子客户端同一条 adapter-core 定位规则**重定位**，逐个 id 过共享表（一个都定位不到 → 400 `bad-request`），JSON 体就在这一步按路由 `maxBody` 限长缓冲（超限 413、解析失败 400 `bad-query`），回环发送的正是这份已校验缓冲 → `scope:'server'` 路由需 `pluginBridgeConsent[plugin] === true`（现场读行配置）→ 每设备并发预算。通过后用 `URLSearchParams` 把**解析结果重新序列化**成 query 再发出——校验的与发出去的是同一个字符串。

**错误码与状态**：

| code | 状态 | 条件 |
| --- | --- | --- |
| `unsupported` | 501 | 服务端未接线插件桥 |
| `bad-request` | 400 | 带请求体；坐标头缺失或不成形；前缀命中的尾巴带 `?`/`#`/`..`（含编码形态）或空白 |
| `plugin-unknown` | 404 | 本机注册表无此插件 |
| `plugin-mismatch` | 409 | 版本或摘要与本机声明不等 |
| `route-undeclared` | 404 | 路径既不等于任何 exact 声明，也不是任何 `prefix: true` 声明的子路径 |
| `bad-query` | 400 | 会话参数缺失、重复或为空 |
| `not-shared` | 403 | 会话不可达 |
| `consent-off` | 403 | 整机数据路由且主人未同意 |
| `busy` | 429 | 该设备在途桥接请求已达 8 |
| `loopback-auth` | 502 | 回环 cookie 换取失败（无 token 地址、换不到 cookie） |
| `internal` | 502 | 回环其他失败（响应头未发出时；已发出则截断） |

**回环执行**：服务端以本机回环 HTTP 请求自己的插件路由（`127.0.0.1:<webServer.port>`），Host 头即回环地址——插件自己的鉴权与 handler 原样生效。回环请求带操作者 cookie：没有 cookie 先 `GET /?token=<服务端令牌>` 换一次（不跟随重定向，从 3xx 的 `set-cookie` 取），插件路由回答 401 时重换一次再试，仍 401 原样交回。**回环带操作者 cookie，意味着插件接口看到的权限与本机浏览器完全相同**——这是设计：改道替代的是「浏览器在本机打开面板」，不是绕过插件自己的鉴权。cookie 只存内存，不落日志、不落盘。0.2.1 起 webServer 可能是 https 自签证书：仅当目标是字面 `127.0.0.1` 时不校验证书。

**流式与预算**：插件响应的状态码与 `content-type`、`content-length`（若有）、`cache-control` 原样交回，体逐块直通（背压：子客户端读得慢，回环就走得慢）；收尾沿用中继流的排水看门狗（默认 5 秒，读不动的连接直接销毁）。每设备在途桥接请求上限 8（整个流期间占一个名额），超出 429 `busy`；收尾读不动的连接 5 秒后销毁并释放名额，中途停读的连接则最多占满该设备的 8 个名额（其余请求照常进出）；子客户端断开即中止回环请求。

**写请求（2.2 起）**：方法由头 `x-zr-method` 给出（缺省 GET）；`GET`/`HEAD` 带体仍拒绝 400，其余方法的请求体 = 插件请求体（原样字节流），体大小按 `content-length` 先判、流式累计兜底，超过该路由声明的 `maxBody` 回 413 `body-too-large`；方法不在路由声明的 `methods` 内回 405 `method-undeclared`；透传头白名单相应加入 `content-type`。

### 插件桥的 WebSocket 字节隧道：`POST /v1/plugin-tunnel/{open,send,close}`

声明 `upgrade: true` 的插件路由走这三条路由（声明侧见 `docs/plugin-bridge.md`）。中继**不解析 WebSocket**：服务端→浏览器方向是**一条 NDJSON 流式响应**，浏览器→服务端方向是**按序分块的普通 POST**，双向都是不透明字节——真正的升级握手（101 与每个帧）由插件路由在服务端本机完成，字节原样穿过隧道。唯一例外：`locator: { in: 'json-body' }` 的升级路由（如 better-sidebar 的 `ws/sidechat`）的升级握手是不带体的 GET、会话 id 在连接后的 JSON 帧里，共享表没有开包可查——这类隧道的**上行方向按 RFC 6455 切帧**，拒绝分片帧（`!fin` / `0x0`，返 `400 bad-request`），放行控流帧（`0x8`/`0x9`/`0xA`），并对 Text（`0x1`）与 Binary（`0x2`）数据帧统一按 UTF-8 JSON 解析定位会话 id、逐个按共享表核对（未共享的 id 回 403 `not-shared` 并拆隧道，帧绝不交给插件；空数组退订与无 id 帧放行），通过后帧原样写入上游；下行方向仍是不透明字节（背压恢复时继续排出缓存尾块）。query 定位的升级路由零解析开销，行为不变。

| 路由 | 请求头 | 请求体 | 成功回答 |
| --- | --- | --- | --- |
| `/v1/plugin-tunnel/open` | 与 `/v1/plugin` 相同的坐标头 | 小 JSON：`{"headers":{"sec-websocket-key":…,"sec-websocket-version":…,"sec-websocket-protocol"?,"sec-websocket-extensions"?},"head"?}`——四个 ws 头原样进升级请求（逐个做 CR/LF 检查），`head` 是 base64 的已到达早期字节，可省略 | 200 NDJSON 流（形状见下） |
| `/v1/plugin-tunnel/send` | `x-zr-tunnel`（open 首行给的隧道 id）、`x-zr-seq`（从 0 起严格递增） | 原始字节，≤ 64 KiB | `{"ok":true}`——等插件那条 socket 收下字节才回（背压：插件收不动，这次的 send 就慢） |
| `/v1/plugin-tunnel/close` | `x-zr-tunnel` | 无 | `{"ok":true}`，幂等（未知 id 也答 ok） |

open 的校验链与 `/v1/plugin` **完全共享**（注册表 → 版本与摘要 → 声明路由匹配（exact / prefix）→ parse-once query → 共享表 → 同意墙，次序与错误码一致），外加一条自己的墙：路由还必须声明 `upgrade: true`——普通路由背后没有可拨的 WebSocket 端点，404 `route-undeclared`（`prefix` 不许与 `upgrade` 同声明，前缀子路径到不了隧道）。通过后中继**自己拨本机 web server**（net/tls、只限回环；自签 https 仅对字面 `127.0.0.1` 放宽证书校验），用收到的四个头与操作者 cookie 手写升级请求（Origin 不写），把 socket 字节逐行泵进 NDJSON 流：

- 首行 `{"type":"open","tunnel":"<32 位十六进制>"}`——子客户端收到它就停止 HTTP、开始读流；拨号失败不丢连接，变成一行 `end` 再关闭；
- `{"type":"data","b64":"…"}`——上游字节（base64），每行最多 48 KiB **原始**字节（base64 会膨胀 4/3，上限按裸字节算）；
- `{"type":"ping"}` 心跳行（默认 15 秒一条）防反代掐闲置流；慢读纪律与中继流一致——客户端读不动就**暂停上游 socket**，服务端进程不为慢客户端攒字节；
- 结束行 `{"type":"end","reason":"upstream-closed"|"upstream-error"|"client-closed"}` 后流关闭；插件发的关闭字节（若有）作为 data 行先行到达，不另造 WebSocket 关闭帧。

open 的体上限 1 MiB（超出 413）；每设备并发隧道上限 8，超出 429 `busy`。隧道归属**开它的设备**（`x-zen-remote-device`）：另一台设备的 send/close 一律 404 `tunnel-unknown`；send 的 `x-zr-seq` 不等于期望序号回 409 `tunnel-out-of-order` 并**立即关闭隧道**——顺序契约破了，这条流不再可信。除这些隧道自有错误码外，其余拒绝与 `/v1/plugin` 的错误码表一致（校验链共享）。

---

## 🕸️ 节点端（peer）与虚拟网络组网

`role: peer` 加入托管控制台或自建中继网关（`gateway-server/`，部署见 [`gateway-server/README.md`](../gateway-server/README.md)）组织的虚拟网络：对端共享会话经直连/密文中转互挂，手机 PWA 与锁屏推送默认由所连网关统一承接（客户端 UI 隐藏单机 `host` 监听与本地配对表单）；仅在不接入外部网关时，才切回独立单机 `host` 角色（`:3088`）。网内多台电脑自动双向发现，把彼此**已开启远程**的会话挂进各自侧边栏——无需公网 IP，无需逐台配对码，一条邀请链接或 OAuth 授权入网。

### 三角色对比

| 角色 | `servesRole`（对外服务：网关 / 中继 / 推送半边照常挂载） | `connectsRole`（对外连接：中继客户端 / 连接池照常拨出） | 一句话 |
| --- | --- | --- | --- |
| `host`（默认） | ✅ | ❌ | 单机免网关服务端：手机扫码连入、桌面客户端连入（`:3088`） |
| `client` | ❌ | ✅ | 本机是子客户端：连接别人的服务端，不对外服务 |
| `peer` | ✅ | ✅ | 节点端加入虚拟网络：通过所连网关提供手机 PWA 与推送，同时跨机双向互挂（共享语义沿用服务端白名单；UI 不再展示单机 `host` 配置） |

角色判定纪律：`resolveRole` 只认精确字符串 `client` / `peer`，其余一律降级 `host`——配置打错字不会砍掉半个插件。`role: peer` 与 `maxServers`（`LAN_GATE_MAX_SERVERS`，1–64，默认 8）均可在进阶配置表中调整；peer 模式下网络下发的成员上限 `maxPeersFromGateway` 包含本机，远端挂载上限按它减 1 计算；本机显式配置 `maxServers` 时取两者较小值，不改写用户配置。成员离开或被本机忽略后自动补挂等待中的合格节点；降低本机挂载上限不会强制断开已有挂载，管理员撤销准入仍会立即拆除对应节点。

### 邀请链接

```
zr-net://<host>[:port]/<networkId>[?tls=0|1][#<joinKey>]
```

- 统一只用 `zr-net://` 一种 scheme，默认按主机名推断传输：回环 / 内网 IPv4 / 链路本地 / IPv6 ULA / CGNAT（Tailscale 的 `100.64.0.0/10`）/ `localhost` / `.local` / `.lan` 走明文，其余公网地址走 TLS。`?tls=0` / `?tls=1` 只在需要推翻主机默认推断时附加——公网明文站（如裸公网 IP 直连网关）的链接必然带 `?tls=0`，私网 IP 挂了 TLS 反代则带 `?tls=1`。省略 `:port` 一律按 19393 处理；网关配置 `publicUrl` 时，标准端口反代（HTTPS 443 / HTTP 80）会自动显式补齐 `:443` / `:80`，避免被误回落到 19393（未配置 `publicUrl` 时直接使用请求 `Host`，需由请求 `Host` 携带端口，否则省略端口同样按 19393 解析）。
- 历史 scheme `zr-nets://…`（强制 TLS，wss / https）与 `zr-net+insecure://…`（强制明文 HTTP/WS）仍能被解析，旧链接继续可用；但它们只是向后兼容的读取口径，新建链接不再使用这两种前缀——一律以网关控制台输出的 `zr-net://` 链接为准。
- 自建 `gateway-server` 默认支持**单端口（`19393/tcp`）原生 TLS**，也继续兼容 HTTP/WS 直连与外置 Nginx/Caddy 反代：管理员可挂载 `/certs` 目录（`ZR_GATEWAY_CERT_DIR`）或直接在控制台「网关管理 → TLS 与证书」（与「网关设置」「发信服务」并列的顶级标签页）上传/选择证书热开启 HTTPS/WSS，无需为了套反代放弃 `19393/tcp` 与 `19393/udp` + `19394/udp` 的统一端口方案。TLS 模式下节点严格校验证书信任链和主机名，失败不会静默改走明文；HTTP/WS 不提供网关控制面的 TLS 身份验证，节点会话内容仍使用独立的端到端加密和本地 TOFU。
- `#<joinKey>` 只是**首次入网凭证**：入网挑战应答握手用它完成身份绑定，此后从不在 URL 路径里明文传输。
- 链接在网关 Web 控制台生成；解析实现见 `src/peer/crypto.ts` 的 `parseInviteUri`。
- CLI 入网：`npx dsh-zen-remote setup`（未显式传 `--lang` / `ZEN_REMOTE_LANG` 时先交互选语言，TTY 下支持方向键操作；`--role peer` 默认提供 OAuth 浏览器 / SSH 设备码 + 终端二维码登录、选网/建网与边缘节点延迟探测，或切换 `zr-net://` 邀请链接），或 `dsh-zen-remote peer join --oauth` / `--oauth-browser` / `--oauth-device`（支持 `--network <id>` 与 `--relay <id|auto>`） / `<uri>`；`peer status` 查看本机 nodeId、准入状态与网内设备的连接路径；`peer trust <nodeId>` 在身份变更拦截后显式信任新身份；`peer leave` 退网。

### 连接路径优先级

每对网内节点之间按此优先级选路：

1. **`lan` 局域网直连**：对端地址与本机同网段（RFC1918 /24，或回环；不包含 `100.64.0.0/10` 等 CGNAT 虚拟隧道网段）；
2. **`p2p` UDP 打洞直连**：网关双 UDP 端口（主口 + 辅口，见网关部署文档）交换打洞坐标后直连；
3. **`relay` 网关密文中转**：1000ms 打洞窗口内直连未就绪时自动降级，流量改走网关 WebSocket——内容仍是端到端密文，网关无法解读。

后台静默重探默认按 `3s → 8s → 25s → 60s → 120s → 300s`（300s 封顶）递增退避，打通后经首包 + `200ms` 快速复检通过延迟上限（若启用）即自动切回直连；网关下发打洞坐标时附带 `startAfterMs: 20` 同步双端起打时刻，打洞窗口内收到入站 `HELLO` 且原截止距到达不足 `1000ms` 时，可将本轮截止时间延至 `HELLO` 到达后 `1000ms`（`HELLO_WINDOW_EXTENSION_MS`，每轮最多一次），若在打洞窗口内收到迟到的反射地址（reflexive endpoint）则保持窗口并在落盘时重置（保留既有临时密钥与 nonce），空闲复活触发受 `IDLE_REVIVAL_COOLDOWN_MS`（`0 / 5s / 15s / 60s / 300s`）冷却约束；引擎也会在空闲保活（`60s`）、丢包降级（`2.5s` 冷却）或本机接口变化时刷新 STUN 映射（连续失败按 `STUN_FAIL_BACKOFF_MS` `15s..300s` 退避，遇到时钟偏差时控制面 WS 重连按 `CLOCK_SKEW_BACKOFF_MS` 基础四档 `60s / 120s / 300s / 600s` 退避，实时时钟附加最多 20% 向上抖动、末档可达约 `720s`，注入测试时钟时关闭抖动）。已有直连按最后有效收包时间加 15 秒（`onDirectLost` 唯一拆会话判据）判定丢失，再回切中转（连续 2 个未获回应的 PING 也会触发降级）。保活层维护容量为 2 的在途 `pendingPings` 环（新 5s 保活周期清空上一轮过期槽位以拒绝陈旧 PONG，同周期 `+200ms` 快速确认与周期内补发则保留前槽以兼容偶发高延迟 PONG），并默认开启周期内短超时补发（`pingRetryDelayMs = 1500ms`，在 `+1.5s` 与 `+3.0s` 连续 2 次未获应答即于 `~3s` 快速触发 `demoteDirect`，而不提前销毁 15s `PunchSession`）；数据面 ARQ 在已有 RTO 定时器上检测有在途分片且连续 `stallSuspectMs`（默认 `3.5s`）零有效 ACK/SACK 的停滞流（兼容长流空闲与接收端背压零推进 SACK，回调同步 `flushInflight()` 具备重入早退保护），按 `10s` 冷却通知引擎主动降级，解决「小包 PING 通但大包 DATA 黑洞」与单向断流。主动故障降级（`setRelayPath(nodeId, true)`）无论 `arq.inflightTotal()` 是否为 0 均立即经网关发送 1 帧密封 WS `PING(streamId=0)` 降级信标，对端收到后 `0ms` 跳过晋升宽限期与乱序排空窗同步切回中转（重锚 `resetPeerForReanchor` 传 `sendDemoteBeacon = false` 不发信标，避免互锁 30s 冷却），同时引擎通过 `relayHoldCharged` 保证同一次连续故障只记账一次中转冷却（避免保活降级与随后的 `onDirectLost` 重复叠加或升级冷却步长）；晋升直连并收到首帧 UDP 后的 `2000ms` 乱序排空窗（`WS_REORDER_GRACE_MS` 默认 `2000ms`，可调范围 `500–10000ms`，`500ms` 仅为最小下界）内吸收晋升前在途旧 WS 普通帧（超过该窗口的普通帧仍兼容旧端触发降级），宽限期内迟到或同钥重放的 `HELLO` 仅回 `ACK` 不踢直连，换钥成功后自动重置入站 WS 序号计数；一侧升直连（`promoteDirect`）时立即发 1 帧 0 字节 UDP `ACK(streamId=0)` 解锁帧清零对端 `peerRelayHoldUntil` 30s 冷却锁，并配合 5s 冷却门控的 `triggerFastProbe` 在 `~300–500ms` 内完成双边对称追平（`punch-coordinate` 缺省 `pluginVersion` 时保留既有对端版本号）。冷启动期间 `PeerMux` 按 `relayHandlerWaitMs`（引擎默认 `3000ms`、`50ms` 轮询，独立 `PeerMux` 默认 `0`）等待宿主中继路由挂载就绪后再透传，消除启动瞬时 `503 relay-unavailable` 退避。控制面 WebSocket 内置 `10s` Ping / `15s` Pong 心跳保活以清理半开断网连接；当本机重连控制面或对端网关连接纪元（`connSeq`）推进时，满足条件的活跃直连会话会经 `liveDirectAcrossGatewayRestart` 跨控制面重连保活（不强退中转），其余会话则对称重置并经中转接管后重新打洞锚定；而当**本机局域网接口发生变化**时，引擎会先评估已有直连与打洞会话：健康 `direct`（`recentRxAgeMs <= keepAliveMs` 且当前活跃端点仍存在）与进行中的 `punching` 会话会被保活（`directPreservedAcrossLanChange`），通过地址重分类与主动探活平滑收敛，而陈旧直连（`> keepAliveMs`）或活跃端点已消失的会话会立即触发重锚并重新打洞，同时由 `mux` 层自动重拉握手、并在 `p2p` 路径启用有界滑动窗与基于 RTT 的自适应 RTO（初始窗口 `64`、动态范围 `32–512` / `120–1000ms`）以防大载荷丢包抖动。恢复仍需要可用的网关与对端，不能把这些默认计时理解成任意断网都能无损恢复的保证。

普通已知长度的 peer 上传与 `RelayClient` 全调用路径（除既有的 `invoke` / `openStream` / `fetchSessionSnapshot` 外，含 `connect`、`postEventResult`、`unshare`、`http`、`pluginRequest`、`pluginTunnelOpen`、`pluginTunnelSend` 与 `streamLines` 上行共 8 处路径）均叠加 `peerRecoveryMarginMs`（默认 20 秒）恢复预算，仅 `probeHealth()` 保持 `<= 8s` 封顶以免阻塞连接池巡检（中继降级窗口 `~3–4s` 短超时/停滞降级与 `15s` 无收包兜底、网关对端背压放行控制帧）。隔离正常功能验证已覆盖直连→中转、中转→直连的上传中热切，接收端字节数与 SHA256 一致、业务转发一次；不代表未知长度流、任意文件大小或所有真实 NAT 环境均已验收。`peer` 角色下 `/_dsh/zen-remote/client/*` 除 `remote-status` 外，其余携带 `x-zen-remote-via` 网关转发标记的管理与配对接口一律返 `403 via-gateway`；唯一额外豁免是当本节点开启 `allowRemoteWorkspaceManage` 时，6 条显式带 `serverId` 的工作区代理路由（`/_dsh/zen-remote/client/servers/<serverId>/{fs/list,fs/mkdir,workspaces/create,workspaces/check-resources,workspaces/edit,workspaces/delete}`）获豁免并继续执行同源与远端能力校验，仅在 `allowRemoteWorkspaceManage` 关闭时返回 `403 via-gateway`。

### 入网就绪与暂停

- 向导可展开高级项分别填写网关地址、16 位十六进制网络 ID 和可选口令；不填口令走原有人工审批流程。口令遮蔽，折叠高级项、离开表单或关闭向导会清除该草稿。
- 第三灯表示远端握手完成、可以同步，不表示某次会话数据已经同步完成。零对端显示等待其他设备；全部忽略、部分离线或旧端未提供就绪事实时不会显示全绿。
- `peer join` 默认等待就绪，超时非零退出并说明最后状态；`--no-wait` 成功仅表示已提交，JSON 分开返回 `submitted` 与 `ready`。等待期间 Ctrl-C 返回 130，不自动撤销已提交的入网申请。
- 暂停保留网络成员记录并停止业务连接；新版节点保留受限控制连接，恢复后无需重新入网。身份变更仍需管理员和相关节点分别确认各自的信任记录。
- 网络上限包含本机，`authorized / paused / mismatch` 占席位，待审批和已吊销不占。缩容保留已有挂载，暂时出现 `N > M` 会如实显示并阻止新增；扩容再补挂。

### 自建网关泛域名手机 PWA 隧道（`gateway-tls`）

自建 `gateway-server` 支持通过**单张含泛域名的证书**（推荐 `zr.example.com` + `*.zr.example.com`，或复用已有的 `*.example.com`）直接为网内每台 `peer` 设备提供独立 HTTPS Origin 的手机 PWA 入口，无需在每台电脑上重复配置 Cloudflare Tunnel 或本机反代：

- **域名分配与预授权登录**：设备入网后自动获得 `https://d-<routeId>.<baseDomain>`（非 `443` 端口自动携带 `:端口`）；管理员或网络所有者可在控制台设备详情页下方的独立 **`手机快速访问`（`PwaMobileCard`）** 卡片内设置自定义子域名（如 `studio.<baseDomain>`），或签发 5 分钟单次 `?grant=` 预授权链接与二维码直接免配对码登录。
- **证书锁定与外置反代识别**：网关内置 TLS 开启时，由 `activeCert` 识别 `*.<base>` 并**锁定只读 `pwaBaseDomain`**（后端拒改返回 `PWA_BASE_DOMAIN_TLS_LOCKED`，更换需替换证书）；外置 Nginx / Caddy / OpenResty 反代模式下需在网关控制台填入基础域名并点击「主动验证泛域名 HTTPS」（通过随机探针域名校验 DNS + 可信 CA 证书链）。若仅配置单域名证书，PC 间 `peer` 组网仍可正常运作，但不开启该多机手机 PWA 入口。
- **插件侧状态同步**：节点在 `/peer/v1/ws` 握手的 `welcome` 中可接收初始 `hostedPwa` 状态，收到 `hosted-pwa-updated` 通知后触发重新同步分配信息，并同步体现在 `/_dsh/zen-remote/admin/status` 的 `hostedGuidance` 与扁平化向导 / 设置页「手机 / 浏览器接入（PWA）」卡片内。就绪时自动拉起本机 `lan-gate` 托管回环监听并用 `ZRH1P` 前导行承载 `gateway-tls` 明文 HTTP/WebSocket 复用流（继续强制 `isLocalDirect = false` 与管理/配对路径 `403` 隔离，并以 gateway 下发的 STUN 与静态 TURN `iceServers` 尝试 WebRTC 直连升级；桌面端 `HostedDirectBridge` 默认限制总计 `16` 个、单设备 `2` 个并发 WebRTC 会话，客户端与桌面端均采用自适应 ICE 收集/排空参数：未配置可用 TURN 时在本端收集到首个符合条件的非 host 本地候选（`srflx`/`prflx`/`relay`）后等待 `400ms` 稳定窗，配置可用 TURN 时（桌面端需 UDP TURN，浏览器端支持任意 TURN）则在本端收集到 `relay` 候选后再触发 `400ms` 稳定窗，均受最长收集 `2200ms` 上限约束，桌面端默认应答超时 `3500ms`）；处于 `unconfigured_external`（外置反代尚未配置泛域名）或证书缺少泛域名时，向导与设置页同步展示直白引导、教程链接（`https://zen-remote.com/docs/gateway`）与网关控制台入口。插件在官方与自建 `peer` 接入路径中均支持消费所连接网关返回的 `hosted_route_limit_reached` 与 `disabled_by_user` 原因（当前开源自建 `gateway-server` 普通关闭仅返回 `disabled`，不触发上述两种原因）：向导与设置页会展示对应引导并隐藏自建教程链接（`showSelfHostedTutorial: false`）、仅保留网关控制台入口；其中针对 `hosted_route_limit_reached`，当网关返回有效的 `hostedRoutesUsed`/`hostedRoutesLimit` 时展示已用/上限计数，否则展示无数字配额引导。此外，切换网络或网关来源时，插件通过 `onNetworkIdentityChange` 与 `handoffFromInactiveManager` 吊销旧托管会话并清理本机旧路由状态（若旧管理器清理失败则由新活跃管理器接管重试），避免跨网或跨来源残留旧入口。
- **安全边界差异**：该模式下手机 HTTPS TLS 终结在用户自建的 `gateway-server`（或其前置反代）；用户面向界面不展示内部 TLS 徽标。网关代理时会剥离控制台 `zr_gw_session` Cookie 与伪造的 `x-zen-remote-*` 头；设备身份仍由电脑本机 `lan-gate` 签发的 `lg_device` HttpOnly Cookie 与配对审批壁垒保护。

### 网关与节点升级顺序

先备份网关数据库与 `master.key`，升级独立网关，再逐台升级节点。新网关接受 `blocked` 路径及未知延迟 `null`；旧网关可能丢弃这些遥测行，不能因控制台缺边就断言业务链路不存在。混合版本也可能无法原地恢复暂停连接，应完成双方升级后再验收恢复行为。

节点与自建网关之间在 `/peer/v1/ws` 握手期间交换轻量版本元数据（`hello` 携带节点 `pluginVersion` 与 `wireCompatLevel`；网关在 `welcome` 与 `peer-joined` 广播自身 `gatewayVersion`、`wireCompatLevel`、`wireCompatRange`、`recommendedPluginVersion` 及每个成员的 `pluginVersion`，缺省字段的老版本网关按 `0.1.0` 推断）。只有真正跨越不兼容线协议时网关才会以 `version-incompatible:*` 拒绝入网并停止重连退避；兼容前提下的版本滞后通过 `/_dsh/zen-remote/client/peer/status` 的脱敏 `versionSync`（附带剥离路径、`networkId` 与 `#joinKey` 后的 `gatewayConsoleUrl`）温和引导：仅当检测到无自更新能力的旧版 `0.1.0` 网关时在 `peer` 桌面与浏览器端弹出一次性引导弹窗（支持稍后提醒与不再提示），对已支持热更新的 `0.2.0+` 网关在对话页保持零打扰，只在设置页、向导与 `dsh-zen-remote status` 输出可按目标版本忽略的温和提醒。

节点间与网关控制面统一使用带双方身份绑定的 `zr-peer-hs-v2` 握手协议（不向旧无绑定证明降级）；`HELLO` 握手信封与网关 WS 控制面认证统一采用 `±5 分钟` 时钟容忍窗，节点与网关之间需保持系统时钟偏差在 5 分钟以内。

控制台未知延迟显示 `—`，实测 0 才显示 `0 ms`；至少一端身份阻断会显示已阻断。控制台拓扑与设备行**严格按双向直连归并**：只有双侧链路均上报直连时才计为直连并显示延迟区间；若一侧已切中转或尚未上报而另一侧仍为直连，统一显示「经网关中转」（延迟 `—`），且全直连设备绝不同时显示「正在中转」。历史 API 字段名 `liveRelayKbps` / `relayKbps` 保留，但数值单位均为 **1024 字节/秒**，界面沿用 `KB/s`。

### 节点传输升级与资源边界

- HTTP/WS 直连、单端口（`19393/tcp`）原生 TLS 与外部 HTTPS/WSS 反代接入全部支持；TLS 模式严格验证证书，不自动改成明文。
- 修复后的节点沿用原有二进制帧类型，可继续通过现有网关转发；新旧节点间正常请求和大响应可互通。要获得双方的资源回收、取消确认和接收流控保障，应升级两端节点。
- 新节点对取消进行确认和有限重试。旧节点不提供取消确认，因此混合版本不能保证丢包后的远端订阅一定释放；旧节点在最终确认缓存过期（默认 60 秒）后重发已结束流时，新端可能以重置结束它，而不会重新执行请求。
- 缓冲预算限制的是在途/排队数据，不是文件总大小，大响应和上传以分段流水线传输。持续有进展的长传输以及没有未确认数据的安静会话不按总时长关闭；有未确认数据且连续无进展达到传输期限（默认 30 秒）时，流明确失败并释放资源。
- 极端的非连续流 ID 会消耗永久终止记录的区间预算。若保护预算耗尽，节点保留既有活跃流、明确拒绝创建新流，需要重新入网建立新会话；不会丢弃防重放记录来强行恢复。正常连续 ID 会合并记录，不会每完成一个请求就消耗一个永久区间。
- 网关账户禁用的修复需要同时更新独立的 `gateway-server` 服务；仅更新桌面插件不会替换已部署网关的认证逻辑。

### 安全模型与零知识边界

- **自证明身份**：`nodeId = sha256(Ed25519 公钥)[0..8]`——拿到 `(nodeId, 公钥)` 二元组即可自行验证，网关无法伪造一台它没见过的设备。
- **会话级端到端加密**：每对节点、每个会话各交换一枚**临时** X25519 密钥对（经长期 Ed25519 签名与当前轮次确认，具体绑定强度见上方混合版本说明），HKDF 派生出双向单工的 AES-256-GCM AEAD 密钥（前向保密）。在会话数据帧中，线协议的 28 字节路由头是唯一明文（网关中继转发只看它），会话载荷对网关完全不可读。
- **独立本地 TOFU 锚定**：每台机器在本机状态文件（`~/.dsh/zen-remote-state.json` 的 `pinnedPeers`）里锚定网内对端公钥，`verifyOrPinPeerKey` 绝不自动覆盖**已锚定 `nodeId`** 的公钥。即便网关管理员重置某台设备身份、控制台里状态变成 `mismatch`，其他各机依旧按本机记录拦截（`identity-mismatch`，绝不握手、绝不挂载），直到那台机器本机显式点击「信任新身份」或运行 `dsh-zen-remote peer trust <nodeId>` 换锚。对网关新广播的**未曾见过的新 `nodeId`**，本机首次连接时会自动完成初次锚定。
- **防 `zr~` 二次套娃**：本机挂载的远端会话 id 是 `zr~<serverId>~<id>` 形状的虚拟 id；共享表拒绝把虚拟 id 再登记为本机共享会话——「A 挂 B、B 再把 A 的会话转挂给 C」的链式再中继不成立，会话数据在组网里最多经过一跳。
- **中继网关零知识**：按流量平面区分，**会话数据面**上网关只看到 28 字节路由头与密文帧，不持有任何会话密钥；**入网与在线控制面**上，网关会读取成员入网与状态维护所需的网络 ID、节点 ID 与设备公钥，管理员在控制台里能看到的是成员与在线状态，不是任何会话内容。这一零知识保护面向「诚实但好奇」的被动网关，保护已锚定节点之间的流量机密性与身份不可冒充；由于网关掌握成员准入控制面且节点对首次出现的新 `nodeId` 默认自动锚定，完全被攻破的主动恶意网关仍可向网络准入一台新节点。

---

## 🔔 推送说明

- VAPID 密钥对首次启动时自动生成，存在 `~/.dsh/lan-gate-state.json` 里（目录可用 `DSH_HOME` 环境变量改），公钥通过注入脚本下发给页面。
- 订阅接口 `/pwa/push/subscribe` 要求带有效的设备令牌 Cookie（也就是必须先配对成功），每台设备最多一条订阅，全局最多 20 条，防止陌生人往你服务器塞订阅、也防止借这个接口对外发请求。
- 自动通知**默认不含对话正文**。开启 `pushSessionName` 会附带会话名称，开启 `pushSummary` 可能显示问题或回合摘要。手动调用和模型工具可以指定通知文字。Web Push 使用 VAPID 签名和 aes128gcm 端到端加密，浏览器解密后，系统可能在锁屏和通知中心展示内容。
- 设备被吊销时，它的推送订阅一并删除；推送目标返回 404/410（订阅已失效）时网关会自动清掉这条订阅。Service Worker 侧还会监听 `pushsubscriptionchange` 自动使用缓存的 VAPID 公钥续订并重新上报 `/pwa/push/subscribe`（若设备已被吊销返回 401/403 则自动退订并触发 `dsh-pwa-auth-lost` 清理），页面侧通过 `dsh-pwa-vapid` 消息将最新 VAPID 公钥同步给 SW；点击通知（`notificationclick`）时若携带 `sessionId` 会聚焦已有窗口并投递会话路由消息（无窗口时按 `url` 打开对应会话）。
- 手机上的推送和离线功能需要第 2 步配置的 HTTPS。自 [iOS 和 iPadOS 16.4](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/) 起，先「添加到主屏幕」，再从图标打开 Web App 并授权推送。在非独立 Safari 标签页中弹出添加到主屏幕提示卡片并被用户关闭后，页面会通过 `localStorage` 的 `dsh-pwa-notif-snooze` 静默 7 天，避免每次打开都重复打扰。插件通过 `Macintosh` 和 `maxTouchPoints > 1` 识别使用桌面 UA 的 iPad。设备识别无法判断系统是否支持推送。
- 「什么时候推」由可选宿主插件 `dsh-push.mjs` 决定：它监听 DSH 事件总线并调用本机 `/pwa/push/send`。分两条腿。**事件腿（默认开、必推）**：某个工具在等你授权（会话事件 `approval/asked` 在 5 秒内未等到配对的 `approval/decided`，默认 `5000` ms，可用 `DSH_PUSH_APPROVAL_GRACE_MS` 调整），或者模型调了 `ask_user_question` 在等你回答（会话事件 `tool/call`）——这两类不受去抖压制，子代理里发生的也照推。**回合结束（默认关）**：想要「干完活就响一下」的老行为，设 `DSH_PUSH_TURN_END=1`（1.0.3 之前这是默认行为，现在改成了要显式打开）；打开之后只有顶层会话会推，子代理跑完永远不推。算哪些事件仍由 `DSH_PUSH_EVENTS`（逗号分隔）配置，默认 `agent/turn-stopping`——官方文档定义的「回合即将关闭」检查点；DSH 版本不同导致事件名对不上时用它覆盖。`DSH_PUSH_DEBOUNCE_MS`（默认 15000）控制两条通知的最小间隔。想让通知带上这回合的结果摘要？设 `DSH_PUSH_SUMMARY=1`，正文会换成本回合的**最终文本回复**（只取 `text` 内容块，思考过程不会漏出来；整回合没说话就退回「最后执行了 <工具名>」；截 120 字）——推送 payload 本身是 aes128gcm 端到端加密的，Google/Apple 的推送服务器只见密文，剩下的暴露面是你自己的锁屏和通知中心（两大系统都支持「锁屏隐藏通知内容」，介意就开）。不装它也可以自己在任何脚本里 `curl -X POST http://127.0.0.1:3088/pwa/push/send -H 'Content-Type: application/json' -d '{"title":"DSH 任务完成"}'` 手动触发。
- 「模型主动推送」由同一个 `dsh-push.mjs` 额外注册一个模型工具 `push_notify`（`title` 必填、`body` 可选），走的是同一条 `/pwa/push/send` 加密发送通道。工具描述里同时写清了**该调**和**不该调**的场景（只写前者会变成每回合都调），同一段文字还通过 `ctx.systemPrompt` 作为会话上下文再强化一遍，两处共用同一个常量、不会各改各的。宿主装了工具注册服务（`ctx.tools`）且没关闭时才会出现；`lan-gate.config.json` 的 `pushTool: false`（或环境变量 `DSH_PUSH_TOOL=0`）可以整体关掉。宿主侧限流独立于上面的自动推送：同一会话 60 秒内最多发 1 条，全部会话合计每小时最多 20 条，超出直接跳过（不发送、不算错误），避免模型高频调用把你手机刷成消息轰炸；发出去之后它会把去抖时钟拨到当下，所以紧跟其后的自动推送会被压掉。

---

## 🛡️ 安全边界

**防住了什么：**
- 配对码暴力破解——码本身 10 分钟一次性，连续 5 次错码会把那个来源 IP 锁 15 分钟。
- 码与角色绑定——Web 应用端的码进不了桌面通道，反之亦然；拿错的码不消耗、不计锁定。
- PWA 不能通过 DSH 自带的「远程连接」授权其他浏览器。普通网关和 WebRTC 直连都带有 `x-zen-remote-via` 标记，服务端对这些请求只放行 `/api/remoteConnection/status` 这项不含凭据的重连查询，同组其他方法、`/pairing/*` 和二维码登录兑换均返回 403。本机直接打开 DSH Web 仍可管理配对。
- 令牌可以随时吊销——设备丢了、借给别人用完了，设置页点一下就失效，立即生效（连接、HTTP 长流与推送订阅一并销毁）。
- 桌面应用端被关进中继前缀——它访问其余任何路径（包括 DSH 页面和 `/api`）一律 403。
- 中继三道门——设备令牌、网关标记头 + 每次加载现生成的共享密钥（`LAN_GATE_RELAY_SECRET`，不可外部指定）、按方法登记的允许清单 + 输出过滤；未共享会话的数据一步都出不来。
- 请求量——**未配对**的请求按解析出的真实客户端 IP 限流，默认每分钟 120 次，超了就 429；已配对设备不受这条限制（桌面应用端另有中继自己的并发上限）。
- 管理面只有本机能碰——生成配对码、管理设备、触发推送，这些接口只认本机直连（回环 socket、无转发头、回环 Host），经反代来的请求（一定带转发头）一律 403；带 `Origin` 的请求与带非 JSON 请求体的请求也一样 403/415，DNS 重绑定与跨站简单请求进不来；带网关标记头的请求即使本机直连也拒绝变更动作（开关会话远程除外，见上）。

**没防住什么，需要你自己注意：**
- 反代配置错了——比如不小心把 `127.0.0.1:3088/lan-gate/admin` 也挂到公网域名下，或者 `X-Forwarded-Proto` 设错导致网关判断错客户端协议，这些是配置问题，网关本身防不住。
- 令牌被别人拿到——这是单用户工具，令牌等于访问权限，没有更细的权限分级；谁拿到令牌谁就能用，怀疑泄露就去设置页吊销重配。
- **桌面应用端是可信设备**——它的终端以服务端用户身份运行、不受智能体沙箱与审批限制，文件预览不限制在会话目录内，还能在服务端任意工作区新建会话。「只有已共享会话可见」约束的是会话数据，不是这台机器；把配对码给不值得信任的计算机等于把机器交给它。
- **组网节点享有与可信桌面端同级的共享会话访问能力（并受控于网关准入面）**——网络内被准入的 `peer` 成员按「同一用户的自有可信机器」处理，在已共享会话上可开启主机终端、预览可读文件。整机数据另受各插件的转发开关控制；同时由于节点对首次见到的陌生 `nodeId` 自动 TOFU 锚定，若中继网关被完全攻破，攻击者可向网络注入新节点并触达已共享会话。请只将可信自有设备与受控或信任的网关接入同一虚拟网络。
- DSH 自身的能力边界——网关只负责把流量安全地转发给 DSH，不会也不能给 DSH 本身加它没有的安全措施（比如 `/api` 自己的信任栅栏是 DSH 那边的事）。
- 状态文件 `~/.dsh/lan-gate-state.json` 明文存着 VAPID 私钥和所有设备的令牌——这个文件本身就等于全部访问权限，注意宿主机上它的文件权限，别把 `~/.dsh` 目录同步进公共网盘或备份到不受信的地方。
- 子客户端角色另有状态文件 `~/.dsh/zen-remote-state.json`（0600，tmp+rename 原子写）：本机服务端标识、共享会话表与**全部已配对主服务端（最多 8 台）的设备令牌**都在里面——它本身就等于对所有已配对主服务端的访问权限，安全注意与上一条相同。旧版散落的 `zen-remote-server.json` / `zen-remote-shares.json` 会在首次启动时自动迁入并删除。

---

## ⚠️ 已知问题：iOS 26.x 视口收缩

现象:iPhone 上把 DSH 加到主屏、以独立 PWA 打开后,视口底部会凭空少掉一截(实测 iPhone 一台 26.5 系统上是 852 屏幕高度对 793 视口高度,少了正好一条状态栏的高度),从冷启动那一刻就在,直到你把整个 app 彻底退出重开才会恢复;在普通 Safari 标签页里打开同一个网址则完全正常。

这不是本插件的 bug,是 iOS 26.x/27 的系统级行为（独立 PWA 里第一次弹出软键盘后,布局视口可能永久性变矮,`innerHeight`/`visualViewport.height`/`100dvh` 三个值一起变小,而旧版 `black-translucent` + `viewport-fit=cover` 还会叠加触发顶部 `UIScrollEdgeEffect` 渐隐模糊带）。本仓库已将 `manifest.json` 的 `background_color` 统一设为 `#ffffff`（和浅色主题背景一致）,移除 `apple-mobile-web-app-status-bar-style="black-translucent"` 与 `viewport-fit=cover`,并配合客户端实色 `sticky` 顶栏让顶部状态栏与底部边缘都平滑融入页面（从旧版升级的 iPhone 主屏快捷方式需删掉重加主屏幕才能清除旧的 status-bar-style 快照）。

> 安卓底部那条**不是**这个值画的,别顺手改这里去治它:那是 Android 系统导航栏,跟随系统夜间模式,网页够不着(见下方「安卓导航栏」)。

这只是视觉缓解,不是根治:深色主题下这条带反而会更显眼(系统画的是 manifest 里那个固定颜色,没法跟着页面主题切换),而且它同时也是启动闪屏的颜色,所以闪屏从深色变成了浅色。真正的坏行为(视口变矮本身)只能等苹果修复系统缺陷。界面半边那边另外做了两层缓解(检测 + 主动摘窗重排),细节见该插件的 README。

---

## ❓ 常见问题

**从旧版本升级要做什么？**
旧版是按来源 IP 审批的，这套逻辑在新的令牌模型下没有意义。网关用新版本第一次启动时，会检测到旧的状态文件并直接把它改名归档成 `lan-gate-state.json.v1.bak`（不做数据迁移）。所有设备都需要重新走一遍配对流程。

**配对码提示过期或不对怎么办？**
配对码 10 分钟有效、用一次就失效，过期或用过了要回到服务端的插件设置页（DSH「插件」页的 dsh-zen-remote 区块）重新生成。如果连续输错 5 次，那个来源 IP 会被锁 15 分钟，等一等或者换个网络再试。

**推送收不到怎么排查？**
按顺序查：手机是不是用 HTTPS 域名访问的（HTTP 下浏览器根本不会注册 Service Worker，推送无从谈起）？浏览器/PWA 有没有被系统或用户拒绝通知权限？可以到本机管理页对应的状态接口（`/lan-gate/status`）看这台设备名字后面有没有 🔔 标记，确认订阅到底成功没有。

---

## ⚙️ 本机测试

```bash
npm test   # 运行全量测试（scripts/run-tests.mjs）与文档版本同步校验（scripts/sync-doc-version.mjs --check）
```

---

## 🩺 排障与匿名诊断说明

反馈问题（GitHub issue）时，先在**出问题那台机器**的插件设置页最底部点「导出诊断信息」，把下载的 JSON 直接附上——它包含版本、角色、配置形态（不含地址与令牌）、全部拦截/改道诊断计数、上传改道探针（`installedVia` 能看出 fetch-route 是经 inject 还是兜底装的）、近 300 条插件事件日志（只记事件码与 id 形态，不含对话内容；子客户端插件路由与 WebSocket 升级拒绝日志按 `(kind, plugin, reason)` 以 5 分钟窗口节流 `info` 输出并附带前窗抑制次数，窗口内重复拒绝改走 `debug` 通道且 `diagnostics().refused` / `refusalsByReason` 仍逐次精确累加，防止高频轮询洗空 300 条 `logRing`），并经过两层脱敏（绝对路径只留叶子、URL 主机名降级为地址类型、token 形态串打码）。主服务端与子客户端各导一份效果最好。远程设备经网关**拿不到**这份报告（via 墙拒绝）——它只能在本机导出。

此外，插件内置**默认开启、可随时关闭的匿名诊断**（`telemetryEnabled`，非重启热更新字段）：在出站前严格经 `parseTelemetryBatch` 闭集校验，**仅向配置的官方配对源** `/api/v1/telemetry/events`（拒随重定向 `redirect: 'error'`）发送版本号、平台/架构、角色与接入方式、功能开关布尔值、粗粒度资源分桶、每日计数、配置步骤漏斗、结构化错误码与四组闭集健康指标（`TelemetryMetricEvent`：`peer_stun` 含 `ok`/`partial`/`fail`、`peer_punch` 含 `direct_lan`/`direct_p2p`/`fallback_relay`、`hosted_webrtc` 含 `connected`/`failed`、`peer_ws` 含 `connected`/`handshake_failed`）；`installHash` 由 `~/.dsh/zen-remote-state.json` 中的本机 `telemetrySalt` 结合当前 UTC 年月单向哈希生成并按月轮换，`flowId` 仅存内存不落盘。三条本机接口（`/_dsh/zen-remote/client/telemetry-preview|ack|step`）受 `x-zen-remote-via` 403 拒绝墙保护；离线或非 2xx 静默丢弃并按 `60s..6h` 指数退避，不回填历史、不刷 `logRing`。通过设置页「匿名诊断 → 预览上报数据」、CLI `dsh-zen-remote telemetry preview` 或 `dsh-zen-remote status --telemetry-preview` 可随时审查全部实际出站结果（含成功与失败尝试），通过设置开关、`dsh-zen-remote setup --telemetry off`、`dsh-zen-remote telemetry off`、`ZR_TELEMETRY=0`、`DO_NOT_TRACK=1` 或运行期将 `ZR_OFFICIAL_PAIRING_ORIGIN` 设为 `none`/`off` 可即时停用并清空待发队列；测试环境实施 fail-closed 隔离——`NODE_TEST_CONTEXT` 非空时遥测自动硬禁用（除非显式传入 `allowInTest`），且测试运行器 `scripts/run-tests.mjs` 默认清除外层 `NODE_TEST_CONTEXT` 并为测试子进程注入 `ZR_TELEMETRY=0`（仅当显式设置 `ZR_TEST_ALLOW_TELEMETRY=1` 时放行）。peer 网关 WebSocket 握手失败按原因细分上报（超时、TLS 证书、鉴权、协议、网络、网关不可用、限流），连接建立后的保活/套接字错误不再误记为握手失败；另外，建连后收到网关 `denied` 时钟偏差拒绝时独立上报 `ws_clock_skew`（连续偏差仅首次上报，不计入 `peer_ws.handshake_failed`），托管证书热载失败与 WebRTC 数据通道断链则分别独立记为 `hosted_local_reload_failed` 与 `webrtc_dc_disconnected`；错误事件携带与心跳一致的 DSH 次版本号（优先取 profileContext `runtimeVersion`，其次 `DSH_CLIENT_VERSION` / `DSH_APP_VERSION`）。

---

## 🗂️ 项目结构

| 路径 | 作用 |
| --- | --- |
| `lan-gate.mjs` | 网关子插件入口，由主入口按 host 角色加载：spawn 网关子进程 + 生命周期管理 |
| `dsh-push.mjs` | 推送子插件（与网关一起由主入口加载）：监听 DSH 事件总线调网关本机 `/pwa/push/send`，并注册模型工具 `push_notify` |
| `lan-gate-server.cjs` | 网关本体：单文件 CommonJS（Node stdlib + `web-push` 一个运行时依赖），HTTP/WebSocket 反代 + 配对/令牌 + 限流 + PWA 注入 + Web Push |
| `pwa/manifest.json` | PWA 安装清单 |
| `pwa/sw.js` | service worker（离线缓存 + 推送通知） |
| `pwa/inject.js` | 注入页引导：注册 SW + 加载手势 + 通知订阅 |
| `pwa/touch-gestures.js` | 捏合缩放字体（边缘返回与下拉刷新已移除） |
| `pwa/app.css` | 移动触屏布局（`data-lan-device` 前缀，桌面零影响） |
| `pwa/offline.html` | 离线回退页 |
| `pwa/icons/` | SVG 源 + 192/512 PNG + maskable 图标 |
| `cordis.patch.yml` / `.example` | 插件 bundle 挂载层 / 静态挂载示例 |
| `test/gateway.test.cjs` | 网关启停、`/pwa` 资源、HTML 注入，以及推送订阅与发送、VAPID 加密、失效订阅自动清理 |
| `test/auth.test.cjs` | 配对流程、令牌、错码锁定、v1 状态归档、重启后设备存活 |
| `test/util.cjs` | 测试共用的启动/请求/配对辅助函数（本身不是测试用例） |

---

## 🧑‍💻 开发贴士

- **隔离**：网关是子进程，`lan-gate.mjs` 只负责 spawn + 生命周期，永不 import 它的服务代码进 DSH 进程。
- **移动 CSS 前缀**：新规则一律挂 `html:not([data-lan-device="desktop"])`（不是字面量 `="phone"`——真机配对后默认是 `"auto"`，从来不会被打成 `"phone"`，挂字面量等于永远不生效），**桌面必须永不受影响**。
- **app.css 只放壳级规则**：字号、弹窗、composer 外观这类排版规则不要往这里加，那是界面半边的地盘（见 README「与界面半边的分工」一节）；新规则先问一句「这条是不是在跟界面半边抢同一个元素」。
- **稳定选择器**：用 `[data-slot=...]` / ARIA 而非 hash 类名，避免前端构建后失效。
- **注入页的单引号坑**：`lan-gate-server.cjs` 里的注入脚本字符串，历史上有「双引号套双引号」bug，注意字面量转义。
- **本机直连判定**：新增/修改路由前先看 `isLocalDirect`——它是管理面 403 防护的唯一依据，别绕过它。
- **改 `pwa/*` 要重启网关**：`lan-gate-server.cjs` 在网关子进程启动时通过 `loadPwaAssetCache()` 将全部 `pwa/*` 文件一次性预加载到内存并预计算 gzip 产物与弱 ETag（同时将 `pwa/inject.js` 读入内存常量 `INJECT_JS` 用于拼装首帧 HTML），之后不再读盘——本地改完 `pwa/*` 下的任意文件都必须重启网关子进程（或重启 DSH）才会出现在响应里。

---

## 📝 更新日志

### v0.3.0

**新增**

- 与界面半边明确分工：排版类规则全部让出，本仓库只保留壳级 CSS（详见「与界面半边的分工」一节）；
- service worker 升到 v3：缓存策略从「静态壳 + 客户端资产都 stale-while-revalidate」改成「只有静态壳（manifest/图标/离线页）缓存优先，客户端 JS/CSS/API/页面 HTML 一律网络优先」，装了新版本手机上立刻吃到，不会跨部署残留旧 CSS；
- 首帧 HTML 直接带 `viewport-fit=cover`，独立 PWA 冷启动第一帧就有安全区，不用等客户端脚本补；
- `dsh-push.mjs` 新增模型工具 `push_notify`：agent 可以自己判断「该推一条给用户了」（需要决策/关键节点/出错需人工介入）主动触发锁屏推送，不必等到整个回合结束。同一条 aes128gcm 加密通道，宿主侧限流（会话 60 秒 1 条、全局每小时 20 条）与开关 `pushTool`（`lan-gate.config.json`）独立于原有的「回合结束自动推送」。

**修复**

- manifest/图标凭证豁免，不再挡在配对墙后（此前 Android/桌面 Chrome 因此看不到安装按钮，只有 iOS Safari 碰巧能装）；
- 网关剥掉 DSH 页面里排在前面的上游 manifest 标签，避免网关自己那份手机定制 manifest 被浏览器忽略；
- service worker 注册补 `scope: '/'` + 响应头 `Service-Worker-Allowed: /`，此前默认作用域只有 `/pwa/`，从未真正接管过整站；
- 删掉网关内联的 `DEVICE_CSS` 死代码副本——其中一条全屏弹窗规则会把界面半边的会话信息卡撑满屏并溢出视口，此前一直被误判为「iOS 内核差异」；
- CSS/手势的 `data-lan-device` 判定从字面量 `"phone"` 改成排除 `"desktop"`——真机配对后默认是 `"auto"`，此前这个判定条件让相关补丁在真机上从未生效过；
- 下拉刷新移除（误触发全页重载会把人从对话中间弹回列表）；边缘返回手势移除，让位给界面半边的左缘手势（原实现对 SPA 路由本就是空操作）；
- manifest 的 `background_color` 改成浅色，视觉缓解 iOS 26.x 独立 PWA 视口收缩留下的系统死区（已知系统缺陷，非根治，见「已知问题」一节）。安卓底部导航栏与该值无关。

**内部**

- `pwa/app.css` 从 163 行裁到 95 行；补充 `test/sw.test.cjs` 覆盖 service worker 的新缓存策略。

---

## 🙏 致谢

- [`dsh-mobile-gate`](https://github.com/Bernardxu123/dsh-mobile-gate)（MIT）——安全网关基座。
- [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) —— 社区插件精选列表。

---

## ⚠️ 安全须知

安装插件 = 在你的机器上运行第三方代码，权限与你本人相同。收录/发布不等于安全审查。网关默认只监听 `127.0.0.1`，不会自己对公网裸奔——所有对外访问都必须经过你自己配置、终结 TLS 的反代。请：**只在你自己的服务器上跑、别把状态文件同步到不受信的地方、定期审计 `lan-gate-server.cjs` 的变更**。

## License

MIT。网关 `lan-gate-server.cjs` 部分复用并扩展自 `dsh-mobile-gate`，原 MIT 版权与说明详见 [LICENSE](../LICENSE) 与 [NOTICE.md](../NOTICE.md)。
