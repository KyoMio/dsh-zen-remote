import { readFileSync, renameSync } from 'node:fs';
import { basename } from 'node:path';
import { isVirtual } from './virtual-id.js';
import { ensureSharesMigrated, readStateFile, STATE_FILE_NAME, writeStateFile } from './state-store.js';
const FILE_VERSION = 1;
const DEFAULT_IDLE_HOURS = 48;
const MAX_IDLE_HOURS = 8760;
const HOUR_MS = 3_600_000;
const MAX_ID_LENGTH = 200;
const MAX_ANCESTOR_DEPTH = 16;
const ACTIVITY_FLUSH_INTERVAL_MS = 60_000;
function isValidId(id) {
    return typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH;
}
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
}
function normalizeIdleHours(hours) {
    return typeof hours === 'number' && Number.isFinite(hours) && hours > 0 && hours <= MAX_IDLE_HOURS
        ? hours
        : DEFAULT_IDLE_HOURS;
}
export function createShareStore(options) {
    const file = options.file;
    const now = options.now ?? Date.now;
    let idleHours = normalizeIdleHours(options.idleHours);
    const sessions = new Map();
    const activityFlushedAt = new Map();
    const listeners = new Set();
    let lastWriteError;
    const isStateFile = basename(file) === STATE_FILE_NAME;
    if (isStateFile) {
        try {
            ensureSharesMigrated(file);
        }
        catch {
        }
        const state = readStateFile(file);
        if (state.sessions !== undefined) {
            for (const [id, value] of Object.entries(state.sessions)) {
                if (!isValidId(id) || !isPlainObject(value))
                    continue;
                const { sharedAt, lastActivityAt } = value;
                if (!isFiniteNumber(sharedAt) || !isFiniteNumber(lastActivityAt))
                    continue;
                sessions.set(id, { sharedAt, lastActivityAt, busy: false });
            }
        }
    }
    else {
        let raw = null;
        try {
            raw = readFileSync(file, 'utf8');
        }
        catch {
            raw = null;
        }
        if (raw !== null) {
            let parsed;
            try {
                parsed = JSON.parse(raw);
            }
            catch {
                parsed = undefined;
            }
            if (isPlainObject(parsed) && parsed.version === FILE_VERSION && isPlainObject(parsed.sessions)) {
                for (const [id, value] of Object.entries(parsed.sessions)) {
                    if (!isValidId(id) || !isPlainObject(value))
                        continue;
                    const { sharedAt, lastActivityAt } = value;
                    if (!isFiniteNumber(sharedAt) || !isFiniteNumber(lastActivityAt))
                        continue;
                    sessions.set(id, { sharedAt, lastActivityAt, busy: false });
                }
            }
            else {
                try {
                    renameSync(file, `${file}.corrupt-${now()}`);
                }
                catch {
                }
            }
        }
    }
    function emit(event) {
        for (const listener of [...listeners]) {
            try {
                listener(event);
            }
            catch {
            }
        }
    }
    function persist() {
        const fileSessions = Object.create(null);
        for (const [id, row] of sessions) {
            fileSessions[id] = { sharedAt: row.sharedAt, lastActivityAt: row.lastActivityAt };
        }
        try {
            writeStateFile(file, (current) => ({ ...current, version: FILE_VERSION, sessions: fileSessions }));
            lastWriteError = undefined;
        }
        catch (error) {
            lastWriteError = error;
        }
    }
    function flushActivity(id, t) {
        const flushedAt = activityFlushedAt.get(id);
        if (flushedAt !== undefined && t - flushedAt < ACTIVITY_FLUSH_INTERVAL_MS)
            return;
        activityFlushedAt.set(id, t);
        persist();
    }
    const store = {
        share(sessionId) {
            if (isVirtual(sessionId))
                return false;
            if (!isValidId(sessionId))
                return false;
            const t = now();
            const existing = sessions.get(sessionId);
            if (existing !== undefined) {
                existing.lastActivityAt = t;
                activityFlushedAt.set(sessionId, t);
                persist();
                return false;
            }
            sessions.set(sessionId, { sharedAt: t, lastActivityAt: t, busy: false });
            activityFlushedAt.set(sessionId, t);
            persist();
            emit({ type: 'shared', sessionId });
            return true;
        },
        unshare(sessionId, reason) {
            if (!isValidId(sessionId) || !sessions.has(sessionId))
                return false;
            sessions.delete(sessionId);
            activityFlushedAt.delete(sessionId);
            persist();
            emit({ type: 'unshared', sessionId, reason });
            return true;
        },
        isShared(sessionId) {
            return isValidId(sessionId) && sessions.has(sessionId);
        },
        isAccessible(sessionId, parentOf) {
            if (!isValidId(sessionId))
                return false;
            if (sessions.has(sessionId))
                return true;
            const seen = new Set([sessionId]);
            let current = sessionId;
            for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
                let parent;
                try {
                    parent = parentOf(current);
                }
                catch {
                    return false;
                }
                if (parent === undefined || !isValidId(parent))
                    return false;
                if (seen.has(parent))
                    return false;
                seen.add(parent);
                if (sessions.has(parent))
                    return true;
                current = parent;
            }
            return false;
        },
        touch(sessionId) {
            const row = isValidId(sessionId) ? sessions.get(sessionId) : undefined;
            if (row === undefined)
                return;
            const t = now();
            row.lastActivityAt = t;
            flushActivity(sessionId, t);
        },
        setBusy(sessionId, busy) {
            const row = isValidId(sessionId) ? sessions.get(sessionId) : undefined;
            if (row === undefined || row.busy === busy)
                return;
            row.busy = busy;
            if (!busy) {
                const t = now();
                row.lastActivityAt = t;
                flushActivity(sessionId, t);
            }
        },
        sweep() {
            const t = now();
            const idleMs = idleHours * HOUR_MS;
            const expired = [];
            for (const [id, row] of sessions) {
                if (!row.busy && t - row.lastActivityAt >= idleMs)
                    expired.push(id);
            }
            expired.sort();
            for (const id of expired)
                store.unshare(id, 'idle');
            return expired;
        },
        remainingMs(sessionId) {
            const row = isValidId(sessionId) ? sessions.get(sessionId) : undefined;
            if (row === undefined)
                return undefined;
            if (row.busy)
                return Infinity;
            return Math.max(0, row.lastActivityAt + idleHours * HOUR_MS - now());
        },
        list() {
            return [...sessions.entries()]
                .map(([id, row]) => ({
                sessionId: id,
                sharedAt: row.sharedAt,
                lastActivityAt: row.lastActivityAt,
                busy: row.busy,
            }))
                .sort((a, b) => a.sharedAt - b.sharedAt || (a.sessionId < b.sessionId ? -1 : 1));
        },
        setIdleHours(hours) {
            if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0 || hours > MAX_IDLE_HOURS) {
                return;
            }
            idleHours = hours;
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
    };
    Object.defineProperty(store, 'lastWriteError', {
        get: () => lastWriteError,
        enumerable: false,
    });
    return store;
}
//# sourceMappingURL=share-store.js.map