# 已接入官方接口、侧边栏插件兼容与插件桥协议

> [中文首页](../README.zh-CN.md) · [CLI 与手动安装](cli-and-setup.md) · [配置字段参考](configuration.md) · [界面图文演示](visual-walkthrough.md) · [English](api-and-compatibility.en.md)

## 已接入的 DSH 官方接口一览

所有跨端 RPC / 流 / HTTP 路由均受逐方法白名单严格把关（`src/relay-access.ts` + `src/fetch-route-intercept.ts`），不依赖通用参数扫描：

| 功能面 | 已接入的 DSH 官方接口 | 隔离与边界说明 |
| --- | --- | --- |
| **会话、队列与子智能体** | `session/follow`, `page`, `projections`, `list`, `control`, `search`, `create`, `fork`, `rename`, `selectModel`, `modelCatalog`, `prompt`, `cancel`, `updateQueue`, `attachment`, `sessionFeedback/record`, 远程已读/未读状态同步；`/side` 官方旁聊与 `sidechat/fork\|archiveUnused`；`subagents/prompt`, `selectModelByUser`, 子智能体传图, `interruptByUser` / `interruptByParent`；`$zr/events`（审批与提问转发）；`workspace/follow`, `pinSession`, `unpinSession`, `archiveSession`, `unarchiveSession`, `insertSessionBefore` | 全局流/列表（`list`、`search`、`follow`、`control`、`@` 引用候选）按共享表逐行过滤；`dsh-session:` 正文/排队/斜杠命令引用在服务端逐一校验；`modelCatalog` 按 `serverId` 隔离且清空服务端 `failures`；内存预热缓存与协商式 gzip 加速远端会话重开 |
| **工作区文件、Diff 与预览** | `workspaceFiles/list`, `changes`, `read`, `readBytes`, `stat`, `search`；`officeKit/render` 与 `officeToPdf/render`（服务端 LibreOffice PDF 预览）；HTTP `/api/changes.summary`、`/api/changes.diff`、`/api/session/uploadFileBinary`、`/api/file`（正文内联图片与媒体） | 涉及服务端本机弹窗或导出日志的路由（`/api/session.export`、`/api/changes.open`、`/api/present.open`、`/api/present.host`）在远程会话中刻意禁用/隐藏 |
| **服务端远程终端** | `terminal/attach`（0.2.2+ 全双工 PTY 流）、`watch`、`environment`、`shells`、`create`、`write`、`resize`、`rename`、`close`、`follow`、`list`、`retain`、`handBack` | 在服务方机器以宿主系统用户运行；关闭会话远程访问时立即终止其远程终端流 |
| **Forge 面板（Git / PR / Worktree）** *(DSH 0.2.2+)* | 全部 31+ 个会话级 `forgePanel/*` 接口（`follow`, `branches`, `diffBases`, `localCommits`, `localDiff`, `localText`, `localWrite`, `setAutoMerge`, `changeRequest*`, `*Worktree`, `review*`, `merge` 等）+ 全局 PR 状态流 `forgePanel/changeRequestStates` | 全局 PR 状态流按工作区/会话过滤；较旧版本 DSH 自动降级而不影响核心对话 |
| **目标、命令、预设与交互工具** | `goals/get\|create\|edit\|complete\|pause\|resume\|clear`；`commands/list\|execute`；`agentPresets/list\|read\|select\|composed`；`sessionReferenceResolver/candidates`；`userQuestions/answer\|attachWait`；`actionCards/act`；`toolResults/watch`；`agentTeams/setEnabled`；`pluginRecommendations/describe`；`job/list\|follow\|kill`；`skills/list`；`messageFeedback/*`；`schedule/list`；`execHostOption/*`（旧版为 `environmentOption/*`） *（远程执行环境，DSH `0.2.3-alpha.4+`，受 `allowRemoteEnvironments` 控制）* | 服务端没有任何共享会话时，`agentPresets/list` 返回空、`read` 拒绝；共享任意会话后可读取全机预设名册与 YAML（不含按会话的细分过滤）。`allowRemoteEnvironments` 默认关闭并在「高级选项」中按需开启，开启后已配对桌面端可查看并切换主机的 SSH 等远程执行环境 |

DSH `0.3.0-rc.1` 移除了实验性消息回溯。只有仍提供 `rewind` 服务的旧宿主才能执行回溯，已有的回溯会话仍可打开。

## `dsh-better-sidebar` 兼容说明

`dsh-zen-remote` 内置针对 **`dsh-better-sidebar`** 的专用适配器（`src/adapters/dsh-better-sidebar/`，兼容 `0.33.x`、`0.34.x` 与 `0.35.x` 版本，含 `0.35.0` 和 `0.35.1`），并通过接口表面摘要（wire-surface SHA-256）自动匹配，接口不变的补丁更新无需等待 `zen-remote` 发版即可直接适配：

- **远程可用能力**：`/sidebar/api/*`（文件树、编辑器、Git 提交图与历史、任务面板、旁聊）、`selection.translate` 选区翻译、`/sidebar/file`、`/sidebar/sidechat-image`、`/sidebar/archive`、`/sidebar/upload`、`/sidebar/write`、`/sidebar/html` 预览，以及相应版本提供的 WebSocket 流（`/sidebar/ws/agent-opens`、`/sidebar/ws/fs-watch` 和按帧改写会话 ID 的 `/sidebar/ws/sidechat`）。从 `0.34.0-alpha.4` 起，旁聊改用 DSH 自带接口，无需转发插件的旁聊路由。
- **安全边界**：归类为整机数据（该适配器默认**开启**，包括文件读写和 Git 操作；仅向可信设备共享，可在「高级选项 → 插件桥」关闭，显式设置优先）；服务端钩子自动剥离客户端传入的 `cwd`，强制按已校验的会话 ID 解析目录；远程会话中禁止 `open.external` 与按工作区寻址的 `clues.*` 线索库路由；静态资源 `/sidebar/bundle` 留在本机加载。
- **未桥接保护**：若 `dsh-better-sidebar` 版本不在适配范围内或已关闭转发，远程面板请求会统一返回 `503`，不会误读你本地电脑的文件。

## 插件桥协议（Plugin Bridge）

第三方 DSH 插件若在会话页内渲染自定义面板并请求自己在 DSH `webServer` 上注册的路由，可通过**插件桥协议**在远程会话中透明读取**服务方机器**的数据——且**完全无需把 `dsh-zen-remote` 列为运行时依赖**。

1. **两条接入路径**：
   - **协作声明（推荐插件作者使用）**：在插件里可选注入服务 `ctx.inject(['zenRemote'], ...)`，调用 `bridge.bridge({ plugin, version, routes })`（类型从 `dsh-zen-remote` 引入）。支持 `GET`/`HEAD`/`POST`/`PUT`/`PATCH`/`DELETE`、`stream` 流式响应、`upgrade: true`（WebSocket 字节/JSON 帧隧道）、`prefix: true` 前缀匹配、`locator`（`query` / `path-segment` / `json-body`）、`deny: true`（远程禁用本地专属接口）与 `rewriteIds`（`true` 或 `{ fields }`）。未安装 `dsh-zen-remote` 时 `inject` 不触发，零侵入。
   - **内置可插拔适配器（`src/adapters/`）**：针对尚未接入声明的第三方插件（如 `dsh-better-sidebar`）提供内置适配器，整体可插拔；若插件自己登记了协作声明，协作声明永远优先让位。
2. **握手摘要一致性校验**：建立连接时两端交换 `{ plugin, version, digest16 }`（规范化声明的 16 位 SHA-256 摘要），必须插件名、精确版本号、声明摘要三者完全一致才放行。
3. **会话级 vs 整机级授权**：
   - `scope: 'session'`：按每条请求的会话 ID 核验共享表自动放行。
   - `scope: 'server'`：服务方可在「插件桥」中逐插件设置整机数据权限。仅 `dsh-better-sidebar` 默认开启，其余插件默认关闭。
4. **Fail-Closed 隔离**：任何校验不通过（`not-on-server`、`version-mismatch`、`declaration-mismatch`、`consent-off`、`route-denied`、`bad-query`、`offline` 等）一律返回统一的 `503`（`x-zen-remote: unbridged`），绝不静默落回本机数据。

完整接入与字段规范见 [插件桥开发文档](plugin-bridge.md)。
