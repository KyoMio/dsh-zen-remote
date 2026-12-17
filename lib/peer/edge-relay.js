import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isHostedFrameBuffer } from '../hosted-pwa/protocol.js';
import { signRelayEdgeProof } from './crypto.js';
import { decodeFrameHeader, PeerFrameType } from './wire.js';
import { WsClient } from './ws-client.js';
const CONFIRM_PROBE_MS = 3_000;
const PREFERRED_RETRY_MS = 15_000;
const IDLE_PROBE_MS = 5 * 60_000;
const OFFLINE_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000];
const SENDER_FAIL_BASE_MS = 2_000;
const SENDER_FAIL_MAX_MS = 30_000;
const RECOVERY_WINDOW_MS = 30_000;
const OVERLAP_MS = 10_000;
const PING_TIMEOUT_MS = 1_500;
const BURST_SAMPLES = 4;
const BURST_BUDGET_MS = 3_000;
const LOSS_PENALTY_MS = 1_000;
const DEFAULT_VANTAGE_PENALTY_MS = 120;
const STICKY_PENALTY_BASE_MS = 250;
const STICKY_PENALTY_CAP_MS = 1_500;
const STICKY_HALF_LIFE_MS = 15 * 60_000;
const EJECT_BASE_MS = 30_000;
const EJECT_MAX_MS = 5 * 60_000;
const LOSS_THRESHOLD = 0.08;
const LOSS_SUSTAIN_MS = 10_000;
const MIN_LOSS_SAMPLE_FRAMES = 8;
const STALL_WINDOW_MS = 60_000;
const STALL_STRIKES = 2;
const HAPPY_EYEBALLS_DELAY_MS = 250;
const IDLE_SEND_GRACE_MS = 50_000;
const RELAY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const EGRESS_TAG_PATTERN = /^[0-9a-f]{12}$/;
async function requestPing(parsed, agent, timeoutMs) {
    const isHttps = parsed.protocol === 'https:';
    const port = parsed.port !== '' ? Number(parsed.port) : isHttps ? 443 : 80;
    const start = performance.now();
    return await new Promise((resolve) => {
        let settled = false;
        const done = (value) => {
            if (settled)
                return;
            settled = true;
            resolve(value);
        };
        const req = (isHttps ? https : http).request({
            host: parsed.hostname,
            port,
            path: '/edge/v1/ping',
            method: 'GET',
            agent,
            timeout: timeoutMs,
            ...(isHttps ? { rejectUnauthorized: true } : {}),
        }, (res) => {
            res.resume();
            const status = res.statusCode ?? 0;
            if (status === 204 || (status >= 200 && status < 300)) {
                const relayId = res.headers['x-zr-relay-id'];
                const egressTag = res.headers['x-zr-egress-tag'];
                done({
                    rttMs: Math.max(0, performance.now() - start),
                    relayId: typeof relayId === 'string' && RELAY_ID_PATTERN.test(relayId) ? relayId : null,
                    egressTag: typeof egressTag === 'string' && EGRESS_TAG_PATTERN.test(egressTag) ? egressTag : null,
                });
            }
            else {
                done(null);
            }
        });
        req.on('timeout', () => {
            req.destroy();
            done(null);
        });
        req.on('error', () => done(null));
        req.end();
    });
}
function finiteNonNegative(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}
function median(sorted) {
    const mid = sorted.length >> 1;
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}
/**
 * Measure edge RTT directly over node:http/https (bypassing HTTP_PROXY/HTTPS_PROXY).
 * Runs two sequential pings on a dedicated keep-alive socket and returns the second
 * sample when available so cold-start TCP/TLS handshake latency does not skew selection.
 */
export async function probeEdgePing(origin) {
    let parsed;
    try {
        parsed = new URL(origin);
    }
    catch {
        return null;
    }
    const isHttps = parsed.protocol === 'https:';
    if (!isHttps && parsed.protocol !== 'http:')
        return null;
    const agent = isHttps
        ? new https.Agent({ keepAlive: true, maxSockets: 2 })
        : new http.Agent({ keepAlive: true, maxSockets: 2 });
    try {
        const first = await requestPing(parsed, agent, PING_TIMEOUT_MS);
        if (first === null)
            return null;
        const second = await requestPing(parsed, agent, PING_TIMEOUT_MS);
        return second?.rttMs ?? first.rttMs;
    }
    finally {
        agent.destroy();
    }
}
/**
 * Warm up the keep-alive connection, then take a small burst of timed pings.
 * Returns the composite score `p50 + 2 * rttvar + lossRate * 1000` plus the
 * edge headers observed on the responses. A slow-but-healthy edge stops the
 * burst early instead of counting budget exhaustion as loss.
 */
export async function probeEdgeSample(origin, options = {}) {
    let parsed;
    try {
        parsed = new URL(origin);
    }
    catch {
        return null;
    }
    const isHttps = parsed.protocol === 'https:';
    if (!isHttps && parsed.protocol !== 'http:')
        return null;
    const sampleCount = Math.min(8, Math.max(1, Math.floor(options.samples ?? BURST_SAMPLES)));
    const perSampleTimeoutMs = options.perSampleTimeoutMs ?? PING_TIMEOUT_MS;
    const budgetMs = options.budgetMs ?? BURST_BUDGET_MS;
    const agent = isHttps
        ? new https.Agent({ keepAlive: true, maxSockets: 2 })
        : new http.Agent({ keepAlive: true, maxSockets: 2 });
    try {
        const startedAt = performance.now();
        const warmup = await requestPing(parsed, agent, perSampleTimeoutMs);
        if (warmup === null)
            return null;
        const rtts = [];
        let failures = 0;
        let attempted = 0;
        let relayId = warmup.relayId;
        let egressTag = warmup.egressTag;
        let lastRtt = warmup.rttMs;
        for (let i = 0; i < sampleCount; i += 1) {
            const remaining = budgetMs - (performance.now() - startedAt);
            if (remaining <= 0)
                break;
            if (rtts.length > 0 && remaining < Math.max(50, lastRtt * 1.5))
                break;
            attempted += 1;
            const response = await requestPing(parsed, agent, Math.max(1, Math.min(perSampleTimeoutMs, Math.ceil(remaining))));
            if (response === null) {
                failures += 1;
                continue;
            }
            rtts.push(response.rttMs);
            lastRtt = response.rttMs;
            relayId = response.relayId ?? relayId;
            egressTag = response.egressTag ?? egressTag;
        }
        if (rtts.length === 0)
            return null;
        const sorted = [...rtts].sort((a, b) => a - b);
        const p50Ms = median(sorted);
        const rttvarMs = sorted.reduce((sum, value) => sum + Math.abs(value - p50Ms), 0) / sorted.length;
        const lossRate = attempted > 0 ? failures / attempted : 0;
        return {
            rttMs: Math.round(p50Ms),
            p50Ms,
            rttvarMs,
            lossRate,
            scoreMs: p50Ms + 2 * rttvarMs + lossRate * LOSS_PENALTY_MS,
            egressTag,
            relayId,
        };
    }
    finally {
        agent.destroy();
    }
}
function normalizeProbe(value) {
    if (value === null || value === undefined)
        return null;
    if (typeof value === 'number') {
        const rtt = finiteNonNegative(value);
        if (rtt === null)
            return null;
        return { rttMs: rtt, p50Ms: rtt, rttvarMs: 0, lossRate: 0, scoreMs: rtt, egressTag: null, relayId: null };
    }
    if (typeof value !== 'object')
        return null;
    const p50Ms = finiteNonNegative(value.p50Ms) ?? finiteNonNegative(value.rttMs);
    if (p50Ms === null)
        return null;
    const rttvarMs = finiteNonNegative(value.rttvarMs) ?? 0;
    const lossRate = Math.min(1, finiteNonNegative(value.lossRate) ?? 0);
    const scoreMs = finiteNonNegative(value.scoreMs) ?? p50Ms + 2 * rttvarMs + lossRate * LOSS_PENALTY_MS;
    const egressTag = typeof value.egressTag === 'string' && EGRESS_TAG_PATTERN.test(value.egressTag) ? value.egressTag : null;
    const relayId = typeof value.relayId === 'string' && RELAY_ID_PATTERN.test(value.relayId) ? value.relayId : null;
    return {
        rttMs: finiteNonNegative(value.rttMs) ?? p50Ms,
        p50Ms,
        rttvarMs,
        lossRate,
        scoreMs,
        egressTag,
        relayId,
    };
}
function endpoint(value) {
    const row = value;
    if (typeof row?.origin !== 'string' || typeof row.relayId !== 'string' ||
        !RELAY_ID_PATTERN.test(row.relayId))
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
    const name = typeof row.name === 'string' ? row.name.trim().slice(0, 64) : '';
    return name !== '' ? { relayId: row.relayId, origin: row.origin, name } : { relayId: row.relayId, origin: row.origin };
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
    #lastSendAt = new Map();
    #dialing = new Map();
    #retiring = new Map();
    #routes = new Map();
    #blocked = new Map();
    #senderBackoff = new Map();
    #catalog = new Map();
    #receiver = null;
    #candidate = null;
    #currentMissStreak = 0;
    #probe = null;
    #timer = null;
    #probePeriod = 0;
    #offlineProbeStep = 0;
    #recoveryUntil = 0;
    #receivedCatalog = false;
    #observations = [];
    #preferredRelayId = null;
    #preferredDrops = 0;
    #preferredRetryAt = 0;
    #rescanAfterProbe = false;
    #forceAutoSwitch = false;
    #epoch = 0;
    #edgeMaxFrameBytes = new Map();
    #health = new Map();
    #observationTags = new Map();
    #localEgressTag = null;
    #vantagePenaltyMs;
    #happyEyeballsDelayMs;
    constructor(opts) {
        this.opts = opts;
        this.#vantagePenaltyMs = finiteNonNegative(opts.vantagePenaltyMs) ?? DEFAULT_VANTAGE_PENALTY_MS;
        this.#happyEyeballsDelayMs = finiteNonNegative(opts.happyEyeballsDelayMs) ?? HAPPY_EYEBALLS_DELAY_MS;
    }
    get relayId() { return this.#receiver?.relayId ?? null; }
    get preferredRelayId() { return this.#preferredRelayId; }
    get generation() { return this.#receiver?.generation; }
    get stunRoute() { return this.#receiver; }
    get maxFrameBytes() {
        if (this.#receiver === null)
            return 1200;
        let cap = this.#receiver.maxFrameBytes;
        for (const [relayId, ws] of this.#senders) {
            if (ws.state === 'open') {
                const senderCap = this.#edgeMaxFrameBytes.get(relayId);
                if (senderCap !== undefined)
                    cap = Math.min(cap, senderCap);
            }
        }
        return cap;
    }
    get probes() {
        const now = Date.now();
        return this.#observations.map((observation) => {
            const penalty = Math.round(this.#stickyPenalty(observation.relayId, now));
            const ejected = this.#isEjected(observation.relayId, now);
            return {
                ...observation,
                ...(penalty > 0 ? { stickyPenaltyMs: penalty } : {}),
                ...(ejected ? { ejected: true } : {}),
            };
        });
    }
    /**
     * The client's own STUN-mapped egress tag. Edges whose ping header tag
     * differs from it are observed through a proxy egress (split tunnel).
     */
    setLocalEgressTag(tag) {
        const next = typeof tag === 'string' && EGRESS_TAG_PATTERN.test(tag) ? tag : null;
        if (this.#localEgressTag === next)
            return;
        this.#localEgressTag = next;
        if (this.#observations.length > 0) {
            const mismatches = this.#computeMismatches(this.#observationTags);
            this.#observations = this.#observations.map((observation) => ({
                ...observation,
                vantageMismatch: mismatches.has(observation.relayId),
            }));
        }
        if (this.#receivedCatalog && this.#catalog.size > 1 && this.#probe === null)
            this.#measure();
    }
    /**
     * Closed-loop data-plane loss report for the active receiver. A sustained
     * >=8% loss over 10s adds a sticky strike; brief hiccups reset cleanly.
     */
    reportDataPlaneSample(sample) {
        const relayId = sample.relayId ?? this.#receiver?.relayId ?? null;
        if (relayId === null || this.#receiver?.relayId !== relayId)
            return;
        const sentFrames = finiteNonNegative(sample.sentFrames);
        if (sentFrames !== null && sentFrames < MIN_LOSS_SAMPLE_FRAMES)
            return;
        const lostFrames = finiteNonNegative(sample.lostFrames);
        const reported = finiteNonNegative(sample.lossRate);
        const lossRate = reported ?? (lostFrames !== null && sentFrames !== null && sentFrames > 0
            ? Math.min(1, lostFrames / sentFrames)
            : null);
        if (lossRate === null)
            return;
        const now = Date.now();
        const health = this.#healthFor(relayId, now);
        if (lossRate >= LOSS_THRESHOLD) {
            if (health.lossHighSince === null)
                health.lossHighSince = now;
            if (now - health.lossHighSince >= LOSS_SUSTAIN_MS)
                this.#recordStrike(relayId, now);
        }
        else {
            health.lossHighSince = null;
        }
    }
    /** Repeated keepalive pong timeouts on the active receiver count as a strike. */
    reportTransportStall(sample = {}) {
        const relayId = sample.relayId ?? this.#receiver?.relayId ?? null;
        if (relayId === null || this.#receiver?.relayId !== relayId)
            return;
        const now = Date.now();
        const health = this.#healthFor(relayId, now);
        health.stallTimes = health.stallTimes.filter((at) => now - at <= STALL_WINDOW_MS);
        health.stallTimes.push(now);
        if (health.stallTimes.length >= STALL_STRIKES) {
            health.stallTimes = [];
            this.#recordStrike(relayId, now);
        }
    }
    /**
     * Pin a manually chosen relay edge (`relayId`) or restore automatic RTT
     * selection (`null`), triggering an immediate switch when the catalog is
     * already loaded.
     */
    setPreferredRelay(relayId) {
        if (relayId !== null && !RELAY_ID_PATTERN.test(relayId))
            return;
        if (this.#preferredRelayId === relayId)
            return;
        this.#preferredRelayId = relayId;
        this.#preferredDrops = 0;
        this.#preferredRetryAt = 0;
        this.#forceAutoSwitch = relayId === null;
        this.#candidate = null;
        this.#currentMissStreak = 0;
        if (!this.#receivedCatalog)
            return;
        if (this.#probe !== null) {
            this.#rescanAfterProbe = true;
            return;
        }
        this.#measure();
    }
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
                this.#recoveryUntil = Date.now() + RECOVERY_WINDOW_MS;
            this.#receivedCatalog = true;
            if (this.#probe !== null)
                this.#rescanAfterProbe = true;
            else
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
    #healthFor(relayId, now) {
        let health = this.#health.get(relayId);
        if (health === undefined) {
            health = {
                strikes: 0,
                stickyPenaltyMs: 0,
                penaltyUpdatedAt: now,
                ejectedUntil: 0,
                lossHighSince: null,
                stallTimes: [],
            };
            this.#health.set(relayId, health);
        }
        return health;
    }
    #decayedPenalty(health, now) {
        const elapsed = Math.max(0, now - health.penaltyUpdatedAt);
        return health.stickyPenaltyMs * 0.5 ** (elapsed / STICKY_HALF_LIFE_MS);
    }
    #stickyPenalty(relayId, now) {
        const health = this.#health.get(relayId);
        return health === undefined ? 0 : this.#decayedPenalty(health, now);
    }
    #isEjected(relayId, now) {
        const health = this.#health.get(relayId);
        return health !== undefined && health.ejectedUntil > now;
    }
    #recordStrike(relayId, now) {
        const health = this.#healthFor(relayId, now);
        const decayed = this.#decayedPenalty(health, now);
        health.strikes = Math.min(health.strikes + 1, 8);
        health.stickyPenaltyMs = Math.min(STICKY_PENALTY_CAP_MS, decayed + STICKY_PENALTY_BASE_MS);
        health.penaltyUpdatedAt = now;
        health.ejectedUntil = now + Math.min(EJECT_MAX_MS, EJECT_BASE_MS * 2 ** (health.strikes - 1));
        health.lossHighSince = null;
        health.stallTimes = [];
        if (this.#preferredRelayId !== null || this.#receiver?.relayId !== relayId)
            return;
        if (this.#probe !== null) {
            this.#rescanAfterProbe = true;
            return;
        }
        this.#measure();
    }
    #computeMismatches(tags) {
        const mismatch = new Set();
        const counts = new Map();
        for (const tag of tags.values())
            if (tag !== null)
                counts.set(tag, (counts.get(tag) ?? 0) + 1);
        if (this.#localEgressTag !== null) {
            for (const [relayId, tag] of tags) {
                if (tag !== null && tag !== this.#localEgressTag)
                    mismatch.add(relayId);
            }
            return mismatch;
        }
        if (counts.size <= 1)
            return mismatch;
        let maxCount = 0;
        let unique = true;
        let majority = null;
        for (const [tag, count] of counts) {
            if (count > maxCount) {
                maxCount = count;
                majority = tag;
                unique = true;
            }
            else if (count === maxCount) {
                unique = false;
            }
        }
        for (const [relayId, tag] of tags) {
            if (tag === null)
                continue;
            if (!unique || majority === null || tag !== majority)
                mismatch.add(relayId);
        }
        return mismatch;
    }
    #scheduleProbe() {
        if (!this.#receivedCatalog)
            return;
        const now = Date.now();
        if (this.#receiver !== null)
            this.#offlineProbeStep = 0;
        const recovering = this.#receiver === null && now < this.#recoveryUntil;
        const confirming = this.#candidate !== null || (this.#receiver !== null && this.#currentMissStreak === 1);
        const missingPreferred = this.#preferredRelayId !== null && this.#catalog.has(this.#preferredRelayId)
            && this.#receiver !== null && this.#receiver.relayId !== this.#preferredRelayId;
        let period;
        if (recovering || confirming) {
            period = CONFIRM_PROBE_MS;
        }
        else if (missingPreferred) {
            period = this.#preferredRetryAt > now
                ? this.#preferredRetryAt - now
                : now < this.#recoveryUntil ? CONFIRM_PROBE_MS : PREFERRED_RETRY_MS;
        }
        else if (this.#receiver === null) {
            const base = OFFLINE_BACKOFF_MS[Math.min(this.#offlineProbeStep, OFFLINE_BACKOFF_MS.length - 1)];
            period = Math.min(60_000, Math.round(base * (0.85 + Math.random() * 0.3)));
        }
        else {
            period = IDLE_PROBE_MS;
        }
        if (this.#timer !== null && this.#probePeriod === period)
            return;
        if (this.#timer !== null)
            clearTimeout(this.#timer);
        this.#probePeriod = period;
        this.#timer = setTimeout(() => {
            this.#timer = null;
            if (this.#receiver === null && Date.now() >= this.#recoveryUntil) {
                this.#offlineProbeStep = Math.min(this.#offlineProbeStep + 1, OFFLINE_BACKOFF_MS.length - 1);
            }
            this.refresh();
            this.#scheduleProbe();
        }, period);
        this.#timer.unref();
    }
    sendHostedFrame(bytes) {
        const rx = this.#receiver;
        if (rx === null || rx.ws.state !== 'open')
            return false;
        try {
            rx.ws.send(bytes, false);
            return true;
        }
        catch {
            return false;
        }
    }
    trySend(bytes) {
        if (!this.#receivedCatalog)
            return false;
        const hdr = decodeFrameHeader(bytes);
        if (hdr === null)
            return false;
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
            this.#lastSendAt.set(route.relayId, Date.now());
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
            ws = new WsClient(url.href, {}, { handshakeTimeoutMs: 3000, pingIntervalMs: 1000, pongTimeoutMs: 1600, maxPendingBytes: 16 * 1024 * 1024 });
        }
        catch {
            return null;
        }
        return await new Promise((resolve) => {
            const timer = setTimeout(() => finish(null), 4500);
            timer.unref();
            let ready = false;
            const finish = (value) => {
                clearTimeout(timer);
                if (value === null)
                    ws.close();
                resolve(value);
            };
            ws.on('error', () => { });
            ws.on('stall', (idleMs) => {
                if (ws === this.#receiver?.ws)
                    this.reportTransportStall({ relayId: ep.relayId, idleMs });
            });
            ws.once('close', (code) => {
                if (!ready)
                    finish(null);
                if (epoch === this.#epoch && this.#receiver?.ws === ws) {
                    const now = Date.now();
                    if (this.#receiver.relayId === this.#preferredRelayId) {
                        // A successful handshake followed by an immediate drop is not
                        // recovery. Give active hosted downloads a stable fallback.
                        if (now - this.#receiver.openedAt < RECOVERY_WINDOW_MS) {
                            this.#preferredDrops = Math.min(this.#preferredDrops + 1, 4);
                            this.#preferredRetryAt = now + Math.min(IDLE_PROBE_MS, RECOVERY_WINDOW_MS * 2 ** this.#preferredDrops);
                        }
                        else {
                            this.#preferredDrops = 0;
                            this.#preferredRetryAt = 0;
                        }
                    }
                    this.#receiver = null;
                    this.#currentMissStreak = 0;
                    this.#recoveryUntil = now + RECOVERY_WINDOW_MS;
                    this.#scheduleProbe();
                    this.opts.receiveRouteChanged(null);
                    this.refresh();
                    this.#measure();
                }
                if (this.#senders.get(ep.relayId) === ws) {
                    this.#senders.delete(ep.relayId);
                    const lastSend = this.#lastSendAt.get(ep.relayId) ?? 0;
                    const idleClose = code === 1000 || (code === 1008 && Date.now() - lastSend >= IDLE_SEND_GRACE_MS);
                    if (!idleClose) {
                        for (const route of this.#routes.values())
                            if (route.relayId === ep.relayId)
                                this.#miss(route);
                    }
                }
            });
            ws.on('message', (data, binary) => {
                if (epoch !== this.#epoch) {
                    ws.close();
                    return;
                }
                if (binary) {
                    if (role === 'receive') {
                        if (isHostedFrameBuffer(data))
                            this.opts.onHostedFrame?.(data);
                        else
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
                        const rawMax = msg['maxFrameBytes'];
                        const maxFrameBytes = typeof rawMax === 'number' && Number.isInteger(rawMax) && rawMax >= 1200 ? rawMax : 1200;
                        this.#edgeMaxFrameBytes.set(ep.relayId, maxFrameBytes);
                        finish({ ws, generation: msg['generation'], stun: msg['stun'], maxFrameBytes });
                    }
                    else if (ready && msg['type'] === 'drain' && ws === this.#receiver?.ws) {
                        this.#catalog.delete(ep.relayId);
                        this.#recoveryUntil = Date.now() + RECOVERY_WINDOW_MS;
                        this.#scheduleProbe();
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
        const backoff = this.#senderBackoff.get(relayId);
        if (backoff !== undefined && backoff.retryAt > Date.now())
            return Promise.resolve(null);
        const endpoint = this.#catalog.get(relayId);
        if (endpoint === undefined)
            return Promise.resolve(null);
        const epoch = this.#epoch;
        const pending = this.#dial(endpoint, 'send').then((opened) => {
            if (opened === null) {
                const failures = (this.#senderBackoff.get(relayId)?.failures ?? 0) + 1;
                const delay = Math.min(SENDER_FAIL_MAX_MS, SENDER_FAIL_BASE_MS * 2 ** (failures - 1));
                this.#senderBackoff.set(relayId, { failures, retryAt: Date.now() + delay });
                return null;
            }
            if (this.#epoch !== epoch || opened.ws.state !== 'open') {
                opened.ws.close();
                return null;
            }
            this.#senderBackoff.delete(relayId);
            this.#senders.set(relayId, opened.ws);
            this.#lastSendAt.set(relayId, Date.now());
            this.opts.onSenderFrameLimit?.(this.maxFrameBytes);
            for (const r of this.#routes.values())
                if (r.relayId === relayId)
                    this.opts.routeChanged(r.nodeId);
            return opened.ws;
        }).finally(() => { if (this.#dialing.get(relayId) === pending)
            this.#dialing.delete(relayId); });
        this.#dialing.set(relayId, pending);
        return pending;
    }
    #dialCandidates(candidates, epoch) {
        if (candidates.length === 0)
            return Promise.resolve(null);
        if (candidates.length === 1) {
            const only = candidates[0];
            return this.#dial(only, 'receive').then((dialed) => (dialed === null ? null : { selected: only, dialed }));
        }
        const delay = this.#happyEyeballsDelayMs;
        return new Promise((resolve) => {
            let settled = false;
            let active = 0;
            let nextIndex = 0;
            let timer = null;
            const clearTimer = () => {
                if (timer !== null) {
                    clearTimeout(timer);
                    timer = null;
                }
            };
            const finish = (value) => {
                if (settled)
                    return;
                settled = true;
                clearTimer();
                resolve(value);
            };
            const armStagger = () => {
                clearTimer();
                if (settled || nextIndex >= candidates.length)
                    return;
                timer = setTimeout(() => {
                    timer = null;
                    if (settled)
                        return;
                    if (active > 0 && nextIndex < candidates.length)
                        launch();
                }, delay);
                timer.unref();
            };
            const launch = () => {
                if (settled || nextIndex >= candidates.length)
                    return;
                const candidate = candidates[nextIndex++];
                active += 1;
                void this.#dial(candidate, 'receive').then((dialed) => {
                    active -= 1;
                    if (settled) {
                        if (dialed !== null)
                            dialed.ws.close();
                        return;
                    }
                    if (dialed !== null) {
                        finish({ selected: candidate, dialed });
                        return;
                    }
                    if (active === 0) {
                        if (nextIndex < candidates.length) {
                            launch();
                            armStagger();
                        }
                        else {
                            finish(null);
                        }
                    }
                    else {
                        armStagger();
                    }
                });
            };
            launch();
            armStagger();
        });
    }
    #measure() {
        if (this.#probe !== null)
            return;
        if (this.#catalog.size === 0) {
            this.#observations = [];
            this.#observationTags.clear();
            return;
        }
        const epoch = this.#epoch;
        const probeFn = this.opts.probeImpl ?? probeEdgeSample;
        const pending = (async () => {
            const endpoints = [...this.#catalog.values()];
            const samples = await Promise.all(endpoints.map(async (ep) => {
                const raw = await probeFn(ep.origin).catch(() => null);
                const sample = normalizeProbe(raw);
                return sample === null ? null : { ...ep, sample };
            }));
            if (this.#epoch !== epoch)
                return;
            const tags = new Map();
            for (let i = 0; i < endpoints.length; i += 1) {
                tags.set(endpoints[i].relayId, samples[i]?.sample.egressTag ?? null);
            }
            this.#observationTags.clear();
            for (const [relayId, tag] of tags)
                this.#observationTags.set(relayId, tag);
            const mismatches = this.#computeMismatches(tags);
            this.#observations = endpoints.map(({ relayId, name }, index) => {
                const sample = samples[index];
                return {
                    relayId,
                    ...(name !== undefined ? { name } : {}),
                    rttMs: sample === null ? null : Math.round(sample.sample.p50Ms),
                    ...(sample === null ? {} : {
                        p50Ms: Math.round(sample.sample.p50Ms),
                        rttvarMs: Math.round(sample.sample.rttvarMs),
                        lossRate: sample.sample.lossRate,
                        scoreMs: Math.round(sample.sample.scoreMs),
                    }),
                    vantageMismatch: mismatches.has(relayId),
                };
            });
            const now = Date.now();
            const alignedExists = samples.some((sample) => sample !== null && !mismatches.has(sample.relayId));
            const measured = samples.flatMap((sample) => {
                if (sample === null)
                    return [];
                const mismatch = mismatches.has(sample.relayId);
                const penalty = this.#stickyPenalty(sample.relayId, now) + (mismatch && alignedExists ? this.#vantagePenaltyMs : 0);
                return [{
                        ...sample,
                        effectiveScore: sample.sample.scoreMs + penalty,
                        ejected: this.#isEjected(sample.relayId, now),
                    }];
            }).sort((a, b) => a.effectiveScore - b.effectiveScore);
            const old = this.#receiver;
            const preferredId = this.#preferredRelayId;
            const preferredEndpoint = preferredId === null ? undefined : this.#catalog.get(preferredId);
            let candidates;
            if (preferredId !== null && preferredEndpoint !== undefined) {
                if (old !== null && old.ws.state === 'open' && old.relayId === preferredId) {
                    this.#currentMissStreak = 0;
                    this.#candidate = null;
                    return;
                }
                const cooling = Date.now() < this.#preferredRetryAt;
                if (old?.ws.state === 'open' && this.#catalog.has(old.relayId)) {
                    // Re-dialing the live backup changes its generation and tears down
                    // every hosted TLS stream even when the preferred dial failed.
                    if (cooling || !measured.some((sample) => sample.relayId === preferredId))
                        return;
                    candidates = [preferredEndpoint];
                }
                else {
                    const alternatives = measured.filter((sample) => sample.relayId !== preferredId);
                    candidates = cooling ? [...alternatives, preferredEndpoint] : [preferredEndpoint, ...alternatives];
                }
            }
            else {
                const forceSwitch = this.#forceAutoSwitch;
                this.#forceAutoSwitch = false;
                const selectable = measured.filter((sample) => !sample.ejected);
                const pool = selectable.length > 0 ? selectable : measured;
                const best = pool[0];
                if (best === undefined) {
                    this.#candidate = null;
                    return;
                }
                const current = measured.find((sample) => sample.relayId === old?.relayId);
                if (current !== undefined) {
                    this.#currentMissStreak = 0;
                    if (selectable.length === 0) {
                        this.#candidate = null;
                        return;
                    }
                    if (best.relayId === current.relayId) {
                        this.#candidate = null;
                        return;
                    }
                    if (current.ejected) {
                        candidates = pool;
                    }
                    else if (!forceSwitch) {
                        if (current.effectiveScore - best.effectiveScore < 20 || best.effectiveScore > current.effectiveScore * 0.75) {
                            this.#candidate = null;
                            return;
                        }
                        const streak = this.#candidate?.relayId === best.relayId ? this.#candidate.streak + 1 : 1;
                        this.#candidate = { relayId: best.relayId, streak };
                        if (streak < 2)
                            return;
                        candidates = [best];
                    }
                    else {
                        candidates = pool;
                    }
                }
                else if (old !== null && old.ws.state === 'open') {
                    if (!this.#isEjected(old.relayId, now)) {
                        this.#currentMissStreak += 1;
                        if (this.#currentMissStreak < 2) {
                            this.#candidate = null;
                            return;
                        }
                    }
                    candidates = pool;
                }
                else {
                    candidates = pool;
                }
            }
            const outcome = await this.#dialCandidates(candidates, epoch);
            if (outcome === null) {
                this.#candidate = null;
                return;
            }
            const { selected, dialed: next } = outcome;
            if (this.#epoch !== epoch || next.ws.state !== 'open') {
                next.ws.close();
                return;
            }
            this.#receiver = { ...next, relayId: selected.relayId, origin: selected.origin, openedAt: Date.now() };
            this.#offlineProbeStep = 0;
            this.#currentMissStreak = 0;
            this.opts.receiveRouteChanged({
                origin: selected.origin,
                generation: next.generation,
                stun: next.stun,
                maxFrameBytes: this.maxFrameBytes,
            });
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
            if (this.#rescanAfterProbe) {
                this.#rescanAfterProbe = false;
                this.#measure();
                return;
            }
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
        this.#preferredDrops = 0;
        this.#preferredRetryAt = 0;
        this.#candidate = null;
        this.#currentMissStreak = 0;
        this.#probe = null;
        this.#offlineProbeStep = 0;
        this.#rescanAfterProbe = false;
        this.#forceAutoSwitch = false;
        if (this.#timer !== null)
            clearTimeout(this.#timer);
        this.#timer = null;
        this.#probePeriod = 0;
        this.#receivedCatalog = false;
        this.#observations = [];
        this.#observationTags.clear();
        this.#health.clear();
        this.#localEgressTag = null;
        this.#recoveryUntil = 0;
        this.#routes.clear();
        this.#blocked.clear();
        this.#senderBackoff.clear();
        this.#retiring.clear();
        this.#senders.clear();
        this.#lastSendAt.clear();
        this.#dialing.clear();
        this.#catalog.clear();
        this.#edgeMaxFrameBytes.clear();
    }
}
//# sourceMappingURL=edge-relay.js.map