import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { safeNetworkInterfaces } from '../network-interfaces.js';
import { normalizeIceServerList, normalizeStunServerList, parseIceUrl } from './guidance.js';
function formatIceHost(host) {
    return host.includes(':') ? `[${host}]` : host;
}
/**
 * Convert WebRTC-shaped iceServers into node-datachannel's config shape:
 * STUN stays a URL string, TURN becomes a native object so credentials are
 * never re-encoded into the URL and TLS/TCP/UDP relay type is explicit.
 */
export function toNdcIceServers(servers) {
    const out = [];
    for (const server of servers) {
        const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
        for (const raw of urls) {
            const parsed = parseIceUrl(raw);
            if (parsed === null)
                continue;
            if (parsed.scheme === 'stun' || parsed.scheme === 'stuns') {
                out.push(`${parsed.scheme}:${formatIceHost(parsed.host)}:${parsed.port}`);
                continue;
            }
            const relayType = parsed.scheme === 'turns' ? 'TurnTls' : parsed.transport === 'tcp' ? 'TurnTcp' : 'TurnUdp';
            out.push({
                hostname: parsed.host,
                port: parsed.port,
                username: server.username ?? '',
                password: server.credential ?? '',
                relayType,
            });
        }
    }
    return out;
}
const MAX_LEGACY_CLIENT_STUN_SERVERS = 8;
function sanitizeLegacyClientStunServers(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    for (const item of raw) {
        if (out.length >= MAX_LEGACY_CLIENT_STUN_SERVERS)
            break;
        const parsed = parseIceUrl(item);
        if (parsed === null || (parsed.scheme !== 'stun' && parsed.scheme !== 'stuns'))
            continue;
        const value = item.trim();
        if (!out.includes(value))
            out.push(value);
    }
    return out;
}
/**
 * Desktop ICE/STUN configuration is authoritative. Client-supplied ICE is
 * never read; legacy client stunServers only apply when desktop has neither
 * ICE nor STUN configured, and are restricted to STUN-only URLs.
 */
export function resolveHostedIceServers(desktopIceRaw, desktopStunRaw, clientStunRaw) {
    const desktopIce = normalizeIceServerList(desktopIceRaw);
    if (desktopIce.length > 0)
        return toNdcIceServers(desktopIce);
    if (Array.isArray(desktopStunRaw) && desktopStunRaw.length > 0) {
        return normalizeStunServerList(desktopStunRaw);
    }
    return sanitizeLegacyClientStunServers(clientStunRaw);
}
export const MAX_CHUNK_BYTES = 16 * 1024;
export const MAX_DC_MESSAGE_BYTES = 128 * 1024;
const MAX_WS_INBOUND_BYTES = 32 * 1024 * 1024;
const MAX_WS_OUTBOUND_BYTES = 64 * 1024 * 1024;
const DIRECT_PATH_FORBIDDEN_CHAR_RE = /[\u0000-\u001f\u007f\s\\]/;
const DIRECT_PATH_DECODED_CTL_RE = /[\u0000-\u001f\u007f]/;
const HOSTED_ALLOWED_ADMIN_PATH = '/_dsh/zen-remote/admin/shares';
const HTTP_METHOD_TOKEN_RE = /^[A-Z]{2,16}$/;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HTTP_HEADER_VALUE_BAD_RE = /[\r\n\u0000]/;
export function sanitizeDirectPath(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0)
        return null;
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//'))
        return null;
    if (DIRECT_PATH_FORBIDDEN_CHAR_RE.test(rawUrl))
        return null;
    return rawUrl;
}
export function isHostedForbiddenPath(rawUrl, options) {
    const full = typeof rawUrl === 'string' && rawUrl.length > 0 ? rawUrl : '/';
    if (sanitizeDirectPath(full) === null)
        return true;
    const raw = full.split('?')[0] ?? '/';
    let norm;
    let decoded;
    let decodedNorm;
    try {
        norm = new URL(raw, 'http://x').pathname;
        decoded = decodeURIComponent(raw);
        if (DIRECT_PATH_DECODED_CTL_RE.test(decoded))
            return true;
        decodedNorm = new URL(decoded.replace(/[\\/]+/g, '/'), 'http://x').pathname;
    }
    catch {
        return true;
    }
    const collapsedNorm = norm.replace(/\/+/g, '/');
    if (options?.isUpgrade !== true &&
        raw === HOSTED_ALLOWED_ADMIN_PATH &&
        norm === HOSTED_ALLOWED_ADMIN_PATH &&
        collapsedNorm === HOSTED_ALLOWED_ADMIN_PATH &&
        decoded === HOSTED_ALLOWED_ADMIN_PATH &&
        decodedNorm === HOSTED_ALLOWED_ADMIN_PATH) {
        return false;
    }
    const check = (p) => {
        if (p === '/lan-gate/status' ||
            p === '/lan-gate/action' ||
            p === '/lan-gate/admin' ||
            p === '/lan-gate/pair' ||
            p === '/lan-gate/pair/claim-desktop' ||
            p === '/lan-gate/hosted/preapproved-ticket' ||
            p === '/lan-gate/hosted/reload-cert' ||
            p === '/pwa/push/send') {
            return true;
        }
        if (p === '/_dsh/zen-remote/admin' || p.startsWith('/_dsh/zen-remote/admin/'))
            return true;
        if (p === '/_dsh/zen-remote/wizard' || p.startsWith('/_dsh/zen-remote/wizard/'))
            return true;
        if (p === '/_dsh/zen-remote/hosted' || p.startsWith('/_dsh/zen-remote/hosted/'))
            return true;
        return false;
    };
    for (const candidate of [raw, norm, collapsedNorm, decoded, decodedNorm]) {
        if (check(candidate) || check(candidate.toLowerCase()))
            return true;
    }
    return false;
}
const EXCLUDED_VIRTUAL_INTERFACE_RE = /^(?:docker\d*|br-|veth|cni\d*|flannel|virbr\d*|cali|awdl\d*|llw\d*|anpi\d*|vEthernet|WSL|Loopback)/iu;
export function isExcludedVirtualInterface(name) {
    return EXCLUDED_VIRTUAL_INTERFACE_RE.test(name);
}
export function listDesktopDirectHostIps() {
    const out = [];
    try {
        const ifaces = safeNetworkInterfaces();
        if (ifaces === null)
            return [];
        for (const [name, entries] of Object.entries(ifaces)) {
            if (!Array.isArray(entries))
                continue;
            if (isExcludedVirtualInterface(name))
                continue;
            for (const entry of entries) {
                if (!entry || entry.internal)
                    continue;
                if (entry.family === 'IPv4') {
                    if (/^192\.168\./.test(entry.address) ||
                        /^10\./.test(entry.address) ||
                        /^172\.(?:1[6-9]|2\d|3[01])\./.test(entry.address) ||
                        /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(entry.address)) {
                        out.push(entry.address);
                    }
                }
                else if (entry.family === 'IPv6') {
                    const lower = entry.address.toLowerCase().split('%')[0] ?? '';
                    if (!lower.startsWith('fe80:') && !lower.startsWith('::1')) {
                        out.push(lower);
                    }
                }
            }
        }
    }
    catch { /* ignore */ }
    return [...new Set(out)];
}
function encodeWsClientFrame(payload, opcode) {
    const mask = randomBytes(4);
    let hdrLen = 2 + 4;
    if (payload.length >= 126 && payload.length < 65536)
        hdrLen += 2;
    else if (payload.length >= 65536)
        hdrLen += 8;
    const out = Buffer.allocUnsafe(hdrLen + payload.length);
    out[0] = 0x80 | (opcode & 0x0f);
    let offset = 2;
    if (payload.length < 126) {
        out[1] = 0x80 | payload.length;
    }
    else if (payload.length < 65536) {
        out[1] = 0x80 | 126;
        out.writeUInt16BE(payload.length, 2);
        offset = 4;
    }
    else {
        out[1] = 0x80 | 127;
        out.writeBigUInt64BE(BigInt(payload.length), 2);
        offset = 10;
    }
    mask.copy(out, offset);
    offset += 4;
    for (let i = 0; i < payload.length; i += 1) {
        out[offset + i] = payload[i] ^ mask[i % 4];
    }
    return out;
}
function parseWsServerFrames(buf) {
    const frames = [];
    let pos = 0;
    while (pos + 2 <= buf.length) {
        const b0 = buf[pos];
        const b1 = buf[pos + 1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = pos + 2;
        if (len === 126) {
            if (off + 2 > buf.length)
                break;
            len = buf.readUInt16BE(off);
            off += 2;
        }
        else if (len === 127) {
            if (off + 8 > buf.length)
                break;
            len = Number(buf.readBigUInt64BE(off));
            off += 8;
        }
        if (masked) {
            if (off + 4 > buf.length)
                break;
            off += 4;
        }
        if (off + len > buf.length)
            break;
        let payload = buf.subarray(off, off + len);
        if (masked) {
            const maskKey = buf.subarray(off - 4, off);
            const unmasked = Buffer.allocUnsafe(len);
            for (let i = 0; i < len; i += 1)
                unmasked[i] = payload[i] ^ maskKey[i % 4];
            payload = unmasked;
        }
        frames.push({ fin, opcode, payload });
        pos = off + len;
    }
    return { frames, rest: buf.subarray(pos) };
}
export class HostedDirectBridge {
    opts;
    #ndcPromise = null;
    #sessions = new Map();
    #available = false;
    #directRequests = 0;
    #blockedRequests = 0;
    #wsOpened = 0;
    constructor(opts) {
        this.opts = opts;
    }
    async isAvailable() {
        const ndc = await this.#loadNdc();
        return ndc !== null;
    }
    stats() {
        return {
            available: this.#available,
            activeSessions: this.#sessions.size,
            directRequests: this.#directRequests,
            blockedRequests: this.#blockedRequests,
            wsOpened: this.#wsOpened,
        };
    }
    async #loadNdc() {
        if (this.#ndcPromise !== null)
            return this.#ndcPromise;
        this.#ndcPromise = (async () => {
            try {
                const mod = (await import('node-datachannel'));
                const resolved = typeof mod.PeerConnection === 'function' ? mod : mod.default;
                if (resolved && typeof resolved.PeerConnection === 'function') {
                    this.#available = true;
                    return resolved;
                }
                return null;
            }
            catch {
                this.#available = false;
                return null;
            }
        })();
        return this.#ndcPromise;
    }
    async handleSignal(input) {
        const ndc = await this.#loadNdc();
        if (ndc === null)
            return { ok: false, reason: 'datachannel-unavailable' };
        if (!input.offerSdp || typeof input.offerSdp !== 'string') {
            return { ok: false, reason: 'missing-offer' };
        }
        if (input.sessionId && this.#sessions.has(input.sessionId)) {
            this.#closeSession(input.sessionId);
        }
        const sessionId = randomBytes(12).toString('hex');
        const iceServers = resolveHostedIceServers(this.opts.getIceServers?.(), this.opts.getStunServers?.(), input.stunServers);
        const pc = new ndc.PeerConnection(`zr-direct-${sessionId.slice(0, 8)}`, { iceServers });
        const session = {
            sessionId,
            deviceId: input.deviceId || 'direct',
            ...(typeof input.authCookie === 'string' && input.authCookie !== '' ? { authCookie: input.authCookie } : {}),
            pc,
            dc: null,
            wsSockets: new Map(),
            wsPendingReqs: new Map(),
            wsInChunks: new Map(),
            reqInStreams: new Map(),
            pauseTargets: new Set(),
            outQueue: [],
            drainTimer: null,
            pumping: false,
            closed: false,
        };
        this.#sessions.set(sessionId, session);
        const localCandidates = [];
        let answerSdp = null;
        let answerType = 'answer';
        let gathered = false;
        const gatherPromise = new Promise((resolve) => {
            let settled = false;
            let completeDrainTimer = null;
            const done = () => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                if (completeDrainTimer !== null)
                    clearTimeout(completeDrainTimer);
                resolve();
            };
            const finishWhenReady = () => {
                if (answerSdp === null || !gathered)
                    return;
                if (localCandidates.length > 0) {
                    done();
                    return;
                }
                // On Windows, node-datachannel can deliver gathering 'complete' on its
                // own callback before queued onLocalCandidate callbacks drain.
                if (completeDrainTimer === null) {
                    completeDrainTimer = setTimeout(done, 150);
                    if (typeof completeDrainTimer.unref === 'function')
                        completeDrainTimer.unref();
                }
            };
            const timer = setTimeout(done, this.opts.gatherTimeoutMs ?? 500);
            if (typeof timer.unref === 'function')
                timer.unref();
            pc.onLocalDescription((sdp, type) => {
                try {
                    answerSdp = sdp;
                    answerType = type || 'answer';
                    finishWhenReady();
                }
                catch { /* ignore */ }
            });
            pc.onLocalCandidate((candidate, mid) => {
                try {
                    localCandidates.push({ candidate, mid });
                    if (completeDrainTimer !== null)
                        finishWhenReady();
                }
                catch { /* ignore */ }
            });
            pc.onGatheringStateChange((state) => {
                try {
                    if (state === 'complete') {
                        gathered = true;
                        finishWhenReady();
                    }
                }
                catch { /* ignore */ }
            });
        });
        pc.onStateChange((state) => {
            try {
                if (state === 'closed' || state === 'failed') {
                    queueMicrotask(() => this.#closeSession(sessionId));
                }
            }
            catch { /* ignore */ }
        });
        pc.onDataChannel((dc) => {
            try {
                session.dc = dc;
                try {
                    dc.setBufferedAmountLowThreshold?.(64 * 1024);
                    dc.onBufferedAmountLow?.(() => {
                        queueMicrotask(() => this.#pumpOutQueue(session));
                    });
                }
                catch { /* ignore */ }
                dc.onMessage((raw) => {
                    const text = typeof raw === 'string'
                        ? raw
                        : Buffer.isBuffer(raw)
                            ? raw.toString('utf8')
                            : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
                    queueMicrotask(() => void this.#handleDcMessage(session, dc, text));
                });
                dc.onClosed(() => {
                    queueMicrotask(() => this.#closeSession(sessionId));
                });
            }
            catch { /* ignore */ }
        });
        try {
            pc.setRemoteDescription(input.offerSdp, input.offerType || 'offer');
            if (Array.isArray(input.candidates)) {
                for (const c of input.candidates) {
                    if (c && typeof c.candidate === 'string' && c.candidate.length > 0) {
                        pc.addRemoteCandidate(c.candidate, c.sdpMid || '0');
                    }
                }
            }
        }
        catch (err) {
            this.#closeSession(sessionId);
            return { ok: false, reason: err instanceof Error ? err.message : 'signal-failed' };
        }
        await gatherPromise;
        if (answerSdp === null) {
            this.#closeSession(sessionId);
            return { ok: false, reason: 'answer-timeout' };
        }
        return {
            ok: true,
            sessionId,
            answerSdp,
            answerType,
            candidates: localCandidates,
            desktopHostIps: listDesktopDirectHostIps(),
        };
    }
    close() {
        for (const id of [...this.#sessions.keys()]) {
            this.#closeSession(id);
        }
    }
    revokeDevice(deviceId) {
        let closed = 0;
        for (const s of [...this.#sessions.values()]) {
            if (s.deviceId === deviceId) {
                this.#closeSession(s.sessionId);
                closed += 1;
            }
        }
        return closed;
    }
    revokeAllDevices() {
        let closed = 0;
        for (const id of [...this.#sessions.keys()]) {
            this.#closeSession(id);
            closed += 1;
        }
        return closed;
    }
    #closeSession(sessionId) {
        const s = this.#sessions.get(sessionId);
        if (!s)
            return;
        s.closed = true;
        this.#sessions.delete(sessionId);
        if (s.drainTimer !== null) {
            clearTimeout(s.drainTimer);
            s.drainTimer = null;
        }
        s.outQueue.length = 0;
        s.pauseTargets.clear();
        for (const sock of s.wsSockets.values()) {
            try {
                sock.destroy();
            }
            catch { /* ignore */ }
        }
        s.wsSockets.clear();
        for (const req of s.wsPendingReqs.values()) {
            try {
                req.destroy();
            }
            catch { /* ignore */ }
        }
        s.wsPendingReqs.clear();
        s.wsInChunks.clear();
        for (const req of s.reqInStreams.values()) {
            try {
                req.destroy();
            }
            catch { /* ignore */ }
        }
        s.reqInStreams.clear();
        try {
            s.dc?.close();
        }
        catch { /* ignore */ }
        try {
            s.pc.close();
        }
        catch { /* ignore */ }
    }
    #pumpOutQueue(session) {
        if (session.pumping || session.closed)
            return;
        const dc = session.dc;
        if (!dc || !dc.isOpen())
            return;
        session.pumping = true;
        try {
            while (session.outQueue.length > 0 && !session.closed) {
                if (!dc.isOpen()) {
                    this.#closeSession(session.sessionId);
                    return;
                }
                const curBuf = typeof dc.bufferedAmount === 'function' ? dc.bufferedAmount() : 0;
                if (curBuf >= 256 * 1024) {
                    if (session.drainTimer === null) {
                        const timer = setTimeout(() => {
                            session.drainTimer = null;
                            this.#pumpOutQueue(session);
                        }, 15);
                        if (typeof timer.unref === 'function')
                            timer.unref();
                        session.drainTimer = timer;
                    }
                    break;
                }
                const head = session.outQueue.shift();
                try {
                    dc.sendMessage(head);
                }
                catch (err) {
                    this.opts.onLog?.(`datachannel sendMessage threw: ${err instanceof Error ? err.message : String(err)}`);
                    this.#closeSession(session.sessionId);
                    return;
                }
            }
            if (session.outQueue.length <= 16) {
                for (const target of session.pauseTargets) {
                    try {
                        target.resume();
                    }
                    catch { /* ignore */ }
                }
            }
        }
        finally {
            session.pumping = false;
        }
    }
    #sendJson(session, dc, obj) {
        if (session.closed || session.dc !== dc || !dc.isOpen())
            return false;
        const serialized = JSON.stringify(obj);
        const wireBytes = Buffer.byteLength(serialized, 'utf8');
        if (wireBytes > MAX_DC_MESSAGE_BYTES) {
            this.opts.onLog?.(`datachannel message exceeds safe wire limit (${wireBytes} > ${MAX_DC_MESSAGE_BYTES}), closing session ${session.sessionId}`);
            this.#closeSession(session.sessionId);
            return false;
        }
        if (session.outQueue.length >= 4096) {
            this.opts.onLog?.(`datachannel outbound queue full (${session.outQueue.length}), closing session ${session.sessionId}`);
            this.#closeSession(session.sessionId);
            return false;
        }
        session.outQueue.push(serialized);
        if (session.outQueue.length >= 64) {
            for (const target of session.pauseTargets) {
                try {
                    target.pause();
                }
                catch { /* ignore */ }
            }
        }
        this.#pumpOutQueue(session);
        return !session.closed;
    }
    #sendWsFrame(session, dc, id, payload, binary) {
        if (payload.length <= MAX_CHUNK_BYTES) {
            this.#sendJson(session, dc, { t: 'wsFrame', id, dataB64: payload.toString('base64'), binary });
            return;
        }
        const total = Math.ceil(payload.length / MAX_CHUNK_BYTES);
        for (let seq = 0, off = 0; off < payload.length; seq += 1, off += MAX_CHUNK_BYTES) {
            const slice = payload.subarray(off, off + MAX_CHUNK_BYTES);
            if (!this.#sendJson(session, dc, {
                t: 'wsFrameChunk',
                id,
                seq,
                total,
                binary,
                dataB64: slice.toString('base64'),
            })) {
                break;
            }
        }
    }
    #openUpstreamHttp(session, dc, id, reqPath, method, inHeaders, contentLength) {
        const safePath = sanitizeDirectPath(reqPath);
        if (safePath === null || isHostedForbiddenPath(safePath)) {
            this.#blockedRequests += 1;
            const forbidden = Buffer.from(JSON.stringify({ ok: false, reason: 'hosted-forbidden' }), 'utf8');
            this.#sendJson(session, dc, {
                t: 'res',
                id,
                status: 403,
                headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
            });
            this.#sendJson(session, dc, { t: 'resChunk', id, dataB64: forbidden.toString('base64') });
            this.#sendJson(session, dc, { t: 'resEnd', id });
            return null;
        }
        if (!HTTP_METHOD_TOKEN_RE.test(method)) {
            this.#sendJson(session, dc, {
                t: 'res',
                id,
                status: 400,
                headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
            });
            this.#sendJson(session, dc, { t: 'resEnd', id });
            return null;
        }
        const targetPort = this.opts.getTargetPort();
        if (targetPort === null || !Number.isInteger(targetPort) || targetPort < 1) {
            this.#sendJson(session, dc, { t: 'res', id, status: 502, headers: { 'content-type': 'text/plain' } });
            this.#sendJson(session, dc, { t: 'resEnd', id });
            return null;
        }
        this.#directRequests += 1;
        const cleanHeaders = {
            host: `127.0.0.1:${targetPort}`,
            'x-zen-remote-via': 'gateway',
            'x-zen-remote-role': 'web',
            'x-zen-remote-device': session.deviceId,
        };
        let hasOrigin = false;
        for (const [k, v] of Object.entries(inHeaders)) {
            if (!HTTP_HEADER_NAME_RE.test(k))
                continue;
            const lk = k.toLowerCase();
            if (lk === 'origin') {
                if (typeof v === 'string' && !HTTP_HEADER_VALUE_BAD_RE.test(v))
                    hasOrigin = true;
                continue;
            }
            if (lk === 'host' || lk === 'connection' || lk === 'content-length' || lk === 'transfer-encoding' || lk.startsWith(':') || lk.startsWith('x-zen-remote-'))
                continue;
            if (typeof v === 'string' && !HTTP_HEADER_VALUE_BAD_RE.test(v))
                cleanHeaders[k] = v;
        }
        if (hasOrigin) {
            cleanHeaders['origin'] = `http://127.0.0.1:${targetPort}`;
        }
        if (session.authCookie && !Object.keys(cleanHeaders).some((k) => k.toLowerCase() === 'cookie')) {
            cleanHeaders['cookie'] = session.authCookie;
        }
        if (contentLength !== undefined)
            cleanHeaders['content-length'] = String(contentLength);
        let proxyReq;
        try {
            proxyReq = http.request({
                host: '127.0.0.1',
                port: targetPort,
                method,
                path: safePath,
                headers: cleanHeaders,
            }, (proxyRes) => {
                const outHeaders = {};
                for (const [hk, hv] of Object.entries(proxyRes.headers)) {
                    if (typeof hv === 'string')
                        outHeaders[hk] = hv;
                    else if (Array.isArray(hv))
                        outHeaders[hk] = hv.join(', ');
                }
                this.#sendJson(session, dc, { t: 'res', id, status: proxyRes.statusCode ?? 502, headers: outHeaders });
                session.pauseTargets.add(proxyRes);
                proxyRes.on('data', (chunk) => {
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    for (let off = 0; off < buf.length; off += MAX_CHUNK_BYTES) {
                        const slice = buf.subarray(off, off + MAX_CHUNK_BYTES);
                        if (!this.#sendJson(session, dc, { t: 'resChunk', id, dataB64: slice.toString('base64') })) {
                            proxyRes.destroy();
                            return;
                        }
                    }
                });
                proxyRes.on('end', () => { session.pauseTargets.delete(proxyRes); this.#sendJson(session, dc, { t: 'resEnd', id }); });
                proxyRes.on('close', () => session.pauseTargets.delete(proxyRes));
                proxyRes.on('error', () => { session.pauseTargets.delete(proxyRes); this.#sendJson(session, dc, { t: 'resEnd', id, error: 'upstream-error' }); });
            });
        }
        catch {
            this.#sendJson(session, dc, { t: 'res', id, status: 400, headers: { 'content-type': 'text/plain' } });
            this.#sendJson(session, dc, { t: 'resEnd', id });
            return null;
        }
        proxyReq.on('error', () => {
            session.reqInStreams.delete(id);
            this.#sendJson(session, dc, { t: 'res', id, status: 502, headers: { 'content-type': 'text/plain' } });
            this.#sendJson(session, dc, { t: 'resEnd', id });
        });
        return proxyReq;
    }
    async #handleDcMessage(session, dc, text) {
        let msg;
        try {
            msg = JSON.parse(text);
        }
        catch {
            return;
        }
        const t = msg['t'];
        if (t === 'ping') {
            this.#sendJson(session, dc, { t: 'pong', ts: msg['ts'] ?? Date.now() });
            return;
        }
        if (t === 'req') {
            const id = String(msg['id'] ?? '');
            const reqPath = String(msg['path'] ?? '/');
            const method = String(msg['method'] ?? 'GET').toUpperCase();
            if (!id)
                return;
            const inHeaders = (msg['headers'] && typeof msg['headers'] === 'object') ? msg['headers'] : {};
            const reqBody = typeof msg['bodyB64'] === 'string' && msg['bodyB64'].length > 0
                ? Buffer.from(msg['bodyB64'], 'base64')
                : null;
            const proxyReq = this.#openUpstreamHttp(session, dc, id, reqPath, method, inHeaders, reqBody !== null ? reqBody.length : undefined);
            if (!proxyReq)
                return;
            if (reqBody !== null)
                proxyReq.end(reqBody);
            else
                proxyReq.end();
            return;
        }
        if (t === 'reqStart') {
            const id = String(msg['id'] ?? '');
            const reqPath = String(msg['path'] ?? '/');
            const method = String(msg['method'] ?? 'GET').toUpperCase();
            if (!id)
                return;
            const inHeaders = (msg['headers'] && typeof msg['headers'] === 'object') ? msg['headers'] : {};
            const proxyReq = this.#openUpstreamHttp(session, dc, id, reqPath, method, inHeaders);
            if (proxyReq)
                session.reqInStreams.set(id, proxyReq);
            return;
        }
        if (t === 'reqChunk') {
            const id = String(msg['id'] ?? '');
            const proxyReq = session.reqInStreams.get(id);
            if (!proxyReq || typeof msg['dataB64'] !== 'string' || msg['dataB64'].length === 0)
                return;
            proxyReq.write(Buffer.from(msg['dataB64'], 'base64'));
            return;
        }
        if (t === 'reqEnd') {
            const id = String(msg['id'] ?? '');
            const proxyReq = session.reqInStreams.get(id);
            if (!proxyReq)
                return;
            session.reqInStreams.delete(id);
            proxyReq.end();
            return;
        }
        if (t === 'wsOpen') {
            const id = String(msg['id'] ?? '');
            if (!id)
                return;
            const safePath = sanitizeDirectPath(msg['path'] ?? '/');
            if (safePath === null || isHostedForbiddenPath(safePath, { isUpgrade: true })) {
                this.#blockedRequests += 1;
                this.#sendJson(session, dc, { t: 'wsClose', id, code: 4403, reason: 'hosted-forbidden' });
                return;
            }
            const targetPort = this.opts.getTargetPort();
            if (targetPort === null || !Number.isInteger(targetPort) || targetPort < 1) {
                this.#sendJson(session, dc, { t: 'wsClose', id, code: 1011, reason: 'upstream-unavailable' });
                return;
            }
            this.#wsOpened += 1;
            const wsKey = randomBytes(16).toString('base64');
            const upgradeHeaders = {
                host: `127.0.0.1:${targetPort}`,
                upgrade: 'websocket',
                connection: 'Upgrade',
                'sec-websocket-key': wsKey,
                'sec-websocket-version': '13',
                'x-zen-remote-via': 'gateway',
                'x-zen-remote-role': 'web',
                'x-zen-remote-device': session.deviceId,
            };
            if (session.authCookie)
                upgradeHeaders['cookie'] = session.authCookie;
            let upgradeReq;
            try {
                upgradeReq = http.request({
                    host: '127.0.0.1',
                    port: targetPort,
                    method: 'GET',
                    path: safePath,
                    headers: upgradeHeaders,
                    agent: false,
                });
            }
            catch {
                this.#sendJson(session, dc, { t: 'wsClose', id, code: 1008, reason: 'upgrade-failed' });
                return;
            }
            session.wsPendingReqs.set(id, upgradeReq);
            upgradeReq.once('upgrade', (_res, sock, head) => {
                session.wsPendingReqs.delete(id);
                if (session.closed) {
                    sock.destroy();
                    return;
                }
                session.wsSockets.set(id, sock);
                session.pauseTargets.add(sock);
                let rxBuf = Buffer.alloc(0);
                let fragOpcode = null;
                let fragChunks = [];
                let fragBytes = 0;
                let wsClosed = false;
                const closeSocket = (code, reason) => {
                    if (wsClosed)
                        return;
                    wsClosed = true;
                    session.pauseTargets.delete(sock);
                    session.wsSockets.delete(id);
                    session.wsInChunks.delete(id);
                    sock.destroy();
                    this.#sendJson(session, dc, { t: 'wsClose', id, code, reason });
                };
                const processData = (chunk) => {
                    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    rxBuf = Buffer.concat([rxBuf, b]);
                    const parsed = parseWsServerFrames(rxBuf);
                    rxBuf = parsed.rest;
                    for (const f of parsed.frames) {
                        if (f.opcode === 0x8) {
                            closeSocket(1000, '');
                            return;
                        }
                        if (f.opcode === 0x9) {
                            sock.write(encodeWsClientFrame(f.payload, 0x0a));
                            continue;
                        }
                        if (f.opcode === 0x0a)
                            continue;
                        if (f.opcode === 0x1 || f.opcode === 0x2) {
                            if (f.fin) {
                                fragOpcode = null;
                                fragChunks = [];
                                fragBytes = 0;
                                this.#sendWsFrame(session, dc, id, f.payload, f.opcode === 0x2);
                            }
                            else {
                                fragOpcode = f.opcode;
                                fragChunks = [f.payload];
                                fragBytes = f.payload.length;
                                if (fragBytes > MAX_WS_OUTBOUND_BYTES) {
                                    fragOpcode = null;
                                    fragChunks = [];
                                    fragBytes = 0;
                                    closeSocket(1009, 'message-too-big');
                                    return;
                                }
                            }
                        }
                        else if (f.opcode === 0x0 && fragOpcode !== null) {
                            fragBytes += f.payload.length;
                            if (fragBytes > MAX_WS_OUTBOUND_BYTES) {
                                fragOpcode = null;
                                fragChunks = [];
                                fragBytes = 0;
                                closeSocket(1009, 'message-too-big');
                                return;
                            }
                            fragChunks.push(f.payload);
                            if (f.fin) {
                                const full = Buffer.concat(fragChunks, fragBytes);
                                const binary = fragOpcode === 0x2;
                                fragOpcode = null;
                                fragChunks = [];
                                fragBytes = 0;
                                this.#sendWsFrame(session, dc, id, full, binary);
                            }
                        }
                    }
                };
                this.#sendJson(session, dc, { t: 'wsOpenAck', id });
                sock.on('data', processData);
                sock.on('close', () => closeSocket(1000, ''));
                sock.on('error', () => closeSocket(1011, 'upstream-error'));
                if (head && head.length > 0)
                    processData(head);
            });
            upgradeReq.once('response', (res) => {
                if (!session.wsPendingReqs.delete(id)) {
                    res.resume();
                    return;
                }
                res.resume();
                upgradeReq.destroy();
                this.#sendJson(session, dc, { t: 'wsClose', id, code: 1008, reason: 'upgrade-failed' });
            });
            upgradeReq.once('error', () => {
                if (!session.wsPendingReqs.delete(id))
                    return;
                this.#sendJson(session, dc, { t: 'wsClose', id, code: 1011, reason: 'upstream-error' });
            });
            upgradeReq.end();
            return;
        }
        if (t === 'wsFrame') {
            const id = String(msg['id'] ?? '');
            const sock = session.wsSockets.get(id);
            if (!sock || sock.destroyed)
                return;
            const payload = typeof msg['dataB64'] === 'string' ? Buffer.from(msg['dataB64'], 'base64') : Buffer.alloc(0);
            sock.write(encodeWsClientFrame(payload, msg['binary'] === true ? 0x2 : 0x1));
            return;
        }
        if (t === 'wsFrameChunk') {
            const id = String(msg['id'] ?? '');
            const sock = session.wsSockets.get(id);
            if (!sock || sock.destroyed)
                return;
            const seq = Number(msg['seq']);
            const total = Number(msg['total']);
            if (!Number.isInteger(seq) || !Number.isInteger(total) || total <= 0 || seq < 0 || seq >= total) {
                session.wsInChunks.delete(id);
                return;
            }
            const chunkBuf = typeof msg['dataB64'] === 'string' ? Buffer.from(msg['dataB64'], 'base64') : Buffer.alloc(0);
            let entry = session.wsInChunks.get(id);
            if (!entry) {
                if (seq !== 0)
                    return;
                entry = { total, binary: msg['binary'] === true, chunks: [], bytes: 0 };
                session.wsInChunks.set(id, entry);
            }
            if (entry.total !== total || seq !== entry.chunks.length || entry.bytes + chunkBuf.length > MAX_WS_INBOUND_BYTES) {
                session.wsInChunks.delete(id);
                session.wsSockets.delete(id);
                sock.destroy();
                this.#sendJson(session, dc, { t: 'wsClose', id, code: 1009, reason: 'message-too-big' });
                return;
            }
            entry.chunks.push(chunkBuf);
            entry.bytes += chunkBuf.length;
            if (entry.chunks.length === entry.total) {
                session.wsInChunks.delete(id);
                sock.write(encodeWsClientFrame(Buffer.concat(entry.chunks, entry.bytes), entry.binary ? 0x2 : 0x1));
            }
            return;
        }
        if (t === 'wsClose') {
            const id = String(msg['id'] ?? '');
            session.wsInChunks.delete(id);
            const pending = session.wsPendingReqs.get(id);
            if (pending) {
                session.wsPendingReqs.delete(id);
                try {
                    pending.destroy();
                }
                catch { /* ignore */ }
            }
            const sock = session.wsSockets.get(id);
            if (sock) {
                session.wsSockets.delete(id);
                try {
                    sock.write(encodeWsClientFrame(Buffer.alloc(0), 0x8));
                }
                catch { /* ignore */ }
                sock.destroy();
            }
        }
    }
}
//# sourceMappingURL=direct-bridge.js.map