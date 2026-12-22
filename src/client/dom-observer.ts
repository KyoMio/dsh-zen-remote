export type DomMutationTarget = 'body' | 'documentElement'

export interface DomMutationSubscription {
  /** Target root to observe; defaults to `'body'`. */
  readonly target?: DomMutationTarget | undefined
  /** Explicit root node override (primarily for isolated tests). */
  readonly root?: Node | undefined
  /** Explicit document override; defaults to global `document`. */
  readonly document?: Document | undefined
  /**
   * Element selectors of interest for `childList` additions and removals.
   * Matches both the mutated element itself and any descendant within an
   * added or removed subtree (such as portal wrappers). For detached
   * `removedNodes`, descendant/combinator selectors also fall back to their
   * extracted subject compound selector so detached subtrees still match.
   */
  readonly selectors?: readonly string[] | undefined
  /**
   * Ancestor/container selectors matched against `record.target` (via
   * `matches` / `closest`) for `childList` mutations occurring inside a
   * relevant container.
   */
  readonly targetSelectors?: readonly string[] | undefined
  /** Attribute names to observe and match on `attributes` records. */
  readonly attributes?: readonly string[] | undefined
  /**
   * Optional selector filter matched against `record.target` (via
   * `matches` / `closest`) for `attributes` records. When omitted, any
   * element mutating one of `attributes` matches.
   */
  readonly attributeTargetSelectors?: readonly string[] | undefined
  /** Synchronous callback invoked inside the `MutationObserver` microtask. */
  readonly onMutation: (records: readonly MutationRecord[]) => void
}

interface CompiledSelector {
  readonly raw: string
  readonly removedSubjects: readonly string[]
}

interface Subscriber {
  readonly selectors: readonly CompiledSelector[]
  readonly targetSelectors: readonly string[]
  readonly attributes: ReadonlySet<string>
  readonly attributeTargetSelectors: readonly string[]
  readonly onMutation: (records: readonly MutationRecord[]) => void
}

interface RootHub {
  readonly root: Node
  readonly subscribers: Set<Subscriber>
  observer: MutationObserver | null
  attributeFilterKey: string | null
}

const hubsByRoot = new WeakMap<Node, RootHub>()

function isElementNode(node: Node | null | undefined): node is Element {
  if (node === null || node === undefined || typeof node !== 'object') return false
  const nodeType = (node as { nodeType?: unknown }).nodeType
  if (typeof nodeType === 'number') return nodeType === 1
  const tagName = (node as { tagName?: unknown }).tagName
  return typeof tagName === 'string' && !tagName.startsWith('#')
}

function safeMatches(el: Element, selector: string): boolean {
  const matches = (el as Partial<Element>).matches
  if (typeof matches !== 'function') return false
  try {
    return matches.call(el, selector)
  } catch {
    return false
  }
}

function safeQuerySelector(el: Element, selector: string): Element | null {
  const querySelector = (el as Partial<Element>).querySelector
  if (typeof querySelector !== 'function') return null
  try {
    return querySelector.call(el, selector)
  } catch {
    return null
  }
}

function safeClosest(el: Element, selector: string): Element | null {
  const closest = (el as Partial<Element>).closest
  if (typeof closest === 'function') {
    try {
      return closest.call(el, selector)
    } catch {
      return null
    }
  }
  let cur: Element | null = el
  while (cur !== null) {
    if (safeMatches(cur, selector)) return cur
    cur = cur.parentElement ?? null
  }
  return null
}

function matchesElementOrSubtree(el: Element, selector: string): boolean {
  return safeMatches(el, selector) || safeQuerySelector(el, selector) !== null
}

function splitTopLevelSelectors(selectorList: string): string[] {
  const parts: string[] = []
  let parenDepth = 0
  let bracketDepth = 0
  let quote: string | null = null
  let escaped = false
  let start = 0

  for (let i = 0; i < selectorList.length; i += 1) {
    const ch = selectorList[i]
    if (ch === undefined) continue
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      continue
    }
    if (ch === '(') {
      parenDepth += 1
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1
    } else if (ch === '[') {
      bracketDepth += 1
    } else if (ch === ']' && bracketDepth > 0) {
      bracketDepth -= 1
    } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const slice = selectorList.slice(start, i).trim()
      if (slice.length > 0) parts.push(slice)
      start = i + 1
    }
  }

  const tail = selectorList.slice(start).trim()
  if (tail.length > 0) parts.push(tail)
  return parts
}

/**
 * Extracts the rightmost compound selector (subject) from each top-level
 * selector in a CSS selector list. When a node is detached in `removedNodes`,
 * descendant/child combinators against former ancestors always return `false`;
 * matching the subject selector preserves removal detection without false
 * negatives. Bare universal subjects (`*`) are omitted so wildcard selectors
 * do not match unrelated removed elements.
 */
export function extractSubjectSelectors(selectorList: string): string[] {
  const subjects: string[] = []
  const seen = new Set<string>()

  for (const single of splitTopLevelSelectors(selectorList)) {
    let parenDepth = 0
    let bracketDepth = 0
    let quote: string | null = null
    let escaped = false
    let lastCombinatorEnd = -1

    for (let i = 0; i < single.length; i += 1) {
      const ch = single[i]
      if (ch === undefined) continue
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\') {
        escaped = true
        continue
      }
      if (quote !== null) {
        if (ch === quote) quote = null
        continue
      }
      if (ch === '"' || ch === '\'') {
        quote = ch
        continue
      }
      if (ch === '(') {
        parenDepth += 1
      } else if (ch === ')' && parenDepth > 0) {
        parenDepth -= 1
      } else if (ch === '[') {
        bracketDepth += 1
      } else if (ch === ']' && bracketDepth > 0) {
        bracketDepth -= 1
      } else if (parenDepth === 0 && bracketDepth === 0) {
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '>' || ch === '+' || ch === '~') {
          lastCombinatorEnd = i + 1
        }
      }
    }

    if (lastCombinatorEnd <= 0) continue
    const subject = single.slice(lastCombinatorEnd).trim()
    if (subject.length === 0 || subject === '*') continue
    if (!seen.has(subject)) {
      seen.add(subject)
      subjects.push(subject)
    }
  }

  return subjects
}

function compileSelectors(selectors: readonly string[] | undefined): readonly CompiledSelector[] {
  if (selectors === undefined || selectors.length === 0) return []
  return selectors.map((raw) => ({
    raw,
    removedSubjects: extractSubjectSelectors(raw),
  }))
}

interface ParsedBatch {
  readonly addedElements: Element[]
  readonly removedElements: Element[]
  readonly childListTargets: Set<Element>
  readonly attrMutations: Array<{ readonly target: Element; readonly attributeName: string }>
}

function parseBatch(records: readonly MutationRecord[]): ParsedBatch {
  const addedElements: Element[] = []
  const removedElements: Element[] = []
  const childListTargets = new Set<Element>()
  const attrMutations: Array<{ readonly target: Element; readonly attributeName: string }> = []

  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]
    if (record === undefined) continue
    if (record.type === 'childList') {
      if (isElementNode(record.target)) {
        childListTargets.add(record.target)
      }
      const added = record.addedNodes
      if (added !== undefined && added !== null) {
        for (let j = 0; j < added.length; j += 1) {
          const node = added[j]
          if (isElementNode(node)) addedElements.push(node)
        }
      }
      const removed = record.removedNodes
      if (removed !== undefined && removed !== null) {
        for (let j = 0; j < removed.length; j += 1) {
          const node = removed[j]
          if (isElementNode(node)) removedElements.push(node)
        }
      }
    } else if (record.type === 'attributes') {
      const attrName = record.attributeName
      if (typeof attrName === 'string' && isElementNode(record.target)) {
        attrMutations.push({ target: record.target, attributeName: attrName })
      }
    }
  }

  return { addedElements, removedElements, childListTargets, attrMutations }
}

function matchesAnyTarget(el: Element, selectors: readonly string[]): boolean {
  for (let i = 0; i < selectors.length; i += 1) {
    const sel = selectors[i]
    if (sel !== undefined && safeClosest(el, sel) !== null) return true
  }
  return false
}

function matchesSubscriber(sub: Subscriber, batch: ParsedBatch): boolean {
  if (sub.attributes.size > 0 && batch.attrMutations.length > 0) {
    for (let i = 0; i < batch.attrMutations.length; i += 1) {
      const entry = batch.attrMutations[i]
      if (entry === undefined) continue
      if (!sub.attributes.has(entry.attributeName)) continue
      if (sub.attributeTargetSelectors.length === 0 || matchesAnyTarget(entry.target, sub.attributeTargetSelectors)) {
        return true
      }
    }
  }

  if (sub.targetSelectors.length > 0 && batch.childListTargets.size > 0) {
    for (const target of batch.childListTargets) {
      if (matchesAnyTarget(target, sub.targetSelectors)) return true
    }
  }

  if (sub.selectors.length > 0) {
    for (let i = 0; i < batch.addedElements.length; i += 1) {
      const el = batch.addedElements[i]
      if (el === undefined) continue
      for (let j = 0; j < sub.selectors.length; j += 1) {
        const compiled = sub.selectors[j]
        if (compiled !== undefined && matchesElementOrSubtree(el, compiled.raw)) {
          return true
        }
      }
    }

    for (let i = 0; i < batch.removedElements.length; i += 1) {
      const el = batch.removedElements[i]
      if (el === undefined) continue
      for (let j = 0; j < sub.selectors.length; j += 1) {
        const compiled = sub.selectors[j]
        if (compiled === undefined) continue
        if (matchesElementOrSubtree(el, compiled.raw)) return true
        for (let k = 0; k < compiled.removedSubjects.length; k += 1) {
          const subject = compiled.removedSubjects[k]
          if (subject !== undefined && matchesElementOrSubtree(el, subject)) return true
        }
      }
    }
  }

  return false
}

function dispatchRecords(hub: RootHub, records: readonly MutationRecord[] | undefined): void {
  if (hub.subscribers.size === 0) return

  // Lightweight unit-test mocks sometimes invoke the MutationObserver callback
  // directly with no arguments (`cb()`); treat non-array input as a full-batch
  // wake-up while real browser MutationRecord[] batches stay strictly filtered.
  if (!Array.isArray(records)) {
    const snapshot = [...hub.subscribers]
    for (const sub of snapshot) {
      if (hub.subscribers.has(sub)) sub.onMutation([])
    }
    return
  }

  if (records.length === 0) return
  const batch = parseBatch(records)
  if (
    batch.addedElements.length === 0
    && batch.removedElements.length === 0
    && batch.childListTargets.size === 0
    && batch.attrMutations.length === 0
  ) {
    return
  }

  const snapshot = [...hub.subscribers]
  for (const sub of snapshot) {
    if (!hub.subscribers.has(sub)) continue
    if (matchesSubscriber(sub, batch)) {
      sub.onMutation(records)
    }
  }
}

function computeAttributeFilter(subscribers: ReadonlySet<Subscriber>): string[] {
  const attrs = new Set<string>()
  for (const sub of subscribers) {
    for (const attr of sub.attributes) attrs.add(attr)
  }
  return [...attrs].sort()
}

function buildObserveInit(attributeFilter: readonly string[]): MutationObserverInit {
  if (attributeFilter.length === 0) {
    return { childList: true, subtree: true }
  }
  return {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [...attributeFilter],
  }
}

function drainPending(observer: MutationObserver): MutationRecord[] {
  if (typeof observer.takeRecords !== 'function') return []
  try {
    const records = observer.takeRecords()
    return Array.isArray(records) ? records : []
  } catch {
    return []
  }
}

function syncHubObserver(hub: RootHub, dispatchTarget?: ReadonlySet<Subscriber>): void {
  if (hub.subscribers.size === 0) {
    const existing = hub.observer
    if (existing !== null) {
      drainPending(existing)
      existing.disconnect()
      hub.observer = null
      hub.attributeFilterKey = null
    }
    hubsByRoot.delete(hub.root)
    return
  }

  const nextAttrs = computeAttributeFilter(hub.subscribers)
  const nextKey = nextAttrs.join('\0')
  if (hub.observer !== null && hub.attributeFilterKey === nextKey) return

  let pending: MutationRecord[] = []
  if (hub.observer !== null) {
    pending = drainPending(hub.observer)
    hub.observer.disconnect()
  } else {
    hub.observer = new MutationObserver((records) => {
      dispatchRecords(hub, records)
    })
  }

  hub.attributeFilterKey = nextKey
  hub.observer.observe(hub.root, buildObserveInit(nextAttrs))

  if (pending.length > 0) {
    if (dispatchTarget === undefined) {
      dispatchRecords(hub, pending)
    } else {
      const batch = parseBatch(pending)
      for (const sub of dispatchTarget) {
        if (!hub.subscribers.has(sub)) continue
        if (matchesSubscriber(sub, batch)) sub.onMutation(pending)
      }
    }
  }
}

function resolveRoot(options: DomMutationSubscription): Node | null {
  if (options.root !== undefined) return options.root
  const doc = options.document ?? (typeof document === 'undefined' ? undefined : document)
  if (doc === undefined || doc === null) return null
  if (options.target === 'documentElement') return doc.documentElement ?? null
  return doc.body ?? null
}

/**
 * Subscribes to the shared filtered `MutationObserver` for the target root
 * (`document.body` by default, or `document.documentElement`).
 *
 * Returns an idempotent unsubscribe function. When the last subscriber for a
 * root unsubscribes, pending records are drained and the underlying observer
 * is disconnected automatically.
 */
export function subscribeDomMutations(options: DomMutationSubscription): () => void {
  if (typeof MutationObserver !== 'function') return () => {}
  const root = resolveRoot(options)
  if (root === null) return () => {}

  let hub = hubsByRoot.get(root)
  if (hub === undefined) {
    hub = {
      root,
      subscribers: new Set<Subscriber>(),
      observer: null,
      attributeFilterKey: null,
    }
    hubsByRoot.set(root, hub)
  }

  const sub: Subscriber = {
    selectors: compileSelectors(options.selectors),
    targetSelectors: options.targetSelectors ? [...options.targetSelectors] : [],
    attributes: new Set(options.attributes ?? []),
    attributeTargetSelectors: options.attributeTargetSelectors ? [...options.attributeTargetSelectors] : [],
    onMutation: options.onMutation,
  }

  const previousSubscribers = new Set(hub.subscribers)
  hub.subscribers.add(sub)
  syncHubObserver(hub, previousSubscribers)

  let active = true
  return () => {
    if (!active) return
    active = false
    hub.subscribers.delete(sub)
    syncHubObserver(hub)
  }
}
