type ZenToastTone = 'neutral' | 'info' | 'caution' | 'danger' | 'positive'

interface ZenToastOptions {
  readonly message: string
  readonly tone?: ZenToastTone | undefined
  readonly durationMs?: number | undefined
  readonly source?: string | undefined
  readonly doc?: Document | undefined
}

interface ActiveToast {
  readonly el: HTMLElement
  readonly source: string
  readonly timer: ReturnType<typeof setTimeout> | undefined
}

const DEFAULT_TOAST_DURATION_MS = 3500
const SVG_NS = 'http://www.w3.org/2000/svg'

const activeByDoc = new WeakMap<object, ActiveToast>()

function createToneIcon(doc: Document, tone: ZenToastTone): HTMLElement {
  const wrap = doc.createElement('span')
  wrap.className = 'zr-u-toast-icon'
  wrap.setAttribute('aria-hidden', 'true')
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.6')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')

  const add = (tag: string, attrs: Record<string, string>): void => {
    const node = doc.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
    svg.appendChild(node)
  }

  if (tone === 'caution') {
    add('path', { d: 'M7.1 2.4 1.6 12a1 1 0 0 0 .9 1.5h11a1 1 0 0 0 .9-1.5L8.9 2.4a1 1 0 0 0-1.8 0Z' })
    add('path', { d: 'M8 6v2.8M8 11.2h.01' })
  } else if (tone === 'danger') {
    add('path', { d: 'M5.2 2h5.6L14 5.2v5.6L10.8 14H5.2L2 10.8V5.2L5.2 2Z' })
    add('path', { d: 'M8 5.2v3.3M8 11h.01' })
  } else if (tone === 'positive') {
    add('circle', { cx: '8', cy: '8', r: '6' })
    add('path', { d: 'm5.5 8.1 1.7 1.7 3.3-3.5' })
  } else {
    add('circle', { cx: '8', cy: '8', r: '6' })
    add('path', { d: 'M8 7.3v3.5M8 5.2h.01' })
  }

  wrap.appendChild(svg)
  return wrap
}

function resolveDoc(doc?: Document): Document | undefined {
  if (doc !== undefined) return doc
  return typeof document !== 'undefined' ? document : undefined
}

function teardownEntry(doc: Document, entry: ActiveToast): void {
  if (entry.timer !== undefined) clearTimeout(entry.timer)
  try {
    entry.el.remove()
  } catch {
  }
  if (activeByDoc.get(doc) === entry) {
    activeByDoc.delete(doc)
  }
}

export function clearZenToast(source?: string, doc?: Document): void {
  const targetDoc = resolveDoc(doc)
  if (targetDoc === undefined) return
  const current = activeByDoc.get(targetDoc)
  if (current === undefined) return
  if (source !== undefined && current.source !== source) return
  teardownEntry(targetDoc, current)
}

export function showZenToast(options: ZenToastOptions): () => void {
  const targetDoc = resolveDoc(options.doc)
  if (targetDoc === undefined || targetDoc.body === null || targetDoc.body === undefined) {
    return () => {}
  }

  const prev = activeByDoc.get(targetDoc)
  if (prev !== undefined) {
    teardownEntry(targetDoc, prev)
  }

  const tone: ZenToastTone = options.tone ?? 'neutral'
  const source = options.source ?? 'zen-toast'
  const durationMs = options.durationMs ?? DEFAULT_TOAST_DURATION_MS

  const el = targetDoc.createElement('div')
  el.className = 'zr-u-toast'
  el.dataset.zenRemote = source
  el.dataset.tone = tone
  el.setAttribute('role', 'status')
  el.setAttribute('aria-live', 'polite')

  if (typeof targetDoc.createElementNS === 'function' && typeof el.appendChild === 'function') {
    el.appendChild(createToneIcon(targetDoc, tone))
    const textEl = targetDoc.createElement('span')
    textEl.className = 'zr-u-toast-text'
    textEl.textContent = options.message
    el.appendChild(textEl)
  } else {
    el.textContent = options.message
  }

  targetDoc.body.appendChild(el)

  let entry: ActiveToast
  const timer = Number.isFinite(durationMs) && durationMs > 0
    ? setTimeout(() => {
        if (activeByDoc.get(targetDoc) === entry) {
          teardownEntry(targetDoc, entry)
        }
      }, durationMs)
    : undefined

  entry = { el, source, timer }
  activeByDoc.set(targetDoc, entry)

  return () => {
    if (activeByDoc.get(targetDoc) === entry) {
      teardownEntry(targetDoc, entry)
    }
  }
}
