/**
 * Phone PWA workspace list shaping (KMN-38 option A parity with the desktop
 * sidebar): split local and remote workspaces, resolve each remote row's
 * clean workspace name, host pill and live status state through the shared
 * `client-data/remote-workspace-sidebar.ts` helpers, resolve the top-bar
 * workspace button (including the cached-title fallback while a pinned remote
 * workspace's catalog row has not arrived yet), and decide whether the
 * remote-status store needs a subscription at all.
 *
 * Pure: no React, no DOM. MobileHome calls these; tests drive them directly.
 */
import { isVirtual } from '../virtual-id.ts'
import type { RemoteStatusView } from '../client-data/remote-status.ts'
import {
  formatLocalWorkspaceHeader,
  formatRemoteWorkspaceHeader,
  resolveRemoteWorkspaceDisplay,
  summarizeRemoteWorkspaceStates,
  type LocalWorkspaceHeaderCopy,
  type RemoteWorkspaceDisplay,
  type RemoteWorkspaceHeaderCopy,
  type SidebarLang,
} from '../client-data/remote-workspace-sidebar.ts'

export interface MobileWorkspaceListEntry<W extends string = string> {
  readonly workspaceId: W
  readonly title: string
}

export interface MobileLocalWorkspaceRow<W extends string = string> {
  readonly kind: 'local'
  readonly workspaceId: W
  readonly title: string
}

export interface MobileRemoteWorkspaceRow<W extends string = string> {
  readonly kind: 'remote'
  readonly workspaceId: W
  readonly title: string
  readonly display: RemoteWorkspaceDisplay
}

export type MobileWorkspaceRow<W extends string = string> =
  | MobileLocalWorkspaceRow<W>
  | MobileRemoteWorkspaceRow<W>

export interface MobileWorkspaceGroups<W extends string = string> {
  readonly local: readonly MobileLocalWorkspaceRow<W>[]
  readonly remote: readonly MobileRemoteWorkspaceRow<W>[]
  readonly remoteHeader: RemoteWorkspaceHeaderCopy | undefined
  readonly localHeader: LocalWorkspaceHeaderCopy | undefined
}

export interface MobileTopBarWorkspace {
  readonly kind: 'all' | 'local' | 'remote'
  readonly workspaceId: string | undefined
  readonly title: string
  readonly remote: RemoteWorkspaceDisplay | undefined
}

/**
 * Split a workspace list into remote rows (clean name + host pill + status
 * state + online count header) and local rows (kept verbatim, in order).
 * `remoteHeader` is `undefined` whenever there is no remote workspace, and
 * `localHeader` is emitted only when both remote and local rows exist.
 */
export function buildMobileWorkspaceGroups<W extends string>(params: {
  readonly items: readonly MobileWorkspaceListEntry<W>[]
  readonly statusView: RemoteStatusView | undefined
  readonly lang: SidebarLang
}): MobileWorkspaceGroups<W> {
  const local: MobileLocalWorkspaceRow<W>[] = []
  const remote: MobileRemoteWorkspaceRow<W>[] = []
  for (const item of params.items) {
    if (!isVirtual(item.workspaceId)) {
      local.push({ kind: 'local', workspaceId: item.workspaceId, title: item.title })
      continue
    }
    remote.push({
      kind: 'remote',
      workspaceId: item.workspaceId,
      title: item.title,
      display: resolveRemoteWorkspaceDisplay({
        workspaceId: item.workspaceId,
        rawTitle: item.title,
        statusView: params.statusView,
        lang: params.lang,
      }),
    })
  }
  const remoteHeader = remote.length === 0
    ? undefined
    : formatRemoteWorkspaceHeader(
        summarizeRemoteWorkspaceStates(remote.map((row) => row.display.state)),
        params.lang,
      )
  const localHeader = remote.length > 0 && local.length > 0
    ? formatLocalWorkspaceHeader(params.lang)
    : undefined
  return { local, remote, remoteHeader, localHeader }
}

/**
 * Resolve the top-bar workspace button: `all` and local workspaces keep the
 * pre-existing title rule, while a pinned virtual workspace uses the clean
 * workspace name plus host capsule and status dot even before its catalog row
 * arrives (the cached raw title is parsed, never shown verbatim).
 */
export function resolveMobileTopBarWorkspace(params: {
  readonly selected: string | null
  readonly selectedWorkspace: MobileWorkspaceListEntry<string> | undefined
  readonly savedTitle: string | undefined
  readonly allTitle: string
  readonly statusView: RemoteStatusView | undefined
  readonly lang: SidebarLang
}): MobileTopBarWorkspace {
  const selected = params.selected
  if (selected === null || selected === 'all') {
    return { kind: 'all', workspaceId: undefined, title: params.allTitle, remote: undefined }
  }
  if (isVirtual(selected)) {
    const rawTitle = params.selectedWorkspace?.title ?? params.savedTitle ?? ''
    const display = resolveRemoteWorkspaceDisplay({
      workspaceId: selected,
      rawTitle,
      statusView: params.statusView,
      lang: params.lang,
    })
    return {
      kind: 'remote',
      workspaceId: selected,
      title: display.workspaceName !== '' ? display.workspaceName : params.allTitle,
      remote: display,
    }
  }
  return {
    kind: 'local',
    workspaceId: selected,
    title: params.selectedWorkspace?.title ?? params.savedTitle ?? params.allTitle,
    remote: undefined,
  }
}

/**
 * The subscription gate: only a catalog that actually contains a `zr~`
 * remote workspace opens the remote-status store. A cached virtual
 * `selected` id alone is not enough: a peer that once selected a remote
 * workspace and reopened as a pure host must not fire a remote-status
 * request while the catalog is still loading. The cold-start top bar still
 * renders its cached title through `resolveMobileTopBarWorkspace` and starts
 * subscribing as soon as the remote row arrives in `items`.
 */
export function shouldSubscribeRemoteWorkspaceStatus(
  items: readonly MobileWorkspaceListEntry<string>[],
): boolean {
  return items.some((item) => isVirtual(item.workspaceId))
}
