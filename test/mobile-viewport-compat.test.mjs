import assert from 'node:assert/strict'
import test from 'node:test'
import { installPhoneChrome, isEditableFocusTarget, isViewportSunkBelowStatusBar as sunk } from '../src/client/effects/phone-chrome.ts'
import { composerLift, estimatedLift, keyboardLift as lift, safetyPad } from '../src/client/effects/keyboard-avoid.ts'
import { KEYBOARD_DEFAULTS, parseClientConfig } from '../src/client/client-config.ts'
import { COMPOSER_CSS } from '../src/client/styles/composer.css.ts'
import { HOME_CSS } from '../src/client/styles/home.css.ts'
import { createSnapshotStore, defineStore, workspaceTitleOf } from '../src/client/compat/store.ts'
import { mainSessionIdOf } from '../src/client/compat/types.ts'
import { isDesktopShell } from '../src/client/compat/desktop.ts'
import { clamped } from '../lib/index.js'

test('phone chrome attaches one solid status-bar backing, restores the host and remounts after resize', (t) => {
  const viewport = { content: 'width=device-width, initial-scale=1, viewport-fit=cover' }
  const original = viewport.content
  const media = Object.assign(new EventTarget(), { matches: true })
  const body = {
    children: new Set(),
    appendChild(el) { this.children.add(el); el.parentElement = this },
  }
  const doc = Object.assign(new EventTarget(), {
    body,
    head: { querySelector: () => null, appendChild(el) { el.parentElement = this } },
    querySelector: (selector) => selector === 'meta[name="viewport"]' ? viewport : null,
    createElement: () => ({
      parentElement: null,
      setAttribute(key, value) { this[key] = value },
      remove() { body.children.delete(this); this.parentElement = null },
    }),
  })
  const globals = {
    window: { matchMedia: () => media },
    document: doc,
    getComputedStyle: () => ({ backgroundColor: 'rgb(21, 21, 23)' }),
    MutationObserver: class { observe() {} disconnect() {} },
  }
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key)
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before)
      else delete globalThis[key]
    })
    globalThis[key] = value
  }

  let dispose
  installPhoneChrome({ effect: start => { dispose = start() } })
  const assertPhone = () => {
    const caps = [...body.children].filter(node => node['data-mobile-nav'] === 'status-bar-cap')
    assert.equal(caps.length, 1, 'installPhoneChrome must mount the fixed backing in document.body')
    assert.equal(caps[0]['aria-hidden'], 'true')
    assert.equal(viewport.content, 'width=device-width, initial-scale=1')
  }
  const resize = (matches) => {
    media.matches = matches
    media.dispatchEvent(Object.assign(new Event('change'), { matches }))
  }
  assertPhone()
  resize(false)
  assert.equal(body.children.size, 0)
  assert.equal(viewport.content, original)
  resize(true)
  assertPhone()
  dispose()
  resize(true)
  assert.equal(body.children.size, 0)
  assert.equal(viewport.content, original)
})

test('isViewportSunkBelowStatusBar: standalone iOS sunk viewport vs Safari, black-translucent, landscape, Android, partial', () => {
  assert.equal(sunk({ standalone: true, screenHeight: 852, innerHeight: 793, envTop: 59 }), true)
  assert.equal(sunk({ standalone: false, screenHeight: 852, innerHeight: 793, envTop: 59 }), false)
  assert.equal(sunk({ standalone: true, screenHeight: 852, innerHeight: 852, envTop: 59 }), false)
  assert.equal(sunk({ standalone: true, screenHeight: 852, innerHeight: 350, envTop: 0 }), false)
  assert.equal(sunk({ standalone: true, screenHeight: 2400, innerHeight: 2316, envTop: 0 }), false)
  assert.equal(sunk({ standalone: true, screenHeight: 800, innerHeight: 800, envTop: 0 }), false)
  assert.equal(sunk({ standalone: true, screenHeight: 852, innerHeight: 832, envTop: 59 }), false)
})

test('isEditableFocusTarget matches native inputs, data-composer-input, and contenteditable descendants', () => {
  const makeEl = ({ matchSet = [], ancestors = [] } = {}) => ({
    matches: (selector) => selector.split(',').map((s) => s.trim()).some((s) => matchSet.includes(s)),
    closest: (selector) => {
      const tokens = selector.split(',').map((s) => s.trim())
      return ancestors.some((a) => tokens.includes(a)) ? {} : null
    },
  })

  assert.equal(isEditableFocusTarget(makeEl({ matchSet: ['textarea'] })), true)
  assert.equal(isEditableFocusTarget(makeEl({ matchSet: ['input'] })), true)
  assert.equal(isEditableFocusTarget(makeEl({ ancestors: ['[data-composer-input]'] })), true)
  assert.equal(isEditableFocusTarget(makeEl({ ancestors: ['[contenteditable]:not([contenteditable="false"])'] })), true)
  assert.equal(isEditableFocusTarget(makeEl({ matchSet: ['[contenteditable="false"]'] })), false)
  assert.equal(isEditableFocusTarget(makeEl({ matchSet: ['div'] })), false)
  assert.equal(isEditableFocusTarget(null), false)
})

test('keyboard-avoid geometry, safetyPad, composerLift, CSS _root transform target, and clamped config', () => {
  assert.equal(lift({ innerHeight: 800, vvHeight: 500, offsetTop: 0, scale: 1 }), 300)
  assert.equal(lift({ innerHeight: 800, vvHeight: 500, offsetTop: 300, scale: 1 }), 0)
  assert.equal(lift({ innerHeight: 800, vvHeight: 500, offsetTop: 120, scale: 1 }), 180)
  assert.equal(lift({ innerHeight: 800, vvHeight: 800, offsetTop: 0, scale: 1 }), 0)
  assert.equal(lift({ innerHeight: 500, vvHeight: 500, offsetTop: 0, scale: 1 }), 0)
  assert.equal(lift({ innerHeight: 800, vvHeight: 400, offsetTop: 100, scale: 2 }), 0)
  assert.equal(lift({ innerHeight: 800, vvHeight: 799, offsetTop: 0, scale: 1 }), 0)
  assert.equal(lift({ innerHeight: 800, vvHeight: 507.5, offsetTop: 0, scale: 1 }), 293)
  assert.equal(lift({ innerHeight: 800, vvHeight: 500, offsetTop: 320, scale: 1 }), 0)

  assert.equal(estimatedLift(858), 360)
  assert.ok(estimatedLift(858) > 315)
  assert.equal(estimatedLift(2000), 400)
  assert.equal(estimatedLift(600), 252)

  const ANDROID = 'Mozilla/5.0 (Linux; Android 17) AppleWebKit/537.36 Chrome/135 Mobile'
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile'
  assert.equal(safetyPad(ANDROID), 15)
  assert.equal(safetyPad(IPHONE), 0)
  assert.equal(safetyPad('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), 0)

  const A = safetyPad(ANDROID)
  assert.equal(composerLift(300, 0, true, A), 315)
  assert.equal(composerLift(0, 0, true, A), 15)
  assert.equal(composerLift(0, 360, false, A), 360)
  assert.equal(composerLift(0, 0, false, A), 0)
  assert.equal(composerLift(300, 360, true, A), 315)

  const I = safetyPad(IPHONE)
  assert.equal(composerLift(300, 0, true, I), 300)
  assert.equal(composerLift(0, 0, true, I), 0)

  assert.match(
    COMPOSER_CSS,
    /html\[data-mnav-kb\] \[data-slot="conversation\.composer\.bar"\] > \[class\$="_root"\]\s*\{\s*transform/,
    'keyboard-avoid transform must hit the box-generating _root child',
  )

  assert.deepEqual(KEYBOARD_DEFAULTS, { liftRatio: 0.42, liftMaxPx: 400, safetyPadPx: 15 })
  assert.equal(estimatedLift(858, KEYBOARD_DEFAULTS), estimatedLift(858))
  assert.equal(safetyPad(ANDROID, KEYBOARD_DEFAULTS.safetyPadPx), safetyPad(ANDROID))

  assert.equal(estimatedLift(700, { liftRatio: 0.5, liftMaxPx: 400, safetyPadPx: 15 }), 350)
  assert.equal(estimatedLift(858, { liftRatio: 0.5, liftMaxPx: 500, safetyPadPx: 15 }), 429)
  assert.equal(estimatedLift(858, { liftRatio: 0.5, liftMaxPx: 380, safetyPadPx: 15 }), 380)
  assert.equal(safetyPad(ANDROID, 40), 40)
  assert.equal(safetyPad(IPHONE, 40), 0)

  for (const body of [undefined, null, {}, 'not json', { keyboardLiftRatio: 'big' }, { keyboardLiftRatio: NaN }]) {
    assert.deepEqual(parseClientConfig(body).keyboard, KEYBOARD_DEFAULTS)
  }
  assert.equal(parseClientConfig({ keyboardLiftRatio: 0.5 }).keyboard.liftRatio, 0.5)
  assert.equal(parseClientConfig({ keyboardSafetyPadPx: 0 }).keyboard.safetyPadPx, 0)
  assert.equal(parseClientConfig({ turnFoldDesktop: true }).turnFoldDesktop, true)
  assert.equal(parseClientConfig(undefined).hideInactiveRemoteWorkspaces, true)
  assert.equal(parseClientConfig({}).hideInactiveRemoteWorkspaces, true)
  assert.equal(parseClientConfig({ hideInactiveRemoteWorkspaces: false }).hideInactiveRemoteWorkspaces, false)
  assert.equal(parseClientConfig({ hideInactiveRemoteWorkspaces: 'false' }).hideInactiveRemoteWorkspaces, true)

  assert.deepEqual(clamped('keyboardLiftRatio', 5, 0, 1), { keyboardLiftRatio: 1 })
  assert.deepEqual(clamped('keyboardLiftRatio', -2, 0, 1), { keyboardLiftRatio: 0 })
  assert.deepEqual(clamped('keyboardLiftMaxPx', 9000, 0, 2000), { keyboardLiftMaxPx: 2000 })
  assert.deepEqual(clamped('keyboardLiftRatio', undefined, 0, 1), {})
  for (const bad of [Number.NaN, Infinity, '0.5', null]) {
    assert.deepEqual(clamped('keyboardLiftRatio', bad, 0, 1), {})
  }
})

test('compat store: workspaceTitleOf, createSnapshotStore, defineStore, and localStorage persistence', (t) => {
  assert.equal(workspaceTitleOf('/a/b/c'), 'c')
  assert.equal(workspaceTitleOf('/a/b/c/'), 'c')
  assert.equal(workspaceTitleOf('C:\\x\\y'), 'y')
  assert.equal(workspaceTitleOf('/'), '')

  const init = { n: 1 }
  const store = createSnapshotStore(init)
  const initialRef = store.getSnapshot()
  assert.deepEqual(initialRef, { n: 1 })
  assert.equal(store.getSnapshot(), initialRef)

  let calls = 0
  const unsubscribe = store.subscribe(() => { calls += 1 })
  store.update((draft) => { draft.n = 2 })
  assert.equal(store.getSnapshot().n, 2)
  assert.notEqual(store.getSnapshot(), initialRef)
  assert.equal(calls, 1)
  assert.deepEqual(init, { n: 1 })
  unsubscribe()
  store.update((draft) => { draft.n = 3 })
  assert.equal(calls, 1)

  const decl = {
    init: () => ({ view: 'home', workspace: null }),
    actions: { show: (draft, view) => { draft.view = view } },
  }
  const handle = defineStore(decl)
  assert.equal(handle.spec, decl)
  const instance = handle.create()
  assert.equal(typeof instance.getSnapshot, 'function')
  assert.equal(typeof instance.store.getSnapshot, 'function')
  let viewCalls = 0
  const off = instance.subscribe(() => { viewCalls += 1 })
  instance.actions.show('session')
  assert.equal(instance.getSnapshot().view, 'session')
  assert.equal(viewCalls, 1)
  off()

  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  t.after(() => {
    if (prevStorage === undefined) delete globalThis.localStorage
    else Object.defineProperty(globalThis, 'localStorage', prevStorage)
  })

  const memory = new Map()
  let failWrites = false
  globalThis.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => {
      if (failWrites) throw new Error('quota exceeded')
      memory.set(key, String(value))
    },
    removeItem: (key) => { memory.delete(key) },
  }

  const persisted = defineStore({
    persist: 'k',
    init: () => ({ view: 'home', workspace: null }),
    actions: { show: (draft, view) => { draft.view = view } },
  })
  const pInstance = persisted.create()
  pInstance.actions.show('session')
  assert.deepEqual(JSON.parse(memory.get('k')), { view: 'session', workspace: null })

  const scoped = persisted.create('sess-1')
  scoped.actions.show('session')
  assert.ok(memory.has('k'))
  assert.deepEqual(JSON.parse(memory.get('k.sess-1')), { view: 'session', workspace: null })

  scoped.clearPersisted()
  assert.ok(!memory.has('k.sess-1'))
  assert.ok(memory.has('k'))

  failWrites = true
  const realError = console.error
  console.error = () => {}
  try {
    assert.doesNotThrow(() => { pInstance.actions.show('home') })
  } finally {
    console.error = realError
  }
  assert.equal(pInstance.getSnapshot().view, 'home')
})

test('T017: mainSessionIdOf and isDesktopShell', () => {
  assert.equal(mainSessionIdOf({}), undefined)
  assert.equal(mainSessionIdOf({ a: { id: 'a', retainedBy: {} }, b: { id: 'b', retainedBy: { mainView: 0 } } }), undefined)
  assert.equal(mainSessionIdOf({ a: { id: 'session-a', retainedBy: {} }, b: { id: 'session-b', retainedBy: { mainView: 1 } } }), 'session-b')
  assert.equal(mainSessionIdOf({ b: { id: 'session-b', retainedBy: { mainView: 2 } } }), 'session-b')

  const byId = { first: { id: 'session-first', retainedBy: { mainView: 1 } }, second: { id: 'session-second', retainedBy: { mainView: 1 } } }
  const picks = new Set([mainSessionIdOf(byId), mainSessionIdOf(byId), mainSessionIdOf(byId)])
  assert.equal(picks.size, 1)
  assert.equal(picks.has('session-first'), true)

  assert.equal(isDesktopShell({ dshDesktop: { protocolVersion: 1 } }), true)
  assert.equal(isDesktopShell({}), false)
  assert.equal(isDesktopShell({ dshDesktop: {} }), true)
})

test('KMN-35 non-standalone mobile viewport uses dynamic height and clips horizontal overflow', () => {
  const phoneStart = HOME_CSS.indexOf('@media (max-width: 767px)')
  assert.ok(phoneStart > 0)
  const phoneBlock = HOME_CSS.slice(phoneStart)
  assert.match(phoneBlock, /html:not\(\[data-lan-device="desktop"\]\)[\s\S]*?height:\s*100dvh;/)
  assert.match(phoneBlock, /html:not\(\[data-lan-device="desktop"\]\)[\s\S]*?overflow-x:\s*hidden;/)
  assert.match(COMPOSER_CSS, /--dsh-composer-text-max-height:\s*clamp\(112px,\s*28dvh,\s*156px\)\s*!important;/)
  assert.match(COMPOSER_CSS, /padding-bottom:\s*clamp\(12px,\s*var\(--mnav-sab\),\s*20px\)\s*!important;/)
})

function evaluateMediaQuery(query, env) {
  const orientation = env.width >= env.height ? 'landscape' : 'portrait'
  return query.split(',').some((branch) => {
    const clauses = branch.trim().split(/\s+and\s+/i)
    return clauses.every((raw) => {
      const clause = raw.trim().replace(/^\(/, '').replace(/\)$/, '')
      const maxW = /^max-width:\s*(\d+)px$/i.exec(clause)
      if (maxW) return env.width <= Number(maxW[1])
      const minW = /^min-width:\s*(\d+)px$/i.exec(clause)
      if (minW) return env.width >= Number(minW[1])
      const maxH = /^max-height:\s*(\d+)px$/i.exec(clause)
      if (maxH) return env.height <= Number(maxH[1])
      const orient = /^orientation:\s*(landscape|portrait)$/i.exec(clause)
      if (orient) return orientation === orient[1].toLowerCase()
      const ptr = /^pointer:\s*(coarse|fine|none)$/i.exec(clause)
      if (ptr) return env.pointer === ptr[1].toLowerCase()
      return false
    })
  })
}

test('shared PHONE_MEDIA_QUERY activates phone effects on landscape phones and stays inactive on tablet/desktop', async (t) => {
  const { PHONE_MEDIA_QUERY } = await import('../src/client/sidebar-panels.ts')
  const { installKeyboardAvoid } = await import('../src/client/effects/keyboard-avoid.ts')
  const { installKeyboardGuard } = await import('../src/client/effects/keyboard-guard.ts')
  const { installModalBack } = await import('../src/client/effects/modal-back.ts')
  const { installGestures } = await import('../src/client/effects/gestures.ts')

  assert.equal(evaluateMediaQuery(PHONE_MEDIA_QUERY, { width: 390, height: 844, pointer: 'coarse' }), true)
  assert.equal(evaluateMediaQuery(PHONE_MEDIA_QUERY, { width: 852, height: 393, pointer: 'coarse' }), true)
  assert.equal(evaluateMediaQuery(PHONE_MEDIA_QUERY, { width: 932, height: 430, pointer: 'coarse' }), true)
  assert.equal(evaluateMediaQuery(PHONE_MEDIA_QUERY, { width: 820, height: 1180, pointer: 'coarse' }), false)
  assert.equal(evaluateMediaQuery(PHONE_MEDIA_QUERY, { width: 1024, height: 768, pointer: 'fine' }), false)
  assert.equal(evaluateMediaQuery(PHONE_MEDIA_QUERY, { width: 900, height: 450, pointer: 'fine' }), false)

  for (const scenario of [
    { name: 'landscape phone 852x393', width: 852, height: 393, pointer: 'coarse', expected: true },
    { name: 'landscape phone 932x430', width: 932, height: 430, pointer: 'coarse', expected: true },
    { name: 'portrait tablet 820x1180', width: 820, height: 1180, pointer: 'coarse', expected: false },
    { name: 'desktop 1024x768', width: 1024, height: 768, pointer: 'fine', expected: false },
  ]) {
    const queries = []
    const docListeners = []
    const vvListeners = []
    const doc = Object.assign(new EventTarget(), {
      documentElement: {
        style: { setProperty() {}, removeProperty() {} },
        setAttribute() {},
        removeAttribute() {},
      },
      body: {},
      activeElement: null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(type, fn, opts) { docListeners.push(type); EventTarget.prototype.addEventListener.call(this, type, fn, opts) },
    })
    const vv = Object.assign(new EventTarget(), {
      height: scenario.height,
      width: scenario.width,
      offsetTop: 0,
      scale: 1,
      addEventListener(type, fn, opts) { vvListeners.push(type); EventTarget.prototype.addEventListener.call(this, type, fn, opts) },
    })
    const globals = {
      window: {
        innerWidth: scenario.width,
        innerHeight: scenario.height,
        visualViewport: vv,
        matchMedia: (q) => {
          queries.push(q)
          return Object.assign(new EventTarget(), { matches: evaluateMediaQuery(q, scenario) })
        },
        setTimeout: () => 1,
        clearTimeout: () => {},
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
      },
      document: doc,
      Element: class {},
      HTMLElement: class {},
      MutationObserver: class { observe() {} disconnect() {} },
      fetch: () => Promise.resolve({ ok: false }),
    }
    const saved = []
    for (const [key, value] of Object.entries(globals)) {
      saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)])
      globalThis[key] = value
    }
    const cleanups = []
    try {
      const ctx = { effect: (fn) => { const off = fn(); if (typeof off === 'function') cleanups.push(off) } }
      installKeyboardAvoid(ctx)
      installKeyboardGuard(ctx)
      installModalBack(ctx)
      installGestures(ctx)

      assert.ok(queries.length >= 5, `${scenario.name}: expected all phone effects to query matchMedia`)
      assert.ok(queries.every((q) => q === PHONE_MEDIA_QUERY), `${scenario.name}: every effect must use shared PHONE_MEDIA_QUERY`)
      assert.equal(vvListeners.includes('resize'), scenario.expected, `${scenario.name}: keyboard-avoid listener state`)
      assert.equal(docListeners.includes('touchstart'), scenario.expected, `${scenario.name}: gestures listener state`)
      assert.equal(docListeners.includes('keydown'), scenario.expected, `${scenario.name}: keyboard-guard listener state`)
    } finally {
      for (const off of cleanups) off()
      for (const [key, before] of saved) {
        if (before) Object.defineProperty(globalThis, key, before)
        else delete globalThis[key]
      }
    }
  }
})

test('?mobile-nav-inset debug helper supports horizontal safe-area overrides (--mnav-sal / --mnav-sar) and cleans up', async (t) => {
  const { installDebugBadge } = await import('../src/client/debug.ts')
  const cases = [
    { search: '?mobile-nav-inset=54', expected: { '--mnav-sat': '54px' } },
    { search: '?mobile-nav-inset=54,34', expected: { '--mnav-sat': '54px', '--mnav-sab': '34px' } },
    { search: '?mobile-nav-inset=54,34,44', expected: { '--mnav-sat': '54px', '--mnav-sab': '34px', '--mnav-sal': '44px', '--mnav-sar': '44px' } },
    { search: '?mobile-nav-inset=0,21,44,20', expected: { '--mnav-sat': '0px', '--mnav-sab': '21px', '--mnav-sal': '44px', '--mnav-sar': '20px' } },
  ]

  for (const { search, expected } of cases) {
    const props = new Map()
    const globals = {
      location: { search },
      document: Object.assign(new EventTarget(), {
        documentElement: {
          style: {
            setProperty: (k, v) => props.set(k, v),
            removeProperty: (k) => props.delete(k),
          },
        },
      }),
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    }
    const saved = []
    for (const [key, value] of Object.entries(globals)) {
      saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)])
      globalThis[key] = value
    }
    const cleanups = []
    try {
      installDebugBadge({ effect: (fn) => { const off = fn(); if (typeof off === 'function') cleanups.push(off) } })
      assert.deepEqual(Object.fromEntries(props), expected, `inset param ${search}`)
      for (const off of cleanups) off()
      assert.equal(props.size, 0, `cleanup after ${search} must remove all --mnav-* overrides`)
    } finally {
      for (const [key, before] of saved) {
        if (before) Object.defineProperty(globalThis, key, before)
        else delete globalThis[key]
      }
    }
  }
})
