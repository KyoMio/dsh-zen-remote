/**
 * Shared `document.body` MutationObserver scheduler for subscribers that can
 * tolerate a single animation frame of delay.
 *
 * Consolidates multiple `document.body` subtree observers into one lazy
 * `MutationObserver`, coalescing burst DOM mutations (e.g. AI streaming) into
 * at most one `requestAnimationFrame` dispatch per frame and filtering by
 * subscribed mutation types, attribute names, and optional target predicates.
 *
 * NOTE: Subscribers that must react synchronously in the MutationObserver
 * microtask (e.g. `turn-fold.ts`, `model-sheet-extras.ts`, `remote-session.ts`,
 * `aionui-compat.ts`, `modal-back.ts`) intentionally do NOT use this bus.
 */

/**
 * Hard upper bound on queued `MutationRecord`s between frames. If exceeded (or
 * while `document.hidden` is `true` and rAF is paused), retained records are
 * discarded and collapsed into a single unfiltered resync pass on the next
 * frame so long-lived background tabs cannot accumulate unbounded state.
 */
export const MAX_PENDING_RECORDS = 256

export interface BodyObserverSubscription {
  /** Subscribe to `childList` mutations under `document.body`. */
  childList?: boolean
  /** Subscribe to `attributes` mutations for these attribute names. */
  attributes?: readonly string[]
  /**
   * Optional predicate evaluated on matched non-empty `MutationRecord` batches.
   * Returning `false` skips `onMutation` for this frame.
   */
  filter?: (records: readonly MutationRecord[]) => boolean
  /** Invoked at most once per animation frame with matched records. */
  onMutation: (records: readonly MutationRecord[]) => void
}

interface InternalSubscription {
  readonly childList: boolean
  readonly attrSet: ReadonlySet<string> | null
  readonly filter: ((records: readonly MutationRecord[]) => boolean) | undefined
  readonly onMutation: (records: readonly MutationRecord[]) => void
}

const subscribers = new Set<InternalSubscription>()

let sharedObserver: MutationObserver | null = null
let observedDoc: Document | null = null
let observedBody: Node | null = null
let observedCtor: typeof MutationObserver | null = null
let observedConfigKey = ''

let pendingRecords: MutationRecord[] = []
let hasUnfilteredTrigger = false
let scheduled = false
let rafId: number | null = null

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

function onVisibilityChange(): void {
  if (isDocumentHidden() && pendingRecords.length > 0) {
    pendingRecords = []
    hasUnfilteredTrigger = true
  }
}

function detachVisibilityListener(): void {
  if (observedDoc !== null && typeof observedDoc.removeEventListener === 'function') {
    observedDoc.removeEventListener('visibilitychange', onVisibilityChange)
  }
  observedDoc = null
}

function attachVisibilityListener(): void {
  if (typeof document === 'undefined' || observedDoc === document) return
  detachVisibilityListener()
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange)
    observedDoc = document
  }
}

function cancelScheduledFlush(): void {
  if (rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafId)
  }
  rafId = null
  scheduled = false
  pendingRecords = []
  hasUnfilteredTrigger = false
}

function flush(): void {
  scheduled = false
  rafId = null
  const batch = pendingRecords
  pendingRecords = []
  const unfiltered = hasUnfilteredTrigger
  hasUnfilteredTrigger = false

  if (subscribers.size === 0) return

  for (const sub of [...subscribers]) {
    if (!subscribers.has(sub)) continue
    try {
      if (unfiltered) {
        sub.onMutation(batch)
        continue
      }
      const matched: MutationRecord[] = []
      for (const record of batch) {
        if (record.type === 'childList') {
          if (sub.childList) matched.push(record)
        } else if (record.type === 'attributes') {
          if (sub.attrSet !== null && record.attributeName != null && sub.attrSet.has(record.attributeName)) {
            matched.push(record)
          }
        }
      }
      if (matched.length === 0) continue
      if (sub.filter !== undefined && !sub.filter(matched)) continue
      sub.onMutation(matched)
    } catch {
      // Isolate individual subscriber errors so other subscribers still flush.
    }
  }
}

function scheduleFlush(): void {
  if (scheduled) return
  if (typeof requestAnimationFrame === 'function') {
    let flushedSync = false
    scheduled = true
    const id = requestAnimationFrame(() => {
      flushedSync = true
      rafId = null
      flush()
    })
    if (!flushedSync && scheduled) {
      rafId = id
    }
    return
  }
  if (typeof queueMicrotask === 'function') {
    scheduled = true
    queueMicrotask(flush)
    return
  }
  flush()
}

function onBodyMutations(records?: MutationRecord[]): void {
  if (subscribers.size === 0) return
  if (hasUnfilteredTrigger) {
    if (pendingRecords.length > 0) pendingRecords = []
    scheduleFlush()
    return
  }
  if (
    isDocumentHidden()
    || !Array.isArray(records)
    || records.length === 0
    || pendingRecords.length + records.length > MAX_PENDING_RECORDS
  ) {
    pendingRecords = []
    hasUnfilteredTrigger = true
  } else {
    for (const record of records) pendingRecords.push(record)
  }
  scheduleFlush()
}

function disconnectObserver(): void {
  sharedObserver?.disconnect()
  sharedObserver = null
  observedBody = null
  observedCtor = null
  observedConfigKey = ''
  detachVisibilityListener()
  cancelScheduledFlush()
}

function syncObserver(): void {
  if (subscribers.size === 0) {
    disconnectObserver()
    return
  }
  if (
    typeof document === 'undefined'
    || document.body === null
    || document.body === undefined
    || typeof MutationObserver !== 'function'
  ) {
    disconnectObserver()
    return
  }

  let needChildList = false
  const attrs = new Set<string>()
  for (const sub of subscribers) {
    if (sub.childList) needChildList = true
    if (sub.attrSet !== null) {
      for (const attr of sub.attrSet) attrs.add(attr)
    }
  }
  if (!needChildList && attrs.size === 0) {
    needChildList = true
  }

  const sortedAttrs = [...attrs].sort()
  const configKey = `${needChildList ? '1' : '0'}|${sortedAttrs.join(',')}`
  const bodyChanged = observedBody !== document.body
  const ctorChanged = observedCtor !== MutationObserver

  attachVisibilityListener()

  if (sharedObserver !== null && !bodyChanged && !ctorChanged && observedConfigKey === configKey) {
    return
  }

  let drainedRecords: MutationRecord[] = []
  if (sharedObserver !== null) {
    if (typeof sharedObserver.takeRecords === 'function') {
      try {
        drainedRecords = sharedObserver.takeRecords()
      } catch {
        drainedRecords = []
      }
    }
    sharedObserver.disconnect()
  }
  if (sharedObserver === null || ctorChanged) {
    sharedObserver = new MutationObserver(onBodyMutations)
    observedCtor = MutationObserver
  }
  observedBody = document.body
  observedConfigKey = configKey

  const observeOptions: MutationObserverInit = { subtree: true }
  if (needChildList) observeOptions.childList = true
  if (sortedAttrs.length > 0) {
    observeOptions.attributes = true
    observeOptions.attributeFilter = sortedAttrs
  }
  sharedObserver.observe(document.body, observeOptions)

  if (drainedRecords.length > 0) {
    onBodyMutations(drainedRecords)
  }
}

/**
 * Subscribe to batched `document.body` mutations. Returns an unsubscribe
 * function. When the last subscriber unsubscribes, the underlying
 * `MutationObserver` is disconnected and any pending frame flush is cancelled.
 */
export function subscribeBodyMutations(options: BodyObserverSubscription): () => void {
  if (
    typeof document === 'undefined'
    || document.body === null
    || document.body === undefined
    || typeof MutationObserver !== 'function'
  ) {
    return () => {}
  }

  const attrList = options.attributes !== undefined && options.attributes.length > 0
    ? new Set(options.attributes)
    : null
  const childList = options.childList ?? (attrList === null)

  const entry: InternalSubscription = {
    childList,
    attrSet: attrList,
    filter: options.filter,
    onMutation: options.onMutation,
  }
  subscribers.add(entry)
  syncObserver()

  let active = true
  return () => {
    if (!active) return
    active = false
    subscribers.delete(entry)
    syncObserver()
  }
}

function nodeMatchesOrContains(node: Node | null | undefined, selector: string, checkAncestors: boolean): boolean {
  if (node === null || node === undefined) return false
  const el = node as Element
  try {
    if (typeof el.matches === 'function' && el.matches(selector)) return true
    if (checkAncestors && typeof el.closest === 'function' && el.closest(selector) !== null) return true
    if (typeof el.querySelector === 'function' && el.querySelector(selector) !== null) return true
  } catch {
    return false
  }
  return false
}

function nodeMatchesSelfOrAncestor(node: Node | null | undefined, selector: string, checkAncestors: boolean): boolean {
  if (node === null || node === undefined) return false
  const el = node as Element
  try {
    if (typeof el.matches === 'function' && el.matches(selector)) return true
    if (checkAncestors && typeof el.closest === 'function' && el.closest(selector) !== null) return true
  } catch {
    return false
  }
  return false
}

/**
 * Returns `true` if any `MutationRecord` in `records` targets an element
 * matching `selector` (or an ancestor when `checkAncestors` is set), or adds /
 * removes a node matching or containing `selector`.
 */
export function mutationTouchesSelector(
  records: readonly MutationRecord[],
  selector: string,
  opts?: { checkAncestors?: boolean },
): boolean {
  const checkAncestors = opts?.checkAncestors === true
  for (const record of records) {
    if (nodeMatchesSelfOrAncestor(record.target, selector, checkAncestors)) return true
    if (record.type === 'childList') {
      if (record.addedNodes != null) {
        for (const node of Array.from(record.addedNodes)) {
          if (nodeMatchesOrContains(node, selector, false)) return true
        }
      }
      if (record.removedNodes != null) {
        for (const node of Array.from(record.removedNodes)) {
          if (nodeMatchesOrContains(node, selector, false)) return true
        }
      }
    }
  }
  return false
}
