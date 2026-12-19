export interface MergerIdentity {
    serverId: string;
    serverName: string;
}
export type MergerAnnotation = 'none' | 'offline' | 'revoked' | 'unpaired' | 'mismatch';
export type MergerLang = 'zh' | 'en';
export declare function parseWorkspaceEpoch(id: string): number;
export declare function virtualizeWorkspace(record: Record<string, unknown>, identity: MergerIdentity, annotation: MergerAnnotation, lang?: MergerLang, workspaceEpoch?: number): Record<string, unknown>;
export interface WorkspaceMergerOptions extends MergerIdentity {
    /** Monotonic re-mount epoch (`0` on first mount, incremented each time the
     * same serverId's slot emitted `remove` frames) so re-mounted virtual
     * workspaceIds bypass DSH `ClientWorkspaceModel`'s page-lifetime `removedIds`
     * blacklist without requiring a page reload. */
    workspaceEpoch?: number;
    removedWorkspaceEpochs?: Map<string, number>;
    onDiagnostic?: (message: string) => void;
    now?: () => number;
    lang?: MergerLang | (() => MergerLang) | undefined;
    onKnownSessions?: (ids: ReadonlySet<string>) => void;
}
export interface WorkspaceMergerParts {
    local: {
        orderIds: string[];
        archivedIds: string[];
        pinnedIds: string[];
    };
    remote: {
        orderIds: string[];
        archivedIds: string[];
        pinnedIds: string[];
        workspaces: Record<string, unknown>[];
    };
}
export interface WorkspaceMerger {
    readonly serverId: string;
    readonly serverName: string;
    onLocal(frame: unknown): unknown[];
    onRemote(frame: unknown): unknown[];
    /** The remote stream died or the relay went offline (the same server is
     * expected back): emits NOTHING and keeps the shown state — the UI keeps
     * the last projection visible across carrier loss, and a `remove` here
     * would blacklist the virtual ids against revival. */
    onRemoteDown(): unknown[];
    /** The remote side is gone FOR GOOD under THIS identity: a serverId
     * change. (Since T23b2-fix3 an `unpaired` / `revoked` relay is NOT this
     * case — the same serverId comes back on re-pair, so the caller uses
     * {@link onRemoteDown} there.) Removes everything shown from the remote
     * side, resets the remote state. Idempotent — a second call with no
     * remote state returns []. */
    onRemoteGone(): unknown[];
    onServerRenamed(): unknown[];
    setStatus(annotation: MergerAnnotation): void;
    /** Re-upsert every SHOWN workspace under the CURRENT annotation: the whole
     * update when the relay's serving status changed without any remote frame
     * (offline, revoked, unpaired, version mismatch). [] while nothing is
     * shown (no local baseline yet, or no remote state). */
    onStatusChanged(): unknown[];
    /** Record the session id the UI currently has OPEN (T58) — the raw id as
     * the UI knows it (a virtual id for a remote session, a local id
     * otherwise); `undefined` means a READABLE signal says no session is
     * open. An UNREADABLE signal is expressed by not calling this at all —
     * the merger then keeps every tombstone (the conservative fallback).
     * Returns the frames that apply the resulting hide transitions ([] when
     * nothing changed). */
    setCurrentSession(sessionId: string | undefined): unknown[];
    /** Whether some closed-remote session is being kept visible — it is the
     * current session (waiting for the user to navigate away), or the current
     * session was never readable (conservative fallback). While true the
     * caller should keep polling {@link setCurrentSession} at ≥1s intervals. */
    readonly hasPendingHide: boolean;
    retarget(identity: MergerIdentity): void;
    parts(): WorkspaceMergerParts;
}
/**
 * The workspace/follow merger. Remote state is a Map keyed by the ORIGINAL
 * workspace id whose INSERTION ORDER tracks the remote order (baseline sets
 * it, upsert appends new keys, order frames reorder it) — that sequence is
 * what gets prepended to every local baseline/order that passes through.
 */
export declare function createWorkspaceMerger(options: WorkspaceMergerOptions): WorkspaceMerger;
export interface ControlMergerOptions {
    serverId: string;
    serverName?: string;
    onDiagnostic?: (message: string) => void;
}
export interface ControlMerger {
    readonly serverId: string;
    readonly serverName: string;
    onLocal(frame: unknown): unknown[];
    /** Remote baseline → per-session per-key `projection` frames; remote
     * projection updates → virtualized. Unknown types are dropped. Frames
     * arriving before the local baseline are buffered (the host's snapshot
     * stream treats an update before the opening snapshot as a protocol
     * violation and kills the stream). */
    onRemote(frame: unknown): unknown[];
    onRemoteDown(): unknown[];
    onRemoteGone(): unknown[];
    onServerRenamed(): unknown[];
    setStatus(annotation: MergerAnnotation): void;
    onStatusChanged(): unknown[];
    setCurrentSession(sessionId: string | undefined): unknown[];
    readonly hasPendingHide: boolean;
    retarget(identity: MergerIdentity): void;
}
export interface ControlProjectionChange {
    key: string;
    value: unknown;
}
/**
 * Read the changes of one live `session/control` `projection` frame in either
 * wire shape. DSH 0.2.2-alpha.3 batched the frame per committed event —
 * `{type:'projection', sessionId, seq, changes:[{key, val}]}` (its client
 * face's handleControlFrame iterates `frame.changes`) — where 0.2.1 and
 * 0.2.2-alpha.2 send one key per frame, `{type:'projection', sessionId, key,
 * value, seq}` (that client face reads `frame.key` / `frame.value`). A
 * `changes` array wins when present; `undefined` means neither shape is
 * usable (a malformed entry spoils the whole frame, like every other
 * malformed frame here).
 */
export declare function controlProjectionChanges(frame: Record<string, unknown>): ControlProjectionChange[] | undefined;
/**
 * One single-key `session/control` projection frame that BOTH client
 * generations apply: the per-key `key` / `value` fields for DSH ≤ 0.2.2-alpha.2
 * and a one-entry `changes` list for ≥ 0.2.2-alpha.3. Neither client face
 * validates stream frames (the gateway client only runs a binary `decode`),
 * and each reads only its own fields, so the extra ones are inert. Splitting a
 * batched frame into one frame per key at the same seq is lossless: the
 * projection store applies per key (`seq <= row.seq` per row).
 */
export declare function controlProjectionFrame(sessionId: string, key: string, value: unknown, seq: number): Record<string, unknown>;
export declare function createControlMerger(options: ControlMergerOptions): ControlMerger;
/**
 * Merge one `session/list` result pair (first page only — the caller skips
 * paged requests). Local items keep their order and their pagination fields;
 * the remote items are appended with virtualized session ids — `sessionId`
 * AND `parentSessionId` (CP4): the fork link must point at the VIRTUAL parent
 * id the UI knows, or the fork would sort beside a parent id that exists in
 * no list the UI holds — and a T52-fix rewrite of the row's own projections
 * block: a list row carries `{kind:'cached'|'sequenced', asOfSeq, values}`
 * (RT dsh-api-session-controller lib/typert.remote-client.js:381-428) and the
 * client face applies it PER SESSION (lib/client.js:2633 → applyListBlock
 * :2842-2855) — a `sequenced` modelSelection lands under higher-seq-wins
 * (lib/client.js:986-995, `seq <= row.seq` rejects), and the control stream's
 * REWRITTEN frame rides that projection's OWN seq, so an original-provider
 * value left in a row would poison the store forever: the remote session's
 * dropdown would show the raw `provider/model` fallback with no check mark.
 * The rewrite is UNCONDITIONAL (T52-fix3): first-write-wins per seq forbids
 * a catalog gate — a row rewritten while the catalog was missing would
 * occupy the seq forever. A missing or malformed remote result means "remote
 * said nothing" — the local result passes back untouched.
 */
export declare function mergeSessionList(localResult: unknown, remoteResult: unknown, serverId: string, remoteDefault?: unknown): unknown;
/**
 * Fold the relay's `session/modelCatalog` answer into the local one (T52).
 * The result shape is RT dsh-api-session-controller
 * `session_modelCatalog_result$schema` (lib/typert.remote-client.js:489-518):
 * `{default, routableProviders, groups, failures}` — provider group ids and
 * display names only, no session data anywhere, so no output filter guards it
 * server-side and nothing here needs narrowing.
 *
 * - server groups are APPENDED after the local ones (the dropdown sorts
 *   `deepseek-account` / `deepseek-official` first and keeps the rest in
 *   order, RT dsh-client-ui-model-selection lib/client.js:510 — appended
 *   groups render last); each group id becomes the virtual group id
 *   `zr~<serverId>~<original>` and its name is prefixed
 *   `${encodeServerIdZeroWidth(serverId)}${serverName} · ${name}` (MS-4: the
 *   WORD JOINER mark plus the serverId as 32 zero-width bits, so the browser
 *   can hide OTHER paired servers' groups too) — the same workspace
 *   title discipline the merger uses, PLUS the invisible WORD JOINER (T74):
 *   the model menu's groups stopped carrying their id in the markup (0.2.0's
 *   MenuGroup renders `aria-labelledby={useId()}` only), so the browser
 *   classifies menu groups by this heading prefix instead
 *   (client-data/model-group-side.ts). The sidebar's workspace TITLES stay
 *   unmarked — those groups are keyed by their `zr~` row ids;
 * - `default` and `failures` stay LOCAL untouched: the default drives what a
 *   blank LOCAL session would run (a remote session's current model comes
 *   from its projection instead), and the UI renders every failure as a
 *   prominent warning row whose Retry reloads the WHOLE catalog
 *   (lib/client.js:816-827) — a server-side group failure is not retryable
 *   from here and would put a permanent alarm on every dropdown, so it does
 *   not travel (dsh-vision-router's settings read the same result and shows
 *   an error state exactly when groups are empty AND failures exist,
 *   lib/client.js:635-647 — dropping remote failures keeps that honest).
 *   NOTE: a NEW 0-event (`asOfSeq === -1`) server session's projection
 *   carries `{ lastUsed: null, next: null }`; when the remote server's
 *   `modelCatalog.default` is cached on the client, projection virtualization
 *   seeds `modelSelection.next` from it so the UI displays and targets the
 *   remote server's default model rather than falling back to
 *   `catalog.value.default` (the LOCAL default) until the first selection at
 *   `seq: 0` overwrites it. If the remote catalog has not landed yet, it
 *   falls back to `catalog.value.default` until a selection or turn lands.
 * - `routableProviders` mirrors the group ids by construction host-side
 *   (RT dsh-api-session-controller lib/index.js:544 — literally
 *   `groups.map(g => g.id)`); no client UI reads it (the dropdown's
 *   routable verdict comes from the groups themselves, lib/client.js:334),
 *   so appending the virtual ids is a consistency move: the merged catalog
 *   keeps the invariant the Host maintains, whatever reads it next.
 *
 * A malformed local or remote value means "one side said nothing" — the
 * local result passes back untouched, like {@link mergeSessionList}.
 */
export declare function mergeModelCatalogs(localValue: unknown, remoteValue: unknown, identity: MergerIdentity): unknown;
export declare function virtualizeModelSelectionValue(value: unknown, serverId: string, unselectedDefault?: unknown): unknown;
export interface ForgeStatesMerger {
    onLocal(frame: unknown): unknown[];
    onRemote(serverId: string, frame: unknown): unknown[];
    onRemoteGone(serverId: string): unknown[];
}
/**
 * Merge local and remote `forgePanel/changeRequestStates` frames into a
 * single stream compatible with DSH's `foldStates` reducer (which clears its
 * map on every `baseline` frame). Remote baselines fold in as `changed` frames
 * once `localSeen` is established, except when a server shrinks/leaves and a
 * composed `baseline` is required to evict stale remote URLs.
 */
export declare function createForgeStatesMerger(): ForgeStatesMerger;
export declare function virtualizeProjectionValue(key: string, value: unknown, serverId: string, unselectedDefault?: unknown): unknown;
export declare function virtualizeProjectionValues(values: Record<string, unknown>, serverId: string, unselectedDefault?: unknown): Record<string, unknown>;
/**
 * T63: the virtual session ids a set of FORWARDED workspace frames carries —
 * the `sessionIds` of `upsert` records and of baseline `value.items`. The
 * workspace route feeds these to the summary sync, which announces list rows
 * for ids the UI has no summary for yet (the sidebar drops a group member
 * without one — RT dsh-client-ui-workspace orderByRecency / groupByWorkspace).
 * Reading the FORWARDED output (not the merger's raw state) is the point:
 * paired empty groups forward cleanly with `sessionIds: []` (contributing zero
 * session ids), and T58 already handles hidden sessions while keeping a
 * one-shot ask gate. Only virtual ids count — local baseline content rides
 * these frames verbatim and its rows already have summaries.
 */
export declare function virtualSessionIdsInWorkspaceFrames(frames: readonly unknown[]): string[];
export declare function sessionSummaryAddedFrames(remoteResult: unknown, serverId: string, remoteDefault?: unknown): unknown[];
export interface LocalWorkspaceLists {
    orderIds: string[];
    archivedIds: string[];
    pinnedIds: string[];
}
export declare function localWorkspaceLists(frame: unknown, current: LocalWorkspaceLists): LocalWorkspaceLists;
export interface RemoteWorkspaceContribution {
    orderIds: string[];
    archivedIds: string[];
    pinnedIds: string[];
    workspaces: Record<string, unknown>[];
}
export declare function composeMergedWorkspaceFrames(local: LocalWorkspaceLists, remotes: readonly RemoteWorkspaceContribution[]): {
    order: {
        type: 'order';
        workspaceIds: string[];
    };
    archived: {
        type: 'archived';
        archivedSessionIds: string[];
    };
    pinned: {
        type: 'pinned';
        pinnedSessionIds: string[];
    };
    workspaces: Record<string, unknown>[];
};
export declare function mergeSessionSearch(localResult: unknown, remoteResult: unknown, serverId: string): unknown;
export declare function resolveRemotePresetName(presetId: string, rawName: unknown, serverName: string, lang?: MergerLang): string;
export declare function mergeAgentPresetRosters(localResult: unknown, remoteResult: unknown, identity: MergerIdentity, lang?: MergerLang): unknown;
export interface SessionReadRecord extends Record<string, unknown> {
    readonly sessionId: string;
    readonly completedTurn: number;
    readonly failed: boolean;
    readonly readTurn: number;
    readonly manualUnread: boolean;
}
export interface SessionStatusMerger {
    onLocal(frame: unknown): unknown[];
    onRemote(serverId: string, frame: unknown): unknown[];
    removeServer(serverId: string): unknown[];
    onRemoteGone(serverId: string): unknown[];
}
/**
 * Merge local and remote `sessionStatus/follow` frames into a single stream
 * compatible with DSH's `RemoteSnapshotStream` (where every `baseline` replaces
 * the full table and `changed` upserts one record). Remote baselines never
 * travel raw so local or other servers' reading state is never wiped; they fold
 * in as virtualized `changed` frames once `localSeen` is established, or emit a
 * composed `baseline` when a server shrinks or disconnects.
 */
export declare function createSessionStatusMerger(): SessionStatusMerger;
//# sourceMappingURL=merge-streams.d.ts.map