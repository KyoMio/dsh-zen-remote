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

function loadClientA11yModules() {
  const hookState = {
    instances: new Map(),
    activeId: null,
    cursor: 0,
  }

  function getInstance(id) {
    if (!hookState.instances.has(id)) {
      hookState.instances.set(id, { slots: [], effects: [] })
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
    useEffect(fn, deps) {
      const inst = getInstance(hookState.activeId)
      const idx = hookState.cursor++
      const prev = inst.slots[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.effects.push({ idx, fn, deps, cleanup: prev?.cleanup })
      }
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
    const localRequire = (spec) => {
      if (spec === 'react') return fakeReact
      if (spec === 'react/jsx-runtime') return fakeJsxRuntime
      if (spec.startsWith('.')) {
        const resolved = path.relative(path.join(root, 'src'), path.resolve(path.dirname(full), spec))
        return loadTs(resolved)
      }
      return require(spec)
    }
    const fn = new Function('require', 'module', 'exports', outputText)
    fn(localRequire, mod, mod.exports)
    return mod.exports
  }

  const useFocusTrapMod = loadTs('client/a11y/useFocusTrap.ts')
  const modalDialogMod = loadTs('client/a11y/ModalDialog.tsx')

  function renderInstance(id, renderFn) {
    const inst = getInstance(id)
    inst.effects = []
    hookState.activeId = id
    hookState.cursor = 0
    const result = renderFn()
    hookState.activeId = null
    for (const eff of inst.effects) {
      if (typeof eff.cleanup === 'function') eff.cleanup()
      const cleanup = eff.fn()
      inst.slots[eff.idx] = { deps: eff.deps, cleanup }
    }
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

  return { useFocusTrapMod, modalDialogMod, renderInstance, unmountInstance }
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

test('pwa/inject.js: #dsh-pwa-notif-hint stays non-modal and Escape dismisses while respecting SNOOZE_KEY', () => {
  const injectSrc = readFileSync(path.join(root, 'pwa', 'inject.js'), 'utf8')
  const storage = new Map()
  const keyListeners = new Set()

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

  let escPrevented = false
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
})

test('all client modal surfaces adopt ModalDialog or useFocusTrap without react-dom or desktop MutationObservers', () => {
  const read = (rel) => readFileSync(path.join(root, rel), 'utf8')

  const wizardCard = read('src/client/wizard/WizardCard.tsx')
  assert.match(wizardCard, /ModalDialog/)
  assert.match(wizardCard, /aria-labelledby=\{titleId\}/)
  assert.doesNotMatch(wizardCard, /from\s+['"]react-dom['"]/)

  const gatewayWizard = read('src/client/wizard/GatewayWizard.tsx')
  const trapMatches = gatewayWizard.match(/useFocusTrap\(/g) ?? []
  assert.equal(trapMatches.length, 6, 'all six modals in GatewayWizard wire useFocusTrap')
  assert.match(gatewayWizard, /useFocusTrap\(hostedTicketModalRef/)
  assert.doesNotMatch(gatewayWizard, /from\s+['"]react-dom['"]/)

  const settings = read('src/client/settings/SettingsSection.tsx')
  assert.match(settings, /useFocusTrap\(telemetryDialogRef/)
  assert.match(settings, /ref=\{telemetryDialogRef\} className="zr-settings-modal"/)

  const shareSheet = read('src/client/share/share-sheet.tsx')
  assert.match(shareSheet, /useFocusTrap\(sheetRef/)

  const sharePreview = read('src/client/share/share-preview.tsx')
  assert.match(sharePreview, /useFocusTrap\(panelRef/)
  assert.match(sharePreview, /role="dialog"[\s\S]*aria-modal="true"/)

  const sessionInfo = read('src/client/MobileSessionInfo.tsx')
  assert.match(sessionInfo, /useFocusTrap\(sheetRef/)
  assert.match(sessionInfo, /aria-label=\{t\('sessionInfo'\)\}/)
  assert.match(sessionInfo, /<div data-mobile-nav="info-tabs" role="group"/)

  const mobileHome = read('src/client/MobileHome.tsx')
  assert.match(mobileHome, /useFocusTrap\(homeSheetRef/)
  assert.match(mobileHome, /useFocusTrap\(pwaInstallSheetRef/)
  assert.match(mobileHome, /data-mobile-nav="home-sheet"[\s\S]*role="dialog"[\s\S]*aria-modal="true"/)
  assert.match(mobileHome, /data-mobile-nav="pwa-install-sheet"[\s\S]*role="dialog"[\s\S]*aria-modal="true"/)

  const navOverlay = read('src/client/MobileNavOverlay.tsx')
  assert.match(navOverlay, /data-mobile-nav="backdrop"\s+aria-hidden="true"/)
  assert.doesNotMatch(navOverlay, /data-mobile-nav="backdrop"[\s\S]{0,60}role="button"/)

  const onboarding = read('src/client/DesktopOnboardingPill.tsx')
  assert.match(onboarding, /ref=\{popoverRef\}/)
  assert.match(onboarding, /getFocusableElements\(popover\)/)
  assert.match(onboarding, /pill\.focus\(\)/)
  assert.doesNotMatch(onboarding, /aria-modal="true"/)
})
