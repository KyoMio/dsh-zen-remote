import assert from 'node:assert/strict'
import test from 'node:test'
import { installPhoneChrome, installViewportHeal, isEditableFocusTarget, isIosDevice, isViewportSunkBelowStatusBar as sunk } from '../src/client/effects/phone-chrome.ts'
import {
  composerLift,
  estimatedLift,
  installKeyboardAvoid,
  keyboardLift as lift,
  safetyPad,
  VISUAL_VIEWPORT_HEIGHT_VAR,
  VISUAL_VIEWPORT_TOP_VAR,
} from '../src/client/effects/keyboard-avoid.ts'
import { KEYBOARD_DEFAULTS, parseClientConfig } from '../src/client/client-config.ts'
import { DEFAULT_COMPAT_POLICY } from '../src/compat-policy.ts'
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

test('phone chrome syncs theme-color on data-ds-theme-source, data-ds-dark-theme, and prefers-color-scheme changes with safe fallback', (t) => {
  const setup = ({ colorSchemeFactory, narrowFactory, existingHostThemeMeta = null } = {}) => {
    const viewport = { content: 'width=device-width, initial-scale=1' }
    const narrow = narrowFactory ? narrowFactory() : Object.assign(new EventTarget(), { matches: true })
    const colorScheme = colorSchemeFactory ? colorSchemeFactory() : Object.assign(new EventTarget(), { matches: false })
    const body = {
      children: new Set(),
      appendChild(el) { this.children.add(el); el.parentElement = this },
    }
    const documentElement = { tagName: 'HTML' }
    const headChildren = new Set(existingHostThemeMeta ? [existingHostThemeMeta] : [])
    let currentBg = 'rgb(255, 255, 255)'
    const observations = []
    let observerCallback = null
    let disconnected = false

    const doc = Object.assign(new EventTarget(), {
      body,
      documentElement,
      head: {
        querySelector: (selector) => {
          if (selector !== 'meta[name="theme-color"]') return null
          return [...headChildren].find((el) => el.name === 'theme-color') ?? null
        },
        appendChild(el) { headChildren.add(el); el.parentElement = this },
      },
      querySelector: (selector) => selector === 'meta[name="viewport"]' ? viewport : null,
      createElement: () => ({
        parentElement: null,
        setAttribute(key, value) { this[key] = value },
        remove() {
          body.children.delete(this)
          headChildren.delete(this)
          this.parentElement = null
        },
      }),
    })

    const globals = {
      window: {
        matchMedia: (query) => (query === '(prefers-color-scheme: dark)' ? colorScheme : narrow),
      },
      document: doc,
      getComputedStyle: () => ({ backgroundColor: currentBg }),
      MutationObserver: class {
        constructor(cb) { observerCallback = cb }
        observe(target, options) { observations.push({ target, options }) }
        disconnect() { disconnected = true }
      },
    }
    const restores = []
    for (const [key, value] of Object.entries(globals)) {
      const before = Object.getOwnPropertyDescriptor(globalThis, key)
      restores.push(() => {
        if (before) Object.defineProperty(globalThis, key, before)
        else delete globalThis[key]
      })
      globalThis[key] = value
    }
    const restoreGlobals = () => {
      for (const fn of restores) fn()
    }
    t.after(restoreGlobals)

    let dispose
    installPhoneChrome({ effect: (start) => { dispose = start() } })
    return {
      narrow,
      colorScheme,
      body,
      documentElement,
      headChildren,
      observations,
      setBg: (bg) => { currentBg = bg },
      triggerMutation: () => observerCallback?.([], {}),
      isDisconnected: () => disconnected,
      dispose: () => {
        dispose()
        restoreGlobals()
      },
    }
  }

  // 1. Standard MediaQueryList with addEventListener + MutationObserver on both body and documentElement
  const env = setup()
  assert.deepEqual(
    env.observations.map((o) => ({ target: o.target, filter: o.options.attributeFilter })),
    [
      { target: env.body, filter: ['data-ds-dark-theme'] },
      { target: env.documentElement, filter: ['data-ds-theme-source'] },
    ],
  )
  const themeMeta = [...env.headChildren].find((el) => el.name === 'theme-color')
  assert.ok(themeMeta, 'installPhoneChrome should append a theme-color meta tag on narrow viewports')
  assert.equal(themeMeta.content, 'rgb(255, 255, 255)')

  // DSH 0.3.0-rc.3+ data-ds-theme-source or legacy data-ds-dark-theme mutation
  env.setBg('rgb(21, 21, 23)')
  env.triggerMutation()
  assert.equal(themeMeta.content, 'rgb(21, 21, 23)')

  // OS prefers-color-scheme change event
  env.setBg('rgb(248, 249, 250)')
  env.colorScheme.matches = false
  env.colorScheme.dispatchEvent(Object.assign(new Event('change'), { matches: false }))
  assert.equal(themeMeta.content, 'rgb(248, 249, 250)')

  // Desktop viewport removes owned themeMeta; subsequent theme changes are no-ops
  env.narrow.matches = false
  env.narrow.dispatchEvent(Object.assign(new Event('change'), { matches: false }))
  assert.equal(env.headChildren.size, 0)
  env.setBg('rgb(10, 10, 12)')
  env.colorScheme.dispatchEvent(Object.assign(new Event('change'), { matches: true }))
  assert.equal(themeMeta.content, 'rgb(248, 249, 250)')

  // Returning to narrow re-attaches and syncs latest background
  env.narrow.matches = true
  env.narrow.dispatchEvent(Object.assign(new Event('change'), { matches: true }))
  assert.equal(themeMeta.content, 'rgb(10, 10, 12)')

  // Cleanup disconnects observer and removes prefers-color-scheme listener
  env.dispose()
  assert.equal(env.isDisconnected(), true)
  env.setBg('rgb(99, 99, 99)')
  env.colorScheme.dispatchEvent(Object.assign(new Event('change'), { matches: true }))
  assert.equal(themeMeta.content, 'rgb(10, 10, 12)')

  // 2. Fallback when MediaQueryList lacks addEventListener on BOTH narrow and prefers-color-scheme (legacy addListener/removeListener)
  const narrowListeners = new Set()
  const legacyColorListeners = new Set()
  const legacyEnv = setup({
    narrowFactory: () => ({
      matches: true,
      addListener(fn) { narrowListeners.add(fn) },
      removeListener(fn) { narrowListeners.delete(fn) },
    }),
    colorSchemeFactory: () => ({
      matches: false,
      addListener(fn) { legacyColorListeners.add(fn) },
      removeListener(fn) { legacyColorListeners.delete(fn) },
    }),
  })
  assert.equal(narrowListeners.size, 1)
  assert.equal(legacyColorListeners.size, 1)
  const legacyMeta = [...legacyEnv.headChildren].find((el) => el.name === 'theme-color')
  legacyEnv.setBg('rgb(21, 21, 23)')
  for (const fn of legacyColorListeners) fn({ matches: true })
  assert.equal(legacyMeta.content, 'rgb(21, 21, 23)')
  legacyEnv.narrow.matches = false
  for (const fn of narrowListeners) fn({ matches: false })
  assert.equal(legacyEnv.headChildren.size, 0)
  legacyEnv.narrow.matches = true
  for (const fn of narrowListeners) fn({ matches: true })
  assert.equal(legacyEnv.headChildren.size, 1)
  assert.doesNotThrow(() => legacyEnv.dispose())
  assert.equal(narrowListeners.size, 0)
  assert.equal(legacyColorListeners.size, 0)
  assert.equal(legacyEnv.body.children.size, 0)

  // 3. Fallback when MediaQueryList on BOTH queries has neither addEventListener nor addListener
  const bareEnv = setup({
    narrowFactory: () => ({ matches: true }),
    colorSchemeFactory: () => ({ matches: false }),
  })
  assert.equal(bareEnv.headChildren.size, 1, 'install still syncs theme-color without any listener interface')
  assert.doesNotThrow(() => bareEnv.dispose())
  assert.equal(bareEnv.body.children.size, 0)
  assert.equal(bareEnv.headChildren.size, 0)

  // 4. Existing host-owned meta[name="theme-color"] is left untouched
  const hostMeta = { name: 'theme-color', content: '#123456', remove() { throw new Error('must not remove host meta') } }
  const hostEnv = setup({ existingHostThemeMeta: hostMeta })
  hostEnv.setBg('rgb(21, 21, 23)')
  hostEnv.triggerMutation()
  hostEnv.colorScheme.dispatchEvent(Object.assign(new Event('change'), { matches: true }))
  assert.equal(hostMeta.content, '#123456')
  assert.doesNotThrow(() => hostEnv.dispose())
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
  assert.equal(parseClientConfig({}).localDshVersion, undefined)
  assert.equal(parseClientConfig({ localDshVersion: '  ' }).localDshVersion, undefined)
  assert.equal(parseClientConfig({ localDshVersion: ' 0.2.3 ' }).localDshVersion, '0.2.3')
  assert.equal(parseClientConfig({}).localPlugins, undefined)
  assert.deepEqual(
    parseClientConfig({
      localPlugins: [
        { plugin: 'dsh-better-sidebar', version: '0.33.0', adapted: true },
        { plugin: '', version: '1.0.0' },
        null,
        { plugin: 'custom-plugin', version: '1.2.0' },
      ],
    }).localPlugins,
    [
      { plugin: 'dsh-better-sidebar', version: '0.33.0', adapted: true },
      { plugin: 'custom-plugin', version: '1.2.0' },
    ],
  )
  assert.equal(parseClientConfig({}).compatPolicy, undefined)
  assert.equal(parseClientConfig({ compatPolicy: 'invalid' }).compatPolicy, undefined)
  assert.deepEqual(
    parseClientConfig({
      compatPolicy: {
        dsh: { minSupported: '0.3.0', sunsetBefore: 'bad', nextMinTrigger: '0.6.0-rc' },
        adapters: {
          'dsh-better-sidebar': { minSupported: '0.34.0', sunsetBefore: '0.36.0', nextMinSupported: '0.36.0', nextMinTrigger: '0.6.0-rc' },
        },
      },
    }).compatPolicy,
    {
      dsh: {
        minSupported: '0.3.0',
        sunsetBefore: '0.3.0',
        nextMinSupported: '0.3.0',
        nextMinTrigger: '0.6.0-rc',
      },
      adapters: {
        ...DEFAULT_COMPAT_POLICY.adapters,
        'dsh-better-sidebar': {
          plugin: 'dsh-better-sidebar',
          minSupported: '0.34.0',
          sunsetBefore: '0.36.0',
          nextMinSupported: '0.36.0',
          nextMinTrigger: '0.6.0-rc',
        },
      },
    },
  )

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

test('iPadOS 13+ Safari detection enables standalone viewport heal while skipping macOS desktop', (t) => {
  const ipadUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'
  const iphoneUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1'

  assert.equal(isIosDevice({ userAgent: iphoneUa, maxTouchPoints: 5 }), true)
  assert.equal(isIosDevice({ userAgent: ipadUa, maxTouchPoints: 5 }), true)
  assert.equal(isIosDevice({ userAgent: ipadUa, maxTouchPoints: 0 }), false)
  assert.equal(isIosDevice({ userAgent: ipadUa, maxTouchPoints: 1 }), false)
  assert.equal(isIosDevice({ userAgent: 'Mozilla/5.0 (Linux; Android 14)', maxTouchPoints: 5 }), false)

  const runHealWith = (userAgent, maxTouchPoints) => {
    const timers = []
    const winListeners = []
    const docListeners = []
    const globals = {
      window: {
        matchMedia: () => ({ matches: true }),
        innerHeight: 800,
        screen: { height: 852 },
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
        clearTimeout: () => {},
        addEventListener: (ev, fn) => winListeners.push({ ev, fn }),
        removeEventListener: () => {},
      },
      navigator: { userAgent, maxTouchPoints, standalone: true },
      document: {
        visibilityState: 'visible',
        querySelector: () => null,
        addEventListener: (ev, fn) => docListeners.push({ ev, fn }),
        removeEventListener: () => {},
      },
    }
    const backups = Object.entries(globals).map(([k]) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])
    for (const [k, v] of Object.entries(globals)) {
      Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
    }
    try {
      let dispose
      installViewportHeal({ effect: (start) => { dispose = start() } })
      dispose()
      return { timers: timers.length, winListeners: winListeners.length, docListeners: docListeners.length }
    } finally {
      for (const [k, desc] of backups) {
        if (desc) Object.defineProperty(globalThis, k, desc)
        else delete globalThis[k]
      }
    }
  }

  const ipadRes = runHealWith(ipadUa, 5)
  assert.ok(ipadRes.timers > 0 && ipadRes.winListeners > 0 && ipadRes.docListeners > 0, 'iPadOS 13+ standalone installs viewport heal')

  const macRes = runHealWith(ipadUa, 0)
  assert.deepEqual(macRes, { timers: 0, winListeners: 0, docListeners: 0 }, 'macOS desktop skips viewport heal')
})

function createKeyboardAvoidHarness(t, { width, innerHeight = 844, height = 844, offsetTop = 0, scale = 1 }) {
  const props = new Map()
  const attrs = new Map()
  const root = {
    style: {
      setProperty(name, value) { props.set(name, String(value)) },
      removeProperty(name) { props.delete(name) },
    },
    setAttribute(name, value) { attrs.set(name, String(value)) },
    removeAttribute(name) { attrs.delete(name) },
  }
  const viewport = Object.assign(new EventTarget(), {
    height,
    offsetTop,
    scale,
  })
  const queries = new Map()
  const mediaListFor = (source) => {
    let list = queries.get(source)
    if (!list) {
      const matches = source === '(max-width: 767px)' ? width <= 767
        : source === '(max-width: 1023px)' ? width <= 1023
        : false
      list = Object.assign(new EventTarget(), { matches })
      queries.set(source, list)
    }
    return list
  }
  const doc = Object.assign(new EventTarget(), {
    documentElement: root,
    activeElement: null,
  })
  const rafQueue = []
  let nextRafId = 1
  const flushRaf = () => {
    while (rafQueue.length > 0) {
      const { fn } = rafQueue.shift()
      fn(0)
    }
  }
  const globals = {
    window: {
      visualViewport: viewport,
      matchMedia: mediaListFor,
      innerHeight,
      setTimeout: () => 1,
      clearTimeout: () => {},
    },
    document: doc,
    HTMLElement: class {},
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile' },
    requestAnimationFrame: (fn) => {
      const id = nextRafId++
      rafQueue.push({ id, fn })
      return id
    },
    cancelAnimationFrame: (id) => {
      const idx = rafQueue.findIndex((entry) => entry.id === id)
      if (idx !== -1) rafQueue.splice(idx, 1)
    },
    fetch: () => Promise.resolve({ ok: false }),
  }
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key)
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before)
      else delete globalThis[key]
    })
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }

  let dispose
  installKeyboardAvoid({ effect: (start) => { dispose = start() } })

  const setWidth = (nextWidth) => {
    width = nextWidth
    for (const [source, matches] of [
      ['(max-width: 767px)', nextWidth <= 767],
      ['(max-width: 1023px)', nextWidth <= 1023],
    ]) {
      const list = queries.get(source)
      if (!list || list.matches === matches) continue
      list.matches = matches
      list.dispatchEvent(Object.assign(new Event('change'), { matches }))
    }
  }

  return {
    props,
    attrs,
    viewport,
    flushRaf,
    setWidth,
    dispose: () => dispose(),
  }
}

test('installKeyboardAvoid publishes --mnav-vvh and --mnav-vvt on visualViewport changes, suppresses on pinch-zoom, and cleans up on detach/dispose', (t) => {
  const { props, viewport, flushRaf, setWidth, dispose } = createKeyboardAvoidHarness(t, { width: 390 })

  // Initial attach publishes --mnav-vvh even when composer is not focused
  assert.equal(props.get(VISUAL_VIEWPORT_HEIGHT_VAR), '844px')
  assert.equal(props.get(VISUAL_VIEWPORT_TOP_VAR), '0px')

  // Soft keyboard shrinks visualViewport (fractional height rounds cleanly)
  viewport.height = 492.6
  viewport.dispatchEvent(new Event('resize'))
  flushRaf()
  assert.equal(props.get(VISUAL_VIEWPORT_HEIGHT_VAR), '493px')

  // Scroll-only pan updates --mnav-vvt without waiting for a resize
  viewport.offsetTop = 100
  viewport.dispatchEvent(new Event('scroll'))
  flushRaf()
  assert.equal(props.get(VISUAL_VIEWPORT_TOP_VAR), '100px')
  assert.equal(props.get(VISUAL_VIEWPORT_HEIGHT_VAR), '493px')

  // Pinch-zoom (scale > 1.01) suppresses --mnav-vvh so CSS falls back to 100dvh
  viewport.scale = 1.5
  viewport.height = 380
  viewport.dispatchEvent(new Event('resize'))
  flushRaf()
  assert.equal(props.has(VISUAL_VIEWPORT_HEIGHT_VAR), false)
  assert.equal(props.has(VISUAL_VIEWPORT_TOP_VAR), false)

  // Returning to scale <= 1.01 restores --mnav-vvh
  viewport.scale = 1.01
  viewport.height = 510.2
  viewport.dispatchEvent(new Event('resize'))
  flushRaf()
  assert.equal(props.get(VISUAL_VIEWPORT_HEIGHT_VAR), '510px')
  assert.equal(props.get(VISUAL_VIEWPORT_TOP_VAR), '100px')

  // Non-positive height removes --mnav-vvh
  viewport.height = 0
  viewport.dispatchEvent(new Event('resize'))
  flushRaf()
  assert.equal(props.has(VISUAL_VIEWPORT_HEIGHT_VAR), false)
  assert.equal(props.has(VISUAL_VIEWPORT_TOP_VAR), false)

  // Restore height, then transition to desktop viewport -> detach cleans up --mnav-vvh
  viewport.height = 700
  viewport.dispatchEvent(new Event('resize'))
  flushRaf()
  assert.equal(props.get(VISUAL_VIEWPORT_HEIGHT_VAR), '700px')
  assert.equal(props.get(VISUAL_VIEWPORT_TOP_VAR), '100px')

  setWidth(1024)
  assert.equal(props.has(VISUAL_VIEWPORT_HEIGHT_VAR), false)
  assert.equal(props.has(VISUAL_VIEWPORT_TOP_VAR), false)

  // Viewport events while detached do not re-set --mnav-vvh
  viewport.height = 600
  viewport.offsetTop = 200
  viewport.dispatchEvent(new Event('resize'))
  viewport.dispatchEvent(new Event('scroll'))
  flushRaf()
  assert.equal(props.has(VISUAL_VIEWPORT_HEIGHT_VAR), false)
  assert.equal(props.has(VISUAL_VIEWPORT_TOP_VAR), false)

  // Returning to phone re-attaches and publishes current height, then dispose cleans up
  setWidth(390)
  assert.equal(props.get(VISUAL_VIEWPORT_HEIGHT_VAR), '600px')
  assert.equal(props.get(VISUAL_VIEWPORT_TOP_VAR), '200px')

  dispose()
  assert.equal(props.has(VISUAL_VIEWPORT_HEIGHT_VAR), false)
  assert.equal(props.has(VISUAL_VIEWPORT_TOP_VAR), false)
  viewport.height = 500
  viewport.offsetTop = 50
  viewport.dispatchEvent(new Event('resize'))
  viewport.dispatchEvent(new Event('scroll'))
  flushRaf()
  assert.equal(props.has(VISUAL_VIEWPORT_HEIGHT_VAR), false)
  assert.equal(props.has(VISUAL_VIEWPORT_TOP_VAR), false)
})

test('installKeyboardAvoid updates --mnav-vvh and --mnav-vvt before the lift rAF runs', (t) => {
  const { props, viewport, flushRaf } = createKeyboardAvoidHarness(t, { width: 390 })

  viewport.height = 512.4
  viewport.offsetTop = 37
  viewport.dispatchEvent(new Event('resize'))
  assert.equal(props.get(VISUAL_VIEWPORT_HEIGHT_VAR), '512px')
  assert.equal(props.get(VISUAL_VIEWPORT_TOP_VAR), '37px')

  viewport.height = 600
  viewport.offsetTop = 88
  viewport.dispatchEvent(new Event('scroll'))
  assert.equal(props.get(VISUAL_VIEWPORT_HEIGHT_VAR), '600px')
  assert.equal(props.get(VISUAL_VIEWPORT_TOP_VAR), '88px')

  flushRaf()
  assert.equal(props.get(VISUAL_VIEWPORT_HEIGHT_VAR), '600px')
  assert.equal(props.get(VISUAL_VIEWPORT_TOP_VAR), '88px')
})

test('installKeyboardAvoid publishes visual viewport vars at 844x390 landscape, keeps lift phone-only, and clears them at 1024px', (t) => {
  const { props, attrs, viewport, flushRaf, setWidth } = createKeyboardAvoidHarness(t, {
    width: 844,
    innerHeight: 390,
    height: 390,
  })

  assert.equal(props.get(VISUAL_VIEWPORT_HEIGHT_VAR), '390px')
  assert.equal(props.get(VISUAL_VIEWPORT_TOP_VAR), '0px')

  // Keyboard opens in 844x390 landscape: vars track vvh/vvt, composer lift stays phone-only
  viewport.height = 180
  viewport.offsetTop = 96
  viewport.dispatchEvent(new Event('resize'))
  flushRaf()
  assert.equal(props.get(VISUAL_VIEWPORT_HEIGHT_VAR), '180px')
  assert.equal(props.get(VISUAL_VIEWPORT_TOP_VAR), '96px')
  assert.equal(props.has('--mnav-kb-lift'), false)
  assert.equal(attrs.has('data-mnav-kb'), false)

  viewport.offsetTop = 112
  viewport.dispatchEvent(new Event('scroll'))
  flushRaf()
  assert.equal(props.get(VISUAL_VIEWPORT_TOP_VAR), '112px')
  assert.equal(props.has('--mnav-kb-lift'), false)

  // Crossing 1024px drops both vars even if the visual viewport keeps reporting values
  setWidth(1024)
  assert.equal(props.has(VISUAL_VIEWPORT_HEIGHT_VAR), false)
  assert.equal(props.has(VISUAL_VIEWPORT_TOP_VAR), false)
  viewport.height = 300
  viewport.offsetTop = 40
  viewport.dispatchEvent(new Event('resize'))
  viewport.dispatchEvent(new Event('scroll'))
  flushRaf()
  assert.equal(props.has(VISUAL_VIEWPORT_HEIGHT_VAR), false)
  assert.equal(props.has(VISUAL_VIEWPORT_TOP_VAR), false)

  // Returning to 844x390 republishes without enabling composer lift
  setWidth(844)
  assert.equal(props.get(VISUAL_VIEWPORT_HEIGHT_VAR), '300px')
  assert.equal(props.get(VISUAL_VIEWPORT_TOP_VAR), '40px')
  assert.equal(props.has('--mnav-kb-lift'), false)
})
