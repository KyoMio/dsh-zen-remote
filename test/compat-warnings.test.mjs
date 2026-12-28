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
import { HOME_CSS } from '../src/client/styles/home.css.ts'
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

test('deriveCompatWarnings covers all kinds, silent not-on-server, soft bridge blocks, plugin_reload_pending, dedupe, and hard-before-soft ordering', () => {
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
          {
            plugin: 'only-local-plugin',
            bridged: false,
            reason: 'not-on-server',
            localVersion: '1.0.0',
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
  assert.equal(allBlockedReasons.length, 6)
  assert.equal(allBlockedReasons.every((item) => item.severity === 'soft' && item.kind === 'plugin_bridge_blocked'), true)
  const byPlugin = new Map(allBlockedReasons.map((item) => [item.plugin, item]))
  assert.equal(byPlugin.get('p-mismatch-local').canOpenPlugins, true)
  assert.equal(byPlugin.get('p-mismatch-local').olderSide, 'local')
  assert.equal(byPlugin.get('p-mismatch-server').canOpenPlugins, false)
  assert.equal(byPlugin.get('p-mismatch-server').olderSide, 'server')
  assert.equal(byPlugin.get('p-decl').canOpenPlugins, true)
  assert.equal(byPlugin.has('p-absent'), false, 'not-on-server stays globally silent')
  assert.equal(byPlugin.get('p-unlisted').canOpenPlugins, true)
  assert.equal(byPlugin.get('p-old').canOpenPlugins, false)
  assert.equal(allBlockedReasons.some((item) => item.kind === 'remote_plugin_deprecated'), false)

  const reloadPending = deriveCompatWarnings({
    localDshVersion: '0.3.0',
    localPlugins: [
      { plugin: 'dsh-better-sidebar', version: '0.33.0', stagedVersion: '0.36.0', adapted: true },
      { plugin: 'p-server-older', version: '1.0.0', stagedVersion: '1.2.0' },
    ],
    servers: [{
      serverId: 'rel00001',
      serverName: 'Studio',
      state: 'online',
      dshVersion: '0.3.0',
      pluginBridge: derivePluginBridgeStatuses([
        { plugin: 'dsh-better-sidebar', bridged: false, reason: 'version-mismatch', localVersion: '0.33.0', serverVersion: '0.36.0' },
        { plugin: 'p-server-older', bridged: false, reason: 'version-mismatch', localVersion: '1.0.0', serverVersion: '0.9.0' },
      ]),
    }],
  })
  const localPending = reloadPending.find((item) => item.id === 'local:plugin:dsh-better-sidebar')
  assert.equal(localPending?.kind, 'plugin_reload_pending')
  assert.equal(localPending?.severity, 'soft')
  assert.equal(localPending?.stagedVersion, '0.36.0')
  assert.equal(localPending?.canOpenPlugins, false)
  const bridgePending = reloadPending.find((item) => item.id === 'server:rel00001:plugin:dsh-better-sidebar:bridge')
  assert.equal(bridgePending?.kind, 'plugin_reload_pending')
  assert.equal(bridgePending?.severity, 'soft')
  assert.equal(bridgePending?.stagedVersion, '0.36.0')
  const serverOlder = reloadPending.find((item) => item.plugin === 'p-server-older')
  assert.equal(serverOlder?.kind, 'plugin_bridge_blocked', 'server-older mismatch does not convert to reload_pending')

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

  const localHard = deriveCompatWarnings({
    localDshVersion: '0.2.0',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.24.0' }],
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

  sessionStore.setItem(`${COMPAT_WARN_SESSION_PREFIX}${hardItem.fingerprint}`, '1')
  localStore.setItem(`${COMPAT_WARN_7D_PREFIX}${hardItem.fingerprint}`, String(now + COMPAT_WARN_SNOOZE_7D_MS))
  assert.equal(isCompatWarningSnoozed(hardItem, now, sessionStore, localStore), false)

  snoozeCompatWarningsSession(initial, sessionStore)
  const afterSession = filterVisibleCompatWarnings(initial, now, sessionStore, localStore)
  assert.equal(afterSession.visibleHard.length, 1)
  assert.equal(afterSession.visibleSoft.length, 0)
  assert.equal(afterSession.visible.length, 1)

  const freshSession = makeMemoryStorage()
  snoozeCompatWarnings7Days(initial, now, localStore)
  assert.equal(filterVisibleCompatWarnings(initial, now + COMPAT_WARN_SNOOZE_7D_MS - 1, freshSession, localStore).visibleSoft.length, 0)
  assert.equal(filterVisibleCompatWarnings(initial, now + COMPAT_WARN_SNOOZE_7D_MS, freshSession, localStore).visibleSoft.length, 2)
  assert.equal(filterVisibleCompatWarnings(initial, now + COMPAT_WARN_SNOOZE_7D_MS + 1000, freshSession, localStore).visibleSoft.length, 2)

  const changed = deriveCompatWarnings({
    localDshVersion: '0.2.3',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.1' }],
  })
  const afterChange = filterVisibleCompatWarnings(changed, now + 1000, sessionStore, localStore)
  assert.equal(afterChange.visibleSoft.length, 2, 'new version fingerprint must immediately reappear')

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

  const bannerA = deriveSessionHardCompatBanner(view, 'zr~aaaa1111~sess-1')
  assert.equal(bannerA?.kind, 'remote_dsh_unsupported')
  assert.equal(bannerA?.serverId, 'aaaa1111')

  assert.equal(deriveSessionHardCompatBanner(view, 'zr~bbbb2222~sess-2'), undefined)

  assert.equal(
    deriveSessionHardCompatBanner(view, 'zr~cccc3333~sess-3'),
    undefined,
    'optional plugin_bridge_blocked must stay out of session composer hard banner',
  )

  assert.equal(deriveSessionHardCompatBanner(view, 'zr~dddd4444~sess-4'), undefined)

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

  const hardOverSetup = deriveDesktopOnboardingState({ ...base, compatHardItems: hard, compatSoftItems: soft })
  assert.equal(hardOverSetup.kind, 'compat_hard')
  assert.equal(hardOverSetup.items.length, 2)

  assert.deepEqual(
    deriveDesktopOnboardingState({ ...base, compatSoftItems: soft }),
    { kind: 'first_run_unconfigured' },
  )

  const softAfterDismiss = deriveDesktopOnboardingState({ ...base, firstRunDismissed: true, compatSoftItems: soft })
  assert.equal(softAfterDismiss.kind, 'compat_soft')
  assert.equal(softAfterDismiss.items.length, 1)

  const peerBase = {
    ...base,
    role: 'peer',
    peerView: { configured: true, gatewayOrigin: 'https://relay.example.com', joinedOfficialViaInvite: true },
  }
  assert.equal(deriveDesktopOnboardingState({ ...peerBase, compatSoftItems: soft }).kind, 'official_invite_migration')
  assert.equal(deriveDesktopOnboardingState({ ...peerBase, compatHardItems: hard, compatSoftItems: soft }).kind, 'compat_hard')
  assert.equal(deriveDesktopOnboardingState({ ...peerBase, migrationSnoozed: true, compatSoftItems: soft }).kind, 'compat_soft')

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
      localDshVersion: '0.3.0',
      localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.0', stagedVersion: '0.36.0' }],
      servers: [{
        serverId: 's0',
        serverName: 'ReloadBox',
        state: 'online',
        dshVersion: '0.3.0',
        pluginBridge: derivePluginBridgeStatuses([
          { plugin: 'dsh-better-sidebar', bridged: false, reason: 'version-mismatch', localVersion: '0.33.0', serverVersion: '0.36.0' },
        ]),
      }],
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
        dshVersion: '0.2.0',
      },
      bbbb2222: {
        state: 'online',
        versionMismatch: false,
        serverName: 'ServerB',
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

  const treeA = runtime.render(mod.RemoteComposerBanner, {
    sessionId: 'zr~aaaa1111~s1',
    status: store,
    t,
    setComposerBlock,
  })
  assert.ok(treeA)
  assert.equal(treeA.props['data-compat-severity'], 'hard')
  assert.match(textOf(treeA), /ServerA/)
  assert.match(textOf(treeA), /v0\.2\.0/)
  assert.deepEqual(blockCalls, [], 'hard compat banner must not disable composer input')

  const treeB = runtime.render(mod.RemoteComposerBanner, {
    sessionId: 'zr~bbbb2222~s2',
    status: store,
    t,
    setComposerBlock,
  })
  assert.equal(treeB, null, 'plugin_bridge_blocked must not intrude into session composer')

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
    clientConfigBody,
    viaGateway = true,
    workspacesPhase = 'ready',
    sessionsPhase = 'ready',
    phone = true,
    tablet = false,
  }) => {
    const localStore = makeMemoryStorage()
    const sessionStore = makeMemoryStorage()
    const fetchedUrls = []
    const windowStub = {
      ...(viaGateway ? { __DSH_PWA__: { viaGateway: true } } : {}),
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
      const target = String(url)
      fetchedUrls.push(target)
      if (target === '/_dsh/mobile-nav/client-config' && clientConfigBody !== undefined) {
        return { ok: true, status: 200, json: async () => clientConfigBody }
      }
      if (target === '/_dsh/zen-remote/client/remote-status' && remoteStatusBody !== undefined) {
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
    return { tree, render, localStore, sessionStore, fetchedUrls, getOpenedPlugins: () => openedPlugins, cleanup: () => runtime.cleanup() }
  }

  {
    const h = await runMobileScenario({
      workspacesPhase: 'loading',
      sessionsPhase: 'loading',
      remoteStatusBody: { state: 'online', closed: {}, bridgedPlugins: [], localDshVersion: '0.2.0', servers: {} },
    })
    try {
      assert.equal(findAll(h.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-pill').length, 0)
      assert.equal(findAll(h.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-card').length, 0)
    } finally {
      h.cleanup()
    }
  }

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
      const pill = findOne(h.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')
      assert.ok(pill, 'phone hard warning starts collapsed as a compact chip bar')
      assert.equal(pill.props['data-severity'], 'hard')
      assert.equal(pill.props['aria-expanded'], false)
      assert.equal(findAll(h.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-card').length, 0)

      pill.props.onClick()
      const expanded = h.render()
      const card = findOne(expanded, (n) => n.props?.['data-mobile-nav'] === 'compat-card')
      assert.ok(card)
      assert.equal(card.props['data-severity'], 'hard')
      assert.equal(findAll(card, (n) => n.props?.['data-mobile-nav'] === 'compat-action-btn').length, 0)
      assert.equal(findAll(card, (n) => n.props?.['data-mobile-nav'] === 'compat-action-subtle').length, 0)
      const openBtn = findOne(card, (n) => n.props?.['data-mobile-nav'] === 'compat-action-primary')
      assert.ok(openBtn)
      openBtn.props.onClick()
      assert.equal(h.getOpenedPlugins(), 1)
    } finally {
      h.cleanup()
    }
  }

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

  // Tablet hard warnings render a persistent collapsed red pill that expands into a hard card.
  {
    const tabletHard = await runMobileScenario({
      phone: false,
      tablet: true,
      remoteStatusBody: {
        state: 'online',
        closed: {},
        bridgedPlugins: [],
        localDshVersion: '0.2.0',
        servers: {},
      },
    })
    try {
      const wrap = findOne(tabletHard.tree, (n) => n.props?.['data-mobile-nav'] === 'tablet-compat-wrap')
      assert.ok(wrap)
      assert.equal(findAll(wrap, (n) => n.props?.['data-mobile-nav'] === 'compat-banner').length, 0, 'tablet hard warning must use compact pill+popover instead of open banner')
      const pill = findOne(wrap, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')
      assert.ok(pill)
      assert.equal(pill.props['data-severity'], 'hard')
      assert.equal(pill.props['aria-expanded'], false, 'tablet hard pill starts collapsed')
      assert.equal(findAll(wrap, (n) => n.props?.['data-mobile-nav'] === 'compat-card').length, 0)

      pill.props.onClick()
      const expanded = tabletHard.render()
      const card = findOne(expanded, (n) => n.props?.['data-mobile-nav'] === 'compat-card')
      assert.ok(card)
      assert.equal(card.props['data-severity'], 'hard')
      assert.equal(findAll(card, (n) => n.props?.['data-mobile-nav'] === 'compat-action-btn').length, 0)
      assert.equal(findAll(card, (n) => n.props?.['data-mobile-nav'] === 'compat-action-subtle').length, 0)

      const pillExpanded = findOne(expanded, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')
      pillExpanded.props.onClick()
      const collapsedAgain = tabletHard.render()
      assert.ok(findOne(collapsedAgain, (n) => n.props?.['data-mobile-nav'] === 'compat-pill' && n.props?.['data-severity'] === 'hard'), 'hard pill remains persistent after collapse')
      assert.equal(findAll(collapsedAgain, (n) => n.props?.['data-mobile-nav'] === 'compat-card').length, 0)
    } finally {
      tabletHard.cleanup()
    }
  }

  // Phone and tablet mixed hard+soft state allow independently snoozing soft items while preserving hard items.
  {
    const phoneMixed = await runMobileScenario({
      phone: true,
      remoteStatusBody: {
        state: 'online',
        closed: {},
        bridgedPlugins: [],
        localDshVersion: '0.2.3',
        localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.24.0' }],
        servers: {},
      },
    })
    try {
      const pill = findOne(phoneMixed.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')
      assert.ok(pill)
      assert.equal(pill.props['data-severity'], 'hard')
      pill.props.onClick()
      const expanded = phoneMixed.render()
      const card = findOne(expanded, (n) => n.props?.['data-mobile-nav'] === 'compat-card')
      assert.ok(card)
      assert.equal(findAll(card, (n) => n.props?.['data-mobile-nav'] === 'compat-item').length, 2)
      const snoozeSession = findOne(card, (n) => n.props?.['data-mobile-nav'] === 'compat-action-btn')
      const snooze7d = findOne(card, (n) => n.props?.['data-mobile-nav'] === 'compat-action-subtle')
      assert.ok(snoozeSession && snooze7d, 'mixed phone hard card exposes soft snooze controls')

      snoozeSession.props.onClick()
      const afterTree = phoneMixed.render()
      const cardAfter = findOne(afterTree, (n) => n.props?.['data-mobile-nav'] === 'compat-card')
      assert.ok(cardAfter)
      const itemsAfter = findAll(cardAfter, (n) => n.props?.['data-mobile-nav'] === 'compat-item')
      assert.equal(itemsAfter.length, 1)
      assert.equal(itemsAfter[0].props['data-severity'], 'hard')
      assert.equal(findAll(cardAfter, (n) => n.props?.['data-mobile-nav'] === 'compat-action-btn').length, 0)
      assert.equal(findAll(cardAfter, (n) => n.props?.['data-mobile-nav'] === 'compat-action-subtle').length, 0)
      assert.equal([...phoneMixed.sessionStore.map.keys()].filter((k) => k.startsWith(COMPAT_WARN_SESSION_PREFIX)).length, 1)
    } finally {
      phoneMixed.cleanup()
    }
  }

  {
    const tabletMixed = await runMobileScenario({
      phone: false,
      tablet: true,
      remoteStatusBody: {
        state: 'online',
        closed: {},
        bridgedPlugins: [],
        localDshVersion: '0.2.3',
        localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.24.0' }],
        servers: {},
      },
    })
    try {
      const pill = findOne(tabletMixed.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')
      assert.equal(pill.props['data-severity'], 'hard')
      pill.props.onClick()
      const expanded = tabletMixed.render()
      const card = findOne(expanded, (n) => n.props?.['data-mobile-nav'] === 'compat-card')
      assert.equal(findAll(card, (n) => n.props?.['data-mobile-nav'] === 'compat-item').length, 2)
      const snooze7d = findOne(card, (n) => n.props?.['data-mobile-nav'] === 'compat-action-subtle')
      assert.ok(snooze7d)

      snooze7d.props.onClick()
      const after = tabletMixed.render()
      const cardAfter = findOne(after, (n) => n.props?.['data-mobile-nav'] === 'compat-card')
      assert.ok(cardAfter, 'tablet hard card remains open after snoozing coexisting soft warnings')
      const itemsAfter = findAll(cardAfter, (n) => n.props?.['data-mobile-nav'] === 'compat-item')
      assert.equal(itemsAfter.length, 1)
      assert.equal(itemsAfter[0].props['data-severity'], 'hard')
      assert.equal(findAll(cardAfter, (n) => n.props?.['data-mobile-nav'] === 'compat-action-btn').length, 0)
      assert.equal(findAll(cardAfter, (n) => n.props?.['data-mobile-nav'] === 'compat-action-subtle').length, 0)
      assert.equal([...tabletMixed.localStore.map.keys()].filter((k) => k.startsWith(COMPAT_WARN_7D_PREFIX)).length, 1)
    } finally {
      tabletMixed.cleanup()
    }
  }

  // 17-item multi-server pool renders inside the scroll-bounded compat-list on phone and collapsed pill on tablet.
  {
    const servers = {}
    for (let i = 1; i <= 17; i += 1) {
      const sid = `srv${String(i).padStart(5, '0')}`
      servers[sid] = {
        state: 'online',
        versionMismatch: false,
        serverName: `Node-${i}`,
        bridgedPlugins: [],
        dshVersion: '0.2.0',
      }
    }
    const phoneMany = await runMobileScenario({
      phone: true,
      remoteStatusBody: { state: 'online', closed: {}, bridgedPlugins: [], localDshVersion: '0.3.0', servers },
    })
    try {
      const pill = findOne(phoneMany.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')
      assert.ok(pill)
      assert.equal(pill.props['data-severity'], 'hard')
      assert.match(textOf(pill), /17/)
      assert.equal(findAll(phoneMany.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-card').length, 0)
      pill.props.onClick()
      const expanded = phoneMany.render()
      const list = findOne(expanded, (n) => n.props?.['data-mobile-nav'] === 'compat-list')
      assert.ok(list)
      assert.equal(findAll(list, (n) => n.props?.['data-mobile-nav'] === 'compat-item').length, 17)
    } finally {
      phoneMany.cleanup()
    }

    const tabletMany = await runMobileScenario({
      phone: false,
      tablet: true,
      remoteStatusBody: { state: 'online', closed: {}, bridgedPlugins: [], localDshVersion: '0.3.0', servers },
    })
    try {
      const pill = findOne(tabletMany.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')
      assert.equal(pill.props['data-severity'], 'hard')
      assert.match(textOf(pill), /17/)
      assert.equal(findAll(tabletMany.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-card').length, 0)
      pill.props.onClick()
      const expanded = tabletMany.render()
      const list = findOne(expanded, (n) => n.props?.['data-mobile-nav'] === 'compat-list')
      assert.equal(findAll(list, (n) => n.props?.['data-mobile-nav'] === 'compat-item').length, 17)
    } finally {
      tabletMany.cleanup()
    }
  }

  // Non-gateway local-only phone/tablet derives local compat warnings from client-config without fetching remote-status.
  {
    const localOnlyPhone = await runMobileScenario({
      phone: true,
      viaGateway: false,
      clientConfigBody: {
        role: 'host',
        hideInactiveRemoteWorkspaces: true,
        localDshVersion: '0.2.3',
        localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.0', adapted: true }],
      },
      remoteStatusBody: {
        state: 'unpaired',
        closed: {},
        bridgedPlugins: [],
        servers: {},
      },
    })
    try {
      assert.equal(
        localOnlyPhone.fetchedUrls.includes('/_dsh/zen-remote/client/remote-status'),
        false,
        'local-only non-gateway phone must not fetch /client/remote-status on initial render',
      )
      const pill = findOne(localOnlyPhone.tree, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')
      assert.ok(pill, 'local sunset warnings render from client-config')
      assert.equal(pill.props['data-severity'], 'soft')
      assert.match(textOf(pill), /2/)

      const wsSwitch = findOne(localOnlyPhone.tree, (n) => n.props?.['data-mobile-nav'] === 'ws-switch')
      wsSwitch.props.onClick()
      const sheetOpenImmediate = localOnlyPhone.render()
      assert.ok(
        findOne(sheetOpenImmediate, (n) => n.props?.['data-mobile-nav'] === 'compat-pill'),
        'local warnings stay stable immediately when opening filter sheet',
      )
      await new Promise((r) => setTimeout(r, 15))
      const sheetOpenResolved = localOnlyPhone.render()
      assert.ok(
        findOne(sheetOpenResolved, (n) => n.props?.['data-mobile-nav'] === 'compat-pill'),
        'local warnings stay stable after remote-status resolves even if remote-status omits local fields',
      )
      const mask = findOne(sheetOpenResolved, (n) => n.props?.['data-mobile-nav'] === 'home-sheet-mask')
      mask.props.onClick()
      const sheetClosed = localOnlyPhone.render()
      assert.ok(
        findOne(sheetClosed, (n) => n.props?.['data-mobile-nav'] === 'compat-pill'),
        'local warnings remain visible after closing filter sheet',
      )
    } finally {
      localOnlyPhone.cleanup()
    }

    const localOnlyTablet = await runMobileScenario({
      phone: false,
      tablet: true,
      viaGateway: false,
      clientConfigBody: {
        role: 'host',
        hideInactiveRemoteWorkspaces: true,
        localDshVersion: '0.2.3',
        localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.0', adapted: true }],
      },
    })
    try {
      assert.equal(
        localOnlyTablet.fetchedUrls.includes('/_dsh/zen-remote/client/remote-status'),
        false,
        'local-only non-gateway tablet must not fetch /client/remote-status',
      )
      const wrap = findOne(localOnlyTablet.tree, (n) => n.props?.['data-mobile-nav'] === 'tablet-compat-wrap')
      assert.ok(wrap)
      const pill = findOne(wrap, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')
      assert.ok(pill)
      assert.match(textOf(pill), /2/)
    } finally {
      localOnlyTablet.cleanup()
    }
  }
})

test('HOME_CSS bounds compat-list internal scroll and anchors tablet-compat-wrap at top-right away from composer', () => {
  const mobileCompatEnd = HOME_CSS.indexOf('@media (max-width: 767px)')
  const tabletStart = HOME_CSS.indexOf('@media (min-width: 768px) and (max-width: 1023px)')
  assert.ok(mobileCompatEnd > 0 && tabletStart > mobileCompatEnd)

  const sharedBlock = HOME_CSS.slice(0, mobileCompatEnd)
  const listMatch = /\[data-mobile-nav="compat-list"\]\s*\{([^}]*)\}/.exec(sharedBlock)
  assert.ok(listMatch)
  assert.match(listMatch[1], /max-height:\s*min\(260px,\s*34vh\);/)
  assert.match(listMatch[1], /overflow-y:\s*auto;/)
  assert.match(listMatch[1], /overscroll-behavior:\s*contain;/)
  assert.match(listMatch[1], /min-height:\s*0;/)

  const boxMatch = /\[data-mobile-nav="compat-card"\]\s*\{([^}]*)\}/.exec(sharedBlock)
  assert.ok(boxMatch)
  assert.match(boxMatch[1], /max-height:\s*45vh;/)
  assert.match(boxMatch[1], /min-height:\s*0;/)

  const hardPillMatch = /\[data-mobile-nav="compat-pill"\]\[data-severity="hard"\]\s*\{([^}]*)\}/.exec(sharedBlock)
  assert.ok(hardPillMatch)
  assert.match(hardPillMatch[1], /--zr-n-danger-border/)
  assert.match(hardPillMatch[1], /--dsw-alias-state-error-primary/)
  assert.match(hardPillMatch[1], /--zr-danger/)

  const tabletBlock = HOME_CSS.slice(tabletStart)
  const tabletWrapMatch = /\[data-mobile-nav="tablet-compat-wrap"\]\s*\{([^}]*)\}/.exec(tabletBlock)
  assert.ok(tabletWrapMatch)
  assert.match(tabletWrapMatch[1], /top:\s*calc\(var\(--mnav-sat,\s*0px\)\s*\+\s*56px\);/)
  assert.match(tabletWrapMatch[1], /right:\s*16px;/)
  assert.match(tabletWrapMatch[1], /bottom:\s*auto;/)
  assert.match(tabletWrapMatch[1], /max-height:\s*calc\(100vh\s*-\s*96px\);/)
  assert.doesNotMatch(tabletWrapMatch[1], /bottom:\s*(?:calc\([^;]*16px|16px)/)
  assert.match(tabletWrapMatch[1], /pointer-events:\s*none;/)
  assert.doesNotMatch(tabletWrapMatch[1], /pointer-events:\s*auto;/)

  const tabletInnerWrapMatch = /\[data-mobile-nav="tablet-compat-wrap"\]\s+\[data-mobile-nav="compat-soft-wrap"\],\s*\[data-mobile-nav="tablet-compat-wrap"\]\s+\[data-mobile-nav="compat-hard-wrap"\]\s*\{([^}]*)\}/.exec(tabletBlock)
  assert.ok(tabletInnerWrapMatch)
  assert.match(tabletInnerWrapMatch[1], /pointer-events:\s*none;/)

  const tabletPillMatch = /\[data-mobile-nav="tablet-compat-wrap"\]\s+\[data-mobile-nav="compat-pill"\]\s*\{([^}]*)\}/.exec(tabletBlock)
  assert.ok(tabletPillMatch)
  assert.match(tabletPillMatch[1], /pointer-events:\s*auto;/)

  const tabletBoxMatch = /\[data-mobile-nav="tablet-compat-wrap"\]\s+\[data-mobile-nav="compat-card"\]\s*\{([^}]*)\}/.exec(tabletBlock)
  assert.ok(tabletBoxMatch)
  assert.match(tabletBoxMatch[1], /pointer-events:\s*auto;/)

  const tabletListMatch = /\[data-mobile-nav="tablet-compat-wrap"\]\s+\[data-mobile-nav="compat-list"\]\s*\{([^}]*)\}/.exec(tabletBlock)
  assert.ok(tabletListMatch)
  assert.match(tabletListMatch[1], /max-height:\s*min\(280px,\s*calc\(100vh\s*-\s*220px\)\);/)

  const phoneBlock = HOME_CSS.slice(mobileCompatEnd, tabletStart)
  const phoneWrapMatch = /\[data-mobile-nav="compat-soft-wrap"\],\s*\[data-mobile-nav="compat-hard-wrap"\]\s*\{([^}]*)\}/.exec(phoneBlock)
  assert.ok(phoneWrapMatch)
  assert.match(phoneWrapMatch[1], /align-items:\s*stretch;/)
  const phonePillMatch = /\[data-mobile-nav="compat-pill"\]\s*\{([^}]*)\}/.exec(phoneBlock)
  assert.ok(phonePillMatch)
  assert.match(phonePillMatch[1], /width:\s*100%;/)
  assert.match(phonePillMatch[1], /display:\s*flex;/)
  const phonePillTextMatch = /\[data-mobile-nav="compat-pill-text"\]\s*\{([^}]*)\}/.exec(phoneBlock)
  assert.ok(phonePillTextMatch)
  assert.match(phonePillTextMatch[1], /flex:\s*1 1 auto;/)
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
  const warnings = deriveCompatWarningsFromRemoteStatus(view)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].kind, 'remote_dsh_deprecated')
})

test('custom compatPolicy dynamically changes verdicts, triggers, snooze fingerprints, and propagates across remote-status, MobileHome, and SettingsSection', async (t) => {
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

  const defaultWarnings = deriveCompatWarnings({
    localDshVersion: '0.3.0',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.35.0' }],
  })
  assert.deepEqual(defaultWarnings, [])

  const overriddenWarnings = deriveCompatWarnings({
    localDshVersion: '0.3.0',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.35.0' }],
    compatPolicy: customPolicy,
  })
  assert.deepEqual(overriddenWarnings.map((w) => w.kind), ['dsh_deprecated', 'plugin_deprecated'])
  assert.equal(overriddenWarnings[0].nextMinSupported, '0.4.0')
  assert.equal(overriddenWarnings[0].nextMinTrigger, '0.6.0-rc')
  assert.equal(overriddenWarnings[1].nextMinSupported, '0.36.0')
  assert.equal(overriddenWarnings[1].nextMinTrigger, '0.6.5-rc')

  const sessionStore = makeMemoryStorage()
  const localStore = makeMemoryStorage()
  const now = 1_700_000_000_000
  snoozeCompatWarningsSession(overriddenWarnings, sessionStore)
  snoozeCompatWarnings7Days(overriddenWarnings, now, localStore)
  assert.equal(filterVisibleCompatWarnings(overriddenWarnings, now + 1000, sessionStore, localStore).visibleSoft.length, 0)

  const shiftedTriggerPolicy = {
    ...customPolicy,
    dsh: { ...customPolicy.dsh, nextMinTrigger: '0.7.0-rc' },
  }
  const shiftedWarnings = deriveCompatWarnings({
    localDshVersion: '0.3.0',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.35.0' }],
    compatPolicy: shiftedTriggerPolicy,
  })
  const visibleAfterShift = filterVisibleCompatWarnings(shiftedWarnings, now + 1000, sessionStore, localStore)
  assert.equal(visibleAfterShift.visibleSoft.length, 1, 'changing nextMinTrigger changes fingerprint and resurfaces snoozed warning')
  assert.equal(visibleAfterShift.visibleSoft[0].kind, 'dsh_deprecated')

  const remoteView = parseRemoteStatusBody({
    state: 'online',
    serverName: 'Studio',
    closed: {},
    bridgedPlugins: ['dsh-better-sidebar'],
    compatPolicy: customPolicy,
    servers: {
      aaaa1111: {
        state: 'online',
        serverName: 'Studio',
        bridgedPlugins: ['dsh-better-sidebar'],
        dshVersion: '0.2.3',
        pluginBridge: [{
          plugin: 'dsh-better-sidebar',
          bridged: true,
          localVersion: '0.35.0',
          serverVersion: '0.35.0',
        }],
      },
    },
  }, now)
  const remoteWarnings = deriveCompatWarningsFromRemoteStatus(remoteView)
  assert.equal(remoteWarnings.some((w) => w.kind === 'remote_dsh_unsupported' && w.severity === 'hard'), true)
  assert.equal(
    remoteWarnings.some((w) => w.kind === 'remote_plugin_deprecated' && w.nextMinTrigger === '0.6.5-rc'),
    true,
  )
  const sessionBanner = deriveSessionHardCompatBanner(remoteView, 'zr~aaaa1111~sess-1')
  assert.equal(sessionBanner?.kind, 'remote_dsh_unsupported')
  assert.equal(sessionBanner?.nextMinSupported, '0.3.0')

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

  const memLocal = makeMemoryStorage()
  const memSession = makeMemoryStorage()
  const winMobile = {
    location: { origin: 'https://pwa.example.test', href: 'https://pwa.example.test/' },
    matchMedia: (q) => ({ matches: q === '(max-width: 767px)', addEventListener() {}, removeEventListener() {} }),
    localStorage: memLocal,
    sessionStorage: memSession,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true },
    confirm: () => true,
  }
  Object.defineProperty(globalThis, 'document', {
    value: {
      referrer: '',
      visibilityState: 'visible',
      documentElement: { dataset: {} },
      body: {},
      head: { appendChild() {}, querySelector: () => null },
      querySelector: () => null,
      addEventListener() {},
      removeEventListener() {},
    },
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'localStorage', { value: memLocal, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'location', { value: winMobile.location, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'history', { value: { pushState() {}, replaceState() {}, back() {} }, configurable: true, writable: true })
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target === '/_dsh/mobile-nav/client-config') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          localDshVersion: '0.2.3',
          localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.35.0' }],
          compatPolicy: customPolicy,
        }),
      }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  const mobileRuntime = createHookRuntime()
  const mobileMods = loadClientModules({ home: './client/MobileHome.js' }, {
    react: mobileRuntime.react,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  }, winMobile)
  const storeState = { view: 'home', workspace: 'all' }
  const renderMobile = () => mobileRuntime.render(mobileMods.home.MobileHome, {
    useStore: (sel) => sel(storeState),
    useSessions: (sel) => sel({ ids: [], byId: {}, phase: 'ready' }),
    useWorkspaces: (sel) => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }),
    useSessionPendingInteraction: (sel) => sel(new Map()),
    useConnectionState: (sel) => sel('connected'),
    actions: { filter() {}, show(v) { storeState.view = v } },
    openSession() {},
    startSession() {},
    downloadSessionLog() {},
    archiveSession: async () => {},
    t: makeTranslator(en),
  })
  try {
    renderMobile()
    await new Promise((r) => setTimeout(r, 15))
    const tree = renderMobile()
    const pill = findOne(tree, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')
    assert.ok(pill, 'MobileHome must apply custom compatPolicy from client-config')
    assert.equal(pill.props['data-severity'], 'hard')
    pill.props.onClick()
    const expanded = renderMobile()
    const card = findOne(expanded, (n) => n.props?.['data-mobile-nav'] === 'compat-card')
    assert.ok(card)
    const cardText = textOf(card)
    assert.match(cardText, /DSH v0\.2\.3/)
    assert.match(cardText, /0\.6\.5-rc/)
  } finally {
    mobileRuntime.cleanup()
  }

  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.endsWith('/client/status')) {
      return new Response(JSON.stringify({
        state: 'connected',
        localDshVersion: '0.3.0',
        localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.35.0', adapted: true }],
        compatPolicy: customPolicy,
        servers: [{
          entryId: 'e1',
          serverId: 'aaaa1111',
          serverUrl: 'http://192.168.1.10:3088',
          serverName: 'Studio',
          displayName: 'Studio',
          state: 'online',
          dshVersion: '0.4.0',
          pluginBridge: [{
            plugin: 'dsh-better-sidebar',
            bridged: true,
            localVersion: '0.35.0',
            serverVersion: '0.36.0',
            compatibility: 'backend-identical',
          }],
        }],
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const settingsRuntime = createHookRuntime({ expand: new Set(['SettingsSectionPage', 'BridgeDiagnosticRow']) })
  const winSettings = {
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
  const settingsMod = loadClientModule('./client/settings/SettingsSection.js', {
    react: settingsRuntime.react,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: (p) => ({ type: 'Button', props: p }),
      Switch: (p) => ({ type: 'Switch', props: p }),
      SettingsValueField: (p) => ({ type: 'SettingsValueField', props: p }),
      SettingsForm: (p) => ({ type: 'SettingsForm', props: p }),
    },
  }, winSettings)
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
  const renderSettings = () => settingsRuntime.render(() => settingsMod.SettingsSection({
    view: 'detail',
    config: form,
    shares,
    t: makeTranslator(en),
  }))
  try {
    await settingsRuntime.settle(renderSettings, 10)
    const tree = renderSettings()
    const fullText = textOf(tree)
    assert.match(fullText, /0\.6\.0-rc/, 'SettingsSection compat card must render overridden DSH nextMinTrigger')
    assert.match(fullText, /0\.6\.5-rc/, 'BridgeDiagnosticRow sunset copy must render overridden betterSidebar nextMinTrigger')
    assert.match(fullText, /0\.36\.0/, 'BridgeDiagnosticRow sunset copy must render overridden betterSidebar nextMinSupported')
  } finally {
    settingsRuntime.cleanup()
    form.dispose()
  }
})

test('MF-01..MF-04: remote adapter unsupported hard banner, MIN/SUNSET snooze reset, and local MobileHome client-config refresh', async (t) => {
  const now = 1_700_000_000_000

  // MF-01: remote better-sidebar bridged via patch-drift below raised minSupported surfaces hard warning, session banner, and Settings diagnostic.
  const strictBsPolicy = {
    dsh: { minSupported: '0.2.1-alpha.2', sunsetBefore: '0.3.0', nextMinSupported: '0.3.0', nextMinTrigger: '0.5.0-rc' },
    adapters: {
      'dsh-better-sidebar': { plugin: 'dsh-better-sidebar', minSupported: '0.34.1', sunsetBefore: '0.34.1', nextMinSupported: '0.34.1', nextMinTrigger: '0.5.0-rc' },
    },
  }
  const remoteUnsupportedView = parseRemoteStatusBody({
    state: 'online',
    serverName: 'Studio',
    closed: {},
    bridgedPlugins: ['dsh-better-sidebar'],
    compatPolicy: strictBsPolicy,
    servers: {
      aaaa1111: {
        state: 'online',
        serverName: 'Studio',
        bridgedPlugins: ['dsh-better-sidebar'],
        dshVersion: '0.4.0',
        pluginBridge: [{
          plugin: 'dsh-better-sidebar',
          bridged: true,
          localVersion: '0.34.1',
          serverVersion: '0.34.0',
          compatibility: 'patch-drift',
        }],
      },
    },
  }, now)
  const remoteWarnings = deriveCompatWarningsFromRemoteStatus(remoteUnsupportedView)
  const hardRemotePlugin = remoteWarnings.find(
    (w) => w.kind === 'remote_plugin_deprecated' && w.severity === 'hard' && w.reason === 'unsupported',
  )
  assert.ok(hardRemotePlugin, 'remote adapter below dynamic minSupported must emit a hard warning')
  assert.equal(hardRemotePlugin.nextMinSupported, '0.34.1')
  const zhCopy = formatCompatWarningCopy(hardRemotePlugin, makeTranslator(zh))
  const enCopy = formatCompatWarningCopy(hardRemotePlugin, makeTranslator(en))
  assert.match(zhCopy.title, /不再受支持/)
  assert.match(zhCopy.detail, /v0\.34\.1/)
  assert.match(enCopy.title, /unsupported dsh-better-sidebar v0\.34\.0/)
  assert.match(enCopy.detail, /v0\.34\.1/)
  const sessionBanner = deriveSessionHardCompatBanner(remoteUnsupportedView, 'zr~aaaa1111~sess1')
  assert.equal(
    sessionBanner,
    undefined,
    'session hard banner only surfaces remote_dsh_unsupported, keeping plugin warnings out of chat composer',
  )

  // MF-02: changing only minSupported or only sunsetBefore resets snoozed soft warnings.
  const basePolicy = {
    dsh: { minSupported: '0.2.1-alpha.2', sunsetBefore: '0.3.0', nextMinSupported: '0.3.0', nextMinTrigger: '0.5.0-rc' },
    adapters: {
      'dsh-better-sidebar': { plugin: 'dsh-better-sidebar', minSupported: '0.25.0', sunsetBefore: '0.34.0', nextMinSupported: '0.34.0', nextMinTrigger: '0.5.0-rc' },
    },
  }
  const initialSoft = deriveCompatWarnings({
    localDshVersion: '0.2.3',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.0' }],
    compatPolicy: basePolicy,
  })
  const sessionStore = makeMemoryStorage()
  const localStore = makeMemoryStorage()
  snoozeCompatWarningsSession(initialSoft, sessionStore)
  snoozeCompatWarnings7Days(initialSoft, now, localStore)
  assert.equal(filterVisibleCompatWarnings(initialSoft, now + 1000, sessionStore, localStore).visibleSoft.length, 0)

  const minOnlyShifted = deriveCompatWarnings({
    localDshVersion: '0.2.3',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.0' }],
    compatPolicy: {
      ...basePolicy,
      dsh: { ...basePolicy.dsh, minSupported: '0.2.2' },
    },
  })
  assert.equal(
    filterVisibleCompatWarnings(minOnlyShifted, now + 1000, sessionStore, localStore).visibleSoft.length,
    1,
    'changing only DSH minSupported must change fingerprint and reset snooze',
  )

  const sunsetOnlyShifted = deriveCompatWarnings({
    localDshVersion: '0.2.3',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.33.0' }],
    compatPolicy: {
      ...basePolicy,
      adapters: {
        ...basePolicy.adapters,
        'dsh-better-sidebar': { ...basePolicy.adapters['dsh-better-sidebar'], sunsetBefore: '0.33.5' },
      },
    },
  })
  assert.equal(
    filterVisibleCompatWarnings(sunsetOnlyShifted, now + 1000, sessionStore, localStore).visibleSoft.length,
    1,
    'changing only adapter sunsetBefore must change fingerprint and reset snooze',
  )

  // MF-01 SettingsSection BridgeDiagnosticRow unsupported line + MF-03 local MobileHome live refresh on visibilitychange & reconnect.
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const savedFetch = globalThis.fetch
  const savedLocalStorage = globalThis.localStorage
  const savedLocation = globalThis.location
  const savedHistory = globalThis.history
  t.after(() => {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
    globalThis.fetch = savedFetch
    if (savedLocalStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = savedLocalStorage
    if (savedLocation === undefined) delete globalThis.location
    else globalThis.location = savedLocation
    if (savedHistory === undefined) delete globalThis.history
    else globalThis.history = savedHistory
  })

  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.endsWith('/client/status')) {
      return new Response(JSON.stringify({
        state: 'connected',
        localDshVersion: '0.4.0',
        compatPolicy: strictBsPolicy,
        servers: [{
          entryId: 'e1',
          serverId: 'aaaa1111',
          serverUrl: 'http://192.168.1.10:3088',
          serverName: 'Studio',
          displayName: 'Studio',
          state: 'online',
          dshVersion: '0.4.0',
          pluginBridge: [{
            plugin: 'dsh-better-sidebar',
            bridged: true,
            localVersion: '0.34.1',
            serverVersion: '0.34.0',
            compatibility: 'patch-drift',
          }],
        }],
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const settingsRuntime = createHookRuntime({ expand: new Set(['SettingsSectionPage', 'BridgeDiagnosticRow']) })
  const winSettings = {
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
  const settingsMod = loadClientModule('./client/settings/SettingsSection.js', {
    react: settingsRuntime.react,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: (p) => ({ type: 'Button', props: p }),
      Switch: (p) => ({ type: 'Switch', props: p }),
      SettingsValueField: (p) => ({ type: 'SettingsValueField', props: p }),
      SettingsForm: (p) => ({ type: 'SettingsForm', props: p }),
    },
  }, winSettings)
  const form = new ZenRemoteSettingsForm({
    getSnapshot: () => ({ status: 'ready', value: { role: 'client' }, base: {}, user: { role: 'client' }, revision: 1, writable: true }),
    subscribe: () => () => {},
    mutate: async () => true,
  })
  const shares = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, role: 'client', entries: [] }),
    unshare: async () => ({ ok: true }),
    unshareAll: async () => ({ ok: true }),
  }
  const renderSettings = () => settingsRuntime.render(() => settingsMod.SettingsSection({
    view: 'detail',
    config: form,
    shares,
    t: makeTranslator(en),
  }))
  try {
    await settingsRuntime.settle(renderSettings, 10)
    const tree = renderSettings()
    assert.match(textOf(tree), /Remote host v0\.34\.0 is no longer supported\. Upgrade to v0\.34\.1\+/)
  } finally {
    settingsRuntime.cleanup()
    form.dispose()
  }

  // MF-03: pure local phone home refreshes client-config on visibilitychange and host reconnect without polling remote-status.
  const winListeners = new Map()
  const docListeners = new Map()
  const memLocal = makeMemoryStorage()
  const memSession = makeMemoryStorage()
  const winMobile = {
    innerWidth: 390,
    innerHeight: 844,
    matchMedia: (q) => ({ matches: q.includes('767px'), addEventListener() {}, removeEventListener() {} }),
    addEventListener(type, fn) {
      const set = winListeners.get(type) ?? new Set()
      set.add(fn)
      winListeners.set(type, set)
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn)
    },
    dispatchEvent() { return true },
    location: { pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1:3080', href: 'http://127.0.0.1:3080/' },
    localStorage: memLocal,
    sessionStorage: memSession,
    navigator: { onLine: true },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  }
  const fakeDoc = {
    visibilityState: 'visible',
    documentElement: { setAttribute() {}, removeAttribute() {}, style: { setProperty() {} } },
    body: {},
    head: { appendChild() {}, querySelector: () => null },
    querySelector: () => null,
    addEventListener(type, fn) {
      const set = docListeners.get(type) ?? new Set()
      set.add(fn)
      docListeners.set(type, set)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
  }
  Object.defineProperty(globalThis, 'window', { value: winMobile, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'localStorage', { value: memLocal, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'location', { value: winMobile.location, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'history', { value: { pushState() {}, replaceState() {}, back() {} }, configurable: true, writable: true })

  let activePolicy = basePolicy
  let configShouldFail = false
  let configFetchCount = 0
  const seenUrls = []
  globalThis.fetch = async (url) => {
    const target = String(url)
    seenUrls.push(target)
    if (target === '/_dsh/mobile-nav/client-config') {
      configFetchCount += 1
      if (configShouldFail) return { ok: false, status: 503, json: async () => ({}) }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          localDshVersion: '0.2.3',
          compatPolicy: activePolicy,
        }),
      }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  const mobileRuntime = createHookRuntime()
  const mobileMods = loadClientModules({ home: './client/MobileHome.js' }, {
    react: mobileRuntime.react,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  }, winMobile)
  const storeState = { view: 'home', workspace: 'all' }
  let connState = 'connected'
  const renderMobile = () => mobileRuntime.render(mobileMods.home.MobileHome, {
    useStore: (sel) => sel(storeState),
    useSessions: (sel) => sel({ ids: [], byId: {}, phase: 'ready' }),
    useWorkspaces: (sel) => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }),
    useSessionPendingInteraction: (sel) => sel(new Map()),
    useConnectionState: (sel) => sel(connState),
    actions: { filter() {}, show(v) { storeState.view = v } },
    openSession() {},
    startSession() {},
    downloadSessionLog() {},
    archiveSession: async () => {},
    t: makeTranslator(en),
  })
  try {
    renderMobile()
    await new Promise((r) => setTimeout(r, 15))
    const initialTree = renderMobile()
    assert.equal(configFetchCount, 1)
    assert.equal(seenUrls.includes('/_dsh/zen-remote/client/remote-status'), false)
    assert.equal(findOne(initialTree, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')?.props['data-severity'], 'soft')

    // Host restarts with stricter minSupported; returning tab to foreground refreshes config to hard banner.
    activePolicy = {
      ...basePolicy,
      dsh: { minSupported: '0.3.0', sunsetBefore: '0.3.0', nextMinSupported: '0.3.0', nextMinTrigger: '0.5.0-rc' },
    }
    fakeDoc.visibilityState = 'visible'
    for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn({ type: 'visibilitychange' })
    await new Promise((r) => setTimeout(r, 15))
    const afterVis = renderMobile()
    assert.equal(configFetchCount, 2)
    assert.equal(findOne(afterVis, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')?.props['data-severity'], 'hard')

    // Transient 503 during a later refresh preserves the last known good hard chip.
    configShouldFail = true
    for (const fn of [...(winListeners.get('focus') ?? [])]) fn({ type: 'focus' })
    await new Promise((r) => setTimeout(r, 15))
    const afterFail = renderMobile()
    assert.equal(findOne(afterFail, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')?.props['data-severity'], 'hard')

    // Reconnect after host restart refreshes back to soft policy when host relaxes minSupported.
    configShouldFail = false
    activePolicy = basePolicy
    connState = 'disconnected'
    renderMobile()
    connState = 'connected'
    renderMobile()
    await new Promise((r) => setTimeout(r, 15))
    const afterReconnect = renderMobile()
    assert.equal(findOne(afterReconnect, (n) => n.props?.['data-mobile-nav'] === 'compat-pill')?.props['data-severity'], 'soft')
    assert.equal(seenUrls.includes('/_dsh/zen-remote/client/remote-status'), false)
  } finally {
    mobileRuntime.cleanup()
  }
})

test('MF-03-R1: out-of-order client-config responses and initial connecting->connected never drop hard warnings on phone or tablet', async (t) => {
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const savedFetch = globalThis.fetch
  const savedLocalStorage = globalThis.localStorage
  const savedLocation = globalThis.location
  const savedHistory = globalThis.history
  t.after(() => {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
    globalThis.fetch = savedFetch
    if (savedLocalStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = savedLocalStorage
    if (savedLocation === undefined) delete globalThis.location
    else globalThis.location = savedLocation
    if (savedHistory === undefined) delete globalThis.history
    else globalThis.history = savedHistory
  })

  const softPolicy = {
    dsh: { minSupported: '0.2.1-alpha.2', sunsetBefore: '0.3.0', nextMinSupported: '0.3.0', nextMinTrigger: '0.5.0-rc' },
    adapters: {
      'dsh-better-sidebar': { plugin: 'dsh-better-sidebar', minSupported: '0.25.0', sunsetBefore: '0.34.0', nextMinSupported: '0.34.0', nextMinTrigger: '0.5.0-rc' },
    },
  }
  const hardPolicy = {
    ...softPolicy,
    dsh: { minSupported: '0.3.0', sunsetBefore: '0.3.0', nextMinSupported: '0.3.0', nextMinTrigger: '0.5.0-rc' },
  }
  const makeDeferred = () => {
    let resolve
    const promise = new Promise((r) => { resolve = r })
    return { promise, resolve }
  }
  const jsonOk = (policy) => ({
    ok: true,
    status: 200,
    json: async () => ({ localDshVersion: '0.2.3', compatPolicy: policy }),
  })
  const flush = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    await new Promise((r) => setTimeout(r, 10))
  }

  async function runViewportScenario({ width, height, mode }) {
    const winListeners = new Map()
    const docListeners = new Map()
    const memLocal = makeMemoryStorage()
    const memSession = makeMemoryStorage()
    const isPhone = width <= 767
    const win = {
      innerWidth: width,
      innerHeight: height,
      matchMedia: (q) => ({
        matches: isPhone ? q.includes('767px') : (q.includes('768px') && q.includes('1023px')),
        addEventListener() {},
        removeEventListener() {},
      }),
      addEventListener(type, fn) {
        const set = winListeners.get(type) ?? new Set()
        set.add(fn)
        winListeners.set(type, set)
      },
      removeEventListener(type, fn) {
        winListeners.get(type)?.delete(fn)
      },
      dispatchEvent(ev) {
        for (const fn of [...(winListeners.get(ev.type) ?? [])]) fn(ev)
        return true
      },
      location: { pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1:3080', href: 'http://127.0.0.1:3080/' },
      localStorage: memLocal,
      sessionStorage: memSession,
      navigator: { onLine: true },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
    }
    const fakeDoc = {
      visibilityState: 'visible',
      documentElement: { setAttribute() {}, removeAttribute() {}, style: { setProperty() {} } },
      body: {},
      head: { appendChild() {}, querySelector: () => null },
      querySelector: () => null,
      addEventListener(type, fn) {
        const set = docListeners.get(type) ?? new Set()
        set.add(fn)
        docListeners.set(type, set)
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn)
      },
    }
    Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'localStorage', { value: memLocal, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'location', { value: win.location, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'history', { value: { pushState() {}, replaceState() {}, back() {} }, configurable: true, writable: true })

    const pendingFetches = []
    globalThis.fetch = (url) => {
      if (String(url) === '/_dsh/mobile-nav/client-config') {
        const d = makeDeferred()
        pendingFetches.push(d)
        return d.promise
      }
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) })
    }

    const runtime = createHookRuntime()
    const mods = loadClientModules({
      home: './client/MobileHome.js',
      cfg: './client/client-config.js',
    }, {
      react: runtime.react,
      'react/jsx-runtime': makeJsxRuntime(),
      '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
    }, win)
    const storeState = { view: 'home', workspace: 'all' }
    let connState = 'connecting'
    const render = () => runtime.render(mods.home.MobileHome, {
      useStore: (sel) => sel(storeState),
      useSessions: (sel) => sel({ ids: [], byId: {}, phase: 'ready' }),
      useWorkspaces: (sel) => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }),
      useSessionPendingInteraction: (sel) => sel(new Map()),
      useConnectionState: (sel) => sel(connState),
      actions: { filter() {}, show(v) { storeState.view = v } },
      openSession() {},
      startSession() {},
      downloadSessionLog() {},
      archiveSession: async () => {},
      t: makeTranslator(en),
    })
    const assertHardVisible = async (label) => {
      const tree = render()
      const hardNode = findOne(tree, (n) => n.props?.['data-mobile-nav'] === 'compat-pill' && n.props?.['data-severity'] === 'hard')
      assert.ok(hardNode, `${label}: hard compat warning must stay visible (${width}px)`)
      const cachedCfg = await mods.cfg.clientConfig()
      assert.equal(cachedCfg.compatPolicy?.dsh.minSupported, '0.3.0', `${label}: cached policy must stay at 0.3.0 (${width}px)`)
    }

    try {
      // Initial connecting -> connected keeps single client-config fetch.
      render()
      assert.equal(pendingFetches.length, 1, 'initial mount issues 1 client-config fetch')
      connState = 'connected'
      render()
      assert.equal(pendingFetches.length, 1, 'first connecting->connected must not issue duplicate client-config fetch')

      if (mode === 'late-initial-soft' || mode === 'late-initial-503') {
        for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn({ type: 'visibilitychange' })
        assert.equal(pendingFetches.length, 2)
        pendingFetches[1].resolve(jsonOk(hardPolicy))
        await flush()
        await assertHardVisible(`${mode} after refresh`)

        // Stale initial fetch resolves late with soft or 503.
        pendingFetches[0].resolve(mode === 'late-initial-soft' ? jsonOk(softPolicy) : { ok: false, status: 503, json: async () => ({}) })
        await flush()
        await assertHardVisible(`${mode} after stale initial resolves`)
      } else if (mode === 'stale-refresh-after-notify') {
        pendingFetches[0].resolve(jsonOk(softPolicy))
        await flush()

        // Start a refresh that will resolve late with stale soft policy.
        for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn({ type: 'visibilitychange' })
        assert.equal(pendingFetches.length, 2)

        // Config change notification invalidates the in-flight refresh and triggers fresh load returning hard.
        mods.cfg.notifyClientConfigChanged()
        assert.equal(pendingFetches.length, 3)
        pendingFetches[2].resolve(jsonOk(hardPolicy))
        await flush()
        await assertHardVisible('after notifyClientConfigChanged hard load')

        // Stale pre-notification refresh resolves late with soft; must not revert UI or cache.
        pendingFetches[1].resolve(jsonOk(softPolicy))
        await flush()
        await assertHardVisible('after invalidated refresh resolves late')
      }
    } finally {
      runtime.cleanup()
    }
  }

  for (const vp of [{ width: 390, height: 844 }, { width: 820, height: 1180 }]) {
    for (const mode of ['late-initial-soft', 'late-initial-503', 'stale-refresh-after-notify']) {
      await runViewportScenario({ ...vp, mode })
    }
  }
})

test('virtual second adapter flows end-to-end through bridge status, warnings, warning copy fallback, and SettingsSection BridgeDiagnosticRow', async (t) => {
  const virtualPlugin = 'acme-virtual-adapter'
  const multiPolicy = {
    dsh: {
      minSupported: '0.2.1-alpha.2',
      sunsetBefore: '0.3.0',
      nextMinSupported: '0.3.0',
      nextMinTrigger: '0.5.0-rc',
    },
    adapters: {
      'dsh-better-sidebar': {
        plugin: 'dsh-better-sidebar',
        minSupported: '0.25.0',
        sunsetBefore: '0.34.0',
        nextMinSupported: '0.34.0',
        nextMinTrigger: '0.5.0-rc',
      },
      [virtualPlugin]: {
        plugin: virtualPlugin,
        minSupported: '1.0.0',
        sunsetBefore: '1.5.0',
        nextMinSupported: '1.5.0',
        nextMinTrigger: '0.9.0-rc',
      },
    },
  }

  const bridgeRows = derivePluginBridgeStatuses([
    {
      plugin: virtualPlugin,
      bridged: true,
      localVersion: '1.2.0',
      serverVersion: '0.9.0',
      compatibility: 'patch-drift',
    },
    {
      plugin: 'unconfigured-plugin',
      bridged: true,
      localVersion: '0.1.0',
      serverVersion: '0.1.0',
    },
  ], multiPolicy.adapters)
  assert.equal(bridgeRows[0].localSupport, 'deprecated')
  assert.equal(bridgeRows[0].serverSupport, 'unsupported')
  assert.equal(bridgeRows[1].localSupport, undefined)
  assert.equal(bridgeRows[1].serverSupport, undefined)

  const warnings = deriveCompatWarnings({
    localDshVersion: '0.4.0',
    localPlugins: [
      { plugin: virtualPlugin, version: '1.2.0', adapted: true },
      { plugin: 'unconfigured-plugin', version: '0.1.0' },
    ],
    servers: [{
      serverId: 'srv20001',
      serverName: 'Lab',
      state: 'online',
      dshVersion: '0.4.0',
      pluginBridge: bridgeRows,
    }],
    compatPolicy: multiPolicy,
  })
  const localVirtualWarn = warnings.find((w) => w.kind === 'plugin_deprecated' && w.plugin === virtualPlugin)
  const remoteVirtualWarn = warnings.find((w) => w.kind === 'remote_plugin_deprecated' && w.plugin === virtualPlugin)
  assert.ok(localVirtualWarn, 'virtual 2nd adapter local deprecated warning must be emitted')
  assert.equal(localVirtualWarn.severity, 'soft')
  assert.equal(localVirtualWarn.nextMinSupported, '1.5.0')
  assert.equal(localVirtualWarn.nextMinTrigger, '0.9.0-rc')
  assert.ok(remoteVirtualWarn, 'virtual 2nd adapter remote unsupported warning must be emitted')
  assert.equal(remoteVirtualWarn.severity, 'hard')
  assert.equal(remoteVirtualWarn.nextMinSupported, '1.0.0')

  const enCopy = formatCompatWarningCopy(localVirtualWarn, makeTranslator(en))
  assert.match(enCopy.title, /acme-virtual-adapter v1\.2\.0/)
  assert.match(enCopy.detail, /v1\.5\.0/)
  assert.match(enCopy.detail, /0\.9\.0-rc/)

  // Missing plugin & missing thresholds fall back to localized compat.pluginFallback and '?'.
  const fallbackCopyZh = formatCompatWarningCopy({
    id: 'local:plugin:missing',
    fingerprint: 'local:plugin:missing',
    severity: 'soft',
    kind: 'plugin_deprecated',
    localVersion: '1.0.0',
    canOpenPlugins: true,
  }, makeTranslator(zh))
  assert.match(fallbackCopyZh.title, /兼容插件/)
  assert.match(fallbackCopyZh.detail, /v\?/)
  const fallbackCopyEn = formatCompatWarningCopy({
    id: 'local:plugin:missing',
    fingerprint: 'local:plugin:missing',
    severity: 'hard',
    kind: 'plugin_deprecated',
    localVersion: '0.9.0',
    canOpenPlugins: true,
  }, makeTranslator(en))
  assert.match(fallbackCopyEn.title, /Plugin/)
  assert.match(fallbackCopyEn.detail, /v\?/)

  // SettingsSection BridgeDiagnosticRow renders virtual 2nd adapter window hints and stays silent for unconfigured plugins.
  const savedFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = savedFetch })
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/admin/status')) {
      return new Response(JSON.stringify({
        ok: true,
        dshVersion: '0.4.0',
        localPlugins: [],
        compatPolicy: multiPolicy,
        config: { values: { role: 'client' }, sources: {} },
        gateway: { running: false, devices: [], pairings: [] },
      }), { status: 200 })
    }
    if (u.includes('/client/status')) {
      return new Response(JSON.stringify({
        state: 'online',
        dshVersion: '0.4.0',
        localDshVersion: '0.4.0',
        localPlugins: [],
        compatPolicy: multiPolicy,
        servers: [{
          entryId: 'e1',
          serverId: 'srv20001',
          serverUrl: 'http://192.168.1.20:3088',
          serverName: 'Lab',
          displayName: 'Lab',
          state: 'online',
          dshVersion: '0.4.0',
          pluginBridge: [
            {
              plugin: virtualPlugin,
              bridged: true,
              localVersion: '1.2.0',
              serverVersion: '1.6.0',
              compatibility: 'backend-identical',
            },
            {
              plugin: 'unconfigured-plugin',
              bridged: true,
              localVersion: '0.1.0',
              serverVersion: '0.1.0',
            },
          ],
        }],
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const settingsRuntime = createHookRuntime({ expand: new Set(['SettingsSectionPage', 'BridgeDiagnosticRow']) })
  const winSettings = {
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
  const settingsMod = loadClientModule('./client/settings/SettingsSection.js', {
    react: settingsRuntime.react,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: (p) => ({ type: 'Button', props: p }),
      Switch: (p) => ({ type: 'Switch', props: p }),
      SettingsValueField: (p) => ({ type: 'SettingsValueField', props: p }),
      SettingsForm: (p) => ({ type: 'SettingsForm', props: p }),
    },
  }, winSettings)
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
  const renderSettings = () => settingsRuntime.render(() => settingsMod.SettingsSection({
    view: 'detail',
    config: form,
    shares,
    t: makeTranslator(en),
  }))
  try {
    await settingsRuntime.settle(renderSettings, 10)
    const tree = renderSettings()
    const diagnosticRows = findAll(
      tree,
      (node) => node?.props?.['data-zen-remote'] === 'bridge-diagnostic-row',
    )
    const virtualRow = diagnosticRows.find((node) => node?.props?.['data-plugin'] === virtualPlugin)
    assert.ok(virtualRow, 'BridgeDiagnosticRow must render a dedicated row for the virtual 2nd adapter')
    const virtualRowText = textOf(virtualRow)
    assert.match(virtualRowText, /acme-virtual-adapter/, 'virtual 2nd adapter row must render plugin name')
    assert.match(virtualRowText, /1\.5\.0/, 'virtual 2nd adapter row must render its nextMinSupported')
    assert.match(virtualRowText, /0\.9\.0-rc/, 'virtual 2nd adapter row must render its nextMinTrigger')

    const unconfiguredRow = diagnosticRows.find((node) => node?.props?.['data-plugin'] === 'unconfigured-plugin')
    assert.ok(unconfiguredRow, 'BridgeDiagnosticRow must render a row for unconfigured-plugin')
    const unconfiguredRowText = textOf(unconfiguredRow)
    assert.match(unconfiguredRowText, /unconfigured-plugin/)
    assert.doesNotMatch(unconfiguredRowText, /0\.25\.0|0\.34\.0|0\.5\.0-rc|1\.0\.0|1\.5\.0|0\.9\.0-rc/, 'unconfigured plugin must not inherit any other plugin compat window')
    assert.equal(findAll(unconfiguredRow, (node) => node?.type === 'p').length, 1, 'unconfigured plugin row must render only the status line without unsupported/sunset hints')
  } finally {
    settingsRuntime.cleanup()
    form.dispose()
  }
})

test('mixed old/new host and page compatPolicy wire payloads preserve hard blocking warnings in both directions (M1)', async () => {
  const { resolveCompatPolicy, serializeCompatPolicyBundle, evaluateAdapterSupport } = await import('../src/compat-policy.ts')
  const custom = resolveCompatPolicy({ ZR_COMPAT_BETTER_SIDEBAR_MIN: '0.34.1' })

  // Direction A: Old host emits `{ dsh, betterSidebar }` without `adapters` -> new page parses remote-status & derives hard warning.
  const oldHostBody = {
    state: 'online',
    localDshVersion: '0.4.0',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.34.1', adapted: true }],
    compatPolicy: {
      dsh: custom.dsh,
      betterSidebar: custom.adapters['dsh-better-sidebar'],
    },
    servers: {
      srv1: {
        state: 'online',
        serverName: 'OldHost',
        dshVersion: '0.4.0',
        bridgedPlugins: ['dsh-better-sidebar'],
        pluginBridge: [{
          plugin: 'dsh-better-sidebar',
          bridged: true,
          localVersion: '0.34.1',
          serverVersion: '0.34.0',
          compatibility: 'patch-drift',
        }],
      },
    },
  }
  const parsedFromOldHost = parseRemoteStatusBody(oldHostBody, 1_700_000_000_000)
  assert.equal(parsedFromOldHost.servers.srv1.pluginBridge[0].serverSupport, 'unsupported')
  const warningsFromOldHost = deriveCompatWarningsFromRemoteStatus(parsedFromOldHost)
  assert.ok(
    warningsFromOldHost.some((w) => w.severity === 'hard' && w.kind === 'remote_plugin_deprecated' && w.reason === 'unsupported' && w.plugin === 'dsh-better-sidebar' && w.nextMinSupported === '0.34.1'),
    'new page reading old host response must preserve hard blocking warning',
  )

  // Direction B: New host serializes `{ dsh, adapters, betterSidebar }` -> old page reading only `raw.betterSidebar` still sees unsupported.
  const wireFromNewHost = serializeCompatPolicyBundle(custom)
  assert.ok(wireFromNewHost.betterSidebar && typeof wireFromNewHost.betterSidebar === 'object')
  assert.equal(evaluateAdapterSupport('0.34.0', wireFromNewHost.betterSidebar), 'unsupported')
  assert.equal(evaluateAdapterSupport('0.34.1', wireFromNewHost.betterSidebar), 'supported')
  assert.equal(wireFromNewHost.betterSidebar.minSupported, '0.34.1')
})
