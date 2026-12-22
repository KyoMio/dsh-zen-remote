'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')

class FakeElement {
  constructor(tagName, attrs = {}) {
    this.nodeType = 1
    this.tagName = String(tagName || 'DIV').toUpperCase()
    this.attrs = { ...attrs }
    this.children = []
    this.childNodes = []
    this.parentNode = null
    this.style = { visibility: '' }
    this.dataset = {}
    this.animateCalls = 0
  }

  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null
  }

  get isConnected() {
    let cur = this
    while (cur) {
      if (cur._isRoot) return true
      cur = cur.parentNode
    }
    return false
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    if (child.nodeType === 1) this.children.push(child)
    return child
  }

  removeChild(child) {
    this.childNodes = this.childNodes.filter((n) => n !== child)
    this.children = this.children.filter((n) => n !== child)
    if (child.parentNode === this) child.parentNode = null
    return child
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this)
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
  }

  setAttribute(name, value) {
    this.attrs[name] = String(value)
  }

  removeAttribute(name) {
    delete this.attrs[name]
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name)
  }

  matches(selector) {
    for (const part of String(selector).split(',')) {
      const sel = part.trim()
      if (!sel) continue
      if (this._matchesSimple(sel)) return true
    }
    return false
  }

  _matchesSimple(sel) {
    let rest = sel
    const notMatches = [...rest.matchAll(/:not\(([^)]+)\)/g)]
    rest = rest.replace(/:not\([^)]+\)/g, '')
    for (const m of notMatches) {
      if (this._matchesSimple(m[1].trim())) return false
    }
    const tagMatch = /^([a-zA-Z0-9-]+)/.exec(rest)
    if (tagMatch && this.tagName !== tagMatch[1].toUpperCase()) return false
    const attrRegex = /\[([^\]=]+)(?:="([^"]*)")?\]/g
    let m
    while ((m = attrRegex.exec(rest)) !== null) {
      const key = m[1]
      const expected = m[2]
      if (!this.hasAttribute(key)) return false
      if (expected !== undefined && this.getAttribute(key) !== expected) return false
    }
    return true
  }

  closest(selector) {
    let cur = this
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur
      cur = cur.parentNode
    }
    return null
  }

  querySelectorAll(selector) {
    const out = []
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }

  animate() {
    this.animateCalls += 1
    return {}
  }
}

class FakeText {
  constructor(text) {
    this.nodeType = 3
    this.textContent = text
    this.parentNode = null
  }
}

function setupFakeDom() {
  const body = new FakeElement('BODY')
  body._isRoot = true
  const docEl = new FakeElement('HTML')
  docEl._isRoot = true
  const observers = []
  const rafQueue = []
  let rafSeq = 0
  let queryAllCalls = 0
  let computedStyleCalls = 0

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.observed = []
      this.disconnected = false
      this.takeRecordsCalls = 0
      observers.push(this)
    }
    observe(target, options) {
      this.observed.push({ target, options })
      this.disconnected = false
    }
    disconnect() {
      this.disconnected = true
    }
    takeRecords() {
      this.takeRecordsCalls += 1
      return []
    }
  }

  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
  }

  globalThis.MutationObserver = FakeMutationObserver
  globalThis.requestAnimationFrame = (cb) => {
    rafSeq += 1
    rafQueue.push({ id: rafSeq, cb, cancelled: false })
    return rafSeq
  }
  globalThis.cancelAnimationFrame = (id) => {
    const entry = rafQueue.find((r) => r.id === id)
    if (entry) entry.cancelled = true
  }
  globalThis.getComputedStyle = (el) => {
    computedStyleCalls += 1
    return { visibility: el.style.visibility || 'hidden' }
  }
  globalThis.document = {
    body,
    documentElement: docEl,
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => {
      queryAllCalls += 1
      return body.querySelectorAll(sel)
    },
    createElement: (tag) => new FakeElement(tag),
    createComment: () => ({ nodeType: 8, parentNode: null, remove() {} }),
  }
  globalThis.window = {
    matchMedia: () => ({
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  }

  const flushRaf = () => {
    const batch = rafQueue.splice(0, rafQueue.length)
    for (const item of batch) {
      if (!item.cancelled) item.cb(16)
    }
  }

  const activeObservers = () => observers.filter((o) => !o.disconnected)

  const restore = () => {
    globalThis.document = prev.document
    globalThis.window = prev.window
    globalThis.MutationObserver = prev.MutationObserver
    globalThis.requestAnimationFrame = prev.requestAnimationFrame
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame
    globalThis.getComputedStyle = prev.getComputedStyle
  }

  return {
    body,
    docEl,
    observers,
    activeObservers,
    rafQueue,
    flushRaf,
    getQueryAllCalls: () => queryAllCalls,
    resetCounters: () => {
      queryAllCalls = 0
      computedStyleCalls = 0
    },
    getComputedStyleCalls: () => computedStyleCalls,
    restore,
  }
}

test('dom-observer-hub shares one document.body observer, coalesces mutations into one rAF, and disconnects on last unsubscribe', async () => {
  const env = setupFakeDom()
  try {
    const { subscribeDomObserver } = await import('../src/client/effects/dom-observer-hub.ts')

    const receivedA = []
    const receivedB = []
    const unsubA = subscribeDomObserver({
      childList: true,
      onMutation: (records) => receivedA.push(records.length),
    })
    assert.equal(env.activeObservers().length, 1, 'attaches one body observer for first subscriber')

    const unsubB = subscribeDomObserver({
      attributes: ['aria-modal', 'style'],
      onMutation: (records) => receivedB.push(records.length),
    })
    assert.equal(env.activeObservers().length, 1, 'keeps at most one active body observer for multiple subscribers')
    const lastObserve = env.activeObservers()[0].observed.at(-1)
    assert.equal(lastObserve.target, env.body)
    assert.equal(lastObserve.options.childList, true)
    assert.equal(lastObserve.options.attributes, true)
    assert.deepEqual(lastObserve.options.attributeFilter, ['aria-modal', 'style'])

    const obs = env.activeObservers()[0]
    const div = new FakeElement('DIV')
    env.body.appendChild(div)
    // Emit three mutation batches in the same animation frame
    obs.cb([{ type: 'childList', target: env.body, addedNodes: [div], removedNodes: [], attributeName: null }])
    obs.cb([{ type: 'childList', target: div, addedNodes: [new FakeText('a')], removedNodes: [], attributeName: null }])
    obs.cb([{ type: 'attributes', target: div, addedNodes: [], removedNodes: [], attributeName: 'style' }])

    assert.equal(receivedA.length, 0, 'callbacks do not run synchronously inside mutation observer')
    assert.equal(receivedB.length, 0, 'callbacks do not run synchronously inside mutation observer')
    assert.equal(env.rafQueue.length, 1, 'multiple mutation batches schedule only one rAF pass')

    env.flushRaf()
    assert.deepEqual(receivedA, [3], 'coalesced all 3 records into one frame pass for subscriber A')
    assert.deepEqual(receivedB, [3], 'coalesced all 3 records into one frame pass for subscriber B')

    unsubA()
    assert.equal(env.activeObservers().length, 1, 'observer stays attached while one subscriber remains')
    unsubB()
    assert.equal(env.activeObservers().length, 0, 'observer disconnects when last subscriber unsubscribes')
  } finally {
    env.restore()
  }
})

test('transcript streaming mutations skip modal, context-menu, composer, and aionui-compat scans with zero getComputedStyle calls', async () => {
  const env = setupFakeDom()
  try {
    const {
      subscribeDomObserver,
      recordsTouchSelector,
      recordsTouchAttributes,
    } = await import('../src/client/effects/dom-observer-hub.ts')
    const { installAionuiCompat } = await import('../src/client/effects/aionui-compat.ts')

    const frame = new FakeElement('DIV', { 'data-mobile-nav': 'frame' })
    const previewCol = new FakeElement('DIV', { 'data-aionui-preview-col': '' })
    const explorerCol = new FakeElement('DIV', { 'data-aionui-explorer-col': '' })
    const phase = new FakeElement('DIV', { 'data-phase': '' })
    const flow = new FakeElement('DIV', { 'data-chat-flow': '' })
    const step = new FakeElement('DIV', { 'data-chat-flow-kind': 'assistant-step' })
    const prose = new FakeElement('P')
    step.appendChild(prose)
    flow.appendChild(step)
    phase.appendChild(flow)
    env.body.appendChild(frame)
    env.body.appendChild(previewCol)
    env.body.appendChild(explorerCol)
    env.body.appendChild(phase)

    const cleanups = []
    installAionuiCompat({ effect: (fn) => { cleanups.push(fn()) } })

    let modalRuns = 0
    let menuRuns = 0
    let composerRuns = 0
    let flowRuns = 0

    cleanups.push(subscribeDomObserver({
      childList: true,
      attributes: ['aria-modal'],
      match: (records) => recordsTouchAttributes(records, ['aria-modal'])
        || recordsTouchSelector(records, '[aria-modal="true"]', { skipChatFlow: true }),
      onMutation: () => { modalRuns += 1 },
    }))
    cleanups.push(subscribeDomObserver({
      childList: true,
      attributes: ['disabled', 'aria-disabled'],
      match: (records) => recordsTouchSelector(records, '[data-context-menu]', {
        skipChatFlow: true,
        includeAttributes: ['disabled', 'aria-disabled'],
      }),
      onMutation: () => { menuRuns += 1 },
    }))
    cleanups.push(subscribeDomObserver({
      childList: true,
      match: (records) => recordsTouchSelector(
        records,
        '[data-slot="conversation.composer.bar"], [data-slot="conversation.input.dock"], [data-mobile-nav="composer-chips"]',
        { skipChatFlow: true },
      ),
      onMutation: () => { composerRuns += 1 },
    }))
    cleanups.push(subscribeDomObserver({
      childList: true,
      match: (records) => recordsTouchSelector(records, '[data-chat-flow], [data-phase], [data-chat-group-key]'),
      onMutation: () => { flowRuns += 1 },
    }))

    assert.equal(env.activeObservers().length, 1, 'all subscribers share one body observer')
    env.resetCounters()

    // Simulate active token streaming inside [data-chat-flow] + style churn on a streaming span
    const tokenSpan = new FakeElement('SPAN')
    tokenSpan.appendChild(new FakeText('hello world'))
    prose.appendChild(tokenSpan)
    const obs = env.activeObservers()[0]
    obs.cb([
      { type: 'childList', target: prose, addedNodes: [tokenSpan], removedNodes: [], attributeName: null },
      { type: 'attributes', target: tokenSpan, addedNodes: [], removedNodes: [], attributeName: 'style' },
      { type: 'attributes', target: prose, addedNodes: [], removedNodes: [], attributeName: 'class' },
    ])
    assert.equal(env.getComputedStyleCalls(), 0, 'zero synchronous getComputedStyle calls during mutation callback')
    env.flushRaf()

    assert.equal(modalRuns, 0, 'transcript streaming skips modal scan')
    assert.equal(menuRuns, 0, 'transcript streaming skips context-menu scan')
    assert.equal(composerRuns, 0, 'transcript streaming skips composer scan')
    assert.equal(flowRuns, 1, 'chat-flow subscriber still receives coalesced streaming batch')
    assert.equal(env.getComputedStyleCalls(), 0, 'unrelated style/class mutations do not call getComputedStyle')

    // Now open a modal, a context menu, and toggle explorer column visibility
    const modal = new FakeElement('DIV', { 'aria-modal': 'true' })
    const menu = new FakeElement('DIV', { 'data-context-menu': '' })
    env.body.appendChild(modal)
    env.body.appendChild(menu)
    explorerCol.style.visibility = 'visible'
    frame.setAttribute('data-aionui-explorer-open', '')

    obs.cb([
      { type: 'childList', target: env.body, addedNodes: [modal, menu], removedNodes: [], attributeName: null },
      { type: 'attributes', target: frame, addedNodes: [], removedNodes: [], attributeName: 'data-aionui-explorer-open' },
    ])
    assert.equal(env.getComputedStyleCalls(), 0, 'still zero synchronous getComputedStyle before rAF')
    env.flushRaf()

    assert.equal(modalRuns, 1, 'modal appearance triggers modal scan')
    assert.equal(menuRuns, 1, 'context menu appearance triggers menu scan')
    assert.equal(composerRuns, 0, 'unrelated modal/menu does not trigger composer scan')
    assert.equal(explorerCol.animateCalls, 1, 'explorer rise animation replays in rAF when opened')
    assert.equal(env.getComputedStyleCalls(), 1, 'only the changed column reads getComputedStyle in rAF')

    for (const stop of cleanups) stop()
    assert.equal(env.activeObservers().length, 0, 'all unsubscribes tear down shared observer')
  } finally {
    env.restore()
  }
})
