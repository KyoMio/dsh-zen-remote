import type { RemoteStatusView } from '../client-data/remote-status.ts';
import { type RemoteWorkspaceDisplay, type RemoteWorkspaceHeaderCopy, type SidebarLang } from '../client-data/remote-workspace-sidebar.ts';
export interface MobileWorkspaceListEntry<W extends string = string> {
    readonly workspaceId: W;
    readonly title: string;
}
export interface MobileLocalWorkspaceRow<W extends string = string> {
    readonly kind: 'local';
    readonly workspaceId: W;
    readonly title: string;
}
export interface MobileRemoteWorkspaceRow<W extends string = string> {
    readonly kind: 'remote';
    readonly workspaceId: W;
    readonly title: string;
    readonly display: RemoteWorkspaceDisplay;
}
export type MobileWorkspaceRow<W extends string = string> = MobileLocalWorkspaceRow<W> | MobileRemoteWorkspaceRow<W>;
export interface MobileWorkspaceGroups<W extends string = string> {
    readonly local: readonly MobileLocalWorkspaceRow<W>[];
    readonly remote: readonly MobileRemoteWorkspaceRow<W>[];
    readonly remoteHeader: RemoteWorkspaceHeaderCopy | undefined;
}
export interface MobileTopBarWorkspace {
    readonly kind: 'all' | 'local' | 'remote';
    readonly workspaceId: string | undefined;
    readonly title: string;
    readonly remote: RemoteWorkspaceDisplay | undefined;
}
/**
 * Split a workspace list into local rows (kept verbatim, in order) and remote
 * rows (clean name + host pill + status state + online count header). The
 * header is `undefined` whenever there is no remote workspace in the list.
 */
export declare function buildMobileWorkspaceGroups<W extends string>(params: {
    readonly items: readonly MobileWorkspaceListEntry<W>[];
    readonly statusView: RemoteStatusView | undefined;
    readonly lang: SidebarLang;
}): MobileWorkspaceGroups<W>;
/**
 * Resolve the top-bar workspace button: `all` and local workspaces keep the
 * pre-existing title rule, while a pinned virtual workspace uses the clean
 * workspace name plus host capsule and status dot even before its catalog row
 * arrives (the cached raw title is parsed, never shown verbatim).
 */
export declare function resolveMobileTopBarWorkspace(params: {
    readonly selected: string | null;
    readonly selectedWorkspace: MobileWorkspaceListEntry<string> | undefined;
    readonly savedTitle: string | undefined;
    readonly allTitle: string;
    readonly statusView: RemoteStatusView | undefined;
    readonly lang: SidebarLang;
}): MobileTopBarWorkspace;
/**
 * The subscription gate: a local-only host with no pinned remote workspace
 * never touches the remote-status store, so it never opens a
 * `/_dsh/zen-remote/client/remote-status` request from the phone shell.
 */
export declare function shouldSubscribeRemoteWorkspaceStatus(items: readonly MobileWorkspaceListEntry<string>[], selected: string | null): boolean;
//# sourceMappingURL=mobile-workspace-list.d.ts.map