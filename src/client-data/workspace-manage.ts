import { isPlainObject } from '../plain-object.ts'
import { fromVirtual } from '../virtual-id.ts'
import type { DirectoryCrumb } from './remote-path.ts'
import { resolveServerStatusView, type RemoteStatusView } from './remote-status.ts'

export type { DirectoryCrumb }

export const OPEN_WORKSPACE_MANAGE_EVENT = 'dsh-zen-remote:workspace-manage-open'

export type WorkspaceManageRequest =
  | { readonly mode: 'create'; readonly serverId?: string }
  | { readonly mode: 'edit'; readonly workspaceId: string; readonly serverId: string }
  | { readonly mode: 'delete'; readonly workspaceId: string; readonly serverId: string }

export function dispatchOpenWorkspaceManage(req: WorkspaceManageRequest): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  if (typeof CustomEvent !== 'function') return
  window.dispatchEvent(new CustomEvent<WorkspaceManageRequest>(OPEN_WORKSPACE_MANAGE_EVENT, { detail: req }))
}

export interface ManageableRemoteServer {
  readonly serverId: string
  readonly serverName: string
  readonly hostPlatform?: string
  readonly hostHome?: string
  readonly canBrowse: boolean
}

export function listManageableRemoteServers(view: RemoteStatusView | undefined): ManageableRemoteServer[] {
  if (view === undefined) return []
  const servers = view.servers ?? {}
  const hasMap = view.hasServersMap === true || Object.keys(servers).length > 0
  if (!hasMap) return []

  const result: ManageableRemoteServer[] = []
  for (const [serverId, entry] of Object.entries(servers)) {
    if (entry.state !== 'online') continue
    if (!Array.isArray(entry.capabilities) || !entry.capabilities.includes('workspace/manage')) continue
    result.push({
      serverId,
      serverName: entry.serverName,
      ...(entry.hostPlatform !== undefined ? { hostPlatform: entry.hostPlatform } : {}),
      ...(entry.hostHome !== undefined ? { hostHome: entry.hostHome } : {}),
      canBrowse: entry.capabilities.includes('directory-picker/browse'),
    })
  }
  result.sort((a, b) => {
    const labelA = a.serverName || a.serverId
    const labelB = b.serverName || b.serverId
    const cmp = labelA.localeCompare(labelB, 'en')
    return cmp !== 0 ? cmp : a.serverId.localeCompare(b.serverId, 'en')
  })
  return result
}

export function canManageRemoteServer(view: RemoteStatusView | undefined, serverId: string): boolean {
  const status = resolveServerStatusView(view, serverId)
  return status?.state === 'online'
    && Array.isArray(status.capabilities)
    && status.capabilities.includes('workspace/manage')
}

export function formatRemotePlatformLabel(platform?: string): string {
  if (platform === 'darwin') return 'macOS'
  if (platform === 'win32') return 'Windows'
  if (platform === 'linux') return 'Linux'
  return platform?.trim() || ''
}

export function extractServerIdFromVirtualWorkspace(workspaceId: string): string | undefined {
  return fromVirtual(workspaceId)?.serverId
}

export interface DirResource {
  readonly kind: 'dir'
  readonly path: string
}

export interface WorkspaceEditDraft {
  readonly baselineTitle: string
  readonly title: string
  readonly baselineFolders: readonly DirResource[]
  readonly folders: readonly DirResource[]
  readonly unavailablePaths: readonly string[]
  readonly partialFailure: boolean
  readonly errorCode?: string
  readonly errorMessage?: string
}

export interface WorkspaceEditErrorPayload {
  readonly code: string
  readonly message: string
  readonly invalidPaths?: readonly string[]
}

export interface WorkspaceEditErrorResult {
  readonly ok: false
  readonly renamed: boolean
  readonly foldersUpdated: boolean
  readonly error: WorkspaceEditErrorPayload
}

export interface WorkspaceEditDiff {
  readonly titleChanged: boolean
  readonly foldersChanged: boolean
  readonly trimmedTitle: string
  readonly canSubmit: boolean
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of values) {
    if (item === '' || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

export function createWorkspaceEditDraft(
  title: string,
  folders: readonly DirResource[],
): WorkspaceEditDraft {
  const copied = folders.map((folder) => ({ kind: 'dir' as const, path: folder.path }))
  return {
    baselineTitle: title.trim(),
    title,
    baselineFolders: copied,
    folders: copied,
    unavailablePaths: [],
    partialFailure: false,
  }
}

export function computeEditDiff(draft: WorkspaceEditDraft): WorkspaceEditDiff {
  const trimmedTitle = draft.title.trim()
  const titleChanged = trimmedTitle !== draft.baselineTitle.trim()
  const foldersChanged = draft.folders.length !== draft.baselineFolders.length
    || draft.folders.some((folder, idx) => folder.path !== draft.baselineFolders[idx]?.path)
  return {
    titleChanged,
    foldersChanged,
    trimmedTitle,
    canSubmit: trimmedTitle !== '' && draft.folders.length > 0 && (titleChanged || foldersChanged),
  }
}

export function applyWorkspaceEditFailure(
  draft: WorkspaceEditDraft,
  result: WorkspaceEditErrorResult,
): WorkspaceEditDraft {
  const invalidPaths = result.error.invalidPaths ?? []
  const unavailablePaths = dedupeStrings([...draft.unavailablePaths, ...invalidPaths])
  const partialFailure = result.renamed === true && result.foldersUpdated === false
  return {
    baselineTitle: result.renamed === true ? draft.title.trim() : draft.baselineTitle,
    title: draft.title,
    baselineFolders: result.foldersUpdated === true
      ? draft.folders.map((folder) => ({ kind: 'dir' as const, path: folder.path }))
      : draft.baselineFolders,
    folders: draft.folders,
    unavailablePaths,
    partialFailure,
    errorCode: result.error.code,
    errorMessage: result.error.message,
  }
}

export function addFolderToDraft(draft: WorkspaceEditDraft, path: string): WorkspaceEditDraft {
  if (path === '' || draft.folders.some((folder) => folder.path === path)) {
    return draft
  }
  return {
    ...draft,
    folders: [...draft.folders, { kind: 'dir', path }],
  }
}

export function removeFolderFromDraft(draft: WorkspaceEditDraft, path: string): WorkspaceEditDraft {
  if (draft.folders.length <= 1) return draft
  const nextFolders = draft.folders.filter((folder) => folder.path !== path)
  if (nextFolders.length === 0 || nextFolders.length === draft.folders.length) return draft
  return {
    ...draft,
    folders: nextFolders,
    unavailablePaths: draft.unavailablePaths.filter((item) => item !== path),
  }
}

export function makePrimaryFolderInDraft(draft: WorkspaceEditDraft, path: string): WorkspaceEditDraft {
  const idx = draft.folders.findIndex((folder) => folder.path === path)
  if (idx <= 0) return draft
  const selected = draft.folders[idx]
  if (selected === undefined) return draft
  return {
    ...draft,
    folders: [selected, ...draft.folders.slice(0, idx), ...draft.folders.slice(idx + 1)],
  }
}

export interface DirectoryEntry {
  readonly name: string
  readonly path: string
  readonly hidden: boolean
}

export interface DirectoryListing {
  readonly path: string
  readonly home: string
  readonly crumbs: readonly DirectoryCrumb[]
  readonly entries: readonly DirectoryEntry[]
  readonly truncated: boolean
}

export interface RemoteRpcErrorDetail {
  readonly code: string
  readonly message: string
}

export type RemoteRpcError = Error & {
  readonly rpcError: RemoteRpcErrorDetail
}

export interface RemoteWorkspaceCreateSuccess {
  readonly ok: true
  readonly created: boolean
  readonly workspace: Record<string, unknown>
  readonly virtualWorkspaceId?: string
  readonly virtualSessionId: string | null
  readonly renameError?: string
  readonly initialSessionError?: string
}

export interface RemoteWorkspaceErrorResult {
  readonly ok: false
  readonly error: {
    readonly code: string
    readonly message: string
    readonly invalidPaths?: readonly string[]
  }
}

export type RemoteWorkspaceCreateResult = RemoteWorkspaceCreateSuccess | RemoteWorkspaceErrorResult

export type RemoteWorkspaceCheckResourcesResult =
  | { readonly ok: true; readonly unavailable: readonly string[] }
  | RemoteWorkspaceErrorResult

export interface RemoteWorkspaceEditSuccess {
  readonly ok: true
  readonly renamed: boolean
  readonly foldersUpdated: boolean
  readonly workspace?: Record<string, unknown>
  readonly virtualWorkspaceId?: string
}

export type RemoteWorkspaceEditResult = RemoteWorkspaceEditSuccess | WorkspaceEditErrorResult

export interface ActiveSessionSummary {
  readonly id: string
  readonly title: string
}

export type RemoteWorkspaceDeleteResult =
  | {
      readonly ok: true
      readonly deleted: true
      readonly virtualWorkspaceId?: string
      readonly unsharedVirtualSessionIds?: readonly string[]
    }
  | {
      readonly ok: false
      readonly error: {
        readonly code: string
        readonly message: string
        readonly activeSessions?: readonly ActiveSessionSummary[]
      }
    }

export interface RemoteWorkspaceApi {
  fsList(
    serverId: string,
    input?: { readonly path?: string; readonly includeHidden?: boolean },
    signal?: AbortSignal,
  ): Promise<DirectoryListing>
  fsMkdir(
    serverId: string,
    input: { readonly path: string; readonly name: string },
    signal?: AbortSignal,
  ): Promise<string>
  workspaceCreate(
    serverId: string,
    input: { readonly path: string; readonly title?: string },
    signal?: AbortSignal,
  ): Promise<RemoteWorkspaceCreateResult>
  workspaceCheckResources(
    serverId: string,
    workspaceId: string,
    resources: readonly DirResource[],
    signal?: AbortSignal,
  ): Promise<RemoteWorkspaceCheckResourcesResult>
  workspaceEdit(
    serverId: string,
    input: { readonly workspaceId: string; readonly title?: string; readonly resources?: readonly DirResource[] },
    signal?: AbortSignal,
  ): Promise<RemoteWorkspaceEditResult>
  workspaceDelete(
    serverId: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<RemoteWorkspaceDeleteResult>
}

function createRpcError(code: string, message: string): RemoteRpcError {
  return Object.assign(new Error(message), { rpcError: { code, message } })
}

function rethrowOrWrapNetworkError(err: unknown, signal?: AbortSignal): never {
  if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
    throw err
  }
  const message = err instanceof Error && err.message !== '' ? err.message : String(err)
  throw createRpcError('network-error', message)
}

function extractErrorPayload(body: unknown, status: number): {
  code: string
  message: string
  invalidPaths?: string[]
  activeSessions?: ActiveSessionSummary[]
} {
  const errObj = isPlainObject(body) && isPlainObject(body.error) ? body.error : undefined
  const code = typeof errObj?.code === 'string' && errObj.code !== ''
    ? errObj.code
    : `http-${status}`
  const message = typeof errObj?.message === 'string' && errObj.message !== ''
    ? errObj.message
    : `Request failed (HTTP ${status})`
  const invalidPaths = Array.isArray(errObj?.invalidPaths)
    ? errObj.invalidPaths.filter((item): item is string => typeof item === 'string' && item !== '')
    : undefined
  const activeSessions = Array.isArray(errObj?.activeSessions)
    ? errObj.activeSessions
        .filter((item): item is Record<string, unknown> => isPlainObject(item) && typeof item.id === 'string')
        .map((item) => ({
          id: String(item.id),
          title: typeof item.title === 'string' ? item.title : '',
        }))
    : undefined
  return {
    code,
    message,
    ...(invalidPaths !== undefined ? { invalidPaths } : {}),
    ...(activeSessions !== undefined ? { activeSessions } : {}),
  }
}

function serverEndpoint(serverId: string, action: string): string {
  return `/_dsh/zen-remote/client/servers/${encodeURIComponent(serverId)}/${action}`
}

export function createRemoteWorkspaceApi(fetchImpl: typeof fetch = fetch): RemoteWorkspaceApi {
  const postJson = async (
    serverId: string,
    action: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ status: number; ok: boolean; body: unknown }> => {
    const init: RequestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      cache: 'no-store',
      ...(signal !== undefined ? { signal } : {}),
    }
    const res = await fetchImpl(serverEndpoint(serverId, action), init)
    let body: unknown
    try {
      body = await res.json()
    } catch (err) {
      if (!(err instanceof SyntaxError)) {
        throw err
      }
      body = undefined
    }
    return { status: res.status, ok: res.ok, body }
  }

  return {
    async fsList(serverId, input = {}, signal) {
      const payload: Record<string, unknown> = {
        includeHidden: input.includeHidden ?? true,
        ...(input.path !== undefined ? { path: input.path } : {}),
      }
      let result: { status: number; ok: boolean; body: unknown }
      try {
        result = await postJson(serverId, 'fs/list', payload, signal)
      } catch (err) {
        rethrowOrWrapNetworkError(err, signal)
      }
      const { status, ok, body } = result
      if (!ok || !isPlainObject(body) || body.ok !== true || !isPlainObject(body.listing)) {
        const err = extractErrorPayload(body, status)
        throw createRpcError(err.code, err.message)
      }
      return body.listing as unknown as DirectoryListing
    },

    async fsMkdir(serverId, input, signal) {
      let result: { status: number; ok: boolean; body: unknown }
      try {
        result = await postJson(serverId, 'fs/mkdir', {
          path: input.path,
          name: input.name,
        }, signal)
      } catch (err) {
        rethrowOrWrapNetworkError(err, signal)
      }
      const { status, ok, body } = result
      if (!ok || !isPlainObject(body) || body.ok !== true || typeof body.path !== 'string') {
        const err = extractErrorPayload(body, status)
        throw createRpcError(err.code, err.message)
      }
      return body.path
    },

    async workspaceCreate(serverId, input, signal) {
      const payload: Record<string, unknown> = {
        path: input.path,
        ...(input.title !== undefined ? { title: input.title } : {}),
      }
      const { status, ok, body } = await postJson(serverId, 'workspaces/create', payload, signal)
      if (!ok || !isPlainObject(body) || body.ok !== true || !isPlainObject(body.workspace)) {
        const err = extractErrorPayload(body, status)
        return {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            ...(err.invalidPaths !== undefined ? { invalidPaths: err.invalidPaths } : {}),
          },
        }
      }
      return {
        ok: true,
        created: body.created !== false,
        workspace: body.workspace,
        ...(typeof body.virtualWorkspaceId === 'string' && body.virtualWorkspaceId !== ''
          ? { virtualWorkspaceId: body.virtualWorkspaceId }
          : {}),
        virtualSessionId: typeof body.virtualSessionId === 'string' && body.virtualSessionId !== ''
          ? body.virtualSessionId
          : null,
        ...(typeof body.renameError === 'string' && body.renameError !== ''
          ? { renameError: body.renameError }
          : {}),
        ...(typeof body.initialSessionError === 'string' && body.initialSessionError !== ''
          ? { initialSessionError: body.initialSessionError }
          : {}),
      }
    },

    async workspaceCheckResources(serverId, workspaceId, resources, signal) {
      const { status, ok, body } = await postJson(serverId, 'workspaces/check-resources', {
        workspaceId,
        resources,
      }, signal)
      if (!ok || !isPlainObject(body) || body.ok !== true || !Array.isArray(body.unavailable)) {
        const err = extractErrorPayload(body, status)
        return {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            ...(err.invalidPaths !== undefined ? { invalidPaths: err.invalidPaths } : {}),
          },
        }
      }
      return {
        ok: true,
        unavailable: body.unavailable.filter((item): item is string => typeof item === 'string' && item !== ''),
      }
    },

    async workspaceEdit(serverId, input, signal) {
      const payload: Record<string, unknown> = {
        workspaceId: input.workspaceId,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.resources !== undefined ? { resources: input.resources } : {}),
      }
      const { status, ok, body } = await postJson(serverId, 'workspaces/edit', payload, signal)
      if (!ok || !isPlainObject(body) || body.ok !== true) {
        const err = extractErrorPayload(body, status)
        const renamed = isPlainObject(body) && body.renamed === true
        const foldersUpdated = isPlainObject(body) && body.foldersUpdated === true
        return {
          ok: false,
          renamed,
          foldersUpdated,
          error: {
            code: err.code,
            message: err.message,
            ...(err.invalidPaths !== undefined ? { invalidPaths: err.invalidPaths } : {}),
          },
        }
      }
      return {
        ok: true,
        renamed: body.renamed === true,
        foldersUpdated: body.foldersUpdated === true,
        ...(isPlainObject(body.workspace) ? { workspace: body.workspace } : {}),
        ...(typeof body.virtualWorkspaceId === 'string' && body.virtualWorkspaceId !== ''
          ? { virtualWorkspaceId: body.virtualWorkspaceId }
          : {}),
      }
    },

    async workspaceDelete(serverId, workspaceId, signal) {
      const { status, ok, body } = await postJson(serverId, 'workspaces/delete', { workspaceId }, signal)
      if (!ok || !isPlainObject(body) || body.ok !== true) {
        const err = extractErrorPayload(body, status)
        return {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            ...(err.activeSessions !== undefined ? { activeSessions: err.activeSessions } : {}),
          },
        }
      }
      const unshared = Array.isArray(body.unsharedVirtualSessionIds)
        ? body.unsharedVirtualSessionIds.filter((item): item is string => typeof item === 'string' && item !== '')
        : undefined
      return {
        ok: true,
        deleted: true,
        ...(typeof body.virtualWorkspaceId === 'string' && body.virtualWorkspaceId !== ''
          ? { virtualWorkspaceId: body.virtualWorkspaceId }
          : {}),
        ...(unshared !== undefined ? { unsharedVirtualSessionIds: unshared } : {}),
      }
    },
  }
}
