import { RelayError } from '../relay-client.js'
import type { RelayClient, RelayClock } from '../relay-client.js'
import type { RelayPool } from '../relay-pool.js'
import type { GatewayShapeCheck } from '../intercept-shape.js'
import type { ResultAttachment } from '../invoke-binary.js'
import { isPlainObject } from '../plain-object.js'
import { fromVirtual, isVirtual, toVirtual } from '../virtual-id.js'
import type {
  SessionHistoryCache,
  SessionHistoryCacheOptions,
  SessionHistoryCacheStats,
} from '../session-history-cache.js'
import type { SessionPrewarmOptions } from '../session-prewarm.js'
import {
  virtualizeProjectionValues,
} from '../merge-streams.js'
import type { MergerIdentity, MergerLang } from '../merge-streams.js'
import {
  SESSION_REFERENCE_URI,
  decodeSessionReferenceUri,
  encodeSessionReferenceUri,
  mapReferenceTexts,
} from '../session-reference.js'

export { virtualizeProjectionValues }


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
}

export const OPTIONAL_CLIENT_METHOD_FIELDS: Partial<Record<string, readonly SessionField[]>> = {
  'subagents/prompt': ['request.parentSessionId'],
  'workspace/insertSessionBefore': ['request.beforeSessionId'],
}

export function allClientFields(endpoint: string): readonly SessionField[] | undefined {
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
 * The READ methods of the client registry (whitelist form):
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
 *   `job/list`, `job/follow`, `workspace/follow`, and the
 *   `$zr/events` pair entry (never client-dialed, listed for the table
 *   guard);
 * - `session/list` — the unscoped first-page read the merge route folds in;
 * - `session/page` (history read), `session/projections` (control-key
 *   read), `session/attachment` — verified against RT: it READS one durable
 *   image back (base64), it does not attach anything;
 * - `skills/list`, `messageFeedback/list`, `schedule/list` — list reads;
 * - `fileReferences/list` — the @-reference listing; its put/delete
 *   siblings would be writes, but only this listing is in the table.
 *
 * Everything else — `session/prompt|cancel|rename|selectModel|updateQueue`
 * (send, cancel, rename, model switch, inbox mutation), `session/create` /
 * `session/fork` (new sessions on the server), `subagents/prompt` /
 * `subagents/interruptByParent` / `subagents/interruptByUser` (prompt/interrupt a remote subagent),
 * `fileUploads/upload` (attachments into a remote session), `job/kill`,
 * `messageFeedback/put|delete`, the workspace session-list mutations, and
 * the remaining mutations (`goals/edit|pause|resume|clear`, `commands/execute`,
 * `agentPresets/select`, `sessionFeedback/record`,
 * `terminal/create|write|resize|rename|close|follow`) — is a write.
 * `terminal/follow` sits on the write side: its attachment is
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
  'session/projections',
  'session/attachment',
  'skills/list',
  'messageFeedback/list',
  'schedule/list',
  'fileReferences/list',
  // T41a reads: the goal bar read, the slash-command catalog, the @-session
  // candidates, workspace file listing / reads / stats and their change
  // stream, the terminal environment/shell catalog, the session's terminal
  // `terminal/follow` is NOT here: its attachment takes over the terminal's input control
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

export const INTERCEPT_COPY = {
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
  },
} as const

export function resolveInterceptLang(lang: InterceptLang | (() => InterceptLang) | undefined): InterceptLang {
  const value = typeof lang === 'function' ? lang() : lang
  return value === 'en' ? 'en' : 'zh'
}

export const LINK_DOWN_CODES: ReadonlySet<string> = new Set(['offline', 'server-restart'])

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

export const REMOTE_REOPEN_FIRST_MS = 1_000
export const REMOTE_REOPEN_MAX_MS = 30_000

export function waitReopen(clock: RelayClock, waitOnline: () => Promise<void>, delayMs: number): Promise<void> {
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

export function untilAborted(signal: AbortSignal): Promise<void> {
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

export const CURRENT_SESSION_POLL_MS = 1_000

/**
 * The error shape the host's stream channel forwards intact: only errors
 * with `isDSHRemoteError === true` and a string `code` keep their identity
 * across the wire (dsh-typert-protocol's remoteErrorOf) — anything else is
 * folded into `gateway/internal`. This local class reproduces that shape
 * without importing the host package.
 */
export class CodedStreamError extends Error {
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

export function releaseUplink(uplink: unknown): void {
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
export function normalizeUplinkWindow(raw: unknown): { maxBytes: number; frameOverheadBytes: number } | undefined {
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

export const MAX_INCOMPATIBLE_CALLS = 50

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
  resolveRemoteFileScope(path: string): { serverId: string; sessionId: string } | undefined
  historyCacheStats?(): SessionHistoryCacheStats
}


/** Non-empty string — the client face's `isRemoteEventId` /
 * `isRemoteEventAgentId` / `validRemoteEventName` (dsh-api-gateway
 * lib/client.js). */
function isEventId(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

/**
 * The two `$events` frame shapes this client will show the local UI,
 * mirroring the client face's `parseRemoteEventFrame` exact-keys validation
 * AND the relay server's own forwardable-shape gate (the two
 * ends disagree on nothing): one extra or missing field would throw inside
 * the client face and fail the UI's whole `$events` generation, so a frame
 * that does not prove out here is dropped before the UI ever sees it.
 */
export interface ForwardableWaterfallFrame extends Record<string, unknown> {
  type: 'waterfall'
  event: string
  eventId: string
  agentId: string
  request: Record<string, unknown>
}

export interface ForwardableCancelFrame extends Record<string, unknown> {
  type: 'cancel'
  eventId: string
}

export function isForwardableWaterfall(frame: Record<string, unknown>): frame is ForwardableWaterfallFrame {
  return (
    Reflect.ownKeys(frame).length === 5 &&
    ['type', 'event', 'eventId', 'agentId', 'request'].every((key) => Object.hasOwn(frame, key)) &&
    isEventId(frame.event) &&
    isEventId(frame.eventId) &&
    isEventId(frame.agentId) &&
    isPlainObject(frame.request) &&
    !Object.hasOwn(frame.request, 'agent') &&
    !Object.hasOwn(frame.request, 'signal')
  )
}

export function isForwardableCancel(frame: Record<string, unknown>): frame is ForwardableCancelFrame {
  return (
    Reflect.ownKeys(frame).length === 2 &&
    Object.hasOwn(frame, 'type') &&
    Object.hasOwn(frame, 'eventId') &&
    isEventId(frame.eventId)
  )
}

export function parseForwardableSessionEmit(
  frame: Record<string, unknown>,
): { buildVirtualFrame: (virtualize: (id: string) => string) => { type: 'emit'; event: string; args: unknown[] } } | null {
  if (
    Reflect.ownKeys(frame).length !== 3 ||
    !['type', 'event', 'args'].every((key) => Object.hasOwn(frame, key)) ||
    !Array.isArray(frame.args)
  ) {
    return null
  }
  const event = frame.event
  const args = frame.args
  if (event === 'goal/activation-changed') {
    if (args.length !== 1 || !isPlainObject(args[0])) return null
    const payload = args[0]
    const sessionId = payload.sessionId
    if (!isEventId(sessionId)) return null
    const keys = Reflect.ownKeys(payload)
    const hasGoal = Object.hasOwn(payload, 'goal')
    if (keys.length !== (hasGoal ? 2 : 1)) return null
    if (hasGoal && !isPlainObject(payload.goal)) return null
    const goal = hasGoal ? { ...(payload.goal as Record<string, unknown>) } : undefined
    return {
      buildVirtualFrame: (virtualize) => ({
        type: 'emit',
        event,
        args: [hasGoal ? { sessionId: virtualize(sessionId), goal } : { sessionId: virtualize(sessionId) }],
      }),
    }
  }
  if (args.length !== 2 || !isEventId(args[0])) return null
  const sessionId = args[0]
  const value = args[1]
  const valid =
    event === 'api-session/status'
      ? typeof value === 'boolean'
      : event === 'api-session/activity'
        ? typeof value === 'number' && Number.isFinite(value)
        : event === 'api-session/error'
          ? typeof value === 'string'
          : event === 'agent-preset/selected'
            ? isEventId(value)
            : false
  if (!valid || typeof event !== 'string') return null
  return {
    buildVirtualFrame: (virtualize) => ({
      type: 'emit',
      event,
      args: [
        virtualize(sessionId),
        event === 'agent-preset/selected' ? virtualize(value as string) : value,
      ],
    }),
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function argsOf(payload: unknown): unknown {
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

export function forEachRegisteredSlot(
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

export function deepScanVirtualIds(value: unknown, depth: number, into: VirtualParts[]): void {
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

export interface VirtualParts {
  serverId: string
  id: string
}

export function collectVirtuals(fields: readonly SessionField[] | undefined, args: unknown): VirtualParts[] {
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


export function restoreRegisteredFields(fields: readonly SessionField[], args: unknown): void {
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


function rewriteMentionUri(mention: string, target: string): string | undefined {
  const match = /\((dsh-session:[^\s)]*)\)\s*$/.exec(mention)
  if (match === null || match[1] === undefined) return undefined
  if (decodeSessionReferenceUri(match[1]) === undefined) return undefined
  const head = mention.slice(0, match.index)
  const tail = mention.slice(match.index + match[0].length)
  return `${head}(${encodeSessionReferenceUri(target)})${tail}`
}

/**
 * The prompt-text half of the reference discipline: DSH injects whatever a canonical `dsh-session:` address in an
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
export function restoreSessionReferences(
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

export function deepEqualJson(a: unknown, b: unknown, depth = 0): boolean {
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

export function unwrapFollowSeq(record: unknown): number | undefined {
  if (!isPlainObject(record)) return undefined
  const ev = record.type === 'event' && isPlainObject(record.event) ? record.event : record
  return typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) ? ev.seq : undefined
}

export function extractContiguousDelta(records: unknown[], fromCursor: number, toCursor: number): unknown[] | undefined {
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

export function adjustAssistantRevision(frame: unknown, revOffset: number): unknown {
  if (revOffset === 0 || !isPlainObject(frame) || frame.type !== 'assistant-stream') return frame
  if (isPlainObject(frame.frame) && typeof frame.frame.revision === 'number') {
    return { ...frame, frame: { ...frame.frame, revision: frame.frame.revision + revOffset } }
  }
  if (typeof frame.revision === 'number') {
    return { ...frame, revision: frame.revision + revOffset }
  }
  return frame
}

export function prepareSnapshotForYield(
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

export function rewriteFrame(endpoint: string, frame: unknown, serverId: string, remoteDefault?: unknown): unknown {
  const virtualize = (id: string): string => toVirtual(serverId, id)
  if (endpoint === 'session/follow') {
    if (!isPlainObject(frame) || frame.type !== 'snapshot' || !isPlainObject(frame.header)) return frame
    const header: Record<string, unknown> = { ...frame.header }
    if (typeof header.id === 'string') header.id = virtualize(header.id)
    if (typeof header.parentSession === 'string') header.parentSession = virtualize(header.parentSession)
    const out: Record<string, unknown> = { ...frame, header }
    if (isPlainObject(frame.projections) && isPlainObject(frame.projections.values)) {
      const unselectedDefault = frame.projections.asOfSeq === -1 ? remoteDefault : undefined
      const nextValues = virtualizeProjectionValues(frame.projections.values, serverId, unselectedDefault)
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
  if (endpoint === 'session/projections') {
    if (!isPlainObject(value) || !isPlainObject(value.values)) return value
    const unselectedDefault = value.asOfSeq === -1 ? remoteDefault : undefined
    const nextValues = virtualizeProjectionValues(value.values, serverId, unselectedDefault)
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

/**
 * Rewrite one SERVER-side `$events` frame for the local UI, or `null`
 * to drop it. Wire shapes match dsh-api-gateway (frames:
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
 * - `emit`: dropped, with ONE exception — a well-formed
 *   `api-session/status` frame (the only emit the server forwards, and only
 *   for accessible sessions) has its `args[0]` session id virtualized and
 *   its `args[1]` running flag passed through, so the UI's
 *   `api-session/status` listener keeps the remote session's running state
 *   in step with the host's (RT dsh-api-session-controller lib/client.js
 *   `handleSessionStatus`).
 * - everything else — `ready`, non-status emits, non-objects, unknown
 *   types, and any frame failing the client face's exact-keys shape — is
 *   DROPPED (mirroring the server side). `ready` and the other emits
 *   carry facts the UI must never see (the local stream opened with ITS
 *   ready frame; emits broadcast server-wide state); a malformed frame that
 *   slipped through would fail `parseRemoteEventFrame` and take the UI's
 *   whole `$events` generation down with it, failing and reconnecting in a
 *   loop. Mirrors the server's own forwardable-shape gate, so the two ends
 *   disagree on nothing.
 */
export function rewriteRemoteEventFrame(frame: unknown, serverId: string): unknown | null {
  const virtualize = (id: string): string => toVirtual(serverId, id)
  if (!isPlainObject(frame)) return null
  if (frame.type === 'ready') return null
  if (frame.type === 'emit') {
    const parsed = parseForwardableSessionEmit(frame)
    if (parsed === null) return null
    return parsed.buildVirtualFrame(virtualize)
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

export const MAX_FAILURES = 20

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
export function catalogRefreshFrame(): Record<string, unknown> {
  return { type: 'emit', event: 'llm/adapters-updated', args: [] }
}

export const MAX_CLOSED_SESSIONS = 200

export function closedReasonOf(error: RelayError): ClosedSessionRecord['reason'] {
  return error.reason === 'client' || error.reason === 'idle' ? error.reason : 'manual'
}

export function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  if (value === null || typeof value !== 'object') return false
  return typeof (value as Record<PropertyKey, unknown>)[Symbol.asyncIterator] === 'function'
}

export function relayIdentityOf(client: RelayClient): MergerIdentity | undefined {
  const info = client.handshakeInfo
  if (info === undefined || info.serverId === '') return undefined
  return { serverId: info.serverId, serverName: info.serverName }
}

export function relaySnapshotOf(client: RelayClient): { identity: MergerIdentity; capabilities?: readonly string[] } | undefined {
  const info = client.handshakeInfo
  if (info === undefined || info.serverId === '') return undefined
  return {
    identity: { serverId: info.serverId, serverName: info.serverName },
    ...(info.capabilities !== undefined ? { capabilities: info.capabilities } : {}),
  }
}

export function createFrameChannel(): {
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

