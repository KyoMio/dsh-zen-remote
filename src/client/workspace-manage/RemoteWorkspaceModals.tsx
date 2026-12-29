import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { FormEvent, ReactNode } from 'react'
import type { RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots'
import { ModalDialog } from '../a11y/ModalDialog.tsx'
import { clearZenToast, showZenToast } from '../notifications/toast-bus.ts'
import type { SessionId } from '../compat/types.ts'
import { abbreviateRemotePath } from '../../client-data/remote-path.ts'
import {
  pinVisibleRemoteWorkspace,
  unpinVisibleRemoteWorkspace,
} from '../../client-data/remote-workspace-visibility.ts'
import { getRemoteStatusStore, type RemoteStatusSnapshot, type RemoteStatusStore, type RemoteStatusView } from '../../client-data/remote-status.ts'
import { parseRemoteWorkspaceTitle } from '../../client-data/remote-workspace-sidebar.ts'
import {
  LOCAL_HOST_SENTINEL,
  OPEN_WORKSPACE_MANAGE_EVENT,
  WORKSPACE_HEADER_MENU_CLOSE_EVENT,
  WORKSPACE_HEADER_MENU_EVENT,
  addFolderToDraft,
  applyWorkspaceEditFailure,
  canManageRemoteServer,
  canManageViaGateway,
  computeEditDiff,
  createRemoteWorkspaceApi,
  createWorkspaceEditDraft,
  formatRemotePlatformLabel,
  listManageableRemoteServers,
  makePrimaryFolderInDraft,
  removeFolderFromDraft,
  setWorkspaceHeaderMenuOpen,
  type ActiveSessionSummary,
  type DirResource,
  type LocalWorkspaceApi,
  type ManageableRemoteServer,
  type RemoteWorkspaceApi,
  type WorkspaceEditDraft,
  type WorkspaceHeaderMenuAnchor,
  type WorkspaceManageRequest,
} from '../../client-data/workspace-manage.ts'
import {
  CompactRemoteDirectoryBrowser,
  type DirectoryBrowserDialogProps,
  type WorkspaceManageTranslator,
} from './CompactRemoteDirectoryBrowser.tsx'

export interface RemoteWorkspaceRowLike {
  readonly workspaceId: string
  readonly title: string
  readonly path?: string | undefined
  readonly defaultEnvironmentId?: string | undefined
}

export interface RemoteWorkspaceListSnapshotLike {
  readonly items: readonly RemoteWorkspaceRowLike[]
}

export interface RemoteEnvironmentLike {
  readonly environmentId: string
  readonly resources?: readonly { readonly kind: string; readonly path?: string }[] | undefined
}

export type UseWorkspacesHookLike = <S>(
  selector: (snapshot: RemoteWorkspaceListSnapshotLike) => S,
  equal?: (a: S, b: S) => boolean,
) => S

export type UseEnvironmentsHookLike = <S>(
  selector: (environments: readonly RemoteEnvironmentLike[]) => S,
  equal?: (a: S, b: S) => boolean,
) => S

type RenderFactorySlotFn = (
  name: string,
  props: DirectoryBrowserDialogProps,
  options?: { fallback?: ReactNode },
) => ReactNode

export interface RemoteWorkspaceModalsProps {
  readonly useWorkspaces: UseWorkspacesHookLike
  readonly useEnvironments: UseEnvironmentsHookLike
  readonly openSession: (sessionId: SessionId) => void
  readonly statusStore?: (Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'> & Partial<Pick<RemoteStatusStore, 'refresh' | 'getVerifiedSeq'>>) | undefined
  readonly renderFactorySlot?: RenderFactorySlot | RenderFactorySlotFn | undefined
  readonly t: WorkspaceManageTranslator
  readonly api?: RemoteWorkspaceApi | undefined
  readonly localApi?: LocalWorkspaceApi | undefined
  readonly viaGateway?: boolean | undefined
  readonly deleteFollowTimeoutMs?: number | undefined
  readonly initialRequest?: WorkspaceManageRequest | null | undefined
}

const EMPTY_STATUS_SNAPSHOT: RemoteStatusSnapshot = Object.freeze({ ready: false, view: undefined })
const DEFAULT_TOAST_MS = 4500
const DEFAULT_DELETE_FOLLOW_TIMEOUT_MS = 3000

function findEnvironmentById(
  environments: readonly RemoteEnvironmentLike[],
  envId: string | undefined,
): RemoteEnvironmentLike | undefined {
  if (envId === undefined || envId === '' || !Array.isArray(environments)) return undefined
  return environments.find((env) => env.environmentId === envId)
}

function extractEnvironmentDirResources(
  environment: RemoteEnvironmentLike | undefined,
): DirResource[] | null {
  const resources = environment?.resources
  if (!Array.isArray(resources)) return null
  const dirs: DirResource[] = []
  const seen = new Set<string>()
  for (const item of resources) {
    if (item.kind !== 'dir' || typeof item.path !== 'string' || item.path === '') continue
    if (seen.has(item.path)) continue
    seen.add(item.path)
    dirs.push({ kind: 'dir', path: item.path })
  }
  return dirs.length > 0 ? dirs : null
}

function extractFallbackDirResources(workspace: RemoteWorkspaceRowLike): DirResource[] {
  if (typeof workspace.path === 'string' && workspace.path !== '') {
    return [{ kind: 'dir', path: workspace.path }]
  }
  return []
}

function formatHostBadge(server: ManageableRemoteServer): string {
  const name = server.serverName || server.serverId
  const platform = formatRemotePlatformLabel(server.hostPlatform)
  return platform !== '' ? `${name} · ${platform}` : name
}

function computeHeaderMenuPosition(
  anchor: WorkspaceHeaderMenuAnchor,
  itemCount: number,
  hasHeader: boolean,
): { top: number; left: number } {
  const vw = typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth > 0
    ? window.innerWidth
    : 1024
  const vh = typeof window !== 'undefined' && typeof window.innerHeight === 'number' && window.innerHeight > 0
    ? window.innerHeight
    : 768
  const estimatedWidth = 300
  const estimatedHeight = (hasHeader ? 28 : 0) + Math.max(1, itemCount) * 40 + 12
  const maxLeft = Math.max(8, vw - estimatedWidth - 8)
  const maxTop = Math.max(8, vh - estimatedHeight - 8)
  const left = Math.min(Math.max(8, anchor.left), maxLeft)
  const topBelow = anchor.bottom + 4
  const top = topBelow <= maxTop
    ? Math.max(8, topBelow)
    : Math.max(8, Math.min(anchor.top - estimatedHeight - 4, maxTop))
  return { top, left }
}

function initialServerSelection(req: WorkspaceManageRequest | null): string {
  if (req === null) return ''
  if (req.mode === 'create' && req.target === 'local') return LOCAL_HOST_SENTINEL
  return req.serverId ?? ''
}

function readErrorText(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message !== '') return err.message
  return fallback
}

type DeletePhase = 'confirm' | 'deleting' | 'awaiting-follow-remove'

export function RemoteWorkspaceModals({
  useWorkspaces,
  useEnvironments,
  openSession,
  statusStore,
  renderFactorySlot,
  t,
  api,
  localApi,
  viaGateway = false,
  deleteFollowTimeoutMs = DEFAULT_DELETE_FOLLOW_TIMEOUT_MS,
  initialRequest = null,
}: RemoteWorkspaceModalsProps): ReactNode {
  const headingId = useId()
  const hostSelectId = useId()
  const nameInputId = useId()

  const apiRef = useRef<RemoteWorkspaceApi | undefined>(api)
  if (api !== undefined) {
    apiRef.current = api
  }
  const getApi = useCallback((): RemoteWorkspaceApi => {
    if (apiRef.current === undefined) {
      apiRef.current = createRemoteWorkspaceApi()
    }
    return apiRef.current
  }, [])

  const localApiRef = useRef<LocalWorkspaceApi | undefined>(localApi)
  localApiRef.current = localApi

  const [request, setRequest] = useState<WorkspaceManageRequest | null>(initialRequest)
  const [headerMenuAnchor, setHeaderMenuAnchor] = useState<WorkspaceHeaderMenuAnchor | null>(null)
  const [selectedServerId, setSelectedServerId] = useState<string>(() => initialServerSelection(initialRequest))
  const [localHostHome, setLocalHostHome] = useState<string | undefined>(undefined)
  const [selectedPath, setSelectedPath] = useState('')
  const [createTitle, setCreateTitle] = useState('')
  const [editDraft, setEditDraft] = useState<WorkspaceEditDraft | null>(null)
  const [foldersDirty, setFoldersDirty] = useState(false)
  const [pendingCheckPaths, setPendingCheckPaths] = useState<readonly string[]>([])
  const [initialPrimaryCheckSettled, setInitialPrimaryCheckSettled] = useState(false)
  const initialPrimaryCheckSettledRef = useRef(initialPrimaryCheckSettled)
  initialPrimaryCheckSettledRef.current = initialPrimaryCheckSettled
  const checkingFolders = pendingCheckPaths.length > 0
  const [dirBrowserOpen, setDirBrowserOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [deletePhase, setDeletePhase] = useState<DeletePhase>('confirm')
  const [activeSessions, setActiveSessions] = useState<readonly ActiveSessionSummary[]>([])
  const [capabilityDropped, setCapabilityDropped] = useState(false)
  const [localRefreshState, setLocalRefreshState] = useState<'idle' | 'loading' | 'ready' | 'failed'>(() => (
    viaGateway && initialRequest !== null ? 'loading' : 'idle'
  ))
  const [toastState, setToastState] = useState<{ readonly message: string; readonly seq: number } | null>(null)

  const headerMenuRef = useRef<HTMLDivElement | null>(null)
  const headerMenuAnchorRef = useRef<WorkspaceHeaderMenuAnchor | null>(headerMenuAnchor)
  headerMenuAnchorRef.current = headerMenuAnchor
  const requestSeqRef = useRef(0)
  const localFreshSeqRef = useRef(0)
  const actionSeqRef = useRef(0)
  const actionAbortRef = useRef<AbortController | null>(null)
  const checkSeqRef = useRef(0)
  const checkAbortRef = useRef<AbortController | null>(null)
  const mkdirAbortRef = useRef<AbortController | null>(null)
  const pinnedCreateServerRef = useRef<string>(initialRequest?.mode === 'create' ? initialServerSelection(initialRequest) : '')
  const sawWorkspaceSeqRef = useRef(-1)
  const editSeededSeqRef = useRef(-1)
  const foldersHydratedSeqRef = useRef(-1)
  const initialCheckDoneSeqRef = useRef(-1)
  const wasManageableRef = useRef(false)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const deleteFollowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const restoreFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const requestRef = useRef<WorkspaceManageRequest | null>(request)
  requestRef.current = request
  const editDraftRef = useRef<WorkspaceEditDraft | null>(editDraft)
  editDraftRef.current = editDraft
  const returnFocusToHeaderTriggerRef = useRef(false)
  const refreshKeyRef = useRef<{
    viaGateway: boolean
    request: WorkspaceManageRequest | null
    anchor: WorkspaceHeaderMenuAnchor | null
    store: (Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'> & Partial<Pick<RemoteStatusStore, 'refresh' | 'getVerifiedSeq'>>) | undefined
    view: RemoteStatusView | undefined
    verifiedSeq: number | undefined
  } | null>(null)

  const focusHeaderTrigger = useCallback((): void => {
    const trigger = typeof document !== 'undefined'
      ? (document.querySelector?.('[data-zen-remote="remote-ws-add-btn"]') as { focus?: () => void } | null | undefined)
      : null
    if (typeof trigger?.focus === 'function') trigger.focus()
  }, [])

  const clearToastTimer = useCallback((): void => {
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current)
      toastTimerRef.current = null
    }
  }, [])

  const showToast = useCallback((message: string): void => {
    clearToastTimer()
    setToastState((prev) => ({ message, seq: (prev?.seq ?? 0) + 1 }))
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null
      setToastState(null)
    }, DEFAULT_TOAST_MS)
  }, [clearToastTimer])

  useEffect(() => {
    if (toastState === null || toastState.message === '') {
      clearZenToast('ws-manage-toast')
      return
    }
    return showZenToast({
      message: toastState.message,
      tone: 'caution',
      source: 'ws-manage-toast',
      durationMs: DEFAULT_TOAST_MS,
    })
  }, [toastState])

  const clearDeleteFollowTimer = useCallback((): void => {
    if (deleteFollowTimerRef.current !== null) {
      clearTimeout(deleteFollowTimerRef.current)
      deleteFollowTimerRef.current = null
    }
  }, [])

  const abortInFlightNetwork = useCallback((): void => {
    actionSeqRef.current += 1
    actionAbortRef.current?.abort()
    actionAbortRef.current = null
    checkSeqRef.current += 1
    checkAbortRef.current?.abort()
    checkAbortRef.current = null
    mkdirAbortRef.current?.abort()
    mkdirAbortRef.current = null
  }, [])

  const closeModal = useCallback((): void => {
    const shouldRestoreHeaderFocus = returnFocusToHeaderTriggerRef.current
    returnFocusToHeaderTriggerRef.current = false
    requestSeqRef.current += 1
    localFreshSeqRef.current += 1
    abortInFlightNetwork()
    clearDeleteFollowTimer()
    pinnedCreateServerRef.current = ''
    sawWorkspaceSeqRef.current = -1
    editSeededSeqRef.current = -1
    foldersHydratedSeqRef.current = -1
    initialCheckDoneSeqRef.current = -1
    wasManageableRef.current = false
    setRequest(null)
    setLocalHostHome(undefined)
    setDirBrowserOpen(false)
    setSubmitting(false)
    setPendingCheckPaths([])
    initialPrimaryCheckSettledRef.current = false
    setInitialPrimaryCheckSettled(false)
    setErrorMessage(null)
    setDeletePhase('confirm')
    setActiveSessions([])
    setCapabilityDropped(false)
    setLocalRefreshState('idle')
    setEditDraft(null)
    setFoldersDirty(false)
    if (shouldRestoreHeaderFocus) {
      const restore = (): void => {
        if (typeof document === 'undefined') return
        const activeEl = document.activeElement as { isConnected?: boolean } | null | undefined
        if (activeEl == null || activeEl === document.body || activeEl.isConnected === false) {
          focusHeaderTrigger()
        }
      }
      if (typeof queueMicrotask === 'function') queueMicrotask(restore)
      else {
        if (restoreFocusTimerRef.current !== null) clearTimeout(restoreFocusTimerRef.current)
        restoreFocusTimerRef.current = setTimeout(() => {
          restoreFocusTimerRef.current = null
          restore()
        }, 0)
      }
    }
  }, [abortInFlightNetwork, clearDeleteFollowTimer, focusHeaderTrigger])

  const closeHeaderMenu = useCallback((): void => {
    headerMenuAnchorRef.current = null
    setHeaderMenuAnchor(null)
    setWorkspaceHeaderMenuOpen(false)
  }, [])

  const openRequest = useCallback((nextReq: WorkspaceManageRequest): void => {
    const seededServer = initialServerSelection(nextReq)
    returnFocusToHeaderTriggerRef.current = false
    closeHeaderMenu()
    requestSeqRef.current += 1
    localFreshSeqRef.current += 1
    abortInFlightNetwork()
    clearDeleteFollowTimer()
    pinnedCreateServerRef.current = nextReq.mode === 'create' ? seededServer : ''
    sawWorkspaceSeqRef.current = -1
    editSeededSeqRef.current = -1
    foldersHydratedSeqRef.current = -1
    initialCheckDoneSeqRef.current = -1
    wasManageableRef.current = false
    setRequest(nextReq)
    setSelectedServerId(seededServer)
    setLocalHostHome(undefined)
    setSelectedPath('')
    setCreateTitle('')
    setEditDraft(null)
    setFoldersDirty(false)
    setPendingCheckPaths([])
    initialPrimaryCheckSettledRef.current = false
    setInitialPrimaryCheckSettled(false)
    setDirBrowserOpen(false)
    setSubmitting(false)
    setErrorMessage(null)
    setDeletePhase('confirm')
    setActiveSessions([])
    setCapabilityDropped(false)
    setLocalRefreshState(viaGateway ? 'loading' : 'idle')
  }, [abortInFlightNetwork, clearDeleteFollowTimer, closeHeaderMenu, viaGateway])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    const onToggleHeaderMenu = (event: Event): void => {
      const detail = (event as CustomEvent<WorkspaceHeaderMenuAnchor | undefined>).detail
      if (detail === undefined || detail === null || typeof detail !== 'object') return
      if (requestRef.current !== null) return
      if (headerMenuAnchorRef.current !== null) {
        closeHeaderMenu()
        return
      }
      const anchor: WorkspaceHeaderMenuAnchor = {
        left: typeof detail.left === 'number' && Number.isFinite(detail.left) ? detail.left : 0,
        top: typeof detail.top === 'number' && Number.isFinite(detail.top) ? detail.top : 0,
        right: typeof detail.right === 'number' && Number.isFinite(detail.right) ? detail.right : 0,
        bottom: typeof detail.bottom === 'number' && Number.isFinite(detail.bottom) ? detail.bottom : 0,
      }
      headerMenuAnchorRef.current = anchor
      setHeaderMenuAnchor(anchor)
      if (viaGateway) {
        setLocalRefreshState('loading')
      }
    }
    const onCloseHeaderMenu = (): void => {
      closeHeaderMenu()
    }
    window.addEventListener(WORKSPACE_HEADER_MENU_EVENT, onToggleHeaderMenu)
    window.addEventListener(WORKSPACE_HEADER_MENU_CLOSE_EVENT, onCloseHeaderMenu)
    return () => {
      window.removeEventListener(WORKSPACE_HEADER_MENU_EVENT, onToggleHeaderMenu)
      window.removeEventListener(WORKSPACE_HEADER_MENU_CLOSE_EVENT, onCloseHeaderMenu)
      setWorkspaceHeaderMenuOpen(false)
    }
  }, [closeHeaderMenu, viaGateway])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    const onOpen = (event: Event): void => {
      const detail = (event as CustomEvent<WorkspaceManageRequest | undefined>).detail
      if (detail === undefined || detail === null || typeof detail !== 'object') return
      if (detail.mode === 'create') {
        const target = detail.target === 'local' || detail.target === 'remote' ? detail.target : undefined
        openRequest({
          mode: 'create',
          ...(target !== undefined ? { target } : {}),
          ...(typeof detail.serverId === 'string' && detail.serverId !== '' ? { serverId: detail.serverId } : {}),
          ...(detail.allowLocal === true ? { allowLocal: true } : {}),
        })
        return
      }
      if (detail.mode === 'edit' || detail.mode === 'delete') {
        if (detail.target === 'local' && typeof detail.workspaceId === 'string' && detail.workspaceId !== '') {
          openRequest({ mode: detail.mode, target: 'local', workspaceId: detail.workspaceId })
          return
        }
        if (
          typeof detail.workspaceId === 'string'
          && detail.workspaceId !== ''
          && typeof detail.serverId === 'string'
          && detail.serverId !== ''
        ) {
          openRequest({
            mode: detail.mode,
            ...(detail.target === 'remote' ? { target: 'remote' as const } : {}),
            workspaceId: detail.workspaceId,
            serverId: detail.serverId,
          })
        }
      }
    }
    window.addEventListener(OPEN_WORKSPACE_MANAGE_EVENT, onOpen)
    return () => {
      window.removeEventListener(OPEN_WORKSPACE_MANAGE_EVENT, onOpen)
    }
  }, [openRequest])

  useEffect(() => () => {
    abortInFlightNetwork()
    clearDeleteFollowTimer()
    clearToastTimer()
    if (restoreFocusTimerRef.current !== null) {
      clearTimeout(restoreFocusTimerRef.current)
      restoreFocusTimerRef.current = null
    }
  }, [abortInFlightNetwork, clearDeleteFollowTimer, clearToastTimer])

  const isHeaderMenuOpen = headerMenuAnchor !== null
  const isLocalSelected = request !== null && (
    request.mode === 'create'
      ? selectedServerId === LOCAL_HOST_SENTINEL
      : request.target === 'local'
  )
  const requiresStatusReady = request !== null && (!isLocalSelected || viaGateway)
  const needsStatusStore = isHeaderMenuOpen || (request !== null && (
    requiresStatusReady || (request.mode === 'create' && request.allowLocal === true)
  ))
  const activeStore = needsStatusStore ? (statusStore ?? getRemoteStatusStore()) : undefined
  const subscribeStatus = useCallback(
    (listener: () => void) => (activeStore !== undefined ? activeStore.subscribe(listener) : () => {}),
    [activeStore],
  )
  const getStatusSnapshot = useCallback(
    () => (activeStore !== undefined ? activeStore.getSnapshot() : EMPTY_STATUS_SNAPSHOT),
    [activeStore],
  )
  const statusSnap = useSyncExternalStore(subscribeStatus, getStatusSnapshot, () => EMPTY_STATUS_SNAPSHOT)

  const targetWorkspaceId = request !== null && request.mode !== 'create' ? request.workspaceId : undefined
  const workspace = useWorkspaces(
    (snap) => (targetWorkspaceId !== undefined
      ? snap.items.find((item) => item.workspaceId === targetWorkspaceId)
      : undefined),
  )
  const environment = useEnvironments(
    (envs) => findEnvironmentById(envs, workspace?.defaultEnvironmentId),
  )

  useEffect(() => {
    const seq = ++localFreshSeqRef.current
    if (!viaGateway || (request === null && !isHeaderMenuOpen)) {
      setLocalRefreshState('idle')
      return
    }
    setLocalRefreshState('loading')
    const refreshFn = activeStore !== undefined && typeof activeStore.refresh === 'function'
      ? activeStore.refresh.bind(activeStore)
      : undefined
    if (refreshFn === undefined) {
      setLocalRefreshState('failed')
      return
    }
    void refreshFn().then(
      (ok) => {
        if (seq !== localFreshSeqRef.current) return
        setLocalRefreshState(ok ? 'ready' : 'failed')
      },
      () => {
        if (seq !== localFreshSeqRef.current) return
        setLocalRefreshState('failed')
      },
    )
  }, [viaGateway, request, headerMenuAnchor, activeStore])

  const currentVerifiedSeq = typeof activeStore?.getVerifiedSeq === 'function'
    ? activeStore.getVerifiedSeq()
    : undefined
  if (viaGateway && (request !== null || isHeaderMenuOpen)) {
    const prev = refreshKeyRef.current
    if (
      prev === null
      || !prev.viaGateway
      || prev.request !== request
      || prev.anchor !== headerMenuAnchor
      || prev.store !== activeStore
    ) {
      refreshKeyRef.current = {
        viaGateway,
        request,
        anchor: headerMenuAnchor,
        store: activeStore,
        view: activeStore?.getSnapshot().view,
        verifiedSeq: currentVerifiedSeq,
      }
    }
  } else {
    refreshKeyRef.current = null
  }
  const openedView = refreshKeyRef.current?.view
  const openedVerifiedSeq = refreshKeyRef.current?.verifiedSeq
  const verifiedSeqAdvanced = openedVerifiedSeq !== undefined
    && currentVerifiedSeq !== undefined
    && currentVerifiedSeq > openedVerifiedSeq
  const refreshedByNewerSnapshot = viaGateway
    && statusSnap.ready
    && statusSnap.stale !== true
    && statusSnap.view !== undefined
    && (verifiedSeqAdvanced || statusSnap.view !== openedView)
  const localStatusFresh = localRefreshState === 'ready' || refreshedByNewerSnapshot
  const localStatusSettled = localRefreshState === 'ready'
    || localRefreshState === 'failed'
    || refreshedByNewerSnapshot
    || statusSnap.stale === true
  const gatewayAllowsManage = canManageViaGateway(statusSnap.view, {
    viaGateway,
    statusFresh: localStatusFresh,
    stale: statusSnap.stale,
  }) && (!viaGateway || statusSnap.ready)
  const effectiveReady = !requiresStatusReady
    ? true
    : viaGateway
      ? (localStatusSettled && (localRefreshState === 'failed' || statusSnap.stale === true || statusSnap.ready))
      : statusSnap.ready
  const manageableServers = gatewayAllowsManage ? listManageableRemoteServers(statusSnap.view) : []
  const headerMenuItemsKey = manageableServers.map((s) => s.serverId).join(',')
  const headerMenuSingle = manageableServers.length === 1
  const firstManageableId = manageableServers[0]?.serverId ?? ''
  const effectiveServerId = request === null
    ? ''
    : request.mode === 'create'
      ? selectedServerId
      : (request.serverId ?? '')
  const activeServer = isLocalSelected ? undefined : manageableServers.find((entry) => entry.serverId === effectiveServerId)
  const localCapabilityActive = localApi !== undefined && gatewayAllowsManage
  const canBrowse = isLocalSelected ? localApi !== undefined : activeServer?.canBrowse === true
  const targetCanManage = isLocalSelected
    ? localCapabilityActive
    : (gatewayAllowsManage && statusSnap.ready && effectiveServerId !== '' && canManageRemoteServer(statusSnap.view, effectiveServerId))
  const headerMenuVisible = request === null && isHeaderMenuOpen && gatewayAllowsManage && manageableServers.length > 0
  const canInteractWithServer = effectiveReady
    && targetCanManage
    && !capabilityDropped
    && (isLocalSelected ? localApi !== undefined : activeServer !== undefined)
  const envDirs = useMemo(() => extractEnvironmentDirResources(environment), [environment])
  const hasCompleteEnvironmentFolders = envDirs !== null && (!isLocalSelected || localApi?.canEditFolders !== false)
  const canInteractWithServerRef = useRef(canInteractWithServer)
  canInteractWithServerRef.current = canInteractWithServer
  const hasCompleteEnvironmentFoldersRef = useRef(hasCompleteEnvironmentFolders)
  hasCompleteEnvironmentFoldersRef.current = hasCompleteEnvironmentFolders

  const runCheckResources = useCallback((
    target: 'local' | 'remote',
    serverId: string,
    workspaceId: string,
    resources: readonly DirResource[],
    expectedRequestSeq: number,
    preserveUnavailablePaths?: readonly string[],
  ): void => {
    if (resources.length === 0) return
    if (target === 'local' && localApiRef.current === undefined) return
    const checkSeq = ++checkSeqRef.current
    checkAbortRef.current?.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    checkAbortRef.current = controller
    setPendingCheckPaths(resources.map((resource) => resource.path))
    const settleInitialPrimary = (): void => {
      const currentDraft = editDraftRef.current
      if (currentDraft === null) return
      const baselinePrimary = currentDraft.baselineFolders[0]?.path
      const currentPrimary = currentDraft.folders[0]?.path
      const baselineChecked = baselinePrimary !== undefined && resources.some((resource) => resource.path === baselinePrimary)
      const currentDraftChecked = currentPrimary !== undefined
        && currentDraft.folders.every((folder) => resources.some((resource) => resource.path === folder.path))
      if (baselineChecked || currentDraftChecked) {
        initialPrimaryCheckSettledRef.current = true
        setInitialPrimaryCheckSettled(true)
      }
    }
    const pending = target === 'local'
      ? localApiRef.current!.workspaceCheckResources(resources, controller?.signal)
      : getApi().workspaceCheckResources(serverId, workspaceId, resources, controller?.signal)
    void pending.then(
      (res) => {
        if (
          checkSeq !== checkSeqRef.current
          || expectedRequestSeq !== requestSeqRef.current
          || controller?.signal.aborted
        ) {
          return
        }
        setPendingCheckPaths([])
        settleInitialPrimary()
        if (!res.ok) return
        const nextUnavailable = res.unavailable
        const preserveSet = preserveUnavailablePaths !== undefined && preserveUnavailablePaths.length > 0
          ? new Set(preserveUnavailablePaths)
          : null
        setEditDraft((prev) => {
          if (prev === null) return prev
          const merged = new Set(prev.unavailablePaths)
          for (const path of resources) {
            if (preserveSet?.has(path.path)) continue
            merged.delete(path.path)
          }
          for (const path of nextUnavailable) merged.add(path)
          return {
            ...prev,
            unavailablePaths: [...merged],
          }
        })
      },
      () => {
        if (
          checkSeq !== checkSeqRef.current
          || expectedRequestSeq !== requestSeqRef.current
          || controller?.signal.aborted
        ) {
          return
        }
        setPendingCheckPaths([])
        settleInitialPrimary()
      },
    )
  }, [getApi])

  useEffect(() => {
    setWorkspaceHeaderMenuOpen(headerMenuVisible)
  }, [headerMenuVisible])

  useEffect(() => {
    if (!isHeaderMenuOpen) return
    if (viaGateway && !localStatusSettled) return
    if (!gatewayAllowsManage || manageableServers.length === 0) {
      closeHeaderMenu()
    }
  }, [isHeaderMenuOpen, viaGateway, localStatusSettled, gatewayAllowsManage, manageableServers.length, closeHeaderMenu])

  useEffect(() => {
    if (!headerMenuVisible) return
    let cancelled = false
    const focusFirst = (): void => {
      if (cancelled) return
      const menu = headerMenuRef.current as {
        contains?: (n: unknown) => boolean
        querySelector?: (sel: string) => Element | null
      } | null
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null
      if (menu !== null && activeEl !== null && typeof menu.contains === 'function' && menu.contains(activeEl)) {
        return
      }
      const first = menu?.querySelector?.('[role="menuitem"]') as { focus?: () => void } | null | undefined
      if (typeof first?.focus === 'function') first.focus()
    }
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined
    if (typeof queueMicrotask === 'function') queueMicrotask(focusFirst)
    else fallbackTimer = setTimeout(focusFirst, 0)
    return () => {
      cancelled = true
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer)
    }
  }, [headerMenuVisible, headerMenuItemsKey, headerMenuSingle])

  useEffect(() => {
    if (!isHeaderMenuOpen) return
    const containsMenu = (target: unknown): boolean => {
      const node = headerMenuRef.current as { contains?: (n: unknown) => boolean } | null
      return node !== null && target !== null && typeof node.contains === 'function' && node.contains(target)
    }
    const onPointerDown = (event: Event): void => {
      const target = event.target as { closest?: (sel: string) => Element | null } | null
      if (containsMenu(target)) return
      if (target !== null && typeof target.closest === 'function' && target.closest('[data-zen-remote="remote-ws-add-btn"]') !== null) {
        return
      }
      closeHeaderMenu()
    }
    const onScroll = (event: Event): void => {
      if (containsMenu(event.target)) return
      closeHeaderMenu()
    }
    const onResize = (): void => {
      closeHeaderMenu()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Tab') {
        closeHeaderMenu()
        return
      }
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      closeHeaderMenu()
      focusHeaderTrigger()
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('pointerdown', onPointerDown, true)
      document.addEventListener('scroll', onScroll, true)
      document.addEventListener('keydown', onKeyDown, true)
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', onResize)
    }
    return () => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('pointerdown', onPointerDown, true)
        document.removeEventListener('scroll', onScroll, true)
        document.removeEventListener('keydown', onKeyDown, true)
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', onResize)
      }
    }
  }, [isHeaderMenuOpen, closeHeaderMenu, focusHeaderTrigger])

  useEffect(() => {
    if (request === null || request.mode !== 'create') return
    if (!effectiveReady) return
    if (selectedServerId === '' && pinnedCreateServerRef.current === '') {
      if (request.allowLocal === true && localCapabilityActive) {
        pinnedCreateServerRef.current = LOCAL_HOST_SENTINEL
        setSelectedServerId(LOCAL_HOST_SENTINEL)
        return
      }
      if (firstManageableId !== '') {
        pinnedCreateServerRef.current = firstManageableId
        setSelectedServerId(firstManageableId)
      }
    }
  }, [request, effectiveReady, selectedServerId, localCapabilityActive, firstManageableId])

  useEffect(() => {
    if (request === null) return
    if (!effectiveReady) return
    if (targetCanManage) {
      wasManageableRef.current = true
      setCapabilityDropped(false)
      return
    }
    if (wasManageableRef.current) {
      wasManageableRef.current = false
      abortInFlightNetwork()
      setDeletePhase((prev) => (prev === 'deleting' ? 'confirm' : prev))
      setSubmitting(false)
      setPendingCheckPaths([])
      if (!initialPrimaryCheckSettledRef.current) {
        initialCheckDoneSeqRef.current = -1
      }
      setDirBrowserOpen(false)
      setCapabilityDropped(true)
    }
  }, [request, effectiveReady, targetCanManage, abortInFlightNetwork])

  useEffect(() => {
    if (request === null || request.mode !== 'edit') return
    const reqSeq = requestSeqRef.current
    if (workspace !== undefined) {
      sawWorkspaceSeqRef.current = reqSeq
      let justSeededOrHydrated = false
      if (editSeededSeqRef.current !== reqSeq) {
        editSeededSeqRef.current = reqSeq
        const cleanTitle = isLocalSelected
          ? workspace.title
          : (parseRemoteWorkspaceTitle(workspace.title, activeServer?.serverName).workspaceName || workspace.title)
        const initialDirs = envDirs ?? extractFallbackDirResources(workspace)
        setEditDraft(createWorkspaceEditDraft(cleanTitle, initialDirs))
        if (envDirs !== null) {
          foldersHydratedSeqRef.current = reqSeq
          justSeededOrHydrated = true
        }
      } else if (envDirs !== null && foldersHydratedSeqRef.current !== reqSeq && !foldersDirty) {
        foldersHydratedSeqRef.current = reqSeq
        justSeededOrHydrated = true
        const hydrated = envDirs.map((folder) => ({ kind: 'dir' as const, path: folder.path }))
        setEditDraft((prev) => (prev === null ? prev : {
          ...prev,
          baselineFolders: hydrated,
          folders: hydrated,
        }))
      }
      if (
        targetCanManage
        && envDirs !== null
        && foldersHydratedSeqRef.current === reqSeq
        && initialCheckDoneSeqRef.current !== reqSeq
      ) {
        const dirsToCheck = !justSeededOrHydrated && editDraftRef.current !== null && editDraftRef.current.folders.length > 0
          ? editDraftRef.current.folders
          : envDirs
        if (dirsToCheck.length > 0) {
          initialCheckDoneSeqRef.current = reqSeq
          if (isLocalSelected && localApiRef.current === undefined) {
            initialPrimaryCheckSettledRef.current = true
            setInitialPrimaryCheckSettled(true)
          } else {
            runCheckResources(isLocalSelected ? 'local' : 'remote', request.serverId ?? '', request.workspaceId, dirsToCheck, reqSeq)
          }
        }
      }
      return
    }
    if (sawWorkspaceSeqRef.current === reqSeq) {
      closeModal()
      showToast(t(isLocalSelected ? 'wsManage.localWorkspaceRemovedNotice' : 'wsManage.workspaceRemovedNotice'))
    }
  }, [request, workspace, envDirs, foldersDirty, isLocalSelected, activeServer?.serverName, targetCanManage, runCheckResources, closeModal, showToast, t])

  const requestMode = request?.mode
  const workspacePresent = workspace !== undefined
  useEffect(() => {
    if (requestMode !== 'delete' || deletePhase !== 'awaiting-follow-remove') return
    if (!workspacePresent) {
      closeModal()
      return
    }
    if (deleteFollowTimerRef.current === null) {
      deleteFollowTimerRef.current = setTimeout(() => {
        deleteFollowTimerRef.current = null
        closeModal()
      }, deleteFollowTimeoutMs)
    }
    return () => {
      clearDeleteFollowTimer()
    }
  }, [requestMode, deletePhase, workspacePresent, deleteFollowTimeoutMs, closeModal, clearDeleteFollowTimer])

  const listDirectory = useCallback(
    (path: string | undefined, signal?: AbortSignal) => {
      if (isLocalSelected) {
        const local = localApiRef.current
        if (local === undefined) return Promise.reject(new Error('Local directory API unavailable'))
        const reqSeq = requestSeqRef.current
        return local.fsList(path, signal).then((listing) => {
          if (reqSeq === requestSeqRef.current && !signal?.aborted && listing.home !== '') {
            setLocalHostHome(listing.home)
          }
          return listing
        })
      }
      return getApi().fsList(
        effectiveServerId,
        { ...(path !== undefined ? { path } : {}), includeHidden: true },
        signal,
      )
    },
    [getApi, effectiveServerId, isLocalSelected],
  )

  const createDirectoryFn = useCallback(
    (parentPath: string, name: string): Promise<string> => {
      mkdirAbortRef.current?.abort()
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      mkdirAbortRef.current = controller
      const pending = isLocalSelected
        ? (localApiRef.current !== undefined
            ? localApiRef.current.fsMkdir(parentPath, name, controller?.signal)
            : Promise.reject(new Error('Local directory API unavailable')))
        : getApi().fsMkdir(
            effectiveServerId,
            { path: parentPath, name },
            controller?.signal,
          )
      return pending.finally(() => {
        if (mkdirAbortRef.current === controller) {
          mkdirAbortRef.current = null
        }
      })
    },
    [getApi, effectiveServerId, isLocalSelected],
  )

  const handleDirectoryPicked = useCallback((pickedPath: string): void => {
    setDirBrowserOpen(false)
    const curReq = requestRef.current
    if (curReq === null) return
    if (curReq.mode === 'create') {
      setSelectedPath(pickedPath)
      return
    }
    const curDraft = editDraftRef.current
    if (curReq.mode === 'edit' && curDraft !== null && hasCompleteEnvironmentFoldersRef.current) {
      const next = addFolderToDraft(curDraft, pickedPath)
      setEditDraft(next)
      if (next !== curDraft) {
        setFoldersDirty(true)
        if (canInteractWithServerRef.current) {
          runCheckResources(
            curReq.target === 'local' ? 'local' : 'remote',
            curReq.serverId ?? '',
            curReq.workspaceId,
            next.folders,
            requestSeqRef.current,
          )
        }
      }
    }
  }, [runCheckResources])

  const handleDirBrowserClose = useCallback((): void => {
    setDirBrowserOpen(false)
  }, [])

  const handleHeaderMenuKeyDown = (event: {
    key: string
    preventDefault: () => void
    stopPropagation: () => void
  }): void => {
    if (event.key === 'Tab') {
      closeHeaderMenu()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeHeaderMenu()
      focusHeaderTrigger()
      return
    }
    if (
      event.key !== 'ArrowDown'
      && event.key !== 'ArrowUp'
      && event.key !== 'Home'
      && event.key !== 'End'
    ) {
      return
    }
    const nodes = headerMenuRef.current?.querySelectorAll?.('[role="menuitem"]')
    const items = nodes !== undefined ? Array.from(nodes) as Array<{ focus?: () => void }> : []
    if (items.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null
    const currentIdx = activeEl !== null ? items.indexOf(activeEl as { focus?: () => void }) : -1
    let nextIdx = 0
    if (event.key === 'Home') nextIdx = 0
    else if (event.key === 'End') nextIdx = items.length - 1
    else if (event.key === 'ArrowDown') nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length
    else nextIdx = currentIdx <= 0 ? items.length - 1 : currentIdx - 1
    const nextItem = items[nextIdx]
    if (typeof nextItem?.focus === 'function') nextItem.focus()
  }

  const openFromHeaderMenu = (serverId: string): void => {
    focusHeaderTrigger()
    closeHeaderMenu()
    openRequest({ mode: 'create', serverId })
    returnFocusToHeaderTriggerRef.current = true
  }

  const headerMenuNode = headerMenuVisible && headerMenuAnchor !== null ? (() => {
    const hasHeader = manageableServers.length >= 2
    const pos = computeHeaderMenuPosition(headerMenuAnchor, manageableServers.length, hasHeader)
    return (
      <div
        ref={headerMenuRef}
        id="zr-remote-ws-add-menu"
        role="menu"
        data-zen-remote="remote-ws-add-menu"
        aria-label={t('wsManage.addMenuTrigger')}
        style={{ position: 'fixed', top: `${pos.top}px`, left: `${pos.left}px` }}
        onKeyDown={handleHeaderMenuKeyDown}
      >
        {manageableServers.length === 1 ? (() => {
          const singleServer = manageableServers[0]!
          return (
            <button
              type="button"
              role="menuitem"
              className="zr-ws-addMenuItem"
              onClick={() => openFromHeaderMenu(singleServer.serverId)}
            >
              <span className="zr-ws-addMenuTitle">{t('wsManage.addRemoteWorkspace')}</span>
              <span className="zr-ws-addMenuMeta">{formatHostBadge(singleServer)}</span>
            </button>
          )
        })() : (
          <>
            <div className="zr-ws-addMenuHeader" role="presentation">{t('wsManage.addRemoteWorkspace')}</div>
            {manageableServers.map((srv) => {
              const platform = formatRemotePlatformLabel(srv.hostPlatform)
              return (
                <button
                  key={srv.serverId}
                  type="button"
                  role="menuitem"
                  className="zr-ws-addMenuItem"
                  onClick={() => openFromHeaderMenu(srv.serverId)}
                >
                  <span className="zr-ws-addMenuTitle">{srv.serverName || srv.serverId}</span>
                  {platform !== '' ? <span className="zr-ws-addMenuMeta">{platform}</span> : null}
                </button>
              )
            })}
          </>
        )}
      </div>
    )
  })() : null

  if (request === null) {
    return headerMenuNode
  }

  const controlsLocked = submitting
    || deletePhase === 'deleting'
    || deletePhase === 'awaiting-follow-remove'
  const modalCloseDisabled = controlsLocked && !capabilityDropped

  const handleServerSwitch = (nextServerId: string): void => {
    if (nextServerId === effectiveServerId) return
    abortInFlightNetwork()
    pinnedCreateServerRef.current = nextServerId
    setSelectedServerId(nextServerId)
    setLocalHostHome(undefined)
    setSelectedPath('')
    setCreateTitle('')
    setErrorMessage(null)
    setDirBrowserOpen(false)
    setCapabilityDropped(false)
    wasManageableRef.current = nextServerId === LOCAL_HOST_SENTINEL
      ? localCapabilityActive
      : (gatewayAllowsManage && canManageRemoteServer(statusSnap.view, nextServerId))
  }

  const handleCreateSubmit = (event: FormEvent): void => {
    event.preventDefault()
    if (request.mode !== 'create' || !canInteractWithServer || selectedPath === '' || controlsLocked) return
    const reqSeq = requestSeqRef.current
    const actionSeq = ++actionSeqRef.current
    actionAbortRef.current?.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    actionAbortRef.current = controller
    setSubmitting(true)
    setErrorMessage(null)
    const trimmedTitle = createTitle.trim()
    const payload = {
      path: selectedPath,
      ...(trimmedTitle !== '' ? { title: trimmedTitle } : {}),
    }
    const pending = isLocalSelected
      ? localApiRef.current!.workspaceCreate(payload, controller?.signal)
      : getApi().workspaceCreate(effectiveServerId, payload, controller?.signal)
    void pending.then(
      (res) => {
        if (actionSeq !== actionSeqRef.current || reqSeq !== requestSeqRef.current || controller?.signal.aborted) {
          return
        }
        setSubmitting(false)
        if (!res.ok) {
          setErrorMessage(res.error.message || t('wsManage.genericError'))
          return
        }
        if (!isLocalSelected && typeof res.virtualWorkspaceId === 'string' && res.virtualWorkspaceId !== '') {
          pinVisibleRemoteWorkspace(res.virtualWorkspaceId)
        }
        const warnings: string[] = []
        if (!res.created) warnings.push(t('wsManage.createExistingNotice'))
        if (res.renameError) warnings.push(t('wsManage.createRenameWarn', { message: res.renameError }))
        if (res.initialSessionError) warnings.push(t('wsManage.createSessionWarn', { message: res.initialSessionError }))
        if (warnings.length > 0) showToast(warnings.join(' '))
        const nextSessionId = res.virtualSessionId
        closeModal()
        if (nextSessionId !== null && nextSessionId !== '') {
          try {
            openSession(nextSessionId as SessionId)
          } catch {
            // Host session store may not have received session/follow yet.
          }
        }
      },
      (err: unknown) => {
        if (actionSeq !== actionSeqRef.current || reqSeq !== requestSeqRef.current || controller?.signal.aborted) {
          return
        }
        setSubmitting(false)
        setErrorMessage(readErrorText(err, t('wsManage.genericError')))
      },
    )
  }

  const handleEditSubmit = (event: FormEvent): void => {
    event.preventDefault()
    if (request.mode !== 'edit' || editDraft === null || !canInteractWithServer || controlsLocked) return
    const diff = computeEditDiff(editDraft, { pendingCheckPaths, initialCheckPending: !initialPrimaryCheckSettled })
    const sendFolders = hasCompleteEnvironmentFolders && diff.foldersChanged
    const canSubmit = hasCompleteEnvironmentFolders
      ? diff.canSubmit
      : (diff.trimmedTitle !== '' && diff.titleChanged)
    if (!canSubmit) return
    checkSeqRef.current += 1
    checkAbortRef.current?.abort()
    checkAbortRef.current = null
    setPendingCheckPaths([])
    if (!initialPrimaryCheckSettledRef.current) {
      initialCheckDoneSeqRef.current = -1
    }
    const reqSeq = requestSeqRef.current
    const actionSeq = ++actionSeqRef.current
    actionAbortRef.current?.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    actionAbortRef.current = controller
    setSubmitting(true)
    setErrorMessage(null)
    const restartUnsettledInitialCheck = (preserveUnavailablePaths?: readonly string[]): void => {
      if (
        !initialPrimaryCheckSettledRef.current
        && canInteractWithServerRef.current
        && hasCompleteEnvironmentFoldersRef.current
        && editDraftRef.current !== null
        && editDraftRef.current.folders.length > 0
      ) {
        initialCheckDoneSeqRef.current = reqSeq
        runCheckResources(
          isLocalSelected ? 'local' : 'remote',
          request.serverId ?? '',
          request.workspaceId,
          editDraftRef.current.folders,
          reqSeq,
          preserveUnavailablePaths,
        )
      }
    }
    const payload = {
      workspaceId: request.workspaceId,
      ...(isLocalSelected && workspace?.defaultEnvironmentId ? { defaultEnvironmentId: workspace.defaultEnvironmentId } : {}),
      ...(diff.titleChanged ? { title: diff.trimmedTitle } : {}),
      ...(sendFolders ? { resources: editDraft.folders } : {}),
    }
    const pending = isLocalSelected
      ? localApiRef.current!.workspaceEdit(payload, controller?.signal)
      : getApi().workspaceEdit(request.serverId ?? '', payload, controller?.signal)
    void pending.then(
      (res) => {
        if (actionSeq !== actionSeqRef.current || reqSeq !== requestSeqRef.current || controller?.signal.aborted) {
          return
        }
        setSubmitting(false)
        if (res.ok) {
          closeModal()
          return
        }
        setEditDraft((prev) => (prev === null ? prev : applyWorkspaceEditFailure(prev, res)))
        restartUnsettledInitialCheck(res.error.invalidPaths)
      },
      (err: unknown) => {
        if (actionSeq !== actionSeqRef.current || reqSeq !== requestSeqRef.current || controller?.signal.aborted) {
          return
        }
        setSubmitting(false)
        setErrorMessage(readErrorText(err, t('wsManage.genericError')))
        restartUnsettledInitialCheck()
      },
    )
  }

  const handleDeleteConfirm = (): void => {
    if (request.mode !== 'delete' || !canInteractWithServer || controlsLocked) return
    const reqSeq = requestSeqRef.current
    const actionSeq = ++actionSeqRef.current
    actionAbortRef.current?.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    actionAbortRef.current = controller
    setDeletePhase('deleting')
    setErrorMessage(null)
    setActiveSessions([])
    const pending = isLocalSelected
      ? localApiRef.current!.workspaceDelete(request.workspaceId, controller?.signal)
      : getApi().workspaceDelete(request.serverId ?? '', request.workspaceId, controller?.signal)
    void pending.then(
      (res) => {
        if (actionSeq !== actionSeqRef.current || reqSeq !== requestSeqRef.current || controller?.signal.aborted) {
          return
        }
        if (!res.ok) {
          setDeletePhase('confirm')
          if (res.error.code === 'workspace/sessions-active') {
            setActiveSessions(res.error.activeSessions ?? [])
            setErrorMessage(t('wsManage.deleteActiveRefused'))
          } else {
            setErrorMessage(res.error.message || t('wsManage.genericError'))
          }
          return
        }
        if (!isLocalSelected) {
          unpinVisibleRemoteWorkspace(request.workspaceId)
          if (typeof res.virtualWorkspaceId === 'string' && res.virtualWorkspaceId !== '') {
            unpinVisibleRemoteWorkspace(res.virtualWorkspaceId)
          }
        }
        setDeletePhase('awaiting-follow-remove')
      },
      (err: unknown) => {
        if (actionSeq !== actionSeqRef.current || reqSeq !== requestSeqRef.current || controller?.signal.aborted) {
          return
        }
        setDeletePhase('confirm')
        setErrorMessage(readErrorText(err, t('wsManage.genericError')))
      },
    )
  }

  const localHostLabel = t('wsManage.localHostLabel')
  const browserTitle = isLocalSelected
    ? t('wsManage.dirBrowserTitleWithHost', { host: localHostLabel })
    : activeServer !== undefined
      ? t('wsManage.dirBrowserTitleWithHost', { host: activeServer.serverName || activeServer.serverId })
      : t('wsManage.dirBrowserTitle')

  const browserProps: DirectoryBrowserDialogProps = {
    open: dirBrowserOpen && canInteractWithServer,
    title: browserTitle,
    busy: controlsLocked,
    listDirectory,
    ...(canBrowse ? { createDirectory: createDirectoryFn } : {}),
    onOpen: handleDirectoryPicked,
    onClose: handleDirBrowserClose,
  }

  const fallbackBrowser = <CompactRemoteDirectoryBrowser {...browserProps} isLocal={isLocalSelected} t={t} />
  const dirBrowserNode = browserProps.open
    ? (typeof renderFactorySlot === 'function'
        ? (renderFactorySlot as unknown as RenderFactorySlotFn)('directory.browser.dialog', browserProps, { fallback: fallbackBrowser })
        : fallbackBrowser)
    : null

  const cleanDisplayName = workspace !== undefined
    ? (isLocalSelected
        ? workspace.title
        : (parseRemoteWorkspaceTitle(workspace.title, activeServer?.serverName).workspaceName || workspace.title))
    : ''
  const displayHome = isLocalSelected ? (statusSnap.view?.hostHome ?? localHostHome) : activeServer?.hostHome
  const displayPlatform = isLocalSelected ? statusSnap.view?.hostPlatform : activeServer?.hostPlatform
  const editDiff = editDraft !== null
    ? computeEditDiff(editDraft, { pendingCheckPaths, initialCheckPending: !initialPrimaryCheckSettled })
    : null
  const canSubmitEdit = editDiff !== null && (
    hasCompleteEnvironmentFolders
      ? editDiff.canSubmit
      : (editDiff.trimmedTitle !== '' && editDiff.titleChanged)
  )
  const allowLocalOption = request.mode === 'create'
    && (request.allowLocal === true || request.target === 'local')
    && localCapabilityActive
  const hostOptions = [
    ...(allowLocalOption ? [{ value: LOCAL_HOST_SENTINEL, label: localHostLabel }] : []),
    ...manageableServers.map((server) => ({ value: server.serverId, label: formatHostBadge(server) })),
  ]
  const pinnedServerUnavailable = request.mode === 'create'
    && effectiveServerId !== ''
    && !isLocalSelected
    && activeServer === undefined
  const showHostSelect = hostOptions.length > 1
    || (pinnedServerUnavailable && hostOptions.length > 0)
  const pinnedServerEntry = pinnedServerUnavailable
    ? statusSnap.view?.servers?.[effectiveServerId]
    : undefined
  const pinnedUnavailableLabel = pinnedServerEntry !== undefined && pinnedServerEntry.serverName !== ''
    ? `${pinnedServerEntry.serverName} (${t('wsManage.unavailableBadge')})`
    : `${effectiveServerId} (${t('wsManage.unavailableBadge')})`
  const activeHostBadge = isLocalSelected
    ? localHostLabel
    : (activeServer !== undefined ? formatHostBadge(activeServer) : undefined)
  const unavailableSet = new Set(editDraft?.unavailablePaths ?? [])
  const modalTitle = request.mode === 'create'
    ? t(isLocalSelected ? 'wsManage.localCreateTitle' : 'wsManage.createTitle')
    : request.mode === 'edit'
      ? t(isLocalSelected ? 'wsManage.localEditTitle' : 'wsManage.editTitle')
      : t(isLocalSelected ? 'wsManage.localDeleteTitle' : 'wsManage.deleteTitle')

  const statusUnavailable = viaGateway
    && (statusSnap.stale === true || (localRefreshState === 'failed' && !refreshedByNewerSnapshot))
  const peerDisabled = viaGateway && !statusUnavailable && statusSnap.view?.workspaceManage !== true
  const statusNoticeNode = !effectiveReady ? (
    <p className="zr-ws-notice" role="status">{t('wsManage.checkingHost')}</p>
  ) : statusUnavailable ? (
    <p className="zr-ws-notice" data-tone="error" role="alert">{t('wsManage.statusUnavailableNotice')}</p>
  ) : peerDisabled ? (
    <p className="zr-ws-notice" data-tone="error" role="alert">{t('wsManage.peerDisabledNotice')}</p>
  ) : capabilityDropped ? (
    <p className="zr-ws-notice" data-tone="error" role="alert">{t(isLocalSelected ? 'wsManage.localServerDroppedNotice' : 'wsManage.serverDroppedNotice')}</p>
  ) : !targetCanManage ? (
    <p className="zr-ws-notice" data-tone="error" role="alert">{t(isLocalSelected ? 'wsManage.localServerUnavailable' : 'wsManage.serverUnavailable')}</p>
  ) : null

  return (
    <>
      <ModalDialog
        aria-labelledby={headingId}
        onClose={closeModal}
        closeDisabled={modalCloseDisabled}
        active={!browserProps.open}
        backdropProps={{ 'data-zen-remote': 'ws-manage-backdrop' }}
        dialogProps={{ 'data-zen-remote': 'ws-manage-modal', 'data-mode': request.mode }}
      >
        <div className="zr-ws-head">
          <h2 id={headingId} className="zr-ws-title">{modalTitle}</h2>
          <button
            type="button"
            className="zr-ws-close"
            aria-label={t('wsManage.close')}
            disabled={modalCloseDisabled}
            onClick={closeModal}
          >
            ×
          </button>
        </div>

        {request.mode === 'create' ? (
          <form onSubmit={handleCreateSubmit} style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 }}>
            <div className="zr-ws-body">
              {statusNoticeNode}
              {showHostSelect ? (
                <div className="zr-ws-field">
                  <label htmlFor={hostSelectId} className="zr-ws-label">{t('wsManage.hostLabel')}</label>
                  <select
                    id={hostSelectId}
                    className="zr-ws-select"
                    value={effectiveServerId}
                    disabled={controlsLocked}
                    onChange={(e) => handleServerSwitch(e.target.value)}
                  >
                    {pinnedServerUnavailable ? (
                      <option value={effectiveServerId} disabled>
                        {pinnedUnavailableLabel}
                      </option>
                    ) : null}
                    {hostOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              ) : activeHostBadge !== undefined ? (
                <div className="zr-ws-field">
                  <span className="zr-ws-label">{t('wsManage.hostLabel')}</span>
                  <span className="zr-ws-hostBadge">{activeHostBadge}</span>
                </div>
              ) : null}

              <div className="zr-ws-field">
                <span className="zr-ws-label">{t(isLocalSelected ? 'wsManage.localPathLabel' : 'wsManage.folderLabel')}</span>
                <div className="zr-ws-pathRow">
                  <span
                    className="zr-ws-pathValue"
                    data-empty={selectedPath === '' ? 'true' : 'false'}
                    title={selectedPath !== '' ? selectedPath : undefined}
                  >
                    {selectedPath !== ''
                      ? abbreviateRemotePath(selectedPath, displayHome, displayPlatform)
                      : t(isLocalSelected ? 'wsManage.localNoFolderSelected' : 'wsManage.noFolderSelected')}
                  </span>
                  <button
                    type="button"
                    className="zr-ws-btn"
                    disabled={!canInteractWithServer || controlsLocked}
                    onClick={() => setDirBrowserOpen(true)}
                  >
                    {t(isLocalSelected ? 'wsManage.localBrowseBtn' : 'wsManage.browseFolder')}
                  </button>
                </div>
              </div>

              <div className="zr-ws-field">
                <label htmlFor={nameInputId} className="zr-ws-label">{t('wsManage.nameLabel')}</label>
                <input
                  id={nameInputId}
                  type="text"
                  className="zr-ws-input"
                  value={createTitle}
                  placeholder={t('wsManage.nameOptionalPlaceholder')}
                  disabled={controlsLocked || !canInteractWithServer}
                  onChange={(e) => setCreateTitle(e.target.value)}
                />
              </div>

              {errorMessage !== null ? (
                <p className="zr-ws-notice" data-tone="error" role="alert">{errorMessage}</p>
              ) : null}
            </div>
            <div className="zr-ws-foot">
              <button type="button" className="zr-ws-btn" disabled={modalCloseDisabled} onClick={closeModal}>
                {t('wsManage.cancel')}
              </button>
              <button
                type="submit"
                className="zr-ws-btn"
                data-variant="primary"
                disabled={!canInteractWithServer || selectedPath === '' || controlsLocked}
              >
                {submitting ? t('wsManage.creating') : t('wsManage.createSubmit')}
              </button>
            </div>
          </form>
        ) : null}

        {request.mode === 'edit' ? (
          workspace === undefined || editDraft === null ? (
            <>
              <div className="zr-ws-body">
                {statusNoticeNode}
                <p className="zr-ws-notice" role="status">{t(isLocalSelected ? 'wsManage.localWorkspaceMissing' : 'wsManage.workspaceMissing')}</p>
              </div>
              <div className="zr-ws-foot">
                <button type="button" className="zr-ws-btn" onClick={closeModal}>
                  {t('wsManage.close')}
                </button>
              </div>
            </>
          ) : (
            <form onSubmit={handleEditSubmit} style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 }}>
              <div className="zr-ws-body">
                {statusNoticeNode}
                {activeHostBadge !== undefined ? (
                  <span className="zr-ws-hostBadge">{activeHostBadge}</span>
                ) : null}

                <div className="zr-ws-field">
                  <label htmlFor={nameInputId} className="zr-ws-label">{t('wsManage.nameLabel')}</label>
                  <input
                    id={nameInputId}
                    type="text"
                    className="zr-ws-input"
                    value={editDraft.title}
                    placeholder={t('wsManage.namePlaceholder')}
                    disabled={controlsLocked || !canInteractWithServer}
                    onChange={(e) => {
                      const nextTitle = e.target.value
                      setEditDraft((prev) => (prev === null ? prev : { ...prev, title: nextTitle }))
                    }}
                  />
                </div>

                <div className="zr-ws-field">
                  <div className="zr-ws-pathRow zr-ws-foldersHead" style={{ justifyContent: 'space-between' }}>
                    <span className="zr-ws-label">{t('wsManage.foldersLabel')}</span>
                    <button
                      type="button"
                      className="zr-ws-btn"
                      data-action="add-folder"
                      disabled={!canInteractWithServer || controlsLocked || !hasCompleteEnvironmentFolders}
                      onClick={() => setDirBrowserOpen(true)}
                    >
                      {t('wsManage.addFolder')}
                    </button>
                  </div>
                  {!hasCompleteEnvironmentFolders ? (
                    <p className="zr-ws-notice" role="status">{t(isLocalSelected ? 'wsManage.localFoldersReadOnlyNotice' : 'wsManage.foldersReadOnlyNotice')}</p>
                  ) : null}
                  {checkingFolders ? (
                    <p className="zr-ws-notice" role="status">{t(isLocalSelected ? 'wsManage.localCheckingFolders' : 'wsManage.checkingFolders')}</p>
                  ) : null}
                  <ul className="zr-ws-folderList">
                    {editDraft.folders.map((folder, index) => {
                      const isPrimary = index === 0
                      const isUnavailable = unavailableSet.has(folder.path)
                      const displayPath = abbreviateRemotePath(
                        folder.path,
                        displayHome,
                        displayPlatform,
                      )
                      return (
                        <li
                          key={folder.path}
                          className="zr-ws-folderRow"
                          data-primary={isPrimary ? 'true' : 'false'}
                          data-unavailable={isUnavailable ? 'true' : 'false'}
                        >
                          <div className="zr-ws-folderMeta">
                            <span className="zr-ws-folderPath" title={folder.path}>{displayPath}</span>
                            {isPrimary || isUnavailable ? (
                              <span className="zr-ws-badges">
                                {isPrimary ? (
                                  <span className="zr-ws-badge" data-tone="primary">
                                    {t('wsManage.primaryBadge')}
                                  </span>
                                ) : null}
                                {isUnavailable ? (
                                  <span className="zr-ws-badge" data-tone="danger">
                                    {t('wsManage.unavailableBadge')}
                                  </span>
                                ) : null}
                              </span>
                            ) : null}
                          </div>
                          <div className="zr-ws-folderActions">
                            {!isPrimary ? (
                              <button
                                type="button"
                                className="zr-ws-btn"
                                disabled={!canInteractWithServer || controlsLocked || !hasCompleteEnvironmentFolders || isUnavailable || pendingCheckPaths.includes(folder.path) || !initialPrimaryCheckSettled}
                                title={isUnavailable ? t('wsManage.makePrimaryUnavailableHint') : undefined}
                                onClick={() => {
                                  if (isUnavailable || pendingCheckPaths.includes(folder.path) || !initialPrimaryCheckSettledRef.current) return
                                  setFoldersDirty(true)
                                  setEditDraft((prev) => (prev === null ? prev : makePrimaryFolderInDraft(prev, folder.path)))
                                }}
                              >
                                {t('wsManage.makePrimary')}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="zr-ws-btn"
                              disabled={!canInteractWithServer || controlsLocked || !hasCompleteEnvironmentFolders || editDraft.folders.length <= 1}
                              onClick={() => {
                                setFoldersDirty(true)
                                setEditDraft((prev) => (prev === null ? prev : removeFolderFromDraft(prev, folder.path)))
                              }}
                            >
                              {t('wsManage.removeFolder')}
                            </button>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                  {editDiff !== null && editDiff.foldersChanged && editDiff.primaryUnavailable ? (
                    <p className="zr-ws-notice" data-tone="error" role="alert">
                      {t('wsManage.primaryUnavailableNotice')}
                    </p>
                  ) : editDiff !== null && editDiff.hasSecondaryUnavailable ? (
                    <p className="zr-ws-notice" data-tone="warn" role="status">
                      {t('wsManage.secondaryUnavailableNotice')}
                    </p>
                  ) : null}
                </div>

                {editDraft.partialFailure ? (
                  <p className="zr-ws-notice" data-tone="warn" role="alert">
                    {t('wsManage.partialFailureNotice', { message: editDraft.errorMessage ?? t('wsManage.genericError') })}
                  </p>
                ) : editDraft.errorMessage !== undefined ? (
                  <p className="zr-ws-notice" data-tone="error" role="alert">{editDraft.errorMessage}</p>
                ) : null}

                {errorMessage !== null ? (
                  <p className="zr-ws-notice" data-tone="error" role="alert">{errorMessage}</p>
                ) : null}
              </div>

              <div className="zr-ws-foot">
                <button
                  type="button"
                  className="zr-ws-btn"
                  data-variant="danger-text"
                  data-zen-remote="ws-manage-switch-delete"
                  disabled={controlsLocked || !canInteractWithServer}
                  onClick={() => {
                    openRequest({
                      mode: 'delete',
                      target: isLocalSelected ? 'local' : 'remote',
                      workspaceId: request.workspaceId,
                      ...(!isLocalSelected && request.serverId ? { serverId: request.serverId } : {}),
                    })
                  }}
                >
                  {t('wsManage.deleteSubmit')}
                </button>
                <button type="button" className="zr-ws-btn" disabled={modalCloseDisabled} onClick={closeModal}>
                  {t('wsManage.cancel')}
                </button>
                <button
                  type="submit"
                  className="zr-ws-btn"
                  data-variant="primary"
                  disabled={!canInteractWithServer || controlsLocked || !canSubmitEdit}
                >
                  {submitting ? t('wsManage.saving') : t('wsManage.saveSubmit')}
                </button>
              </div>
            </form>
          )
        ) : null}

        {request.mode === 'delete' ? (
          <>
            <div className="zr-ws-body">
              {statusNoticeNode}
              {activeHostBadge !== undefined ? (
                <span className="zr-ws-hostBadge">{activeHostBadge}</span>
              ) : null}
              <p className="zr-ws-deleteText">
                {t(isLocalSelected ? 'wsManage.localDeleteConfirm' : 'wsManage.deleteConfirmBody', { name: cleanDisplayName || request.workspaceId })}
              </p>
              <p className="zr-ws-deleteHint">{t('wsManage.deleteSafeNote')}</p>
              {deletePhase === 'awaiting-follow-remove' ? (
                <p className="zr-ws-notice" role="status">{t(isLocalSelected ? 'wsManage.localDeleteAwaiting' : 'wsManage.deleteAwaiting')}</p>
              ) : null}
              {errorMessage !== null ? (
                <div className="zr-ws-notice" data-tone="error" role="alert">
                  <span>{errorMessage}</span>
                  {activeSessions.length > 0 ? (
                    <ul className="zr-ws-activeList">
                      {activeSessions.map((session) => (
                        <li key={session.id}>{session.title || session.id}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </div>
            <div className="zr-ws-foot">
              <button type="button" className="zr-ws-btn" disabled={modalCloseDisabled} onClick={closeModal}>
                {t('wsManage.cancel')}
              </button>
              <button
                type="button"
                className="zr-ws-btn"
                data-variant="danger"
                disabled={!canInteractWithServer || controlsLocked}
                onClick={handleDeleteConfirm}
              >
                {deletePhase === 'deleting'
                  ? t('wsManage.deleting')
                  : deletePhase === 'awaiting-follow-remove'
                    ? t(isLocalSelected ? 'wsManage.localDeleteAwaiting' : 'wsManage.deleteAwaiting')
                    : t('wsManage.deleteSubmit')}
              </button>
            </div>
          </>
        ) : null}
      </ModalDialog>
      {dirBrowserNode}
    </>
  )
}
