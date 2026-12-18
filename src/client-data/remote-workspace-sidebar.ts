import { fromVirtual } from '../virtual-id.ts'
import type { RemoteServerStatusView, RemoteStatusView } from './remote-status.ts'

export type SidebarLang = 'zh' | 'en'

export type RemoteWorkspaceAnnotation = 'none' | 'offline' | 'revoked' | 'unpaired' | 'mismatch'

export type RemoteWorkspaceState = 'online' | 'offline' | 'revoked' | 'unpaired' | 'mismatch' | 'unknown'

export interface ParsedRemoteWorkspaceTitle {
  readonly hostName: string
  readonly workspaceName: string
  readonly annotation: RemoteWorkspaceAnnotation
}

export interface RemoteWorkspaceStateDescription {
  readonly state: RemoteWorkspaceState
  readonly label: string
  readonly tooltip: string
  readonly showLabel: boolean
}

export interface RemoteWorkspaceHeaderSummary {
  readonly online: number
  readonly total: number
}

export interface RemoteWorkspaceHeaderCopy {
  readonly title: string
  readonly count: string
}

export interface LocalWorkspaceHeaderCopy {
  readonly title: string
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

export const REMOTE_WS_SECTION_COLLAPSED_KEY = 'zr.remoteWorkspaceSectionCollapsed.v1'

export interface RemoteWorkspaceDisplay {
  readonly serverId: string | undefined
  readonly hostName: string
  readonly workspaceName: string
  readonly annotation: RemoteWorkspaceAnnotation
  readonly state: RemoteWorkspaceState
  readonly statusLabel: string
  readonly statusTooltip: string
  readonly showStatusLabel: boolean
}

export interface RemoteServerStatusLookup {
  readonly status: RemoteServerStatusView | undefined
  readonly strictMissing: boolean
}

const ANNOTATION_SUFFIXES: readonly {
  readonly suffix: string
  readonly annotation: Exclude<RemoteWorkspaceAnnotation, 'none'>
}[] = [
  { suffix: '（令牌已吊销）', annotation: 'revoked' },
  { suffix: '（版本有差异）', annotation: 'mismatch' },
  { suffix: '（已解除配对）', annotation: 'unpaired' },
  { suffix: '（离线）', annotation: 'offline' },
  { suffix: '（已撤销）', annotation: 'revoked' },
  { suffix: ' (version mismatch)', annotation: 'mismatch' },
  { suffix: ' (token revoked)', annotation: 'revoked' },
  { suffix: ' (unpaired)', annotation: 'unpaired' },
  { suffix: ' (offline)', annotation: 'offline' },
  { suffix: ' (revoked)', annotation: 'revoked' },
  { suffix: '(version mismatch)', annotation: 'mismatch' },
  { suffix: '(token revoked)', annotation: 'revoked' },
  { suffix: '(unpaired)', annotation: 'unpaired' },
  { suffix: '(offline)', annotation: 'offline' },
  { suffix: '(revoked)', annotation: 'revoked' },
]

function stripAnnotationSuffix(raw: string): { text: string; annotation: RemoteWorkspaceAnnotation } {
  const lower = raw.toLowerCase()
  for (const entry of ANNOTATION_SUFFIXES) {
    if (lower.endsWith(entry.suffix.toLowerCase())) {
      return {
        text: raw.slice(0, raw.length - entry.suffix.length).trimEnd(),
        annotation: entry.annotation,
      }
    }
  }
  return { text: raw, annotation: 'none' }
}

/**
 * Split the virtual workspace title produced by `merge-streams.ts`
 * (`"${serverName} · ${workspaceName}${annotationSuffix}"`) into its host
 * name, clean workspace name and merge annotation.
 */
export function parseRemoteWorkspaceTitle(rawTitle: string, knownServerName?: string): ParsedRemoteWorkspaceTitle {
  const trimmed = rawTitle.trim()
  const { text, annotation } = stripAnnotationSuffix(trimmed)
  const known = knownServerName?.trim() ?? ''
  if (known !== '' && text.startsWith(`${known} · `)) {
    return {
      hostName: known,
      workspaceName: text.slice(known.length + 3).trim(),
      annotation,
    }
  }
  const separator = text.indexOf(' · ')
  if (separator > 0) {
    return {
      hostName: text.slice(0, separator).trim(),
      workspaceName: text.slice(separator + 3).trim(),
      annotation,
    }
  }
  return { hostName: known, workspaceName: text, annotation }
}

export function resolveRemoteWorkspaceState(
  annotation: RemoteWorkspaceAnnotation,
  serverStatus: { readonly state: 'online' | 'offline' | 'revoked' | 'unpaired'; readonly versionMismatch?: boolean } | undefined,
  strictMissing = false,
): RemoteWorkspaceState {
  if (serverStatus !== undefined) {
    if (serverStatus.state === 'revoked') return 'revoked'
    if (serverStatus.state === 'unpaired') return 'unpaired'
    if (serverStatus.state === 'online') return serverStatus.versionMismatch === true ? 'mismatch' : 'online'
    return 'offline'
  }
  if (annotation !== 'none') return annotation
  return strictMissing ? 'unknown' : 'online'
}

/**
 * Resolve ONE virtual workspace's server status without letting a multi-server
 * payload fall back to the global mirror (which describes the first pool
 * entry). A parsed payload whose body carried a plain `servers` object
 * (`hasServersMap: true`, even an explicit `{}`) is strict: a missing
 * serverId falls back to the row's own title annotation or `unknown`. Only a
 * legacy payload without a `servers` object may use the top-level view.
 */
export function resolveWorkspaceServerStatus(
  view: RemoteStatusView | undefined,
  workspaceId: string,
): RemoteServerStatusLookup {
  if (view === undefined) return { status: undefined, strictMissing: false }
  const servers = view.servers ?? {}
  // Hand-rolled views (tests, older fixtures) may omit the parse flag; infer
  // strictness from a populated dict for them while parsed empty `{}` with
  // `hasServersMap: true` stays strict.
  const hasServersMap = view.hasServersMap === true ||
    (view.hasServersMap === undefined && Object.keys(servers).length > 0)
  if (hasServersMap) {
    const parts = fromVirtual(workspaceId)
    if (parts === undefined) return { status: undefined, strictMissing: true }
    const entry = servers[parts.serverId]
    if (entry !== undefined) return { status: entry, strictMissing: false }
    return { status: undefined, strictMissing: true }
  }
  return { status: view, strictMissing: false }
}

export function isRemoteWorkspaceOnline(state: RemoteWorkspaceState): boolean {
  return state === 'online' || state === 'mismatch'
}

export function summarizeRemoteWorkspaceStates(states: readonly RemoteWorkspaceState[]): RemoteWorkspaceHeaderSummary {
  let online = 0
  for (const state of states) {
    if (isRemoteWorkspaceOnline(state)) online += 1
  }
  return { online, total: states.length }
}

export function formatRemoteWorkspaceHeader(summary: RemoteWorkspaceHeaderSummary, lang: SidebarLang): RemoteWorkspaceHeaderCopy {
  if (lang === 'en') {
    return {
      title: 'Remote workspaces',
      count: `${summary.online} / ${summary.total} online`,
    }
  }
  return {
    title: '远程工作区',
    count: `${summary.online} / ${summary.total} 在线`,
  }
}

export function formatLocalWorkspaceHeader(lang: SidebarLang): LocalWorkspaceHeaderCopy {
  return {
    title: lang === 'en' ? 'Local workspaces' : '本地工作区',
  }
}

export function readRemoteSectionCollapsed(storage: StorageLike | undefined): boolean {
  if (storage === undefined) return false
  try {
    return storage.getItem(REMOTE_WS_SECTION_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

export function writeRemoteSectionCollapsed(storage: StorageLike | undefined, collapsed: boolean): void {
  if (storage === undefined) return
  try {
    if (collapsed) {
      storage.setItem(REMOTE_WS_SECTION_COLLAPSED_KEY, '1')
    } else if (typeof storage.removeItem === 'function') {
      storage.removeItem(REMOTE_WS_SECTION_COLLAPSED_KEY)
    } else {
      storage.setItem(REMOTE_WS_SECTION_COLLAPSED_KEY, '0')
    }
  } catch {
    // Ignore storage quota or access errors.
  }
}

export function describeRemoteWorkspaceState(state: RemoteWorkspaceState, lang: SidebarLang): RemoteWorkspaceStateDescription {
  const labels: Record<RemoteWorkspaceState, { zh: string; en: string }> = {
    online: { zh: '在线', en: 'Online' },
    offline: { zh: '离线', en: 'Offline' },
    revoked: { zh: '令牌已吊销', en: 'Token revoked' },
    unpaired: { zh: '已解除配对', en: 'Unpaired' },
    mismatch: { zh: '版本有差异', en: 'Version mismatch' },
    unknown: { zh: '未知', en: 'Unknown' },
  }
  const text = labels[state][lang]
  return {
    state,
    label: text,
    tooltip: text,
    showLabel: false,
  }
}

export function resolveRemoteWorkspaceDisplay(params: {
  readonly workspaceId: string
  readonly rawTitle: string
  readonly statusView: RemoteStatusView | undefined
  readonly lang: SidebarLang
}): RemoteWorkspaceDisplay {
  const parts = fromVirtual(params.workspaceId)
  const lookup = resolveWorkspaceServerStatus(params.statusView, params.workspaceId)
  const serverStatus = lookup.status
  const parsed = parseRemoteWorkspaceTitle(params.rawTitle, serverStatus?.serverName)
  const hostName = parsed.hostName !== ''
    ? parsed.hostName
    : (serverStatus?.serverName?.trim() || parts?.serverId || '')
  const state = resolveRemoteWorkspaceState(parsed.annotation, serverStatus, lookup.strictMissing)
  const description = describeRemoteWorkspaceState(state, params.lang)
  return {
    serverId: parts?.serverId,
    hostName,
    workspaceName: parsed.workspaceName,
    annotation: parsed.annotation,
    state,
    statusLabel: description.label,
    statusTooltip: description.tooltip,
    showStatusLabel: description.showLabel,
  }
}

export function formatRelativeTime(
  updatedAt: number | undefined,
  now: number,
  lang: SidebarLang,
): string | undefined {
  if (
    typeof updatedAt !== 'number' ||
    !Number.isFinite(updatedAt) ||
    updatedAt <= 0 ||
    !Number.isFinite(now)
  ) {
    return undefined
  }
  const diff = Math.max(0, now - updatedAt)
  if (diff < 60_000) return lang === 'en' ? 'Just now' : '刚刚'
  if (diff < 3_600_000) {
    const minutes = Math.floor(diff / 60_000)
    return lang === 'en' ? `${minutes}m` : `${minutes} 分钟前`
  }
  if (diff < 86_400_000) {
    const hours = Math.floor(diff / 3_600_000)
    return lang === 'en' ? `${hours}h` : `${hours} 小时前`
  }
  const days = Math.floor(diff / 86_400_000)
  return lang === 'en' ? `${days}d` : `${days} 天前`
}

export function normalizeSidebarLang(raw: string | undefined | null): SidebarLang {
  return typeof raw === 'string' && raw.trim().toLowerCase().startsWith('en') ? 'en' : 'zh'
}
