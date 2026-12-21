/**
 * Saving and sharing one workspace file onto THIS machine.
 *
 * DSH has no download surface at all: a produced file's card only PREVIEWS it
 * through the document preview (`workspaceFiles/readBytes`), and the
 * native-open controls (`present.open`, `changes.open`, `open-in-app`) act on
 * the machine the DSH process runs on. This module is the client half of the
 * file handoff:
 *
 * - bytes come from the relayed `workspaceFiles/readBytes` the preview
 *   already uses (ranged windows because the host caps a full read), and are
 *   saved through a Blob with the exact MIME type for the file name;
 * - when the page is a DSH session opened through the Zen Remote gateway, a
 *   non-virtual Session downloads through a short-lived host file ticket plus
 *   a hidden `<a download rel="noopener">`; a missing ticket route on an
 *   older host falls back to the relayed Blob;
 * - a browser with the Web Share files API can hand small platform-allowed
 *   files to the OS share sheet instead (32 MiB ceiling), falling back to the
 *   streaming download when the platform, size or `canShare` check refuses.
 *   A `NotAllowedError` caches the prepared File for 60 seconds so the next
 *   click can call `navigator.share()` synchronously inside the gesture.
 *
 * The pure half (`collectRemoteFile`, `downloadFileNameOf`, platform helpers)
 * is driven directly by test/remote-file-save.test.cjs.
 */
import type { ClientContext, SessionId } from './compat/types.ts';
import { type PwaContextDocument, type StandaloneCheckWindow } from './pwa-install-guide.ts';
export { shareMimeTypeForFileName } from '../mime-types.ts';
/** The byte window one relayed read asks for. Matches the host default
 * (`Config.maxBytes` 2 MiB) exactly: one round trip per window, and a host
 * configured smaller self-corrects through the too-large branch below. */
export declare const DOWNLOAD_CHUNK_BYTES: number;
/** Largest file offered to the Web Share sheet; bigger files stream instead. */
export declare const WEB_SHARE_MAX_BYTES: number;
/** How long a prepared File stays ready after a NotAllowedError. */
export declare const WEB_SHARE_NOT_ALLOWED_TTL_MS = 60000;
export declare const FILE_TICKET_ROUTE = "/_dsh/zen-remote/file-ticket";
export declare const FILE_DOWNLOAD_ROUTE = "/_dsh/zen-remote/file-download";
export type RemoteByteWindow = {
    ok: true;
    value: {
        data: Uint8Array;
        eof: boolean;
    };
} | {
    ok: false;
    error: {
        code?: string;
        details?: {
            limit?: number;
        };
    };
};
export type RemoteByteRead = (range: {
    offset: number;
    length: number;
}) => Promise<RemoteByteWindow>;
export interface ShareNavigatorLike {
    readonly userAgent?: string;
    readonly maxTouchPoints?: number;
    readonly standalone?: boolean;
    readonly share?: (data: {
        readonly files: readonly File[];
    }) => Promise<void>;
    readonly canShare?: (data: {
        readonly files: readonly File[];
    }) => boolean;
}
export interface RemoteFileActionEnv {
    readonly window?: Window | undefined;
    readonly document?: Document | undefined;
    readonly navigator?: ShareNavigatorLike | undefined;
    readonly fetch?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
    readonly createObjectURL?: ((blob: Blob) => string) | undefined;
    readonly revokeObjectURL?: ((url: string) => void) | undefined;
    readonly now?: (() => number) | undefined;
    readonly shareReadyTtlMs?: number | undefined;
}
export declare class RemoteFileTooLargeError extends Error {
    readonly code = "workspace-file/too-large";
    readonly limit: number;
    constructor(limit: number);
}
export type FileActionOutcome = 'shared' | 'downloaded' | 'ready' | 'aborted';
/**
 * The last path segment as the browser download name. Slash- and
 * backslash-separated paths both occur (the host may be Windows); the name
 * runs through the shared sanitizer and an empty tail falls back to a fixed
 * name so `download` is never blank.
 * @param path - the file's absolute or workspace-relative path.
 * @returns the name to save under.
 */
export declare function downloadFileNameOf(path: string): string;
/** Whether the extension is in Blink's Android Web Share allowlist. */
export declare function isBlinkShareAllowedFileName(fileName: string): boolean;
/** Whether the User-Agent and touch capability identify iOS or iPadOS. */
export declare function isIosUserAgent(userAgent: string, maxTouchPoints?: number): boolean;
/**
 * Detect an installed iOS or iPadOS standalone PWA where top-level anchor
 * downloads replace the webview instead of invoking a background download manager.
 */
export declare function isIosStandalonePwa(win?: StandaloneCheckWindow, doc?: PwaContextDocument, nav?: ShareNavigatorLike): boolean;
export type DocumentActionLayout = 'download' | 'share-save' | 'share-and-download';
/**
 * Choose the action button layout for document preview headers and unpreviewable
 * empty states. On iOS standalone PWAs, share-eligible files collapse to one
 * in-place Share / Save action so the user saves through the native sheet
 * without navigating away from or reloading the PWA; oversized files still fall
 * back to Download.
 */
export declare function documentActionLayoutFor(canShare: boolean, win?: StandaloneCheckWindow, doc?: PwaContextDocument, nav?: ShareNavigatorLike): DocumentActionLayout;
/**
 * Platform-aware pre-filter: iOS (including iPadOS desktop-mode touch) shares
 * every format; Android Chromium and other platforms follow Blink's list.
 */
export declare function isShareFileAllowedOnPlatform(fileName: string, userAgent: string, maxTouchPoints?: number): boolean;
/**
 * Whether this browser can offer Web Share for the named file right now.
 * Uses `navigator.share`/`canShare` when present and the platform allowlist;
 * a missing `canShare` leaves the platform answer to `navigator.share`.
 */
export declare function canWebShareFileName(fileName: string, nav: ShareNavigatorLike | undefined): boolean;
export interface DownloadCardNode {
    closest(selector: string): DownloadCardNode | null;
    querySelector(selector: string): DownloadCardNode | null;
    getAttribute(name: string): string | null;
}
/**
 * The file path a produced-file card carries, read off the host's own
 * rendered contract: the card root is `[data-presented-file]`, and its
 * preview button's `title` is the resolved workspace path (RT
 * dsh-client-ui-deliverables PresentedFileCard: `title:
 * resolveWorkspacePath(cwd, file.path)`). The action button mounts inside
 * that card, so `closest` picks THIS card, never a neighbouring one.
 * @param button - the action's own DOM node.
 * @returns the path, or undefined when the card shape is not there (a future
 * host): the caller then reports failure instead of guessing a path.
 */
export declare function downloadPathFromCard(button: DownloadCardNode | null): string | undefined;
/**
 * Read one file window by window and return its complete bytes.
 *
 * The window starts at `chunkBytes` and adapts DOWN when the host refuses a
 * window as too large (`workspace-file/too-large` + `details.limit`), so a
 * host configured below the default still completes. The loop ends at the
 * host's own `eof` flag, or on an empty window (never spin on a server that
 * reports neither).
 * @param read - one ranged read, already bound to the session and path.
 * @param chunkBytes - the first window size; tests inject a small one.
 * @returns the complete file bytes, in one buffer.
 * @throws when a read is refused (the code rides the message) or the reader
 * keeps advancing past {@link MAX_DOWNLOAD_CHUNKS} windows.
 */
export declare function collectRemoteFile(read: RemoteByteRead, chunkBytes?: number, maxBytes?: number): Promise<Uint8Array>;
/** Whether a path is absolute in POSIX or Windows spelling. */
export declare function isAbsoluteWorkspacePathLike(path: string): boolean;
/**
 * Resolve a changed-file path against the directory its turn started in,
 * keeping absolute paths untouched and falling back to the raw relative path
 * when no turn directory is known.
 */
export declare function resolveReviewFilePath(rawPath: string, turnCwd: string | undefined): string;
/**
 * Derive the changes-summary URL for a review action URL.
 * @param actionUrl - host `api/changes.open?...` owner action URL.
 * @returns the summary route URL, or undefined when the coordinates are absent.
 */
export declare function reviewSummaryUrlForAction(actionUrl: string | undefined): string | undefined;
/** Raised when a review file path is relative and its turn directory cannot be confirmed. */
export declare class ReviewTurnCwdUnavailableError extends Error {
    readonly code = "review-turn-cwd-unavailable";
    constructor();
}
/** Fetch the turn directory recorded by the changes summary for a review action URL. */
export declare function fetchReviewTurnCwd(actionUrl: string | undefined, fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>): Promise<string | undefined>;
export interface ReviewPathResolver {
    sync: () => string | undefined;
    prefetch: () => Promise<string | undefined>;
    resolve: () => Promise<string | undefined>;
}
/**
 * Resolve the review tab's currently selected file path from its DOM button
 * plus the turn directory served by the actions summary. Results are cached
 * for the same raw path and action URL so a synchronous retry can reuse the
 * resolved absolute path.
 */
export declare function createReviewPathResolver(input: {
    readonly readRawPath: () => string | undefined;
    readonly readActionUrl: () => string | undefined;
    readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}): ReviewPathResolver;
export type SaveRemoteFile = (sessionId: SessionId, path: string) => Promise<void>;
export interface RemoteFileActions {
    readonly download: (sessionId: SessionId, path: string) => Promise<FileActionOutcome>;
    readonly share: (sessionId: SessionId, path: string) => Promise<FileActionOutcome>;
    readonly smart: (sessionId: SessionId, path: string) => Promise<FileActionOutcome>;
    readonly statSize?: (sessionId: SessionId, path: string) => Promise<number | undefined>;
    readonly dispose: () => void;
}
/**
 * Decide whether a document header's Share button is usable for one file.
 * Performs one lightweight stat when the injected actions expose one, and
 * hides Share when the file is confirmed larger than the Web Share ceiling.
 */
export declare function documentHeaderShareAvailable(actions: Pick<RemoteFileActions, 'statSize'>, sessionId: SessionId, path: string, nav: ShareNavigatorLike | undefined): Promise<boolean>;
/**
 * Bind the file handoff capabilities shared by all four file-action slots.
 * @param ctx - client root context; services are looked up lazily on click.
 * @param env - optional platform seams for tests.
 * @returns download/share/smart operations plus cache cleanup.
 */
export declare function createRemoteFileActions(ctx: ClientContext, env?: RemoteFileActionEnv): RemoteFileActions;
/**
 * Legacy save binding: download-only wrapper over the shared actions, kept for
 * callers that only need the Blob/ticket save operation.
 */
export declare function createSaveRemoteFile(ctx: ClientContext, env?: RemoteFileActionEnv): SaveRemoteFile;
//# sourceMappingURL=remote-file-save.d.ts.map