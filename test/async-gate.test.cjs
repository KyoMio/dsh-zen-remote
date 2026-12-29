'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function loadHarness() {
  return await import(pathToFileURL(path.join(__dirname, 'helpers', 'client-bundle-harness.mjs')).href)
}

test('createAsyncGenerationGate drops out-of-order resolutions (pre-db990750 model) and aborts prior attempts on re-entry', async () => {
  const { createAsyncGenerationGate } = require('../lib/async-gate.js')
  const gate = createAsyncGenerationGate()

  // Contrast: unguarded out-of-order completion corrupts newer state with stale response.
  let unguardedState = 'init'
  const u1 = createDeferred()
  const u2 = createDeferred()
  const runUnguarded = (d) => d.promise.then((v) => { unguardedState = v })
  const up1 = runUnguarded(u1)
  const up2 = runUnguarded(u2)
  u2.resolve('hard-compat-warning')
  await up2
  assert.equal(unguardedState, 'hard-compat-warning')
  u1.resolve('stale-soft-policy')
  await up1
  assert.equal(unguardedState, 'stale-soft-policy', 'unguarded baseline reproduces pre-db990750 overwrite')

  // Guarded with createAsyncGenerationGate: stale response is aborted AND ignored on late resolution.
  let guardedState = 'init'
  let sawAbortDuringListener = false
  let currentDuringAbortListener = true
  const d1 = createDeferred()
  const d2 = createDeferred()

  const a1 = gate.begin()
  a1.signal.addEventListener('abort', () => {
    sawAbortDuringListener = true
    currentDuringAbortListener = a1.isCurrent()
  })
  const p1 = d1.promise.then((val) => {
    if (!a1.isCurrent()) return
    guardedState = val
  })

  const a2 = gate.begin()
  assert.equal(sawAbortDuringListener, true, 're-entry must abort prior attempt synchronously')
  assert.equal(currentDuringAbortListener, false, 'prior attempt must already be non-current inside its abort listener')
  assert.equal(a1.signal.aborted, true)
  assert.equal(a1.isCurrent(), false)
  assert.equal(gate.isCurrent(a1.token), false)
  assert.equal(a2.signal.aborted, false)
  assert.equal(a2.isCurrent(), true)
  assert.equal(gate.isCurrent(a2.token), true)
  assert.ok(a2.token > a1.token, 'generation token must be strictly monotonic')

  const p2 = d2.promise.then((val) => {
    if (!a2.isCurrent()) return
    guardedState = val
  })

  d2.resolve('hard-compat-warning')
  await p2
  assert.equal(guardedState, 'hard-compat-warning')

  d1.resolve('stale-soft-policy')
  await p1
  assert.equal(guardedState, 'hard-compat-warning', 'late resolution of superseded attempt must be dropped')
})

test('createAsyncGenerationGate handles invalidate(), rapid multi-reentry, and reentrant abort listeners', async () => {
  const { createAsyncGenerationGate } = require('../lib/async-gate.js')
  const gate = createAsyncGenerationGate()

  // Rapid 10x re-entry: only the final attempt survives and commits.
  const deferreds = []
  const attempts = []
  const committed = []
  const promises = []
  for (let i = 1; i <= 10; i += 1) {
    const d = createDeferred()
    const attempt = gate.begin()
    deferreds.push(d)
    attempts.push(attempt)
    promises.push(d.promise.then((value) => {
      if (!attempt.isCurrent()) return
      committed.push(value)
    }))
  }

  for (let i = 0; i < 9; i += 1) {
    assert.equal(attempts[i].signal.aborted, true, `attempt #${i + 1} must be aborted`)
    assert.equal(attempts[i].isCurrent(), false, `attempt #${i + 1} must be non-current`)
  }
  assert.equal(attempts[9].signal.aborted, false)
  assert.equal(attempts[9].isCurrent(), true)

  // Resolve in reverse / scrambled order
  for (const idx of [4, 0, 9, 2, 7, 1, 8, 5, 3, 6]) {
    deferreds[idx].resolve(`v-${idx + 1}`)
  }
  await Promise.all(promises)
  assert.deepEqual(committed, ['v-10'])

  // invalidate() aborts active attempt and drops late error/value
  const dLate = createDeferred()
  const active = gate.begin()
  let staleErrorSurfaced = false
  const pLate = dLate.promise.catch(() => {
    if (!active.isCurrent()) return
    staleErrorSurfaced = true
  })
  gate.invalidate()
  assert.equal(active.signal.aborted, true)
  assert.equal(active.isCurrent(), false)
  assert.equal(gate.isCurrent(active.token), false)
  dLate.reject(new Error('late network error'))
  await pLate
  assert.equal(staleErrorSurfaced, false)

  // Re-entrant invalidate() called inside an abort listener invalidates the newly starting attempt cleanly.
  const first = gate.begin()
  first.signal.addEventListener('abort', () => {
    gate.invalidate()
  })
  const second = gate.begin()
  assert.equal(first.signal.aborted, true)
  assert.equal(second.signal.aborted, true)
  assert.equal(second.isCurrent(), false)
})

test('useLatestAsyncAction auto-invalidates on resetDeps change and unmount (pre-9e18408c model)', async () => {
  const { createHookRuntime, loadClientModule } = await loadHarness()
  const runtime = createHookRuntime()
  const { useLatestAsyncAction } = loadClientModule('./client/use-latest-async-action.js', {
    react: runtime.react,
  })
  assert.equal(typeof useLatestAsyncAction, 'function')

  let latestGate = null
  const errors = []
  const results = []
  function Harness({ modalOpen, networkId, role }) {
    const action = useLatestAsyncAction([modalOpen, networkId, role])
    latestGate = action
    return { type: 'div', props: { modalOpen, networkId, role } }
  }

  try {
    // 1. Mount & start action; re-render with identical deps must keep attempt alive.
    runtime.render(Harness, { modalOpen: true, networkId: 'net-a', role: 'peer' })
    const attempt1 = latestGate.begin()
    const d1 = createDeferred()
    const p1 = d1.promise.then(
      (v) => { if (attempt1.isCurrent()) results.push(v) },
      (err) => { if (attempt1.isCurrent()) errors.push(err.message) },
    )
    runtime.render(Harness, { modalOpen: true, networkId: 'net-a', role: 'peer' })
    assert.equal(attempt1.signal.aborted, false, 'unchanged deps must not abort in-flight action')
    assert.equal(attempt1.isCurrent(), true)

    // 2. Switching networkId auto-invalidates and aborts attempt1 so its late failure never surfaces.
    runtime.render(Harness, { modalOpen: true, networkId: 'net-b', role: 'peer' })
    assert.equal(attempt1.signal.aborted, true, 'dep change (networkId) must abort prior attempt')
    assert.equal(attempt1.isCurrent(), false)
    d1.reject(new Error('stale-net-a-failure'))
    await p1
    assert.deepEqual(errors, [], 'stale rejection after network switch must not surface')

    // 3. Switching modalOpen or role also auto-invalidates.
    const attempt2 = latestGate.begin()
    runtime.render(Harness, { modalOpen: false, networkId: 'net-b', role: 'peer' })
    assert.equal(attempt2.signal.aborted, true, 'dep change (modalOpen) must abort prior attempt')
    assert.equal(attempt2.isCurrent(), false)

    const attempt3 = latestGate.begin()
    runtime.render(Harness, { modalOpen: false, networkId: 'net-b', role: 'host' })
    assert.equal(attempt3.signal.aborted, true, 'dep change (role) must abort prior attempt')
    assert.equal(attempt3.isCurrent(), false)

    // 4. Unmount auto-invalidates in-flight action and suppresses late rejection.
    const attempt4 = latestGate.begin()
    const d4 = createDeferred()
    const p4 = d4.promise.then(
      (v) => { if (attempt4.isCurrent()) results.push(v) },
      (err) => { if (attempt4.isCurrent()) errors.push(err.message) },
    )
    runtime.cleanup()
    assert.equal(attempt4.signal.aborted, true, 'unmount must abort in-flight action')
    assert.equal(attempt4.isCurrent(), false)
    d4.reject(new Error('post-unmount-error'))
    await p4
    assert.deepEqual(errors, [])
    assert.deepEqual(results, [])
  } finally {
    runtime.cleanup()
  }
})

test('client-config.ts adopts createAsyncGenerationGate: aborts superseded fetches and keeps hard compat warnings monotonic', async (t) => {
  const { loadClientModule } = await loadHarness()
  const savedFetch = globalThis.fetch
  const savedWindow = globalThis.window
  const savedCustomEvent = globalThis.CustomEvent
  t.after(() => {
    globalThis.fetch = savedFetch
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedCustomEvent === undefined) delete globalThis.CustomEvent
    else globalThis.CustomEvent = savedCustomEvent
  })

  const fetches = []
  globalThis.fetch = (_url, init) => {
    const d = createDeferred()
    fetches.push({ d, signal: init?.signal })
    return d.promise
  }
  const win = { dispatchEvent() { return true } }
  globalThis.window = win
  globalThis.CustomEvent = class { constructor(type) { this.type = type } }

  const cfgMod = loadClientModule('./client/client-config.js', {}, win)
  const softBody = { localDshVersion: '0.3.0', compatPolicy: { dsh: { minSupported: '0.2.1-alpha.2', sunsetBefore: '0.3.0', nextMinSupported: '0.3.0', nextMinTrigger: '0.4.0-rc' } } }
  const hardBody = { localDshVersion: '0.2.0', compatPolicy: { dsh: { minSupported: '0.3.0', sunsetBefore: '0.3.0', nextMinSupported: '0.3.0', nextMinTrigger: '0.4.0-rc' } } }

  // 1. clientConfig() superseded by refreshClientConfig() -> fetch #1 aborted, fetch #2 wins even when #1 resolves late.
  const initialPromise = cfgMod.clientConfig()
  assert.equal(fetches.length, 1)
  assert.ok(fetches[0].signal instanceof AbortSignal, 'clientConfig fetch must receive AbortSignal from generation gate')

  const refreshPromise = cfgMod.refreshClientConfig()
  assert.equal(fetches.length, 2)
  assert.equal(fetches[0].signal.aborted, true, 'refreshClientConfig must abort superseded initial fetch')
  assert.equal(fetches[1].signal.aborted, false)

  fetches[1].d.resolve({ ok: true, json: async () => hardBody })
  const refreshed = await refreshPromise
  assert.equal(refreshed?.compatPolicy?.dsh.minSupported, '0.3.0')

  fetches[0].d.resolve({ ok: true, json: async () => softBody })
  const initialResolved = await initialPromise
  assert.equal(initialResolved.compatPolicy?.dsh.minSupported, '0.3.0', 'stale initial fetch must not return or restore soft policy')
  assert.equal((await cfgMod.clientConfig()).compatPolicy?.dsh.minSupported, '0.3.0')

  // 2. notifyClientConfigChanged() aborts in-flight refresh and drops its late result.
  const staleRefresh = cfgMod.refreshClientConfig()
  assert.equal(fetches.length, 3)
  assert.equal(fetches[2].signal.aborted, false)
  cfgMod.notifyClientConfigChanged()
  assert.equal(fetches[2].signal.aborted, true, 'notifyClientConfigChanged must abort in-flight refresh')
  fetches[2].d.resolve({ ok: true, json: async () => softBody })
  assert.equal(await staleRefresh, undefined)
})

test('remote-status.ts adopts createAsyncGenerationGate: overlapping refresh aborts prior fetch and settles waiters on latest outcome', async () => {
  const { createRemoteStatusStore } = await import(
    pathToFileURL(path.join(__dirname, '..', 'src', 'client-data', 'remote-status.ts')).href
  )
  const ALWAYS_VISIBLE = { visible: () => true, subscribe: () => () => {} }
  const calls = []
  const store = createRemoteStatusStore((_url, init) => {
    const d = createDeferred()
    calls.push({ d, signal: init?.signal })
    return d.promise
  }, ALWAYS_VISIBLE, 60_000)

  const p1 = store.refresh()
  assert.equal(calls.length, 1)
  assert.ok(calls[0].signal instanceof AbortSignal)
  assert.equal(calls[0].signal.aborted, false)

  const p2 = store.refresh()
  assert.equal(calls.length, 2)
  assert.equal(calls[0].signal.aborted, true, 'overlapping refresh must abort prior fetch')
  assert.equal(calls[1].signal.aborted, false)

  calls[1].d.resolve({
    ok: true,
    json: async () => ({ state: 'online', versionMismatch: false, serverName: 'latest', closed: {} }),
  })
  assert.deepEqual(await Promise.all([p1, p2]), [true, true])
  assert.equal(store.getSnapshot().view?.serverName, 'latest')

  // Late response from aborted call 1 must not overwrite snapshot or flip stale flag.
  calls[0].d.resolve({ ok: false, status: 503, json: async () => ({}) })
  await Promise.resolve()
  assert.equal(store.getSnapshot().view?.serverName, 'latest')
  assert.equal('stale' in store.getSnapshot(), false)
})
