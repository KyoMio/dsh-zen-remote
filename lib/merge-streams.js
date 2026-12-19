import { encodeServerIdZeroWidth, fromVirtual, isVirtual, toVirtual } from './virtual-id.js';
import { isPlainObject } from './plain-object.js';
const ANNOTATION_SUFFIX_BY_LANG = {
    zh: {
        offline: '（离线）',
        revoked: '（令牌已吊销）',
        unpaired: '（已解除配对）',
        mismatch: '（版本有差异）',
    },
    en: {
        offline: ' (offline)',
        revoked: ' (token revoked)',
        unpaired: ' (unpaired)',
        mismatch: ' (version mismatch)',
    },
};
function resolveMergerLang(lang) {
    const value = typeof lang === 'function' ? lang() : lang;
    return value === 'en' ? 'en' : 'zh';
}
function stringList(value) {
    if (!Array.isArray(value))
        return [];
    return value.filter((item) => typeof item === 'string');
}
function idList(value) {
    if (!Array.isArray(value))
        return [];
    const ids = [];
    for (const item of value) {
        if (isPlainObject(item) && typeof item.workspaceId === 'string')
            ids.push(item.workspaceId);
        else if (typeof item === 'string')
            ids.push(item);
    }
    return ids;
}
export function parseWorkspaceEpoch(id) {
    const match = /^#(\d+)~/.exec(id);
    if (match === null)
        return 0;
    const parsed = Number(match[1]);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}
export function virtualizeWorkspace(record, identity, annotation, lang = 'zh', workspaceEpoch = 0) {
    const virtualize = (id) => toVirtual(identity.serverId, id);
    const virtualizeWs = (id) => toVirtual(identity.serverId, workspaceEpoch > 0 ? `#${workspaceEpoch}~${id}` : id);
    const out = { ...record };
    if (typeof record.workspaceId === 'string')
        out.workspaceId = virtualizeWs(record.workspaceId);
    if (typeof record.title === 'string') {
        const suffix = annotation === 'none' ? '' : ANNOTATION_SUFFIX_BY_LANG[lang][annotation];
        out.title = `${identity.serverName} · ${record.title}${suffix}`;
    }
    if (Array.isArray(record.sessionIds)) {
        out.sessionIds = record.sessionIds.map((id) => (typeof id === 'string' ? virtualize(id) : id));
    }
    return out;
}
/**
 * The workspace/follow merger. Remote state is a Map keyed by the ORIGINAL
 * workspace id whose INSERTION ORDER tracks the remote order (baseline sets
 * it, upsert appends new keys, order frames reorder it) — that sequence is
 * what gets prepended to every local baseline/order that passes through.
 */
export function createWorkspaceMerger(options) {
    const onDiagnostic = options.onDiagnostic;
    const onKnownSessions = options.onKnownSessions;
    let identity = { serverId: options.serverId, serverName: options.serverName };
    let localSeen = false;
    let localOrder = [];
    let localArchived = [];
    let localPinned = [];
    let remote = new Map();
    let remoteArchived = [];
    let remotePinned = [];
    let sessionHome = new Map();
    const shown = new Map();
    let removedWorkspaceEpochs = options.removedWorkspaceEpochs ?? new Map();
    let currentRaw = undefined;
    let currentReadable = false;
    const hiddenSessions = new Set();
    // T65: when each tombstone was CREATED (the moment a close frame dropped a
    // live id), for the hide grace below. Entries die with the tombstone: a
    // re-carried id leaves, a forgotten workspace takes its ids, the identity
    // end clears the rest.
    const closedAt = new Map();
    let annotation = 'none';
    const now = options.now ?? Date.now;
    const workspaceEpoch = typeof options.workspaceEpoch === 'number' && Number.isInteger(options.workspaceEpoch) && options.workspaceEpoch > 0
        ? options.workspaceEpoch
        : 0;
    const virtualize = (id) => toVirtual(identity.serverId, id);
    const epochOf = (id) => Math.max(workspaceEpoch, removedWorkspaceEpochs.get(id) ?? 0);
    const virtualizeWorkspaceId = (id) => {
        const shownId = shown.get(id);
        if (shownId !== undefined)
            return shownId;
        const epoch = epochOf(id);
        return toVirtual(identity.serverId, epoch > 0 ? `#${epoch}~${id}` : id);
    };
    const emitRemove = (id) => {
        const emitted = shown.get(id);
        if (emitted === undefined)
            return undefined;
        shown.delete(id);
        const parts = fromVirtual(emitted);
        const emittedEpoch = parts !== undefined ? parseWorkspaceEpoch(parts.id) : epochOf(id);
        removedWorkspaceEpochs.set(id, Math.max(removedWorkspaceEpochs.get(id) ?? 0, emittedEpoch + 1));
        return { type: 'remove', workspaceId: emitted };
    };
    const remoteIds = () => {
        const ids = [];
        for (const id of remote.keys()) {
            const emitted = shown.get(id);
            if (emitted !== undefined)
                ids.push(emitted);
        }
        return ids;
    };
    const remoteArchivedVirtual = () => remoteArchived.map(virtualize);
    const remotePinnedVirtual = () => remotePinned.map(virtualize);
    function learnSessions(record, workspaceId) {
        if (!Array.isArray(record.sessionIds))
            return;
        let learned = false;
        for (const id of record.sessionIds) {
            if (typeof id === 'string') {
                sessionHome.set(id, workspaceId);
                learned = true;
            }
        }
        // PB-25b: the inventory grew — re-report the full set (replace-style;
        // see onKnownSessions). Once per record with string ids, never per id.
        if (learned)
            reportKnownSessions();
    }
    /** Drop the ids whose last home was this workspace — tombstones die with
     * their group (a server remove / a workspace diffed away; a session that
     * moved on lives under its NEW home and survives this). */
    function forgetWorkspace(workspaceId) {
        let forgot = false;
        for (const [id, home] of sessionHome) {
            if (home === workspaceId) {
                sessionHome.delete(id);
                closedAt.delete(id);
                forgot = true;
            }
        }
        if (forgot)
            reportKnownSessions();
    }
    function reportKnownSessions() {
        onKnownSessions?.(new Set(sessionHome.keys()));
    }
    /** T65: stamp the ids that JUST left a workspace's live list (their
     * tombstones were created by this frame) and clear the ones that came
     * back. The grace window is judged from these stamps. */
    function noteClosedTransitions(prevRecord, nextRecord) {
        const prevLive = prevRecord === undefined ? [] : stringList(prevRecord.sessionIds);
        const nextLive = stringList(nextRecord.sessionIds);
        const stamp = now();
        for (const id of prevLive) {
            if (!nextLive.includes(id))
                closedAt.set(id, stamp);
        }
        for (const id of nextLive) {
            if (closedAt.has(id))
                closedAt.delete(id);
        }
    }
    function currentOriginal() {
        if (currentRaw === undefined)
            return undefined;
        const parts = fromVirtual(currentRaw);
        return parts !== undefined && parts.serverId === identity.serverId ? parts.id : undefined;
    }
    const TOMBSTONE_HIDE_GRACE_MS = 2_000;
    /** T58: whether the tombstone of `id` is HIDDEN (moved into the merged
     * archived set) rather than kept visible in its group. Only an actually
     * readable current-session signal hides anything: before the first
     * {@link WorkspaceMerger.setCurrentSession} call, every tombstone stays
     * (the conservative fallback) — and a JUST-created tombstone stays for
     * the grace regardless (T65). */
    function hideTombstone(id) {
        if (!currentReadable)
            return false;
        const closed = closedAt.get(id);
        if (closed !== undefined && now() - closed < TOMBSTONE_HIDE_GRACE_MS)
            return false;
        return currentOriginal() !== id;
    }
    /** Whether the relay status is an unpair or token revocation — while in
     * either state, every known remote session is archived/hidden (except the
     * currently open session when current session is readable, so its open page
     * is not kicked home by `clearArchivedCurrent`). Reconnecting (`none`) or
     * re-sharing automatically reveals them again. */
    function isPairingDisconnected() {
        return annotation === 'unpaired' || annotation === 'revoked';
    }
    /** T58: re-derive {@link hiddenSessions} from the live tombstone set (and
     * when unpaired/revoked with a readable current session, every known remote
     * session) — tombstones hide unless they ARE the current session (or no
     * readable current is known, or the tombstone is inside the T65 hide
     * grace); live-carried ids and ids that (re-)became the current session
     * leave the set when paired. Since T65 the hide/reveal transitions move
     * ONLY the archived set — the session stays in its group's forwarded copy
     * either way — so the caller emits just the merged archived frame when
     * anything changed. */
    function syncHiddenSessions() {
        const hidden = [];
        const revealed = [];
        const disconnected = isPairingDisconnected();
        const current = currentOriginal();
        for (const [id, home] of sessionHome) {
            const record = remote.get(home);
            if (record === undefined)
                continue;
            if (disconnected) {
                if (currentReadable && current !== id) {
                    if (!hiddenSessions.has(id)) {
                        hiddenSessions.add(id);
                        hidden.push(id);
                    }
                }
                else if (hiddenSessions.delete(id)) {
                    revealed.push(id);
                }
                continue;
            }
            if (stringList(record.sessionIds).includes(id)) {
                if (hiddenSessions.delete(id))
                    revealed.push(id);
                continue;
            }
            if (hideTombstone(id)) {
                if (!hiddenSessions.has(id)) {
                    hiddenSessions.add(id);
                    hidden.push(id);
                }
            }
            else if (hiddenSessions.delete(id)) {
                revealed.push(id);
            }
        }
        return { hidden, revealed };
    }
    /** One workspace record as the UI should see it: virtualized, PLUS the
     * tombstones — ids whose last home is this workspace but that the server's
     * record no longer carries — appended at the end of `sessionIds`
     * (CP4-client-fix2). Liveness is judged against the record's ORIGINAL
     * sessionIds (the registry stores originals; the forwarded copy is
     * virtualized). Since T65 a HIDDEN tombstone rides the group too: the
     * session stays in its group so the host's「显示已归档」filter can show it
     * in place — hiding is purely the archived set. */
    function forwardWorkspace(record) {
        const out = virtualizeWorkspace(record, identity, annotation, resolveMergerLang(options.lang), workspaceEpoch);
        const workspaceId = typeof record.workspaceId === 'string' ? record.workspaceId : undefined;
        if (workspaceId !== undefined)
            out.workspaceId = virtualizeWorkspaceId(workspaceId);
        const live = stringList(record.sessionIds);
        if (workspaceId === undefined || !Array.isArray(out.sessionIds))
            return out;
        for (const [id, home] of sessionHome) {
            if (home === workspaceId && !live.includes(id))
                out.sessionIds.push(virtualize(id));
        }
        return out;
    }
    /** Forwarded workspace record when the UI may see this workspace, else
     * undefined. Connected servers forward all workspaces (including empty or
     * hidden-only groups so remote workspaces are selectable everywhere, e.g.
     * in the New Session workspace picker), and forwarding a group marks it in
     * {@link shown} for `remove` safety. Only call on paths that actually emit
     * (after the local baseline has passed). Never-shown groups arriving while
     * unpaired/revoked are held back until pairing is restored. */
    function forwardVisible(record) {
        const id = typeof record.workspaceId === 'string' ? record.workspaceId : undefined;
        if (id !== undefined && shown.has(id))
            return forwardWorkspace(record);
        if (isPairingDisconnected())
            return undefined;
        const out = forwardWorkspace(record);
        if (id !== undefined && typeof out.workspaceId === 'string')
            shown.set(id, out.workspaceId);
        return out;
    }
    const virtualWorkspaces = () => {
        const out = [];
        for (const record of remote.values()) {
            const forwarded = forwardVisible(record);
            if (forwarded !== undefined)
                out.push(forwarded);
        }
        return out;
    };
    const upsertFrames = () => virtualWorkspaces().map((workspace) => ({ type: 'upsert', workspace }));
    const mergedOrderFrame = () => ({ type: 'order', workspaceIds: [...remoteIds(), ...localOrder] });
    /** The merged archived set: local, then remote-archived, then the T58
     * hidden closed-remote sessions, deduplicated in that order. Closed
     * sessions that are NOT hidden keep their group slot as tombstones
     * (CP4-client-fix2), and the RT navigation guard keys on exactly this
     * list — which is why the CURRENT session never enters it. */
    function mergedArchivedIds() {
        const seen = new Set();
        const out = [];
        const add = (ids) => {
            for (const id of ids) {
                if (seen.has(id))
                    continue;
                seen.add(id);
                out.push(id);
            }
        };
        add(localArchived);
        add(remoteArchivedVirtual());
        add([...hiddenSessions].map(virtualize));
        return out;
    }
    const mergedArchivedFrame = () => ({ type: 'archived', archivedSessionIds: mergedArchivedIds() });
    const mergedPinnedFrame = () => ({
        type: 'pinned',
        pinnedSessionIds: [...localPinned, ...remotePinnedVirtual()],
    });
    function observeLocal(frame) {
        if (frame.type === 'baseline' || frame.type === 'replace') {
            const value = isPlainObject(frame.value) ? frame.value : {};
            localOrder = idList(value.items);
            localArchived = stringList(value.archivedSessionIds);
            localPinned = stringList(value.pinnedSessionIds);
            localSeen = true;
            return;
        }
        if (frame.type === 'order') {
            localOrder = stringList(frame.workspaceIds);
            return;
        }
        if (frame.type === 'archived') {
            localArchived = stringList(frame.archivedSessionIds);
            return;
        }
        if (frame.type === 'pinned') {
            localPinned = stringList(frame.pinnedSessionIds);
        }
    }
    function drop(message) {
        onDiagnostic?.(message);
    }
    return {
        get serverId() {
            return identity.serverId;
        },
        get serverName() {
            return identity.serverName;
        },
        retarget(next) {
            if (next.serverId !== identity.serverId) {
                removedWorkspaceEpochs = new Map();
            }
            identity = { serverId: next.serverId, serverName: next.serverName };
        },
        parts() {
            return {
                local: {
                    orderIds: [...localOrder],
                    archivedIds: [...localArchived],
                    pinnedIds: [...localPinned],
                },
                remote: {
                    orderIds: remoteIds(),
                    archivedIds: [...remoteArchivedVirtual(), ...[...hiddenSessions].map(virtualize)],
                    pinnedIds: remotePinnedVirtual(),
                    workspaces: [...remote.entries()]
                        .filter(([id]) => shown.has(id))
                        .map(([, record]) => forwardWorkspace(record)),
                },
            };
        },
        onLocal(frame) {
            if (!isPlainObject(frame))
                return [frame];
            observeLocal(frame);
            if (frame.type === 'baseline' || frame.type === 'replace') {
                syncHiddenSessions();
                const shownWorkspaces = virtualWorkspaces();
                if (shownWorkspaces.length === 0 &&
                    remoteArchived.length === 0 &&
                    remotePinned.length === 0 &&
                    sessionHome.size === 0 &&
                    hiddenSessions.size === 0) {
                    return [frame];
                }
                const value = isPlainObject(frame.value) ? frame.value : {};
                const items = Array.isArray(value.items) ? value.items : [];
                return [
                    {
                        ...frame,
                        value: {
                            ...value,
                            items: [...shownWorkspaces, ...items],
                            archivedSessionIds: mergedArchivedIds(),
                            pinnedSessionIds: [...localPinned, ...remotePinnedVirtual()],
                        },
                    },
                    ...upsertFrames(),
                ];
            }
            if (frame.type === 'order') {
                if (remote.size === 0)
                    return [frame];
                return [mergedOrderFrame()];
            }
            if (frame.type === 'archived') {
                if (remoteArchived.length === 0 && hiddenSessions.size === 0)
                    return [frame];
                return [mergedArchivedFrame()];
            }
            if (frame.type === 'pinned') {
                if (remotePinned.length === 0)
                    return [frame];
                return [mergedPinnedFrame()];
            }
            return [frame];
        },
        onRemote(frame) {
            if (!isPlainObject(frame)) {
                drop('dropped a non-object workspace/follow frame from the relay');
                return [];
            }
            switch (frame.type) {
                case 'baseline': {
                    const value = isPlainObject(frame.value) ? frame.value : undefined;
                    if (value === undefined || !Array.isArray(value.items)) {
                        drop('dropped a workspace/follow baseline without a value.items array');
                        return [];
                    }
                    const next = new Map();
                    for (const item of value.items) {
                        if (isPlainObject(item) && typeof item.workspaceId === 'string')
                            next.set(item.workspaceId, { ...item });
                    }
                    const nextArchived = stringList(value.archivedSessionIds);
                    const nextPinned = stringList(value.pinnedSessionIds);
                    // The session inventory is cumulative — a baseline only ever adds
                    // known session ids (each under the workspace now carrying it).
                    for (const [id, record] of next)
                        learnSessions(record, id);
                    // Never a second baseline: the UI has either seen local data (which
                    // it must keep) or nothing (cache only).
                    if (!localSeen) {
                        remote = next;
                        remoteArchived = nextArchived;
                        remotePinned = nextPinned;
                        return [];
                    }
                    const out = [];
                    const prev = remote;
                    remote = next;
                    remoteArchived = nextArchived;
                    remotePinned = nextPinned;
                    for (const [id, record] of next)
                        noteClosedTransitions(prev.get(id), record);
                    syncHiddenSessions();
                    for (const [, record] of next) {
                        const forwarded = forwardVisible(record);
                        if (forwarded !== undefined)
                            out.push({ type: 'upsert', workspace: forwarded });
                    }
                    for (const id of prev.keys()) {
                        if (next.has(id))
                            continue;
                        forgetWorkspace(id);
                        const removed = emitRemove(id);
                        if (removed !== undefined)
                            out.push(removed);
                    }
                    out.push(mergedOrderFrame(), mergedArchivedFrame(), mergedPinnedFrame());
                    return out;
                }
                case 'upsert': {
                    if (!isPlainObject(frame.workspace) || typeof frame.workspace.workspaceId !== 'string') {
                        drop('dropped a workspace upsert without a workspaceId');
                        return [];
                    }
                    const workspace = frame.workspace;
                    const id = workspace.workspaceId;
                    const prevRecord = remote.get(id);
                    remote.set(id, { ...workspace });
                    learnSessions(workspace, id);
                    noteClosedTransitions(prevRecord, workspace);
                    if (!localSeen)
                        return [];
                    const changed = syncHiddenSessions();
                    const wasShown = shown.has(id);
                    const forwarded = forwardVisible(workspace);
                    const out = [];
                    if (forwarded !== undefined) {
                        out.push({ type: 'upsert', workspace: forwarded });
                        if (!wasShown)
                            out.push(mergedOrderFrame());
                    }
                    if (changed.hidden.length > 0 || changed.revealed.length > 0)
                        out.push(mergedArchivedFrame());
                    return out;
                }
                case 'remove': {
                    const id = typeof frame.workspaceId === 'string' ? frame.workspaceId : undefined;
                    if (id === undefined) {
                        drop('dropped a workspace remove without a workspaceId');
                        return [];
                    }
                    const removed = remote.get(id);
                    if (removed === undefined)
                        return [];
                    remote.delete(id);
                    forgetWorkspace(id);
                    if (!localSeen)
                        return [];
                    // T56: a workspace the UI was never shown must not receive a
                    // remove — the model would blacklist the id against any future
                    // re-share of the same workspace id.
                    const removedFrame = emitRemove(id);
                    if (removedFrame === undefined)
                        return [];
                    return [removedFrame, mergedOrderFrame()];
                }
                case 'order': {
                    if (!Array.isArray(frame.workspaceIds)) {
                        drop('dropped a workspace order frame without a workspaceIds array');
                        return [];
                    }
                    // Same reorder rule as the server's own state (relay-filter.ts):
                    // mentioned ids first in frame order, unmentioned ones keep their
                    // relative order behind them — a partial reorder drops nothing.
                    const reordered = new Map();
                    for (const id of frame.workspaceIds) {
                        if (typeof id !== 'string')
                            continue;
                        const workspace = remote.get(id);
                        if (workspace !== undefined)
                            reordered.set(id, workspace);
                    }
                    for (const [id, workspace] of remote) {
                        if (!reordered.has(id))
                            reordered.set(id, workspace);
                    }
                    remote.clear();
                    for (const [id, workspace] of reordered)
                        remote.set(id, workspace);
                    if (!localSeen)
                        return [];
                    return [mergedOrderFrame()];
                }
                case 'archived':
                    remoteArchived = stringList(frame.archivedSessionIds);
                    if (!localSeen)
                        return [];
                    return [mergedArchivedFrame()];
                case 'pinned':
                    remotePinned = stringList(frame.pinnedSessionIds);
                    if (!localSeen)
                        return [];
                    return [mergedPinnedFrame()];
                default:
                    drop(`dropped a workspace/follow frame of unknown type ${String(frame.type)}`);
                    return [];
            }
        },
        onRemoteDown() {
            return [];
        },
        onServerRenamed() {
            if (!localSeen || remote.size === 0)
                return [];
            return upsertFrames();
        },
        setStatus(next) {
            annotation = next;
        },
        onStatusChanged() {
            if (!localSeen || remote.size === 0)
                return [];
            const changed = syncHiddenSessions();
            const prevShownSize = shown.size;
            const out = upsertFrames();
            if (shown.size > prevShownSize)
                out.push(mergedOrderFrame());
            if (changed.hidden.length > 0 || changed.revealed.length > 0)
                out.push(mergedArchivedFrame());
            return out;
        },
        setCurrentSession(sessionId) {
            currentRaw = sessionId;
            currentReadable = true;
            if (!localSeen)
                return [];
            const changed = syncHiddenSessions();
            if (changed.hidden.length === 0 && changed.revealed.length === 0)
                return [];
            return [mergedArchivedFrame()];
        },
        get hasPendingHide() {
            const disconnected = isPairingDisconnected();
            for (const [id, home] of sessionHome) {
                if (hiddenSessions.has(id))
                    continue;
                const record = remote.get(home);
                if (record !== undefined && (disconnected || !stringList(record.sessionIds).includes(id)))
                    return true;
            }
            return false;
        },
        onRemoteGone() {
            const out = [];
            const removedIds = [...remote.keys()].filter((id) => shown.has(id));
            if (localSeen && (removedIds.length > 0 || remoteArchived.length > 0 || remotePinned.length > 0 || hiddenSessions.size > 0)) {
                for (const id of removedIds) {
                    const removed = emitRemove(id);
                    if (removed !== undefined)
                        out.push(removed);
                }
                out.push({ type: 'order', workspaceIds: [...localOrder] });
                out.push({ type: 'archived', archivedSessionIds: [...localArchived] });
                out.push({ type: 'pinned', pinnedSessionIds: [...localPinned] });
            }
            remote.clear();
            remoteArchived = [];
            remotePinned = [];
            sessionHome = new Map();
            closedAt.clear();
            hiddenSessions.clear();
            currentRaw = undefined;
            currentReadable = false;
            shown.clear();
            reportKnownSessions();
            return out;
        },
    };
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
export function controlProjectionChanges(frame) {
    if (Array.isArray(frame.changes)) {
        const out = [];
        for (const change of frame.changes) {
            if (!isPlainObject(change) || typeof change.key !== 'string' || !('val' in change))
                return undefined;
            out.push({ key: change.key, value: change.val });
        }
        return out;
    }
    if (typeof frame.key === 'string' && 'value' in frame)
        return [{ key: frame.key, value: frame.value }];
    return undefined;
}
/**
 * One single-key `session/control` projection frame that BOTH client
 * generations apply: the per-key `key` / `value` fields for DSH ≤ 0.2.2-alpha.2
 * and a one-entry `changes` list for ≥ 0.2.2-alpha.3. Neither client face
 * validates stream frames (the gateway client only runs a binary `decode`),
 * and each reads only its own fields, so the extra ones are inert. Splitting a
 * batched frame into one frame per key at the same seq is lossless: the
 * projection store applies per key (`seq <= row.seq` per row).
 */
export function controlProjectionFrame(sessionId, key, value, seq) {
    return { type: 'projection', sessionId, key, value, seq, changes: [{ key, val: value }] };
}
export function createControlMerger(options) {
    const onDiagnostic = options.onDiagnostic;
    let identity = { serverId: options.serverId, serverName: options.serverName ?? '' };
    const virtualize = (id) => toVirtual(identity.serverId, id);
    // Remote output converted but not yet shown: the UI's snapshot stream
    // throws `emitted an update before its opening snapshot` — a protocol
    // violation that permanently fails the stream — so nothing may leave
    // before the local baseline has passed.
    let localSeen = false;
    let buffered = [];
    function convert(frame) {
        if (frame.type === 'baseline') {
            const value = isPlainObject(frame.value) ? frame.value : undefined;
            const projections = value !== undefined && isPlainObject(value.projections) ? value.projections : {};
            const out = [];
            for (const [sessionId, projection] of Object.entries(projections)) {
                if (!isPlainObject(projection))
                    continue;
                const values = isPlainObject(projection.values) ? projection.values : {};
                const asOfSeq = projection.asOfSeq;
                // A zero-event session's asOfSeq is -1, and the UI's SessionSeq
                // THROWS on a negative seq — one such frame would permanently stop
                // the whole control stream. Skip the record (one diagnostic) instead
                // of clamping: the UI compares `seq <= held → drop`, so a clamped 0
                // would swallow the real seq-0 entry when it arrives.
                if (typeof asOfSeq !== 'number' || !Number.isSafeInteger(asOfSeq) || asOfSeq < 0) {
                    onDiagnostic?.(`skipped control projections for ${sessionId}: asOfSeq ${String(asOfSeq)} is not a usable sequence number`);
                    continue;
                }
                const virtualValues = virtualizeProjectionValues(values, identity.serverId);
                for (const key of Object.keys(virtualValues)) {
                    out.push(controlProjectionFrame(virtualize(sessionId), key, virtualValues[key], asOfSeq));
                }
            }
            return out;
        }
        if (frame.type === 'projection') {
            if (typeof frame.sessionId !== 'string') {
                onDiagnostic?.('dropped a session/control projection frame without a sessionId');
                return [];
            }
            if (typeof frame.seq !== 'number' || !Number.isSafeInteger(frame.seq) || frame.seq < 0) {
                // Same SessionSeq hazard on live updates (a server reboot resets the
                // counters — a -1 or fractional seq must not kill the stream).
                onDiagnostic?.(`dropped a session/control projection frame with unusable seq ${String(frame.seq)}`);
                return [];
            }
            const changes = controlProjectionChanges(frame);
            if (changes === undefined) {
                onDiagnostic?.('dropped a session/control projection frame with neither key/value nor a changes list');
                return [];
            }
            const sessionId = virtualize(frame.sessionId);
            const seq = frame.seq;
            return changes.map(({ key, value }) => controlProjectionFrame(sessionId, key, virtualizeProjectionValue(key, value, identity.serverId), seq));
        }
        onDiagnostic?.(`dropped a session/control frame of unknown type ${String(frame.type)}`);
        return [];
    }
    return {
        get serverId() {
            return identity.serverId;
        },
        get serverName() {
            return identity.serverName;
        },
        retarget(next) {
            identity = { serverId: next.serverId, serverName: next.serverName };
        },
        onLocal(frame) {
            if (isPlainObject(frame) && frame.type === 'baseline' && !localSeen) {
                localSeen = true;
                const out = [frame, ...buffered];
                buffered = [];
                return out;
            }
            return [frame];
        },
        onRemote(frame) {
            if (!isPlainObject(frame)) {
                onDiagnostic?.('dropped a non-object session/control frame from the relay');
                return [];
            }
            const converted = convert(frame);
            if (!localSeen) {
                buffered.push(...converted);
                return [];
            }
            return converted;
        },
        onRemoteDown() {
            return [];
        },
        onRemoteGone() {
            buffered = [];
            return [];
        },
        onServerRenamed() {
            return [];
        },
        setStatus(_annotation) { },
        onStatusChanged() {
            return [];
        },
        setCurrentSession(_sessionId) {
            return [];
        },
        get hasPendingHide() {
            return false;
        },
    };
}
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
export function mergeSessionList(localResult, remoteResult, serverId, remoteDefault) {
    if (!isPlainObject(localResult))
        return localResult;
    if (!isPlainObject(remoteResult) || !Array.isArray(remoteResult.items))
        return localResult;
    const localItems = Array.isArray(localResult.items) ? localResult.items : [];
    const virtualize = (id) => toVirtual(serverId, id);
    const remoteItems = remoteResult.items.map((item) => {
        if (!isPlainObject(item) || typeof item.sessionId !== 'string')
            return item;
        const out = { ...item, sessionId: virtualize(item.sessionId) };
        if (typeof item.parentSessionId === 'string')
            out.parentSessionId = virtualize(item.parentSessionId);
        if (isPlainObject(item.projections) && isPlainObject(item.projections.values)) {
            const unselectedDefault = item.projections.asOfSeq === -1 ? remoteDefault : undefined;
            const nextValues = virtualizeProjectionValues(item.projections.values, serverId, unselectedDefault);
            if (nextValues !== item.projections.values) {
                out.projections = { ...item.projections, values: nextValues };
            }
        }
        if (isPlainObject(item.projectionValues)) {
            const unselectedDefault = !isPlainObject(item.projections) && item.blank === true ? remoteDefault : undefined;
            const nextValues = virtualizeProjectionValues(item.projectionValues, serverId, unselectedDefault);
            if (nextValues !== item.projectionValues) {
                out.projectionValues = nextValues;
            }
        }
        return out;
    });
    return { ...localResult, items: [...localItems, ...remoteItems] };
}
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
export function mergeModelCatalogs(localValue, remoteValue, identity) {
    if (!isPlainObject(localValue))
        return localValue;
    if (!isPlainObject(remoteValue) || !Array.isArray(remoteValue.groups))
        return localValue;
    const localGroups = Array.isArray(localValue.groups) ? localValue.groups : [];
    const virtualGroups = [];
    const virtualIds = [];
    for (const group of remoteValue.groups) {
        if (!isPlainObject(group) || typeof group.id !== 'string' || group.id === '')
            continue;
        const id = toVirtual(identity.serverId, group.id);
        virtualIds.push(id);
        virtualGroups.push({
            ...group,
            id,
            ...(typeof group.name === 'string'
                ? { name: `${encodeServerIdZeroWidth(identity.serverId)}${identity.serverName} · ${group.name}` }
                : {}),
        });
    }
    if (virtualGroups.length === 0)
        return localValue;
    return {
        ...localValue,
        groups: [...localGroups, ...virtualGroups],
        routableProviders: [...stringList(localValue.routableProviders), ...virtualIds],
    };
}
/**
 * Virtualize the provider ids inside one `modelSelection` projection value —
 * `{lastUsed: {provider, model, reasoningEffort?} | null, next: …}` (RT
 * dsh-api-session-controller lib/types/model-selection-projection.js:12-15,
 * wire shapes at lib/typert.remote-client.js:83-94). The UI resolves the
 * current model's display name by matching `(provider, model)` against the
 * catalog groups (dsh-client-ui-model-selection lib/client.js:334, 520); for
 * a remote session the provider is a SERVER group id, so it must become the
 * virtual group id to be found in the merged catalog — and while the relay
 * serves, the merged catalog always carries it, so the composer trigger
 * shows the model NAME instead of the raw `provider/model` fallback string
 * (lib/client.js:700).
 *
 * UNCONDITIONAL by decision (T52-fix3, reverting T52-fix2's catalog gate):
 * the host's projection store is first-write-wins per sequence number
 * (lib/client.js:986-994), so whether a value is rewritten may not depend on
 * WHEN the catalog happened to arrive — an original written pre-catalog
 * occupies the seq and the later virtual value is dropped, leaving the
 * server group unchecked and the next reasoning-effort submit refused.
 * Accepted cost: a provider the server's own catalog does not list renders
 * the `zr~<serverId>~provider/model` fallback string. Nulls and malformed
 * entries pass through untouched; `model` and `reasoningEffort` are
 * group-agnostic ids and stay as they are.
 */
function virtualizeDefaultSelection(remoteDefault, serverId) {
    if (!isPlainObject(remoteDefault) ||
        typeof remoteDefault.provider !== 'string' ||
        remoteDefault.provider === '' ||
        typeof remoteDefault.model !== 'string' ||
        remoteDefault.model === '') {
        return undefined;
    }
    return {
        provider: toVirtual(serverId, remoteDefault.provider),
        model: remoteDefault.model,
        ...(typeof remoteDefault.reasoningEffort === 'string'
            ? { reasoningEffort: remoteDefault.reasoningEffort }
            : {}),
    };
}
export function virtualizeModelSelectionValue(value, serverId, unselectedDefault) {
    if (!isPlainObject(value))
        return value;
    const out = { ...value };
    for (const key of ['lastUsed', 'next']) {
        const selection = value[key];
        if (isPlainObject(selection) && typeof selection.provider === 'string') {
            out[key] = { ...selection, provider: toVirtual(serverId, selection.provider) };
        }
    }
    if (out.lastUsed === null && out.next === null && unselectedDefault !== undefined) {
        const fallback = virtualizeDefaultSelection(unselectedDefault, serverId);
        if (fallback !== undefined)
            out.next = fallback;
    }
    return out;
}
/**
 * Merge local and remote `forgePanel/changeRequestStates` frames into a
 * single stream compatible with DSH's `foldStates` reducer (which clears its
 * map on every `baseline` frame). Remote baselines fold in as `changed` frames
 * once `localSeen` is established, except when a server shrinks/leaves and a
 * composed `baseline` is required to evict stale remote URLs.
 */
export function createForgeStatesMerger() {
    let localSeen = false;
    const localByUrl = new Map();
    const remoteByServer = new Map();
    const validStatesOf = (raw) => {
        if (!Array.isArray(raw))
            return [];
        const out = [];
        for (const item of raw) {
            if (isPlainObject(item) && typeof item.url === 'string' && item.url !== '')
                out.push(item);
        }
        return out;
    };
    const composedStates = () => {
        const merged = new Map();
        for (const serverMap of remoteByServer.values()) {
            for (const [url, state] of serverMap)
                merged.set(url, state);
        }
        for (const [url, state] of localByUrl)
            merged.set(url, state);
        return [...merged.values()];
    };
    const hasRemoteStates = () => {
        for (const map of remoteByServer.values()) {
            if (map.size > 0)
                return true;
        }
        return false;
    };
    return {
        onLocal(frame) {
            if (!isPlainObject(frame))
                return [];
            const states = validStatesOf(frame.states);
            if (frame.type === 'baseline') {
                localSeen = true;
                localByUrl.clear();
                for (const s of states)
                    localByUrl.set(s.url, s);
                return [{ type: 'baseline', states: hasRemoteStates() ? composedStates() : [...localByUrl.values()] }];
            }
            if (frame.type === 'changed') {
                for (const s of states)
                    localByUrl.set(s.url, s);
                if (!localSeen || states.length === 0)
                    return [];
                return [{ type: 'changed', states }];
            }
            return [];
        },
        onRemote(serverId, frame) {
            if (!isPlainObject(frame))
                return [];
            const states = validStatesOf(frame.states);
            if (frame.type === 'baseline') {
                const prev = remoteByServer.get(serverId);
                const next = new Map();
                for (const s of states)
                    next.set(s.url, s);
                let pruned = false;
                if (prev !== undefined) {
                    for (const url of prev.keys()) {
                        if (!next.has(url)) {
                            pruned = true;
                            break;
                        }
                    }
                }
                if (next.size === 0)
                    remoteByServer.delete(serverId);
                else
                    remoteByServer.set(serverId, next);
                if (!localSeen)
                    return [];
                if (pruned)
                    return [{ type: 'baseline', states: composedStates() }];
                const visible = [...next.values()].filter((s) => !localByUrl.has(s.url));
                return visible.length > 0 ? [{ type: 'changed', states: visible }] : [];
            }
            if (frame.type === 'changed') {
                let serverMap = remoteByServer.get(serverId);
                if (serverMap === undefined) {
                    serverMap = new Map();
                    remoteByServer.set(serverId, serverMap);
                }
                for (const s of states)
                    serverMap.set(s.url, s);
                if (!localSeen)
                    return [];
                const visible = states.filter((s) => !localByUrl.has(s.url));
                return visible.length > 0 ? [{ type: 'changed', states: visible }] : [];
            }
            return [];
        },
        onRemoteGone(serverId) {
            const removed = remoteByServer.delete(serverId);
            if (!removed || !localSeen)
                return [];
            return [{ type: 'baseline', states: composedStates() }];
        },
    };
}
export function virtualizeProjectionValue(key, value, serverId, unselectedDefault) {
    if (key === 'modelSelection')
        return virtualizeModelSelectionValue(value, serverId, unselectedDefault);
    if (key === 'subagentCatalog') {
        if (!Array.isArray(value))
            return value;
        return value.map((entry) => isPlainObject(entry) && typeof entry.id === 'string' && entry.id !== ''
            ? { ...entry, id: toVirtual(serverId, entry.id) }
            : entry);
    }
    if (key === 'agentTeam') {
        if (!isPlainObject(value) || !Array.isArray(value.tasks))
            return value;
        return {
            ...value,
            tasks: value.tasks.map((task) => isPlainObject(task) && typeof task.ownerId === 'string' && task.ownerId !== ''
                ? { ...task, ownerId: toVirtual(serverId, task.ownerId) }
                : task),
        };
    }
    if (key === 'agentPreset') {
        return typeof value === 'string' && value !== '' ? toVirtual(serverId, value) : value;
    }
    if (key === 'sideConversations') {
        if (!Array.isArray(value))
            return value;
        return value.map((id) => (typeof id === 'string' && id !== '' ? toVirtual(serverId, id) : id));
    }
    if (key === 'workingDirectoryEnvironment' || key === 'workingDirectoryHost') {
        if (!isPlainObject(value) || typeof value.id !== 'string' || value.id === '')
            return value;
        return { ...value, id: toVirtual(serverId, value.id) };
    }
    return value;
}
export function virtualizeProjectionValues(values, serverId, unselectedDefault) {
    const out = { ...values };
    let changed = false;
    for (const key of Object.keys(out)) {
        const next = virtualizeProjectionValue(key, out[key], serverId, unselectedDefault);
        if (next !== out[key]) {
            out[key] = next;
            changed = true;
        }
    }
    return changed ? out : values;
}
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
export function virtualSessionIdsInWorkspaceFrames(frames) {
    const out = new Set();
    const collect = (record) => {
        if (!isPlainObject(record) || !Array.isArray(record.sessionIds))
            return;
        for (const id of record.sessionIds) {
            if (typeof id === 'string' && isVirtual(id))
                out.add(id);
        }
    };
    for (const frame of frames) {
        if (!isPlainObject(frame))
            continue;
        if (frame.type === 'upsert')
            collect(frame.workspace);
        if (frame.type === 'baseline') {
            const value = isPlainObject(frame.value) ? frame.value : undefined;
            if (value !== undefined && Array.isArray(value.items))
                for (const item of value.items)
                    collect(item);
        }
    }
    return [...out];
}
export function sessionSummaryAddedFrames(remoteResult, serverId, remoteDefault) {
    if (!isPlainObject(remoteResult) || !Array.isArray(remoteResult.items))
        return [];
    const merged = mergeSessionList({ items: [] }, remoteResult, serverId, remoteDefault);
    if (!isPlainObject(merged) || !Array.isArray(merged.items))
        return [];
    const frames = [];
    for (const row of merged.items) {
        if (!isPlainObject(row) || typeof row.sessionId !== 'string' || row.sessionId === '')
            continue;
        frames.push({ type: 'emit', event: 'api-session/added', args: [row] });
    }
    return frames;
}
export function localWorkspaceLists(frame, current) {
    if (!isPlainObject(frame))
        return current;
    if (frame.type === 'baseline') {
        const value = isPlainObject(frame.value) ? frame.value : {};
        return {
            orderIds: idList(value.items),
            archivedIds: stringList(value.archivedSessionIds),
            pinnedIds: stringList(value.pinnedSessionIds),
        };
    }
    if (frame.type === 'order')
        return { ...current, orderIds: stringList(frame.workspaceIds) };
    if (frame.type === 'archived')
        return { ...current, archivedIds: stringList(frame.archivedSessionIds) };
    if (frame.type === 'pinned')
        return { ...current, pinnedIds: stringList(frame.pinnedSessionIds) };
    return current;
}
export function composeMergedWorkspaceFrames(local, remotes) {
    const remoteOrderIds = [];
    const archived = [];
    const seenArchived = new Set();
    const addArchived = (ids) => {
        for (const id of ids) {
            if (seenArchived.has(id))
                continue;
            seenArchived.add(id);
            archived.push(id);
        }
    };
    addArchived(local.archivedIds);
    const pinnedIds = [...local.pinnedIds];
    const workspaces = [];
    for (const remote of remotes) {
        remoteOrderIds.push(...remote.orderIds);
        addArchived(remote.archivedIds);
        pinnedIds.push(...remote.pinnedIds);
        workspaces.push(...remote.workspaces);
    }
    return {
        order: { type: 'order', workspaceIds: [...remoteOrderIds, ...local.orderIds] },
        archived: { type: 'archived', archivedSessionIds: archived },
        pinned: { type: 'pinned', pinnedSessionIds: pinnedIds },
        workspaces,
    };
}
export function mergeSessionSearch(localResult, remoteResult, serverId) {
    if (!isPlainObject(localResult) || !Array.isArray(localResult.items))
        return localResult;
    if (!isPlainObject(remoteResult) || !Array.isArray(remoteResult.items))
        return localResult;
    const remoteItems = [];
    for (const item of remoteResult.items) {
        if (!isPlainObject(item) || typeof item.sessionId !== 'string' || item.sessionId === '')
            continue;
        remoteItems.push({ ...item, sessionId: toVirtual(serverId, item.sessionId) });
    }
    const hasMore = Boolean(localResult.hasMore) || Boolean(remoteResult.hasMore);
    if (remoteItems.length === 0 && hasMore === Boolean(localResult.hasMore))
        return localResult;
    return { ...localResult, items: [...localResult.items, ...remoteItems], hasMore };
}
const BUILTIN_PRESET_NAMES = {
    zh: {
        standard: '标准模式',
        ptc: 'PTC 模式',
        minimal: '极简模式',
        cordis: '创造模式',
    },
    en: {
        standard: 'Standard mode',
        ptc: 'PTC mode',
        minimal: 'Minimal mode',
        cordis: 'Creator mode',
    },
};
export function resolveRemotePresetName(presetId, rawName, serverName, lang = 'zh') {
    const resolvedLang = lang === 'en' ? 'en' : 'zh';
    const base = typeof rawName === 'string' && rawName.trim() !== ''
        ? rawName
        : (BUILTIN_PRESET_NAMES[resolvedLang][presetId] ?? presetId);
    return `[${serverName}] ${base}`;
}
export function mergeAgentPresetRosters(localResult, remoteResult, identity, lang = 'zh') {
    if (!isPlainObject(localResult) || !Array.isArray(localResult.presets))
        return localResult;
    if (!isPlainObject(remoteResult) || !Array.isArray(remoteResult.presets))
        return localResult;
    const remotePresets = [];
    for (const item of remoteResult.presets) {
        if (!isPlainObject(item) || typeof item.id !== 'string' || item.id === '')
            continue;
        remotePresets.push({
            ...item,
            id: toVirtual(identity.serverId, item.id),
            name: resolveRemotePresetName(item.id, item.name, identity.serverName, lang),
            isDefault: false,
        });
    }
    if (remotePresets.length === 0)
        return localResult;
    return { ...localResult, presets: [...localResult.presets, ...remotePresets] };
}
/**
 * Merge local and remote `sessionStatus/follow` frames into a single stream
 * compatible with DSH's `RemoteSnapshotStream` (where every `baseline` replaces
 * the full table and `changed` upserts one record). Remote baselines never
 * travel raw so local or other servers' reading state is never wiped; they fold
 * in as virtualized `changed` frames once `localSeen` is established, or emit a
 * composed `baseline` when a server shrinks or disconnects.
 */
export function createSessionStatusMerger() {
    let localSeen = false;
    const localRecords = new Map();
    const remoteRecords = new Map();
    const isValidRecord = (raw) => isPlainObject(raw) && typeof raw.sessionId === 'string' && raw.sessionId !== '';
    const allRemoteVirtualItems = () => {
        const out = [];
        for (const serverMap of remoteRecords.values()) {
            for (const item of serverMap.values())
                out.push(item);
        }
        return out;
    };
    const composedBaseline = () => ({
        type: 'baseline',
        items: [...localRecords.values(), ...allRemoteVirtualItems()],
    });
    const removeServer = (serverId) => {
        const removed = remoteRecords.delete(serverId);
        if (!removed || !localSeen)
            return [];
        return [composedBaseline()];
    };
    return {
        onLocal(frame) {
            if (!isPlainObject(frame))
                return [];
            if (frame.type === 'baseline') {
                if (!Array.isArray(frame.items))
                    return [];
                localSeen = true;
                localRecords.clear();
                for (const item of frame.items) {
                    if (isValidRecord(item))
                        localRecords.set(item.sessionId, item);
                }
                return [composedBaseline()];
            }
            if (frame.type === 'changed') {
                if (!isValidRecord(frame.state))
                    return [];
                localRecords.set(frame.state.sessionId, frame.state);
                if (!localSeen)
                    return [];
                return [{ type: 'changed', state: frame.state }];
            }
            return [];
        },
        onRemote(serverId, frame) {
            if (!isPlainObject(frame))
                return [];
            if (frame.type === 'baseline') {
                if (!Array.isArray(frame.items))
                    return [];
                const prev = remoteRecords.get(serverId);
                const next = new Map();
                for (const item of frame.items) {
                    if (!isValidRecord(item))
                        continue;
                    const virtualId = toVirtual(serverId, item.sessionId);
                    next.set(virtualId, { ...item, sessionId: virtualId });
                }
                let pruned = false;
                if (prev !== undefined) {
                    for (const virtualId of prev.keys()) {
                        if (!next.has(virtualId)) {
                            pruned = true;
                            break;
                        }
                    }
                }
                if (next.size === 0)
                    remoteRecords.delete(serverId);
                else
                    remoteRecords.set(serverId, next);
                if (!localSeen)
                    return [];
                if (pruned)
                    return [composedBaseline()];
                return [...next.values()].map((state) => ({ type: 'changed', state }));
            }
            if (frame.type === 'changed') {
                if (!isValidRecord(frame.state))
                    return [];
                let serverMap = remoteRecords.get(serverId);
                if (serverMap === undefined) {
                    serverMap = new Map();
                    remoteRecords.set(serverId, serverMap);
                }
                const virtualId = toVirtual(serverId, frame.state.sessionId);
                const virtualState = { ...frame.state, sessionId: virtualId };
                serverMap.set(virtualId, virtualState);
                if (!localSeen)
                    return [];
                return [{ type: 'changed', state: virtualState }];
            }
            return [];
        },
        removeServer,
        onRemoteGone: removeServer,
    };
}
//# sourceMappingURL=merge-streams.js.map