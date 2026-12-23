import assert from 'node:assert/strict'
import test from 'node:test'
import { installGestures } from '../src/client/effects/gestures.ts'
import { SESSION_LAYER, layerDepth, pushLayer, resetLayers } from '../src/client/history-nav.ts'
import { GO_HOME_EVENT } from '../src/client/nav-store.ts'

function matchesSimpleSelector(el, raw) {
  const token = raw.trim()
  if (token === '') return false
  const parts = token.match(/\[[^\]]+\]/g)
  if (parts === null || parts.join('') !== token) return false
  return parts.every((part) => {
    const body = part.slice(1, -1)
    const suffixEq = body.indexOf('$=')
    if (suffixEq !== -1) {
      const name = body.slice(0, suffixEq).trim()
      const expected = body.slice(suffixEq + 2).trim().replace(/^['"]|['"]$/g, '')
      const actual = el.getAttribute(name)
      return actual !== null && actual.endsWith(expected)
    }
    const eq = body.indexOf('=')
    if (eq !== -1) {
      const name = body.slice(0, eq).trim()
      const expected = body.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '')
      return el.getAttribute(name) === expected
    }
    return el.getAttribute(body.trim()) !== null
  })
}

class StubElement {
  constructor(attrs = {}, { onClick = null } = {}) {
    this.attrs = new Map(Object.entries(attrs))
    this.parentElement = null
    this.children = []
    this.style = { transform: '', transition: '' }
    this.scrollTop = 0
    this.scrollLeft = 0
    this.scrollWidth = 0
    this.clientWidth = 0
    this.clicks = 0
    this._onClick = onClick
    this._listeners = new Map()
  }

  append(...nodes) {
    for (const node of nodes) {
      node.parentElement = this
      this.children.push(node)
    }
    return this
  }

  remove() {
    if (this.parentElement === null) return
    const idx = this.parentElement.children.indexOf(this)
    if (idx !== -1) this.parentElement.children.splice(idx, 1)
    this.parentElement = null
  }

  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null
  }

  matches(selector) {
    return selector.split(',').some((part) => matchesSimpleSelector(this, part))
  }

  closest(selector) {
    let cur = this
    while (cur !== null) {
      if (cur.matches(selector)) return cur
      cur = cur.parentElement
    }
    return null
  }

  querySelector(selector) {
    for (const child of this.children) {
      if (child.matches(selector)) return child
      const nested = child.querySelector(selector)
      if (nested !== null) return nested
    }
    return null
  }

  click() {
    this.clicks += 1
    if (this._onClick !== null) this._onClick()
  }

  addEventListener(type, fn) {
    let set = this._listeners.get(type)
    if (set === undefined) {
      set = new Set()
      this._listeners.set(type, set)
    }
    set.add(fn)
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn)
  }

  dispatch(type, event = {}) {
    for (const fn of [...(this._listeners.get(type) ?? [])]) fn(event)
  }
}

function createHarness(t, { reducedMotion = false } = {}) {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevElement = Object.getOwnPropertyDescriptor(globalThis, 'Element')
  const prevCustomEvent = Object.getOwnPropertyDescriptor(globalThis, 'CustomEvent')
  const prevHistory = Object.getOwnPropertyDescriptor(globalThis, 'history')
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  const prevDateNow = Date.now

  let now = 1000
  Date.now = () => now

  resetLayers()

  const root = new StubElement({ 'data-root': '' })
  const docListeners = new Map()
  const winListeners = new Map()
  const dispatchedWindowEvents = []
  const cleanups = []
  const historyEntries = [{ state: null }]
  let historyIndex = 0

  const phoneMql = {
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }
  const reducedMql = {
    matches: reducedMotion,
    addEventListener() {},
    removeEventListener() {},
  }

  const emitWindow = (type, event = {}) => {
    for (const fn of [...(winListeners.get(type) ?? [])]) fn(event)
  }

  globalThis.Element = StubElement
  globalThis.CustomEvent = class StubCustomEvent {
    constructor(type, init = {}) {
      this.type = type
      this.detail = init.detail
    }
  }
  globalThis.location = { href: 'https://example.test/' }
  globalThis.history = {
    pushState(state) {
      historyEntries.length = historyIndex + 1
      historyEntries.push({ state })
      historyIndex += 1
    },
    back() {
      if (historyIndex === 0) return
      historyIndex -= 1
      emitWindow('popstate', { state: historyEntries[historyIndex].state })
    },
    go(delta) {
      const next = Math.max(0, Math.min(historyEntries.length - 1, historyIndex + delta))
      if (next === historyIndex) return
      historyIndex = next
      emitWindow('popstate', { state: historyEntries[historyIndex].state })
    },
  }
  globalThis.window = {
    matchMedia: (query) => (query.includes('prefers-reduced-motion') ? reducedMql : phoneMql),
    addEventListener: (type, fn) => {
      let set = winListeners.get(type)
      if (set === undefined) {
        set = new Set()
        winListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener: (type, fn) => {
      winListeners.get(type)?.delete(fn)
    },
    dispatchEvent: (event) => {
      dispatchedWindowEvents.push(event)
      return true
    },
  }
  globalThis.document = {
    querySelector: (selector) => root.querySelector(selector),
    addEventListener: (type, fn) => {
      let set = docListeners.get(type)
      if (set === undefined) {
        set = new Set()
        docListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener: (type, fn) => {
      docListeners.get(type)?.delete(fn)
    },
  }

  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
  }
  installGestures(ctx)

  t.after(() => {
    for (const dispose of cleanups) dispose()
    resetLayers()
    Date.now = prevDateNow
    if (prevWindow === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', prevWindow)
    if (prevDocument === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDocument)
    if (prevElement === undefined) delete globalThis.Element
    else Object.defineProperty(globalThis, 'Element', prevElement)
    if (prevCustomEvent === undefined) delete globalThis.CustomEvent
    else Object.defineProperty(globalThis, 'CustomEvent', prevCustomEvent)
    if (prevHistory === undefined) delete globalThis.history
    else Object.defineProperty(globalThis, 'history', prevHistory)
    if (prevLocation === undefined) delete globalThis.location
    else Object.defineProperty(globalThis, 'location', prevLocation)
  })

  const emitDoc = (type, event) => {
    for (const fn of [...(docListeners.get(type) ?? [])]) fn(event)
  }

  return {
    root,
    dispatchedWindowEvents,
    historyDepth: () => historyIndex,
    emitDoc,
    advanceTime: (ms) => { now += ms },
    edgeSwipeBack: ({ startX = 10, startY = 200, endX = 160, endY = 205, target = root } = {}) => {
      emitDoc('touchstart', { touches: [{ clientX: startX, clientY: startY, target }], target })
      emitDoc('touchend', { changedTouches: [{ clientX: endX, clientY: endY }] })
    },
    dragSheet: (target, { startY = 300, moves = [], durationMs = 200 } = {}) => {
      emitDoc('touchstart', { touches: [{ clientX: 120, clientY: startY }], target })
      let prevented = 0
      const stepMs = moves.length > 0 ? Math.floor(durationMs / moves.length) : 0
      for (const y of moves) {
        now += stepMs
        emitDoc('touchmove', {
          touches: [{ clientX: 120, clientY: y }],
          preventDefault() { prevented += 1 },
        })
      }
      emitDoc('touchend', { changedTouches: [{ clientX: 120, clientY: moves.at(-1) ?? startY }] })
      return { prevented }
    },
  }
}

test('left-edge swipe closes share-range-sheet first, then info-sheet on second swipe', (t) => {
  const h = createHarness(t)

  const infoLayer = new StubElement({ 'data-mobile-nav': 'info-layer' })
  const infoMask = new StubElement({ 'data-mobile-nav': 'info-mask' }, {
    onClick: () => infoLayer.remove(),
  })
  const infoSheet = new StubElement({ 'data-mobile-nav': 'info-sheet' })

  const shareLayer = new StubElement({ 'data-mobile-nav': 'share-range-layer' })
  const shareMask = new StubElement({ 'data-mobile-nav': 'share-range-mask' }, {
    onClick: () => shareLayer.remove(),
  })
  const shareSheet = new StubElement({ 'data-mobile-nav': 'share-range-sheet' })

  // Mount in exact production DOM order: info-sheet precedes share-range-layer.
  shareLayer.append(shareMask, shareSheet)
  infoLayer.append(infoMask, infoSheet, shareLayer)
  h.root.append(infoLayer)

  h.edgeSwipeBack()
  assert.equal(shareMask.clicks, 1, 'first swipe clicks share-range-mask')
  assert.equal(infoMask.clicks, 0, 'first swipe leaves info-sheet open')
  assert.notEqual(document.querySelector('[data-mobile-nav="info-sheet"]'), null)
  assert.equal(document.querySelector('[data-mobile-nav="share-range-sheet"]'), null)

  h.edgeSwipeBack()
  assert.equal(infoMask.clicks, 1, 'second swipe clicks info-mask after share-range-sheet closed')
  assert.equal(document.querySelector('[data-mobile-nav="info-sheet"]'), null)
})

test('an in-progress export blocks drag and edge dismissal without closing the sheet underneath', (t) => {
  const h = createHarness(t)
  const infoMask = new StubElement({ 'data-mobile-nav': 'info-mask' })
  const infoSheet = new StubElement({ 'data-mobile-nav': 'info-sheet' })
  const shareMask = new StubElement({ 'data-mobile-nav': 'share-range-mask' })
  const shareSheet = new StubElement({ 'data-mobile-nav': 'share-range-sheet', 'aria-busy': 'true' })
  h.root.append(infoMask, infoSheet, new StubElement().append(shareMask, shareSheet))

  h.edgeSwipeBack()
  assert.equal(h.dragSheet(shareSheet, { moves: [350, 420] }).prevented, 0)
  assert.equal(shareMask.clicks, 0)
  assert.equal(infoMask.clicks, 0)
  assert.equal(h.dispatchedWindowEvents.length, 0)

  shareSheet.attrs.set('aria-busy', 'false')
  h.edgeSwipeBack()
  assert.equal(shareMask.clicks, 1)
})

test('left-edge swipe fallback order remains home-sheet -> sidebar -> GO_HOME_EVENT when share-range-sheet is closed', (t) => {
  const h = createHarness(t)

  const home = new StubElement({ 'data-mobile-nav': 'home', 'data-view': 'session' })
  const homeLayer = new StubElement({ 'data-mobile-nav': 'home-layer' })
  const homeMask = new StubElement({ 'data-mobile-nav': 'home-mask' }, {
    onClick: () => homeLayer.remove(),
  })
  const homeSheet = new StubElement({ 'data-mobile-nav': 'home-sheet' })
  homeLayer.append(homeMask, homeSheet)

  const sidebarPanel = new StubElement({
    'data-sidebar-right-panel': '',
    'data-sidebar-right-open': '',
  })
  const sidebarCollapse = new StubElement({ 'data-sidebar-right-toggle': '' }, {
    onClick: () => sidebarPanel.attrs.delete('data-sidebar-right-open'),
  })
  sidebarPanel.append(sidebarCollapse)

  h.root.append(home, homeLayer, sidebarPanel)

  h.edgeSwipeBack()
  assert.equal(homeMask.clicks, 1, 'closes home-sheet first')
  assert.equal(sidebarCollapse.clicks, 0)
  assert.equal(h.dispatchedWindowEvents.length, 0)

  h.edgeSwipeBack()
  assert.equal(sidebarCollapse.clicks, 1, 'closes open sidebar next')
  assert.equal(h.dispatchedWindowEvents.length, 0)

  h.edgeSwipeBack()
  assert.equal(h.dispatchedWindowEvents.length, 1, 'dispatches GO_HOME_EVENT on session view')
  assert.equal(h.dispatchedWindowEvents[0].type, GO_HOME_EVENT)

  home.attrs.set('data-view', 'home')
  h.edgeSwipeBack()
  assert.equal(h.dispatchedWindowEvents.length, 1, 'no-op on home view')
})

test('dragging share-range-sheet down past threshold clicks share-range-mask and keeps info-sheet open', (t) => {
  const h = createHarness(t)

  const infoLayer = new StubElement({ 'data-mobile-nav': 'info-layer' })
  const infoMask = new StubElement({ 'data-mobile-nav': 'info-mask' })
  const infoSheet = new StubElement({ 'data-mobile-nav': 'info-sheet' })

  const shareLayer = new StubElement({ 'data-mobile-nav': 'share-range-layer' })
  const shareMask = new StubElement({ 'data-mobile-nav': 'share-range-mask' })
  const shareSheet = new StubElement({ 'data-mobile-nav': 'share-range-sheet' })
  const innerOption = new StubElement({ role: 'radio' })
  shareSheet.append(innerOption)
  shareLayer.append(shareMask, shareSheet)
  infoLayer.append(infoMask, infoSheet, shareLayer)
  h.root.append(infoLayer)

  const { prevented } = h.dragSheet(innerOption, {
    startY: 300,
    moves: [312, 350, 395],
    durationMs: 300,
  })

  assert.ok(prevented > 0, 'touchmove prevents default once drag commits')
  assert.equal(shareMask.clicks, 1, 'dragging past 80px clicks share-range-mask')
  assert.equal(infoMask.clicks, 0, 'underlying info-mask is untouched')
  assert.equal(shareSheet.style.transform, '')
  assert.equal(shareSheet.style.transition, '')
})

test('dragging share-range-sheet below threshold snaps back without closing', (t) => {
  const h = createHarness(t)

  const shareLayer = new StubElement({ 'data-mobile-nav': 'share-range-layer' })
  const shareMask = new StubElement({ 'data-mobile-nav': 'share-range-mask' })
  const shareSheet = new StubElement({ 'data-mobile-nav': 'share-range-sheet' })
  shareLayer.append(shareMask, shareSheet)
  h.root.append(shareLayer)

  // dy = 30px (<= 80px), duration = 400ms -> velocity = 0.075 (<= 0.5)
  h.dragSheet(shareSheet, {
    startY: 300,
    moves: [310, 320, 330],
    durationMs: 400,
  })

  assert.equal(shareMask.clicks, 0, 'below-threshold drag does not click share-range-mask')
  assert.equal(shareSheet.style.transform, '', 'transform resets for snap-back')
  assert.match(shareSheet.style.transition, /^transform /, 'snap-back transition is applied')

  shareSheet.dispatch('transitionend')
  assert.equal(shareSheet.style.transition, '', 'transition clears on transitionend')
})

test('dragging inside a scrolled share-range-sheet does not trigger drag-to-close', (t) => {
  const h = createHarness(t)

  const shareLayer = new StubElement({ 'data-mobile-nav': 'share-range-layer' })
  const shareMask = new StubElement({ 'data-mobile-nav': 'share-range-mask' })
  const shareSheet = new StubElement({ 'data-mobile-nav': 'share-range-sheet' })
  shareSheet.scrollTop = 24
  shareLayer.append(shareMask, shareSheet)
  h.root.append(shareLayer)

  const { prevented } = h.dragSheet(shareSheet, {
    startY: 300,
    moves: [350, 420],
    durationMs: 150,
  })

  assert.equal(prevented, 0)
  assert.equal(shareMask.clicks, 0)
  assert.equal(shareSheet.style.transform, '')
})

test('left-edge swipe closes history-nav layers (pwa-install-sheet and [aria-modal="true"]) in LIFO order without going home', (t) => {
  const h = createHarness(t)
  const home = new StubElement({ 'data-mobile-nav': 'home', 'data-view': 'session' })
  h.root.append(home)

  const closed = []
  pushLayer({ id: SESSION_LAYER, close: () => closed.push(SESSION_LAYER) })
  pushLayer({ id: 'pwa-install-sheet', close: () => closed.push('pwa-install-sheet') })
  pushLayer({ id: 'modal-1', close: () => closed.push('modal-1') })

  assert.equal(layerDepth(), 3)
  assert.equal(h.historyDepth(), 3)

  h.edgeSwipeBack()
  assert.deepEqual(closed, ['modal-1'], 'first swipe pops top modal layer')
  assert.equal(layerDepth(), 2)
  assert.equal(h.historyDepth(), 2)
  assert.equal(h.dispatchedWindowEvents.length, 0)

  h.edgeSwipeBack()
  assert.deepEqual(closed, ['modal-1', 'pwa-install-sheet'], 'second swipe pops pwa-install-sheet')
  assert.equal(layerDepth(), 1)
  assert.equal(h.historyDepth(), 1)
  assert.equal(h.dispatchedWindowEvents.length, 0)

  h.edgeSwipeBack()
  assert.equal(h.dispatchedWindowEvents.length, 1, 'third swipe dispatches GO_HOME_EVENT once overlays are gone')
  assert.equal(h.dispatchedWindowEvents[0].type, GO_HOME_EVENT)
})

test('left-edge swipe in session closes modal -> sidebar -> GO_HOME_EVENT in order', (t) => {
  const h = createHarness(t)
  const home = new StubElement({ 'data-mobile-nav': 'home', 'data-view': 'session' })
  const sidebarPanel = new StubElement({
    'data-sidebar-right-panel': '',
    'data-sidebar-right-open': '',
  })
  const sidebarCollapse = new StubElement({ 'data-sidebar-right-toggle': '' }, {
    onClick: () => sidebarPanel.attrs.delete('data-sidebar-right-open'),
  })
  sidebarPanel.append(sidebarCollapse)
  h.root.append(home, sidebarPanel)

  const closed = []
  pushLayer({ id: SESSION_LAYER, close: () => closed.push(SESSION_LAYER) })
  pushLayer({ id: 'modal-settings', close: () => closed.push('modal-settings') })

  h.edgeSwipeBack()
  assert.deepEqual(closed, ['modal-settings'], 'first swipe closes top modal')
  assert.equal(sidebarCollapse.clicks, 0)
  assert.equal(h.dispatchedWindowEvents.length, 0)

  h.edgeSwipeBack()
  assert.equal(sidebarCollapse.clicks, 1, 'second swipe closes open sidebar before leaving session')
  assert.equal(h.dispatchedWindowEvents.length, 0)

  h.edgeSwipeBack()
  assert.equal(h.dispatchedWindowEvents.length, 1, 'third swipe leaves session')
  assert.equal(h.dispatchedWindowEvents[0].type, GO_HOME_EVENT)
})

test('aria-busy="true" on top history-nav layer blocks edge swipe without falling through', (t) => {
  const h = createHarness(t)
  const home = new StubElement({ 'data-mobile-nav': 'home', 'data-view': 'session' })
  const modal = new StubElement({ 'aria-modal': 'true', 'aria-busy': 'true' })
  h.root.append(home, modal)

  const closed = []
  pushLayer({ id: SESSION_LAYER, close: () => closed.push(SESSION_LAYER) })
  pushLayer({ id: 'session-info', close: () => closed.push('session-info') })
  pushLayer({
    id: 'modal-busy',
    close: () => closed.push('modal-busy'),
    isBusy: () => modal.getAttribute('aria-busy') === 'true',
  })

  h.edgeSwipeBack()
  assert.deepEqual(closed, [], 'busy top layer blocks dismissal')
  assert.equal(layerDepth(), 3)
  assert.equal(h.historyDepth(), 3)
  assert.equal(h.dispatchedWindowEvents.length, 0)

  // Browser/system back (popstate) cannot be cancelled and still pops the busy layer directly.
  globalThis.history.back()
  assert.deepEqual(closed, ['modal-busy'], 'system back pops busy layer directly via popstate')
  assert.equal(layerDepth(), 2)
  assert.equal(h.historyDepth(), 2)
  assert.equal(h.dispatchedWindowEvents.length, 0)

  // Re-push busy modal, then clear aria-busy to confirm custom edge swipe resumes.
  pushLayer({
    id: 'modal-busy',
    close: () => closed.push('modal-busy'),
    isBusy: () => modal.getAttribute('aria-busy') === 'true',
  })
  modal.attrs.set('aria-busy', 'false')
  h.edgeSwipeBack()
  assert.deepEqual(closed, ['modal-busy', 'modal-busy'], 'unblocked layer closes on next swipe')
  assert.equal(layerDepth(), 2)
  assert.equal(h.historyDepth(), 2)
})

test('touchcancel clears left-edge swipe start state so subsequent touchend does not navigate', (t) => {
  const h = createHarness(t)
  const home = new StubElement({ 'data-mobile-nav': 'home', 'data-view': 'session' })
  h.root.append(home)

  h.emitDoc('touchstart', { touches: [{ clientX: 8, clientY: 200, target: h.root }], target: h.root })
  h.emitDoc('touchcancel', {})
  h.emitDoc('touchend', { changedTouches: [{ clientX: 180, clientY: 202 }] })

  assert.equal(h.dispatchedWindowEvents.length, 0, 'cancelled gesture must not trigger GO_HOME_EVENT')
})

test('left-edge swipe inside a horizontally scrolled container is ignored, while scrollLeft === 0 remains eligible', (t) => {
  const h = createHarness(t)
  const home = new StubElement({ 'data-mobile-nav': 'home', 'data-view': 'session' })
  const codeBlock = new StubElement({ 'data-code-block': '' })
  codeBlock.scrollWidth = 640
  codeBlock.clientWidth = 320
  codeBlock.scrollLeft = 48
  const codeLine = new StubElement({ 'data-code-line': '' })
  codeBlock.append(codeLine)
  h.root.append(home, codeBlock)

  const closed = []
  pushLayer({ id: 'modal-1', close: () => closed.push('modal-1') })

  h.edgeSwipeBack({ target: codeLine })
  assert.deepEqual(closed, [], 'swipe on scrolled code block does not pop layer')
  assert.equal(h.dispatchedWindowEvents.length, 0)

  // Also test a text-node-like target whose parentElement is inside the scrolled container.
  h.edgeSwipeBack({ target: { parentElement: codeLine } })
  assert.deepEqual(closed, [], 'swipe on text node inside scrolled code block does not pop layer')
  assert.equal(h.dispatchedWindowEvents.length, 0)

  // Once scrolled back to the left edge (scrollLeft === 0), swipe-back works again.
  codeBlock.scrollLeft = 0
  h.edgeSwipeBack({ target: codeLine })
  assert.deepEqual(closed, ['modal-1'], 'swipe works when container is at scrollLeft === 0')
})
