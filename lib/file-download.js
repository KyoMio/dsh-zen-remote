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
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { admitRejectionCode } from './admin-routes.js';
import { responseJson, sameOriginPost } from './http.js';
import { buildAttachmentDisposition, mimeTypeForFileName, sanitizeFileName } from './mime-types.js';
import { isVirtual } from './virtual-id.js';
export const FILE_TICKET_ROUTE = '/_dsh/zen-remote/file-ticket';
export const FILE_DOWNLOAD_ROUTE = '/_dsh/zen-remote/file-download';
export const FILE_TICKET_TTL_MS = 120_000;
export const FILE_TICKET_MAX_ENTRIES = 512;
const MAX_TICKET_BODY_BYTES = 64 * 1024;
class FileDownloadError extends Error {
    status;
    code;
    constructor(status, code, message) {
        super(message);
        this.name = 'FileDownloadError';
        this.status = status;
        this.code = code;
    }
}
function serviceOf(ctx, name) {
    const holder = ctx;
    try {
        const direct = holder.get?.(name);
        if (direct !== undefined)
            return direct;
    }
    catch {
        // Reflection below remains the fallback on contexts without this service.
    }
    try {
        return (holder.reflect?.get(name) ?? undefined);
    }
    catch {
        return undefined;
    }
}
function isErrnoCode(error, code) {
    return error instanceof Error && 'code' in error && error.code === code;
}
function isMissingError(error) {
    return isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR') || isErrnoCode(error, 'ENAMETOOLONG');
}
function ensureInside(root, target) {
    const rel = relative(root, target);
    if (rel === '' || rel === '.')
        return;
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new FileDownloadError(400, 'path-escape', 'resolved file path escapes its workspace root');
    }
}
async function cwdFromSessionHeader(header) {
    return absoluteDirectory(header?.cwd);
}
function absoluteDirectory(value) {
    if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value))
        return undefined;
    return resolve(value);
}
function identityFromInfo(info) {
    if (typeof info !== 'object' || info === null)
        return undefined;
    const dev = info.dev;
    const ino = info.ino;
    if ((typeof dev === 'number' || typeof dev === 'bigint')
        && (typeof ino === 'number' || typeof ino === 'bigint')) {
        return { dev, ino };
    }
    return undefined;
}
async function liveWorkspaceRoot(ctx, live) {
    const policy = serviceOf(ctx, 'sandboxPolicy');
    if (policy !== undefined && typeof policy.resolve === 'function') {
        let resolved;
        try {
            resolved = await Promise.resolve(policy.resolve({ session: live }));
        }
        catch {
            throw new FileDownloadError(400, 'file-unavailable', 'Session workspace policy could not be resolved');
        }
        const root = absoluteDirectory(resolved?.workspaceRoot);
        if (root !== undefined)
            return root;
    }
    return cwdFromSessionHeader(live.header);
}
async function projectedWorkspaceRoot(ctx, header) {
    const projections = serviceOf(ctx, 'sessionProjections');
    if (projections === undefined || typeof projections.getProjectionsFromCache !== 'function')
        return undefined;
    let cached;
    try {
        cached = await Promise.resolve(projections.getProjectionsFromCache(header, ['workingDirectory']));
    }
    catch {
        throw new FileDownloadError(400, 'file-unavailable', 'Session working directory projection could not be resolved');
    }
    return absoluteDirectory(cached?.values?.workingDirectory);
}
/**
 * Resolve a Session's workspace root, preferring a live Session and falling
 * back to sessionPersistence/sessionQuery headers for stored Sessions.
 * @param ctx - host context carrying the lazy Session services.
 * @param sessionId - Session identity received from the browser.
 * @returns the absolute workspace directory, or undefined when unknown.
 */
export async function resolveSessionWorkspaceRoot(ctx, sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '')
        return undefined;
    const sessions = serviceOf(ctx, 'sessions');
    if (sessions !== undefined) {
        let live;
        try {
            live = sessions.get?.(sessionId);
        }
        catch {
            // Persisted lookup below covers a Session whose live accessor is unavailable.
        }
        if (live !== undefined)
            return await liveWorkspaceRoot(ctx, live);
    }
    let storedHeader;
    const persistence = serviceOf(ctx, 'sessionPersistence');
    if (persistence !== undefined) {
        try {
            if (typeof persistence.stat === 'function') {
                const stored = await persistence.stat(sessionId);
                if (stored?.header !== undefined)
                    storedHeader = stored.header;
            }
            if (storedHeader === undefined && typeof persistence.list === 'function') {
                const snapshots = await persistence.list();
                const found = snapshots.find((snapshot) => snapshot?.header?.id === sessionId);
                if (found?.header !== undefined)
                    storedHeader = found.header;
            }
        }
        catch {
            // Session query lookup below remains a last resort.
        }
    }
    if (storedHeader === undefined) {
        const sessionQuery = serviceOf(ctx, 'sessionQuery');
        if (typeof sessionQuery?.listSessions === 'function') {
            try {
                const records = await sessionQuery.listSessions();
                const found = records.find((record) => record?.header?.id === sessionId);
                if (found?.header !== undefined)
                    storedHeader = found.header;
            }
            catch {
                return undefined;
            }
        }
    }
    if (storedHeader === undefined)
        return undefined;
    const projected = await projectedWorkspaceRoot(ctx, storedHeader);
    if (projected !== undefined)
        return projected;
    const headerCwd = await cwdFromSessionHeader(storedHeader);
    if (headerCwd !== undefined)
        return headerCwd;
    const policy = serviceOf(ctx, 'sandboxPolicy');
    return absoluteDirectory(policy?.workspaceRoot);
}
function requestedFileName(requestedPath, canonicalPath) {
    const slice = requestedPath.replace(/\\/gu, '/');
    const leaf = sanitizeFileName(slice.slice(slice.lastIndexOf('/') + 1));
    if (leaf !== '')
        return leaf;
    const canonicalLeaf = sanitizeFileName(basename(canonicalPath));
    return canonicalLeaf === '' ? 'download' : canonicalLeaf;
}
function fsUnavailable(error) {
    if (error instanceof FileDownloadError)
        return error;
    if (isMissingError(error))
        return new FileDownloadError(404, 'file-not-found', 'Workspace file does not exist');
    return new FileDownloadError(400, 'file-unavailable', 'Workspace file could not be resolved');
}
async function resolveWithFs(fs, workspaceRoot, requestedPath) {
    try {
        const rootTarget = await fs.resolve(workspaceRoot);
        const fileTarget = await fs.resolve(requestedPath, { cwd: workspaceRoot });
        if (!fs.contains(rootTarget, fileTarget)) {
            throw new FileDownloadError(400, 'path-escape', 'resolved file path escapes its workspace root');
        }
        const canonicalRoot = fs.processPath(rootTarget);
        const canonicalPath = fs.processPath(fileTarget);
        if (typeof canonicalRoot !== 'string' || typeof canonicalPath !== 'string') {
            throw new FileDownloadError(400, 'file-unavailable', 'Workspace file has no host path');
        }
        let info;
        if (typeof fs.stat === 'function') {
            info = await fs.stat(fileTarget);
            if (info === undefined)
                throw new FileDownloadError(404, 'file-not-found', 'Workspace file does not exist');
            if (info.type !== 'file')
                throw new FileDownloadError(400, 'not-regular-file', 'Workspace path is not a regular file');
        }
        else {
            const fallbackInfo = await stat(canonicalPath);
            if (!fallbackInfo.isFile())
                throw new FileDownloadError(400, 'not-regular-file', 'Workspace path is not a regular file');
            info = { type: 'file', size: fallbackInfo.size };
        }
        let identity = identityFromInfo(info);
        if (identity === undefined) {
            let hostInfo;
            try {
                hostInfo = await stat(canonicalPath);
            }
            catch {
                throw new FileDownloadError(400, 'file-unavailable', 'Workspace file identity could not be inspected');
            }
            identity = identityFromInfo(hostInfo);
            if (identity === undefined) {
                throw new FileDownloadError(400, 'file-unavailable', 'Workspace file identity is unavailable');
            }
        }
        return {
            canonicalRoot: resolve(canonicalRoot),
            canonicalPath: resolve(canonicalPath),
            size: typeof info.size === 'number' && Number.isSafeInteger(info.size) && info.size >= 0 ? info.size : undefined,
            fileName: requestedFileName(requestedPath, canonicalPath),
            identity,
        };
    }
    catch (error) {
        throw fsUnavailable(error);
    }
}
async function resolveWithNodeFs(workspaceRoot, requestedPath) {
    let canonicalRoot;
    try {
        canonicalRoot = await realpath(workspaceRoot);
    }
    catch (error) {
        if (isMissingError(error))
            throw new FileDownloadError(404, 'session-not-found', 'Session workspace does not exist');
        throw new FileDownloadError(400, 'file-unavailable', 'Session workspace could not be resolved');
    }
    const candidate = resolve(canonicalRoot, requestedPath);
    let canonicalPath;
    try {
        canonicalPath = await realpath(candidate);
    }
    catch (error) {
        if (isMissingError(error))
            throw new FileDownloadError(404, 'file-not-found', 'Workspace file does not exist');
        throw new FileDownloadError(400, 'file-unavailable', 'Workspace file could not be resolved');
    }
    ensureInside(canonicalRoot, canonicalPath);
    let info;
    try {
        info = await stat(canonicalPath);
    }
    catch (error) {
        if (isMissingError(error))
            throw new FileDownloadError(404, 'file-not-found', 'Workspace file does not exist');
        throw new FileDownloadError(400, 'file-unavailable', 'Workspace file could not be inspected');
    }
    if (!info.isFile())
        throw new FileDownloadError(400, 'not-regular-file', 'Workspace path is not a regular file');
    const identity = identityFromInfo(info);
    if (identity === undefined) {
        throw new FileDownloadError(400, 'file-unavailable', 'Workspace file identity is unavailable');
    }
    return {
        canonicalRoot,
        canonicalPath,
        size: info.size,
        fileName: requestedFileName(requestedPath, canonicalPath),
        identity,
    };
}
async function resolveWorkspaceFile(ctx, workspaceRoot, requestedPath) {
    if (typeof requestedPath !== 'string' || requestedPath.trim() === '') {
        throw new FileDownloadError(400, 'bad-request', 'path is required');
    }
    const fs = serviceOf(ctx, 'fs');
    if (fs !== undefined
        && typeof fs.resolve === 'function'
        && typeof fs.contains === 'function'
        && typeof fs.processPath === 'function') {
        return resolveWithFs(fs, workspaceRoot, requestedPath);
    }
    return resolveWithNodeFs(workspaceRoot, requestedPath);
}
function readBoundedBody(req, maxBytes) {
    return new Promise((resolveBody) => {
        const chunks = [];
        let size = 0;
        let overflow = false;
        let settled = false;
        const finish = (value) => {
            if (settled)
                return;
            settled = true;
            req.off('data', onData);
            req.off('end', onEnd);
            req.off('error', onAbort);
            req.off('aborted', onAbort);
            resolveBody(value);
        };
        const onData = (chunk) => {
            if (overflow)
                return;
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buffer.byteLength;
            if (size > maxBytes) {
                overflow = true;
                chunks.length = 0;
                return;
            }
            chunks.push(buffer);
        };
        const onEnd = () => {
            finish(overflow ? null : Buffer.concat(chunks, size).toString('utf8'));
        };
        const onAbort = () => {
            finish(null);
        };
        if (req.readableEnded) {
            finish('');
            return;
        }
        req.on('data', onData);
        req.on('end', onEnd);
        req.on('error', onAbort);
        req.on('aborted', onAbort);
    });
}
function parseTicketRequest(text, query) {
    if (text.trim() === '') {
        const sessionId = query.get('sessionId') ?? query.get('session');
        const path = query.get('path');
        if (sessionId !== null && sessionId !== '' && path !== null && path.trim() !== '') {
            return { sessionId, path };
        }
        throw new FileDownloadError(400, 'bad-request', 'request body must be JSON');
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        throw new FileDownloadError(400, 'bad-request', 'request body must be JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new FileDownloadError(400, 'bad-request', 'request body must be a JSON object');
    }
    const record = parsed;
    if (typeof record.sessionId !== 'string' || record.sessionId === '') {
        throw new FileDownloadError(400, 'bad-request', 'sessionId is required');
    }
    if (typeof record.path !== 'string' || record.path.trim() === '') {
        throw new FileDownloadError(400, 'bad-request', 'path is required');
    }
    return { sessionId: record.sessionId, path: record.path };
}
function setSafeFileHeaders(res, fileName) {
    res.setHeader('Content-Type', mimeTypeForFileName(fileName));
    res.setHeader('Content-Disposition', buildAttachmentDisposition(fileName));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.setHeader('Accept-Ranges', 'bytes');
}
function parseRangeHeader(header, size) {
    if (header === undefined)
        return { status: 200 };
    const raw = Array.isArray(header) ? header.join(',') : header;
    const match = /^bytes=(\d*)-(\d*)$/u.exec(raw.trim());
    if (match === null)
        return { status: 416 };
    const [, startText, endText] = match;
    if (startText === '' && endText === '')
        return { status: 416 };
    if (size === 0)
        return { status: 416 };
    if (startText === '') {
        const suffix = Number(endText);
        if (!Number.isSafeInteger(suffix) || suffix <= 0)
            return { status: 416 };
        return { status: 206, range: { start: Math.max(0, size - suffix), end: size - 1 } };
    }
    const start = Number(startText);
    if (!Number.isSafeInteger(start) || start < 0 || start >= size)
        return { status: 416 };
    if (endText === '')
        return { status: 206, range: { start, end: size - 1 } };
    const parsedEnd = Number(endText);
    if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start)
        return { status: 416 };
    return { status: 206, range: { start, end: Math.min(parsedEnd, size - 1) } };
}
function respondFileError(res, error) {
    if (error instanceof FileDownloadError) {
        responseJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } });
        return;
    }
    responseJson(res, 500, { ok: false, error: { code: 'internal', message: 'File transfer failed' } });
}
function isWithinCanonicalEvidence(current, record) {
    return current.canonicalRoot === record.canonicalRoot && current.canonicalPath === record.canonicalPath;
}
/**
 * Create the ticket/download handlers bound to one host context and its
 * connection admission wrapper.
 * @param ctx - injected host context (webServer, sessions, connection, optional fs/persistence).
 * @param admit - connection admission enforcing owner access.
 * @param options - test seams for clock, ticket entropy, and bounds.
 * @returns the two route handlers and their ticket-map disposer.
 */
export function createFileDownloadBackend(ctx, admit, options = {}) {
    const now = options.now ?? (() => Date.now());
    const ttlMs = options.ttlMs ?? FILE_TICKET_TTL_MS;
    const maxEntries = Math.max(1, options.maxEntries ?? FILE_TICKET_MAX_ENTRIES);
    const createTicket = options.createTicket ?? (() => randomBytes(24).toString('base64url'));
    const tickets = new Map();
    const pruneExpired = () => {
        const at = now();
        for (const [ticket, record] of tickets) {
            if (record.expiresAt <= at)
                tickets.delete(ticket);
        }
    };
    const findReusable = (sessionId, resolved, requestedPath) => {
        const at = now();
        for (const record of tickets.values()) {
            if (record.expiresAt <= at)
                continue;
            if (record.sessionId !== sessionId)
                continue;
            if (record.requestedPath !== requestedPath)
                continue;
            if (record.canonicalRoot !== resolved.canonicalRoot)
                continue;
            if (record.canonicalPath !== resolved.canonicalPath)
                continue;
            if (record.fileName !== resolved.fileName)
                continue;
            return record;
        }
        return undefined;
    };
    const handleTicket = async (req, res) => {
        const admission = admit(req);
        if ('rejection' in admission) {
            responseJson(res, admission.rejection, { ok: false, error: { code: admitRejectionCode(admission.rejection) } });
            return;
        }
        if (req.method !== 'POST') {
            res.setHeader('Allow', 'POST');
            responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } });
            return;
        }
        if (!sameOriginPost(req)) {
            responseJson(res, 403, { ok: false, error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' } });
            return;
        }
        try {
            const text = await readBoundedBody(req, MAX_TICKET_BODY_BYTES);
            if (text === null)
                throw new FileDownloadError(413, 'payload-too-large', 'Request body is too large');
            let ticketUrl;
            try {
                ticketUrl = new URL(req.url ?? FILE_TICKET_ROUTE, 'http://dsh.internal');
            }
            catch {
                throw new FileDownloadError(400, 'invalid-url', 'Invalid ticket URL');
            }
            const parsed = parseTicketRequest(text, ticketUrl.searchParams);
            if (isVirtual(parsed.sessionId)) {
                throw new FileDownloadError(400, 'virtual-session', 'Virtual remote Sessions cannot issue host file tickets');
            }
            const workspaceRoot = await resolveSessionWorkspaceRoot(ctx, parsed.sessionId);
            if (workspaceRoot === undefined)
                throw new FileDownloadError(404, 'session-not-found', 'Session workspace not found');
            const resolved = await resolveWorkspaceFile(ctx, workspaceRoot, parsed.path);
            pruneExpired();
            const reusable = findReusable(parsed.sessionId, resolved, parsed.path);
            if (reusable !== undefined) {
                const refreshed = {
                    ...reusable,
                    ...resolved,
                    ticket: reusable.ticket,
                    sessionId: reusable.sessionId,
                    workspaceRoot: reusable.workspaceRoot,
                    requestedPath: reusable.requestedPath,
                    expiresAt: reusable.expiresAt,
                };
                tickets.set(reusable.ticket, refreshed);
                responseJson(res, 200, {
                    ok: true,
                    ticket: refreshed.ticket,
                    expiresAt: refreshed.expiresAt,
                    fileName: refreshed.fileName,
                    mimeType: mimeTypeForFileName(refreshed.fileName),
                    ...(refreshed.size === undefined ? {} : { size: refreshed.size }),
                });
                return;
            }
            while (tickets.size >= maxEntries) {
                const oldest = tickets.keys().next();
                if (oldest.done === true)
                    break;
                tickets.delete(oldest.value);
            }
            let ticket = createTicket();
            while (tickets.has(ticket))
                ticket = createTicket();
            const record = {
                ticket,
                sessionId: parsed.sessionId,
                workspaceRoot,
                requestedPath: parsed.path,
                ...resolved,
                expiresAt: now() + ttlMs,
            };
            tickets.set(ticket, record);
            responseJson(res, 200, {
                ok: true,
                ticket,
                expiresAt: record.expiresAt,
                fileName: record.fileName,
                mimeType: mimeTypeForFileName(record.fileName),
                ...(record.size === undefined ? {} : { size: record.size }),
            });
        }
        catch (error) {
            respondFileError(res, error);
        }
    };
    const openFlags = typeof fsConstants.O_NOFOLLOW === 'number'
        && fsConstants.O_NOFOLLOW > 0
        && process.platform !== 'win32'
        ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
        : 'r';
    const handleDownload = async (req, res) => {
        const admission = admit(req);
        if ('rejection' in admission) {
            responseJson(res, admission.rejection, { ok: false, error: { code: admitRejectionCode(admission.rejection) } });
            return;
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.setHeader('Allow', 'GET, HEAD');
            responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET or HEAD' } });
            return;
        }
        let closed = res.destroyed === true || res.writableEnded === true || req.aborted === true;
        const onEarlyClose = () => { closed = true; };
        res.once('close', onEarlyClose);
        req.once('aborted', onEarlyClose);
        let handle;
        let ticketKey;
        const closeHandle = async () => {
            if (handle === undefined)
                return;
            const active = handle;
            handle = undefined;
            await active.close().catch(() => { });
        };
        const refusePathChanged = (ticket) => {
            tickets.delete(ticket);
            return new FileDownloadError(409, 'path-changed', 'Workspace file changed since its ticket was issued');
        };
        try {
            if (closed)
                return;
            let url;
            try {
                url = new URL(req.url ?? FILE_DOWNLOAD_ROUTE, 'http://dsh.internal');
            }
            catch {
                throw new FileDownloadError(400, 'invalid-url', 'Invalid download URL');
            }
            const values = url.searchParams.getAll('ticket');
            if (values.length !== 1 || values[0] === undefined || values[0] === '') {
                throw new FileDownloadError(404, 'ticket-not-found', 'Download ticket is missing');
            }
            const ticket = values[0];
            ticketKey = ticket;
            const record = tickets.get(ticket);
            if (record === undefined)
                throw new FileDownloadError(404, 'ticket-not-found', 'Download ticket is invalid');
            if (record.expiresAt <= now()) {
                tickets.delete(ticket);
                throw new FileDownloadError(404, 'ticket-expired', 'Download ticket has expired');
            }
            if (isVirtual(record.sessionId)) {
                tickets.delete(ticket);
                throw new FileDownloadError(400, 'virtual-session', 'Virtual remote Sessions cannot download host files');
            }
            const workspaceRoot = await resolveSessionWorkspaceRoot(ctx, record.sessionId);
            if (closed)
                return;
            if (workspaceRoot === undefined) {
                tickets.delete(ticket);
                throw new FileDownloadError(404, 'session-not-found', 'Session workspace not found');
            }
            const verified = await resolveWorkspaceFile(ctx, workspaceRoot, record.requestedPath);
            if (closed)
                return;
            if (!isWithinCanonicalEvidence(verified, record))
                throw refusePathChanged(ticket);
            const expectedIdentity = verified.identity;
            if (expectedIdentity === undefined) {
                tickets.delete(ticket);
                throw new FileDownloadError(400, 'file-unavailable', 'Workspace file identity is unavailable');
            }
            if (closed)
                return;
            await options.beforeOpen?.({ sessionId: record.sessionId, ticket, canonicalPath: record.canonicalPath });
            if (closed)
                return;
            try {
                handle = await open(record.canonicalPath, openFlags);
            }
            catch (error) {
                if (isErrnoCode(error, 'ELOOP'))
                    throw refusePathChanged(ticket);
                throw error;
            }
            options.onHandleOpened?.(handle);
            if (closed) {
                await closeHandle();
                return;
            }
            const info = await handle.stat();
            if (closed) {
                await closeHandle();
                return;
            }
            if (!info.isFile())
                throw new FileDownloadError(400, 'not-regular-file', 'Workspace path is not a regular file');
            const openedIdentity = identityFromInfo(info);
            if (openedIdentity === undefined
                || openedIdentity.dev !== expectedIdentity.dev
                || openedIdentity.ino !== expectedIdentity.ino) {
                throw refusePathChanged(ticket);
            }
            const currentReal = await realpath(record.canonicalPath).catch(() => undefined);
            if (closed) {
                await closeHandle();
                return;
            }
            if (currentReal === undefined || currentReal !== record.canonicalPath)
                throw refusePathChanged(ticket);
            try {
                ensureInside(record.canonicalRoot, currentReal);
            }
            catch {
                throw refusePathChanged(ticket);
            }
            const size = info.size;
            if (closed) {
                await closeHandle();
                return;
            }
            setSafeFileHeaders(res, record.fileName);
            const outcome = parseRangeHeader(req.headers.range, size);
            if (outcome.status === 416) {
                res.setHeader('Content-Range', `bytes */${size}`);
                res.setHeader('Content-Length', '0');
                res.writeHead(416);
                res.end();
                await closeHandle();
                return;
            }
            const start = outcome.status === 206 ? outcome.range.start : 0;
            const end = outcome.status === 206 ? outcome.range.end : size - 1;
            const length = size === 0 ? 0 : end - start + 1;
            if (outcome.status === 206)
                res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
            res.setHeader('Content-Length', String(length));
            if (closed || res.destroyed || res.writableEnded) {
                await closeHandle();
                return;
            }
            res.writeHead(outcome.status);
            if (req.method === 'HEAD' || length === 0) {
                res.end();
                await closeHandle();
                return;
            }
            const activeHandle = handle;
            const stream = activeHandle.createReadStream({ start, end, autoClose: false });
            handle = undefined;
            await new Promise((resolveStream) => {
                let settled = false;
                const settle = () => {
                    if (settled)
                        return;
                    settled = true;
                    res.off('close', onResClose);
                    res.off('finish', onResFinish);
                    stream.destroy();
                    void activeHandle.close().catch(() => { }).finally(resolveStream);
                };
                const onResClose = () => { settle(); };
                const onResFinish = () => { settle(); };
                stream.once('error', (error) => {
                    if (!res.headersSent)
                        respondFileError(res, error);
                    else if (!res.destroyed)
                        res.destroy(error instanceof Error ? error : undefined);
                    settle();
                });
                stream.once('close', settle);
                res.once('close', onResClose);
                res.once('finish', onResFinish);
                if (res.destroyed || res.writableEnded) {
                    stream.destroy();
                    settle();
                    return;
                }
                stream.pipe(res);
            });
        }
        catch (error) {
            if (error instanceof FileDownloadError && error.code === 'path-changed' && ticketKey !== undefined) {
                tickets.delete(ticketKey);
            }
            if (!closed) {
                if (!res.headersSent)
                    respondFileError(res, error);
                else if (!res.destroyed)
                    res.destroy();
            }
        }
        finally {
            res.off('close', onEarlyClose);
            req.off('aborted', onEarlyClose);
            await closeHandle();
        }
    };
    return {
        handleTicket,
        handleDownload,
        dispose: () => {
            tickets.clear();
        },
    };
}
//# sourceMappingURL=file-download.js.map