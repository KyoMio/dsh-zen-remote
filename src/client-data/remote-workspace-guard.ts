export type RemoteWorkspaceGuardLang = 'zh' | 'en'

export type RemoteWorkspaceActionKind = 'edit' | 'rename' | 'delete'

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

/**
 * Classify a workspace context-menu item label into an unsupported remote
 * workspace management action, or `undefined` for actions that remain allowed
 * on remote workspaces (such as "New Session").
 */
export function classifyRemoteWorkspaceMenuLabel(rawLabel: string): RemoteWorkspaceActionKind | undefined {
  const normalized = normalizeMenuLabel(rawLabel)
  if (normalized === '') return undefined
  if (EDIT_LABELS.has(normalized)) return 'edit'
  if (RENAME_LABELS.has(normalized)) return 'rename'
  if (DELETE_LABELS.has(normalized)) return 'delete'
  return undefined
}

const ACTION_HINTS: Readonly<Record<RemoteWorkspaceGuardLang, Readonly<Record<RemoteWorkspaceActionKind, string>>>> = {
  zh: {
    edit: '暂不支持编辑远程工作区或环境目录，请在服务端本机操作',
    rename: '暂不支持重命名远程工作区，请在服务端本机操作',
    delete: '暂不支持删除远程工作区，请在服务端本机操作',
  },
  en: {
    edit: 'Editing remote workspaces or environment directories is not supported yet — please manage workspaces on the host machine',
    rename: 'Renaming remote workspaces is not supported yet — please manage workspaces on the host machine',
    delete: 'Deleting remote workspaces is not supported yet — please manage workspaces on the host machine',
  },
}

export function remoteWorkspaceActionHint(
  kind: RemoteWorkspaceActionKind,
  lang: RemoteWorkspaceGuardLang,
): string {
  return ACTION_HINTS[lang][kind]
}
