import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { performance } from 'node:perf_hooks'
import { extractSubjectSelectors, subscribeDomMutations } from '../src/client/dom-observer.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

function loadClientBundleModules(reactStub) {
  const stubs = {
    react: reactStub,
    'react/jsx-runtime': {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: Symbol('Fragment'),
    },
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  }
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')
  const patched = bundle.replace(
    '__modules["client/index.js"](__localRequire, module, module.exports);',
    [
      'return {',
      '  domObserver: __localRequire("./client/dom-observer.js"),',
      '  remoteSession: __localRequire("./client/effects/remote-session.js"),',
      '  modalBack: __localRequire("./client/effects/modal-back.js"),',
      '  modelSheetExtras: __localRequire("./client/effects/model-sheet-extras.js"),',
      '  header: __localRequire("./client/MobileSessionHeader.js"),',
      '  overlay: __localRequire("./client/MobileNavOverlay.js"),',
      '  contracts: __localRequire("./client/compat/host-contracts.js"),',
      '  sidebar: __localRequire("./client/sidebar-panels.js"),',
      '};',
    ].join(' '),
  )
  let mods
  const winProxy = Object.assign(globalThis.window ?? {}, {
    __ModuleLoader__: {
      load(reg) {
        mods = reg.factory((id) => stubs[id] ?? {})
      },
    },
  })
  new Function('window', patched)(winProxy)
  return mods
}

class MiniTextNode {
  constructor(data) {
    this.nodeType = 3
    this.data = data
    this.parentNode = null
    this.parentElement = null
  }
  get textContent() {
    return this.data
  }
  set textContent(v) {
    this.data = String(v)
  }
}

class MiniCommentNode {
  constructor(data) {
    this.nodeType = 8
    this.tagName = '#comment'
    this.data = data
    this.parentNode = null
    this.parentElement = null
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this)
  }
}

function matchesSingleCompound(el, compound) {
  let rest = compound.trim()
  if (rest === '' || rest === '*') return true

  // Handle :is(a, b)
  const isMatch = /^:is\((.+)\)$/.exec(rest)
  if (isMatch) {
    return isMatch[1].split(',').some((part) => matchesSingleCompound(el, part.trim()))
  }

  // Handle trailing :not(...)
  const notRegex = /:not\(([^()]+)\)/g
  let m
  const negations = []
  while ((m = notRegex.exec(rest)) !== null) {
    negations.push(m[1].trim())
  }
  rest = rest.replace(notRegex, '').trim()

  for (const neg of negations) {
    if (matchesSingleCompound(el, neg)) return false
  }

  // Handle tag prefix (e.g., button[role="menuitem"] or span.descendant)
  const tagMatch = /^([a-zA-Z][a-zA-Z0-9-]*)/.exec(rest)
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false
    rest = rest.slice(tagMatch[1].length)
  }

  // Handle [attr], [attr="val"], [attr$="val"], [attr*="val"] BEFORE .class so
  // dots inside attribute values (e.g. [data-slot="conversation.header"]) are
  // never mistaken for CSS class names.
  const attrRegex = /\[([^\]=$*]+)(?:(\$|\*)?="([^"]*)")?\]/g
  while ((m = attrRegex.exec(rest)) !== null) {
    const name = m[1].trim()
    const op = m[2]
    const expected = m[3]
    if (!(name in el.attrs)) return false
    const actual = el.attrs[name]
    if (expected !== undefined) {
      if (op === '$') {
        if (!actual.endsWith(expected)) return false
      } else if (op === '*') {
        if (!actual.includes(expected)) return false
      } else if (actual !== expected) {
        return false
      }
    }
  }
  rest = rest.replace(attrRegex, '')

  // Handle .class selectors
  const classRegex = /\.([a-zA-Z0-9_-]+)/g
  while ((m = classRegex.exec(rest)) !== null) {
    const classes = (el.attrs.class ?? '').split(/\s+/).filter(Boolean)
    if (!classes.includes(m[1])) return false
  }

  return true
}

function splitTopLevel(str, delim) {
  const out = []
  let depthParen = 0
  let depthBracket = 0
  let start = 0
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i]
    if (ch === '(') depthParen += 1
    else if (ch === ')') depthParen -= 1
    else if (ch === '[') depthBracket += 1
    else if (ch === ']') depthBracket -= 1
    else if (ch === delim && depthParen === 0 && depthBracket === 0) {
      out.push(str.slice(start, i).trim())
      start = i + 1
    }
  }
  out.push(str.slice(start).trim())
  return out.filter(Boolean)
}

function matchesSelector(el, selectorList) {
  if (!el || el.nodeType !== 1) return false
  for (const single of splitTopLevel(selectorList, ',')) {
    // Support descendant (space) and direct child (>) combinators against live parent chain
    const tokens = []
    let buf = ''
    let depthParen = 0
    let depthBracket = 0
    for (let i = 0; i < single.length; i += 1) {
      const ch = single[i]
      if (ch === '(') depthParen += 1
      else if (ch === ')') depthParen -= 1
      else if (ch === '[') depthBracket += 1
      else if (ch === ']') depthBracket -= 1
      if (depthParen === 0 && depthBracket === 0 && (ch === ' ' || ch === '>')) {
        if (buf.trim()) tokens.push(buf.trim())
        if (ch === '>') tokens.push('>')
        buf = ''
      } else {
        buf += ch
      }
    }
    if (buf.trim()) tokens.push(buf.trim())
    if (tokens.length === 0) continue

    const matchFrom = (node, idx) => {
      const compound = tokens[idx]
      if (!node || !matchesSingleCompound(node, compound)) return false
      if (idx === 0) return true
      const prevToken = tokens[idx - 1]
      if (prevToken === '>') {
        return matchFrom(node.parentElement, idx - 2)
      }
      let cur = node.parentElement
      while (cur) {
        if (matchFrom(cur, idx - 1)) return true
        cur = cur.parentElement
      }
      return false
    }

    if (matchFrom(el, tokens.length - 1)) return true
  }
  return false
}

class MiniElement {
  constructor(tag = 'DIV', attrs = {}) {
    this.nodeType = 1
    this.tagName = tag.toUpperCase()
    this.attrs = { ...attrs }
    this.childNodes = []
    this.parentNode = null
    this.parentElement = null
    this.dataset = new Proxy({}, {
      set: (_target, prop, value) => {
        const attr = 'data-' + String(prop).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
        this.setAttribute(attr, String(value))
        return true
      },
      get: (_target, prop) => {
        const attr = 'data-' + String(prop).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
        return this.attrs[attr]
      },
    })
    this._text = ''
    this.disabled = false
    this.style = { setProperty() {}, removeProperty() {} }
  }
  get children() {
    return this.childNodes.filter((c) => c.nodeType === 1)
  }
  get firstChild() {
    return this.childNodes[0] ?? null
  }
  get previousElementSibling() {
    if (!this.parentElement) return null
    const siblings = this.parentElement.children
    const idx = siblings.indexOf(this)
    return idx > 0 ? siblings[idx - 1] : null
  }
  get isConnected() {
    let cur = this
    while (cur) {
      if (cur._isRoot) return true
      cur = cur.parentNode
    }
    return false
  }
  get textContent() {
    if (this.childNodes.length === 0) return this._text
    return this.childNodes.map((c) => c.textContent ?? '').join('')
  }
  set textContent(v) {
    this._text = String(v)
    this.childNodes = []
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v)
    if (k === 'disabled') this.disabled = true
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null
  }
  hasAttribute(k) {
    return k in this.attrs
  }
  removeAttribute(k) {
    delete this.attrs[k]
    if (k === 'disabled') this.disabled = false
  }
  toggleAttribute(k) {
    if (this.hasAttribute(k)) {
      this.removeAttribute(k)
      return false
    }
    this.setAttribute(k, '')
    return true
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    child.parentElement = this
    this.childNodes.push(child)
    return child
  }
  prepend(child) {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    child.parentElement = this
    this.childNodes.unshift(child)
  }
  insertBefore(newNode, refNode) {
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode)
    newNode.parentNode = this
    newNode.parentElement = this
    const idx = refNode ? this.childNodes.indexOf(refNode) : -1
    if (idx === -1) this.childNodes.push(newNode)
    else this.childNodes.splice(idx, 0, newNode)
    return newNode
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child)
    if (idx !== -1) this.childNodes.splice(idx, 1)
    child.parentNode = null
    child.parentElement = null
    return child
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this)
  }
  addEventListener() {}
  removeEventListener() {}
  dispatchEvent() { return true }
  matches(sel) {
    return matchesSelector(this, sel)
  }
  closest(sel) {
    let cur = this
    while (cur) {
      if (cur.matches(sel)) return cur
      cur = cur.parentElement
    }
    return null
  }
  querySelector(sel) {
    for (const c of this.children) {
      if (c.matches(sel)) return c
      const nested = c.querySelector(sel)
      if (nested) return nested
    }
    return null
  }
  querySelectorAll(sel) {
    const out = []
    const walk = (node) => {
      for (const c of node.children) {
        if (c.matches(sel)) out.push(c)
        walk(c)
      }
    }
    walk(this)
    return out
  }
}

function createFakeObserverEnv() {
  const instances = []
  const events = []

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.target = null
      this.options = null
      this.connected = false
      this.pendingRecords = []
      this.observeCalls = 0
      this.disconnectCalls = 0
      this.takeRecordsCalls = 0
      instances.push(this)
    }
    observe(target, options) {
      this.target = target
      this.options = options
      this.connected = true
      this.observeCalls += 1
      events.push({ type: 'observe', observer: this, target, options })
    }
    takeRecords() {
      this.takeRecordsCalls += 1
      const drained = this.pendingRecords
      this.pendingRecords = []
      events.push({ type: 'takeRecords', observer: this, count: drained.length })
      return drained
    }
    disconnect() {
      this.connected = false
      this.disconnectCalls += 1
      this.pendingRecords = []
      events.push({ type: 'disconnect', observer: this })
    }
    queue(record) {
      if (this.connected) this.pendingRecords.push(record)
    }
    flush() {
      const batch = this.takeRecords()
      if (batch.length > 0) this.callback(batch, this)
    }
  }

  return { FakeMutationObserver, instances, events }
}

function createFakeDom() {
  const html = new MiniElement('HTML')
  html._isRoot = true
  const head = new MiniElement('HEAD')
  const body = new MiniElement('BODY')
  html.appendChild(head)
  html.appendChild(body)

  const queryCounts = { querySelector: 0, querySelectorAll: 0 }
  const doc = {
    documentElement: html,
    head,
    body,
    createElement: (tag) => new MiniElement(tag),
    createComment: (text) => new MiniCommentNode(text),
    createTextNode: (text) => new MiniTextNode(text),
    querySelector: (sel) => {
      queryCounts.querySelector += 1
      return html.querySelector(sel)
    },
    querySelectorAll: (sel) => {
      queryCounts.querySelectorAll += 1
      return html.querySelectorAll(sel)
    },
  }
  return { doc, html, head, body, queryCounts }
}

test('extractSubjectSelectors extracts rightmost compound selectors and skips bare universal *', () => {
  assert.deepEqual(extractSubjectSelectors('.ancestor .descendant'), ['.descendant'])
  assert.deepEqual(extractSubjectSelectors('[data-slot="conversation.header"] [data-session-panel-toggle]'), [
    '[data-session-panel-toggle]',
  ])
  assert.deepEqual(
    extractSubjectSelectors('[data-slot="conversation.header"] :is([data-conversation-tabs], [role="tablist"])'),
    [':is([data-conversation-tabs], [role="tablist"])'],
  )
  assert.deepEqual(
    extractSubjectSelectors('[data-a="x > y"] > .leaf, .other ~ button[role="tab"]'),
    ['.leaf', 'button[role="tab"]'],
  )
  assert.deepEqual(extractSubjectSelectors('[data-context-menu]'), [])
  assert.deepEqual(extractSubjectSelectors('.parent > *'), [])
})

test('detached removedNodes still match descendant CSS selectors (direct removal and wrapped removal)', (t) => {
  const prevMo = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  const { FakeMutationObserver, instances } = createFakeObserverEnv()
  globalThis.MutationObserver = FakeMutationObserver
  t.after(() => {
    if (prevMo === undefined) delete globalThis.MutationObserver
    else Object.defineProperty(globalThis, 'MutationObserver', prevMo)
  })

  const { doc, body } = createFakeDom()
  const header = new MiniElement('HEADER', { 'data-slot': 'conversation.header' })
  const toggle = new MiniElement('BUTTON', { 'data-session-panel-toggle': '' })
  header.appendChild(toggle)
  body.appendChild(header)

  let toggleHits = 0
  const unsubToggle = subscribeDomMutations({
    document: doc,
    selectors: ['[data-slot="conversation.header"] [data-session-panel-toggle]'],
    onMutation: () => { toggleHits += 1 },
  })

  // Sanity check: once detached, el.matches(descendantSelector) returns false
  header.removeChild(toggle)
  assert.equal(toggle.parentElement, null)
  assert.equal(toggle.matches('[data-slot="conversation.header"] [data-session-panel-toggle]'), false)

  // Dispatcher must still notify the subscriber on the detached removed node
  instances[0].queue({
    type: 'childList',
    target: header,
    addedNodes: [],
    removedNodes: [toggle],
  })
  instances[0].flush()
  assert.equal(toggleHits, 1, 'detached leaf removed from ancestor must trigger descendant selector subscriber')

  // Wrapped removal: intermediate wrapper removed from ancestor
  const wrap = new MiniElement('DIV', { class: 'wrap' })
  const innerToggle = new MiniElement('BUTTON', { 'data-session-panel-toggle': '' })
  wrap.appendChild(innerToggle)
  header.appendChild(wrap)
  header.removeChild(wrap)
  assert.equal(wrap.querySelector('[data-slot="conversation.header"] [data-session-panel-toggle]'), null)

  instances[0].queue({
    type: 'childList',
    target: header,
    addedNodes: [],
    removedNodes: [wrap],
  })
  instances[0].flush()
  assert.equal(toggleHits, 2, 'detached wrapper containing target must trigger descendant selector subscriber')

  // Unrelated removal inside chat flow must not trigger
  const chat = new MiniElement('DIV', { 'data-chat-flow': '' })
  const msg = new MiniElement('P')
  body.appendChild(chat)
  chat.appendChild(msg)
  chat.removeChild(msg)
  instances[0].queue({
    type: 'childList',
    target: chat,
    addedNodes: [],
    removedNodes: [msg],
  })
  instances[0].flush()
  assert.equal(toggleHits, 2, 'unrelated removed node must not trigger')

  unsubToggle()
  assert.equal(instances[0].connected, false)
})

test('observer.takeRecords() drains queued records before observer.disconnect() on reconfigure and teardown', (t) => {
  const prevMo = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  const { FakeMutationObserver, instances, events } = createFakeObserverEnv()
  globalThis.MutationObserver = FakeMutationObserver
  t.after(() => {
    if (prevMo === undefined) delete globalThis.MutationObserver
    else Object.defineProperty(globalThis, 'MutationObserver', prevMo)
  })

  const { doc, body } = createFakeDom()
  let menuHits = 0
  let modalHits = 0

  const unsubMenu = subscribeDomMutations({
    document: doc,
    selectors: ['[data-context-menu]'],
    onMutation: () => { menuHits += 1 },
  })
  assert.equal(instances.length, 1)
  const observer = instances[0]

  // Queue a context-menu mount record BEFORE microtask flushes
  const menu = new MiniElement('DIV', { 'data-context-menu': '' })
  body.appendChild(menu)
  observer.queue({
    type: 'childList',
    target: body,
    addedNodes: [menu],
    removedNodes: [],
  })

  // Now subscribe a second consumer with an attribute filter, forcing disconnect()+observe()
  events.length = 0
  const unsubModal = subscribeDomMutations({
    document: doc,
    selectors: ['[aria-modal="true"]'],
    attributes: ['aria-modal'],
    onMutation: () => { modalHits += 1 },
  })

  assert.equal(instances.length, 1, 'reuses the exact same MutationObserver instance')
  assert.equal(menuHits, 1, 'queued record was drained and delivered before disconnect')
  assert.equal(modalHits, 0, 'newly added subscriber does not receive pre-subscription unrelated records')

  const takeIdx = events.findIndex((e) => e.type === 'takeRecords')
  const discIdx = events.findIndex((e) => e.type === 'disconnect')
  const obsIdx = events.findIndex((e) => e.type === 'observe')
  assert.ok(takeIdx !== -1 && discIdx !== -1 && obsIdx !== -1)
  assert.ok(takeIdx < discIdx && discIdx < obsIdx, 'takeRecords() must run before disconnect() and re-observe()')

  // Queue another record, then unsubscribe modal (forces reconfigure back to no attributeFilter)
  const menu2 = new MiniElement('DIV', { 'data-context-menu': '' })
  body.appendChild(menu2)
  observer.queue({
    type: 'childList',
    target: body,
    addedNodes: [menu2],
    removedNodes: [],
  })
  events.length = 0
  unsubModal()
  assert.equal(menuHits, 2, 'queued record was drained and delivered when removing an attribute subscriber')
  assert.ok(
    events.findIndex((e) => e.type === 'takeRecords') < events.findIndex((e) => e.type === 'disconnect'),
    'takeRecords() runs before disconnect() on unsubscribe reconfigure',
  )

  // Final teardown drains before disconnect
  events.length = 0
  unsubMenu()
  assert.equal(observer.connected, false)
  assert.ok(
    events.findIndex((e) => e.type === 'takeRecords') < events.findIndex((e) => e.type === 'disconnect'),
    'takeRecords() runs before disconnect() on final teardown',
  )
})

test('synchronous microtask execution without requestAnimationFrame and portal wrapper matching', (t) => {
  const prevMo = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  const prevRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
  const { FakeMutationObserver, instances } = createFakeObserverEnv()
  let rafCalls = 0
  globalThis.MutationObserver = FakeMutationObserver
  globalThis.requestAnimationFrame = () => {
    rafCalls += 1
    throw new Error('requestAnimationFrame must never be called by dom-observer')
  }
  t.after(() => {
    if (prevMo === undefined) delete globalThis.MutationObserver
    else Object.defineProperty(globalThis, 'MutationObserver', prevMo)
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else Object.defineProperty(globalThis, 'requestAnimationFrame', prevRaf)
  })

  const { doc, body } = createFakeDom()
  let contextMenuSeen = false
  let modalSeen = false

  const unsub1 = subscribeDomMutations({
    document: doc,
    selectors: ['[data-context-menu]'],
    onMutation: () => { contextMenuSeen = true },
  })
  const unsub2 = subscribeDomMutations({
    document: doc,
    selectors: ['[aria-modal="true"]:not([data-mobile-nav])'],
    onMutation: () => { modalSeen = true },
  })

  // Portal wrapper mounting [data-context-menu]
  const portal = new MiniElement('DIV', { 'data-document-portal': '' })
  const inner = new MiniElement('DIV')
  const menu = new MiniElement('DIV', { 'data-context-menu': '' })
  inner.appendChild(menu)
  portal.appendChild(inner)
  body.appendChild(portal)

  instances[0].queue({ type: 'childList', target: body, addedNodes: [portal], removedNodes: [] })
  instances[0].flush()
  assert.equal(contextMenuSeen, true, 'portal-wrapped [data-context-menu] triggers synchronously')
  assert.equal(modalSeen, false)
  assert.equal(rafCalls, 0)

  // Portal wrapper mounting [aria-modal="true"]
  const modalPortal = new MiniElement('DIV', { 'data-document-portal': '' })
  const dialog = new MiniElement('DIV', { 'aria-modal': 'true' })
  modalPortal.appendChild(dialog)
  body.appendChild(modalPortal)

  instances[0].queue({ type: 'childList', target: body, addedNodes: [modalPortal], removedNodes: [] })
  instances[0].flush()
  assert.equal(modalSeen, true, 'portal-wrapped [aria-modal="true"] triggers synchronously')
  assert.equal(rafCalls, 0)

  unsub1()
  unsub2()
})

test('viewport gating: installModalBack and installModelSheetExtras attach zero body observers on desktop and detach cleanly on resize', async (t) => {
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevMo = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  const { FakeMutationObserver, instances } = createFakeObserverEnv()
  const { doc } = createFakeDom()

  let phoneMatches = false
  const mqListeners = []
  globalThis.window = {
    history: { state: null, pushState() {}, replaceState() {}, back() {} },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({
      get matches() { return phoneMatches },
      addEventListener: (_t, fn) => mqListeners.push(fn),
      removeEventListener: (_t, fn) => {
        const idx = mqListeners.indexOf(fn)
        if (idx !== -1) mqListeners.splice(idx, 1)
      },
    }),
  }
  globalThis.document = doc
  globalThis.MutationObserver = FakeMutationObserver
  t.after(() => {
    if (prevWin === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', prevWin)
    if (prevDoc === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDoc)
    if (prevMo === undefined) delete globalThis.MutationObserver
    else Object.defineProperty(globalThis, 'MutationObserver', prevMo)
  })

  const { installModalBack } = await import('../src/client/effects/modal-back.ts')
  const { installModelSheetExtras } = await import('../src/client/effects/model-sheet-extras.ts')

  const cleanups = []
  const ctx = { effect: (fn) => cleanups.push(fn()) }
  installModalBack(ctx)
  installModelSheetExtras(ctx)

  assert.equal(instances.length, 0, 'desktop viewport registers zero MutationObserver instances')

  // Resize to phone
  phoneMatches = true
  for (const fn of [...mqListeners]) fn()
  assert.equal(instances.length, 1, 'phone viewport attaches exactly one shared MutationObserver on body')
  assert.equal(instances[0].connected, true)

  // Resize back to desktop
  phoneMatches = false
  for (const fn of [...mqListeners]) fn()
  assert.equal(instances[0].connected, false, 'resizing back to desktop disconnects the shared observer')

  for (const stop of cleanups) stop()
})

test('areViewTabsEqual prevents redundant state updates and updates immediately on tab mount or aria-selected flip', () => {
  const mods = loadClientBundleModules({
    useEffect() {},
    useLayoutEffect() {},
    useRef: (v) => ({ current: v }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  })
  const { areViewTabsEqual } = mods.header
  const btnA = { id: 'a' }
  const btnB = { id: 'b' }

  const prev = [
    { label: 'Chat', active: true, el: btnA },
    { label: 'Trajectory', active: false, el: btnB },
  ]
  const same = [
    { label: 'Chat', active: true, el: btnA },
    { label: 'Trajectory', active: false, el: btnB },
  ]
  const flipped = [
    { label: 'Chat', active: false, el: btnA },
    { label: 'Trajectory', active: true, el: btnB },
  ]
  const renamed = [
    { label: 'Conversation', active: true, el: btnA },
    { label: 'Trajectory', active: false, el: btnB },
  ]
  const replacedEl = [
    { label: 'Chat', active: true, el: { id: 'a2' } },
    { label: 'Trajectory', active: false, el: btnB },
  ]

  assert.equal(areViewTabsEqual(prev, same), true)
  assert.equal(areViewTabsEqual(prev, flipped), false)
  assert.equal(areViewTabsEqual(prev, renamed), false)
  assert.equal(areViewTabsEqual(prev, replacedEl), false)
  assert.equal(areViewTabsEqual(prev, [prev[0]]), false)
})

test('streaming microbenchmark & regression: 1000 chat mutations trigger zero DOM queries and zero MobileHeaderActions re-renders across all 5 real client modules', (t) => {
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevMo = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

  const { FakeMutationObserver, instances } = createFakeObserverEnv()
  const { doc, html, body, queryCounts } = createFakeDom()

  // Build realistic host DOM: header slot > <header> with tablist & panel toggle, chat flow, composer bar
  const headerSlot = new MiniElement('DIV', { 'data-slot': 'conversation.header' })
  const header = new MiniElement('HEADER')
  const tablist = new MiniElement('DIV', { role: 'tablist', 'data-conversation-tabs': '' })
  const tabChat = new MiniElement('BUTTON', { role: 'tab', 'aria-selected': 'true' })
  tabChat.textContent = 'Chat'
  const tabTraj = new MiniElement('BUTTON', { role: 'tab', 'aria-selected': 'false' })
  tabTraj.textContent = 'Trajectory'
  tablist.appendChild(tabChat)
  tablist.appendChild(tabTraj)
  const panelToggle = new MiniElement('BUTTON', { 'data-session-panel-toggle': '', 'aria-expanded': 'false' })
  header.appendChild(tablist)
  header.appendChild(panelToggle)
  headerSlot.appendChild(header)

  const chatFlow = new MiniElement('DIV', { 'data-chat-flow': '' })
  const turn = new MiniElement('DIV', { 'data-chat-flow-kind': 'assistant' })
  chatFlow.appendChild(turn)

  const composerBar = new MiniElement('DIV', { 'data-slot': 'conversation.composer.bar' })
  const rightSlot = new MiniElement('DIV', { 'data-slot': 'conversation.input.right' })
  composerBar.appendChild(rightSlot)

  body.appendChild(headerSlot)
  body.appendChild(chatFlow)
  body.appendChild(composerBar)

  globalThis.window = {
    history: { state: null, pushState() {}, replaceState() {}, back() {} },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true },
    matchMedia: () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }),
  }
  globalThis.document = doc
  globalThis.MutationObserver = FakeMutationObserver
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })

  t.after(() => {
    if (prevWin === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', prevWin)
    if (prevDoc === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDoc)
    if (prevMo === undefined) delete globalThis.MutationObserver
    else Object.defineProperty(globalThis, 'MutationObserver', prevMo)
    if (prevNav === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', prevNav)
  })

  // Minimal React hook harness tracking real state transitions in MobileHeaderActions,
  // MobileHeaderUtilities, and MobileNavOverlay
  const pendingEffects = []
  const stateSlots = []
  let viewTabsSlot = null
  let viewTabRenders = 0

  const reactStub = {
    useEffect(fn) { pendingEffects.push(fn) },
    useLayoutEffect(fn) { pendingEffects.push(fn) },
    useRef: (v) => ({ current: v }),
    useState(init) {
      const slot = { value: typeof init === 'function' ? init() : init }
      stateSlots.push(slot)
      const setter = (updater) => {
        const next = typeof updater === 'function' ? updater(slot.value) : updater
        if (!Object.is(slot.value, next)) {
          slot.value = next
          if (slot === viewTabsSlot) viewTabRenders += 1
        }
      }
      return [slot.value, setter]
    },
  }

  const mods = loadClientBundleModules(reactStub)
  const { SESSION_PANEL_TOGGLE, VIEW_TABLIST_SELECTOR } = mods.contracts
  const { OFFICIAL_PANEL } = mods.sidebar

  const cleanups = []
  const ctx = {
    effect: (fn) => cleanups.push(fn()),
    sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
    get: () => undefined,
  }

  // 1-3: Mount the 3 real effect modules
  mods.remoteSession.installRemoteSessionGuard(ctx)
  mods.modalBack.installModalBack(ctx)
  mods.modelSheetExtras.installModelSheetExtras(ctx)

  // 4: Render real MobileHeaderActions and MobileHeaderUtilities
  const slotBeforeActions = stateSlots.length
  mods.header.MobileHeaderActions({
    sessionId: 's1',
    useSessions: (sel) => sel({ projectionsBySession: {}, byId: {} }),
    useJobs: (sel) => sel({ rows: {} }),
    watchRows: () => () => {},
    t: (k) => k,
  })
  // First useState inside MobileHeaderActions is useViewTabs()
  viewTabsSlot = stateSlots[slotBeforeActions]
  mods.header.MobileHeaderUtilities({ t: (k) => k })

  // 5: Render real MobileNavOverlay
  mods.overlay.MobileNavOverlay({ toggleSidebar() {}, t: (k) => k })

  // Run all collected React effects
  for (const effectFn of pendingEffects) {
    const cleanup = effectFn()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  }

  // Verify exactly ONE MutationObserver attached to document.body across all 5 modules
  const bodyObservers = instances.filter((o) => o.target === body && o.connected)
  const docElObservers = instances.filter((o) => o.target === html && o.connected)
  assert.equal(bodyObservers.length, 1, 'exactly one MutationObserver attaches to document.body across all 5 modules')
  assert.equal(docElObservers.length, 1, 'at most one MutationObserver attaches to document.documentElement')

  const bodyObserver = bodyObservers[0]
  const docElObserver = docElObservers[0]

  // --- BEFORE baseline simulation (unfiltered observers scanning document on every mutation) ---
  queryCounts.querySelector = 0
  queryCounts.querySelectorAll = 0
  const tBeforeStart = performance.now()
  for (let i = 0; i < 1000; i += 1) {
    doc.querySelectorAll('[data-context-menu]')
    doc.querySelectorAll('[data-context-menu]')
    doc.querySelectorAll('[aria-modal="true"]:not([data-mobile-nav])')
    doc.querySelectorAll('[data-slot="conversation.composer.bar"]')
    doc.querySelector(SESSION_PANEL_TOGGLE)
    doc.querySelector(VIEW_TABLIST_SELECTOR)
    doc.querySelector(OFFICIAL_PANEL)
    doc.querySelector('[data-phase="active"]')
    doc.querySelector('[data-aionui-preview-col]')
    doc.querySelector('[data-slot="conversation.input.dock"] [data-gitgraph-chip-anchor]')
    doc.querySelector('[aria-modal="true"]')
  }
  const beforeMs = performance.now() - tBeforeStart
  const beforeQueries = queryCounts.querySelector + queryCounts.querySelectorAll

  // Reset counters before running AFTER (shared filtered dispatcher)
  queryCounts.querySelector = 0
  queryCounts.querySelectorAll = 0
  viewTabRenders = 0

  // --- AFTER (shared filtered dispatcher): 1000 streaming mutations ---
  const tAfterStart = performance.now()
  for (let i = 0; i < 1000; i += 1) {
    if (i % 2 === 0) {
      const textNode = doc.createTextNode(`token-${i} `)
      turn.appendChild(textNode)
      const rec = { type: 'childList', target: turn, addedNodes: [textNode], removedNodes: [] }
      bodyObserver.queue(rec)
      docElObserver.queue(rec)
    } else {
      const span = doc.createElement('span')
      span.textContent = `chunk-${i}`
      turn.appendChild(span)
      const rec = { type: 'childList', target: turn, addedNodes: [span], removedNodes: [] }
      bodyObserver.queue(rec)
      docElObserver.queue(rec)
    }
    bodyObserver.flush()
    docElObserver.flush()
  }
  const afterMs = performance.now() - tAfterStart
  const afterQueries = queryCounts.querySelector + queryCounts.querySelectorAll

  assert.equal(queryCounts.querySelectorAll, 0, 'zero querySelectorAll scans during 1000 streaming mutations')
  assert.equal(queryCounts.querySelector, 0, 'zero querySelector scans during 1000 streaming mutations')
  assert.equal(viewTabRenders, 0, 'zero MobileHeaderActions re-renders during 1000 streaming mutations')

  // Verify aria-selected flip on a tab updates immediately
  tabChat.setAttribute('aria-selected', 'false')
  tabTraj.setAttribute('aria-selected', 'true')
  bodyObserver.queue({ type: 'attributes', target: tabTraj, attributeName: 'aria-selected' })
  bodyObserver.flush()
  assert.equal(viewTabRenders, 1, 'aria-selected flip on [role="tab"] triggers immediate update')
  assert.equal(viewTabsSlot.value[1].active, true)

  // Verify mounting a new tab updates immediately
  const tabDiff = new MiniElement('BUTTON', { role: 'tab', 'aria-selected': 'false' })
  tabDiff.textContent = 'Diff'
  tablist.appendChild(tabDiff)
  bodyObserver.queue({ type: 'childList', target: tablist, addedNodes: [tabDiff], removedNodes: [] })
  bodyObserver.flush()
  assert.equal(viewTabRenders, 2, 'mounting a new [role="tab"] triggers immediate update')
  assert.equal(viewTabsSlot.value.length, 3)

  assert.equal(beforeQueries, 11000)
  assert.equal(afterQueries, 0)
  t.diagnostic(
    `1000 streaming mutations: before=${beforeQueries} DOM queries (${beforeMs.toFixed(1)}ms) -> after=${afterQueries} DOM queries (${afterMs.toFixed(1)}ms)`,
  )

  // Teardown: disconnecting all subscribers leaves zero active observers
  for (const stop of cleanups) stop()
  assert.equal(bodyObserver.connected, false, 'body observer disconnects when last subscriber unsubscribes')
  assert.equal(docElObserver.connected, false, 'documentElement observer disconnects when last subscriber unsubscribes')
})
