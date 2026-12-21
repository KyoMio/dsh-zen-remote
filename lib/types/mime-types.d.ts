/**
 * File-name, MIME-type, and RFC 6266 Content-Disposition helpers shared by
 * the host streaming download route and the browser save/share actions.
 * Pure and dependency-free so both bundles and tests can import it.
 */
/**
 * Exact MIME type for a file name's extension, with a binary fallback for
 * unknown or extensionless names.
 * @param fileName - file name or path; only the final extension is read.
 * @returns the MIME type to send or stamp onto a Blob/File.
 */
export declare function mimeTypeForFileName(fileName: string): string;
/**
 * MIME type used on the constructed `File` passed to Web Share. Android
 * Chromium's share service expects `.m4a` as `audio/x-m4a` and the HTML
 * extensions as `text/html`; regular HTTP downloads keep the registry above.
 * @param fileName - file name being shared.
 * @returns the MIME type for the Web Share File and canShare probe.
 */
export declare function shareMimeTypeForFileName(fileName: string): string;
/**
 * Strip bidi overrides/isolates, C0/C1 controls, path separators, and
 * leading/trailing dots or whitespace from a file name. Returns an empty
 * string when nothing safe remains; callers choose their fallback label.
 * @param raw - untrusted file name or path segment.
 * @returns the sanitized file name.
 */
export declare function sanitizeFileName(raw: string): string;
/**
 * Build an RFC 6266 Content-Disposition value with an ASCII-safe filename
 * fallback and an RFC 5987 UTF-8 `filename*` parameter whenever the cleaned
 * name is not plain printable ASCII.
 * @param fileName - untrusted file name.
 * @param disposition - attachment (default) or inline.
 * @returns the header value.
 */
export declare function buildAttachmentDisposition(fileName: string, disposition?: 'attachment' | 'inline'): string;
//# sourceMappingURL=mime-types.d.ts.map