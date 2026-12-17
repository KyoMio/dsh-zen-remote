/**
 * S7 attachment plumbing: the string math plus the thumbnail registry.
 *
 * Kept free of React so `test/upload-endpoint.test.mjs` can import it
 * directly under Node's type stripping.
 *
 * The one idea worth stating up front: **the composer draft is the only state
 * this feature has.** Every attachment is an `@.dsh-uploads/name` token in the
 * draft text, and the chip row is a pure function of that text. Nothing to
 * keep in sync — the user deleting the token by hand, or the official send
 * clearing the draft, makes the chips disappear on their own.
 */
export declare const UPLOAD_ROUTE = "/_dsh/mobile-nav/upload";
export declare const UPLOAD_DIR = ".dsh-uploads";
export declare class UploadHttpError extends Error {
    readonly status: number;
    readonly code?: string;
    constructor(message: string, status: number, code?: string);
}
/** UI translation keys used by {@link uploadErrorSummary}. */
export type UploadErrorKey = 'attachFailed' | 'attachFailedUnauthorized' | 'attachFailedForbidden' | 'attachFailedUnavailable';
/**
 * Format a concise localized label for mobile upload failures (including plain-text
 * 401/403/503 host rejections).
 * @param cause - thrown error from upload fetch/parsing.
 * @param t - component translation lookup.
 * @returns short user-visible status label.
 */
export declare function uploadErrorSummary(cause: unknown, t: (key: UploadErrorKey) => string): string;
/**
 * Parse the upload endpoint's response, handling both JSON envelopes and
 * plain-text error pages (such as DSH 0.2.2+ WebServer 401/403/503 responses).
 * @param response - Fetch response (or minimal test double).
 * @returns the workspace-relative path on success.
 */
export declare function parseUploadResponse(response: Pick<Response, 'ok' | 'status' | 'text'>): Promise<string>;
/**
 * The upload URL for one file. Root-relative on purpose: through the
 * gateway half the pairing cookie only rides along same-origin.
 * @param sessionId - target session (its workspace receives the file).
 * @param name - the browser filename; the host sanitizes it again.
 * @returns a root-relative URL.
 */
export declare function uploadUrl(sessionId: string, name: string): string;
/**
 * Every attachment mentioned in a draft, in reading order, without repeats.
 * @param draft - the composer draft text.
 * @returns workspace-relative paths (no leading `@`).
 */
export declare function mentionsIn(draft: string): string[];
/**
 * Append one `@path` mention to the draft.
 *
 * Separated from whatever came before by a space (or a newline when the draft
 * already ends in one), and trailed by a space so the next mention does not
 * fuse onto this one — and so {@link draftWithoutMention} can lift it back out
 * without leaving a double space behind.
 * @param draft - the current draft text.
 * @param relPath - workspace-relative path returned by the upload route.
 * @returns the next draft.
 */
export declare function draftWithMention(draft: string, relPath: string): string;
/**
 * The two draft writers the attachment flow can use. `setDraft` replaces the
 * WHOLE draft with plain text (and, on DSH 0.2.1+, drops any inline reference
 * chips the user had in it); `appendDraft` adds text after the current draft
 * as new paragraphs and keeps its text and references. DSH 0.2.1-rc.3 grew
 * `appendDraft` on the composer editor runtime; it is optional here because
 * older hosts — and, as of rc.3, the public slot `inputActions` face itself —
 * do not carry it, so it is feature-detected at runtime, never assumed.
 */
export interface DraftWriter {
    setDraft(text: string): void;
    appendDraft?: (text: string) => void;
}
/**
 * The host's non-destructive append, when the running DSH exposes one.
 * @param actions - the slot's `inputActions` (or any object carrying them).
 * @returns a bound `appendDraft`, or undefined when the host has none.
 */
export declare function appendDraftOf(actions: object): ((text: string) => void) | undefined;
/**
 * Write one `@path` mention into the composer.
 *
 * Prefers `appendDraft` (no whole-draft rewrite, so nothing the user typed or
 * referenced meanwhile can be lost); falls back to `setDraft` with
 * {@link draftWithMention} over `base` on a host without it.
 * @param actions - the draft writers.
 * @param base - the draft to rebase onto for the `setDraft` fallback.
 * @param relPath - workspace-relative path returned by the upload route.
 * @returns the draft text the fallback wrote, or `base` unchanged when the
 *   host appended for us (the next render's `useInput` carries the result).
 */
export declare function writeMention(actions: DraftWriter, base: string, relPath: string): string;
/**
 * Remove one `@path` mention from the draft — what a chip's × does.
 *
 * The file itself stays on disk: it is a few KB in a directory the user can
 * clear whenever, and deleting it would need a second host route whose only
 * job is destruction.
 * @param draft - the current draft text.
 * @param relPath - the attachment to drop.
 * @returns the next draft; whitespace-only collapses to empty.
 */
export declare function draftWithoutMention(draft: string, relPath: string): string;
export declare function leafOf(relPath: string): string;
/**
 * Shorten a filename from the MIDDLE, so both the stem and the extension stay
 * readable (CSS `text-overflow` can only cut one end).
 * @param text - the filename.
 * @param max - budget in characters, including the ellipsis.
 * @returns the original when it fits, else head + `…` + tail.
 */
export declare function middleEllipsis(text: string, max?: number): string;
/**
 * Register a preview for an uploaded image.
 * @param relPath - workspace-relative path the file landed on.
 * @param blob - the browser-owned file.
 */
export declare function rememberThumbnail(relPath: string, blob: Blob): void;
/** The preview URL for one attachment, or undefined when there is none. */
export declare function thumbnailFor(relPath: string): string | undefined;
/**
 * Remember the browser's filename for one uploaded attachment.
 * @param relPath - workspace-relative path the file landed on.
 * @param name - the original `File.name`.
 */
export declare function rememberOriginalName(relPath: string, name: string): void;
/** The original browser filename for one attachment, or undefined when none is cached. */
export declare function originalNameFor(relPath: string): string | undefined;
/**
 * Revoke and forget every preview and original filename whose attachment is no
 * longer in the draft. Called whenever the chip row re-renders, so a removed
 * chip frees its blob and its label.
 * @param keep - the attachments still mentioned.
 */
export declare function releaseThumbnailsExcept(keep: readonly string[]): void;
//# sourceMappingURL=attach-upload.d.ts.map