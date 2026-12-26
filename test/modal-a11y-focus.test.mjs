import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

// ── Minimal interactive DOM for runtime focus-trap & keyboard tests ──

class FakeElement {
  constructor(tag, doc, attrs = {}) {
    this.tagName = tag.toUpperCase()
    this.ownerDocument = doc
    this.parentElement = null
    this.parentNode = null
    this.children = []
    this.attributes = new Map()
    this.style = {}
    this.inert = false
    this.isConnected = false
    this.listeners = new Map()
    this.id = ''
    this.innerHTML = ''
    this.textContent = ''
    for (const [k, v] of Object.entries(attrs)) {
      if (v === false || v === undefined || v === null) continue
      this.setAttribute(k, v === true ? '' : String(v))
    }
  }

  setAttribute(name, value) {
    const key = name.toLowerCase()
    const str = String(value)
    this.attributes.set(key, str)
    if (key === 'id') this.id = str
    if (key === 'inert') this.inert = true
  }

  getAttribute(name) {
    const val = this.attributes.get(name.toLowerCase())
    return val === undefined ? null : val
  }

  hasAttribute(name) {
    return this.attributes.has(name.toLowerCase())
  }

  removeAttribute(name) {
    const key = name.toLowerCase()
    this.attributes.delete(key)
    if (key === 'inert') this.inert = false
  }

  appendChild(child) {
    if (child.parentElement) child.remove()
    child.parentElement = this
    child.parentNode = this
    this.children.push(child)
    child._setConnected(this.isConnected)
    return child
  }

  remove() {
    if (this.parentElement) {
      const idx = this.parentElement.children.indexOf(this)
      if (idx !== -1) this.parentElement.children.splice(idx, 1)
      this.parentElement = null
      this.parentNode = null
    }
    this._setConnected(false)
  }

  _setConnected(connected) {
    this.isConnected = connected
    for (const child of this.children) child._setConnected(connected)
  }

  contains(node) {
    if (node === null || node === undefined) return false
    let cur = node
    while (cur !== null && cur !== undefined) {
      if (cur === this) return true
      cur = cur.parentElement ?? null
    }
    return false
  }

  focus() {
    if (!this.isConnected) return
    this.ownerDocument.activeElement = this
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(fn)
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn)
  }

  dispatchEvent(event) {
    const set = this.listeners.get(event.type)
    if (!set) return
    for (const fn of [...set]) fn(event)
  }

  matchesSimpleFocusable() {
    const tag = this.tagName
    if (tag === 'A' || tag === 'AREA') return this.hasAttribute('href')
    if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA') return !this.hasAttribute('disabled')
    if (tag === 'INPUT') return !this.hasAttribute('disabled') && this.getAttribute('type') !== 'hidden'
    if (tag === 'SUMMARY' || tag === 'IFRAME') return true
    if (this.hasAttribute('contenteditable') && this.getAttribute('contenteditable') !== 'false') return true
    if (this.hasAttribute('tabindex') && this.getAttribute('tabindex') !== '-1') return true
    return false
  }

  querySelectorAll() {
    const out = []
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matchesSimpleFocusable()) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
}

class FakeDocument {
  constructor() {
    this.body = new FakeElement('body', this)
    this.body.isConnected = true
    this.activeElement = this.body
    this.listeners = new Map()
  }

  createElement(tag, attrs = {}) {
    return new FakeElement(tag, this, attrs)
  }

  querySelector() {
    return null
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(fn)
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn)
  }

  listenerCount(type) {
    return this.listeners.get(type)?.size ?? 0
  }

  dispatchKey(key, extra = {}) {
    let defaultPrevented = false
    let propagationStopped = false
    const event = {
      type: 'keydown',
      key,
      shiftKey: Boolean(extra.shiftKey),
      preventDefault() { defaultPrevented = true },
      stopPropagation() { propagationStopped = true },
      get defaultPrevented() { return defaultPrevented },
      get propagationStopped() { return propagationStopped },
    }
    const set = this.listeners.get('keydown')
    if (set) {
      for (const fn of [...set]) fn(event)
    }
    return event
  }
}

// ── Lightweight React hook runner for .client-build modules ──

const transpiledFactoryCache = new Map()

function getTranspiledFactory(full) {
  let factory = transpiledFactoryCache.get(full)
  if (factory) return factory
  const tsSrc = readFileSync(full, 'utf8')
  const { outputText } = ts.transpileModule(tsSrc, {
    fileName: full,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  })
  factory = new Function('require', 'module', 'exports', outputText)
  transpiledFactoryCache.set(full, factory)
  return factory
}

function loadClientA11yModules() {
  const hookState = {
    instances: new Map(),
    activeId: null,
    cursor: 0,
  }

  function getInstance(id) {
    if (!hookState.instances.has(id)) {
      hookState.instances.set(id, { slots: [], pendingEffects: new Map() })
    }
    return hookState.instances.get(id)
  }

  function depsChanged(prev, next) {
    if (prev === undefined || next === undefined) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i++) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  const fakeReact = {
    useRef(initial) {
      const inst = getInstance(hookState.activeId)
      const idx = hookState.cursor++
      if (!(idx in inst.slots)) inst.slots[idx] = { current: initial }
      return inst.slots[idx]
    },
    useState(initial) {
      const inst = getInstance(hookState.activeId)
      const idx = hookState.cursor++
      if (!(idx in inst.slots)) {
        inst.slots[idx] = { current: typeof initial === 'function' ? initial() : initial }
      }
      const slot = inst.slots[idx]
      return [slot.current, (next) => { slot.current = typeof next === 'function' ? next(slot.current) : next }]
    },
    useCallback(fn, deps) {
      const inst = getInstance(hookState.activeId)
      const idx = hookState.cursor++
      const prev = inst.slots[idx]
      if (!prev || prev.kind !== 'callback' || depsChanged(prev.deps, deps)) {
        inst.slots[idx] = { kind: 'callback', deps, value: fn }
      }
      return inst.slots[idx].value
    },
    useMemo(fn, deps) {
      const inst = getInstance(hookState.activeId)
      const idx = hookState.cursor++
      const prev = inst.slots[idx]
      if (!prev || prev.kind !== 'memo' || depsChanged(prev.deps, deps)) {
        inst.slots[idx] = { kind: 'memo', deps, value: fn() }
      }
      return inst.slots[idx].value
    },
    useId() {
      const inst = getInstance(hookState.activeId)
      const idx = hookState.cursor++
      if (!inst.slots[idx]) inst.slots[idx] = { kind: 'id', value: `zr-test-${idx}` }
      return inst.slots[idx].value
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      getInstance(hookState.activeId)
      hookState.cursor++
      return getSnapshot()
    },
    useEffect(fn, deps) {
      const inst = getInstance(hookState.activeId)
      const idx = hookState.cursor++
      const prev = inst.slots[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.pendingEffects.set(idx, { idx, fn, deps })
      }
    },
    useLayoutEffect(fn, deps) {
      fakeReact.useEffect(fn, deps)
    },
  }

  const fakeJsxRuntime = {
    jsx(type, props) {
      return { type, props }
    },
    jsxs(type, props) {
      return { type, props }
    },
  }

  const moduleCache = new Map()
  function loadTs(relPath) {
    const full = path.join(root, 'src', relPath)
    if (moduleCache.has(full)) return moduleCache.get(full).exports
    const mod = { exports: {} }
    moduleCache.set(full, mod)
    const fn = getTranspiledFactory(full)
    const localRequire = (spec) => {
      if (spec === 'react') return fakeReact
      if (spec === 'react/jsx-runtime') return fakeJsxRuntime
      if (spec === '@deepseek-ai/dsh-client-ui-primitives') {
        return new Proxy({}, { get: () => () => null })
      }
      if (spec.startsWith('.')) {
        const resolved = path.relative(path.join(root, 'src'), path.resolve(path.dirname(full), spec))
        return loadTs(resolved)
      }
      return require(spec)
    }
    fn(localRequire, mod, mod.exports)
    return mod.exports
  }

  const useFocusTrapMod = loadTs('client/a11y/useFocusTrap.ts')
  const modalDialogMod = loadTs('client/a11y/ModalDialog.tsx')

  function renderOnly(id, renderFn) {
    const inst = getInstance(id)
    hookState.activeId = id
    hookState.cursor = 0
    const result = renderFn()
    hookState.activeId = null
    return result
  }

  function flushEffects(id) {
    const inst = getInstance(id)
    const pending = [...inst.pendingEffects.values()]
    inst.pendingEffects.clear()
    for (const eff of pending) {
      const prev = inst.slots[eff.idx]
      if (prev && typeof prev.cleanup === 'function') prev.cleanup()
      const cleanup = eff.fn()
      inst.slots[eff.idx] = { deps: eff.deps, cleanup }
    }
  }

  function renderInstance(id, renderFn) {
    const result = renderOnly(id, renderFn)
    flushEffects(id)
    return result
  }

  function unmountInstance(id) {
    const inst = hookState.instances.get(id)
    if (!inst) return
    for (const slot of inst.slots) {
      if (slot && typeof slot.cleanup === 'function') slot.cleanup()
    }
    hookState.instances.delete(id)
  }

  return { useFocusTrapMod, modalDialogMod, loadTs, renderOnly, flushEffects, renderInstance, unmountInstance }
}

function withFakeGlobals(doc, fn) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  globalThis.document = doc
  globalThis.window = {
    getComputedStyle: (el) => ({
      display: el.style?.display ?? 'block',
      visibility: el.style?.visibility ?? 'visible',
    }),
  }
  try {
    return fn()
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
  }
}

function collectTreeNodes(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectTreeNodes(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.props?.children !== undefined) collectTreeNodes(node.props.children, predicate, out)
  return out
}

function treeText(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(treeText).join('')
  if (node && typeof node === 'object' && node.props?.children !== undefined) return treeText(node.props.children)
  return ''
}

function findShareSheet(tree) {
  return collectTreeNodes(
    tree,
    (n) => typeof n.type === 'function'
      && typeof n.props?.onConfirm === 'function'
      && typeof n.props?.onClose === 'function',
  )[0]
}

function findInfoAction(tree, label) {
  return collectTreeNodes(
    tree,
    (n) => n.type === 'button' && n.props?.['data-mobile-nav'] === 'info-action' && treeText(n).includes(label),
  )[0]
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve()
}

function createMobileInfoHarness(t, opts = {}) {
  const doc = new FakeDocument()
  const windowListeners = new Map()
  const phoneListeners = new Set()
  const phoneMedia = {
    matches: true,
    addEventListener(_type, fn) { phoneListeners.add(fn) },
    removeEventListener(_type, fn) { phoneListeners.delete(fn) },
  }
  const windowStub = {
    getComputedStyle: (el) => ({
      display: el.style?.display ?? 'block',
      visibility: el.style?.visibility ?? 'visible',
    }),
    matchMedia(query) {
      if (query === '(max-width: 767px)') return phoneMedia
      return { matches: false, addEventListener() {}, removeEventListener() {} }
    },
    addEventListener(type, fn) {
      const set = windowListeners.get(type) ?? new Set()
      set.add(fn)
      windowListeners.set(type, set)
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn)
    },
    devicePixelRatio: 1,
  }

  // Delayed history traversal: back()/go() only enqueue a navigation; the
  // popstate event is delivered by flushPopstate(), like a real browser.
  const entries = [{ state: null }]
  let historyIndex = 0
  const pendingNavigations = []
  const historyCalls = { back: 0, go: [] }
  const historyStub = {
    pushState(state) {
      entries.length = historyIndex + 1
      entries.push({ state })
      historyIndex += 1
    },
    back() {
      historyCalls.back += 1
      pendingNavigations.push(-1)
    },
    go(delta) {
      historyCalls.go.push(delta)
      pendingNavigations.push(delta)
    },
  }
  if (opts.disableHistoryGo) delete historyStub.go

  const prevDoc = globalThis.document
  const prevWindow = globalThis.window
  const prevHistory = globalThis.history
  const prevLocation = globalThis.location
  const prevMutationObserver = globalThis.MutationObserver
  const prevFetch = globalThis.fetch
  let fetchImpl = opts.fetch ?? (() => Promise.reject(new Error('unexpected fetch in MobileSessionInfo test')))

  globalThis.document = doc
  globalThis.window = windowStub
  globalThis.history = historyStub
  globalThis.location = { href: 'https://example.test/' }
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  }
  globalThis.fetch = (...args) => fetchImpl(...args)

  const { loadTs, renderOnly, flushEffects, renderInstance, unmountInstance, useFocusTrapMod } = loadClientA11yModules()
  const infoMod = loadTs('client/MobileSessionInfo.tsx')
  const historyMod = loadTs('client/history-nav.ts')
  const sessionId = 'session-1'
  const shares = {
    getSnapshot: () => ({ role: 'host', ready: false, entries: [] }),
    subscribe: () => () => {},
    setRole() {},
    refresh: async () => true,
    share: async () => ({ ok: true }),
    unshare: async () => ({ ok: true }),
    unshareAll: async () => ({ ok: true }),
  }
  const props = {
    sessionId,
    useSessions: (selector) => selector({
      byId: { [sessionId]: { id: sessionId, displayTitle: 'Demo', cwd: '' } },
      projectionsBySession: {},
    }),
    useProjection: () => undefined,
    forkSession: async (id) => id,
    openSession() {},
    renameSession: () => undefined,
    archiveSession: async () => {},
    downloadSessionLog: async () => {},
    useJobs: (selector) => selector({ rows: {} }),
    watchRows: () => () => {},
    shares,
    t: (key) => key,
  }
  const mountedIds = new Set()
  const renderInfo = (id = 'info', overrides = {}) => {
    mountedIds.add(id)
    return renderInstance(id, () => infoMod.MobileSessionInfo({ ...props, ...overrides }))
  }
  const render = () => renderInfo('info')
  const renderOnlyInfo = (id = 'info', overrides = {}) => {
    mountedIds.add(id)
    return renderOnly(id, () => infoMod.MobileSessionInfo({ ...props, ...overrides }))
  }
  const unmountInfo = (id = 'info') => {
    mountedIds.delete(id)
    unmountInstance(id)
  }
  const emitWindow = (type) => {
    for (const fn of [...(windowListeners.get(type) ?? [])]) fn({ type })
  }
  const setPhone = (matches) => {
    phoneMedia.matches = matches
    for (const fn of [...phoneListeners]) fn({ matches })
  }
  const flushPopstate = () => {
    for (const delta of pendingNavigations.splice(0)) {
      historyIndex = Math.max(0, Math.min(entries.length - 1, historyIndex + delta))
      const event = { state: entries[historyIndex].state }
      for (const fn of [...(windowListeners.get('popstate') ?? [])]) fn(event)
    }
  }
  const systemBack = () => {
    historyStub.back()
    flushPopstate()
  }
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    for (const id of [...mountedIds]) unmountInstance(id)
    mountedIds.clear()
    globalThis.document = prevDoc
    globalThis.window = prevWindow
    globalThis.history = prevHistory
    globalThis.location = prevLocation
    globalThis.MutationObserver = prevMutationObserver
    globalThis.fetch = prevFetch
  }
  if (t) t.after(cleanup)
  return {
    doc,
    render,
    renderInfo,
    renderOnlyInfo,
    flushInfoEffects: (id = 'info') => flushEffects(id),
    unmountInfo,
    emitWindow,
    setPhone,
    flushPopstate,
    systemBack,
    setFetch(impl) { fetchImpl = impl },
    cleanup,
    infoMod,
    loadTs,
    historyMod,
    useFocusTrapMod,
    historyCalls,
  }
}

test('useFocusTrap: initial focus, Tab/Shift+Tab wrapping, disabled/hidden/inert skip, Escape + busy lock, and focus restoration', () => {
  const doc = new FakeDocument()
  const trigger = doc.createElement('button', { id: 'trigger' })
  doc.body.appendChild(trigger)
  trigger.focus()
  assert.equal(doc.activeElement, trigger)

  const dialog = doc.createElement('div', { id: 'dialog', role: 'dialog', 'aria-modal': 'true' })
  const disabledBtn = doc.createElement('button', { id: 'disabled', disabled: true })
  const hiddenBtn = doc.createElement('button', { id: 'hidden', hidden: true })
  const inertWrap = doc.createElement('div', { inert: true })
  const inertBtn = doc.createElement('button', { id: 'inert-btn' })
  inertWrap.appendChild(inertBtn)
  const firstBtn = doc.createElement('button', { id: 'first' })
  const midInput = doc.createElement('input', { id: 'mid', type: 'text' })
  const hiddenInput = doc.createElement('input', { id: 'hidden-input', type: 'hidden' })
  const displayNoneBtn = doc.createElement('button', { id: 'none-btn' })
  displayNoneBtn.style.display = 'none'
  const lastBtn = doc.createElement('button', { id: 'last' })

  dialog.appendChild(disabledBtn)
  dialog.appendChild(hiddenBtn)
  dialog.appendChild(inertWrap)
  dialog.appendChild(firstBtn)
  dialog.appendChild(midInput)
  dialog.appendChild(hiddenInput)
  dialog.appendChild(displayNoneBtn)
  dialog.appendChild(lastBtn)
  doc.body.appendChild(dialog)

  const { useFocusTrapMod, renderInstance, unmountInstance } = loadClientA11yModules()
  const containerRef = { current: dialog }
  let escapeCalls = 0
  let busy = true

  withFakeGlobals(doc, () => {
    const render = () => renderInstance('modal-1', () => {
      useFocusTrapMod.useFocusTrap(containerRef, {
        active: true,
        onEscape: () => { escapeCalls += 1 },
        escapeDisabled: busy,
      })
    })

    render()
    assert.equal(useFocusTrapMod.getActiveFocusTrapCount(), 1)
    assert.equal(doc.activeElement, firstBtn, 'initial focus skips disabled/hidden/inert and lands on first visible enabled control')

    // Shift+Tab from first wraps to last
    const shiftTab = doc.dispatchKey('Tab', { shiftKey: true })
    assert.equal(shiftTab.defaultPrevented, true)
    assert.equal(doc.activeElement, lastBtn, 'Shift+Tab wraps from first to last')

    // Tab from last wraps to first
    const tab = doc.dispatchKey('Tab')
    assert.equal(tab.defaultPrevented, true)
    assert.equal(doc.activeElement, firstBtn, 'Tab wraps from last to first')

    // Escape while busy (escapeDisabled: true) is suppressed
    const escBusy = doc.dispatchKey('Escape')
    assert.equal(escBusy.defaultPrevented, false)
    assert.equal(escapeCalls, 0, 'busy lock suppresses Escape dismissal')

    // Clear busy lock and re-render (does not re-push trap or lose focus)
    midInput.focus()
    busy = false
    render()
    assert.equal(useFocusTrapMod.getActiveFocusTrapCount(), 1)
    assert.equal(doc.activeElement, midInput, 're-render updating escapeDisabled keeps current focus')

    const escReady = doc.dispatchKey('Escape')
    assert.equal(escReady.defaultPrevented, true)
    assert.equal(escapeCalls, 1, 'Escape invokes onEscape once busy lock clears')

    // Unmount restores focus to trigger and cleans up listener + stack
    unmountInstance('modal-1')
    assert.equal(useFocusTrapMod.getActiveFocusTrapCount(), 0)
    assert.equal(doc.listenerCount('keydown'), 0)
    assert.equal(doc.activeElement, trigger, 'focus restores to invoking trigger on unmount')
  })
})

test('useFocusTrap: nested modal handoff (GatewayWizard parent + child WizardCard) prevents parent from hijacking Tab or Escape', () => {
  const doc = new FakeDocument()
  const pageTrigger = doc.createElement('button', { id: 'open-wizard' })
  doc.body.appendChild(pageTrigger)
  pageTrigger.focus()

  const parentModal = doc.createElement('div', { id: 'parent-wizard' })
  const parentClose = doc.createElement('button', { id: 'parent-close' })
  const openChildBtn = doc.createElement('button', { id: 'open-child-card' })
  parentModal.appendChild(parentClose)
  parentModal.appendChild(openChildBtn)
  doc.body.appendChild(parentModal)

  const childModal = doc.createElement('div', { id: 'child-card' })
  const childFirst = doc.createElement('button', { id: 'child-first' })
  const childLast = doc.createElement('button', { id: 'child-last' })
  childModal.appendChild(childFirst)
  childModal.appendChild(childLast)

  const { useFocusTrapMod, renderInstance, unmountInstance } = loadClientA11yModules()
  const parentRef = { current: parentModal }
  const childRef = { current: childModal }
  let parentEscapes = 0
  let childEscapes = 0

  withFakeGlobals(doc, () => {
    // 1. Open parent wizard modal
    renderInstance('parent', () => {
      useFocusTrapMod.useFocusTrap(parentRef, {
        active: true,
        onEscape: () => { parentEscapes += 1 },
      })
    })
    assert.equal(useFocusTrapMod.getActiveFocusTrapCount(), 1)
    assert.equal(doc.activeElement, parentClose)

    // User focuses the button inside parent that opens the child modal
    openChildBtn.focus()
    assert.equal(doc.activeElement, openChildBtn)

    // 2. Open child WizardCard on top of parent
    doc.body.appendChild(childModal)
    renderInstance('child', () => {
      useFocusTrapMod.useFocusTrap(childRef, {
        active: true,
        onEscape: () => { childEscapes += 1 },
      })
    })
    assert.equal(useFocusTrapMod.getActiveFocusTrapCount(), 2)
    assert.equal(doc.activeElement, childFirst, 'opening child modal moves focus into child')

    // 3. Shift+Tab and Tab stay strictly inside child — parent does NOT hijack
    const shiftTab = doc.dispatchKey('Tab', { shiftKey: true })
    assert.equal(shiftTab.defaultPrevented, true)
    assert.equal(doc.activeElement, childLast, 'Shift+Tab wraps inside child modal')

    const tab = doc.dispatchKey('Tab')
    assert.equal(tab.defaultPrevented, true)
    assert.equal(doc.activeElement, childFirst, 'Tab wraps inside child modal without parent interference')

    // 4. Escape closes ONLY the child modal, NOT the parent
    const escChild = doc.dispatchKey('Escape')
    assert.equal(escChild.defaultPrevented, true)
    assert.equal(childEscapes, 1, 'child Escape handler runs')
    assert.equal(parentEscapes, 0, 'parent Escape handler must NOT run while child is on top')

    // 5. Unmount child modal -> restores focus to openChildBtn inside parent, parent resumes top of stack
    unmountInstance('child')
    childModal.remove()
    assert.equal(useFocusTrapMod.getActiveFocusTrapCount(), 1)
    assert.equal(doc.activeElement, openChildBtn, 'closing child restores focus to triggering button inside parent')

    // Parent Tab wrapping and Escape now work again
    const parentTab = doc.dispatchKey('Tab')
    assert.equal(parentTab.defaultPrevented, true)
    assert.equal(doc.activeElement, parentClose, 'parent resumes Tab wrapping after child closes')

    const escParent = doc.dispatchKey('Escape')
    assert.equal(escParent.defaultPrevented, true)
    assert.equal(parentEscapes, 1, 'parent Escape handler resumes after child closes')

    // 6. Unmount parent -> restores focus to original page trigger
    unmountInstance('parent')
    assert.equal(useFocusTrapMod.getActiveFocusTrapCount(), 0)
    assert.equal(doc.activeElement, pageTrigger, 'closing parent restores focus to page trigger')
  })
})

test('useFocusTrap: unmounting a parent trap does not steal focus from the child trap on top', () => {
  const doc = new FakeDocument()
  const pageTrigger = doc.createElement('button', { id: 'page-trigger' })
  doc.body.appendChild(pageTrigger)
  pageTrigger.focus()

  const parentModal = doc.createElement('div', { id: 'parent-modal' })
  const parentFirst = doc.createElement('button', { id: 'parent-first' })
  const openChildBtn = doc.createElement('button', { id: 'open-child' })
  parentModal.appendChild(parentFirst)
  parentModal.appendChild(openChildBtn)
  doc.body.appendChild(parentModal)

  const childModal = doc.createElement('div', { id: 'child-modal' })
  const childFirst = doc.createElement('button', { id: 'child-first' })
  childModal.appendChild(childFirst)
  doc.body.appendChild(childModal)

  const { useFocusTrapMod, renderInstance, unmountInstance } = loadClientA11yModules()
  const parentRef = { current: parentModal }
  const childRef = { current: childModal }
  let childEscapes = 0

  withFakeGlobals(doc, () => {
    renderInstance('parent', () => {
      useFocusTrapMod.useFocusTrap(parentRef, { active: true, onEscape: () => {} })
    })
    assert.equal(doc.activeElement, parentFirst)

    openChildBtn.focus()
    renderInstance('child', () => {
      useFocusTrapMod.useFocusTrap(childRef, { active: true, onEscape: () => { childEscapes += 1 } })
    })
    assert.equal(doc.activeElement, childFirst, 'child modal owns focus while open')
    assert.equal(useFocusTrapMod.getActiveFocusTrapCount(), 2)

    // Parent unmounts while the child is still on top: its cleanup must not
    // restore focus to the parent's invoking trigger over the live child.
    unmountInstance('parent')
    assert.equal(useFocusTrapMod.getActiveFocusTrapCount(), 1)
    assert.equal(doc.activeElement, childFirst, 'non-topmost parent unmount leaves child focus untouched')

    const esc = doc.dispatchKey('Escape')
    assert.equal(esc.defaultPrevented, true, 'child trap still owns Escape after the parent unmount')
    assert.equal(childEscapes, 1)

    unmountInstance('child')
    assert.equal(useFocusTrapMod.getActiveFocusTrapCount(), 0)
  })
})

test('useFocusTrap: disconnected previous focus falls back to the parent trap first focusable or its container', () => {
  const doc = new FakeDocument()
  const pageTrigger = doc.createElement('button', { id: 'page-trigger' })
  doc.body.appendChild(pageTrigger)
  pageTrigger.focus()

  const parentModal = doc.createElement('div', { id: 'parent-modal' })
  const parentFirst = doc.createElement('button', { id: 'parent-first' })
  const openChildBtn = doc.createElement('button', { id: 'open-child' })
  parentModal.appendChild(parentFirst)
  parentModal.appendChild(openChildBtn)
  doc.body.appendChild(parentModal)

  const childModal = doc.createElement('div', { id: 'child-modal' })
  const childFirst = doc.createElement('button', { id: 'child-first' })
  childModal.appendChild(childFirst)
  doc.body.appendChild(childModal)

  const { useFocusTrapMod, renderInstance, unmountInstance } = loadClientA11yModules()
  withFakeGlobals(doc, () => {
    renderInstance('parent', () => {
      useFocusTrapMod.useFocusTrap({ current: parentModal }, { active: true })
    })
    openChildBtn.focus()
    renderInstance('child', () => {
      useFocusTrapMod.useFocusTrap({ current: childModal }, { active: true })
    })
    assert.equal(doc.activeElement, childFirst)

    // The element focused before the child opened disappears while the child
    // is still open; closing the child must fall back to the parent trap.
    openChildBtn.remove()
    unmountInstance('child')
    assert.equal(useFocusTrapMod.getActiveFocusTrapCount(), 1)
    assert.equal(doc.activeElement, parentFirst, 'fallback focuses the first focusable in the parent trap')
    unmountInstance('parent')

    // Same fallback, but the parent container has no focusable child: it gets
    // tabindex="-1" and receives focus itself.
    const parentBare = doc.createElement('div', { id: 'parent-bare' })
    doc.body.appendChild(parentBare)
    const triggerBare = doc.createElement('button', { id: 'trigger-bare' })
    doc.body.appendChild(triggerBare)
    triggerBare.focus()
    renderInstance('parent-bare', () => {
      useFocusTrapMod.useFocusTrap({ current: parentBare }, { active: true })
    })
    assert.equal(doc.activeElement, parentBare, 'bare parent trap focuses its container')
    assert.equal(parentBare.getAttribute('tabindex'), '-1')

    triggerBare.focus()
    const childBare = doc.createElement('div', { id: 'child-bare' })
    const childBareFirst = doc.createElement('button', { id: 'child-bare-first' })
    childBare.appendChild(childBareFirst)
    doc.body.appendChild(childBare)
    renderInstance('child-bare', () => {
      useFocusTrapMod.useFocusTrap({ current: childBare }, { active: true })
    })
    assert.equal(doc.activeElement, childBareFirst)

    parentBare.removeAttribute('tabindex')
    triggerBare.remove()
    unmountInstance('child-bare')
    assert.equal(doc.activeElement, parentBare, 'fallback focuses a parent container without focusables')
    assert.equal(parentBare.getAttribute('tabindex'), '-1', 'fallback adds tabindex="-1" to the parent container')
    unmountInstance('parent-bare')
  })
})

test('useFocusTrap: fallback reads the live parent containerRef after the parent replaces its DOM node', () => {
  const doc = new FakeDocument()
  const pageTrigger = doc.createElement('button', { id: 'page-trigger' })
  doc.body.appendChild(pageTrigger)
  pageTrigger.focus()

  const parentA = doc.createElement('div', { id: 'parent-a' })
  const parentAFirst = doc.createElement('button', { id: 'parent-a-first' })
  const openChildBtn = doc.createElement('button', { id: 'open-child' })
  parentA.appendChild(parentAFirst)
  parentA.appendChild(openChildBtn)
  doc.body.appendChild(parentA)

  const parentB = doc.createElement('div', { id: 'parent-b' })
  const parentBFirst = doc.createElement('button', { id: 'parent-b-first' })
  parentB.appendChild(parentBFirst)
  doc.body.appendChild(parentB)

  const childModal = doc.createElement('div', { id: 'child-modal' })
  const childFirst = doc.createElement('button', { id: 'child-first' })
  childModal.appendChild(childFirst)
  doc.body.appendChild(childModal)

  const { useFocusTrapMod, renderInstance, unmountInstance } = loadClientA11yModules()
  const parentRef = { current: parentA }
  withFakeGlobals(doc, () => {
    renderInstance('parent', () => {
      useFocusTrapMod.useFocusTrap(parentRef, { active: true })
    })
    openChildBtn.focus()
    renderInstance('child', () => {
      useFocusTrapMod.useFocusTrap({ current: childModal }, { active: true })
    })
    assert.equal(doc.activeElement, childFirst)

    // Parent replaces its DOM node while the child is open; the trap entry
    // must read parentRef.current live, not the stale mount-time node.
    parentA.remove()
    parentRef.current = parentB
    unmountInstance('child')
    assert.equal(useFocusTrapMod.getActiveFocusTrapCount(), 1)
    assert.equal(doc.activeElement, parentBFirst, 'focus falls back into the replaced parent container')
    unmountInstance('parent')
    assert.equal(useFocusTrapMod.getActiveFocusTrapCount(), 0)
  })
})

test('useFocusTrap: an uncommitted render cannot change the live escapeDisabled listener', () => {
  const doc = new FakeDocument()
  const container = doc.createElement('div', { id: 'trap-container' })
  doc.body.appendChild(container)
  const containerRef = { current: container }
  const { useFocusTrapMod, renderOnly, flushEffects, renderInstance, unmountInstance } = loadClientA11yModules()
  let escapeDisabled = false
  let escapes = 0

  withFakeGlobals(doc, () => {
    const render = () => useFocusTrapMod.useFocusTrap(containerRef, {
      active: true,
      onEscape: () => { escapes += 1 },
      escapeDisabled,
    })

    renderInstance('trap', render)
    escapeDisabled = true
    // Render the new prop but do NOT commit its effects, like a concurrent
    // render that is thrown away before commit.
    renderOnly('trap', render)

    const uncommitted = doc.dispatchKey('Escape')
    assert.equal(uncommitted.defaultPrevented, true, 'old committed escapeDisabled=false still owns the listener')
    assert.equal(escapes, 1)

    flushEffects('trap')
    const committed = doc.dispatchKey('Escape')
    assert.equal(committed.defaultPrevented, false, 'committed escapeDisabled=true takes effect')
    assert.equal(escapes, 1)
    unmountInstance('trap')
  })
})

test('ModalDialog renders dialog semantics, respects closeDisabled on backdrop click, and stops dialog click propagation', () => {
  const doc = new FakeDocument()
  const { modalDialogMod, renderInstance, unmountInstance } = loadClientA11yModules()

  withFakeGlobals(doc, () => {
    let closed = 0
    const tree = renderInstance('modal-dialog', () =>
      modalDialogMod.ModalDialog({
        'aria-label': 'Settings preview',
        backdropProps: { 'data-zen-remote': 'wizard-modal' },
        dialogClassName: 'zr-wizard-modalDialog',
        closeDisabled: true,
        onClose: () => { closed += 1 },
        children: 'body',
      }),
    )

    assert.equal(tree.type, 'div')
    assert.equal(tree.props['data-zen-remote'], 'wizard-modal')
    const dialogEl = tree.props.children
    assert.equal(dialogEl.props.role, 'dialog')
    assert.equal(dialogEl.props['aria-modal'], 'true')
    assert.equal(dialogEl.props['aria-label'], 'Settings preview')
    assert.equal(dialogEl.props.tabIndex, -1)
    assert.equal(dialogEl.props.className, 'zr-wizard-modalDialog')

    // Backdrop click blocked while closeDisabled is true
    const target = {}
    tree.props.onClick({ target, currentTarget: target, defaultPrevented: false })
    assert.equal(closed, 0, 'backdrop click is suppressed when closeDisabled is true')

    // Dialog interior click stops propagation
    let stopped = false
    dialogEl.props.onClick({ stopPropagation: () => { stopped = true } })
    assert.equal(stopped, true)

    // Re-render with closeDisabled: false -> backdrop click closes
    const treeOpen = renderInstance('modal-dialog', () =>
      modalDialogMod.ModalDialog({
        'aria-labelledby': 'title-id',
        closeDisabled: false,
        onClose: () => { closed += 1 },
        children: 'body',
      }),
    )
    assert.equal(treeOpen.props.children.props['aria-labelledby'], 'title-id')
    treeOpen.props.onClick({ target, currentTarget: target, defaultPrevented: false })
    assert.equal(closed, 1, 'backdrop click invokes onClose when not busy')

    unmountInstance('modal-dialog')
  })
})

test('ShareRangeSheet: Escape does not close while busy, and does close once idle', () => {
  const doc = new FakeDocument()
  const { loadTs, renderInstance, unmountInstance } = loadClientA11yModules()
  const sheetMod = loadTs('client/share/share-sheet.tsx')

  withFakeGlobals(doc, () => {
    let closes = 0
    const props = {
      t: (key) => key,
      onConfirm: () => {},
      onClose: () => { closes += 1 },
    }

    // Render busy=true: the trap is active, Escape must not close the sheet.
    renderInstance('share', () => sheetMod.ShareRangeSheet({ ...props, busy: true }))
    const busyEsc = doc.dispatchKey('Escape')
    assert.equal(closes, 0, 'Escape must not call onClose while busy')
    assert.equal(busyEsc.defaultPrevented, false)

    // Re-render busy=false: Escape now closes.
    renderInstance('share', () => sheetMod.ShareRangeSheet({ ...props, busy: false }))
    const idleEsc = doc.dispatchKey('Escape')
    assert.equal(closes, 1, 'Escape calls onClose when idle')
    assert.equal(idleEsc.defaultPrevented, true)
    unmountInstance('share')
  })
})

test('MobileNavOverlay: drawer tabindex fallback is removed on close, desktop switch, and unmount', () => {
  const { loadTs, renderInstance, unmountInstance } = loadClientA11yModules()
  const overlayMod = loadTs('client/MobileNavOverlay.tsx')

  const makeNode = (attrs = {}) => {
    const map = new Map(Object.entries(attrs))
    return {
      parentElement: null,
      setAttribute(name, value) { map.set(name.toLowerCase(), String(value)) },
      getAttribute(name) { const v = map.get(name.toLowerCase()); return v === undefined ? null : v },
      hasAttribute(name) { return map.has(name.toLowerCase()) },
      removeAttribute(name) { map.delete(name.toLowerCase()) },
      contains() { return false },
      querySelectorAll() { return [] },
      querySelector() { return null },
      focus() {},
      dataset: {},
      style: {},
    }
  }

  const drawer = makeNode()
  const frame = makeNode()
  const overlay = makeNode()
  overlay.parentElement = frame
  const observerCallbacks = []
  const mediaLists = new Map()
  const makeMedia = (query) => {
    const listeners = new Set()
    const list = {
      matches: query === '(max-width: 1023px)' || query === '(min-width: 768px) and (max-width: 1023px)',
      addEventListener(_type, fn) { listeners.add(fn) },
      removeEventListener(_type, fn) { listeners.delete(fn) },
      _set(matches) {
        list.matches = matches
        for (const fn of [...listeners]) fn({ matches })
      },
    }
    mediaLists.set(query, list)
    return list
  }
  // Phone+tablet range: both queries match until the window widens.
  makeMedia('(max-width: 1023px)')
  makeMedia('(min-width: 768px) and (max-width: 1023px)')
  makeMedia('(min-width: 768px) and (max-width: 1023px) and (max-height: 500px) and (orientation: landscape) and (pointer: coarse)')

  const doc = {
    documentElement: { dataset: {}, getAttribute: () => null },
    body: { children: [] },
    activeElement: null,
    querySelector(selector) {
      if (selector === '[data-shell-overlay]') return overlay
      if (selector.includes('_sidebarCol')) return drawer
      return null
    },
    addEventListener() {},
    removeEventListener() {},
    createElement: () => makeNode(),
  }
  const win = {
    matchMedia: (query) => mediaLists.get(query) ?? makeMedia(query),
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
  }

  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevMO = globalThis.MutationObserver
  globalThis.document = doc
  globalThis.window = win
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb }
    observe(_target, options) { observerCallbacks.push({ cb: this.cb, options }) }
    disconnect() {}
  }
  const notifyFrame = () => {
    for (const { cb, options } of [...observerCallbacks]) {
      if (options?.attributeFilter?.includes('data-sidebar-collapsed')) cb()
    }
  }
  try {
    // Layout effects can update state (frame sync), so settle with two passes.
    const render = () => {
      const first = renderInstance('overlay', () =>
        overlayMod.MobileNavOverlay({ toggleSidebar: () => {}, t: (k) => k }),
      )
      renderInstance('overlay', () =>
        overlayMod.MobileNavOverlay({ toggleSidebar: () => {}, t: (k) => k }),
      )
      return first
    }

    // Open on tablet with an empty drawer: fallback tabindex applied.
    render()
    assert.equal(drawer.getAttribute('tabindex'), '-1', 'empty drawer gets fallback tabindex while open')

    // Close the drawer: the attribute must be gone.
    frame.setAttribute('data-sidebar-collapsed', '')
    notifyFrame()
    render()
    assert.equal(drawer.hasAttribute('tabindex'), false, 'closing the drawer removes the fallback tabindex')

    // Re-open, then widen to desktop: attribute must be gone again.
    frame.removeAttribute('data-sidebar-collapsed')
    notifyFrame()
    render()
    assert.equal(drawer.getAttribute('tabindex'), '-1', 'reopened drawer gets fallback tabindex')
    mediaLists.get('(max-width: 1023px)')._set(false)
    mediaLists.get('(min-width: 768px) and (max-width: 1023px)')._set(false)
    render()
    assert.equal(drawer.hasAttribute('tabindex'), false, 'switching to desktop removes the fallback tabindex')

    // Back to tablet open, then unmount: cleanup must remove the attribute.
    mediaLists.get('(max-width: 1023px)')._set(true)
    mediaLists.get('(min-width: 768px) and (max-width: 1023px)')._set(true)
    render()
    assert.equal(drawer.getAttribute('tabindex'), '-1', 'tablet reopen restores fallback tabindex')
    unmountInstance('overlay')
    assert.equal(drawer.hasAttribute('tabindex'), false, 'unmounting removes the fallback tabindex')

    // A host drawer that already owns a tabindex keeps it untouched.
    drawer.setAttribute('tabindex', '0')
    frame.removeAttribute('data-sidebar-collapsed')
    notifyFrame()
    render()
    frame.setAttribute('data-sidebar-collapsed', '')
    notifyFrame()
    render()
    assert.equal(drawer.getAttribute('tabindex'), '0', 'pre-existing host tabindex is never removed')
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    globalThis.MutationObserver = prevMO
  }
})

test('pwa/inject.js: #dsh-pwa-notif-hint stays non-modal and Escape dismisses while respecting SNOOZE_KEY', async () => {
  const injectSrc = readFileSync(path.join(root, 'pwa', 'inject.js'), 'utf8')
  const storage = new Map()
  const keyListeners = new Set()
  let modalPresent = false

  function makeEl(tag) {
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      innerHTML: '',
      textContent: '',
      children: [],
      attributes: {},
      parentNode: null,
      isConnected: false,
      _listeners: new Map(),
      _buttons: new Map(),
      setAttribute(k, v) { this.attributes[k] = String(v) },
      getAttribute(k) { return this.attributes[k] ?? null },
      appendChild(child) {
        child.parentNode = this
        child.isConnected = true
        this.children.push(child)
        return child
      },
      remove() {
        if (this.parentNode) {
          const i = this.parentNode.children.indexOf(this)
          if (i !== -1) this.parentNode.children.splice(i, 1)
          this.parentNode = null
        }
        this.isConnected = false
      },
      contains(node) {
        if (node === this) return true
        for (const btn of this._buttons.values()) {
          if (btn === node) return true
        }
        return false
      },
      focus() { doc.activeElement = this },
      addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, new Set())
        this._listeners.get(type).add(fn)
      },
      querySelector(sel) {
        const m = /\[data-act="([^"]+)"\]/.exec(sel)
        if (!m) return null
        if (!this._buttons.has(m[1])) {
          const btn = makeEl('button')
          btn.parentNode = this
          btn.isConnected = true
          this._buttons.set(m[1], btn)
        }
        return this._buttons.get(m[1])
      },
    }
    return el
  }

  const head = makeEl('head')
  head.isConnected = true
  const body = makeEl('body')
  body.isConnected = true
  const pageBtn = makeEl('button')
  body.appendChild(pageBtn)

  const doc = {
    head,
    body,
    documentElement: { lang: 'en', dataset: {}, getAttribute: () => null },
    title: 'DSH',
    readyState: 'loading',
    visibilityState: 'visible',
    activeElement: pageBtn,
    createElement: makeEl,
    getElementById(id) {
      return body.children.find((c) => c.id === id) || head.children.find((c) => c.id === id) || null
    },
    querySelector(selector) {
      return modalPresent && selector === '[aria-modal="true"]' ? {} : null
    },
    addEventListener(type, fn) {
      if (type === 'keydown') keyListeners.add(fn)
    },
    removeEventListener(type, fn) {
      if (type === 'keydown') keyListeners.delete(fn)
    },
  }

  const win = {
    document: doc,
    location: { protocol: 'https:', hostname: 'example.com', href: 'https://example.com/' },
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126.0',
      language: 'en-US',
      onLine: true,
      serviceWorker: {
        register: () => Promise.resolve({}),
        ready: Promise.resolve({ pushManager: { getSubscription: () => Promise.resolve(null) } }),
      },
    },
    Notification: { permission: 'default', requestPermission: () => Promise.resolve('default') },
    PushManager: function PushManager() {},
    matchMedia: () => ({ matches: false }),
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    sessionStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
    fetch: () => Promise.resolve({ ok: true }),
    console,
    atob,
    Uint8Array,
    Date,
  }
  win.window = win
  win.self = win

  vm.runInNewContext(injectSrc, {
    ...win,
    window: win,
    document: doc,
    navigator: win.navigator,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    location: win.location,
  }, { filename: 'pwa/inject.js' })

  // 1. Open permission banner
  win.__DSH_PWA__.askPush(false)
  const card = doc.getElementById('dsh-pwa-notif-hint')
  assert.ok(card, 'notification prompt renders')
  assert.equal(card.attributes.role, 'dialog')
  assert.equal(card.attributes['aria-labelledby'], 'dsh-pwa-notif-title')
  assert.equal(card.attributes['aria-modal'], undefined, '#dsh-pwa-notif-hint must stay NON-MODAL (no aria-modal)')
  assert.equal(keyListeners.size, 1, 'Escape listener registered')

  // 2. Tab is NOT trapped (non-modal)
  let tabPrevented = false
  for (const fn of [...keyListeners]) {
    fn({ key: 'Tab', preventDefault: () => { tabPrevented = true } })
  }
  assert.equal(tabPrevented, false, 'Tab key must not be trapped on non-modal notification banner')
  assert.ok(doc.getElementById('dsh-pwa-notif-hint'), 'Tab does not dismiss banner')

  // 3. Focus inside banner, then press Escape -> dismisses, writes SNOOZE_KEY, restores focus, cleans up listener
  const offBtn = card.querySelector('[data-act="off"]')
  offBtn.focus()
  assert.equal(doc.activeElement, offBtn)

  // A modal dialog owns Escape: the non-modal hint yields instead of dismissing in the same keystroke.
  let escPrevented = false
  modalPresent = true
  for (const fn of [...keyListeners]) {
    fn({ key: 'Escape', preventDefault: () => { escPrevented = true } })
  }
  assert.ok(doc.getElementById('dsh-pwa-notif-hint'), 'modal present: Escape leaves the hint open')
  assert.equal(escPrevented, false, 'modal present: Escape is not consumed by the hint')
  assert.equal(keyListeners.size, 1, 'modal present: listener stays registered')
  modalPresent = false

  for (const fn of [...keyListeners]) {
    fn({ key: 'Escape', preventDefault: () => { escPrevented = true } })
  }
  assert.equal(escPrevented, true, 'Escape handles dismissal')
  assert.equal(doc.getElementById('dsh-pwa-notif-hint'), null, 'Escape removes #dsh-pwa-notif-hint')
  assert.equal(keyListeners.size, 0, 'Escape listener cleaned up after dismissal')
  assert.ok(Number(storage.get('dsh-pwa-notif-snooze')) > 0, 'Escape sets SNOOZE_KEY just like dismiss button')
  assert.equal(doc.activeElement, pageBtn, 'focus restores to previous page control when focus was inside banner')

  // 4. Re-open and click [data-act="on"] -> dismisses without overwriting SNOOZE_KEY and cleans up listener
  storage.delete('dsh-pwa-notif-snooze')
  win.__DSH_PWA__.subscribe = () => Promise.resolve()
  win.__DSH_PWA__.askPush(false)
  const card2 = doc.getElementById('dsh-pwa-notif-hint')
  assert.ok(card2)
  assert.equal(keyListeners.size, 1)
  const onBtn = card2.querySelector('[data-act="on"]')
  for (const fn of [...(onBtn._listeners.get('click') || [])]) fn()
  assert.equal(doc.getElementById('dsh-pwa-notif-hint'), null)
  assert.equal(keyListeners.size, 0, 'clicking Enable cleans up Escape listener')
  assert.equal(storage.has('dsh-pwa-notif-snooze'), false, 'clicking Enable does not set SNOOZE_KEY')

  // 5. A push-failure card owns the same document keydown listener. A later
  //    successful resyncPush must clear the card AND remove that listener,
  //    not leave a stale Escape handler attached to the document.
  win.__DSH_PWA__.vapidSubjectStatus = 'missing'
  win.Notification.permission = 'granted'
  win.navigator.serviceWorker.ready = Promise.resolve({
    pushManager: {
      getSubscription: () => Promise.resolve({ toJSON: () => ({ endpoint: 'https://push.example.test/1' }) }),
    },
  })
  win.__DSH_PWA__.askPush(true)
  assert.ok(doc.getElementById('dsh-pwa-notif-hint'), 'push failure card renders')
  assert.equal(keyListeners.size, 1, 'push failure card registers an Escape listener')
  await win.__DSH_PWA__.resyncPush()
  assert.equal(doc.getElementById('dsh-pwa-notif-hint'), null, 'successful resync removes the failure card')
  assert.equal(keyListeners.size, 0, 'successful resync removes the failure card Escape listener')
  assert.equal(win.__DSH_PWA__.pushFailure, null, 'successful resync clears pushFailure')
  assert.equal(win.__DSH_PWA__.pushFallback, null, 'successful resync clears pushFallback')
})

test('pwa/inject.js: non-standalone iOS push guidance card persists 7-day SNOOZE_KEY on close and Escape', () => {
  const injectSrc = readFileSync(path.join(root, 'pwa', 'inject.js'), 'utf8')
  const storage = new Map()
  const SNOOZE_MS = 7 * 24 * 3600 * 1000

  function mountIosSandbox({ readyState = 'complete', throwOnSetItem = false } = {}) {
    const keyListeners = new Set()
    let modalPresent = false

    function makeEl(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        id: '',
        innerHTML: '',
        textContent: '',
        children: [],
        attributes: {},
        parentNode: null,
        isConnected: false,
        _listeners: new Map(),
        _buttons: new Map(),
        setAttribute(k, v) { this.attributes[k] = String(v) },
        getAttribute(k) { return this.attributes[k] ?? null },
        appendChild(child) {
          child.parentNode = this
          child.isConnected = true
          this.children.push(child)
          return child
        },
        remove() {
          if (this.parentNode) {
            const i = this.parentNode.children.indexOf(this)
            if (i !== -1) this.parentNode.children.splice(i, 1)
            this.parentNode = null
          }
          this.isConnected = false
        },
        contains(node) {
          if (node === this) return true
          for (const btn of this._buttons.values()) {
            if (btn === node) return true
          }
          return false
        },
        focus() { doc.activeElement = this },
        addEventListener(type, fn) {
          if (!this._listeners.has(type)) this._listeners.set(type, new Set())
          this._listeners.get(type).add(fn)
        },
        querySelector(sel) {
          const m = /\[data-act="([^"]+)"\]/.exec(sel)
          if (!m) return null
          if (!this._buttons.has(m[1])) {
            const btn = makeEl('button')
            btn.parentNode = this
            btn.isConnected = true
            this._buttons.set(m[1], btn)
          }
          return this._buttons.get(m[1])
        },
      }
      return el
    }

    const head = makeEl('head')
    head.isConnected = true
    const body = makeEl('body')
    body.isConnected = true
    const pageBtn = makeEl('button')
    body.appendChild(pageBtn)

    const doc = {
      head,
      body,
      documentElement: { lang: 'en', dataset: {}, getAttribute: () => null },
      title: 'DSH',
      readyState,
      visibilityState: 'visible',
      activeElement: pageBtn,
      createElement: makeEl,
      getElementById(id) {
        return body.children.find((c) => c.id === id) || head.children.find((c) => c.id === id) || null
      },
      querySelector(selector) {
        return modalPresent && selector === '[aria-modal="true"]' ? {} : null
      },
      addEventListener(type, fn) {
        if (type === 'keydown') keyListeners.add(fn)
      },
      removeEventListener(type, fn) {
        if (type === 'keydown') keyListeners.delete(fn)
      },
    }

    const win = {
      document: doc,
      location: { protocol: 'https:', hostname: 'example.com', href: 'https://example.com/' },
      navigator: {
        userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
        language: 'en-US',
        onLine: true,
        standalone: false,
      },
      matchMedia: () => ({ matches: false }),
      localStorage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => {
          if (throwOnSetItem) throw new Error('QuotaExceededError')
          storage.set(k, String(v))
        },
        removeItem: (k) => storage.delete(k),
      },
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout,
      clearTimeout,
      fetch: () => Promise.resolve({ ok: true }),
      console,
      atob,
      Uint8Array,
      Date,
    }
    win.window = win
    win.self = win

    vm.runInNewContext(injectSrc, {
      ...win,
      window: win,
      document: doc,
      navigator: win.navigator,
      localStorage: win.localStorage,
      sessionStorage: win.sessionStorage,
      location: win.location,
    }, { filename: 'pwa/inject.js' })

    return {
      win,
      doc,
      pageBtn,
      keyListeners,
      setModalPresent: (v) => { modalPresent = v },
    }
  }

  // 1. Initial load on large-screen non-standalone iOS auto-opens iosCard; clicking [data-act="off"]
  //    removes the card, cleans up keydown listener, restores focus, and writes SNOOZE_KEY.
  const first = mountIosSandbox()
  const card1 = first.doc.getElementById('dsh-pwa-notif-hint')
  assert.ok(card1, 'non-standalone large-screen iOS auto-opens push guidance card on initial load')
  assert.equal(first.keyListeners.size, 1, 'iosCard registers Escape key listener')
  const closeBtn1 = card1.querySelector('[data-act="off"]')
  closeBtn1.focus()
  assert.equal(first.doc.activeElement, closeBtn1)
  for (const fn of [...(closeBtn1._listeners.get('click') || [])]) fn()
  assert.equal(first.doc.getElementById('dsh-pwa-notif-hint'), null, 'clicking close removes #dsh-pwa-notif-hint')
  assert.equal(first.keyListeners.size, 0, 'clicking close cleans up Escape listener')
  assert.equal(first.doc.activeElement, first.pageBtn, 'clicking close restores focus to previous control')
  assert.ok(Number(storage.get('dsh-pwa-notif-snooze')) > 0, 'clicking close writes dsh-pwa-notif-snooze')

  // 2. Reloading within the 7-day snooze window does NOT auto-open iosCard,
  //    while explicit askPush(true) still shows it.
  const reloaded = mountIosSandbox()
  assert.equal(reloaded.doc.getElementById('dsh-pwa-notif-hint'), null, 'snoozed reload does not auto-show iosCard')
  assert.equal(reloaded.keyListeners.size, 0, 'no Escape listener when iosCard is suppressed by snooze')

  reloaded.win.__DSH_PWA__.askPush(true)
  const card2 = reloaded.doc.getElementById('dsh-pwa-notif-hint')
  assert.ok(card2, 'explicit askPush(true) opens iosCard even while snoozed')
  assert.equal(reloaded.keyListeners.size, 1)
  const closeBtn2 = card2.querySelector('[data-act="off"]')
  closeBtn2.focus()
  storage.delete('dsh-pwa-notif-snooze')

  // Escape yields when a modal dialog is open and must not dismiss or write SNOOZE_KEY.
  let escPrevented = false
  reloaded.setModalPresent(true)
  for (const fn of [...reloaded.keyListeners]) {
    fn({ key: 'Escape', preventDefault: () => { escPrevented = true } })
  }
  assert.ok(reloaded.doc.getElementById('dsh-pwa-notif-hint'), 'modal present: Escape leaves iosCard open')
  assert.equal(escPrevented, false, 'modal present: Escape is not prevented by iosCard')
  assert.equal(storage.has('dsh-pwa-notif-snooze'), false, 'modal present: Escape does not write SNOOZE_KEY')
  reloaded.setModalPresent(false)

  // Pressing Escape without a modal dismisses iosCard, cleans up listener, restores focus, and writes SNOOZE_KEY.
  for (const fn of [...reloaded.keyListeners]) {
    fn({ key: 'Escape', preventDefault: () => { escPrevented = true } })
  }
  assert.equal(escPrevented, true, 'Escape handles iosCard dismissal')
  assert.equal(reloaded.doc.getElementById('dsh-pwa-notif-hint'), null, 'Escape removes iosCard')
  assert.equal(reloaded.keyListeners.size, 0, 'Escape cleans up listener for iosCard')
  assert.equal(reloaded.doc.activeElement, reloaded.pageBtn, 'Escape restores focus for iosCard')
  assert.ok(Number(storage.get('dsh-pwa-notif-snooze')) > 0, 'Escape writes dsh-pwa-notif-snooze for iosCard')

  // 3. After >7 days, reloading auto-opens iosCard again.
  storage.set('dsh-pwa-notif-snooze', String(Date.now() - SNOOZE_MS - 1000))
  const expired = mountIosSandbox()
  assert.ok(expired.doc.getElementById('dsh-pwa-notif-hint'), 'reload after 7-day snooze expires auto-shows iosCard')

  // 4. Storage write errors (e.g. private browsing) must not block dismissing iosCard or restoring focus.
  storage.delete('dsh-pwa-notif-snooze')
  const restricted = mountIosSandbox({ throwOnSetItem: true })
  const card4 = restricted.doc.getElementById('dsh-pwa-notif-hint')
  assert.ok(card4)
  const closeBtn4 = card4.querySelector('[data-act="off"]')
  closeBtn4.focus()
  for (const fn of [...(closeBtn4._listeners.get('click') || [])]) fn()
  assert.equal(restricted.doc.getElementById('dsh-pwa-notif-hint'), null, 'storage error still removes iosCard')
  assert.equal(restricted.keyListeners.size, 0, 'storage error still cleans up listener')
  assert.equal(restricted.doc.activeElement, restricted.pageBtn, 'storage error still restores focus')
})

test('MF-01A: single info layer unwinds with one delayed history.back and preserves the session layer', (t) => {
  const h = createMobileInfoHarness(t)
  let sessionClosed = 0
  h.historyMod.pushLayer({ id: 'session', close: () => { sessionClosed += 1 } })
  assert.equal(h.render(), null, 'info sheet starts closed')
  h.emitWindow('dsh-mobile-nav:session-info')
  const openTree = h.render()
  assert.ok(openTree, 'info sheet renders on phone after SESSION_INFO_EVENT')
  assert.equal(h.historyMod.hasLayer('session-info'), true)
  assert.equal(h.useFocusTrapMod.getActiveFocusTrapCount(), 1)
  assert.equal(h.doc.listenerCount('keydown'), 1)

  h.setPhone(false)
  assert.equal(h.render(), null, 'info sheet unmounts above 767px')
  assert.equal(h.historyCalls.back, 1, 'single layer rewinds with exactly one history.back')
  assert.deepEqual(h.historyCalls.go, [])
  assert.equal(h.useFocusTrapMod.getActiveFocusTrapCount(), 0)
  assert.equal(h.doc.listenerCount('keydown'), 0)

  // Re-render before the delayed popstate arrives: must not call back() again.
  assert.equal(h.render(), null)
  assert.equal(h.historyCalls.back, 1, 'delayed popstate does not cause a duplicate history.back')

  h.flushPopstate()
  assert.equal(h.historyMod.hasLayer('session-info'), false)
  assert.equal(h.historyMod.hasLayer('session'), true, 'session layer below INFO_LAYER survives')
  assert.equal(sessionClosed, 0)

  // Desktop SESSION_INFO_EVENT must neither open the sheet nor push history.
  h.emitWindow('dsh-mobile-nav:session-info')
  assert.equal(h.render(), null)
  assert.equal(h.historyMod.hasLayer('session-info'), false)
  assert.equal(h.historyCalls.back, 1)
  assert.deepEqual(h.historyCalls.go, [])

  // Returning to phone does not resurrect the dismissed sheet.
  h.setPhone(true)
  assert.equal(h.render(), null)
})

test('MobileSessionInfo: busy info-sheet sets aria-busy and blocks custom popTopLayer while popstate still pops directly', async (t) => {
  const h = createMobileInfoHarness(t)
  const pendingFork = deferred()
  let sessionClosed = 0
  h.historyMod.pushLayer({ id: h.historyMod.SESSION_LAYER, close: () => { sessionClosed += 1 } })

  const renderWithFork = () => h.renderInfo('info', { forkSession: () => pendingFork.promise })
  assert.equal(renderWithFork(), null, 'info sheet starts closed')

  h.emitWindow('dsh-mobile-nav:session-info')
  let tree = renderWithFork()
  const findInfoSheet = (node) => collectTreeNodes(node, (n) => n.props?.['data-mobile-nav'] === 'info-sheet')[0] ?? null
  let infoSheet = findInfoSheet(tree)
  assert.ok(infoSheet, 'info-sheet renders when opened')
  assert.equal(infoSheet.props['aria-busy'], undefined, 'idle info-sheet omits aria-busy')
  assert.equal(h.historyMod.isTopLayerBusy(), false)

  // Trigger an in-flight action on info-sheet (forkSession) to enter busy state.
  const forkBtn = findInfoAction(tree, 'infoFork')
  assert.ok(forkBtn, 'expected fork action button')
  forkBtn.props.onClick()
  tree = renderWithFork()
  infoSheet = findInfoSheet(tree)
  assert.ok(infoSheet)
  assert.equal(infoSheet.props['aria-busy'], 'true', 'busy info-sheet sets aria-busy="true"')
  assert.equal(h.historyMod.isTopLayerBusy(), true, 'INFO_LAYER reports busy via busyRef')
  assert.equal(
    h.historyMod.popTopLayer({ excludeIds: [h.historyMod.SESSION_LAYER] }),
    'blocked',
    'custom edge-swipe dismissal (popTopLayer) is blocked while info-sheet is busy',
  )
  assert.equal(h.historyCalls.back, 0, 'blocked popTopLayer does not rewind history')
  assert.equal(h.historyMod.hasLayer('session-info'), true)

  // Once the action settles with an error, info-sheet returns to idle and popTopLayer succeeds.
  pendingFork.reject(new Error('fork failed'))
  await flushMicrotasks()
  tree = renderWithFork()
  infoSheet = findInfoSheet(tree)
  assert.ok(infoSheet, 'info-sheet stays open after failed fork')
  assert.equal(infoSheet.props['aria-busy'], undefined, 'aria-busy clears when idle')
  assert.equal(h.historyMod.isTopLayerBusy(), false)
  assert.equal(
    h.historyMod.popTopLayer({ excludeIds: [h.historyMod.SESSION_LAYER] }),
    'popped',
    'custom dismissal resumes once info-sheet is idle',
  )
  assert.equal(h.historyCalls.back, 1)
  h.flushPopstate()
  assert.equal(renderWithFork(), null, 'info-sheet closes after popstate')
  assert.equal(h.historyMod.hasLayer('session-info'), false)
  assert.equal(h.historyMod.hasLayer(h.historyMod.SESSION_LAYER), true)
  assert.equal(sessionClosed, 0)

  // Re-open and enter busy state again to verify the browser/system back boundary:
  // popstate still pops INFO_LAYER directly because browser back cannot be cancelled.
  const pendingFork2 = deferred()
  const renderWithFork2 = () => h.renderInfo('info', { forkSession: () => pendingFork2.promise })
  h.emitWindow('dsh-mobile-nav:session-info')
  tree = renderWithFork2()
  const forkBtn2 = findInfoAction(tree, 'infoFork')
  assert.ok(forkBtn2)
  forkBtn2.props.onClick()
  tree = renderWithFork2()
  assert.equal(findInfoSheet(tree)?.props['aria-busy'], 'true')
  assert.equal(
    h.historyMod.popTopLayer({ excludeIds: [h.historyMod.SESSION_LAYER] }),
    'blocked',
  )

  h.systemBack()
  assert.equal(h.historyMod.hasLayer('session-info'), false, 'system back (popstate) pops busy INFO_LAYER directly')
  assert.equal(renderWithFork2(), null, 'info-sheet closes on system back')
  assert.equal(h.historyMod.hasLayer(h.historyMod.SESSION_LAYER), true, 'session layer below INFO_LAYER remains intact')
  assert.equal(sessionClosed, 0)
})

test('MF-01A: double layer unwinds INFO_LAYER and SHARE_LAYER with one delayed history.go(-2)', (t) => {
  const h = createMobileInfoHarness(t)
  let sessionClosed = 0
  h.historyMod.pushLayer({ id: 'session', close: () => { sessionClosed += 1 } })
  assert.equal(h.render(), null, 'info sheet starts closed')
  h.emitWindow('dsh-mobile-nav:session-info')
  let tree = h.render()
  assert.ok(tree)
  const shareBtn = collectTreeNodes(
    tree,
    (n) => n.type === 'button' && n.props?.['data-mobile-nav'] === 'info-action' && treeText(n).includes('shareAction'),
  )[0]
  assert.ok(shareBtn, 'expected share action button')
  shareBtn.props.onClick()
  tree = h.render()
  assert.equal(h.historyMod.hasLayer('session-info'), true)
  assert.equal(h.historyMod.hasLayer('session-info-share'), true)
  assert.ok(findShareSheet(tree), 'share picker element renders')

  h.setPhone(false)
  assert.equal(h.render(), null)
  assert.equal(h.historyCalls.back, 0, 'double layer uses history.go instead of history.back')
  assert.deepEqual(h.historyCalls.go, [-2], 'one history.go(-2) rewinds INFO_LAYER and SHARE_LAYER together')
  assert.equal(h.render(), null)
  assert.equal(h.historyCalls.back, 0)
  assert.deepEqual(h.historyCalls.go, [-2], 're-render before delayed popstate does not repeat history.go')

  h.flushPopstate()
  assert.equal(h.historyMod.hasLayer('session-info'), false, 'INFO_LAYER closed')
  assert.equal(h.historyMod.hasLayer('session-info-share'), false, 'SHARE_LAYER does not linger after delayed popstate')
  assert.equal(h.historyMod.hasLayer('session'), true, 'session layer below INFO_LAYER survives')
  assert.equal(sessionClosed, 0)
})

test('MF-01B: stale share failure does not close or unlock a newly opened share sheet', async (t) => {
  const h = createMobileInfoHarness(t)
  const first = deferred()
  h.setFetch(() => first.promise)
  assert.equal(h.render(), null, 'info sheet starts closed')
  h.emitWindow('dsh-mobile-nav:session-info')
  let tree = h.render()
  assert.ok(tree)
  const shareBtn = collectTreeNodes(
    tree,
    (n) => n.type === 'button' && n.props?.['data-mobile-nav'] === 'info-action' && treeText(n).includes('shareAction'),
  )[0]
  assert.ok(shareBtn)
  shareBtn.props.onClick()
  tree = h.render()
  let sheet = findShareSheet(tree)
  assert.ok(sheet, 'share sheet opens')
  assert.equal(sheet.props.busy, false)
  sheet.props.onConfirm('all')
  tree = h.render()
  sheet = findShareSheet(tree)
  assert.equal(sheet.props.busy, true, 'first export holds the busy lock')

  // Widen to desktop, delivering the delayed popstate, then narrow back and
  // open a fresh info/share flow while the first request is still pending.
  h.setPhone(false)
  assert.equal(h.render(), null)
  h.flushPopstate()
  h.setPhone(true)
  h.render()
  h.emitWindow('dsh-mobile-nav:session-info')
  tree = h.render()
  assert.ok(tree)
  const shareBtn2 = collectTreeNodes(
    tree,
    (n) => n.type === 'button' && n.props?.['data-mobile-nav'] === 'info-action' && treeText(n).includes('shareAction'),
  )[0]
  assert.ok(shareBtn2)
  shareBtn2.props.onClick()
  tree = h.render()
  sheet = findShareSheet(tree)
  assert.ok(sheet, 'new share sheet opens after returning to phone')
  assert.equal(sheet.props.busy, false, 'new share sheet starts idle')

  const second = deferred()
  h.setFetch(() => second.promise)
  sheet.props.onConfirm('all')
  tree = h.render()
  sheet = findShareSheet(tree)
  assert.equal(sheet.props.busy, true, 'new export holds the busy lock')

  const callsBefore = { back: h.historyCalls.back, go: [...h.historyCalls.go] }
  first.reject(new Error('stale share failure'))
  await flushMicrotasks()
  tree = h.render()
  sheet = findShareSheet(tree)
  assert.ok(sheet, 'stale failure must not close the new share panel')
  assert.equal(sheet.props.busy, true, 'stale failure must not release the new busy lock')
  assert.equal(h.historyMod.hasLayer('session-info-share'), true, 'share layer remains open')
  assert.equal(
    collectTreeNodes(tree, (n) => n.props?.['data-mobile-nav'] === 'info-error' && treeText(n).trim() !== '').length,
    0,
    'stale failure must not write the info error row',
  )
  assert.equal(h.historyCalls.back, callsBefore.back)
  assert.deepEqual(h.historyCalls.go, callsBefore.go)

  h.flushPopstate()
  tree = h.render()
  assert.ok(findShareSheet(tree), 'new share panel survives after delayed popstate')
  assert.equal(h.historyMod.hasLayer('session-info-share'), true)
})

test('MF-01A-1: pending single-layer close then viewport switch does not issue a second history.back', (t) => {
  const h = createMobileInfoHarness(t)
  let sessionClosed = 0
  h.historyMod.pushLayer({ id: 'session', close: () => { sessionClosed += 1 } })
  assert.equal(h.render(), null)
  h.emitWindow('dsh-mobile-nav:session-info')
  assert.ok(h.render())

  const esc = h.doc.dispatchKey('Escape')
  assert.equal(esc.defaultPrevented, true)
  assert.equal(h.historyCalls.back, 1, 'Escape queues one history.back for the info layer')
  assert.equal(h.historyMod.hasLayer('session-info'), true, 'layer stays until the delayed popstate lands')

  h.setPhone(false)
  assert.equal(h.render(), null)
  assert.equal(h.historyCalls.back, 1, 'viewport cleanup sees the pending target and does not back twice')
  assert.deepEqual(h.historyCalls.go, [])

  h.flushPopstate()
  assert.equal(h.historyMod.hasLayer('session-info'), false)
  assert.equal(h.historyMod.hasLayer('session'), true, 'session layer survives')
  assert.equal(h.historyMod.layerDepth(), 1)
  assert.equal(sessionClosed, 0)
})

test('MF-01A-1: pending double-layer share close then viewport switch queues exactly one more back and lands on session', (t) => {
  const h = createMobileInfoHarness(t)
  let sessionClosed = 0
  h.historyMod.pushLayer({ id: 'session', close: () => { sessionClosed += 1 } })
  assert.equal(h.render(), null)
  h.emitWindow('dsh-mobile-nav:session-info')
  let tree = h.render()
  assert.ok(tree)
  findInfoAction(tree, 'shareAction').props.onClick()
  tree = h.render()
  const sheet = findShareSheet(tree)
  assert.ok(sheet)

  sheet.props.onClose()
  assert.equal(h.historyCalls.back, 1, 'closing the share layer queues one back')
  assert.equal(h.historyMod.hasLayer('session-info-share'), true)
  assert.equal(h.historyMod.hasLayer('session-info'), true)

  h.setPhone(false)
  assert.equal(h.render(), null)
  assert.equal(h.historyCalls.back, 2, 'viewport cleanup adds exactly one back for the info layer')
  assert.deepEqual(h.historyCalls.go, [])

  h.flushPopstate()
  assert.equal(h.historyCalls.back, 2)
  assert.equal(h.historyMod.hasLayer('session-info-share'), false, 'SHARE_LAYER is fully unwound')
  assert.equal(h.historyMod.hasLayer('session-info'), false, 'INFO_LAYER is fully unwound')
  assert.equal(h.historyMod.hasLayer('session'), true, 'session layer survives')
  assert.equal(h.historyMod.layerDepth(), 1)
  assert.equal(sessionClosed, 0)
})

test('MF-01A-1: replacing a pending share layer and widening queues exactly one more single-step back', (t) => {
  const h = createMobileInfoHarness(t)
  let sessionClosed = 0
  h.historyMod.pushLayer({ id: 'session', close: () => { sessionClosed += 1 } })
  assert.equal(h.render(), null)
  h.emitWindow('dsh-mobile-nav:session-info')
  let tree = h.render()
  findInfoAction(tree, 'shareAction').props.onClick()
  tree = h.render()
  const sheet = findShareSheet(tree)
  assert.ok(sheet)

  // The old share sheet starts closing, but its delayed popstate has not
  // arrived yet (target depth 2 remains pending).
  sheet.props.onClose()
  assert.equal(h.historyCalls.back, 1)
  assert.equal(h.historyMod.hasLayer('session-info-share'), true)

  // Unmount the old session and remount another one. The INFO_LAYER and
  // SHARE_LAYER ids already exist, so pushLayer must replace their callbacks
  // in place while KEEPING the pending target from the old close.
  h.unmountInfo('info')
  assert.equal(h.renderInfo('info-new', { sessionId: 'session-2' }), null)
  h.emitWindow('dsh-mobile-nav:session-info')
  tree = h.renderInfo('info-new', { sessionId: 'session-2' })
  assert.ok(tree)
  findInfoAction(tree, 'shareAction').props.onClick()
  tree = h.renderInfo('info-new', { sessionId: 'session-2' })
  assert.ok(findShareSheet(tree), 'reopened share sheet reuses the existing SHARE_LAYER id')
  assert.equal(h.historyMod.layerDepth(), 3)

  // Immediately widening must not turn the remaining pending unwind into a
  // go(-2): effective depth is min(3, 2) = 2, so only one back() is queued.
  h.setPhone(false)
  assert.equal(h.renderInfo('info-new', { sessionId: 'session-2' }), null)
  assert.equal(h.historyCalls.back, 2, 'exactly two single-step backs total')
  assert.deepEqual(h.historyCalls.go, [], 'the replacement keeps pendingTargetDepth and avoids history.go(-2)')

  h.flushPopstate()
  assert.equal(h.historyMod.layerDepth(), 1, 'both pending backs land exactly on the session layer')
  assert.equal(h.historyMod.hasLayer('session'), true)
  assert.equal(h.historyMod.hasLayer('session-info'), false)
  assert.equal(h.historyMod.hasLayer('session-info-share'), false)
  assert.equal(sessionClosed, 0, 'the session layer below INFO_LAYER is not closed')
  h.unmountInfo('info-new')
})

test('MF-01A-2: SESSION_INFO_EVENT after matchMedia flips but before render does not open or push history', (t) => {
  const h = createMobileInfoHarness(t)
  let sessionClosed = 0
  h.historyMod.pushLayer({ id: 'session', close: () => { sessionClosed += 1 } })
  assert.equal(h.render(), null, 'listener is mounted on the phone')

  h.setPhone(false) // Queue the React state update without rendering/committing effects.
  h.emitWindow('dsh-mobile-nav:session-info')
  assert.equal(h.render(), null, 'real matchMedia check rejects the stale event')
  assert.equal(h.historyCalls.back, 0)
  assert.deepEqual(h.historyCalls.go, [])
  assert.equal(h.historyMod.hasLayer('session-info'), false, 'no info layer is pushed')
  assert.equal(h.historyMod.layerDepth(), 1)
  assert.equal(sessionClosed, 0)
})

test('MF-01B: system back through share/info/session then unmount invalidates the old share request', async (t) => {
  const h = createMobileInfoHarness(t)
  let sessionClosed = 0
  h.historyMod.pushLayer({ id: 'session', close: () => { sessionClosed += 1 } })
  assert.equal(h.render(), null)
  h.emitWindow('dsh-mobile-nav:session-info')
  let tree = h.render()
  findInfoAction(tree, 'shareAction').props.onClick()
  tree = h.render()
  let sheet = findShareSheet(tree)
  assert.ok(sheet)
  const first = deferred()
  h.setFetch(() => first.promise)
  sheet.props.onConfirm('all')
  tree = h.render()
  assert.equal(findShareSheet(tree).props.busy, true)
  assert.equal(h.historyMod.layerDepth(), 3)

  // System back #1: share picker closes, info sheet stays.
  h.systemBack()
  assert.equal(h.historyMod.hasLayer('session-info-share'), false)
  assert.equal(h.historyMod.hasLayer('session-info'), true)
  assert.equal(sessionClosed, 0)
  tree = h.render()
  assert.ok(tree, 'info sheet remains open')
  assert.equal(findShareSheet(tree), undefined)

  // System back #2: info sheet closes, session stays.
  h.systemBack()
  assert.equal(h.historyMod.hasLayer('session-info'), false)
  assert.equal(h.historyMod.hasLayer('session'), true)
  assert.equal(h.render(), null)

  // System back #3: session layer closes.
  h.systemBack()
  assert.equal(sessionClosed, 1)
  assert.equal(h.historyMod.layerDepth(), 0)

  // Unmount the old component, then mount the new session and open a fresh share flow.
  h.unmountInfo('info')
  assert.equal(h.renderInfo('info-new', { sessionId: 'session-2' }), null)
  h.emitWindow('dsh-mobile-nav:session-info')
  tree = h.renderInfo('info-new', { sessionId: 'session-2' })
  assert.ok(tree)
  findInfoAction(tree, 'shareAction').props.onClick()
  tree = h.renderInfo('info-new', { sessionId: 'session-2' })
  sheet = findShareSheet(tree)
  assert.ok(sheet, 'new session share sheet opens')
  assert.equal(sheet.props.busy, false)

  const second = deferred()
  h.setFetch(() => second.promise)
  sheet.props.onConfirm('all')
  tree = h.renderInfo('info-new', { sessionId: 'session-2' })
  sheet = findShareSheet(tree)
  assert.equal(sheet.props.busy, true, 'new session export holds busy')
  const callsBefore = { back: h.historyCalls.back, go: [...h.historyCalls.go] }

  first.reject(new Error('old session share failure'))
  await flushMicrotasks()
  tree = h.renderInfo('info-new', { sessionId: 'session-2' })
  sheet = findShareSheet(tree)
  assert.ok(sheet, 'old session failure cannot close the new share sheet')
  assert.equal(sheet.props.busy, true, 'old session failure cannot clear the new busy lock')
  assert.equal(h.historyMod.hasLayer('session-info-share'), true)
  assert.equal(
    collectTreeNodes(tree, (n) => n.props?.['data-mobile-nav'] === 'info-error' && treeText(n).trim() !== '').length,
    0,
    'old session failure cannot write the new info error row',
  )
  assert.equal(h.historyCalls.back, callsBefore.back)
  assert.deepEqual(h.historyCalls.go, callsBefore.go)
  h.unmountInfo('info-new')
})

test('MF-01B: unmount/remount replaces layer callbacks without reset and stale stitch cannot deliver', async (t) => {
  const h = createMobileInfoHarness(t)
  const delivered = []
  const oldStitch = deferred()
  const oldProbe = { calls: 0 }
  await startPendingStitch(h, oldStitch, delivered, oldProbe)
  const depthBeforeUnmount = h.historyMod.layerDepth()
  assert.ok(depthBeforeUnmount >= 2)
  assert.equal(oldProbe.calls, 1, 'old session stitch is pending before unmount')

  // No resetLayers(): the residual INFO/SHARE history layers stay, and the
  // remounted component must replace their callbacks in place.
  h.unmountInfo('info')
  assert.equal(h.renderInfo('info-new', { sessionId: 'session-2' }), null)
  h.emitWindow('dsh-mobile-nav:session-info')
  let tree = h.renderInfo('info-new', { sessionId: 'session-2' })
  assert.ok(tree, 'new info sheet opens over the residual history layer')
  findInfoAction(tree, 'shareAction').props.onClick()
  tree = h.renderInfo('info-new', { sessionId: 'session-2' })
  let sheet = findShareSheet(tree)
  assert.ok(sheet, 'new session share sheet opens')
  assert.equal(h.historyMod.layerDepth(), depthBeforeUnmount, 'residual layers are reused in place')

  const newFetch = deferred()
  h.setFetch(() => newFetch.promise)
  sheet.props.onConfirm('all')
  tree = h.renderInfo('info-new', { sessionId: 'session-2' })
  sheet = findShareSheet(tree)
  assert.equal(sheet.props.busy, true)

  // System back must call the REPLACED share callback, closing the new panel,
  // then invalidate the new share's own in-flight request.
  h.systemBack()
  assert.equal(h.historyMod.hasLayer('session-info-share'), false, 'new share layer callback replaced the old one')
  tree = h.renderInfo('info-new', { sessionId: 'session-2' })
  assert.equal(findShareSheet(tree), undefined, 'system back closes the new share panel')
  assert.ok(tree, 'new info sheet remains open')
  newFetch.reject(new Error('new session share failure after close'))
  await flushMicrotasks()
  tree = h.renderInfo('info-new', { sessionId: 'session-2' })
  assert.equal(
    collectTreeNodes(tree, (n) => n.props?.['data-mobile-nav'] === 'info-error' && treeText(n).trim() !== '').length,
    0,
    'closed new share ignores its late failure',
  )

  // The old session's stitched export finishes after unmount: it must not
  // download anything or touch the new component.
  oldStitch.resolve({ blob: 'old' })
  await flushMicrotasks()
  assert.deepEqual(delivered, [], 'stale stitch after unmount must not download')
  tree = h.renderInfo('info-new', { sessionId: 'session-2' })
  assert.ok(tree)
  assert.equal(collectTreeNodes(tree, (n) => n.props?.['data-mobile-nav'] === 'info-error' && treeText(n).trim() !== '').length, 0)
  h.unmountInfo('info-new')
})

function installStitchHarness(h, stitch, delivered, probe) {
  h.loadTs('client/share/rasterize.ts').rasterizeShareCard = async () => ({
    slices: [{ blob: 'slice' }],
    stitchWidth: 640,
  })
  const png = h.loadTs('client/share/png-stitch.ts')
  png.supportsPngStitch = () => true
  png.stitchSliceBlobs = () => {
    probe.calls += 1
    return stitch.promise
  }
  const flow = h.loadTs('client/share/share-flow.ts')
  flow.deliverShareImage = async () => { delivered.push('image') }
  flow.deliverShareImages = async () => { delivered.push('images') }
}

async function startPendingStitch(h, stitch, delivered, probe) {
  installStitchHarness(h, stitch, delivered, probe)
  assert.equal(h.render(), null)
  h.emitWindow('dsh-mobile-nav:session-info')
  let tree = h.render()
  findInfoAction(tree, 'shareAction').props.onClick()
  tree = h.render()
  const sheet = findShareSheet(tree)
  assert.ok(sheet)
  h.setFetch(() => Promise.resolve(new Response(JSON.stringify({
    ok: true,
    createdAt: 1,
    turns: [{ role: 'user', seq: 1, blocks: [{ kind: 'text', text: 'hello' }] }],
  }), { status: 200 })))
  sheet.props.onConfirm('all')
  await flushMicrotasks()

  // Render the hidden ShareCard host without committing the pipeline effect,
  // attach a fake card, then commit so rasterizeShareCard/stitchSliceBlobs run.
  const pendingTree = h.renderOnlyInfo()
  const host = collectTreeNodes(pendingTree, (n) => n.props?.['aria-hidden'] === 'true' && n.props?.ref)[0]
  assert.ok(host, 'hidden share-card host is rendered')
  host.props.ref.current = { querySelector: () => ({ fake: 'card' }) }
  h.flushInfoEffects()
  await flushMicrotasks()
  assert.equal(probe.calls, 1, 'the old export reaches the pending stitchSliceBlobs call')
}

async function switchAwayAndOpenNewShare(h) {
  h.setPhone(false)
  assert.equal(h.render(), null)
  h.flushPopstate()
  h.setPhone(true)
  h.render()
  h.emitWindow('dsh-mobile-nav:session-info')
  let tree = h.render()
  findInfoAction(tree, 'shareAction').props.onClick()
  tree = h.render()
  assert.ok(findShareSheet(tree), 'new share sheet is open when the old stitch resolves')
}

test('MF-01B: stale stitch success after viewport switch delivers nothing', async (t) => {
  const h = createMobileInfoHarness(t)
  const delivered = []
  const stitch = deferred()
  const probe = { calls: 0 }
  await startPendingStitch(h, stitch, delivered, probe)
  await switchAwayAndOpenNewShare(h)

  stitch.resolve({ blob: 'old' })
  await flushMicrotasks()
  assert.deepEqual(delivered, [], 'stale stitch success must not download')
  const tree = h.render()
  const sheet = findShareSheet(tree)
  assert.ok(sheet, 'new share sheet survives the stale stitch success')
  assert.equal(sheet.props.busy, false, 'stale success mutates no new busy state')
  assert.equal(h.historyMod.hasLayer('session-info-share'), true)
  assert.equal(collectTreeNodes(tree, (n) => n.props?.['data-mobile-nav'] === 'info-error' && treeText(n).trim() !== '').length, 0)
})

test('MF-01B: stale stitch failure after viewport switch delivers nothing', async (t) => {
  const h = createMobileInfoHarness(t)
  const delivered = []
  const stitch = deferred()
  const probe = { calls: 0 }
  await startPendingStitch(h, stitch, delivered, probe)
  await switchAwayAndOpenNewShare(h)

  stitch.reject(new Error('old stitch failure'))
  await flushMicrotasks()
  assert.deepEqual(delivered, [], 'stale stitch failure must not download')
  const tree = h.render()
  const sheet = findShareSheet(tree)
  assert.ok(sheet, 'new share sheet survives the stale stitch failure')
  assert.equal(sheet.props.busy, false, 'stale failure mutates no new busy state')
  assert.equal(h.historyMod.hasLayer('session-info-share'), true)
  assert.equal(collectTreeNodes(tree, (n) => n.props?.['data-mobile-nav'] === 'info-error' && treeText(n).trim() !== '').length, 0)
})

test('MF-01B: a cancelled navigator.share suppresses the Demo.png fallback download', async () => {
  const { loadTs } = loadClientA11yModules()
  const flow = loadTs('client/share/share-flow.ts')
  const downloads = []
  let cancelled = false
  let shareCalls = 0
  let rejectShare
  const sharePromise = new Promise((_resolve, reject) => { rejectShare = reject })
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevCreateObjectURL = URL.createObjectURL
  const prevRevokeObjectURL = URL.revokeObjectURL

  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        canShare: () => true,
        share: () => {
          shareCalls += 1
          return sharePromise
        },
      },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'document', {
      value: {
        createElement: () => ({
          href: '',
          download: '',
          click() { downloads.push(this.download) },
        }),
      },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'window', {
      value: { setTimeout: () => 1 },
      configurable: true,
      writable: true,
    })
    URL.createObjectURL = () => 'blob:cancelled'
    URL.revokeObjectURL = () => {}

    const pending = flow.deliverShareImage(new Blob(['png']), 'Demo', {
      isCancelled: () => cancelled,
    })
    await flushMicrotasks()
    assert.equal(shareCalls, 1, 'navigator.share is awaiting its system panel')

    // System back/unmount invalidates the run while the share sheet is open.
    cancelled = true
    rejectShare(new Error('late share rejection'))
    const method = await pending
    assert.equal(method, 'cancelled')
    assert.deepEqual(downloads, [], 'Demo.png must not be downloaded after cancellation')
  } finally {
    URL.createObjectURL = prevCreateObjectURL
    URL.revokeObjectURL = prevRevokeObjectURL
    if (prevNavigator === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', prevNavigator)
    if (prevDocument === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDocument)
    if (prevWindow === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', prevWindow)
  }
})

test('MF-01B: cancellation inside the multi-image 300ms gap stops the second download', async () => {
  const { loadTs } = loadClientA11yModules()
  const flow = loadTs('client/share/share-flow.ts')
  const downloads = []
  const timers = []
  let cancelled = false
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevCreateObjectURL = URL.createObjectURL
  const prevRevokeObjectURL = URL.revokeObjectURL

  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        canShare: () => true,
        share: () => Promise.reject(new Error('share refused')),
      },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'document', {
      value: {
        createElement: () => ({
          href: '',
          download: '',
          click() { downloads.push(this.download) },
        }),
      },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'window', {
      value: {
        setTimeout(fn, ms) {
          timers.push({ fn, ms })
          return timers.length
        },
      },
      configurable: true,
      writable: true,
    })
    URL.createObjectURL = () => 'blob:multi'
    URL.revokeObjectURL = () => {}

    const pending = flow.deliverShareImages(
      [{ blob: new Blob(['one']) }, { blob: new Blob(['two']) }],
      'Demo',
      { isCancelled: () => cancelled },
    )
    await flushMicrotasks()
    assert.deepEqual(downloads, ['Demo-01.png'], 'first image downloads before the paced gap')
    const gap = timers.find((timer) => timer.ms === 300)
    assert.ok(gap, 'the 300ms inter-image timer is pending')

    // System back / desktop switch happens while the timer is waiting.
    cancelled = true
    gap.fn()
    await pending
    assert.deepEqual(downloads, ['Demo-01.png'], 'second image must not download after cancellation')
  } finally {
    URL.createObjectURL = prevCreateObjectURL
    URL.revokeObjectURL = prevRevokeObjectURL
    if (prevNavigator === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', prevNavigator)
    if (prevDocument === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDocument)
    if (prevWindow === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', prevWindow)
  }
})

test('all client modal surfaces adopt ModalDialog or useFocusTrap without react-dom or desktop MutationObservers', () => {
  const read = (rel) => readFileSync(path.join(root, rel), 'utf8')

  const wizardCard = read('src/client/wizard/WizardCard.tsx')
  assert.match(wizardCard, /ModalDialog/)
  assert.match(wizardCard, /aria-labelledby=/)
  assert.doesNotMatch(wizardCard, /from\s+['"]react-dom['"]/)

  const gatewayWizard = read('src/client/wizard/GatewayWizard.tsx')
  assert.doesNotMatch(gatewayWizard, /from\s+['"]react-dom['"]/)

  const settings = read('src/client/settings/SettingsSection.tsx')
  assert.match(settings, /useFocusTrap\(/)
  assert.match(settings, /className="zr-settings-modal"/)

  const shareSheet = read('src/client/share/share-sheet.tsx')
  assert.match(shareSheet, /useFocusTrap\(/)
  assert.match(shareSheet, /role="dialog"[\s\S]*aria-modal="true"/)

  const sharePreview = read('src/client/share/share-preview.tsx')
  assert.match(sharePreview, /useFocusTrap\(/)
  assert.match(sharePreview, /role="dialog"[\s\S]*aria-modal="true"/)

  const sessionInfo = read('src/client/MobileSessionInfo.tsx')
  assert.match(sessionInfo, /useFocusTrap\(/)
  assert.match(sessionInfo, /data-mobile-nav="info-sheet"/)
  assert.match(sessionInfo, /<div data-mobile-nav="info-tabs" role="group"/)

  const mobileHome = read('src/client/MobileHome.tsx')
  assert.match(mobileHome, /useFocusTrap\(/)
  assert.match(mobileHome, /data-mobile-nav="home-sheet"[\s\S]*role="dialog"[\s\S]*aria-modal="true"/)
  assert.match(mobileHome, /data-mobile-nav="pwa-install-sheet"[\s\S]*role="dialog"[\s\S]*aria-modal="true"/)

  const navOverlay = read('src/client/MobileNavOverlay.tsx')
  assert.match(navOverlay, /data-mobile-nav="backdrop"\s+aria-hidden="true"/)
  assert.doesNotMatch(navOverlay, /data-mobile-nav="backdrop"[\s\S]{0,60}role="button"/)

  const onboarding = read('src/client/DesktopOnboardingPill.tsx')
  assert.doesNotMatch(onboarding, /aria-modal="true"/)
})

test('ModalDialog maps closeDisabled to aria-busy="true" while preserving explicit dialogProps aria-busy', () => {
  const doc = new FakeDocument()
  const { modalDialogMod, renderInstance, unmountInstance } = loadClientA11yModules()

  withFakeGlobals(doc, () => {
    const busyTree = renderInstance('modal-busy', () => modalDialogMod.ModalDialog({
      'aria-label': 'Saving workspace',
      closeDisabled: true,
      children: null,
    }))
    const busyDialog = collectTreeNodes(busyTree, (n) => n.props?.role === 'dialog')[0]
    assert.ok(busyDialog, 'ModalDialog renders role="dialog"')
    assert.equal(busyDialog.props['aria-modal'], 'true')
    assert.equal(busyDialog.props['aria-busy'], 'true', 'closeDisabled={true} sets aria-busy="true"')
    unmountInstance('modal-busy')

    const idleTree = renderInstance('modal-idle', () => modalDialogMod.ModalDialog({
      'aria-label': 'Idle dialog',
      closeDisabled: false,
      children: null,
    }))
    const idleDialog = collectTreeNodes(idleTree, (n) => n.props?.role === 'dialog')[0]
    assert.equal(idleDialog.props['aria-busy'], undefined, 'idle dialog omits aria-busy by default')
    unmountInstance('modal-idle')

    const explicitTree = renderInstance('modal-explicit', () => modalDialogMod.ModalDialog({
      'aria-label': 'Explicit busy dialog',
      closeDisabled: false,
      dialogProps: { 'aria-busy': 'true' },
      children: null,
    }))
    const explicitDialog = collectTreeNodes(explicitTree, (n) => n.props?.role === 'dialog')[0]
    assert.equal(explicitDialog.props['aria-busy'], 'true', 'explicit dialogProps aria-busy is preserved')
    unmountInstance('modal-explicit')
  })
})

test('installModalBack respects aria-busy on popTopLayer and restores tracking after busy popstate until unlocked', async (t) => {
  const doc = new FakeDocument()
  const windowListeners = new Map()
  const phoneListeners = new Set()
  const phoneMedia = {
    matches: true,
    addEventListener(_type, fn) { phoneListeners.add(fn) },
    removeEventListener(_type, fn) { phoneListeners.delete(fn) },
  }
  const entries = [{ state: null }]
  let historyIndex = 0
  const dispatchPopstate = () => {
    const event = { state: entries[historyIndex].state }
    for (const fn of [...(windowListeners.get('popstate') ?? [])]) fn(event)
  }
  const historyStub = {
    pushState(state) {
      entries.length = historyIndex + 1
      entries.push({ state })
      historyIndex += 1
    },
    back() {
      if (historyIndex === 0) return
      historyIndex -= 1
      dispatchPopstate()
    },
    go(delta) {
      historyIndex = Math.max(0, Math.min(entries.length - 1, historyIndex + delta))
      dispatchPopstate()
    },
  }

  let observerCb = null
  let observerOpts = null
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevHist = globalThis.history
  const prevLoc = globalThis.location
  const prevMO = globalThis.MutationObserver
  const prevKE = globalThis.KeyboardEvent

  t.after(() => {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    globalThis.history = prevHist
    globalThis.location = prevLoc
    globalThis.MutationObserver = prevMO
    globalThis.KeyboardEvent = prevKE
  })

  const modals = new Set()
  doc.querySelectorAll = (sel) => {
    if (sel === '[aria-modal="true"]:not([data-mobile-nav])') {
      return [...modals].filter((el) => el.isConnected && el.getAttribute('aria-modal') === 'true')
    }
    return []
  }

  globalThis.document = doc
  globalThis.window = {
    matchMedia: (q) => (q === '(max-width: 767px)' ? phoneMedia : { matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type, fn) {
      const set = windowListeners.get(type) ?? new Set()
      set.add(fn)
      windowListeners.set(type, set)
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn)
    },
  }
  globalThis.history = historyStub
  globalThis.location = { href: 'https://example.test/' }
  globalThis.KeyboardEvent = class {
    constructor(type, init = {}) {
      this.type = type
      Object.assign(this, init)
    }
  }
  globalThis.MutationObserver = class {
    constructor(cb) { observerCb = cb }
    observe(_target, opts) { observerOpts = opts }
    disconnect() { observerCb = null }
  }

  const { loadTs } = loadClientA11yModules()
  const historyMod = loadTs('client/history-nav.ts')
  const modalBackMod = loadTs('client/effects/modal-back.ts')

  let dispose = () => {}
  modalBackMod.installModalBack({
    effect(fn) { dispose = fn() },
  })
  t.after(() => {
    dispose()
    historyMod.resetLayers()
  })

  assert.deepEqual(observerOpts?.attributeFilter, ['aria-modal', 'aria-busy'], 'MutationObserver must watch aria-busy alongside aria-modal')

  const modalEl = doc.createElement('div', { role: 'dialog', 'aria-modal': 'true', 'aria-busy': 'true' })
  doc.body.appendChild(modalEl)
  modals.add(modalEl)
  let escapeCount = 0
  modalEl.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return
    escapeCount += 1
    if (modalEl.getAttribute('aria-busy') !== 'true') {
      modalEl.remove()
      modals.delete(modalEl)
    }
  })

  observerCb?.()
  assert.equal(historyMod.layerDepth(), 1)
  assert.equal(historyMod.isTopLayerBusy(), true)

  // Custom swipe-back (popTopLayer) is blocked while aria-busy="true" and preserves tracking.
  assert.equal(historyMod.popTopLayer(), 'blocked')
  assert.equal(escapeCount, 0)
  assert.equal(historyMod.layerDepth(), 1)

  // System popstate fires while busy: Escape is ignored, modal stays connected, microtask restores layer.
  historyStub.back()
  assert.equal(escapeCount, 1)
  assert.equal(modalEl.isConnected, true)
  await flushMicrotasks()
  assert.equal(historyMod.layerDepth(), 1, 'busy modal still in DOM must re-register its history layer after popstate')
  assert.equal(historyMod.popTopLayer(), 'blocked', 'restored layer continues to block while still busy')

  // Busy clears -> next back gesture closes the modal cleanly.
  modalEl.removeAttribute('aria-busy')
  observerCb?.()
  assert.equal(historyMod.isTopLayerBusy(), false)
  assert.equal(historyMod.popTopLayer(), 'popped')
  assert.equal(modalEl.isConnected, false, 'modal closes once aria-busy clears')
  assert.equal(historyMod.layerDepth(), 0)
})

test('installModalBack silently untracks modals on breakpoint exit (!phone.matches) and disposal under delayed popstate', async (t) => {
  const doc = new FakeDocument()
  const windowListeners = new Map()
  const phoneListeners = new Set()
  const phoneMedia = {
    matches: true,
    addEventListener(_type, fn) { phoneListeners.add(fn) },
    removeEventListener(_type, fn) { phoneListeners.delete(fn) },
  }
  const entries = [{ state: null }]
  let historyIndex = 0
  const pendingNavigations = []
  const flushPopstate = () => {
    for (const delta of pendingNavigations.splice(0)) {
      historyIndex = Math.max(0, Math.min(entries.length - 1, historyIndex + delta))
      const event = { state: entries[historyIndex].state }
      for (const fn of [...(windowListeners.get('popstate') ?? [])]) fn(event)
    }
  }
  const historyStub = {
    pushState(state) {
      entries.length = historyIndex + 1
      entries.push({ state })
      historyIndex += 1
    },
    back() {
      if (historyIndex === 0) return
      pendingNavigations.push(-1)
    },
    go(delta) {
      pendingNavigations.push(delta)
    },
  }

  let observerCb = null
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevHist = globalThis.history
  const prevLoc = globalThis.location
  const prevMO = globalThis.MutationObserver
  const prevKE = globalThis.KeyboardEvent

  t.after(() => {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    globalThis.history = prevHist
    globalThis.location = prevLoc
    globalThis.MutationObserver = prevMO
    globalThis.KeyboardEvent = prevKE
  })

  const modals = new Set()
  doc.querySelectorAll = (sel) => {
    if (sel === '[aria-modal="true"]:not([data-mobile-nav])') {
      return [...modals].filter((el) => el.isConnected && el.getAttribute('aria-modal') === 'true')
    }
    return []
  }

  globalThis.document = doc
  globalThis.window = {
    matchMedia: (q) => (q === '(max-width: 767px)' ? phoneMedia : { matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type, fn) {
      const set = windowListeners.get(type) ?? new Set()
      set.add(fn)
      windowListeners.set(type, set)
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn)
    },
  }
  globalThis.history = historyStub
  globalThis.location = { href: 'https://example.test/' }
  globalThis.KeyboardEvent = class {
    constructor(type, init = {}) {
      this.type = type
      Object.assign(this, init)
    }
  }
  globalThis.MutationObserver = class {
    constructor(cb) { observerCb = cb }
    observe() {}
    disconnect() { observerCb = null }
  }

  const { loadTs } = loadClientA11yModules()
  const historyMod = loadTs('client/history-nav.ts')
  const modalBackMod = loadTs('client/effects/modal-back.ts')

  let dispose = () => {}
  modalBackMod.installModalBack({
    effect(fn) { dispose = fn() },
  })
  t.after(() => {
    dispose()
    flushPopstate()
    historyMod.resetLayers()
  })

  const modalEl = doc.createElement('div', { role: 'dialog', 'aria-modal': 'true' })
  doc.body.appendChild(modalEl)
  modals.add(modalEl)
  let escapeCount = 0
  modalEl.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return
    escapeCount += 1
    modalEl.remove()
    modals.delete(modalEl)
  })

  observerCb?.()
  assert.equal(historyMod.layerDepth(), 1)

  // Rotate phone past 767px -> !phone.matches triggers silent untrack; delayed popstate must NOT close modal.
  phoneMedia.matches = false
  for (const fn of [...phoneListeners]) fn({ matches: false })
  flushPopstate()
  await flushMicrotasks()
  assert.equal(escapeCount, 0, 'breakpoint exit must not dispatch Escape to open modal')
  assert.equal(modalEl.isConnected, true, 'open modal and unsaved draft stay intact on rotate >= 768px')
  assert.equal(historyMod.layerDepth(), 0)

  // Rotate back to phone -> modal is tracked again; effect disposal also untracks silently under delayed popstate.
  phoneMedia.matches = true
  for (const fn of [...phoneListeners]) fn({ matches: true })
  assert.equal(historyMod.layerDepth(), 1)

  dispose()
  flushPopstate()
  await flushMicrotasks()
  assert.equal(escapeCount, 0, 'effect disposal must not dispatch Escape to open modal')
  assert.equal(modalEl.isConnected, true, 'open modal remains connected on effect disposal')
  assert.equal(historyMod.layerDepth(), 0)
})
