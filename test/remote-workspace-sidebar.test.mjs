import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCleanupStack, patchGlobals } from './helpers/cleanup.cjs'

import {
  REMOTE_WS_SECTION_COLLAPSED_KEY,
  describeRemoteWorkspaceState,
  formatLocalWorkspaceHeader,
  formatRelativeTime,
  formatRemoteWorkspaceHeader,
  normalizeSidebarLang,
  parseRemoteWorkspaceTitle,
  readRemoteSectionCollapsed,
  resolveRemoteWorkspaceDisplay,
  resolveRemoteWorkspaceState,
  resolveWorkspaceServerStatus,
  summarizeRemoteWorkspaceStates,
  writeRemoteSectionCollapsed,
} from '../src/client-data/remote-workspace-sidebar.ts'
import {
  HEADER_ATTR,
  HEADER_FIRST_ATTR,
  HEADER_TOGGLE_ATTR,
  HIDDEN_WORKSPACE_ATTR,
  LOCAL_HEADER_ATTR,
  SESS_DECOR_ATTR,
  SESS_TIME_ATTR,
  WS_COLLAPSED_ATTR,
  WS_DECOR_ATTR,
  WS_META_ATTR,
  WS_ROW_ATTR,
  WS_STATE_ATTR,
  WS_TITLE_ATTR,
  WS_TITLE_SLOT_ATTR,
  installRemoteWorkspaceSidebar,
} from '../src/client/effects/remote-workspace-sidebar.ts'
import { parseRemoteStatusBody } from '../src/client-data/remote-status.ts'
import { A11Y_TOKENS_CSS } from '../src/client/styles/a11y-tokens.css.ts'
import { REMOTE_WORKSPACE_SIDEBAR_CSS } from '../src/client/styles/remote-workspace-sidebar.css.ts'
import { CLIENT_CONFIG_CHANGED_EVENT } from '../src/client/client-config.ts'

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('parseRemoteWorkspaceTitle splits zh/en host, workspace name and annotations', () => {
  assert.deepEqual(parseRemoteWorkspaceTitle('MacStudio · 项目A', 'MacStudio'), {
    hostName: 'MacStudio',
    workspaceName: '项目A',
    annotation: 'none',
  })
  assert.deepEqual(parseRemoteWorkspaceTitle('MacStudio · 项目A（离线）', 'MacStudio'), {
    hostName: 'MacStudio',
    workspaceName: '项目A',
    annotation: 'offline',
  })
  assert.deepEqual(parseRemoteWorkspaceTitle('MacStudio · Project A (offline)', 'MacStudio'), {
    hostName: 'MacStudio',
    workspaceName: 'Project A',
    annotation: 'offline',
  })
  assert.deepEqual(parseRemoteWorkspaceTitle('MacStudio · 项目A（令牌已吊销）'), {
    hostName: 'MacStudio',
    workspaceName: '项目A',
    annotation: 'revoked',
  })
  assert.deepEqual(parseRemoteWorkspaceTitle('MacStudio · 项目A（已解除配对）'), {
    hostName: 'MacStudio',
    workspaceName: '项目A',
    annotation: 'unpaired',
  })
  assert.deepEqual(parseRemoteWorkspaceTitle('MacStudio · 项目A（版本有差异）'), {
    hostName: 'MacStudio',
    workspaceName: '项目A',
    annotation: 'mismatch',
  })
  assert.deepEqual(parseRemoteWorkspaceTitle('MacStudio · 项目A（已撤销）'), {
    hostName: 'MacStudio',
    workspaceName: '项目A',
    annotation: 'revoked',
  })
  assert.deepEqual(parseRemoteWorkspaceTitle('MacStudio · Project A (token revoked)'), {
    hostName: 'MacStudio',
    workspaceName: 'Project A',
    annotation: 'revoked',
  })
  assert.deepEqual(parseRemoteWorkspaceTitle('MacStudio · Project A (unpaired)'), {
    hostName: 'MacStudio',
    workspaceName: 'Project A',
    annotation: 'unpaired',
  })
  assert.deepEqual(parseRemoteWorkspaceTitle('MacStudio · Project A (version mismatch)'), {
    hostName: 'MacStudio',
    workspaceName: 'Project A',
    annotation: 'mismatch',
  })
  // Known server name may itself contain the separator; exact prefix wins.
  assert.deepEqual(parseRemoteWorkspaceTitle('A · B · Workspace', 'A · B'), {
    hostName: 'A · B',
    workspaceName: 'Workspace',
    annotation: 'none',
  })
  // Without a known name the first separator splits host from workspace.
  assert.deepEqual(parseRemoteWorkspaceTitle('A · B · Workspace'), {
    hostName: 'A',
    workspaceName: 'B · Workspace',
    annotation: 'none',
  })
})

test('resolveRemoteWorkspaceState and display combine live status with title annotation', () => {
  const srv = 'a1b2c3d4'
  const view = {
    state: 'online',
    versionMismatch: false,
    serverName: 'MacStudio',
    closed: {},
    bridgedPlugins: [],
    servers: {
      [srv]: { state: 'offline', versionMismatch: false, serverName: 'MacStudio', bridgedPlugins: [] },
      b2c3d4e5: { state: 'online', versionMismatch: true, serverName: 'Studio2', bridgedPlugins: [] },
    },
    asOf: 0,
  }
  const offline = resolveRemoteWorkspaceDisplay({
    workspaceId: `zr~${srv}~ws-1`,
    rawTitle: 'MacStudio · 项目A（离线）',
    statusView: view,
    lang: 'zh',
  })
  assert.equal(offline.hostName, 'MacStudio')
  assert.equal(offline.workspaceName, '项目A')
  assert.equal(offline.state, 'offline')
  assert.equal(offline.statusLabel, '离线')
  assert.equal(offline.showStatusLabel, false)
  assert.equal(offline.hostName.includes('DSH'), false)

  const mismatch = resolveRemoteWorkspaceDisplay({
    workspaceId: 'zr~b2c3d4e5~ws-2',
    rawTitle: 'Studio2 · Project B',
    statusView: view,
    lang: 'en',
  })
  assert.equal(mismatch.hostName, 'Studio2')
  assert.equal(mismatch.workspaceName, 'Project B')
  assert.equal(mismatch.state, 'mismatch')
  assert.equal(mismatch.statusLabel, 'Version mismatch')
  assert.equal(mismatch.showStatusLabel, false)
  assert.equal(mismatch.hostName.includes('DSH'), false)

  assert.equal(resolveRemoteWorkspaceState('none', { state: 'online', versionMismatch: false }), 'online')
  assert.equal(resolveRemoteWorkspaceState('none', { state: 'online', versionMismatch: true }), 'mismatch')
  assert.equal(resolveRemoteWorkspaceState('none', { state: 'revoked' }), 'revoked')
  assert.equal(resolveRemoteWorkspaceState('none', { state: 'unpaired' }), 'unpaired')
  assert.equal(resolveRemoteWorkspaceState('none', { state: 'offline' }), 'offline')
  // No status view yet: fall back to the merger's annotation.
  assert.equal(resolveRemoteWorkspaceState('none', undefined), 'online')
  assert.equal(resolveRemoteWorkspaceState('offline', undefined), 'offline')
  assert.equal(resolveRemoteWorkspaceState('revoked', undefined), 'revoked')
  // Strict miss in a multi-server payload: never assume online.
  assert.equal(resolveRemoteWorkspaceState('none', undefined, true), 'unknown')
  assert.equal(resolveRemoteWorkspaceState('offline', undefined, true), 'offline')

  assert.deepEqual(describeRemoteWorkspaceState('online', 'zh'), {
    state: 'online',
    label: '在线',
    tooltip: '在线',
    showLabel: false,
  })
  assert.equal(describeRemoteWorkspaceState('offline', 'en').label, 'Offline')
  assert.equal(describeRemoteWorkspaceState('revoked', 'en').showLabel, false)
  assert.equal(describeRemoteWorkspaceState('unknown', 'zh').showLabel, false)
  assert.equal(describeRemoteWorkspaceState('unknown', 'zh').label, '未知')
  assert.equal(describeRemoteWorkspaceState('unknown', 'en').label, 'Unknown')
})

test('M28: multi-server status lookup is strict per serverId; only legacy payloads fall back globally', () => {
  const view = {
    state: 'online',
    versionMismatch: false,
    serverName: 'ServerA',
    closed: {},
    bridgedPlugins: [],
    servers: {
      a1b2c3d4: { state: 'online', versionMismatch: false, serverName: 'ServerA', bridgedPlugins: [] },
    },
    asOf: 0,
  }
  const missing = resolveWorkspaceServerStatus(view, 'zr~b2c3d4e5~ws-b')
  assert.equal(missing.status, undefined)
  assert.equal(missing.strictMissing, true)
  const display = resolveRemoteWorkspaceDisplay({
    workspaceId: 'zr~b2c3d4e5~ws-b',
    rawTitle: 'ServerB · Workspace B',
    statusView: view,
    lang: 'zh',
  })
  assert.equal(display.hostName, 'ServerB')
  assert.equal(display.workspaceName, 'Workspace B')
  assert.equal(display.state, 'unknown')
  assert.equal(display.statusLabel, '未知')
  assert.equal(display.showStatusLabel, false)

  const annotatedOffline = resolveRemoteWorkspaceDisplay({
    workspaceId: 'zr~b2c3d4e5~ws-b',
    rawTitle: 'ServerB · Workspace B（离线）',
    statusView: view,
    lang: 'zh',
  })
  assert.equal(annotatedOffline.state, 'offline')

  // Legacy payload without a populated servers dict keeps the global fallback.
  const legacyView = { ...view, servers: {} }
  const legacyLookup = resolveWorkspaceServerStatus(legacyView, 'zr~b2c3d4e5~ws-b')
  assert.equal(legacyLookup.status, legacyView)
  assert.equal(legacyLookup.strictMissing, false)
  const legacyDisplay = resolveRemoteWorkspaceDisplay({
    workspaceId: 'zr~b2c3d4e5~ws-b',
    rawTitle: 'ServerB · Workspace B',
    statusView: legacyView,
    lang: 'zh',
  })
  assert.equal(legacyDisplay.state, 'online')
  assert.equal(legacyDisplay.hostName, 'ServerB')
})

test('M28: explicit servers: {} parses as a strict multi-server map; only a legacy body without servers falls back', () => {
  const now = 1_700_000_000_000
  const explicitEmpty = parseRemoteStatusBody({
    state: 'online',
    versionMismatch: false,
    serverName: 'ServerA',
    servers: {},
  }, now)
  assert.equal(explicitEmpty.hasServersMap, true)
  const strictLookup = resolveWorkspaceServerStatus(explicitEmpty, 'zr~b2c3d4e5~ws-b')
  assert.equal(strictLookup.status, undefined)
  assert.equal(strictLookup.strictMissing, true)
  const strictDisplay = resolveRemoteWorkspaceDisplay({
    workspaceId: 'zr~b2c3d4e5~ws-b',
    rawTitle: 'ServerB · Workspace B',
    statusView: explicitEmpty,
    lang: 'zh',
  })
  assert.equal(strictDisplay.state, 'unknown')
  assert.equal(strictDisplay.hostName, 'ServerB')
  assert.equal(strictDisplay.hostName.includes('DSH'), false)

  const legacyBody = parseRemoteStatusBody({
    state: 'online',
    versionMismatch: false,
    serverName: 'ServerA',
  }, now)
  assert.equal(legacyBody.hasServersMap, false)
  const legacyLookup = resolveWorkspaceServerStatus(legacyBody, 'zr~b2c3d4e5~ws-b')
  assert.equal(legacyLookup.status, legacyBody)
  assert.equal(legacyLookup.strictMissing, false)
  const legacyDisplay = resolveRemoteWorkspaceDisplay({
    workspaceId: 'zr~b2c3d4e5~ws-b',
    rawTitle: 'ServerB · Workspace B',
    statusView: legacyBody,
    lang: 'zh',
  })
  assert.equal(legacyDisplay.state, 'online')

  // A non-object servers field is not a servers map: legacy fallback applies.
  const garbage = parseRemoteStatusBody({ state: 'online', serverName: 'ServerA', servers: 'garbage' }, now)
  assert.equal(garbage.hasServersMap, false)
  assert.equal(resolveWorkspaceServerStatus(garbage, 'zr~b2c3d4e5~ws-b').strictMissing, false)
  // Empty body and array servers are legacy too.
  assert.equal(parseRemoteStatusBody({}, now).hasServersMap, false)
  assert.equal(parseRemoteStatusBody({ servers: [] }, now).hasServersMap, false)
  assert.equal(parseRemoteStatusBody({ servers: { a1b2c3d4: { state: 'online' } } }, now).hasServersMap, true)
})

test('remote workspace header counts online/total in zh and en', () => {
  const summary = summarizeRemoteWorkspaceStates(['online', 'offline', 'mismatch', 'unknown'])
  assert.deepEqual(summary, { online: 2, total: 4 })
  assert.deepEqual(formatRemoteWorkspaceHeader(summary, 'zh'), {
    title: '远程工作区',
    count: '2 / 4 在线',
  })
  assert.deepEqual(formatRemoteWorkspaceHeader(summary, 'en'), {
    title: 'Remote workspaces',
    count: '2 / 4 online',
  })
})

test('formatRelativeTime renders compact zh/en timestamps', () => {
  const now = 1_700_000_000_000
  assert.equal(formatRelativeTime(now - 30_000, now, 'zh'), '刚刚')
  assert.equal(formatRelativeTime(now - 30_000, now, 'en'), 'Just now')
  assert.equal(formatRelativeTime(now - 12 * 60_000, now, 'zh'), '12 分钟前')
  assert.equal(formatRelativeTime(now - 12 * 60_000, now, 'en'), '12m')
  assert.equal(formatRelativeTime(now - 3_600_000, now, 'zh'), '1 小时前')
  assert.equal(formatRelativeTime(now - 3_600_000, now, 'en'), '1h')
  assert.equal(formatRelativeTime(now - 3 * 86_400_000, now, 'zh'), '3 天前')
  assert.equal(formatRelativeTime(now - 3 * 86_400_000, now, 'en'), '3d')
  assert.equal(formatRelativeTime(now + 60_000, now, 'zh'), '刚刚')
  assert.equal(formatRelativeTime(undefined, now, 'zh'), undefined)
  assert.equal(formatRelativeTime(0, now, 'zh'), undefined)
  assert.equal(formatRelativeTime(Number.NaN, now, 'zh'), undefined)
  assert.equal(normalizeSidebarLang('en-US'), 'en')
  assert.equal(normalizeSidebarLang('zh-CN'), 'zh')
  assert.equal(normalizeSidebarLang(undefined), 'zh')
})

test('REMOTE_WORKSPACE_SIDEBAR_CSS covers host pill, right-side pulse status dots, header, time and dark theme', () => {
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-row="1"\]\s+\[data-zr-ws-title-slot="1"\][\s\S]*?flex:\s*0 1 auto/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-decor="meta"\][\s\S]*?flex-direction:\s*row[\s\S]*?margin-right:\s*auto/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-decor="host"\]/)
  const hostRule = REMOTE_WORKSPACE_SIDEBAR_CSS.match(/\[data-zr-ws-decor="host"\]\s*\{[^}]*\}/)?.[0] ?? ''
  assert.match(hostRule, /display:\s*inline-block/)
  assert.match(hostRule, /vertical-align:\s*middle/)
  assert.match(hostRule, /max-width:\s*96px/)
  assert.match(hostRule, /overflow:\s*hidden/)
  assert.match(hostRule, /text-overflow:\s*ellipsis/)
  assert.match(hostRule, /white-space:\s*nowrap/)
  assert.doesNotMatch(hostRule, /display:\s*inline-flex/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-decor="status"\]/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-decor="dot"\]/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /data-zr-remote-ws-header/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /data-zr-local-ws-header/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /data-zr-ws-header-toggle/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[role="tree"\]\s+\[data-zr-ws-collapsed="1"\]\s*\{[^}]*display:\s*none !important/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-remote-ws-header="1"\]\[data-zr-ws-header-first="1"\][\s\S]*?border-top:\s*none/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-local-ws-header="1"\]\[data-zr-ws-header-first="1"\][\s\S]*?border-top:\s*none/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-header-toggle="1"\]\[aria-expanded="false"\] svg\s*\{[^}]*rotate\(-90deg\)/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /prefers-reduced-motion:\s*reduce[\s\S]*?\[data-zr-ws-header-meta="1"\] svg[\s\S]*?transition:\s*none/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-decor="status"\]\s*\{[^}]*color:\s*var\(--dsw-alias-label-tertiary,\s*var\(--zr-label-tertiary,\s*#595f6b\)\)/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-decor="host"\]\s*\{[^}]*color:\s*var\(--dsw-alias-label-secondary,\s*var\(--zr-label-secondary,\s*#4d5664\)\)[^}]*background:\s*var\(--dsw-alias-bg-module-platform,\s*var\(--zr-ws-host-bg,[^}]*border:\s*0\.5px solid var\(--dsw-alias-border-l2,\s*var\(--zr-ws-host-border,/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-remote-ws-header="1"\],\s*\[data-zr-local-ws-header="1"\]\s*\{[^}]*border-top:\s*0\.5px solid var\(--dsw-alias-border-l2,\s*var\(--zr-ws-section-border,[^}]*color:\s*var\(--dsw-alias-label-tertiary,\s*var\(--zr-label-tertiary,\s*#595f6b\)\)/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-header-toggle="1"\]:hover\s*\{[^}]*background:\s*var\(--dsw-alias-interactive-bg-hover,\s*var\(--zr-ws-hover-bg,[^}]*color:\s*var\(--dsw-alias-label-secondary,\s*var\(--zr-label-secondary,\s*#4d5664\)\)/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /--zr-ws-online-pulse:\s*var\(--zr-pulse-online,/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /--zr-ws-unknown-pulse:\s*var\(--zr-pulse-unknown,/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-header-toggle="1"\]:focus-visible\s*\{[^}]*var\(--zr-focus-ring,\s*#2f55c6\)/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /forced-colors:\s*active[\s\S]*?\[data-zr-ws-header-toggle="1"\]:focus-visible[\s\S]*?outline:\s*2px solid Highlight/)
  assert.doesNotMatch(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-sess-decor="time"\]/)
  assert.doesNotMatch(REMOTE_WORKSPACE_SIDEBAR_CSS, /body\[data-ds-dark-theme\]|html\[data-ds-theme-source=/, 'dark theme fallbacks live in A11Y_TOKENS_CSS')
  assert.match(A11Y_TOKENS_CSS, /html\[data-ds-theme-source="dark"\]/)
  assert.match(A11Y_TOKENS_CSS, /prefers-color-scheme:\s*dark/)
  // Four states are distinguished by dot color and pulse motion, never a text label.
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /@keyframes zr-ws-pulse-online/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /@keyframes zr-ws-pulse-unknown/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /zr-ws-pulse-online 2\.4s ease-out infinite/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /zr-ws-pulse-unknown 2\.2s ease-in-out infinite/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /prefers-reduced-motion:\s*reduce[\s\S]*?animation:\s*none/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /--zr-ws-online-dot:\s*var\(--dsw-alias-state-success-primary,\s*var\(--zr-ok,\s*#1e7346\)\)/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /--zr-ws-offline-dot:\s*var\(--dsw-alias-label-tertiary,\s*var\(--zr-label-tertiary,\s*#595f6b\)\)/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /--zr-ws-unknown-dot:\s*var\(--dsw-alias-state-warn-primary,\s*var\(--zr-warn,\s*#8a5508\)\)/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /--zr-ws-error-dot:\s*var\(--dsw-alias-state-error-primary,\s*var\(--zr-danger,\s*#c23b3b\)\)/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-meta="1"\],\s*\[data-zr-ws-status="1"\][\s\S]*?overflow:\s*visible/)
  assert.equal(REMOTE_WORKSPACE_SIDEBAR_CSS.includes('status-label'), false)
  // No child-combinator depth guessing or nested :has().
  assert.equal(REMOTE_WORKSPACE_SIDEBAR_CSS.includes('>'), false)
  assert.equal(REMOTE_WORKSPACE_SIDEBAR_CSS.includes(':has('), false)
})

// ---------------------------------------------------------------------------
// Fake DOM with realistic MutationObserver delivery (records queued per
// mutation and flushed once per microtask, like the browser).
// ---------------------------------------------------------------------------

class FakeText {
  constructor(value, ownerDocument) {
    this.nodeType = 3
    this.ownerDocument = ownerDocument
    this._nodeValue = String(value)
    this.parentNode = null
  }
  get nodeValue() {
    return this._nodeValue
  }
  set nodeValue(value) {
    const next = String(value)
    if (this._nodeValue === next) return
    this._nodeValue = next
    this.ownerDocument._recordMutation({
      type: 'characterData',
      target: this,
      addedNodes: [],
      removedNodes: [],
      attributeName: null,
      oldValue: null,
    })
  }
  get isConnected() {
    let node = this
    while (node !== null) {
      if (node === this.ownerDocument.documentElement) return true
      node = node.parentNode
    }
    return false
  }
  get parentElement() {
    return this.parentNode !== null && this.parentNode.nodeType === 1 ? this.parentNode : null
  }
  get textContent() {
    return this.nodeValue
  }
  set textContent(value) {
    this.nodeValue = value
  }
  remove() {
    if (this.parentNode !== null) this.parentNode.removeChild(this)
  }
}

function matchesSimple(el, part) {
  if (!part.startsWith('[') || !part.endsWith(']')) return false
  const re = /\[([a-zA-Z0-9_-]+)(?:(\^?=)"([^"]*)")?\]/g
  let match
  let lastIndex = 0
  let found = false
  while ((match = re.exec(part)) !== null) {
    if (match.index !== lastIndex) return false
    lastIndex = re.lastIndex
    found = true
    const [, name, op, value] = match
    if (op === undefined) {
      if (!el.hasAttribute(name)) return false
    } else if (op === '=') {
      if (el.getAttribute(name) !== value) return false
    } else if (op === '^=') {
      const got = el.getAttribute(name)
      if (got === null || !got.startsWith(value)) return false
    }
  }
  return found && lastIndex === part.length
}

function matchesSelector(el, selector) {
  const parts = selector.trim().split(/\s+/)
  if (!matchesSimple(el, parts[parts.length - 1])) return false
  let cur = el.parentElement
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    while (cur !== null && !matchesSimple(cur, parts[i])) cur = cur.parentElement
    if (cur === null) return false
    cur = cur.parentElement
  }
  return true
}

class FakeAnimation {
  constructor(target, keyframes, options) {
    this.target = target
    this.keyframes = keyframes
    this.options = options ?? {}
    this.playState = 'running'
    this.startTime = 0
    this.currentTime = 0
    this.onfinish = null
    this.cancelled = false
    this.finished = false
    this.listeners = new Map()
    this.effect = {
      getKeyframes: () => this.keyframes,
      getTiming: () => ({
        duration: this.options.duration,
        easing: this.options.easing,
      }),
    }
  }
  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? new Set()
    listeners.add(listener)
    this.listeners.set(type, listeners)
  }
  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener)
  }
  listenerCount() {
    let count = 0
    for (const listeners of this.listeners.values()) count += listeners.size
    return count
  }
  _dispatch(type) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ type, target: this })
  }
  cancel() {
    if (this.cancelled || this.playState === 'idle') return
    this.playState = 'idle'
    this.cancelled = true
    this._dispatch('cancel')
  }
  finish() {
    if (this.finished) return
    this.playState = 'finished'
    this.finished = true
    this._dispatch('finish')
    if (typeof this.onfinish === 'function') this.onfinish({ type: 'finish', target: this })
  }
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1
    this.tagName = tagName.toUpperCase()
    this.ownerDocument = ownerDocument
    this.attributes = new Map()
    this.childNodes = []
    this.parentNode = null
    this.animations = []
    this.listeners = new Map()
  }
  addEventListener(type, listener) {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }
  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener)
  }
  click() {
    for (const listener of [...(this.listeners.get('click') ?? [])]) {
      listener({ type: 'click', target: this, currentTarget: this })
    }
  }
  get isConnected() {
    let node = this
    while (node !== null) {
      if (node === this.ownerDocument.documentElement) return true
      node = node.parentNode
    }
    return false
  }
  get parentElement() {
    return this.parentNode !== null && this.parentNode.nodeType === 1 ? this.parentNode : null
  }
  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1)
  }
  get firstChild() {
    return this.childNodes.length > 0 ? this.childNodes[0] : null
  }
  get nextElementSibling() {
    if (this.parentNode === null) return null
    const siblings = this.parentNode.childNodes.filter((node) => node.nodeType === 1)
    const index = siblings.indexOf(this)
    return index >= 0 ? siblings[index + 1] ?? null : null
  }
  get textContent() {
    return this.childNodes.map((node) => node.textContent).join('')
  }
  set textContent(value) {
    for (const child of [...this.childNodes]) this.removeChild(child)
    const text = String(value)
    if (text !== '') this.appendChild(new FakeText(text, this.ownerDocument))
  }
  setAttribute(name, value) {
    const next = String(value)
    const oldValue = this.attributes.has(name) ? this.attributes.get(name) : null
    if (oldValue === next) return
    this.attributes.set(name, next)
    this.ownerDocument._recordMutation({
      type: 'attributes',
      target: this,
      addedNodes: [],
      removedNodes: [],
      attributeName: name,
      oldValue,
    })
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null
  }
  hasAttribute(name) {
    return this.attributes.has(name)
  }
  removeAttribute(name) {
    if (!this.attributes.has(name)) return
    const oldValue = this.attributes.get(name)
    this.attributes.delete(name)
    this.ownerDocument._recordMutation({
      type: 'attributes',
      target: this,
      addedNodes: [],
      removedNodes: [],
      attributeName: name,
      oldValue,
    })
  }
  appendChild(child) {
    return this.insertBefore(child, null)
  }
  insertBefore(child, reference) {
    if (child.parentNode !== null) child.parentNode.removeChild(child)
    const index = reference === null || reference === undefined
      ? this.childNodes.length
      : this.childNodes.indexOf(reference)
    if (index < 0) throw new Error('reference node is not a child')
    child.parentNode = this
    this.childNodes.splice(index, 0, child)
    this.ownerDocument._recordMutation({
      type: 'childList',
      target: this,
      addedNodes: [child],
      removedNodes: [],
      attributeName: null,
      oldValue: null,
    })
    return child
  }
  removeChild(child) {
    const index = this.childNodes.indexOf(child)
    if (index < 0) return child
    this.childNodes.splice(index, 1)
    child.parentNode = null
    this.ownerDocument._recordMutation({
      type: 'childList',
      target: this,
      addedNodes: [],
      removedNodes: [child],
      attributeName: null,
      oldValue: null,
    })
    return child
  }
  remove() {
    if (this.parentNode !== null) this.parentNode.removeChild(this)
  }
  contains(node) {
    let cur = node
    while (cur !== null) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }
  querySelectorAll(selector) {
    this.ownerDocument.stats.elementQueries += 1
    const out = []
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }
  closest(selector) {
    let cur = this
    while (cur !== null) {
      if (cur.nodeType === 1 && matchesSelector(cur, selector)) return cur
      cur = cur.parentElement
    }
    return null
  }
  animate(keyframes, options = {}) {
    const animation = new FakeAnimation(this, keyframes, options)
    this.animations.push(animation)
    this.ownerDocument.animationCalls.push({ target: this, keyframes, options, animation })
    return animation
  }
  getAnimations() {
    const out = []
    const collect = (node) => {
      for (const animation of node.animations) {
        if (animation.playState !== 'idle') out.push(animation)
      }
      for (const child of node.children) collect(child)
    }
    collect(this)
    return out
  }
}

class FakeDocument {
  constructor() {
    this.stats = { documentQueries: 0, elementQueries: 0 }
    this.animationCalls = []
    this.observers = []
    this.documentElement = new FakeElement('html', this)
    this.head = new FakeElement('head', this)
    this.body = new FakeElement('body', this)
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
  }
  createElement(tag) {
    return new FakeElement(tag, this)
  }
  createElementNS(_ns, tag) {
    return new FakeElement(tag, this)
  }
  createTextNode(value) {
    return new FakeText(value, this)
  }
  getElementById(id) {
    let found = null
    const walk = (node) => {
      for (const child of node.children) {
        if (found !== null) return
        if (child.getAttribute('id') === id) {
          found = child
          return
        }
        walk(child)
      }
    }
    walk(this.documentElement)
    return found
  }
  querySelectorAll(selector) {
    this.stats.documentQueries += 1
    return this.documentElement.querySelectorAll(selector)
  }
  querySelector(selector) {
    if (selector === '#root') return this.getElementById('root')
    return this.querySelectorAll(selector)[0] ?? null
  }
  _recordMutation(record) {
    for (const observer of this.observers) observer._enqueueIfMatches(record)
  }
}

function setupEnvironment(t) {
  const doc = new FakeDocument()
  doc.documentElement.setAttribute('lang', 'zh-CN')
  const winListeners = new Map()
  const windowObj = {
    addEventListener(event, fn) {
      winListeners.set(event, fn)
    },
    removeEventListener(event) {
      winListeners.delete(event)
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.targets = []
      this.queue = []
      this.scheduled = false
      this.callbackCount = 0
      this.recordsDelivered = 0
      doc.observers.push(this)
    }
    get observed() {
      return this.targets.length > 0
    }
    get targetNodes() {
      return this.targets.map((entry) => entry.target)
    }
    get options() {
      return this.targets.map((entry) => entry.options)
    }
    observe(target, options = {}) {
      const existing = this.targets.find((entry) => entry.target === target)
      if (existing !== undefined) existing.options = options
      else this.targets.push({ target, options })
    }
    takeRecords() {
      const records = this.queue
      this.queue = []
      return records
    }
    disconnect() {
      this.targets = []
      this.queue = []
    }
    _containsOrEqual(target, node) {
      let cur = node
      while (cur !== null && cur !== undefined) {
        if (cur === target) return true
        cur = cur.parentNode
      }
      return false
    }
    _matches(record) {
      for (const { target, options } of this.targets) {
        if (!this._containsOrEqual(target, record.target)) continue
        if (record.type === 'childList') {
          if (options.childList !== true) continue
          if (record.target !== target && options.subtree !== true) continue
          return true
        }
        if (record.type === 'attributes') {
          if (options.attributes !== true) continue
          if (record.target !== target && options.subtree !== true) continue
          if (Array.isArray(options.attributeFilter) && !options.attributeFilter.includes(record.attributeName)) continue
          return true
        }
        if (record.type === 'characterData') {
          if (options.characterData !== true) continue
          if (record.target !== target && options.subtree !== true) continue
          return true
        }
      }
      return false
    }
    _enqueueIfMatches(record) {
      if (!this._matches(record)) return
      this.queue.push(record)
      if (this.scheduled) return
      this.scheduled = true
      queueMicrotask(() => {
        this.scheduled = false
        if (this.queue.length === 0) return
        const records = this.queue
        this.queue = []
        this.callbackCount += 1
        this.recordsDelivered += records.length
        this.callback(records, this)
      })
    }
  }
  const cleanup = createCleanupStack(t)
  cleanup.add(patchGlobals({
    document: doc,
    window: windowObj,
    MutationObserver: FakeMutationObserver,
  }))
  return {
    doc,
    winListeners,
    cleanup,
    activeObservers: () => doc.observers.filter((observer) => observer.observed),
  }
}

function makeList(getSnapshot) {
  const listeners = new Set()
  return {
    getSnapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    fire() {
      for (const listener of [...listeners]) listener()
    },
    listenerCount() {
      return listeners.size
    },
  }
}

function makeStatusStore(initialView) {
  let view = initialView
  const listeners = new Set()
  const store = {
    subscribeCount: 0,
    unsubscribeCount: 0,
    getSnapshot: () => ({ ready: view !== undefined, view }),
    subscribe(listener) {
      store.subscribeCount += 1
      listeners.add(listener)
      return () => {
        store.unsubscribeCount += 1
        listeners.delete(listener)
      }
    },
    setView(nextView) {
      view = nextView
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
  return store
}

function makeCtx(services) {
  const cleanups = []
  return {
    cleanups,
    ctx: {
      get: (name) => services[name],
      effect: (fn) => {
        const stop = fn()
        if (typeof stop === 'function') cleanups.push(stop)
      },
    },
  }
}

function appendTextRow(parent, tag, attrs, text) {
  const el = new FakeElement(tag, parent.ownerDocument)
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value)
  const span = new FakeElement('span', parent.ownerDocument)
  span.appendChild(new FakeText(text, parent.ownerDocument))
  el.appendChild(span)
  parent.appendChild(el)
  return el
}

function makeSidebarFixture(doc) {
  const tree = doc.createElement('div')
  tree.setAttribute('role', 'tree')
  doc.body.appendChild(tree)

  const localSection = doc.createElement('div')
  tree.appendChild(localSection)
  const localRow = appendTextRow(localSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')

  const remoteSection1 = doc.createElement('div')
  tree.appendChild(remoteSection1)
  const offlineRow = appendTextRow(remoteSection1, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')
  const offlineSessionRow = appendTextRow(remoteSection1, 'div', {
    role: 'treeitem',
    'data-row-key': 'session:zr~a1b2c3d4~sess-1',
  }, 'Session one')

  const remoteSection2 = doc.createElement('div')
  tree.appendChild(remoteSection2)
  const onlineRow = appendTextRow(remoteSection2, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~b2c3d4e5~ws-2',
  }, 'Studio2 · Project B')
  const onlineSessionRow = appendTextRow(remoteSection2, 'div', {
    role: 'treeitem',
    'data-row-key': 'session:zr~b2c3d4e5~sess-2',
  }, 'Session two')

  const hiddenSection = doc.createElement('div')
  tree.appendChild(hiddenSection)
  const hiddenRow = appendTextRow(hiddenSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~b2c3d4e5~ws-hidden',
    [HIDDEN_WORKSPACE_ATTR]: '1',
  }, 'Studio2 · Hidden')

  const localSessionRow = appendTextRow(localSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'session:local-1',
  }, 'Local session')

  return {
    tree,
    localSection,
    localRow,
    remoteSection1,
    offlineRow,
    offlineSessionRow,
    remoteSection2,
    onlineRow,
    onlineSessionRow,
    hiddenSection,
    hiddenRow,
    localSessionRow,
  }
}

function makeView() {
  return {
    state: 'online',
    versionMismatch: false,
    serverName: 'MacStudio',
    closed: {},
    bridgedPlugins: [],
    servers: {
      a1b2c3d4: { state: 'offline', versionMismatch: false, serverName: 'MacStudio', bridgedPlugins: [] },
      b2c3d4e5: { state: 'online', versionMismatch: false, serverName: 'Studio2', bridgedPlugins: [] },
    },
    asOf: 0,
  }
}

function textSpanOf(row) {
  return row.children[0]
}

function desktopOptions(overrides = {}) {
  return {
    isDesktopShell: () => false,
    isDesktopViewport: () => true,
    subscribeViewport: () => () => {},
    ...overrides,
  }
}

function makeAnimationSidebarFixture(doc, { remoteCount = 1 } = {}) {
  const tree = doc.createElement('div')
  tree.setAttribute('role', 'tree')
  doc.body.appendChild(tree)
  const localSection = doc.createElement('div')
  tree.appendChild(localSection)
  const localRow = appendTextRow(localSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')
  const serverIds = ['a1b2c3d4', 'b2c3d4e5']
  const snapshotTitles = ['MacStudio · 项目A（离线）', 'Studio2 · Project B']
  const remoteSections = []
  const remoteRows = []
  for (let i = 0; i < remoteCount; i += 1) {
    const section = doc.createElement('div')
    tree.appendChild(section)
    const row = appendTextRow(section, 'div', {
      role: 'treeitem',
      'data-row-key': `workspace:zr~${serverIds[i]}~ws-${i + 1}`,
    }, snapshotTitles[i])
    remoteSections.push(section)
    remoteRows.push(row)
  }
  return { tree, localSection, localRow, remoteSections, remoteRows, snapshotTitles }
}

async function installAnimationSidebar(t, env, fixture, overrides = {}) {
  const wsList = makeList(() => ({
    items: fixture.remoteRows.map((row, index) => ({
      workspaceId: row.getAttribute('data-row-key').slice('workspace:'.length),
      title: fixture.snapshotTitles[index],
      sessionIds: [],
    })),
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(overrides),
  })
  await flush()
  return {
    wsList,
    sessList,
    statusStore,
    cleanups,
    header: env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0],
  }
}

function addLocalSessionRow(fixture, label) {
  appendTextRow(fixture.localSection, 'div', {
    role: 'treeitem',
    'data-row-key': `session:local-${label}`,
  }, `Local session ${label}`)
}

function headerAnimationCalls(env, header) {
  return env.doc.animationCalls.filter((call) => call.target === header)
}

test('desktop client role decorates remote workspace rows, header and session timestamps', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeSidebarFixture(env.doc)
  const now = 1_700_000_000_000

  let wsSnap = {
    items: [
      { workspaceId: 'local-1', title: 'Local · Workspace', sessionIds: [] },
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project B', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-hidden', title: 'Studio2 · Hidden', sessionIds: [] },
    ],
  }
  let sessSnap = {
    byId: {
      'zr~a1b2c3d4~sess-1': { updatedAt: now - 30_000 },
      'zr~b2c3d4e5~sess-2': { updatedAt: now - 12 * 60_000 },
      'local-1': { updatedAt: now - 5 * 60_000 },
    },
  }
  const wsList = makeList(() => wsSnap)
  const sessList = makeList(() => sessSnap)
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })

  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => now,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  // Native local row is untouched.
  assert.equal(textSpanOf(fixture.localRow).textContent, 'Local · Workspace')
  assert.equal(fixture.localRow.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(fixture.localSessionRow.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)

  // Remote workspace row title is cleaned, host pill never appends DSH.
  const offlineTitle = textSpanOf(fixture.offlineRow)
  assert.equal(offlineTitle.textContent, '项目A')
  assert.equal(offlineTitle.getAttribute(WS_TITLE_ATTR), '1')
  const offlineMeta = fixture.offlineRow.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
  assert.notEqual(offlineMeta, undefined)
  assert.equal(offlineMeta.getAttribute(WS_META_ATTR), '1')
  const offlineHost = offlineMeta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'host')
  const offlineStatus = offlineMeta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'status')
  assert.equal(offlineHost.textContent, 'MacStudio')
  assert.equal(offlineHost.textContent.includes('DSH'), false)
  assert.equal(offlineHost.children.length, 0, 'status indicator is not nested inside the host pill')
  assert.ok(offlineMeta.children.indexOf(offlineHost) < offlineMeta.children.indexOf(offlineStatus), 'status is to the right of the host pill')
  assert.equal(offlineStatus.getAttribute('role'), 'img')
  assert.equal(offlineStatus.getAttribute(WS_STATE_ATTR), 'offline')
  assert.equal(offlineStatus.getAttribute('title'), '离线')
  assert.equal(offlineStatus.getAttribute('aria-label'), '离线')
  assert.equal(offlineStatus.textContent, '', 'offline state shows no visible text label')
  assert.equal(offlineStatus.children.length, 1)
  const offlineDot = offlineStatus.children[0]
  assert.equal(offlineDot.getAttribute(WS_DECOR_ATTR), 'dot')
  assert.equal(offlineDot.getAttribute('aria-hidden'), 'true')
  assert.equal(fixture.offlineRow.getAttribute(WS_ROW_ATTR), '1')
  assert.equal(fixture.offlineRow.getAttribute(WS_STATE_ATTR), 'offline')

  const onlineTitle = textSpanOf(fixture.onlineRow)
  assert.equal(onlineTitle.textContent, 'Project B')
  const onlineMeta = fixture.onlineRow.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
  const onlineHost = onlineMeta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'host')
  const onlineStatus = onlineMeta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'status')
  assert.equal(onlineHost.textContent, 'Studio2')
  assert.equal(onlineStatus.getAttribute(WS_STATE_ATTR), 'online')
  assert.equal(onlineStatus.getAttribute('title'), '在线')
  assert.equal(onlineStatus.getAttribute('aria-label'), '在线')
  assert.equal(onlineStatus.textContent, '')
  assert.equal(onlineStatus.children.length, 1)
  assert.equal(onlineStatus.children[0].getAttribute(WS_DECOR_ATTR), 'dot')
  assert.equal(fixture.onlineRow.getAttribute(WS_STATE_ATTR), 'online')

  // Hidden remote row is decorated but excluded from the visible header count.
  assert.equal(fixture.hiddenRow.getAttribute(WS_STATE_ATTR), 'online')

  // Header sits directly above the first visible remote group.
  const headers = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)
  assert.equal(headers.length, 1)
  const header = headers[0]
  assert.equal(header.parentElement, fixture.tree)
  assert.equal(header.nextElementSibling, fixture.remoteSection1)
  assert.equal(header.getAttribute('role'), 'presentation')
  assert.match(header.textContent, /远程工作区/)
  assert.match(header.textContent, /1 \/ 2 在线/)

  // Remote session rows do not inject duplicate relative timestamps; DSH renders native timestamps.
  assert.equal(fixture.offlineSessionRow.querySelectorAll(`[${SESS_TIME_ATTR}]`).length, 0)
  assert.equal(fixture.onlineSessionRow.querySelectorAll(`[${SESS_TIME_ATTR}]`).length, 0)
  assert.equal(fixture.localSessionRow.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)

  // Stylesheet is present while remote rows exist.
  const styles = env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]')
  assert.equal(styles.length, 1)
  assert.equal(styles[0].textContent, REMOTE_WORKSPACE_SIDEBAR_CSS)

  // Live status update flips state, keeps the dot-only indicator and updates header count.
  const nextView = makeView()
  nextView.servers.a1b2c3d4 = { state: 'online', versionMismatch: false, serverName: 'MacStudio', bridgedPlugins: [] }
  statusStore.setView(nextView)
  await flush()
  assert.equal(fixture.offlineRow.getAttribute(WS_STATE_ATTR), 'online')
  const updatedStatus = fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}="status"]`)[0]
  assert.equal(updatedStatus.getAttribute(WS_STATE_ATTR), 'online')
  assert.equal(updatedStatus.getAttribute('title'), '在线')
  assert.equal(updatedStatus.getAttribute('aria-label'), '在线')
  assert.equal(updatedStatus.textContent, '')
  assert.equal(updatedStatus.children.length, 1)
  assert.equal(updatedStatus.children[0].getAttribute(WS_DECOR_ATTR), 'dot')
  assert.match(header.textContent, /2 \/ 2 在线/)

  // Live session snapshot update keeps session rows free of injected timestamps.
  sessSnap = {
    byId: {
      ...sessSnap.byId,
      'zr~b2c3d4e5~sess-2': { updatedAt: now - 3 * 86_400_000 },
    },
  }
  sessList.fire()
  await flush()
  assert.equal(fixture.onlineSessionRow.querySelectorAll(`[${SESS_TIME_ATTR}]`).length, 0)

  for (const stop of cleanups) stop()
})

test('remote workspace status indicators render only a dot for online, offline, unknown and revoked', async (t) => {
  const env = setupEnvironment(t)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  env.doc.body.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)
  const entries = [
    { state: 'online', host: 'MacStudio', tooltip: '在线', key: 'zr~a1b2c3d4~ws-online', title: 'MacStudio · 项目A' },
    { state: 'offline', host: 'RemoteB', tooltip: '离线', key: 'zr~c3d4e5f6~ws-offline', title: 'RemoteB · 项目B（离线）' },
    { state: 'unknown', host: 'RemoteD', tooltip: '未知', key: 'zr~b2c3d4e5~ws-unknown', title: 'RemoteD · 项目C' },
    { state: 'revoked', host: 'RemoteC', tooltip: '令牌已吊销', key: 'zr~d4e5f6a7~ws-revoked', title: 'RemoteC · 项目D（已撤销）' },
  ].map((entry) => ({
    ...entry,
    row: appendTextRow(section, 'div', {
      role: 'treeitem',
      'data-row-key': `workspace:${entry.key}`,
    }, entry.title),
  }))
  const wsList = makeList(() => ({
    items: entries.map((entry) => ({ workspaceId: entry.key, title: entry.title, sessionIds: [] })),
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore({
    state: 'online',
    versionMismatch: false,
    serverName: 'MacStudio',
    closed: {},
    bridgedPlugins: [],
    servers: {
      a1b2c3d4: { state: 'online', versionMismatch: false, serverName: 'MacStudio', bridgedPlugins: [] },
      c3d4e5f6: { state: 'offline', versionMismatch: false, serverName: 'RemoteB', bridgedPlugins: [] },
      d4e5f6a7: { state: 'revoked', versionMismatch: false, serverName: 'RemoteC', bridgedPlugins: [] },
    },
    asOf: 0,
  })
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  let onlineStatus = null
  for (const entry of entries) {
    assert.equal(entry.row.getAttribute(WS_ROW_ATTR), '1')
    assert.equal(entry.row.getAttribute(WS_STATE_ATTR), entry.state)
    const meta = entry.row.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
    assert.notEqual(meta, undefined)
    assert.equal(meta.getAttribute(WS_META_ATTR), '1')
    const host = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'host')
    const status = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'status')
    assert.ok(meta.children.indexOf(host) < meta.children.indexOf(status), `${entry.state} status stays right of the host pill`)
    assert.equal(host.textContent, entry.host)
    assert.equal(host.textContent.includes('DSH'), false)
    assert.equal(status.getAttribute('data-zr-ws-status'), '1')
    assert.equal(status.getAttribute('role'), 'img')
    assert.equal(status.getAttribute(WS_STATE_ATTR), entry.state)
    assert.equal(status.getAttribute('title'), entry.tooltip)
    assert.equal(status.getAttribute('aria-label'), entry.tooltip)
    assert.equal(status.textContent, '', `${entry.state} renders no visible text label`)
    assert.equal(status.children.length, 1, `${entry.state} renders only the dot`)
    assert.equal(status.children[0].getAttribute(WS_DECOR_ATTR), 'dot')
    assert.equal(status.children[0].getAttribute('aria-hidden'), 'true')
    if (entry.state === 'online') onlineStatus = status
  }

  // A legacy text-label node is removed on the next sync; only the dot remains.
  const legacyLabel = env.doc.createElement('span')
  legacyLabel.setAttribute(WS_DECOR_ATTR, 'status-label')
  legacyLabel.textContent = '在线'
  onlineStatus.appendChild(legacyLabel)
  wsList.fire()
  await flush()
  assert.equal(onlineStatus.children.length, 1)
  assert.equal(onlineStatus.children[0].getAttribute(WS_DECOR_ATTR), 'dot')
  assert.equal(onlineStatus.textContent, '')
})

test('React re-renders do not break titles or duplicate decorations', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeSidebarFixture(env.doc)
  const statusStore = makeStatusStore(makeView())
  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project B', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'peer',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  const titleSpan = textSpanOf(fixture.offlineRow)
  const titleText = titleSpan.firstChild
  assert.equal(titleText.nodeValue, '项目A')

  // React re-renders the same title prop (sets raw text back): observer cleans it again.
  titleText.nodeValue = 'MacStudio · 项目A（离线）'
  await flush()
  assert.equal(titleText.nodeValue, '项目A')
  assert.equal(fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}="meta"]`).length, 1)
  assert.equal(fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}="host"]`).length, 1)
  assert.equal(fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}="status"]`).length, 1)

  // React replaces the title span element: new text node is decorated, meta stays single.
  const nextSpan = env.doc.createElement('span')
  nextSpan.appendChild(new FakeText('MacStudio · 项目A（离线）', env.doc))
  fixture.offlineRow.insertBefore(nextSpan, titleSpan)
  fixture.offlineRow.removeChild(titleSpan)
  await flush()
  assert.equal(nextSpan.textContent, '项目A')
  assert.equal(fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}="meta"]`).length, 1)

  // React re-creates the row content: decor re-applies once, no duplicates.
  const meta = fixture.offlineRow.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
  fixture.offlineRow.removeChild(nextSpan)
  fixture.offlineRow.removeChild(meta)
  const freshSpan = env.doc.createElement('span')
  freshSpan.appendChild(new FakeText('MacStudio · 项目A（离线）', env.doc))
  fixture.offlineRow.insertBefore(freshSpan, null)
  await flush()
  assert.equal(freshSpan.textContent, '项目A')
  assert.equal(fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}="meta"]`).length, 1)

  for (const stop of cleanups) stop()
})

test('M27: desktop shell is active at any width; browser below 1024px (tablet drawer/phone) stays untouched', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeSidebarFixture(env.doc)
  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'local-1', title: 'Local · Workspace', sessionIds: [] },
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project B', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-hidden', title: 'Studio2 · Hidden', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({
    byId: {
      'zr~a1b2c3d4~sess-1': { updatedAt: 1_700_000_000_000 - 12 * 60_000 },
    },
  }))
  const statusStore = makeStatusStore(makeView())
  let role = 'host'
  let desktopShell = false
  let desktopViewport = false
  let viewportListener = null
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => role,
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    isDesktopShell: () => desktopShell,
    isDesktopViewport: () => desktopViewport,
    subscribeViewport: (listener) => {
      viewportListener = listener
      return () => { viewportListener = null }
    },
  })
  await flush()

  // Host role: no DOM writes, no style, no status subscription, no observer.
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
  assert.equal(env.doc.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(statusStore.subscribeCount, 0)
  assert.equal(env.activeObservers().length, 0)
  assert.equal(textSpanOf(fixture.offlineRow).textContent, 'MacStudio · 项目A（离线）')

  // Client role on a 768-1023px tablet drawer (below 1024, not desktop shell): stays off.
  role = 'client'
  desktopViewport = false
  env.winListeners.get(CLIENT_CONFIG_CHANGED_EVENT)?.()
  await flush()
  assert.equal(env.doc.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(statusStore.subscribeCount, 0)
  assert.equal(textSpanOf(fixture.offlineRow).textContent, 'MacStudio · 项目A（离线）')

  // Browser reaches the >=1024px desktop breakpoint: active.
  desktopViewport = true
  viewportListener?.()
  assert.equal(textSpanOf(fixture.offlineRow).textContent, '项目A')
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)
  assert.equal(statusStore.subscribeCount, 1)
  assert.equal(statusStore.listenerCount(), 1)
  const meta = fixture.offlineRow.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
  const host = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'host')
  const status = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'status')
  assert.equal(host.textContent, 'MacStudio')
  assert.equal(host.textContent.includes('DSH'), false)
  assert.ok(meta.children.indexOf(host) < meta.children.indexOf(status))

  // Shrinking into the tablet drawer range (e.g. 800px) deactivates and restores.
  desktopViewport = false
  viewportListener?.()
  assert.equal(textSpanOf(fixture.offlineRow).textContent, 'MacStudio · 项目A（离线）')
  assert.equal(env.doc.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
  assert.equal(statusStore.listenerCount(), 0)
  assert.equal(env.doc.querySelectorAll(`[${WS_ROW_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${WS_TITLE_ATTR}]`).length, 0)

  // Electron desktop shell at a narrow window (<768px): active regardless of media query.
  desktopShell = true
  desktopViewport = false
  viewportListener?.()
  assert.equal(textSpanOf(fixture.offlineRow).textContent, '项目A')
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)
  assert.equal(fixture.offlineSessionRow.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)

  // Unmount restores everything.
  for (const stop of cleanups) stop()
  assert.equal(textSpanOf(fixture.offlineRow).textContent, 'MacStudio · 项目A（离线）')
  assert.equal(env.doc.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${WS_ROW_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${WS_TITLE_ATTR}]`).length, 0)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
  assert.equal(statusStore.listenerCount(), 0)
  assert.equal(env.activeObservers().length, 0)
})

test('M27: default desktop shell marker activates narrow Electron windows without a media query', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeSidebarFixture(env.doc)
  const wsList = makeList(() => ({
    items: [{ workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A', sessionIds: [] }],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  env.cleanup.add(patchGlobals({ dshDesktop: {} }))
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    isDesktopViewport: () => false,
    subscribeViewport: () => () => {},
  })
  await flush()
  assert.equal(textSpanOf(fixture.offlineRow).textContent, '项目A')
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)
  for (const stop of cleanups) stop()
})

test('M28: multi-server status payload missing a server entry marks it unknown instead of inheriting server A', async (t) => {
  const env = setupEnvironment(t)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  env.doc.body.appendChild(tree)
  const sectionA = env.doc.createElement('div')
  tree.appendChild(sectionA)
  const rowA = appendTextRow(sectionA, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-a',
  }, 'ServerA · Workspace A')
  const sectionB = env.doc.createElement('div')
  tree.appendChild(sectionB)
  const rowB = appendTextRow(sectionB, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~b2c3d4e5~ws-b',
  }, 'ServerB · Workspace B')
  const rowBOffline = appendTextRow(sectionB, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~b2c3d4e5~ws-b-offline',
  }, 'ServerB · Workspace B2（离线）')

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-a', title: 'ServerA · Workspace A', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-b', title: 'ServerB · Workspace B', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-b-offline', title: 'ServerB · Workspace B2（离线）', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const view = {
    state: 'online',
    versionMismatch: false,
    serverName: 'ServerA',
    closed: {},
    bridgedPlugins: [],
    servers: {
      a1b2c3d4: { state: 'online', versionMismatch: false, serverName: 'ServerA', bridgedPlugins: [] },
    },
    asOf: 0,
  }
  const statusStore = makeStatusStore(view)
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  assert.equal(rowA.getAttribute(WS_STATE_ATTR), 'online')
  assert.equal(rowB.getAttribute(WS_STATE_ATTR), 'unknown')
  assert.equal(rowBOffline.getAttribute(WS_STATE_ATTR), 'offline')
  const rowBHost = rowB.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
    .children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'host')
  assert.equal(rowBHost.textContent, 'ServerB')
  assert.equal(rowBHost.textContent.includes('DSH'), false)
  const rowBStatus = rowB.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
    .children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'status')
  assert.equal(rowBStatus.getAttribute('title'), '未知')
  // Only server A counts as online; unknown and offline do not pollute the header.
  const header = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0]
  assert.match(header.textContent, /1 \/ 3 在线/)

  // A later payload that adds server B flips B online and updates the count.
  statusStore.setView({
    ...view,
    servers: {
      ...view.servers,
      b2c3d4e5: { state: 'online', versionMismatch: false, serverName: 'ServerB', bridgedPlugins: [] },
    },
  })
  await flush()
  assert.equal(rowB.getAttribute(WS_STATE_ATTR), 'online')
  // The live server-B entry is online, so its annotated-offline row also flips online.
  assert.match(header.textContent, /3 \/ 3 在线/)
})

test('M29: removing one whole remote subtree releases its title-restore reference while another remote row stays', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeSidebarFixture(env.doc)
  const stats = []
  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project B', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-hidden', title: 'Studio2 · Hidden', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    onSync: (entry) => stats.push(entry),
    ...desktopOptions(),
  })
  await flush()

  const removedTitleText = textSpanOf(fixture.offlineRow).firstChild
  assert.equal(stats[stats.length - 1].titleRestores, 3)
  assert.equal(removedTitleText.isConnected, true)

  // React unmounts the whole first remote group while the second remote row stays.
  fixture.tree.removeChild(fixture.remoteSection1)
  await flush()
  assert.equal(removedTitleText.isConnected, false)
  assert.equal(stats[stats.length - 1].titleRestores, 2, 'detached text node must be pruned from the restore map')
  assert.equal(stats[stats.length - 1].workspaceRows, 2)
  // The remaining remote row is still decorated and clean.
  assert.equal(textSpanOf(fixture.onlineRow).textContent, 'Project B')
  assert.equal(fixture.onlineRow.querySelectorAll(`[${WS_DECOR_ATTR}="meta"]`).length, 1)
})

test('M29: a remote row reused as a local row drops its pill/state/timestamp residue and is not clobbered', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeSidebarFixture(env.doc)
  const stats = []
  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project B', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-hidden', title: 'Studio2 · Hidden', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({
    byId: {
      'zr~a1b2c3d4~sess-1': { updatedAt: 1_700_000_000_000 - 12 * 60_000 },
      'zr~b2c3d4e5~sess-2': { updatedAt: 1_700_000_000_000 - 12 * 60_000 },
    },
  }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    onSync: (entry) => stats.push(entry),
    ...desktopOptions(),
  })
  await flush()

  assert.equal(stats[stats.length - 1].titleRestores, 3)
  assert.equal(fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}]`).length > 0, true)
  assert.equal(fixture.offlineSessionRow.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)

  // React reuses the first remote row and its session row for local entries
  // while the second remote row keeps the effect active.
  fixture.offlineRow.setAttribute('data-row-key', 'workspace:local-reused')
  textSpanOf(fixture.offlineRow).firstChild.nodeValue = 'Local reused workspace'
  fixture.offlineSessionRow.setAttribute('data-row-key', 'session:local-reused')
  textSpanOf(fixture.offlineSessionRow).firstChild.nodeValue = 'Local reused session'
  await flush()

  assert.equal(textSpanOf(fixture.offlineRow).textContent, 'Local reused workspace')
  assert.equal(fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(fixture.offlineRow.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(fixture.offlineRow.hasAttribute(WS_STATE_ATTR), false)
  assert.equal(textSpanOf(fixture.offlineRow).getAttribute(WS_TITLE_ATTR), null)
  assert.equal(fixture.offlineSessionRow.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)
  assert.equal(stats[stats.length - 1].titleRestores, 2)

  // The still-remote row keeps its decorations and the header count shrinks.
  assert.equal(textSpanOf(fixture.onlineRow).textContent, 'Project B')
  assert.equal(fixture.onlineRow.querySelectorAll(`[${WS_DECOR_ATTR}]`).length > 0, true)
  assert.equal(fixture.onlineSessionRow.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)
  const header = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0]
  assert.match(header.textContent, /1 \/ 1 在线/)
})

test('no remote rows is a strict no-op and decorations appear when remote rows arrive', async (t) => {
  const env = setupEnvironment(t)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  env.doc.body.appendChild(tree)
  const localSection = env.doc.createElement('div')
  tree.appendChild(localSection)
  const localRow = appendTextRow(localSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')
  appendTextRow(localSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'session:local-1',
  }, 'Local session')

  const wsList = makeList(() => ({ items: [{ workspaceId: 'local-1', title: 'Local · Workspace', sessionIds: [] }] }))
  const sessList = makeList(() => ({ byId: { 'local-1': { updatedAt: 1_700_000_000_000 } } }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
  assert.equal(env.doc.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)
  assert.equal(statusStore.subscribeCount, 0)
  assert.equal(localRow.hasAttribute(WS_ROW_ATTR), false)

  // A remote workspace row arrives: the effect picks it up through the observer.
  const remoteSection = env.doc.createElement('div')
  tree.appendChild(remoteSection)
  const remoteRow = appendTextRow(remoteSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~b2c3d4e5~ws-2',
  }, 'Studio2 · Project B')
  await flush()
  assert.equal(textSpanOf(remoteRow).textContent, 'Project B')
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 1)
  assert.equal(statusStore.subscribeCount, 1)

  // Removing the remote row cleans the header and stops the status subscription.
  tree.removeChild(remoteSection)
  await flush()
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
  assert.equal(statusStore.listenerCount(), 0)

  for (const stop of cleanups) stop()
})

test('M30: observer mounts on a minimal mount point then narrows to the sidebar tree; streaming text outside it is inert', async (t) => {
  const env = setupEnvironment(t)
  const root = env.doc.createElement('div')
  root.setAttribute('id', 'root')
  env.doc.body.appendChild(root)
  const chat = env.doc.createElement('div')
  chat.setAttribute('data-chat-flow', '1')
  root.appendChild(chat)
  const chatText = new FakeText('streaming...', env.doc)
  chat.appendChild(chatText)

  const wsList = makeList(() => ({
    items: [{ workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project B', sessionIds: [] }],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const stats = []
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    onSync: (entry) => stats.push(entry),
    ...desktopOptions(),
  })
  await flush()

  // Sidebar tree is not mounted yet: observer watches the minimal #root mount point only (childList).
  const mountObserver = env.activeObservers()[0]
  assert.equal(mountObserver.targetNodes.includes(root), true)
  assert.equal(mountObserver.options.some((opts) => opts.characterData === true || opts.attributes === true), false)
  const mountRootEntry = mountObserver.targets.find((entry) => entry.target === root)
  assert.equal(mountRootEntry.options.childList, true)
  assert.equal(mountRootEntry.options.subtree, true)
  const mountBodyEntry = mountObserver.targets.find((entry) => entry.target === env.doc.body)
  assert.deepEqual(mountBodyEntry.options, { childList: true })
  const docQueriesBefore = env.doc.stats.documentQueries

  // Store updates before the tree mounts short-circuit without global queries.
  wsList.fire()
  sessList.fire()
  await flush()
  assert.equal(stats[stats.length - 1].shortCircuited, true)
  assert.equal(env.doc.stats.documentQueries, docQueriesBefore)

  const syncsBefore = stats.length
  const callbacksBefore = mountObserver.callbackCount

  // Streaming text and local UI mutations under #root do not trigger syncs or global queries.
  for (let i = 0; i < 5; i += 1) chatText.nodeValue = `streaming ${i}`
  const chatLine = env.doc.createElement('div')
  chat.appendChild(chatLine)
  await flush()
  assert.equal(stats.length, syncsBefore)
  assert.equal(env.doc.stats.documentQueries, docQueriesBefore)
  assert.equal(mountObserver.callbackCount > callbacksBefore, true, 'mount observer sees mutations but filters them without syncing')

  // The sidebar tree mounts: observer switches to the tree (and its parent for removal).
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  root.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)
  const remoteRow = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~b2c3d4e5~ws-2',
  }, 'Studio2 · Project B')
  await flush()
  assert.equal(textSpanOf(remoteRow).textContent, 'Project B')
  const treeObserver = env.activeObservers()[0]
  assert.equal(treeObserver.targetNodes.includes(tree), true)
  assert.equal(treeObserver.targetNodes.includes(root), true, 'ancestors are observed for container replacement')
  for (const entry of treeObserver.targets) {
    if (entry.target === tree) continue
    assert.deepEqual(entry.options, { childList: true }, 'non-tree targets are direct childList only')
  }
  const treeOptions = treeObserver.options.find((opts) => opts.subtree === true)
  assert.equal(treeOptions.childList, true)
  assert.equal(treeOptions.characterData, true)
  assert.equal(treeOptions.attributes, true)
  assert.deepEqual(treeOptions.attributeFilter, ['data-row-key', HIDDEN_WORKSPACE_ATTR])

  // Streaming in the chat column no longer even reaches the observer.
  const syncsAfterMount = stats.length
  const callbacksAfterMount = treeObserver.callbackCount
  const docQueriesAfterMount = env.doc.stats.documentQueries
  for (let i = 0; i < 5; i += 1) chatText.nodeValue = `after mount ${i}`
  const chatLine2 = env.doc.createElement('div')
  chat.appendChild(chatLine2)
  await flush()
  assert.equal(treeObserver.callbackCount, callbacksAfterMount)
  assert.equal(stats.length, syncsAfterMount)
  assert.equal(env.doc.stats.documentQueries, docQueriesAfterMount)
})

test('M30: burst mutations coalesce into one sync and self-triggered writes do not echo', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeSidebarFixture(env.doc)
  const stats = []
  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project B', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-hidden', title: 'Studio2 · Hidden', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    onSync: (entry) => stats.push(entry),
    ...desktopOptions(),
  })
  await flush()

  const observer = env.activeObservers()[0]
  const titleText = textSpanOf(fixture.offlineRow).firstChild
  assert.equal(titleText.nodeValue, '项目A')

  // Self-trigger convergence: the initial sync's own writes were delivered to the
  // observer, yet caused no follow-up sync and no extra queries.
  const syncsAfterInit = stats.length
  const callbacksAfterInit = observer.callbackCount
  const queriesAfterInit = env.doc.stats.documentQueries + env.doc.stats.elementQueries
  assert.equal(syncsAfterInit, 1, 'initial sync only; self writes must not echo into another sync')
  assert.equal(observer.recordsDelivered > 0, true, 'observer delivered our own write records')
  await flush()
  assert.equal(observer.callbackCount, callbacksAfterInit)
  assert.equal(stats.length, syncsAfterInit)
  assert.equal(env.doc.stats.documentQueries + env.doc.stats.elementQueries, queriesAfterInit)

  // Burst: multiple raw title re-renders plus a store notification in the same task
  // coalesce into exactly one sync.
  const syncsBeforeBurst = stats.length
  const queriesBeforeBurst = env.doc.stats.documentQueries + env.doc.stats.elementQueries
  titleText.nodeValue = 'MacStudio · 项目A（离线）'
  titleText.nodeValue = 'MacStudio · 项目A'
  titleText.nodeValue = 'MacStudio · 项目A（离线）'
  wsList.fire()
  await flush()
  assert.equal(stats.length - syncsBeforeBurst, 1, 'burst mutations and store update coalesce into one sync')
  assert.equal(titleText.nodeValue, '项目A')
  assert.ok(env.doc.stats.documentQueries + env.doc.stats.elementQueries > queriesBeforeBurst)

  // After that sync, self writes again settle without an echo.
  const syncsAfterBurst = stats.length
  const queriesAfterBurst = env.doc.stats.documentQueries + env.doc.stats.elementQueries
  await flush()
  assert.equal(stats.length, syncsAfterBurst)
  assert.equal(env.doc.stats.documentQueries + env.doc.stats.elementQueries, queriesAfterBurst)
})

test('M30: with no remote workspaces and no residue, store updates short-circuit with zero extra queries', async (t) => {
  const env = setupEnvironment(t)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  env.doc.body.appendChild(tree)
  const localSection = env.doc.createElement('div')
  tree.appendChild(localSection)
  const localRow = appendTextRow(localSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')
  const localText = textSpanOf(localRow).firstChild

  const wsList = makeList(() => ({ items: [{ workspaceId: 'local-1', title: 'Local · Workspace', sessionIds: [] }] }))
  const sessList = makeList(() => ({ byId: { 'local-1': { updatedAt: 1_700_000_000_000 } } }))
  const statusStore = makeStatusStore(makeView())
  const stats = []
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    onSync: (entry) => stats.push(entry),
    ...desktopOptions(),
  })
  await flush()

  const syncsBefore = stats.length
  const docQueriesBefore = env.doc.stats.documentQueries
  const elementQueriesBefore = env.doc.stats.elementQueries

  // Store updates coalesce into one short-circuit sync; local-row churn schedules nothing.
  wsList.fire()
  sessList.fire()
  localText.nodeValue = 'Local changed'
  localRow.setAttribute('aria-expanded', 'true')
  await flush()
  assert.equal(stats.length, syncsBefore + 1, 'one coalesced short-circuit sync for the store updates')
  assert.equal(stats[stats.length - 1].shortCircuited, true)
  assert.equal(env.doc.stats.documentQueries, docQueriesBefore)
  assert.equal(env.doc.stats.elementQueries, elementQueriesBefore)

  // Another store notification short-circuits before querying anything.
  wsList.fire()
  await flush()
  assert.equal(stats.length, syncsBefore + 2)
  assert.equal(stats[stats.length - 1].shortCircuited, true)
  assert.equal(env.doc.stats.documentQueries, docQueriesBefore)
  assert.equal(env.doc.stats.elementQueries, elementQueriesBefore)
})

test('session rows never gain injected timestamps across periodic ticks or unmount', async (t) => {
  const env = setupEnvironment(t)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  env.doc.body.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)
  const workspaceRow = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~b2c3d4e5~ws-2',
  }, 'Studio2 · Project')
  const sessionRow = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'session:zr~b2c3d4e5~sess-2',
  }, 'Session two')
  let now = 1_700_000_000_000
  const updatedAt = now - 30_000
  const sessList = makeList(() => ({
    byId: { 'zr~b2c3d4e5~sess-2': { updatedAt } },
  }))
  const wsList = makeList(() => ({
    items: [{ workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project', sessionIds: [] }],
  }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => now,
    lang: () => 'zh',
    intervalMs: 5,
    ...desktopOptions(),
  })
  await flush()
  assert.equal(textSpanOf(workspaceRow).textContent, 'Project')
  assert.equal(sessionRow.querySelectorAll(`[${SESS_TIME_ATTR}]`).length, 0)

  now += 12 * 60_000
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(sessionRow.querySelectorAll(`[${SESS_TIME_ATTR}]`).length, 0)

  for (const stop of cleanups) stop()
  assert.equal(sessionRow.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)
})

test('header disappears when no visible remote workspace remains and returns when one is shown', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeSidebarFixture(env.doc)
  const statusStore = makeStatusStore(makeView())
  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project B', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-hidden', title: 'Studio2 · Hidden', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'peer',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'en',
    ...desktopOptions(),
  })
  await flush()
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)
  assert.match(env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0].textContent, /Remote workspaces/)
  assert.match(env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0].textContent, /1 \/ 2 online/)

  // Visibility effect stamps the two visible rows hidden: header is removed.
  fixture.offlineRow.setAttribute(HIDDEN_WORKSPACE_ATTR, '1')
  fixture.onlineRow.setAttribute(HIDDEN_WORKSPACE_ATTR, '1')
  await flush()
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)

  // One visible row returns: header reappears directly above that group.
  fixture.onlineRow.removeAttribute(HIDDEN_WORKSPACE_ATTR)
  await flush()
  const headers = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)
  assert.equal(headers.length, 1)
  assert.equal(headers[0].nextElementSibling, fixture.remoteSection2)
  assert.match(headers[0].textContent, /1 \/ 1 online/)
})

test('header mirrors the anchor row FLIP transform animation on local childList changes', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeAnimationSidebarFixture(env.doc, { remoteCount: 1 })
  const { cleanups, header } = await installAnimationSidebar(t, env, fixture)
  const anchorRow = fixture.remoteRows[0]
  const section = fixture.remoteSections[0]
  assert.equal(header.nextElementSibling, section)

  addLocalSessionRow(fixture, '1')
  const source = anchorRow.animate(
    [
      { transform: 'translate(0px, 48px)', opacity: 0.5, offset: 0, easing: 'ease-in' },
      { transform: 'translate(0px, 0px)', opacity: 1, offset: 1 },
    ],
    { duration: 200, easing: 'ease-out' },
  )
  source.startTime = 1234
  await Promise.resolve()
  assert.equal(headerAnimationCalls(env, header).length, 1)
  await flush()

  const calls = headerAnimationCalls(env, header)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].keyframes, [
    { transform: 'translate(0px, 48px)', offset: 0, easing: 'ease-in' },
    { transform: 'translate(0px, 0px)', offset: 1 },
  ])
  assert.equal(calls[0].keyframes.some((frame) => 'opacity' in frame), false)
  assert.deepEqual(calls[0].options, { duration: 200, easing: 'ease-out' })
  const headerAnim = calls[0].animation
  assert.equal(headerAnim.startTime, 1234)
  assert.equal(header.nextElementSibling, section)
  assert.equal(header.parentElement, fixture.tree)

  // Further local changes with the same source animation keep the existing header animation.
  addLocalSessionRow(fixture, '2')
  await flush()
  assert.equal(headerAnimationCalls(env, header).length, 1)
  assert.equal(headerAnim.cancelled, false)

  for (const stop of cleanups) stop()
})

test('header animation swaps with a new source and cancels when the source is canceled or gone', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeAnimationSidebarFixture(env.doc, { remoteCount: 1 })
  const { cleanups, header } = await installAnimationSidebar(t, env, fixture)
  const anchorRow = fixture.remoteRows[0]

  addLocalSessionRow(fixture, '1')
  const source1 = anchorRow.animate(
    [
      { transform: 'translate(0px, 20px)', opacity: 0.5 },
      { transform: 'translate(0px, 0px)', opacity: 1 },
    ],
    { duration: 200, easing: 'ease-out' },
  )
  await flush()
  const calls1 = headerAnimationCalls(env, header)
  assert.equal(calls1.length, 1)
  const headerAnim1 = calls1[0].animation
  assert.equal(source1.listenerCount(), 2)

  // Rapid second toggle: source1 finished and a fresh source drives the header animation.
  source1.playState = 'finished'
  const source2 = anchorRow.animate(
    [
      { transform: 'translate(0px, -30px)', opacity: 0.6 },
      { transform: 'translate(0px, 0px)', opacity: 1 },
    ],
    { duration: 160, easing: 'linear' },
  )
  addLocalSessionRow(fixture, '2')
  await flush()
  const calls2 = headerAnimationCalls(env, header)
  assert.equal(headerAnim1.cancelled, true)
  assert.equal(calls2.length, 2)
  const headerAnim2 = calls2[1].animation
  assert.deepEqual(calls2[1].keyframes, [
    { transform: 'translate(0px, -30px)' },
    { transform: 'translate(0px, 0px)' },
  ])
  assert.deepEqual(calls2[1].options, { duration: 160, easing: 'linear' })
  assert.equal(source1.listenerCount(), 0)
  assert.equal(headerAnim2.cancelled, false)

  // Source canceled by the host: the mirrored header animation cancels too and removes listeners.
  source2.cancel()
  assert.equal(headerAnim2.cancelled, true)
  assert.equal(source2.listenerCount(), 0)

  // Source disappears without a cancel event: the next local mutation cancels the stale header animation.
  const source3 = anchorRow.animate(
    [
      { transform: 'translate(0px, 12px)', opacity: 0.5 },
      { transform: 'translate(0px, 0px)', opacity: 1 },
    ],
    { duration: 200, easing: 'ease-out' },
  )
  addLocalSessionRow(fixture, '3')
  await flush()
  const calls3 = headerAnimationCalls(env, header)
  assert.equal(calls3.length, 3)
  const headerAnim3 = calls3[2].animation
  assert.equal(headerAnim3.cancelled, false)
  const source3Index = anchorRow.animations.indexOf(source3)
  assert.ok(source3Index >= 0)
  anchorRow.animations.splice(source3Index, 1)
  addLocalSessionRow(fixture, '4')
  await flush()
  assert.equal(headerAnim3.cancelled, true)
  assert.equal(headerAnimationCalls(env, header).length, 3)

  for (const stop of cleanups) stop()
})

test('header does not mirror the next remote row when the first visible row is removed', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeAnimationSidebarFixture(env.doc, { remoteCount: 2 })
  const { cleanups, header } = await installAnimationSidebar(t, env, fixture)
  const firstSection = fixture.remoteSections[0]
  const secondSection = fixture.remoteSections[1]
  const firstRow = fixture.remoteRows[0]
  const secondRow = fixture.remoteRows[1]
  assert.equal(header.nextElementSibling, firstSection)

  addLocalSessionRow(fixture, '1')
  const firstSource = firstRow.animate(
    [
      { transform: 'translate(0px, 24px)', opacity: 0.5 },
      { transform: 'translate(0px, 0px)', opacity: 1 },
    ],
    { duration: 200, easing: 'ease-out' },
  )
  await flush()
  const calls = headerAnimationCalls(env, header)
  assert.equal(calls.length, 1)
  const firstHeaderAnim = calls[0].animation
  assert.equal(firstHeaderAnim.cancelled, false)
  assert.equal(firstSource.listenerCount(), 2)

  fixture.tree.removeChild(firstSection)
  const secondSource = secondRow.animate(
    [
      { transform: 'translate(0px, -40px)', opacity: 0.5 },
      { transform: 'translate(0px, 0px)', opacity: 1 },
    ],
    { duration: 200, easing: 'ease-out' },
  )
  await flush()

  assert.equal(header.nextElementSibling, secondSection)
  assert.equal(header.parentElement, fixture.tree)
  assert.match(header.textContent, /1 \/ 1 在线/)
  assert.equal(firstHeaderAnim.cancelled, true)
  assert.equal(firstSource.listenerCount(), 0)
  assert.equal(headerAnimationCalls(env, header).length, 1)
  assert.equal(secondSource.cancelled, false)

  for (const stop of cleanups) stop()
})

test('header ignores a newly promoted anchor row glide until a fresh glide starts after the old one finishes', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeAnimationSidebarFixture(env.doc, { remoteCount: 2 })
  const { cleanups, header, sessList } = await installAnimationSidebar(t, env, fixture)
  const firstSection = fixture.remoteSections[0]
  const secondSection = fixture.remoteSections[1]
  const secondRow = fixture.remoteRows[1]
  assert.equal(header.nextElementSibling, firstSection)

  // Removing the first remote row promotes the second row as the new anchor.
  // AnimatedRows starts its 200ms FLIP glide on that row.
  fixture.tree.removeChild(firstSection)
  const leftoverSource = secondRow.animate(
    [
      { transform: 'translate(0px, -40px)', opacity: 0.5 },
      { transform: 'translate(0px, 0px)', opacity: 1 },
    ],
    { duration: 200, easing: 'ease-out' },
  )
  await flush()

  assert.equal(header.nextElementSibling, secondSection)
  assert.equal(header.parentElement, fixture.tree)
  assert.equal(headerAnimationCalls(env, header).length, 0, 'anchor change must not mirror the promoted row glide')
  assert.equal(leftoverSource.cancelled, false)

  // A session catalog update mid-flight re-runs syncDom with the same anchor
  // while the leftover glide is still running: the header must keep ignoring it.
  sessList.fire()
  await flush()
  assert.equal(headerAnimationCalls(env, header).length, 0)
  assert.equal(leftoverSource.cancelled, false)

  // Once the leftover glide finishes, a new local expand animation on the
  // anchor row is mirrored normally.
  leftoverSource.finish()
  addLocalSessionRow(fixture, 'fresh')
  const freshSource = secondRow.animate(
    [
      { transform: 'translate(0px, 24px)', opacity: 0.5 },
      { transform: 'translate(0px, 0px)', opacity: 1 },
    ],
    { duration: 200, easing: 'ease-out' },
  )
  await flush()

  const calls = headerAnimationCalls(env, header)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].keyframes, [
    { transform: 'translate(0px, 24px)' },
    { transform: 'translate(0px, 0px)' },
  ])
  assert.deepEqual(calls[0].options, { duration: 200, easing: 'ease-out' })
  assert.equal(freshSource.listenerCount(), 2)
  assert.equal(leftoverSource.listenerCount(), 0)

  for (const stop of cleanups) stop()
})

test('header ignores opacity-only and transform-less row animations', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeAnimationSidebarFixture(env.doc, { remoteCount: 1 })
  const { cleanups, header } = await installAnimationSidebar(t, env, fixture)
  const anchorRow = fixture.remoteRows[0]

  addLocalSessionRow(fixture, '1')
  anchorRow.animate(
    [
      { opacity: 0, offset: 0 },
      { opacity: 1, offset: 1 },
    ],
    { duration: 200, easing: 'ease-out' },
  )
  anchorRow.animate(
    [
      { transform: 'none' },
      { transform: '' },
    ],
    { duration: 200, easing: 'ease-out' },
  )
  await flush()

  assert.equal(headerAnimationCalls(env, header).length, 0)
  for (const stop of cleanups) stop()
})

test('cleanup paths cancel a running header animation', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeAnimationSidebarFixture(env.doc, { remoteCount: 1 })
  let viewportActive = true
  let viewportListener = null
  const { cleanups, header } = await installAnimationSidebar(t, env, fixture, {
    isDesktopViewport: () => viewportActive,
    subscribeViewport: (listener) => {
      viewportListener = listener
      return () => { viewportListener = null }
    },
  })
  const anchorRow = fixture.remoteRows[0]

  // Hiding the last visible remote row removes the header and cancels the animation.
  addLocalSessionRow(fixture, '1')
  const source1 = anchorRow.animate(
    [
      { transform: 'translate(0px, 24px)', opacity: 0.5 },
      { transform: 'translate(0px, 0px)', opacity: 1 },
    ],
    { duration: 200, easing: 'ease-out' },
  )
  await flush()
  const calls1 = headerAnimationCalls(env, header)
  assert.equal(calls1.length, 1)
  const anim1 = calls1[0].animation
  anchorRow.setAttribute(HIDDEN_WORKSPACE_ATTR, '1')
  await flush()
  assert.equal(anim1.cancelled, true)
  assert.equal(source1.listenerCount(), 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  source1.cancel()

  // Reveal it again, then deactivate the desktop viewport: cleanup cancels the animation.
  anchorRow.removeAttribute(HIDDEN_WORKSPACE_ATTR)
  await flush()
  const header2 = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0]
  assert.notEqual(header2, undefined)
  addLocalSessionRow(fixture, '2')
  const source2 = anchorRow.animate(
    [
      { transform: 'translate(0px, 18px)', opacity: 0.5 },
      { transform: 'translate(0px, 0px)', opacity: 1 },
    ],
    { duration: 200, easing: 'ease-out' },
  )
  await flush()
  const calls2 = headerAnimationCalls(env, header2)
  assert.equal(calls2.length, 1)
  const anim2 = calls2[0].animation
  assert.equal(anim2.cancelled, false)
  viewportActive = false
  viewportListener()
  assert.equal(anim2.cancelled, true)
  assert.equal(source2.listenerCount(), 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  source2.cancel()

  // Reactivate, start another mirrored animation, then dispose the effect: cleanup cancels it.
  viewportActive = true
  viewportListener()
  const header3 = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0]
  assert.notEqual(header3, undefined)
  addLocalSessionRow(fixture, '3')
  const source3 = anchorRow.animate(
    [
      { transform: 'translate(0px, 14px)', opacity: 0.5 },
      { transform: 'translate(0px, 0px)', opacity: 1 },
    ],
    { duration: 200, easing: 'ease-out' },
  )
  await flush()
  const calls3 = headerAnimationCalls(env, header3)
  assert.equal(calls3.length, 1)
  const anim3 = calls3[0].animation
  assert.equal(anim3.cancelled, false)
  for (const stop of cleanups) stop()
  assert.equal(anim3.cancelled, true)
  assert.equal(source3.listenerCount(), 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
})

test('M29: last remote row removed, reused off-tree as local, and reinserted leaves no residue', async (t) => {
  const env = setupEnvironment(t)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  env.doc.body.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)
  const workspaceRow = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')
  const sessionRow = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'session:zr~a1b2c3d4~sess-1',
  }, 'Session one')
  const wsList = makeList(() => ({
    items: [{ workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] }],
  }))
  const sessList = makeList(() => ({
    byId: { 'zr~a1b2c3d4~sess-1': { updatedAt: 1_700_000_000_000 - 30_000 } },
  }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  assert.equal(textSpanOf(workspaceRow).textContent, '项目A')
  assert.equal(workspaceRow.querySelectorAll(`[${WS_DECOR_ATTR}]`).length > 0, true)
  assert.equal(workspaceRow.getAttribute(WS_ROW_ATTR), '1')
  assert.equal(sessionRow.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 1)

  // Remove the last remote row's whole section: the detached subtree is cleaned in place.
  tree.removeChild(section)
  await flush()
  assert.equal(section.isConnected, false)
  assert.equal(workspaceRow.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(workspaceRow.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(workspaceRow.hasAttribute(WS_STATE_ATTR), false)
  assert.equal(textSpanOf(workspaceRow).getAttribute(WS_TITLE_ATTR), null)
  assert.equal(textSpanOf(workspaceRow).textContent, 'MacStudio · 项目A（离线）')
  assert.equal(sessionRow.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
  assert.equal(statusStore.listenerCount(), 0)

  // While detached, React reuses the same elements as local rows; a stale
  // decoration marker survives re-insertion and must still be swept.
  workspaceRow.setAttribute('data-row-key', 'workspace:local-reused')
  textSpanOf(workspaceRow).firstChild.nodeValue = 'Local reused workspace'
  sessionRow.setAttribute('data-row-key', 'session:local-reused')
  textSpanOf(sessionRow).firstChild.nodeValue = 'Local reused session'
  const staleMeta = env.doc.createElement('span')
  staleMeta.setAttribute('data-zr-ws-meta', '1')
  workspaceRow.appendChild(staleMeta)
  workspaceRow.setAttribute(WS_ROW_ATTR, '1')
  workspaceRow.setAttribute(WS_STATE_ATTR, 'offline')
  tree.appendChild(section)
  await flush()

  assert.equal(textSpanOf(workspaceRow).textContent, 'Local reused workspace')
  assert.equal(workspaceRow.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(workspaceRow.querySelectorAll(`[${WS_META_ATTR}]`).length, 0)
  assert.equal(workspaceRow.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(workspaceRow.hasAttribute(WS_STATE_ATTR), false)
  assert.equal(textSpanOf(workspaceRow).getAttribute(WS_TITLE_ATTR), null)
  assert.equal(sessionRow.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)
  assert.equal(sessionRow.querySelectorAll(`[${SESS_TIME_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
})

test('M30: wholesale sidebar container replacement recovers observer and decorations after store updates and a new remote row', async (t) => {
  const env = setupEnvironment(t)
  const root = env.doc.createElement('div')
  root.setAttribute('id', 'root')
  env.doc.body.appendChild(root)
  const container1 = env.doc.createElement('div')
  container1.setAttribute('data-slot', 'sidebar')
  root.appendChild(container1)
  const tree1 = env.doc.createElement('div')
  tree1.setAttribute('role', 'tree')
  container1.appendChild(tree1)
  const section1 = env.doc.createElement('div')
  tree1.appendChild(section1)
  const remoteRow1 = appendTextRow(section1, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')
  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
      { workspaceId: 'zr~a1b2c3d4~ws-2', title: 'MacStudio · 项目B', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const stats = []
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    onSync: (entry) => stats.push(entry),
    ...desktopOptions(),
  })
  await flush()
  assert.equal(textSpanOf(remoteRow1).textContent, '项目A')
  assert.equal(remoteRow1.querySelectorAll(`[${WS_DECOR_ATTR}]`).length > 0, true)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)

  // Replace the whole sidebar parent container in one shot: the old tree
  // disconnects with no mutation inside it; the ancestor observer catches it.
  root.removeChild(container1)
  await flush()
  assert.equal(tree1.isConnected, false)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
  assert.equal(statusStore.listenerCount(), 0)
  const mountObserver = env.activeObservers()[0]
  assert.equal(mountObserver.targetNodes.includes(root), true, 'fallback mount observer watches #root')
  const mountRootEntry = mountObserver.targets.find((entry) => entry.target === root)
  assert.equal(mountRootEntry.options.childList, true)
  assert.equal(mountRootEntry.options.subtree, true)

  // Store updates while the sidebar is gone short-circuit and keep the mount observer.
  const syncsBeforeStore = stats.length
  const docQueriesBeforeStore = env.doc.stats.documentQueries
  wsList.fire()
  sessList.fire()
  await flush()
  assert.equal(stats.length, syncsBeforeStore + 1)
  assert.equal(stats[stats.length - 1].shortCircuited, true)
  assert.equal(env.doc.stats.documentQueries, docQueriesBeforeStore)
  assert.equal(env.activeObservers()[0], mountObserver)

  // New sidebar container with a tree of local rows only mounts.
  const container2 = env.doc.createElement('div')
  container2.setAttribute('data-slot', 'sidebar')
  root.appendChild(container2)
  const tree2 = env.doc.createElement('div')
  tree2.setAttribute('role', 'tree')
  container2.appendChild(tree2)
  const localSection = env.doc.createElement('div')
  tree2.appendChild(localSection)
  const localRow = appendTextRow(localSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')
  await flush()
  const treeObserver = env.activeObservers()[0]
  assert.equal(treeObserver.targetNodes.includes(tree2), true)
  assert.equal(treeObserver.targetNodes.includes(container2), true)
  assert.equal(treeObserver.targetNodes.includes(root), true)
  assert.equal(treeObserver.targetNodes.includes(env.doc.body), true)
  const tree2Entry = treeObserver.targets.find((entry) => entry.target === tree2)
  assert.equal(tree2Entry.options.subtree, true)
  for (const entry of treeObserver.targets) {
    if (entry.target === tree2) continue
    assert.deepEqual(entry.options, { childList: true })
  }
  assert.equal(textSpanOf(localRow).textContent, 'Local · Workspace')

  // Store updates during the no-remote-rows period short-circuit with zero queries.
  const syncsBeforeLocal = stats.length
  const docQueriesBeforeLocal = env.doc.stats.documentQueries
  const elementQueriesBeforeLocal = env.doc.stats.elementQueries
  wsList.fire()
  sessList.fire()
  await flush()
  assert.equal(stats.length, syncsBeforeLocal + 1)
  assert.equal(stats[stats.length - 1].shortCircuited, true)
  assert.equal(env.doc.stats.documentQueries, docQueriesBeforeLocal)
  assert.equal(env.doc.stats.elementQueries, elementQueriesBeforeLocal)

  // A new remote row arrives in the new tree: decorations recover normally.
  const remoteSection2 = env.doc.createElement('div')
  tree2.appendChild(remoteSection2)
  const remoteRow2 = appendTextRow(remoteSection2, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-2',
  }, 'MacStudio · 项目B')
  await flush()
  assert.equal(textSpanOf(remoteRow2).textContent, '项目B')
  const meta = remoteRow2.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
  const host = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'host')
  const status = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'status')
  assert.equal(host.textContent, 'MacStudio')
  assert.equal(host.textContent.includes('DSH'), false)
  assert.ok(meta.children.indexOf(host) < meta.children.indexOf(status))
  const headers = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)
  assert.equal(headers.length, 1)
  assert.match(headers[0].textContent, /0 \/ 1 在线/)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 1)
  assert.equal(statusStore.listenerCount(), 1)
})

test('M30: simultaneous remote-row and sidebar-container removal with an unrelated tree recovers without touching it', async (t) => {
  const env = setupEnvironment(t)

  // Another [role="tree"] (a file tree) sits in its own panel outside #root.
  const filePanel = env.doc.createElement('div')
  env.doc.body.appendChild(filePanel)
  const fileTree = env.doc.createElement('div')
  fileTree.setAttribute('role', 'tree')
  filePanel.appendChild(fileTree)
  const fileSection = env.doc.createElement('div')
  fileTree.appendChild(fileSection)
  const fileRow = appendTextRow(fileSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'file:README.md',
  }, 'README.md')

  // Workspace sidebar with one local and one remote workspace row.
  const root = env.doc.createElement('div')
  root.setAttribute('id', 'root')
  env.doc.body.appendChild(root)
  const container1 = env.doc.createElement('div')
  container1.setAttribute('data-slot', 'sidebar')
  root.appendChild(container1)
  const tree1 = env.doc.createElement('div')
  tree1.setAttribute('role', 'tree')
  container1.appendChild(tree1)
  const localSection1 = env.doc.createElement('div')
  tree1.appendChild(localSection1)
  const localRow = appendTextRow(localSection1, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')
  const remoteSection1 = env.doc.createElement('div')
  tree1.appendChild(remoteSection1)
  const oldRemoteRow = appendTextRow(remoteSection1, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'local-1', title: 'Local · Workspace', sessionIds: [] },
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project B', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const stats = []
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    onSync: (entry) => stats.push(entry),
    ...desktopOptions(),
  })
  await flush()

  assert.equal(textSpanOf(oldRemoteRow).textContent, '项目A')
  assert.equal(oldRemoteRow.querySelectorAll(`[${WS_DECOR_ATTR}]`).length > 0, true)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)
  let observer = env.activeObservers()[0]
  assert.equal(observer.targetNodes.includes(tree1), true)
  assert.equal(observer.targetNodes.includes(fileTree), false)

  // In the same task React removes the remote row and the whole sidebar container.
  tree1.removeChild(remoteSection1)
  root.removeChild(container1)
  await flush()

  // The detached old row is cleaned even though its tree disconnected in the same batch.
  assert.equal(oldRemoteRow.isConnected, false)
  assert.equal(oldRemoteRow.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(oldRemoteRow.querySelectorAll(`[${WS_META_ATTR}]`).length, 0)
  assert.equal(oldRemoteRow.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(oldRemoteRow.hasAttribute(WS_STATE_ATTR), false)
  assert.equal(textSpanOf(oldRemoteRow).getAttribute(WS_TITLE_ATTR), null)
  assert.equal(textSpanOf(oldRemoteRow).textContent, 'MacStudio · 项目A（离线）')
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
  assert.equal(statusStore.listenerCount(), 0)

  // The observer waits on the stable mount point, never on the unrelated file tree.
  observer = env.activeObservers()[0]
  assert.equal(observer.targetNodes.includes(fileTree), false, 'must not bind to the unrelated file tree')
  assert.equal(observer.targetNodes.includes(filePanel), false)
  assert.equal(observer.targetNodes.includes(tree1), false)
  assert.equal(observer.targetNodes.includes(root), true, 'falls back to the #root mount point')
  const mountRootEntry = observer.targets.find((entry) => entry.target === root)
  assert.equal(mountRootEntry.options.childList, true)
  assert.equal(mountRootEntry.options.subtree, true)

  // The unrelated file tree stays inert and its own mutations do not disturb the mount observer.
  assert.equal(textSpanOf(fileRow).textContent, 'README.md')
  assert.equal(fileRow.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  const syncsBeforeFileMutation = stats.length
  const fileSection2 = env.doc.createElement('div')
  fileTree.appendChild(fileSection2)
  appendTextRow(fileSection2, 'div', {
    role: 'treeitem',
    'data-row-key': 'file:notes.md',
  }, 'notes.md')
  await flush()
  assert.equal(stats.length, syncsBeforeFileMutation)
  assert.equal(env.activeObservers()[0], observer)

  // New workspace sidebar mounts with the old row reused as a local row plus a new remote row.
  oldRemoteRow.setAttribute('data-row-key', 'workspace:local-reused')
  textSpanOf(oldRemoteRow).firstChild.nodeValue = 'Reused · Local'
  const container2 = env.doc.createElement('div')
  container2.setAttribute('data-slot', 'sidebar')
  root.appendChild(container2)
  const tree2 = env.doc.createElement('div')
  tree2.setAttribute('role', 'tree')
  container2.appendChild(tree2)
  const localSection2 = env.doc.createElement('div')
  tree2.appendChild(localSection2)
  localSection2.appendChild(oldRemoteRow)
  const remoteSection2 = env.doc.createElement('div')
  tree2.appendChild(remoteSection2)
  const newRemoteRow = appendTextRow(remoteSection2, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~b2c3d4e5~ws-2',
  }, 'Studio2 · Project B')
  await flush()

  // Reused local row keeps no remote decorations.
  assert.equal(oldRemoteRow.isConnected, true)
  assert.equal(textSpanOf(oldRemoteRow).textContent, 'Reused · Local')
  assert.equal(oldRemoteRow.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(oldRemoteRow.querySelectorAll(`[${WS_META_ATTR}]`).length, 0)
  assert.equal(oldRemoteRow.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(oldRemoteRow.hasAttribute(WS_STATE_ATTR), false)
  assert.equal(textSpanOf(oldRemoteRow).getAttribute(WS_TITLE_ATTR), null)
  assert.equal(localRow.isConnected, false)

  // New remote row gets the full decoration again.
  assert.equal(textSpanOf(newRemoteRow).textContent, 'Project B')
  assert.equal(newRemoteRow.getAttribute(WS_ROW_ATTR), '1')
  assert.equal(newRemoteRow.getAttribute(WS_STATE_ATTR), 'online')
  const meta = newRemoteRow.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
  assert.notEqual(meta, undefined)
  const host = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'host')
  const status = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'status')
  assert.equal(host.textContent, 'Studio2')
  assert.equal(host.textContent.includes('DSH'), false)
  assert.equal(status.getAttribute(WS_STATE_ATTR), 'online')
  assert.ok(meta.children.indexOf(host) < meta.children.indexOf(status))
  const headers = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)
  assert.equal(headers.length, 1)
  assert.match(headers[0].textContent, /1 \/ 1 在线/)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 1)
  assert.equal(statusStore.listenerCount(), 1)

  const treeObserver = env.activeObservers()[0]
  assert.equal(treeObserver.targetNodes.includes(tree2), true)
  assert.equal(treeObserver.targetNodes.includes(container2), true)
  assert.equal(treeObserver.targetNodes.includes(root), true)
  assert.equal(treeObserver.targetNodes.includes(fileTree), false)
})

test('M29: a pure local workspace tree before the remote sidebar tree does not capture the effect', async (t) => {
  const env = setupEnvironment(t)

  const localTree = env.doc.createElement('div')
  localTree.setAttribute('role', 'tree')
  env.doc.body.appendChild(localTree)
  const localSection = env.doc.createElement('div')
  localTree.appendChild(localSection)
  const localRow = appendTextRow(localSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')

  const remoteTree = env.doc.createElement('div')
  remoteTree.setAttribute('role', 'tree')
  env.doc.body.appendChild(remoteTree)
  const remoteSection = env.doc.createElement('div')
  remoteTree.appendChild(remoteSection)
  const remoteRow = appendTextRow(remoteSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'local-1', title: 'Local · Workspace', sessionIds: [] },
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  // The local workspace tree stays untouched while the second tree is selected.
  assert.equal(textSpanOf(localRow).textContent, 'Local · Workspace')
  assert.equal(localRow.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(localRow.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)

  assert.equal(textSpanOf(remoteRow).textContent, '项目A')
  assert.equal(remoteRow.getAttribute(WS_ROW_ATTR), '1')
  assert.equal(remoteRow.getAttribute(WS_STATE_ATTR), 'offline')
  const meta = remoteRow.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
  assert.notEqual(meta, undefined)
  const host = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'host')
  const status = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'status')
  assert.equal(host.textContent, 'MacStudio')
  assert.equal(status.getAttribute(WS_STATE_ATTR), 'offline')
  const header = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0]
  assert.match(header.textContent, /0 \/ 1 在线/)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 1)
  assert.equal(statusStore.subscribeCount, 1)
  assert.equal(statusStore.listenerCount(), 1)

  // The status subscription tracks the selected remote tree.
  const onlineView = makeView()
  onlineView.servers.a1b2c3d4 = { state: 'online', versionMismatch: false, serverName: 'MacStudio', bridgedPlugins: [] }
  statusStore.setView(onlineView)
  await flush()
  assert.equal(remoteRow.getAttribute(WS_STATE_ATTR), 'online')
  assert.match(env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0].textContent, /1 \/ 1 在线/)
  assert.equal(textSpanOf(localRow).textContent, 'Local · Workspace')

  // After the remote tree leaves, the local fallback stays quiet until a
  // remote sidebar tree mounts again later in document order.
  env.doc.body.removeChild(remoteTree)
  await flush()
  assert.equal(remoteRow.isConnected, false)
  assert.equal(remoteRow.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(statusStore.listenerCount(), 0)
  assert.equal(textSpanOf(localRow).textContent, 'Local · Workspace')

  env.doc.body.appendChild(remoteTree)
  await flush()
  assert.equal(textSpanOf(remoteRow).textContent, '项目A')
  assert.equal(remoteRow.getAttribute(WS_ROW_ATTR), '1')
  assert.equal(remoteRow.getAttribute(WS_STATE_ATTR), 'online')
  assert.match(env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0].textContent, /1 \/ 1 在线/)
  assert.equal(statusStore.subscribeCount, 2)
  assert.equal(statusStore.listenerCount(), 1)
  assert.equal(textSpanOf(localRow).textContent, 'Local · Workspace')
})

test('M30: empty tree staged mount with a local row reused as remote workspace is adopted and decorated', async (t) => {
  const env = setupEnvironment(t)
  const root = env.doc.createElement('div')
  root.setAttribute('id', 'root')
  env.doc.body.appendChild(root)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  root.appendChild(tree)

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  // Empty tree mounted first: nothing to decorate yet.
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(statusStore.subscribeCount, 0)

  // A local workspace row is inserted into the empty tree.
  const section = env.doc.createElement('div')
  tree.appendChild(section)
  const row = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')
  await flush()
  assert.equal(textSpanOf(row).textContent, 'Local · Workspace')
  assert.equal(row.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(env.doc.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(statusStore.subscribeCount, 0)

  // React reuses the row and rewrites its key to a remote workspace entry.
  row.setAttribute('data-row-key', 'workspace:zr~a1b2c3d4~ws-1')
  textSpanOf(row).firstChild.nodeValue = 'MacStudio · 项目A（离线）'
  await flush()

  assert.equal(textSpanOf(row).textContent, '项目A')
  assert.equal(row.getAttribute(WS_ROW_ATTR), '1')
  assert.equal(row.getAttribute(WS_STATE_ATTR), 'offline')
  const meta = row.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
  assert.notEqual(meta, undefined)
  const host = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'host')
  const status = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'status')
  assert.equal(host.textContent, 'MacStudio')
  assert.equal(status.getAttribute(WS_STATE_ATTR), 'offline')
  const headers = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)
  assert.equal(headers.length, 1)
  assert.match(headers[0].textContent, /0 \/ 1 在线/)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 1)
  assert.equal(statusStore.subscribeCount, 1)
  assert.equal(statusStore.listenerCount(), 1)
})

test('M29/M30: same-batch row key reuse moves remote ownership from tree A to tree B', async (t) => {
  const env = setupEnvironment(t)

  const treeA = env.doc.createElement('div')
  treeA.setAttribute('role', 'tree')
  env.doc.body.appendChild(treeA)
  const sectionA = env.doc.createElement('div')
  treeA.appendChild(sectionA)
  const rowA = appendTextRow(sectionA, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')

  const treeB = env.doc.createElement('div')
  treeB.setAttribute('role', 'tree')
  env.doc.body.appendChild(treeB)
  const sectionB = env.doc.createElement('div')
  treeB.appendChild(sectionB)
  const rowB = appendTextRow(sectionB, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'local-1', title: 'Local · Workspace', sessionIds: [] },
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project B', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  // Tree A owns the remote row and its decorations; tree B is a pure local tree.
  assert.equal(textSpanOf(rowA).textContent, '项目A')
  assert.equal(rowA.getAttribute(WS_ROW_ATTR), '1')
  assert.equal(textSpanOf(rowB).textContent, 'Local · Workspace')
  assert.equal(rowB.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(rowB.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)
  assert.equal(statusStore.subscribeCount, 1)
  assert.equal(statusStore.listenerCount(), 1)

  // One React commit reuses both rows: tree A's row becomes local, tree B's row becomes remote.
  rowA.setAttribute('data-row-key', 'workspace:local-reused')
  textSpanOf(rowA).firstChild.nodeValue = 'Local · Reused'
  rowB.setAttribute('data-row-key', 'workspace:zr~b2c3d4e5~ws-2')
  textSpanOf(rowB).firstChild.nodeValue = 'Studio2 · Project B'
  await flush()

  // Tree A's residue is completely cleared and the reused local row is not clobbered.
  assert.equal(textSpanOf(rowA).textContent, 'Local · Reused')
  assert.equal(rowA.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(rowA.querySelectorAll(`[${WS_META_ATTR}]`).length, 0)
  assert.equal(rowA.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(rowA.hasAttribute(WS_STATE_ATTR), false)
  assert.equal(textSpanOf(rowA).getAttribute(WS_TITLE_ATTR), null)

  // Tree B takes over with the full decoration set.
  assert.equal(textSpanOf(rowB).textContent, 'Project B')
  assert.equal(textSpanOf(rowB).getAttribute(WS_TITLE_ATTR), '1')
  assert.equal(rowB.getAttribute(WS_ROW_ATTR), '1')
  assert.equal(rowB.getAttribute(WS_STATE_ATTR), 'online')
  const meta = rowB.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
  assert.notEqual(meta, undefined)
  const host = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'host')
  const status = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'status')
  assert.equal(host.textContent, 'Studio2')
  assert.equal(host.textContent.includes('DSH'), false)
  assert.equal(status.getAttribute(WS_STATE_ATTR), 'online')
  assert.ok(meta.children.indexOf(host) < meta.children.indexOf(status))

  const headers = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)
  assert.equal(headers.length, 1)
  assert.equal(headers[0].parentElement, treeB)
  assert.equal(headers[0].nextElementSibling, sectionB)
  assert.match(headers[0].textContent, /1 \/ 1 在线/)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 1)

  // The status subscription stayed live across the handoff and drives later updates.
  assert.equal(statusStore.subscribeCount, 1)
  assert.equal(statusStore.listenerCount(), 1)
  const offlineView = makeView()
  offlineView.servers.b2c3d4e5 = { state: 'offline', versionMismatch: false, serverName: 'Studio2', bridgedPlugins: [] }
  statusStore.setView(offlineView)
  await flush()
  assert.equal(rowB.getAttribute(WS_STATE_ATTR), 'offline')
  assert.match(env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0].textContent, /0 \/ 1 在线/)

  // The observer follows tree B: a host re-render of its title is cleaned again.
  textSpanOf(rowB).firstChild.nodeValue = 'Studio2 · Project B'
  await flush()
  assert.equal(textSpanOf(rowB).textContent, 'Project B')
  assert.equal(textSpanOf(rowA).textContent, 'Local · Reused')
})

test('M29/M30: switching trees drains pending removal records before disconnecting the old observer', async (t) => {
  const env = setupEnvironment(t)

  const treeA = env.doc.createElement('div')
  treeA.setAttribute('role', 'tree')
  env.doc.body.appendChild(treeA)
  const sectionA = env.doc.createElement('div')
  treeA.appendChild(sectionA)
  const rowA = appendTextRow(sectionA, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')
  const sessionA = appendTextRow(sectionA, 'div', {
    role: 'treeitem',
    'data-row-key': 'session:zr~a1b2c3d4~sess-1',
  }, 'Remote session')

  const treeB = env.doc.createElement('div')
  treeB.setAttribute('role', 'tree')
  env.doc.body.appendChild(treeB)
  const sectionB = env.doc.createElement('div')
  treeB.appendChild(sectionB)
  const rowB = appendTextRow(sectionB, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'local-1', title: 'Local · Workspace', sessionIds: [] },
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project B', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({
    byId: {
      'zr~a1b2c3d4~sess-1': { updatedAt: 1_700_000_000_000 - 12 * 60_000 },
    },
  }))
  const statusStore = makeStatusStore(makeView())
  const stats = []
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    onSync: (entry) => stats.push(entry),
    ...desktopOptions(),
  })
  await flush()

  // Tree A owns the decorated remote workspace and session rows.
  assert.equal(textSpanOf(rowA).textContent, '项目A')
  assert.equal(rowA.getAttribute(WS_ROW_ATTR), '1')
  assert.equal(rowA.getAttribute(WS_STATE_ATTR), 'offline')
  assert.equal(rowA.querySelectorAll(`[${WS_DECOR_ATTR}]`).length > 0, true)
  assert.equal(sessionA.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)
  assert.equal(textSpanOf(rowB).textContent, 'Local · Workspace')
  assert.equal(rowB.hasAttribute(WS_ROW_ATTR), false)
  const observer = env.activeObservers()[0]
  assert.equal(observer.targetNodes.includes(treeA), true)

  // Codex R6 repro order: wsList.fire() queues syncDom ahead of the observer
  // callback microtask; the same task removes tree A's remote rows and turns
  // tree B's local row into a remote row. The removal records are still
  // pending in takeRecords() when syncDom switches the observer to tree B.
  wsList.fire()
  sectionA.removeChild(rowA)
  sectionA.removeChild(sessionA)
  rowB.setAttribute('data-row-key', 'workspace:zr~b2c3d4e5~ws-2')
  textSpanOf(rowB).firstChild.nodeValue = 'Studio2 · Project B'
  assert.ok(observer.queue.length >= 2, 'removal records are pending before the observer callback runs')
  await flush()

  // Disconnecting the old observer must not discard pending removals: both
  // detached rows are clean with their raw title restored.
  assert.equal(rowA.isConnected, false)
  assert.equal(rowA.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(rowA.querySelectorAll(`[${WS_META_ATTR}]`).length, 0)
  assert.equal(rowA.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(rowA.hasAttribute(WS_STATE_ATTR), false)
  assert.equal(textSpanOf(rowA).getAttribute(WS_TITLE_ATTR), null)
  assert.equal(textSpanOf(rowA).textContent, 'MacStudio · 项目A（离线）')
  assert.equal(sessionA.isConnected, false)
  assert.equal(sessionA.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)
  assert.equal(sessionA.querySelectorAll(`[${SESS_TIME_ATTR}]`).length, 0)

  // Tree B takes over with the full decoration set.
  assert.equal(observer.targetNodes.includes(treeB), true)
  assert.equal(observer.targetNodes.includes(treeA), false)
  assert.equal(textSpanOf(rowB).textContent, 'Project B')
  assert.equal(textSpanOf(rowB).getAttribute(WS_TITLE_ATTR), '1')
  assert.equal(rowB.getAttribute(WS_ROW_ATTR), '1')
  assert.equal(rowB.getAttribute(WS_STATE_ATTR), 'online')
  const meta = rowB.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
  assert.notEqual(meta, undefined)
  const host = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'host')
  const status = meta.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'status')
  assert.equal(host.textContent, 'Studio2')
  assert.equal(status.getAttribute(WS_STATE_ATTR), 'online')
  const headers = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)
  assert.equal(headers.length, 1)
  assert.equal(headers[0].parentElement, treeB)
  assert.match(headers[0].textContent, /1 \/ 1 在线/)
  assert.equal(statusStore.listenerCount(), 1)
  assert.equal(stats[stats.length - 1].shortCircuited, false)

  // Reuse tree A's old row as a local row and put it back: no residue remains.
  rowA.setAttribute('data-row-key', 'workspace:local-reused')
  textSpanOf(rowA).firstChild.nodeValue = 'Local · Reused'
  sectionA.appendChild(rowA)
  await flush()
  assert.equal(rowA.isConnected, true)
  assert.equal(textSpanOf(rowA).textContent, 'Local · Reused')
  assert.equal(rowA.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(rowA.querySelectorAll(`[${WS_META_ATTR}]`).length, 0)
  assert.equal(rowA.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(rowA.hasAttribute(WS_STATE_ATTR), false)
  assert.equal(textSpanOf(rowA).getAttribute(WS_TITLE_ATTR), null)

  // Tree B stays live and decorated after the handoff.
  const offlineView = makeView()
  offlineView.servers.b2c3d4e5 = { state: 'offline', versionMismatch: false, serverName: 'Studio2', bridgedPlugins: [] }
  statusStore.setView(offlineView)
  await flush()
  assert.equal(rowB.getAttribute(WS_STATE_ATTR), 'offline')
  assert.match(env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0].textContent, /0 \/ 1 在线/)
  assert.equal(textSpanOf(rowA).textContent, 'Local · Reused')
})

test('M29/M30: tracked detached rows are cleaned when an observer lacks takeRecords', async (t) => {
  const env = setupEnvironment(t)

  const treeA = env.doc.createElement('div')
  treeA.setAttribute('role', 'tree')
  env.doc.body.appendChild(treeA)
  const sectionA = env.doc.createElement('div')
  treeA.appendChild(sectionA)
  const rowA = appendTextRow(sectionA, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')

  const treeB = env.doc.createElement('div')
  treeB.setAttribute('role', 'tree')
  env.doc.body.appendChild(treeB)
  const sectionB = env.doc.createElement('div')
  treeB.appendChild(sectionB)
  const rowB = appendTextRow(sectionB, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'local-1', title: 'Local · Workspace', sessionIds: [] },
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project B', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  const observer = env.activeObservers()[0]
  observer.takeRecords = undefined
  wsList.fire()
  sectionA.removeChild(rowA)
  rowB.setAttribute('data-row-key', 'workspace:zr~b2c3d4e5~ws-2')
  textSpanOf(rowB).firstChild.nodeValue = 'Studio2 · Project B'
  await flush()

  assert.equal(rowA.isConnected, false)
  assert.equal(rowA.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(rowA.querySelectorAll(`[${WS_META_ATTR}]`).length, 0)
  assert.equal(rowA.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(rowA.hasAttribute(WS_STATE_ATTR), false)
  assert.equal(textSpanOf(rowA).getAttribute(WS_TITLE_ATTR), null)
  assert.equal(textSpanOf(rowA).textContent, 'MacStudio · 项目A（离线）')
  assert.equal(textSpanOf(rowB).textContent, 'Project B')
  assert.equal(rowB.getAttribute(WS_ROW_ATTR), '1')
  assert.equal(observer.targetNodes.includes(treeB), true)
})

test('M29/M30: removing the old sidebar tree with a pending row removal restores the detached row title', async (t) => {
  const env = setupEnvironment(t)

  const sidebar = env.doc.createElement('div')
  env.doc.body.appendChild(sidebar)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  sidebar.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)
  const remoteRow = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')
  appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'local-1', title: 'Local · Workspace', sessionIds: [] },
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  assert.equal(textSpanOf(remoteRow).textContent, '项目A')
  assert.equal(remoteRow.getAttribute(WS_ROW_ATTR), '1')
  assert.equal(textSpanOf(remoteRow).getAttribute(WS_TITLE_ATTR), '1')
  const observer = env.activeObservers()[0]
  assert.equal(observer.targetNodes.includes(tree), true)

  // Codex R7 #6 repro order: wsList.fire() queues syncDom ahead of the
  // observer callback microtask; the same task removes the remote row (its
  // removal record stays pending in takeRecords()) and then removes the whole
  // old sidebar tree container.
  wsList.fire()
  section.removeChild(remoteRow)
  sidebar.remove()
  assert.ok(observer.queue.length >= 2, 'row and tree removal records are pending')

  await flush()

  assert.equal(remoteRow.isConnected, false)
  assert.equal(remoteRow.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(remoteRow.querySelectorAll(`[${WS_META_ATTR}]`).length, 0)
  assert.equal(remoteRow.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(remoteRow.hasAttribute(WS_STATE_ATTR), false)
  assert.equal(textSpanOf(remoteRow).getAttribute(WS_TITLE_ATTR), null)
  assert.equal(textSpanOf(remoteRow).textContent, 'MacStudio · 项目A（离线）')
  assert.equal(tree.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(tree.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(sidebar.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(statusStore.listenerCount(), 0)
})

test('M29/M30: detaching a decorated tree restores tracked titles even without takeRecords', async (t) => {
  const env = setupEnvironment(t)

  const sidebar = env.doc.createElement('div')
  env.doc.body.appendChild(sidebar)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  sidebar.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)
  const remoteRow = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  assert.equal(textSpanOf(remoteRow).textContent, '项目A')
  const observer = env.activeObservers()[0]
  observer.takeRecords = undefined

  wsList.fire()
  section.removeChild(remoteRow)
  sidebar.remove()
  await flush()

  assert.equal(remoteRow.isConnected, false)
  assert.equal(remoteRow.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(remoteRow.hasAttribute(WS_ROW_ATTR), false)
  assert.equal(textSpanOf(remoteRow).getAttribute(WS_TITLE_ATTR), null)
  assert.equal(textSpanOf(remoteRow).textContent, 'MacStudio · 项目A（离线）')
  assert.equal(tree.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
})

test('M29/M30: a detached title span keeps its raw title and loses its marker with takeRecords', async (t) => {
  const env = setupEnvironment(t)

  const sidebar = env.doc.createElement('div')
  env.doc.body.appendChild(sidebar)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  sidebar.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)
  const remoteRow = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  const span = textSpanOf(remoteRow)
  assert.equal(span.textContent, '项目A')
  assert.equal(span.getAttribute(WS_TITLE_ATTR), '1')
  const observer = env.activeObservers()[0]
  assert.equal(typeof observer.takeRecords, 'function')

  wsList.fire()
  span.remove()
  section.removeChild(remoteRow)
  sidebar.remove()
  assert.ok(observer.queue.length >= 3, 'span, row and sidebar removal records are pending')
  await flush()

  assert.equal(span.isConnected, false)
  assert.equal(span.textContent, 'MacStudio · 项目A（离线）')
  assert.equal(span.getAttribute(WS_TITLE_ATTR), null)

  remoteRow.appendChild(span)
  section.appendChild(remoteRow)
  sidebar.appendChild(tree)
  env.doc.body.appendChild(sidebar)
  for (const stop of cleanups) stop()
  assert.equal(span.textContent, 'MacStudio · 项目A（离线）')
  assert.equal(span.getAttribute(WS_TITLE_ATTR), null)
})

test('M29/M30: a detached title span keeps its raw title and loses its marker without takeRecords', async (t) => {
  const env = setupEnvironment(t)

  const sidebar = env.doc.createElement('div')
  env.doc.body.appendChild(sidebar)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  sidebar.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)
  const remoteRow = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  const span = textSpanOf(remoteRow)
  assert.equal(span.textContent, '项目A')
  assert.equal(span.getAttribute(WS_TITLE_ATTR), '1')
  const observer = env.activeObservers()[0]
  observer.takeRecords = undefined

  wsList.fire()
  span.remove()
  section.removeChild(remoteRow)
  sidebar.remove()
  await flush()

  assert.equal(span.isConnected, false)
  assert.equal(span.textContent, 'MacStudio · 项目A（离线）')
  assert.equal(span.getAttribute(WS_TITLE_ATTR), null)

  remoteRow.appendChild(span)
  section.appendChild(remoteRow)
  sidebar.appendChild(tree)
  env.doc.body.appendChild(sidebar)
  for (const stop of cleanups) stop()
  assert.equal(span.textContent, 'MacStudio · 项目A（离线）')
  assert.equal(span.getAttribute(WS_TITLE_ATTR), null)
})

test('M29/M30: detached cleanup preserves host-modified title text and strips its marker', async (t) => {
  const env = setupEnvironment(t)

  const sidebar = env.doc.createElement('div')
  env.doc.body.appendChild(sidebar)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  sidebar.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)
  const remoteRow = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  const span = textSpanOf(remoteRow)
  assert.equal(span.textContent, '项目A')
  assert.equal(span.getAttribute(WS_TITLE_ATTR), '1')

  wsList.fire()
  span.firstChild.nodeValue = '宿主自定义标题'
  span.remove()
  section.removeChild(remoteRow)
  sidebar.remove()
  await flush()

  assert.equal(span.isConnected, false)
  assert.equal(span.textContent, '宿主自定义标题')
  assert.equal(span.getAttribute(WS_TITLE_ATTR), null)
})

test('M29/M30: removing one title span without takeRecords restores it while another remote row stays mounted', async (t) => {
  const env = setupEnvironment(t)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  env.doc.body.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)
  const rowA = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')
  const rowB = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~b2c3d4e5~ws-2',
  }, 'Studio2 · Project B')

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
      { workspaceId: 'zr~b2c3d4e5~ws-2', title: 'Studio2 · Project B', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  const spanA = textSpanOf(rowA)
  const spanB = textSpanOf(rowB)
  assert.equal(spanA.textContent, '项目A')
  assert.equal(spanA.getAttribute(WS_TITLE_ATTR), '1')
  assert.equal(spanB.textContent, 'Project B')
  assert.equal(spanB.getAttribute(WS_TITLE_ATTR), '1')
  const observer = env.activeObservers()[0]
  observer.takeRecords = undefined

  wsList.fire()
  spanA.remove()
  await flush()

  assert.equal(spanA.isConnected, false)
  assert.equal(spanA.textContent, 'MacStudio · 项目A（离线）')
  assert.equal(spanA.getAttribute(WS_TITLE_ATTR), null)
  assert.equal(rowB.isConnected, true)
  assert.equal(spanB.textContent, 'Project B')
  assert.equal(spanB.getAttribute(WS_TITLE_ATTR), '1')
})

test('M29/M30 F09: host-rewritten title keeps its text and loses its marker without takeRecords', async (t) => {
  const env = setupEnvironment(t)

  const sidebar = env.doc.createElement('div')
  env.doc.body.appendChild(sidebar)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  sidebar.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)
  const remoteRow = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')

  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  const span = textSpanOf(remoteRow)
  assert.equal(span.textContent, '项目A')
  assert.equal(span.getAttribute(WS_TITLE_ATTR), '1')
  const observer = env.activeObservers()[0]
  observer.takeRecords = undefined

  wsList.fire()
  span.textContent = '宿主自定义标题'
  span.remove()
  section.removeChild(remoteRow)
  sidebar.remove()
  await flush()

  assert.equal(span.isConnected, false)
  assert.equal(span.textContent, '宿主自定义标题')
  assert.equal(span.getAttribute(WS_TITLE_ATTR), null)

  remoteRow.appendChild(span)
  section.appendChild(remoteRow)
  sidebar.appendChild(tree)
  env.doc.body.appendChild(sidebar)
  for (const stop of cleanups) stop()
  assert.equal(span.textContent, '宿主自定义标题')
  assert.equal(span.getAttribute(WS_TITLE_ATTR), null)
})

test('M29/M30 F09: a clean title host with no titleRestores entry still loses its marker without takeRecords', async (t) => {
  const env = setupEnvironment(t)

  const sidebar = env.doc.createElement('div')
  env.doc.body.appendChild(sidebar)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  sidebar.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)
  const remoteRow = appendTextRow(section, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, '项目A')

  const stats = []
  const wsList = makeList(() => ({
    items: [
      { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'MacStudio · 项目A（离线）', sessionIds: [] },
    ],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    onSync: (syncStats) => stats.push(syncStats),
    ...desktopOptions(),
  })
  await flush()

  const span = textSpanOf(remoteRow)
  assert.equal(span.textContent, '项目A')
  assert.equal(span.getAttribute(WS_TITLE_ATTR), '1')
  assert.equal(stats.length > 0, true)
  assert.equal(stats[stats.length - 1].titleRestores, 0)
  const observer = env.activeObservers()[0]
  observer.takeRecords = undefined

  wsList.fire()
  span.remove()
  section.removeChild(remoteRow)
  sidebar.remove()
  await flush()

  assert.equal(span.isConnected, false)
  assert.equal(span.getAttribute(WS_TITLE_ATTR), null)
})

test('meta pill + status dot mount directly after the title slot and keep native row actions on the far right', async (t) => {
  const env = setupEnvironment(t)

  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  env.doc.body.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)

  const row = env.doc.createElement('div')
  row.setAttribute('role', 'treeitem')
  row.setAttribute('data-row-key', 'workspace:zr~a1b2c3d4~ws-1')
  const folder = env.doc.createElement('span')
  const chevron = env.doc.createElement('span')
  const titleSlot = env.doc.createElement('span')
  const titleSpan = env.doc.createElement('span')
  titleSpan.appendChild(new FakeText('mac-mini · 零星杂活', env.doc))
  titleSlot.appendChild(titleSpan)
  const actions = env.doc.createElement('span')
  const menuBtn = env.doc.createElement('button')
  menuBtn.setAttribute('data-context-menu-trigger', '')
  const newChatBtn = env.doc.createElement('button')
  actions.appendChild(menuBtn)
  actions.appendChild(newChatBtn)
  row.appendChild(folder)
  row.appendChild(chevron)
  row.appendChild(titleSlot)
  row.appendChild(actions)
  section.appendChild(row)

  const wsList = makeList(() => ({
    items: [{ workspaceId: 'zr~a1b2c3d4~ws-1', title: 'mac-mini · 零星杂活', sessionIds: [] }],
  }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView({
    servers: {
      a1b2c3d4: { state: 'online', versionMismatch: false, serverName: 'mac-mini', bridgedPlugins: [] },
    },
  }))
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })

  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  const meta = row.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
  assert.notEqual(meta, undefined)
  assert.equal(titleSpan.textContent, '零星杂活')
  assert.equal(titleSpan.getAttribute(WS_TITLE_ATTR), '1')
  assert.equal(titleSlot.getAttribute(WS_TITLE_SLOT_ATTR), '1')
  assert.deepEqual(row.children, [folder, chevron, titleSlot, meta, actions])

  // If host re-renders or moves meta after actions, next sync restores it right after titleSlot.
  row.appendChild(meta)
  wsList.fire()
  await flush()
  assert.deepEqual(row.children, [folder, chevron, titleSlot, meta, actions])

  // Cleanup strips title-slot marker cleanly alongside title marker and meta node.
  for (const stop of cleanups) stop()
  cleanups.length = 0
  assert.equal(titleSlot.getAttribute(WS_TITLE_SLOT_ATTR), null)
  assert.equal(titleSpan.getAttribute(WS_TITLE_ATTR), null)
  assert.deepEqual(row.children, [folder, chevron, titleSlot, actions])
})

test('fallback meta placement still stays before trailing native action buttons when title node is missing', async (t) => {
  const env = setupEnvironment(t)

  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  env.doc.body.appendChild(tree)
  const section = env.doc.createElement('div')
  tree.appendChild(section)

  const row = env.doc.createElement('div')
  row.setAttribute('role', 'treeitem')
  row.setAttribute('data-row-key', 'workspace:zr~a1b2c3d4~ws-2')
  const collapseBtn = env.doc.createElement('button')
  const labelWrap = env.doc.createElement('span')
  const actions = env.doc.createElement('span')
  const newChatBtn = env.doc.createElement('button')
  actions.appendChild(newChatBtn)
  row.appendChild(collapseBtn)
  row.appendChild(labelWrap)
  row.appendChild(actions)
  section.appendChild(row)

  const wsList = makeList(() => ({ items: [] }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView({
    servers: {
      a1b2c3d4: { state: 'online', versionMismatch: false, serverName: 'mac-mini', bridgedPlugins: [] },
    },
  }))
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })

  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  const meta = row.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
  assert.notEqual(meta, undefined)
  assert.deepEqual(row.children, [collapseBtn, labelWrap, meta, actions])
})

// ---------------------------------------------------------------------------
// Collapse toggle, persistence, local divider & first-header rules
// ---------------------------------------------------------------------------

function makeFakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
  }
}

test('formatLocalWorkspaceHeader and collapsed-section storage helpers handle normal and hostile storage', () => {
  assert.deepEqual(formatLocalWorkspaceHeader('zh'), { title: '本地工作区' })
  assert.deepEqual(formatLocalWorkspaceHeader('en'), { title: 'Local workspaces' })
  assert.equal('count' in formatLocalWorkspaceHeader('zh'), false)

  const store = makeFakeStorage()
  assert.equal(readRemoteSectionCollapsed(undefined), false)
  assert.equal(readRemoteSectionCollapsed(store), false)
  writeRemoteSectionCollapsed(store, true)
  assert.equal(store.map.get(REMOTE_WS_SECTION_COLLAPSED_KEY), '1')
  assert.equal(readRemoteSectionCollapsed(store), true)
  writeRemoteSectionCollapsed(store, false)
  assert.equal(store.map.has(REMOTE_WS_SECTION_COLLAPSED_KEY), false)
  assert.equal(readRemoteSectionCollapsed(store), false)

  // Corrupt values default to expanded.
  store.map.set(REMOTE_WS_SECTION_COLLAPSED_KEY, 'yes')
  assert.equal(readRemoteSectionCollapsed(store), false)

  // Storage without removeItem falls back to '0'.
  const minimal = new Map([[REMOTE_WS_SECTION_COLLAPSED_KEY, '1']])
  const noRemoveStorage = {
    getItem: (key) => minimal.get(key) ?? null,
    setItem: (key, value) => { minimal.set(key, value) },
  }
  writeRemoteSectionCollapsed(noRemoveStorage, false)
  assert.equal(minimal.get(REMOTE_WS_SECTION_COLLAPSED_KEY), '0')
  assert.equal(readRemoteSectionCollapsed(noRemoveStorage), false)

  // Throwing storage never propagates.
  const hostile = {
    getItem() { throw new Error('blocked') },
    setItem() { throw new Error('quota') },
    removeItem() { throw new Error('blocked') },
  }
  assert.equal(readRemoteSectionCollapsed(hostile), false)
  assert.doesNotThrow(() => writeRemoteSectionCollapsed(hostile, true))
  assert.doesNotThrow(() => writeRemoteSectionCollapsed(hostile, false))
})

function makeRemoteFirstSidebarFixture(doc) {
  const tree = doc.createElement('div')
  tree.setAttribute('role', 'tree')
  doc.body.appendChild(tree)

  const remoteSection1 = doc.createElement('div')
  tree.appendChild(remoteSection1)
  const offlineRow = appendTextRow(remoteSection1, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A（离线）')

  const remoteSection2 = doc.createElement('div')
  tree.appendChild(remoteSection2)
  const onlineRow = appendTextRow(remoteSection2, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~b2c3d4e5~ws-2',
  }, 'Studio2 · Project B')

  const hiddenSection = doc.createElement('div')
  tree.appendChild(hiddenSection)
  const hiddenRow = appendTextRow(hiddenSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~b2c3d4e5~ws-hidden',
    [HIDDEN_WORKSPACE_ATTR]: '1',
  }, 'Studio2 · Hidden')

  const localSection = doc.createElement('div')
  tree.appendChild(localSection)
  const localRow = appendTextRow(localSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')

  const ungroupedSection = doc.createElement('div')
  tree.appendChild(ungroupedSection)
  const ungroupedRow = appendTextRow(ungroupedSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:',
  }, '未分组')

  return {
    tree,
    remoteSection1,
    offlineRow,
    remoteSection2,
    onlineRow,
    hiddenSection,
    hiddenRow,
    localSection,
    localRow,
    ungroupedSection,
    ungroupedRow,
  }
}

test('desktop remote header collapses/expands remote sections, persists state, stays orthogonal to hidden rows and never collapses local/ungrouped', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeRemoteFirstSidebarFixture(env.doc)
  const storage = makeFakeStorage()
  const wsList = makeList(() => ({ items: [] }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })

  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    storage,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  const header = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0]
  const toggle = header.querySelector(`[${HEADER_TOGGLE_ATTR}="1"]`)
  const localHeader = env.doc.querySelectorAll(`[${LOCAL_HEADER_ATTR}]`)[0]
  assert.notEqual(header, undefined)
  assert.notEqual(toggle, null)
  assert.equal(toggle.tagName, 'BUTTON')
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(header.getAttribute(HEADER_FIRST_ATTR), '1')
  assert.equal(header.nextElementSibling, fixture.remoteSection1)
  assert.match(header.textContent, /远程工作区/)
  assert.match(header.textContent, /1 \/ 2 在线/)
  const svg = toggle.querySelector('[aria-hidden="true"]')
  assert.notEqual(svg, null)
  assert.equal(svg.tagName, 'SVG')

  // Local header sits above the first real local row, non-interactive and count-free.
  assert.notEqual(localHeader, undefined)
  assert.equal(localHeader.getAttribute('role'), 'presentation')
  assert.equal(localHeader.getAttribute(HEADER_FIRST_ATTR), null)
  assert.equal(localHeader.nextElementSibling, fixture.localSection)
  assert.equal(localHeader.textContent, '本地工作区')
  assert.equal(localHeader.querySelectorAll('[data-zr-ws-header-count]').length, 0)
  assert.equal(localHeader.querySelectorAll(`[${HEADER_TOGGLE_ATTR}]`).length, 0)

  // Collapse via toggle button.
  toggle.click()
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(storage.map.get(REMOTE_WS_SECTION_COLLAPSED_KEY), '1')
  assert.equal(fixture.remoteSection1.getAttribute(WS_COLLAPSED_ATTR), '1')
  assert.equal(fixture.remoteSection2.getAttribute(WS_COLLAPSED_ATTR), '1')
  assert.equal(fixture.hiddenSection.getAttribute(WS_COLLAPSED_ATTR), '1')
  assert.equal(fixture.localSection.getAttribute(WS_COLLAPSED_ATTR), null)
  assert.equal(fixture.ungroupedSection.getAttribute(WS_COLLAPSED_ATTR), null)
  assert.equal(fixture.hiddenRow.getAttribute(HIDDEN_WORKSPACE_ATTR), '1', 'collapse never clears hidden marker')
  // Header stays mounted with count so user can expand back.
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)
  assert.match(header.textContent, /1 \/ 2 在线/)
  assert.equal(env.doc.querySelectorAll(`[${LOCAL_HEADER_ATTR}]`).length, 1)

  // Re-mount reads persisted collapsed state.
  for (const stop of cleanups) stop()
  cleanups.length = 0
  assert.equal(fixture.remoteSection1.getAttribute(WS_COLLAPSED_ATTR), null, 'teardown clears collapse marker')
  assert.equal(env.doc.querySelectorAll(`[${LOCAL_HEADER_ATTR}]`).length, 0, 'teardown removes local header')
  assert.equal(env.doc.querySelectorAll(`[${HEADER_FIRST_ATTR}]`).length, 0, 'teardown clears first-header marker')
  assert.equal(fixture.hiddenRow.getAttribute(HIDDEN_WORKSPACE_ATTR), '1', 'teardown keeps hidden marker untouched')

  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    storage,
    now: () => 1_700_000_000_000,
    lang: () => 'en',
    ...desktopOptions(),
  })
  await flush()

  const remountedHeader = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0]
  const remountedToggle = remountedHeader.querySelector(`[${HEADER_TOGGLE_ATTR}="1"]`)
  const remountedLocal = env.doc.querySelectorAll(`[${LOCAL_HEADER_ATTR}]`)[0]
  assert.equal(remountedToggle.getAttribute('aria-expanded'), 'false')
  assert.match(remountedHeader.textContent, /Remote workspaces/)
  assert.match(remountedHeader.textContent, /1 \/ 2 online/)
  assert.equal(remountedLocal.textContent, 'Local workspaces')
  assert.equal(fixture.remoteSection1.getAttribute(WS_COLLAPSED_ATTR), '1')
  assert.equal(fixture.localSection.getAttribute(WS_COLLAPSED_ATTR), null)

  // Expand back: collapsed attrs clear while hidden row keeps data-zr-hidden-ws="1".
  remountedToggle.click()
  assert.equal(remountedToggle.getAttribute('aria-expanded'), 'true')
  assert.equal(storage.map.has(REMOTE_WS_SECTION_COLLAPSED_KEY), false)
  assert.equal(fixture.remoteSection1.getAttribute(WS_COLLAPSED_ATTR), null)
  assert.equal(fixture.remoteSection2.getAttribute(WS_COLLAPSED_ATTR), null)
  assert.equal(fixture.hiddenSection.getAttribute(WS_COLLAPSED_ATTR), null)
  assert.equal(fixture.hiddenRow.getAttribute(HIDDEN_WORKSPACE_ATTR), '1')
})

test('desktop local header ignores ungrouped workspace: bucket, tracks dynamic local row add/remove, and clears on row reuse', async (t) => {
  const env = setupEnvironment(t)
  const tree = env.doc.createElement('div')
  tree.setAttribute('role', 'tree')
  env.doc.body.appendChild(tree)

  const remoteSection = env.doc.createElement('div')
  tree.appendChild(remoteSection)
  const remoteRow = appendTextRow(remoteSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:zr~a1b2c3d4~ws-1',
  }, 'MacStudio · 项目A')

  const ungroupedSection = env.doc.createElement('div')
  tree.appendChild(ungroupedSection)
  appendTextRow(ungroupedSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:',
  }, '未分组')

  const storage = makeFakeStorage({ [REMOTE_WS_SECTION_COLLAPSED_KEY]: '1' })
  const wsList = makeList(() => ({ items: [] }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })

  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    storage,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  // Only ungrouped `workspace:` exists besides remote: no local header.
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)
  assert.equal(env.doc.querySelectorAll(`[${LOCAL_HEADER_ATTR}]`).length, 0)
  assert.equal(remoteSection.getAttribute(WS_COLLAPSED_ATTR), '1')
  assert.equal(ungroupedSection.getAttribute(WS_COLLAPSED_ATTR), null)

  // Dynamically adding a real local workspace mounts the local divider.
  const localSection = env.doc.createElement('div')
  tree.appendChild(localSection)
  appendTextRow(localSection, 'div', {
    role: 'treeitem',
    'data-row-key': 'workspace:local-1',
  }, 'Local · Workspace')
  await flush()
  const localHeader = env.doc.querySelectorAll(`[${LOCAL_HEADER_ATTR}]`)[0]
  assert.notEqual(localHeader, undefined)
  assert.equal(localHeader.nextElementSibling, localSection)
  assert.equal(localHeader.getAttribute(HEADER_FIRST_ATTR), null)

  // Removing the real local workspace removes the local divider again.
  localSection.remove()
  await flush()
  assert.equal(env.doc.querySelectorAll(`[${LOCAL_HEADER_ATTR}]`).length, 0)

  // Reusing the remote row as a local row clears all new markers and removes headers.
  remoteRow.setAttribute('data-row-key', 'workspace:local-reused')
  await flush()
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${LOCAL_HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_TOGGLE_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_FIRST_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${WS_COLLAPSED_ATTR}]`).length, 0)
})

test('desktop local header drops when all remote rows are hidden and moves HEADER_FIRST_ATTR when local sits first', async (t) => {
  const env = setupEnvironment(t)
  const fixture = makeSidebarFixture(env.doc)
  const wsList = makeList(() => ({ items: [] }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })

  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    storage: makeFakeStorage({ [REMOTE_WS_SECTION_COLLAPSED_KEY]: '1' }),
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()

  // In the legacy fixture localSection sits first: local header gets FIRST, remote keeps border.
  const localHeader = env.doc.querySelectorAll(`[${LOCAL_HEADER_ATTR}]`)[0]
  const remoteHeader = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0]
  assert.equal(localHeader.getAttribute(HEADER_FIRST_ATTR), '1')
  assert.equal(remoteHeader.getAttribute(HEADER_FIRST_ATTR), null)

  // Hiding every remote row removes both headers and clears WS_COLLAPSED_ATTR so nothing is stranded.
  fixture.offlineRow.setAttribute(HIDDEN_WORKSPACE_ATTR, '1')
  fixture.onlineRow.setAttribute(HIDDEN_WORKSPACE_ATTR, '1')
  await flush()
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${LOCAL_HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${WS_COLLAPSED_ATTR}]`).length, 0)
})

test('setupEnvironment LIFO cleanup removes window listener before restoring globals', async (t) => {
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
  const env = setupEnvironment(t)
  makeSidebarFixture(env.doc)
  const wsList = makeList(() => ({ items: [] }))
  const sessList = makeList(() => ({ byId: {} }))
  const statusStore = makeStatusStore(makeView())
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  env.cleanup.add(() => { for (const stop of cleanups) stop() })

  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    ...desktopOptions(),
  })
  await flush()
  assert.equal(env.winListeners.size, 1)

  await env.cleanup.run()
  assert.equal(env.winListeners.size, 0, 'effect cleanup must remove CLIENT_CONFIG_CHANGED_EVENT listener before window is restored')
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, 'window'), hadWindow)
})
