import { stat as fsStat, realpath as fsRealpath } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { isFullyQualifiedPath } from './client-data/remote-path.js'
import { withPeer } from './owner-peer.js'
import { isPlainObject } from './plain-object.js'
import {
  createRemoteDirectory,
  listRemoteDirectory,
  RemoteFsError,
  resolveAllowedRoots,
  validateRemoteDirectoryPath,
  type RemoteFsLimiter,
  type RemoteFsPolicy,
} from './remote-fs.js'
import type { ShareStore } from './share-store.js'

export interface RelayWorkspaceGateway {
  invoke(call: { namespace: string; method: string; args: unknown; signal?: AbortSignal; peer?: unknown }): Promise<unknown>
  stream(call: { namespace: string; method: string; args: unknown; signal?: AbortSignal; peer?: unknown }): Promise<AsyncIterable<unknown>>
}

export interface WorkspaceSnapshot {
  readonly workspaces: ReadonlyMap<string, Record<string, unknown>>
  readonly environments: ReadonlyMap<string, Record<string, unknown>>
}

export interface RelayWorkspacePolicy extends RemoteFsPolicy {
  readonly allow: boolean
}

export interface RelayWorkspaceHandlerOptions {
  readonly prefix: string
  readonly gateway: RelayWorkspaceGateway
  readonly store: ShareStore
  readonly getPeer?: () => unknown
  readonly getPolicy: () => RelayWorkspacePolicy
  readonly fsLimiter?: RemoteFsLimiter
  readonly checkSessionActivity?: (sessionId: string, signal: AbortSignal) => Promise<readonly unknown[]>
  readonly readBody: (req: IncomingMessage, res: ServerResponse) => Promise<Record<string, unknown> | undefined>
  readonly sendJson: (res: ServerResponse, status: number, body: unknown) => void
  readonly acquireInvokeSlot: (device: string) => (() => void) | null
}

const MAX_ACTIVE_SESSIONS = 20
const WORKSPACE_DISABLED_MESSAGE = 'Remote workspace management is disabled on this host'
const INVALID_RESOURCES_MESSAGE = 'One or more directory paths are invalid or outside allowed roots'
const FOLLOW_TERMINATED_MESSAGE = 'Workspace follow stream terminated before deletion'
const DSH_ERROR_CODE = /^[a-z][a-zA-Z-]*\/[a-zA-Z-]+$/

function pathApiFor(platform: NodeJS.Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function normalizePathKey(rawPath: string, platform: NodeJS.Platform): string {
  const normalized = pathApiFor(platform).resolve(rawPath)
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized
}

export function collectStoredResourcePaths(
  workspace: Record<string, unknown> | undefined,
  environment: Record<string, unknown> | undefined,
): ReadonlySet<string> {
  const paths = new Set<string>()
  if (workspace !== undefined && typeof workspace.path === 'string' && workspace.path !== '') {
    paths.add(workspace.path)
  }
  if (environment !== undefined && Array.isArray(environment.resources)) {
    for (const entry of environment.resources) {
      if (isPlainObject(entry) && entry.kind === 'dir' && typeof entry.path === 'string' && entry.path !== '') {
        paths.add(entry.path)
      }
    }
  }
  return paths
}

export async function readWorkspaceSnapshot(
  gateway: Pick<RelayWorkspaceGateway, 'stream'>,
  getPeer: (() => unknown) | undefined,
  signal: AbortSignal,
): Promise<WorkspaceSnapshot> {
  const streamAbort = new AbortController()
  const onParentAbort = (): void => {
    streamAbort.abort()
  }
  if (signal.aborted) {
    streamAbort.abort()
  } else {
    signal.addEventListener('abort', onParentAbort, { once: true })
  }
  try {
    const iterable = await gateway.stream(withPeer({
      namespace: 'workspace',
      method: 'follow',
      args: {},
      signal: streamAbort.signal,
    }, getPeer))
    const workspaces = new Map<string, Record<string, unknown>>()
    const environments = new Map<string, Record<string, unknown>>()
    for await (const frame of iterable) {
      if (!isPlainObject(frame) || frame.type !== 'baseline') break
      const value = isPlainObject(frame.value) ? frame.value : undefined
      if (value !== undefined && Array.isArray(value.items)) {
        for (const item of value.items) {
          if (isPlainObject(item) && typeof item.workspaceId === 'string' && item.workspaceId !== '') {
            workspaces.set(item.workspaceId, item)
          }
        }
      }
      if (value !== undefined && Array.isArray(value.environments)) {
        for (const env of value.environments) {
          if (isPlainObject(env) && typeof env.environmentId === 'string' && env.environmentId !== '') {
            environments.set(env.environmentId, env)
          }
        }
      }
      break
    }
    return { workspaces, environments }
  } finally {
    signal.removeEventListener('abort', onParentAbort)
    streamAbort.abort()
  }
}

function runWithFsLimiter<T>(limiter: RemoteFsLimiter | undefined, fn: () => Promise<T>): Promise<T> {
  return limiter !== undefined ? limiter.run(fn) : fn()
}

interface LiveWorkspaceTracker {
  readonly workspaces: ReadonlyMap<string, Record<string, unknown>>
  readonly environments: ReadonlyMap<string, Record<string, unknown>>
  readonly sessionIds: ReadonlySet<string>
  isHealthy(): boolean
  isPresent(): boolean
  markDeleteDispatched(): void
  waitForRemove(timeoutMs?: number): Promise<void>
  close(): void
}

async function openLiveWorkspaceTracker(
  gateway: Pick<RelayWorkspaceGateway, 'stream'>,
  getPeer: (() => unknown) | undefined,
  workspaceId: string,
  signal: AbortSignal,
): Promise<LiveWorkspaceTracker> {
  const streamAbort = new AbortController()
  let healthy = true
  let endedReason: string | null = null
  let removeSeen = false
  let deleteDispatched = false
  let resolveRemove!: () => void
  const removePromise = new Promise<void>((resolve) => {
    resolveRemove = resolve
  })
  const markRemoveSeen = (): void => {
    if (removeSeen) return
    removeSeen = true
    resolveRemove()
  }
  const onParentAbort = (): void => {
    streamAbort.abort()
    resolveRemove()
  }
  if (signal.aborted) {
    streamAbort.abort()
    resolveRemove()
  } else {
    signal.addEventListener('abort', onParentAbort, { once: true })
  }

  const workspaces = new Map<string, Record<string, unknown>>()
  const environments = new Map<string, Record<string, unknown>>()
  const sessionIds = new Set<string>()
  const addSessionIds = (ws: Record<string, unknown>): void => {
    if (!Array.isArray(ws.sessionIds)) return
    for (const id of ws.sessionIds) {
      if (typeof id === 'string' && id !== '') sessionIds.add(id)
    }
  }
  const applyFrame = (frame: unknown): boolean => {
    if (!isPlainObject(frame)) return false
    if (frame.type === 'baseline') {
      const value = isPlainObject(frame.value) ? frame.value : undefined
      if (value !== undefined && Array.isArray(value.items)) {
        for (const item of value.items) {
          if (isPlainObject(item) && typeof item.workspaceId === 'string' && item.workspaceId !== '') {
            workspaces.set(item.workspaceId, item)
            if (item.workspaceId === workspaceId) addSessionIds(item)
          }
        }
      }
      if (value !== undefined && Array.isArray(value.environments)) {
        for (const env of value.environments) {
          if (isPlainObject(env) && typeof env.environmentId === 'string' && env.environmentId !== '') {
            environments.set(env.environmentId, env)
          }
        }
      }
      return true
    }
    if (frame.type === 'upsert' && isPlainObject(frame.workspace) && typeof frame.workspace.workspaceId === 'string') {
      workspaces.set(frame.workspace.workspaceId, frame.workspace)
      if (frame.workspace.workspaceId === workspaceId) addSessionIds(frame.workspace)
    } else if (frame.type === 'remove' && typeof frame.workspaceId === 'string') {
      workspaces.delete(frame.workspaceId)
      if (frame.workspaceId === workspaceId) markRemoveSeen()
    } else if (frame.type === 'replace' && isPlainObject(frame.value) && Array.isArray(frame.value.items)) {
      let seenTarget = false
      for (const item of frame.value.items) {
        if (isPlainObject(item) && typeof item.workspaceId === 'string' && item.workspaceId !== '') {
          workspaces.set(item.workspaceId, item)
          if (item.workspaceId === workspaceId) {
            seenTarget = true
            addSessionIds(item)
          }
        }
      }
      if (!seenTarget) {
        workspaces.delete(workspaceId)
        markRemoveSeen()
      }
    }
    return false
  }

  let closed = false
  let iterable: AsyncIterable<unknown>
  try {
    iterable = await gateway.stream(withPeer({
      namespace: 'workspace',
      method: 'follow',
      args: {},
      signal: streamAbort.signal,
    }, getPeer))
  } catch (error) {
    signal.removeEventListener('abort', onParentAbort)
    streamAbort.abort()
    throw error
  }

  const iterator = iterable[Symbol.asyncIterator]()
  let baselineSeen = false
  try {
    while (!baselineSeen) {
      const step = await iterator.next()
      if (step.done) {
        healthy = false
        endedReason = 'Workspace follow stream ended before baseline'
        resolveRemove()
        break
      }
      if (applyFrame(step.value)) {
        baselineSeen = true
      }
    }
  } catch (error) {
    signal.removeEventListener('abort', onParentAbort)
    streamAbort.abort()
    try { void Promise.resolve(iterator.return?.()).catch(() => {}) } catch {}
    throw error
  }

  if (baselineSeen) {
    void (async () => {
      try {
        while (!closed && !streamAbort.signal.aborted) {
          const step = await iterator.next()
          if (step.done) {
            if (!closed && !(deleteDispatched && removeSeen)) {
              healthy = false
              endedReason = 'Workspace follow stream ended unexpectedly'
            }
            resolveRemove()
            break
          }
          applyFrame(step.value)
        }
      } catch (error) {
        if (!closed) {
          healthy = false
          endedReason = errorMessageOf(error)
        }
        resolveRemove()
      }
    })()
  }

  const close = (): void => {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', onParentAbort)
    streamAbort.abort()
    resolveRemove()
    try { void Promise.resolve(iterator.return?.()).catch(() => {}) } catch {}
  }

  const waitForRemove = async (timeoutMs = 500): Promise<void> => {
    if (removeSeen || closed || streamAbort.signal.aborted || !healthy) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        removePromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const isHealthy = (): boolean => healthy && endedReason === null
  const isPresent = (): boolean => workspaces.has(workspaceId)
  const markDeleteDispatched = (): void => {
    deleteDispatched = true
  }

  return { workspaces, environments, sessionIds, isHealthy, isPresent, markDeleteDispatched, waitForRemove, close }
}

export async function buildExistingPathKeys(
  storedPaths: ReadonlySet<string>,
  platform: NodeJS.Platform,
): Promise<ReadonlySet<string>> {
  const keys = new Set<string>()
  const pathApi = pathApiFor(platform)
  for (const raw of storedPaths) {
    keys.add(normalizePathKey(raw, platform))
    if (isFullyQualifiedPath(raw, platform)) {
      try {
        const canonical = await fsRealpath(pathApi.resolve(raw))
        keys.add(normalizePathKey(canonical, platform))
      } catch {
      }
    }
  }
  return keys
}

export async function isExistingStoredPath(
  candidate: string,
  existingKeys: ReadonlySet<string>,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (existingKeys.size === 0) return false
  if (existingKeys.has(normalizePathKey(candidate, platform))) return true
  if (isFullyQualifiedPath(candidate, platform)) {
    try {
      const canonical = await fsRealpath(pathApiFor(platform).resolve(candidate))
      return existingKeys.has(normalizePathKey(canonical, platform))
    } catch {
    }
  }
  return false
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message
  return typeof error === 'string' && error !== '' ? error : 'Unexpected error'
}

function errorCodeOf(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && DSH_ERROR_CODE.test(code)) return code
  }
  return 'internal'
}

function httpStatusForErrorCode(code: string): number {
  switch (code) {
    case 'workspace/not-found':
      return 404
    case 'workspace/sessions-active':
    case 'workspace/name-conflict':
      return 409
    case 'forbidden-method':
      return 403
    case 'too-many-invokes':
      return 429
    case 'gateway/bad-request':
    case 'workspace/invalid-path':
    case 'workspace/environment-resources-invalid':
    case 'directory-picker/unreadable':
    case 'directory-picker/exists':
    case 'directory-picker/create-failed':
    case 'directory-picker/unavailable':
      return 400
    default:
      return 500
  }
}

function extractExplicitInvalidPaths(error: unknown): string[] | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const details = (error as { details?: unknown }).details
  if (!isPlainObject(details) || !Array.isArray(details.invalidPaths)) return undefined
  const out: string[] = []
  for (const item of details.invalidPaths) {
    if (typeof item === 'string' && item !== '') out.push(item)
    else if (isPlainObject(item) && typeof item.path === 'string' && item.path !== '') out.push(item.path)
  }
  return out
}

async function findPhysicalDuplicatePaths(
  entries: readonly { readonly path: string; readonly rawPath?: string }[],
  platform: NodeJS.Platform,
): Promise<string[]> {
  const pathApi = pathApiFor(platform)
  const seen = new Set<string>()
  const reported = new Set<string>()
  const duplicates: string[] = []
  for (const entry of entries) {
    let key = normalizePathKey(entry.path, platform)
    if (isFullyQualifiedPath(entry.path, platform)) {
      try {
        const canonical = await fsRealpath(pathApi.resolve(entry.path))
        key = normalizePathKey(canonical, platform)
      } catch {
      }
    }
    if (seen.has(key)) {
      if (!reported.has(key)) {
        reported.add(key)
        duplicates.push(entry.rawPath ?? entry.path)
      }
    } else {
      seen.add(key)
    }
  }
  return duplicates
}

function parseDirResources(raw: unknown): { ok: true; resources: Array<{ kind: 'dir'; path: string }> } | { ok: false } {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false }
  const out: Array<{ kind: 'dir'; path: string }> = []
  for (const entry of raw) {
    if (!isPlainObject(entry) || entry.kind !== 'dir' || typeof entry.path !== 'string' || entry.path === '') {
      return { ok: false }
    }
    out.push({ kind: 'dir', path: entry.path })
  }
  return { ok: true, resources: out }
}

function unwrapWorkspace(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined
  if (isPlainObject(value.workspace) && typeof value.workspace.workspaceId === 'string') return value.workspace
  if (typeof value.workspaceId === 'string') return value
  return undefined
}

function extractSessionItems(value: unknown): Record<string, unknown>[] {
  const list = Array.isArray(value)
    ? value
    : isPlainObject(value) && Array.isArray(value.items)
      ? value.items
      : []
  return list.filter(isPlainObject)
}

function sessionTitleOf(item: Record<string, unknown>): string {
  if (typeof item.title === 'string') return item.title
  if (isPlainObject(item.projections) && isPlainObject(item.projections.values)) {
    const values = item.projections.values
    if (typeof values.title === 'string') return values.title
    if (isPlainObject(values.sessionListMetadata) && typeof values.sessionListMetadata.title === 'string') {
      return values.sessionListMetadata.title
    }
  }
  return ''
}

function isSessionActive(item: Record<string, unknown>): boolean {
  return item.running === true || item.status === 'running' || item.active === true
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' ? value : undefined
}

async function isReadableDirectory(targetPath: string, platform: NodeJS.Platform): Promise<boolean> {
  if (!isFullyQualifiedPath(targetPath, platform)) return false
  try {
    const st = await fsStat(pathApiFor(platform).resolve(targetPath))
    return st.isDirectory()
  } catch {
    return false
  }
}

export function createRelayWorkspaceHandler(options: RelayWorkspaceHandlerOptions): (
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
) => Promise<boolean> {
  const fsListPath = `${options.prefix}/v1/fs/list`
  const fsMkdirPath = `${options.prefix}/v1/fs/mkdir`
  const wsCreatePath = `${options.prefix}/v1/workspaces/create`
  const wsCheckResourcesPath = `${options.prefix}/v1/workspaces/check-resources`
  const wsEditPath = `${options.prefix}/v1/workspaces/edit`
  const wsDeletePath = `${options.prefix}/v1/workspaces/delete`
  const handledPaths = new Set([
    fsListPath,
    fsMkdirPath,
    wsCreatePath,
    wsCheckResourcesPath,
    wsEditPath,
    wsDeletePath,
  ])

  const workspaceLocks = new Map<string, Promise<void>>()
  const withWorkspaceLock = async <T>(workspaceId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = workspaceLocks.get(workspaceId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => current, () => current)
    workspaceLocks.set(workspaceId, tail)
    await prev.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (workspaceLocks.get(workspaceId) === tail) {
        workspaceLocks.delete(workspaceId)
      }
    }
  }

  const sendSafe = (res: ServerResponse, status: number, body: unknown): void => {
    if (res.writableEnded || res.destroyed || res.headersSent) return
    options.sendJson(res, status, body)
  }

  return async function handleRelayWorkspace(req, res, pathname): Promise<boolean> {
    if (req.method !== 'POST' || !handledPaths.has(pathname)) return false

    const policy = options.getPolicy()
    if (policy.allow !== true) {
      sendSafe(res, 403, { ok: false, error: { code: 'forbidden-method', message: WORKSPACE_DISABLED_MESSAGE } })
      return true
    }

    const device = headerValue(req, 'x-zen-remote-device') ?? ''
    const releaseSlot = options.acquireInvokeSlot(device)
    if (releaseSlot === null) {
      sendSafe(res, 429, { ok: false, error: { code: 'too-many-invokes', message: 'Too many concurrent requests' } })
      return true
    }

    const hangUp = new AbortController()
    const onClientGone = (): void => {
      if (!res.writableEnded) hangUp.abort()
    }
    res.on('close', onClientGone)

    try {
      const body = await options.readBody(req, res)
      if (body === undefined) return true
      const platform = policy.platform ?? process.platform
      const fsPolicy: RemoteFsPolicy = {
        allowedRoots: policy.allowedRoots,
        platform,
        homeDir: policy.homeDir,
        maxEntries: policy.maxEntries,
        timeoutMs: policy.timeoutMs,
      }

      if (pathname === fsListPath) {
        if (body.path !== undefined && typeof body.path !== 'string') {
          sendSafe(res, 400, { ok: false, error: { code: 'gateway/bad-request', message: 'path must be a string' } })
          return true
        }
        if (body.includeHidden !== undefined && typeof body.includeHidden !== 'boolean') {
          sendSafe(res, 400, { ok: false, error: { code: 'gateway/bad-request', message: 'includeHidden must be a boolean' } })
          return true
        }
        try {
          const listing = await listRemoteDirectory(body.path, fsPolicy, {
            includeHidden: body.includeHidden === true,
            signal: hangUp.signal,
            limiter: options.fsLimiter,
          })
          sendSafe(res, 200, { ok: true, listing })
        } catch (error) {
          if (error instanceof RemoteFsError) {
            sendSafe(res, httpStatusForErrorCode(error.code), {
              ok: false,
              error: { code: error.code, message: error.message, details: error.details },
            })
            return true
          }
          sendSafe(res, 500, { ok: false, error: { code: 'internal', message: errorMessageOf(error) } })
        }
        return true
      }

      if (pathname === fsMkdirPath) {
        if (typeof body.path !== 'string' || typeof body.name !== 'string') {
          sendSafe(res, 400, { ok: false, error: { code: 'gateway/bad-request', message: 'path and name must be strings' } })
          return true
        }
        try {
          const createdPath = await createRemoteDirectory(body.path, body.name, fsPolicy, {
            signal: hangUp.signal,
            limiter: options.fsLimiter,
          })
          sendSafe(res, 200, { ok: true, path: createdPath })
        } catch (error) {
          if (error instanceof RemoteFsError) {
            sendSafe(res, httpStatusForErrorCode(error.code), {
              ok: false,
              error: { code: error.code, message: error.message, details: error.details },
            })
            return true
          }
          sendSafe(res, 500, { ok: false, error: { code: 'internal', message: errorMessageOf(error) } })
        }
        return true
      }

      if (pathname === wsCreatePath) {
        if (typeof body.path !== 'string' || body.path === '') {
          sendSafe(res, 400, { ok: false, error: { code: 'workspace/invalid-path', message: 'path must be a non-empty string' } })
          return true
        }
        if (body.title !== undefined && typeof body.title !== 'string') {
          sendSafe(res, 400, { ok: false, error: { code: 'gateway/bad-request', message: 'title must be a string' } })
          return true
        }
        let canonicalPath: string
        try {
          canonicalPath = await runWithFsLimiter(options.fsLimiter, () =>
            validateRemoteDirectoryPath(body.path as string, fsPolicy, { signal: hangUp.signal }),
          )
        } catch (error) {
          if (error instanceof RemoteFsError && error.code === 'too-many-invokes') {
            sendSafe(res, 429, { ok: false, error: { code: error.code, message: error.message } })
            return true
          }
          const code = error instanceof RemoteFsError && error.code === 'directory-picker/unavailable'
            ? error.code
            : 'workspace/invalid-path'
          sendSafe(res, 400, { ok: false, error: { code, message: errorMessageOf(error) } })
          return true
        }
        if (hangUp.signal.aborted) return true
        let createdFlag = true
        let workspace: Record<string, unknown> | undefined
        try {
          const created = await options.gateway.invoke(withPeer({
            namespace: 'workspace',
            method: 'create',
            args: { request: { path: canonicalPath } },
            signal: hangUp.signal,
          }, options.getPeer))
          if (isPlainObject(created) && typeof created.created === 'boolean') {
            createdFlag = created.created
          }
          workspace = unwrapWorkspace(created)
        } catch (error) {
          const code = errorCodeOf(error)
          sendSafe(res, httpStatusForErrorCode(code), { ok: false, error: { code, message: errorMessageOf(error) } })
          return true
        }
        const workspaceId = workspace !== undefined && typeof workspace.workspaceId === 'string'
          ? workspace.workspaceId
          : undefined
        if (workspace === undefined || workspaceId === undefined || workspaceId === '') {
          sendSafe(res, 500, { ok: false, error: { code: 'internal', message: 'Host did not return a workspace' } })
          return true
        }
        if (!createdFlag) {
          sendSafe(res, 200, { ok: true, created: false, workspace, sessionId: null })
          return true
        }
        let currentWorkspace = workspace
        return await withWorkspaceLock(workspaceId, async () => {
          if (hangUp.signal.aborted) return true
          let renameError: string | undefined
          const trimmedTitle = typeof body.title === 'string' ? body.title.trim() : ''
          const currentTitle = typeof currentWorkspace.title === 'string' ? currentWorkspace.title : ''
          if (trimmedTitle !== '' && trimmedTitle !== currentTitle) {
            try {
              const renamed = await options.gateway.invoke(withPeer({
                namespace: 'workspace',
                method: 'rename',
                args: { request: { workspaceId, title: trimmedTitle } },
                signal: hangUp.signal,
              }, options.getPeer))
              currentWorkspace = unwrapWorkspace(renamed) ?? currentWorkspace
            } catch (error) {
              renameError = errorMessageOf(error)
            }
          }
          if (hangUp.signal.aborted) return true
          try {
            const sessionResult = await options.gateway.invoke(withPeer({
              namespace: 'session',
              method: 'create',
              args: { request: { workspaceId } },
              signal: hangUp.signal,
            }, options.getPeer))
            if (hangUp.signal.aborted) return true
            const sessionId = isPlainObject(sessionResult) && typeof sessionResult.sessionId === 'string' && sessionResult.sessionId !== ''
              ? sessionResult.sessionId
              : undefined
            if (sessionId === undefined) {
              sendSafe(res, 200, {
                ok: true,
                created: true,
                workspace: currentWorkspace,
                sessionId: null,
                ...(renameError !== undefined ? { renameError } : {}),
                initialSessionError: 'Host did not return a session id',
              })
              return true
            }
            options.store.share(sessionId)
            sendSafe(res, 200, {
              ok: true,
              created: true,
              workspace: currentWorkspace,
              sessionId,
              ...(renameError !== undefined ? { renameError } : {}),
            })
          } catch (error) {
            sendSafe(res, 200, {
              ok: true,
              created: true,
              workspace: currentWorkspace,
              sessionId: null,
              ...(renameError !== undefined ? { renameError } : {}),
              initialSessionError: errorMessageOf(error),
            })
          }
          return true
        })
      }

      if (pathname === wsCheckResourcesPath) {
        const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId !== '' ? body.workspaceId : undefined
        if (workspaceId === undefined) {
          sendSafe(res, 400, { ok: false, error: { code: 'gateway/bad-request', message: 'workspaceId is required' } })
          return true
        }
        const parsedResources = parseDirResources(body.resources)
        if (!parsedResources.ok) {
          sendSafe(res, 400, { ok: false, error: { code: 'gateway/bad-request', message: 'resources must be a non-empty array of dir entries' } })
          return true
        }
        let snapshot: WorkspaceSnapshot
        try {
          snapshot = await readWorkspaceSnapshot(options.gateway, options.getPeer, hangUp.signal)
        } catch (error) {
          sendSafe(res, 500, { ok: false, error: { code: 'internal', message: errorMessageOf(error) } })
          return true
        }
        const workspace = snapshot.workspaces.get(workspaceId)
        if (workspace === undefined) {
          sendSafe(res, 404, { ok: false, error: { code: 'workspace/not-found', message: `Workspace "${workspaceId}" not found` } })
          return true
        }
        const defaultEnvId = typeof workspace.defaultEnvironmentId === 'string' && workspace.defaultEnvironmentId !== ''
          ? workspace.defaultEnvironmentId
          : undefined
        const environment = defaultEnvId !== undefined ? snapshot.environments.get(defaultEnvId) : undefined
        const storedPaths = collectStoredResourcePaths(workspace, environment)
        let unavailable: string[]
        try {
          unavailable = await runWithFsLimiter(options.fsLimiter, async () => {
            const existingKeys = await buildExistingPathKeys(storedPaths, platform)
            let resolvedRoots: readonly string[] | undefined
            let rootsUnavailable = false
            const result: string[] = []
            for (const resource of parsedResources.resources) {
              if (hangUp.signal.aborted) {
                throw new RemoteFsError('directory-picker/unreadable', 'Directory operation was aborted')
              }
              if (await isExistingStoredPath(resource.path, existingKeys, platform)) {
                if (!(await isReadableDirectory(resource.path, platform))) {
                  result.push(resource.path)
                }
                continue
              }
              if (rootsUnavailable) {
                result.push(resource.path)
                continue
              }
              try {
                if (resolvedRoots === undefined) {
                  resolvedRoots = await resolveAllowedRoots(fsPolicy.allowedRoots, { platform, signal: hangUp.signal })
                }
                await validateRemoteDirectoryPath(resource.path, fsPolicy, { signal: hangUp.signal, resolvedRoots })
              } catch (error) {
                if (hangUp.signal.aborted) {
                  throw new RemoteFsError('directory-picker/unreadable', 'Directory operation was aborted')
                }
                if (error instanceof RemoteFsError && error.code === 'directory-picker/unavailable') {
                  rootsUnavailable = true
                }
                result.push(resource.path)
              }
            }
            return result
          })
        } catch (error) {
          if (error instanceof RemoteFsError && error.code === 'too-many-invokes') {
            sendSafe(res, 429, { ok: false, error: { code: error.code, message: error.message } })
            return true
          }
          if (hangUp.signal.aborted) {
            sendSafe(res, 400, { ok: false, error: { code: 'directory-picker/unreadable', message: 'Directory operation was aborted' } })
            return true
          }
          sendSafe(res, 500, { ok: false, error: { code: 'internal', message: errorMessageOf(error) } })
          return true
        }
        sendSafe(res, 200, { ok: true, unavailable })
        return true
      }

      if (pathname === wsEditPath) {
        const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId !== '' ? body.workspaceId : undefined
        if (workspaceId === undefined) {
          sendSafe(res, 400, {
            ok: false,
            renamed: false,
            foldersUpdated: false,
            error: { code: 'gateway/bad-request', message: 'workspaceId is required' },
          })
          return true
        }
        if (body.title !== undefined && (typeof body.title !== 'string' || body.title.trim() === '')) {
          sendSafe(res, 400, {
            ok: false,
            renamed: false,
            foldersUpdated: false,
            error: { code: 'gateway/bad-request', message: 'Workspace title must be a non-empty string' },
          })
          return true
        }
        return await withWorkspaceLock(workspaceId, async () => {
          let snapshot: WorkspaceSnapshot
          try {
            snapshot = await readWorkspaceSnapshot(options.gateway, options.getPeer, hangUp.signal)
          } catch (error) {
            sendSafe(res, 500, {
              ok: false,
              renamed: false,
              foldersUpdated: false,
              error: { code: 'internal', message: errorMessageOf(error) },
            })
            return true
          }
          const existingWorkspace = snapshot.workspaces.get(workspaceId)
          if (existingWorkspace === undefined) {
            sendSafe(res, 404, {
              ok: false,
              renamed: false,
              foldersUpdated: false,
              error: { code: 'workspace/not-found', message: `Workspace "${workspaceId}" not found` },
            })
            return true
          }

          const hostResolvedEnvId = typeof existingWorkspace.defaultEnvironmentId === 'string' && existingWorkspace.defaultEnvironmentId !== ''
            ? existingWorkspace.defaultEnvironmentId
            : undefined
          const currentTitle = typeof existingWorkspace.title === 'string' ? existingWorkspace.title : ''
          const environment = hostResolvedEnvId !== undefined ? snapshot.environments.get(hostResolvedEnvId) : undefined
          const storedPaths = collectStoredResourcePaths(existingWorkspace, environment)
          let existingKeys: ReadonlySet<string>
          try {
            existingKeys = await runWithFsLimiter(options.fsLimiter, () => buildExistingPathKeys(storedPaths, platform))
          } catch (error) {
            if (error instanceof RemoteFsError && error.code === 'too-many-invokes') {
              sendSafe(res, 429, {
                ok: false,
                renamed: false,
                foldersUpdated: false,
                error: { code: error.code, message: error.message },
              })
              return true
            }
            sendSafe(res, 500, {
              ok: false,
              renamed: false,
              foldersUpdated: false,
              error: { code: 'internal', message: errorMessageOf(error) },
            })
            return true
          }

          let workspace: Record<string, unknown> = existingWorkspace
          let updatedEnvironment: Record<string, unknown> | undefined
          let renamed = false
          let foldersUpdated = false

          const trimmedTitle = typeof body.title === 'string' ? body.title.trim() : undefined
          if (trimmedTitle !== undefined && trimmedTitle !== currentTitle) {
            if (hangUp.signal.aborted) return true
            try {
              const renameResult = await options.gateway.invoke(withPeer({
                namespace: 'workspace',
                method: 'rename',
                args: { request: { workspaceId, title: trimmedTitle } },
                signal: hangUp.signal,
              }, options.getPeer))
              workspace = unwrapWorkspace(renameResult) ?? { ...workspace, title: trimmedTitle }
              renamed = true
            } catch (error) {
              const code = errorCodeOf(error)
              sendSafe(res, httpStatusForErrorCode(code), {
                ok: false,
                renamed: false,
                foldersUpdated: false,
                error: { code, message: errorMessageOf(error) },
              })
              return true
            }
          }

          if (body.resources !== undefined) {
            const parsedResources = parseDirResources(body.resources)
            if (!parsedResources.ok) {
              sendSafe(res, 400, {
                ok: false,
                renamed,
                foldersUpdated: false,
                error: {
                  code: 'workspace/environment-resources-invalid',
                  message: 'resources must be a non-empty array of dir entries',
                  invalidPaths: [],
                },
              })
              return true
            }
            if (hostResolvedEnvId === undefined) {
              sendSafe(res, 400, {
                ok: false,
                renamed,
                foldersUpdated: false,
                error: {
                  code: 'workspace/environment-resources-invalid',
                  message: 'Workspace has no default environment',
                  invalidPaths: [],
                },
              })
              return true
            }
            let invalidPaths: string[]
            let duplicatePaths: string[]
            let primaryUnavailablePath: string | undefined
            let normalizedEntries: Array<{ readonly resource: { readonly kind: 'dir'; readonly path: string }; readonly rawPath: string }>
            try {
              const validated = await runWithFsLimiter(options.fsLimiter, async () => {
                let resolvedRoots: readonly string[] | undefined
                let rootsUnavailable = false
                const bad: string[] = []
                const entries: Array<{ readonly resource: { readonly kind: 'dir'; readonly path: string }; readonly rawPath: string }> = []
                for (const resource of parsedResources.resources) {
                  if (await isExistingStoredPath(resource.path, existingKeys, platform)) {
                    entries.push({ resource: { kind: 'dir', path: resource.path }, rawPath: resource.path })
                    continue
                  }
                  if (rootsUnavailable) {
                    bad.push(resource.path)
                    continue
                  }
                  try {
                    if (resolvedRoots === undefined) {
                      resolvedRoots = await resolveAllowedRoots(fsPolicy.allowedRoots, { platform, signal: hangUp.signal })
                    }
                    const canonical = await validateRemoteDirectoryPath(resource.path, fsPolicy, {
                      signal: hangUp.signal,
                      resolvedRoots,
                    })
                    entries.push({ resource: { kind: 'dir', path: canonical }, rawPath: resource.path })
                  } catch (error) {
                    if (error instanceof RemoteFsError && error.code === 'directory-picker/unavailable') {
                      rootsUnavailable = true
                    }
                    bad.push(resource.path)
                  }
                }
                const dupes = bad.length === 0
                  ? await findPhysicalDuplicatePaths(
                    entries.map((entry) => ({ path: entry.resource.path, rawPath: entry.rawPath })),
                    platform,
                  )
                  : []
                let unreadablePrimary: string | undefined
                if (bad.length === 0 && dupes.length === 0) {
                  const primary = entries[0]
                  if (primary !== undefined && !(await isReadableDirectory(primary.resource.path, platform))) {
                    unreadablePrimary = primary.rawPath
                  }
                }
                return {
                  invalidPaths: bad,
                  duplicatePaths: dupes,
                  primaryUnavailablePath: unreadablePrimary,
                  normalizedEntries: entries,
                }
              })
              invalidPaths = validated.invalidPaths
              duplicatePaths = validated.duplicatePaths
              primaryUnavailablePath = validated.primaryUnavailablePath
              normalizedEntries = validated.normalizedEntries
            } catch (error) {
              if (error instanceof RemoteFsError && error.code === 'too-many-invokes') {
                sendSafe(res, 429, {
                  ok: false,
                  renamed,
                  foldersUpdated: false,
                  error: { code: error.code, message: error.message },
                })
                return true
              }
              sendSafe(res, 500, {
                ok: false,
                renamed,
                foldersUpdated: false,
                error: { code: 'internal', message: errorMessageOf(error) },
              })
              return true
            }
            if (invalidPaths.length > 0) {
              sendSafe(res, 400, {
                ok: false,
                renamed,
                foldersUpdated: false,
                error: {
                  code: 'workspace/environment-resources-invalid',
                  message: INVALID_RESOURCES_MESSAGE,
                  invalidPaths,
                },
              })
              return true
            }
            if (duplicatePaths.length > 0) {
              sendSafe(res, 400, {
                ok: false,
                renamed,
                foldersUpdated: false,
                error: {
                  code: 'workspace/environment-resources-invalid',
                  message: 'Duplicate directory paths are not allowed',
                  invalidPaths: duplicatePaths,
                },
              })
              return true
            }
            if (primaryUnavailablePath !== undefined) {
              sendSafe(res, 400, {
                ok: false,
                renamed,
                foldersUpdated: false,
                error: {
                  code: 'workspace/environment-resources-invalid',
                  message: 'Primary directory is unavailable',
                  invalidPaths: [primaryUnavailablePath],
                },
              })
              return true
            }
            if (hangUp.signal.aborted) return true
            const normalizedResources = normalizedEntries.map((entry) => entry.resource)
            try {
              const updateResult = await options.gateway.invoke(withPeer({
                namespace: 'workspace',
                method: 'updateEnvironment',
                args: { request: { environmentId: hostResolvedEnvId, resources: normalizedResources } },
                signal: hangUp.signal,
              }, options.getPeer))
              if (isPlainObject(updateResult) && isPlainObject(updateResult.environment)) {
                updatedEnvironment = updateResult.environment
              }
              const nextPrimary = normalizedResources[0]?.path
              workspace = unwrapWorkspace(updateResult) ?? (nextPrimary !== undefined ? { ...workspace, path: nextPrimary } : workspace)
              foldersUpdated = true
            } catch (error) {
              const code = errorCodeOf(error)
              let failedPaths = extractExplicitInvalidPaths(error)
              if (failedPaths === undefined) {
                failedPaths = []
                if (code === 'workspace/environment-resources-invalid') {
                  try {
                    failedPaths = await runWithFsLimiter(options.fsLimiter, async () => {
                      const dupes = await findPhysicalDuplicatePaths(
                        normalizedEntries.map((entry) => ({ path: entry.resource.path, rawPath: entry.rawPath })),
                        platform,
                      )
                      if (dupes.length > 0) return dupes
                      const unreadable: string[] = []
                      for (const entry of normalizedEntries) {
                        if (!(await isReadableDirectory(entry.resource.path, platform))) {
                          unreadable.push(entry.resource.path)
                        }
                      }
                      return unreadable
                    })
                  } catch (recheckError) {
                    if (recheckError instanceof RemoteFsError && recheckError.code === 'too-many-invokes') {
                      sendSafe(res, 429, {
                        ok: false,
                        renamed,
                        foldersUpdated: false,
                        error: { code: recheckError.code, message: recheckError.message },
                      })
                      return true
                    }
                    failedPaths = []
                  }
                }
              }
              sendSafe(res, httpStatusForErrorCode(code), {
                ok: false,
                renamed,
                foldersUpdated: false,
                error: {
                  code,
                  message: errorMessageOf(error),
                  invalidPaths: failedPaths,
                },
              })
              return true
            }
          }

          sendSafe(res, 200, {
            ok: true,
            renamed,
            foldersUpdated,
            workspace,
            ...(updatedEnvironment !== undefined ? { environment: updatedEnvironment } : {}),
          })
          return true
        })
      }

      if (pathname === wsDeletePath) {
        const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId !== '' ? body.workspaceId : undefined
        if (workspaceId === undefined) {
          sendSafe(res, 400, { ok: false, error: { code: 'gateway/bad-request', message: 'workspaceId is required' } })
          return true
        }
        return await withWorkspaceLock(workspaceId, async () => {
          let tracker: LiveWorkspaceTracker
          try {
            tracker = await openLiveWorkspaceTracker(options.gateway, options.getPeer, workspaceId, hangUp.signal)
          } catch (error) {
            if (hangUp.signal.aborted) return true
            sendSafe(res, 500, { ok: false, error: { code: 'internal', message: errorMessageOf(error) } })
            return true
          }
          const checkTracker = (): boolean => {
            if (!tracker.isHealthy()) {
              sendSafe(res, 500, { ok: false, error: { code: 'internal', message: FOLLOW_TERMINATED_MESSAGE } })
              return false
            }
            if (!tracker.isPresent()) {
              sendSafe(res, 404, { ok: false, error: { code: 'workspace/not-found', message: `Workspace "${workspaceId}" not found` } })
              return false
            }
            return true
          }
          try {
            if (!checkTracker()) return true
            const checkedIds = new Set<string>()
            while (true) {
              if (!checkTracker()) return true
              const pendingIds = [...tracker.sessionIds].filter((id) => !checkedIds.has(id))
              if (pendingIds.length === 0) {
                await new Promise<void>((resolve) => setImmediate(resolve))
                if (!checkTracker()) return true
                if ([...tracker.sessionIds].every((id) => checkedIds.has(id))) break
                continue
              }
              if (hangUp.signal.aborted) return true
              let listResult: unknown
              try {
                listResult = await options.gateway.invoke(withPeer({
                  namespace: 'session',
                  method: 'list',
                  args: { _request: {} },
                  signal: hangUp.signal,
                }, options.getPeer))
              } catch {
                if (hangUp.signal.aborted) return true
                sendSafe(res, 500, { ok: false, error: { code: 'internal', message: 'Failed to inspect workspace sessions' } })
                return true
              }
              const sessionById = new Map<string, Record<string, unknown>>()
              for (const item of extractSessionItems(listResult)) {
                const id = typeof item.sessionId === 'string' ? item.sessionId : undefined
                if (id !== undefined) sessionById.set(id, item)
              }
              const activeSessions: Array<{ id: string; title: string }> = []
              for (const id of pendingIds) {
                if (hangUp.signal.aborted) return true
                const item = sessionById.get(id)
                let active = item !== undefined && isSessionActive(item)
                if (!active) {
                  if (options.checkSessionActivity !== undefined) {
                    try {
                      const activity = await options.checkSessionActivity(id, hangUp.signal)
                      if (hangUp.signal.aborted) return true
                      active = Array.isArray(activity) && activity.length > 0
                    } catch {
                      if (hangUp.signal.aborted) return true
                      sendSafe(res, 500, { ok: false, error: { code: 'internal', message: 'Failed to inspect workspace sessions' } })
                      return true
                    }
                  } else if (item?.agentAvailable === true) {
                    try {
                      const stateResult = await options.gateway.invoke(withPeer({
                        namespace: 'session',
                        method: 'state',
                        args: { request: { sessionId: id } },
                        signal: hangUp.signal,
                      }, options.getPeer))
                      if (hangUp.signal.aborted) return true
                      active = isPlainObject(stateResult) && (stateResult.active === true || stateResult.running === true)
                    } catch {
                      if (hangUp.signal.aborted) return true
                      sendSafe(res, 500, { ok: false, error: { code: 'internal', message: 'Failed to inspect workspace sessions' } })
                      return true
                    }
                  }
                }
                checkedIds.add(id)
                if (active) {
                  activeSessions.push({ id, title: item !== undefined ? sessionTitleOf(item) : '' })
                  if (activeSessions.length >= MAX_ACTIVE_SESSIONS) break
                }
              }
              if (activeSessions.length > 0) {
                if (!checkTracker()) return true
                sendSafe(res, 409, {
                  ok: false,
                  error: {
                    code: 'workspace/sessions-active',
                    message: 'Workspace has active sessions',
                    activeSessions,
                  },
                })
                return true
              }
            }
            if (hangUp.signal.aborted) return true
            if (!checkTracker()) return true
            tracker.markDeleteDispatched()
            try {
              await options.gateway.invoke(withPeer({
                namespace: 'workspace',
                method: 'delete',
                args: { request: { workspaceId } },
                signal: hangUp.signal,
              }, options.getPeer))
            } catch (error) {
              if (hangUp.signal.aborted) return true
              const code = errorCodeOf(error)
              sendSafe(res, httpStatusForErrorCode(code), { ok: false, error: { code, message: errorMessageOf(error) } })
              return true
            }
            await tracker.waitForRemove(500)
            tracker.close()
            const unsharedSessionIds: string[] = []
            for (const sessionId of tracker.sessionIds) {
              if (options.store.unshare(sessionId, 'manual')) {
                unsharedSessionIds.push(sessionId)
              }
            }
            sendSafe(res, 200, { ok: true, deleted: true, unsharedSessionIds })
            return true
          } finally {
            tracker.close()
          }
        })
      }

      return false
    } finally {
      res.off('close', onClientGone)
      releaseSlot()
    }
  }
}
