// Back-gesture layer stack. Android's system back is the browser's back, so
// the page stack has to be mirrored into history or the gesture leaves the
// PWA (see history-nav.ts). These drive the real module against a minimal
// history/window stub — no DOM, no session, no DSH.
const assert = require('node:assert/strict')
const test = require('node:test')

/** Minimal history + popstate wiring, faithful to the ordering that matters. */
function harness(t) {
  const prevWindow = Object.getOwnPropertyDescriptor(global, 'window')
  const prevLocation = Object.getOwnPropertyDescriptor(global, 'location')
  const prevHistory = Object.getOwnPropertyDescriptor(global, 'history')
  t.after(() => {
    if (prevWindow === undefined) delete global.window
    else Object.defineProperty(global, 'window', prevWindow)
    if (prevLocation === undefined) delete global.location
    else Object.defineProperty(global, 'location', prevLocation)
    if (prevHistory === undefined) delete global.history
    else Object.defineProperty(global, 'history', prevHistory)
  })
  const entries = [{ state: null }]
  let index = 0
  let onPop = null
  global.window = {
    addEventListener: (type, fn) => { if (type === 'popstate') onPop = fn },
    removeEventListener: () => {},
  }
  global.location = { href: 'https://example.test/' }
  global.history = {
    pushState(state) { entries.length = index + 1; entries.push({ state }); index += 1 },
    back() {
      if (index === 0) return
      index -= 1
      onPop && onPop({ state: entries[index].state })
    },
  }
  return { depth: () => index }
}

async function load() {
  // Fresh module per test: the stack is module-level state. Imports the .ts
  // source directly via Node's type stripping, the same way this repo's
  // check-*.mjs self-checks do — the client build inlines everything into one
  // bundle, so there is no standalone module to load.
  const mod = await import('../src/client/history-nav.ts?' + Math.random())
  return mod
}

test('a layer gives the back gesture something to close instead of exiting', async (t) => {
  const h = harness(t)
  const { pushLayer, hasLayer, layerDepth } = await load()
  let closed = false
  pushLayer({ id: 'session', close: () => { closed = true } })
  assert.equal(hasLayer('session'), true)
  assert.equal(h.depth(), 1, 'one history entry to spend')
  global.history.back()
  assert.equal(closed, true, 'back closed the layer')
  assert.equal(layerDepth(), 0)
})

test('nested layers close top-down, one gesture each', async (t) => {
  harness(t)
  const { pushLayer, layerDepth } = await load()
  const order = []
  pushLayer({ id: 'session', close: () => order.push('session') })
  pushLayer({ id: 'info', close: () => order.push('info') })
  assert.equal(layerDepth(), 2)
  global.history.back()
  assert.deepEqual(order, ['info'], 'the sheet closes first, the session stays')
  global.history.back()
  assert.deepEqual(order, ['info', 'session'])
})

test('popLayer rewinds instead of flipping state, so the two never drift', async (t) => {
  harness(t)
  const { pushLayer, popLayer, layerDepth } = await load()
  let closed = 0
  pushLayer({ id: 'info', close: () => { closed += 1 } })
  popLayer('info')
  assert.equal(closed, 1, 'closed exactly once, via popstate')
  assert.equal(layerDepth(), 0, 'history and the stack agree')
})

test('closing out of order does not take the layer above with it', async (t) => {
  harness(t)
  const { pushLayer, popLayer, hasLayer } = await load()
  const order = []
  pushLayer({ id: 'session', close: () => order.push('session') })
  pushLayer({ id: 'modal-1', close: () => order.push('modal-1') })
  popLayer('session')
  assert.deepEqual(order, ['session'], 'only the named layer closed')
  assert.equal(hasLayer('modal-1'), true, 'the deeper layer is still open')
})

test('one gesture crossing several entries closes every layer above the target', async (t) => {
  const h = harness(t)
  const { pushLayer, layerDepth } = await load()
  const order = []
  pushLayer({ id: 'a', close: () => order.push('a') })
  pushLayer({ id: 'b', close: () => order.push('b') })
  pushLayer({ id: 'c', close: () => order.push('c') })
  // A restored session or a fast double-back can land more than one entry down.
  global.history.back()
  global.history.back()
  assert.deepEqual(order, ['c', 'b'])
  assert.equal(layerDepth(), 1)
  assert.equal(h.depth(), 1)
})

test('a throwing layer does not strand the ones underneath it', async (t) => {
  harness(t)
  const { pushLayer, layerDepth } = await load()
  let bottom = false
  pushLayer({ id: 'bottom', close: () => { bottom = true } })
  pushLayer({ id: 'boom', close: () => { throw new Error('nope') } })
  global.history.back()
  global.history.back()
  assert.equal(bottom, true)
  assert.equal(layerDepth(), 0)
})

test('the same id is never stacked twice', async (t) => {
  harness(t)
  const { pushLayer, layerDepth } = await load()
  pushLayer({ id: 'info', close: () => {} })
  pushLayer({ id: 'info', close: () => {} })
  assert.equal(layerDepth(), 1)
})

test('popTopLayer closes layers in LIFO order via popstate and returns empty when exhausted', async (t) => {
  const h = harness(t)
  const { pushLayer, popTopLayer, topLayerId, layerDepth } = await load()
  const closed = []
  pushLayer({ id: 'pwa-install-sheet', close: () => closed.push('pwa-install-sheet') })
  pushLayer({ id: 'modal-1', close: () => closed.push('modal-1') })

  assert.equal(topLayerId(), 'modal-1')
  assert.equal(popTopLayer(), 'popped')
  assert.deepEqual(closed, ['modal-1'])
  assert.equal(topLayerId(), 'pwa-install-sheet')
  assert.equal(h.depth(), 1)

  assert.equal(popTopLayer(), 'popped')
  assert.deepEqual(closed, ['modal-1', 'pwa-install-sheet'])
  assert.equal(topLayerId(), null)
  assert.equal(layerDepth(), 0)
  assert.equal(h.depth(), 0)

  assert.equal(popTopLayer(), 'empty')
})

test('popTopLayer blocks when top layer is busy and resumes once unblocked', async (t) => {
  const h = harness(t)
  const { pushLayer, popTopLayer, isTopLayerBusy, layerDepth } = await load()
  const closed = []
  let busy = true
  pushLayer({ id: 'session-info', close: () => closed.push('session-info') })
  pushLayer({
    id: 'session-info-share',
    close: () => closed.push('session-info-share'),
    isBusy: () => busy,
  })

  assert.equal(isTopLayerBusy(), true)
  assert.equal(popTopLayer(), 'blocked')
  assert.deepEqual(closed, [])
  assert.equal(layerDepth(), 2)
  assert.equal(h.depth(), 2)

  busy = false
  assert.equal(isTopLayerBusy(), false)
  assert.equal(popTopLayer(), 'popped')
  assert.deepEqual(closed, ['session-info-share'])
  assert.equal(layerDepth(), 1)
  assert.equal(h.depth(), 1)
})

test('browser/system back (popstate) still pops a busy layer directly even though popTopLayer blocks', async (t) => {
  const h = harness(t)
  const { pushLayer, popTopLayer, isTopLayerBusy, layerDepth } = await load()
  const closed = []
  pushLayer({ id: 'session', close: () => closed.push('session') })
  pushLayer({
    id: 'session-info',
    close: () => closed.push('session-info'),
    isBusy: () => true,
  })

  assert.equal(isTopLayerBusy(), true)
  assert.equal(popTopLayer(), 'blocked', 'custom dismissal respects isBusy')
  assert.deepEqual(closed, [])
  assert.equal(layerDepth(), 2)
  assert.equal(h.depth(), 2)

  // Browser/system back fires popstate directly and always unwinds to match history.
  global.history.back()
  assert.deepEqual(closed, ['session-info'], 'popstate closes the busy layer directly')
  assert.equal(layerDepth(), 1)
  assert.equal(h.depth(), 1)
})

test('popTopLayer honors excludeIds so SESSION_LAYER can defer to unstacked overlays', async (t) => {
  const h = harness(t)
  const { SESSION_LAYER, pushLayer, popTopLayer, layerDepth } = await load()
  const closed = []
  pushLayer({ id: SESSION_LAYER, close: () => closed.push(SESSION_LAYER) })
  pushLayer({ id: 'modal-1', close: () => closed.push('modal-1') })

  assert.equal(popTopLayer({ excludeIds: [SESSION_LAYER] }), 'popped')
  assert.deepEqual(closed, ['modal-1'])
  assert.equal(layerDepth(), 1)

  assert.equal(popTopLayer({ excludeIds: [SESSION_LAYER] }), 'empty')
  assert.deepEqual(closed, ['modal-1'])
  assert.equal(layerDepth(), 1)
  assert.equal(h.depth(), 1)

  assert.equal(popTopLayer(), 'popped')
  assert.deepEqual(closed, ['modal-1', SESSION_LAYER])
  assert.equal(layerDepth(), 0)
  assert.equal(h.depth(), 0)
})

function delayedHarness(t, { withGo = true } = {}) {
  const prevWindow = Object.getOwnPropertyDescriptor(global, 'window')
  const prevLocation = Object.getOwnPropertyDescriptor(global, 'location')
  const prevHistory = Object.getOwnPropertyDescriptor(global, 'history')
  t.after(() => {
    if (prevWindow === undefined) delete global.window
    else Object.defineProperty(global, 'window', prevWindow)
    if (prevLocation === undefined) delete global.location
    else Object.defineProperty(global, 'location', prevLocation)
    if (prevHistory === undefined) delete global.history
    else Object.defineProperty(global, 'history', prevHistory)
  })
  const entries = [{ state: null }]
  let index = 0
  let onPop = null
  const pending = []
  let backCalls = 0
  let goCalls = 0
  const scheduleTo = (nextIndex) => {
    const clamped = Math.max(0, Math.min(entries.length - 1, nextIndex))
    if (clamped === index) return
    index = clamped
    pending.push(entries[index].state)
  }
  global.window = {
    addEventListener: (type, fn) => { if (type === 'popstate') onPop = fn },
    removeEventListener: () => {},
  }
  global.location = { href: 'https://example.test/' }
  global.history = {
    pushState(state) { entries.length = index + 1; entries.push({ state }); index += 1 },
    back() {
      backCalls += 1
      scheduleTo(index - 1)
    },
    ...(withGo ? {
      go(delta) {
        goCalls += 1
        scheduleTo(index + delta)
      },
    } : {}),
  }
  return {
    depth: () => index,
    pendingCount: () => pending.length,
    backCalls: () => backCalls,
    goCalls: () => goCalls,
    flush() {
      while (pending.length > 0) {
        const state = pending.shift()
        onPop && onPop({ state })
      }
    },
  }
}

test('enterBaseLayer unwinds ephemeral modal before pushing SESSION_LAYER across all 3 timings', async (t) => {
  // (a) enterBaseLayer runs before modal MutationObserver calls popLayer
  {
    const h = delayedHarness(t)
    const { SESSION_LAYER, pushLayer, enterBaseLayer, popLayer, layerDepth, topLayerId } = await load()
    const closed = []
    pushLayer({ id: 'modal-1', ephemeral: true, close: () => closed.push('modal-1') })
    enterBaseLayer({ id: SESSION_LAYER, close: () => closed.push(SESSION_LAYER) })
    assert.equal(h.backCalls(), 1)
    assert.equal(h.pendingCount(), 1)
    popLayer('modal-1')
    assert.equal(h.backCalls(), 1, 'duplicate popLayer during unwind must not call back() twice')
    h.flush()
    assert.deepEqual(closed, ['modal-1'])
    assert.equal(topLayerId(), SESSION_LAYER)
    assert.equal(layerDepth(), 1)
    assert.equal(h.depth(), 1)
    global.history.back()
    h.flush()
    assert.deepEqual(closed, ['modal-1', SESSION_LAYER])
    assert.equal(layerDepth(), 0)
    assert.equal(h.depth(), 0)
  }

  // (b) popLayer starts unwinding modal first; enterBaseLayer arrives before delayed popstate
  {
    const h = delayedHarness(t)
    const { SESSION_LAYER, pushLayer, enterBaseLayer, popLayer, layerDepth, topLayerId } = await load()
    const closed = []
    pushLayer({ id: 'modal-1', ephemeral: true, close: () => closed.push('modal-1') })
    popLayer('modal-1')
    assert.equal(h.backCalls(), 1)
    enterBaseLayer({ id: SESSION_LAYER, close: () => closed.push(SESSION_LAYER) })
    assert.equal(h.backCalls(), 1, 'queued base layer reuses the in-flight modal unwind')
    h.flush()
    assert.deepEqual(closed, ['modal-1'])
    assert.equal(topLayerId(), SESSION_LAYER)
    assert.equal(layerDepth(), 1)
    assert.equal(h.depth(), 1)
    global.history.back()
    h.flush()
    assert.deepEqual(closed, ['modal-1', SESSION_LAYER])
    assert.equal(layerDepth(), 0)
    assert.equal(h.depth(), 0)
  }

  // (c) modal popstate settles before enterBaseLayer runs
  {
    const h = delayedHarness(t)
    const { SESSION_LAYER, pushLayer, enterBaseLayer, popLayer, layerDepth, topLayerId } = await load()
    const closed = []
    pushLayer({ id: 'modal-1', ephemeral: true, close: () => closed.push('modal-1') })
    popLayer('modal-1')
    h.flush()
    assert.equal(layerDepth(), 0)
    enterBaseLayer({ id: SESSION_LAYER, close: () => closed.push(SESSION_LAYER) })
    assert.equal(topLayerId(), SESSION_LAYER)
    assert.equal(layerDepth(), 1)
    assert.equal(h.depth(), 1)
    global.history.back()
    h.flush()
    assert.deepEqual(closed, ['modal-1', SESSION_LAYER])
    assert.equal(layerDepth(), 0)
    assert.equal(h.depth(), 0)
  }
})

test('popLayer(SESSION_LAYER) cancels a queued enterBaseLayer before delayed modal popstate arrives', async (t) => {
  const h = delayedHarness(t)
  const { SESSION_LAYER, pushLayer, enterBaseLayer, popLayer, hasLayer, layerDepth } = await load()
  const closed = []
  pushLayer({ id: 'modal-1', ephemeral: true, close: () => closed.push('modal-1') })
  enterBaseLayer({ id: SESSION_LAYER, close: () => closed.push(SESSION_LAYER) })
  popLayer(SESSION_LAYER)
  h.flush()
  assert.deepEqual(closed, ['modal-1'])
  assert.equal(hasLayer(SESSION_LAYER), false)
  assert.equal(layerDepth(), 0)
  assert.equal(h.depth(), 0)
})

test('enterBaseLayer preserves non-ephemeral layers and handles synchronous fallback without history.go', async (t) => {
  // Non-ephemeral layer underneath modal stays intact
  {
    const h = delayedHarness(t)
    const { SESSION_LAYER, pushLayer, enterBaseLayer, layerDepth, topLayerId } = await load()
    const closed = []
    pushLayer({ id: 'pwa-install-sheet', close: () => closed.push('pwa-install-sheet') })
    pushLayer({ id: 'modal-1', ephemeral: true, close: () => closed.push('modal-1') })
    enterBaseLayer({ id: SESSION_LAYER, close: () => closed.push(SESSION_LAYER) })
    h.flush()
    assert.deepEqual(closed, ['modal-1'])
    assert.equal(topLayerId(), SESSION_LAYER)
    assert.equal(layerDepth(), 2)
    assert.equal(h.depth(), 2)
  }

  // No history.go: stacked ephemeral modals unwind synchronously then push SESSION_LAYER
  {
    const h = delayedHarness(t, { withGo: false })
    const { SESSION_LAYER, pushLayer, enterBaseLayer, layerDepth, topLayerId } = await load()
    const closed = []
    pushLayer({ id: 'modal-1', ephemeral: true, close: () => closed.push('modal-1') })
    pushLayer({ id: 'modal-2', ephemeral: true, close: () => closed.push('modal-2') })
    enterBaseLayer({ id: SESSION_LAYER, close: () => closed.push(SESSION_LAYER) })
    assert.deepEqual(closed, ['modal-2', 'modal-1'])
    assert.equal(topLayerId(), SESSION_LAYER)
    assert.equal(layerDepth(), 1)
    assert.equal(h.depth(), 3, 'without history.go the fallback cannot rewind the two modal entries before pushing')
  }

  // No ephemeral layer and nothing unwinding: pushes synchronously without deferring
  {
    const h = delayedHarness(t)
    const { SESSION_LAYER, pushLayer, enterBaseLayer, layerDepth, topLayerId } = await load()
    pushLayer({ id: 'pwa-install-sheet', close: () => {} })
    enterBaseLayer({ id: SESSION_LAYER, close: () => {} })
    assert.equal(topLayerId(), SESSION_LAYER)
    assert.equal(layerDepth(), 2)
    assert.equal(h.depth(), 2)
  }
})

test('ephemeral home-sheet layer unwinds via popstate before workspace modal pushes without racing', async (t) => {
  const h = delayedHarness(t)
  const { pushLayer, popLayer, hasLayer, layerDepth, topLayerId } = await load()
  const events = []
  let openModal = null

  pushLayer({
    id: 'home-sheet',
    ephemeral: true,
    close: () => {
      events.push('close:home-sheet')
      const next = openModal
      openModal = null
      next?.()
    },
  })
  assert.equal(topLayerId(), 'home-sheet')
  assert.equal(layerDepth(), 1)

  // Defer modal open until popstate unwinds home-sheet so delayed popstate never pops modal-1.
  openModal = () => {
    events.push('open:ws-manage-modal')
    pushLayer({ id: 'modal-1', ephemeral: true, close: () => events.push('close:ws-manage-modal') })
  }
  popLayer('home-sheet')
  assert.deepEqual(events, [], 'modal must not open before popstate settles')
  assert.equal(h.backCalls(), 1)

  h.flush()
  assert.deepEqual(events, ['close:home-sheet', 'open:ws-manage-modal'])
  assert.equal(hasLayer('home-sheet'), false)
  assert.equal(topLayerId(), 'modal-1')
  assert.equal(layerDepth(), 1)
  assert.equal(h.depth(), 1)

  global.history.back()
  h.flush()
  assert.deepEqual(events, ['close:home-sheet', 'open:ws-manage-modal', 'close:ws-manage-modal'])
  assert.equal(layerDepth(), 0)
  assert.equal(h.depth(), 0)
})
