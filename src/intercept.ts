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

import { AsyncLocalStorage } from 'node:async_hooks'
import { RelayError, defaultClock } from './relay-client.js'
import type { RelayClient, RelayClock, RelayState } from './relay-client.js'
import type { RelayPool } from './relay-pool.js'
import { checkGatewayShape } from './intercept-shape.js'
import { initialWorkspaceFilesWireStyle } from './fetch-route-intercept.js'
import { CATALOG_V2_CAPABILITY, invokeCatalogCompat, isEndpointMissingError } from './catalog-compat.js'
import {
  buildCatalogInvalidationFrame,
  isEventId,
  isForwardableCancel,
  isForwardableWaterfall,
  isWireCatalogInvalidationEmit,
  parseForwardableSessionEmit,
} from './shared/events-forward-guard.js'
import type { GatewayShapeCheck } from './intercept-shape.js'
import { fromVirtual, isVirtual, toVirtual } from './virtual-id.js'
import type { RemotePlatform } from './client-data/remote-path.js'
import {
  collectWorkspaceDirectoryPaths,
  isDisjointRemotePath as isDisjointRemotePathInRoots,
  type WorkspaceEnvironmentLike,
  type WorkspacePathItemLike,
} from './client-data/remote-path-guard.js'
import { INVOKE_BINARY_RESULT_METHODS, extractResultAttachments, restoreInvokeBinary, type ResultAttachment } from './invoke-binary.js'
import {
  createSessionHistoryCache,
  normalizeSessionAddress,
  type PageCacheKeyParams,
  type SessionAddressInput,
  type SessionHistoryCache,
  type SessionHistoryCacheOptions,
  type SessionHistoryCacheStats,
} from './session-history-cache.js'
import {
  createSessionPrewarmScheduler,
  type SessionPrewarmOptions,
  type SessionPrewarmScheduler,
} from './session-prewarm.js'
import {
  composeMergedWorkspaceFrames,
  controlProjectionChanges,
  createControlMerger,
  createForgeStatesMerger,
  createSessionStatusMerger,
  createWorkspaceMerger,
  isUnselectedModelSelection,
  localWorkspaceLists,
  mergeAgentPresetRosters,
  mergeModelCatalogs,
  mergeSearchStreamDone,
  mergeSessionList,
  mergeSessionSearch,
  normalizeLegacySearchItem,
  parseWorkspaceEpoch,
  resolveRemotePresetName,
  rewriteRemoteProjectionValue,
  sessionSummaryAddedFrames,
  splitSearchStreamRequest,
  virtualSessionIdsInWorkspaceFrames,
  virtualizeProjectionValues,
  virtualizeSearchStreamFrame,
  virtualizeWorkspace,
} from './merge-streams.js'
export { virtualizeProjectionValues }
import type { ControlMerger, MergerAnnotation, MergerIdentity, MergerLang, RemoteWorkspaceContribution, SearchStreamDoneState, WorkspaceMerger } from './merge-streams.js'

/** The session-locating argument fields, as registered per method. Identical
 * in name and meaning to relay-access.ts's `SessionField`; a field named
 * without a dot is TOP-LEVEL. `request.workspaceId` locates a remote create
 * by its target workspace (never a share-table id on the server — the route
 * probes the workspace and auto-shares the result); top-level
 * `sessionId` / `workspaceFileScopeId` ARE session ids (terminal's retain/list
 * half and the workspace-files group). */
export type SessionField =
  | 'request.sessionId'
  | 'request.address'
  | 'request.parentSessionId'
  | 'request.childSessionId'
  | 'request.beforeSessionId'
  | 'request.workspaceId'
  | 'parentSessionId'
  | 'childSessionId'
  | 'sessionId'
  | 'workspaceFileScopeId'
  | 'agentId'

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
export const CLIENT_METHOD_FIELDS: Readonly<Record<string, readonly SessionField[]>> = {
  'session/follow': ['request.address'],
  'session/page': ['request.address'],
  'session/events': ['request.address'],
  'session/projections': ['request.sessionId'],
  'session/prompt': ['request.sessionId'],
  'session/cancel': ['request.sessionId'],
  'session/rename': ['request.sessionId'],
  'session/selectModel': ['request.sessionId'],
  'session/updateQueue': ['request.sessionId'],
  'session/resumeQueue': ['request.sessionId'],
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
  'agentPresets/label': ['agentId'],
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
  'workspace/deleteSession': ['request.sessionId'],
  'workspace/insertSessionBefore': ['request.workspaceId', 'request.sessionId'],
  'session/search': [],
  'session/searchStream': [],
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
  'worktreeUi/follow': ['sessionId'],
  'worktreeUi/revisit': ['sessionId'],
  'worktreeUi/worktreeCleanup': ['sessionId'],
  'worktreeUi/worktreeBases': ['sessionId'],
  'worktreeUi/requestWorktree': ['sessionId'],
  'worktreeUi/cancelWorktree': ['sessionId'],
  'worktreeUi/stopCreation': ['sessionId'],
  'worktreeUi/retryWorktree': ['sessionId'],
  'worktreeUi/restoreWorktree': ['sessionId'],
  'worktreeUi/continueInProject': ['sessionId'],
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
}

export const OPTIONAL_CLIENT_METHOD_FIELDS: Partial<Record<string, readonly SessionField[]>> = {
  'subagents/prompt': ['request.parentSessionId'],
  'workspace/insertSessionBefore': ['request.beforeSessionId'],
}

function allClientFields(endpoint: string): readonly SessionField[] | undefined {
  const required = CLIENT_METHOD_FIELDS[endpoint]
  if (required === undefined) return undefined
  const optional = OPTIONAL_CLIENT_METHOD_FIELDS[endpoint]
  return optional === undefined ? required : [...required, ...optional]
}

/** `dispatchRpc`'s failure shape as the UI mandates it: dsh-client-connection's
 * server-response parser (`invalid server-response failure`) and the gateway's
 * rpcErrorSchema both demand `code` AND `message` as strings AND `details` as
 * an object — a details-less refusal crashes the client's parser, so every
 * envelope WE construct carries `details: {}` (the host rpcFailure's
 * fallback). */
export type DispatchEnvelope =
  | { ok: true; value: unknown; attachments?: ResultAttachment[] }
  | { ok: false; error: { code: string; message?: string; details: Record<string, unknown> } }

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
export const REMOTE_READ_METHODS: ReadonlySet<string> = new Set([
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
  'session/events',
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
  'forgePanel/worktreeCleanup',
  'forgePanel/changeRequestStates',
  'worktreeUi/follow',
  'worktreeUi/revisit',
  'worktreeUi/worktreeBases',
  'worktreeUi/worktreeCleanup',
  'sessionStatus/follow',
  'session/search',
  'session/searchStream',
  'agentPresets/list',
  'agentPresets/read',
  'agentPresets/composed',
  'agentPresets/label',
  'environmentOption/state',
  'environmentOption/listDirectories',
  'execHostOption/state',
  'execHostOption/listDirectories',
])

export function isRemoteWrite(endpoint: string): boolean {
  return !REMOTE_READ_METHODS.has(endpoint)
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
export const REMOTE_UPLINK_STREAM_METHODS: ReadonlySet<string> = new Set(['terminal/attach'])

export type InterceptLang = MergerLang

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
    modelGroupPickServer: (displayName: string) => `请选择「${displayName} · …」分组里的模型`,
    modelGroupMismatch: '此模型分组属于其他主服务端',
    presetRemoteOnLocal: '该智能体预设属于远程服务端，无法在本机会话中使用',
    presetPickServer: (displayName: string) => `请选择「[${displayName}] …」智能体预设`,
    presetMismatch: '此智能体预设属于其他主服务端',
    presetRemoteDefault: '不能将远程智能体预设设为本机默认预设',
    workspaceCreateUnsupported: '暂不支持创建远程工作区，请在服务端本机操作',
    workspaceRenameUnsupported: '暂不支持重命名远程工作区，请在服务端本机操作',
    workspaceDeleteUnsupported: '暂不支持删除远程工作区，请在服务端本机操作',
    workspaceEditUnsupported: '暂不支持编辑远程工作区或环境目录，请在服务端本机操作',
    workspaceUnsupported: '远程工作区暂不支持此操作，请在服务端本机操作',
    desktopFileOpenUnsupported: '远程工作区的文件无法在本机打开，请先下载到本地',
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
    modelGroupPickServer: (displayName: string) => `Select a model under "${displayName} · …"`,
    modelGroupMismatch: 'This model group belongs to another server',
    presetRemoteOnLocal: 'This agent preset belongs to a remote server and cannot be used in a local session',
    presetPickServer: (displayName: string) => `Select an agent preset under "[${displayName}] …"`,
    presetMismatch: 'This agent preset belongs to another server',
    presetRemoteDefault: 'Remote agent presets cannot be set as the local default',
    workspaceCreateUnsupported: 'Creating remote workspaces is not supported yet — please manage workspaces on the host machine',
    workspaceRenameUnsupported: 'Renaming remote workspaces is not supported yet — please manage workspaces on the host machine',
    workspaceDeleteUnsupported: 'Deleting remote workspaces is not supported yet — please manage workspaces on the host machine',
    workspaceEditUnsupported: 'Editing remote workspaces or environment directories is not supported yet — please manage workspaces on the host machine',
    workspaceUnsupported: 'This action is not supported on remote workspaces yet — run it on the host machine',
    desktopFileOpenUnsupported: 'Files inside a remote workspace cannot be opened on this device — download them first',
  },
} as const

type InterceptCopy = (typeof INTERCEPT_COPY)[InterceptLang]

function remoteWorkspaceUnsupportedMessage(endpoint: string, c: InterceptCopy): string {
  switch (endpoint) {
    case 'workspace/create':
      return c.workspaceCreateUnsupported
    case 'workspace/rename':
      return c.workspaceRenameUnsupported
    case 'workspace/delete':
      return c.workspaceDeleteUnsupported
    case 'workspace/updateEnvironment':
    case 'workspace/checkResources':
      return c.workspaceEditUnsupported
    default:
      return c.workspaceUnsupported
  }
}

function resolveInterceptLang(lang: InterceptLang | (() => InterceptLang) | undefined): InterceptLang {
  const value = typeof lang === 'function' ? lang() : lang
  return value === 'en' ? 'en' : 'zh'
}

const LINK_DOWN_CODES: ReadonlySet<string> = new Set(['offline', 'server-restart'])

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
export const SESSION_STREAM_HOLD_ENDPOINTS: ReadonlySet<string> = new Set([
  'session/follow',
  'job/list',
  'job/follow',
  'session/control',
  'workspace/follow',
])

/**
 * Streams whose consumer clears state on any stream end and only reopens on a
 * local `connection/reset`. Reopen in place after a link outage so the same
 * subscription keeps receiving fresh frames without a local transport reset.
 */
const SESSION_STREAM_REOPEN_ENDPOINTS: ReadonlySet<string> = new Set([
  'worktreeUi/follow',
])

const REMOTE_REOPEN_FIRST_MS = 1_000
const REMOTE_REOPEN_MAX_MS = 30_000

function waitReopen(clock: RelayClock, waitOnline: () => Promise<void>, delayMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false
    const settle = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    const timer = clock.setTimeout(settle, delayMs)
    void waitOnline().then(() => {
      if (settled) return
      settled = true
      clock.clearTimeout(timer)
      resolve()
    })
  })
}

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

/**
 * T58/T62: the vocabulary of the current-session signal. The value travels
 * from the BROWSER — the only place the host's persisted selection
 * (localStorage `dsh.sessions.current`) is readable — through the client
 * route `current-session` into this process, because the intercept layer
 * runs in the backend Node process (it wraps the typert gateway there) and
 * cannot read the browser's storage itself (the T58 localStorage read was
 * exactly that mistake: Node's global localStorage without a
 * `--localstorage-file` never answers, so every read degraded to
 * `unavailable` and tombstones never hid).
 *
 * - `unavailable`: no usable signal has arrived yet — the conservative
 *   fallback keeps every tombstone;
 * - `none`: a readable signal says no session is open;
 * - `open`: this session's page is open (the raw id as the UI knows it — a
 *   virtual id for a remote session, a local id otherwise).
 */
export type CurrentSessionRead = { kind: 'unavailable' } | { kind: 'none' } | { kind: 'open'; sessionId: string }

const CURRENT_SESSION_POLL_MS = 1_000

/**
 * The error shape the host's stream channel forwards intact: only errors
 * with `isDSHRemoteError === true` and a string `code` keep their identity
 * across the wire (dsh-typert-protocol's remoteErrorOf) — anything else is
 * folded into `gateway/internal`. This local class reproduces that shape
 * without importing the host package.
 */
class CodedStreamError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>
  readonly isDSHRemoteError = true

  constructor(code: string, message: string) {
    super(message)
    this.name = 'RemoteError'
    this.code = code
    this.details = {}
  }
}

function releaseUplink(uplink: unknown): void {
  try {
    const source = uplink as { [Symbol.asyncIterator]?: () => { return?: () => unknown } } | undefined | null
    const iterator = source?.[Symbol.asyncIterator]?.()
    if (iterator?.return === undefined) return
    void Promise.resolve(iterator.return()).catch(() => {})
  } catch {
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
function normalizeUplinkWindow(raw: unknown): { maxBytes: number; frameOverheadBytes: number } | undefined {
  if (!isPlainObject(raw)) return undefined
  const { maxBytes, frameOverheadBytes } = raw
  if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) return undefined
  if (typeof frameOverheadBytes !== 'number' || !Number.isSafeInteger(frameOverheadBytes) || frameOverheadBytes < 0) {
    return undefined
  }
  return { maxBytes, frameOverheadBytes }
}

export interface InterceptFailureRecord {
  time: string
  endpoint: string
  code: string
}

/**
 * One INCOMPATIBLE remote call (T42): a forwarded call the SERVER refused
 * because the two DSH versions disagree about the interface — the runtime
 * symptom layer three of the version-tolerance design watches for (see
 * {@link INCOMPATIBLE_CALL_CODES} for exactly which codes qualify). Only
 * that one panel errors; the record feeds the settings page's diagnostics
 * so the mismatch is explainable. `time` is epoch milliseconds — the number
 * form the settings view's failure rows render directly.
 */
export interface IncompatibleCallRecord {
  time: number
  endpoint: string
  code: string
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
export const INCOMPATIBLE_CALL_CODES: ReadonlySet<string> = new Set([
  'gateway/arguments-invalid',
  'gateway/input-invalid',
  'gateway/invocation-unavailable',
])

const MAX_INCOMPATIBLE_CALLS = 50

export type SelfCheckResult = { ok: true } | { ok: false; reason: string }

/**
 * One remote session the SERVER is no longer serving to this device (T34,
 * refined by T34-fix): the virtual id plus the close reason ('manual' |
 * 'client' | 'idle'; anything uncertain reads 'manual'). Two sources: an
 * `unshared` error frame on a session stream that was OPEN, and a
 * session-scoped stream refused `not-shared` at open (the closure happened
 * before this page arrived — no event was ever observed, so the reason
 * degrades to manual). Drives the session page's 远程已关闭 banner and the
 * `remote-status` route's `closed` map. Cleared PER SESSION only, when a
 * call for it succeeds again (re-shared and served) — never wholesale on a
 * reconnect: a link that flapped while the server still holds the closure
 * would otherwise flash the banner away and back (T34-fix).
 */
export interface ClosedSessionRecord {
  sessionId: string
  reason: 'manual' | 'client' | 'idle'
}

export interface InterceptDiagnostics {
  installed: boolean
  shape: GatewayShapeCheck
  selfCheck?: SelfCheckResult
  recentFailures: InterceptFailureRecord[]
  incompatibleCalls: IncompatibleCallRecord[]
  closedSessions: ClosedSessionRecord[]
}

/** PB-25b: one merged global stream's share of the KNOWN-real-session
 * inventory. REPLACE semantics: each `replace` call carries that stream's
 * FULL current set (the workspace merger's sessionHome snapshot — every real
 * id the sidebar currently holds as a `zr~` id), never a delta; `dispose`
 * drops the share (the stream ended — its merger is gone, its ids may no
 * longer be in the UI's view). The wiring unions the live shares into the
 * read-only set the plugin-route rewrite consults; nothing here hands out a
 * mutable reference to merge state. */
export interface SessionInventorySlot {
  replace(ids: ReadonlySet<string>): void
  dispose(): void
}

export interface InstallInterceptOptions {
  raw: object
  relay?: RelayClient
  getServerId?: () => string | undefined
  pool?: RelayPool
  log?: (format: string, ...args: unknown[]) => void
  clock?: RelayClock
  getCurrentSession?: () => CurrentSessionRead
  createSessionInventorySlot?: (serverId?: string) => SessionInventorySlot
  lang?: InterceptLang | (() => InterceptLang) | undefined
  historyCache?: SessionHistoryCache | SessionHistoryCacheOptions | false
  prewarm?: SessionPrewarmOptions | false
  localPlatform?: RemotePlatform
  remoteCatalogWaitMs?: number
}

const REMOTE_CATALOG_WAIT_MS = 2_500

type CatalogFetchReason = 'proactive' | 'invalidation' | 'demand' | 'route'

type CatalogFetchOutcome =
  | { ok: true; value: unknown }
  | { ok: false; error: unknown; recorded?: boolean; abortedByRouteCaller?: boolean }

interface ServerCatalogSlot {
  generation: number
  cached?: { identity: MergerIdentity; value: unknown; stale?: boolean; generation: number }
  inflight?: {
    generation: number
    reason: CatalogFetchReason
    promise: Promise<CatalogFetchOutcome>
  }
}

function remoteDefaultKeyOf(remoteDefault: unknown): string | undefined {
  if (
    !isPlainObject(remoteDefault) ||
    typeof remoteDefault.provider !== 'string' ||
    remoteDefault.provider === '' ||
    typeof remoteDefault.model !== 'string' ||
    remoteDefault.model === ''
  ) {
    return undefined
  }
  const reasoningEffort = typeof remoteDefault.reasoningEffort === 'string' ? remoteDefault.reasoningEffort : ''
  return `${remoteDefault.provider}\0${remoteDefault.model}\0${reasoningEffort}`
}

function hasUnselectedModelSelectionValues(values: unknown): boolean {
  return isPlainObject(values) && isUnselectedModelSelection(values.modelSelection)
}

function hasUnselectedModelSelectionInSnapshot(frame: unknown): boolean {
  return (
    isPlainObject(frame) &&
    (frame.type === 'snapshot' || frame.type === 'snapshot-sync') &&
    isPlainObject(frame.projections) &&
    hasUnselectedModelSelectionValues(frame.projections.values)
  )
}

function hasUnselectedModelSelectionInSessionList(remoteResult: unknown): boolean {
  if (!isPlainObject(remoteResult) || !Array.isArray(remoteResult.items)) return false
  for (const item of remoteResult.items) {
    if (!isPlainObject(item)) continue
    if (isPlainObject(item.projections) && hasUnselectedModelSelectionValues(item.projections.values)) return true
    if (hasUnselectedModelSelectionValues(item.projectionValues)) return true
  }
  return false
}

function hasUnselectedModelSelectionInControlFrame(frame: unknown): boolean {
  if (!isPlainObject(frame)) return false
  if (frame.type === 'baseline') {
    const value = isPlainObject(frame.value) ? frame.value : undefined
    const projections = value !== undefined && isPlainObject(value.projections) ? value.projections : undefined
    if (projections === undefined) return false
    for (const projection of Object.values(projections)) {
      if (
        isPlainObject(projection) &&
        typeof projection.asOfSeq === 'number' &&
        Number.isSafeInteger(projection.asOfSeq) &&
        projection.asOfSeq >= 0 &&
        hasUnselectedModelSelectionValues(projection.values)
      ) {
        return true
      }
    }
    return false
  }
  if (frame.type === 'projection') {
    const changes = controlProjectionChanges(frame)
    if (changes === undefined) return false
    return changes.some((change) => change.key === 'modelSelection' && isUnselectedModelSelection(change.value))
  }
  return false
}

export interface PoolEventDetail {
  transientOfflineServerId?: string
  removedServerId?: string
}

export interface InterceptHandle {
  uninstall(): void
  diagnostics(): InterceptDiagnostics
  wrappedCalls(): { openWireStream: number; dispatchRpc: number }
  noteSelfCheck(result: SelfCheckResult): void
  /** T62: the browser just reported a new current-session value (the
   * client route's sink calls this). Every live merged global stream
   * re-judges NOW — the mergers dedupe no-change calls — instead of
   * waiting for the next frame or the 1s fallback poll. */
  currentSessionChanged(): void
  nudgeSummarySync(ids: readonly string[]): void
  notePoolEvent(detail?: PoolEventDetail): void
  /** P55-2: resolve which remote session (serverId + real sessionId) should
   * serve a path-only `/api/file?path=...` request, or `undefined` when the
   * local route should handle it. Read by the fetch-route wrap (its media
   * mount only exists while the wiring hands THIS handle's method over), so
   * a Markdown image of a remote session's reply loads from the server's
   * disk instead of 404ing on the sub-client's own. */
  resolveRemoteFileScope(path: string): { serverId: string; sessionId: string; hostId?: string } | undefined
  isDisjointRemotePath(candidatePath: string): boolean
  noteLocalSavedPath(savedPath: string): void
  virtualizeWorkspaceId(serverId: string, rawWorkspaceId: string): string
  historyCacheStats?(): SessionHistoryCacheStats
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function argsOf(payload: unknown): unknown {
  if (!isPlainObject(payload)) return undefined
  return payload.args
}

const TOP_LEVEL_FIELDS: ReadonlySet<string> = new Set([
  'agentId',
  'parentSessionId',
  'childSessionId',
  'sessionId',
  'workspaceFileScopeId',
])

const REQUEST_FIELDS: ReadonlySet<string> = new Set([
  'sessionId',
  'parentSessionId',
  'childSessionId',
  'beforeSessionId',
])

function forEachRegisteredSlot(
  fields: readonly SessionField[],
  args: unknown,
  visit: (container: Record<string, unknown>, key: string) => void,
): void {
  if (!isPlainObject(args)) return
  for (const field of fields) {
    if (TOP_LEVEL_FIELDS.has(field)) {
      visit(args, field)
      continue
    }
    const request = args.request
    if (!isPlainObject(request)) continue
    const short = field.slice('request.'.length)
    if (REQUEST_FIELDS.has(short)) {
      visit(request, short)
      continue
    }
    if (field === 'request.workspaceId') {
      visit(request, 'workspaceId')
      continue
    }
    const address = request.address
    if (!isPlainObject(address)) continue
    if (address.kind === 'session') visit(address, 'sessionId')
    else if (address.kind === 'subagent') {
      visit(address, 'childSessionId')
      if (address.parentSessionId !== undefined) visit(address, 'parentSessionId')
    }
  }
}

function deepScanVirtualIds(value: unknown, depth: number, into: VirtualParts[]): void {
  if (depth <= 0) return
  if (typeof value === 'string') {
    const parts = fromVirtual(value)
    if (parts !== undefined) into.push(parts)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) deepScanVirtualIds(item, depth - 1, into)
    return
  }
  if (isPlainObject(value)) {
    for (const item of Object.values(value)) deepScanVirtualIds(item, depth - 1, into)
  }
}

interface VirtualParts {
  serverId: string
  id: string
}

function collectVirtuals(fields: readonly SessionField[] | undefined, args: unknown): VirtualParts[] {
  if (fields === undefined) {
    const found: VirtualParts[] = []
    deepScanVirtualIds(args, 10, found)
    return found
  }
  if (fields.length === 0) return []
  const found: VirtualParts[] = []
  forEachRegisteredSlot(fields, args, (container, key) => {
    const parts = fromVirtual(container[key])
    if (parts !== undefined) found.push(parts)
  })
  return found
}

const interceptBypass = new AsyncLocalStorage<boolean>()

/**
 * Execute `fn` while bypassing {@link installIntercept} on this process's
 * `typertGateway` so server-side handlers (`relayHandler`, `admin-routes`) in
 * dual-role `peer` mode read/mutate ONLY local sessions and never re-enter
 * outbound merged streams (anti-daisy-chaining + stream-storm prevention).
 */
export function runWithoutIntercept<T>(fn: () => T): T {
  return interceptBypass.run(true, fn)
}

function wrapLocalOnlyAsyncIterable<T>(iterable: AsyncIterable<T>): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      const iterator = runWithoutIntercept(() => iterable[Symbol.asyncIterator]())
      return {
        next: (...args) => runWithoutIntercept(() => iterator.next(...args)),
        ...(typeof iterator.return === 'function'
          ? { return: (value?: unknown) => runWithoutIntercept(() => iterator.return!(value)) }
          : {}),
        ...(typeof iterator.throw === 'function'
          ? { throw: (e?: unknown) => runWithoutIntercept(() => iterator.throw!(e)) }
          : {}),
      }
    },
  }
}

function wrapMaybePromisedIterable(result: unknown): unknown {
  if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
    return (result as Promise<unknown>).then((resolved) =>
      isAsyncIterable(resolved) ? wrapLocalOnlyAsyncIterable(resolved) : resolved,
    )
  }
  return isAsyncIterable(result) ? wrapLocalOnlyAsyncIterable(result) : result
}

/**
 * Build a local-only view over `typertGateway` whose `invoke`, `stream`,
 * `wireStream.open` and `dispatchEventResult` bypass {@link installIntercept}.
 */
export function createLocalOnlyGateway<G extends object>(gateway: G): G {
  const cachedWireStream = (() => {
    const ws = (gateway as { wireStream?: unknown }).wireStream
    if (ws === null || typeof ws !== 'object') return undefined
    return new Proxy(ws as object, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (prop === 'open' && typeof value === 'function') {
          return (...args: unknown[]) => wrapMaybePromisedIterable(runWithoutIntercept(() => Reflect.apply(value, target, args)))
        }
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  })()

  return new Proxy(gateway, {
    get(target, prop, receiver) {
      if (prop === 'wireStream' && cachedWireStream !== undefined) return cachedWireStream
      const value = Reflect.get(target, prop, receiver)
      if ((prop === 'invoke' || prop === 'dispatchRpc' || prop === 'dispatchEventResult') && typeof value === 'function') {
        return (...args: unknown[]) => runWithoutIntercept(() => Reflect.apply(value, target, args))
      }
      if ((prop === 'stream' || prop === 'openWireStream') && typeof value === 'function') {
        return (...args: unknown[]) => wrapMaybePromisedIterable(runWithoutIntercept(() => Reflect.apply(value, target, args)))
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function restoreRegisteredFields(fields: readonly SessionField[], args: unknown): void {
  forEachRegisteredSlot(fields, args, (container, key) => {
    const parts = fromVirtual(container[key])
    if (parts !== undefined) {
      container[key] = key === 'workspaceId' ? parts.id.replace(/^#\d+~/, '') : parts.id
    }
  })
}

function mapStrings(value: unknown, map: (id: string) => string): unknown {
  if (!Array.isArray(value)) return value
  return value.map((item) => (typeof item === 'string' ? map(item) : item))
}

// The `dsh-session:` codec and the shared scan rule (T41a-fix2): ONE module
// serves both ends — the relay server scans these same positions
// (relay-server.ts), so where a reference can hide is decided in exactly
// one place.
import {
  SESSION_REFERENCE_URI,
  decodeSessionReferenceUri,
  encodeSessionReferenceUri,
  mapReferenceTexts,
} from './session-reference.js'

function rewriteMentionUri(mention: string, target: string): string | undefined {
  const match = /\((dsh-session:[^\s)]*)\)\s*$/.exec(mention)
  if (match === null || match[1] === undefined) return undefined
  if (decodeSessionReferenceUri(match[1]) === undefined) return undefined
  const head = mention.slice(0, match.index)
  const tail = mention.slice(match.index + match[0].length)
  return `${head}(${encodeSessionReferenceUri(target)})${tail}`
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
function restoreSessionReferences(
  args: unknown,
  namespace: string,
  method: string,
  serverId: string,
): { args: unknown; ok: boolean } {
  let ok = true
  const mapped = mapReferenceTexts(namespace, method, args, (text) => {
    const pieces: string[] = []
    let last = 0
    let changed = false
    for (const match of text.matchAll(SESSION_REFERENCE_URI)) {
      const uri = match[1] ?? match[2]
      const start = match.index ?? 0
      pieces.push(text.slice(last, start))
      const id = uri === undefined ? undefined : decodeSessionReferenceUri(uri)
      if (uri === undefined || id === undefined) {
        pieces.push(match[0])
      } else {
        const parts = fromVirtual(id)
        if (parts === undefined || parts.serverId !== serverId) {
          ok = false
          pieces.push(match[0])
        } else {
          changed = true
          const restored = uri === match[0] ? encodeSessionReferenceUri(parts.id) : `${match[0].slice(0, match[0].length - uri.length - 1)}${encodeSessionReferenceUri(parts.id)})`
          pieces.push(restored)
        }
      }
      last = start + match[0].length
    }
    if (!changed) return text
    pieces.push(text.slice(last))
    return pieces.join('')
  })
  return { args: mapped, ok }
}

function deepEqualJson(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true
  if (depth > 32 || a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i], depth + 1)) return false
    }
    return true
  }
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined)
  const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(recB, key)) return false
    if (!deepEqualJson(recA[key], recB[key], depth + 1)) return false
  }
  return true
}

function unwrapFollowSeq(record: unknown): number | undefined {
  if (!isPlainObject(record)) return undefined
  const ev = record.type === 'event' && isPlainObject(record.event) ? record.event : record
  return typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) ? ev.seq : undefined
}

function extractContiguousDelta(records: unknown[], fromCursor: number, toCursor: number): unknown[] | undefined {
  if (toCursor <= fromCursor) return undefined
  let expected = fromCursor + 1
  const out: unknown[] = []
  for (const rec of records) {
    const seq = unwrapFollowSeq(rec)
    if (seq === undefined) return undefined
    if (seq <= fromCursor) continue
    if (seq === expected && seq <= toCursor) {
      out.push(isPlainObject(rec) && rec.type === 'event' ? rec : { type: 'event', event: rec })
      expected += 1
    } else {
      return undefined
    }
  }
  return expected === toCursor + 1 ? out : undefined
}

function adjustAssistantRevision(frame: unknown, revOffset: number): unknown {
  if (revOffset === 0 || !isPlainObject(frame) || frame.type !== 'assistant-stream') return frame
  if (isPlainObject(frame.frame) && typeof frame.frame.revision === 'number') {
    return { ...frame, frame: { ...frame.frame, revision: frame.frame.revision + revOffset } }
  }
  if (typeof frame.revision === 'number') {
    return { ...frame, revision: frame.revision + revOffset }
  }
  return frame
}

function prepareSnapshotForYield(
  snap: Record<string, unknown>,
  wantsAssistantStream: boolean,
  preserveLiveAssistant = false,
): Record<string, unknown> {
  const hasAsst = 'assistantStream' in snap && snap.assistantStream !== undefined
  if (hasAsst) {
    return preserveLiveAssistant ? snap : { ...snap, assistantStream: { revision: 0 } }
  }
  if (!wantsAssistantStream) return snap
  return { ...snap, assistantStream: { revision: 0 } }
}

const FORGE_WORKTREE_DEFAULTS: ReadonlyArray<readonly [string, unknown]> = [
  ['editable', false],
  ['blocker', null],
  ['namePrefix', ''],
  ['request', null],
  ['created', null],
  ['creation', null],
  ['failure', null],
  ['missing', null],
  ['restoration', null],
  ['waiting', null],
]

export function rewriteFrame(endpoint: string, frame: unknown, serverId: string, remoteDefault?: unknown): unknown {
  const virtualize = (id: string): string => toVirtual(serverId, id)
  if (endpoint === 'forgePanel/follow') {
    if (!isPlainObject(frame) || !isPlainObject(frame.worktree)) return frame
    const wt = frame.worktree
    let patched: Record<string, unknown> | undefined
    for (const [key, fallback] of FORGE_WORKTREE_DEFAULTS) {
      if (wt[key] === undefined) {
        if (patched === undefined) patched = { ...wt }
        patched[key] = fallback
      }
    }
    return patched === undefined ? frame : { ...frame, worktree: patched }
  }
  if (endpoint === 'session/follow') {
    if (!isPlainObject(frame) || frame.type !== 'snapshot' || !isPlainObject(frame.header)) return frame
    const header: Record<string, unknown> = { ...frame.header }
    if (typeof header.id === 'string') header.id = virtualize(header.id)
    if (typeof header.parentSession === 'string') header.parentSession = virtualize(header.parentSession)
    const out: Record<string, unknown> = { ...frame, header }
    if (isPlainObject(frame.projections) && isPlainObject(frame.projections.values)) {
      const nextValues = virtualizeProjectionValues(frame.projections.values, serverId, remoteDefault)
      if (nextValues !== frame.projections.values) {
        out.projections = { ...frame.projections, values: nextValues }
      }
    }
    return out
  }
  if (endpoint === 'job/list') {
    if (!isPlainObject(frame) || frame.type !== 'rows' || !Array.isArray(frame.jobs)) return frame
    return {
      ...frame,
      jobs: frame.jobs.map((job) =>
        isPlainObject(job) && typeof job.owner === 'string' ? { ...job, owner: virtualize(job.owner) } : job,
      ),
    }
  }
  if (endpoint === 'job/follow') {
    if (!isPlainObject(frame) || !isPlainObject(frame.job) || typeof frame.job.owner !== 'string') return frame
    return { ...frame, job: { ...frame.job, owner: virtualize(frame.job.owner) } }
  }
  return frame
}

export function rewriteResult(endpoint: string, value: unknown, serverId: string, remoteDefault?: unknown): unknown {
  const virtualize = (id: string): string => toVirtual(serverId, id)
  if (endpoint === 'session/create' || endpoint === 'session/fork' || endpoint === 'sidechat/fork') {
    if (!isPlainObject(value) || typeof value.sessionId !== 'string') return value
    const agentPreset =
      endpoint === 'session/create' && typeof value.agentPreset === 'string' && value.agentPreset !== ''
        ? virtualize(value.agentPreset)
        : value.agentPreset
    return endpoint === 'session/create' && value.agentPreset !== undefined
      ? { ...value, sessionId: virtualize(value.sessionId), agentPreset }
      : { ...value, sessionId: virtualize(value.sessionId) }
  }
  if (endpoint === 'rewind/rewind') {
    if (!isPlainObject(value) || typeof value.newSessionId !== 'string' || value.newSessionId === '') return value
    return { ...value, newSessionId: virtualize(value.newSessionId) }
  }
  if (endpoint === 'agentPresets/select' || endpoint === 'agentPresets/composed') {
    return typeof value === 'string' && value !== '' ? virtualize(value) : value
  }
  if (endpoint === 'messageFeedback/list' || endpoint === 'messageFeedback/put' || endpoint === 'messageFeedback/delete') {
    if (!isPlainObject(value) || value.ok !== false || !isPlainObject(value.error)) return value
    const error = value.error
    if (typeof error.sessionId !== 'string') return value
    return { ...value, error: { ...error, sessionId: virtualize(error.sessionId) } }
  }
  if (endpoint === 'sessionFeedback/record') {
    if (!isPlainObject(value) || value.ok !== false || !isPlainObject(value.error)) return value
    const error = value.error
    if (typeof error.sessionId !== 'string') return value
    return { ...value, error: { ...error, sessionId: virtualize(error.sessionId) } }
  }
  if (endpoint === 'sessionReferenceResolver/candidates') {
    if (!Array.isArray(value)) return value
    return value.map((row) => {
      if (!isPlainObject(row) || typeof row.sessionId !== 'string') return row
      const virtual = virtualize(row.sessionId)
      let next: Record<string, unknown> = { ...row, sessionId: virtual }
      if (typeof row.mention === 'string') {
        const rewritten = rewriteMentionUri(row.mention, virtual)
        if (rewritten !== undefined) next = { ...next, mention: rewritten }
      }
      return next
    })
  }
  if (endpoint === 'workspace/pinSession' || endpoint === 'workspace/unpinSession') {
    if (!isPlainObject(value)) return value
    return { ...value, pinnedSessionIds: mapStrings(value.pinnedSessionIds, virtualize) }
  }
  if (endpoint === 'workspace/archiveSession' || endpoint === 'workspace/unarchiveSession') {
    if (!isPlainObject(value)) return value
    return { ...value, archivedSessionIds: mapStrings(value.archivedSessionIds, virtualize) }
  }
  if (endpoint === 'workspace/deleteSession') {
    if (!isPlainObject(value)) return value
    return { ...value, deletedSessionIds: mapStrings(value.deletedSessionIds, virtualize) }
  }
  if (endpoint === 'session/projections') {
    if (!isPlainObject(value) || !isPlainObject(value.values)) return value
    const nextValues = virtualizeProjectionValues(value.values, serverId, remoteDefault)
    const withKind = typeof value.kind === 'string'
      ? value
      : (typeof value.asOfSeq === 'number' ? { ...value, kind: 'sequenced' as const } : value)
    if (nextValues === value.values) {
      return withKind === value ? value : { ...withKind, values: nextValues }
    }
    return { ...withKind, values: nextValues }
  }
  if (endpoint === 'session/selectModel' || endpoint === 'subagents/selectModelByUser') {
    if (!isPlainObject(value) || !isPlainObject(value.selected) || typeof value.selected.provider !== 'string') {
      return value
    }
    return { ...value, selected: { ...value.selected, provider: virtualize(value.selected.provider) } }
  }
  if (endpoint === 'environmentOption/state' || endpoint === 'execHostOption/state') {
    if (!isPlainObject(value)) return value
    const hosts = Array.isArray(value.hosts)
      ? value.hosts.map((host) =>
          isPlainObject(host) && typeof host.handle === 'string' && host.handle !== ''
            ? { ...host, handle: virtualize(host.handle) }
            : host,
        )
      : value.hosts
    const selection =
      isPlainObject(value.selection) && typeof value.selection.host === 'string' && value.selection.host !== ''
        ? { ...value.selection, host: virtualize(value.selection.host) }
        : value.selection
    return { ...value, hosts, selection }
  }
  if (endpoint === 'environmentOption/setSelection' || endpoint === 'execHostOption/setSelection') {
    if (!isPlainObject(value) || typeof value.host !== 'string' || value.host === '') return value
    return { ...value, host: virtualize(value.host) }
  }
  return value
}

export function rewriteRemoteEventFrame(frame: unknown, serverId: string): unknown | null {
  const virtualize = (id: string): string => toVirtual(serverId, id)
  if (!isPlainObject(frame)) return null
  if (frame.type === 'ready') return null
  if (frame.type === 'emit') {
    const parsed = parseForwardableSessionEmit(frame)
    if (parsed !== null) return parsed.buildVirtualFrame(virtualize)
    if (isWireCatalogInvalidationEmit(frame)) return buildCatalogInvalidationFrame()
    return null
  }
  if (frame.type === 'waterfall') {
    if (!isForwardableWaterfall(frame)) return null
    return { ...frame, eventId: virtualize(frame.eventId), agentId: virtualize(frame.agentId) }
  }
  if (frame.type === 'cancel') {
    if (!isForwardableCancel(frame)) return null
    return { ...frame, eventId: virtualize(frame.eventId) }
  }
  return null
}

const MAX_FAILURES = 20

const MAX_CLOSED_SESSIONS = 200

function closedReasonOf(error: RelayError): ClosedSessionRecord['reason'] {
  return error.reason === 'client' || error.reason === 'idle' ? error.reason : 'manual'
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  if (value === null || typeof value !== 'object') return false
  return typeof (value as Record<PropertyKey, unknown>)[Symbol.asyncIterator] === 'function'
}

function relayIdentityOf(client: RelayClient): MergerIdentity | undefined {
  const info = client.handshakeInfo
  if (info === undefined || info.serverId === '') return undefined
  return { serverId: info.serverId, serverName: info.serverName }
}

function relaySnapshotOf(client: RelayClient): { identity: MergerIdentity; capabilities?: readonly string[] } | undefined {
  const info = client.handshakeInfo
  if (info === undefined || info.serverId === '') return undefined
  return {
    identity: { serverId: info.serverId, serverName: info.serverName },
    ...(info.capabilities !== undefined ? { capabilities: info.capabilities } : {}),
  }
}

function createFrameChannel(): {
  push: (frame: unknown) => void
  end: () => void
  fail: (error: unknown) => void
  next: () => Promise<IteratorResult<unknown>>
} {
  const items: unknown[] = []
  let waiter: { resolve: (result: IteratorResult<unknown>) => void; reject: (error: unknown) => void } | undefined
  let ended = false
  let failure: { error: unknown } | undefined
  return {
    push(frame: unknown): void {
      if (ended) return
      if (waiter !== undefined) {
        const pending = waiter
        waiter = undefined
        pending.resolve({ value: frame, done: false })
        return
      }
      items.push(frame)
    },
    end(): void {
      if (ended) return
      ended = true
      if (waiter !== undefined) {
        const pending = waiter
        waiter = undefined
        pending.resolve({ value: undefined, done: true })
      }
    },
    fail(error: unknown): void {
      if (ended) return
      ended = true
      if (waiter !== undefined) {
        const pending = waiter
        waiter = undefined
        pending.reject(error)
        return
      }
      failure = { error }
    },
    next(): Promise<IteratorResult<unknown>> {
      if (items.length > 0) return Promise.resolve({ value: items.shift() as unknown, done: false })
      if (failure !== undefined) {
        const stored = failure
        failure = undefined
        return Promise.reject(stored.error)
      }
      if (ended) return Promise.resolve({ value: undefined, done: true })
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject }
      })
    },
  }
}

interface GatewayWorkspaceEpochState {
  server: Map<string, number>
  perWorkspace: Map<string, Map<string, number>>
  perEnvironment: Map<string, Map<string, number>>
}

const workspaceEpochsByGateway = new WeakMap<object, GatewayWorkspaceEpochState>()

function getGatewayWorkspaceEpochState(raw: object): GatewayWorkspaceEpochState {
  let state = workspaceEpochsByGateway.get(raw)
  if (state === undefined) {
    state = { server: new Map(), perWorkspace: new Map(), perEnvironment: new Map() }
    workspaceEpochsByGateway.set(raw, state)
  }
  return state
}

function removedWorkspaceEpochsFor(
  perWorkspace: Map<string, Map<string, number>>,
  serverId: string,
): Map<string, number> {
  let map = perWorkspace.get(serverId)
  if (map === undefined) {
    map = new Map()
    perWorkspace.set(serverId, map)
  }
  return map
}

interface RemoteFollowLeg {
  noteFrame(frame: unknown): void
  release(): void
}

interface LocalWorkspaceSub {
  noteFrame(frame: unknown): void
  release(): void
}

interface MergedGlobalStreamDeps {
  endpoint: 'workspace/follow' | 'session/control'
  namespace: string
  method: string
  local: AsyncIterable<unknown>
  relay: RelayClient
  signal: AbortSignal | undefined
  recordFailure: (endpoint: string, code: string) => void
  log: ((format: string, ...args: unknown[]) => void) | undefined
  clock: RelayClock
  getCurrentSession: () => CurrentSessionRead
  /** Subscribe one callback to "the browser reported a new current
   * session" (T62); the merged stream re-judges immediately instead of
   * waiting for a frame or the fallback poll. Returns the disposer. */
  watchCurrentSession(fn: () => void): () => void
  watchUninstall(fn: () => void): () => void
  summarySync: SessionSummarySync
  createSessionInventorySlot?: () => SessionInventorySlot
  workspaceEpochState?: GatewayWorkspaceEpochState
  acquireRemoteLeg?: (serverId: string) => RemoteFollowLeg
  acquireLocalWorkspaceSub?: () => LocalWorkspaceSub
  onLocalFrame?: (endpoint: 'workspace/follow' | 'session/control', frame: unknown) => void
  onRemoteFrame?: (serverId: string, endpoint: 'workspace/follow' | 'session/control', frame: unknown) => void
  onRemoteServerGone?: (serverId: string) => void
  onWorkspaceRemoved?: (serverId: string, rawSessionIds: readonly string[]) => readonly string[]
  onRemoteSessionsDeleted?: (fn: (serverId: string, rawSessionIds: readonly string[]) => void) => () => void
  getRemoteDefault?: (serverId: string) => unknown
  ensureRemoteDefault?: (serverId: string, signal?: AbortSignal) => Promise<void>
  lang?: InterceptLang | (() => InterceptLang) | undefined
}

async function* mergedGlobalStream(deps: MergedGlobalStreamDeps): AsyncGenerator<unknown, void, undefined> {
  const { endpoint, namespace, method, local, relay, signal, recordFailure, log, clock } = deps
  if (signal?.aborted === true) return
  const onDiagnostic = (message: string): void => {
    log?.('client merge dropped a frame on %s: %s', endpoint, message)
  }
  const initial = relayIdentityOf(relay)
  const sessionSlot = deps.createSessionInventorySlot?.()
  const makeMerger = (identity: MergerIdentity): WorkspaceMerger | ControlMerger =>
    endpoint === 'session/control'
      ? createControlMerger({
          serverId: identity.serverId,
          serverName: identity.serverName,
          onDiagnostic,
          getRemoteDefault: deps.getRemoteDefault,
        })
      : createWorkspaceMerger({
          serverId: identity.serverId,
          serverName: identity.serverName,
          ...(deps.workspaceEpochState !== undefined && identity.serverId !== ''
            ? {
                workspaceEpoch: deps.workspaceEpochState.server.get(identity.serverId) ?? 0,
                removedWorkspaceEpochs: removedWorkspaceEpochsFor(deps.workspaceEpochState.perWorkspace, identity.serverId),
                removedEnvironmentEpochs: removedWorkspaceEpochsFor(deps.workspaceEpochState.perEnvironment, identity.serverId),
              }
            : {}),
          onDiagnostic,
          now: clock.now,
          lang: deps.lang,
          ...(sessionSlot !== undefined ? { onKnownSessions: (ids: ReadonlySet<string>) => sessionSlot.replace(ids) } : {}),
          ...(deps.onWorkspaceRemoved !== undefined
            ? { onWorkspaceRemoved: (_rawWsId: string, rawSessionIds: readonly string[]) => deps.onWorkspaceRemoved!(identity.serverId, rawSessionIds) }
            : {}),
        })
  let merger: WorkspaceMerger | ControlMerger = makeMerger({ serverId: initial?.serverId ?? '', serverName: initial?.serverName ?? '' })
  let localBaselineFrame: unknown = undefined

  const annotationOf = (state: RelayState): MergerAnnotation => {
    if (state === 'revoked') return 'revoked'
    if (state === 'unpaired') return 'unpaired'
    if (state !== 'online') return 'offline'
    const different = relay.compat?.different
    return different !== undefined && different.length > 0 ? 'mismatch' : 'none'
  }
  let currentAnnotation: MergerAnnotation = annotationOf(relay.state)
  merger.setStatus(currentAnnotation)
  const applyAnnotation = (next: MergerAnnotation): void => {
    if (next === currentAnnotation) return
    currentAnnotation = next
    merger.setStatus(next)
    for (const frame of merger.onStatusChanged()) channel.push(frame)
  }

  const channel = createFrameChannel()
  let alive = true
  let currentController: AbortController | undefined
  let currentRemoteLeg: RemoteFollowLeg | undefined
  const releaseCurrentRemoteLeg = (): void => {
    const leg = currentRemoteLeg
    if (leg === undefined) return
    currentRemoteLeg = undefined
    leg.release()
  }
  let lastLang: InterceptLang = resolveInterceptLang(deps.lang)
  const informCurrentSession = (): void => {
    const nextLang = resolveInterceptLang(deps.lang)
    if (nextLang !== lastLang) {
      lastLang = nextLang
      for (const frame of merger.onStatusChanged()) channel.push(frame)
    }
    const read = deps.getCurrentSession()
    if (read.kind === 'unavailable') return
    for (const frame of merger.setCurrentSession(read.kind === 'open' ? read.sessionId : undefined)) channel.push(frame)
  }
  const offCurrentSession = deps.watchCurrentSession(informCurrentSession)
  const offRemoteSessionsDeleted =
    deps.onRemoteSessionsDeleted?.((serverId, rawSessionIds) => {
      if (merger.serverId !== serverId) return
      for (const frame of merger.onSessionsDeleted(rawSessionIds)) channel.push(frame)
    }) ?? (() => {})
  const offUninstall = deps.watchUninstall(() => {
    try {
      const read = deps.getCurrentSession()
      merger.setCurrentSession(read.kind === 'open' ? read.sessionId : undefined)
      applyAnnotation('unpaired')
      merger.onRemoteDown()
      releaseCurrentRemoteLeg()
      currentController?.abort()
    } catch {
    } finally {
      flushWaiters()
    }
  })
  let sessionPoll: unknown = undefined
  const pollCurrentSession = (): void => {
    sessionPoll = undefined
    if (!alive) return
    if (merger.hasPendingHide) informCurrentSession()
    if (alive && merger.hasPendingHide) sessionPoll = clock.setTimeout(pollCurrentSession, CURRENT_SESSION_POLL_MS)
  }
  const ensureSessionPoll = (): void => {
    if (sessionPoll === undefined && alive && merger.hasPendingHide) {
      sessionPoll = clock.setTimeout(pollCurrentSession, CURRENT_SESSION_POLL_MS)
    }
  }
  informCurrentSession()
  let reopenNow = false
  const onlineWaiters: (() => void)[] = []
  const flushWaiters = (): void => {
    for (const wake of onlineWaiters.splice(0)) wake()
  }

  const onState = (state: RelayState): void => {
    try {
      if (state === 'unpaired' || state === 'revoked') {
        const read = deps.getCurrentSession()
        if (state === 'unpaired' && read.kind === 'unavailable') {
          merger.setCurrentSession(undefined)
        } else {
          informCurrentSession()
        }
        applyAnnotation(annotationOf(state))
        merger.onRemoteDown()
        ensureSessionPoll()
        releaseCurrentRemoteLeg()
        currentController?.abort()
        return
      }
      if (state !== 'online') {
        applyAnnotation(annotationOf(state))
        return
      }
      const next = relayIdentityOf(relay)
      if (next === undefined) return
      if (next.serverId !== merger.serverId) {
        currentAnnotation = 'none'
        if (currentController !== undefined) {
          reopenNow = true
          releaseCurrentRemoteLeg()
          currentController.abort()
        }
        return
      }
      applyAnnotation(annotationOf(state))
      if (next.serverName !== merger.serverName) {
        merger.retarget(next)
        for (const frame of merger.onServerRenamed()) channel.push(frame)
      }
    } catch (error) {
      log?.('client merge state handler failed on %s: %s', endpoint, messageOf(error))
    } finally {
      flushWaiters()
    }
  }
  let offState: () => void
  try {
    offState = relay.subscribe(onState)
  } catch (error) {
    log?.('client merge on %s degraded to local-only: %s', endpoint, messageOf(error))
    sessionSlot?.dispose()
    yield* localOnly(local)
    return
  }

  let localSub: LocalWorkspaceSub | undefined
  const onExternalAbort = (): void => {
    alive = false
    localSub?.release()
    releaseCurrentRemoteLeg()
    currentController?.abort()
    flushWaiters()
    channel.end()
  }
  localSub = deps.acquireLocalWorkspaceSub?.()
  if (signal !== undefined) signal.addEventListener('abort', onExternalAbort)

  const waitOnline = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      onlineWaiters.push(resolve)
    })
  }

  const localIterator = local[Symbol.asyncIterator]()
  const noteForwardedSessions = (frames: readonly unknown[]): void => {
    if (endpoint !== 'workspace/follow') return
    const ids = virtualSessionIdsInWorkspaceFrames(frames)
    if (ids.length > 0) deps.summarySync.noteForwardedSessionIds(ids)
  }
  const pumpLocal = async (): Promise<void> => {
    try {
      while (alive) {
        const result = await localIterator.next()
        if (result.done === true) break
        if (!alive) break
        informCurrentSession()
        if (isPlainObject(result.value) && (result.value.type === 'baseline' || result.value.type === 'replace')) {
          localBaselineFrame = result.value
        }
        localSub?.noteFrame(result.value)
        deps.onLocalFrame?.(endpoint, result.value)
        const out = merger.onLocal(result.value)
        for (const frame of out) channel.push(frame)
        noteForwardedSessions(out)
        ensureSessionPoll()
      }
    } catch (error) {
      if (alive) channel.fail(error)
      return
    }
    if (!alive) return
    alive = false
    localSub?.release()
    releaseCurrentRemoteLeg()
    currentController?.abort()
    flushWaiters()
    channel.end()
  }

  const pumpRemote = async (): Promise<void> => {
    let reopenDelayMs = REMOTE_REOPEN_FIRST_MS
    try {
      while (alive) {
        const identity = relayIdentityOf(relay)
        if (identity === undefined || relay.state !== 'online') {
          await waitOnline()
          continue
        }
        if (identity.serverId !== merger.serverId) {
          const prevServerId = merger.serverId
          const gone = merger.onRemoteGone()
          if (endpoint === 'workspace/follow' && prevServerId !== '') {
            deps.onRemoteServerGone?.(prevServerId)
          }
          const removes = gone.filter((frame) => isPlainObject(frame) && frame.type === 'remove')
          const envRemovals = gone.filter((frame) => isPlainObject(frame) && frame.type === 'environmentRemoved')
          if (endpoint === 'workspace/follow' && prevServerId !== '' && (removes.length > 0 || envRemovals.length > 0) && deps.workspaceEpochState !== undefined) {
            deps.workspaceEpochState.server.set(prevServerId, (deps.workspaceEpochState.server.get(prevServerId) ?? 0) + 1)
          }
          for (const frame of gone) channel.push(frame)
          merger = makeMerger(identity)
          if (localBaselineFrame !== undefined) {
            for (const out of merger.onLocal(localBaselineFrame)) void out
          }
          currentAnnotation = annotationOf(relay.state)
          merger.setStatus(currentAnnotation)
        }
        const controller = new AbortController()
        currentController = controller
        let attemptLeg: RemoteFollowLeg | undefined
        try {
          const stream = relay.openStream(namespace, method, {}, controller.signal)
          let served = false
          for await (const frame of stream) {
            if (!alive || controller.signal.aborted) break
            if (!served) {
              served = true
              reopenDelayMs = REMOTE_REOPEN_FIRST_MS
              if (deps.acquireRemoteLeg !== undefined) {
                attemptLeg = deps.acquireRemoteLeg(identity.serverId)
                currentRemoteLeg = attemptLeg
              }
            }
            if (
              endpoint === 'session/control' &&
              hasUnselectedModelSelectionInControlFrame(frame)
            ) {
              await deps.ensureRemoteDefault?.(identity.serverId, controller.signal)
              if (!alive || controller.signal.aborted) break
            }
            informCurrentSession()
            attemptLeg?.noteFrame(frame)
            deps.onRemoteFrame?.(identity.serverId, endpoint, frame)
            const out = merger.onRemote(frame)
            for (const outFrame of out) channel.push(outFrame)
            noteForwardedSessions(out)
            ensureSessionPoll()
          }
        } catch (error) {
          if (alive && !controller.signal.aborted && signal?.aborted !== true) {
            recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
          }
        } finally {
          if (currentController === controller) currentController = undefined
          if (attemptLeg !== undefined) {
            if (currentRemoteLeg === attemptLeg) currentRemoteLeg = undefined
            attemptLeg.release()
          }
        }
        if (!alive) return
        merger.onRemoteDown()
        if (reopenNow) {
          reopenNow = false
          continue
        }
        if (relay.state === 'online') {
          await waitReopen(clock, waitOnline, reopenDelayMs)
          reopenDelayMs = Math.min(reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS)
          continue
        }
        await waitOnline()
      }
    } catch (error) {
      if (alive) onDiagnostic(`remote leg stopped: ${messageOf(error)}`)
    }
  }

  void pumpLocal()
  void pumpRemote().catch(() => {})
  try {
    while (true) {
      const result = await channel.next()
      if (result.done === true) break
      yield result.value
    }
  } finally {
    alive = false
    localSub?.release()
    if (sessionPoll !== undefined) clock.clearTimeout(sessionPoll)
    offCurrentSession()
    offRemoteSessionsDeleted()
    offUninstall()
    offState()
    if (signal !== undefined) signal.removeEventListener('abort', onExternalAbort)
    releaseCurrentRemoteLeg()
    currentController?.abort()
    flushWaiters()
    sessionSlot?.dispose()
    void Promise.resolve(localIterator.return?.(undefined)).catch(() => {})
  }
}

async function* localOnly(local: AsyncIterable<unknown>): AsyncGenerator<unknown, void, undefined> {
  for await (const frame of local) yield frame
}

/**
 * T63: the shared summary-sync hub between the merged streams. The sidebar
 * renders a session row only when the UI's `sessions.list` snapshot holds a
 * summary for it (RT dsh-client-ui-workspace orderByRecency drops a member
 * with `summaries[id] === void 0`, groupByWorkspace skips
 * `list.byId[id] === undefined`), and that snapshot is written only by the
 * `session/list` pull — which runs once per page load, when the relay may
 * still be offline — and by the `api-session/added` event. The events leg
 * consumes the sync (fetches the server list and synthesizes one
 * `api-session/added` emit per row); the workspace route produces the
 * mid-page nudges (a forwarded frame carrying a session id no sync has
 * announced yet).
 *
 * T65: the hub is pure broadcast. The announced/asked bookkeeping lives in
 * EACH merged `$events` stream (a new page's stream starts with empty sets,
 * so its first online sync is never skipped by the previous page's
 * knowledge), and a forwarded batch reaches EVERY live stream — a page
 * refresh's old and new generations each judge for themselves.
 */
export interface SessionSummarySync {
  noteForwardedSessionIds(ids: readonly string[]): void
  onForwardedSessionIds(fn: (ids: readonly string[]) => void): () => void
  consumePendingRequest(): readonly string[]
}

function createSessionSummarySync(): SessionSummarySync {
  const MAX_PENDING_IDS = 512
  const listeners = new Set<(ids: readonly string[]) => void>()
  const pending = new Set<string>()
  return {
    noteForwardedSessionIds(ids: readonly string[]): void {
      for (const id of ids) {
        pending.delete(id)
        if (pending.size >= MAX_PENDING_IDS) {
          const oldest = pending.keys().next()
          if (oldest.done !== true) pending.delete(oldest.value)
        }
        pending.add(id)
      }
      for (const listener of [...listeners]) listener(ids)
    },
    onForwardedSessionIds(fn: (ids: readonly string[]) => void): () => void {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    consumePendingRequest(): readonly string[] {
      const was = [...pending]
      pending.clear()
      return was
    },
  }
}

interface MergedEventsStreamDeps {
  local: AsyncIterable<unknown>
  relay: RelayClient
  signal: AbortSignal | undefined
  recordFailure: (endpoint: string, code: string) => void
  log: ((format: string, ...args: unknown[]) => void) | undefined
  clock: RelayClock
  summarySync: SessionSummarySync
  getRemoteDefault: (serverId: string) => unknown
  ensureRemoteDefault?: (serverId: string, signal?: AbortSignal) => Promise<void>
  onRemoteCatalogInvalidated?: (serverId: string) => void
  onWorkspaceSessionsRemoved?: (fn: (serverId: string, virtualIds: readonly string[]) => void) => () => void
  getPurgeSeq?: () => number
  getServerInvalidationEpoch?: (serverId: string) => number
  isPurgedSince?: (serverId: string, rawSessionId: string, seqAtStart: number) => boolean
  filterSessionList?: (remoteResult: unknown, serverId: string, seqAtStart: number) => unknown
  onSessionStatus?: (serverId: string, sessionId: string, running: boolean) => void
  onLocalEvent?: (frame: unknown) => void
}

async function* mergedEventsStream(deps: MergedEventsStreamDeps): AsyncGenerator<unknown, void, undefined> {
  const { local, relay, signal, recordFailure, log, clock } = deps
  if (signal?.aborted === true) return
  const channel = createFrameChannel()
  let alive = true
  let currentController: AbortController | undefined
  let legServerId: string | undefined
  let shownEvents = new Set<string>()
  let localOpened = false
  let refreshKey: string | undefined
  let deferredRefresh = false
  let stateSeen: RelayState | undefined
  const pushRefresh = (): void => {
    if (!localOpened) {
      deferredRefresh = true
      return
    }
    channel.push(buildCatalogInvalidationFrame())
  }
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
  let deferredSummarySync = false
  const deferredIds = new Set<string>()
  let summarySyncInFlight = false
  const announced = new Set<string>()
  const askAttempts = new Map<string, number>()
  const askedForGood = new Set<string>()
  const retryAt = new Map<string, number>()
  const pendingOfflineIds = new Set<string>()
  const pendingRemovedIds = new Set<string>()
  const MAX_ASK_ATTEMPTS = 3
  const ASK_RETRY_FIRST_MS = 2_000
  const ASK_RETRY_SECOND_MS = 10_000
  let retryTimer: unknown = undefined
  let retryTimerAt: number | undefined = undefined
  let midFlightBatches: string[] = []
  let pendingFullRefresh = false
  let askingNow: string[] = []
  const latestLiveStatus = new Map<string, boolean>()
  const scheduleRetry = (): void => {
    if (!alive || retryAt.size === 0) {
      if (retryTimer !== undefined) {
        clock.clearTimeout(retryTimer)
        retryTimer = undefined
        retryTimerAt = undefined
      }
      return
    }
    const earliest = Math.min(...retryAt.values())
    if (retryTimer !== undefined && retryTimerAt === earliest) return
    if (retryTimer !== undefined) {
      clock.clearTimeout(retryTimer)
      retryTimer = undefined
      retryTimerAt = undefined
    }
    retryTimerAt = earliest
    retryTimer = clock.setTimeout(() => {
      retryTimer = undefined
      retryTimerAt = undefined
      if (!alive) return
      const nowMs = clock.now()
      const due: string[] = []
      for (const [id, at] of retryAt) {
        if (at <= nowMs) {
          retryAt.delete(id)
          due.push(id)
        }
      }
      if (due.length > 0) runSummarySync(due)
      scheduleRetry()
    }, Math.max(0, earliest - clock.now()))
  }
  const runSummarySync = (triggerIds: readonly string[] = [], fullRefresh = triggerIds.length === 0): void => {
    if (!alive) return
    if (!localOpened) {
      deferredSummarySync = true
      for (const id of triggerIds) deferredIds.add(id)
      if (fullRefresh) pendingFullRefresh = true
      return
    }
    if (summarySyncInFlight) {
      midFlightBatches.push(...triggerIds)
      if (fullRefresh) pendingFullRefresh = true
      return
    }
    const identity = relayIdentityOf(relay)
    if (identity === undefined || relay.state !== 'online') {
      for (const id of triggerIds) {
        if (!announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
      }
      return
    }
    summarySyncInFlight = true
    const seqAtStart = deps.getPurgeSeq?.() ?? 0
    const serverEpochAtStart = deps.getServerInvalidationEpoch?.(identity.serverId) ?? 0
    const isServerInvalidated = (): boolean =>
      (deps.getServerInvalidationEpoch?.(identity.serverId) ?? 0) !== serverEpochAtStart
    const isVirtualPurged = (virtualId: string): boolean => {
      const parts = fromVirtual(virtualId)
      return parts !== undefined && deps.isPurgedSince?.(parts.serverId, parts.id, seqAtStart) === true
    }
    askingNow = [...new Set(triggerIds)]
    for (const id of askingNow) askAttempts.set(id, (askAttempts.get(id) ?? 0) + 1)
    void relay.invoke('session', 'list', { _request: {} }, undefined).then(
      async (value) => {
        if (alive && !isServerInvalidated()) {
          const preview =
            deps.filterSessionList !== undefined
              ? deps.filterSessionList(value, identity.serverId, seqAtStart)
              : value
          if (hasUnselectedModelSelectionInSessionList(preview)) {
            await deps.ensureRemoteDefault?.(identity.serverId, signal)
          }
        }
        summarySyncInFlight = false
        if (!alive) return
        const round = askingNow
        askingNow = []
        if (!isServerInvalidated()) {
          const filteredValue =
            deps.filterSessionList !== undefined
              ? deps.filterSessionList(value, identity.serverId, seqAtStart)
              : value
          const frames = sessionSummaryAddedFrames(filteredValue, identity.serverId, deps.getRemoteDefault(identity.serverId))
          const returned = new Set<string>()
          for (const frame of frames) {
            const row = (frame as { args: unknown[] }).args[0]
            const rowId = isPlainObject(row) && typeof row.sessionId === 'string' ? row.sessionId : undefined
            if (rowId === undefined) continue
            if (isVirtualPurged(rowId)) continue
            returned.add(rowId)
            retryAt.delete(rowId)
            pendingOfflineIds.delete(rowId)
            if (announced.has(rowId)) continue
            announced.add(rowId)
            channel.push(frame)
            const liveRunning = latestLiveStatus.get(rowId)
            if (liveRunning !== undefined && liveRunning !== (isPlainObject(row) && row.running === true)) {
              channel.push({ type: 'emit', event: 'api-session/status', args: [rowId, liveRunning] })
            }
          }
          for (const id of round) {
            if (isVirtualPurged(id)) {
              retryAt.delete(id)
              pendingOfflineIds.delete(id)
              continue
            }
            if (returned.has(id)) {
              retryAt.delete(id)
              pendingOfflineIds.delete(id)
              continue
            }
            const attempts = askAttempts.get(id) ?? 0
            if (attempts >= MAX_ASK_ATTEMPTS) {
              askedForGood.add(id)
              pendingOfflineIds.delete(id)
            } else {
              retryAt.set(id, clock.now() + (attempts <= 1 ? ASK_RETRY_FIRST_MS : ASK_RETRY_SECOND_MS))
            }
          }
          scheduleRetry()
        }
        const queued = midFlightBatches
        midFlightBatches = []
        const needsFull = pendingFullRefresh
        pendingFullRefresh = false
        if (queued.length > 0 || needsFull) runSummarySync(queued, needsFull)
      },
      (error: unknown) => {
        summarySyncInFlight = false
        const round = askingNow
        askingNow = []
        const queued = midFlightBatches
        midFlightBatches = []
        const needsFull = pendingFullRefresh
        pendingFullRefresh = false
        if (isServerInvalidated()) {
          if (alive && (queued.length > 0 || needsFull)) runSummarySync(queued, needsFull)
          return
        }
        recordFailure('session/list', error instanceof RelayError ? error.code : 'internal')
        if (!alive) return
        if (relay.state !== 'online') {
          for (const id of round) {
            if (!isVirtualPurged(id) && !announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
          }
          for (const id of queued) {
            if (!announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
          }
          return
        }
        for (const id of round) {
          if (isVirtualPurged(id)) {
            retryAt.delete(id)
            pendingOfflineIds.delete(id)
            continue
          }
          if (announced.has(id)) {
            retryAt.delete(id)
            pendingOfflineIds.delete(id)
            continue
          }
          const attempts = askAttempts.get(id) ?? 0
          if (attempts >= MAX_ASK_ATTEMPTS) {
            askedForGood.add(id)
            pendingOfflineIds.delete(id)
          } else {
            retryAt.set(id, clock.now() + (attempts <= 1 ? ASK_RETRY_FIRST_MS : ASK_RETRY_SECOND_MS))
          }
        }
        scheduleRetry()
        const nextQueued = queued.filter((id) => !announced.has(id) && !askedForGood.has(id) && !retryAt.has(id))
        if (nextQueued.length > 0 || needsFull) runSummarySync(nextQueued, needsFull)
      },
    )
  }
  const handleForwardedBatch = (ids: readonly string[]): void => {
    if (!ids.some((id) => !announced.has(id) && !askedForGood.has(id) && !retryAt.has(id))) return
    runSummarySync(ids)
  }
  let statusSeq = 0
  const liveStatusSeq = new Map<string, number>()
  let statusSyncInFlight = false
  let pendingStatusSync = false
  let deferredStatusSync = false
  const runStatusSync = (): void => {
    if (!alive) return
    if (!localOpened) {
      deferredStatusSync = true
      return
    }
    if (statusSyncInFlight) {
      pendingStatusSync = true
      return
    }
    const identity = relayIdentityOf(relay)
    if (identity === undefined || relay.state !== 'online') return
    statusSyncInFlight = true
    liveStatusSeq.clear()
    const seqAtStart = deps.getPurgeSeq?.() ?? 0
    const serverEpochAtStart = deps.getServerInvalidationEpoch?.(identity.serverId) ?? 0
    const startSeq = ++statusSeq
    void relay.invoke('session', 'list', { _request: {} }, undefined).then(
      (value) => {
        statusSyncInFlight = false
        if (!alive) return
        if ((deps.getServerInvalidationEpoch?.(identity.serverId) ?? 0) !== serverEpochAtStart) {
          if (pendingStatusSync) {
            pendingStatusSync = false
            runStatusSync()
          }
          return
        }
        const filteredValue =
          deps.filterSessionList !== undefined
            ? deps.filterSessionList(value, identity.serverId, seqAtStart)
            : value
        const rows = isPlainObject(filteredValue) && Array.isArray(filteredValue.items) ? filteredValue.items : []
        for (const row of rows) {
          if (!isPlainObject(row) || typeof row.sessionId !== 'string' || row.sessionId === '') continue
          if (deps.isPurgedSince?.(identity.serverId, row.sessionId, seqAtStart) === true) continue
          if ((liveStatusSeq.get(row.sessionId) ?? 0) > startSeq) continue
          channel.push({
            type: 'emit',
            event: 'api-session/status',
            args: [toVirtual(identity.serverId, row.sessionId), row.running === true],
          })
        }
        if (pendingStatusSync) {
          pendingStatusSync = false
          runStatusSync()
        }
      },
      (error: unknown) => {
        statusSyncInFlight = false
        if (!alive) return
        recordFailure('session/list', error instanceof RelayError ? error.code : 'internal')
        if (pendingStatusSync) {
          pendingStatusSync = false
          runStatusSync()
        }
      },
    )
  }
  const noteOnlineIdentity = (identity: MergerIdentity, firstOnline: boolean): void => {
    const key = `${identity.serverId}\u0000${identity.serverName}`
    if (!firstOnline && key === refreshKey) return
    refreshKey = key
    pushRefresh()
    let carryIds: string[] = []
    if (firstOnline) {
      carryIds = [...new Set([...retryAt.keys(), ...pendingOfflineIds, ...askAttempts.keys()])].filter(
        (id) => fromVirtual(id)?.serverId === identity.serverId && !announced.has(id) && !askedForGood.has(id),
      )
      askedForGood.clear()
      askAttempts.clear()
      retryAt.clear()
      pendingOfflineIds.clear()
      latestLiveStatus.clear()
      scheduleRetry()
      runStatusSync()
    }
    runSummarySync(carryIds, true)
  }
  const onlineWaiters: (() => void)[] = []
  const flushWaiters = (): void => {
    for (const wake of onlineWaiters.splice(0)) wake()
  }

  const onState = (state: RelayState): void => {
    const firstOnline = state === 'online' && stateSeen !== 'online'
    stateSeen = state
    try {
      if (state === 'unpaired' || state === 'revoked') {
        currentController?.abort()
        refreshKey = undefined
        return
      }
      if (state !== 'online') {
        refreshKey = undefined
        return
      }
      const next = relayIdentityOf(relay)
      if (next === undefined) return
      if (next.serverId !== legServerId) currentController?.abort()
      noteOnlineIdentity(next, firstOnline)
    } catch (error) {
      log?.('client events merge state handler failed: %s', messageOf(error))
    } finally {
      flushWaiters()
    }
  }
  let offState: () => void
  try {
    offState = relay.subscribe(onState)
  } catch (error) {
    log?.('client events merge degraded to local-only: %s', messageOf(error))
    yield* localOnly(local)
    return
  }

  const onExternalAbort = (): void => {
    alive = false
    currentController?.abort()
    flushWaiters()
    channel.end()
  }
  if (signal !== undefined) signal.addEventListener('abort', onExternalAbort)
  const offSyncRequest = deps.summarySync.onForwardedSessionIds(handleForwardedBatch)
  const offWorkspaceSessionsRemoved = deps.onWorkspaceSessionsRemoved?.((serverId, ids) => {
    if (legServerId !== undefined && legServerId !== serverId) return
    const toRemove = new Set<string>()
    for (const id of ids) {
      if (fromVirtual(id)?.serverId === serverId) toRemove.add(id)
    }
    if (toRemove.size === 0) return
    for (const id of toRemove) {
      announced.delete(id)
      askAttempts.delete(id)
      askedForGood.delete(id)
      retryAt.delete(id)
      pendingOfflineIds.delete(id)
      deferredIds.delete(id)
      latestLiveStatus.delete(id)
    }
    midFlightBatches = midFlightBatches.filter((id) => !toRemove.has(id))
    askingNow = askingNow.filter((id) => !toRemove.has(id))
    scheduleRetry()
    if (!localOpened) {
      for (const id of toRemove) pendingRemovedIds.add(id)
      return
    }
    for (const id of toRemove) {
      channel.push({ type: 'emit', event: 'api-session/removed', args: [id] })
    }
  }) ?? (() => {})

  const waitOnline = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      onlineWaiters.push(resolve)
    })
  }

  const localIterator = local[Symbol.asyncIterator]()
  const pumpLocal = async (): Promise<void> => {
    try {
      while (alive) {
        const result = await localIterator.next()
        if (result.done === true) break
        deps.onLocalEvent?.(result.value)
        channel.push(result.value)
        if (!localOpened) {
          localOpened = true
          if (pendingRemovedIds.size > 0) {
            for (const id of pendingRemovedIds) {
              channel.push({ type: 'emit', event: 'api-session/removed', args: [id] })
            }
            pendingRemovedIds.clear()
          }
          if (deferredRefresh) {
            deferredRefresh = false
            channel.push(buildCatalogInvalidationFrame())
          }
          const pendingBatch = deps.summarySync.consumePendingRequest()
          const deferredBatch = [...deferredIds]
          deferredIds.clear()
          const initialIds = [...new Set([...pendingBatch, ...deferredBatch])]
          const needsFull = pendingFullRefresh
          pendingFullRefresh = false
          if (deferredSummarySync || initialIds.length > 0 || needsFull) {
            deferredSummarySync = false
            runSummarySync(initialIds, needsFull || initialIds.length === 0)
          }
          if (deferredStatusSync) {
            deferredStatusSync = false
            runStatusSync()
          }
        }
      }
    } catch (error) {
      if (alive) channel.fail(error)
      return
    }
    if (!alive) return
    alive = false
    currentController?.abort()
    flushWaiters()
    channel.end()
  }

  const pumpRemote = async (): Promise<void> => {
    let reopenDelayMs = REMOTE_REOPEN_FIRST_MS
    try {
      while (alive) {
        const identity = relayIdentityOf(relay)
        if (identity === undefined || relay.state !== 'online') {
          await waitOnline()
          continue
        }
        legServerId = identity.serverId
        const controller = new AbortController()
        currentController = controller
        try {
          const stream = relay.openStream('$zr', 'events', {}, controller.signal)
          let served = false
          for await (const frame of stream) {
            if (!alive || controller.signal.aborted) break
            if (!served) {
              served = true
              reopenDelayMs = REMOTE_REOPEN_FIRST_MS
            }
            const rewritten = rewriteRemoteEventFrame(frame, identity.serverId)
            if (rewritten === null) continue
            if (isPlainObject(rewritten) && isWireCatalogInvalidationEmit(rewritten)) {
              deps.onRemoteCatalogInvalidated?.(identity.serverId)
              pushRefresh()
              continue
            }
            if (
              isPlainObject(rewritten) &&
              rewritten.type === 'emit' &&
              rewritten.event === 'api-session/removed' &&
              Array.isArray(rewritten.args) &&
              typeof rewritten.args[0] === 'string'
            ) {
              const removedVirtualId = rewritten.args[0]
              announced.delete(removedVirtualId)
              askAttempts.delete(removedVirtualId)
              askedForGood.delete(removedVirtualId)
              retryAt.delete(removedVirtualId)
              pendingOfflineIds.delete(removedVirtualId)
              deferredIds.delete(removedVirtualId)
              latestLiveStatus.delete(removedVirtualId)
              midFlightBatches = midFlightBatches.filter((id) => id !== removedVirtualId)
              askingNow = askingNow.filter((id) => id !== removedVirtualId)
            }
            if (isPlainObject(frame) && frame.type === 'emit' && frame.event === 'api-session/status') {
              const rowId = Array.isArray(frame.args) ? frame.args[0] : undefined
              const rawRunning = Array.isArray(frame.args) ? frame.args[1] : undefined
              if (typeof rowId === 'string' && rowId !== '') {
                liveStatusSeq.set(rowId, ++statusSeq)
                if (typeof rawRunning === 'boolean') deps.onSessionStatus?.(identity.serverId, rowId, rawRunning)
              }
              const args = isPlainObject(rewritten) && Array.isArray(rewritten.args) ? rewritten.args : undefined
              const virtualId = args?.[0]
              const running = args?.[1]
              if (typeof virtualId === 'string' && typeof running === 'boolean') {
                latestLiveStatus.set(virtualId, running)
                if (!announced.has(virtualId)) handleForwardedBatch([virtualId])
              }
            }
            const eventId =
              isPlainObject(rewritten) && typeof rewritten.eventId === 'string' ? rewritten.eventId : undefined
            if (eventId !== undefined) {
              if (isPlainObject(frame) && frame.type === 'waterfall') {
                if (shownEvents.has(eventId)) continue
                shownEvents.add(eventId)
              } else if (isPlainObject(frame) && frame.type === 'cancel') {
                shownEvents.delete(eventId)
              }
            }
            channel.push(rewritten)
          }
        } catch (error) {
          if (alive && !controller.signal.aborted && signal?.aborted !== true) {
            recordFailure('$zr/events', error instanceof RelayError ? error.code : 'internal')
          }
        } finally {
          if (currentController === controller) currentController = undefined
        }
        for (const eventId of shownEvents) channel.push({ type: 'cancel', eventId })
        shownEvents = new Set()
        if (!alive) return
        const next = relayIdentityOf(relay)
        if (next !== undefined && next.serverId !== legServerId) continue
        if (relay.state === 'online') {
          await waitReopen(clock, waitOnline, reopenDelayMs)
          reopenDelayMs = Math.min(reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS)
          continue
        }
        await waitOnline()
      }
    } catch (error) {
      if (alive) log?.('client events remote leg stopped: %s', messageOf(error))
    }
  }

  void pumpLocal()
  void pumpRemote().catch(() => {})
  try {
    while (true) {
      const result = await channel.next()
      if (result.done === true) break
      yield result.value
    }
  } finally {
    alive = false
    if (retryTimer !== undefined) {
      clock.clearTimeout(retryTimer)
      retryTimer = undefined
      retryTimerAt = undefined
    }
    offState()
    offSyncRequest()
    offWorkspaceSessionsRemoved()
    if (signal !== undefined) signal.removeEventListener('abort', onExternalAbort)
    currentController?.abort()
    flushWaiters()
    void Promise.resolve(localIterator.return?.(undefined)).catch(() => {})
  }
}

interface PoolGlobalSlot {
  kind: 'workspace' | 'control'
  serverId: string
  entryId: string
  client: RelayClient
  merger: WorkspaceMerger | ControlMerger
  viewName: string
  controller: AbortController | undefined
  remoteLeg: RemoteFollowLeg | undefined
  offState: () => void
  annotation: MergerAnnotation
  reopenDelayMs: number
  removed: boolean
  pausedOffline: boolean
  inventory: SessionInventorySlot | undefined
}

interface MergedGlobalStreamMultiDeps {
  endpoint: 'workspace/follow' | 'session/control'
  namespace: string
  method: string
  local: AsyncIterable<unknown>
  pool: RelayPool
  signal: AbortSignal | undefined
  recordFailure: (endpoint: string, code: string) => void
  log: ((format: string, ...args: unknown[]) => void) | undefined
  clock: RelayClock
  getCurrentSession: () => CurrentSessionRead
  watchCurrentSession(fn: () => void): () => void
  watchUninstall(fn: () => void): () => void
  summarySync: SessionSummarySync
  createSessionInventorySlot?: (serverId?: string) => SessionInventorySlot
  watchPool(fn: () => void): () => void
  isServerTransientOffline?: (serverId: string) => boolean
  workspaceEpochs?: Map<string, number>
  removedWorkspaceEpochsByServer?: Map<string, Map<string, number>>
  removedEnvironmentEpochsByServer?: Map<string, Map<string, number>>
  acquireRemoteLeg?: (serverId: string) => RemoteFollowLeg
  acquireLocalWorkspaceSub?: () => LocalWorkspaceSub
  onLocalFrame?: (endpoint: 'workspace/follow' | 'session/control', frame: unknown) => void
  onRemoteFrame?: (serverId: string, endpoint: 'workspace/follow' | 'session/control', frame: unknown) => void
  onRemoteServerGone?: (serverId: string) => void
  onWorkspaceRemoved?: (serverId: string, rawSessionIds: readonly string[]) => readonly string[]
  onRemoteSessionsDeleted?: (fn: (serverId: string, rawSessionIds: readonly string[]) => void) => () => void
  getRemoteDefault?: (serverId: string) => unknown
  ensureRemoteDefault?: (serverId: string, signal?: AbortSignal) => Promise<void>
  lang?: InterceptLang | (() => InterceptLang) | undefined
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
async function* mergedGlobalStreamMulti(deps: MergedGlobalStreamMultiDeps): AsyncGenerator<unknown, void, undefined> {
  const { endpoint, namespace, method, local, pool, signal, recordFailure, log, clock } = deps
  if (signal?.aborted === true) return
  const isWorkspace = endpoint === 'workspace/follow'
  const onDiagnostic = (message: string): void => {
    log?.('client multi merge dropped a frame on %s: %s', endpoint, message)
  }
  const channel = createFrameChannel()
  let alive = true
  const slots = new Map<string, PoolGlobalSlot>()
  const onlineWaiters: (() => void)[] = []
  const flushWaiters = (): void => {
    for (const wake of onlineWaiters.splice(0)) wake()
  }
  const waitAny = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      onlineWaiters.push(resolve)
    })
  }
  let localSeen = false
  let localSupportsEnvironments = false
  let localBaselineFrame: unknown = undefined
  let localLists = { orderIds: [], archivedIds: [], pinnedIds: [] } as { orderIds: string[]; archivedIds: string[]; pinnedIds: string[] }

  const annotationOf = (client: RelayClient): MergerAnnotation => {
    const state = client.state
    if (state === 'revoked') return 'revoked'
    if (state === 'unpaired') return 'unpaired'
    if (state !== 'online') return 'offline'
    const different = client.compat?.different
    return different !== undefined && different.length > 0 ? 'mismatch' : 'none'
  }
  const workspaceMergerOf = (slot: PoolGlobalSlot): WorkspaceMerger | undefined =>
    slot.kind === 'workspace' ? (slot.merger as WorkspaceMerger) : undefined

  const pushOut = (frames: readonly unknown[]): void => {
    if (frames.length === 0) return
    for (const frame of frames) channel.push(frame)
    if (isWorkspace) {
      const ids = virtualSessionIdsInWorkspaceFrames(frames)
      if (ids.length > 0) deps.summarySync.noteForwardedSessionIds(ids)
    }
  }
  const orderedRemoteParts = (): { slot: PoolGlobalSlot; remote: RemoteWorkspaceContribution }[] => {
    const out: { slot: PoolGlobalSlot; remote: RemoteWorkspaceContribution }[] = []
    if (!isWorkspace) return out
    const included = new Set<string>()
    for (const entry of pool.entries()) {
      if (entry.serverId === undefined) continue
      const slot = slots.get(entry.serverId)
      const merger = slot !== undefined ? workspaceMergerOf(slot) : undefined
      if (slot === undefined || merger === undefined) continue
      included.add(entry.serverId)
      out.push({ slot, remote: merger.parts().remote })
    }
    for (const slot of slots.values()) {
      if (!slot.pausedOffline || included.has(slot.serverId)) continue
      const merger = workspaceMergerOf(slot)
      if (merger === undefined) continue
      included.add(slot.serverId)
      out.push({ slot, remote: merger.parts().remote })
    }
    return out
  }
  const composedFrames = (): { order: unknown; archived: unknown; pinned: unknown } | undefined => {
    if (!localSeen || !isWorkspace) return undefined
    const parts = orderedRemoteParts()
    return composeMergedWorkspaceFrames(localLists, parts.map((part) => part.remote))
  }
  const pushCanonicalTrio = (): void => {
    const composed = composedFrames()
    if (composed !== undefined) pushOut([composed.order, composed.archived, composed.pinned])
  }

  let lastLang: InterceptLang = resolveInterceptLang(deps.lang)
  const informCurrentSession = (): void => {
    const nextLang = resolveInterceptLang(deps.lang)
    if (nextLang !== lastLang) {
      lastLang = nextLang
      if (isWorkspace) {
        let langUpserted = false
        for (const slot of [...slots.values()]) {
          const merger = workspaceMergerOf(slot)
          if (merger === undefined) continue
          const frames = merger.onStatusChanged()
          if (frames.length > 0) {
            pushOut(frames.filter((frame) => isPlainObject(frame) && frame.type === 'upsert'))
            langUpserted = true
          }
        }
        if (langUpserted) pushCanonicalTrio()
      }
    }
    const read = deps.getCurrentSession()
    if (read.kind === 'unavailable') return
    let changed = false
    for (const slot of [...slots.values()]) {
      if (slot.merger.setCurrentSession(read.kind === 'open' ? read.sessionId : undefined).length > 0) changed = true
    }
    if (!changed || !localSeen || !isWorkspace) return
    const parts = orderedRemoteParts()
    pushOut([composeMergedWorkspaceFrames(localLists, parts.map((part) => part.remote)).archived])
  }
  const anyPendingHide = (): boolean => {
    for (const slot of [...slots.values()]) {
      if (slot.merger.hasPendingHide) return true
    }
    return false
  }
  let sessionPoll: unknown = undefined
  const pollCurrentSession = (): void => {
    sessionPoll = undefined
    if (!alive) return
    if (anyPendingHide()) informCurrentSession()
    if (alive && anyPendingHide()) sessionPoll = clock.setTimeout(pollCurrentSession, CURRENT_SESSION_POLL_MS)
  }
  const ensureSessionPoll = (): void => {
    if (sessionPoll === undefined && alive && anyPendingHide()) {
      sessionPoll = clock.setTimeout(pollCurrentSession, CURRENT_SESSION_POLL_MS)
    }
  }

  const releaseSlotLeg = (slot: PoolGlobalSlot): void => {
    const leg = slot.remoteLeg
    if (leg === undefined) return
    slot.remoteLeg = undefined
    leg.release()
  }

  const removeSlot = (serverId: string, slot: PoolGlobalSlot): void => {
    slots.delete(serverId)
    slot.removed = true
    slot.offState()
    releaseSlotLeg(slot)
    slot.controller?.abort()
    if (slot.inventory !== undefined) {
      slot.inventory.dispose()
      slot.inventory = undefined
    }
    if (!isWorkspace) return
    deps.onRemoteServerGone?.(serverId)
    const merger = slot.merger as WorkspaceMerger
    const gone = merger.onRemoteGone()
    const removes = gone.filter((frame) => isPlainObject(frame) && frame.type === 'remove')
    const envRemovals = localSupportsEnvironments
      ? gone.filter((frame) => isPlainObject(frame) && frame.type === 'environmentRemoved')
      : []
    if ((removes.length > 0 || envRemovals.length > 0) && deps.workspaceEpochs !== undefined) {
      deps.workspaceEpochs.set(serverId, (deps.workspaceEpochs.get(serverId) ?? 0) + 1)
    }
    pushOut([...removes, ...envRemovals])
    pushCanonicalTrio()
  }
  const applySlotAnnotation = (slot: PoolGlobalSlot, next: MergerAnnotation): void => {
    if (next === slot.annotation) return
    slot.annotation = next
    slot.merger.setStatus(next)
    if (!isWorkspace) return
    const merger = slot.merger as WorkspaceMerger
    const frames = merger.onStatusChanged()
    if (frames.length > 0) {
      pushOut(
        frames.filter(
          (frame) =>
            isPlainObject(frame) && (frame.type === 'upsert' || (localSupportsEnvironments && frame.type === 'environment')),
        ),
      )
      pushCanonicalTrio()
    }
  }
  const refreshOneViewName = (slot: PoolGlobalSlot, nextName: string): void => {
    slot.viewName = nextName
    slot.merger.retarget({ serverId: slot.serverId, serverName: nextName })
    if (!isWorkspace) return
    const merger = slot.merger as WorkspaceMerger
    const frames = merger.onServerRenamed()
    if (frames.length > 0) {
      pushOut(frames)
      pushCanonicalTrio()
    }
  }
  const refreshViewNames = (): void => {
    for (const entry of pool.entries()) {
      const slot = entry.serverId !== undefined ? slots.get(entry.serverId) : undefined
      if (slot !== undefined && slot.viewName !== entry.displayName) refreshOneViewName(slot, entry.displayName)
    }
  }

  const pauseSlotOffline = (slot: PoolGlobalSlot): void => {
    if (slot.pausedOffline) return
    slot.pausedOffline = true
    slot.offState()
    slot.offState = () => {}
    releaseSlotLeg(slot)
    slot.controller?.abort()
    applySlotAnnotation(slot, 'offline')
    slot.merger.onRemoteDown()
  }
  const subscribeSlotState = (slot: PoolGlobalSlot): void => {
    slot.offState = slot.client.subscribe((state) => {
      try {
        scanSlots()
        if (slot.pausedOffline) return
        if (state === 'unpaired' || state === 'revoked') {
          applySlotAnnotation(slot, annotationOf(slot.client))
          slot.merger.onRemoteDown()
          releaseSlotLeg(slot)
          slot.controller?.abort()
          return
        }
        applySlotAnnotation(slot, annotationOf(slot.client))
        if (state === 'online') refreshViewNames()
      } catch (error) {
        log?.('client multi merge slot state handler failed on %s: %s', slot.serverId, messageOf(error))
      } finally {
        flushWaiters()
      }
    })
  }

  const pumpSlot = async (slot: PoolGlobalSlot): Promise<void> => {
    try {
      while (alive && !slot.removed) {
        if (slot.pausedOffline || slot.client.state !== 'online') {
          await waitAny()
          continue
        }
        const controller = new AbortController()
        slot.controller = controller
        let attemptLeg: RemoteFollowLeg | undefined
        try {
          const stream = slot.client.openStream(namespace, method, {}, controller.signal)
          let served = false
          for await (const frame of stream) {
            if (!alive || slot.removed || slot.pausedOffline || controller.signal.aborted) break
            if (!served) {
              served = true
              slot.reopenDelayMs = REMOTE_REOPEN_FIRST_MS
              if (deps.acquireRemoteLeg !== undefined) {
                attemptLeg = deps.acquireRemoteLeg(slot.serverId)
                slot.remoteLeg = attemptLeg
              }
            }
            if (
              endpoint === 'session/control' &&
              hasUnselectedModelSelectionInControlFrame(frame)
            ) {
              await deps.ensureRemoteDefault?.(slot.serverId, controller.signal)
              if (!alive || slot.removed || slot.pausedOffline || controller.signal.aborted) break
            }
            informCurrentSession()
            attemptLeg?.noteFrame(frame)
            deps.onRemoteFrame?.(slot.serverId, endpoint, frame)
            const out = slot.merger.onRemote(frame)
            if (out.length > 0) {
              if (isWorkspace) {
                pushOut(
                  out.filter(
                    (outFrame) =>
                      isPlainObject(outFrame) &&
                      (outFrame.type === 'upsert' ||
                        outFrame.type === 'remove' ||
                        (localSupportsEnvironments &&
                          (outFrame.type === 'environment' || outFrame.type === 'environmentRemoved'))),
                  ),
                )
                const hasTrioImpact = out.some(
                  (outFrame) =>
                    !isPlainObject(outFrame) ||
                    (outFrame.type !== 'environment' && outFrame.type !== 'environmentRemoved'),
                )
                if (hasTrioImpact) pushCanonicalTrio()
              } else {
                pushOut(out)
              }
            }
            ensureSessionPoll()
          }
        } catch (error) {
          if (alive && !slot.removed && !slot.pausedOffline && !controller.signal.aborted && signal?.aborted !== true) {
            recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
          }
        } finally {
          if (slot.controller === controller) slot.controller = undefined
          if (attemptLeg !== undefined) {
            if (slot.remoteLeg === attemptLeg) slot.remoteLeg = undefined
            attemptLeg.release()
          }
        }
        if (!alive || slot.removed) return
        slot.merger.onRemoteDown()
        if (!slot.pausedOffline && slot.client.state === 'online') {
          await waitReopen(clock, waitAny, slot.reopenDelayMs)
          slot.reopenDelayMs = Math.min(slot.reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS)
          continue
        }
        await waitAny()
      }
    } catch (error) {
      if (alive) onDiagnostic(`remote leg of ${slot.serverId} stopped: ${messageOf(error)}`)
    }
  }

  const scanSlots = (): void => {
    const seen = new Set<string>()
    for (const entry of pool.entries()) {
      const serverId = entry.serverId
      if (serverId === undefined) continue
      seen.add(serverId)
      const existing = slots.get(serverId)
      if (existing !== undefined) {
        if (existing.pausedOffline || existing.client !== entry.client) {
          existing.offState()
          releaseSlotLeg(existing)
          existing.controller?.abort()
          existing.client = entry.client
          existing.entryId = entry.entryId
          existing.pausedOffline = false
          existing.reopenDelayMs = REMOTE_REOPEN_FIRST_MS
          subscribeSlotState(existing)
          applySlotAnnotation(existing, annotationOf(existing.client))
          if (existing.viewName !== entry.displayName) refreshOneViewName(existing, entry.displayName)
          flushWaiters()
        } else if (existing.viewName !== entry.displayName) {
          refreshOneViewName(existing, entry.displayName)
        }
        continue
      }
      const inventory = isWorkspace && deps.createSessionInventorySlot !== undefined
        ? deps.createSessionInventorySlot(serverId)
        : undefined
      const merger = isWorkspace
        ? createWorkspaceMerger({
            serverId,
            serverName: entry.displayName,
            workspaceEpoch: deps.workspaceEpochs?.get(serverId) ?? 0,
            ...(deps.removedWorkspaceEpochsByServer !== undefined
              ? { removedWorkspaceEpochs: removedWorkspaceEpochsFor(deps.removedWorkspaceEpochsByServer, serverId) }
              : {}),
            ...(deps.removedEnvironmentEpochsByServer !== undefined
              ? { removedEnvironmentEpochs: removedWorkspaceEpochsFor(deps.removedEnvironmentEpochsByServer, serverId) }
              : {}),
            onDiagnostic,
            now: clock.now,
            lang: deps.lang,
            ...(inventory !== undefined ? { onKnownSessions: (ids: ReadonlySet<string>) => inventory.replace(ids) } : {}),
            ...(deps.onWorkspaceRemoved !== undefined
              ? { onWorkspaceRemoved: (_rawWsId: string, rawSessionIds: readonly string[]) => deps.onWorkspaceRemoved!(serverId, rawSessionIds) }
              : {}),
          })
        : createControlMerger({
            serverId,
            serverName: entry.displayName,
            onDiagnostic,
            getRemoteDefault: deps.getRemoteDefault,
          })
      const slot: PoolGlobalSlot = {
        kind: isWorkspace ? 'workspace' : 'control',
        serverId,
        entryId: entry.entryId,
        client: entry.client,
        merger,
        viewName: entry.displayName,
        controller: undefined,
        remoteLeg: undefined,
        offState: () => {},
        annotation: annotationOf(entry.client),
        reopenDelayMs: REMOTE_REOPEN_FIRST_MS,
        removed: false,
        pausedOffline: false,
        inventory,
      }
      merger.setStatus(slot.annotation)
      subscribeSlotState(slot)
      slots.set(serverId, slot)
      if (localBaselineFrame !== undefined) {
        for (const out of slot.merger.onLocal(localBaselineFrame)) void out
      }
      void pumpSlot(slot)
    }
    for (const [serverId, slot] of [...slots]) {
      if (!seen.has(serverId)) {
        if (deps.isServerTransientOffline?.(serverId) === true) pauseSlotOffline(slot)
        else removeSlot(serverId, slot)
      }
    }
  }

  const pushLocalWorkspace = (frame: unknown): void => {
    localLists = localWorkspaceLists(frame, localLists)
    for (const slot of [...slots.values()]) {
      for (const out of slot.merger.onLocal(frame)) void out
    }
    if (!isPlainObject(frame)) {
      pushOut([frame])
      return
    }
    if (frame.type === 'baseline' || frame.type === 'replace') {
      const value = isPlainObject(frame.value) ? frame.value : {}
      const items = Array.isArray(value.items) ? value.items : []
      const localEnvs = Array.isArray(value.environments) ? value.environments : undefined
      localSupportsEnvironments = localEnvs !== undefined
      localSeen = true
      localBaselineFrame = frame
      const parts = orderedRemoteParts()
      const remotes = parts.map((part) => part.remote)
      const hasRemote = remotes.some(
        (remote) =>
          remote.orderIds.length +
            remote.archivedIds.length +
            remote.pinnedIds.length +
            remote.workspaces.length +
            (localSupportsEnvironments ? (remote.environments?.length ?? 0) : 0) >
          0,
      )
      if (!hasRemote) {
        pushOut([frame])
        return
      }
      const composed = composeMergedWorkspaceFrames(localLists, remotes)
      pushOut([
        {
          ...frame,
          value: {
            ...value,
            items: [...composed.workspaces, ...items],
            ...(localSupportsEnvironments
              ? { environments: [...composed.environments, ...(localEnvs ?? [])] }
              : {}),
            archivedSessionIds: composed.archived.archivedSessionIds,
            pinnedSessionIds: composed.pinned.pinnedSessionIds,
          },
        },
        ...composed.workspaces.map((workspace) => ({ type: 'upsert', workspace })),
      ])
      return
    }
    if (frame.type === 'environment' || frame.type === 'environmentRemoved') {
      localSupportsEnvironments = true
    }
    const remotes = orderedRemoteParts().map((part) => part.remote)
    if (frame.type === 'order') {
      if (!remotes.some((remote) => remote.orderIds.length > 0)) {
        pushOut([frame])
        return
      }
      pushOut([composeMergedWorkspaceFrames(localLists, remotes).order])
      return
    }
    if (frame.type === 'archived') {
      if (!remotes.some((remote) => remote.archivedIds.length > 0)) {
        pushOut([frame])
        return
      }
      pushOut([composeMergedWorkspaceFrames(localLists, remotes).archived])
      return
    }
    if (frame.type === 'pinned') {
      if (!remotes.some((remote) => remote.pinnedIds.length > 0)) {
        pushOut([frame])
        return
      }
      pushOut([composeMergedWorkspaceFrames(localLists, remotes).pinned])
      return
    }
    pushOut([frame])
  }
  const pushLocalControl = (frame: unknown): void => {
    if (isPlainObject(frame) && frame.type === 'baseline') {
      localSeen = true
      localBaselineFrame = frame
      pushOut([frame])
      for (const slot of [...slots.values()]) {
        for (const out of slot.merger.onLocal(frame)) {
          if (out !== frame) pushOut([out])
        }
      }
      return
    }
    pushOut([frame])
    for (const slot of [...slots.values()]) slot.merger.onLocal(frame)
  }

  const offCurrentSession = deps.watchCurrentSession(informCurrentSession)
  const offUninstall = deps.watchUninstall(() => {
    try {
      const read = deps.getCurrentSession()
      for (const slot of [...slots.values()]) {
        slot.merger.setCurrentSession(read.kind === 'open' ? read.sessionId : undefined)
        applySlotAnnotation(slot, 'unpaired')
        slot.merger.onRemoteDown()
        releaseSlotLeg(slot)
        slot.controller?.abort()
      }
    } catch {
    } finally {
      flushWaiters()
    }
  })
  const offPool = deps.watchPool(() => {
    try {
      scanSlots()
      refreshViewNames()
    } catch (error) {
      log?.('client multi merge pool rescan failed on %s: %s', endpoint, messageOf(error))
    } finally {
      flushWaiters()
    }
  })
  const offRemoteSessionsDeleted =
    deps.onRemoteSessionsDeleted?.((serverId, rawSessionIds) => {
      const slot = slots.get(serverId)
      if (slot === undefined) return
      const out = slot.merger.onSessionsDeleted(rawSessionIds)
      if (isWorkspace && out.length > 0) {
        pushOut(out.filter((frame) => isPlainObject(frame) && frame.type === 'upsert'))
        pushCanonicalTrio()
      }
    }) ?? (() => {})

  let localSub: LocalWorkspaceSub | undefined
  const onExternalAbort = (): void => {
    alive = false
    localSub?.release()
    for (const slot of [...slots.values()]) {
      releaseSlotLeg(slot)
      slot.controller?.abort()
    }
    flushWaiters()
    channel.end()
  }
  localSub = deps.acquireLocalWorkspaceSub?.()
  if (signal !== undefined) signal.addEventListener('abort', onExternalAbort)

  scanSlots()
  informCurrentSession()

  const localIterator = local[Symbol.asyncIterator]()
  const pumpLocal = async (): Promise<void> => {
    try {
      while (alive) {
        const result = await localIterator.next()
        if (result.done === true) break
        if (!alive) break
        informCurrentSession()
        localSub?.noteFrame(result.value)
        deps.onLocalFrame?.(endpoint, result.value)
        if (isWorkspace) pushLocalWorkspace(result.value)
        else pushLocalControl(result.value)
        ensureSessionPoll()
      }
    } catch (error) {
      if (alive) channel.fail(error)
      return
    }
    if (!alive) return
    alive = false
    localSub?.release()
    for (const slot of [...slots.values()]) {
      releaseSlotLeg(slot)
      slot.controller?.abort()
    }
    flushWaiters()
    channel.end()
  }

  void pumpLocal()
  try {
    while (true) {
      const result = await channel.next()
      if (result.done === true) break
      yield result.value
    }
  } finally {
    alive = false
    localSub?.release()
    if (sessionPoll !== undefined) clock.clearTimeout(sessionPoll)
    offCurrentSession()
    offRemoteSessionsDeleted()
    offUninstall()
    offPool()
    if (signal !== undefined) signal.removeEventListener('abort', onExternalAbort)
    for (const slot of [...slots.values()]) {
      slot.removed = true
      slot.offState()
      releaseSlotLeg(slot)
      slot.controller?.abort()
      slot.inventory?.dispose()
    }
    slots.clear()
    flushWaiters()
    void Promise.resolve(localIterator.return?.(undefined)).catch(() => {})
  }
}

interface MultiSnapshotMerger {
  onLocal(frame: unknown): unknown[]
  onRemote(serverId: string, frame: unknown): unknown[]
  onRemoteGone(serverId: string): unknown[]
}

interface MultiSnapshotStreamDeps {
  namespace: string
  method: string
  endpoint: string
  createMerger: () => MultiSnapshotMerger
  local: AsyncIterable<unknown>
  singleRelay?: RelayClient
  pool?: RelayPool
  signal: AbortSignal | undefined
  recordFailure: (endpoint: string, code: string) => void
  log?: (format: string, ...args: unknown[]) => void
  clock: RelayClock
  watchUninstall: (fn: () => void) => () => void
  watchPool?: (fn: () => void) => () => void
  isEndpointUnsupported?: (client: RelayClient, endpoint: string) => boolean
  markEndpointUnsupported?: (client: RelayClient, endpoint: string) => void
  clearUnsupported?: (client: RelayClient) => void
}

async function* mergedMultiSnapshotStream(deps: MultiSnapshotStreamDeps): AsyncGenerator<unknown, void, undefined> {
  const {
    namespace,
    method,
    endpoint,
    createMerger,
    local,
    singleRelay,
    pool,
    signal,
    recordFailure,
    log,
    clock,
    isEndpointUnsupported,
    markEndpointUnsupported,
    clearUnsupported,
  } = deps
  if (signal?.aborted === true) return
  const merger = createMerger()
  const channel = createFrameChannel()
  let alive = true
  const waiters: (() => void)[] = []
  const flushWaiters = (): void => {
    for (const wake of waiters.splice(0)) wake()
  }
  const waitAny = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      waiters.push(resolve)
    })
  }
  const pushAll = (frames: readonly unknown[]): void => {
    for (const f of frames) channel.push(f)
  }

  type ForgeSlot = {
    serverId: string
    client: RelayClient
    controller: AbortController | undefined
    offState: () => void
    reopenDelayMs: number
    removed: boolean
  }
  const slots = new Map<string, ForgeSlot>()
  let singleServerId: string | undefined = undefined

  const removeSlot = (serverId: string): void => {
    const slot = slots.get(serverId)
    if (slot === undefined) return
    slots.delete(serverId)
    slot.removed = true
    slot.offState()
    slot.controller?.abort()
    pushAll(merger.onRemoteGone(serverId))
  }

  const pumpSlot = async (slot: ForgeSlot): Promise<void> => {
    try {
      while (alive && !slot.removed) {
        if (slot.client.state !== 'online' || isEndpointUnsupported?.(slot.client, endpoint) === true) {
          await waitAny()
          continue
        }
        const controller = new AbortController()
        slot.controller = controller
        let unsupported = false
        try {
          const stream = slot.client.openStream(namespace, method, {}, controller.signal)
          let served = false
          for await (const frame of stream) {
            if (!alive || slot.removed || controller.signal.aborted) break
            if (!served) {
              served = true
              slot.reopenDelayMs = REMOTE_REOPEN_FIRST_MS
            }
            pushAll(merger.onRemote(slot.serverId, frame))
          }
        } catch (error) {
          if (error instanceof RelayError && (error.code === 'forbidden-method' || isEndpointMissingError(error))) {
            markEndpointUnsupported?.(slot.client, endpoint)
            unsupported = true
          } else if (alive && !slot.removed && !controller.signal.aborted && signal?.aborted !== true) {
            recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
          }
        } finally {
          if (slot.controller === controller) slot.controller = undefined
        }
        if (!alive || slot.removed) return
        if (unsupported) {
          await waitAny()
          continue
        }
        if (slot.client.state === 'online') {
          await waitReopen(clock, waitAny, slot.reopenDelayMs)
          slot.reopenDelayMs = Math.min(slot.reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS)
          continue
        }
        await waitAny()
      }
    } catch (error) {
      if (alive) log?.('%s remote leg stopped: %s', endpoint, messageOf(error))
    }
  }

  const attachSlot = (serverId: string, client: RelayClient): void => {
    const slot: ForgeSlot = {
      serverId,
      client,
      controller: undefined,
      offState: () => {},
      reopenDelayMs: REMOTE_REOPEN_FIRST_MS,
      removed: false,
    }
    try {
      slot.offState = client.subscribe((state) => {
        try {
          if (state === 'unpaired' || state === 'revoked') {
            clearUnsupported?.(client)
            slot.controller?.abort()
            pushAll(merger.onRemoteGone(serverId))
          } else if (state === 'offline' || state === 'connecting' || state === 'incompatible') {
            clearUnsupported?.(client)
            slot.controller?.abort()
          }
        } finally {
          flushWaiters()
        }
      })
    } catch {
      slot.offState = () => {}
    }
    slots.set(serverId, slot)
    void pumpSlot(slot)
  }

  const scan = (): void => {
    if (pool !== undefined) {
      const seen = new Set<string>()
      for (const entry of pool.entries()) {
        const sid = entry.serverId
        if (sid === undefined) continue
        seen.add(sid)
        const existing = slots.get(sid)
        if (existing !== undefined && existing.client !== entry.client) {
          removeSlot(sid)
        }
        if (!slots.has(sid)) attachSlot(sid, entry.client)
      }
      for (const sid of [...slots.keys()]) {
        if (!seen.has(sid)) removeSlot(sid)
      }
      return
    }
    if (singleRelay !== undefined) {
      const identity = relayIdentityOf(singleRelay)
      if (identity === undefined) return
      if (singleServerId !== undefined && singleServerId !== identity.serverId) {
        removeSlot(singleServerId)
      }
      if (!slots.has(identity.serverId)) {
        singleServerId = identity.serverId
        attachSlot(identity.serverId, singleRelay)
      }
    }
  }

  let offSingleScan: (() => void) | undefined
  if (pool === undefined && singleRelay !== undefined) {
    try {
      offSingleScan = singleRelay.subscribe(() => {
        try { scan() } finally { flushWaiters() }
      })
    } catch {
      offSingleScan = undefined
    }
  }

  const offPool = deps.watchPool?.(() => {
    try { scan() } finally { flushWaiters() }
  })
  const offUninstall = deps.watchUninstall(() => {
    for (const slot of [...slots.values()]) {
      slot.controller?.abort()
      pushAll(merger.onRemoteGone(slot.serverId))
    }
    flushWaiters()
  })
  const onAbort = (): void => {
    alive = false
    for (const slot of [...slots.values()]) slot.controller?.abort()
    flushWaiters()
    channel.end()
  }
  if (signal !== undefined) signal.addEventListener('abort', onAbort)

  scan()

  const localIterator = local[Symbol.asyncIterator]()
  const pumpLocal = async (): Promise<void> => {
    try {
      while (alive) {
        const next = await localIterator.next()
        if (next.done === true) break
        pushAll(merger.onLocal(next.value))
      }
    } catch (error) {
      if (alive) channel.fail(error)
      return
    }
    if (!alive) return
    alive = false
    for (const slot of [...slots.values()]) slot.controller?.abort()
    flushWaiters()
    channel.end()
  }

  void pumpLocal()
  try {
    while (true) {
      const next = await channel.next()
      if (next.done === true) break
      yield next.value
    }
  } finally {
    alive = false
    offSingleScan?.()
    offPool?.()
    offUninstall()
    if (signal !== undefined) signal.removeEventListener('abort', onAbort)
    for (const slot of [...slots.values()]) {
      slot.removed = true
      slot.offState()
      slot.controller?.abort()
    }
    slots.clear()
    flushWaiters()
    void Promise.resolve(localIterator.return?.(undefined)).catch(() => {})
  }
}

interface PoolEventSlot {
  serverId: string
  client: RelayClient
  controller: AbortController | undefined
  offState: () => void
  shownEvents: Set<string>
  reopenDelayMs: number
  removed: boolean
  displayName: string
  notedIdentity: string | undefined
  stateSeen: RelayState | undefined
  statusInFlight: boolean
  statusPending: boolean
  statusDeferred: boolean
}

interface MergedEventsStreamMultiDeps {
  local: AsyncIterable<unknown>
  pool: RelayPool
  signal: AbortSignal | undefined
  recordFailure: (endpoint: string, code: string) => void
  log: ((format: string, ...args: unknown[]) => void) | undefined
  clock: RelayClock
  summarySync: SessionSummarySync
  getRemoteDefault: (serverId: string) => unknown
  ensureRemoteDefault?: (serverId: string, signal?: AbortSignal) => Promise<void>
  onRemoteCatalogInvalidated?: (serverId: string) => void
  watchPool(fn: () => void): () => void
  isServerTransientOffline?: (serverId: string) => boolean
  onServerSessionsRemoved?: (fn: (serverId: string, virtualIds: readonly string[]) => void) => () => void
  onWorkspaceSessionsRemoved?: (fn: (serverId: string, virtualIds: readonly string[]) => void) => () => void
  getPurgeSeq?: () => number
  getServerInvalidationEpoch?: (serverId: string) => number
  isPurgedSince?: (serverId: string, rawSessionId: string, seqAtStart: number) => boolean
  filterSessionList?: (remoteResult: unknown, serverId: string, seqAtStart: number) => unknown
  rememberSession?: (virtualId: string) => void
  onSessionStatus?: (serverId: string, sessionId: string, running: boolean) => void
  onLocalEvent?: (frame: unknown) => void
}

async function* mergedEventsStreamMulti(deps: MergedEventsStreamMultiDeps): AsyncGenerator<unknown, void, undefined> {
  const { local, pool, signal, recordFailure, log, clock } = deps
  if (signal?.aborted === true) return
  const channel = createFrameChannel()
  let alive = true
  const slots = new Map<string, PoolEventSlot>()
  const onlineWaiters: (() => void)[] = []
  const flushWaiters = (): void => {
    for (const wake of onlineWaiters.splice(0)) wake()
  }
  const waitAny = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      onlineWaiters.push(resolve)
    })
  }
  let localOpened = false
  let deferredRefresh = false
  const pushRefresh = (): void => {
    if (!localOpened) {
      deferredRefresh = true
      return
    }
    channel.push(buildCatalogInvalidationFrame())
  }
  const noteSlotIdentity = (slot: PoolEventSlot): void => {
    const key = slot.client.state === 'online' ? `${slot.serverId}\u0000${slot.displayName}` : undefined
    if (key === slot.notedIdentity) return
    slot.notedIdentity = key
    if (key !== undefined) pushRefresh()
  }

  const announced = new Set<string>()
  const askAttempts = new Map<string, number>()
  const askedForGood = new Set<string>()
  const retryAt = new Map<string, number>()
  const pendingOfflineIds = new Set<string>()
  const MAX_ASK_ATTEMPTS = 3
  const ASK_RETRY_FIRST_MS = 2_000
  const ASK_RETRY_SECOND_MS = 10_000
  let retryTimer: unknown = undefined
  let retryTimerAt: number | undefined = undefined
  let midFlightBatches: string[] = []
  const pendingRefreshServers = new Set<string>()
  let askingNow: string[] = []
  let summarySyncInFlight = false
  let deferredSummarySync = false
  const deferredIds = new Set<string>()
  let deferredAllRefresh = false
  const latestLiveStatus = new Map<string, boolean>()
  let statusSeq = 0
  const liveStatusSeq = new Map<string, number>()
  const pendingRemovedIds = new Set<string>()
  const noteSessionSeen = (virtualId: unknown): void => {
    if (typeof virtualId !== 'string' || fromVirtual(virtualId) === undefined) return
    pendingRemovedIds.delete(virtualId)
    deps.rememberSession?.(virtualId)
  }

  const scheduleRetry = (): void => {
    if (!alive || retryAt.size === 0) {
      if (retryTimer !== undefined) {
        clock.clearTimeout(retryTimer)
        retryTimer = undefined
        retryTimerAt = undefined
      }
      return
    }
    const earliest = Math.min(...retryAt.values())
    if (retryTimer !== undefined && retryTimerAt === earliest) return
    if (retryTimer !== undefined) {
      clock.clearTimeout(retryTimer)
      retryTimer = undefined
      retryTimerAt = undefined
    }
    retryTimerAt = earliest
    retryTimer = clock.setTimeout(() => {
      retryTimer = undefined
      retryTimerAt = undefined
      if (!alive) return
      const nowMs = clock.now()
      const due: string[] = []
      for (const [id, at] of retryAt) {
        if (at <= nowMs) {
          retryAt.delete(id)
          due.push(id)
        }
      }
      if (due.length > 0) runSummarySync(due)
      scheduleRetry()
    }, Math.max(0, earliest - clock.now()))
  }
  const runSummarySync = (triggerIds: readonly string[] = [], refreshServerIds: readonly string[] = []): void => {
    if (!alive) return
    const isAllRefresh = triggerIds.length === 0 && refreshServerIds.length === 0
    if (!localOpened) {
      deferredSummarySync = true
      for (const id of triggerIds) deferredIds.add(id)
      if (isAllRefresh) {
        deferredAllRefresh = true
      } else {
        for (const sid of refreshServerIds) pendingRefreshServers.add(sid)
      }
      return
    }
    if (summarySyncInFlight) {
      midFlightBatches.push(...triggerIds)
      if (isAllRefresh) {
        for (const sid of slots.keys()) pendingRefreshServers.add(sid)
      } else {
        for (const sid of refreshServerIds) pendingRefreshServers.add(sid)
      }
      return
    }
    const rounds: { slot: PoolEventSlot; ids: string[] }[] = []
    const ensureRound = (slot: PoolEventSlot): { slot: PoolEventSlot; ids: string[] } => {
      let round = rounds.find((candidate) => candidate.slot === slot)
      if (round === undefined) {
        round = { slot, ids: [] }
        rounds.push(round)
      }
      return round
    }
    if (isAllRefresh) {
      for (const slot of [...slots.values()]) {
        if (slot.client.state === 'online') ensureRound(slot)
      }
    } else {
      for (const sid of new Set(refreshServerIds)) {
        const slot = slots.get(sid)
        if (slot !== undefined && slot.client.state === 'online') ensureRound(slot)
      }
      for (const id of new Set(triggerIds)) {
        const parts = fromVirtual(id)
        if (parts === undefined) continue
        const slot = slots.get(parts.serverId)
        if (slot === undefined || slot.removed) {
          if (
            deps.isServerTransientOffline?.(parts.serverId) === true &&
            !announced.has(id) &&
            !askedForGood.has(id)
          ) {
            pendingOfflineIds.add(id)
          }
          continue
        }
        if (slot.client.state !== 'online') {
          if (!announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
          continue
        }
        ensureRound(slot).ids.push(id)
      }
    }
    if (rounds.length === 0) return
    summarySyncInFlight = true
    const seqAtStart = deps.getPurgeSeq?.() ?? 0
    const isVirtualPurged = (virtualId: string): boolean => {
      const parts = fromVirtual(virtualId)
      return parts !== undefined && deps.isPurgedSince?.(parts.serverId, parts.id, seqAtStart) === true
    }
    askingNow = rounds.flatMap((round) => round.ids)
    for (const round of rounds) {
      for (const id of round.ids) askAttempts.set(id, (askAttempts.get(id) ?? 0) + 1)
    }
    void Promise.all(
      rounds.map((round) => {
        const serverEpochAtStart = deps.getServerInvalidationEpoch?.(round.slot.serverId) ?? 0
        return round.slot.client
          .invoke('session', 'list', { _request: {} }, undefined)
          .then(
            (value) => ({ round, serverEpochAtStart, value, error: undefined as unknown }),
            (error: unknown) => ({ round, serverEpochAtStart, value: undefined, error }),
          )
      }),
    ).then(async (results) => {
      if (alive) {
        const catalogWaits: Promise<void>[] = []
        for (const result of results) {
          if (result.error !== undefined) continue
          const sid = result.round.slot.serverId
          if ((deps.getServerInvalidationEpoch?.(sid) ?? 0) !== result.serverEpochAtStart) continue
          if (result.round.slot.removed || slots.get(sid) !== result.round.slot) continue
          const preview =
            deps.filterSessionList !== undefined
              ? deps.filterSessionList(result.value, sid, seqAtStart)
              : result.value
          if (hasUnselectedModelSelectionInSessionList(preview) && deps.ensureRemoteDefault !== undefined) {
            catalogWaits.push(deps.ensureRemoteDefault(sid, signal))
          }
        }
        if (catalogWaits.length > 0) await Promise.all(catalogWaits)
      }
      summarySyncInFlight = false
      if (!alive) return
      askingNow = []
      for (const result of results) {
        if ((deps.getServerInvalidationEpoch?.(result.round.slot.serverId) ?? 0) !== result.serverEpochAtStart) {
          continue
        }
        const roundIds = result.round.ids.filter((id) => !isVirtualPurged(id))
        if (result.error !== undefined) {
          recordFailure('session/list', result.error instanceof RelayError ? result.error.code : 'internal')
          if (!result.round.slot.removed && slots.get(result.round.slot.serverId) === result.round.slot) {
            if (result.round.slot.client.state === 'online') {
              for (const id of roundIds) {
                if (announced.has(id)) {
                  retryAt.delete(id)
                  pendingOfflineIds.delete(id)
                  continue
                }
                const attempts = askAttempts.get(id) ?? 0
                if (attempts >= MAX_ASK_ATTEMPTS) {
                  askedForGood.add(id)
                  pendingOfflineIds.delete(id)
                } else {
                  retryAt.set(id, clock.now() + (attempts <= 1 ? ASK_RETRY_FIRST_MS : ASK_RETRY_SECOND_MS))
                }
              }
            } else {
              for (const id of roundIds) {
                if (!announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
              }
            }
          } else if (deps.isServerTransientOffline?.(result.round.slot.serverId) === true) {
            for (const id of roundIds) {
              if (!announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
            }
          }
          continue
        }
        if (result.round.slot.removed || slots.get(result.round.slot.serverId) !== result.round.slot) {
          if (deps.isServerTransientOffline?.(result.round.slot.serverId) === true) {
            for (const id of roundIds) {
              if (!announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
            }
          }
          continue
        }
        const filteredValue =
          deps.filterSessionList !== undefined
            ? deps.filterSessionList(result.value, result.round.slot.serverId, seqAtStart)
            : result.value
        const frames = sessionSummaryAddedFrames(
          filteredValue,
          result.round.slot.serverId,
          deps.getRemoteDefault(result.round.slot.serverId),
        )
        const returned = new Set<string>()
        for (const frame of frames) {
          const row = (frame as { args: unknown[] }).args[0]
          const rowId = isPlainObject(row) && typeof row.sessionId === 'string' ? row.sessionId : undefined
          if (rowId === undefined) continue
          if (isVirtualPurged(rowId)) continue
          noteSessionSeen(rowId)
          returned.add(rowId)
          retryAt.delete(rowId)
          pendingOfflineIds.delete(rowId)
          if (announced.has(rowId)) continue
          announced.add(rowId)
          channel.push(frame)
          const liveRunning = latestLiveStatus.get(rowId)
          if (liveRunning !== undefined && liveRunning !== (isPlainObject(row) && row.running === true)) {
            channel.push({ type: 'emit', event: 'api-session/status', args: [rowId, liveRunning] })
          }
        }
        for (const id of roundIds) {
          if (returned.has(id)) {
            retryAt.delete(id)
            pendingOfflineIds.delete(id)
            continue
          }
          const attempts = askAttempts.get(id) ?? 0
          if (attempts >= MAX_ASK_ATTEMPTS) {
            askedForGood.add(id)
            pendingOfflineIds.delete(id)
          } else {
            retryAt.set(id, clock.now() + (attempts <= 1 ? ASK_RETRY_FIRST_MS : ASK_RETRY_SECOND_MS))
          }
        }
      }
      scheduleRetry()
      const queued = midFlightBatches
      midFlightBatches = []
      const queuedRefresh = [...pendingRefreshServers]
      pendingRefreshServers.clear()
      const nextQueued = queued.filter((id) => !askedForGood.has(id) && !retryAt.has(id))
      if (nextQueued.length > 0 || queuedRefresh.length > 0) runSummarySync(nextQueued, queuedRefresh)
    })
  }
  const handleForwardedBatch = (ids: readonly string[]): void => {
    if (!ids.some((id) => !announced.has(id) && !askedForGood.has(id) && !retryAt.has(id))) return
    runSummarySync(ids)
  }
  const runStatusSync = (slot: PoolEventSlot): void => {
    if (!alive) return
    if (!localOpened) {
      slot.statusDeferred = true
      return
    }
    if (slot.statusInFlight) {
      slot.statusPending = true
      return
    }
    if (slot.client.state !== 'online') return
    slot.statusInFlight = true
    const seqAtStart = deps.getPurgeSeq?.() ?? 0
    const serverEpochAtStart = deps.getServerInvalidationEpoch?.(slot.serverId) ?? 0
    const startSeq = ++statusSeq
    void slot.client.invoke('session', 'list', { _request: {} }, undefined).then(
      (value) => {
        slot.statusInFlight = false
        if (!alive || slot.removed || slots.get(slot.serverId) !== slot) return
        if ((deps.getServerInvalidationEpoch?.(slot.serverId) ?? 0) !== serverEpochAtStart) {
          if (slot.statusPending) {
            slot.statusPending = false
            runStatusSync(slot)
          }
          return
        }
        const filteredValue =
          deps.filterSessionList !== undefined
            ? deps.filterSessionList(value, slot.serverId, seqAtStart)
            : value
        const rows = isPlainObject(filteredValue) && Array.isArray(filteredValue.items) ? filteredValue.items : []
        for (const row of rows) {
          if (!isPlainObject(row) || typeof row.sessionId !== 'string' || row.sessionId === '') continue
          if (deps.isPurgedSince?.(slot.serverId, row.sessionId, seqAtStart) === true) continue
          if ((liveStatusSeq.get(row.sessionId) ?? 0) > startSeq) continue
          const virtualId = toVirtual(slot.serverId, row.sessionId)
          noteSessionSeen(virtualId)
          channel.push({
            type: 'emit',
            event: 'api-session/status',
            args: [virtualId, row.running === true],
          })
        }
        if (slot.statusPending) {
          slot.statusPending = false
          runStatusSync(slot)
        }
      },
      (error: unknown) => {
        slot.statusInFlight = false
        if (!alive) return
        recordFailure('session/list', error instanceof RelayError ? error.code : 'internal')
        if (slot.removed || slots.get(slot.serverId) !== slot) return
        if (slot.statusPending) {
          slot.statusPending = false
          runStatusSync(slot)
        }
      },
    )
  }
  const noteFirstOnline = (slot: PoolEventSlot): void => {
    const belongsHere = (id: string): boolean => fromVirtual(id)?.serverId === slot.serverId
    const carryIds = [...new Set([...retryAt.keys(), ...pendingOfflineIds, ...askAttempts.keys()])].filter(
      (id) => belongsHere(id) && !announced.has(id) && !askedForGood.has(id),
    )
    for (const id of [...askedForGood]) {
      if (belongsHere(id)) askedForGood.delete(id)
    }
    for (const id of [...askAttempts.keys()]) {
      if (belongsHere(id)) askAttempts.delete(id)
    }
    for (const id of [...retryAt.keys()]) {
      if (belongsHere(id)) retryAt.delete(id)
    }
    for (const id of [...pendingOfflineIds]) {
      if (belongsHere(id)) pendingOfflineIds.delete(id)
    }
    for (const id of [...latestLiveStatus.keys()]) {
      if (belongsHere(id)) latestLiveStatus.delete(id)
    }
    scheduleRetry()
    runStatusSync(slot)
    runSummarySync(carryIds, [slot.serverId])
  }

  const pumpSlot = async (slot: PoolEventSlot): Promise<void> => {
    try {
      while (alive && !slot.removed) {
        if (slot.client.state !== 'online') {
          await waitAny()
          continue
        }
        const controller = new AbortController()
        slot.controller = controller
        try {
          const stream = slot.client.openStream('$zr', 'events', {}, controller.signal)
          let served = false
          for await (const frame of stream) {
            if (!alive || slot.removed || controller.signal.aborted) break
            if (!served) {
              served = true
              slot.reopenDelayMs = REMOTE_REOPEN_FIRST_MS
            }
            const rewritten = rewriteRemoteEventFrame(frame, slot.serverId)
            if (rewritten === null) continue
            if (isPlainObject(rewritten) && isWireCatalogInvalidationEmit(rewritten)) {
              deps.onRemoteCatalogInvalidated?.(slot.serverId)
              pushRefresh()
              continue
            }
            if (
              isPlainObject(rewritten) &&
              rewritten.type === 'emit' &&
              typeof rewritten.event === 'string' &&
              rewritten.event.startsWith('api-session/') &&
              Array.isArray(rewritten.args)
            ) {
              if (
                rewritten.event === 'api-session/added' &&
                isPlainObject(rewritten.args[0]) &&
                typeof rewritten.args[0].sessionId === 'string'
              ) {
                noteSessionSeen(rewritten.args[0].sessionId)
              } else if (rewritten.event === 'api-session/removed' && typeof rewritten.args[0] === 'string') {
                const removedVirtualId = rewritten.args[0]
                announced.delete(removedVirtualId)
                askAttempts.delete(removedVirtualId)
                askedForGood.delete(removedVirtualId)
                retryAt.delete(removedVirtualId)
                pendingOfflineIds.delete(removedVirtualId)
                deferredIds.delete(removedVirtualId)
                latestLiveStatus.delete(removedVirtualId)
                midFlightBatches = midFlightBatches.filter((id) => id !== removedVirtualId)
                askingNow = askingNow.filter((id) => id !== removedVirtualId)
              } else if (rewritten.event !== 'api-session/removed' && typeof rewritten.args[0] === 'string') {
                noteSessionSeen(rewritten.args[0])
              }
            }
            if (isPlainObject(frame) && frame.type === 'emit' && frame.event === 'api-session/status') {
              const rowId = Array.isArray(frame.args) ? frame.args[0] : undefined
              const rawRunning = Array.isArray(frame.args) ? frame.args[1] : undefined
              if (typeof rowId === 'string' && rowId !== '') {
                liveStatusSeq.set(rowId, ++statusSeq)
                if (typeof rawRunning === 'boolean') deps.onSessionStatus?.(slot.serverId, rowId, rawRunning)
              }
              const args = isPlainObject(rewritten) && Array.isArray(rewritten.args) ? rewritten.args : undefined
              const virtualId = args?.[0]
              const running = args?.[1]
              if (typeof virtualId === 'string' && typeof running === 'boolean') {
                latestLiveStatus.set(virtualId, running)
                if (!announced.has(virtualId)) handleForwardedBatch([virtualId])
              }
            }
            const eventId =
              isPlainObject(rewritten) && typeof rewritten.eventId === 'string' ? rewritten.eventId : undefined
            if (eventId !== undefined) {
              if (isPlainObject(frame) && frame.type === 'waterfall') {
                if (slot.shownEvents.has(eventId)) continue
                slot.shownEvents.add(eventId)
              } else if (isPlainObject(frame) && frame.type === 'cancel') {
                slot.shownEvents.delete(eventId)
              }
            }
            channel.push(rewritten)
          }
        } catch (error) {
          if (alive && !slot.removed && !controller.signal.aborted && signal?.aborted !== true) {
            recordFailure('$zr/events', error instanceof RelayError ? error.code : 'internal')
          }
        } finally {
          if (slot.controller === controller) slot.controller = undefined
        }
        for (const eventId of slot.shownEvents) channel.push({ type: 'cancel', eventId })
        slot.shownEvents = new Set()
        if (!alive || slot.removed) return
        if (slot.client.state === 'online') {
          await waitReopen(clock, waitAny, slot.reopenDelayMs)
          slot.reopenDelayMs = Math.min(slot.reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS)
          continue
        }
        await waitAny()
      }
    } catch (error) {
      if (alive) log?.('client events remote leg of %s stopped: %s', slot.serverId, messageOf(error))
    }
  }

  const retireSlot = (serverId: string, slot: PoolEventSlot): void => {
    slots.delete(serverId)
    slot.removed = true
    slot.offState()
    slot.controller?.abort()
    for (const eventId of slot.shownEvents) channel.push({ type: 'cancel', eventId })
    slot.shownEvents.clear()
  }
  const retireServerSessions = (serverId: string, extraVirtualIds: readonly string[]): void => {
    const belongsHere = (id: string): boolean => fromVirtual(id)?.serverId === serverId
    const toRemove = new Set<string>()
    for (const id of extraVirtualIds) {
      if (belongsHere(id)) toRemove.add(id)
    }
    for (const id of [...announced]) {
      if (belongsHere(id)) {
        toRemove.add(id)
        announced.delete(id)
      }
    }
    for (const id of [...askAttempts.keys()]) {
      if (belongsHere(id)) askAttempts.delete(id)
    }
    for (const id of [...askedForGood]) {
      if (belongsHere(id)) askedForGood.delete(id)
    }
    for (const id of [...retryAt.keys()]) {
      if (belongsHere(id)) retryAt.delete(id)
    }
    for (const id of [...pendingOfflineIds]) {
      if (belongsHere(id)) pendingOfflineIds.delete(id)
    }
    for (const id of [...deferredIds]) {
      if (belongsHere(id)) deferredIds.delete(id)
    }
    scheduleRetry()
    for (const id of [...latestLiveStatus.keys()]) {
      if (belongsHere(id)) {
        toRemove.add(id)
        latestLiveStatus.delete(id)
      }
    }
    midFlightBatches = midFlightBatches.filter((id) => !belongsHere(id))
    pendingRefreshServers.delete(serverId)
    askingNow = askingNow.filter((id) => !belongsHere(id))
    if (toRemove.size === 0) return
    if (!localOpened) {
      for (const id of toRemove) pendingRemovedIds.add(id)
      return
    }
    for (const id of toRemove) {
      channel.push({ type: 'emit', event: 'api-session/removed', args: [id] })
    }
  }

  const scanSlots = (): void => {
    const seen = new Set<string>()
    for (const entry of pool.entries()) {
      const serverId = entry.serverId
      if (serverId === undefined) continue
      seen.add(serverId)
      const existing = slots.get(serverId)
      if (existing !== undefined) {
        if (existing.client !== entry.client) {
          retireSlot(serverId, existing)
        } else {
          if (existing.displayName !== entry.displayName) {
            existing.displayName = entry.displayName
            noteSlotIdentity(existing)
          }
          continue
        }
      }
      const slot: PoolEventSlot = {
        serverId,
        client: entry.client,
        controller: undefined,
        offState: () => {},
        shownEvents: new Set(),
        reopenDelayMs: REMOTE_REOPEN_FIRST_MS,
        removed: false,
        displayName: entry.displayName,
        notedIdentity: undefined,
        stateSeen: undefined,
        statusInFlight: false,
        statusPending: false,
        statusDeferred: false,
      }
      slot.offState = slot.client.subscribe((state) => {
        try {
          const firstOnline = state === 'online' && slot.stateSeen !== 'online'
          slot.stateSeen = state
          if (state === 'unpaired' || state === 'revoked') {
            slot.controller?.abort()
            noteSlotIdentity(slot)
            return
          }
          noteSlotIdentity(slot)
          if (state === 'online' && firstOnline) noteFirstOnline(slot)
        } catch (error) {
          log?.('client events merge slot state handler failed on %s: %s', serverId, messageOf(error))
        } finally {
          flushWaiters()
        }
      })
      slots.set(serverId, slot)
      void pumpSlot(slot)
      if (slot.client.state === 'online') {
        slot.stateSeen = 'online'
        noteSlotIdentity(slot)
        noteFirstOnline(slot)
      }
    }
    for (const [serverId, slot] of [...slots]) {
      if (!seen.has(serverId)) {
        retireSlot(serverId, slot)
        if (deps.isServerTransientOffline?.(serverId) === true) {
          for (const [id, running] of [...latestLiveStatus]) {
            if (fromVirtual(id)?.serverId === serverId && running) {
              latestLiveStatus.set(id, false)
              if (localOpened) channel.push({ type: 'emit', event: 'api-session/status', args: [id, false] })
            }
          }
        } else {
          retireServerSessions(serverId, [])
        }
      }
    }
  }

  const offSyncRequest = deps.summarySync.onForwardedSessionIds(handleForwardedBatch)
  const offPool = deps.watchPool(() => {
    try {
      scanSlots()
    } catch (error) {
      log?.('client events merge pool rescan failed: %s', messageOf(error))
    } finally {
      flushWaiters()
    }
  })
  const offServerRemoved = deps.onServerSessionsRemoved?.((serverId, ids) => {
    const slot = slots.get(serverId)
    if (slot !== undefined) retireSlot(serverId, slot)
    retireServerSessions(serverId, ids)
    flushWaiters()
  }) ?? (() => {})
  const offWorkspaceSessionsRemoved = deps.onWorkspaceSessionsRemoved?.((serverId, ids) => {
    const toRemove = new Set<string>()
    for (const id of ids) {
      if (fromVirtual(id)?.serverId === serverId) toRemove.add(id)
    }
    if (toRemove.size === 0) return
    for (const id of toRemove) {
      announced.delete(id)
      askAttempts.delete(id)
      askedForGood.delete(id)
      retryAt.delete(id)
      pendingOfflineIds.delete(id)
      deferredIds.delete(id)
      latestLiveStatus.delete(id)
    }
    midFlightBatches = midFlightBatches.filter((id) => !toRemove.has(id))
    askingNow = askingNow.filter((id) => !toRemove.has(id))
    scheduleRetry()
    if (!localOpened) {
      for (const id of toRemove) pendingRemovedIds.add(id)
      return
    }
    for (const id of toRemove) {
      channel.push({ type: 'emit', event: 'api-session/removed', args: [id] })
    }
  }) ?? (() => {})

  const onExternalAbort = (): void => {
    alive = false
    for (const slot of [...slots.values()]) slot.controller?.abort()
    flushWaiters()
    channel.end()
  }
  if (signal !== undefined) signal.addEventListener('abort', onExternalAbort)

  scanSlots()

  const localIterator = local[Symbol.asyncIterator]()
  const pumpLocal = async (): Promise<void> => {
    try {
      while (alive) {
        const result = await localIterator.next()
        if (result.done === true) break
        deps.onLocalEvent?.(result.value)
        channel.push(result.value)
        if (!localOpened) {
          localOpened = true
          if (pendingRemovedIds.size > 0) {
            for (const id of pendingRemovedIds) {
              channel.push({ type: 'emit', event: 'api-session/removed', args: [id] })
            }
            pendingRemovedIds.clear()
          }
          if (deferredRefresh) {
            deferredRefresh = false
            channel.push(buildCatalogInvalidationFrame())
          }
          const pendingBatch = deps.summarySync.consumePendingRequest()
          const deferredBatch = [...deferredIds]
          deferredIds.clear()
          const initialIds = [...new Set([...pendingBatch, ...deferredBatch])]
          const refreshServers = deferredAllRefresh
            ? [...new Set([...slots.keys(), ...pendingRefreshServers])]
            : [...pendingRefreshServers]
          deferredAllRefresh = false
          pendingRefreshServers.clear()
          if (deferredSummarySync || initialIds.length > 0 || refreshServers.length > 0) {
            deferredSummarySync = false
            runSummarySync(initialIds, refreshServers)
          }
          for (const slot of [...slots.values()]) {
            if (slot.statusDeferred) {
              slot.statusDeferred = false
              runStatusSync(slot)
            }
          }
        }
      }
    } catch (error) {
      if (alive) channel.fail(error)
      return
    }
    if (!alive) return
    alive = false
    for (const slot of [...slots.values()]) slot.controller?.abort()
    flushWaiters()
    channel.end()
  }

  void pumpLocal()
  try {
    while (true) {
      const result = await channel.next()
      if (result.done === true) break
      yield result.value
    }
  } finally {
    alive = false
    if (retryTimer !== undefined) {
      clock.clearTimeout(retryTimer)
      retryTimer = undefined
      retryTimerAt = undefined
    }
    offSyncRequest()
    offPool()
    offServerRemoved()
    offWorkspaceSessionsRemoved()
    if (signal !== undefined) signal.removeEventListener('abort', onExternalAbort)
    for (const slot of [...slots.values()]) {
      slot.removed = true
      slot.offState()
      slot.controller?.abort()
    }
    slots.clear()
    flushWaiters()
    void Promise.resolve(localIterator.return?.(undefined)).catch(() => {})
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
export function pathMatchesCwd(filePath: string, cwd: string): boolean {
  const slashify = (value: string): string => value.replaceAll('\\', '/')
  const file = slashify(filePath)
  let root = slashify(cwd)
  while (root.length > 1 && root.endsWith('/')) root = root.slice(0, -1)
  if (root === '') return false
  const matches = (f: string, r: string): boolean => f === r || f.startsWith(`${r}/`)
  if (matches(file, root)) return true
  if (/^[a-z]:/i.test(root) && /^[a-z]:/i.test(file)) return matches(file.toLowerCase(), root.toLowerCase())
  return false
}

export function installIntercept(options: InstallInterceptOptions): InterceptHandle {
  const { raw, log } = options
  const clock = options.clock ?? defaultClock
  const localPlatform: RemotePlatform = options.localPlatform ?? process.platform
  const pool = options.pool
  const relay = options.relay
  const getServerId = options.getServerId
  if (pool === undefined && (relay === undefined || getServerId === undefined)) {
    throw new Error('installIntercept requires either `relay` + `getServerId` (single server) or `pool`')
  }
  const singleRelay = relay as RelayClient
  const singleGetServerId = getServerId as () => string | undefined
  const summarySync = createSessionSummarySync()
  const historyCache: SessionHistoryCache | undefined =
    options.historyCache === false
      ? undefined
      : options.historyCache !== undefined &&
          'putSnapshot' in options.historyCache &&
          typeof options.historyCache.putSnapshot === 'function'
        ? options.historyCache
        : createSessionHistoryCache({
            clock,
            ...(options.historyCache ?? {}),
          })
  const foregroundActiveByServer = new Map<string, number>()
  const foregroundBusyListeners = new Set<(serverId: string, busy: boolean) => void>()
  const enterForeground = (serverId: string): (() => void) => {
    const prev = foregroundActiveByServer.get(serverId) ?? 0
    foregroundActiveByServer.set(serverId, prev + 1)
    if (prev === 0) {
      for (const listener of [...foregroundBusyListeners]) listener(serverId, true)
    }
    let left = false
    return () => {
      if (left) return
      left = true
      const next = (foregroundActiveByServer.get(serverId) ?? 1) - 1
      if (next <= 0) {
        foregroundActiveByServer.delete(serverId)
        for (const listener of [...foregroundBusyListeners]) listener(serverId, false)
      } else {
        foregroundActiveByServer.set(serverId, next)
      }
    }
  }
  const createSessionInventorySlot = options.createSessionInventorySlot
  const poolListeners = new Set<() => void>()
  const epochState = getGatewayWorkspaceEpochState(raw)
  const workspaceEpochs = epochState.server
  const removedWorkspaceEpochsByServer = epochState.perWorkspace
  const removedEnvironmentEpochsByServer = epochState.perEnvironment
  const transientOfflineServers = new Set<string>()
  const watchPool = (fn: () => void): (() => void) => {
    poolListeners.add(fn)
    return () => {
      poolListeners.delete(fn)
    }
  }
  const getCurrentSession = options.getCurrentSession ?? (() => ({ kind: 'unavailable' }) as const)
  const currentSessionListeners = new Set<() => void>()
  const watchCurrentSession = (fn: () => void): (() => void) => {
    currentSessionListeners.add(fn)
    return () => { currentSessionListeners.delete(fn) }
  }
  const uninstallListeners = new Set<() => void>()
  const watchUninstall = (fn: () => void): (() => void) => {
    uninstallListeners.add(fn)
    return () => { uninstallListeners.delete(fn) }
  }
  const gateway = raw as Record<string | symbol, unknown>
  const shape = checkGatewayShape(raw)
  const counters = { openWireStream: 0, dispatchRpc: 0 }
  const failures: InterceptFailureRecord[] = []
  const incompatible: IncompatibleCallRecord[] = []
  const closedSessions = new Map<string, ClosedSessionRecord['reason']>()
  const sessionInvalidationEpoch = new Map<string, number>()
  const serverInvalidationEpoch = new Map<string, number>()
  const serverFollowInvalidationEpoch = new Map<string, number>()
  let explicitRemovedServerId: string | undefined
  let purgeSeq = 0
  const sessionPurgedAtSeq = new Map<string, number>()
  const currentPurgeSeq = (): number => purgeSeq
  const isPurgedSince = (serverId: string, rawSessionId: string, seqAtStart: number): boolean =>
    (sessionPurgedAtSeq.get(`${serverId}\0${rawSessionId}`) ?? 0) > seqAtStart
  const isTargetPurgedSince = (targets: ReadonlyArray<VirtualParts>, seqAtStart: number | undefined): boolean =>
    seqAtStart !== undefined && targets.some((parts) => isPurgedSince(parts.serverId, parts.id, seqAtStart))
  const isAttachedChildOrigin = (origin: unknown): boolean => origin === 'subagent' || origin === 'side'
  const sessionItemId = (item: Record<string, unknown>): string | undefined =>
    typeof item.sessionId === 'string' && item.sessionId !== ''
      ? item.sessionId
      : typeof item.id === 'string' && item.id !== ''
        ? item.id
        : undefined
  const attachedParentIdsOfHeader = (header: unknown): string[] => {
    if (!isPlainObject(header) || !isAttachedChildOrigin(header.origin)) return []
    const selfId = typeof header.id === 'string' && header.id !== '' ? header.id : undefined
    const out: string[] = []
    for (const candidate of [header.parentSession, header.parentSessionId]) {
      if (typeof candidate !== 'string' || candidate === '' || candidate === selfId) continue
      if (!out.includes(candidate)) out.push(candidate)
    }
    return out
  }
  const attachedParentIdsOfSessionItem = (item: Record<string, unknown>): string[] => {
    if (!isAttachedChildOrigin(item.origin)) return []
    const selfId = sessionItemId(item)
    const out: string[] = []
    for (const candidate of [item.parentId, item.parentSession, item.parentSessionId]) {
      if (typeof candidate !== 'string' || candidate === '' || candidate === selfId) continue
      if (!out.includes(candidate)) out.push(candidate)
    }
    return out
  }
  const attachedParentIdsOfAddress = (address: unknown): string[] => {
    const normalized = normalizeSessionAddress(address)
    if (normalized === undefined || normalized.parentSessionId === undefined || normalized.parentSessionId === normalized.sessionId) {
      return []
    }
    return [normalized.parentSessionId]
  }
  const mergeParentIds = (a: readonly string[] | undefined, b: readonly string[] | undefined): string[] | undefined => {
    if ((a === undefined || a.length === 0) && (b === undefined || b.length === 0)) return undefined
    const out: string[] = []
    for (const list of [a, b]) {
      if (list === undefined) continue
      for (const id of list) {
        if (id !== '' && !out.includes(id)) out.push(id)
      }
    }
    return out.length > 0 ? out : undefined
  }
  const isFrameHeaderPurged = (frame: unknown, serverId: string, seqAtStart: number | undefined): boolean => {
    if (seqAtStart === undefined || !isPlainObject(frame) || !isPlainObject(frame.header)) return false
    const header = frame.header
    if (typeof header.id === 'string' && isPurgedSince(serverId, header.id, seqAtStart)) return true
    for (const parentId of attachedParentIdsOfHeader(header)) {
      if (isPurgedSince(serverId, parentId, seqAtStart)) return true
    }
    return false
  }
  const filterAndLearnSessionListItems = (
    items: readonly unknown[],
    serverId: string,
    seqAtStart: number,
  ): { items: unknown[]; dropped: boolean } => {
    const batchChildrenByParent = new Map<string, Set<string>>()
    const parsedMeta: Array<{ id: string | undefined; parents: string[] }> = new Array(items.length)
    const purgedInBatch = new Set<string>()
    const queue: string[] = []
    const enqueuePurged = (id: string): void => {
      if (!purgedInBatch.has(id)) {
        purgedInBatch.add(id)
        queue.push(id)
      }
    }
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      if (!isPlainObject(item)) {
        parsedMeta[i] = { id: undefined, parents: [] }
        continue
      }
      const id = sessionItemId(item)
      const parents = attachedParentIdsOfSessionItem(item)
      parsedMeta[i] = { id, parents }
      if (id === undefined) continue
      if (isPurgedSince(serverId, id, seqAtStart)) enqueuePurged(id)
      for (const parentId of parents) {
        let children = batchChildrenByParent.get(parentId)
        if (children === undefined) {
          children = new Set<string>()
          batchChildrenByParent.set(parentId, children)
        }
        children.add(id)
        if (isPurgedSince(serverId, parentId, seqAtStart)) {
          enqueuePurged(parentId)
          enqueuePurged(id)
        }
      }
    }
    const serverPrefix = `${serverId}\0`
    while (queue.length > 0) {
      const current = queue.pop()!
      const batchChildren = batchChildrenByParent.get(current)
      if (batchChildren !== undefined) {
        for (const childId of batchChildren) enqueuePurged(childId)
      }
      const knownChildren = attachedChildrenByParent.get(`${serverPrefix}${current}`)
      if (knownChildren !== undefined) {
        for (const childId of knownChildren) enqueuePurged(childId)
      }
    }
    let dropped = false
    const kept: unknown[] = []
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      const meta = parsedMeta[i]
      if (meta.id !== undefined && purgedInBatch.has(meta.id)) {
        dropped = true
        continue
      }
      kept.push(item)
      if (meta.id !== undefined && meta.parents.length > 0) {
        recordAttachedParents(serverId, meta.id, meta.parents)
      }
    }
    return { items: dropped ? kept : [...items], dropped }
  }
  const filterSessionListSince = (remoteResult: unknown, serverId: string, seqAtStart: number): unknown => {
    if (!isPlainObject(remoteResult) || !Array.isArray(remoteResult.items)) return remoteResult
    const { items, dropped } = filterAndLearnSessionListItems(remoteResult.items, serverId, seqAtStart)
    return dropped ? { ...remoteResult, items } : remoteResult
  }
  const createLinkedAbort = (
    external?: AbortSignal,
  ): { signal: AbortSignal; abort: () => void; dispose: () => void } => {
    const controller = new AbortController()
    if (external === undefined) {
      return { signal: controller.signal, abort: () => controller.abort(), dispose: () => {} }
    }
    const onAbort = (): void => controller.abort()
    if (external.aborted) controller.abort()
    else external.addEventListener('abort', onAbort, { once: true })
    return {
      signal: controller.signal,
      abort: () => controller.abort(),
      dispose: () => external.removeEventListener('abort', onAbort),
    }
  }
  const bumpSessionInvalidationEpoch = (serverId: string, sessionId: string): void => {
    const key = `${serverId}\0${sessionId}`
    sessionInvalidationEpoch.set(key, (sessionInvalidationEpoch.get(key) ?? 0) + 1)
  }
  const getServerInvalidationEpoch = (serverId: string): number => serverInvalidationEpoch.get(serverId) ?? 0
  const getServerFollowInvalidationEpoch = (serverId: string): number => serverFollowInvalidationEpoch.get(serverId) ?? 0
  const bumpServerInvalidationEpoch = (serverId: string): void => {
    serverInvalidationEpoch.set(serverId, (serverInvalidationEpoch.get(serverId) ?? 0) + 1)
  }
  const bumpServerFollowInvalidationEpoch = (serverId: string): void => {
    serverFollowInvalidationEpoch.set(serverId, (serverFollowInvalidationEpoch.get(serverId) ?? 0) + 1)
  }
  const mergeUniqueParts = (groups: ReadonlyArray<ReadonlyArray<VirtualParts>>): VirtualParts[] => {
    const seen = new Set<string>()
    const out: VirtualParts[] = []
    for (const group of groups) {
      for (const parts of group) {
        const key = `${parts.serverId}\0${parts.id}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push(parts)
      }
    }
    return out
  }
  const sessionPartsOfAddress = (serverId: string, address: unknown): VirtualParts[] => {
    const normalized = normalizeSessionAddress(address)
    if (normalized === undefined) return []
    const out: VirtualParts[] = [{ serverId, id: normalized.sessionId }]
    if (normalized.parentSessionId !== undefined && normalized.parentSessionId !== normalized.sessionId) {
      out.push({ serverId, id: normalized.parentSessionId })
    }
    return out
  }
  const isAnySessionClosed = (targets: ReadonlyArray<VirtualParts>): boolean =>
    targets.some((parts) => closedSessions.has(toVirtual(parts.serverId, parts.id)))
  const snapshotInvalidationEpochs = (
    serverId: string,
    targets: ReadonlyArray<VirtualParts>,
  ): { serverId: string; serverEpoch: number; sessions: Array<{ key: string; epoch: number }> } => ({
    serverId,
    serverEpoch: serverInvalidationEpoch.get(serverId) ?? 0,
    sessions: targets.map((parts) => {
      const key = `${parts.serverId}\0${parts.id}`
      return { key, epoch: sessionInvalidationEpoch.get(key) ?? 0 }
    }),
  })
  const hasInvalidatedSince = (snapshot: {
    serverId: string
    serverEpoch: number
    sessions: Array<{ key: string; epoch: number }>
  }): boolean =>
    (serverInvalidationEpoch.get(snapshot.serverId) ?? 0) !== snapshot.serverEpoch ||
    snapshot.sessions.some((entry) => (sessionInvalidationEpoch.get(entry.key) ?? 0) !== entry.epoch)
  const closedClearWaiters = new Map<string, Set<() => void>>()
  const addClosedClearWaiter = (virtualIds: readonly string[], waiter: () => void): (() => void) => {
    for (const vid of virtualIds) {
      let bucket = closedClearWaiters.get(vid)
      if (bucket === undefined) {
        bucket = new Set<() => void>()
        closedClearWaiters.set(vid, bucket)
      }
      bucket.add(waiter)
    }
    return () => {
      for (const vid of virtualIds) {
        const bucket = closedClearWaiters.get(vid)
        if (bucket === undefined) continue
        bucket.delete(waiter)
        if (bucket.size === 0) closedClearWaiters.delete(vid)
      }
    }
  }
  const notifyClosedCleared = (virtualIds: Iterable<string>): void => {
    const toWake = new Set<() => void>()
    for (const vid of virtualIds) {
      const bucket = closedClearWaiters.get(vid)
      if (bucket === undefined) continue
      for (const waiter of bucket) toWake.add(waiter)
    }
    for (const waiter of toWake) waiter()
  }
  type RemoteSessionCwd = {
    serverId: string
    sessionId: string
    cwd?: string
    hostId?: string
    execCwd?: string
    attachedParentIds?: readonly string[]
  }
  type RemoteFileScope = { serverId: string; sessionId: string; hostId?: string }
  const remoteSessionCwds = new Map<string, RemoteSessionCwd>()
  const remoteArchivedByServer = new Map<string, Set<string>>()
  const activeWorkspaceLegsByServer = new Map<string, number>()
  interface SideWorkspacePaths {
    items: Map<string, WorkspacePathItemLike>
    environments: Map<string, WorkspaceEnvironmentLike>
  }
  let nextLocalFollowSubId = 1
  const activeLocalFollowSubs = new Map<number, boolean>()
  const localWorkspacePaths: SideWorkspacePaths = { items: new Map(), environments: new Map() }
  type LocalWorkingDirectoryState =
    | { readonly kind: 'sequenced'; readonly value: string | undefined; readonly seq: number }
    | { readonly kind: 'cached'; readonly value: string | undefined }
  interface LocalSessionDirEntry {
    cwd?: string
    workingDirectory?: LocalWorkingDirectoryState
    durableSubagent?: boolean
    parentSessionId?: string
  }
  const localSessionDirsById = new Map<string, LocalSessionDirEntry>()
  let localSessionMutationSeq = 0
  let localSessionListCallSeq = 0
  let lastAppliedFullListCallSeq = -1
  const localSessionEventSeqById = new Map<string, number>()
  const localSessionRemovedAtSeq = new Map<string, number>()
  const localSessionLifecycleGen = new Map<string, number>()
  const localSessionProjWriteGen = new Map<string, number>()
  const remoteWorkspacePathsByServer = new Map<string, SideWorkspacePaths>()
  const LOCAL_SAVED_PATH_TTL_MS = 15 * 60_000
  const MAX_LOCAL_SAVED_PATHS = 256
  const WIN32_LOCAL_PATH_RE = /^[A-Za-z]:[\\/]|^\\\\/
  const DARWIN_PRIVATE_LINK_RE = /^\/private\/(var|tmp|etc)(?=\/|$)/i
  const localSavedPaths = new Map<string, number>()
  const isLocalTrackedSessionId = (sessionId: unknown): sessionId is string =>
    typeof sessionId === 'string' && sessionId !== '' && !isVirtual(sessionId)
  const isFiniteSeq = (raw: unknown): raw is number =>
    typeof raw === 'number' && Number.isFinite(raw)
  const normalizeNonEmptyPath = (raw: unknown): string | undefined =>
    typeof raw === 'string' && raw !== '' ? raw : undefined
  const bumpSessionMutationSeq = (sessionId: string): number => {
    const seq = ++localSessionMutationSeq
    localSessionEventSeqById.set(sessionId, seq)
    return seq
  }
  const bumpSessionLifecycleGen = (sessionId: string): void => {
    localSessionLifecycleGen.set(sessionId, (localSessionLifecycleGen.get(sessionId) ?? 0) + 1)
  }
  const bumpSessionProjWriteGen = (sessionId: string): void => {
    localSessionProjWriteGen.set(sessionId, (localSessionProjWriteGen.get(sessionId) ?? 0) + 1)
  }
  const extractParentSessionId = (record: Record<string, unknown>): string | undefined => {
    for (const key of ['parentSessionId', 'parentSession', 'parentId'] as const) {
      const candidate = record[key]
      if (isLocalTrackedSessionId(candidate)) return candidate
    }
    return undefined
  }
  const setEntryWithoutWorkingDirectory = (sessionId: string, prev: LocalSessionDirEntry): void => {
    const next: LocalSessionDirEntry = {}
    if (prev.cwd !== undefined) next.cwd = prev.cwd
    if (prev.durableSubagent === true) next.durableSubagent = true
    if (prev.parentSessionId !== undefined) next.parentSessionId = prev.parentSessionId
    if (Object.keys(next).length > 0) localSessionDirsById.set(sessionId, next)
    else localSessionDirsById.delete(sessionId)
  }
  const noteLocalSessionMeta = (
    sessionId: unknown,
    durableSubagent: boolean | undefined,
    parentSessionId: string | undefined,
  ): void => {
    if (!isLocalTrackedSessionId(sessionId)) return
    const prev = localSessionDirsById.get(sessionId)
    const nextDurable = durableSubagent === true || prev?.durableSubagent === true
    const nextParent = parentSessionId !== undefined ? parentSessionId : prev?.parentSessionId
    if (!nextDurable && nextParent === undefined) return
    if (prev?.durableSubagent === (nextDurable ? true : undefined) && prev?.parentSessionId === nextParent) return
    const next: LocalSessionDirEntry = { ...prev }
    if (nextDurable) next.durableSubagent = true
    if (nextParent !== undefined) next.parentSessionId = nextParent
    localSessionDirsById.set(sessionId, next)
  }
  const noteLocalSessionCwd = (sessionId: unknown, rawCwd: unknown): void => {
    if (!isLocalTrackedSessionId(sessionId)) return
    const cwd = normalizeNonEmptyPath(rawCwd)
    if (cwd === undefined) return
    const prev = localSessionDirsById.get(sessionId)
    localSessionDirsById.set(sessionId, { ...prev, cwd })
  }
  const applySequencedWorkingDirectory = (sessionId: unknown, rawValue: unknown, seq: unknown): void => {
    if (!isLocalTrackedSessionId(sessionId) || !isFiniteSeq(seq)) return
    const prev = localSessionDirsById.get(sessionId)
    if (prev?.workingDirectory?.kind === 'sequenced' && seq <= prev.workingDirectory.seq) return
    const value = normalizeNonEmptyPath(rawValue)
    localSessionDirsById.set(sessionId, {
      ...prev,
      workingDirectory: { kind: 'sequenced', value, seq },
    })
    bumpSessionProjWriteGen(sessionId)
  }
  const applyCachedWorkingDirectory = (sessionId: unknown, rawValue: unknown): void => {
    if (!isLocalTrackedSessionId(sessionId)) return
    const prev = localSessionDirsById.get(sessionId)
    if (prev?.workingDirectory?.kind === 'sequenced') return
    const value = normalizeNonEmptyPath(rawValue)
    if (value === undefined) {
      if (prev?.workingDirectory?.kind !== 'cached') return
      setEntryWithoutWorkingDirectory(sessionId, prev)
      bumpSessionProjWriteGen(sessionId)
      return
    }
    localSessionDirsById.set(sessionId, {
      ...prev,
      workingDirectory: { kind: 'cached', value },
    })
    bumpSessionProjWriteGen(sessionId)
  }
  const clearCachedWorkingDirectory = (sessionId: unknown): void => {
    if (!isLocalTrackedSessionId(sessionId)) return
    const prev = localSessionDirsById.get(sessionId)
    if (prev === undefined || prev.workingDirectory?.kind === 'sequenced') return
    setEntryWithoutWorkingDirectory(sessionId, prev)
    bumpSessionProjWriteGen(sessionId)
  }
  const seedWorkingDirectory = (sessionId: unknown, values: Record<string, unknown>, asOfSeq: number): void => {
    if (!isLocalTrackedSessionId(sessionId) || !isFiniteSeq(asOfSeq)) return
    const prev = localSessionDirsById.get(sessionId)
    if (prev?.workingDirectory?.kind === 'cached') {
      setEntryWithoutWorkingDirectory(sessionId, prev)
      bumpSessionProjWriteGen(sessionId)
    }
    if (Object.prototype.hasOwnProperty.call(values, 'workingDirectory')) {
      applySequencedWorkingDirectory(sessionId, values.workingDirectory, asOfSeq)
      return
    }
    const current = localSessionDirsById.get(sessionId)
    if (current?.workingDirectory?.kind === 'sequenced' && current.workingDirectory.seq > asOfSeq) return
    localSessionDirsById.set(sessionId, {
      ...current,
      workingDirectory: { kind: 'sequenced', value: undefined, seq: asOfSeq },
    })
    bumpSessionProjWriteGen(sessionId)
  }
  const applyProjectionBlock = (
    sessionId: unknown,
    block: unknown,
    mode: 'list' | 'seed',
    preserveCached = false,
  ): void => {
    if (!isLocalTrackedSessionId(sessionId) || !isPlainObject(block)) return
    if (block.kind === 'sequenced' && isFiniteSeq(block.asOfSeq) && isPlainObject(block.values)) {
      if (mode === 'seed') {
        seedWorkingDirectory(sessionId, block.values, block.asOfSeq)
      } else if (Object.prototype.hasOwnProperty.call(block.values, 'workingDirectory')) {
        applySequencedWorkingDirectory(sessionId, block.values.workingDirectory, block.asOfSeq)
      }
      return
    }
    if ((block.kind === 'cached' || block.kind === 'migration-required') && isPlainObject(block.values)) {
      if (!preserveCached && Object.prototype.hasOwnProperty.call(block.values, 'workingDirectory')) {
        applyCachedWorkingDirectory(sessionId, block.values.workingDirectory)
      }
      return
    }
    if (isFiniteSeq(block.asOfSeq) && isPlainObject(block.values)) {
      seedWorkingDirectory(sessionId, block.values, block.asOfSeq)
      return
    }
    const values = isPlainObject(block.values) ? block.values : block
    if (!preserveCached && Object.prototype.hasOwnProperty.call(values, 'workingDirectory')) {
      applyCachedWorkingDirectory(sessionId, values.workingDirectory)
    }
  }
  const deleteLocalSessionEntry = (sessionId: string, removedAtSeq: number | undefined): void => {
    localSessionDirsById.delete(sessionId)
    bumpSessionLifecycleGen(sessionId)
    bumpSessionProjWriteGen(sessionId)
    if (removedAtSeq !== undefined) {
      localSessionRemovedAtSeq.set(sessionId, removedAtSeq)
    }
  }
  const pruneMissingLocalSessions = (seen: ReadonlySet<string>, listStartSeq: number | undefined): void => {
    for (const [existingId, existingEntry] of [...localSessionDirsById.entries()]) {
      if (seen.has(existingId)) continue
      if (listStartSeq !== undefined && (localSessionEventSeqById.get(existingId) ?? -1) > listStartSeq) continue
      if (existingEntry.durableSubagent === true) continue
      deleteLocalSessionEntry(existingId, undefined)
    }
    for (const [existingId, existingEntry] of [...localSessionDirsById.entries()]) {
      if (seen.has(existingId)) continue
      if (listStartSeq !== undefined && (localSessionEventSeqById.get(existingId) ?? -1) > listStartSeq) continue
      if (existingEntry.durableSubagent !== true) continue
      if (
        existingEntry.parentSessionId !== undefined &&
        !seen.has(existingEntry.parentSessionId) &&
        !localSessionDirsById.has(existingEntry.parentSessionId)
      ) {
        deleteLocalSessionEntry(existingId, undefined)
      }
    }
  }
  const removeLocalSession = (sessionId: unknown, reason: 'event-removed' | 'delete'): void => {
    if (!isLocalTrackedSessionId(sessionId)) return
    const entry = localSessionDirsById.get(sessionId)
    if (reason === 'event-removed' && entry?.durableSubagent === true) return
    const seq = bumpSessionMutationSeq(sessionId)
    deleteLocalSessionEntry(sessionId, seq)
    if (reason === 'delete') {
      for (const [childId, childEntry] of [...localSessionDirsById.entries()]) {
        if (childEntry.durableSubagent === true && childEntry.parentSessionId === sessionId) {
          const childSeq = bumpSessionMutationSeq(childId)
          deleteLocalSessionEntry(childId, childSeq)
        }
      }
    }
  }
  const noteLocalEventFrame = (frame: unknown): void => {
    if (!installed || !isPlainObject(frame) || frame.type !== 'emit' || !Array.isArray(frame.args)) return
    if (frame.event === 'api-session/added') {
      const summary = frame.args[0]
      if (!isPlainObject(summary)) return
      const id = sessionItemId(summary)
      if (!isLocalTrackedSessionId(id)) return
      bumpSessionMutationSeq(id)
      localSessionRemovedAtSeq.delete(id)
      if (summary.origin === 'subagent') {
        noteLocalSessionMeta(id, true, extractParentSessionId(summary))
      }
      noteLocalSessionCwd(id, summary.cwd)
      if (isPlainObject(summary.projections)) {
        applyProjectionBlock(id, summary.projections, 'list')
      }
      return
    }
    if (frame.event === 'api-session/removed') {
      removeLocalSession(frame.args[0], 'event-removed')
    }
  }
  const noteLocalSessionRow = (
    id: string,
    row: Record<string, unknown>,
    preserveExisting = false,
  ): void => {
    if (row.origin === 'subagent') {
      noteLocalSessionMeta(id, true, extractParentSessionId(row))
    }
    const prev = localSessionDirsById.get(id)
    if (!preserveExisting || prev?.cwd === undefined) {
      noteLocalSessionCwd(id, row.cwd)
    }
    const preserveCached = preserveExisting && prev?.workingDirectory !== undefined
    if (isPlainObject(row.projections)) {
      applyProjectionBlock(id, row.projections, 'list', preserveCached)
    } else if (!preserveCached && isPlainObject(row.projectionValues) && Object.prototype.hasOwnProperty.call(row.projectionValues, 'workingDirectory')) {
      applyCachedWorkingDirectory(id, row.projectionValues.workingDirectory)
    } else if (!preserveCached && Object.prototype.hasOwnProperty.call(row, 'workingDirectory')) {
      applyCachedWorkingDirectory(id, row.workingDirectory)
    }
  }
  const noteLocalSessionListResult = (
    localResult: unknown,
    args: unknown,
    listStartSeq: number,
    listCallSeq: number,
  ): void => {
    if (!installed || !isPlainObject(localResult) || !Array.isArray(localResult.items)) return
    const request = isPlainObject(args)
      ? (isPlainObject(args._request) ? args._request : isPlainObject(args.request) ? args.request : args)
      : undefined
    const hasFilter = request !== undefined && Object.keys(request).some((key) => request[key] !== undefined)
    const hasMore = (typeof localResult.nextCursor === 'string' && localResult.nextCursor !== '') || localResult.hasMore === true
    const fullSnapshot = !hasFilter && !hasMore
    if (fullSnapshot) {
      if (listCallSeq < lastAppliedFullListCallSeq) return
      lastAppliedFullListCallSeq = listCallSeq
    }
    const seen = new Set<string>()
    for (const item of localResult.items) {
      if (!isPlainObject(item)) continue
      const id = sessionItemId(item)
      if (!isLocalTrackedSessionId(id)) continue
      if ((localSessionRemovedAtSeq.get(id) ?? -1) > listStartSeq) continue
      seen.add(id)
      const mutatedSinceStart = (localSessionEventSeqById.get(id) ?? -1) > listStartSeq
      noteLocalSessionRow(id, item, mutatedSinceStart)
    }
    if (fullSnapshot) {
      pruneMissingLocalSessions(seen, listStartSeq)
    }
  }
  const noteLocalControlSessionFrame = (frame: unknown): void => {
    if (!installed || !isPlainObject(frame)) return
    if (frame.type === 'baseline' || frame.type === 'replace') {
      const value = isPlainObject(frame.value) ? frame.value : undefined
      if (value === undefined) return
      const rows = Array.isArray(value.items)
        ? value.items
        : Array.isArray(value.sessions)
          ? value.sessions
          : undefined
      if (rows !== undefined) {
        const seen = new Set<string>()
        for (const row of rows) {
          if (!isPlainObject(row)) continue
          const id = sessionItemId(row)
          if (!isLocalTrackedSessionId(id)) continue
          seen.add(id)
          noteLocalSessionRow(id, row)
        }
        pruneMissingLocalSessions(seen, undefined)
      }
      if (isPlainObject(value.projections)) {
        for (const [sessionId, record] of Object.entries(value.projections)) {
          if (!isLocalTrackedSessionId(sessionId) || !isPlainObject(record)) continue
          noteLocalSessionCwd(sessionId, record.cwd)
          applyProjectionBlock(sessionId, record, 'seed')
        }
      }
      return
    }
    if (frame.type === 'projection' && typeof frame.sessionId === 'string' && frame.sessionId !== '') {
      const changes = controlProjectionChanges(frame)
      if (changes === undefined) return
      const seq = isFiniteSeq(frame.seq) ? frame.seq : undefined
      for (const change of changes) {
        if (change.key !== 'workingDirectory') continue
        if (seq !== undefined) applySequencedWorkingDirectory(frame.sessionId, change.value, seq)
        else applyCachedWorkingDirectory(frame.sessionId, change.value)
      }
    }
  }
  const noteLocalSessionFollowFrame = (
    frame: unknown,
    fallbackSessionId: string,
    isSubagentFollow = false,
    followParentSessionId?: string,
  ): void => {
    if (!installed || !isPlainObject(frame)) return
    if (frame.type === 'snapshot') {
      const header = isPlainObject(frame.header) ? frame.header : undefined
      const sessionId = header !== undefined && typeof header.id === 'string' && header.id !== ''
        ? header.id
        : fallbackSessionId
      if (!isLocalTrackedSessionId(sessionId)) return
      const isSubagent = isSubagentFollow || header?.origin === 'subagent'
      if (isSubagent) {
        const parentId = followParentSessionId ?? (header !== undefined ? extractParentSessionId(header) : undefined)
        noteLocalSessionMeta(sessionId, true, parentId)
      }
      noteLocalSessionCwd(sessionId, header?.cwd)
      if (isPlainObject(frame.projections)) {
        applyProjectionBlock(sessionId, frame.projections, 'seed')
      } else if (isPlainObject(frame.projectionValues)) {
        if (Object.prototype.hasOwnProperty.call(frame.projectionValues, 'workingDirectory')) {
          applyCachedWorkingDirectory(sessionId, frame.projectionValues.workingDirectory)
        }
      } else if (isPlainObject(frame.values)) {
        if (isFiniteSeq(frame.asOfSeq)) seedWorkingDirectory(sessionId, frame.values, frame.asOfSeq)
        else if (Object.prototype.hasOwnProperty.call(frame.values, 'workingDirectory')) {
          applyCachedWorkingDirectory(sessionId, frame.values.workingDirectory)
        }
      }
      return
    }
    if (frame.type === 'projection' || frame.type === 'projections') {
      const sessionId = typeof frame.sessionId === 'string' && frame.sessionId !== ''
        ? frame.sessionId
        : fallbackSessionId
      if (!isLocalTrackedSessionId(sessionId)) return
      if (isSubagentFollow) {
        noteLocalSessionMeta(sessionId, true, followParentSessionId)
      }
      const changes = controlProjectionChanges(frame)
      if (changes !== undefined) {
        const seq = isFiniteSeq(frame.seq) ? frame.seq : undefined
        for (const change of changes) {
          if (change.key !== 'workingDirectory') continue
          if (seq !== undefined) applySequencedWorkingDirectory(sessionId, change.value, seq)
          else applyCachedWorkingDirectory(sessionId, change.value)
        }
        return
      }
      if (isPlainObject(frame.projections)) {
        applyProjectionBlock(sessionId, frame.projections, 'seed')
      } else if (isFiniteSeq(frame.asOfSeq) && isPlainObject(frame.values)) {
        seedWorkingDirectory(sessionId, frame.values, frame.asOfSeq)
      } else {
        const values = isPlainObject(frame.values)
          ? frame.values
          : isPlainObject(frame.projectionValues)
            ? frame.projectionValues
            : undefined
        if (values !== undefined && Object.prototype.hasOwnProperty.call(values, 'workingDirectory')) {
          const seq = isFiniteSeq(frame.seq) ? frame.seq : undefined
          if (seq !== undefined) applySequencedWorkingDirectory(sessionId, values.workingDirectory, seq)
          else applyCachedWorkingDirectory(sessionId, values.workingDirectory)
        }
      }
    }
  }
  async function* observeLocalSessionFollow(
    local: AsyncIterable<unknown>,
    fallbackSessionId: string,
    capturedLifecycleGen: number,
    signal: AbortSignal | undefined,
    isSubagentFollow = false,
    followParentSessionId?: string,
    capturedParentLifecycleGen?: number,
  ): AsyncGenerator<unknown, void, undefined> {
    for await (const frame of local) {
      if (
        installed &&
        signal?.aborted !== true &&
        (localSessionLifecycleGen.get(fallbackSessionId) ?? 0) === capturedLifecycleGen &&
        (followParentSessionId === undefined ||
          (localSessionLifecycleGen.get(followParentSessionId) ?? 0) === capturedParentLifecycleGen)
      ) {
        noteLocalSessionFollowFrame(frame, fallbackSessionId, isSubagentFollow, followParentSessionId)
      }
      yield frame
    }
  }
  const observeRpcResult = (
    result: unknown,
    onOk: (res: Record<string, unknown>) => void,
    signal?: AbortSignal,
  ): unknown => {
    if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
      return (result as Promise<unknown>).then((resolved) => {
        if (installed && signal?.aborted !== true && isPlainObject(resolved) && resolved.ok === true) onOk(resolved)
        return resolved
      })
    }
    if (installed && signal?.aborted !== true && isPlainObject(result) && result.ok === true) onOk(result)
    return result
  }
  const canonicalizeSavedPath = (rawPath: string): string | undefined => {
    if (typeof rawPath !== 'string' || rawPath.trim() === '') return undefined
    const cleaned = rawPath
    if (cleaned.length > 4096 || /[\u0000-\u001f\u007f]/.test(cleaned)) return undefined
    const effectivePlatform: RemotePlatform = WIN32_LOCAL_PATH_RE.test(cleaned)
      ? 'win32'
      : localPlatform === 'darwin'
        ? 'darwin'
        : 'linux'
    if (effectivePlatform === 'win32') {
      const normalized = cleaned.replace(/\//g, '\\')
      const drive = /^[A-Za-z]:\\/.exec(normalized)
      const unc = drive === null ? /^\\\\([^\\]+)\\([^\\]+)/.exec(normalized) : null
      if (drive === null && unc === null) return undefined
      const rootPrefix = drive !== null ? drive[0] : `${unc![0]}\\`
      const rest = normalized.slice(rootPrefix.length)
      const segs: string[] = []
      for (const part of rest.split('\\')) {
        if (part === '' || part === '.') continue
        if (part === '..') segs.pop()
        else segs.push(part)
      }
      if (segs.length === 0) return undefined
      return (rootPrefix + segs.join('\\')).toLowerCase()
    }
    if (!cleaned.startsWith('/')) return undefined
    const folded = effectivePlatform === 'darwin' ? cleaned.replace(DARWIN_PRIVATE_LINK_RE, '/$1') : cleaned
    const segs: string[] = []
    for (const part of folded.split('/')) {
      if (part === '' || part === '.') continue
      if (part === '..') segs.pop()
      else segs.push(part)
    }
    if (segs.length === 0) return undefined
    const out = `/${segs.join('/')}`
    return effectivePlatform === 'darwin' ? out.toLowerCase() : out
  }
  const pruneExpiredSavedPaths = (nowMs: number): void => {
    for (const [key, expiresAt] of localSavedPaths) {
      if (expiresAt <= nowMs) localSavedPaths.delete(key)
    }
  }
  const noteLocalSavedPath = (savedPath: string): void => {
    const key = canonicalizeSavedPath(savedPath)
    if (key === undefined) return
    const nowMs = clock.now()
    pruneExpiredSavedPaths(nowMs)
    localSavedPaths.delete(key)
    while (localSavedPaths.size >= MAX_LOCAL_SAVED_PATHS) {
      const oldest = localSavedPaths.keys().next()
      if (oldest.done === true) break
      localSavedPaths.delete(oldest.value)
    }
    localSavedPaths.set(key, nowMs + LOCAL_SAVED_PATH_TTL_MS)
  }
  const isTrustedLocalSavedPath = (candidatePath: string): boolean => {
    if (localSavedPaths.size === 0) return false
    const key = canonicalizeSavedPath(candidatePath)
    if (key === undefined) return false
    const expiresAt = localSavedPaths.get(key)
    if (expiresAt === undefined) return false
    if (expiresAt <= clock.now()) {
      localSavedPaths.delete(key)
      return false
    }
    return true
  }
  const clearLocalWorkspaceState = (): void => {
    localWorkspacePaths.items.clear()
    localWorkspacePaths.environments.clear()
  }
  const hasLiveLocalBaseline = (): boolean => {
    if (activeLocalFollowSubs.size === 0) return false
    for (const seen of activeLocalFollowSubs.values()) {
      if (seen) return true
    }
    return false
  }
  const remoteHostPlatformOf = (serverId: string): RemotePlatform | undefined => {
    const rawPlatform = pool !== undefined
      ? pool.getByServerId(serverId)?.client.handshakeInfo?.hostPlatform
      : relayIdentityOf(singleRelay)?.serverId === serverId
        ? singleRelay.handshakeInfo?.hostPlatform
        : undefined
    return typeof rawPlatform === 'string' && rawPlatform !== '' ? rawPlatform : undefined
  }
  const normalizeWorkspacePathItem = (record: Record<string, unknown>): WorkspacePathItemLike => ({
    workspaceId: record.workspaceId as string,
    ...(typeof record.path === 'string' && record.path !== '' ? { path: record.path } : {}),
    ...(typeof record.defaultEnvironmentId === 'string' && record.defaultEnvironmentId !== ''
      ? { defaultEnvironmentId: record.defaultEnvironmentId }
      : {}),
  })
  const normalizeWorkspaceEnvironment = (record: Record<string, unknown>): WorkspaceEnvironmentLike => {
    const resources: Array<{ kind: string; path?: string }> = []
    if (Array.isArray(record.resources)) {
      for (const entry of record.resources) {
        if (!isPlainObject(entry) || typeof entry.kind !== 'string') continue
        if (typeof entry.path === 'string' && entry.path !== '') {
          resources.push({ kind: entry.kind, path: entry.path })
        }
      }
    }
    return {
      environmentId: record.environmentId as string,
      resources,
    }
  }
  const applyWorkspacePathFrame = (target: SideWorkspacePaths, frame: unknown): boolean => {
    if (!isPlainObject(frame)) return false
    switch (frame.type) {
      case 'baseline':
      case 'replace': {
        if (!isPlainObject(frame.value) || !Array.isArray(frame.value.items)) return false
        target.items.clear()
        for (const item of frame.value.items) {
          if (isPlainObject(item) && typeof item.workspaceId === 'string' && item.workspaceId !== '') {
            target.items.set(item.workspaceId, normalizeWorkspacePathItem(item))
          }
        }
        if (Array.isArray(frame.value.environments)) {
          target.environments.clear()
          for (const env of frame.value.environments) {
            if (isPlainObject(env) && typeof env.environmentId === 'string' && env.environmentId !== '') {
              target.environments.set(env.environmentId, normalizeWorkspaceEnvironment(env))
            }
          }
        }
        return true
      }
      case 'upsert': {
        if (isPlainObject(frame.workspace) && typeof frame.workspace.workspaceId === 'string' && frame.workspace.workspaceId !== '') {
          target.items.set(frame.workspace.workspaceId, normalizeWorkspacePathItem(frame.workspace))
        }
        return false
      }
      case 'remove': {
        if (typeof frame.workspaceId === 'string' && frame.workspaceId !== '') {
          target.items.delete(frame.workspaceId)
        }
        return false
      }
      case 'environment': {
        if (isPlainObject(frame.environment) && typeof frame.environment.environmentId === 'string' && frame.environment.environmentId !== '') {
          target.environments.set(frame.environment.environmentId, normalizeWorkspaceEnvironment(frame.environment))
        }
        return false
      }
      case 'environmentRemoved': {
        if (typeof frame.environmentId === 'string' && frame.environmentId !== '') {
          target.environments.delete(frame.environmentId)
        }
        return false
      }
      default:
        return false
    }
  }
  const acquireLocalWorkspaceSub = (): LocalWorkspaceSub => {
    const subId = nextLocalFollowSubId++
    activeLocalFollowSubs.set(subId, false)
    return {
      noteFrame(frame: unknown) {
        if (!activeLocalFollowSubs.has(subId)) return
        if (applyWorkspacePathFrame(localWorkspacePaths, frame)) {
          activeLocalFollowSubs.set(subId, true)
        }
      },
      release() {
        if (!activeLocalFollowSubs.delete(subId)) return
        if (activeLocalFollowSubs.size === 0) {
          clearLocalWorkspaceState()
        }
      },
    }
  }
  const recordRemoteWorkspaceFrame = (sid: string, ep: 'workspace/follow' | 'session/control', frame: unknown): void => {
    if (ep !== 'workspace/follow' || sid === '') return
    let side = remoteWorkspacePathsByServer.get(sid)
    if (side === undefined) {
      side = { items: new Map(), environments: new Map() }
      remoteWorkspacePathsByServer.set(sid, side)
    }
    applyWorkspacePathFrame(side, frame)
  }
  const isDisjointRemotePath = (candidatePath: string, trustSavedFile = true): boolean => {
    if (!hasLiveLocalBaseline() || typeof candidatePath !== 'string' || candidatePath === '') return false
    if (trustSavedFile && isTrustedLocalSavedPath(candidatePath)) return false
    const localCollected = collectWorkspaceDirectoryPaths(
      [...localWorkspacePaths.items.values()],
      [...localWorkspacePaths.environments.values()],
    )
    const localRoots = [...localCollected.localPaths, ...localCollected.allRemotePaths]
    for (const entry of localSessionDirsById.values()) {
      if (entry.cwd !== undefined) localRoots.push(entry.cwd)
      if (entry.workingDirectory?.value !== undefined) localRoots.push(entry.workingDirectory.value)
    }
    for (const [sid, side] of remoteWorkspacePathsByServer.entries()) {
      const collected = collectWorkspaceDirectoryPaths([...side.items.values()], [...side.environments.values()])
      const serverRemoteRoots = [...collected.localPaths, ...collected.allRemotePaths]
      if (serverRemoteRoots.length === 0) continue
      if (
        isDisjointRemotePathInRoots(candidatePath, localRoots, serverRemoteRoots, {
          localPlatform,
          remotePlatform: remoteHostPlatformOf(sid),
        })
      ) {
        return true
      }
    }
    return false
  }
  const noteRemoteWorkspaceArchived = (serverId: string, frame: unknown): void => {
    if (serverId === '' || !isPlainObject(frame)) return
    let rawIds: unknown
    if (
      (frame.type === 'baseline' || frame.type === 'replace' || frame.type === 'snapshot') &&
      isPlainObject(frame.value) &&
      Array.isArray(frame.value.archivedSessionIds)
    ) {
      rawIds = frame.value.archivedSessionIds
    } else if (frame.type === 'archived' && Array.isArray(frame.archivedSessionIds)) {
      rawIds = frame.archivedSessionIds
    } else {
      return
    }
    const set = new Set<string>()
    for (const id of rawIds as unknown[]) {
      if (typeof id === 'string' && id !== '') set.add(id)
    }
    remoteArchivedByServer.set(serverId, set)
  }
  const acquireWorkspaceFollowLeg = (serverId: string): RemoteFollowLeg => {
    let active = true
    activeWorkspaceLegsByServer.set(serverId, (activeWorkspaceLegsByServer.get(serverId) ?? 0) + 1)
    return {
      noteFrame(frame: unknown) {
        if (!active || !installed) return
        noteRemoteWorkspaceArchived(serverId, frame)
      },
      release() {
        if (!active) return
        active = false
        const next = (activeWorkspaceLegsByServer.get(serverId) ?? 0) - 1
        if (next <= 0) {
          activeWorkspaceLegsByServer.delete(serverId)
          remoteArchivedByServer.delete(serverId)
        } else {
          activeWorkspaceLegsByServer.set(serverId, next)
        }
      },
    }
  }
  const knownVirtualSessionsByServer = new Map<string, Set<string>>()
  const MAX_KNOWN_VIRTUAL_SESSIONS_PER_SERVER = 2000
  const rememberVirtualSessionId = (virtualId: unknown): void => {
    if (typeof virtualId !== 'string') return
    const parts = fromVirtual(virtualId)
    if (parts === undefined) return
    const canonical = toVirtual(parts.serverId, parts.id)
    let bucket = knownVirtualSessionsByServer.get(parts.serverId)
    if (bucket === undefined) {
      bucket = new Set<string>()
      knownVirtualSessionsByServer.set(parts.serverId, bucket)
    }
    bucket.delete(canonical)
    if (bucket.size >= MAX_KNOWN_VIRTUAL_SESSIONS_PER_SERVER) {
      const oldest = bucket.keys().next()
      if (oldest.done !== true) bucket.delete(oldest.value)
    }
    bucket.add(canonical)
  }
  const eventRemovalSinks = new Set<(serverId: string, virtualIds: readonly string[]) => void>()
  const workspaceSessionRemovalSinks = new Set<(serverId: string, virtualIds: readonly string[]) => void>()
  const deletedRemoteSessionSinks = new Set<(serverId: string, rawSessionIds: readonly string[]) => void>()
  const deletedRemoteSessionsByServer = new Map<string, Set<string>>()
  const offRememberSummary = summarySync.onForwardedSessionIds((ids) => {
    for (const id of ids) rememberVirtualSessionId(id)
  })
  type FollowStopReason = 'removed' | 'revoked' | 'unpaired' | 'model-default-refresh'
  type ActiveFollowModelState = 'none' | 'omitted' | { defaultKey: string }
  interface ActiveRemoteFollowModelHandle {
    setModelState(state: ActiveFollowModelState, yieldedSnapshot: boolean): void
    setReopenDeferred(defer: boolean): boolean
  }
  const activeRemoteFollows = new Map<
    symbol,
    {
      serverId: string
      sessionId: string
      attachedParentIds: Set<string>
      abort: (reason?: FollowStopReason) => void
      unselectedModelState: ActiveFollowModelState
      hasYieldedSnapshot: boolean
      reopenForModelDefault?: () => void
    }
  >()
  interface PeerSeededEntry {
    defaultKey: string
    seq: number | undefined
    clearEpoch: number
    serverEpoch: number
  }
  const peerSeededDefaults = new WeakMap<object, Map<string, PeerSeededEntry>>()
  const defaultPeerSeededDefaults = new Map<string, PeerSeededEntry>()
  const modelSelectionClearEpoch = new Map<string, number>()
  const getPeerSeededMap = (peer: unknown): Map<string, PeerSeededEntry> => {
    if (peer !== null && (typeof peer === 'object' || typeof peer === 'function')) {
      let map = peerSeededDefaults.get(peer)
      if (map === undefined) {
        map = new Map<string, PeerSeededEntry>()
        peerSeededDefaults.set(peer, map)
      }
      return map
    }
    return defaultPeerSeededDefaults
  }
  const clearActiveFollowUnselectedState = (serverId: string, rawSessionId: string): void => {
    for (const rec of activeRemoteFollows.values()) {
      if (rec.serverId === serverId && rec.sessionId === rawSessionId) {
        rec.unselectedModelState = 'none'
      }
    }
  }
  const bumpModelSelectionClearEpoch = (serverId: string, rawSessionId: string): void => {
    const sessionKey = `${serverId}\0${rawSessionId}`
    modelSelectionClearEpoch.set(sessionKey, (modelSelectionClearEpoch.get(sessionKey) ?? 0) + 1)
    clearActiveFollowUnselectedState(serverId, rawSessionId)
  }
  const getPeerSeededEntry = (peer: unknown, serverId: string, rawSessionId: string): PeerSeededEntry | undefined => {
    const sessionKey = `${serverId}\0${rawSessionId}`
    const map = getPeerSeededMap(peer)
    const entry = map.get(sessionKey)
    if (entry === undefined) return undefined
    if (
      entry.clearEpoch !== (modelSelectionClearEpoch.get(sessionKey) ?? 0) ||
      entry.serverEpoch !== getServerInvalidationEpoch(serverId)
    ) {
      map.delete(sessionKey)
      return undefined
    }
    return entry
  }
  const setPeerSeededEntry = (
    peer: unknown,
    serverId: string,
    rawSessionId: string,
    defaultKey: string,
    seq: number | undefined,
  ): void => {
    const sessionKey = `${serverId}\0${rawSessionId}`
    getPeerSeededMap(peer).set(sessionKey, {
      defaultKey,
      seq,
      clearEpoch: modelSelectionClearEpoch.get(sessionKey) ?? 0,
      serverEpoch: getServerInvalidationEpoch(serverId),
    })
  }
  const deletePeerSeededDefaultKey = (peer: unknown, serverId: string, rawSessionId: string): void => {
    getPeerSeededMap(peer).delete(`${serverId}\0${rawSessionId}`)
  }
  const recordPeerAppliedDefault = (
    peer: unknown,
    serverId: string,
    rawSessionId: string,
    defaultKey: string,
    seq: number | undefined,
  ): void => {
    const existing = getPeerSeededEntry(peer, serverId, rawSessionId)
    if (existing !== undefined) {
      if (seq === undefined || existing.seq === undefined || seq <= existing.seq) return
    }
    setPeerSeededEntry(peer, serverId, rawSessionId, defaultKey, seq)
  }
  const recordPeerSeedOmitted = (
    peer: unknown,
    serverId: string,
    rawSessionId: string,
    seq: number | undefined,
  ): void => {
    const existing = getPeerSeededEntry(peer, serverId, rawSessionId)
    if (existing === undefined) return
    if (seq !== undefined && existing.seq !== undefined && existing.seq > seq) return
    deletePeerSeededDefaultKey(peer, serverId, rawSessionId)
  }
  const snapshotModelSelectionSeq = (frame: unknown): number | undefined => {
    if (!isPlainObject(frame) || !isPlainObject(frame.projections)) return undefined
    const seq = frame.projections.asOfSeq
    return typeof seq === 'number' && Number.isSafeInteger(seq) ? seq : undefined
  }
  const needsSameSeqModelSelectionReset = (
    peer: unknown,
    serverId: string,
    rawSessionId: string | undefined,
    currentKey: string | undefined,
    seq: number | undefined,
  ): boolean => {
    if (rawSessionId === undefined || currentKey === undefined) return false
    const prev = getPeerSeededEntry(peer, serverId, rawSessionId)
    if (prev === undefined || prev.defaultKey === currentKey) return false
    return seq === undefined || prev.seq === undefined || seq === prev.seq
  }
  const prepareFollowSnapshotModelSelection = (
    peer: unknown,
    serverId: string,
    snapSessionId: string | undefined,
    frame: unknown,
    currentDefault: unknown,
    followModelHandle?: ActiveRemoteFollowModelHandle,
  ): { action: 'omit-reset' } | { action: 'yield'; remoteDefault: unknown; seededDefaultKey?: string } => {
    const snapSeq = snapshotModelSelectionSeq(frame)
    if (!hasUnselectedModelSelectionInSnapshot(frame)) {
      if (
        snapSessionId !== undefined &&
        isPlainObject(frame) &&
        isPlainObject(frame.projections) &&
        isPlainObject(frame.projections.values)
      ) {
        if (Object.prototype.hasOwnProperty.call(frame.projections.values, 'modelSelection')) {
          bumpModelSelectionClearEpoch(serverId, snapSessionId)
        } else {
          recordPeerSeedOmitted(peer, serverId, snapSessionId, snapSeq)
        }
      }
      followModelHandle?.setModelState('none', true)
      return { action: 'yield', remoteDefault: currentDefault }
    }
    const currentKey = remoteDefaultKeyOf(currentDefault)
    if (needsSameSeqModelSelectionReset(peer, serverId, snapSessionId, currentKey, snapSeq)) {
      if (snapSessionId !== undefined) recordPeerSeedOmitted(peer, serverId, snapSessionId, snapSeq)
      followModelHandle?.setModelState('omitted', true)
      return { action: 'omit-reset' }
    }
    if (currentKey !== undefined) {
      if (snapSessionId !== undefined) recordPeerAppliedDefault(peer, serverId, snapSessionId, currentKey, snapSeq)
      followModelHandle?.setModelState({ defaultKey: currentKey }, true)
      return { action: 'yield', remoteDefault: currentDefault, seededDefaultKey: currentKey }
    }
    if (snapSessionId !== undefined) recordPeerSeedOmitted(peer, serverId, snapSessionId, snapSeq)
    followModelHandle?.setModelState('omitted', true)
    return { action: 'yield', remoteDefault: undefined }
  }
  let lastFollowedSession:
    | { kind: 'remote'; serverId: string; sessionId: string; attachedParentIds: Set<string> }
    | { kind: 'local' }
    | undefined
  const hasSessionIntersection = (ids: ReadonlySet<string>, target: ReadonlySet<string>): boolean => {
    for (const sid of ids) {
      if (target.has(sid)) return true
    }
    return false
  }
  const MAX_REMOTE_SESSION_CWDS = 200
  const attachedChildrenByParent = new Map<string, Set<string>>()
  const recordAttachedParents = (serverId: string, childRawId: unknown, parents: readonly string[] | undefined): void => {
    if (serverId === '' || typeof childRawId !== 'string' || childRawId === '' || parents === undefined || parents.length === 0) {
      return
    }
    const validParents: string[] = []
    for (const parentId of parents) {
      if (typeof parentId !== 'string' || parentId === '' || parentId === childRawId) continue
      if (!validParents.includes(parentId)) validParents.push(parentId)
    }
    if (validParents.length === 0) return
    for (const parentId of validParents) {
      const key = `${serverId}\0${parentId}`
      let children = attachedChildrenByParent.get(key)
      if (children === undefined) {
        children = new Set<string>()
        attachedChildrenByParent.set(key, children)
      }
      children.add(childRawId)
    }
    const existingKey = toVirtual(serverId, childRawId)
    const existing = remoteSessionCwds.get(existingKey)
    if (existing !== undefined) {
      const mergedParents = mergeParentIds(existing.attachedParentIds, validParents)
      if (mergedParents !== undefined && mergedParents.length !== (existing.attachedParentIds?.length ?? 0)) {
        remoteSessionCwds.set(existingKey, {
          ...existing,
          attachedParentIds: mergedParents,
        })
      }
    }
  }
  const parseWorkingDirectoryHost = (value: unknown): { hostId: string; execCwd?: string } | null => {
    if (!isPlainObject(value) || typeof value.id !== 'string' || value.id === '') return null
    const rawHostId = fromVirtual(value.id)?.id ?? value.id
    if (rawHostId === '') return null
    const execCwd = typeof value.cwd === 'string' && value.cwd !== '' ? value.cwd : undefined
    return { hostId: rawHostId, ...(execCwd !== undefined ? { execCwd } : {}) }
  }
  const touchRemoteSessionCwdEntry = (key: string, entry: RemoteSessionCwd): void => {
    remoteSessionCwds.delete(key)
    if (remoteSessionCwds.size >= MAX_REMOTE_SESSION_CWDS) {
      const oldest = remoteSessionCwds.keys().next()
      if (oldest.done !== true) remoteSessionCwds.delete(oldest.value)
    }
    remoteSessionCwds.set(key, entry)
  }
  const recordRemoteSessionHost = (
    serverId: string,
    rawSessionId: unknown,
    hostValue: unknown,
  ): void => {
    if (serverId === '' || typeof rawSessionId !== 'string' || rawSessionId === '') return
    const parsed = parseWorkingDirectoryHost(hostValue)
    const key = toVirtual(serverId, rawSessionId)
    const prev = remoteSessionCwds.get(key)
    if (parsed === null) {
      if (prev === undefined || (prev.hostId === undefined && prev.execCwd === undefined)) return
      if (prev.cwd === undefined && prev.attachedParentIds === undefined) {
        remoteSessionCwds.delete(key)
        return
      }
      const next: RemoteSessionCwd = {
        serverId: prev.serverId,
        sessionId: prev.sessionId,
        ...(prev.cwd !== undefined ? { cwd: prev.cwd } : {}),
        ...(prev.attachedParentIds !== undefined ? { attachedParentIds: prev.attachedParentIds } : {}),
      }
      touchRemoteSessionCwdEntry(key, next)
      return
    }
    const next: RemoteSessionCwd = {
      serverId,
      sessionId: rawSessionId,
      ...(prev?.cwd !== undefined ? { cwd: prev.cwd } : {}),
      hostId: parsed.hostId,
      ...(parsed.execCwd !== undefined ? { execCwd: parsed.execCwd } : {}),
      ...(prev?.attachedParentIds !== undefined ? { attachedParentIds: prev.attachedParentIds } : {}),
    }
    touchRemoteSessionCwdEntry(key, next)
  }
  const filterDeletedRemoteControlFrame = (serverId: string, frame: unknown): unknown | undefined => {
    if (serverId === '' || !isPlainObject(frame)) return frame
    const deleted = deletedRemoteSessionsByServer.get(serverId)
    if (deleted === undefined || deleted.size === 0) return frame
    if (frame.type === 'projection') {
      return typeof frame.sessionId === 'string' && deleted.has(frame.sessionId) ? undefined : frame
    }
    if (frame.type === 'baseline' && isPlainObject(frame.value) && isPlainObject(frame.value.projections)) {
      const projections = frame.value.projections
      let omitted = false
      for (const sid of Object.keys(projections)) {
        if (deleted.has(sid)) {
          omitted = true
          break
        }
      }
      if (!omitted) return frame
      const filteredProjections: Record<string, unknown> = {}
      for (const [sid, rec] of Object.entries(projections)) {
        if (!deleted.has(sid)) filteredProjections[sid] = rec
      }
      return {
        ...frame,
        value: {
          ...frame.value,
          projections: filteredProjections,
        },
      }
    }
    return frame
  }
  const noteRemoteControlWorkingDirectoryHosts = (serverId: string, frame: unknown): void => {
    if (serverId === '' || !isPlainObject(frame)) return
    if (frame.type === 'baseline') {
      const projections =
        isPlainObject(frame.value) && isPlainObject(frame.value.projections)
          ? frame.value.projections
          : undefined
      if (projections === undefined) return
      for (const [sessionId, record] of Object.entries(projections)) {
        if (!isPlainObject(record) || !isPlainObject(record.values)) continue
        if (Object.prototype.hasOwnProperty.call(record.values, 'workingDirectoryHost')) {
          recordRemoteSessionHost(serverId, sessionId, record.values.workingDirectoryHost)
        } else if (remoteSessionCwds.has(toVirtual(serverId, sessionId))) {
          recordRemoteSessionHost(serverId, sessionId, null)
        }
      }
      return
    }
    if (frame.type === 'projection' && typeof frame.sessionId === 'string' && frame.sessionId !== '') {
      const changes = controlProjectionChanges(frame)
      if (changes === undefined) return
      for (const change of changes) {
        if (change.key === 'workingDirectoryHost') {
          recordRemoteSessionHost(serverId, frame.sessionId, change.value)
        }
      }
    }
  }
  const noteRemoteControlModelSelection = (serverId: string, frame: unknown, peer: unknown): void => {
    if (serverId === '' || !isPlainObject(frame)) return
    const currentKey = remoteDefaultKeyOf(remoteDefaultOf(serverId))
    const noteValue = (rawSessionId: string, value: unknown, seq: number): void => {
      if (isUnselectedModelSelection(value)) {
        if (currentKey !== undefined) {
          recordPeerAppliedDefault(peer, serverId, rawSessionId, currentKey, seq)
        }
      } else {
        bumpModelSelectionClearEpoch(serverId, rawSessionId)
      }
    }
    if (frame.type === 'baseline') {
      const projections =
        isPlainObject(frame.value) && isPlainObject(frame.value.projections)
          ? frame.value.projections
          : undefined
      if (projections === undefined) return
      for (const [sessionId, record] of Object.entries(projections)) {
        if (!isPlainObject(record) || !isPlainObject(record.values)) continue
        if (typeof record.asOfSeq !== 'number' || !Number.isSafeInteger(record.asOfSeq) || record.asOfSeq < 0) continue
        if (Object.prototype.hasOwnProperty.call(record.values, 'modelSelection')) {
          noteValue(sessionId, record.values.modelSelection, record.asOfSeq)
        }
      }
      return
    }
    if (
      frame.type === 'projection' &&
      typeof frame.sessionId === 'string' &&
      frame.sessionId !== '' &&
      typeof frame.seq === 'number' &&
      Number.isSafeInteger(frame.seq) &&
      frame.seq >= 0
    ) {
      const changes = controlProjectionChanges(frame)
      if (changes === undefined) return
      for (const change of changes) {
        if (change.key === 'modelSelection') {
          noteValue(frame.sessionId, change.value, frame.seq)
        }
      }
    }
  }
  const noteRemoteFollowSnapshotHost = (
    serverId: string,
    frame: unknown,
    fallbackSessionId?: string,
  ): void => {
    if (serverId === '' || !isPlainObject(frame)) return
    const values =
      isPlainObject(frame.projections) && isPlainObject(frame.projections.values)
        ? frame.projections.values
        : undefined
    if (values === undefined) return
    const sessionId =
      isPlainObject(frame.header) && typeof frame.header.id === 'string' && frame.header.id !== ''
        ? frame.header.id
        : fallbackSessionId
    if (sessionId === undefined || sessionId === '') return
    if (Object.prototype.hasOwnProperty.call(values, 'workingDirectoryHost')) {
      recordRemoteSessionHost(serverId, sessionId, values.workingDirectoryHost)
    } else if (frame.type === 'snapshot' && remoteSessionCwds.has(toVirtual(serverId, sessionId))) {
      recordRemoteSessionHost(serverId, sessionId, null)
    }
  }
  const recordRemoteSessionCwd = (
    serverId: string,
    rawSessionId: unknown,
    cwd: unknown,
    attachedParentIds?: readonly string[],
  ): void => {
    if (typeof rawSessionId !== 'string' || rawSessionId === '') return
    if (attachedParentIds !== undefined && attachedParentIds.length > 0) {
      recordAttachedParents(serverId, rawSessionId, attachedParentIds)
    }
    if (typeof cwd !== 'string' || cwd === '') return
    const key = toVirtual(serverId, rawSessionId)
    const prev = remoteSessionCwds.get(key)
    const mergedParents = mergeParentIds(
      prev?.attachedParentIds,
      attachedParentIds?.filter((id) => id !== rawSessionId),
    )
    touchRemoteSessionCwdEntry(key, {
      serverId,
      sessionId: rawSessionId,
      cwd,
      ...(prev?.hostId !== undefined ? { hostId: prev.hostId } : {}),
      ...(prev?.execCwd !== undefined ? { execCwd: prev.execCwd } : {}),
      ...(mergedParents !== undefined ? { attachedParentIds: mergedParents } : {}),
    })
  }
  const noteRemoteSessionListCwds = (remoteResult: unknown, serverId: string): void => {
    if (!isPlainObject(remoteResult) || !Array.isArray(remoteResult.items)) return
    for (const item of remoteResult.items) {
      if (!isPlainObject(item)) continue
      const id = sessionItemId(item)
      if (id === undefined) continue
      rememberVirtualSessionId(toVirtual(serverId, id))
      recordRemoteSessionCwd(serverId, id, item.cwd, attachedParentIdsOfSessionItem(item))
      const projValues =
        isPlainObject(item.projections) && isPlainObject(item.projections.values)
          ? item.projections.values
          : isPlainObject(item.projectionValues)
            ? item.projectionValues
            : undefined
      if (projValues !== undefined && Object.prototype.hasOwnProperty.call(projValues, 'workingDirectoryHost')) {
        recordRemoteSessionHost(serverId, id, projValues.workingDirectoryHost)
      }
    }
  }
  const serverDshVersion = (serverId: string): string | undefined => {
    if (pool !== undefined) return pool.getByServerId(serverId)?.client.handshakeInfo?.dshVersion
    if (relayIdentityOf(singleRelay)?.serverId === serverId) return singleRelay.handshakeInfo?.dshVersion
    return undefined
  }
  const entryMatchesPath = (rawPath: string, entry: RemoteSessionCwd): boolean =>
    (entry.execCwd !== undefined && pathMatchesCwd(rawPath, entry.execCwd)) ||
    (entry.cwd !== undefined && pathMatchesCwd(rawPath, entry.cwd))
  const scopeOfEntry = (entry: { serverId: string; sessionId: string; hostId?: string }): RemoteFileScope =>
    entry.hostId !== undefined && initialWorkspaceFilesWireStyle(serverDshVersion(entry.serverId)) !== 'path'
      ? { serverId: entry.serverId, sessionId: entry.sessionId, hostId: entry.hostId }
      : { serverId: entry.serverId, sessionId: entry.sessionId }
  const resolveRemoteFileScope = (rawPath: string): RemoteFileScope | undefined => {
    if (typeof rawPath !== 'string' || rawPath === '') return undefined
    let activeRemote: { serverId: string; sessionId: string } | undefined
    const current = getCurrentSession()
    if (current.kind === 'open') {
      const parts = fromVirtual(current.sessionId)
      if (parts !== undefined && lastFollowedSession?.kind !== 'local') {
        activeRemote = { serverId: parts.serverId, sessionId: parts.id }
      }
    }
    if (activeRemote === undefined && lastFollowedSession?.kind === 'remote') {
      activeRemote = { serverId: lastFollowedSession.serverId, sessionId: lastFollowedSession.sessionId }
    }
    if (activeRemote === undefined && activeRemoteFollows.size > 0) {
      const values = [...activeRemoteFollows.values()]
      const last = values[values.length - 1]
      if (last !== undefined) activeRemote = { serverId: last.serverId, sessionId: last.sessionId }
    }
    if (activeRemote !== undefined) {
      const own = remoteSessionCwds.get(toVirtual(activeRemote.serverId, activeRemote.sessionId))
      if (own !== undefined && entryMatchesPath(rawPath, own)) {
        return scopeOfEntry(own)
      }
    }
    const followedVirtuals = new Set([...activeRemoteFollows.values()].map((entry) => toVirtual(entry.serverId, entry.sessionId)))
    let latestMatch: RemoteSessionCwd | undefined
    let followedMatch: RemoteSessionCwd | undefined
    for (const entry of remoteSessionCwds.values()) {
      if (!entryMatchesPath(rawPath, entry)) continue
      latestMatch = entry
      if (followedVirtuals.has(toVirtual(entry.serverId, entry.sessionId))) followedMatch = entry
    }
    if (followedMatch !== undefined) return scopeOfEntry(followedMatch)
    if (latestMatch !== undefined) return scopeOfEntry(latestMatch)
    if (activeRemote !== undefined) {
      const own = remoteSessionCwds.get(toVirtual(activeRemote.serverId, activeRemote.sessionId))
      return scopeOfEntry({
        ...activeRemote,
        ...(own?.hostId !== undefined ? { hostId: own.hostId } : {}),
      })
    }
    return undefined
  }
  const remoteCatalogWaitMs = options.remoteCatalogWaitMs ?? REMOTE_CATALOG_WAIT_MS
  const serverCatalogSlots = new Map<string, ServerCatalogSlot>()
  const getCatalogSlot = (serverId: string): ServerCatalogSlot => {
    let slot = serverCatalogSlots.get(serverId)
    if (slot === undefined) {
      slot = { generation: 0 }
      serverCatalogSlots.set(serverId, slot)
    }
    return slot
  }
  const invalidateCatalog = (
    serverId: string,
    opts?: { keepCached?: boolean; markCachedStale?: boolean },
  ): void => {
    const slot = serverCatalogSlots.get(serverId)
    if (slot === undefined) return
    slot.generation += 1
    slot.inflight = undefined
    if (opts?.keepCached !== true) {
      delete slot.cached
    } else if (opts?.markCachedStale === true && slot.cached !== undefined) {
      slot.cached = { ...slot.cached, stale: true }
    }
  }
  const remoteDefaultOf = (serverId: string): unknown => {
    const cached = serverCatalogSlots.get(serverId)?.cached
    if (cached === undefined || cached.stale === true) return undefined
    return isPlainObject(cached.value) ? cached.value.default : undefined
  }
  const onCatalogDefaultUpdated = (serverId: string, catalogValue: unknown): void => {
    const newKey = remoteDefaultKeyOf(isPlainObject(catalogValue) ? catalogValue.default : undefined)
    if (newKey === undefined) return
    const reopens: Array<() => void> = []
    for (const rec of activeRemoteFollows.values()) {
      if (rec.serverId !== serverId) continue
      if (
        rec.unselectedModelState === 'omitted' ||
        (typeof rec.unselectedModelState === 'object' && rec.unselectedModelState.defaultKey !== newKey)
      ) {
        if (rec.hasYieldedSnapshot && rec.reopenForModelDefault !== undefined) {
          reopens.push(rec.reopenForModelDefault)
        }
      }
    }
    for (const reopen of reopens) reopen()
  }
  const resolveOnlineCatalogTarget = (
    serverId: string,
  ): { identity: MergerIdentity; client: RelayClient; capabilities?: readonly string[] } | undefined => {
    if (pool !== undefined) {
      const entry = pool.getByServerId(serverId)
      if (entry === undefined || entry.serverId === undefined || entry.client.state !== 'online') return undefined
      let capabilities: readonly string[] | undefined
      try {
        capabilities = entry.client.handshakeInfo?.capabilities
      } catch (error) {
        recordFailure('models/catalog', error instanceof RelayError ? error.code : 'internal')
        return undefined
      }
      return {
        identity: { serverId: entry.serverId, serverName: entry.displayName },
        client: entry.client,
        ...(capabilities !== undefined ? { capabilities } : {}),
      }
    }
    if (singleRelay.state !== 'online') return undefined
    const snap = relaySnapshotOf(singleRelay)
    if (snap === undefined || snap.identity.serverId !== serverId) return undefined
    return {
      identity: snap.identity,
      client: singleRelay,
      ...(snap.capabilities !== undefined ? { capabilities: snap.capabilities } : {}),
    }
  }
  const waitCatalogOutcome = (
    promise: Promise<CatalogFetchOutcome>,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<CatalogFetchOutcome | undefined> => {
    if (signal?.aborted === true) return Promise.resolve(undefined)
    if (signal === undefined && !Number.isFinite(timeoutMs)) {
      return promise
    }
    return new Promise<CatalogFetchOutcome | undefined>((resolve) => {
      let settled = false
      let timer: unknown = undefined
      const finish = (outcome: CatalogFetchOutcome | undefined): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) {
          clock.clearTimeout(timer)
          timer = undefined
        }
        if (signal !== undefined) signal.removeEventListener('abort', onAbort)
        resolve(outcome)
      }
      const onAbort = (): void => finish(undefined)
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
      if (Number.isFinite(timeoutMs)) {
        timer = clock.setTimeout(() => finish(undefined), Math.max(0, timeoutMs))
      }
      void promise.then(
        (outcome) => finish(outcome),
        () => finish(undefined),
      )
    })
  }
  const waitCatalogOutcomeWithSignal = (
    promise: Promise<CatalogFetchOutcome>,
    signal: AbortSignal | undefined,
  ): Promise<CatalogFetchOutcome> => {
    if (signal === undefined) return promise
    if (signal.aborted) {
      return Promise.resolve({ ok: false, error: signal.reason ?? new Error('aborted') })
    }
    return new Promise<CatalogFetchOutcome>((resolve) => {
      let settled = false
      const finish = (outcome: CatalogFetchOutcome): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(outcome)
      }
      const onAbort = (): void => finish({ ok: false, error: signal.reason ?? new Error('aborted') })
      signal.addEventListener('abort', onAbort, { once: true })
      void promise.then(finish, (error: unknown) => finish({ ok: false, error }))
    })
  }
  const ensureCatalog = (
    serverId: string,
    opts?: {
      force?: boolean
      keepCachedOnForce?: boolean
      markCachedStale?: boolean
      reason?: CatalogFetchReason
      signal?: AbortSignal
      timeoutMs?: number
      target?: { identity: MergerIdentity; client: RelayClient; capabilities?: readonly string[] }
    },
    retriedAfterRouteAbort = false,
  ): Promise<unknown | undefined> => {
    const slot = getCatalogSlot(serverId)
    const timeoutMs = opts?.timeoutMs ?? remoteCatalogWaitMs
    if (opts?.force !== true && slot.inflight !== undefined && slot.inflight.generation === slot.generation) {
      const joined = slot.inflight
      const startedAt = Number.isFinite(timeoutMs) ? clock.now() : 0
      return waitCatalogOutcome(joined.promise, opts?.signal, timeoutMs).then((outcome) => {
        if (outcome === undefined) return undefined
        if (outcome.ok) return outcome.value
        if (
          !retriedAfterRouteAbort &&
          joined.reason === 'route' &&
          outcome.abortedByRouteCaller === true &&
          opts?.signal?.aborted !== true
        ) {
          const remainingMs = Number.isFinite(timeoutMs)
            ? Math.max(0, timeoutMs - Math.max(0, clock.now() - startedAt))
            : timeoutMs
          if (Number.isFinite(remainingMs) && remainingMs <= 0) return undefined
          if (
            serverCatalogSlots.get(serverId) === slot &&
            slot.inflight !== undefined &&
            slot.inflight.generation > joined.generation
          ) {
            return ensureCatalog(
              serverId,
              {
                ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
                timeoutMs: remainingMs,
              },
              true,
            )
          }
          if (
            serverCatalogSlots.get(serverId) === slot &&
            slot.cached !== undefined &&
            slot.cached.stale !== true &&
            slot.cached.generation > joined.generation
          ) {
            return slot.cached.value
          }
          return ensureCatalog(
            serverId,
            {
              force: true,
              keepCachedOnForce: true,
              ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
              timeoutMs: remainingMs,
            },
            true,
          )
        }
        return undefined
      })
    }
    if (opts?.force !== true && slot.cached !== undefined && slot.cached.stale !== true) {
      return Promise.resolve(slot.cached.value)
    }
    const target = opts?.target ?? resolveOnlineCatalogTarget(serverId)
    if (target === undefined) {
      if (opts?.force === true) {
        invalidateCatalog(serverId, {
          keepCached: opts.keepCachedOnForce,
          markCachedStale: opts.markCachedStale,
        })
      }
      return Promise.resolve(undefined)
    }
    if (opts?.force === true) {
      invalidateCatalog(serverId, {
        keepCached: opts.keepCachedOnForce,
        markCachedStale: opts.markCachedStale,
      })
    } else {
      slot.generation += 1
    }
    const gen = slot.generation
    const reason: CatalogFetchReason = opts?.reason ?? 'demand'
    const attempted = target.capabilities?.includes(CATALOG_V2_CAPABILITY) === true
      ? 'models/catalog'
      : 'session/modelCatalog'
    const promise: Promise<CatalogFetchOutcome> = invokeCatalogCompat(
      (ns, m, a, s) => target.client.invoke(ns, m, a, s),
      {},
      undefined,
      target.capabilities,
    ).then(
      ({ value }): CatalogFetchOutcome => {
        const isCurrent = serverCatalogSlots.get(serverId) === slot && slot.generation === gen
        if (slot.inflight?.generation === gen) slot.inflight = undefined
        if (isCurrent) {
          slot.cached = { identity: target.identity, value, stale: false, generation: gen }
          onCatalogDefaultUpdated(serverId, value)
        }
        return { ok: true, value }
      },
      (error: unknown): CatalogFetchOutcome => {
        recordFailure(attempted, error instanceof RelayError ? error.code : 'internal')
        if (slot.inflight?.generation === gen) slot.inflight = undefined
        return { ok: false, error, recorded: true }
      },
    )
    slot.inflight = { generation: gen, reason, promise }
    return waitCatalogOutcome(promise, opts?.signal, timeoutMs).then((outcome) => (outcome?.ok === true ? outcome.value : undefined))
  }
  const fetchCatalogForRoute = (
    serverId: string,
    target: { identity: MergerIdentity; client: RelayClient; capabilities?: readonly string[] },
    signal: AbortSignal | undefined,
  ): Promise<CatalogFetchOutcome> => {
    const slot = getCatalogSlot(serverId)
    if (
      slot.inflight !== undefined &&
      slot.inflight.generation === slot.generation &&
      slot.inflight.reason === 'invalidation'
    ) {
      return waitCatalogOutcomeWithSignal(slot.inflight.promise, signal)
    }
    invalidateCatalog(serverId, { keepCached: true })
    const gen = slot.generation
    const outcomePromise: Promise<CatalogFetchOutcome> = invokeCatalogCompat(
      (ns, m, a, s) => target.client.invoke(ns, m, a, s),
      {},
      signal,
      target.capabilities,
    ).then(
      ({ value }): CatalogFetchOutcome => {
        const isCurrent = serverCatalogSlots.get(serverId) === slot && slot.generation === gen
        if (slot.inflight?.generation === gen) slot.inflight = undefined
        if (isCurrent) {
          slot.cached = { identity: target.identity, value, stale: false, generation: gen }
          onCatalogDefaultUpdated(serverId, value)
        }
        return { ok: true, value }
      },
      (error: unknown): CatalogFetchOutcome => {
        if (slot.inflight?.generation === gen) slot.inflight = undefined
        return { ok: false, error, abortedByRouteCaller: signal?.aborted === true }
      },
    )
    slot.inflight = { generation: gen, reason: 'route', promise: outcomePromise }
    return outcomePromise
  }
  let offCatalogWatch: (() => void) | undefined
  const catalogWatched = new Map<string, () => void>()
  const entryServerIds = new Map<string, string>()
  const prewarmScheduler: SessionPrewarmScheduler | undefined =
    historyCache !== undefined && options.prewarm !== false
      ? createSessionPrewarmScheduler({
          cache: historyCache,
          getOnlineTargets: () => {
            try {
              if (pool !== undefined) {
                return pool
                  .entries()
                  .filter(
                    (e): e is typeof e & { serverId: string } =>
                      typeof (e.client as { fetchSessionSnapshot?: unknown }).fetchSessionSnapshot === 'function' &&
                      e.serverId !== undefined &&
                      e.client.state === 'online',
                  )
                  .map((e) => ({ serverId: e.serverId, client: e.client }))
              }
              if (
                typeof (singleRelay as { fetchSessionSnapshot?: unknown }).fetchSessionSnapshot !== 'function' ||
                singleRelay.state !== 'online'
              ) {
                return []
              }
              const identity = relayIdentityOf(singleRelay)
              return identity !== undefined ? [{ serverId: identity.serverId, client: singleRelay }] : []
            } catch {
              return []
            }
          },
          isForegroundBusy: (sid) => (foregroundActiveByServer.get(sid) ?? 0) > 0,
          isSessionActivelyFollowed: (sid, sessId) => {
            for (const rec of activeRemoteFollows.values()) {
              if (rec.serverId === sid && rec.sessionId === sessId) return true
            }
            return false
          },
          ...(options.prewarm ?? {}),
        })
      : undefined
  if (prewarmScheduler !== undefined) {
    foregroundBusyListeners.add((sid, busy) => prewarmScheduler.notifyForegroundBusy(sid, busy))
  }
  const clearServerSessionState = (serverId: string): void => {
    const prefix = `${serverId}\0`
    for (const key of [...sessionPurgedAtSeq.keys()]) {
      if (key.startsWith(prefix)) sessionPurgedAtSeq.delete(key)
    }
    for (const key of [...sessionInvalidationEpoch.keys()]) {
      if (key.startsWith(prefix)) sessionInvalidationEpoch.delete(key)
    }
    for (const key of [...attachedChildrenByParent.keys()]) {
      if (key.startsWith(prefix)) attachedChildrenByParent.delete(key)
    }
    for (const key of [...defaultPeerSeededDefaults.keys()]) {
      if (key.startsWith(prefix)) defaultPeerSeededDefaults.delete(key)
    }
    for (const key of [...modelSelectionClearEpoch.keys()]) {
      if (key.startsWith(prefix)) modelSelectionClearEpoch.delete(key)
    }
    for (const [vid, rec] of [...remoteSessionCwds]) {
      if (rec.serverId === serverId) remoteSessionCwds.delete(vid)
    }
    remoteArchivedByServer.delete(serverId)
    deletedRemoteSessionsByServer.delete(serverId)
    if (lastFollowedSession?.kind === 'remote' && lastFollowedSession.serverId === serverId) {
      lastFollowedSession = undefined
    }
  }
  const abortFollowsForPairingLoss = (serverId: string, reason: 'revoked' | 'unpaired'): void => {
    const aborts: Array<(reason?: FollowStopReason) => void> = []
    for (const [token, rec] of [...activeRemoteFollows]) {
      if (rec.serverId === serverId) {
        activeRemoteFollows.delete(token)
        aborts.push(rec.abort)
      }
    }
    for (const abort of aborts) abort(reason)
  }
  const purgeRemovedServer = (oldServerId: string, permanent = true): void => {
    const drained = new Set<string>()
    const known = knownVirtualSessionsByServer.get(oldServerId)
    if (known !== undefined) {
      for (const vid of known) drained.add(vid)
      knownVirtualSessionsByServer.delete(oldServerId)
    }
    for (const [vid, rec] of [...remoteSessionCwds]) {
      if (rec.serverId === oldServerId) {
        drained.add(vid)
        remoteSessionCwds.delete(vid)
      }
    }
    const clearedClosed: string[] = []
    for (const vid of [...closedSessions.keys()]) {
      if (fromVirtual(vid)?.serverId === oldServerId) {
        drained.add(vid)
        closedSessions.delete(vid)
        clearedClosed.push(vid)
      }
    }
    for (const vid of [...closedClearWaiters.keys()]) {
      if (fromVirtual(vid)?.serverId === oldServerId) clearedClosed.push(vid)
    }
    if (clearedClosed.length > 0) notifyClosedCleared(clearedClosed)
    const removedFollowAborts: Array<() => void> = []
    for (const [token, rec] of [...activeRemoteFollows]) {
      if (rec.serverId === oldServerId) {
        drained.add(toVirtual(rec.serverId, rec.sessionId))
        for (const parentId of rec.attachedParentIds) drained.add(toVirtual(rec.serverId, parentId))
        if (permanent) {
          activeRemoteFollows.delete(token)
          removedFollowAborts.push(rec.abort)
        }
      }
    }
    clearServerSessionState(oldServerId)
    invalidateCatalog(oldServerId)
    bumpServerInvalidationEpoch(oldServerId)
    if (permanent) bumpServerFollowInvalidationEpoch(oldServerId)
    historyCache?.deleteServer(oldServerId)
    prewarmScheduler?.onServerRemoved(oldServerId)
    remoteWorkspacePathsByServer.delete(oldServerId)
    for (const abort of removedFollowAborts) abort()
    for (const sink of [...eventRemovalSinks]) sink(oldServerId, [...drained])
  }
  const purgeRemovedWorkspaceSessions = (serverId: string, rawSessionIds: readonly string[]): readonly string[] => {
    if (serverId === '' || rawSessionIds.length === 0) return []
    const rawSet = new Set<string>()
    for (const rawId of rawSessionIds) {
      if (typeof rawId !== 'string' || rawId === '') continue
      rawSet.add(rawId)
    }
    if (rawSet.size === 0) return []
    const allPurgedRawIds = new Set<string>(rawSet)
    const serverPrefix = `${serverId}\0`
    const queue = [...rawSet]
    while (queue.length > 0) {
      const current = queue.pop()!
      const directChildren = attachedChildrenByParent.get(`${serverPrefix}${current}`)
      if (directChildren !== undefined) {
        for (const childId of directChildren) {
          if (!allPurgedRawIds.has(childId)) {
            allPurgedRawIds.add(childId)
            queue.push(childId)
          }
        }
      }
      for (const [, rec] of remoteSessionCwds) {
        if (rec.serverId !== serverId || rec.attachedParentIds === undefined) continue
        if (rec.attachedParentIds.includes(current) && !allPurgedRawIds.has(rec.sessionId)) {
          allPurgedRawIds.add(rec.sessionId)
          queue.push(rec.sessionId)
        }
      }
      for (const [, rec] of activeRemoteFollows) {
        if (rec.serverId !== serverId) continue
        if (rec.attachedParentIds.has(current) && !allPurgedRawIds.has(rec.sessionId)) {
          allPurgedRawIds.add(rec.sessionId)
          queue.push(rec.sessionId)
        }
      }
    }
    for (const rawId of allPurgedRawIds) {
      attachedChildrenByParent.delete(`${serverPrefix}${rawId}`)
    }
    for (const [key, children] of [...attachedChildrenByParent]) {
      if (!key.startsWith(serverPrefix)) continue
      for (const rawId of allPurgedRawIds) children.delete(rawId)
      if (children.size === 0) attachedChildrenByParent.delete(key)
    }
    const matchedFollows: Array<{ token: symbol; abort: () => void }> = []
    for (const [token, rec] of [...activeRemoteFollows]) {
      if (
        rec.serverId === serverId &&
        (allPurgedRawIds.has(rec.sessionId) || hasSessionIntersection(rec.attachedParentIds, allPurgedRawIds))
      ) {
        matchedFollows.push({ token, abort: rec.abort })
      }
    }
    const purgedVirtualIds = new Set<string>()
    for (const rawId of allPurgedRawIds) {
      purgedVirtualIds.add(toVirtual(serverId, rawId))
    }
    purgeSeq += 1
    for (const rawId of allPurgedRawIds) {
      sessionPurgedAtSeq.set(`${serverId}\0${rawId}`, purgeSeq)
    }
    for (const entry of matchedFollows) {
      activeRemoteFollows.delete(entry.token)
      entry.abort()
    }
    const known = knownVirtualSessionsByServer.get(serverId)
    if (known !== undefined) {
      for (const vid of purgedVirtualIds) known.delete(vid)
      if (known.size === 0) knownVirtualSessionsByServer.delete(serverId)
    }
    for (const vid of purgedVirtualIds) {
      remoteSessionCwds.delete(vid)
    }
    const archivedSet = remoteArchivedByServer.get(serverId)
    if (archivedSet !== undefined) {
      for (const rawId of allPurgedRawIds) archivedSet.delete(rawId)
    }
    const clearedClosed: string[] = []
    for (const vid of purgedVirtualIds) {
      if (closedSessions.delete(vid)) clearedClosed.push(vid)
    }
    if (clearedClosed.length > 0) notifyClosedCleared(clearedClosed)
    if (
      lastFollowedSession?.kind === 'remote' &&
      lastFollowedSession.serverId === serverId &&
      (allPurgedRawIds.has(lastFollowedSession.sessionId) ||
        hasSessionIntersection(lastFollowedSession.attachedParentIds, allPurgedRawIds))
    ) {
      lastFollowedSession = undefined
    }
    for (const rawId of allPurgedRawIds) {
      bumpModelSelectionClearEpoch(serverId, rawId)
      deletePeerSeededDefaultKey(undefined, serverId, rawId)
      bumpSessionInvalidationEpoch(serverId, rawId)
      historyCache?.deleteSessionFamily(serverId, rawId)
    }
    const virtualList = [...purgedVirtualIds]
    for (const sink of [...workspaceSessionRemovalSinks]) sink(serverId, virtualList)
    return [...allPurgedRawIds]
  }
  const purgeDeletedRemoteSessions = (serverId: string, rawSessionIds: readonly string[]): readonly string[] => {
    const purged = purgeRemovedWorkspaceSessions(serverId, rawSessionIds)
    if (purged.length > 0) {
      let deletedSet = deletedRemoteSessionsByServer.get(serverId)
      if (deletedSet === undefined) {
        deletedSet = new Set<string>()
        deletedRemoteSessionsByServer.set(serverId, deletedSet)
      }
      for (const rawId of purged) deletedSet.add(rawId)
      for (const sink of [...deletedRemoteSessionSinks]) sink(serverId, purged)
    }
    return purged
  }
  const virtualizeWorkspaceId = (serverId: string, rawWorkspaceId: string): string => {
    if (serverId === '' || rawWorkspaceId === '') return toVirtual(serverId, rawWorkspaceId)
    const epoch = Math.max(
      workspaceEpochs.get(serverId) ?? 0,
      removedWorkspaceEpochsByServer.get(serverId)?.get(rawWorkspaceId) ?? 0,
    )
    return toVirtual(serverId, epoch > 0 ? `#${epoch}~${rawWorkspaceId}` : rawWorkspaceId)
  }
  let lastSingleServerId: string | undefined = pool === undefined ? singleGetServerId() : undefined
  if (pool === undefined) {
    try {
      offCatalogWatch = singleRelay.subscribe((state) => {
        const sid = singleRelay.handshakeInfo?.serverId ?? singleGetServerId() ?? lastSingleServerId
        if (state === 'unpaired' || state === 'revoked') {
          for (const key of serverCatalogSlots.keys()) invalidateCatalog(key)
          if (sid !== undefined) {
            clearServerSessionState(sid)
            bumpServerInvalidationEpoch(sid)
            historyCache?.deleteServer(sid)
            prewarmScheduler?.onServerRemoved(sid)
            abortFollowsForPairingLoss(sid, state)
          }
          if (lastSingleServerId !== undefined && lastSingleServerId !== sid) {
            clearServerSessionState(lastSingleServerId)
            bumpServerInvalidationEpoch(lastSingleServerId)
            historyCache?.deleteServer(lastSingleServerId)
            prewarmScheduler?.onServerRemoved(lastSingleServerId)
            remoteWorkspacePathsByServer.delete(lastSingleServerId)
            abortFollowsForPairingLoss(lastSingleServerId, state)
          }
          lastSingleServerId = undefined
          return
        }
        if (state === 'offline') {
          if (sid !== undefined) {
            remoteArchivedByServer.delete(sid)
            historyCache?.markServerOffline(sid)
            prewarmScheduler?.onServerOffline(sid)
          }
          return
        }
        if (state !== 'online') return
        if (sid !== undefined) {
          if (lastSingleServerId !== undefined && lastSingleServerId !== sid) {
            invalidateCatalog(lastSingleServerId)
          }
          lastSingleServerId = sid
          historyCache?.markServerOnline(sid)
          prewarmScheduler?.onServerOnline(sid)
        }
        const snap = relaySnapshotOf(singleRelay)
        if (snap !== undefined) {
          void ensureCatalog(snap.identity.serverId, {
            force: true,
            keepCachedOnForce: true,
            markCachedStale: true,
            reason: 'proactive',
            timeoutMs: Infinity,
            target: {
              identity: snap.identity,
              client: singleRelay,
              ...(snap.capabilities !== undefined ? { capabilities: snap.capabilities } : {}),
            },
          })
        }
      })
      if (singleRelay.state === 'online') {
        const snap = relaySnapshotOf(singleRelay)
        if (snap !== undefined) {
          lastSingleServerId = snap.identity.serverId
          void ensureCatalog(snap.identity.serverId, {
            reason: 'proactive',
            timeoutMs: Infinity,
            target: {
              identity: snap.identity,
              client: singleRelay,
              ...(snap.capabilities !== undefined ? { capabilities: snap.capabilities } : {}),
            },
          })
        }
      }
    } catch (error) {
      log?.('client catalog watcher unavailable: %s', messageOf(error))
    }
  } else {
    offCatalogWatch = watchPool(() => {
      const seen = new Set<string>()
      const entries = pool.entries()
      for (const entry of entries) {
        seen.add(entry.entryId)
        if (entry.serverId !== undefined) {
          const prevServerId = entryServerIds.get(entry.entryId)
          if (
            prevServerId !== undefined &&
            prevServerId !== entry.serverId &&
            !entries.some((candidate) => candidate.serverId === prevServerId)
          ) {
            purgeRemovedServer(prevServerId)
          }
          entryServerIds.set(entry.entryId, entry.serverId)
        }
        if (catalogWatched.has(entry.entryId)) continue
        const unsubscribe = entry.client.subscribe((state) => {
          const liveEntries = pool.entries()
          const live = liveEntries.find((candidate) => candidate.entryId === entry.entryId)
          const serverId = live?.serverId
          if (serverId === undefined) return
          const prevServerId = entryServerIds.get(entry.entryId)
          if (
            prevServerId !== undefined &&
            prevServerId !== serverId &&
            !liveEntries.some((candidate) => candidate.serverId === prevServerId)
          ) {
            purgeRemovedServer(prevServerId)
          }
          entryServerIds.set(entry.entryId, serverId)
          if (state === 'unpaired' || state === 'revoked') {
            invalidateCatalog(serverId)
            clearServerSessionState(serverId)
            bumpServerInvalidationEpoch(serverId)
            historyCache?.deleteServer(serverId)
            prewarmScheduler?.onServerRemoved(serverId)
            remoteWorkspacePathsByServer.delete(serverId)
            abortFollowsForPairingLoss(serverId, state)
            return
          }
          if (state === 'offline') {
            remoteArchivedByServer.delete(serverId)
            historyCache?.markServerOffline(serverId)
            prewarmScheduler?.onServerOffline(serverId)
            return
          }
          if (state !== 'online') return
          historyCache?.markServerOnline(serverId)
          prewarmScheduler?.onServerOnline(serverId)
          const current = live ?? entry
          if (current.serverId !== undefined) {
            void ensureCatalog(current.serverId, {
              force: true,
              keepCachedOnForce: true,
              markCachedStale: true,
              reason: 'proactive',
              timeoutMs: Infinity,
            })
          }
        })
        catalogWatched.set(entry.entryId, unsubscribe)
        if (entry.client.state === 'online' && entry.serverId !== undefined) {
          historyCache?.markServerOnline(entry.serverId)
          prewarmScheduler?.onServerOnline(entry.serverId)
          const hasExistingCache = serverCatalogSlots.get(entry.serverId)?.cached !== undefined
          void ensureCatalog(entry.serverId, {
            ...(hasExistingCache ? { force: true, keepCachedOnForce: true, markCachedStale: true } : {}),
            reason: 'proactive',
            timeoutMs: Infinity,
          })
        }
      }
      for (const [entryId, unsubscribe] of [...catalogWatched]) {
        if (!seen.has(entryId)) {
          unsubscribe()
          catalogWatched.delete(entryId)
          const oldServerId = entryServerIds.get(entryId)
          entryServerIds.delete(entryId)
          if (oldServerId !== undefined && !entries.some((candidate) => candidate.serverId === oldServerId)) {
            if (transientOfflineServers.has(oldServerId)) {
              remoteArchivedByServer.delete(oldServerId)
              historyCache?.markServerOffline(oldServerId)
              prewarmScheduler?.onServerOffline(oldServerId)
            } else {
              purgeRemovedServer(oldServerId, explicitRemovedServerId === oldServerId)
            }
          }
        }
      }
    })
    for (const listener of [...poolListeners]) listener()
  }
  prewarmScheduler?.syncTargets()
  const registerClosed = (sessionId: string, reason: ClosedSessionRecord['reason']): void => {
    const parts = fromVirtual(sessionId)
    if (parts !== undefined) bumpSessionInvalidationEpoch(parts.serverId, parts.id)
    closedSessions.delete(sessionId)
    if (closedSessions.size >= MAX_CLOSED_SESSIONS) {
      const oldest = closedSessions.keys().next()
      if (oldest.done !== true) closedSessions.delete(oldest.value)
    }
    closedSessions.set(sessionId, reason)
  }
  const clearClosed = (virtuals: VirtualParts[]): void => {
    const cleared: string[] = []
    for (const parts of virtuals) {
      const vid = toVirtual(parts.serverId, parts.id)
      if (closedSessions.delete(vid)) cleared.push(vid)
    }
    if (cleared.length > 0) notifyClosedCleared(cleared)
  }
  let installed = true
  let selfCheck: SelfCheckResult | undefined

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
  const saved: Record<string, { existed: boolean; value: unknown }> = {}
  const chainTarget: Record<string, unknown> = {}
  for (const name of ['openWireStream', 'dispatchRpc']) {
    const existed = Object.prototype.hasOwnProperty.call(gateway, name)
    const value = existed ? gateway[name] : undefined
    saved[name] = { existed, value }
    chainTarget[name] = typeof value === 'function' ? value : Object.getPrototypeOf(raw)?.[name]
  }
  const wrappers: Record<string, unknown> = {}

  const recordFailure = (endpoint: string, code: string): void => {
    if (failures.length >= MAX_FAILURES) failures.shift()
    failures.push({ time: new Date().toISOString(), endpoint, code })
    // T42: validation-shaped refusals additionally land in the incompatible
    // ring — every remote failure funnels through this one function, so the
    // classification cannot drift between the invoke and stream routes.
    if (!INCOMPATIBLE_CALL_CODES.has(code)) return
    if (incompatible.length >= MAX_INCOMPATIBLE_CALLS) incompatible.shift()
    incompatible.push({ time: Date.now(), endpoint, code })
  }

  const failEnvelope = (
    endpoint: string,
    code: string,
    text: string,
  ): { ok: false; error: { code: string; message: string; details: Record<string, unknown> } } => {
    recordFailure(endpoint, code)
    return { ok: false, error: { code, message: text, details: {} } }
  }

  const copy = () => INTERCEPT_COPY[resolveInterceptLang(options.lang)]
  type Verdict = { ok: true; client: RelayClient; serverId: string } | { ok: false; code: string; message: string }
  function validate(endpoint: string, virtuals: VirtualParts[]): Verdict {
    const first = virtuals[0].serverId
    const c = copy()
    if (pool === undefined) {
      const current = singleGetServerId()
      if (current === undefined) return { ok: false, code: 'remote-offline', message: c.notConnected }
      if (virtuals.some((parts) => parts.serverId !== first) || current !== first) {
        return { ok: false, code: 'remote-mismatch', message: c.mismatch }
      }
      if (CLIENT_METHOD_FIELDS[endpoint] === undefined) {
        return { ok: false, code: 'remote-unsupported', message: c.unsupported }
      }
      return { ok: true, client: singleRelay, serverId: first }
    }
    if (virtuals.some((parts) => parts.serverId !== first)) {
      return { ok: false, code: 'remote-mismatch', message: c.mismatch }
    }
    const known = pool.entries().filter((entry) => entry.serverId !== undefined)
    if (known.length === 0) return { ok: false, code: 'remote-offline', message: c.notConnected }
    const target = known.find((entry) => entry.serverId === first)
    if (target === undefined) {
      if (transientOfflineServers.has(first)) return { ok: false, code: 'remote-offline', message: c.notConnected }
      return { ok: false, code: 'remote-mismatch', message: c.mismatch }
    }
    if (CLIENT_METHOD_FIELDS[endpoint] === undefined) {
      return { ok: false, code: 'remote-unsupported', message: c.unsupported }
    }
    return { ok: true, client: target.client, serverId: first }
  }

  function forwardEventResult(payload: unknown, signal: AbortSignal | undefined, peer: unknown): unknown {
    const args = argsOf(payload)
    const eventId = isPlainObject(args) ? args.eventId : undefined
    const virtual = fromVirtual(eventId)
    if (virtual === undefined) {
      return (chainTarget.dispatchRpc as (this: unknown, ...callArgs: unknown[]) => unknown).call(
        raw,
        '$events/result',
        payload,
        signal,
        peer,
      )
    }
    const endpoint = '$events/result'
    const route = ((): { client: RelayClient } | 'offline' | 'missing' | 'mismatch' => {
      if (pool === undefined) {
        const current = singleGetServerId()
        if (current === undefined || singleRelay.state !== 'online') return 'offline'
        if (virtual.serverId !== current) return 'mismatch'
        return { client: singleRelay }
      }
      const target = pool.getByServerId(virtual.serverId)
      if (target === undefined) return 'missing'
      if (target.client.state !== 'online') return 'offline'
      return { client: target.client }
    })()
    if (route === 'offline') {
      failEnvelope(endpoint, 'remote-offline', copy().writeOffline)
      return { ok: true, value: undefined }
    }
    if (route === 'missing') {
      failEnvelope(endpoint, 'remote-mismatch', copy().mismatch)
      return { ok: true, value: undefined }
    }
    if (route === 'mismatch') return failEnvelope(endpoint, 'remote-mismatch', copy().mismatch)
    const client = route.client
    return (async (): Promise<DispatchEnvelope> => {
      try {
        await client.postEventResult(virtual.id, isPlainObject(args) ? args.outcome : undefined, signal)
        return { ok: true, value: undefined }
      } catch (error) {
        const code = error instanceof RelayError ? error.code : 'internal'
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
        if (
          error instanceof RelayError &&
          error.status === 403 &&
          (code === 'unknown-event' || code === 'not-shared')
        ) {
          return { ok: true, value: undefined }
        }
        recordFailure(endpoint, code)
        return { ok: false, error: { code, message: messageOf(error), details: error instanceof RelayError && isPlainObject(error.details) ? error.details : {} } }
      }
    })()
  }

  const DEFAULT_PAGE_MAX_MESSAGES = 50
  const PAGE_REQUEST_KEYS: ReadonlySet<string> = new Set([
    'address',
    'throughSeq',
    'beforeSeq',
    'maxMessages',
    'turnWindow',
  ])
  const extractPageCacheRequest = (
    endpoint: string,
    clonedArgs: unknown,
  ): { address: SessionAddressInput; params: PageCacheKeyParams } | undefined => {
    if (historyCache === undefined || (endpoint !== 'session/page' && endpoint !== 'session/events')) {
      return undefined
    }
    if (!isPlainObject(clonedArgs) || !isPlainObject(clonedArgs.request)) return undefined
    const outerKeys = Reflect.ownKeys(clonedArgs)
    if (outerKeys.length !== 1 || outerKeys[0] !== 'request') return undefined
    const pageRequest = clonedArgs.request
    for (const key of Reflect.ownKeys(pageRequest)) {
      if (typeof key !== 'string' || !PAGE_REQUEST_KEYS.has(key)) return undefined
    }
    const pageBeforeSeq = pageRequest.beforeSeq
    const pageThroughSeq = pageRequest.throughSeq
    const pageAddress = pageRequest.address
    if (
      pageAddress === undefined ||
      normalizeSessionAddress(pageAddress) === undefined ||
      typeof pageBeforeSeq !== 'number' ||
      !Number.isSafeInteger(pageBeforeSeq) ||
      pageBeforeSeq < 0 ||
      Object.is(pageBeforeSeq, -0) ||
      typeof pageThroughSeq !== 'number' ||
      !Number.isSafeInteger(pageThroughSeq) ||
      pageThroughSeq < -1 ||
      Object.is(pageThroughSeq, -0) ||
      pageBeforeSeq > pageThroughSeq + 1
    ) {
      return undefined
    }
    const rawMaxMessages = pageRequest.maxMessages
    if (rawMaxMessages !== undefined) {
      if (typeof rawMaxMessages !== 'number' || !Number.isSafeInteger(rawMaxMessages) || rawMaxMessages <= 0) {
        return undefined
      }
    }
    const effectiveMaxMessages = rawMaxMessages ?? DEFAULT_PAGE_MAX_MESSAGES
    const rawTurnWindow = pageRequest.turnWindow
    let minMessages: number | undefined
    let minTurns: number | undefined
    if (rawTurnWindow !== undefined) {
      if (!isPlainObject(rawTurnWindow)) return undefined
      for (const key of Object.keys(rawTurnWindow)) {
        if (key !== 'minMessages' && key !== 'minTurns') return undefined
      }
      const rawMinMessages = rawTurnWindow.minMessages
      const rawMinTurns = rawTurnWindow.minTurns
      if (
        typeof rawMinMessages !== 'number' ||
        !Number.isSafeInteger(rawMinMessages) ||
        rawMinMessages <= 0 ||
        rawMinMessages > effectiveMaxMessages ||
        typeof rawMinTurns !== 'number' ||
        !Number.isSafeInteger(rawMinTurns) ||
        rawMinTurns <= 0
      ) {
        return undefined
      }
      minMessages = rawMinMessages
      minTurns = rawMinTurns
    }
    return {
      address: pageAddress as SessionAddressInput,
      params: {
        beforeSeq: pageBeforeSeq,
        throughSeq: pageThroughSeq,
        ...(rawMaxMessages !== undefined ? { maxMessages: rawMaxMessages } : {}),
        ...(minMessages !== undefined ? { minMessages } : {}),
        ...(minTurns !== undefined ? { minTurns } : {}),
      },
    }
  }

  async function forwardInvoke(
    endpoint: string,
    args: unknown,
    virtuals: VirtualParts[],
    signal: AbortSignal | undefined,
    peer?: unknown,
  ): Promise<DispatchEnvelope> {
    const verdict = validate(endpoint, virtuals)
    if (!verdict.ok) {
      if (
        verdict.code === 'remote-offline' &&
        (endpoint === 'session/page' || endpoint === 'session/events') &&
        pool !== undefined &&
        historyCache !== undefined &&
        virtuals.length > 0 &&
        transientOfflineServers.has(virtuals[0].serverId)
      ) {
        const offlineServerId = virtuals[0].serverId
        const slash = endpoint.indexOf('/')
        const namespace = slash === -1 ? endpoint : endpoint.slice(0, slash)
        const method = slash === -1 ? '' : endpoint.slice(slash + 1)
        try {
          let offlineClone: unknown = structuredClone(args)
          const fields = allClientFields(endpoint)
          if (fields !== undefined) restoreRegisteredFields(fields, offlineClone)
          const references = restoreSessionReferences(offlineClone, namespace, method, offlineServerId)
          if (references.ok) {
            offlineClone = references.args
            const pageEntry = extractPageCacheRequest(endpoint, offlineClone)
            if (pageEntry !== undefined) {
              const targetIds = mergeUniqueParts([virtuals, sessionPartsOfAddress(offlineServerId, pageEntry.address)])
              if (!isAnySessionClosed(targetIds)) {
                const cachedPage = historyCache.getPage(offlineServerId, pageEntry.address, pageEntry.params)
                if (cachedPage !== undefined) {
                  return { ok: true, value: structuredClone(cachedPage) }
                }
              }
            }
          }
        } catch {
          // Fall through to remote-offline refusal when cached lookup cannot be parsed safely.
        }
      }
      return failEnvelope(endpoint, verdict.code, verdict.message)
    }
    if (isRemoteWrite(endpoint) && verdict.client.state !== 'online') {
      return failEnvelope(endpoint, 'remote-offline', copy().writeOffline)
    }
    const serverId = verdict.serverId
    const client = verdict.client
    const slash = endpoint.indexOf('/')
    const namespace = slash === -1 ? endpoint : endpoint.slice(0, slash)
    const method = slash === -1 ? '' : endpoint.slice(slash + 1)
    let catchTargetIds: VirtualParts[] = virtuals
    try {
      let clone: unknown = structuredClone(args)
      const fields = allClientFields(endpoint)
      if (fields !== undefined) restoreRegisteredFields(fields, clone)
      // A remote create never names its own session id: DSH mints one, and
      // adopting a caller-chosen id (create's idempotent-adopt path) could
      // resurrect or hijack a server-side session. The relay deletes the
      // field too — this is the client-side half of the same rule.
      if (endpoint === 'session/create') {
        const request = isPlainObject(clone) ? clone.request : undefined
        if (isPlainObject(request)) delete request.sessionId
      }
      // T41a-fix2: wherever an injectable text can carry canonical
      // `dsh-session:` addresses — prompt content, a queue EDIT's
      // replacement content, any string of a commands/execute call (the
      // shared rule, session-reference.ts) — DSH injects what they name and
      // the relay refuses any address off its share table. Restore virtual
      // ids inside those addresses; a reference to a LOCAL session (or any
      // other server's) refuses the whole call — the server does not have
      // that session.
      const references = restoreSessionReferences(clone, namespace, method, serverId)
      clone = references.args
      if (!references.ok) {
        return failEnvelope(endpoint, 'remote-unsupported', copy().referenceNotOnServer)
      }
      const pageEntry = extractPageCacheRequest(endpoint, clone)
      const targetIds =
        pageEntry !== undefined
          ? mergeUniqueParts([virtuals, sessionPartsOfAddress(serverId, pageEntry.address)])
          : virtuals
      catchTargetIds = targetIds
      if (pageEntry !== undefined && !isAnySessionClosed(targetIds)) {
        const cachedPage = historyCache!.getPage(serverId, pageEntry.address, pageEntry.params)
        if (cachedPage !== undefined) {
          return { ok: true, value: structuredClone(cachedPage) }
        }
      }
      const catalogReady = endpoint === 'session/create' ? ensureCatalog(serverId, { signal }) : undefined
      const epochSnapshot = snapshotInvalidationEpochs(serverId, targetIds)
      const leaveFg = enterForeground(serverId)
      let value: unknown
      try {
        value = await client.invoke(namespace, method, clone, signal)
      } finally {
        leaveFg()
      }
      if (catalogReady !== undefined) await catalogReady
      const invalidatedDuringFlight = hasInvalidatedSince(epochSnapshot)
      if (!invalidatedDuringFlight) {
        clearClosed(targetIds)
      }
      const restored = INVOKE_BINARY_RESULT_METHODS.has(endpoint) ? restoreInvokeBinary(value) : value
      if (INVOKE_BINARY_RESULT_METHODS.has(endpoint)) {
        const extracted = extractResultAttachments(restored)
        return {
          ok: true,
          value: rewriteResult(endpoint, extracted.value, serverId, remoteDefaultOf(serverId)),
          ...(extracted.attachments.length > 0 ? { attachments: extracted.attachments } : {}),
        }
      }
      if (endpoint === 'workspace/insertSessionBefore' && isPlainObject(restored) && isPlainObject(restored.workspace)) {
        const requestedWsId = isPlainObject(args) && isPlainObject(args.request) && typeof args.request.workspaceId === 'string'
          ? args.request.workspaceId
          : undefined
        const requestedParts = requestedWsId !== undefined ? fromVirtual(requestedWsId) : undefined
        const rawWsId = typeof restored.workspace.workspaceId === 'string' ? restored.workspace.workspaceId : undefined
        const effectiveEpoch = Math.max(
          workspaceEpochs.get(serverId) ?? 0,
          requestedParts !== undefined && requestedParts.serverId === serverId ? parseWorkspaceEpoch(requestedParts.id) : 0,
          rawWsId !== undefined ? (removedWorkspaceEpochsByServer.get(serverId)?.get(rawWsId) ?? 0) : 0,
        )
        const ws = virtualizeWorkspace(
          restored.workspace,
          { serverId, serverName: serverDisplayNameOf(serverId) ?? serverId },
          'none',
          resolveInterceptLang(options.lang),
          effectiveEpoch,
        )
        const rawDefaultEnvId =
          typeof restored.workspace.defaultEnvironmentId === 'string' && restored.workspace.defaultEnvironmentId !== ''
            ? restored.workspace.defaultEnvironmentId
            : undefined
        if (rawDefaultEnvId !== undefined) {
          const effectiveEnvEpoch = Math.max(
            workspaceEpochs.get(serverId) ?? 0,
            removedEnvironmentEpochsByServer.get(serverId)?.get(rawDefaultEnvId) ?? 0,
          )
          ws.defaultEnvironmentId = toVirtual(serverId, effectiveEnvEpoch > 0 ? `#${effectiveEnvEpoch}~${rawDefaultEnvId}` : rawDefaultEnvId)
        }
        return { ok: true, value: { ...restored, workspace: ws } }
      }
      if (endpoint === 'agentPresets/label' && isPlainObject(restored) && typeof restored.id === 'string' && restored.id !== '') {
        const displayName = serverDisplayNameOf(serverId) ?? serverId
        const lang = resolveInterceptLang(options.lang)
        return {
          ok: true,
          value: {
            ...restored,
            id: toVirtual(serverId, restored.id),
            name: resolveRemotePresetName(restored.id, restored.name, displayName, lang),
          },
        }
      }
      if (endpoint === 'session/selectModel' || endpoint === 'subagents/selectModelByUser') {
        const idField = endpoint === 'subagents/selectModelByUser' ? 'childSessionId' : 'sessionId'
        const rawSelSessionId =
          isPlainObject(clone) && isPlainObject(clone.request) && typeof clone.request[idField] === 'string' && clone.request[idField] !== ''
            ? (clone.request[idField] as string)
            : targetIds.find((parts) => parts.serverId === serverId)?.id
        if (rawSelSessionId !== undefined) {
          bumpModelSelectionClearEpoch(serverId, rawSelSessionId)
        }
      }
      let projRawUnselected = false
      let projSessionId: string | undefined
      if (endpoint === 'session/projections' && isPlainObject(restored) && isPlainObject(restored.values)) {
        projSessionId =
          isPlainObject(clone) && isPlainObject(clone.request) && typeof clone.request.sessionId === 'string' && clone.request.sessionId !== ''
            ? clone.request.sessionId
            : targetIds.find((parts) => parts.serverId === serverId)?.id
        projRawUnselected = hasUnselectedModelSelectionValues(restored.values)
        if (projRawUnselected) {
          await ensureCatalog(serverId, { signal })
        }
      }
      const currentDefault = remoteDefaultOf(serverId)
      const rewrittenValue = rewriteResult(endpoint, restored, serverId, currentDefault)
      if (
        endpoint === 'session/projections' &&
        projSessionId !== undefined &&
        isPlainObject(restored) &&
        isPlainObject(restored.values) &&
        restored.kind !== 'migration-required'
      ) {
        const projSeq =
          typeof restored.asOfSeq === 'number' && Number.isSafeInteger(restored.asOfSeq)
            ? restored.asOfSeq
            : undefined
        if (projRawUnselected) {
          const currentKey = remoteDefaultKeyOf(currentDefault)
          if (currentKey !== undefined) {
            recordPeerAppliedDefault(peer, serverId, projSessionId, currentKey, projSeq)
          } else {
            recordPeerSeedOmitted(peer, serverId, projSessionId, projSeq)
          }
        } else if (Object.prototype.hasOwnProperty.call(restored.values, 'modelSelection')) {
          bumpModelSelectionClearEpoch(serverId, projSessionId)
        }
      }
      if (pageEntry !== undefined && !invalidatedDuringFlight) {
        historyCache?.putPage(serverId, pageEntry.address, pageEntry.params, structuredClone(rewrittenValue))
      }
      if ((endpoint === 'session/create' || endpoint === 'session/fork' || endpoint === 'sidechat/fork') && isPlainObject(rewrittenValue)) {
        rememberVirtualSessionId(rewrittenValue.sessionId)
      } else if (endpoint === 'rewind/rewind' && isPlainObject(rewrittenValue)) {
        const newSessionId = rewrittenValue.newSessionId
        if (typeof newSessionId === 'string' && newSessionId !== '' && isVirtual(newSessionId)) {
          rememberVirtualSessionId(newSessionId)
          summarySync.noteForwardedSessionIds([newSessionId])
        }
      } else if (endpoint === 'workspace/deleteSession') {
        const deletedIds = isPlainObject(restored) && Array.isArray(restored.deletedSessionIds)
          ? restored.deletedSessionIds.filter((id): id is string => typeof id === 'string' && id !== '')
          : []
        if (deletedIds.length > 0) {
          purgeDeletedRemoteSessions(serverId, deletedIds)
        } else {
          const fallbackIds = targetIds.filter((parts) => parts.serverId === serverId).map((parts) => parts.id)
          if (fallbackIds.length > 0) purgeDeletedRemoteSessions(serverId, fallbackIds)
        }
      }
      return { ok: true, value: rewrittenValue }
    } catch (error) {
      const code = error instanceof RelayError ? error.code : 'internal'
      if (error instanceof RelayError && (code === 'unshared' || code === 'not-shared')) {
        for (const parts of catchTargetIds) {
          bumpSessionInvalidationEpoch(parts.serverId, parts.id)
          historyCache?.deleteSessionFamily(parts.serverId, parts.id)
        }
      } else if (endpoint === 'workspace/deleteSession' && code === 'session/not-found') {
        const notFoundIds: string[] = []
        for (const parts of catchTargetIds) {
          if (parts.serverId === serverId) notFoundIds.push(parts.id)
        }
        if (
          error instanceof RelayError &&
          isPlainObject(error.details) &&
          typeof error.details.sessionId === 'string' &&
          error.details.sessionId !== ''
        ) {
          notFoundIds.push(error.details.sessionId)
        }
        if (notFoundIds.length > 0) purgeDeletedRemoteSessions(serverId, notFoundIds)
      }
      recordFailure(endpoint, code)
      const message = code === 'not-shared' ? copy().closed : messageOf(error)
      const rawDetails = error instanceof RelayError && isPlainObject(error.details) ? error.details : {}
      let details = rawDetails
      if (endpoint === 'rewind/rewind' && code === 'session/workspace-attach-failed') {
        return {
          ok: false,
          error: { code: 'gateway/internal', message: 'rewind failed: workspace attachment failed', details: {} },
        }
      }
      if (
        (endpoint === 'session/create' || endpoint === 'session/fork' || endpoint === 'sidechat/fork') &&
        code === 'session/workspace-attach-failed' &&
        typeof rawDetails.sessionId === 'string' &&
        rawDetails.sessionId !== ''
      ) {
        const virtualChild = toVirtual(serverId, rawDetails.sessionId)
        rememberVirtualSessionId(virtualChild)
        details = {
          ...rawDetails,
          sessionId: virtualChild,
          ...(typeof rawDetails.workspaceId === 'string' && rawDetails.workspaceId !== ''
            ? { workspaceId: toVirtual(serverId, rawDetails.workspaceId) }
            : {}),
        }
      } else if (endpoint === 'workspace/deleteSession') {
        const hasSessionId = typeof rawDetails.sessionId === 'string' && rawDetails.sessionId !== ''
        const hasRemaining = Array.isArray(rawDetails.remainingSessionIds)
        if (hasSessionId || hasRemaining) {
          details = {
            ...rawDetails,
            ...(hasSessionId ? { sessionId: toVirtual(serverId, rawDetails.sessionId as string) } : {}),
            ...(hasRemaining
              ? {
                  remainingSessionIds: (rawDetails.remainingSessionIds as unknown[])
                    .filter((id): id is string => typeof id === 'string' && id !== '')
                    .map((id) => toVirtual(serverId, id)),
                }
              : {}),
          }
        }
      } else if (
        (code === 'session/not-found' ||
          code === 'rewind/in-flight' ||
          code === 'session/fork-unavailable' ||
          endpoint.startsWith('messageFeedback/')) &&
        typeof rawDetails.sessionId === 'string' &&
        rawDetails.sessionId !== ''
      ) {
        details = {
          ...rawDetails,
          sessionId: toVirtual(serverId, rawDetails.sessionId),
        }
      } else if (endpoint.startsWith('environmentOption/') || endpoint.startsWith('execHostOption/')) {
        const hasHandle = typeof rawDetails.handle === 'string' && rawDetails.handle !== ''
        const hasHost = typeof rawDetails.host === 'string' && rawDetails.host !== ''
        if (hasHandle || hasHost) {
          details = {
            ...rawDetails,
            ...(hasHandle ? { handle: toVirtual(serverId, rawDetails.handle as string) } : {}),
            ...(hasHost ? { host: toVirtual(serverId, rawDetails.host as string) } : {}),
          }
        }
      }
      return { ok: false, error: { code, message, details } }
    }
  }

  /** Record the failure, then raise it as a coded stream error. The host's
   * stream channel forwards an error's code across the wire ONLY when it is
   * marked `isDSHRemoteError === true` with a string code
   * (dsh-typert-protocol's remoteErrorOf) — an unmarked error (a bare
   * RelayError included) is folded into `gateway/internal` before the UI
   * ever sees it, so every throw on this route carries the marker. */
  function throwRecorded(endpoint: string, code: string, text: string): never {
    failEnvelope(endpoint, code, text)
    throw new CodedStreamError(code, text)
  }

  /**
   * How a serve-wait ended: the relay serves again (`online`), the caller
   * aborted (`aborted`), or the pairing wall came down while waiting —
   * `revoked`/`unpaired`, carried as their own verdict so the held stream can
   * die a terminal death instead of waiting out a pairing that will not
   * return on its own (CP5). MS-3 pool mode adds `swapped`: the serverId's
   * pool entry now points at a DIFFERENT RelayClient (peer-left stopped the
   * old one silently, peer-joined mounted a fresh one — the stopped client's
   * `scheduleRetry` never fires, so it can never go `online` again), or one
   * appeared where none was. The caller re-resolves the current client and
   * decides what to wait on next; a serverId simply absent from the pool is
   * NOT a verdict — the wait keeps listening for the re-add.
   */
  type ServeWait = 'online' | 'aborted' | 'revoked' | 'unpaired' | 'swapped'

  function waitForOnline(client: RelayClient | undefined, signal: AbortSignal | undefined, serverId?: string): Promise<ServeWait> {
    return new Promise<ServeWait>((resolve) => {
      if (signal?.aborted === true) {
        resolve('aborted')
        return
      }
      if (pool !== undefined && serverId !== undefined) {
        const current = pool.getByServerId(serverId)?.client
        if (current !== undefined && current !== client) {
          resolve('swapped')
          return
        }
        if (client !== undefined && current === client && client.state === 'online') {
          resolve('online')
          return
        }
        if (client !== undefined && current === client && (client.state === 'revoked' || client.state === 'unpaired')) {
          resolve(client.state)
          return
        }
        let settled = false
        let off: (() => void) | undefined
        let offPool: (() => void) | undefined
        const settle = (verdict: ServeWait): void => {
          if (settled) return
          settled = true
          off?.()
          offPool?.()
          signal?.removeEventListener('abort', onAbort)
          resolve(verdict)
        }
        const onAbort = (): void => settle('aborted')
        if (current === client && client !== undefined) {
          off = client.subscribe((state) => {
            if (state === 'online') settle('online')
            else if (state === 'revoked' || state === 'unpaired') settle(state)
          })
        }
        offPool = watchPool(() => {
          const now = pool.getByServerId(serverId)?.client
          if (now !== undefined && now !== client) settle('swapped')
        })
        signal?.addEventListener('abort', onAbort, { once: true })
        return
      }
      if (client === undefined) {
        resolve('unpaired')
        return
      }
      if (client.state === 'online') {
        resolve('online')
        return
      }
      if (client.state === 'revoked' || client.state === 'unpaired') {
        resolve(client.state)
        return
      }
      let off: (() => void) | undefined
      const settle = (verdict: ServeWait): void => {
        if (off === undefined) return
        off()
        off = undefined
        signal?.removeEventListener('abort', onAbort)
        resolve(verdict)
      }
      const onAbort = (): void => settle('aborted')
      off = client.subscribe((state) => {
        if (state === 'online') settle('online')
        else if (state === 'revoked' || state === 'unpaired') settle(state)
      })
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  function delayWait(signal: AbortSignal | undefined, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clock.clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = (): void => done()
      const timer = clock.setTimeout(done, ms)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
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
  async function waitServeAgain(client: RelayClient, signal: AbortSignal | undefined, backoffMs: number, serverId?: string): Promise<ServeWait> {
    if (pool !== undefined && serverId !== undefined) {
      const current = pool.getByServerId(serverId)?.client
      if (current !== undefined && current !== client) return 'swapped'
      if (current !== undefined) client = current
      if (client.state === 'online' && current === client) {
        await delayWait(signal, backoffMs)
        if (signal?.aborted === true) return 'aborted'
        const after = pool.getByServerId(serverId)?.client
        if (after !== undefined && after !== client) return 'swapped'
        if (after === undefined) return waitForOnline(client, signal, serverId)
        if (client.state !== 'online') return waitForOnline(client, signal, serverId)
        return 'online'
      }
      return waitForOnline(client, signal, serverId)
    }
    if (client.state === 'online') {
      await delayWait(signal, backoffMs)
      if (signal?.aborted === true) return 'aborted'
      if (client.state !== 'online') return waitForOnline(client, signal)
      return 'online'
    }
    return waitForOnline(client, signal)
  }

  async function handleStreamError(
    endpoint: string,
    error: unknown,
    client: RelayClient,
    serverId: string,
    claimed: VirtualParts[],
    signal: AbortSignal | undefined,
    first: boolean,
    reopenDelayMs: number,
    purgeSeqAtStart?: number,
    holdOnClosed = signal !== undefined,
  ): Promise<{ action: 'hold-return' } | { action: 'reopen'; client: RelayClient; nextDelayMs: number }> {
    if (isTargetPurgedSince(claimed, purgeSeqAtStart)) {
      return { action: 'hold-return' }
    }
    const code = error instanceof RelayError ? error.code : 'internal'
    if (error instanceof RelayError && (code === 'unshared' || code === 'not-shared')) {
      for (const parts of claimed) {
        registerClosed(toVirtual(parts.serverId, parts.id), closedReasonOf(error))
        historyCache?.deleteSessionFamily(parts.serverId, parts.id)
      }
      recordFailure(endpoint, code)
      if (endpoint === 'session/follow' && !first && holdOnClosed && signal !== undefined) {
        const claimedVirtualIds = claimed.map((parts) => toVirtual(parts.serverId, parts.id))
        while (!signal.aborted && !isTargetPurgedSince(claimed, purgeSeqAtStart) && isAnySessionClosed(claimed)) {
          let removeWaiter: (() => void) | undefined
          await Promise.race([
            untilAborted(signal),
            new Promise<void>((resolve) => {
              const waiter = (): void => {
                removeWaiter?.()
                removeWaiter = undefined
                resolve()
              }
              removeWaiter = addClosedClearWaiter(claimedVirtualIds, waiter)
            }),
          ])
          removeWaiter?.()
        }
        return { action: 'hold-return' }
      }
      throw new CodedStreamError(code, copy().closed)
    }
    recordFailure(endpoint, code)
    if (!(error instanceof RelayError) || !LINK_DOWN_CODES.has(code)) {
      throw new CodedStreamError(code, messageOf(error))
    }
    if (!SESSION_STREAM_HOLD_ENDPOINTS.has(endpoint) && !SESSION_STREAM_REOPEN_ENDPOINTS.has(endpoint)) {
      throw new CodedStreamError(code, messageOf(error))
    }
    let currentClient = client
    let serve = await waitServeAgain(currentClient, signal, reopenDelayMs, serverId)
    while (serve === 'swapped') {
      const next = pool?.getByServerId(serverId)?.client ?? currentClient
      currentClient = next
      serve = await waitServeAgain(currentClient, signal, reopenDelayMs, serverId)
    }
    if (serve === 'aborted') return { action: 'hold-return' }
    if (serve !== 'online') {
      recordFailure(endpoint, serve)
      const c = copy()
      throw new CodedStreamError(serve, serve === 'revoked' ? c.revoked : c.unpaired)
    }
    return {
      action: 'reopen',
      client: currentClient,
      nextDelayMs: Math.min(reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS),
    }
  }

  async function* rewriteUpstream(
    endpoint: string,
    initialClient: RelayClient,
    upstream: AsyncIterable<unknown>,
    serverId: string,
    claimed: VirtualParts[],
    signal: AbortSignal | undefined,
    reopen: (client: RelayClient) => AsyncIterable<unknown>,
    rawAddress?: SessionAddressInput,
    purgeSeqAtStart?: number,
    hasCallerSignal = signal !== undefined,
    followPrimarySessionId?: string,
    followAttachedParentIds?: Set<string>,
    serverEpochAtStart = getServerFollowInvalidationEpoch(serverId),
    externalSignal?: AbortSignal,
    getStopReason?: () => FollowStopReason | undefined,
    followModelHandle?: ActiveRemoteFollowModelHandle,
    peer?: unknown,
  ): AsyncGenerator<unknown> {
    let client = initialClient
    let first = true
    let reopened = false
    let current = upstream
    let leaveFg: (() => void) | undefined = enterForeground(serverId)
    let reopenDelayMs = REMOTE_REOPEN_FIRST_MS
    const primarySessionId = followPrimarySessionId ?? claimed.find((parts) => parts.serverId === serverId)?.id
    const attachedParentIds = followAttachedParentIds ?? new Set<string>()
    const otherObservedIds = new Set<string>()
    const observeHeader = (header: unknown): void => {
      if (!isPlainObject(header)) return
      const headerId = typeof header.id === 'string' && header.id !== '' ? header.id : undefined
      if (headerId !== undefined && headerId !== primarySessionId) otherObservedIds.add(headerId)
      const parents = attachedParentIdsOfHeader(header)
      for (const parentId of parents) {
        if (parentId !== primarySessionId) attachedParentIds.add(parentId)
      }
      if (headerId !== undefined && parents.length > 0) {
        recordAttachedParents(serverId, headerId, parents)
      }
    }
    const isObservedPurged = (): boolean => {
      if (purgeSeqAtStart === undefined) return false
      if (primarySessionId !== undefined && isPurgedSince(serverId, primarySessionId, purgeSeqAtStart)) return true
      for (const parentId of attachedParentIds) {
        if (isPurgedSince(serverId, parentId, purgeSeqAtStart)) return true
      }
      for (const otherId of otherObservedIds) {
        if (isPurgedSince(serverId, otherId, purgeSeqAtStart)) return true
      }
      return false
    }
    const externalCallerAborted = (): boolean => externalSignal?.aborted === true
    const callerAborted = (): boolean => signal?.aborted === true
    const serverEpochInvalidated = (): boolean => getServerFollowInvalidationEpoch(serverId) !== serverEpochAtStart
    const purged = (): boolean =>
      serverEpochInvalidated() || isTargetPurgedSince(claimed, purgeSeqAtStart) || isObservedPurged()
    const throwIfPairingLoss = (): void => {
      if (externalCallerAborted() || purged()) return
      const reason = getStopReason?.()
      if (reason !== 'revoked' && reason !== 'unpaired') return
      recordFailure(endpoint, reason)
      const c = copy()
      throw new CodedStreamError(reason, reason === 'revoked' ? c.revoked : c.unpaired)
    }
    const addressParents = attachedParentIdsOfAddress(rawAddress)
    try {
      while (true) {
        try {
          for await (const frame of current) {
            if (endpoint === 'session/follow' && isFrameHeaderPurged(frame, serverId, purgeSeqAtStart)) return
            if (callerAborted() || purged()) {
              throwIfPairingLoss()
              return
            }
            if (
              endpoint === 'session/follow' &&
              isPlainObject(frame) &&
              (frame.type === 'snapshot' || frame.type === 'snapshot-sync') &&
              isPlainObject(frame.header)
            ) {
              observeHeader(frame.header)
              if (purged()) return
            }
            if (first || reopened) {
              const wasFirst = first
              first = false
              reopened = false
              reopenDelayMs = REMOTE_REOPEN_FIRST_MS
              leaveFg?.()
              leaveFg = undefined
              clearClosed(claimed)
              if (wasFirst && endpoint === 'session/follow' && historyCache !== undefined && rawAddress !== undefined && isPlainObject(frame) && frame.type === 'snapshot') {
                historyCache.putSnapshot(serverId, rawAddress, frame, 'visited')
              }
            } else if (endpoint === 'session/follow' && historyCache !== undefined && rawAddress !== undefined && isPlainObject(frame) && frame.type === 'event') {
              historyCache.appendRecord(serverId, rawAddress, frame)
            }
            if (
              endpoint === 'session/follow' &&
              isPlainObject(frame) &&
              (frame.type === 'snapshot' || frame.type === 'snapshot-sync')
            ) {
              if (frame.type === 'snapshot' && isPlainObject(frame.header)) {
                recordRemoteSessionCwd(
                  serverId,
                  frame.header.id,
                  frame.header.cwd,
                  mergeParentIds(attachedParentIdsOfHeader(frame.header), addressParents),
                )
              }
              noteRemoteFollowSnapshotHost(serverId, frame, primarySessionId)
            }
            if (
              endpoint === 'session/follow' &&
              isPlainObject(frame) &&
              (frame.type === 'snapshot' || frame.type === 'snapshot-sync')
            ) {
              const snapSessionId =
                isPlainObject(frame.header) && typeof frame.header.id === 'string' && frame.header.id !== ''
                  ? frame.header.id
                  : primarySessionId
              if (hasUnselectedModelSelectionInSnapshot(frame)) {
                await ensureCatalog(serverId, { signal })
                if (callerAborted() || purged()) {
                  throwIfPairingLoss()
                  return
                }
              }
              const decision = prepareFollowSnapshotModelSelection(
                peer,
                serverId,
                snapSessionId,
                frame,
                remoteDefaultOf(serverId),
                followModelHandle,
              )
              if (decision.action === 'omit-reset') {
                if (historyCache !== undefined && rawAddress !== undefined && frame.type === 'snapshot') {
                  historyCache.putSnapshot(serverId, rawAddress, frame, 'visited')
                }
                yield rewriteFrame(endpoint, frame, serverId, undefined)
                return
              }
              yield rewriteFrame(endpoint, frame, serverId, decision.remoteDefault)
              if (callerAborted() || purged()) {
                throwIfPairingLoss()
                return
              }
              continue
            }
            yield rewriteFrame(endpoint, frame, serverId, remoteDefaultOf(serverId))
          }
          throwIfPairingLoss()
          return
        } catch (error) {
          leaveFg?.()
          leaveFg = undefined
          if (externalCallerAborted() || purged()) return
          if (error instanceof RelayError && (error.code === 'revoked' || error.code === 'unpaired')) {
            recordFailure(endpoint, error.code)
            throw new CodedStreamError(error.code, messageOf(error))
          }
          throwIfPairingLoss()
          if (callerAborted()) return
          const decision = await handleStreamError(endpoint, error, client, serverId, claimed, signal, first, reopenDelayMs, purgeSeqAtStart, hasCallerSignal)
          if (decision.action === 'hold-return') {
            throwIfPairingLoss()
            return
          }
          if (callerAborted() || purged()) {
            throwIfPairingLoss()
            return
          }
          if (!first && !SESSION_STREAM_REOPEN_ENDPOINTS.has(endpoint)) return
          client = decision.client
          reopenDelayMs = decision.nextDelayMs
          reopened = true
          leaveFg = enterForeground(serverId)
          current = reopen(client)
        }
      }
    } finally {
      leaveFg?.()
    }
  }

  async function* followSessionSwr(
    initialClient: RelayClient,
    serverId: string,
    claimed: VirtualParts[],
    signal: AbortSignal | undefined,
    clone: unknown,
    rawAddress: SessionAddressInput,
    handoffInitial: ReturnType<SessionHistoryCache['takeHandoff']>,
    cachedInitial: ReturnType<SessionHistoryCache['getSnapshot']>,
    purgeSeqAtStart?: number,
    hasCallerSignal = signal !== undefined,
    followPrimarySessionId?: string,
    followAttachedParentIds?: Set<string>,
    serverEpochAtStart = getServerFollowInvalidationEpoch(serverId),
    externalSignal?: AbortSignal,
    getStopReason?: () => FollowStopReason | undefined,
    followModelHandle?: ActiveRemoteFollowModelHandle,
    peer?: unknown,
  ): AsyncGenerator<unknown> {
    if (historyCache === undefined) return
    const wantsAssistantStream = isPlainObject(clone) && isPlainObject(clone.request) && clone.request.assistantStream === true
    const primarySessionId = followPrimarySessionId ?? claimed.find((parts) => parts.serverId === serverId)?.id
    const attachedParentIds = followAttachedParentIds ?? new Set<string>()
    const otherObservedIds = new Set<string>()
    const observeHeader = (header: unknown): void => {
      if (!isPlainObject(header)) return
      const headerId = typeof header.id === 'string' && header.id !== '' ? header.id : undefined
      if (headerId !== undefined && headerId !== primarySessionId) otherObservedIds.add(headerId)
      const parents = attachedParentIdsOfHeader(header)
      for (const parentId of parents) {
        if (parentId !== primarySessionId) attachedParentIds.add(parentId)
      }
      if (headerId !== undefined && parents.length > 0) {
        recordAttachedParents(serverId, headerId, parents)
      }
    }
    const isObservedPurged = (): boolean => {
      if (purgeSeqAtStart === undefined) return false
      if (primarySessionId !== undefined && isPurgedSince(serverId, primarySessionId, purgeSeqAtStart)) return true
      for (const parentId of attachedParentIds) {
        if (isPurgedSince(serverId, parentId, purgeSeqAtStart)) return true
      }
      for (const otherId of otherObservedIds) {
        if (isPurgedSince(serverId, otherId, purgeSeqAtStart)) return true
      }
      return false
    }
    const addressParents = attachedParentIdsOfAddress(rawAddress)
    const externalCallerAborted = (): boolean => externalSignal?.aborted === true
    const callerAborted = (): boolean => signal?.aborted === true
    const serverEpochInvalidated = (): boolean => getServerFollowInvalidationEpoch(serverId) !== serverEpochAtStart
    const purgedWithoutExternalAbort = (): boolean =>
      serverEpochInvalidated() || isTargetPurgedSince(claimed, purgeSeqAtStart) || isObservedPurged()
    const isStoppedOrPurged = (): boolean =>
      callerAborted() || purgedWithoutExternalAbort()
    const throwIfPairingLoss = (): void => {
      if (externalCallerAborted() || purgedWithoutExternalAbort()) return
      const reason = getStopReason?.()
      if (reason !== 'revoked' && reason !== 'unpaired') return
      recordFailure('session/follow', reason)
      const c = copy()
      throw new CodedStreamError(reason, reason === 'revoked' ? c.revoked : c.unpaired)
    }

    const consumeTail = async function* (
      iter: AsyncIterator<unknown>,
      revOffset: number,
      activeClient: RelayClient,
      onAbortCleanup: () => void,
    ): AsyncGenerator<unknown> {
      try {
        while (true) {
          if (isStoppedOrPurged()) {
            onAbortCleanup()
            throwIfPairingLoss()
            return
          }
          const step = await iter.next()
          if (step.done) {
            throwIfPairingLoss()
            return
          }
          if (isStoppedOrPurged()) {
            onAbortCleanup()
            throwIfPairingLoss()
            return
          }
          const frame = step.value
          if (isPlainObject(frame) && frame.type === 'event') {
            historyCache.appendRecord(serverId, rawAddress, frame)
          }
          yield rewriteFrame('session/follow', adjustAssistantRevision(frame, revOffset), serverId, remoteDefaultOf(serverId))
        }
      } catch (error) {
        onAbortCleanup()
        if (externalCallerAborted() || purgedWithoutExternalAbort()) return
        if (error instanceof RelayError && (error.code === 'revoked' || error.code === 'unpaired')) {
          recordFailure('session/follow', error.code)
          throw new CodedStreamError(error.code, messageOf(error))
        }
        throwIfPairingLoss()
        if (callerAborted()) return
        const decision = await handleStreamError('session/follow', error, activeClient, serverId, claimed, signal, false, REMOTE_REOPEN_FIRST_MS, purgeSeqAtStart, hasCallerSignal)
        if (decision.action === 'hold-return') {
          throwIfPairingLoss()
          return
        }
        throwIfPairingLoss()
        return
      }
    }

    if (handoffInitial !== undefined) {
      let handedOffAgain = false
      const abortParked = (): void => {
        if (handedOffAgain) return
        if (typeof handoffInitial.abortUpstream === 'function') (handoffInitial.abortUpstream as () => void)()
        else void Promise.resolve(handoffInitial.upstreamIterator?.return?.()).catch(() => {})
      }
      if (isStoppedOrPurged()) {
        abortParked()
        throwIfPairingLoss()
        return
      }
      const leaveFg = enterForeground(serverId)
      let fgLeft = false
      const releaseFg = (): void => {
        if (!fgLeft) {
          fgLeft = true
          leaveFg()
        }
      }
      const rawSnap = isPlainObject(handoffInitial.snapshot) ? handoffInitial.snapshot : { type: 'snapshot', cursor: 0, records: [] }
      if (isFrameHeaderPurged(rawSnap, serverId, purgeSeqAtStart)) {
        releaseFg()
        abortParked()
        return
      }
      if (isStoppedOrPurged()) {
        releaseFg()
        abortParked()
        throwIfPairingLoss()
        return
      }
      observeHeader(rawSnap.header)
      historyCache.putSnapshot(serverId, rawAddress, rawSnap, 'visited')
      const snapToYield = prepareSnapshotForYield(rawSnap, wantsAssistantStream, true)
      clearClosed(claimed)
      if (isPlainObject(snapToYield.header)) {
        observeHeader(snapToYield.header)
        recordRemoteSessionCwd(
          serverId,
          snapToYield.header.id,
          snapToYield.header.cwd,
          mergeParentIds(attachedParentIdsOfHeader(snapToYield.header), addressParents),
        )
      }
      noteRemoteFollowSnapshotHost(serverId, snapToYield, primarySessionId)
      if (isFrameHeaderPurged(snapToYield, serverId, purgeSeqAtStart)) {
        releaseFg()
        abortParked()
        return
      }
      if (isStoppedOrPurged()) {
        releaseFg()
        abortParked()
        throwIfPairingLoss()
        return
      }
      signal?.addEventListener('abort', abortParked, { once: true })
      try {
        const snapSessionId =
          isPlainObject(snapToYield.header) && typeof snapToYield.header.id === 'string' && snapToYield.header.id !== ''
            ? snapToYield.header.id
            : primarySessionId
        if (hasUnselectedModelSelectionInSnapshot(snapToYield)) {
          await ensureCatalog(serverId, { signal })
          if (isFrameHeaderPurged(snapToYield, serverId, purgeSeqAtStart)) return
          if (isStoppedOrPurged()) {
            throwIfPairingLoss()
            return
          }
        }
        const decision = prepareFollowSnapshotModelSelection(
          peer,
          serverId,
          snapSessionId,
          snapToYield,
          remoteDefaultOf(serverId),
          followModelHandle,
        )
        if (decision.action === 'omit-reset') {
          yield rewriteFrame('session/follow', snapToYield, serverId, undefined)
          releaseFg()
          if (!isStoppedOrPurged()) {
            handedOffAgain = true
            signal?.removeEventListener('abort', abortParked)
            historyCache.parkHandoff(serverId, rawAddress, handoffInitial)
          }
          return
        }
        yield rewriteFrame('session/follow', snapToYield, serverId, decision.remoteDefault)
        releaseFg()
        const yieldedRev = isPlainObject(snapToYield.assistantStream) && typeof snapToYield.assistantStream.revision === 'number'
          ? snapToYield.assistantStream.revision
          : 0
        const upstreamRev = typeof handoffInitial.upstreamRevision === 'number' ? handoffInitial.upstreamRevision : yieldedRev
        const revOffset = yieldedRev - upstreamRev
        if (isStoppedOrPurged()) {
          throwIfPairingLoss()
          return
        }
        const iter = handoffInitial.upstreamIterator
        if (iter !== undefined) {
          yield* consumeTail(iter as AsyncIterator<unknown>, revOffset, initialClient, abortParked)
        }
      } finally {
        releaseFg()
        signal?.removeEventListener('abort', abortParked)
        abortParked()
      }
      return
    }

    if (cachedInitial === undefined || isFrameHeaderPurged(cachedInitial.snapshot, serverId, purgeSeqAtStart)) return
    if (isStoppedOrPurged()) {
      throwIfPairingLoss()
      return
    }
    const cachedSnapYield = prepareSnapshotForYield(cachedInitial.snapshot, wantsAssistantStream)
    clearClosed(claimed)
    if (isPlainObject(cachedSnapYield.header)) {
      observeHeader(cachedSnapYield.header)
      recordRemoteSessionCwd(
        serverId,
        cachedSnapYield.header.id,
        cachedSnapYield.header.cwd,
        mergeParentIds(attachedParentIdsOfHeader(cachedSnapYield.header), addressParents),
      )
    }
    noteRemoteFollowSnapshotHost(serverId, cachedSnapYield, primarySessionId)

    let client = initialClient
    let reopenDelayMs = REMOTE_REOPEN_FIRST_MS
    let upstreamAbort = new AbortController()
    let onGen1Abort = (): void => {
      upstreamAbort.abort()
    }
    signal?.addEventListener('abort', onGen1Abort, { once: true })
    let handedOff = false
    let iter: AsyncIterator<unknown> | undefined
    let leaveFg: (() => void) | undefined

    const kickOffBg = (): Promise<IteratorResult<unknown>> => {
      leaveFg = enterForeground(serverId)
      try {
        const upstream = client.openStream(
          'session',
          'follow',
          clone,
          upstreamAbort.signal,
          cachedInitial.stale ? undefined : { knownCursor: cachedInitial.cursor },
        )
        iter = upstream[Symbol.asyncIterator]()
        return iter.next()
      } catch (err) {
        return Promise.reject(err)
      }
    }

    try {
      const cachedSessionId =
        isPlainObject(cachedSnapYield.header) && typeof cachedSnapYield.header.id === 'string' && cachedSnapYield.header.id !== ''
          ? cachedSnapYield.header.id
          : primarySessionId
      const cachedRawUnselected = hasUnselectedModelSelectionInSnapshot(cachedSnapYield)
      const immediateResetPending =
        cachedRawUnselected &&
        needsSameSeqModelSelectionReset(
          peer,
          serverId,
          cachedSessionId,
          remoteDefaultKeyOf(remoteDefaultOf(serverId)),
          snapshotModelSelectionSeq(cachedSnapYield),
        )
      let pendingFirstStep: Promise<IteratorResult<unknown>> | undefined =
        isStoppedOrPurged() || immediateResetPending ? undefined : kickOffBg()
      pendingFirstStep?.catch(() => {})

      if (cachedRawUnselected) {
        await ensureCatalog(serverId, { signal })
      }
      if (isFrameHeaderPurged(cachedSnapYield, serverId, purgeSeqAtStart)) return
      if (isStoppedOrPurged()) {
        throwIfPairingLoss()
        return
      }
      const cachedDecision = prepareFollowSnapshotModelSelection(
        peer,
        serverId,
        cachedSessionId,
        cachedSnapYield,
        remoteDefaultOf(serverId),
        followModelHandle,
      )
      if (cachedDecision.action === 'omit-reset') {
        yield rewriteFrame('session/follow', cachedSnapYield, serverId, undefined)
        return
      }
      const cachedSeededDefaultKey = cachedDecision.seededDefaultKey
      const cachedSnapRewritten = rewriteFrame(
        'session/follow',
        cachedSnapYield,
        serverId,
        cachedDecision.remoteDefault,
      )
      const cachedOmittedUnselectedModelSelection =
        cachedRawUnselected &&
        isPlainObject(cachedSnapRewritten) &&
        isPlainObject(cachedSnapRewritten.projections) &&
        isPlainObject(cachedSnapRewritten.projections.values) &&
        !Object.prototype.hasOwnProperty.call(cachedSnapRewritten.projections.values, 'modelSelection')
      yield cachedSnapRewritten
      if (isStoppedOrPurged()) {
        throwIfPairingLoss()
        return
      }

      while (true) {
        let bgFirstReceived = false
        try {
          const stepPromise = pendingFirstStep ?? kickOffBg()
          pendingFirstStep = undefined
          const firstStep = await stepPromise
          bgFirstReceived = true
          leaveFg?.()
          leaveFg = undefined

          if (isStoppedOrPurged() || firstStep.done || iter === undefined) {
            throwIfPairingLoss()
            return
          }
          const activeIter = iter
          const firstFrame = firstStep.value
          if (isFrameHeaderPurged(firstFrame, serverId, purgeSeqAtStart)) return
          if (
            isPlainObject(firstFrame) &&
            (firstFrame.type === 'snapshot' || firstFrame.type === 'snapshot-sync')
          ) {
            if (isPlainObject(firstFrame.header)) {
              observeHeader(firstFrame.header)
              if (isStoppedOrPurged()) {
                throwIfPairingLoss()
                return
              }
            }
            noteRemoteFollowSnapshotHost(serverId, firstFrame, primarySessionId)
          }
          if (!isPlainObject(firstFrame) || (firstFrame.type !== 'snapshot' && firstFrame.type !== 'snapshot-sync')) {
            yield rewriteFrame('session/follow', firstFrame, serverId, remoteDefaultOf(serverId))
            yield* consumeTail(activeIter, 0, client, () => upstreamAbort.abort())
            return
          }

          const effectiveFirstProjections =
            firstFrame.projections !== undefined ? firstFrame.projections : cachedInitial.snapshot.projections
          followModelHandle?.setReopenDeferred(true)
          let reopenRequestedDuringCheck = false
          try {
            if (
              isPlainObject(effectiveFirstProjections) &&
              hasUnselectedModelSelectionValues(effectiveFirstProjections.values)
            ) {
              await ensureCatalog(serverId, { signal })
              if (isStoppedOrPurged()) {
                throwIfPairingLoss()
                return
              }
            }
          } finally {
            reopenRequestedDuringCheck = followModelHandle?.setReopenDeferred(false) === true
          }
          const firstCurrentDefault = remoteDefaultOf(serverId)
          const firstCurrentKey = remoteDefaultKeyOf(firstCurrentDefault)
          const remoteDefaultRecovered =
            cachedOmittedUnselectedModelSelection &&
            isPlainObject(effectiveFirstProjections) &&
            isPlainObject(effectiveFirstProjections.values) &&
            rewriteRemoteProjectionValue(
              'modelSelection',
              effectiveFirstProjections.values.modelSelection,
              serverId,
              firstCurrentDefault,
            ).kind === 'value'
          const remoteDefaultChanged =
            cachedSeededDefaultKey !== undefined &&
            firstCurrentKey !== undefined &&
            cachedSeededDefaultKey !== firstCurrentKey
          const upstreamAsstRev =
            isPlainObject(firstFrame.assistantStream) && typeof firstFrame.assistantStream.revision === 'number'
              ? firstFrame.assistantStream.revision
              : 0
          const hasActiveAttempt =
            isPlainObject(firstFrame.assistantStream) && firstFrame.assistantStream.activeAttempt !== undefined
          const projectionsSame =
            !remoteDefaultRecovered &&
            !remoteDefaultChanged &&
            !reopenRequestedDuringCheck &&
            deepEqualJson(cachedInitial.snapshot.projections, firstFrame.projections)
          const revOffset = 0 - upstreamAsstRev

          const isUnchangedSync =
            firstFrame.type === 'snapshot-sync' &&
            firstFrame.mode === 'unchanged' &&
            firstFrame.cursor === cachedInitial.cursor
          const isUnchangedFull =
            firstFrame.type === 'snapshot' &&
            firstFrame.cursor === cachedInitial.cursor
          if (!cachedInitial.stale && !hasActiveAttempt && projectionsSame && (isUnchangedSync || isUnchangedFull)) {
            yield* consumeTail(activeIter, revOffset, client, () => upstreamAbort.abort())
            return
          }

          const remoteCursor = typeof firstFrame.cursor === 'number' ? firstFrame.cursor : undefined
          if (
            !cachedInitial.stale &&
            !hasActiveAttempt &&
            projectionsSame &&
            remoteCursor !== undefined &&
            remoteCursor > cachedInitial.cursor
          ) {
            let deltaRecords: unknown[] | undefined
            if (
              firstFrame.type === 'snapshot-sync' &&
              firstFrame.mode === 'delta' &&
              firstFrame.baseCursor === cachedInitial.cursor &&
              Array.isArray(firstFrame.records)
            ) {
              deltaRecords = extractContiguousDelta(firstFrame.records, cachedInitial.cursor, remoteCursor)
            } else if (firstFrame.type === 'snapshot' && Array.isArray(firstFrame.records)) {
              deltaRecords = extractContiguousDelta(firstFrame.records, cachedInitial.cursor, remoteCursor)
            }
            if (deltaRecords !== undefined) {
              if (isFrameHeaderPurged(firstFrame, serverId, purgeSeqAtStart)) return
              if (isStoppedOrPurged()) {
                throwIfPairingLoss()
                return
              }
              const merged = historyCache.applyDelta(serverId, rawAddress, {
                baseCursor: cachedInitial.cursor,
                cursor: remoteCursor,
                records: deltaRecords,
                hasMore: Boolean(firstFrame.hasMore),
                projections: firstFrame.projections,
                assistantStream: firstFrame.assistantStream,
              })
              if (merged !== undefined) {
                for (const ev of deltaRecords) {
                  if (isStoppedOrPurged()) {
                    throwIfPairingLoss()
                    return
                  }
                  yield rewriteFrame('session/follow', ev, serverId, remoteDefaultOf(serverId))
                }
                if (isStoppedOrPurged()) {
                  throwIfPairingLoss()
                  return
                }
                yield* consumeTail(activeIter, revOffset, client, () => upstreamAbort.abort())
                return
              }
            }
          }

          let freshSnapshot: Record<string, unknown> | undefined
          let freshFromDelta = false
          if (firstFrame.type === 'snapshot') {
            freshSnapshot = firstFrame
          } else if (firstFrame.type === 'snapshot-sync' && firstFrame.mode === 'unchanged') {
            const firstCachedSeq =
              cachedInitial.snapshot.records.length > 0 ? unwrapFollowSeq(cachedInitial.snapshot.records[0]) : undefined
            const hasMore = firstCachedSeq === 0 ? false : Boolean(firstFrame.hasMore || cachedInitial.snapshot.hasMore)
            freshSnapshot = {
              ...cachedInitial.snapshot,
              ...(firstFrame.header !== undefined ? { header: firstFrame.header } : {}),
              hasMore,
              ...(firstFrame.projections !== undefined ? { projections: firstFrame.projections } : {}),
              ...(firstFrame.assistantStream !== undefined ? { assistantStream: firstFrame.assistantStream } : {}),
            }
          } else if (firstFrame.type === 'snapshot-sync' && firstFrame.mode === 'delta' && Array.isArray(firstFrame.records)) {
            const merged = historyCache.applyDelta(serverId, rawAddress, {
              baseCursor: typeof firstFrame.baseCursor === 'number' ? firstFrame.baseCursor : cachedInitial.cursor,
              cursor: typeof firstFrame.cursor === 'number' ? firstFrame.cursor : cachedInitial.cursor,
              records: firstFrame.records,
              hasMore: Boolean(firstFrame.hasMore),
              projections: firstFrame.projections,
              assistantStream: firstFrame.assistantStream,
            })
            if (merged !== undefined) {
              freshFromDelta = true
              freshSnapshot = {
                ...merged,
                ...(firstFrame.header !== undefined ? { header: firstFrame.header } : {}),
                ...(firstFrame.assistantStream !== undefined ? { assistantStream: firstFrame.assistantStream } : {}),
              }
            }
          }

          if (freshSnapshot === undefined || isFrameHeaderPurged(freshSnapshot, serverId, purgeSeqAtStart)) {
            return
          }
          if (isStoppedOrPurged()) {
            throwIfPairingLoss()
            return
          }
          if (!freshFromDelta) {
            historyCache.putSnapshot(serverId, rawAddress, freshSnapshot, 'visited')
          }

          signal?.removeEventListener('abort', onGen1Abort)
          handedOff = true
          const abortParked = (): void => upstreamAbort.abort()
          historyCache.parkHandoff(serverId, rawAddress, {
            snapshot: freshSnapshot,
            upstreamIterator: iter,
            upstreamRevision: upstreamAsstRev,
            abortUpstream: abortParked,
            cleanup: abortParked,
          })
          return
        } catch (error) {
          leaveFg?.()
          leaveFg = undefined
          if (externalCallerAborted() || purgedWithoutExternalAbort()) return
          if (error instanceof RelayError && (error.code === 'revoked' || error.code === 'unpaired')) {
            recordFailure('session/follow', error.code)
            throw new CodedStreamError(error.code, messageOf(error))
          }
          throwIfPairingLoss()
          if (callerAborted()) return
          const decision = await handleStreamError('session/follow', error, client, serverId, claimed, signal, false, reopenDelayMs, purgeSeqAtStart, hasCallerSignal)
          if (decision.action === 'hold-return') {
            throwIfPairingLoss()
            return
          }
          if (isStoppedOrPurged()) {
            throwIfPairingLoss()
            return
          }
          if (bgFirstReceived) return
          client = decision.client
          reopenDelayMs = decision.nextDelayMs
          signal?.removeEventListener('abort', onGen1Abort)
          upstreamAbort = new AbortController()
          onGen1Abort = (): void => upstreamAbort.abort()
          signal?.addEventListener('abort', onGen1Abort, { once: true })
          iter = undefined
        }
      }
    } finally {
      followModelHandle?.setReopenDeferred(false)
      leaveFg?.()
      signal?.removeEventListener('abort', onGen1Abort)
      if (!handedOff) {
        upstreamAbort.abort()
        void Promise.resolve(iter?.return?.()).catch(() => {})
      }
    }
  }

  async function mergedSessionListCall(
    endpoint: string,
    payload: unknown,
    args: unknown,
    signal: AbortSignal | undefined,
    peer: unknown,
  ): Promise<unknown> {
    const listStartSeq = localSessionMutationSeq
    const listCallSeq = ++localSessionListCallSeq
    const localEnvelope = (await (chainTarget.dispatchRpc as (this: unknown, ...callArgs: unknown[]) => unknown).call(
      raw,
      endpoint,
      payload,
      signal,
      peer,
    )) as unknown
    if (!isPlainObject(localEnvelope) || localEnvelope.ok !== true) return localEnvelope
    if (signal?.aborted !== true) {
      noteLocalSessionListResult(localEnvelope.value, args, listStartSeq, listCallSeq)
    }
    const request = isPlainObject(args) ? args._request : undefined
    if (isPlainObject(request) && request.cursor !== undefined) return localEnvelope
    if (pool !== undefined) {
      const online = pool.entries().filter((entry) => entry.serverId !== undefined && entry.client.state === 'online')
      if (online.length === 0) return localEnvelope
      const seqAtStart = currentPurgeSeq()
      const settled = await Promise.all(
        online.map((entry) => {
          const serverId = entry.serverId as string
          const serverEpochAtStart = getServerInvalidationEpoch(serverId)
          return entry.client.invoke('session', 'list', isPlainObject(args) ? args : {}, signal).then(
            (value) => ({ ok: true as const, value, serverId, serverEpochAtStart }),
            (error: unknown) => ({ ok: false as const, error, serverId, serverEpochAtStart }),
          )
        }),
      )
      const readyResults: Array<{ serverId: string; serverEpochAtStart: number; raw: unknown }> = []
      const catalogWaits: Promise<unknown>[] = []
      for (const result of settled) {
        if (!result.ok) {
          recordFailure(endpoint, result.error instanceof RelayError ? result.error.code : 'internal')
          continue
        }
        if (getServerInvalidationEpoch(result.serverId) !== result.serverEpochAtStart) continue
        const preview = filterSessionListSince(result.value, result.serverId, seqAtStart)
        readyResults.push({ serverId: result.serverId, serverEpochAtStart: result.serverEpochAtStart, raw: result.value })
        if (hasUnselectedModelSelectionInSessionList(preview)) {
          catalogWaits.push(ensureCatalog(result.serverId, { signal }))
        }
      }
      if (catalogWaits.length > 0) await Promise.all(catalogWaits)
      let value = localEnvelope.value
      for (const item of readyResults) {
        if (getServerInvalidationEpoch(item.serverId) !== item.serverEpochAtStart) continue
        const filtered = filterSessionListSince(item.raw, item.serverId, seqAtStart)
        noteRemoteSessionListCwds(filtered, item.serverId)
        prewarmScheduler?.noteSessionList(item.serverId, filtered)
        value = mergeSessionList(value, filtered, item.serverId, remoteDefaultOf(item.serverId))
      }
      return { ok: true, value }
    }
    const identity = relayIdentityOf(singleRelay)
    if (identity === undefined || singleRelay.state !== 'online') return localEnvelope
    try {
      const seqAtStart = currentPurgeSeq()
      const serverEpochAtStart = getServerInvalidationEpoch(identity.serverId)
      const remote = await singleRelay.invoke('session', 'list', isPlainObject(args) ? args : {}, signal)
      if (getServerInvalidationEpoch(identity.serverId) !== serverEpochAtStart) return localEnvelope
      const preview = filterSessionListSince(remote, identity.serverId, seqAtStart)
      if (hasUnselectedModelSelectionInSessionList(preview)) {
        await ensureCatalog(identity.serverId, { signal })
        if (getServerInvalidationEpoch(identity.serverId) !== serverEpochAtStart) return localEnvelope
      }
      const filtered = filterSessionListSince(remote, identity.serverId, seqAtStart)
      noteRemoteSessionListCwds(filtered, identity.serverId)
      prewarmScheduler?.noteSessionList(identity.serverId, filtered)
      return { ok: true, value: mergeSessionList(localEnvelope.value, filtered, identity.serverId, remoteDefaultOf(identity.serverId)) }
    } catch (error) {
      recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
      return localEnvelope
    }
  }

  async function mergedModelCatalogCall(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal | undefined,
    peer: unknown,
  ): Promise<unknown> {
    const localEnvelope = (await (chainTarget.dispatchRpc as (this: unknown, ...callArgs: unknown[]) => unknown).call(
      raw,
      endpoint,
      payload,
      signal,
      peer,
    )) as unknown
    if (!isPlainObject(localEnvelope) || localEnvelope.ok !== true) return localEnvelope
    if (pool !== undefined) {
      const entries = pool.entries().filter((entry) => entry.serverId !== undefined)
      if (entries.length === 0) return localEnvelope
      const online = entries.filter((entry) => entry.client.state === 'online')
      const settled =
        online.length === 0
          ? []
          : await Promise.all(
              online.map((entry) => {
                const serverId = entry.serverId as string
                const identity: MergerIdentity = { serverId, serverName: entry.displayName }
                return Promise.resolve()
                  .then(() => {
                    const capabilities = entry.client.handshakeInfo?.capabilities
                    return fetchCatalogForRoute(
                      serverId,
                      {
                        identity,
                        client: entry.client,
                        ...(capabilities !== undefined ? { capabilities } : {}),
                      },
                      signal,
                    )
                  })
                  .then(
                    (outcome) => ({ ...outcome, serverId }),
                    (error: unknown) => ({ ok: false as const, error, serverId, recorded: false }),
                  )
              }),
            )
      const resultsByServer = new Map(settled.map((result) => [result.serverId, result]))
      let acc = localEnvelope.value
      for (const entry of entries) {
        const serverId = entry.serverId as string
        const identity: MergerIdentity = { serverId, serverName: entry.displayName }
        const result = resultsByServer.get(serverId)
        if (result === undefined) {
          const cached = serverCatalogSlots.get(serverId)?.cached
          if (cached !== undefined) acc = mergeModelCatalogs(acc, cached.value, cached.identity)
          continue
        }
        if (!result.ok) {
          if (result.recorded !== true) {
            recordFailure(endpoint, result.error instanceof RelayError ? result.error.code : 'internal')
          }
          const cached = serverCatalogSlots.get(serverId)?.cached
          if (cached !== undefined) acc = mergeModelCatalogs(acc, cached.value, cached.identity)
          continue
        }
        acc = mergeModelCatalogs(acc, result.value, identity)
      }
      const liveServerIds = new Set(
        pool
          .entries()
          .map((entry) => entry.serverId)
          .filter((id): id is string => id !== undefined),
      )
      for (const serverId of [...serverCatalogSlots.keys()]) {
        if (!liveServerIds.has(serverId)) serverCatalogSlots.delete(serverId)
      }
      return { ok: true, value: acc }
    }
    const snap = relaySnapshotOf(singleRelay)
    const identity = snap?.identity
    if (identity !== undefined && singleRelay.state === 'online') {
      const outcome = await fetchCatalogForRoute(
        identity.serverId,
        {
          identity,
          client: singleRelay,
          ...(snap?.capabilities !== undefined ? { capabilities: snap.capabilities } : {}),
        },
        signal,
      )
      if (!outcome.ok) {
        if (outcome.recorded !== true) {
          recordFailure(endpoint, outcome.error instanceof RelayError ? outcome.error.code : 'internal')
        }
        return localEnvelope
      }
      return { ok: true, value: mergeModelCatalogs(localEnvelope.value, outcome.value, identity) }
    }
    if (singleRelay.state === 'unpaired' || singleRelay.state === 'revoked') {
      for (const key of serverCatalogSlots.keys()) invalidateCatalog(key)
      return localEnvelope
    }
    const fallbackServerId = identity?.serverId ?? lastSingleServerId
    const cached = fallbackServerId !== undefined ? serverCatalogSlots.get(fallbackServerId)?.cached : undefined
    if (cached !== undefined && (identity === undefined || identity.serverId === cached.identity.serverId)) {
      return { ok: true, value: mergeModelCatalogs(localEnvelope.value, cached.value, cached.identity) }
    }
    return localEnvelope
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
  function serverDisplayNameOf(serverId: string): string | undefined {
    if (pool !== undefined) return pool.getByServerId(serverId)?.displayName
    if (singleGetServerId() !== serverId) return undefined
    return relayIdentityOf(singleRelay)?.serverName
  }

  function checkInsertSessionBeforeOrigin(args: unknown): { code: string; message: string } | undefined {
    if (!isPlainObject(args) || !isPlainObject(args.request)) return undefined
    const candidates: string[] = []
    for (const rawField of [args.request.workspaceId, args.request.sessionId, args.request.beforeSessionId]) {
      if (typeof rawField === 'string' && rawField !== '') candidates.push(rawField)
    }
    if (candidates.length === 0) return undefined
    const anyVirtual = candidates.some((id) => isVirtual(id))
    const anyLocal = candidates.some((id) => !isVirtual(id))
    if (anyVirtual && anyLocal) {
      return { code: 'remote-mismatch', message: copy().mismatch }
    }
    return undefined
  }

  function routeSelectAgentPreset(
    endpoint: 'agentPresets/select' | 'session/create',
    args: unknown,
  ): { args: unknown } | { code: string; message: string } | undefined {
    if (!isPlainObject(args)) return undefined
    const c = copy()
    if (endpoint === 'agentPresets/select') {
      const agentId = args.agentId
      const agentPreset = args.agentPreset
      if (typeof agentId !== 'string' || typeof agentPreset !== 'string') return undefined
      const targetParts = fromVirtual(agentId)
      const presetParts = fromVirtual(agentPreset)
      if (targetParts === undefined && presetParts === undefined) return undefined
      if (targetParts === undefined) {
        return { code: 'remote-unsupported', message: c.presetRemoteOnLocal }
      }
      const displayName = serverDisplayNameOf(targetParts.serverId)
      if (displayName === undefined) return undefined
      if (presetParts === undefined) {
        return { code: 'remote-unsupported', message: c.presetPickServer(displayName) }
      }
      if (presetParts.serverId !== targetParts.serverId) {
        return { code: 'remote-mismatch', message: c.presetMismatch }
      }
      return { args: { ...args, agentPreset: presetParts.id } }
    }
    const request = args.request
    if (!isPlainObject(request) || typeof request.agentPreset !== 'string' || request.agentPreset === '') {
      return undefined
    }
    const targetParts = typeof request.workspaceId === 'string' ? fromVirtual(request.workspaceId) : undefined
    const presetParts = fromVirtual(request.agentPreset)
    if (targetParts === undefined && presetParts === undefined) return undefined
    if (targetParts === undefined) {
      return { code: 'remote-unsupported', message: c.presetRemoteOnLocal }
    }
    const displayName = serverDisplayNameOf(targetParts.serverId)
    if (displayName === undefined) return undefined
    if (presetParts === undefined) {
      return { code: 'remote-unsupported', message: c.presetPickServer(displayName) }
    }
    if (presetParts.serverId !== targetParts.serverId) {
      return { code: 'remote-mismatch', message: c.presetMismatch }
    }
    return { args: { ...args, request: { ...request, agentPreset: presetParts.id } } }
  }

  async function mergedSessionSearchCall(
    endpoint: string,
    payload: unknown,
    args: unknown,
    signal: AbortSignal | undefined,
    peer: unknown,
  ): Promise<unknown> {
    const localEnvelope = (await (chainTarget.dispatchRpc as (this: unknown, ...callArgs: unknown[]) => unknown).call(
      raw,
      endpoint,
      payload,
      signal,
      peer,
    )) as unknown
    if (!isPlainObject(localEnvelope) || localEnvelope.ok !== true) return localEnvelope
    if (pool !== undefined) {
      const online = pool.entries().filter((entry) => entry.serverId !== undefined && entry.client.state === 'online')
      if (online.length === 0) return localEnvelope
      const settled = await Promise.all(
        online.map((entry) =>
          entry.client.invoke('session', 'search', isPlainObject(args) ? args : {}, signal).then(
            (value) => ({ ok: true as const, value, serverId: entry.serverId as string }),
            (error: unknown) => ({ ok: false as const, error, serverId: entry.serverId as string }),
          ),
        ),
      )
      let acc = localEnvelope.value
      for (const result of settled) {
        if (!result.ok) {
          recordFailure(endpoint, result.error instanceof RelayError ? result.error.code : 'internal')
          continue
        }
        acc = mergeSessionSearch(acc, result.value, result.serverId)
      }
      return { ok: true, value: acc }
    }
    const identity = relayIdentityOf(singleRelay)
    if (identity === undefined || singleRelay.state !== 'online') return localEnvelope
    try {
      const remote = await singleRelay.invoke('session', 'search', isPlainObject(args) ? args : {}, signal)
      return { ok: true, value: mergeSessionSearch(localEnvelope.value, remote, identity.serverId) }
    } catch (error) {
      recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
      return localEnvelope
    }
  }

  async function mergedAgentPresetsListCall(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal | undefined,
    peer: unknown,
  ): Promise<unknown> {
    const localEnvelope = (await (chainTarget.dispatchRpc as (this: unknown, ...callArgs: unknown[]) => unknown).call(
      raw,
      endpoint,
      payload,
      signal,
      peer,
    )) as unknown
    if (!isPlainObject(localEnvelope) || localEnvelope.ok !== true) return localEnvelope
    const lang = resolveInterceptLang(options.lang)
    if (pool !== undefined) {
      const online = pool.entries().filter((entry) => entry.serverId !== undefined && entry.client.state === 'online')
      if (online.length === 0) return localEnvelope
      const settled = await Promise.all(
        online.map((entry) =>
          entry.client.invoke('agentPresets', 'list', {}, signal).then(
            (value) => ({
              ok: true as const,
              value,
              identity: { serverId: entry.serverId as string, serverName: entry.displayName },
            }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
        ),
      )
      let acc = localEnvelope.value
      for (const result of settled) {
        if (!result.ok) {
          recordFailure(endpoint, result.error instanceof RelayError ? result.error.code : 'internal')
          continue
        }
        acc = mergeAgentPresetRosters(acc, result.value, result.identity, lang)
      }
      return { ok: true, value: acc }
    }
    const identity = relayIdentityOf(singleRelay)
    if (identity === undefined || singleRelay.state !== 'online') return localEnvelope
    try {
      const remote = await singleRelay.invoke('agentPresets', 'list', {}, signal)
      return { ok: true, value: mergeAgentPresetRosters(localEnvelope.value, remote, identity, lang) }
    } catch (error) {
      recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
      return localEnvelope
    }
  }

  async function forwardAgentPresetRead(
    args: unknown,
    signal: AbortSignal | undefined,
    payload: unknown,
    peer: unknown,
  ): Promise<unknown> {
    const rawPreset = isPlainObject(args) ? args.agentPreset : undefined
    const parts = typeof rawPreset === 'string' ? fromVirtual(rawPreset) : undefined
    if (parts === undefined) {
      return (chainTarget.dispatchRpc as (...callArgs: unknown[]) => unknown).call(raw, 'agentPresets/read', payload, signal, peer)
    }
    const verdict = validate('agentPresets/read', [parts])
    if (!verdict.ok) return failEnvelope('agentPresets/read', verdict.code, verdict.message)
    try {
      const remoteArgs = { ...(args as Record<string, unknown>), agentPreset: parts.id }
      const value = await verdict.client.invoke('agentPresets', 'read', remoteArgs, signal)
      if (!isPlainObject(value)) return { ok: true, value }
      const rawId = typeof value.agentPreset === 'string' && value.agentPreset !== '' ? value.agentPreset : parts.id
      const displayName = serverDisplayNameOf(verdict.serverId) ?? verdict.serverId
      const lang = resolveInterceptLang(options.lang)
      return {
        ok: true,
        value: {
          ...value,
          agentPreset: toVirtual(verdict.serverId, rawId),
          name: resolveRemotePresetName(rawId, value.name, displayName, lang),
        },
      }
    } catch (error) {
      const code = error instanceof RelayError ? error.code : 'internal'
      recordFailure('agentPresets/read', code)
      const message = code === 'not-shared' ? copy().closed : messageOf(error)
      return { ok: false, error: { code, message, details: error instanceof RelayError && isPlainObject(error.details) ? error.details : {} } }
    }
  }

  async function forwardEnvironmentListDirectories(
    namespace: 'environmentOption' | 'execHostOption',
    args: unknown,
    signal: AbortSignal | undefined,
    payload: unknown,
    peer: unknown,
  ): Promise<unknown> {
    const endpoint = `${namespace}/listDirectories`
    const rawHandle = isPlainObject(args) ? args.handle : undefined
    const parts = typeof rawHandle === 'string' ? fromVirtual(rawHandle) : undefined
    if (parts === undefined) {
      return (chainTarget.dispatchRpc as (...callArgs: unknown[]) => unknown).call(
        raw,
        endpoint,
        payload,
        signal,
        peer,
      )
    }
    const verdict = validate(endpoint, [parts])
    if (!verdict.ok) return failEnvelope(endpoint, verdict.code, verdict.message)
    try {
      const remoteArgs = { ...(args as Record<string, unknown>), handle: parts.id }
      const value = await verdict.client.invoke(namespace, 'listDirectories', remoteArgs, signal)
      return { ok: true, value }
    } catch (error) {
      const code = error instanceof RelayError ? error.code : 'internal'
      recordFailure(endpoint, code)
      const message = code === 'not-shared' ? copy().closed : messageOf(error)
      const rawDetails = error instanceof RelayError && isPlainObject(error.details) ? error.details : {}
      const hasHandle = typeof rawDetails.handle === 'string' && rawDetails.handle !== ''
      const hasHost = typeof rawDetails.host === 'string' && rawDetails.host !== ''
      const details =
        hasHandle || hasHost
          ? {
              ...rawDetails,
              ...(hasHandle ? { handle: toVirtual(verdict.serverId, rawDetails.handle as string) } : {}),
              ...(hasHost ? { host: toVirtual(verdict.serverId, rawDetails.host as string) } : {}),
            }
          : rawDetails
      return { ok: false, error: { code, message, details } }
    }
  }

  const WORKSPACE_FILES_METHODS: ReadonlySet<string> = new Set([
    'workspaceFiles/list',
    'workspaceFiles/changes',
    'workspaceFiles/read',
    'workspaceFiles/readBytes',
    'workspaceFiles/stat',
    'workspaceFiles/search',
  ])

  const SEARCH_STREAM_UNSUPPORTED_CODES: ReadonlySet<string> = new Set([
    'forbidden-method',
    'gateway/invocation-unavailable',
    'invocation-unavailable',
    'gateway/method-unavailable',
    'method-unavailable',
    'gateway/method-not-found',
    'method-not-found',
  ])

  function routeWorkspaceFilesLocation(args: unknown): { args: unknown } | { code: string; message: string } | undefined {
    if (!isPlainObject(args) || !isPlainObject(args.location)) return undefined
    const hostId = args.location.hostId
    if (typeof hostId !== 'string' || hostId === '') return undefined
    const hostParts = fromVirtual(hostId)
    if (hostParts === undefined) return undefined
    const scopeParts = typeof args.workspaceFileScopeId === 'string' ? fromVirtual(args.workspaceFileScopeId) : undefined
    const c = copy()
    if (scopeParts === undefined) {
      return { code: 'remote-unsupported', message: c.unsupported }
    }
    if (hostParts.serverId !== scopeParts.serverId) {
      return { code: 'remote-mismatch', message: c.mismatch }
    }
    return { args: { ...args, location: { ...args.location, hostId: hostParts.id } } }
  }

  const resolveRemoteArchivedIds = async (
    serverId: string,
    client: RelayClient,
    parentSignal: AbortSignal,
  ): Promise<ReadonlySet<string>> => {
    const cached = remoteArchivedByServer.get(serverId)
    if (cached !== undefined) return cached
    const snapshotAbort = createLinkedAbort(parentSignal)
    let iterator: AsyncIterator<unknown> | undefined
    try {
      const stream = client.openStream('workspace', 'follow', {}, snapshotAbort.signal)
      iterator = stream[Symbol.asyncIterator]()
      while (!snapshotAbort.signal.aborted) {
        const step = await iterator.next()
        if (step.done) break
        const frame = step.value
        if (!isPlainObject(frame)) continue
        if (frame.type === 'baseline' || frame.type === 'replace' || frame.type === 'snapshot') {
          const set = new Set<string>()
          if (isPlainObject(frame.value) && Array.isArray(frame.value.archivedSessionIds)) {
            for (const id of frame.value.archivedSessionIds) {
              if (typeof id === 'string' && id !== '') set.add(id)
            }
          }
          return set
        }
      }
      return new Set<string>()
    } catch {
      return new Set<string>()
    } finally {
      snapshotAbort.abort()
      snapshotAbort.dispose()
      if (iterator !== undefined) {
        void Promise.resolve(iterator.return?.()).catch(() => {})
      }
    }
  }

  async function* mergedSessionSearchStream(
    local: AsyncIterable<unknown>,
    targets: ReadonlyArray<{ serverId: string; client: RelayClient }>,
    remoteArgsByServer: Map<string, unknown>,
    childAbort: { signal: AbortSignal; abort: () => void; dispose: () => void },
  ): AsyncGenerator<unknown, void, undefined> {
    if (childAbort.signal.aborted) {
      childAbort.abort()
      childAbort.dispose()
      return
    }
    const endpoint = 'session/searchStream'
    const channel = createFrameChannel()
    const emittedSessionIds = new Set<string>()
    let localDone: SearchStreamDoneState | undefined
    const remoteDones: SearchStreamDoneState[] = []
    let closed = false
    let localFailed = false
    let localIterator: AsyncIterator<unknown> | undefined

    const onChildAbort = (): void => {
      if (!localFailed) channel.end()
    }
    childAbort.signal.addEventListener('abort', onChildAbort, { once: true })

    const dedupeMatchesFrame = (frame: Record<string, unknown>): Record<string, unknown> | null => {
      if (!Array.isArray(frame.items)) return null
      const items: unknown[] = []
      for (const item of frame.items) {
        if (!isPlainObject(item) || typeof item.sessionId !== 'string' || item.sessionId === '') continue
        if (emittedSessionIds.has(item.sessionId)) continue
        emittedSessionIds.add(item.sessionId)
        items.push(item)
      }
      return items.length > 0 ? { ...frame, type: 'matches', items } : null
    }

    const localPump = (async (): Promise<void> => {
      localIterator = local[Symbol.asyncIterator]()
      try {
        while (true) {
          if (closed || childAbort.signal.aborted) return
          const step = await localIterator.next()
          if (step.done || closed || childAbort.signal.aborted) return
          const frame = step.value
          if (!isPlainObject(frame)) continue
          if (frame.type === 'matches') {
            const deduped = dedupeMatchesFrame(frame)
            if (deduped !== null) channel.push(deduped)
          } else if (frame.type === 'done') {
            const progress = isPlainObject(frame.progress) ? frame.progress : undefined
            localDone = {
              hasMore: Boolean(frame.hasMore),
              available: Boolean(frame.available),
              complete: Boolean(frame.complete),
              ...(progress !== undefined ? { progress } : {}),
            }
          }
        }
      } catch (error) {
        if (closed || childAbort.signal.aborted) return
        localFailed = true
        childAbort.abort()
        channel.fail(error)
      }
    })()

    const remotePumps = targets.map(async ({ serverId, client }): Promise<void> => {
      const remoteArgs = remoteArgsByServer.get(serverId) ?? {}
      let receivedAnyFrame = false
      let serverDone: SearchStreamDoneState | undefined
      try {
        const stream = client.openStream('session', 'searchStream', remoteArgs, childAbort.signal)
        for await (const frame of stream) {
          if (closed || childAbort.signal.aborted) return
          receivedAnyFrame = true
          const mapped = virtualizeSearchStreamFrame(frame, serverId)
          if (mapped === null) continue
          if (mapped.kind === 'matches') {
            const deduped = dedupeMatchesFrame(mapped.frame)
            if (deduped !== null) channel.push(deduped)
          } else {
            serverDone = mapped.done
          }
        }
        if (serverDone !== undefined) remoteDones.push(serverDone)
      } catch (error) {
        if (closed || childAbort.signal.aborted) return
        if (!receivedAnyFrame && error instanceof RelayError && SEARCH_STREAM_UNSUPPORTED_CODES.has(error.code)) {
          const request = isPlainObject(remoteArgs) && isPlainObject(remoteArgs.request) ? remoteArgs.request : {}
          const archivedMode: 'exclude' | 'include' | 'only' =
            request.archived === 'include' || request.archived === 'only' ? request.archived : 'exclude'
          const query = typeof request.query === 'string' ? request.query : ''
          const seenSet = new Set(
            Array.isArray(request.seen)
              ? request.seen.filter((id): id is string => typeof id === 'string')
              : [],
          )
          try {
            const archivedSet =
              archivedMode === 'include' ? undefined : await resolveRemoteArchivedIds(serverId, client, childAbort.signal)
            if (closed || childAbort.signal.aborted) return
            const value = await client.invoke('session', 'search', { request: { query } }, childAbort.signal)
            if (closed || childAbort.signal.aborted) return
            const rawItems = isPlainObject(value) && Array.isArray(value.items) ? value.items : []
            const items: Record<string, unknown>[] = []
            for (const item of rawItems) {
              if (!isPlainObject(item) || typeof item.sessionId !== 'string' || item.sessionId === '') continue
              if (seenSet.has(item.sessionId)) continue
              if (archivedMode === 'exclude' && archivedSet!.has(item.sessionId)) continue
              if (archivedMode === 'only' && !archivedSet!.has(item.sessionId)) continue
              items.push({ ...normalizeLegacySearchItem(item), sessionId: toVirtual(serverId, item.sessionId) })
            }
            if (items.length > 0) {
              const deduped = dedupeMatchesFrame({ type: 'matches', items })
              if (deduped !== null) channel.push(deduped)
            }
            const hasMore = isPlainObject(value) ? Boolean(value.hasMore) : false
            remoteDones.push({ hasMore, available: true, complete: true })
          } catch (fallbackError) {
            if (!closed && !childAbort.signal.aborted) {
              recordFailure(endpoint, fallbackError instanceof RelayError ? fallbackError.code : 'internal')
            }
          }
          return
        }
        recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
      }
    })

    void Promise.all([localPump, ...remotePumps]).then(() => {
      if (localFailed) return
      if (!closed && !childAbort.signal.aborted) {
        channel.push(mergeSearchStreamDone(localDone, remoteDones))
      }
      channel.end()
    })

    try {
      while (true) {
        if (closed || (!localFailed && childAbort.signal.aborted)) return
        const step = await channel.next()
        if (step.done || closed || (!localFailed && childAbort.signal.aborted)) return
        yield step.value
      }
    } finally {
      closed = true
      childAbort.signal.removeEventListener('abort', onChildAbort)
      childAbort.abort()
      childAbort.dispose()
      channel.end()
      if (localIterator !== undefined) {
        void Promise.resolve(localIterator.return?.()).catch(() => {})
      }
    }
  }

  function routeEnvironmentSetSelection(args: unknown): { args: unknown } | { code: string; message: string } | undefined {
    if (!isPlainObject(args)) return undefined
    const sessionParts = typeof args.sessionId === 'string' ? fromVirtual(args.sessionId) : undefined
    const handleParts = typeof args.handle === 'string' ? fromVirtual(args.handle) : undefined
    if (sessionParts === undefined && handleParts === undefined) return undefined
    const c = copy()
    if (sessionParts === undefined || handleParts === undefined) {
      return { code: 'remote-unsupported', message: c.unsupported }
    }
    if (handleParts.serverId !== sessionParts.serverId) {
      return { code: 'remote-mismatch', message: c.mismatch }
    }
    return { args: { ...args, handle: handleParts.id } }
  }

  function routeSelectModel(
    args: unknown,
    idField: 'sessionId' | 'childSessionId' = 'sessionId',
  ): { args: unknown } | { code: string; message: string } | undefined {
    if (!isPlainObject(args)) return undefined
    const request = args.request
    if (!isPlainObject(request)) return undefined
    const sessionId = request[idField]
    const provider = request.provider
    if (typeof sessionId !== 'string' || typeof provider !== 'string') return undefined
    const sessionParts = fromVirtual(sessionId)
    const providerParts = fromVirtual(provider)
    if (sessionParts === undefined && providerParts === undefined) return undefined
    const c = copy()
    if (sessionParts === undefined) {
      return { code: 'remote-unsupported', message: c.modelGroupRemote }
    }
    const displayName = ((): string | undefined => {
      if (pool !== undefined) return pool.getByServerId(sessionParts.serverId)?.displayName
      if (singleGetServerId() !== sessionParts.serverId) return undefined
      return relayIdentityOf(singleRelay)?.serverName
    })()
    if (displayName === undefined) return undefined
    if (providerParts === undefined) {
      return { code: 'remote-unsupported', message: c.modelGroupPickServer(displayName) }
    }
    if (providerParts.serverId !== sessionParts.serverId) {
      return { code: 'remote-mismatch', message: c.modelGroupMismatch }
    }
    return { args: { ...args, request: { ...request, provider: providerParts.id } } }
  }

  const unsupportedEndpoints = new WeakMap<
    RelayClient,
    { dshVersion: string | undefined; fingerprints: unknown; endpoints: Set<string> }
  >()
  const clearUnsupported = (client: RelayClient): void => {
    unsupportedEndpoints.delete(client)
  }
  const isEndpointUnsupported = (client: RelayClient, endpoint: string): boolean => {
    if (client.state !== 'online') {
      unsupportedEndpoints.delete(client)
      return false
    }
    const entry = unsupportedEndpoints.get(client)
    if (entry === undefined) return false
    const info = client.handshakeInfo
    if (info?.dshVersion !== entry.dshVersion || info?.fingerprints !== entry.fingerprints) {
      unsupportedEndpoints.delete(client)
      return false
    }
    return entry.endpoints.has(endpoint)
  }
  const markEndpointUnsupported = (client: RelayClient, endpoint: string): void => {
    const info = client.handshakeInfo
    let entry = unsupportedEndpoints.get(client)
    if (
      entry === undefined ||
      info?.dshVersion !== entry.dshVersion ||
      info?.fingerprints !== entry.fingerprints
    ) {
      entry = { dshVersion: info?.dshVersion, fingerprints: info?.fingerprints, endpoints: new Set() }
      unsupportedEndpoints.set(client, entry)
    }
    entry.endpoints.add(endpoint)
  }

  const isNonOwnerPeer = (peer: unknown): boolean => {
    if (!isPlainObject(peer)) return false
    const principal = peer.principal
    if (!isPlainObject(principal)) return false
    return principal.kind !== 'owner'
  }

  const wrappedDispatch = function wrappedDispatch(
    this: unknown,
    endpoint: string,
    payload: unknown,
    signal: AbortSignal | undefined,
    peer: unknown,
  ): unknown {
    if (!installed || interceptBypass.getStore() === true || isNonOwnerPeer(peer)) {
      return (chainTarget.dispatchRpc as (...callArgs: unknown[]) => unknown).call(raw, endpoint, payload, signal, peer)
    }
    counters.dispatchRpc += 1
    if (endpoint === '$events/result') return forwardEventResult(payload, signal, peer)
    let args = argsOf(payload)
    if (endpoint === 'session/selectModel' || endpoint === 'subagents/selectModelByUser') {
      const idField = endpoint === 'subagents/selectModelByUser' ? 'childSessionId' : 'sessionId'
      const routed = routeSelectModel(args, idField)
      if (routed !== undefined) {
        if ('code' in routed) return failEnvelope(endpoint, routed.code, routed.message)
        args = routed.args
      }
    }
    if (endpoint === 'agentPresets/select' || endpoint === 'session/create') {
      const routed = routeSelectAgentPreset(endpoint, args)
      if (routed !== undefined) {
        if ('code' in routed) return failEnvelope(endpoint, routed.code, routed.message)
        args = routed.args
      }
    }
    if (endpoint === 'workspace/insertSessionBefore') {
      const bad = checkInsertSessionBeforeOrigin(args)
      if (bad !== undefined) return failEnvelope(endpoint, bad.code, bad.message)
    }
    if (endpoint === 'settings/update') {
      const found: VirtualParts[] = []
      deepScanVirtualIds(args, 10, found)
      if (found.length > 0) return failEnvelope('settings/update', 'remote-unsupported', copy().presetRemoteDefault)
    }
    if (endpoint === 'agentPresets/read') {
      return forwardAgentPresetRead(args, signal, payload, peer)
    }
    if (endpoint === 'environmentOption/listDirectories' || endpoint === 'execHostOption/listDirectories') {
      const namespace = endpoint === 'execHostOption/listDirectories' ? 'execHostOption' : 'environmentOption'
      return forwardEnvironmentListDirectories(namespace, args, signal, payload, peer)
    }
    if (endpoint === 'environmentOption/setSelection' || endpoint === 'execHostOption/setSelection') {
      const routed = routeEnvironmentSetSelection(args)
      if (routed !== undefined) {
        if ('code' in routed) return failEnvelope(endpoint, routed.code, routed.message)
        args = routed.args
      }
    }
    if (WORKSPACE_FILES_METHODS.has(endpoint)) {
      const routed = routeWorkspaceFilesLocation(args)
      if (routed !== undefined) {
        if ('code' in routed) return failEnvelope(endpoint, routed.code, routed.message)
        args = routed.args
      }
    }
    const fields = allClientFields(endpoint)
    const virtuals = collectVirtuals(fields, args)
    if (virtuals.length === 0) {
      if (endpoint === 'session/list') {
        return mergedSessionListCall(endpoint, payload, args, signal, peer)
      }
      if (endpoint === 'session/modelCatalog' || endpoint === 'models/catalog') {
        return mergedModelCatalogCall(endpoint, payload, signal, peer)
      }
      if (endpoint === 'session/search') {
        return mergedSessionSearchCall(endpoint, payload, args, signal, peer)
      }
      if (endpoint === 'agentPresets/list') {
        return mergedAgentPresetsListCall(endpoint, payload, signal, peer)
      }
      if (endpoint === 'workspace/checkResources') {
        const current = getCurrentSession()
        const remoteActive = current.kind === 'open'
          ? isVirtual(current.sessionId) && lastFollowedSession?.kind !== 'local'
          : lastFollowedSession?.kind === 'remote'
            ? true
            : lastFollowedSession?.kind === 'local'
              ? false
              : activeRemoteFollows.size > 0
        if (remoteActive) {
          const reqObj = isPlainObject(args) && isPlainObject(args.request) ? args.request : args
          const resources = isPlainObject(reqObj) ? reqObj.resources : undefined
          if (Array.isArray(resources) && resources.length > 0) {
            const dirPaths: string[] = []
            let validDirs = true
            for (const entry of resources) {
              if (!isPlainObject(entry) || entry.kind !== 'dir' || typeof entry.path !== 'string' || entry.path === '') {
                validDirs = false
                break
              }
              dirPaths.push(entry.path)
            }
            if (validDirs && dirPaths.every((p) => isDisjointRemotePath(p, false))) {
              return { ok: true, value: { unavailable: [] } }
            }
          }
        }
      }
      if (endpoint === 'desktopFiles/open') {
        const reqObj = isPlainObject(args) && isPlainObject(args.request) ? args.request : args
        if (isPlainObject(reqObj) && typeof reqObj.path === 'string' && isDisjointRemotePath(reqObj.path)) {
          return failEnvelope(endpoint, 'remote-unsupported', copy().desktopFileOpenUnsupported)
        }
      }
      if (endpoint === 'desktopFiles/applications') {
        const reqObj = isPlainObject(args) && isPlainObject(args.request) ? args.request : args
        if (isPlainObject(reqObj) && typeof reqObj.path === 'string' && isDisjointRemotePath(reqObj.path)) {
          return failEnvelope(endpoint, 'remote-unsupported', copy().desktopFileOpenUnsupported)
        }
      }
      if (endpoint === 'session/create' || endpoint === 'session/fork') {
        const result = (chainTarget.dispatchRpc as (...callArgs: unknown[]) => unknown).call(raw, endpoint, payload, signal, peer)
        return observeRpcResult(result, (res) => {
          if (!isPlainObject(res.value)) return
          const record = isPlainObject(res.value.session)
            ? res.value.session
            : isPlainObject(res.value.header)
              ? res.value.header
              : res.value
          const id = sessionItemId(record) ?? sessionItemId(res.value)
          const cwd = typeof record.cwd === 'string' && record.cwd !== '' ? record.cwd : res.value.cwd
          if (isLocalTrackedSessionId(id)) {
            bumpSessionMutationSeq(id)
            localSessionRemovedAtSeq.delete(id)
            if (record.origin === 'subagent' || res.value.origin === 'subagent') {
              const parentId = extractParentSessionId(record) ?? extractParentSessionId(res.value)
              noteLocalSessionMeta(id, true, parentId)
            }
          }
          noteLocalSessionCwd(id, cwd)
        }, signal)
      }
      if (endpoint === 'session/projections') {
        const reqObj = isPlainObject(args) && isPlainObject(args.request) ? args.request : args
        const sessionId = isPlainObject(reqObj) ? sessionItemId(reqObj) : undefined
        const capturedLifecycleGen = sessionId !== undefined ? (localSessionLifecycleGen.get(sessionId) ?? 0) : 0
        const capturedProjWriteGen = sessionId !== undefined ? (localSessionProjWriteGen.get(sessionId) ?? 0) : 0
        const result = (chainTarget.dispatchRpc as (...callArgs: unknown[]) => unknown).call(raw, endpoint, payload, signal, peer)
        return observeRpcResult(result, (res) => {
          if (sessionId === undefined || !isLocalTrackedSessionId(sessionId)) return
          if ((localSessionLifecycleGen.get(sessionId) ?? 0) !== capturedLifecycleGen) return
          const projChanged = (localSessionProjWriteGen.get(sessionId) ?? 0) !== capturedProjWriteGen
          if (res.value === null) {
            if (!projChanged) {
              clearCachedWorkingDirectory(sessionId)
            }
            return
          }
          applyProjectionBlock(sessionId, res.value, 'seed', projChanged)
        }, signal)
      }
      if (endpoint === 'session/delete') {
        const reqObj = isPlainObject(args) && isPlainObject(args.request) ? args.request : args
        const sessionId = isPlainObject(reqObj) ? sessionItemId(reqObj) : undefined
        const result = (chainTarget.dispatchRpc as (...callArgs: unknown[]) => unknown).call(raw, endpoint, payload, signal, peer)
        return observeRpcResult(result, () => {
          removeLocalSession(sessionId, 'delete')
        })
      }
      if (endpoint === 'workspace/deleteSession') {
        const reqObj = isPlainObject(args) && isPlainObject(args.request) ? args.request : args
        const sessionId = isPlainObject(reqObj) ? sessionItemId(reqObj) : undefined
        const result = (chainTarget.dispatchRpc as (...callArgs: unknown[]) => unknown).call(raw, endpoint, payload, signal, peer)
        return observeRpcResult(result, (res) => {
          const deletedIds = isPlainObject(res.value) && Array.isArray(res.value.deletedSessionIds)
            ? res.value.deletedSessionIds.filter((id): id is string => typeof id === 'string' && id !== '')
            : []
          if (deletedIds.length > 0) {
            for (const id of deletedIds) {
              removeLocalSession(id, 'delete')
            }
          } else {
            removeLocalSession(sessionId, 'delete')
          }
        })
      }
      return (chainTarget.dispatchRpc as (...callArgs: unknown[]) => unknown).call(raw, endpoint, payload, signal, peer)
    }
    if (fields === undefined && endpoint.startsWith('workspace/')) {
      return failEnvelope(endpoint, 'remote-unsupported', remoteWorkspaceUnsupportedMessage(endpoint, copy()))
    }
    return forwardInvoke(endpoint, args, virtuals, signal, peer)
  }

  const wrappedOpen = function wrappedOpenWireStream(
    this: unknown,
    endpoint: string,
    payload: unknown,
    uplink: unknown,
    peer: unknown,
    signal: AbortSignal | undefined,
    control: unknown,
    uplinkWindow?: unknown,
  ): unknown {
    if (!installed || interceptBypass.getStore() === true || isNonOwnerPeer(peer)) {
      return (chainTarget.openWireStream as (...callArgs: unknown[]) => unknown).call(
        raw,
        endpoint,
        payload,
        uplink,
        peer,
        signal,
        control,
        uplinkWindow,
      )
    }
    counters.openWireStream += 1
    const probe = isPlainObject(payload) ? probePayloads.get(payload) : undefined
    if (probe !== undefined) probe.entered = true
    if (endpoint === '$events') {
      const open = chainTarget.openWireStream as (this: unknown, ...callArgs: unknown[]) => unknown
      return (async (): Promise<unknown> => {
        const local = await open.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow)
        if (!isAsyncIterable(local)) return local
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
            ensureRemoteDefault: (sid, sig) => ensureCatalog(sid, { signal: sig }).then(() => undefined),
            onRemoteCatalogInvalidated: (sid) => {
              invalidateCatalog(sid)
              void ensureCatalog(sid, { reason: 'invalidation', timeoutMs: Infinity })
            },
            watchPool,
            isServerTransientOffline: (sid) => transientOfflineServers.has(sid),
            onServerSessionsRemoved: (fn) => {
              eventRemovalSinks.add(fn)
              return () => {
                eventRemovalSinks.delete(fn)
              }
            },
            onWorkspaceSessionsRemoved: (fn) => {
              workspaceSessionRemovalSinks.add(fn)
              return () => {
                workspaceSessionRemovalSinks.delete(fn)
              }
            },
            getPurgeSeq: currentPurgeSeq,
            getServerInvalidationEpoch,
            isPurgedSince,
            filterSessionList: filterSessionListSince,
            rememberSession: rememberVirtualSessionId,
            onSessionStatus: (sid, sessId, running) => prewarmScheduler?.noteSessionStatus(sid, sessId, running),
            onLocalEvent: noteLocalEventFrame,
          })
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
          ensureRemoteDefault: (sid, sig) => ensureCatalog(sid, { signal: sig }).then(() => undefined),
          onRemoteCatalogInvalidated: (sid) => {
            invalidateCatalog(sid)
            void ensureCatalog(sid, { reason: 'invalidation', timeoutMs: Infinity })
          },
          onWorkspaceSessionsRemoved: (fn) => {
            workspaceSessionRemovalSinks.add(fn)
            return () => {
              workspaceSessionRemovalSinks.delete(fn)
            }
          },
          getPurgeSeq: currentPurgeSeq,
          getServerInvalidationEpoch,
          isPurgedSince,
          filterSessionList: filterSessionListSince,
          onSessionStatus: (sid, sessId, running) => prewarmScheduler?.noteSessionStatus(sid, sessId, running),
          onLocalEvent: noteLocalEventFrame,
        })
      })()
    }
    let args = argsOf(payload)
    if (WORKSPACE_FILES_METHODS.has(endpoint)) {
      const routed = routeWorkspaceFilesLocation(args)
      if (routed !== undefined) {
        if ('code' in routed) {
          releaseUplink(uplink)
          throwRecorded(endpoint, routed.code, routed.message)
        }
        args = routed.args
      }
    }
    const fields = allClientFields(endpoint)
    const virtuals = collectVirtuals(fields, args)
    if (virtuals.length === 0) {
      if (endpoint === 'session/searchStream' && probe === undefined) {
        const targets: Array<{ serverId: string; client: RelayClient }> =
          pool !== undefined
            ? pool
                .entries()
                .filter((entry) => entry.serverId !== undefined && entry.client.state === 'online')
                .map((entry) => ({ serverId: entry.serverId as string, client: entry.client }))
            : (() => {
                const identity = relayIdentityOf(singleRelay)
                return identity !== undefined && singleRelay.state === 'online'
                  ? [{ serverId: identity.serverId, client: singleRelay }]
                  : []
              })()
        const { localArgs, remoteArgsByServer } = splitSearchStreamRequest(
          args,
          targets.map((t) => t.serverId),
        )
        const localPayload = isPlainObject(payload) ? { ...payload, args: localArgs } : payload
        const open = chainTarget.openWireStream as (this: unknown, ...callArgs: unknown[]) => unknown
        const childAbort = createLinkedAbort(signal)
        return (async (): Promise<unknown> => {
          let local: unknown
          try {
            local = await open.call(raw, endpoint, localPayload, uplink, peer, childAbort.signal, control, uplinkWindow)
          } catch (error) {
            childAbort.abort()
            childAbort.dispose()
            throw error
          }
          if (!isAsyncIterable(local)) {
            childAbort.abort()
            childAbort.dispose()
            return local
          }
          return mergedSessionSearchStream(local, targets, remoteArgsByServer, childAbort)
        })()
      }
      if (endpoint === 'session/follow') {
        const address = isPlainObject(args) && isPlainObject(args.request) ? args.request.address : undefined
        if (isPlainObject(address)) {
          const isLocalSessionFollow =
            address.kind === 'session' &&
            typeof address.sessionId === 'string' &&
            address.sessionId !== '' &&
            !isVirtual(address.sessionId)
          const isLocalSubagentFollow =
            address.kind === 'subagent' &&
            typeof address.childSessionId === 'string' &&
            address.childSessionId !== '' &&
            !isVirtual(address.childSessionId) &&
            (address.parentSessionId === undefined ||
              (typeof address.parentSessionId === 'string' && !isVirtual(address.parentSessionId)))
          if (isLocalSessionFollow || isLocalSubagentFollow) {
            lastFollowedSession = { kind: 'local' }
            if (probe === undefined) {
              const localSessionId = isLocalSubagentFollow
                ? (address.childSessionId as string)
                : (address.sessionId as string)
              const followParentSessionId = isLocalSubagentFollow && typeof address.parentSessionId === 'string' && address.parentSessionId !== ''
                ? address.parentSessionId
                : undefined
              const capturedLifecycleGen = localSessionLifecycleGen.get(localSessionId) ?? 0
              const capturedParentLifecycleGen = followParentSessionId !== undefined
                ? (localSessionLifecycleGen.get(followParentSessionId) ?? 0)
                : undefined
              const open = chainTarget.openWireStream as (this: unknown, ...callArgs: unknown[]) => unknown
              return (async (): Promise<unknown> => {
                const local = await open.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow)
                if (!isAsyncIterable(local)) return local
                return observeLocalSessionFollow(
                  local,
                  localSessionId,
                  capturedLifecycleGen,
                  signal,
                  isLocalSubagentFollow,
                  followParentSessionId,
                  capturedParentLifecycleGen,
                )
              })()
            }
          }
        }
      }
      if (endpoint === 'forgePanel/changeRequestStates' || endpoint === 'sessionStatus/follow') {
        if (probe !== undefined) {
          return (chainTarget.openWireStream as (...callArgs: unknown[]) => unknown).call(
            raw,
            endpoint,
            payload,
            uplink,
            peer,
            signal,
            control,
            uplinkWindow,
          )
        }
        const open = chainTarget.openWireStream as (this: unknown, ...callArgs: unknown[]) => unknown
        const isSessionStatus = endpoint === 'sessionStatus/follow'
        return (async (): Promise<unknown> => {
          const local = await open.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow)
          if (!isAsyncIterable(local)) return local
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
          })
        })()
      }
      if (endpoint === 'workspace/follow' || endpoint === 'session/control') {
        if (probe !== undefined) {
          return (chainTarget.openWireStream as (...callArgs: unknown[]) => unknown).call(
            raw,
            endpoint,
            payload,
            uplink,
            peer,
            signal,
            control,
            uplinkWindow,
          )
        }
        const slash = endpoint.indexOf('/')
        const namespace = slash === -1 ? endpoint : endpoint.slice(0, slash)
        const method = slash === -1 ? '' : endpoint.slice(slash + 1)
        const open = chainTarget.openWireStream as (this: unknown, ...callArgs: unknown[]) => unknown
        return (async (): Promise<unknown> => {
          const local = await open.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow)
          if (!isAsyncIterable(local)) return local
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
              removedEnvironmentEpochsByServer,
              lang: options.lang,
              ...(endpoint === 'workspace/follow'
                ? { acquireRemoteLeg: acquireWorkspaceFollowLeg, acquireLocalWorkspaceSub }
                : { onLocalFrame: (_ep, frame) => noteLocalControlSessionFrame(frame) }),
              onRemoteFrame: (sid, ep, frame) => {
                if (ep === 'workspace/follow') {
                  recordRemoteWorkspaceFrame(sid, ep, frame)
                  prewarmScheduler?.noteWorkspaceFrame(sid, frame)
                } else {
                  const filtered = filterDeletedRemoteControlFrame(sid, frame)
                  if (filtered === undefined) return
                  noteRemoteControlWorkingDirectoryHosts(sid, filtered)
                  noteRemoteControlModelSelection(sid, filtered, peer)
                  prewarmScheduler?.noteControlFrame(sid, filtered)
                }
              },
              onRemoteServerGone: (sid) => {
                remoteWorkspacePathsByServer.delete(sid)
              },
              onWorkspaceRemoved: (sid, rawSessionIds) => purgeRemovedWorkspaceSessions(sid, rawSessionIds),
              onRemoteSessionsDeleted: (fn) => {
                deletedRemoteSessionSinks.add(fn)
                return () => {
                  deletedRemoteSessionSinks.delete(fn)
                }
              },
              getRemoteDefault: remoteDefaultOf,
              ensureRemoteDefault: (sid, sig) => ensureCatalog(sid, { signal: sig }).then(() => undefined),
            })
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
            ...(endpoint === 'workspace/follow'
              ? { acquireRemoteLeg: acquireWorkspaceFollowLeg, acquireLocalWorkspaceSub }
              : { onLocalFrame: (_ep, frame) => noteLocalControlSessionFrame(frame) }),
            onRemoteFrame: (sid, ep, frame) => {
              if (ep === 'workspace/follow') {
                recordRemoteWorkspaceFrame(sid, ep, frame)
                prewarmScheduler?.noteWorkspaceFrame(sid, frame)
              } else {
                const filtered = filterDeletedRemoteControlFrame(sid, frame)
                if (filtered === undefined) return
                noteRemoteControlWorkingDirectoryHosts(sid, filtered)
                noteRemoteControlModelSelection(sid, filtered, peer)
                prewarmScheduler?.noteControlFrame(sid, filtered)
              }
            },
            onRemoteServerGone: (sid) => {
              remoteWorkspacePathsByServer.delete(sid)
            },
            onWorkspaceRemoved: (sid, rawSessionIds) => purgeRemovedWorkspaceSessions(sid, rawSessionIds),
            onRemoteSessionsDeleted: (fn) => {
              deletedRemoteSessionSinks.add(fn)
              return () => {
                deletedRemoteSessionSinks.delete(fn)
              }
            },
            getRemoteDefault: remoteDefaultOf,
            ensureRemoteDefault: (sid, sig) => ensureCatalog(sid, { signal: sig }).then(() => undefined),
            ...(createSessionInventorySlot !== undefined
              ? { createSessionInventorySlot: () => createSessionInventorySlot(undefined) }
              : {}),
          })
        })()
      }
      return (chainTarget.openWireStream as (...callArgs: unknown[]) => unknown).call(
        raw,
        endpoint,
        payload,
        uplink,
        peer,
        signal,
        control,
        uplinkWindow,
      )
    }
    const verdict = validate(endpoint, virtuals)
    if (!verdict.ok) {
      const offlineFollowServerId = virtuals[0].serverId
      if (
        verdict.code === 'remote-offline' &&
        endpoint === 'session/follow' &&
        pool !== undefined &&
        historyCache !== undefined &&
        transientOfflineServers.has(offlineFollowServerId)
      ) {
        let offlineClone: unknown
        let offlineAddress: SessionAddressInput | undefined
        try {
          offlineClone = structuredClone(args)
          const fields = allClientFields(endpoint)
          if (fields !== undefined) restoreRegisteredFields(fields, offlineClone)
          offlineAddress =
            isPlainObject(offlineClone) && isPlainObject(offlineClone.request)
              ? (offlineClone.request.address as SessionAddressInput | undefined)
              : undefined
        } catch {
          offlineAddress = undefined
        }
        const offlinePurgeSeq = currentPurgeSeq()
        const offlineServerEpoch = getServerFollowInvalidationEpoch(offlineFollowServerId)
        const normalizedOfflineAddress = offlineAddress !== undefined ? normalizeSessionAddress(offlineAddress) : undefined
        const offlineTargetIds =
          normalizedOfflineAddress !== undefined
            ? mergeUniqueParts([virtuals, sessionPartsOfAddress(offlineFollowServerId, offlineAddress)])
            : virtuals
        const cached =
          normalizedOfflineAddress !== undefined
            ? historyCache.getSnapshot(offlineFollowServerId, offlineAddress!, { promoteToVisited: true })
            : undefined
        if (cached !== undefined) {
          releaseUplink(uplink)
          const wantsAssistantStream =
            isPlainObject(offlineClone) && isPlainObject(offlineClone.request) && offlineClone.request.assistantStream === true
          const cachedSnapYield = prepareSnapshotForYield(cached.snapshot, wantsAssistantStream)
          const offlinePrimarySessionId =
            normalizedOfflineAddress !== undefined ? normalizedOfflineAddress.sessionId : offlineTargetIds[0].id
          const claimed = { serverId: offlineFollowServerId, id: offlinePrimarySessionId }
          const offlineAttachedParentIds = new Set<string>(
            normalizedOfflineAddress?.parentSessionId !== undefined &&
              normalizedOfflineAddress.parentSessionId !== offlinePrimarySessionId
              ? [normalizedOfflineAddress.parentSessionId]
              : [],
          )
          for (const parts of offlineTargetIds) {
            if (parts.serverId === offlineFollowServerId && parts.id !== offlinePrimarySessionId) {
              offlineAttachedParentIds.add(parts.id)
            }
          }
          if (
            getServerFollowInvalidationEpoch(offlineFollowServerId) === offlineServerEpoch &&
            !isTargetPurgedSince(offlineTargetIds, offlinePurgeSeq) &&
            !isFrameHeaderPurged(cachedSnapYield, offlineFollowServerId, offlinePurgeSeq)
          ) {
            clearClosed(offlineTargetIds)
            if (
              normalizedOfflineAddress?.parentSessionId !== undefined &&
              normalizedOfflineAddress.parentSessionId !== normalizedOfflineAddress.sessionId
            ) {
              recordAttachedParents(offlineFollowServerId, normalizedOfflineAddress.sessionId, [normalizedOfflineAddress.parentSessionId])
            }
            if (isPlainObject(cachedSnapYield.header)) {
              for (const parentId of attachedParentIdsOfHeader(cachedSnapYield.header)) {
                if (parentId !== offlinePrimarySessionId) offlineAttachedParentIds.add(parentId)
              }
              recordRemoteSessionCwd(
                offlineFollowServerId,
                cachedSnapYield.header.id,
                cachedSnapYield.header.cwd,
                mergeParentIds(attachedParentIdsOfHeader(cachedSnapYield.header), attachedParentIdsOfAddress(offlineAddress)),
              )
            }
            noteRemoteFollowSnapshotHost(offlineFollowServerId, cachedSnapYield, offlinePrimarySessionId)
          }
          let offlineStopReason: FollowStopReason | undefined
          const linkedAbort = createLinkedAbort(signal)
          const abortOfflineFollow = (reason: FollowStopReason = 'removed'): void => {
            offlineStopReason ??= reason
            linkedAbort.abort()
          }
          rememberVirtualSessionId(toVirtual(claimed.serverId, claimed.id))
          lastFollowedSession = {
            kind: 'remote',
            serverId: claimed.serverId,
            sessionId: claimed.id,
            attachedParentIds: offlineAttachedParentIds,
          }
          const token = Symbol()
          activeRemoteFollows.set(token, {
            serverId: claimed.serverId,
            sessionId: claimed.id,
            attachedParentIds: offlineAttachedParentIds,
            abort: abortOfflineFollow,
            unselectedModelState: 'none',
            hasYieldedSnapshot: false,
            reopenForModelDefault: () => abortOfflineFollow('model-default-refresh'),
          })
          return (async function* () {
            try {
              const isOfflinePurged = (): boolean =>
                getServerFollowInvalidationEpoch(offlineFollowServerId) !== offlineServerEpoch ||
                isTargetPurgedSince(offlineTargetIds, offlinePurgeSeq) ||
                isPurgedSince(offlineFollowServerId, offlinePrimarySessionId, offlinePurgeSeq) ||
                [...offlineAttachedParentIds].some((id) => isPurgedSince(offlineFollowServerId, id, offlinePurgeSeq))
              const throwOfflinePairingLoss = (): void => {
                if (signal?.aborted === true || isOfflinePurged()) return
                if (offlineStopReason !== 'revoked' && offlineStopReason !== 'unpaired') return
                recordFailure(endpoint, offlineStopReason)
                const c = copy()
                throw new CodedStreamError(offlineStopReason, offlineStopReason === 'revoked' ? c.revoked : c.unpaired)
              }
              if (isOfflinePurged() || isFrameHeaderPurged(cachedSnapYield, offlineFollowServerId, offlinePurgeSeq)) return
              if (linkedAbort.signal.aborted) {
                throwOfflinePairingLoss()
                return
              }
              const offlineDecision = prepareFollowSnapshotModelSelection(
                peer,
                offlineFollowServerId,
                offlinePrimarySessionId,
                cachedSnapYield,
                remoteDefaultOf(offlineFollowServerId),
              )
              yield rewriteFrame(
                'session/follow',
                cachedSnapYield,
                offlineFollowServerId,
                offlineDecision.action === 'omit-reset' ? undefined : offlineDecision.remoteDefault,
              )
              let serve = await waitForOnline(undefined, linkedAbort.signal, offlineFollowServerId)
              let currentClient: RelayClient | undefined = undefined
              let reopenDelayMs = REMOTE_REOPEN_FIRST_MS
              while (serve === 'swapped' || (serve === 'online' && currentClient === undefined)) {
                const next = pool.getByServerId(offlineFollowServerId)?.client
                if (next === undefined) {
                  serve = await waitForOnline(undefined, linkedAbort.signal, offlineFollowServerId)
                  continue
                }
                currentClient = next
                if (currentClient.state === 'online') {
                  serve = await waitServeAgain(currentClient, linkedAbort.signal, reopenDelayMs, offlineFollowServerId)
                  reopenDelayMs = Math.min(reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS)
                } else {
                  serve = await waitForOnline(currentClient, linkedAbort.signal, offlineFollowServerId)
                }
              }
              if (serve === 'aborted') {
                throwOfflinePairingLoss()
                return
              }
              if (serve !== 'online') {
                recordFailure(endpoint, serve)
                const c = copy()
                throw new CodedStreamError(serve, serve === 'revoked' ? c.revoked : c.unpaired)
              }
            } finally {
              linkedAbort.dispose()
              activeRemoteFollows.delete(token)
            }
          })()
        }
      }
      releaseUplink(uplink)
      throwRecorded(endpoint, verdict.code, verdict.message)
    }
    if (isRemoteWrite(endpoint) && verdict.client.state !== 'online') {
      releaseUplink(uplink)
      throwRecorded(endpoint, 'remote-offline', copy().writeOffline)
    }
    const forwardsUplink = REMOTE_UPLINK_STREAM_METHODS.has(endpoint) && isAsyncIterable(uplink)
    if (!forwardsUplink) releaseUplink(uplink)
    const normalizedWindow = forwardsUplink ? normalizeUplinkWindow(uplinkWindow) : undefined
    const serverId = verdict.serverId
    const client = verdict.client
    const slash = endpoint.indexOf('/')
    const namespace = slash === -1 ? endpoint : endpoint.slice(0, slash)
    const method = slash === -1 ? '' : endpoint.slice(slash + 1)
    const isSessionFollow = endpoint === 'session/follow'
    const hasCallerSignal = signal !== undefined
    const followPurgeSeq = isSessionFollow ? currentPurgeSeq() : undefined
    const followServerEpoch = getServerFollowInvalidationEpoch(serverId)
    let followStopReason: FollowStopReason | undefined
    const followAbort = isSessionFollow ? createLinkedAbort(signal) : undefined
    const abortFollow = (reason: FollowStopReason = 'removed'): void => {
      followStopReason ??= reason
      followAbort!.abort()
    }
    const getFollowStopReason = isSessionFollow ? (): FollowStopReason | undefined => followStopReason : undefined
    let followReopenDeferred = false
    let followPendingDeferredReopen = false
    const followRecord = isSessionFollow
      ? {
          serverId: '',
          sessionId: '',
          attachedParentIds: new Set<string>(),
          abort: abortFollow,
          unselectedModelState: 'none' as ActiveFollowModelState,
          hasYieldedSnapshot: false,
          reopenForModelDefault: (): void => {
            if (followReopenDeferred) {
              followPendingDeferredReopen = true
              return
            }
            abortFollow('model-default-refresh')
          },
        }
      : undefined
    const followModelHandle: ActiveRemoteFollowModelHandle | undefined =
      followRecord !== undefined
        ? {
            setModelState(state, yieldedSnapshot) {
              followRecord.unselectedModelState = state
              if (yieldedSnapshot) followRecord.hasYieldedSnapshot = true
            },
            setReopenDeferred(defer) {
              followReopenDeferred = defer
              const hadPending = followPendingDeferredReopen
              if (!defer) followPendingDeferredReopen = false
              return hadPending
            },
          }
        : undefined
    const streamSignal = followAbort?.signal ?? signal
    let upstream: AsyncIterable<unknown>
    let clone: unknown
    let held: AsyncGenerator<unknown>
    let followTargetIds = virtuals
    let followPrimarySessionId: string | undefined
    let followAttachedParentIds: Set<string> | undefined
    let normalizedFollowAddress: ReturnType<typeof normalizeSessionAddress>
    try {
      clone = structuredClone(args)
      const fields = allClientFields(endpoint)
      if (fields !== undefined) restoreRegisteredFields(fields, clone)

      const rawFollowAddress =
        isSessionFollow && isPlainObject(clone) && isPlainObject(clone.request)
          ? (clone.request.address as SessionAddressInput | undefined)
          : undefined
      normalizedFollowAddress = isSessionFollow && rawFollowAddress !== undefined ? normalizeSessionAddress(rawFollowAddress) : undefined
      const followAddressValid = normalizedFollowAddress !== undefined
      if (isSessionFollow && rawFollowAddress !== undefined && followAddressValid) {
        followTargetIds = mergeUniqueParts([virtuals, sessionPartsOfAddress(serverId, rawFollowAddress)])
      }
      if (isSessionFollow && followTargetIds.length > 0) {
        const claimedServerId = followTargetIds[0].serverId
        followPrimarySessionId =
          normalizedFollowAddress !== undefined ? normalizedFollowAddress.sessionId : followTargetIds[0].id
        followAttachedParentIds = new Set<string>(
          normalizedFollowAddress?.parentSessionId !== undefined &&
            normalizedFollowAddress.parentSessionId !== followPrimarySessionId
            ? [normalizedFollowAddress.parentSessionId]
            : [],
        )
        for (const parts of followTargetIds) {
          if (parts.serverId === claimedServerId && parts.id !== followPrimarySessionId) {
            followAttachedParentIds.add(parts.id)
          }
        }
      }

      if (isSessionFollow && historyCache !== undefined && rawFollowAddress !== undefined && followAddressValid) {
        const handoff = historyCache.takeHandoff(serverId, rawFollowAddress)
        const cached = handoff === undefined ? historyCache.getSnapshot(serverId, rawFollowAddress, { promoteToVisited: true }) : undefined
        if (handoff !== undefined || cached !== undefined) {
          held = followSessionSwr(
            client,
            serverId,
            followTargetIds,
            streamSignal,
            clone,
            rawFollowAddress,
            handoff,
            cached,
            followPurgeSeq,
            hasCallerSignal,
            followPrimarySessionId,
            followAttachedParentIds,
            followServerEpoch,
            signal,
            getFollowStopReason,
            followModelHandle,
            peer,
          )
        } else {
          upstream = client.openStream(namespace, method, clone, streamSignal)
          held = rewriteUpstream(
            endpoint,
            client,
            upstream,
            serverId,
            followTargetIds,
            streamSignal,
            (serving) => serving.openStream(namespace, method, clone, streamSignal),
            rawFollowAddress,
            followPurgeSeq,
            hasCallerSignal,
            followPrimarySessionId,
            followAttachedParentIds,
            followServerEpoch,
            signal,
            getFollowStopReason,
            followModelHandle,
            peer,
          )
        }
      } else {
        upstream = forwardsUplink
          ? client.openStream(
              namespace,
              method,
              clone,
              streamSignal,
              {
                uplink: uplink as AsyncIterable<unknown>,
                ...(normalizedWindow !== undefined ? { uplinkWindow: normalizedWindow } : {}),
              },
            )
          : client.openStream(namespace, method, clone, streamSignal)
        held = rewriteUpstream(
          endpoint,
          client,
          upstream,
          serverId,
          followTargetIds,
          streamSignal,
          (serving) => serving.openStream(namespace, method, clone, streamSignal),
          followAddressValid ? rawFollowAddress : undefined,
          followPurgeSeq,
          hasCallerSignal,
          followPrimarySessionId,
          followAttachedParentIds,
          followServerEpoch,
          signal,
          getFollowStopReason,
          followModelHandle,
          peer,
        )
      }
    } catch (error) {
      followAbort?.dispose()
      if (forwardsUplink) releaseUplink(uplink)
      const code = error instanceof RelayError ? error.code : 'internal'
      throwRecorded(endpoint, code, messageOf(error))
    }
    if (isSessionFollow) {
      const claimedServerId = followTargetIds[0].serverId
      const claimedId = followPrimarySessionId ?? followTargetIds[0].id
      const attachedParentIds = followAttachedParentIds ?? new Set<string>()
      if (
        normalizedFollowAddress?.parentSessionId !== undefined &&
        normalizedFollowAddress.parentSessionId !== normalizedFollowAddress.sessionId &&
        !isTargetPurgedSince(followTargetIds, followPurgeSeq)
      ) {
        recordAttachedParents(serverId, normalizedFollowAddress.sessionId, [normalizedFollowAddress.parentSessionId])
      }
      rememberVirtualSessionId(toVirtual(claimedServerId, claimedId))
      lastFollowedSession = { kind: 'remote', serverId: claimedServerId, sessionId: claimedId, attachedParentIds }
      const token = Symbol()
      followRecord!.serverId = claimedServerId
      followRecord!.sessionId = claimedId
      followRecord!.attachedParentIds = attachedParentIds
      activeRemoteFollows.set(token, followRecord!)
      return (async function* () {
        try {
          yield* held
        } finally {
          followAbort!.dispose()
          activeRemoteFollows.delete(token)
        }
      })()
    }
    return held
  }

  gateway.openWireStream = wrappedOpen as unknown
  gateway.dispatchRpc = wrappedDispatch as unknown
  wrappers.openWireStream = wrappedOpen
  wrappers.dispatchRpc = wrappedDispatch
  log?.('intercept installed (shape notes: %s)', shape.ok ? shape.notes.join('; ') || 'none' : 'n/a')

  return {
    uninstall() {
      if (!installed) return
      installed = false
      offRememberSummary()
      remoteSessionCwds.clear()
      remoteArchivedByServer.clear()
      activeWorkspaceLegsByServer.clear()
      activeLocalFollowSubs.clear()
      clearLocalWorkspaceState()
      localSessionDirsById.clear()
      localSessionMutationSeq = 0
      localSessionListCallSeq = 0
      lastAppliedFullListCallSeq = -1
      localSessionEventSeqById.clear()
      localSessionRemovedAtSeq.clear()
      localSessionLifecycleGen.clear()
      localSessionProjWriteGen.clear()
      localSavedPaths.clear()
      remoteWorkspacePathsByServer.clear()
      attachedChildrenByParent.clear()
      knownVirtualSessionsByServer.clear()
      eventRemovalSinks.clear()
      workspaceSessionRemovalSinks.clear()
      deletedRemoteSessionSinks.clear()
      deletedRemoteSessionsByServer.clear()
      entryServerIds.clear()
      transientOfflineServers.clear()
      sessionPurgedAtSeq.clear()
      closedClearWaiters.clear()
      activeRemoteFollows.clear()
      defaultPeerSeededDefaults.clear()
      modelSelectionClearEpoch.clear()
      lastFollowedSession = undefined
      prewarmScheduler?.dispose()
      historyCache?.clearAll()
      foregroundActiveByServer.clear()
      foregroundBusyListeners.clear()
      for (const listener of [...uninstallListeners]) listener()
      offCatalogWatch?.()
      offCatalogWatch = undefined
      for (const unsubscribe of catalogWatched.values()) unsubscribe()
      catalogWatched.clear()
      for (const key of serverCatalogSlots.keys()) invalidateCatalog(key)
      serverCatalogSlots.clear()
      for (const name of ['openWireStream', 'dispatchRpc']) {
        if (gateway[name] !== wrappers[name]) continue
        if (saved[name].existed) gateway[name] = saved[name].value
        else delete gateway[name]
      }
    },
    diagnostics(): InterceptDiagnostics {
      return {
        installed,
        shape,
        ...(selfCheck !== undefined ? { selfCheck } : {}),
        recentFailures: [...failures],
        incompatibleCalls: [...incompatible],
        closedSessions: [...closedSessions].map(([sessionId, reason]) => ({ sessionId, reason })),
      }
    },
    wrappedCalls() {
      return { ...counters }
    },
    noteSelfCheck(result: SelfCheckResult) {
      selfCheck = result
    },
    currentSessionChanged() {
      for (const listener of [...currentSessionListeners]) listener()
    },
    nudgeSummarySync(ids: readonly string[]) {
      const virtualIds = ids.filter((id) => typeof id === 'string' && id !== '' && isVirtual(id))
      if (virtualIds.length > 0) summarySync.noteForwardedSessionIds(virtualIds)
    },
    notePoolEvent(detail?: PoolEventDetail) {
      if (detail?.transientOfflineServerId !== undefined) {
        const stillLive = pool?.entries().some((entry) => entry.serverId === detail.transientOfflineServerId) === true
        if (!stillLive) transientOfflineServers.add(detail.transientOfflineServerId)
      }
      if (detail?.removedServerId !== undefined) {
        transientOfflineServers.delete(detail.removedServerId)
      }
      if (pool !== undefined) {
        for (const entry of pool.entries()) {
          if (entry.serverId !== undefined) transientOfflineServers.delete(entry.serverId)
        }
      }
      const wasPreviouslyTransient =
        detail?.removedServerId !== undefined &&
        pool?.entries().some((entry) => entry.serverId === detail.removedServerId) !== true &&
        ![...entryServerIds.values()].includes(detail.removedServerId)
      if (wasPreviouslyTransient && detail?.removedServerId !== undefined) {
        purgeRemovedServer(detail.removedServerId)
      }
      const prevExplicitRemoved = explicitRemovedServerId
      explicitRemovedServerId = detail?.removedServerId
      try {
        for (const listener of [...poolListeners]) listener()
      } finally {
        explicitRemovedServerId = prevExplicitRemoved
      }
    },
    resolveRemoteFileScope,
    isDisjointRemotePath: (candidatePath: string) => isDisjointRemotePath(candidatePath, true),
    noteLocalSavedPath,
    virtualizeWorkspaceId,
    ...(historyCache !== undefined ? { historyCacheStats: () => historyCache.stats() } : {}),
  }
}

export interface SelfCheckOptions {
  timeoutMs?: number
  /** The owner Peer the probe opens as. DSH 0.2.1-alpha.3 removed
   * `gateway.operatorPeer()` and requires a live Peer on every stream; see
   * owner-peer.ts. Undefined falls back to `operatorPeer()` where it still
   * exists (≤ alpha.2), else to no Peer. */
  getPeer?: () => unknown
}

const probePayloads = new WeakMap<object, { entered: boolean }>()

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
export async function behaviorSelfCheck(raw: object, options?: SelfCheckOptions): Promise<SelfCheckResult> {
  const gateway = raw as Record<string, unknown>
  const wireStream = gateway.wireStream
  const open = isPlainObject(wireStream) ? wireStream.open : undefined
  if (typeof open !== 'function') return { ok: false, reason: 'wireStream.open disappeared before the self-check' }
  const legacyOperatorPeer = typeof gateway.operatorPeer === 'function' ? gateway.operatorPeer : undefined
  let peer: unknown
  try {
    peer = options?.getPeer?.()
  } catch (error) {
    return { ok: false, reason: `the self-check could not obtain an owner Peer: ${messageOf(error)}` }
  }
  if (peer === undefined && legacyOperatorPeer !== undefined) peer = legacyOperatorPeer.call(raw)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 5_000)
  let iterator: AsyncIterator<unknown> | undefined
  const payload: Record<string, unknown> = { args: {} }
  const entered = { entered: false }
  probePayloads.set(payload, entered)
  try {
    const timeout = new Promise<never>((_, reject) => {
      const onAbort = (): void => reject(new RelayError('aborted', 'the self-check exceeded its timeout'))
      if (controller.signal.aborted) onAbort()
      else controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    const opened = await Promise.race([
      Promise.resolve(
        (open as (...openArgs: unknown[]) => unknown).call(
          wireStream,
          'workspace/follow',
          payload,
          undefined,
          peer,
          controller.signal,
        ),
      ),
      timeout,
    ])
    iterator = (opened as AsyncIterable<unknown>)[Symbol.asyncIterator]()
    const first = await Promise.race([iterator.next(), timeout])
    await iterator.return?.(undefined)
    if (first.done === true) return { ok: false, reason: 'the self-check stream ended without a frame' }
    const frame = first.value
    if (!isPlainObject(frame) || frame.type !== 'baseline') {
      return { ok: false, reason: `the self-check's first frame type is ${typeof frame === 'object' && frame !== null ? String((frame as Record<string, unknown>).type) : typeof frame}, expected "baseline"` }
    }
    const value = isPlainObject(frame) ? frame.value : undefined
    if (!isPlainObject(value) || !Array.isArray(value.items)) {
      return { ok: false, reason: 'the self-check baseline frame carries no value.items array' }
    }
    if (!entered.entered) return { ok: false, reason: 'the self-check stream bypassed the wrapper' }
    return { ok: true }
  } catch (error) {
    void Promise.resolve(iterator?.return?.(undefined)).catch(() => {})
    return { ok: false, reason: `the self-check stream failed: ${messageOf(error)}` }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

export interface RunSelfCheckOptions {
  handle: Pick<InterceptHandle, 'noteSelfCheck' | 'uninstall' | 'diagnostics'>
  retryDelayMs?: number
  log?: (format: string, ...args: unknown[]) => void
  info?: (format: string, ...args: unknown[]) => void
  getPeer?: () => unknown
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
export async function runSelfCheck(raw: object, options: RunSelfCheckOptions): Promise<SelfCheckResult> {
  const { handle, log } = options
  const retryDelayMs = options.retryDelayMs ?? 3_000
  const stillInstalled = (): boolean => handle.diagnostics().installed
  let result = await behaviorSelfCheck(raw, { getPeer: options.getPeer })
  if (!result.ok && stillInstalled()) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, retryDelayMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
    if (stillInstalled()) result = await behaviorSelfCheck(raw, { getPeer: options.getPeer })
  }
  if (!stillInstalled()) return result
  handle.noteSelfCheck(result)
  if (result.ok) {
    options.info?.('client intercept self-check passed; interception active')
    return result
  }
  handle.uninstall()
  log?.('client intercept self-check failed (%s), interception removed', result.reason)
  return result
}
