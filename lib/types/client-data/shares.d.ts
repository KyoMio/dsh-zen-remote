/**
 * Session-sharing data for the browser half (T33b + T33b-fix): the
 * shared-session table behind the three entry points (session "…" menu
 * item, title-row remote icon, settings-page shared list).
 * Browser-import-free so test/shares-store.test.mjs drives it directly with a
 * fake fetch:
 *
 * - `parseSharesBody(body, now)` maps the `GET /_dsh/zen-remote/admin/shares`
 *   body (T33a: `{ ok, shares:[{ sessionId, sharedAt, lastActivityAt, busy,
 *   remainingMs(null=忙碌), viewers, title }] }`) into tolerant view entries,
 *   each stamped with the parse time so `describeShare` can let the idle
 *   countdown tick between polls;
 * - `describeShare(entry, now, t?)` maps one entry (or the absence of one)
 *   to the icon's three states — off / on / watched (a desktop client is
 *   viewing) — plus the hover line (idle time left, or the busy copy);
 * - `shareFailText(outcome, action, t)` maps a refused share/unshare to the
 *   one-line `window.alert` copy, keyed by the server's error code;
 * - `createSharesStore(fetchImpl, visibility?, pollMs?)` is the subscription
 *   store every part shares. The ROLE gates everything (T33b-fix): until
 *   the registration wires a role nothing polls and nothing renders; only
 *   a host polls. A failed GET — 404 during a plugin reload, a dropped
 *   connection, anything — fails exactly its own round: the last table
 *   stays on screen and the next tick asks again; no latch, no permanent
 *   shutdown. The poll cadence is visibility-shaped: the timer only runs
 *   while the page is visible, becoming visible pulls once immediately;
 * - `getSharesStore()` is the page-wide singleton the registered components
 *   read, so exactly one poll loop exists no matter how many parts mount.
 */
export declare const ADMIN_SHARES_ROUTE = "/_dsh/zen-remote/admin/shares";
export interface ShareEntryView {
    sessionId: string;
    sharedAt: number;
    lastActivityAt: number;
    busy: boolean;
    remainingMs: number | null;
    viewers: number;
    title: string | null;
    asOf: number;
}
export interface SharesSnapshot {
    role: 'unknown' | 'host' | 'client';
    /** One GET has answered ok — parts render nothing before this. */
    ready: boolean;
    entries: readonly ShareEntryView[];
}
export type ShareTextKey = 'shareRemoteStateOff' | 'shareRemoteBusy' | 'shareRemoteRemainingHours' | 'shareRemoteRemainingMinutes';
export type ShareTextFormatter = (key: ShareTextKey, params?: Record<string, number>) => string;
export declare function createZhShareFormatter(): ShareTextFormatter;
export interface ShareDescription {
    state: 'off' | 'on' | 'watched';
    remainingText: string;
}
export declare function describeShare(entry: ShareEntryView | undefined | null, now: number, t?: ShareTextFormatter): ShareDescription;
export declare function parseSharesBody(body: unknown, now: number): ShareEntryView[];
export type ShareActionOutcome = {
    ok: true;
} | {
    ok: false;
    code?: string;
    message?: string;
};
export type ShareAction = 'share' | 'unshare' | 'unshare-all';
export type ShareFailTextKey = 'shareRemoteFailSubagent' | 'shareRemoteFailEmpty' | 'shareRemoteFailGeneric';
export type ShareFailTextFormatter = (key: ShareFailTextKey) => string;
export declare function shareFailText(outcome: {
    ok: boolean;
    code?: string;
}, action: ShareAction, t: ShareFailTextFormatter): string;
export type ShareCardFormatterKey = ShareTextKey | 'shareRemoteStateOn' | 'settings.shareViewers';
export type ShareCardFormatter = (key: ShareCardFormatterKey, params?: Record<string, unknown>) => string;
export interface ShareCardRemoteView {
    visible: boolean;
    shared: boolean;
    line: string;
}
export declare function shareCardRemoteView(args: {
    sessionId?: string | undefined;
    ready: boolean;
    role: SharesSnapshot['role'];
    subagent: boolean;
    entry: ShareEntryView | undefined;
    now: number;
    t: ShareCardFormatter;
}): ShareCardRemoteView;
/** Whether the page is currently visible, plus change notifications — the
 * seam that keeps the poll cadence visibility-shaped while staying
 * testable (the check script injects a controllable source). */
export interface VisibilitySource {
    visible(): boolean;
    subscribe(listener: () => void): () => void;
}
export declare const documentVisibility: VisibilitySource;
export interface SharesStore {
    getSnapshot(): SharesSnapshot;
    subscribe(listener: () => void): () => void;
    setRole(role: 'host' | 'client'): void;
    refresh(): Promise<boolean>;
    share(sessionId: string): Promise<ShareActionOutcome>;
    unshare(sessionId: string): Promise<ShareActionOutcome>;
    unshareAll(): Promise<ShareActionOutcome>;
}
export declare const SHARES_POLL_MS = 30000;
/**
 * Build one store over an injectable fetch and visibility source. The GET is
 * latest-wins (T16's gate): an earlier request answering late never
 * overwrites a newer table. Every GET failure fails its own round only —
 * the last ready table stays up and the next tick retries (a plugin reload
 * serving a few 404s must not blind the page until reload). The timer is
 * real while visible and gone while hidden; becoming visible pulls once
 * immediately. `pollMs` exists for the check script: the shipped cadence is
 * far too slow for a test to observe, so tests run a few cycles at 5 ms.
 */
export declare function createSharesStore(fetchImpl: typeof fetch, visibility?: VisibilitySource, pollMs?: number): SharesStore;
export declare function getSharesStore(): SharesStore;
/**
 * The subscribe face the title-row icon hands `useSyncExternalStore`: on
 * the phone shell (a non-desktop-shell viewport at or under 767px) the
 * mobile stylesheet blanket-hides every `conversation.session.header.actions`
 * entry (styles/header.css.ts), so the icon would never be seen — it does
 * not subscribe either, and a subscription that never opens never polls.
 * Pure over (store, phoneShell) so the desktop-gate test drives it with a
 * counting fake fetch.
 */
export declare function subscribeIfNotPhoneShell(store: SharesStore, phoneShell: boolean, listener: () => void): () => void;
/**
 * The subscribe face the info-card row (T67) hands `useSyncExternalStore`:
 * the shares table is subscribed ONLY while the sheet is open — a
 * subscription is what keeps the 30 s admin/shares poll alive, and the
 * phone shell must not keep that polling through the gateway. Pure over
 * (store, open) so behavior tests drive it with a counting fake fetch;
 * closing the sheet returns the no-op unsubscribes and the poll stops.
 */
export declare function subscribeWhileOpen(store: SharesStore, open: boolean, listener: () => void): () => void;
//# sourceMappingURL=shares.d.ts.map