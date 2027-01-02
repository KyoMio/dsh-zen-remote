import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { isEndpointMissingError } from '../catalog-compat.js'
import {
  BINARY_ENVELOPE_ENCODING,
  BINARY_ENVELOPE_REQUEST_HEADER,
  INVOKE_BINARY_RESULT_METHODS,
  encodeBinaryEnvelope,
  markInvokeBinary,
} from '../invoke-binary.js'
import { withPeer } from '../owner-peer.js'
import { isPlainObject } from '../plain-object.js'
import { IF_VERSION_HEADER } from '../preview-cache.js'
import { decideInvoke } from '../relay-access.js'
import {
  filterModelCatalogResult,
  filterSessionListResult,
  filterSessionSearchResult,
  filterWorkspaceValueResult,
} from '../relay-filter.js'
import {
  SESSION_REFERENCE_URI,
  collectReferenceTexts,
  decodeSessionReferenceUri,
} from '../session-reference.js'
import type { DeferredRewindTracker } from '../share-ops.js'
import type { ShareStore } from '../share-store.js'
import {
  errorEnvelopeOf,
  headerValue,
  type RelayGateway,
  type RelaySubHandler,
} from './http-helpers.js'
import type { RelayRuntimeState } from './runtime-state.js'

const FORGE_TO_WORKTREE_UI_METHODS: ReadonlySet<string> = new Set([
  'worktreeCleanup',
  'worktreeBases',
  'cancelWorktree',
  'stopCreation',
  'retryWorktree',
  'continueInProject',
])

const DELETE_SESSION_ERROR_ARRAY_KEYS: ReadonlySet<string> = new Set(['remainingSessionIds'])

export type WorkspaceFilesWireStyle = 'path' | 'location'

export const gatewayWorkspaceFilesStyle = new WeakMap<object, WorkspaceFilesWireStyle>()

export function isArgumentsInvalidError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  return code === 'gateway/arguments-invalid' || code === 'arguments-invalid'
}

function isWindowsWorkspacePath(p: string): boolean {
  return p.startsWith('\\\\') || /^[A-Za-z]:[/\\]/u.test(p)
}

function isAbsoluteWorkspacePath(p: unknown): p is string {
  if (typeof p !== 'string' || p === '' || p.includes('\0')) return false
  return p.startsWith('/') || isWindowsWorkspacePath(p)
}

function resolveWorkspacePath(rootDir: string, relPath: string): string {
  return isWindowsWorkspacePath(rootDir) ? win32.resolve(rootDir, relPath) : posix.resolve(rootDir, relPath)
}

function expandWorkspaceHomePrefix(requested: string, homeDir: string): string {
  if (!isAbsoluteWorkspacePath(homeDir)) return requested
  const isWinHome = isWindowsWorkspacePath(homeDir)
  if (requested !== '~' && !requested.startsWith('~/') && !(isWinHome && requested.startsWith('~\\'))) {
    return requested
  }
  if (requested === '~') return homeDir
  const suffix = requested.slice(1)
  const trimmed = isWinHome ? homeDir.replace(/[/\\]+$/u, '') : homeDir.replace(/\/+$/u, '')
  return `${trimmed}${suffix}`
}

function normalizeWorkspaceRoot(p: string): string {
  if (isWindowsWorkspacePath(p)) {
    let norm = win32.normalize(p)
    while (norm.length > 3 && norm.endsWith('\\')) {
      const candidate = norm.slice(0, -1)
      if (candidate === '\\\\') break
      norm = candidate
    }
    return norm.toLowerCase()
  }
  let norm = posix.normalize(p)
  while (norm.length > 1 && norm.endsWith('/')) norm = norm.slice(0, -1)
  return norm
}

function sameWorkspaceRoot(a: string, b: string): boolean {
  if (!isAbsoluteWorkspacePath(a) || !isAbsoluteWorkspacePath(b)) return false
  if (isWindowsWorkspacePath(a) !== isWindowsWorkspacePath(b)) return false
  return normalizeWorkspaceRoot(a) === normalizeWorkspaceRoot(b)
}

export function wireStyleOfWorkspaceFilesArgs(method: string, args: unknown): WorkspaceFilesWireStyle | undefined {
  if (!isPlainObject(args)) return undefined
  if ('location' in args) return 'location'
  if ('path' in args || (method === 'search' && 'request' in args && !('location' in args))) return 'path'
  return undefined
}

function workspaceFilesAltNeedsLocalRoot(method: string, args: unknown, homeDir: string = homedir()): boolean {
  if (!isPlainObject(args)) return false
  if (method === 'search') {
    if ('request' in args && !('location' in args) && !('path' in args)) return true
    return (
      isPlainObject(args.location) &&
      typeof args.location.path === 'string' &&
      args.location.hostId === undefined &&
      !('path' in args)
    )
  }
  if (typeof args.path === 'string' && !('location' in args)) {
    if (method === 'readBytes' && isPlainObject(args.options) && typeof args.options.baseFile === 'string') {
      return (
        args.options.baseFile !== '' &&
        !args.options.baseFile.includes('\0') &&
        !isAbsoluteWorkspacePath(expandWorkspaceHomePrefix(args.options.baseFile, homeDir))
      )
    }
    return !args.path.includes('\0') && !isAbsoluteWorkspacePath(expandWorkspaceHomePrefix(args.path, homeDir))
  }
  return false
}

export function alternateWorkspaceFilesArgs(
  method: string,
  args: unknown,
  localRoot?: string,
  homeDir: string = homedir(),
): unknown | undefined {
  if (!isPlainObject(args)) return undefined
  const validLocalRoot = isAbsoluteWorkspacePath(localRoot) ? localRoot : undefined

  if (method === 'search') {
    if ('request' in args && !('location' in args) && !('path' in args)) {
      if (validLocalRoot === undefined) return undefined
      return { ...args, location: { path: validLocalRoot } }
    }
    if (isPlainObject(args.location) && typeof args.location.path === 'string' && !('path' in args)) {
      if (args.location.hostId !== undefined) return undefined
      if (validLocalRoot === undefined || !sameWorkspaceRoot(args.location.path, validLocalRoot)) return undefined
      const { location: _location, ...rest } = args
      return { ...rest }
    }
    return undefined
  }

  if (typeof args.path === 'string' && !('location' in args)) {
    if (args.path.includes('\0')) return undefined
    const { path: filePath, ...rest } = args
    if (method === 'readBytes' && isPlainObject(args.options) && typeof args.options.baseFile === 'string') {
      const rawBaseFile = args.options.baseFile
      if (rawBaseFile === '' || rawBaseFile.includes('\0')) return undefined
      const expandedBaseFile = expandWorkspaceHomePrefix(rawBaseFile, homeDir)
      if (isAbsoluteWorkspacePath(expandedBaseFile)) {
        return {
          ...rest,
          location: { path: filePath },
          ...(expandedBaseFile !== rawBaseFile ? { options: { ...args.options, baseFile: expandedBaseFile } } : {}),
        }
      }
      if (validLocalRoot === undefined) return undefined
      return {
        ...rest,
        location: { path: filePath },
        options: { ...args.options, baseFile: resolveWorkspacePath(validLocalRoot, expandedBaseFile) },
      }
    }
    const expandedPath = expandWorkspaceHomePrefix(filePath, homeDir)
    if (isAbsoluteWorkspacePath(expandedPath)) {
      return { ...rest, location: { path: expandedPath } }
    }
    if (validLocalRoot === undefined) return undefined
    return { ...rest, location: { path: resolveWorkspacePath(validLocalRoot, expandedPath) } }
  }

  if (
    isPlainObject(args.location) &&
    typeof args.location.path === 'string' &&
    !('path' in args)
  ) {
    if (args.location.hostId !== undefined) return undefined
    const { location, ...rest } = args
    return { ...rest, path: location.path }
  }
  return undefined
}

function remapWorktreeErrorToForge(error: unknown): unknown {
  if (error === null || typeof error !== 'object') return error
  const code = (error as { code?: unknown }).code
  if (typeof code !== 'string' || !code.startsWith('worktreeUi/')) return error
  const mapped = new Error(error instanceof Error ? error.message : String(error)) as Error & {
    code: string
    details?: unknown
  }
  mapped.code = `forgePanel/${code.slice('worktreeUi/'.length)}`
  if ('details' in error) mapped.details = (error as { details?: unknown }).details
  return mapped
}

function referencedSessionIds(namespace: string, method: string, args: unknown): string[] {
  const ids: string[] = []
  for (const text of collectReferenceTexts(namespace, method, args)) {
    for (const match of text.matchAll(SESSION_REFERENCE_URI)) {
      const id = decodeSessionReferenceUri(match[1] ?? match[2])
      if (id !== undefined) ids.push(id)
    }
  }
  return ids
}

function filterAccessibleCandidateRows(value: unknown, isAccessible: (sessionId: string) => boolean): unknown {
  if (!Array.isArray(value)) return []
  return value.filter((row) => isPlainObject(row) && typeof row.sessionId === 'string' && isAccessible(row.sessionId))
}

export function createOwnsJob(
  state: Pick<RelayRuntimeState, 'recentJobs' | 'rememberJobs'>,
  gateway: Pick<RelayGateway, 'stream'>,
  getPeer?: () => unknown,
): (sessionId: string, jobId: string, signal: AbortSignal) => Promise<boolean> {
  return async (sessionId, jobId, signal) => {
    const cached = state.recentJobs.get(sessionId)
    if (cached !== undefined && cached.has(jobId)) return cached.get(jobId) === sessionId
    try {
      const iterable = await gateway.stream(
        withPeer(
          {
            namespace: 'job',
            method: 'list',
            args: { request: { sessionId } },
            signal,
          },
          getPeer,
        ),
      )
      for await (const frame of iterable) {
        state.rememberJobs(sessionId, frame)
        const jobs = state.recentJobs.get(sessionId)
        return jobs !== undefined && jobs.has(jobId) && jobs.get(jobId) === sessionId
      }
      return false
    } catch {
      return false
    }
  }
}

export function createWorkspaceExists(
  gateway: Pick<RelayGateway, 'stream'>,
  getPeer?: () => unknown,
): (workspaceId: string, signal: AbortSignal) => Promise<boolean> {
  return async (workspaceId, signal) => {
    try {
      const iterable = await gateway.stream(
        withPeer({ namespace: 'workspace', method: 'follow', args: {}, signal }, getPeer),
      )
      for await (const frame of iterable) {
        if (!isPlainObject(frame) || frame.type !== 'baseline') return false
        const value = isPlainObject(frame.value) ? frame.value : undefined
        const items = value !== undefined && Array.isArray(value.items) ? value.items : []
        return items.some((item) => isPlainObject(item) && item.workspaceId === workspaceId)
      }
      return false
    } catch {
      return false
    }
  }
}

export function createResolveAltWorkspaceFilesArgs(
  resolveWorkspaceLocalRoot?: (
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<string | undefined> | string | undefined,
): (method: string, args: unknown, signal: AbortSignal) => Promise<unknown | undefined> {
  return async (method, args, signal) => {
    const homeDir = homedir()
    let localRoot: string | undefined
    if (workspaceFilesAltNeedsLocalRoot(method, args, homeDir)) {
      const sessionId =
        isPlainObject(args) && typeof args.workspaceFileScopeId === 'string' ? args.workspaceFileScopeId : ''
      if (sessionId !== '' && resolveWorkspaceLocalRoot !== undefined) {
        try {
          localRoot = await resolveWorkspaceLocalRoot(sessionId, signal)
        } catch {
          localRoot = undefined
        }
      }
    }
    return alternateWorkspaceFilesArgs(method, args, localRoot, homeDir)
  }
}

export function createResolveArchivedSessionIds(
  gateway: Pick<RelayGateway, 'stream'>,
  getPeer?: () => unknown,
  getArchivedSessionIds?: (
    signal: AbortSignal,
  ) => Promise<ReadonlySet<string> | readonly string[] | undefined> | ReadonlySet<string> | readonly string[] | undefined,
): (signal: AbortSignal) => Promise<Set<string>> {
  return async (signal) => {
    if (getArchivedSessionIds !== undefined) {
      try {
        const direct = await getArchivedSessionIds(signal)
        if (direct !== undefined) {
          const set = new Set<string>()
          for (const id of direct) {
            if (typeof id === 'string' && id !== '') set.add(id)
          }
          return set
        }
      } catch {
      }
    }
    const snapshotAbort = new AbortController()
    const onParentAbort = (): void => snapshotAbort.abort()
    if (signal.aborted) snapshotAbort.abort()
    else signal.addEventListener('abort', onParentAbort, { once: true })
    let iterator: AsyncIterator<unknown> | undefined
    try {
      const iterable = await gateway.stream(
        withPeer({ namespace: 'workspace', method: 'follow', args: {}, signal: snapshotAbort.signal }, getPeer),
      )
      iterator = iterable[Symbol.asyncIterator]()
      while (!snapshotAbort.signal.aborted) {
        const step = await iterator.next()
        if (step.done) break
        const frame = step.value
        if (!isPlainObject(frame)) continue
        if (frame.type === 'baseline' || frame.type === 'replace' || frame.type === 'snapshot') {
          const set = new Set<string>()
          if (isPlainObject(frame.value) && Array.isArray(frame.value.archivedSessionIds)) {
            for (const id of frame.value.archivedSessionIds) {
              if (typeof id === 'string' && id !== '') set.add(id)
            }
          }
          return set
        }
      }
      return new Set<string>()
    } catch {
      return new Set<string>()
    } finally {
      snapshotAbort.abort()
      signal.removeEventListener('abort', onParentAbort)
      if (iterator !== undefined) {
        await Promise.resolve(iterator.return?.()).catch(() => {})
      }
    }
  }
}

export interface InvokeRouteHandlerOptions {
  readonly prefix: string
  readonly store: ShareStore
  readonly gateway: RelayGateway
  readonly isAccessible: (sessionId: string) => boolean
  readonly deferredRewinds: DeferredRewindTracker
  readonly maxInvokeBodyBytes: number
  readonly getPeer?: () => unknown
  readonly hasRewind?: () => boolean
  readonly getAllowRemoteEnvironments?: () => boolean
  readonly ownsJob: (sessionId: string, jobId: string, signal: AbortSignal) => Promise<boolean>
  readonly workspaceExists: (workspaceId: string, signal: AbortSignal) => Promise<boolean>
  readonly resolveAltWorkspaceFilesArgs: (
    method: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<unknown | undefined>
  readonly acquireInvokeSlot: (device: string) => (() => void) | null
  readonly readBody: (
    req: IncomingMessage,
    res: ServerResponse,
    cap?: number,
  ) => Promise<Record<string, unknown> | undefined>
  readonly sendJson: (res: ServerResponse, status: number, body: unknown) => void
  readonly sendCompressedJson: (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    payload: unknown,
  ) => Promise<void>
}

export function createInvokeRouteHandler(options: InvokeRouteHandlerOptions): RelaySubHandler {
  const {
    prefix,
    store,
    gateway,
    isAccessible,
    deferredRewinds,
    maxInvokeBodyBytes,
    getPeer,
    hasRewind,
    getAllowRemoteEnvironments,
    ownsJob,
    workspaceExists,
    resolveAltWorkspaceFilesArgs,
    acquireInvokeSlot,
    readBody,
    sendJson,
    sendCompressedJson,
  } = options

  function checkReferencedSessions(
    res: ServerResponse,
    namespace: string,
    method: string,
    args: Record<string, unknown>,
  ): boolean {
    // A canonical `dsh-session:` address in an injectable text makes DSH
    // inject the referenced session's content with no access check of its own
    // (dsh-session-reference prepareDirectMessages → readSurface). Every
    // referenced session must pass the share table before the call is
    // forwarded — the prompt-text sibling of the job/kill ownership probe
    // above. Beyond prompt text, two additional injection surfaces must be
    // scanned: a queue EDIT replaces a queued USER message's content verbatim
    // (RT dsh-api-session-controller updateQueue), and a slash command's raw
    // input is steered in as a USER message by its handler (`/plan <text>`
    // does exactly that, RT dsh-plan-mode) — both are parsed at the next turn
    // start, exactly like prompt text. WHERE the injectable texts live is the
    // shared rule (session-reference.ts), the same one the sub-client rewrites
    // by; everything else in the arguments is not parsed by the host.
    if (referencedSessionIds(namespace, method, args).some((id) => !isAccessible(id))) {
      sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
      return false
    }
    return true
  }

  function runPreInvokeGuards(
    res: ServerResponse,
    namespace: string,
    method: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): boolean | Promise<boolean> {
    if (namespace === 'job' && method === 'kill') {
      const request = isPlainObject(args.request) ? args.request : undefined
      const jobId =
        request !== undefined && typeof request.jobId === 'string' && request.jobId !== ''
          ? request.jobId
          : undefined
      const sessionId = request !== undefined && typeof request.sessionId === 'string' ? request.sessionId : ''
      if (jobId === undefined || sessionId === '') {
        sendJson(res, 403, { ok: false, error: { code: 'forbidden' } })
        return false
      }
      return (async () => {
        if (!(await ownsJob(sessionId, jobId, signal))) {
          sendJson(res, 403, { ok: false, error: { code: 'forbidden' } })
          return false
        }
        if (!isAccessible(sessionId)) {
          sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
          return false
        }
        return checkReferencedSessions(res, namespace, method, args)
      })()
    }
    if (namespace === 'agentPresets' && (method === 'list' || method === 'read')) {
      if (store.list().length === 0) {
        if (method === 'list') {
          sendJson(res, 200, { ok: true, value: { presets: [] } })
        } else {
          sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
        }
        return false
      }
    }
    if (namespace === 'environmentOption' || namespace === 'execHostOption') {
      if (getAllowRemoteEnvironments?.() !== true) {
        sendJson(res, 403, { ok: false, error: { code: 'forbidden-method' } })
        return false
      }
      if (method === 'listDirectories' && store.list().length === 0) {
        sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
        return false
      }
    }
    if (namespace === 'workspace' && method === 'insertSessionBefore') {
      const request = isPlainObject(args.request) ? args.request : undefined
      const workspaceId =
        request !== undefined && typeof request.workspaceId === 'string' && request.workspaceId !== ''
          ? request.workspaceId
          : undefined
      if (workspaceId === undefined) {
        sendJson(res, 403, { ok: false, error: { code: 'workspace/not-found' } })
        return false
      }
      return (async () => {
        if (!(await workspaceExists(workspaceId, signal))) {
          sendJson(res, 403, { ok: false, error: { code: 'workspace/not-found' } })
          return false
        }
        if (!decideInvoke(namespace, method, args, isAccessible).allow) {
          sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
          return false
        }
        return checkReferencedSessions(res, namespace, method, args)
      })()
    }
    if (namespace === 'session' && method === 'create') {
      const request = isPlainObject(args.request) ? args.request : undefined
      const workspaceId =
        request !== undefined && typeof request.workspaceId === 'string' && request.workspaceId !== ''
          ? request.workspaceId
          : undefined
      if (workspaceId === undefined) {
        sendJson(res, 403, { ok: false, error: { code: 'workspace/not-found' } })
        return false
      }
      return (async () => {
        if (!(await workspaceExists(workspaceId, signal))) {
          sendJson(res, 403, { ok: false, error: { code: 'workspace/not-found' } })
          return false
        }
        args.request = {
          workspaceId,
          ...(request !== undefined && typeof request.agentPreset === 'string'
            ? { agentPreset: request.agentPreset }
            : {}),
        }
        return checkReferencedSessions(res, namespace, method, args)
      })()
    }
    return checkReferencedSessions(res, namespace, method, args)
  }

  // Dual-endpoint translation between `models/catalog` ↔ `session/modelCatalog`
  // and `session/events` ↔ `session/page` (0.4.0 removed `session/page`):
  // retry with the sibling endpoint only on missing-endpoint codes so
  // business and permission errors pass through.
  async function invokeWithSiblingFallback(
    namespace: string,
    method: string,
    alt: { namespace: string; method: string },
    args: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    try {
      return await gateway.invoke(withPeer({ namespace, method, args, signal }, getPeer))
    } catch (error) {
      if (!isEndpointMissingError(error)) throw error
      return gateway.invoke(withPeer({ ...alt, args, signal }, getPeer))
    }
  }

  async function invokeForgeRequestWorktree(args: unknown, signal: AbortSignal): Promise<unknown> {
    const hasExplicitWorktreeArgs =
      isPlainObject(args) &&
      (Object.prototype.hasOwnProperty.call(args, 'from') ||
        Object.prototype.hasOwnProperty.call(args, 'name'))
    if (hasExplicitWorktreeArgs) {
      try {
        return await gateway.invoke(withPeer({ namespace: 'forgePanel', method: 'requestWorktree', args, signal }, getPeer))
      } catch (error) {
        if (!isArgumentsInvalidError(error) && !isEndpointMissingError(error)) throw error
        try {
          return await gateway.invoke(withPeer({ namespace: 'worktreeUi', method: 'requestWorktree', args, signal }, getPeer))
        } catch (fallbackError) {
          throw isEndpointMissingError(fallbackError) ? error : remapWorktreeErrorToForge(fallbackError)
        }
      }
    }
    // Try explicit null defaults first so 0.3 SRC hosts never receive
    // undefined args; only fall back on strict schema rejection.
    const expandedArgs = { ...(isPlainObject(args) ? args : {}), from: null, name: null }
    try {
      return await gateway.invoke(
        withPeer({ namespace: 'forgePanel', method: 'requestWorktree', args: expandedArgs, signal }, getPeer),
      )
    } catch (error) {
      if (!isArgumentsInvalidError(error)) throw error
      return gateway.invoke(withPeer({ namespace: 'forgePanel', method: 'requestWorktree', args, signal }, getPeer))
    }
  }

  async function invokeWorkspaceFiles(method: string, args: unknown, signal: AbortSignal): Promise<unknown> {
    const incomingStyle = wireStyleOfWorkspaceFilesArgs(method, args)
    const knownStyle = gatewayWorkspaceFilesStyle.get(gateway)
    if (knownStyle !== undefined && incomingStyle !== undefined && knownStyle !== incomingStyle) {
      const preTranslated = await resolveAltWorkspaceFilesArgs(method, args, signal)
      if (preTranslated === undefined) {
        return gateway.invoke(withPeer({ namespace: 'workspaceFiles', method, args, signal }, getPeer))
      }
      try {
        return await gateway.invoke(
          withPeer({ namespace: 'workspaceFiles', method, args: preTranslated, signal }, getPeer),
        )
      } catch (error) {
        if (!isArgumentsInvalidError(error)) throw error
        const fallbackValue = await gateway.invoke(withPeer({ namespace: 'workspaceFiles', method, args, signal }, getPeer))
        gatewayWorkspaceFilesStyle.set(gateway, incomingStyle)
        return fallbackValue
      }
    }
    try {
      const value = await gateway.invoke(withPeer({ namespace: 'workspaceFiles', method, args, signal }, getPeer))
      if (knownStyle === undefined && incomingStyle !== undefined) {
        gatewayWorkspaceFilesStyle.set(gateway, incomingStyle)
      }
      return value
    } catch (error) {
      if (!isArgumentsInvalidError(error)) throw error
      const altArgs = await resolveAltWorkspaceFilesArgs(method, args, signal)
      if (altArgs === undefined) throw error
      const altValue = await gateway.invoke(withPeer({ namespace: 'workspaceFiles', method, args: altArgs, signal }, getPeer))
      const altStyle = wireStyleOfWorkspaceFilesArgs(method, altArgs)
      if (altStyle !== undefined) gatewayWorkspaceFilesStyle.set(gateway, altStyle)
      return altValue
    }
  }

  async function invokeSessionSearch(args: unknown, signal: AbortSignal): Promise<unknown> {
    try {
      return await gateway.invoke(withPeer({ namespace: 'session', method: 'search', args, signal }, getPeer))
    } catch (error) {
      if (!isEndpointMissingError(error)) throw error
      const request = isPlainObject(args) && isPlainObject(args.request) ? args.request : {}
      const query = typeof request.query === 'string' ? request.query : ''
      const stream = await gateway.stream(
        withPeer(
          {
            namespace: 'session',
            method: 'searchStream',
            args: { request: { query, archived: 'include' } },
            signal,
          },
          getPeer,
        ),
      )
      const items: Record<string, unknown>[] = []
      let hasMore = false
      for await (const frame of stream) {
        if (!isPlainObject(frame)) continue
        if (frame.type === 'matches' && Array.isArray(frame.items)) {
          for (const item of frame.items) {
            if (isPlainObject(item) && typeof item.sessionId === 'string') items.push(item)
          }
        } else if (frame.type === 'done') {
          hasMore = Boolean(frame.hasMore)
        }
      }
      return { items, hasMore }
    }
  }

  async function dispatchInvokeCall(
    namespace: string,
    method: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    if ((namespace === 'models' && method === 'catalog') || (namespace === 'session' && method === 'modelCatalog')) {
      const alt =
        namespace === 'models'
          ? { namespace: 'session', method: 'modelCatalog' }
          : { namespace: 'models', method: 'catalog' }
      return invokeWithSiblingFallback(namespace, method, alt, args, signal)
    }
    if (namespace === 'session' && (method === 'events' || method === 'page')) {
      const alt =
        method === 'events'
          ? { namespace: 'session', method: 'page' }
          : { namespace: 'session', method: 'events' }
      return invokeWithSiblingFallback(namespace, method, alt, args, signal)
    }
    if (namespace === 'forgePanel' && method === 'requestWorktree') {
      return invokeForgeRequestWorktree(args, signal)
    }
    if (namespace === 'forgePanel' && FORGE_TO_WORKTREE_UI_METHODS.has(method)) {
      try {
        return await gateway.invoke(withPeer({ namespace, method, args, signal }, getPeer))
      } catch (error) {
        if (!isEndpointMissingError(error)) throw error
        try {
          return await gateway.invoke(withPeer({ namespace: 'worktreeUi', method, args, signal }, getPeer))
        } catch (fallbackError) {
          throw isEndpointMissingError(fallbackError) ? error : remapWorktreeErrorToForge(fallbackError)
        }
      }
    }
    if (namespace === 'workspaceFiles') {
      return invokeWorkspaceFiles(method, args, signal)
    }
    if (namespace === 'session' && method === 'search') {
      return invokeSessionSearch(args, signal)
    }
    return gateway.invoke(withPeer({ namespace, method, args, signal }, getPeer))
  }

  function filterInvokeResult(filter: string | undefined, value: unknown): unknown {
    if (filter === 'session-list') return filterSessionListResult(value, isAccessible)
    if (filter === 'session-reference-candidates') return filterAccessibleCandidateRows(value, isAccessible)
    if (filter === 'model-catalog') return filterModelCatalogResult(value)
    if (filter === 'workspace-value') return filterWorkspaceValueResult(value, isAccessible)
    if (filter === 'session-search') return filterSessionSearchResult(value, isAccessible)
    return value
  }

  async function sendInvokeSuccess(
    req: IncomingMessage,
    res: ServerResponse,
    namespace: string,
    method: string,
    travels: unknown,
  ): Promise<void> {
    const isBinaryMethod = INVOKE_BINARY_RESULT_METHODS.has(`${namespace}/${method}`)
    if (isBinaryMethod) {
      const ifVersion = headerValue(req, IF_VERSION_HEADER)?.trim()
      if (
        ifVersion !== undefined &&
        ifVersion !== '' &&
        isPlainObject(travels) &&
        typeof travels.version === 'string' &&
        travels.version !== '' &&
        travels.version === ifVersion
      ) {
        sendJson(res, 200, { ok: true, notModified: true, version: travels.version })
        return
      }
    }
    if (isBinaryMethod && headerValue(req, BINARY_ENVELOPE_REQUEST_HEADER) === '1') {
      let envelope: Buffer | null = null
      try {
        envelope = encodeBinaryEnvelope(travels)
      } catch {
        envelope = null
      }
      if (envelope !== null) {
        res.setHeader('Content-Type', 'application/octet-stream')
        res.setHeader('Content-Length', String(envelope.byteLength))
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
        res.setHeader('x-zr-content-encoding', BINARY_ENVELOPE_ENCODING)
        res.writeHead(200)
        res.end(envelope)
        return
      }
    }
    const wire = isBinaryMethod ? markInvokeBinary(travels) : travels
    await sendCompressedJson(req, res, 200, { ok: true, value: wire })
  }

  async function handleInvoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, res, maxInvokeBodyBytes)
    if (body === undefined) return
    const namespace = body.namespace
    const method = body.method
    const args = body.args
    if (
      typeof namespace !== 'string' ||
      namespace === '' ||
      typeof method !== 'string' ||
      method === '' ||
      !isPlainObject(args)
    ) {
      sendJson(res, 400, { ok: false, error: { code: 'bad-request' } })
      return
    }
    const decision = decideInvoke(namespace, method, args, isAccessible)
    if (!decision.allow) {
      sendJson(res, 403, { ok: false, error: { code: decision.reason } })
      return
    }
    const device = headerValue(req, 'x-zen-remote-device') ?? ''
    const releaseInvokeSlot = acquireInvokeSlot(device)
    if (releaseInvokeSlot === null) {
      sendJson(res, 429, { ok: false, error: { code: 'too-many-invokes' } })
      return
    }

    const hangUp = new AbortController()
    const onClientGone = (): void => {
      if (!res.writableEnded) hangUp.abort()
    }
    res.on('close', onClientGone)
    let unsharedDuringRewind: Set<string> | undefined
    try {
      const guardResult = runPreInvokeGuards(res, namespace, method, args, hangUp.signal)
      if (guardResult === false) return
      if (guardResult !== true) {
        if (!(await guardResult)) return
        const recheck = decideInvoke(namespace, method, args, isAccessible)
        if (!recheck.allow) {
          sendJson(res, 403, { ok: false, error: { code: recheck.reason } })
          return
        }
      }

      let value: unknown
      if (namespace === 'rewind' && method === 'rewind') {
        if (hasRewind?.() === false) {
          sendJson(res, 200, { ok: false, error: { code: 'gateway/invocation-unavailable' } })
          return
        }
        const rewindSourceId =
          isPlainObject(args.request) && typeof args.request.sessionId === 'string'
            ? args.request.sessionId
            : ''
        const releaseRewind = deferredRewinds.acquire(rewindSourceId)
        const unshared = new Set<string>()
        unsharedDuringRewind = unshared
        const unsubRewind = store.subscribe((ev) => {
          if (ev.type === 'unshared') unshared.add(ev.sessionId)
          else if (ev.type === 'shared') unshared.delete(ev.sessionId)
        })
        try {
          value = await gateway.invoke(withPeer({ namespace, method, args, signal: hangUp.signal }, getPeer))
        } finally {
          unsubRewind()
          releaseRewind()
        }
      } else {
        value = await dispatchInvokeCall(namespace, method, args, hangUp.signal)
      }

      if (
        (namespace === 'session' && (method === 'create' || method === 'fork')) ||
        (namespace === 'sidechat' && method === 'fork')
      ) {
        const created = isPlainObject(value) && typeof value.sessionId === 'string' ? value.sessionId : undefined
        if (created !== undefined) store.share(created)
      } else if (namespace === 'rewind' && method === 'rewind') {
        if (!decideInvoke(namespace, method, args, isAccessible).allow) {
          sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
          return
        }
        const created =
          isPlainObject(value) && typeof value.newSessionId === 'string' && value.newSessionId !== ''
            ? value.newSessionId
            : undefined
        if (created === undefined) {
          await sendCompressedJson(req, res, 200, { ok: false, error: { code: 'gateway/internal' } })
          return
        }
        if (unsharedDuringRewind?.has(created)) {
          sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
          return
        }
        store.share(created)
        if (!isAccessible(created)) {
          sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
          return
        }
      }

      const travels = filterInvokeResult(decision.filter, value)
      await sendInvokeSuccess(req, res, namespace, method, travels)
    } catch (error) {
      if (namespace === 'rewind' && method === 'rewind') {
        if (!decideInvoke(namespace, method, args, isAccessible).allow) {
          sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
          return
        }
        const env = errorEnvelopeOf(error)
        if (env.error.code === 'session/workspace-attach-failed') {
          const partialChild =
            isPlainObject(env.error.details) &&
            typeof env.error.details.sessionId === 'string' &&
            env.error.details.sessionId !== ''
              ? env.error.details.sessionId
              : undefined
          if (partialChild !== undefined && unsharedDuringRewind?.has(partialChild)) {
            sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
            return
          }
          if (partialChild === undefined || !isAccessible(partialChild)) {
            await sendCompressedJson(req, res, 200, { ok: false, error: { code: 'gateway/internal' } })
            return
          }
        }
        await sendCompressedJson(req, res, 200, env)
        return
      }
      const envOptions =
        namespace === 'workspace' && method === 'deleteSession'
          ? { allowStringArrayKeys: DELETE_SESSION_ERROR_ARRAY_KEYS }
          : undefined
      await sendCompressedJson(req, res, 200, errorEnvelopeOf(error, envOptions))
    } finally {
      res.off('close', onClientGone)
      releaseInvokeSlot()
    }
  }

  return function handleInvokeRoute(req, res, pathname): Promise<void> | false {
    if (req.method !== 'POST' || pathname !== `${prefix}/v1/invoke`) return false
    return handleInvoke(req, res)
  }
}
