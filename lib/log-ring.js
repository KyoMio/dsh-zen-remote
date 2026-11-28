import { format } from 'node:util';
const LEVEL_RANK = { debug: 0, info: 1, warn: 2 };
function effectiveLevel(minLevel) {
    try {
        const level = minLevel?.();
        if (level !== undefined && LEVEL_RANK[level] !== undefined)
            return level;
    }
    catch { }
    return 'info';
}
const MAX_MSG_CHARS = 512;
/**
 * Create one bounded log ring. `cap` defaults to 300 entries — a full debug
 * session of lifecycle lines plus a healthy share of warnings, while keeping
 * the report a fixed small size. A cap below 1 is clamped to 1.
 */
export function createLogRing(cap = 300, minLevel) {
    const capacity = Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : 1;
    const entries = [];
    return {
        push(level, formatText, ...args) {
            if (LEVEL_RANK[level] < LEVEL_RANK[effectiveLevel(minLevel)])
                return;
            let msg;
            try {
                msg = args.length === 0 ? String(formatText) : format(formatText, ...args);
            }
            catch {
                msg = String(formatText);
            }
            if (msg.length > MAX_MSG_CHARS)
                msg = msg.slice(0, MAX_MSG_CHARS);
            entries.push({ t: new Date().toISOString(), level, msg });
            if (entries.length > capacity)
                entries.splice(0, entries.length - capacity);
        },
        snapshot() {
            return entries.map((entry) => ({ ...entry }));
        },
    };
}
/** The double-writer the apply() wiring funnels its logging through: every
 * line reaches the context logger (unchanged behavior, unchanged call
 * sites) AND the ring (the debug report's source). A ring failure is
 * swallowed; a logger failure propagates exactly as it did before this
 * module existed. `minLevel` gates a whole line — below the threshold it
 * reaches NEITHER the logger nor the ring; the same getter drives the
 * ring's own push filter, so the two paths can never disagree. */
export function createPluginLog(ring, logger, minLevel) {
    const write = (level, method, formatText, args) => {
        if (LEVEL_RANK[level] < LEVEL_RANK[effectiveLevel(minLevel)])
            return;
        logger?.[method]?.(formatText, ...args);
        try {
            ring.push(level, formatText, ...args);
        }
        catch { }
    };
    return {
        debug(formatText, ...args) { write('debug', 'debug', formatText, args); },
        info(formatText, ...args) { write('info', 'info', formatText, args); },
        warn(formatText, ...args) { write('warn', 'warn', formatText, args); },
    };
}
//# sourceMappingURL=log-ring.js.map