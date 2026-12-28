import type { ClientAdapterRule, RemoteFetchBlockRule } from './types.ts'

/**
 * URL prefixes for `dsh-better-sidebar`'s workspace-keyed clue surface.
 * Calls under these paths target local clue storage and are refused in remote
 * sessions, while local sessions on client/peer nodes annotate them with the
 * panel-session header so the backend deny hook sees the same-frame session
 * state.
 */
export const CLUE_API_PREFIX = '/sidebar/api/clues.'
export const CLUE_API_EXACT = '/sidebar/api/clues'
export const CLUE_SHARE_PREFIX = '/sidebar/clues/share/'
export const SIDEBAR_WS_PATH_PREFIX = '/sidebar/ws/'

/**
 * Whether a same-origin WebSocket pathname targets `dsh-better-sidebar`'s
 * background watch/sidechat upgrade routes (`/sidebar/ws/*`).
 */
export function isSidebarWsPath(pathname: string): boolean {
  return pathname.startsWith(SIDEBAR_WS_PATH_PREFIX)
}

/**
 * Whether one parsed pathname belongs to `dsh-better-sidebar`'s browser clue
 * surface (`/sidebar/api/clues.*`, `/sidebar/api/clues`, and
 * `/sidebar/clues/share/*`).
 * @param pathname - URL pathname resolved against the page origin.
 * @returns true when the pathname targets a workspace-keyed clue route.
 */
export function isCluePath(pathname: string): boolean {
  return (
    pathname.startsWith(CLUE_API_PREFIX)
    || pathname === CLUE_API_EXACT
    || pathname.startsWith(CLUE_SHARE_PREFIX)
  )
}

/**
 * Synthetic refusal envelope matching `dsh-better-sidebar`'s `readEnvelope`
 * error contract so a blocked remote clue call degrades through the panel's
 * standard error path.
 * @returns serialized JSON error payload.
 */
export function clueBlockedBody(): string {
  return JSON.stringify({
    ok: false,
    error: {
      code: 'remote-clues-unsupported',
      message: 'The clue library stays on this machine; it is not available in a remote session.',
    },
  })
}

/** Fetch block/annotation rule for `dsh-better-sidebar`'s clue routes. */
export const BETTER_SIDEBAR_CLUES_RULE: RemoteFetchBlockRule = {
  matchPath: isCluePath,
  refusalBody: clueBlockedBody,
  status: 503,
  annotateLocalHeader: true,
}

/**
 * Remote-session hiding stylesheet for `dsh-better-sidebar`:
 * - Unbridged file/editor/git/task surfaces stay hidden behind
 *   `:not([data-zr-bridge-dsh-better-sidebar="1"])` and render the localized
 *   unbridged note via `var(--zr-bridge-note)`.
 * - Workspace-keyed clue surfaces stay hidden whenever a remote session is
 *   active, regardless of bridge status.
 */
export const DSH_BETTER_SIDEBAR_REMOTE_SESSION_CSS = `/* ---------- remote session: hide dsh-better-sidebar's file surfaces while unbridged ---------- */
html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) [data-dsh-bottom-toggle] {
  display: none !important;
}
html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) [data-dsh-panel-host] {
  display: none !important;
}
html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) {
  --dsh-sidebar-height: 0px !important;
}
html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) [data-dsh-native-tab-host] > * {
  display: none !important;
}
html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) [data-dsh-native-tab-host]::before {
  content: var(--zr-bridge-note);
  display: block;
  margin: 16px 12px;
  padding: 14px 16px;
  border-radius: var(--dsw-radius-md, 12px);
  border: 1px solid var(--zr-n-neutral-border, var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25)));
  background: var(--zr-n-neutral-bg, var(--dsw-alias-bg-module-platform, var(--zr-surface-bg, #f5f6f8)));
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--zr-n-neutral-muted, var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664)));
  word-break: break-word;
}
html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) [data-dockkit-tab]:has([class$="_chipIcon"]) {
  display: none !important;
}
html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) [data-floating-window]:has([data-window-body]) {
  display: none !important;
}
html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) [data-sidebar-right-guide-entry="git"],
html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) [data-sidebar-right-guide-entry="subagent"] {
  display: none !important;
}
html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) [data-sidebar-right-guide-entry="files"]:not([aria-keyshortcuts]) {
  display: none !important;
}
html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) [data-dsh-dock-fallback] {
  display: none !important;
}
html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) [data-dsh-guide-grid="true"] [class$="_moreSlot"]:has([data-guide-more="true"]),
html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) [data-dsh-guide-grid="true"] [data-guide-more="true"] {
  display: none !important;
}

/* ---------- remote session: workspace-keyed clue surface stays hidden regardless of bridge status ---------- */
html[data-zr-remote-session="1"] [data-clue-tab] {
  display: none !important;
}
html[data-zr-remote-session="1"] [data-dockkit-tab]:has([class$="_clues"]) {
  display: none !important;
}
html[data-zr-remote-session="1"] [data-sidebar-right-guide-entry="clues"] {
  display: none !important;
}
html[data-zr-remote-session="1"] [data-floating-window]:has([data-clue-share-window]),
html[data-zr-remote-session="1"] [data-floating-window]:has([data-clue-scope-window]),
html[data-zr-remote-session="1"] [data-floating-window]:has([data-clue-pack-window]),
html[data-zr-remote-session="1"] [data-floating-window]:has([data-clue-detail-view]),
html[data-zr-remote-session="1"] [data-floating-window]:has([data-clue-detail-toolbar]),
html[data-zr-remote-session="1"] [data-clue-share-window],
html[data-zr-remote-session="1"] [data-clue-scope-window],
html[data-zr-remote-session="1"] [data-clue-pack-window],
html[data-zr-remote-session="1"] [data-clue-detail-view],
html[data-zr-remote-session="1"] [data-clue-detail-toolbar] {
  display: none !important;
}
html[data-zr-remote-session="1"] [data-dsh-better-sidebar-clue-notice] {
  display: none !important;
}
`

/** Complete client adapter rule entry for `dsh-better-sidebar`. */
export const DSH_BETTER_SIDEBAR_RULE: ClientAdapterRule = {
  plugin: 'dsh-better-sidebar',
  fetchBlockRules: [BETTER_SIDEBAR_CLUES_RULE],
  wsMatchPath: isSidebarWsPath,
  remoteSessionCss: DSH_BETTER_SIDEBAR_REMOTE_SESSION_CSS,
  unbridgedNote: {
    cssVar: '--zr-bridge-note',
    zh: 'better-sidebar 未在远程会话桥接（服务端未安装、版本不匹配或未允许整机数据），请在主服务端核对插件版本与桥接开关；文件与改动请以会话内消息为准',
    en: 'better-sidebar is not bridged for this remote session (missing on server, version mismatch, or consent off) — check plugin version and bridge consent on the host; treat files and changes as session messages only',
  },
}
