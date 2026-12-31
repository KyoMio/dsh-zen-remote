import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { isOfficialGatewayHost as managerIsOfficialGatewayHost } from '../lib/hosted-pwa/manager.js'
import { isOfficialGatewayHost as inviteIsOfficialGatewayHost } from '../src/peer/invite.ts'
import {
  DESKTOP_ONBOARDING_DISMISS_STORAGE_KEY,
  DESKTOP_ONBOARDING_SNOOZE_SESSION_KEY,
  OFFICIAL_MIGRATION_SNOOZE_SESSION_KEY,
  OPEN_WIZARD_EVENT,
  consumePendingOpenWizardFocus,
  deriveDesktopOnboardingState,
} from '../src/client-data/desktop-onboarding.ts'
import {
  derivePeerStatusView,
  deriveRelayQuotaWarning,
} from '../src/client-data/settings-form.ts'
import { en, zh } from '../src/client/locales.ts'

test('isOfficialGatewayHost matches console/app/gateway apex and relay hosts across URI schemes and rejects non-official domains', () => {
  const consoleOrigin = 'https://console.example.com'
  for (const fn of [managerIsOfficialGatewayHost, inviteIsOfficialGatewayHost]) {
    assert.equal(fn('console.example.com', consoleOrigin), true)
    assert.equal(fn('CONSOLE.EXAMPLE.COM.', consoleOrigin), true)
    assert.equal(fn('example.com', consoleOrigin), true)
    assert.equal(fn('relay.example.com', consoleOrigin), true)
    assert.equal(fn('https://console.example.com:443/signin', consoleOrigin), true)
    assert.equal(fn('http://relay.example.com:8080/health', consoleOrigin), true)
    assert.equal(fn('console.example.com:19393', consoleOrigin), true)
    assert.equal(fn('zr-net://console.example.com/0123456789abcdef#secretkey', consoleOrigin), true)
    assert.equal(fn('zr-nets://relay.example.com/0123456789abcdef', consoleOrigin), true)
    assert.equal(fn('zr-net+insecure://example.com:19393/0123456789abcdef', consoleOrigin), true)
    assert.equal(fn('zr-net://relay.example.com', consoleOrigin), true)

    assert.equal(fn('sub.example.com', consoleOrigin), false)
    assert.equal(fn('evil-console.example.com', consoleOrigin), false)
    assert.equal(fn('console.example.com.evil.org', consoleOrigin), false)
    assert.equal(fn('192.168.1.10:19393', consoleOrigin), false)
    assert.equal(fn('gw.selfhosted.org', consoleOrigin), false)
    assert.equal(fn('ftp://console.example.com', consoleOrigin), false)
    assert.equal(fn('', consoleOrigin), false)
    assert.equal(fn(null, consoleOrigin), false)
    assert.equal(fn(undefined, consoleOrigin), false)
    assert.equal(fn('console.example.com', ''), false)
    assert.equal(fn('console.example.com', null), false)

    assert.equal(fn('example.org', 'https://app.example.org'), true)
    assert.equal(fn('relay.example.org', 'https://app.example.org'), true)
    assert.equal(fn('example.net', 'https://gateway.example.net'), true)
    assert.equal(fn('relay.example.net', 'https://gateway.example.net'), true)
    assert.equal(fn('pairing.example.com', 'https://pairing.example.com'), true)
    assert.equal(fn('relay.example.com', 'https://pairing.example.com'), false)
    assert.equal(fn('example.com', 'https://pairing.example.com'), false)
  }
})

test('deriveDesktopOnboardingState handles first-run, dismiss/snooze, and non-disruptive official invite migration', () => {
  const base = {
    viaGateway: false,
    isDesktopViewport: true,
    loaded: true,
    role: 'host',
    ingressMode: 'off',
    authorizedDevicesCount: 0,
    clientPaired: false,
    peerView: undefined,
    firstRunDismissed: false,
    firstRunSnoozed: false,
    migrationSnoozed: false,
  }

  assert.deepEqual(deriveDesktopOnboardingState(base), { kind: 'first_run_unconfigured' })
  assert.deepEqual(deriveDesktopOnboardingState({ ...base, viaGateway: true }), { kind: 'hidden' })
  assert.deepEqual(deriveDesktopOnboardingState({ ...base, isDesktopViewport: false }), { kind: 'hidden' })
  assert.deepEqual(deriveDesktopOnboardingState({ ...base, loaded: false }), { kind: 'hidden' })
  assert.deepEqual(deriveDesktopOnboardingState({ ...base, authorizedDevicesCount: 1 }), { kind: 'hidden' })
  assert.deepEqual(deriveDesktopOnboardingState({ ...base, ingressMode: 'caddy' }), { kind: 'hidden' })
  assert.deepEqual(deriveDesktopOnboardingState({ ...base, clientPaired: true }), { kind: 'hidden' })
  assert.deepEqual(deriveDesktopOnboardingState({ ...base, role: 'client' }), { kind: 'hidden' })
  assert.deepEqual(deriveDesktopOnboardingState({ ...base, firstRunDismissed: true }), { kind: 'hidden' })
  assert.deepEqual(deriveDesktopOnboardingState({ ...base, firstRunSnoozed: true }), { kind: 'hidden' })

  assert.deepEqual(
    deriveDesktopOnboardingState({
      ...base,
      role: 'peer',
      firstRunDismissed: true,
      firstRunSnoozed: true,
      peerView: {
        configured: true,
        gatewayOrigin: 'https://relay.example.com',
        joinedOfficialViaInvite: true,
      },
    }),
    { kind: 'official_invite_migration', gatewayHost: 'relay.example.com' },
  )

  assert.deepEqual(
    deriveDesktopOnboardingState({
      ...base,
      role: 'peer',
      migrationSnoozed: true,
      peerView: {
        configured: true,
        gatewayOrigin: 'https://relay.example.com',
        joinedOfficialViaInvite: true,
      },
    }),
    { kind: 'hidden' },
  )

  assert.deepEqual(
    deriveDesktopOnboardingState({
      ...base,
      role: 'peer',
      peerView: {
        configured: true,
        gatewayOrigin: 'https://console.example.com',
        joinedOfficialViaInvite: false,
      },
    }),
    { kind: 'hidden' },
  )
  const quotaWarning = deriveRelayQuotaWarning({
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  }, false, ['https://gw.example.com'])
  assert.deepEqual(
    deriveDesktopOnboardingState({ ...base, role: 'peer', quotaWarning }),
    { kind: 'relay_quota', warning: quotaWarning },
  )
  assert.equal(
    deriveRelayQuotaWarning({ level: 'ok', pct: 0, usedBytes: 0, baseQuotaBytes: 1, packRemainingBytes: 0, softThrottled: false, hardStopped: false }, false),
    null,
  )
  assert.equal(derivePeerStatusView({}).relayQuotaState, undefined)
})

function mountPillHarness(opts) {
  const states = {}
  const refs = {}
  const effects = []
  const cleanups = []
  const memos = []
  const callbacks = []
  let hookIdx = 0
  let dirty = false
  const depsChanged = (prev, next) => {
    if (prev === undefined || next === undefined) return true
    if (prev.length !== next.length) return true
    return next.some((v, i) => !Object.is(v, prev[i]))
  }

  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const savedFetch = globalThis.fetch
  const savedCustomEvent = globalThis.CustomEvent

  const dispatched = []
  const localMap = opts.localStorageMap ?? new Map()
  const sessionMap = opts.sessionStorageMap ?? new Map()
  const storageOf = (m) => ({
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => { m.set(k, v) },
  })

  globalThis.fetch = opts.fetchFn
  globalThis.CustomEvent = class FakeCustomEvent {
    constructor(type, init) {
      this.type = type
      this.detail = init?.detail
    }
  }

  globalThis.document = opts.documentMock ?? {
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  globalThis.window = {
    ...(opts.viaGateway ? { __DSH_PWA__: { viaGateway: true } } : {}),
    location: opts.viaGateway ? { origin: 'https://pwa.example.com', href: 'https://pwa.example.com/', search: '' } : { origin: 'http://127.0.0.1:3080', href: 'http://127.0.0.1:3080/', search: '' },
    innerWidth: opts.isDesktop === false ? 375 : 1440,
    innerHeight: 900,
    matchMedia: () => ({
      matches: opts.isDesktop !== false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    localStorage: storageOf(localMap),
    sessionStorage: storageOf(sessionMap),
    ...(opts.setInterval ? { setInterval: opts.setInterval } : {}),
    ...(opts.clearInterval ? { clearInterval: opts.clearInterval } : {}),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: (ev) => {
      dispatched.push(ev)
      return true
    },
  }

  const stubs = {
    react: {
      useState(init) {
        const i = hookIdx++
        if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
        const setState = (next) => {
          const val = typeof next === 'function' ? next(states[i]) : next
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
        return callbacks[i]?.fn
      },
      useMemo(fn, deps) {
        const i = hookIdx++
        const prev = memos[i]
        if (prev === undefined || depsChanged(prev.deps, deps)) memos[i] = { value: fn(), deps }
        return memos[i]?.value
      },
      useEffect(fn, deps) {
        const i = hookIdx++
        const prev = effects[i]
        const shouldRun = prev === undefined || depsChanged(prev.deps, deps)
        effects[i] = { fn, deps, shouldRun }
      },
    },
    'react/jsx-runtime': {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: Symbol('Fragment'),
    },
  }

  const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const patched = bundle.replace(
    '__modules["client/index.js"](__localRequire, module, module.exports);',
    'return __localRequire("./client/DesktopOnboardingPill.js");',
  )
  let mod = { DesktopOnboardingPill: () => null }
  globalThis.window.__ModuleLoader__ = {
    load(reg) {
      mod = reg.factory((id) => stubs[id] ?? {})
    },
  }
  new Function('window', patched)(globalThis.window)

  const translator = (key, params) => {
    let text = en[key] ?? String(key)
    if (params) {
      for (const [k, v] of Object.entries(params)) text = text.replace(`{${k}}`, v)
    }
    return text
  }

  let tree = null
  const renderCycle = () => {
    hookIdx = 0
    dirty = false
    tree = mod.DesktopOnboardingPill({ t: translator, openPluginsPanel: opts.openPluginsPanel })
    for (let i = 0; i < effects.length; i++) {
      const eff = effects[i]
      if (eff?.shouldRun) {
        eff.shouldRun = false
        const prevCleanup = cleanups[i]
        if (typeof prevCleanup === 'function') prevCleanup()
        cleanups[i] = eff.fn()
      }
    }
  }
  const settle = async () => {
    for (let tick = 0; tick < 12; tick++) {
      renderCycle()
      await new Promise((r) => setTimeout(r, 10))
      if (!dirty) break
    }
    renderCycle()
  }

  const collect = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const c of node) collect(c, pred, out)
      return out
    }
    if (pred(node)) out.push(node)
    if (node.props?.children !== undefined) collect(node.props.children, pred, out)
    return out
  }

  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (node && typeof node === 'object') {
      if (node.props?.children !== undefined) return textOf(node.props.children)
    }
    return ''
  }

  const dispose = () => {
    for (const c of cleanups) {
      if (typeof c === 'function') c()
    }
    globalThis.window = savedWindow
    globalThis.document = savedDocument
    globalThis.fetch = savedFetch
    globalThis.CustomEvent = savedCustomEvent
  }

  return {
    getTree: () => tree,
    settle,
    collect,
    textOf,
    dispatched,
    localMap,
    sessionMap,
    dispose,
  }
}

test('DesktopOnboardingPill renders zero DOM on narrow viewports or configured state, and drives setup/migration popovers', async () => {
  consumePendingOpenWizardFocus()

  const narrowHarness = mountPillHarness({
    isDesktop: false,
    fetchFn: async () => new Response(JSON.stringify({ ok: true, config: { values: { role: 'host', ingressMode: 'off' } }, gateway: { devices: [] } }), { status: 200 }),
    openPluginsPanel: () => {},
  })
  try {
    await narrowHarness.settle()
    assert.equal(narrowHarness.getTree(), null)
  } finally {
    narrowHarness.dispose()
  }

  let openedPanels = 0
  const localMap = new Map()
  const sessionMap = new Map()
  const firstRunHarness = mountPillHarness({
    isDesktop: true,
    localStorageMap: localMap,
    sessionStorageMap: sessionMap,
    fetchFn: async (url) => {
      const u = String(url)
      if (u.endsWith('/admin/status')) {
        return new Response(JSON.stringify({ ok: true, config: { values: { role: 'host', ingressMode: 'off' } }, gateway: { devices: [] } }), { status: 200 })
      }
      return new Response(JSON.stringify({ state: 'unpaired', servers: [] }), { status: 200 })
    },
    openPluginsPanel: () => { openedPanels += 1 },
  })
  try {
    await firstRunHarness.settle()
    const pills = firstRunHarness.collect(firstRunHarness.getTree(), (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))
    assert.equal(pills.length, 1)
    assert.equal(firstRunHarness.textOf(pills[0]), en['onboarding.pill.setup'])

    pills[0].props.onClick()
    await firstRunHarness.settle()

    const dialogs = firstRunHarness.collect(firstRunHarness.getTree(), (n) => n.props?.role === 'dialog')
    assert.equal(dialogs.length, 1)
    const dialogText = firstRunHarness.textOf(dialogs[0])
    assert.match(dialogText, /Set up in one minute and scan with your phone to connect\./)
    for (const dict of [zh, en]) {
      assert.equal(dict['onboarding.popover.setupBody'].includes('{host}'), false)
      assert.equal(dict['onboarding.popover.migrationBody'].includes('{host}'), false)
    }
    const buttons = firstRunHarness.collect(dialogs[0], (n) => n.type === 'button')
    const goSetupBtn = buttons.find((b) => firstRunHarness.textOf(b) === en['onboarding.popover.setupAction'])
    const laterBtn = buttons.find((b) => firstRunHarness.textOf(b) === en['onboarding.popover.later'])
    const dismissBtn = buttons.find((b) => firstRunHarness.textOf(b) === en['onboarding.popover.dismiss'])
    assert.ok(goSetupBtn && laterBtn && dismissBtn)

    goSetupBtn.props.onClick()
    await firstRunHarness.settle()
    assert.equal(openedPanels, 1)
    assert.ok(firstRunHarness.dispatched.some((e) => e.type === OPEN_WIZARD_EVENT))

    pills[0].props.onClick()
    await firstRunHarness.settle()
    const dismissBtn2 = firstRunHarness.collect(firstRunHarness.getTree(), (n) => n.type === 'button' && firstRunHarness.textOf(n) === en['onboarding.popover.dismiss'])[0]
    dismissBtn2.props.onClick()
    await firstRunHarness.settle()
    assert.equal(localMap.get(DESKTOP_ONBOARDING_DISMISS_STORAGE_KEY), '1')
    assert.equal(firstRunHarness.getTree(), null)
  } finally {
    firstRunHarness.dispose()
  }

  localMap.set(DESKTOP_ONBOARDING_DISMISS_STORAGE_KEY, '1')
  sessionMap.set(DESKTOP_ONBOARDING_SNOOZE_SESSION_KEY, '1')
  let migrationPanelOpens = 0
  const migHarness = mountPillHarness({
    isDesktop: true,
    localStorageMap: localMap,
    sessionStorageMap: sessionMap,
    fetchFn: async (url) => {
      const u = String(url)
      if (u.endsWith('/admin/status')) {
        return new Response(JSON.stringify({ ok: true, config: { values: { role: 'peer', ingressMode: 'off' } }, gateway: { devices: [] } }), { status: 200 })
      }
      if (u.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: '0123456789abcdef',
          gatewayOrigin: 'https://relay.example.com',
          joinedOfficialViaInvite: true,
          peers: [],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ state: 'unpaired', servers: [] }), { status: 200 })
    },
    openPluginsPanel: () => { migrationPanelOpens += 1 },
  })
  try {
    await migHarness.settle()
    const pill = migHarness.collect(migHarness.getTree(), (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    assert.ok(pill, 'official_invite_migration pill remains visible even when first_run is dismissed/snoozed')
    assert.equal(migHarness.textOf(pill), en['onboarding.pill.migration'])

    pill.props.onClick()
    await migHarness.settle()
    const migDialogs = migHarness.collect(migHarness.getTree(), (n) => n.props?.role === 'dialog')
    assert.equal(migDialogs.length, 1)
    assert.match(migHarness.textOf(migDialogs[0]), /You are not signed in yet, so some plugin features are unavailable\. Switch as soon as possible\./)
    const migAction = migHarness.collect(migHarness.getTree(), (n) => n.type === 'button' && migHarness.textOf(n) === en['onboarding.popover.migrationAction'])[0]
    assert.ok(migAction)
    migAction.props.onClick()
    await migHarness.settle()
    assert.equal(migrationPanelOpens, 1)
    assert.ok(migHarness.dispatched.some((e) => e.type === OPEN_WIZARD_EVENT && e.detail?.focus === 'official_oauth'))

    pill.props.onClick()
    await migHarness.settle()
    const migLater = migHarness.collect(migHarness.getTree(), (n) => n.type === 'button' && migHarness.textOf(n) === en['onboarding.popover.migrationLater'])[0]
    migLater.props.onClick()
    await migHarness.settle()
    assert.equal(sessionMap.get(OFFICIAL_MIGRATION_SNOOZE_SESSION_KEY), '1')
    assert.equal(migHarness.getTree(), null)
  } finally {
    migHarness.dispose()
  }

  let slotDecoyClicked = 0
  let switchClicked = 0
  let cardClicked = 0
  let listMountedAt = 0
  const pillSource = readFileSync(new URL('../src/client/DesktopOnboardingPill.tsx', import.meta.url), 'utf8')
  assert.ok(!pillSource.includes('[data-plugin="dsh-zen-remote"]'), 'must not select generic [data-plugin="dsh-zen-remote"] slot wrappers or <style> tags')
  const sidebarDecoyBtn = {
    tagName: 'BUTTON',
    textContent: 'dsh-zen-remote',
    closest: (sel) => (sel.includes('[data-zen-remote]') ? { tagName: 'DIV' } : null),
    getAttribute: () => null,
    click: () => { slotDecoyClicked += 1 },
  }
  const cardElement = {
    tagName: 'LI',
    closest: () => null,
    matches: () => false,
    querySelector: (selector) => {
      assert.ok(selector.includes('not([role="switch"])'), `expected non-switch trigger selector, got: ${selector}`)
      return {
        closest: () => null,
        click: () => { cardClicked += 1 },
      }
    },
    click: () => { switchClicked += 1 },
  }
  const delayedHarness = mountPillHarness({
    isDesktop: true,
    documentMock: {
      querySelector: () => null,
      querySelectorAll: (selector) => {
        if (selector.includes('data-plugin-package="dsh-zen-remote"')) {
          return listMountedAt > 0 && Date.now() >= listMountedAt ? [cardElement] : []
        }
        return [sidebarDecoyBtn]
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    fetchFn: async (url) => {
      const u = String(url)
      if (u.endsWith('/admin/status')) {
        return new Response(JSON.stringify({ ok: true, config: { values: { role: 'host', ingressMode: 'off' } }, gateway: { devices: [] } }), { status: 200 })
      }
      return new Response(JSON.stringify({ state: 'unpaired', servers: [] }), { status: 200 })
    },
    openPluginsPanel: () => {
      listMountedAt = Date.now() + 750
    },
  })
  try {
    await delayedHarness.settle()
    const pill = delayedHarness.collect(delayedHarness.getTree(), (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    assert.ok(pill)
    pill.props.onClick()
    await delayedHarness.settle()
    const cta = delayedHarness.collect(delayedHarness.getTree(), (n) => n.type === 'button' && delayedHarness.textOf(n) === en['onboarding.popover.setupAction'])[0]
    assert.ok(cta)
    cta.props.onClick()
    await new Promise((r) => setTimeout(r, 1100))
    assert.equal(slotDecoyClicked, 0, 'must never click own slot/sidebar decoy button')
    assert.equal(cardClicked, 1, 'must click plugin card title trigger even after >600ms async Plugins list render')
    assert.equal(switchClicked, 0, 'must never trigger enable switch')
  } finally {
    delayedHarness.dispose()
  }

  // A-P2-4: top-level ingressMode !== 'off' hides first-run pill and host role never polls CLIENT_STATUS_ROUTE
  const fetchedRoutes = []
  const configuredHostHarness = mountPillHarness({
    isDesktop: true,
    fetchFn: async (url) => {
      fetchedRoutes.push(String(url))
      return new Response(JSON.stringify({
        ok: true,
        ingressMode: 'caddy',
        config: { values: { role: 'host' } },
        gateway: { devices: [] },
      }), { status: 200 })
    },
    openPluginsPanel: () => {},
  })
  try {
    await configuredHostHarness.settle()
    assert.equal(configuredHostHarness.getTree(), null, 'configured ingress host must stay hidden even with 0 devices')
    assert.equal(
      fetchedRoutes.some((u) => u.endsWith('/client/status')),
      false,
      'host role must not poll /_dsh/zen-remote/client/status',
    )
  } finally {
    configuredHostHarness.dispose()
  }

  // A-P2-5: README/article anchor link mentioning "Zen Remote" is ignored while async plugin card still opens
  let readmeLinkClicked = 0
  let asyncCardClicked = 0
  let cardAppearAt = 0
  const readmeLinkDecoy = {
    tagName: 'A',
    textContent: 'Zen Remote docs',
    closest: () => null,
    hasAttribute: (attr) => attr === 'href',
    getAttribute: () => null,
    click: () => { readmeLinkClicked += 1 },
  }
  const realCardTrigger = {
    closest: () => null,
    click: () => { asyncCardClicked += 1 },
  }
  const realCard = {
    tagName: 'LI',
    closest: () => null,
    matches: () => false,
    querySelector: () => realCardTrigger,
  }
  const linkGuardHarness = mountPillHarness({
    isDesktop: true,
    documentMock: {
      querySelector: () => null,
      querySelectorAll: (selector) => {
        if (selector.includes('data-plugin-package="dsh-zen-remote"')) {
          return cardAppearAt > 0 && Date.now() >= cardAppearAt ? [realCard] : []
        }
        return [readmeLinkDecoy]
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    fetchFn: async () => new Response(JSON.stringify({
      ok: true,
      ingressMode: 'off',
      config: { values: { role: 'host' } },
      gateway: { devices: [] },
    }), { status: 200 }),
    openPluginsPanel: () => {
      cardAppearAt = Date.now() + 200
    },
  })
  try {
    await linkGuardHarness.settle()
    const pill = linkGuardHarness.collect(linkGuardHarness.getTree(), (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    assert.ok(pill)
    pill.props.onClick()
    await linkGuardHarness.settle()
    const cta = linkGuardHarness.collect(linkGuardHarness.getTree(), (n) => n.type === 'button' && linkGuardHarness.textOf(n) === en['onboarding.popover.setupAction'])[0]
    assert.ok(cta)
    cta.props.onClick()
    await new Promise((r) => setTimeout(r, 450))
    assert.equal(readmeLinkClicked, 0, 'must never click README/content anchor links matching Zen Remote')
    assert.equal(asyncCardClicked, 1, 'must continue retrying and click plugin card once mounted')
  } finally {
    linkGuardHarness.dispose()
  }

  // B-P2-1: fallback trigger matching skips non-exact labels inside main and out-of-scope exact labels
  let docsBtnClicked = 0
  let searchBtnClicked = 0
  let outOfScopeClicked = 0
  let exactMainClicked = 0
  const docsBtn = {
    tagName: 'BUTTON',
    textContent: 'Zen Remote documentation',
    closest: (sel) => (sel.includes('main') ? {} : null),
    getAttribute: () => null,
    hasAttribute: () => false,
    click: () => { docsBtnClicked += 1 },
  }
  const searchBtn = {
    tagName: 'BUTTON',
    textContent: 'Search for dsh-zen-remote',
    closest: (sel) => (sel.includes('main') ? {} : null),
    getAttribute: () => null,
    hasAttribute: () => false,
    click: () => { searchBtnClicked += 1 },
  }
  const outOfScopeExactBtn = {
    tagName: 'BUTTON',
    textContent: 'dsh-zen-remote',
    closest: () => null,
    getAttribute: () => null,
    hasAttribute: () => false,
    click: () => { outOfScopeClicked += 1 },
  }
  const exactMainBtn = {
    tagName: 'BUTTON',
    textContent: 'dsh-zen-remote',
    closest: (sel) => (sel.includes('main') ? {} : null),
    getAttribute: (attr) => (attr === 'aria-label' ? '查看 dsh-zen-remote' : null),
    hasAttribute: () => false,
    click: () => { exactMainClicked += 1 },
  }
  const scopeGuardHarness = mountPillHarness({
    isDesktop: true,
    documentMock: {
      querySelector: () => null,
      querySelectorAll: (selector) => {
        if (selector.includes('data-plugin-package="dsh-zen-remote"')) return []
        return [docsBtn, searchBtn, outOfScopeExactBtn, exactMainBtn]
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    fetchFn: async () => new Response(JSON.stringify({
      ok: true,
      ingressMode: 'off',
      config: { values: { role: 'host' } },
      gateway: { devices: [] },
    }), { status: 200 }),
    openPluginsPanel: () => {},
  })
  try {
    await scopeGuardHarness.settle()
    const pill = scopeGuardHarness.collect(scopeGuardHarness.getTree(), (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    pill.props.onClick()
    await scopeGuardHarness.settle()
    const cta = scopeGuardHarness.collect(scopeGuardHarness.getTree(), (n) => n.type === 'button' && scopeGuardHarness.textOf(n) === en['onboarding.popover.setupAction'])[0]
    cta.props.onClick()
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(docsBtnClicked, 0, 'must never click generic substring button like documentation')
    assert.equal(searchBtnClicked, 0, 'must never click search button substring matching dsh-zen-remote')
    assert.equal(outOfScopeClicked, 0, 'must never click fallback buttons outside plugins/main container')
    assert.equal(exactMainClicked, 1, 'must click exact scoped plugin detail button')
  } finally {
    scopeGuardHarness.dispose()
  }
})

test('DesktopOnboardingPill renders compat_soft (snoozable) and compat_hard (non-snoozable) across host, client, peer, and viaGateway', async () => {
  let pluginOpens = 0
  const softLocal = new Map()
  const softSession = new Map()
  const softHostHarness = mountPillHarness({
    isDesktop: true,
    localStorageMap: softLocal,
    sessionStorageMap: softSession,
    fetchFn: async () => new Response(JSON.stringify({
      ok: true,
      ingressMode: 'caddy',
      dshVersion: '0.2.3',
      localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.0', adapted: true }],
      config: { values: { role: 'host' } },
      gateway: { devices: [] },
    }), { status: 200 }),
    openPluginsPanel: () => { pluginOpens += 1 },
  })
  try {
    await softHostHarness.settle()
    const wrap = softHostHarness.getTree()
    assert.equal(wrap.props['data-kind'], 'compat_soft')
    const pill = softHostHarness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    assert.ok(pill)
    pill.props.onClick()
    await softHostHarness.settle()

    const dialog = softHostHarness.collect(softHostHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    assert.ok(dialog)
    const buttons = softHostHarness.collect(dialog, (n) => n.type === 'button')
    const openPluginsBtn = buttons.find((b) => softHostHarness.textOf(b) === en['compat.action.openPlugins'])
    const snoozeSessionBtn = buttons.find((b) => softHostHarness.textOf(b) === en['compat.action.snoozeSession'])
    const snooze7dBtn = buttons.find((b) => softHostHarness.textOf(b) === en['compat.action.snooze7d'])
    assert.ok(openPluginsBtn && snoozeSessionBtn && snooze7dBtn)

    openPluginsBtn.props.onClick()
    await softHostHarness.settle()
    assert.equal(pluginOpens, 1)

    pill.props.onClick()
    await softHostHarness.settle()
    const snoozeBtn = softHostHarness.collect(softHostHarness.getTree(), (n) => n.type === 'button' && softHostHarness.textOf(n) === en['compat.action.snooze7d'])[0]
    snoozeBtn.props.onClick()
    await softHostHarness.settle()
    assert.equal(softHostHarness.getTree(), null, '7-day snooze hides soft compat pill')
    assert.equal([...softLocal.keys()].some((k) => k.startsWith('zr-compat-warn-7d:')), true)
  } finally {
    softHostHarness.dispose()
  }

  consumePendingOpenWizardFocus()
  let diagPanelOpens = 0
  let diagCardClicks = 0
  const diagCardTrigger = {
    closest: () => null,
    click: () => { diagCardClicks += 1 },
  }
  const diagCardElement = {
    tagName: 'LI',
    closest: () => null,
    matches: () => false,
    querySelector: () => diagCardTrigger,
  }
  const hardClientHarness = mountPillHarness({
    isDesktop: true,
    documentMock: {
      querySelector: () => null,
      querySelectorAll: (selector) => (
        selector.includes('data-plugin-package="dsh-zen-remote"') ? [diagCardElement] : []
      ),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    fetchFn: async (url) => {
      const u = String(url)
      if (u.endsWith('/admin/status')) return new Response('not found', { status: 404 })
      if (u.endsWith('/client/status')) {
        return new Response(JSON.stringify({
          state: 'connected',
          localDshVersion: '0.3.0',
          servers: [{
            entryId: 'e1',
            serverId: 'aaaa1111',
            serverUrl: 'http://192.168.1.10:3088',
            serverName: 'Studio',
            displayName: 'Studio',
            state: 'online',
            dshVersion: '0.2.0',
            pluginBridge: [],
          }],
        }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    },
    openPluginsPanel: () => { diagPanelOpens += 1 },
  })
  try {
    await hardClientHarness.settle()
    const wrap = hardClientHarness.getTree()
    assert.equal(wrap.props['data-kind'], 'compat_hard')
    const pill = hardClientHarness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    pill.props.onClick()
    await hardClientHarness.settle()

    const dialog = hardClientHarness.collect(hardClientHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    assert.ok(dialog)
    const dialogButtons = hardClientHarness.collect(dialog, (n) => n.type === 'button')
    const labels = dialogButtons.map((b) => hardClientHarness.textOf(b))
    assert.equal(labels.includes(en['compat.action.openDiagnostics']), true)
    assert.equal(labels.includes(en['compat.action.snoozeSession']), false, 'hard block must never offer session dismiss')
    assert.equal(labels.includes(en['compat.action.snooze7d']), false, 'hard block must never offer 7-day snooze')

    const openDiagBtn = dialogButtons.find((b) => hardClientHarness.textOf(b) === en['compat.action.openDiagnostics'])
    assert.ok(openDiagBtn)
    openDiagBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(diagPanelOpens, 1, 'Open Diagnostics must open the Plugins panel')
    assert.equal(diagCardClicks, 1, 'Open Diagnostics must navigate to dsh-zen-remote plugin detail')
    assert.equal(
      hardClientHarness.dispatched.filter((e) => e.type === OPEN_WIZARD_EVENT).length,
      0,
      'Open Diagnostics must not dispatch OPEN_WIZARD_EVENT',
    )
    assert.equal(
      consumePendingOpenWizardFocus(),
      null,
      'Open Diagnostics must not arm pendingOpenWizardFocus',
    )
  } finally {
    hardClientHarness.dispose()
  }

  const healthyViaHarness = mountPillHarness({
    isDesktop: true,
    viaGateway: true,
    fetchFn: async (url) => {
      assert.equal(String(url).endsWith('/client/remote-status'), true, 'viaGateway must fetch remote-status only')
      return new Response(JSON.stringify({
        state: 'online',
        closed: {},
        bridgedPlugins: [],
        localDshVersion: '0.3.0',
        localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.35.0' }],
        servers: {},
      }), { status: 200 })
    },
    openPluginsPanel: () => {},
  })
  try {
    await healthyViaHarness.settle()
    assert.equal(healthyViaHarness.getTree(), null, 'healthy viaGateway desktop stays hidden')
  } finally {
    healthyViaHarness.dispose()
  }

  let viaPluginOpens = 0
  const hardViaHarness = mountPillHarness({
    isDesktop: true,
    viaGateway: true,
    fetchFn: async () => new Response(JSON.stringify({
      state: 'online',
      closed: {},
      bridgedPlugins: [],
      localDshVersion: '0.2.0',
      localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.24.0' }],
      servers: {},
    }), { status: 200 }),
    openPluginsPanel: () => { viaPluginOpens += 1 },
  })
  try {
    await hardViaHarness.settle()
    const wrap = hardViaHarness.getTree()
    assert.equal(wrap.props['data-kind'], 'compat_hard')
    const pill = hardViaHarness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    pill.props.onClick()
    await hardViaHarness.settle()
    const dialog = hardViaHarness.collect(hardViaHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    const buttons = hardViaHarness.collect(dialog, (n) => n.type === 'button')
    const labels = buttons.map((b) => hardViaHarness.textOf(b))
    assert.equal(labels.includes(en['compat.action.openPlugins']), true)
    assert.equal(labels.includes(en['compat.action.openDiagnostics']), false, 'viaGateway must never show local-only openWizard')
    const openBtn = buttons.find((b) => hardViaHarness.textOf(b) === en['compat.action.openPlugins'])
    openBtn.props.onClick()
    await hardViaHarness.settle()
    assert.equal(viaPluginOpens, 1)
  } finally {
    hardViaHarness.dispose()
  }

  const peerFetched = []
  const peerDriftHarness = mountPillHarness({
    isDesktop: true,
    fetchFn: async (url) => {
      const u = String(url)
      peerFetched.push(u)
      if (u.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          dshVersion: '0.3.0',
          config: { values: { role: 'peer', ingressMode: 'off' } },
          gateway: { devices: [] },
        }), { status: 200 })
      }
      if (u.endsWith('/client/status')) {
        return new Response(JSON.stringify({
          state: 'connected',
          servers: [{
            entryId: 'peer-1',
            serverId: 'bbbb2222',
            serverUrl: 'https://peer.example.com',
            serverName: 'PeerBox',
            displayName: 'PeerBox',
            state: 'online',
            dshVersion: '0.3.0',
            pluginBridge: [{
              plugin: 'dsh-better-sidebar',
              bridged: true,
              localVersion: '0.34.0',
              serverVersion: '0.35.1',
              compatibility: 'backend-identical',
            }],
          }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ configured: true, gatewayState: 'authorized', peers: [] }), { status: 200 })
    },
    openPluginsPanel: () => {},
  })
  try {
    await peerDriftHarness.settle()
    assert.equal(peerFetched.some((u) => u.endsWith('/client/status')), true, 'peer role must fetch /client/status for bridge compat')
    const wrap = peerDriftHarness.getTree()
    assert.equal(wrap.props['data-kind'], 'compat_soft')
  } finally {
    peerDriftHarness.dispose()
  }
})

test('DesktopOnboardingPill keeps visibility-aware polling active while hidden and surfaces late remote conflicts without focus', async () => {
  const intervals = new Map()
  let nextIntervalId = 1
  let remoteOnlineConflict = false

  const harness = mountPillHarness({
    isDesktop: true,
    setInterval: (fn, ms) => {
      const id = nextIntervalId++
      intervals.set(id, { fn, ms })
      return id
    },
    clearInterval: (id) => {
      intervals.delete(id)
    },
    fetchFn: async (url) => {
      const u = String(url)
      if (u.endsWith('/admin/status')) return new Response('not found', { status: 404 })
      if (u.endsWith('/client/status')) {
        return new Response(JSON.stringify({
          state: 'connected',
          localDshVersion: '0.3.0',
          servers: [{
            entryId: 'e1',
            serverId: 'aaaa1111',
            serverUrl: 'http://192.168.1.10:3088',
            serverName: 'Studio',
            displayName: 'Studio',
            state: remoteOnlineConflict ? 'online' : 'offline',
            dshVersion: remoteOnlineConflict ? '0.2.0' : '0.3.0',
            pluginBridge: [],
          }],
        }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    },
    openPluginsPanel: () => {},
  })
  try {
    await harness.settle()
    assert.equal(harness.getTree(), null, 'offline healthy remote initially renders hidden')
    assert.equal(intervals.size, 1, 'visibility-aware polling must stay scheduled while pill is hidden')
    assert.equal([...intervals.values()][0].ms, 30_000, 'hidden state polls at the 30s background cadence')

    remoteOnlineConflict = true
    for (const entry of [...intervals.values()]) entry.fn()
    await harness.settle()

    const wrap = harness.getTree()
    assert.ok(wrap, 'late remote conflict must surface without dispatching focus')
    assert.equal(wrap.props['data-kind'], 'compat_hard')
    assert.equal(intervals.size, 1)
    assert.equal([...intervals.values()][0].ms, 15_000, 'visible compat_hard pill resumes the 15s polling cadence')
  } finally {
    harness.dispose()
  }
})

test('DesktopOnboardingPill mixed hard+soft state allows independently snoozing soft warnings while keeping hard warnings open', async () => {
  const localMap = new Map()
  const sessionMap = new Map()
  const harness = mountPillHarness({
    isDesktop: true,
    localStorageMap: localMap,
    sessionStorageMap: sessionMap,
    fetchFn: async (url) => {
      const u = String(url)
      if (u.endsWith('/admin/status')) return new Response('not found', { status: 404 })
      if (u.endsWith('/client/status')) {
        return new Response(JSON.stringify({
          state: 'connected',
          localDshVersion: '0.2.3',
          servers: [{
            entryId: 'e1',
            serverId: 'aaaa1111',
            serverUrl: 'http://192.168.1.10:3088',
            serverName: 'Studio',
            displayName: 'Studio',
            state: 'online',
            dshVersion: '0.2.0',
            pluginBridge: [],
          }],
        }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    },
    openPluginsPanel: () => {},
  })
  try {
    await harness.settle()
    assert.equal(harness.getTree().props['data-kind'], 'compat_hard')
    const pill = harness.collect(harness.getTree(), (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    pill.props.onClick()
    await harness.settle()

    const dialog = harness.collect(harness.getTree(), (n) => n.props?.role === 'dialog')[0]
    assert.ok(dialog)
    const itemsBefore = harness.collect(dialog, (n) => n.props?.className === 'zr-compat-item')
    assert.equal(itemsBefore.length, 2)
    assert.equal(itemsBefore.filter((n) => n.props['data-severity'] === 'hard').length, 1)
    assert.equal(itemsBefore.filter((n) => n.props['data-severity'] === 'soft').length, 1)

    const buttonsBefore = harness.collect(dialog, (n) => n.type === 'button')
    const snoozeSessionBtn = buttonsBefore.find((b) => harness.textOf(b) === en['compat.action.snoozeSession'])
    const snooze7dBtn = buttonsBefore.find((b) => harness.textOf(b) === en['compat.action.snooze7d'])
    assert.ok(snoozeSessionBtn && snooze7dBtn, 'mixed hard+soft popover must offer soft snooze buttons')

    snooze7dBtn.props.onClick()
    await harness.settle()

    assert.equal(harness.getTree().props['data-kind'], 'compat_hard', 'hard warning stays active after snoozing soft warnings')
    const dialogAfter = harness.collect(harness.getTree(), (n) => n.props?.role === 'dialog')[0]
    assert.ok(dialogAfter, 'mixed hard+soft popover stays open after snoozing soft warnings')
    const itemsAfter = harness.collect(dialogAfter, (n) => n.props?.className === 'zr-compat-item')
    assert.equal(itemsAfter.length, 1)
    assert.equal(itemsAfter[0].props['data-severity'], 'hard')

    const labelsAfter = harness.collect(dialogAfter, (n) => n.type === 'button').map((b) => harness.textOf(b))
    assert.equal(labelsAfter.includes(en['compat.action.snoozeSession']), false, 'snooze buttons disappear once 0 soft warnings remain')
    assert.equal(labelsAfter.includes(en['compat.action.snooze7d']), false)
    assert.equal([...localMap.keys()].filter((k) => k.startsWith('zr-compat-warn-7d:')).length, 1)
    assert.equal([...localMap.keys()].some((k) => k.includes(':unsupported:')), false, 'hard warning must never be snoozed')
  } finally {
    harness.dispose()
  }
})

test('DesktopOnboardingPill treats plugin_bridge_blocked and plugin_reload_pending as snoozable compat_soft and silences not-on-server', async () => {
  const silentHarness = mountPillHarness({
    isDesktop: true,
    fetchFn: async (url) => {
      if (String(url).endsWith('/admin/status')) return new Response('not found', { status: 404 })
      return new Response(JSON.stringify({
        state: 'connected',
        localDshVersion: '0.3.0',
        servers: [{
          entryId: 'e1',
          serverId: 'aaaa1111',
          serverUrl: 'http://192.168.1.10:3088',
          serverName: 'Studio',
          displayName: 'Studio',
          state: 'online',
          dshVersion: '0.3.0',
          pluginBridge: [{
            plugin: 'dsh-better-sidebar',
            bridged: false,
            reason: 'not-on-server',
            localVersion: '0.36.0',
          }],
        }],
      }), { status: 200 })
    },
    openPluginsPanel: () => {},
  })
  try {
    await silentHarness.settle()
    assert.equal(silentHarness.getTree(), null, 'not-on-server must stay silent in DesktopOnboardingPill')
  } finally {
    silentHarness.dispose()
  }

  const softHarness = mountPillHarness({
    isDesktop: true,
    fetchFn: async (url) => {
      if (String(url).endsWith('/admin/status')) return new Response('not found', { status: 404 })
      return new Response(JSON.stringify({
        state: 'connected',
        localDshVersion: '0.3.0',
        localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.0', stagedVersion: '0.36.0' }],
        servers: [{
          entryId: 'e1',
          serverId: 'aaaa1111',
          serverUrl: 'http://192.168.1.10:3088',
          serverName: 'Studio',
          displayName: 'Studio',
          state: 'online',
          dshVersion: '0.3.0',
          pluginBridge: [{
            plugin: 'dsh-better-sidebar',
            bridged: false,
            reason: 'version-mismatch',
            localVersion: '0.33.0',
            serverVersion: '0.36.0',
          }],
        }],
      }), { status: 200 })
    },
    openPluginsPanel: () => {},
  })
  try {
    await softHarness.settle()
    const wrap = softHarness.getTree()
    assert.equal(wrap.props['data-kind'], 'compat_soft')
    const pill = softHarness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    pill.props.onClick()
    await softHarness.settle()
    const dialog = softHarness.collect(softHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    assert.ok(dialog)
    assert.match(softHarness.textOf(dialog), /v0\.36\.0/)
    const labels = softHarness.collect(dialog, (n) => n.type === 'button').map((b) => softHarness.textOf(b))
    assert.equal(labels.includes(en['compat.action.snoozeSession']), true)
    assert.equal(labels.includes(en['compat.action.snooze7d']), true)
  } finally {
    softHarness.dispose()
  }
})

test('DesktopOnboardingPill propagates custom compatPolicy from admin/status, client/status, and remote-status', async () => {
  const customPolicy = {
    dsh: {
      minSupported: '0.3.0',
      sunsetBefore: '0.4.0',
      nextMinSupported: '0.4.0',
      nextMinTrigger: '0.6.0-rc',
    },
    adapters: {
      'dsh-better-sidebar': {
        plugin: 'dsh-better-sidebar',
        minSupported: '0.34.0',
        sunsetBefore: '0.36.0',
        nextMinSupported: '0.36.0',
        nextMinTrigger: '0.6.5-rc',
      },
    },
  }

  const hostHarness = mountPillHarness({
    isDesktop: true,
    fetchFn: async () => new Response(JSON.stringify({
      ok: true,
      ingressMode: 'caddy',
      dshVersion: '0.3.0',
      localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.35.0', adapted: true }],
      compatPolicy: customPolicy,
      config: { values: { role: 'host' } },
      gateway: { devices: [] },
    }), { status: 200 }),
    openPluginsPanel: () => {},
  })
  try {
    await hostHarness.settle()
    assert.equal(hostHarness.getTree().props['data-kind'], 'compat_soft')
    const pill = hostHarness.collect(hostHarness.getTree(), (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    pill.props.onClick()
    await hostHarness.settle()
    const dialog = hostHarness.collect(hostHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    const text = hostHarness.textOf(dialog)
    assert.match(text, /0\.6\.0-rc/)
    assert.match(text, /0\.6\.5-rc/)
  } finally {
    hostHarness.dispose()
  }

  const clientHarness = mountPillHarness({
    isDesktop: true,
    fetchFn: async (url) => {
      if (String(url).endsWith('/admin/status')) return new Response('', { status: 404 })
      return new Response(JSON.stringify({
        state: 'connected',
        localDshVersion: '0.2.3',
        compatPolicy: customPolicy,
        servers: [],
      }), { status: 200 })
    },
    openPluginsPanel: () => {},
  })
  try {
    await clientHarness.settle()
    assert.equal(clientHarness.getTree().props['data-kind'], 'compat_hard')
  } finally {
    clientHarness.dispose()
  }

  const viaHarness = mountPillHarness({
    isDesktop: true,
    viaGateway: true,
    fetchFn: async () => new Response(JSON.stringify({
      state: 'online',
      closed: {},
      bridgedPlugins: [],
      localDshVersion: '0.2.3',
      compatPolicy: customPolicy,
      servers: {},
    }), { status: 200 }),
    openPluginsPanel: () => {},
  })
  try {
    await viaHarness.settle()
    assert.equal(viaHarness.getTree().props['data-kind'], 'compat_hard')
  } finally {
    viaHarness.dispose()
  }
})

test('DesktopOnboardingPill shows quota warning pill, usage progress, sanitized quick link, and stays a no-op when ok', async () => {
  const quotaState = {
    level: 'warning',
    pct: 82,
    usedBytes: 8 * 1024 * 1024,
    baseQuotaBytes: 10 * 1024 * 1024,
    packRemainingBytes: 512 * 1024,
    softThrottled: false,
    hardStopped: false,
    actionUrl: 'https://gw.example.com/topup',
    actionKind: 'topup',
  }
  const peerBodyFor = (relayQuotaState, extra = {}) => ({
    configured: true,
    nodeId: 'aa11bb22',
    gatewayState: 'authorized',
    networkId: '0123456789abcdef',
    gatewayOrigin: 'https://gw.example.com',
    relayQuotaState,
    peers: [],
    ...extra,
  })
  const mountPeerPill = (peerBody) => mountPillHarness({
    isDesktop: true,
    fetchFn: async (url) => {
      const u = String(url)
      if (u.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          ingressMode: 'off',
          config: { values: { role: 'peer' } },
          gateway: { devices: [] },
        }), { status: 200 })
      }
      if (u.endsWith('/client/peer/status')) return new Response(JSON.stringify(peerBody), { status: 200 })
      return new Response(JSON.stringify({ state: 'unpaired', servers: [] }), { status: 200 })
    },
    openPluginsPanel: () => {},
  })

  const warningView = derivePeerStatusView(peerBodyFor(quotaState))
  assert.equal(warningView.relayQuotaState.actionUrl, 'https://gw.example.com/topup')
  const warningHarness = mountPeerPill(peerBodyFor(quotaState))
  try {
    await warningHarness.settle()
    const wrap = warningHarness.getTree()
    assert.ok(wrap)
    assert.equal(wrap.props['data-kind'], 'relay_quota')
    assert.equal(wrap.props['data-tone'], 'caution')
    const pill = warningHarness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    assert.match(warningHarness.textOf(pill), /82%/)
    pill.props.onClick()
    await warningHarness.settle()
    const dialog = warningHarness.collect(warningHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    assert.ok(dialog)
    const progress = warningHarness.collect(dialog, (n) => n.props?.role === 'progressbar')[0]
    assert.equal(progress.props['aria-valuenow'], 82)
    const text = warningHarness.textOf(dialog)
    assert.match(text, /8\.00 MB/)
    assert.match(text, /10\.0 MB/)
    assert.match(text, /512 KB/)
    const link = warningHarness.collect(dialog, (n) => n.type === 'a')[0]
    assert.equal(link.props.href, 'https://gw.example.com/topup')
    assert.equal(link.props.target, '_blank')
    assert.equal(link.props.rel, 'noopener noreferrer')
    assert.equal(warningHarness.textOf(link), en['quota.action.topup'])
  } finally {
    warningHarness.dispose()
  }

  const softHarness = mountPeerPill(peerBodyFor({
    ...quotaState,
    level: 'exhausted',
    pct: 100,
    softThrottled: true,
    hardStopped: false,
    softThrottleRateKbps: 256,
    actionUrl: undefined,
  }))
  try {
    await softHarness.settle()
    const wrap = softHarness.getTree()
    assert.equal(wrap.props['data-kind'], 'relay_quota')
    assert.equal(wrap.props['data-tone'], 'danger')
    const pill = softHarness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    assert.match(softHarness.textOf(pill), /Monthly traffic limit reached/)
    assert.doesNotMatch(softHarness.textOf(pill), /low-speed|fallback|兜底|软限速/i)
    pill.props.onClick()
    await softHarness.settle()
    const dialog = softHarness.collect(softHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    const softText = softHarness.textOf(dialog)
    assert.match(softText, /Relay speed is currently limited/)
    assert.equal(softText.split('Relay speed is currently limited').length - 1, 1, 'soft limit explanation renders exactly once')
    assert.equal(softHarness.collect(dialog, (n) => n.type === 'a').length, 0, 'no actionUrl hides quick link')
  } finally {
    softHarness.dispose()
  }

  const softTopupHarness = mountPeerPill(peerBodyFor({
    ...quotaState,
    level: 'exhausted',
    pct: 100,
    softThrottled: true,
    hardStopped: false,
    actionUrl: 'https://gw.example.com/topup',
    actionKind: 'topup',
  }))
  try {
    await softTopupHarness.settle()
    const wrap = softTopupHarness.getTree()
    const pill = softTopupHarness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    pill.props.onClick()
    await softTopupHarness.settle()
    const dialog = softTopupHarness.collect(softTopupHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    const softTopupText = softTopupHarness.textOf(dialog)
    assert.match(softTopupText, /Purchase a traffic pack to restore high-speed relay/)
    const link = softTopupHarness.collect(dialog, (n) => n.type === 'a')[0]
    assert.equal(softTopupHarness.textOf(link), en['quota.action.topup'])
  } finally {
    softTopupHarness.dispose()
  }

  const hostileHarness = mountPeerPill(peerBodyFor({ ...quotaState, actionUrl: 'https://evil.example/topup' }))
  try {
    await hostileHarness.settle()
    const wrap = hostileHarness.getTree()
    const pill = hostileHarness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    pill.props.onClick()
    await hostileHarness.settle()
    const dialog = hostileHarness.collect(hostileHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    assert.equal(hostileHarness.collect(dialog, (n) => n.type === 'a').length, 0, 'third-party actionUrl is dropped')
  } finally {
    hostileHarness.dispose()
  }

  const legacyHarness = mountPeerPill({
    configured: true,
    nodeId: 'aa11bb22',
    gatewayState: 'authorized',
    networkId: '0123456789abcdef',
    gatewayOrigin: 'https://gw.example.com',
    relayQuotaExhausted: true,
    peers: [],
  })
  try {
    await legacyHarness.settle()
    const wrap = legacyHarness.getTree()
    assert.equal(wrap.props['data-kind'], 'relay_quota')
    assert.equal(wrap.props['data-tone'], 'danger')
    const pill = legacyHarness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    assert.match(legacyHarness.textOf(pill), /Relay data exhausted/)
    pill.props.onClick()
    await legacyHarness.settle()
    const dialog = legacyHarness.collect(legacyHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    const legacyText = legacyHarness.textOf(dialog)
    assert.match(legacyText, /Monthly gateway relay quota is exhausted/)
    assert.equal(legacyText.split('Monthly gateway relay quota is exhausted').length - 1, 1, 'legacy explanation renders exactly once')
    assert.equal(legacyHarness.collect(dialog, (n) => n.type === 'a').length, 0)
  } finally {
    legacyHarness.dispose()
  }

  const okHarness = mountPeerPill(peerBodyFor({ ...quotaState, level: 'ok', pct: 0, usedBytes: 0 }))
  try {
    await okHarness.settle()
    assert.equal(okHarness.getTree(), null, 'level ok renders no DOM')
  } finally {
    okHarness.dispose()
  }
})

test('DesktopOnboardingPill resets open popover when quota warning hides or changes category', async () => {
  const quotaState = {
    level: 'warning',
    pct: 82,
    usedBytes: 8 * 1024 * 1024,
    baseQuotaBytes: 10 * 1024 * 1024,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  }
  const bodyFor = (relayQuotaState) => ({
    configured: true,
    nodeId: 'aa11bb22',
    gatewayState: 'authorized',
    networkId: '0123456789abcdef',
    gatewayOrigin: 'https://gw.example.com',
    relayQuotaState,
    peers: [],
  })
  let currentBody = bodyFor(quotaState)
  let pollTick = null
  const harness = mountPillHarness({
    isDesktop: true,
    setInterval: (fn) => {
      pollTick = fn
      return 1
    },
    clearInterval: () => {},
    fetchFn: async (url) => {
      const u = String(url)
      if (u.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          ingressMode: 'off',
          config: { values: { role: 'peer' } },
          gateway: { devices: [] },
        }), { status: 200 })
      }
      if (u.endsWith('/client/peer/status')) return new Response(JSON.stringify(currentBody), { status: 200 })
      return new Response(JSON.stringify({ state: 'unpaired', servers: [] }), { status: 200 })
    },
    openPluginsPanel: () => {},
  })
  try {
    await harness.settle()
    assert.equal(typeof pollTick, 'function')
    let wrap = harness.getTree()
    let pill = harness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    pill.props.onClick()
    await harness.settle()
    assert.equal(harness.collect(harness.getTree(), (n) => n.props?.role === 'dialog').length, 1, 'popover opens on click')

    currentBody = bodyFor({ ...quotaState, level: 'ok', pct: 0, usedBytes: 0 })
    pollTick()
    await harness.settle()
    assert.equal(harness.getTree(), null, 'quota ok hides the pill')
    currentBody = bodyFor(quotaState)
    pollTick()
    await harness.settle()
    wrap = harness.getTree()
    assert.equal(wrap.props['data-kind'], 'relay_quota')
    assert.equal(
      harness.collect(wrap, (n) => n.props?.role === 'dialog').length,
      0,
      'warn again after hidden must not auto-open the popover',
    )

    pill = harness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    const pillLogo = harness.collect(pill, (n) => n.type === 'svg' && n.props?.className === 'zr-brand-mark')[0]
    assert.ok(pillLogo, 'sidebar pill renders circular Zen Remote brand mark')
    assert.ok(harness.collect(pillLogo, (n) => n.type === 'circle' && n.props?.r === '128').length === 1, 'brand mark uses circular badge')
    pill.props.onClick()
    await harness.settle()
    const openedDialog = harness.collect(harness.getTree(), (n) => n.props?.role === 'dialog')[0]
    assert.ok(openedDialog)
    const brandHeader = harness.collect(openedDialog, (n) => n.props?.['data-zen-remote'] === 'brand-header')[0]
    assert.ok(brandHeader, 'popover card renders Zen Remote brand header')
    assert.equal(harness.collect(brandHeader, (n) => n.props?.className === 'zr-onboarding-brandName')[0]?.props?.children, 'Zen Remote')
    currentBody = bodyFor({ ...quotaState, level: 'critical', pct: 96 })
    pollTick()
    await harness.settle()
    wrap = harness.getTree()
    assert.equal(wrap.props['data-kind'], 'relay_quota')
    assert.equal(
      harness.collect(wrap, (n) => n.props?.role === 'dialog').length,
      0,
      'category escalation closes the stale popover',
    )

    // Base -> pack transition also resets an open popover and updates the pill label
    pill = harness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    pill.props.onClick()
    await harness.settle()
    assert.equal(harness.collect(harness.getTree(), (n) => n.props?.role === 'dialog').length, 1)
    currentBody = bodyFor({
      ...quotaState,
      level: 'critical',
      pct: 96,
      usedBytes: 10 * 1024 * 1024,
      baseQuotaBytes: 10 * 1024 * 1024,
      packRemainingBytes: 400 * 1024,
      packTotalBytes: 10 * 1024 * 1024,
    })
    pollTick()
    await harness.settle()
    wrap = harness.getTree()
    assert.equal(wrap.props['data-pool'], 'pack')
    assert.equal(
      harness.collect(wrap, (n) => n.props?.role === 'dialog').length,
      0,
      'base to pack pool switch closes the stale popover',
    )
    pill = harness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    assert.match(harness.textOf(pill), /Traffic pack almost used up \(96%\)/)
  } finally {
    harness.dispose()
  }
})

test('DesktopOnboardingPill switches cleanly between base and pack quota displays and never shows 0 B traffic pack remaining', async () => {
  const peerBodyFor = (relayQuotaState) => ({
    configured: true,
    nodeId: 'aa11bb22',
    gatewayState: 'authorized',
    networkId: '0123456789abcdef',
    gatewayOrigin: 'https://gw.example.com',
    relayQuotaState,
    peers: [],
  })
  const mountPeerPill = (relayQuotaState) => mountPillHarness({
    isDesktop: true,
    fetchFn: async (url) => {
      const u = String(url)
      if (u.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          ingressMode: 'off',
          config: { values: { role: 'peer' } },
          gateway: { devices: [] },
        }), { status: 200 })
      }
      if (u.endsWith('/client/peer/status')) return new Response(JSON.stringify(peerBodyFor(relayQuotaState)), { status: 200 })
      return new Response(JSON.stringify({ state: 'unpaired', servers: [] }), { status: 200 })
    },
    openPluginsPanel: () => {},
  })

  // 1. Base warning with packRemainingBytes === 0 must never render "Traffic pack remaining 0 B"
  const baseZeroHarness = mountPeerPill({
    level: 'warning',
    pct: 82,
    usedBytes: 8 * 1024 * 1024,
    baseQuotaBytes: 10 * 1024 * 1024,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  })
  try {
    await baseZeroHarness.settle()
    const wrap = baseZeroHarness.getTree()
    assert.equal(wrap.props['data-pool'], 'base')
    const pill = baseZeroHarness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    pill.props.onClick()
    await baseZeroHarness.settle()
    const dialog = baseZeroHarness.collect(baseZeroHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    const meter = baseZeroHarness.collect(dialog, (n) => n.props?.className === 'zr-quota-meter')[0]
    assert.equal(meter.props['data-pool'], 'base')
    const text = baseZeroHarness.textOf(dialog)
    assert.match(text, /Used 8\.00 MB \/ base quota 10\.0 MB/)
    assert.doesNotMatch(text, /Traffic pack remaining|流量包剩余|0 B/)
  } finally {
    baseZeroHarness.dispose()
  }

  // 2. Pack warning with packTotalBytes shows single traffic-pack detail line and hides conflicting base usage line
  const packWithTotalHarness = mountPeerPill({
    level: 'warning',
    pct: 80,
    usedBytes: 10 * 1024 * 1024,
    baseQuotaBytes: 10 * 1024 * 1024,
    packRemainingBytes: 2 * 1024 * 1024,
    packTotalBytes: 10 * 1024 * 1024,
    softThrottled: false,
    hardStopped: false,
    actionUrl: 'https://gw.example.com/topup',
    actionKind: 'topup',
  })
  try {
    await packWithTotalHarness.settle()
    const wrap = packWithTotalHarness.getTree()
    assert.equal(wrap.props['data-tone'], 'caution')
    assert.equal(wrap.props['data-pool'], 'pack')
    const pill = packWithTotalHarness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    assert.match(packWithTotalHarness.textOf(pill), /Traffic pack 80% used/)
    pill.props.onClick()
    await packWithTotalHarness.settle()
    const dialog = packWithTotalHarness.collect(packWithTotalHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    const meter = packWithTotalHarness.collect(dialog, (n) => n.props?.className === 'zr-quota-meter')[0]
    assert.equal(meter.props['data-pool'], 'pack')
    const progress = packWithTotalHarness.collect(dialog, (n) => n.props?.role === 'progressbar')[0]
    assert.equal(progress.props['aria-valuenow'], 80)
    assert.match(progress.props['aria-label'], /Traffic pack 80% used/)
    const text = packWithTotalHarness.textOf(dialog)
    assert.match(text, /Monthly base used · Traffic pack 2\.00 MB \/ 10\.0 MB left/)
    assert.equal(
      text.split('Monthly base used · Traffic pack 2.00 MB / 10.0 MB left').length - 1,
      1,
      'pack detail line renders exactly once',
    )
    assert.doesNotMatch(text, /base quota|Traffic pack remaining/)
  } finally {
    packWithTotalHarness.dispose()
  }

  // 3. Pack critical fallback when older gateway omits packTotalBytes
  const packNoTotalHarness = mountPeerPill({
    level: 'critical',
    pct: 95,
    usedBytes: 12 * 1024 * 1024,
    baseQuotaBytes: 10 * 1024 * 1024,
    packRemainingBytes: 512 * 1024,
    softThrottled: false,
    hardStopped: false,
  })
  try {
    await packNoTotalHarness.settle()
    const wrap = packNoTotalHarness.getTree()
    const pill = packNoTotalHarness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    assert.match(packNoTotalHarness.textOf(pill), /Traffic pack almost used up \(95%\)/)
    pill.props.onClick()
    await packNoTotalHarness.settle()
    const dialog = packNoTotalHarness.collect(packNoTotalHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    const text = packNoTotalHarness.textOf(dialog)
    assert.match(text, /Monthly base used · Traffic pack 512 KB left/)
    assert.doesNotMatch(text, /base quota|Traffic pack remaining/)
  } finally {
    packNoTotalHarness.dispose()
  }

  // 4. Exhausted with packRemainingBytes === 0 must never render "Traffic pack remaining 0 B"
  const exhaustedZeroHarness = mountPeerPill({
    level: 'exhausted',
    pct: 100,
    usedBytes: 10 * 1024 * 1024,
    baseQuotaBytes: 10 * 1024 * 1024,
    packRemainingBytes: 0,
    softThrottled: true,
    hardStopped: false,
  })
  try {
    await exhaustedZeroHarness.settle()
    const wrap = exhaustedZeroHarness.getTree()
    assert.equal(wrap.props['data-pool'], 'exhausted')
    const pill = exhaustedZeroHarness.collect(wrap, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))[0]
    pill.props.onClick()
    await exhaustedZeroHarness.settle()
    const dialog = exhaustedZeroHarness.collect(exhaustedZeroHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    const text = exhaustedZeroHarness.textOf(dialog)
    assert.match(text, /Used 10\.0 MB \/ base quota 10\.0 MB/)
    assert.doesNotMatch(text, /Traffic pack remaining|流量包剩余|0 B/)
  } finally {
    exhaustedZeroHarness.dispose()
  }
})
