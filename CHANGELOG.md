# Changelog / 更新日志

This file tracks user-visible changes (Compatibility / Added / Improved / Fixed), mirrored into each GitHub Release body (English first, Chinese second, from this release onward). Older releases are archived in [GitHub Releases](https://github.com/KyoMio/dsh-zen-remote/releases).
本文件记录用户可感知的变化，自本版本起采用英文在前、中文在后的双语格式；更早归档见 [GitHub Releases](https://github.com/KyoMio/dsh-zen-remote/releases)。

## 3.1.14（2027-01-01）

### English

#### Improved

- **Reminder experience improvements.** Refined the in-app reminder and notice experience.

---

### 中文

#### 优化

- **提醒体验优化。** 优化应用内提醒体验。

## 3.1.13（2027-01-01）

### English

#### Improved

- **Cleaner desktop and mobile notifications.** Updated desktop sidebar notice cards with the Zen Remote badge and cleaner styling, kept global notices out of conversation composers, and switched mobile PWA alerts to floating top pills with dismiss and 7-day snooze options.
- **Self-hosted gateway admin layout and performance.** Improved medium-width user table card layout in the admin console and sped up active relay lookup queries on SQLite and PostgreSQL.

#### Fixed

- **Mobile PWA cold-launch session recovery.** Opening a session from a push notification or deep link now preserves the target session across slow-loading retries, sign-in recovery, and refreshes before the workspace finishes loading.
- **Mobile touch and zoom gestures.** Kept the zoom reset button in sync, handled interrupted touches (`touchcancel`) cleanly, and fixed pinch-zoom interception when two fingers start close together.
- **Device name synchronization.** Serialized device-name updates over the relay connection and prevented reverted names from being dropped during reconnect recovery.
- **Invite links and private IPv6 addresses.** Preserved explicit `?tls` parameters in invite links across version default differences, validated private IPv6 addresses properly during peer join, and returned clear gateway errors when pairing identity lookup fails.

---

### 中文

#### 优化

- **优化桌面端与手机端通知样式。** 桌面侧边栏通知新增 Zen Remote 标识并精简卡片视觉，全局提醒不再打扰会话输入框；手机 PWA 提示改为顶部悬浮胶囊，支持关闭与 7 天不再提醒。
- **优化自建网关后台排版与查询速度。** 改善中等屏宽下的后台用户表卡片排版，并加快 SQLite 与 PostgreSQL 在高负载下的中转查询速度。

#### 修复

- **手机 PWA 冷启动目标会话保持。** 从推送通知或深链冷启动进入指定会话时，历经慢加载重试、重新鉴权或工作区尚未就绪前的刷新，均不再丢失目标会话。
- **手机端触控与缩放手势修复。** 同步修复缩放重置按钮的显示时机与触控中断（`touchcancel`）恢复，并修正双指紧贴起手时的捏合缩放拦截异常。
- **设备名称同步可靠性修复。** 串行化中继通道上的设备改名同步，修复恢复连接时将已回退设备名丢弃的问题。
- **邀请链接与内网 IPv6 校验修复。** 在新旧版本默认设置不同时保留邀请链接中显式指定的 `?tls` 参数，修正配对加入时的内网 IPv6 地址校验，并在配对身份异常时返回准确的网关错误状态。

## 3.1.12（2026-12-30）

### English

#### Compatibility

- **DeepSeek Harness `0.4.0-rc.2` & `0.4.1-alpha.1` support.** Added `peerDependencies` coverage for `0.4.1-alpha.1`, adapted browser file downloads and Web Share to `Blob` responses without extra full-file copies, synced unavailable remote agent presets with the updated built-in mode names (`Agent Mode` / `Legacy mode`), and kept the tablet narrow-header mode badge aligned with the new icon layout.

#### Added

- **Mobile workspace Manage mode.** Added a dedicated Manage mode on mobile home for organizing workspaces, alongside cleaner session timestamps and less status clutter.
- **End-to-end direct request cancellation.** Canceling or leaving an active request over a direct connection now propagates cancellation to the host cleanly instead of leaving work running in the background.

#### Improved

- **Refined setup, pairing, and modal experience.** Polished the plugin overview card, degraded-status banner, pairing wizard stepper, LAN pairing page, and PWA install guide (now dismissible with `Escape`), and unified destructive confirmations behind a shared confirmation dialog.
- **Fresher remote model selection.** Model catalog changes on paired hosts now propagate automatically, and per-peer sequence tracking prevents stale default model selections after reconnects or offline snapshots.
- **Self-hosted gateway console polish.** Improved device rows, admin tables, unified date formatting, and action labels in the self-hosted gateway web interface.
- **Steadier connections and faster local gateway loading.** Reduced background retry noise during direct/WebRTC handoffs and added bounded caching for batched plugin assets in the local gateway.

#### Fixed

- **Windows plugin updates.** Released the plugin working directory on Windows once the local gateway starts listening so plugin updates can rename or replace files without directory lock errors.
- **Safer multi-chunk file downloads and sharing.** Detected mid-read file replacements, truncations, and final-chunk races during remote file transfers, aborting cleanly instead of saving corrupted or mixed-version files.
- **Reliable copy feedback everywhere.** Added clear failure feedback and manual selection fallback across all 13 copy buttons in desktop, mobile, and self-hosted gateway views.
- **Mobile toast and banner positioning.** Aligned mobile toasts and session connection banners with the visual viewport, safe-area insets, and tablet compatibility notices.
- **Pairing flow and self-hosted gateway edge fixes.** Fixed peer OAuth join cancellation / `409` races and recovery when leaving a network fails, prevented stale TLS certificates from reloading after an FQDN change, and preserved permanent (no-expiry) user settings when saving in the self-hosted gateway console.

---

### 中文

#### 兼容

- **支持 DeepSeek Harness `0.4.0-rc.2` 与 `0.4.1-alpha.1`。** 补齐 `0.4.1-alpha.1` `peerDependencies` 声明，适配浏览器端 `Blob` 零拷贝文件下载与 Web Share，同步合并远端 `unavailable` 会话预设并更新内置模式名（智能体模式 / 传统模式），同时修正平板窄顶栏下新版模式图标徽章的排版。

#### 新增

- **手机端工作区管理模式。** 手机首页新增工作区「管理」模式，并优化会话卡片时间戳对齐、移除多余的在线绿点干扰。
- **直连全生命周期请求取消。** 直连通道下中断或离开进行中的请求时，可将取消信号透传至宿主及时收尾，避免后台空跑。

#### 优化

- **向导、配对与弹窗体验打磨。** 优化插件概览卡、降级提示横幅、配对向导步骤条、局域网配对页与 PWA 安装引导（支持 `Escape` 关闭），并统一危险操作的确认弹窗样式与页脚对齐。
- **远程模型目录实时同步。** 配对主机模型目录变更会自动触发失效刷新，并按 peer 序列号单调决议默认模型，避免重连或离线快照回退到旧模型选择。
- **自建网关控制台优化。** 改进设备列表行、管理表格、统一日期格式与操作按钮文案。
- **连接更稳、本地网关加载更快。** 降低直连与 WebRTC 切换过程中的无效重试噪声，并在本地网关侧引入有界插件合包缓存。

#### 修复

- **Windows 插件更新占用修复。** 本地网关在 Windows 上监听成功后自动释放插件工作目录，避免更新插件时因目录被占用而失败。
- **分块文件下载与分享完整性保护。** 远程分块读取文件期间如远端文件发生替换、截断或末块竞态变更，现会明确中止而不再静默保存混合或损坏的文件。
- **全站复制失败回退。** 桌面端、手机端与自建网关共 13 处复制入口补齐失败提示与手动选中复制回退。
- **手机端提示与横幅定位修复。** 修正手机端 Toast 与会话连接横幅在可视视口、安全区及平板兼容提示共存时的定位与遮挡问题。
- **配对竞态与自建网关细节修复。** 修复 OAuth 加入取消 / `409` 竞态及离开网络失败后的状态恢复、FQDN 变更后误重载旧证书，以及自建网关保存用户资料时误清永久有效期的问题。

## 3.1.11（2026-12-28）

### English

#### Compatibility

- Improved local gateway compatibility with DeepSeek Harness `0.4`, including support for its updated timer service.

#### Added

- **Plugin reload status.** When a newer plugin version is installed on disk but not yet loaded, desktop, mobile, and Settings now show a clear "reload pending" notice and clear it automatically after a restart or plugin reload.

#### Improved

- **Unified notifications.** Desktop, mobile, and Settings now share one notice style with clearer icons and badges. Remote session offline banners wait briefly for unstable networks and offer an inline Reconnect now action.
- **Live plugin and host updates.** Plugin bridge adapters are re-checked when plugins change, paired hosts refresh their compatibility data automatically, and reconnecting now targets the exact paired server.
- **Safer remote workspace management.** Unavailable primary folders now block folder changes with a clear explanation, unavailable extra folders can still be saved or removed, and local-only workspace actions no longer appear on remote workspaces.
- **Small-screen layout polish.** Phone compatibility notices span the full width, tablet notices no longer block taps on underlying controls, and the mobile worktree selector aligns horizontally.

#### Fixed

- Fixed copying the device authorization code on non-HTTPS LAN addresses, with clear feedback when copying still fails.
- Fixed push notification resync after an offline cold start; it now waits for connectivity, retries automatically on reconnect, and stops on authentication errors.
- Fixed remote workspace directory checks leaking across sessions or hosts.
- Fixed inconsistent member profile values and error responses between SQLite and PostgreSQL self-hosted gateways.

---

### 中文

#### 兼容

- 提升本地网关对 DeepSeek Harness `0.4` 的兼容性，适配新版定时器服务。

#### 新增

- **插件待重载提示。** 插件新版本已安装到磁盘但当前进程尚未加载时，桌面端、手机端与设置页会显示明确的「待重载」提示，并在重启或重载插件后自动消失。

#### 优化

- **统一提示样式。** 桌面端、手机端与设置页现共用一套通知样式，图标与标签更清晰；远程会话离线横幅会先等待网络抖动恢复，并提供内联「立即重连」按钮。
- **插件与主机实时更新。** 插件变化时会重新检查桥接适配器，已配对主机会自动刷新兼容信息，重连请求也会精确指向对应的已配对服务器。
- **更安全的远程工作区管理。** 主目录不可用时会明确提示并阻止保存目录更改，附加目录不可用时仍可保存或移除，远端工作区不再显示仅限本地的操作入口。
- **小屏排版优化。** 手机端兼容提示改为全宽显示，平板端提示不再遮挡底层控件点击，手机端工作树选择器改为横向对齐。

#### 修复

- 修复非 HTTPS 局域网地址下无法复制设备授权码的问题，并在复制仍失败时给出明确提示。
- 修复离线冷启动后的推送同步异常：现在会等待网络恢复，在重连后自动重试，并在鉴权失效时停止重试。
- 修复远程工作区目录检查可能跨会话或跨主机串扰的问题。
- 修复自建网关在 SQLite 与 PostgreSQL 下成员资料字段和错误响应不一致的问题。

## 3.1.10（2026-12-28）

### English

#### Compatibility

- Updated compatibility with `dsh-better-sidebar` `0.37.0` and completed DeepSeek Harness `0.4.0-rc.1` support for settings, file transfers, and mobile session status.

#### Improved

- Self-hosted gateway admin pages load faster with many accounts and devices.

#### Fixed

- Fixed occasional stalls on self-hosted gateway mobile connections under heavy traffic.
- Fixed self-hosted gateway console links not opening the Gateway tab directly, and one-time login links showing "Copied" when copying fails.

---

### 中文

#### 兼容

- 适配 `dsh-better-sidebar` `0.37.0`，并补齐 DeepSeek Harness `0.4.0-rc.1` 下的设置接口、文件上传导出与手机顶栏会话状态显示。

#### 优化

- 加快自建网关管理后台在多账号、多设备下的页面加载速度。

#### 修复

- 修复自建网关手机访问在高负载下偶发卡顿的问题。
- 修复自建网关控制台跳转未直达「网关」标签页，以及复制失败时一次性登录链接仍显示「已复制」的问题。

## 3.1.9（2026-12-27）

### English

#### Compatibility

- **DeepSeek Harness 0.4.0-rc.1 support.** Works with DeepSeek Harness 0.4.0-rc.1 across remote search, file downloads, settings navigation, and the mobile composer, while keeping 0.3.0 working smoothly.
- **Smoother sidebar plugin compatibility.** Minor `dsh-better-sidebar` version differences between computers now stay connected with a gentle notice instead of pausing.

#### Added

- **Upgrade and compatibility reminders.** Desktop, mobile, and Settings now show clear notices when a host or plugin is outdated or mismatched. Routine reminders can be dismissed or snoozed for 7 days.
- **Mobile update dismiss and action feedback.** The mobile update banner now sits below the top bar with a Later button, and remote workspace actions show inline error messages and a Cancel button when editing paths.

#### Improved

- Direct connections and local page loading are faster, and hidden browser tabs pause background refresh to save CPU and battery.
- Mobile workspace dialogs and the remote folder browser work more smoothly on small screens, with better keyboard and screen-reader support.
- Self-hosted gateways handle many online devices more efficiently with lower database load.

#### Fixed

- Fixed direct connections failing on some VPN or IPv6 networks.
- Fixed the iOS push reminder not staying dismissed for 7 days.
- Fixed self-hosted gateway console notices appearing behind dialogs, form and account-switching glitches, narrow-screen sign-in wrapping, and light-mode error page colors.

---

### 中文

#### 兼容

- **支持 DeepSeek Harness 0.4.0-rc.1。** 完整适配 0.4.0-rc.1 的远程搜索、文件下载、设置跳转与手机输入区，同时保持 0.3.0 正常使用。
- **放宽侧边栏插件跨版本兼容。** 两端 `dsh-better-sidebar` 存在小版本差异时继续保持可用并给出轻提示，不再轻易中断。

#### 新增

- **升级与版本兼容提醒。** 电脑端、手机端与设置页统一提示过旧版本或插件版本不一致，常规提醒可本次忽略或 7 天内不再提示。
- **手机更新提示与操作反馈。** 更新横幅移至顶栏下方并新增「稍后」按钮；远程工作区操作新增内联错误提示，编辑路径时支持取消。

#### 优化

- 直连传输与页面加载更快，浏览器切到后台时自动暂停轮询以降低耗电。
- 改善手机工作区弹窗在窄屏和 iOS 上的输入排版，完善远程目录浏览器的键盘与读屏操作。
- 降低自建网关在多设备同时在线时的数据库负载。

#### 修复

- 修复部分 VPN 或 IPv6 网络下难以直连的问题。
- 修复 iOS 推送提示关闭后未记住 7 天不再提示的问题。
- 修复自建网关控制台提示被弹窗遮挡、表单校验与切账号异常、窄屏登录排版错位，以及浅色模式错误页配色异常的问题。

## 3.1.8（2026-12-25）

### English

#### Added

- **Remote workspace management.** Create, browse, edit, and delete workspaces on remote computers from desktop or mobile, with a switch on the host to control remote edits.
- **DeepSeek Harness 0.4.0 support.** Works with DeepSeek Harness 0.4.0 and syncs remote workspace environments automatically.
- **Mobile back and dismiss gestures.** Swipe from the left edge to go back and drag down to close the share sheet.

#### Improved

- Switching local networks keeps active direct connections alive instead of disconnecting.
- Mobile connections fall back and recover more steadily on restrictive networks.
- Remote Git actions such as push, pull, and commit message generation wait longer before timing out.
- Improved dark mode contrast, narrow-screen layouts, and gateway console responsiveness.

#### Fixed

- Fixed mobile sheet placement, landscape settings scrolling, and missing header controls when editing remote folder paths.
- Fixed repeated sign-in or offline loops on phone pages and Windows remote path errors.

---

### 中文

#### 新增

- **远程工作区管理。** 在电脑端和手机端都能直接新建、浏览、编辑和删除远程电脑上的工作区，主机端可自行开关远程修改权限。
- **支持 DeepSeek Harness 0.4.0。** 新增支持 0.4.0 版本并自动同步远程工作区环境。
- **手机手势操作。** 支持从屏幕左边缘右滑返回，以及下拉关闭分享弹窗。

#### 优化

- 切换局域网或网卡时不再打断已建立的直连，弱网或受限网络下手机连接更稳。
- 远程 Git 推送、拉取和生成提交信息等待时间更长，减少大仓库超时。
- 优化深色模式对比度、手机窄屏弹窗排版与网关控制台加载速度。

#### 修复

- 修复手机端弹窗错位、横屏设置页无法滚动及编辑远程路径时顶栏消失的问题。
- 修复手机页面退出登录后循环刷新，以及 Windows 远程文件夹路径识别异常的问题。

## 3.1.7（2026-12-23）

### English

#### Compatibility

- Updated compatibility with `dsh-better-sidebar` `0.36.0` and DeepSeek Harness `0.3.0-rc.4`.

#### Improved

- **Faster, steadier direct connections**: mobile and peer-to-peer direct connections connect faster, succeed more often on restrictive networks, and recover automatically when your network changes or drops briefly.
- **Better mobile & tablet experience**:
  - Settings and setup dialogs stay visible above the on-screen keyboard in both portrait and landscape.
  - Tablets now show a clear connection banner with a Retry button when disconnected, and mobile/tablet pages reconnect automatically when you come back online without reloading the whole page.
  - Added a maskable app icon and automatic dark/light status bar color matching across pairing, offline, and loading screens.
- **Easier tap and keyboard controls**: buttons, menus, tabs, and dialogs across mobile and desktop are easier to tap and navigate with a keyboard or screen reader.
- **More reliable push notifications**: push subscriptions renew automatically and open directly into the target session on cold start, with better iPad support.

#### Fixed

- Fixed brief network hiccups unexpectedly dropping healthy mobile direct connections or keeping direct mode disabled afterward.
- Fixed mobile pages getting stuck in a reload loop after a device is unpaired, or reloading unexpectedly when regaining internet.
- Fixed push notification endpoints accepting unsafe local/private addresses.

---

### 中文

#### 兼容

- 适配 `dsh-better-sidebar` `0.36.0` 与 DeepSeek Harness `0.3.0-rc.4`。

#### 优化

- **直连更快、更容易连上**：手机直连与设备间 P2P 直连建连更快，在复杂网络下直连成功率更高，切换网络或短暂断网后可自动恢复。
- **手机与平板体验优化**：
  - 设置与配置向导弹窗在竖屏、横屏弹出软键盘时自动避让，不再被键盘遮挡。
  - 平板端断连时新增顶部悬浮提示条与重试按钮；手机和平板恢复联网后自动静默重连，不再整页刷新丢失现场。
  - 补充适配圆角/圆形裁切的应用图标，并让配对页、离线页与加载页自动跟随浅色/深色主题配色。
- **点按与键盘操作更顺手**：增大可点击控件触控区域，完善弹窗、标签页、菜单与表单的键盘和读屏支持。
- **推送提醒更稳定**：推送订阅自动续期，冷启动点击通知可直达对应会话，并优化 iPad 识别与支持。

#### 修复

- 修复网络短暂波动误断开健康手机直连，或导致后续一直无法切回直连的问题。
- 修复设备取消配对后页面反复刷新，以及恢复联网时误触发整页重载的问题。
- 修复推送地址未拦截内网与本机地址的安全问题。

## 3.1.6（2026-12-21）

### English

#### Added

- **Share and save remote files on mobile**: download remote files directly to your phone or use the system share sheet to send or open them in other apps.

#### Fixed

- Fixed DSH unexpectedly exiting on Windows when VPN or network connections briefly change ([#99](https://github.com/KyoMio/dsh-zen-remote/issues/99)).
- Fixed occasional disconnects when the system clock changes.
- Fixed missing file titles on mobile deliverable cards and sideways page shifts when tapping near the right edge.
- Fixed remote browsers accidentally opening local desktop dialogs when tapping computer-only file or folder actions.

---

### 中文

#### 新增

- **手机端支持分享与保存远程文件**：可将远程文件直接下载到手机，或调起系统分享菜单转发、用其他应用打开。

#### 修复

- 修复 Windows 下切换 VPN 或网络变动瞬间可能导致 DSH 意外退出的问题（[#99](https://github.com/KyoMio/dsh-zen-remote/issues/99)）。
- 修复系统时间变动时可能误判掉线的问题。
- 修复手机端交付物卡片不显示文件名，以及点屏幕右侧时页面偶尔横向偏移的问题。
- 修复远程浏览器点击「打开文件」「在文件夹中显示」等电脑端操作时，误在电脑上弹窗的问题。

## 3.1.5（2026-12-19）

### English

#### Fixed

- Fixed continuous background session history downloads when recent sessions exceed the cache budget or multiple connected machines compete for cache space. Prewarm now keeps the newest sessions that fit without evicting recently opened sessions or paged history, and resumes automatically once space is freed.
- Fixed background prewarm retrying repeatedly without delay after unexpected or inconsistent snapshot responses.

---

### 中文

#### 修复

- 修复近期会话总量超出缓存上限或多台已连接设备共用缓存时，后台预热持续重复下载会话历史的问题。现在会优先保留能装下的最新会话，不再挤掉已打开的会话与历史分页，并在空间释放后自动恢复。
- 修复后台预热在收到异常或不一致的快照响应后零延迟反复重试的问题。

## 3.1.4（2026-12-18）

### English

#### Compatibility

- Updated for DeepSeek Harness `0.3.0-rc.4` mobile session panels, model and subagent popovers, session menu, and turn folding.

#### Added

- **Remote-first workspace grouping**: remote workspaces now appear ahead of local ones on desktop and mobile with host tags and status dots; desktop supports collapsing the section and no longer adds a duplicate relative timestamp.
- **Automatic sign-in renewal**: official account sessions renew automatically, stay signed in across brief outages or rate limits, and resume cleanly when reopening the wizard or CLI.
- **Clearer mobile browser prompts**: in-app browsers such as WeChat, Feishu, and DingTalk prompt users to switch to the system browser without consuming one-time links; added guidance for Chrome/Edge on iOS and common Android vendor browsers.
- **Out-of-the-box push setup**: switched the default push contact email to a routable address and auto-links your account email so iOS push works out of the box; Settings shows push status and keeps in-app reminders when browser push is unavailable.

#### Improved

- **Faster, steadier mobile startup**: quicker reopens, reusable caches across restarts with a refresh banner for new versions, a consistent 12-second retry prompt on slow networks, and removed the bottom debug line from the loading screen.
- **Simpler mobile header**: the gear button opens Settings directly, with a separate install guide button shown when needed.
- **More reliable connections and probing**: prefers direct probing around browser proxies to avoid VPN misrouting, and gives mobile direct connections more tolerance when switching apps.
- **Mobile model search keyboard support**: keeps the search sheet above the soft keyboard and restores it after pressing Enter or dismissing.

#### Fixed

- Fixed exit status when cancelling CLI setup with `Ctrl+C`.
- Fixed Windows and cross-platform compatibility issues across file saving, CLI setup, local connections, path handling, and network detection.
- Fixed remote workspace sync issues that could keep workspaces hidden or out of date after refreshes and reloads.
- Fixed direct mobile connection setup when network candidates arrive right after handshake completion.
- Fixed mobile cold starts resetting a selected remote workspace back to All too early.
- Fixed text escaping and accessibility labeling in mobile foreground reminder banners.

---

### 中文

#### 兼容

- 适配 DeepSeek Harness `0.3.0-rc.4` 的手机会话面板、模型与子智能体弹层、会话菜单及回合折叠。

#### 新增

- **远程工作区置顶分组**：桌面与手机端都将远程工作区排在本地工作区之前，展示主机名标签与状态圆点；桌面端支持折叠分组，不再重复显示额外的相对时间。
- **官方账号登录自动续期**：登录后自动续期，短暂断网或限流时保留登录状态，重开向导或终端可接着完成配置。
- **手机浏览器引导升级**：微信、飞书、钉钉等应用内浏览器会提示改用系统浏览器打开，且不消耗一次性链接；补充 iOS Chrome/Edge 与常见国产安卓浏览器的添加主屏说明。
- **推送开箱可用**：默认发件联系邮箱改为可路由地址并自动关联登录邮箱，iOS 推送默认可用；设置页补充推送状态提示，不可用时保留应用内提醒。

#### 优化

- **手机启动更快更稳**：加快重开速度，重启电脑后继续复用未变动的缓存，有新版时提示刷新，慢网统一在 12 秒给出重试按钮，并去掉加载页底部的调试信息行。
- **手机首页顶栏精简**：齿轮按钮直接打开设置，需要时旁边单独显示安装指南按钮。
- **连接与测速更稳**：优先绕开浏览器代理直连测速，避免 VPN 误选节点；放宽手机直连与切后台保活容忍度，减少误掉线。
- **手机模型搜索适配键盘**：搜索框打开时自动避开软键盘，收起或回车后恢复原位。

#### 修复

- 修复终端配置按 `Ctrl+C` 取消时的退出状态问题。
- 修复 Windows 及跨平台在文件写入、命令行配置、本地通信、路径处理与虚拟网卡识别等方面的兼容性问题。
- 修复远程工作区在刷新或重载后可能被误隐藏或同步异常的问题。
- 修复手机直连在握手完成后漏处理后续候选地址的问题。
- 修复手机端冷启动时远程工作区筛选过早重置回「全部」的问题。
- 修复手机端前台提醒横幅的文本转义与无障碍标签问题。

## 3.1.3（2026-12-16）

### 优化

- **优化手机端选图与输入体验**：长文件名自动压缩为短名，缩略图以单行横滑条展示并支持一键移除引用；收窄软键盘弹出时的输入区高度上限，桌面端保持不变。

### 修复

- 修复 DSH `0.3.0-rc.3` 下阻塞提问超时等待与暂停控制的远程同步问题。
- 对齐自建网关 `0.2.7` 的令牌优先鉴权、多实例可信代理校验与管理员改密后旧会话失效行为。

## 3.1.2（2026-12-15）

### 新增

- **新装引导与账号切换提示**：首次安装未配置时，桌面侧栏底部会显示配置入口，点一下即可打开向导，配完或选择「不再提示」后自动隐藏；此前用链接接入官方服务的设备，也会在不断开连接的前提下提示切换为账号登录。
- **离线页面显示最近在线时间**：电脑离线时，手机离线页会显示最近在线时间和排查建议，并在电脑恢复在线后自动刷新进入，不再反复重载页面。

### 优化

- **配置向导更直观**：首屏优先展示「官方远程服务」和「局域网直连」，自建等进阶方式收进折叠区；优化配网流程。
- **统一官方登录入口**：在自建网关入口填入官方服务地址或链接时，会直接提示改用官方账号登录。
- **优化手机端侧边卡片设置页**：改善窄屏下的换行排版与按钮点击体验，避免弹窗内容被遮挡或挤压。

### 修复

- 修复远程会话中未开启桥接的插件反复重连的问题。
- 修复切换网络后二维码显示异常、向导校验状态错乱，以及命令行配置取消后误改本地设置的问题。

## 3.1.1（2026-12-13）

### 修复

- **修复 DSH `0.3.0-rc.1` 及更新宿主上远程会话的侧边栏面板桥接失效**。`dsh-better-sidebar` rc 线（v0.34.0 起）的线协议面相对 alpha 线新增两个 git 方法（`git.init`、`git.commit-info`），整体指纹随之变化而未入桥接白名单，桥接按失败关闭设计整代拒转——远程会话里的文件树、git、任务面板全部落空。本版将 rc 线指纹（四代版本 v0.34.0–v0.35.1 逐位相同）收录白名单并补齐方法表，桥接恢复；线索库依旧按设计在远程会话隐藏。本地使用与各旧版本宿主不受影响。

## 3.1.0（2026-12-12）

### 兼容

- 适配 DeepSeek Harness `0.3.0-rc.1`，支持执行环境选择、旁聊清理、Agent 预设组合与终端交回。RC.1 已移除实验性消息回溯，已有回溯会话仍可打开。新建回溯需要仍提供该服务的旧宿主。
- 适配 `dsh-better-sidebar` `0.34.0-alpha.4` 的原生旁聊，保留旧版旁聊支持。仅此插件默认允许转发整机数据，包括文件读写和 Git 操作。已有权限设置优先，可在「高级选项 → 插件桥」关闭。

### 新增

- **自建网关泛域名手机访问与扫码直登**。配置泛域名证书或反向代理后，每台电脑都可获得独立的 HTTPS 手机入口，无需逐台配置公网地址。控制台的「设备详情 → 手机快速访问」支持自定义子域名、校验反向代理、设置同账号免确认登录，以及生成 5 分钟内有效的一次性二维码与链接。请搭配自建网关 `0.2.6` 或更高版本使用。
- **按需生成短期邀请链接**。自建网关新建网络时默认不签发口令，生成的邀请链接默认有效 30 分钟，最多使用 10 次。网络属主用账号密码登录后可免邀请重新入网，人工审批模式仍需批准。
- **匿名诊断**默认开启。即使使用自建网关，插件启动后也可直接向官方服务报告版本、平台、接入方式、功能开关、用量统计、向导步骤和错误码。匿名标识每月轮换，不含会话正文、路径、域名或账号。

### 优化

- 向导显示网关连接状态和在线节点数。「高级选项」按界面与显示、远程共享、推送、插件桥、隐私与诊断分组，支持隐藏空闲远程工作区、闲置休眠、自动共享新会话与细分推送通知。
- 仅在 DSH 启用远程执行环境服务后，向导和设置页才显示「允许远端使用本地的远程环境」开关。隐藏期间保留原设置。
- 节点模式的手机访问和推送由网关提供，隐藏本地主机配对开关。经网关访问时隐藏 DSH 原生远程连接和配对通知，本机入口保留。DSH 自身监听 HTTPS 时，手机流量走加密中继。
- 手机首页和会话页持续断线 3 秒后显示连接状态与重试按钮。离线页支持自动和手动重试，区分电脑离线、接入暂停与服务异常。
