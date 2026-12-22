# Official DSH API Coverage, Sidebar Compatibility & Plugin Bridge

> [README](../README.md) · [CLI & Manual Setup](cli-and-setup.en.md) · [Configuration Reference](configuration.en.md) · [Visual Walkthrough](visual-walkthrough.en.md) · [中文版](api-and-compatibility.md)

## Supported Official DSH Interfaces

Every remote RPC, stream, and HTTP route is guarded by a strict **per-method allowlist** (`src/relay-access.ts` + `src/fetch-route-intercept.ts`) rather than generic parameter scanning:

| Surface | Supported Official DSH Interfaces | Isolation & Notes |
| --- | --- | --- |
| **Sessions, Queue & Subagents** | `session/follow`, `page`, `projections`, `list`, `control`, `search`, `create`, `fork`, `rename`, `selectModel`, `modelCatalog`, `prompt`, `cancel`, `updateQueue`, `attachment`, `sessionFeedback/record`, remote read/unread sync; `/side` sidechat & `sidechat/fork\|archiveUnused`; `subagents/prompt`, `selectModelByUser`, image upload, `interruptByUser` / `interruptByParent`; `$zr/events` (approval & question forwarding); `workspace/follow`, `pinSession`, `unpinSession`, `archiveSession`, `unarchiveSession`, `insertSessionBefore` | Global streams/lists (`list`, `search`, `follow`, `control`, `@` candidates) are row-filtered by the share table; `dsh-session:` references in prompts, queue edits, and slash commands are validated server-side; `modelCatalog` isolates per-server groups and clears host `failures`; in-memory warm cache and negotiated gzip accelerate session reopening |
| **Workspace Files, Diffs & Previews** | `workspaceFiles/list`, `changes`, `read`, `readBytes`, `stat`, `search`; `officeKit/render` & `officeToPdf/render` (server-side LibreOffice PDF preview); HTTP `/api/changes.summary`, `/api/changes.diff`, `/api/session/uploadFileBinary`, `/api/file` (inline Markdown images/media) | Host-local OS actions (`/api/session.export`, `/api/changes.open`, `/api/present.open`, `/api/present.host`) are intentionally disabled/hidden in remote sessions |
| **Server Terminal** | `terminal/attach` (0.2.2+ full-duplex PTY), `watch`, `environment`, `shells`, `create`, `write`, `resize`, `rename`, `close`, `follow`, `list`, `retain`, `handBack` | Runs on the serving machine as its OS user; closing remote access on a session terminates its remote terminal streams immediately |
| **Forge Panel (Git / PR / Worktree)** *(DSH 0.2.2+)* | All 31+ session-scoped `forgePanel/*` endpoints (`follow`, `branches`, `diffBases`, `localCommits`, `localDiff`, `localText`, `localWrite`, `setAutoMerge`, `changeRequest*`, `*Worktree`, `review*`, `merge`, …) + global `forgePanel/changeRequestStates` stream | PR badge stream is filtered per workspace/session; older DSH hosts degrade gracefully without breaking core chat |
| **Goals, Commands, Presets & Interactive Tools** | `goals/get\|create\|edit\|complete\|pause\|resume\|clear`; `commands/list\|execute`; `agentPresets/list\|read\|select\|composed`; `sessionReferenceResolver/candidates`; `userQuestions/answer\|attachWait`; `actionCards/act`; `toolResults/watch`; `agentTeams/setEnabled`; `pluginRecommendations/describe`; `job/list\|follow\|kill`; `skills/list`; `messageFeedback/*`; `schedule/list`; `execHostOption/*` (formerly `environmentOption/*`) *(remote execution environments, DSH `0.2.3-alpha.4+`, gated by `allowRemoteEnvironments`)* | When at least one session is shared, `agentPresets` exposes the serving machine's preset roster/YAML; when zero sessions are shared, `agentPresets/list` returns empty and `read` refuses. `allowRemoteEnvironments` defaults to OFF and is toggled in **Advanced Options** so paired desktops can view/switch the host's configured SSH/remote execution environments |

DSH `0.3.0-rc.1` removed experimental message rewind. Only older hosts with the `rewind` service can perform a rewind. Existing rewound sessions remain accessible.

## `dsh-better-sidebar` Compatibility

`dsh-zen-remote` ships a dedicated built-in adapter (`src/adapters/dsh-better-sidebar/`) for **`dsh-better-sidebar`** (including `0.33.x`, `0.34.x`, and `0.35.x` builds — `0.35.0` and `0.35.1`) with wire-surface digest matching, so compatible releases bridge automatically without requiring `dsh-zen-remote` updates on every minor patch:

- **Bridged surfaces**: `/sidebar/api/*` (file browser, editor, Git graph/history, tasks, sidechat), `selection.translate`, `/sidebar/file`, `/sidebar/sidechat-image`, `/sidebar/archive`, `/sidebar/upload`, `/sidebar/write`, `/sidebar/html` preview, plus version-specific WebSocket feeds (`/sidebar/ws/agent-opens`, `/sidebar/ws/fs-watch`, and frame-rewritten `/sidebar/ws/sidechat`). Starting with `0.34.0-alpha.4`, side chats use DSH directly and the plugin's own side-chat routes are no longer forwarded.
- **Safety boundaries**: classified as whole-machine data (this adapter defaults to **ON**, including file writes and Git operations; share only with trusted devices; explicit choices in **Advanced Options → Plugin Bridge** take precedence); strips client-supplied `cwd` server-side so paths always resolve from the verified session; blocks `open.external` and workspace-scoped `clues.*` routes in remote sessions; keeps `/sidebar/bundle` local.
- **Unbridged fallback**: if `dsh-better-sidebar` is on an unsupported version or consent is disabled, its host-file panels return fail-closed `503` rather than silently reading your local machine's disk.

## Plugin Bridge Protocol

Third-party DSH plugins whose session panels query their own backend routes on DSH's `webServer` can work seamlessly across remote sessions via the **Plugin Bridge Protocol** — **without taking any runtime dependency on `dsh-zen-remote`**.

1. **Two Integration Paths**:
   - **Cooperative Declaration (Recommended for plugin authors)**: inject the optional `zenRemote` service (`ctx.inject(['zenRemote'], ...)`) and call `bridge.bridge({ plugin, version, routes })` with types imported from `dsh-zen-remote`. Supports `GET`/`HEAD`/`POST`/`PUT`/`PATCH`/`DELETE`, `stream`, `upgrade: true` (WebSocket byte or JSON-frame tunneling), `prefix: true`, `locator` (`query` / `path-segment` / `json-body`), `deny: true` (block local-only routes remotely), and `rewriteIds` (`true` or `{ fields }`). When `dsh-zen-remote` is not installed, `inject` simply never fires.
   - **Built-in Pluggable Adapters (`src/adapters/`)**: maintained inside `dsh-zen-remote` for existing uncooperative plugins (such as `dsh-better-sidebar`); cooperative declarations always take precedence over adapters.
2. **Handshake Digest Verification**: at connect time, both machines exchange `{ plugin, version, digest16 }` (a 16-hex SHA-256 of the normalized declaration). Both ends must match on plugin name, exact version, and declaration digest.
3. **Session vs. Whole-Machine Scope**:
   - `scope: 'session'` — authorized automatically per request against the share table.
   - `scope: 'server'` — the host owner manages machine-wide access per plugin in **Settings → Plugin Bridge**. Only `dsh-better-sidebar` defaults to **ON**. All others default to **OFF**.
4. **Fail-Closed Guarantee**: any failure (`not-on-server`, `version-mismatch`, `declaration-mismatch`, `consent-off`, `route-denied`, `bad-query`, `offline`, etc.) returns a uniform `503` (`x-zen-remote: unbridged`) — remote panels **never** fall back to local machine data.

See the full protocol specification in [Plugin Bridge Guide](plugin-bridge.md) (Chinese).
