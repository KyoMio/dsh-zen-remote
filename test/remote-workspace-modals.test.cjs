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
    jsx(type, props) { return { type, props: props ?? {} } },
    jsxs(type, props) { return { type, props: props ?? {} } },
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
      { serverId: 'aaaa1111', serverName: 'Alpha', canBrowse: true, hostPlatform: 'darwin' },
      { serverId: 'bbbb2222', serverName: 'Alpha', canBrowse: false, hostPlatform: 'linux' },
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
    canSubmit: true,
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

test('RemoteWorkspaceHeaderAction stays silent without subscribing on host role and opens create modal on client role', async (t) => {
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
  const tFn = makeTranslator('en')
  const store = createFakeStatusStore({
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
  const dispatched = []
  win.addEventListener(wsManage.OPEN_WORKSPACE_MANAGE_EVENT, (ev) => dispatched.push(ev.detail))
  const renderClient = () => RemoteWorkspaceHeaderAction({
    busy: false,
    t: tFn,
    statusStore: store,
    probeRole: async () => role,
  })
  harness.settle('hdr-client', renderClient)
  await flushAsync()
  tree = harness.settle('hdr-client', renderClient)
  assert.equal(store.activeSubscribers, 1)
  const btns = findNodes(tree, (n) => n.type === 'button' && n.props['data-zen-remote'] === 'remote-ws-add-btn')
  assert.equal(btns.length, 1)
  btns[0].props.onClick()
  assert.deepEqual(dispatched, [{ mode: 'create' }])

  role = 'host'
  const { CLIENT_CONFIG_CHANGED_EVENT } = load('client/client-config.ts')
  win.dispatchEvent(new CustomEvent(CLIENT_CONFIG_CHANGED_EVENT))
  await flushAsync()
  tree = harness.settle('hdr-client', renderClient)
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

  let options = findNodes(tree, (n) => n.type === 'li' && n.props.role === 'option')
  assert.equal(options.length, 1)
  assert.equal(textOf(options[0]).includes('.git'), false)

  const hiddenCheckbox = findNodes(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  hiddenCheckbox.props.onChange({ target: { checked: true } })
  tree = harness.settle('dir-1', () => CompactRemoteDirectoryBrowser(props))
  options = findNodes(tree, (n) => n.type === 'li' && n.props.role === 'option')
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

test('RemoteWorkspaceModals: I-EDIT-4 disappearance aborts in-flight check and closes, I-DEL-1/2 and I-REV-5 hold', async () => {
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
  let workspacesList = [{ workspaceId: 'zr~a1b2c3d4~ws-1', title: 'Studio · Temp', path: '/tmp/a' }]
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
    useEnvironments: (sel) => sel([]),
    openSession: () => {},
    statusStore: onlineStore,
    api: editApi,
    t: tFn,
    initialRequest: { mode: 'edit', workspaceId: 'zr~a1b2c3d4~ws-1', serverId: 'a1b2c3d4' },
  })
  harness.settle('i-edit-4', renderEditDisappear)
  assert.equal(checkSignal.aborted, false)
  workspacesList = []
  const closedTree = harness.settle('i-edit-4', renderEditDisappear)
  assert.equal(checkSignal.aborted, true)
  assert.match(textOf(closedTree), /This remote workspace was removed/)
  harness.unmount('i-edit-4')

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
