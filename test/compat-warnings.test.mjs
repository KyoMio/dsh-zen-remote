import assert from 'node:assert/strict'
import test from 'node:test'

import {
  COMPAT_WARN_7D_PREFIX,
  COMPAT_WARN_SESSION_PREFIX,
  COMPAT_WARN_SNOOZE_7D_MS,
  deriveCompatWarnings,
  deriveCompatWarningsFromRemoteStatus,
  deriveSessionHardCompatBanner,
  filterVisibleCompatWarnings,
  isCompatWarningSnoozed,
  snoozeCompatWarnings7Days,
  snoozeCompatWarningsSession,
} from '../src/client-data/compat-warnings.ts'
import { deriveDesktopOnboardingState } from '../src/client-data/desktop-onboarding.ts'
import { derivePluginBridgeStatuses } from '../src/client-data/plugin-bridge.ts'
import { parseRemoteStatusBody } from '../src/client-data/remote-status.ts'
import { ZenRemoteSettingsForm } from '../src/client-data/settings-form.ts'
import { formatCompatPillLabel, formatCompatWarningCopy } from '../src/client/compat-warning-copy.ts'
import { en, zh } from '../src/client/locales.ts'
import {
  createHookRuntime,
  findAll,
  findOne,
  loadClientModule,
  loadClientModules,
  makeJsxRuntime,
  textOf,
} from './helpers/client-bundle-harness.mjs'

function makeTranslator(dict) {
  return (key, params) => {
    let text = dict[key] ?? String(key)
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }
}

function makeMemoryStorage() {
  const map = new Map()
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
  }
}

test('deriveCompatWarnings covers all 8 kinds, canOpenPlugins, offline/consent-off exclusion, dedupe, and hard-before-soft ordering', () => {
  const healthy = deriveCompatWarnings({
    localDshVersion: '0.3.0',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.35.0', adapted: true }],
    servers: [{
      serverId: 'aaaa1111',
      serverName: 'Studio',
      state: 'online',
      dshVersion: '0.3.0',
      pluginBridge: derivePluginBridgeStatuses([{
        plugin: 'dsh-better-sidebar',
        bridged: true,
        localVersion: '0.35.0',
        serverVersion: '0.35.0',
      }]),
    }],
  })
  assert.deepEqual(healthy, [])

  const ignoredOfflineAndConsent = deriveCompatWarnings({
    localDshVersion: '0.3.0',
    servers: [
      {
        serverId: 'off00001',
        serverName: 'OfflineBox',
        state: 'offline',
        dshVersion: '0.2.0',
        pluginBridge: derivePluginBridgeStatuses([{
          plugin: 'dsh-better-sidebar',
          bridged: false,
          reason: 'version-mismatch',
          localVersion: '0.34.0',
          serverVersion: '0.36.0',
        }]),
      },
      {
        serverId: 'on000001',
        serverName: 'OnlineBox',
        state: 'online',
        dshVersion: '0.3.0',
        pluginBridge: derivePluginBridgeStatuses([
          {
            plugin: 'dsh-better-sidebar',
            bridged: false,
            reason: 'offline',
            localVersion: '0.35.0',
          },
          {
            plugin: 'custom-server-plugin',
            bridged: false,
            reason: 'consent-off',
            localVersion: '1.0.0',
            serverVersion: '1.0.0',
          },
        ]),
      },
    ],
  })
  assert.deepEqual(ignoredOfflineAndConsent, [])

  const allBlockedReasons = deriveCompatWarnings({
    servers: [{
      serverId: 'blk00001',
      serverName: 'Alpha',
      state: 'connected',
      pluginBridge: derivePluginBridgeStatuses([
        { plugin: 'p-mismatch-local', bridged: false, reason: 'version-mismatch', localVersion: '0.34.0', serverVersion: '0.36.0' },
        { plugin: 'p-mismatch-server', bridged: false, reason: 'version-mismatch', localVersion: '0.36.0', serverVersion: '0.34.0' },
        { plugin: 'p-decl', bridged: false, reason: 'declaration-mismatch', localVersion: '1.0.0', serverVersion: '1.0.0' },
        { plugin: 'p-absent', bridged: false, reason: 'not-on-server', localVersion: '1.0.0' },
        { plugin: 'p-unlisted', bridged: false, reason: 'unlisted-version', localVersion: '0.99.0' },
        { plugin: 'p-old', bridged: false, reason: 'server-too-old', localVersion: '1.0.0' },
        { plugin: 'dsh-better-sidebar', bridged: false, reason: 'version-mismatch', localVersion: '0.36.0', serverVersion: '0.33.0' },
      ]),
    }],
  })
  assert.equal(allBlockedReasons.length, 7)
  assert.equal(allBlockedReasons.every((item) => item.severity === 'hard' && item.kind === 'plugin_bridge_blocked'), true)
  const byPlugin = new Map(allBlockedReasons.map((item) => [item.plugin, item]))
  assert.equal(byPlugin.get('p-mismatch-local').canOpenPlugins, true)
  assert.equal(byPlugin.get('p-mismatch-local').olderSide, 'local')
  assert.equal(byPlugin.get('p-mismatch-server').canOpenPlugins, false)
  assert.equal(byPlugin.get('p-mismatch-server').olderSide, 'server')
  assert.equal(byPlugin.get('p-decl').canOpenPlugins, true)
  assert.equal(byPlugin.get('p-absent').canOpenPlugins, false)
  assert.equal(byPlugin.get('p-unlisted').canOpenPlugins, true)
  assert.equal(byPlugin.get('p-old').canOpenPlugins, false)
  // Blocked dsh-better-sidebar with deprecated serverVersion must NOT also emit soft remote_plugin_deprecated.
  assert.equal(allBlockedReasons.some((item) => item.kind === 'remote_plugin_deprecated'), false)

  const mixed = deriveCompatWarnings({
    localDshVersion: '0.2.3',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.0', adapted: true }],
    servers: [
      {
        serverId: 'srv-a',
        serverName: 'Beta',
        state: 'online',
        dshVersion: '0.2.0',
        pluginBridge: derivePluginBridgeStatuses([{
          plugin: 'dsh-better-sidebar',
          bridged: true,
          localVersion: '0.34.0',
          serverVersion: '0.35.1',
          compatibility: 'backend-identical',
        }]),
      },
      {
        serverId: 'srv-b',
        serverName: 'Gamma',
        state: 'connected',
        dshVersion: '0.2.2',
        pluginBridge: derivePluginBridgeStatuses([{
          plugin: 'dsh-better-sidebar',
          bridged: true,
          localVersion: '0.33.2',
          serverVersion: '0.33.0',
          compatibility: 'patch-drift',
        }]),
      },
      // Duplicate serverId with same id must deduplicate cleanly.
      {
        serverId: 'srv-a',
        serverName: 'Beta',
        state: 'online',
        dshVersion: '0.2.3',
      },
    ],
  })

  const kinds = mixed.map((item) => item.kind)
  assert.deepEqual(kinds, [
    'remote_dsh_unsupported',
    'dsh_deprecated',
    'plugin_deprecated',
    'plugin_bridge_drift',
    'plugin_bridge_drift',
    'remote_dsh_deprecated',
    'remote_plugin_deprecated',
  ])
  assert.equal(mixed[0].severity, 'hard')
  assert.equal(mixed.slice(1).every((item) => item.severity === 'soft'), true)
  assert.equal(mixed.find((item) => item.kind === 'plugin_deprecated').canOpenPlugins, true)
  assert.equal(mixed.find((item) => item.kind === 'dsh_deprecated').canOpenPlugins, false)
  assert.equal(mixed.find((item) => item.kind === 'remote_plugin_deprecated').canOpenPlugins, false)
  const driftBeta = mixed.find((item) => item.kind === 'plugin_bridge_drift' && item.serverId === 'srv-a')
  const driftGamma = mixed.find((item) => item.kind === 'plugin_bridge_drift' && item.serverId === 'srv-b')
  assert.equal(driftBeta.compatibility, 'backend-identical')
  assert.equal(driftBeta.canOpenPlugins, true)
  assert.equal(driftGamma.compatibility, 'patch-drift')
  assert.equal(driftGamma.canOpenPlugins, false)

  // Local unsupported DSH & unsupported local better-sidebar + viaGateway host plugin remain actionable.
  const localHard = deriveCompatWarnings({
    localDshVersion: '0.2.0',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.24.0' }],
    viaGateway: true,
  })
  assert.equal(localHard.length, 2)
  assert.equal(localHard[0].kind, 'dsh_unsupported')
  assert.equal(localHard[0].severity, 'hard')
  assert.equal(localHard[0].canOpenPlugins, false)
  assert.equal(localHard[1].kind, 'plugin_deprecated')
  assert.equal(localHard[1].severity, 'hard')
  assert.equal(localHard[1].canOpenPlugins, true)
})

test('snooze helpers: session snooze, 7-day expiry, version-change invalidation, throwing storage safety, and hard immunity', () => {
  const sessionStore = makeMemoryStorage()
  const localStore = makeMemoryStorage()
  const now = 1_700_000_000_000

  const initial = deriveCompatWarnings({
    localDshVersion: '0.2.2',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.0' }],
    servers: [{
      serverId: 'srv-1',
      serverName: 'HostA',
      state: 'online',
      dshVersion: '0.2.0',
    }],
  })
  const hardItem = initial.find((item) => item.severity === 'hard')
  const softItems = initial.filter((item) => item.severity === 'soft')
  assert.ok(hardItem && softItems.length === 2)

  // Even manual storage entries for a hard item fingerprint cannot snooze it.
  sessionStore.setItem(`${COMPAT_WARN_SESSION_PREFIX}${hardItem.fingerprint}`, '1')
  localStore.setItem(`${COMPAT_WARN_7D_PREFIX}${hardItem.fingerprint}`, String(now + COMPAT_WARN_SNOOZE_7D_MS))
  assert.equal(isCompatWarningSnoozed(hardItem, now, sessionStore, localStore), false)

  // Session snooze hides only soft items; hard stays visible.
  snoozeCompatWarningsSession(initial, sessionStore)
  const afterSession = filterVisibleCompatWarnings(initial, now, sessionStore, localStore)
  assert.equal(afterSession.visibleHard.length, 1)
  assert.equal(afterSession.visibleSoft.length, 0)
  assert.equal(afterSession.visible.length, 1)

  // Fresh session (cleared sessionStorage) with 7-day snooze in localStorage.
  const freshSession = makeMemoryStorage()
  snoozeCompatWarnings7Days(initial, now, localStore)
  assert.equal(filterVisibleCompatWarnings(initial, now + COMPAT_WARN_SNOOZE_7D_MS - 1, freshSession, localStore).visibleSoft.length, 0)
  assert.equal(filterVisibleCompatWarnings(initial, now + COMPAT_WARN_SNOOZE_7D_MS, freshSession, localStore).visibleSoft.length, 2)
  assert.equal(filterVisibleCompatWarnings(initial, now + COMPAT_WARN_SNOOZE_7D_MS + 1000, freshSession, localStore).visibleSoft.length, 2)

  // Version change invalidates fingerprint immediately even while 7-day snooze is unexpired.
  const changed = deriveCompatWarnings({
    localDshVersion: '0.2.3',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.1' }],
  })
  const afterChange = filterVisibleCompatWarnings(changed, now + 1000, sessionStore, localStore)
  assert.equal(afterChange.visibleSoft.length, 2, 'new version fingerprint must immediately reappear')

  // Throwing storage never throws.
  const brokenStorage = {
    getItem() { throw new Error('blocked') },
    setItem() { throw new Error('quota') },
  }
  assert.doesNotThrow(() => snoozeCompatWarningsSession(initial, brokenStorage))
  assert.doesNotThrow(() => snoozeCompatWarnings7Days(initial, now, brokenStorage))
  assert.equal(isCompatWarningSnoozed(softItems[0], now, brokenStorage, brokenStorage), false)
  assert.equal(filterVisibleCompatWarnings(initial, now, brokenStorage, brokenStorage).visible.length, initial.length)
})

test('deriveSessionHardCompatBanner scopes strictly to virtual session serverId and never leaks across servers or local sessions', () => {
  const view = parseRemoteStatusBody({
    state: 'online',
    versionMismatch: false,
    serverName: 'ServerA',
    closed: {},
    bridgedPlugins: [],
    dshVersion: '0.2.0',
    servers: {
      aaaa1111: {
        state: 'online',
        versionMismatch: false,
        serverName: 'ServerA',
        bridgedPlugins: [],
        dshVersion: '0.2.0',
        pluginBridge: [{
          plugin: 'dsh-better-sidebar',
          bridged: false,
          reason: 'version-mismatch',
          localVersion: '0.34.0',
          serverVersion: '0.36.0',
        }],
      },
      bbbb2222: {
        state: 'online',
        versionMismatch: false,
        serverName: 'ServerB',
        bridgedPlugins: ['dsh-better-sidebar'],
        dshVersion: '0.2.3',
        pluginBridge: [{
          plugin: 'dsh-better-sidebar',
          bridged: true,
          localVersion: '0.34.0',
          serverVersion: '0.35.1',
          compatibility: 'backend-identical',
        }],
      },
      cccc3333: {
        state: 'online',
        versionMismatch: false,
        serverName: 'ServerC',
        bridgedPlugins: [],
        dshVersion: '0.3.0',
        pluginBridge: [{
          plugin: 'dsh-better-sidebar',
          bridged: false,
          reason: 'version-mismatch',
          localVersion: '0.36.0',
          serverVersion: '0.34.0',
        }],
      },
      dddd4444: {
        state: 'offline',
        versionMismatch: false,
        serverName: 'ServerD',
        bridgedPlugins: [],
        dshVersion: '0.2.0',
      },
    },
  }, 1_700_000_000_000)

  // Server A has both remote_dsh_unsupported and plugin_bridge_blocked -> remote_dsh_unsupported wins.
  const bannerA = deriveSessionHardCompatBanner(view, 'zr~aaaa1111~sess-1')
  assert.equal(bannerA?.kind, 'remote_dsh_unsupported')
  assert.equal(bannerA?.serverId, 'aaaa1111')

  // Server B has only soft warnings -> no hard banner (never leaks A onto B).
  assert.equal(deriveSessionHardCompatBanner(view, 'zr~bbbb2222~sess-2'), undefined)

  // Server C has plugin_bridge_blocked with olderSide === 'server'.
  const bannerC = deriveSessionHardCompatBanner(view, 'zr~cccc3333~sess-3')
  assert.equal(bannerC?.kind, 'plugin_bridge_blocked')
  assert.equal(bannerC?.olderSide, 'server')

  // Offline Server D yields undefined (offline banner handles it).
  assert.equal(deriveSessionHardCompatBanner(view, 'zr~dddd4444~sess-4'), undefined)

  // Local session IDs never receive a remote session banner, even on legacy bodies without servers map.
  assert.equal(deriveSessionHardCompatBanner(view, 'local-sess-1'), undefined)
  const legacyView = parseRemoteStatusBody({
    state: 'online',
    serverName: 'LegacyHost',
    dshVersion: '0.2.0',
    closed: {},
    bridgedPlugins: [],
  }, 1_700_000_000_000)
  assert.equal(deriveSessionHardCompatBanner(legacyView, 'local-sess-1'), undefined)
  assert.equal(deriveSessionHardCompatBanner(legacyView, 'zr~aaaa1111~sess-1')?.kind, 'remote_dsh_unsupported')
})

test('deriveDesktopOnboardingState enforces priority compat_hard > official_invite_migration > first_run_unconfigured > compat_soft and viaGateway rules', () => {
  const hard = deriveCompatWarnings({ localDshVersion: '0.2.0' })
  const soft = deriveCompatWarnings({ localDshVersion: '0.2.3' })
  const base = {
    viaGateway: false,
    isDesktopViewport: true,
    loaded: true,
    role: 'host',
    ingressMode: 'off',
    authorizedDevicesCount: 0,
    clientPaired: false,
  }

  // compat_hard outranks first_run_unconfigured and carries both hard + soft items.
  const hardOverSetup = deriveDesktopOnboardingState({ ...base, compatHardItems: hard, compatSoftItems: soft })
  assert.equal(hardOverSetup.kind, 'compat_hard')
  assert.equal(hardOverSetup.items.length, 2)

  // first_run_unconfigured outranks compat_soft when not dismissed/snoozed.
  assert.deepEqual(
    deriveDesktopOnboardingState({ ...base, compatSoftItems: soft }),
    { kind: 'first_run_unconfigured' },
  )

  // Dismissed first_run_unconfigured falls through to compat_soft.
  const softAfterDismiss = deriveDesktopOnboardingState({ ...base, firstRunDismissed: true, compatSoftItems: soft })
  assert.equal(softAfterDismiss.kind, 'compat_soft')
  assert.equal(softAfterDismiss.items.length, 1)

  // official_invite_migration outranks compat_soft, but compat_hard outranks migration, and snoozed migration falls through to compat_soft.
  const peerBase = {
    ...base,
    role: 'peer',
    peerView: { configured: true, gatewayOrigin: 'https://relay.example.com', joinedOfficialViaInvite: true },
  }
  assert.equal(deriveDesktopOnboardingState({ ...peerBase, compatSoftItems: soft }).kind, 'official_invite_migration')
  assert.equal(deriveDesktopOnboardingState({ ...peerBase, compatHardItems: hard, compatSoftItems: soft }).kind, 'compat_hard')
  assert.equal(deriveDesktopOnboardingState({ ...peerBase, migrationSnoozed: true, compatSoftItems: soft }).kind, 'compat_soft')

  // viaGateway suppresses onboarding kinds while still displaying compat_hard and compat_soft.
  assert.deepEqual(deriveDesktopOnboardingState({ ...base, viaGateway: true }), { kind: 'hidden' })
  assert.equal(deriveDesktopOnboardingState({ ...base, viaGateway: true, compatSoftItems: soft }).kind, 'compat_soft')
  assert.equal(deriveDesktopOnboardingState({ ...base, viaGateway: true, compatHardItems: hard }).kind, 'compat_hard')
})

test('formatCompatWarningCopy and formatCompatPillLabel produce clean ZH and EN copy with zero leftover placeholders', () => {
  const items = [
    ...deriveCompatWarnings({
      localDshVersion: '0.2.0',
      localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.24.0' }],
    }),
    ...deriveCompatWarnings({
      localDshVersion: '0.2.3',
      localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.0' }],
      servers: [
        {
          serverId: 's1',
          serverName: 'Studio',
          state: 'online',
          dshVersion: '0.2.0',
          pluginBridge: derivePluginBridgeStatuses([
            { plugin: 'dsh-better-sidebar', bridged: false, reason: 'version-mismatch', localVersion: '0.34.0', serverVersion: '0.36.0' },
            { plugin: 'p2', bridged: false, reason: 'version-mismatch', localVersion: '0.36.0', serverVersion: '0.34.0' },
            { plugin: 'p3', bridged: false, reason: 'declaration-mismatch', localVersion: '1.0.0', serverVersion: '1.0.0' },
            { plugin: 'p4', bridged: false, reason: 'not-on-server', localVersion: '1.0.0' },
            { plugin: 'p5', bridged: false, reason: 'unlisted-version', localVersion: '0.99.0' },
            { plugin: 'p6', bridged: false, reason: 'server-too-old', localVersion: '1.0.0' },
          ]),
        },
        {
          serverId: 's2',
          serverName: 'Laptop',
          state: 'online',
          dshVersion: '0.2.2',
          pluginBridge: derivePluginBridgeStatuses([
            { plugin: 'dsh-better-sidebar', bridged: true, localVersion: '0.33.2', serverVersion: '0.33.0', compatibility: 'patch-drift' },
          ]),
        },
      ],
    }),
  ]

  for (const dict of [zh, en]) {
    const t = makeTranslator(dict)
    for (const item of items) {
      const copy = formatCompatWarningCopy(item, t)
      assert.ok(copy.title.length > 0)
      assert.ok(copy.detail.length > 0)
      assert.equal(/\{[a-zA-Z0-9_]+\}/.test(copy.title), false, `unresolved placeholder in title: ${copy.title}`)
      assert.equal(/\{[a-zA-Z0-9_]+\}/.test(copy.detail), false, `unresolved placeholder in detail: ${copy.detail}`)
    }
    for (const sev of ['hard', 'soft']) {
      for (const count of [1, 3]) {
        const label = formatCompatPillLabel(sev, count, t)
        assert.ok(label.length > 0)
        assert.equal(/\{[a-zA-Z0-9_]+\}/.test(label), false, `unresolved placeholder in pill label: ${label}`)
      }
    }
  }
})

test('RemoteComposerBanner renders non-blocking hard compat banner scoped to session server without calling setComposerBlock', () => {
  const runtime = createHookRuntime()
  const mod = loadClientModule('./client/RemoteComposerBanner.js', {
    react: {
      ...runtime.react,
      useLayoutEffect: (fn, deps) => runtime.react.useEffect(fn, deps),
    },
    'react/jsx-runtime': makeJsxRuntime(),
  })

  const makeStore = (body) => {
    const view = parseRemoteStatusBody(body, 1_700_000_000_000)
    return {
      subscribe: () => () => {},
      getSnapshot: () => ({ ready: true, view }),
    }
  }

  const store = makeStore({
    state: 'online',
    versionMismatch: false,
    serverName: 'ServerA',
    closed: {},
    bridgedPlugins: [],
    servers: {
      aaaa1111: {
        state: 'online',
        versionMismatch: false,
        serverName: 'ServerA',
        bridgedPlugins: [],
        dshVersion: '0.3.0',
        pluginBridge: [{
          plugin: 'dsh-better-sidebar',
          bridged: false,
          reason: 'version-mismatch',
          localVersion: '0.34.0',
          serverVersion: '0.36.0',
        }],
      },
      bbbb2222: {
        state: 'online',
        versionMismatch: false,
        serverName: 'ServerB',
        bridgedPlugins: ['dsh-better-sidebar'],
        dshVersion: '0.3.0',
      },
      cccc3333: {
        state: 'offline',
        versionMismatch: false,
        serverName: 'ServerC',
        bridgedPlugins: [],
        dshVersion: '0.2.0',
      },
    },
  })

  const t = makeTranslator(en)
  const blockCalls = []
  const setComposerBlock = (reason) => { blockCalls.push(reason) }

  // Server A: renders persistent non-blocking hard compat banner; setComposerBlock is NOT called.
  const treeA = runtime.render(mod.RemoteComposerBanner, {
    sessionId: 'zr~aaaa1111~s1',
    status: store,
    t,
    setComposerBlock,
  })
  assert.ok(treeA)
  assert.equal(treeA.props['data-compat-severity'], 'hard')
  assert.match(textOf(treeA), /dsh-better-sidebar/)
  assert.match(textOf(treeA), /v0\.34\.0/)
  assert.match(textOf(treeA), /v0\.36\.0/)
  assert.deepEqual(blockCalls, [], 'hard compat banner must not disable composer input')

  // Server B: healthy -> returns null.
  const treeB = runtime.render(mod.RemoteComposerBanner, {
    sessionId: 'zr~bbbb2222~s2',
    status: store,
    t,
    setComposerBlock,
  })
  assert.equal(treeB, null)

  // Server C: offline takes precedence over hard compat and DOES call setComposerBlock.
  const treeC = runtime.render(mod.RemoteComposerBanner, {
    sessionId: 'zr~cccc3333~s3',
    status: store,
    t,
    setComposerBlock,
  })
  assert.ok(treeC)
  assert.equal(treeC.props['data-compat-severity'], undefined)
  assert.equal(blockCalls.length, 1)
  assert.equal(blockCalls[0], en.remoteBannerOffline)

  runtime.cleanup()
})

test('MobileHome renders hard compat banner and collapsible snoozable soft compat pill once ready (never while waitingForRows)', async (t) => {
  const savedDoc = globalThis.document
  const savedLocalStorage = globalThis.localStorage
  const savedFetch = globalThis.fetch
  const savedHistory = globalThis.history
  const savedLocation = globalThis.location
  t.after(() => {
    if (savedDoc === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', { value: savedDoc, configurable: true, writable: true })
    if (savedLocalStorage === undefined) delete globalThis.localStorage
    else Object.defineProperty(globalThis, 'localStorage', { value: savedLocalStorage, configurable: true, writable: true })
    if (savedFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = savedFetch
    if (savedHistory === undefined) delete globalThis.history
    else Object.defineProperty(globalThis, 'history', { value: savedHistory, configurable: true, writable: true })
    if (savedLocation === undefined) delete globalThis.location
    else Object.defineProperty(globalThis, 'location', { value: savedLocation, configurable: true, writable: true })
  })

  const runMobileScenario = async ({
    remoteStatusBody,
    workspacesPhase = 'ready',
    sessionsPhase = 'ready',
    phone = true,
    tablet = false,
  }) => {
    const localStore = makeMemoryStorage()
    const sessionStore = makeMemoryStorage()
    const windowStub = {
      __DSH_PWA__: { viaGateway: true },
      location: { origin: 'https://pwa.example.test', href: 'https://pwa.example.test/' },
      matchMedia: (q) => ({
        matches: (q === '(max-width: 767px)' && phone) || (q === '(min-width: 768px) and (max-width: 1023px)' && tablet),
        addEventListener() {},
        removeEventListener() {},
      }),
      localStorage: localStore,
      sessionStorage: sessionStore,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true },
      confirm: () => true,
    }
    const docStub = {
      referrer: '',
      visibilityState: 'visible',
      documentElement: { dataset: {} },
      body: {},
      head: { appendChild() {}, querySelector: () => null },
      querySelector: () => null,
      addEventListener() {},
      removeEventListener() {},
    }
    Object.defineProperty(globalThis, 'document', { value: docStub, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'localStorage', { value: localStore, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'location', { value: windowStub.location, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'history', { value: { pushState() {}, replaceState() {}, back() {} }, configurable: true, writable: true })
    globalThis.fetch = async (url) => {
      if (url === '/_dsh/zen-remote/client/remote-status') {
        return { ok: true, status: 200, json: async () => remoteStatusBody }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    }

    const runtime = createHookRuntime()
    const mods = loadClientModules({
      home: './client/MobileHome.js',
    }, {
      react: runtime.react,
      'react/jsx-runtime': makeJsxRuntime(),
      '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
    }, windowStub)

    let openedPlugins = 0
    const storeState = { view: 'home', workspace: 'all' }
    const props = {
      useStore: (sel) => sel(storeState),
      useSessions: (sel) => sel({ ids: [], byId: {}, phase: sessionsPhase }),
      useWorkspaces: (sel) => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: workspacesPhase, error: null }),
      useSessionPendingInteraction: (sel) => sel(new Map()),
      useConnectionState: (sel) => sel('connected'),
      actions: { filter() {}, show(v) { storeState.view = v } },
      openSession() {},
      startSession() {},
      downloadSessionLog() {},
      archiveSession: async () => {},
      openPluginsPanel: () => { openedPlugins += 1 },
      t: makeTranslator(en),
    }
    const render = () => runtime.render(mods.home.MobileHome, props)
    render()
    await new Promise((r) => setTimeout(r, 15))
    const tree = render()
    return { tree, render, localStore, sessionStore, getOpenedPlugins: () => openedPlugins, cleanup: () => runtime.cleanup() }
  }

  // 1. waitingForRows suppresses compat banner during boot handoff.
  {
    const h = await runMobileScenario({
      workspacesPhase: 'loading',
      sessionsPhase: 'loading',
      remoteStatusBody: { state: 'online', closed: {}, bridgedPlugins: [], localDshVersion: '0.2.0', servers: {} },
    })
    try {
      assert.equal(findAll(h.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-banner').length, 0)
    } finally {
      h.cleanup()
    }
  }

  // 2. Hard block renders persistent compat-banner with Open Plugins for local unsupported plugin and NO snooze buttons.
  {
    const h = await runMobileScenario({
      remoteStatusBody: {
        state: 'online',
        closed: {},
        bridgedPlugins: [],
        localDshVersion: '0.3.0',
        localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.24.0' }],
        servers: {},
      },
    })
    try {
      const banner = findOne(h.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-banner')
      assert.ok(banner)
      assert.equal(banner.props['data-severity'], 'hard')
      assert.equal(findAll(banner, (n) => n.props?.['data-mobile-nav'] === 'compat-action-btn').length, 0)
      assert.equal(findAll(banner, (n) => n.props?.['data-mobile-nav'] === 'compat-action-subtle').length, 0)
      const openBtn = findOne(banner, (n) => n.props?.['data-mobile-nav'] === 'compat-action-primary')
      assert.ok(openBtn)
      openBtn.props.onClick()
      assert.equal(h.getOpenedPlugins(), 1)
    } finally {
      h.cleanup()
    }
  }

  // 3. Soft warning renders collapsed compat-pill; tapping expands inline card and 7-day snooze hides it.
  {
    const h = await runMobileScenario({
      remoteStatusBody: {
        state: 'online',
        closed: {},
        bridgedPlugins: [],
        localDshVersion: '0.2.3',
        localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.0' }],
        servers: {},
      },
    })
    try {
      const pill = findOne(h.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')
      assert.ok(pill)
      assert.equal(pill.props['data-severity'], 'soft')
      assert.equal(pill.props['aria-expanded'], false)
      assert.equal(findAll(h.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-card').length, 0)

      pill.props.onClick()
      const expandedTree = h.render()
      const card = findOne(expandedTree, (n) => n.props?.['data-mobile-nav'] === 'compat-card')
      assert.ok(card)
      assert.ok(findOne(card, (n) => n.props?.['data-mobile-nav'] === 'compat-action-primary'))
      const snooze7dBtn = findOne(card, (n) => n.props?.['data-mobile-nav'] === 'compat-action-subtle')
      assert.ok(snooze7dBtn)

      snooze7dBtn.props.onClick()
      const snoozedTree = h.render()
      assert.equal(findAll(snoozedTree, (n) => n.props?.['data-mobile-nav'] === 'compat-pill').length, 0)
      assert.equal([...h.localStore.map.keys()].some((k) => k.startsWith(COMPAT_WARN_7D_PREFIX)), true)
    } finally {
      h.cleanup()
    }
  }

  // 4. Tablet PWA viewport renders floating compat wrap when warnings exist and null when healthy.
  {
    const tabletWarn = await runMobileScenario({
      phone: false,
      tablet: true,
      remoteStatusBody: {
        state: 'online',
        closed: {},
        bridgedPlugins: [],
        localDshVersion: '0.2.3',
        servers: {},
      },
    })
    try {
      const wrap = findOne(tabletWarn.tree, (n) => n.props?.['data-mobile-nav'] === 'tablet-compat-wrap')
      assert.ok(wrap)
      assert.ok(findOne(wrap, (n) => n.props?.['data-mobile-nav'] === 'compat-pill'))
    } finally {
      tabletWarn.cleanup()
    }
  }
})

test('SettingsSection renders local compat notice card and directional/drift/sunset BridgeDiagnosticRow copy', async (t) => {
  const savedDoc = globalThis.document
  const savedFetch = globalThis.fetch
  t.after(() => {
    if (savedDoc === undefined) delete globalThis.document
    else globalThis.document = savedDoc
    if (savedFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = savedFetch
  })

  globalThis.document = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
    body: {},
  }
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.endsWith('/client/status')) {
      return new Response(JSON.stringify({
        state: 'connected',
        localDshVersion: '0.2.3',
        localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.0', adapted: true }],
        servers: [
          {
            entryId: 'e1',
            serverId: 'aaaa1111',
            serverUrl: 'http://192.168.1.10:3088',
            serverName: 'Studio',
            displayName: 'Studio',
            state: 'online',
            dshVersion: '0.3.0',
            pluginBridge: [
              {
                plugin: 'dsh-better-sidebar',
                bridged: true,
                localVersion: '0.33.0',
                serverVersion: '0.35.1',
                compatibility: 'backend-identical',
              },
              {
                plugin: 'custom-plugin',
                bridged: false,
                reason: 'version-mismatch',
                localVersion: '2.0.0',
                serverVersion: '1.8.0',
              },
            ],
          },
        ],
      }), { status: 200 })
    }
    if (target.endsWith('/client/telemetry-preview')) {
      return new Response(JSON.stringify({ ok: false }), { status: 403 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }

  const runtime = createHookRuntime({ expand: new Set(['SettingsSectionPage', 'BridgeDiagnosticRow']) })
  const win = {
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (id) => globalThis.clearInterval(id),
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    confirm: () => true,
    localStorage: makeMemoryStorage(),
    location: { reload() {} },
    addEventListener() {},
    removeEventListener() {},
  }
  const mod = loadClientModule('./client/settings/SettingsSection.js', {
    react: runtime.react,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: (p) => ({ type: 'Button', props: p }),
      Switch: (p) => ({ type: 'Switch', props: p }),
      SettingsValueField: (p) => ({ type: 'SettingsValueField', props: p }),
      SettingsForm: (p) => ({ type: 'SettingsForm', props: p }),
    },
  }, win)

  const rowValue = { role: 'client' }
  const form = new ZenRemoteSettingsForm({
    getSnapshot: () => ({ status: 'ready', value: rowValue, base: {}, user: rowValue, revision: 1, writable: true }),
    subscribe: () => () => {},
    mutate: async () => true,
  })
  const shares = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, role: 'client', entries: [] }),
    unshare: async () => ({ ok: true }),
    unshareAll: async () => ({ ok: true }),
  }

  const render = () => runtime.render(() => mod.SettingsSection({
    view: 'detail',
    config: form,
    shares,
    t: makeTranslator(en),
  }))

  await runtime.settle(render, 10)
  const tree = render()
  const compatCard = findOne(tree, (n) => n.props?.['data-zen-remote'] === 'settings-compat')
  assert.ok(compatCard, 'local compat card renders in SettingsSection')
  assert.equal(compatCard.props['data-severity'], 'soft')
  const cardText = textOf(compatCard)
  assert.match(cardText, /DSH v0\.2\.3/)
  assert.match(cardText, /dsh-better-sidebar v0\.33\.0/)

  const fullText = textOf(tree)
  assert.match(fullText, /Bridged \(version drift, server v0\.35\.1\)/)
  assert.match(fullText, /This machine is behind\. Upgrade this plugin locally in Plugins to align versions\./)
  assert.match(fullText, /Local v0\.33\.0 support is ending soon/)
  assert.match(fullText, /The remote host is behind\. Upgrade this plugin on the remote host and reload\./)

  runtime.cleanup()
  form.dispose()
})

test('deriveCompatWarningsFromRemoteStatus reads legacy and multi-server remote-status payloads', () => {
  const view = parseRemoteStatusBody({
    state: 'online',
    serverName: 'Solo',
    closed: {},
    bridgedPlugins: [],
    dshVersion: '0.2.3',
    localDshVersion: '0.3.0',
  }, 1_700_000_000_000)
  const warnings = deriveCompatWarningsFromRemoteStatus(view, { viaGateway: true })
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].kind, 'remote_dsh_deprecated')
})
