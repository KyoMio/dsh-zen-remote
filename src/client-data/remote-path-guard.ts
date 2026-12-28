import { fromVirtual } from '../virtual-id.ts'
import { isPathContained, type RemotePlatform } from './remote-path.ts'

export interface WorkspacePathItemLike {
  readonly workspaceId: string
  readonly path?: string | undefined
  readonly defaultEnvironmentId?: string | undefined
}

export interface WorkspaceEnvironmentLike {
  readonly environmentId: string
  readonly resources?: readonly { readonly kind: string; readonly path?: string | undefined }[] | undefined
}

const WIN32_PATH_RE = /^[A-Za-z]:[\\/]|^\\\\/
const DARWIN_PRIVATE_LINK_RE = /^\/private\/(var|tmp|etc)(?=\/|$)/i

function resolvePlatform(
  candidatePath: string,
  rootPath: string,
  platform?: RemotePlatform,
): RemotePlatform | null {
  const candidateWin = WIN32_PATH_RE.test(candidatePath)
  const rootWin = WIN32_PATH_RE.test(rootPath)
  if (candidateWin !== rootWin) return null
  if (candidateWin) return 'win32'
  return platform === 'darwin' ? 'darwin' : 'linux'
}

function normalizeForComparison(input: string, platform: RemotePlatform): string {
  return platform === 'darwin' ? input.replace(DARWIN_PRIVATE_LINK_RE, '/$1') : input
}

function resolvePlatformPair(
  platform?:
    | RemotePlatform
    | {
        readonly localPlatform?: RemotePlatform | undefined
        readonly remotePlatform?: RemotePlatform | undefined
      },
): {
  readonly localPlatform: RemotePlatform | undefined
  readonly remotePlatform: RemotePlatform | undefined
} {
  if (typeof platform === 'object' && platform !== null) {
    return {
      localPlatform: platform.localPlatform,
      remotePlatform: platform.remotePlatform,
    }
  }
  return { localPlatform: platform, remotePlatform: platform }
}

function addUniquePath(target: string[], seen: Set<string>, rawPath: unknown): void {
  if (typeof rawPath !== 'string' || rawPath === '' || seen.has(rawPath)) return
  seen.add(rawPath)
  target.push(rawPath)
}

function collectEnvDirPaths(env: WorkspaceEnvironmentLike | undefined): readonly string[] {
  if (env === undefined || !Array.isArray(env.resources)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const res of env.resources) {
    if (res.kind !== 'dir') continue
    addUniquePath(out, seen, res.path)
  }
  return out
}

export function collectWorkspaceDirectoryPaths(
  items: readonly WorkspacePathItemLike[],
  environments: readonly WorkspaceEnvironmentLike[],
): {
  readonly localPaths: readonly string[]
  readonly remoteByWorkspace: ReadonlyMap<string, { readonly serverId: string; readonly paths: readonly string[] }>
  readonly allRemotePaths: readonly string[]
} {
  const envById = new Map<string, WorkspaceEnvironmentLike>()
  for (const env of environments) {
    if (typeof env.environmentId !== 'string' || env.environmentId === '') continue
    envById.set(env.environmentId, env)
  }

  const localPaths: string[] = []
  const localSeen = new Set<string>()
  const allRemotePaths: string[] = []
  const allRemoteSeen = new Set<string>()
  const remoteByWorkspace = new Map<string, { readonly serverId: string; readonly paths: readonly string[] }>()
  const seenEnvIds = new Set<string>()

  for (const item of items) {
    if (typeof item.workspaceId !== 'string' || item.workspaceId === '') continue
    const itemPaths: string[] = []
    const itemSeen = new Set<string>()
    addUniquePath(itemPaths, itemSeen, item.path)
    if (typeof item.defaultEnvironmentId === 'string' && item.defaultEnvironmentId !== '') {
      seenEnvIds.add(item.defaultEnvironmentId)
      for (const p of collectEnvDirPaths(envById.get(item.defaultEnvironmentId))) {
        addUniquePath(itemPaths, itemSeen, p)
      }
    }
    const parts = fromVirtual(item.workspaceId)
    if (parts === undefined) {
      for (const p of itemPaths) addUniquePath(localPaths, localSeen, p)
    } else {
      remoteByWorkspace.set(item.workspaceId, { serverId: parts.serverId, paths: itemPaths })
      for (const p of itemPaths) addUniquePath(allRemotePaths, allRemoteSeen, p)
    }
  }

  for (const env of environments) {
    if (typeof env.environmentId !== 'string' || env.environmentId === '') continue
    if (seenEnvIds.has(env.environmentId)) continue
    const envPaths = collectEnvDirPaths(env)
    if (fromVirtual(env.environmentId) === undefined) {
      for (const p of envPaths) addUniquePath(localPaths, localSeen, p)
    } else {
      for (const p of envPaths) addUniquePath(allRemotePaths, allRemoteSeen, p)
    }
  }

  return { localPaths, remoteByWorkspace, allRemotePaths }
}

export function isPathInAnyRoot(
  candidatePath: string,
  roots: readonly string[],
  platform?: RemotePlatform,
): boolean {
  if (typeof candidatePath !== 'string' || candidatePath === '') return false
  for (const root of roots) {
    if (typeof root !== 'string' || root === '') continue
    const effectivePlatform = resolvePlatform(candidatePath, root, platform)
    if (effectivePlatform === null) continue
    if (
      isPathContained(
        normalizeForComparison(candidatePath, effectivePlatform),
        normalizeForComparison(root, effectivePlatform),
        effectivePlatform,
      )
    ) {
      return true
    }
  }
  return false
}

export function isDisjointRemotePath(
  candidatePath: string,
  localRoots: readonly string[],
  remoteRoots: readonly string[],
  platform?:
    | RemotePlatform
    | {
        readonly localPlatform?: RemotePlatform | undefined
        readonly remotePlatform?: RemotePlatform | undefined
      },
): boolean {
  const { localPlatform, remotePlatform } = resolvePlatformPair(platform)
  if (!isPathInAnyRoot(candidatePath, remoteRoots, remotePlatform)) return false
  return !isPathInAnyRoot(candidatePath, localRoots, localPlatform)
}

export function partitionRemoteCheckResources(
  requestedPaths: readonly string[],
  activeRemotePaths: readonly string[],
  localPaths: readonly string[],
  platform?:
    | RemotePlatform
    | {
        readonly localPlatform?: RemotePlatform | undefined
        readonly remotePlatform?: RemotePlatform | undefined
      },
):
  | { readonly handled: false }
  | {
      readonly handled: true
      readonly nonAliased: readonly string[]
      readonly aliased: readonly string[]
    } {
  if (requestedPaths.length === 0 || activeRemotePaths.length === 0) {
    return { handled: false }
  }
  const { localPlatform, remotePlatform } = resolvePlatformPair(platform)
  for (const requested of requestedPaths) {
    if (typeof requested !== 'string' || requested === '') return { handled: false }
    if (!isPathInAnyRoot(requested, activeRemotePaths, remotePlatform)) {
      return { handled: false }
    }
  }
  const nonAliased: string[] = []
  const aliased: string[] = []
  for (const requested of requestedPaths) {
    if (isPathInAnyRoot(requested, localPaths, localPlatform)) {
      aliased.push(requested)
    } else {
      nonAliased.push(requested)
    }
  }
  return { handled: true, nonAliased, aliased }
}
