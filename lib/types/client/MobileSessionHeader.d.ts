import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type { SessionId, UseJobs } from './compat/types.ts';
import { NS } from './locales.ts';
export type MobileHeaderActionsProps = Omit<PropsRuntime<'conversation.session.header.actions'>, 'useSessionStatus'> & PropsLocale<typeof NS> & {
    useJobs: UseJobs;
    watchRows: (sessionId: SessionId) => () => void;
    /**
     * Per-session UI status map hook — a ≤0.2.2 global standard prop, moved in
     * dsh 0.2.3-alpha.4 to `@deepseek-ai/dsh-client-ui-session-status` (not
     * required as a compile-time dependency here). Optional so the reader works
     * with or without that plugin loaded, falling back to `byId[id].running`.
     */
    useSessionStatus?: (<Selected>(selector: (m: ReadonlyMap<SessionId, {
        running?: boolean | undefined;
    }>) => Selected) => Selected) | undefined;
};
export interface ViewTabInfo {
    label: string;
    active: boolean;
    el: HTMLButtonElement;
}
export declare function readViewTabs(): ViewTabInfo[];
export declare function useViewTabs(): ViewTabInfo[];
export declare function MobileHeaderActions({ sessionId, useSessions, useSessionStatus, useJobs, watchRows, t, }: MobileHeaderActionsProps): import("react").JSX.Element;
export type MobileHeaderUtilitiesProps = PropsRuntime<'conversation.session.header.utilities'> & PropsLocale<typeof NS>;
/**
 * Session header, right lane: the session-info entry (S4 owns the actual
 * sheet — this fires a hook event for it to pick up) and the sidebar entry.
 * The sidebar button routes per {@link SidebarTarget}: the official right
 * sidebar's controls, else legacy better-sidebar's own toggle (no public
 * "open the panel" API — BetterSidebarService.openTab only auto-expands for
 * a content open, not a bare type-only open, so it clicks the plugin's real
 * toggle through its root marker plus the `_toggleButton` class suffix,
 * verified live on 0.15.0, 2026-08-17), or nothing when neither exists.
 */
export declare function MobileHeaderUtilities({ t }: MobileHeaderUtilitiesProps): import("react").JSX.Element;
//# sourceMappingURL=MobileSessionHeader.d.ts.map