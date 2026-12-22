export interface BodyMutationSubscriber {
  /** Fast predicate run per MutationRecord; callback is skipped if no record matches. */
  match: (record: MutationRecord) => boolean
  /** Invoked at most once per animation frame with the matching records. */
  onMutations: (records: MutationRecord[]) => void
  /** Optional synchronous callback run inside the MutationObserver microtask (for zero-flicker DOM marking). */
  onImmediate?: (records: MutationRecord[]) => void
  /** Attribute names this subscriber cares about (merged into the shared observer filter). */
  attributeFilter?: readonly string[]
}

const subscribers = new Set<BodyMutationSubscriber>()
let observer: MutationObserver | null = null
let pendingRecords: MutationRecord[] = []
let wildcardPending = false
let scheduled = false
let rafId = 0

function collectAttributeFilter(): string[] {
  const attrs = new Set<string>()
  for (const sub of subscribers) {
    if (!sub.attributeFilter) continue
    for (const attr of sub.attributeFilter) attrs.add(attr)
  }
  return Array.from(attrs)
}

function flush(): void {
  scheduled = false
  rafId = 0
  const hasWildcard = wildcardPending
  wildcardPending = false
  if ((pendingRecords.length === 0 && !hasWildcard) || subscribers.size === 0) {
    pendingRecords = []
    return
  }
  const batch = pendingRecords
  pendingRecords = []
  for (const sub of Array.from(subscribers)) {
    if (!subscribers.has(sub)) continue
    if (hasWildcard && batch.length === 0) {
      sub.onMutations([])
      continue
    }
    const matched: MutationRecord[] = []
    for (const rec of batch) {
      if (sub.match(rec)) matched.push(rec)
    }
    if (matched.length > 0 || hasWildcard) sub.onMutations(matched)
  }
}

function scheduleFlush(): void {
  if (scheduled) return
  scheduled = true
  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(flush)
  } else {
    flush()
  }
}

function reconnectObserver(): void {
  if (observer !== null) {
    observer.disconnect()
    observer = null
  }
  if (subscribers.size === 0) {
    pendingRecords = []
    wildcardPending = false
    if (rafId !== 0 && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
    }
    rafId = 0
    scheduled = false
    return
  }
  if (typeof document === 'undefined' || document.body === null || typeof MutationObserver !== 'function') {
    return
  }
  const attributeFilter = collectAttributeFilter()
  observer = new MutationObserver((records) => {
    if (records && typeof (records as Iterable<MutationRecord>)[Symbol.iterator] === 'function') {
      const list = Array.from(records)
      if (list.length > 0) {
        for (const sub of Array.from(subscribers)) {
          if (sub.onImmediate && subscribers.has(sub)) sub.onImmediate(list)
        }
        for (const rec of list) pendingRecords.push(rec)
      } else {
        wildcardPending = true
      }
    } else {
      wildcardPending = true
    }
    scheduleFlush()
  })
  const init: MutationObserverInit = { childList: true, subtree: true }
  if (attributeFilter.length > 0) {
    init.attributes = true
    init.attributeFilter = attributeFilter
  }
  observer.observe(document.body, init)
}

/**
 * Subscribe to the single shared frame-batched document.body MutationObserver.
 * Returns an unsubscribe function that disconnects the observer when unused.
 */
export function subscribeBodyMutations(subscriber: BodyMutationSubscriber): () => void {
  subscribers.add(subscriber)
  reconnectObserver()
  return () => {
    if (!subscribers.delete(subscriber)) return
    reconnectObserver()
  }
}

/**
 * Helper to check whether a childList MutationRecord touches any element matching `selector`
 * (either the mutation target or any added/removed Element node).
 */
export function recordTouchesSelector(record: MutationRecord, selector: string): boolean {
  if (record.type !== 'childList') return false
  const target = record.target
  if (target instanceof Element && (target.matches(selector) || target.closest(selector) !== null)) {
    return true
  }
  for (const node of record.addedNodes) {
    if (node instanceof Element && (node.matches(selector) || node.querySelector(selector) !== null)) {
      return true
    }
  }
  for (const node of record.removedNodes) {
    if (node instanceof Element && (node.matches(selector) || node.querySelector(selector) !== null)) {
      return true
    }
  }
  return false
}
