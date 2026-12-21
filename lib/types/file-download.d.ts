/**
 * Host-side streaming file handoff: short-lived workspace-scoped tickets and
 * the unguessable download route they unlock.
 *
 * A remote browser cannot stream a host workspace file through the relay's
 * JSON channels for large artifacts, so a ticket request proves which Session
 * and path the browser means, then the download route re-verifies the
 * workspace boundary and canonical target before streaming bytes with safe
 * response headers. Tickets are bound to one live or persisted Session, last
 * two minutes, and reuse one ticket for the same Session and canonical file
 * inside the same process.
 */
import type { FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type { AdminAdmission } from './admin-routes.js';
export declare const FILE_TICKET_ROUTE = "/_dsh/zen-remote/file-ticket";
export declare const FILE_DOWNLOAD_ROUTE = "/_dsh/zen-remote/file-download";
export declare const FILE_TICKET_TTL_MS = 120000;
export declare const FILE_TICKET_MAX_ENTRIES = 512;
export interface FileDownloadOptions {
    readonly now?: () => number;
    readonly maxEntries?: number;
    readonly ttlMs?: number;
    readonly createTicket?: () => string;
    readonly beforeOpen?: (target: {
        readonly sessionId: string;
        readonly ticket: string;
        readonly canonicalPath: string;
    }) => void | Promise<void>;
    readonly onHandleOpened?: (handle: FileHandle) => void;
}
export interface FileDownloadBackend {
    readonly handleTicket: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    readonly handleDownload: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    readonly dispose: () => void;
}
/**
 * Resolve a Session's workspace root, preferring a live Session and falling
 * back to sessionPersistence/sessionQuery headers for stored Sessions.
 * @param ctx - host context carrying the lazy Session services.
 * @param sessionId - Session identity received from the browser.
 * @returns the absolute workspace directory, or undefined when unknown.
 */
export declare function resolveSessionWorkspaceRoot(ctx: Context, sessionId: string): Promise<string | undefined>;
/**
 * Create the ticket/download handlers bound to one host context and its
 * connection admission wrapper.
 * @param ctx - injected host context (webServer, sessions, connection, optional fs/persistence).
 * @param admit - connection admission enforcing owner access.
 * @param options - test seams for clock, ticket entropy, and bounds.
 * @returns the two route handlers and their ticket-map disposer.
 */
export declare function createFileDownloadBackend(ctx: Context, admit: (req: IncomingMessage) => AdminAdmission, options?: FileDownloadOptions): FileDownloadBackend;
//# sourceMappingURL=file-download.d.ts.map