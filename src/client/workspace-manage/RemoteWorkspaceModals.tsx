import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { FormEvent, ReactNode } from 'react'
import type { RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots'
import { ModalDialog } from '../a11y/ModalDialog.tsx'
import type { SessionId } from '../compat/types.ts'
import { abbreviateRemotePath } from '../../client-data/remote-path.ts'
import { getRemoteStatusStore, type RemoteStatusSnapshot, type RemoteStatusStore } from '../../client-data/remote-status.ts'
import { parseRemoteWorkspaceTitle } from '../../client-data/remote-workspace-sidebar.ts'
import {
  OPEN_WORKSPACE_MANAGE_EVENT,
  addFolderToDraft,
  applyWorkspaceEditFailure,
  canManageRemoteServer,
  computeEditDiff,
  createRemoteWorkspaceApi,
  createWorkspaceEditDraft,
  formatRemotePlatformLabel,
  listManageableRemoteServers,
  makePrimaryFolderInDraft,
  removeFolderFromDraft,
  type ActiveSessionSummary,
  type DirResource,
  type ManageableRemoteServer,
  type RemoteWorkspaceApi,
  type WorkspaceEditDraft,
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
  readonly statusStore?: Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'> | undefined
  readonly renderFactorySlot?: RenderFactorySlot | RenderFactorySlotFn | undefined
  readonly t: WorkspaceManageTranslator
  readonly api?: RemoteWorkspaceApi | undefined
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

  const [request, setRequest] = useState<WorkspaceManageRequest | null>(initialRequest)
  const [selectedServerId, setSelectedServerId] = useState<string>(initialRequest?.serverId ?? '')
  const [selectedPath, setSelectedPath] = useState('')
  const [createTitle, setCreateTitle] = useState('')
  const [editDraft, setEditDraft] = useState<WorkspaceEditDraft | null>(null)
  const [foldersDirty, setFoldersDirty] = useState(false)
  const [checkingFolders, setCheckingFolders] = useState(false)
  const [dirBrowserOpen, setDirBrowserOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [deletePhase, setDeletePhase] = useState<DeletePhase>('confirm')
  const [activeSessions, setActiveSessions] = useState<readonly ActiveSessionSummary[]>([])
  const [capabilityDropped, setCapabilityDropped] = useState(false)
  const [toastMessage, setToastMessage] = useState<string | null>(null)

  const requestSeqRef = useRef(0)
  const actionSeqRef = useRef(0)
  const actionAbortRef = useRef<AbortController | null>(null)
  const checkSeqRef = useRef(0)
  const checkAbortRef = useRef<AbortController | null>(null)
  const mkdirAbortRef = useRef<AbortController | null>(null)
  const pinnedCreateServerRef = useRef<string>(initialRequest?.mode === 'create' ? (initialRequest.serverId ?? '') : '')
  const sawWorkspaceSeqRef = useRef(-1)
  const editSeededSeqRef = useRef(-1)
  const foldersHydratedSeqRef = useRef(-1)
  const initialCheckDoneSeqRef = useRef(-1)
  const wasManageableRef = useRef(false)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const deleteFollowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const requestRef = useRef<WorkspaceManageRequest | null>(request)
  requestRef.current = request
  const editDraftRef = useRef<WorkspaceEditDraft | null>(editDraft)
  editDraftRef.current = editDraft

  const clearToastTimer = useCallback((): void => {
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current)
      toastTimerRef.current = null
    }
  }, [])

  const showToast = useCallback((message: string): void => {
    clearToastTimer()
    setToastMessage(message)
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null
      setToastMessage(null)
    }, DEFAULT_TOAST_MS)
  }, [clearToastTimer])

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
    requestSeqRef.current += 1
    abortInFlightNetwork()
    clearDeleteFollowTimer()
    pinnedCreateServerRef.current = ''
    sawWorkspaceSeqRef.current = -1
    editSeededSeqRef.current = -1
    foldersHydratedSeqRef.current = -1
    initialCheckDoneSeqRef.current = -1
    wasManageableRef.current = false
    setRequest(null)
    setDirBrowserOpen(false)
    setSubmitting(false)
    setCheckingFolders(false)
    setErrorMessage(null)
    setDeletePhase('confirm')
    setActiveSessions([])
    setCapabilityDropped(false)
    setEditDraft(null)
    setFoldersDirty(false)
  }, [abortInFlightNetwork, clearDeleteFollowTimer])

  const openRequest = useCallback((nextReq: WorkspaceManageRequest): void => {
    requestSeqRef.current += 1
    abortInFlightNetwork()
    clearDeleteFollowTimer()
    pinnedCreateServerRef.current = nextReq.mode === 'create' ? (nextReq.serverId ?? '') : ''
    sawWorkspaceSeqRef.current = -1
    editSeededSeqRef.current = -1
    foldersHydratedSeqRef.current = -1
    initialCheckDoneSeqRef.current = -1
    wasManageableRef.current = false
    setRequest(nextReq)
    setSelectedServerId(nextReq.serverId ?? '')
    setSelectedPath('')
    setCreateTitle('')
    setEditDraft(null)
    setFoldersDirty(false)
    setCheckingFolders(false)
    setDirBrowserOpen(false)
    setSubmitting(false)
    setErrorMessage(null)
    setDeletePhase('confirm')
    setActiveSessions([])
    setCapabilityDropped(false)
  }, [abortInFlightNetwork, clearDeleteFollowTimer])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    const onOpen = (event: Event): void => {
      const detail = (event as CustomEvent<WorkspaceManageRequest | undefined>).detail
      if (detail === undefined || detail === null || typeof detail !== 'object') return
      if (detail.mode === 'create') {
        openRequest({
          mode: 'create',
          ...(typeof detail.serverId === 'string' && detail.serverId !== '' ? { serverId: detail.serverId } : {}),
        })
        return
      }
      if (
        (detail.mode === 'edit' || detail.mode === 'delete')
        && typeof detail.workspaceId === 'string'
        && detail.workspaceId !== ''
        && typeof detail.serverId === 'string'
        && detail.serverId !== ''
      ) {
        openRequest(detail)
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
  }, [abortInFlightNetwork, clearDeleteFollowTimer, clearToastTimer])

  const activeStore = request !== null ? (statusStore ?? getRemoteStatusStore()) : undefined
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

  const manageableServers = listManageableRemoteServers(statusSnap.view)
  const firstManageableId = manageableServers[0]?.serverId ?? ''
  const effectiveServerId = request === null
    ? ''
    : request.mode === 'create'
      ? selectedServerId
      : request.serverId
  const activeServer = manageableServers.find((entry) => entry.serverId === effectiveServerId)
  const canBrowse = activeServer?.canBrowse === true
  const serverCanManage = statusSnap.ready
    && effectiveServerId !== ''
    && canManageRemoteServer(statusSnap.view, effectiveServerId)
  const canInteractWithServer = statusSnap.ready && serverCanManage && !capabilityDropped && activeServer !== undefined
  const envDirs = useMemo(() => extractEnvironmentDirResources(environment), [environment])
  const hasCompleteEnvironmentFolders = envDirs !== null
  const canInteractWithServerRef = useRef(canInteractWithServer)
  canInteractWithServerRef.current = canInteractWithServer
  const hasCompleteEnvironmentFoldersRef = useRef(hasCompleteEnvironmentFolders)
  hasCompleteEnvironmentFoldersRef.current = hasCompleteEnvironmentFolders

  const runCheckResources = useCallback((
    serverId: string,
    workspaceId: string,
    resources: readonly DirResource[],
    expectedRequestSeq: number,
  ): void => {
    if (resources.length === 0) return
    const checkSeq = ++checkSeqRef.current
    checkAbortRef.current?.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    checkAbortRef.current = controller
    setCheckingFolders(true)
    void getApi().workspaceCheckResources(serverId, workspaceId, resources, controller?.signal).then(
      (res) => {
        if (
          checkSeq !== checkSeqRef.current
          || expectedRequestSeq !== requestSeqRef.current
          || controller?.signal.aborted
        ) {
          return
        }
        setCheckingFolders(false)
        if (!res.ok) return
        const nextUnavailable = res.unavailable
        setEditDraft((prev) => {
          if (prev === null) return prev
          const merged = new Set(prev.unavailablePaths)
          for (const path of resources) merged.delete(path.path)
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
        setCheckingFolders(false)
      },
    )
  }, [getApi])

  useEffect(() => {
    if (request === null || request.mode !== 'create') return
    if (!statusSnap.ready) return
    if (selectedServerId === '' && pinnedCreateServerRef.current === '' && firstManageableId !== '') {
      pinnedCreateServerRef.current = firstManageableId
      setSelectedServerId(firstManageableId)
    }
  }, [request, statusSnap.ready, selectedServerId, firstManageableId])

  useEffect(() => {
    if (request === null) return
    if (!statusSnap.ready) return
    if (serverCanManage) {
      wasManageableRef.current = true
      setCapabilityDropped(false)
      return
    }
    if (wasManageableRef.current) {
      wasManageableRef.current = false
      abortInFlightNetwork()
      setDeletePhase((prev) => (prev === 'deleting' ? 'confirm' : prev))
      setSubmitting(false)
      setCheckingFolders(false)
      setDirBrowserOpen(false)
      setCapabilityDropped(true)
    }
  }, [request, statusSnap.ready, serverCanManage, abortInFlightNetwork])

  useEffect(() => {
    if (request === null || request.mode !== 'edit') return
    const reqSeq = requestSeqRef.current
    if (workspace !== undefined) {
      sawWorkspaceSeqRef.current = reqSeq
      if (editSeededSeqRef.current !== reqSeq) {
        editSeededSeqRef.current = reqSeq
        const cleanTitle = parseRemoteWorkspaceTitle(workspace.title, activeServer?.serverName).workspaceName || workspace.title
        const initialDirs = envDirs ?? extractFallbackDirResources(workspace)
        setEditDraft(createWorkspaceEditDraft(cleanTitle, initialDirs))
        if (envDirs !== null) {
          foldersHydratedSeqRef.current = reqSeq
        }
      } else if (envDirs !== null && foldersHydratedSeqRef.current !== reqSeq && !foldersDirty) {
        foldersHydratedSeqRef.current = reqSeq
        const hydrated = envDirs.map((folder) => ({ kind: 'dir' as const, path: folder.path }))
        setEditDraft((prev) => (prev === null ? prev : {
          ...prev,
          baselineFolders: hydrated,
          folders: hydrated,
        }))
      }
      if (
        serverCanManage
        && envDirs !== null
        && foldersHydratedSeqRef.current === reqSeq
        && initialCheckDoneSeqRef.current !== reqSeq
        && envDirs.length > 0
      ) {
        initialCheckDoneSeqRef.current = reqSeq
        runCheckResources(request.serverId, request.workspaceId, envDirs, reqSeq)
      }
      return
    }
    if (sawWorkspaceSeqRef.current === reqSeq) {
      closeModal()
      showToast(t('wsManage.workspaceRemovedNotice'))
    }
  }, [request, workspace, envDirs, foldersDirty, activeServer?.serverName, serverCanManage, runCheckResources, closeModal, showToast, t])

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
    (path: string | undefined, signal?: AbortSignal) => getApi().fsList(
      effectiveServerId,
      { ...(path !== undefined ? { path } : {}), includeHidden: true },
      signal,
    ),
    [getApi, effectiveServerId],
  )

  const createDirectoryFn = useCallback(
    (parentPath: string, name: string): Promise<string> => {
      mkdirAbortRef.current?.abort()
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      mkdirAbortRef.current = controller
      return getApi().fsMkdir(
        effectiveServerId,
        { path: parentPath, name },
        controller?.signal,
      ).finally(() => {
        if (mkdirAbortRef.current === controller) {
          mkdirAbortRef.current = null
        }
      })
    },
    [getApi, effectiveServerId],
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
          runCheckResources(curReq.serverId, curReq.workspaceId, next.folders, requestSeqRef.current)
        }
      }
    }
  }, [runCheckResources])

  const handleDirBrowserClose = useCallback((): void => {
    setDirBrowserOpen(false)
  }, [])

  const toastNode = toastMessage !== null ? (
    <div data-zen-remote="ws-manage-toast" role="status" aria-live="polite">
      {toastMessage}
    </div>
  ) : null

  if (request === null) return toastNode

  const controlsLocked = submitting
    || deletePhase === 'deleting'
    || deletePhase === 'awaiting-follow-remove'
  const modalCloseDisabled = controlsLocked && !capabilityDropped

  const handleServerSwitch = (nextServerId: string): void => {
    if (nextServerId === effectiveServerId) return
    abortInFlightNetwork()
    pinnedCreateServerRef.current = nextServerId
    setSelectedServerId(nextServerId)
    setSelectedPath('')
    setCreateTitle('')
    setErrorMessage(null)
    setDirBrowserOpen(false)
    setCapabilityDropped(false)
    wasManageableRef.current = canManageRemoteServer(statusSnap.view, nextServerId)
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
    void getApi().workspaceCreate(
      effectiveServerId,
      {
        path: selectedPath,
        ...(trimmedTitle !== '' ? { title: trimmedTitle } : {}),
      },
      controller?.signal,
    ).then(
      (res) => {
        if (actionSeq !== actionSeqRef.current || reqSeq !== requestSeqRef.current || controller?.signal.aborted) {
          return
        }
        setSubmitting(false)
        if (!res.ok) {
          setErrorMessage(res.error.message || t('wsManage.genericError'))
          return
        }
        if (res.virtualSessionId !== null && res.virtualSessionId !== '') {
          openSession(res.virtualSessionId as SessionId)
        }
        const warnings: string[] = []
        if (!res.created) warnings.push(t('wsManage.createExistingNotice'))
        if (res.renameError) warnings.push(t('wsManage.createRenameWarn', { message: res.renameError }))
        if (res.initialSessionError) warnings.push(t('wsManage.createSessionWarn', { message: res.initialSessionError }))
        if (warnings.length > 0) showToast(warnings.join(' '))
        closeModal()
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
    const diff = computeEditDiff(editDraft)
    const sendFolders = hasCompleteEnvironmentFolders && diff.foldersChanged
    const canSubmit = hasCompleteEnvironmentFolders
      ? diff.canSubmit
      : (diff.trimmedTitle !== '' && diff.titleChanged)
    if (!canSubmit) return
    checkSeqRef.current += 1
    checkAbortRef.current?.abort()
    checkAbortRef.current = null
    setCheckingFolders(false)
    const reqSeq = requestSeqRef.current
    const actionSeq = ++actionSeqRef.current
    actionAbortRef.current?.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    actionAbortRef.current = controller
    setSubmitting(true)
    setErrorMessage(null)
    void getApi().workspaceEdit(
      request.serverId,
      {
        workspaceId: request.workspaceId,
        ...(diff.titleChanged ? { title: diff.trimmedTitle } : {}),
        ...(sendFolders ? { resources: editDraft.folders } : {}),
      },
      controller?.signal,
    ).then(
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
    void getApi().workspaceDelete(request.serverId, request.workspaceId, controller?.signal).then(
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

  const browserTitle = activeServer !== undefined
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

  const fallbackBrowser = <CompactRemoteDirectoryBrowser {...browserProps} t={t} />
  const dirBrowserNode = browserProps.open
    ? (typeof renderFactorySlot === 'function'
        ? (renderFactorySlot as unknown as RenderFactorySlotFn)('directory.browser.dialog', browserProps, { fallback: fallbackBrowser })
        : fallbackBrowser)
    : null

  const cleanDisplayName = workspace !== undefined
    ? (parseRemoteWorkspaceTitle(workspace.title, activeServer?.serverName).workspaceName || workspace.title)
    : ''
  const editDiff = editDraft !== null ? computeEditDiff(editDraft) : null
  const canSubmitEdit = editDiff !== null && (
    hasCompleteEnvironmentFolders
      ? editDiff.canSubmit
      : (editDiff.trimmedTitle !== '' && editDiff.titleChanged)
  )
  const pinnedServerUnavailable = request.mode === 'create'
    && effectiveServerId !== ''
    && activeServer === undefined
  const showHostSelect = manageableServers.length > 1
    || (pinnedServerUnavailable && manageableServers.length > 0)
  const pinnedServerEntry = pinnedServerUnavailable
    ? statusSnap.view?.servers?.[effectiveServerId]
    : undefined
  const pinnedUnavailableLabel = pinnedServerEntry !== undefined && pinnedServerEntry.serverName !== ''
    ? `${pinnedServerEntry.serverName} (${t('wsManage.unavailableBadge')})`
    : `${effectiveServerId} (${t('wsManage.unavailableBadge')})`
  const unavailableSet = new Set(editDraft?.unavailablePaths ?? [])
  const modalTitle = request.mode === 'create'
    ? t('wsManage.createTitle')
    : request.mode === 'edit'
      ? t('wsManage.editTitle')
      : t('wsManage.deleteTitle')

  const statusNoticeNode = !statusSnap.ready ? (
    <p className="zr-ws-notice" role="status">{t('wsManage.checkingHost')}</p>
  ) : capabilityDropped ? (
    <p className="zr-ws-notice" data-tone="error" role="alert">{t('wsManage.serverDroppedNotice')}</p>
  ) : !serverCanManage ? (
    <p className="zr-ws-notice" data-tone="error" role="alert">{t('wsManage.serverUnavailable')}</p>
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
          <form onSubmit={handleCreateSubmit} style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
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
                    {manageableServers.map((server) => (
                      <option key={server.serverId} value={server.serverId}>
                        {formatHostBadge(server)}
                      </option>
                    ))}
                  </select>
                </div>
              ) : activeServer !== undefined ? (
                <div className="zr-ws-field">
                  <span className="zr-ws-label">{t('wsManage.hostLabel')}</span>
                  <span className="zr-ws-hostBadge">{formatHostBadge(activeServer)}</span>
                </div>
              ) : null}

              <div className="zr-ws-field">
                <span className="zr-ws-label">{t('wsManage.folderLabel')}</span>
                <div className="zr-ws-pathRow">
                  <span
                    className="zr-ws-pathValue"
                    data-empty={selectedPath === '' ? 'true' : 'false'}
                    title={selectedPath !== '' ? selectedPath : undefined}
                  >
                    {selectedPath !== ''
                      ? abbreviateRemotePath(selectedPath, activeServer?.hostHome, activeServer?.hostPlatform)
                      : t('wsManage.noFolderSelected')}
                  </span>
                  <button
                    type="button"
                    className="zr-ws-btn"
                    disabled={!canInteractWithServer || controlsLocked}
                    onClick={() => setDirBrowserOpen(true)}
                  >
                    {t('wsManage.browseFolder')}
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
                <p className="zr-ws-notice" role="status">{t('wsManage.workspaceMissing')}</p>
              </div>
              <div className="zr-ws-foot">
                <button type="button" className="zr-ws-btn" onClick={closeModal}>
                  {t('wsManage.close')}
                </button>
              </div>
            </>
          ) : (
            <form onSubmit={handleEditSubmit} style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
              <div className="zr-ws-body">
                {statusNoticeNode}
                {activeServer !== undefined ? (
                  <span className="zr-ws-hostBadge">{formatHostBadge(activeServer)}</span>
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
                  <div className="zr-ws-pathRow" style={{ justifyContent: 'space-between' }}>
                    <span className="zr-ws-label">{t('wsManage.foldersLabel')}</span>
                    <button
                      type="button"
                      className="zr-ws-btn"
                      disabled={!canInteractWithServer || controlsLocked || !hasCompleteEnvironmentFolders}
                      onClick={() => setDirBrowserOpen(true)}
                    >
                      {t('wsManage.addFolder')}
                    </button>
                  </div>
                  {!hasCompleteEnvironmentFolders ? (
                    <p className="zr-ws-notice" role="status">{t('wsManage.foldersReadOnlyNotice')}</p>
                  ) : null}
                  {checkingFolders ? (
                    <p className="zr-ws-notice" role="status">{t('wsManage.checkingFolders')}</p>
                  ) : null}
                  <ul className="zr-ws-folderList">
                    {editDraft.folders.map((folder, index) => {
                      const isPrimary = index === 0
                      const isUnavailable = unavailableSet.has(folder.path)
                      const displayPath = abbreviateRemotePath(
                        folder.path,
                        activeServer?.hostHome,
                        activeServer?.hostPlatform,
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
                                disabled={!canInteractWithServer || controlsLocked || !hasCompleteEnvironmentFolders}
                                onClick={() => {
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
              {activeServer !== undefined ? (
                <span className="zr-ws-hostBadge">{formatHostBadge(activeServer)}</span>
              ) : null}
              <p className="zr-ws-deleteText">
                {t('wsManage.deleteConfirmBody', { name: cleanDisplayName || request.workspaceId })}
              </p>
              <p className="zr-ws-deleteHint">{t('wsManage.deleteSafeNote')}</p>
              {deletePhase === 'awaiting-follow-remove' ? (
                <p className="zr-ws-notice" role="status">{t('wsManage.deleteAwaiting')}</p>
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
                    ? t('wsManage.deleteAwaiting')
                    : t('wsManage.deleteSubmit')}
              </button>
            </div>
          </>
        ) : null}
      </ModalDialog>
      {dirBrowserNode}
      {toastNode}
    </>
  )
}
