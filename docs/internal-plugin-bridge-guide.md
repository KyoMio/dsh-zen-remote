# 内部与第三方插件桥 15 分钟接入指南

本指南面向希望把自有 DSH 插件接入 `dsh-zen-remote` 远程会话与跨机管理的开发者。你不需要通读 `plugin-route-intercept` 底层源码，使用内置 CLI 即可在几分钟内生成合规声明并在本机完成离线契约自检。

完整字段规范与协议细节见 [plugin-bridge.md](./plugin-bridge.md)。

---

## 1. 15 分钟快速接入

### 第一步：生成桥接声明与接入模板（1 分钟）

在你的插件根目录运行（无需启动 DSH 桌面端）：

```sh
# 交互模式：自动读取 package.json 的 name 与 version
npx dsh-zen-remote bridge init

# 或非交互模式（CI / 脚本）
npx dsh-zen-remote bridge init --yes --prefix /my-plugin --scope session --locator query

# 整机发现类路由（无会话 ID，按目标 host 寻址）
npx dsh-zen-remote bridge init --yes --prefix /my-team --scope server --locator server
```

命令会在插件目录生成两份文件（若已存在会拒绝覆盖，需显式传 `--force`）：

- `zen-remote.bridge.json`：纯声明式桥接清单（单一事实源，既供运行期加载，也供 `bridge check` 离线校验）。
- `zen-remote-bridge.ts`（有 `tsconfig.json` 时）或 `zen-remote-bridge.mjs`：Cordis 接入模板。

### 第二步：在插件入口注册声明（5 分钟）

在插件的 `apply(ctx)` 里调用模板导出的注册函数，或直接按如下安全模式接入：

```ts
import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { BridgeDeclaration, ZenRemoteService } from 'dsh-zen-remote'

const declaration = JSON.parse(
  readFileSync(new URL('./zen-remote.bridge.json', import.meta.url), 'utf8'),
) as BridgeDeclaration

export function apply(ctx: Context) {
  ctx.inject(['zenRemote'], (sub) => {
    const zenRemote = (sub as unknown as { zenRemote?: ZenRemoteService }).zenRemote
    if (typeof zenRemote?.bridge !== 'function') return
    // 注意：必须在 effect 回调内部调用 bridge() 并把返回的 dispose 交还给 Cordis
    sub.effect(() => {
      const dispose = zenRemote.bridge(declaration)
      return typeof dispose === 'function' ? dispose : undefined
    }, 'my-plugin: zen-remote bridge')
  })
}
```

未安装 `dsh-zen-remote` 时，`ctx.inject(['zenRemote'], ...)` 永远不会触发，插件零运行时依赖、本地行为完全不变。

### 第三步：本地离线契约自检（2 分钟）

不需要拉起 DSH，不需要配对两台机器，直接跑离线自检：

```sh
# 自动发现 zen-remote.bridge.json 或 package.json#zenRemoteBridge
npx dsh-zen-remote bridge check .

# 输出机器可读 JSON（适合放进 CI）
npx dsh-zen-remote bridge check . --json

# 模拟主端策略拦截（allow-all / read-only / deny-all）
npx dsh-zen-remote bridge check . --policy read-only

# 校验内置适配器或指定外部清单文件
npx dsh-zen-remote bridge check --manifest ./custom.bridge.json
npx dsh-zen-remote bridge check --adapter <plugin-name>
```

`bridge check` 在 2 秒内完成两阶段验证：
1. **静态契约与元数据校验**：检查字段拼写、禁用前缀（`/_dsh/` 与 `/api`）、路由重复、定位器合法性、头白名单、以及 `package.json` 中的 `name` / `version` 一致性，计算并输出 16 位规范摘要。
2. **内存模拟流量回放**：复用真实路由拦截与中继校验管道，依次验证虚拟 `zr~` 剥壳转发、本地请求直通隔离、未桥接 503 熔断、`deny` 规则、`rewriteIds` 响应虚拟化、未声明方法拒绝与策略门控。

---

## 2. 选对路由模式与可定制能力

| 场景 | 推荐声明配置 | 说明 |
| --- | --- | --- |
| 按当前会话读取/操作（query 带 `sessionId`） | `scope: 'session'`，省略 `locator`（或 `{ in: 'query', name: 'sid' }`） | 最简洁，兼容 2.1+ 全部版本 |
| REST 风格路径段带会话 ID | `prefix: true`, `locator: { in: 'path-segment', index: 0 }` | `index` 从声明路径之后的第 0 段起算 |
| JSON POST 请求体带会话 ID | `methods: ['POST']`, `locator: { in: 'json-body', fields: ['sessionId'] }` | 支持字段为单个字符串或字符串数组 |
| 未打开会话时的整机列表/发现 | `scope: 'server'`, `locator: { in: 'server', from: 'query' \| 'header', name }` | 转发前剥离定位参数/头；主端仅凭 `scope: 'server'` + 宿主显式同意放行 |
| 响应里包含新创建或列表中的会话 ID | `rewriteIds: { fields: ['bots[].sessionId', 'rooms[].sessionId'] }` | `[]` 遍历数组元素并触发侧边栏摘要同步，跳过已虚拟化值防二次套壳 |
| 耗时长的远端操作（模型/Git/构建） | `headerTimeoutMs: 60000` | 客户端响应头超时预算（1s–300s），**不进入摘要**，调整无需两端同时升级 |
| SSE 断线续传 / 条件缓存 / 自定义请求头 | `requestHeaders: ['last-event-id', 'if-none-match', 'x-my-trace']` | 仅限安全白名单与非保留 `x-*`；**显式声明才进摘要** |
| 下载文件名 / ETag / 限流重试响应头 | `responseHeaders: ['content-disposition', 'etag', 'retry-after']` | 仅限受控安全响应头白名单；**显式声明才进摘要** |
| 仅本机有意义的动作（打开本机应用等） | `deny: true` | 远程会话命中直接 503 `route-denied`，本地会话不受影响 |

---

## 3. 控制面发现、虚拟 ID 工具与运行期扩展 SPI

`dsh-zen-remote` 提供的 `ZenRemoteService`（`apiVersion: 3`）除 `bridge()` 外，还开放只读控制面与运行期可插拔扩展点：

- **远端发现与桥接状态**：
  - `zenRemote.listPeers(plugin?)`：列出当前已配对远端及其在线状态、握手 `capabilities` 和指定插件的桥接判定。
  - `zenRemote.getBridgeStatus(plugin, serverId?)`：查询本插件在各远端（或指定远端）的桥接结果与不兼容原因。
  - `zenRemote.onPeersChange(listener)`：订阅远端上下线、握手更新或本地注册表变化。
- **官方虚拟 ID 工具**：使用 `zenRemote.virtualId.isVirtual / toVirtual / fromVirtual`，不要在业务代码里手写 `zr~` 正则。
- **运行期第三方适配器 SPI**：独立适配包可通过 `zenRemote.registerAdapter(adapter)` 在运行期动态注册非协作第三方插件适配器，无需修改 `dsh-zen-remote` 源码。安全约束：
  - 不能抢占内置或已注册的插件槽位；
  - 严禁声明 `defaultConsent: true`（整机数据必须由宿主用户在设置页手动开启）；
  - 目标插件自身调用 `zenRemote.bridge()` 时永远优先让位。
- **可插拔服务端策略 SPI**：通过 `zenRemote.registerPolicy(evaluator)` 挂载自定义鉴权策略；多策略按全员通过（AND）执行，任意策略拒绝或抛错均故障闭合返回 403。
- **浏览器侧规则 SPI**：前端插件可通过可选 Cordis 服务 `ctx.inject(['zenRemoteClient'], ...)` 调用 `registerRule(rule)` 动态注册远程会话 fetch 阻断、WebSocket 守卫、隐藏样式与双语未桥接提示，与内置规则共享冲突校验并在 `dispose()` 时彻底清理。

---

## 4. 典型反模式与安全红线

1. **把插件接口挂在 `/api/*` 或 `/_dsh/*` 下**
   - 后果：`normalizeDeclaration` 与 `bridge check` 会直接拒绝。
   - 改法：使用插件专属前缀（例如 `/my-plugin/*`），绝不与宿主共享通道混用。
2. **Cordis `effect` 写反导致刚注册就被撤销**
   - 反例：`const dispose = bridge.bridge(decl); sub.effect(() => dispose)` 在某些清理顺序下容易混淆，更糟的是写成 `sub.effect(dispose)` 会当场撤销声明。
   - 正解：始终把 `bridge(decl)` 放进 `sub.effect(() => { const dispose = bridge.bridge(decl); return dispose })` 内部执行并返回 `dispose`。
3. **试图透传 `Authorization` 或 `Cookie` 请求头**
   - 后果：`requestHeaders` 明确禁止 `authorization`、`cookie`、`host`、`origin` 及 `x-forwarded-*` / `x-zen-remote-*` / `x-zr-*`；过桥回环本身已经由中继设备认证 + 宿主签名 Cookie + 整机同意开关保护。
   - 改法：插件路由依赖宿主回环鉴权与 `scope: 'server'` 授权，只透传业务元数据头（如 `last-event-id`、`x-my-client-rev`）。
4. **用 `rewriteIds: true` 指望改写响应里新冒出来的列表会话 ID**
   - 后果：`rewriteIds: true` 只按值改写「请求自带 + 本机已知列表」里的 ID；整机花名册或创建类接口返回的新 ID 会原样到达浏览器并被判为本地会话。
   - 改法：改用 `rewriteIds: { fields: ['bots[].sessionId'] }` 按位改写。
5. **在 `scope: 'session'` 路由上配置 `locator: { in: 'server', ... }`**
   - 后果：登记期直接抛错。无会话整机寻址仅用于 `scope: 'server'`，因为服务端需要用整机同意开关替代会话共享检查。
6. **只改代码版本号、忘了同步 `zen-remote.bridge.json`**
   - 后果：两端版本不一致触发 `version-mismatch`；CI 里跑 `npx dsh-zen-remote bridge check .` 会自动比对 `package.json` 提前拦下。

---

## 5. 排障清单

| 现象 / 503 `reason` | 常见原因 | 排查与修法 |
| --- | --- | --- |
| `not-on-server` | 远端未安装本插件、或未触发 `bridge()` | 确认远端已安装并启用插件，且版本在支持范围内 |
| `version-mismatch` | 两端插件版本不同 | 将两端升级到同一版本并重启对应插件行 |
| `declaration-mismatch` | 版本相同但声明摘要不同 | 核对两端 `zen-remote.bridge.json`（含 `methods`、`locator`、`rewriteIds.fields` 顺序、`requestHeaders`、`responseHeaders`）是否一致；跑 `bridge check --json` 比对 `digest` |
| `consent-off` | 声明含 `scope: 'server'` 路由且主端未同意 | 到主端 DSH 设置页 → `zen-remote` →「插件桥」开启该插件的整机数据转发开关 |
| `server-changed` | 目标 `serverId` 未配对或已更换 | 刷新页面或重新从 `zenRemote.listPeers()` 获取当前在线 `serverId` |
| `bad-query` | 定位参数重复、虚拟 ID 损坏、混合本地与远端 ID，或非法目标 ID | 确保单次请求只指向同一台远端、且不要把本地 ID 和虚拟 ID 混在同一请求里 |
| `method-not-bridged` | 发了未在 `methods` 中声明的 HTTP 方法 | 在路由里显式补上 `methods: ['GET', 'POST']` 等 |
| `route-denied` | 命中了 `deny: true` 路由 | 预期行为：该功能仅限本地会话 |
| `policy-denied` / `policy-error` | 被主端注册的 `registerPolicy` 策略拒绝或策略抛出异常 | 检查主端挂载的策略规则与日志 |
| 请求落回了本机而不是远端 | 请求未带 `zr~` 虚拟 ID，或 `locator.in === 'server'` 路由未带目标参数/头 | 核对前端请求携带的定位参数/头名称是否与声明一致，跑 `bridge check` 验证回放 |
