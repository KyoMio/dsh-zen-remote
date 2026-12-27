# AGENTS.md — dsh-zen-remote

单一 npm 包 `dsh-zen-remote`，DSH（DeepSeek Harness）的 bundle 插件：host 半边与 client 半边同包分发。对外统一按单一插件叙述（不提废弃旧包名），不提及非公开部署或内部站点。

## 命令

```sh
pnpm build     # 清理并编译 lib/（产物不入 Git，仅随 npm 发包构建）
pnpm verify    # 双 tsconfig --noEmit + 死产物门禁 + 注释与脱敏门禁 + 未引用导出/孤儿文件门禁
pnpm test      # 全量 test/*.test.{cjs,mjs} + 文档版本同步校验（单跑：node --test test/<file>）
pnpm --dir gateway-server verify && pnpm --dir gateway-server build && pnpm --dir gateway-server test
```

新增未引用导出/孤儿源文件由 `pnpm verify` 的 `scripts/check-dead-code.mjs` 拦截，历史基线在 `scripts/dead-code-gate.config.json`；除草只处理基线旧账，不再靠人工发现新增（已知限制：namespace import 与 export * 整模块视为已用，基线只增不减）。

完成判据：改动 `src/` 后跑完 `pnpm build && pnpm verify && pnpm test` 全绿；改动 `gateway-server/` 则同步跑完其三件套。

## 按任务找入口

| 做什么 | 先读 |
| --- | --- |
| 改通道半边（反代 / 配对 / 中继 / 推送 / 安全边界） | `docs/remote-access.md` |
| 改界面半边（断点 / 远程部件 / 安全区 / 兼容插件） | `docs/interface.md` |
| 查源码职责与模块地图 | `docs/codebase-map.md` |
| 改插件桥或第三方插件适配器 | `docs/plugin-bridge.md` |
| 查机器门禁全表或 PWA 冷启动验收流程 | `docs/guardrails.md` |
| 写测试或改测试夹具 | `docs/testing.md` |
| 改版本号、支持窗口滚动、兼容垫片退役、热更新纪元或发版 | `docs/release.md` |
| 部署开源网关子包 / 开源贡献规范 | `gateway-server/README.md`、`CONTRIBUTING.md` |

## 不可机检硬约束

机器门禁均挂入 `pnpm verify` / `pnpm test` 且报错自带修复指引（明细见 `docs/guardrails.md`，新增门禁勿回写本文件）。以下只留静态检查覆盖不到的边界与事故教训：

- **产物与发布隔离**：`lib/` 不入 Git、不手改，手写网关服务端在根目录 `lan-gate-server.cjs`；`gateway-server/` 刻意不进 npm 包，严禁 `git add -f` 被 `.gitignore` 忽略的设计/过程文档。
- **进程与安全边界**：网关保持子进程边界；`LAN_GATE_RELAY_SECRET` 每次 apply 现生成并仅经环境变量传给子进程，不落盘、不外部指定；新增远程方法同步登记 `src/relay-access.ts` 与 `src/intercept.ts`，禁止通用扫描参数里的会话 id（全局读靠输出过滤）；`src/adapters/` 与 `src/client/adapter-rules/` 的适配器实现均须可插拔（保留静态注册表入口，移除具体实现及对应导入、清空注册数组后仍可编译运行），且插件桥注册时协作声明永远优先。
- **桌面端与宿主形状**：DSH 桌面端主进程会删掉 `Origin`/`Sec-Fetch-Site`，`src/http.ts` 的 `sameOriginPost` 对双缺必须放行（只拒跨站）；≥1024px 桌面必须逐像素 no-op；`Config` 每字段都是 volatile，须经 `unwrapVolatile`/`resolveConfig` 现场读取；禁止用 `:has()` 猜宿主 DOM 层数，结构判断用 JS 沿父节点上溯。
- **界面时序与缓存**：隐藏宿主刚渲染元素优先用 CSS（`src/client/styles/turn-fold.css.ts` 的 `BORN_FOLDED`），否则在 MutationObserver 同步微任务执行，勿用 `requestAnimationFrame`（晚一帧必闪）；首帧壳只能由 `injectBootShell` 内联注入 `#dsh-zen-boot`，手机首页在真实列表或确认空态就绪后同步接管，12 秒进入慢加载重试态（无 30 秒盲淡出）；`immutable` 长缓存仅给哈希形状 `/assets/` 与 `?rev=<hex>` 且非 HTML；排版归 `src/client/styles/`，壳级规则归 `pwa/app.css`。
- **版本窗口与兼容治理**：DSH 与内置适配器支持窗口单源声明在 `compat-window.json`（自动同步 `src/compat-window-defaults.ts`，支持 `ZR_COMPAT_*` 运行期覆写），随官方 RC 轨道滚动且对过期 `-alpha`/`-rc` 预发布零保留；新增版本限定垫片须同步登记 `test/compat-sunset-registry.cjs` 退役门槛，不得静默叠加无期限分支；`via-gateway` 有意放行 `/api/pluginManager/*`（允许直连手机 PWA 管理宿主插件）；前台兼容预警统一复用 `DesktopOnboardingPill` 视觉体系，硬阻断常驻不可静音且绝不禁用输入框。
- **联调与实测纪律**：同机联调客户端须填局域网 IP 连网关（回环无转发头会跳过设备令牌）；改界面在 `127.0.0.1:3080` 现有会话用 `getComputedStyle` 实测，**禁止为验证新建会话或发消息**（耗真实 token），后台标签 rAF 不触发属观测假象。
