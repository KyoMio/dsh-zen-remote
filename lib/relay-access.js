/**
 * The argument fields that can locate a session, as registered per method.
 * A field named without a dot is TOP-LEVEL (`agentId`, `parentSessionId`,
 * `childSessionId`, `sessionId`, `workspaceFileScopeId`); the `request.*`
 * forms live inside the `request` object. Every field except
 * `request.workspaceId` must yield an id that passes the share-table check
 * (top-level `sessionId` / `workspaceFileScopeId` ARE session ids — the
 * wire type symbols say so — and inherit ancestor shares like any other);
 * `request.workspaceId` must merely be present (its validation is the relay
 * route's workspace probe, not this table).
 */
import { isPlainObject } from './plain-object.js';
/**
 * The registry. Deliberately small: everything not listed here — plugin and
 * account management, settings, credentials, the methods located by other
 * ids (`schedule/update|delete|history`, `goals/create|complete`,
 * `fileUploads/list|resolve`, `permissionPresets/*`, `dynamicCordisRunner/*`) —
 * is refused by default.
 *
 * T31 registered the five session-creating / agent-scoped calls after
 * verifying their ownership story (see the field notes above): creations
 * auto-share their result (relay-server.ts), the subagents calls are judged
 * by the parent DSH itself re-validates, and the two `agentId` methods are
 * located by the session id that name resolves to. T41a grew the agentId
 * family and added the workspaceFiles / terminal / feedback / goals /
 * commands / preset-switch groups on the same verified shape.
 *
 * The unscoped reads are registered as FILTERED controlled paths (T22b):
 * `workspace/follow` and `session/control` stream globally but every frame
 * passes `streamFilter` first; `session/list` invokes but its items pass
 * `resultFilter` first. Nothing unlisted ever reaches the gateway.
 */
const RELAY_METHODS = {
    'session/follow': { fields: ['request.address'], stream: true },
    'session/page': { fields: ['request.address'] },
    'session/projections': { fields: ['request.sessionId'] },
    'session/prompt': { fields: ['request.sessionId'] },
    'session/cancel': { fields: ['request.sessionId'] },
    'session/rename': { fields: ['request.sessionId'] },
    'session/selectModel': { fields: ['request.sessionId'] },
    'session/updateQueue': { fields: ['request.sessionId'] },
    'session/attachment': { fields: ['request.sessionId'] },
    // session/* — creation and forking (T31): the route validates the workspace
    // / source session and auto-shares the NEW session from the result
    'session/create': { fields: ['request.workspaceId'] },
    'session/fork': { fields: ['request.sessionId'] },
    'sidechat/fork': { fields: ['request.sessionId'] },
    'sidechat/archiveUnused': { fields: ['request.sessionId'] },
    'rewind/rewind': { fields: ['request.sessionId'] },
    // subagents (T31, both ids since T41a) — the parent locates the call and
    // DSH re-validates the parent-child link on every path; the child id is
    // ALSO share-checked through the parentOf inheritance, so a foreign child
    // refuses before DSH is ever asked
    'subagents/prompt': { fields: ['request.childSessionId'], optionalFields: ['request.parentSessionId'] },
    'subagents/selectModelByUser': { fields: ['request.childSessionId'] },
    'subagents/interruptByParent': { fields: ['parentSessionId', 'childSessionId'] },
    // 0.2.2-rc.2 renamed interruptByParent → interruptByUser and dropped
    // parentSessionId / mode. The child still borrows its ancestor's share
    // through parentOf. interruptByParent stays for 0.2.2-rc.1 (npm latest).
    'subagents/interruptByUser': { fields: ['childSessionId'] },
    // attachments and @ references (T31) — the top-level agentId resolves
    // through the agent registry keyed by session id, so it IS the session id
    'fileUploads/upload': { fields: ['agentId'] },
    'fileReferences/list': { fields: ['agentId'] },
    'goals/get': { fields: ['agentId'] },
    'goals/create': { fields: ['agentId'] },
    'goals/edit': { fields: ['agentId'] },
    'goals/complete': { fields: ['agentId'] },
    'goals/pause': { fields: ['agentId'] },
    'goals/resume': { fields: ['agentId'] },
    'goals/clear': { fields: ['agentId'] },
    'agentTeams/setEnabled': { fields: ['agentId'] },
    'userQuestions/answer': { fields: ['agentId'] },
    'userQuestions/attachWait': { fields: ['agentId'], stream: true },
    'userQuestions/holdTimeout': { fields: ['agentId'] },
    'userQuestions/watchTimeout': { fields: ['agentId'], stream: true },
    'actionCards/act': { fields: ['agentId'] },
    'pluginRecommendations/describe': { fields: ['agentId'] },
    'toolResults/watch': { fields: ['request.sessionId'], stream: true },
    'commands/list': { fields: ['agentId'] },
    'commands/execute': { fields: ['agentId'] },
    'agentPresets/select': { fields: ['agentId'] },
    'agentPresets/composed': { fields: ['agentId'] },
    // The @ resolver's answer lists EVERY server session with title, cwd and a
    // ready-made mention — it travels only through the row filter that drops
    // inaccessible sessions (relay-server.ts), like session/list.
    'sessionReferenceResolver/candidates': { fields: ['agentId'], resultFilter: 'session-reference-candidates' },
    'sessionFeedback/record': { fields: ['request.sessionId'] },
    // file tree and previews (T41a) — the top-level workspaceFileScopeId IS the
    // session id (host lookup wireTypeSymbol SessionId), but the session cwd is
    // only the BASE for relative paths: an absolute path is served whenever the
    // server process can read it, with no containment to the workspace (RT
    // dsh-api-workspace-files lib/index.js ~168-170 "including paths outside the
    // workspace … not a read-containment restriction", ~420 / ~479 "files
    // outside it are allowed"). That exposure matches the terminal trust
    // premise below (SPEC user story 45) and is deliberately accepted.
    // changes is the tree's live stream.
    'workspaceFiles/list': { fields: ['workspaceFileScopeId'] },
    'workspaceFiles/changes': { fields: ['workspaceFileScopeId'], stream: true },
    'workspaceFiles/read': { fields: ['workspaceFileScopeId'] },
    'workspaceFiles/readBytes': { fields: ['workspaceFileScopeId'] },
    'workspaceFiles/stat': { fields: ['workspaceFileScopeId'] },
    'workspaceFiles/search': { fields: ['workspaceFileScopeId'] },
    // Office document preview (2.2.6, remote Word/Excel/PPT). The document
    // preview's Office renderer does NOT convert on the client: it asks the
    // HOST's LibreOffice to turn doc/docx/xls/xlsx/ppt/pptx into PDF
    // (RT dsh-client-ui-sidebar-documentpreview lib/client.js ~6101: the
    // office face is built from `ctx.remote.officeToPdf` +
    // `ctx.remote.workspaceFiles`), so a remote session without this entry
    // fails the preview with `remote-unsupported` — the exact
    // 「此功能暂不支持远程会话」 a client sees when it opens a produced Word
    // file. `render` carries the SAME `workspaceFileScope` lookup as the
    // workspaceFiles group (RT dsh-office-to-pdf lib/typert.remote-client.js:
    // parameter 0 name `workspaceFileScope`, wire `workspaceFileScopeId`,
    // typeSymbol SessionId) and reads under the same permissive rule
    // (absolute paths anywhere the server process can read) — the trust
    // premise accepted above for previews applies unchanged.
    // `officeToPdf/generation` (zero-arity, RT same file `parameters: []`)
    // stays UNREGISTERED on purpose: a field-less call carries no virtual id,
    // so the client's interception never routes it here — it answers from the
    // LOCAL renderer, which is all its cache-invalidation use needs.
    // The RESULT of render carries `data: Uint8Array` (complete PDF bytes), so
    // the method is ALSO registered in invoke-binary.ts's
    // INVOKE_BINARY_RESULT_METHODS — without that marker the JSON channel
    // flattens the typed array and the client's strict codec rejects it.
    'officeToPdf/render': { fields: ['workspaceFileScopeId'] },
    // 0.2.2-rc.2 replaces officeToPdf with officeKit (same
    // workspaceFileScopeId, same RenderedDocumentBytes result, same
    // generation sibling left unregistered — RT dsh-office-kit
    // lib/typert.remote-client.d.ts). The official document-preview plugin
    // now calls `scope.remote.officeKit.render`. officeToPdf/render stays
    // for 0.2.2-rc.1 (npm latest). Also in INVOKE_BINARY_RESULT_METHODS.
    'officeKit/render': { fields: ['workspaceFileScopeId'] },
    // terminal (T41a) — opens SERVER-side by explicit user request (SPEC story
    // 45). What the client gets is a shell running AS THE SERVER USER, WITHOUT
    // the agent sandbox or approval restrictions (RT dsh-api-terminal-controller
    // create: "Allocate a user shell … without Agent sandbox or approval
    // restrictions"); the session cwd is only the starting directory. "Only
    // shared sessions are accessible" constrains SESSION data, not this machine
    // — a paired desktop application client is treated as a trusted device, and
    // no extra switch is added on top. follow/retain are streams; the terminal
    // and attachment ids in these calls are client-generated and pass through.
    'terminal/environment': { fields: ['agentId'] },
    'terminal/shells': { fields: ['agentId'] },
    'terminal/create': { fields: ['agentId'] },
    'terminal/write': { fields: ['agentId'] },
    'terminal/resize': { fields: ['agentId'] },
    'terminal/rename': { fields: ['agentId'] },
    'terminal/handBack': { fields: ['agentId'] },
    'terminal/close': { fields: ['agentId'] },
    'terminal/follow': { fields: ['agentId'], stream: true },
    'terminal/attach': { fields: ['agentId'], stream: true, uplink: true },
    'terminal/list': { fields: ['sessionId'] },
    'terminal/retain': { fields: ['sessionId'], stream: true },
    'terminal/watch': { fields: ['sessionId'], stream: true },
    'session/control': { fields: [], stream: true, streamFilter: 'control' },
    'session/list': { fields: [], resultFilter: 'session-list' },
    // T52: the global model catalog — NO parameters at all (RT
    // dsh-api-session-controller lib/typert.remote-client.js:1014-1027,
    // `parameters: []`), and its result is the server's provider directory
    // `{default, routableProviders, groups, failures}` — group/model ids and
    // display names only, nothing session-scoped (the schema is at
    // lib/typert.remote-client.js:489-518). Field-less like session/list; the
    // result filter (T52-fix) only EMPTIES `failures` — the host's per-group
    // error texts may carry endpoint or credential details the client never
    // shows (it keeps its own local failures instead).
    'session/modelCatalog': { fields: [], resultFilter: 'model-catalog' },
    // DSH 0.2.3-alpha.4 moved the model catalog to `models/catalog` with the
    // same request/response layout and failures filter; `relay-server.ts`
    // translates between both names at the host boundary when needed.
    'models/catalog': { fields: [], resultFilter: 'model-catalog' },
    'job/list': { fields: ['request.sessionId'], stream: true },
    'job/follow': { fields: ['request.sessionId'], stream: true },
    'job/kill': { fields: ['request.sessionId'] },
    'skills/list': { fields: ['request.sessionId'] },
    'messageFeedback/list': { fields: ['request.sessionId'] },
    'messageFeedback/put': { fields: ['request.sessionId'] },
    'messageFeedback/delete': { fields: ['request.sessionId'] },
    'schedule/list': { fields: ['request.sessionId'] },
    'workspace/pinSession': { fields: ['request.sessionId'] },
    'workspace/unpinSession': { fields: ['request.sessionId'] },
    'workspace/archiveSession': { fields: ['request.sessionId'] },
    'workspace/unarchiveSession': { fields: ['request.sessionId'] },
    'workspace/insertSessionBefore': { fields: ['request.workspaceId', 'request.sessionId'], optionalFields: ['request.beforeSessionId'], resultFilter: 'workspace-value' },
    // Global search is row-filtered by the shared table on the server; agent
    // presets have NO per-row filter — they are privacy-gated only while the
    // share table is EMPTY (list -> [], read -> 403 not-shared). Once any
    // session is shared, a paired client can read the machine-wide roster and
    // any preset's YAML document (system prompt and sub-plugin manifests
    // included) in full; there is no per-preset or per-share filtering.
    'session/search': { fields: [], resultFilter: 'session-search' },
    'agentPresets/list': { fields: [] },
    'agentPresets/read': { fields: [] },
    'workspace/follow': { fields: [], stream: true, streamFilter: 'workspace' },
    'forgePanel/follow': { fields: ['sessionId'], stream: true },
    'forgePanel/branches': { fields: ['sessionId'] },
    'forgePanel/diffBases': { fields: ['sessionId'] },
    'forgePanel/worktreeBases': { fields: ['sessionId'] },
    'forgePanel/localCommits': { fields: ['sessionId'] },
    'forgePanel/localDiff': { fields: ['sessionId'] },
    'forgePanel/localText': { fields: ['sessionId'] },
    'forgePanel/localWrite': { fields: ['sessionId'] },
    'forgePanel/changeRequestChecks': { fields: ['sessionId'] },
    'forgePanel/changeRequestCommits': { fields: ['sessionId'] },
    'forgePanel/changeRequestDiff': { fields: ['sessionId'] },
    'forgePanel/changeRequestReview': { fields: ['sessionId'] },
    'forgePanel/changeRequestText': { fields: ['sessionId'] },
    'forgePanel/changeRequestViewed': { fields: ['sessionId'] },
    'forgePanel/reviewerCandidates': { fields: ['sessionId'] },
    'forgePanel/changesLens': { fields: ['sessionId'], stream: true },
    'forgePanel/requestWorktree': { fields: ['sessionId'] },
    'forgePanel/cancelWorktree': { fields: ['sessionId'] },
    'forgePanel/continueInProject': { fields: ['sessionId'] },
    'forgePanel/restoreWorktree': { fields: ['sessionId'] },
    'forgePanel/retryWorktree': { fields: ['sessionId'] },
    'forgePanel/stopCreation': { fields: ['sessionId'] },
    'forgePanel/worktreeCleanup': { fields: ['sessionId'] },
    'forgePanel/refresh': { fields: ['sessionId'] },
    'forgePanel/revisit': { fields: ['sessionId'] },
    'forgePanel/track': { fields: ['sessionId'] },
    'forgePanel/dismiss': { fields: ['sessionId'] },
    'forgePanel/setFileViewed': { fields: ['sessionId'] },
    'forgePanel/changeRequestReviewWrite': { fields: ['sessionId'] },
    'forgePanel/reviewStage': { fields: ['sessionId'] },
    'forgePanel/submitReview': { fields: ['sessionId'] },
    'forgePanel/requestReviews': { fields: ['sessionId'] },
    'forgePanel/rerunChecks': { fields: ['sessionId'] },
    'forgePanel/markReady': { fields: ['sessionId'] },
    'forgePanel/updateBranch': { fields: ['sessionId'] },
    'forgePanel/merge': { fields: ['sessionId'] },
    'forgePanel/setAutoMerge': { fields: ['sessionId'] },
    'forgePanel/changeRequestStates': { fields: [], stream: true, streamFilter: 'forge-states' },
    'sessionStatus/mark': { fields: ['sessionId'] },
    'sessionStatus/follow': { fields: [], stream: true, streamFilter: 'session-status' },
    // Remote execution environments (DSH 0.2.3-alpha.4+): `state`, `setSelection`,
    // and `clearSelection` are scoped by `sessionId`; `listDirectories` browses a
    // host environment by handle and is additionally gated on `allowRemoteEnvironments`
    // (default false) and the zero-share gate in `relay-server.ts`.
    'environmentOption/state': { fields: ['sessionId'] },
    'environmentOption/listDirectories': { fields: [] },
    'environmentOption/setSelection': { fields: ['sessionId'] },
    'environmentOption/clearSelection': { fields: ['sessionId'] },
    // DSH 0.3.0-alpha.1 renamed the environment option package to execution hosts
    // (`execHostOption/*`) and changed state/refusal shapes, so both namespaces
    // stay registered under the same allowRemoteEnvironments + zero-share gates.
    'execHostOption/state': { fields: ['sessionId'] },
    'execHostOption/listDirectories': { fields: [] },
    'execHostOption/setSelection': { fields: ['sessionId'] },
    'execHostOption/clearSelection': { fields: ['sessionId'] },
    '$zr/events': { fields: [], stream: true, events: true },
};
/** An OWNED session id: present and a non-empty string, anything else means
 * "the field does not locate a session" (an empty id is garbage, not one). */
function ownedId(value) {
    return typeof value === 'string' && value !== '' ? value : undefined;
}
/**
 * The session ids one registered method's arguments claim, read STRICTLY
 * along the registered fields (this replaces the old generic
 * `extractSessionIds` scan — that scan is exactly the decoy hole).
 *
 * `request.address` contributes its session id by kind: `session` →
 * `sessionId`, `subagent` → `parentSessionId` (the child never enters the
 * share table; DSH validates the parent-child link server-side). The
 * top-level fields (`agentId`, `parentSessionId`, `childSessionId`,
 * `sessionId`, `workspaceFileScopeId`) read the argument object itself —
 * all of them are session ids on the wire and share-check alike.
 * `request.workspaceId` contributes NO id — it must be present, but its
 * authorization is the route's workspace probe plus the auto-share of
 * the created session, not this table. Any other kind, or a missing id,
 * makes the method unauthorizable.
 */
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
function readOptionalId(raw, ids) {
    if (raw === undefined)
        return undefined;
    const id = ownedId(raw);
    if (id === undefined)
        return 'no-session';
    ids.push(id);
    return undefined;
}
function collectFieldIds(field, args, required, ids) {
    if (TOP_LEVEL_FIELDS.has(field)) {
        const raw = args[field];
        if (!required && raw === undefined)
            return undefined;
        const id = ownedId(raw);
        if (id === undefined)
            return 'no-session';
        ids.push(id);
        return undefined;
    }
    const request = args.request;
    if (request === undefined && !required)
        return undefined;
    if (!isPlainObject(request))
        return 'no-session';
    if (field === 'request.workspaceId') {
        if (!required && request.workspaceId === undefined)
            return undefined;
        return ownedId(request.workspaceId) === undefined ? 'no-session' : undefined;
    }
    if (field === 'request.address') {
        const address = request.address;
        if (address === undefined && !required)
            return undefined;
        if (!isPlainObject(address))
            return 'no-session';
        if (address.kind === 'session') {
            const id = ownedId(address.sessionId);
            if (id === undefined)
                return 'no-session';
            ids.push(id);
            return undefined;
        }
        if (address.kind === 'subagent') {
            const childId = ownedId(address.childSessionId);
            if (childId === undefined)
                return 'no-session';
            ids.push(childId);
            return readOptionalId(address.parentSessionId, ids);
        }
        return 'no-session';
    }
    const short = field.slice('request.'.length);
    if (REQUEST_FIELDS.has(short)) {
        const raw = request[short];
        if (!required && raw === undefined)
            return undefined;
        const id = ownedId(raw);
        if (id === undefined)
            return 'no-session';
        ids.push(id);
        return undefined;
    }
    return 'no-session';
}
function claimedSessionIds(entry, args) {
    // Field-less entries (the global reads) claim nothing by construction —
    // their safety comes from output filtering, and their wire shape is their
    // own (`session/list` takes `_request`, not `request`).
    const optional = entry.optionalFields ?? [];
    if (entry.fields.length === 0 && optional.length === 0)
        return { ids: [] };
    if (!isPlainObject(args))
        return { reason: 'no-session' };
    const ids = [];
    for (const field of entry.fields) {
        const reason = collectFieldIds(field, args, true, ids);
        if (reason !== undefined)
            return { reason };
    }
    for (const field of optional) {
        const reason = collectFieldIds(field, args, false, ids);
        if (reason !== undefined)
            return { reason };
    }
    return { ids };
}
/**
 * Decide one relayed invoke against the per-method allowlist:
 *
 * 1. the method must be registered AND invoke-delivered (a `stream: true`
 *    entry refuses the invoke route) — anything else is `forbidden-method`;
 * 2. its registered fields must all yield an owned session id — else
 *    `no-session`;
 * 3. every claimed id must pass `isAccessible` — one unreachable id refuses
 *    the whole call (`not-shared`): an unshared session must not become
 *    readable through a shared one riding in the same arguments.
 *
 * A method registered with `resultFilter` allows with that marker attached;
 * the caller filters the result before it travels (never the reverse — the
 * filter is an OUTPUT discipline, the access check above stays input-only).
 */
export function decideInvoke(namespace, method, args, isAccessible) {
    const entry = RELAY_METHODS[`${namespace}/${method}`];
    if (entry === undefined || entry.stream === true)
        return { allow: false, reason: 'forbidden-method' };
    const claimed = claimedSessionIds(entry, args);
    if ('reason' in claimed)
        return { allow: false, reason: claimed.reason };
    for (const id of claimed.ids) {
        if (!isAccessible(id))
            return { allow: false, reason: 'not-shared' };
    }
    return entry.resultFilter !== undefined ? { allow: true, filter: entry.resultFilter } : { allow: true };
}
/**
 * Decide one relayed STREAM subscription against the same table:
 *
 * 1. the method must be registered AND stream-delivered — an invoke-only
 *    method riding the stream route is `forbidden-method`, exactly like a
 *    stream method riding the invoke route;
 * 2. a global entry (`streamFilter` set) allows unconditionally — its frames
 *    are filtered per frame, so there is nothing to check up front;
 * 3. any other entry follows the {@link decideInvoke} field rules verbatim:
 *    all registered fields must yield owned ids and every id must be
 *    accessible, and the claimed ids ride back to the caller, which kills the
 *    subscription when one of them stops being shared.
 */
export function decideStream(namespace, method, args, isAccessible) {
    const entry = RELAY_METHODS[`${namespace}/${method}`];
    if (entry === undefined || entry.stream !== true)
        return { allow: false, reason: 'forbidden-method' };
    if (entry.streamFilter !== undefined)
        return { allow: true, filter: entry.streamFilter, sessionIds: [] };
    if (entry.events === true)
        return { allow: true, sessionIds: [], events: true };
    const claimed = claimedSessionIds(entry, args);
    if ('reason' in claimed)
        return { allow: false, reason: claimed.reason };
    for (const id of claimed.ids) {
        if (!isAccessible(id))
            return { allow: false, reason: 'not-shared' };
    }
    return entry.uplink === true
        ? { allow: true, sessionIds: claimed.ids, uplink: true }
        : { allow: true, sessionIds: claimed.ids };
}
export function parseEventResultBody(body) {
    if (!isPlainObject(body))
        return undefined;
    const { eventId, result } = body;
    if (typeof eventId !== 'string' || eventId === '')
        return undefined;
    if (!isPlainObject(result))
        return undefined;
    return { eventId, result };
}
export const RELAY_HTTP_ROUTES = {
    'changes.summary': { sessionField: 'sessionId' },
    'changes.diff': { sessionField: 'sessionId' },
};
/** True only for OWN registry keys: a bare route string from the wire is
 * indexed into a plain object, so `constructor` / `__proto__` must never
 * resolve through the prototype chain the way a bare `table[route]` would. */
function isRegisteredHttpRoute(route) {
    return Object.prototype.hasOwnProperty.call(RELAY_HTTP_ROUTES, route);
}
/** A decimal non-negative integer string, exactly what the serving routes'
 * own coordinate parser accepts (RT dsh-client-ui-deliverables
 * lib/index.js `NUMERIC`). */
const DECIMAL = /^\d+$/;
/**
 * The one value of a whitelisted query parameter, or `null` when it repeats
 * or is not a decimal non-negative integer string (a 400, not a pass-through
 * of whichever duplicate the URL parser happens to keep). `undefined` = the
 * parameter is legitimately absent.
 */
function singleCoordinate(params, name) {
    const values = params.getAll(name);
    if (values.length === 0)
        return undefined;
    const value = values.length === 1 ? values[0] : undefined;
    if (value === undefined || !DECIMAL.test(value))
        return null;
    return value;
}
/**
 * Decide one relayed `/api` GET against the per-route allowlist, and
 * NORMALIZE the query. The two halves of this route used to disagree about
 * parsing: `URLSearchParams` keeps `\t` / `\r` / `\n` inside key names
 * (`session\tId` is one parameter here) while the WHATWG URL parser strips
 * control characters before the request URL is built — so a query whose
 * checkable `sessionId` named a shared session could DISPATCH as two
 * parameters, with the serving route's own `get('sessionId')` reading the
 * first one, a secret (reviewer-confirmed 200). The fix is structural: this
 * function parses ONCE, takes only the whitelisted parameters — `sessionId`
 * exactly once (its id must pass the share table), `seq` / `index` at most
 * once each and decimal non-negative integers — and returns the rebuilt,
 * fixed-order query string; the caller composes the synthetic URL from THAT
 * string alone, never from raw input. Unknown parameters are dropped.
 */
export function decideHttpRoute(route, query, isAccessible) {
    if (typeof route !== 'string' || !isRegisteredHttpRoute(route))
        return { allow: false, reason: 'unknown-route' };
    if (typeof query !== 'string')
        return { allow: false, reason: 'no-session' };
    const raw = new URLSearchParams(query);
    const values = raw.getAll('sessionId');
    const id = values.length === 1 ? values[0] : undefined;
    if (id === undefined || id === '')
        return { allow: false, reason: 'no-session' };
    const seq = singleCoordinate(raw, 'seq');
    const index = singleCoordinate(raw, 'index');
    if (seq === null || index === null)
        return { allow: false, reason: 'bad-query' };
    if (!isAccessible(id))
        return { allow: false, reason: 'not-shared' };
    const normalized = new URLSearchParams();
    normalized.set('sessionId', id);
    if (seq !== undefined)
        normalized.set('seq', seq);
    if (index !== undefined)
        normalized.set('index', index);
    return { allow: true, query: normalized.toString() };
}
/**
 * The binary upload channel's query (T51), decided with the SAME
 * parse-once discipline as {@link decideHttpRoute}: the wire string is
 * parsed exactly once here, only `sessionId` and `name` are kept, and the
 * caller composes the synthetic Request URL from the RETURNED string alone.
 * `URLSearchParams` keeps `\t` / `\r` / `\n` inside key names while the
 * WHATWG URL parser strips control characters — the differential that was
 * T41b-fix's authorization bypass on the GET routes — so the check and the
 * dispatch must see one parse.
 *
 * `sessionId` exactly once, a non-empty string, and share-checked like any
 * other session id; a repeat is `no-session` (400). `name` (the file's
 * display name — the host route passes it to its own leaf-name sanitizer,
 * RT dsh-client-file-upload lib/index.js `handleFileUploadHttp`) at most
 * once; a repeat is `bad-query` (400) and an empty value is dropped, the
 * same "absent" the host route reads when the browser sent none. `mediaType`
 * (the optional MIME type hint) at most once, trimmed and validated as a
 * plain `type/subtype` up to 128 chars; repeats or malformed values are
 * `bad-query` (400), and an empty value is dropped. Everything else is
 * discarded before an id is read.
 */
const UPLOAD_MEDIA_TYPE_PATTERN = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;
const MAX_UPLOAD_MEDIA_TYPE_LEN = 128;
export function decideUploadQuery(query, isAccessible) {
    if (typeof query !== 'string')
        return { allow: false, reason: 'no-session' };
    const raw = new URLSearchParams(query);
    const values = raw.getAll('sessionId');
    const id = values.length === 1 ? values[0] : undefined;
    if (id === undefined || id === '')
        return { allow: false, reason: 'no-session' };
    const names = raw.getAll('name');
    if (names.length > 1)
        return { allow: false, reason: 'bad-query' };
    const name = names.length === 1 && names[0] !== '' ? names[0] : undefined;
    const mediaTypes = raw.getAll('mediaType');
    if (mediaTypes.length > 1)
        return { allow: false, reason: 'bad-query' };
    let mediaType;
    if (mediaTypes.length === 1) {
        const trimmed = mediaTypes[0].trim();
        if (trimmed !== '') {
            if (trimmed.length > MAX_UPLOAD_MEDIA_TYPE_LEN || !UPLOAD_MEDIA_TYPE_PATTERN.test(trimmed)) {
                return { allow: false, reason: 'bad-query' };
            }
            mediaType = trimmed;
        }
    }
    if (!isAccessible(id))
        return { allow: false, reason: 'not-shared' };
    const normalized = new URLSearchParams();
    normalized.set('sessionId', id);
    if (name !== undefined)
        normalized.set('name', name);
    if (mediaType !== undefined)
        normalized.set('mediaType', mediaType);
    return { allow: true, sessionId: id, name, mediaType, query: normalized.toString() };
}
//# sourceMappingURL=relay-access.js.map