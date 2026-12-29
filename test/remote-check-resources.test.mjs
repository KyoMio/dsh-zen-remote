import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { closeServerGracefully } = require('./helpers/cleanup.cjs')

import {
  collectWorkspaceDirectoryPaths,
  isDisjointRemotePath,
  isPathInAnyRoot,
  partitionRemoteCheckResources,
} from '../src/client-data/remote-path-guard.ts'
import { CLIENT_CONFIG_CHANGED_EVENT } from '../src/client/client-config.ts'
import { installRemoteCheckResources } from '../src/client/effects/remote-check-resources.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { installIntercept } = await import(pathToFileURL(join(root, 'lib', 'intercept.js')).href)
const { createDesktopOpenInAppGuard } = await import(pathToFileURL(join(root, 'lib', 'http.js')).href)
const { createClientHandler } = await import(pathToFileURL(join(root, 'lib', 'client-routes.js')).href)

const SERVER_A = 'a1b2c3d4'
const SERVER_B = 'deadbeef'
const VID_WS_A = `zr~${SERVER_A}~ws-1`
const VID_ENV_A = `zr~${SERVER_A}~env-1`
const VID_SESS_A = `zr~${SERVER_A}~sess-1`

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve()
  }
}

function createFakeClientEnv({ initialRole = 'client', projectFolderOpen = false, projectFolders = undefined, platform = undefined } = {}) {
  let role = initialRole
  let currentProjectFolders = Array.isArray(projectFolders)
    ? [...projectFolders]
    : (projectFolderOpen ? [{ path: '/shared/repo' }] : [])
  let currentPlatform = platform
  const winListeners = new Map()
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document

  const makeProjectFolderEl = (entry) => {
    const path = typeof entry === 'string' ? entry : entry?.path
    const attrVal = typeof entry === 'object' && entry !== null && typeof entry.attr === 'string'
      ? entry.attr
      : ''
    const titleSpan = typeof path === 'string' && path !== ''
      ? {
          getAttribute: (name) => (name === 'title' ? path : null),
        }
      : null
    return {
      dataset: { projectFolder: attrVal },
      getAttribute: (name) => (name === 'data-project-folder' ? attrVal : null),
      querySelector: (sel) => (sel === '[title]' ? titleSpan : null),
      querySelectorAll: (sel) => (sel === '[title]' && titleSpan !== null ? [titleSpan] : []),
    }
  }

  const fakeWindow = {
    location: { search: '', pathname: '/', hash: '', origin: 'http://127.0.0.1:3080' },
    addEventListener(type, fn) {
      let set = winListeners.get(type)
      if (!set) {
        set = new Set()
        winListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn)
    },
    dispatchConfigChanged() {
      for (const fn of [...(winListeners.get(CLIENT_CONFIG_CHANGED_EVENT) ?? [])]) {
        fn({ type: CLIENT_CONFIG_CHANGED_EVENT })
      }
    },
  }

  const fakeDocument = {
    documentElement: {
      get dataset() {
        return currentPlatform !== undefined ? { platform: currentPlatform } : {}
      },
      getAttribute: (name) => (name === 'data-platform' ? (currentPlatform ?? null) : null),
    },
    querySelector(selector) {
      if (selector === '[data-project-folder]' && currentProjectFolders.length > 0) {
        return makeProjectFolderEl(currentProjectFolders[0])
      }
      return null
    },
    querySelectorAll(selector) {
      if (selector === '[data-project-folder]') {
        return currentProjectFolders.map(makeProjectFolderEl)
      }
      return []
    },
  }

  globalThis.window = fakeWindow
  globalThis.document = fakeDocument

  return {
    setRole(next) {
      role = next
    },
    setPlatform(next) {
      currentPlatform = next
    },
    setProjectFolderOpen(open) {
      currentProjectFolders = open ? [{ path: '/shared/repo' }] : []
    },
    setProjectFolders(entries) {
      currentProjectFolders = [...entries]
    },
    dispatchConfigChanged() {
      fakeWindow.dispatchConfigChanged()
    },
    probeRole: async () => role,
    restore() {
      if (prevWindow === undefined) delete globalThis.window
      else globalThis.window = prevWindow
      if (prevDocument === undefined) delete globalThis.document
      else globalThis.document = prevDocument
    },
  }
}

class FakeClientWorkspaceModel {
  constructor(remote, initialUnavailable = [], initialCheckedBy = []) {
    this.remote = remote
    this.unavailableDirectories = new Set(initialUnavailable)
    this.directoryCheckedBy = new Map(initialCheckedBy)
    this.directoryCheckSeq = initialCheckedBy.length > 0
      ? Math.max(...initialCheckedBy.map(([, seq]) => seq))
      : 0
    this.notifyCount = 0
  }
  async checkResources(input) {
    const seq = ++this.directoryCheckSeq
    const result = await this.remote.checkResources(input)
    if (!result.ok) return result
    const gone = new Set(result.value.unavailable.map((r) => r.path))
    const next = new Set(this.unavailableDirectories)
    for (const { path } of input.resources) {
      if ((this.directoryCheckedBy.get(path) ?? 0) > seq) continue
      this.directoryCheckedBy.set(path, seq)
      if (gone.has(path)) next.add(path)
      else next.delete(path)
    }
    if (next.size === this.unavailableDirectories.size && [...next].every((p) => this.unavailableDirectories.has(p))) {
      return result
    }
    this.unavailableDirectories = next
    this.notifyCount += 1
    return result
  }
}

function createFakeClientContext({ services, effectCleanups }) {
  return {
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup)
      return cleanup
    },
    get(name) {
      return services[name]
    },
    inject(names, fn) {
      if (names.every((n) => services[n] !== undefined)) {
        const scoped = { get: (n) => services[n] }
        fn(scoped)
      }
      return { dispose() {} }
    },
  }
}

function createMockAsyncChannel() {
  const queue = []
  let waiter
  let ended = false
  return {
    push(frame) {
      if (ended) return
      if (waiter) {
        const w = waiter
        waiter = undefined
        w({ value: frame, done: false })
      } else {
        queue.push(frame)
      }
    },
    end() {
      if (ended) return
      ended = true
      if (waiter) {
        const w = waiter
        waiter = undefined
        w({ value: undefined, done: true })
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
          if (ended) return Promise.resolve({ value: undefined, done: true })
          return new Promise((resolve) => {
            waiter = resolve
          })
        },
        return() {
          ended = true
          return Promise.resolve({ value: undefined, done: true })
        },
      }
    },
  }
}

test('pure remote-path-guard helpers classify disjoint, evil-twin, case, slash, and win32 paths', () => {
  const collected = collectWorkspaceDirectoryPaths(
    [
      { workspaceId: 'local-ws-1', path: '/local/app', defaultEnvironmentId: 'local-env-1' },
      { workspaceId: VID_WS_A, path: '/remote/app', defaultEnvironmentId: VID_ENV_A },
      { workspaceId: `zr~${SERVER_A}~ws-twin`, path: '/shared/repo' },
      { workspaceId: 'local-ws-twin', path: '/shared/repo' },
    ],
    [
      {
        environmentId: 'local-env-1',
        resources: [
          { kind: 'dir', path: '/local/extra' },
          { kind: 'file', path: '/local/ignored.txt' },
        ],
      },
      {
        environmentId: VID_ENV_A,
        resources: [
          { kind: 'dir', path: '/remote/extra' },
          { kind: 'dir', path: '/remote/app' },
        ],
      },
      {
        environmentId: `zr~${SERVER_B}~env-orphan`,
        resources: [{ kind: 'dir', path: '/remote-b/orphan' }],
      },
      {
        environmentId: 'local-env-orphan',
        resources: [{ kind: 'dir', path: '/local/orphan' }],
      },
    ],
  )

  assert.deepEqual(collected.localPaths, ['/local/app', '/local/extra', '/shared/repo', '/local/orphan'])
  assert.deepEqual(collected.allRemotePaths, ['/remote/app', '/remote/extra', '/shared/repo', '/remote-b/orphan'])
  assert.deepEqual(collected.remoteByWorkspace.get(VID_WS_A), {
    serverId: SERVER_A,
    paths: ['/remote/app', '/remote/extra'],
  })

  assert.equal(isPathInAnyRoot('/remote/app/', ['/remote/app']), true)
  assert.equal(isPathInAnyRoot('/remote/app/packages/a', ['/remote/app']), true)
  assert.equal(isPathInAnyRoot('/remote/app-2', ['/remote/app']), false)
  assert.equal(isPathInAnyRoot('/Users/Me/Repo', ['/users/me/repo'], 'darwin'), true)
  assert.equal(isPathInAnyRoot('/Users/Me/Repo', ['/users/me/repo'], 'linux'), false)
  assert.equal(isPathInAnyRoot('c:/Work/Repo/src/a.ts', ['C:\\work\\repo\\']), true)
  assert.equal(isPathInAnyRoot('\\\\Server\\Share\\proj\\a', ['\\\\server\\share\\proj']), true)
  assert.equal(isPathInAnyRoot('c:\\Work\\Repo\\file.txt', ['C:\\work\\repo'], 'darwin'), true)

  assert.equal(isDisjointRemotePath('/remote/app/src/index.ts', collected.localPaths, collected.allRemotePaths), true)
  assert.equal(isDisjointRemotePath('/shared/repo', collected.localPaths, collected.allRemotePaths), false)
  assert.equal(isDisjointRemotePath('/shared/repo/sub', collected.localPaths, collected.allRemotePaths), false)
  assert.equal(isDisjointRemotePath('/Users/me/Downloads/report.pdf', collected.localPaths, collected.allRemotePaths), false)
  assert.equal(isDisjointRemotePath('/Users/Me/Shared', ['/users/me/shared'], ['/Users/Me/Shared'], 'darwin'), false)
  assert.equal(isDisjointRemotePath('/Users/Me/RemoteOnly', ['/users/me/local'], ['/users/me/remoteonly'], 'darwin'), true)

  assert.deepEqual(partitionRemoteCheckResources([], ['/remote/app'], ['/local/app']), { handled: false })
  assert.deepEqual(partitionRemoteCheckResources(['/local/app'], ['/remote/app'], ['/local/app']), { handled: false })
  assert.deepEqual(
    partitionRemoteCheckResources(['/remote/app', '/local/app'], ['/remote/app'], ['/local/app']),
    { handled: false },
  )
  assert.deepEqual(
    partitionRemoteCheckResources(['/remote/app/', '/remote/extra'], ['/remote/app', '/remote/extra'], ['/local/app']),
    { handled: true, nonAliased: ['/remote/app/', '/remote/extra'], aliased: [] },
  )
  assert.deepEqual(
    partitionRemoteCheckResources(['/shared/repo'], ['/shared/repo'], ['/shared/repo']),
    { handled: true, nonAliased: [], aliased: ['/shared/repo'] },
  )
  assert.deepEqual(
    partitionRemoteCheckResources(['/shared/repo', '/remote/only'], ['/shared/repo', '/remote/only'], ['/shared/repo']),
    { handled: true, nonAliased: ['/remote/only'], aliased: ['/shared/repo'] },
  )
})

test('installRemoteCheckResources routes disjoint remote paths, isolates evil twins, honors EditProjectDialog, and restores on host/dispose', async () => {
  const env = createFakeClientEnv({ initialRole: 'client' })
  const effectCleanups = []
  let localCalls = 0
  const remoteCalls = []
  let statusView = {
    servers: {
      [SERVER_A]: { state: 'online', serverName: 'Host A', capabilities: ['workspace/manage'] },
    },
    hasServersMap: true,
  }
  let remoteApiResult = { ok: true, unavailable: ['/remote/missing'] }
  let currentSessionId = VID_SESS_A
  let sessionCwd = '/remote/app'

  const originalRemoteCheck = async (input) => {
    localCalls += 1
    return { ok: true, value: { unavailable: input.resources.map((r) => ({ kind: 'dir', path: r.path })) } }
  }
  const workspaces = {
    list: {
      getSnapshot: () => ({
        items: [
          { workspaceId: 'local-ws', path: '/shared/repo', defaultEnvironmentId: 'local-env', sessionIds: ['local-sess'] },
          { workspaceId: VID_WS_A, path: '/remote/app', defaultEnvironmentId: VID_ENV_A, sessionIds: [VID_SESS_A] },
        ],
      }),
    },
    environments: {
      getSnapshot: () => [
        { environmentId: 'local-env', resources: [{ kind: 'dir', path: '/shared/repo' }] },
        {
          environmentId: VID_ENV_A,
          resources: [
            { kind: 'dir', path: '/remote/app' },
            { kind: 'dir', path: '/remote/missing' },
            { kind: 'dir', path: '/shared/repo' },
          ],
        },
      ],
    },
    model: { remote: { checkResources: originalRemoteCheck } },
  }
  const services = {
    workspaces,
    sessions: {
      list: {
        getSnapshot: () => ({
          byId: {
            [VID_SESS_A]: { id: VID_SESS_A, cwd: sessionCwd, retainedBy: { mainView: 1 } },
            'local-sess': { id: 'local-sess', cwd: '/shared/repo', retainedBy: { mainView: 1 } },
          },
        }),
      },
    },
    uiSession: { current: { value: { get key() { return currentSessionId } } } },
  }
  const ctx = createFakeClientContext({ services, effectCleanups })
  const statusStore = {
    getSnapshot: () => ({ ready: true, view: statusView }),
    subscribe: () => () => {},
  }
  const api = {
    async workspaceCheckResources(serverId, workspaceId, resources) {
      remoteCalls.push({ serverId, workspaceId, resources })
      return remoteApiResult
    },
  }

  try {
    installRemoteCheckResources(ctx, { probeRole: env.probeRole, statusStore, api, viaGateway: false })
    await flushMicrotasks()
    assert.notEqual(workspaces.model.remote.checkResources, originalRemoteCheck)

    const disjointRes = await workspaces.model.remote.checkResources({
      resources: [{ kind: 'dir', path: '/remote/missing' }],
    })
    assert.equal(localCalls, 0)
    assert.deepEqual(remoteCalls, [
      { serverId: SERVER_A, workspaceId: VID_WS_A, resources: [{ kind: 'dir', path: '/remote/missing' }] },
    ])
    assert.deepEqual(disjointRes, { ok: true, value: { unavailable: [{ kind: 'dir', path: '/remote/missing' }] } })

    remoteCalls.length = 0
    const evilTwinRes = await workspaces.model.remote.checkResources({
      resources: [{ kind: 'dir', path: '/shared/repo' }],
    })
    assert.equal(localCalls, 0)
    assert.equal(remoteCalls.length, 0)
    assert.deepEqual(evilTwinRes, { ok: false, error: { code: 'remote-check-skipped', message: '' } })

    const mixedRes = await workspaces.model.remote.checkResources({
      resources: [
        { kind: 'dir', path: '/shared/repo' },
        { kind: 'dir', path: '/remote/missing' },
      ],
    })
    assert.equal(localCalls, 0)
    assert.deepEqual(remoteCalls, [
      { serverId: SERVER_A, workspaceId: VID_WS_A, resources: [{ kind: 'dir', path: '/remote/missing' }] },
    ])
    assert.deepEqual(mixedRes, { ok: true, value: { unavailable: [{ kind: 'dir', path: '/remote/missing' }] } })

    remoteCalls.length = 0
    remoteApiResult = { ok: false, error: { code: 'http-403', message: 'Forbidden' } }
    const deniedRes = await workspaces.model.remote.checkResources({
      resources: [{ kind: 'dir', path: '/remote/missing' }],
    })
    assert.equal(localCalls, 0)
    assert.equal(remoteCalls.length, 1)
    assert.deepEqual(deniedRes, { ok: false, error: { code: 'remote-check-aborted', message: '' } })

    remoteCalls.length = 0
    statusView = {
      servers: { [SERVER_A]: { state: 'online', serverName: 'Host A', capabilities: [] } },
      hasServersMap: true,
    }
    const noCapRes = await workspaces.model.remote.checkResources({
      resources: [{ kind: 'dir', path: '/remote/missing' }],
    })
    assert.equal(localCalls, 0)
    assert.equal(remoteCalls.length, 0)
    assert.deepEqual(noCapRes, { ok: false, error: { code: 'remote-check-skipped', message: '' } })

    env.setProjectFolders([{ path: '/shared/repo' }])
    const dialogRes = await workspaces.model.remote.checkResources({
      resources: [{ kind: 'dir', path: '/shared/repo' }],
    })
    assert.equal(localCalls, 1)
    assert.deepEqual(dialogRes, { ok: true, value: { unavailable: [{ kind: 'dir', path: '/shared/repo' }] } })
    env.setProjectFolders([])

    currentSessionId = 'local-sess'
    sessionCwd = '/shared/repo'
    const localSessionRes = await workspaces.model.remote.checkResources({
      resources: [{ kind: 'dir', path: '/shared/repo' }],
    })
    assert.equal(localCalls, 2)
    assert.deepEqual(localSessionRes, { ok: true, value: { unavailable: [{ kind: 'dir', path: '/shared/repo' }] } })

    env.setRole('host')
    env.dispatchConfigChanged()
    await flushMicrotasks()
    assert.equal(workspaces.model.remote.checkResources, originalRemoteCheck)

    env.setRole('peer')
    currentSessionId = VID_SESS_A
    sessionCwd = '/remote/app'
    env.dispatchConfigChanged()
    await flushMicrotasks()
    assert.notEqual(workspaces.model.remote.checkResources, originalRemoteCheck)

    for (const cleanup of effectCleanups.splice(0)) cleanup()
    assert.equal(workspaces.model.remote.checkResources, originalRemoteCheck)
  } finally {
    for (const cleanup of effectCleanups) cleanup()
    env.restore()
  }
})

test('installRemoteCheckResources stays inactive on host role and viaGateway, and supports fallback ws.checkResources', async () => {
  const env = createFakeClientEnv({ initialRole: 'host' })
  const effectCleanups = []
  let localCalls = 0
  const originalCheck = async () => {
    localCalls += 1
  }
  const workspaces = {
    list: {
      getSnapshot: () => ({
        items: [{ workspaceId: VID_WS_A, path: '/remote/only', sessionIds: [VID_SESS_A] }],
      }),
    },
    environments: { getSnapshot: () => [] },
    checkResources: originalCheck,
  }
  const services = {
    workspaces,
    sessions: {
      list: {
        getSnapshot: () => ({
          byId: { [VID_SESS_A]: { id: VID_SESS_A, cwd: '/remote/only', retainedBy: { mainView: 1 } } },
        }),
      },
    },
    uiSession: { current: { value: { key: VID_SESS_A } } },
  }
  const ctx = createFakeClientContext({ services, effectCleanups })
  const statusStore = { getSnapshot: () => ({ ready: true, view: undefined }), subscribe: () => () => {} }
  const api = { workspaceCheckResources: async () => ({ ok: true, unavailable: [] }) }

  try {
    installRemoteCheckResources(ctx, { probeRole: env.probeRole, statusStore, api, viaGateway: false })
    await flushMicrotasks()
    assert.equal(workspaces.checkResources, originalCheck)

    installRemoteCheckResources(ctx, {
      probeRole: async () => 'client',
      statusStore,
      api,
      viaGateway: true,
    })
    await flushMicrotasks()
    assert.equal(workspaces.checkResources, originalCheck)

    env.setRole('client')
    env.dispatchConfigChanged()
    await flushMicrotasks()
    assert.notEqual(workspaces.checkResources, originalCheck)

    const fallbackRes = await workspaces.checkResources([{ kind: 'dir', path: '/remote/only' }])
    assert.equal(fallbackRes, true)
    assert.equal(localCalls, 0)

    await workspaces.checkResources([{ kind: 'dir', path: '/local/only' }])
    assert.equal(localCalls, 1)
  } finally {
    for (const cleanup of effectCleanups) cleanup()
    env.restore()
  }
})

test('installRemoteCheckResources proxies getter-only RemoteNamespaceService on ClientWorkspaceModel class instance without mutating remote', async () => {
  const env = createFakeClientEnv({ initialRole: 'client' })
  const effectCleanups = []
  let localCheckCalls = 0
  let renameCalls = 0

  class FakeRemoteNamespaceService {
    constructor() {
      this.namespace = 'workspace'
      Object.defineProperty(this, 'checkResources', {
        configurable: true,
        enumerable: true,
        get() {
          return async (input) => {
            localCheckCalls += 1
            return { ok: true, value: { unavailable: input.resources } }
          }
        },
      })
      Object.defineProperty(this, 'rename', {
        configurable: true,
        enumerable: true,
        get() {
          const ns = this.namespace
          return async (input) => {
            renameCalls += 1
            return { ok: true, value: { ns, ...input } }
          }
        },
      })
    }
  }

  class FakeLocalWorkspaceModel {
    constructor(remote) {
      this.remote = remote
      this.unavailableDirectories = new Set()
    }
    async checkResources(input) {
      const result = await this.remote.checkResources(input)
      if (result.ok) {
        this.unavailableDirectories = new Set(result.value.unavailable.map((r) => r.path))
      }
      return result
    }
  }

  const originalRemote = new FakeRemoteNamespaceService()
  const model = new FakeLocalWorkspaceModel(originalRemote)
  const workspaces = {
    model,
    list: {
      getSnapshot: () => ({
        items: [
          { workspaceId: VID_WS_A, path: '/remote/only', sessionIds: [VID_SESS_A] },
          { workspaceId: 'local-ws', path: '/local/only', sessionIds: ['local-sess'] },
        ],
      }),
    },
    environments: { getSnapshot: () => [] },
    checkResources: (resources) => model.checkResources({ resources }).then((r) => r.ok),
  }

  const remoteApiCalls = []
  const api = {
    workspaceCheckResources: async (serverId, workspaceId, resources) => {
      remoteApiCalls.push({ serverId, workspaceId, resources })
      return { ok: true, unavailable: ['/remote/only/missing'] }
    },
  }
  const statusStore = {
    getSnapshot: () => ({
      ready: true,
      view: { servers: { [SERVER_A]: { state: 'online', capabilities: ['workspace/manage'] } } },
    }),
    subscribe: () => () => {},
  }
  const ctx = createFakeClientContext({
    services: {
      workspaces,
      sessions: {
        list: {
          getSnapshot: () => ({
            byId: { [VID_SESS_A]: { id: VID_SESS_A, cwd: '/remote/only', retainedBy: { mainView: 1 } } },
          }),
        },
      },
      uiSession: { current: { value: { key: VID_SESS_A } } },
    },
    effectCleanups,
  })

  try {
    installRemoteCheckResources(ctx, { probeRole: env.probeRole, statusStore, api, viaGateway: false })
    await flushMicrotasks()

    assert.notEqual(model.remote, originalRemote)
    assert.equal(Object.getOwnPropertyDescriptor(originalRemote, 'checkResources')?.set, undefined)

    const ok = await workspaces.checkResources([
      { kind: 'dir', path: '/remote/only' },
      { kind: 'dir', path: '/remote/only/missing' },
    ])
    assert.equal(ok, true)
    assert.equal(localCheckCalls, 0)
    assert.equal(remoteApiCalls.length, 1)
    assert.deepEqual([...model.unavailableDirectories], ['/remote/only/missing'])

    const renamed = await model.remote.rename({ workspaceId: 'local-ws', title: 'Renamed' })
    assert.deepEqual(renamed, { ok: true, value: { ns: 'workspace', workspaceId: 'local-ws', title: 'Renamed' } })
    assert.equal(renameCalls, 1)

    for (const cleanup of effectCleanups.splice(0)) cleanup()
    assert.equal(model.remote, originalRemote)
  } finally {
    for (const cleanup of effectCleanups) cleanup()
    env.restore()
  }
})

test('MF-02: FakeClientWorkspaceModel preserves local unavailableDirectories across pure evil-twin, mixed, failed, and unmanageable checks', async () => {
  const env = createFakeClientEnv({ initialRole: 'client' })
  const effectCleanups = []
  let localCalls = 0
  const remoteCalls = []
  let remoteApiResult = { ok: true, unavailable: ['/remote/new-missing'] }
  let statusView = {
    hasServersMap: true,
    servers: {
      [SERVER_A]: { state: 'online', serverName: 'Host A', capabilities: ['workspace/manage'] },
    },
  }

  const originalRemote = {
    async checkResources(input) {
      localCalls += 1
      return { ok: true, value: { unavailable: input.resources.map((r) => ({ kind: 'dir', path: r.path })) } }
    },
  }
  const model = new FakeClientWorkspaceModel(
    originalRemote,
    ['/shared/repo', '/remote/old-missing'],
    [['/shared/repo', 1], ['/remote/old-missing', 1]],
  )
  const workspaces = {
    model,
    list: {
      getSnapshot: () => ({
        items: [
          { workspaceId: 'local-ws', path: '/shared/repo', defaultEnvironmentId: 'local-env', sessionIds: ['local-sess'] },
          { workspaceId: VID_WS_A, path: '/remote/old-missing', defaultEnvironmentId: VID_ENV_A, sessionIds: [VID_SESS_A] },
        ],
      }),
    },
    environments: {
      getSnapshot: () => [
        { environmentId: 'local-env', resources: [{ kind: 'dir', path: '/shared/repo' }] },
        {
          environmentId: VID_ENV_A,
          resources: [
            { kind: 'dir', path: '/shared/repo' },
            { kind: 'dir', path: '/remote/old-missing' },
            { kind: 'dir', path: '/remote/new-missing' },
          ],
        },
      ],
    },
    checkResources: (resources) => model.checkResources({ resources }).then((r) => r.ok),
  }
  const ctx = createFakeClientContext({
    services: {
      workspaces,
      sessions: {
        list: {
          getSnapshot: () => ({
            byId: { [VID_SESS_A]: { id: VID_SESS_A, cwd: '/remote/old-missing', retainedBy: { mainView: 1 } } },
          }),
        },
      },
      uiSession: { current: { value: { key: VID_SESS_A } } },
    },
    effectCleanups,
  })
  const statusStore = { getSnapshot: () => ({ ready: true, view: statusView }), subscribe: () => () => {} }
  const api = {
    async workspaceCheckResources(serverId, workspaceId, resources) {
      remoteCalls.push({ serverId, workspaceId, resources })
      return remoteApiResult
    },
  }

  try {
    installRemoteCheckResources(ctx, { probeRole: env.probeRole, statusStore, api, viaGateway: false })
    await flushMicrotasks()

    assert.equal(typeof model.checkResources, 'function')
    assert.equal(Object.prototype.hasOwnProperty.call(model, 'checkResources'), true)

    const pureTwinOk = await workspaces.checkResources([{ kind: 'dir', path: '/shared/repo' }])
    assert.equal(pureTwinOk, true)
    assert.equal(localCalls, 0)
    assert.equal(remoteCalls.length, 0)
    assert.deepEqual([...model.unavailableDirectories].sort(), ['/remote/old-missing', '/shared/repo'])
    assert.equal(model.directoryCheckedBy.get('/shared/repo'), 1)
    assert.equal(model.directoryCheckSeq, 1)

    const mixedOk = await workspaces.checkResources([
      { kind: 'dir', path: '/shared/repo' },
      { kind: 'dir', path: '/remote/old-missing' },
      { kind: 'dir', path: '/remote/new-missing' },
    ])
    assert.equal(mixedOk, true)
    assert.equal(localCalls, 0)
    assert.deepEqual(remoteCalls, [
      {
        serverId: SERVER_A,
        workspaceId: VID_WS_A,
        resources: [
          { kind: 'dir', path: '/remote/old-missing' },
          { kind: 'dir', path: '/remote/new-missing' },
        ],
      },
    ])
    assert.deepEqual([...model.unavailableDirectories].sort(), ['/remote/new-missing', '/shared/repo'])
    assert.equal(model.directoryCheckedBy.get('/shared/repo'), 1)
    assert.equal(model.directoryCheckedBy.get('/remote/old-missing'), 2)
    assert.equal(model.directoryCheckedBy.get('/remote/new-missing'), 2)

    remoteCalls.length = 0
    remoteApiResult = { ok: false, error: { code: 'http-503', message: 'Offline' } }
    const failedRes = await model.checkResources({
      resources: [{ kind: 'dir', path: '/remote/new-missing' }],
    })
    assert.equal(failedRes.ok, false)
    assert.equal(failedRes.error.code, 'remote-check-aborted')
    assert.equal(remoteCalls.length, 1)
    assert.deepEqual([...model.unavailableDirectories].sort(), ['/remote/new-missing', '/shared/repo'])
    assert.equal(model.directoryCheckedBy.get('/remote/new-missing'), 2)

    remoteCalls.length = 0
    statusView = {
      hasServersMap: true,
      servers: { [SERVER_A]: { state: 'online', serverName: 'Host A', capabilities: [] } },
    }
    const unmanageableOk = await workspaces.checkResources([
      { kind: 'dir', path: '/remote/new-missing' },
      { kind: 'dir', path: '/shared/repo' },
    ])
    assert.equal(unmanageableOk, true)
    assert.equal(remoteCalls.length, 0)
    assert.deepEqual([...model.unavailableDirectories].sort(), ['/remote/new-missing', '/shared/repo'])
    assert.equal(model.directoryCheckedBy.get('/remote/new-missing'), 2)

    for (const cleanup of effectCleanups.splice(0)) cleanup()
    assert.equal(Object.prototype.hasOwnProperty.call(model, 'checkResources'), false)
    assert.equal(model.remote, originalRemote)
  } finally {
    for (const cleanup of effectCleanups) cleanup()
    env.restore()
  }
})

test('MF-04 (client): installRemoteCheckResources applies host/server darwin platform rules including /private aliases and doc dataset fallback', async () => {
  const env = createFakeClientEnv({ initialRole: 'client', platform: 'darwin' })
  const effectCleanups = []
  let localCalls = 0
  const remoteCalls = []
  let statusView = {
    hasServersMap: true,
    servers: {
      [SERVER_A]: { state: 'online', serverName: 'Mac Host', hostPlatform: 'darwin', capabilities: ['workspace/manage'] },
    },
  }

  const model = new FakeClientWorkspaceModel(
    {
      async checkResources(input) {
        localCalls += 1
        return { ok: true, value: { unavailable: input.resources.map((r) => ({ kind: 'dir', path: r.path })) } }
      },
    },
    ['/var/tmp/shared'],
    [['/var/tmp/shared', 1]],
  )
  const workspaces = {
    model,
    list: {
      getSnapshot: () => ({
        items: [
          { workspaceId: 'local-ws', path: '/var/tmp/shared', sessionIds: ['local-sess'] },
          { workspaceId: VID_WS_A, path: '/var/tmp/remoteonly', defaultEnvironmentId: VID_ENV_A, sessionIds: [VID_SESS_A] },
        ],
      }),
    },
    environments: {
      getSnapshot: () => [
        {
          environmentId: VID_ENV_A,
          resources: [
            { kind: 'dir', path: '/private/var/tmp/Shared' },
            { kind: 'dir', path: '/var/tmp/remoteonly' },
          ],
        },
      ],
    },
  }
  const ctx = createFakeClientContext({
    services: {
      workspaces,
      sessions: {
        list: {
          getSnapshot: () => ({
            byId: { [VID_SESS_A]: { id: VID_SESS_A, cwd: '/var/tmp/remoteonly', retainedBy: { mainView: 1 } } },
          }),
        },
      },
      uiSession: { current: { value: { key: VID_SESS_A } } },
    },
    effectCleanups,
  })
  const statusStore = { getSnapshot: () => ({ ready: true, view: statusView }), subscribe: () => () => {} }
  const api = {
    async workspaceCheckResources(serverId, workspaceId, resources) {
      remoteCalls.push({ serverId, workspaceId, resources })
      return { ok: true, unavailable: ['/private/var/tmp/RemoteOnly'] }
    },
  }

  try {
    installRemoteCheckResources(ctx, { probeRole: env.probeRole, statusStore, api, viaGateway: false })
    await flushMicrotasks()

    const mixedRes = await model.checkResources({
      resources: [
        { kind: 'dir', path: '/private/var/tmp/Shared' },
        { kind: 'dir', path: '/private/var/tmp/RemoteOnly' },
      ],
    })
    assert.equal(mixedRes.ok, true)
    assert.equal(localCalls, 0)
    assert.deepEqual(remoteCalls, [
      { serverId: SERVER_A, workspaceId: VID_WS_A, resources: [{ kind: 'dir', path: '/private/var/tmp/RemoteOnly' }] },
    ])
    assert.deepEqual([...model.unavailableDirectories].sort(), ['/private/var/tmp/RemoteOnly', '/var/tmp/shared'])
    assert.equal(model.directoryCheckedBy.get('/var/tmp/shared'), 1)

    remoteCalls.length = 0
    env.setPlatform('linux')
    statusView = {
      hasServersMap: true,
      hostPlatform: 'darwin',
      servers: {
        [SERVER_A]: { state: 'online', serverName: 'Mac Host', hostPlatform: 'darwin', capabilities: ['workspace/manage'] },
      },
    }
    const pureAliasRes = await model.checkResources({
      resources: [{ kind: 'dir', path: '/private/var/tmp/Shared' }],
    })
    assert.equal(pureAliasRes.ok, true)
    assert.equal(localCalls, 0)
    assert.equal(remoteCalls.length, 0)
    assert.deepEqual([...model.unavailableDirectories].sort(), ['/private/var/tmp/RemoteOnly', '/var/tmp/shared'])
  } finally {
    for (const cleanup of effectCleanups) cleanup()
    env.restore()
  }
})

test('MF-07: open local EditProjectDialog lets dialog path run locally while keeping remote ProjectRow focus check remote', async () => {
  const env = createFakeClientEnv({ initialRole: 'client', projectFolders: [{ path: '/shared/repo' }] })
  const effectCleanups = []
  const localCalls = []
  const remoteCalls = []
  const model = new FakeClientWorkspaceModel(
    {
      async checkResources(input) {
        localCalls.push(input.resources.map((r) => r.path))
        return { ok: true, value: { unavailable: input.resources } }
      },
    },
    ['/remote/only'],
    [['/remote/only', 1]],
  )
  const workspaces = {
    model,
    list: {
      getSnapshot: () => ({
        items: [
          { workspaceId: 'local-ws', path: '/shared/repo', sessionIds: ['local-sess'] },
          { workspaceId: VID_WS_A, path: '/remote/only', defaultEnvironmentId: VID_ENV_A, sessionIds: [VID_SESS_A] },
        ],
      }),
    },
    environments: {
      getSnapshot: () => [
        {
          environmentId: VID_ENV_A,
          resources: [
            { kind: 'dir', path: '/shared/repo' },
            { kind: 'dir', path: '/remote/only' },
          ],
        },
      ],
    },
  }
  const ctx = createFakeClientContext({
    services: {
      workspaces,
      sessions: {
        list: {
          getSnapshot: () => ({
            byId: { [VID_SESS_A]: { id: VID_SESS_A, cwd: '/remote/only', retainedBy: { mainView: 1 } } },
          }),
        },
      },
      uiSession: { current: { value: { key: VID_SESS_A } } },
    },
    effectCleanups,
  })
  const statusStore = {
    getSnapshot: () => ({
      ready: true,
      view: {
        hasServersMap: true,
        servers: { [SERVER_A]: { state: 'online', serverName: 'Host A', capabilities: ['workspace/manage'] } },
      },
    }),
    subscribe: () => () => {},
  }
  const api = {
    async workspaceCheckResources(serverId, workspaceId, resources) {
      remoteCalls.push({ serverId, workspaceId, resources })
      return { ok: true, unavailable: ['/remote/only'] }
    },
  }

  try {
    installRemoteCheckResources(ctx, { probeRole: env.probeRole, statusStore, api, viaGateway: false })
    await flushMicrotasks()

    await model.checkResources({ resources: [{ kind: 'dir', path: '/shared/repo' }] })
    assert.deepEqual(localCalls, [['/shared/repo']])
    assert.equal(remoteCalls.length, 0)
    assert.deepEqual([...model.unavailableDirectories].sort(), ['/remote/only', '/shared/repo'])

    localCalls.length = 0
    await model.checkResources({
      resources: [
        { kind: 'dir', path: '/shared/repo' },
        { kind: 'dir', path: '/remote/only' },
      ],
    })
    assert.equal(localCalls.length, 0)
    assert.deepEqual(remoteCalls, [
      { serverId: SERVER_A, workspaceId: VID_WS_A, resources: [{ kind: 'dir', path: '/remote/only' }] },
    ])
    assert.deepEqual([...model.unavailableDirectories].sort(), ['/remote/only', '/shared/repo'])

    env.setProjectFolders([{ path: null }])
    remoteCalls.length = 0
    await model.checkResources({ resources: [{ kind: 'dir', path: '/shared/repo' }] })
    assert.deepEqual(localCalls, [['/shared/repo']])
    assert.equal(remoteCalls.length, 0)

    localCalls.length = 0
    await model.checkResources({
      resources: [
        { kind: 'dir', path: '/shared/repo' },
        { kind: 'dir', path: '/remote/only' },
      ],
    })
    assert.equal(localCalls.length, 0)
    assert.equal(remoteCalls.length, 1)
  } finally {
    for (const cleanup of effectCleanups) cleanup()
    env.restore()
  }
})

test('MF-08: in-flight remote checks abort and drop late writebacks on host switch, session switch, and dispose', async () => {
  const env = createFakeClientEnv({ initialRole: 'client' })
  const effectCleanups = []
  let currentSessionId = VID_SESS_A
  const pending = []

  const originalRemote = {
    async checkResources() {
      return { ok: true, value: { unavailable: [] } }
    },
  }
  const model = new FakeClientWorkspaceModel(originalRemote, ['/remote/existing'], [['/remote/existing', 1]])
  const workspaces = {
    model,
    list: {
      getSnapshot: () => ({
        items: [
          { workspaceId: VID_WS_A, path: '/remote/existing', defaultEnvironmentId: VID_ENV_A, sessionIds: [VID_SESS_A] },
          { workspaceId: `zr~${SERVER_B}~ws-2`, path: '/remote-b/app', sessionIds: [`zr~${SERVER_B}~sess-2`] },
        ],
      }),
    },
    environments: {
      getSnapshot: () => [
        {
          environmentId: VID_ENV_A,
          resources: [
            { kind: 'dir', path: '/remote/existing' },
            { kind: 'dir', path: '/remote/stale' },
          ],
        },
      ],
    },
  }
  const ctx = createFakeClientContext({
    services: {
      workspaces,
      sessions: {
        list: {
          getSnapshot: () => ({
            byId: {
              [VID_SESS_A]: { id: VID_SESS_A, cwd: '/remote/existing', retainedBy: { mainView: 1 } },
              [`zr~${SERVER_B}~sess-2`]: { id: `zr~${SERVER_B}~sess-2`, cwd: '/remote-b/app', retainedBy: { mainView: 1 } },
            },
          }),
        },
      },
      uiSession: { current: { value: { get key() { return currentSessionId } } } },
    },
    effectCleanups,
  })
  const statusStore = {
    getSnapshot: () => ({
      ready: true,
      view: {
        hasServersMap: true,
        servers: {
          [SERVER_A]: { state: 'online', serverName: 'Host A', capabilities: ['workspace/manage'] },
          [SERVER_B]: { state: 'online', serverName: 'Host B', capabilities: ['workspace/manage'] },
        },
      },
    }),
    subscribe: () => () => {},
  }
  const api = {
    workspaceCheckResources(_serverId, _workspaceId, _resources, signal) {
      return new Promise((resolve) => {
        pending.push({ signal, resolve })
      })
    },
  }

  try {
    installRemoteCheckResources(ctx, { probeRole: env.probeRole, statusStore, api, viaGateway: false })
    await flushMicrotasks()

    const hostSwitchPromise = model.checkResources({ resources: [{ kind: 'dir', path: '/remote/stale' }] })
    const directRemotePromise = model.remote.checkResources({ resources: [{ kind: 'dir', path: '/remote/stale' }] })
    await flushMicrotasks()
    assert.equal(pending.length, 2)
    assert.equal(pending[0].signal?.aborted, false)
    assert.equal(pending[1].signal?.aborted, false)

    env.setRole('host')
    env.dispatchConfigChanged()
    await flushMicrotasks()
    assert.equal(pending[0].signal?.aborted, true)
    assert.equal(pending[1].signal?.aborted, true)
    assert.equal(model.remote, originalRemote)
    assert.equal(Object.prototype.hasOwnProperty.call(model, 'checkResources'), false)

    pending[0].resolve({ ok: true, unavailable: ['/remote/stale'] })
    pending[1].resolve({ ok: true, unavailable: ['/remote/stale'] })
    const [hostRes, directRes] = await Promise.all([hostSwitchPromise, directRemotePromise])
    assert.deepEqual(hostRes, { ok: false, error: { code: 'remote-check-aborted', message: '' } })
    assert.deepEqual(directRes, { ok: false, error: { code: 'remote-check-aborted', message: '' } })
    assert.deepEqual([...model.unavailableDirectories], ['/remote/existing'])
    assert.equal(model.directoryCheckedBy.has('/remote/stale'), false)

    env.setRole('client')
    env.dispatchConfigChanged()
    await flushMicrotasks()
    const sessionSwitchPromise = model.checkResources({ resources: [{ kind: 'dir', path: '/remote/stale' }] })
    await flushMicrotasks()
    currentSessionId = `zr~${SERVER_B}~sess-2`
    pending[2].resolve({ ok: true, unavailable: ['/remote/stale'] })
    const sessionRes = await sessionSwitchPromise
    assert.deepEqual(sessionRes, { ok: false, error: { code: 'remote-check-aborted', message: '' } })
    assert.deepEqual([...model.unavailableDirectories], ['/remote/existing'])
    assert.equal(model.directoryCheckedBy.has('/remote/stale'), false)

    currentSessionId = VID_SESS_A
    const disposePromise = model.checkResources({ resources: [{ kind: 'dir', path: '/remote/stale' }] })
    await flushMicrotasks()
    assert.equal(pending[3].signal?.aborted, false)
    for (const cleanup of effectCleanups.splice(0)) cleanup()
    assert.equal(pending[3].signal?.aborted, true)
    assert.equal(model.remote, originalRemote)
    assert.equal(Object.prototype.hasOwnProperty.call(model, 'checkResources'), false)
    pending[3].resolve({ ok: true, unavailable: ['/remote/stale'] })
    const disposeRes = await disposePromise
    assert.deepEqual(disposeRes, { ok: false, error: { code: 'remote-check-aborted', message: '' } })
    assert.deepEqual([...model.unavailableDirectories], ['/remote/existing'])
    assert.equal(model.directoryCheckedBy.has('/remote/stale'), false)
  } finally {
    for (const cleanup of effectCleanups) cleanup()
    env.restore()
  }
})

test('installIntercept backend defense-in-depth blocks disjoint remote paths, allows local downloads and evil twins, and clears on server removal', async () => {
  const localStream = createMockAsyncChannel()
  const remoteStream = createMockAsyncChannel()
  const stateListeners = new Set()
  const dispatchCalls = []

  const relayClient = {
    state: 'online',
    handshakeInfo: { serverId: SERVER_A, serverName: 'Host A' },
    compat: undefined,
    subscribe(fn) {
      stateListeners.add(fn)
      return () => stateListeners.delete(fn)
    },
    openStream() {
      return remoteStream
    },
    invoke() {
      throw new Error('unexpected relay invoke')
    },
    postEventResult() {
      throw new Error('unexpected postEventResult')
    },
  }

  let poolEntries = [{ entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient }]
  const pool = {
    entries: () => poolEntries,
    getByServerId: (sid) => poolEntries.find((e) => e.serverId === sid),
    resolve: () => undefined,
  }

  const rawGateway = {
    wireStream: {
      open(...args) {
        return rawGateway.openWireStream(...args)
      },
    },
    openWireStream(endpoint) {
      if (endpoint === 'workspace/follow') return Promise.resolve(localStream)
      return Promise.resolve(createMockAsyncChannel())
    },
    dispatchRpc(endpoint, payload) {
      dispatchCalls.push({ endpoint, payload })
      return Promise.resolve({ ok: true, value: { fromLocal: true, endpoint } })
    },
  }

  let currentSession = { kind: 'open', sessionId: VID_SESS_A }
  const handle = installIntercept({
    raw: rawGateway,
    pool,
    lang: 'en',
    getCurrentSession: () => currentSession,
    historyCache: false,
    prewarm: false,
  })

  const abort = new AbortController()
  const merged = await rawGateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, abort.signal, undefined)
  const drainMergedStream = (async () => {
    for await (const _frame of merged) {
    }
  })()

  try {
    remoteStream.push({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'r-ws-1', path: '/remote/proj', defaultEnvironmentId: 'r-env-1', sessionIds: [] },
          { workspaceId: 'r-ws-twin', path: '/shared/repo', sessionIds: [] },
        ],
        environments: [
          { environmentId: 'r-env-1', resources: [{ kind: 'dir', path: '/remote/env-dir' }] },
        ],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath('/remote/proj'), false, 'must wait for local baseline to avoid evil-twin races')

    localStream.push({
      type: 'baseline',
      value: {
        items: [{ workspaceId: 'l-ws-twin', path: '/shared/repo', sessionIds: [] }],
        environments: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await flushMicrotasks(12)

    assert.equal(handle.isDisjointRemotePath('/remote/proj'), true)
    assert.equal(handle.isDisjointRemotePath('/remote/proj/src/app.ts'), true)
    assert.equal(handle.isDisjointRemotePath('/remote/env-dir/file.txt'), true)
    assert.equal(handle.isDisjointRemotePath('/shared/repo'), false)
    assert.equal(handle.isDisjointRemotePath('/Users/me/Downloads/report.pdf'), false)

    const blockedCheck = await rawGateway.dispatchRpc('workspace/checkResources', {
      args: { request: { resources: [{ kind: 'dir', path: '/remote/proj' }, { kind: 'dir', path: '/remote/env-dir' }] } },
    })
    assert.deepEqual(blockedCheck, { ok: true, value: { unavailable: [] } })

    const blockedOpen = await rawGateway.dispatchRpc('desktopFiles/open', {
      args: { path: '/remote/proj/README.md', action: 'open' },
    })
    assert.equal(blockedOpen.ok, false)
    assert.equal(blockedOpen.error.code, 'remote-unsupported')
    assert.deepEqual(blockedOpen.error.details, {})

    const blockedApps = await rawGateway.dispatchRpc('desktopFiles/applications', {
      args: { path: '/remote/env-dir/doc.pdf' },
    })
    assert.equal(blockedApps.ok, false)
    assert.equal(blockedApps.error.code, 'remote-unsupported')
    assert.deepEqual(blockedApps.error.details, {})
    assert.equal(dispatchCalls.length, 0)

    currentSession = { kind: 'open', sessionId: 'local-sess' }
    const localSessionCheck = await rawGateway.dispatchRpc('workspace/checkResources', {
      args: { request: { resources: [{ kind: 'dir', path: '/remote/proj' }] } },
    })
    assert.deepEqual(localSessionCheck, { ok: true, value: { fromLocal: true, endpoint: 'workspace/checkResources' } })
    assert.equal(dispatchCalls.length, 1)
    currentSession = { kind: 'open', sessionId: VID_SESS_A }

    const downloadReveal = await rawGateway.dispatchRpc('desktopFiles/open', {
      args: { path: '/Users/me/Downloads/report.pdf', action: 'reveal' },
    })
    assert.deepEqual(downloadReveal, { ok: true, value: { fromLocal: true, endpoint: 'desktopFiles/open' } })

    const twinCheck = await rawGateway.dispatchRpc('workspace/checkResources', {
      args: { request: { resources: [{ kind: 'dir', path: '/shared/repo' }] } },
    })
    assert.deepEqual(twinCheck, { ok: true, value: { fromLocal: true, endpoint: 'workspace/checkResources' } })
    assert.equal(dispatchCalls.length, 3)

    localStream.push({ type: 'upsert', workspace: { workspaceId: 'l-ws-new', path: '/remote/proj' } })
    await flushMicrotasks(8)
    assert.equal(handle.isDisjointRemotePath('/remote/proj'), false)

    localStream.push({ type: 'remove', workspaceId: 'l-ws-new' })
    await flushMicrotasks(8)
    assert.equal(handle.isDisjointRemotePath('/remote/proj'), true)

    remoteStream.push({ type: 'environmentRemoved', environmentId: 'r-env-1' })
    await flushMicrotasks(8)
    assert.equal(handle.isDisjointRemotePath('/remote/env-dir'), false)

    poolEntries = []
    handle.notePoolEvent({ removedServerId: SERVER_A })
    await flushMicrotasks(8)
    assert.equal(handle.isDisjointRemotePath('/remote/proj'), false)

    const afterRemovalOpen = await rawGateway.dispatchRpc('desktopFiles/open', {
      args: { path: '/remote/proj/README.md', action: 'open' },
    })
    assert.deepEqual(afterRemovalOpen, { ok: true, value: { fromLocal: true, endpoint: 'desktopFiles/open' } })
    assert.equal(dispatchCalls.length, 4)
  } finally {
    abort.abort()
    localStream.end()
    remoteStream.end()
    await drainMergedStream
    handle.uninstall()
  }
})

test('createDesktopOpenInAppGuard blocks disjoint remote paths, replays local/evil-twin/malformed bodies, and ignores via-gateway', async () => {
  const upstream = []
  const guard = createDesktopOpenInAppGuard({
    isDisjointRemotePath: (p) => p === '/remote/proj/file.txt' || p.startsWith('/remote/proj/'),
    lang: () => 'en',
  })

  const server = createServer((req, res) => {
    guard(req, res, async () => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks).toString('utf8')
      upstream.push({ method: req.method, url: req.url, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ forwarded: true, body }))
    }).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(error) }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  try {
    const blocked = await fetch(`http://127.0.0.1:${port}/open-in-app/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'vscode', path: '/remote/proj/file.txt' }),
    })
    assert.equal(blocked.status, 403)
    const blockedJson = await blocked.json()
    assert.equal(blockedJson.ok, false)
    assert.equal(blockedJson.error.code, 'remote-unsupported')
    assert.equal(upstream.length, 0)

    const localBody = JSON.stringify({ app: 'finder', path: '/shared/repo/file.txt' })
    const allowedLocal = await fetch(`http://127.0.0.1:${port}/open-in-app/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: localBody,
    })
    assert.equal(allowedLocal.status, 200)
    assert.deepEqual(await allowedLocal.json(), { forwarded: true, body: localBody })

    const malformedBody = '{not valid json'
    const allowedMalformed = await fetch(`http://127.0.0.1:${port}/open-in-app/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: malformedBody,
    })
    assert.equal(allowedMalformed.status, 200)
    assert.deepEqual(await allowedMalformed.json(), { forwarded: true, body: malformedBody })

    const viaBody = JSON.stringify({ app: 'vscode', path: '/remote/proj/file.txt' })
    const viaGateway = await fetch(`http://127.0.0.1:${port}/open-in-app/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-zen-remote-via': 'gateway' },
      body: viaBody,
    })
    assert.equal(viaGateway.status, 200)
    assert.deepEqual(await viaGateway.json(), { forwarded: true, body: viaBody })

    const oversized = await fetch(`http://127.0.0.1:${port}/open-in-app/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'vscode', path: '/remote/proj/' + 'a'.repeat(70 * 1024) }),
    })
    assert.equal(oversized.status, 413)
    const oversizedJson = await oversized.json()
    assert.equal(oversizedJson.ok, false)
    assert.equal(oversizedJson.error.code, 'payload-too-large')
    assert.equal(upstream.length, 3)
  } finally {
    await closeServerGracefully(server)
  }
})

test('MF-01: createDesktopOpenInAppGuard runs admit before reading body or inspecting remote paths', async () => {
  let admitResult = { ok: false }
  let admitThrows = false
  let downstreamStatus = 401
  const upstream = []
  let pathChecks = 0
  const guard = createDesktopOpenInAppGuard({
    admit: () => {
      if (admitThrows) throw new Error('auth unavailable')
      return admitResult
    },
    isDisjointRemotePath: (p) => {
      pathChecks += 1
      return p.startsWith('/remote/proj/')
    },
    lang: () => 'en',
  })

  const server = createServer((req, res) => {
    guard(req, res, async () => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks).toString('utf8')
      upstream.push({ status: downstreamStatus, body })
      res.writeHead(downstreamStatus, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ rejected: downstreamStatus !== 200, body }))
    }).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(error) }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  try {
    const remoteBody = JSON.stringify({ app: 'vscode', path: '/remote/proj/file.txt' })
    const localBody = JSON.stringify({ app: 'finder', path: '/local/proj/file.txt' })

    const unauthRemote = await fetch(`http://127.0.0.1:${port}/open-in-app/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: remoteBody,
    })
    const unauthLocal = await fetch(`http://127.0.0.1:${port}/open-in-app/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: localBody,
    })
    assert.equal(unauthRemote.status, 401)
    assert.equal(unauthLocal.status, 401)
    assert.equal(pathChecks, 0)
    assert.deepEqual(upstream, [
      { status: 401, body: remoteBody },
      { status: 401, body: localBody },
    ])

    downstreamStatus = 403
    admitResult = false
    const nonOwner = await fetch(`http://127.0.0.1:${port}/open-in-app/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: remoteBody,
    })
    assert.equal(nonOwner.status, 403)
    assert.equal(pathChecks, 0)
    assert.equal(upstream.length, 3)
    assert.equal(upstream[2].body, remoteBody)

    admitThrows = true
    const erroredAdmit = await fetch(`http://127.0.0.1:${port}/open-in-app/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: remoteBody,
    })
    assert.equal(erroredAdmit.status, 403)
    assert.equal(pathChecks, 0)
    assert.equal(upstream.length, 4)

    admitThrows = false
    downstreamStatus = 200
    admitResult = { ok: true }
    const ownerBlocked = await fetch(`http://127.0.0.1:${port}/open-in-app/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: remoteBody,
    })
    assert.equal(ownerBlocked.status, 403)
    assert.equal((await ownerBlocked.json()).error.code, 'remote-unsupported')
    assert.equal(pathChecks, 1)
    assert.equal(upstream.length, 4)

    const ownerLocal = await fetch(`http://127.0.0.1:${port}/open-in-app/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: localBody,
    })
    assert.equal(ownerLocal.status, 200)
    assert.deepEqual(await ownerLocal.json(), { rejected: false, body: localBody })
    assert.equal(pathChecks, 2)
    assert.equal(upstream.length, 5)
  } finally {
    await closeServerGracefully(server)
  }
})

test('MF-04: cross-platform path rules avoid win32-on-POSIX, fold darwin /private symlinks, and keep linux distinct', async () => {
  assert.equal(isPathInAnyRoot('/remote/proj/a', ['/remote/proj'], 'win32'), true)
  assert.equal(isPathInAnyRoot('C:\\Users\\dev\\proj\\a', ['C:\\Users\\dev\\proj'], 'linux'), true)
  assert.equal(isPathInAnyRoot('C:\\Users\\dev\\proj', ['/Users/dev/proj'], 'win32'), false)
  assert.equal(isPathInAnyRoot('/Users/dev/proj', ['C:\\Users\\dev\\proj'], 'linux'), false)

  assert.equal(isPathInAnyRoot('/var/tmp/a', ['/private/var/tmp'], 'darwin'), true)
  assert.equal(isPathInAnyRoot('/private/var/tmp/a', ['/var/tmp'], 'darwin'), true)
  assert.equal(isPathInAnyRoot('/PRIVATE/TMP/a', ['/tmp'], 'darwin'), true)
  assert.equal(isPathInAnyRoot('/private/etc/hosts', ['/etc'], 'darwin'), true)
  assert.equal(isDisjointRemotePath('/var/tmp', ['/var/tmp'], ['/private/var/tmp'], 'darwin'), false)
  assert.equal(isDisjointRemotePath('/private/var/tmp/a', ['/var/tmp'], ['/private/var/tmp'], 'darwin'), false)

  assert.equal(isPathInAnyRoot('/var/tmp/a', ['/private/var/tmp'], 'linux'), false)
  assert.equal(isDisjointRemotePath('/private/var/tmp/a', ['/var/tmp'], ['/private/var/tmp'], 'linux'), true)

  assert.equal(
    isDisjointRemotePath('/Users/Me/Proj/a', ['/Users/Me/Local'], ['/users/me/proj'], {
      localPlatform: 'darwin',
      remotePlatform: 'linux',
    }),
    false,
  )
  assert.equal(
    isDisjointRemotePath('/Users/Me/Proj/a', ['/Users/Me/Local'], ['/users/me/proj'], {
      localPlatform: 'linux',
      remotePlatform: 'darwin',
    }),
    true,
  )
  assert.deepEqual(
    partitionRemoteCheckResources(['/var/tmp/a'], ['/private/var/tmp'], ['/var/tmp'], {
      localPlatform: 'darwin',
      remotePlatform: 'darwin',
    }),
    { handled: true, nonAliased: [], aliased: ['/var/tmp/a'] },
  )

  async function withSimulatedPlatform({ localPlatform, remotePlatform, localRoots, remoteRoots, checks }) {
    const localStream = createMockAsyncChannel()
    const remoteStream = createMockAsyncChannel()
    const relayClient = {
      state: 'online',
      handshakeInfo: { serverId: SERVER_A, serverName: 'Host A', hostPlatform: remotePlatform },
      compat: undefined,
      subscribe: () => () => {},
      openStream: () => remoteStream,
      invoke() { throw new Error('unexpected invoke') },
      postEventResult() { throw new Error('unexpected postEventResult') },
    }
    const pool = {
      entries: () => [{ entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient }],
      getByServerId: (sid) => (sid === SERVER_A ? { entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient } : undefined),
      resolve: () => undefined,
    }
    const rawGateway = {
      wireStream: { open: (...args) => rawGateway.openWireStream(...args) },
      openWireStream: (endpoint) => Promise.resolve(endpoint === 'workspace/follow' ? localStream : createMockAsyncChannel()),
      dispatchRpc: () => Promise.resolve({ ok: true, value: {} }),
    }
    const handle = installIntercept({
      raw: rawGateway,
      pool,
      localPlatform,
      getCurrentSession: () => ({ kind: 'open', sessionId: VID_SESS_A }),
      historyCache: false,
      prewarm: false,
    })
    const abort = new AbortController()
    const merged = await rawGateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, abort.signal, undefined)
    const drain = (async () => { for await (const _f of merged) {} })()
    try {
      remoteStream.push({
        type: 'baseline',
        value: {
          items: remoteRoots.map((p, i) => ({ workspaceId: `r-${i}`, path: p, sessionIds: [] })),
          environments: [],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
      })
      localStream.push({
        type: 'baseline',
        value: {
          items: localRoots.map((p, i) => ({ workspaceId: `l-${i}`, path: p, sessionIds: [] })),
          environments: [],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
      })
      await flushMicrotasks(12)
      for (const [candidate, expected] of checks) {
        assert.equal(handle.isDisjointRemotePath(candidate), expected, `${localPlatform}->${remotePlatform}: ${candidate}`)
      }
    } finally {
      abort.abort()
      localStream.end()
      remoteStream.end()
      await drain
      handle.uninstall()
    }
  }

  await withSimulatedPlatform({
    localPlatform: 'win32',
    remotePlatform: 'linux',
    localRoots: ['C:\\local\\repo'],
    remoteRoots: ['/remote/proj'],
    checks: [
      ['/remote/proj/src/index.ts', true],
      ['C:\\local\\repo\\index.ts', false],
    ],
  })
  await withSimulatedPlatform({
    localPlatform: 'linux',
    remotePlatform: 'win32',
    localRoots: ['/local/repo'],
    remoteRoots: ['C:\\Users\\dev\\proj'],
    checks: [
      ['c:/users/dev/proj/a.ts', true],
      ['/local/repo/a.ts', false],
    ],
  })
  await withSimulatedPlatform({
    localPlatform: 'darwin',
    remotePlatform: 'darwin',
    localRoots: ['/var/tmp'],
    remoteRoots: ['/private/var/tmp', '/PRIVATE/var/only'],
    checks: [
      ['/var/tmp/sub/file.txt', false],
      ['/private/var/tmp/sub/file.txt', false],
      ['/var/only/file.txt', true],
    ],
  })
  await withSimulatedPlatform({
    localPlatform: 'linux',
    remotePlatform: 'linux',
    localRoots: ['/var/tmp'],
    remoteRoots: ['/private/var/tmp'],
    checks: [
      ['/private/var/tmp/sub/file.txt', true],
      ['/var/tmp/sub/file.txt', false],
    ],
  })
})

test('MF-05: noteLocalSavedPath trusts exact local file under broad remote root with TTL/eviction and route guards', async () => {
  let nowMs = 1_000_000
  const clock = {
    now: () => nowMs,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h),
    random: () => 0.5,
  }
  const localStream = createMockAsyncChannel()
  const remoteStream = createMockAsyncChannel()
  const dispatchCalls = []
  const relayClient = {
    state: 'online',
    handshakeInfo: { serverId: SERVER_A, serverName: 'Host A', hostPlatform: 'darwin' },
    compat: undefined,
    subscribe: () => () => {},
    openStream: () => remoteStream,
    invoke() { throw new Error('unexpected invoke') },
    postEventResult() { throw new Error('unexpected postEventResult') },
  }
  const pool = {
    entries: () => [{ entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient }],
    getByServerId: (sid) => (sid === SERVER_A ? { entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient } : undefined),
    resolve: () => undefined,
  }
  const rawGateway = {
    wireStream: { open: (...args) => rawGateway.openWireStream(...args) },
    openWireStream: (endpoint) => Promise.resolve(endpoint === 'workspace/follow' ? localStream : createMockAsyncChannel()),
    dispatchRpc: (endpoint, payload) => {
      dispatchCalls.push({ endpoint, payload })
      return Promise.resolve({ ok: true, value: { local: true } })
    },
  }
  const handle = installIntercept({
    raw: rawGateway,
    pool,
    clock,
    localPlatform: 'darwin',
    getCurrentSession: () => ({ kind: 'open', sessionId: VID_SESS_A }),
    historyCache: false,
    prewarm: false,
  })
  const abort = new AbortController()
  const merged = await rawGateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, abort.signal, undefined)
  const drain = (async () => { for await (const _f of merged) {} })()

  try {
    remoteStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'r-home', path: '/Users/me', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    localStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'l-code', path: '/Users/me/code', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    await flushMicrotasks(12)

    const beforeOpen = await rawGateway.dispatchRpc('desktopFiles/open', {
      args: { path: '/Users/me/Downloads/report.pdf', action: 'reveal' },
    })
    assert.equal(beforeOpen.ok, false)
    assert.equal(beforeOpen.error.code, 'remote-unsupported')

    handle.noteLocalSavedPath('/Users/me/Downloads/report.pdf')
    const afterOpen = await rawGateway.dispatchRpc('desktopFiles/open', {
      args: { path: '/Users/me/Downloads/report.pdf', action: 'reveal' },
    })
    assert.deepEqual(afterOpen, { ok: true, value: { local: true } })
    assert.equal(dispatchCalls.length, 1)

    const siblingOpen = await rawGateway.dispatchRpc('desktopFiles/open', {
      args: { path: '/Users/me/secret.txt', action: 'reveal' },
    })
    assert.equal(siblingOpen.ok, false)
    assert.equal(siblingOpen.error.code, 'remote-unsupported')

    const dirCheck = await rawGateway.dispatchRpc('workspace/checkResources', {
      args: { request: { resources: [{ kind: 'dir', path: '/Users/me/Downloads/report.pdf' }] } },
    })
    assert.deepEqual(dirCheck, { ok: true, value: { unavailable: [] } })
    assert.equal(dispatchCalls.length, 1)

    nowMs += 15 * 60_000 + 1
    const expiredOpen = await rawGateway.dispatchRpc('desktopFiles/open', {
      args: { path: '/Users/me/Downloads/report.pdf', action: 'reveal' },
    })
    assert.equal(expiredOpen.ok, false)
    assert.equal(expiredOpen.error.code, 'remote-unsupported')

    handle.noteLocalSavedPath('/Users/me/Downloads/first.pdf')
    for (let i = 0; i < 256; i += 1) {
      handle.noteLocalSavedPath(`/Users/me/Downloads/file-${i}.pdf`)
    }
    assert.equal(handle.isDisjointRemotePath('/Users/me/Downloads/first.pdf'), true, 'oldest entry evicted past 256')
    assert.equal(handle.isDisjointRemotePath('/Users/me/Downloads/file-255.pdf'), false)
  } finally {
    abort.abort()
    localStream.end()
    remoteStream.end()
    await drain
    handle.uninstall()
  }

  let admitDecision = { peer: {} }
  const noted = []
  const handler = createClientHandler({
    admit: () => admitDecision,
    getRowConfig: () => ({}),
    onLocalSavedPath: (p) => noted.push(p),
  })
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const origin = `http://127.0.0.1:${port}`
  const routeUrl = `${origin}/_dsh/zen-remote/client/local-saved-path`
  try {
    assert.equal((await fetch(routeUrl, { method: 'GET' })).status, 405)
    assert.equal((await fetch(routeUrl, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-zen-remote-via': 'gateway' },
      body: JSON.stringify({ path: '/Users/me/Downloads/a.pdf' }),
    })).status, 403)
    assert.equal((await fetch(routeUrl, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/Users/me/Downloads/a.pdf' }),
    })).status, 403)
    admitDecision = { rejection: 401 }
    assert.equal((await fetch(routeUrl, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/Users/me/Downloads/a.pdf' }),
    })).status, 401)
    admitDecision = { peer: {} }
    assert.equal((await fetch(routeUrl, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ path: '   ' }),
    })).status, 400)
    assert.equal((await fetch(routeUrl, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/Users/me/' + 'a'.repeat(4096) }),
    })).status, 400)
    const okRes = await fetch(routeUrl, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/Users/me/Downloads/ok.pdf' }),
    })
    assert.equal(okRes.status, 200)
    assert.deepEqual(await okRes.json(), { ok: true })
    assert.deepEqual(noted, ['/Users/me/Downloads/ok.pdf'])
  } finally {
    await closeServerGracefully(server)
  }
})

test('MF-09: desktopFiles/applications failure preserves host extension app cache', async () => {
  const localStream = createMockAsyncChannel()
  const remoteStream = createMockAsyncChannel()
  const relayClient = {
    state: 'online',
    handshakeInfo: { serverId: SERVER_A, serverName: 'Host A', hostPlatform: 'darwin' },
    compat: undefined,
    subscribe: () => () => {},
    openStream: () => remoteStream,
    invoke() { throw new Error('unexpected invoke') },
    postEventResult() { throw new Error('unexpected postEventResult') },
  }
  const pool = {
    entries: () => [{ entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient }],
    getByServerId: (sid) => (sid === SERVER_A ? { entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient } : undefined),
    resolve: () => undefined,
  }
  const rawGateway = {
    wireStream: { open: (...args) => rawGateway.openWireStream(...args) },
    openWireStream: (endpoint) => Promise.resolve(endpoint === 'workspace/follow' ? localStream : createMockAsyncChannel()),
    dispatchRpc: (endpoint) => {
      if (endpoint === 'desktopFiles/applications') {
        return Promise.resolve({ ok: true, value: ['Preview'] })
      }
      return Promise.resolve({ ok: true, value: {} })
    },
  }
  const handle = installIntercept({
    raw: rawGateway,
    pool,
    localPlatform: 'darwin',
    getCurrentSession: () => ({ kind: 'open', sessionId: VID_SESS_A }),
    historyCache: false,
    prewarm: false,
  })
  const abort = new AbortController()
  const merged = await rawGateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, abort.signal, undefined)
  const drain = (async () => { for await (const _f of merged) {} })()

  try {
    remoteStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'r-1', path: '/remote/proj', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    localStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'l-1', path: '/local/proj', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    await flushMicrotasks(12)

    const cache = new Map()
    const associationKey = (filePath) => filePath.slice(filePath.lastIndexOf('.')).toLowerCase()
    const loadApps = async (filePath) => {
      const result = await rawGateway.dispatchRpc('desktopFiles/applications', { args: { path: filePath } })
      if (!result.ok) return null
      cache.set(associationKey(filePath), result.value)
      return result.value
    }

    assert.deepEqual(await loadApps('/local/proj/guide.pdf'), ['Preview'])
    assert.deepEqual(cache.get('.pdf'), ['Preview'])

    assert.equal(await loadApps('/remote/proj/guide.pdf'), null)
    assert.deepEqual(cache.get('.pdf'), ['Preview'])
  } finally {
    abort.abort()
    localStream.end()
    remoteStream.end()
    await drain
    handle.uninstall()
  }
})

test('MF-13: localWorkspaceBaselineSeen tracks active workspace/follow subscriptions and ignores late closed frames', async () => {
  function createLateFrameChannel() {
    const queue = []
    let waiter
    let ended = false
    return {
      push(frame) {
        if (ended) return
        if (waiter) {
          const w = waiter
          waiter = undefined
          w({ value: frame, done: false })
        } else {
          queue.push(frame)
        }
      },
      pushLate(frame) {
        if (waiter) {
          const w = waiter
          waiter = undefined
          w({ value: frame, done: false })
        } else {
          queue.push(frame)
        }
      },
      end() {
        ended = true
        if (waiter) {
          const w = waiter
          waiter = undefined
          w({ value: undefined, done: true })
        }
      },
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
            if (ended) return Promise.resolve({ value: undefined, done: true })
            return new Promise((resolve) => { waiter = resolve })
          },
          return() {
            return Promise.resolve({ value: undefined, done: true })
          },
        }
      },
    }
  }

  const localStreams = []
  const remoteStreams = []
  const relayClient = {
    state: 'online',
    handshakeInfo: { serverId: SERVER_A, serverName: 'Host A', hostPlatform: 'linux' },
    compat: undefined,
    subscribe: () => () => {},
    openStream() {
      const ch = createMockAsyncChannel()
      remoteStreams.push(ch)
      return ch
    },
    invoke() { throw new Error('unexpected invoke') },
    postEventResult() { throw new Error('unexpected postEventResult') },
  }
  const pool = {
    entries: () => [{ entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient }],
    getByServerId: (sid) => (sid === SERVER_A ? { entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient } : undefined),
    resolve: () => undefined,
  }
  const rawGateway = {
    wireStream: { open: (...args) => rawGateway.openWireStream(...args) },
    openWireStream(endpoint) {
      if (endpoint === 'workspace/follow') {
        const ch = createLateFrameChannel()
        localStreams.push(ch)
        return Promise.resolve(ch)
      }
      return Promise.resolve(createMockAsyncChannel())
    },
    dispatchRpc: () => Promise.resolve({ ok: true, value: {} }),
  }
  const handle = installIntercept({
    raw: rawGateway,
    pool,
    localPlatform: 'linux',
    getCurrentSession: () => ({ kind: 'open', sessionId: VID_SESS_A }),
    historyCache: false,
    prewarm: false,
  })

  const openSub = async () => {
    const abort = new AbortController()
    const merged = await rawGateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, abort.signal, undefined)
    const drain = (async () => { for await (const _f of merged) {} })()
    return {
      abort,
      drain,
      local: localStreams[localStreams.length - 1],
      remote: remoteStreams[remoteStreams.length - 1],
    }
  }

  try {
    const sub1 = await openSub()
    await flushMicrotasks(8)
    sub1.remote.push({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'r-proj', path: '/remote/proj', sessionIds: [] },
          { workspaceId: 'r-twin', path: '/shared/repo', sessionIds: [] },
        ],
        environments: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    sub1.local.push({
      type: 'baseline',
      value: {
        items: [{ workspaceId: 'l-twin', path: '/shared/repo', sessionIds: [] }],
        environments: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath('/remote/proj'), true)
    assert.equal(handle.isDisjointRemotePath('/shared/repo'), false)

    sub1.abort.abort()
    await sub1.drain
    sub1.local.end()
    sub1.remote.end()
    assert.equal(handle.isDisjointRemotePath('/remote/proj'), false, 'closing last sub clears local baseline')

    const sub2 = await openSub()
    await flushMicrotasks(8)
    sub2.remote.push({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'r-proj', path: '/remote/proj', sessionIds: [] },
          { workspaceId: 'r-twin', path: '/shared/repo', sessionIds: [] },
        ],
        environments: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath('/remote/proj'), false, 'sub2 must wait for fresh local baseline')

    sub2.local.push({
      type: 'baseline',
      value: {
        items: [{ workspaceId: 'l-twin', path: '/shared/repo', sessionIds: [] }],
        environments: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath('/remote/proj'), true)
    assert.equal(handle.isDisjointRemotePath('/shared/repo'), false)

    const sub3 = await openSub()
    await flushMicrotasks(8)
    sub3.local.push({
      type: 'baseline',
      value: {
        items: [{ workspaceId: 'l-twin', path: '/shared/repo', sessionIds: [] }],
        environments: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await flushMicrotasks(12)

    sub2.abort.abort()
    await sub2.drain
    sub2.local.pushLate({ type: 'remove', workspaceId: 'l-twin' })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath('/remote/proj'), true, 'sub3 keeps live baseline when sub2 closes')
    assert.equal(handle.isDisjointRemotePath('/shared/repo'), false, 'late frame from closed sub2 must be ignored')

    sub3.abort.abort()
    await sub3.drain
    sub2.local.end()
    sub2.remote.end()
    sub3.local.end()
    sub3.remote.end()
    assert.equal(handle.isDisjointRemotePath('/remote/proj'), false)
  } finally {
    for (const ch of localStreams) ch.end()
    for (const ch of remoteStreams) ch.end()
    handle.uninstall()
  }
})

test('R2-01: out-of-order concurrent remote checks preserve newer result for same-path and partially overlapping requests', async () => {
  const env = createFakeClientEnv({ initialRole: 'client' })
  const effectCleanups = []
  const pending = []

  const model = new FakeClientWorkspaceModel({
    async checkResources() {
      return { ok: true, value: { unavailable: [] } }
    },
  })
  const workspaces = {
    model,
    list: {
      getSnapshot: () => ({
        items: [
          { workspaceId: VID_WS_A, path: '/remote/a', defaultEnvironmentId: VID_ENV_A, sessionIds: [VID_SESS_A] },
        ],
      }),
    },
    environments: {
      getSnapshot: () => [
        {
          environmentId: VID_ENV_A,
          resources: [
            { kind: 'dir', path: '/remote/a' },
            { kind: 'dir', path: '/remote/b' },
          ],
        },
      ],
    },
  }
  const ctx = createFakeClientContext({
    services: {
      workspaces,
      sessions: {
        list: {
          getSnapshot: () => ({
            byId: { [VID_SESS_A]: { id: VID_SESS_A, cwd: '/remote/a', retainedBy: { mainView: 1 } } },
          }),
        },
      },
      uiSession: { current: { value: { key: VID_SESS_A } } },
    },
    effectCleanups,
  })
  const statusStore = {
    getSnapshot: () => ({
      ready: true,
      view: {
        hasServersMap: true,
        servers: { [SERVER_A]: { state: 'online', serverName: 'Host A', capabilities: ['workspace/manage'] } },
      },
    }),
    subscribe: () => () => {},
  }
  const api = {
    workspaceCheckResources(_serverId, _workspaceId, resources, signal) {
      return new Promise((resolve) => {
        pending.push({ resources, signal, resolve })
      })
    },
  }

  try {
    installRemoteCheckResources(ctx, { probeRole: env.probeRole, statusStore, api, viaGateway: false })
    await flushMicrotasks()

    const req1 = model.checkResources({ resources: [{ kind: 'dir', path: '/remote/a' }] })
    const req2 = model.checkResources({ resources: [{ kind: 'dir', path: '/remote/a' }] })
    await flushMicrotasks()
    assert.equal(pending.length, 2)

    pending[1].resolve({ ok: true, unavailable: [] })
    await req2
    assert.deepEqual([...model.unavailableDirectories], [])

    pending[0].resolve({ ok: true, unavailable: ['/remote/a'] })
    await req1
    assert.deepEqual([...model.unavailableDirectories], [])

    const req3 = model.checkResources({ resources: [{ kind: 'dir', path: '/remote/a' }] })
    const req4 = model.checkResources({ resources: [{ kind: 'dir', path: '/remote/a' }] })
    await flushMicrotasks()
    assert.equal(pending.length, 4)

    pending[3].resolve({ ok: true, unavailable: ['/remote/a'] })
    await req4
    assert.deepEqual([...model.unavailableDirectories], ['/remote/a'])

    pending[2].resolve({ ok: true, unavailable: [] })
    await req3
    assert.deepEqual([...model.unavailableDirectories], ['/remote/a'])

    const req5 = model.checkResources({
      resources: [
        { kind: 'dir', path: '/remote/a' },
        { kind: 'dir', path: '/remote/b' },
      ],
    })
    const req6 = model.checkResources({ resources: [{ kind: 'dir', path: '/remote/a' }] })
    await flushMicrotasks()
    assert.equal(pending.length, 6)

    pending[5].resolve({ ok: true, unavailable: [] })
    await req6
    assert.deepEqual([...model.unavailableDirectories], [])

    pending[4].resolve({ ok: true, unavailable: ['/remote/a', '/remote/b'] })
    await req5
    assert.deepEqual([...model.unavailableDirectories], ['/remote/b'])
  } finally {
    for (const cleanup of effectCleanups) cleanup()
    env.restore()
  }
})

test('R2-02: session A->B->A aborts and drops late responses, and mid-flight local Evil-Twin / capability loss never pollute unavailableDirectories', async () => {
  const env = createFakeClientEnv({ initialRole: 'client' })
  const effectCleanups = []
  let currentSessionId = VID_SESS_A
  const uiListeners = new Set()
  const sessionListListeners = new Set()
  let unsubCount = 0
  const pending = []

  let localItems = []
  let canManage = true

  const model = new FakeClientWorkspaceModel({
    async checkResources() {
      return { ok: true, value: { unavailable: [] } }
    },
  })
  const workspaces = {
    model,
    list: {
      getSnapshot: () => ({
        items: [
          ...localItems,
          { workspaceId: VID_WS_A, path: '/remote/stale', defaultEnvironmentId: VID_ENV_A, sessionIds: [VID_SESS_A] },
          { workspaceId: `zr~${SERVER_B}~ws-2`, path: '/remote-b/app', sessionIds: [`zr~${SERVER_B}~sess-2`] },
        ],
      }),
    },
    environments: {
      getSnapshot: () => [
        {
          environmentId: VID_ENV_A,
          resources: [
            { kind: 'dir', path: '/remote/stale' },
            { kind: 'dir', path: '/remote/still-only' },
          ],
        },
      ],
    },
  }
  const emitUiSession = (next) => {
    currentSessionId = next
    for (const fn of [...uiListeners]) fn()
  }
  const ctx = createFakeClientContext({
    services: {
      workspaces,
      sessions: {
        list: {
          subscribe(fn) {
            sessionListListeners.add(fn)
            return () => {
              sessionListListeners.delete(fn)
              unsubCount += 1
            }
          },
          getSnapshot: () => ({
            byId: {
              [VID_SESS_A]: { id: VID_SESS_A, cwd: '/remote/stale', retainedBy: { mainView: 1 } },
              [`zr~${SERVER_B}~sess-2`]: { id: `zr~${SERVER_B}~sess-2`, cwd: '/remote-b/app', retainedBy: { mainView: 1 } },
            },
          }),
        },
      },
      uiSession: {
        current: {
          subscribe(fn) {
            uiListeners.add(fn)
            return () => {
              uiListeners.delete(fn)
              unsubCount += 1
            }
          },
          value: { get key() { return currentSessionId } },
        },
      },
    },
    effectCleanups,
  })
  const statusStore = {
    getSnapshot: () => ({
      ready: true,
      view: {
        hasServersMap: true,
        servers: {
          [SERVER_A]: { state: 'online', serverName: 'Host A', capabilities: canManage ? ['workspace/manage'] : [] },
          [SERVER_B]: { state: 'online', serverName: 'Host B', capabilities: ['workspace/manage'] },
        },
      },
    }),
    subscribe: () => () => {},
  }
  const api = {
    workspaceCheckResources(_serverId, _workspaceId, resources, signal) {
      return new Promise((resolve) => {
        pending.push({ resources, signal, resolve })
      })
    },
  }

  try {
    installRemoteCheckResources(ctx, { probeRole: env.probeRole, statusStore, api, viaGateway: false })
    await flushMicrotasks()
    assert.equal(uiListeners.size, 1)
    assert.equal(sessionListListeners.size, 1)

    const pABA = model.checkResources({ resources: [{ kind: 'dir', path: '/remote/stale' }] })
    await flushMicrotasks()
    assert.equal(pending[0].signal.aborted, false)

    emitUiSession(`zr~${SERVER_B}~sess-2`)
    assert.equal(pending[0].signal.aborted, true)
    emitUiSession(VID_SESS_A)

    pending[0].resolve({ ok: true, unavailable: ['/remote/stale'] })
    const resABA = await pABA
    assert.deepEqual(resABA, { ok: false, error: { code: 'remote-check-aborted', message: '' } })
    assert.deepEqual([...model.unavailableDirectories], [])

    const pCapLoss = model.checkResources({ resources: [{ kind: 'dir', path: '/remote/stale' }] })
    await flushMicrotasks()
    canManage = false
    pending[1].resolve({ ok: true, unavailable: ['/remote/stale'] })
    const resCapLoss = await pCapLoss
    assert.deepEqual(resCapLoss, { ok: false, error: { code: 'remote-check-aborted', message: '' } })
    assert.deepEqual([...model.unavailableDirectories], [])
    canManage = true

    const pTwinSingle = model.checkResources({ resources: [{ kind: 'dir', path: '/remote/stale' }] })
    await flushMicrotasks()
    localItems = [{ workspaceId: 'local-twin', path: '/remote/stale', sessionIds: [] }]
    pending[2].resolve({ ok: true, unavailable: ['/remote/stale'] })
    const resTwinSingle = await pTwinSingle
    assert.deepEqual(resTwinSingle, { ok: false, error: { code: 'remote-check-aborted', message: '' } })
    assert.deepEqual([...model.unavailableDirectories], [])

    localItems = []
    const pMixedTwin = model.checkResources({
      resources: [
        { kind: 'dir', path: '/remote/stale' },
        { kind: 'dir', path: '/remote/still-only' },
      ],
    })
    await flushMicrotasks()
    localItems = [{ workspaceId: 'local-twin', path: '/remote/stale', sessionIds: [] }]
    pending[3].resolve({ ok: true, unavailable: ['/remote/stale', '/remote/still-only'] })
    const resMixedTwin = await pMixedTwin
    assert.deepEqual(resMixedTwin, { ok: false, error: { code: 'remote-check-aborted', message: '' } })
    assert.deepEqual([...model.unavailableDirectories], ['/remote/still-only'])

    model.unavailableDirectories.clear()
    localItems = []
    const pMixedStale = model.checkResources({
      resources: [
        { kind: 'dir', path: '/remote/stale' },
        { kind: 'dir', path: '/remote/still-only' },
      ],
    })
    const pNewerStill = model.checkResources({ resources: [{ kind: 'dir', path: '/remote/still-only' }] })
    await flushMicrotasks()
    pending[5].resolve({ ok: true, unavailable: [] })
    await pNewerStill
    localItems = [{ workspaceId: 'local-twin', path: '/remote/stale', sessionIds: [] }]
    pending[4].resolve({ ok: true, unavailable: ['/remote/stale', '/remote/still-only'] })
    await pMixedStale
    assert.deepEqual([...model.unavailableDirectories], [])

    for (const cleanup of effectCleanups.splice(0)) cleanup()
    assert.equal(uiListeners.size, 0)
    assert.equal(sessionListListeners.size, 0)
    assert.equal(unsubCount, 2)
  } finally {
    for (const cleanup of effectCleanups) cleanup()
    env.restore()
  }
})

test('R2-03: local session cwd and workingDirectory protect paths under broad remote roots and clean up on removal/delete', async () => {
  const localWsStream = createMockAsyncChannel()
  const localControlStream = createMockAsyncChannel()
  const localFollowStream = createMockAsyncChannel()
  const localEventsStream = createMockAsyncChannel()
  const remoteWsStream = createMockAsyncChannel()
  const dispatchCalls = []

  const relayClient = {
    state: 'online',
    handshakeInfo: { serverId: SERVER_A, serverName: 'Host A', hostPlatform: 'darwin' },
    compat: undefined,
    subscribe: () => () => {},
    openStream: (ns, method) => (ns === 'workspace' && method === 'follow' ? remoteWsStream : createMockAsyncChannel()),
    invoke: () => Promise.resolve({ items: [] }),
    postEventResult() { throw new Error('unexpected postEventResult') },
  }
  const pool = {
    entries: () => [{ entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient }],
    getByServerId: (sid) => (sid === SERVER_A ? { entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient } : undefined),
    resolve: () => undefined,
  }

  let nextSessionList = {
    ok: true,
    value: {
      items: [{ sessionId: 'local-s1', cwd: '/Users/me/code/src' }],
    },
  }
  let nextProjections = { ok: true, value: { kind: 'sequenced', asOfSeq: 1, values: { workingDirectory: '/Users/me/proj-wt' } } }
  const rawGateway = {
    wireStream: { open: (...args) => rawGateway.openWireStream(...args) },
    openWireStream(endpoint) {
      if (endpoint === 'workspace/follow') return Promise.resolve(localWsStream)
      if (endpoint === 'session/control') return Promise.resolve(localControlStream)
      if (endpoint === 'session/follow') return Promise.resolve(localFollowStream)
      if (endpoint === '$events') return Promise.resolve(localEventsStream)
      return Promise.resolve(createMockAsyncChannel())
    },
    dispatchRpc(endpoint, payload) {
      dispatchCalls.push({ endpoint, payload })
      if (endpoint === 'session/list') return Promise.resolve(nextSessionList)
      if (endpoint === 'session/create') {
        return Promise.resolve({ ok: true, value: { sessionId: 'local-created' } })
      }
      if (endpoint === 'session/projections') {
        return Promise.resolve(nextProjections)
      }
      if (endpoint === 'session/delete') {
        return Promise.resolve({ ok: true, value: {} })
      }
      return Promise.resolve({ ok: true, value: { local: true, endpoint } })
    },
  }
  const handle = installIntercept({
    raw: rawGateway,
    pool,
    localPlatform: 'darwin',
    getCurrentSession: () => ({ kind: 'open', sessionId: VID_SESS_A }),
    historyCache: false,
    prewarm: false,
  })
  const abort = new AbortController()
  const mergedWs = await rawGateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, abort.signal, undefined)
  const mergedCtrl = await rawGateway.openWireStream('session/control', { args: {} }, undefined, undefined, abort.signal, undefined)
  const mergedEvents = await rawGateway.openWireStream('$events', { args: {} }, undefined, undefined, abort.signal, undefined)
  const follow = await rawGateway.openWireStream(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: 'local-s1' } } } },
    undefined,
    undefined,
    abort.signal,
    undefined,
  )
  const drainWs = (async () => { for await (const _f of mergedWs) {} })()
  const drainCtrl = (async () => { for await (const _f of mergedCtrl) {} })()
  const drainEvents = (async () => { for await (const _f of mergedEvents) {} })()
  const followFrames = []
  const drainFollow = (async () => { for await (const f of follow) followFrames.push(f) })()

  try {
    remoteWsStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'r-home', path: '/Users/me', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    localWsStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'l-src', path: '/Users/me/code/src', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    localEventsStream.push({ type: 'ready', clientId: 'local-c1' })
    await flushMicrotasks(12)

    await rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
    localWsStream.push({ type: 'remove', workspaceId: 'l-src' })
    localWsStream.push({ type: 'upsert', workspace: { workspaceId: 'l-other', path: '/Users/me/other' } })
    await flushMicrotasks(12)

    assert.equal(handle.isDisjointRemotePath('/Users/me/code/src'), false)
    const openSrc = await rawGateway.dispatchRpc('desktopFiles/open', {
      args: { path: '/Users/me/code/src/index.ts', action: 'open' },
    })
    assert.deepEqual(openSrc, { ok: true, value: { local: true, endpoint: 'desktopFiles/open' } })

    const worktreePath = '/Users/me/code/.agents/worktrees/fix'
    assert.equal(handle.isDisjointRemotePath(worktreePath), true)
    const deltaFrame = {
      type: 'projection',
      sessionId: 'local-s1',
      seq: 2,
      changes: [{ key: 'workingDirectory', val: worktreePath }],
    }
    localFollowStream.push(deltaFrame)
    await flushMicrotasks(12)
    assert.equal(followFrames.length, 1)
    assert.deepEqual(followFrames[0], deltaFrame)
    assert.equal(handle.isDisjointRemotePath(worktreePath), false)
    const openWt = await rawGateway.dispatchRpc('desktopFiles/open', {
      args: { path: `${worktreePath}/file.ts`, action: 'open' },
    })
    assert.deepEqual(openWt, { ok: true, value: { local: true, endpoint: 'desktopFiles/open' } })

    await rawGateway.dispatchRpc('session/create', { args: { request: {} } })
    localEventsStream.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: 'local-created', cwd: '/Users/me/created-dir' }],
    })
    await flushMicrotasks(12)
    await rawGateway.dispatchRpc('session/projections', { args: { request: { sessionId: 'local-created' } } })
    assert.equal(handle.isDisjointRemotePath('/Users/me/created-dir'), false)
    assert.equal(handle.isDisjointRemotePath('/Users/me/proj-wt'), false)

    nextSessionList = {
      ok: true,
      value: { items: [{ sessionId: 'local-page-only', cwd: '/Users/me/paged' }] },
    }
    await rawGateway.dispatchRpc('session/list', { args: { _request: { cursor: 'page-2' } } })
    assert.equal(handle.isDisjointRemotePath('/Users/me/code/src'), false)
    assert.equal(handle.isDisjointRemotePath('/Users/me/paged'), false)

    await rawGateway.dispatchRpc('session/delete', { args: { request: { sessionId: 'local-created' } } })
    assert.equal(handle.isDisjointRemotePath('/Users/me/created-dir'), true)
    assert.equal(handle.isDisjointRemotePath('/Users/me/proj-wt'), true)

    localEventsStream.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{
        sessionId: 'local-ev',
        cwd: '/Users/me/ev-dir',
        projections: { kind: 'sequenced', asOfSeq: 1, values: { workingDirectory: '/Users/me/ev-wt' } },
      }],
    })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath('/Users/me/ev-dir'), false)
    assert.equal(handle.isDisjointRemotePath('/Users/me/ev-wt'), false)

    localEventsStream.push({ type: 'emit', event: 'api-session/removed', args: ['local-ev'] })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath('/Users/me/ev-dir'), true)
    assert.equal(handle.isDisjointRemotePath('/Users/me/ev-wt'), true)

    nextProjections = { ok: true, value: null }
    await rawGateway.dispatchRpc('session/projections', { args: { request: { sessionId: 'local-s1' } } })
    assert.equal(handle.isDisjointRemotePath(worktreePath), false)

    nextSessionList = { ok: true, value: { items: [] } }
    await rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
    assert.equal(handle.isDisjointRemotePath('/Users/me/code/src'), true)
    assert.equal(handle.isDisjointRemotePath(worktreePath), true)
    assert.equal(handle.isDisjointRemotePath('/Users/me/paged'), true)
  } finally {
    abort.abort()
    localWsStream.end()
    localControlStream.end()
    localFollowStream.end()
    localEventsStream.end()
    remoteWsStream.end()
    await Promise.all([drainWs, drainCtrl, drainEvents, drainFollow])
    handle.uninstall()
  }
})

test('R3-01: real $events api-session/added and removed track local sessions (single relay & pool) and never trust remote emits', async () => {
  for (const mode of ['pool', 'single']) {
    const localWsStream = createMockAsyncChannel()
    const localEventsStream = createMockAsyncChannel()
    const remoteWsStream = createMockAsyncChannel()
    const remoteEventsStream = createMockAsyncChannel()

    const relayClient = {
      state: 'online',
      handshakeInfo: { serverId: SERVER_A, serverName: 'Host A', hostPlatform: 'darwin' },
      compat: undefined,
      subscribe: () => () => {},
      openStream: (ns, method) => {
        if (ns === 'workspace' && method === 'follow') return remoteWsStream
        if (ns === '$zr' && method === 'events') return remoteEventsStream
        return createMockAsyncChannel()
      },
      invoke: (_ns, method) => {
        if (method === 'list') {
          return Promise.resolve({
            items: [{
              sessionId: 'r-sess-1',
              cwd: '/Users/me/remote-secret',
              projections: { kind: 'sequenced', asOfSeq: 1, values: { workingDirectory: '/Users/me/remote-wt' } },
            }],
          })
        }
        return Promise.resolve({ items: [] })
      },
      postEventResult() { throw new Error('unexpected postEventResult') },
    }
    const pool = {
      entries: () => [{ entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient }],
      getByServerId: (sid) => (sid === SERVER_A ? { entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient } : undefined),
      resolve: () => undefined,
    }
    const rawGateway = {
      wireStream: { open: (...args) => rawGateway.openWireStream(...args) },
      openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return Promise.resolve(localWsStream)
        if (endpoint === '$events') return Promise.resolve(localEventsStream)
        return Promise.resolve(createMockAsyncChannel())
      },
      dispatchRpc(endpoint) {
        return Promise.resolve({ ok: true, value: { local: true, endpoint } })
      },
    }
    const handle = installIntercept({
      raw: rawGateway,
      ...(mode === 'pool' ? { pool } : { relay: relayClient, getServerId: () => SERVER_A }),
      localPlatform: 'darwin',
      getCurrentSession: () => ({ kind: 'open', sessionId: VID_SESS_A }),
      historyCache: false,
      prewarm: false,
    })
    const abort = new AbortController()
    const mergedWs = await rawGateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, abort.signal, undefined)
    const mergedEvents = await rawGateway.openWireStream('$events', { args: {} }, undefined, undefined, abort.signal, undefined)
    const drainWs = (async () => { for await (const _f of mergedWs) {} })()
    const seenEvents = []
    const drainEvents = (async () => { for await (const f of mergedEvents) seenEvents.push(f) })()

    try {
      remoteWsStream.push({
        type: 'baseline',
        value: { items: [{ workspaceId: 'r-home', path: '/Users/me', sessionIds: ['r-sess-1'] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
      })
      localWsStream.push({
        type: 'baseline',
        value: { items: [{ workspaceId: 'l-other', path: '/Users/me/other', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
      })
      localEventsStream.push({ type: 'ready', clientId: 'local-c1' })
      await flushMicrotasks(16)

      // Remote rewritten api-session/added (from summarySync or direct $zr/events emit) must NEVER enter local roots.
      remoteEventsStream.push({
        type: 'emit',
        event: 'api-session/added',
        args: [{ sessionId: 'r-sess-2', cwd: '/Users/me/remote-emit' }],
      })
      localEventsStream.push({
        type: 'emit',
        event: 'api-session/added',
        args: [{ sessionId: `zr~${SERVER_A}~decoy`, cwd: '/Users/me/virtual-decoy' }],
      })
      await flushMicrotasks(16)
      assert.equal(handle.isDisjointRemotePath('/Users/me/remote-secret'), true, `${mode}: remote summarySync cwd`)
      assert.equal(handle.isDisjointRemotePath('/Users/me/remote-wt'), true, `${mode}: remote summarySync wd`)
      assert.equal(handle.isDisjointRemotePath('/Users/me/remote-emit'), true, `${mode}: remote emit cwd`)
      assert.equal(handle.isDisjointRemotePath('/Users/me/virtual-decoy'), true, `${mode}: virtual id on local $events`)

      // Real local api-session/added registers cwd & sequenced workingDirectory immediately.
      localEventsStream.push({
        type: 'emit',
        event: 'api-session/added',
        args: [{
          sessionId: 'local-added-1',
          cwd: '/Users/me/local-added',
          projections: { kind: 'sequenced', asOfSeq: 2, values: { workingDirectory: '/Users/me/local-added-wt' } },
        }],
      })
      await flushMicrotasks(12)
      assert.equal(handle.isDisjointRemotePath('/Users/me/local-added'), false, `${mode}: added cwd allowed`)
      assert.equal(handle.isDisjointRemotePath('/Users/me/local-added-wt'), false, `${mode}: added wd allowed`)
      const allowedOpen = await rawGateway.dispatchRpc('desktopFiles/open', {
        args: { path: '/Users/me/local-added/main.ts', action: 'open' },
      })
      assert.deepEqual(allowedOpen, { ok: true, value: { local: true, endpoint: 'desktopFiles/open' } })

      // Real local api-session/removed cleans it up immediately.
      localEventsStream.push({ type: 'emit', event: 'api-session/removed', args: ['local-added-1'] })
      await flushMicrotasks(12)
      assert.equal(handle.isDisjointRemotePath('/Users/me/local-added'), true, `${mode}: removed cwd blocked`)
      assert.equal(handle.isDisjointRemotePath('/Users/me/local-added-wt'), true, `${mode}: removed wd blocked`)
      const blockedOpen = await rawGateway.dispatchRpc('desktopFiles/open', {
        args: { path: '/Users/me/local-added/main.ts', action: 'open' },
      })
      assert.equal(blockedOpen.ok, false)
      assert.equal(blockedOpen.error.code, 'remote-unsupported')
    } finally {
      abort.abort()
      localWsStream.end()
      localEventsStream.end()
      remoteWsStream.end()
      remoteEventsStream.end()
      await Promise.all([drainWs, drainEvents])
      handle.uninstall()
    }
  }
})

test('R3-02: ProjectionValueStore sequenced/cached merge rules prevent stale snapshots and cached rows from overwriting newer workingDirectory', async () => {
  const localWsStream = createMockAsyncChannel()
  const localControlStream = createMockAsyncChannel()
  const localFollowStream = createMockAsyncChannel()
  const remoteWsStream = createMockAsyncChannel()

  const relayClient = {
    state: 'online',
    handshakeInfo: { serverId: SERVER_A, serverName: 'Host A', hostPlatform: 'darwin' },
    compat: undefined,
    subscribe: () => () => {},
    openStream: (ns, method) => (ns === 'workspace' && method === 'follow' ? remoteWsStream : createMockAsyncChannel()),
    invoke: () => Promise.resolve({ items: [] }),
    postEventResult() { throw new Error('unexpected postEventResult') },
  }
  const pool = {
    entries: () => [{ entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient }],
    getByServerId: (sid) => (sid === SERVER_A ? { entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient } : undefined),
    resolve: () => undefined,
  }
  let nextSessionList = { ok: true, value: { items: [] } }
  let nextProjections = { ok: true, value: null }
  const rawGateway = {
    wireStream: { open: (...args) => rawGateway.openWireStream(...args) },
    openWireStream(endpoint) {
      if (endpoint === 'workspace/follow') return Promise.resolve(localWsStream)
      if (endpoint === 'session/control') return Promise.resolve(localControlStream)
      if (endpoint === 'session/follow') return Promise.resolve(localFollowStream)
      return Promise.resolve(createMockAsyncChannel())
    },
    dispatchRpc(endpoint) {
      if (endpoint === 'session/list') return Promise.resolve(nextSessionList)
      if (endpoint === 'session/projections') return Promise.resolve(nextProjections)
      return Promise.resolve({ ok: true, value: { local: true, endpoint } })
    },
  }
  const handle = installIntercept({
    raw: rawGateway,
    pool,
    localPlatform: 'darwin',
    getCurrentSession: () => ({ kind: 'open', sessionId: VID_SESS_A }),
    historyCache: false,
    prewarm: false,
  })
  const abort = new AbortController()
  const mergedWs = await rawGateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, abort.signal, undefined)
  const mergedCtrl = await rawGateway.openWireStream('session/control', { args: {} }, undefined, undefined, abort.signal, undefined)
  const follow = await rawGateway.openWireStream(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: 's1' } } } },
    undefined,
    undefined,
    abort.signal,
    undefined,
  )
  const drainWs = (async () => { for await (const _f of mergedWs) {} })()
  const drainCtrl = (async () => { for await (const _f of mergedCtrl) {} })()
  const drainFollow = (async () => { for await (const _f of follow) {} })()

  const wt1 = '/Users/me/wt1'
  const wt2 = '/Users/me/wt2'
  const wt3 = '/Users/me/wt3'
  const wtCached = '/Users/me/wt-cached'

  try {
    remoteWsStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'r-home', path: '/Users/me', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    localWsStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'l-other', path: '/Users/me/other', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    await flushMicrotasks(12)

    // 1. session/control projection seq: 4 (wt2) followed by stale session/follow snapshot asOfSeq: 3 (wt1) -> stays wt2.
    localControlStream.push({
      type: 'projection',
      sessionId: 's1',
      seq: 4,
      changes: [{ key: 'workingDirectory', val: wt2 }],
    })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath(wt2), false)

    localFollowStream.push({
      type: 'snapshot',
      header: { id: 's1', cwd: '/Users/me/proj' },
      projections: { asOfSeq: 3, values: { workingDirectory: wt1 } },
    })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath(wt2), false)
    assert.equal(handle.isDisjointRemotePath(wt1), true)
    assert.deepEqual(
      await rawGateway.dispatchRpc('desktopFiles/open', { args: { path: `${wt2}/file.txt`, action: 'open' } }),
      { ok: true, value: { local: true, endpoint: 'desktopFiles/open' } },
    )
    const blockedWt1 = await rawGateway.dispatchRpc('desktopFiles/open', { args: { path: `${wt1}/file.txt`, action: 'open' } })
    assert.equal(blockedWt1.ok, false)
    assert.equal(blockedWt1.error.code, 'remote-unsupported')

    // 2. session/control projection seq: 5 (wt3) followed by stale session/list sequenced asOfSeq: 4 (wt2) -> stays wt3.
    localControlStream.push({
      type: 'projection',
      sessionId: 's1',
      seq: 5,
      changes: [{ key: 'workingDirectory', val: wt3 }],
    })
    await flushMicrotasks(12)
    nextSessionList = {
      ok: true,
      value: {
        items: [{
          sessionId: 's1',
          cwd: '/Users/me/proj',
          projections: { kind: 'sequenced', asOfSeq: 4, values: { workingDirectory: wt2 } },
        }],
      },
    }
    await rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
    assert.equal(handle.isDisjointRemotePath(wt3), false)
    assert.equal(handle.isDisjointRemotePath(wt2), true)

    // 3. cached (session/list kind: 'cached' and session/projections kind: 'migration-required') never overwrite sequenced seq: 5.
    nextSessionList = {
      ok: true,
      value: {
        items: [{
          sessionId: 's1',
          projections: { kind: 'cached', values: { workingDirectory: wtCached } },
        }],
      },
    }
    await rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
    assert.equal(handle.isDisjointRemotePath(wt3), false)
    assert.equal(handle.isDisjointRemotePath(wtCached), true)

    nextProjections = {
      ok: true,
      value: { kind: 'migration-required', values: { workingDirectory: wtCached } },
    }
    await rawGateway.dispatchRpc('session/projections', { args: { request: { sessionId: 's1' } } })
    assert.equal(handle.isDisjointRemotePath(wt3), false)
    assert.equal(handle.isDisjointRemotePath(wtCached), true)

    // 4. Older baseline asOfSeq: 4 omitting workingDirectory does NOT clear seq: 5.
    localControlStream.push({
      type: 'baseline',
      value: { projections: { s1: { asOfSeq: 4, values: { title: 'older' } } } },
    })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath(wt3), false)

    // 5. Baseline only seeds listed sessions (s2 keeps its sequenced entry).
    localControlStream.push({
      type: 'projection',
      sessionId: 's2',
      seq: 2,
      changes: [{ key: 'workingDirectory', val: '/Users/me/s2-wt' }],
    })
    await flushMicrotasks(12)
    localControlStream.push({
      type: 'baseline',
      value: { projections: { s1: { asOfSeq: 6, values: { title: 'cleared' } } } },
    })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath(wt3), true, 'baseline asOfSeq 6 clears seq 5')
    assert.equal(handle.isDisjointRemotePath('/Users/me/s2-wt'), false, 'baseline leaves absent s2 intact')

    // 6. Cleared at asOfSeq: 6 cannot be resurrected by stale asOfSeq: 4 or cached.
    localControlStream.push({
      type: 'baseline',
      value: { projections: { s1: { asOfSeq: 4, values: { workingDirectory: wt1 } } } },
    })
    await flushMicrotasks(12)
    nextProjections = {
      ok: true,
      value: { kind: 'migration-required', values: { workingDirectory: wtCached } },
    }
    await rawGateway.dispatchRpc('session/projections', { args: { request: { sessionId: 's1' } } })
    assert.equal(handle.isDisjointRemotePath(wt1), true)
    assert.equal(handle.isDisjointRemotePath(wtCached), true)

    // 7. Cached-only entry IS cleared by session/projections returning null.
    nextSessionList = {
      ok: true,
      value: {
        items: [{
          sessionId: 's-cached',
          projections: { kind: 'cached', values: { workingDirectory: wtCached } },
        }],
      },
    }
    await rawGateway.dispatchRpc('session/list', { args: { _request: { cursor: 'partial' } } })
    assert.equal(handle.isDisjointRemotePath(wtCached), false)
    nextProjections = { ok: true, value: null }
    await rawGateway.dispatchRpc('session/projections', { args: { request: { sessionId: 's-cached' } } })
    assert.equal(handle.isDisjointRemotePath(wtCached), true)
  } finally {
    abort.abort()
    localWsStream.end()
    localControlStream.end()
    localFollowStream.end()
    remoteWsStream.end()
    await Promise.all([drainWs, drainCtrl, drainFollow])
    handle.uninstall()
  }
})

test('R3-03: client Evil-Twin detection merges non-virtual local session cwd, projectionValues.workingDirectory, and projectionsBySession', async () => {
  const env = createFakeClientEnv({ initialRole: 'client' })
  const effectCleanups = []
  let localCalls = 0
  const remoteCalls = []
  let currentSessionId = VID_SESS_A
  let sessionSnapshot = {
    byId: {
      [VID_SESS_A]: { id: VID_SESS_A, cwd: '/remote/stale', retainedBy: { mainView: 1 } },
      'local-s1': {
        id: 'local-s1',
        cwd: '/remote/stale',
        projectionValues: { workingDirectory: '/remote/wt' },
      },
    },
    projectionsBySession: {
      'local-orphan': { values: { workingDirectory: '/remote/proj-wt' } },
      [VID_SESS_A]: { values: { workingDirectory: '/remote/only' } },
    },
  }
  let resolveInFlight
  const model = new FakeClientWorkspaceModel(
    {
      async checkResources(input) {
        localCalls += 1
        return { ok: true, value: { unavailable: input.resources.map((r) => ({ kind: 'dir', path: r.path })) } }
      },
    },
    ['/remote/stale', '/remote/wt', '/remote/proj-wt'],
    [['/remote/stale', 1], ['/remote/wt', 1], ['/remote/proj-wt', 1]],
  )
  const workspaces = {
    model,
    list: {
      getSnapshot: () => ({
        items: [
          { workspaceId: 'local-ws', path: '/different/current', sessionIds: ['local-s1'] },
          { workspaceId: VID_WS_A, path: '/remote/stale', defaultEnvironmentId: VID_ENV_A, sessionIds: [VID_SESS_A] },
        ],
      }),
    },
    environments: {
      getSnapshot: () => [
        {
          environmentId: VID_ENV_A,
          resources: [
            { kind: 'dir', path: '/remote/stale' },
            { kind: 'dir', path: '/remote/wt' },
            { kind: 'dir', path: '/remote/proj-wt' },
            { kind: 'dir', path: '/remote/only' },
          ],
        },
      ],
    },
    checkResources: (resources) => model.checkResources({ resources }).then((r) => r.ok),
  }
  const ctx = createFakeClientContext({
    services: {
      workspaces,
      sessions: { list: { getSnapshot: () => sessionSnapshot } },
      uiSession: { current: { value: { get key() { return currentSessionId } } } },
    },
    effectCleanups,
  })
  const statusStore = {
    getSnapshot: () => ({
      ready: true,
      view: {
        hasServersMap: true,
        servers: { [SERVER_A]: { state: 'online', serverName: 'Host A', capabilities: ['workspace/manage'] } },
      },
    }),
    subscribe: () => () => {},
  }
  const api = {
    workspaceCheckResources(serverId, workspaceId, resources) {
      remoteCalls.push({ serverId, workspaceId, resources })
      if (resolveInFlight !== undefined) {
        return new Promise((resolve) => {
          const done = resolveInFlight
          resolveInFlight = undefined
          done(() => resolve({ ok: true, unavailable: [] }))
        })
      }
      return Promise.resolve({ ok: true, unavailable: [] })
    },
  }

  try {
    installRemoteCheckResources(ctx, { probeRole: env.probeRole, statusStore, api, viaGateway: false })
    await flushMicrotasks()

    // Stale local session cwd, projectionValues.workingDirectory, and projectionsBySession (without byId row) are all protected.
    await workspaces.checkResources([
      { kind: 'dir', path: '/remote/stale' },
      { kind: 'dir', path: '/remote/wt' },
      { kind: 'dir', path: '/remote/proj-wt' },
    ])
    assert.equal(localCalls, 0)
    assert.equal(remoteCalls.length, 0)
    assert.deepEqual([...model.unavailableDirectories].sort(), ['/remote/proj-wt', '/remote/stale', '/remote/wt'])
    assert.equal(model.directoryCheckedBy.get('/remote/stale'), 1)
    assert.equal(model.directoryCheckedBy.get('/remote/wt'), 1)
    assert.equal(model.directoryCheckedBy.get('/remote/proj-wt'), 1)

    // Remote virtual session's own projectionsBySession path is NOT treated as a local path.
    await workspaces.checkResources([{ kind: 'dir', path: '/remote/only' }])
    assert.equal(remoteCalls.length, 1)
    assert.deepEqual(remoteCalls[0].resources, [{ kind: 'dir', path: '/remote/only' }])

    // Mid-flight: local session adds cwd '/remote/stale' during an in-flight remote check -> executeRemoteCheck drops it.
    sessionSnapshot = {
      byId: { [VID_SESS_A]: { id: VID_SESS_A, cwd: '/remote/stale', retainedBy: { mainView: 1 } } },
    }
    remoteCalls.length = 0
    let releaseRemote
    resolveInFlight = (fn) => { releaseRemote = fn }
    const pending = model.checkResources({ resources: [{ kind: 'dir', path: '/remote/stale' }] })
    await flushMicrotasks()
    assert.equal(remoteCalls.length, 1)
    sessionSnapshot = {
      byId: {
        [VID_SESS_A]: { id: VID_SESS_A, cwd: '/remote/stale', retainedBy: { mainView: 1 } },
        'local-late': { id: 'local-late', cwd: '/remote/stale' },
      },
    }
    releaseRemote()
    const midRes = await pending
    assert.equal(midRes.ok, false)
    assert.equal(midRes.error.code, 'remote-check-aborted')
    assert.equal(model.unavailableDirectories.has('/remote/stale'), true)
    assert.equal(model.directoryCheckedBy.get('/remote/stale'), 1)
  } finally {
    for (const cleanup of effectCleanups) cleanup()
    env.restore()
  }
})

test('R2-04: canonicalizeSavedPath preserves trailing spaces on POSIX linux filenames', async () => {
  const localStream = createMockAsyncChannel()
  const remoteStream = createMockAsyncChannel()
  const dispatchCalls = []
  const relayClient = {
    state: 'online',
    handshakeInfo: { serverId: SERVER_A, serverName: 'Host A', hostPlatform: 'linux' },
    compat: undefined,
    subscribe: () => () => {},
    openStream: () => remoteStream,
    invoke() { throw new Error('unexpected invoke') },
    postEventResult() { throw new Error('unexpected postEventResult') },
  }
  const pool = {
    entries: () => [{ entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient }],
    getByServerId: (sid) => (sid === SERVER_A ? { entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient } : undefined),
    resolve: () => undefined,
  }
  const rawGateway = {
    wireStream: { open: (...args) => rawGateway.openWireStream(...args) },
    openWireStream: (endpoint) => Promise.resolve(endpoint === 'workspace/follow' ? localStream : createMockAsyncChannel()),
    dispatchRpc: (endpoint, payload) => {
      dispatchCalls.push({ endpoint, payload })
      return Promise.resolve({ ok: true, value: { local: true } })
    },
  }
  const handle = installIntercept({
    raw: rawGateway,
    pool,
    localPlatform: 'linux',
    getCurrentSession: () => ({ kind: 'open', sessionId: VID_SESS_A }),
    historyCache: false,
    prewarm: false,
  })
  const abort = new AbortController()
  const merged = await rawGateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, abort.signal, undefined)
  const drain = (async () => { for await (const _f of merged) {} })()

  try {
    remoteStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'r-home', path: '/Users/me', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    localStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'l-code', path: '/Users/me/code', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    await flushMicrotasks(12)

    handle.noteLocalSavedPath('/Users/me/Downloads/report.pdf')
    assert.equal(handle.isDisjointRemotePath('/Users/me/Downloads/report.pdf'), false)
    assert.equal(handle.isDisjointRemotePath('/Users/me/Downloads/report.pdf '), true)

    const trailingOpen = await rawGateway.dispatchRpc('desktopFiles/open', {
      args: { path: '/Users/me/Downloads/report.pdf ', action: 'reveal' },
    })
    assert.equal(trailingOpen.ok, false)
    assert.equal(trailingOpen.error.code, 'remote-unsupported')
    assert.equal(dispatchCalls.length, 0)
  } finally {
    abort.abort()
    localStream.end()
    remoteStream.end()
    await drain
    handle.uninstall()
  }

  const noted = []
  const handler = createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({}),
    onLocalSavedPath: (p) => noted.push(p),
  })
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    const res = await fetch(`${origin}/_dsh/zen-remote/client/local-saved-path`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/Users/me/Downloads/report.pdf ' }),
    })
    assert.equal(res.status, 200)
    assert.deepEqual(noted, ['/Users/me/Downloads/report.pdf '])
  } finally {
    await closeServerGracefully(server)
  }
})

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('R4-01: in-flight full session/list does not resurrect removed sessions, prune newer added sessions, or overwrite newer concurrent list', async () => {
  for (const mode of ['pool', 'single']) {
    const localWsStream = createMockAsyncChannel()
    const localEventsStream = createMockAsyncChannel()
    const remoteWsStream = createMockAsyncChannel()

    const relayClient = {
      state: 'online',
      handshakeInfo: { serverId: SERVER_A, serverName: 'Host A', hostPlatform: 'darwin' },
      compat: undefined,
      subscribe: () => () => {},
      openStream: (ns, method) => (ns === 'workspace' && method === 'follow' ? remoteWsStream : createMockAsyncChannel()),
      invoke: () => Promise.resolve({ items: [] }),
      postEventResult() { throw new Error('unexpected postEventResult') },
    }
    const pool = {
      entries: () => [{ entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient }],
      getByServerId: (sid) => (sid === SERVER_A ? { entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient } : undefined),
      resolve: () => undefined,
    }
    const pendingLists = []
    const rawGateway = {
      wireStream: { open: (...args) => rawGateway.openWireStream(...args) },
      openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return Promise.resolve(localWsStream)
        if (endpoint === '$events') return Promise.resolve(localEventsStream)
        return Promise.resolve(createMockAsyncChannel())
      },
      dispatchRpc(endpoint) {
        if (endpoint === 'session/list') {
          const deferred = createDeferred()
          pendingLists.push(deferred)
          return deferred.promise
        }
        return Promise.resolve({ ok: true, value: { local: true, endpoint } })
      },
    }
    const handle = installIntercept({
      raw: rawGateway,
      ...(mode === 'pool' ? { pool } : { relay: relayClient, getServerId: () => SERVER_A }),
      localPlatform: 'darwin',
      getCurrentSession: () => ({ kind: 'open', sessionId: VID_SESS_A }),
      historyCache: false,
      prewarm: false,
    })
    const abort = new AbortController()
    const mergedWs = await rawGateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, abort.signal, undefined)
    const mergedEvents = await rawGateway.openWireStream('$events', { args: {} }, undefined, undefined, abort.signal, undefined)
    const drainWs = (async () => { for await (const _f of mergedWs) {} })()
    const drainEvents = (async () => { for await (const _f of mergedEvents) {} })()

    try {
      remoteWsStream.push({
        type: 'baseline',
        value: { items: [{ workspaceId: 'r-home', path: '/Users/me', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
      })
      localWsStream.push({
        type: 'baseline',
        value: { items: [{ workspaceId: 'l-other', path: '/Users/me/other', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
      })
      localEventsStream.push({ type: 'ready', clientId: 'local-c1' })
      await flushMicrotasks(12)

      // Seed `old` with cwd and workingDirectory.
      localEventsStream.push({
        type: 'emit',
        event: 'api-session/added',
        args: [{
          sessionId: 'old',
          cwd: '/Users/me/old',
          projections: { kind: 'sequenced', asOfSeq: 1, values: { workingDirectory: '/Users/me/old-wt' } },
        }],
      })
      await flushMicrotasks(12)
      assert.equal(handle.isDisjointRemotePath('/Users/me/old'), false, `${mode}: old seeded`)
      assert.equal(handle.isDisjointRemotePath('/Users/me/old-wt'), false, `${mode}: old-wt seeded`)

      // Start full session/list before mutations happen.
      const staleListCall = rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
      assert.equal(pendingLists.length, 1)

      // While session/list is in-flight, add `new` and remove `old`.
      localEventsStream.push({
        type: 'emit',
        event: 'api-session/added',
        args: [{ sessionId: 'new', cwd: '/Users/me/new' }],
      })
      localEventsStream.push({
        type: 'emit',
        event: 'api-session/removed',
        args: ['old'],
      })
      await flushMicrotasks(12)

      // Stale session/list returns `[old]`.
      pendingLists[0].resolve({
        ok: true,
        value: {
          items: [{
            sessionId: 'old',
            cwd: '/Users/me/old',
            projections: { kind: 'sequenced', asOfSeq: 2, values: { workingDirectory: '/Users/me/old-wt' } },
          }],
        },
      })
      await staleListCall

      assert.equal(handle.isDisjointRemotePath('/Users/me/new'), false, `${mode}: new stays tracked`)
      assert.equal(handle.isDisjointRemotePath('/Users/me/old'), true, `${mode}: old stays removed`)
      assert.equal(handle.isDisjointRemotePath('/Users/me/old-wt'), true, `${mode}: old-wt stays removed`)
      assert.deepEqual(
        await rawGateway.dispatchRpc('desktopFiles/open', { args: { path: '/Users/me/new/file', action: 'open' } }),
        { ok: true, value: { local: true, endpoint: 'desktopFiles/open' } },
      )
      const blockedOld = await rawGateway.dispatchRpc('desktopFiles/open', { args: { path: '/Users/me/old/file', action: 'open' } })
      assert.equal(blockedOld.ok, false)
      assert.equal(blockedOld.error.code, 'remote-unsupported')
      const blockedOldWt = await rawGateway.dispatchRpc('desktopFiles/open', { args: { path: '/Users/me/old-wt/file', action: 'open' } })
      assert.equal(blockedOldWt.ok, false)
      assert.equal(blockedOldWt.error.code, 'remote-unsupported')

      // Two overlapping full session/list calls returning out-of-order (list2 before list1).
      const list1Call = rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
      const list2Call = rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
      assert.equal(pendingLists.length, 3)

      pendingLists[2].resolve({
        ok: true,
        value: { items: [{ sessionId: 's2', cwd: '/Users/me/s2' }] },
      })
      await list2Call
      assert.equal(handle.isDisjointRemotePath('/Users/me/s2'), false, `${mode}: list2 applied`)
      assert.equal(handle.isDisjointRemotePath('/Users/me/new'), true, `${mode}: list2 pruned previous`)

      pendingLists[1].resolve({
        ok: true,
        value: { items: [{ sessionId: 's1', cwd: '/Users/me/s1' }] },
      })
      await list1Call
      assert.equal(handle.isDisjointRemotePath('/Users/me/s2'), false, `${mode}: list1 did not overwrite list2`)
      assert.equal(handle.isDisjointRemotePath('/Users/me/s1'), true, `${mode}: list1 did not resurrect s1`)
    } finally {
      abort.abort()
      localWsStream.end()
      localEventsStream.end()
      remoteWsStream.end()
      await Promise.all([drainWs, drainEvents])
      handle.uninstall()
    }
  }
})

test('R4-02: stale session/projections and session/follow frames cannot resurrect removed paths or clear newer cached workingDirectory', async () => {
  const localWsStream = createMockAsyncChannel()
  const localEventsStream = createMockAsyncChannel()
  const localFollowStream = createMockAsyncChannel()
  const remoteWsStream = createMockAsyncChannel()

  const relayClient = {
    state: 'online',
    handshakeInfo: { serverId: SERVER_A, serverName: 'Host A', hostPlatform: 'darwin' },
    compat: undefined,
    subscribe: () => () => {},
    openStream: (ns, method) => (ns === 'workspace' && method === 'follow' ? remoteWsStream : createMockAsyncChannel()),
    invoke: () => Promise.resolve({ items: [] }),
    postEventResult() { throw new Error('unexpected postEventResult') },
  }
  const pool = {
    entries: () => [{ entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient }],
    getByServerId: (sid) => (sid === SERVER_A ? { entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient } : undefined),
    resolve: () => undefined,
  }
  const pendingProj = []
  let nextSessionList = { ok: true, value: { items: [] } }
  const rawGateway = {
    wireStream: { open: (...args) => rawGateway.openWireStream(...args) },
    openWireStream(endpoint) {
      if (endpoint === 'workspace/follow') return Promise.resolve(localWsStream)
      if (endpoint === '$events') return Promise.resolve(localEventsStream)
      if (endpoint === 'session/follow') return Promise.resolve(localFollowStream)
      return Promise.resolve(createMockAsyncChannel())
    },
    dispatchRpc(endpoint) {
      if (endpoint === 'session/projections') {
        const deferred = createDeferred()
        pendingProj.push(deferred)
        return deferred.promise
      }
      if (endpoint === 'session/list') return Promise.resolve(nextSessionList)
      if (endpoint === 'session/delete') return Promise.resolve({ ok: true, value: {} })
      return Promise.resolve({ ok: true, value: { local: true, endpoint } })
    },
  }
  const handle = installIntercept({
    raw: rawGateway,
    pool,
    localPlatform: 'darwin',
    getCurrentSession: () => ({ kind: 'open', sessionId: VID_SESS_A }),
    historyCache: false,
    prewarm: false,
  })
  const abort = new AbortController()
  const mergedWs = await rawGateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, abort.signal, undefined)
  const mergedEvents = await rawGateway.openWireStream('$events', { args: {} }, undefined, undefined, abort.signal, undefined)
  const drainWs = (async () => { for await (const _f of mergedWs) {} })()
  const drainEvents = (async () => { for await (const _f of mergedEvents) {} })()
  const followFrames = []
  let drainFollow = Promise.resolve()

  try {
    remoteWsStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'r-home', path: '/Users/me', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    localWsStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'l-other', path: '/Users/me/other', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    localEventsStream.push({ type: 'ready', clientId: 'local-c1' })
    await flushMicrotasks(12)

    // 1. In-flight session/projections -> remove session & abort signal -> late sequenced response must not resurrect old path.
    localEventsStream.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: 'proj-removed', cwd: '/Users/me/proj-old' }],
    })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath('/Users/me/proj-old'), false)

    const projAbort = new AbortController()
    const projCall = rawGateway.dispatchRpc(
      'session/projections',
      { args: { request: { sessionId: 'proj-removed' } } },
      projAbort.signal,
    )
    localEventsStream.push({ type: 'emit', event: 'api-session/removed', args: ['proj-removed'] })
    await flushMicrotasks(12)
    projAbort.abort()
    pendingProj[0].resolve({
      ok: true,
      value: { kind: 'sequenced', asOfSeq: 9, values: { workingDirectory: '/Users/me/proj-old-wt' } },
    })
    await projCall

    assert.equal(handle.isDisjointRemotePath('/Users/me/proj-old'), true)
    assert.equal(handle.isDisjointRemotePath('/Users/me/proj-old-wt'), true)
    const blockedProjWt = await rawGateway.dispatchRpc('desktopFiles/open', { args: { path: '/Users/me/proj-old-wt/a.ts', action: 'open' } })
    assert.equal(blockedProjWt.ok, false)
    assert.equal(blockedProjWt.error.code, 'remote-unsupported')

    // Also verify non-aborted signal with lifecycle removal still drops stale projection writeback.
    localEventsStream.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: 'proj-deleted', cwd: '/Users/me/proj-del' }],
    })
    await flushMicrotasks(12)
    const projDelCall = rawGateway.dispatchRpc('session/projections', { args: { request: { sessionId: 'proj-deleted' } } })
    await rawGateway.dispatchRpc('session/delete', { args: { request: { sessionId: 'proj-deleted' } } })
    pendingProj[1].resolve({
      ok: true,
      value: { kind: 'sequenced', asOfSeq: 10, values: { workingDirectory: '/Users/me/proj-del-wt' } },
    })
    await projDelCall
    assert.equal(handle.isDisjointRemotePath('/Users/me/proj-del-wt'), true)

    // 2. Open session/follow -> remove session -> late snapshot must still yield untouched but not resurrect old path.
    localEventsStream.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: 'follow-removed', cwd: '/Users/me/follow-old' }],
    })
    await flushMicrotasks(12)
    const follow = await rawGateway.openWireStream(
      'session/follow',
      { args: { request: { address: { kind: 'session', sessionId: 'follow-removed' } } } },
      undefined,
      undefined,
      abort.signal,
      undefined,
    )
    drainFollow = (async () => { for await (const f of follow) followFrames.push(f) })()

    localEventsStream.push({ type: 'emit', event: 'api-session/removed', args: ['follow-removed'] })
    await flushMicrotasks(12)
    const lateSnapshot = {
      type: 'snapshot',
      header: { id: 'follow-removed', cwd: '/Users/me/follow-old' },
      projections: { asOfSeq: 5, values: { workingDirectory: '/Users/me/follow-old-wt' } },
    }
    localFollowStream.push(lateSnapshot)
    await flushMicrotasks(12)
    assert.equal(followFrames.length, 1)
    assert.deepEqual(followFrames[0], lateSnapshot)
    assert.equal(handle.isDisjointRemotePath('/Users/me/follow-old'), true)
    assert.equal(handle.isDisjointRemotePath('/Users/me/follow-old-wt'), true)
    const blockedFollow = await rawGateway.dispatchRpc('desktopFiles/open', { args: { path: '/Users/me/follow-old-wt/a.ts', action: 'open' } })
    assert.equal(blockedFollow.ok, false)
    assert.equal(blockedFollow.error.code, 'remote-unsupported')

    // 3. In-flight session/projections -> newer cached workingDirectory arrives -> late null must not clear newer cache.
    nextSessionList = {
      ok: true,
      value: {
        items: [{
          sessionId: 'cached-race',
          projections: { kind: 'cached', values: { workingDirectory: '/Users/me/cached-v1' } },
        }],
      },
    }
    await rawGateway.dispatchRpc('session/list', { args: { _request: { cursor: 'p1' } } })
    assert.equal(handle.isDisjointRemotePath('/Users/me/cached-v1'), false)

    const projNullCall = rawGateway.dispatchRpc('session/projections', { args: { request: { sessionId: 'cached-race' } } })
    nextSessionList = {
      ok: true,
      value: {
        items: [{
          sessionId: 'cached-race',
          projections: { kind: 'cached', values: { workingDirectory: '/Users/me/cached-v2' } },
        }],
      },
    }
    await rawGateway.dispatchRpc('session/list', { args: { _request: { cursor: 'p2' } } })
    assert.equal(handle.isDisjointRemotePath('/Users/me/cached-v2'), false)

    pendingProj[2].resolve({ ok: true, value: null })
    await projNullCall
    assert.equal(handle.isDisjointRemotePath('/Users/me/cached-v2'), false)
    assert.deepEqual(
      await rawGateway.dispatchRpc('desktopFiles/open', { args: { path: '/Users/me/cached-v2/a.ts', action: 'open' } }),
      { ok: true, value: { local: true, endpoint: 'desktopFiles/open' } },
    )
  } finally {
    abort.abort()
    localWsStream.end()
    localEventsStream.end()
    localFollowStream.end()
    remoteWsStream.end()
    await Promise.all([drainWs, drainEvents, drainFollow])
    handle.uninstall()
  }
})

test('R4-03: durable local subagents survive api-session/removed, observe kind:subagent follow, and clean up on explicit delete or parent removal', async () => {
  const localWsStream = createMockAsyncChannel()
  const localEventsStream = createMockAsyncChannel()
  const localFollowStream = createMockAsyncChannel()
  const remoteWsStream = createMockAsyncChannel()

  const relayClient = {
    state: 'online',
    handshakeInfo: { serverId: SERVER_A, serverName: 'Host A', hostPlatform: 'darwin' },
    compat: undefined,
    subscribe: () => () => {},
    openStream: (ns, method) => (ns === 'workspace' && method === 'follow' ? remoteWsStream : createMockAsyncChannel()),
    invoke: () => Promise.resolve({ items: [] }),
    postEventResult() { throw new Error('unexpected postEventResult') },
  }
  const pool = {
    entries: () => [{ entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient }],
    getByServerId: (sid) => (sid === SERVER_A ? { entryId: 'e1', serverId: SERVER_A, displayName: 'Host A', client: relayClient } : undefined),
    resolve: () => undefined,
  }
  let nextSessionList = { ok: true, value: { items: [] } }
  const rawGateway = {
    wireStream: { open: (...args) => rawGateway.openWireStream(...args) },
    openWireStream(endpoint) {
      if (endpoint === 'workspace/follow') return Promise.resolve(localWsStream)
      if (endpoint === '$events') return Promise.resolve(localEventsStream)
      if (endpoint === 'session/follow') return Promise.resolve(localFollowStream)
      return Promise.resolve(createMockAsyncChannel())
    },
    dispatchRpc(endpoint) {
      if (endpoint === 'session/list') return Promise.resolve(nextSessionList)
      if (endpoint === 'session/delete') return Promise.resolve({ ok: true, value: {} })
      return Promise.resolve({ ok: true, value: { local: true, endpoint } })
    },
  }
  const handle = installIntercept({
    raw: rawGateway,
    pool,
    localPlatform: 'darwin',
    getCurrentSession: () => ({ kind: 'open', sessionId: VID_SESS_A }),
    historyCache: false,
    prewarm: false,
  })
  const abort = new AbortController()
  const mergedWs = await rawGateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, abort.signal, undefined)
  const mergedEvents = await rawGateway.openWireStream('$events', { args: {} }, undefined, undefined, abort.signal, undefined)
  const drainWs = (async () => { for await (const _f of mergedWs) {} })()
  const drainEvents = (async () => { for await (const _f of mergedEvents) {} })()
  const subFollowFrames = []
  let drainSubFollow = Promise.resolve()

  try {
    remoteWsStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'r-home', path: '/Users/me', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    localWsStream.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'l-other', path: '/Users/me/other', sessionIds: [] }], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    localEventsStream.push({ type: 'ready', clientId: 'local-c1' })
    await flushMicrotasks(12)

    // 1. Durable subagent added via $events survives api-session/removed and full session/list omitting it while parent exists.
    localEventsStream.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: 'parent-1', cwd: '/Users/me/parent' }],
    })
    localEventsStream.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{
        sessionId: 'child-1',
        origin: 'subagent',
        parentSessionId: 'parent-1',
        cwd: '/Users/me/child-wt',
      }],
    })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-wt'), false)

    localEventsStream.push({ type: 'emit', event: 'api-session/removed', args: ['child-1'] })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-wt'), false)

    nextSessionList = { ok: true, value: { items: [{ sessionId: 'parent-1', cwd: '/Users/me/parent' }] } }
    await rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-wt'), false)

    // 2. Cold local subagent opened via session/follow kind:'subagent' records cwd + projection and survives api-session/removed.
    const subFollow = await rawGateway.openWireStream(
      'session/follow',
      { args: { request: { address: { kind: 'subagent', parentSessionId: 'parent-1', childSessionId: 'child-cold' } } } },
      undefined,
      undefined,
      abort.signal,
      undefined,
    )
    drainSubFollow = (async () => { for await (const f of subFollow) subFollowFrames.push(f) })()
    const subSnapshot = {
      type: 'snapshot',
      header: { id: 'child-cold', cwd: '/Users/me/child-cold' },
      projections: { asOfSeq: 3, values: { workingDirectory: '/Users/me/child-cold-wt' } },
    }
    localFollowStream.push(subSnapshot)
    await flushMicrotasks(12)
    assert.equal(subFollowFrames.length, 1)
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-cold'), false)
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-cold-wt'), false)

    localEventsStream.push({ type: 'emit', event: 'api-session/removed', args: ['child-cold'] })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-cold'), false)
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-cold-wt'), false)

    // 3. Explicit session/delete on child-1 cleans up child-1.
    await rawGateway.dispatchRpc('session/delete', { args: { request: { sessionId: 'child-1' } } })
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-wt'), true)
    const blockedChild1 = await rawGateway.dispatchRpc('desktopFiles/open', { args: { path: '/Users/me/child-wt/file.ts', action: 'open' } })
    assert.equal(blockedChild1.ok, false)
    assert.equal(blockedChild1.error.code, 'remote-unsupported')

    // 4. Explicit session/delete on parent-1 cascade-cleans child-cold.
    await rawGateway.dispatchRpc('session/delete', { args: { request: { sessionId: 'parent-1' } } })
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-cold'), true)
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-cold-wt'), true)

    // 5. Full session/list pruning parent-2 also cascade-cleans its durable subagent child-2.
    localEventsStream.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: 'parent-2', cwd: '/Users/me/parent-2' }],
    })
    localEventsStream.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{
        sessionId: 'child-2',
        origin: 'subagent',
        parentSession: 'parent-2',
        cwd: '/Users/me/child-2-wt',
      }],
    })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-2-wt'), false)

    nextSessionList = { ok: true, value: { items: [] } }
    await rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
    assert.equal(handle.isDisjointRemotePath('/Users/me/parent-2'), true)
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-2-wt'), true)

    // 6. Parent removed via api-session/removed followed by full session/list cleans orphaned durable subagent.
    localEventsStream.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{ sessionId: 'parent-3', cwd: '/Users/me/parent-3' }],
    })
    localEventsStream.push({
      type: 'emit',
      event: 'api-session/added',
      args: [{
        sessionId: 'child-3',
        origin: 'subagent',
        parentSessionId: 'parent-3',
        cwd: '/Users/me/child-3-wt',
      }],
    })
    await flushMicrotasks(12)
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-3-wt'), false)

    localEventsStream.push({ type: 'emit', event: 'api-session/removed', args: ['parent-3'] })
    await flushMicrotasks(12)
    nextSessionList = { ok: true, value: { items: [] } }
    await rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
    assert.equal(handle.isDisjointRemotePath('/Users/me/child-3-wt'), true)
  } finally {
    abort.abort()
    localWsStream.end()
    localEventsStream.end()
    localFollowStream.end()
    remoteWsStream.end()
    await Promise.all([drainWs, drainEvents, drainSubFollow])
    handle.uninstall()
  }
})
