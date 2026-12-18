import { spawn } from 'node:child_process';
import { CLIENT_PEER_PAIRING_ROUTE } from '../client-routes.js';
import { OFFICIAL_PAIRING_ORIGIN } from '../official-pairing-origin.js';
import { probeEdgeSampleResult, validateEdgeProbeOrigin } from '../peer/edge-relay.js';
import { plainOf } from './commands-status.js';
import { renderTerminalQr } from './qr-terminal.js';
import { createCliTheme, createSpinner, formatLatency, renderBox } from './ui.js';
const DEFAULT_OAUTH_POLL_INTERVAL_MS = 1000;
const RELAY_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/u;
function stringOf(row, field) {
    const value = row?.[field];
    return typeof value === 'string' ? value : '';
}
function sleepBounded(ms, signal) {
    return new Promise((resolve) => {
        const onAbort = () => finish();
        const timer = setTimeout(finish, ms);
        function finish() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
export function officialHostOf(origin = OFFICIAL_PAIRING_ORIGIN) {
    if (origin === '')
        return '';
    try {
        return new URL(origin).hostname.replace(/^console\./iu, '');
    }
    catch {
        return origin;
    }
}
export function isHeadlessTerminal(env = process.env, platform = process.platform) {
    if ((env.SSH_CONNECTION !== undefined && env.SSH_CONNECTION !== '')
        || (env.SSH_CLIENT !== undefined && env.SSH_CLIENT !== '')
        || (env.SSH_TTY !== undefined && env.SSH_TTY !== '')) {
        return true;
    }
    if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
        return true;
    }
    return false;
}
export function openBrowserUrlDefault(url, platform = process.platform) {
    return new Promise((resolve) => {
        const command = platform === 'darwin'
            ? 'open'
            : platform === 'win32'
                ? 'cmd'
                : 'xdg-open';
        const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
        try {
            const child = spawn(command, args, {
                detached: true,
                stdio: 'ignore',
            });
            child.once('error', () => resolve(false));
            child.unref();
            resolve(true);
        }
        catch {
            resolve(false);
        }
    });
}
function relayFetchPing(fetchImpl, origin) {
    return async (url, options) => {
        if (url.origin !== origin)
            return null;
        const timeout = AbortSignal.timeout(options.timeoutMs);
        const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
        try {
            const started = performance.now();
            const response = await fetchImpl(new URL('/edge/v1/ping', url), {
                credentials: 'omit',
                redirect: 'error',
                referrerPolicy: 'no-referrer',
                cache: 'no-store',
                signal,
            });
            if (!response.ok) {
                try {
                    await response.body?.cancel();
                }
                catch { }
                return null;
            }
            const rttMs = Math.max(0, performance.now() - started);
            const relayId = response.headers.get('x-zr-relay-id');
            const egressTag = response.headers.get('x-zr-egress-tag');
            try {
                await response.arrayBuffer();
            }
            catch { }
            return { rttMs, relayId, egressTag };
        }
        catch {
            return null;
        }
    };
}
export async function probeRelayEdges(relays, fetchImpl, signal) {
    return await Promise.all(relays.map(async ({ relayId, origin, name }) => {
        const trimmedName = typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined;
        const base = { relayId, ...(trimmedName === undefined ? {} : { name: trimmedName }) };
        const parsed = validateEdgeProbeOrigin(origin, { requirePublic: true });
        if (parsed === null)
            return { ...base, rttMs: null };
        const result = await probeEdgeSampleResult(parsed.origin, {
            expectedRelayId: relayId,
            publicOnly: true,
            ...(signal === undefined ? {} : { signal }),
            ...(fetchImpl === undefined ? {} : { pingImpl: relayFetchPing(fetchImpl, parsed.origin) }),
        });
        return { ...base, rttMs: result.sample === null ? null : Math.round(result.sample.p50Ms) };
    }));
}
export function formatPairingError(t, code) {
    switch (code) {
        case 'expired':
        case 'expired_token':
            return t('peer.oauth.expired');
        case 'denied':
        case 'access_denied':
            return t('peer.oauth.denied');
        case 'oauth-unavailable':
        case 'pairing-unavailable':
            return t('peer.oauth.unavailable');
        case 'ENTITLEMENT_REQUIRED':
            return t('peer.oauth.entitlementRequired');
        case 'QUOTA_EXCEEDED':
            return t('peer.oauth.quotaExceeded');
        case 'gateway-unavailable':
        case 'temporarily_unavailable':
        case 'rate_limited':
        case 'network':
        case 'timeout':
        case 'ECONNRESET':
        case 'ECONNREFUSED':
        case 'EPIPE':
        case 'ETIMEDOUT':
        case 'ENOTFOUND':
        case 'EAI_AGAIN':
        case 'ECONNABORTED':
        case 'UND_ERR_CONNECT_TIMEOUT':
        case 'UND_ERR_SOCKET':
        case 'UND_ERR_HEADERS_TIMEOUT':
        case 'UND_ERR_BODY_TIMEOUT':
            return t('peer.oauth.transient');
        case 'storage-clear-failed':
            return t('peer.oauth.clearFailed');
        default:
            return isTransientOAuthCode(code) ? t('peer.oauth.transient') : t('peer.oauth.failed');
    }
}
const TRANSIENT_OAUTH_CODES = new Set([
    'gateway-unavailable',
    'temporarily_unavailable',
    'rate_limited',
    'network',
    'timeout',
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNABORTED',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
]);
function isTransientOAuthCode(code) {
    return TRANSIENT_OAUTH_CODES.has(code) || code.startsWith('UND_ERR_');
}
function isTransientOAuthFailure(result) {
    return result.status === 429 || result.status >= 500 || isTransientOAuthCode(result.errorCode);
}
function oauthErrorChain(error) {
    const chain = [];
    const seen = new Set();
    let current = error;
    while (current !== null && typeof current === 'object' && !seen.has(current)) {
        seen.add(current);
        const code = current.code;
        const message = current.message;
        chain.push({
            code: typeof code === 'string' ? code : '',
            message: typeof message === 'string' ? message : '',
        });
        current = current.cause;
    }
    return chain;
}
function isTransientOAuthError(error) {
    if (error instanceof TypeError)
        return true;
    const chain = oauthErrorChain(error);
    if (chain.some((entry) => isTransientOAuthCode(entry.code)))
        return true;
    const message = chain.map((entry) => entry.message).join(' ');
    return /failed to fetch|fetch failed|networkerror|load failed|timed out|timeout|econnreset|econnrefused|epipe|etimedout|enotfound|eai_again|econnaborted|und_err_|socket hang up|connection reset|connection refused|broken pipe|network is unreachable|getaddrinfo/i.test(message);
}
function oauthErrorCode(error) {
    return oauthErrorChain(error).find((entry) => entry.code !== '')?.code ?? '';
}
function isAbortedOAuthError(error) {
    return oauthErrorCode(error) === 'aborted'
        || oauthErrorChain(error).some((entry) => entry.message.includes('IPC request aborted:'));
}
function parseNetworks(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    for (const item of raw) {
        const row = plainOf(item);
        if (row === null)
            continue;
        const id = stringOf(row, 'id');
        const name = stringOf(row, 'name');
        const admission = row.admissionMode;
        if (id === '' || name === '')
            continue;
        const admissionMode = admission === 'manual' || admission === 'key' || admission === 'both' ? admission : 'both';
        out.push({
            id,
            name,
            admissionMode,
            ...(row.frozen === true ? { frozen: true } : {}),
        });
    }
    return out;
}
function parseRelays(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    for (const item of raw) {
        const row = plainOf(item);
        if (row === null)
            continue;
        const relayId = stringOf(row, 'relayId');
        const origin = stringOf(row, 'origin');
        const name = stringOf(row, 'name');
        if (relayId === '' || origin === '')
            continue;
        out.push({
            relayId,
            origin,
            ...(name === '' ? {} : { name }),
        });
    }
    return out;
}
function admissionText(t, mode) {
    if (mode === 'manual')
        return t('peer.oauth.admissionManual');
    if (mode === 'key')
        return t('peer.oauth.admissionKey');
    return t('peer.oauth.admissionAuto');
}
function formatNetworkChoice(t, theme, network) {
    const badge = network.frozen === true ? `  [${theme.red(t('peer.oauth.frozenBadge'))}]` : '';
    return `${network.name} (${network.id}) · ${theme.dim(admissionText(t, network.admissionMode))}${badge}`;
}
export async function runOfficialPairingFlow(ctx, human, options = {}) {
    const { t, args } = ctx;
    const theme = ctx.theme ?? createCliTheme(human, ctx.env);
    const env = ctx.env ?? process.env;
    const platform = ctx.platform ?? process.platform;
    const fetchImpl = ctx.fetchImpl;
    const openBrowser = ctx.openBrowser ?? ((url) => openBrowserUrlDefault(url, platform));
    const hostLabel = officialHostOf() || 'official';
    const callPairing = async (action, input = {}) => {
        const result = await ctx.ipc.request('POST', CLIENT_PEER_PAIRING_ROUTE, { action, ...input }, undefined, ctx.abortSignal);
        const body = plainOf(result.body);
        const err = plainOf(body?.error);
        const errorCode = stringOf(err, 'code');
        return {
            ok: result.status >= 200 && result.status < 300 && body?.ok === true,
            status: result.status,
            body,
            errorCode,
        };
    };
    const cancelPairing = async () => {
        await ctx.ipc.request('POST', CLIENT_PEER_PAIRING_ROUTE, { action: 'cancel', onlyIfPending: true }, 2000).catch(() => { });
    };
    const abortedOutcome = () => ({ ok: false, code: 'aborted', exitCode: 130 });
    const isAborted = () => ctx.abortSignal?.aborted === true;
    let handshakePending = false;
    try {
        if (isAborted())
            return abortedOutcome();
        let account = '';
        let networks = [];
        let needAuth = true;
        if (options.forceFreshAuth !== true) {
            try {
                const statusRes = await callPairing('status');
                if (isAborted() || statusRes.errorCode === 'aborted')
                    return abortedOutcome();
                if (!statusRes.ok && (isTransientOAuthFailure(statusRes) || TRANSIENT_OAUTH_CODES.has(statusRes.errorCode))) {
                    const msg = t('peer.oauth.transient');
                    human.write(`${theme.red(`✗ ${msg}`)}\n`);
                    return { ok: false, code: statusRes.errorCode || 'failed', exitCode: 1 };
                }
                if (statusRes.ok && stringOf(statusRes.body, 'state') === 'ready') {
                    const netsRes = await callPairing('networks');
                    if (isAborted() || netsRes.errorCode === 'aborted')
                        return abortedOutcome();
                    if (netsRes.ok) {
                        networks = parseNetworks(netsRes.body?.networks);
                        const profRes = await callPairing('profile').catch(() => null);
                        if (isAborted() || profRes?.errorCode === 'aborted')
                            return abortedOutcome();
                        account = profRes?.ok === true ? stringOf(profRes.body, 'email') : '';
                        human.write(`${theme.green('✓')} ${t('peer.oauth.resumed')}\n`);
                        needAuth = false;
                    }
                    else {
                        // A ready persisted session must never slide into a fresh start()
                        // handshake when loading its networks fails transiently; that
                        // would overwrite/revoke a valid authorization.
                        const msg = isTransientOAuthFailure(netsRes)
                            ? t('peer.oauth.transient')
                            : formatPairingError(t, netsRes.errorCode || 'failed');
                        human.write(`${theme.red(`✗ ${msg}`)}\n`);
                        return { ok: false, code: netsRes.errorCode || 'failed', exitCode: 1 };
                    }
                }
            }
            catch (error) {
                if (isAborted() || isAbortedOAuthError(error))
                    return abortedOutcome();
                const code = oauthErrorCode(error) || 'network';
                const msg = isTransientOAuthError(error) || TRANSIENT_OAUTH_CODES.has(code)
                    ? t('peer.oauth.transient')
                    : formatPairingError(t, code);
                human.write(`${theme.red(`✗ ${msg}`)}\n`);
                return { ok: false, code, exitCode: 1 };
            }
        }
        while (true) {
            if (needAuth) {
                let authMode;
                if (options.mode !== undefined) {
                    authMode = options.mode;
                }
                else if (ctx.interactive && ctx.prompter !== undefined) {
                    const defaultIdx = isHeadlessTerminal(env, platform) ? 1 : 0;
                    const picked = await ctx.prompter.selectOne(t('peer.oauth.authMethodQuestion', { host: hostLabel }), [
                        t('peer.oauth.authMethodBrowser'),
                        t('peer.oauth.authMethodDevice'),
                        t('peer.oauth.authMethodSelfHosted'),
                    ], defaultIdx);
                    if (picked === 2) {
                        return { ok: false, code: 'switch-self-hosted', exitCode: 0 };
                    }
                    authMode = picked === 1 ? 'device' : 'browser';
                }
                else {
                    authMode = 'device';
                }
                const startRes = await callPairing('start', { mode: authMode });
                const authorizationUrl = stringOf(startRes.body, 'authorizationUrl');
                const userCode = stringOf(startRes.body, 'userCode');
                const deadline = startRes.body?.expiresAt;
                if (!startRes.ok || authorizationUrl === '' || typeof deadline !== 'number') {
                    const msg = formatPairingError(t, startRes.errorCode || 'failed');
                    human.write(`${theme.red(`✗ ${msg}`)}\n`);
                    return { ok: false, code: startRes.errorCode || 'failed', exitCode: 1 };
                }
                handshakePending = true;
                if (authMode === 'browser') {
                    const opened = await openBrowser(authorizationUrl).catch(() => false);
                    const box = renderBox(theme, t('peer.oauth.browserBoxTitle'), [
                        opened ? t('peer.oauth.browserOpening') : t('peer.oauth.browserManual'),
                        theme.underline(theme.cyan(authorizationUrl)),
                    ], 'brand');
                    human.write(`\n${box}\n`);
                }
                else {
                    const box = renderBox(theme, t('peer.oauth.deviceBoxTitle'), [
                        t('peer.oauth.deviceUrlLabel', { url: theme.underline(theme.cyan(authorizationUrl)) }),
                        t('peer.oauth.deviceCodeLabel', { code: theme.bold(theme.green(userCode)) }),
                    ], 'brand');
                    human.write(`\n${box}\n`);
                    human.write(`${t('peer.oauth.verify', { url: authorizationUrl, code: userCode })}\n`);
                    const qr = renderTerminalQr(authorizationUrl);
                    if (qr !== null) {
                        human.write(`${theme.dim(t('peer.oauth.deviceQrHint'))}\n${qr}\n`);
                    }
                }
                const pollMs = ctx.pollIntervalMs ?? DEFAULT_OAUTH_POLL_INTERVAL_MS;
                const authOutcome = await runWithCliSpinner(human, theme, authMode === 'browser' ? t('peer.oauth.browserWaiting') : t('peer.oauth.deviceWaiting'), async (spinner) => {
                    const pollFailure = (code, transient) => {
                        const msg = transient ? t('peer.oauth.transient') : formatPairingError(t, code);
                        spinner.fail(msg);
                        return { ok: false, code, exitCode: 1 };
                    };
                    const handleThrownPollFailure = (error) => {
                        if (isAborted() || isAbortedOAuthError(error))
                            return abortedOutcome();
                        const code = oauthErrorCode(error) || 'network';
                        return pollFailure(code, isTransientOAuthError(error) || TRANSIENT_OAUTH_CODES.has(code));
                    };
                    const handleResultFailure = (result) => {
                        const code = result.errorCode
                            || (result.status === 429 ? 'rate_limited' : result.status >= 500 ? 'gateway-unavailable' : 'failed');
                        return pollFailure(code, isTransientOAuthFailure(result) || TRANSIENT_OAUTH_CODES.has(result.errorCode));
                    };
                    while (Date.now() < deadline) {
                        if (ctx.abortSignal?.aborted) {
                            if (handshakePending) {
                                await cancelPairing();
                                handshakePending = false;
                            }
                            return abortedOutcome();
                        }
                        let st;
                        try {
                            st = await callPairing('status');
                        }
                        catch (error) {
                            return handleThrownPollFailure(error);
                        }
                        if (!st.ok) {
                            if (st.errorCode === 'aborted' || isAborted())
                                return abortedOutcome();
                            return handleResultFailure(st);
                        }
                        const state = stringOf(st.body, 'state');
                        if (state === 'ready') {
                            let netsRes;
                            try {
                                netsRes = await callPairing('networks');
                            }
                            catch (error) {
                                return handleThrownPollFailure(error);
                            }
                            if (!netsRes.ok) {
                                if (netsRes.errorCode === 'aborted' || isAborted())
                                    return abortedOutcome();
                                return handleResultFailure(netsRes);
                            }
                            handshakePending = false;
                            spinner.succeed(t('peer.oauth.authSuccess'));
                            networks = parseNetworks(netsRes.body?.networks);
                            const profRes = await callPairing('profile').catch(() => null);
                            account = profRes?.ok === true ? stringOf(profRes.body, 'email') : '';
                            return { ok: true };
                        }
                        if (state !== 'pending') {
                            handshakePending = false;
                            const code = state || st.errorCode || 'failed';
                            const msg = formatPairingError(t, code);
                            spinner.fail(msg);
                            return { ok: false, code, exitCode: 1 };
                        }
                        await sleepBounded(Math.min(pollMs, Math.max(1, deadline - Date.now())), ctx.abortSignal);
                    }
                    spinner.fail(t('peer.oauth.expired'));
                    if (handshakePending) {
                        await cancelPairing();
                        handshakePending = false;
                    }
                    return { ok: false, code: 'expired', exitCode: 1 };
                });
                if (!authOutcome.ok) {
                    return authOutcome;
                }
            }
            human.write(`\n${theme.green('●')} ${t('peer.oauth.accountLine', { email: account || t('peer.oauth.noAccount') })}\n`);
            let chosen;
            const requestedNet = args.options.network?.trim();
            if (requestedNet !== undefined && requestedNet !== '') {
                chosen = networks.find((n) => n.id === requestedNet);
                if (chosen === undefined) {
                    human.write(`${theme.red(`✗ ${t('peer.oauth.networkNotFound', { networkId: requestedNet })}`)}\n`);
                    return { ok: false, code: 'no-network', exitCode: 1 };
                }
                if (chosen.frozen === true) {
                    human.write(`${theme.red(`✗ ${t('peer.oauth.frozenNotice', { name: chosen.name })}`)}\n`);
                    return { ok: false, code: 'frozen', exitCode: 1 };
                }
            }
            else if (!ctx.interactive || ctx.prompter === undefined) {
                if (networks.length === 0) {
                    human.write(`${t('peer.error.noNetwork')}\n`);
                    return { ok: false, code: 'no-network', exitCode: 1 };
                }
                if (networks.length === 1 && networks[0] !== undefined) {
                    if (networks[0].frozen === true) {
                        human.write(`${theme.red(`✗ ${t('peer.oauth.frozenNotice', { name: networks[0].name })}`)}\n`);
                        return { ok: false, code: 'frozen', exitCode: 1 };
                    }
                    chosen = networks[0];
                }
                else {
                    const summary = networks.map((n) => `${n.name} (${n.id})`).join(', ');
                    human.write(`${t('peer.join.selectNetworkRequired', { networks: summary })}\n`);
                    return { ok: false, code: 'select-network', exitCode: 1 };
                }
            }
            else {
                let signedOut = false;
                while (chosen === undefined) {
                    if (networks.length === 0) {
                        human.write(`${theme.yellow(t('peer.oauth.emptyNetworks'))}\n`);
                        const pickEmpty = await ctx.prompter.selectOne(t('peer.oauth.emptyMenuQuestion'), [
                            t('peer.oauth.createNetworkItem'),
                            t('peer.oauth.signOutItem'),
                            t('peer.oauth.cancelItem'),
                        ], 0);
                        if (pickEmpty === 2) {
                            return { ok: false, code: 'canceled', exitCode: 0 };
                        }
                        if (pickEmpty === 1) {
                            const cancelRes = await callPairing('cancel').catch((error) => ({
                                ok: false,
                                status: 0,
                                body: null,
                                errorCode: oauthErrorCode(error) || (error instanceof TypeError ? 'network' : 'failed'),
                            }));
                            if (!cancelRes.ok) {
                                const msg = t('peer.oauth.signOutFailed', { reason: formatPairingError(t, cancelRes.errorCode || 'failed') });
                                human.write(`${theme.red(`✗ ${msg}`)}\n`);
                                return { ok: false, code: cancelRes.errorCode || 'failed', exitCode: 1 };
                            }
                            human.write(`${theme.dim(t('peer.oauth.signedOut'))}\n`);
                            signedOut = true;
                            break;
                        }
                        const created = await promptCreateNetwork(ctx, human, theme, callPairing);
                        if (created !== undefined) {
                            networks = [...networks, created];
                            chosen = created;
                        }
                        continue;
                    }
                    const preselected = options.initialNetworkId !== undefined
                        ? networks.findIndex((n) => n.id === options.initialNetworkId && n.frozen !== true)
                        : -1;
                    const firstUsable = networks.findIndex((n) => n.frozen !== true);
                    const defaultIdx = preselected >= 0 ? preselected : (firstUsable >= 0 ? firstUsable : 0);
                    const choices = [
                        ...networks.map((n) => formatNetworkChoice(t, theme, n)),
                        t('peer.oauth.createNetworkItem'),
                        t('peer.oauth.signOutItem'),
                    ];
                    const picked = await ctx.prompter.selectOne(t('peer.oauth.networkQuestion'), choices, defaultIdx);
                    if (picked === networks.length) {
                        const created = await promptCreateNetwork(ctx, human, theme, callPairing);
                        if (created !== undefined) {
                            networks = [...networks, created];
                            chosen = created;
                        }
                        continue;
                    }
                    if (picked === networks.length + 1) {
                        const cancelRes = await callPairing('cancel').catch((error) => ({
                            ok: false,
                            status: 0,
                            body: null,
                            errorCode: oauthErrorCode(error) || (error instanceof TypeError ? 'network' : 'failed'),
                        }));
                        if (!cancelRes.ok) {
                            const msg = t('peer.oauth.signOutFailed', { reason: formatPairingError(t, cancelRes.errorCode || 'failed') });
                            human.write(`${theme.red(`✗ ${msg}`)}\n`);
                            return { ok: false, code: cancelRes.errorCode || 'failed', exitCode: 1 };
                        }
                        human.write(`${theme.dim(t('peer.oauth.signedOut'))}\n`);
                        signedOut = true;
                        break;
                    }
                    const candidate = networks[picked];
                    if (candidate === undefined)
                        continue;
                    if (candidate.frozen === true) {
                        human.write(`${theme.yellow(`! ${t('peer.oauth.frozenNotice', { name: candidate.name })}`)}\n`);
                        continue;
                    }
                    chosen = candidate;
                }
                if (signedOut) {
                    needAuth = true;
                    continue;
                }
            }
            if (chosen === undefined) {
                return { ok: false, code: 'failed', exitCode: 1 };
            }
            if (ctx.abortSignal?.aborted)
                return abortedOutcome();
            const relaysRes = await callPairing('relays', { networkId: chosen.id }).catch(() => null);
            if (isAborted() || relaysRes?.errorCode === 'aborted')
                return abortedOutcome();
            const relays = relaysRes?.ok === true ? parseRelays(relaysRes.body?.relays) : [];
            const relayFlag = args.options.relay?.trim();
            let preferredRelayId = null;
            if (relayFlag !== undefined && relayFlag !== '') {
                if (relayFlag === 'auto') {
                    preferredRelayId = null;
                }
                else if (!RELAY_ID_RE.test(relayFlag) || (relays.length > 0 && !relays.some((r) => r.relayId === relayFlag))) {
                    human.write(`${theme.red(`✗ ${t('peer.oauth.relayInvalid', { value: relayFlag })}`)}\n`);
                    return { ok: false, code: 'invalid-relay', exitCode: 1 };
                }
                else {
                    preferredRelayId = relayFlag;
                }
            }
            else if (relays.length > 0 && ctx.interactive && ctx.prompter !== undefined) {
                while (true) {
                    if (ctx.abortSignal?.aborted)
                        return abortedOutcome();
                    const probes = await runWithCliSpinner(human, theme, t('peer.oauth.probingRelays'), () => probeRelayEdges(relays, fetchImpl, ctx.abortSignal));
                    if (ctx.abortSignal?.aborted)
                        return abortedOutcome();
                    const best = probes.reduce((cur, item) => (item.rttMs !== null && (cur?.rttMs == null || item.rttMs < cur.rttMs) ? item : cur), undefined);
                    human.write(`${theme.dim(t('peer.oauth.relayDisclaimer'))}\n`);
                    const autoLabel = best !== undefined && best.rttMs !== null
                        ? t('peer.oauth.relayAutoWithBest', {
                            name: best.name ?? best.relayId,
                            rtt: formatLatency(theme, best.rttMs, t('peer.oauth.relayUnreachable')),
                        })
                        : t('peer.oauth.relayAutoPlain');
                    const relayChoices = [
                        autoLabel,
                        ...probes.map((probe) => {
                            const name = probe.name ?? probe.relayId;
                            const rtt = formatLatency(theme, probe.rttMs, t('peer.oauth.relayUnreachable'));
                            const rec = probe.relayId === best?.relayId ? `  [${theme.green(t('peer.oauth.relayRecommended'))}]` : '';
                            return `${name}  ·  ${rtt}${rec}`;
                        }),
                        t('peer.oauth.relayRetest'),
                    ];
                    const pickedRelay = await ctx.prompter.selectOne(t('peer.oauth.relayQuestion'), relayChoices, 0);
                    if (ctx.abortSignal?.aborted)
                        return abortedOutcome();
                    if (pickedRelay === relayChoices.length - 1) {
                        if (ctx.abortSignal?.aborted)
                            return abortedOutcome();
                        continue;
                    }
                    preferredRelayId = pickedRelay === 0 ? null : (probes[pickedRelay - 1]?.relayId ?? null);
                    break;
                }
            }
            if (ctx.abortSignal?.aborted)
                return abortedOutcome();
            return {
                ok: true,
                networkId: chosen.id,
                networkName: chosen.name,
                preferredRelayId,
                account,
            };
        }
    }
    catch (error) {
        if (ctx.abortSignal?.aborted) {
            if (handshakePending) {
                await cancelPairing();
                handshakePending = false;
            }
            return { ok: false, code: 'aborted', exitCode: 130 };
        }
        throw error;
    }
    finally {
        if (handshakePending) {
            await cancelPairing();
        }
    }
}
async function runWithCliSpinner(human, theme, initialText, task) {
    const spinner = createSpinner(human, theme, initialText);
    try {
        return await task(spinner);
    }
    finally {
        spinner.stop(true);
    }
}
async function promptCreateNetwork(ctx, human, theme, callPairing) {
    const { t, prompter } = ctx;
    if (prompter === undefined)
        return undefined;
    const rawName = await prompter.inputText(t('peer.oauth.newNamePrompt'), undefined, (value) => {
        const trimmed = value.trim();
        return trimmed === '' || trimmed.length > 32 ? t('peer.oauth.newNameInvalid') : undefined;
    });
    const name = rawName.trim();
    const admIdx = await prompter.selectOne(t('peer.oauth.admissionQuestion'), [t('peer.oauth.admissionOptAuto'), t('peer.oauth.admissionOptManual')], 0);
    const admissionMode = admIdx === 1 ? 'manual' : 'both';
    human.write(`${theme.dim(t('peer.oauth.creatingNetwork', { name }))}\n`);
    const res = await callPairing('create', { name, admissionMode });
    if (!res.ok) {
        const reason = res.errorCode === 'ENTITLEMENT_REQUIRED' || res.errorCode === 'QUOTA_EXCEEDED'
            ? formatPairingError(t, res.errorCode)
            : (res.errorCode || String(res.status));
        human.write(`${theme.red(`✗ ${t('peer.oauth.createFailed', { reason })}`)}\n`);
        return undefined;
    }
    const created = parseNetworks([res.body?.network])[0];
    if (created === undefined) {
        human.write(`${theme.red(`✗ ${t('peer.oauth.createFailed', { reason: 'invalid-response' })}`)}\n`);
        return undefined;
    }
    human.write(`${theme.green('✓')} ${t('peer.oauth.createdNetwork', { name: created.name, id: created.id })}\n`);
    return created;
}
//# sourceMappingURL=peer-oauth.js.map