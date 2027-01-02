import { encodeServerIdZeroWidth, fromVirtual, isVirtual, toVirtual } from './virtual-id.js'
import { isPlainObject } from './plain-object.js'

export interface MergerIdentity {
  serverId: string
  serverName: string
}

export type MergerAnnotation = 'none' | 'offline' | 'revoked' | 'unpaired' | 'mismatch'
export type MergerLang = 'zh' | 'en'

const ANNOTATION_SUFFIX_BY_LANG: Record<MergerLang, Record<Exclude<MergerAnnotation, 'none'>, string>> = {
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
}

function resolveMergerLang(lang: MergerLang | (() => MergerLang) | undefined): MergerLang {
  const value = typeof lang === 'function' ? lang() : lang
  return value === 'en' ? 'en' : 'zh'
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids: string[] = []
  for (const item of value) {
    if (isPlainObject(item) && typeof item.workspaceId === 'string') ids.push(item.workspaceId)
    else if (typeof item === 'string') ids.push(item)
  }
  return ids
}

export function parseWorkspaceEpoch(id: string): number {
  const match = /^#(\d+)~/.exec(id)
  if (match === null) return 0
  const parsed = Number(match[1])
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
}

export function virtualizeWorkspace(
  record: Record<string, unknown>,
  identity: MergerIdentity,
  annotation: MergerAnnotation,
  lang: MergerLang = 'zh',
  workspaceEpoch = 0,
): Record<string, unknown> {
  const virtualize = (id: string): string => toVirtual(identity.serverId, id)
  const virtualizeWs = (id: string): string => toVirtual(identity.serverId, workspaceEpoch > 0 ? `#${workspaceEpoch}~${id}` : id)
  const out: Record<string, unknown> = { ...record }
  if (typeof record.workspaceId === 'string') out.workspaceId = virtualizeWs(record.workspaceId)
  if (typeof record.defaultEnvironmentId === 'string' && record.defaultEnvironmentId !== '') {
    out.defaultEnvironmentId = virtualizeWs(record.defaultEnvironmentId)
  }
  if (typeof record.title === 'string') {
    const suffix = annotation === 'none' ? '' : ANNOTATION_SUFFIX_BY_LANG[lang][annotation]
    out.title = `${identity.serverName} · ${record.title}${suffix}`
  }
  if (Array.isArray(record.sessionIds)) {
    out.sessionIds = record.sessionIds.map((id) => (typeof id === 'string' ? virtualize(id) : id))
  }
  return out
}

export interface WorkspaceMergerOptions extends MergerIdentity {
  /** Monotonic re-mount epoch (`0` on first mount, incremented each time the
   * same serverId's slot emitted `remove` frames) so re-mounted virtual
   * workspaceIds bypass DSH `ClientWorkspaceModel`'s page-lifetime `removedIds`
   * blacklist without requiring a page reload. */
  workspaceEpoch?: number
  removedWorkspaceEpochs?: Map<string, number>
  removedEnvironmentEpochs?: Map<string, number>
  onDiagnostic?: (message: string) => void
  now?: () => number
  lang?: MergerLang | (() => MergerLang) | undefined
  onKnownSessions?: (ids: ReadonlySet<string>) => void
  onWorkspaceRemoved?: (rawWorkspaceId: string, rawSessionIds: readonly string[]) => readonly string[] | void
}

export interface WorkspaceMergerParts {
  local: { orderIds: string[]; archivedIds: string[]; pinnedIds: string[] }
  remote: {
    orderIds: string[]
    archivedIds: string[]
    pinnedIds: string[]
    workspaces: Record<string, unknown>[]
    environments?: Record<string, unknown>[]
  }
}

export interface WorkspaceMerger {
  readonly serverId: string
  readonly serverName: string
  onLocal(frame: unknown): unknown[]
  onRemote(frame: unknown): unknown[]
  /** The remote stream died or the relay went offline (the same server is
   * expected back): emits NOTHING and keeps the shown state — the UI keeps
   * the last projection visible across carrier loss, and a `remove` here
   * would blacklist the virtual ids against revival. */
  onRemoteDown(): unknown[]
  /** The remote side is gone FOR GOOD under THIS identity: a serverId
   * change. (Since T23b2-fix3 an `unpaired` / `revoked` relay is NOT this
   * case — the same serverId comes back on re-pair, so the caller uses
   * {@link onRemoteDown} there.) Removes everything shown from the remote
   * side, resets the remote state. Idempotent — a second call with no
   * remote state returns []. */
  onRemoteGone(): unknown[]
  /** Permanently remove deleted remote sessions (distinct from temporary
   * unsharing): clears `sessionHome`, tombstones, workspace member arrays,
   * archived/pinned lists, and inventory, and blocks stale remote frames from
   * re-adding the deleted IDs. */
  onSessionsDeleted(rawSessionIds: readonly string[]): unknown[]
  onServerRenamed(): unknown[]
  setStatus(annotation: MergerAnnotation): void
  /** Re-upsert every SHOWN workspace under the CURRENT annotation: the whole
   * update when the relay's serving status changed without any remote frame
   * (offline, revoked, unpaired, version mismatch). [] while nothing is
   * shown (no local baseline yet, or no remote state). */
  onStatusChanged(): unknown[]
  /** Record the session id the UI currently has OPEN (T58) — the raw id as
   * the UI knows it (a virtual id for a remote session, a local id
   * otherwise); `undefined` means a READABLE signal says no session is
   * open. An UNREADABLE signal is expressed by not calling this at all —
   * the merger then keeps every tombstone (the conservative fallback).
   * Returns the frames that apply the resulting hide transitions ([] when
   * nothing changed). */
  setCurrentSession(sessionId: string | undefined): unknown[]
  /** Whether some closed-remote session is being kept visible — it is the
   * current session (waiting for the user to navigate away), or the current
   * session was never readable (conservative fallback). While true the
   * caller should keep polling {@link setCurrentSession} at ≥1s intervals. */
  readonly hasPendingHide: boolean
  currentVirtualWorkspaceId(rawWorkspaceId: string): string
  retarget(identity: MergerIdentity): void
  parts(): WorkspaceMergerParts
}

/**
 * The workspace/follow merger. Remote state is a Map keyed by the ORIGINAL
 * workspace id whose INSERTION ORDER tracks the remote order (baseline sets
 * it, upsert appends new keys, order frames reorder it) — that sequence is
 * what gets prepended to every local baseline/order that passes through.
 */
export function createWorkspaceMerger(options: WorkspaceMergerOptions): WorkspaceMerger {
  const onDiagnostic = options.onDiagnostic
  const onKnownSessions = options.onKnownSessions
  let identity: MergerIdentity = { serverId: options.serverId, serverName: options.serverName }

  let localSeen = false
  let localSupportsEnvironments = false
  let localOrder: string[] = []
  let localArchived: string[] = []
  let localPinned: string[] = []

  let remote = new Map<string, Record<string, unknown>>()
  let remoteEnvironments = new Map<string, Record<string, unknown>>()
  const shownEnvironments = new Map<string, string>()
  let remoteArchived: string[] = []
  let remotePinned: string[] = []
  let sessionHome = new Map<string, string>()
  const shown = new Map<string, string>()
  const shownDefaultEnvironmentIds = new Map<string, string>()
  let removedWorkspaceEpochs = options.removedWorkspaceEpochs ?? new Map<string, number>()
  let removedEnvironmentEpochs = options.removedEnvironmentEpochs ?? new Map<string, number>()
  let currentRaw: string | undefined = undefined
  let currentReadable = false
  const hiddenSessions = new Set<string>()
  const deletedSessions = new Set<string>()
  // T65: when each tombstone was CREATED (the moment a close frame dropped a
  // live id), for the hide grace below. Entries die with the tombstone: a
  // re-carried id leaves, a forgotten workspace takes its ids, the identity
  // end clears the rest.
  const closedAt = new Map<string, number>()
  let annotation: MergerAnnotation = 'none'
  const now = options.now ?? Date.now
  const workspaceEpoch = typeof options.workspaceEpoch === 'number' && Number.isInteger(options.workspaceEpoch) && options.workspaceEpoch > 0
    ? options.workspaceEpoch
    : 0

  const virtualize = (id: string): string => toVirtual(identity.serverId, id)
  const epochOf = (id: string): number => Math.max(workspaceEpoch, removedWorkspaceEpochs.get(id) ?? 0)
  const envEpochOf = (id: string): number => Math.max(workspaceEpoch, removedEnvironmentEpochs.get(id) ?? 0)
  const virtualizeWorkspaceId = (id: string): string => {
    const shownId = shown.get(id)
    if (shownId !== undefined) return shownId
    const epoch = epochOf(id)
    return toVirtual(identity.serverId, epoch > 0 ? `#${epoch}~${id}` : id)
  }
  const virtualizeEnvironmentId = (id: string): string => {
    const shownId = shownEnvironments.get(id)
    if (shownId !== undefined) return shownId
    const epoch = envEpochOf(id)
    return toVirtual(identity.serverId, epoch > 0 ? `#${epoch}~${id}` : id)
  }
  const emitRemove = (id: string): Record<string, unknown> | undefined => {
    const emitted = shown.get(id)
    if (emitted === undefined) return undefined
    shown.delete(id)
    shownDefaultEnvironmentIds.delete(id)
    const parts = fromVirtual(emitted)
    const emittedEpoch = parts !== undefined ? parseWorkspaceEpoch(parts.id) : epochOf(id)
    removedWorkspaceEpochs.set(id, Math.max(removedWorkspaceEpochs.get(id) ?? 0, emittedEpoch + 1))
    return { type: 'remove', workspaceId: emitted }
  }
  const remoteIds = (): string[] => {
    const ids: string[] = []
    for (const id of remote.keys()) {
      const emitted = shown.get(id)
      if (emitted !== undefined) ids.push(emitted)
    }
    return ids
  }
  const remoteArchivedVirtual = (): string[] => remoteArchived.map(virtualize)
  const remotePinnedVirtual = (): string[] => remotePinned.map(virtualize)

  function learnSessions(record: Record<string, unknown>, workspaceId: string): boolean {
    if (!Array.isArray(record.sessionIds)) return false
    let learned = false
    for (const id of record.sessionIds) {
      if (typeof id === 'string' && !deletedSessions.has(id)) {
        sessionHome.set(id, workspaceId)
        learned = true
      }
    }
    return learned
  }

  function stripDeletedSessions(record: Record<string, unknown>): Record<string, unknown> {
    if (deletedSessions.size === 0 || !Array.isArray(record.sessionIds)) return { ...record }
    return {
      ...record,
      sessionIds: stringList(record.sessionIds).filter((sid) => !deletedSessions.has(sid)),
    }
  }

  /** Forget only sessions whose last home disappeared. A session that
   * moved to another workspace in the same baseline survives. */
  function forgetWorkspaces(removed: ReadonlySet<string>): boolean {
    if (removed.size === 0) return false
    let forgot = false
    for (const [id, home] of sessionHome) {
      if (removed.has(home)) {
        sessionHome.delete(id)
        closedAt.delete(id)
        forgot = true
      }
    }
    return forgot
  }

  function reportKnownSessions(): void {
    onKnownSessions?.(new Set(sessionHome.keys()))
  }

  /** T65: stamp the ids that JUST left a workspace's live list (their
   * tombstones were created by this frame) and clear the ones that came
   * back. The grace window is judged from these stamps. */
  function noteClosedTransitions(prevRecord: Record<string, unknown> | undefined, nextRecord: Record<string, unknown>): void {
    const prevLive = prevRecord === undefined ? [] : stringList(prevRecord.sessionIds)
    const nextLive = new Set(stringList(nextRecord.sessionIds))
    const stamp = now()
    for (const id of prevLive) {
      if (!nextLive.has(id)) closedAt.set(id, stamp)
    }
    for (const id of nextLive) {
      closedAt.delete(id)
    }
  }

  function currentOriginal(): string | undefined {
    if (currentRaw === undefined) return undefined
    const parts = fromVirtual(currentRaw)
    return parts !== undefined && parts.serverId === identity.serverId ? parts.id : undefined
  }

  const TOMBSTONE_HIDE_GRACE_MS = 2_000

  /** T58: whether the tombstone of `id` is HIDDEN (moved into the merged
   * archived set) rather than kept visible in its group. Only an actually
   * readable current-session signal hides anything: before the first
   * {@link WorkspaceMerger.setCurrentSession} call, every tombstone stays
   * (the conservative fallback) — and a JUST-created tombstone stays for
   * the grace regardless (T65). */
  function hideTombstone(id: string): boolean {
    if (!currentReadable) return false
    const closed = closedAt.get(id)
    if (closed !== undefined && now() - closed < TOMBSTONE_HIDE_GRACE_MS) return false
    return currentOriginal() !== id
  }

  /** Whether the relay status is an unpair or token revocation — while in
   * either state, every known remote session is archived/hidden (except the
   * currently open session when current session is readable, so its open page
   * is not kicked home by `clearArchivedCurrent`). Reconnecting (`none`) or
   * re-sharing automatically reveals them again. */
  function isPairingDisconnected(): boolean {
    return annotation === 'unpaired' || annotation === 'revoked'
  }

  // Count an id as live only in its current home, even if another workspace
  // still carries an older copy. Keep sessionHome iteration order for hiding.
  function liveSessionIds(): Set<string> {
    const live = new Set<string>()
    for (const [home, record] of remote) {
      for (const id of stringList(record.sessionIds)) {
        if (sessionHome.get(id) === home) live.add(id)
      }
    }
    return live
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
  function syncHiddenSessions(): { hidden: string[]; revealed: string[] } {
    const hidden: string[] = []
    const revealed: string[] = []
    const disconnected = isPairingDisconnected()
    const current = currentOriginal()
    const live = disconnected ? undefined : liveSessionIds()
    for (const [id, home] of sessionHome) {
      if (!remote.has(home)) continue
      if (disconnected) {
        if (currentReadable && current !== id) {
          if (!hiddenSessions.has(id)) {
            hiddenSessions.add(id)
            hidden.push(id)
          }
        } else if (hiddenSessions.delete(id)) {
          revealed.push(id)
        }
        continue
      }
      if (live?.has(id)) {
        if (hiddenSessions.delete(id)) revealed.push(id)
        continue
      }
      if (hideTombstone(id)) {
        if (!hiddenSessions.has(id)) {
          hiddenSessions.add(id)
          hidden.push(id)
        }
      } else if (hiddenSessions.delete(id)) {
        revealed.push(id)
      }
    }
    return { hidden, revealed }
  }

  /** One workspace record as the UI should see it: virtualized, PLUS the
   * tombstones — ids whose last home is this workspace but that the server's
   * record no longer carries — appended at the end of `sessionIds`
   * (CP4-client-fix2). Liveness is judged against the record's ORIGINAL
   * sessionIds (the registry stores originals; the forwarded copy is
   * virtualized). Since T65 a HIDDEN tombstone rides the group too: the
   * session stays in its group so the host's「显示已归档」filter can show it
   * in place — hiding is purely the archived set. */
  function forwardWorkspace(record: Record<string, unknown>): Record<string, unknown> {
    const out = virtualizeWorkspace(record, identity, annotation, resolveMergerLang(options.lang), workspaceEpoch)
    const workspaceId = typeof record.workspaceId === 'string' ? record.workspaceId : undefined
    if (workspaceId !== undefined) out.workspaceId = virtualizeWorkspaceId(workspaceId)
    if (typeof record.defaultEnvironmentId === 'string' && record.defaultEnvironmentId !== '') {
      out.defaultEnvironmentId = virtualizeEnvironmentId(record.defaultEnvironmentId)
    }
    if (workspaceId === undefined || !Array.isArray(out.sessionIds)) return out
    const live = new Set(stringList(record.sessionIds))
    for (const [id, home] of sessionHome) {
      if (home === workspaceId && !live.has(id)) out.sessionIds.push(virtualize(id))
    }
    return out
  }
  /** Forwarded workspace record when the UI may see this workspace, else
   * undefined. Connected servers forward all workspaces (including empty or
   * hidden-only groups so remote workspaces are selectable everywhere, e.g.
   * in the New Session workspace picker), and forwarding a group marks it in
   * {@link shown} for `remove` safety. Only call on paths that actually emit
   * (after the local baseline has passed). Never-shown groups arriving while
   * unpaired/revoked are held back until pairing is restored. */
  function recordShownDefaultEnv(wsId: string, forwarded: Record<string, unknown>): void {
    if (typeof forwarded.defaultEnvironmentId === 'string' && forwarded.defaultEnvironmentId !== '') {
      shownDefaultEnvironmentIds.set(wsId, forwarded.defaultEnvironmentId)
    } else {
      shownDefaultEnvironmentIds.delete(wsId)
    }
  }
  function forwardVisible(record: Record<string, unknown>): Record<string, unknown> | undefined {
    const id = typeof record.workspaceId === 'string' ? record.workspaceId : undefined
    if (id !== undefined && shown.has(id)) {
      const out = forwardWorkspace(record)
      recordShownDefaultEnv(id, out)
      return out
    }
    if (isPairingDisconnected()) return undefined
    const out = forwardWorkspace(record)
    if (id !== undefined && typeof out.workspaceId === 'string') {
      shown.set(id, out.workspaceId)
      recordShownDefaultEnv(id, out)
    }
    return out
  }
  function upsertsForReappearedEnvironment(rawEnvId: string): unknown[] {
    const nextVirtualEnvId = shownEnvironments.get(rawEnvId)
    if (nextVirtualEnvId === undefined) return []
    const out: unknown[] = []
    for (const [wsId, record] of remote) {
      if (!shown.has(wsId)) continue
      if (record.defaultEnvironmentId !== rawEnvId) continue
      if (shownDefaultEnvironmentIds.get(wsId) === nextVirtualEnvId) continue
      const forwarded = forwardVisible(record)
      if (forwarded !== undefined) out.push({ type: 'upsert', workspace: forwarded })
    }
    return out
  }
  const virtualWorkspaces = (): Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = []
    for (const record of remote.values()) {
      const forwarded = forwardVisible(record)
      if (forwarded !== undefined) out.push(forwarded)
    }
    return out
  }
  function virtualizeEnvironmentRecord(record: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...record }
    if (typeof record.environmentId === 'string' && record.environmentId !== '') {
      out.environmentId = virtualizeEnvironmentId(record.environmentId)
    }
    return out
  }
  function forwardEnvironment(rawId: string, record: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!shownEnvironments.has(rawId) && isPairingDisconnected()) return undefined
    const out = virtualizeEnvironmentRecord(record)
    const emittedId = typeof out.environmentId === 'string' ? out.environmentId : virtualizeEnvironmentId(rawId)
    shownEnvironments.set(rawId, emittedId)
    return out
  }
  const virtualEnvironments = (): Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = []
    for (const [rawId, record] of remoteEnvironments) {
      const forwarded = forwardEnvironment(rawId, record)
      if (forwarded !== undefined) out.push(forwarded)
    }
    return out
  }
  const emitEnvironmentRemove = (rawId: string): Record<string, unknown> | undefined => {
    const emitted = shownEnvironments.get(rawId)
    if (emitted === undefined) return undefined
    shownEnvironments.delete(rawId)
    const parts = fromVirtual(emitted)
    const emittedEpoch = parts !== undefined ? parseWorkspaceEpoch(parts.id) : envEpochOf(rawId)
    removedEnvironmentEpochs.set(rawId, Math.max(removedEnvironmentEpochs.get(rawId) ?? 0, emittedEpoch + 1))
    return { type: 'environmentRemoved', environmentId: emitted }
  }
  const upsertFrames = (): unknown[] => virtualWorkspaces().map((workspace) => ({ type: 'upsert', workspace }))
  const mergedOrderFrame = (): unknown => ({ type: 'order', workspaceIds: [...remoteIds(), ...localOrder] })
  /** The merged archived set: local, then remote-archived, then the T58
   * hidden closed-remote sessions, deduplicated in that order. Closed
   * sessions that are NOT hidden keep their group slot as tombstones
   * (CP4-client-fix2), and the RT navigation guard keys on exactly this
   * list — which is why the CURRENT session never enters it. */
  function mergedArchivedIds(): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    const add = (ids: string[]): void => {
      for (const id of ids) {
        if (seen.has(id)) continue
        seen.add(id)
        out.push(id)
      }
    }
    add(localArchived)
    add(remoteArchivedVirtual())
    add([...hiddenSessions].map(virtualize))
    return out
  }
  const mergedArchivedFrame = (): unknown => ({ type: 'archived', archivedSessionIds: mergedArchivedIds() })
  const mergedPinnedFrame = (): unknown => ({
    type: 'pinned',
    pinnedSessionIds: [...localPinned, ...remotePinnedVirtual()],
  })

  function observeLocal(frame: Record<string, unknown>): void {
    if (frame.type === 'baseline' || frame.type === 'replace') {
      const value = isPlainObject(frame.value) ? frame.value : {}
      localOrder = idList(value.items)
      localArchived = stringList(value.archivedSessionIds)
      localPinned = stringList(value.pinnedSessionIds)
      localSupportsEnvironments = Array.isArray(value.environments)
      localSeen = true
      return
    }
    if (frame.type === 'environment' || frame.type === 'environmentRemoved') {
      localSupportsEnvironments = true
      return
    }
    if (frame.type === 'order') {
      localOrder = stringList(frame.workspaceIds)
      return
    }
    if (frame.type === 'archived') {
      localArchived = stringList(frame.archivedSessionIds)
      return
    }
    if (frame.type === 'pinned') {
      localPinned = stringList(frame.pinnedSessionIds)
    }
  }

  function drop(message: string): void {
    onDiagnostic?.(message)
  }

  return {
    get serverId(): string {
      return identity.serverId
    },
    get serverName(): string {
      return identity.serverName
    },

    retarget(next: MergerIdentity): void {
      if (next.serverId !== identity.serverId) {
        removedWorkspaceEpochs = new Map()
        removedEnvironmentEpochs = new Map()
        deletedSessions.clear()
      }
      identity = { serverId: next.serverId, serverName: next.serverName }
    },

    parts(): WorkspaceMergerParts {
      const environments = localSupportsEnvironments
        ? [...remoteEnvironments.entries()]
            .filter(([rawId]) => shownEnvironments.has(rawId))
            .map(([, record]) => virtualizeEnvironmentRecord(record))
        : []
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
          ...(environments.length > 0 ? { environments } : {}),
        },
      }
    },

    onLocal(frame: unknown): unknown[] {
      if (!isPlainObject(frame)) return [frame]
      observeLocal(frame)
      if (frame.type === 'baseline' || frame.type === 'replace') {
        syncHiddenSessions()
        const shownWorkspaces = virtualWorkspaces()
        const shownEnvs = localSupportsEnvironments ? virtualEnvironments() : []
        if (
          shownWorkspaces.length === 0 &&
          shownEnvs.length === 0 &&
          remoteArchived.length === 0 &&
          remotePinned.length === 0 &&
          sessionHome.size === 0 &&
          hiddenSessions.size === 0
        ) {
          return [frame]
        }
        const value = isPlainObject(frame.value) ? frame.value : {}
        const items = Array.isArray(value.items) ? value.items : []
        const localEnvs = Array.isArray(value.environments) ? value.environments : undefined
        return [
          {
            ...frame,
            value: {
              ...value,
              items: [...shownWorkspaces, ...items],
              ...(localSupportsEnvironments
                ? { environments: [...shownEnvs, ...(localEnvs ?? [])] }
                : {}),
              archivedSessionIds: mergedArchivedIds(),
              pinnedSessionIds: [...localPinned, ...remotePinnedVirtual()],
            },
          },
          ...upsertFrames(),
        ]
      }
      if (frame.type === 'order') {
        if (remote.size === 0) return [frame]
        return [mergedOrderFrame()]
      }
      if (frame.type === 'archived') {
        if (remoteArchived.length === 0 && hiddenSessions.size === 0) return [frame]
        return [mergedArchivedFrame()]
      }
      if (frame.type === 'pinned') {
        if (remotePinned.length === 0) return [frame]
        return [mergedPinnedFrame()]
      }
      return [frame]
    },

    onRemote(frame: unknown): unknown[] {
      if (!isPlainObject(frame)) {
        drop('dropped a non-object workspace/follow frame from the relay')
        return []
      }
      switch (frame.type) {
        case 'baseline':
        case 'replace': {
          const value = isPlainObject(frame.value) ? frame.value : undefined
          if (value === undefined || !Array.isArray(value.items)) {
            drop('dropped a workspace/follow baseline without a value.items array')
            return []
          }
          const next = new Map<string, Record<string, unknown>>()
          for (const item of value.items) {
            if (isPlainObject(item) && typeof item.workspaceId === 'string') {
              next.set(item.workspaceId, stripDeletedSessions(item))
            }
          }
          const nextEnvironments = new Map<string, Record<string, unknown>>()
          if (Array.isArray(value.environments)) {
            for (const env of value.environments) {
              if (isPlainObject(env) && typeof env.environmentId === 'string' && env.environmentId !== '') {
                nextEnvironments.set(env.environmentId, { ...env })
              }
            }
          }
          const nextArchived = stringList(value.archivedSessionIds)
          const nextPinned = stringList(value.pinnedSessionIds)
          // Report the final inventory once, after both moves and removals.
          let learned = false
          for (const [id, record] of next) {
            if (learnSessions(record, id)) learned = true
          }
          const removedIds = new Set([...remote.keys()].filter((id) => !next.has(id)))
          const removedEnvKeys = [...remoteEnvironments.keys()].filter((key) => !nextEnvironments.has(key))
          const droppedOrphansByWorkspace = new Map<string, string[]>()
          const allDroppedOrphans = new Set<string>()
          if (removedIds.size > 0) {
            const buckets = new Map<string, Set<string>>()
            for (const droppedId of removedIds) buckets.set(droppedId, new Set<string>())
            for (const [sid, home] of sessionHome) {
              const bucket = buckets.get(home)
              if (bucket !== undefined) bucket.add(sid)
            }
            for (const droppedId of removedIds) {
              const prevRecord = remote.get(droppedId)
              const bucket = buckets.get(droppedId)!
              for (const sid of stringList(prevRecord?.sessionIds)) {
                const home = sessionHome.get(sid)
                if (home === undefined || home === droppedId) bucket.add(sid)
              }
            }
            for (const [droppedId, bucket] of buckets) {
              const list = [...bucket]
              droppedOrphansByWorkspace.set(droppedId, list)
              for (const sid of list) allDroppedOrphans.add(sid)
            }
          }
          for (const [droppedId, orphans] of droppedOrphansByWorkspace) {
            const expanded = options.onWorkspaceRemoved?.(droppedId, orphans)
            if (Array.isArray(expanded)) {
              for (const sid of expanded) allDroppedOrphans.add(sid)
            }
          }
          let forgot = forgetWorkspaces(removedIds)
          for (const sid of allDroppedOrphans) {
            if (sessionHome.delete(sid)) forgot = true
            closedAt.delete(sid)
            hiddenSessions.delete(sid)
          }
          if (learned || forgot) reportKnownSessions()
          const filteredArchived = nextArchived.filter(
            (sid) => !allDroppedOrphans.has(sid) && !deletedSessions.has(sid),
          )
          const filteredPinned = nextPinned.filter(
            (sid) => !allDroppedOrphans.has(sid) && !deletedSessions.has(sid),
          )
          // Never a second baseline: the UI has either seen local data (which
          // it must keep) or nothing (cache only).
          if (!localSeen) {
            remote = next
            remoteEnvironments = nextEnvironments
            remoteArchived = filteredArchived
            remotePinned = filteredPinned
            return []
          }
          const out: unknown[] = []
          const prev = remote
          remote = next
          remoteEnvironments = nextEnvironments
          remoteArchived = filteredArchived
          remotePinned = filteredPinned
          for (const [id, record] of next) noteClosedTransitions(prev.get(id), record)
          syncHiddenSessions()
          for (const [, record] of next) {
            const forwarded = forwardVisible(record)
            if (forwarded !== undefined) out.push({ type: 'upsert', workspace: forwarded })
          }
          for (const id of removedIds) {
            const removed = emitRemove(id)
            if (removed !== undefined) out.push(removed)
          }
          if (localSupportsEnvironments) {
            for (const [rawId, record] of nextEnvironments) {
              const forwardedEnv = forwardEnvironment(rawId, record)
              if (forwardedEnv !== undefined) out.push({ type: 'environment', environment: forwardedEnv })
            }
            for (const rawId of removedEnvKeys) {
              const removedEnv = emitEnvironmentRemove(rawId)
              if (removedEnv !== undefined) out.push(removedEnv)
            }
          }
          out.push(mergedOrderFrame(), mergedArchivedFrame(), mergedPinnedFrame())
          return out
        }
        case 'upsert': {
          if (!isPlainObject(frame.workspace) || typeof frame.workspace.workspaceId !== 'string') {
            drop('dropped a workspace upsert without a workspaceId')
            return []
          }
          const workspace: Record<string, unknown> = stripDeletedSessions(frame.workspace)
          const id = workspace.workspaceId as string
          const prevRecord = remote.get(id)
          remote.set(id, workspace)
          if (learnSessions(workspace, id)) reportKnownSessions()
          noteClosedTransitions(prevRecord, workspace)
          if (!localSeen) return []
          const changed = syncHiddenSessions()
          const wasShown = shown.has(id)
          const forwarded = forwardVisible(workspace)
          const out: unknown[] = []
          if (forwarded !== undefined) {
            out.push({ type: 'upsert', workspace: forwarded })
            if (!wasShown) out.push(mergedOrderFrame())
          }
          if (changed.hidden.length > 0 || changed.revealed.length > 0) out.push(mergedArchivedFrame())
          return out
        }
        case 'remove': {
          const id = typeof frame.workspaceId === 'string' ? frame.workspaceId : undefined
          if (id === undefined) {
            drop('dropped a workspace remove without a workspaceId')
            return []
          }
          const removed = remote.get(id)
          if (removed === undefined) return []
          const removedSessionSet = new Set<string>()
          for (const [sid, home] of sessionHome) {
            if (home === id) removedSessionSet.add(sid)
          }
          for (const sid of stringList(removed.sessionIds)) {
            const home = sessionHome.get(sid)
            if (home === undefined || home === id) removedSessionSet.add(sid)
          }
          remote.delete(id)
          // Preserve any session currently owned by another remaining workspace.
          for (const [otherId, otherRecord] of remote) {
            if (otherId === id) continue
            for (const sid of stringList(otherRecord.sessionIds)) {
              if (sessionHome.get(sid) === otherId) removedSessionSet.delete(sid)
            }
          }
          const removedRawSessionIds = [...removedSessionSet]
          const expanded = options.onWorkspaceRemoved?.(id, removedRawSessionIds)
          const effectiveRemovedSet = new Set<string>(removedSessionSet)
          if (Array.isArray(expanded)) {
            for (const sid of expanded) effectiveRemovedSet.add(sid)
          }
          let forgot = forgetWorkspaces(new Set([id]))
          for (const sid of effectiveRemovedSet) {
            if (sessionHome.delete(sid)) forgot = true
            closedAt.delete(sid)
          }
          if (forgot) reportKnownSessions()
          let archivedChanged = false
          let pinnedChanged = false
          if (effectiveRemovedSet.size > 0) {
            const nextArchived = remoteArchived.filter((sid) => !effectiveRemovedSet.has(sid))
            if (nextArchived.length !== remoteArchived.length) {
              remoteArchived = nextArchived
              archivedChanged = true
            }
            const nextPinned = remotePinned.filter((sid) => !effectiveRemovedSet.has(sid))
            if (nextPinned.length !== remotePinned.length) {
              remotePinned = nextPinned
              pinnedChanged = true
            }
            for (const sid of effectiveRemovedSet) {
              if (hiddenSessions.delete(sid)) archivedChanged = true
            }
          }
          const hiddenSync = syncHiddenSessions()
          if (hiddenSync.hidden.length > 0 || hiddenSync.revealed.length > 0) archivedChanged = true
          if (!localSeen) return []
          // T56: a workspace the UI was never shown must not receive a
          // remove — the model would blacklist the id against any future
          // re-share of the same workspace id.
          const removedFrame = emitRemove(id)
          const out: unknown[] = []
          if (removedFrame !== undefined) {
            out.push(removedFrame, mergedOrderFrame())
          }
          if (archivedChanged) out.push(mergedArchivedFrame())
          if (pinnedChanged) out.push(mergedPinnedFrame())
          return out
        }
        case 'order': {
          if (!Array.isArray(frame.workspaceIds)) {
            drop('dropped a workspace order frame without a workspaceIds array')
            return []
          }
          // Same reorder rule as the server's own state (relay-filter.ts):
          // mentioned ids first in frame order, unmentioned ones keep their
          // relative order behind them — a partial reorder drops nothing.
          const reordered = new Map<string, Record<string, unknown>>()
          for (const id of frame.workspaceIds) {
            if (typeof id !== 'string') continue
            const workspace = remote.get(id)
            if (workspace !== undefined) reordered.set(id, workspace)
          }
          for (const [id, workspace] of remote) {
            if (!reordered.has(id)) reordered.set(id, workspace)
          }
          remote.clear()
          for (const [id, workspace] of reordered) remote.set(id, workspace)
          if (!localSeen) return []
          return [mergedOrderFrame()]
        }
        case 'archived':
          remoteArchived = stringList(frame.archivedSessionIds).filter((sid) => !deletedSessions.has(sid))
          if (!localSeen) return []
          return [mergedArchivedFrame()]
        case 'pinned':
          remotePinned = stringList(frame.pinnedSessionIds).filter((sid) => !deletedSessions.has(sid))
          if (!localSeen) return []
          return [mergedPinnedFrame()]
        case 'environment': {
          if (
            !isPlainObject(frame.environment) ||
            typeof frame.environment.environmentId !== 'string' ||
            frame.environment.environmentId === ''
          ) {
            drop('dropped a workspace environment frame without an environmentId')
            return []
          }
          const rawId = frame.environment.environmentId
          const storedRecord: Record<string, unknown> = { ...frame.environment }
          remoteEnvironments.set(rawId, storedRecord)
          if (!localSeen || !localSupportsEnvironments) return []
          const forwardedEnv = forwardEnvironment(rawId, storedRecord)
          if (forwardedEnv === undefined) return []
          return [{ ...frame, environment: forwardedEnv }, ...upsertsForReappearedEnvironment(rawId)]
        }
        case 'environmentRemoved': {
          const envId = typeof frame.environmentId === 'string' && frame.environmentId !== '' ? frame.environmentId : undefined
          if (envId === undefined) {
            drop('dropped a workspace environmentRemoved frame without an environmentId')
            return []
          }
          remoteEnvironments.delete(envId)
          if (!localSeen) return []
          if (!localSupportsEnvironments) {
            shownEnvironments.delete(envId)
            return []
          }
          const removedEnv = emitEnvironmentRemove(envId)
          return removedEnv !== undefined ? [removedEnv] : []
        }
        default:
          drop(`dropped a workspace/follow frame of unknown type ${String(frame.type)}`)
          return []
      }
    },

    onSessionsDeleted(rawSessionIds: readonly string[]): unknown[] {
      const removedSet = new Set<string>()
      for (const sid of rawSessionIds) {
        if (typeof sid === 'string' && sid !== '') removedSet.add(sid)
      }
      if (removedSet.size === 0) return []
      for (const sid of removedSet) deletedSessions.add(sid)

      const affectedWorkspaceIds = new Set<string>()
      let forgot = false
      for (const sid of removedSet) {
        const home = sessionHome.get(sid)
        if (home !== undefined) {
          affectedWorkspaceIds.add(home)
          sessionHome.delete(sid)
          forgot = true
        }
        closedAt.delete(sid)
      }
      for (const [wsId, record] of remote) {
        if (!Array.isArray(record.sessionIds)) continue
        const prevIds = stringList(record.sessionIds)
        const nextIds = prevIds.filter((sid) => !removedSet.has(sid))
        if (nextIds.length !== prevIds.length) {
          remote.set(wsId, { ...record, sessionIds: nextIds })
          affectedWorkspaceIds.add(wsId)
        }
      }
      if (forgot) reportKnownSessions()

      let archivedChanged = false
      let pinnedChanged = false
      const nextArchived = remoteArchived.filter((sid) => !removedSet.has(sid))
      if (nextArchived.length !== remoteArchived.length) {
        remoteArchived = nextArchived
        archivedChanged = true
      }
      const nextPinned = remotePinned.filter((sid) => !removedSet.has(sid))
      if (nextPinned.length !== remotePinned.length) {
        remotePinned = nextPinned
        pinnedChanged = true
      }
      for (const sid of removedSet) {
        if (hiddenSessions.delete(sid)) archivedChanged = true
      }
      const hiddenSync = syncHiddenSessions()
      if (hiddenSync.hidden.length > 0 || hiddenSync.revealed.length > 0) archivedChanged = true

      if (!localSeen) return []
      const out: unknown[] = []
      for (const wsId of affectedWorkspaceIds) {
        const record = remote.get(wsId)
        if (record === undefined || !shown.has(wsId)) continue
        const forwarded = forwardVisible(record)
        if (forwarded !== undefined) out.push({ type: 'upsert', workspace: forwarded })
      }
      if (archivedChanged) out.push(mergedArchivedFrame())
      if (pinnedChanged) out.push(mergedPinnedFrame())
      return out
    },

    onRemoteDown(): unknown[] {
      return []
    },

    onServerRenamed(): unknown[] {
      if (!localSeen || remote.size === 0) return []
      return upsertFrames()
    },

    setStatus(next: MergerAnnotation): void {
      annotation = next
    },

    onStatusChanged(): unknown[] {
      if (!localSeen || remote.size === 0) return []
      const changed = syncHiddenSessions()
      const prevShownSize = shown.size
      const out = upsertFrames()
      if (shown.size > prevShownSize) {
        if (localSupportsEnvironments) {
          for (const [rawId, record] of remoteEnvironments) {
            if (shownEnvironments.has(rawId)) continue
            const forwardedEnv = forwardEnvironment(rawId, record)
            if (forwardedEnv !== undefined) out.push({ type: 'environment', environment: forwardedEnv })
          }
        }
        out.push(mergedOrderFrame())
      }
      if (changed.hidden.length > 0 || changed.revealed.length > 0) out.push(mergedArchivedFrame())
      return out
    },

    setCurrentSession(sessionId: string | undefined): unknown[] {
      currentRaw = sessionId
      currentReadable = true
      if (!localSeen) return []
      const changed = syncHiddenSessions()
      if (changed.hidden.length === 0 && changed.revealed.length === 0) return []
      return [mergedArchivedFrame()]
    },

    get hasPendingHide(): boolean {
      const live = isPairingDisconnected() ? undefined : liveSessionIds()
      for (const [id, home] of sessionHome) {
        if (hiddenSessions.has(id)) continue
        if (remote.has(home) && !live?.has(id)) return true
      }
      return false
    },

    currentVirtualWorkspaceId: virtualizeWorkspaceId,

    onRemoteGone(): unknown[] {
      const out: unknown[] = []
      const removedIds = [...remote.keys()].filter((id) => shown.has(id))
      const removedEnvKeys = localSupportsEnvironments ? [...shownEnvironments.keys()] : []
      if (
        localSeen &&
        (removedIds.length > 0 ||
          removedEnvKeys.length > 0 ||
          remoteArchived.length > 0 ||
          remotePinned.length > 0 ||
          hiddenSessions.size > 0)
      ) {
        for (const id of removedIds) {
          const removed = emitRemove(id)
          if (removed !== undefined) out.push(removed)
        }
        for (const mapKey of removedEnvKeys) {
          const removedEnv = emitEnvironmentRemove(mapKey)
          if (removedEnv !== undefined) out.push(removedEnv)
        }
        out.push({ type: 'order', workspaceIds: [...localOrder] })
        out.push({ type: 'archived', archivedSessionIds: [...localArchived] })
        out.push({ type: 'pinned', pinnedSessionIds: [...localPinned] })
      }
      remote.clear()
      remoteEnvironments.clear()
      shownEnvironments.clear()
      remoteArchived = []
      remotePinned = []
      sessionHome = new Map()
      closedAt.clear()
      hiddenSessions.clear()
      deletedSessions.clear()
      currentRaw = undefined
      currentReadable = false
      shown.clear()
      shownDefaultEnvironmentIds.clear()
      reportKnownSessions()
      return out
    },
  }
}

export interface ControlMergerOptions {
  serverId: string
  serverName?: string
  onDiagnostic?: (message: string) => void
  getRemoteDefault?: (serverId: string) => unknown
}

export interface ControlMerger {
  readonly serverId: string
  readonly serverName: string
  onLocal(frame: unknown): unknown[]
  /** Remote baseline → per-session per-key `projection` frames; remote
   * projection updates → virtualized. Unknown types are dropped. Frames
   * arriving before the local baseline are buffered (the host's snapshot
   * stream treats an update before the opening snapshot as a protocol
   * violation and kills the stream). */
  onRemote(frame: unknown): unknown[]
  onRemoteDown(): unknown[]
  onRemoteGone(): unknown[]
  onSessionsDeleted(rawSessionIds: readonly string[]): unknown[]
  onServerRenamed(): unknown[]
  setStatus(annotation: MergerAnnotation): void
  onStatusChanged(): unknown[]
  setCurrentSession(sessionId: string | undefined): unknown[]
  readonly hasPendingHide: boolean
  retarget(identity: MergerIdentity): void
}

export interface ControlProjectionChange {
  key: string
  value: unknown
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
export function controlProjectionChanges(frame: Record<string, unknown>): ControlProjectionChange[] | undefined {
  if (Array.isArray(frame.changes)) {
    const out: ControlProjectionChange[] = []
    for (const change of frame.changes) {
      if (!isPlainObject(change) || typeof change.key !== 'string' || !('val' in change)) return undefined
      out.push({ key: change.key, value: change.val })
    }
    return out
  }
  if (typeof frame.key === 'string' && 'value' in frame) return [{ key: frame.key, value: frame.value }]
  return undefined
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
export function controlProjectionFrame(sessionId: string, key: string, value: unknown, seq: number): Record<string, unknown> {
  return { type: 'projection', sessionId, key, value, seq, changes: [{ key, val: value }] }
}

export function createControlMerger(options: ControlMergerOptions): ControlMerger {
  const onDiagnostic = options.onDiagnostic
  let identity: MergerIdentity = { serverId: options.serverId, serverName: options.serverName ?? '' }
  const virtualize = (id: string): string => toVirtual(identity.serverId, id)
  // Remote output converted but not yet shown: the UI's snapshot stream
  // throws `emitted an update before its opening snapshot` — a protocol
  // violation that permanently fails the stream — so nothing may leave
  // before the local baseline has passed.
  let localSeen = false
  let buffered: unknown[] = []
  const nativeKeysBySession = new Map<string, Set<string>>()
  const deletedSessions = new Set<string>()

  const recordNativeKeys = (rawSessionId: string, keys: Iterable<string>): Set<string> => {
    let set = nativeKeysBySession.get(rawSessionId)
    if (set === undefined) {
      set = new Set<string>()
      nativeKeysBySession.set(rawSessionId, set)
    }
    for (const key of keys) set.add(key)
    return set
  }

  function convert(frame: Record<string, unknown>): unknown[] {
    if (frame.type === 'baseline') {
      nativeKeysBySession.clear()
      const value = isPlainObject(frame.value) ? frame.value : undefined
      const projections = value !== undefined && isPlainObject(value.projections) ? value.projections : {}
      const out: unknown[] = []
      for (const [sessionId, projection] of Object.entries(projections)) {
        if (deletedSessions.has(sessionId)) continue
        if (!isPlainObject(projection)) continue
        const values = isPlainObject(projection.values) ? projection.values : {}
        const asOfSeq = projection.asOfSeq
        // A zero-event session's asOfSeq is -1, and the UI's SessionSeq
        // THROWS on a negative seq — one such frame would permanently stop
        // the whole control stream. Skip the record (one diagnostic) instead
        // of clamping: the UI compares `seq <= held → drop`, so a clamped 0
        // would swallow the real seq-0 entry when it arrives.
        if (typeof asOfSeq !== 'number' || !Number.isSafeInteger(asOfSeq) || asOfSeq < 0) {
          onDiagnostic?.(
            `skipped control projections for ${sessionId}: asOfSeq ${String(asOfSeq)} is not a usable sequence number`,
          )
          continue
        }
        recordNativeKeys(sessionId, Object.keys(values))
        const virtualValues = virtualizeProjectionValues(
          values,
          identity.serverId,
          options.getRemoteDefault?.(identity.serverId),
        )
        for (const key of Object.keys(virtualValues)) {
          out.push(
            controlProjectionFrame(
              virtualize(sessionId),
              key,
              virtualValues[key],
              asOfSeq,
            ),
          )
        }
      }
      return out
    }
    if (frame.type === 'projection') {
      if (typeof frame.sessionId !== 'string') {
        onDiagnostic?.('dropped a session/control projection frame without a sessionId')
        return []
      }
      if (typeof frame.seq !== 'number' || !Number.isSafeInteger(frame.seq) || frame.seq < 0) {
        // Same SessionSeq hazard on live updates (a server reboot resets the
        // counters — a -1 or fractional seq must not kill the stream).
        onDiagnostic?.(`dropped a session/control projection frame with unusable seq ${String(frame.seq)}`)
        return []
      }
      const changes = controlProjectionChanges(frame)
      if (changes === undefined) {
        onDiagnostic?.('dropped a session/control projection frame with neither key/value nor a changes list')
        return []
      }
      const rawSessionId = frame.sessionId
      if (deletedSessions.has(rawSessionId)) return []
      const sessionId = virtualize(rawSessionId)
      const seq = frame.seq
      const nativeKeys = recordNativeKeys(rawSessionId, changes.map((change) => change.key))
      const out: unknown[] = []
      const remoteDefault = options.getRemoteDefault?.(identity.serverId)
      for (const { key, value } of changes) {
        const resolved = rewriteRemoteProjectionValue(key, value, identity.serverId, remoteDefault)
        if (resolved.kind === 'omit') continue
        const virtualized = resolved.value
        out.push(controlProjectionFrame(sessionId, key, virtualized, seq))
        const mirrorKey =
          key === 'sessionWorktree'
            ? 'forgeWorktree'
            : key === 'forgeWorktree'
              ? 'sessionWorktree'
              : undefined
        if (mirrorKey !== undefined && !nativeKeys.has(mirrorKey) && virtualized !== undefined) {
          out.push(controlProjectionFrame(sessionId, mirrorKey, virtualized, seq))
        }
      }
      return out
    }
    onDiagnostic?.(`dropped a session/control frame of unknown type ${String(frame.type)}`)
    return []
  }

  return {
    get serverId(): string {
      return identity.serverId
    },
    get serverName(): string {
      return identity.serverName
    },

    retarget(next: MergerIdentity): void {
      if (next.serverId !== identity.serverId) {
        nativeKeysBySession.clear()
        deletedSessions.clear()
      }
      identity = { serverId: next.serverId, serverName: next.serverName }
    },

    onLocal(frame: unknown): unknown[] {
      if (isPlainObject(frame) && frame.type === 'baseline' && !localSeen) {
        localSeen = true
        const out = [frame, ...buffered]
        buffered = []
        return out
      }
      return [frame]
    },

    onRemote(frame: unknown): unknown[] {
      if (!isPlainObject(frame)) {
        onDiagnostic?.('dropped a non-object session/control frame from the relay')
        return []
      }
      const converted = convert(frame)
      if (!localSeen) {
        buffered.push(...converted)
        return []
      }
      return converted
    },

    onRemoteDown(): unknown[] {
      return []
    },

    onRemoteGone(): unknown[] {
      buffered = []
      nativeKeysBySession.clear()
      deletedSessions.clear()
      return []
    },

    onSessionsDeleted(rawSessionIds: readonly string[]): unknown[] {
      const removedVirtual = new Set<string>()
      for (const sid of rawSessionIds) {
        if (typeof sid !== 'string' || sid === '') continue
        deletedSessions.add(sid)
        nativeKeysBySession.delete(sid)
        removedVirtual.add(virtualize(sid))
      }
      if (removedVirtual.size > 0 && buffered.length > 0) {
        buffered = buffered.filter(
          (frame) => !isPlainObject(frame) || typeof frame.sessionId !== 'string' || !removedVirtual.has(frame.sessionId),
        )
      }
      return []
    },

    onServerRenamed(): unknown[] {
      return []
    },

    setStatus(_annotation: MergerAnnotation): void {},

    onStatusChanged(): unknown[] {
      return []
    },

    setCurrentSession(_sessionId: string | undefined): unknown[] {
      return []
    },

    get hasPendingHide(): boolean {
      return false
    },
  }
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
export function mergeSessionList(
  localResult: unknown,
  remoteResult: unknown,
  serverId: string,
  remoteDefault?: unknown,
): unknown {
  if (!isPlainObject(localResult)) return localResult
  if (!isPlainObject(remoteResult) || !Array.isArray(remoteResult.items)) return localResult
  const localItems = Array.isArray(localResult.items) ? localResult.items : []
  const virtualize = (id: string): string => toVirtual(serverId, id)
  const remoteItems = remoteResult.items.map((item) => {
    if (!isPlainObject(item) || typeof item.sessionId !== 'string') return item
    const out: Record<string, unknown> = { ...item, sessionId: virtualize(item.sessionId) }
    if (typeof item.parentSessionId === 'string') out.parentSessionId = virtualize(item.parentSessionId)
    if (isPlainObject(item.projections) && isPlainObject(item.projections.values)) {
      const nextValues = virtualizeProjectionValues(item.projections.values, serverId, remoteDefault)
      const synthesizedUnselectedDefault =
        item.projections.kind === 'sequenced' &&
        isUnselectedModelSelection(item.projections.values.modelSelection) &&
        isPlainObject(nextValues.modelSelection) &&
        !isUnselectedModelSelection(nextValues.modelSelection)
      if (nextValues !== item.projections.values || synthesizedUnselectedDefault) {
        out.projections = {
          ...item.projections,
          ...(synthesizedUnselectedDefault ? { kind: 'cached' } : {}),
          values: nextValues,
        }
      }
    }
    if (isPlainObject(item.projectionValues)) {
      const nextValues = virtualizeProjectionValues(item.projectionValues, serverId, remoteDefault)
      if (nextValues !== item.projectionValues) {
        out.projectionValues = nextValues
      }
    }
    return out
  })
  return { ...localResult, items: [...localItems, ...remoteItems] }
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
export function mergeModelCatalogs(localValue: unknown, remoteValue: unknown, identity: MergerIdentity): unknown {
  if (!isPlainObject(localValue)) return localValue
  if (!isPlainObject(remoteValue) || !Array.isArray(remoteValue.groups)) return localValue
  const localGroups = Array.isArray(localValue.groups) ? localValue.groups : []
  const virtualGroups: unknown[] = []
  const virtualIds: string[] = []
  for (const group of remoteValue.groups) {
    if (!isPlainObject(group) || typeof group.id !== 'string' || group.id === '') continue
    const id = toVirtual(identity.serverId, group.id)
    virtualIds.push(id)
    virtualGroups.push({
      ...group,
      id,
      ...(typeof group.name === 'string'
        ? { name: `${encodeServerIdZeroWidth(identity.serverId)}${identity.serverName} · ${group.name}` }
        : {}),
    })
  }
  if (virtualGroups.length === 0) return localValue
  return {
    ...localValue,
    groups: [...localGroups, ...virtualGroups],
    routableProviders: [...stringList(localValue.routableProviders), ...virtualIds],
  }
}

export type RemoteProjectionRewriteResult =
  | { kind: 'value'; value: unknown }
  | { kind: 'omit' }

export function isUnselectedModelSelection(value: unknown): boolean {
  return isPlainObject(value) && value.lastUsed === null && value.next === null
}

function virtualizeDefaultSelection(remoteDefault: unknown, serverId: string): Record<string, unknown> | undefined {
  if (
    !isPlainObject(remoteDefault) ||
    typeof remoteDefault.provider !== 'string' ||
    remoteDefault.provider === '' ||
    typeof remoteDefault.model !== 'string' ||
    remoteDefault.model === ''
  ) {
    return undefined
  }
  return {
    provider: toVirtual(serverId, remoteDefault.provider),
    model: remoteDefault.model,
    ...(typeof remoteDefault.reasoningEffort === 'string'
      ? { reasoningEffort: remoteDefault.reasoningEffort }
      : {}),
  }
}

export function virtualizeModelSelectionValue(
  value: unknown,
  serverId: string,
  unselectedDefault?: unknown,
): unknown {
  if (!isPlainObject(value)) return value
  const out: Record<string, unknown> = { ...value }
  for (const key of ['lastUsed', 'next'] as const) {
    const selection = value[key]
    if (isPlainObject(selection) && typeof selection.provider === 'string') {
      out[key] = { ...selection, provider: toVirtual(serverId, selection.provider) }
    }
  }
  if (isUnselectedModelSelection(out) && unselectedDefault !== undefined) {
    const fallback = virtualizeDefaultSelection(unselectedDefault, serverId)
    if (fallback !== undefined) out.next = fallback
  }
  return out
}

export interface ForgeStatesMerger {
  onLocal(frame: unknown): unknown[]
  onRemote(serverId: string, frame: unknown): unknown[]
  onRemoteGone(serverId: string): unknown[]
}

/**
 * Merge local and remote `forgePanel/changeRequestStates` frames into a
 * single stream compatible with DSH's `foldStates` reducer (which clears its
 * map on every `baseline` frame). Remote baselines fold in as `changed` frames
 * once `localSeen` is established, except when a server shrinks/leaves and a
 * composed `baseline` is required to evict stale remote URLs.
 */
export function createForgeStatesMerger(): ForgeStatesMerger {
  let localSeen = false
  const localByUrl = new Map<string, Record<string, unknown>>()
  const remoteByServer = new Map<string, Map<string, Record<string, unknown>>>()

  const validStatesOf = (raw: unknown): Record<string, unknown>[] => {
    if (!Array.isArray(raw)) return []
    const out: Record<string, unknown>[] = []
    for (const item of raw) {
      if (isPlainObject(item) && typeof item.url === 'string' && item.url !== '') out.push(item)
    }
    return out
  }

  const composedStates = (): Record<string, unknown>[] => {
    const merged = new Map<string, Record<string, unknown>>()
    for (const serverMap of remoteByServer.values()) {
      for (const [url, state] of serverMap) merged.set(url, state)
    }
    for (const [url, state] of localByUrl) merged.set(url, state)
    return [...merged.values()]
  }

  const hasRemoteStates = (): boolean => {
    for (const map of remoteByServer.values()) {
      if (map.size > 0) return true
    }
    return false
  }

  return {
    onLocal(frame: unknown): unknown[] {
      if (!isPlainObject(frame)) return []
      const states = validStatesOf(frame.states)
      if (frame.type === 'baseline') {
        localSeen = true
        localByUrl.clear()
        for (const s of states) localByUrl.set(s.url as string, s)
        return [{ type: 'baseline', states: hasRemoteStates() ? composedStates() : [...localByUrl.values()] }]
      }
      if (frame.type === 'changed') {
        for (const s of states) localByUrl.set(s.url as string, s)
        if (!localSeen || states.length === 0) return []
        return [{ type: 'changed', states }]
      }
      return []
    },

    onRemote(serverId: string, frame: unknown): unknown[] {
      if (!isPlainObject(frame)) return []
      const states = validStatesOf(frame.states)
      if (frame.type === 'baseline') {
        const prev = remoteByServer.get(serverId)
        const next = new Map<string, Record<string, unknown>>()
        for (const s of states) next.set(s.url as string, s)
        let pruned = false
        if (prev !== undefined) {
          for (const url of prev.keys()) {
            if (!next.has(url)) {
              pruned = true
              break
            }
          }
        }
        if (next.size === 0) remoteByServer.delete(serverId)
        else remoteByServer.set(serverId, next)
        if (!localSeen) return []
        if (pruned) return [{ type: 'baseline', states: composedStates() }]
        const visible = [...next.values()].filter((s) => !localByUrl.has(s.url as string))
        return visible.length > 0 ? [{ type: 'changed', states: visible }] : []
      }
      if (frame.type === 'changed') {
        let serverMap = remoteByServer.get(serverId)
        if (serverMap === undefined) {
          serverMap = new Map<string, Record<string, unknown>>()
          remoteByServer.set(serverId, serverMap)
        }
        for (const s of states) serverMap.set(s.url as string, s)
        if (!localSeen) return []
        const visible = states.filter((s) => !localByUrl.has(s.url as string))
        return visible.length > 0 ? [{ type: 'changed', states: visible }] : []
      }
      return []
    },

    onRemoteGone(serverId: string): unknown[] {
      const removed = remoteByServer.delete(serverId)
      if (!removed || !localSeen) return []
      return [{ type: 'baseline', states: composedStates() }]
    },
  }
}

export function rewriteRemoteProjectionValue(
  key: string,
  value: unknown,
  serverId: string,
  unselectedDefault?: unknown,
): RemoteProjectionRewriteResult {
  if (key === 'modelSelection') {
    if (isUnselectedModelSelection(value)) {
      const fallback = virtualizeDefaultSelection(unselectedDefault, serverId)
      if (fallback === undefined) return { kind: 'omit' }
      return { kind: 'value', value: { ...(value as Record<string, unknown>), next: fallback } }
    }
    return { kind: 'value', value: virtualizeModelSelectionValue(value, serverId, unselectedDefault) }
  }
  if (key === 'subagentCatalog') {
    if (!Array.isArray(value)) return { kind: 'value', value }
    return {
      kind: 'value',
      value: value.map((entry) =>
        isPlainObject(entry) && typeof entry.id === 'string' && entry.id !== ''
          ? { ...entry, id: toVirtual(serverId, entry.id) }
          : entry,
      ),
    }
  }
  if (key === 'agentTeam') {
    if (!isPlainObject(value) || !Array.isArray(value.tasks)) return { kind: 'value', value }
    return {
      kind: 'value',
      value: {
        ...value,
        tasks: value.tasks.map((task) =>
          isPlainObject(task) && typeof task.ownerId === 'string' && task.ownerId !== ''
            ? { ...task, ownerId: toVirtual(serverId, task.ownerId) }
            : task,
        ),
      },
    }
  }
  if (key === 'agentPreset') {
    return { kind: 'value', value: typeof value === 'string' && value !== '' ? toVirtual(serverId, value) : value }
  }
  if (key === 'sideConversations') {
    if (!Array.isArray(value)) return { kind: 'value', value }
    return { kind: 'value', value: value.map((id) => (typeof id === 'string' && id !== '' ? toVirtual(serverId, id) : id)) }
  }
  if (key === 'workingDirectoryEnvironment' || key === 'workingDirectoryHost') {
    if (!isPlainObject(value) || typeof value.id !== 'string' || value.id === '') return { kind: 'value', value }
    return { kind: 'value', value: { ...value, id: toVirtual(serverId, value.id) } }
  }
  return { kind: 'value', value }
}

export function virtualizeProjectionValue(
  key: string,
  value: unknown,
  serverId: string,
  unselectedDefault?: unknown,
): unknown {
  const resolved = rewriteRemoteProjectionValue(key, value, serverId, unselectedDefault)
  return resolved.kind === 'omit' ? undefined : resolved.value
}

export function virtualizeProjectionValues(
  values: Record<string, unknown>,
  serverId: string,
  unselectedDefault?: unknown,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...values }
  let changed = false
  for (const key of Object.keys(out)) {
    const resolved = rewriteRemoteProjectionValue(key, out[key], serverId, unselectedDefault)
    if (resolved.kind === 'omit') {
      delete out[key]
      changed = true
    } else if (resolved.value !== out[key]) {
      out[key] = resolved.value
      changed = true
    }
  }
  const hasOwn = Object.prototype.hasOwnProperty
  if (hasOwn.call(out, 'sessionWorktree') && !hasOwn.call(out, 'forgeWorktree') && out.sessionWorktree !== undefined) {
    out.forgeWorktree = out.sessionWorktree
    changed = true
  } else if (hasOwn.call(out, 'forgeWorktree') && !hasOwn.call(out, 'sessionWorktree') && out.forgeWorktree !== undefined) {
    out.sessionWorktree = out.forgeWorktree
    changed = true
  }
  return changed ? out : values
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
export function virtualSessionIdsInWorkspaceFrames(frames: readonly unknown[]): string[] {
  const out = new Set<string>()
  const collect = (record: unknown): void => {
    if (!isPlainObject(record) || !Array.isArray(record.sessionIds)) return
    for (const id of record.sessionIds) {
      if (typeof id === 'string' && isVirtual(id)) out.add(id)
    }
  }
  for (const frame of frames) {
    if (!isPlainObject(frame)) continue
    if (frame.type === 'upsert') collect(frame.workspace)
    if (frame.type === 'baseline') {
      const value = isPlainObject(frame.value) ? frame.value : undefined
      if (value !== undefined && Array.isArray(value.items)) for (const item of value.items) collect(item)
    }
  }
  return [...out]
}

export function sessionSummaryAddedFrames(
  remoteResult: unknown,
  serverId: string,
  remoteDefault?: unknown,
): unknown[] {
  if (!isPlainObject(remoteResult) || !Array.isArray(remoteResult.items)) return []
  const merged = mergeSessionList({ items: [] }, remoteResult, serverId, remoteDefault)
  if (!isPlainObject(merged) || !Array.isArray(merged.items)) return []
  const frames: unknown[] = []
  for (const row of merged.items) {
    if (!isPlainObject(row) || typeof row.sessionId !== 'string' || row.sessionId === '') continue
    frames.push({ type: 'emit', event: 'api-session/added', args: [row] })
  }
  return frames
}

export interface LocalWorkspaceLists {
  orderIds: string[]
  archivedIds: string[]
  pinnedIds: string[]
}

export function localWorkspaceLists(frame: unknown, current: LocalWorkspaceLists): LocalWorkspaceLists {
  if (!isPlainObject(frame)) return current
  if (frame.type === 'baseline' || frame.type === 'replace') {
    const value = isPlainObject(frame.value) ? frame.value : {}
    return {
      orderIds: idList(value.items),
      archivedIds: stringList(value.archivedSessionIds),
      pinnedIds: stringList(value.pinnedSessionIds),
    }
  }
  if (frame.type === 'order') return { ...current, orderIds: stringList(frame.workspaceIds) }
  if (frame.type === 'archived') return { ...current, archivedIds: stringList(frame.archivedSessionIds) }
  if (frame.type === 'pinned') return { ...current, pinnedIds: stringList(frame.pinnedSessionIds) }
  return current
}

export interface RemoteWorkspaceContribution {
  orderIds: string[]
  archivedIds: string[]
  pinnedIds: string[]
  workspaces: Record<string, unknown>[]
  environments?: Record<string, unknown>[]
}

export function composeMergedWorkspaceFrames(
  local: LocalWorkspaceLists,
  remotes: readonly RemoteWorkspaceContribution[],
): {
  order: { type: 'order'; workspaceIds: string[] }
  archived: { type: 'archived'; archivedSessionIds: string[] }
  pinned: { type: 'pinned'; pinnedSessionIds: string[] }
  workspaces: Record<string, unknown>[]
  environments: Record<string, unknown>[]
} {
  const remoteOrderIds: string[] = []
  const archived: string[] = []
  const seenArchived = new Set<string>()
  const addArchived = (ids: readonly string[]): void => {
    for (const id of ids) {
      if (seenArchived.has(id)) continue
      seenArchived.add(id)
      archived.push(id)
    }
  }
  addArchived(local.archivedIds)
  const pinnedIds = [...local.pinnedIds]
  const workspaces: Record<string, unknown>[] = []
  const environments: Record<string, unknown>[] = []
  for (const remote of remotes) {
    remoteOrderIds.push(...remote.orderIds)
    addArchived(remote.archivedIds)
    pinnedIds.push(...remote.pinnedIds)
    workspaces.push(...remote.workspaces)
    if (Array.isArray(remote.environments)) environments.push(...remote.environments)
  }
  return {
    order: { type: 'order', workspaceIds: [...remoteOrderIds, ...local.orderIds] },
    archived: { type: 'archived', archivedSessionIds: archived },
    pinned: { type: 'pinned', pinnedSessionIds: pinnedIds },
    workspaces,
    environments,
  }
}

export function mergeSessionSearch(localResult: unknown, remoteResult: unknown, serverId: string): unknown {
  if (!isPlainObject(localResult) || !Array.isArray(localResult.items)) return localResult
  if (!isPlainObject(remoteResult) || !Array.isArray(remoteResult.items)) return localResult
  const remoteItems: Record<string, unknown>[] = []
  for (const item of remoteResult.items) {
    if (!isPlainObject(item) || typeof item.sessionId !== 'string' || item.sessionId === '') continue
    remoteItems.push({ ...item, sessionId: toVirtual(serverId, item.sessionId) })
  }
  const hasMore = Boolean(localResult.hasMore) || Boolean(remoteResult.hasMore)
  if (remoteItems.length === 0 && hasMore === Boolean(localResult.hasMore)) return localResult
  return { ...localResult, items: [...localResult.items, ...remoteItems], hasMore }
}

const SEARCH_MATCH_FIELDS: ReadonlySet<string> = new Set([
  'title',
  'prompt',
  'response',
  'thinking',
  'tool-call',
  'tool-result',
])

export function normalizeLegacySearchItem(item: Record<string, unknown>): Record<string, unknown> {
  const field = typeof item.field === 'string' && SEARCH_MATCH_FIELDS.has(item.field) ? item.field : 'response'
  const highlights = Array.isArray(item.highlights)
    ? item.highlights.filter(
        (h) => isPlainObject(h) && typeof h.start === 'number' && typeof h.end === 'number',
      )
    : []
  const snippet = typeof item.snippet === 'string' ? item.snippet : ''
  return { ...item, field, snippet, highlights }
}

export interface SearchStreamDoneState {
  readonly hasMore: boolean
  readonly available: boolean
  readonly complete: boolean
  readonly progress?: Record<string, unknown>
}

export function splitSearchStreamRequest(
  args: unknown,
  serverIds: readonly string[],
): { localArgs: unknown; remoteArgsByServer: Map<string, unknown> } {
  const remoteArgsByServer = new Map<string, unknown>()
  if (!isPlainObject(args) || !isPlainObject(args.request)) {
    for (const sid of serverIds) remoteArgsByServer.set(sid, isPlainObject(args) ? { ...args } : {})
    return { localArgs: args, remoteArgsByServer }
  }
  const request = args.request
  if (!Array.isArray(request.seen)) {
    const baseRequest: Record<string, unknown> = { ...request }
    delete baseRequest.seen
    for (const sid of serverIds) {
      remoteArgsByServer.set(sid, { ...args, request: { ...baseRequest } })
    }
    return { localArgs: { ...args, request: { ...baseRequest } }, remoteArgsByServer }
  }
  const localSeen: string[] = []
  const remoteSeenByServer = new Map<string, string[]>()
  for (const sid of serverIds) remoteSeenByServer.set(sid, [])
  for (const entry of request.seen) {
    if (typeof entry !== 'string') continue
    const parts = fromVirtual(entry)
    if (parts === undefined) {
      localSeen.push(entry)
    } else {
      remoteSeenByServer.get(parts.serverId)?.push(parts.id)
    }
  }
  const localArgs = { ...args, request: { ...request, seen: localSeen } }
  for (const sid of serverIds) {
    remoteArgsByServer.set(sid, { ...args, request: { ...request, seen: remoteSeenByServer.get(sid) ?? [] } })
  }
  return { localArgs, remoteArgsByServer }
}

export function virtualizeSearchStreamFrame(
  frame: unknown,
  serverId: string,
): { kind: 'matches'; frame: Record<string, unknown> } | { kind: 'done'; done: SearchStreamDoneState } | null {
  if (!isPlainObject(frame)) return null
  if (frame.type === 'matches') {
    if (!Array.isArray(frame.items)) return null
    const items: Record<string, unknown>[] = []
    for (const item of frame.items) {
      if (!isPlainObject(item) || typeof item.sessionId !== 'string' || item.sessionId === '') continue
      items.push({ ...item, sessionId: toVirtual(serverId, item.sessionId) })
    }
    if (items.length === 0) return null
    return { kind: 'matches', frame: { ...frame, type: 'matches', items } }
  }
  if (frame.type === 'done') {
    const progress = isPlainObject(frame.progress) ? frame.progress : undefined
    return {
      kind: 'done',
      done: {
        hasMore: Boolean(frame.hasMore),
        available: Boolean(frame.available),
        complete: Boolean(frame.complete),
        ...(progress !== undefined ? { progress } : {}),
      },
    }
  }
  return null
}

export function mergeSearchStreamDone(
  localDone: SearchStreamDoneState | undefined,
  remoteDones: readonly SearchStreamDoneState[],
): Record<string, unknown> {
  const all: SearchStreamDoneState[] = [
    ...(localDone !== undefined ? [localDone] : []),
    ...remoteDones,
  ]
  const hasMore = all.some((d) => d.hasMore)
  const available = all.some((d) => d.available)
  const complete = all.length === 0 ? true : all.every((d) => d.complete)
  let progress: Record<string, unknown> | undefined
  if (!complete) {
    progress =
      all.find((d) => d.progress !== undefined && d.progress.state === 'indexing')?.progress ??
      all.find((d) => d.progress !== undefined)?.progress
  }
  return {
    type: 'done',
    hasMore,
    available,
    complete,
    ...(progress !== undefined ? { progress } : {}),
  }
}

const BUILTIN_PRESET_NAMES: Record<MergerLang, Readonly<Record<string, string>>> = {
  zh: {
    standard: '传统模式',
    chat: '聊天模式',
    ptc: '智能体模式',
    minimal: '极简模式',
    cordis: '创造模式',
  },
  en: {
    standard: 'Legacy mode',
    chat: 'Chat mode',
    ptc: 'Agent Mode',
    minimal: 'Minimal mode',
    cordis: 'Creator mode',
  },
}

export function resolveRemotePresetName(
  presetId: string,
  rawName: unknown,
  serverName: string,
  lang: MergerLang = 'zh',
): string {
  const resolvedLang: MergerLang = lang === 'en' ? 'en' : 'zh'
  const base =
    typeof rawName === 'string' && rawName.trim() !== ''
      ? rawName
      : (BUILTIN_PRESET_NAMES[resolvedLang][presetId] ?? presetId)
  return `[${serverName}] ${base}`
}

export function mergeAgentPresetRosters(
  localResult: unknown,
  remoteResult: unknown,
  identity: MergerIdentity,
  lang: MergerLang = 'zh',
): unknown {
  if (!isPlainObject(localResult) || !Array.isArray(localResult.presets)) return localResult
  if (!isPlainObject(remoteResult) || !Array.isArray(remoteResult.presets)) return localResult
  const remotePresets: Record<string, unknown>[] = []
  for (const item of remoteResult.presets) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || item.id === '') continue
    remotePresets.push({
      ...item,
      id: toVirtual(identity.serverId, item.id),
      name: resolveRemotePresetName(item.id, item.name, identity.serverName, lang),
      isDefault: false,
    })
  }
  const remoteUnavailable: Record<string, Record<string, unknown>> = {}
  let hasRemoteUnavailable = false
  if (isPlainObject(remoteResult.unavailable)) {
    for (const [rawId, rawSource] of Object.entries(remoteResult.unavailable)) {
      if (rawId === '' || !isPlainObject(rawSource)) continue
      const sourceId = typeof rawSource.id === 'string' && rawSource.id !== '' ? rawSource.id : rawId
      remoteUnavailable[toVirtual(identity.serverId, rawId)] = {
        ...rawSource,
        id: toVirtual(identity.serverId, sourceId),
        name: resolveRemotePresetName(sourceId, rawSource.name, identity.serverName, lang),
      }
      hasRemoteUnavailable = true
    }
  }
  if (remotePresets.length === 0 && !hasRemoteUnavailable) return localResult
  const merged: Record<string, unknown> = {
    ...localResult,
    presets: [...localResult.presets, ...remotePresets],
  }
  if (hasRemoteUnavailable) {
    merged.unavailable = {
      ...(isPlainObject(localResult.unavailable) ? localResult.unavailable : {}),
      ...remoteUnavailable,
    }
  }
  return merged
}

export interface SessionReadRecord extends Record<string, unknown> {
  readonly sessionId: string
  readonly completedTurn: number
  readonly failed: boolean
  readonly readTurn: number
  readonly manualUnread: boolean
}

export interface SessionStatusMerger {
  onLocal(frame: unknown): unknown[]
  onRemote(serverId: string, frame: unknown): unknown[]
  removeServer(serverId: string): unknown[]
  onRemoteGone(serverId: string): unknown[]
}

/**
 * Merge local and remote `sessionStatus/follow` frames into a single stream
 * compatible with DSH's `RemoteSnapshotStream` (where every `baseline` replaces
 * the full table and `changed` upserts one record). Remote baselines never
 * travel raw so local or other servers' reading state is never wiped; they fold
 * in as virtualized `changed` frames once `localSeen` is established, or emit a
 * composed `baseline` when a server shrinks or disconnects.
 */
export function createSessionStatusMerger(): SessionStatusMerger {
  let localSeen = false
  const localRecords = new Map<string, SessionReadRecord>()
  const remoteRecords = new Map<string, Map<string, SessionReadRecord>>()

  const isValidRecord = (raw: unknown): raw is SessionReadRecord =>
    isPlainObject(raw) && typeof raw.sessionId === 'string' && raw.sessionId !== ''

  const allRemoteVirtualItems = (): SessionReadRecord[] => {
    const out: SessionReadRecord[] = []
    for (const serverMap of remoteRecords.values()) {
      for (const item of serverMap.values()) out.push(item)
    }
    return out
  }

  const composedBaseline = (): Record<string, unknown> => ({
    type: 'baseline',
    items: [...localRecords.values(), ...allRemoteVirtualItems()],
  })

  const removeServer = (serverId: string): unknown[] => {
    const removed = remoteRecords.delete(serverId)
    if (!removed || !localSeen) return []
    return [composedBaseline()]
  }

  return {
    onLocal(frame: unknown): unknown[] {
      if (!isPlainObject(frame)) return []
      if (frame.type === 'baseline') {
        if (!Array.isArray(frame.items)) return []
        localSeen = true
        localRecords.clear()
        for (const item of frame.items) {
          if (isValidRecord(item)) localRecords.set(item.sessionId, item)
        }
        return [composedBaseline()]
      }
      if (frame.type === 'changed') {
        if (!isValidRecord(frame.state)) return []
        localRecords.set(frame.state.sessionId, frame.state)
        if (!localSeen) return []
        return [{ type: 'changed', state: frame.state }]
      }
      return []
    },

    onRemote(serverId: string, frame: unknown): unknown[] {
      if (!isPlainObject(frame)) return []
      if (frame.type === 'baseline') {
        if (!Array.isArray(frame.items)) return []
        const prev = remoteRecords.get(serverId)
        const next = new Map<string, SessionReadRecord>()
        for (const item of frame.items) {
          if (!isValidRecord(item)) continue
          const virtualId = toVirtual(serverId, item.sessionId)
          next.set(virtualId, { ...item, sessionId: virtualId })
        }
        let pruned = false
        if (prev !== undefined) {
          for (const virtualId of prev.keys()) {
            if (!next.has(virtualId)) {
              pruned = true
              break
            }
          }
        }
        if (next.size === 0) remoteRecords.delete(serverId)
        else remoteRecords.set(serverId, next)
        if (!localSeen) return []
        if (pruned) return [composedBaseline()]
        return [...next.values()].map((state) => ({ type: 'changed', state }))
      }
      if (frame.type === 'changed') {
        if (!isValidRecord(frame.state)) return []
        let serverMap = remoteRecords.get(serverId)
        if (serverMap === undefined) {
          serverMap = new Map<string, SessionReadRecord>()
          remoteRecords.set(serverId, serverMap)
        }
        const virtualId = toVirtual(serverId, frame.state.sessionId)
        const virtualState: SessionReadRecord = { ...frame.state, sessionId: virtualId }
        serverMap.set(virtualId, virtualState)
        if (!localSeen) return []
        return [{ type: 'changed', state: virtualState }]
      }
      return []
    },

    removeServer,
    onRemoteGone: removeServer,
  }
}
