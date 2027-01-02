# 插件桥（给插件作者）

你的插件只要**登记一份桥接声明**，它的面板数据就能在远程会话里照常显示：子客户端把「该插件的某次 GET 请求」改道到主服务端，主服务端用本机回环 HTTP 请求你插件的接口，把响应原样交回浏览器。你不需要依赖 zen-remote 的任何运行时——没装 zen-remote 时，`inject` 永远不触发，你的插件行为与从前完全一致。

什么时候用：你的插件在**会话页**里渲染自己的面板，面板数据来自插件自己注册在 DSH webServer 上的 GET 接口，且数据按会话区分（或明确属于整机数据）。装了 zen-remote 的两台 DSH 之间，远程会话里的面板将取**服务端**的数据，而不是子客户端本机的空数据。

## 接入

在插件的 `apply` 里向 zen-remote 登记一份声明，dispose 挂进 `effect`（行卸载时撤下）：

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { BridgeDeclaration, ZenRemoteService } from 'dsh-zen-remote'

export function apply(ctx: Context) {
  ctx.inject(['zenRemote'], (c) => {
    const bridge: ZenRemoteService = c.zenRemote
    const declaration: BridgeDeclaration = {
      plugin: '@scope/my-plugin',       // 必须与 package.json 的 name 一致
      version: '0.2.0',                 // 必须与运行版本一致
      routes: [
        { path: '/my-plugin/session-data', scope: 'session' },
        { path: '/my-plugin/all-tasks', scope: 'server' },
      ],
    }
    const dispose = bridge.bridge(declaration)
    ctx.effect(() => dispose, 'my-plugin: bridge declaration')
  })
}
```

- 类型从主包拿：`import type { BridgeDeclaration, ZenRemoteService } from 'dsh-zen-remote'`。
- 没装 zen-remote：`inject(['zenRemote'])` 不触发，以上代码零影响；装了旧版 zen-remote：同样不触发（服务是 2.1 起提供）。
- 两端都要登记：zen-remote 判定「已桥接」要求**两端插件名、确切版本、声明摘要**一致（声明摘要 = 对规范化声明做 sha256 取 16 位十六进制；路由顺序不影响摘要，任何字段值影响）。两端不一致时面板拿到 503（见下文），不会落到本机数据。

## 声明字段表

`BridgeDeclaration = { plugin, version, routes }`，校验失败登记时直接抛错：

| 字段 | 规则 |
| --- | --- |
| `plugin` | 非空字符串；npm 包名形状（允许 `@scope/name`，全小写）；长度 ≤ 214 |
| `version` | 非空字符串（原样比较，不做 semver 解析） |
| `routes` | 非空数组，最多 64 条 |

每条 `BridgeRoute`：

| 字段 | 规则 |
| --- | --- |
| `path` | 以 `/` 开头；不含 `?`、`#`、`..`、空白；**不得**以 `/_dsh/` 或 `/api` 开头（宿主与 zen-remote 自己的前缀不能被桥接）；同一声明内不得重复 |
| `scope` | 必填，只能是 `'session'`（数据属于单个会话）或 `'server'`（整机数据，需主服务端主人逐插件同意） |
| `sessionParam` | 可选，缺省 `'sessionId'`；须匹配 `/^[A-Za-z][A-Za-z0-9_]{0,63}$/`——你的接口用别的名字接会话 id 时在这里声明 |
| `stream` | 可选，缺省 `false`；标记该路由以流式响应回答 |
| `methods` | 可选，缺省 `['GET']`；大写 HTTP 方法数组，只接受 `GET`、`HEAD`、`POST`、`PUT`、`PATCH`、`DELETE`，去重并按字典序排序后进规范化与摘要（2.2 起，写请求） |
| `maxBody` | 可选，缺省 `1048576`（1 MiB）；请求体上限（字节），正整数，最高 500 MiB（与中继上传上限同源单一定义） |
| `upgrade` | 可选；置 `true` 标记该路由是 WebSocket 升级端点，远程会话里经字节隧道转发（2.2 起，见下文「WebSocket 路由」）。只能为 `true` 或省略；不能与 `stream` 同用；升级路由只有 GET——显式 `methods` 里出现其他方法登记即报错 |
| `locator` | 可选（2.4 起，3.1 扩展）；会话或目标主机在请求里的定位方式，替代 `sessionParam`（两者同写登记即报错）：`{ in: 'query', name }` 指定查询参数；`{ in: 'path-segment', index }` 数声明路径之后的第 index 段（0 起，须配 `prefix: true`）；`{ in: 'json-body', fields }` 取 JSON 体的顶层字段（可列多个，支持单字符串或字符串数组）；`{ in: 'server', from: 'query' \| 'header', name }`（仅限 `scope: 'server'` 路由，无会话按目标 `serverId` 寻址：`from: 'header'` 仅限非保留小写 `x-*` 且不能与 `upgrade: true` 同用；子客户端转发前剥离定位参数/头，服务端凭 `scope: 'server'` + 宿主显式同意放行，未知或离线目标严格 503 故障闭合绝不落回本机）。不写 `locator` 时 `sessionParam` 语义原样保留 |
| `prefix` | 可选（2.4 起）；置 `true` 时命中 `path` 本身或其任意子路径（`path/…`，按未解码的原始路径名判断，与适配器同一条规则）。不能与 `upgrade` 同用 |
| `deny` | 可选（2.4 起）；置 `true` 标记路由的数据只在本机有意义：远程会话里命中即拒——请求带虚拟会话 id、带远程目标主机，或浏览器当前打开的就是远程会话——统一 503 `route-denied`，字节隧道路由同样生效；本地会话完全不受影响 |
| `rewriteIds` | 可选（2.4 起，3.1 扩展数组遍历）；两种形态，都把远程转发回来的 JSON 响应缓冲（上限 8 MB，超限原样直通、非 JSON 不动）后再改写。`true`（回显型）：对解析后的响应做深扫，凡与「**请求自带的**真实会话 id ∪ 子客户端已知的会话清单」里任一真实 id 确切相等的字符串，换回虚拟形态交还浏览器（已知清单是本机合并流维护的会话集合——侧边栏当前以 `zr~` 形态持有的每个真实 id，清单由各合并流**替换式**上报后取并集，改道层只读消费）。`{ fields: ['value.childId', 'bots[].sessionId', …] }`（创建与列表型）：按位置声明响应中需要虚拟化的点路径，支持受控数组遍历段 `[]`（如 `bots[].sessionId`、`rooms[].members[].sessionId`、`sessionIds[]`、`[].sessionId`，最多 16 段），仍禁止纯数字数组下标与 `*` 通配键；改写时逐条路径递归遍历对象与数组，跳过已虚拟化值防二次套壳，新包壳的虚拟 id 经 `onMintedVirtualIds` 通知侧边栏摘要同步（HTTP 与 JSON 帧 WebSocket 均生效）。`true` 与 `{ fields }` 摘要不同且 `fields` 顺序进摘要；既有声明（含 `true` 与无 `[]` 路径）摘要逐位不变。不能与 `stream` 同用 |
| `headerTimeoutMs` | 可选（3.1 起）；客户端等待中继响应头的超时预算（毫秒，正整数 `1000`–`300000`）。属于客户端性能预算，**不进入声明摘要**，调大/调小超时不破坏双端桥接 |
| `responseHeaders` | 可选（3.1 起）；允许协作路由额外透传的受控安全响应头白名单（小写去重排序，最多 16 项，仅限 `content-security-policy`、`content-disposition`、`etag`、`last-modified`、`accept-ranges`、`content-range`、`x-content-type-options`、`referrer-policy`、`retry-after`、`vary`）。**仅在显式声明时进入摘要** |
| `requestHeaders` | 可选（3.1 起）；允许协作路由透传到主端回环的受控安全请求头白名单（小写去重排序，最多 16 项，仅限 `last-event-id`、`if-none-match`、`if-modified-since` 及非保留 `x-*` 自定义头；严禁 `authorization`、`cookie`、`host`、`origin`、`referer`、`forwarded`、`via` 及 `x-zen-remote-*`、`x-zr-*`、`x-forwarded-*`、`x-real-ip`、`x-envoy-*`、`x-cf-*`）。经中继线头 `x-zr-fwd-<name>` 隔离传递并在主端按声明二次校验，**仅在显式声明时进入摘要** |

声明里出现未知字段直接报错（防拼错）。`methods`、`maxBody`、`upgrade`、`locator`、`prefix`、`deny`、`rewriteIds`、`responseHeaders`、`requestHeaders` 只在**显式给出**时进摘要（`headerTimeoutMs` 不进摘要）——2.1 / 2.2 / 2.4 既有声明的摘要逐位不变，升级不破坏已桥接状态；握手 `capabilities` 同时广播 `'plugin-bridge/v3'`。2.1 只匹配 **exact 路径**；2.4 起声明 `prefix: true` 的路由额外命中其子路径（见上表）。

两个字段同写时 `deny` 优先：远程命中的请求先被 `route-denied` 拒下，`rewriteIds` 的改写不可达（本地请求两边都不触发，响应原样交回）。`upgrade` 路由上的 `rewriteIds`：query 定位的升级路由在隧道半边被忽略——隧道搬运的是不透明字节，无从改写（同一声明路由被当作普通 HTTP 请求命中时照常生效）；json-body 定位的升级路由则照常作用在**下行文本帧**上——帧先解 JSON、深扫或按位改写后重新封帧再给浏览器。

## 你的插件要守的约定

- **请求 query 带当前会话 id**：浏览器侧对 `scope:'session'` 路由的请求必须带 `sessionParam`（缺省 `sessionId`）参数；改道时 zen-remote 靠它找回真实会话 id。没有该参数的请求不算远程请求，会落到本机。
- **服务端按会话 id 解析上下文，不信客户端路径**：同一份面板代码在两台机器上各有一个实例，你的接口拿到的会话 id 永远是**服务端**的会话；不要假设「请求来自本机浏览器」。
- **响应不改写**：响应体原样交回浏览器。不要在响应里携带自己的本机地址或让浏览器再拿响应里的会话 id 去发第二个请求——第二个请求是否改道由它自己的参数决定，跨请求拼链路是远程面板最常见的坏法。
- **侧切换重开流**：`scope:'session'` 的流式响应绑定当前会话；用户把面板切到另一个会话时重新发起请求，不要复用旧流。

## 未桥接时浏览器看到什么

远程会话里、声明命中的路由上，任何导致「无法转发」的情形都回答**同一个 503 形状**，且**绝不落到本机插件**（本机数据不会混进远程会话）：

```
HTTP/1.1 503
x-zen-remote: unbridged
content-type: application/json; charset=utf-8

{"ok":false,"error":{"code":"zr-plugin-unbridged","reason":"<reason>","plugin":"<插件名>"}}
```

`reason` 的全部取值：

| reason | 含义 |
| --- | --- |
| `not-on-server` | 服务端没登记这个插件 |
| `version-mismatch` | 两端版本不同（升级某端后未重启行） |
| `declaration-mismatch` | 版本相同但声明摘要不同 |
| `consent-off` | 声明含 `scope:'server'` 路由，且主服务端主人未同意（设置页「插件桥」里逐插件打开） |
| `offline` | 中继离线（或传输失败） |
| `server-too-old` | 服务端 zen-remote 过旧，握手没有插件表 |
| `server-changed` | 会话 id 指向另一台服务端（切换服务端后页面未刷新） |
| `bad-query` | 会话参数重复，或虚拟会话 id 解析失败（浏览器侧缺失 / 为空的请求走本地放行，到不了 503） |
| `method-not-bridged` | 请求方法不在该路由声明的 `methods` 内（未声明即只转发 GET） |
| `route-denied` | 路由声明了 `deny: true`：远程会话（或浏览器当前打开的就是远程会话）命中即拒，本机数据不进远程面板；本地会话不受影响 |
| `not-shared` / `busy` / `plugin-unknown` / `plugin-mismatch` / `route-undeclared` / `loopback-auth` / `internal` | 服务端中继路由的对应拒绝原样透传（会话未共享 / 该设备并发超限 / 服务端无此登记 / 版本或摘要不符 / 路径未声明 / 服务端回环鉴权失败 / 服务端内部错误） |

## 限制

- 2.1 只转发 **GET**；2.2 起路由可声明 `methods` 开放写方法（POST 等），请求体经中继流式转发，受该路由 `maxBody` 约束（缺省 1 MiB）——超限在本地即回答 413，不落本机、不到服务端。
- 2.1 只匹配 **exact 路径**；2.4 起声明 `prefix: true` 的路由额外命中其子路径（见「声明字段表」）。

## WebSocket 路由（2.2 起）

路由声明 `upgrade: true` 后即成为 WebSocket 升级端点：远程会话里浏览器对该路径的 `new WebSocket(...)` 由子客户端本机接住，经中继的**字节隧道**接到服务端本机插件——升级请求头（`sec-websocket-key` / `sec-websocket-version`，及可选的 `sec-websocket-protocol` / `sec-websocket-extensions`）与双向字节各自**原样搬运，两端都不解析 WebSocket 帧**：101 响应、每个帧、关闭字节都是不透明字节，真正的握手由插件路由在服务端本机完成。例外：`locator: { in: 'json-body' }` 的升级路由（会话 id 在连接后的 JSON 文本帧里，握手本身是不带体的 GET）逐帧处理——客户端把每个文本帧的虚拟 id 还原成真实 id 再按序转发，服务端对每个文本帧按共享表核对后才交给插件，`rewriteIds` 声明（或适配器的响应钩子）也会作用在下行文本帧上；query 定位的升级路由保持不透明字节直通。三路由的协议形状见 `docs/remote-access.md` 的「插件桥」一节。

浏览器侧没有新接口：拿到的仍是原生 `WebSocket`，感知不到隧道。升级无法转发时（未桥接、会话不可达等原因）浏览器看到的就是一次握手失败——子客户端在 socket 上回答与 HTTP 改道相同的 503 `zr-plugin-unbridged` 形状（reason 取值见上表），表现为 `error` / `close` 事件。

限制：

- 声明侧：`upgrade` 只能为 `true` 或省略，不能与 `stream` 同用，升级路由只有 GET（见字段表）；
- 上行字节按最大 64 KiB 分块、严格按序转发（服务端按序号把关，乱序即断）；下行字节每行最多 48 KiB，走一条 NDJSON 流；
- 每设备并发隧道上限 8；
- 隧道随浏览器 socket 断开即关闭；服务端一侧的字节流断掉时浏览器 socket 直接切断——字节隧道不代拟关闭帧，插件自己发的关闭字节（若有）已作为数据先行到达。

相关阅读：主服务端一侧的路由协议见 `docs/remote-access.md` 的「插件桥」小节；设置页的同意开关与状态文案见 `docs/interface.md`。

## 控制面、运行期 SPI 与离线 CLI 工具链（3.1 起）

- **`ZenRemoteService` 控制面与虚拟 ID 工具**：除 `bridge(declaration)` 外，同服务提供 `apiVersion`（`3`）、`capabilities`、只读发现 `listPeers(plugin?)` / `getBridgeStatus(plugin, serverId?)` / `onPeersChange(listener)`，以及官方 `virtualId` 编解码工具（`isVirtual` / `toVirtual` / `fromVirtual`），免去第三方插件手写正则猜测虚拟 ID。
- **运行期可插拔适配器 SPI（`zenRemote.registerAdapter`）**：允许外部 Cordis 插件在不改动 `dsh-zen-remote` 源码的前提下动态注册第三方适配器，立即接入 `AdapterReconciler`、路由拦截、动态 `viaGatewayRefusals` 与 `refusalTelemetry`；重名抢占内置/已有适配器直接抛错，**严禁外部适配器声明 `defaultConsent: true`**（整机授权必须保持默认关），协作 `bridge()` 永远优先让位，`dispose()` 幂等回收。
- **可插拔服务端策略 SPI（`zenRemote.registerPolicy`）**：在主服务端鉴权链上按「全员允许（AND）+ 抛错即拒（fail-closed，返回 403）」执行自定义策略评估器；无策略时零阻断。
- **浏览器侧运行期规则 SPI（`zenRemoteClient.registerRule`）**：浏览器侧可选 Cordis 服务支持动态挂载/卸载 `ClientAdapterRule`（fetch 阻断、懒挂载 WebSocket 守卫、远程会话隐藏样式表与双语未桥接提示变量），与内置规则共享 `assertValidClientAdapterRules` 冲突校验，并在 `dispose()` 时彻底清理样式与属性。
- **离线脚手架与契约自检 CLI**：`dsh-zen-remote bridge init [dir]` 与 `dsh-zen-remote bridge check [pluginDir]` 无需启动 DSH 桌面端即可在本地 2 秒内生成声明模板并复用真实转发管道完成静态与回放校验。快速入门、反模式与排障见 [internal-plugin-bridge-guide.md](./internal-plugin-bridge-guide.md)。

## 适配器（zen-remote 内部）

协作声明是插件作者对自己的接口登记；**适配器**是 zen-remote 为**不配合的第三方插件**写的内部转发模块，按目标插件的**确切版本**编写，负责把该插件请求与响应里的会话 id 在两端改写。它不是对外接口：插件作者不需要、也无法登记适配器；适配器随 zen-remote 本体分发，整块可移除（`src/adapters/` 目录删掉后，其余功能一字不改照常工作）。

一个适配器可声明以下信息：

- **路由与定位**：每条路由给 `path`（exact 或前缀匹配）、可转发的方法与体上限，以及 `locator`——会话 id 在请求里的位置（query 参数 / 前缀后的路径段 / JSON 体顶层字段）。`local: true` 的前缀（如静态资源）永远留本机，不参与改道。可选字段 `requiresSurface`（16 位十六进制表面摘要，或非空且无重复的摘要数组）标记仅存在于特定插件代次的路由：规范化前先按当前已装构建的表面摘要过滤，不匹配的路由在生成路由表与摘要之前直接丢弃，且 `requiresSurface` 本身不入路由表摘要，保证旧代次摘要与新增路由前逐位一致。
- **远程判定**：定位到的会话 id 全是 `zr~` 虚拟 id → 远程转发；全不是（或一个都没定位到）→ 本地放行；**混合 → 503 `bad-query`**，绝不落本机。
- **两个钩子与 `deny`（可选）**：路由级 `deny` 在定位前按当前打开会话（与仅由明确 opt-in 的钩子消费、从请求头剥离并传入的请求级 `panelHint`）做拒绝判定（如在远程会话拒绝 `open.external` 或未定位到会话的线索调用）；子客户端侧 `client.request`（拒绝或改写 JSON 体/查询，或通过 `AdapterVerdict.headerTimeoutMs` 为单次转发覆写中继等待响应头超时——该超时不进路由表摘要，取消信号仍沿请求自身中止链路）与 `client.response`（把响应里的真实会话 id 换回虚拟 id，JSON 响应缓冲上限 8 MB，超限原样直通）；主服务端侧 `server.request`（回环前拒绝或剥字段，如剥掉 `cwd`、或无条件拒绝不可桥接的线索路径）。
- **通用线面抽取器 `surfaceExtractor`（可选）**：在 `BridgeAdapter`（`src/adapters/types.ts`）上声明 `{ entryFile, extract }`，由 `src/plugin-adapter-core.ts` 校验 `entryFile`（须为不含 `..` 或前导 `/` 的相对路径）与 `extract` 函数。宿主接线层（`src/index.ts` 的 `resolveAdapterSurfaceDigest`）按适配器声明的 `entryFile` 通用读取目标插件包目录下的入口文件源码，交给纯函数 `extract(source)` 计算 16 位十六进制线面摘要（返回 `{ ok: true, digest }` 或 `{ ok: false, reason }`）；适配器模块本身保持纯逻辑、不触碰文件系统。该字段不进入路由表线面摘要。
- **经网关访问拒止规则 `viaGatewayRefusals` 与拒绝遥测映射 `refusalTelemetry`（可选）**：
  - `viaGatewayRefusals`（`ViaGatewayRefusalRule[]`，含 `path` 及可选 `match` / `methods` / `status`）声明目标插件中严禁经远程网关（带 `x-zen-remote-via` 头）执行的宿主侧端点。由 `src/plugin-adapter-core.ts` 的 `collectViaGatewayRefusals` 在不依赖已装版本匹配与桥接登记的前提下静态聚合，并作为 `extraRefusals` 交给 `src/http.ts` 的 `createRemoteConnectionGuard` 统一拦截。
  - `refusalTelemetry`（`Record<string, TelemetryErrorCode>`）把适配器专属的桥接拒绝 reason 映射到闭集遥测错误码。由 `src/plugin-adapter-core.ts` 的 `collectRefusalTelemetry` 静态收集，并在 `src/telemetry/bridge-refusal.ts` 的 `mapBridgeRefusalToTelemetryCode` 中作为 `extraMappings` 合并消费（核心规则优先于适配器附加映射）。
  - 以上两项均为静态安全/观测声明，**均不进入路由表线面摘要**。

- **服务端加载期校验**：`src/adapters/index.ts` 是 `src/adapters/` 与插件其余部分的唯一单门入口，在模块加载时即对 `ADAPTERS` 调用 `assertValidAdapters`（定义于 `src/plugin-adapter-core.ts`），直接拒绝畸形条目（非对象或空/含首尾空白的 `plugin`）、重复 `plugin` 槽位、非法 `viaGatewayRefusals` 声明，以及多个适配器将同一 `refusalTelemetry` reason 映射到冲突遥测错误码的情况（空数组与相同 `reason -> code` 声明允许通过）。
- **客户端声明式适配器规则（与服务端对称）**：浏览器半边通过 `src/client/adapter-rules/index.ts`、`src/client/adapter-rules/types.ts` 与 `src/client/adapter-rules/dsh-better-sidebar.ts` 维护声明式适配器规则注册表 `CLIENT_ADAPTER_RULES`（覆盖 fetch 线索拦截、WebSocket 守卫、远程会话隐藏样式表与双语未桥接提示）。该目录遵循与服务端 `src/adapters/` 对称的单门装配约定——仅由 `src/client/index.tsx` 导入 `src/client/adapter-rules/index.ts`，核心客户端文件保持零硬编码插件字面量（由 `test/adapters-pluggable.test.cjs` 静态扫描守卫）。`src/client/adapter-rules/index.ts` 在模块加载时对 `CLIENT_ADAPTER_RULES` 执行 `assertValidClientAdapterRules`，校验非空 `plugin`、拒绝重复 `plugin` 槽位、`bridgeStampAttribute` 属性名冲突以及 `unbridgedNote.cssVar` CSS 变量冲突。

登记规则：适配器按宿主 `pluginPackages` 服务探测目标插件的**已装版本**，版本不在适配器声明的版本清单里就不登记——唯一例外：当已装版本未列入 `versions` 时，宿主接线层通过适配器声明的通用 `surfaceExtractor`（按其 `entryFile` 读取已装插件源码并调用纯函数 `extract`）将 wire 面还原成 16 位十六进制摘要，摘要命中适配器 `surfaces` 表里的某一代，就按已装版本登记（注册摘要仍是路由表哈希，含版本号）。若适配器任意路由声明了 `requiresSurface`，则**即使已装版本在 `versions` 清单内**也必须经 `surfaceExtractor` 提取并传入表面摘要：未声明抽取器、读取/抽取失败、返回非健康结果、或（当适配器声明了 `surfaces` 白名单时）摘要不在 `surfaces` 中均**失败关闭**（直接拒绝登记，避免只留半张路由表）。上游发了 wire 不变的补丁版时 zen-remote 不用发版即可桥接；抽取失败、表不命中都按未登记版本拒绝，只会更严不会更松。登记进与协作声明同一张注册表（版本 = 已装版本，摘要 = 适配器路由表的规范化哈希），握手同一个 `plugins` 字段，整机数据的同意开关逐插件生效（默认关；适配器可显式声明 `defaultConsent?: boolean`——当前仅内置 `dsh-better-sidebar` 适配器设为 `defaultConsent: true`，未显式配置时默认开启，仍可在设置页随时关闭；设置页条目标注「由 zen-remote 适配」）。若某插件既有适配器、自己又登记了协作声明，**以插件自己的声明为准**（适配器让位，记一条日志）。

**跨版本多摘要放宽匹配与方向诊断**：握手与转发校验通过单源 `matchPluginIdentity`（`src/plugin-bridge.ts`）同时携带并比对三组 16 位摘要——`routeTableDigest`（不含版本号的规范化路由表摘要）、`surfaceDigest`（目标插件构建线面摘要）与 `backendDigest`（适配器 `backendFiles` 所列已装后端文件内容哈希，如 `dsh-better-sidebar` 的 `lib/index.js` 与可选 `lib/clues.js`）：
- 协作声明保持严格同版本同声明摘要匹配；
- 适配器声明在两端 `version` 不同时，若 `routeTableDigest` 与 `backendDigest` 一致且（任一端携带 `surfaceDigest` 时）`surfaceDigest` 也一致，按 `'backend-identical'` 放行桥接；若 `routeTableDigest` 与 `surfaceDigest` 一致且属于同一 `major.minor` 轨道，按 `'patch-drift'` 放行桥接；其余版本或摘要差异仍按 `version-mismatch` / `declaration-mismatch` 阻断；
- 诊断视图同步返回 `compatibility`（`'patch-drift'` / `'backend-identical'`）、`olderSide`（`'local'` / `'server'` / `'unknown'`）与受管插件的支持评级（`localSupport` / `serverSupport`），用于在前台提示条与设置页诊断区给出指明升级方向的提示。

2.4 起协作声明与适配器同规则——exact 与 `prefix: true` 前缀都支持，query / 路径段 / JSON 体三种定位两半共用同一套定位规则；适配器侧另外提供 `local: true` 的纯本机路由、按请求判定的 `deny` 钩子、请求/响应重写钩子、多版本 `versions` 清单与 `surfaces`/`surfaceExtractor` 线面抽取机制，以及静态的 `viaGatewayRefusals`/`refusalTelemetry` 声明（协作声明一次只登记当前版本）。
