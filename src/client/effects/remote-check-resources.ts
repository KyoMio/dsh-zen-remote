import type { ClientContext, MobileSessionRow } from '../compat/types.ts'
import { mainSessionIdOf } from '../compat/types.ts'
import { CLIENT_CONFIG_CHANGED_EVENT } from '../client-config.ts'
import { isViaGatewayContext } from '../pwa-install-guide.ts'
import { probeClientConfigRole } from '../remote-share-register.ts'
import { isPlainObject } from '../../plain-object.ts'
import { fromVirtual } from '../../virtual-id.ts'
import type { RemotePlatform } from '../../client-data/remote-path.ts'
import {
  collectWorkspaceDirectoryPaths,
  isDisjointRemotePath,
  isPathInAnyRoot,
  partitionRemoteCheckResources,
  type WorkspaceEnvironmentLike,
  type WorkspacePathItemLike,
} from '../../client-data/remote-path-guard.ts'
import {
  getRemoteStatusStore,
  type RemoteStatusStore,
  type RemoteStatusView,
} from '../../client-data/remote-status.ts'
import {
  canManageRemoteServer,
  createRemoteWorkspaceApi,
  type RemoteWorkspaceApi,
} from '../../client-data/workspace-manage.ts'

interface WorkspaceListItemWithSessions extends WorkspacePathItemLike {
  readonly sessionIds?: readonly string[] | undefined
}

interface RemoteCheckResourcesResponse {
  readonly ok: true
  readonly value: {
    readonly unavailable: ReadonlyArray<{ readonly kind: 'dir'; readonly path: string }>
  }
}

interface RemoteCheckErrorResponse {
  readonly ok: false
  readonly error: {
    readonly code: 'remote-check-aborted' | 'remote-check-skipped'
    readonly message: ''
  }
}

type RemoteCheckResourcesFn = (input: unknown) => Promise<unknown>
type ServiceCheckResourcesFn = (resources: unknown) => Promise<unknown>

interface WorkspacesServiceExt {
  readonly list?: {
    getSnapshot(): { readonly items?: readonly WorkspaceListItemWithSessions[] } | undefined
  }
  readonly environments?: {
    getSnapshot(): readonly WorkspaceEnvironmentLike[] | undefined
  }
  readonly model?: {
    remote?: {
      checkResources?: RemoteCheckResourcesFn
    }
    checkResources?: RemoteCheckResourcesFn
  }
  checkResources?: ServiceCheckResourcesFn
}

interface Subscribable {
  subscribe?: (listener: () => void) => (() => void) | { dispose?: () => unknown } | void
}

interface SessionProjectionBucket {
  readonly values?: {
    readonly workingDirectory?: unknown
  }
}

interface SessionsServiceExt {
  readonly list?: Subscribable & {
    getSnapshot(): {
      readonly byId?: Readonly<Record<string, MobileSessionRow>>
      readonly projectionsBySession?: Readonly<Record<string, SessionProjectionBucket | undefined>>
    } | undefined
  }
}

interface UiSessionServiceExt {
  readonly current?: Subscribable & {
    value?: { key?: unknown }
  }
}

interface HookRecord {
  unhook: () => void
  key: object
}

type RemoteCheckPlan =
  | { readonly kind: 'local' }
  | { readonly kind: 'skipped' }
  | { readonly kind: 'aborted' }
  | {
      readonly kind: 'remote'
      readonly gen: number
      readonly sessionGen: number
      readonly sessionId: string
      readonly serverId: string
      readonly workspaceId: string
      readonly nonAliased: readonly string[]
    }

type RemoteCheckExecutionResult = RemoteCheckResourcesResponse | RemoteCheckErrorResponse

interface PendingRemotePlan {
  readonly plan: Extract<RemoteCheckPlan, { readonly kind: 'remote' }>
  readonly reqSeq: number
  readonly viaModelCheck: boolean
}

const ABORTED_RESPONSE: RemoteCheckErrorResponse = {
  ok: false,
  error: { code: 'remote-check-aborted', message: '' },
}

const SKIPPED_RESPONSE: RemoteCheckErrorResponse = {
  ok: false,
  error: { code: 'remote-check-skipped', message: '' },
}

const EMPTY_OK_RESPONSE: RemoteCheckResourcesResponse = {
  ok: true,
  value: { unavailable: [] },
}

const ABS_PATH_LIKE_RE = /^(?:\/|\\\\|[A-Za-z]:[\\/])/

function normalizePlatform(raw: unknown): RemotePlatform | undefined {
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === 'darwin' || lower === 'mac' || lower === 'macos') return 'darwin'
  if (lower === 'win32' || lower === 'windows' || lower === 'win') return 'win32'
  if (lower === 'linux') return 'linux'
  return undefined
}

function resolveLocalPlatform(statusView: RemoteStatusView | undefined): RemotePlatform | undefined {
  const fromStatus = statusView?.hasServersMap !== false ? statusView?.hostPlatform : undefined
  const fromDoc = typeof document !== 'undefined'
    ? (document.documentElement?.dataset?.platform ?? document.documentElement?.getAttribute?.('data-platform'))
    : undefined
  return normalizePlatform(fromStatus ?? fromDoc)
}

function resolveRemotePlatform(
  statusView: RemoteStatusView | undefined,
  serverId: string,
): RemotePlatform | undefined {
  return normalizePlatform(statusView?.servers?.[serverId]?.hostPlatform)
}

function collectOpenProjectFolderPaths(): { readonly present: boolean; readonly paths: readonly string[] } {
  if (typeof document === 'undefined') return { present: false, paths: [] }
  const elements = typeof document.querySelectorAll === 'function'
    ? Array.from(document.querySelectorAll('[data-project-folder]'))
    : (() => {
        const single = typeof document.querySelector === 'function'
          ? document.querySelector('[data-project-folder]')
          : null
        return single !== null ? [single] : []
      })()
  if (elements.length === 0) return { present: false, paths: [] }

  const paths: string[] = []
  const seen = new Set<string>()
  const add = (value: string | null | undefined): void => {
    if (typeof value !== 'string' || value === '' || seen.has(value)) return
    seen.add(value)
    paths.push(value)
  }

  for (const el of elements) {
    const attrVal = typeof el.getAttribute === 'function' ? el.getAttribute('data-project-folder') : null
    if (typeof attrVal === 'string' && ABS_PATH_LIKE_RE.test(attrVal)) {
      add(attrVal)
    }
    const ownTitle = typeof el.getAttribute === 'function' ? el.getAttribute('title') : null
    add(ownTitle)
    if (typeof el.querySelectorAll === 'function') {
      for (const titled of el.querySelectorAll('[title]')) {
        add(typeof titled.getAttribute === 'function' ? titled.getAttribute('title') : null)
      }
    } else if (typeof el.querySelector === 'function') {
      const titled = el.querySelector('[title]')
      if (titled !== null) {
        add(typeof titled.getAttribute === 'function' ? titled.getAttribute('title') : null)
      }
    }
  }
  return { present: true, paths }
}

function isOpenLocalEditProjectDialogCheck(
  requestedPaths: readonly string[],
  collected: ReturnType<typeof collectWorkspaceDirectoryPaths>,
  localPlatform: RemotePlatform | undefined,
  remotePlatform: RemotePlatform | undefined,
): boolean {
  const dialog = collectOpenProjectFolderPaths()
  if (!dialog.present) return false
  if (dialog.paths.length > 0) {
    return requestedPaths.every((requested) =>
      dialog.paths.some(
        (dialogPath) =>
          isPathInAnyRoot(requested, [dialogPath], localPlatform)
          && isPathInAnyRoot(dialogPath, [requested], localPlatform),
      ),
    )
  }
  return requestedPaths.every(
    (requested) =>
      !isDisjointRemotePath(requested, collected.localPaths, collected.allRemotePaths, {
        localPlatform,
        remotePlatform,
      }),
  )
}

function collectLocalSessionPaths(ctx: ClientContext): string[] {
  const snap = (ctx.get('sessions') as SessionsServiceExt | undefined)?.list?.getSnapshot()
  if (snap === undefined) return []
  const out: string[] = []
  const seen = new Set<string>()
  const add = (raw: unknown): void => {
    if (typeof raw !== 'string' || raw === '' || seen.has(raw)) return
    seen.add(raw)
    out.push(raw)
  }
  const byId = snap.byId
  const projectionsBySession = snap.projectionsBySession
  if (byId !== undefined) {
    for (const [id, row] of Object.entries(byId)) {
      if (fromVirtual(id) !== undefined || row === undefined) continue
      add(row.cwd)
      if (isPlainObject(row.projectionValues)) {
        add(row.projectionValues['workingDirectory'])
      }
      add(projectionsBySession?.[id]?.values?.workingDirectory)
    }
  }
  if (projectionsBySession !== undefined) {
    for (const [id, bucket] of Object.entries(projectionsBySession)) {
      if (fromVirtual(id) !== undefined) continue
      add(bucket?.values?.workingDirectory)
    }
  }
  return out
}

function mergeCollectedLocalPaths(
  collected: ReturnType<typeof collectWorkspaceDirectoryPaths>,
  extraPaths: readonly string[],
): ReturnType<typeof collectWorkspaceDirectoryPaths> {
  if (extraPaths.length === 0) return collected
  const merged: string[] = [...collected.localPaths]
  const seen = new Set(merged)
  for (const path of extraPaths) {
    if (path === '' || seen.has(path)) continue
    seen.add(path)
    merged.push(path)
  }
  return merged.length === collected.localPaths.length ? collected : { ...collected, localPaths: merged }
}

function currentMainSessionIdOf(ctx: ClientContext): { sessionId: string; cwd?: string } | undefined {
  const sessions = ctx.get('sessions') as SessionsServiceExt | undefined
  const byId = sessions?.list?.getSnapshot()?.byId
  if (byId === undefined) return undefined
  const uiSession = ctx.get('uiSession') as { current?: { value?: { key?: unknown } } } | undefined
  const current = uiSession?.current?.value?.key
  const sessionId = typeof current === 'string' && (byId[current]?.retainedBy?.mainView ?? 0) > 0
    ? current
    : mainSessionIdOf(byId)
  if (sessionId === undefined) return undefined
  const cwd = byId[sessionId]?.cwd
  return typeof cwd === 'string' && cwd !== '' ? { sessionId, cwd } : { sessionId }
}

function extractRequestedDirPaths(resources: unknown): string[] | undefined {
  if (!Array.isArray(resources) || resources.length === 0) return undefined
  const out: string[] = []
  for (const entry of resources) {
    if (!isPlainObject(entry) || entry.kind !== 'dir') return undefined
    if (typeof entry.path !== 'string' || entry.path === '') return undefined
    out.push(entry.path)
  }
  return out
}

function disposeHandle(handle: { dispose?: () => unknown } | undefined): void {
  if (handle === undefined) return
  try {
    handle.dispose?.()
  } catch {
  }
}

export function installRemoteCheckResources(
  ctx: ClientContext,
  options?: {
    probeRole?: (refetch?: boolean) => Promise<'host' | 'client' | 'peer' | undefined>
    statusStore?: Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'>
    api?: Pick<RemoteWorkspaceApi, 'workspaceCheckResources'>
    viaGateway?: boolean
  },
): void {
  const probeRole = options?.probeRole ?? probeClientConfigRole
  const viaGateway = options?.viaGateway ?? (
    typeof window !== 'undefined'
    && isViaGatewayContext(window, typeof document !== 'undefined' ? document : undefined)
  )
  if (viaGateway) return

  ctx.effect(() => {
    let disposed = false
    let active = false
    let roleGeneration = 0
    let mountGeneration = 0
    let sessionGeneration = 0
    let nextRequestSeq = 0
    let lastMainSessionId: string | undefined
    let sessionSubKey: { list: unknown; current: unknown } | undefined
    let sessionUnsubs: Array<() => void> = []
    let workspacesFiber: { dispose?: () => unknown } | undefined
    let hook: HookRecord | undefined
    let defaultApi: Pick<RemoteWorkspaceApi, 'workspaceCheckResources'> | undefined
    let defaultStatusStore: Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'> | undefined
    const inFlightControllers = new Set<AbortController>()
    const latestRequestSeqByPath = new Map<string, number>()

    const getApi = (): Pick<RemoteWorkspaceApi, 'workspaceCheckResources'> => {
      if (options?.api !== undefined) return options.api
      defaultApi ??= createRemoteWorkspaceApi()
      return defaultApi
    }

    const getStatusStore = (): Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'> => {
      if (options?.statusStore !== undefined) return options.statusStore
      defaultStatusStore ??= getRemoteStatusStore()
      return defaultStatusStore
    }

    const abortInFlight = (): void => {
      for (const controller of [...inFlightControllers]) {
        try {
          controller.abort()
        } catch {
        }
      }
      inFlightControllers.clear()
    }

    const claimRequestSeq = (paths: readonly string[]): number => {
      const seq = ++nextRequestSeq
      for (const path of paths) {
        latestRequestSeqByPath.set(path, seq)
      }
      return seq
    }

    const syncMainSession = (): { sessionId: string; cwd?: string } | undefined => {
      const main = currentMainSessionIdOf(ctx)
      const nextId = main?.sessionId
      if (nextId !== lastMainSessionId) {
        lastMainSessionId = nextId
        sessionGeneration += 1
        abortInFlight()
      }
      return main
    }

    const cleanupSessionSubs = (): void => {
      for (const unsub of sessionUnsubs.splice(0)) {
        try {
          unsub()
        } catch {
        }
      }
      sessionSubKey = undefined
    }

    const bindSessionSubs = (): void => {
      const sessionsList = (ctx.get('sessions') as SessionsServiceExt | undefined)?.list
      const uiCurrent = (ctx.get('uiSession') as UiSessionServiceExt | undefined)?.current
      if (sessionSubKey !== undefined && sessionSubKey.list === sessionsList && sessionSubKey.current === uiCurrent) {
        return
      }
      cleanupSessionSubs()
      sessionSubKey = { list: sessionsList, current: uiCurrent }
      const subscribeOne = (target: Subscribable | undefined): void => {
        if (target === undefined || typeof target.subscribe !== 'function') return
        try {
          const sub = target.subscribe(() => {
            if (disposed || !active) return
            syncMainSession()
          })
          if (typeof sub === 'function') {
            sessionUnsubs.push(sub)
          } else if (sub !== undefined && typeof (sub as { dispose?: () => unknown }).dispose === 'function') {
            sessionUnsubs.push(() => {
              ;(sub as { dispose?: () => unknown }).dispose?.()
            })
          }
        } catch {
        }
      }
      subscribeOne(sessionsList)
      subscribeOne(uiCurrent)
      lastMainSessionId = currentMainSessionIdOf(ctx)?.sessionId
    }

    const planRemoteCheck = (
      ws: WorkspacesServiceExt,
      requestedPaths: readonly string[],
    ): RemoteCheckPlan => {
      if (disposed || !active) return { kind: 'local' }
      bindSessionSubs()
      const main = syncMainSession()
      if (main === undefined) return { kind: 'local' }
      const sessionParts = fromVirtual(main.sessionId)
      if (sessionParts === undefined) return { kind: 'local' }

      const rawItems = ws.list?.getSnapshot()?.items
      const items = Array.isArray(rawItems) ? rawItems : []
      const rawEnvs = ws.environments?.getSnapshot()
      const envs = Array.isArray(rawEnvs) ? rawEnvs : []
      const collected = mergeCollectedLocalPaths(
        collectWorkspaceDirectoryPaths(items, envs),
        collectLocalSessionPaths(ctx),
      )

      const statusView = getStatusStore().getSnapshot().view
      const localPlatform = resolveLocalPlatform(statusView)
      const remotePlatform = resolveRemotePlatform(statusView, sessionParts.serverId)

      if (isOpenLocalEditProjectDialogCheck(requestedPaths, collected, localPlatform, remotePlatform)) {
        return { kind: 'local' }
      }

      const activeWorkspace = items.find(
        (item) =>
          fromVirtual(item.workspaceId)?.serverId === sessionParts.serverId
          && Array.isArray(item.sessionIds)
          && item.sessionIds.includes(main.sessionId),
      )

      const activeRemotePaths: string[] = []
      const activeSeen = new Set<string>()
      const addActive = (p: string | undefined): void => {
        if (typeof p !== 'string' || p === '' || activeSeen.has(p)) return
        activeSeen.add(p)
        activeRemotePaths.push(p)
      }
      if (activeWorkspace !== undefined) {
        for (const p of collected.remoteByWorkspace.get(activeWorkspace.workspaceId)?.paths ?? []) {
          addActive(p)
        }
      }
      addActive(main.cwd)

      const partitioned = partitionRemoteCheckResources(
        requestedPaths,
        activeRemotePaths,
        collected.localPaths,
        { localPlatform, remotePlatform },
      )
      if (!partitioned.handled) return { kind: 'local' }
      if (partitioned.nonAliased.length === 0) return { kind: 'skipped' }
      if (activeWorkspace === undefined) return { kind: 'skipped' }
      if (!canManageRemoteServer(statusView, sessionParts.serverId)) return { kind: 'skipped' }

      return {
        kind: 'remote',
        gen: mountGeneration,
        sessionGen: sessionGeneration,
        sessionId: main.sessionId,
        serverId: sessionParts.serverId,
        workspaceId: activeWorkspace.workspaceId,
        nonAliased: partitioned.nonAliased,
      }
    }

    const executeRemoteCheck = async (
      ws: WorkspacesServiceExt,
      plan: Extract<RemoteCheckPlan, { readonly kind: 'remote' }>,
      reqSeq: number,
      applySubsetReplay?: (stillValid: readonly string[], unavailable: readonly string[]) => Promise<void>,
    ): Promise<RemoteCheckExecutionResult> => {
      if (
        disposed
        || !active
        || plan.gen !== mountGeneration
        || plan.sessionGen !== sessionGeneration
        || currentMainSessionIdOf(ctx)?.sessionId !== plan.sessionId
      ) {
        return ABORTED_RESPONSE
      }

      const ac = new AbortController()
      inFlightControllers.add(ac)
      try {
        const res = await getApi().workspaceCheckResources(
          plan.serverId,
          plan.workspaceId,
          plan.nonAliased.map((path) => ({ kind: 'dir' as const, path })),
          ac.signal,
        )
        const liveMain = currentMainSessionIdOf(ctx)
        if (
          disposed
          || !active
          || plan.gen !== mountGeneration
          || plan.sessionGen !== sessionGeneration
          || ac.signal.aborted
          || liveMain?.sessionId !== plan.sessionId
        ) {
          return ABORTED_RESPONSE
        }
        if (!res.ok) return ABORTED_RESPONSE

        const liveStatusView = getStatusStore().getSnapshot().view
        if (!canManageRemoteServer(liveStatusView, plan.serverId)) {
          return ABORTED_RESPONSE
        }

        const liveRawItems = ws.list?.getSnapshot()?.items
        const liveItems = Array.isArray(liveRawItems) ? liveRawItems : []
        const liveRawEnvs = ws.environments?.getSnapshot()
        const liveEnvs = Array.isArray(liveRawEnvs) ? liveRawEnvs : []
        const liveCollected = mergeCollectedLocalPaths(
          collectWorkspaceDirectoryPaths(liveItems, liveEnvs),
          collectLocalSessionPaths(ctx),
        )
        const liveLocalPlatform = resolveLocalPlatform(liveStatusView)
        const liveRemotePlatform = resolveRemotePlatform(liveStatusView, plan.serverId)

        const liveWorkspace = liveItems.find(
          (item) =>
            item.workspaceId === plan.workspaceId
            && fromVirtual(item.workspaceId)?.serverId === plan.serverId
            && Array.isArray(item.sessionIds)
            && item.sessionIds.includes(plan.sessionId),
        )
        if (liveWorkspace === undefined) {
          return ABORTED_RESPONSE
        }

        const liveActiveRemotePaths: string[] = []
        const liveActiveSeen = new Set<string>()
        const addLiveActive = (p: string | undefined): void => {
          if (typeof p !== 'string' || p === '' || liveActiveSeen.has(p)) return
          liveActiveSeen.add(p)
          liveActiveRemotePaths.push(p)
        }
        for (const p of liveCollected.remoteByWorkspace.get(liveWorkspace.workspaceId)?.paths ?? []) {
          addLiveActive(p)
        }
        addLiveActive(liveMain.cwd)

        const livePartition = partitionRemoteCheckResources(
          plan.nonAliased,
          liveActiveRemotePaths,
          liveCollected.localPaths,
          { localPlatform: liveLocalPlatform, remotePlatform: liveRemotePlatform },
        )
        if (!livePartition.handled || livePartition.nonAliased.length === 0) {
          return ABORTED_RESPONSE
        }

        const liveNonAliasedSet = new Set(livePartition.nonAliased)
        if (livePartition.nonAliased.length === plan.nonAliased.length) {
          return {
            ok: true,
            value: {
              unavailable: res.unavailable
                .filter((path) => liveNonAliasedSet.has(path))
                .map((path) => ({ kind: 'dir' as const, path })),
            },
          }
        }

        if (applySubsetReplay !== undefined) {
          const stillValid = livePartition.nonAliased.filter(
            (path) => (latestRequestSeqByPath.get(path) ?? 0) <= reqSeq,
          )
          if (stillValid.length > 0) {
            const stillValidSet = new Set(stillValid)
            await applySubsetReplay(
              stillValid,
              res.unavailable.filter((path) => stillValidSet.has(path)),
            )
          }
        }
        return ABORTED_RESPONSE
      } catch {
        return ABORTED_RESPONSE
      } finally {
        inFlightControllers.delete(ac)
      }
    }

    const unhook = (): void => {
      mountGeneration += 1
      abortInFlight()
      latestRequestSeqByPath.clear()
      if (hook === undefined) return
      const current = hook
      hook = undefined
      current.unhook()
    }

    const bindWorkspaces = (ws: WorkspacesServiceExt | undefined): void => {
      if (disposed || !active || ws === undefined) return
      bindSessionSubs()
      const modelObj = isPlainObject(ws.model) ? ws.model as Record<string, unknown> : undefined
      const remoteObj = modelObj !== undefined && isPlainObject(ws.model?.remote)
        ? ws.model.remote as Record<string, unknown>
        : undefined
      if (modelObj !== undefined && remoteObj !== undefined && typeof remoteObj['checkResources'] === 'function') {
        if (hook?.key === modelObj) return
        unhook()
        const originalRemote = remoteObj
        const originalRemoteCheck = originalRemote['checkResources'] as RemoteCheckResourcesFn
        const hasModelCheck = typeof modelObj['checkResources'] === 'function'
        const originalModelCheck = hasModelCheck ? modelObj['checkResources'] as RemoteCheckResourcesFn : undefined
        const hadOwnModelCheck = Object.prototype.hasOwnProperty.call(modelObj, 'checkResources')
        let pendingPreparedResult: RemoteCheckResourcesResponse | undefined
        let pendingRemotePlan: PendingRemotePlan | undefined
        let bypassRemoteProxyOnce = false

        const applySubsetReplay = originalModelCheck !== undefined
          ? async (stillValid: readonly string[], unavailable: readonly string[]): Promise<void> => {
              const prepared: RemoteCheckResourcesResponse = {
                ok: true,
                value: {
                  unavailable: unavailable.map((path) => ({ kind: 'dir' as const, path })),
                },
              }
              pendingPreparedResult = prepared
              let replayPromise: Promise<unknown>
              try {
                replayPromise = originalModelCheck.call(modelObj, {
                  resources: stillValid.map((path) => ({ kind: 'dir' as const, path })),
                })
              } finally {
                pendingPreparedResult = undefined
              }
              await replayPromise
            }
          : undefined

        const wrappedRemoteCheck: RemoteCheckResourcesFn = async function (this: unknown, input: unknown): Promise<unknown> {
          const prepared = pendingPreparedResult
          if (prepared !== undefined) {
            pendingPreparedResult = undefined
            return prepared
          }
          if (bypassRemoteProxyOnce) {
            bypassRemoteProxyOnce = false
            return originalRemoteCheck.call(originalRemote, input)
          }
          const handedOff = pendingRemotePlan
          if (handedOff !== undefined) {
            pendingRemotePlan = undefined
            return executeRemoteCheck(
              ws,
              handedOff.plan,
              handedOff.reqSeq,
              handedOff.viaModelCheck ? applySubsetReplay : undefined,
            )
          }
          const requestedPaths = isPlainObject(input) ? extractRequestedDirPaths(input['resources']) : undefined
          if (requestedPaths === undefined) {
            return originalRemoteCheck.call(originalRemote, input)
          }
          const plan = planRemoteCheck(ws, requestedPaths)
          if (plan.kind === 'local') {
            return originalRemoteCheck.call(originalRemote, input)
          }
          if (plan.kind === 'skipped') return SKIPPED_RESPONSE
          if (plan.kind === 'aborted') return ABORTED_RESPONSE
          return executeRemoteCheck(ws, plan, claimRequestSeq(plan.nonAliased), undefined)
        }

        const proxiedRemote = new Proxy(originalRemote, {
          get(target, prop) {
            if (prop === 'checkResources') return wrappedRemoteCheck
            const value = Reflect.get(target, prop, target)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })

        let installedRemote = false
        let installedModelCheck = false
        let installedModelCheckFn: RemoteCheckResourcesFn | undefined
        try {
          ;(modelObj as { remote: unknown }).remote = proxiedRemote
          installedRemote = true
          if (originalModelCheck !== undefined) {
            const wrappedModelCheck: RemoteCheckResourcesFn = async function (this: unknown, input: unknown): Promise<unknown> {
              const requestedPaths = isPlainObject(input) ? extractRequestedDirPaths(input['resources']) : undefined
              if (requestedPaths === undefined) {
                bypassRemoteProxyOnce = true
                try {
                  return originalModelCheck.call(this, input)
                } finally {
                  bypassRemoteProxyOnce = false
                }
              }
              const plan = planRemoteCheck(ws, requestedPaths)
              if (plan.kind === 'local') {
                bypassRemoteProxyOnce = true
                try {
                  return originalModelCheck.call(this, input)
                } finally {
                  bypassRemoteProxyOnce = false
                }
              }
              if (plan.kind === 'skipped') return EMPTY_OK_RESPONSE
              if (plan.kind === 'aborted') return ABORTED_RESPONSE
              const reqSeq = claimRequestSeq(plan.nonAliased)
              const nextInput = {
                ...(isPlainObject(input) ? input : {}),
                resources: plan.nonAliased.map((path) => ({ kind: 'dir' as const, path })),
              }
              pendingRemotePlan = { plan, reqSeq, viaModelCheck: true }
              try {
                return originalModelCheck.call(this, nextInput)
              } finally {
                pendingRemotePlan = undefined
              }
            }
            try {
              modelObj['checkResources'] = wrappedModelCheck
              installedModelCheck = true
              installedModelCheckFn = wrappedModelCheck
            } catch {
            }
          }
          hook = {
            key: modelObj,
            unhook: () => {
              if (installedRemote && (modelObj as { remote: unknown }).remote === proxiedRemote) {
                try {
                  ;(modelObj as { remote: unknown }).remote = originalRemote
                } catch {
                }
              }
              if (installedModelCheck && installedModelCheckFn !== undefined && modelObj['checkResources'] === installedModelCheckFn) {
                try {
                  if (hadOwnModelCheck) {
                    modelObj['checkResources'] = originalModelCheck
                  } else {
                    delete modelObj['checkResources']
                  }
                } catch {
                }
              }
            },
          }
          return
        } catch {
        }
      }
      if (typeof ws.checkResources === 'function') {
        const serviceTarget = ws as unknown as Record<string, unknown>
        if (hook?.key === serviceTarget) return
        unhook()
        const original = ws.checkResources as ServiceCheckResourcesFn
        const hadOwn = Object.prototype.hasOwnProperty.call(serviceTarget, 'checkResources')
        const wrapped: ServiceCheckResourcesFn = async function (this: unknown, resources: unknown): Promise<unknown> {
          const requestedPaths = extractRequestedDirPaths(resources)
          if (requestedPaths === undefined) {
            return original.call(this, resources)
          }
          const plan = planRemoteCheck(ws, requestedPaths)
          if (plan.kind === 'local') {
            return original.call(this, resources)
          }
          if (plan.kind === 'skipped') return true
          if (plan.kind === 'aborted') return false
          const res = await executeRemoteCheck(ws, plan, claimRequestSeq(plan.nonAliased), undefined)
          return res.ok
        }
        try {
          serviceTarget['checkResources'] = wrapped
          hook = {
            key: serviceTarget,
            unhook: () => {
              if (serviceTarget['checkResources'] === wrapped) {
                try {
                  if (hadOwn) {
                    serviceTarget['checkResources'] = original
                  } else {
                    delete serviceTarget['checkResources']
                  }
                } catch {
                }
              }
            },
          }
        } catch {
        }
      }
    }

    const attach = (): void => {
      bindSessionSubs()
      bindWorkspaces(ctx.get('workspaces') as WorkspacesServiceExt | undefined)
      if (hook !== undefined || workspacesFiber !== undefined || typeof ctx.inject !== 'function') return
      try {
        workspacesFiber = ctx.inject(['workspaces'], (scoped) => {
          bindSessionSubs()
          bindWorkspaces(scoped.get('workspaces') as WorkspacesServiceExt | undefined)
        }) as unknown as { dispose?: () => unknown } | undefined
        if (disposed || !active) {
          disposeHandle(workspacesFiber)
          workspacesFiber = undefined
        }
      } catch {
      }
    }

    const detach = (): void => {
      cleanupSessionSubs()
      lastMainSessionId = undefined
      disposeHandle(workspacesFiber)
      workspacesFiber = undefined
      unhook()
    }

    const syncRole = (refetch = false): void => {
      const generation = ++roleGeneration
      void probeRole(refetch).then((role) => {
        if (disposed || generation !== roleGeneration) return
        const nextActive = role === 'client' || role === 'peer'
        active = nextActive
        if (active) {
          attach()
        } else {
          detach()
        }
      })
    }

    const onConfigChanged = (): void => {
      syncRole(true)
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(CLIENT_CONFIG_CHANGED_EVENT, onConfigChanged)
    }

    syncRole(false)

    return () => {
      disposed = true
      active = false
      roleGeneration += 1
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(CLIENT_CONFIG_CHANGED_EVENT, onConfigChanged)
      }
      detach()
    }
  }, 'dsh-zen-remote: remote check resources')
}
