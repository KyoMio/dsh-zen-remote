import type { RemoteStatusView } from '../client-data/remote-status.ts';
import { type LocalWorkspaceHeaderCopy, type RemoteWorkspaceDisplay, type RemoteWorkspaceHeaderCopy, type SidebarLang } from '../client-data/remote-workspace-sidebar.ts';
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
    readonly localHeader: LocalWorkspaceHeaderCopy | undefined;
}
export interface MobileTopBarWorkspace {
    readonly kind: 'all' | 'local' | 'remote';
    readonly workspaceId: string | undefined;
    readonly title: string;
    readonly remote: RemoteWorkspaceDisplay | undefined;
}
/**
 * Split a workspace list into remote rows (clean name + host pill + status
 * state + online count header) and local rows (kept verbatim, in order).
 * `remoteHeader` is `undefined` whenever there is no remote workspace, and
 * `localHeader` is emitted only when both remote and local rows exist.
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
 * The subscription gate: only a catalog that actually contains a `zr~`
 * remote workspace opens the remote-status store. A cached virtual
 * `selected` id alone is not enough: a peer that once selected a remote
 * workspace and reopened as a pure host must not fire a remote-status
 * request while the catalog is still loading. The cold-start top bar still
 * renders its cached title through `resolveMobileTopBarWorkspace` and starts
 * subscribing as soon as the remote row arrives in `items`.
 */
export declare function shouldSubscribeRemoteWorkspaceStatus(items: readonly MobileWorkspaceListEntry<string>[]): boolean;
//# sourceMappingURL=mobile-workspace-list.d.ts.map