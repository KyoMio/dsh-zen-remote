import { createHmac } from 'node:crypto';
import net from 'node:net';
import { HOSTED_CREDIT_THRESHOLD_RATIO, HOSTED_DEFAULT_WINDOW_BYTES, HOSTED_MAX_CONNS_PER_DEVICE, HOSTED_MAX_PAYLOAD_BYTES, HOSTED_MAX_WINDOW_BYTES, HostedFrameType, decodeHostedFrame, encodeHostedFrame, isHostedRelayId, parseOpenPayload, } from './protocol.js';
export class HostedSpliceClient {
    opts;
    #streams = new Map();
    #maxStreams;
    #initialWindowBytes;
    constructor(opts) {
        this.opts = opts;
        this.#maxStreams = Math.max(1, opts.maxStreams ?? HOSTED_MAX_CONNS_PER_DEVICE);
        this.#initialWindowBytes = Math.min(HOSTED_MAX_WINDOW_BYTES, Math.max(HOSTED_DEFAULT_WINDOW_BYTES, opts.initialWindowBytes ?? HOSTED_DEFAULT_WINDOW_BYTES));
    }
    get activeStreamCount() {
        return this.#streams.size;
    }
    handleFrame(raw) {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        const frame = decodeHostedFrame(buf);
        if (frame === null)
            return false;
        if (frame.type === HostedFrameType.OPEN) {
            this.#handleOpen(frame.connHash, frame.streamSeq, frame.payload);
            return true;
        }
        const stream = this.#streams.get(frame.connHash);
        if (stream === undefined || stream.closed)
            return true;
        if (frame.type === HostedFrameType.DATA) {
            if (!stream.connected) {
                stream.pendingIn.push(Buffer.from(frame.payload));
            }
            else {
                this.#writeToLoopback(stream, frame.payload);
            }
            return true;
        }
        if (frame.type === HostedFrameType.CREDIT) {
            stream.sendCredit = Math.min(HOSTED_MAX_WINDOW_BYTES, stream.sendCredit + frame.streamSeq);
            this.#flushOut(stream);
            return true;
        }
        if (frame.type === HostedFrameType.FIN) {
            stream.remoteEnded = true;
            if (stream.connected)
                stream.socket.end();
            if (stream.localEnded && stream.pendingOut.length === 0) {
                this.#cleanupStream(stream, false);
            }
            return true;
        }
        if (frame.type === HostedFrameType.RST) {
            this.#cleanupStream(stream, false);
            return true;
        }
        return true;
    }
    reset() {
        for (const stream of [...this.#streams.values()]) {
            this.#cleanupStream(stream, true);
        }
    }
    #sendRst(connHash) {
        this.opts.sendFrame(encodeHostedFrame(HostedFrameType.RST, connHash, 0));
    }
    #cleanupStream(stream, notifyRemote) {
        if (stream.closed)
            return;
        stream.closed = true;
        this.#streams.delete(stream.connHash);
        if (notifyRemote)
            this.#sendRst(stream.connHash);
        if (!stream.socket.destroyed)
            stream.socket.destroy();
    }
    #writeToLoopback(stream, chunk) {
        if (chunk.length === 0 || stream.closed || stream.socket.destroyed)
            return;
        const ok = stream.socket.write(chunk);
        stream.unackedRecv += chunk.length;
        if (ok && stream.unackedRecv >= Math.floor(stream.recvWindow * HOSTED_CREDIT_THRESHOLD_RATIO)) {
            this.#emitCredit(stream);
        }
    }
    #emitCredit(stream) {
        if (stream.closed || stream.unackedRecv <= 0)
            return;
        const delta = stream.unackedRecv;
        stream.unackedRecv = 0;
        this.opts.sendFrame(encodeHostedFrame(HostedFrameType.CREDIT, stream.connHash, delta));
    }
    #flushOut(stream) {
        if (stream.closed || !stream.connected)
            return;
        while (stream.pendingOut.length > 0 && stream.sendCredit > 0) {
            const head = stream.pendingOut[0];
            const allow = Math.min(head.length, HOSTED_MAX_PAYLOAD_BYTES, stream.sendCredit);
            if (allow <= 0)
                break;
            const slice = head.subarray(0, allow);
            if (allow === head.length)
                stream.pendingOut.shift();
            else
                stream.pendingOut[0] = head.subarray(allow);
            stream.sendCredit -= slice.length;
            const frame = encodeHostedFrame(HostedFrameType.DATA, stream.connHash, stream.seq++, slice);
            if (!this.opts.sendFrame(frame)) {
                this.#cleanupStream(stream, false);
                return;
            }
        }
        if (!stream.socket.destroyed) {
            if (stream.pendingOut.length === 0 && stream.sendCredit > 0)
                stream.socket.resume();
            else if (stream.sendCredit <= 0)
                stream.socket.pause();
        }
        if (stream.localEnded && stream.pendingOut.length === 0 && !stream.closed) {
            this.opts.sendFrame(encodeHostedFrame(HostedFrameType.FIN, stream.connHash, stream.seq++));
            if (stream.remoteEnded)
                this.#cleanupStream(stream, false);
        }
    }
    #handleOpen(connHash, initialSendCredit, payload) {
        if (this.#streams.has(connHash) || this.#streams.size >= this.#maxStreams) {
            this.#sendRst(connHash);
            return;
        }
        const parsed = parseOpenPayload(payload);
        const port = this.opts.getHostedPort();
        const secret = this.opts.getHostedSecret();
        if (parsed === null || port === null || !Number.isInteger(port) || port < 1 || secret === '') {
            this.#sendRst(connHash);
            return;
        }
        const { meta, initialBytes } = parsed;
        const socket = net.connect(port, '127.0.0.1');
        socket.setNoDelay(true);
        const stream = {
            connHash,
            socket,
            connected: false,
            pendingIn: initialBytes.length > 0 ? [Buffer.from(initialBytes)] : [],
            pendingOut: [],
            sendCredit: initialSendCredit >= HOSTED_DEFAULT_WINDOW_BYTES
                ? Math.min(HOSTED_MAX_WINDOW_BYTES, initialSendCredit)
                : this.#initialWindowBytes,
            recvWindow: this.#initialWindowBytes,
            unackedRecv: 0,
            seq: 1,
            remoteEnded: false,
            localEnded: false,
            closed: false,
        };
        this.#streams.set(connHash, stream);
        const connectTimer = setTimeout(() => {
            if (!stream.connected && !stream.closed) {
                this.opts.onLog?.(`hosted splice loopback connect timeout (${connHash})`);
                this.#cleanupStream(stream, true);
            }
        }, 10_000);
        if (typeof connectTimer.unref === 'function')
            connectTimer.unref();
        const clearConnectTimer = () => clearTimeout(connectTimer);
        socket.setTimeout(5 * 60_000, () => {
            if (!stream.closed) {
                this.opts.onLog?.(`hosted splice loopback idle timeout (${connHash})`);
                this.#cleanupStream(stream, true);
            }
        });
        socket.once('connect', () => {
            clearConnectTimer();
            if (stream.closed) {
                socket.destroy();
                return;
            }
            const prefaceTag = meta.transport === 'plain-http' ? 'ZRH1P' : 'ZRH1';
            const ingressToken = meta.ingressRelayId && isHostedRelayId(meta.ingressRelayId) ? meta.ingressRelayId : '-';
            const homeToken = meta.homeRelayId && isHostedRelayId(meta.homeRelayId) ? meta.homeRelayId : '-';
            const hasRelayPath = ingressToken !== '-' || homeToken !== '-';
            const signed = hasRelayPath
                ? `${meta.routeId}|${meta.generation}|${meta.clientIp}|${ingressToken}|${homeToken}`
                : `${meta.routeId}|${meta.generation}|${meta.clientIp}`;
            const sig = createHmac('sha256', secret).update(signed).digest('hex');
            const preface = hasRelayPath
                ? `${prefaceTag} ${meta.routeId} ${meta.generation} ${meta.clientIp} ${ingressToken} ${homeToken} ${sig}\n`
                : `${prefaceTag} ${meta.routeId} ${meta.generation} ${meta.clientIp} ${sig}\n`;
            socket.write(preface);
            stream.connected = true;
            if (!this.opts.sendFrame(encodeHostedFrame(HostedFrameType.OPEN_OK, connHash, stream.recvWindow))) {
                this.#cleanupStream(stream, false);
                return;
            }
            while (stream.pendingIn.length > 0 && !stream.closed) {
                const queued = stream.pendingIn.shift();
                this.#writeToLoopback(stream, queued);
            }
            if (stream.remoteEnded && !stream.closed)
                socket.end();
        });
        socket.on('data', (chunk) => {
            if (stream.closed)
                return;
            stream.pendingOut.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            this.#flushOut(stream);
        });
        socket.on('drain', () => {
            this.#emitCredit(stream);
        });
        socket.on('end', () => {
            stream.localEnded = true;
            this.#flushOut(stream);
        });
        socket.on('error', (err) => {
            clearConnectTimer();
            this.opts.onLog?.(`hosted splice loopback error (${connHash}): ${err.message}`);
            this.#cleanupStream(stream, true);
        });
        socket.on('close', () => {
            clearConnectTimer();
            this.#cleanupStream(stream, !stream.remoteEnded && !stream.localEnded);
        });
    }
}
//# sourceMappingURL=splice-client.js.map