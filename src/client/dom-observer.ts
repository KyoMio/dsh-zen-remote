/**
 * Shared DOM MutationObserver dispatcher for client effects and React hooks.
 *
 * Replaces per-effect and per-hook `document.body` / `document.documentElement`
 * subtree observers with one shared observer per root, filtering records before
 * invoking subscribers synchronously inside the observer microtask (never
 * deferred behind rAF, preserving first-frame layout invariants).
 */

export interface DomMutationSubscription {
  /** Attribute names this subscriber watches (unioned into the shared observer's attributeFilter). */
  attributes?: readonly string[]
  /** Return true when a MutationRecord is relevant to this subscriber. */
  match?: (record: MutationRecord) => boolean
  /** Invoked synchronously at most once per mutation batch when any record matches. */
  onMutation: () => void
}

export function isElementNode(node: Node | null | undefined): node is Element {
  return node !== null && node !== undefined && node.nodeType === 1
}

export function elementMatchesOrContains(node: Node | null | undefined, selector: string): boolean {
  if (!isElementNode(node)) return false
  if (typeof node.matches !== 'function') return true
  if (node.matches(selector)) return true
  if (typeof node.querySelector === 'function' && node.querySelector(selector) !== null) return true
  return false
}

export function recordTargetInside(record: MutationRecord, selector: string): boolean {
  const target = record.target
  if (!isElementNode(target)) return false
  if (typeof target.closest === 'function') return target.closest(selector) !== null
  if (typeof target.matches === 'function') return target.matches(selector)
  return true
}

export function recordTouchesSelector(
  record: MutationRecord,
  nodeSelector: string,
  targetSelector?: string,
): boolean {
  if (record.type !== 'childList') return false
  if (targetSelector !== undefined && recordTargetInside(record, targetSelector)) return true
  for (const node of record.addedNodes) {
    if (elementMatchesOrContains(node, nodeSelector)) return true
  }
  for (const node of record.removedNodes) {
    if (elementMatchesOrContains(node, nodeSelector)) return true
  }
  return false
}

interface RootObserverPool {
  observer: MutationObserver | null
  target: Node | null
  attrKey: string
  subscribers: Set<DomMutationSubscription>
}

function createPool(): RootObserverPool {
  return {
    observer: null,
    target: null,
    attrKey: '',
    subscribers: new Set(),
  }
}

const bodyPool = createPool()
const documentPool = createPool()

function collectAttributes(subscribers: Set<DomMutationSubscription>): string[] {
  const attrs = new Set<string>()
  for (const sub of subscribers) {
    if (sub.attributes === undefined) continue
    for (const name of sub.attributes) attrs.add(name)
  }
  return [...attrs].sort()
}

function recordMatchesSubscriber(sub: DomMutationSubscription, record: MutationRecord): boolean {
  if (record.type === 'attributes') {
    if (sub.attributes === undefined || sub.attributes.length === 0) return false
    const attrName = record.attributeName
    if (attrName !== null && !sub.attributes.includes(attrName)) return false
  }
  return sub.match === undefined ? true : sub.match(record)
}

function dispatchPool(pool: RootObserverPool, records?: MutationRecord[]): void {
  const snapshot = [...pool.subscribers]
  for (const sub of snapshot) {
    if (!pool.subscribers.has(sub)) continue
    let relevant = !Array.isArray(records) || records.length === 0
    if (!relevant && Array.isArray(records)) {
      for (let i = 0; i < records.length; i += 1) {
        const record = records[i]
        if (record !== undefined && recordMatchesSubscriber(sub, record)) {
          relevant = true
          break
        }
      }
    }
    if (!relevant) continue
    try {
      sub.onMutation()
    } catch {
    }
  }
}

function syncPool(pool: RootObserverPool, target: Node | null): void {
  if (pool.subscribers.size === 0 || target === null || typeof MutationObserver !== 'function') {
    pool.observer?.disconnect()
    pool.observer = null
    pool.target = null
    pool.attrKey = ''
    return
  }
  const attrs = collectAttributes(pool.subscribers)
  const nextKey = attrs.join(',')
  if (pool.observer !== null && pool.target === target && pool.attrKey === nextKey) {
    return
  }
  pool.observer?.disconnect()
  const observer = new MutationObserver((records) => {
    dispatchPool(pool, records)
  })
  const init: MutationObserverInit = attrs.length > 0
    ? { childList: true, subtree: true, attributes: true, attributeFilter: attrs }
    : { childList: true, subtree: true }
  observer.observe(target, init)
  pool.observer = observer
  pool.target = target
  pool.attrKey = nextKey
}

function subscribePool(
  pool: RootObserverPool,
  getTarget: () => Node | null,
  sub: DomMutationSubscription,
): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver !== 'function') {
    return () => {}
  }
  const target = getTarget()
  if (target === null) {
    return () => {}
  }
  pool.subscribers.add(sub)
  syncPool(pool, target)
  let active = true
  return () => {
    if (!active) return
    active = false
    pool.subscribers.delete(sub)
    syncPool(pool, pool.subscribers.size > 0 ? getTarget() : null)
  }
}

export function subscribeBodyMutations(sub: DomMutationSubscription): () => void {
  return subscribePool(bodyPool, () => (typeof document === 'undefined' ? null : document.body ?? null), sub)
}

export function subscribeDocumentMutations(sub: DomMutationSubscription): () => void {
  return subscribePool(documentPool, () => (typeof document === 'undefined' ? null : document.documentElement ?? null), sub)
}
