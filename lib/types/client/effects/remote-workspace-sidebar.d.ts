import type { ClientContext } from '../compat/types.ts';
import { type RemoteStatusStore } from '../../client-data/remote-status.ts';
import { type SidebarLang, type StorageLike } from '../../client-data/remote-workspace-sidebar.ts';
export declare const WS_ROW_ATTR = "data-zr-ws-row";
export declare const WS_STATE_ATTR = "data-zr-ws-state";
export declare const WS_TITLE_ATTR = "data-zr-ws-title";
export declare const WS_TITLE_SLOT_ATTR = "data-zr-ws-title-slot";
export declare const WS_DECOR_ATTR = "data-zr-ws-decor";
export declare const WS_META_ATTR = "data-zr-ws-meta";
export declare const SESS_DECOR_ATTR = "data-zr-sess-decor";
export declare const SESS_TIME_ATTR = "data-zr-sess-time";
export declare const HEADER_ATTR = "data-zr-remote-ws-header";
export declare const LOCAL_HEADER_ATTR = "data-zr-local-ws-header";
export declare const HEADER_TOGGLE_ATTR = "data-zr-ws-header-toggle";
export declare const WS_COLLAPSED_ATTR = "data-zr-ws-collapsed";
export declare const HEADER_FIRST_ATTR = "data-zr-ws-header-first";
export declare const HIDDEN_WORKSPACE_ATTR = "data-zr-hidden-ws";
export interface RemoteWorkspaceSidebarSyncStats {
    readonly workspaceRows: number;
    readonly sessionRows: number;
    readonly titleRestores: number;
    readonly shortCircuited: boolean;
}
export interface RemoteWorkspaceSidebarOptions {
    probeRole?: () => Promise<'host' | 'client' | 'peer' | undefined>;
    statusStore?: Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'>;
    storage?: StorageLike;
    now?: () => number;
    lang?: () => SidebarLang;
    isDesktopShell?: () => boolean;
    isDesktopViewport?: () => boolean;
    subscribeViewport?: (listener: () => void) => () => void;
    intervalMs?: number;
    onSync?: (stats: RemoteWorkspaceSidebarSyncStats) => void;
}
/**
 * Desktop sidebar enhancements for remote workspaces (KMN-38 option A):
 * decorates native `workspace:zr~` tree rows with a clean workspace name,
 * a host-only pill and an online/offline/revoked indicator to its right,
 * inserts a remote workspace section count header above the first visible
 * remote group, and appends relative timestamps to `session:zr~` rows.
 *
 * Must be registered before the `isDesktopShell()` gate: client/peer nodes
 * run inside Electron as well as browsers. Strictly inactive on `'host'`,
 * on browser viewports below the desktop breakpoint (phones and the
 * 768-1023px tablet drawer), and whenever no remote rows exist (no
 * stylesheet, no status subscription, no DOM writes). The Electron desktop
 * shell is active at every window width, matching its desktop-gate
 * semantics.
 */
export declare function installRemoteWorkspaceSidebar(ctx: ClientContext, options?: RemoteWorkspaceSidebarOptions): void;
//# sourceMappingURL=remote-workspace-sidebar.d.ts.map