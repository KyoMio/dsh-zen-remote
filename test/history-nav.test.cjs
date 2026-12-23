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

function asyncHarness(t) {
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
  const calls = { pushState: 0, back: 0, go: [] }
  global.window = {
    addEventListener: (type, fn) => { if (type === 'popstate') onPop = fn },
    removeEventListener: () => {},
  }
  global.location = { href: 'https://example.test/' }
  global.history = {
    pushState(state) {
      calls.pushState += 1
      entries.length = index + 1
      entries.push({ state })
      index += 1
    },
    back() {
      calls.back += 1
      pending.push(-1)
    },
    go(delta) {
      calls.go.push(delta)
      pending.push(delta)
    },
  }
  return {
    calls,
    depth: () => index,
    pendingCount: () => pending.length,
    flushOne() {
      const delta = pending.shift()
      if (delta === undefined) return false
      index = Math.max(0, Math.min(entries.length - 1, index + delta))
      onPop && onPop({ state: entries[index].state })
      return true
    },
    flushAll() {
      while (this.flushOne()) {}
    },
    browserBack(steps = 1) {
      index = Math.max(0, index - steps)
      onPop && onPop({ state: entries[index].state })
    },
  }
}

test('async popLayer followed by pushLayer before popstate settles keeps the new layer open', async (t) => {
  const h = asyncHarness(t)
  const { pushLayer, popLayer, hasLayer, layerDepth } = await load()
  const closed = []
  pushLayer({ id: 'modal-1', close: () => closed.push('modal-1') })
  assert.equal(h.depth(), 1)

  // Notification 1: A removed -> async history.back() queued.
  popLayer('modal-1')
  assert.equal(h.calls.back, 1)
  assert.equal(h.pendingCount(), 1)

  // Notification 2 (before popstate): B mounts -> queued until popstate settles.
  pushLayer({ id: 'modal-2', close: () => closed.push('modal-2') })
  assert.equal(hasLayer('modal-2'), true)
  assert.equal(layerDepth(), 1)
  assert.equal(h.calls.pushState, 1, 'pushState waits until in-flight popstate settles')

  // Stale popstate from popLayer('modal-1') arrives.
  h.flushAll()
  assert.deepEqual(closed, ['modal-1'], 'only old layer closes; newly pushed layer is not closed')
  assert.equal(hasLayer('modal-1'), false)
  assert.equal(hasLayer('modal-2'), true)
  assert.equal(layerDepth(), 1)
  assert.equal(h.depth(), 1)
  assert.equal(h.calls.pushState, 2, 'new layer gets its history entry after stale popstate settles')

  // Real browser/system back closes modal-2.
  h.browserBack()
  assert.deepEqual(closed, ['modal-1', 'modal-2'])
  assert.equal(layerDepth(), 0)
  assert.equal(h.depth(), 0)
})

test('async multi-layer collapse followed by pushLayer preserves replacement until real back', async (t) => {
  const h = asyncHarness(t)
  const { pushLayer, popLayer, hasLayer, layerDepth } = await load()
  const closed = []
  pushLayer({ id: 'modal-1', close: () => closed.push('modal-1') })
  pushLayer({ id: 'modal-2', close: () => closed.push('modal-2') })
  assert.equal(h.depth(), 2)

  // Two separate unwinds before either popstate arrives, then a replacement layer mounts.
  popLayer('modal-2')
  popLayer('modal-1')
  pushLayer({ id: 'modal-3', close: () => closed.push('modal-3') })
  assert.equal(layerDepth(), 1)

  // First popstate lands at depth 1 (still above pendingTargetDepth 0), so modal-3 waits.
  h.flushOne()
  assert.deepEqual(closed, ['modal-2'])
  assert.equal(h.calls.pushState, 2)

  // Second popstate lands at depth 0, settles modal-1, and pushes modal-3.
  h.flushOne()
  assert.deepEqual(closed, ['modal-2', 'modal-1'])
  assert.equal(hasLayer('modal-3'), true)
  assert.equal(layerDepth(), 1)
  assert.equal(h.depth(), 1)

  // Real browser back closes modal-3.
  h.browserBack()
  assert.deepEqual(closed, ['modal-2', 'modal-1', 'modal-3'])
  assert.equal(layerDepth(), 0)
})

test('real browser back crossing past a pending programmatic target closes queued layers too', async (t) => {
  const h = asyncHarness(t)
  const { pushLayer, popLayer, layerDepth } = await load()
  const closed = []
  pushLayer({ id: 'session', close: () => closed.push('session') })
  pushLayer({ id: 'modal-1', close: () => closed.push('modal-1') })

  popLayer('modal-1')
  pushLayer({ id: 'modal-2', close: () => closed.push('modal-2') })

  // User hits browser back far enough to land at depth 0 (past pendingTargetDepth 1).
  h.browserBack(2)
  assert.deepEqual(closed, ['modal-1', 'session', 'modal-2'])
  assert.equal(layerDepth(), 0)
  assert.equal(h.depth(), 0)
})
