import type { RemoteServerStatusView, RemoteStatusView } from './remote-status.ts';
export type SidebarLang = 'zh' | 'en';
export type RemoteWorkspaceAnnotation = 'none' | 'offline' | 'revoked' | 'unpaired' | 'mismatch';
export type RemoteWorkspaceState = 'online' | 'offline' | 'revoked' | 'unpaired' | 'mismatch' | 'unknown';
export interface ParsedRemoteWorkspaceTitle {
    readonly hostName: string;
    readonly workspaceName: string;
    readonly annotation: RemoteWorkspaceAnnotation;
}
export interface RemoteWorkspaceStateDescription {
    readonly state: RemoteWorkspaceState;
    readonly label: string;
    readonly tooltip: string;
    readonly showLabel: boolean;
}
export interface RemoteWorkspaceHeaderSummary {
    readonly online: number;
    readonly total: number;
}
export interface RemoteWorkspaceHeaderCopy {
    readonly title: string;
    readonly count: string;
}
export interface LocalWorkspaceHeaderCopy {
    readonly title: string;
}
export interface StorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem?(key: string): void;
}
export declare const REMOTE_WS_SECTION_COLLAPSED_KEY = "zr.remoteWorkspaceSectionCollapsed.v1";
export interface RemoteWorkspaceDisplay {
    readonly serverId: string | undefined;
    readonly hostName: string;
    readonly workspaceName: string;
    readonly annotation: RemoteWorkspaceAnnotation;
    readonly state: RemoteWorkspaceState;
    readonly statusLabel: string;
    readonly statusTooltip: string;
    readonly showStatusLabel: boolean;
}
export interface RemoteServerStatusLookup {
    readonly status: RemoteServerStatusView | undefined;
    readonly strictMissing: boolean;
}
/**
 * Split the virtual workspace title produced by `merge-streams.ts`
 * (`"${serverName} · ${workspaceName}${annotationSuffix}"`) into its host
 * name, clean workspace name and merge annotation.
 */
export declare function parseRemoteWorkspaceTitle(rawTitle: string, knownServerName?: string): ParsedRemoteWorkspaceTitle;
export declare function resolveRemoteWorkspaceState(annotation: RemoteWorkspaceAnnotation, serverStatus: {
    readonly state: 'online' | 'offline' | 'revoked' | 'unpaired';
    readonly versionMismatch?: boolean;
} | undefined, strictMissing?: boolean): RemoteWorkspaceState;
/**
 * Resolve ONE virtual workspace's server status without letting a multi-server
 * payload fall back to the global mirror (which describes the first pool
 * entry). A parsed payload whose body carried a plain `servers` object
 * (`hasServersMap: true`, even an explicit `{}`) is strict: a missing
 * serverId falls back to the row's own title annotation or `unknown`. Only a
 * legacy payload without a `servers` object may use the top-level view.
 */
export declare function resolveWorkspaceServerStatus(view: RemoteStatusView | undefined, workspaceId: string): RemoteServerStatusLookup;
export declare function isRemoteWorkspaceOnline(state: RemoteWorkspaceState): boolean;
export declare function summarizeRemoteWorkspaceStates(states: readonly RemoteWorkspaceState[]): RemoteWorkspaceHeaderSummary;
export declare function formatRemoteWorkspaceHeader(summary: RemoteWorkspaceHeaderSummary, lang: SidebarLang): RemoteWorkspaceHeaderCopy;
export declare function formatLocalWorkspaceHeader(lang: SidebarLang): LocalWorkspaceHeaderCopy;
export declare function readRemoteSectionCollapsed(storage: StorageLike | undefined): boolean;
export declare function writeRemoteSectionCollapsed(storage: StorageLike | undefined, collapsed: boolean): void;
export declare function describeRemoteWorkspaceState(state: RemoteWorkspaceState, lang: SidebarLang): RemoteWorkspaceStateDescription;
export declare function resolveRemoteWorkspaceDisplay(params: {
    readonly workspaceId: string;
    readonly rawTitle: string;
    readonly statusView: RemoteStatusView | undefined;
    readonly lang: SidebarLang;
}): RemoteWorkspaceDisplay;
export declare function formatRelativeTime(updatedAt: number | undefined, now: number, lang: SidebarLang): string | undefined;
export declare function normalizeSidebarLang(raw: string | undefined | null): SidebarLang;
//# sourceMappingURL=remote-workspace-sidebar.d.ts.map