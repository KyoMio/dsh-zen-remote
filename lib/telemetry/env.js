import { OFFICIAL_PAIRING_ORIGIN } from '../official-pairing-origin.js';
export const TELEMETRY_EVENTS_PATH = '/api/v1/telemetry/events';
const FALSE_WORDS = new Set(['0', 'false', 'off', 'no']);
const DNT_WORDS = new Set(['1', 'true']);
const DISABLED_ORIGIN_WORDS = new Set(['none', 'off']);
function parseSafeTelemetryUrl(raw) {
    try {
        const parsed = new URL(raw);
        if (parsed.username !== '' || parsed.password !== '')
            return null;
        if (parsed.protocol === 'https:')
            return parsed;
        if (parsed.protocol === 'http:'
            && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')) {
            return parsed;
        }
        return null;
    }
    catch {
        return null;
    }
}
export function isTelemetryHardDisabled(env = process.env, officialOrigin = OFFICIAL_PAIRING_ORIGIN) {
    const zrTelemetry = env.ZR_TELEMETRY?.trim().toLowerCase();
    if (zrTelemetry !== undefined && FALSE_WORDS.has(zrTelemetry))
        return true;
    const dnt = env.DO_NOT_TRACK?.trim().toLowerCase();
    if (dnt !== undefined && DNT_WORDS.has(dnt))
        return true;
    const envOrigin = env.ZR_OFFICIAL_PAIRING_ORIGIN?.trim().toLowerCase();
    if (envOrigin !== undefined && DISABLED_ORIGIN_WORDS.has(envOrigin))
        return true;
    if (officialOrigin.trim() === '')
        return true;
    return false;
}
export function resolveTelemetryEndpoint(env = process.env, officialOrigin = OFFICIAL_PAIRING_ORIGIN) {
    if (isTelemetryHardDisabled(env, officialOrigin))
        return null;
    const explicitEndpoint = env.ZR_TELEMETRY_ENDPOINT?.trim();
    if (explicitEndpoint !== undefined && explicitEndpoint !== '') {
        const parsed = parseSafeTelemetryUrl(explicitEndpoint);
        if (parsed === null)
            return null;
        if (parsed.pathname === '' || parsed.pathname === '/') {
            return `${parsed.origin}${TELEMETRY_EVENTS_PATH}`;
        }
        return `${parsed.origin}${parsed.pathname}`;
    }
    const runtimeOriginRaw = env.ZR_OFFICIAL_PAIRING_ORIGIN?.trim();
    const originCandidate = runtimeOriginRaw !== undefined && runtimeOriginRaw !== ''
        ? runtimeOriginRaw
        : officialOrigin.trim();
    const parsedOrigin = parseSafeTelemetryUrl(originCandidate);
    if (parsedOrigin === null)
        return null;
    return `${parsedOrigin.origin}${TELEMETRY_EVENTS_PATH}`;
}
//# sourceMappingURL=env.js.map