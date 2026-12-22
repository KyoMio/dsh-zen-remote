/**
 * Session-activity tracking for the shared remote table (T22c): the bridge
 * from DSH's session event stream to share-store bookkeeping, plus the idle
 * sweeper that puts away sessions gone quiet. Pure logic — no DSH imports,
 * no filesystem, and timers only through injectable functions — so the tests
 * can drive every tick from a fake clock (test/activity.test.cjs).
 *
 * The event mapping is the rule set agreed for "what counts as activity":
 * every session event means the session moved, EXCEPT `session/end-seed`,
 * which DSH appends by itself whenever a session is merely opened (see the
 * main repo's docs/spike-relay.md §2.1 pitfall 2) — counting it would reset
 * the idle clock every time someone looks at a conversation. A turn marks
 * the session busy for its whole span (`turn/start` → `turn/end`), so
 * waiting on an approval or an answer — both happen INSIDE a turn — never
 * idles out either.
 *
 * T22c-fix added parent propagation: subagent sessions never enter the
 * shared table themselves, but their events (a background child grinding on
 * after the parent's own turn ended) must keep the ANCESTORS' idle clocks
 * fresh — {@link createParentIndex} records the child→parent links from
 * session headers, and the tracker touches every ancestor along the chain.
 */

import type { ShareStore } from './share-store.js'

export interface ActivityTracker {
  onEvent(sessionId: string, eventType: string): void
}

const END_SEED_EVENT = 'session/end-seed'

/** Map one DSH session event onto the shared table's clock rules. `parentOf`
 * (optional) reports the parent of a subagent session; when given, a child's
 * event also refreshes every ancestor's clock (touch only — see below). */
export function createActivityTracker(
  store: ShareStore,
  parentOf: (id: string) => string | undefined = () => undefined,
): ActivityTracker {
  // Walk UP from the session itself, touching each ancestor once. Bounded
  // like share-store's own isAccessible walk: 16 hops, and a repeated id
  // (a hostile/corrupt parent chain) stops the walk dead instead of looping.
  const touchAncestors = (sessionId: string): void => {
    const seen = new Set<string>([sessionId])
    let current = sessionId
    for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop += 1) {
      let parent: string | undefined
      try {
        parent = parentOf(current)
      } catch {
        return
      }
      if (parent === undefined || parent === '' || seen.has(parent)) return
      seen.add(parent)
      store.touch(parent)
      current = parent
    }
  }
  return {
    onEvent(sessionId, eventType) {
      if (eventType === END_SEED_EVENT) return
      if (eventType === 'turn/start') {
        store.setBusy(sessionId, true)
        store.touch(sessionId)
      } else if (eventType === 'turn/end') {
        store.setBusy(sessionId, false)
      } else {
        store.touch(sessionId)
      }
      touchAncestors(sessionId)
    },
  }
}

/** The slice of a live DSH Session the parent index reads: the session id
 * plus the two parent-relevant header fields. Declared structurally so
 * this module never imports DSH types (an optional peer dependency) and the
 * tests can feed plain objects. Field names per DSH dsh-session's
 * `validateSessionHeader`: `origin` (`'subagent'` or `'side'`) and
 * `parentSession` (must be a string). */
export interface ObservableSession {
  id?: unknown
  header?: { origin?: unknown; parentSession?: unknown } | undefined
}

export interface ParentIndex {
  observe(session: ObservableSession | undefined): void
  parentOf(id: string): string | undefined
}

const MAX_PARENT_ENTRIES = 5000

const MAX_ANCESTOR_HOPS = 16

function isChildOrigin(origin: unknown): boolean {
  return origin === 'subagent' || origin === 'side'
}

/**
 * The child→parent table backing subagent and sidechat activity propagation
 * (T22c-fix): the tracker refreshes ancestors' clocks and the relay's
 * `isAccessible` walks it to decide whether a child session is reachable. Pure
 * in-memory — rebuilt from live `session/event` traffic and persisted headers
 * after every restart, so there is nothing to persist and nothing to invalidate.
 */
export function createParentIndex(): ParentIndex {
  const parents = new Map<string, string>()
  return {
    observe(session) {
      const header = session?.header
      if (header === undefined || !isChildOrigin(header.origin)) return
      const { parentSession } = header
      if (typeof parentSession !== 'string' || parentSession === '') return
      const id = session?.id
      if (typeof id !== 'string' || id === '' || id === parentSession) return
      if (!parents.has(id) && parents.size >= MAX_PARENT_ENTRIES) {
        const oldest = parents.keys().next().value
        if (oldest !== undefined) parents.delete(oldest)
      }
      parents.set(id, parentSession)
    },

    parentOf(id) {
      return parents.get(id)
    },
  }
}

/** One persisted-session snapshot as `SessionPersistence.list()` hands it
 * back: the detached header is all the parent index needs (`id`,
 * `origin: 'subagent' | 'side'`, `parentSession` — dsh-session's SessionHeader).
 * Structural on purpose: the service's full snapshot carries revision and
 * sizes we do not care about. */
export interface PersistedSessionSnapshot {
  header?: { id?: unknown; origin?: unknown; parentSession?: unknown } | undefined
}

/**
 * Seed a parent index from persisted-session snapshots (2026-10-13 fix):
 * the index otherwise rebuilds only from LIVE `session/event` traffic, so
 * after a host restart every already-stored sidechat / subagent child lost
 * its parent link and the relay answered `not-shared` for sessions whose
 * share it used to inherit. Feeding `SessionPersistence.list()`'s snapshots
 * through `observe` restores the chain; it reads headers only, never event
 * logs. Returns how many parent links the pass recorded.
 */
export function seedParentIndexFromSnapshots(index: ParentIndex, snapshots: readonly PersistedSessionSnapshot[]): number {
  let recorded = 0
  for (const snapshot of snapshots) {
    const header = snapshot?.header
    if (!isChildOrigin(header?.origin)) continue
    const id = header?.id
    if (typeof id !== 'string') continue
    const isNew = index.parentOf(id) === undefined
    index.observe({ id, header })
    if (isNew && index.parentOf(id) !== undefined) recorded += 1
  }
  return recorded
}

/** Duck-typed timer halves: Node's setInterval/clearInterval at runtime,
 * fakes in tests. Loose on purpose — the real NodeJS.Timeout type would
 * fight the contravariant `clearInterval` parameter under strictFunctionTypes. */
type StartInterval = (callback: () => void, ms: number) => unknown
type ClearInterval = (handle: unknown) => void

export interface SweeperOptions {
  store: ShareStore
  getIdleHours: () => number | Promise<number>
  intervalMs?: number
  setIntervalImpl?: StartInterval
  clearIntervalImpl?: ClearInterval
}

/**
 * ponytail: 忙碌状态不写盘（share-store 的持久化刻意省略 busy）。一个会话在回合
 * 中（比如等审批）经历了 DSH 重启，重启后按空闲处理，计时起点仍是回合开始时
 * `touch` 打下的时间戳；如果那时距重启已超过 idleHours，重启后的第一次扫描就会
 * 关闭它的远程。DSH 重启本身会中断正在进行的回合，所以这种情况下关闭远程是
 * 可以接受的。
 *
 * Start the idle sweeper: every interval, first feed the table the CURRENT
 * idle budget, then close whatever has been quiet past it. Returns the stop
 * function (the host half hands it to ctx.effect). Two failure disciplines:
 * a throwing getIdleHours or sweep is swallowed — the timer must survive to
 * try again next tick — and the underlying timer is unref()ed so the sweeper
 * alone never keeps the DSH process alive.
 */
export function startSweeper(options: SweeperOptions): () => void {
  const { store, getIdleHours, intervalMs = 60_000 } = options
  const setIntervalImpl: StartInterval = options.setIntervalImpl ?? ((callback, ms) => setInterval(callback, ms))
  const clearIntervalImpl: ClearInterval =
    options.clearIntervalImpl ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>))
  let inFlight = false
  const tick = () => {
    if (inFlight) return
    try {
      const next = getIdleHours()
      if (next !== null && typeof next === 'object' && typeof (next as PromiseLike<number>).then === 'function') {
        inFlight = true
        void Promise.resolve(next)
          .then((hours) => {
            store.setIdleHours(hours)
            store.sweep()
          })
          .catch(() => {})
          .finally(() => {
            inFlight = false
          })
        return
      }
      store.setIdleHours(next as number)
      store.sweep()
    } catch {
    }
  }
  const handle = setIntervalImpl(tick, intervalMs)
  if (typeof handle === 'object' && handle !== null && typeof (handle as { unref?: unknown }).unref === 'function') {
    ;(handle as { unref: () => void }).unref()
  }
  return () => {
    clearIntervalImpl(handle)
  }
}
