import type { PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots';
import type { ConnectionStateLike, SessionId, UseConnectionState, UsePendingInteractions, WorkspaceId } from './compat/types.ts';
import { NS } from './locales.ts';
import type { createNavStore } from './nav-store.ts';
export type MobileConnectionBannerState = 'offline' | 'disconnected' | 'connecting';
export declare function resolveMobileConnectionBanner(input: {
    connectionState: ConnectionStateLike | undefined;
    browserOffline: boolean;
    revalidationUnreachable: boolean;
    liveCatalogReady: boolean;
}): MobileConnectionBannerState | null;
export type MobileHomeProps = PropsRuntime<'shell.overlay'> & PropsStore<ReturnType<typeof createNavStore>> & PropsLocale<typeof NS> & {
    openSession: (id: SessionId) => void;
    startSession: (workspaceId?: WorkspaceId) => void;
    downloadSessionLog: (id: SessionId) => void;
    archiveSession: (id: SessionId) => Promise<void>;
    /**
     * 0.1.2 的待处理交互选择器标准 prop；0.1.1 没有这个 prop，运行时读到
     * undefined（见组件里 EMPTY_PENDING_HOOK 兜底）。
     */
    useSessionPendingInteraction?: UsePendingInteractions;
    useConnectionState?: UseConnectionState;
    reconnectHost?: () => void;
};
/**
 * Peer cold start can deliver the local workspace baseline before the remote
 * workspace upsert arrives. A pinned remote id missing from a loaded catalog
 * waits this long before it is treated as deleted and reset to 'all'.
 */
export declare const REMOTE_WORKSPACE_ARRIVAL_GRACE_MS = 3000;
/**
 * The site's own favicon, read at runtime from `document.head` (real-device
 * round 2 feedback: a home-screen logo, without shipping any trademarked
 * asset in this repo). A one-time lazy read is enough — the gateway/host
 * writes this `<link>` before the client bundle ever runs (same "first
 * frame" guarantee AGENTS.md documents for `viewport-fit=cover`), and
 * favicons do not change at runtime in practice, so there is no case here
 * that justifies a MutationObserver.
 */
export declare function resolveSiteIcon(raw: string | undefined, origin: string): {
    href: string | undefined;
    builtinBadge: boolean;
};
/**
 * Phone home screen: the full-screen session list that owns the first level
 * of the page stack. Renders nothing at or above 768px — the tablet drawer
 * and the desktop layout stay exactly as they were.
 *
 * All data comes from the standard kit (`useSessions` / `useWorkspaces`) and
 * all navigation from the injected official actions; nothing here reads the
 * official DOM.
 */
export declare function MobileHome({ useSessions, useWorkspaces, useSessionPendingInteraction, useConnectionState, reconnectHost, useStore, actions, openSession, startSession, downloadSessionLog, archiveSession, t, }: MobileHomeProps): import("react").JSX.Element | null;
//# sourceMappingURL=MobileHome.d.ts.map