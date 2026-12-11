import { readTelemetryState, ensureTelemetrySalt, markTelemetryPrompted, writeTelemetryProgress } from '../state-store.js';
import { isTelemetryHardDisabled, resolveTelemetryEndpoint } from './env.js';
import { OFFICIAL_PAIRING_ORIGIN } from '../official-pairing-origin.js';
import { MAX_TELEMETRY_BATCH_BYTES, MAX_TELEMETRY_BATCH_EVENTS, clampCounter, computeInstallHash, parseTelemetryBatch, utcDayKey, } from './schema.js';
const DEFAULT_INITIAL_HEARTBEAT_DELAY_MS = 15_000;
const DEFAULT_FLUSH_INTERVAL_MS = 60_000;
const DEFAULT_HEARTBEAT_CHECK_INTERVAL_MS = 15 * 60_000;
const DEFAULT_COUNTER_PERSIST_DELAY_MS = 5_000;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const ERROR_DEDUP_WINDOW_MS = 15 * 60_000;
const DAILY_ERROR_EVENT_CAP = 50;
const MAX_PENDING_QUEUE = 100;
const RECENT_PREVIEW_LIMIT = 20;
const BASE_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = 6 * 60 * 60_000;
function unrefTimer(handle) {
    if (handle !== null && typeof handle === 'object' && typeof handle.unref === 'function') {
        ;
        handle.unref();
    }
    return handle;
}
function defaultDailyCounters() {
    return {
        mobileVisits: 0,
        shareImageExports: 0,
        remoteUploads: 0,
        pushesSent: 0,
        cliSetupRuns: 0,
        cliStatusRuns: 0,
    };
}
function detectHardDisableReason(env, officialOrigin) {
    const zrTelemetry = env.ZR_TELEMETRY?.trim().toLowerCase();
    if (zrTelemetry === '0' || zrTelemetry === 'false' || zrTelemetry === 'off' || zrTelemetry === 'no') {
        return 'ZR_TELEMETRY';
    }
    const dnt = env.DO_NOT_TRACK?.trim().toLowerCase();
    if (dnt === '1' || dnt === 'true') {
        return 'DO_NOT_TRACK';
    }
    const envOrigin = env.ZR_OFFICIAL_PAIRING_ORIGIN?.trim().toLowerCase();
    if (envOrigin === 'none' || envOrigin === 'off') {
        return 'ZR_OFFICIAL_PAIRING_ORIGIN';
    }
    if (officialOrigin.trim() === '') {
        return 'no_official_origin';
    }
    return undefined;
}
const DEFAULT_CLOCK = {
    now: () => Date.now(),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle),
    setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
    clearInterval: (handle) => globalThis.clearInterval(handle),
};
export function createTelemetryClient(options) {
    const env = options.env ?? process.env;
    const officialOrigin = options.officialOrigin ?? OFFICIAL_PAIRING_ORIGIN;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const clock = options.clock ?? DEFAULT_CLOCK;
    const initialHeartbeatDelayMs = options.initialHeartbeatDelayMs ?? DEFAULT_INITIAL_HEARTBEAT_DELAY_MS;
    const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    const heartbeatCheckIntervalMs = options.heartbeatCheckIntervalMs ?? DEFAULT_HEARTBEAT_CHECK_INTERVAL_MS;
    const counterPersistDelayMs = Math.max(0, options.counterPersistDelayMs ?? DEFAULT_COUNTER_PERSIST_DELAY_MS);
    const fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    let started = false;
    let heartbeatTimer = null;
    let flushTimer = null;
    let periodicTimer = null;
    let counterPersistTimer = null;
    let activeFetchController = null;
    let flushing = null;
    let queue = [];
    const recentPayloads = [];
    let consecutiveFailures = 0;
    let nextAllowedSendAt = 0;
    let currentUtcDay = utcDayKey(new Date(clock.now()));
    let lastHeartbeatDay = null;
    let dailyCounters = defaultDailyCounters();
    let countersDirty = false;
    try {
        const persisted = readTelemetryState(options.stateFile);
        if (persisted.telemetryLastHeartbeatDay !== undefined) {
            lastHeartbeatDay = persisted.telemetryLastHeartbeatDay;
        }
        if (persisted.telemetryDailyCounters !== undefined) {
            dailyCounters = { ...persisted.telemetryDailyCounters };
        }
    }
    catch {
        // Degrade to empty in-memory progress if state cannot be read
    }
    let optOutLatch = false;
    let ackSeq = 0;
    let dailyErrorCount = 0;
    const errorSeenAt = new Map();
    let devicesSeeded = false;
    let lastPairedMobile = false;
    let lastPairedDesktop = false;
    const lastSeenByDeviceId = new Map();
    function readPersistedFlags() {
        try {
            const persisted = readTelemetryState(options.stateFile);
            return {
                prompted: persisted.telemetryPrompted,
                persistedOptOut: persisted.telemetryOptOut,
            };
        }
        catch {
            return { prompted: false, persistedOptOut: false };
        }
    }
    function resolveEffectiveState() {
        let configEnabled = false;
        try {
            configEnabled = options.getEnabled() === true;
        }
        catch {
            configEnabled = false;
        }
        const envDisabled = isTelemetryHardDisabled(env, officialOrigin);
        const envDisabledReason = envDisabled ? detectHardDisableReason(env, officialOrigin) : undefined;
        const endpoint = envDisabled ? null : resolveTelemetryEndpoint(env, officialOrigin);
        const { prompted, persistedOptOut } = readPersistedFlags();
        const optedOut = persistedOptOut || optOutLatch;
        const enabled = configEnabled && !optedOut;
        const canTransmit = enabled && !envDisabled && endpoint !== null && prompted;
        return {
            enabled,
            configEnabled,
            envDisabled,
            ...(envDisabledReason !== undefined ? { envDisabledReason } : {}),
            prompted,
            persistedOptOut,
            optedOut,
            endpoint,
            canTransmit,
        };
    }
    function rollDayIfNeeded() {
        const today = utcDayKey(new Date(clock.now()));
        if (today === currentUtcDay)
            return;
        currentUtcDay = today;
        dailyErrorCount = 0;
        errorSeenAt.clear();
    }
    function cancelCounterPersistTimer() {
        if (counterPersistTimer !== null) {
            clock.clearTimeout(counterPersistTimer);
            counterPersistTimer = null;
        }
    }
    function persistDirtyCounters() {
        if (!countersDirty || optOutLatch)
            return;
        const state = resolveEffectiveState();
        if (!state.enabled || state.envDisabled || state.persistedOptOut || !state.prompted)
            return;
        try {
            writeTelemetryProgress(options.stateFile, { dailyCounters: { ...dailyCounters } });
            countersDirty = false;
        }
        catch {
            // Best-effort counter persistence; never throw to caller
        }
    }
    function scheduleCounterPersist() {
        if (!countersDirty || counterPersistTimer !== null)
            return;
        counterPersistTimer = unrefTimer(clock.setTimeout(() => {
            counterPersistTimer = null;
            persistDirtyCounters();
        }, counterPersistDelayMs));
    }
    function cancelTimers() {
        if (heartbeatTimer !== null) {
            clock.clearTimeout(heartbeatTimer);
            heartbeatTimer = null;
        }
        if (flushTimer !== null) {
            clock.clearTimeout(flushTimer);
            flushTimer = null;
        }
        if (periodicTimer !== null) {
            clock.clearInterval(periodicTimer);
            periodicTimer = null;
        }
        cancelCounterPersistTimer();
    }
    function clearRuntimePendingState() {
        cancelTimers();
        if (activeFetchController !== null) {
            activeFetchController.abort();
            activeFetchController = null;
        }
        queue = [];
        consecutiveFailures = 0;
        nextAllowedSendAt = 0;
        dailyCounters = defaultDailyCounters();
        countersDirty = false;
        dailyErrorCount = 0;
        errorSeenAt.clear();
    }
    function purgePendingState() {
        clearRuntimePendingState();
        try {
            if (readTelemetryState(options.stateFile).telemetryDailyCounters !== undefined) {
                writeTelemetryProgress(options.stateFile, { dailyCounters: null });
            }
        }
        catch {
            // Best-effort clear on disk; never throw on opt-out
        }
    }
    function buildHeartbeatEvent(snap) {
        const mobileFlag = snap.flags.hasMobilePaired || (devicesSeeded && lastPairedMobile);
        const desktopFlag = snap.flags.hasDesktopClientPaired || (devicesSeeded && lastPairedDesktop);
        return {
            type: 'heartbeat',
            pluginVersion: snap.pluginVersion,
            dshMinor: snap.dshMinor,
            platform: snap.platform,
            arch: snap.arch,
            role: snap.role,
            gatewayKind: snap.gatewayKind,
            ingressMode: snap.ingressMode,
            flags: {
                ...snap.flags,
                hasMobilePaired: mobileFlag,
                hasDesktopClientPaired: desktopFlag,
            },
            buckets: { ...snap.buckets },
            dailyCounters: {
                mobileVisits: clampCounter(dailyCounters.mobileVisits),
                shareImageExports: clampCounter(dailyCounters.shareImageExports),
                remoteUploads: clampCounter(dailyCounters.remoteUploads),
                pushesSent: clampCounter(dailyCounters.pushesSent),
                cliSetupRuns: clampCounter(dailyCounters.cliSetupRuns),
                cliStatusRuns: clampCounter(dailyCounters.cliStatusRuns),
            },
        };
    }
    function enqueueEvent(event) {
        if (queue.length >= MAX_PENDING_QUEUE) {
            const nonHeartbeatIndex = queue.findIndex((item) => item.type !== 'heartbeat');
            if (nonHeartbeatIndex >= 0)
                queue.splice(nonHeartbeatIndex, 1);
            else
                queue.shift();
        }
        queue.push(event);
    }
    function maybeEnqueueHeartbeat(forceCheck = false) {
        const state = resolveEffectiveState();
        if (!state.canTransmit)
            return false;
        if (clock.now() < nextAllowedSendAt)
            return false;
        rollDayIfNeeded();
        if (!forceCheck && lastHeartbeatDay === currentUtcDay)
            return false;
        if (lastHeartbeatDay === currentUtcDay)
            return false;
        const hb = buildHeartbeatEvent(options.getSnapshot());
        try {
            writeTelemetryProgress(options.stateFile, { lastHeartbeatDay: currentUtcDay, dailyCounters: null });
        }
        catch {
            return false;
        }
        lastHeartbeatDay = currentUtcDay;
        dailyCounters = defaultDailyCounters();
        countersDirty = false;
        cancelCounterPersistTimer();
        enqueueEvent(hb);
        return true;
    }
    function scheduleFlush(delayMs = flushIntervalMs) {
        if (!started)
            return;
        const state = resolveEffectiveState();
        if (!state.canTransmit)
            return;
        if (flushTimer !== null)
            return;
        const effectiveDelay = Math.max(0, delayMs);
        flushTimer = unrefTimer(clock.setTimeout(() => {
            flushTimer = null;
            void flush();
        }, effectiveDelay));
    }
    function scheduleHeartbeatLoop() {
        if (!started)
            return;
        const state = resolveEffectiveState();
        if (!state.canTransmit)
            return;
        rollDayIfNeeded();
        if (lastHeartbeatDay !== currentUtcDay && heartbeatTimer === null) {
            heartbeatTimer = unrefTimer(clock.setTimeout(() => {
                heartbeatTimer = null;
                void (async () => {
                    if (options.refreshGatewayDevices !== undefined) {
                        try {
                            const devices = await options.refreshGatewayDevices();
                            if (devices !== undefined)
                                observeGatewayDevices(devices);
                        }
                        catch {
                            // Silent degrade
                        }
                    }
                    maybeEnqueueHeartbeat();
                    await flush();
                })();
            }, Math.max(0, initialHeartbeatDelayMs)));
        }
        if (periodicTimer === null) {
            periodicTimer = unrefTimer(clock.setInterval(() => {
                void (async () => {
                    const current = resolveEffectiveState();
                    if (!current.canTransmit) {
                        purgePendingState();
                        return;
                    }
                    if (options.refreshGatewayDevices !== undefined) {
                        try {
                            const devices = await options.refreshGatewayDevices();
                            if (devices !== undefined)
                                observeGatewayDevices(devices);
                        }
                        catch {
                            // Silent degrade
                        }
                    }
                    if (maybeEnqueueHeartbeat()) {
                        await flush();
                    }
                })();
            }, Math.max(1000, heartbeatCheckIntervalMs)));
        }
    }
    function takeBatchSlice(installHash) {
        if (queue.length === 0)
            return null;
        const slice = [];
        while (queue.length > 0 && slice.length < MAX_TELEMETRY_BATCH_EVENTS) {
            const candidate = queue[0];
            const nextEvents = [...slice, candidate];
            const probe = {
                schemaVersion: 1,
                installHash,
                events: nextEvents,
            };
            if (Buffer.byteLength(JSON.stringify(probe), 'utf8') > MAX_TELEMETRY_BATCH_BYTES) {
                if (slice.length === 0) {
                    queue.shift();
                    continue;
                }
                break;
            }
            slice.push(candidate);
            queue.shift();
        }
        if (slice.length === 0)
            return null;
        return parseTelemetryBatch({
            schemaVersion: 1,
            installHash,
            events: slice,
        });
    }
    function recordFailureBackoff() {
        const backoff = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * (2 ** Math.min(consecutiveFailures, 10)));
        consecutiveFailures += 1;
        nextAllowedSendAt = clock.now() + backoff;
    }
    function recordRecentPayload(entry) {
        recentPayloads.unshift(entry);
        if (recentPayloads.length > RECENT_PREVIEW_LIMIT) {
            recentPayloads.length = RECENT_PREVIEW_LIMIT;
        }
    }
    async function runFlush(forceHeartbeatCheck = false) {
        const state = resolveEffectiveState();
        if (!state.canTransmit || state.endpoint === null) {
            if (!state.enabled || state.envDisabled || state.persistedOptOut || optOutLatch)
                purgePendingState();
            return;
        }
        if (forceHeartbeatCheck)
            maybeEnqueueHeartbeat(true);
        if (queue.length === 0)
            return;
        if (clock.now() < nextAllowedSendAt)
            return;
        let salt;
        try {
            salt = ensureTelemetrySalt(options.stateFile);
        }
        catch {
            return;
        }
        while (queue.length > 0) {
            const freshState = resolveEffectiveState();
            if (!freshState.canTransmit || freshState.endpoint === null) {
                if (!freshState.enabled || freshState.envDisabled || freshState.persistedOptOut || optOutLatch)
                    purgePendingState();
                return;
            }
            if (clock.now() < nextAllowedSendAt)
                return;
            const nowDate = new Date(clock.now());
            const installHash = computeInstallHash(salt, nowDate);
            const batch = takeBatchSlice(installHash);
            if (batch === null)
                continue;
            const controller = new AbortController();
            activeFetchController = controller;
            const timeoutHandle = unrefTimer(clock.setTimeout(() => {
                controller.abort();
            }, fetchTimeoutMs));
            const attemptAt = clock.now();
            try {
                const res = await fetchImpl(freshState.endpoint, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(batch),
                    redirect: 'error',
                    signal: controller.signal,
                });
                if (!res.ok) {
                    recordRecentPayload({
                        sentAt: attemptAt,
                        endpoint: freshState.endpoint,
                        outcome: 'http_error',
                        httpStatus: res.status,
                        batch,
                    });
                    recordFailureBackoff();
                    // Silent drop without backfill on HTTP failure
                    queue = [];
                    return;
                }
                consecutiveFailures = 0;
                nextAllowedSendAt = 0;
                recordRecentPayload({
                    sentAt: attemptAt,
                    endpoint: freshState.endpoint,
                    outcome: 'ok',
                    httpStatus: res.status,
                    batch,
                });
            }
            catch {
                recordRecentPayload({
                    sentAt: attemptAt,
                    endpoint: freshState.endpoint,
                    outcome: 'network_error',
                    batch,
                });
                recordFailureBackoff();
                // Silent drop without backfill on network/timeout failure
                queue = [];
                return;
            }
            finally {
                clock.clearTimeout(timeoutHandle);
                if (activeFetchController === controller) {
                    activeFetchController = null;
                }
            }
        }
    }
    async function flush(flushOptions) {
        if (flushing !== null)
            return await flushing;
        const p = runFlush(flushOptions?.forceHeartbeatCheck === true).finally(() => {
            if (flushing === p)
                flushing = null;
        });
        flushing = p;
        return await p;
    }
    function start() {
        started = true;
        refreshConfig();
    }
    function stop() {
        started = false;
        persistDirtyCounters();
        clearRuntimePendingState();
    }
    function refreshConfig() {
        const state = resolveEffectiveState();
        if (!state.enabled || state.envDisabled || state.persistedOptOut || optOutLatch) {
            purgePendingState();
            return;
        }
        if (!started || !state.canTransmit) {
            persistDirtyCounters();
            cancelTimers();
            return;
        }
        scheduleHeartbeatLoop();
        if (queue.length > 0 && clock.now() >= nextAllowedSendAt) {
            scheduleFlush(0);
        }
    }
    function recordSetupStep(input) {
        try {
            const state = resolveEffectiveState();
            if (!state.canTransmit)
                return;
            if (clock.now() < nextAllowedSendAt)
                return;
            const snap = options.getSnapshot();
            const event = {
                type: 'setup_step',
                flowId: input.flowId,
                surface: input.surface,
                role: input.role ?? snap.role,
                path: input.path,
                stage: input.stage,
                outcome: input.outcome,
                ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
                ...(input.durationBucket !== undefined ? { durationBucket: input.durationBucket } : {}),
            };
            enqueueEvent(event);
            scheduleFlush();
        }
        catch {
            // Never propagate telemetry errors to caller
        }
    }
    function recordError(input) {
        try {
            const state = resolveEffectiveState();
            if (!state.canTransmit)
                return;
            if (clock.now() < nextAllowedSendAt)
                return;
            rollDayIfNeeded();
            const now = clock.now();
            const key = `${input.subsystem}|${input.errorCode}|${input.httpStatus ?? ''}`;
            const queuedExisting = queue.find((item) => (item.type === 'error'
                && item.subsystem === input.subsystem
                && item.errorCode === input.errorCode
                && item.httpStatus === input.httpStatus));
            if (queuedExisting !== undefined) {
                if (queuedExisting.count < 1000)
                    queuedExisting.count += 1;
                return;
            }
            const lastSeen = errorSeenAt.get(key);
            if (lastSeen !== undefined && now - lastSeen < ERROR_DEDUP_WINDOW_MS) {
                return;
            }
            if (dailyErrorCount >= DAILY_ERROR_EVENT_CAP)
                return;
            dailyErrorCount += 1;
            errorSeenAt.set(key, now);
            const snap = options.getSnapshot();
            const event = {
                type: 'error',
                subsystem: input.subsystem,
                errorCode: input.errorCode,
                ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
                count: 1,
                pluginVersion: snap.pluginVersion,
                dshMinor: snap.dshMinor,
                platform: snap.platform,
                role: snap.role,
            };
            enqueueEvent(event);
            scheduleFlush();
        }
        catch {
            // Never propagate telemetry errors to caller
        }
    }
    function incrementCounter(key, delta = 1) {
        try {
            const state = resolveEffectiveState();
            if (!state.enabled || state.envDisabled || state.persistedOptOut || optOutLatch || !state.prompted)
                return;
            rollDayIfNeeded();
            const step = Number.isFinite(delta) ? Math.max(0, Math.trunc(delta)) : 0;
            if (step === 0)
                return;
            const prev = dailyCounters[key];
            const next = clampCounter(prev + step);
            if (next === prev)
                return;
            dailyCounters[key] = next;
            countersDirty = true;
            scheduleCounterPersist();
        }
        catch {
            // Never propagate telemetry errors to caller
        }
    }
    function observeGatewayDevices(devices) {
        try {
            const state = resolveEffectiveState();
            if (!state.enabled || state.envDisabled || state.persistedOptOut || optOutLatch || !state.prompted)
                return;
            rollDayIfNeeded();
            let mobile = false;
            let desktop = false;
            const prevVisits = dailyCounters.mobileVisits;
            for (const dev of devices) {
                if (typeof dev.id !== 'string' || dev.id === '')
                    continue;
                if (dev.role === 'desktop-client') {
                    desktop = true;
                    continue;
                }
                mobile = true;
                const lastSeen = typeof dev.lastSeen === 'number' && Number.isFinite(dev.lastSeen) ? dev.lastSeen : 0;
                if (lastSeen <= 0)
                    continue;
                const prev = lastSeenByDeviceId.get(dev.id);
                if (devicesSeeded && (prev === undefined || lastSeen > prev)) {
                    dailyCounters.mobileVisits = clampCounter(dailyCounters.mobileVisits + 1);
                }
                lastSeenByDeviceId.set(dev.id, lastSeen);
            }
            devicesSeeded = true;
            lastPairedMobile = mobile;
            lastPairedDesktop = desktop;
            if (dailyCounters.mobileVisits > prevVisits) {
                countersDirty = true;
                scheduleCounterPersist();
            }
        }
        catch {
            // Never propagate telemetry errors to caller
        }
    }
    function preview() {
        const state = resolveEffectiveState();
        let existingSalt;
        try {
            existingSalt = readTelemetryState(options.stateFile).telemetrySalt;
        }
        catch {
            existingSalt = undefined;
        }
        const effectiveEnabled = state.enabled && !state.envDisabled && state.endpoint !== null;
        const installHashPreview = effectiveEnabled && existingSalt !== undefined
            ? computeInstallHash(existingSalt, new Date(clock.now()))
            : undefined;
        let nextSampleBatch = null;
        if (effectiveEnabled) {
            const sampleHash = installHashPreview ?? '0000000000000000';
            nextSampleBatch = parseTelemetryBatch({
                schemaVersion: 1,
                installHash: sampleHash,
                events: [buildHeartbeatEvent(options.getSnapshot())],
            });
        }
        return {
            ok: true,
            enabled: state.enabled,
            effectiveEnabled,
            optedOut: state.optedOut,
            prompted: state.prompted,
            envDisabled: state.envDisabled,
            ...(state.envDisabledReason !== undefined ? { envDisabledReason: state.envDisabledReason } : {}),
            endpoint: state.endpoint,
            ...(installHashPreview !== undefined ? { installHashPreview } : {}),
            recentPayloads: recentPayloads.map((item) => ({
                sentAt: item.sentAt,
                endpoint: item.endpoint,
                outcome: item.outcome,
                ...(item.httpStatus !== undefined ? { httpStatus: item.httpStatus } : {}),
                batch: item.batch,
            })),
            pendingCount: queue.length,
            nextSampleBatch,
        };
    }
    async function ack(input) {
        const mySeq = ++ackSeq;
        const shouldPersist = input.persist !== false;
        if (!input.enabled) {
            optOutLatch = true;
            purgePendingState();
            let optOutPersisted = false;
            try {
                writeTelemetryProgress(options.stateFile, { dailyCounters: null, optOut: true });
                optOutPersisted = true;
            }
            catch {
                // Best-effort opt-out marker on disk; main config write still runs below
            }
            let saved = true;
            if (shouldPersist && options.setEnabled !== undefined) {
                try {
                    saved = Boolean(await options.setEnabled(false));
                }
                catch {
                    saved = false;
                }
            }
            const after = resolveEffectiveState();
            const persistedOnDisk = optOutPersisted || !after.configEnabled;
            const persisted = saved && persistedOnDisk;
            let applied = mySeq === ackSeq && persisted && !after.enabled;
            if (applied && input.disclosed === true && !after.prompted) {
                try {
                    markTelemetryPrompted(options.stateFile, true);
                }
                catch {
                    applied = false;
                }
            }
            if (mySeq === ackSeq) {
                optOutLatch = true;
                purgePendingState();
            }
            return {
                ...preview(),
                persisted,
                applied,
            };
        }
        let saved = true;
        if (shouldPersist && options.setEnabled !== undefined) {
            try {
                saved = Boolean(await options.setEnabled(true));
            }
            catch {
                saved = false;
            }
        }
        const after = resolveEffectiveState();
        let applied = mySeq === ackSeq && saved && after.configEnabled && !after.envDisabled;
        if (applied) {
            try {
                writeTelemetryProgress(options.stateFile, {
                    optOut: false,
                    ...(input.disclosed === true && !after.prompted ? { prompted: true } : {}),
                });
            }
            catch {
                applied = false;
            }
        }
        if (applied) {
            optOutLatch = false;
            refreshConfig();
        }
        return {
            ...preview(),
            persisted: saved && applied,
            applied,
        };
    }
    return {
        start,
        stop,
        refreshConfig,
        flush,
        preview,
        ack,
        recordSetupStep,
        recordError,
        incrementCounter,
        observeGatewayDevices,
    };
}
//# sourceMappingURL=client.js.map