import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  describeRemoteWorkspaceState,
  formatRelativeTime,
  formatRemoteWorkspaceHeader,
  normalizeSidebarLang,
  parseRemoteWorkspaceTitle,
  resolveRemoteWorkspaceDisplay,
  resolveRemoteWorkspaceState,
  summarizeRemoteWorkspaceStates,
} from '../src/client-data/remote-workspace-sidebar.ts'
import {
  HEADER_ATTR,
  HIDDEN_WORKSPACE_ATTR,
  SESS_DECOR_ATTR,
  SESS_TIME_ATTR,
  WS_DECOR_ATTR,
  WS_META_ATTR,
  WS_ROW_ATTR,
  WS_STATE_ATTR,
  WS_TITLE_ATTR,
  installRemoteWorkspaceSidebar,
} from '../src/client/effects/remote-workspace-sidebar.ts'
import { REMOTE_WORKSPACE_SIDEBAR_CSS } from '../src/client/styles/remote-workspace-sidebar.css.ts'
import { CLIENT_CONFIG_CHANGED_EVENT } from '../src/client/client-config.ts'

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
  assert.equal(offline.showStatusLabel, true)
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
  assert.equal(mismatch.showStatusLabel, true)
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

  assert.deepEqual(describeRemoteWorkspaceState('online', 'zh'), {
    state: 'online',
    label: '在线',
    tooltip: '在线',
    showLabel: false,
  })
  assert.equal(describeRemoteWorkspaceState('offline', 'en').label, 'Offline')
  assert.equal(describeRemoteWorkspaceState('revoked', 'en').showLabel, true)
})

test('remote workspace header counts online/total in zh and en', () => {
  const summary = summarizeRemoteWorkspaceStates(['online', 'offline', 'mismatch'])
  assert.deepEqual(summary, { online: 2, total: 3 })
  assert.deepEqual(formatRemoteWorkspaceHeader(summary, 'zh'), {
    title: '远程工作区',
    count: '2 / 3 在线',
  })
  assert.deepEqual(formatRemoteWorkspaceHeader(summary, 'en'), {
    title: 'Remote workspaces',
    count: '2 / 3 online',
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

test('REMOTE_WORKSPACE_SIDEBAR_CSS covers host pill, right-side status, header, time and dark theme', () => {
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-decor="meta"\][\s\S]*?flex-direction:\s*row/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-decor="host"\]/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-decor="status"\]/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-ws-decor="dot"\]/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /data-zr-remote-ws-header/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /\[data-zr-sess-decor="time"\][\s\S]*?margin-left:\s*auto/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /html\[data-ds-theme-source="dark"\]/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /prefers-color-scheme:\s*dark/)
  // No child-combinator depth guessing or nested :has().
  assert.equal(REMOTE_WORKSPACE_SIDEBAR_CSS.includes('>'), false)
  assert.equal(REMOTE_WORKSPACE_SIDEBAR_CSS.includes(':has('), false)
})

// ---------------------------------------------------------------------------
// Fake DOM (Node has no DOM; the effect is exercised against a structural
// stand-in that mirrors the real tree: role=tree > section > treeitem rows).
// ---------------------------------------------------------------------------

class FakeText {
  constructor(value, ownerDocument) {
    this.nodeType = 3
    this.nodeValue = String(value)
    this.ownerDocument = ownerDocument
    this.parentNode = null
  }
  get parentElement() {
    return this.parentNode !== null && this.parentNode.nodeType === 1 ? this.parentNode : null
  }
  get textContent() {
    return this.nodeValue
  }
  set textContent(value) {
    this.nodeValue = String(value)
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

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1
    this.tagName = tagName.toUpperCase()
    this.ownerDocument = ownerDocument
    this.attributes = new Map()
    this.childNodes = []
    this.parentNode = null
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
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    const text = String(value)
    if (text !== '') this.appendChild(new FakeText(text, this.ownerDocument))
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value))
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null
  }
  hasAttribute(name) {
    return this.attributes.has(name)
  }
  removeAttribute(name) {
    this.attributes.delete(name)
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
    return child
  }
  removeChild(child) {
    const index = this.childNodes.indexOf(child)
    if (index < 0) return child
    this.childNodes.splice(index, 1)
    child.parentNode = null
    return child
  }
  remove() {
    if (this.parentNode !== null) this.parentNode.removeChild(this)
  }
  querySelectorAll(selector) {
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
  closest(selector) {
    let cur = this
    while (cur !== null) {
      if (cur.nodeType === 1 && matchesSelector(cur, selector)) return cur
      cur = cur.parentElement
    }
    return null
  }
}

class FakeDocument {
  constructor() {
    this.documentElement = new FakeElement('html', this)
    this.head = new FakeElement('head', this)
    this.body = new FakeElement('body', this)
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
  }
  createElement(tag) {
    return new FakeElement(tag, this)
  }
  createTextNode(value) {
    return new FakeText(value, this)
  }
  querySelectorAll(selector) {
    return this.documentElement.querySelectorAll(selector)
  }
}

function setupEnvironment(t) {
  const original = {
    document: globalThis.document,
    window: globalThis.window,
    MutationObserver: globalThis.MutationObserver,
  }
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
  const observers = []
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.observed = false
      observers.push(this)
    }
    observe() {
      this.observed = true
    }
    disconnect() {
      this.observed = false
    }
  }
  globalThis.document = doc
  globalThis.window = windowObj
  globalThis.MutationObserver = FakeMutationObserver
  t.after(() => {
    globalThis.document = original.document
    globalThis.window = original.window
    globalThis.MutationObserver = original.MutationObserver
  })
  return {
    doc,
    winListeners,
    observers,
    fireMutations() {
      for (const observer of observers) {
        if (observer.observed) observer.callback([], observer)
      }
    },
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
  t.after(() => { for (const stop of cleanups) stop() })

  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => now,
    lang: () => 'zh',
    isPhoneViewport: () => false,
    subscribeViewport: () => () => {},
  })
  await new Promise((resolve) => setTimeout(resolve, 0))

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
  assert.equal(offlineStatus.getAttribute(WS_STATE_ATTR), 'offline')
  assert.equal(offlineStatus.getAttribute('title'), '离线')
  assert.equal(offlineStatus.getAttribute('aria-label'), '离线')
  const offlineLabel = offlineStatus.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'status-label')
  assert.equal(offlineLabel.textContent, '离线')
  const offlineDot = offlineStatus.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'dot')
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
  assert.equal(onlineStatus.children.some((el) => el.getAttribute(WS_DECOR_ATTR) === 'status-label'), false)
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

  // Remote session rows get relative timestamps; local rows do not.
  const sessionOneTime = fixture.offlineSessionRow.querySelectorAll(`[${SESS_TIME_ATTR}]`)
  assert.equal(sessionOneTime.length, 1)
  assert.equal(sessionOneTime[0].getAttribute(SESS_DECOR_ATTR), 'time')
  assert.equal(sessionOneTime[0].textContent, '刚刚')
  const sessionTwoTime = fixture.onlineSessionRow.querySelectorAll(`[${SESS_TIME_ATTR}]`)
  assert.equal(sessionTwoTime[0].textContent, '12 分钟前')
  assert.equal(fixture.localSessionRow.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)

  // Stylesheet is present while remote rows exist.
  const styles = env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]')
  assert.equal(styles.length, 1)
  assert.equal(styles[0].textContent, REMOTE_WORKSPACE_SIDEBAR_CSS)

  // Live status update flips state, removes the offline label and updates header count.
  const nextView = makeView()
  nextView.servers.a1b2c3d4 = { state: 'online', versionMismatch: false, serverName: 'MacStudio', bridgedPlugins: [] }
  statusStore.setView(nextView)
  assert.equal(fixture.offlineRow.getAttribute(WS_STATE_ATTR), 'online')
  const updatedStatus = fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}="status"]`)[0]
  assert.equal(updatedStatus.getAttribute(WS_STATE_ATTR), 'online')
  assert.equal(updatedStatus.getAttribute('title'), '在线')
  assert.equal(updatedStatus.children.some((el) => el.getAttribute(WS_DECOR_ATTR) === 'status-label'), false)
  assert.match(header.textContent, /2 \/ 2 在线/)

  // Live session snapshot update refreshes the relative timestamp.
  sessSnap = {
    byId: {
      ...sessSnap.byId,
      'zr~b2c3d4e5~sess-2': { updatedAt: now - 3 * 86_400_000 },
    },
  }
  sessList.fire()
  assert.equal(fixture.onlineSessionRow.querySelectorAll(`[${SESS_TIME_ATTR}]`)[0].textContent, '3 天前')

  for (const stop of cleanups) stop()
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
  t.after(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'peer',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    isPhoneViewport: () => false,
    subscribeViewport: () => () => {},
  })
  await new Promise((resolve) => setTimeout(resolve, 0))

  const titleSpan = textSpanOf(fixture.offlineRow)
  const titleText = titleSpan.firstChild
  assert.equal(titleText.nodeValue, '项目A')

  // React re-renders the same title prop (sets raw text back): observer cleans it again.
  titleText.nodeValue = 'MacStudio · 项目A（离线）'
  env.fireMutations()
  assert.equal(titleText.nodeValue, '项目A')
  assert.equal(fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}="meta"]`).length, 1)
  assert.equal(fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}="host"]`).length, 1)
  assert.equal(fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}="status"]`).length, 1)

  // React replaces the title span element: new text node is decorated, meta stays single.
  const nextSpan = env.doc.createElement('span')
  nextSpan.appendChild(new FakeText('MacStudio · 项目A（离线）', env.doc))
  fixture.offlineRow.insertBefore(nextSpan, titleSpan)
  fixture.offlineRow.removeChild(titleSpan)
  env.fireMutations()
  assert.equal(nextSpan.textContent, '项目A')
  assert.equal(fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}="meta"]`).length, 1)

  // React drops our appended meta child: observer re-adds it without touching the title.
  const meta = fixture.offlineRow.children.find((el) => el.getAttribute(WS_DECOR_ATTR) === 'meta')
  fixture.offlineRow.removeChild(meta)
  env.fireMutations()
  assert.equal(fixture.offlineRow.querySelectorAll(`[${WS_DECOR_ATTR}="meta"]`).length, 1)
  assert.equal(nextSpan.textContent, '项目A')

  for (const stop of cleanups) stop()
})

test('host role, phone viewport and missing remote rows stay strict no-ops; unmount cleans everything', async (t) => {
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
  let phone = false
  let viewportListener = null
  const { ctx, cleanups } = makeCtx({
    workspaces: { list: wsList },
    sessions: { list: sessList },
  })
  t.after(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => role,
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    isPhoneViewport: () => phone,
    subscribeViewport: (listener) => {
      viewportListener = listener
      return () => { viewportListener = null }
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 0))

  // Host role: no DOM writes, no style, no status subscription, no observer.
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
  assert.equal(env.doc.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(statusStore.subscribeCount, 0)
  assert.equal(env.observers.filter((observer) => observer.observed).length, 0)
  assert.equal(textSpanOf(fixture.offlineRow).textContent, 'MacStudio · 项目A（离线）')

  // Config change to client role activates; phone viewport keeps it off.
  role = 'client'
  phone = true
  env.winListeners.get(CLIENT_CONFIG_CHANGED_EVENT)?.()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(env.doc.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(statusStore.subscribeCount, 0)

  // Non-phone viewport activates.
  phone = false
  viewportListener?.()
  assert.equal(textSpanOf(fixture.offlineRow).textContent, '项目A')
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)
  assert.equal(statusStore.subscribeCount, 1)
  assert.equal(statusStore.listenerCount(), 1)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 1)

  // Switching back to phone cleans up and restores titles.
  phone = true
  viewportListener?.()
  assert.equal(textSpanOf(fixture.offlineRow).textContent, 'MacStudio · 项目A（离线）')
  assert.equal(env.doc.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
  assert.equal(statusStore.listenerCount(), 0)
  assert.equal(env.doc.querySelectorAll(`[${WS_ROW_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${WS_TITLE_ATTR}]`).length, 0)

  // Re-activate, then unmount: everything is removed and restored.
  phone = false
  viewportListener?.()
  assert.equal(textSpanOf(fixture.offlineRow).textContent, '项目A')
  assert.equal(fixture.offlineSessionRow.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 1)
  for (const stop of cleanups) stop()
  assert.equal(textSpanOf(fixture.offlineRow).textContent, 'MacStudio · 项目A（离线）')
  assert.equal(env.doc.querySelectorAll(`[${WS_DECOR_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${SESS_DECOR_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${WS_ROW_ATTR}]`).length, 0)
  assert.equal(env.doc.querySelectorAll(`[${WS_TITLE_ATTR}]`).length, 0)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
  assert.equal(statusStore.listenerCount(), 0)
  assert.equal(env.observers.every((observer) => !observer.observed), true)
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
  t.after(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'zh',
    isPhoneViewport: () => false,
    subscribeViewport: () => () => {},
  })
  await new Promise((resolve) => setTimeout(resolve, 0))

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
  env.fireMutations()
  assert.equal(textSpanOf(remoteRow).textContent, 'Project B')
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 1)
  assert.equal(statusStore.subscribeCount, 1)

  // Removing the remote row cleans the header and stops the status subscription.
  tree.removeChild(remoteSection)
  env.fireMutations()
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)
  assert.equal(env.doc.head.querySelectorAll('[data-plugin="dsh-zen-remote-workspace-sidebar"]').length, 0)
  assert.equal(statusStore.listenerCount(), 0)

  for (const stop of cleanups) stop()
})

test('relative timestamps refresh on the periodic timer and stop on unmount', async (t) => {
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
  t.after(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'client',
    statusStore,
    now: () => now,
    lang: () => 'zh',
    isPhoneViewport: () => false,
    subscribeViewport: () => () => {},
    intervalMs: 5,
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(textSpanOf(workspaceRow).textContent, 'Project')
  assert.equal(sessionRow.querySelectorAll(`[${SESS_TIME_ATTR}]`)[0].textContent, '刚刚')

  now += 12 * 60_000
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(sessionRow.querySelectorAll(`[${SESS_TIME_ATTR}]`)[0].textContent, '12 分钟前')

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
  t.after(() => { for (const stop of cleanups) stop() })
  installRemoteWorkspaceSidebar(ctx, {
    probeRole: async () => 'peer',
    statusStore,
    now: () => 1_700_000_000_000,
    lang: () => 'en',
    isPhoneViewport: () => false,
    subscribeViewport: () => () => {},
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 1)
  assert.match(env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0].textContent, /Remote workspaces/)
  assert.match(env.doc.querySelectorAll(`[${HEADER_ATTR}]`)[0].textContent, /1 \/ 2 online/)

  // Visibility effect stamps the two visible rows hidden: header is removed.
  fixture.offlineRow.setAttribute(HIDDEN_WORKSPACE_ATTR, '1')
  fixture.onlineRow.setAttribute(HIDDEN_WORKSPACE_ATTR, '1')
  env.fireMutations()
  assert.equal(env.doc.querySelectorAll(`[${HEADER_ATTR}]`).length, 0)

  // One visible row returns: header reappears directly above that group.
  fixture.onlineRow.removeAttribute(HIDDEN_WORKSPACE_ATTR)
  env.fireMutations()
  const headers = env.doc.querySelectorAll(`[${HEADER_ATTR}]`)
  assert.equal(headers.length, 1)
  assert.equal(headers[0].nextElementSibling, fixture.remoteSection2)
  assert.match(headers[0].textContent, /1 \/ 1 online/)
})
