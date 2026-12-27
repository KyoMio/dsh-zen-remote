# Changelog / 更新日志

This file tracks user-visible changes (Compatibility / Added / Improved / Fixed), mirrored into each GitHub Release body (English first, Chinese second, from this release onward). Older releases are archived in [GitHub Releases](https://github.com/KyoMio/dsh-zen-remote/releases).
本文件记录用户可感知的变化，自本版本起采用英文在前、中文在后的双语格式；更早归档见 [GitHub Releases](https://github.com/KyoMio/dsh-zen-remote/releases)。

## 未发布

### English

#### Compatibility

- **DeepSeek Harness `0.4.0-rc.1` support.** Adapted host relay, cross-node session search, multi-host file downloads, native settings navigation, and the `0.4.0-rc.1` mobile composer layout while keeping DSH `0.3.0` working smoothly.
- **Rolling support window & runtime override.** Defined the DSH and `dsh-better-sidebar` support window in a single `compat-window.json` manifest (minimum `DSH >= 0.2.1-alpha.2`, next scheduled raise to `DSH >= 0.3.0` and `dsh-better-sidebar >= 0.34.0` at `DSH 0.5.0-rc`) with live `ZR_COMPAT_*` environment variable overrides, and removed legacy pre-0.2.1 compatibility code.
- **Smoother `dsh-better-sidebar` cross-version bridging.** Compatible patch differences and backend-identical minor versions (such as `0.34.x` with `0.35.x`) now stay bridged with a gentle notice instead of pausing, while protocol-breaking mismatches remain blocked safely.

#### Added

- **Unified compatibility & upgrade reminders.** Desktop sidebar, remote session banner, mobile/tablet PWA home, and Settings diagnostics now share one reminder style for sunsetting versions, unsupported hosts, and plugin bridge drift. Soft reminders support session dismissal or 7-day snooze and reset automatically on version or policy changes; hard blocks stay visible without locking the chat input.
- **Faster direct DataChannel transfers.** Direct peer and mobile WebRTC connections now negotiate bidirectional binary framing when both sides support it, falling back automatically for older versions.
- **Mobile update banner & remote action feedback.** The PWA update banner now appears below the mobile header with a Later dismiss option; remote workspace actions display inline error messages and a Cancel button when editing paths.

#### Improved

- **Lower latency and idle overhead.** Reduced copies and CPU usage across direct connections, WebSocket framing, and local gateway page caching; background tabs now pause polling and skip redundant UI updates.
- **Better mobile dialogs and accessibility.** Prevented iOS input zoom on workspace forms, refined narrow-screen stacked rows and back navigation, and improved keyboard and screen-reader support in the remote directory browser.
- **Faster self-hosted gateway heartbeats.** Batched relay heartbeat and quota queries in the self-hosted gateway to reduce database load with many active nodes.

#### Fixed

- Fixed direct peer candidate selection on VPN, virtual-adapter, and dual-stack IPv6 networks, and unified ICE/STUN/TURN URL parsing.
- Fixed the non-standalone iOS push reminder not remembering its 7-day snooze after dismissal.
- Fixed self-hosted gateway console toasts appearing behind modals, modal form validation and account switching issues, narrow-screen OTP row wrapping and login toolbar overlap, and light-mode tunnel error page colors.

---

### 中文

#### 兼容

- **支持 DeepSeek Harness `0.4.0-rc.1`。** 完整适配 `0.4.0-alpha.2` 与 `0.4.0-rc.1` 的多主机文件访问与下载、跨端会话搜索、原生设置页跳转及手机输入区布局变化，同时保持 DSH `0.3.0` 正常使用。
- **滑动支持窗口与运行期配置。** 将 DSH 与 `dsh-better-sidebar` 支持基线收敛至根目录 `compat-window.json`（当前最低支持 `DSH >= 0.2.1-alpha.2`，计划在 `DSH 0.5.0-rc` 起滚动至 `DSH >= 0.3.0` 与 `dsh-better-sidebar >= 0.34.0`），支持通过 `ZR_COMPAT_*` 环境变量运行期调整，并清理低于 `0.2.1` 的历史兼容代码。
- **放宽 `dsh-better-sidebar` 兼容桥接。** 同小版本补丁差异及后端协议一致的跨版本（如 `0.34.x` 与 `0.35.x`）现可继续桥接并给出轻提示，协议变化的版本跳跃仍保持安全拦截。

#### 新增

- **统一前台版本兼容与升级提醒。** 桌面侧栏、远程会话横幅、手机/平板 PWA 首页与设置页诊断统一展示退场预警、版本过旧阻断与插件版本偏移提示。软提醒支持本次会话忽略或 7 天暂缓，版本或策略变化后自动重置；硬阻断常驻提示且不禁用输入框。
- **直连双向二进制帧传输。** 手机与设备间 WebRTC 直连支持按能力协商启用双向二进制帧封装以降低传输开销，对旧版本自动回退兼容。
- **手机更新横幅与远程操作反馈。** 手机 PWA 更新提示移至顶栏下方并新增「稍后」按钮；远程工作区操作新增内联错误提示，编辑远程路径时新增取消按钮。

#### 优化

- **降低直连与后台开销。** 优化直连编解码、WebSocket 帧处理与本地网关页面缓存；浏览器标签切到后台时自动暂停轮询并跳过无变化的界面重绘。
- **改善手机弹窗与无障碍体验。** 修复 iOS 表单自动放大问题，优化窄屏堆叠排版与返回手势衔接，完善远程目录浏览器的键盘导航与读屏支持。
- **优化自建网关批量查询。** 自建网关合并中继心跳与配额刷新查询，降低多节点在线时的数据库负载。

#### 修复

- 修复含 VPN、虚拟网卡与双栈 IPv6 环境下的直连候选筛选异常，并统一 ICE/STUN/TURN 地址解析。
- 修复未安装到主屏的 iOS 推送提示卡片关闭后未记住 7 天暂缓的问题。
- 修复自建网关控制台提示条被弹窗遮挡、弹窗表单校验与切换账号异常、窄屏验证码换行与登录工具栏重叠，以及浅色模式下隧道错误页配色异常的问题。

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
