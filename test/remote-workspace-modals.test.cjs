'use strict'
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')

const ROOT = path.resolve(__dirname, '..')
const SRC_ROOT = path.join(ROOT, 'src')

const transpiledCache = new Map()

function getTranspiledFactory(fullPath) {
  let factory = transpiledCache.get(fullPath)
  if (factory) return factory
  const source = readFileSync(fullPath, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    fileName: fullPath,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  })
  factory = new Function('require', 'module', 'exports', outputText)
  transpiledCache.set(fullPath, factory)
  return factory
}

function createTsLoader(extraMocks = {}) {
  const moduleCache = new Map()
  function loadTs(relFromSrc) {
    const full = path.join(SRC_ROOT, relFromSrc)
    if (moduleCache.has(full)) return moduleCache.get(full).exports
    const mod = { exports: {} }
    moduleCache.set(full, mod)
    const factory = getTranspiledFactory(full)
    const localRequire = (spec) => {
      if (Object.prototype.hasOwnProperty.call(extraMocks, spec)) return extraMocks[spec]
      if (spec.startsWith('.')) {
        const resolved = path.relative(SRC_ROOT, path.resolve(path.dirname(full), spec))
        return loadTs(resolved)
      }
      return require(spec)
    }
    factory(localRequire, mod, mod.exports)
    return mod.exports
  }
  return loadTs
}

function createReactHarness() {
  const instances = new Map()
  let activeId = null
  let cursor = 0

  function getInstance(id) {
    if (!instances.has(id)) {
      instances.set(id, { slots: [], pendingEffects: [], cleanups: new Map() })
    }
    return instances.get(id)
  }

  function depsChanged(prev, next) {
    if (prev === undefined || next === undefined) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  const fakeReact = {
    Fragment: Symbol.for('react.fragment'),
    useRef(initial) {
      const inst = getInstance(activeId)
      const idx = cursor++
      if (!(idx in inst.slots)) inst.slots[idx] = { current: initial }
      return inst.slots[idx]
    },
    useState(initial) {
      const inst = getInstance(activeId)
      const idx = cursor++
      if (!(idx in inst.slots)) {
        inst.slots[idx] = { current: typeof initial === 'function' ? initial() : initial }
      }
      const slot = inst.slots[idx]
      const setState = (next) => {
        slot.current = typeof next === 'function' ? next(slot.current) : next
      }
      return [slot.current, setState]
    },
    useCallback(fn, deps) {
      const inst = getInstance(activeId)
      const idx = cursor++
      const prev = inst.slots[idx]
      if (!prev || prev.kind !== 'callback' || depsChanged(prev.deps, deps)) {
        inst.slots[idx] = { kind: 'callback', deps, value: fn }
      }
      return inst.slots[idx].value
    },
    useMemo(fn, deps) {
      const inst = getInstance(activeId)
      const idx = cursor++
      const prev = inst.slots[idx]
      if (!prev || prev.kind !== 'memo' || depsChanged(prev.deps, deps)) {
        inst.slots[idx] = { kind: 'memo', deps, value: fn() }
      }
      return inst.slots[idx].value
    },
    useId() {
      const inst = getInstance(activeId)
      const idx = cursor++
      if (!inst.slots[idx]) inst.slots[idx] = { kind: 'id', value: `zr-id-${idx}` }
      return inst.slots[idx].value
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const inst = getInstance(activeId)
      const idx = cursor++
      const prev = inst.slots[idx]
      if (!prev || prev.subscribe !== subscribe) {
        if (prev?.unsubscribe) prev.unsubscribe()
        const unsubscribe = subscribe(() => {})
        inst.slots[idx] = { kind: 'syncStore', subscribe, unsubscribe }
        inst.cleanups.set(idx, unsubscribe)
      }
      return getSnapshot()
    },
    useEffect(fn, deps) {
      const inst = getInstance(activeId)
      const idx = cursor++
      const prev = inst.slots[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.pendingEffects.push({ idx, fn, deps })
      }
    },
  }

  const fakeJsxRuntime = {
    Fragment: fakeReact.Fragment,
    jsx(type, props, key) { return { type, props: props ?? {}, key } },
    jsxs(type, props, key) { return { type, props: props ?? {}, key } },
  }

  function render(id, fn) {
    activeId = id
    cursor = 0
    try {
      return fn()
    } finally {
      activeId = null
    }
  }

  function flushEffects(id) {
    const inst = getInstance(id)
    const pending = inst.pendingEffects.splice(0)
    for (const item of pending) {
      const prevCleanup = inst.cleanups.get(item.idx)
      if (typeof prevCleanup === 'function') prevCleanup()
      const nextCleanup = item.fn()
      inst.slots[item.idx] = { kind: 'effect', deps: item.deps }
      if (typeof nextCleanup === 'function') inst.cleanups.set(item.idx, nextCleanup)
      else inst.cleanups.delete(item.idx)
    }
  }

  function unmount(id) {
    const inst = instances.get(id)
    if (!inst) return
    for (const cleanup of inst.cleanups.values()) {
      if (typeof cleanup === 'function') cleanup()
    }
    inst.cleanups.clear()
    instances.delete(id)
  }

  function settle(id, renderFn, rounds = 3) {
    let tree
    for (let i = 0; i < rounds; i += 1) {
      tree = render(id, renderFn)
      flushEffects(id)
    }
    return tree
  }

  return { fakeReact, fakeJsxRuntime, render, flushEffects, settle, unmount }
}

function findNodes(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.props && node.props.children !== undefined) {
    findNodes(node.props.children, predicate, out)
  }
  return out
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && node.props && node.props.children !== undefined) {
    return textOf(node.props.children)
  }
  return ''
}

function createFakeStatusStore(initialSnapshot) {
  let snapshot = initialSnapshot
  const listeners = new Set()
  let subscribeCalls = 0
  let unsubscribeCalls = 0
  return {
    get subscribeCalls() { return subscribeCalls },
    get unsubscribeCalls() { return unsubscribeCalls },
    get activeSubscribers() { return listeners.size },
    getSnapshot() { return snapshot },
    subscribe(listener) {
      subscribeCalls += 1
      listeners.add(listener)
      return () => {
        unsubscribeCalls += 1
        listeners.delete(listener)
      }
    },
    setSnapshot(next) {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function createFakeWindow() {
  const listeners = new Map()
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event)
      return true
    },
  }
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0))

const pureLoad = createTsLoader()
const wsManage = pureLoad('client-data/workspace-manage.ts')
const locales = pureLoad('client/locales.ts')

function makeTranslator(lang = 'en') {
  const dict = lang === 'zh' ? locales.zh : locales.en
  return (key, params) => {
    let text = dict[key] ?? key
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }
}

test('workspace-manage pure helpers: server discovery, capability check, platform labels, and virtual id parsing', () => {
  assert.deepEqual(wsManage.listManageableRemoteServers(undefined), [])

  const legacyView = {
    state: 'online',
    versionMismatch: false,
    serverName: 'Legacy Host',
    closed: {},
    bridgedPlugins: [],
    capabilities: ['workspace/manage'],
    servers: {},
    hasServersMap: false,
    asOf: 1,
  }
  assert.deepEqual(wsManage.listManageableRemoteServers(legacyView), [])

  const multiView = {
    state: 'online',
    versionMismatch: false,
    serverName: 'Dev Box',
    closed: {},
    bridgedPlugins: [],
    servers: {
      'bbbb2222': {
        state: 'online',
        versionMismatch: false,
        serverName: 'Alpha',
        bridgedPlugins: [],
        capabilities: ['workspace/manage'],
        hostPlatform: 'linux',
        hostHome: '/home/dev',
      },
      'aaaa1111': {
        state: 'online',
        versionMismatch: false,
        serverName: 'Alpha',
        bridgedPlugins: [],
        capabilities: ['workspace/manage', 'directory-picker/browse'],
        hostPlatform: 'darwin',
        hostHome: '/Users/dev',
      },
      'cccc3333': {
        state: 'offline',
        versionMismatch: false,
        serverName: 'Offline Box',
        bridgedPlugins: [],
        capabilities: ['workspace/manage', 'directory-picker/browse'],
      },
      'dddd4444': {
        state: 'online',
        versionMismatch: false,
        serverName: 'ReadOnly 0.3',
        bridgedPlugins: [],
      },
    },
    hasServersMap: true,
    asOf: 2,
  }

  const list = wsManage.listManageableRemoteServers(multiView)
  assert.deepEqual(
    list.map((s) => ({ serverId: s.serverId, serverName: s.serverName, canBrowse: s.canBrowse, hostPlatform: s.hostPlatform })),
    [
      { serverId: 'aaaa1111', serverName: 'Alpha-1', canBrowse: true, hostPlatform: 'darwin' },
      { serverId: 'bbbb2222', serverName: 'Alpha-2', canBrowse: false, hostPlatform: 'linux' },
    ],
  )
  assert.equal(wsManage.canManageRemoteServer(multiView, 'aaaa1111'), true)
  assert.equal(wsManage.canManageRemoteServer(multiView, 'cccc3333'), false)
  assert.equal(wsManage.canManageRemoteServer(multiView, 'dddd4444'), false)
  assert.equal(wsManage.canManageRemoteServer(multiView, 'deadbeef'), false)

  assert.equal(wsManage.formatRemotePlatformLabel('darwin'), 'macOS')
  assert.equal(wsManage.formatRemotePlatformLabel('win32'), 'Windows')
  assert.equal(wsManage.formatRemotePlatformLabel('linux'), 'Linux')
  assert.equal(wsManage.formatRemotePlatformLabel('freebsd'), 'freebsd')
  assert.equal(wsManage.formatRemotePlatformLabel('  '), '')
  assert.equal(wsManage.formatRemotePlatformLabel(undefined), '')

  assert.equal(wsManage.extractServerIdFromVirtualWorkspace('zr~a1b2c3d4~ws-1'), 'a1b2c3d4')
  assert.equal(wsManage.extractServerIdFromVirtualWorkspace('zr~srv1~ws-1'), undefined)
  assert.equal(wsManage.extractServerIdFromVirtualWorkspace('ws-local'), undefined)
})

test('createRemoteWorkspaceApi encodes endpoints, sends includeHidden:true, attaches rpcError, and preserves structured payloads', async () => {
  const calls = []
  const responses = [
    { status: 200, ok: true, body: { ok: true, listing: { path: '/srv', home: '/home/dev', crumbs: [], entries: [], truncated: false } } },
    { status: 403, ok: false, body: { ok: false, error: { code: 'directory-picker/unavailable', message: 'Outside allowed roots' } } },
    { status: 200, ok: true, body: { ok: true, path: '/srv/sub' } },
    { status: 409, ok: false, body: { ok: false, error: { code: 'directory-picker/exists', message: 'Folder exists' } } },
    { status: 200, ok: true, body: { ok: true, created: false, workspace: { workspaceId: 'ws-1' }, virtualWorkspaceId: 'zr~a1b2c3d4~ws-1', virtualSessionId: 'zr~a1b2c3d4~s-1', initialSessionError: 'boom' } },
    { status: 200, ok: true, body: { ok: true, unavailable: ['/missing'] } },
    { status: 400, ok: false, body: { ok: false, renamed: true, foldersUpdated: false, error: { code: 'workspace/environment-resources-invalid', message: 'Bad dir', invalidPaths: ['/bad'] } } },
    { status: 409, ok: false, body: { ok: false, error: { code: 'workspace/sessions-active', message: 'Running', activeSessions: [{ id: 's-1', title: 'Build' }] } } },
  ]
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    const next = responses.shift()
    return { status: next.status, ok: next.ok, json: async () => next.body }
  }
  const api = wsManage.createRemoteWorkspaceApi(fakeFetch)

  const listing = await api.fsList('a1b2c3d4', { path: '/srv' })
  assert.equal(listing.path, '/srv')
  assert.equal(calls[0].url, '/_dsh/zen-remote/client/servers/a1b2c3d4/fs/list')
  assert.equal(calls[0].init.cache, 'no-store')
  assert.deepEqual(JSON.parse(calls[0].init.body), { includeHidden: true, path: '/srv' })

  await assert.rejects(
    () => api.fsList('a1b2c3d4'),
    (err) => err.message === 'Outside allowed roots' && err.rpcError.code === 'directory-picker/unavailable' && err.rpcError.message === 'Outside allowed roots',
  )

  const createdPath = await api.fsMkdir('a1b2c3d4', { path: '/srv', name: 'sub' })
  assert.equal(createdPath, '/srv/sub')
  await assert.rejects(
    () => api.fsMkdir('a1b2c3d4', { path: '/srv', name: 'sub' }),
    (err) => err.rpcError.code === 'directory-picker/exists' && err.message === 'Folder exists',
  )

  const created = await api.workspaceCreate('a1b2c3d4', { path: '/srv', title: 'App' })
  assert.equal(created.ok, true)
  assert.equal(created.created, false)
  assert.equal(created.virtualSessionId, 'zr~a1b2c3d4~s-1')
  assert.equal(created.initialSessionError, 'boom')

  const checked = await api.workspaceCheckResources('a1b2c3d4', 'zr~a1b2c3d4~ws-1', [{ kind: 'dir', path: '/missing' }])
  assert.deepEqual(checked, { ok: true, unavailable: ['/missing'] })

  const editFail = await api.workspaceEdit('a1b2c3d4', {
    workspaceId: 'zr~a1b2c3d4~ws-1',
    title: 'Renamed',
    resources: [{ kind: 'dir', path: '/bad' }],
  })
  assert.equal(editFail.ok, false)
  assert.equal(editFail.renamed, true)
  assert.equal(editFail.foldersUpdated, false)
  assert.deepEqual(editFail.error.invalidPaths, ['/bad'])

  const deleteFail = await api.workspaceDelete('a1b2c3d4', 'zr~a1b2c3d4~ws-1')
  assert.equal(deleteFail.ok, false)
  assert.deepEqual(deleteFail.error.activeSessions, [{ id: 's-1', title: 'Build' }])
})

test('two-phase edit statechart advances baselineTitle after partial failure and manages folder order cleanly', () => {
  let draft = wsManage.createWorkspaceEditDraft('Old Name', [{ kind: 'dir', path: '/a' }])
  assert.equal(wsManage.computeEditDiff(draft).canSubmit, false)

  draft = wsManage.addFolderToDraft(draft, '/a')
  assert.equal(draft.folders.length, 1)
  draft = wsManage.addFolderToDraft(draft, '/b')
  assert.equal(draft.folders.length, 2)
  draft = wsManage.makePrimaryFolderInDraft(draft, '/b')
  assert.deepEqual(draft.folders.map((f) => f.path), ['/b', '/a'])

  draft = { ...draft, title: 'New Name' }
  assert.deepEqual(wsManage.computeEditDiff(draft), {
    titleChanged: true,
    foldersChanged: true,
    trimmedTitle: 'New Name',
    primaryUnavailable: false,
    hasSecondaryUnavailable: false,
    canSubmit: true,
  })

  const partial = wsManage.applyWorkspaceEditFailure(draft, {
    ok: false,
    renamed: true,
    foldersUpdated: false,
    error: { code: 'workspace/environment-resources-invalid', message: 'bad dir', invalidPaths: ['/b', '/b'] },
  })
  assert.equal(partial.partialFailure, true)
  assert.equal(partial.baselineTitle, 'New Name')
  assert.deepEqual(partial.unavailablePaths, ['/b'])
  assert.deepEqual(wsManage.computeEditDiff(partial), {
    titleChanged: false,
    foldersChanged: true,
    trimmedTitle: 'New Name',
    primaryUnavailable: true,
    hasSecondaryUnavailable: false,
    canSubmit: false,
  })

  const unrenamed = wsManage.applyWorkspaceEditFailure(draft, {
    ok: false,
    renamed: false,
    foldersUpdated: false,
    error: { code: 'forbidden-method', message: 'disabled', invalidPaths: ['/c'] },
  })
  assert.equal(unrenamed.partialFailure, false)
  assert.equal(unrenamed.baselineTitle, 'Old Name')
  assert.deepEqual(unrenamed.unavailablePaths, ['/c'])

  const removed = wsManage.removeFolderFromDraft(partial, '/b')
  assert.deepEqual(removed.folders.map((f) => f.path), ['/a'])
  assert.deepEqual(removed.unavailablePaths, [])
  assert.equal(wsManage.removeFolderFromDraft(removed, '/a').folders.length, 1)
})

test('RemoteWorkspaceHeaderAction stays silent without subscribing on host role and toggles split-dropdown chevron on client role', async (t) => {
  const prevWin = globalThis.window
  const prevCustomEvent = globalThis.CustomEvent
  const win = createFakeWindow()
  globalThis.window = win
  globalThis.CustomEvent = class FakeCustomEvent {
    constructor(type, init = {}) { this.type = type; this.detail = init.detail }
  }
  t.after(() => {
    globalThis.window = prevWin
    globalThis.CustomEvent = prevCustomEvent
  })

  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { RemoteWorkspaceHeaderAction } = load('client/workspace-manage/RemoteWorkspaceHeaderAction.tsx')
  const { setWorkspaceHeaderMenuOpen, WORKSPACE_HEADER_MENU_EVENT } = load('client-data/workspace-manage.ts')
  t.after(() => setWorkspaceHeaderMenuOpen(false))
  const tFn = makeTranslator('en')
  const store = createFakeStatusStore({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      workspaceManage: false,
      servers: {
        a1b2c3d4: {
          state: 'online',
          versionMismatch: false,
          serverName: 'Studio',
          bridgedPlugins: [],
          capabilities: ['workspace/manage'],
        },
      },
      hasServersMap: true,
      asOf: 1,
    },
  })

  let role = 'host'
  const renderHost = () => RemoteWorkspaceHeaderAction({
    t: tFn,
    statusStore: store,
    probeRole: async () => role,
  })
  let tree = harness.settle('hdr-host', renderHost)
  await flushAsync()
  tree = harness.settle('hdr-host', renderHost)
  assert.equal(tree, null)
  assert.equal(store.subscribeCalls, 0)
  harness.unmount('hdr-host')

  role = 'client'
  const toggled = []
  win.addEventListener(WORKSPACE_HEADER_MENU_EVENT, (ev) => toggled.push(ev.detail))
  const renderClient = (viaGateway = false) => RemoteWorkspaceHeaderAction({
    busy: false,
    viaGateway,
    t: tFn,
    statusStore: store,
    probeRole: async () => role,
  })
  harness.settle('hdr-client', () => renderClient(false))
  await flushAsync()
  tree = harness.settle('hdr-client', () => renderClient(false))
  assert.equal(store.activeSubscribers, 1)
  const btns = findNodes(tree, (n) => n.type === 'button' && n.props['data-zen-remote'] === 'remote-ws-add-btn')
  assert.equal(btns.length, 1)
  assert.equal(btns[0].props['data-split'], 'chevron')
  assert.equal(btns[0].props['aria-haspopup'], 'menu')
  assert.equal(btns[0].props['aria-expanded'], false)
  assert.equal(btns[0].props['aria-controls'], 'zr-remote-ws-add-menu')
  assert.equal(btns[0].props['aria-label'], 'More add workspace options')
  btns[0].props.onClick()
  assert.deepEqual(toggled, [{ left: 0, top: 0, right: 0, bottom: 0 }])

  let prevented = false
  btns[0].props.onKeyDown({ key: 'ArrowDown', preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  assert.equal(toggled.length, 2)

  setWorkspaceHeaderMenuOpen(true)
  tree = harness.settle('hdr-client', () => renderClient(false))
  const expandedBtn = findNodes(tree, (n) => n.type === 'button' && n.props['data-zen-remote'] === 'remote-ws-add-btn')[0]
  assert.equal(expandedBtn.props['aria-expanded'], true)
  setWorkspaceHeaderMenuOpen(false)

  assert.equal(harness.settle('hdr-client', () => renderClient(true)), null)
  store.setSnapshot({
    ready: true,
    view: { ...store.getSnapshot().view, workspaceManage: true },
  })
  const gwTree = harness.settle('hdr-client', () => renderClient(true))
  assert.equal(findNodes(gwTree, (n) => n.type === 'button' && n.props['data-zen-remote'] === 'remote-ws-add-btn').length, 1)

  role = 'host'
  const { CLIENT_CONFIG_CHANGED_EVENT } = load('client/client-config.ts')
  win.dispatchEvent(new CustomEvent(CLIENT_CONFIG_CHANGED_EVENT))
  await flushAsync()
  tree = harness.settle('hdr-client', () => renderClient(false))
  assert.equal(tree, null)
  assert.equal(store.activeSubscribers, 0)
  harness.unmount('hdr-client')
})

test('CompactRemoteDirectoryBrowser filters hidden entries, guards stale responses, and refreshes after mkdir', async () => {
  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { CompactRemoteDirectoryBrowser } = load('client/workspace-manage/CompactRemoteDirectoryBrowser.tsx')
  const tFn = makeTranslator('en')

  const firstLoad = createDeferred()
  const secondLoad = createDeferred()
  const refreshLoad = createDeferred()
  const signals = []
  let callIndex = 0
  const listDirectory = (_p, signal) => {
    signals.push(signal)
    callIndex += 1
    if (callIndex === 1) return firstLoad.promise
    if (callIndex === 2) return secondLoad.promise
    return refreshLoad.promise
  }
  const createdCalls = []
  const opened = []
  const props = {
    open: true,
    title: 'Studio · Select folder',
    busy: false,
    listDirectory,
    createDirectory: async (parentPath, name) => {
      createdCalls.push({ parentPath, name })
      return `${parentPath}/${name}`
    },
    onOpen: (p) => opened.push(p),
    onClose: () => {},
    t: tFn,
  }

  let tree = harness.settle('dir-1', () => CompactRemoteDirectoryBrowser(props))
  firstLoad.resolve({
    path: '/home/dev',
    home: '/home/dev',
    crumbs: [{ name: '/', path: '/', hidden: false }, { name: 'dev', path: '/home/dev', hidden: false }],
    entries: [
      { name: '.git', path: '/home/dev/.git', hidden: true },
      { name: 'projects', path: '/home/dev/projects', hidden: false },
    ],
    truncated: false,
  })
  await flushAsync()
  tree = harness.settle('dir-1', () => CompactRemoteDirectoryBrowser(props))

  let options = findNodes(tree, (n) => n.type === 'li' && n.props.className === 'zr-dir-entry')
  assert.equal(options.length, 1)
  assert.equal(options[0].props.role, undefined)
  assert.equal(options[0].props['aria-selected'], undefined)
  assert.equal(options[0].props['data-selected'], 'false')
  assert.equal(textOf(options[0]).includes('.git'), false)

  const hiddenCheckbox = findNodes(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  hiddenCheckbox.props.onChange({ target: { checked: true } })
  tree = harness.settle('dir-1', () => CompactRemoteDirectoryBrowser(props))
  options = findNodes(tree, (n) => n.type === 'li' && n.props.className === 'zr-dir-entry')
  assert.equal(options.length, 2)

  const newFolderBtn = findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'New folder')[0]
  newFolderBtn.props.onClick()
  tree = harness.settle('dir-1', () => CompactRemoteDirectoryBrowser(props))
  const mkdirInput = findNodes(tree, (n) => n.type === 'input' && n.props.placeholder === 'New folder name')[0]
  mkdirInput.props.onChange({ target: { value: 'demo' } })
  tree = harness.settle('dir-1', () => CompactRemoteDirectoryBrowser(props))
  const mkdirForm = findNodes(tree, (n) => n.type === 'form' && n.props.className === 'zr-dir-mkdir')[0]
  mkdirForm.props.onSubmit({ preventDefault() {} })
  await flushAsync()
  assert.deepEqual(createdCalls, [{ parentPath: '/home/dev', name: 'demo' }])
  secondLoad.resolve({
    path: '/home/dev',
    home: '/home/dev',
    crumbs: [{ name: 'dev', path: '/home/dev', hidden: false }],
    entries: [{ name: 'demo', path: '/home/dev/demo', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  tree = harness.settle('dir-1', () => CompactRemoteDirectoryBrowser(props))
  const openBtn = findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Open')[0]
  openBtn.props.onClick()
  assert.deepEqual(opened, ['/home/dev/demo'])

  // Stale response check: trigger enter-folder then immediately navigate via crumb
  const enterBtn = findNodes(tree, (n) => n.type === 'button' && n.props.className === 'zr-dir-entryEnter')[0]
  enterBtn.props.onClick()
  const slowStale = refreshLoad
  const fastFresh = createDeferred()
  callIndex = 99
  props.listDirectory = (_p, signal) => {
    signals.push(signal)
    return fastFresh.promise
  }
  tree = harness.settle('dir-1', () => CompactRemoteDirectoryBrowser(props))
  const crumbBtn = findNodes(tree, (n) => n.type === 'button' && n.props.className === 'zr-dir-crumb')[0]
  crumbBtn.props.onClick()
  fastFresh.resolve({
    path: '/fast',
    home: '/home/dev',
    crumbs: [{ name: 'fast', path: '/fast', hidden: false }],
    entries: [{ name: 'fresh-dir', path: '/fast/fresh-dir', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  slowStale.resolve({
    path: '/stale',
    home: '/home/dev',
    crumbs: [{ name: 'stale', path: '/stale', hidden: false }],
    entries: [{ name: 'stale-dir', path: '/stale/stale-dir', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  tree = harness.settle('dir-1', () => CompactRemoteDirectoryBrowser(props))
  assert.match(textOf(tree), /fresh-dir/)
  assert.doesNotMatch(textOf(tree), /stale-dir/)
  harness.unmount('dir-1')
})

test('RemoteWorkspaceModals: idle zero-subscribe, renderFactorySlot delegation, 0.3.x fallback, and partial edit retry (I-EDIT-1..3)', async () => {
  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { RemoteWorkspaceModals } = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const { CompactRemoteDirectoryBrowser } = load('client/workspace-manage/CompactRemoteDirectoryBrowser.tsx')
  const tFn = makeTranslator('en')

  const onlineStore = createFakeStatusStore({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      servers: {
        a1b2c3d4: {
          state: 'online',
          versionMismatch: false,
          serverName: 'Studio',
          bridgedPlugins: [],
          capabilities: ['workspace/manage', 'directory-picker/browse'],
          hostPlatform: 'darwin',
          hostHome: '/Users/dev',
        },
      },
      hasServersMap: true,
      asOf: 1,
    },
  })

  const idleTree = harness.settle('modals-idle', () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession: () => {},
    statusStore: onlineStore,
    t: tFn,
  }))
  assert.equal(idleTree, null)
  assert.equal(onlineStore.subscribeCalls, 0)
  harness.unmount('modals-idle')

  const editCalls = []
  let factoryCall = null
  const wsItem = {
    workspaceId: 'zr~a1b2c3d4~ws-1',
    title: 'Studio · Demo App',
    path: '/Users/dev/demo',
    defaultEnvironmentId: 'zr~a1b2c3d4~env-1',
  }
  const envItem = {
    environmentId: 'zr~a1b2c3d4~env-1',
    resources: [{ kind: 'dir', path: '/Users/dev/demo' }],
  }
  const fakeApi = {
    fsList: async () => ({ path: '/Users/dev', home: '/Users/dev', crumbs: [], entries: [], truncated: false }),
    fsMkdir: async () => '/Users/dev/new',
    workspaceCreate: async () => ({ ok: true, created: true, workspace: {}, virtualSessionId: null }),
    workspaceCheckResources: async () => ({ ok: true, unavailable: [] }),
    workspaceEdit: async (serverId, input) => {
      editCalls.push({ serverId, input })
      if (editCalls.length === 1) {
        return {
          ok: false,
          renamed: true,
          foldersUpdated: false,
          error: {
            code: 'workspace/environment-resources-invalid',
            message: 'Missing folder',
            invalidPaths: ['/Users/dev/missing'],
          },
        }
      }
      return { ok: true, renamed: false, foldersUpdated: true }
    },
    workspaceDelete: async () => ({ ok: true, deleted: true }),
  }

  const renderEditWithFactory = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [wsItem] }),
    useEnvironments: (sel) => sel([envItem]),
    openSession: () => {},
    statusStore: onlineStore,
    api: fakeApi,
    t: tFn,
    initialRequest: { mode: 'edit', workspaceId: wsItem.workspaceId, serverId: 'a1b2c3d4' },
    renderFactorySlot: (name, props, options) => {
      factoryCall = { name, props, options }
      return { type: 'factory-browser', props }
    },
  })

  let tree = harness.settle('modals-edit', renderEditWithFactory)
  await flushAsync()
  tree = harness.settle('modals-edit', renderEditWithFactory)

  const nameInput = findNodes(tree, (n) => n.type === 'input' && n.props.placeholder === 'Enter workspace name')[0]
  assert.equal(nameInput.props.value, 'Demo App')

  const addFolderBtn = findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Add folder')[0]
  addFolderBtn.props.onClick()
  tree = harness.settle('modals-edit', renderEditWithFactory)
  assert.equal(factoryCall.name, 'directory.browser.dialog')
  assert.equal(typeof factoryCall.props.createDirectory, 'function')
  assert.equal(factoryCall.options.fallback.type, CompactRemoteDirectoryBrowser)

  factoryCall.props.onOpen('/Users/dev/missing')
  tree = harness.settle('modals-edit', renderEditWithFactory)
  const updatedNameInput = findNodes(tree, (n) => n.type === 'input' && n.props.placeholder === 'Enter workspace name')[0]
  updatedNameInput.props.onChange({ target: { value: 'Renamed App' } })
  tree = harness.settle('modals-edit', renderEditWithFactory)

  const form = findNodes(tree, (n) => n.type === 'form')[0]
  form.props.onSubmit({ preventDefault() {} })
  await flushAsync()
  tree = harness.settle('modals-edit', renderEditWithFactory)

  assert.equal(editCalls.length, 1)
  assert.equal(editCalls[0].input.title, 'Renamed App')
  assert.deepEqual(editCalls[0].input.resources, [
    { kind: 'dir', path: '/Users/dev/demo' },
    { kind: 'dir', path: '/Users/dev/missing' },
  ])
  assert.match(textOf(tree), /Name saved, but folders failed to save: Missing folder/)
  const badRow = findNodes(tree, (n) => n.type === 'li' && n.props['data-unavailable'] === 'true')
  assert.equal(badRow.length, 1)

  const formRetry = findNodes(tree, (n) => n.type === 'form')[0]
  formRetry.props.onSubmit({ preventDefault() {} })
  await flushAsync()
  assert.equal(editCalls.length, 2)
  assert.equal('title' in editCalls[1].input, false, 'retry must omit title after phase-1 rename committed')
  assert.deepEqual(editCalls[1].input.resources, [
    { kind: 'dir', path: '/Users/dev/demo' },
    { kind: 'dir', path: '/Users/dev/missing' },
  ])
  harness.unmount('modals-edit')

  // 0.3.x fallback when renderFactorySlot is absent
  const renderNoFactory = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession: () => {},
    statusStore: onlineStore,
    api: fakeApi,
    t: tFn,
    initialRequest: { mode: 'create', serverId: 'a1b2c3d4' },
  })
  tree = harness.settle('modals-fallback', renderNoFactory)
  const browseBtn = findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Browse remote folder…')[0]
  browseBtn.props.onClick()
  tree = harness.settle('modals-fallback', renderNoFactory)
  assert.equal(findNodes(tree, (n) => n.type === CompactRemoteDirectoryBrowser).length, 1)
  harness.unmount('modals-fallback')
})

test('RemoteWorkspaceModals: I-EDIT-4 disappearance aborts in-flight check and closes, I-DEL-1/2 and I-REV-5 hold', async (t) => {
  const prevDoc = globalThis.document
  const toastNodes = []
  const makeNode = (tag) => ({
    tagName: String(tag).toUpperCase(),
    className: '',
    dataset: {},
    textContent: '',
    attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, String(v)) },
    getAttribute(k) { return this.attrs.get(k) ?? null },
    remove() {
      const idx = toastNodes.indexOf(this)
      if (idx >= 0) toastNodes.splice(idx, 1)
    },
  })
  globalThis.document = {
    body: {
      appendChild(child) {
        toastNodes.push(child)
        return child
      },
    },
    createElement: (tag) => makeNode(tag),
  }
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  })

  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { RemoteWorkspaceModals } = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const tFn = makeTranslator('en')

  const onlineStore = createFakeStatusStore({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      servers: {
        a1b2c3d4: {
          state: 'online',
          versionMismatch: false,
          serverName: 'Studio',
          bridgedPlugins: [],
          capabilities: ['workspace/manage', 'directory-picker/browse'],
        },
      },
      hasServersMap: true,
      asOf: 1,
    },
  })

  // I-EDIT-4: workspace removed while check-resources is in flight
  const checkDeferred = createDeferred()
  let checkSignal
  let workspacesList = [{ workspaceId: 'zr~a1b2c3d4~ws-1', title: 'Studio · Temp', path: '/tmp/a', defaultEnvironmentId: 'zr~a1b2c3d4~env-1' }]
  const editEnvs = [{ environmentId: 'zr~a1b2c3d4~env-1', resources: [{ kind: 'dir', path: '/tmp/a' }] }]
  const editApi = {
    fsList: async () => ({ path: '/tmp', home: '/tmp', crumbs: [], entries: [], truncated: false }),
    fsMkdir: async () => '/tmp/new',
    workspaceCreate: async () => ({ ok: true, created: true, workspace: {}, virtualSessionId: null }),
    workspaceCheckResources: async (_s, _w, _r, signal) => {
      checkSignal = signal
      return checkDeferred.promise
    },
    workspaceEdit: async () => ({ ok: true, renamed: true, foldersUpdated: false }),
    workspaceDelete: async () => ({ ok: true, deleted: true }),
  }
  const renderEditDisappear = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: workspacesList }),
    useEnvironments: (sel) => sel(editEnvs),
    openSession: () => {},
    statusStore: onlineStore,
    api: editApi,
    t: tFn,
    initialRequest: { mode: 'edit', workspaceId: 'zr~a1b2c3d4~ws-1', serverId: 'a1b2c3d4' },
  })
  harness.settle('i-edit-4', renderEditDisappear)
  assert.equal(checkSignal.aborted, false)
  workspacesList = []
  harness.settle('i-edit-4', renderEditDisappear)
  assert.equal(checkSignal.aborted, true)
  const toastEl = toastNodes.find((n) => n.dataset.zenRemote === 'ws-manage-toast')
  assert.ok(toastEl, 'expected ws-manage-toast via shared toast bus')
  assert.equal(toastEl.dataset.tone, 'caution')
  assert.match(toastEl.textContent, /This remote workspace was removed/)
  harness.unmount('i-edit-4')
  assert.equal(toastNodes.length, 0, 'unmounting clears ws-manage-toast')

  // I-DEL-1 & I-DEL-2: active session refusal list, then awaiting-follow-remove until ws disappears
  let deleteItems = [{ workspaceId: 'zr~a1b2c3d4~ws-2', title: 'Studio · Delete Me', path: '/tmp/b' }]
  let deleteAttempt = 0
  const deleteApi = {
    ...editApi,
    workspaceDelete: async () => {
      deleteAttempt += 1
      if (deleteAttempt === 1) {
        return {
          ok: false,
          error: {
            code: 'workspace/sessions-active',
            message: 'active',
            activeSessions: [{ id: 's-1', title: 'Deploy Script' }],
          },
        }
      }
      return { ok: true, deleted: true }
    },
  }
  const renderDelete = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: deleteItems }),
    useEnvironments: (sel) => sel([]),
    openSession: () => {},
    statusStore: onlineStore,
    api: deleteApi,
    t: tFn,
    deleteFollowTimeoutMs: 5000,
    initialRequest: { mode: 'delete', workspaceId: 'zr~a1b2c3d4~ws-2', serverId: 'a1b2c3d4' },
  })
  let delTree = harness.settle('i-del', renderDelete)
  findNodes(delTree, (n) => n.type === 'button' && n.props['data-variant'] === 'danger')[0].props.onClick()
  await flushAsync()
  delTree = harness.settle('i-del', renderDelete)
  assert.match(textOf(delTree), /Deploy Script/)

  findNodes(delTree, (n) => n.type === 'button' && n.props['data-variant'] === 'danger')[0].props.onClick()
  await flushAsync()
  delTree = harness.settle('i-del', renderDelete)
  const modalNode = findNodes(delTree, (n) => n.props?.dialogProps?.['data-zen-remote'] === 'ws-manage-modal')[0]
  assert.equal(modalNode.props.closeDisabled, true, 'must stay locked in awaiting-follow-remove')
  assert.match(textOf(delTree), /Syncing remote deletion/)

  deleteItems = []
  delTree = harness.settle('i-del', renderDelete)
  assert.equal(delTree, null, 'closes as soon as follow removes workspace')
  harness.unmount('i-del')

  // I-REV-5: mid-flight offline drop aborts request and locks controls
  const createReqDeferred = createDeferred()
  let createSignal
  const revApi = {
    ...editApi,
    workspaceCreate: async (_s, _i, signal) => {
      createSignal = signal
      return createReqDeferred.promise
    },
  }
  const revStore = createFakeStatusStore(onlineStore.getSnapshot())
  const renderRev = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession: () => {},
    statusStore: revStore,
    api: revApi,
    t: tFn,
    initialRequest: { mode: 'create', serverId: 'a1b2c3d4' },
  })
  let revTree = harness.settle('i-rev', renderRev)
  const browseBtn = findNodes(revTree, (n) => n.type === 'button' && textOf(n) === 'Browse remote folder…')[0]
  browseBtn.props.onClick()
  revTree = harness.settle('i-rev', renderRev)
  const createForm = findNodes(revTree, (n) => n.type === 'form')[0]
  // Select path first via directory browser fallback callback
  const fallbackBrowserNode = findNodes(revTree, (n) => typeof n.props?.onOpen === 'function')[0]
  fallbackBrowserNode.props.onOpen('/tmp/work')
  revTree = harness.settle('i-rev', renderRev)
  findNodes(revTree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  assert.equal(createSignal.aborted, false)

  revStore.setSnapshot({
    ready: true,
    view: {
      state: 'offline',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      servers: {
        a1b2c3d4: {
          state: 'offline',
          versionMismatch: false,
          serverName: 'Studio',
          bridgedPlugins: [],
          capabilities: [],
        },
      },
      hasServersMap: true,
      asOf: 2,
    },
  })
  revTree = harness.settle('i-rev', renderRev)
  assert.equal(createSignal.aborted, true)
  assert.match(textOf(revTree), /Controls are locked/)
  const submitBtn = findNodes(revTree, (n) => n.type === 'button' && n.props.type === 'submit')[0]
  assert.equal(submitBtn.props.disabled, true)
  assert.notEqual(createForm, undefined)
  harness.unmount('i-rev')
})

test('MF-01: Create mode pins initial host so Host A drop never submits Host A path to Host B and explicit switch clears path', async () => {
  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { RemoteWorkspaceModals } = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const tFn = makeTranslator('en')
  const createCalls = []
  const store = createFakeStatusStore({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Alpha',
      closed: {},
      bridgedPlugins: [],
      servers: {
        aaaa1111: { state: 'online', versionMismatch: false, serverName: 'Alpha', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
        bbbb2222: { state: 'online', versionMismatch: false, serverName: 'Beta', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
      },
      hasServersMap: true,
      asOf: 1,
    },
  })
  const api = {
    fsList: async () => ({ path: '/home/dev', home: '/home/dev', crumbs: [], entries: [], truncated: false }),
    fsMkdir: async () => '/home/dev/new',
    workspaceCreate: async (serverId, input) => {
      createCalls.push({ serverId, input })
      return { ok: true, created: true, workspace: {}, virtualSessionId: null }
    },
    workspaceCheckResources: async () => ({ ok: true, unavailable: [] }),
    workspaceEdit: async () => ({ ok: true, renamed: false, foldersUpdated: false }),
    workspaceDelete: async () => ({ ok: true, deleted: true }),
  }
  const render = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession: () => {},
    statusStore: store,
    api,
    t: tFn,
    initialRequest: { mode: 'create' },
  })
  let tree = harness.settle('mf01', render)
  let select = findNodes(tree, (n) => n.type === 'select')[0]
  assert.equal(select.props.value, 'aaaa1111')

  findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Browse remote folder…')[0].props.onClick()
  tree = harness.settle('mf01', render)
  findNodes(tree, (n) => typeof n.props?.onOpen === 'function')[0].props.onOpen('/home/dev/site')
  tree = harness.settle('mf01', render)

  // Drop Host A offline while Host B stays online
  store.setSnapshot({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Beta',
      closed: {},
      bridgedPlugins: [],
      servers: {
        aaaa1111: { state: 'offline', versionMismatch: false, serverName: 'Alpha', bridgedPlugins: [], capabilities: ['workspace/manage'] },
        bbbb2222: { state: 'online', versionMismatch: false, serverName: 'Beta', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
      },
      hasServersMap: true,
      asOf: 2,
    },
  })
  tree = harness.settle('mf01', render)
  select = findNodes(tree, (n) => n.type === 'select')[0]
  assert.equal(select.props.value, 'aaaa1111', 'pinned serverId must never silently switch to Host B')
  assert.equal(select.props.disabled, false, 'host select stays enabled so user can explicitly switch')
  const disabledHostOpt = findNodes(select, (n) => n.type === 'option' && n.props.value === 'aaaa1111')[0]
  assert.equal(disabledHostOpt.props.disabled, true)
  assert.match(textOf(tree), /Controls are locked/)
  const submitBtn = findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0]
  assert.equal(submitBtn.props.disabled, true)
  findNodes(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  assert.equal(createCalls.length, 0, 'dropped pinned host must never submit to Host B')

  // Explicitly switching to Host B clears selectedPath and unlocks
  select.props.onChange({ target: { value: 'bbbb2222' } })
  tree = harness.settle('mf01', render)
  assert.equal(findNodes(tree, (n) => n.props?.className === 'zr-ws-hostBadge')[0].props.children, 'Beta')
  assert.equal(findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Browse remote folder…')[0].props.disabled, false)
  assert.match(textOf(tree), /No folder selected yet/)
  assert.equal(findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, true)
  harness.unmount('mf01')
})

test('MF-02: Edit mode locks folder controls when environment is missing and hydrates late-arriving environment preserving typed title', async () => {
  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { RemoteWorkspaceModals } = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const tFn = makeTranslator('en')
  const editCalls = []
  const checkCalls = []
  let envs = []
  const wsItem = {
    workspaceId: 'zr~a1b2c3d4~ws-1',
    title: 'Studio · Site',
    path: '/home/dev/site',
    defaultEnvironmentId: 'zr~a1b2c3d4~env-1',
  }
  const store = createFakeStatusStore({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      servers: {
        a1b2c3d4: { state: 'online', versionMismatch: false, serverName: 'Studio', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
      },
      hasServersMap: true,
      asOf: 1,
    },
  })
  const api = {
    fsList: async () => ({ path: '/home/dev', home: '/home/dev', crumbs: [], entries: [], truncated: false }),
    fsMkdir: async () => '/home/dev/new',
    workspaceCreate: async () => ({ ok: true, created: true, workspace: {}, virtualSessionId: null }),
    workspaceCheckResources: async (_s, _w, resources) => {
      checkCalls.push(resources)
      return { ok: true, unavailable: [] }
    },
    workspaceEdit: async (_s, input) => {
      editCalls.push(input)
      return { ok: true, renamed: true, foldersUpdated: false }
    },
    workspaceDelete: async () => ({ ok: true, deleted: true }),
  }
  const render = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [wsItem] }),
    useEnvironments: (sel) => sel(envs),
    openSession: () => {},
    statusStore: store,
    api,
    t: tFn,
    initialRequest: { mode: 'edit', workspaceId: wsItem.workspaceId, serverId: 'a1b2c3d4' },
  })
  let tree = harness.settle('mf02', render)
  assert.match(textOf(tree), /Full remote folder list is unavailable/)
  assert.equal(findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Add folder')[0].props.disabled, true)
  assert.equal(findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Remove')[0].props.disabled, true)
  assert.equal(checkCalls.length, 0, 'must not run check-resources on fallback path')

  const input = findNodes(tree, (n) => n.type === 'input' && n.props.placeholder === 'Enter workspace name')[0]
  input.props.onChange({ target: { value: 'Typed Title' } })
  tree = harness.settle('mf02', render)

  // Save rename while env is still absent -> must omit resources
  findNodes(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flushAsync()
  assert.equal(editCalls.length, 1)
  assert.equal(editCalls[0].title, 'Typed Title')
  assert.equal('resources' in editCalls[0], false)
  harness.unmount('mf02')

  // Now test late-arriving environment preserving typed title
  envs = []
  let tree2 = harness.settle('mf02-late', render)
  findNodes(tree2, (n) => n.type === 'input' && n.props.placeholder === 'Enter workspace name')[0].props.onChange({ target: { value: 'Keep This Title' } })
  tree2 = harness.settle('mf02-late', render)
  envs = [{
    environmentId: 'zr~a1b2c3d4~env-1',
    resources: [
      { kind: 'dir', path: '/home/dev/site' },
      { kind: 'dir', path: '/shared' },
    ],
  }]
  tree2 = harness.settle('mf02-late', render)
  assert.equal(findNodes(tree2, (n) => n.type === 'input' && n.props.placeholder === 'Enter workspace name')[0].props.value, 'Keep This Title')
  const folderRows = findNodes(tree2, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
  assert.deepEqual(folderRows.map((row) => findNodes(row, (n) => n.props?.className === 'zr-ws-folderPath')[0].props.title), ['/home/dev/site', '/shared'])
  assert.equal(findNodes(tree2, (n) => n.type === 'button' && textOf(n) === 'Add folder')[0].props.disabled, false)
  assert.equal(findNodes(tree2, (n) => n.type === 'button' && textOf(n) === 'Set as primary')[0].props.disabled, true)
  assert.equal(checkCalls.length, 1)
  assert.deepEqual(checkCalls[0], [{ kind: 'dir', path: '/home/dev/site' }, { kind: 'dir', path: '/shared' }])
  await flushAsync()
  tree2 = harness.settle('mf02-late', render)
  assert.equal(findNodes(tree2, (n) => n.type === 'button' && textOf(n) === 'Set as primary')[0].props.disabled, false)
  harness.unmount('mf02-late')
})

test('MF-03: Delete modal unlocks on capability drop during deleting and awaiting-follow-remove, and ignores workspace object churn', async (t) => {
  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { RemoteWorkspaceModals } = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const tFn = makeTranslator('en')

  const onlineSnap = {
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      servers: {
        a1b2c3d4: { state: 'online', versionMismatch: false, serverName: 'Studio', bridgedPlugins: [], capabilities: ['workspace/manage'] },
      },
      hasServersMap: true,
      asOf: 1,
    },
  }
  const offlineSnap = {
    ready: true,
    view: {
      state: 'offline',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      servers: {
        a1b2c3d4: { state: 'offline', versionMismatch: false, serverName: 'Studio', bridgedPlugins: [], capabilities: [] },
      },
      hasServersMap: true,
      asOf: 2,
    },
  }

  // Case A: drop during deleting resets phase and unlocks close
  const delDeferred = createDeferred()
  let delSignal
  const storeA = createFakeStatusStore(onlineSnap)
  const apiA = {
    fsList: async () => ({ path: '/', home: '/', crumbs: [], entries: [], truncated: false }),
    fsMkdir: async () => '/new',
    workspaceCreate: async () => ({ ok: true, created: true, workspace: {}, virtualSessionId: null }),
    workspaceCheckResources: async () => ({ ok: true, unavailable: [] }),
    workspaceEdit: async () => ({ ok: true, renamed: false, foldersUpdated: false }),
    workspaceDelete: async (_s, _w, signal) => {
      delSignal = signal
      return delDeferred.promise
    },
  }
  const renderA = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [{ workspaceId: 'zr~a1b2c3d4~ws-1', title: 'Studio · App', path: '/a' }] }),
    useEnvironments: (sel) => sel([]),
    openSession: () => {},
    statusStore: storeA,
    api: apiA,
    t: tFn,
    initialRequest: { mode: 'delete', workspaceId: 'zr~a1b2c3d4~ws-1', serverId: 'a1b2c3d4' },
  })
  let treeA = harness.settle('mf03-a', renderA)
  findNodes(treeA, (n) => n.type === 'button' && n.props['data-variant'] === 'danger')[0].props.onClick()
  treeA = harness.settle('mf03-a', renderA)
  assert.equal(findNodes(treeA, (n) => n.props?.dialogProps?.['data-zen-remote'] === 'ws-manage-modal')[0].props.closeDisabled, true)
  storeA.setSnapshot(offlineSnap)
  treeA = harness.settle('mf03-a', renderA)
  assert.equal(delSignal.aborted, true)
  assert.equal(findNodes(treeA, (n) => n.props?.dialogProps?.['data-zen-remote'] === 'ws-manage-modal')[0].props.closeDisabled, false)
  assert.equal(findNodes(treeA, (n) => n.type === 'button' && textOf(n) === 'Cancel')[0].props.disabled, false)
  harness.unmount('mf03-a')

  // Case B: drop during awaiting-follow-remove keeps close unlocked AND timer fires without reset on workspace churn
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  const scheduled = []
  let clearedCount = 0
  let nextTimerId = 1
  globalThis.setTimeout = (fn, ms) => {
    const entry = { id: nextTimerId++, fn, ms, cleared: false }
    scheduled.push(entry)
    return entry.id
  }
  globalThis.clearTimeout = (id) => {
    const hit = scheduled.find((e) => e.id === id)
    if (hit && hit.ms === 3000) {
      hit.cleared = true
      clearedCount += 1
    }
  }
  t.after(() => {
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  })

  const storeB = createFakeStatusStore(onlineSnap)
  let wsRow = { workspaceId: 'zr~a1b2c3d4~ws-2', title: 'Studio · App', path: '/a' }
  const apiB = {
    ...apiA,
    workspaceDelete: async () => ({ ok: true, deleted: true }),
  }
  const renderB = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [wsRow] }),
    useEnvironments: (sel) => sel([]),
    openSession: () => {},
    statusStore: storeB,
    api: apiB,
    t: tFn,
    deleteFollowTimeoutMs: 3000,
    initialRequest: { mode: 'delete', workspaceId: 'zr~a1b2c3d4~ws-2', serverId: 'a1b2c3d4' },
  })
  let treeB = harness.settle('mf03-b', renderB)
  findNodes(treeB, (n) => n.type === 'button' && n.props['data-variant'] === 'danger')[0].props.onClick()
  await new Promise((r) => prevSetTimeout(r, 0))
  treeB = harness.settle('mf03-b', renderB)
  const followTimers = () => scheduled.filter((e) => e.ms === 3000)
  assert.equal(followTimers().length, 1)

  // Replace workspace object with same ID -> must NOT clear/reset timer
  wsRow = { workspaceId: 'zr~a1b2c3d4~ws-2', title: 'Studio · App (refreshed)', path: '/a' }
  treeB = harness.settle('mf03-b', renderB)
  assert.equal(clearedCount, 0)
  assert.equal(followTimers().length, 1)

  // Drop capability during awaiting-follow-remove -> modal becomes closable, timer stays alive & closes modal
  storeB.setSnapshot(offlineSnap)
  treeB = harness.settle('mf03-b', renderB)
  assert.equal(findNodes(treeB, (n) => n.props?.dialogProps?.['data-zen-remote'] === 'ws-manage-modal')[0].props.closeDisabled, false)
  assert.equal(findNodes(treeB, (n) => n.type === 'button' && textOf(n) === 'Cancel')[0].props.disabled, false)
  assert.equal(clearedCount, 0, 'capability drop must not clear delete follow timer')
  followTimers()[0].fn()
  treeB = harness.settle('mf03-b', renderB)
  assert.equal(treeB, null, 'follow timer must still close modal after capability drop')
  harness.unmount('mf03-b')
})

test('MF-05 & MF-06: DirectoryBrowser callbacks stay stable across status polls and fsMkdir aborts on drop/close/switch/disappear', async () => {
  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { RemoteWorkspaceModals } = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const { CompactRemoteDirectoryBrowser } = load('client/workspace-manage/CompactRemoteDirectoryBrowser.tsx')
  const tFn = makeTranslator('en')

  const makeSnap = (asOf, extraServers = {}) => ({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Alpha',
      closed: {},
      bridgedPlugins: [],
      servers: {
        aaaa1111: { state: 'online', versionMismatch: false, serverName: 'Alpha', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
        ...extraServers,
      },
      hasServersMap: true,
      asOf,
    },
  })

  const store = createFakeStatusStore(makeSnap(1, {
    bbbb2222: { state: 'online', versionMismatch: false, serverName: 'Beta', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
  }))
  let fsListCalls = 0
  const mkdirSignals = []
  const api = {
    fsList: async () => {
      fsListCalls += 1
      return { path: '/home/dev', home: '/home/dev', crumbs: [], entries: [], truncated: false }
    },
    fsMkdir: async (_s, _i, signal) => {
      mkdirSignals.push(signal)
      return createDeferred().promise
    },
    workspaceCreate: async () => ({ ok: true, created: true, workspace: {}, virtualSessionId: null }),
    workspaceCheckResources: async () => ({ ok: true, unavailable: [] }),
    workspaceEdit: async () => ({ ok: true, renamed: false, foldersUpdated: false }),
    workspaceDelete: async () => ({ ok: true, deleted: true }),
  }

  let latestProps = null
  let prevListDir
  const MockBrowser = (props) => {
    latestProps = props
    harness.fakeReact.useEffect(() => {
      void props.listDirectory(undefined)
    }, [props.open, props.listDirectory])
    return { type: 'mock-browser', props }
  }

  const renderCreate = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession: () => {},
    statusStore: store,
    api,
    t: tFn,
    initialRequest: { mode: 'create', serverId: 'aaaa1111' },
    renderFactorySlot: (_name, props) => {
      latestProps = props
      return { type: MockBrowser, props }
    },
  })
  const settleWithMockBrowser = (id, renderFn) => {
    let tree
    for (let i = 0; i < 3; i += 1) {
      tree = harness.settle(id, renderFn, 1)
      const slotNode = findNodes(tree, (n) => n.type === MockBrowser)[0]
      if (slotNode) {
        harness.settle(`${id}-browser`, () => MockBrowser(slotNode.props), 1)
      }
    }
    return tree
  }

  let tree = settleWithMockBrowser('mf05', renderCreate)
  findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Browse remote folder…')[0].props.onClick()
  tree = settleWithMockBrowser('mf05', renderCreate)
  assert.equal(fsListCalls, 1)
  prevListDir = latestProps.listDirectory
  const prevCreateDir = latestProps.createDirectory
  const prevOnOpen = latestProps.onOpen
  const prevOnClose = latestProps.onClose

  // Simulate 15s statusStore poll with brand-new view object
  store.setSnapshot(makeSnap(2, {
    bbbb2222: { state: 'online', versionMismatch: false, serverName: 'Beta', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
  }))
  settleWithMockBrowser('mf05', renderCreate)
  assert.equal(latestProps.listDirectory, prevListDir)
  assert.equal(latestProps.createDirectory, prevCreateDir)
  assert.equal(latestProps.onOpen, prevOnOpen)
  assert.equal(latestProps.onClose, prevOnClose)
  assert.equal(fsListCalls, 1, 'status poll must not re-trigger DirectoryBrowser listDirectory')

  // MF-06a: capability drop aborts fsMkdir
  void latestProps.createDirectory('/home/dev', 'a')
  assert.equal(mkdirSignals[0].aborted, false)
  store.setSnapshot({
    ready: true,
    view: {
      state: 'offline',
      versionMismatch: false,
      serverName: 'Alpha',
      closed: {},
      bridgedPlugins: [],
      servers: {
        aaaa1111: { state: 'offline', versionMismatch: false, serverName: 'Alpha', bridgedPlugins: [], capabilities: [] },
        bbbb2222: { state: 'online', versionMismatch: false, serverName: 'Beta', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
      },
      hasServersMap: true,
      asOf: 3,
    },
  })
  tree = settleWithMockBrowser('mf05', renderCreate)
  assert.equal(mkdirSignals[0].aborted, true)

  // MF-06b: server switch aborts fsMkdir
  store.setSnapshot(makeSnap(4, {
    bbbb2222: { state: 'online', versionMismatch: false, serverName: 'Beta', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
  }))
  tree = settleWithMockBrowser('mf05', renderCreate)
  findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Browse remote folder…')[0].props.onClick()
  tree = settleWithMockBrowser('mf05', renderCreate)
  void latestProps.createDirectory('/home/dev', 'b')
  assert.equal(mkdirSignals[1].aborted, false)
  findNodes(tree, (n) => n.type === 'select')[0].props.onChange({ target: { value: 'bbbb2222' } })
  tree = settleWithMockBrowser('mf05', renderCreate)
  assert.equal(mkdirSignals[1].aborted, true)

  // MF-06c: modal close aborts fsMkdir
  findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Browse remote folder…')[0].props.onClick()
  tree = settleWithMockBrowser('mf05', renderCreate)
  void latestProps.createDirectory('/home/dev', 'c')
  assert.equal(mkdirSignals[2].aborted, false)
  findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Cancel')[0].props.onClick()
  tree = settleWithMockBrowser('mf05', renderCreate)
  assert.equal(mkdirSignals[2].aborted, true)
  harness.unmount('mf05-browser')
  harness.unmount('mf05')

  // MF-06d: workspace disappearance aborts fsMkdir in Edit mode
  let editItems = [{ workspaceId: 'zr~aaaa1111~ws-1', title: 'Alpha · Site', path: '/home/dev/site', defaultEnvironmentId: 'env-1' }]
  const editEnvs = [{ environmentId: 'env-1', resources: [{ kind: 'dir', path: '/home/dev/site' }] }]
  const storeEdit = createFakeStatusStore(makeSnap(5))
  let editBrowserProps = null
  const renderEdit = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: editItems }),
    useEnvironments: (sel) => sel(editEnvs),
    openSession: () => {},
    statusStore: storeEdit,
    api,
    t: tFn,
    initialRequest: { mode: 'edit', workspaceId: 'zr~aaaa1111~ws-1', serverId: 'aaaa1111' },
    renderFactorySlot: (_name, props) => {
      editBrowserProps = props
      return { type: 'stub', props }
    },
  })
  let editTree = harness.settle('mf06-edit', renderEdit)
  findNodes(editTree, (n) => n.type === 'button' && textOf(n) === 'Add folder')[0].props.onClick()
  editTree = harness.settle('mf06-edit', renderEdit)
  void editBrowserProps.createDirectory('/home/dev', 'd')
  assert.equal(mkdirSignals[3].aborted, false)
  editItems = []
  harness.settle('mf06-edit', renderEdit)
  assert.equal(mkdirSignals[3].aborted, true)
  harness.unmount('mf06-edit')

  // MF-06e: CompactRemoteDirectoryBrowser discards late mkdir resolution after close/reopen
  const mkdirDef = createDeferred()
  let listCalls = 0
  let browserOpen = true
  const renderCompact = () => CompactRemoteDirectoryBrowser({
    open: browserOpen,
    busy: false,
    listDirectory: async () => {
      listCalls += 1
      return { path: '/home/dev', home: '/home/dev', crumbs: [], entries: [], truncated: false }
    },
    createDirectory: async () => mkdirDef.promise,
    onOpen: () => {},
    onClose: () => {},
    t: tFn,
  })
  let cTree = harness.settle('mf06-compact', renderCompact)
  await flushAsync()
  cTree = harness.settle('mf06-compact', renderCompact)
  findNodes(cTree, (n) => n.type === 'button' && textOf(n) === 'New folder')[0].props.onClick()
  cTree = harness.settle('mf06-compact', renderCompact)
  findNodes(cTree, (n) => n.type === 'input' && n.props.placeholder === 'New folder name')[0].props.onChange({ target: { value: 'late' } })
  cTree = harness.settle('mf06-compact', renderCompact)
  findNodes(cTree, (n) => n.type === 'form' && n.props.className === 'zr-dir-mkdir')[0].props.onSubmit({ preventDefault() {} })
  const callsBeforeClose = listCalls
  browserOpen = false
  harness.settle('mf06-compact', renderCompact)
  mkdirDef.resolve('/home/dev/late')
  await flushAsync()
  assert.equal(listCalls, callsBeforeClose, 'late mkdir resolution after close must not reload directory')
  harness.unmount('mf06-compact')
})

test('MF-07: Submitting Edit aborts in-flight check-resources so late pre-check cannot wipe invalidPaths', async () => {
  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { RemoteWorkspaceModals } = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const tFn = makeTranslator('en')
  const checkDeferred = createDeferred()
  let checkSignal
  const store = createFakeStatusStore({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      servers: {
        a1b2c3d4: { state: 'online', versionMismatch: false, serverName: 'Studio', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
      },
      hasServersMap: true,
      asOf: 1,
    },
  })
  const wsItem = { workspaceId: 'zr~a1b2c3d4~ws-1', title: 'Studio · App', path: '/good', defaultEnvironmentId: 'env-1' }
  const envs = [{ environmentId: 'env-1', resources: [{ kind: 'dir', path: '/good' }] }]
  const api = {
    fsList: async () => ({ path: '/', home: '/', crumbs: [], entries: [], truncated: false }),
    fsMkdir: async () => '/new',
    workspaceCreate: async () => ({ ok: true, created: true, workspace: {}, virtualSessionId: null }),
    workspaceCheckResources: async (_s, _w, _r, signal) => {
      checkSignal = signal
      return checkDeferred.promise
    },
    workspaceEdit: async () => ({
      ok: false,
      renamed: false,
      foldersUpdated: false,
      error: {
        code: 'workspace/environment-resources-invalid',
        message: 'Invalid folder',
        invalidPaths: ['/bad'],
      },
    }),
    workspaceDelete: async () => ({ ok: true, deleted: true }),
  }
  const render = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [wsItem] }),
    useEnvironments: (sel) => sel(envs),
    openSession: () => {},
    statusStore: store,
    api,
    t: tFn,
    initialRequest: { mode: 'edit', workspaceId: wsItem.workspaceId, serverId: 'a1b2c3d4' },
    renderFactorySlot: (_name, props) => ({ type: 'stub', props }),
  })
  let tree = harness.settle('mf07', render)
  assert.equal(checkSignal.aborted, false)

  findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Add folder')[0].props.onClick()
  tree = harness.settle('mf07', render)
  findNodes(tree, (n) => typeof n.props?.onOpen === 'function')[0].props.onOpen('/bad')
  tree = harness.settle('mf07', render)
  const preCheckSignal = checkSignal
  assert.equal(preCheckSignal.aborted, false)

  findNodes(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  assert.equal(preCheckSignal.aborted, true, 'submitting edit must abort in-flight check-resources')
  await flushAsync()
  tree = harness.settle('mf07', render)
  assert.equal(findNodes(tree, (n) => n.type === 'li' && n.props['data-unavailable'] === 'true').length, 1)

  checkDeferred.resolve({ ok: true, unavailable: [] })
  await flushAsync()
  tree = harness.settle('mf07', render)
  assert.equal(findNodes(tree, (n) => n.type === 'li' && n.props['data-unavailable'] === 'true').length, 1, 'late empty check must not wipe invalidPaths')
  harness.unmount('mf07')
})

test('MF-08: CompactRemoteDirectoryBrowser handles nav failure, showHidden uncheck, loading mkdir guard, and virtual root', async () => {
  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { CompactRemoteDirectoryBrowser } = load('client/workspace-manage/CompactRemoteDirectoryBrowser.tsx')
  const tFn = makeTranslator('en')

  let nextListImpl = async () => ({
    path: '/home/dev',
    home: '/home/dev',
    crumbs: [{ name: 'dev', path: '/home/dev', hidden: false }],
    entries: [
      { name: '.secret', path: '/home/dev/.secret', hidden: true },
      { name: 'app', path: '/home/dev/app', hidden: false },
    ],
    truncated: false,
  })
  let mkdirCalls = 0
  const opened = []
  const render = () => CompactRemoteDirectoryBrowser({
    open: true,
    busy: false,
    listDirectory: (p, signal) => nextListImpl(p, signal),
    createDirectory: async (parent, name) => {
      mkdirCalls += 1
      return `${parent}/${name}`
    },
    onOpen: (p) => opened.push(p),
    onClose: () => {},
    t: tFn,
  })

  let tree = harness.settle('mf08', render)
  await flushAsync()
  tree = harness.settle('mf08', render)

  // 2. Unchecking showHidden clears selected hidden entry
  findNodes(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: true } })
  tree = harness.settle('mf08', render)
  const hiddenBtn = findNodes(tree, (n) => n.type === 'button' && textOf(n) === '.secret')[0]
  hiddenBtn.props.onClick()
  tree = harness.settle('mf08', render)
  assert.equal(findNodes(tree, (n) => n.type === 'li' && n.props['data-selected'] === 'true').length, 1)
  findNodes(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange({ target: { checked: false } })
  tree = harness.settle('mf08', render)
  findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Open')[0].props.onClick()
  assert.deepEqual(opened, ['/home/dev'], 'unchecking showHidden must clear hidden selection')

  // 1. Failed manual path navigation disables Open and never emits stale directory
  nextListImpl = async () => {
    throw Object.assign(new Error('No such directory'), { rpcError: { code: 'not-found', message: 'No such directory' } })
  }
  findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Edit path')[0].props.onClick()
  tree = harness.settle('mf08', render)
  findNodes(tree, (n) => n.type === 'input' && n.props.placeholder === 'Enter remote absolute path')[0].props.onChange({ target: { value: '/nope' } })
  tree = harness.settle('mf08', render)
  findNodes(tree, (n) => n.type === 'form' && n.props.className === 'zr-dir-pathForm')[0].props.onSubmit({ preventDefault() {} })
  await flushAsync()
  tree = harness.settle('mf08', render)
  assert.match(textOf(tree), /No such directory/)
  const openAfterFail = findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Open')[0]
  assert.equal(openAfterFail.props.disabled, true)
  openAfterFail.props.onClick()
  assert.equal(opened.length, 1)
  const newFolderAfterFail = findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'New folder')[0]
  assert.equal(newFolderAfterFail.props.disabled, true, 'navigation failure must also disable New folder')
  assert.equal(findNodes(tree, (n) => n.type === 'form' && n.props.className === 'zr-dir-mkdir').length, 0)
  assert.equal(mkdirCalls, 0)

  // 3. Loading guard disables New folder and blocks mkdir submission
  const slowLoad = createDeferred()
  nextListImpl = async () => slowLoad.promise
  findNodes(tree, (n) => n.type === 'form' && n.props.className === 'zr-dir-pathForm')[0].props.onSubmit({ preventDefault() {} })
  tree = harness.settle('mf08', render)
  assert.equal(findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'New folder')[0].props.disabled, true)
  slowLoad.resolve({
    path: '/home/dev',
    home: '/home/dev',
    crumbs: [{ name: 'dev', path: '/home/dev', hidden: false }],
    entries: [{ name: 'sub', path: '/home/dev/sub', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  tree = harness.settle('mf08', render)
  findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'New folder')[0].props.onClick()
  tree = harness.settle('mf08', render)
  findNodes(tree, (n) => n.type === 'input' && n.props.placeholder === 'New folder name')[0].props.onChange({ target: { value: 'blocked' } })
  const slowEnter = createDeferred()
  nextListImpl = async () => slowEnter.promise
  findNodes(tree, (n) => n.type === 'button' && n.props.className === 'zr-dir-entryEnter')[0].props.onClick()
  tree = harness.settle('mf08', render)
  const mkdirForm = findNodes(tree, (n) => n.type === 'form' && n.props.className === 'zr-dir-mkdir')[0]
  assert.equal(findNodes(mkdirForm, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, true)
  mkdirForm.props.onSubmit({ preventDefault() {} })
  assert.equal(mkdirCalls, 0)

  // 4. Multi-root virtual root disables New folder and disables Open until a child root is selected
  slowEnter.resolve({
    path: '',
    home: '',
    crumbs: [],
    entries: [{ name: 'data', path: '/mnt/data', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  tree = harness.settle('mf08', render)
  assert.equal(findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'New folder')[0].props.disabled, true)
  assert.equal(findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Open')[0].props.disabled, true)
  findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'data')[0].props.onClick()
  tree = harness.settle('mf08', render)
  const openRootBtn = findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Open')[0]
  assert.equal(openRootBtn.props.disabled, false)
  openRootBtn.props.onClick()
  assert.deepEqual(opened, ['/home/dev', '/mnt/data'])
  harness.unmount('mf08')
})

test('MF-10: workspace-manage CSS meets WCAG 2.2 AA contrast ratios across light and dark hover, placeholder, badge, and error tokens', () => {
  const { WORKSPACE_MANAGE_CSS } = pureLoad('client/styles/workspace-manage.css.ts')
  const parseHex = (hex) => {
    const clean = hex.replace('#', '')
    return [parseInt(clean.slice(0, 2), 16), parseInt(clean.slice(2, 4), 16), parseInt(clean.slice(4, 6), 16)]
  }
  const lum = (rgb) => {
    const c = rgb.map((v) => {
      const s = v / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  }
  const ratio = (a, b) => {
    const l1 = lum(parseHex(a))
    const l2 = lum(parseHex(b))
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
  }

  assert.match(WORKSPACE_MANAGE_CSS, /\.zr-ws-btn:not\(\[data-variant="primary"\]\):not\(\[data-variant="danger"\]\):hover:not\(:disabled\)/)
  assert.match(WORKSPACE_MANAGE_CSS, /\.zr-dir-btn:not\(\[data-variant="primary"\]\):not\(\[data-variant="danger"\]\):hover:not\(:disabled\)/)
  assert.match(WORKSPACE_MANAGE_CSS, /body\[data-ds-dark-theme\] \[data-zen-remote="ws-manage-modal"\]/)
  assert.match(WORKSPACE_MANAGE_CSS, /html\[data-ds-theme-source="dark"\] \[data-zen-remote="ws-manage-modal"\]/)
  assert.match(WORKSPACE_MANAGE_CSS, /@media \(prefers-color-scheme: dark\)/)
  assert.match(WORKSPACE_MANAGE_CSS, /:root:not\(\[data-ds-theme-source="light"\]\) \[data-zen-remote="ws-manage-modal"\]/)
  assert.match(WORKSPACE_MANAGE_CSS, /html\[data-ds-theme-source="light"\] \[data-zen-remote="ws-manage-modal"\]/)
  assert.doesNotMatch(WORKSPACE_MANAGE_CSS, /:has\(/)
  assert.doesNotMatch(WORKSPACE_MANAGE_CSS, />/)

  assert.ok(ratio('#2342a6', '#ffffff') >= 4.5, 'light primary hover')
  assert.ok(ratio('#2e50bf', '#ffffff') >= 4.5, 'dark primary hover')
  assert.ok(ratio('#9f2c2c', '#ffffff') >= 4.5, 'light danger hover')
  assert.ok(ratio('#a12b2b', '#ffffff') >= 4.5, 'dark danger hover')
  assert.ok(ratio('#4d5664', '#f5f6f8') >= 4.5, 'light placeholder')
  assert.ok(ratio('#b3bac4', '#181b20') >= 4.5, 'dark placeholder')
  assert.ok(ratio('#2f55c6', '#ffffff') >= 4.5, 'light primary badge')
  assert.ok(ratio('#2e50bf', '#ffffff') >= 4.5, 'dark primary badge')
  assert.ok(ratio('#b91c1c', '#f5f6f8') >= 4.5, 'light error text')
  assert.ok(ratio('#fca5a5', '#282d36') >= 4.5, 'dark error text on elevated folder row')
})

test('MF-11 & MF-12: fsList/fsMkdir wrap network errors with rpcError while preserving AbortError, and ZH copy is accurate', async () => {
  const networkErr = new TypeError('Failed to fetch')
  const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' })
  const netApi = wsManage.createRemoteWorkspaceApi(async () => { throw networkErr })
  await assert.rejects(
    () => netApi.fsList('a1b2c3d4'),
    (err) => err.message === 'Failed to fetch' && err.rpcError?.code === 'network-error' && err.rpcError?.message === 'Failed to fetch',
  )
  await assert.rejects(
    () => netApi.fsMkdir('a1b2c3d4', { path: '/tmp', name: 'sub' }),
    (err) => err.message === 'Failed to fetch' && err.rpcError?.code === 'network-error' && err.rpcError?.message === 'Failed to fetch',
  )

  const abortApi = wsManage.createRemoteWorkspaceApi(async () => { throw abortErr })
  await assert.rejects(
    () => abortApi.fsList('a1b2c3d4'),
    (err) => err === abortErr,
  )
  await assert.rejects(
    () => abortApi.fsMkdir('a1b2c3d4', { path: '/tmp', name: 'sub' }),
    (err) => err === abortErr,
  )

  const ac = new AbortController()
  ac.abort()
  const nonAbortAfterSignal = new TypeError('socket closed')
  const abortedSignalApi = wsManage.createRemoteWorkspaceApi(async () => { throw nonAbortAfterSignal })
  await assert.rejects(
    () => abortedSignalApi.fsList('a1b2c3d4', {}, ac.signal),
    (err) => err === nonAbortAfterSignal,
  )

  const bodyAbortErr = Object.assign(new Error('Body read aborted'), { name: 'AbortError' })
  const bodyAbortApi = wsManage.createRemoteWorkspaceApi(async () => ({
    status: 200,
    ok: true,
    async json() { throw bodyAbortErr },
  }))
  await assert.rejects(
    () => bodyAbortApi.fsList('a1b2c3d4'),
    (err) => err === bodyAbortErr,
  )
  await assert.rejects(
    () => bodyAbortApi.fsMkdir('a1b2c3d4', { path: '/tmp', name: 'sub' }),
    (err) => err === bodyAbortErr,
  )

  const bodyNetErr = new TypeError('body stream terminated')
  const bodyNetApi = wsManage.createRemoteWorkspaceApi(async () => ({
    status: 200,
    ok: true,
    async json() { throw bodyNetErr },
  }))
  await assert.rejects(
    () => bodyNetApi.fsList('a1b2c3d4'),
    (err) => err.rpcError?.code === 'network-error' && err.rpcError?.message === 'body stream terminated',
  )
  await assert.rejects(
    () => bodyNetApi.fsMkdir('a1b2c3d4', { path: '/tmp', name: 'sub' }),
    (err) => err.rpcError?.code === 'network-error' && err.rpcError?.message === 'body stream terminated',
  )

  const malformedJsonApi = wsManage.createRemoteWorkspaceApi(async () => ({
    status: 502,
    ok: false,
    async json() { throw new SyntaxError('Unexpected token <') },
  }))
  await assert.rejects(
    () => malformedJsonApi.fsList('a1b2c3d4'),
    (err) => err.rpcError?.code === 'http-502',
  )

  assert.equal(locales.zh['wsManage.createExistingNotice'], '该目录已存在对应工作区，无需重复创建。')
  assert.equal(locales.zh['wsManage.createExistingNotice'].includes('已为你打开'), false)
  assert.ok(locales.zh['wsManage.foldersReadOnlyNotice'].length > 0)
  assert.ok(locales.en['wsManage.foldersReadOnlyNotice'].length > 0)
})

test('Unit 5: createLocalTypertDirectoryApi sends Typert envelopes, extracts { path }, preserves AbortError, and wraps network errors', async () => {
  const wsManage = createTsLoader()('client-data/workspace-manage.ts')
  const calls = []
  const listing = {
    path: '/Users/alice/projects',
    home: '/Users/alice',
    crumbs: [{ name: 'alice', path: '/Users/alice', hidden: false }],
    entries: [{ name: 'app', path: '/Users/alice/projects/app', hidden: false }],
    truncated: false,
  }
  const okApi = wsManage.createLocalTypertDirectoryApi(async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, body, cache: init.cache })
    if (url === '/api/directoryPicker/list') {
      return {
        status: 200,
        ok: true,
        async json() { return { type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: listing } } },
      }
    }
    return {
      status: 200,
      ok: true,
      async json() { return { type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { path: '/Users/alice/projects/new' } } } },
    }
  })

  assert.deepEqual(await okApi.fsList('/Users/alice/projects'), listing)
  assert.equal(calls[0].url, '/api/directoryPicker/list')
  assert.equal(calls[0].cache, 'no-store')
  assert.equal(calls[0].body.type, 'client-request')
  assert.equal(typeof calls[0].body.rpcId, 'string')
  assert.ok(calls[0].body.rpcId.length > 0)
  assert.equal(calls[0].body.method, 'directoryPicker/list')
  assert.deepEqual(calls[0].body.payload.args, { path: '/Users/alice/projects' })

  assert.equal(await okApi.fsMkdir('/Users/alice/projects', 'new'), '/Users/alice/projects/new')
  assert.equal(calls[1].url, '/api/directoryPicker/createDirectory')
  assert.equal(calls[1].body.type, 'client-request')
  assert.equal(typeof calls[1].body.rpcId, 'string')
  assert.ok(calls[1].body.rpcId.length > 0)
  assert.equal(calls[1].body.method, 'directoryPicker/createDirectory')
  assert.deepEqual(calls[1].body.payload.args, { path: '/Users/alice/projects', name: 'new' })

  const rpcErrApi = wsManage.createLocalTypertDirectoryApi(async () => ({
    status: 200,
    ok: true,
    async json() {
      return {
        type: 'server-response',
        rpcId: 'x',
        result: { ok: false, error: { code: 'directory-picker/unreadable', message: 'denied' } },
      }
    },
  }))
  await assert.rejects(
    () => rpcErrApi.fsList('/secret'),
    (err) => err.rpcError?.code === 'directory-picker/unreadable' && err.rpcError?.message === 'denied',
  )

  const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' })
  const abortApi = wsManage.createLocalTypertDirectoryApi(async () => { throw abortErr })
  await assert.rejects(() => abortApi.fsList('/tmp'), (err) => err === abortErr)
  await assert.rejects(() => abortApi.fsMkdir('/tmp', 'a'), (err) => err === abortErr)

  const netErrApi = wsManage.createLocalTypertDirectoryApi(async () => { throw new TypeError('offline') })
  await assert.rejects(
    () => netErrApi.fsList('/tmp'),
    (err) => err.rpcError?.code === 'network-error' && err.rpcError?.message === 'offline',
  )
  await assert.rejects(
    () => netErrApi.fsMkdir('/tmp', 'a'),
    (err) => err.rpcError?.code === 'network-error' && err.rpcError?.message === 'offline',
  )
})

test('Unit 5: createLocalWorkspaceApi covers create/rename-warn, checkResources, two-phase edit, and active-session delete refusal', async () => {
  const wsManage = createTsLoader()('client-data/workspace-manage.ts')
  let unavailableSet = new Set(['/gone'])
  const calls = []
  const localApi = wsManage.createLocalWorkspaceApi({
    list: { getSnapshot: () => ({ phase: 'ready', items: [] }) },
    async create(input) {
      calls.push(['create', input])
      return { workspaceId: 'ws-local-1', title: 'proj', path: input.path, defaultEnvironmentId: 'env-1' }
    },
    async rename(id, title) {
      calls.push(['rename', id, title])
      if (title === 'fail-rename') throw Object.assign(new Error('rename blocked'), { rpcError: { code: 'bad', message: 'rename blocked' } })
    },
    async checkResources(resources) {
      calls.push(['checkResources', resources])
    },
    unavailableDirectories: { getSnapshot: () => unavailableSet },
    async updateEnvironment(envId, resources) {
      calls.push(['updateEnvironment', envId, resources])
      throw Object.assign(new Error('invalid dir'), {
        rpcError: { code: 'workspace/environment-resources-invalid', message: 'invalid dir', details: { invalidPaths: ['/bad'] } },
      })
    },
    async delete(id) {
      calls.push(['delete', id])
      throw Object.assign(new Error('active'), {
        rpcError: { code: 'workspace/sessions-active', message: 'busy', details: { activeSessions: [{ id: 's1', title: 'Run' }] } },
      })
    },
  }, async () => ({ status: 500, ok: false, async json() { return {} } }))

  const created = await localApi.workspaceCreate({ path: '/work/proj', title: 'fail-rename' })
  assert.equal(created.ok, true)
  assert.equal(created.renameError, 'rename blocked')

  const checked = await localApi.workspaceCheckResources([{ kind: 'dir', path: '/ok' }, { kind: 'dir', path: '/gone' }])
  assert.deepEqual(checked, { ok: true, unavailable: ['/gone'] })

  const edited = await localApi.workspaceEdit({
    workspaceId: 'ws-local-1',
    defaultEnvironmentId: 'env-1',
    title: 'New Name',
    resources: [{ kind: 'dir', path: '/bad' }],
  })
  assert.equal(edited.ok, false)
  assert.equal(edited.renamed, true)
  assert.equal(edited.foldersUpdated, false)
  assert.deepEqual(edited.error.invalidPaths, ['/bad'])

  const deleted = await localApi.workspaceDelete('ws-local-1')
  assert.equal(deleted.ok, false)
  assert.equal(deleted.error.code, 'workspace/sessions-active')
  assert.deepEqual(deleted.error.activeSessions, [{ id: 's1', title: 'Run' }])
})

test('Unit 5: RemoteWorkspaceModals supports local PWA target, live workspaceManage drop locking, Edit->Delete switch, and allowLocal host picker', async (t) => {
  const prevWindow = globalThis.window
  const fakeWindow = createFakeWindow()
  globalThis.window = fakeWindow
  t.after(() => { globalThis.window = prevWindow })

  const reactHarness = createReactHarness()
  const loadTs = createTsLoader({
    react: reactHarness.fakeReact,
    'react/jsx-runtime': reactHarness.fakeJsxRuntime,
  })
  const locales = loadTs('client/locales.ts')
  const modalsMod = loadTs('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const wsManage = loadTs('client-data/workspace-manage.ts')

  const statusStore = Object.assign(
    createFakeStatusStore({
      ready: true,
      view: {
        state: 'online',
        versionMismatch: false,
        serverName: '',
        closed: {},
        bridgedPlugins: [],
        workspaceManage: true,
        hostHome: '/Users/alice',
        servers: {
          s1: { state: 'online', versionMismatch: false, serverName: 'Studio', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
        },
        hasServersMap: true,
        asOf: 1,
      },
    }),
    { refresh: async () => true },
  )

  const localCalls = []
  let deleteResolve
  const localApi = {
    canEditFolders: true,
    async fsList() { return { path: '/Users/alice/app', home: '/Users/alice', crumbs: [], entries: [], truncated: false } },
    async fsMkdir() { return '/Users/alice/app/sub' },
    async workspaceCreate(input) {
      localCalls.push(['create', input])
      return { ok: true, created: true, workspace: { workspaceId: 'ws-local-1' }, virtualSessionId: null }
    },
    async workspaceCheckResources() { return { ok: true, unavailable: [] } },
    async workspaceEdit(input) {
      localCalls.push(['edit', input])
      return { ok: true, renamed: true, foldersUpdated: false }
    },
    workspaceDelete(id, signal) {
      localCalls.push(['delete', id, signal])
      return new Promise((resolve) => { deleteResolve = resolve })
    },
  }

  const workspaces = [{ workspaceId: 'ws-local-1', title: 'Local App', path: '/Users/alice/app', defaultEnvironmentId: 'env-1' }]
  const environments = [{ environmentId: 'env-1', resources: [{ kind: 'dir', path: '/Users/alice/app' }] }]
  const tr = (key, params) => {
    let text = locales.en[key] ?? key
    if (params) {
      for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
    }
    return text
  }

  const renderTree = (props) => reactHarness.settle('m', () => modalsMod.RemoteWorkspaceModals(props), 5)

  // 1. allowLocal with online remote server shows host select including __local__.
  const createTree = renderTree({
    useWorkspaces: (sel) => sel({ items: workspaces }),
    useEnvironments: (sel) => sel(environments),
    openSession() {},
    statusStore,
    localApi,
    viaGateway: false,
    t: tr,
    initialRequest: { mode: 'create', allowLocal: true },
  })
  const hostSelect = findNodes(createTree, (n) => n.type === 'select')[0]
  assert.ok(hostSelect, 'host selector renders when allowLocal and remote servers exist')
  const optionValues = findNodes(hostSelect, (n) => n.type === 'option').map((n) => n.props.value)
  assert.deepEqual(optionValues, [wsManage.LOCAL_HOST_SENTINEL, 's1'])

  // 2. Local Edit modal has Edit->Delete switch button that transitions cleanly to local Delete mode.
  reactHarness.unmount('m')
  const editProps = {
    useWorkspaces: (sel) => sel({ items: workspaces }),
    useEnvironments: (sel) => sel(environments),
    openSession() {},
    statusStore,
    localApi,
    viaGateway: true,
    t: tr,
    initialRequest: { mode: 'edit', target: 'local', workspaceId: 'ws-local-1' },
  }
  renderTree(editProps)
  await Promise.resolve()
  const editTree = renderTree(editProps)
  const switchDeleteBtn = findNodes(editTree, (n) => n.props?.['data-zen-remote'] === 'ws-manage-switch-delete')[0]
  assert.ok(switchDeleteBtn, 'Edit modal exposes secondary Delete switch button')
  assert.equal(switchDeleteBtn.props.disabled, false)
  switchDeleteBtn.props.onClick()
  renderTree(editProps)
  await Promise.resolve()
  const deleteTree = renderTree(editProps)
  const modal = findNodes(deleteTree, (n) => n.props?.dialogProps?.['data-zen-remote'] === 'ws-manage-modal')[0]
  assert.equal(modal.props.dialogProps['data-mode'], 'delete')

  // 3. Live capability drop on viaGateway aborts in-flight delete and locks controls (I-REV-5).
  const confirmDeleteBtn = findNodes(deleteTree, (n) => n.type === 'button' && n.props?.['data-variant'] === 'danger')[0]
  confirmDeleteBtn.props.onClick()
  const signal = localCalls[0][2]
  assert.equal(signal.aborted, false)

  statusStore.setSnapshot({
    ready: true,
    view: { ...statusStore.getSnapshot().view, workspaceManage: false },
  })
  const droppedTree = renderTree(editProps)
  assert.equal(signal.aborted, true, 'live workspaceManage=false aborts in-flight local request')
  const lockedBtn = findNodes(droppedTree, (n) => n.type === 'button' && n.props?.['data-variant'] === 'danger')[0]
  assert.equal(lockedBtn.props.disabled, true)
  deleteResolve?.({ ok: true, deleted: true })
  reactHarness.unmount('m')
})

test('MF-02 & MF-03: local workspaceCreate skips rename for existing workspace and honors AbortSignal across phases', async () => {
  const wsManage = createTsLoader()('client-data/workspace-manage.ts')

  const dupCalls = []
  const dupListApi = wsManage.createLocalWorkspaceApi({
    list: { getSnapshot: () => ({ items: [{ workspaceId: 'ws-existing' }] }) },
    async create(input) {
      dupCalls.push(['create', input])
      return { workspaceId: 'ws-existing', title: 'Keep Original Name' }
    },
    async rename(id, title) { dupCalls.push(['rename', id, title]) },
    async delete(id) { dupCalls.push(['delete', id]) },
  })
  const dupByList = await dupListApi.workspaceCreate({ path: '/work/existing', title: 'Do Not Overwrite' })
  assert.equal(dupByList.ok, true)
  assert.equal(dupByList.created, false)
  assert.equal(dupByList.virtualSessionId, null)
  assert.deepEqual(dupCalls, [['create', { path: '/work/existing' }]])

  const flagCalls = []
  const dupFlagApi = wsManage.createLocalWorkspaceApi({
    async create(input) {
      flagCalls.push(['create', input])
      return { workspaceId: 'ws-flag', title: 'Original', created: false }
    },
    async rename(id, title) { flagCalls.push(['rename', id, title]) },
    async delete(id) { flagCalls.push(['delete', id]) },
  })
  const dupByFlag = await dupFlagApi.workspaceCreate({ path: '/work/flag', title: 'Renamed' })
  assert.equal(dupByFlag.ok, true)
  assert.equal(dupByFlag.created, false)
  assert.deepEqual(flagCalls, [['create', { path: '/work/flag' }]])

  const pendingCalls = []
  const pendingListApi = wsManage.createLocalWorkspaceApi({
    list: { getSnapshot: () => ({ phase: 'pending', items: [] }) },
    async create(input) {
      pendingCalls.push(['create', input])
      return { workspaceId: 'existing-ws', title: 'Original' }
    },
    async rename(id, title) { pendingCalls.push(['rename', id, title]) },
    async delete(id) { pendingCalls.push(['delete', id]) },
  })
  const pendingResult = await pendingListApi.workspaceCreate({ path: '/work/existing', title: 'Should Not Rename' })
  assert.equal(pendingResult.ok, true)
  assert.equal(pendingResult.created, false)
  assert.equal(pendingResult.virtualSessionId, null)
  assert.deepEqual(pendingCalls, [['create', { path: '/work/existing' }]])

  const createAbort = new AbortController()
  const createPhaseCalls = []
  const createAbortApi = wsManage.createLocalWorkspaceApi({
    async create(input) {
      createPhaseCalls.push(['create', input])
      createAbort.abort()
      return { workspaceId: 'ws-new', title: 'New' }
    },
    async rename(id, title) { createPhaseCalls.push(['rename', id, title]) },
    async delete(id) { createPhaseCalls.push(['delete', id]) },
  })
  await assert.rejects(
    () => createAbortApi.workspaceCreate({ path: '/work/new', title: 'Custom' }, createAbort.signal),
    (err) => err.name === 'AbortError',
  )
  assert.deepEqual(createPhaseCalls, [['create', { path: '/work/new' }]])

  const editAbort = new AbortController()
  const editPhaseCalls = []
  const editAbortApi = wsManage.createLocalWorkspaceApi({
    async create(input) { return { workspaceId: 'ws-e', path: input.path } },
    async rename(id, title) {
      editPhaseCalls.push(['rename', id, title])
      editAbort.abort()
    },
    async updateEnvironment(envId, resources) { editPhaseCalls.push(['updateEnvironment', envId, resources]) },
    async delete(id) { editPhaseCalls.push(['delete', id]) },
  })
  await assert.rejects(
    () => editAbortApi.workspaceEdit({
      workspaceId: 'ws-e',
      defaultEnvironmentId: 'env-1',
      title: 'Renamed',
      resources: [{ kind: 'dir', path: '/work/new' }],
    }, editAbort.signal),
    (err) => err.name === 'AbortError',
  )
  assert.deepEqual(editPhaseCalls, [['rename', 'ws-e', 'Renamed']])

  const preAborted = new AbortController()
  preAborted.abort()
  const preCalls = []
  const preAbortApi = wsManage.createLocalWorkspaceApi({
    async create(input) { preCalls.push(['create', input]); return { workspaceId: 'ws-x' } },
    async rename(id, title) { preCalls.push(['rename', id, title]) },
    async checkResources(res) { preCalls.push(['checkResources', res]) },
    unavailableDirectories: { getSnapshot: () => [] },
    async delete(id) { preCalls.push(['delete', id]) },
  })
  await assert.rejects(() => preAbortApi.workspaceCreate({ path: '/a' }, preAborted.signal), (err) => err.name === 'AbortError')
  await assert.rejects(() => preAbortApi.workspaceCheckResources([{ kind: 'dir', path: '/a' }], preAborted.signal), (err) => err.name === 'AbortError')
  await assert.rejects(() => preAbortApi.workspaceEdit({ workspaceId: 'ws-x', title: 'T' }, preAborted.signal), (err) => err.name === 'AbortError')
  await assert.rejects(() => preAbortApi.workspaceDelete('ws-x', preAborted.signal), (err) => err.name === 'AbortError')
  assert.deepEqual(preCalls, [])
})

test('MF-06: RemoteWorkspaceModals requires fresh refresh() resolution before allowing local manage under viaGateway', async (t) => {
  const prevWindow = globalThis.window
  globalThis.window = createFakeWindow()
  t.after(() => { globalThis.window = prevWindow })

  const reactHarness = createReactHarness()
  const loadTs = createTsLoader({
    react: reactHarness.fakeReact,
    'react/jsx-runtime': reactHarness.fakeJsxRuntime,
  })
  const locales = loadTs('client/locales.ts')
  const modalsMod = loadTs('client/workspace-manage/RemoteWorkspaceModals.tsx')

  let resolveRefresh
  const refreshPromise = new Promise((resolve) => { resolveRefresh = resolve })
  const statusStore = Object.assign(
    createFakeStatusStore({
      ready: true,
      view: {
        state: 'online',
        versionMismatch: false,
        serverName: '',
        closed: {},
        bridgedPlugins: [],
        workspaceManage: true,
        servers: {},
        hasServersMap: true,
        asOf: 1,
      },
    }),
    { refresh: () => refreshPromise },
  )
  const localApi = {
    canEditFolders: true,
    async fsList() { return { path: '/a', home: '/a', crumbs: [], entries: [], truncated: false } },
    async fsMkdir() { return '/a/b' },
    async workspaceCreate() { return { ok: true, created: true, workspace: { workspaceId: 'ws-1' }, virtualSessionId: null } },
    async workspaceCheckResources() { return { ok: true, unavailable: [] } },
    async workspaceEdit() { return { ok: true, renamed: true, foldersUpdated: false } },
    async workspaceDelete() { return { ok: true, deleted: true } },
  }
  const props = {
    useWorkspaces: (sel) => sel({ items: [{ workspaceId: 'ws-1', title: 'Local', path: '/a', defaultEnvironmentId: 'env-1' }] }),
    useEnvironments: (sel) => sel([{ environmentId: 'env-1', resources: [{ kind: 'dir', path: '/a' }] }]),
    openSession() {},
    statusStore,
    localApi,
    viaGateway: true,
    t: (key) => locales.en[key] ?? key,
    initialRequest: { mode: 'delete', target: 'local', workspaceId: 'ws-1' },
  }

  const pendingTree = reactHarness.settle('mf06', () => modalsMod.RemoteWorkspaceModals(props), 5)
  const pendingBtn = findNodes(pendingTree, (n) => n.type === 'button' && n.props?.['data-variant'] === 'danger')[0]
  assert.equal(pendingBtn.props.disabled, true, 'cached workspaceManage=true must stay disabled until fresh refresh resolves')

  resolveRefresh(false)
  await Promise.resolve()
  await Promise.resolve()
  const failedTree = reactHarness.settle('mf06', () => modalsMod.RemoteWorkspaceModals(props), 5)
  const failedBtn = findNodes(failedTree, (n) => n.type === 'button' && n.props?.['data-variant'] === 'danger')[0]
  assert.equal(failedBtn.props.disabled, true, 'failed refresh must keep controls disabled')
  reactHarness.unmount('mf06')
})

test('Bug A & B: remote create pins virtualWorkspaceId and closes modal even when openSession throws; delete unpins it', async (t) => {
  const prevWindow = globalThis.window
  globalThis.window = createFakeWindow()
  t.after(() => { globalThis.window = prevWindow })

  const reactHarness = createReactHarness()
  const loadTs = createTsLoader({
    react: reactHarness.fakeReact,
    'react/jsx-runtime': reactHarness.fakeJsxRuntime,
  })
  const locales = loadTs('client/locales.ts')
  const visMod = loadTs('client-data/remote-workspace-visibility.ts')
  const modalsMod = loadTs('client/workspace-manage/RemoteWorkspaceModals.tsx')
  visMod.clearPinnedVisibleRemoteWorkspaces()
  t.after(() => visMod.clearPinnedVisibleRemoteWorkspaces())

  const srv = 'a1b2c3d4'
  const virtWsId = `zr~${srv}~ws-new`
  const virtSessId = `zr~${srv}~sess-new`
  const opened = []
  const statusStore = createFakeStatusStore({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Host A',
      closed: {},
      bridgedPlugins: [],
      servers: {
        [srv]: {
          state: 'online',
          versionMismatch: false,
          serverName: 'Host A',
          bridgedPlugins: [],
          capabilities: ['directory-picker/browse', 'workspace/manage'],
          hostHome: '/Users/dev',
          hostPlatform: 'darwin',
        },
      },
      hasServersMap: true,
      asOf: 1,
    },
  })
  const api = {
    async fsList() { return { path: '/Users/dev/proj', home: '/Users/dev', crumbs: [], entries: [], truncated: false } },
    async fsMkdir() { return '/Users/dev/proj' },
    async workspaceCreate() {
      return { ok: true, created: true, workspace: { workspaceId: 'ws-new' }, virtualWorkspaceId: virtWsId, virtualSessionId: virtSessId }
    },
    async workspaceCheckResources() { return { ok: true, unavailable: [] } },
    async workspaceEdit() { return { ok: true, renamed: true, foldersUpdated: false } },
    async workspaceDelete() { return { ok: true, deleted: true, virtualWorkspaceId: virtWsId } },
  }
  const createProps = {
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession: (id) => {
      opened.push(id)
      throw new Error(`sessions.retain: unknown session ${id}`)
    },
    statusStore,
    api,
    t: (key, params) => {
      let s = locales.en[key] ?? key
      if (params) s = s.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? `{${k}}`))
      return s
    },
    initialRequest: { mode: 'create', serverId: srv },
  }
  let tree = reactHarness.settle('bug-ab-create', () => modalsMod.RemoteWorkspaceModals(createProps), 4)
  findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Browse remote folder…')[0].props.onClick()
  tree = reactHarness.settle('bug-ab-create', () => modalsMod.RemoteWorkspaceModals(createProps), 4)
  const picker = findNodes(tree, (n) => typeof n.props?.onOpen === 'function')[0]
  picker.props.onOpen('/Users/dev/proj')
  tree = reactHarness.settle('bug-ab-create', () => modalsMod.RemoteWorkspaceModals(createProps), 4)
  findNodes(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))

  tree = reactHarness.settle('bug-ab-create', () => modalsMod.RemoteWorkspaceModals(createProps), 4)
  assert.equal(tree, null, 'create modal must close even when openSession throws')
  assert.deepEqual(opened, [virtSessId])
  assert.equal(visMod.getPinnedVisibleRemoteWorkspaces().has(virtWsId), true, 'remote create must pin virtualWorkspaceId')
  reactHarness.unmount('bug-ab-create')

  const deleteProps = {
    ...createProps,
    openSession() {},
    useWorkspaces: (sel) => sel({ items: [{ workspaceId: virtWsId, title: 'Proj', path: '/Users/dev/proj' }] }),
    initialRequest: { mode: 'delete', workspaceId: virtWsId, serverId: srv },
  }
  let delTree = reactHarness.settle('bug-ab-delete', () => modalsMod.RemoteWorkspaceModals(deleteProps), 4)
  findNodes(delTree, (n) => n.type === 'button' && n.props?.['data-variant'] === 'danger')[0].props.onClick()
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.equal(visMod.getPinnedVisibleRemoteWorkspaces().has(virtWsId), false, 'remote delete must unpin virtualWorkspaceId')
  reactHarness.unmount('bug-ab-delete')
})

test('Defect D: local modals use local copy keys instead of remote copy', () => {
  const reactHarness = createReactHarness()
  const loadTs = createTsLoader({
    react: reactHarness.fakeReact,
    'react/jsx-runtime': reactHarness.fakeJsxRuntime,
  })
  const locales = loadTs('client/locales.ts')
  const modalsMod = loadTs('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const statusStore = createFakeStatusStore({
    ready: true,
    view: { state: 'online', versionMismatch: false, serverName: '', closed: {}, bridgedPlugins: [], workspaceManage: true, servers: {}, hasServersMap: true, asOf: 1 },
  })
  const localApi = {
    canEditFolders: true,
    async fsList() { return { path: '/a', home: '/a', crumbs: [], entries: [], truncated: false } },
    async fsMkdir() { return '/a/b' },
    async workspaceCreate() { return { ok: true, created: true, workspace: { workspaceId: 'local-1' }, virtualSessionId: null } },
    async workspaceCheckResources() { return { ok: true, unavailable: [] } },
    async workspaceEdit() { return { ok: true, renamed: true, foldersUpdated: false } },
    async workspaceDelete() { return { ok: true, deleted: true } },
  }
  const t = (key, params) => {
    let s = locales.en[key] ?? key
    if (params) s = s.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? `{${k}}`))
    return s
  }
  const baseProps = {
    useWorkspaces: (sel) => sel({ items: [{ workspaceId: 'local-1', title: 'MyRepo', path: '/a', defaultEnvironmentId: 'env-1' }] }),
    useEnvironments: (sel) => sel([{ environmentId: 'env-1', resources: [{ kind: 'dir', path: '/a' }] }]),
    openSession() {},
    statusStore,
    localApi,
    t,
  }

  const createTree = reactHarness.settle('d-create', () => modalsMod.RemoteWorkspaceModals({ ...baseProps, initialRequest: { mode: 'create', target: 'local' } }), 4)
  assert.match(textOf(createTree), /New workspace/)
  assert.match(textOf(createTree), /Browse folders…/)
  assert.equal(/remote workspace|Remote folder|Browse remote folder/.test(textOf(createTree)), false)
  reactHarness.unmount('d-create')

  const tZh = (key, params) => {
    let s = locales.zh[key] ?? key
    if (params) s = s.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? `{${k}}`))
    return s
  }
  const createTreeZh = reactHarness.settle('d-create-zh', () => modalsMod.RemoteWorkspaceModals({ ...baseProps, t: tZh, initialRequest: { mode: 'create', target: 'local' } }), 4)
  assert.match(textOf(createTreeZh), /新建工作区/)
  assert.match(textOf(createTreeZh), /尚未选择目录/)
  assert.match(textOf(createTreeZh), /浏览目录…/)
  assert.equal(/远端|远程/.test(textOf(createTreeZh)), false, 'local create modal ZH must not mention remote')
  reactHarness.unmount('d-create-zh')

  const editTree = reactHarness.settle('d-edit', () => modalsMod.RemoteWorkspaceModals({ ...baseProps, initialRequest: { mode: 'edit', target: 'local', workspaceId: 'local-1' } }), 4)
  assert.match(textOf(editTree), /Edit workspace/)
  assert.equal(/remote workspace/i.test(textOf(editTree)), false)
  reactHarness.unmount('d-edit')

  const deleteTree = reactHarness.settle('d-delete', () => modalsMod.RemoteWorkspaceModals({ ...baseProps, initialRequest: { mode: 'delete', target: 'local', workspaceId: 'local-1' } }), 4)
  assert.match(textOf(deleteTree), /Delete workspace/)
  assert.match(textOf(deleteTree), /Remove workspace "MyRepo" from the list\?/)
  assert.equal(/remote workspace/i.test(textOf(deleteTree)), false)
  reactHarness.unmount('d-delete')
})

test('MF-3: local modal states and directory browser emit zero remote copy in zh and en', async (t) => {
  const prevWindow = globalThis.window
  const prevDoc = globalThis.document
  const toastNodes = []
  const makeNode = (tag) => ({
    tagName: String(tag).toUpperCase(),
    className: '',
    dataset: {},
    textContent: '',
    attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, String(v)) },
    getAttribute(k) { return this.attrs.get(k) ?? null },
    remove() {
      const idx = toastNodes.indexOf(this)
      if (idx >= 0) toastNodes.splice(idx, 1)
    },
  })
  globalThis.window = createFakeWindow()
  globalThis.document = {
    body: {
      appendChild(child) {
        toastNodes.push(child)
        return child
      },
    },
    createElement: (tag) => makeNode(tag),
  }
  t.after(() => {
    globalThis.window = prevWindow
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  })

  const reactHarness = createReactHarness()
  const loadTs = createTsLoader({
    react: reactHarness.fakeReact,
    'react/jsx-runtime': reactHarness.fakeJsxRuntime,
  })
  const localesMod = loadTs('client/locales.ts')
  const modalsMod = loadTs('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const { CompactRemoteDirectoryBrowser } = loadTs('client/workspace-manage/CompactRemoteDirectoryBrowser.tsx')
  const remoteWord = /远端|远程|remote/i

  const makeT = (lang) => (key, params) => {
    let s = (lang === 'zh' ? localesMod.zh : localesMod.en)[key] ?? key
    if (params) s = s.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? `{${k}}`))
    return s
  }

  for (const cfg of [
    {
      lang: 'zh',
      checkingFolders: '正在校验目录…',
      deleteAwaiting: '正在同步删除结果…',
      foldersReadOnly: '当前未获取到完整目录列表，仅支持修改名称，暂不支持增删目录',
      missing: '未找到该工作区，可能已被移除。',
      removed: '该工作区已被移除，弹窗已关闭。',
      unavailable: '当前节点已关闭远程工作区管理权限，操作已锁定。',
      dropped: '当前节点已关闭远程工作区管理权限，操作已锁定。',
      browserTitle: '选择目录',
      pathPlaceholder: '输入绝对路径',
      folderAria: '目录',
    },
    {
      lang: 'en',
      checkingFolders: 'Checking folders…',
      deleteAwaiting: 'Syncing deletion…',
      foldersReadOnly: 'Full folder list is unavailable; you can still rename this workspace, but folder edits are disabled.',
      missing: 'This workspace could not be found. It may have been removed.',
      removed: 'This workspace was removed. The dialog has been closed.',
      unavailable: 'Remote workspace management is turned off on this node. Actions are locked.',
      dropped: 'Remote workspace management is turned off on this node. Actions are locked.',
      browserTitle: 'Select folder',
      pathPlaceholder: 'Enter absolute path',
      folderAria: 'Folder',
    },
  ]) {
    const tFn = makeT(cfg.lang)
    const statusStore = createFakeStatusStore({
      ready: true,
      view: { state: 'online', versionMismatch: false, serverName: '', closed: {}, bridgedPlugins: [], workspaceManage: true, servers: {}, hasServersMap: true, asOf: 1 },
    })
    const pendingCheck = createDeferred()
    const localApi = {
      canEditFolders: true,
      async fsList() { return { path: '/a', home: '/a', crumbs: [{ name: 'a', path: '/a', hidden: false }], entries: [], truncated: false } },
      async fsMkdir() { return '/a/b' },
      async workspaceCreate() { return { ok: true, created: true, workspace: { workspaceId: 'local-1' }, virtualSessionId: null } },
      workspaceCheckResources() { return pendingCheck.promise },
      async workspaceEdit() { return { ok: true, renamed: true, foldersUpdated: false } },
      async workspaceDelete() { return { ok: true, deleted: true } },
    }
    const items = [{ workspaceId: 'local-1', title: 'MyRepo', path: '/a', defaultEnvironmentId: 'env-1' }]
    const envs = [{ environmentId: 'env-1', resources: [{ kind: 'dir', path: '/a' }] }]
    const baseProps = {
      useWorkspaces: (sel) => sel({ items }),
      useEnvironments: (sel) => sel(envs),
      openSession() {},
      statusStore,
      localApi,
      t: tFn,
    }

    const editPendingTree = reactHarness.settle(`mf3-edit-${cfg.lang}`, () => modalsMod.RemoteWorkspaceModals({
      ...baseProps,
      initialRequest: { mode: 'edit', target: 'local', workspaceId: 'local-1' },
    }), 4)
    const editPendingText = textOf(editPendingTree)
    assert.ok(editPendingText.includes(cfg.checkingFolders), `${cfg.lang}: missing local checkingFolders`)
    assert.equal(remoteWord.test(editPendingText), false, `${cfg.lang}: local checkingFolders leaked remote copy: ${editPendingText}`)
    pendingCheck.resolve({ ok: true, unavailable: [] })
    await flushAsync()
    reactHarness.unmount(`mf3-edit-${cfg.lang}`)

    const deleteTree = reactHarness.settle(`mf3-del-${cfg.lang}`, () => modalsMod.RemoteWorkspaceModals({
      ...baseProps,
      initialRequest: { mode: 'delete', target: 'local', workspaceId: 'local-1' },
    }), 4)
    findNodes(deleteTree, (n) => n.type === 'button' && n.props?.['data-variant'] === 'danger')[0].props.onClick()
    await flushAsync()
    const awaitingTree = reactHarness.settle(`mf3-del-${cfg.lang}`, () => modalsMod.RemoteWorkspaceModals({
      ...baseProps,
      initialRequest: { mode: 'delete', target: 'local', workspaceId: 'local-1' },
    }), 4)
    const awaitingText = textOf(awaitingTree)
    assert.ok(awaitingText.includes(cfg.deleteAwaiting), `${cfg.lang}: missing local deleteAwaiting`)
    assert.equal(remoteWord.test(awaitingText), false, `${cfg.lang}: local deleteAwaiting leaked remote copy: ${awaitingText}`)
    reactHarness.unmount(`mf3-del-${cfg.lang}`)

    const readOnlyTree = reactHarness.settle(`mf3-ro-${cfg.lang}`, () => modalsMod.RemoteWorkspaceModals({
      ...baseProps,
      localApi: { ...localApi, canEditFolders: false },
      useEnvironments: (sel) => sel([]),
      initialRequest: { mode: 'edit', target: 'local', workspaceId: 'local-1' },
    }), 4)
    const readOnlyText = textOf(readOnlyTree)
    assert.ok(readOnlyText.includes(cfg.foldersReadOnly))
    assert.equal(remoteWord.test(readOnlyText), false, `${cfg.lang}: local foldersReadOnly leaked remote copy`)
    reactHarness.unmount(`mf3-ro-${cfg.lang}`)

    const missingTree = reactHarness.settle(`mf3-missing-${cfg.lang}`, () => modalsMod.RemoteWorkspaceModals({
      ...baseProps,
      useWorkspaces: (sel) => sel({ items: [] }),
      initialRequest: { mode: 'edit', target: 'local', workspaceId: 'local-1' },
    }), 4)
    assert.ok(textOf(missingTree).includes(cfg.missing))
    assert.equal(remoteWord.test(textOf(missingTree)), false, `${cfg.lang}: local workspaceMissing leaked remote copy`)
    reactHarness.unmount(`mf3-missing-${cfg.lang}`)

    let liveItems = items
    const removedProps = {
      ...baseProps,
      useWorkspaces: (sel) => sel({ items: liveItems }),
      useEnvironments: (sel) => sel([]),
      initialRequest: { mode: 'edit', target: 'local', workspaceId: 'local-1' },
    }
    reactHarness.settle(`mf3-removed-${cfg.lang}`, () => modalsMod.RemoteWorkspaceModals(removedProps), 4)
    liveItems = []
    reactHarness.settle(`mf3-removed-${cfg.lang}`, () => modalsMod.RemoteWorkspaceModals(removedProps), 4)
    const removedToast = toastNodes.find((n) => n.dataset.zenRemote === 'ws-manage-toast')
    assert.ok(removedToast, `${cfg.lang}: expected ws-manage-toast on local workspace removal`)
    assert.ok(removedToast.textContent.includes(cfg.removed))
    assert.equal(remoteWord.test(removedToast.textContent), false, `${cfg.lang}: local workspaceRemovedNotice leaked remote copy`)
    reactHarness.unmount(`mf3-removed-${cfg.lang}`)

    const gatewayStore = Object.assign(
      createFakeStatusStore({
        ready: true,
        view: { state: 'online', versionMismatch: false, serverName: '', closed: {}, bridgedPlugins: [], workspaceManage: false, servers: {}, hasServersMap: true, asOf: 1 },
      }),
      { refresh: async () => true },
    )
    const unavailableTree = reactHarness.settle(`mf3-unavail-${cfg.lang}`, () => modalsMod.RemoteWorkspaceModals({
      ...baseProps,
      viaGateway: true,
      statusStore: gatewayStore,
      initialRequest: { mode: 'edit', target: 'local', workspaceId: 'local-1' },
    }), 4)
    await flushAsync()
    const unavailableSettled = reactHarness.settle(`mf3-unavail-${cfg.lang}`, () => modalsMod.RemoteWorkspaceModals({
      ...baseProps,
      viaGateway: true,
      statusStore: gatewayStore,
      initialRequest: { mode: 'edit', target: 'local', workspaceId: 'local-1' },
    }), 4)
    assert.ok(textOf(unavailableSettled).includes(cfg.unavailable))
    reactHarness.unmount(`mf3-unavail-${cfg.lang}`)

    gatewayStore.setSnapshot({
      ready: true,
      view: { state: 'online', versionMismatch: false, serverName: '', closed: {}, bridgedPlugins: [], workspaceManage: true, servers: {}, hasServersMap: true, asOf: 2 },
    })
    const droppedProps = {
      ...baseProps,
      viaGateway: true,
      statusStore: gatewayStore,
      initialRequest: { mode: 'delete', target: 'local', workspaceId: 'local-1' },
    }
    reactHarness.settle(`mf3-drop-${cfg.lang}`, () => modalsMod.RemoteWorkspaceModals(droppedProps), 4)
    await flushAsync()
    reactHarness.settle(`mf3-drop-${cfg.lang}`, () => modalsMod.RemoteWorkspaceModals(droppedProps), 4)
    gatewayStore.setSnapshot({
      ready: true,
      view: { state: 'online', versionMismatch: false, serverName: '', closed: {}, bridgedPlugins: [], workspaceManage: false, servers: {}, hasServersMap: true, asOf: 3 },
    })
    const droppedTree = reactHarness.settle(`mf3-drop-${cfg.lang}`, () => modalsMod.RemoteWorkspaceModals(droppedProps), 4)
    assert.ok(textOf(droppedTree).includes(cfg.dropped))
    reactHarness.unmount(`mf3-drop-${cfg.lang}`)

    const browserProps = {
      open: true,
      busy: false,
      isLocal: true,
      listDirectory: async () => ({ path: '/a', home: '/a', crumbs: [{ name: 'a', path: '/a', hidden: false }], entries: [{ name: 'sub', path: '/a/sub', hidden: false }], truncated: false }),
      onOpen() {},
      onClose() {},
      t: tFn,
    }
    let browserTree = reactHarness.settle(`mf3-dir-${cfg.lang}`, () => CompactRemoteDirectoryBrowser(browserProps), 4)
    await flushAsync()
    browserTree = reactHarness.settle(`mf3-dir-${cfg.lang}`, () => CompactRemoteDirectoryBrowser(browserProps), 4)
    assert.ok(textOf(browserTree).includes(cfg.browserTitle))
    const crumbs = findNodes(browserTree, (n) => n.type === 'nav')[0]
    const dirList = findNodes(browserTree, (n) => n.type === 'ul' && n.props.className === 'zr-dir-list')[0]
    assert.ok(dirList)
    assert.equal(dirList.props.role, 'list')
    assert.equal(crumbs.props['aria-label'], cfg.folderAria)
    assert.equal(dirList.props['aria-label'], cfg.folderAria)
    const editPathBtn = findNodes(browserTree, (n) => n.type === 'button' && n.props.className === 'zr-dir-btn')[0]
    editPathBtn.props.onClick()
    browserTree = reactHarness.settle(`mf3-dir-${cfg.lang}`, () => CompactRemoteDirectoryBrowser(browserProps), 4)
    const pathInput = findNodes(browserTree, (n) => n.type === 'input' && n.props.type === 'text')[0]
    assert.equal(pathInput.props.placeholder, cfg.pathPlaceholder)
    assert.equal(pathInput.props['aria-label'], cfg.pathPlaceholder)
    assert.equal(remoteWord.test(textOf(browserTree)), false, `${cfg.lang}: local dir browser leaked remote copy`)
    reactHarness.unmount(`mf3-dir-${cfg.lang}`)
    assert.ok(unavailableTree)
  }
})

test('Split-dropdown menu in RemoteWorkspaceModals renders single/multi host items, handles keyboard/outside dismissal, and gates on viaGateway refresh', async (t) => {
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevCustomEvent = globalThis.CustomEvent
  const win = createFakeWindow()
  win.innerWidth = 1024
  win.innerHeight = 768
  const docListeners = new Map()
  const focused = []
  const triggerEl = { focus: () => focused.push('trigger') }
  const doc = {
    activeElement: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn) },
    dispatchEvent(ev) {
      for (const fn of [...(docListeners.get(ev.type) ?? [])]) fn(ev)
    },
    querySelector(sel) {
      if (sel === '[data-zen-remote="remote-ws-add-btn"]') return triggerEl
      return null
    },
  }
  globalThis.window = win
  globalThis.document = doc
  globalThis.CustomEvent = class FakeCustomEvent {
    constructor(type, init = {}) { this.type = type; this.detail = init.detail }
  }
  t.after(() => {
    globalThis.window = prevWin
    globalThis.document = prevDoc
    globalThis.CustomEvent = prevCustomEvent
  })

  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const locales = load('client/locales.ts')
  const modalsMod = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const wm = load('client-data/workspace-manage.ts')
  const tr = (key) => locales.en[key] ?? key

  const oneServerStore = createFakeStatusStore({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: '',
      closed: {},
      bridgedPlugins: [],
      servers: {
        s1: { state: 'online', versionMismatch: false, serverName: 'QA-Host-Mac', hostPlatform: 'darwin', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
      },
      hasServersMap: true,
      asOf: 1,
    },
  })
  const renderOne = () => modalsMod.RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession() {},
    statusStore: oneServerStore,
    t: tr,
  })

  assert.equal(harness.settle('menu-one', renderOne), null)
  wm.dispatchToggleWorkspaceHeaderMenu({ left: 220, top: 60, right: 244, bottom: 88 })
  const oneMenuTree = harness.settle('menu-one', renderOne)
  assert.equal(wm.getWorkspaceHeaderMenuOpen(), true)
  const oneMenu = findNodes(oneMenuTree, (n) => n.props?.['data-zen-remote'] === 'remote-ws-add-menu')[0]
  assert.ok(oneMenu, 'single-host dropdown menu renders in overlay')
  assert.equal(oneMenu.props.id, 'zr-remote-ws-add-menu')
  assert.equal(oneMenu.props.role, 'menu')
  assert.equal(oneMenu.props.style.position, 'fixed')
  assert.equal(oneMenu.props.style.top, '92px')
  assert.equal(oneMenu.props.style.left, '220px')
  const singleItems = findNodes(oneMenu, (n) => n.type === 'button' && n.props.role === 'menuitem')
  assert.equal(singleItems.length, 1)
  assert.equal(findNodes(oneMenu, (n) => n.props?.className === 'zr-ws-addMenuHeader').length, 0)
  assert.ok(textOf(singleItems[0]).includes('New remote workspace'))
  assert.ok(textOf(singleItems[0]).includes('QA-Host-Mac · macOS'))

  doc.dispatchEvent({
    type: 'pointerdown',
    target: { closest: (sel) => (sel === '[data-zen-remote="remote-ws-add-btn"]' ? {} : null) },
  })
  assert.equal(wm.getWorkspaceHeaderMenuOpen(), true)
  doc.dispatchEvent({
    type: 'pointerdown',
    target: { closest: () => null },
  })
  assert.equal(wm.getWorkspaceHeaderMenuOpen(), false)
  assert.equal(harness.settle('menu-one', renderOne), null)

  wm.dispatchToggleWorkspaceHeaderMenu({ left: 220, top: 60, right: 244, bottom: 88 })
  const reopenedOne = harness.settle('menu-one', renderOne)
  findNodes(reopenedOne, (n) => n.type === 'button' && n.props.role === 'menuitem')[0].props.onClick()
  assert.deepEqual(focused, ['trigger'], 'selecting menuitem focuses trigger synchronously before opening modal')
  focused.length = 0
  assert.equal(wm.getWorkspaceHeaderMenuOpen(), false)
  const modalTree = harness.settle('menu-one', renderOne)
  assert.ok(findNodes(modalTree, (n) => n.props?.dialogProps?.['data-zen-remote'] === 'ws-manage-modal')[0])
  wm.dispatchToggleWorkspaceHeaderMenu({ left: 220, top: 60, right: 244, bottom: 88 })
  harness.settle('menu-one', renderOne)
  assert.equal(wm.getWorkspaceHeaderMenuOpen(), false, 'header menu toggle ignored while modal is open')
  harness.unmount('menu-one')

  const twoServerStore = Object.assign(
    createFakeStatusStore({
      ready: true,
      view: {
        state: 'online',
        versionMismatch: false,
        serverName: '',
        closed: {},
        bridgedPlugins: [],
        workspaceManage: true,
        servers: {
          s1: { state: 'online', versionMismatch: false, serverName: 'Mac Mini', hostPlatform: 'darwin', bridgedPlugins: [], capabilities: ['workspace/manage'] },
          s2: { state: 'online', versionMismatch: false, serverName: 'Linux Box', hostPlatform: 'linux', bridgedPlugins: [], capabilities: ['workspace/manage'] },
        },
        hasServersMap: true,
        asOf: 1,
      },
    }),
    { refresh: async () => true },
  )
  const renderTwo = (viaGateway) => modalsMod.RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession() {},
    statusStore: twoServerStore,
    viaGateway,
    t: tr,
  })
  harness.settle('menu-two', () => renderTwo(true))
  wm.dispatchToggleWorkspaceHeaderMenu({ left: 1000, top: 60, right: 1024, bottom: 88 })
  const checkingTree = harness.settle('menu-two', () => renderTwo(true))
  assert.equal(checkingTree, null, 'viaGateway menu stays hidden until fresh refresh resolves')
  assert.equal(wm.getWorkspaceHeaderMenuOpen(), false, 'aria-expanded stays false until menu is visible')
  await flushAsync()
  const twoMenuTree = harness.settle('menu-two', () => renderTwo(true))
  assert.equal(wm.getWorkspaceHeaderMenuOpen(), true)
  const twoMenu = findNodes(twoMenuTree, (n) => n.props?.['data-zen-remote'] === 'remote-ws-add-menu')[0]
  assert.ok(twoMenu)
  assert.equal(twoMenu.props.style.left, '716px', 'menu clamps cleanly within viewport width for 300px max-width')
  assert.equal(findNodes(twoMenu, (n) => n.props?.className === 'zr-ws-addMenuHeader').length, 1)
  const twoItems = findNodes(twoMenu, (n) => n.type === 'button' && n.props.role === 'menuitem')
  assert.equal(twoItems.length, 2)

  const itemFocusLog = []
  const menuItemEls = [
    { focus() { doc.activeElement = menuItemEls[0]; itemFocusLog.push(0) } },
    { focus() { doc.activeElement = menuItemEls[1]; itemFocusLog.push(1) } },
  ]
  twoMenu.props.ref.current = {
    querySelector: () => menuItemEls[0],
    querySelectorAll: () => menuItemEls,
    contains: () => false,
  }
  doc.activeElement = menuItemEls[0]
  twoMenu.props.onKeyDown({ key: 'ArrowDown', preventDefault() {}, stopPropagation() {} })
  twoMenu.props.onKeyDown({ key: 'ArrowDown', preventDefault() {}, stopPropagation() {} })
  twoMenu.props.onKeyDown({ key: 'ArrowUp', preventDefault() {}, stopPropagation() {} })
  twoMenu.props.onKeyDown({ key: 'Home', preventDefault() {}, stopPropagation() {} })
  twoMenu.props.onKeyDown({ key: 'End', preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(itemFocusLog, [1, 0, 1, 0, 1], 'ArrowDown/ArrowUp/Home/End cycle focus across menu items')

  twoMenu.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  assert.equal(wm.getWorkspaceHeaderMenuOpen(), false)
  assert.deepEqual(focused, ['trigger'])
  assert.equal(harness.settle('menu-two', () => renderTwo(true)), null)

  wm.dispatchToggleWorkspaceHeaderMenu({ left: 1000, top: 60, right: 1024, bottom: 88 })
  harness.settle('menu-two', () => renderTwo(true))
  await flushAsync()
  const tabMenuTree = harness.settle('menu-two', () => renderTwo(true))
  const tabMenu = findNodes(tabMenuTree, (n) => n.props?.['data-zen-remote'] === 'remote-ws-add-menu')[0]
  assert.ok(tabMenu)
  tabMenu.props.onKeyDown({ key: 'Tab', preventDefault() {}, stopPropagation() {} })
  assert.equal(wm.getWorkspaceHeaderMenuOpen(), false)
  assert.equal(harness.settle('menu-two', () => renderTwo(true)), null)
  harness.unmount('menu-two')

  const denyStore = Object.assign(
    createFakeStatusStore({
      ready: true,
      view: {
        state: 'online',
        versionMismatch: false,
        serverName: '',
        closed: {},
        bridgedPlugins: [],
        workspaceManage: true,
        servers: {
          s1: { state: 'online', versionMismatch: false, serverName: 'Mac Mini', bridgedPlugins: [], capabilities: ['workspace/manage'] },
        },
        hasServersMap: true,
        asOf: 1,
      },
    }),
    { refresh: async () => false },
  )
  const renderDeny = () => modalsMod.RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession() {},
    statusStore: denyStore,
    viaGateway: true,
    t: tr,
  })
  harness.settle('menu-deny', renderDeny)
  wm.dispatchToggleWorkspaceHeaderMenu({ left: 100, top: 60, right: 124, bottom: 88 })
  harness.settle('menu-deny', renderDeny)
  await flushAsync()
  assert.equal(harness.settle('menu-deny', renderDeny), null)
  assert.equal(wm.getWorkspaceHeaderMenuOpen(), false)
  harness.unmount('menu-deny')
})

test('RemoteWorkspaceModals over viaGateway exposes both local and mounted remote hosts when workspaceManage is true and locks on drop', async (t) => {
  const prevWin = globalThis.window
  globalThis.window = createFakeWindow()
  t.after(() => { globalThis.window = prevWin })

  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const locales = load('client/locales.ts')
  const modalsMod = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const wm = load('client-data/workspace-manage.ts')
  const tr = (key) => locales.en[key] ?? key

  let refreshCount = 0
  let resolveRefresh
  const statusStore = Object.assign(
    createFakeStatusStore({
      ready: true,
      view: {
        state: 'online',
        versionMismatch: false,
        serverName: '',
        closed: {},
        bridgedPlugins: [],
        workspaceManage: true,
        hostHome: '/Users/peer',
        servers: {
          s1: { state: 'online', versionMismatch: false, serverName: 'Host A', hostPlatform: 'darwin', hostHome: '/Users/hosta', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
        },
        hasServersMap: true,
        asOf: 1,
      },
    }),
    {
      refresh() {
        refreshCount += 1
        return new Promise((resolve) => { resolveRefresh = resolve })
      },
    },
  )
  const localApi = {
    canEditFolders: true,
    async fsList() { return { path: '/Users/peer', home: '/Users/peer', crumbs: [], entries: [], truncated: false } },
    async fsMkdir() { return '/Users/peer/new' },
    async workspaceCreate() { return { ok: true, created: true, workspace: { workspaceId: 'local-new' }, virtualSessionId: null } },
    async workspaceCheckResources() { return { ok: true, unavailable: [] } },
    async workspaceEdit() { return { ok: true, renamed: true, foldersUpdated: false } },
    async workspaceDelete() { return { ok: true, deleted: true } },
  }
  const remoteApi = {
    async fsList() { return { path: '/Users/hosta', home: '/Users/hosta', crumbs: [], entries: [], truncated: false } },
    async fsMkdir(_sid, input) { return `${input.path}/${input.name}` },
    async workspaceCreate() {
      return { ok: true, created: true, workspace: { workspaceId: 'ws-a' }, virtualWorkspaceId: 'zr~s1~ws-a', virtualSessionId: null }
    },
    async workspaceCheckResources() { return { ok: true, unavailable: [] } },
    async workspaceEdit() { return { ok: true, renamed: true, foldersUpdated: false } },
    async workspaceDelete() { return { ok: true, deleted: true } },
  }
  const props = {
    useWorkspaces: (sel) => sel({ items: [{ workspaceId: 'zr~s1~ws-a', title: 'Host A · Alpha', path: '/Users/hosta/alpha', defaultEnvironmentId: 'env-a' }] }),
    useEnvironments: (sel) => sel([{ environmentId: 'env-a', resources: [{ kind: 'dir', path: '/Users/hosta/alpha' }] }]),
    openSession() {},
    statusStore,
    api: remoteApi,
    localApi,
    viaGateway: true,
    t: tr,
    initialRequest: { mode: 'create', allowLocal: true },
  }

  const pendingTree = harness.settle('gw-combo', () => modalsMod.RemoteWorkspaceModals(props), 4)
  assert.equal(refreshCount, 1)
  assert.equal(findNodes(pendingTree, (n) => n.type === 'select').length, 0)

  resolveRefresh(true)
  await flushAsync()
  const readyTree = harness.settle('gw-combo', () => modalsMod.RemoteWorkspaceModals(props), 5)
  const hostSelect = findNodes(readyTree, (n) => n.type === 'select')[0]
  assert.ok(hostSelect)
  assert.deepEqual(
    findNodes(hostSelect, (n) => n.type === 'option').map((n) => n.props.value),
    [wm.LOCAL_HOST_SENTINEL, 's1'],
  )

  hostSelect.props.onChange({ target: { value: 's1' } })
  const remoteSelectedTree = harness.settle('gw-combo', () => modalsMod.RemoteWorkspaceModals(props), 4)
  const browseBtn = findNodes(remoteSelectedTree, (n) => n.type === 'button' && textOf(n).includes('Browse remote folder'))[0]
  assert.ok(browseBtn)
  assert.equal(browseBtn.props.disabled, false)

  statusStore.setSnapshot({
    ready: true,
    view: { ...statusStore.getSnapshot().view, workspaceManage: false },
  })
  const lockedTree = harness.settle('gw-combo', () => modalsMod.RemoteWorkspaceModals(props), 4)
  const lockedBrowse = findNodes(lockedTree, (n) => n.type === 'button' && textOf(n).includes('Browse remote folder'))[0]
  assert.equal(lockedBrowse.props.disabled, true)
  harness.unmount('gw-combo')

  let resolveEditRefresh
  statusStore.setSnapshot({
    ready: true,
    view: { ...statusStore.getSnapshot().view, workspaceManage: true },
  })
  statusStore.refresh = () => {
    refreshCount += 1
    return new Promise((resolve) => { resolveEditRefresh = resolve })
  }
  const editProps = {
    ...props,
    initialRequest: { mode: 'edit', target: 'remote', workspaceId: 'zr~s1~ws-a', serverId: 's1' },
  }
  const editPending = harness.settle('gw-edit', () => modalsMod.RemoteWorkspaceModals(editProps), 4)
  assert.equal(refreshCount, 2, 'remote edit under viaGateway must trigger fresh refresh()')
  const pendingInput = findNodes(editPending, (n) => n.type === 'input')[0]
  assert.equal(pendingInput.props.disabled, true)
  resolveEditRefresh(true)
  await flushAsync()
  const editReady = harness.settle('gw-edit', () => modalsMod.RemoteWorkspaceModals(editProps), 4)
  const readyInput = findNodes(editReady, (n) => n.type === 'input')[0]
  assert.equal(readyInput.props.disabled, false)
  harness.unmount('gw-edit')
})

test('MF-1..MF-8 regressions: stale fail-closed, overlapping poll recovery, duplicate same-platform labels, Tab during wait, focus restore, peer->host close, shrink refocus, and lock notices', async (t) => {
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevCustomEvent = globalThis.CustomEvent
  const win = createFakeWindow()
  win.innerWidth = 1024
  win.innerHeight = 768
  const docListeners = new Map()
  const focusLog = []
  const bodyEl = { nodeName: 'BODY', isConnected: true }
  const triggerEl = {
    isConnected: true,
    focus() {
      doc.activeElement = triggerEl
      focusLog.push('trigger')
    },
  }
  const doc = {
    body: bodyEl,
    activeElement: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn) },
    dispatchEvent(ev) {
      for (const fn of [...(docListeners.get(ev.type) ?? [])]) fn(ev)
    },
    querySelector(sel) {
      if (sel === '[data-zen-remote="remote-ws-add-btn"]') return triggerEl
      return null
    },
  }
  globalThis.window = win
  globalThis.document = doc
  globalThis.CustomEvent = class FakeCustomEvent {
    constructor(type, init = {}) { this.type = type; this.detail = init.detail }
  }
  t.after(() => {
    globalThis.window = prevWin
    globalThis.document = prevDoc
    globalThis.CustomEvent = prevCustomEvent
  })

  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const localesMod = load('client/locales.ts')
  const modalsMod = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const { RemoteWorkspaceHeaderAction } = load('client/workspace-manage/RemoteWorkspaceHeaderAction.tsx')
  const { CLIENT_CONFIG_CHANGED_EVENT } = load('client/client-config.ts')
  const wm = load('client-data/workspace-manage.ts')
  const tEn = (key) => localesMod.en[key] ?? key
  const tZh = (key) => localesMod.zh[key] ?? key

  // MF-3: duplicate serverName on the same platform (darwin) disambiguates across list, menu, select, and badge.
  const dupView = {
    state: 'online',
    versionMismatch: false,
    serverName: '',
    closed: {},
    bridgedPlugins: [],
    workspaceManage: true,
    servers: {
      s2: { state: 'online', versionMismatch: false, serverName: ' Studio ', hostPlatform: 'darwin', bridgedPlugins: [], capabilities: ['workspace/manage'] },
      s1: { state: 'online', versionMismatch: false, serverName: 'Studio', hostPlatform: 'darwin', bridgedPlugins: [], capabilities: ['workspace/manage'] },
      s3: { state: 'online', versionMismatch: false, serverName: 'Studio-1', hostPlatform: 'darwin', bridgedPlugins: [], capabilities: ['workspace/manage'] },
      s4: { state: 'online', versionMismatch: false, serverName: '', hostPlatform: 'darwin', bridgedPlugins: [], capabilities: ['workspace/manage'] },
    },
    hasServersMap: true,
    asOf: 1,
  }
  const dupList = wm.listManageableRemoteServers(dupView)
  assert.deepEqual(
    dupList.map((s) => [s.serverId, s.serverName]),
    [['s4', 's4'], ['s1', 'Studio-1'], ['s2', 'Studio-2'], ['s3', 'Studio-1']],
  )
  const twoSamePlatformStore = createFakeStatusStore({
    ready: true,
    view: {
      ...dupView,
      servers: {
        s1: dupView.servers.s1,
        s2: dupView.servers.s2,
      },
    },
  })
  const renderDup = () => modalsMod.RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession() {},
    statusStore: twoSamePlatformStore,
    t: tEn,
  })
  harness.settle('mf3-dup', renderDup)
  wm.dispatchToggleWorkspaceHeaderMenu({ left: 100, top: 40, right: 120, bottom: 64 })
  const dupMenuTree = harness.settle('mf3-dup', renderDup)
  const dupItems = findNodes(dupMenuTree, (n) => n.type === 'button' && n.props.role === 'menuitem')
  assert.deepEqual(dupItems.map((n) => textOf(n)), ['Studio-1macOS', 'Studio-2macOS'])
  // MF-6: clicking menu item synchronously focuses trigger before closing menu & opening modal,
  // and closing modal restores focus to trigger when activeElement falls back to document.body.
  focusLog.length = 0
  doc.activeElement = { isConnected: false }
  dupItems[0].props.onClick()
  assert.deepEqual(focusLog, ['trigger'], 'trigger focused synchronously before modal mounts')
  const dupModalTree = harness.settle('mf3-dup', renderDup)
  const dupSelectOptions = findNodes(dupModalTree, (n) => n.type === 'option')
  assert.deepEqual(dupSelectOptions.map((o) => textOf(o)), ['Studio-1 · macOS', 'Studio-2 · macOS'])
  const closeBtn = findNodes(dupModalTree, (n) => n.type === 'button' && n.props.className === 'zr-ws-close')[0]
  focusLog.length = 0
  doc.activeElement = bodyEl
  closeBtn.props.onClick()
  await flushAsync()
  assert.deepEqual(focusLog, ['trigger'], 'closing modal opened from dropdown restores focus to trigger')

  // Opening a modal from another entry point must NOT steal focus to the header trigger.
  wm.dispatchOpenWorkspaceManage({ mode: 'create', serverId: 's1' })
  const otherModalTree = harness.settle('mf3-dup', renderDup)
  const otherCloseBtn = findNodes(otherModalTree, (n) => n.type === 'button' && n.props.className === 'zr-ws-close')[0]
  focusLog.length = 0
  doc.activeElement = bodyEl
  otherCloseBtn.props.onClick()
  await flushAsync()
  assert.deepEqual(focusLog, [], 'modal not opened from dropdown must not steal focus to header trigger')
  harness.unmount('mf3-dup')

  // MF-1 & MF-2 & MF-8: overlapping poll bumps asOf while refresh returns false (stays fresh),
  // then stale:true immediately locks with statusUnavailableNotice, then healthy snapshot recovers.
  let resolveRaceRefresh
  const raceStore = Object.assign(
    createFakeStatusStore({
      ready: true,
      view: { ...dupView, servers: { s1: dupView.servers.s1 }, asOf: 10 },
    }),
    { refresh: () => new Promise((resolve) => { resolveRaceRefresh = resolve }) },
  )
  const renderRace = (tFn = tEn) => modalsMod.RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession() {},
    statusStore: raceStore,
    viaGateway: true,
    t: tFn,
    initialRequest: { mode: 'create', serverId: 's1' },
  })
  const racePending = harness.settle('mf1-race', () => renderRace(tEn), 4)
  assert.equal(findNodes(racePending, (n) => n.type === 'input')[0].props.disabled, true)
  raceStore.setSnapshot({
    ready: true,
    view: { ...dupView, servers: { s1: dupView.servers.s1 }, asOf: 11 },
  })
  resolveRaceRefresh(false)
  await flushAsync()
  const raceFresh = harness.settle('mf1-race', () => renderRace(tEn), 4)
  assert.equal(findNodes(raceFresh, (n) => n.type === 'input')[0].props.disabled, false, 'newer healthy asOf keeps modal fresh even if superseded refresh resolved false')

  raceStore.setSnapshot({
    ready: true,
    view: { ...dupView, servers: { s1: dupView.servers.s1 }, asOf: 11 },
    stale: true,
  })
  const raceStale = harness.settle('mf1-race', () => renderRace(tZh), 4)
  assert.equal(findNodes(raceStale, (n) => n.type === 'input')[0].props.disabled, true, 'stale:true locks modal immediately')
  assert.ok(textOf(raceStale).includes(localesMod.zh['wsManage.statusUnavailableNotice']))
  assert.ok(textOf(harness.settle('mf1-race', () => renderRace(tEn), 4)).includes(localesMod.en['wsManage.statusUnavailableNotice']))

  raceStore.setSnapshot({
    ready: true,
    view: { ...dupView, servers: { s1: dupView.servers.s1 }, asOf: 12 },
  })
  const raceRecovered = harness.settle('mf1-race', () => renderRace(tEn), 4)
  assert.equal(findNodes(raceRecovered, (n) => n.type === 'input')[0].props.disabled, false, 'clearing stale recovers modal')
  harness.unmount('mf1-race')

  // MF-8: peerDisabled vs statusUnavailable (refresh failed) vs target host unavailable (zh & en).
  const failedStore = Object.assign(
    createFakeStatusStore({
      ready: true,
      view: { ...dupView, servers: { s1: dupView.servers.s1 }, asOf: 1 },
    }),
    { refresh: async () => false },
  )
  harness.settle('mf8-fail', () => modalsMod.RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession() {},
    statusStore: failedStore,
    viaGateway: true,
    t: tZh,
    initialRequest: { mode: 'create', serverId: 's1' },
  }), 4)
  await flushAsync()
  const failTreeZh = harness.settle('mf8-fail', () => modalsMod.RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession() {},
    statusStore: failedStore,
    viaGateway: true,
    t: tZh,
    initialRequest: { mode: 'create', serverId: 's1' },
  }), 4)
  assert.ok(textOf(failTreeZh).includes(localesMod.zh['wsManage.statusUnavailableNotice']))
  harness.unmount('mf8-fail')

  const targetDownStore = Object.assign(
    createFakeStatusStore({
      ready: true,
      view: {
        ...dupView,
        workspaceManage: true,
        servers: { s1: { ...dupView.servers.s1, state: 'offline' } },
        asOf: 1,
      },
    }),
    { refresh: async () => true },
  )
  harness.settle('mf8-host', () => modalsMod.RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession() {},
    statusStore: targetDownStore,
    viaGateway: true,
    t: tEn,
    initialRequest: { mode: 'create', serverId: 's1' },
  }), 4)
  await flushAsync()
  const hostDownTree = harness.settle('mf8-host', () => modalsMod.RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession() {},
    statusStore: targetDownStore,
    viaGateway: true,
    t: tEn,
    initialRequest: { mode: 'create', serverId: 's1' },
  }), 4)
  assert.ok(textOf(hostDownTree).includes(localesMod.en['wsManage.serverUnavailable']))
  harness.unmount('mf8-host')

  // MF-5: Tab during viaGateway refresh wait cancels pending menu open without preventDefault().
  let resolveTabWait
  const tabStore = Object.assign(
    createFakeStatusStore({
      ready: true,
      view: { ...dupView, servers: { s1: dupView.servers.s1 }, asOf: 1 },
    }),
    { refresh: () => new Promise((resolve) => { resolveTabWait = resolve }) },
  )
  const renderTab = () => modalsMod.RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession() {},
    statusStore: tabStore,
    viaGateway: true,
    t: tEn,
  })
  harness.settle('mf5-tab', renderTab)
  wm.dispatchToggleWorkspaceHeaderMenu({ left: 100, top: 40, right: 120, bottom: 64 })
  harness.settle('mf5-tab', renderTab)
  let tabPrevented = false
  doc.dispatchEvent({ key: 'Tab', type: 'keydown', preventDefault() { tabPrevented = true }, stopPropagation() {} })
  assert.equal(tabPrevented, false, 'Tab must not call preventDefault')
  resolveTabWait(true)
  await flushAsync()
  assert.equal(harness.settle('mf5-tab', renderTab), null, 'menu must stay closed after refresh resolves when Tab cancelled it')
  assert.equal(wm.getWorkspaceHeaderMenuOpen(), false)
  harness.unmount('mf5-tab')

  // MF-7: peer -> host hot-switch dispatches WORKSPACE_HEADER_MENU_CLOSE_EVENT, closes menu, drops store subs to 0,
  // and shrinking multi-host menu to single-host refocuses the remaining menuitem.
  let role = 'peer'
  let closeEvents = 0
  win.addEventListener(wm.WORKSPACE_HEADER_MENU_CLOSE_EVENT, () => { closeEvents += 1 })
  const headerStore = createFakeStatusStore({
    ready: true,
    view: {
      ...dupView,
      servers: { s1: dupView.servers.s1, s2: dupView.servers.s2 },
      asOf: 1,
    },
  })
  const renderHeader = () => RemoteWorkspaceHeaderAction({
    t: tEn,
    viaGateway: true,
    statusStore: headerStore,
    probeRole: async () => role,
  })
  const renderModals = () => modalsMod.RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession() {},
    statusStore: headerStore,
    t: tEn,
  })
  harness.settle('mf7-hdr', renderHeader)
  await flushAsync()
  harness.settle('mf7-hdr', renderHeader)
  assert.equal(closeEvents, 0)
  harness.settle('mf7-mod', renderModals)
  wm.dispatchToggleWorkspaceHeaderMenu({ left: 100, top: 40, right: 120, bottom: 64 })
  let shrinkTree = harness.settle('mf7-mod', renderModals)
  assert.equal(wm.getWorkspaceHeaderMenuOpen(), true)
  assert.equal(headerStore.activeSubscribers, 2)

  // Shrink 2 hosts -> 1 host while activeElement is outside menu: focus moves to the single remaining menuitem.
  headerStore.setSnapshot({
    ready: true,
    view: {
      ...dupView,
      servers: { s1: dupView.servers.s1 },
      asOf: 2,
    },
  })
  shrinkTree = harness.settle('mf7-mod', renderModals)
  const shrunkMenu = findNodes(shrinkTree, (n) => n.props?.['data-zen-remote'] === 'remote-ws-add-menu')[0]
  assert.ok(shrunkMenu)
  let shrunkFocused = 0
  const shrunkItemEl = { focus() { shrunkFocused += 1 } }
  shrunkMenu.props.ref.current = {
    contains: () => false,
    querySelector: () => shrunkItemEl,
  }
  doc.activeElement = bodyEl
  await flushAsync()
  assert.equal(shrunkFocused, 1, 'shrinking multi-host menu to single-host focuses the remaining menuitem')

  // Hot-switch peer -> host closes the open menu and releases modal subscription.
  role = 'host'
  win.dispatchEvent(new CustomEvent(CLIENT_CONFIG_CHANGED_EVENT))
  await flushAsync()
  harness.settle('mf7-hdr', renderHeader)
  const afterHostSwitch = harness.settle('mf7-mod', renderModals)
  assert.equal(closeEvents, 1)
  assert.equal(afterHostSwitch, null)
  assert.equal(wm.getWorkspaceHeaderMenuOpen(), false)
  assert.equal(headerStore.activeSubscribers, 0, 'all status subscriptions drop on peer -> host hot-switch')

  // Initial host mount must not dispatch close events.
  const initialHostEvents = closeEvents
  harness.settle('mf7-hdr-init-host', () => RemoteWorkspaceHeaderAction({
    t: tEn,
    viaGateway: true,
    statusStore: headerStore,
    probeRole: async () => 'host',
  }))
  await flushAsync()
  assert.equal(closeEvents, initialHostEvents)

  harness.unmount('mf7-hdr-init-host')
  harness.unmount('mf7-hdr')
  harness.unmount('mf7-mod')
})

test('R2 P1 & P2: repeated slow 503 marks stale and locks modal; hung open refresh yields immediately to stale snapshot', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 10_000 })
  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
  }
  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const modalsMod = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const { createRemoteStatusStore } = await import('../src/client-data/remote-status.ts')
  const tEn = makeTranslator('en')

  // Case 1 (P1): 15s poll cadence with 20s slow 503s MUST mark stale and lock an open create modal, then recover on 200.
  let mode = 'ok'
  let calls = 0
  const store = createRemoteStatusStore(
    (_url, init) => {
      calls += 1
      if (mode === 'ok') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            state: 'online',
            versionMismatch: false,
            serverName: 'Host A',
            closed: {},
            workspaceManage: true,
            servers: {
              s1: {
                state: 'online',
                versionMismatch: false,
                serverName: 'Host A',
                hostPlatform: 'darwin',
                bridgedPlugins: [],
                capabilities: ['workspace/manage', 'directory-picker/browse'],
              },
            },
          }),
        })
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, status: 503, json: async () => ({}) }), 20_000)
        init?.signal?.addEventListener?.('abort', () => {
          clearTimeout(timer)
          resolve({ ok: false, status: 503, json: async () => ({}) })
        })
      })
    },
    { visible: () => true, subscribe: () => () => {} },
    15_000,
  )

  let createCalls = 0
  const props = {
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession() {},
    statusStore: store,
    viaGateway: true,
    api: {
      async fsList() { return { path: '/', home: '/', crumbs: [], entries: [], truncated: false } },
      async fsMkdir() { return '/x' },
      async workspaceCreate() { createCalls += 1; return { ok: true, created: true, workspace: { workspaceId: 'w1' }, virtualWorkspaceId: 'zr~s1~w1', virtualSessionId: null } },
      async workspaceCheckResources() { return { ok: true, unavailable: [] } },
      async workspaceEdit() { return { ok: true, renamed: true, foldersUpdated: false } },
      async workspaceDelete() { return { ok: true, deleted: true } },
    },
    t: tEn,
    initialRequest: { mode: 'create', serverId: 's1' },
  }

  harness.settle('r2-slow-503', () => modalsMod.RemoteWorkspaceModals(props), 4)
  await flushMicrotasks()
  let tree = harness.settle('r2-slow-503', () => modalsMod.RemoteWorkspaceModals(props), 5)
  const browseBefore = findNodes(tree, (n) => n.type === 'button' && textOf(n).includes('Browse remote folder'))[0]
  assert.equal(browseBefore.props.disabled, false)

  mode = 'slow-503'
  t.mock.timers.tick(15_000) // poll starts slow 20s 503
  await flushMicrotasks()
  t.mock.timers.tick(10_000) // bounded 10s request timeout fires before next 15s tick
  await flushMicrotasks()
  assert.equal(store.getSnapshot().stale, true, 'bounded timeout marks snapshot stale on slow 503')
  tree = harness.settle('r2-slow-503', () => modalsMod.RemoteWorkspaceModals(props), 4)
  const browseLocked = findNodes(tree, (n) => n.type === 'button' && textOf(n).includes('Browse remote folder'))[0]
  assert.equal(browseLocked.props.disabled, true)
  assert.ok(textOf(tree).includes(tEn('wsManage.statusUnavailableNotice')))
  assert.equal(createCalls, 0)

  // Recovery when 200 resumes on next poll tick.
  mode = 'ok'
  t.mock.timers.tick(5_000) // reaches 30s tick with activeTicket === 0
  await flushMicrotasks()
  assert.equal('stale' in store.getSnapshot(), false)
  assert.ok(calls >= 3)
  harness.unmount('r2-slow-503')

  // Case 2 (P2): Hung open refresh A while store publishes stale:true immediately replaces checkingHost with statusUnavailableNotice.
  const staleStore = Object.assign(
    createFakeStatusStore({
      ready: true,
      view: {
        state: 'online',
        versionMismatch: false,
        serverName: 'Host A',
        closed: {},
        bridgedPlugins: [],
        workspaceManage: true,
        servers: {
          s1: { state: 'online', versionMismatch: false, serverName: 'Host A', hostPlatform: 'darwin', bridgedPlugins: [], capabilities: ['workspace/manage', 'directory-picker/browse'] },
        },
        hasServersMap: true,
        asOf: 1,
      },
    }),
    { refresh: () => new Promise(() => {}) },
  )
  const p2Props = { ...props, statusStore: staleStore }
  let pendingTree = harness.settle('r2-hung-stale', () => modalsMod.RemoteWorkspaceModals(p2Props), 4)
  assert.ok(textOf(pendingTree).includes(tEn('wsManage.checkingHost')))

  staleStore.setSnapshot({ ...staleStore.getSnapshot(), stale: true })
  const staleTree = harness.settle('r2-hung-stale', () => modalsMod.RemoteWorkspaceModals(p2Props), 4)
  assert.equal(textOf(staleTree).includes(tEn('wsManage.checkingHost')), false, 'stale snapshot supersedes checkingHost immediately')
  assert.ok(textOf(staleTree).includes(tEn('wsManage.statusUnavailableNotice')))
  const disabledBrowse = findNodes(staleTree, (n) => n.type === 'button' && textOf(n).includes('Browse remote folder'))[0]
  assert.equal(disabledBrowse.props.disabled, true)
  harness.unmount('r2-hung-stale')

  // Case 3: Real createRemoteStatusStore returning an unchanged healthy body reuses the snapshot reference
  // yet still unlocks RemoteWorkspaceModals via verifiedSeq (including when a superseded refresh resolves false).
  const unchangedBody = {
    state: 'online',
    versionMismatch: false,
    serverName: 'Host A',
    closed: {},
    workspaceManage: true,
    servers: {
      s1: {
        state: 'online',
        versionMismatch: false,
        serverName: 'Host A',
        hostPlatform: 'darwin',
        bridgedPlugins: [],
        capabilities: ['workspace/manage', 'directory-picker/browse'],
      },
    },
  }
  const realStore = createRemoteStatusStore(
    async () => ({ ok: true, status: 200, json: async () => structuredClone(unchangedBody) }),
    { visible: () => true, subscribe: () => () => {} },
    60_000,
  )
  assert.equal(await realStore.refresh(), true)
  const snapBeforeOpen = realStore.getSnapshot()
  assert.equal(realStore.getVerifiedSeq(), 1)

  let resolveWrappedRefresh
  const wrappedRealStore = {
    getSnapshot: () => realStore.getSnapshot(),
    getVerifiedSeq: () => realStore.getVerifiedSeq(),
    subscribe: (listener) => realStore.subscribe(listener),
    refresh: () => new Promise((resolve) => { resolveWrappedRefresh = resolve }),
  }
  const realSeqProps = { ...props, statusStore: wrappedRealStore }
  const lockedBeforeRefresh = harness.settle('real-verified-seq', () => modalsMod.RemoteWorkspaceModals(realSeqProps), 4)
  assert.equal(findNodes(lockedBeforeRefresh, (n) => n.type === 'input')[0].props.disabled, true)

  // Concurrent healthy poll lands with the exact same body: snapshot reference stays identical, verifiedSeq increments.
  assert.equal(await realStore.refresh(), true)
  assert.equal(realStore.getSnapshot(), snapBeforeOpen, 'unchanged healthy poll keeps the same snapshot reference')
  assert.equal(realStore.getVerifiedSeq(), 2)

  resolveWrappedRefresh(false)
  await flushMicrotasks()
  const unlockedBySeq = harness.settle('real-verified-seq', () => modalsMod.RemoteWorkspaceModals(realSeqProps), 4)
  assert.equal(
    findNodes(unlockedBySeq, (n) => n.type === 'input')[0].props.disabled,
    false,
    'verifiedSeq advancement unlocks gateway modal even when snapshot reference is unchanged and superseded refresh resolved false',
  )
  harness.unmount('real-verified-seq')
})

function createInteractiveModalDom() {
  class FakeElement {
    constructor(tag, doc) {
      this.tagName = tag.toUpperCase()
      this.ownerDocument = doc
      this.parentElement = null
      this.parentNode = null
      this.children = []
      this.attributes = new Map()
      this.style = {}
      this.inert = false
      this.isConnected = false
      this.disabled = false
      this.id = ''
      this.className = ''
      this.textContent = ''
      this.props = {}
    }

    setAttribute(name, value) {
      const key = name.toLowerCase()
      const str = String(value)
      this.attributes.set(key, str)
      if (key === 'id') this.id = str
      if (key === 'class') this.className = str
      if (key === 'inert') this.inert = true
      if (key === 'disabled') this.disabled = true
    }

    getAttribute(name) {
      const val = this.attributes.get(name.toLowerCase())
      return val === undefined ? null : val
    }

    hasAttribute(name) {
      return this.attributes.has(name.toLowerCase())
    }

    removeAttribute(name) {
      const key = name.toLowerCase()
      this.attributes.delete(key)
      if (key === 'inert') this.inert = false
      if (key === 'disabled') this.disabled = false
      if (key === 'class') this.className = ''
    }

    appendChild(child) {
      if (child.parentElement) child.remove()
      child.parentElement = this
      child.parentNode = this
      this.children.push(child)
      child._setConnected(this.isConnected)
      return child
    }

    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this)
        if (idx !== -1) this.parentElement.children.splice(idx, 1)
        this.parentElement = null
        this.parentNode = null
      }
      this._setConnected(false)
    }

    _setConnected(connected) {
      this.isConnected = connected
      for (const child of this.children) child._setConnected(connected)
    }

    contains(node) {
      if (node === null || node === undefined) return false
      let cur = node
      while (cur !== null && cur !== undefined) {
        if (cur === this) return true
        cur = cur.parentElement ?? null
      }
      return false
    }

    closest(selector) {
      let cur = this
      while (cur !== null && cur !== undefined) {
        if (selector === '[role="dialog"]' && cur.getAttribute('role') === 'dialog') return cur
        if (selector.startsWith('.') && cur.className.split(/\s+/).includes(selector.slice(1))) return cur
        cur = cur.parentElement ?? null
      }
      return null
    }

    focus() {
      if (!this.isConnected || this.disabled) return
      this.ownerDocument.activeElement = this
      this.ownerDocument.focusLog.push(this)
      if (typeof this.props?.onFocus === 'function') {
        this.props.onFocus({ target: this, currentTarget: this })
      }
    }

    matchesSimpleFocusable() {
      const tag = this.tagName
      if (tag === 'A' || tag === 'AREA') return this.hasAttribute('href')
      if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA') return !this.disabled && !this.hasAttribute('disabled')
      if (tag === 'INPUT') return !this.disabled && !this.hasAttribute('disabled') && this.getAttribute('type') !== 'hidden'
      if (tag === 'SUMMARY' || tag === 'IFRAME') return true
      if (this.hasAttribute('contenteditable') && this.getAttribute('contenteditable') !== 'false') return true
      if (this.hasAttribute('tabindex') && this.getAttribute('tabindex') !== '-1') return true
      return false
    }

    querySelectorAll() {
      const out = []
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matchesSimpleFocusable()) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    }

    findAll(predicate, out = []) {
      if (predicate(this)) out.push(this)
      for (const child of this.children) child.findAll(predicate, out)
      return out
    }
  }

  class FakeDocument {
    constructor() {
      this.body = new FakeElement('body', this)
      this.body.isConnected = true
      this.activeElement = this.body
      this.listeners = new Map()
      this.focusLog = []
    }

    createElement(tag) {
      return new FakeElement(tag, this)
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }

    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn)
    }

    listenerCount(type) {
      return this.listeners.get(type)?.size ?? 0
    }

    dispatchKey(key, extra = {}) {
      let defaultPrevented = false
      let propagationStopped = false
      const event = {
        type: 'keydown',
        key,
        keyCode: extra.keyCode ?? 0,
        shiftKey: Boolean(extra.shiftKey),
        altKey: Boolean(extra.altKey),
        ctrlKey: Boolean(extra.ctrlKey),
        metaKey: Boolean(extra.metaKey),
        isComposing: Boolean(extra.isComposing),
        preventDefault() { defaultPrevented = true },
        stopPropagation() { propagationStopped = true },
        get defaultPrevented() { return defaultPrevented },
        get propagationStopped() { return propagationStopped },
      }
      const set = this.listeners.get('keydown')
      if (set) {
        for (const fn of [...set]) fn(event)
      }
      return event
    }

    pressKey(targetEl, key, extra = {}) {
      let defaultPrevented = false
      let syntheticStopped = false
      let nativeStopped = false
      const nativeEvent = {
        type: 'keydown',
        key,
        keyCode: extra.keyCode ?? 0,
        shiftKey: Boolean(extra.shiftKey),
        altKey: Boolean(extra.altKey),
        ctrlKey: Boolean(extra.ctrlKey),
        metaKey: Boolean(extra.metaKey),
        isComposing: Boolean(extra.isComposing),
        preventDefault() { defaultPrevented = true },
        stopPropagation() { nativeStopped = true },
        get defaultPrevented() { return defaultPrevented },
        get propagationStopped() { return nativeStopped },
      }
      const syntheticEvent = {
        type: 'keydown',
        key,
        keyCode: extra.keyCode ?? 0,
        shiftKey: Boolean(extra.shiftKey),
        altKey: Boolean(extra.altKey),
        ctrlKey: Boolean(extra.ctrlKey),
        metaKey: Boolean(extra.metaKey),
        nativeEvent,
        preventDefault() { defaultPrevented = true },
        stopPropagation() { syntheticStopped = true },
        get defaultPrevented() { return defaultPrevented },
        get propagationStopped() { return syntheticStopped },
      }
      let cur = targetEl ?? this.activeElement
      while (cur && !syntheticStopped) {
        if (typeof cur.props?.onKeyDown === 'function') {
          cur.props.onKeyDown(syntheticEvent)
        }
        cur = cur.parentElement
      }
      if (!nativeStopped) {
        const set = this.listeners.get('keydown')
        if (set) {
          for (const fn of [...set]) fn(nativeEvent)
        }
      }
      return {
        defaultPrevented,
        syntheticStopped,
        nativeStopped,
      }
    }
  }

  const doc = new FakeDocument()
  const win = {
    getComputedStyle: (el) => ({
      display: el.style?.display ?? 'block',
      visibility: el.style?.visibility ?? 'visible',
    }),
  }
  return { doc, win }
}

function attachRef(ref, value) {
  if (!ref) return
  if (typeof ref === 'function') ref(value)
  else if (typeof ref === 'object') ref.current = value
}

function mountInteractiveTree(harness, rootId, renderRootFn, doc) {
  const mountRoot = doc.createElement('div')
  doc.body.appendChild(mountRoot)
  const domRecords = new Map()
  const mountedCompIds = new Set()

  function syncHostAttributes(el, props) {
    el.props = props
    el.attributes.clear()
    el.id = ''
    el.className = ''
    el.disabled = false
    el.inert = false
    for (const [k, v] of Object.entries(props)) {
      if (k === 'children' || k === 'ref' || k === 'style' || k.startsWith('on')) continue
      if (v === undefined || v === null || v === false) continue
      if (k === 'className') {
        el.setAttribute('class', String(v))
      } else if (k === 'tabIndex') {
        el.setAttribute('tabindex', String(v))
      } else if (k === 'disabled') {
        el.setAttribute('disabled', '')
      } else if (k === 'checked' || k === 'value') {
        el[k] = v
      } else {
        el.setAttribute(k, v === true ? 'true' : String(v))
      }
    }
    if (el.disabled && doc.activeElement === el) {
      doc.activeElement = doc.body
    }
  }

  function renderAndCommit() {
    const nextCompIds = []
    const nextDomKeys = new Set()
    const pendingRefs = []

    function expand(node, pathKey) {
      if (node === null || node === undefined || typeof node === 'boolean') return null
      if (typeof node === 'string' || typeof node === 'number') return node
      if (Array.isArray(node)) {
        return node.map((child, idx) => expand(child, `${pathKey}[${idx}]`))
      }
      if (node.type === harness.fakeReact.Fragment) {
        const fragKey = node.key !== undefined ? `${pathKey}:frag(${String(node.key)})` : `${pathKey}:frag`
        return expand(node.props?.children, fragKey)
      }
      if (typeof node.type === 'function') {
        const compKey = node.key !== undefined
          ? `${pathKey}:${node.type.name || 'Comp'}(${String(node.key)})`
          : `${pathKey}:${node.type.name || 'Comp'}`
        const compId = `${rootId}::${compKey}`
        const rendered = harness.render(compId, () => node.type(node.props))
        const expanded = expand(rendered, compKey)
        nextCompIds.push(compId)
        return expanded
      }
      const domKey = node.key !== undefined
        ? `${pathKey}:${String(node.type)}(${String(node.key)})`
        : `${pathKey}:${String(node.type)}`
      const children = expand(node.props?.children, domKey)
      return { kind: 'host', tag: node.type, props: node.props, domKey, children }
    }

    const rootTree = harness.render(rootId, renderRootFn)
    const expanded = expand(rootTree, 'root')
    nextCompIds.push(rootId)

    function reconcile(vnode, parentEl) {
      if (vnode === null || vnode === undefined) return ''
      if (typeof vnode === 'string' || typeof vnode === 'number') return String(vnode)
      if (Array.isArray(vnode)) {
        return vnode.map((child) => reconcile(child, parentEl)).join('')
      }
      const { tag, props, domKey, children } = vnode
      nextDomKeys.add(domKey)
      let rec = domRecords.get(domKey)
      if (!rec || rec.tag !== tag) {
        if (rec) {
          attachRef(rec.ref, null)
          if (doc.activeElement === rec.el || rec.el.contains(doc.activeElement)) {
            doc.activeElement = doc.body
          }
          rec.el.remove()
        }
        rec = { tag, el: doc.createElement(tag), ref: null }
        domRecords.set(domKey, rec)
      }
      const el = rec.el
      syncHostAttributes(el, props)
      parentEl.appendChild(el)
      el.children = []
      const text = reconcile(children, el)
      el.textContent = text
      if (rec.ref !== props.ref) {
        if (rec.ref) attachRef(rec.ref, null)
        rec.ref = props.ref ?? null
        if (rec.ref) pendingRefs.push({ ref: rec.ref, el })
      } else if (typeof rec.ref === 'function') {
        pendingRefs.push({ ref: rec.ref, el })
      }
      return text
    }

    mountRoot.children = []
    reconcile(expanded, mountRoot)

    // Clear refs and detach any DOM nodes that unmounted in this commit
    for (const [domKey, rec] of [...domRecords.entries()]) {
      if (!nextDomKeys.has(domKey)) {
        attachRef(rec.ref, null)
        if (doc.activeElement === rec.el || rec.el.contains(doc.activeElement)) {
          doc.activeElement = doc.body
        }
        rec.el.remove()
        domRecords.delete(domKey)
      }
    }
    for (const { ref, el } of pendingRefs) {
      attachRef(ref, el)
    }

    // Unmount function components that disappeared
    const nextCompSet = new Set(nextCompIds)
    for (const compId of [...mountedCompIds]) {
      if (!nextCompSet.has(compId)) {
        harness.unmount(compId)
        mountedCompIds.delete(compId)
      }
    }
    for (const compId of nextCompIds) {
      mountedCompIds.add(compId)
      harness.flushEffects(compId)
    }

    return rootTree
  }

  function settle(rounds = 3) {
    let tree
    for (let i = 0; i < rounds; i += 1) {
      tree = renderAndCommit()
    }
    return tree
  }

  function unmount() {
    for (const rec of domRecords.values()) {
      attachRef(rec.ref, null)
      rec.el.remove()
    }
    domRecords.clear()
    mountRoot.remove()
    for (const compId of [...mountedCompIds]) {
      harness.unmount(compId)
    }
    mountedCompIds.clear()
    if (doc.activeElement && !doc.activeElement.isConnected) {
      doc.activeElement = doc.body
    }
  }

  return { mountRoot, settle, unmount }
}

test('CompactRemoteDirectoryBrowser uses semantic list, aria-pressed, roving tabIndex, boundary clamping, secondary-button nav, and duplicate-path symlink keys', async (t) => {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const { doc, win } = createInteractiveModalDom()
  globalThis.document = doc
  globalThis.window = win
  let mounted = null
  t.after(() => {
    mounted?.unmount()
    globalThis.document = prevDoc
    globalThis.window = prevWin
  })

  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { CompactRemoteDirectoryBrowser } = load('client/workspace-manage/CompactRemoteDirectoryBrowser.tsx')
  const tFn = makeTranslator('en')

  const listedPaths = []
  const openedPaths = []
  let busy = false

  let currentListing = {
    path: '/home/dev',
    home: '/home/dev',
    crumbs: [{ name: 'dev', path: '/home/dev', hidden: false }],
    entries: [
      { name: '.hidden', path: '/home/dev/.hidden', hidden: true },
      { name: 'alpha', path: '/home/dev/alpha', hidden: false },
      { name: 'beta', path: '/home/dev/beta', hidden: false },
      { name: 'gamma', path: '/home/dev/gamma', hidden: false },
    ],
    truncated: false,
  }

  const listDirectory = async (targetPath) => {
    listedPaths.push(targetPath)
    return currentListing
  }

  const renderProps = () => ({
    open: true,
    busy,
    listDirectory,
    onOpen(p) { openedPaths.push(p) },
    onClose() {},
    t: tFn,
  })

  mounted = mountInteractiveTree(harness, 'dir-kbd', () => CompactRemoteDirectoryBrowser(renderProps()), doc)

  const byClass = (cls) => mounted.mountRoot.findAll((el) => el.className.split(/\s+/).includes(cls))

  mounted.settle()
  await flushAsync()
  mounted.settle()

  // Initial load must preserve useFocusTrap's initial focus on close button rather than stealing focus to row 0
  const closeBtn = byClass('zr-dir-close')[0]
  assert.ok(closeBtn)
  assert.equal(doc.activeElement, closeBtn, 'initial load must not steal focus from dialog close button to row 0')

  // Semantic list: role="list" for Safari/iOS VoiceOver with list-style: none; no listbox/option/aria-selected
  const ul = byClass('zr-dir-list')[0]
  assert.ok(ul)
  assert.equal(ul.getAttribute('role'), 'list')
  assert.equal(ul.getAttribute('aria-label'), tFn('wsManage.folderLabel'))

  const items = byClass('zr-dir-entry')
  assert.equal(items.length, 3)
  for (const li of items) {
    assert.equal(li.getAttribute('role'), null)
    assert.equal(li.getAttribute('aria-selected'), null)
    assert.equal(li.getAttribute('data-selected'), 'false')
  }

  // Initial roving tabIndex: row 0 has 0 on both buttons, rows 1..2 have -1
  let mains = byClass('zr-dir-entryMain')
  let enters = byClass('zr-dir-entryEnter')
  assert.deepEqual(mains.map((b) => b.getAttribute('tabindex')), ['0', '-1', '-1'])
  assert.deepEqual(enters.map((b) => b.getAttribute('tabindex')), ['0', '-1', '-1'])
  assert.deepEqual(mains.map((b) => b.getAttribute('aria-pressed')), [null, null, null])

  // Boundary clamping: ArrowUp on row 0 stays on row 0 (does NOT wrap to last row)
  mains[0].focus()
  let ev = doc.pressKey(mains[0], 'ArrowUp')
  mounted.settle()
  assert.equal(ev.defaultPrevented, true)
  assert.equal(doc.activeElement, mains[0], 'ArrowUp at row 0 must clamp at row 0 rather than wrap')
  assert.deepEqual(byClass('zr-dir-entryMain').map((b) => b.getAttribute('tabindex')), ['0', '-1', '-1'])

  // Clicking row 1 sets aria-pressed="true", data-selected="true", and moves roving tabIndex
  mains[1].props.onClick()
  mounted.settle()
  mains = byClass('zr-dir-entryMain')
  enters = byClass('zr-dir-entryEnter')
  const updatedItems = byClass('zr-dir-entry')
  assert.deepEqual(mains.map((b) => b.getAttribute('aria-pressed')), [null, 'true', null])
  assert.deepEqual(updatedItems.map((li) => li.getAttribute('data-selected')), ['false', 'true', 'false'])
  assert.deepEqual(mains.map((b) => b.getAttribute('tabindex')), ['-1', '0', '-1'])
  assert.deepEqual(enters.map((b) => b.getAttribute('tabindex')), ['-1', '0', '-1'])

  // ArrowDown moves focus & roving tabIndex to row 2
  ev = doc.pressKey(mains[1], 'ArrowDown')
  mounted.settle()
  assert.equal(ev.defaultPrevented, true)
  assert.equal(doc.activeElement, mains[2])
  assert.deepEqual(byClass('zr-dir-entryMain').map((b) => b.getAttribute('tabindex')), ['-1', '-1', '0'])

  // Boundary clamping: ArrowDown on last row stays on last row (does NOT wrap to row 0)
  ev = doc.pressKey(mains[2], 'ArrowDown')
  mounted.settle()
  assert.equal(ev.defaultPrevented, true)
  assert.equal(doc.activeElement, mains[2], 'ArrowDown at last row must clamp at last row rather than wrap')
  assert.deepEqual(byClass('zr-dir-entryMain').map((b) => b.getAttribute('tabindex')), ['-1', '-1', '0'])

  // Secondary button (.zr-dir-entryEnter) keyboard navigation: ArrowUp, Home, End, ArrowDown, ArrowRight
  enters = byClass('zr-dir-entryEnter')
  enters[2].focus()
  ev = doc.pressKey(enters[2], 'ArrowUp')
  mounted.settle()
  assert.equal(ev.defaultPrevented, true)
  assert.equal(doc.activeElement, byClass('zr-dir-entryMain')[1], 'ArrowUp on secondary enter button must move focus to previous row')

  enters = byClass('zr-dir-entryEnter')
  enters[1].focus()
  ev = doc.pressKey(enters[1], 'Home')
  mounted.settle()
  assert.equal(ev.defaultPrevented, true)
  assert.equal(doc.activeElement, byClass('zr-dir-entryMain')[0], 'Home on secondary enter button must jump to row 0')

  enters = byClass('zr-dir-entryEnter')
  enters[0].focus()
  ev = doc.pressKey(enters[0], 'End')
  mounted.settle()
  assert.equal(ev.defaultPrevented, true)
  assert.equal(doc.activeElement, byClass('zr-dir-entryMain')[2], 'End on secondary enter button must jump to last row')

  enters = byClass('zr-dir-entryEnter')
  const listedBeforeEnterRight = listedPaths.length
  ev = doc.pressKey(enters[1], 'ArrowRight')
  await flushAsync()
  mounted.settle()
  assert.equal(ev.defaultPrevented, true)
  assert.equal(listedPaths.length, listedBeforeEnterRight + 1)
  assert.equal(listedPaths[listedPaths.length - 1], '/home/dev/beta', 'ArrowRight on secondary enter button must enter subdirectory')

  // Modifier-key chords (Alt/Ctrl/Meta/Shift) must pass through untouched on both main and enter buttons
  mains = byClass('zr-dir-entryMain')
  enters = byClass('zr-dir-entryEnter')
  mains[1].focus()
  const listedBeforeMod = listedPaths.length
  for (const mod of [
    { key: 'ArrowRight', metaKey: true },
    { key: 'ArrowRight', altKey: true },
    { key: 'ArrowDown', ctrlKey: true },
    { key: 'ArrowUp', shiftKey: true },
    { key: 'Home', metaKey: true },
    { key: 'End', altKey: true },
  ]) {
    const resMain = doc.pressKey(mains[1], mod.key, mod)
    const resEnter = doc.pressKey(enters[1], mod.key, mod)
    assert.equal(resMain.defaultPrevented, false, 'modifier-key chords on main button must not call preventDefault')
    assert.equal(resEnter.defaultPrevented, false, 'modifier-key chords on enter button must not call preventDefault')
  }
  assert.equal(doc.activeElement, mains[1], 'modifier-key chords must not move focus')
  assert.equal(listedPaths.length, listedBeforeMod, 'Cmd/Alt+ArrowRight must not enter folder')

  // ArrowRight is blocked when locked (busy=true)
  busy = true
  mounted.settle()
  const listedBeforeLocked = listedPaths.length
  doc.pressKey(byClass('zr-dir-entryMain')[1], 'ArrowRight')
  assert.equal(listedPaths.length, listedBeforeLocked, 'ArrowRight must not navigate while locked')
  busy = false
  mounted.settle()

  // Unchecking showHidden when a hidden row was active falls back roving tabIndex safely to index 0
  const hiddenToggle = mounted.mountRoot.findAll((el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'checkbox')[0]
  hiddenToggle.props.onChange({ target: { checked: true } })
  mounted.settle()
  byClass('zr-dir-entryMain')[0].props.onClick() // selects and activates .hidden
  mounted.settle()
  mounted.mountRoot.findAll((el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'checkbox')[0].props.onChange({ target: { checked: false } })
  mounted.settle()
  assert.deepEqual(byClass('zr-dir-entryMain').map((b) => b.getAttribute('tabindex')), ['0', '-1', '-1'])

  // P1 Item 2: symlinks sharing canonical entry.path with a real directory must keep distinct keys, refs, aria-pressed, and roving focus
  currentListing = {
    path: '/home/dev',
    home: '/home/dev',
    crumbs: [{ name: 'dev', path: '/home/dev', hidden: false }],
    entries: [
      { name: 'alpha', path: '/home/dev/alpha', hidden: false },
      { name: 'inside-link', path: '/home/dev/alpha', hidden: false },
    ],
    truncated: false,
  }
  byClass('zr-dir-crumb')[0].props.onClick()
  await flushAsync()
  const symlinkTree = mounted.settle()
  const symlinkLiNodes = findNodes(symlinkTree, (n) => n.type === 'li' && n.props.className === 'zr-dir-entry')
  assert.equal(symlinkLiNodes.length, 2)
  assert.notEqual(symlinkLiNodes[0].key, symlinkLiNodes[1].key, 'duplicate canonical-path symlink rows must have distinct React keys')

  let symMains = byClass('zr-dir-entryMain')
  assert.equal(symMains.length, 2)
  assert.notEqual(symMains[0], symMains[1])

  // Selecting row 0 must only mark row 0 pressed (not row 1)
  symMains[0].props.onClick()
  mounted.settle()
  symMains = byClass('zr-dir-entryMain')
  assert.deepEqual(symMains.map((b) => b.getAttribute('aria-pressed')), ['true', null])
  assert.deepEqual(byClass('zr-dir-entry').map((li) => li.getAttribute('data-selected')), ['true', 'false'])

  // Selecting row 1 must only mark row 1 pressed (not row 0)
  symMains[1].props.onClick()
  mounted.settle()
  symMains = byClass('zr-dir-entryMain')
  assert.deepEqual(symMains.map((b) => b.getAttribute('aria-pressed')), [null, 'true'])
  assert.deepEqual(byClass('zr-dir-entry').map((li) => li.getAttribute('data-selected')), ['false', 'true'])

  // ArrowUp / Home from row 1 must focus row 0 (not get trapped on row 1) and move tabIndex to row 0
  symMains[1].focus()
  doc.pressKey(symMains[1], 'ArrowUp')
  mounted.settle()
  assert.equal(doc.activeElement, symMains[0], 'ArrowUp from symlink row must focus real directory row 0')
  assert.deepEqual(byClass('zr-dir-entryMain').map((b) => b.getAttribute('tabindex')), ['0', '-1'])

  doc.pressKey(symMains[0], 'ArrowDown')
  mounted.settle()
  assert.equal(doc.activeElement, symMains[1], 'ArrowDown from row 0 must focus symlink row 1')
  assert.deepEqual(byClass('zr-dir-entryMain').map((b) => b.getAttribute('tabindex')), ['-1', '0'])

  doc.pressKey(symMains[1], 'Home')
  mounted.settle()
  assert.equal(doc.activeElement, symMains[0], 'Home from symlink row must focus row 0')

  // Confirming and entering still pass canonical entry.path
  const openBtn = mounted.mountRoot.findAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Open')[0]
  openBtn.props.onClick()
  assert.equal(openedPaths[openedPaths.length - 1], '/home/dev/alpha')
  doc.pressKey(symMains[1], 'ArrowRight')
  await flushAsync()
  assert.equal(listedPaths[listedPaths.length - 1], '/home/dev/alpha')
})

test('CompactRemoteDirectoryBrowser real ModalDialog + useFocusTrap: inline forms, Escape layering, in-flight path edit races, Tab during creating, and hidden/truncated mkdir', async (t) => {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const { doc, win } = createInteractiveModalDom()
  globalThis.document = doc
  globalThis.window = win
  let mounted = null
  t.after(() => {
    mounted?.unmount()
    globalThis.document = prevDoc
    globalThis.window = prevWin
  })

  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { CompactRemoteDirectoryBrowser } = load('client/workspace-manage/CompactRemoteDirectoryBrowser.tsx')
  const { getActiveFocusTrapCount } = load('client/a11y/useFocusTrap.ts')
  const tFn = makeTranslator('en')

  let nextListDeferred = createDeferred()
  let lastListSignal = null
  let nextCreateImpl = async (parent, name) => `${parent}/${name}`
  let closeCount = 0
  let busy = false
  const openedPaths = []

  const renderProps = () => ({
    open: true,
    busy,
    listDirectory: (_targetPath, signal) => {
      lastListSignal = signal
      return nextListDeferred.promise
    },
    createDirectory: (parent, name) => nextCreateImpl(parent, name),
    onOpen(p) { openedPaths.push(p) },
    onClose() { closeCount += 1 },
    t: tFn,
  })

  mounted = mountInteractiveTree(harness, 'dir-focus', () => CompactRemoteDirectoryBrowser(renderProps()), doc)

  const byClass = (cls) => mounted.mountRoot.findAll((el) => el.className.split(/\s+/).includes(cls))
  const byText = (tag, text) => mounted.mountRoot.findAll((el) => el.tagName === tag && el.textContent === text)
  const byPlaceholder = (ph) => mounted.mountRoot.findAll((el) => el.tagName === 'INPUT' && el.getAttribute('placeholder') === ph)
  const getDialogEl = () => mounted.mountRoot.findAll((el) => el.getAttribute('role') === 'dialog')[0]

  // Mount triggers initial load and activates real useFocusTrap (focuses close button)
  mounted.settle()
  assert.equal(getActiveFocusTrapCount(), 1, 'real ModalDialog + useFocusTrap must be active')
  assert.equal(doc.listenerCount('keydown'), 1, 'useFocusTrap must attach document keydown listener')
  assert.equal(doc.activeElement, byClass('zr-dir-close')[0], 'useFocusTrap must focus first focusable control on mount')

  // P1 Item 1a: clicking "Edit path" during a slow initial load must NOT be overwritten when initial load resolves
  byText('BUTTON', 'Edit path')[0].props.onClick()
  mounted.settle()
  const earlyPathInput = byPlaceholder('Enter remote absolute path')[0]
  assert.equal(doc.activeElement, earlyPathInput, 'opening Edit path during initial load focuses pathInput')
  earlyPathInput.props.onChange({ target: { value: '/custom/typing' } })
  mounted.settle()

  nextListDeferred.resolve({
    path: '/home/dev',
    home: '/home/dev',
    crumbs: [{ name: 'dev', path: '/home/dev', hidden: false }],
    entries: [
      { name: 'alpha', path: '/home/dev/alpha', hidden: false },
      { name: 'beta', path: '/home/dev/beta', hidden: false },
    ],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()
  assert.equal(byClass('zr-dir-pathForm').length, 1, 'in-flight initial load must not close active path editing')
  assert.equal(byPlaceholder('Enter remote absolute path')[0].value, '/custom/typing', 'in-flight initial load must not overwrite pathDraft')
  assert.equal(doc.activeElement, byPlaceholder('Enter remote absolute path')[0], 'in-flight initial load must not steal focus from pathInput')

  // P1 Item 1b: cancelling an in-flight manual path jump via Escape aborts/invalidates it and settles loading
  const inFlightJumpDeferred = createDeferred()
  nextListDeferred = inFlightJumpDeferred
  byClass('zr-dir-pathForm')[0].props.onSubmit({ preventDefault() {} })
  mounted.settle()
  const jumpSignal = lastListSignal
  assert.equal(byClass('zr-dir-notice').some((el) => el.getAttribute('role') === 'status'), true, 'manual path jump enters loading state')

  const cancelEv = doc.pressKey(byPlaceholder('Enter remote absolute path')[0], 'Escape')
  mounted.settle()
  assert.equal(cancelEv.defaultPrevented, true)
  assert.equal(closeCount, 0, 'Escape on path input must not close modal via useFocusTrap')
  assert.equal(jumpSignal?.aborted, true, 'cancelling in-flight manual path jump must abort the request')
  assert.equal(byClass('zr-dir-notice').some((el) => el.getAttribute('role') === 'status'), false, 'cancelling in-flight manual path jump must settle loading')
  assert.equal(doc.activeElement, byText('BUTTON', 'Edit path')[0], 'Escape on path input must restore focus to Edit path button')

  // Re-open Edit path and start typing a new path; late resolution of the cancelled jump must be ignored
  byText('BUTTON', 'Edit path')[0].props.onClick()
  mounted.settle()
  byPlaceholder('Enter remote absolute path')[0].props.onChange({ target: { value: '/new/draft' } })
  mounted.settle()
  inFlightJumpDeferred.resolve({
    path: '/custom/typing',
    home: '/home/dev',
    crumbs: [{ name: 'typing', path: '/custom/typing', hidden: false }],
    entries: [{ name: 'stale-jump', path: '/custom/typing/stale-jump', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()
  assert.equal(byClass('zr-dir-pathForm').length, 1, 'cancelled manual path jump resolving late must not exit editingPath')
  assert.equal(byPlaceholder('Enter remote absolute path')[0].value, '/new/draft', 'cancelled jump resolving late must not overwrite new pathDraft')
  assert.equal(doc.activeElement, byPlaceholder('Enter remote absolute path')[0])

  // P1 Item 1c: submitting /b and editing pathInput to /c before /b resolves must keep editingPath open with /c and retain focus
  byPlaceholder('Enter remote absolute path')[0].props.onChange({ target: { value: '/b' } })
  mounted.settle()
  const editDuringSubmitDeferred = createDeferred()
  nextListDeferred = editDuringSubmitDeferred
  byClass('zr-dir-pathForm')[0].props.onSubmit({ preventDefault() {} })
  mounted.settle()
  byPlaceholder('Enter remote absolute path')[0].props.onChange({ target: { value: '/c' } })
  mounted.settle()
  editDuringSubmitDeferred.resolve({
    path: '/b',
    home: '/home/dev',
    crumbs: [{ name: 'b', path: '/b', hidden: false }],
    entries: [{ name: 'child-b', path: '/b/child-b', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()
  assert.equal(byClass('zr-dir-pathForm').length, 1, 'editing pathInput while submit is in-flight must keep editingPath open when /b resolves')
  assert.equal(byPlaceholder('Enter remote absolute path')[0].value, '/c', 'in-flight /b resolving after edit to /c must not overwrite pathDraft')
  assert.equal(doc.activeElement, byPlaceholder('Enter remote absolute path')[0], 'in-flight /b resolving after edit to /c must keep focus on pathInput')

  // Escape while locked (busy=true) must not close path form or modal (tested via real Escape dispatch)
  busy = true
  mounted.settle()
  doc.pressKey(byClass('zr-dir-pathForm')[0], 'Escape')
  mounted.settle()
  assert.equal(byClass('zr-dir-pathForm').length, 1, 'Escape must not close path form while locked')
  assert.equal(closeCount, 0)
  busy = false
  mounted.settle()

  // Close path edit via Escape so we are back in normal listing view
  doc.pressKey(byPlaceholder('Enter remote absolute path')[0], 'Escape')
  mounted.settle()
  assert.equal(byClass('zr-dir-pathForm').length, 0)
  assert.equal(doc.activeElement, byText('BUTTON', 'Edit path')[0])

  const bodyEl = byClass('zr-dir-body')[0]
  assert.equal(bodyEl.getAttribute('tabindex'), '-1')

  // Opening New folder sets aria-expanded=true and auto-focuses mkdirName input
  let newFolderBtn = byText('BUTTON', 'New folder')[0]
  assert.equal(newFolderBtn.getAttribute('aria-expanded'), null)
  newFolderBtn.props.onClick()
  mounted.settle()
  newFolderBtn = byText('BUTTON', 'New folder')[0]
  assert.equal(newFolderBtn.getAttribute('aria-expanded'), 'true')
  assert.equal(doc.activeElement, byPlaceholder('New folder name')[0], 'opening New folder must auto-focus mkdir input')

  // IME composition Escape (isComposing / keyCode 229) stops native propagation so real useFocusTrap does NOT close modal
  const imeEv = doc.pressKey(byPlaceholder('New folder name')[0], 'Escape', { isComposing: true })
  mounted.settle()
  assert.equal(imeEv.defaultPrevented, false, 'IME Escape must not call preventDefault')
  assert.equal(imeEv.syntheticStopped, true)
  assert.equal(imeEv.nativeStopped, true, 'IME Escape must stop native propagation before useFocusTrap')
  assert.equal(byClass('zr-dir-mkdir').length, 1, 'IME Escape must not close mkdir form')
  assert.equal(closeCount, 0, 'IME Escape must not close modal via useFocusTrap')

  // Escape via real document keydown (useFocusTrap -> ModalDialog onEscape) while mkdir is open closes mkdir form, NOT modal
  byClass('zr-dir-close')[0].focus()
  doc.dispatchKey('Escape')
  mounted.settle()
  assert.equal(closeCount, 0, 'document Escape via useFocusTrap must close mkdir form before closing dialog')
  assert.equal(byClass('zr-dir-mkdir').length, 0)
  assert.equal(doc.activeElement, byText('BUTTON', 'New folder')[0])

  // Real document Escape when both inline forms are closed invokes onClose through useFocusTrap
  doc.dispatchKey('Escape')
  assert.equal(closeCount, 1, 'document Escape via useFocusTrap calls onClose when no inline form is open')

  // P2 Item 3a: pressing Tab while creating === true makes useFocusTrap focus [role="dialog"]; failed create must recover focus to mkdirInput
  byText('BUTTON', 'New folder')[0].props.onClick()
  mounted.settle()
  byPlaceholder('New folder name')[0].props.onChange({ target: { value: 'fail-dir' } })
  mounted.settle()

  const failedCreateDeferred = createDeferred()
  nextCreateImpl = () => failedCreateDeferred.promise
  byClass('zr-dir-mkdir')[0].props.onSubmit({ preventDefault() {} })
  mounted.settle()
  assert.equal(byPlaceholder('New folder name')[0].disabled, true)

  // Press Tab via real useFocusTrap while all controls are disabled -> focus lands on [role="dialog"]
  const tabDuringCreate = doc.dispatchKey('Tab')
  assert.equal(tabDuringCreate.defaultPrevented, true, 'useFocusTrap must intercept Tab while all controls are disabled')
  assert.equal(doc.activeElement, getDialogEl(), 'useFocusTrap focuses [role="dialog"] when all controls are disabled')

  failedCreateDeferred.reject(new Error('EACCES: permission denied'))
  await flushAsync()
  mounted.settle()
  assert.equal(byPlaceholder('New folder name')[0].disabled, false)
  assert.equal(doc.activeElement, byPlaceholder('New folder name')[0], 'failed createDirectory must recover focus from [role="dialog"] back to mkdirInput')

  // P2 Item 3b + P2 Item 4a: pressing Tab during creating === true + creating hidden folder (.work) with showHidden === false
  // Must auto-enable showHidden, select/focus .work (recovering from [role="dialog"]), and submit /home/dev/.work
  byPlaceholder('New folder name')[0].props.onChange({ target: { value: '.work' } })
  mounted.settle()
  const hiddenCreateDeferred = createDeferred()
  nextCreateImpl = () => hiddenCreateDeferred.promise
  nextListDeferred = createDeferred()
  byClass('zr-dir-mkdir')[0].props.onSubmit({ preventDefault() {} })
  mounted.settle()

  doc.dispatchKey('Tab')
  assert.equal(doc.activeElement, getDialogEl(), 'Tab while creating focuses [role="dialog"]')

  hiddenCreateDeferred.resolve('/home/dev/.work')
  nextListDeferred.resolve({
    path: '/home/dev',
    home: '/home/dev',
    crumbs: [{ name: 'dev', path: '/home/dev', hidden: false }],
    entries: [
      { name: '.work', path: '/home/dev/.work', hidden: true },
      { name: 'alpha', path: '/home/dev/alpha', hidden: false },
    ],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()

  const showHiddenCheckbox = mounted.mountRoot.findAll((el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'checkbox')[0]
  assert.equal(showHiddenCheckbox.checked, true, 'creating a hidden directory must auto-enable showHidden')
  const workBtn = byClass('zr-dir-entryMain').find((el) => el.textContent === '.work')
  assert.ok(workBtn, 'newly created hidden directory .work must be visible')
  assert.equal(workBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(doc.activeElement, workBtn, 'successful createDirectory must recover focus from [role="dialog"] onto created hidden row')
  byText('BUTTON', 'Open')[0].props.onClick()
  assert.equal(openedPaths[openedPaths.length - 1], '/home/dev/.work')

  // P2 Item 4b: creating a directory that is absent from a truncated listing must NOT keep an invisible selection
  byText('BUTTON', 'New folder')[0].props.onClick()
  mounted.settle()
  byPlaceholder('New folder name')[0].props.onChange({ target: { value: 'zzz-truncated' } })
  mounted.settle()
  nextCreateImpl = async (parent, name) => `${parent}/${name}`
  nextListDeferred = createDeferred()
  nextListDeferred.resolve({
    path: '/home/dev',
    home: '/home/dev',
    crumbs: [{ name: 'dev', path: '/home/dev', hidden: false }],
    entries: [
      { name: 'alpha', path: '/home/dev/alpha', hidden: false },
      { name: 'beta', path: '/home/dev/beta', hidden: false },
    ],
    truncated: true,
  })
  byClass('zr-dir-mkdir')[0].props.onSubmit({ preventDefault() {} })
  await flushAsync()
  mounted.settle()

  const truncMains = byClass('zr-dir-entryMain')
  assert.equal(truncMains[0].getAttribute('aria-pressed'), null, 'row 0 must not be aria-pressed when created entry is absent')
  assert.equal(doc.activeElement, truncMains[0], 'batched truncated refresh focuses row 0')
  byText('BUTTON', 'Open')[0].props.onClick()
  assert.equal(openedPaths[openedPaths.length - 1], '/home/dev', 'effectiveTarget must fall back to listing.path when created entry is absent from truncated listing')

  // Failed manual path submit retains focus in pathInput instead of stealing focus to stale entries
  byText('BUTTON', 'Edit path')[0].props.onClick()
  mounted.settle()
  const pathInput = byPlaceholder('Enter remote absolute path')[0]
  assert.equal(doc.activeElement, pathInput)
  const pathImeEv = doc.pressKey(pathInput, 'Escape', { keyCode: 229 })
  mounted.settle()
  assert.equal(pathImeEv.defaultPrevented, false)
  assert.equal(pathImeEv.nativeStopped, true)
  assert.equal(byClass('zr-dir-pathForm').length, 1)

  pathInput.props.onChange({ target: { value: '/does/not/exist' } })
  mounted.settle()
  nextListDeferred = createDeferred()
  byClass('zr-dir-pathForm')[0].props.onSubmit({ preventDefault() {} })
  mounted.settle()
  assert.equal(doc.activeElement, pathInput)
  nextListDeferred.reject(new Error('ENOENT: no such directory'))
  await flushAsync()
  mounted.settle()
  assert.equal(doc.activeElement, pathInput, 'failed manual path submit must retain focus in pathInput')

  // Successful manual path submit unmounts pathForm and moves focus to new listing
  pathInput.props.onChange({ target: { value: '/home/dev/valid' } })
  mounted.settle()
  nextListDeferred = createDeferred()
  byClass('zr-dir-pathForm')[0].props.onSubmit({ preventDefault() {} })
  nextListDeferred.resolve({
    path: '/home/dev/valid',
    home: '/home/dev',
    crumbs: [{ name: 'valid', path: '/home/dev/valid', hidden: false }],
    entries: [{ name: 'child1', path: '/home/dev/valid/child1', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()
  assert.equal(byClass('zr-dir-pathForm').length, 0)
  assert.equal(doc.activeElement, byClass('zr-dir-entryMain')[0])

  // User-moved focus during load is preserved (post-load must not steal focus)
  nextListDeferred = createDeferred()
  byClass('zr-dir-entryEnter')[0].props.onClick()
  assert.equal(doc.activeElement, bodyEl, 'entering folder from list moves focus to .zr-dir-body before unmounting list')
  mounted.settle()
  const cancelBtn = byText('BUTTON', 'Cancel')[0]
  cancelBtn.focus()
  nextListDeferred.resolve({
    path: '/home/dev/valid/child1',
    home: '/home/dev',
    crumbs: [{ name: 'child1', path: '/home/dev/valid/child1', hidden: false }],
    entries: [{ name: 'leaf', path: '/home/dev/valid/child1/leaf', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()
  assert.equal(doc.activeElement, cancelBtn, 'post-load must not steal focus from user-focused dialog control')

  // Empty directory load keeps focus safely on .zr-dir-body
  byClass('zr-dir-entryMain')[0].focus()
  nextListDeferred = createDeferred()
  byClass('zr-dir-entryEnter')[0].props.onClick()
  mounted.settle()
  nextListDeferred.resolve({
    path: '/home/dev/valid/child1/leaf',
    home: '/home/dev',
    crumbs: [{ name: 'leaf', path: '/home/dev/valid/child1/leaf', hidden: false }],
    entries: [],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()
  assert.equal(doc.activeElement, bodyEl)

  // Disabled targets fall back to .zr-dir-body instead of dropping focus to document.body
  byText('BUTTON', 'New folder')[0].props.onClick()
  mounted.settle()
  nextListDeferred = createDeferred()
  byClass('zr-dir-crumb')[0].props.onClick()
  mounted.settle()
  assert.equal(byText('BUTTON', 'New folder')[0].disabled, true)
  doc.pressKey(byClass('zr-dir-mkdir')[0], 'Escape')
  mounted.settle()
  assert.equal(doc.activeElement, bodyEl, 'Escape with disabled mkdirTrigger must fall back to .zr-dir-body')

  busy = true
  doc.activeElement = doc.body
  nextListDeferred.resolve({
    path: '/home/dev/valid/child1/leaf',
    home: '/home/dev',
    crumbs: [{ name: 'leaf', path: '/home/dev/valid/child1/leaf', hidden: false }],
    entries: [{ name: 'locked-row', path: '/home/dev/valid/child1/leaf/locked-row', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()
  assert.equal(byClass('zr-dir-entryMain')[0].disabled, true)
  assert.equal(doc.activeElement, bodyEl, 'post-load with disabled entry buttons must fall back to .zr-dir-body')

  // Unmount cleans up useFocusTrap listener and trap stack
  mounted.unmount()
  assert.equal(getActiveFocusTrapCount(), 0, 'unmounting dialog must remove active focus trap')
  assert.equal(doc.listenerCount('keydown'), 0, 'unmounting dialog must remove document keydown listener')
})

test('CompactRemoteDirectoryBrowser path edit shows visible Cancel button and exits edit mode on subdirectory navigation', async (t) => {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const { doc, win } = createInteractiveModalDom()
  globalThis.document = doc
  globalThis.window = win
  let mounted = null
  t.after(() => {
    mounted?.unmount()
    globalThis.document = prevDoc
    globalThis.window = prevWin
  })

  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { CompactRemoteDirectoryBrowser } = load('client/workspace-manage/CompactRemoteDirectoryBrowser.tsx')
  const tFn = makeTranslator('en')

  let nextListDeferred = createDeferred()
  let lastListSignal = null
  let busy = false

  mounted = mountInteractiveTree(
    harness,
    'dir-path-cancel',
    () => CompactRemoteDirectoryBrowser({
      open: true,
      busy,
      listDirectory: (_targetPath, signal) => {
        lastListSignal = signal
        return nextListDeferred.promise
      },
      onOpen() {},
      onClose() {},
      t: tFn,
    }),
    doc,
  )

  const byClass = (cls) => mounted.mountRoot.findAll((el) => el.className.split(/\s+/).includes(cls))
  const byText = (tag, text) => mounted.mountRoot.findAll((el) => el.tagName === tag && el.textContent === text)
  const byPlaceholder = (ph) => mounted.mountRoot.findAll((el) => el.tagName === 'INPUT' && el.getAttribute('placeholder') === ph)

  mounted.settle()
  nextListDeferred.resolve({
    path: '/home/dev',
    home: '/home/dev',
    crumbs: [{ name: 'dev', path: '/home/dev', hidden: false }],
    entries: [
      { name: 'alpha', path: '/home/dev/alpha', hidden: false },
      { name: 'beta', path: '/home/dev/beta', hidden: false },
    ],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()

  // 1. Entering path edit mode renders Go + visible Cancel button in .zr-dir-pathForm
  byText('BUTTON', 'Edit path')[0].props.onClick()
  mounted.settle()
  const pathForm = byClass('zr-dir-pathForm')[0]
  assert.ok(pathForm, 'path edit form should be rendered')
  const formButtons = pathForm.findAll((el) => el.tagName === 'BUTTON')
  assert.deepEqual(
    formButtons.map((btn) => ({ type: btn.getAttribute('type'), cls: btn.className, text: btn.textContent })),
    [
      { type: 'submit', cls: 'zr-dir-btn', text: 'Go' },
      { type: 'button', cls: 'zr-dir-btn', text: 'Cancel' },
    ],
  )

  // Editing draft then clicking Cancel restores breadcrumbs, resets draft, and restores focus to Edit path
  byPlaceholder('Enter remote absolute path')[0].props.onChange({ target: { value: '/unsaved/draft' } })
  mounted.settle()
  formButtons[1].props.onClick()
  mounted.settle()
  assert.equal(byClass('zr-dir-pathForm').length, 0, 'Cancel button must exit editingPath')
  assert.equal(byClass('zr-dir-crumbs').length, 1, 'Cancel button must restore breadcrumbs')
  assert.equal(doc.activeElement, byText('BUTTON', 'Edit path')[0], 'Cancel button must restore focus to Edit path')

  // Re-opening Edit path confirms draft was reset to current listing path
  byText('BUTTON', 'Edit path')[0].props.onClick()
  mounted.settle()
  assert.equal(byPlaceholder('Enter remote absolute path')[0].value, '/home/dev')

  // Cancel button aborts an in-flight manual path jump just like Escape
  const jumpDeferred = createDeferred()
  nextListDeferred = jumpDeferred
  byClass('zr-dir-pathForm')[0].props.onSubmit({ preventDefault() {} })
  mounted.settle()
  const jumpSignal = lastListSignal
  byClass('zr-dir-pathForm')[0].findAll((el) => el.tagName === 'BUTTON')[1].props.onClick()
  mounted.settle()
  assert.equal(jumpSignal?.aborted, true, 'Cancel button must abort in-flight manual path jump')
  assert.equal(byClass('zr-dir-pathForm').length, 0)

  // 2. Clicking subdirectory enter button while in editingPath exits editingPath and updates breadcrumbs + draft
  byText('BUTTON', 'Edit path')[0].props.onClick()
  mounted.settle()
  byPlaceholder('Enter remote absolute path')[0].props.onChange({ target: { value: '/stale/draft' } })
  mounted.settle()
  nextListDeferred = createDeferred()
  byClass('zr-dir-entryEnter')[0].props.onClick()
  mounted.settle()
  nextListDeferred.resolve({
    path: '/home/dev/alpha',
    home: '/home/dev',
    crumbs: [
      { name: 'dev', path: '/home/dev', hidden: false },
      { name: 'alpha', path: '/home/dev/alpha', hidden: false },
    ],
    entries: [{ name: 'nested', path: '/home/dev/alpha/nested', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()
  assert.equal(byClass('zr-dir-pathForm').length, 0, 'entering subdirectory via enter button must exit editingPath')
  assert.deepEqual(byClass('zr-dir-crumb').map((el) => el.textContent), ['Home', 'alpha'])

  // Re-opening Edit path shows the new subdirectory path
  byText('BUTTON', 'Edit path')[0].props.onClick()
  mounted.settle()
  assert.equal(byPlaceholder('Enter remote absolute path')[0].value, '/home/dev/alpha')

  // 3. Double-clicking subdirectory row while in editingPath also exits editingPath
  nextListDeferred = createDeferred()
  byClass('zr-dir-entryMain')[0].props.onDoubleClick()
  mounted.settle()
  nextListDeferred.resolve({
    path: '/home/dev/alpha/nested',
    home: '/home/dev',
    crumbs: [
      { name: 'dev', path: '/home/dev', hidden: false },
      { name: 'alpha', path: '/home/dev/alpha', hidden: false },
      { name: 'nested', path: '/home/dev/alpha/nested', hidden: false },
    ],
    entries: [],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()
  assert.equal(byClass('zr-dir-pathForm').length, 0, 'double-clicking subdirectory must exit editingPath')
  assert.deepEqual(byClass('zr-dir-crumb').map((el) => el.textContent), ['Home', 'alpha', 'nested'])

  // 4. Typing in pathInput while a subdirectory load is in-flight preserves editingPath and user draft
  byText('BUTTON', 'Edit path')[0].props.onClick()
  mounted.settle()
  byClass('zr-dir-pathForm')[0].findAll((el) => el.tagName === 'BUTTON')[1].props.onClick()
  mounted.settle()
  // Go back to /home/dev so we have entries to click
  nextListDeferred = createDeferred()
  byClass('zr-dir-crumb')[0].props.onClick()
  nextListDeferred.resolve({
    path: '/home/dev',
    home: '/home/dev',
    crumbs: [{ name: 'dev', path: '/home/dev', hidden: false }],
    entries: [{ name: 'beta', path: '/home/dev/beta', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()

  byText('BUTTON', 'Edit path')[0].props.onClick()
  mounted.settle()
  nextListDeferred = createDeferred()
  byClass('zr-dir-entryEnter')[0].props.onClick()
  mounted.settle()
  byPlaceholder('Enter remote absolute path')[0].props.onChange({ target: { value: '/typed/during/nav' } })
  mounted.settle()
  nextListDeferred.resolve({
    path: '/home/dev/beta',
    home: '/home/dev',
    crumbs: [
      { name: 'dev', path: '/home/dev', hidden: false },
      { name: 'beta', path: '/home/dev/beta', hidden: false },
    ],
    entries: [],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()
  assert.equal(byClass('zr-dir-pathForm').length, 1, 'typing while subdirectory load is in-flight must keep editingPath open')
  assert.equal(byPlaceholder('Enter remote absolute path')[0].value, '/typed/during/nav')

  // 5. Navigating via ArrowRight while in editingPath exits editingPath and updates breadcrumbs + draft on success
  byClass('zr-dir-pathForm')[0].findAll((el) => el.tagName === 'BUTTON')[1].props.onClick()
  mounted.settle()
  nextListDeferred = createDeferred()
  byClass('zr-dir-crumb')[0].props.onClick()
  nextListDeferred.resolve({
    path: '/home/dev',
    home: '/home/dev',
    crumbs: [{ name: 'dev', path: '/home/dev', hidden: false }],
    entries: [{ name: 'gamma', path: '/home/dev/gamma', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()

  byText('BUTTON', 'Edit path')[0].props.onClick()
  mounted.settle()
  byPlaceholder('Enter remote absolute path')[0].props.onChange({ target: { value: '/draft/before/arrow' } })
  mounted.settle()
  nextListDeferred = createDeferred()
  byClass('zr-dir-entryMain')[0].props.onKeyDown({ key: 'ArrowRight', preventDefault() {} })
  mounted.settle()
  nextListDeferred.resolve({
    path: '/home/dev/gamma',
    home: '/home/dev',
    crumbs: [
      { name: 'dev', path: '/home/dev', hidden: false },
      { name: 'gamma', path: '/home/dev/gamma', hidden: false },
    ],
    entries: [{ name: 'locked-dir', path: '/home/dev/gamma/locked-dir', hidden: false }],
    truncated: false,
  })
  await flushAsync()
  mounted.settle()
  assert.equal(byClass('zr-dir-pathForm').length, 0, 'ArrowRight subdirectory navigation must exit editingPath on success')
  assert.deepEqual(byClass('zr-dir-crumb').map((el) => el.textContent), ['Home', 'gamma'])
  byText('BUTTON', 'Edit path')[0].props.onClick()
  mounted.settle()
  assert.equal(byPlaceholder('Enter remote absolute path')[0].value, '/home/dev/gamma')

  // 6. Subdirectory navigation failure while in editingPath preserves editingPath and user's draft
  byPlaceholder('Enter remote absolute path')[0].props.onChange({ target: { value: '/keep/my/draft' } })
  mounted.settle()
  nextListDeferred = createDeferred()
  byClass('zr-dir-entryMain')[0].props.onKeyDown({ key: 'ArrowRight', preventDefault() {} })
  mounted.settle()
  nextListDeferred.reject(new Error('permission denied'))
  await flushAsync()
  mounted.settle()
  assert.equal(byClass('zr-dir-pathForm').length, 1, 'failed subdirectory navigation must keep editingPath open')
  assert.equal(byPlaceholder('Enter remote absolute path')[0].value, '/keep/my/draft', 'failed subdirectory navigation must preserve user draft')
})

test('KMN-71 A2: makePrimaryFolderInDraft and computeEditDiff block unavailable primary while allowing rename-only and secondary unavailable', () => {
  const baseWithSecondary = {
    ...wsManage.createWorkspaceEditDraft('Workspace', [
      { kind: 'dir', path: '/ok' },
      { kind: 'dir', path: '/missing' },
      { kind: 'dir', path: '/ok-2' },
    ]),
    unavailablePaths: ['/missing'],
  }

  const refusedPromote = wsManage.makePrimaryFolderInDraft(baseWithSecondary, '/missing')
  assert.equal(refusedPromote, baseWithSecondary)
  assert.deepEqual(refusedPromote.folders.map((f) => f.path), ['/ok', '/missing', '/ok-2'])

  const allowedPromote = wsManage.makePrimaryFolderInDraft(baseWithSecondary, '/ok-2')
  assert.deepEqual(allowedPromote.folders.map((f) => f.path), ['/ok-2', '/ok', '/missing'])
  assert.deepEqual(wsManage.computeEditDiff(allowedPromote), {
    titleChanged: false,
    foldersChanged: true,
    trimmedTitle: 'Workspace',
    primaryUnavailable: false,
    hasSecondaryUnavailable: true,
    canSubmit: true,
  })

  const unavailablePrimary = {
    ...wsManage.createWorkspaceEditDraft('Original', [
      { kind: 'dir', path: '/missing-primary' },
      { kind: 'dir', path: '/ok' },
    ]),
    unavailablePaths: ['/missing-primary'],
  }

  const renameOnly = { ...unavailablePrimary, title: 'Renamed' }
  assert.deepEqual(wsManage.computeEditDiff(renameOnly), {
    titleChanged: true,
    foldersChanged: false,
    trimmedTitle: 'Renamed',
    primaryUnavailable: true,
    hasSecondaryUnavailable: false,
    canSubmit: true,
  })

  const foldersModifiedWithDeadPrimary = wsManage.addFolderToDraft(unavailablePrimary, '/extra')
  assert.deepEqual(wsManage.computeEditDiff(foldersModifiedWithDeadPrimary), {
    titleChanged: false,
    foldersChanged: true,
    trimmedTitle: 'Original',
    primaryUnavailable: true,
    hasSecondaryUnavailable: false,
    canSubmit: false,
  })

  const bothModifiedWithDeadPrimary = { ...foldersModifiedWithDeadPrimary, title: 'Renamed' }
  assert.equal(wsManage.computeEditDiff(bothModifiedWithDeadPrimary).canSubmit, false)

  const afterPromotingOk = wsManage.makePrimaryFolderInDraft(foldersModifiedWithDeadPrimary, '/ok')
  assert.deepEqual(wsManage.computeEditDiff(afterPromotingOk), {
    titleChanged: false,
    foldersChanged: true,
    trimmedTitle: 'Original',
    primaryUnavailable: false,
    hasSecondaryUnavailable: true,
    canSubmit: true,
  })

  const afterRemovingDeadPrimary = wsManage.removeFolderFromDraft(unavailablePrimary, '/missing-primary')
  assert.deepEqual(wsManage.computeEditDiff(afterRemovingDeadPrimary), {
    titleChanged: false,
    foldersChanged: true,
    trimmedTitle: 'Original',
    primaryUnavailable: false,
    hasSecondaryUnavailable: false,
    canSubmit: true,
  })
})

test('KMN-71 A2: RemoteWorkspaceModals disables makePrimary for unavailable row, keeps remove enabled, renders error/warn notices, and enforces primary guard', async () => {
  const remoteWord = /远端|远程|remote/i
  for (const key of [
    'wsManage.makePrimaryUnavailableHint',
    'wsManage.primaryUnavailableNotice',
    'wsManage.secondaryUnavailableNotice',
  ]) {
    assert.equal(typeof locales.zh[key], 'string', `missing zh key ${key}`)
    assert.equal(typeof locales.en[key], 'string', `missing en key ${key}`)
    assert.ok(locales.zh[key].trim().length > 0, `empty zh key ${key}`)
    assert.ok(locales.en[key].trim().length > 0, `empty en key ${key}`)
    assert.equal(remoteWord.test(locales.zh[key]), false, `zh ${key} must stay neutral for local modals`)
    assert.equal(remoteWord.test(locales.en[key]), false, `en ${key} must stay neutral for local modals`)
  }

  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { RemoteWorkspaceModals } = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const tFn = makeTranslator('en')

  const onlineStore = createFakeStatusStore({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      servers: {
        a1b2c3d4: {
          state: 'online',
          versionMismatch: false,
          serverName: 'Studio',
          bridgedPlugins: [],
          capabilities: ['workspace/manage', 'directory-picker/browse'],
          hostPlatform: 'darwin',
          hostHome: '/Users/dev',
        },
      },
      hasServersMap: true,
      asOf: 1,
    },
  })

  const case1Edits = []
  const case1Ws = {
    workspaceId: 'zr~a1b2c3d4~ws-sec',
    title: 'Studio · Sec App',
    path: '/Users/dev/ok',
    defaultEnvironmentId: 'zr~a1b2c3d4~env-sec',
  }
  const case1Env = {
    environmentId: 'zr~a1b2c3d4~env-sec',
    resources: [
      { kind: 'dir', path: '/Users/dev/ok' },
      { kind: 'dir', path: '/Users/dev/missing' },
    ],
  }
  const case1Api = {
    fsList: async () => ({ path: '/Users/dev', home: '/Users/dev', crumbs: [], entries: [], truncated: false }),
    fsMkdir: async () => '/Users/dev/new',
    workspaceCreate: async () => ({ ok: true, created: true, workspace: {}, virtualSessionId: null }),
    workspaceCheckResources: async (_s, _w, resources) => ({
      ok: true,
      unavailable: resources.filter((r) => r.path.includes('missing')).map((r) => r.path),
    }),
    workspaceEdit: async (_s, input) => {
      case1Edits.push(input)
      return { ok: true, renamed: false, foldersUpdated: true }
    },
    workspaceDelete: async () => ({ ok: true, deleted: true }),
  }
  let case1Factory = null
  const renderCase1 = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [case1Ws] }),
    useEnvironments: (sel) => sel([case1Env]),
    openSession: () => {},
    statusStore: onlineStore,
    api: case1Api,
    t: tFn,
    initialRequest: { mode: 'edit', workspaceId: case1Ws.workspaceId, serverId: 'a1b2c3d4' },
    renderFactorySlot: (_name, props) => {
      case1Factory = props
      return { type: 'factory-browser', props }
    },
  })

  let tree1 = harness.settle('kmn71-sec', renderCase1)
  await flushAsync()
  tree1 = harness.settle('kmn71-sec', renderCase1)

  const secRows = findNodes(tree1, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
  assert.equal(secRows.length, 2)
  const missingRow = secRows[1]
  assert.equal(missingRow.props['data-unavailable'], 'true')
  const makePrimaryBtn = findNodes(missingRow, (n) => n.type === 'button' && textOf(n) === 'Set as primary')[0]
  assert.equal(makePrimaryBtn.props.disabled, true)
  assert.equal(makePrimaryBtn.props.title, tFn('wsManage.makePrimaryUnavailableHint'))
  const removeMissingBtn = findNodes(missingRow, (n) => n.type === 'button' && textOf(n) === 'Remove')[0]
  assert.equal(removeMissingBtn.props.disabled, false)

  makePrimaryBtn.props.onClick()
  tree1 = harness.settle('kmn71-sec', renderCase1)
  assert.deepEqual(
    findNodes(tree1, (n) => n.props?.className === 'zr-ws-folderPath').map((n) => n.props.title),
    ['/Users/dev/ok', '/Users/dev/missing'],
  )

  const warnNotice = findNodes(
    tree1,
    (n) => n.type === 'p' && n.props.className === 'zr-ws-notice' && n.props['data-tone'] === 'warn' && n.props.role === 'status',
  )
  assert.equal(warnNotice.length, 1)
  assert.equal(textOf(warnNotice[0]), tFn('wsManage.secondaryUnavailableNotice'))
  assert.equal(
    findNodes(tree1, (n) => n.type === 'p' && n.props.className === 'zr-ws-notice' && n.props['data-tone'] === 'error').length,
    0,
  )

  findNodes(tree1, (n) => n.type === 'button' && textOf(n) === 'Add folder')[0].props.onClick()
  tree1 = harness.settle('kmn71-sec', renderCase1)
  case1Factory.onOpen('/Users/dev/extra')
  await flushAsync()
  tree1 = harness.settle('kmn71-sec', renderCase1)
  const saveBtn1 = findNodes(tree1, (n) => n.type === 'button' && n.props.type === 'submit')[0]
  assert.equal(saveBtn1.props.disabled, false)
  findNodes(tree1, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flushAsync()
  assert.equal(case1Edits.length, 1)
  assert.deepEqual(case1Edits[0].resources, [
    { kind: 'dir', path: '/Users/dev/ok' },
    { kind: 'dir', path: '/Users/dev/missing' },
    { kind: 'dir', path: '/Users/dev/extra' },
  ])
  harness.unmount('kmn71-sec')

  const case2Edits = []
  const case2Ws = {
    workspaceId: 'zr~a1b2c3d4~ws-prim',
    title: 'Studio · Prim App',
    path: '/Users/dev/missing-primary',
    defaultEnvironmentId: 'zr~a1b2c3d4~env-prim',
  }
  const case2Env = {
    environmentId: 'zr~a1b2c3d4~env-prim',
    resources: [
      { kind: 'dir', path: '/Users/dev/missing-primary' },
      { kind: 'dir', path: '/Users/dev/ok-secondary' },
    ],
  }
  const case2Api = {
    ...case1Api,
    workspaceEdit: async (_s, input) => {
      case2Edits.push(input)
      return { ok: true, renamed: Boolean(input.title), foldersUpdated: Boolean(input.resources) }
    },
  }

  const renderCase2Rename = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [case2Ws] }),
    useEnvironments: (sel) => sel([case2Env]),
    openSession: () => {},
    statusStore: onlineStore,
    api: case2Api,
    t: tFn,
    initialRequest: { mode: 'edit', workspaceId: case2Ws.workspaceId, serverId: 'a1b2c3d4' },
  })
  let tree2Rename = harness.settle('kmn71-prim-rename', renderCase2Rename)
  await flushAsync()
  tree2Rename = harness.settle('kmn71-prim-rename', renderCase2Rename)

  assert.equal(
    findNodes(tree2Rename, (n) => n.type === 'p' && n.props.className === 'zr-ws-notice' && n.props['data-tone'] === 'error').length,
    0,
  )
  findNodes(tree2Rename, (n) => n.type === 'input' && n.props.placeholder === 'Enter workspace name')[0].props.onChange({
    target: { value: 'Renamed Only' },
  })
  tree2Rename = harness.settle('kmn71-prim-rename', renderCase2Rename)
  assert.equal(findNodes(tree2Rename, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, false)
  findNodes(tree2Rename, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flushAsync()
  assert.equal(case2Edits.length, 1)
  assert.equal(case2Edits[0].title, 'Renamed Only')
  assert.equal('resources' in case2Edits[0], false)
  harness.unmount('kmn71-prim-rename')

  case2Edits.length = 0
  let case2Factory = null
  const renderCase2Folders = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [case2Ws] }),
    useEnvironments: (sel) => sel([case2Env]),
    openSession: () => {},
    statusStore: onlineStore,
    api: case2Api,
    t: tFn,
    initialRequest: { mode: 'edit', workspaceId: case2Ws.workspaceId, serverId: 'a1b2c3d4' },
    renderFactorySlot: (_name, props) => {
      case2Factory = props
      return { type: 'factory-browser', props }
    },
  })
  let tree2 = harness.settle('kmn71-prim-block', renderCase2Folders)
  await flushAsync()
  tree2 = harness.settle('kmn71-prim-block', renderCase2Folders)

  const primRows = findNodes(tree2, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
  assert.equal(primRows[0].props['data-unavailable'], 'true')
  assert.equal(findNodes(primRows[0], (n) => n.type === 'button' && textOf(n) === 'Remove')[0].props.disabled, false)
  const okMakePrimary = findNodes(primRows[1], (n) => n.type === 'button' && textOf(n) === 'Set as primary')[0]
  assert.equal(okMakePrimary.props.disabled, false)
  assert.equal(okMakePrimary.props.title, undefined)

  findNodes(tree2, (n) => n.type === 'button' && textOf(n) === 'Add folder')[0].props.onClick()
  tree2 = harness.settle('kmn71-prim-block', renderCase2Folders)
  case2Factory.onOpen('/Users/dev/extra')
  await flushAsync()
  tree2 = harness.settle('kmn71-prim-block', renderCase2Folders)

  const errNotice = findNodes(
    tree2,
    (n) => n.type === 'p' && n.props.className === 'zr-ws-notice' && n.props['data-tone'] === 'error' && n.props.role === 'alert',
  )
  assert.equal(errNotice.length, 1)
  assert.equal(textOf(errNotice[0]), tFn('wsManage.primaryUnavailableNotice'))
  assert.equal(
    findNodes(tree2, (n) => n.type === 'p' && n.props.className === 'zr-ws-notice' && n.props['data-tone'] === 'warn').length,
    0,
  )
  assert.equal(findNodes(tree2, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, true)

  findNodes(tree2, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flushAsync()
  assert.equal(case2Edits.length, 0)

  const rowsAfterAdd = findNodes(tree2, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
  findNodes(rowsAfterAdd[1], (n) => n.type === 'button' && textOf(n) === 'Set as primary')[0].props.onClick()
  tree2 = harness.settle('kmn71-prim-block', renderCase2Folders)

  assert.equal(
    findNodes(tree2, (n) => n.type === 'p' && n.props.className === 'zr-ws-notice' && n.props['data-tone'] === 'error').length,
    0,
  )
  const warnAfterPromote = findNodes(
    tree2,
    (n) => n.type === 'p' && n.props.className === 'zr-ws-notice' && n.props['data-tone'] === 'warn' && n.props.role === 'status',
  )
  assert.equal(warnAfterPromote.length, 1)
  assert.equal(textOf(warnAfterPromote[0]), tFn('wsManage.secondaryUnavailableNotice'))
  assert.equal(findNodes(tree2, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, false)

  findNodes(tree2, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flushAsync()
  assert.equal(case2Edits.length, 1)
  assert.deepEqual(case2Edits[0].resources, [
    { kind: 'dir', path: '/Users/dev/ok-secondary' },
    { kind: 'dir', path: '/Users/dev/missing-primary' },
    { kind: 'dir', path: '/Users/dev/extra' },
  ])
  harness.unmount('kmn71-prim-block')

  case2Edits.length = 0
  let tree2Remove = harness.settle('kmn71-prim-remove', renderCase2Rename)
  await flushAsync()
  tree2Remove = harness.settle('kmn71-prim-remove', renderCase2Rename)
  const rowsForRemove = findNodes(tree2Remove, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
  findNodes(rowsForRemove[0], (n) => n.type === 'button' && textOf(n) === 'Remove')[0].props.onClick()
  tree2Remove = harness.settle('kmn71-prim-remove', renderCase2Rename)
  assert.equal(
    findNodes(tree2Remove, (n) => n.type === 'p' && n.props.className === 'zr-ws-notice').length,
    0,
  )
  assert.equal(findNodes(tree2Remove, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, false)
  findNodes(tree2Remove, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flushAsync()
  assert.equal(case2Edits.length, 1)
  assert.deepEqual(case2Edits[0].resources, [{ kind: 'dir', path: '/Users/dev/ok-secondary' }])
  harness.unmount('kmn71-prim-remove')
})

test('MF-06: computeEditDiff and RemoteWorkspaceModals hold makePrimary and folder-change submit while workspaceCheckResources is pending', async () => {
  const baseDraft = wsManage.createWorkspaceEditDraft('Workspace', [
    { kind: 'dir', path: '/Users/dev/ok' },
    { kind: 'dir', path: '/Users/dev/missing' },
  ])
  const renamedPending = { ...baseDraft, title: 'Renamed' }
  assert.equal(wsManage.computeEditDiff(renamedPending, { foldersCheckPending: true }).canSubmit, true)
  const reorderedPending = wsManage.makePrimaryFolderInDraft(baseDraft, '/Users/dev/missing')
  assert.equal(wsManage.computeEditDiff(reorderedPending, { foldersCheckPending: true }).canSubmit, false)
  assert.equal(wsManage.computeEditDiff(reorderedPending, { foldersCheckPending: false }).canSubmit, true)

  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { RemoteWorkspaceModals } = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const tFn = makeTranslator('en')
  const onlineStore = createFakeStatusStore({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      servers: {
        a1b2c3d4: {
          state: 'online',
          versionMismatch: false,
          serverName: 'Studio',
          bridgedPlugins: [],
          capabilities: ['workspace/manage', 'directory-picker/browse'],
          hostPlatform: 'darwin',
          hostHome: '/Users/dev',
        },
      },
      hasServersMap: true,
      asOf: 1,
    },
  })

  const checkDeferred = createDeferred()
  let capturedSignal = null
  const editCalls = []
  const ws = {
    workspaceId: 'zr~a1b2c3d4~ws-race',
    title: 'Studio · Race App',
    path: '/Users/dev/ok',
    defaultEnvironmentId: 'zr~a1b2c3d4~env-race',
  }
  const env = {
    environmentId: 'zr~a1b2c3d4~env-race',
    resources: [
      { kind: 'dir', path: '/Users/dev/ok' },
      { kind: 'dir', path: '/Users/dev/missing' },
    ],
  }
  const api = {
    fsList: async () => ({ path: '/Users/dev', home: '/Users/dev', crumbs: [], entries: [], truncated: false }),
    fsMkdir: async () => '/Users/dev/new',
    workspaceCreate: async () => ({ ok: true, created: true, workspace: {}, virtualSessionId: null }),
    workspaceCheckResources: async (_s, _w, _r, signal) => {
      capturedSignal = signal
      return checkDeferred.promise
    },
    workspaceEdit: async (_s, input) => {
      editCalls.push(input)
      return { ok: true, renamed: Boolean(input.title), foldersUpdated: Boolean(input.resources) }
    },
    workspaceDelete: async () => ({ ok: true, deleted: true }),
  }

  const renderModal = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [ws] }),
    useEnvironments: (sel) => sel([env]),
    openSession: () => {},
    statusStore: onlineStore,
    api,
    t: tFn,
    initialRequest: { mode: 'edit', workspaceId: ws.workspaceId, serverId: 'a1b2c3d4' },
  })

  let tree = harness.settle('mf06-pending', renderModal)
  const rowsPending = findNodes(tree, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
  assert.equal(rowsPending.length, 2)
  const secondaryMakePrimary = findNodes(rowsPending[1], (n) => n.type === 'button' && textOf(n) === 'Set as primary')[0]
  assert.equal(secondaryMakePrimary.props.disabled, true, 'makePrimary must be disabled while check is pending')
  secondaryMakePrimary.props.onClick()
  tree = harness.settle('mf06-pending', renderModal)
  assert.deepEqual(
    findNodes(tree, (n) => n.props?.className === 'zr-ws-folderPath').map((n) => n.props.title),
    ['/Users/dev/ok', '/Users/dev/missing'],
    'onClick guard must prevent promoting secondary folder while check is pending',
  )
  const secondaryRemove = findNodes(rowsPending[1], (n) => n.type === 'button' && textOf(n) === 'Remove')[0]
  assert.equal(secondaryRemove.props.disabled, false, 'removeFolder must stay enabled while check is pending')

  const nameInput = findNodes(tree, (n) => n.type === 'input' && n.props.placeholder === 'Enter workspace name')[0]
  nameInput.props.onChange({ target: { value: 'Renamed While Checking' } })
  tree = harness.settle('mf06-pending', renderModal)
  assert.equal(
    findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
    false,
    'rename-only save must stay enabled while check is pending',
  )

  nameInput.props.onChange({ target: { value: 'Race App' } })
  const rowsBeforeRemove = findNodes(tree, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
  findNodes(rowsBeforeRemove[0], (n) => n.type === 'button' && textOf(n) === 'Remove')[0].props.onClick()
  tree = harness.settle('mf06-pending', renderModal)
  assert.equal(
    findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
    true,
    'submit must stay disabled when an unchecked folder becomes primary while check is pending',
  )
  findNodes(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flushAsync()
  assert.equal(editCalls.length, 0)
  assert.equal(capturedSignal?.aborted ?? false, false, 'blocked folder-change submit must not abort in-flight check')
  harness.unmount('mf06-pending')

  const resolveCheckDeferred = createDeferred()
  const api2 = {
    ...api,
    workspaceCheckResources: async () => resolveCheckDeferred.promise,
  }
  const renderModal2 = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [ws] }),
    useEnvironments: (sel) => sel([env]),
    openSession: () => {},
    statusStore: onlineStore,
    api: api2,
    t: tFn,
    initialRequest: { mode: 'edit', workspaceId: ws.workspaceId, serverId: 'a1b2c3d4' },
  })
  let tree2 = harness.settle('mf06-resolve', renderModal2)
  assert.equal(
    findNodes(findNodes(tree2, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')[1], (n) => n.type === 'button' && textOf(n) === 'Set as primary')[0].props.disabled,
    true,
  )
  resolveCheckDeferred.resolve({ ok: true, unavailable: ['/Users/dev/missing'] })
  await flushAsync()
  tree2 = harness.settle('mf06-resolve', renderModal2)
  const resolvedMissingBtn = findNodes(
    findNodes(tree2, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')[1],
    (n) => n.type === 'button' && textOf(n) === 'Set as primary',
  )[0]
  assert.equal(resolvedMissingBtn.props.disabled, true, 'makePrimary must stay disabled after resolving unavailable')
  assert.equal(resolvedMissingBtn.props.title, tFn('wsManage.makePrimaryUnavailableHint'))
  harness.unmount('mf06-resolve')
})

test('R2-05: initial check pending on [missing, ok] blocks rename+remove secondary while keeping rename-only enabled', async () => {
  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { RemoteWorkspaceModals } = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const tFn = makeTranslator('en')

  const onlineStore = createFakeStatusStore({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      servers: {
        a1b2c3d4: {
          state: 'online',
          versionMismatch: false,
          serverName: 'Studio',
          bridgedPlugins: [],
          capabilities: ['workspace/manage', 'directory-picker/browse'],
          hostPlatform: 'darwin',
          hostHome: '/Users/dev',
        },
      },
      hasServersMap: true,
      asOf: 1,
    },
  })

  const checkDeferred = createDeferred()
  let capturedSignal = null
  const editCalls = []
  const ws = {
    workspaceId: 'zr~a1b2c3d4~ws-r205',
    title: 'Studio · R205 App',
    path: '/Users/dev/missing',
    defaultEnvironmentId: 'zr~a1b2c3d4~env-r205',
  }
  const env = {
    environmentId: 'zr~a1b2c3d4~env-r205',
    resources: [
      { kind: 'dir', path: '/Users/dev/missing' },
      { kind: 'dir', path: '/Users/dev/ok' },
    ],
  }
  const api = {
    fsList: async () => ({ path: '/Users/dev', home: '/Users/dev', crumbs: [], entries: [], truncated: false }),
    fsMkdir: async () => '/Users/dev/new',
    workspaceCreate: async () => ({ ok: true, created: true, workspace: {}, virtualSessionId: null }),
    workspaceCheckResources: async (_s, _w, _r, signal) => {
      capturedSignal = signal
      return checkDeferred.promise
    },
    workspaceEdit: async (_s, input) => {
      editCalls.push(input)
      return { ok: true, renamed: Boolean(input.title), foldersUpdated: Boolean(input.resources) }
    },
    workspaceDelete: async () => ({ ok: true, deleted: true }),
  }

  const renderModal = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [ws] }),
    useEnvironments: (sel) => sel([env]),
    openSession: () => {},
    statusStore: onlineStore,
    api,
    t: tFn,
    initialRequest: { mode: 'edit', workspaceId: ws.workspaceId, serverId: 'a1b2c3d4' },
  })

  let tree = harness.settle('r205', renderModal)
  assert.equal(capturedSignal?.aborted, false)

  // Rename-only during initial pending check stays enabled
  const nameInput = findNodes(tree, (n) => n.type === 'input' && n.props.placeholder === 'Enter workspace name')[0]
  nameInput.props.onChange({ target: { value: 'Renamed R205' } })
  tree = harness.settle('r205', renderModal)
  assert.equal(
    findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
    false,
    'rename-only save must stay enabled during initial check',
  )

  // Rename + remove secondary /ok -> [/missing] while initial check pending must stay disabled
  const rows = findNodes(tree, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
  assert.equal(rows.length, 2)
  assert.equal(
    findNodes(rows[1], (n) => n.type === 'button' && textOf(n) === 'Set as primary')[0].props.disabled,
    true,
    'makePrimary must stay disabled during initial check',
  )
  findNodes(rows[1], (n) => n.type === 'button' && textOf(n) === 'Remove')[0].props.onClick()
  tree = harness.settle('r205', renderModal)
  assert.deepEqual(
    findNodes(tree, (n) => n.props?.className === 'zr-ws-folderPath').map((n) => n.props.title),
    ['/Users/dev/missing'],
  )
  assert.equal(
    findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
    true,
    'save must be disabled when renaming and removing secondary while initial primary check is pending',
  )
  findNodes(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flushAsync()
  assert.equal(editCalls.length, 0, 'blocked submit must not call workspaceEdit')
  assert.equal(capturedSignal?.aborted, false, 'blocked submit must not abort initial check')

  // Resolving initial check updates /missing to unavailable and keeps folder-change submit disabled
  checkDeferred.resolve({ ok: true, unavailable: ['/Users/dev/missing'] })
  await flushAsync()
  tree = harness.settle('r205', renderModal)
  assert.equal(
    findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
    true,
    'save must remain disabled after /missing resolves unavailable',
  )
  harness.unmount('r205')
})

test('R3-04: adding then removing a folder during unsettled initial check keeps primary pending guard active', async () => {
  const pureBase = wsManage.createWorkspaceEditDraft('App', [
    { kind: 'dir', path: '/missing' },
    { kind: 'dir', path: '/ok' },
  ])
  const pureAddedSecondary = wsManage.addFolderToDraft(pureBase, '/bad')
  assert.equal(
    wsManage.computeEditDiff(pureAddedSecondary, {
      pendingCheckPaths: ['/missing', '/ok', '/bad'],
      initialCheckPending: true,
    }).canSubmit,
    true,
    'pure secondary addition on top of untouched baseline must remain submittable (MF-07)',
  )
  const pureRemovedOkAddedNew = wsManage.addFolderToDraft(wsManage.removeFolderFromDraft(pureBase, '/ok'), '/new')
  assert.equal(
    wsManage.computeEditDiff(pureRemovedOkAddedNew, {
      pendingCheckPaths: ['/missing', '/new'],
      initialCheckPending: true,
    }).canSubmit,
    false,
    'replacing baseline secondary folder during unsettled initial check must stay blocked',
  )
  const pureRemovedBackToPrimary = wsManage.removeFolderFromDraft(pureRemovedOkAddedNew, '/new')
  assert.equal(
    wsManage.computeEditDiff(pureRemovedBackToPrimary, {
      pendingCheckPaths: ['/missing', '/new'],
      initialCheckPending: true,
    }).canSubmit,
    false,
    'adding then removing a folder during unsettled initial check must stay blocked',
  )

  const harness = createReactHarness()
  const load = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { RemoteWorkspaceModals } = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const tFn = makeTranslator('en')

  const onlineStore = createFakeStatusStore({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      servers: {
        a1b2c3d4: {
          state: 'online',
          versionMismatch: false,
          serverName: 'Studio',
          bridgedPlugins: [],
          capabilities: ['workspace/manage', 'directory-picker/browse'],
          hostPlatform: 'darwin',
          hostHome: '/Users/dev',
        },
      },
      hasServersMap: true,
      asOf: 1,
    },
  })

  const checkDeferreds = []
  const checkSignals = []
  const editCalls = []
  const ws = {
    workspaceId: 'zr~a1b2c3d4~ws-r304',
    title: 'Studio · R304 App',
    path: '/Users/dev/missing',
    defaultEnvironmentId: 'zr~a1b2c3d4~env-r304',
  }
  const env = {
    environmentId: 'zr~a1b2c3d4~env-r304',
    resources: [
      { kind: 'dir', path: '/Users/dev/missing' },
      { kind: 'dir', path: '/Users/dev/ok' },
    ],
  }
  const api = {
    fsList: async () => ({ path: '/Users/dev', home: '/Users/dev', crumbs: [], entries: [], truncated: false }),
    fsMkdir: async () => '/Users/dev/new',
    workspaceCreate: async () => ({ ok: true, created: true, workspace: {}, virtualSessionId: null }),
    workspaceCheckResources: async (_s, _w, _r, signal) => {
      const def = createDeferred()
      checkDeferreds.push(def)
      checkSignals.push(signal)
      return def.promise
    },
    workspaceEdit: async (_s, input) => {
      editCalls.push(input)
      return { ok: true, renamed: Boolean(input.title), foldersUpdated: Boolean(input.resources) }
    },
    workspaceDelete: async () => ({ ok: true, deleted: true }),
  }

  let factoryProps = null
  const renderModal = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [ws] }),
    useEnvironments: (sel) => sel([env]),
    openSession: () => {},
    statusStore: onlineStore,
    api,
    t: tFn,
    initialRequest: { mode: 'edit', workspaceId: ws.workspaceId, serverId: 'a1b2c3d4' },
    renderFactorySlot: (_name, props) => {
      factoryProps = props
      return { type: 'factory-browser', props }
    },
  })

  let tree = harness.settle('r304', renderModal)
  assert.equal(checkSignals.length, 1)
  assert.equal(checkSignals[0].aborted, false)

  const nameInput = findNodes(tree, (n) => n.type === 'input' && n.props.placeholder === 'Enter workspace name')[0]
  nameInput.props.onChange({ target: { value: 'Renamed R304' } })
  const initialRows = findNodes(tree, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
  findNodes(initialRows[1], (n) => n.type === 'button' && textOf(n) === 'Remove')[0].props.onClick()
  tree = harness.settle('r304', renderModal)
  assert.equal(
    findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
    true,
    'save must be disabled after removing /ok while initial check is pending',
  )

  findNodes(tree, (n) => n.type === 'button' && textOf(n) === 'Add folder')[0].props.onClick()
  tree = harness.settle('r304', renderModal)
  factoryProps.onOpen('/Users/dev/new')
  tree = harness.settle('r304', renderModal)
  assert.equal(checkSignals.length, 2)
  assert.equal(checkSignals[0].aborted, true, 'adding a folder must abort the previous check')
  assert.equal(checkSignals[1].aborted, false)
  assert.equal(
    findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
    true,
    'save must stay disabled for [missing, new] when baseline /ok was removed',
  )

  const rowsWithNew = findNodes(tree, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
  findNodes(rowsWithNew[1], (n) => n.type === 'button' && textOf(n) === 'Remove')[0].props.onClick()
  tree = harness.settle('r304', renderModal)
  assert.deepEqual(
    findNodes(tree, (n) => n.props?.className === 'zr-ws-folderPath').map((n) => n.props.title),
    ['/Users/dev/missing'],
  )
  assert.equal(
    findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
    true,
    'save must stay disabled after adding then removing /new while initial primary check has never settled',
  )

  findNodes(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await flushAsync()
  assert.equal(editCalls.length, 0, 'blocked submit must not call workspaceEdit')
  assert.equal(checkSignals[1].aborted, false, 'blocked submit must not abort in-flight check')

  checkDeferreds[0].resolve({ ok: true, unavailable: [] })
  await flushAsync()
  tree = harness.settle('r304', renderModal)
  assert.equal(
    findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
    true,
    'aborted initial check resolving late must not settle primary check or enable save',
  )

  checkDeferreds[1].resolve({ ok: true, unavailable: ['/Users/dev/missing'] })
  await flushAsync()
  tree = harness.settle('r304', renderModal)
  assert.equal(
    findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
    true,
    'save must remain disabled once /missing resolves unavailable',
  )
  harness.unmount('r304')
})

test('R4-04: offline->online reconnect and failed rename-only submit restart unsettled initial check and keep guards active', async () => {
  const baseDraft = wsManage.createWorkspaceEditDraft('R404 App', [
    { kind: 'dir', path: '/Users/dev/missing' },
    { kind: 'dir', path: '/Users/dev/ok' },
  ])
  const removedOkDraft = wsManage.removeFolderFromDraft(baseDraft, '/Users/dev/ok')
  assert.equal(
    wsManage.computeEditDiff(removedOkDraft, { pendingCheckPaths: [], initialCheckPending: true }).canSubmit,
    false,
    'initialCheckPending must block folder-change submit even when pendingCheckPaths is momentarily empty',
  )
  assert.equal(
    wsManage.computeEditDiff({ ...baseDraft, title: 'Renamed' }, { pendingCheckPaths: [], initialCheckPending: true }).canSubmit,
    true,
    'rename-only submit must remain enabled when initialCheckPending is true and pendingCheckPaths is empty',
  )
  assert.equal(
    wsManage.computeEditDiff(wsManage.addFolderToDraft(baseDraft, '/Users/dev/extra'), { pendingCheckPaths: [], initialCheckPending: true }).canSubmit,
    true,
    'pure secondary addition must remain enabled when initialCheckPending is true and pendingCheckPaths is empty',
  )

  const makeStatusView = (state) => ({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      servers: {
        a1b2c3d4: {
          state,
          versionMismatch: false,
          serverName: 'Studio',
          bridgedPlugins: [],
          capabilities: ['workspace/manage', 'directory-picker/browse'],
          hostPlatform: 'darwin',
          hostHome: '/Users/dev',
        },
      },
      hasServersMap: true,
      asOf: state === 'online' ? 1 : 2,
    },
  })

  const createHarnessEnv = (editImpl) => {
    const harness = createReactHarness()
    const load = createTsLoader({
      react: harness.fakeReact,
      'react/jsx-runtime': harness.fakeJsxRuntime,
    })
    const { RemoteWorkspaceModals } = load('client/workspace-manage/RemoteWorkspaceModals.tsx')
    const tFn = makeTranslator('en')
    const store = createFakeStatusStore(makeStatusView('online'))
    const checkCalls = []
    const editCalls = []
    const ws = {
      workspaceId: 'zr~a1b2c3d4~ws-r404',
      title: 'Studio · R404 App',
      path: '/Users/dev/missing',
      defaultEnvironmentId: 'zr~a1b2c3d4~env-r404',
    }
    const env = {
      environmentId: 'zr~a1b2c3d4~env-r404',
      resources: [
        { kind: 'dir', path: '/Users/dev/missing' },
        { kind: 'dir', path: '/Users/dev/ok' },
      ],
    }
    const api = {
      fsList: async () => ({ path: '/Users/dev', home: '/Users/dev', crumbs: [], entries: [], truncated: false }),
      fsMkdir: async () => '/Users/dev/new',
      workspaceCreate: async () => ({ ok: true, created: true, workspace: {}, virtualSessionId: null }),
      workspaceCheckResources: async (_s, _w, resources, signal) => {
        const deferred = createDeferred()
        checkCalls.push({ resources, signal, deferred })
        return deferred.promise
      },
      workspaceEdit: async (_s, input) => {
        editCalls.push(input)
        return editImpl(input, editCalls.length)
      },
      workspaceDelete: async () => ({ ok: true, deleted: true }),
    }
    const render = () => RemoteWorkspaceModals({
      useWorkspaces: (sel) => sel({ items: [ws] }),
      useEnvironments: (sel) => sel([env]),
      openSession: () => {},
      statusStore: store,
      api,
      t: tFn,
      initialRequest: { mode: 'edit', workspaceId: ws.workspaceId, serverId: 'a1b2c3d4' },
    })
    return { harness, tFn, store, checkCalls, editCalls, render }
  }

  // Flow 1: offline -> online reconnect restarts unsettled initial check
  {
    const { harness, tFn, store, checkCalls, editCalls, render } = createHarnessEnv(
      async (input) => ({ ok: true, renamed: Boolean(input.title), foldersUpdated: Boolean(input.resources) }),
    )
    let tree = harness.settle('r404-reconnect', render)
    assert.equal(checkCalls.length, 1)
    assert.equal(checkCalls[0].signal.aborted, false)

    store.setSnapshot(makeStatusView('offline'))
    tree = harness.settle('r404-reconnect', render)
    assert.equal(checkCalls[0].signal.aborted, true, 'offline drop must abort initial check')

    store.setSnapshot(makeStatusView('online'))
    tree = harness.settle('r404-reconnect', render)
    assert.equal(checkCalls.length, 2, 'reconnect must restart unsettled initial check')
    assert.equal(checkCalls[1].signal.aborted, false)
    assert.deepEqual(
      checkCalls[1].resources,
      [{ kind: 'dir', path: '/Users/dev/missing' }, { kind: 'dir', path: '/Users/dev/ok' }],
    )

    const rows = findNodes(tree, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
    const makePrimaryBtn = findNodes(rows[1], (n) => n.type === 'button' && textOf(n) === 'Set as primary')[0]
    assert.equal(makePrimaryBtn.props.disabled, true, 'makePrimary must stay disabled while restarted check is pending')
    makePrimaryBtn.props.onClick()
    tree = harness.settle('r404-reconnect', render)
    assert.deepEqual(
      findNodes(tree, (n) => n.props?.className === 'zr-ws-folderPath').map((n) => n.props.title),
      ['/Users/dev/missing', '/Users/dev/ok'],
    )

    const currentRows = findNodes(tree, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
    findNodes(currentRows[1], (n) => n.type === 'button' && textOf(n) === 'Remove')[0].props.onClick()
    tree = harness.settle('r404-reconnect', render)
    assert.equal(
      findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
      true,
      'removing /ok while restarted initial check is pending must keep Save disabled',
    )
    findNodes(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    await flushAsync()
    assert.equal(editCalls.length, 0, 'blocked submit must not call workspaceEdit')
    assert.equal(checkCalls[1].signal.aborted, false)

    checkCalls[1].deferred.resolve({ ok: true, unavailable: ['/Users/dev/missing'] })
    await flushAsync()
    tree = harness.settle('r404-reconnect', render)
    assert.equal(
      findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
      true,
      'Save must stay disabled once restarted check marks /missing unavailable',
    )
    assert.match(textOf(tree), new RegExp(tFn('wsManage.primaryUnavailableNotice').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    findNodes(tree, (n) => n.type === 'input' && n.props.placeholder === 'Enter workspace name')[0].props.onChange({
      target: { value: 'R404 Renamed' },
    })
    tree = harness.settle('r404-reconnect', render)
    assert.equal(
      findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
      true,
      'rename combined with unavailable primary folder change must stay disabled',
    )
    harness.unmount('r404-reconnect')
  }

  // Flow 1b: after reconnect check resolves /missing unavailable on untouched folders, rename-only stays allowed
  {
    const { harness, store, checkCalls, render } = createHarnessEnv(
      async (input) => ({ ok: true, renamed: Boolean(input.title), foldersUpdated: Boolean(input.resources) }),
    )
    let tree = harness.settle('r404-reconnect-rename', render)
    store.setSnapshot(makeStatusView('offline'))
    harness.settle('r404-reconnect-rename', render)
    store.setSnapshot(makeStatusView('online'))
    harness.settle('r404-reconnect-rename', render)
    assert.equal(checkCalls.length, 2)
    checkCalls[1].deferred.resolve({ ok: true, unavailable: ['/Users/dev/missing'] })
    await flushAsync()
    tree = harness.settle('r404-reconnect-rename', render)
    findNodes(tree, (n) => n.type === 'input' && n.props.placeholder === 'Enter workspace name')[0].props.onChange({
      target: { value: 'R404 Rename Only' },
    })
    tree = harness.settle('r404-reconnect-rename', render)
    assert.equal(
      findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
      false,
      'rename-only must remain allowed after restarted check marks /missing unavailable',
    )
    harness.unmount('r404-reconnect-rename')
  }

  // Flow 2a: rename-only submit returns ok:false while initial check is pending
  {
    const { harness, tFn, checkCalls, editCalls, render } = createHarnessEnv(async () => ({
      ok: false,
      renamed: false,
      foldersUpdated: false,
      error: { code: 'internal', message: 'Rename failed' },
    }))
    let tree = harness.settle('r404-fail-result', render)
    assert.equal(checkCalls.length, 1)

    const nameInput = findNodes(tree, (n) => n.type === 'input' && n.props.placeholder === 'Enter workspace name')[0]
    nameInput.props.onChange({ target: { value: 'Attempted Rename' } })
    tree = harness.settle('r404-fail-result', render)
    assert.equal(findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, false)

    findNodes(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    assert.equal(checkCalls[0].signal.aborted, true, 'rename-only submit must abort initial check')
    await flushAsync()
    tree = harness.settle('r404-fail-result', render)

    assert.equal(editCalls.length, 1)
    assert.equal(checkCalls.length, 2, 'failed rename-only submit must restart unsettled initial check')
    assert.equal(checkCalls[1].signal.aborted, false)
    assert.deepEqual(
      checkCalls[1].resources,
      [{ kind: 'dir', path: '/Users/dev/missing' }, { kind: 'dir', path: '/Users/dev/ok' }],
    )
    assert.match(textOf(tree), /Rename failed/)

    const rows = findNodes(tree, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
    const makePrimaryBtn = findNodes(rows[1], (n) => n.type === 'button' && textOf(n) === 'Set as primary')[0]
    assert.equal(makePrimaryBtn.props.disabled, true, 'makePrimary must stay disabled after restarted check starts')
    findNodes(rows[1], (n) => n.type === 'button' && textOf(n) === 'Remove')[0].props.onClick()
    tree = harness.settle('r404-fail-result', render)
    assert.equal(
      findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
      true,
      'removing /ok after failed rename-only submit must keep Save disabled while check is pending',
    )
    findNodes(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    await flushAsync()
    assert.equal(editCalls.length, 1, 'blocked submit must not call workspaceEdit again')
    assert.equal(checkCalls[1].signal.aborted, false)

    checkCalls[1].deferred.resolve({ ok: true, unavailable: ['/Users/dev/missing'] })
    await flushAsync()
    tree = harness.settle('r404-fail-result', render)
    assert.equal(findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, true)
    assert.match(textOf(tree), new RegExp(tFn('wsManage.primaryUnavailableNotice').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    harness.unmount('r404-fail-result')
  }

  // Flow 2b: rename-only submit rejects while initial check is pending
  {
    const { harness, checkCalls, editCalls, render } = createHarnessEnv(async () => {
      throw new Error('Network down')
    })
    let tree = harness.settle('r404-reject', render)
    assert.equal(checkCalls.length, 1)

    findNodes(tree, (n) => n.type === 'input' && n.props.placeholder === 'Enter workspace name')[0].props.onChange({
      target: { value: 'Attempted Rename 2' },
    })
    tree = harness.settle('r404-reject', render)
    findNodes(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    assert.equal(checkCalls[0].signal.aborted, true)
    await flushAsync()
    tree = harness.settle('r404-reject', render)

    assert.equal(editCalls.length, 1)
    assert.equal(checkCalls.length, 2, 'rejected rename-only submit must restart unsettled initial check')
    assert.equal(checkCalls[1].signal.aborted, false)
    assert.match(textOf(tree), /Network down/)

    const rows = findNodes(tree, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
    assert.equal(
      findNodes(rows[1], (n) => n.type === 'button' && textOf(n) === 'Set as primary')[0].props.disabled,
      true,
    )
    findNodes(rows[1], (n) => n.type === 'button' && textOf(n) === 'Remove')[0].props.onClick()
    tree = harness.settle('r404-reject', render)
    assert.equal(findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, true)
    findNodes(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    await flushAsync()
    assert.equal(editCalls.length, 1, 'blocked submit must not call workspaceEdit again')
    harness.unmount('r404-reject')
  }

  // Flow 3: removing baseline primary before offline->online reconnect still settles when restarted check covers current draft
  {
    const { harness, store, checkCalls, render } = createHarnessEnv(
      async (input) => ({ ok: true, renamed: Boolean(input.title), foldersUpdated: Boolean(input.resources) }),
    )
    let tree = harness.settle('r404-remove-primary-reconnect', render)
    assert.equal(checkCalls.length, 1)

    const rows = findNodes(tree, (n) => n.type === 'li' && n.props.className === 'zr-ws-folderRow')
    findNodes(rows[0], (n) => n.type === 'button' && textOf(n) === 'Remove')[0].props.onClick()
    tree = harness.settle('r404-remove-primary-reconnect', render)
    assert.equal(findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, true)

    store.setSnapshot(makeStatusView('offline'))
    harness.settle('r404-remove-primary-reconnect', render)
    assert.equal(checkCalls[0].signal.aborted, true)

    store.setSnapshot(makeStatusView('online'))
    tree = harness.settle('r404-remove-primary-reconnect', render)
    assert.equal(checkCalls.length, 2)
    assert.deepEqual(checkCalls[1].resources, [{ kind: 'dir', path: '/Users/dev/ok' }])
    assert.equal(findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, true)

    checkCalls[1].deferred.resolve({ ok: true, unavailable: [] })
    await flushAsync()
    tree = harness.settle('r404-remove-primary-reconnect', render)
    assert.equal(
      findNodes(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0].props.disabled,
      false,
      'Save must unlock once restarted check confirms surviving primary /ok is available',
    )
    harness.unmount('r404-remove-primary-reconnect')
  }
})
