import { normalizeServerUrl } from '../client-pairing.js';
import { probeHostPath } from './probe.js';
/**
 * The config fingerprint a session binds to: any drift between start and
 * check means the verified URL is no longer the deployed URL.
 */
export function verificationFingerprint(values, gatewayPort) {
    return JSON.stringify({
        ingressMode: values.ingressMode,
        ingressDomain: values.ingressDomain,
        ingressHttpsPort: values.ingressHttpsPort,
        ingressPublicUrl: values.ingressPublicUrl,
        gatewayPort,
        host: values.host,
        trustedProxies: values.trustedProxies,
    });
}
const TERMINAL_REPLAY_TTL_MS = 60_000;
export function createVerificationManager(options) {
    const fetchImpl = options.fetchImpl ?? fetch;
    const timeoutMs = options.timeoutMs ?? 5000;
    const now = options.now ?? Date.now;
    let session = null;
    let lastTerminal = null;
    const replayTerminal = (code) => {
        if (code === undefined || code === '' || lastTerminal === null || lastTerminal.code !== code)
            return null;
        const elapsed = now() - lastTerminal.at;
        return elapsed >= 0 && elapsed < TERMINAL_REPLAY_TTL_MS ? lastTerminal.result : null;
    };
    const callGateway = async (method, path, payload) => {
        try {
            const base = typeof options.gatewayBase === 'function' ? options.gatewayBase() : options.gatewayBase;
            const response = await fetchImpl(`${base}${path}`, {
                method,
                headers: payload === undefined ? undefined : { 'Content-Type': 'application/json' },
                ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
                signal: AbortSignal.timeout(timeoutMs),
            });
            const body = await response.json();
            return { status: response.status, body };
        }
        catch {
            return null;
        }
    };
    const readStatus = async () => {
        const reply = await callGateway('GET', '/lan-gate/status');
        if (reply === null || reply.status < 200 || reply.status >= 300)
            return null;
        const body = reply.body;
        if (body === null || typeof body !== 'object')
            return null;
        const deviceIds = [];
        const deviceRoles = new Map();
        if (Array.isArray(body.devices)) {
            for (const device of body.devices) {
                if (device === null || typeof device !== 'object')
                    continue;
                const id = device.id;
                const role = device.role;
                if (typeof id === 'string') {
                    deviceIds.push(id);
                    if (typeof role === 'string')
                        deviceRoles.set(id, role);
                }
            }
        }
        const port = typeof body.port === 'number' ? body.port : null;
        const claim = body.lastWebClaim;
        const lastWebClaim = claim !== null && typeof claim === 'object'
            ? {
                id: typeof claim.id === 'string' ? claim.id : '',
                secure: claim.secure === true,
                at: typeof claim.at === 'number' ? claim.at : 0,
            }
            : null;
        return { deviceIds, deviceRoles, port, lastWebClaim };
    };
    return {
        async start({ publicUrl, probeOnly, allowUnprobed }) {
            if (typeof publicUrl !== 'string' || publicUrl.trim() === '')
                return { ok: false, reason: 'no-public-url' };
            const normalized = normalizeServerUrl(publicUrl);
            if (!normalized.ok)
                return { ok: false, reason: 'bad-public-url', detail: normalized.reason };
            if ((await options.runtimeReady?.()) === false)
                return { ok: false, reason: 'runtime-not-ready' };
            const statusBefore = await readStatus();
            if (statusBefore === null)
                return { ok: false, reason: 'gateway-unreachable' };
            const outcome = await (options.probe ?? probeHostPath)(normalized.url);
            const probeOk = outcome.kind === 'reached' && outcome.root === 'gateway-pairing-page' && outcome.admin === 'gateway-admin-403';
            if (!probeOk && allowUnprobed !== true) {
                return { ok: false, reason: 'probe-failed', detail: outcome };
            }
            if (probeOnly === true) {
                return { ok: true, pairingCode: '', publicUrl: normalized.url, expiresAt: 0 };
            }
            const pair = await callGateway('POST', '/lan-gate/pair', { role: 'web' });
            const pairBody = pair?.body;
            if (pair === null || pair.status < 200 || pair.status >= 300 || pairBody?.ok !== true || typeof pairBody.code !== 'string' || typeof pairBody.expiresAt !== 'number') {
                return { ok: false, reason: 'pair-refused', detail: pair === null ? null : pair.status };
            }
            lastTerminal = null;
            session = {
                publicUrl: normalized.url,
                code: pairBody.code,
                expiresAt: pairBody.expiresAt,
                knownDeviceIds: new Set(statusBefore.deviceIds),
                fingerprint: verificationFingerprint(options.getValues(), statusBefore.port),
            };
            return {
                ok: true,
                pairingCode: session.code,
                ...(typeof pairBody.desktopCode === 'string' && pairBody.desktopCode !== '' ? { desktopPairingCode: pairBody.desktopCode } : {}),
                publicUrl: session.publicUrl,
                expiresAt: session.expiresAt,
                ...(probeOk ? {} : { probeWarning: outcome }),
            };
        },
        async check(checkOptions) {
            const current = session;
            if (current === null)
                return replayTerminal(checkOptions?.code) ?? { result: 'not-started' };
            const finish = (outcome) => {
                if (session === current) {
                    lastTerminal = { code: current.code, result: outcome, at: now() };
                    session = null;
                }
                return outcome;
            };
            const status = await readStatus();
            if (session !== current)
                return replayTerminal(checkOptions?.code) ?? { result: 'not-started' };
            if (status === null)
                return { result: 'pending' };
            // The verified URL must still BE the deployed URL: a config or
            // gateway-port drift discards the session outright.
            if (verificationFingerprint(options.getValues(), status.port) !== current.fingerprint) {
                return finish({ result: 'stale' });
            }
            // New devices first, expiry second: the claim itself proves the code
            // was still valid when it was redeemed, so a poll that lands moments
            // past the expiry must not swallow a pass.
            const newcomers = status.deviceIds.filter((id) => !current.knownDeviceIds.has(id));
            if (newcomers.length > 0) {
                const deviceId = newcomers[newcomers.length - 1];
                const claim = status.lastWebClaim;
                if (claim !== null && claim.id === deviceId) {
                    const isHttps = current.publicUrl.startsWith('https://');
                    // Plain http:// LAN/Tailscale pairing does not sit behind a TLS
                    // reverse proxy and intentionally issues a non-Secure cookie.
                    if (isHttps && !claim.secure)
                        return finish({ result: 'cookie-insecure', deviceId });
                    return finish({ result: 'pass', deviceId, at: claim.at });
                }
                if (status.deviceRoles.get(deviceId) === 'desktop-client') {
                    return finish({ result: 'pass', deviceId, at: now() });
                }
                // A claim record that has not surfaced (or names a different,
                // later claim): keep polling rather than bless an unverified cookie.
                return { result: 'pending' };
            }
            if (now() >= current.expiresAt) {
                return finish({ result: 'code-expired' });
            }
            return { result: 'pending' };
        },
        hasSession: () => session !== null,
    };
}
//# sourceMappingURL=verify.js.map