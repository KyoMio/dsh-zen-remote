import { isVirtual } from '../virtual-id.ts'

/** DOM attribute stamped onto hidden remote workspace treeitems in the sidebar. */
export const REMOTE_HIDDEN_WORKSPACE_ATTR = 'data-zr-hidden-ws'

/** Structural subset of one Workspace entry needed for visibility checks. */
export interface RemoteWorkspaceEntry {
  readonly workspaceId: string
  readonly sessionIds: readonly string[]
}

/** Structural subset of one Session summary needed for visibility checks. */
export interface RemoteSessionVisibilityInfo {
  readonly blank?: boolean | undefined
  readonly origin?: string | undefined
}

/** Inputs needed to decide whether a remote workspace has active sessions. */
export interface RemoteWorkspaceVisibilityState {
  readonly archivedIds: readonly string[]
  readonly deletingIds?: readonly string[] | undefined
  readonly sessionsById: Readonly<Record<string, RemoteSessionVisibilityInfo | undefined>>
  readonly currentSessionId?: string | undefined
  readonly pinnedWorkspaceIds?: ReadonlySet<string> | undefined
}

const pinnedVisibleRemoteWorkspaces = new Set<string>()
const pinnedVisibleListeners = new Set<() => void>()

function notifyPinnedVisibleListeners(): void {
  for (const listener of [...pinnedVisibleListeners]) listener()
}

export function pinVisibleRemoteWorkspace(workspaceId: string): void {
  if (workspaceId === '' || !isVirtual(workspaceId) || pinnedVisibleRemoteWorkspaces.has(workspaceId)) return
  pinnedVisibleRemoteWorkspaces.add(workspaceId)
  notifyPinnedVisibleListeners()
}

export function unpinVisibleRemoteWorkspace(workspaceId: string): void {
  if (!pinnedVisibleRemoteWorkspaces.delete(workspaceId)) return
  notifyPinnedVisibleListeners()
}

export function clearPinnedVisibleRemoteWorkspaces(): void {
  if (pinnedVisibleRemoteWorkspaces.size === 0) return
  pinnedVisibleRemoteWorkspaces.clear()
  notifyPinnedVisibleListeners()
}

export function getPinnedVisibleRemoteWorkspaces(): ReadonlySet<string> {
  return pinnedVisibleRemoteWorkspaces
}

export function subscribePinnedVisibleRemoteWorkspaces(listener: () => void): () => void {
  pinnedVisibleListeners.add(listener)
  return () => {
    pinnedVisibleListeners.delete(listener)
  }
}

/**
 * Return true when a workspace should remain visible in the sidebar when
 * "hide inactive remote workspaces" is enabled:
 * - Local workspaces (non-`zr~` ids) are ALWAYS visible.
 * - A pinned remote workspace (freshly created in this session) stays visible.
 * - A remote workspace hosting `currentSessionId` is visible while open.
 * - Otherwise, at least one session in `sessionIds` must be non-archived and
 *   neither a subagent nor an unopen blank placeholder.
 */
export function hasActiveRemoteSession(
  workspace: RemoteWorkspaceEntry,
  state: RemoteWorkspaceVisibilityState,
  archivedSet: ReadonlySet<string> = new Set(state.archivedIds),
  deletingSet: ReadonlySet<string> = new Set(state.deletingIds ?? []),
): boolean {
  if (!isVirtual(workspace.workspaceId)) return true
  if (state.pinnedWorkspaceIds?.has(workspace.workspaceId) === true) return true
  if (state.currentSessionId !== undefined && workspace.sessionIds.includes(state.currentSessionId)) {
    return true
  }
  for (const id of workspace.sessionIds) {
    if (archivedSet.has(id) || deletingSet.has(id)) continue
    const summary = state.sessionsById[id]
    if (summary === undefined) return true
    if (summary.origin === 'subagent') continue
    if (summary.blank === true) continue
    return true
  }
  return false
}

/**
 * Compute the set of remote `workspaceId`s that have no active shared sessions
 * and should be hidden in the sidebar / workspace filter lists.
 */
export function hiddenRemoteWorkspaceIds(
  workspaces: readonly RemoteWorkspaceEntry[],
  state: RemoteWorkspaceVisibilityState,
): ReadonlySet<string> {
  const archivedSet = new Set(state.archivedIds)
  const deletingSet = new Set(state.deletingIds ?? [])
  const hidden = new Set<string>()
  for (const workspace of workspaces) {
    if (!hasActiveRemoteSession(workspace, state, archivedSet, deletingSet)) {
      hidden.add(workspace.workspaceId)
    }
  }
  return hidden
}
