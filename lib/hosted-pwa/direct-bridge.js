import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
const MAX_CHUNK_BYTES = 16 * 1024;
export function isHostedForbiddenPath(rawUrl) {
    const raw = String(rawUrl || '/').split('?')[0] ?? '/';
    let norm;
    try {
        norm = new URL(raw, 'http://x').pathname;
    }
    catch {
        return true;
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
    return check(raw) || check(norm);
}
export function listDesktopDirectHostIps() {
    const out = [];
    try {
        const ifaces = networkInterfaces();
        for (const [name, entries] of Object.entries(ifaces)) {
            if (!Array.isArray(entries))
                continue;
            if (/^(?:docker\d*|br-|veth|cni\d*|flannel|virbr\d*|cali)/i.test(name))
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
        if (masked)
            off += 4;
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
        frames.push({ opcode, payload });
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
        const iceServers = (input.stunServers && input.stunServers.length > 0)
            ? input.stunServers
            : (this.opts.getStunServers?.() ?? []);
        const pc = new ndc.PeerConnection(`zr-direct-${sessionId.slice(0, 8)}`, { iceServers });
        const session = {
            sessionId,
            deviceId: input.deviceId || 'direct',
            ...(typeof input.authCookie === 'string' && input.authCookie !== '' ? { authCookie: input.authCookie } : {}),
            pc,
            dc: null,
            wsSockets: new Map(),
        };
        this.#sessions.set(sessionId, session);
        const localCandidates = [];
        let answerSdp = null;
        let answerType = 'answer';
        let gathered = false;
        const gatherPromise = new Promise((resolve) => {
            let settled = false;
            const done = () => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(done, this.opts.gatherTimeoutMs ?? 500);
            if (typeof timer.unref === 'function')
                timer.unref();
            pc.onLocalDescription((sdp, type) => {
                try {
                    answerSdp = sdp;
                    answerType = type || 'answer';
                    if (gathered)
                        done();
                }
                catch { /* ignore */ }
            });
            pc.onLocalCandidate((candidate, mid) => {
                try {
                    localCandidates.push({ candidate, mid });
                }
                catch { /* ignore */ }
            });
            pc.onGatheringStateChange((state) => {
                try {
                    if (state === 'complete') {
                        gathered = true;
                        if (answerSdp !== null)
                            done();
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
    #closeSession(sessionId) {
        const s = this.#sessions.get(sessionId);
        if (!s)
            return;
        this.#sessions.delete(sessionId);
        for (const sock of s.wsSockets.values()) {
            try {
                sock.destroy();
            }
            catch { /* ignore */ }
        }
        s.wsSockets.clear();
        try {
            s.dc?.close();
        }
        catch { /* ignore */ }
        try {
            s.pc.close();
        }
        catch { /* ignore */ }
    }
    #sendJson(dc, obj) {
        try {
            if (dc.isOpen())
                dc.sendMessage(JSON.stringify(obj));
        }
        catch { /* ignore when channel closed */ }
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
            this.#sendJson(dc, { t: 'pong', ts: msg['ts'] ?? Date.now() });
            return;
        }
        if (t === 'req') {
            const id = String(msg['id'] ?? '');
            const reqPath = String(msg['path'] ?? '/');
            const method = String(msg['method'] ?? 'GET').toUpperCase();
            if (!id)
                return;
            if (isHostedForbiddenPath(reqPath)) {
                this.#blockedRequests += 1;
                const forbidden = Buffer.from(JSON.stringify({ ok: false, reason: 'hosted-forbidden' }), 'utf8');
                this.#sendJson(dc, {
                    t: 'res',
                    id,
                    status: 403,
                    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
                });
                this.#sendJson(dc, { t: 'resChunk', id, dataB64: forbidden.toString('base64') });
                this.#sendJson(dc, { t: 'resEnd', id });
                return;
            }
            const targetPort = this.opts.getTargetPort();
            if (targetPort === null || !Number.isInteger(targetPort) || targetPort < 1) {
                this.#sendJson(dc, { t: 'res', id, status: 502, headers: { 'content-type': 'text/plain' } });
                this.#sendJson(dc, { t: 'resEnd', id });
                return;
            }
            this.#directRequests += 1;
            const inHeaders = (msg['headers'] && typeof msg['headers'] === 'object') ? msg['headers'] : {};
            const cleanHeaders = {
                host: `127.0.0.1:${targetPort}`,
                'x-zen-remote-via': 'gateway',
                'x-zen-remote-role': 'web',
                'x-zen-remote-device': session.deviceId,
            };
            for (const [k, v] of Object.entries(inHeaders)) {
                const lk = k.toLowerCase();
                if (lk === 'host' || lk === 'connection' || lk.startsWith(':') || lk.startsWith('x-zen-remote-'))
                    continue;
                if (typeof v === 'string')
                    cleanHeaders[k] = v;
            }
            if (session.authCookie && !Object.keys(cleanHeaders).some((k) => k.toLowerCase() === 'cookie')) {
                cleanHeaders['cookie'] = session.authCookie;
            }
            const reqBody = typeof msg['bodyB64'] === 'string' && msg['bodyB64'].length > 0
                ? Buffer.from(msg['bodyB64'], 'base64')
                : null;
            if (reqBody !== null)
                cleanHeaders['content-length'] = String(reqBody.length);
            const proxyReq = http.request({
                host: '127.0.0.1',
                port: targetPort,
                method,
                path: reqPath,
                headers: cleanHeaders,
            }, (proxyRes) => {
                const outHeaders = {};
                for (const [hk, hv] of Object.entries(proxyRes.headers)) {
                    if (typeof hv === 'string')
                        outHeaders[hk] = hv;
                    else if (Array.isArray(hv))
                        outHeaders[hk] = hv.join(', ');
                }
                this.#sendJson(dc, { t: 'res', id, status: proxyRes.statusCode ?? 502, headers: outHeaders });
                proxyRes.on('data', (chunk) => {
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    for (let off = 0; off < buf.length; off += MAX_CHUNK_BYTES) {
                        const slice = buf.subarray(off, off + MAX_CHUNK_BYTES);
                        this.#sendJson(dc, { t: 'resChunk', id, dataB64: slice.toString('base64') });
                    }
                });
                proxyRes.on('end', () => this.#sendJson(dc, { t: 'resEnd', id }));
                proxyRes.on('error', () => this.#sendJson(dc, { t: 'resEnd', id, error: 'upstream-error' }));
            });
            proxyReq.on('error', () => {
                this.#sendJson(dc, { t: 'res', id, status: 502, headers: { 'content-type': 'text/plain' } });
                this.#sendJson(dc, { t: 'resEnd', id });
            });
            if (reqBody !== null)
                proxyReq.end(reqBody);
            else
                proxyReq.end();
            return;
        }
        if (t === 'wsOpen') {
            const id = String(msg['id'] ?? '');
            const reqPath = String(msg['path'] ?? '/');
            if (!id)
                return;
            if (isHostedForbiddenPath(reqPath)) {
                this.#blockedRequests += 1;
                this.#sendJson(dc, { t: 'wsClose', id, code: 4403, reason: 'hosted-forbidden' });
                return;
            }
            const targetPort = this.opts.getTargetPort();
            if (targetPort === null || !Number.isInteger(targetPort) || targetPort < 1) {
                this.#sendJson(dc, { t: 'wsClose', id, code: 1011, reason: 'upstream-unavailable' });
                return;
            }
            this.#wsOpened += 1;
            const sock = net.connect(targetPort, '127.0.0.1');
            session.wsSockets.set(id, sock);
            let handshakeDone = false;
            let rxBuf = Buffer.alloc(0);
            const wsKey = randomBytes(16).toString('base64');
            sock.once('connect', () => {
                const cookieLine = session.authCookie ? `Cookie: ${session.authCookie}\r\n` : '';
                const rawReq = `GET ${reqPath} HTTP/1.1\r\n` +
                    `Host: 127.0.0.1:${targetPort}\r\n` +
                    `Upgrade: websocket\r\n` +
                    `Connection: Upgrade\r\n` +
                    `Sec-WebSocket-Key: ${wsKey}\r\n` +
                    `Sec-WebSocket-Version: 13\r\n` +
                    `x-zen-remote-via: gateway\r\n` +
                    `x-zen-remote-role: web\r\n` +
                    cookieLine +
                    `x-zen-remote-device: ${session.deviceId}\r\n\r\n`;
                sock.write(rawReq);
            });
            sock.on('data', (chunk) => {
                const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                rxBuf = Buffer.concat([rxBuf, b]);
                if (!handshakeDone) {
                    const endIdx = rxBuf.indexOf('\r\n\r\n');
                    if (endIdx < 0)
                        return;
                    const headStr = rxBuf.subarray(0, endIdx).toString('utf8');
                    rxBuf = rxBuf.subarray(endIdx + 4);
                    if (!/^HTTP\/1\.[01]\s+101\s/i.test(headStr)) {
                        session.wsSockets.delete(id);
                        sock.destroy();
                        this.#sendJson(dc, { t: 'wsClose', id, code: 1008, reason: 'upgrade-failed' });
                        return;
                    }
                    handshakeDone = true;
                    this.#sendJson(dc, { t: 'wsOpenAck', id });
                }
                const parsed = parseWsServerFrames(rxBuf);
                rxBuf = parsed.rest;
                for (const f of parsed.frames) {
                    if (f.opcode === 0x8) {
                        this.#sendJson(dc, { t: 'wsClose', id, code: 1000, reason: '' });
                        session.wsSockets.delete(id);
                        sock.destroy();
                        return;
                    }
                    if (f.opcode === 0x9) {
                        sock.write(encodeWsClientFrame(f.payload, 0x0a));
                        continue;
                    }
                    if (f.opcode === 0x1 || f.opcode === 0x2) {
                        this.#sendJson(dc, { t: 'wsFrame', id, dataB64: f.payload.toString('base64'), binary: f.opcode === 0x2 });
                    }
                }
            });
            sock.on('close', () => {
                session.wsSockets.delete(id);
                this.#sendJson(dc, { t: 'wsClose', id, code: 1000, reason: '' });
            });
            sock.on('error', () => {
                session.wsSockets.delete(id);
                this.#sendJson(dc, { t: 'wsClose', id, code: 1011, reason: 'upstream-error' });
            });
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
        if (t === 'wsClose') {
            const id = String(msg['id'] ?? '');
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