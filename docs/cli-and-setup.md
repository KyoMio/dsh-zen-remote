# CLI 命令、手动安装、升级与状态文件说明

> [中文首页](../README.zh-CN.md) · [配置字段参考](configuration.md) · [接口与插件兼容](api-and-compatibility.md) · [界面图文演示](visual-walkthrough.md) · [English](cli-and-setup.en.md)

## 无头服务器 CLI 工具（`dsh-zen-remote`）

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

## 手动编辑 Profile / 本地开发（`link:` 安装）

把依赖写进 profile 的 `package.json`（桌面端在 `~/.dsh/profiles/desktop`，Web 端在 `~/.dsh/profiles/web`），并确保 `"dsh-zen-remote"` 已加入同文件 `dsh.profile.bundles` 数组末尾：

```jsonc
// ~/.dsh/profiles/desktop/package.json
{
  "dependencies": {
    "dsh-zen-remote": "^3.1.6"        // 本地开发换成 "link:/path/to/dsh-zen-remote"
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

## 升级与卸载

- **开着 HMR 升级插件**：先卸载再添加（`dsh plugin --profile <name> remove dsh-zen-remote` 后再 `add`），直接在运行中的旧版上覆盖安装不会被干净接管。
- **DSH 0.2.1-alpha.3+ 模板重置**：`dsh --profile <name> --from-default-profile <模板>` 会用新副本覆盖自定义 profile，执行前请先备份 `~/.dsh/profiles/<name>`。
- **从 1.x 升级**：2.0 起挂载层合并为 `dsh-zen-remote` 单行，请删掉 `cordis.patch.yml` 里旧的 `dsh-zen-remote-gateway` / `dsh-zen-remote-push` / `dsh-push.mjs` 行。原有配置与已配对设备全部自动保留。
- **彻底卸载**：在「插件」页点「卸载」后重启。若需连同配对与共享记录一并清空，删除 `~/.dsh/lan-gate-state.json`、`~/.dsh/lan-gate.config.json` 与 `~/.dsh/zen-remote-state.json`。

## 状态文件与匿名诊断

- **状态文件**：网关配对状态存于 `~/.dsh/lan-gate-state.json`；主进程三合一状态文件 `~/.dsh/zen-remote-state.json`（`0600`）统一保存本机 `serverId`、共享会话表 `sessions`、客户端列表 `servers`、节点端状态（`peerIdentity`、`peerNetwork`、`pinnedPeers`）以及匿名诊断偏好和本地盐值（`telemetryOptOut`、`telemetryPrompted`、`telemetrySalt`）；托管的 Cloudflare 令牌以 `0600` 权限存于 `~/.dsh/zen-remote-ingress/`。
- **匿名诊断**：默认开启，独立使用或连接自建网关时也可能从启动起直接向官方服务上报。数据包含每月轮换的匿名标识、版本、平台、角色、接入方式、功能开关、资源数量区间、每日操作计数、向导步骤和错误码，不含会话正文、路径、域名或账号。详见[隐私政策](https://zen-remote.com/legal/privacy)。在设置里或用 `dsh-zen-remote telemetry preview` 查看最近 20 次发送尝试（包括失败记录）。可在设置里或用 `dsh-zen-remote telemetry off` 关闭，首次启动前也可设置 `ZR_TELEMETRY=0` 或 `DO_NOT_TRACK=1`。

## 已知限制

- 同时打开多个 DSH 窗口时，客户端对「当前正打开哪个会话」的判断可能存在偏差。
- 切换服务端或服务端重建同 ID 工作区后，需刷新一次客户端页面以重新加载侧边栏分组。
- 远程会话禁用「导出会话」，并隐藏会在服务方本机弹窗的「在访达中显示 / 在应用中打开」按钮。
- 经反向代理在外部浏览器访问时，DSH 宿主自身的「设置」页不可修改（DSH 官方设计将设置 RPC 限制为本机回环连接），修改插件配置请直接在服务方本机操作。
