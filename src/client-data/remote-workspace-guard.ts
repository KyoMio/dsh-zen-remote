import { fromVirtual } from '../virtual-id.ts'

export type RemoteWorkspaceGuardLang = 'zh' | 'en'

export type RemoteWorkspaceActionKind = 'edit' | 'rename' | 'delete' | 'reveal' | 'archive-all' | 'open'

export interface ContextMenuTargetSnapshot {
  readonly kind: string
  readonly value?: unknown
}

export interface StructuredMenuItemMeta {
  readonly plugin?: string | null | undefined
  readonly icon?: string | null | undefined
  readonly hasImageIcon?: boolean | undefined
  readonly seenRevealBefore?: boolean | undefined
}

export type StructuredRemoteMenuDecision =
  | { readonly effect: 'hide'; readonly reason: 'reveal' | 'open-app' }
  | { readonly effect: 'takeover-or-hint'; readonly kind: 'edit' | 'delete'; readonly workspaceId: string; readonly serverId: string }
  | { readonly effect: 'hint'; readonly kind: 'archive-all' }
  | { readonly effect: 'copy-path-notice'; readonly serverId: string }
  | { readonly effect: 'allow' }

const OPEN_IN_APP_PLUGIN_ID = '@deepseek-ai/dsh-client-ui-open-in-app'
const WORKSPACE_PLUGIN_ID = '@deepseek-ai/dsh-client-ui-workspace'
const ALLOW_DECISION: StructuredRemoteMenuDecision = { effect: 'allow' }

const EDIT_LABELS: ReadonlySet<string> = new Set([
  '编辑工作区',
  '编辑项目',
  'edit workspace',
  'edit project',
])

const RENAME_LABELS: ReadonlySet<string> = new Set([
  '重命名',
  '重命名工作区',
  'rename',
  'rename workspace',
])

const DELETE_LABELS: ReadonlySet<string> = new Set([
  '删除',
  '删除工作区',
  '移除',
  '移除工作区',
  'delete',
  'delete workspace',
  'remove',
  'remove workspace',
])

const REVEAL_LABELS: ReadonlySet<string> = new Set([
  '在 finder 中显示',
  '在访达中显示',
  '在资源管理器中显示',
  '在文件管理器中显示',
  '在文件浏览器中显示',
  '在文件夹中显示',
  '在文件夹显示',
  '打开所在文件夹',
  'reveal in finder',
  'show in finder',
  'show in folder',
  'reveal in explorer',
  'show in explorer',
  'reveal in file explorer',
  'show in file explorer',
  'reveal in file manager',
  'show in file manager',
  'open in file manager',
])

const ARCHIVE_ALL_LABELS: ReadonlySet<string> = new Set([
  '归档全部会话',
  'archive all sessions',
])

export function normalizeRemoteWorkspaceGuardLang(raw: string | undefined): RemoteWorkspaceGuardLang {
  return typeof raw === 'string' && raw.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

function normalizeMenuLabel(raw: string): string {
  return raw
    .trim()
    .replace(/(?:\.{3}|…)+$/u, '')
    .trim()
    .toLowerCase()
}

export function classifyRemoteWorkspaceMenuLabel(rawLabel: string): RemoteWorkspaceActionKind | undefined {
  const normalized = normalizeMenuLabel(rawLabel)
  if (normalized === '') return undefined
  if (EDIT_LABELS.has(normalized)) return 'edit'
  if (RENAME_LABELS.has(normalized)) return 'rename'
  if (DELETE_LABELS.has(normalized)) return 'delete'
  if (REVEAL_LABELS.has(normalized)) return 'reveal'
  if (ARCHIVE_ALL_LABELS.has(normalized)) return 'archive-all'
  return undefined
}

function resolveRemoteTarget(
  target: ContextMenuTargetSnapshot | null | undefined,
): { readonly kind: string; readonly serverId: string; readonly workspaceId?: string } | undefined {
  if (target === null || target === undefined) return undefined
  const { kind, value } = target
  if (kind === 'url') return undefined
  if (value === null || value === undefined || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (kind === 'workspace') {
    const workspaceId = typeof record.workspaceId === 'string' ? record.workspaceId : undefined
    const parts = fromVirtual(workspaceId)
    if (workspaceId === undefined || parts === undefined) return undefined
    return { kind, serverId: parts.serverId, workspaceId }
  }
  if (
    kind === 'directory'
    || kind === 'file'
    || kind === 'image'
    || kind === 'session'
    || kind === 'sessionHeader'
  ) {
    const sessionId = typeof record.sessionId === 'string' ? record.sessionId : undefined
    const parts = fromVirtual(sessionId)
    if (parts === undefined) return undefined
    return { kind, serverId: parts.serverId }
  }
  return undefined
}

export function classifyStructuredMenuItem(
  target: ContextMenuTargetSnapshot | null | undefined,
  meta: StructuredMenuItemMeta,
): StructuredRemoteMenuDecision {
  const remote = resolveRemoteTarget(target)
  if (remote === undefined) return ALLOW_DECISION

  const plugin = typeof meta.plugin === 'string' ? meta.plugin.trim() : ''
  const icon = typeof meta.icon === 'string' ? meta.icon.trim() : ''

  if (plugin === OPEN_IN_APP_PLUGIN_ID) {
    if (icon.startsWith('dsw-icon-folder-open-outline')) {
      return { effect: 'hide', reason: 'reveal' }
    }
    if (icon.startsWith('dsw-icon-copy-outline')) {
      return { effect: 'copy-path-notice', serverId: remote.serverId }
    }
    if (icon.startsWith('dsw-icon-panel-left-outline')) {
      return ALLOW_DECISION
    }
    if (meta.hasImageIcon === true) {
      return { effect: 'hide', reason: 'open-app' }
    }
    if (icon.startsWith('dsw-icon-right-up-outline')) {
      if (remote.kind === 'file' && meta.seenRevealBefore !== true) {
        return ALLOW_DECISION
      }
      return { effect: 'hide', reason: 'open-app' }
    }
    return ALLOW_DECISION
  }

  if (plugin === WORKSPACE_PLUGIN_ID && remote.kind === 'workspace' && remote.workspaceId !== undefined) {
    if (icon.startsWith('dsw-icon-edit-outline')) {
      return {
        effect: 'takeover-or-hint',
        kind: 'edit',
        workspaceId: remote.workspaceId,
        serverId: remote.serverId,
      }
    }
    if (icon.startsWith('dsw-icon-trash-outline')) {
      return {
        effect: 'takeover-or-hint',
        kind: 'delete',
        workspaceId: remote.workspaceId,
        serverId: remote.serverId,
      }
    }
    if (icon.startsWith('dsw-icon-archive-outline')) {
      return { effect: 'hint', kind: 'archive-all' }
    }
    return ALLOW_DECISION
  }

  return ALLOW_DECISION
}

const ACTION_HINTS: Readonly<Record<RemoteWorkspaceGuardLang, Readonly<Record<RemoteWorkspaceActionKind, string>>>> = {
  zh: {
    edit: '暂不支持编辑远程工作区或环境目录，请在服务端本机操作',
    rename: '暂不支持重命名远程工作区，请在服务端本机操作',
    delete: '暂不支持删除远程工作区，请在服务端本机操作',
    reveal: '远程工作区目录位于远端主机，无法在本机文件管理器中打开',
    open: '无法在本机应用中打开远程工作区目录',
    'archive-all': '暂不支持批量归档远程工作区会话，请在服务端本机操作',
  },
  en: {
    edit: 'Editing remote workspaces or environment directories is not supported yet — please manage workspaces on the host machine',
    rename: 'Renaming remote workspaces is not supported yet — please manage workspaces on the host machine',
    delete: 'Deleting remote workspaces is not supported yet — please manage workspaces on the host machine',
    reveal: 'Remote workspace folders live on the host machine and cannot be revealed in your local file manager',
    open: 'Cannot open a remote workspace directory in a local app',
    'archive-all': 'Archiving all sessions of a remote workspace is not supported yet — please manage it on the host machine',
  },
}

export function remoteWorkspaceActionHint(
  kind: RemoteWorkspaceActionKind,
  lang: RemoteWorkspaceGuardLang,
): string {
  return ACTION_HINTS[lang][kind]
}

export function remoteCopyPathNotice(
  lang: RemoteWorkspaceGuardLang,
  serverName?: string,
): string {
  const trimmed = typeof serverName === 'string' ? serverName.trim() : ''
  if (lang === 'zh') {
    return trimmed !== ''
      ? `已复制远端路径（${trimmed}）`
      : '已复制远端路径（位于远端主机）'
  }
  return trimmed !== ''
    ? `Copied remote path (${trimmed})`
    : 'Copied remote path (lives on the host machine)'
}
