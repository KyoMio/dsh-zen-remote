import { probeEdgeSampleResult, validateEdgeProbeOrigin } from '../peer/edge-relay.js';
const RELAY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MAX_RELAY_PROBES = 32;
const MAX_RELAY_NAME_LENGTH = 64;
/**
 * Parse the browser-supplied relay list at the route boundary. Each entry
 * must be a canonical public HTTPS origin with a valid relay id; anything
 * else rejects the whole request so the route can never act as an open proxy.
 */
export function parseWizardRelayProbeTargets(input) {
    if (!Array.isArray(input) || input.length > MAX_RELAY_PROBES)
        return null;
    const out = [];
    const seen = new Set();
    for (const item of input) {
        if (item === null || typeof item !== 'object' || Array.isArray(item))
            return null;
        const row = item;
        if (typeof row.relayId !== 'string' || typeof row.origin !== 'string')
            return null;
        if (!RELAY_ID_PATTERN.test(row.relayId) || seen.has(row.relayId))
            return null;
        const parsed = validateEdgeProbeOrigin(row.origin, { requirePublic: true });
        if (parsed === null)
            return null;
        seen.add(row.relayId);
        const rawName = typeof row.name === 'string' ? row.name.trim() : '';
        const target = { relayId: row.relayId, origin: parsed.origin };
        if (rawName !== '' && rawName.length <= MAX_RELAY_NAME_LENGTH)
            target.name = rawName;
        out.push(target);
    }
    return out;
}
/**
 * Node-direct B2 probe for the wizard: cold warm-up + steady keep-alive RTTs
 * over each validated relay origin, never through a browser/system proxy.
 */
export async function probeWizardRelayTargets(targets, options = {}) {
    return await Promise.all(targets.map(async (target) => {
        const base = {
            relayId: target.relayId,
            ...(target.name === undefined ? {} : { name: target.name }),
        };
        let result;
        try {
            result = await probeEdgeSampleResult(target.origin, {
                expectedRelayId: target.relayId,
                publicOnly: true,
                ...(options.signal === undefined ? {} : { signal: options.signal }),
            });
        }
        catch {
            return { ...base, rttMs: null };
        }
        const sample = result.sample;
        if (sample === null)
            return { ...base, rttMs: null };
        const p50Ms = Math.round(sample.p50Ms);
        return {
            ...base,
            rttMs: p50Ms,
            p50Ms,
            rttvarMs: Math.round(sample.rttvarMs),
            lossRate: sample.lossRate,
            scoreMs: Math.round(sample.scoreMs),
            egressTag: sample.egressTag,
            identityVerified: sample.identityVerified,
        };
    }));
}
//# sourceMappingURL=relay-probe.js.map