import type { ClientContext, SessionId } from '../compat/types.ts';
export interface PendingStatusStore {
    getSnapshot(): ReadonlyMap<SessionId, {
        pendingInteraction?: unknown;
    }>;
    subscribe(listener: () => void): () => void;
}
export interface PendingInteractionStore {
    getSnapshot(): ReadonlyMap<SessionId, unknown>;
    subscribe(listener: () => void): () => void;
}
export type PendingStatusSource = {
    readonly kind: 'status';
    readonly source: PendingStatusStore;
} | {
    readonly kind: 'pending';
    readonly source: PendingInteractionStore;
};
/**
 * Resolve the pending-interaction observable across DSH 0.2.3-alpha.4 (`uiSession.sessionStatus`
 * registered as a dotted Cordis sub-service, or `uiSession.pendingInteractions` on `uiSession`)
 * and <=0.2.2 (own property on `uiSession`) without triggering an uninjected dotted-service throw.
 * @param ctx - Browser Cordis client context.
 * @returns The resolved status or pending-interaction store, or undefined when unavailable.
 */
export declare function resolvePendingStatusSource(ctx: ClientContext): PendingStatusSource | undefined;
/**
 * Session header running-status dot (S2). No official element exists to
 * reposition (ConversationSessionHeader renders only the crumb title, the
 * actions/utilities slots, and the tablist — dsh-client-ui-conversation
 * lib/client.js:6949-7009), so this reads `ctx.sessions.list` directly
 * (the same feed `useSessions` wraps) and stamps a data attribute the
 * mobile stylesheet turns into a `::after` dot on the title crumb —
 * "read data, self-draw" is the plan's documented fallback for this piece.
 * Kept outside React: the dot must track the CURRENT session regardless of
 * which component the header happens to mount, and a plain attribute +
 * CSS avoids reaching into the official crumb's own DOM subtree.
 * @param ctx - Browser Cordis client context.
 */
export declare function installHeaderStatusDot(ctx: ClientContext): void;
//# sourceMappingURL=header-status.d.ts.map