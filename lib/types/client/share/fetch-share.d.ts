import type { ShareTurn } from './share-card.tsx';
export declare const SHARE_EXPORT_ROUTE = "/_dsh/mobile-nav/share-export";
/**
 * Which slice of the transcript to export — exactly the `range`/`turns` pair
 * the route validates (src/share-export.ts: `turns` next to `range=all` is a
 * 400, so it is only ever appended for `range=last`).
 */
export type ShareRange = {
    kind: 'all';
} | {
    kind: 'last';
    turns: number;
};
export declare const SHARE_TURNS_PRESETS: readonly number[];
/**
 * Machine-readable fetch failure. `code` picks the localized copy; `status`
 * is the HTTP status when a response existed (undefined = the request never
 * completed). Fields are assigned in the constructor body, not declared as
 * parameter properties — Node type stripping rejects that syntax (same
 * reason as ShareRasterizeError / ShareExportError).
 */
export type ShareFetchErrorCode = 'route-missing' | 'session-not-found' | 'bad-request' | 'server' | 'network' | 'bad-body';
export declare class ShareFetchError extends Error {
    readonly code: ShareFetchErrorCode;
    readonly status: number | undefined;
    constructor(code: ShareFetchErrorCode, status: number | undefined, detail: string);
}
export interface ShareExportData {
    turns: ShareTurn[];
    createdAt: number | undefined;
}
/**
 * Pure: assemble the route query. The session id arrives in its branded
 * `session-<uuid>` form (useSessions row / session-scoped slot prop) and is
 * passed through encodeURIComponent — a bare uuid would 404 (PLAN §2 note).
 */
export declare function buildShareExportQuery(session: string, range: ShareRange): string;
/**
 * Fetch one export and classify every failure.
 *
 * Error mapping (the reason a 404 is split in two): this plugin's route
 * answers 404 + `{error:{code:'session-not-found'}}` for an unknown session,
 * while a DSH old enough to lack the route answers the web server's own 404
 * — a different copy (“需要新版 DSH”) than “会话不存在”, decided by whether
 * our envelope is present.
 */
export declare function fetchShareExport(session: string, range: ShareRange): Promise<ShareExportData>;
//# sourceMappingURL=fetch-share.d.ts.map