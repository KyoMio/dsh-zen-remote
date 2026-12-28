# Contributing to `dsh-zen-remote`

[English](#contributing-to-dsh-zen-remote) · [中文](#中文贡献指南)

Thanks for your interest in contributing to `dsh-zen-remote`! This repository is currently maintained by a single maintainer, so we keep the process lightweight and direct.

## Before You Start

- **Small fixes** (typos, documentation updates, clear bug fixes): feel free to open a PR directly.
- **New features, protocol changes, or large refactors**: please open an issue first to align on scope and design before spending significant time coding.
- **Security vulnerabilities**: **do not** open a public issue or PR. Report them privately following [`SECURITY.md`](SECURITY.md).

## Branch & PR Rules

- **Default PR target branch**: open all pull requests against **`main`**.
- **Keep PRs focused**: one bug fix or one self-contained feature per PR makes review fast.
- **Commit messages**: prefer concise Conventional Commits (`fix:`, `feat:`, `docs:`, `chore:`).
- **AI-assisted contributions**: welcome, as long as you have reviewed the full diff yourself, verified the change locally, and can explain what it does. Unverified drive-by PRs may be closed.

## Local Development Setup

### Prerequisites

- **Node.js ≥ 24** for running the full test suite (package runtime targets Node ≥ 18, while `*.test.mjs` uses native TypeScript stripping).
- **pnpm** (version declared in `package.json` via `packageManager`; enable with `corepack enable`).

### Commands

```sh
pnpm install      # install workspace dependencies
pnpm build        # clean and build lib/ (gitignored; generated on prepack for npm)
pnpm verify       # typecheck (host + client) + orphan-lib check + comment governance + dead-code check
pnpm test         # full test suite + doc-version check (set ZR_TEST_CONCURRENCY=2 if needed)
pnpm test:pwa-ui  # Playwright PWA/mobile/desktop UI contract check (scripts/verify-pwa-ui.mjs)
```

If your change touches `gateway-server/`, also run its own suite:

```sh
pnpm --dir gateway-server install
pnpm --dir gateway-server verify
pnpm --dir gateway-server build
pnpm --dir gateway-server test
```

> **Note on `lib/`**: compiled plugin outputs under `lib/` are not tracked in Git. Always run `pnpm build` after changing `src/` before running `pnpm test` or testing via a local `link:` DSH profile. The hand-maintained gateway child process script lives at `lan-gate-server.cjs` in the repository root.

### Testing Locally Inside DSH

Point your DSH profile's `package.json` to your local checkout (`"dsh-zen-remote": "link:/path/to/dsh-zen-remote"`), run `pnpm install && pnpm build` inside this repository, then run `pnpm install` in your DSH profile directory. See [`docs/remote-access.en.md`](docs/remote-access.en.md#manual-profile-edit--local-development-link) for profile paths.

## Project Architecture & Conventions

Before editing core subsystems, check these references:

- [`AGENTS.md`](AGENTS.md) — engineering invariants, architecture guardrails, and module boundaries
- [`docs/codebase-map.md`](docs/codebase-map.md) — file-by-file module map and non-obvious notes
- [`docs/testing.md`](docs/testing.md) — test layering, timing rules, and CI cross-platform constraints
- [`gateway-server/README.md`](gateway-server/README.md) — self-hosted relay gateway architecture and deployment

## License

By contributing to this repository, you agree that your contributions will be licensed under the [MIT License](LICENSE).

---

## 中文贡献指南

感谢你关注并愿意参与 `dsh-zen-remote` 的开发与改进！本项目目前由单人维护，贡献流程力求简单直接、减少形式负担。

### 动手之前

- **小改动**（错别字、文档补充、明确可复现的 Bug 修复）：欢迎直接提 PR。
- **新功能、协议改动或较大重构**：建议先开 Issue 确认方向与边界，再投入编码。
- **安全漏洞**：**请勿**提交公开 Issue 或 PR，请按 [`SECURITY.md`](SECURITY.md) 通过 GitHub 私密漏洞通道上报。

### 分支与 PR 约定

- **默认目标分支**：所有 PR 请默认提交到 **`main`** 分支。
- **保持变更聚焦**：每个 PR 尽量只解决一个明确的问题或功能，便于快速评审与合入。
- **提交信息**：推荐简洁的 Conventional Commits 风格（如 `fix:`、`feat:`、`docs:`、`chore:`）。
- **AI 辅助贡献**：欢迎使用 AI 工具辅助开发，但前提是你已亲自通读全部 diff、在本地跑过验证并理解改动逻辑；未经验证的批量生成 PR 可能会被直接关闭。

### 本地开发环境

#### 前置要求

- **Node.js ≥ 24**（运行完整测试集需要原生 TypeScript 类型剥离；插件运行时兼容 Node ≥ 18）。
- **pnpm**（具体版本见 `package.json` 的 `packageManager` 字段，可通过 `corepack enable` 启用）。

#### 常用命令

```sh
pnpm install      # 安装依赖
pnpm build        # 清理并编译 lib/（不入 Git，npm 发包时由 prepack 自动构建）
pnpm verify       # 前后端类型检查 + 残留产物门禁 + 注释治理门禁 + 未引用导出/孤儿文件门禁
pnpm test         # 全量测试 + 文档版本一致性检查（低配环境可加 ZR_TEST_CONCURRENCY=2）
pnpm test:pwa-ui  # Playwright 移动端/PWA/桌面 UI 契约校验（scripts/verify-pwa-ui.mjs）
```

如果改动涉及 `gateway-server/`，请同时跑通网关子包校验：

```sh
pnpm --dir gateway-server install
pnpm --dir gateway-server verify
pnpm --dir gateway-server build
pnpm --dir gateway-server test
```

> **关于 `lib/` 目录**：`lib/` 下的编译产物已移出 Git 跟踪。修改 `src/` 后请先运行 `pnpm build`，再执行 `pnpm test` 或本地 `link:` 联调。手写维护的网关子进程脚本位于仓库根目录的 `lan-gate-server.cjs`。

#### 在本地 DSH 中联调

在 DSH 对应 profile 的 `package.json` 中写入 `"dsh-zen-remote": "link:/path/to/dsh-zen-remote"`，在本仓库执行 `pnpm install && pnpm build` 后，再去 profile 目录执行 `pnpm install`。具体路径见 [`docs/remote-access.md`](docs/remote-access.md#手动编辑-profile--本地开发link-安装)。

### 架构与工程约定

修改核心模块前，建议先阅读：

- [`AGENTS.md`](AGENTS.md) — 工程硬约束、机器门禁与模块边界
- [`docs/codebase-map.md`](docs/codebase-map.md) — 逐文件模块地图与关键注记
- [`docs/testing.md`](docs/testing.md) — 测试分层、时钟规范与跨平台 CI 约束
- [`gateway-server/README.zh-CN.md`](gateway-server/README.zh-CN.md) — 自建中继网关架构与部署说明

### 开源协议

向本仓库提交贡献即表示你同意所提交代码遵循本项目的 [MIT License](LICENSE)。
