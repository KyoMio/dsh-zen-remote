/**
 * The local gateway interception (T23b-1): a sub-client's own DSH process
 * keeps serving its local UI, but calls that mention a remote session must
 * travel to the relay server instead. Installed directly on the RAW gateway
 * instance (`ctx.typertGateway[symbols.original]`) as own properties — the
 * load-bearing fact from docs/spike-relay.md §2.2 is that the gateway's
 * constructor registers arrow functions which look `openWireStream` /
 * `dispatchRpc` up on the instance at EVERY call, so an own property
 * shadows the prototype method. `checkGatewayShape` (intercept-shape.ts)
 * proves that property before anything is installed.
 *
 * Forwarding rules, mirroring the server side (relay-access.ts) so the two
 * ends disagree on nothing:
 *
 * - a call is "remote" only when a REGISTERED field of its method carries a
 *   virtual id (`zr~<serverId>~<id>`, virtual-id.ts). Methods outside the
 *   table get one defensive deep scan instead — a virtual id found anywhere
 *   must never reach the local DSH, so the call is refused
 *   (`remote-unsupported`); for registered methods only the registered
 *   fields are read, the same decoy discipline the server applies. The three
 *   field-less GLOBAL reads (`workspace/follow`, `session/control`,
 *   `session/list`) never refuse on their arguments either — since T23b-2
 *   they are MERGED instead: the local answer passes through and the relay's
 *   filtered answer is folded in by src/merge-streams.ts (remote workspaces
 *   appear as `zr~`-prefixed groups after the local ones; a remote baseline
 *   never reaches the UI as a second baseline).
 * - before forwarding, the call's virtual ids must all belong to ONE server
 *   AND to the server this relay client is handshook with (`remote-mismatch`);
 *   with no handshake at all the answer is `remote-offline`.
 * - a registered method forwards via `relay.invoke` / `relay.openStream`
 *   with the registered fields restored to original ids (`request.address`
 *   maps by kind: `session` → `sessionId`, `subagent` → `parentSessionId`;
 *   the childSessionId is already the server's own id and passes through).
 *   Results and stream frames are rewritten field by field — never by whole
 *   string replacement, event bodies keep their own ids — per the verified
 *   0.2.0-rc.1 wire inventory (see the per-method notes on
 *   {@link rewriteFrame} / {@link rewriteResult}).
 * - the wire shapes the host MANDATES are honored: every failure envelope
 *   carries `error.details` as an object (dsh-client-connection refuses a
 *   failure without one), every uplink the multiplex channel hands us is
 *   released and the stream forwarded anyway (the mux always passes an
 *   UplinkInbox — refusing uplinks would refuse every remote stream), and
 *   every error THROWN on the stream route is marked `isDSHRemoteError` with
 *   a string `code` (dsh-typert-protocol's remoteErrorOf folds unmarked
 *   errors into `gateway/internal`, losing the code).
 * - the 0.2.0 `openWireStream` is an ASYNC method — the host's mux does
 *   `await this.open(...)` and then `for await` over the result. The merge
 *   routes therefore await the local original too and hands the host back a
 *   promise of the merged iterable, the same shape the real method returns.
 *
 * T32 adds the forwarded-event pair, mirroring the server side:
 *
 * - `openWireStream('$events', …)` stays the stream the UI opened — local
 *   frames pass through untouched — while a relay `$zr/events` leg, reopened
 *   for as long as the relay is online, folds the SERVER's approval/question
 *   waterfalls in. Remote frames are rewritten before the UI ever sees them:
 *   `agentId` and `eventId` become `zr~<serverId>~…` virtual ids (those are
 *   the ONLY session ids a forwarded waterfall carries — the request bodies
 *   are tool/question data, verified against dsh-tools/dsh-user-questions),
 *   and the remote `ready`/`emit` frames are DROPPED — except, since T75, a
 *   shared session's `api-session/status` emit, which crosses with its
 *   session id virtualized (the one share-scoped emit; every other emit
 *   broadcasts server-wide state the UI must not mistake for local
 *   sessions). The client face of the
 *   gateway (dsh-api-gateway lib/client.js) accepts a ready frame only as
 *   the FIRST frame of the stream and would fail the stream on a second one.
 *   Prompts this leg showed are closed when the leg dies —
 *   each gets a synthesized `cancel` — so a disconnect cannot leave an
 *   approval on screen that no server can settle anymore (T32-fix).
 * - `dispatchRpc('$events/result', …)` splits on the eventId: a virtual id
 *   is swapped back to the original and answered through the relay's
 *   `postEventResult` (the server composes the gateway payload with its own
 *   clientId — the local payload's clientId is the local stream's and is
 *   discarded); anything else reaches the local gateway verbatim. A relay
 *   refusal that means "this event is already over" (`unknown-event`,
 *   `not-shared` — the route's 403 refusals) is answered as silent
 *   success — exactly how DSH treats a stale result — because a thrown
 *   answer fails the UI's whole `$events`
 *   generation (client face: pumpEvents aborts on answer failures).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { RelayError, defaultClock } from './relay-client.js';
import { checkGatewayShape } from './intercept-shape.js';
import { CATALOG_V2_CAPABILITY, invokeCatalogCompat, isEndpointMissingError } from './catalog-compat.js';
import { fromVirtual, isVirtual, toVirtual } from './virtual-id.js';
import { INVOKE_BINARY_RESULT_METHODS, extractResultAttachments, restoreInvokeBinary } from './invoke-binary.js';
import { createSessionHistoryCache, normalizeSessionAddress, } from './session-history-cache.js';
import { createSessionPrewarmScheduler, } from './session-prewarm.js';
import { composeMergedWorkspaceFrames, createControlMerger, createForgeStatesMerger, createSessionStatusMerger, createWorkspaceMerger, localWorkspaceLists, mergeAgentPresetRosters, mergeModelCatalogs, mergeSessionList, mergeSessionSearch, parseWorkspaceEpoch, resolveRemotePresetName, sessionSummaryAddedFrames, virtualSessionIdsInWorkspaceFrames, virtualizeProjectionValues, virtualizeWorkspace, } from './merge-streams.js';
export { virtualizeProjectionValues };
/**
 * The client-side half of the server's `RELAY_METHODS` registry: which
 * argument field locates the session for each method. METHODS AND FIELDS
 * MUST stay identical to the server table (test/intercept-core.test.cjs pins the
 * equality by reading relay-access's table directly) — a method the server
 * does not serve would answer `forbidden-method` forever, and a field the
 * server does not check would strand a virtual id un-rewritten.
 *
 * The three global reads carry no field: nothing in their arguments is
 * session-scoped, so they are never REFUSED on their arguments — a stray
 * virtual id there is unowned data. Instead the T23b-2 routes merge their
 * answers with the relay's filtered ones (merge-streams.ts).
 */
export const CLIENT_METHOD_FIELDS = {
    'session/follow': ['request.address'],
    'session/page': ['request.address'],
    'session/projections': ['request.sessionId'],
    'session/prompt': ['request.sessionId'],
    'session/cancel': ['request.sessionId'],
    'session/rename': ['request.sessionId'],
    'session/selectModel': ['request.sessionId'],
    'session/updateQueue': ['request.sessionId'],
    'session/attachment': ['request.sessionId'],
    'session/create': ['request.workspaceId'],
    'session/fork': ['request.sessionId'],
    'sidechat/fork': ['request.sessionId'],
    'sidechat/archiveUnused': ['request.sessionId'],
    'rewind/rewind': ['request.sessionId'],
    'subagents/prompt': ['request.childSessionId'],
    'subagents/selectModelByUser': ['request.childSessionId'],
    'subagents/interruptByParent': ['parentSessionId', 'childSessionId'],
    'subagents/interruptByUser': ['childSessionId'],
    'fileUploads/upload': ['agentId'],
    'fileReferences/list': ['agentId'],
    'goals/get': ['agentId'],
    'goals/create': ['agentId'],
    'goals/edit': ['agentId'],
    'goals/complete': ['agentId'],
    'goals/pause': ['agentId'],
    'goals/resume': ['agentId'],
    'goals/clear': ['agentId'],
    'agentTeams/setEnabled': ['agentId'],
    'userQuestions/answer': ['agentId'],
    'userQuestions/attachWait': ['agentId'],
    'userQuestions/holdTimeout': ['agentId'],
    'userQuestions/watchTimeout': ['agentId'],
    'actionCards/act': ['agentId'],
    'pluginRecommendations/describe': ['agentId'],
    'toolResults/watch': ['request.sessionId'],
    'commands/list': ['agentId'],
    'commands/execute': ['agentId'],
    'agentPresets/select': ['agentId'],
    'agentPresets/composed': ['agentId'],
    'sessionReferenceResolver/candidates': ['agentId'],
    'sessionFeedback/record': ['request.sessionId'],
    // file tree and previews (T41a) — the top-level workspaceFileScopeId IS the
    // session id, but the session cwd is only the base for relative paths:
    // absolute paths anywhere the server process can read are served (RT
    // dsh-api-workspace-files: "including paths outside the workspace … not a
    // read-containment restriction") — the same trust premise as the
    // server-side terminals (SPEC story 45), deliberately accepted. changes is
    // the tree's live stream.
    'workspaceFiles/list': ['workspaceFileScopeId'],
    'workspaceFiles/changes': ['workspaceFileScopeId'],
    'workspaceFiles/read': ['workspaceFileScopeId'],
    'workspaceFiles/readBytes': ['workspaceFileScopeId'],
    'workspaceFiles/stat': ['workspaceFileScopeId'],
    'workspaceFiles/search': ['workspaceFileScopeId'],
    // Office document preview (2.2.6) — client side of relay-access.ts's entry:
    // `render` is located by the SAME `workspaceFileScopeId` lookup (the session
    // id). It MUST stay identical to the server table
    // (test/intercept-core.test.cjs pins the equality), otherwise a produced
    // Word/Excel/PPT preview refuses locally with `remote-unsupported` before
    // the relay is ever asked. `generation` stays unregistered: no virtual id
    // rides it, so it answers locally (see the server table's note).
    'officeToPdf/render': ['workspaceFileScopeId'],
    'officeKit/render': ['workspaceFileScopeId'],
    'terminal/environment': ['agentId'],
    'terminal/shells': ['agentId'],
    'terminal/create': ['agentId'],
    'terminal/write': ['agentId'],
    'terminal/resize': ['agentId'],
    'terminal/rename': ['agentId'],
    'terminal/handBack': ['agentId'],
    'terminal/close': ['agentId'],
    'terminal/follow': ['agentId'],
    // TA-1: the 0.2.2 duplex stream (follow+write+resize merged), located by
    // the same agentId. TA-2 wired the interceptor half: the host's uplink
    // inbox and its window travel to the relay's openStream options (see
    // REMOTE_UPLINK_STREAM_METHODS) instead of being half-closed.
    'terminal/attach': ['agentId'],
    'terminal/list': ['sessionId'],
    'terminal/retain': ['sessionId'],
    'terminal/watch': ['sessionId'],
    'session/control': [],
    'session/list': [],
    'session/modelCatalog': [],
    // DSH 0.2.3-alpha.4 moved modelCatalog to `models/catalog`.
    'models/catalog': [],
    'job/list': ['request.sessionId'],
    'job/follow': ['request.sessionId'],
    'job/kill': ['request.sessionId'],
    'skills/list': ['request.sessionId'],
    'messageFeedback/list': ['request.sessionId'],
    'messageFeedback/put': ['request.sessionId'],
    'messageFeedback/delete': ['request.sessionId'],
    // schedule (list only, mirroring the server table)
    'schedule/list': ['request.sessionId'],
    'workspace/pinSession': ['request.sessionId'],
    'workspace/unpinSession': ['request.sessionId'],
    'workspace/archiveSession': ['request.sessionId'],
    'workspace/unarchiveSession': ['request.sessionId'],
    'workspace/insertSessionBefore': ['request.workspaceId', 'request.sessionId'],
    'session/search': [],
    'agentPresets/list': [],
    'agentPresets/read': [],
    'workspace/follow': [],
    'forgePanel/follow': ['sessionId'],
    'forgePanel/branches': ['sessionId'],
    'forgePanel/diffBases': ['sessionId'],
    'forgePanel/worktreeBases': ['sessionId'],
    'forgePanel/localCommits': ['sessionId'],
    'forgePanel/localDiff': ['sessionId'],
    'forgePanel/localText': ['sessionId'],
    'forgePanel/localWrite': ['sessionId'],
    'forgePanel/changeRequestChecks': ['sessionId'],
    'forgePanel/changeRequestCommits': ['sessionId'],
    'forgePanel/changeRequestDiff': ['sessionId'],
    'forgePanel/changeRequestReview': ['sessionId'],
    'forgePanel/changeRequestText': ['sessionId'],
    'forgePanel/changeRequestViewed': ['sessionId'],
    'forgePanel/reviewerCandidates': ['sessionId'],
    'forgePanel/changesLens': ['sessionId'],
    'forgePanel/requestWorktree': ['sessionId'],
    'forgePanel/cancelWorktree': ['sessionId'],
    'forgePanel/continueInProject': ['sessionId'],
    'forgePanel/restoreWorktree': ['sessionId'],
    'forgePanel/retryWorktree': ['sessionId'],
    'forgePanel/stopCreation': ['sessionId'],
    'forgePanel/worktreeCleanup': ['sessionId'],
    'forgePanel/refresh': ['sessionId'],
    'forgePanel/revisit': ['sessionId'],
    'forgePanel/track': ['sessionId'],
    'forgePanel/dismiss': ['sessionId'],
    'forgePanel/setFileViewed': ['sessionId'],
    'forgePanel/changeRequestReviewWrite': ['sessionId'],
    'forgePanel/reviewStage': ['sessionId'],
    'forgePanel/submitReview': ['sessionId'],
    'forgePanel/requestReviews': ['sessionId'],
    'forgePanel/rerunChecks': ['sessionId'],
    'forgePanel/markReady': ['sessionId'],
    'forgePanel/updateBranch': ['sessionId'],
    'forgePanel/merge': ['sessionId'],
    'forgePanel/setAutoMerge': ['sessionId'],
    'forgePanel/changeRequestStates': [],
    'sessionStatus/mark': ['sessionId'],
    'sessionStatus/follow': [],
    'environmentOption/state': ['sessionId'],
    'environmentOption/listDirectories': [],
    'environmentOption/setSelection': ['sessionId'],
    'environmentOption/clearSelection': ['sessionId'],
    'execHostOption/state': ['sessionId'],
    'execHostOption/listDirectories': [],
    'execHostOption/setSelection': ['sessionId'],
    'execHostOption/clearSelection': ['sessionId'],
    // The forwarded-event subscription (T32): the client reaches it through
    // relay.openStream('$zr','events') directly, never through the local
    // gateway — the empty fields entry exists to keep the two tables pinned
    // method-for-method identical (the test below reads the server table).
    '$zr/events': [],
};
export const OPTIONAL_CLIENT_METHOD_FIELDS = {
    'subagents/prompt': ['request.parentSessionId'],
    'workspace/insertSessionBefore': ['request.beforeSessionId'],
};
function allClientFields(endpoint) {
    const required = CLIENT_METHOD_FIELDS[endpoint];
    if (required === undefined)
        return undefined;
    const optional = OPTIONAL_CLIENT_METHOD_FIELDS[endpoint];
    return optional === undefined ? required : [...required, ...optional];
}
/**
 * The READ methods of the client registry (T34, whitelist form per T34-fix):
 * the methods allowed through while the relay is not `online`. Everything in
 * {@link CLIENT_METHOD_FIELDS} NOT listed here is a WRITE and is refused
 * locally with `remote-offline` while offline — a write can only fail out
 * there, and the honest local answer beats a dead round-trip. Maintaining
 * the READ side keeps the failure mode safe: a future table entry nobody
 * classified lands on the write side (refused offline), never silently
 * forwarded into a dead link.
 *
 * The read list, method by method:
 *
 * - every `stream: true` entry of the server table — a subscription
 *   observes, it never mutates: `session/follow`, `session/control`,
 *   `job/list`, `job/follow`, `workspace/follow`, and the T32
 *   `$zr/events` pair entry (never client-dialed, listed for the table
 *   guard);
 * - `session/list` — the unscoped first-page read the merge route folds in;
 * - `session/page` (history read), `session/projections` (control-key
 *   read), `session/attachment` — verified against RT: it READS one durable
 *   image back (base64), it does not attach anything;
 * - `skills/list`, `messageFeedback/list`, `schedule/list` — list reads;
 * - `fileReferences/list` (T31) — the @-reference listing; its put/delete
 *   siblings would be writes, but only this listing is in the table.
 *
 * Everything else — `session/prompt|cancel|rename|selectModel|updateQueue`
 * (send, cancel, rename, model switch, inbox mutation), `session/create` /
 * `session/fork` (T31: new sessions on the server), `subagents/prompt` /
 * `subagents/interruptByParent` / `subagents/interruptByUser` (T31: prompt/interrupt a remote subagent),
 * `fileUploads/upload` (T31: attachments into a remote session), `job/kill`,
 * `messageFeedback/put|delete`, the workspace session-list mutations, and
 * the T41a mutations (`goals/edit|pause|resume|clear`, `commands/execute`,
 * `agentPresets/select`, `sessionFeedback/record`,
 * `terminal/create|write|resize|rename|close|follow`) — is a write.
 * `terminal/follow` joined the write side (T41a-fix2): its attachment is
 * NOT a pure read — RT dsh-api-terminal-controller follow: "Attach with
 * exclusive input control; an older attachment becomes read-only" — so a
 * follow flips which follower owns the terminal's input, and offline it
 * must refuse like every other mutation instead of silently stealing
 * control from a connection that is not there.
 */
export const REMOTE_READ_METHODS = new Set([
    'session/follow',
    'session/control',
    'job/list',
    'job/follow',
    'workspace/follow',
    '$zr/events',
    'session/list',
    'session/modelCatalog',
    'models/catalog',
    'session/page',
    'session/projections',
    'session/attachment',
    'skills/list',
    'messageFeedback/list',
    'schedule/list',
    'fileReferences/list',
    // T41a reads: the goal bar read, the slash-command catalog, the @-session
    // candidates, workspace file listing / reads / stats and their change
    // stream, the terminal environment/shell catalog, the session's terminal
    // list and its keep-alive stream. `terminal/follow` is NOT here
    // (T41a-fix2): its attachment takes over the terminal's input control
    // ("an older attachment becomes read-only", RT dsh-api-terminal-controller
    // follow), which is a state change — it sits on the write side and is
    // refused remote-offline like every other mutation.
    'goals/get',
    'userQuestions/attachWait',
    'userQuestions/watchTimeout',
    'pluginRecommendations/describe',
    'toolResults/watch',
    'commands/list',
    'sessionReferenceResolver/candidates',
    'workspaceFiles/list',
    'workspaceFiles/changes',
    'workspaceFiles/read',
    'workspaceFiles/readBytes',
    'workspaceFiles/stat',
    'workspaceFiles/search',
    'officeToPdf/render',
    'officeKit/render',
    'terminal/environment',
    'terminal/shells',
    'terminal/list',
    'terminal/retain',
    'terminal/watch',
    'forgePanel/follow',
    'forgePanel/branches',
    'forgePanel/diffBases',
    'forgePanel/worktreeBases',
    'forgePanel/localCommits',
    'forgePanel/localDiff',
    'forgePanel/localText',
    'forgePanel/changeRequestChecks',
    'forgePanel/changeRequestCommits',
    'forgePanel/changeRequestDiff',
    'forgePanel/changeRequestReview',
    'forgePanel/changeRequestText',
    'forgePanel/changeRequestViewed',
    'forgePanel/reviewerCandidates',
    'forgePanel/revisit',
    'forgePanel/changesLens',
    'forgePanel/changeRequestStates',
    'sessionStatus/follow',
    'session/search',
    'agentPresets/list',
    'agentPresets/read',
    'agentPresets/composed',
    'environmentOption/state',
    'environmentOption/listDirectories',
    'execHostOption/state',
    'execHostOption/listDirectories',
]);
export function isRemoteWrite(endpoint) {
    return !REMOTE_READ_METHODS.has(endpoint);
}
/**
 * Stream endpoints whose caller-supplied `uplink` iterable and
 * `uplinkWindow` travel to the relay instead of being half-closed locally
 * with `releaseUplink`. DSH 0.2.2+ replaced `terminal/follow|write|resize`
 * with the duplex `terminal/attach` stream (`TerminalInput` write/resize
 * commands ride the uplink; `ack` frames ride the downlink). The relay
 * client's pump (relay-client.ts) is the other half: it forwards the host's
 * frames through the server's `/v1/stream-uplink` channel and releases the
 * host inbox itself when the stream ends — the interceptor only hands the
 * iterable over, it never half-closes a member of this set.
 */
export const REMOTE_UPLINK_STREAM_METHODS = new Set(['terminal/attach']);
const INTERCEPT_COPY = {
    zh: {
        writeOffline: '服务端离线，远程会话暂时只读',
        closed: '远程已关闭',
        notConnected: '尚未连接到服务端',
        mismatch: '此远程会话属于其他主服务端',
        unsupported: '此功能暂不支持远程会话',
        referenceNotOnServer: '引用的会话不在服务端上，无法转发',
        revoked: '配对令牌已被吊销，请在设置页重新配对',
        unpaired: '尚未与服务端配对，请在设置页完成配对',
        modelGroupRemote: '该模型分组属于远程服务端，无法在本机会话中使用',
        modelGroupPickServer: (displayName) => `请选择「${displayName} · …」分组里的模型`,
        modelGroupMismatch: '此模型分组属于其他主服务端',
        presetRemoteOnLocal: '该智能体预设属于远程服务端，无法在本机会话中使用',
        presetPickServer: (displayName) => `请选择「[${displayName}] …」智能体预设`,
        presetMismatch: '此智能体预设属于其他主服务端',
        presetRemoteDefault: '不能将远程智能体预设设为本机默认预设',
    },
    en: {
        writeOffline: 'Server offline — remote session is temporarily read-only',
        closed: 'Remote closed',
        notConnected: 'Not connected to the server yet',
        mismatch: 'This remote session belongs to another server',
        unsupported: 'This feature is not supported in remote sessions yet',
        referenceNotOnServer: 'Referenced session is not on the server and cannot be forwarded',
        revoked: 'Pairing token was revoked — please pair again in Settings',
        unpaired: 'Not paired with the server yet — please pair in Settings',
        modelGroupRemote: 'This model group belongs to a remote server and cannot be used in a local session',
        modelGroupPickServer: (displayName) => `Select a model under "${displayName} · …"`,
        modelGroupMismatch: 'This model group belongs to another server',
        presetRemoteOnLocal: 'This agent preset belongs to a remote server and cannot be used in a local session',
        presetPickServer: (displayName) => `Select an agent preset under "[${displayName}] …"`,
        presetMismatch: 'This agent preset belongs to another server',
        presetRemoteDefault: 'Remote agent presets cannot be set as the local default',
    },
};
function resolveInterceptLang(lang) {
    const value = typeof lang === 'function' ? lang() : lang;
    return value === 'en' ? 'en' : 'zh';
}
const LINK_DOWN_CODES = new Set(['offline', 'server-restart']);
/**
 * The session-level streams the CP4 hold-through-the-outage behavior is FOR
 * (CP5 scope): only these endpoints' UI consumers turn a CLEAN stream end
 * (≥1 frame accepted) into a `RemoteStreamCarrierError` and reopen at once,
 * so ending the held stream cleanly on recovery is the one signal they
 * retry. Endpoint by endpoint, verified against the RT bundle:
 *
 * - `session/follow` — dsh-api-gateway lib/client.js:1165, the
 *   RemoteJournalStream `ended` callback: accepted →
 *   `RemoteStreamCarrierError("… ended without a terminal result")`, which
 *   feeds `waitForRemoteStreamRetry`;
 * - `job/list` / `job/follow` — dsh-api-job-controller lib/client.js:269/303,
 *   the same shape ("ended before release" / "ended before settlement");
 * - `session/control` — dsh-api-session-controller lib/client.js:387
 *   ("session control stream ended without a terminal result");
 * - `workspace/follow` — dsh-api-workspace-controller lib/client.js:477
 *   ("Workspace state stream ended without a terminal result").
 *
 * Every endpoint OUTSIDE the list has a consumer that renders a clean end as
 * a TERMINAL error, so a hold would leave it frozen on recovery with no
 * retry — those end with the ORIGINAL error code the moment the link dies
 * (the pre-CP4 behavior). Verified: `workspaceFiles/changes`
 * (dsh-api-workspace-files lib/client.js:112 — plain
 * `Error("workspace file changes of … ended")`; dsh-client-ui-sidebar-files
 * lib/client.js:229 — `Error("Directory watch ended: …")`),
 * `terminal/retain` (dsh-api-terminal-controller lib/client.js:549 —
 * `RemoteError("terminal/unavailable", "Terminal hold ended")`),
 * `terminal/follow` (same file, lib/client.js:240 —
 * `TerminalViewError("attachmentEnded")`).
 *
 * `session/control` and `workspace/follow` travel the MERGED route today
 * (empty field tables → `mergedGlobalStream`, which holds by its own T23b-2
 * design), so on this route the list's live members are `session/follow`,
 * `job/list` and `job/follow`; they stay listed to keep the RT fact in one
 * place. A future stream endpoint nobody classifies lands OUTSIDE the list —
 * the honest terminal error, never a silent hold — the same safe default as
 * the READ whitelist below it.
 */
export const SESSION_STREAM_HOLD_ENDPOINTS = new Set([
    'session/follow',
    'job/list',
    'job/follow',
    'session/control',
    'workspace/follow',
]);
const REMOTE_REOPEN_FIRST_MS = 1_000;
const REMOTE_REOPEN_MAX_MS = 30_000;
function waitReopen(clock, waitOnline, delayMs) {
    return new Promise((resolve) => {
        let settled = false;
        const settle = () => {
            if (settled)
                return;
            settled = true;
            resolve();
        };
        const timer = clock.setTimeout(settle, delayMs);
        void waitOnline().then(() => {
            if (settled)
                return;
            settled = true;
            clock.clearTimeout(timer);
            resolve();
        });
    });
}
function untilAborted(signal) {
    return new Promise((resolve) => {
        if (signal.aborted)
            resolve();
        else
            signal.addEventListener('abort', () => resolve(), { once: true });
    });
}
const CURRENT_SESSION_POLL_MS = 1_000;
/**
 * The error shape the host's stream channel forwards intact: only errors
 * with `isDSHRemoteError === true` and a string `code` keep their identity
 * across the wire (dsh-typert-protocol's remoteErrorOf) — anything else is
 * folded into `gateway/internal`. This local class reproduces that shape
 * without importing the host package.
 */
class CodedStreamError extends Error {
    code;
    details;
    isDSHRemoteError = true;
    constructor(code, message) {
        super(message);
        this.name = 'RemoteError';
        this.code = code;
        this.details = {};
    }
}
function releaseUplink(uplink) {
    try {
        const source = uplink;
        const iterator = source?.[Symbol.asyncIterator]?.();
        if (iterator?.return === undefined)
            return;
        void Promise.resolve(iterator.return()).catch(() => { });
    }
    catch {
    }
}
/**
 * The shape check one duplex stream's `uplinkWindow` must pass before it
 * travels (TA-2) — the same rule the server re-applies on `/v1/stream`
 * (relay-server.ts): positive safe-integer `maxBytes`, non-negative
 * safe-integer `frameOverheadBytes`. Anything else — an older host's
 * `undefined`, a non-object, a fractional or negative budget — comes back
 * `undefined` and the stream forwards with the relay's own default window:
 * the numbers are the host's contract with itself, garbage is dropped, never
 * refused.
 */
function normalizeUplinkWindow(raw) {
    if (!isPlainObject(raw))
        return undefined;
    const { maxBytes, frameOverheadBytes } = raw;
    if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes <= 0)
        return undefined;
    if (typeof frameOverheadBytes !== 'number' || !Number.isSafeInteger(frameOverheadBytes) || frameOverheadBytes < 0) {
        return undefined;
    }
    return { maxBytes, frameOverheadBytes };
}
/**
 * The gateway error codes that count as version-mismatch symptoms, verified
 * against dsh-api-gateway 0.2.0-rc.1 (`lib/index.js`):
 * `gateway/arguments-invalid` — the args fields do not match the endpoint's
 * descriptor; `gateway/input-invalid` — a wire field failed the codec's
 * boundary parse; `gateway/invocation-unavailable` — no active Remote method
 * exports the endpoint at all (the client called an interface an older
 * server does not have). Other gateway codes answer different questions
 * (a cancelled call, a missing service binding) and are NOT version
 * symptoms. Deliberately ABSENT: `gateway/result-invalid` — despite the
 * name it only means "a stream Remote method did not return an iterable"
 * (a server implementation bug class); the gateway does NOT schema-validate
 * results, so a result-shape disagreement between versions is invisible
 * here and stays the fingerprint layer's job.
 */
export const INCOMPATIBLE_CALL_CODES = new Set([
    'gateway/arguments-invalid',
    'gateway/input-invalid',
    'gateway/invocation-unavailable',
]);
const MAX_INCOMPATIBLE_CALLS = 50;
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Non-empty string — the client face's `isRemoteEventId` /
 * `isRemoteEventAgentId` / `validRemoteEventName` (dsh-api-gateway
 * lib/client.js). */
function isEventId(value) {
    return typeof value === 'string' && value !== '';
}
function isForwardableWaterfall(frame) {
    return (Reflect.ownKeys(frame).length === 5 &&
        ['type', 'event', 'eventId', 'agentId', 'request'].every((key) => Object.hasOwn(frame, key)) &&
        isEventId(frame.event) &&
        isEventId(frame.eventId) &&
        isEventId(frame.agentId) &&
        isPlainObject(frame.request) &&
        !Object.hasOwn(frame.request, 'agent') &&
        !Object.hasOwn(frame.request, 'signal'));
}
function isForwardableCancel(frame) {
    return (Reflect.ownKeys(frame).length === 2 &&
        Object.hasOwn(frame, 'type') &&
        Object.hasOwn(frame, 'eventId') &&
        isEventId(frame.eventId));
}
function parseForwardableSessionEmit(frame) {
    if (Reflect.ownKeys(frame).length !== 3 ||
        !['type', 'event', 'args'].every((key) => Object.hasOwn(frame, key)) ||
        !Array.isArray(frame.args)) {
        return null;
    }
    const event = frame.event;
    const args = frame.args;
    if (event === 'goal/activation-changed') {
        if (args.length !== 1 || !isPlainObject(args[0]))
            return null;
        const payload = args[0];
        const sessionId = payload.sessionId;
        if (!isEventId(sessionId))
            return null;
        const keys = Reflect.ownKeys(payload);
        const hasGoal = Object.hasOwn(payload, 'goal');
        if (keys.length !== (hasGoal ? 2 : 1))
            return null;
        if (hasGoal && !isPlainObject(payload.goal))
            return null;
        const goal = hasGoal ? { ...payload.goal } : undefined;
        return {
            buildVirtualFrame: (virtualize) => ({
                type: 'emit',
                event,
                args: [hasGoal ? { sessionId: virtualize(sessionId), goal } : { sessionId: virtualize(sessionId) }],
            }),
        };
    }
    if (args.length !== 2 || !isEventId(args[0]))
        return null;
    const sessionId = args[0];
    const value = args[1];
    const valid = event === 'api-session/status'
        ? typeof value === 'boolean'
        : event === 'api-session/activity'
            ? typeof value === 'number' && Number.isFinite(value)
            : event === 'api-session/error'
                ? typeof value === 'string'
                : event === 'agent-preset/selected'
                    ? isEventId(value)
                    : false;
    if (!valid || typeof event !== 'string')
        return null;
    return {
        buildVirtualFrame: (virtualize) => ({
            type: 'emit',
            event,
            args: [
                virtualize(sessionId),
                event === 'agent-preset/selected' ? virtualize(value) : value,
            ],
        }),
    };
}
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}
function argsOf(payload) {
    if (!isPlainObject(payload))
        return undefined;
    return payload.args;
}
const TOP_LEVEL_FIELDS = new Set([
    'agentId',
    'parentSessionId',
    'childSessionId',
    'sessionId',
    'workspaceFileScopeId',
]);
const REQUEST_FIELDS = new Set([
    'sessionId',
    'parentSessionId',
    'childSessionId',
    'beforeSessionId',
]);
function forEachRegisteredSlot(fields, args, visit) {
    if (!isPlainObject(args))
        return;
    for (const field of fields) {
        if (TOP_LEVEL_FIELDS.has(field)) {
            visit(args, field);
            continue;
        }
        const request = args.request;
        if (!isPlainObject(request))
            continue;
        const short = field.slice('request.'.length);
        if (REQUEST_FIELDS.has(short)) {
            visit(request, short);
            continue;
        }
        if (field === 'request.workspaceId') {
            visit(request, 'workspaceId');
            continue;
        }
        const address = request.address;
        if (!isPlainObject(address))
            continue;
        if (address.kind === 'session')
            visit(address, 'sessionId');
        else if (address.kind === 'subagent') {
            visit(address, 'childSessionId');
            if (address.parentSessionId !== undefined)
                visit(address, 'parentSessionId');
        }
    }
}
function deepScanVirtualIds(value, depth, into) {
    if (depth <= 0)
        return;
    if (typeof value === 'string') {
        const parts = fromVirtual(value);
        if (parts !== undefined)
            into.push(parts);
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value)
            deepScanVirtualIds(item, depth - 1, into);
        return;
    }
    if (isPlainObject(value)) {
        for (const item of Object.values(value))
            deepScanVirtualIds(item, depth - 1, into);
    }
}
function collectVirtuals(fields, args) {
    if (fields === undefined) {
        const found = [];
        deepScanVirtualIds(args, 10, found);
        return found;
    }
    if (fields.length === 0)
        return [];
    const found = [];
    forEachRegisteredSlot(fields, args, (container, key) => {
        const parts = fromVirtual(container[key]);
        if (parts !== undefined)
            found.push(parts);
    });
    return found;
}
const interceptBypass = new AsyncLocalStorage();
/**
 * Execute `fn` while bypassing {@link installIntercept} on this process's
 * `typertGateway` so server-side handlers (`relayHandler`, `admin-routes`) in
 * dual-role `peer` mode read/mutate ONLY local sessions and never re-enter
 * outbound merged streams (anti-daisy-chaining + stream-storm prevention).
 */
export function runWithoutIntercept(fn) {
    return interceptBypass.run(true, fn);
}
function wrapLocalOnlyAsyncIterable(iterable) {
    return {
        [Symbol.asyncIterator]() {
            const iterator = runWithoutIntercept(() => iterable[Symbol.asyncIterator]());
            return {
                next: (...args) => runWithoutIntercept(() => iterator.next(...args)),
                ...(typeof iterator.return === 'function'
                    ? { return: (value) => runWithoutIntercept(() => iterator.return(value)) }
                    : {}),
                ...(typeof iterator.throw === 'function'
                    ? { throw: (e) => runWithoutIntercept(() => iterator.throw(e)) }
                    : {}),
            };
        },
    };
}
function wrapMaybePromisedIterable(result) {
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        return result.then((resolved) => isAsyncIterable(resolved) ? wrapLocalOnlyAsyncIterable(resolved) : resolved);
    }
    return isAsyncIterable(result) ? wrapLocalOnlyAsyncIterable(result) : result;
}
/**
 * Build a local-only view over `typertGateway` whose `invoke`, `stream`,
 * `wireStream.open` and `dispatchEventResult` bypass {@link installIntercept}.
 */
export function createLocalOnlyGateway(gateway) {
    const cachedWireStream = (() => {
        const ws = gateway.wireStream;
        if (ws === null || typeof ws !== 'object')
            return undefined;
        return new Proxy(ws, {
            get(target, prop, receiver) {
                const value = Reflect.get(target, prop, receiver);
                if (prop === 'open' && typeof value === 'function') {
                    return (...args) => wrapMaybePromisedIterable(runWithoutIntercept(() => Reflect.apply(value, target, args)));
                }
                return typeof value === 'function' ? value.bind(target) : value;
            },
        });
    })();
    return new Proxy(gateway, {
        get(target, prop, receiver) {
            if (prop === 'wireStream' && cachedWireStream !== undefined)
                return cachedWireStream;
            const value = Reflect.get(target, prop, receiver);
            if ((prop === 'invoke' || prop === 'dispatchRpc' || prop === 'dispatchEventResult') && typeof value === 'function') {
                return (...args) => runWithoutIntercept(() => Reflect.apply(value, target, args));
            }
            if ((prop === 'stream' || prop === 'openWireStream') && typeof value === 'function') {
                return (...args) => wrapMaybePromisedIterable(runWithoutIntercept(() => Reflect.apply(value, target, args)));
            }
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}
function restoreRegisteredFields(fields, args) {
    forEachRegisteredSlot(fields, args, (container, key) => {
        const parts = fromVirtual(container[key]);
        if (parts !== undefined) {
            container[key] = key === 'workspaceId' ? parts.id.replace(/^#\d+~/, '') : parts.id;
        }
    });
}
function mapStrings(value, map) {
    if (!Array.isArray(value))
        return value;
    return value.map((item) => (typeof item === 'string' ? map(item) : item));
}
// The `dsh-session:` codec and the shared scan rule (T41a-fix2): ONE module
// serves both ends — the relay server scans these same positions
// (relay-server.ts), so where a reference can hide is decided in exactly
// one place.
import { SESSION_REFERENCE_URI, decodeSessionReferenceUri, encodeSessionReferenceUri, mapReferenceTexts, } from './session-reference.js';
function rewriteMentionUri(mention, target) {
    const match = /\((dsh-session:[^\s)]*)\)\s*$/.exec(mention);
    if (match === null || match[1] === undefined)
        return undefined;
    if (decodeSessionReferenceUri(match[1]) === undefined)
        return undefined;
    const head = mention.slice(0, match.index);
    const tail = mention.slice(match.index + match[0].length);
    return `${head}(${encodeSessionReferenceUri(target)})${tail}`;
}
/**
 * The prompt-text half of the reference discipline (T41a-fix, widened by
 * T41a-fix2): DSH injects whatever a canonical `dsh-session:` address in an
 * injectable text names (prepareDirectMessages → readSurface, no access
 * check of its own), and the relay server refuses addresses naming a session
 * off its share table. WHERE those texts live is the shared rule
 * (session-reference.ts — prompt content, a queue EDIT's replacement
 * content, every string of a commands/execute call): the same rule the
 * server scans by, so the ends cannot drift. Before a call travels, every
 * address carrying a virtual id of THIS server is restored to the original
 * id — and an address naming anything else (a LOCAL session of this
 * sub-client, another server's virtual id) is a refusal: the server does
 * not have that session. Non-canonical tokens are left alone — the host
 * parser throws its own business error on those. Returns the args to
 * forward (clone-on-write) and whether the call may travel at all.
 */
function restoreSessionReferences(args, namespace, method, serverId) {
    let ok = true;
    const mapped = mapReferenceTexts(namespace, method, args, (text) => {
        const pieces = [];
        let last = 0;
        let changed = false;
        for (const match of text.matchAll(SESSION_REFERENCE_URI)) {
            const uri = match[1] ?? match[2];
            const start = match.index ?? 0;
            pieces.push(text.slice(last, start));
            const id = uri === undefined ? undefined : decodeSessionReferenceUri(uri);
            if (uri === undefined || id === undefined) {
                pieces.push(match[0]);
            }
            else {
                const parts = fromVirtual(id);
                if (parts === undefined || parts.serverId !== serverId) {
                    ok = false;
                    pieces.push(match[0]);
                }
                else {
                    changed = true;
                    const restored = uri === match[0] ? encodeSessionReferenceUri(parts.id) : `${match[0].slice(0, match[0].length - uri.length - 1)}${encodeSessionReferenceUri(parts.id)})`;
                    pieces.push(restored);
                }
            }
            last = start + match[0].length;
        }
        if (!changed)
            return text;
        pieces.push(text.slice(last));
        return pieces.join('');
    });
    return { args: mapped, ok };
}
function deepEqualJson(a, b, depth = 0) {
    if (Object.is(a, b))
        return true;
    if (depth > 32 || a === null || b === null || typeof a !== 'object' || typeof b !== 'object')
        return false;
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
            return false;
        for (let i = 0; i < a.length; i += 1) {
            if (!deepEqualJson(a[i], b[i], depth + 1))
                return false;
        }
        return true;
    }
    const recA = a;
    const recB = b;
    const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
    const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
    if (keysA.length !== keysB.length)
        return false;
    for (const key of keysA) {
        if (!Object.prototype.hasOwnProperty.call(recB, key))
            return false;
        if (!deepEqualJson(recA[key], recB[key], depth + 1))
            return false;
    }
    return true;
}
function unwrapFollowSeq(record) {
    if (!isPlainObject(record))
        return undefined;
    const ev = record.type === 'event' && isPlainObject(record.event) ? record.event : record;
    return typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) ? ev.seq : undefined;
}
function extractContiguousDelta(records, fromCursor, toCursor) {
    if (toCursor <= fromCursor)
        return undefined;
    let expected = fromCursor + 1;
    const out = [];
    for (const rec of records) {
        const seq = unwrapFollowSeq(rec);
        if (seq === undefined)
            return undefined;
        if (seq <= fromCursor)
            continue;
        if (seq === expected && seq <= toCursor) {
            out.push(isPlainObject(rec) && rec.type === 'event' ? rec : { type: 'event', event: rec });
            expected += 1;
        }
        else {
            return undefined;
        }
    }
    return expected === toCursor + 1 ? out : undefined;
}
function adjustAssistantRevision(frame, revOffset) {
    if (revOffset === 0 || !isPlainObject(frame) || frame.type !== 'assistant-stream')
        return frame;
    if (isPlainObject(frame.frame) && typeof frame.frame.revision === 'number') {
        return { ...frame, frame: { ...frame.frame, revision: frame.frame.revision + revOffset } };
    }
    if (typeof frame.revision === 'number') {
        return { ...frame, revision: frame.revision + revOffset };
    }
    return frame;
}
function prepareSnapshotForYield(snap, wantsAssistantStream, preserveLiveAssistant = false) {
    const hasAsst = 'assistantStream' in snap && snap.assistantStream !== undefined;
    if (hasAsst) {
        return preserveLiveAssistant ? snap : { ...snap, assistantStream: { revision: 0 } };
    }
    if (!wantsAssistantStream)
        return snap;
    return { ...snap, assistantStream: { revision: 0 } };
}
export function rewriteFrame(endpoint, frame, serverId, remoteDefault) {
    const virtualize = (id) => toVirtual(serverId, id);
    if (endpoint === 'session/follow') {
        if (!isPlainObject(frame) || frame.type !== 'snapshot' || !isPlainObject(frame.header))
            return frame;
        const header = { ...frame.header };
        if (typeof header.id === 'string')
            header.id = virtualize(header.id);
        if (typeof header.parentSession === 'string')
            header.parentSession = virtualize(header.parentSession);
        const out = { ...frame, header };
        if (isPlainObject(frame.projections) && isPlainObject(frame.projections.values)) {
            const unselectedDefault = frame.projections.asOfSeq === -1 ? remoteDefault : undefined;
            const nextValues = virtualizeProjectionValues(frame.projections.values, serverId, unselectedDefault);
            if (nextValues !== frame.projections.values) {
                out.projections = { ...frame.projections, values: nextValues };
            }
        }
        return out;
    }
    if (endpoint === 'job/list') {
        if (!isPlainObject(frame) || frame.type !== 'rows' || !Array.isArray(frame.jobs))
            return frame;
        return {
            ...frame,
            jobs: frame.jobs.map((job) => isPlainObject(job) && typeof job.owner === 'string' ? { ...job, owner: virtualize(job.owner) } : job),
        };
    }
    if (endpoint === 'job/follow') {
        if (!isPlainObject(frame) || !isPlainObject(frame.job) || typeof frame.job.owner !== 'string')
            return frame;
        return { ...frame, job: { ...frame.job, owner: virtualize(frame.job.owner) } };
    }
    return frame;
}
export function rewriteResult(endpoint, value, serverId, remoteDefault) {
    const virtualize = (id) => toVirtual(serverId, id);
    if (endpoint === 'session/create' || endpoint === 'session/fork' || endpoint === 'sidechat/fork') {
        if (!isPlainObject(value) || typeof value.sessionId !== 'string')
            return value;
        const agentPreset = endpoint === 'session/create' && typeof value.agentPreset === 'string' && value.agentPreset !== ''
            ? virtualize(value.agentPreset)
            : value.agentPreset;
        return endpoint === 'session/create' && value.agentPreset !== undefined
            ? { ...value, sessionId: virtualize(value.sessionId), agentPreset }
            : { ...value, sessionId: virtualize(value.sessionId) };
    }
    if (endpoint === 'rewind/rewind') {
        if (!isPlainObject(value) || typeof value.newSessionId !== 'string' || value.newSessionId === '')
            return value;
        return { ...value, newSessionId: virtualize(value.newSessionId) };
    }
    if (endpoint === 'agentPresets/select' || endpoint === 'agentPresets/composed') {
        return typeof value === 'string' && value !== '' ? virtualize(value) : value;
    }
    if (endpoint === 'messageFeedback/list' || endpoint === 'messageFeedback/put' || endpoint === 'messageFeedback/delete') {
        if (!isPlainObject(value) || value.ok !== false || !isPlainObject(value.error))
            return value;
        const error = value.error;
        if (typeof error.sessionId !== 'string')
            return value;
        return { ...value, error: { ...error, sessionId: virtualize(error.sessionId) } };
    }
    if (endpoint === 'sessionFeedback/record') {
        if (!isPlainObject(value) || value.ok !== false || !isPlainObject(value.error))
            return value;
        const error = value.error;
        if (typeof error.sessionId !== 'string')
            return value;
        return { ...value, error: { ...error, sessionId: virtualize(error.sessionId) } };
    }
    if (endpoint === 'sessionReferenceResolver/candidates') {
        if (!Array.isArray(value))
            return value;
        return value.map((row) => {
            if (!isPlainObject(row) || typeof row.sessionId !== 'string')
                return row;
            const virtual = virtualize(row.sessionId);
            let next = { ...row, sessionId: virtual };
            if (typeof row.mention === 'string') {
                const rewritten = rewriteMentionUri(row.mention, virtual);
                if (rewritten !== undefined)
                    next = { ...next, mention: rewritten };
            }
            return next;
        });
    }
    if (endpoint === 'workspace/pinSession' || endpoint === 'workspace/unpinSession') {
        if (!isPlainObject(value))
            return value;
        return { ...value, pinnedSessionIds: mapStrings(value.pinnedSessionIds, virtualize) };
    }
    if (endpoint === 'workspace/archiveSession' || endpoint === 'workspace/unarchiveSession') {
        if (!isPlainObject(value))
            return value;
        return { ...value, archivedSessionIds: mapStrings(value.archivedSessionIds, virtualize) };
    }
    if (endpoint === 'session/projections') {
        if (!isPlainObject(value) || !isPlainObject(value.values))
            return value;
        const unselectedDefault = value.asOfSeq === -1 ? remoteDefault : undefined;
        const nextValues = virtualizeProjectionValues(value.values, serverId, unselectedDefault);
        const withKind = typeof value.kind === 'string'
            ? value
            : (typeof value.asOfSeq === 'number' ? { ...value, kind: 'sequenced' } : value);
        if (nextValues === value.values) {
            return withKind === value ? value : { ...withKind, values: nextValues };
        }
        return { ...withKind, values: nextValues };
    }
    if (endpoint === 'session/selectModel' || endpoint === 'subagents/selectModelByUser') {
        if (!isPlainObject(value) || !isPlainObject(value.selected) || typeof value.selected.provider !== 'string') {
            return value;
        }
        return { ...value, selected: { ...value.selected, provider: virtualize(value.selected.provider) } };
    }
    if (endpoint === 'environmentOption/state' || endpoint === 'execHostOption/state') {
        if (!isPlainObject(value))
            return value;
        const hosts = Array.isArray(value.hosts)
            ? value.hosts.map((host) => isPlainObject(host) && typeof host.handle === 'string' && host.handle !== ''
                ? { ...host, handle: virtualize(host.handle) }
                : host)
            : value.hosts;
        const selection = isPlainObject(value.selection) && typeof value.selection.host === 'string' && value.selection.host !== ''
            ? { ...value.selection, host: virtualize(value.selection.host) }
            : value.selection;
        return { ...value, hosts, selection };
    }
    if (endpoint === 'environmentOption/setSelection' || endpoint === 'execHostOption/setSelection') {
        if (!isPlainObject(value) || typeof value.host !== 'string' || value.host === '')
            return value;
        return { ...value, host: virtualize(value.host) };
    }
    return value;
}
/**
 * Rewrite one SERVER-side `$events` frame for the local UI (T32), or `null`
 * to drop it. Wire shapes verified against dsh-api-gateway (frames:
 * `openRemoteEvents`/`broadcastRemoteEvent`/`startRemoteEvent`/
 * `finishRemoteEvent`; consumer validation: lib/client.js
 * `parseRemoteEventFrame` — every variant demands EXACT keys, so rewriting
 * must rename in place and never add or remove a field):
 *
 * - `waterfall`: `{type, event, eventId, agentId, request}` — `eventId` and
 *   `agentId` become virtual; `request` passes verbatim (the projection the
 *   gateway already stripped `agent`/`signal` from carries no session id:
 *   approval requests are `{toolName, callId, reason?, displayReason?}`,
 *   question requests `{questions:[…]}` — dsh-tools / dsh-user-questions).
 *   The server already prefixed the eventId with its per-subscription token
 *   (`<token>.<eventId>`); this layer treats that as opaque and wraps the
 *   whole thing in `zr~<serverId>~`.
 * - `cancel`: `{type, eventId}` — the correlation id goes virtual so the UI
 *   can match it against the waterfall it showed and close the prompt.
 * - `emit`: dropped, with ONE exception (T75) — a well-formed
 *   `api-session/status` frame (the only emit the server forwards, and only
 *   for accessible sessions) has its `args[0]` session id virtualized and
 *   its `args[1]` running flag passed through, so the UI's
 *   `api-session/status` listener keeps the remote session's running state
 *   in step with the host's (RT dsh-api-session-controller lib/client.js
 *   `handleSessionStatus`).
 * - everything else — `ready`, non-status emits, non-objects, unknown
 *   types, and any frame failing the client face's exact-keys shape — is
 *   DROPPED (T32-fix2 mirrors the server side). `ready` and the other emits
 *   carry facts the UI must never see (the local stream opened with ITS
 *   ready frame; emits broadcast server-wide state); a malformed frame that
 *   slipped through would fail `parseRemoteEventFrame` and take the UI's
 *   whole `$events` generation down with it, failing and reconnecting in a
 *   loop. Mirrors the server's own forwardable-shape gate, so the two ends
 *   disagree on nothing.
 */
export function rewriteRemoteEventFrame(frame, serverId) {
    const virtualize = (id) => toVirtual(serverId, id);
    if (!isPlainObject(frame))
        return null;
    if (frame.type === 'ready')
        return null;
    if (frame.type === 'emit') {
        const parsed = parseForwardableSessionEmit(frame);
        if (parsed === null)
            return null;
        return parsed.buildVirtualFrame(virtualize);
    }
    if (frame.type === 'waterfall') {
        if (!isForwardableWaterfall(frame))
            return null;
        return { ...frame, eventId: virtualize(frame.eventId), agentId: virtualize(frame.agentId) };
    }
    if (frame.type === 'cancel') {
        if (!isForwardableCancel(frame))
            return null;
        return { ...frame, eventId: virtualize(frame.eventId) };
    }
    return null;
}
const MAX_FAILURES = 20;
/**
 * The T52 catalog-refresh frame the merged `$events` leg pushes whenever the
 * relay's serving identity appears or changes. Host events reach the UI's
 * `ctx.remote.$on` listeners exactly as `emit` frames of the `$events` stream
 * (RT dsh-api-gateway lib/client.js: ClientRemoteEvents.pumpEvents →
 * `frame.type === "emit"` → `deliver` → the cordis dispatch, :785-815), and
 * the model-selection service re-pulls its cached catalog on four such
 * events — `llm/adapters-updated`, `settings/document-updated` and the two
 * credentials events (dsh-client-ui-model-selection lib/client.js:372-383);
 * its one shared load never re-fetches while it reads `ready`, so without
 * this nudge a sub-client would keep the pre-connect catalog until the page
 * is reloaded. `llm/adapters-updated` is the honest one: its meaning IS "the
 * model inputs changed", its listeners only refresh views
 * (ui-settings-models / ui-settings-account / ui-settings-subagent / dsh-acp
 * — all ignore the arguments), and the frame shape is the parser's
 * exact-keys `emit` (`{type, event, args}`, args a JSON array —
 * lib/client.js:912-920), which is why `args` is `[]`. Synthesized
 * client-side only: the local leg's own frames are untouched, and host-side
 * listeners of the same name never see this frame (it travels the UI stream
 * inward, never back).
 */
function catalogRefreshFrame() {
    return { type: 'emit', event: 'llm/adapters-updated', args: [] };
}
const MAX_CLOSED_SESSIONS = 200;
function closedReasonOf(error) {
    return error.reason === 'client' || error.reason === 'idle' ? error.reason : 'manual';
}
function isAsyncIterable(value) {
    if (value === null || typeof value !== 'object')
        return false;
    return typeof value[Symbol.asyncIterator] === 'function';
}
function relayIdentityOf(client) {
    const info = client.handshakeInfo;
    if (info === undefined || info.serverId === '')
        return undefined;
    return { serverId: info.serverId, serverName: info.serverName };
}
function relaySnapshotOf(client) {
    const info = client.handshakeInfo;
    if (info === undefined || info.serverId === '')
        return undefined;
    return {
        identity: { serverId: info.serverId, serverName: info.serverName },
        ...(info.capabilities !== undefined ? { capabilities: info.capabilities } : {}),
    };
}
function createFrameChannel() {
    const items = [];
    let waiter;
    let ended = false;
    let failure;
    return {
        push(frame) {
            if (ended)
                return;
            if (waiter !== undefined) {
                const pending = waiter;
                waiter = undefined;
                pending.resolve({ value: frame, done: false });
                return;
            }
            items.push(frame);
        },
        end() {
            if (ended)
                return;
            ended = true;
            if (waiter !== undefined) {
                const pending = waiter;
                waiter = undefined;
                pending.resolve({ value: undefined, done: true });
            }
        },
        fail(error) {
            if (ended)
                return;
            ended = true;
            if (waiter !== undefined) {
                const pending = waiter;
                waiter = undefined;
                pending.reject(error);
                return;
            }
            failure = { error };
        },
        next() {
            if (items.length > 0)
                return Promise.resolve({ value: items.shift(), done: false });
            if (failure !== undefined) {
                const stored = failure;
                failure = undefined;
                return Promise.reject(stored.error);
            }
            if (ended)
                return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve, reject) => {
                waiter = { resolve, reject };
            });
        },
    };
}
const workspaceEpochsByGateway = new WeakMap();
function getGatewayWorkspaceEpochState(raw) {
    let state = workspaceEpochsByGateway.get(raw);
    if (state === undefined) {
        state = { server: new Map(), perWorkspace: new Map() };
        workspaceEpochsByGateway.set(raw, state);
    }
    return state;
}
function removedWorkspaceEpochsFor(perWorkspace, serverId) {
    let map = perWorkspace.get(serverId);
    if (map === undefined) {
        map = new Map();
        perWorkspace.set(serverId, map);
    }
    return map;
}
async function* mergedGlobalStream(deps) {
    const { endpoint, namespace, method, local, relay, signal, recordFailure, log, clock } = deps;
    if (signal?.aborted === true)
        return;
    const onDiagnostic = (message) => {
        log?.('client merge dropped a frame on %s: %s', endpoint, message);
    };
    const initial = relayIdentityOf(relay);
    const sessionSlot = deps.createSessionInventorySlot?.();
    const makeMerger = (identity) => endpoint === 'session/control'
        ? createControlMerger({ serverId: identity.serverId, serverName: identity.serverName, onDiagnostic })
        : createWorkspaceMerger({
            serverId: identity.serverId,
            serverName: identity.serverName,
            ...(deps.workspaceEpochState !== undefined && identity.serverId !== ''
                ? {
                    workspaceEpoch: deps.workspaceEpochState.server.get(identity.serverId) ?? 0,
                    removedWorkspaceEpochs: removedWorkspaceEpochsFor(deps.workspaceEpochState.perWorkspace, identity.serverId),
                }
                : {}),
            onDiagnostic,
            now: clock.now,
            lang: deps.lang,
            ...(sessionSlot !== undefined ? { onKnownSessions: (ids) => sessionSlot.replace(ids) } : {}),
        });
    let merger = makeMerger({ serverId: initial?.serverId ?? '', serverName: initial?.serverName ?? '' });
    let localBaselineFrame = undefined;
    const annotationOf = (state) => {
        if (state === 'revoked')
            return 'revoked';
        if (state === 'unpaired')
            return 'unpaired';
        if (state !== 'online')
            return 'offline';
        const different = relay.compat?.different;
        return different !== undefined && different.length > 0 ? 'mismatch' : 'none';
    };
    let currentAnnotation = annotationOf(relay.state);
    merger.setStatus(currentAnnotation);
    const applyAnnotation = (next) => {
        if (next === currentAnnotation)
            return;
        currentAnnotation = next;
        merger.setStatus(next);
        for (const frame of merger.onStatusChanged())
            channel.push(frame);
    };
    const channel = createFrameChannel();
    let alive = true;
    let currentController;
    let lastLang = resolveInterceptLang(deps.lang);
    const informCurrentSession = () => {
        const nextLang = resolveInterceptLang(deps.lang);
        if (nextLang !== lastLang) {
            lastLang = nextLang;
            for (const frame of merger.onStatusChanged())
                channel.push(frame);
        }
        const read = deps.getCurrentSession();
        if (read.kind === 'unavailable')
            return;
        for (const frame of merger.setCurrentSession(read.kind === 'open' ? read.sessionId : undefined))
            channel.push(frame);
    };
    const offCurrentSession = deps.watchCurrentSession(informCurrentSession);
    const offUninstall = deps.watchUninstall(() => {
        try {
            const read = deps.getCurrentSession();
            merger.setCurrentSession(read.kind === 'open' ? read.sessionId : undefined);
            applyAnnotation('unpaired');
            merger.onRemoteDown();
            currentController?.abort();
        }
        catch {
        }
        finally {
            flushWaiters();
        }
    });
    let sessionPoll = undefined;
    const pollCurrentSession = () => {
        sessionPoll = undefined;
        if (!alive)
            return;
        if (merger.hasPendingHide)
            informCurrentSession();
        if (alive && merger.hasPendingHide)
            sessionPoll = clock.setTimeout(pollCurrentSession, CURRENT_SESSION_POLL_MS);
    };
    const ensureSessionPoll = () => {
        if (sessionPoll === undefined && alive && merger.hasPendingHide) {
            sessionPoll = clock.setTimeout(pollCurrentSession, CURRENT_SESSION_POLL_MS);
        }
    };
    informCurrentSession();
    let reopenNow = false;
    const onlineWaiters = [];
    const flushWaiters = () => {
        for (const wake of onlineWaiters.splice(0))
            wake();
    };
    const onState = (state) => {
        try {
            if (state === 'unpaired' || state === 'revoked') {
                const read = deps.getCurrentSession();
                if (state === 'unpaired' && read.kind === 'unavailable') {
                    merger.setCurrentSession(undefined);
                }
                else {
                    informCurrentSession();
                }
                applyAnnotation(annotationOf(state));
                merger.onRemoteDown();
                ensureSessionPoll();
                currentController?.abort();
                return;
            }
            if (state !== 'online') {
                applyAnnotation(annotationOf(state));
                return;
            }
            const next = relayIdentityOf(relay);
            if (next === undefined)
                return;
            if (next.serverId !== merger.serverId) {
                currentAnnotation = 'none';
                if (currentController !== undefined) {
                    reopenNow = true;
                    currentController.abort();
                }
                return;
            }
            applyAnnotation(annotationOf(state));
            if (next.serverName !== merger.serverName) {
                merger.retarget(next);
                for (const frame of merger.onServerRenamed())
                    channel.push(frame);
            }
        }
        catch (error) {
            log?.('client merge state handler failed on %s: %s', endpoint, messageOf(error));
        }
        finally {
            flushWaiters();
        }
    };
    let offState;
    try {
        offState = relay.subscribe(onState);
    }
    catch (error) {
        log?.('client merge on %s degraded to local-only: %s', endpoint, messageOf(error));
        sessionSlot?.dispose();
        yield* localOnly(local);
        return;
    }
    const onExternalAbort = () => {
        alive = false;
        currentController?.abort();
        flushWaiters();
        channel.end();
    };
    if (signal !== undefined)
        signal.addEventListener('abort', onExternalAbort);
    const waitOnline = async () => {
        await new Promise((resolve) => {
            onlineWaiters.push(resolve);
        });
    };
    const localIterator = local[Symbol.asyncIterator]();
    const noteForwardedSessions = (frames) => {
        if (endpoint !== 'workspace/follow')
            return;
        const ids = virtualSessionIdsInWorkspaceFrames(frames);
        if (ids.length > 0)
            deps.summarySync.noteForwardedSessionIds(ids);
    };
    const pumpLocal = async () => {
        try {
            while (alive) {
                const result = await localIterator.next();
                if (result.done === true)
                    break;
                informCurrentSession();
                if (isPlainObject(result.value) && (result.value.type === 'baseline' || result.value.type === 'replace')) {
                    localBaselineFrame = result.value;
                }
                const out = merger.onLocal(result.value);
                for (const frame of out)
                    channel.push(frame);
                noteForwardedSessions(out);
                ensureSessionPoll();
            }
        }
        catch (error) {
            if (alive)
                channel.fail(error);
            return;
        }
        if (!alive)
            return;
        alive = false;
        currentController?.abort();
        flushWaiters();
        channel.end();
    };
    const pumpRemote = async () => {
        let reopenDelayMs = REMOTE_REOPEN_FIRST_MS;
        try {
            while (alive) {
                const identity = relayIdentityOf(relay);
                if (identity === undefined || relay.state !== 'online') {
                    await waitOnline();
                    continue;
                }
                if (identity.serverId !== merger.serverId) {
                    const prevServerId = merger.serverId;
                    const gone = merger.onRemoteGone();
                    const removes = gone.filter((frame) => isPlainObject(frame) && frame.type === 'remove');
                    if (endpoint === 'workspace/follow' && prevServerId !== '' && removes.length > 0 && deps.workspaceEpochState !== undefined) {
                        deps.workspaceEpochState.server.set(prevServerId, (deps.workspaceEpochState.server.get(prevServerId) ?? 0) + 1);
                    }
                    for (const frame of gone)
                        channel.push(frame);
                    merger = makeMerger(identity);
                    if (localBaselineFrame !== undefined) {
                        for (const out of merger.onLocal(localBaselineFrame))
                            void out;
                    }
                    currentAnnotation = annotationOf(relay.state);
                    merger.setStatus(currentAnnotation);
                }
                const controller = new AbortController();
                currentController = controller;
                try {
                    const stream = relay.openStream(namespace, method, {}, controller.signal);
                    let served = false;
                    for await (const frame of stream) {
                        if (!alive || controller.signal.aborted)
                            break;
                        if (!served) {
                            served = true;
                            reopenDelayMs = REMOTE_REOPEN_FIRST_MS;
                        }
                        informCurrentSession();
                        deps.onRemoteFrame?.(identity.serverId, endpoint, frame);
                        const out = merger.onRemote(frame);
                        for (const outFrame of out)
                            channel.push(outFrame);
                        noteForwardedSessions(out);
                        ensureSessionPoll();
                    }
                }
                catch (error) {
                    if (alive && !controller.signal.aborted && signal?.aborted !== true) {
                        recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal');
                    }
                }
                finally {
                    if (currentController === controller)
                        currentController = undefined;
                }
                if (!alive)
                    return;
                merger.onRemoteDown();
                if (reopenNow) {
                    reopenNow = false;
                    continue;
                }
                if (relay.state === 'online') {
                    await waitReopen(clock, waitOnline, reopenDelayMs);
                    reopenDelayMs = Math.min(reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS);
                    continue;
                }
                await waitOnline();
            }
        }
        catch (error) {
            if (alive)
                onDiagnostic(`remote leg stopped: ${messageOf(error)}`);
        }
    };
    void pumpLocal();
    void pumpRemote().catch(() => { });
    try {
        while (true) {
            const result = await channel.next();
            if (result.done === true)
                break;
            yield result.value;
        }
    }
    finally {
        alive = false;
        if (sessionPoll !== undefined)
            clock.clearTimeout(sessionPoll);
        offCurrentSession();
        offUninstall();
        offState();
        if (signal !== undefined)
            signal.removeEventListener('abort', onExternalAbort);
        currentController?.abort();
        flushWaiters();
        sessionSlot?.dispose();
        void Promise.resolve(localIterator.return?.(undefined)).catch(() => { });
    }
}
async function* localOnly(local) {
    for await (const frame of local)
        yield frame;
}
function createSessionSummarySync() {
    const MAX_PENDING_IDS = 512;
    const listeners = new Set();
    const pending = new Set();
    return {
        noteForwardedSessionIds(ids) {
            for (const id of ids) {
                pending.delete(id);
                if (pending.size >= MAX_PENDING_IDS) {
                    const oldest = pending.keys().next();
                    if (oldest.done !== true)
                        pending.delete(oldest.value);
                }
                pending.add(id);
            }
            for (const listener of [...listeners])
                listener(ids);
        },
        onForwardedSessionIds(fn) {
            listeners.add(fn);
            return () => {
                listeners.delete(fn);
            };
        },
        consumePendingRequest() {
            const was = [...pending];
            pending.clear();
            return was;
        },
    };
}
async function* mergedEventsStream(deps) {
    const { local, relay, signal, recordFailure, log, clock } = deps;
    if (signal?.aborted === true)
        return;
    const channel = createFrameChannel();
    let alive = true;
    let currentController;
    let legServerId;
    let shownEvents = new Set();
    let localOpened = false;
    let refreshKey;
    let deferredRefresh = false;
    let stateSeen;
    const pushRefresh = () => {
        if (!localOpened) {
            deferredRefresh = true;
            return;
        }
        channel.push(catalogRefreshFrame());
    };
    /**
     * T63: fetch the server's `session/list` once and announce every row as a
     * synthesized `api-session/added` emit ({@link sessionSummaryAddedFrames}) —
     * the list rows the UI never received because its one pull ran while the
     * relay was offline. Deferred past the local `ready` like the catalog
     * frame, single-flight (a nudge burst collapses into the running fetch),
     * and a failure is diagnostics only — the next nudge or serving period
     * retries.
     *
     * T65: only ids NOT announced yet are pushed (a re-pushed row races the
     * host's own applyMutation — a late snapshot can flip a just-idle session
     * back to running), and the ids this round ASKED ABOUT — the triggering
     * batches, tombstones the server list will never return among them — are
     * marked on success, so a kept tombstone nudges exactly once instead of
     * re-pulling the whole list on every workspace frame.
     */
    let deferredSummarySync = false;
    const deferredIds = new Set();
    let summarySyncInFlight = false;
    const announced = new Set();
    const askAttempts = new Map();
    const askedForGood = new Set();
    const retryAt = new Map();
    const pendingOfflineIds = new Set();
    const MAX_ASK_ATTEMPTS = 3;
    const ASK_RETRY_FIRST_MS = 2_000;
    const ASK_RETRY_SECOND_MS = 10_000;
    let retryTimer = undefined;
    let retryTimerAt = undefined;
    let midFlightBatches = [];
    let pendingFullRefresh = false;
    let askingNow = [];
    const latestLiveStatus = new Map();
    const scheduleRetry = () => {
        if (!alive || retryAt.size === 0) {
            if (retryTimer !== undefined) {
                clock.clearTimeout(retryTimer);
                retryTimer = undefined;
                retryTimerAt = undefined;
            }
            return;
        }
        const earliest = Math.min(...retryAt.values());
        if (retryTimer !== undefined && retryTimerAt === earliest)
            return;
        if (retryTimer !== undefined) {
            clock.clearTimeout(retryTimer);
            retryTimer = undefined;
            retryTimerAt = undefined;
        }
        retryTimerAt = earliest;
        retryTimer = clock.setTimeout(() => {
            retryTimer = undefined;
            retryTimerAt = undefined;
            if (!alive)
                return;
            const nowMs = clock.now();
            const due = [];
            for (const [id, at] of retryAt) {
                if (at <= nowMs) {
                    retryAt.delete(id);
                    due.push(id);
                }
            }
            if (due.length > 0)
                runSummarySync(due);
            scheduleRetry();
        }, Math.max(0, earliest - clock.now()));
    };
    const runSummarySync = (triggerIds = [], fullRefresh = triggerIds.length === 0) => {
        if (!alive)
            return;
        if (!localOpened) {
            deferredSummarySync = true;
            for (const id of triggerIds)
                deferredIds.add(id);
            if (fullRefresh)
                pendingFullRefresh = true;
            return;
        }
        if (summarySyncInFlight) {
            midFlightBatches.push(...triggerIds);
            if (fullRefresh)
                pendingFullRefresh = true;
            return;
        }
        const identity = relayIdentityOf(relay);
        if (identity === undefined || relay.state !== 'online') {
            for (const id of triggerIds) {
                if (!announced.has(id) && !askedForGood.has(id))
                    pendingOfflineIds.add(id);
            }
            return;
        }
        summarySyncInFlight = true;
        askingNow = [...new Set(triggerIds)];
        for (const id of askingNow)
            askAttempts.set(id, (askAttempts.get(id) ?? 0) + 1);
        void relay.invoke('session', 'list', { _request: {} }, undefined).then((value) => {
            summarySyncInFlight = false;
            if (!alive)
                return;
            const round = askingNow;
            askingNow = [];
            const frames = sessionSummaryAddedFrames(value, identity.serverId, deps.getRemoteDefault(identity.serverId));
            const returned = new Set();
            for (const frame of frames) {
                const row = frame.args[0];
                const rowId = isPlainObject(row) && typeof row.sessionId === 'string' ? row.sessionId : undefined;
                if (rowId === undefined)
                    continue;
                returned.add(rowId);
                retryAt.delete(rowId);
                pendingOfflineIds.delete(rowId);
                if (announced.has(rowId))
                    continue;
                announced.add(rowId);
                channel.push(frame);
                const liveRunning = latestLiveStatus.get(rowId);
                if (liveRunning !== undefined && liveRunning !== (isPlainObject(row) && row.running === true)) {
                    channel.push({ type: 'emit', event: 'api-session/status', args: [rowId, liveRunning] });
                }
            }
            for (const id of round) {
                if (returned.has(id)) {
                    retryAt.delete(id);
                    pendingOfflineIds.delete(id);
                    continue;
                }
                const attempts = askAttempts.get(id) ?? 0;
                if (attempts >= MAX_ASK_ATTEMPTS) {
                    askedForGood.add(id);
                    pendingOfflineIds.delete(id);
                }
                else {
                    retryAt.set(id, clock.now() + (attempts <= 1 ? ASK_RETRY_FIRST_MS : ASK_RETRY_SECOND_MS));
                }
            }
            scheduleRetry();
            const queued = midFlightBatches;
            midFlightBatches = [];
            const needsFull = pendingFullRefresh;
            pendingFullRefresh = false;
            if (queued.length > 0 || needsFull)
                runSummarySync(queued, needsFull);
        }, (error) => {
            summarySyncInFlight = false;
            const round = askingNow;
            askingNow = [];
            const queued = midFlightBatches;
            midFlightBatches = [];
            const needsFull = pendingFullRefresh;
            pendingFullRefresh = false;
            recordFailure('session/list', error instanceof RelayError ? error.code : 'internal');
            if (!alive)
                return;
            if (relay.state !== 'online') {
                for (const id of round) {
                    if (!announced.has(id) && !askedForGood.has(id))
                        pendingOfflineIds.add(id);
                }
                for (const id of queued) {
                    if (!announced.has(id) && !askedForGood.has(id))
                        pendingOfflineIds.add(id);
                }
                return;
            }
            for (const id of round) {
                if (announced.has(id)) {
                    retryAt.delete(id);
                    pendingOfflineIds.delete(id);
                    continue;
                }
                const attempts = askAttempts.get(id) ?? 0;
                if (attempts >= MAX_ASK_ATTEMPTS) {
                    askedForGood.add(id);
                    pendingOfflineIds.delete(id);
                }
                else {
                    retryAt.set(id, clock.now() + (attempts <= 1 ? ASK_RETRY_FIRST_MS : ASK_RETRY_SECOND_MS));
                }
            }
            scheduleRetry();
            const nextQueued = queued.filter((id) => !announced.has(id) && !askedForGood.has(id) && !retryAt.has(id));
            if (nextQueued.length > 0 || needsFull)
                runSummarySync(nextQueued, needsFull);
        });
    };
    const handleForwardedBatch = (ids) => {
        if (!ids.some((id) => !announced.has(id) && !askedForGood.has(id) && !retryAt.has(id)))
            return;
        runSummarySync(ids);
    };
    let statusSeq = 0;
    const liveStatusSeq = new Map();
    let statusSyncInFlight = false;
    let pendingStatusSync = false;
    let deferredStatusSync = false;
    const runStatusSync = () => {
        if (!alive)
            return;
        if (!localOpened) {
            deferredStatusSync = true;
            return;
        }
        if (statusSyncInFlight) {
            pendingStatusSync = true;
            return;
        }
        const identity = relayIdentityOf(relay);
        if (identity === undefined || relay.state !== 'online')
            return;
        statusSyncInFlight = true;
        liveStatusSeq.clear();
        const startSeq = ++statusSeq;
        void relay.invoke('session', 'list', { _request: {} }, undefined).then((value) => {
            statusSyncInFlight = false;
            if (!alive)
                return;
            const rows = isPlainObject(value) && Array.isArray(value.items) ? value.items : [];
            for (const row of rows) {
                if (!isPlainObject(row) || typeof row.sessionId !== 'string' || row.sessionId === '')
                    continue;
                if ((liveStatusSeq.get(row.sessionId) ?? 0) > startSeq)
                    continue;
                channel.push({
                    type: 'emit',
                    event: 'api-session/status',
                    args: [toVirtual(identity.serverId, row.sessionId), row.running === true],
                });
            }
            if (pendingStatusSync) {
                pendingStatusSync = false;
                runStatusSync();
            }
        }, (error) => {
            statusSyncInFlight = false;
            if (!alive)
                return;
            recordFailure('session/list', error instanceof RelayError ? error.code : 'internal');
            if (pendingStatusSync) {
                pendingStatusSync = false;
                runStatusSync();
            }
        });
    };
    const noteOnlineIdentity = (identity, firstOnline) => {
        const key = `${identity.serverId}\u0000${identity.serverName}`;
        if (!firstOnline && key === refreshKey)
            return;
        refreshKey = key;
        pushRefresh();
        let carryIds = [];
        if (firstOnline) {
            carryIds = [...new Set([...retryAt.keys(), ...pendingOfflineIds, ...askAttempts.keys()])].filter((id) => fromVirtual(id)?.serverId === identity.serverId && !announced.has(id) && !askedForGood.has(id));
            askedForGood.clear();
            askAttempts.clear();
            retryAt.clear();
            pendingOfflineIds.clear();
            latestLiveStatus.clear();
            scheduleRetry();
            runStatusSync();
        }
        runSummarySync(carryIds, true);
    };
    const onlineWaiters = [];
    const flushWaiters = () => {
        for (const wake of onlineWaiters.splice(0))
            wake();
    };
    const onState = (state) => {
        const firstOnline = state === 'online' && stateSeen !== 'online';
        stateSeen = state;
        try {
            if (state === 'unpaired' || state === 'revoked') {
                currentController?.abort();
                refreshKey = undefined;
                return;
            }
            if (state !== 'online') {
                refreshKey = undefined;
                return;
            }
            const next = relayIdentityOf(relay);
            if (next === undefined)
                return;
            if (next.serverId !== legServerId)
                currentController?.abort();
            noteOnlineIdentity(next, firstOnline);
        }
        catch (error) {
            log?.('client events merge state handler failed: %s', messageOf(error));
        }
        finally {
            flushWaiters();
        }
    };
    let offState;
    try {
        offState = relay.subscribe(onState);
    }
    catch (error) {
        log?.('client events merge degraded to local-only: %s', messageOf(error));
        yield* localOnly(local);
        return;
    }
    const onExternalAbort = () => {
        alive = false;
        currentController?.abort();
        flushWaiters();
        channel.end();
    };
    if (signal !== undefined)
        signal.addEventListener('abort', onExternalAbort);
    const offSyncRequest = deps.summarySync.onForwardedSessionIds(handleForwardedBatch);
    const waitOnline = async () => {
        await new Promise((resolve) => {
            onlineWaiters.push(resolve);
        });
    };
    const localIterator = local[Symbol.asyncIterator]();
    const pumpLocal = async () => {
        try {
            while (alive) {
                const result = await localIterator.next();
                if (result.done === true)
                    break;
                channel.push(result.value);
                if (!localOpened) {
                    localOpened = true;
                    if (deferredRefresh) {
                        deferredRefresh = false;
                        channel.push(catalogRefreshFrame());
                    }
                    const pendingBatch = deps.summarySync.consumePendingRequest();
                    const deferredBatch = [...deferredIds];
                    deferredIds.clear();
                    const initialIds = [...new Set([...pendingBatch, ...deferredBatch])];
                    const needsFull = pendingFullRefresh;
                    pendingFullRefresh = false;
                    if (deferredSummarySync || initialIds.length > 0 || needsFull) {
                        deferredSummarySync = false;
                        runSummarySync(initialIds, needsFull || initialIds.length === 0);
                    }
                    if (deferredStatusSync) {
                        deferredStatusSync = false;
                        runStatusSync();
                    }
                }
            }
        }
        catch (error) {
            if (alive)
                channel.fail(error);
            return;
        }
        if (!alive)
            return;
        alive = false;
        currentController?.abort();
        flushWaiters();
        channel.end();
    };
    const pumpRemote = async () => {
        let reopenDelayMs = REMOTE_REOPEN_FIRST_MS;
        try {
            while (alive) {
                const identity = relayIdentityOf(relay);
                if (identity === undefined || relay.state !== 'online') {
                    await waitOnline();
                    continue;
                }
                legServerId = identity.serverId;
                const controller = new AbortController();
                currentController = controller;
                try {
                    const stream = relay.openStream('$zr', 'events', {}, controller.signal);
                    let served = false;
                    for await (const frame of stream) {
                        if (!alive || controller.signal.aborted)
                            break;
                        if (!served) {
                            served = true;
                            reopenDelayMs = REMOTE_REOPEN_FIRST_MS;
                        }
                        const rewritten = rewriteRemoteEventFrame(frame, identity.serverId);
                        if (rewritten === null)
                            continue;
                        if (isPlainObject(frame) && frame.type === 'emit' && frame.event === 'api-session/status') {
                            const rowId = Array.isArray(frame.args) ? frame.args[0] : undefined;
                            const rawRunning = Array.isArray(frame.args) ? frame.args[1] : undefined;
                            if (typeof rowId === 'string' && rowId !== '') {
                                liveStatusSeq.set(rowId, ++statusSeq);
                                if (typeof rawRunning === 'boolean')
                                    deps.onSessionStatus?.(identity.serverId, rowId, rawRunning);
                            }
                            const args = isPlainObject(rewritten) && Array.isArray(rewritten.args) ? rewritten.args : undefined;
                            const virtualId = args?.[0];
                            const running = args?.[1];
                            if (typeof virtualId === 'string' && typeof running === 'boolean') {
                                latestLiveStatus.set(virtualId, running);
                                if (!announced.has(virtualId))
                                    handleForwardedBatch([virtualId]);
                            }
                        }
                        const eventId = isPlainObject(rewritten) && typeof rewritten.eventId === 'string' ? rewritten.eventId : undefined;
                        if (eventId !== undefined) {
                            if (isPlainObject(frame) && frame.type === 'waterfall') {
                                if (shownEvents.has(eventId))
                                    continue;
                                shownEvents.add(eventId);
                            }
                            else if (isPlainObject(frame) && frame.type === 'cancel') {
                                shownEvents.delete(eventId);
                            }
                        }
                        channel.push(rewritten);
                    }
                }
                catch (error) {
                    if (alive && !controller.signal.aborted && signal?.aborted !== true) {
                        recordFailure('$zr/events', error instanceof RelayError ? error.code : 'internal');
                    }
                }
                finally {
                    if (currentController === controller)
                        currentController = undefined;
                }
                for (const eventId of shownEvents)
                    channel.push({ type: 'cancel', eventId });
                shownEvents = new Set();
                if (!alive)
                    return;
                const next = relayIdentityOf(relay);
                if (next !== undefined && next.serverId !== legServerId)
                    continue;
                if (relay.state === 'online') {
                    await waitReopen(clock, waitOnline, reopenDelayMs);
                    reopenDelayMs = Math.min(reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS);
                    continue;
                }
                await waitOnline();
            }
        }
        catch (error) {
            if (alive)
                log?.('client events remote leg stopped: %s', messageOf(error));
        }
    };
    void pumpLocal();
    void pumpRemote().catch(() => { });
    try {
        while (true) {
            const result = await channel.next();
            if (result.done === true)
                break;
            yield result.value;
        }
    }
    finally {
        alive = false;
        if (retryTimer !== undefined) {
            clock.clearTimeout(retryTimer);
            retryTimer = undefined;
            retryTimerAt = undefined;
        }
        offState();
        offSyncRequest();
        if (signal !== undefined)
            signal.removeEventListener('abort', onExternalAbort);
        currentController?.abort();
        flushWaiters();
        void Promise.resolve(localIterator.return?.(undefined)).catch(() => { });
    }
}
/**
 * The pool-mode merged global stream. Per server slot the same rules as the
 * single-server merged stream apply; the slots' outputs differ only in the
 * GLOBAL frames (`order` / `archived` / `pinned` and the baseline's merged
 * lists), which are never taken from a slot's own merger — they are
 * composed canonically from every slot's contribution in pairing order
 * (composeMergedWorkspaceFrames). Per-workspace frames (upserts and
 * removes) are slot-local facts and pass as the merger produced them.
 */
async function* mergedGlobalStreamMulti(deps) {
    const { endpoint, namespace, method, local, pool, signal, recordFailure, log, clock } = deps;
    if (signal?.aborted === true)
        return;
    const isWorkspace = endpoint === 'workspace/follow';
    const onDiagnostic = (message) => {
        log?.('client multi merge dropped a frame on %s: %s', endpoint, message);
    };
    const channel = createFrameChannel();
    let alive = true;
    const slots = new Map();
    const onlineWaiters = [];
    const flushWaiters = () => {
        for (const wake of onlineWaiters.splice(0))
            wake();
    };
    const waitAny = async () => {
        await new Promise((resolve) => {
            onlineWaiters.push(resolve);
        });
    };
    let localSeen = false;
    let localBaselineFrame = undefined;
    let localLists = { orderIds: [], archivedIds: [], pinnedIds: [] };
    const annotationOf = (client) => {
        const state = client.state;
        if (state === 'revoked')
            return 'revoked';
        if (state === 'unpaired')
            return 'unpaired';
        if (state !== 'online')
            return 'offline';
        const different = client.compat?.different;
        return different !== undefined && different.length > 0 ? 'mismatch' : 'none';
    };
    const workspaceMergerOf = (slot) => slot.kind === 'workspace' ? slot.merger : undefined;
    const pushOut = (frames) => {
        if (frames.length === 0)
            return;
        for (const frame of frames)
            channel.push(frame);
        if (isWorkspace) {
            const ids = virtualSessionIdsInWorkspaceFrames(frames);
            if (ids.length > 0)
                deps.summarySync.noteForwardedSessionIds(ids);
        }
    };
    const orderedRemoteParts = () => {
        const out = [];
        if (!isWorkspace)
            return out;
        const included = new Set();
        for (const entry of pool.entries()) {
            if (entry.serverId === undefined)
                continue;
            const slot = slots.get(entry.serverId);
            const merger = slot !== undefined ? workspaceMergerOf(slot) : undefined;
            if (slot === undefined || merger === undefined)
                continue;
            included.add(entry.serverId);
            out.push({ slot, remote: merger.parts().remote });
        }
        for (const slot of slots.values()) {
            if (!slot.pausedOffline || included.has(slot.serverId))
                continue;
            const merger = workspaceMergerOf(slot);
            if (merger === undefined)
                continue;
            included.add(slot.serverId);
            out.push({ slot, remote: merger.parts().remote });
        }
        return out;
    };
    const composedFrames = () => {
        if (!localSeen || !isWorkspace)
            return undefined;
        const parts = orderedRemoteParts();
        return composeMergedWorkspaceFrames(localLists, parts.map((part) => part.remote));
    };
    const pushCanonicalTrio = () => {
        const composed = composedFrames();
        if (composed !== undefined)
            pushOut([composed.order, composed.archived, composed.pinned]);
    };
    let lastLang = resolveInterceptLang(deps.lang);
    const informCurrentSession = () => {
        const nextLang = resolveInterceptLang(deps.lang);
        if (nextLang !== lastLang) {
            lastLang = nextLang;
            if (isWorkspace) {
                let langUpserted = false;
                for (const slot of [...slots.values()]) {
                    const merger = workspaceMergerOf(slot);
                    if (merger === undefined)
                        continue;
                    const frames = merger.onStatusChanged();
                    if (frames.length > 0) {
                        pushOut(frames.filter((frame) => isPlainObject(frame) && frame.type === 'upsert'));
                        langUpserted = true;
                    }
                }
                if (langUpserted)
                    pushCanonicalTrio();
            }
        }
        const read = deps.getCurrentSession();
        if (read.kind === 'unavailable')
            return;
        let changed = false;
        for (const slot of [...slots.values()]) {
            if (slot.merger.setCurrentSession(read.kind === 'open' ? read.sessionId : undefined).length > 0)
                changed = true;
        }
        if (!changed || !localSeen || !isWorkspace)
            return;
        const parts = orderedRemoteParts();
        pushOut([composeMergedWorkspaceFrames(localLists, parts.map((part) => part.remote)).archived]);
    };
    const anyPendingHide = () => {
        for (const slot of [...slots.values()]) {
            if (slot.merger.hasPendingHide)
                return true;
        }
        return false;
    };
    let sessionPoll = undefined;
    const pollCurrentSession = () => {
        sessionPoll = undefined;
        if (!alive)
            return;
        if (anyPendingHide())
            informCurrentSession();
        if (alive && anyPendingHide())
            sessionPoll = clock.setTimeout(pollCurrentSession, CURRENT_SESSION_POLL_MS);
    };
    const ensureSessionPoll = () => {
        if (sessionPoll === undefined && alive && anyPendingHide()) {
            sessionPoll = clock.setTimeout(pollCurrentSession, CURRENT_SESSION_POLL_MS);
        }
    };
    const removeSlot = (serverId, slot) => {
        slots.delete(serverId);
        slot.removed = true;
        slot.offState();
        slot.controller?.abort();
        if (slot.inventory !== undefined) {
            slot.inventory.dispose();
            slot.inventory = undefined;
        }
        if (!isWorkspace)
            return;
        const merger = slot.merger;
        const gone = merger.onRemoteGone();
        const removes = gone.filter((frame) => isPlainObject(frame) && frame.type === 'remove');
        if (removes.length > 0 && deps.workspaceEpochs !== undefined) {
            deps.workspaceEpochs.set(serverId, (deps.workspaceEpochs.get(serverId) ?? 0) + 1);
        }
        pushOut(removes);
        pushCanonicalTrio();
    };
    const applySlotAnnotation = (slot, next) => {
        if (next === slot.annotation)
            return;
        slot.annotation = next;
        slot.merger.setStatus(next);
        if (!isWorkspace)
            return;
        const merger = slot.merger;
        const frames = merger.onStatusChanged();
        if (frames.length > 0) {
            pushOut(frames.filter((frame) => isPlainObject(frame) && frame.type === 'upsert'));
            pushCanonicalTrio();
        }
    };
    const refreshOneViewName = (slot, nextName) => {
        slot.viewName = nextName;
        slot.merger.retarget({ serverId: slot.serverId, serverName: nextName });
        if (!isWorkspace)
            return;
        const merger = slot.merger;
        const frames = merger.onServerRenamed();
        if (frames.length > 0) {
            pushOut(frames);
            pushCanonicalTrio();
        }
    };
    const refreshViewNames = () => {
        for (const entry of pool.entries()) {
            const slot = entry.serverId !== undefined ? slots.get(entry.serverId) : undefined;
            if (slot !== undefined && slot.viewName !== entry.displayName)
                refreshOneViewName(slot, entry.displayName);
        }
    };
    const pauseSlotOffline = (slot) => {
        if (slot.pausedOffline)
            return;
        slot.pausedOffline = true;
        slot.offState();
        slot.offState = () => { };
        slot.controller?.abort();
        applySlotAnnotation(slot, 'offline');
        slot.merger.onRemoteDown();
    };
    const subscribeSlotState = (slot) => {
        slot.offState = slot.client.subscribe((state) => {
            try {
                scanSlots();
                if (slot.pausedOffline)
                    return;
                if (state === 'unpaired' || state === 'revoked') {
                    applySlotAnnotation(slot, annotationOf(slot.client));
                    slot.merger.onRemoteDown();
                    slot.controller?.abort();
                    return;
                }
                applySlotAnnotation(slot, annotationOf(slot.client));
                if (state === 'online')
                    refreshViewNames();
            }
            catch (error) {
                log?.('client multi merge slot state handler failed on %s: %s', slot.serverId, messageOf(error));
            }
            finally {
                flushWaiters();
            }
        });
    };
    const pumpSlot = async (slot) => {
        try {
            while (alive && !slot.removed) {
                if (slot.pausedOffline || slot.client.state !== 'online') {
                    await waitAny();
                    continue;
                }
                const controller = new AbortController();
                slot.controller = controller;
                try {
                    const stream = slot.client.openStream(namespace, method, {}, controller.signal);
                    let served = false;
                    for await (const frame of stream) {
                        if (!alive || slot.removed || slot.pausedOffline || controller.signal.aborted)
                            break;
                        if (!served) {
                            served = true;
                            slot.reopenDelayMs = REMOTE_REOPEN_FIRST_MS;
                        }
                        informCurrentSession();
                        deps.onRemoteFrame?.(slot.serverId, endpoint, frame);
                        const out = slot.merger.onRemote(frame);
                        if (out.length > 0) {
                            if (isWorkspace) {
                                pushOut(out.filter((outFrame) => isPlainObject(outFrame) && (outFrame.type === 'upsert' || outFrame.type === 'remove')));
                                pushCanonicalTrio();
                            }
                            else {
                                pushOut(out);
                            }
                        }
                        ensureSessionPoll();
                    }
                }
                catch (error) {
                    if (alive && !slot.removed && !slot.pausedOffline && !controller.signal.aborted && signal?.aborted !== true) {
                        recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal');
                    }
                }
                finally {
                    if (slot.controller === controller)
                        slot.controller = undefined;
                }
                if (!alive || slot.removed)
                    return;
                slot.merger.onRemoteDown();
                if (!slot.pausedOffline && slot.client.state === 'online') {
                    await waitReopen(clock, waitAny, slot.reopenDelayMs);
                    slot.reopenDelayMs = Math.min(slot.reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS);
                    continue;
                }
                await waitAny();
            }
        }
        catch (error) {
            if (alive)
                onDiagnostic(`remote leg of ${slot.serverId} stopped: ${messageOf(error)}`);
        }
    };
    const scanSlots = () => {
        const seen = new Set();
        for (const entry of pool.entries()) {
            const serverId = entry.serverId;
            if (serverId === undefined)
                continue;
            seen.add(serverId);
            const existing = slots.get(serverId);
            if (existing !== undefined) {
                if (existing.pausedOffline || existing.client !== entry.client) {
                    existing.offState();
                    existing.controller?.abort();
                    existing.client = entry.client;
                    existing.entryId = entry.entryId;
                    existing.pausedOffline = false;
                    existing.reopenDelayMs = REMOTE_REOPEN_FIRST_MS;
                    subscribeSlotState(existing);
                    applySlotAnnotation(existing, annotationOf(existing.client));
                    if (existing.viewName !== entry.displayName)
                        refreshOneViewName(existing, entry.displayName);
                    flushWaiters();
                }
                else if (existing.viewName !== entry.displayName) {
                    refreshOneViewName(existing, entry.displayName);
                }
                continue;
            }
            const inventory = isWorkspace && deps.createSessionInventorySlot !== undefined
                ? deps.createSessionInventorySlot(serverId)
                : undefined;
            const merger = isWorkspace
                ? createWorkspaceMerger({
                    serverId,
                    serverName: entry.displayName,
                    workspaceEpoch: deps.workspaceEpochs?.get(serverId) ?? 0,
                    ...(deps.removedWorkspaceEpochsByServer !== undefined
                        ? { removedWorkspaceEpochs: removedWorkspaceEpochsFor(deps.removedWorkspaceEpochsByServer, serverId) }
                        : {}),
                    onDiagnostic,
                    now: clock.now,
                    lang: deps.lang,
                    ...(inventory !== undefined ? { onKnownSessions: (ids) => inventory.replace(ids) } : {}),
                })
                : createControlMerger({ serverId, serverName: entry.displayName, onDiagnostic });
            const slot = {
                kind: isWorkspace ? 'workspace' : 'control',
                serverId,
                entryId: entry.entryId,
                client: entry.client,
                merger,
                viewName: entry.displayName,
                controller: undefined,
                offState: () => { },
                annotation: annotationOf(entry.client),
                reopenDelayMs: REMOTE_REOPEN_FIRST_MS,
                removed: false,
                pausedOffline: false,
                inventory,
            };
            merger.setStatus(slot.annotation);
            subscribeSlotState(slot);
            slots.set(serverId, slot);
            if (localBaselineFrame !== undefined) {
                for (const out of slot.merger.onLocal(localBaselineFrame))
                    void out;
            }
            void pumpSlot(slot);
        }
        for (const [serverId, slot] of [...slots]) {
            if (!seen.has(serverId)) {
                if (deps.isServerTransientOffline?.(serverId) === true)
                    pauseSlotOffline(slot);
                else
                    removeSlot(serverId, slot);
            }
        }
    };
    const pushLocalWorkspace = (frame) => {
        localLists = localWorkspaceLists(frame, localLists);
        for (const slot of [...slots.values()]) {
            for (const out of slot.merger.onLocal(frame))
                void out;
        }
        if (!isPlainObject(frame)) {
            pushOut([frame]);
            return;
        }
        if (frame.type === 'baseline' || frame.type === 'replace') {
            localSeen = true;
            localBaselineFrame = frame;
            const parts = orderedRemoteParts();
            const remotes = parts.map((part) => part.remote);
            const hasRemote = remotes.some((remote) => remote.orderIds.length + remote.archivedIds.length + remote.pinnedIds.length + remote.workspaces.length > 0);
            if (!hasRemote) {
                pushOut([frame]);
                return;
            }
            const value = isPlainObject(frame.value) ? frame.value : {};
            const items = Array.isArray(value.items) ? value.items : [];
            const composed = composeMergedWorkspaceFrames(localLists, remotes);
            pushOut([
                {
                    ...frame,
                    value: {
                        ...value,
                        items: [...composed.workspaces, ...items],
                        archivedSessionIds: composed.archived.archivedSessionIds,
                        pinnedSessionIds: composed.pinned.pinnedSessionIds,
                    },
                },
                ...composed.workspaces.map((workspace) => ({ type: 'upsert', workspace })),
            ]);
            return;
        }
        const remotes = orderedRemoteParts().map((part) => part.remote);
        if (frame.type === 'order') {
            if (!remotes.some((remote) => remote.orderIds.length > 0)) {
                pushOut([frame]);
                return;
            }
            pushOut([composeMergedWorkspaceFrames(localLists, remotes).order]);
            return;
        }
        if (frame.type === 'archived') {
            if (!remotes.some((remote) => remote.archivedIds.length > 0)) {
                pushOut([frame]);
                return;
            }
            pushOut([composeMergedWorkspaceFrames(localLists, remotes).archived]);
            return;
        }
        if (frame.type === 'pinned') {
            if (!remotes.some((remote) => remote.pinnedIds.length > 0)) {
                pushOut([frame]);
                return;
            }
            pushOut([composeMergedWorkspaceFrames(localLists, remotes).pinned]);
            return;
        }
        pushOut([frame]);
    };
    const pushLocalControl = (frame) => {
        if (isPlainObject(frame) && frame.type === 'baseline') {
            localSeen = true;
            localBaselineFrame = frame;
            pushOut([frame]);
            for (const slot of [...slots.values()]) {
                for (const out of slot.merger.onLocal(frame)) {
                    if (out !== frame)
                        pushOut([out]);
                }
            }
            return;
        }
        pushOut([frame]);
        for (const slot of [...slots.values()])
            slot.merger.onLocal(frame);
    };
    const offCurrentSession = deps.watchCurrentSession(informCurrentSession);
    const offUninstall = deps.watchUninstall(() => {
        try {
            const read = deps.getCurrentSession();
            for (const slot of [...slots.values()]) {
                slot.merger.setCurrentSession(read.kind === 'open' ? read.sessionId : undefined);
                applySlotAnnotation(slot, 'unpaired');
                slot.merger.onRemoteDown();
                slot.controller?.abort();
            }
        }
        catch {
        }
        finally {
            flushWaiters();
        }
    });
    const offPool = deps.watchPool(() => {
        try {
            scanSlots();
            refreshViewNames();
        }
        catch (error) {
            log?.('client multi merge pool rescan failed on %s: %s', endpoint, messageOf(error));
        }
        finally {
            flushWaiters();
        }
    });
    const onExternalAbort = () => {
        alive = false;
        for (const slot of [...slots.values()])
            slot.controller?.abort();
        flushWaiters();
        channel.end();
    };
    if (signal !== undefined)
        signal.addEventListener('abort', onExternalAbort);
    scanSlots();
    informCurrentSession();
    const localIterator = local[Symbol.asyncIterator]();
    const pumpLocal = async () => {
        try {
            while (alive) {
                const result = await localIterator.next();
                if (result.done === true)
                    break;
                informCurrentSession();
                if (isWorkspace)
                    pushLocalWorkspace(result.value);
                else
                    pushLocalControl(result.value);
                ensureSessionPoll();
            }
        }
        catch (error) {
            if (alive)
                channel.fail(error);
            return;
        }
        if (!alive)
            return;
        alive = false;
        for (const slot of [...slots.values()])
            slot.controller?.abort();
        flushWaiters();
        channel.end();
    };
    void pumpLocal();
    try {
        while (true) {
            const result = await channel.next();
            if (result.done === true)
                break;
            yield result.value;
        }
    }
    finally {
        alive = false;
        if (sessionPoll !== undefined)
            clock.clearTimeout(sessionPoll);
        offCurrentSession();
        offUninstall();
        offPool();
        if (signal !== undefined)
            signal.removeEventListener('abort', onExternalAbort);
        for (const slot of [...slots.values()]) {
            slot.removed = true;
            slot.offState();
            slot.controller?.abort();
            slot.inventory?.dispose();
        }
        slots.clear();
        flushWaiters();
        void Promise.resolve(localIterator.return?.(undefined)).catch(() => { });
    }
}
async function* mergedMultiSnapshotStream(deps) {
    const { namespace, method, endpoint, createMerger, local, singleRelay, pool, signal, recordFailure, log, clock, isEndpointUnsupported, markEndpointUnsupported, clearUnsupported, } = deps;
    if (signal?.aborted === true)
        return;
    const merger = createMerger();
    const channel = createFrameChannel();
    let alive = true;
    const waiters = [];
    const flushWaiters = () => {
        for (const wake of waiters.splice(0))
            wake();
    };
    const waitAny = async () => {
        await new Promise((resolve) => {
            waiters.push(resolve);
        });
    };
    const pushAll = (frames) => {
        for (const f of frames)
            channel.push(f);
    };
    const slots = new Map();
    let singleServerId = undefined;
    const removeSlot = (serverId) => {
        const slot = slots.get(serverId);
        if (slot === undefined)
            return;
        slots.delete(serverId);
        slot.removed = true;
        slot.offState();
        slot.controller?.abort();
        pushAll(merger.onRemoteGone(serverId));
    };
    const pumpSlot = async (slot) => {
        try {
            while (alive && !slot.removed) {
                if (slot.client.state !== 'online' || isEndpointUnsupported?.(slot.client, endpoint) === true) {
                    await waitAny();
                    continue;
                }
                const controller = new AbortController();
                slot.controller = controller;
                let unsupported = false;
                try {
                    const stream = slot.client.openStream(namespace, method, {}, controller.signal);
                    let served = false;
                    for await (const frame of stream) {
                        if (!alive || slot.removed || controller.signal.aborted)
                            break;
                        if (!served) {
                            served = true;
                            slot.reopenDelayMs = REMOTE_REOPEN_FIRST_MS;
                        }
                        pushAll(merger.onRemote(slot.serverId, frame));
                    }
                }
                catch (error) {
                    if (error instanceof RelayError && (error.code === 'forbidden-method' || isEndpointMissingError(error))) {
                        markEndpointUnsupported?.(slot.client, endpoint);
                        unsupported = true;
                    }
                    else if (alive && !slot.removed && !controller.signal.aborted && signal?.aborted !== true) {
                        recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal');
                    }
                }
                finally {
                    if (slot.controller === controller)
                        slot.controller = undefined;
                }
                if (!alive || slot.removed)
                    return;
                if (unsupported) {
                    await waitAny();
                    continue;
                }
                if (slot.client.state === 'online') {
                    await waitReopen(clock, waitAny, slot.reopenDelayMs);
                    slot.reopenDelayMs = Math.min(slot.reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS);
                    continue;
                }
                await waitAny();
            }
        }
        catch (error) {
            if (alive)
                log?.('%s remote leg stopped: %s', endpoint, messageOf(error));
        }
    };
    const attachSlot = (serverId, client) => {
        const slot = {
            serverId,
            client,
            controller: undefined,
            offState: () => { },
            reopenDelayMs: REMOTE_REOPEN_FIRST_MS,
            removed: false,
        };
        try {
            slot.offState = client.subscribe((state) => {
                try {
                    if (state === 'unpaired' || state === 'revoked') {
                        clearUnsupported?.(client);
                        slot.controller?.abort();
                        pushAll(merger.onRemoteGone(serverId));
                    }
                    else if (state === 'offline' || state === 'connecting' || state === 'incompatible') {
                        clearUnsupported?.(client);
                        slot.controller?.abort();
                    }
                }
                finally {
                    flushWaiters();
                }
            });
        }
        catch {
            slot.offState = () => { };
        }
        slots.set(serverId, slot);
        void pumpSlot(slot);
    };
    const scan = () => {
        if (pool !== undefined) {
            const seen = new Set();
            for (const entry of pool.entries()) {
                const sid = entry.serverId;
                if (sid === undefined)
                    continue;
                seen.add(sid);
                const existing = slots.get(sid);
                if (existing !== undefined && existing.client !== entry.client) {
                    removeSlot(sid);
                }
                if (!slots.has(sid))
                    attachSlot(sid, entry.client);
            }
            for (const sid of [...slots.keys()]) {
                if (!seen.has(sid))
                    removeSlot(sid);
            }
            return;
        }
        if (singleRelay !== undefined) {
            const identity = relayIdentityOf(singleRelay);
            if (identity === undefined)
                return;
            if (singleServerId !== undefined && singleServerId !== identity.serverId) {
                removeSlot(singleServerId);
            }
            if (!slots.has(identity.serverId)) {
                singleServerId = identity.serverId;
                attachSlot(identity.serverId, singleRelay);
            }
        }
    };
    let offSingleScan;
    if (pool === undefined && singleRelay !== undefined) {
        try {
            offSingleScan = singleRelay.subscribe(() => {
                try {
                    scan();
                }
                finally {
                    flushWaiters();
                }
            });
        }
        catch {
            offSingleScan = undefined;
        }
    }
    const offPool = deps.watchPool?.(() => {
        try {
            scan();
        }
        finally {
            flushWaiters();
        }
    });
    const offUninstall = deps.watchUninstall(() => {
        for (const slot of [...slots.values()]) {
            slot.controller?.abort();
            pushAll(merger.onRemoteGone(slot.serverId));
        }
        flushWaiters();
    });
    const onAbort = () => {
        alive = false;
        for (const slot of [...slots.values()])
            slot.controller?.abort();
        flushWaiters();
        channel.end();
    };
    if (signal !== undefined)
        signal.addEventListener('abort', onAbort);
    scan();
    const localIterator = local[Symbol.asyncIterator]();
    const pumpLocal = async () => {
        try {
            while (alive) {
                const next = await localIterator.next();
                if (next.done === true)
                    break;
                pushAll(merger.onLocal(next.value));
            }
        }
        catch (error) {
            if (alive)
                channel.fail(error);
            return;
        }
        if (!alive)
            return;
        alive = false;
        for (const slot of [...slots.values()])
            slot.controller?.abort();
        flushWaiters();
        channel.end();
    };
    void pumpLocal();
    try {
        while (true) {
            const next = await channel.next();
            if (next.done === true)
                break;
            yield next.value;
        }
    }
    finally {
        alive = false;
        offSingleScan?.();
        offPool?.();
        offUninstall();
        if (signal !== undefined)
            signal.removeEventListener('abort', onAbort);
        for (const slot of [...slots.values()]) {
            slot.removed = true;
            slot.offState();
            slot.controller?.abort();
        }
        slots.clear();
        flushWaiters();
        void Promise.resolve(localIterator.return?.(undefined)).catch(() => { });
    }
}
async function* mergedEventsStreamMulti(deps) {
    const { local, pool, signal, recordFailure, log, clock } = deps;
    if (signal?.aborted === true)
        return;
    const channel = createFrameChannel();
    let alive = true;
    const slots = new Map();
    const onlineWaiters = [];
    const flushWaiters = () => {
        for (const wake of onlineWaiters.splice(0))
            wake();
    };
    const waitAny = async () => {
        await new Promise((resolve) => {
            onlineWaiters.push(resolve);
        });
    };
    let localOpened = false;
    let deferredRefresh = false;
    const pushRefresh = () => {
        if (!localOpened) {
            deferredRefresh = true;
            return;
        }
        channel.push(catalogRefreshFrame());
    };
    const noteSlotIdentity = (slot) => {
        const key = slot.client.state === 'online' ? `${slot.serverId}\u0000${slot.displayName}` : undefined;
        if (key === slot.notedIdentity)
            return;
        slot.notedIdentity = key;
        if (key !== undefined)
            pushRefresh();
    };
    const announced = new Set();
    const askAttempts = new Map();
    const askedForGood = new Set();
    const retryAt = new Map();
    const pendingOfflineIds = new Set();
    const MAX_ASK_ATTEMPTS = 3;
    const ASK_RETRY_FIRST_MS = 2_000;
    const ASK_RETRY_SECOND_MS = 10_000;
    let retryTimer = undefined;
    let retryTimerAt = undefined;
    let midFlightBatches = [];
    const pendingRefreshServers = new Set();
    let askingNow = [];
    let summarySyncInFlight = false;
    let deferredSummarySync = false;
    const deferredIds = new Set();
    let deferredAllRefresh = false;
    const latestLiveStatus = new Map();
    let statusSeq = 0;
    const liveStatusSeq = new Map();
    const pendingRemovedIds = new Set();
    const noteSessionSeen = (virtualId) => {
        if (typeof virtualId !== 'string' || fromVirtual(virtualId) === undefined)
            return;
        pendingRemovedIds.delete(virtualId);
        deps.rememberSession?.(virtualId);
    };
    const scheduleRetry = () => {
        if (!alive || retryAt.size === 0) {
            if (retryTimer !== undefined) {
                clock.clearTimeout(retryTimer);
                retryTimer = undefined;
                retryTimerAt = undefined;
            }
            return;
        }
        const earliest = Math.min(...retryAt.values());
        if (retryTimer !== undefined && retryTimerAt === earliest)
            return;
        if (retryTimer !== undefined) {
            clock.clearTimeout(retryTimer);
            retryTimer = undefined;
            retryTimerAt = undefined;
        }
        retryTimerAt = earliest;
        retryTimer = clock.setTimeout(() => {
            retryTimer = undefined;
            retryTimerAt = undefined;
            if (!alive)
                return;
            const nowMs = clock.now();
            const due = [];
            for (const [id, at] of retryAt) {
                if (at <= nowMs) {
                    retryAt.delete(id);
                    due.push(id);
                }
            }
            if (due.length > 0)
                runSummarySync(due);
            scheduleRetry();
        }, Math.max(0, earliest - clock.now()));
    };
    const runSummarySync = (triggerIds = [], refreshServerIds = []) => {
        if (!alive)
            return;
        const isAllRefresh = triggerIds.length === 0 && refreshServerIds.length === 0;
        if (!localOpened) {
            deferredSummarySync = true;
            for (const id of triggerIds)
                deferredIds.add(id);
            if (isAllRefresh) {
                deferredAllRefresh = true;
            }
            else {
                for (const sid of refreshServerIds)
                    pendingRefreshServers.add(sid);
            }
            return;
        }
        if (summarySyncInFlight) {
            midFlightBatches.push(...triggerIds);
            if (isAllRefresh) {
                for (const sid of slots.keys())
                    pendingRefreshServers.add(sid);
            }
            else {
                for (const sid of refreshServerIds)
                    pendingRefreshServers.add(sid);
            }
            return;
        }
        const rounds = [];
        const ensureRound = (slot) => {
            let round = rounds.find((candidate) => candidate.slot === slot);
            if (round === undefined) {
                round = { slot, ids: [] };
                rounds.push(round);
            }
            return round;
        };
        if (isAllRefresh) {
            for (const slot of [...slots.values()]) {
                if (slot.client.state === 'online')
                    ensureRound(slot);
            }
        }
        else {
            for (const sid of new Set(refreshServerIds)) {
                const slot = slots.get(sid);
                if (slot !== undefined && slot.client.state === 'online')
                    ensureRound(slot);
            }
            for (const id of new Set(triggerIds)) {
                const parts = fromVirtual(id);
                if (parts === undefined)
                    continue;
                const slot = slots.get(parts.serverId);
                if (slot === undefined || slot.removed) {
                    if (deps.isServerTransientOffline?.(parts.serverId) === true &&
                        !announced.has(id) &&
                        !askedForGood.has(id)) {
                        pendingOfflineIds.add(id);
                    }
                    continue;
                }
                if (slot.client.state !== 'online') {
                    if (!announced.has(id) && !askedForGood.has(id))
                        pendingOfflineIds.add(id);
                    continue;
                }
                ensureRound(slot).ids.push(id);
            }
        }
        if (rounds.length === 0)
            return;
        summarySyncInFlight = true;
        askingNow = rounds.flatMap((round) => round.ids);
        for (const round of rounds) {
            for (const id of round.ids)
                askAttempts.set(id, (askAttempts.get(id) ?? 0) + 1);
        }
        void Promise.all(rounds.map((round) => round.slot.client
            .invoke('session', 'list', { _request: {} }, undefined)
            .then((value) => ({ round, value, error: undefined }), (error) => ({ round, value: undefined, error })))).then((results) => {
            summarySyncInFlight = false;
            if (!alive)
                return;
            askingNow = [];
            for (const result of results) {
                if (result.error !== undefined) {
                    recordFailure('session/list', result.error instanceof RelayError ? result.error.code : 'internal');
                    if (!result.round.slot.removed && slots.get(result.round.slot.serverId) === result.round.slot) {
                        if (result.round.slot.client.state === 'online') {
                            for (const id of result.round.ids) {
                                if (announced.has(id)) {
                                    retryAt.delete(id);
                                    pendingOfflineIds.delete(id);
                                    continue;
                                }
                                const attempts = askAttempts.get(id) ?? 0;
                                if (attempts >= MAX_ASK_ATTEMPTS) {
                                    askedForGood.add(id);
                                    pendingOfflineIds.delete(id);
                                }
                                else {
                                    retryAt.set(id, clock.now() + (attempts <= 1 ? ASK_RETRY_FIRST_MS : ASK_RETRY_SECOND_MS));
                                }
                            }
                        }
                        else {
                            for (const id of result.round.ids) {
                                if (!announced.has(id) && !askedForGood.has(id))
                                    pendingOfflineIds.add(id);
                            }
                        }
                    }
                    else if (deps.isServerTransientOffline?.(result.round.slot.serverId) === true) {
                        for (const id of result.round.ids) {
                            if (!announced.has(id) && !askedForGood.has(id))
                                pendingOfflineIds.add(id);
                        }
                    }
                    continue;
                }
                if (result.round.slot.removed || slots.get(result.round.slot.serverId) !== result.round.slot) {
                    if (deps.isServerTransientOffline?.(result.round.slot.serverId) === true) {
                        for (const id of result.round.ids) {
                            if (!announced.has(id) && !askedForGood.has(id))
                                pendingOfflineIds.add(id);
                        }
                    }
                    continue;
                }
                const frames = sessionSummaryAddedFrames(result.value, result.round.slot.serverId, deps.getRemoteDefault(result.round.slot.serverId));
                const returned = new Set();
                for (const frame of frames) {
                    const row = frame.args[0];
                    const rowId = isPlainObject(row) && typeof row.sessionId === 'string' ? row.sessionId : undefined;
                    if (rowId === undefined)
                        continue;
                    noteSessionSeen(rowId);
                    returned.add(rowId);
                    retryAt.delete(rowId);
                    pendingOfflineIds.delete(rowId);
                    if (announced.has(rowId))
                        continue;
                    announced.add(rowId);
                    channel.push(frame);
                    const liveRunning = latestLiveStatus.get(rowId);
                    if (liveRunning !== undefined && liveRunning !== (isPlainObject(row) && row.running === true)) {
                        channel.push({ type: 'emit', event: 'api-session/status', args: [rowId, liveRunning] });
                    }
                }
                for (const id of result.round.ids) {
                    if (returned.has(id)) {
                        retryAt.delete(id);
                        pendingOfflineIds.delete(id);
                        continue;
                    }
                    const attempts = askAttempts.get(id) ?? 0;
                    if (attempts >= MAX_ASK_ATTEMPTS) {
                        askedForGood.add(id);
                        pendingOfflineIds.delete(id);
                    }
                    else {
                        retryAt.set(id, clock.now() + (attempts <= 1 ? ASK_RETRY_FIRST_MS : ASK_RETRY_SECOND_MS));
                    }
                }
            }
            scheduleRetry();
            const queued = midFlightBatches;
            midFlightBatches = [];
            const queuedRefresh = [...pendingRefreshServers];
            pendingRefreshServers.clear();
            const nextQueued = queued.filter((id) => !askedForGood.has(id) && !retryAt.has(id));
            if (nextQueued.length > 0 || queuedRefresh.length > 0)
                runSummarySync(nextQueued, queuedRefresh);
        });
    };
    const handleForwardedBatch = (ids) => {
        if (!ids.some((id) => !announced.has(id) && !askedForGood.has(id) && !retryAt.has(id)))
            return;
        runSummarySync(ids);
    };
    const runStatusSync = (slot) => {
        if (!alive)
            return;
        if (!localOpened) {
            slot.statusDeferred = true;
            return;
        }
        if (slot.statusInFlight) {
            slot.statusPending = true;
            return;
        }
        if (slot.client.state !== 'online')
            return;
        slot.statusInFlight = true;
        const startSeq = ++statusSeq;
        void slot.client.invoke('session', 'list', { _request: {} }, undefined).then((value) => {
            slot.statusInFlight = false;
            if (!alive || slot.removed || slots.get(slot.serverId) !== slot)
                return;
            const rows = isPlainObject(value) && Array.isArray(value.items) ? value.items : [];
            for (const row of rows) {
                if (!isPlainObject(row) || typeof row.sessionId !== 'string' || row.sessionId === '')
                    continue;
                if ((liveStatusSeq.get(row.sessionId) ?? 0) > startSeq)
                    continue;
                const virtualId = toVirtual(slot.serverId, row.sessionId);
                noteSessionSeen(virtualId);
                channel.push({
                    type: 'emit',
                    event: 'api-session/status',
                    args: [virtualId, row.running === true],
                });
            }
            if (slot.statusPending) {
                slot.statusPending = false;
                runStatusSync(slot);
            }
        }, (error) => {
            slot.statusInFlight = false;
            if (!alive)
                return;
            recordFailure('session/list', error instanceof RelayError ? error.code : 'internal');
            if (slot.statusPending) {
                slot.statusPending = false;
                runStatusSync(slot);
            }
        });
    };
    const noteFirstOnline = (slot) => {
        const belongsHere = (id) => fromVirtual(id)?.serverId === slot.serverId;
        const carryIds = [...new Set([...retryAt.keys(), ...pendingOfflineIds, ...askAttempts.keys()])].filter((id) => belongsHere(id) && !announced.has(id) && !askedForGood.has(id));
        for (const id of [...askedForGood]) {
            if (belongsHere(id))
                askedForGood.delete(id);
        }
        for (const id of [...askAttempts.keys()]) {
            if (belongsHere(id))
                askAttempts.delete(id);
        }
        for (const id of [...retryAt.keys()]) {
            if (belongsHere(id))
                retryAt.delete(id);
        }
        for (const id of [...pendingOfflineIds]) {
            if (belongsHere(id))
                pendingOfflineIds.delete(id);
        }
        for (const id of [...latestLiveStatus.keys()]) {
            if (belongsHere(id))
                latestLiveStatus.delete(id);
        }
        scheduleRetry();
        runStatusSync(slot);
        runSummarySync(carryIds, [slot.serverId]);
    };
    const pumpSlot = async (slot) => {
        try {
            while (alive && !slot.removed) {
                if (slot.client.state !== 'online') {
                    await waitAny();
                    continue;
                }
                const controller = new AbortController();
                slot.controller = controller;
                try {
                    const stream = slot.client.openStream('$zr', 'events', {}, controller.signal);
                    let served = false;
                    for await (const frame of stream) {
                        if (!alive || slot.removed || controller.signal.aborted)
                            break;
                        if (!served) {
                            served = true;
                            slot.reopenDelayMs = REMOTE_REOPEN_FIRST_MS;
                        }
                        const rewritten = rewriteRemoteEventFrame(frame, slot.serverId);
                        if (rewritten === null)
                            continue;
                        if (isPlainObject(rewritten) &&
                            rewritten.type === 'emit' &&
                            typeof rewritten.event === 'string' &&
                            rewritten.event.startsWith('api-session/') &&
                            Array.isArray(rewritten.args)) {
                            if (rewritten.event === 'api-session/added' &&
                                isPlainObject(rewritten.args[0]) &&
                                typeof rewritten.args[0].sessionId === 'string') {
                                noteSessionSeen(rewritten.args[0].sessionId);
                            }
                            else if (rewritten.event !== 'api-session/removed' && typeof rewritten.args[0] === 'string') {
                                noteSessionSeen(rewritten.args[0]);
                            }
                        }
                        if (isPlainObject(frame) && frame.type === 'emit' && frame.event === 'api-session/status') {
                            const rowId = Array.isArray(frame.args) ? frame.args[0] : undefined;
                            const rawRunning = Array.isArray(frame.args) ? frame.args[1] : undefined;
                            if (typeof rowId === 'string' && rowId !== '') {
                                liveStatusSeq.set(rowId, ++statusSeq);
                                if (typeof rawRunning === 'boolean')
                                    deps.onSessionStatus?.(slot.serverId, rowId, rawRunning);
                            }
                            const args = isPlainObject(rewritten) && Array.isArray(rewritten.args) ? rewritten.args : undefined;
                            const virtualId = args?.[0];
                            const running = args?.[1];
                            if (typeof virtualId === 'string' && typeof running === 'boolean') {
                                latestLiveStatus.set(virtualId, running);
                                if (!announced.has(virtualId))
                                    handleForwardedBatch([virtualId]);
                            }
                        }
                        const eventId = isPlainObject(rewritten) && typeof rewritten.eventId === 'string' ? rewritten.eventId : undefined;
                        if (eventId !== undefined) {
                            if (isPlainObject(frame) && frame.type === 'waterfall') {
                                if (slot.shownEvents.has(eventId))
                                    continue;
                                slot.shownEvents.add(eventId);
                            }
                            else if (isPlainObject(frame) && frame.type === 'cancel') {
                                slot.shownEvents.delete(eventId);
                            }
                        }
                        channel.push(rewritten);
                    }
                }
                catch (error) {
                    if (alive && !slot.removed && !controller.signal.aborted && signal?.aborted !== true) {
                        recordFailure('$zr/events', error instanceof RelayError ? error.code : 'internal');
                    }
                }
                finally {
                    if (slot.controller === controller)
                        slot.controller = undefined;
                }
                for (const eventId of slot.shownEvents)
                    channel.push({ type: 'cancel', eventId });
                slot.shownEvents = new Set();
                if (!alive || slot.removed)
                    return;
                if (slot.client.state === 'online') {
                    await waitReopen(clock, waitAny, slot.reopenDelayMs);
                    slot.reopenDelayMs = Math.min(slot.reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS);
                    continue;
                }
                await waitAny();
            }
        }
        catch (error) {
            if (alive)
                log?.('client events remote leg of %s stopped: %s', slot.serverId, messageOf(error));
        }
    };
    const retireSlot = (serverId, slot) => {
        slots.delete(serverId);
        slot.removed = true;
        slot.offState();
        slot.controller?.abort();
        for (const eventId of slot.shownEvents)
            channel.push({ type: 'cancel', eventId });
        slot.shownEvents.clear();
    };
    const retireServerSessions = (serverId, extraVirtualIds) => {
        const belongsHere = (id) => fromVirtual(id)?.serverId === serverId;
        const toRemove = new Set();
        for (const id of extraVirtualIds) {
            if (belongsHere(id))
                toRemove.add(id);
        }
        for (const id of [...announced]) {
            if (belongsHere(id)) {
                toRemove.add(id);
                announced.delete(id);
            }
        }
        for (const id of [...askAttempts.keys()]) {
            if (belongsHere(id))
                askAttempts.delete(id);
        }
        for (const id of [...askedForGood]) {
            if (belongsHere(id))
                askedForGood.delete(id);
        }
        for (const id of [...retryAt.keys()]) {
            if (belongsHere(id))
                retryAt.delete(id);
        }
        for (const id of [...pendingOfflineIds]) {
            if (belongsHere(id))
                pendingOfflineIds.delete(id);
        }
        for (const id of [...deferredIds]) {
            if (belongsHere(id))
                deferredIds.delete(id);
        }
        scheduleRetry();
        for (const id of [...latestLiveStatus.keys()]) {
            if (belongsHere(id)) {
                toRemove.add(id);
                latestLiveStatus.delete(id);
            }
        }
        midFlightBatches = midFlightBatches.filter((id) => !belongsHere(id));
        pendingRefreshServers.delete(serverId);
        askingNow = askingNow.filter((id) => !belongsHere(id));
        if (toRemove.size === 0)
            return;
        if (!localOpened) {
            for (const id of toRemove)
                pendingRemovedIds.add(id);
            return;
        }
        for (const id of toRemove) {
            channel.push({ type: 'emit', event: 'api-session/removed', args: [id] });
        }
    };
    const scanSlots = () => {
        const seen = new Set();
        for (const entry of pool.entries()) {
            const serverId = entry.serverId;
            if (serverId === undefined)
                continue;
            seen.add(serverId);
            const existing = slots.get(serverId);
            if (existing !== undefined) {
                if (existing.client !== entry.client) {
                    retireSlot(serverId, existing);
                }
                else {
                    if (existing.displayName !== entry.displayName) {
                        existing.displayName = entry.displayName;
                        noteSlotIdentity(existing);
                    }
                    continue;
                }
            }
            const slot = {
                serverId,
                client: entry.client,
                controller: undefined,
                offState: () => { },
                shownEvents: new Set(),
                reopenDelayMs: REMOTE_REOPEN_FIRST_MS,
                removed: false,
                displayName: entry.displayName,
                notedIdentity: undefined,
                stateSeen: undefined,
                statusInFlight: false,
                statusPending: false,
                statusDeferred: false,
            };
            slot.offState = slot.client.subscribe((state) => {
                try {
                    const firstOnline = state === 'online' && slot.stateSeen !== 'online';
                    slot.stateSeen = state;
                    if (state === 'unpaired' || state === 'revoked') {
                        slot.controller?.abort();
                        noteSlotIdentity(slot);
                        return;
                    }
                    noteSlotIdentity(slot);
                    if (state === 'online' && firstOnline)
                        noteFirstOnline(slot);
                }
                catch (error) {
                    log?.('client events merge slot state handler failed on %s: %s', serverId, messageOf(error));
                }
                finally {
                    flushWaiters();
                }
            });
            slots.set(serverId, slot);
            void pumpSlot(slot);
            if (slot.client.state === 'online') {
                slot.stateSeen = 'online';
                noteSlotIdentity(slot);
                noteFirstOnline(slot);
            }
        }
        for (const [serverId, slot] of [...slots]) {
            if (!seen.has(serverId)) {
                retireSlot(serverId, slot);
                if (deps.isServerTransientOffline?.(serverId) === true) {
                    for (const [id, running] of [...latestLiveStatus]) {
                        if (fromVirtual(id)?.serverId === serverId && running) {
                            latestLiveStatus.set(id, false);
                            if (localOpened)
                                channel.push({ type: 'emit', event: 'api-session/status', args: [id, false] });
                        }
                    }
                }
                else {
                    retireServerSessions(serverId, []);
                }
            }
        }
    };
    const offSyncRequest = deps.summarySync.onForwardedSessionIds(handleForwardedBatch);
    const offPool = deps.watchPool(() => {
        try {
            scanSlots();
        }
        catch (error) {
            log?.('client events merge pool rescan failed: %s', messageOf(error));
        }
        finally {
            flushWaiters();
        }
    });
    const offServerRemoved = deps.onServerSessionsRemoved?.((serverId, ids) => {
        const slot = slots.get(serverId);
        if (slot !== undefined)
            retireSlot(serverId, slot);
        retireServerSessions(serverId, ids);
        flushWaiters();
    }) ?? (() => { });
    const onExternalAbort = () => {
        alive = false;
        for (const slot of [...slots.values()])
            slot.controller?.abort();
        flushWaiters();
        channel.end();
    };
    if (signal !== undefined)
        signal.addEventListener('abort', onExternalAbort);
    scanSlots();
    const localIterator = local[Symbol.asyncIterator]();
    const pumpLocal = async () => {
        try {
            while (alive) {
                const result = await localIterator.next();
                if (result.done === true)
                    break;
                channel.push(result.value);
                if (!localOpened) {
                    localOpened = true;
                    if (pendingRemovedIds.size > 0) {
                        for (const id of pendingRemovedIds) {
                            channel.push({ type: 'emit', event: 'api-session/removed', args: [id] });
                        }
                        pendingRemovedIds.clear();
                    }
                    if (deferredRefresh) {
                        deferredRefresh = false;
                        channel.push(catalogRefreshFrame());
                    }
                    const pendingBatch = deps.summarySync.consumePendingRequest();
                    const deferredBatch = [...deferredIds];
                    deferredIds.clear();
                    const initialIds = [...new Set([...pendingBatch, ...deferredBatch])];
                    const refreshServers = deferredAllRefresh
                        ? [...new Set([...slots.keys(), ...pendingRefreshServers])]
                        : [...pendingRefreshServers];
                    deferredAllRefresh = false;
                    pendingRefreshServers.clear();
                    if (deferredSummarySync || initialIds.length > 0 || refreshServers.length > 0) {
                        deferredSummarySync = false;
                        runSummarySync(initialIds, refreshServers);
                    }
                    for (const slot of [...slots.values()]) {
                        if (slot.statusDeferred) {
                            slot.statusDeferred = false;
                            runStatusSync(slot);
                        }
                    }
                }
            }
        }
        catch (error) {
            if (alive)
                channel.fail(error);
            return;
        }
        if (!alive)
            return;
        alive = false;
        for (const slot of [...slots.values()])
            slot.controller?.abort();
        flushWaiters();
        channel.end();
    };
    void pumpLocal();
    try {
        while (true) {
            const result = await channel.next();
            if (result.done === true)
                break;
            yield result.value;
        }
    }
    finally {
        alive = false;
        if (retryTimer !== undefined) {
            clock.clearTimeout(retryTimer);
            retryTimer = undefined;
            retryTimerAt = undefined;
        }
        offSyncRequest();
        offPool();
        offServerRemoved();
        if (signal !== undefined)
            signal.removeEventListener('abort', onExternalAbort);
        for (const slot of [...slots.values()]) {
            slot.removed = true;
            slot.offState();
            slot.controller?.abort();
        }
        slots.clear();
        flushWaiters();
        void Promise.resolve(localIterator.return?.(undefined)).catch(() => { });
    }
}
/**
 * Install the two own-property wrappers on the raw gateway. Assumes
 * {@link checkGatewayShape} passed (the wiring gates on it) — this function
 * records the verdict but does not re-gate, so it stays usable in tests
 * that install over deliberately odd shapes.
 */
/**
 * P55-2: whether `filePath` lives at or under `cwd` — the /api/file
 * attribution test. Both paths are compared backslash-folded to `/` (a
 * server-Windows cwd meets a server-Windows image path, and the Markdown
 * renderer may hand either separator over), trailing separators of `cwd`
 * are dropped, and the match is exact-or-subpath (`cwd + '/'` prefix — a
 * directory merely PREFIXED by the cwd string is not a match). Windows
 * drive-rooted pairs compare case-insensitively WHOLE (`C:\Users` vs
 * `c:\users` — the drive letter is the visible case hazard, but NTFS is
 * case-insensitive end to end, and a missed match costs a permanently
 * broken image while an over-match needs two same-server cwds differing
 * only by case); everything else stays case-sensitive (POSIX is).
 * Deliberately NOT node:path — the two ends may run on different platforms,
 * so the rule is pure string arithmetic over the server's paths.
 */
export function pathMatchesCwd(filePath, cwd) {
    const slashify = (value) => value.replaceAll('\\', '/');
    const file = slashify(filePath);
    let root = slashify(cwd);
    while (root.length > 1 && root.endsWith('/'))
        root = root.slice(0, -1);
    if (root === '')
        return false;
    const matches = (f, r) => f === r || f.startsWith(`${r}/`);
    if (matches(file, root))
        return true;
    if (/^[a-z]:/i.test(root) && /^[a-z]:/i.test(file))
        return matches(file.toLowerCase(), root.toLowerCase());
    return false;
}
export function installIntercept(options) {
    const { raw, log } = options;
    const clock = options.clock ?? defaultClock;
    const pool = options.pool;
    const relay = options.relay;
    const getServerId = options.getServerId;
    if (pool === undefined && (relay === undefined || getServerId === undefined)) {
        throw new Error('installIntercept requires either `relay` + `getServerId` (single server) or `pool`');
    }
    const singleRelay = relay;
    const singleGetServerId = getServerId;
    const summarySync = createSessionSummarySync();
    const historyCache = options.historyCache === false
        ? undefined
        : options.historyCache !== undefined &&
            'putSnapshot' in options.historyCache &&
            typeof options.historyCache.putSnapshot === 'function'
            ? options.historyCache
            : createSessionHistoryCache({
                clock,
                ...(options.historyCache ?? {}),
            });
    const foregroundActiveByServer = new Map();
    const foregroundBusyListeners = new Set();
    const enterForeground = (serverId) => {
        const prev = foregroundActiveByServer.get(serverId) ?? 0;
        foregroundActiveByServer.set(serverId, prev + 1);
        if (prev === 0) {
            for (const listener of [...foregroundBusyListeners])
                listener(serverId, true);
        }
        let left = false;
        return () => {
            if (left)
                return;
            left = true;
            const next = (foregroundActiveByServer.get(serverId) ?? 1) - 1;
            if (next <= 0) {
                foregroundActiveByServer.delete(serverId);
                for (const listener of [...foregroundBusyListeners])
                    listener(serverId, false);
            }
            else {
                foregroundActiveByServer.set(serverId, next);
            }
        };
    };
    const createSessionInventorySlot = options.createSessionInventorySlot;
    const poolListeners = new Set();
    const epochState = getGatewayWorkspaceEpochState(raw);
    const workspaceEpochs = epochState.server;
    const removedWorkspaceEpochsByServer = epochState.perWorkspace;
    const transientOfflineServers = new Set();
    const watchPool = (fn) => {
        poolListeners.add(fn);
        return () => {
            poolListeners.delete(fn);
        };
    };
    const getCurrentSession = options.getCurrentSession ?? (() => ({ kind: 'unavailable' }));
    const currentSessionListeners = new Set();
    const watchCurrentSession = (fn) => {
        currentSessionListeners.add(fn);
        return () => { currentSessionListeners.delete(fn); };
    };
    const uninstallListeners = new Set();
    const watchUninstall = (fn) => {
        uninstallListeners.add(fn);
        return () => { uninstallListeners.delete(fn); };
    };
    const gateway = raw;
    const shape = checkGatewayShape(raw);
    const counters = { openWireStream: 0, dispatchRpc: 0 };
    const failures = [];
    const incompatible = [];
    const closedSessions = new Map();
    const closedClearWaiters = new Set();
    const remoteSessionCwds = new Map();
    const knownVirtualSessionsByServer = new Map();
    const MAX_KNOWN_VIRTUAL_SESSIONS_PER_SERVER = 2000;
    const rememberVirtualSessionId = (virtualId) => {
        if (typeof virtualId !== 'string')
            return;
        const parts = fromVirtual(virtualId);
        if (parts === undefined)
            return;
        const canonical = toVirtual(parts.serverId, parts.id);
        let bucket = knownVirtualSessionsByServer.get(parts.serverId);
        if (bucket === undefined) {
            bucket = new Set();
            knownVirtualSessionsByServer.set(parts.serverId, bucket);
        }
        bucket.delete(canonical);
        if (bucket.size >= MAX_KNOWN_VIRTUAL_SESSIONS_PER_SERVER) {
            const oldest = bucket.keys().next();
            if (oldest.done !== true)
                bucket.delete(oldest.value);
        }
        bucket.add(canonical);
    };
    const eventRemovalSinks = new Set();
    const offRememberSummary = summarySync.onForwardedSessionIds((ids) => {
        for (const id of ids)
            rememberVirtualSessionId(id);
    });
    const activeRemoteFollows = new Map();
    let lastFollowedSession;
    const MAX_REMOTE_SESSION_CWDS = 200;
    const recordRemoteSessionCwd = (serverId, rawSessionId, cwd) => {
        if (typeof rawSessionId !== 'string' || rawSessionId === '')
            return;
        if (typeof cwd !== 'string' || cwd === '')
            return;
        const key = toVirtual(serverId, rawSessionId);
        remoteSessionCwds.delete(key);
        if (remoteSessionCwds.size >= MAX_REMOTE_SESSION_CWDS) {
            const oldest = remoteSessionCwds.keys().next();
            if (oldest.done !== true)
                remoteSessionCwds.delete(oldest.value);
        }
        remoteSessionCwds.set(key, { serverId, sessionId: rawSessionId, cwd });
    };
    const noteRemoteSessionListCwds = (remoteResult, serverId) => {
        if (!isPlainObject(remoteResult) || !Array.isArray(remoteResult.items))
            return;
        for (const item of remoteResult.items) {
            if (!isPlainObject(item))
                continue;
            const id = typeof item.sessionId === 'string' && item.sessionId !== ''
                ? item.sessionId
                : typeof item.id === 'string' && item.id !== ''
                    ? item.id
                    : undefined;
            if (id === undefined)
                continue;
            rememberVirtualSessionId(toVirtual(serverId, id));
            recordRemoteSessionCwd(serverId, id, item.cwd);
        }
    };
    const resolveRemoteFileScope = (rawPath) => {
        if (typeof rawPath !== 'string' || rawPath === '')
            return undefined;
        let activeRemote;
        const current = getCurrentSession();
        if (current.kind === 'open') {
            const parts = fromVirtual(current.sessionId);
            if (parts !== undefined && lastFollowedSession?.kind !== 'local') {
                activeRemote = { serverId: parts.serverId, sessionId: parts.id };
            }
        }
        if (activeRemote === undefined && lastFollowedSession?.kind === 'remote') {
            activeRemote = { serverId: lastFollowedSession.serverId, sessionId: lastFollowedSession.sessionId };
        }
        if (activeRemote === undefined && activeRemoteFollows.size > 0) {
            const values = [...activeRemoteFollows.values()];
            const last = values[values.length - 1];
            if (last !== undefined)
                activeRemote = { ...last };
        }
        if (activeRemote !== undefined) {
            const own = remoteSessionCwds.get(toVirtual(activeRemote.serverId, activeRemote.sessionId));
            if (own !== undefined && pathMatchesCwd(rawPath, own.cwd)) {
                return { serverId: own.serverId, sessionId: own.sessionId };
            }
        }
        const followedVirtuals = new Set([...activeRemoteFollows.values()].map((entry) => toVirtual(entry.serverId, entry.sessionId)));
        let latestMatch;
        let followedMatch;
        for (const entry of remoteSessionCwds.values()) {
            if (!pathMatchesCwd(rawPath, entry.cwd))
                continue;
            latestMatch = entry;
            if (followedVirtuals.has(toVirtual(entry.serverId, entry.sessionId)))
                followedMatch = entry;
        }
        if (followedMatch !== undefined)
            return { serverId: followedMatch.serverId, sessionId: followedMatch.sessionId };
        if (latestMatch !== undefined)
            return { serverId: latestMatch.serverId, sessionId: latestMatch.sessionId };
        return activeRemote;
    };
    let serverCatalogCache;
    let catalogGeneration = 0;
    const rememberServerCatalog = (identity, value, generation) => {
        if (generation !== catalogGeneration)
            return;
        serverCatalogCache = { identity, value };
    };
    const serverCatalogCaches = new Map();
    const catalogGenerations = new Map();
    const remoteDefaultOf = (serverId) => {
        if (pool !== undefined) {
            const cached = serverCatalogCaches.get(serverId);
            return isPlainObject(cached?.value) ? cached.value.default : undefined;
        }
        return serverCatalogCache?.identity.serverId === serverId && isPlainObject(serverCatalogCache.value)
            ? serverCatalogCache.value.default
            : undefined;
    };
    const fetchServerCatalog = (identity, capabilities) => {
        const generation = catalogGeneration;
        const attempted = capabilities?.includes(CATALOG_V2_CAPABILITY) === true ? 'models/catalog' : 'session/modelCatalog';
        void invokeCatalogCompat((ns, m, a, s) => singleRelay.invoke(ns, m, a, s), {}, undefined, capabilities).then(({ value }) => {
            rememberServerCatalog(identity, value, generation);
        }, (error) => {
            recordFailure(attempted, error instanceof RelayError ? error.code : 'internal');
        });
    };
    const fetchServerCatalogFor = (entry) => {
        const serverId = entry.serverId;
        const generation = catalogGenerations.get(serverId) ?? 0;
        let capabilities;
        try {
            capabilities = entry.client.handshakeInfo?.capabilities;
        }
        catch (error) {
            recordFailure('models/catalog', error instanceof RelayError ? error.code : 'internal');
            return;
        }
        const attempted = capabilities?.includes(CATALOG_V2_CAPABILITY) === true ? 'models/catalog' : 'session/modelCatalog';
        void invokeCatalogCompat((ns, m, a, s) => entry.client.invoke(ns, m, a, s), {}, undefined, capabilities).then(({ value }) => {
            if ((catalogGenerations.get(serverId) ?? 0) !== generation)
                return;
            serverCatalogCaches.set(serverId, { identity: { serverId, serverName: entry.displayName }, value });
        }, (error) => {
            recordFailure(attempted, error instanceof RelayError ? error.code : 'internal');
        });
    };
    let offCatalogWatch;
    const catalogWatched = new Map();
    const entryServerIds = new Map();
    const prewarmScheduler = historyCache !== undefined && options.prewarm !== false
        ? createSessionPrewarmScheduler({
            cache: historyCache,
            getOnlineTargets: () => {
                try {
                    if (pool !== undefined) {
                        return pool
                            .entries()
                            .filter((e) => typeof e.client.fetchSessionSnapshot === 'function' &&
                            e.serverId !== undefined &&
                            e.client.state === 'online')
                            .map((e) => ({ serverId: e.serverId, client: e.client }));
                    }
                    if (typeof singleRelay.fetchSessionSnapshot !== 'function' ||
                        singleRelay.state !== 'online') {
                        return [];
                    }
                    const identity = relayIdentityOf(singleRelay);
                    return identity !== undefined ? [{ serverId: identity.serverId, client: singleRelay }] : [];
                }
                catch {
                    return [];
                }
            },
            isForegroundBusy: (sid) => (foregroundActiveByServer.get(sid) ?? 0) > 0,
            isSessionActivelyFollowed: (sid, sessId) => {
                for (const rec of activeRemoteFollows.values()) {
                    if (rec.serverId === sid && rec.sessionId === sessId)
                        return true;
                }
                return false;
            },
            ...(options.prewarm ?? {}),
        })
        : undefined;
    if (prewarmScheduler !== undefined) {
        foregroundBusyListeners.add((sid, busy) => prewarmScheduler.notifyForegroundBusy(sid, busy));
    }
    const purgeRemovedServer = (oldServerId) => {
        const drained = new Set();
        const known = knownVirtualSessionsByServer.get(oldServerId);
        if (known !== undefined) {
            for (const vid of known)
                drained.add(vid);
            knownVirtualSessionsByServer.delete(oldServerId);
        }
        for (const [vid, rec] of [...remoteSessionCwds]) {
            if (rec.serverId === oldServerId) {
                drained.add(vid);
                remoteSessionCwds.delete(vid);
            }
        }
        let closedCleared = false;
        for (const vid of [...closedSessions.keys()]) {
            if (fromVirtual(vid)?.serverId === oldServerId) {
                drained.add(vid);
                closedSessions.delete(vid);
                closedCleared = true;
            }
        }
        if (closedCleared) {
            for (const waiter of [...closedClearWaiters])
                waiter();
        }
        for (const [token, rec] of [...activeRemoteFollows]) {
            if (rec.serverId === oldServerId) {
                drained.add(toVirtual(rec.serverId, rec.sessionId));
                activeRemoteFollows.delete(token);
            }
        }
        if (lastFollowedSession?.kind === 'remote' && lastFollowedSession.serverId === oldServerId) {
            lastFollowedSession = undefined;
        }
        catalogGenerations.set(oldServerId, (catalogGenerations.get(oldServerId) ?? 0) + 1);
        serverCatalogCaches.delete(oldServerId);
        historyCache?.deleteServer(oldServerId);
        prewarmScheduler?.onServerRemoved(oldServerId);
        for (const sink of [...eventRemovalSinks])
            sink(oldServerId, [...drained]);
    };
    if (pool === undefined) {
        let lastSingleServerId = singleGetServerId();
        try {
            offCatalogWatch = singleRelay.subscribe((state) => {
                const sid = singleRelay.handshakeInfo?.serverId ?? singleGetServerId() ?? lastSingleServerId;
                if (state === 'unpaired' || state === 'revoked') {
                    catalogGeneration += 1;
                    serverCatalogCache = undefined;
                    if (sid !== undefined) {
                        historyCache?.deleteServer(sid);
                        prewarmScheduler?.onServerRemoved(sid);
                    }
                    if (lastSingleServerId !== undefined && lastSingleServerId !== sid) {
                        historyCache?.deleteServer(lastSingleServerId);
                        prewarmScheduler?.onServerRemoved(lastSingleServerId);
                    }
                    lastSingleServerId = undefined;
                    return;
                }
                if (state === 'offline') {
                    if (sid !== undefined) {
                        historyCache?.markServerOffline(sid);
                        prewarmScheduler?.onServerOffline(sid);
                    }
                    return;
                }
                if (state !== 'online')
                    return;
                if (sid !== undefined) {
                    lastSingleServerId = sid;
                    historyCache?.markServerOnline(sid);
                    prewarmScheduler?.onServerOnline(sid);
                }
                const snap = relaySnapshotOf(singleRelay);
                if (snap !== undefined)
                    fetchServerCatalog(snap.identity, snap.capabilities);
            });
            if (singleRelay.state === 'online') {
                const snap = relaySnapshotOf(singleRelay);
                if (snap !== undefined) {
                    lastSingleServerId = snap.identity.serverId;
                    fetchServerCatalog(snap.identity, snap.capabilities);
                }
            }
        }
        catch (error) {
            log?.('client catalog watcher unavailable: %s', messageOf(error));
        }
    }
    else {
        offCatalogWatch = watchPool(() => {
            const seen = new Set();
            const entries = pool.entries();
            for (const entry of entries) {
                seen.add(entry.entryId);
                if (entry.serverId !== undefined) {
                    const prevServerId = entryServerIds.get(entry.entryId);
                    if (prevServerId !== undefined &&
                        prevServerId !== entry.serverId &&
                        !entries.some((candidate) => candidate.serverId === prevServerId)) {
                        purgeRemovedServer(prevServerId);
                    }
                    entryServerIds.set(entry.entryId, entry.serverId);
                }
                if (catalogWatched.has(entry.entryId))
                    continue;
                const unsubscribe = entry.client.subscribe((state) => {
                    const liveEntries = pool.entries();
                    const live = liveEntries.find((candidate) => candidate.entryId === entry.entryId);
                    const serverId = live?.serverId;
                    if (serverId === undefined)
                        return;
                    const prevServerId = entryServerIds.get(entry.entryId);
                    if (prevServerId !== undefined &&
                        prevServerId !== serverId &&
                        !liveEntries.some((candidate) => candidate.serverId === prevServerId)) {
                        purgeRemovedServer(prevServerId);
                    }
                    entryServerIds.set(entry.entryId, serverId);
                    if (state === 'unpaired' || state === 'revoked') {
                        catalogGenerations.set(serverId, (catalogGenerations.get(serverId) ?? 0) + 1);
                        serverCatalogCaches.delete(serverId);
                        historyCache?.deleteServer(serverId);
                        prewarmScheduler?.onServerRemoved(serverId);
                        return;
                    }
                    if (state === 'offline') {
                        historyCache?.markServerOffline(serverId);
                        prewarmScheduler?.onServerOffline(serverId);
                        return;
                    }
                    if (state !== 'online')
                        return;
                    historyCache?.markServerOnline(serverId);
                    prewarmScheduler?.onServerOnline(serverId);
                    const current = live ?? entry;
                    if (current.serverId !== undefined) {
                        fetchServerCatalogFor({ serverId: current.serverId, displayName: current.displayName, client: current.client });
                    }
                });
                catalogWatched.set(entry.entryId, unsubscribe);
                if (entry.client.state === 'online' && entry.serverId !== undefined) {
                    historyCache?.markServerOnline(entry.serverId);
                    prewarmScheduler?.onServerOnline(entry.serverId);
                    fetchServerCatalogFor({ serverId: entry.serverId, displayName: entry.displayName, client: entry.client });
                }
            }
            for (const [entryId, unsubscribe] of [...catalogWatched]) {
                if (!seen.has(entryId)) {
                    unsubscribe();
                    catalogWatched.delete(entryId);
                    const oldServerId = entryServerIds.get(entryId);
                    entryServerIds.delete(entryId);
                    if (oldServerId !== undefined && !entries.some((candidate) => candidate.serverId === oldServerId)) {
                        if (transientOfflineServers.has(oldServerId)) {
                            historyCache?.markServerOffline(oldServerId);
                            prewarmScheduler?.onServerOffline(oldServerId);
                        }
                        else {
                            purgeRemovedServer(oldServerId);
                        }
                    }
                }
            }
        });
        for (const listener of [...poolListeners])
            listener();
    }
    prewarmScheduler?.syncTargets();
    const registerClosed = (sessionId, reason) => {
        closedSessions.delete(sessionId);
        if (closedSessions.size >= MAX_CLOSED_SESSIONS) {
            const oldest = closedSessions.keys().next();
            if (oldest.done !== true)
                closedSessions.delete(oldest.value);
        }
        closedSessions.set(sessionId, reason);
    };
    const clearClosed = (virtuals) => {
        let cleared = false;
        for (const parts of virtuals) {
            if (closedSessions.delete(toVirtual(parts.serverId, parts.id)))
                cleared = true;
        }
        if (cleared)
            for (const waiter of [...closedClearWaiters])
                waiter();
    };
    let installed = true;
    let selfCheck;
    /**
     * Reload overlay, for the record (CP4): the theoretical hazard is installing
     * a NEW wrapper while an OLD one is still installed, so each captures the
     * other and the older survives as a live layer. Cordis `fiber.restart()`
     * disposes the old fiber FIRST (its effect calls {@link InterceptHandle.uninstall},
     * restoring the saved property) and only then applies the new row — the
     * overlay ordering never happens today, so there is nothing to absorb at
     * install time. Detection is also not cheaply implementable: a reloaded row
     * loads a FRESH module instance, so a stale wrapper shares no mark with the
     * new one — telling "ours, from a dead generation" apart from another
     * plugin's wrapper would take a process-wide registry, which the comment
     * above argues is not worth it while the ordering cannot occur. The
     * `installed === false → inert passthrough` rule below is the safety net
     * for the ordering that CAN happen: a later plugin wrapping OVER us and
     * keeping a reference past our uninstall.
     *
     * Save the CURRENT value per property (possibly another plugin's wrapper —
     * shape note "own-property"), falling back to the prototype method only
     * when the current value is not callable. Uninstall restores the saved
     * own state verbatim: value if there was one, absence if not.
     */
    const saved = {};
    const chainTarget = {};
    for (const name of ['openWireStream', 'dispatchRpc']) {
        const existed = Object.prototype.hasOwnProperty.call(gateway, name);
        const value = existed ? gateway[name] : undefined;
        saved[name] = { existed, value };
        chainTarget[name] = typeof value === 'function' ? value : Object.getPrototypeOf(raw)?.[name];
    }
    const wrappers = {};
    const recordFailure = (endpoint, code) => {
        if (failures.length >= MAX_FAILURES)
            failures.shift();
        failures.push({ time: new Date().toISOString(), endpoint, code });
        // T42: validation-shaped refusals additionally land in the incompatible
        // ring — every remote failure funnels through this one function, so the
        // classification cannot drift between the invoke and stream routes.
        if (!INCOMPATIBLE_CALL_CODES.has(code))
            return;
        if (incompatible.length >= MAX_INCOMPATIBLE_CALLS)
            incompatible.shift();
        incompatible.push({ time: Date.now(), endpoint, code });
    };
    const failEnvelope = (endpoint, code, text) => {
        recordFailure(endpoint, code);
        return { ok: false, error: { code, message: text, details: {} } };
    };
    const copy = () => INTERCEPT_COPY[resolveInterceptLang(options.lang)];
    function validate(endpoint, virtuals) {
        const first = virtuals[0].serverId;
        const c = copy();
        if (pool === undefined) {
            const current = singleGetServerId();
            if (current === undefined)
                return { ok: false, code: 'remote-offline', message: c.notConnected };
            if (virtuals.some((parts) => parts.serverId !== first) || current !== first) {
                return { ok: false, code: 'remote-mismatch', message: c.mismatch };
            }
            if (CLIENT_METHOD_FIELDS[endpoint] === undefined) {
                return { ok: false, code: 'remote-unsupported', message: c.unsupported };
            }
            return { ok: true, client: singleRelay, serverId: first };
        }
        if (virtuals.some((parts) => parts.serverId !== first)) {
            return { ok: false, code: 'remote-mismatch', message: c.mismatch };
        }
        const known = pool.entries().filter((entry) => entry.serverId !== undefined);
        if (known.length === 0)
            return { ok: false, code: 'remote-offline', message: c.notConnected };
        const target = known.find((entry) => entry.serverId === first);
        if (target === undefined) {
            if (transientOfflineServers.has(first))
                return { ok: false, code: 'remote-offline', message: c.notConnected };
            return { ok: false, code: 'remote-mismatch', message: c.mismatch };
        }
        if (CLIENT_METHOD_FIELDS[endpoint] === undefined) {
            return { ok: false, code: 'remote-unsupported', message: c.unsupported };
        }
        return { ok: true, client: target.client, serverId: first };
    }
    function forwardEventResult(payload, signal, peer) {
        const args = argsOf(payload);
        const eventId = isPlainObject(args) ? args.eventId : undefined;
        const virtual = fromVirtual(eventId);
        if (virtual === undefined) {
            return chainTarget.dispatchRpc.call(raw, '$events/result', payload, signal, peer);
        }
        const endpoint = '$events/result';
        const route = (() => {
            if (pool === undefined) {
                const current = singleGetServerId();
                if (current === undefined || singleRelay.state !== 'online')
                    return 'offline';
                if (virtual.serverId !== current)
                    return 'mismatch';
                return { client: singleRelay };
            }
            const target = pool.getByServerId(virtual.serverId);
            if (target === undefined)
                return 'missing';
            if (target.client.state !== 'online')
                return 'offline';
            return { client: target.client };
        })();
        if (route === 'offline') {
            failEnvelope(endpoint, 'remote-offline', copy().writeOffline);
            return { ok: true, value: undefined };
        }
        if (route === 'missing') {
            failEnvelope(endpoint, 'remote-mismatch', copy().mismatch);
            return { ok: true, value: undefined };
        }
        if (route === 'mismatch')
            return failEnvelope(endpoint, 'remote-mismatch', copy().mismatch);
        const client = route.client;
        return (async () => {
            try {
                await client.postEventResult(virtual.id, isPlainObject(args) ? args.outcome : undefined, signal);
                return { ok: true, value: undefined };
            }
            catch (error) {
                const code = error instanceof RelayError ? error.code : 'internal';
                // "This event is already over" — settled or cancelled server-side
                // (its registry entry went with the forwarded cancel), or the
                // session just closed. DSH itself answers a stale result with a
                // silent ok (receiveRemoteEventResult no-ops), so the UI gets
                // exactly that instead of a thrown answer — a thrown one would
                // fail the UI's whole `$events` generation and restart the stream
                // (client face: pumpEvents aborts on answer failures). The route's
                // documented refusal is a 403 (relay-server.ts event-result), so
                // the mapping additionally demands `status === 403`: the same code
                // string arriving on any other status is a different fault. Not a
                // call failure, so the diagnostics ring stays out of it. Every
                // OTHER code is a real fault and keeps the refusal envelope.
                if (error instanceof RelayError &&
                    error.status === 403 &&
                    (code === 'unknown-event' || code === 'not-shared')) {
                    return { ok: true, value: undefined };
                }
                recordFailure(endpoint, code);
                return { ok: false, error: { code, message: messageOf(error), details: error instanceof RelayError && isPlainObject(error.details) ? error.details : {} } };
            }
        })();
    }
    async function forwardInvoke(endpoint, args, virtuals, signal) {
        const verdict = validate(endpoint, virtuals);
        if (!verdict.ok)
            return failEnvelope(endpoint, verdict.code, verdict.message);
        if (isRemoteWrite(endpoint) && verdict.client.state !== 'online') {
            return failEnvelope(endpoint, 'remote-offline', copy().writeOffline);
        }
        const serverId = verdict.serverId;
        const client = verdict.client;
        const slash = endpoint.indexOf('/');
        const namespace = slash === -1 ? endpoint : endpoint.slice(0, slash);
        const method = slash === -1 ? '' : endpoint.slice(slash + 1);
        try {
            let clone = structuredClone(args);
            const fields = allClientFields(endpoint);
            if (fields !== undefined)
                restoreRegisteredFields(fields, clone);
            // A remote create never names its own session id: DSH mints one, and
            // adopting a caller-chosen id (create's idempotent-adopt path) could
            // resurrect or hijack a server-side session. The relay deletes the
            // field too — this is the client-side half of the same rule.
            if (endpoint === 'session/create') {
                const request = isPlainObject(clone) ? clone.request : undefined;
                if (isPlainObject(request))
                    delete request.sessionId;
            }
            // T41a-fix2: wherever an injectable text can carry canonical
            // `dsh-session:` addresses — prompt content, a queue EDIT's
            // replacement content, any string of a commands/execute call (the
            // shared rule, session-reference.ts) — DSH injects what they name and
            // the relay refuses any address off its share table. Restore virtual
            // ids inside those addresses; a reference to a LOCAL session (or any
            // other server's) refuses the whole call — the server does not have
            // that session.
            const references = restoreSessionReferences(clone, namespace, method, serverId);
            clone = references.args;
            if (!references.ok) {
                return failEnvelope(endpoint, 'remote-unsupported', copy().referenceNotOnServer);
            }
            const pageRequest = endpoint === 'session/page' && isPlainObject(clone) && isPlainObject(clone.request) ? clone.request : undefined;
            const pageBeforeSeq = pageRequest?.beforeSeq;
            const pageThroughSeq = pageRequest?.throughSeq;
            const pageTurnWindow = isPlainObject(pageRequest?.turnWindow) ? pageRequest.turnWindow : undefined;
            const pageAddress = pageRequest?.address;
            const pageCacheable = historyCache !== undefined &&
                pageRequest !== undefined &&
                pageAddress !== undefined &&
                typeof pageBeforeSeq === 'number' &&
                Number.isSafeInteger(pageBeforeSeq) &&
                pageBeforeSeq >= 0 &&
                typeof pageThroughSeq === 'number' &&
                Number.isSafeInteger(pageThroughSeq) &&
                pageBeforeSeq <= pageThroughSeq + 1;
            const pageParams = pageCacheable
                ? {
                    beforeSeq: pageBeforeSeq,
                    ...(typeof pageRequest.maxMessages === 'number' && Number.isSafeInteger(pageRequest.maxMessages)
                        ? { maxMessages: pageRequest.maxMessages }
                        : {}),
                    ...(pageTurnWindow !== undefined &&
                        typeof pageTurnWindow.minMessages === 'number' &&
                        Number.isSafeInteger(pageTurnWindow.minMessages)
                        ? { minMessages: pageTurnWindow.minMessages }
                        : {}),
                    ...(pageTurnWindow !== undefined &&
                        typeof pageTurnWindow.minTurns === 'number' &&
                        Number.isSafeInteger(pageTurnWindow.minTurns)
                        ? { minTurns: pageTurnWindow.minTurns }
                        : {}),
                }
                : undefined;
            if (pageCacheable && pageParams !== undefined) {
                const cachedPage = historyCache.getPage(serverId, pageAddress, pageParams);
                if (cachedPage !== undefined) {
                    clearClosed(virtuals);
                    return { ok: true, value: structuredClone(cachedPage) };
                }
            }
            const leaveFg = enterForeground(serverId);
            let value;
            try {
                value = await client.invoke(namespace, method, clone, signal);
            }
            finally {
                leaveFg();
            }
            clearClosed(virtuals);
            const restored = INVOKE_BINARY_RESULT_METHODS.has(endpoint) ? restoreInvokeBinary(value) : value;
            if (INVOKE_BINARY_RESULT_METHODS.has(endpoint)) {
                const extracted = extractResultAttachments(restored);
                return {
                    ok: true,
                    value: rewriteResult(endpoint, extracted.value, serverId, remoteDefaultOf(serverId)),
                    ...(extracted.attachments.length > 0 ? { attachments: extracted.attachments } : {}),
                };
            }
            if (endpoint === 'workspace/insertSessionBefore' && isPlainObject(restored) && isPlainObject(restored.workspace)) {
                const requestedWsId = isPlainObject(args) && isPlainObject(args.request) && typeof args.request.workspaceId === 'string'
                    ? args.request.workspaceId
                    : undefined;
                const requestedParts = requestedWsId !== undefined ? fromVirtual(requestedWsId) : undefined;
                const rawWsId = typeof restored.workspace.workspaceId === 'string' ? restored.workspace.workspaceId : undefined;
                const effectiveEpoch = Math.max(workspaceEpochs.get(serverId) ?? 0, requestedParts !== undefined && requestedParts.serverId === serverId ? parseWorkspaceEpoch(requestedParts.id) : 0, rawWsId !== undefined ? (removedWorkspaceEpochsByServer.get(serverId)?.get(rawWsId) ?? 0) : 0);
                const ws = virtualizeWorkspace(restored.workspace, { serverId, serverName: serverDisplayNameOf(serverId) ?? serverId }, 'none', resolveInterceptLang(options.lang), effectiveEpoch);
                return { ok: true, value: { ...restored, workspace: ws } };
            }
            const rewrittenValue = rewriteResult(endpoint, restored, serverId, remoteDefaultOf(serverId));
            if (pageCacheable && pageParams !== undefined) {
                historyCache?.putPage(serverId, pageAddress, pageParams, structuredClone(rewrittenValue));
            }
            if ((endpoint === 'session/create' || endpoint === 'session/fork' || endpoint === 'sidechat/fork') && isPlainObject(rewrittenValue)) {
                rememberVirtualSessionId(rewrittenValue.sessionId);
            }
            else if (endpoint === 'rewind/rewind' && isPlainObject(rewrittenValue)) {
                const newSessionId = rewrittenValue.newSessionId;
                if (typeof newSessionId === 'string' && newSessionId !== '' && isVirtual(newSessionId)) {
                    rememberVirtualSessionId(newSessionId);
                    summarySync.noteForwardedSessionIds([newSessionId]);
                }
            }
            return { ok: true, value: rewrittenValue };
        }
        catch (error) {
            const code = error instanceof RelayError ? error.code : 'internal';
            if (error instanceof RelayError && (code === 'unshared' || code === 'not-shared')) {
                for (const parts of virtuals)
                    historyCache?.deleteSessionFamily(parts.serverId, parts.id);
            }
            recordFailure(endpoint, code);
            const message = code === 'not-shared' ? copy().closed : messageOf(error);
            const rawDetails = error instanceof RelayError && isPlainObject(error.details) ? error.details : {};
            let details = rawDetails;
            if (endpoint === 'rewind/rewind' && code === 'session/workspace-attach-failed') {
                return {
                    ok: false,
                    error: { code: 'gateway/internal', message: 'rewind failed: workspace attachment failed', details: {} },
                };
            }
            if ((endpoint === 'session/create' || endpoint === 'session/fork' || endpoint === 'sidechat/fork') &&
                code === 'session/workspace-attach-failed' &&
                typeof rawDetails.sessionId === 'string' &&
                rawDetails.sessionId !== '') {
                const virtualChild = toVirtual(serverId, rawDetails.sessionId);
                rememberVirtualSessionId(virtualChild);
                details = {
                    ...rawDetails,
                    sessionId: virtualChild,
                    ...(typeof rawDetails.workspaceId === 'string' && rawDetails.workspaceId !== ''
                        ? { workspaceId: toVirtual(serverId, rawDetails.workspaceId) }
                        : {}),
                };
            }
            else if ((code === 'session/not-found' ||
                code === 'rewind/in-flight' ||
                code === 'session/fork-unavailable' ||
                endpoint.startsWith('messageFeedback/')) &&
                typeof rawDetails.sessionId === 'string' &&
                rawDetails.sessionId !== '') {
                details = {
                    ...rawDetails,
                    sessionId: toVirtual(serverId, rawDetails.sessionId),
                };
            }
            else if (endpoint.startsWith('environmentOption/') || endpoint.startsWith('execHostOption/')) {
                const hasHandle = typeof rawDetails.handle === 'string' && rawDetails.handle !== '';
                const hasHost = typeof rawDetails.host === 'string' && rawDetails.host !== '';
                if (hasHandle || hasHost) {
                    details = {
                        ...rawDetails,
                        ...(hasHandle ? { handle: toVirtual(serverId, rawDetails.handle) } : {}),
                        ...(hasHost ? { host: toVirtual(serverId, rawDetails.host) } : {}),
                    };
                }
            }
            return { ok: false, error: { code, message, details } };
        }
    }
    /** Record the failure, then raise it as a coded stream error. The host's
     * stream channel forwards an error's code across the wire ONLY when it is
     * marked `isDSHRemoteError === true` with a string code
     * (dsh-typert-protocol's remoteErrorOf) — an unmarked error (a bare
     * RelayError included) is folded into `gateway/internal` before the UI
     * ever sees it, so every throw on this route carries the marker. */
    function throwRecorded(endpoint, code, text) {
        failEnvelope(endpoint, code, text);
        throw new CodedStreamError(code, text);
    }
    function waitForOnline(client, signal, serverId) {
        return new Promise((resolve) => {
            if (signal?.aborted === true) {
                resolve('aborted');
                return;
            }
            if (pool !== undefined && serverId !== undefined) {
                const current = pool.getByServerId(serverId)?.client;
                if (current !== undefined && current !== client) {
                    resolve('swapped');
                    return;
                }
                if (client !== undefined && current === client && client.state === 'online') {
                    resolve('online');
                    return;
                }
                if (client !== undefined && current === client && (client.state === 'revoked' || client.state === 'unpaired')) {
                    resolve(client.state);
                    return;
                }
                let settled = false;
                let off;
                let offPool;
                const settle = (verdict) => {
                    if (settled)
                        return;
                    settled = true;
                    off?.();
                    offPool?.();
                    signal?.removeEventListener('abort', onAbort);
                    resolve(verdict);
                };
                const onAbort = () => settle('aborted');
                if (current === client && client !== undefined) {
                    off = client.subscribe((state) => {
                        if (state === 'online')
                            settle('online');
                        else if (state === 'revoked' || state === 'unpaired')
                            settle(state);
                    });
                }
                offPool = watchPool(() => {
                    const now = pool.getByServerId(serverId)?.client;
                    if (now !== undefined && now !== client)
                        settle('swapped');
                });
                signal?.addEventListener('abort', onAbort, { once: true });
                return;
            }
            if (client === undefined) {
                resolve('unpaired');
                return;
            }
            if (client.state === 'online') {
                resolve('online');
                return;
            }
            if (client.state === 'revoked' || client.state === 'unpaired') {
                resolve(client.state);
                return;
            }
            let off;
            const settle = (verdict) => {
                if (off === undefined)
                    return;
                off();
                off = undefined;
                signal?.removeEventListener('abort', onAbort);
                resolve(verdict);
            };
            const onAbort = () => settle('aborted');
            off = client.subscribe((state) => {
                if (state === 'online')
                    settle('online');
                else if (state === 'revoked' || state === 'unpaired')
                    settle(state);
            });
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }
    function delayWait(signal, ms) {
        return new Promise((resolve) => {
            const done = () => {
                clock.clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                resolve();
            };
            const onAbort = () => done();
            const timer = clock.setTimeout(done, ms);
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }
    /**
     * Wait out a link-down death (CP4). The relay reading `offline` parks on
     * the state change — the reconnect ladder's `online` transition is the
     * wake-up. The state still reading `online` (a concurrent call
     * re-established it before the error was caught, or the error line never
     * was a state fact) first waits out the reopen backoff: an error that
     * keeps contradicting an `online` state would otherwise spin the in-place
     * reopen in a hot microtask loop, so every retry costs at least the
     * current backoff step. `aborted` only on caller abort; `revoked` /
     * `unpaired` when the pairing wall came down (CP5). Pool mode passes the
     * target serverId so every state question is asked of the entry's CURRENT
     * client — a swap or re-add surfaces as `swapped` for the caller to
     * re-resolve, never as the stale object's own transition.
     */
    async function waitServeAgain(client, signal, backoffMs, serverId) {
        if (pool !== undefined && serverId !== undefined) {
            const current = pool.getByServerId(serverId)?.client;
            if (current !== undefined && current !== client)
                return 'swapped';
            if (current !== undefined)
                client = current;
            if (client.state === 'online' && current === client) {
                await delayWait(signal, backoffMs);
                if (signal?.aborted === true)
                    return 'aborted';
                const after = pool.getByServerId(serverId)?.client;
                if (after !== undefined && after !== client)
                    return 'swapped';
                if (after === undefined)
                    return waitForOnline(client, signal, serverId);
                if (client.state !== 'online')
                    return waitForOnline(client, signal, serverId);
                return 'online';
            }
            return waitForOnline(client, signal, serverId);
        }
        if (client.state === 'online') {
            await delayWait(signal, backoffMs);
            if (signal?.aborted === true)
                return 'aborted';
            if (client.state !== 'online')
                return waitForOnline(client, signal);
            return 'online';
        }
        return waitForOnline(client, signal);
    }
    async function handleStreamError(endpoint, error, client, serverId, claimed, signal, first, reopenDelayMs) {
        const code = error instanceof RelayError ? error.code : 'internal';
        if (error instanceof RelayError && (code === 'unshared' || code === 'not-shared')) {
            for (const parts of claimed) {
                registerClosed(toVirtual(parts.serverId, parts.id), closedReasonOf(error));
                historyCache?.deleteSessionFamily(parts.serverId, parts.id);
            }
            recordFailure(endpoint, code);
            if (endpoint === 'session/follow' && !first && signal !== undefined) {
                let onCleared;
                await Promise.race([
                    untilAborted(signal),
                    new Promise((resolve) => {
                        const waiter = () => {
                            closedClearWaiters.delete(waiter);
                            onCleared = undefined;
                            resolve();
                        };
                        onCleared = waiter;
                        closedClearWaiters.add(waiter);
                    }),
                ]);
                if (onCleared !== undefined)
                    closedClearWaiters.delete(onCleared);
                return { action: 'hold-return' };
            }
            throw new CodedStreamError(code, copy().closed);
        }
        recordFailure(endpoint, code);
        if (!(error instanceof RelayError) || !LINK_DOWN_CODES.has(code)) {
            throw new CodedStreamError(code, messageOf(error));
        }
        if (!SESSION_STREAM_HOLD_ENDPOINTS.has(endpoint)) {
            throw new CodedStreamError(code, messageOf(error));
        }
        let currentClient = client;
        let serve = await waitServeAgain(currentClient, signal, reopenDelayMs, serverId);
        while (serve === 'swapped') {
            const next = pool?.getByServerId(serverId)?.client ?? currentClient;
            currentClient = next;
            serve = await waitServeAgain(currentClient, signal, reopenDelayMs, serverId);
        }
        if (serve === 'aborted')
            return { action: 'hold-return' };
        if (serve !== 'online') {
            recordFailure(endpoint, serve);
            const c = copy();
            throw new CodedStreamError(serve, serve === 'revoked' ? c.revoked : c.unpaired);
        }
        return {
            action: 'reopen',
            client: currentClient,
            nextDelayMs: Math.min(reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS),
        };
    }
    async function* rewriteUpstream(endpoint, initialClient, upstream, serverId, claimed, signal, reopen, rawAddress) {
        let client = initialClient;
        let first = true;
        let current = upstream;
        let leaveFg = enterForeground(serverId);
        let reopenDelayMs = REMOTE_REOPEN_FIRST_MS;
        const callerAborted = () => signal?.aborted === true;
        try {
            while (true) {
                try {
                    for await (const frame of current) {
                        if (first) {
                            first = false;
                            reopenDelayMs = REMOTE_REOPEN_FIRST_MS;
                            leaveFg?.();
                            leaveFg = undefined;
                            clearClosed(claimed);
                            if (endpoint === 'session/follow' && historyCache !== undefined && rawAddress !== undefined && isPlainObject(frame) && frame.type === 'snapshot') {
                                historyCache.putSnapshot(serverId, rawAddress, frame, 'visited');
                            }
                        }
                        else if (endpoint === 'session/follow' && historyCache !== undefined && rawAddress !== undefined && isPlainObject(frame) && frame.type === 'event') {
                            historyCache.appendRecord(serverId, rawAddress, frame);
                        }
                        if (endpoint === 'session/follow' && isPlainObject(frame) && frame.type === 'snapshot' && isPlainObject(frame.header)) {
                            recordRemoteSessionCwd(serverId, frame.header.id, frame.header.cwd);
                        }
                        yield rewriteFrame(endpoint, frame, serverId, remoteDefaultOf(serverId));
                    }
                    return;
                }
                catch (error) {
                    leaveFg?.();
                    leaveFg = undefined;
                    if (callerAborted())
                        return;
                    const decision = await handleStreamError(endpoint, error, client, serverId, claimed, signal, first, reopenDelayMs);
                    if (decision.action === 'hold-return')
                        return;
                    if (callerAborted())
                        return;
                    if (!first)
                        return;
                    client = decision.client;
                    reopenDelayMs = decision.nextDelayMs;
                    leaveFg = enterForeground(serverId);
                    current = reopen(client);
                }
            }
        }
        finally {
            leaveFg?.();
        }
    }
    async function* followSessionSwr(initialClient, serverId, claimed, signal, clone, rawAddress, handoffInitial, cachedInitial) {
        if (historyCache === undefined)
            return;
        const wantsAssistantStream = isPlainObject(clone) && isPlainObject(clone.request) && clone.request.assistantStream === true;
        const callerAborted = () => signal?.aborted === true;
        const consumeTail = async function* (iter, revOffset, activeClient, onAbortCleanup) {
            try {
                while (true) {
                    const step = await iter.next();
                    if (step.done)
                        return;
                    const frame = step.value;
                    if (isPlainObject(frame) && frame.type === 'event') {
                        historyCache.appendRecord(serverId, rawAddress, frame);
                    }
                    yield rewriteFrame('session/follow', adjustAssistantRevision(frame, revOffset), serverId, remoteDefaultOf(serverId));
                }
            }
            catch (error) {
                onAbortCleanup();
                if (callerAborted())
                    return;
                const decision = await handleStreamError('session/follow', error, activeClient, serverId, claimed, signal, false, REMOTE_REOPEN_FIRST_MS);
                if (decision.action === 'hold-return')
                    return;
                return;
            }
        };
        if (handoffInitial !== undefined) {
            const leaveFg = enterForeground(serverId);
            let fgLeft = false;
            const releaseFg = () => {
                if (!fgLeft) {
                    fgLeft = true;
                    leaveFg();
                }
            };
            const rawSnap = isPlainObject(handoffInitial.snapshot) ? handoffInitial.snapshot : { type: 'snapshot', cursor: 0, records: [] };
            historyCache.putSnapshot(serverId, rawAddress, rawSnap, 'visited');
            const snapToYield = prepareSnapshotForYield(rawSnap, wantsAssistantStream, true);
            clearClosed(claimed);
            if (isPlainObject(snapToYield.header)) {
                recordRemoteSessionCwd(serverId, snapToYield.header.id, snapToYield.header.cwd);
            }
            const abortParked = () => {
                if (typeof handoffInitial.abortUpstream === 'function')
                    handoffInitial.abortUpstream();
                else
                    void Promise.resolve(handoffInitial.upstreamIterator?.return?.()).catch(() => { });
            };
            if (callerAborted()) {
                releaseFg();
                abortParked();
                return;
            }
            signal?.addEventListener('abort', abortParked, { once: true });
            try {
                yield rewriteFrame('session/follow', snapToYield, serverId, remoteDefaultOf(serverId));
                releaseFg();
                const yieldedRev = isPlainObject(snapToYield.assistantStream) && typeof snapToYield.assistantStream.revision === 'number'
                    ? snapToYield.assistantStream.revision
                    : 0;
                const upstreamRev = typeof handoffInitial.upstreamRevision === 'number' ? handoffInitial.upstreamRevision : yieldedRev;
                const revOffset = yieldedRev - upstreamRev;
                if (callerAborted())
                    return;
                const iter = handoffInitial.upstreamIterator;
                if (iter !== undefined) {
                    yield* consumeTail(iter, revOffset, initialClient, abortParked);
                }
            }
            finally {
                releaseFg();
                signal?.removeEventListener('abort', abortParked);
                abortParked();
            }
            return;
        }
        if (cachedInitial === undefined)
            return;
        const cachedSnapYield = prepareSnapshotForYield(cachedInitial.snapshot, wantsAssistantStream);
        clearClosed(claimed);
        if (isPlainObject(cachedSnapYield.header)) {
            recordRemoteSessionCwd(serverId, cachedSnapYield.header.id, cachedSnapYield.header.cwd);
        }
        let client = initialClient;
        let reopenDelayMs = REMOTE_REOPEN_FIRST_MS;
        let upstreamAbort = new AbortController();
        let onGen1Abort = () => {
            upstreamAbort.abort();
        };
        signal?.addEventListener('abort', onGen1Abort, { once: true });
        let handedOff = false;
        let iter;
        let leaveFg;
        const kickOffBg = () => {
            leaveFg = enterForeground(serverId);
            try {
                const upstream = client.openStream('session', 'follow', clone, upstreamAbort.signal, cachedInitial.stale ? undefined : { knownCursor: cachedInitial.cursor });
                iter = upstream[Symbol.asyncIterator]();
                return iter.next();
            }
            catch (err) {
                return Promise.reject(err);
            }
        };
        try {
            let pendingFirstStep = callerAborted() ? undefined : kickOffBg();
            pendingFirstStep?.catch(() => { });
            yield rewriteFrame('session/follow', cachedSnapYield, serverId, remoteDefaultOf(serverId));
            if (callerAborted())
                return;
            while (true) {
                let bgFirstReceived = false;
                try {
                    const stepPromise = pendingFirstStep ?? kickOffBg();
                    pendingFirstStep = undefined;
                    const firstStep = await stepPromise;
                    bgFirstReceived = true;
                    leaveFg?.();
                    leaveFg = undefined;
                    if (firstStep.done || iter === undefined)
                        return;
                    const activeIter = iter;
                    const firstFrame = firstStep.value;
                    if (!isPlainObject(firstFrame) || (firstFrame.type !== 'snapshot' && firstFrame.type !== 'snapshot-sync')) {
                        yield rewriteFrame('session/follow', firstFrame, serverId, remoteDefaultOf(serverId));
                        yield* consumeTail(activeIter, 0, client, () => upstreamAbort.abort());
                        return;
                    }
                    const upstreamAsstRev = isPlainObject(firstFrame.assistantStream) && typeof firstFrame.assistantStream.revision === 'number'
                        ? firstFrame.assistantStream.revision
                        : 0;
                    const hasActiveAttempt = isPlainObject(firstFrame.assistantStream) && firstFrame.assistantStream.activeAttempt !== undefined;
                    const projectionsSame = deepEqualJson(cachedInitial.snapshot.projections, firstFrame.projections);
                    const revOffset = 0 - upstreamAsstRev;
                    const isUnchangedSync = firstFrame.type === 'snapshot-sync' &&
                        firstFrame.mode === 'unchanged' &&
                        firstFrame.cursor === cachedInitial.cursor;
                    const isUnchangedFull = firstFrame.type === 'snapshot' &&
                        firstFrame.cursor === cachedInitial.cursor;
                    if (!cachedInitial.stale && !hasActiveAttempt && projectionsSame && (isUnchangedSync || isUnchangedFull)) {
                        yield* consumeTail(activeIter, revOffset, client, () => upstreamAbort.abort());
                        return;
                    }
                    const remoteCursor = typeof firstFrame.cursor === 'number' ? firstFrame.cursor : undefined;
                    if (!cachedInitial.stale &&
                        !hasActiveAttempt &&
                        projectionsSame &&
                        remoteCursor !== undefined &&
                        remoteCursor > cachedInitial.cursor) {
                        let deltaRecords;
                        if (firstFrame.type === 'snapshot-sync' &&
                            firstFrame.mode === 'delta' &&
                            firstFrame.baseCursor === cachedInitial.cursor &&
                            Array.isArray(firstFrame.records)) {
                            deltaRecords = extractContiguousDelta(firstFrame.records, cachedInitial.cursor, remoteCursor);
                        }
                        else if (firstFrame.type === 'snapshot' && Array.isArray(firstFrame.records)) {
                            deltaRecords = extractContiguousDelta(firstFrame.records, cachedInitial.cursor, remoteCursor);
                        }
                        if (deltaRecords !== undefined) {
                            const merged = historyCache.applyDelta(serverId, rawAddress, {
                                baseCursor: cachedInitial.cursor,
                                cursor: remoteCursor,
                                records: deltaRecords,
                                hasMore: Boolean(firstFrame.hasMore),
                                projections: firstFrame.projections,
                                assistantStream: firstFrame.assistantStream,
                            });
                            if (merged !== undefined) {
                                for (const ev of deltaRecords) {
                                    yield rewriteFrame('session/follow', ev, serverId, remoteDefaultOf(serverId));
                                }
                                yield* consumeTail(activeIter, revOffset, client, () => upstreamAbort.abort());
                                return;
                            }
                        }
                    }
                    let freshSnapshot;
                    let freshFromDelta = false;
                    if (firstFrame.type === 'snapshot') {
                        freshSnapshot = firstFrame;
                    }
                    else if (firstFrame.type === 'snapshot-sync' && firstFrame.mode === 'unchanged') {
                        const firstCachedSeq = cachedInitial.snapshot.records.length > 0 ? unwrapFollowSeq(cachedInitial.snapshot.records[0]) : undefined;
                        const hasMore = firstCachedSeq === 0 ? false : Boolean(firstFrame.hasMore || cachedInitial.snapshot.hasMore);
                        freshSnapshot = {
                            ...cachedInitial.snapshot,
                            ...(firstFrame.header !== undefined ? { header: firstFrame.header } : {}),
                            hasMore,
                            ...(firstFrame.projections !== undefined ? { projections: firstFrame.projections } : {}),
                            ...(firstFrame.assistantStream !== undefined ? { assistantStream: firstFrame.assistantStream } : {}),
                        };
                    }
                    else if (firstFrame.type === 'snapshot-sync' && firstFrame.mode === 'delta' && Array.isArray(firstFrame.records)) {
                        const merged = historyCache.applyDelta(serverId, rawAddress, {
                            baseCursor: typeof firstFrame.baseCursor === 'number' ? firstFrame.baseCursor : cachedInitial.cursor,
                            cursor: typeof firstFrame.cursor === 'number' ? firstFrame.cursor : cachedInitial.cursor,
                            records: firstFrame.records,
                            hasMore: Boolean(firstFrame.hasMore),
                            projections: firstFrame.projections,
                            assistantStream: firstFrame.assistantStream,
                        });
                        if (merged !== undefined) {
                            freshFromDelta = true;
                            freshSnapshot = {
                                ...merged,
                                ...(firstFrame.header !== undefined ? { header: firstFrame.header } : {}),
                                ...(firstFrame.assistantStream !== undefined ? { assistantStream: firstFrame.assistantStream } : {}),
                            };
                        }
                    }
                    if (freshSnapshot === undefined) {
                        return;
                    }
                    if (!freshFromDelta) {
                        historyCache.putSnapshot(serverId, rawAddress, freshSnapshot, 'visited');
                    }
                    signal?.removeEventListener('abort', onGen1Abort);
                    handedOff = true;
                    const abortParked = () => upstreamAbort.abort();
                    historyCache.parkHandoff(serverId, rawAddress, {
                        snapshot: freshSnapshot,
                        upstreamIterator: iter,
                        upstreamRevision: upstreamAsstRev,
                        abortUpstream: abortParked,
                        cleanup: abortParked,
                    });
                    return;
                }
                catch (error) {
                    leaveFg?.();
                    leaveFg = undefined;
                    if (callerAborted())
                        return;
                    const decision = await handleStreamError('session/follow', error, client, serverId, claimed, signal, false, reopenDelayMs);
                    if (decision.action === 'hold-return')
                        return;
                    if (callerAborted())
                        return;
                    if (bgFirstReceived)
                        return;
                    client = decision.client;
                    reopenDelayMs = decision.nextDelayMs;
                    signal?.removeEventListener('abort', onGen1Abort);
                    upstreamAbort = new AbortController();
                    onGen1Abort = () => upstreamAbort.abort();
                    signal?.addEventListener('abort', onGen1Abort, { once: true });
                    iter = undefined;
                }
            }
        }
        finally {
            leaveFg?.();
            signal?.removeEventListener('abort', onGen1Abort);
            if (!handedOff) {
                upstreamAbort.abort();
                void Promise.resolve(iter?.return?.()).catch(() => { });
            }
        }
    }
    async function mergedSessionListCall(endpoint, payload, args, signal, peer) {
        const localEnvelope = (await chainTarget.dispatchRpc.call(raw, endpoint, payload, signal, peer));
        if (!isPlainObject(localEnvelope) || localEnvelope.ok !== true)
            return localEnvelope;
        const request = isPlainObject(args) ? args._request : undefined;
        if (isPlainObject(request) && request.cursor !== undefined)
            return localEnvelope;
        if (pool !== undefined) {
            const online = pool.entries().filter((entry) => entry.serverId !== undefined && entry.client.state === 'online');
            if (online.length === 0)
                return localEnvelope;
            const settled = await Promise.all(online.map((entry) => entry.client.invoke('session', 'list', isPlainObject(args) ? args : {}, signal).then((value) => ({ ok: true, value, serverId: entry.serverId }), (error) => ({ ok: false, error, serverId: entry.serverId }))));
            let value = localEnvelope.value;
            for (const result of settled) {
                if (!result.ok) {
                    recordFailure(endpoint, result.error instanceof RelayError ? result.error.code : 'internal');
                    continue;
                }
                noteRemoteSessionListCwds(result.value, result.serverId);
                prewarmScheduler?.noteSessionList(result.serverId, result.value);
                value = mergeSessionList(value, result.value, result.serverId, remoteDefaultOf(result.serverId));
            }
            return { ok: true, value };
        }
        const identity = relayIdentityOf(singleRelay);
        if (identity === undefined || singleRelay.state !== 'online')
            return localEnvelope;
        try {
            const remote = await singleRelay.invoke('session', 'list', isPlainObject(args) ? args : {}, signal);
            noteRemoteSessionListCwds(remote, identity.serverId);
            prewarmScheduler?.noteSessionList(identity.serverId, remote);
            return { ok: true, value: mergeSessionList(localEnvelope.value, remote, identity.serverId, remoteDefaultOf(identity.serverId)) };
        }
        catch (error) {
            recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal');
            return localEnvelope;
        }
    }
    async function mergedModelCatalogCall(endpoint, payload, signal, peer) {
        const localEnvelope = (await chainTarget.dispatchRpc.call(raw, endpoint, payload, signal, peer));
        if (!isPlainObject(localEnvelope) || localEnvelope.ok !== true)
            return localEnvelope;
        if (pool !== undefined) {
            const entries = pool.entries().filter((entry) => entry.serverId !== undefined);
            if (entries.length === 0)
                return localEnvelope;
            const online = entries.filter((entry) => entry.client.state === 'online');
            const settled = online.length === 0
                ? []
                : await Promise.all(online.map((entry) => Promise.resolve()
                    .then(() => invokeCatalogCompat((ns, m, a, s) => entry.client.invoke(ns, m, a, s), {}, signal, entry.client.handshakeInfo?.capabilities))
                    .then(({ value }) => ({ ok: true, value, serverId: entry.serverId }), (error) => ({ ok: false, error, serverId: entry.serverId }))));
            const resultsByServer = new Map(settled.map((result) => [result.serverId, result]));
            let acc = localEnvelope.value;
            for (const entry of entries) {
                const serverId = entry.serverId;
                const identity = { serverId, serverName: entry.displayName };
                const result = resultsByServer.get(serverId);
                if (result === undefined) {
                    const cached = serverCatalogCaches.get(serverId);
                    if (cached !== undefined)
                        acc = mergeModelCatalogs(acc, cached.value, cached.identity);
                    continue;
                }
                if (!result.ok) {
                    recordFailure(endpoint, result.error instanceof RelayError ? result.error.code : 'internal');
                    const cached = serverCatalogCaches.get(serverId);
                    if (cached !== undefined)
                        acc = mergeModelCatalogs(acc, cached.value, cached.identity);
                    continue;
                }
                serverCatalogCaches.set(serverId, { identity, value: result.value });
                acc = mergeModelCatalogs(acc, result.value, identity);
            }
            for (const serverId of [...serverCatalogCaches.keys()]) {
                if (!entries.some((entry) => entry.serverId === serverId))
                    serverCatalogCaches.delete(serverId);
            }
            return { ok: true, value: acc };
        }
        const snap = relaySnapshotOf(singleRelay);
        const identity = snap?.identity;
        if (identity !== undefined && singleRelay.state === 'online') {
            try {
                const generation = catalogGeneration;
                const { value: remote } = await invokeCatalogCompat((ns, m, a, s) => singleRelay.invoke(ns, m, a, s), {}, signal, snap?.capabilities);
                rememberServerCatalog(identity, remote, generation);
                return { ok: true, value: mergeModelCatalogs(localEnvelope.value, remote, identity) };
            }
            catch (error) {
                recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal');
                return localEnvelope;
            }
        }
        if (singleRelay.state === 'unpaired' || singleRelay.state === 'revoked') {
            serverCatalogCache = undefined;
            return localEnvelope;
        }
        const cached = serverCatalogCache;
        if (cached !== undefined && (identity === undefined || identity.serverId === cached.identity.serverId)) {
            return { ok: true, value: mergeModelCatalogs(localEnvelope.value, cached.value, cached.identity) };
        }
        return localEnvelope;
    }
    /**
     * The T52 `session/selectModel` split. The merged catalog puts the
     * SERVER's groups in every dropdown as `zr~<serverId>~<group>` entries, so
     * the provider a selection carries must be routed by CONTEXT, and the
     * provider field is NOT a registered session field — this route reads it
     * explicitly, before the generic virtual-id scan (which would see only the
     * sessionId and let a virtual provider slip into the local gateway, where
     * DSH would answer a bare "provider not found"):
     *
     * - remote session (virtual sessionId) + provider of the SAME server → the
     *   provider is restored to the original group id and the call travels the
     *   normal forward path;
     * - remote session + a LOCAL (non-virtual) provider → refused: the local
     *   group does not exist on the server. The message names the server so
     *   the user knows which group heading to pick from;
     * - local session + a virtual provider → refused the mirror way: the
     *   server's models cannot run in a local session;
     * - anything crossing servers (or naming a session of another server) →
     *   undefined, so the generic path's `validate` answers the accurate
     *   `remote-mismatch` instead of this route guessing.
     *
     * KNOWN BOUNDARY: a call with NO attributable pair — no `request.sessionId`
     * at all (or a local one) paired with a virtual provider is refused, but a
     * request whose sessionId is missing entirely (the schema demands both,
     * RT lib/typert.remote-client.js:709-714 — a malformed call) falls through
     * to the LOCAL gateway with the virtual provider untouched, and the host's
     * own "provider not found"-class error answers it. This route judges only
     * pairs it can attribute; inventing refusals for unattributable shapes
     * would mean duplicating the host's argument validation.
     *
     * Verified against RT dsh-api-session-controller
     * lib/typert.remote-client.js:709-714 — `{sessionId, provider, model,
     * reasoningEffort?}`; no OTHER registered method carries a provider/model
     * pair (`session/create` is `{workspaceId?, cwd?, sessionId?,
     * agentPreset?}` at :162-167, `agentPresets/select` names a preset by id),
     * so this is the one call that needs the translation.
     */
    function serverDisplayNameOf(serverId) {
        if (pool !== undefined)
            return pool.getByServerId(serverId)?.displayName;
        if (singleGetServerId() !== serverId)
            return undefined;
        return relayIdentityOf(singleRelay)?.serverName;
    }
    function checkInsertSessionBeforeOrigin(args) {
        if (!isPlainObject(args) || !isPlainObject(args.request))
            return undefined;
        const candidates = [];
        for (const rawField of [args.request.workspaceId, args.request.sessionId, args.request.beforeSessionId]) {
            if (typeof rawField === 'string' && rawField !== '')
                candidates.push(rawField);
        }
        if (candidates.length === 0)
            return undefined;
        const anyVirtual = candidates.some((id) => isVirtual(id));
        const anyLocal = candidates.some((id) => !isVirtual(id));
        if (anyVirtual && anyLocal) {
            return { code: 'remote-mismatch', message: copy().mismatch };
        }
        return undefined;
    }
    function routeSelectAgentPreset(endpoint, args) {
        if (!isPlainObject(args))
            return undefined;
        const c = copy();
        if (endpoint === 'agentPresets/select') {
            const agentId = args.agentId;
            const agentPreset = args.agentPreset;
            if (typeof agentId !== 'string' || typeof agentPreset !== 'string')
                return undefined;
            const targetParts = fromVirtual(agentId);
            const presetParts = fromVirtual(agentPreset);
            if (targetParts === undefined && presetParts === undefined)
                return undefined;
            if (targetParts === undefined) {
                return { code: 'remote-unsupported', message: c.presetRemoteOnLocal };
            }
            const displayName = serverDisplayNameOf(targetParts.serverId);
            if (displayName === undefined)
                return undefined;
            if (presetParts === undefined) {
                return { code: 'remote-unsupported', message: c.presetPickServer(displayName) };
            }
            if (presetParts.serverId !== targetParts.serverId) {
                return { code: 'remote-mismatch', message: c.presetMismatch };
            }
            return { args: { ...args, agentPreset: presetParts.id } };
        }
        const request = args.request;
        if (!isPlainObject(request) || typeof request.agentPreset !== 'string' || request.agentPreset === '') {
            return undefined;
        }
        const targetParts = typeof request.workspaceId === 'string' ? fromVirtual(request.workspaceId) : undefined;
        const presetParts = fromVirtual(request.agentPreset);
        if (targetParts === undefined && presetParts === undefined)
            return undefined;
        if (targetParts === undefined) {
            return { code: 'remote-unsupported', message: c.presetRemoteOnLocal };
        }
        const displayName = serverDisplayNameOf(targetParts.serverId);
        if (displayName === undefined)
            return undefined;
        if (presetParts === undefined) {
            return { code: 'remote-unsupported', message: c.presetPickServer(displayName) };
        }
        if (presetParts.serverId !== targetParts.serverId) {
            return { code: 'remote-mismatch', message: c.presetMismatch };
        }
        return { args: { ...args, request: { ...request, agentPreset: presetParts.id } } };
    }
    async function mergedSessionSearchCall(endpoint, payload, args, signal, peer) {
        const localEnvelope = (await chainTarget.dispatchRpc.call(raw, endpoint, payload, signal, peer));
        if (!isPlainObject(localEnvelope) || localEnvelope.ok !== true)
            return localEnvelope;
        if (pool !== undefined) {
            const online = pool.entries().filter((entry) => entry.serverId !== undefined && entry.client.state === 'online');
            if (online.length === 0)
                return localEnvelope;
            const settled = await Promise.all(online.map((entry) => entry.client.invoke('session', 'search', isPlainObject(args) ? args : {}, signal).then((value) => ({ ok: true, value, serverId: entry.serverId }), (error) => ({ ok: false, error, serverId: entry.serverId }))));
            let acc = localEnvelope.value;
            for (const result of settled) {
                if (!result.ok) {
                    recordFailure(endpoint, result.error instanceof RelayError ? result.error.code : 'internal');
                    continue;
                }
                acc = mergeSessionSearch(acc, result.value, result.serverId);
            }
            return { ok: true, value: acc };
        }
        const identity = relayIdentityOf(singleRelay);
        if (identity === undefined || singleRelay.state !== 'online')
            return localEnvelope;
        try {
            const remote = await singleRelay.invoke('session', 'search', isPlainObject(args) ? args : {}, signal);
            return { ok: true, value: mergeSessionSearch(localEnvelope.value, remote, identity.serverId) };
        }
        catch (error) {
            recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal');
            return localEnvelope;
        }
    }
    async function mergedAgentPresetsListCall(endpoint, payload, signal, peer) {
        const localEnvelope = (await chainTarget.dispatchRpc.call(raw, endpoint, payload, signal, peer));
        if (!isPlainObject(localEnvelope) || localEnvelope.ok !== true)
            return localEnvelope;
        const lang = resolveInterceptLang(options.lang);
        if (pool !== undefined) {
            const online = pool.entries().filter((entry) => entry.serverId !== undefined && entry.client.state === 'online');
            if (online.length === 0)
                return localEnvelope;
            const settled = await Promise.all(online.map((entry) => entry.client.invoke('agentPresets', 'list', {}, signal).then((value) => ({
                ok: true,
                value,
                identity: { serverId: entry.serverId, serverName: entry.displayName },
            }), (error) => ({ ok: false, error }))));
            let acc = localEnvelope.value;
            for (const result of settled) {
                if (!result.ok) {
                    recordFailure(endpoint, result.error instanceof RelayError ? result.error.code : 'internal');
                    continue;
                }
                acc = mergeAgentPresetRosters(acc, result.value, result.identity, lang);
            }
            return { ok: true, value: acc };
        }
        const identity = relayIdentityOf(singleRelay);
        if (identity === undefined || singleRelay.state !== 'online')
            return localEnvelope;
        try {
            const remote = await singleRelay.invoke('agentPresets', 'list', {}, signal);
            return { ok: true, value: mergeAgentPresetRosters(localEnvelope.value, remote, identity, lang) };
        }
        catch (error) {
            recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal');
            return localEnvelope;
        }
    }
    async function forwardAgentPresetRead(args, signal, payload, peer) {
        const rawPreset = isPlainObject(args) ? args.agentPreset : undefined;
        const parts = typeof rawPreset === 'string' ? fromVirtual(rawPreset) : undefined;
        if (parts === undefined) {
            return chainTarget.dispatchRpc.call(raw, 'agentPresets/read', payload, signal, peer);
        }
        const verdict = validate('agentPresets/read', [parts]);
        if (!verdict.ok)
            return failEnvelope('agentPresets/read', verdict.code, verdict.message);
        try {
            const remoteArgs = { ...args, agentPreset: parts.id };
            const value = await verdict.client.invoke('agentPresets', 'read', remoteArgs, signal);
            if (!isPlainObject(value))
                return { ok: true, value };
            const rawId = typeof value.agentPreset === 'string' && value.agentPreset !== '' ? value.agentPreset : parts.id;
            const displayName = serverDisplayNameOf(verdict.serverId) ?? verdict.serverId;
            const lang = resolveInterceptLang(options.lang);
            return {
                ok: true,
                value: {
                    ...value,
                    agentPreset: toVirtual(verdict.serverId, rawId),
                    name: resolveRemotePresetName(rawId, value.name, displayName, lang),
                },
            };
        }
        catch (error) {
            const code = error instanceof RelayError ? error.code : 'internal';
            recordFailure('agentPresets/read', code);
            const message = code === 'not-shared' ? copy().closed : messageOf(error);
            return { ok: false, error: { code, message, details: error instanceof RelayError && isPlainObject(error.details) ? error.details : {} } };
        }
    }
    async function forwardEnvironmentListDirectories(namespace, args, signal, payload, peer) {
        const endpoint = `${namespace}/listDirectories`;
        const rawHandle = isPlainObject(args) ? args.handle : undefined;
        const parts = typeof rawHandle === 'string' ? fromVirtual(rawHandle) : undefined;
        if (parts === undefined) {
            return chainTarget.dispatchRpc.call(raw, endpoint, payload, signal, peer);
        }
        const verdict = validate(endpoint, [parts]);
        if (!verdict.ok)
            return failEnvelope(endpoint, verdict.code, verdict.message);
        try {
            const remoteArgs = { ...args, handle: parts.id };
            const value = await verdict.client.invoke(namespace, 'listDirectories', remoteArgs, signal);
            return { ok: true, value };
        }
        catch (error) {
            const code = error instanceof RelayError ? error.code : 'internal';
            recordFailure(endpoint, code);
            const message = code === 'not-shared' ? copy().closed : messageOf(error);
            const rawDetails = error instanceof RelayError && isPlainObject(error.details) ? error.details : {};
            const hasHandle = typeof rawDetails.handle === 'string' && rawDetails.handle !== '';
            const hasHost = typeof rawDetails.host === 'string' && rawDetails.host !== '';
            const details = hasHandle || hasHost
                ? {
                    ...rawDetails,
                    ...(hasHandle ? { handle: toVirtual(verdict.serverId, rawDetails.handle) } : {}),
                    ...(hasHost ? { host: toVirtual(verdict.serverId, rawDetails.host) } : {}),
                }
                : rawDetails;
            return { ok: false, error: { code, message, details } };
        }
    }
    function routeEnvironmentSetSelection(args) {
        if (!isPlainObject(args))
            return undefined;
        const sessionParts = typeof args.sessionId === 'string' ? fromVirtual(args.sessionId) : undefined;
        const handleParts = typeof args.handle === 'string' ? fromVirtual(args.handle) : undefined;
        if (sessionParts === undefined && handleParts === undefined)
            return undefined;
        const c = copy();
        if (sessionParts === undefined || handleParts === undefined) {
            return { code: 'remote-unsupported', message: c.unsupported };
        }
        if (handleParts.serverId !== sessionParts.serverId) {
            return { code: 'remote-mismatch', message: c.mismatch };
        }
        return { args: { ...args, handle: handleParts.id } };
    }
    function routeSelectModel(args, idField = 'sessionId') {
        if (!isPlainObject(args))
            return undefined;
        const request = args.request;
        if (!isPlainObject(request))
            return undefined;
        const sessionId = request[idField];
        const provider = request.provider;
        if (typeof sessionId !== 'string' || typeof provider !== 'string')
            return undefined;
        const sessionParts = fromVirtual(sessionId);
        const providerParts = fromVirtual(provider);
        if (sessionParts === undefined && providerParts === undefined)
            return undefined;
        const c = copy();
        if (sessionParts === undefined) {
            return { code: 'remote-unsupported', message: c.modelGroupRemote };
        }
        const displayName = (() => {
            if (pool !== undefined)
                return pool.getByServerId(sessionParts.serverId)?.displayName;
            if (singleGetServerId() !== sessionParts.serverId)
                return undefined;
            return relayIdentityOf(singleRelay)?.serverName;
        })();
        if (displayName === undefined)
            return undefined;
        if (providerParts === undefined) {
            return { code: 'remote-unsupported', message: c.modelGroupPickServer(displayName) };
        }
        if (providerParts.serverId !== sessionParts.serverId) {
            return { code: 'remote-mismatch', message: c.modelGroupMismatch };
        }
        return { args: { ...args, request: { ...request, provider: providerParts.id } } };
    }
    const unsupportedEndpoints = new WeakMap();
    const clearUnsupported = (client) => {
        unsupportedEndpoints.delete(client);
    };
    const isEndpointUnsupported = (client, endpoint) => {
        if (client.state !== 'online') {
            unsupportedEndpoints.delete(client);
            return false;
        }
        const entry = unsupportedEndpoints.get(client);
        if (entry === undefined)
            return false;
        const info = client.handshakeInfo;
        if (info?.dshVersion !== entry.dshVersion || info?.fingerprints !== entry.fingerprints) {
            unsupportedEndpoints.delete(client);
            return false;
        }
        return entry.endpoints.has(endpoint);
    };
    const markEndpointUnsupported = (client, endpoint) => {
        const info = client.handshakeInfo;
        let entry = unsupportedEndpoints.get(client);
        if (entry === undefined ||
            info?.dshVersion !== entry.dshVersion ||
            info?.fingerprints !== entry.fingerprints) {
            entry = { dshVersion: info?.dshVersion, fingerprints: info?.fingerprints, endpoints: new Set() };
            unsupportedEndpoints.set(client, entry);
        }
        entry.endpoints.add(endpoint);
    };
    const isNonOwnerPeer = (peer) => {
        if (!isPlainObject(peer))
            return false;
        const principal = peer.principal;
        if (!isPlainObject(principal))
            return false;
        return principal.kind !== 'owner';
    };
    const wrappedDispatch = function wrappedDispatch(endpoint, payload, signal, peer) {
        if (!installed || interceptBypass.getStore() === true || isNonOwnerPeer(peer)) {
            return chainTarget.dispatchRpc.call(raw, endpoint, payload, signal, peer);
        }
        counters.dispatchRpc += 1;
        if (endpoint === '$events/result')
            return forwardEventResult(payload, signal, peer);
        let args = argsOf(payload);
        if (endpoint === 'session/selectModel' || endpoint === 'subagents/selectModelByUser') {
            const idField = endpoint === 'subagents/selectModelByUser' ? 'childSessionId' : 'sessionId';
            const routed = routeSelectModel(args, idField);
            if (routed !== undefined) {
                if ('code' in routed)
                    return failEnvelope(endpoint, routed.code, routed.message);
                args = routed.args;
            }
        }
        if (endpoint === 'agentPresets/select' || endpoint === 'session/create') {
            const routed = routeSelectAgentPreset(endpoint, args);
            if (routed !== undefined) {
                if ('code' in routed)
                    return failEnvelope(endpoint, routed.code, routed.message);
                args = routed.args;
            }
        }
        if (endpoint === 'workspace/insertSessionBefore') {
            const bad = checkInsertSessionBeforeOrigin(args);
            if (bad !== undefined)
                return failEnvelope(endpoint, bad.code, bad.message);
        }
        if (endpoint === 'settings/update') {
            const found = [];
            deepScanVirtualIds(args, 10, found);
            if (found.length > 0)
                return failEnvelope('settings/update', 'remote-unsupported', copy().presetRemoteDefault);
        }
        if (endpoint === 'agentPresets/read') {
            return forwardAgentPresetRead(args, signal, payload, peer);
        }
        if (endpoint === 'environmentOption/listDirectories' || endpoint === 'execHostOption/listDirectories') {
            const namespace = endpoint === 'execHostOption/listDirectories' ? 'execHostOption' : 'environmentOption';
            return forwardEnvironmentListDirectories(namespace, args, signal, payload, peer);
        }
        if (endpoint === 'environmentOption/setSelection' || endpoint === 'execHostOption/setSelection') {
            const routed = routeEnvironmentSetSelection(args);
            if (routed !== undefined) {
                if ('code' in routed)
                    return failEnvelope(endpoint, routed.code, routed.message);
                args = routed.args;
            }
        }
        const fields = allClientFields(endpoint);
        const virtuals = collectVirtuals(fields, args);
        if (virtuals.length === 0) {
            if (endpoint === 'session/list') {
                return mergedSessionListCall(endpoint, payload, args, signal, peer);
            }
            if (endpoint === 'session/modelCatalog' || endpoint === 'models/catalog') {
                return mergedModelCatalogCall(endpoint, payload, signal, peer);
            }
            if (endpoint === 'session/search') {
                return mergedSessionSearchCall(endpoint, payload, args, signal, peer);
            }
            if (endpoint === 'agentPresets/list') {
                return mergedAgentPresetsListCall(endpoint, payload, signal, peer);
            }
            return chainTarget.dispatchRpc.call(raw, endpoint, payload, signal, peer);
        }
        return forwardInvoke(endpoint, args, virtuals, signal);
    };
    const wrappedOpen = function wrappedOpenWireStream(endpoint, payload, uplink, peer, signal, control, uplinkWindow) {
        if (!installed || interceptBypass.getStore() === true || isNonOwnerPeer(peer)) {
            return chainTarget.openWireStream.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
        }
        counters.openWireStream += 1;
        const probe = isPlainObject(payload) ? probePayloads.get(payload) : undefined;
        if (probe !== undefined)
            probe.entered = true;
        if (endpoint === '$events') {
            const open = chainTarget.openWireStream;
            return (async () => {
                const local = await open.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
                if (!isAsyncIterable(local))
                    return local;
                if (pool !== undefined) {
                    return mergedEventsStreamMulti({
                        local,
                        pool,
                        signal,
                        recordFailure,
                        log,
                        clock,
                        summarySync,
                        getRemoteDefault: remoteDefaultOf,
                        watchPool,
                        isServerTransientOffline: (sid) => transientOfflineServers.has(sid),
                        onServerSessionsRemoved: (fn) => {
                            eventRemovalSinks.add(fn);
                            return () => {
                                eventRemovalSinks.delete(fn);
                            };
                        },
                        rememberSession: rememberVirtualSessionId,
                        onSessionStatus: (sid, sessId, running) => prewarmScheduler?.noteSessionStatus(sid, sessId, running),
                    });
                }
                return mergedEventsStream({
                    local,
                    relay: singleRelay,
                    signal,
                    recordFailure,
                    log,
                    clock,
                    summarySync,
                    getRemoteDefault: remoteDefaultOf,
                    onSessionStatus: (sid, sessId, running) => prewarmScheduler?.noteSessionStatus(sid, sessId, running),
                });
            })();
        }
        const args = argsOf(payload);
        const fields = allClientFields(endpoint);
        const virtuals = collectVirtuals(fields, args);
        if (virtuals.length === 0) {
            if (endpoint === 'session/follow') {
                const address = isPlainObject(args) && isPlainObject(args.request) ? args.request.address : undefined;
                if (isPlainObject(address) &&
                    address.kind === 'session' &&
                    typeof address.sessionId === 'string' &&
                    address.sessionId !== '' &&
                    !isVirtual(address.sessionId)) {
                    lastFollowedSession = { kind: 'local' };
                }
            }
            if (endpoint === 'forgePanel/changeRequestStates' || endpoint === 'sessionStatus/follow') {
                if (probe !== undefined) {
                    return chainTarget.openWireStream.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
                }
                const open = chainTarget.openWireStream;
                const isSessionStatus = endpoint === 'sessionStatus/follow';
                return (async () => {
                    const local = await open.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
                    if (!isAsyncIterable(local))
                        return local;
                    return mergedMultiSnapshotStream({
                        namespace: isSessionStatus ? 'sessionStatus' : 'forgePanel',
                        method: isSessionStatus ? 'follow' : 'changeRequestStates',
                        endpoint,
                        createMerger: isSessionStatus ? createSessionStatusMerger : createForgeStatesMerger,
                        local,
                        ...(pool !== undefined ? { pool, watchPool } : { singleRelay }),
                        signal,
                        recordFailure,
                        log,
                        clock,
                        watchUninstall,
                        isEndpointUnsupported,
                        markEndpointUnsupported,
                        clearUnsupported,
                    });
                })();
            }
            if (endpoint === 'workspace/follow' || endpoint === 'session/control') {
                if (probe !== undefined) {
                    return chainTarget.openWireStream.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
                }
                const slash = endpoint.indexOf('/');
                const namespace = slash === -1 ? endpoint : endpoint.slice(0, slash);
                const method = slash === -1 ? '' : endpoint.slice(slash + 1);
                const open = chainTarget.openWireStream;
                return (async () => {
                    const local = await open.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
                    if (!isAsyncIterable(local))
                        return local;
                    if (pool !== undefined) {
                        return mergedGlobalStreamMulti({
                            endpoint,
                            namespace,
                            method,
                            local,
                            pool,
                            signal,
                            recordFailure,
                            log,
                            clock,
                            getCurrentSession,
                            watchCurrentSession,
                            watchUninstall,
                            summarySync,
                            createSessionInventorySlot,
                            watchPool,
                            isServerTransientOffline: (sid) => transientOfflineServers.has(sid),
                            workspaceEpochs,
                            removedWorkspaceEpochsByServer,
                            lang: options.lang,
                            onRemoteFrame: (sid, ep, frame) => {
                                if (ep === 'workspace/follow')
                                    prewarmScheduler?.noteWorkspaceFrame(sid, frame);
                                else
                                    prewarmScheduler?.noteControlFrame(sid, frame);
                            },
                        });
                    }
                    return mergedGlobalStream({
                        endpoint,
                        namespace,
                        method,
                        local,
                        relay: singleRelay,
                        signal,
                        recordFailure,
                        log,
                        clock,
                        getCurrentSession,
                        watchCurrentSession,
                        watchUninstall,
                        summarySync,
                        workspaceEpochState: epochState,
                        lang: options.lang,
                        onRemoteFrame: (sid, ep, frame) => {
                            if (ep === 'workspace/follow')
                                prewarmScheduler?.noteWorkspaceFrame(sid, frame);
                            else
                                prewarmScheduler?.noteControlFrame(sid, frame);
                        },
                        ...(createSessionInventorySlot !== undefined
                            ? { createSessionInventorySlot: () => createSessionInventorySlot(undefined) }
                            : {}),
                    });
                })();
            }
            return chainTarget.openWireStream.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
        }
        const verdict = validate(endpoint, virtuals);
        if (!verdict.ok) {
            const offlineFollowServerId = virtuals[0].serverId;
            if (verdict.code === 'remote-offline' &&
                endpoint === 'session/follow' &&
                pool !== undefined &&
                historyCache !== undefined &&
                transientOfflineServers.has(offlineFollowServerId)) {
                let offlineClone;
                let offlineAddress;
                try {
                    offlineClone = structuredClone(args);
                    const fields = allClientFields(endpoint);
                    if (fields !== undefined)
                        restoreRegisteredFields(fields, offlineClone);
                    offlineAddress =
                        isPlainObject(offlineClone) && isPlainObject(offlineClone.request)
                            ? offlineClone.request.address
                            : undefined;
                }
                catch {
                    offlineAddress = undefined;
                }
                const cached = offlineAddress !== undefined && normalizeSessionAddress(offlineAddress) !== undefined
                    ? historyCache.getSnapshot(offlineFollowServerId, offlineAddress, { promoteToVisited: true })
                    : undefined;
                if (cached !== undefined) {
                    releaseUplink(uplink);
                    const wantsAssistantStream = isPlainObject(offlineClone) && isPlainObject(offlineClone.request) && offlineClone.request.assistantStream === true;
                    const cachedSnapYield = prepareSnapshotForYield(cached.snapshot, wantsAssistantStream);
                    clearClosed(virtuals);
                    if (isPlainObject(cachedSnapYield.header)) {
                        recordRemoteSessionCwd(offlineFollowServerId, cachedSnapYield.header.id, cachedSnapYield.header.cwd);
                    }
                    const claimed = virtuals[0];
                    rememberVirtualSessionId(toVirtual(claimed.serverId, claimed.id));
                    lastFollowedSession = { kind: 'remote', serverId: claimed.serverId, sessionId: claimed.id };
                    const token = Symbol();
                    activeRemoteFollows.set(token, { serverId: claimed.serverId, sessionId: claimed.id });
                    return (async function* () {
                        try {
                            yield rewriteFrame('session/follow', cachedSnapYield, offlineFollowServerId, remoteDefaultOf(offlineFollowServerId));
                            let serve = await waitForOnline(undefined, signal, offlineFollowServerId);
                            let currentClient = undefined;
                            let reopenDelayMs = REMOTE_REOPEN_FIRST_MS;
                            while (serve === 'swapped' || (serve === 'online' && currentClient === undefined)) {
                                const next = pool.getByServerId(offlineFollowServerId)?.client;
                                if (next === undefined) {
                                    serve = await waitForOnline(undefined, signal, offlineFollowServerId);
                                    continue;
                                }
                                currentClient = next;
                                if (currentClient.state === 'online') {
                                    serve = await waitServeAgain(currentClient, signal, reopenDelayMs, offlineFollowServerId);
                                    reopenDelayMs = Math.min(reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS);
                                }
                                else {
                                    serve = await waitForOnline(currentClient, signal, offlineFollowServerId);
                                }
                            }
                            if (serve === 'aborted')
                                return;
                            if (serve !== 'online') {
                                recordFailure(endpoint, serve);
                                const c = copy();
                                throw new CodedStreamError(serve, serve === 'revoked' ? c.revoked : c.unpaired);
                            }
                        }
                        finally {
                            activeRemoteFollows.delete(token);
                        }
                    })();
                }
            }
            releaseUplink(uplink);
            throwRecorded(endpoint, verdict.code, verdict.message);
        }
        if (isRemoteWrite(endpoint) && verdict.client.state !== 'online') {
            releaseUplink(uplink);
            throwRecorded(endpoint, 'remote-offline', copy().writeOffline);
        }
        const forwardsUplink = REMOTE_UPLINK_STREAM_METHODS.has(endpoint) && isAsyncIterable(uplink);
        if (!forwardsUplink)
            releaseUplink(uplink);
        const normalizedWindow = forwardsUplink ? normalizeUplinkWindow(uplinkWindow) : undefined;
        const serverId = verdict.serverId;
        const client = verdict.client;
        const slash = endpoint.indexOf('/');
        const namespace = slash === -1 ? endpoint : endpoint.slice(0, slash);
        const method = slash === -1 ? '' : endpoint.slice(slash + 1);
        let upstream;
        let clone;
        let held;
        try {
            clone = structuredClone(args);
            const fields = allClientFields(endpoint);
            if (fields !== undefined)
                restoreRegisteredFields(fields, clone);
            const rawFollowAddress = endpoint === 'session/follow' && isPlainObject(clone) && isPlainObject(clone.request)
                ? clone.request.address
                : undefined;
            const followAddressValid = rawFollowAddress !== undefined && normalizeSessionAddress(rawFollowAddress) !== undefined;
            if (endpoint === 'session/follow' && historyCache !== undefined && followAddressValid) {
                const handoff = historyCache.takeHandoff(serverId, rawFollowAddress);
                const cached = handoff === undefined ? historyCache.getSnapshot(serverId, rawFollowAddress, { promoteToVisited: true }) : undefined;
                if (handoff !== undefined || cached !== undefined) {
                    held = followSessionSwr(client, serverId, virtuals, signal, clone, rawFollowAddress, handoff, cached);
                }
                else {
                    upstream = client.openStream(namespace, method, clone, signal);
                    held = rewriteUpstream(endpoint, client, upstream, serverId, virtuals, signal, (serving) => serving.openStream(namespace, method, clone, signal), rawFollowAddress);
                }
            }
            else {
                upstream = forwardsUplink
                    ? client.openStream(namespace, method, clone, signal, {
                        uplink: uplink,
                        ...(normalizedWindow !== undefined ? { uplinkWindow: normalizedWindow } : {}),
                    })
                    : client.openStream(namespace, method, clone, signal);
                held = rewriteUpstream(endpoint, client, upstream, serverId, virtuals, signal, (serving) => serving.openStream(namespace, method, clone, signal), followAddressValid ? rawFollowAddress : undefined);
            }
        }
        catch (error) {
            if (forwardsUplink)
                releaseUplink(uplink);
            const code = error instanceof RelayError ? error.code : 'internal';
            throwRecorded(endpoint, code, messageOf(error));
        }
        if (endpoint === 'session/follow') {
            const claimed = virtuals[0];
            rememberVirtualSessionId(toVirtual(claimed.serverId, claimed.id));
            lastFollowedSession = { kind: 'remote', serverId: claimed.serverId, sessionId: claimed.id };
            const token = Symbol();
            activeRemoteFollows.set(token, { serverId: claimed.serverId, sessionId: claimed.id });
            return (async function* () {
                try {
                    yield* held;
                }
                finally {
                    activeRemoteFollows.delete(token);
                }
            })();
        }
        return held;
    };
    gateway.openWireStream = wrappedOpen;
    gateway.dispatchRpc = wrappedDispatch;
    wrappers.openWireStream = wrappedOpen;
    wrappers.dispatchRpc = wrappedDispatch;
    log?.('intercept installed (shape notes: %s)', shape.ok ? shape.notes.join('; ') || 'none' : 'n/a');
    return {
        uninstall() {
            if (!installed)
                return;
            installed = false;
            offRememberSummary();
            remoteSessionCwds.clear();
            knownVirtualSessionsByServer.clear();
            eventRemovalSinks.clear();
            entryServerIds.clear();
            transientOfflineServers.clear();
            activeRemoteFollows.clear();
            lastFollowedSession = undefined;
            prewarmScheduler?.dispose();
            historyCache?.clearAll();
            foregroundActiveByServer.clear();
            foregroundBusyListeners.clear();
            for (const listener of [...uninstallListeners])
                listener();
            offCatalogWatch?.();
            offCatalogWatch = undefined;
            for (const unsubscribe of catalogWatched.values())
                unsubscribe();
            catalogWatched.clear();
            for (const name of ['openWireStream', 'dispatchRpc']) {
                if (gateway[name] !== wrappers[name])
                    continue;
                if (saved[name].existed)
                    gateway[name] = saved[name].value;
                else
                    delete gateway[name];
            }
        },
        diagnostics() {
            return {
                installed,
                shape,
                ...(selfCheck !== undefined ? { selfCheck } : {}),
                recentFailures: [...failures],
                incompatibleCalls: [...incompatible],
                closedSessions: [...closedSessions].map(([sessionId, reason]) => ({ sessionId, reason })),
            };
        },
        wrappedCalls() {
            return { ...counters };
        },
        noteSelfCheck(result) {
            selfCheck = result;
        },
        currentSessionChanged() {
            for (const listener of [...currentSessionListeners])
                listener();
        },
        nudgeSummarySync(ids) {
            const virtualIds = ids.filter((id) => typeof id === 'string' && id !== '' && isVirtual(id));
            if (virtualIds.length > 0)
                summarySync.noteForwardedSessionIds(virtualIds);
        },
        notePoolEvent(detail) {
            if (detail?.transientOfflineServerId !== undefined) {
                const stillLive = pool?.entries().some((entry) => entry.serverId === detail.transientOfflineServerId) === true;
                if (!stillLive)
                    transientOfflineServers.add(detail.transientOfflineServerId);
            }
            if (detail?.removedServerId !== undefined) {
                transientOfflineServers.delete(detail.removedServerId);
            }
            if (pool !== undefined) {
                for (const entry of pool.entries()) {
                    if (entry.serverId !== undefined)
                        transientOfflineServers.delete(entry.serverId);
                }
            }
            const wasPreviouslyTransient = detail?.removedServerId !== undefined &&
                pool?.entries().some((entry) => entry.serverId === detail.removedServerId) !== true &&
                ![...entryServerIds.values()].includes(detail.removedServerId);
            if (wasPreviouslyTransient && detail?.removedServerId !== undefined) {
                purgeRemovedServer(detail.removedServerId);
            }
            for (const listener of [...poolListeners])
                listener();
        },
        resolveRemoteFileScope,
        ...(historyCache !== undefined ? { historyCacheStats: () => historyCache.stats() } : {}),
    };
}
const probePayloads = new WeakMap();
/**
 * The startup behavior self-check (spike §4.1 check 4): open the one stream
 * the shape check cannot prove — that the wrap is actually REACHED — through
 * `wireStream.open('workspace/follow', …)` and demand a `baseline` first
 * frame whose `value.items` is an array (the real workspace baseline's
 * shape). The probe payload is marked in {@link probePayloads} before the
 * call and the wrapper flags that exact object, so the verdict covers both
 * faults at once: frames that are not a workspace feed, and a wire adapter
 * that routes around the wrapper. The real gateway's `openWireStream` is
 * `async` (RT dsh-api-gateway), so the adapter's `open()` returns a PROMISE
 * of the stream — the await sits inside the same timeout race as the
 * first-frame wait, so an upstream that never settles fails the check
 * instead of hanging startup.
 */
export async function behaviorSelfCheck(raw, options) {
    const gateway = raw;
    const wireStream = gateway.wireStream;
    const open = isPlainObject(wireStream) ? wireStream.open : undefined;
    if (typeof open !== 'function')
        return { ok: false, reason: 'wireStream.open disappeared before the self-check' };
    const legacyOperatorPeer = typeof gateway.operatorPeer === 'function' ? gateway.operatorPeer : undefined;
    let peer;
    try {
        peer = options?.getPeer?.();
    }
    catch (error) {
        return { ok: false, reason: `the self-check could not obtain an owner Peer: ${messageOf(error)}` };
    }
    if (peer === undefined && legacyOperatorPeer !== undefined)
        peer = legacyOperatorPeer.call(raw);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 5_000);
    let iterator;
    const payload = { args: {} };
    const entered = { entered: false };
    probePayloads.set(payload, entered);
    try {
        const timeout = new Promise((_, reject) => {
            const onAbort = () => reject(new RelayError('aborted', 'the self-check exceeded its timeout'));
            if (controller.signal.aborted)
                onAbort();
            else
                controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        const opened = await Promise.race([
            Promise.resolve(open.call(wireStream, 'workspace/follow', payload, undefined, peer, controller.signal)),
            timeout,
        ]);
        iterator = opened[Symbol.asyncIterator]();
        const first = await Promise.race([iterator.next(), timeout]);
        await iterator.return?.(undefined);
        if (first.done === true)
            return { ok: false, reason: 'the self-check stream ended without a frame' };
        const frame = first.value;
        if (!isPlainObject(frame) || frame.type !== 'baseline') {
            return { ok: false, reason: `the self-check's first frame type is ${typeof frame === 'object' && frame !== null ? String(frame.type) : typeof frame}, expected "baseline"` };
        }
        const value = isPlainObject(frame) ? frame.value : undefined;
        if (!isPlainObject(value) || !Array.isArray(value.items)) {
            return { ok: false, reason: 'the self-check baseline frame carries no value.items array' };
        }
        if (!entered.entered)
            return { ok: false, reason: 'the self-check stream bypassed the wrapper' };
        return { ok: true };
    }
    catch (error) {
        void Promise.resolve(iterator?.return?.(undefined)).catch(() => { });
        return { ok: false, reason: `the self-check stream failed: ${messageOf(error)}` };
    }
    finally {
        clearTimeout(timer);
        controller.abort();
    }
}
/**
 * Run the behavior self-check with the wiring's failure policy: ONE retry
 * after a pause (a transiently unready upstream must not cost the whole
 * interception), and only a second failure uninstalls and records. Each
 * attempt is judged on its own — the probe payload is recognized inside the
 * wrapper by identity, so streams the UI opens during the check change
 * nothing. The plugin may be disposed while a check is in flight (a row
 * reload during startup), so the handle's installed state is re-read before
 * the retry and after every attempt: an uninstalled check exits silently —
 * no further probe, no verdict, no "interception removed" warning (that
 * removal was not ours to announce, and a post-uninstall probe would run
 * against the unwrapped gateway and fail spuriously).
 */
export async function runSelfCheck(raw, options) {
    const { handle, log } = options;
    const retryDelayMs = options.retryDelayMs ?? 3_000;
    const stillInstalled = () => handle.diagnostics().installed;
    let result = await behaviorSelfCheck(raw, { getPeer: options.getPeer });
    if (!result.ok && stillInstalled()) {
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, retryDelayMs);
            if (typeof timer.unref === 'function')
                timer.unref();
        });
        if (stillInstalled())
            result = await behaviorSelfCheck(raw, { getPeer: options.getPeer });
    }
    if (!stillInstalled())
        return result;
    handle.noteSelfCheck(result);
    if (result.ok) {
        options.info?.('client intercept self-check passed; interception active');
        return result;
    }
    handle.uninstall();
    log?.('client intercept self-check failed (%s), interception removed', result.reason);
    return result;
}
//# sourceMappingURL=intercept.js.map