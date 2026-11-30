import { randomBytes } from 'node:crypto';
import { signRelayEdgeProof } from './crypto.js';
import { decodeFrameHeader, PeerFrameType } from './wire.js';
import { WsClient } from './ws-client.js';
const FAST_PROBE_MS = 1500;
const IDLE_PROBE_MS = 5 * 60_000;
const ACTIVE_PROBE_WINDOW_MS = 30_000;
const OVERLAP_MS = 10_000;
function endpoint(value) {
    const row = value;
    if (typeof row?.origin !== 'string' || typeof row.relayId !== 'string' ||
        !/^[a-z0-9][a-z0-9-]{0,47}$/.test(row.relayId))
        return null;
    try {
        const url = new URL(row.origin);
        const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
        if (url.origin !== row.origin || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')))
            return null;
    }
    catch {
        return null;
    }
    return { relayId: row.relayId, origin: row.origin };
}
function residence(value) {
    const row = value;
    if (typeof row?.relayId !== 'string' || typeof row.nodeId !== 'string' || !/^[a-f0-9]{8}$/.test(row.nodeId) ||
        typeof row.generation !== 'number' || !Number.isSafeInteger(row.generation) ||
        typeof row.expiresAt !== 'number' || !Number.isSafeInteger(row.expiresAt))
        return null;
    return { relayId: row.relayId, nodeId: row.nodeId, generation: row.generation, expiresAt: row.expiresAt };
}
export class PeerEdgeRelay {
    opts;
    #tickets = new Map();
    #senders = new Map();
    #dialing = new Map();
    #retiring = new Map();
    #routes = new Map();
    #blocked = new Map();
    #catalog = new Map();
    #receiver = null;
    #candidate = null;
    #probe = null;
    #timer = null;
    #probePeriod = 0;
    #fastUntil = 0;
    #recoveryUntil = 0;
    #receivedCatalog = false;
    #observations = [];
    #epoch = 0;
    constructor(opts) {
        this.opts = opts;
    }
    get relayId() { return this.#receiver?.relayId ?? null; }
    get generation() { return this.#receiver?.generation; }
    get stunRoute() { return this.#receiver; }
    get probes() { return this.#observations; }
    handle(message) {
        if (message['type'] === 'relay-catalog') {
            const relays = Array.isArray(message['relays']) ? message['relays'].slice(0, 32) : [];
            this.#catalog = new Map(relays.map(endpoint).flatMap((edge) => edge === null ? [] : [[edge.relayId, edge]]));
            const seen = new Set();
            const rows = Array.isArray(message['residences']) ? message['residences'] : [];
            for (const raw of rows) {
                const route = residence(raw);
                if (route === null || route.nodeId === this.opts.identity.nodeId)
                    continue;
                seen.add(route.nodeId);
                this.#setRoute(route);
            }
            for (const id of this.#routes.keys())
                if (!seen.has(id))
                    this.removePeer(id);
            if (!this.#receivedCatalog)
                this.#recoveryUntil = Date.now() + ACTIVE_PROBE_WINDOW_MS;
            this.#receivedCatalog = true;
            this.#measure();
            this.#scheduleProbe();
            return true;
        }
        if (message['type'] === 'relay-residence') {
            const nodeId = message['nodeId'];
            if (typeof nodeId !== 'string' || nodeId === this.opts.identity.nodeId)
                return true;
            if (message['residence'] === null)
                this.removePeer(nodeId);
            else {
                const route = residence(message['residence']);
                if (route?.nodeId === nodeId)
                    this.#setRoute(route);
            }
            return true;
        }
        if (message['type'] === 'relay-ticket') {
            const requestId = message['requestId'];
            const ticket = message['ticket'];
            if (typeof requestId === 'string')
                this.#tickets.get(requestId)?.(typeof ticket === 'string' ? ticket : null);
            return true;
        }
        return false;
    }
    #setRoute(route) {
        const old = this.#routes.get(route.nodeId);
        if (old !== undefined && old.generation > route.generation)
            return;
        this.#routes.set(route.nodeId, route);
        if (old?.generation === route.generation)
            return;
        this.#blocked.delete(route.nodeId);
        this.opts.routeChanged(route.nodeId);
    }
    removePeer(nodeId) {
        this.#blocked.delete(nodeId);
        if (this.#routes.delete(nodeId))
            this.opts.routeChanged(nodeId);
    }
    refresh() {
        this.opts.control({ type: 'relay-catalog' });
    }
    #scheduleProbe() {
        if (!this.#receivedCatalog)
            return;
        const now = Date.now();
        const recovering = this.#receiver === null && now < this.#recoveryUntil;
        const period = now < this.#fastUntil || recovering || this.#candidate !== null ? FAST_PROBE_MS : IDLE_PROBE_MS;
        if (this.#timer !== null && this.#probePeriod === period)
            return;
        if (this.#timer !== null)
            clearTimeout(this.#timer);
        this.#probePeriod = period;
        this.#timer = setTimeout(() => {
            this.#timer = null;
            this.refresh();
            this.#scheduleProbe();
        }, period);
        this.#timer.unref();
    }
    #activity() {
        this.#fastUntil = Date.now() + ACTIVE_PROBE_WINDOW_MS;
        this.#scheduleProbe();
    }
    trySend(bytes) {
        if (!this.#receivedCatalog)
            return false;
        const hdr = decodeFrameHeader(bytes);
        if (hdr === null)
            return false;
        if (hdr.frameType === PeerFrameType.DATA)
            this.#activity();
        const route = this.#routes.get(hdr.dstNodeId);
        if (route === undefined || route.expiresAt <= Date.now())
            return false;
        const blocked = this.#blocked.get(hdr.dstNodeId);
        if (blocked?.generation === route.generation && blocked.until > Date.now())
            return false;
        const sender = this.#senders.get(route.relayId);
        if (sender?.state !== 'open') {
            void this.#sender(route.relayId);
            return false;
        }
        try {
            sender.send(bytes, hdr.frameType !== PeerFrameType.DATA);
            return true;
        }
        catch {
            return false;
        }
    }
    #ticket(relayId, purpose) {
        const requestId = randomBytes(12).toString('hex');
        return new Promise((resolve) => {
            const done = (value) => { clearTimeout(timer); this.#tickets.delete(requestId); resolve(value); };
            const timer = setTimeout(() => done(null), 1800);
            timer.unref();
            this.#tickets.set(requestId, done);
            this.opts.control({ type: 'relay-ticket', requestId, relayId, purpose });
        });
    }
    async #dial(ep, role) {
        const epoch = this.#epoch;
        const ticket = await this.#ticket(ep.relayId, role);
        if (ticket === null || epoch !== this.#epoch)
            return null;
        const url = new URL('/edge/v1/ws', ep.origin);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        let ws;
        try {
            ws = new WsClient(url.href, {}, { handshakeTimeoutMs: 1800, pingIntervalMs: 1000, pongTimeoutMs: 1600 });
        }
        catch {
            return null;
        }
        return await new Promise((resolve) => {
            const timer = setTimeout(() => finish(null), 2500);
            timer.unref();
            let ready = false;
            const finish = (value) => {
                clearTimeout(timer);
                if (value === null)
                    ws.close();
                resolve(value);
            };
            ws.on('error', () => { });
            ws.once('close', () => {
                if (!ready)
                    finish(null);
                if (epoch === this.#epoch && this.#receiver?.ws === ws) {
                    this.#receiver = null;
                    this.#recoveryUntil = Date.now() + ACTIVE_PROBE_WINDOW_MS;
                    this.#scheduleProbe();
                    this.opts.receiveRouteChanged(null);
                    this.refresh();
                    this.#measure();
                }
                if (this.#senders.get(ep.relayId) === ws) {
                    this.#senders.delete(ep.relayId);
                    for (const route of this.#routes.values())
                        if (route.relayId === ep.relayId)
                            this.#miss(route);
                }
            });
            ws.on('message', (data, binary) => {
                if (epoch !== this.#epoch) {
                    ws.close();
                    return;
                }
                if (binary) {
                    if (role === 'receive') {
                        if (decodeFrameHeader(data)?.frameType === PeerFrameType.DATA)
                            this.#activity();
                        this.opts.receive(data);
                    }
                    return;
                }
                try {
                    const msg = JSON.parse(data.toString('utf8'));
                    if (!ready && msg['type'] === 'challenge' && typeof msg['challengeHex'] === 'string' && /^[a-f0-9]{64}$/.test(msg['challengeHex'])) {
                        const { publicKeyHex, privateKeyHex } = this.opts.identity;
                        ws.send(JSON.stringify({ type: 'auth', ticket, proof: signRelayEdgeProof(publicKeyHex, privateKeyHex, msg['challengeHex'], ticket) }));
                    }
                    else if (!ready && msg['type'] === 'ready' && msg['purpose'] === role && typeof msg['generation'] === 'number') {
                        ready = true;
                        finish({ ws, generation: msg['generation'], stun: msg['stun'] });
                    }
                    else if (ready && msg['type'] === 'drain' && ws === this.#receiver?.ws) {
                        this.#catalog.delete(ep.relayId);
                        this.#activity();
                        this.refresh();
                        this.#measure();
                    }
                    else if (ready && msg['type'] === 'relay-miss' && typeof msg['nodeId'] === 'string') {
                        const route = this.#routes.get(msg['nodeId']);
                        if (route?.relayId === ep.relayId)
                            this.#miss(route);
                    }
                }
                catch { }
            });
        });
    }
    #miss(route) {
        const now = Date.now();
        const blocked = this.#blocked.get(route.nodeId);
        if (blocked?.generation === route.generation && blocked.until > now)
            return;
        this.#blocked.set(route.nodeId, { generation: route.generation, until: now + 1000 });
        this.refresh();
        this.opts.routeChanged(route.nodeId);
    }
    #sender(relayId) {
        const existing = this.#senders.get(relayId);
        if (existing?.state === 'open')
            return Promise.resolve(existing);
        const shared = this.#dialing.get(relayId);
        if (shared !== undefined)
            return shared;
        const endpoint = this.#catalog.get(relayId);
        if (endpoint === undefined)
            return Promise.resolve(null);
        const epoch = this.#epoch;
        const pending = this.#dial(endpoint, 'send').then((opened) => {
            if (opened === null)
                return null;
            if (this.#epoch !== epoch || opened.ws.state !== 'open') {
                opened.ws.close();
                return null;
            }
            this.#senders.set(relayId, opened.ws);
            for (const r of this.#routes.values())
                if (r.relayId === relayId)
                    this.opts.routeChanged(r.nodeId);
            return opened.ws;
        }).finally(() => { if (this.#dialing.get(relayId) === pending)
            this.#dialing.delete(relayId); });
        this.#dialing.set(relayId, pending);
        return pending;
    }
    #measure() {
        if (this.#probe !== null)
            return;
        if (this.#catalog.size === 0) {
            this.#observations = [];
            return;
        }
        const epoch = this.#epoch;
        const pending = (async () => {
            const endpoints = [...this.#catalog.values()];
            const samples = await Promise.all(endpoints.map(async (ep) => {
                const start = performance.now();
                try {
                    const response = await fetch(new URL('/edge/v1/ping', ep.origin), { signal: AbortSignal.timeout(1000), redirect: 'error' });
                    const elapsed = performance.now() - start;
                    return response.status === 204 ? { ...ep, elapsed } : null;
                }
                catch {
                    return null;
                }
            }));
            if (this.#epoch !== epoch)
                return;
            this.#observations = endpoints.map(({ relayId }, index) => ({
                relayId, rttMs: samples[index]?.elapsed === undefined ? null : Math.round(samples[index].elapsed),
            }));
            const available = samples.filter((sample) => sample !== null).sort((a, b) => a.elapsed - b.elapsed);
            const best = available[0];
            if (best === undefined) {
                this.#candidate = null;
                return;
            }
            const old = this.#receiver;
            const current = available.find((sample) => sample.relayId === old?.relayId);
            if (current !== undefined) {
                if (best.relayId === current.relayId || current.elapsed - best.elapsed < 20 || best.elapsed > current.elapsed * 0.75) {
                    this.#candidate = null;
                    return;
                }
                const streak = this.#candidate?.relayId === best.relayId ? this.#candidate.streak + 1 : 1;
                this.#candidate = { relayId: best.relayId, streak };
                if (streak < 2)
                    return;
            }
            let selected = best;
            let next = null;
            for (const sample of current === undefined ? available : [best]) {
                if (this.#epoch !== epoch)
                    return;
                next = await this.#dial(sample, 'receive');
                if (next !== null) {
                    selected = sample;
                    break;
                }
            }
            if (next === null)
                return;
            if (this.#epoch !== epoch || next.ws.state !== 'open') {
                next.ws.close();
                return;
            }
            this.#receiver = { ...next, relayId: selected.relayId, origin: selected.origin };
            this.opts.receiveRouteChanged({ origin: selected.origin, generation: next.generation, stun: next.stun });
            this.#candidate = null;
            if (old !== null && old.ws.state === 'open') {
                const timer = setTimeout(() => { this.#retiring.delete(old.ws); old.ws.close(); }, OVERLAP_MS);
                timer.unref();
                this.#retiring.set(old.ws, timer);
            }
        })().finally(() => {
            if (this.#probe !== pending)
                return;
            this.#probe = null;
            this.#scheduleProbe();
        });
        this.#probe = pending;
    }
    reset() {
        this.#epoch++;
        for (const waiter of this.#tickets.values())
            waiter(null);
        for (const socket of this.#senders.values())
            socket.close();
        for (const [socket, timer] of this.#retiring) {
            clearTimeout(timer);
            socket.close();
        }
        this.#receiver?.ws.close();
        this.#receiver = null;
        this.#candidate = null;
        this.#probe = null;
        if (this.#timer !== null)
            clearTimeout(this.#timer);
        this.#timer = null;
        this.#receivedCatalog = false;
        this.#observations = [];
        this.#fastUntil = 0;
        this.#recoveryUntil = 0;
        this.#routes.clear();
        this.#blocked.clear();
        this.#retiring.clear();
        this.#senders.clear();
        this.#dialing.clear();
        this.#catalog.clear();
    }
}
//# sourceMappingURL=edge-relay.js.map