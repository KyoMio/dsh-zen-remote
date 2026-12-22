/**
 * Shared client DOM observation hub: attaches at most one `MutationObserver`
 * to `document.body` and coalesces incoming mutation batches into a single
 * `requestAnimationFrame` pass so streaming transcript updates do not fan out
 * across multiple synchronous subtree observers.
 */

export interface DomObserverSubscription {
  readonly childList?: boolean
  readonly attributes?: readonly string[]
  /**
   * Optional batch filter. When provided, `onMutation` is skipped for batches
   * where `match(records)` returns `false`. Synthetic empty batches (used by
   * manual unit-test triggers) bypass `match` so tests can drive a sync tick.
   */
  readonly match?: (records: readonly MutationRecord[]) => boolean
  readonly onMutation: (records: readonly MutationRecord[]) => void
}

interface HubEntry {
  readonly childList: boolean
  readonly attributes: readonly string[]
  readonly match: ((records: readonly MutationRecord[]) => boolean) | undefined
  readonly onMutation: (records: readonly MutationRecord[]) => void
}

const CHAT_FLOW_ANCESTOR_SELECTOR = '[data-chat-flow], [data-chat-flow-kind]'

function isElementLike(node: unknown): node is Element {
  if (node === null || typeof node !== 'object') return false
  const candidate = node as Partial<Element> & { nodeType?: unknown }
  if (typeof candidate.nodeType === 'number') return candidate.nodeType === 1
  return typeof candidate.matches === 'function' || typeof candidate.getAttribute === 'function'
}

function asElement(node: Node | null | undefined): Element | null {
  if (node === null || node === undefined) return null
  if (isElementLike(node)) return node
  const parent = node.parentNode
  return isElementLike(parent) ? parent : null
}

function elementMatches(el: Element, selector: string): boolean {
  return typeof el.matches === 'function' && el.matches(selector)
}

function elementClosest(el: Element, selector: string): Element | null {
  if (typeof el.closest === 'function') return el.closest(selector)
  let cur: Node | null = el
  while (cur !== null && isElementLike(cur)) {
    if (elementMatches(cur, selector)) return cur
    cur = cur.parentNode
  }
  return null
}

function elementContainsSelector(el: Element, selector: string): boolean {
  if (elementMatches(el, selector)) return true
  return typeof el.querySelector === 'function' && el.querySelector(selector) !== null
}

/**
 * Returns true when `node` sits inside the conversation chat flow. Used to
 * skip unrelated chrome/modal/composer scans during active token streaming.
 */
export function isChatFlowTarget(node: Node | null | undefined): boolean {
  const el = asElement(node)
  if (el === null) return false
  return elementClosest(el, CHAT_FLOW_ANCESTOR_SELECTOR) !== null
}

export interface SelectorMatchOptions {
  readonly skipChatFlow?: boolean
  readonly includeAttributes?: readonly string[]
}

/**
 * Checks whether any mutation record in `records` touches an element matching
 * `selector` (either via `target`, `addedNodes`, or `removedNodes`).
 */
export function recordsTouchSelector(
  records: readonly MutationRecord[],
  selector: string,
  options?: SelectorMatchOptions,
): boolean {
  const skipChatFlow = options?.skipChatFlow === true
  const includeAttrs = options?.includeAttributes
  for (const record of records) {
    if (record.type === 'attributes') {
      if (includeAttrs === undefined) continue
      const attr = record.attributeName
      if (attr === null || !includeAttrs.includes(attr)) continue
      const targetEl = asElement(record.target)
      if (targetEl !== null && elementClosest(targetEl, selector) !== null) return true
      continue
    }
    if (record.type !== 'childList') continue
    if (skipChatFlow && isChatFlowTarget(record.target)) continue
    const targetEl = asElement(record.target)
    if (targetEl !== null && elementClosest(targetEl, selector) !== null) return true
    const added = record.addedNodes
    if (added !== undefined && added !== null) {
      for (let i = 0; i < added.length; i += 1) {
        const node = added[i]
        if (isElementLike(node) && elementContainsSelector(node, selector)) return true
      }
    }
    const removed = record.removedNodes
    if (removed !== undefined && removed !== null) {
      for (let i = 0; i < removed.length; i += 1) {
        const node = removed[i]
        if (isElementLike(node) && elementContainsSelector(node, selector)) return true
      }
    }
  }
  return false
}

/**
 * Checks whether any `attributes` mutation record changes one of `names`,
 * optionally restricted to targets matching `targetSelector`.
 */
export function recordsTouchAttributes(
  records: readonly MutationRecord[],
  names: readonly string[],
  targetSelector?: string,
): boolean {
  for (const record of records) {
    if (record.type !== 'attributes') continue
    const attr = record.attributeName
    if (attr === null || !names.includes(attr)) continue
    if (targetSelector === undefined) return true
    const targetEl = asElement(record.target)
    if (targetEl !== null && elementMatches(targetEl, targetSelector)) return true
  }
  return false
}

const subscribers = new Set<HubEntry>()
let observer: MutationObserver | null = null
let observedBody: Node | null = null
let observedSignature = ''
let frameId: number | null = null
let pendingRecords: MutationRecord[] = []
let pendingSynthetic = false

function computeObserverConfig(): { init: MutationObserverInit; signature: string } {
  let childList = false
  const attrs = new Set<string>()
  for (const entry of subscribers) {
    if (entry.childList) childList = true
    for (const name of entry.attributes) attrs.add(name)
  }
  const attrList = [...attrs].sort()
  const init: MutationObserverInit = { subtree: true }
  if (childList) init.childList = true
  if (attrList.length > 0) {
    init.attributes = true
    init.attributeFilter = attrList
  }
  const signature = `${childList ? '1' : '0'}:${attrList.join(',')}`
  return { init, signature }
}

function flush(): void {
  frameId = null
  const records = pendingRecords
  const synthetic = pendingSynthetic
  pendingRecords = []
  pendingSynthetic = false
  if (subscribers.size === 0) return

  for (const entry of [...subscribers]) {
    if (!subscribers.has(entry)) continue
    if (!synthetic && entry.match !== undefined && !entry.match(records)) continue
    entry.onMutation(records)
  }
  // Discard mutations synchronously produced by subscriber callbacks during
  // this frame pass so self-writes do not schedule a redundant next frame.
  if (observer !== null && typeof observer.takeRecords === 'function') {
    observer.takeRecords()
  }
}

function onRecords(records?: MutationRecord[]): void {
  if (!Array.isArray(records) || records.length === 0) {
    pendingSynthetic = true
  } else {
    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i]
      if (rec !== undefined) pendingRecords.push(rec)
    }
  }
  if (typeof requestAnimationFrame === 'function') {
    if (frameId === null) {
      frameId = requestAnimationFrame(flush)
    }
  } else {
    flush()
  }
}

function teardownObserver(): void {
  if (frameId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(frameId)
  }
  frameId = null
  pendingRecords = []
  pendingSynthetic = false
  if (observer !== null) {
    observer.disconnect()
    observer = null
  }
  observedBody = null
  observedSignature = ''
}

function syncObserver(): void {
  if (subscribers.size === 0) {
    teardownObserver()
    return
  }
  if (typeof document === 'undefined' || document.body === null || typeof MutationObserver !== 'function') {
    teardownObserver()
    return
  }
  const { init, signature } = computeObserverConfig()
  if (init.childList !== true && init.attributes !== true) {
    teardownObserver()
    return
  }
  const body = document.body
  if (observer !== null && observedBody === body && observedSignature === signature) return
  if (observer !== null) observer.disconnect()
  observer = new MutationObserver(onRecords)
  observer.observe(body, init)
  observedBody = body
  observedSignature = signature
}

/**
 * Subscribe to the shared `document.body` `MutationObserver` hub.
 * Returns an unsubscribe function that detaches the shared observer once the
 * last subscriber leaves.
 */
export function subscribeDomObserver(subscription: DomObserverSubscription): () => void {
  if (typeof document === 'undefined' || document.body === null || typeof MutationObserver !== 'function') {
    return () => {}
  }
  const entry: HubEntry = {
    childList: subscription.childList === true,
    attributes: subscription.attributes ?? [],
    match: subscription.match,
    onMutation: subscription.onMutation,
  }
  subscribers.add(entry)
  syncObserver()
  return () => {
    if (!subscribers.delete(entry)) return
    syncObserver()
  }
}
