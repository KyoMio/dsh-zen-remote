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
  readonly readBody: (req: IncomingMessage, res: ServerResponse) => Promise<Record<string, unknown> | undefined>
  readonly sendJson: (res: ServerResponse, status: number, body: unknown) => void
  readonly acquireInvokeSlot: (device: string) => (() => void) | null
}

const MAX_ACTIVE_SESSIONS = 20
const WORKSPACE_DISABLED_MESSAGE = 'Remote workspace management is disabled on this host'
const INVALID_RESOURCES_MESSAGE = 'One or more directory paths are invalid or outside allowed roots'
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

function extractInvalidPaths(error: unknown): string[] {
  if (error === null || typeof error !== 'object') return []
  const details = (error as { details?: unknown }).details
  if (!isPlainObject(details)) return []
  const raw = Array.isArray(details.invalidPaths)
    ? details.invalidPaths
    : Array.isArray(details.resources)
      ? details.resources
      : undefined
  if (raw === undefined) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item !== '') out.push(item)
    else if (isPlainObject(item) && typeof item.path === 'string' && item.path !== '') out.push(item.path)
  }
  return out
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
          canonicalPath = await validateRemoteDirectoryPath(body.path, fsPolicy, { signal: hangUp.signal })
        } catch (error) {
          const code = error instanceof RemoteFsError && error.code === 'directory-picker/unavailable'
            ? error.code
            : 'workspace/invalid-path'
          sendSafe(res, 400, { ok: false, error: { code, message: errorMessageOf(error) } })
          return true
        }
        let workspace: Record<string, unknown> | undefined
        try {
          const created = await options.gateway.invoke(withPeer({
            namespace: 'workspace',
            method: 'create',
            args: { request: { path: canonicalPath } },
            signal: hangUp.signal,
          }, options.getPeer))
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
        const trimmedTitle = typeof body.title === 'string' ? body.title.trim() : ''
        const currentTitle = typeof workspace.title === 'string' ? workspace.title : ''
        if (trimmedTitle !== '' && trimmedTitle !== currentTitle) {
          try {
            const renamed = await options.gateway.invoke(withPeer({
              namespace: 'workspace',
              method: 'rename',
              args: { request: { workspaceId, title: trimmedTitle } },
              signal: hangUp.signal,
            }, options.getPeer))
            workspace = unwrapWorkspace(renamed) ?? workspace
          } catch (error) {
            const code = errorCodeOf(error)
            sendSafe(res, httpStatusForErrorCode(code), {
              ok: false,
              workspace,
              error: { code, message: errorMessageOf(error) },
            })
            return true
          }
        }
        try {
          const sessionResult = await options.gateway.invoke(withPeer({
            namespace: 'session',
            method: 'create',
            args: { request: { workspaceId } },
            signal: hangUp.signal,
          }, options.getPeer))
          const sessionId = isPlainObject(sessionResult) && typeof sessionResult.sessionId === 'string' && sessionResult.sessionId !== ''
            ? sessionResult.sessionId
            : undefined
          if (sessionId === undefined) {
            sendSafe(res, 200, {
              ok: true,
              workspace,
              sessionId: null,
              initialSessionError: 'Host did not return a session id',
            })
            return true
          }
          options.store.share(sessionId)
          sendSafe(res, 200, { ok: true, workspace, sessionId })
        } catch (error) {
          sendSafe(res, 200, {
            ok: true,
            workspace,
            sessionId: null,
            initialSessionError: errorMessageOf(error),
          })
        }
        return true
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
        const existingKeys = await buildExistingPathKeys(storedPaths, platform)

        let resolvedRoots: readonly string[] | undefined
        let rootsUnavailable = false
        const unavailable: string[] = []
        for (const resource of parsedResources.resources) {
          if (hangUp.signal.aborted) {
            sendSafe(res, 400, { ok: false, error: { code: 'directory-picker/unreadable', message: 'Directory operation was aborted' } })
            return true
          }
          if (await isExistingStoredPath(resource.path, existingKeys, platform)) {
            if (!(await isReadableDirectory(resource.path, platform))) {
              unavailable.push(resource.path)
            }
            continue
          }
          if (rootsUnavailable) {
            unavailable.push(resource.path)
            continue
          }
          try {
            if (resolvedRoots === undefined) {
              resolvedRoots = await resolveAllowedRoots(fsPolicy.allowedRoots, { platform, signal: hangUp.signal })
            }
            await validateRemoteDirectoryPath(resource.path, fsPolicy, { signal: hangUp.signal, resolvedRoots })
          } catch (error) {
            if (hangUp.signal.aborted) {
              sendSafe(res, 400, { ok: false, error: { code: 'directory-picker/unreadable', message: 'Directory operation was aborted' } })
              return true
            }
            if (error instanceof RemoteFsError && error.code === 'directory-picker/unavailable') {
              rootsUnavailable = true
            }
            unavailable.push(resource.path)
          }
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
        const existingKeys = await buildExistingPathKeys(storedPaths, platform)

        let workspace: Record<string, unknown> = existingWorkspace
        let updatedEnvironment: Record<string, unknown> | undefined
        let renamed = false
        let foldersUpdated = false

        const trimmedTitle = typeof body.title === 'string' ? body.title.trim() : undefined
        if (trimmedTitle !== undefined && trimmedTitle !== currentTitle) {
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
          let resolvedRoots: readonly string[] | undefined
          let rootsUnavailable = false
          const invalidPaths: string[] = []
          const normalizedResources: Array<{ kind: 'dir'; path: string }> = []
          for (const resource of parsedResources.resources) {
            if (await isExistingStoredPath(resource.path, existingKeys, platform)) {
              normalizedResources.push({ kind: 'dir', path: resource.path })
              continue
            }
            if (rootsUnavailable) {
              invalidPaths.push(resource.path)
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
              normalizedResources.push({ kind: 'dir', path: canonical })
            } catch (error) {
              if (error instanceof RemoteFsError && error.code === 'directory-picker/unavailable') {
                rootsUnavailable = true
              }
              invalidPaths.push(resource.path)
            }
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
            const failedPaths = extractInvalidPaths(error)
            sendSafe(res, httpStatusForErrorCode(code), {
              ok: false,
              renamed,
              foldersUpdated: false,
              error: {
                code,
                message: errorMessageOf(error),
                ...(failedPaths.length > 0 ? { invalidPaths: failedPaths } : { invalidPaths: [] }),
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
      }

      if (pathname === wsDeletePath) {
        const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId !== '' ? body.workspaceId : undefined
        if (workspaceId === undefined) {
          sendSafe(res, 400, { ok: false, error: { code: 'gateway/bad-request', message: 'workspaceId is required' } })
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
        const wsSessionIds = Array.isArray(workspace.sessionIds)
          ? workspace.sessionIds.filter((id): id is string => typeof id === 'string' && id !== '')
          : []
        const wsSessionSet = new Set(wsSessionIds)
        if (wsSessionSet.size > 0) {
          let listResult: unknown
          try {
            listResult = await options.gateway.invoke(withPeer({
              namespace: 'session',
              method: 'list',
              args: { _request: {} },
              signal: hangUp.signal,
            }, options.getPeer))
          } catch {
            sendSafe(res, 500, { ok: false, error: { code: 'internal', message: 'Failed to inspect workspace sessions' } })
            return true
          }
          const activeSessions: Array<{ id: string; title: string }> = []
          for (const item of extractSessionItems(listResult)) {
            const id = typeof item.sessionId === 'string' ? item.sessionId : undefined
            if (id === undefined || !wsSessionSet.has(id) || !isSessionActive(item)) continue
            activeSessions.push({ id, title: sessionTitleOf(item) })
            if (activeSessions.length >= MAX_ACTIVE_SESSIONS) break
          }
          if (activeSessions.length > 0) {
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
        try {
          await options.gateway.invoke(withPeer({
            namespace: 'workspace',
            method: 'delete',
            args: { request: { workspaceId } },
            signal: hangUp.signal,
          }, options.getPeer))
        } catch (error) {
          const code = errorCodeOf(error)
          sendSafe(res, httpStatusForErrorCode(code), { ok: false, error: { code, message: errorMessageOf(error) } })
          return true
        }
        const unsharedSessionIds: string[] = []
        for (const sessionId of wsSessionIds) {
          if (options.store.unshare(sessionId, 'manual')) {
            unsharedSessionIds.push(sessionId)
          }
        }
        sendSafe(res, 200, { ok: true, deleted: true, unsharedSessionIds })
        return true
      }

      return false
    } finally {
      res.off('close', onClientGone)
      releaseSlot()
    }
  }
}
