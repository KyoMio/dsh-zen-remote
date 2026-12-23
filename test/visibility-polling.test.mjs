import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { ONBOARDING_REFRESH_EVENT } from '../src/client-data/desktop-onboarding.ts'
import { ZenRemoteSettingsForm } from '../src/client-data/settings-form.ts'
import { en } from '../src/client/locales.ts'

const CLIENT_BUNDLE = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function loadBundledModule(entry, stubs) {
  const patched = CLIENT_BUNDLE.replace(
    '__modules["client/index.js"](__localRequire, module, module.exports);',
    `return __localRequire(${JSON.stringify(entry)});`,
  )
  let loaded = null
  const targetWindow = globalThis.window ?? {}
  const prevLoader = targetWindow.__ModuleLoader__
  targetWindow.__ModuleLoader__ = {
    load(reg) {
      loaded = reg.factory((id) => stubs[id] ?? {})
    },
  }
  try {
    new Function('window', patched)(targetWindow)
  } finally {
    if (prevLoader === undefined) delete targetWindow.__ModuleLoader__
    else targetWindow.__ModuleLoader__ = prevLoader
  }
  return loaded
}

function createPeerForm(role = 'peer') {
  return new ZenRemoteSettingsForm({
    subscribe: () => () => {},
    getSnapshot: () => ({
      status: 'ready',
      revision: 1,
      writable: true,
      value: { role },
      user: { role },
    }),
    mutate: async () => true,
  })
}

const EMPTY_SHARES = {
  subscribe: () => () => {},
  getSnapshot: () => ({ ready: true, role: 'peer', entries: [] }),
  unshare: async () => ({ ok: true }),
  unshareAll: async () => ({ ok: true }),
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}

function createFakeVisibilityDocument(initialState = 'visible') {
  const listeners = new Map()
  const doc = {
    visibilityState: initialState,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set()
      set.add(fn)
      listeners.set(type, set)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    setVisibility(nextState) {
      doc.visibilityState = nextState
      for (const fn of [...(listeners.get('visibilitychange') ?? [])]) {
        fn({ type: 'visibilitychange' })
      }
    },
  }
  return doc
}

function createHookRunner() {
  const states = []
  const refs = []
  const memos = []
  const callbacks = []
  const effects = []
  const cleanups = []
  const ids = []
  let hookIdx = 0
  let dirty = false
  const stateUpdates = []

  const depsChanged = (prev, next) => {
    if (prev === undefined || next === undefined) return true
    if (prev.length !== next.length) return true
    return next.some((v, i) => !Object.is(v, prev[i]))
  }

  const react = {
    useState(init) {
      const i = hookIdx++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      const setState = (next) => {
        const val = typeof next === 'function' ? next(states[i]) : next
        stateUpdates.push({ index: i, prev: states[i], next: val })
        if (!Object.is(val, states[i])) {
          states[i] = val
          dirty = true
        }
      }
      return [states[i], setState]
    },
    useRef(init) {
      const i = hookIdx++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
    useCallback(fn, deps) {
      const i = hookIdx++
      const prev = callbacks[i]
      if (prev === undefined || depsChanged(prev.deps, deps)) callbacks[i] = { fn, deps }
      return callbacks[i].fn
    },
    useMemo(fn, deps) {
      const i = hookIdx++
      const prev = memos[i]
      if (prev === undefined || depsChanged(prev.deps, deps)) memos[i] = { value: fn(), deps }
      return memos[i].value
    },
    useId() {
      const i = hookIdx++
      if (!(i in ids)) ids[i] = `:r${i}:`
      return ids[i]
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const [, setTick] = react.useState(0)
      react.useEffect(() => subscribe(() => setTick((n) => n + 1)), [subscribe])
      return getSnapshot()
    },
    useEffect(fn, deps) {
      const i = hookIdx++
      const prev = effects[i]
      const shouldRun = prev === undefined || depsChanged(prev.deps, deps)
      effects[i] = { fn, deps, shouldRun }
    },
  }

  const render = (fn) => {
    let output
    for (let guard = 0; guard < 12; guard += 1) {
      dirty = false
      hookIdx = 0
      output = fn()
      for (let i = 0; i < effects.length; i += 1) {
        if (!effects[i]?.shouldRun) continue
        effects[i].shouldRun = false
        cleanups[i]?.()
        cleanups[i] = effects[i].fn()
      }
      if (!dirty) break
    }
    return output
  }

  const unmount = () => {
    for (let i = 0; i < cleanups.length; i += 1) {
      cleanups[i]?.()
      cleanups[i] = undefined
    }
    for (const effect of effects) {
      if (effect) effect.shouldRun = false
    }
  }

  return {
    react,
    render,
    unmount,
    stateUpdates,
    isDirty: () => dirty,
  }
}

const JSX_STUB = {
  jsx: (type, props) => ({ type, props }),
  jsxs: (type, props) => ({ type, props }),
  Fragment: Symbol('Fragment'),
}

test('useVisibilityPolling pauses while hidden, catches up once on visible, and deduplicates slow in-flight requests', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const savedDocument = globalThis.document
  const fakeDoc = createFakeVisibilityDocument('visible')
  globalThis.document = fakeDoc
  t.after(() => {
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
  })

  const runner = createHookRunner()
  const { useVisibilityPolling } = loadBundledModule('./client/visibility-polling.js', { react: runner.react })

  const pending = []
  let calls = 0
  const task = () => {
    calls += 1
    const d = createDeferred()
    pending.push(d)
    return d.promise
  }

  const render = (enabled = true, intervalMs = 5000, immediate = true) =>
    runner.render(() => {
      useVisibilityPolling(task, intervalMs, { enabled, immediate })
    })

  render(true, 5000, true)
  assert.equal(calls, 1, 'initial visible mount fires immediate poll')

  // Slow response still in flight: repeated interval ticks must not launch concurrent calls
  t.mock.timers.tick(5000)
  t.mock.timers.tick(5000)
  t.mock.timers.tick(5000)
  assert.equal(calls, 1, 'slow in-flight poll must block concurrent interval ticks')

  pending.shift().resolve()
  await flushMicrotasks()

  t.mock.timers.tick(5000)
  assert.equal(calls, 2, 'next tick runs once previous in-flight request settles')
  pending.shift().resolve()
  await flushMicrotasks()

  // Hide document: zero polls across many intervals
  fakeDoc.setVisibility('hidden')
  t.mock.timers.tick(60_000)
  assert.equal(calls, 2, 'hidden document must produce 0 polling requests')

  // Return to visible: exactly 1 catch-up request
  fakeDoc.setVisibility('visible')
  assert.equal(calls, 3, 'returning to visible triggers 1 catch-up request')

  // Duplicate visible event or interval tick while catch-up is still in-flight must not duplicate
  fakeDoc.setVisibility('visible')
  t.mock.timers.tick(5000)
  assert.equal(calls, 3, 'in-flight catch-up blocks duplicate visibility and interval triggers')

  pending.shift().resolve()
  await flushMicrotasks()

  t.mock.timers.tick(5000)
  assert.equal(calls, 4, 'periodic polling resumes after catch-up settles')

  runner.unmount()
  t.mock.timers.tick(30_000)
  assert.equal(calls, 4, 'unmount stops all polling')
})

test('useVisibilityPolling defaults to visible when document or document.visibilityState is absent', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const savedDocument = globalThis.document
  t.after(() => {
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
  })

  delete globalThis.document
  const runner1 = createHookRunner()
  const mod1 = loadBundledModule('./client/visibility-polling.js', { react: runner1.react })
  assert.equal(mod1.isDocumentVisible(), true)
  let calls1 = 0
  runner1.render(() => {
    mod1.useVisibilityPolling(() => { calls1 += 1 }, 2000)
  })
  assert.equal(calls1, 1)
  t.mock.timers.tick(4000)
  assert.equal(calls1, 3)
  runner1.unmount()

  globalThis.document = {}
  const runner2 = createHookRunner()
  const mod2 = loadBundledModule('./client/visibility-polling.js', { react: runner2.react })
  assert.equal(mod2.isDocumentVisible(), true)
  let calls2 = 0
  runner2.render(() => {
    mod2.useVisibilityPolling(() => { calls2 += 1 }, 2000)
  })
  assert.equal(calls2, 1)
  t.mock.timers.tick(2000)
  assert.equal(calls2, 2)
  runner2.unmount()
})

test('useVisibilityClock pauses setNow ticks while hidden and syncs immediately when visible again', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const savedDocument = globalThis.document
  const fakeDoc = createFakeVisibilityDocument('visible')
  globalThis.document = fakeDoc
  t.after(() => {
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
  })

  const runner = createHookRunner()
  const { useVisibilityClock } = loadBundledModule('./client/visibility-polling.js', { react: runner.react })
  const ticks = []

  runner.render(() => {
    useVisibilityClock((now) => { ticks.push(now) }, 1000, { enabled: true })
  })
  assert.equal(ticks.length, 0)

  t.mock.timers.tick(3000)
  assert.equal(ticks.length, 3)

  fakeDoc.setVisibility('hidden')
  t.mock.timers.tick(10_000)
  assert.equal(ticks.length, 3, 'hidden tab must trigger 0 setNow clock ticks')

  fakeDoc.setVisibility('visible')
  assert.equal(ticks.length, 4, 'returning to visible triggers 1 immediate clock sync')

  t.mock.timers.tick(2000)
  assert.equal(ticks.length, 6)

  runner.unmount()
  t.mock.timers.tick(5000)
  assert.equal(ticks.length, 6)
})

test('DesktopOnboardingPill deduplicates visibilitychange/focus/refresh and stops 15s polling once hidden', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const savedFetch = globalThis.fetch
  const fakeDoc = createFakeVisibilityDocument('visible')
  const winListeners = new Map()
  const localMap = new Map()
  const sessionMap = new Map()
  const storageOf = (m) => ({
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => { m.set(k, v) },
  })
  const dispatchWin = (type) => {
    for (const fn of [...(winListeners.get(type) ?? [])]) fn({ type })
  }

  let ingressMode = 'off'
  const fetchDeferreds = []
  let fetchCount = 0
  globalThis.document = fakeDoc
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:3080', href: 'http://127.0.0.1:3080/', search: '' },
    innerWidth: 1440,
    innerHeight: 900,
    matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
    localStorage: storageOf(localMap),
    sessionStorage: storageOf(sessionMap),
    addEventListener(type, fn) {
      const set = winListeners.get(type) ?? new Set()
      set.add(fn)
      winListeners.set(type, set)
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn)
    },
    dispatchEvent: () => true,
  }
  globalThis.fetch = () => {
    fetchCount += 1
    const d = createDeferred()
    fetchDeferreds.push(d)
    return d.promise
  }
  t.after(() => {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
    globalThis.fetch = savedFetch
  })

  const runner = createHookRunner()
  const { DesktopOnboardingPill } = loadBundledModule('./client/DesktopOnboardingPill.js', {
    react: runner.react,
    'react/jsx-runtime': JSX_STUB,
  })
  const render = () => runner.render(() => DesktopOnboardingPill({ t: (k) => en[k] ?? k, openPluginsPanel: () => {} }))

  const resolveNext = async () => {
    const d = fetchDeferreds.shift()
    assert.ok(d, 'expected pending fetch')
    d.resolve({
      ok: true,
      json: async () => ({
        ok: true,
        ingressMode,
        config: { values: { role: 'host', ingressMode } },
        gateway: { devices: [] },
      }),
    })
    await flushMicrotasks()
    render()
  }

  render()
  assert.equal(fetchCount, 1, 'initial mount triggers 1 snapshot fetch')

  // Concurrent triggers while initial fetch is still in-flight must not stack requests
  dispatchWin('focus')
  dispatchWin(ONBOARDING_REFRESH_EVENT)
  t.mock.timers.tick(15_000)
  assert.equal(fetchCount, 1, 'in-flight snapshot lock prevents duplicate focus/event/interval requests')

  await resolveNext()
  // Pill is now loaded and visible (first_run_unconfigured)

  // Hidden tab pauses 15,000ms polling
  fakeDoc.setVisibility('hidden')
  t.mock.timers.tick(60_000)
  assert.equal(fetchCount, 1, 'hidden tab pauses DesktopOnboardingPill 15s polling')

  // Returning to visible + simultaneous window.focus triggers exactly 1 single-flight catch-up
  fakeDoc.setVisibility('visible')
  dispatchWin('focus')
  assert.equal(fetchCount, 2, 'visibilitychange + focus together trigger only 1 single-flight request')

  // Transition backend to configured host -> state.kind === 'hidden'
  ingressMode = 'caddy'
  await resolveNext()
  assert.equal(render(), null, 'configured host hides onboarding pill')

  // Once loaded && state.kind === 'hidden', 15,000ms periodic polling and focus must stop
  t.mock.timers.tick(60_000)
  dispatchWin('focus')
  fakeDoc.setVisibility('hidden')
  fakeDoc.setVisibility('visible')
  t.mock.timers.tick(30_000)
  assert.equal(fetchCount, 2, 'hidden onboarding pill must stop 15,000ms periodic polling')

  // Explicit ONBOARDING_REFRESH_EVENT still wakes it up
  ingressMode = 'off'
  dispatchWin(ONBOARDING_REFRESH_EVENT)
  assert.equal(fetchCount, 3, 'ONBOARDING_REFRESH_EVENT still triggers refresh while hidden')
  await resolveNext()
  assert.notEqual(render(), null, 'pill re-awakens when state becomes visible again')

  t.mock.timers.tick(15_000)
  assert.equal(fetchCount, 4, 'periodic polling resumes once pill is visible again')
  await resolveNext()

  runner.unmount()
})

test('GatewayWizard merges loadPeerStatus into 1 timer during checkingPeerResult and pauses polling/clock when hidden', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const savedFetch = globalThis.fetch
  const savedSessionStorage = globalThis.sessionStorage
  const savedSetInterval = globalThis.setInterval
  const savedClearInterval = globalThis.clearInterval

  const activeIntervals = new Map()
  globalThis.setInterval = (fn, ms, ...args) => {
    const id = savedSetInterval(fn, ms, ...args)
    activeIntervals.set(id, ms)
    return id
  }
  globalThis.clearInterval = (id) => {
    activeIntervals.delete(id)
    return savedClearInterval(id)
  }

  const fakeDoc = createFakeVisibilityDocument('visible')
  const sessionMap = new Map([['zr-wizard-peer-join-resume', 'invite']])
  const storageStub = {
    getItem: (k) => sessionMap.get(k) ?? null,
    setItem: (k, v) => { sessionMap.set(k, v) },
    removeItem: (k) => { sessionMap.delete(k) },
  }

  globalThis.document = fakeDoc
  globalThis.sessionStorage = storageStub
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:3080', href: 'http://127.0.0.1:3080/', search: '', reload: () => {} },
    innerWidth: 1440,
    innerHeight: 900,
    sessionStorage: storageStub,
    localStorage: storageStub,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (...args) => globalThis.clearInterval(...args),
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
  }

  let peerCalls = 0
  let adminCalls = 0
  let deferPeer = false
  let pendingPeer = null
  const jsonResponse = (body) => ({
    ok: true,
    status: 200,
    json: async () => body,
  })
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.endsWith('/client/peer/status')) {
      peerCalls += 1
      if (deferPeer) {
        pendingPeer = createDeferred()
        await pendingPeer.promise
      }
      return jsonResponse({
        configured: true,
        networkId: 'net-1',
        nodeId: 'node-1',
        gatewayState: 'pending',
        gatewayOrigin: 'https://gw.selfhosted.test',
        peers: [],
      })
    }
    if (target.endsWith('/admin/status')) {
      adminCalls += 1
      return jsonResponse({
        ok: true,
        gatewayReachable: true,
        config: { values: { role: 'peer' } },
        gateway: {
          devices: [],
          hosted: { enabled: false, pendingApprovals: [{ id: 'a1', deviceName: 'Phone', createdAt: Date.now(), expiresAt: Date.now() + 60_000 }] },
        },
      })
    }
    if (target.endsWith('/wizard/status')) {
      return jsonResponse({
        ok: true,
        ingressMode: 'off',
        domain: '',
        httpsPort: 443,
        publicUrl: '',
        lanAddress: '127.0.0.1',
        upstreamPort: 3080,
      })
    }
    if (target.endsWith('/admin/plugin-bridge')) {
      return jsonResponse({ value: { plugins: [] } })
    }
    return jsonResponse({ ok: true })
  }

  t.after(() => {
    globalThis.setInterval = savedSetInterval
    globalThis.clearInterval = savedClearInterval
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
    if (savedSessionStorage === undefined) delete globalThis.sessionStorage
    else globalThis.sessionStorage = savedSessionStorage
    globalThis.fetch = savedFetch
  })

  const runner = createHookRunner()
  const { GatewayWizard } = loadBundledModule('./client/wizard/GatewayWizard.js', {
    react: runner.react,
    'react/jsx-runtime': JSX_STUB,
    '@deepseek-ai/dsh-client-ui-primitives': { Switch: (p) => ({ type: 'Switch', props: p }) },
  })
  const form = createPeerForm('peer')
  const render = () => runner.render(() => GatewayWizard({
    t: (k) => en[k] ?? k,
    config: form,
    saveRowFields: async () => {},
    runtime: { locale: 'en' },
  }))

  render()
  await flushMicrotasks()
  render()

  // checkingPeerResult is active (sessionStorage resume opened modal on peer verify step)
  const intervalPeriods = [...activeIntervals.values()]
  assert.equal(
    intervalPeriods.filter((ms) => ms === 2000).length,
    1,
    `checkingPeerResult must register exactly 1 2000ms loadPeerStatus timer (got ${JSON.stringify(intervalPeriods)})`,
  )
  assert.equal(
    intervalPeriods.filter((ms) => ms === 5000).length,
    1,
    `only loadHostStatus (not a duplicate loadPeerStatus) should run at 5000ms (got ${JSON.stringify(intervalPeriods)})`,
  )

  const peerBefore = peerCalls
  for (let i = 0; i < 5; i += 1) {
    t.mock.timers.tick(2000)
    await flushMicrotasks()
  }
  render()
  assert.equal(peerCalls - peerBefore, 5, '10,000ms should trigger exactly 5 loadPeerStatus calls at 2,000ms (no 5,000ms duplicate)')

  // Hide document: zero peer/admin requests and zero state updates from 1,000ms setNow clock
  fakeDoc.setVisibility('hidden')
  const peerHiddenStart = peerCalls
  const adminHiddenStart = adminCalls
  const updatesHiddenStart = runner.stateUpdates.length
  t.mock.timers.tick(30_000)
  await flushMicrotasks()
  assert.equal(peerCalls, peerHiddenStart, 'hidden tab must send 0 loadPeerStatus requests')
  assert.equal(adminCalls, adminHiddenStart, 'hidden tab must send 0 loadHostStatus requests')
  assert.equal(runner.stateUpdates.length, updatesHiddenStart, 'hidden tab must trigger 0 setNow re-renders')

  // Return to visible: exactly 1 catch-up pull per active poller
  deferPeer = true
  fakeDoc.setVisibility('visible')
  assert.equal(peerCalls, peerHiddenStart + 1, 'visible transition triggers 1 catch-up loadPeerStatus')
  assert.equal(adminCalls, adminHiddenStart + 1, 'visible transition triggers 1 catch-up loadHostStatus')

  // Slow loadPeerStatus in-flight: advancing 6,000ms must not launch concurrent requests
  t.mock.timers.tick(6000)
  assert.equal(peerCalls, peerHiddenStart + 1, 'slow loadPeerStatus must not overlap concurrent requests')

  pendingPeer.resolve()
  deferPeer = false
  await flushMicrotasks()
  runner.unmount()
})

test('SettingsSection pauses loadPeerStatus, loadStatus, and setNow while hidden and deduplicates slow polls', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const savedFetch = globalThis.fetch
  const fakeDoc = createFakeVisibilityDocument('visible')

  globalThis.document = fakeDoc
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:3080', href: 'http://127.0.0.1:3080/', search: '', reload: () => {} },
    innerWidth: 1440,
    innerHeight: 900,
    localStorage: { getItem: () => null, setItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (...args) => globalThis.clearInterval(...args),
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
  }

  let peerCalls = 0
  let adminCalls = 0
  let deferPeer = false
  let pendingPeer = null
  const jsonResponse = (body) => ({
    ok: true,
    status: 200,
    json: async () => body,
  })
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.endsWith('/client/peer/status')) {
      peerCalls += 1
      if (deferPeer) {
        pendingPeer = createDeferred()
        await pendingPeer.promise
      }
      return jsonResponse({
        configured: true,
        networkId: 'net-1',
        nodeId: 'node-1',
        gatewayState: 'authorized',
        gatewayOrigin: 'https://gw.selfhosted.test',
        peers: [],
      })
    }
    if (target.endsWith('/admin/status')) {
      adminCalls += 1
      return jsonResponse({
        ok: true,
        gatewayReachable: true,
        config: { values: { role: 'peer' } },
        gateway: {
          devices: [],
          hosted: { enabled: true, pendingApprovals: [{ id: 'a1', deviceName: 'Phone', createdAt: Date.now(), expiresAt: Date.now() + 60_000 }] },
        },
      })
    }
    if (target.endsWith('/admin/plugin-bridge')) {
      return jsonResponse({ value: { plugins: [] } })
    }
    return jsonResponse({ ok: true })
  }

  t.after(() => {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
    globalThis.fetch = savedFetch
  })

  const runner = createHookRunner()
  const { SettingsSection } = loadBundledModule('./client/settings/SettingsSection.js', {
    react: runner.react,
    'react/jsx-runtime': JSX_STUB,
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: (p) => ({ type: 'Button', props: p }),
      SettingsForm: (p) => ({ type: 'SettingsForm', props: p }),
      SettingsValueField: (p) => ({ type: 'SettingsValueField', props: p }),
      Switch: (p) => ({ type: 'Switch', props: p }),
    },
  })
  const form = createPeerForm('peer')
  const props = {
    t: (k) => en[k] ?? k,
    config: form,
    shares: EMPTY_SHARES,
    view: 'detail',
    runtime: { locale: 'en' },
  }
  const SettingsPage = SettingsSection(props).type
  const render = () => runner.render(() => SettingsPage(props))

  render()
  await flushMicrotasks()
  render()

  // Confirm 1,000ms setNow clock is active while visible
  const updatesBeforeVisibleTick = runner.stateUpdates.length
  t.mock.timers.tick(1000)
  assert.ok(runner.stateUpdates.length > updatesBeforeVisibleTick, 'visible pending approvals drives 1s setNow updates')
  render()

  // Hide document: zero peer/admin requests and zero setNow re-renders
  fakeDoc.setVisibility('hidden')
  const peerHiddenStart = peerCalls
  const adminHiddenStart = adminCalls
  const updatesHiddenStart = runner.stateUpdates.length
  t.mock.timers.tick(30_000)
  await flushMicrotasks()
  assert.equal(peerCalls, peerHiddenStart, 'hidden SettingsSection must send 0 loadPeerStatus requests')
  assert.equal(adminCalls, adminHiddenStart, 'hidden SettingsSection must send 0 loadStatus requests')
  assert.equal(runner.stateUpdates.length, updatesHiddenStart, 'hidden SettingsSection must trigger 0 setNow re-renders')

  // Return to visible: exactly 1 catch-up pull per poller + 1 setNow sync
  deferPeer = true
  fakeDoc.setVisibility('visible')
  assert.equal(peerCalls, peerHiddenStart + 1, 'visible transition triggers 1 catch-up loadPeerStatus')
  assert.equal(adminCalls, adminHiddenStart + 1, 'visible transition triggers 1 catch-up loadStatus')
  assert.ok(runner.stateUpdates.length > updatesHiddenStart, 'visible transition syncs setNow immediately')

  // Slow loadPeerStatus in-flight: advancing 15,000ms must not launch concurrent requests
  t.mock.timers.tick(15_000)
  assert.equal(peerCalls, peerHiddenStart + 1, 'slow loadPeerStatus must not overlap concurrent requests')

  pendingPeer.resolve()
  deferPeer = false
  await flushMicrotasks()
  runner.unmount()
})

test('useVisibilityPolling and useVisibilityClock route intervals through window.setInterval and window.clearInterval when present', (t) => {
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const fakeDoc = createFakeVisibilityDocument('visible')
  const scheduled = new Map()
  let nextId = 1
  const clearedIds = []

  globalThis.document = fakeDoc
  globalThis.window = {
    setInterval(fn, ms) {
      const id = nextId++
      scheduled.set(id, { fn, ms })
      return id
    },
    clearInterval(id) {
      clearedIds.push(id)
      scheduled.delete(id)
    },
  }
  t.after(() => {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
  })

  const runner = createHookRunner()
  const { useVisibilityPolling, useVisibilityClock } = loadBundledModule('./client/visibility-polling.js', {
    react: runner.react,
  })

  let pollRuns = 0
  let clockTicks = 0
  runner.render(() => {
    useVisibilityPolling(() => { pollRuns += 1 }, 5000, { immediate: false })
    useVisibilityClock(() => { clockTicks += 1 }, 1000)
  })

  assert.equal(scheduled.size, 2, 'both hooks register intervals on window.setInterval')
  for (const { fn } of [...scheduled.values()]) fn()
  assert.equal(pollRuns, 1)
  assert.equal(clockTicks, 1)

  runner.unmount()
  assert.equal(scheduled.size, 0, 'unmount clears both intervals via window.clearInterval')
  assert.equal(clearedIds.length, 2)
})

test('all 11 target setInterval timers in DesktopOnboardingPill, GatewayWizard, and SettingsSection are migrated to shared visibility hooks', () => {
  const pill = readFileSync(new URL('../src/client/DesktopOnboardingPill.tsx', import.meta.url), 'utf8')
  const wizard = readFileSync(new URL('../src/client/wizard/GatewayWizard.tsx', import.meta.url), 'utf8')
  const settings = readFileSync(new URL('../src/client/settings/SettingsSection.tsx', import.meta.url), 'utf8')

  assert.equal(pill.match(/\bsetInterval\s*\(/g)?.length ?? 0, 0, 'DesktopOnboardingPill must not use raw setInterval')
  assert.equal(settings.match(/\bsetInterval\s*\(/g)?.length ?? 0, 0, 'SettingsSection must not use raw setInterval')
  // GatewayWizard retains only the bespoke bounded verifySession pairing poll setInterval
  assert.equal(wizard.match(/\bsetInterval\s*\(/g)?.length ?? 0, 1, 'GatewayWizard must only retain the single verifySession setInterval')
})
