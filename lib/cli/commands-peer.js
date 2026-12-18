import { promptOrFail, MissingRequiredOptionError } from './bootstrap.js';
import { parseGatewayJoinInput } from '../peer/crypto.js';
import { OFFICIAL_PAIRING_ORIGIN } from '../official-pairing-origin.js';
import { isOfficialGatewayHost, isOfficialGatewayOrigin } from '../hosted-pwa/manager.js';
import { CLIENT_PEER_STATUS_ROUTE, CLIENT_PEER_JOIN_ROUTE, CLIENT_PEER_PAIRING_ROUTE, CLIENT_PEER_TRUST_ROUTE, CLIENT_PEER_LEAVE_ROUTE, } from '../client-routes.js';
import { fetchBody, plainOf, gatewayStateLabel, peerPathLabelOf, renderPeerSection } from './commands-status.js';
import { officialHostOf, runOfficialPairingFlow } from './peer-oauth.js';
import { createCliTheme } from './ui.js';
const PEER_POLL_INTERVAL_DEFAULT_MS = 250;
const ROLE_POLL_INTERVAL_DEFAULT_MS = 300;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function stringOf(row, field) {
    const value = row?.[field];
    return typeof value === 'string' ? value : '';
}
function peersOf(body) {
    const rows = body === null || !Array.isArray(body.peers) ? [] : body.peers;
    return rows
        .map((row) => plainOf(row))
        .filter((row) => row !== null);
}
async function fetchPeerStatus(ctx, timeoutMs, signal) {
    return await fetchBody(() => ctx.ipc.request('GET', CLIENT_PEER_STATUS_ROUTE, undefined, timeoutMs, signal));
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
const PEER_JOIN_BLOCK_COPY = {
    revoked: 'peer.join.revoked',
    paused: 'peer.join.paused',
    mismatch: 'peer.join.mismatch',
    'identity-error': 'peer.status.identityError',
};
function classifyPeerJoinProgress(status) {
    if (status === null)
        return { kind: 'wait' };
    const state = typeof status.gatewayState === 'string' ? status.gatewayState : 'offline';
    if (state === 'revoked' || state === 'paused' || state === 'mismatch' || state === 'identity-error') {
        return { kind: 'blocked', reason: state };
    }
    if (state === 'authorized' && stringOf(status, 'nodeId') !== '') {
        return { kind: 'ready' };
    }
    return { kind: 'wait' };
}
function isPeerSyncCount(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function peerSyncSummaryParts(status) {
    const sync = plainOf(status.sync);
    const readyCount = sync !== null && isPeerSyncCount(sync.readyCount) ? sync.readyCount : null;
    const mountedCandidateCount = sync !== null && isPeerSyncCount(sync.mountedCandidateCount) ? sync.mountedCandidateCount : null;
    const candidateCount = sync !== null && isPeerSyncCount(sync.candidateCount) ? sync.candidateCount : null;
    const ignoredCount = sync !== null && isPeerSyncCount(sync.ignoredCount) ? sync.ignoredCount : 0;
    const rawMismatch = sync !== null && isPeerSyncCount(sync.mismatchCount) ? sync.mismatchCount : 0;
    const hasMismatch = rawMismatch > 0 || peersOf(status).some((row) => row.path === 'mismatch');
    if (readyCount === null || mountedCandidateCount === null || candidateCount === null) {
        return {
            valid: false,
            readyCount: 0,
            mountedCandidateCount: 0,
            candidateCount: 0,
            ignoredCount,
            mismatchCount: rawMismatch,
            hasMismatch,
            memberReady: false,
        };
    }
    const memberReady = (candidateCount === 0 && !hasMismatch)
        || (mountedCandidateCount > 0 && readyCount >= mountedCandidateCount)
        || (candidateCount > 0 && mountedCandidateCount === 0 && status.limitReached === true);
    return {
        valid: true,
        readyCount,
        mountedCandidateCount,
        candidateCount,
        ignoredCount,
        mismatchCount: rawMismatch,
        hasMismatch,
        memberReady,
    };
}
function peerSyncWording(t, status) {
    const parts = peerSyncSummaryParts(status);
    if (!parts.valid)
        return t('peer.sync.gatewayHold');
    if (parts.candidateCount === 0) {
        if (parts.hasMismatch)
            return t('peer.sync.blocked');
        return parts.ignoredCount > 0 ? t('peer.sync.ignored') : t('peer.sync.waitingPeers');
    }
    if (parts.mountedCandidateCount > 0 && parts.readyCount >= parts.mountedCandidateCount) {
        return t('peer.sync.ready');
    }
    if (parts.mountedCandidateCount === 0 && status.limitReached === true) {
        return t('peer.sync.ready');
    }
    const total = parts.mountedCandidateCount > 0 ? parts.mountedCandidateCount : parts.candidateCount;
    return t('peer.sync.partial', { ready: parts.readyCount, total });
}
function printPeerJoinStateLines(t, out, status) {
    if (status === null)
        return;
    if (stringOf(status, 'nodeId') !== '')
        out.write(`${t('peer.join.lightIdentity')}\n`);
    else
        out.write(`${t('peer.join.lightIdentityPending')}\n`);
    const authorized = status.gatewayState === 'authorized';
    out.write(`${t('peer.join.lightGateway', { state: gatewayStateLabel(t, status.gatewayState), mark: authorized ? ' ✓' : '' })}\n`);
    const parts = peerSyncSummaryParts(status);
    const syncWording = !authorized ? t('peer.sync.gatewayHold') : peerSyncWording(t, status);
    const memberMark = authorized && parts.valid && parts.memberReady ? ' ✓' : '';
    out.write(`${t('peer.join.lightMembers', { sync: syncWording, mark: memberMark })}\n`);
    if (authorized && parts.hasMismatch) {
        out.write(`${t('peer.join.syncBlocked')}\n`);
    }
}
function peerJoinResultBody(status, ready) {
    const sync = plainOf(status.sync);
    return {
        ok: true,
        submitted: true,
        ready,
        nodeId: stringOf(status, 'nodeId'),
        ...(stringOf(status, 'networkId') === '' ? {} : { networkId: stringOf(status, 'networkId') }),
        gatewayState: typeof status.gatewayState === 'string' ? status.gatewayState : 'offline',
        ...(sync === null ? {} : { sync }),
        peers: Array.isArray(status.peers) ? status.peers : [],
    };
}
function peerJoinFailureBody(status, reason, submitted = true) {
    const sync = status === null ? null : plainOf(status.sync);
    return {
        ok: false,
        submitted,
        ready: false,
        reason,
        ...(status === null ? {} : {
            ...(stringOf(status, 'nodeId') === '' ? {} : { nodeId: stringOf(status, 'nodeId') }),
            ...(stringOf(status, 'networkId') === '' ? {} : { networkId: stringOf(status, 'networkId') }),
            gatewayState: typeof status.gatewayState === 'string' ? status.gatewayState : 'offline',
            ...(sync === null ? {} : { sync }),
            peers: Array.isArray(status.peers) ? status.peers : [],
        }),
    };
}
async function requirePeerRole(ctx) {
    let role = 'host';
    try {
        role = (await ctx.ipc.ping()).role;
    }
    catch {
    }
    if (role === 'peer')
        return true;
    ctx.stdout.write(`${ctx.t('err.roleGate.peerCommands', { role })}\n`);
    return false;
}
export async function switchToPeerRole(ctx) {
    const { t, ipc } = ctx;
    const result = await ipc.writeConfig({ set: { role: 'peer' } });
    const body = plainOf(result.body);
    if (result.status !== 200 || body?.ok !== true) {
        const error = plainOf(body?.error);
        if (error?.code === 'env-shadowed') {
            ctx.stdout.write(`${t('err.envShadowed', { field: String(error.field), envVar: String(error.envVar) })}\n`);
        }
        else {
            ctx.stdout.write(`${t('peer.error.configWriteFailed')}\n`);
        }
        return false;
    }
    const waitSeconds = Math.max(0.05, ctx.args.options.wait);
    const interval = ctx.pollIntervalMs ?? ROLE_POLL_INTERVAL_DEFAULT_MS;
    const deadline = Date.now() + waitSeconds * 1000;
    while (true) {
        try {
            const ping = await ipc.ping();
            if (ping.role === 'peer' && (await fetchPeerStatus(ctx)) !== null)
                return true;
        }
        catch {
        }
        if (Date.now() >= deadline)
            return false;
        await sleep(interval);
    }
}
async function writeDisplayName(ctx, name) {
    const { t, ipc } = ctx;
    const written = await ipc.writeConfig({ set: { serverName: name } });
    const body = plainOf(written.body);
    if (written.status !== 200 || body?.ok !== true) {
        const error = plainOf(body?.error);
        if (error?.code === 'env-shadowed') {
            ctx.stdout.write(`${t('err.envShadowed', { field: String(error.field), envVar: String(error.envVar) })}\n`);
        }
        else {
            ctx.stdout.write(`${t('peer.error.nameWriteFailed')}\n`);
        }
        return false;
    }
    return true;
}
async function resolveInvite(ctx) {
    const { t } = ctx;
    let provided = ctx.args.target ?? ctx.args.options.invite;
    while (true) {
        const raw = provided ?? await promptOrFail({
            optionName: 'invite',
            interactive: ctx.interactive,
            provided: undefined,
            ask: async () => {
                if (ctx.prompter === undefined)
                    throw new MissingRequiredOptionError('invite');
                return await ctx.prompter.inputText(t('peer.prompt.invite'), undefined, (value) => (parseGatewayJoinInput(value) === null ? t('peer.error.inviteInvalid') : undefined));
            },
        });
        const parsed = parseGatewayJoinInput(raw);
        if (parsed !== null)
            return { raw: raw.trim(), parsed };
        ctx.stdout.write(`${t('peer.error.inviteInvalid')}\n`);
        if (!ctx.interactive || provided !== undefined)
            return null;
        provided = undefined;
    }
}
export async function checkOfficialTargetBlocked(ctx, targetInput, officialOrigin, hooks) {
    const { t } = ctx;
    const out = ctx.stdout;
    const human = ctx.args.options.json ? ctx.stderr ?? process.stderr : out;
    const theme = ctx.theme ?? createCliTheme(human, ctx.env);
    const officialHost = officialHostOf(officialOrigin);
    if (officialOrigin === '' || !isOfficialGatewayHost(targetInput, officialOrigin)) {
        return 'not-official';
    }
    const warningText = t('peer.oauth.officialHostWarning', { host: officialHost || 'official' });
    human.write(`${theme.yellow('!')} ${warningText}\n`);
    if (!ctx.interactive || ctx.prompter === undefined) {
        if (ctx.args.options.json) {
            out.write(`${JSON.stringify({
                ok: false,
                error: {
                    code: 'official-gateway-use-oauth',
                    message: warningText,
                },
            }, null, 2)}\n`);
        }
        return 'blocked';
    }
    const shouldSwitch = await ctx.prompter.confirm(t('peer.oauth.officialHostSwitchConfirm', { host: officialHost || 'official' }), true);
    if (!shouldSwitch) {
        human.write(`${theme.dim(t('common.cancel'))}\n`);
        return 'blocked';
    }
    await hooks?.onPathPicked?.('official_oauth');
    return 'switch-oauth';
}
export async function runPeerJoinCommand(ctx, hooks) {
    const { t, ipc, args } = ctx;
    const out = ctx.stdout;
    const human = args.options.json ? ctx.stderr ?? process.stderr : out;
    const theme = ctx.theme ?? createCliTheme(human, ctx.env);
    const emitJson = (body) => {
        if (args.options.json)
            out.write(`${JSON.stringify(body, null, 2)}\n`);
    };
    let joinSubmitted = false;
    let status = null;
    const reportAborted = () => {
        human.write(`${t('peer.join.aborted')}\n`);
        emitJson(peerJoinFailureBody(status, 'aborted', joinSubmitted));
        return 130;
    };
    try {
        let role = 'host';
        try {
            role = (await ipc.ping()).role;
        }
        catch { }
        let roleSwitchConfirmed = role === 'peer' || hooks?.roleAlreadyConfirmed === true;
        let roleCommitted = role === 'peer';
        const ensurePeerRoleConfirmed = async () => {
            if (roleSwitchConfirmed)
                return true;
            if (args.options.yes) {
                roleSwitchConfirmed = true;
                return true;
            }
            if (ctx.interactive && ctx.prompter !== undefined) {
                const sure = await ctx.prompter.confirm(t('peer.join.confirmSwitch', { role }), false);
                if (!sure) {
                    human.write(`${t('common.cancel')}\n`);
                    return false;
                }
                roleSwitchConfirmed = true;
                return true;
            }
            human.write(`${t('peer.join.needPeerRole', { role })}\n`);
            return false;
        };
        const commitPeerRole = async () => {
            if (roleCommitted)
                return true;
            if (hooks?.commitPeerRole !== undefined) {
                const committed = await hooks.commitPeerRole();
                if (committed)
                    roleCommitted = true;
                return committed;
            }
            human.write(`${t('peer.join.switching')}\n`);
            if (!(await switchToPeerRole(ctx))) {
                human.write(`${t('setup.roleSwitchTimeout', { seconds: Math.max(0.05, args.options.wait) })}\n`);
                return false;
            }
            roleCommitted = true;
            return true;
        };
        const explicitOAuth = args.options.oauth === true
            || args.options.oauthBrowser === true
            || args.options.oauthDevice === true;
        const officialOrigin = hooks?.officialPairingOrigin ?? OFFICIAL_PAIRING_ORIGIN;
        const officialHost = officialHostOf(officialOrigin);
        const providedTarget = ctx.args.target ?? ctx.args.options.invite;
        let notifiedPath;
        const notifyPathPicked = async (path) => {
            if (notifiedPath === path)
                return;
            notifiedPath = path;
            await hooks?.onPathPicked?.(path);
        };
        if (explicitOAuth) {
            if ((args.options.oauthBrowser === true && args.options.oauthDevice === true)
                || args.options.noWait
                || args.options.email !== undefined
                || args.options.password !== undefined) {
                human.write(`${theme.red(t('peer.oauth.invalidOptions'))}\n`);
                return 1;
            }
            if (officialOrigin === '') {
                human.write(`${theme.red(t('peer.oauth.unavailable'))}\n`);
                return 1;
            }
            if (providedTarget !== undefined) {
                const parsedTarget = parseGatewayJoinInput(providedTarget);
                const targetOrigin = (() => {
                    try {
                        return new URL(providedTarget.trim()).origin;
                    }
                    catch {
                        return '';
                    }
                })();
                const normalizedOfficialOrigin = new URL(officialOrigin).origin;
                if (parsedTarget === null || parsedTarget.kind !== 'gateway' || targetOrigin !== normalizedOfficialOrigin) {
                    human.write(`${theme.red(t('peer.oauth.invalidOptions'))}\n`);
                    return 1;
                }
            }
        }
        let useOfficialOAuth = explicitOAuth;
        let targetBlockedFromProvided = false;
        if (!useOfficialOAuth && providedTarget !== undefined) {
            // Check official-host invite block before mutating role on disk.
            const blockedCheck = await checkOfficialTargetBlocked(ctx, providedTarget, officialOrigin, hooks);
            if (blockedCheck === 'blocked')
                return 1;
            if (blockedCheck === 'switch-oauth') {
                useOfficialOAuth = true;
                targetBlockedFromProvided = true;
            }
        }
        if (!roleSwitchConfirmed) {
            const confirmed = await ensurePeerRoleConfirmed();
            if (!confirmed)
                return args.options.yes || (ctx.interactive && ctx.prompter !== undefined) ? 0 : 1;
        }
        if (explicitOAuth) {
            await notifyPathPicked('official_oauth');
        }
        else if (!useOfficialOAuth && providedTarget !== undefined) {
            await notifyPathPicked(officialOrigin !== '' && isOfficialGatewayOrigin(providedTarget, officialOrigin)
                ? 'official_oauth'
                : 'self_hosted_invite');
        }
        else if (!useOfficialOAuth
            && providedTarget === undefined
            && args.options.email === undefined
            && args.options.password === undefined
            && ctx.interactive
            && ctx.prompter !== undefined
            && officialOrigin !== '') {
            const pickedMode = await ctx.prompter.selectOne(t('peer.oauth.modeQuestion'), [
                t('peer.oauth.modeOfficial', { host: officialHost }),
                t('peer.oauth.modeSelfHosted'),
            ], 0);
            useOfficialOAuth = pickedMode === 0;
            await notifyPathPicked(useOfficialOAuth ? 'official_oauth' : 'self_hosted_invite');
        }
        let oauthNetworkId = null;
        let oauthPreferredRelayId;
        let gatewayAddress = '';
        let parsedJoin = null;
        let gatewayEmail = '';
        let gatewayPassword = '';
        const executeOfficialOAuth = async () => {
            if (!(await commitPeerRole()))
                return 1;
            if (args.options.name !== undefined && !(await writeDisplayName(ctx, args.options.name)))
                return 1;
            const forcedMode = args.options.oauthDevice === true
                ? 'device'
                : args.options.oauthBrowser === true
                    ? 'browser'
                    : undefined;
            const currentStatus = await fetchPeerStatus(ctx);
            const initialNetworkId = stringOf(currentStatus, 'networkId') || undefined;
            const outcome = await runOfficialPairingFlow(ctx, human, {
                ...(forcedMode === undefined ? {} : { mode: forcedMode }),
                ...(initialNetworkId === undefined ? {} : { initialNetworkId }),
            });
            if (outcome.ok) {
                if (ctx.abortSignal?.aborted)
                    return 130;
                oauthNetworkId = outcome.networkId;
                oauthPreferredRelayId = outcome.preferredRelayId;
                return 'ok';
            }
            if (outcome.code === 'switch-self-hosted')
                return 'switch-self-hosted';
            return outcome.exitCode;
        };
        if (useOfficialOAuth) {
            const oauthResult = await executeOfficialOAuth();
            if (oauthResult === 'switch-self-hosted') {
                if (targetBlockedFromProvided)
                    return 1;
                useOfficialOAuth = false;
            }
            else if (oauthResult !== 'ok') {
                return oauthResult === 130 ? reportAborted() : oauthResult;
            }
        }
        if (!useOfficialOAuth) {
            const resolvedJoin = await resolveInvite(ctx);
            if (resolvedJoin === null) {
                await notifyPathPicked('self_hosted_invite');
                return 1;
            }
            const blockedCheck = await checkOfficialTargetBlocked(ctx, resolvedJoin.raw, officialOrigin, hooks);
            if (blockedCheck === 'blocked')
                return 1;
            if (blockedCheck === 'switch-oauth') {
                useOfficialOAuth = true;
                const oauthResult = await executeOfficialOAuth();
                if (oauthResult === 'switch-self-hosted')
                    return 1;
                if (oauthResult !== 'ok')
                    return oauthResult === 130 ? reportAborted() : oauthResult;
            }
            else {
                if (!(await commitPeerRole()))
                    return 1;
                if (args.options.name !== undefined && !(await writeDisplayName(ctx, args.options.name)))
                    return 1;
                gatewayAddress = resolvedJoin.raw;
                parsedJoin = resolvedJoin.parsed;
                await notifyPathPicked(officialOrigin !== '' && isOfficialGatewayOrigin(gatewayAddress, officialOrigin)
                    ? 'official_oauth'
                    : 'self_hosted_invite');
                if (parsedJoin.kind === 'gateway') {
                    gatewayEmail = (await promptOrFail({
                        optionName: 'email',
                        interactive: ctx.interactive,
                        provided: args.options.email,
                        ask: async () => {
                            if (ctx.prompter === undefined)
                                throw new MissingRequiredOptionError('email');
                            return await ctx.prompter.inputText(t('peer.join.promptEmail'));
                        },
                    })).trim();
                    gatewayPassword = await promptOrFail({
                        optionName: 'password',
                        interactive: ctx.interactive,
                        provided: args.options.password,
                        ask: async () => {
                            if (ctx.prompter === undefined)
                                throw new MissingRequiredOptionError('password');
                            return ctx.prompter.inputSecret !== undefined
                                ? await ctx.prompter.inputSecret(t('peer.join.promptPassword'))
                                : await ctx.prompter.inputText(t('peer.join.promptPassword'));
                        },
                    });
                    if (gatewayEmail === '' || gatewayPassword === '') {
                        human.write(`${t('peer.error.credentialsRequired')}\n`);
                        return 1;
                    }
                }
            }
        }
        if (ctx.abortSignal?.aborted)
            return reportAborted();
        human.write(`${t('peer.join.claiming')}\n`);
        const networkIdOption = args.options.network?.trim();
        let joined = oauthNetworkId !== null ? await ipc.request('POST', CLIENT_PEER_PAIRING_ROUTE, {
            action: 'join',
            networkId: oauthNetworkId,
            ...(oauthPreferredRelayId === undefined ? {} : { preferredRelayId: oauthPreferredRelayId }),
        }, undefined, ctx.abortSignal) : await ipc.request('POST', CLIENT_PEER_JOIN_ROUTE, parsedJoin?.kind === 'invite'
            ? { inviteUri: parsedJoin.inviteUri }
            : {
                gatewayUrl: gatewayAddress,
                email: gatewayEmail,
                password: gatewayPassword,
                ...(networkIdOption !== undefined && networkIdOption !== '' ? { networkId: networkIdOption } : {}),
            }, undefined, ctx.abortSignal);
        let joinedBody = plainOf(joined.body);
        if (joined.status >= 200 && joined.status < 300 && joinedBody?.ok === true)
            joinSubmitted = true;
        if (ctx.abortSignal?.aborted)
            return reportAborted();
        if (parsedJoin?.kind === 'gateway'
            && joined.status === 409
            && plainOf(joinedBody?.error)?.code === 'select-network'
            && Array.isArray(joinedBody?.networks)
            && joinedBody.networks.length > 0) {
            const candidates = joinedBody.networks
                .map((n) => plainOf(n))
                .filter((n) => n !== null && typeof n.id === 'string' && typeof n.name === 'string');
            const selectionToken = typeof joinedBody.selectionToken === 'string' ? joinedBody.selectionToken : '';
            if (candidates.length > 0 && ctx.interactive && ctx.prompter !== undefined) {
                const pickedIndex = await ctx.prompter.selectOne(t('peer.join.selectNetwork'), candidates.map((c) => `${String(c.name)} (${String(c.id)})`), 0);
                if (ctx.abortSignal?.aborted)
                    return reportAborted();
                const chosen = candidates[pickedIndex];
                if (chosen === undefined)
                    return 1;
                joined = await ipc.request('POST', CLIENT_PEER_JOIN_ROUTE, {
                    ...(selectionToken !== '' ? { selectionToken } : { gatewayUrl: gatewayAddress, email: gatewayEmail, password: gatewayPassword }),
                    networkId: String(chosen.id),
                }, undefined, ctx.abortSignal);
                joinedBody = plainOf(joined.body);
                if (joined.status >= 200 && joined.status < 300 && joinedBody?.ok === true)
                    joinSubmitted = true;
                if (ctx.abortSignal?.aborted)
                    return reportAborted();
            }
            else {
                if (ctx.abortSignal?.aborted)
                    return reportAborted();
                const summary = candidates.map((c) => `${String(c.name)} (${String(c.id)})`).join(', ');
                human.write(`${t('peer.join.selectNetworkRequired', { networks: summary })}\n`);
                return 1;
            }
        }
        if (joined.status < 200 || joined.status >= 300 || joinedBody?.ok !== true) {
            const error = plainOf(joinedBody?.error);
            const code = typeof error?.code === 'string' ? error.code : '';
            const message = code === 'invalid-invite'
                ? t('peer.error.inviteInvalid')
                : code === 'auth-failed'
                    ? t('peer.error.authFailed')
                    : code === 'credentials-required'
                        ? t('peer.error.credentialsRequired')
                        : code === 'no-network'
                            ? t('peer.error.noNetwork')
                            : code === 'selection-expired'
                                ? t('peer.error.selectionExpired')
                                : t('peer.join.failed', { reason: code === '' ? String(joined.status) : code });
            human.write(`${message}\n`);
            return 1;
        }
        const interval = ctx.pollIntervalMs ?? PEER_POLL_INTERVAL_DEFAULT_MS;
        const waitSeconds = Math.max(0.05, args.options.wait);
        const deadline = Date.now() + waitSeconds * 1000;
        const remainingMs = () => Math.max(1, deadline - Date.now());
        const cutter = new AbortController();
        const deadlineTimer = setTimeout(() => cutter.abort(), remainingMs());
        const onOuterAbort = () => cutter.abort();
        ctx.abortSignal?.addEventListener('abort', onOuterAbort, { once: true });
        const statusUnavailable = () => {
            human.write(`${t('peer.status.fetchFailed', { error: t('status.notRunning') })}\n`);
            emitJson(peerJoinFailureBody(null, 'status-unavailable'));
            return 1;
        };
        const reportBlocked = (reason) => {
            human.write(`${t(PEER_JOIN_BLOCK_COPY[reason])}\n`);
            emitJson(peerJoinFailureBody(status, reason));
            return 1;
        };
        const reportTimeout = () => {
            if (status === null)
                return statusUnavailable();
            printPeerJoinStateLines(t, human, status);
            human.write(`${status.gatewayState === 'pending-approval' ? t('peer.join.stillPending') : t('peer.join.waitTimeout', { seconds: waitSeconds })}\n`);
            emitJson(peerJoinFailureBody(status, 'timeout'));
            return 1;
        };
        try {
            if (ctx.abortSignal?.aborted)
                return reportAborted();
            status = await fetchPeerStatus(ctx, remainingMs(), cutter.signal);
            if (ctx.abortSignal?.aborted)
                return reportAborted();
            if (Date.now() >= deadline)
                return reportTimeout();
            if (!args.options.noWait) {
                let approvalAnnounced = false;
                while (true) {
                    if (ctx.abortSignal?.aborted)
                        return reportAborted();
                    if (Date.now() >= deadline)
                        return reportTimeout();
                    const progress = classifyPeerJoinProgress(status);
                    if (progress.kind === 'ready' && status !== null) {
                        printPeerJoinStateLines(t, human, status);
                        emitJson(peerJoinResultBody(status, true));
                        return 0;
                    }
                    if (progress.kind === 'blocked')
                        return reportBlocked(progress.reason);
                    if (!approvalAnnounced && status !== null && status.gatewayState === 'pending-approval') {
                        approvalAnnounced = true;
                        human.write(`${t('peer.join.waitingApproval')}\n`);
                    }
                    await sleepBounded(Math.min(interval, remainingMs()), cutter.signal);
                    status = await fetchPeerStatus(ctx, remainingMs(), cutter.signal) ?? status;
                }
            }
            if (status === null)
                return statusUnavailable();
            const snapshot = classifyPeerJoinProgress(status);
            if (snapshot.kind === 'blocked')
                return reportBlocked(snapshot.reason);
            printPeerJoinStateLines(t, human, status);
            if (snapshot.kind !== 'ready') {
                human.write(`${status.gatewayState === 'pending-approval' ? t('peer.join.waitingApproval') : t('peer.join.submitted')}\n`);
            }
            emitJson(peerJoinResultBody(status, snapshot.kind === 'ready'));
            return 0;
        }
        finally {
            clearTimeout(deadlineTimer);
            ctx.abortSignal?.removeEventListener('abort', onOuterAbort);
        }
    }
    catch (error) {
        if (ctx.abortSignal?.aborted)
            return reportAborted();
        if (error instanceof MissingRequiredOptionError) {
            out.write(`${t('err.missingOption', { option: error.optionName })}\n`);
            return 1;
        }
        throw error;
    }
}
export async function runPeerStatusCommand(ctx) {
    if (!(await requirePeerRole(ctx)))
        return 1;
    const { t } = ctx;
    const status = await fetchPeerStatus(ctx);
    if (status === null) {
        ctx.stdout.write(`${t('peer.status.fetchFailed', { error: t('status.notRunning') })}\n`);
        return 1;
    }
    if (ctx.args.options.json) {
        ctx.stdout.write(`${JSON.stringify({ ok: true, ...status }, null, 2)}\n`);
        return 0;
    }
    const lines = renderPeerSection(t, status);
    ctx.stdout.write(`${lines.join('\n')}\n`);
    return 0;
}
function trustRowText(t, row) {
    return t('peer.status.deviceLine', {
        name: stringOf(row, 'name'),
        nodeId: stringOf(row, 'nodeId'),
        path: peerPathLabelOf(t, row.path),
        rtt: '—',
        mounted: row.mounted === true ? t('peer.mounted.yes') : t('peer.mounted.no'),
    });
}
export async function runPeerTrustCommand(ctx) {
    const { t, ipc, args } = ctx;
    const out = ctx.stdout;
    try {
        if (!(await requirePeerRole(ctx)))
            return 1;
        let nodeId = args.target;
        if (nodeId === undefined) {
            if (!ctx.interactive || ctx.prompter === undefined)
                throw new MissingRequiredOptionError('node-id');
            const status = await fetchPeerStatus(ctx);
            const mismatches = peersOf(status).filter((row) => row.path === 'mismatch');
            if (mismatches.length === 0) {
                out.write(`${t('peer.trust.noMismatch')}\n`);
                return 0;
            }
            const picked = await ctx.prompter.selectOne(t('peer.trust.selectQuestion'), mismatches.map((row) => trustRowText(t, row)), 0);
            const pickedRow = mismatches[picked];
            nodeId = pickedRow === undefined ? '' : stringOf(pickedRow, 'nodeId');
            if (nodeId === '')
                return 1;
        }
        const result = await ipc.request('POST', CLIENT_PEER_TRUST_ROUTE, { nodeId });
        const body = plainOf(result.body);
        if (result.status === 404) {
            out.write(`${t('peer.trust.notFound', { nodeId })}\n`);
            return 1;
        }
        if (result.status < 200 || result.status >= 300 || body?.ok !== true) {
            out.write(`${t('peer.trust.failed')}\n`);
            return 1;
        }
        if (args.options.json) {
            out.write(`${JSON.stringify({ ok: true, nodeId }, null, 2)}\n`);
        }
        else {
            out.write(`${t('peer.trust.trusted', { nodeId })}\n`);
        }
        return 0;
    }
    catch (error) {
        if (error instanceof MissingRequiredOptionError) {
            out.write(`${t('err.missingOption', { option: error.optionName })}\n`);
            return 1;
        }
        throw error;
    }
}
export async function runPeerLeaveCommand(ctx) {
    const { t, ipc, args } = ctx;
    const out = ctx.stdout;
    try {
        if (!(await requirePeerRole(ctx)))
            return 1;
        if (!args.options.yes) {
            if (!ctx.interactive || ctx.prompter === undefined) {
                out.write(`${t('err.missingOption', { option: 'yes' })}\n`);
                return 1;
            }
            const sure = await ctx.prompter.confirm(t('peer.leave.confirm'), false);
            if (!sure) {
                out.write(`${t('common.cancel')}\n`);
                return 0;
            }
        }
        const result = await ipc.request('POST', CLIENT_PEER_LEAVE_ROUTE, {});
        const body = plainOf(result.body);
        if (result.status < 200 || result.status >= 300 || body?.ok !== true) {
            out.write(`${t('peer.leave.failed')}\n`);
            return 1;
        }
        const gatewaySynced = body?.gatewaySynced !== false;
        if (args.options.json) {
            out.write(`${JSON.stringify({ ok: true }, null, 2)}\n`);
            if (!gatewaySynced)
                (ctx.stderr ?? process.stderr).write(`${t('peer.leave.offlineNote')}\n`);
        }
        else {
            out.write(`${t('peer.leave.left')}\n`);
            if (!gatewaySynced)
                out.write(`${t('peer.leave.offlineNote')}\n`);
        }
        return 0;
    }
    catch (error) {
        if (error instanceof MissingRequiredOptionError) {
            out.write(`${t('err.missingOption', { option: error.optionName })}\n`);
            return 1;
        }
        throw error;
    }
}
//# sourceMappingURL=commands-peer.js.map