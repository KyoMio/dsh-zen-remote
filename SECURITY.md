# Security Policy

## Supported versions

Only the latest major release on npm receives security fixes.

| Version | Supported |
| ------- | --------- |
| 3.x (latest) | ✅ |
| < 3.0   | ❌ |

## Reporting a vulnerability

Please **do not** open a public issue, discussion or pull request for a
suspected vulnerability.

Report it privately through GitHub's private vulnerability reporting:
**Security → Advisories → Report a vulnerability** on
<https://github.com/KyoMio/dsh-zen-remote/security/advisories/new>.

If that form is unavailable, open a minimal issue that only asks for a private
contact channel — no details, no proof of concept — and we will reach out.

Helpful to include: affected version, role (host / client / peer), the
component (e.g. `lan-gate-server.cjs`, relay, plugin bridge, `gateway-server/`),
reproduction steps and impact.

We aim to acknowledge reports within 7 days and to ship a fix or mitigation
for confirmed issues in the next patch release, crediting the reporter unless
you ask otherwise.

## Scope notes

- The pairing-code gateway, device tokens, relay shared secret, plugin
  bridge's share checks, peer end-to-end encryption & local TOFU identity
  pinning, and the self-hosted `gateway-server/` are in scope.
- Remote filesystem browsing & workspace management security boundaries are
  also in scope: `allowRemoteWorkspaceManage` (default `true`),
  `remoteWorkspaceRoots` / `LAN_GATE_REMOTE_WORKSPACE_ROOTS` `realpath`
  root-boundary checks (blocking out-of-root paths and symlink escapes for
  browsing, `mkdir`, workspace creation, and newly added edit directories,
  while exempting already-stored workspace directories so existing
  out-of-allowlist directories remain readable/retainable during
  `check-resources` and `edit`), the authenticated `x-zen-remote-via` guard
  in `src/http.ts`, and the relay workspace routes
  (`/_dsh/zen-remote/relay/v1/{fs,workspaces}/*`).
- Literal "secrets" under `test/` (e.g. `'a1b2c3d4'.repeat(8)`, `tok-gateway`)
  are synthetic fixtures for the test suite, not real credentials.

---

## 安全策略（中文）

- 仅 npm 上的最新大版本（当前 3.x）接收安全修复。
- 请勿公开提 issue / PR；请走 GitHub 私密漏洞报告：仓库 Security → Advisories →
  Report a vulnerability。表单不可用时，开一个只请求私下联系方式的 issue（不写细节）。
- 范围说明：配对码网关、设备令牌、中继共享密钥、插件桥共享校验、对等端端到端加密与本地 TOFU 身份锚定，以及自建 `gateway-server/` 均在安全报告范围内。
- 远程文件系统与工作区管理安全边界同样在范围内：包括 `allowRemoteWorkspaceManage`（默认开启）、`remoteWorkspaceRoots` / `LAN_GATE_REMOTE_WORKSPACE_ROOTS` 基于 `realpath` 的根目录与符号链接逃逸限制（覆盖目录浏览、新建目录、新建工作区及编辑时新增目录，工作区既有的已存目录在 `check-resources` 与 `edit` 中享有白名单豁免以保持可读与可保留）、`src/http.ts` 的已鉴权 `x-zen-remote-via` 守卫，以及中继工作区路由（`/_dsh/zen-remote/relay/v1/{fs,workspaces}/*`）。
- `test/` 里的字面量“密钥”都是测试夹具，不是真实凭据。
