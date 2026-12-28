# 版本管理与发版

## 版本单一事实源与兼容规则

- **双轨独立版本、禁源码硬编码**：主插件版本唯一在根 `package.json#version`，自建网关版本独立维护在 `gateway-server/package.json#version`。根 `package.json#gatewayVersion`（插件握手上报的推荐网关版本）**不手改**，由 `scripts/sync-doc-version.mjs` 在 `pnpm build` / `npm version` 时自动从 `gateway-server/package.json#version` 同步，并由 `pnpm test` 末尾的 `--check` 强校验（无 `gateway-server/` 的已发布包自动跳过）；网关侧推荐插件版本由运行时动态取 GitHub Releases 最新 `v*` 与在线节点最高 `pluginVersion` 的较大值。源码严禁写死期望网关版或插件版（仅保留历史初版兜底 `'0.1.0'`、旧版弹窗阈值 `< '0.2.0'` 与线协议兼容代次整数）。
- **何时升网关版本**：只改主插件、网关无实质改动时，**不动** `gateway-server/package.json#version`（避免插件发小补丁时误弹催更提示）；改了 `gateway-server/src` 需用户跟进升级时，**先升 `gateway-server/package.json#version`，再跑 `pnpm build` 将新 `gatewayVersion` 同步进根 `package.json`**（若 `gateway-v<ver>` tag 已存在且 `gateway-server/src` 有新提交，`scripts/sync-doc-version.mjs` 会打黄字告警防漏升）。
- **何时升热更新兼容纪元 / 线协议代次**：
  - 纯 TS / Web 控制台改动保持 `CURRENT_BASE_COMPAT_EPOCH` 不变，容器直接经 `/data/releases` 秒级热更新（`15s` 健康确认，超时自动回滚）；**只有改动原生依赖、`gateway-server/Dockerfile` 系统层、`gateway-server/src/bootstrap.ts` 守护契约或提高 Node 主版本下限时**，才递增 `gateway-server/src/update/update-manager.ts` 的 `CURRENT_BASE_COMPAT_EPOCH`（或调高 `gateway-server/scripts/pack-release.mjs` 的 `minNodeMajor`），让旧容器自动拒收热包并提示 `docker compose pull && docker compose up -d`。
  - **破坏性协议变更**：仅当握手或帧格式无法向后兼容时，才同步上调 `src/peer/version-sync.ts` 的 `PEER_WIRE_COMPAT_LEVEL` 与 `gateway-server/src/update/version.ts` 的 `GATEWAY_WIRE_COMPAT_LEVEL`（及允许区间），触发 `incompatible` 停连提示。

## DSH 与内置适配器滑动支持窗口

为防止历史版本分支无限堆积，DSH 宿主与内置适配器（`dsh-better-sidebar`）统一实行按官方 RC 轨道推进的滑动支持窗口，由根声明清单 `compat-window.json` 作为单一事实源（`scripts/sync-doc-version.mjs` 在 `pnpm build` / `npm version` 时自动同步至零 Node 依赖镜像 `src/compat-window-defaults.ts`，并由 `pnpm test` 末尾的 `--check` 与 `test/architecture-guardrails.test.cjs` 护栏 ㉒ 机器校验）：

- **单源与当前窗口**：`compat-window.json`（同步至 `DEFAULT_COMPAT_POLICY` / `DSH_COMPAT_POLICY`：当前 `minSupported: '0.2.1-alpha.2'`、`sunsetBefore: '0.3.0'`、`nextMinSupported: '0.3.0'`、`nextMinTrigger: '0.5.0-rc'`）与 `package.json` 的 `engines.dsh`、`peerDependencies` 保持锁步；`adapters` 字典（同步至 `DEFAULT_COMPAT_POLICY.adapters`，当前包含 `adapters['dsh-better-sidebar']`：`minSupported: '0.25.0'`、`sunsetBefore: '0.34.0'`、`nextMinSupported: '0.34.0'`、`nextMinTrigger: '0.5.0-rc'`）按插件名通用映射并与 DSH 窗口联动。处于 `[minSupported, sunsetBefore)` 区间的旧版本会在前台显示可按会话或 7 天静音的退场软预警。
- **运行期环境变量覆写**：无需改源码或重新发包，可通过宿主机环境变量现场覆写兼容窗口（非法值自动忽略并回退到 `compat-window.json` 默认值，并按 `minSupported <= sunsetBefore <= nextMinSupported` 单调归一以避免单字段覆写产生自相矛盾提示），经 `/admin/status`、`/client/status`、`/client/remote-status` 与 `/_dsh/mobile-nav/client-config` 实时下发至桌面、手机/平板与设置页诊断视图：`ZR_COMPAT_DSH_MIN`、`ZR_COMPAT_DSH_SUNSET`、`ZR_COMPAT_DSH_NEXT_MIN`、`ZR_COMPAT_NEXT_TRIGGER`（同时作用于 DSH 与全部适配器）、`ZR_COMPAT_DSH_NEXT_TRIGGER`（单独覆写 DSH），以及面向任意已配置适配器的规范化变量 `ZR_COMPAT_ADAPTER_<UPPER_SLUG>_{MIN,SUNSET,NEXT_MIN,NEXT_TRIGGER}`（例如 `ZR_COMPAT_ADAPTER_DSH_BETTER_SIDEBAR_*`；对 `dsh-` 前缀插件同时按通用剥离规则兼容既有短名回退变量 `ZR_COMPAT_<SHORT_SLUG>_*`，如 `ZR_COMPAT_BETTER_SIDEBAR_*`）。
- **预发布零保留**：已过期的 `-alpha`/`-rc` 中间态桥接在下一阶段版本就绪后不永久留存，随对应窗口一并收缩。
- **新增版本垫片规约**：优先用握手能力协商与运行时特性探测替代版本号分支；确需按版本分支的兼容垫片，必须同步登记到 `test/compat-sunset-registry.cjs`（写明 `removeAtDsh` 退役门槛与源码锚点），禁止静默叠加无期限垫片。
- **窗口滚动收缩流程（Contract）**：当官方发布 `nextMinTrigger`（例如 `0.5.0-rc`）后，按以下步骤一次性清理到期适配：
  1. 更新根 `compat-window.json` 的 `dsh` 与 `adapters['dsh-better-sidebar']` 窗口，同步抬升 `package.json` 的 `engines.dsh` 与 `peerDependencies` 下限，并运行 `pnpm build` 自动同步 `src/compat-window-defaults.ts`；
  2. 运行 `pnpm test`，护栏 ㉒ 会列出 `test/compat-sunset-registry.cjs` 中所有已到期的兼容垫片；
  3. 逐项删除到期垫片、对应旧测试和 `test/compat-sunset-registry.cjs` 过期条目，并同步收窄 `src/adapters/dsh-better-sidebar/index.ts` 的过期 `versions`/`surfaces` 清单；
  4. 跑完 `pnpm build && pnpm verify && pnpm test`，确认 `scripts/sync-doc-version.mjs` 已同步 `src/compat-window-defaults.ts` 与两份 README 顶部的 DSH 支持版本徽章。
- **适配器新版本维护**：`dsh-better-sidebar` 发新版时核验其 `engines.dsh`、`surfaceExtractor` 线面摘要与 `backendFiles`（`lib/index.js` 及可选 `lib/clues.js`）哈希；线面未变时跨补丁及后端字节一致版本自动经 `matchPluginIdentity`（详见 `docs/plugin-bridge.md`）放行，线面变化时再补录新代次并保持跨代硬阻断。

## 发版流程（双端同改时：先发网关、再发主包）

1. **网关子包发版（`gateway-v*`）**：升好 `gateway-server/package.json#version`、跑通网关三件套并提交推送后，打匹配 tag 推送：
   ```sh
   git tag gateway-v0.2.0 && git push origin gateway-v0.2.0
   ```
   `.github/workflows/gateway-docker.yml` 会校验 tag 与 `gateway-server/package.json#version` 一致，构建多架构镜像（`:<ver>`、`:<major.minor>`、`:latest`）推 Docker Hub（配 `DOCKERHUB_USERNAME`/`DOCKERHUB_TOKEN` secrets），随后调 `gateway-server/scripts/pack-release.mjs` 打包热更压缩包上传至同名 GitHub Release（由 GitHub 自动生成官方 `sha256` 摘要供容器热更新核验）。日常改动由 `.github/workflows/gateway-ci.yml` 独立守护；`package.json#files` 刻意排除 `gateway-server/` 且主仓 `pnpm build`/`pnpm verify` 不构建网关子包，但 `.github/workflows/gateway-ci.yml` 会先构建主仓 `lib/` 以供 `gateway-server/test/peer-client-e2e.test.mjs` 与 `gateway-server/test/peer-client-e2e-pwa.test.mjs` 导入 `../../lib/`，主仓 `test/peer-edge-relay.test.mjs` 也会读取网关源码做协议一致性校验。

2. **主插件发版（`v*`）**：全部由 tag 驱动，确认根 `package.json#gatewayVersion` 已随 `pnpm build` 同步入库后，先把 `CHANGELOG.md`「未发布」标题改成版本号 + 日期做成**独立的 `docs(changelog)` 提交**（`npm version` 要求完全干净树，「随 version commit 一起提交」的旧写法作废）：
   ```sh
   npm version patch      # 跑 scripts/sync-doc-version.mjs 同步 docs 依赖示例、两份 README 的 DSH 版本徽章与 gatewayVersion + 建 commit 和 v* tag
   git push --follow-tags # 推 tag 才是真正触发器
   ```

- CHANGELOG 只记用户可感知的变化，保持精简、去术语；自本版本起采用**中英文双语（英文在前、中文在后，同一 `## <ver>` 或 `## <ver>（YYYY-MM-DD）` 段内用 `### English` 与 `### 中文` 分隔）**，确保 `.github/workflows/publish.yml` 同一条 `awk` 自动把双语正文写入 GitHub Release。未发布段落攒待发内容；其下附与上一 tag 的 compare 链接（不用 `--generate-notes`：无法与 `--notes-file` 共存，正文来源要可预测）。
- `.github/workflows/publish.yml` 链：装依赖 → `pnpm build`（现编 `lib/`，`package.json#prepack` 与 `files` 确保随 npm 包发布）→ `pnpm verify` → `pnpm test` → tag 与版本一致性 → `gatewayVersion` tag 守卫（校验 `gateway-v<ver>` tag 已存在）→ `CHANGELOG` 版本段守卫（校验本次版本段非空）→ `pnpm publish`（Trusted Publishing，OIDC 无令牌）→ 建 GitHub Release（刻意排 npm 后：宣告的是「已发出去」；可重入；`fetch-depth: 0`）。
- 人工配置仅一处：npmjs 包设置登记可信发布者 `KyoMio/dsh-zen-remote` + workflow 文件名「publish.yml」（对应仓库内的 `.github/workflows/publish.yml`，在 npmjs 表单中仅填文件名本身、不带目录前缀）；Release 用自带 `GITHUB_TOKEN`，job `permissions` 的 `contents` 须 `write`。
- `scripts/sync-doc-version.mjs` 挂在 `build` 与 `version` 生命周期：改写根 `package.json#gatewayVersion`、从 `compat-window.json` 同步生成 `src/compat-window-defaults.ts`、`docs/remote-access*.md` 的依赖示例版本，以及两份 README 顶部的 DeepSeek Harness 支持版本徽章（按 `engines.dsh` 下限与 `peerDependencies["@deepseek-ai/dsh-session"]` 最高版本自动派生）；`pnpm test` 末尾的 `--check` 在漏同步时挂掉，`npm version` 期间网关 tag 缺失或 `gateway-server/src` 有新提交时打黄字告警；锚点变了改脚本（找不到标记直接非零退出，不默默通过）。
- **CI 矩阵**：`.github/workflows/ci.yml` 与 `.github/workflows/gateway-ci.yml` 均配置 `[main, dev]` 双分支推送触发、按路径过滤的 `pull_request` 触发与 `workflow_dispatch`，并在 `pull_request` 事件下启用按工作流 + ref 分组的并发取消策略（`cancel-in-progress`）。其中 `.github/workflows/ci.yml` 设 20 分钟任务超时，在 `ubuntu-latest`、`macos-latest`、`windows-latest` 三系统矩阵、Node 24 下先执行 `node scripts/sync-doc-version.mjs --check`（在构建改写文件前校验文档版本同步），再执行 `pnpm install --frozen-lockfile`、`pnpm build`、`pnpm run verify:guards`、`pnpm test`（含 `test/dsh-host-surface.test.mjs` 对所有 `@deepseek-ai/dsh-*` 开发依赖与 `test/fixtures/dsh-host-surface.json` 的 `dshVersion` 版本锁步一致性守卫）；`.github/workflows/gateway-ci.yml` 设 15 分钟任务超时，在 `ubuntu-latest` 下单独守护网关子包（含真实 PostgreSQL）。

## 发版踩坑（2026-09~11 三次事故复盘）

- `npm version` 要求完全干净树；未跟踪的本地草稿或临时目录挡道时写进 `.git/info/exclude`（本地忽略，不动仓库；`gateway-server/` 已纳入版本库，切勿整体忽略）。
- `lib/` 编译产物现已移出 Git（手写网关服务端已迁至根 `lan-gate-server.cjs`，`pnpm build` 启动前经 `scripts/clean-build.mjs` 清空旧产物，本地仍由 `scripts/check-orphan-lib.mjs` 拦截手工 `tsc` 残留）；`npm publish` 始终在 CI 全新 frozen install 下现编打包，消除历史 `.d.ts` 路径翻转与死产物冲突。
- 已推送未发布的 tag 可删远端重打（`git push origin :refs/tags/vX` 再在修复提交上重打重推；网关同理 `:refs/tags/gateway-vX`），流水线自动重跑；未曾发布的版本重指 tag 才干净。
- `pnpm publish` 成功后 registry CDN 有几分钟传播延迟：`npm view`/tarball 404 是负缓存假象，用 dist-tags 端点 + cache-bust GET 判真伪，别急着重发。
- 本地全绿 ≠ CI 绿（CI Node 24）：测试文件里 `await import()` ESM 时，所有 `require()` 放文件顶部且排在 import() 之前（Node 24 报 `ERR_REQUIRE_ESM_RACE_CONDITION`）；断言先 `waitFor` 再按 namespace/method 查。发版失败看 `gh run view --log-failed`。
