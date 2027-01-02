import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import * as vmMod from 'node:vm'

import {
  buildMobileWorkspaceGroups,
  resolveMobileTopBarWorkspace,
  shouldSubscribeRemoteWorkspaceStatus,
} from '../src/client/mobile-workspace-list.ts'
import { A11Y_TOKENS_CSS } from '../src/client/styles/a11y-tokens.css.ts'
import { HOME_CSS } from '../src/client/styles/home.css.ts'
import { LAYOUT_CSS } from '../src/client/styles/layout.css.ts'
import { WORKSPACE_DIALOGS_CSS } from '../src/client/styles/workspace-dialogs.css.ts'
import { MOBILE_CSS } from '../src/client/styles/index.ts'
import { en, zh } from '../src/client/locales.ts'
import { SESSION_LIST_CACHE_KEY } from '../src/client/session-list-cache.ts'
import {
  createHookRuntime as createBaseHookRuntime,
  findAll,
  findOne,
  loadClientModules,
  makeJsxRuntime,
  textOf,
} from './helpers/client-bundle-harness.mjs'

const ROOT = join(import.meta.dirname, '..')
const WORKSPACE_TITLE_STORAGE_KEY = 'dsh-mobile-nav.workspace-title'

const SERVER_IDS = {
  online: 'a1b2c3d4',
  offline: 'b2c3d4e5',
  mismatch: 'c3d4e5f6',
  revoked: 'd4e5f6a7',
  unpaired: 'e5f6a7b8',
  missing: 'f6a7b8c9',
}

function statusView() {
  return {
    state: 'online',
    versionMismatch: false,
    serverName: 'mac-mini',
    closed: {},
    bridgedPlugins: [],
    servers: {
      [SERVER_IDS.online]: { state: 'online', versionMismatch: false, serverName: 'mac-mini', bridgedPlugins: [] },
      [SERVER_IDS.offline]: { state: 'offline', versionMismatch: false, serverName: 'mac-mini', bridgedPlugins: [] },
      [SERVER_IDS.mismatch]: { state: 'online', versionMismatch: true, serverName: 'mac-mini', bridgedPlugins: [] },
      [SERVER_IDS.revoked]: { state: 'revoked', versionMismatch: false, serverName: 'mac-mini', bridgedPlugins: [] },
      [SERVER_IDS.unpaired]: { state: 'unpaired', versionMismatch: false, serverName: 'mac-mini', bridgedPlugins: [] },
    },
    hasServersMap: true,
    asOf: 0,
  }
}

// ---------------------------------------------------------------------------
// Pure list shaping helpers
// ---------------------------------------------------------------------------

test('buildMobileWorkspaceGroups splits mixed local/remote lists and localizes the header', () => {
  const view = statusView()
  const items = [
    { workspaceId: 'local-1', title: '本地项目' },
    { workspaceId: `zr~${SERVER_IDS.online}~ws-1`, title: 'mac-mini · 零星杂活' },
    { workspaceId: 'local-2', title: '另一个本地' },
    { workspaceId: `zr~${SERVER_IDS.offline}~ws-2`, title: 'Studio2 · Project A（离线）' },
  ]

  const zhGroups = buildMobileWorkspaceGroups({ items, statusView: view, lang: 'zh' })
  assert.deepEqual(zhGroups.local.map((row) => [row.kind, row.workspaceId, row.title]), [
    ['local', 'local-1', '本地项目'],
    ['local', 'local-2', '另一个本地'],
  ])
  assert.deepEqual(zhGroups.remote.map((row) => row.workspaceId), [
    `zr~${SERVER_IDS.online}~ws-1`,
    `zr~${SERVER_IDS.offline}~ws-2`,
  ])
  assert.equal(zhGroups.remote[0].kind, 'remote')
  assert.equal(zhGroups.remote[0].title, 'mac-mini · 零星杂活')
  assert.equal(zhGroups.remote[0].display.workspaceName, '零星杂活')
  assert.equal(zhGroups.remote[0].display.hostName, 'mac-mini')
  assert.equal(zhGroups.remote[0].display.state, 'online')
  assert.equal(zhGroups.remote[0].display.showStatusLabel, false)
  assert.equal(zhGroups.remote[1].display.workspaceName, 'Project A')
  assert.equal(zhGroups.remote[1].display.hostName, 'Studio2')
  assert.equal(zhGroups.remote[1].display.state, 'offline')
  assert.deepEqual(zhGroups.remoteHeader, { title: '远程工作区', count: '1 / 2 在线' })
  assert.deepEqual(zhGroups.localHeader, { title: '本地工作区' })

  const enGroups = buildMobileWorkspaceGroups({ items, statusView: view, lang: 'en' })
  assert.deepEqual(enGroups.remoteHeader, { title: 'Remote workspaces', count: '1 / 2 online' })
  assert.deepEqual(enGroups.localHeader, { title: 'Local workspaces' })
  assert.equal(enGroups.remote[0].display.statusTooltip, 'Online')
  assert.equal(enGroups.remote[1].display.statusTooltip, 'Offline')
})

test('buildMobileWorkspaceGroups omits section headers when only one kind or none exist', () => {
  const localOnly = buildMobileWorkspaceGroups({
    items: [{ workspaceId: 'local-1', title: '本地项目' }],
    statusView: undefined,
    lang: 'zh',
  })
  assert.equal(localOnly.local.length, 1)
  assert.deepEqual(localOnly.remote, [])
  assert.equal(localOnly.remoteHeader, undefined)
  assert.equal(localOnly.localHeader, undefined)

  const remoteOnly = buildMobileWorkspaceGroups({
    items: [{ workspaceId: `zr~${SERVER_IDS.online}~ws-1`, title: 'mac-mini · 远程项目' }],
    statusView: statusView(),
    lang: 'zh',
  })
  assert.deepEqual(remoteOnly.local, [])
  assert.equal(remoteOnly.remote.length, 1)
  assert.deepEqual(remoteOnly.remoteHeader, { title: '远程工作区', count: '1 / 1 在线' })
  assert.equal(remoteOnly.localHeader, undefined)

  const empty = buildMobileWorkspaceGroups({ items: [], statusView: undefined, lang: 'en' })
  assert.deepEqual(empty.local, [])
  assert.deepEqual(empty.remote, [])
  assert.equal(empty.remoteHeader, undefined)
  assert.equal(empty.localHeader, undefined)
})

test('all six remote workspace states resolve their own dot state, tooltip and count', () => {
  const view = statusView()
  const items = [
    { workspaceId: `zr~${SERVER_IDS.online}~ws-online`, title: 'mac-mini · Online WS' },
    { workspaceId: `zr~${SERVER_IDS.offline}~ws-offline`, title: 'mac-mini · Offline WS（离线）' },
    { workspaceId: `zr~${SERVER_IDS.mismatch}~ws-mismatch`, title: 'mac-mini · Mismatch WS' },
    { workspaceId: `zr~${SERVER_IDS.revoked}~ws-revoked`, title: 'mac-mini · Revoked WS' },
    { workspaceId: `zr~${SERVER_IDS.unpaired}~ws-unpaired`, title: 'mac-mini · Unpaired WS' },
    { workspaceId: `zr~${SERVER_IDS.missing}~ws-unknown`, title: 'mac-mini · Unknown WS' },
  ]

  const zhGroups = buildMobileWorkspaceGroups({ items, statusView: view, lang: 'zh' })
  assert.deepEqual(zhGroups.remote.map((row) => row.display.state), [
    'online', 'offline', 'mismatch', 'revoked', 'unpaired', 'unknown',
  ])
  assert.deepEqual(zhGroups.remote.map((row) => row.display.statusTooltip), [
    '在线', '离线', '版本有差异', '令牌已吊销', '已解除配对', '未知',
  ])
  assert.deepEqual(zhGroups.remoteHeader, { title: '远程工作区', count: '2 / 6 在线' })
  for (const row of zhGroups.remote) {
    assert.equal(row.display.showStatusLabel, false)
    assert.equal(row.display.workspaceName.includes('（'), false)
  }

  const enGroups = buildMobileWorkspaceGroups({ items, statusView: view, lang: 'en' })
  assert.deepEqual(enGroups.remote.map((row) => row.display.statusTooltip), [
    'Online', 'Offline', 'Version mismatch', 'Token revoked', 'Unpaired', 'Unknown',
  ])
  assert.deepEqual(enGroups.remoteHeader, { title: 'Remote workspaces', count: '2 / 6 online' })
})

test('resolveMobileTopBarWorkspace keeps all/local titles and parses cold-start cached virtual titles', () => {
  const remoteId = `zr~${SERVER_IDS.offline}~ws-1`
  const all = resolveMobileTopBarWorkspace({
    selected: 'all',
    selectedWorkspace: undefined,
    savedTitle: 'stale saved title',
    allTitle: '全部',
    statusView: undefined,
    lang: 'zh',
  })
  assert.equal(all.kind, 'all')
  assert.equal(all.title, '全部')
  assert.equal(all.remote, undefined)

  const local = resolveMobileTopBarWorkspace({
    selected: 'local-1',
    selectedWorkspace: { workspaceId: 'local-1', title: '本地项目' },
    savedTitle: '旧标题',
    allTitle: '全部',
    statusView: undefined,
    lang: 'zh',
  })
  assert.equal(local.kind, 'local')
  assert.equal(local.title, '本地项目')
  assert.equal(local.remote, undefined)

  const localFallback = resolveMobileTopBarWorkspace({
    selected: 'local-1',
    selectedWorkspace: undefined,
    savedTitle: '缓存的本地标题',
    allTitle: '全部',
    statusView: undefined,
    lang: 'zh',
  })
  assert.equal(localFallback.kind, 'local')
  assert.equal(localFallback.title, '缓存的本地标题')

  const localDefault = resolveMobileTopBarWorkspace({
    selected: 'local-1',
    selectedWorkspace: undefined,
    savedTitle: undefined,
    allTitle: '全部',
    statusView: undefined,
    lang: 'zh',
  })
  assert.equal(localDefault.title, '全部')

  // Cold start: pinned remote workspace, catalog row not arrived yet, cached
  // raw title carries the merge annotation — the top bar shows the clean
  // workspace name, host capsule and status dot without flashing the raw title.
  const cold = resolveMobileTopBarWorkspace({
    selected: remoteId,
    selectedWorkspace: undefined,
    savedTitle: 'mac-mini · 零星杂活（离线）',
    allTitle: '全部',
    statusView: undefined,
    lang: 'zh',
  })
  assert.equal(cold.kind, 'remote')
  assert.equal(cold.title, '零星杂活')
  assert.equal(cold.title.includes('mac-mini'), false)
  assert.equal(cold.title.includes('离线'), false)
  assert.equal(cold.remote?.workspaceName, '零星杂活')
  assert.equal(cold.remote?.hostName, 'mac-mini')
  assert.equal(cold.remote?.state, 'offline')
  assert.equal(cold.remote?.statusTooltip, '离线')

  // Live status view + English language follow the UI language and override annotation.
  const liveEn = resolveMobileTopBarWorkspace({
    selected: remoteId,
    selectedWorkspace: { workspaceId: remoteId, title: 'mac-mini · 零星杂活' },
    savedTitle: '旧标题',
    allTitle: 'All',
    statusView: statusView(),
    lang: 'en',
  })
  assert.equal(liveEn.kind, 'remote')
  assert.equal(liveEn.title, '零星杂活')
  assert.equal(liveEn.remote?.state, 'offline')
  assert.equal(liveEn.remote?.statusTooltip, 'Offline')
  assert.equal(liveEn.remote?.showStatusLabel, false)

  const untitled = resolveMobileTopBarWorkspace({
    selected: remoteId,
    selectedWorkspace: undefined,
    savedTitle: undefined,
    allTitle: '全部',
    statusView: undefined,
    lang: 'zh',
  })
  assert.equal(untitled.kind, 'remote')
  assert.equal(untitled.title, '全部')
})

test('shouldSubscribeRemoteWorkspaceStatus subscribes only when catalog items contain a remote workspace', () => {
  const remoteId = `zr~${SERVER_IDS.online}~ws-1`
  const localItems = [{ workspaceId: 'local-1', title: 'Local' }]
  const mixedItems = [...localItems, { workspaceId: remoteId, title: 'mac-mini · WS' }]

  assert.equal(shouldSubscribeRemoteWorkspaceStatus([]), false)
  assert.equal(shouldSubscribeRemoteWorkspaceStatus(localItems), false)
  assert.equal(shouldSubscribeRemoteWorkspaceStatus([{ workspaceId: remoteId, title: 'mac-mini · WS' }]), true)
  assert.equal(shouldSubscribeRemoteWorkspaceStatus(mixedItems), true)
  assert.equal(shouldSubscribeRemoteWorkspaceStatus([{ workspaceId: 'zr~bad~ws', title: 'bad' }]), false)
})

// ---------------------------------------------------------------------------
// HOME_CSS phone contract
// ---------------------------------------------------------------------------

function ruleBody(css, selector, label) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css)
  assert.ok(match, `${label}: rule \`${selector}\` is gone`)
  return match[1].replace(/\/\*[\s\S]*?\*\//g, '')
}

test('HOME_CSS keeps all remote-workspace styles inside the phone breakpoint with desktop pulse and dark contracts', () => {
  const phoneStart = HOME_CSS.indexOf('@media (max-width: 767px)')
  assert.ok(phoneStart > 0)
  const beforePhone = HOME_CSS.slice(0, phoneStart)
  const phone = HOME_CSS.slice(phoneStart)
  const markers = [
    'ws-switch-name',
    'ws-item-name',
    'ws-remote-meta',
    'ws-remote-host',
    'ws-remote-status',
    'ws-remote-dot',
    'home-sheet-section',
    'zr-mws-pulse-unknown',
  ]
  for (const marker of markers) {
    assert.equal(beforePhone.includes(marker), false, `${marker} must not leak outside @media (max-width: 767px)`)
    assert.equal(phone.includes(marker), true, `${marker} missing from phone block`)
  }
  assert.equal(phone.includes(':has('), true, 'phone block already has guarded :has rules; new rules must not nest any')
  // The new phone section must not introduce nested :has() or multi-level > chains.
  const added = phone.slice(phone.indexOf('Remote workspace switcher'), phone.indexOf('pulse-unknown') + 40)
  assert.equal(added.includes(':has('), false)
  assert.equal((added.match(/>/g) ?? []).length <= 2, true)

  const meta = ruleBody(phone, '[data-mobile-nav="ws-remote-meta"]', 'phone remote meta')
  assert.match(meta, /display:\s*inline-flex;/)
  assert.match(meta, /align-items:\s*center;/)
  assert.match(meta, /gap:\s*5px;/)
  assert.match(meta, /margin-right:\s*auto;/)
  assert.match(meta, /flex:\s*0 0 auto;/)
  assert.match(meta, /overflow:\s*visible;/)
  assert.equal(meta.includes('--zr-mws-online-dot'), false, 'online remote workspace omits green dot token')
  assert.match(meta, /--zr-mws-offline-dot:\s*var\(--dsw-alias-label-tertiary,\s*var\(--zr-label-tertiary,\s*#595f6b\)\)/)
  assert.match(meta, /--zr-mws-unknown-dot:\s*var\(--dsw-alias-state-warn-primary,\s*var\(--zr-warn,\s*#8a5508\)\)/)
  assert.match(meta, /--zr-mws-error-dot:\s*var\(--dsw-alias-state-error-primary,\s*var\(--zr-danger,\s*#c23b3b\)\)/)

  const host = ruleBody(phone, '[data-mobile-nav="ws-remote-host"]', 'phone remote host pill')
  assert.match(host, /display:\s*inline-block;/)
  assert.match(host, /vertical-align:\s*middle;/)
  assert.equal(/display:\s*inline-flex/.test(host), false)
  assert.match(host, /max-width:\s*112px;/)
  assert.match(host, /border-radius:\s*999px;/)
  assert.match(host, /overflow:\s*hidden;/)
  assert.match(host, /text-overflow:\s*ellipsis;/)
  assert.match(host, /white-space:\s*nowrap;/)
  assert.match(host, /border:\s*0\.5px solid var\(--dsw-alias-border-l2/)

  const switchName = ruleBody(phone, '[data-mobile-nav="ws-switch"] > [data-mobile-nav="ws-switch-name"]', 'phone switch name')
  assert.match(switchName, /flex:\s*0 1 auto;/)
  assert.match(switchName, /min-width:\s*0;/)
  assert.match(switchName, /overflow:\s*hidden;/)
  assert.match(switchName, /text-overflow:\s*ellipsis;/)
  assert.match(switchName, /white-space:\s*nowrap;/)
  const switchMeta = ruleBody(phone, '[data-mobile-nav="ws-switch"] > [data-mobile-nav="ws-remote-meta"]', 'phone switch meta')
  assert.match(switchMeta, /overflow:\s*visible;/)
  assert.match(phone, /\[data-mobile-nav="ws-switch"\] \[data-mobile-nav="ws-remote-host"\] \{\s*max-width:\s*88px;/)

  const itemName = ruleBody(phone, '[data-mobile-nav="home-sheet-item"] [data-mobile-nav="ws-item-name"]', 'phone sheet item name')
  assert.match(itemName, /flex:\s*0 1 auto;/)
  assert.match(itemName, /min-width:\s*0;/)
  assert.match(itemName, /overflow:\s*hidden;/)
  assert.match(itemName, /text-overflow:\s*ellipsis;/)
  assert.match(itemName, /white-space:\s*nowrap;/)

  const status = ruleBody(phone, '[data-mobile-nav="ws-remote-status"]', 'phone remote status')
  assert.match(status, /display:\s*inline-flex;/)
  assert.match(status, /flex:\s*0 0 auto;/)
  assert.match(status, /overflow:\s*visible;/)
  assert.match(status, /padding:\s*2px;/)

  const dot = ruleBody(phone, '[data-mobile-nav="ws-remote-dot"]', 'phone remote dot')
  assert.match(dot, /width:\s*6px;/)
  assert.match(dot, /height:\s*6px;/)
  assert.match(dot, /border-radius:\s*50%;/)

  assert.equal(phone.includes('zr-mws-pulse-online'), false, 'online remote workspaces omit pulsing green dot animation')
  const unknownDot = ruleBody(
    phone,
    '[data-mobile-nav="ws-remote-status"][data-zr-ws-state="unknown"] [data-mobile-nav="ws-remote-dot"]',
    'phone unknown dot',
  )
  assert.match(unknownDot, /background:\s*var\(--zr-mws-unknown-dot\);/)
  assert.match(unknownDot, /animation:\s*zr-mws-pulse-unknown 2\.2s ease-in-out infinite;/)
  const mismatchDot = ruleBody(
    phone,
    '[data-mobile-nav="ws-remote-status"][data-zr-ws-state="mismatch"] [data-mobile-nav="ws-remote-dot"]',
    'phone mismatch dot',
  )
  assert.match(mismatchDot, /background:\s*var\(--zr-mws-unknown-dot\);/)
  assert.equal(/animation:/.test(mismatchDot), false)
  const offlineDot = ruleBody(
    phone,
    '[data-mobile-nav="ws-remote-status"][data-zr-ws-state="offline"] [data-mobile-nav="ws-remote-dot"]',
    'phone offline dot',
  )
  assert.match(offlineDot, /background:\s*var\(--zr-mws-offline-dot\);/)
  const errorDot = ruleBody(
    phone,
    '[data-mobile-nav="ws-remote-status"][data-zr-ws-state="revoked"] [data-mobile-nav="ws-remote-dot"],\n  [data-mobile-nav="ws-remote-status"][data-zr-ws-state="unpaired"] [data-mobile-nav="ws-remote-dot"]',
    'phone revoked/unpaired dot',
  )
  assert.match(errorDot, /background:\s*var\(--zr-mws-error-dot\);/)

  assert.match(phone, /@keyframes zr-mws-pulse-unknown[\s\S]*?box-shadow:\s*0 0 0 3px var\(--zr-mws-unknown-pulse\);/)
  assert.match(
    phone,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\[data-mobile-nav="ws-remote-status"\]\[data-zr-ws-state="unknown"\] \[data-mobile-nav="ws-remote-dot"\] \{\s*animation: none;\s*\}/,
  )

  const section = ruleBody(phone, '[data-mobile-nav="home-sheet-section"]', 'phone sheet section header')
  assert.match(section, /display:\s*flex;/)
  assert.match(section, /justify-content:\s*space-between;/)
  assert.match(section, /border-top:\s*0\.5px solid var\(--dsw-alias-border-l2/)
  const firstSection = ruleBody(
    phone,
    '[data-mobile-nav="home-sheet-section"][data-zr-ws-first="1"]',
    'phone sheet first section header',
  )
  assert.match(firstSection, /border-top:\s*none;/)
  assert.equal(beforePhone.includes('data-zr-ws-first'), false)
  const dim = ruleBody(
    phone,
    '[data-mobile-nav="home-sheet-item"][data-zr-ws-state="offline"],\n  [data-mobile-nav="home-sheet-item"][data-zr-ws-state="revoked"],\n  [data-mobile-nav="home-sheet-item"][data-zr-ws-state="unpaired"]',
    'phone dimmed remote rows',
  )
  assert.match(dim, /opacity:\s*0\.72;/)
  const dimSelected = ruleBody(
    phone,
    '[data-mobile-nav="home-sheet-item"][data-selected][data-zr-ws-state="offline"],\n  [data-mobile-nav="home-sheet-item"][data-selected][data-zr-ws-state="revoked"],\n  [data-mobile-nav="home-sheet-item"][data-selected][data-zr-ws-state="unpaired"]',
    'phone selected dimmed remote rows',
  )
  assert.match(dimSelected, /opacity:\s*(0\.9|1);/)

  // Dark theme: centralized in A11Y_TOKENS_CSS across all four theme blocks; HOME_CSS consumes --zr-* fallbacks with --dsw-alias-* first.
  const hostRule = ruleBody(phone, '[data-mobile-nav="ws-remote-host"]', 'phone ws-remote-host')
  assert.match(hostRule, /color:\s*var\(--dsw-alias-label-secondary, var\(--zr-label-secondary, #4d5664\)\);/)
  assert.match(hostRule, /background:\s*var\(--dsw-alias-bg-module-platform, var\(--zr-ws-host-bg, rgba\(0, 0, 0, 0\.06\)\)\);/)
  assert.match(hostRule, /border:\s*0\.5px solid var\(--dsw-alias-border-l2, var\(--zr-ws-host-border, rgba\(0, 0, 0, 0\.12\)\)\);/)

  const metaRule = ruleBody(phone, '[data-mobile-nav="ws-remote-meta"]', 'phone ws-remote-meta')
  assert.match(metaRule, /--zr-mws-offline-dot:\s*var\(--dsw-alias-label-tertiary, var\(--zr-label-tertiary, #595f6b\)\);/)
  assert.match(metaRule, /--zr-mws-unknown-dot:\s*var\(--dsw-alias-state-warn-primary, var\(--zr-warn, #8a5508\)\);/)
  assert.match(metaRule, /--zr-mws-error-dot:\s*var\(--dsw-alias-state-error-primary, var\(--zr-danger, #c23b3b\)\);/)
  assert.match(metaRule, /--zr-mws-unknown-pulse:\s*var\(--zr-pulse-unknown, rgba\(217, 119, 6, 0\.35\)\);/)

  assert.match(section, /border-top:\s*0\.5px solid var\(--dsw-alias-border-l2, var\(--zr-ws-section-border, rgba\(0, 0, 0, 0\.08\)\)\);/)
  assert.match(section, /color:\s*var\(--dsw-alias-label-tertiary, var\(--zr-label-tertiary, #595f6b\)\);/)
  assert.doesNotMatch(phone, /body\[data-ds-dark-theme\]|html\[data-ds-theme-source=/, 'phone HOME_CSS should not duplicate dark-theme selectors')

  for (const selectorPattern of [
    /body\[data-ds-dark-theme\],\s*\nhtml\[data-ds-theme-source="dark"\]\s*\{([^}]*)\}/,
    /@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-ds-theme-source="light"\]\)\s*\{([^}]*)\}\s*\}/,
  ]) {
    const match = selectorPattern.exec(A11Y_TOKENS_CSS)
    assert.ok(match, `A11Y_TOKENS_CSS dark block missing: ${selectorPattern}`)
    assert.match(match[1], /--zr-ws-host-bg:\s*rgba\(255, 255, 255, 0\.08\);/)
    assert.match(match[1], /--zr-ws-host-border:\s*rgba\(255, 255, 255, 0\.16\);/)
    assert.match(match[1], /--zr-ws-section-border:\s*rgba\(255, 255, 255, 0\.12\);/)
    assert.match(match[1], /--zr-pulse-online:\s*rgba\(34, 197, 94, 0\.4\);/)
    assert.match(match[1], /--zr-pulse-unknown:\s*rgba\(251, 191, 36, 0\.35\);/)
  }
})

// ---------------------------------------------------------------------------
// MobileHome bundle behavior: rendering + on-demand status subscription
// ---------------------------------------------------------------------------

const MOBILE_HOME_EXPAND = new Set(['RemoteWorkspaceMeta', 'MobileWorkspaceSheetRows'])
const createHookRuntime = () => createBaseHookRuntime({ expand: MOBILE_HOME_EXPAND })

function loadMobileHomeModule(runtime, jsxRuntime, windowStub) {
  const mods = loadClientModules({
    home: './client/MobileHome.js',
    chips: './client/MobileHomeChips.js',
    nav: './client/nav-store.js',
    history: './client/history-nav.js',
    cache: './client/session-list-cache.js',
    vis: './client-data/remote-workspace-visibility.js',
    status: './client-data/remote-status.js',
  }, {
    react: runtime.react,
    'react/jsx-runtime': jsxRuntime,
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  }, windowStub)
  assert.equal(typeof mods.home.MobileHome, 'function')
  return mods
}

function makeBrowserGlobals({ phone = true, tablet = false } = {}) {
  const listeners = () => {
    const map = new Map()
    return {
      map,
      addEventListener(type, fn) {
        const set = map.get(type) ?? new Set()
        set.add(fn)
        map.set(type, set)
      },
      removeEventListener(type, fn) {
        map.get(type)?.delete(fn)
      },
      dispatchEvent(ev) {
        for (const fn of map.get(ev.type) ?? []) fn(ev)
        return true
      },
    }
  }
  const phoneQuery = {
    media: '(max-width: 767px)',
    matches: phone,
    listeners: new Set(),
    addEventListener(type, fn) { if (type === 'change') this.listeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'change') this.listeners.delete(fn) },
    dispatch(matches) {
      this.matches = matches
      for (const fn of this.listeners) fn({ matches, media: this.media })
    },
  }
  const tabletQuery = {
    media: '(min-width: 768px) and (max-width: 1023px)',
    matches: tablet,
    listeners: new Set(),
    addEventListener(type, fn) { if (type === 'change') this.listeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'change') this.listeners.delete(fn) },
    dispatch(matches) {
      this.matches = matches
      for (const fn of this.listeners) fn({ matches, media: this.media })
    },
  }
  const windowStub = {
    ...listeners(),
    location: { origin: 'https://example.test', href: 'https://example.test/' },
    matchMedia(query) {
      if (query === '(max-width: 767px)') return phoneQuery
      if (query === '(min-width: 768px) and (max-width: 1023px)') return tabletQuery
      return {
        matches: phone && query === '(max-width: 767px)',
        addEventListener() {},
        removeEventListener() {},
      }
    },
    phoneQuery,
    tabletQuery,
    confirm: () => true,
    alert: () => {},
  }
  const documentStub = {
    ...listeners(),
    referrer: '',
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    body: {},
    head: { appendChild() {}, querySelector: () => null },
    querySelector: () => null,
    createElement: () => ({ style: {}, setAttribute() {}, remove() {} }),
  }
  return { windowStub, documentStub }
}

function makeStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    storage: {
      getItem: (key) => (data.has(key) ? data.get(key) : null),
      setItem: (key, value) => { data.set(key, String(value)) },
      removeItem: (key) => { data.delete(key) },
    },
  }
}

function renderHarness(input) {
  const { windowStub, documentStub } = makeBrowserGlobals({
    phone: input.phone ?? true,
    tablet: input.tablet ?? false,
  })
  if (input.pwa !== undefined) windowStub.__DSH_PWA__ = input.pwa
  const initialStorage = {}
  if (input.savedTitle !== undefined) initialStorage[WORKSPACE_TITLE_STORAGE_KEY] = input.savedTitle
  if (input.cachedSessions !== undefined) initialStorage[SESSION_LIST_CACHE_KEY] = JSON.stringify(input.cachedSessions)
  const { data, storage } = makeStorage(initialStorage)
  const fetched = []
  const fetchStub = (url, init) => {
    if (url === '/_dsh/mobile-nav/client-config') return Promise.resolve({ ok: false })
    fetched.push({ url, init })
    if (url === '/_dsh/zen-remote/client/remote-status' && input.remoteStatusFetch !== undefined) {
      return input.remoteStatusFetch(url, init)
    }
    if (url === '/_dsh/zen-remote/client/remote-status' && input.remoteStatusBody !== undefined) {
      const body = input.remoteStatusBody
      return Promise.resolve({ ok: true, json: async () => body })
    }
    return Promise.resolve({ ok: false })
  }
  const prevDocument = globalThis.document
  const prevLocalStorage = globalThis.localStorage
  const prevFetch = globalThis.fetch
  const prevHistory = globalThis.history
  const prevLocation = globalThis.location
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  let timerClock = 0
  let nextTimerId = 1
  const fakeTimers = new Map()
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    if (typeof ms === 'number' && ms >= 1000) {
      const id = nextTimerId++
      fakeTimers.set(id, { due: timerClock + ms, fn, args })
      return id
    }
    return realSetTimeout(fn, ms, ...args)
  }
  globalThis.clearTimeout = (id) => {
    if (fakeTimers.delete(id)) return
    return realClearTimeout(id)
  }
  Object.defineProperty(globalThis, 'document', { value: documentStub, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
  globalThis.fetch = fetchStub
  Object.defineProperty(globalThis, 'location', { value: { href: 'https://example.test/' }, configurable: true, writable: true })
  const historyEntries = [{ state: null }]
  let historyIndex = 0
  const pendingPopstates = []
  const deliverPopstate = (state) => {
    windowStub.dispatchEvent({ type: 'popstate', state })
  }
  const navigateHistory = (nextIndex) => {
    const clamped = Math.max(0, Math.min(historyEntries.length - 1, nextIndex))
    if (clamped === historyIndex) return
    historyIndex = clamped
    const state = historyEntries[historyIndex].state
    if (input.delayedHistory) pendingPopstates.push(state)
    else deliverPopstate(state)
  }
  const flushPopstate = () => {
    while (pendingPopstates.length > 0) deliverPopstate(pendingPopstates.shift())
  }
  const historyStub = {
    pushed: [],
    pushState(state, _title, url) {
      this.pushed.push({ state, url })
      historyEntries.length = historyIndex + 1
      historyEntries.push({ state })
      historyIndex += 1
    },
    replaceState(state, _title, url) {
      this.replaced = { state, url }
      historyEntries[historyIndex] = { state }
    },
    back() { navigateHistory(historyIndex - 1) },
    go(delta) { navigateHistory(historyIndex + delta) },
  }
  Object.defineProperty(globalThis, 'history', {
    value: historyStub,
    configurable: true,
    writable: true,
  })

  const runtime = createHookRuntime()
  const mods = loadMobileHomeModule(runtime, makeJsxRuntime(), windowStub)
  const home = mods.home
  const storeState = { view: 'home', workspace: input.selected ?? 'all' }
  const actions = {
    filters: [],
    shows: [],
    filter(value) {
      this.filters.push(value)
      storeState.workspace = value
    },
    show(value) {
      this.shows.push(value)
      storeState.view = value
    },
  }
  const started = []
  const sessionsSnapshot = input.sessions ?? { ids: [], byId: {}, phase: 'ready' }
  const workspacesSnapshot = {
    items: input.workspaces ?? [],
    archivedSessionIds: input.archivedSessionIds ?? [],
    ...(input.deletingSessionIds !== undefined ? { deletingSessionIds: input.deletingSessionIds } : {}),
    pinnedSessionIds: [],
    state: 'idle',
    phase: input.workspacesPhase ?? 'ready',
    error: null,
  }
  const locale = input.lang === 'en' ? en : zh
  const connRef = { state: input.connectionState ?? 'connected' }
  const props = {
    useStore: (sel) => sel(storeState),
    useSessions: (sel) => sel(sessionsSnapshot),
    useWorkspaces: (sel) => sel(workspacesSnapshot),
    useSessionPendingInteraction: (sel) => sel(new Map()),
    useConnectionState: (sel) => sel(connRef.state),
    ...(input.reconnectHost !== undefined ? { reconnectHost: input.reconnectHost } : {}),
    ...(input.openSettingsDirect !== undefined ? { openSettingsDirect: input.openSettingsDirect } : {}),
    actions,
    openSession() {},
    startSession(id) { started.push(id) },
    downloadSessionLog() {},
    archiveSession: async () => {},
    t: (key, params) => {
      const raw = locale[key] ?? key
      return params ? String(raw).replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? `{${k}}`)) : raw
    },
  }
  const render = () => runtime.render(home.MobileHome, props)
  const renderChips = (chipProps = {}) => runtime.render(mods.chips.MobileHomeChips, {
    t: (key) => key,
    sessionId: undefined,
    downloadSessionLog() {},
    onCustomize() {},
    ...chipProps,
  })
  const advanceTime = (ms) => {
    const target = timerClock + ms
    for (;;) {
      let next = null
      for (const [id, timer] of fakeTimers) {
        if (timer.due <= target && (next === null || timer.due < next[1].due)) next = [id, timer]
      }
      if (next === null) break
      fakeTimers.delete(next[0])
      timerClock = next[1].due
      next[1].fn(...next[1].args)
    }
    timerClock = target
  }
  const cleanup = () => {
    runtime.cleanup()
    fakeTimers.clear()
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
    if (prevDocument === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true, writable: true })
    if (prevLocalStorage === undefined) delete globalThis.localStorage
    else Object.defineProperty(globalThis, 'localStorage', { value: prevLocalStorage, configurable: true, writable: true })
    if (prevFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = prevFetch
    if (prevHistory === undefined) delete globalThis.history
    else Object.defineProperty(globalThis, 'history', { value: prevHistory, configurable: true, writable: true })
    if (prevLocation === undefined) delete globalThis.location
    else Object.defineProperty(globalThis, 'location', { value: prevLocation, configurable: true, writable: true })
  }
  const unmount = () => runtime.cleanup()
  return {
    render, renderChips, unmount, cleanup, fetched, actions, data, started, windowStub, documentStub, home,
    workspacesSnapshot, sessionsSnapshot, advanceTime, storeState, connRef,
    storage, chips: mods.chips, nav: mods.nav, historyNav: mods.history, cache: mods.cache, vis: mods.vis, status: mods.status,
    historyStub, flushPopstate, historyIndex: () => historyIndex,
  }
}

const WS_ITEM = (workspaceId, title, sessionIds = []) => ({
  workspaceId,
  path: `/tmp/${workspaceId}`,
  title,
  sessionIds,
  createdAt: '',
  updatedAt: '',
})

const SESSION_ROW = (id, displayTitle, updatedAt = 1000) => ({
  id,
  title: displayTitle,
  displayTitle,
  running: false,
  blank: false,
  updatedAt,
})

const byMobileNav = (nav) => (node) => node.props?.['data-mobile-nav'] === nav
const homeRowTitles = (tree) => findAll(
  tree,
  (node) => typeof node.type === 'function' && node.type.name === 'SwipeRow',
).map((swipe) => textOf(findOne(swipe.props.children(() => {}), byMobileNav('home-row-title'))))

test('MobileHome local-only: no remote-status request, no remote section header, plain switcher', () => {
  const harness = renderHarness({
    selected: 'all',
    workspaces: [
      WS_ITEM('local-1', '本地项目'),
      WS_ITEM('local-2', '另一个本地'),
    ],
  })
  try {
    const tree = harness.render()
    assert.equal(harness.fetched.length, 0, 'local-only host must not open remote-status request')
    const wsSwitch = findOne(tree, byMobileNav('ws-switch'))
    const switchText = textOf(wsSwitch)
    assert.equal(switchText, '全部')
    assert.equal(wsSwitch.props['aria-haspopup'], 'dialog', 'workspace switcher opens a dialog, not a menu')
    assert.equal(findAll(wsSwitch, byMobileNav('ws-remote-meta')).length, 0)

    // Opening the switcher drawer: all row + local rows only, no remote header.
    wsSwitch.props.onClick()
    const sheetTree = harness.render()
    const items = findAll(sheetTree, byMobileNav('home-sheet-item'))
    assert.deepEqual(items.map((el) => textOf(el)), ['全部', '本地项目', '另一个本地'])
    assert.equal(findAll(sheetTree, byMobileNav('home-sheet-section')).length, 0)
    assert.equal(findAll(sheetTree, byMobileNav('ws-remote-meta')).length, 0)
    assert.deepEqual(harness.fetched.map((f) => f.url), ['/_dsh/zen-remote/client/remote-status'])
  } finally {
    harness.cleanup()
  }
})

test('MF-07: generic modal width clamp excludes the full-bleed phone sheets', () => {
  const rule = /\[aria-modal="true"\]:not\(:has\(> :first-child > :last-child > button\)\)[^{]*\{[^}]*max-width:\s*calc\(100vw - 32px\) !important;[^}]*\}/.exec(LAYOUT_CSS)
  assert.ok(rule, 'generic aria-modal width clamp rule exists in LAYOUT_CSS')
  for (const nav of ['info-sheet', 'share-range-sheet', 'home-sheet', 'pwa-install-sheet']) {
    assert.ok(
      rule[0].includes(`:not([data-mobile-nav="${nav}"])`),
      `width clamp must exclude data-mobile-nav="${nav}"`,
    )
  }
  assert.ok(
    rule[0].includes(':not([data-shortcut-modal="settings"])'),
    'settings source dialog remains excluded from the generic clamp',
  )
  for (const zr of ['ws-manage-modal', 'compact-dir-browser']) {
    assert.ok(
      rule[0].includes(`:not([data-zen-remote="${zr}"])`),
      `width clamp must exclude data-zen-remote="${zr}"`,
    )
  }
})

test('MobileHome mixed: subscribes to remote status, renders shared rows, header, capsule and pulse dot', () => {
  const remoteId = `zr~${SERVER_IDS.offline}~ws-1`
  const local1 = WS_ITEM('local-1', '本地项目')
  const remote = WS_ITEM(remoteId, 'mac-mini · 零星杂活（离线）')
  const harness = renderHarness({
    selected: 'all',
    workspaces: [local1, remote],
  })
  try {
    const tree = harness.render()
    assert.equal(harness.fetched.length, 1, 'remote workspace item opens one status subscription refresh')
    assert.equal(harness.fetched[0].url, '/_dsh/zen-remote/client/remote-status')

    // Open new-session workspace drawer via the FAB (2 workspaces, none selected).
    findOne(tree, byMobileNav('home-fab')).props.onClick()
    const sheetTree = harness.render()
    assert.equal(textOf(findOne(sheetTree, byMobileNav('home-sheet-title'))), '选择工作区开始')
    const items = findAll(sheetTree, byMobileNav('home-sheet-item'))
    assert.deepEqual(items.map((el) => textOf(el)), ['零星杂活mac-mini', '本地项目'])
    const groups = findAll(sheetTree, (node) => node.props?.role === 'group')
    assert.equal(groups.length, 2)
    assert.equal(groups[0].props['aria-labelledby'], 'zr-mws-section-remote')
    assert.equal(groups[1].props['aria-labelledby'], 'zr-mws-section-local')
    const sections = findAll(sheetTree, byMobileNav('home-sheet-section'))
    assert.equal(sections.length, 2)
    assert.equal(sections[0].props['data-zr-ws-section'], 'remote')
    assert.equal(sections[0].props['data-zr-ws-first'], '1')
    assert.equal(findOne(sections[0], byMobileNav('home-sheet-section-title')).props.id, 'zr-mws-section-remote')
    assert.equal(textOf(findOne(sections[0], byMobileNav('home-sheet-section-title'))), '远程工作区')
    assert.equal(textOf(findOne(sections[0], byMobileNav('home-sheet-section-count'))), '0 / 1 在线')
    assert.equal(findAll(sections[0], (node) => node.type === 'button').length, 0)
    assert.equal(sections[1].props['data-zr-ws-section'], 'local')
    assert.equal(sections[1].props['data-zr-ws-first'], undefined)
    assert.equal(findOne(sections[1], byMobileNav('home-sheet-section-title')).props.id, 'zr-mws-section-local')
    assert.equal(textOf(findOne(sections[1], byMobileNav('home-sheet-section-title'))), '本地工作区')
    assert.equal(findAll(sections[1], byMobileNav('home-sheet-section-count')).length, 0)
    assert.equal(findAll(sections[1], (node) => node.type === 'button').length, 0)

    const remoteRow = items[0]
    assert.equal(remoteRow.props['data-zr-ws-state'], 'offline')
    const name = findOne(remoteRow, byMobileNav('ws-item-name'))
    assert.equal(textOf(name), '零星杂活')
    const meta = findOne(remoteRow, byMobileNav('ws-remote-meta'))
    assert.equal(meta.props['data-zr-ws-state'], 'offline')
    const host = findOne(meta, byMobileNav('ws-remote-host'))
    assert.equal(textOf(host), 'mac-mini')
    const status = findOne(meta, byMobileNav('ws-remote-status'))
    assert.equal(status.props['data-zr-ws-state'], 'offline')
    assert.equal(status.props.role, 'img')
    assert.equal(status.props['aria-label'], '离线')
    assert.equal(status.props.title, '离线')
    assert.equal(textOf(status), '', 'status dot must not render a visible text label')
    assert.equal(textOf(remoteRow).includes('离线'), false)
    assert.equal(findOne(status, byMobileNav('ws-remote-dot')).props['aria-hidden'], 'true')
  } finally {
    harness.cleanup()
  }
})

test('MobileHome filter drawer: remote row keeps capsule/dot, selected state and raw-title persistence', async () => {
  const remoteId = `zr~${SERVER_IDS.missing}~ws-2`
  const harness = renderHarness({
    selected: remoteId,
    workspaces: [
      WS_ITEM('local-1', '本地项目'),
      WS_ITEM(remoteId, 'mac-mini · 未知工作区'),
    ],
    savedTitle: 'mac-mini · 未知工作区',
    remoteStatusBody: {
      state: 'online',
      versionMismatch: false,
      serverName: 'mac-mini',
      servers: {},
    },
  })
  try {
    harness.render()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const tree = harness.render()
    assert.equal(harness.fetched.length, 1, 'catalog containing a remote workspace subscribes to status')
    const wsSwitch = findOne(tree, byMobileNav('ws-switch'))
    assert.equal(textOf(findOne(wsSwitch, byMobileNav('ws-switch-name'))), '未知工作区')
    const topMeta = findOne(wsSwitch, byMobileNav('ws-remote-meta'))
    assert.equal(topMeta.props['data-zr-ws-state'], 'unknown')
    const topStatus = findOne(topMeta, byMobileNav('ws-remote-status'))
    assert.equal(topStatus.props['data-zr-ws-state'], 'unknown')
    assert.equal(topStatus.props['aria-label'], '未知')
    assert.equal(textOf(topStatus), '')

    wsSwitch.props.onClick()
    const sheetTree = harness.render()
    const items = findAll(sheetTree, byMobileNav('home-sheet-item'))
    assert.deepEqual(items.map((el) => textOf(el)), ['全部', '未知工作区mac-mini', '本地项目'])
    assert.equal(items[1].props['data-selected'], '', 'selected remote row keeps its highlight marker')
    assert.equal(items[1].props['data-zr-ws-state'], 'unknown')
    const sections = findAll(sheetTree, byMobileNav('home-sheet-section'))
    assert.equal(sections.length, 2)
    assert.equal(sections[0].props['data-zr-ws-section'], 'remote')
    assert.equal(sections[0].props['data-zr-ws-first'], undefined, 'filter drawer keeps the top divider below 全部')
    assert.equal(textOf(findOne(sections[0], byMobileNav('home-sheet-section-count'))), '0 / 1 在线')
    assert.equal(sections[1].props['data-zr-ws-section'], 'local')
    assert.equal(textOf(findOne(sections[1], byMobileNav('home-sheet-section-title'))), '本地工作区')
    assert.equal(findAll(sections[1], byMobileNav('home-sheet-section-count')).length, 0)

    // Selecting the remote row persists the raw merged title for cold-start parsing.
    items[1].props.onClick()
    assert.deepEqual(harness.actions.filters, [remoteId])
    assert.equal(harness.data.get(WORKSPACE_TITLE_STORAGE_KEY), 'mac-mini · 未知工作区')
  } finally {
    harness.cleanup()
  }
})

test('MobileHome workspace sheet items keep button semantics with aria-current and no orphan menuitem role', () => {
  const remoteId = `zr~${SERVER_IDS.missing}~ws-2`
  const harness = renderHarness({
    selected: remoteId,
    workspaces: [
      WS_ITEM('local-1', '本地项目'),
      WS_ITEM(remoteId, 'mac-mini · 未知工作区'),
    ],
    savedTitle: 'mac-mini · 未知工作区',
    remoteStatusBody: {
      state: 'online',
      versionMismatch: false,
      serverName: 'mac-mini',
      servers: {},
    },
  })
  try {
    const tree = harness.render()
    findOne(tree, byMobileNav('ws-switch')).props.onClick()
    const sheetTree = harness.render()
    const items = findAll(sheetTree, byMobileNav('home-sheet-item'))
    assert.ok(items.length >= 3)
    for (const item of items) {
      assert.equal(item.props.role, undefined, 'workspace sheet items must not carry orphan menuitem role')
      assert.equal(item.type, 'button')
    }
    assert.equal(items[0].props['aria-current'], undefined, 'all-workspaces row is not current while a workspace is selected')
    assert.equal(items[1].props['aria-current'], 'true', 'selected workspace row exposes aria-current')
    assert.equal(items[2].props['aria-current'], undefined, 'unselected local workspace row has no aria-current')
    assert.equal(items[1].props['data-selected'], '', 'selected row keeps its data-selected styling hook')
  } finally {
    harness.cleanup()
  }
})

test('MobileHome remote-only: omits the local divider in both drawers', () => {
  const remoteId1 = `zr~${SERVER_IDS.online}~ws-only-1`
  const remoteId2 = `zr~${SERVER_IDS.offline}~ws-only-2`
  const harness = renderHarness({
    selected: 'all',
    workspaces: [
      WS_ITEM(remoteId1, 'mac-mini · 远程一', ['remote-s1']),
      WS_ITEM(remoteId2, 'mac-mini · 远程二（离线）', ['remote-s2']),
    ],
    sessions: {
      ids: ['remote-s1', 'remote-s2'],
      byId: {
        'remote-s1': SESSION_ROW('remote-s1', '远程会话一'),
        'remote-s2': SESSION_ROW('remote-s2', '远程会话二'),
      },
      phase: 'ready',
    },
  })
  try {
    const tree = harness.render()
    findOne(tree, byMobileNav('ws-switch')).props.onClick()
    const filterSheet = harness.render()
    const filterSections = findAll(filterSheet, byMobileNav('home-sheet-section'))
    assert.equal(filterSections.length, 1)
    assert.equal(filterSections[0].props['data-zr-ws-section'], 'remote')
    assert.equal(filterSections[0].props['data-zr-ws-first'], undefined)
    assert.deepEqual(
      findAll(filterSheet, byMobileNav('home-sheet-item')).map((el) => textOf(el)),
      ['全部', '远程一mac-mini', '远程二mac-mini'],
    )

    findOne(filterSheet, byMobileNav('home-sheet-mask')).props.onClick()
    const closed = harness.render()
    findOne(closed, byMobileNav('home-fab')).props.onClick()
    const newSessionSheet = harness.render()
    const newSections = findAll(newSessionSheet, byMobileNav('home-sheet-section'))
    assert.equal(newSections.length, 1)
    assert.equal(newSections[0].props['data-zr-ws-section'], 'remote')
    assert.equal(newSections[0].props['data-zr-ws-first'], '1')
    assert.equal(findAll(newSessionSheet, (node) => node.props?.role === 'group').length, 1)
    assert.deepEqual(
      findAll(newSessionSheet, byMobileNav('home-sheet-item')).map((el) => textOf(el)),
      ['远程一mac-mini', '远程二mac-mini'],
    )
  } finally {
    harness.cleanup()
  }
})

test('MobileHome cold start: cached raw remote title resolves to clean name + host capsule without flashing', () => {
  const remoteId = `zr~${SERVER_IDS.offline}~ws-1`
  const harness = renderHarness({
    selected: remoteId,
    workspaces: [],
    workspacesPhase: 'pending',
    savedTitle: 'mac-mini · 零星杂活（离线）',
    lang: 'en',
  })
  try {
    const tree = harness.render()
    assert.equal(harness.fetched.length, 0, 'cached remote selection alone must not open a remote-status request')
    const wsSwitch = findOne(tree, byMobileNav('ws-switch'))
    const name = findOne(wsSwitch, byMobileNav('ws-switch-name'))
    assert.equal(textOf(name), '零星杂活')
    assert.equal(textOf(wsSwitch).includes('mac-mini ·'), false)
    assert.equal(textOf(wsSwitch).includes('（离线）'), false)
    const meta = findOne(wsSwitch, byMobileNav('ws-remote-meta'))
    assert.equal(meta.props['data-zr-ws-state'], 'offline')
    assert.equal(textOf(findOne(meta, byMobileNav('ws-remote-host'))), 'mac-mini')
    const status = findOne(meta, byMobileNav('ws-remote-status'))
    assert.equal(status.props['aria-label'], 'Offline')
    assert.equal(textOf(status), '')
    // Once the remote workspace arrives in the catalog the status subscription starts.
    harness.workspacesSnapshot.items = [WS_ITEM(remoteId, 'mac-mini · 零星杂活（离线）')]
    harness.workspacesSnapshot.phase = 'ready'
    const arrived = harness.render()
    assert.equal(harness.fetched.length, 1, 'remote workspace arrival opens the status subscription')
    assert.equal(harness.fetched[0].url, '/_dsh/zen-remote/client/remote-status')
    assert.equal(textOf(findOne(arrived, byMobileNav('ws-switch-name'))), '零星杂活')
    // All/local switcher keeps the original plain span + chevron shape.
    const allHarness = renderHarness({
      selected: 'all',
      workspaces: [WS_ITEM('local-1', '本地项目')],
    })
    try {
      const allTree = allHarness.render()
      const allSwitch = findOne(allTree, byMobileNav('ws-switch'))
      assert.equal(findAll(allSwitch, byMobileNav('ws-switch-name')).length, 0)
      assert.equal(findAll(allSwitch, byMobileNav('ws-remote-meta')).length, 0)
      assert.equal(allHarness.fetched.length, 0)
    } finally {
      allHarness.cleanup()
    }
  } finally {
    harness.cleanup()
  }
})

test('MobileHome remote arrival grace: waits across the local baseline gap, keeps selection on arrival, resets on expiry', () => {
  const remoteId = `zr~${SERVER_IDS.offline}~ws-grace`
  const local = WS_ITEM('local-1', '本地项目')
  const remote = WS_ITEM(remoteId, 'mac-mini · 零星杂活（离线）')

  const arriving = renderHarness({
    selected: remoteId,
    workspaces: [local],
    workspacesPhase: 'ready',
    savedTitle: 'mac-mini · 零星杂活（离线）',
  })
  try {
    assert.equal(arriving.home.REMOTE_WORKSPACE_ARRIVAL_GRACE_MS, 3000)
    let tree = arriving.render()
    assert.equal(arriving.actions.filters.includes('all'), false, 'remote selection survives the baseline gap')
    assert.equal(textOf(findOne(tree, byMobileNav('ws-switch-name'))), '零星杂活')
    assert.equal(arriving.fetched.length, 0, 'local-only catalog does not subscribe')

    // Still inside the grace window: no fallback yet.
    arriving.advanceTime(1000)
    tree = arriving.render()
    assert.equal(arriving.actions.filters.includes('all'), false)
    assert.equal(textOf(findOne(tree, byMobileNav('ws-switch-name'))), '零星杂活')

    // The delayed remote upsert arrives before expiry: selection stays and the timer is cleared.
    arriving.workspacesSnapshot.items = [local, remote]
    tree = arriving.render()
    assert.equal(arriving.actions.filters.includes('all'), false)
    assert.equal(textOf(findOne(tree, byMobileNav('ws-switch-name'))), '零星杂活')
    assert.equal(arriving.fetched.length, 1, 'remote arrival enables the status subscription')
    arriving.advanceTime(5000)
    tree = arriving.render()
    assert.equal(arriving.actions.filters.includes('all'), false, 'arrived workspace cancels the pending reset timer')
    assert.equal(textOf(findOne(tree, byMobileNav('ws-switch-name'))), '零星杂活')
  } finally {
    arriving.cleanup()
  }

  const expiring = renderHarness({
    selected: remoteId,
    workspaces: [local],
    workspacesPhase: 'ready',
    savedTitle: 'mac-mini · 零星杂活（离线）',
  })
  try {
    let tree = expiring.render()
    assert.equal(expiring.actions.filters.length, 0)
    assert.equal(textOf(findOne(tree, byMobileNav('ws-switch-name'))), '零星杂活')
    expiring.advanceTime(2999)
    tree = expiring.render()
    assert.equal(expiring.actions.filters.length, 0, 'still waiting one millisecond before expiry')
    expiring.advanceTime(1)
    tree = expiring.render()
    assert.deepEqual(expiring.actions.filters, ['all'], 'grace expiry resets the missing remote workspace to all')
    tree = expiring.render()
    assert.equal(findAll(tree, byMobileNav('ws-switch-name')).length, 0)
    assert.equal(textOf(findOne(tree, byMobileNav('ws-switch'))), '全部')
    assert.equal(expiring.fetched.length, 0)
  } finally {
    expiring.cleanup()
  }

  // Local pinned workspaces keep the immediate fallback (no grace timer).
  const localMissing = renderHarness({
    selected: 'local-gone',
    workspaces: [local],
    workspacesPhase: 'ready',
    savedTitle: '缓存本地标题',
  })
  try {
    const tree = localMissing.render()
    assert.deepEqual(localMissing.actions.filters, ['all'], 'missing local workspace resets immediately')
    assert.equal(textOf(findOne(tree, byMobileNav('ws-switch'))), '全部')
  } finally {
    localMissing.cleanup()
  }
})

test('MobileHome remote arrival grace: hides local rows, waits busy without empty state, and gates the FAB', () => {
  const remoteId = `zr~${SERVER_IDS.offline}~ws-grace-ui`
  const local = WS_ITEM('local-1', '本地项目', ['local-s1'])
  const harness = renderHarness({
    selected: remoteId,
    workspaces: [local],
    workspacesPhase: 'ready',
    savedTitle: 'mac-mini · 零星杂活（离线）',
    sessions: {
      ids: ['local-s1'],
      byId: { 'local-s1': SESSION_ROW('local-s1', '本地会话') },
      phase: 'ready',
    },
  })
  try {
    let tree = harness.render()
    assert.equal(textOf(findOne(tree, byMobileNav('ws-switch-name'))), '零星杂活')
    assert.deepEqual(homeRowTitles(tree), [], 'local sessions must not show under a pinned remote workspace title')
    assert.equal(findOne(tree, byMobileNav('home')).props['aria-busy'], true)
    assert.equal(findAll(tree, byMobileNav('home-empty')).length, 0, 'grace wait must not flash the empty state')

    findOne(tree, byMobileNav('home-fab')).props.onClick()
    assert.equal(harness.started.length, 0, 'FAB must not silently start a session in the local workspace during grace')
    tree = harness.render()
    assert.equal(textOf(findOne(tree, byMobileNav('home-sheet-title'))), '选择工作区开始')
    assert.deepEqual(
      findAll(tree, byMobileNav('home-sheet-item')).map((item) => textOf(item)),
      ['本地项目'],
    )
  } finally {
    harness.cleanup()
  }
})

test('MobileHome remote arrival grace: shows only cached sessions matching the pinned remote workspace and preserves the cache', () => {
  const remoteId = `zr~${SERVER_IDS.offline}~ws-grace-cache`
  const local = WS_ITEM('local-1', '本地项目', ['local-s1'])
  const cachedSessions = [
    { id: 'cached-remote', displayTitle: '远程缓存会话', updatedAt: 5000, workspaceIds: [remoteId] },
    { id: 'cached-local', displayTitle: '本地缓存会话', updatedAt: 6000, workspaceIds: ['local-1'] },
  ]
  const harness = renderHarness({
    selected: remoteId,
    workspaces: [local],
    workspacesPhase: 'ready',
    savedTitle: 'mac-mini · 零星杂活（离线）',
    cachedSessions,
    sessions: {
      ids: ['local-s1'],
      byId: { 'local-s1': SESSION_ROW('local-s1', '本地会话') },
      phase: 'ready',
    },
  })
  try {
    const tree = harness.render()
    assert.equal(textOf(findOne(tree, byMobileNav('ws-switch-name'))), '零星杂活')
    assert.deepEqual(homeRowTitles(tree), ['远程缓存会话'])
    assert.equal(findOne(tree, byMobileNav('home')).props['aria-busy'], false)
    assert.deepEqual(
      JSON.parse(harness.data.get(SESSION_LIST_CACHE_KEY)).map((row) => row.id),
      ['cached-remote', 'cached-local'],
      'waiting for the remote workspace must not overwrite the cached catalog with local-only rows',
    )
  } finally {
    harness.cleanup()
  }
})

test('MobileHome remote arrival: rows and FAB switch to the arrived remote workspace', () => {
  const remoteId = `zr~${SERVER_IDS.offline}~ws-arrived`
  const local = WS_ITEM('local-1', '本地项目', ['local-s1'])
  const remote = WS_ITEM(remoteId, 'mac-mini · 零星杂活（离线）', ['remote-s1'])
  const harness = renderHarness({
    selected: remoteId,
    workspaces: [local],
    workspacesPhase: 'ready',
    savedTitle: 'mac-mini · 零星杂活（离线）',
    sessions: {
      ids: ['remote-s1', 'local-s1'],
      byId: {
        'local-s1': SESSION_ROW('local-s1', '本地会话', 2000),
        'remote-s1': SESSION_ROW('remote-s1', '远程会话', 3000),
      },
      phase: 'ready',
    },
  })
  try {
    let tree = harness.render()
    assert.deepEqual(homeRowTitles(tree), [])

    harness.workspacesSnapshot.items = [local, remote]
    tree = harness.render()
    assert.equal(textOf(findOne(tree, byMobileNav('ws-switch-name'))), '零星杂活')
    assert.deepEqual(homeRowTitles(tree), ['远程会话'])
    assert.equal(findOne(tree, byMobileNav('home')).props['aria-busy'], false)

    findOne(tree, byMobileNav('home-fab')).props.onClick()
    assert.deepEqual(harness.started, [remoteId], 'FAB starts a session in the arrived remote workspace')
    tree = harness.render()
    assert.equal(findAll(tree, byMobileNav('home-sheet-title')).length, 0)
  } finally {
    harness.cleanup()
  }
})

test('MobileHome remote arrival grace expiry falls back to all and shows local rows', () => {
  const remoteId = `zr~${SERVER_IDS.offline}~ws-expired`
  const local = WS_ITEM('local-1', '本地项目', ['local-s1'])
  const harness = renderHarness({
    selected: remoteId,
    workspaces: [local],
    workspacesPhase: 'ready',
    savedTitle: 'mac-mini · 零星杂活（离线）',
    sessions: {
      ids: ['local-s1'],
      byId: { 'local-s1': SESSION_ROW('local-s1', '本地会话') },
      phase: 'ready',
    },
  })
  try {
    let tree = harness.render()
    assert.deepEqual(homeRowTitles(tree), [])
    harness.advanceTime(2999)
    tree = harness.render()
    assert.equal(textOf(findOne(tree, byMobileNav('ws-switch-name'))), '零星杂活')
    assert.deepEqual(homeRowTitles(tree), [])

    harness.advanceTime(1)
    harness.render()
    tree = harness.render()
    assert.deepEqual(harness.actions.filters, ['all'])
    assert.equal(textOf(findOne(tree, byMobileNav('ws-switch'))), '全部')
    assert.equal(findAll(tree, byMobileNav('ws-switch-name')).length, 0)
    assert.deepEqual(homeRowTitles(tree), ['本地会话'])
    assert.equal(findOne(tree, byMobileNav('home')).props['aria-busy'], false)
  } finally {
    harness.cleanup()
  }
})

test('MobileHome desktop browser (phone=false) never resets workspace selection or overwrites the cached title', () => {
  const remoteId = `zr~${SERVER_IDS.offline}~ws-desktop`
  const local = WS_ITEM('local-1', '本地项目', ['local-s1'])

  const missingRemote = renderHarness({
    phone: false,
    selected: remoteId,
    workspaces: [local],
    workspacesPhase: 'ready',
    savedTitle: 'mac-mini · 零星杂活（离线）',
  })
  try {
    assert.equal(missingRemote.render(), null)
    missingRemote.advanceTime(3000)
    assert.equal(missingRemote.render(), null)
    assert.equal(missingRemote.actions.filters.length, 0, 'desktop browser must not reset the phone workspace selection')
    assert.equal(missingRemote.data.get(WORKSPACE_TITLE_STORAGE_KEY), 'mac-mini · 零星杂活（离线）')
  } finally {
    missingRemote.cleanup()
  }

  const existingWorkspace = renderHarness({
    phone: false,
    selected: 'local-1',
    workspaces: [local],
    workspacesPhase: 'ready',
    savedTitle: '手机端缓存标题',
  })
  try {
    assert.equal(existingWorkspace.render(), null)
    existingWorkspace.advanceTime(3000)
    assert.equal(existingWorkspace.render(), null)
    assert.equal(existingWorkspace.actions.filters.length, 0)
    assert.equal(existingWorkspace.data.get(WORKSPACE_TITLE_STORAGE_KEY), '手机端缓存标题', 'desktop browser must not overwrite the cached title')
  } finally {
    existingWorkspace.cleanup()
  }
})

test('MobileHome phone=false ignores notification clicks without touching actions.show or history', () => {
  const harness = renderHarness({
    phone: false,
    selected: 'all',
    workspaces: [WS_ITEM('local-1', '本地项目')],
  })
  try {
    assert.equal(harness.render(), null)
    harness.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:notification-click', {
      detail: { sessionId: 'sess-123' },
    }))
    assert.deepEqual(harness.actions.shows, [], 'desktop/tablet notification click must not call actions.show')
    assert.equal(globalThis.history.pushed.length, 0, 'non-phone view must not push a history layer')
  } finally {
    harness.cleanup()
  }
})

test('MobileHome phone=true notification click switches to session view and pushes SESSION_LAYER', () => {
  const harness = renderHarness({
    phone: true,
    selected: 'all',
    workspaces: [WS_ITEM('local-1', '本地项目')],
  })
  try {
    harness.render()
    harness.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:notification-click', {
      detail: { sessionId: 'sess-123' },
    }))
    assert.deepEqual(harness.actions.shows, ['session'])
    assert.equal(globalThis.history.pushed.length, 1, 'phone notification click pushes the session layer')
  } finally {
    harness.cleanup()
  }
})

test('cold start /?session=sess-123: index opens the session, phone shell enters session view, URL query removed', () => {
  const { windowStub, documentStub } = makeBrowserGlobals({ phone: true })
  windowStub.location = {
    origin: 'https://example.test',
    href: 'https://example.test/?session=sess-123&keep=1#h',
    pathname: '/',
    search: '?session=sess-123&keep=1',
    hash: '#h',
  }
  windowStub.history = {
    state: null,
    replaced: null,
    replaceState(state, _title, url) { this.replaced = { state, url } },
  }
  const prevDocument = globalThis.document
  const prevLocalStorage = globalThis.localStorage
  const prevFetch = globalThis.fetch
  const prevHistory = globalThis.history
  const prevLocation = globalThis.location
  Object.defineProperty(globalThis, 'document', { value: documentStub, configurable: true, writable: true })
  const { storage } = makeStorage({})
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
  globalThis.fetch = async () => ({ ok: false })
  Object.defineProperty(globalThis, 'location', { value: windowStub.location, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'history', { value: { pushed: [], pushState(state, _t, url) { this.pushed.push({ state, url }) }, replaceState() {}, back() {} }, configurable: true, writable: true })
  const runtime = createHookRuntime()
  const mods = loadClientModules({
    index: './client/index.js',
    home: './client/MobileHome.js',
  }, {
    react: runtime.react,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  }, windowStub)
  const opened = []
  const effects = []
  const ctx = {
    effect(producer, label) { effects.push({ label, producer }); return () => {} },
    inject() { return () => {} },
    locale: { register() { return () => {} } },
    slots: { inject() { return () => {} }, register() { return () => {} } },
    get(name) {
      if (name === 'uiWorkspace') return { openSession(id) { opened.push(id) }, startSession() {}, archiveSession: async () => {} }
      if (name === 'jobs' || name === 'connection') return undefined
      return undefined
    },
    sessions: { binding: () => undefined, fork: async () => {} },
    workspaces: { archiveSession: async () => {}, items: [] },
    sessionLogDownload: { download() {} },
    layout: { toggleSidebar() {}, selectPanel() {} },
  }
  const storeState = { view: 'home', workspace: 'all' }
  const actions = {
    shows: [],
    filter() {},
    show(value) { this.shows.push(value); storeState.view = value },
  }
  const workspaceSnapshot = { items: [WS_ITEM('local-1', '本地项目')], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }
  const sessionsSnapshot = { ids: [], byId: {}, phase: 'ready' }
  const enLocale = en
  let tree
  try {
    mods.index.apply(ctx)
    const routing = effects.find((e) => e.label === 'dsh-mobile-nav: notification click session routing')
    assert.ok(routing, 'routing effect registered')
    routing.producer()
    assert.deepEqual(opened, ['sess-123'], 'cold-start query opens the target session')
    assert.strictEqual(windowStub.history.replaced.url, '/?keep=1#h', 'only session param removed, path/other params/hash preserved')
    runtime.render(mods.home.MobileHome, {
      useStore: (sel) => sel(storeState),
      useSessions: (sel) => sel(sessionsSnapshot),
      useWorkspaces: (sel) => sel(workspaceSnapshot),
      useSessionPendingInteraction: (sel) => sel(new Map()),
      useConnectionState: (sel) => sel('connected'),
      actions,
      openSession() {},
      startSession() {},
      downloadSessionLog() {},
      archiveSession: async () => {},
      t: (key) => enLocale[key] ?? key,
    })
    assert.deepEqual(actions.shows, ['session'], 'phone shell enters session view for cold-start session')
    assert.equal(globalThis.history.pushed.length, 1, 'SESSION_LAYER pushed once')
  } finally {
    runtime.cleanup()
    if (prevDocument === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true, writable: true })
    if (prevLocalStorage === undefined) delete globalThis.localStorage
    else Object.defineProperty(globalThis, 'localStorage', { value: prevLocalStorage, configurable: true, writable: true })
    if (prevFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = prevFetch
    if (prevHistory === undefined) delete globalThis.history
    else Object.defineProperty(globalThis, 'history', { value: prevHistory, configurable: true, writable: true })
    if (prevLocation === undefined) delete globalThis.location
    else Object.defineProperty(globalThis, 'location', { value: prevLocation, configurable: true, writable: true })
  }
})

function createRoutingHarness(options = {}) {
  const phone = options.phone ?? true
  const search = options.search ?? ''
  const hash = options.hash ?? ''
  const { windowStub, documentStub } = makeBrowserGlobals({ phone })
  windowStub.location = {
    origin: 'https://example.test',
    href: `https://example.test/${search}${hash}`,
    pathname: '/',
    search,
    hash,
  }
  windowStub.history = {
    state: null,
    replaced: null,
    replaceState(state, _title, url) { this.replaced = { state, url } },
  }
  windowStub.__DSH_PWA__ = options.pwa ?? {}
  const prevDocument = globalThis.document
  const prevLocalStorage = globalThis.localStorage
  const prevFetch = globalThis.fetch
  const prevHistory = globalThis.history
  const prevLocation = globalThis.location
  Object.defineProperty(globalThis, 'document', { value: documentStub, configurable: true, writable: true })
  const { storage } = makeStorage({})
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
  globalThis.fetch = async () => ({ ok: false })
  Object.defineProperty(globalThis, 'location', { value: windowStub.location, configurable: true, writable: true })
  const historyStub = {
    pushed: [],
    pushState(state, _title, url) { this.pushed.push({ state, url }) },
    replaceState() {},
    back() {},
  }
  Object.defineProperty(globalThis, 'history', { value: historyStub, configurable: true, writable: true })
  const runtime = createHookRuntime()
  const mods = loadClientModules({
    index: './client/index.js',
    home: './client/MobileHome.js',
  }, {
    react: runtime.react,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  }, windowStub)
  const opened = []
  const effects = []
  const injects = []
  const slotConfigs = []
  let uiState = options.uiWorkspace
  if (uiState === undefined) {
    uiState = { openSession(id) { opened.push(id) }, startSession() {}, archiveSession: async () => {} }
  }
  const getUi = options.getUi ?? (() => uiState)
  const ctx = {
    effect(producer, label) { effects.push({ label, producer }); return () => {} },
    inject(services, cb) {
      const handle = options.injectImpl ? options.injectImpl(services, cb, injects) : undefined
      injects.push({ services, cb, handle })
      return handle ?? (() => {})
    },
    locale: { register() { return () => {} } },
    slots: {
      inject(name, factory) {
        if (name === 'shell.overlay' && typeof factory === 'function') factory()
        return () => {}
      },
      register(config) {
        slotConfigs.push(config)
        return () => {}
      },
    },
    get(name) {
      if (name === 'uiWorkspace') return getUi()
      if (name === 'connection') return options.connection
      return undefined
    },
    sessions: { binding: () => undefined, fork: async () => {} },
    workspaces: { archiveSession: async () => {}, items: [] },
    sessionLogDownload: { download() {} },
    layout: { toggleSidebar() {}, selectPanel() {} },
  }
  const storeState = { view: 'home', workspace: 'all' }
  const actions = {
    shows: [],
    filter() {},
    show(value) { this.shows.push(value); storeState.view = value },
  }
  const workspaceSnapshot = { items: [WS_ITEM('local-1', '本地项目')], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }
  const sessionsSnapshot = { ids: [], byId: {}, phase: 'ready' }
  const baseHomeProps = {
    useStore: (sel) => sel(storeState),
    useSessions: (sel) => sel(sessionsSnapshot),
    useWorkspaces: (sel) => sel(workspaceSnapshot),
    useSessionPendingInteraction: (sel) => sel(new Map()),
    useConnectionState: (sel) => sel('connected'),
    actions,
    openSession() {},
    startSession() {},
    downloadSessionLog() {},
    archiveSession: async () => {},
    t: (key) => en[key] ?? key,
  }
  const renderMobileHome = (overrides = {}) => runtime.render(mods.home.MobileHome, { ...baseHomeProps, ...overrides })
  const applyIndex = () => {
    mods.index.apply(ctx)
    const routing = effects.find((e) => e.label === 'dsh-mobile-nav: notification click session routing')
    assert.ok(routing, 'routing effect registered')
    routing.producer()
    return routing
  }
  const cleanup = () => {
    runtime.cleanup()
    if (prevDocument === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true, writable: true })
    if (prevLocalStorage === undefined) delete globalThis.localStorage
    else Object.defineProperty(globalThis, 'localStorage', { value: prevLocalStorage, configurable: true, writable: true })
    if (prevFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = prevFetch
    if (prevHistory === undefined) delete globalThis.history
    else Object.defineProperty(globalThis, 'history', { value: prevHistory, configurable: true, writable: true })
    if (prevLocation === undefined) delete globalThis.location
    else Object.defineProperty(globalThis, 'location', { value: prevLocation, configurable: true, writable: true })
  }
  return { windowStub, historyStub, runtime, mods, opened, effects, injects, slotConfigs, ctx, actions, storeState, renderMobileHome, applyIndex, cleanup }
}

test('MF-1 non-phone viewport: routing effect adds no listener, opens no session and leaves URL untouched', () => {
  const h = createRoutingHarness({ phone: false, search: '?session=desktop&keep=1', hash: '#h' })
  try {
    h.applyIndex()
    assert.equal(h.windowStub.map.get('dsh-pwa:notification-click')?.size ?? 0, 0, 'non-phone viewport registers zero listeners')
    assert.deepEqual(h.opened, [], 'no openSession on non-phone cold start')
    assert.equal(h.windowStub.history.replaced, null, 'no replaceState on non-phone cold start')
    h.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:notification-click', { detail: { sessionId: 'desktop' } }))
    assert.deepEqual(h.opened, [], 'no openSession on non-phone notification click')
    assert.equal(h.windowStub.history.replaced, null, 'URL stays untouched on non-phone notification click')
  } finally {
    h.cleanup()
  }
})

test('MF-6a notification click before MobileHome mounts still switches the phone shell into session view', () => {
  const h = createRoutingHarness({ phone: true })
  try {
    h.applyIndex()
    h.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:notification-click', { detail: { sessionId: 'sess-early' } }))
    assert.deepEqual(h.opened, ['sess-early'], 'session opens once before mount')
    h.renderMobileHome()
    assert.deepEqual(h.actions.shows, ['session'], 'mount consumes the pending session and enters session view')
    assert.equal(h.historyStub.pushed.length, 1, 'SESSION_LAYER pushed once after mount')
    assert.equal(h.mods.home.consumePendingNotificationSession(), null, 'pending session consumed exactly once')
  } finally {
    h.cleanup()
  }
})

test('MF-6b notification click with uiWorkspace unavailable defers one-shot openSession and still switches view', () => {
  let uiReady = false
  const lateUi = { openSession(id) { h.opened.push(id) }, startSession() {}, archiveSession: async () => {} }
  const h = createRoutingHarness({
    phone: true,
    getUi: () => (uiReady ? lateUi : undefined),
    injectImpl: (services, cb) => {
      if (!services.includes('uiWorkspace')) return undefined
      return { dispose() { h.injects.disposed += 1 } }
    },
  })
  try {
    h.injects.disposed = 0
    h.applyIndex()
    h.renderMobileHome()
    h.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:notification-click', { detail: { sessionId: 'sess-late' } }))
    assert.deepEqual(h.actions.shows, ['session'], 'view switches even when uiWorkspace is not ready yet')
    assert.deepEqual(h.opened, [], 'session waits for uiWorkspace')
    const waiting = h.injects.find((entry) => entry.services.includes('uiWorkspace'))
    assert.ok(waiting, 'delayed uiWorkspace injection registered')
    uiReady = true
    waiting.cb({ get: (name) => (name === 'uiWorkspace' ? lateUi : undefined) })
    assert.deepEqual(h.opened, ['sess-late'], 'delayed uiWorkspace callback opens the session once')
    waiting.cb({ get: (name) => (name === 'uiWorkspace' ? lateUi : undefined) })
    assert.deepEqual(h.opened, ['sess-late'], 're-provided uiWorkspace callback stays one-shot')
    assert.equal(h.injects.disposed, 1, 'injection handle disposed after consume')
  } finally {
    h.cleanup()
  }
})

test('MF-5 cold-start deep link waits for uiWorkspace with a one-shot callback', () => {
  let uiReady = false
  const lateUi = { openSession(id) { h.opened.push(id) }, startSession() {}, archiveSession: async () => {} }
  const h = createRoutingHarness({
    phone: true,
    search: '?session=deep-link&keep=1',
    hash: '#h',
    getUi: () => (uiReady ? lateUi : undefined),
    injectImpl: (services, cb) => {
      if (!services.includes('uiWorkspace')) return undefined
      return { dispose() { h.injects.disposed += 1 } }
    },
  })
  try {
    h.injects.disposed = 0
    h.applyIndex()
    assert.equal(h.windowStub.history.replaced.url, '/?keep=1#h')
    assert.deepEqual(h.opened, [])
    const waiting = h.injects.find((entry) => entry.services.includes('uiWorkspace'))
    assert.ok(waiting)
    uiReady = true
    waiting.cb({ get: (name) => (name === 'uiWorkspace' ? lateUi : undefined) })
    assert.deepEqual(h.opened, ['deep-link'])
    assert.equal(h.injects.disposed, 1)
    waiting.cb({ get: (name) => (name === 'uiWorkspace' ? lateUi : undefined) })
    assert.deepEqual(h.opened, ['deep-link'], 're-provisioned uiWorkspace never reopens the deep link')
  } finally {
    h.cleanup()
  }
})

test('MF-1 dynamic viewport: phone click with pending uiWorkspace cancelled on switching to desktop', () => {
  let uiReady = false
  const lateUi = { openSession(id) { h.opened.push(id) }, startSession() {}, archiveSession: async () => {} }
  const h = createRoutingHarness({
    phone: true,
    getUi: () => (uiReady ? lateUi : undefined),
    injectImpl: (services, cb) => {
      if (!services.includes('uiWorkspace')) return undefined
      return { dispose() { h.injects.disposed += 1 } }
    },
  })
  try {
    h.injects.disposed = 0
    h.applyIndex()
    h.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:notification-click', { detail: { sessionId: 'sess-switch' } }))
    const waiting = h.injects.find((entry) => entry.services.includes('uiWorkspace'))
    assert.ok(waiting, 'delayed uiWorkspace callback registered on phone')
    h.windowStub.phoneQuery.dispatch(false)
    assert.ok(h.injects.disposed >= 1, 'switching to desktop disposes pending injection')
    uiReady = true
    waiting.cb({ get: (name) => (name === 'uiWorkspace' ? lateUi : undefined) })
    assert.deepEqual(h.opened, [], 'late uiWorkspace after switching to desktop never calls openSession')
  } finally {
    h.cleanup()
  }
})

test('MF-1 dynamic viewport: phone to desktop switch removes listener before React effect cleanup', () => {
  const h = createRoutingHarness({ phone: true })
  try {
    h.applyIndex()
    h.renderMobileHome()
    const pushedBeforeSwitch = h.historyStub.pushed.length
    const beforeSwitch = h.windowStub.map.get('dsh-pwa:notification-click')?.size ?? 0
    assert.ok(beforeSwitch >= 1, 'router listener attached on phone')
    h.windowStub.phoneQuery.dispatch(false)
    const afterSwitch = h.windowStub.map.get('dsh-pwa:notification-click')?.size ?? 0
    assert.ok(afterSwitch < beforeSwitch, 'router listener removed when switching to desktop')
    h.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:notification-click', { detail: { sessionId: 'sess-late-switch' } }))
    assert.deepEqual(h.opened, [], 'notification after switch does not open session')
    assert.deepEqual(h.actions.shows, [], 'MobileHome does not switch view after switching to desktop')
    assert.equal(h.historyStub.pushed.length, pushedBeforeSwitch, 'no history layer pushed after switching to desktop')
  } finally {
    h.cleanup()
  }
})

test('MF-1 dynamic viewport: desktop startup switching to phone then notification opens session once', () => {
  const h = createRoutingHarness({ phone: false })
  try {
    h.applyIndex()
    assert.equal(h.windowStub.map.get('dsh-pwa:notification-click')?.size ?? 0, 0)
    h.windowStub.phoneQuery.dispatch(true)
    assert.equal(h.windowStub.map.get('dsh-pwa:notification-click')?.size ?? 0, 1, 'listener attached when switching to phone')
    h.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:notification-click', { detail: { sessionId: 'sess-phone' } }))
    assert.deepEqual(h.opened, ['sess-phone'], 'notification click after switching to phone opens once')
  } finally {
    h.cleanup()
  }
})

test('MF-6 inject.js bridge buffers notification click before applyIndex and consumes it once on mount', () => {
  const injectSrc = readFileSync(new URL('../pwa/inject.js', import.meta.url), 'utf8')
  const pwa = {}
  let uiReady = false
  const lateUi = { openSession(id) { h.opened.push(id) }, startSession() {}, archiveSession: async () => {} }
  const h = createRoutingHarness({
    phone: true,
    pwa,
    getUi: () => (uiReady ? lateUi : undefined),
    injectImpl: (services) => {
      if (!services.includes('uiWorkspace')) return undefined
      return { dispose() { h.injects.disposed += 1 } }
    },
  })
  try {
    h.injects.disposed = 0
    // Minimal inject.js sandbox sharing the routing harness window.
    const swListeners = {}
    const win = {
      location: { origin: 'https://example.test', host: 'example.test', href: 'https://example.test/', pathname: '/', search: '', replace() {} },
      matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' }),
      navigator: {
        language: 'en',
        userAgent: 'Mozilla/5.0 (Linux; Android 14)',
        onLine: true,
        serviceWorker: {
          addEventListener: (ev, fn) => { swListeners[ev] = fn },
          register: async () => ({}),
          ready: Promise.resolve({}),
        },
      },
      document: {
        readyState: 'complete',
        visibilityState: 'visible',
        documentElement: { getAttribute: () => null },
        head: { appendChild() {}, querySelector: () => null },
        body: { appendChild() {}, querySelector: () => null },
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: () => ({ style: {}, setAttribute() {}, remove() {}, appendChild() {} }),
        addEventListener: () => {},
      },
      addEventListener: () => {},
      dispatchEvent: () => true,
      __DSH_PWA__: pwa,
    }
    vmMod.runInNewContext(injectSrc, {
      window: win,
      location: win.location,
      document: win.document,
      navigator: win.navigator,
      localStorage: win.localStorage,
      sessionStorage: win.sessionStorage,
      CustomEvent: globalThis.CustomEvent,
      Response,
      URL,
      Date,
      Math,
      Object,
      JSON,
      Promise,
      Uint8Array,
      ArrayBuffer,
      fetch: (...a) => win.fetch(...a),
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
      console,
    }, { filename: 'inject.js' })
    assert.equal(typeof swListeners.message, 'function', 'inject.js installed message bridge')
    swListeners.message({ data: { type: 'dsh-pwa-notification-click', sessionId: 'sess-bridge', url: '/?session=sess-bridge' } })
    assert.equal(pwa.pendingNotificationSession.sessionId, 'sess-bridge', 'inject buffers pending click session id')
    assert.equal(pwa.pendingNotificationSession.url, '/?session=sess-bridge', 'inject buffers pending click url')
    // applyIndex mounts after inject buffered the click; buffered click must
    // open the session once and clear the bridge buffer.
    h.applyIndex()
    assert.equal(pwa.pendingNotificationSession, null, 'bridge buffer is cleared at applyIndex mount')
    assert.deepEqual(h.opened, [], 'buffered inject click waits for uiWorkspace')
    const waiting = h.injects.find((entry) => entry.services.includes('uiWorkspace'))
    assert.ok(waiting, 'buffered inject click registered the delayed uiWorkspace callback')
    uiReady = true
    waiting.cb({ get: (name) => (name === 'uiWorkspace' ? lateUi : undefined) })
    assert.deepEqual(h.opened, ['sess-bridge'], 'buffered inject click opens exactly once when uiWorkspace becomes ready')
    h.renderMobileHome()
    assert.deepEqual(h.actions.shows, ['session'], 'phone shell enters session view from buffered click')
    h.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:notification-click', { detail: { sessionId: 'sess-bridge', url: '/?session=sess-bridge' } }))
    assert.deepEqual(h.opened, ['sess-bridge', 'sess-bridge'], 'a fresh click opens once more; the bridge buffer does not replay')
    swListeners.message({ data: { type: 'dsh-pwa-auth-lost' } })
    assert.equal(pwa.authLost, true, 'inject marks auth-lost for the client bridge')
    assert.equal(pwa.pendingNotificationSession, null, 'inject clears buffered pending click on auth-lost')
    swListeners.message({ data: { type: 'dsh-pwa-notification-click', sessionId: 'sess-after-loss', url: '/?session=sess-after-loss' } })
    assert.equal(pwa.pendingNotificationSession, null, 'post-auth-lost click does not refill the bridge buffer')
  } finally {
    h.cleanup()
  }
})

test('MF-6 auth-lost cancels buffered notification open and blocks later MobileHome session view', () => {
  let uiReady = false
  const pwa = {}
  const lateUi = { openSession(id) { h.opened.push(id) }, startSession() {}, archiveSession: async () => {} }
  const h = createRoutingHarness({
    phone: true,
    pwa,
    getUi: () => (uiReady ? lateUi : undefined),
    injectImpl: (services) => {
      if (!services.includes('uiWorkspace')) return undefined
      return { dispose() { h.injects.disposed += 1 } }
    },
  })
  try {
    h.injects.disposed = 0
    pwa.pendingNotificationSession = { sessionId: 'sess-lost', url: '/?session=sess-lost' }
    h.applyIndex()
    assert.deepEqual(h.opened, [], 'buffered click waits while uiWorkspace is unavailable')
    const waiting = h.injects.find((entry) => entry.services.includes('uiWorkspace'))
    assert.ok(waiting, 'delayed injection registered before auth-lost')
    pwa.authLost = true
    pwa.pendingNotificationSession = null
    h.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:auth-lost'))
    assert.ok(h.injects.disposed >= 1, 'auth-lost disposes pending delayed uiWorkspace injection')
    uiReady = true
    waiting.cb({ get: (name) => (name === 'uiWorkspace' ? lateUi : undefined) })
    assert.deepEqual(h.opened, [], 'auth-lost prevents delayed uiWorkspace callback from opening session')
    h.renderMobileHome()
    assert.deepEqual(h.actions.shows, [], 'auth-lost keeps MobileHome from showing session view')
    assert.equal(h.historyStub.pushed.length, 0, 'auth-lost prevents SESSION_LAYER history push')
    assert.equal(h.mods.home.consumePendingNotificationSession(), null, 'pending session consumed/cleared on auth-lost')
    h.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:notification-click', { detail: { sessionId: 'sess-after-auth-lost' } }))
    assert.deepEqual(h.opened, [], 'post-auth-lost notification click is ignored by the router')
    assert.equal(h.actions.shows.length, 0)
    assert.equal(h.historyStub.pushed.length, 0)
  } finally {
    h.cleanup()
  }
})

test('MF-6 delayed uiWorkspace readiness preserves deep-link session across inject.js reload and 12s manual retry, then clears on open, auth-lost, or cancel', () => {
  const injectSrc = readFileSync(new URL('../pwa/inject.js', import.meta.url), 'utf8')

  const makeDelayedFixture = (search = '?session=deep-link') => {
    const pwa = {}
    let uiReady = false
    const lateUi = { openSession(id) { h.opened.push(id) }, startSession() {}, archiveSession: async () => {} }
    const h = createRoutingHarness({
      phone: true,
      pwa,
      search,
      getUi: () => (uiReady ? lateUi : undefined),
      injectImpl: (services) => {
        if (!services.includes('uiWorkspace')) return undefined
        return { dispose() { h.injects.disposed += 1 } }
      },
    })
    h.injects.disposed = 0
    const swListeners = {}
    const docListeners = {}
    const replacedUrls = []
    const timers = []
    let nowMs = 1_000_000
    class FakeDate extends Date {
      constructor(...args) {
        if (args.length === 0) super(nowMs)
        else super(...args)
      }
      static now() { return nowMs }
    }
    const makeEl = (tag) => {
      const attrs = new Map()
      const el = {
        tagName: String(tag || 'div').toUpperCase(),
        id: '',
        textContent: '',
        hidden: false,
        disabled: false,
        style: {},
        children: [],
        parentNode: null,
        listeners: {},
        get childElementCount() { return el.children.length },
        get firstElementChild() { return el.children[0] || null },
        setAttribute(k, v) { attrs.set(String(k), String(v)) },
        removeAttribute(k) { attrs.delete(String(k)) },
        getAttribute(k) { return attrs.has(String(k)) ? attrs.get(String(k)) : null },
        hasAttribute(k) { return attrs.has(String(k)) },
        addEventListener(ev, fn) { (el.listeners[ev] ||= []).push(fn) },
        removeEventListener(ev, fn) {
          if (!el.listeners[ev]) return
          el.listeners[ev] = el.listeners[ev].filter((f) => f !== fn)
        },
        appendChild(c) { c.parentNode = el; el.children.push(c); return c },
        remove() {
          if (el.parentNode) {
            el.parentNode.children = el.parentNode.children.filter((c) => c !== el)
            el.parentNode = null
          }
        },
        querySelector(sel) {
          if (sel === '.zb-msg' || sel === '#dsh-zen-boot-msg') return msgEl
          if (sel === '[data-act="retry"]') return retryEl
          const attrMatch = /^\[([a-z0-9-]+)="([^"]*)"\]$/i.exec(sel)
          if (attrMatch) {
            const [, attrName, attrVal] = attrMatch
            const findIn = (node) => {
              for (const child of node.children || []) {
                if (child.getAttribute(attrName) === attrVal) return child
                const nested = findIn(child)
                if (nested) return nested
              }
              return null
            }
            return findIn(el)
          }
          return null
        },
      }
      return el
    }
    const rootEl = makeEl('div')
    rootEl.id = 'root'
    const bootEl = makeEl('div')
    bootEl.id = 'dsh-zen-boot'
    const msgEl = makeEl('p')
    const retryEl = makeEl('button')
    retryEl.hidden = true
    bootEl.appendChild(msgEl)
    bootEl.appendChild(retryEl)
    const bodyEl = makeEl('body')
    bodyEl.appendChild(rootEl)
    bodyEl.appendChild(bootEl)
    const headEl = makeEl('head')

    // Share location state between routing harness (removeSessionQueryParam) and inject.js.
    const sharedLocation = h.windowStub.location
    sharedLocation.replace = (target) => replacedUrls.push(target)
    h.windowStub.history.replaceState = (state, _title, url) => {
      h.windowStub.history.replaced = { state, url }
      if (typeof url === 'string') {
        const parsed = new URL(url, sharedLocation.origin)
        sharedLocation.pathname = parsed.pathname
        sharedLocation.search = parsed.search
        sharedLocation.hash = parsed.hash
        sharedLocation.href = parsed.href
      }
    }

    const win = {
      location: sharedLocation,
      matchMedia: (q) => ({
        matches: q === '(max-width: 767px)',
        addEventListener() {},
        removeEventListener() {},
      }),
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' }),
      navigator: {
        language: 'en',
        userAgent: 'Mozilla/5.0 (Linux; Android 14)',
        onLine: true,
        serviceWorker: {
          addEventListener: (ev, fn) => { (swListeners[ev] ||= []).push(fn) },
          register: async () => ({}),
          ready: Promise.resolve({}),
        },
      },
      document: {
        readyState: 'loading',
        visibilityState: 'visible',
        documentElement: { getAttribute: () => null },
        head: headEl,
        body: bodyEl,
        getElementById: (id) => {
          if (id === 'root') return rootEl
          if (id === 'dsh-zen-boot') return bootEl
          for (const container of [bodyEl, headEl]) {
            const match = (container.children || []).find((c) => c.id === id)
            if (match) return match
          }
          return null
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: (tag) => makeEl(tag),
        addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn) },
      },
      addEventListener() {},
      dispatchEvent: (ev) => h.windowStub.dispatchEvent(ev),
      __DSH_PWA__: pwa,
    }
    vmMod.runInNewContext(injectSrc, {
      window: win,
      self: win,
      location: sharedLocation,
      document: win.document,
      navigator: win.navigator,
      localStorage: win.localStorage,
      sessionStorage: win.sessionStorage,
      CustomEvent: globalThis.CustomEvent,
      MutationObserver: class { observe() {} disconnect() {} },
      Response,
      URL,
      URLSearchParams,
      Date: FakeDate,
      Math,
      Object,
      JSON,
      Promise,
      fetch: (...a) => win.fetch(...a),
      setTimeout: (fn, ms) => {
        const entry = { fn, ms, cleared: false }
        timers.push(entry)
        return timers.length
      },
      clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true },
      setInterval: () => 1,
      clearInterval: () => {},
      console,
    }, { filename: 'inject.js' })
    win.document.readyState = 'interactive'
    for (const fn of [...(docListeners.readystatechange || [])]) fn()
    const syncHomeDomFromTree = (tree) => {
      const findVnode = (node) => {
        if (!node || typeof node !== 'object') return null
        if (node.props && node.props['data-mobile-nav'] === 'home') return node
        const children = node.props && node.props.children
        if (Array.isArray(children)) {
          for (const child of children) {
            const found = findVnode(child)
            if (found) return found
          }
        } else if (children && typeof children === 'object') {
          return findVnode(children)
        }
        return null
      }
      const homeVnode = findVnode(tree)
      assert.ok(homeVnode, 'MobileHome rendered [data-mobile-nav="home"]')
      let homeEl = rootEl.querySelector('[data-mobile-nav="home"]')
      if (!homeEl) {
        homeEl = makeEl('div')
        homeEl.setAttribute('data-mobile-nav', 'home')
        rootEl.appendChild(homeEl)
      }
      homeEl.setAttribute('data-view', String(homeVnode.props['data-view'] ?? ''))
      homeEl.setAttribute('aria-hidden', String(Boolean(homeVnode.props['aria-hidden'])))
      homeEl.setAttribute('aria-busy', String(Boolean(homeVnode.props['aria-busy'])))
      return homeEl
    }
    return {
      h, pwa, lateUi, swListeners, replacedUrls, timers, retryEl, bodyEl, rootEl,
      setUiReady: (v) => { uiReady = v },
      advanceClock: (ms) => { nowMs += ms },
      syncHomeDomFromTree,
      getUpdateBanner: () => win.document.getElementById('dsh-zen-update-banner'),
    }
  }

  // 1. Shell-updated reload while uiWorkspace is still unavailable preserves deep-link session
  const fxReload = makeDelayedFixture('?session=deep-link')
  try {
    fxReload.h.applyIndex()
    assert.deepEqual(fxReload.h.opened, [], 'deep-link waits for uiWorkspace')
    assert.equal(fxReload.h.windowStub.location.search, '', 'applyIndex stripped ?session from URL')
    assert.equal(fxReload.pwa.pendingNotificationSession, null, 'bridge buffer cleared on applyIndex')
    assert.equal(fxReload.pwa.pendingRouteSession, 'deep-link', 'temporary pendingRouteSession retained until takeover')
    for (const fn of [...(fxReload.swListeners.message || [])]) {
      fn({ data: { type: 'dsh-pwa-shell-updated', etag: 'W/"delayed-1"' } })
    }
    assert.deepEqual(fxReload.replacedUrls, ['/?session=deep-link&__dsh_pwa_retry=1'])
  } finally {
    fxReload.h.cleanup()
  }

  // 2. Manual retry after 12s slow timer while uiWorkspace is still unavailable preserves deep-link session,
  //    and once uiWorkspace opens the session, pendingRouteSession is cleared
  const fxManual = makeDelayedFixture('?session=deep-link')
  try {
    fxManual.h.applyIndex()
    const slowTimer = fxManual.timers.find((t) => t.ms === 12000 && !t.cleared)
    assert.ok(slowTimer, '12s slow timer is armed')
    fxManual.advanceClock(12_000)
    slowTimer.fn()
    assert.equal(fxManual.retryEl.hidden, false, 'Retry button is visible after 12s')
    assert.equal(fxManual.retryEl.disabled, false, 'Retry button is enabled after 12s')
    fxManual.retryEl.listeners.click[0]()
    assert.deepEqual(fxManual.replacedUrls, ['/?session=deep-link&__dsh_pwa_retry=1'])

    const waiting = fxManual.h.injects.find((entry) => entry.services.includes('uiWorkspace'))
    assert.ok(waiting, 'delayed uiWorkspace callback registered')
    fxManual.setUiReady(true)
    waiting.cb({ get: (name) => (name === 'uiWorkspace' ? fxManual.lateUi : undefined) })
    assert.deepEqual(fxManual.h.opened, ['deep-link'], 'session opened once uiWorkspace becomes ready')
    assert.equal(fxManual.pwa.pendingRouteSession, null, 'pendingRouteSession cleared immediately after takeover')
  } finally {
    fxManual.h.cleanup()
  }

  // 3. Explicit cancellation (viewport switch to desktop) clears pendingRouteSession so retry drops it
  const fxCancel = makeDelayedFixture('?session=deep-link')
  try {
    fxCancel.h.applyIndex()
    assert.equal(fxCancel.pwa.pendingRouteSession, 'deep-link')
    fxCancel.h.windowStub.phoneQuery.dispatch(false)
    assert.equal(fxCancel.pwa.pendingRouteSession, null, 'disable() clears pendingRouteSession')
    for (const fn of [...(fxCancel.swListeners.message || [])]) {
      fn({ data: { type: 'dsh-pwa-shell-updated', etag: 'W/"delayed-cancel"' } })
    }
    assert.deepEqual(fxCancel.replacedUrls, ['/?__dsh_pwa_retry=1'])
  } finally {
    fxCancel.h.cleanup()
  }

  // 4. Auth-lost clears pendingRouteSession and prevents carrying session on retry
  const fxAuthLost = makeDelayedFixture('?session=deep-link')
  try {
    fxAuthLost.h.applyIndex()
    assert.equal(fxAuthLost.pwa.pendingRouteSession, 'deep-link')
    fxAuthLost.pwa.authLost = true
    fxAuthLost.h.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:auth-lost'))
    assert.equal(fxAuthLost.pwa.pendingRouteSession, null, 'auth-lost clears pendingRouteSession')
    for (const fn of [...(fxAuthLost.swListeners.message || [])]) {
      fn({ data: { type: 'dsh-pwa-shell-updated', etag: 'W/"delayed-auth-lost"' } })
    }
    assert.deepEqual(fxAuthLost.replacedUrls, ['/?__dsh_pwa_retry=1'])
  } finally {
    fxAuthLost.h.cleanup()
  }

  // 5. Phone cold-starts with ?session=old, MobileHome mounts and switches to session view
  //    (aria-hidden="true" -> isRealUiMounted() === true) BEFORE uiWorkspace is ready.
  //    Shell update shows the update banner; clicking Refresh must still preserve pendingRouteSession='old'.
  const fxMountedPending = makeDelayedFixture('?session=old')
  try {
    fxMountedPending.h.applyIndex()
    assert.deepEqual(fxMountedPending.h.opened, [], 'openSession not called while uiWorkspace is unavailable')
    assert.equal(fxMountedPending.h.windowStub.location.search, '', 'URL query param cleared on applyIndex')
    assert.equal(fxMountedPending.pwa.pendingRouteSession, 'old', 'pendingRouteSession retained while waiting for uiWorkspace')

    // First render triggers MobileHome effect consuming pending notification flag -> actions.show('session');
    // second render produces <div data-mobile-nav="home" data-view="session" aria-hidden="true">.
    fxMountedPending.h.renderMobileHome()
    assert.deepEqual(fxMountedPending.h.actions.shows, ['session'], 'MobileHome switched to session view before uiWorkspace ready')
    const sessionTree = fxMountedPending.h.renderMobileHome()
    const homeEl = fxMountedPending.syncHomeDomFromTree(sessionTree)
    assert.equal(homeEl.getAttribute('aria-hidden'), 'true', 'home container marked aria-hidden="true" in session view')
    assert.deepEqual(fxMountedPending.h.opened, [], 'uiWorkspace still not ready after MobileHome switch')

    for (const fn of [...(fxMountedPending.swListeners.message || [])]) {
      fn({ data: { type: 'dsh-pwa-shell-updated', etag: 'W/"mounted-session-pending-1"' } })
    }
    assert.deepEqual(fxMountedPending.replacedUrls, [], 'mounted session view defers auto-reload and shows update banner')
    const banner = fxMountedPending.getUpdateBanner()
    assert.ok(banner, 'update banner rendered when isRealUiMounted() is true')
    const refreshBtn = banner.querySelector('[data-act="refresh"]')
    assert.ok(refreshBtn && refreshBtn.listeners.click && refreshBtn.listeners.click.length > 0, 'refresh button wired')
    refreshBtn.listeners.click[0]()
    assert.deepEqual(
      fxMountedPending.replacedUrls,
      ['/?session=old&__dsh_pwa_retry=1'],
      'update-banner refresh preserves pendingRouteSession while uiWorkspace has not opened the session yet',
    )
  } finally {
    fxMountedPending.h.cleanup()
  }

  // 6. Once uiWorkspace opens the session on a mounted page, pendingRouteSession is cleared and
  //    an unconsumed pendingNotificationSession is still NOT recovered on update-banner refresh.
  const fxMountedOpened = makeDelayedFixture('?session=old')
  try {
    fxMountedOpened.h.applyIndex()
    fxMountedOpened.h.renderMobileHome()
    const sessionTree = fxMountedOpened.h.renderMobileHome()
    fxMountedOpened.syncHomeDomFromTree(sessionTree)

    const waiting = fxMountedOpened.h.injects.find((entry) => entry.services.includes('uiWorkspace'))
    assert.ok(waiting, 'delayed uiWorkspace callback registered')
    fxMountedOpened.setUiReady(true)
    waiting.cb({ get: (name) => (name === 'uiWorkspace' ? fxMountedOpened.lateUi : undefined) })
    assert.deepEqual(fxMountedOpened.h.opened, ['old'], 'uiWorkspace opened the session')
    assert.equal(fxMountedOpened.pwa.pendingRouteSession, null, 'pendingRouteSession cleared after openSession')

    // Even if a stale unconsumed notification buffer exists on a mounted page, refresh must NOT resurrect it.
    fxMountedOpened.pwa.pendingNotificationSession = { sessionId: 'stale-notif', url: '/?session=stale-notif' }
    for (const fn of [...(fxMountedOpened.swListeners.message || [])]) {
      fn({ data: { type: 'dsh-pwa-shell-updated', etag: 'W/"mounted-opened-2"' } })
    }
    const banner = fxMountedOpened.getUpdateBanner()
    assert.ok(banner, 'update banner rendered on mounted page')
    const refreshBtn = banner.querySelector('[data-act="refresh"]')
    assert.ok(refreshBtn && refreshBtn.listeners.click && refreshBtn.listeners.click.length > 0, 'refresh button wired')
    refreshBtn.listeners.click[0]()
    assert.deepEqual(
      fxMountedOpened.replacedUrls,
      ['/?__dsh_pwa_retry=1'],
      'mounted page after takeover neither carries cleared pendingRouteSession nor resurrects pendingNotificationSession',
    )
  } finally {
    fxMountedOpened.h.cleanup()
  }

  // 7. Mounted session-view pending route is cleared on auth-lost and does not carry session on refresh.
  const fxMountedAuthLost = makeDelayedFixture('?session=old')
  try {
    fxMountedAuthLost.h.applyIndex()
    fxMountedAuthLost.h.renderMobileHome()
    const sessionTree = fxMountedAuthLost.h.renderMobileHome()
    fxMountedAuthLost.syncHomeDomFromTree(sessionTree)
    assert.equal(fxMountedAuthLost.pwa.pendingRouteSession, 'old')

    for (const fn of [...(fxMountedAuthLost.swListeners.message || [])]) {
      fn({ data: { type: 'dsh-pwa-shell-updated', etag: 'W/"mounted-auth-lost-3"' } })
    }
    const banner = fxMountedAuthLost.getUpdateBanner()
    assert.ok(banner, 'update banner rendered before auth-lost')
    const refreshBtn = banner.querySelector('[data-act="refresh"]')
    assert.ok(refreshBtn && refreshBtn.listeners.click && refreshBtn.listeners.click.length > 0)

    fxMountedAuthLost.pwa.authLost = true
    fxMountedAuthLost.h.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:auth-lost'))
    assert.equal(fxMountedAuthLost.pwa.pendingRouteSession, null, 'auth-lost clears pendingRouteSession')
    refreshBtn.listeners.click[0]()
    assert.deepEqual(
      fxMountedAuthLost.replacedUrls,
      ['/?__dsh_pwa_retry=1'],
      'refresh after auth-lost drops session even on mounted session view',
    )
  } finally {
    fxMountedAuthLost.h.cleanup()
  }
})

test('MobileHome online event triggers reconnectHost with cooldown on phone/tablet and stays no-op on desktop', (t) => {
  const realDateNow = Date.now
  let fakeNow = 10_000
  Date.now = () => fakeNow
  t.after(() => { Date.now = realDateNow })

  let reconnectCalls = 0
  const harness = renderHarness({
    phone: true,
    connectionState: 'disconnected',
    reconnectHost: () => { reconnectCalls += 1 },
  })
  try {
    harness.render()
    // First online event while disconnected calls reconnectHost once.
    harness.windowStub.dispatchEvent(new Event('online'))
    assert.equal(reconnectCalls, 1, 'online while disconnected triggers reconnectHost once')

    // Rapid repeat online events within cooldown do not trigger duplicate reconnects.
    fakeNow += 500
    harness.windowStub.dispatchEvent(new Event('online'))
    fakeNow += 500
    harness.windowStub.dispatchEvent(new Event('online'))
    assert.equal(reconnectCalls, 1, 'rapid repeat online events within cooldown are suppressed')

    // After cooldown expires, another online event while still disconnected triggers reconnectHost again.
    fakeNow += harness.home.ONLINE_RECONNECT_COOLDOWN_MS
    harness.windowStub.dispatchEvent(new Event('online'))
    assert.equal(reconnectCalls, 2, 'online after cooldown triggers reconnectHost again')

    // When connected and reachable, online does not call reconnectHost.
    harness.connRef.state = 'connected'
    harness.render()
    fakeNow += harness.home.ONLINE_RECONNECT_COOLDOWN_MS + 100
    harness.windowStub.dispatchEvent(new Event('online'))
    assert.equal(reconnectCalls, 2, 'online while connected and reachable does not call reconnectHost')

    // When connected but revalidationUnreachable is true, online triggers reconnectHost.
    harness.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:revalidation-status', { detail: { status: 'unreachable' } }))
    harness.render()
    harness.windowStub.dispatchEvent(new Event('online'))
    assert.equal(reconnectCalls, 3, 'online while revalidationUnreachable triggers reconnectHost')
  } finally {
    harness.cleanup()
  }

  // Desktop (>= 1024px: phone=false, tablet=false) stays a strict no-op.
  let desktopReconnects = 0
  const desktop = renderHarness({
    phone: false,
    tablet: false,
    connectionState: 'disconnected',
    reconnectHost: () => { desktopReconnects += 1 },
  })
  try {
    assert.equal(desktop.render(), null)
    desktop.windowStub.dispatchEvent(new Event('online'))
    assert.equal(desktopReconnects, 0, 'desktop viewport never triggers reconnectHost on online')
  } finally {
    desktop.cleanup()
  }
})

test('MobileHome online reads live media queries when breakpoint flips before React rerenders', () => {
  const assertOnlineAfterFlip = (start, flip, expectedCalls, message) => {
    let reconnects = 0
    const harness = renderHarness({
      phone: start.phone,
      tablet: start.tablet,
      connectionState: 'disconnected',
      reconnectHost: () => { reconnects += 1 },
    })
    try {
      harness.render()
      flip(harness.windowStub)
      harness.windowStub.dispatchEvent(new Event('online'))
      assert.equal(reconnects, expectedCalls, message)
    } finally {
      harness.cleanup()
    }
  }

  assertOnlineAfterFlip(
    { phone: true, tablet: false },
    (ws) => { ws.phoneQuery.dispatch(false) },
    0,
    'phone -> desktop flip before rerender does not reconnect at >=1024px',
  )
  assertOnlineAfterFlip(
    { phone: false, tablet: true },
    (ws) => { ws.tabletQuery.dispatch(false) },
    0,
    'tablet -> desktop flip before rerender does not reconnect at >=1024px',
  )
  assertOnlineAfterFlip(
    { phone: false, tablet: false },
    (ws) => { ws.phoneQuery.dispatch(true) },
    1,
    'desktop -> phone flip before rerender triggers reconnectHost',
  )
  assertOnlineAfterFlip(
    { phone: false, tablet: false },
    (ws) => { ws.tabletQuery.dispatch(true) },
    1,
    'desktop -> tablet flip before rerender triggers reconnectHost',
  )
})

test('MobileHome online reconnect ignores undefined/connecting states and auth-lost, and asks for allowReload:false', (t) => {
  const realDateNow = Date.now
  let fakeNow = 100_000
  Date.now = () => fakeNow
  t.after(() => { Date.now = realDateNow })

  const calls = []
  const harness = renderHarness({
    phone: true,
    reconnectHost: (opts) => { calls.push(opts) },
  })
  try {
    harness.render()

    harness.connRef.state = undefined
    harness.render()
    harness.windowStub.dispatchEvent(new Event('online'))
    assert.equal(calls.length, 0, 'undefined connectionState must not trigger reconnect or a page reload')

    harness.connRef.state = 'connecting'
    harness.render()
    fakeNow += 5_000
    harness.windowStub.dispatchEvent(new Event('online'))
    assert.equal(calls.length, 0, 'a connecting handshake must not be interrupted by online')

    harness.connRef.state = 'disconnected'
    harness.render()
    fakeNow += 5_000
    harness.windowStub.dispatchEvent(new Event('online'))
    assert.deepEqual(calls, [{ allowReload: false }], 'disconnected online reconnect asks for no full-page reload')

    harness.windowStub.dispatchEvent(new CustomEvent('dsh-pwa:auth-lost'))
    fakeNow += 5_000
    harness.connRef.state = 'disconnected'
    harness.render()
    harness.windowStub.dispatchEvent(new Event('online'))
    assert.equal(calls.length, 1, 'auth-lost suppresses online reconnect')
  } finally {
    harness.cleanup()
  }
})

test('connectionInject reconnectHost reloads only for manual Retry and uses live.reconnect without reload', () => {
  const noConnReloads = []
  const noConn = createRoutingHarness({ phone: true, connection: undefined })
  try {
    noConn.windowStub.location.reload = () => { noConnReloads.push('reload') }
    noConn.applyIndex()
    const config = noConn.slotConfigs.find((entry) => entry.id === 'mobile-home')
    assert.ok(config, 'mobile-home slot registered')
    const injected = config.inject()
    assert.equal(typeof injected.reconnectHost, 'function')

    let state = undefined
    noConn.renderMobileHome({
      useConnectionState: (sel) => sel(state),
      reconnectHost: injected.reconnectHost,
    })
    noConn.windowStub.dispatchEvent(new Event('online'))
    assert.equal(noConnReloads.length, 0, 'online with undefined connectionState must not reload the page')

    state = 'disconnected'
    noConn.renderMobileHome({
      useConnectionState: (sel) => sel(state),
      reconnectHost: injected.reconnectHost,
    })
    noConn.windowStub.dispatchEvent(new Event('online'))
    assert.equal(noConnReloads.length, 0, 'automatic online reconnect must not reload without a live connection service')

    injected.reconnectHost()
    assert.equal(noConnReloads.length, 1, 'manual Retry keeps the default reload fallback')
  } finally {
    noConn.cleanup()
  }

  const liveReconnects = []
  const liveReloads = []
  const live = {
    state: { getSnapshot: () => 'disconnected', subscribe: () => () => {} },
    reconnect: () => { liveReconnects.push('reconnect') },
  }
  const withLive = createRoutingHarness({ phone: true, connection: live })
  try {
    withLive.windowStub.location.reload = () => { liveReloads.push('reload') }
    withLive.applyIndex()
    const config = withLive.slotConfigs.find((entry) => entry.id === 'mobile-home')
    assert.ok(config, 'mobile-home slot registered with live connection')
    const injected = config.inject()
    withLive.renderMobileHome({
      useConnectionState: (sel) => sel('disconnected'),
      reconnectHost: injected.reconnectHost,
    })
    withLive.windowStub.dispatchEvent(new Event('online'))
    assert.equal(liveReconnects.length, 1, 'online while disconnected calls live.reconnect')
    assert.equal(liveReloads.length, 0, 'online reconnect with a live connection never reloads the page')
  } finally {
    withLive.cleanup()
  }
})

test('MobileHome tablet viewport (768px–1023px) renders only floating session-conn-banner with Retry while >=1024px renders null', () => {
  let retryClicks = 0
  const tablet = renderHarness({
    phone: false,
    tablet: true,
    connectionState: 'disconnected',
    reconnectHost: () => { retryClicks += 1 },
  })
  try {
    // Before the 3s grace period expires, tablet renders null.
    assert.equal(tablet.render(), null, 'tablet renders null during 3s disconnect grace period')

    tablet.advanceTime(3000)
    const tree = tablet.render()
    assert.ok(tree, 'tablet renders floating banner after 3s disconnect grace period')
    assert.equal(tree.props?.['data-mobile-nav'], 'session-conn-banner', 'tablet root element is session-conn-banner')
    assert.equal(tree.props?.['data-state'], 'disconnected')
    assert.equal(findAll(tree, byMobileNav('home')).length, 0, 'tablet does not render phone home shell')
    const retryBtn = findOne(tree, byMobileNav('conn-banner-retry'))
    retryBtn.props.onClick()
    assert.equal(retryClicks, 1, 'tablet Retry button calls reconnectHost')

    // Once reconnected, tablet returns to null.
    tablet.connRef.state = 'connected'
    assert.equal(tablet.render(), null, 'tablet returns to null once reconnected')
  } finally {
    tablet.cleanup()
  }

  // Desktop (>= 1024px) renders null even after 3s disconnected.
  const desktop = renderHarness({
    phone: false,
    tablet: false,
    connectionState: 'disconnected',
  })
  try {
    assert.equal(desktop.render(), null)
    desktop.advanceTime(3000)
    assert.equal(desktop.render(), null, 'desktop (>=1024px) renders nothing even when disconnected')
  } finally {
    desktop.cleanup()
  }
})

test('MF-2 auth-lost keeps cleared persistent caches from being rewritten by catalog ready or workspace title effects', () => {
  const WORKSPACE_KEY = 'dsh-mobile-nav.workspace'
  const TITLE_KEY = WORKSPACE_TITLE_STORAGE_KEY
  const HARVESTED_KEY = 'dsh-mobile-nav.harvested-chips'
  const harness = renderHarness({
    phone: true,
    selected: 'all',
    sessions: { ids: [], byId: {}, phase: 'pending' },
    workspaces: [WS_ITEM('local-1', '本地项目', [])],
    workspacesPhase: 'pending',
  })
  try {
    harness.render()
    harness.nav.writeSavedWorkspace('ws-before')
    assert.equal(harness.storage.getItem(WORKSPACE_KEY), 'ws-before', 'workspace filter persists before auth-lost')
    harness.storage.removeItem(WORKSPACE_KEY)

    harness.windowStub.dispatchEvent(new Event('dsh-pwa:auth-lost'))

    harness.nav.writeSavedWorkspace('ws-after')
    harness.nav.writeSavedWorkspaceTitle('Title after')
    harness.cache.writeCachedSessionRows([
      { id: 's-after', displayTitle: 'After', updatedAt: 1, workspaceIds: ['local-1'] },
    ])
    harness.chips.writeCachedHarvestedChips([
      { id: 'harvest:Plugins', kind: 'footer', name: 'Plugins', iconHtml: '', el: null },
    ])
    assert.equal(harness.storage.getItem(WORKSPACE_KEY), null, 'auth-lost blocks workspace filter writes')
    assert.equal(harness.storage.getItem(TITLE_KEY), null, 'auth-lost blocks workspace title writes')
    assert.equal(harness.storage.getItem(SESSION_LIST_CACHE_KEY), null, 'auth-lost blocks session cache writes')
    assert.equal(harness.storage.getItem(HARVESTED_KEY), null, 'auth-lost blocks harvested chips writes')

    harness.sessionsSnapshot.phase = 'ready'
    harness.sessionsSnapshot.ids = ['s-after']
    harness.sessionsSnapshot.byId = { 's-after': SESSION_ROW('s-after', 'After') }
    harness.workspacesSnapshot.phase = 'ready'
    harness.workspacesSnapshot.items = [WS_ITEM('local-1', '本地项目', ['s-after'])]
    harness.render()
    assert.equal(harness.storage.getItem(SESSION_LIST_CACHE_KEY), null, 'catalog ready after auth-lost does not rewrite session-list')
    harness.storeState.workspace = 'local-1'
    harness.render()
    assert.equal(harness.storage.getItem(TITLE_KEY), null, 'workspace title effect after auth-lost does not rewrite workspace-title')
  } finally {
    harness.cleanup()
  }
})

test('MF-2 auth-lost cancels the harvested-chip settle timer and DOM mutation after revocation does not write localStorage', (t) => {
  const HARVESTED_KEY = 'dsh-mobile-nav.harvested-chips'
  const prevMutationObserver = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  const prevGetComputedStyle = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle')
  t.after(() => {
    if (prevMutationObserver === undefined) delete globalThis.MutationObserver
    else Object.defineProperty(globalThis, 'MutationObserver', prevMutationObserver)
    if (prevGetComputedStyle === undefined) delete globalThis.getComputedStyle
    else Object.defineProperty(globalThis, 'getComputedStyle', prevGetComputedStyle)
  })
  const observers = []
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.disconnected = false
      observers.push(this)
    }
    observe() {}
    disconnect() { this.disconnected = true }
  }
  globalThis.MutationObserver = FakeMutationObserver
  globalThis.getComputedStyle = () => ({ position: 'static' })

  const harness = renderHarness({ phone: true })
  try {
    harness.storage.setItem(HARVESTED_KEY, JSON.stringify([
      { id: 'harvest:Plugins', kind: 'footer', name: 'Plugins', iconHtml: '' },
    ]))
    harness.renderChips()
    assert.ok(observers.length >= 1, 'chips mounted a MutationObserver')

    harness.storage.removeItem(HARVESTED_KEY)
    harness.windowStub.dispatchEvent(new Event('dsh-pwa:auth-lost'))

    const liveButton = {
      textContent: 'Plugins',
      hasAttribute: () => false,
      querySelector: () => null,
      matches: (sel) => sel === 'button, a[href]',
      getAttribute: () => null,
    }
    const footer = { children: [liveButton] }
    globalThis.document.querySelector = (sel) => (sel === '[data-slot="sidebar.footer.action"]' ? footer : null)
    for (const observer of observers) observer.cb()
    harness.advanceTime(4000)
    assert.equal(harness.storage.getItem(HARVESTED_KEY), null, 'auth-lost leaves harvested-chips empty after DOM mutations and timer expiry')
  } finally {
    harness.cleanup()
  }
})

test('Unit 5: MobileHome workspace sheet exposes create/manage entries cleanly with live PWA permission gating', async () => {
  // 1. Local-only host with sheet closed never fetches remote-status.
  const localOnly = renderHarness({
    phone: true,
    workspaces: [{ workspaceId: 'local-1', title: 'Local Alpha', sessionIds: [] }],
  })
  try {
    localOnly.render()
    assert.equal(
      localOnly.fetched.filter((f) => f.url === '/_dsh/zen-remote/client/remote-status').length,
      0,
      'sheet closed on local-only host must not poll remote-status',
    )

    // Opening filter sheet pulls remote-status once and shows + New workspace and trailing manage button.
    const tree = localOnly.render()
    findOne(tree, byMobileNav('ws-switch')).props.onClick()
    const filterTree = localOnly.render()
    await Promise.resolve()
    assert.equal(
      localOnly.fetched.filter((f) => f.url === '/_dsh/zen-remote/client/remote-status').length >= 1,
      true,
      'opening filter sheet fetches remote-status',
    )
    const createBtn = findOne(filterTree, byMobileNav('ws-create-btn'))
    assert.ok(createBtn, 'filter sheet renders + New workspace button')
    assert.equal(findAll(filterTree, byMobileNav('ws-row-manage')).length, 0, 'per-row manage icons stay hidden until Manage toggle is clicked')
    const manageToggle = findOne(filterTree, byMobileNav('ws-manage-toggle'))
    assert.equal(manageToggle.props['aria-pressed'], false)
    manageToggle.props.onClick()
    const managingTree = localOnly.render()
    assert.equal(findOne(managingTree, byMobileNav('ws-manage-toggle')).props['aria-pressed'], true)
    const manageBtns = findAll(managingTree, byMobileNav('ws-row-manage'))
    assert.equal(manageBtns.length, 1, 'local row renders one trailing manage button in Manage mode')
    const rowItems = findAll(managingTree, byMobileNav('home-sheet-item'))
    for (const item of rowItems) {
      assert.equal(findAll(item, (n) => n.type === 'button' && n !== item).length, 0, 'no nested button inside home-sheet-item')
    }

    findOne(managingTree, byMobileNav('home-sheet-mask')).props.onClick()
    const closedTree = localOnly.render()
    findOne(closedTree, byMobileNav('home-fab')).props.onClick()
    const newSessionTree = localOnly.render()
    assert.equal(findAll(newSessionTree, byMobileNav('ws-create-btn')).length, 0)
    assert.equal(findAll(newSessionTree, byMobileNav('ws-manage-toggle')).length, 0)
    assert.equal(findAll(newSessionTree, byMobileNav('ws-row-manage')).length, 0)
  } finally {
    localOnly.cleanup()
  }

  for (const allow of [false, true]) {
    const pwaHarness = renderHarness({
      phone: true,
      workspaces: [{ workspaceId: 'local-1', title: 'Local Alpha', sessionIds: [] }],
      remoteStatusBody: { state: 'online', workspaceManage: allow, servers: {}, closed: {}, bridgedPlugins: [] },
    })
    try {
      globalThis.document.querySelector = (sel) => (sel === 'link[rel="manifest"]' ? {} : null)
      const tree = pwaHarness.render()
      findOne(tree, byMobileNav('ws-switch')).props.onClick()
      pwaHarness.render()
      await new Promise((resolve) => setTimeout(resolve, 20))
      const after = pwaHarness.render()
      assert.equal(findAll(after, byMobileNav('ws-create-btn')).length, allow ? 1 : 0)
      assert.equal(findAll(after, byMobileNav('ws-manage-toggle')).length, allow ? 1 : 0)
      assert.equal(findAll(after, byMobileNav('ws-row-manage')).length, 0)
      if (allow) {
        findOne(after, byMobileNav('ws-manage-toggle')).props.onClick()
        assert.equal(findAll(pwaHarness.render(), byMobileNav('ws-row-manage')).length, 1)
      }
    } finally {
      pwaHarness.cleanup()
    }
  }
})

test('Unit 5: WORKSPACE_DIALOGS_CSS is strictly <768px, appended to MOBILE_CSS, and enforces single-pane + 2-row footer + 44px targets', () => {
  assert.ok(MOBILE_CSS.endsWith(WORKSPACE_DIALOGS_CSS), 'WORKSPACE_DIALOGS_CSS is appended to MOBILE_CSS')
  const stripped = WORKSPACE_DIALOGS_CSS.replace(/\/\*[\s\S]*?\*\//g, '').trim()
  assert.match(stripped, /^@media \(max-width: 767px\) \{[\s\S]*\}$/)
  assert.equal(stripped.includes(':has('), false)
  assert.equal(/>[^>]*>/.test(stripped), false)
  assert.match(stripped, /\[class\$="_column"\]:empty\s*\{\s*display:\s*none;/)
  assert.match(stripped, /\[class\$="_footerGap"\]\s*\{\s*flex:\s*1 0 100%;/)
  assert.match(stripped, /\[class\$="_rowSelected"\]\s*\{[^}]*min-height:\s*44px;/)
  assert.match(stripped, /\[class\$="_folderRow"\] button\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/)
})

test('MF-04: MobileHome does not misclassify local ./manifest.webmanifest or viaGateway=false as gateway', async () => {
  const remoteId = `zr~${SERVER_IDS.online}~ws-remote`
  const remoteSessionId = `zr~${SERVER_IDS.online}~s-1`
  const workspaces = [
    WS_ITEM('local-1', 'Local Alpha'),
    WS_ITEM(remoteId, 'Studio · Remote Beta', [remoteSessionId]),
  ]
  const sessions = {
    ids: [remoteSessionId],
    byId: { [remoteSessionId]: SESSION_ROW(remoteSessionId, 'Remote Session') },
    phase: 'ready',
  }
  const statusBody = {
    state: 'online',
    workspaceManage: false,
    servers: {
      [SERVER_IDS.online]: {
        state: 'online',
        serverName: 'Studio',
        capabilities: ['workspace/manage'],
        bridgedPlugins: [],
      },
    },
    closed: {},
    bridgedPlugins: [],
  }

  for (const setup of [
    {
      name: 'local manifest.webmanifest',
      apply(win, doc) {
        doc.querySelector = (sel) => (sel === 'link[rel="manifest"]' ? { getAttribute: (name) => (name === 'href' ? './manifest.webmanifest' : null) } : null)
        delete win.__DSH_PWA__
      },
    },
    {
      name: 'explicit viaGateway=false',
      pwa: { viaGateway: false },
      apply(_win, doc) {
        doc.querySelector = (sel) => (sel === 'link[rel="manifest"]' ? { getAttribute: (name) => (name === 'href' ? '/pwa/manifest.json' : null) } : null)
      },
    },
  ]) {
    const harness = renderHarness({
      phone: true,
      workspaces,
      sessions,
      remoteStatusBody: statusBody,
      ...(setup.pwa !== undefined ? { pwa: setup.pwa } : {}),
    })
    try {
      setup.apply(harness.windowStub, globalThis.document)
      const tree = harness.render()
      findOne(tree, byMobileNav('ws-switch')).props.onClick()
      harness.render()
      await new Promise((resolve) => setTimeout(resolve, 20))
      const after = harness.render()
      assert.equal(findAll(after, byMobileNav('ws-create-btn')).length, 1, `${setup.name}: create button remains visible`)
      assert.equal(findAll(after, byMobileNav('ws-row-manage')).length, 0, `${setup.name}: row icons hidden before entering Manage mode`)
      findOne(after, byMobileNav('ws-manage-toggle')).props.onClick()
      const afterToggle = harness.render()
      assert.equal(findAll(afterToggle, byMobileNav('ws-row-manage')).length, 2, `${setup.name}: both local and remote manage buttons render in Manage mode`)
      const remoteMeta = findOne(afterToggle, (n) => n.props?.['data-mobile-nav'] === 'ws-remote-meta' && n.props?.['data-zr-ws-state'] === 'online')
      assert.equal(findAll(remoteMeta, byMobileNav('ws-remote-status')).length, 0, 'online remote workspace omits green dot')
    } finally {
      harness.cleanup()
    }
  }
})

test('MF-06: MobileHome hides manage buttons on filter reopen until a fresh remote-status read resolves true', async () => {
  let nextResponse = () => Promise.resolve({
    ok: true,
    json: async () => ({ state: 'online', workspaceManage: true, servers: {}, closed: {}, bridgedPlugins: [] }),
  })
  const harness = renderHarness({
    phone: true,
    workspaces: [WS_ITEM('local-1', 'Local Alpha')],
  })
  globalThis.fetch = (url) => {
    if (url === '/_dsh/mobile-nav/client-config') return Promise.resolve({ ok: false })
    if (url === '/_dsh/zen-remote/client/remote-status') return nextResponse()
    return Promise.resolve({ ok: false })
  }
  try {
    globalThis.document.querySelector = (sel) => (
      sel === 'link[rel="manifest"]'
        ? { getAttribute: (name) => (name === 'href' ? '/pwa/manifest.json' : null) }
        : null
    )
    const tree1 = harness.render()
    findOne(tree1, byMobileNav('ws-switch')).props.onClick()
    harness.render()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const open1 = harness.render()
    assert.equal(findAll(open1, byMobileNav('ws-create-btn')).length, 1)
    assert.equal(findAll(open1, byMobileNav('ws-manage-toggle')).length, 1)
    findOne(open1, byMobileNav('ws-manage-toggle')).props.onClick()
    const open1Manage = harness.render()
    assert.equal(findAll(open1Manage, byMobileNav('ws-row-manage')).length, 1)

    findOne(open1Manage, byMobileNav('home-sheet-mask')).props.onClick()
    const closed = harness.render()

    let resolveSecond
    nextResponse = () => new Promise((resolve) => { resolveSecond = resolve })
    findOne(closed, byMobileNav('ws-switch')).props.onClick()
    const pendingReopen = harness.render()
    assert.equal(findAll(pendingReopen, byMobileNav('ws-create-btn')).length, 0, 'stale true must stay hidden until fresh read resolves')
    assert.equal(findAll(pendingReopen, byMobileNav('ws-manage-toggle')).length, 0, 'stale true manage toggle must stay hidden until fresh read resolves')
    assert.equal(findAll(pendingReopen, byMobileNav('ws-row-manage')).length, 0, 'stale true row button must stay hidden until fresh read resolves')

    resolveSecond({
      ok: true,
      json: async () => ({ state: 'online', workspaceManage: false, servers: {}, closed: {}, bridgedPlugins: [] }),
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const deniedReopen = harness.render()
    assert.equal(findAll(deniedReopen, byMobileNav('ws-create-btn')).length, 0)
    assert.equal(findAll(deniedReopen, byMobileNav('ws-manage-toggle')).length, 0)
    assert.equal(findAll(deniedReopen, byMobileNav('ws-row-manage')).length, 0)

    findOne(deniedReopen, byMobileNav('home-sheet-mask')).props.onClick()
    const closed2 = harness.render()
    nextResponse = () => Promise.resolve({ ok: false, status: 500 })
    findOne(closed2, byMobileNav('ws-switch')).props.onClick()
    harness.render()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const failedReopen = harness.render()
    assert.equal(findAll(failedReopen, byMobileNav('ws-create-btn')).length, 0)
    assert.equal(findAll(failedReopen, byMobileNav('ws-manage-toggle')).length, 0)
    assert.equal(findAll(failedReopen, byMobileNav('ws-row-manage')).length, 0)
  } finally {
    harness.cleanup()
  }
})

test('Phone PWA on Peer node unlocks local and mounted remote workspace management only when live workspaceManage is true', async () => {
  const remoteId = `zr~${SERVER_IDS.online}~ws-remote`
  const remoteSessionId = `zr~${SERVER_IDS.online}~s-1`
  const workspaces = [
    WS_ITEM('local-1', 'Local Alpha'),
    WS_ITEM(remoteId, 'Host A · Remote Beta', [remoteSessionId]),
  ]
  const sessions = {
    ids: [remoteSessionId],
    byId: { [remoteSessionId]: SESSION_ROW(remoteSessionId, 'Remote Session') },
    phase: 'ready',
  }

  for (const allow of [false, true]) {
    const harness = renderHarness({
      phone: true,
      workspaces,
      sessions,
      pwa: { viaGateway: true },
      remoteStatusBody: {
        state: 'online',
        workspaceManage: allow,
        servers: {
          [SERVER_IDS.online]: {
            state: 'online',
            serverName: 'Host A',
            hostPlatform: 'darwin',
            capabilities: ['workspace/manage', 'directory-picker/browse'],
            bridgedPlugins: [],
          },
        },
        closed: {},
        bridgedPlugins: [],
      },
    })
    try {
      const dispatched = []
      const onOpen = (ev) => dispatched.push(ev.detail)
      harness.windowStub.addEventListener('dsh-zen-remote:workspace-manage-open', onOpen)
      const tree = harness.render()
      findOne(tree, byMobileNav('ws-switch')).props.onClick()
      harness.render()
      await new Promise((resolve) => setTimeout(resolve, 20))
      const after = harness.render()
      assert.equal(findAll(after, byMobileNav('ws-create-btn')).length, allow ? 1 : 0)
      assert.equal(findAll(after, byMobileNav('ws-manage-toggle')).length, allow ? 1 : 0)
      assert.equal(findAll(after, byMobileNav('ws-row-manage')).length, 0)
      if (allow) {
        findOne(after, byMobileNav('ws-manage-toggle')).props.onClick()
        assert.equal(findAll(harness.render(), byMobileNav('ws-row-manage')).length, 2)
        findOne(after, byMobileNav('ws-create-btn')).props.onClick()
        assert.deepEqual(dispatched, [{ mode: 'create', allowLocal: true }])
      }
      harness.windowStub.removeEventListener('dsh-zen-remote:workspace-manage-open', onOpen)
    } finally {
      harness.cleanup()
    }
  }
})

test('Bug A re-entrancy: remote session opener unsubscribes before ui.openSession so synchronous sessions.list notifications never loop', async () => {
  const listeners = new Set()
  const byId = {}
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  const opened = []
  const uiWorkspace = {
    openSession(id) {
      opened.push(id)
      if (opened.length > 5) throw new Error('re-entrancy loop detected')
      notify()
    },
    startSession() {},
    archiveSession: async () => {},
  }
  const sessionsService = {
    list: {
      getSnapshot: () => ({ byId }),
      subscribe(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
  }
  const harness = createRoutingHarness({ phone: false, uiWorkspace })
  try {
    const origGet = harness.ctx.get
    harness.ctx.get = (name) => (name === 'sessions' ? sessionsService : origGet(name))
    harness.applyIndex()
    const modalSlot = harness.slotConfigs.find((cfg) => cfg.id === 'zr-remote-workspace-modals')
    assert.ok(modalSlot, 'zr-remote-workspace-modals slot registered')
    const injected = modalSlot.inject()
    const newId = 'zr~116c6717~session-fresh-1'
    injected.openSession(newId)
    assert.deepEqual(opened, [], 'must wait until sessions.list delivers the new session')
    assert.equal(listeners.size, 1, 'subscribed to sessions.list')

    byId[newId] = { sessionId: newId }
    notify()
    assert.equal(listeners.size, 0, 'must unsubscribe before invoking ui.openSession')
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(opened, [newId], 'must call ui.openSession exactly once even when openSession notifies sessions.list')
  } finally {
    harness.cleanup()
  }
})

test('MF-1: phone remote session opener switches MobileHome to session view and pushes SESSION_LAYER', async () => {
  const listeners = new Set()
  const byId = {}
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  const opened = []
  const uiWorkspace = {
    openSession(id) { opened.push(id) },
    startSession() {},
    archiveSession: async () => {},
  }
  const sessionsService = {
    list: {
      getSnapshot: () => ({ byId }),
      subscribe(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
  }
  const harness = createRoutingHarness({ phone: true, uiWorkspace })
  try {
    const origGet = harness.ctx.get
    harness.ctx.get = (name) => (name === 'sessions' ? sessionsService : origGet(name))
    harness.applyIndex()
    harness.renderMobileHome()
    const pushedBefore = harness.historyStub.pushed.length

    const modalSlot = harness.slotConfigs.find((cfg) => cfg.id === 'zr-remote-workspace-modals')
    assert.ok(modalSlot, 'zr-remote-workspace-modals slot registered')
    const newId = 'zr~116c6717~session-phone-1'
    modalSlot.inject().openSession(newId)
    assert.deepEqual(opened, [])
    assert.deepEqual(harness.actions.shows, [])
    assert.equal(harness.historyStub.pushed.length, pushedBefore)

    byId[newId] = { sessionId: newId }
    notify()
    await Promise.resolve()
    assert.deepEqual(opened, [newId])
    assert.deepEqual(harness.actions.shows, ['session'])
    assert.equal(harness.historyStub.pushed.length, pushedBefore + 1)
    assert.equal(harness.historyStub.pushed[pushedBefore].state.dshNav, pushedBefore + 1)
  } finally {
    harness.cleanup()
  }
})

test('R2-01 (MF-1): real installModalBack + history-nav + MobileHome + createRemoteSessionOpener coordinate delayed modal unwind across all 3 timings', async () => {
  const prevMutationObserver = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  const prevKeyboardEvent = Object.getOwnPropertyDescriptor(globalThis, 'KeyboardEvent')
  const observers = []
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb }
    observe() { observers.push(this) }
    disconnect() {
      const idx = observers.indexOf(this)
      if (idx >= 0) observers.splice(idx, 1)
    }
  }
  const flushMutations = () => {
    for (const obs of [...observers]) obs.cb()
  }
  Object.defineProperty(globalThis, 'MutationObserver', { value: FakeMutationObserver, configurable: true, writable: true })
  if (prevKeyboardEvent === undefined) {
    Object.defineProperty(globalThis, 'KeyboardEvent', {
      value: class FakeKeyboardEvent extends Event {
        constructor(type, init = {}) {
          super(type, init)
          this.key = init.key
        }
      },
      configurable: true,
      writable: true,
    })
  }

  try {
    for (const timing of ['sync-before-observer', 'microtask-before-popstate', 'after-popstate']) {
      observers.length = 0
      const listeners = new Set()
      const byId = {}
      const notify = () => {
        for (const listener of [...listeners]) listener()
      }
      const opened = []
      const uiWorkspace = {
        openSession(id) { opened.push(id) },
        startSession() {},
        archiveSession: async () => {},
      }
      const sessionsService = {
        list: {
          getSnapshot: () => ({ byId }),
          subscribe(fn) {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        },
      }
      const modals = new Set()
      const { windowStub, documentStub } = makeBrowserGlobals({ phone: true })
      documentStub.querySelectorAll = (sel) => (
        sel.includes('[aria-modal="true"]') ? [...modals].filter((el) => el.isConnected) : []
      )
      const entries = [{ state: null }]
      let index = 0
      const pendingPops = []
      let backCalls = 0
      const scheduleTo = (nextIndex) => {
        const clamped = Math.max(0, Math.min(entries.length - 1, nextIndex))
        if (clamped === index) return
        index = clamped
        pendingPops.push(entries[index].state)
      }
      const delayedHistory = {
        pushState(state) {
          entries.length = index + 1
          entries.push({ state })
          index += 1
        },
        replaceState(state) {
          entries[index] = { state }
        },
        back() {
          backCalls += 1
          scheduleTo(index - 1)
        },
        go(delta) {
          scheduleTo(index + delta)
        },
        depth: () => index,
        pendingCount: () => pendingPops.length,
        backCalls: () => backCalls,
        flushPopStates() {
          while (pendingPops.length > 0) {
            const state = pendingPops.shift()
            windowStub.dispatchEvent({ type: 'popstate', state })
          }
        },
      }
      windowStub.location = {
        origin: 'https://example.test',
        href: 'https://example.test/',
        pathname: '/',
        search: '',
        hash: '',
      }
      windowStub.history = delayedHistory
      windowStub.__DSH_PWA__ = { standalone: true }
      const baseMatchMedia = windowStub.matchMedia.bind(windowStub)
      windowStub.matchMedia = (query) => (
        query.includes('display-mode: standalone')
          ? { media: query, matches: true, addEventListener() {}, removeEventListener() {} }
          : baseMatchMedia(query)
      )

      const prevDocument = globalThis.document
      const prevLocalStorage = globalThis.localStorage
      const prevFetch = globalThis.fetch
      const prevHistory = globalThis.history
      const prevLocation = globalThis.location
      const { storage } = makeStorage({})
      Object.defineProperty(globalThis, 'document', { value: documentStub, configurable: true, writable: true })
      Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
      globalThis.fetch = async () => ({ ok: false })
      Object.defineProperty(globalThis, 'location', { value: windowStub.location, configurable: true, writable: true })
      Object.defineProperty(globalThis, 'history', { value: delayedHistory, configurable: true, writable: true })

      const runtime = createHookRuntime()
      const mods = loadClientModules({
        index: './client/index.js',
        home: './client/MobileHome.js',
        historyNav: './client/history-nav.js',
      }, {
        react: runtime.react,
        'react/jsx-runtime': makeJsxRuntime(),
        '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
      }, windowStub)

      const effects = []
      const slotConfigs = []
      const ctx = {
        effect(producer, label) { effects.push({ label, producer }); return () => {} },
        inject() { return () => {} },
        locale: { register() { return () => {} } },
        slots: {
          inject(name, factory) {
            if (name === 'shell.overlay' && typeof factory === 'function') factory()
            return () => {}
          },
          register(config) {
            slotConfigs.push(config)
            return () => {}
          },
        },
        get(name) {
          if (name === 'uiWorkspace') return uiWorkspace
          if (name === 'sessions') return sessionsService
          return undefined
        },
        sessions: { binding: () => undefined, fork: async () => {} },
        workspaces: { archiveSession: async () => {}, items: [] },
        sessionLogDownload: { download() {} },
        layout: { toggleSidebar() {}, selectPanel() {} },
      }
      const storeState = { view: 'home', workspace: 'all' }
      const actions = {
        filter(value) { storeState.workspace = value },
        show(value) { storeState.view = value },
      }
      const homeProps = {
        useStore: (sel) => sel(storeState),
        useSessions: (sel) => sel({ ids: [], byId: {}, phase: 'ready' }),
        useWorkspaces: (sel) => sel({ items: [WS_ITEM('local-1', 'Local')], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }),
        useSessionPendingInteraction: (sel) => sel(new Map()),
        useConnectionState: (sel) => sel('connected'),
        actions,
        openSession() {},
        startSession() {},
        downloadSessionLog() {},
        archiveSession: async () => {},
        t: (key) => en[key] ?? key,
      }

      try {
        mods.index.apply(ctx)
        const modalBackEffect = effects.find((e) => e.label === 'dsh-zen-remote: modal back gesture')
        assert.ok(modalBackEffect, 'installModalBack effect registered')
        const disposeModalBack = modalBackEffect.producer()
        const routingEffect = effects.find((e) => e.label === 'dsh-mobile-nav: notification click session routing')
        assert.ok(routingEffect, 'routing effect registered')
        routingEffect.producer()
        runtime.render(mods.home.MobileHome, homeProps)

        const modalSlot = slotConfigs.find((cfg) => cfg.id === 'zr-remote-workspace-modals')
        assert.ok(modalSlot, 'zr-remote-workspace-modals slot registered')
        const openRemoteSession = modalSlot.inject().openSession
        const newId = `zr~116c6717~session-${timing}`

        // Mount RemoteWorkspaceModals [aria-modal="true"] and verify installModalBack stacks it.
        const modalEl = {
          isConnected: true,
          getAttribute: () => null,
          dispatchEvent: () => true,
        }
        modals.add(modalEl)
        flushMutations()
        assert.equal(delayedHistory.depth(), 1, `${timing}: modal pushes depth 1`)
        assert.equal(mods.historyNav.layerDepth(), 1, `${timing}: modal layer stacked`)
        assert.match(mods.historyNav.topLayerId(), /^modal-/)

        const closeModal = () => {
          modalEl.isConnected = false
          modals.delete(modalEl)
        }

        if (timing === 'sync-before-observer') {
          byId[newId] = { sessionId: newId }
          closeModal()
          openRemoteSession(newId)
          flushMutations()
          assert.equal(delayedHistory.backCalls(), 1, `${timing}: modal unwind fires back() once`)
          delayedHistory.flushPopStates()
        } else if (timing === 'microtask-before-popstate') {
          closeModal()
          openRemoteSession(newId)
          flushMutations()
          assert.equal(delayedHistory.pendingCount(), 1, `${timing}: modal unwind awaiting delayed popstate`)
          byId[newId] = { sessionId: newId }
          notify()
          await Promise.resolve()
          assert.equal(delayedHistory.backCalls(), 1, `${timing}: queued SESSION_LAYER reuses in-flight unwind`)
          delayedHistory.flushPopStates()
        } else {
          closeModal()
          openRemoteSession(newId)
          flushMutations()
          delayedHistory.flushPopStates()
          assert.equal(delayedHistory.depth(), 0, `${timing}: modal fully settled before session arrives`)
          byId[newId] = { sessionId: newId }
          notify()
          await Promise.resolve()
        }

        assert.deepEqual(opened, [newId], `${timing}: uiWorkspace.openSession called once`)
        assert.equal(storeState.view, 'session', `${timing}: final view is session`)
        assert.equal(delayedHistory.depth(), 1, `${timing}: final history depth is 1`)
        assert.equal(mods.historyNav.layerDepth(), 1, `${timing}: final layer depth is 1`)
        assert.equal(mods.historyNav.topLayerId(), 'session', `${timing}: SESSION_LAYER on top`)

        delayedHistory.back()
        delayedHistory.flushPopStates()
        assert.equal(storeState.view, 'home', `${timing}: single system back returns to home`)
        assert.equal(delayedHistory.depth(), 0, `${timing}: single system back unwinds to depth 0`)
        assert.equal(mods.historyNav.layerDepth(), 0, `${timing}: single system back clears layer stack`)
        disposeModalBack?.()
      } finally {
        mods.historyNav.resetLayers()
        runtime.cleanup()
        if (prevDocument === undefined) delete globalThis.document
        else Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true, writable: true })
        if (prevLocalStorage === undefined) delete globalThis.localStorage
        else Object.defineProperty(globalThis, 'localStorage', { value: prevLocalStorage, configurable: true, writable: true })
        if (prevFetch === undefined) delete globalThis.fetch
        else globalThis.fetch = prevFetch
        if (prevHistory === undefined) delete globalThis.history
        else Object.defineProperty(globalThis, 'history', { value: prevHistory, configurable: true, writable: true })
        if (prevLocation === undefined) delete globalThis.location
        else Object.defineProperty(globalThis, 'location', { value: prevLocation, configurable: true, writable: true })
      }
    }
  } finally {
    if (prevMutationObserver === undefined) delete globalThis.MutationObserver
    else Object.defineProperty(globalThis, 'MutationObserver', prevMutationObserver)
    if (prevKeyboardEvent === undefined) delete globalThis.KeyboardEvent
    else Object.defineProperty(globalThis, 'KeyboardEvent', prevKeyboardEvent)
  }
})

test('MF-2: MobileHome filter sheet includes pinned blank remote workspace while keeping unpinned blank remote workspace hidden', async () => {
  const pinnedId = `zr~${SERVER_IDS.online}~ws-pinned`
  const unpinnedId = `zr~${SERVER_IDS.online}~ws-unpinned`
  const pinnedSessionId = `zr~${SERVER_IDS.online}~s-pinned`
  const unpinnedSessionId = `zr~${SERVER_IDS.online}~s-unpinned`
  const harness = renderHarness({
    phone: true,
    selected: 'all',
    workspaces: [
      WS_ITEM('local-1', 'Local Alpha'),
      WS_ITEM(pinnedId, 'mac-mini · Pinned Blank', [pinnedSessionId]),
      WS_ITEM(unpinnedId, 'mac-mini · Unpinned Blank', [unpinnedSessionId]),
    ],
    sessions: {
      ids: [pinnedSessionId, unpinnedSessionId],
      byId: {
        [pinnedSessionId]: { ...SESSION_ROW(pinnedSessionId, 'Blank 1'), blank: true },
        [unpinnedSessionId]: { ...SESSION_ROW(unpinnedSessionId, 'Blank 2'), blank: true },
      },
      phase: 'ready',
    },
    remoteStatusBody: {
      state: 'online',
      servers: {
        [SERVER_IDS.online]: {
          state: 'online',
          serverName: 'mac-mini',
          capabilities: ['workspace/manage'],
          bridgedPlugins: [],
        },
      },
      closed: {},
      bridgedPlugins: [],
    },
  })
  try {
    const initial = harness.render()
    findOne(initial, byMobileNav('ws-switch')).props.onClick()
    harness.render()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const beforePin = harness.render()
    const beforeLabels = findAll(beforePin, byMobileNav('home-sheet-item')).map((el) => textOf(el))
    assert.equal(beforeLabels.some((label) => label.includes('Pinned Blank')), false)
    assert.equal(beforeLabels.some((label) => label.includes('Unpinned Blank')), false)

    harness.vis.pinVisibleRemoteWorkspace(pinnedId)
    const afterPin = harness.render()
    const afterLabels = findAll(afterPin, byMobileNav('home-sheet-item')).map((el) => textOf(el))
    assert.equal(afterLabels.some((label) => label.includes('Pinned Blank')), true)
    assert.equal(afterLabels.some((label) => label.includes('Unpinned Blank')), false)
    findOne(afterPin, byMobileNav('ws-manage-toggle')).props.onClick()
    const afterPinManage = harness.render()
    const manageLabels = findAll(afterPinManage, byMobileNav('ws-row-manage')).map((btn) => btn.props['aria-label'])
    assert.equal(manageLabels.some((label) => label.includes('Pinned Blank')), true)
    assert.equal(manageLabels.some((label) => label.includes('Unpinned Blank')), false)
  } finally {
    harness.vis.clearPinnedVisibleRemoteWorkspaces()
    harness.cleanup()
  }
})

test('MF-3: MobileHome filter sheet local manage button uses local title and aria-label without remote copy (zh & en)', () => {
  for (const { lang, expectedTitle, expectedAria } of [
    { lang: 'zh', expectedTitle: '编辑工作区', expectedAria: '管理工作区 本地项目' },
    { lang: 'en', expectedTitle: 'Edit workspace', expectedAria: 'Manage workspace 本地项目' },
  ]) {
    const harness = renderHarness({
      phone: true,
      lang,
      selected: 'all',
      workspaces: [WS_ITEM('local-1', '本地项目')],
    })
    try {
      const tree = harness.render()
      findOne(tree, byMobileNav('ws-switch')).props.onClick()
      const sheetTree = harness.render()
      findOne(sheetTree, byMobileNav('ws-manage-toggle')).props.onClick()
      const manageTree = harness.render()
      const manageBtn = findOne(manageTree, byMobileNav('ws-row-manage'))
      assert.equal(manageBtn.props.title, expectedTitle)
      assert.equal(manageBtn.props['aria-label'], expectedAria)
      assert.equal(/远端|远程|remote/i.test(manageBtn.props.title), false)
      assert.equal(/远端|远程|remote/i.test(manageBtn.props['aria-label']), false)
    } finally {
      harness.cleanup()
    }
  }
})

test('MF-1 & MF-2: MobileHome filter sheet stays fresh on overlapping newer snapshot, locks immediately on stale, and recovers', async () => {
  const remoteId = `zr~${SERVER_IDS.online}~ws-gw`
  let phase = 'ok-1'
  let resolveSlowOpen
  const okBody = {
    state: 'online',
    versionMismatch: false,
    serverName: 'mac-mini',
    closed: {},
    bridgedPlugins: [],
    workspaceManage: true,
    servers: {
      [SERVER_IDS.online]: {
        state: 'online',
        versionMismatch: false,
        serverName: 'mac-mini',
        bridgedPlugins: [],
        capabilities: ['workspace/manage'],
      },
    },
  }
  const harness = renderHarness({
    phone: true,
    lang: 'en',
    pwa: { viaGateway: true },
    selected: 'all',
    workspaces: [
      WS_ITEM('local-1', 'Local Alpha'),
      WS_ITEM(remoteId, 'mac-mini · Remote Alpha', ['s-active']),
    ],
    sessions: {
      ids: ['s-active'],
      byId: { 's-active': SESSION_ROW('s-active', 'Active Remote Session') },
      phase: 'ready',
    },
    remoteStatusFetch: () => {
      if (phase === 'ok-1') return Promise.resolve({ ok: true, status: 200, json: async () => okBody })
      if (phase === 'slow-open') {
        phase = 'ok-2'
        return new Promise((resolve) => { resolveSlowOpen = resolve })
      }
      if (phase === 'ok-2') return Promise.resolve({ ok: true, status: 200, json: async () => okBody })
      if (phase === 'fail') return Promise.resolve({ ok: false, status: 503, json: async () => ({}) })
      return Promise.resolve({ ok: true, status: 200, json: async () => okBody })
    },
  })
  try {
    // Initial mount polls ok-1 and seeds baseline view.
    harness.render()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const initial = harness.render()
    const statusStore = harness.status.getRemoteStatusStore()
    assert.equal(statusStore.getSnapshot().view?.workspaceManage, true)

    // Opening filter sheet starts slow-open refresh; an overlapping poll succeeds before slow-open settles.
    phase = 'slow-open'
    findOne(initial, byMobileNav('ws-switch')).props.onClick()
    harness.render()
    assert.equal(typeof resolveSlowOpen, 'function')

    // Overlapping poll succeeds with a newer healthy snapshot (bumps asOf, clears stale).
    await new Promise((resolve) => setTimeout(resolve, 5))
    const pollOk = await statusStore.refresh()
    assert.equal(pollOk, true)
    assert.equal('stale' in statusStore.getSnapshot(), false)

    // Superseded slow-open fetch returns a failing response, yet overlapping poll already settled true.
    resolveSlowOpen({ ok: false, status: 500, json: async () => ({}) })
    await new Promise((resolve) => setTimeout(resolve, 10))
    const freshTree = harness.render()
    assert.equal(findAll(freshTree, byMobileNav('ws-create-btn')).length, 1, 'create button visible after overlapping healthy poll')
    assert.equal(findAll(freshTree, byMobileNav('ws-manage-toggle')).length, 1, 'manage toggle visible after overlapping healthy poll')
    findOne(freshTree, byMobileNav('ws-manage-toggle')).props.onClick()
    assert.equal(findAll(harness.render(), byMobileNav('ws-row-manage')).length, 2, 'row manage buttons visible in Manage mode after overlapping healthy poll')

    // Next poll fails -> stale:true immediately locks create & row manage buttons fail-closed.
    phase = 'fail'
    assert.equal(await statusStore.refresh(), false)
    assert.equal(statusStore.getSnapshot().stale, true)
    const staleTree = harness.render()
    assert.equal(findAll(staleTree, byMobileNav('ws-create-btn')).length, 0, 'stale status hides create button fail-closed')
    assert.equal(findAll(staleTree, byMobileNav('ws-manage-toggle')).length, 0, 'stale status hides manage toggle fail-closed')
    assert.equal(findAll(staleTree, byMobileNav('ws-row-manage')).length, 0, 'stale status hides row manage buttons fail-closed')

    // Subsequent poll succeeds -> stale cleared, controls recover cleanly.
    phase = 'recover'
    assert.equal(await statusStore.refresh(), true)
    assert.equal('stale' in statusStore.getSnapshot(), false)
    const recoveredTree = harness.render()
    assert.equal(findAll(recoveredTree, byMobileNav('ws-create-btn')).length, 1, 'create button recovers after healthy poll')
    assert.equal(findAll(recoveredTree, byMobileNav('ws-row-manage')).length, 2, 'row manage buttons recover after healthy poll')
  } finally {
    harness.cleanup()
  }
})

test('MobileHome registers HOME_SHEET_LAYER on history-nav, closes sheet on popstate, and avoids race when opening workspace manage', () => {
  const harness = renderHarness({
    phone: true,
    delayedHistory: true,
    workspaces: [WS_ITEM('local-1', 'Local Alpha')],
  })
  try {
    const dispatched = []
    const onOpen = (ev) => dispatched.push(ev.detail)
    harness.windowStub.addEventListener('dsh-zen-remote:workspace-manage-open', onOpen)

    const initial = harness.render()
    assert.equal(harness.historyStub.pushed.length, 0)
    assert.equal(harness.storeState.view, 'home')

    // 1. Opening home-sheet pushes HOME_SHEET_LAYER; Android system back closes only the sheet.
    findOne(initial, byMobileNav('ws-switch')).props.onClick()
    const opened = harness.render()
    assert.equal(findAll(opened, byMobileNav('home-sheet')).length, 1)
    assert.equal(harness.historyStub.pushed.length, 1)
    assert.equal(harness.historyIndex(), 1)

    harness.historyStub.back()
    harness.flushPopstate()
    const afterBack = harness.render()
    assert.equal(findAll(afterBack, byMobileNav('home-sheet')).length, 0, 'popstate closes home-sheet')
    assert.equal(harness.storeState.view, 'home', 'closing home-sheet stays on home view')
    assert.equal(harness.historyIndex(), 0)

    // 2. Clicking "New workspace" inside home-sheet unwinds HOME_SHEET_LAYER first before dispatching open event.
    findOne(afterBack, byMobileNav('ws-switch')).props.onClick()
    const reopened = harness.render()
    assert.equal(harness.historyIndex(), 1)

    findOne(reopened, byMobileNav('ws-create-btn')).props.onClick()
    assert.deepEqual(dispatched, [], 'workspace-manage-open must wait until home-sheet popstate unwinds')
    harness.flushPopstate()
    assert.deepEqual(dispatched, [{ mode: 'create', target: 'local' }], 'workspace-manage-open fires once home-sheet layer unwinds')
    const afterCreate = harness.render()
    assert.equal(findAll(afterCreate, byMobileNav('home-sheet')).length, 0)
    assert.equal(harness.historyIndex(), 0)

    findOne(afterCreate, byMobileNav('ws-switch')).props.onClick()
    const reopenedForEdit = harness.render()
    findOne(reopenedForEdit, byMobileNav('ws-manage-toggle')).props.onClick()
    const reopenedManage = harness.render()
    findOne(reopenedManage, byMobileNav('ws-row-manage')).props.onClick()
    assert.equal(dispatched.length, 1, 'edit dispatch must wait for home-sheet popstate')
    harness.flushPopstate()
    assert.equal(dispatched.length, 2)
    assert.deepEqual(dispatched[1], { mode: 'edit', target: 'local', workspaceId: 'local-1' })

    harness.windowStub.removeEventListener('dsh-zen-remote:workspace-manage-open', onOpen)
  } finally {
    harness.cleanup()
  }
})

test('MobileHome unmount while home-sheet is open pops HOME_SHEET_LAYER and remount starts clean', () => {
  const harness = renderHarness({
    phone: true,
    delayedHistory: true,
    workspaces: [WS_ITEM('local-1', 'Local Alpha')],
  })
  try {
    const dispatched = []
    const onOpen = (ev) => dispatched.push(ev.detail)
    harness.windowStub.addEventListener('dsh-zen-remote:workspace-manage-open', onOpen)

    const initial = harness.render()
    findOne(initial, byMobileNav('ws-switch')).props.onClick()
    const opened = harness.render()
    assert.equal(findAll(opened, byMobileNav('home-sheet')).length, 1)
    assert.equal(harness.historyNav.hasLayer('home-sheet'), true)
    assert.equal(harness.historyNav.layerDepth(), 1)
    assert.equal(harness.historyIndex(), 1)

    // Unmount while home-sheet is open: clears pending callback and pops HOME_SHEET_LAYER.
    harness.unmount()
    harness.flushPopstate()
    assert.equal(harness.historyNav.hasLayer('home-sheet'), false, 'unmount releases HOME_SHEET_LAYER')
    assert.equal(harness.historyNav.layerDepth(), 0, 'unmount leaves no dangling history depth')
    assert.equal(harness.historyIndex(), 0)
    assert.deepEqual(dispatched, [])

    // Remount starts cleanly with sheet closed, and opening/closing sheet works normally.
    const remounted = harness.render()
    assert.equal(findAll(remounted, byMobileNav('home-sheet')).length, 0)
    findOne(remounted, byMobileNav('ws-switch')).props.onClick()
    const reopened = harness.render()
    assert.equal(findAll(reopened, byMobileNav('home-sheet')).length, 1)
    assert.equal(harness.historyNav.hasLayer('home-sheet'), true)
    assert.equal(harness.historyNav.layerDepth(), 1)

    harness.historyStub.back()
    harness.flushPopstate()
    const afterBack = harness.render()
    assert.equal(findAll(afterBack, byMobileNav('home-sheet')).length, 0)
    assert.equal(harness.historyNav.layerDepth(), 0)
    assert.equal(harness.historyIndex(), 0)

    harness.windowStub.removeEventListener('dsh-zen-remote:workspace-manage-open', onOpen)
  } finally {
    harness.cleanup()
  }
})

test('0.4.0-alpha.2 MobileHome openSettings prefers openSettingsDirect and falls back to 0.3.0 DOM path when unavailable', () => {
  let directCalls = 0
  let domAreaLookups = 0
  const directHarness = renderHarness({
    phone: true,
    openSettingsDirect: () => {
      directCalls += 1
      return true
    },
  })
  try {
    directHarness.documentStub.querySelector = (selector) => {
      if (selector === '[data-shortcut-modal="settings"]') return {}
      if (selector === '[class$="_settingsArea"]') {
        domAreaLookups += 1
        return null
      }
      return null
    }
    const tree = directHarness.render()
    findOne(tree, byMobileNav('home-settings')).props.onClick()
    assert.equal(directCalls, 1, 'openSettingsDirect is called once')
    assert.equal(domAreaLookups, 0, '0.3.0 DOM settingsArea lookup is skipped when openSettingsDirect succeeds')
  } finally {
    directHarness.cleanup()
  }

  let fallbackDirectCalls = 0
  let legacyDialogClicks = 0
  const fallbackHarness = renderHarness({
    phone: true,
    openSettingsDirect: () => {
      fallbackDirectCalls += 1
      return false
    },
  })
  try {
    const dialogBtn = { click() { legacyDialogClicks += 1 } }
    fallbackHarness.documentStub.querySelector = (selector) => {
      if (selector === '[data-shortcut-modal="settings"]') return {}
      if (selector === '[class$="_settingsArea"]') {
        return {
          querySelector: (child) => (child === 'button[aria-haspopup="dialog"]' ? dialogBtn : null),
        }
      }
      return null
    }
    const tree = fallbackHarness.render()
    findOne(tree, byMobileNav('home-settings')).props.onClick()
    assert.equal(fallbackDirectCalls, 1)
    assert.equal(legacyDialogClicks, 1, 'falls back to clicking the legacy settings dialog trigger')
  } finally {
    fallbackHarness.cleanup()
  }

  let launcherClicks = 0
  let menuItemClicks = 0
  let menuOpen = false
  const omittedHarness = renderHarness({ phone: true })
  try {
    const settingsItem = {
      textContent: 'Settings',
      querySelector: (sel) => (sel.includes('dsw-icon-settings') ? {} : null),
      click() { menuItemClicks += 1 },
    }
    const accountMenu = {
      querySelectorAll: () => [settingsItem],
      querySelector: () => settingsItem,
    }
    const launcherBtn = {
      click() {
        launcherClicks += 1
        menuOpen = true
      },
      getAttribute: () => (menuOpen ? 'true' : 'false'),
    }
    omittedHarness.documentStub.querySelectorAll = (selector) => (
      selector === '[role="menu"]' && menuOpen ? [accountMenu] : []
    )
    omittedHarness.documentStub.querySelector = (selector) => {
      if (selector === '[data-shortcut-modal="settings"]') return {}
      if (selector === '[class$="_settingsArea"]') {
        return {
          querySelector: (child) => (child === 'button[aria-haspopup="menu"], button' ? launcherBtn : null),
        }
      }
      return null
    }
    const tree = omittedHarness.render()
    findOne(tree, byMobileNav('home-settings')).props.onClick()
    assert.equal(launcherClicks, 1, 'opens the account menu launcher on 0.3.0')
    assert.equal(menuItemClicks, 1, 'clicks the settings menu item inside the opened menu')
  } finally {
    omittedHarness.cleanup()
  }
})

test('0.4.0-alpha.2 client index mobile-home slot injects openSettingsDirect wired to settingsNavigation.open', () => {
  const { windowStub, documentStub } = makeBrowserGlobals({ phone: true })
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'window', { value: windowStub, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: documentStub, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'location', { value: { search: '' }, configurable: true, writable: true })
  try {
    const mods = loadClientModules({ index: './client/index.js' }, {
      react: createHookRuntime().react,
      'react/jsx-runtime': makeJsxRuntime(),
      '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
    }, windowStub)
    const registered = []
    let settingsNavigation
    const ctx = {
      get: (name) => (name === 'settingsNavigation' ? settingsNavigation : undefined),
      effect: () => () => {},
      inject: () => {},
      locale: { register: () => () => {} },
      layout: { toggleSidebar() {}, selectPanel() {} },
      sessionLogDownload: { download() {} },
      sessions: { list: { getSnapshot: () => ({ ids: [], byId: {} }), subscribe: () => () => {} } },
      workspaces: { archiveSession: async () => {} },
      slots: {
        inject(_name, factory) {
          factory()
          return () => {}
        },
        register(options, component) {
          registered.push({ options, component })
          return () => {}
        },
      },
    }
    mods.index.apply(ctx)
    const mobileHomeReg = registered.find((entry) => entry.options.id === 'mobile-home')
    assert.ok(mobileHomeReg, 'mobile-home slot must be registered')
    const injected = mobileHomeReg.options.inject()
    assert.equal(typeof injected.openSettingsDirect, 'function')

    assert.equal(injected.openSettingsDirect(), false)

    const opened = []
    settingsNavigation = { open: (target) => { opened.push(target) } }
    assert.equal(injected.openSettingsDirect(), true)
    assert.deepEqual(opened, [{ section: 'general' }])
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', prevWindow)
    if (prevDocument === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDocument)
    if (prevLocation === undefined) delete globalThis.location
    else Object.defineProperty(globalThis, 'location', prevLocation)
  }
})

test('MobileHome filters deletingSessionIds symmetrically with archivedSessionIds and stays compatible when omitted', () => {
  const srv = SERVER_IDS.online
  const wsDeletingId = `zr~${srv}~ws-del`
  const wsActiveId = `zr~${srv}~ws-active`
  const sDelId = `zr~${srv}~s-del`
  const sKeepId = `zr~${srv}~s-keep`

  const workspaces = [
    WS_ITEM(wsDeletingId, 'mac-mini · Deleting WS', [sDelId]),
    WS_ITEM(wsActiveId, 'mac-mini · Active WS', [sKeepId]),
  ]
  const sessions = {
    ids: [sDelId, sKeepId],
    byId: {
      [sDelId]: SESSION_ROW(sDelId, 'Deleting Session', 200),
      [sKeepId]: SESSION_ROW(sKeepId, 'Active Session', 100),
    },
    phase: 'ready',
  }

  // 1) DSH >= 0.4.1-alpha.2: deletingSessionIds hides the deleting session row and its deleting-only remote workspace.
  const withDeleting = renderHarness({
    workspaces,
    sessions,
    deletingSessionIds: [sDelId],
    remoteStatusBody: statusView(),
  })
  try {
    const tree = withDeleting.render()
    assert.deepEqual(homeRowTitles(tree), ['Active Session'], 'deleting session must be hidden while active session stays visible')

    // Open the workspace filter sheet and verify the deleting-only remote workspace is hidden.
    findOne(tree, byMobileNav('ws-switch')).props.onClick()
    const sheetTree = withDeleting.render()
    const filterItems = findAll(sheetTree, byMobileNav('home-sheet-item')).map((el) => textOf(el))
    assert.equal(filterItems.some((txt) => txt.includes('Deleting WS')), false, 'deleting-only remote workspace must be hidden from filter')
    assert.equal(filterItems.some((txt) => txt.includes('Active WS')), true, 'active remote workspace stays visible in filter')
  } finally {
    withDeleting.cleanup()
  }

  // 2) DSH < 0.4.1-alpha.2: deletingSessionIds omitted (undefined) renders both sessions and workspaces without error.
  const withoutDeleting = renderHarness({
    workspaces,
    sessions,
    remoteStatusBody: statusView(),
  })
  try {
    const tree = withoutDeleting.render()
    assert.deepEqual(homeRowTitles(tree), ['Deleting Session', 'Active Session'])
  } finally {
    withoutDeleting.cleanup()
  }
})

test('MobileHome same-mount cached fallback keeps deletingSessionIds hidden across awaitingRemoteWorkspace and pending phases, then restores on delete failure', () => {
  const srv = SERVER_IDS.online
  const wsRemoteId = `zr~${srv}~ws-shared`
  const sDelId = `zr~${srv}~s-del`
  const sKeepId = `zr~${srv}~s-keep`

  const harness = renderHarness({
    selected: wsRemoteId,
    cachedSessions: [
      { id: sDelId, displayTitle: 'Deleting Session', updatedAt: 200, workspaceIds: [wsRemoteId] },
      { id: sKeepId, displayTitle: 'Active Session', updatedAt: 100, workspaceIds: [wsRemoteId] },
    ],
    workspaces: [WS_ITEM(wsRemoteId, 'mac-mini · Shared WS', [sDelId, sKeepId])],
    sessions: {
      ids: [sDelId, sKeepId],
      byId: {
        [sDelId]: SESSION_ROW(sDelId, 'Deleting Session', 200),
        [sKeepId]: SESSION_ROW(sKeepId, 'Active Session', 100),
      },
      phase: 'ready',
    },
    deletingSessionIds: [],
    remoteStatusBody: statusView(),
  })
  try {
    // 1) Initial live list shows both sessions.
    assert.deepEqual(homeRowTitles(harness.render()), ['Deleting Session', 'Active Session'])

    // 2) Marking sDelId as deleting hides it from the live list in the same mount.
    harness.workspacesSnapshot.deletingSessionIds = [sDelId]
    assert.deepEqual(homeRowTitles(harness.render()), ['Active Session'])

    // 3) Remote workspace temporarily disappears -> awaitingRemoteWorkspace -> showCachedRows fallback
    // must NOT bounce sDelId back from cachedAll.
    harness.workspacesSnapshot.items = []
    assert.deepEqual(
      homeRowTitles(harness.render()),
      ['Active Session'],
      'deleting session must not bounce back during awaitingRemoteWorkspace cached fallback',
    )

    // 4) Sessions catalog enters pending -> useCached -> showCachedRows fallback must ALSO keep sDelId hidden.
    harness.workspacesSnapshot.items = [WS_ITEM(wsRemoteId, 'mac-mini · Shared WS', [sDelId, sKeepId])]
    harness.sessionsSnapshot.phase = 'pending'
    assert.deepEqual(
      homeRowTitles(harness.render()),
      ['Active Session'],
      'deleting session must not bounce back during sessions.phase === pending cached fallback',
    )

    // 5) Deletion fails and sDelId is removed from deletingSessionIds -> session restores cleanly.
    harness.workspacesSnapshot.deletingSessionIds = []
    harness.sessionsSnapshot.phase = 'ready'
    assert.deepEqual(
      homeRowTitles(harness.render()),
      ['Deleting Session', 'Active Session'],
      'failed delete removing id from deletingSessionIds must restore the row',
    )
  } finally {
    harness.cleanup()
  }
})
