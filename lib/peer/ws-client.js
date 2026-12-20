/**
 * 零依赖 RFC6455 WebSocket 客户端（PG-8）。基于 `node:http` / `node:https`
 * 的 `upgrade` 事件实现，只支持 engine 需要的最小面：
 *
 *   - 连接 `ws://` 与 `wss://` URL（Basic 路径 + 可选额外请求头）；
 *   - 发送文本与二进制帧（客户端帧必须掩码）；
 *   - 接收文本 / 二进制 / ping / close（含分片重组；服务端帧不掩码）；
 *   - 干净关闭（发 close 帧后等对端，超时强拆）。
 *
 * 为什么不用 `globalThis.WebSocket`（Node ≥21 自带）：它走 Node 的 undici
 * 全局 dispatcher，会被系统的 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量劫持——
 * peer 网关是局域网/自建地址，绝不该被代理；undici 代理失败还会把报错
 * 归结成玄学 `TypeError: fetch failed`。也不引第三方 `ws`（根包零依赖纪律）。
 * 这里 17p 量级的实现换来「任何 Node 18+、任何代理环境」下的确定性。
 */
import http from 'node:http';
import https from 'node:https';
import { createHash, randomBytes, randomFillSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const CONTROL_RESERVE_BYTES = 64 * 1024;
const DEFAULT_PING_INTERVAL_MS = 10_000;
const DEFAULT_PONG_TIMEOUT_MS = 15_000;
const MASK_POOL_SIZE = 4096;
const maskPool = Buffer.allocUnsafe(MASK_POOL_SIZE);
let maskOffset = MASK_POOL_SIZE;
function nextMaskBytes() {
    if (maskOffset + 4 > MASK_POOL_SIZE) {
        randomFillSync(maskPool);
        maskOffset = 0;
    }
    const m0 = maskPool[maskOffset];
    const m1 = maskPool[maskOffset + 1];
    const m2 = maskPool[maskOffset + 2];
    const m3 = maskPool[maskOffset + 3];
    maskOffset += 4;
    return [m0, m1, m2, m3];
}
function encodeClientFrame(opcode, payload) {
    const len = payload.byteLength;
    const hdrLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
    const out = Buffer.allocUnsafe(hdrLen + 4 + len);
    out[0] = 0x80 | opcode;
    if (len < 126) {
        out[1] = 0x80 | len;
    }
    else if (len < 65536) {
        out[1] = 0x80 | 126;
        out.writeUInt16BE(len, 2);
    }
    else {
        out[1] = 0x80 | 127;
        out.writeBigUInt64BE(BigInt(len), 2);
    }
    const [m0, m1, m2, m3] = nextMaskBytes();
    out[hdrLen] = m0;
    out[hdrLen + 1] = m1;
    out[hdrLen + 2] = m2;
    out[hdrLen + 3] = m3;
    const bodyStart = hdrLen + 4;
    const src = Buffer.isBuffer(payload) ? payload : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
    const mask32 = (m0 | (m1 << 8) | (m2 << 16) | (m3 << 24)) | 0;
    let i = 0;
    const alignedEnd = len & ~3;
    while (i < alignedEnd) {
        const val = src[i] | (src[i + 1] << 8) | (src[i + 2] << 16) | (src[i + 3] << 24);
        const x = val ^ mask32;
        out[bodyStart + i] = x & 0xff;
        out[bodyStart + i + 1] = (x >>> 8) & 0xff;
        out[bodyStart + i + 2] = (x >>> 16) & 0xff;
        out[bodyStart + i + 3] = (x >>> 24) & 0xff;
        i += 4;
    }
    const maskBytes = [m0, m1, m2, m3];
    for (; i < len; i++) {
        out[bodyStart + i] = src[i] ^ maskBytes[i & 3];
    }
    return out;
}
export class WsClient extends EventEmitter {
    url;
    state = 'connecting';
    socket = null;
    parseBuf = Buffer.alloc(0);
    fragments = [];
    fragmentOpcode = 0;
    closeSent = false;
    gotClose = false;
    closeTimer = null;
    request = null;
    handshakeTimer = null;
    pingIntervalMs;
    pongTimeoutMs;
    maxPendingBytes;
    lastActivityAt = 0;
    pingSentAt = null;
    pingTimer = null;
    pongTimer = null;
    constructor(url, headers = {}, options = {}) {
        super();
        this.url = url;
        const parsed = new URL(url);
        const secure = parsed.protocol === 'wss:';
        if (parsed.protocol !== 'ws:' && !secure)
            throw new TypeError(`ws client: unsupported protocol ${parsed.protocol}`);
        const port = parsed.port !== '' ? Number(parsed.port) : secure ? 443 : 80;
        if (!Number.isInteger(port) || port < 1 || port > 65535)
            throw new TypeError(`ws client: bad port ${parsed.port}`);
        const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000;
        if (!Number.isInteger(handshakeTimeoutMs) || handshakeTimeoutMs < 1 || handshakeTimeoutMs > 2_147_483_647) {
            throw new TypeError('ws client: invalid handshakeTimeoutMs');
        }
        const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
        if (!Number.isInteger(pingIntervalMs) || pingIntervalMs < 0 || pingIntervalMs > 2_147_483_647) {
            throw new TypeError('ws client: invalid pingIntervalMs');
        }
        const pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
        if (!Number.isInteger(pongTimeoutMs) || pongTimeoutMs < 1 || pongTimeoutMs > 2_147_483_647) {
            throw new TypeError('ws client: invalid pongTimeoutMs');
        }
        this.pingIntervalMs = pingIntervalMs;
        this.pongTimeoutMs = pongTimeoutMs;
        const maxPendingBytes = options.maxPendingBytes ?? MAX_PENDING_BYTES;
        if (!Number.isSafeInteger(maxPendingBytes) || maxPendingBytes < CONTROL_RESERVE_BYTES * 2) {
            throw new TypeError('ws client: invalid maxPendingBytes');
        }
        this.maxPendingBytes = maxPendingBytes;
        const key = randomBytes(16).toString('base64');
        const req = this.request = (secure ? https : http).request({
            host: parsed.hostname,
            port,
            path: `${parsed.pathname}${parsed.search}`,
            headers: {
                host: `${parsed.hostname}:${port}`,
                upgrade: 'websocket',
                connection: 'Upgrade',
                'sec-websocket-key': key,
                'sec-websocket-version': '13',
                ...headers,
            },
            ...(secure ? { rejectUnauthorized: true } : {}),
        });
        // Wall-clock deadline includes DNS/TCP/TLS, not only socket inactivity.
        this.handshakeTimer = setTimeout(() => this.fail(new Error('ws client: handshake timeout')), handshakeTimeoutMs);
        this.handshakeTimer.unref?.();
        req.on('upgrade', (res, socket, head) => {
            if (this.state !== 'connecting') {
                socket.destroy();
                return;
            }
            this.clearHandshake();
            const expect = createHash('sha1').update(`${key}${WS_MAGIC_GUID}`).digest('base64');
            if (res.headers.upgrade?.toLowerCase() !== 'websocket' || res.headers['sec-websocket-accept'] !== expect) {
                socket.destroy();
                this.fail(new Error('ws client: invalid upgrade response'));
                return;
            }
            this.socket = socket;
            const netSocket = socket;
            netSocket.setKeepAlive?.(true, 10_000);
            netSocket.setNoDelay?.(true);
            socket.on('data', (chunk) => this.onData(chunk));
            socket.on('error', (err) => this.fail(err));
            socket.on('close', () => this.onSocketClosed());
            this.state = 'open';
            this.lastActivityAt = performance.now();
            if (head.length > 0)
                this.onData(head);
            if (this.state === 'open') {
                this.startKeepalive();
                this.emit('open');
            }
        });
        req.on('response', (res) => {
            // 非 101：网关（或反代）拒绝升级——读完错误体让 socket 收尾。
            res.resume();
            this.fail(new Error(`ws client: upgrade refused with status ${res.statusCode ?? '?'}`));
        });
        req.on('error', (err) => this.fail(err));
        req.end();
    }
    send(data, control = false) {
        if (this.state !== 'open' || this.socket === null)
            throw new Error('ws client: not open');
        const text = typeof data === 'string';
        const length = text ? Buffer.byteLength(data, 'utf8') : data.byteLength;
        const framedLength = length + (length < 126 ? 6 : length < 65536 ? 8 : 14);
        const maxPending = this.maxPendingBytes ?? MAX_PENDING_BYTES;
        const reserve = maxPending > MAX_PENDING_BYTES ? 256 * 1024 : CONTROL_RESERVE_BYTES;
        const limit = text || control ? maxPending : maxPending - reserve;
        // Reject BEFORE write: a false socket.write already accepted its bytes.
        // ARQ retries rejected binary frames; its cancellation/ACKs retain a reserve.
        if (this.socket.writableLength + framedLength > limit) {
            throw Object.assign(new Error('ws client: send buffer full'), { code: 'ERR_PEER_BACKPRESSURE' });
        }
        this.socket.write(encodeClientFrame(text ? 0x1 : 0x2, text ? Buffer.from(data, 'utf8') : data));
    }
    get localAddress() {
        return this.socket?.localAddress;
    }
    abandon() {
        this.finish(1006, '');
    }
    /** 发起关闭握手；对端 1000ms 内不回应即强拆。幂等。 */
    close(code = 1000, reason = '') {
        if (this.state === 'closed')
            return;
        if (this.state === 'connecting') {
            this.finish(code, reason);
            return;
        }
        if (!this.closeSent) {
            this.closeSent = true;
            const body = Buffer.alloc(2 + Buffer.byteLength(reason, 'utf8'));
            body.writeUInt16BE(code, 0);
            body.write(reason, 2, 'utf8');
            try {
                this.socket?.write(encodeClientFrame(0x8, body));
            }
            catch { }
        }
        if (this.closeTimer === null) {
            this.closeTimer = setTimeout(() => {
                try {
                    this.socket?.destroy();
                }
                catch { }
            }, 1000);
            this.closeTimer.unref?.();
        }
    }
    onData(chunk) {
        const buf = this.parseBuf.length === 0 ? chunk : Buffer.concat([this.parseBuf, chunk]);
        let pos = 0;
        for (;;) {
            const avail = buf.length - pos;
            if (avail < 2)
                break;
            const fin = (buf[pos] & 0x80) !== 0;
            const opcode = buf[pos] & 0x0f;
            const masked = (buf[pos + 1] & 0x80) !== 0;
            let len = buf[pos + 1] & 0x7f;
            let offset = 2;
            if (len === 126) {
                if (avail < 4)
                    break;
                len = buf.readUInt16BE(pos + 2);
                offset = 4;
            }
            else if (len === 127) {
                if (avail < 10)
                    break;
                const big = buf.readBigUInt64BE(pos + 2);
                if (big > BigInt(64 * 1024 * 1024)) {
                    this.parseBuf = Buffer.alloc(0);
                    this.fail(new Error('ws client: frame exceeds 64MiB'));
                    return;
                }
                len = Number(big);
                offset = 10;
            }
            const maskLen = masked ? 4 : 0;
            if (avail < offset + maskLen + len)
                break;
            const payload = Buffer.from(buf.subarray(pos + offset + maskLen, pos + offset + maskLen + len));
            if (masked) {
                const maskKey = buf.subarray(pos + offset, pos + offset + 4);
                for (let i = 0; i < payload.length; i++)
                    payload[i] ^= maskKey[i & 3];
            }
            pos += offset + maskLen + len;
            this.onFrame(fin, opcode, payload);
            if (this.state === 'closed') {
                this.parseBuf = Buffer.alloc(0);
                return;
            }
        }
        this.parseBuf = pos >= buf.length ? Buffer.alloc(0) : buf.subarray(pos);
    }
    onFrame(fin, opcode, payload) {
        if (opcode === 0x8) {
            const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
            const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
            this.gotClose = true;
            if (!this.closeSent) {
                this.closeSent = true;
                try {
                    this.socket?.write(encodeClientFrame(0x8, Buffer.alloc(0)));
                }
                catch { }
            }
            this.finish(code, reason);
            return;
        }
        if (opcode === 0x9) {
            this.touchActivity();
            // ping → pong（回显载荷）。
            try {
                this.socket?.write(encodeClientFrame(0xa, payload));
            }
            catch { /* dying */ }
            return;
        }
        if (opcode === 0xa) {
            this.touchActivity();
            if (this.pingSentAt !== null) {
                const rttMs = Math.max(0, performance.now() - this.pingSentAt);
                this.pingSentAt = null;
                this.emit('pong', rttMs);
            }
            return;
        }
        if (opcode === 0x1 || opcode === 0x2) {
            this.touchActivity();
            if (fin) {
                this.deliver(opcode, payload);
                return;
            }
            this.fragmentOpcode = opcode;
            this.fragments = [payload];
            return;
        }
        if (opcode === 0x0) {
            this.touchActivity();
            this.fragments.push(payload);
            if (fin) {
                const whole = Buffer.concat(this.fragments);
                const kind = this.fragmentOpcode;
                this.fragments = [];
                this.fragmentOpcode = 0;
                this.deliver(kind, whole);
            }
        }
    }
    deliver(opcode, payload) {
        if (this.state !== 'open')
            return;
        this.emit('message', payload, opcode === 0x2);
    }
    onSocketClosed() {
        if (this.state === 'closed')
            return;
        this.finish(this.gotClose ? 1000 : 1006, '');
    }
    fail(err) {
        if (this.state === 'closed')
            return;
        this.emit('error', err);
        try {
            this.socket?.destroy();
        }
        catch { }
        this.finish(1006, '');
    }
    clearHandshake() {
        if (this.handshakeTimer !== null)
            clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
        this.request = null;
    }
    startKeepalive() {
        if (this.pingIntervalMs === 0 || this.state !== 'open')
            return;
        this.pingTimer = setInterval(() => this.tickKeepalive(), this.pingIntervalMs);
        this.pingTimer.unref?.();
    }
    tickKeepalive() {
        if (this.state !== 'open' || this.socket === null)
            return;
        const elapsed = performance.now() - this.lastActivityAt;
        const deadlineMs = this.pingIntervalMs + this.pongTimeoutMs;
        if (elapsed > deadlineMs) {
            this.emit('stall', elapsed);
            this.fail(new Error('ws client: keepalive pong timeout'));
            return;
        }
        try {
            this.socket.write(encodeClientFrame(0x9, Buffer.alloc(0)));
            if (this.pingSentAt === null)
                this.pingSentAt = performance.now();
        }
        catch {
        }
        if (this.pongTimer === null && this.state === 'open') {
            const waitMs = Math.max(1, deadlineMs - elapsed + 5);
            this.pongTimer = setTimeout(() => {
                this.pongTimer = null;
                if (this.state !== 'open')
                    return;
                const idleMs = performance.now() - this.lastActivityAt;
                if (idleMs > this.pingIntervalMs + this.pongTimeoutMs) {
                    this.emit('stall', idleMs);
                    this.fail(new Error('ws client: keepalive pong timeout'));
                }
            }, waitMs);
            this.pongTimer.unref?.();
        }
    }
    touchActivity() {
        this.lastActivityAt = performance.now();
        if (this.pongTimer !== null) {
            clearTimeout(this.pongTimer);
            this.pongTimer = null;
        }
    }
    clearKeepalive() {
        this.pingSentAt = null;
        if (this.pingTimer !== null) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }
        if (this.pongTimer !== null) {
            clearTimeout(this.pongTimer);
            this.pongTimer = null;
        }
    }
    finish(code, reason) {
        if (this.state === 'closed')
            return;
        this.state = 'closed';
        this.clearKeepalive();
        this.request?.destroy();
        this.clearHandshake();
        if (this.closeTimer !== null) {
            clearTimeout(this.closeTimer);
            this.closeTimer = null;
        }
        try {
            this.socket?.destroy();
        }
        catch { }
        this.socket = null;
        this.emit('close', code, reason);
    }
}
//# sourceMappingURL=ws-client.js.map