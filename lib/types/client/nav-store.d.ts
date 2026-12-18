import type { WorkspaceId } from './compat/types.ts';
/** The two levels of the phone page stack. */
export type MobileView = 'home' | 'session';
/**
 * Session-list workspace filter: a pinned workspace, the explicit "all"
 * choice, or `null` — the untouched default, which resolves to "all" so
 * opening the phone app immediately shows every workspace's sessions.
 */
export type WorkspaceFilter = WorkspaceId | 'all' | null;
/**
 * `window` event a `conversation.session.header.*` slot (session scope)
 * fires to move the ROOT-scope nav store back to `home` — see
 * {@link GO_HOME_EVENT} below for why a store handle cannot cross this
 * particular scope boundary directly.
 */
export declare const GO_HOME_EVENT = "dsh-mobile-nav:go-home";
/**
 * `window` event the header's ⓘ button (`conversation.session.header.utilities`,
 * session scope) fires to open the session-info sheet (S4, MobileSessionInfo.tsx)
 * — a second, sibling entry on the SAME slot. Not a store handle for the same
 * reason {@link GO_HOME_EVENT} isn't: two independent registrations sharing
 * one scope could hold a common handle instead, but keeping the info sheet's
 * open/closed state fully local (a plain `useState`) is simpler than adding a
 * second store, and the event is one line either way.
 */
export declare const SESSION_INFO_EVENT = "dsh-mobile-nav:session-info";
export declare const WORKSPACE_STORAGE_KEY = "dsh-mobile-nav.workspace";
export declare const WORKSPACE_TITLE_STORAGE_KEY = "dsh-mobile-nav.workspace-title";
export declare function readSavedWorkspace(): WorkspaceFilter;
export declare function writeSavedWorkspace(workspace: WorkspaceFilter): void;
export declare function readSavedWorkspaceTitle(): string | undefined;
export declare function writeSavedWorkspaceTitle(title: string | undefined): void;
export declare function createNavStore(): import("@deepseek-ai/dsh-client-ui-slots/client").StoreHandle<{
    view: MobileView;
    workspace: WorkspaceFilter;
}, {
    show: (draft: {
        view: MobileView;
        workspace: WorkspaceFilter;
    }, view: MobileView) => void;
    filter: (draft: {
        view: MobileView;
        workspace: WorkspaceFilter;
    }, workspace: WorkspaceFilter) => void;
}>;
//# sourceMappingURL=nav-store.d.ts.map