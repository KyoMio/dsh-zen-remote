import { randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { isHostedFrameBuffer } from '../hosted-pwa/protocol.js';
import { signRelayEdgeProof } from './crypto.js';
import { decodeFrameHeader, PeerFrameType } from './wire.js';
import { WsClient } from './ws-client.js';
class DialCancellation {
    cancelled = false;
    #callbacks = new Set();
    onCancel(fn) {
        if (this.cancelled) {
            fn();
            return () => { };
        }
        this.#callbacks.add(fn);
        return () => { this.#callbacks.delete(fn); };
    }
    cancel() {
        if (this.cancelled)
            return;
        this.cancelled = true;
        for (const fn of [...this.#callbacks])
            fn();
        this.#callbacks.clear();
    }
}
export function relayLineKey(relayId, generation) {
    return `${relayId}#${generation}`;
}
/**
 * Keeps ARQ telemetry bookkeeping keyed by the actual send route line
 * (relayId + route generation). Only lines matching the current receive edge
 * are queried; route/local generation changes clear stale windows and reset
 * the edge-relay sustained-loss timer.
 */
export class RelayLineReporter {
    #host;
    #collect;
    #forget;
    #nodeLines = new Map();
    #reported = new Map();
    #receiveLineKey = null;
    constructor(host, collect, forget) {
        this.#host = host;
        this.#collect = collect;
        this.#forget = forget;
    }
    #forgetLine(line) {
        this.#forget(line.key);
        const set = this.#reported.get(line.relayId);
        if (set !== undefined) {
            set.delete(line.key);
            if (set.size === 0)
                this.#reported.delete(line.relayId);
        }
        this.#host.resetDataPlaneWindow(line.relayId);
    }
    routeChanged(nodeId) {
        const line = this.#host.routeLine(nodeId);
        const prev = this.#nodeLines.get(nodeId);
        if (line === null) {
            if (prev !== undefined) {
                this.#nodeLines.delete(nodeId);
                this.#forgetLine(prev);
            }
            return;
        }
        const key = relayLineKey(line.relayId, line.generation);
        if (prev !== undefined && prev.key === key)
            return;
        if (prev !== undefined)
            this.#forgetLine(prev);
        this.#nodeLines.set(nodeId, { relayId: line.relayId, generation: line.generation, key });
        this.#host.resetDataPlaneWindow(line.relayId);
    }
    report() {
        const relayId = this.#host.relayId;
        const generation = this.#host.generation;
        if (relayId === null || generation === undefined)
            return;
        const receiveKey = relayLineKey(relayId, generation);
        if (this.#receiveLineKey !== null && this.#receiveLineKey !== receiveKey) {
            for (const set of this.#reported.values()) {
                for (const key of [...set]) {
                    this.#forget(key);
                    const hash = key.indexOf('#');
                    if (hash > 0)
                        this.#host.resetDataPlaneWindow(key.slice(0, hash));
                }
            }
            for (const line of this.#host.activeSendLines(relayId)) {
                this.#forget(relayLineKey(line.relayId, line.generation));
                this.#host.resetDataPlaneWindow(line.relayId);
            }
            this.#reported.clear();
            this.#host.resetDataPlaneWindow(relayId);
        }
        this.#receiveLineKey = receiveKey;
        const activeKeys = [...new Set(this.#host.activeSendLines(relayId).map((line) => relayLineKey(line.relayId, line.generation)))].sort();
        const current = new Set(activeKeys);
        const previous = this.#reported.get(relayId) ?? new Set();
        let changed = previous.size !== current.size;
        if (!changed) {
            for (const key of current) {
                if (!previous.has(key)) {
                    changed = true;
                    break;
                }
            }
        }
        if (changed) {
            for (const key of previous) {
                if (!current.has(key))
                    this.#forget(key);
            }
            this.#host.resetDataPlaneWindow(relayId);
            if (current.size === 0)
                this.#reported.delete(relayId);
            else
                this.#reported.set(relayId, current);
        }
        let sentFrames = 0;
        let lostFrames = 0;
        let retransmits = 0;
        let windowMs = 0;
        for (const key of activeKeys) {
            const sample = this.#collect(key);
            if (sample === null)
                continue;
            sentFrames += sample.sentFrames;
            lostFrames += sample.lostFrames;
            retransmits += sample.retransmits;
            windowMs = Math.max(windowMs, sample.windowMs);
        }
        const combinedKey = activeKeys.join(',');
        this.#host.reportDataPlaneSample(sentFrames === 0
            ? { relayId, generation, lineKey: combinedKey, sentFrames: 0, lostFrames: 0, lossRate: 0, retransmits: 0, windowMs }
            : { relayId, generation, lineKey: combinedKey, sentFrames, lostFrames, lossRate: lostFrames / sentFrames, retransmits, windowMs });
    }
    reset() {
        this.#nodeLines.clear();
        this.#reported.clear();
        this.#receiveLineKey = null;
    }
}
const CONFIRM_PROBE_MS = 3_000;
const PREFERRED_RETRY_MS = 15_000;
const IDLE_PROBE_MS = 5 * 60_000;
const OFFLINE_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000];
const SENDER_FAIL_BASE_MS = 2_000;
const SENDER_FAIL_MAX_MS = 30_000;
const RECOVERY_WINDOW_MS = 30_000;
const OVERLAP_MS = 10_000;
const WARMUP_TIMEOUT_MS = 4_000;
const PING_TIMEOUT_MS = 1_800;
const BURST_SAMPLES = 3;
const BURST_BUDGET_MS = WARMUP_TIMEOUT_MS + BURST_SAMPLES * PING_TIMEOUT_MS + 1_000;
const LOSS_PENALTY_MS = 1_000;
const DEFAULT_VANTAGE_PENALTY_MS = 120;
const STICKY_PENALTY_BASE_MS = 250;
const STICKY_PENALTY_CAP_MS = 1_500;
const STICKY_HALF_LIFE_MS = 15 * 60_000;
const EJECT_BASE_MS = 30_000;
const EJECT_MAX_MS = 5 * 60_000;
const LOSS_THRESHOLD = 0.08;
const LOSS_SUSTAIN_MS = 10_000;
const LOSS_SAMPLE_GAP_MS = 5_000;
const MIN_LOSS_SAMPLE_FRAMES = 8;
const STALL_WINDOW_MS = 60_000;
const STALL_STRIKES = 2;
const HAPPY_EYEBALLS_DELAY_MS = 250;
const PROBE_ROUND_DEADLINE_MS = BURST_BUDGET_MS;
const DIAL_CHALLENGE_TIMEOUT_MS = 3_000;
const DIAL_READY_TIMEOUT_MS = 4_500;
const DIAL_SEND_TIMEOUT_MS = 4_500;
const IDLE_SEND_GRACE_MS = 50_000;
const RELAY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const EGRESS_TAG_PATTERN = /^[0-9a-f]{12}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);
const PRIVATE_HOST_SUFFIXES = ['localhost', 'local', 'internal', 'home.arpa', 'lan', 'arpa'];
function stripHostBrackets(hostname) {
    return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}
function parseIpv4Bytes(hostname) {
    const parts = hostname.split('.');
    if (parts.length !== 4)
        return null;
    const bytes = [];
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part))
            return null;
        const value = Number(part);
        if (value > 255)
            return null;
        bytes.push(value);
    }
    return bytes;
}
function isPublicIpv4(hostname) {
    const bytes = parseIpv4Bytes(hostname);
    if (bytes === null)
        return false;
    const [a, b, c] = bytes;
    if (a === 0 || a === 10 || a === 127)
        return false;
    if (a === 100 && b >= 64 && b <= 127)
        return false;
    if (a === 169 && b === 254)
        return false;
    if (a === 172 && b >= 16 && b <= 31)
        return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2))
        return false;
    if (a === 192 && b === 168)
        return false;
    if (a === 198 && (b === 18 || b === 19))
        return false;
    if (a === 198 && b === 51 && c === 100)
        return false;
    if (a === 203 && b === 0 && c === 113)
        return false;
    if (a >= 224)
        return false;
    return true;
}
function ipv6Groups(host) {
    const bare = stripHostBrackets(host);
    if (bare.includes('%'))
        return null;
    const halves = bare.split('::');
    if (halves.length > 2)
        return null;
    const parseGroups = (text) => {
        if (text === '')
            return [];
        const out = [];
        for (const raw of text.split(':')) {
            if (raw.includes('.')) {
                const bytes = parseIpv4Bytes(raw);
                if (bytes === null)
                    return null;
                out.push(bytes[0] * 256 + bytes[1], bytes[2] * 256 + bytes[3]);
                continue;
            }
            if (!/^[0-9a-fA-F]{1,4}$/.test(raw))
                return null;
            out.push(parseInt(raw, 16));
        }
        return out;
    };
    const head = parseGroups(halves[0] ?? '');
    const tail = halves.length === 2 ? parseGroups(halves[1] ?? '') : [];
    if (head === null || tail === null)
        return null;
    const missing = 8 - head.length - tail.length;
    if (missing < 0 || (halves.length === 1 && missing !== 0))
        return null;
    return [...head, ...new Array(missing).fill(0), ...tail];
}
function isPublicIpv6(host) {
    const groups = ipv6Groups(host);
    if (groups === null)
        return false;
    const first = groups[0];
    const second = groups[1];
    if ((first & 0xe000) !== 0x2000)
        return false;
    if (first === 0x2001 && second === 0x0db8)
        return false;
    return true;
}
function isPublicAddress(address) {
    const bare = stripHostBrackets(address);
    const family = isIP(bare);
    if (family === 4)
        return isPublicIpv4(bare);
    if (family === 6)
        return isPublicIpv6(bare);
    return false;
}
function isPublicHostname(hostname) {
    if (hostname === '')
        return false;
    const lower = hostname.toLowerCase();
    const bare = stripHostBrackets(lower);
    const family = isIP(bare);
    if (family === 4)
        return isPublicIpv4(bare);
    if (family === 6)
        return isPublicIpv6(bare);
    if (lower.startsWith('[') || lower.endsWith(']'))
        return false;
    if (lower.length > 253)
        return false;
    const host = lower.endsWith('.') ? lower.slice(0, -1) : lower;
    if (host === '' || !host.includes('.'))
        return false;
    for (const suffix of PRIVATE_HOST_SUFFIXES) {
        if (host === suffix || host.endsWith(`.${suffix}`))
            return false;
    }
    if (/^[0-9.]+$/.test(host))
        return false;
    return host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}
/**
 * Validate one edge origin before probing. Only canonical origins are
 * accepted: `https:` with no credentials/path/query/hash, or loopback `http:`
 * for local edges and tests. `requirePublic` additionally refuses loopback,
 * private, link-local, metadata and single-label/local hostnames; the server
 * routes that accept browser-supplied relay lists use it together with the
 * public-address-only DNS lookup below so DNS rebinding cannot reach private
 * networks.
 */
export function validateEdgeProbeOrigin(origin, options = {}) {
    if (typeof origin !== 'string' || origin.length === 0 || origin.length > 512)
        return null;
    if (/[\u0000-\u0020\u007f]/.test(origin))
        return null;
    let parsed;
    try {
        parsed = new URL(origin);
    }
    catch {
        return null;
    }
    if (parsed.origin !== origin)
        return null;
    if (parsed.username !== '' || parsed.password !== '')
        return null;
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '')
        return null;
    if (parsed.protocol === 'https:') {
        if (options.requirePublic === true && !isPublicHostname(parsed.hostname))
            return null;
        return parsed;
    }
    if (parsed.protocol === 'http:') {
        if (options.requirePublic === true)
            return null;
        if (!LOOPBACK_HOSTS.has(parsed.hostname))
            return null;
        return parsed;
    }
    return null;
}
const publicOnlyLookup = (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
        if (error !== null) {
            callback(error, []);
            return;
        }
        const list = Array.isArray(addresses) ? addresses : [addresses];
        if (list.length === 0 || list.some((entry) => !isPublicAddress(entry.address))) {
            const blocked = new Error('edge-probe-blocked-address');
            blocked.code = 'EBLOCKED';
            callback(blocked, []);
            return;
        }
        if (options.all === true) {
            callback(null, list);
            return;
        }
        const first = list[0];
        callback(null, first.address, first.family);
    });
};
function sanitizePingReply(value) {
    if (value === null || value === undefined)
        return null;
    const rttMs = finiteNonNegative(value.rttMs);
    if (rttMs === null)
        return null;
    const relayId = typeof value.relayId === 'string' && RELAY_ID_PATTERN.test(value.relayId) ? value.relayId : null;
    const egressTag = typeof value.egressTag === 'string' && EGRESS_TAG_PATTERN.test(value.egressTag) ? value.egressTag : null;
    return { rttMs, relayId, egressTag };
}
async function requestPing(parsed, agent, timeoutMs, options = {}) {
    if (options.signal?.aborted === true)
        return null;
    const deadlineAt = options.deadlineAt ?? Date.now() + timeoutMs;
    const waitMs = Math.min(timeoutMs, deadlineAt - Date.now());
    if (waitMs <= 0)
        return null;
    if (options.pingImpl !== undefined) {
        return await new Promise((resolve) => {
            let settled = false;
            let timer = null;
            const onAbort = () => finish(null);
            const finish = (value) => {
                if (settled)
                    return;
                settled = true;
                if (timer !== null)
                    clearTimeout(timer);
                options.signal?.removeEventListener('abort', onAbort);
                resolve(value);
            };
            timer = setTimeout(() => finish(null), Math.max(1, Math.ceil(waitMs)));
            timer.unref();
            options.signal?.addEventListener('abort', onAbort, { once: true });
            const pingOptions = {
                timeoutMs: Math.max(1, Math.ceil(waitMs)),
                deadlineAt,
                ...(options.signal === undefined ? {} : { signal: options.signal }),
            };
            let pending;
            try {
                pending = options.pingImpl(parsed, pingOptions);
            }
            catch {
                finish(null);
                return;
            }
            Promise.resolve(pending).then((reply) => finish(sanitizePingReply(reply)), () => finish(null));
        });
    }
    const isHttps = parsed.protocol === 'https:';
    const port = parsed.port !== '' ? Number(parsed.port) : isHttps ? 443 : 80;
    const start = performance.now();
    return await new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const onAbort = () => {
            try {
                req.destroy();
            }
            catch { }
            done(null);
        };
        const done = (value) => {
            if (settled)
                return;
            settled = true;
            if (timer !== null)
                clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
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
            ...(options.publicOnly === true && isIP(stripHostBrackets(parsed.hostname)) === 0 ? { lookup: publicOnlyLookup } : {}),
        }, (res) => {
            const status = res.statusCode ?? 0;
            const rttMs = Math.max(0, performance.now() - start);
            const relayId = res.headers['x-zr-relay-id'];
            const egressTag = res.headers['x-zr-egress-tag'];
            const reply = status === 204 || (status >= 200 && status < 300)
                ? {
                    rttMs,
                    relayId: typeof relayId === 'string' && RELAY_ID_PATTERN.test(relayId) ? relayId : null,
                    egressTag: typeof egressTag === 'string' && EGRESS_TAG_PATTERN.test(egressTag) ? egressTag : null,
                }
                : null;
            res.on('end', () => done(reply));
            res.on('error', () => done(null));
            res.resume();
        });
        req.on('timeout', () => {
            req.destroy();
            done(null);
        });
        req.on('error', () => done(null));
        timer = setTimeout(() => {
            try {
                req.destroy();
            }
            catch { }
            done(null);
        }, Math.max(1, Math.ceil(waitMs)));
        timer.unref();
        options.signal?.addEventListener('abort', onAbort, { once: true });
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
 * Runs a cold warm-up with its own budget (DNS + TCP + TLS handshake) whose
 * latency is discarded, then returns the first steady keep-alive sample when
 * available.
 */
export async function probeEdgePing(origin) {
    const parsed = validateEdgeProbeOrigin(origin);
    if (parsed === null)
        return null;
    const isHttps = parsed.protocol === 'https:';
    const agent = isHttps
        ? new https.Agent({ keepAlive: true, maxSockets: 1 })
        : new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
        const first = await requestPing(parsed, agent, WARMUP_TIMEOUT_MS);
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
 * B2 probe: a cold-connection warm-up phase with its own budget (DNS + TCP +
 * TLS handshake, first-packet cold latency discarded) followed by a steady
 * keep-alive phase sampling the requested number of hot RTTs (default 3) on
 * the same HTTP/1.1 connection. Returns the composite score
 * `p50 + 2 * rttvar + lossRate * 1000` plus the edge headers observed on the
 * responses. A slow-but-healthy edge stops the burst early instead of
 * counting budget exhaustion as loss.
 */
export async function probeEdgeSampleResult(origin, options = {}) {
    const rejected = { sample: null, identityRejected: true };
    const failed = { sample: null, identityRejected: false };
    const isAborted = () => options.signal?.aborted === true;
    if (isAborted())
        return failed;
    const parsed = validateEdgeProbeOrigin(origin, options.publicOnly === true ? { requirePublic: true } : {});
    if (parsed === null)
        return failed;
    const isHttps = parsed.protocol === 'https:';
    const sampleCount = Math.min(8, Math.max(1, Math.floor(options.samples ?? BURST_SAMPLES)));
    const warmupTimeoutMs = options.warmupTimeoutMs ?? WARMUP_TIMEOUT_MS;
    const perSampleTimeoutMs = options.perSampleTimeoutMs ?? PING_TIMEOUT_MS;
    const budgetMs = options.budgetMs ?? (warmupTimeoutMs + sampleCount * perSampleTimeoutMs + 1_000);
    const budgetDeadlineAt = Date.now() + budgetMs;
    const deadlineAt = options.deadlineAt === undefined ? budgetDeadlineAt : Math.min(options.deadlineAt, budgetDeadlineAt);
    const agent = isHttps
        ? new https.Agent({ keepAlive: true, maxSockets: 1 })
        : new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
        const startedAt = performance.now();
        const commonOptions = {
            signal: options.signal,
            deadlineAt,
            ...(options.publicOnly === true ? { publicOnly: true } : {}),
            ...(options.pingImpl === undefined ? {} : { pingImpl: options.pingImpl }),
        };
        const warmup = await requestPing(parsed, agent, warmupTimeoutMs, commonOptions);
        if (warmup === null)
            return failed;
        let observedRelayId = warmup.relayId;
        let observedEgressTag = warmup.egressTag;
        if (options.expectedRelayId !== undefined && warmup.relayId !== null && warmup.relayId !== options.expectedRelayId) {
            return rejected;
        }
        const rtts = [];
        let failures = 0;
        let attempted = 0;
        let lastRtt = warmup.rttMs;
        for (let i = 0; i < sampleCount; i += 1) {
            if (isAborted())
                return failed;
            const remaining = budgetMs - (performance.now() - startedAt);
            const deadlineRemaining = deadlineAt - Date.now();
            if (remaining <= 0 || deadlineRemaining <= 0)
                break;
            if (rtts.length > 0 && remaining < Math.max(50, lastRtt * 1.5))
                break;
            attempted += 1;
            const response = await requestPing(parsed, agent, Math.max(1, Math.min(perSampleTimeoutMs, Math.ceil(Math.min(remaining, deadlineRemaining)))), commonOptions);
            if (response === null) {
                if (isAborted())
                    return failed;
                failures += 1;
                continue;
            }
            if (response.relayId !== observedRelayId)
                return rejected;
            if (response.egressTag !== observedEgressTag)
                return failed;
            if (options.expectedRelayId !== undefined && response.relayId !== null && response.relayId !== options.expectedRelayId) {
                return rejected;
            }
            rtts.push(response.rttMs);
            lastRtt = response.rttMs;
        }
        if (rtts.length === 0)
            return failed;
        const sorted = [...rtts].sort((a, b) => a - b);
        const p50Ms = median(sorted);
        const rttvarMs = sorted.reduce((sum, value) => sum + Math.abs(value - p50Ms), 0) / sorted.length;
        const lossRate = attempted > 0 ? failures / attempted : 0;
        const identityVerified = options.expectedRelayId !== undefined &&
            observedRelayId !== null &&
            observedRelayId === options.expectedRelayId;
        return {
            identityRejected: false,
            sample: {
                rttMs: Math.round(p50Ms),
                p50Ms,
                rttvarMs,
                lossRate,
                scoreMs: p50Ms + 2 * rttvarMs + lossRate * LOSS_PENALTY_MS,
                egressTag: observedEgressTag,
                relayId: observedRelayId,
                identityVerified,
            },
        };
    }
    finally {
        agent.destroy();
    }
}
export async function probeEdgeSample(origin, options = {}) {
    return (await probeEdgeSampleResult(origin, options)).sample;
}
function normalizeProbe(value, expectedRelayId) {
    const failed = { sample: null, identityRejected: false };
    const rejected = { sample: null, identityRejected: true };
    if (value === null || value === undefined)
        return failed;
    if (typeof value === 'object' && 'identityRejected' in value && value.identityRejected === true)
        return rejected;
    if (typeof value === 'number') {
        const rtt = finiteNonNegative(value);
        if (rtt === null)
            return failed;
        return {
            sample: { rttMs: rtt, p50Ms: rtt, rttvarMs: 0, lossRate: 0, scoreMs: rtt, egressTag: null, relayId: null, identityVerified: false },
            identityRejected: false,
        };
    }
    if (typeof value !== 'object')
        return failed;
    const row = value;
    const p50Ms = finiteNonNegative(row.p50Ms) ?? finiteNonNegative(row.rttMs);
    if (p50Ms === null)
        return failed;
    const rttvarMs = finiteNonNegative(row.rttvarMs) ?? 0;
    const lossRate = Math.min(1, finiteNonNegative(row.lossRate) ?? 0);
    const scoreMs = finiteNonNegative(row.scoreMs) ?? p50Ms + 2 * rttvarMs + lossRate * LOSS_PENALTY_MS;
    const egressTag = typeof row.egressTag === 'string' && EGRESS_TAG_PATTERN.test(row.egressTag) ? row.egressTag : null;
    const relayId = typeof row.relayId === 'string' && RELAY_ID_PATTERN.test(row.relayId) ? row.relayId : null;
    if (relayId !== null && expectedRelayId !== undefined && relayId !== expectedRelayId)
        return rejected;
    const identityVerified = row.identityVerified === true &&
        relayId !== null &&
        expectedRelayId !== undefined &&
        relayId === expectedRelayId;
    return {
        sample: {
            rttMs: finiteNonNegative(row.rttMs) ?? p50Ms,
            p50Ms,
            rttvarMs,
            lossRate,
            scoreMs,
            egressTag,
            relayId,
            identityVerified,
        },
        identityRejected: false,
    };
}
function endpoint(value) {
    const row = value;
    if (typeof row?.relayId !== 'string' || !RELAY_ID_PATTERN.test(row.relayId))
        return null;
    if (typeof row.origin !== 'string' || validateEdgeProbeOrigin(row.origin) === null)
        return null;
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
    #identityRejectedRelays = new Set();
    #dialScopes = new Set();
    #localEgressTag = null;
    #vantagePenaltyMs;
    #happyEyeballsDelayMs;
    #probeRoundDeadlineMs;
    #probeAbort = null;
    constructor(opts) {
        this.opts = opts;
        this.#vantagePenaltyMs = finiteNonNegative(opts.vantagePenaltyMs) ?? DEFAULT_VANTAGE_PENALTY_MS;
        this.#happyEyeballsDelayMs = finiteNonNegative(opts.happyEyeballsDelayMs) ?? HAPPY_EYEBALLS_DELAY_MS;
        this.#probeRoundDeadlineMs = finiteNonNegative(opts.probeRoundDeadlineMs) ?? PROBE_ROUND_DEADLINE_MS;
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
        const now = Date.now();
        const health = this.#healthFor(relayId, now);
        if (health.lastSampleAt !== null && now - health.lastSampleAt > LOSS_SAMPLE_GAP_MS) {
            health.lossHighSince = null;
        }
        health.lastSampleAt = now;
        if (sample.lineKey !== undefined) {
            if (health.lineKey !== null && health.lineKey !== sample.lineKey)
                health.lossHighSince = null;
            health.lineKey = sample.lineKey;
        }
        if (sample.generation !== undefined && this.#receiver?.generation !== undefined &&
            sample.generation !== this.#receiver.generation) {
            health.lossHighSince = null;
            return;
        }
        const sentFrames = finiteNonNegative(sample.sentFrames);
        if (sentFrames !== null && sentFrames < MIN_LOSS_SAMPLE_FRAMES) {
            health.lossHighSince = null;
            return;
        }
        const lostFrames = finiteNonNegative(sample.lostFrames);
        const reported = finiteNonNegative(sample.lossRate);
        const lossRate = reported ?? (lostFrames !== null && sentFrames !== null && sentFrames > 0
            ? Math.min(1, lostFrames / sentFrames)
            : null);
        if (lossRate === null) {
            health.lossHighSince = null;
            return;
        }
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
                lastSampleAt: null,
                lineKey: null,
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
    #resetLossWindow(relayId) {
        const health = this.#health.get(relayId);
        if (health !== undefined)
            health.lossHighSince = null;
    }
    /** Reset the sustained-loss window for a relay edge (generation/route change). */
    resetDataPlaneWindow(relayId) {
        const health = this.#health.get(relayId);
        if (health === undefined)
            return;
        health.lossHighSince = null;
        health.lastSampleAt = null;
    }
    /** Current valid send-route line for one peer node, if any. */
    routeLine(nodeId) {
        const route = this.#routes.get(nodeId);
        if (route === undefined || route.expiresAt <= Date.now())
            return null;
        return { relayId: route.relayId, generation: route.generation };
    }
    /** Active send-route lines whose relay matches the given edge. */
    activeSendLines(relayId) {
        const now = Date.now();
        const out = [];
        const seen = new Set();
        for (const route of this.#routes.values()) {
            if (route.relayId !== relayId || route.expiresAt <= now)
                continue;
            const key = relayLineKey(route.relayId, route.generation);
            if (seen.has(key))
                continue;
            seen.add(key);
            out.push({ relayId: route.relayId, generation: route.generation });
        }
        return out;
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
        const onProbeTimer = () => {
            this.#timer = null;
            if (this.#receiver === null && Date.now() >= this.#recoveryUntil) {
                this.#offlineProbeStep = Math.min(this.#offlineProbeStep + 1, OFFLINE_BACKOFF_MS.length - 1);
            }
            this.refresh();
            this.#scheduleProbe();
        };
        this.#timer = setTimeout(onProbeTimer, period);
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
    trySendLine(bytes) {
        if (!this.#receivedCatalog)
            return null;
        const hdr = decodeFrameHeader(bytes);
        if (hdr === null)
            return null;
        const route = this.#routes.get(hdr.dstNodeId);
        if (route === undefined || route.expiresAt <= Date.now())
            return null;
        if (this.#identityRejectedRelays.has(route.relayId))
            return null;
        const blocked = this.#blocked.get(hdr.dstNodeId);
        if (blocked?.generation === route.generation && blocked.until > Date.now())
            return null;
        const sender = this.#senders.get(route.relayId);
        if (sender?.state !== 'open') {
            void this.#sender(route.relayId);
            return null;
        }
        try {
            sender.send(bytes, hdr.frameType !== PeerFrameType.DATA);
            this.#lastSendAt.set(route.relayId, Date.now());
            return { relayId: route.relayId, generation: route.generation };
        }
        catch {
            return null;
        }
    }
    trySend(bytes) {
        return this.trySendLine(bytes) !== null;
    }
    #ticket(relayId, purpose, epoch = this.#epoch, cancellation) {
        if (this.#identityRejectedRelays.has(relayId) || epoch !== this.#epoch || cancellation?.cancelled === true) {
            return Promise.resolve(null);
        }
        const requestId = randomBytes(12).toString('hex');
        return new Promise((resolve) => {
            let settled = false;
            let removeCancel = () => { };
            const done = (value) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                removeCancel();
                this.#tickets.delete(requestId);
                resolve(value);
            };
            const timer = setTimeout(() => done(null), 1800);
            timer.unref();
            this.#tickets.set(requestId, done);
            removeCancel = cancellation?.onCancel(() => done(null)) ?? (() => { });
            if (settled || epoch !== this.#epoch || cancellation?.cancelled === true) {
                done(null);
                return;
            }
            this.opts.control({ type: 'relay-ticket', requestId, relayId, purpose });
        });
    }
    #openReceiveAttempt(ep, epoch, cancellation) {
        if (this.#identityRejectedRelays.has(ep.relayId) || epoch !== this.#epoch || cancellation.cancelled)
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
        let challengeSettled = false;
        let challengeResolve = () => { };
        const challenge = new Promise((resolve) => { challengeResolve = resolve; });
        let readySettled = false;
        let readyResolve = () => { };
        const ready = new Promise((resolve) => { readyResolve = resolve; });
        let readyState = false;
        let authSent = false;
        let abandoned = false;
        let challengeTimer = null;
        let readyTimer = null;
        let removeCancel = () => { };
        const clearChallengeTimer = () => {
            if (challengeTimer !== null) {
                clearTimeout(challengeTimer);
                challengeTimer = null;
            }
        };
        const settleChallenge = (value) => {
            if (challengeSettled)
                return;
            challengeSettled = true;
            clearChallengeTimer();
            challengeResolve(value);
        };
        const settleReady = (value) => {
            if (readyTimer !== null) {
                clearTimeout(readyTimer);
                readyTimer = null;
            }
            if (readySettled)
                return;
            readySettled = true;
            if (value !== null)
                removeCancel();
            readyResolve(value);
        };
        const abandon = () => {
            if (abandoned)
                return;
            abandoned = true;
            removeCancel();
            clearChallengeTimer();
            if (readyTimer !== null) {
                clearTimeout(readyTimer);
                readyTimer = null;
            }
            settleChallenge(null);
            settleReady(null);
            try {
                ws.abandon();
            }
            catch { }
        };
        removeCancel = cancellation.onCancel(abandon);
        challengeTimer = setTimeout(() => {
            challengeTimer = null;
            settleChallenge(null);
            abandon();
        }, DIAL_CHALLENGE_TIMEOUT_MS);
        challengeTimer.unref();
        ws.on('error', () => { });
        ws.on('stall', (idleMs) => {
            if (ws === this.#receiver?.ws)
                this.reportTransportStall({ relayId: ep.relayId, idleMs });
        });
        ws.once('close', () => {
            if (!readyState) {
                settleChallenge(null);
                settleReady(null);
            }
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
                this.#resetLossWindow(ep.relayId);
                this.#currentMissStreak = 0;
                this.#recoveryUntil = now + RECOVERY_WINDOW_MS;
                this.#scheduleProbe();
                this.opts.receiveRouteChanged(null);
                this.refresh();
                this.#measure();
            }
        });
        ws.on('message', (data, binary) => {
            if (epoch !== this.#epoch || this.#identityRejectedRelays.has(ep.relayId)) {
                abandon();
                return;
            }
            if (abandoned)
                return;
            if (binary) {
                if (readyState) {
                    if (isHostedFrameBuffer(data))
                        this.opts.onHostedFrame?.(data);
                    else
                        this.opts.receive(data);
                }
                return;
            }
            try {
                const msg = JSON.parse(data.toString('utf8'));
                if (!authSent && msg['type'] === 'challenge' && typeof msg['challengeHex'] === 'string' && /^[a-f0-9]{64}$/.test(msg['challengeHex'])) {
                    if (!challengeSettled)
                        settleChallenge({ ep, ws, challengeHex: msg['challengeHex'] });
                }
                else if (!readyState && authSent && msg['type'] === 'ready' && msg['purpose'] === 'receive' && typeof msg['generation'] === 'number') {
                    readyState = true;
                    const rawMax = msg['maxFrameBytes'];
                    const maxFrameBytes = typeof rawMax === 'number' && Number.isInteger(rawMax) && rawMax >= 1200 ? rawMax : 1200;
                    this.#edgeMaxFrameBytes.set(ep.relayId, maxFrameBytes);
                    settleReady({ ws, generation: msg['generation'], stun: msg['stun'], maxFrameBytes });
                }
                else if (readyState && msg['type'] === 'drain' && ws === this.#receiver?.ws) {
                    this.#catalog.delete(ep.relayId);
                    this.#recoveryUntil = Date.now() + RECOVERY_WINDOW_MS;
                    this.#scheduleProbe();
                    this.refresh();
                    this.#measure();
                }
                else if (readyState && msg['type'] === 'relay-miss' && typeof msg['nodeId'] === 'string') {
                    const route = this.#routes.get(msg['nodeId']);
                    if (route?.relayId === ep.relayId)
                        this.#miss(route);
                }
            }
            catch { }
        });
        return {
            challenge,
            abandon,
            sendAuth: (ticket, challengeHex) => {
                if (abandoned || epoch !== this.#epoch || cancellation.cancelled || readyState || authSent)
                    return false;
                if (this.#identityRejectedRelays.has(ep.relayId)) {
                    abandon();
                    return false;
                }
                try {
                    const { publicKeyHex, privateKeyHex } = this.opts.identity;
                    ws.send(JSON.stringify({ type: 'auth', ticket, proof: signRelayEdgeProof(publicKeyHex, privateKeyHex, challengeHex, ticket) }));
                    authSent = true;
                    return true;
                }
                catch {
                    abandon();
                    return false;
                }
            },
            ready: (timeoutMs) => {
                if (abandoned || epoch !== this.#epoch || cancellation.cancelled) {
                    abandon();
                    return Promise.resolve(null);
                }
                if (!readySettled && readyTimer === null) {
                    readyTimer = setTimeout(() => {
                        readyTimer = null;
                        abandon();
                    }, timeoutMs);
                    readyTimer.unref();
                }
                return ready;
            },
        };
    }
    async #commitReceiveAttempt(attempt, opened, epoch, cancellation) {
        if (epoch !== this.#epoch || cancellation.cancelled || this.#identityRejectedRelays.has(opened.ep.relayId)) {
            attempt.abandon();
            return null;
        }
        const ticket = await this.#ticket(opened.ep.relayId, 'receive', epoch, cancellation);
        if (ticket === null || epoch !== this.#epoch || cancellation.cancelled || this.#identityRejectedRelays.has(opened.ep.relayId)) {
            attempt.abandon();
            return null;
        }
        if (!attempt.sendAuth(ticket, opened.challengeHex))
            return null;
        const dialed = await attempt.ready(DIAL_READY_TIMEOUT_MS);
        if (dialed === null || epoch !== this.#epoch || cancellation.cancelled || this.#identityRejectedRelays.has(opened.ep.relayId)) {
            attempt.abandon();
            return null;
        }
        return dialed;
    }
    async #dialSend(ep, epoch, cancellation) {
        if (this.#identityRejectedRelays.has(ep.relayId) || epoch !== this.#epoch || cancellation.cancelled)
            return null;
        const ticket = await this.#ticket(ep.relayId, 'send', epoch, cancellation);
        if (ticket === null || epoch !== this.#epoch || cancellation.cancelled || this.#identityRejectedRelays.has(ep.relayId))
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
            let settled = false;
            let ready = false;
            let authSent = false;
            let removeCancel = () => { };
            const timer = setTimeout(() => finish(null), DIAL_SEND_TIMEOUT_MS);
            timer.unref();
            const finish = (value) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                removeCancel();
                if (value === null) {
                    try {
                        ws.abandon();
                    }
                    catch { }
                }
                resolve(value);
            };
            removeCancel = cancellation.onCancel(() => finish(null));
            ws.on('error', () => { });
            ws.once('close', (code) => {
                if (!ready)
                    finish(null);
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
                if (epoch !== this.#epoch || (!ready && cancellation.cancelled) || this.#identityRejectedRelays.has(ep.relayId)) {
                    finish(null);
                    return;
                }
                if (binary)
                    return;
                try {
                    const msg = JSON.parse(data.toString('utf8'));
                    if (!authSent && msg['type'] === 'challenge' && typeof msg['challengeHex'] === 'string' && /^[a-f0-9]{64}$/.test(msg['challengeHex'])) {
                        if (epoch !== this.#epoch || cancellation.cancelled || this.#identityRejectedRelays.has(ep.relayId)) {
                            finish(null);
                            return;
                        }
                        try {
                            const { publicKeyHex, privateKeyHex } = this.opts.identity;
                            ws.send(JSON.stringify({ type: 'auth', ticket, proof: signRelayEdgeProof(publicKeyHex, privateKeyHex, msg['challengeHex'], ticket) }));
                            authSent = true;
                        }
                        catch {
                            finish(null);
                        }
                    }
                    else if (!ready && authSent && msg['type'] === 'ready' && msg['purpose'] === 'send' && typeof msg['generation'] === 'number') {
                        ready = true;
                        const rawMax = msg['maxFrameBytes'];
                        const maxFrameBytes = typeof rawMax === 'number' && Number.isInteger(rawMax) && rawMax >= 1200 ? rawMax : 1200;
                        this.#edgeMaxFrameBytes.set(ep.relayId, maxFrameBytes);
                        finish({ ws, generation: msg['generation'], stun: msg['stun'], maxFrameBytes });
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
        if (this.#identityRejectedRelays.has(relayId))
            return Promise.resolve(null);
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
        const cancellation = new DialCancellation();
        this.#dialScopes.add(cancellation);
        let established = false;
        const pending = this.#dialSend(endpoint, epoch, cancellation).then((opened) => {
            if (opened === null) {
                if (this.#epoch !== epoch)
                    return null;
                const failures = (this.#senderBackoff.get(relayId)?.failures ?? 0) + 1;
                const delay = Math.min(SENDER_FAIL_MAX_MS, SENDER_FAIL_BASE_MS * 2 ** (failures - 1));
                this.#senderBackoff.set(relayId, { failures, retryAt: Date.now() + delay });
                return null;
            }
            if (this.#epoch !== epoch || this.#identityRejectedRelays.has(relayId) || opened.ws.state !== 'open') {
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
            established = true;
            return opened.ws;
        }).finally(() => {
            this.#dialScopes.delete(cancellation);
            if (!established)
                cancellation.cancel();
            if (this.#dialing.get(relayId) === pending)
                this.#dialing.delete(relayId);
        });
        this.#dialing.set(relayId, pending);
        return pending;
    }
    #raceChallenge(candidates, epoch, cancellation) {
        return new Promise((resolve) => {
            let settled = false;
            let nextIndex = 0;
            let active = 0;
            let timer = null;
            const attempts = new Map();
            let removeCancel = () => { };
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
                removeCancel();
                resolve(value);
            };
            const abandonOthers = (winner) => {
                for (const attempt of [...attempts.keys()]) {
                    if (attempt !== winner)
                        attempt.abandon();
                }
                attempts.clear();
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
                }, this.#happyEyeballsDelayMs);
                timer.unref();
            };
            const launch = () => {
                if (settled || nextIndex >= candidates.length || epoch !== this.#epoch || cancellation.cancelled)
                    return;
                const ep = candidates[nextIndex++];
                const attempt = this.#openReceiveAttempt(ep, epoch, cancellation);
                if (attempt === null) {
                    if (nextIndex < candidates.length)
                        launch();
                    else
                        finish(null);
                    return;
                }
                attempts.set(attempt, ep);
                active += 1;
                void attempt.challenge.then((opened) => {
                    active -= 1;
                    if (settled) {
                        attempt.abandon();
                        return;
                    }
                    if (epoch !== this.#epoch || cancellation.cancelled) {
                        attempt.abandon();
                        abandonOthers(null);
                        finish(null);
                        return;
                    }
                    if (opened !== null) {
                        attempts.delete(attempt);
                        abandonOthers(attempt);
                        finish({ ep, attempt, opened });
                        return;
                    }
                    attempts.delete(attempt);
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
                armStagger();
            };
            removeCancel = cancellation.onCancel(() => {
                abandonOthers(null);
                finish(null);
            });
            launch();
        });
    }
    async #dialCandidates(candidates, epoch) {
        const allowed = candidates.filter((ep) => !this.#identityRejectedRelays.has(ep.relayId));
        if (allowed.length === 0)
            return null;
        const cancellation = new DialCancellation();
        this.#dialScopes.add(cancellation);
        try {
            let remaining = [...allowed];
            while (remaining.length > 0) {
                if (epoch !== this.#epoch || cancellation.cancelled)
                    return null;
                const winner = await this.#raceChallenge(remaining, epoch, cancellation);
                if (winner === null)
                    return null;
                remaining = remaining.filter((ep) => ep.relayId !== winner.ep.relayId);
                if (epoch !== this.#epoch || cancellation.cancelled)
                    return null;
                const dialed = await this.#commitReceiveAttempt(winner.attempt, winner.opened, epoch, cancellation);
                if (dialed !== null) {
                    if (epoch !== this.#epoch) {
                        try {
                            dialed.ws.close();
                        }
                        catch { }
                        return null;
                    }
                    return { selected: winner.ep, dialed };
                }
            }
            return null;
        }
        finally {
            this.#dialScopes.delete(cancellation);
            cancellation.cancel();
        }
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
        const roundDeadlineAt = Date.now() + this.#probeRoundDeadlineMs;
        const abort = new AbortController();
        this.#probeAbort = abort;
        const probeFn = this.opts.probeImpl ?? (async (origin, context) => {
            const result = await probeEdgeSampleResult(origin, {
                ...(context?.relayId === undefined ? {} : { expectedRelayId: context.relayId }),
                ...(context?.signal === undefined ? {} : { signal: context.signal }),
                ...(context?.deadlineAt === undefined ? {} : { deadlineAt: context.deadlineAt }),
            });
            return result.identityRejected ? { identityRejected: true } : result.sample;
        });
        const pending = (async () => {
            const endpoints = [...this.#catalog.values()];
            const rejectedThisRound = new Set();
            const probeOne = (ep) => {
                if (abort.signal.aborted || Date.now() >= roundDeadlineAt)
                    return Promise.resolve(null);
                return new Promise((resolve) => {
                    let settled = false;
                    let timer = null;
                    let onAbort = () => { };
                    const finish = (value) => {
                        if (settled)
                            return;
                        settled = true;
                        if (timer !== null)
                            clearTimeout(timer);
                        abort.signal.removeEventListener('abort', onAbort);
                        resolve(value);
                    };
                    onAbort = () => finish(null);
                    timer = setTimeout(() => finish(null), Math.max(0, roundDeadlineAt - Date.now()));
                    timer.unref();
                    abort.signal.addEventListener('abort', onAbort, { once: true });
                    try {
                        Promise.resolve(probeFn(ep.origin, { relayId: ep.relayId, signal: abort.signal, deadlineAt: roundDeadlineAt }))
                            .then((value) => finish(value), () => finish(null));
                    }
                    catch {
                        finish(null);
                    }
                });
            };
            const samples = await Promise.all(endpoints.map(async (ep) => {
                const raw = await probeOne(ep);
                const normalized = normalizeProbe(raw, ep.relayId);
                if (normalized.identityRejected)
                    rejectedThisRound.add(ep.relayId);
                return normalized.sample === null ? null : { ...ep, sample: normalized.sample };
            }));
            if (this.#epoch !== epoch)
                return;
            for (const relayId of rejectedThisRound)
                this.#identityRejectedRelays.add(relayId);
            for (const sample of samples) {
                if (sample !== null && sample.sample.identityVerified)
                    this.#identityRejectedRelays.delete(sample.relayId);
            }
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
                    ...(this.#identityRejectedRelays.has(relayId) ? { identityRejected: true } : {}),
                };
            });
            const now = Date.now();
            const alignedExists = samples.some((sample) => sample !== null && !mismatches.has(sample.relayId));
            const measured = samples.flatMap((sample) => {
                if (sample === null || this.#identityRejectedRelays.has(sample.relayId))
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
            const preferredRejected = preferredId !== null && this.#identityRejectedRelays.has(preferredId);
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
                    if (cooling || preferredRejected || !measured.some((sample) => sample.relayId === preferredId))
                        return;
                    candidates = [preferredEndpoint];
                }
                else {
                    const alternatives = measured.filter((sample) => sample.relayId !== preferredId);
                    candidates = preferredRejected
                        ? alternatives
                        : cooling ? [...alternatives, preferredEndpoint] : [preferredEndpoint, ...alternatives];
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
            const liveHealthy = old !== null && old.ws.state === 'open' && !this.#isEjected(old.relayId, now) ? old.relayId : null;
            if (liveHealthy !== null) {
                candidates = candidates.filter((candidate) => candidate.relayId !== liveHealthy);
                if (candidates.length === 0) {
                    this.#candidate = null;
                    return;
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
            this.#resetLossWindow(selected.relayId);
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
            if (this.#probeAbort === abort)
                this.#probeAbort = null;
            abort.abort();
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
        this.#probeAbort?.abort();
        this.#probeAbort = null;
        for (const scope of [...this.#dialScopes])
            scope.cancel();
        this.#dialScopes.clear();
        for (const waiter of this.#tickets.values())
            waiter(null);
        this.#tickets.clear();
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
        this.#identityRejectedRelays.clear();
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