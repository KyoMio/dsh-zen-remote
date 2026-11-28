import type { ReactNode } from 'react';
import type { SessionId } from './compat/types.ts';
import type { ClientContext } from './compat/types.ts';
import type { SharesStore } from '../client-data/shares.ts';
import type { RemoteHeaderIconProps } from './RemoteHeaderIcon.tsx';
import type { RemoteShareMenuProps } from './RemoteShareMenu.tsx';
/** The `[open, setOpen]` pair the workspace Menu hands every row entry. */
export type SessionMenuOpenState = readonly [boolean, (open: boolean) => void];
declare module '@deepseek-ai/dsh-client-ui-slots' {
    interface SlotMap {
        'sidebar.workspaces.session.menu.item': {
            kind: 'list';
            scope: 'root';
            owner: {
                sessionId: SessionId;
                displayTitle: string;
            };
            hookContext: SessionMenuOpenState;
            inject: {
                hooks: {
                    menuOpenState: (context: unknown) => () => SessionMenuOpenState;
                };
            };
        };
    }
}
/** The header icon component (a .tsx factory result; parameter for Node). */
export type RemoteHeaderIconComponent = (props: RemoteHeaderIconProps) => ReactNode;
/** The menu-item component (a .tsx factory result; parameter for Node). */
export type RemoteShareMenuComponent = (props: RemoteShareMenuProps) => ReactNode;
export declare function probeClientConfigRole(refetch?: boolean): Promise<'host' | 'client' | 'peer' | undefined>;
/** How one probe is issued — the real route reader, or the check/test
 * double. `refetch` mirrors {@link probeClientConfigRole}: true drops any
 * cached answer and asks again. */
export type ClientConfigProbe = (refetch?: boolean) => Promise<'host' | 'client' | 'peer' | undefined>;
export interface WireSharesRoleOptions {
    /** Called once a definite verdict was applied (the no-configForms
     * fallback checks this before trusting its own probe). */
    onVerdict?: () => void;
    /** The probe to consult while the row document is silent. Defaults to
     * the real client-config reader; tests inject a controllable double so
     * they never depend on module-level probe state. */
    probe?: ClientConfigProbe;
}
/**
 * Wire a shares store's role off one configForms scope: the saved row role
 * wins (settingsRoleOf), while the row is silent the client-config probe
 * fills the gap, and every scope update re-decides. Verdicts of
 * `'unknown'` — snapshot still loading, probe pending or FAILED — leave
 * the store untouched: nothing polls and nothing renders (never a guessed
 * host). A scope STATUS change (loading→ready, a mirror resync) drops the
 * probe answer and probes again, the same two signals the settings page's
 * probe effect re-runs on.
 * @param scope - the plugin row's shared configuration form scope.
 * @param store - the shares store whose role this wiring drives.
 * @param options - verdict callback and probe injection.
 * @returns disposer releasing the scope subscription.
 */
export declare function wireSharesRole(scope: {
    getSnapshot(): {
        status: 'loading' | 'ready' | 'unavailable';
        value?: unknown;
        user?: unknown;
    };
    subscribe(listener: () => void): () => void;
}, store: Pick<SharesStore, 'setRole'>, options?: WireSharesRoleOptions): () => void;
/**
 * Register the stylesheet and the two sharing parts. Gate-independent by
 * design — the caller (apply) places this before its desktop gate.
 * @param ctx - client root context.
 * @param headerIcon - the title-row icon component.
 * @param menuItem - the session-menu toggle component.
 */
export declare function registerRemoteShareUi(ctx: ClientContext, headerIcon: RemoteHeaderIconComponent, menuItem: RemoteShareMenuComponent): void;
//# sourceMappingURL=remote-share-register.d.ts.map