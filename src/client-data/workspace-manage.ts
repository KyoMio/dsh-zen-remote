import { isPlainObject } from '../plain-object.ts'
import { fromVirtual } from '../virtual-id.ts'
import type { DirectoryCrumb } from './remote-path.ts'
import { resolveServerStatusView, type RemoteStatusView } from './remote-status.ts'

export type { DirectoryCrumb }

export const OPEN_WORKSPACE_MANAGE_EVENT = 'dsh-zen-remote:workspace-manage-open'
export const WORKSPACE_HEADER_MENU_EVENT = 'dsh-zen-remote:workspace-header-menu'
export const WORKSPACE_HEADER_MENU_CLOSE_EVENT = 'dsh-zen-remote:workspace-header-menu-close'
export const LOCAL_HOST_SENTINEL = '__local__'

export interface WorkspaceHeaderMenuAnchor {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

let workspaceHeaderMenuOpen = false
const workspaceHeaderMenuListeners = new Set<() => void>()

export function dispatchToggleWorkspaceHeaderMenu(anchor: WorkspaceHeaderMenuAnchor): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  if (typeof CustomEvent !== 'function') return
  window.dispatchEvent(new CustomEvent<WorkspaceHeaderMenuAnchor>(WORKSPACE_HEADER_MENU_EVENT, { detail: anchor }))
}

export function dispatchCloseWorkspaceHeaderMenu(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  if (typeof CustomEvent !== 'function') return
  window.dispatchEvent(new CustomEvent(WORKSPACE_HEADER_MENU_CLOSE_EVENT))
}

export function getWorkspaceHeaderMenuOpen(): boolean {
  return workspaceHeaderMenuOpen
}

export function setWorkspaceHeaderMenuOpen(open: boolean): void {
  const next = Boolean(open)
  if (workspaceHeaderMenuOpen === next) return
  workspaceHeaderMenuOpen = next
  for (const listener of [...workspaceHeaderMenuListeners]) listener()
}

export function subscribeWorkspaceHeaderMenuOpen(listener: () => void): () => void {
  workspaceHeaderMenuListeners.add(listener)
  return () => {
    workspaceHeaderMenuListeners.delete(listener)
  }
}

export function canManageViaGateway(
  view: RemoteStatusView | undefined,
  options?: { viaGateway?: boolean | undefined; statusFresh?: boolean | undefined; stale?: boolean | undefined },
): boolean {
  if (options?.viaGateway !== true) return true
  return options.stale !== true && options.statusFresh !== false && view?.workspaceManage === true
}

export type WorkspaceManageTarget = 'remote' | 'local'

export type WorkspaceManageRequest =
  | { readonly mode: 'create'; readonly target?: WorkspaceManageTarget; readonly serverId?: string; readonly allowLocal?: boolean }
  | { readonly mode: 'edit'; readonly target?: WorkspaceManageTarget; readonly workspaceId: string; readonly serverId?: string }
  | { readonly mode: 'delete'; readonly target?: WorkspaceManageTarget; readonly workspaceId: string; readonly serverId?: string }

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
    const labelA = a.serverName.trim() || a.serverId
    const labelB = b.serverName.trim() || b.serverId
    const cmp = labelA.localeCompare(labelB, 'en')
    return cmp !== 0 ? cmp : a.serverId.localeCompare(b.serverId, 'en')
  })
  const baseOf = (entry: ManageableRemoteServer): string =>
    entry.serverName.trim() !== '' ? entry.serverName.trim() : entry.serverId
  const counts = new Map<string, number>()
  for (const entry of result) {
    const base = baseOf(entry)
    counts.set(base, (counts.get(base) ?? 0) + 1)
  }
  const seen = new Map<string, number>()
  return result.map((entry) => {
    const base = baseOf(entry)
    if ((counts.get(base) ?? 0) < 2) {
      return entry.serverName === base ? entry : { ...entry, serverName: base }
    }
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    return { ...entry, serverName: `${base}-${n}` }
  })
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
  readonly primaryUnavailable: boolean
  readonly hasSecondaryUnavailable: boolean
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

export function computeEditDiff(
  draft: WorkspaceEditDraft,
  options?: {
    readonly foldersCheckPending?: boolean | undefined
    readonly pendingCheckPaths?: readonly string[] | undefined
    readonly initialCheckPending?: boolean | undefined
  },
): WorkspaceEditDiff {
  const trimmedTitle = draft.title.trim()
  const titleChanged = trimmedTitle !== draft.baselineTitle.trim()
  const foldersChanged = draft.folders.length !== draft.baselineFolders.length
    || draft.folders.some((folder, idx) => folder.path !== draft.baselineFolders[idx]?.path)
  const primaryPath = draft.folders[0]?.path
  const primaryChanged = primaryPath !== draft.baselineFolders[0]?.path
  const unavailableSet = new Set(draft.unavailablePaths)
  const primaryUnavailable = primaryPath !== undefined && unavailableSet.has(primaryPath)
  const hasSecondaryUnavailable = draft.folders.slice(1).some((folder) => unavailableSet.has(folder.path))
  const isPureSecondaryAddition = draft.folders.length > draft.baselineFolders.length
    && draft.baselineFolders.every((base, idx) => draft.folders[idx]?.path === base.path)
  const primaryCheckPending = options?.foldersCheckPending === true
    || (options?.initialCheckPending === true && !isPureSecondaryAddition)
    || (
      primaryChanged
      && primaryPath !== undefined
      && options?.pendingCheckPaths?.includes(primaryPath) === true
    )
  return {
    titleChanged,
    foldersChanged,
    trimmedTitle,
    primaryUnavailable,
    hasSecondaryUnavailable,
    canSubmit: trimmedTitle !== ''
      && draft.folders.length > 0
      && (titleChanged || foldersChanged)
      && !(foldersChanged && (primaryUnavailable || primaryCheckPending)),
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
  if (draft.unavailablePaths.includes(path)) return draft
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

export interface LocalDirectoryApi {
  fsList(path?: string, signal?: AbortSignal): Promise<DirectoryListing>
  fsMkdir(path: string, name: string, signal?: AbortSignal): Promise<string>
}

export interface LocalWorkspaceApi extends LocalDirectoryApi {
  workspaceCreate(
    input: { readonly path: string; readonly title?: string },
    signal?: AbortSignal,
  ): Promise<RemoteWorkspaceCreateResult>
  workspaceCheckResources(
    resources: readonly DirResource[],
    signal?: AbortSignal,
  ): Promise<RemoteWorkspaceCheckResourcesResult>
  workspaceEdit(
    input: {
      readonly workspaceId: string
      readonly defaultEnvironmentId?: string
      readonly title?: string
      readonly resources?: readonly DirResource[]
    },
    signal?: AbortSignal,
  ): Promise<RemoteWorkspaceEditResult>
  workspaceDelete(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<RemoteWorkspaceDeleteResult>
  readonly canEditFolders?: boolean
}

export interface LocalWorkspacesServiceLike {
  create(input: { path: string }): Promise<{ workspaceId: string; title?: string; created?: unknown } & Record<string, unknown>>
  rename(workspaceId: string, title: string): Promise<unknown>
  delete(workspaceId: string): Promise<void>
  list?: { getSnapshot(): { readonly phase?: string; readonly items: readonly { readonly workspaceId: string }[] } }
  checkResources?: (resources: readonly DirResource[]) => Promise<unknown>
  updateEnvironment?: (environmentId: string, resources: readonly DirResource[]) => Promise<unknown>
  unavailableDirectories?: { getSnapshot(): Iterable<string> }
}

function createAbortError(): Error {
  if (typeof DOMException === 'function') {
    return new DOMException('Aborted', 'AbortError')
  }
  const err = new Error('Aborted')
  err.name = 'AbortError'
  return err
}

let localRpcSeq = 0

function readLocalRpcFailure(err: unknown): {
  code: string
  message: string
  details?: Record<string, unknown>
} {
  if (err !== null && typeof err === 'object') {
    const rpcErr = (err as { rpcError?: unknown }).rpcError
    if (isPlainObject(rpcErr)) {
      const code = typeof rpcErr.code === 'string' && rpcErr.code !== '' ? rpcErr.code : 'error'
      const message = typeof rpcErr.message === 'string' && rpcErr.message !== ''
        ? rpcErr.message
        : (err instanceof Error && err.message !== '' ? err.message : code)
      const details = isPlainObject(rpcErr.details) ? rpcErr.details : undefined
      return { code, message, ...(details !== undefined ? { details } : {}) }
    }
  }
  const message = err instanceof Error && err.message !== '' ? err.message : String(err)
  return { code: 'error', message }
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((item): item is string => typeof item === 'string' && item !== '')
  return out.length > 0 ? out : undefined
}

function readActiveSessions(details: Record<string, unknown> | undefined): ActiveSessionSummary[] | undefined {
  const raw = details?.activeSessions ?? details?.sessions
  if (!Array.isArray(raw)) return undefined
  const items = raw
    .filter((item): item is Record<string, unknown> => isPlainObject(item) && typeof item.id === 'string')
    .map((item) => ({
      id: String(item.id),
      title: typeof item.title === 'string' ? item.title : '',
    }))
  return items.length > 0 ? items : undefined
}

export function createLocalTypertDirectoryApi(fetchImpl: typeof fetch = fetch): LocalDirectoryApi {
  const invoke = async (
    endpoint: string,
    method: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ status: number; ok: boolean; body: unknown }> => {
    const rpcId = `zr-local-fs-${++localRpcSeq}`
    const init: RequestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId,
        method,
        payload: { args },
      }),
      cache: 'no-store',
      ...(signal !== undefined ? { signal } : {}),
    }
    const res = await fetchImpl(endpoint, init)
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

  const unwrapResult = (response: { status: number; ok: boolean; body: unknown }): unknown => {
    const { status, ok, body } = response
    if (isPlainObject(body) && isPlainObject(body.result)) {
      if (body.result.ok === true) return body.result.value
      if (body.result.ok === false) {
        const errObj = isPlainObject(body.result.error) ? body.result.error : undefined
        const code = typeof errObj?.code === 'string' && errObj.code !== '' ? errObj.code : `http-${status}`
        const message = typeof errObj?.message === 'string' && errObj.message !== ''
          ? errObj.message
          : `Request failed (HTTP ${status})`
        throw createRpcError(code, message)
      }
    }
    if (!ok) {
      const err = extractErrorPayload(body, status)
      throw createRpcError(err.code, err.message)
    }
    throw createRpcError('invalid-response', `Unexpected directory response (HTTP ${status})`)
  }

  return {
    async fsList(path, signal) {
      const args: Record<string, unknown> = path !== undefined ? { path } : {}
      let response: { status: number; ok: boolean; body: unknown }
      try {
        response = await invoke('/api/directoryPicker/list', 'directoryPicker/list', args, signal)
      } catch (err) {
        rethrowOrWrapNetworkError(err, signal)
      }
      const value = unwrapResult(response)
      if (!isPlainObject(value)) {
        throw createRpcError('invalid-response', 'Directory listing response was invalid')
      }
      return value as unknown as DirectoryListing
    },

    async fsMkdir(path, name, signal) {
      let response: { status: number; ok: boolean; body: unknown }
      try {
        response = await invoke('/api/directoryPicker/createDirectory', 'directoryPicker/createDirectory', { path, name }, signal)
      } catch (err) {
        rethrowOrWrapNetworkError(err, signal)
      }
      const value = unwrapResult(response)
      const created = typeof value === 'string'
        ? value
        : (isPlainObject(value) && typeof value.path === 'string' ? value.path : undefined)
      if (created === undefined || created === '') {
        throw createRpcError('invalid-response', 'Create directory response was invalid')
      }
      return created
    },
  }
}

export function createLocalWorkspaceApi(
  workspaces: LocalWorkspacesServiceLike,
  fetchImpl: typeof fetch = fetch,
): LocalWorkspaceApi {
  const dirApi = createLocalTypertDirectoryApi(fetchImpl)
  const canEditFolders = typeof workspaces.updateEnvironment === 'function'
  return {
    canEditFolders,
    fsList: (path, signal) => dirApi.fsList(path, signal),
    fsMkdir: (path, name, signal) => dirApi.fsMkdir(path, name, signal),
    async workspaceCreate(input, signal) {
      if (signal?.aborted) throw createAbortError()
      const listSnap = typeof workspaces.list?.getSnapshot === 'function'
        ? workspaces.list.getSnapshot()
        : undefined
      const listReady = Array.isArray(listSnap?.items) && (listSnap.phase === undefined || listSnap.phase === 'ready')
      const existingIds = listReady
        ? new Set(listSnap.items.map((item) => item.workspaceId))
        : undefined
      let ws: { workspaceId: string; title?: string; created?: unknown } & Record<string, unknown>
      try {
        ws = await workspaces.create({ path: input.path })
      } catch (err) {
        if (signal?.aborted) throw createAbortError()
        const failure = readLocalRpcFailure(err)
        return {
          ok: false,
          error: { code: failure.code, message: failure.message },
        }
      }
      if (signal?.aborted) throw createAbortError()
      const isCreated = ws.created === true
        ? true
        : ws.created === false
          ? false
          : listReady && existingIds?.has(ws.workspaceId) !== true
      if (!isCreated) {
        return {
          ok: true,
          created: false,
          workspace: ws,
          virtualSessionId: null,
        }
      }
      const trimmedTitle = input.title?.trim() ?? ''
      let renameError: string | undefined
      if (trimmedTitle !== '' && trimmedTitle !== (ws.title ?? '')) {
        try {
          await workspaces.rename(ws.workspaceId, trimmedTitle)
        } catch (err) {
          if (signal?.aborted) throw createAbortError()
          renameError = readLocalRpcFailure(err).message
        }
      }
      return {
        ok: true,
        created: true,
        workspace: ws,
        virtualSessionId: null,
        ...(renameError !== undefined && renameError !== '' ? { renameError } : {}),
      }
    },
    async workspaceCheckResources(resources, signal) {
      if (signal?.aborted) throw createAbortError()
      if (
        typeof workspaces.checkResources !== 'function'
        || typeof workspaces.unavailableDirectories?.getSnapshot !== 'function'
      ) {
        return {
          ok: false,
          error: { code: 'workspace/unsupported', message: 'Checking folders is not supported on this host.' },
        }
      }
      try {
        await workspaces.checkResources(resources)
        if (signal?.aborted) throw createAbortError()
        const requestedSet = new Set(resources.map((item) => item.path))
        const unavailable = [...workspaces.unavailableDirectories.getSnapshot()]
          .filter((item) => typeof item === 'string' && requestedSet.has(item))
        return { ok: true, unavailable }
      } catch (err) {
        if (signal?.aborted) throw createAbortError()
        const failure = readLocalRpcFailure(err)
        return {
          ok: false,
          error: { code: failure.code, message: failure.message },
        }
      }
    },
    async workspaceEdit(input, signal) {
      if (signal?.aborted) throw createAbortError()
      let renamed = false
      const foldersUpdated = false
      if (input.title !== undefined) {
        try {
          await workspaces.rename(input.workspaceId, input.title)
          renamed = true
        } catch (err) {
          if (signal?.aborted) throw createAbortError()
          const failure = readLocalRpcFailure(err)
          return {
            ok: false,
            renamed,
            foldersUpdated,
            error: { code: failure.code, message: failure.message },
          }
        }
      }
      if (input.resources !== undefined) {
        if (signal?.aborted) throw createAbortError()
        if (
          typeof workspaces.updateEnvironment !== 'function'
          || typeof input.defaultEnvironmentId !== 'string'
          || input.defaultEnvironmentId === ''
        ) {
          return {
            ok: false,
            renamed,
            foldersUpdated,
            error: {
              code: 'workspace/unsupported',
              message: 'Updating folders is not supported on this host.',
            },
          }
        }
        try {
          await workspaces.updateEnvironment(input.defaultEnvironmentId, input.resources)
          return { ok: true, renamed, foldersUpdated: true }
        } catch (err) {
          if (signal?.aborted) throw createAbortError()
          const failure = readLocalRpcFailure(err)
          const invalidPaths = readStringArray(failure.details?.invalidPaths)
            ?? readStringArray(failure.details?.resources)
          return {
            ok: false,
            renamed,
            foldersUpdated: false,
            error: {
              code: failure.code,
              message: failure.message,
              ...(invalidPaths !== undefined ? { invalidPaths } : {}),
            },
          }
        }
      }
      return { ok: true, renamed, foldersUpdated }
    },
    async workspaceDelete(workspaceId, signal) {
      if (signal?.aborted) throw createAbortError()
      try {
        await workspaces.delete(workspaceId)
        if (signal?.aborted) throw createAbortError()
        return { ok: true, deleted: true }
      } catch (err) {
        if (signal?.aborted) throw createAbortError()
        const failure = readLocalRpcFailure(err)
        const activeSessions = failure.code === 'workspace/sessions-active'
          ? readActiveSessions(failure.details)
          : undefined
        return {
          ok: false,
          error: {
            code: failure.code,
            message: failure.message,
            ...(activeSessions !== undefined ? { activeSessions } : {}),
          },
        }
      }
    },
  }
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
