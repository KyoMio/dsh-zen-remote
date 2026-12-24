import {
  lstat as fsLstat,
  mkdir as fsMkdir,
  opendir as fsOpendir,
  realpath as fsRealpath,
  stat as fsStat,
} from 'node:fs/promises'
import type { Dirent, Stats } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildPathCrumbs,
  isFullyQualifiedPath,
  isPathContained,
  validateDirectorySegment,
  type DirectoryCrumb,
} from './client-data/remote-path.js'

export type { DirectoryCrumb } from './client-data/remote-path.js'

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

export type RemoteFsErrorCode =
  | 'directory-picker/unreadable'
  | 'directory-picker/exists'
  | 'directory-picker/create-failed'
  | 'directory-picker/unavailable'
  | 'too-many-invokes'

export class RemoteFsError extends Error {
  readonly code: RemoteFsErrorCode
  readonly details: Readonly<Record<string, string>>

  constructor(
    code: RemoteFsErrorCode,
    message: string,
    details: Readonly<Record<string, string>> = {},
  ) {
    super(message)
    this.name = 'RemoteFsError'
    this.code = code
    this.details = details
  }
}

export interface RemoteFsPolicy {
  readonly allowedRoots: readonly string[]
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly maxEntries?: number
  readonly timeoutMs?: number
}

export interface RemoteDirHandle {
  read(): Promise<Pick<Dirent, 'name' | 'isDirectory' | 'isSymbolicLink'> | null>
  close(): Promise<void>
}

export interface RemoteFsOps {
  opendir(targetPath: string): Promise<RemoteDirHandle>
  stat(targetPath: string): Promise<Pick<Stats, 'isDirectory'>>
  lstat(targetPath: string): Promise<Pick<Stats, 'isDirectory' | 'isSymbolicLink'>>
  realpath(targetPath: string): Promise<string>
  mkdir(targetPath: string, options: { recursive: false }): Promise<string | undefined | void>
}

export interface RemoteFsLimiter {
  readonly maxConcurrency: number
  readonly active: number
  run<T>(fn: () => Promise<T>): Promise<T>
}

export interface ResolveRootsOptions {
  readonly platform?: NodeJS.Platform
  readonly fs?: RemoteFsOps
  readonly signal?: AbortSignal
}

export interface ValidatePathOptions {
  readonly fs?: RemoteFsOps
  readonly signal?: AbortSignal
  readonly resolvedRoots?: readonly string[]
}

export interface ListDirectoryOptions {
  readonly includeHidden?: boolean
  readonly signal?: AbortSignal
  readonly fs?: RemoteFsOps
  readonly limiter?: RemoteFsLimiter
}

export interface CreateDirectoryOptions {
  readonly signal?: AbortSignal
  readonly fs?: RemoteFsOps
  readonly limiter?: RemoteFsLimiter
}

const DEFAULT_MAX_ENTRIES = 1000
const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MAX_CONCURRENCY = 4
const ALLOWED_ROOTS_CRUMB_NAME = 'Allowed roots'
const OUTSIDE_ROOTS_MESSAGE = 'Directory is outside allowed workspace roots'

const DEFAULT_FS_OPS: RemoteFsOps = {
  opendir: (targetPath) => fsOpendir(targetPath),
  stat: (targetPath) => fsStat(targetPath),
  lstat: (targetPath) => fsLstat(targetPath),
  realpath: (targetPath) => fsRealpath(targetPath),
  mkdir: (targetPath, options) => fsMkdir(targetPath, options),
}

export function createRemoteFsLimiter(maxConcurrency = DEFAULT_MAX_CONCURRENCY): RemoteFsLimiter {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new RangeError('maxConcurrency must be a positive integer')
  }
  let inFlight = 0
  return {
    maxConcurrency,
    get active() {
      return inFlight
    },
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (inFlight >= maxConcurrency) {
        throw new RemoteFsError('too-many-invokes', 'Too many concurrent filesystem requests')
      }
      inFlight += 1
      try {
        return await fn()
      } finally {
        inFlight -= 1
      }
    },
  }
}

const DEFAULT_LIMITER = createRemoteFsLimiter(DEFAULT_MAX_CONCURRENCY)

function pathApiFor(platform: NodeJS.Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function dedupeKey(value: string, platform: NodeJS.Platform): string {
  return platform === 'win32' || platform === 'darwin' ? value.toLowerCase() : value
}

function resolveMaxEntries(raw: number | undefined): number {
  return raw !== undefined && Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_ENTRIES
}

function resolveTimeoutMs(raw: number | undefined): number {
  return raw !== undefined && Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS
}

function createTimeoutError(): Error {
  const err = new Error('The operation was aborted due to timeout')
  err.name = 'TimeoutError'
  return err
}

function createOperationSignal(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): { readonly signal: AbortSignal; cleanup(): void } {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let cleaned = false

  const onCallerAbort = (): void => {
    if (!controller.signal.aborted) {
      controller.abort(callerSignal?.reason)
    }
  }

  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    callerSignal?.removeEventListener('abort', onCallerAbort)
  }

  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason)
    return { signal: controller.signal, cleanup }
  }

  callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
  timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(createTimeoutError())
    }
  }, timeoutMs)
  timer.unref?.()

  return { signal: controller.signal, cleanup }
}

function createAbortError(signal: AbortSignal): RemoteFsError {
  const reason: unknown = signal.reason
  if (reason instanceof Error && reason.name === 'TimeoutError') {
    return new RemoteFsError('directory-picker/unreadable', 'Directory operation timed out')
  }
  return new RemoteFsError('directory-picker/unreadable', 'Directory operation was aborted')
}

function closeQuietly(dir: RemoteDirHandle): void {
  try {
    void Promise.resolve(dir.close()).catch(() => {})
  } catch {}
}

function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onLateResolve?: (value: T) => void,
): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    promise.then(
      (value) => {
        try {
          onLateResolve?.(value)
        } catch {}
      },
      () => {},
    )
    return Promise.reject(createAbortError(signal))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.then(
        (value) => {
          try {
            onLateResolve?.(value)
          } catch {}
        },
        () => {},
      )
      reject(createAbortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function isContainedInAny(candidate: string, roots: readonly string[], platform: NodeJS.Platform): boolean {
  return roots.some((root) => isPathContained(candidate, root, platform))
}

function compareEntries(a: DirectoryEntry, b: DirectoryEntry): number {
  const left = a.name.toLowerCase()
  const right = b.name.toLowerCase()
  if (left < right) return -1
  if (left > right) return 1
  if (a.name < b.name) return -1
  if (a.name > b.name) return 1
  return 0
}

export async function resolveAllowedRoots(
  roots: readonly string[],
  options: ResolveRootsOptions = {},
): Promise<readonly string[]> {
  if (roots.length === 0) return []
  const platform = options.platform ?? process.platform
  const ops = options.fs ?? DEFAULT_FS_OPS
  const signal = options.signal
  const pathApi = pathApiFor(platform)
  const seen = new Set<string>()
  const resolvedRoots: string[] = []

  for (const rawRoot of roots) {
    if (!isFullyQualifiedPath(rawRoot, platform)) continue
    const resolved = pathApi.resolve(rawRoot)
    let canonical: string
    try {
      canonical = await raceAbort(ops.realpath(resolved), signal)
    } catch {
      if (signal?.aborted) throw createAbortError(signal)
      continue
    }
    if (!isFullyQualifiedPath(canonical, platform)) continue
    let st: Pick<Stats, 'isDirectory'>
    try {
      st = await raceAbort(ops.stat(canonical), signal)
    } catch {
      if (signal?.aborted) throw createAbortError(signal)
      continue
    }
    if (!st.isDirectory()) continue
    const key = dedupeKey(canonical, platform)
    if (seen.has(key)) continue
    seen.add(key)
    resolvedRoots.push(canonical)
  }

  if (resolvedRoots.length === 0) {
    throw new RemoteFsError('directory-picker/unavailable', 'No configured allowed workspace root is available')
  }
  return resolvedRoots
}

export async function validateRemoteDirectoryPath(
  input: string,
  policy: RemoteFsPolicy,
  options: ValidatePathOptions = {},
): Promise<string> {
  const platform = policy.platform ?? process.platform
  const ops = options.fs ?? DEFAULT_FS_OPS
  const signal = options.signal
  const pathApi = pathApiFor(platform)
  const resolvedRoots =
    options.resolvedRoots ??
    (await resolveAllowedRoots(policy.allowedRoots, { platform, fs: ops, signal }))
  const allowlistActive = resolvedRoots.length > 0

  if (!isFullyQualifiedPath(input, platform)) {
    throw new RemoteFsError(
      'directory-picker/unreadable',
      allowlistActive ? OUTSIDE_ROOTS_MESSAGE : 'Directory path must be fully qualified',
      { path: '' },
    )
  }

  const resolved = pathApi.resolve(input)
  let canonical: string
  try {
    canonical = await raceAbort(ops.realpath(resolved), signal)
  } catch {
    if (signal?.aborted) throw createAbortError(signal)
    throw new RemoteFsError(
      'directory-picker/unreadable',
      allowlistActive ? OUTSIDE_ROOTS_MESSAGE : 'Directory is unreadable',
      { path: '' },
    )
  }

  if (!isFullyQualifiedPath(canonical, platform)) {
    throw new RemoteFsError(
      'directory-picker/unreadable',
      allowlistActive ? OUTSIDE_ROOTS_MESSAGE : 'Directory is unreadable',
      { path: '' },
    )
  }

  if (allowlistActive && !isContainedInAny(canonical, resolvedRoots, platform)) {
    throw new RemoteFsError('directory-picker/unreadable', OUTSIDE_ROOTS_MESSAGE, { path: '' })
  }

  let st: Pick<Stats, 'isDirectory'>
  try {
    st = await raceAbort(ops.stat(canonical), signal)
  } catch {
    if (signal?.aborted) throw createAbortError(signal)
    throw new RemoteFsError(
      'directory-picker/unreadable',
      allowlistActive ? OUTSIDE_ROOTS_MESSAGE : 'Directory is unreadable',
      { path: '' },
    )
  }

  if (!st.isDirectory()) {
    throw new RemoteFsError(
      'directory-picker/unreadable',
      allowlistActive ? OUTSIDE_ROOTS_MESSAGE : 'Path is not a directory',
      { path: '' },
    )
  }

  return canonical
}

async function resolveListingHome(
  rawHome: string,
  resolvedRoots: readonly string[],
  platform: NodeJS.Platform,
  ops: RemoteFsOps,
  signal: AbortSignal,
): Promise<string> {
  let canonicalHome = rawHome
  if (isFullyQualifiedPath(rawHome, platform)) {
    try {
      canonicalHome = await raceAbort(ops.realpath(pathApiFor(platform).resolve(rawHome)), signal)
    } catch {
      if (signal.aborted) throw createAbortError(signal)
    }
  }
  if (resolvedRoots.length === 0) return canonicalHome
  if (isContainedInAny(canonicalHome, resolvedRoots, platform)) return canonicalHome
  return resolvedRoots.length === 1 ? (resolvedRoots[0] as string) : ''
}

function buildScopedCrumbs(
  targetPath: string,
  resolvedRoots: readonly string[],
  platform: NodeJS.Platform,
): readonly DirectoryCrumb[] {
  const rawCrumbs = buildPathCrumbs(targetPath, platform)
  if (resolvedRoots.length === 0) return rawCrumbs
  const scoped = rawCrumbs.filter((crumb) => isContainedInAny(crumb.path, resolvedRoots, platform))
  if (resolvedRoots.length > 1) {
    return [{ name: ALLOWED_ROOTS_CRUMB_NAME, path: '', hidden: false }, ...scoped]
  }
  return scoped
}

export async function listRemoteDirectory(
  requestedPath: string | undefined,
  policy: RemoteFsPolicy,
  options: ListDirectoryOptions = {},
): Promise<DirectoryListing> {
  const limiter = options.limiter ?? DEFAULT_LIMITER
  return limiter.run(async () => {
    const platform = policy.platform ?? process.platform
    const ops = options.fs ?? DEFAULT_FS_OPS
    const pathApi = pathApiFor(platform)
    const maxEntries = resolveMaxEntries(policy.maxEntries)
    const timeoutMs = resolveTimeoutMs(policy.timeoutMs)
    const includeHidden = options.includeHidden === true
    const opSignal = createOperationSignal(timeoutMs, options.signal)
    const { signal } = opSignal

    try {
      const resolvedRoots = await resolveAllowedRoots(policy.allowedRoots, { platform, fs: ops, signal })
      const rawHome = policy.homeDir ?? os.homedir()
      const home = await resolveListingHome(rawHome, resolvedRoots, platform, ops, signal)
      const isEmptyRequest = requestedPath === undefined || requestedPath === ''

      if (resolvedRoots.length > 1 && isEmptyRequest) {
        const truncated = resolvedRoots.length > maxEntries
        return {
          path: '',
          home,
          crumbs: [{ name: ALLOWED_ROOTS_CRUMB_NAME, path: '', hidden: false }],
          entries: resolvedRoots.slice(0, maxEntries).map((root) => ({
            name: root,
            path: root,
            hidden: false,
          })),
          truncated,
        }
      }

      let targetPath: string
      if (isEmptyRequest) {
        if (resolvedRoots.length === 1) {
          targetPath = resolvedRoots[0] as string
        } else {
          const fallbackRoot = platform === 'win32' ? 'C:\\' : '/'
          const defaultEntry = rawHome || fallbackRoot
          try {
            targetPath = await validateRemoteDirectoryPath(defaultEntry, policy, {
              fs: ops,
              signal,
              resolvedRoots,
            })
          } catch (error) {
            if (signal.aborted || defaultEntry === fallbackRoot) throw error
            targetPath = await validateRemoteDirectoryPath(fallbackRoot, policy, {
              fs: ops,
              signal,
              resolvedRoots,
            })
          }
        }
      } else {
        targetPath = await validateRemoteDirectoryPath(requestedPath, policy, {
          fs: ops,
          signal,
          resolvedRoots,
        })
      }

      const crumbs = buildScopedCrumbs(targetPath, resolvedRoots, platform)
      const allowlistActive = resolvedRoots.length > 0
      const entries: DirectoryEntry[] = []
      let truncated = false
      let dir: RemoteDirHandle | null = null

      try {
        dir = await raceAbort(ops.opendir(targetPath), signal, closeQuietly)
        while (true) {
          const dirent = await raceAbort(dir.read(), signal)
          if (dirent === null) break
          const name = dirent.name
          if (name === '.' || name === '..') continue
          const hidden = name.startsWith('.')
          if (!includeHidden && hidden) continue

          const isDir = dirent.isDirectory()
          const isLink = dirent.isSymbolicLink()
          if (!isDir && !isLink) continue

          const rawEntryPath = pathApi.join(targetPath, name)
          let entryPath = rawEntryPath
          if (isLink) {
            try {
              entryPath = await raceAbort(ops.realpath(rawEntryPath), signal)
            } catch {
              if (signal.aborted) throw createAbortError(signal)
              continue
            }
            if (allowlistActive && !isContainedInAny(entryPath, resolvedRoots, platform)) {
              continue
            }
            let st: Pick<Stats, 'isDirectory'>
            try {
              st = await raceAbort(ops.stat(entryPath), signal)
            } catch {
              if (signal.aborted) throw createAbortError(signal)
              continue
            }
            if (!st.isDirectory()) continue
          }

          if (entries.length >= maxEntries) {
            truncated = true
            break
          }
          entries.push({ name, path: entryPath, hidden })
        }
      } catch (error) {
        if (error instanceof RemoteFsError) throw error
        if (signal.aborted) throw createAbortError(signal)
        throw new RemoteFsError(
          'directory-picker/unreadable',
          allowlistActive ? OUTSIDE_ROOTS_MESSAGE : 'Directory is unreadable',
          { path: '' },
        )
      } finally {
        if (dir !== null) {
          if (signal.aborted) {
            closeQuietly(dir)
          } else {
            let closePromise: Promise<void>
            try {
              closePromise = Promise.resolve(dir.close())
            } catch {
              closePromise = Promise.resolve()
            }
            try {
              await raceAbort(closePromise, signal)
            } catch {
              if (signal.aborted) throw createAbortError(signal)
            }
          }
        }
      }

      entries.sort(compareEntries)
      return { path: targetPath, home, crumbs, entries, truncated }
    } finally {
      opSignal.cleanup()
    }
  })
}

export async function createRemoteDirectory(
  parentPath: string,
  name: string,
  policy: RemoteFsPolicy,
  options: CreateDirectoryOptions = {},
): Promise<string> {
  const limiter = options.limiter ?? DEFAULT_LIMITER
  return limiter.run(async () => {
    const platform = policy.platform ?? process.platform
    const ops = options.fs ?? DEFAULT_FS_OPS
    const pathApi = pathApiFor(platform)
    const timeoutMs = resolveTimeoutMs(policy.timeoutMs)
    const opSignal = createOperationSignal(timeoutMs, options.signal)
    const { signal } = opSignal

    try {
      if (typeof parentPath !== 'string' || parentPath.length === 0) {
        throw new RemoteFsError('directory-picker/create-failed', 'Parent directory is required')
      }
      const segment = validateDirectorySegment(name, platform)
      if (!segment.ok) {
        throw new RemoteFsError('directory-picker/create-failed', segment.reason)
      }

      const resolvedRoots = await resolveAllowedRoots(policy.allowedRoots, { platform, fs: ops, signal })
      const canonicalParent = await validateRemoteDirectoryPath(parentPath, policy, {
        fs: ops,
        signal,
        resolvedRoots,
      })

      const targetPath = pathApi.join(canonicalParent, name)
      try {
        await raceAbort(ops.mkdir(targetPath, { recursive: false }), signal)
      } catch (error) {
        if (error instanceof RemoteFsError) throw error
        if (signal.aborted) throw createAbortError(signal)
        if ((error as NodeJS.ErrnoException | null | undefined)?.code === 'EEXIST') {
          throw new RemoteFsError('directory-picker/exists', 'Directory already exists')
        }
        throw new RemoteFsError('directory-picker/create-failed', 'Failed to create directory')
      }

      let postStat: Pick<Stats, 'isDirectory' | 'isSymbolicLink'>
      try {
        postStat = await raceAbort(ops.lstat(targetPath), signal)
      } catch (error) {
        if (error instanceof RemoteFsError) throw error
        if (signal.aborted) throw createAbortError(signal)
        throw new RemoteFsError('directory-picker/create-failed', 'Created path verification failed')
      }
      if (postStat.isSymbolicLink() || !postStat.isDirectory()) {
        throw new RemoteFsError('directory-picker/create-failed', 'Created path verification failed')
      }

      let canonicalCreated: string
      try {
        canonicalCreated = await raceAbort(ops.realpath(targetPath), signal)
      } catch (error) {
        if (error instanceof RemoteFsError) throw error
        if (signal.aborted) throw createAbortError(signal)
        throw new RemoteFsError('directory-picker/create-failed', 'Created path verification failed')
      }
      if (resolvedRoots.length > 0 && !isContainedInAny(canonicalCreated, resolvedRoots, platform)) {
        throw new RemoteFsError('directory-picker/create-failed', 'Created directory is outside allowed workspace roots')
      }

      return canonicalCreated
    } finally {
      opSignal.cleanup()
    }
  })
}
