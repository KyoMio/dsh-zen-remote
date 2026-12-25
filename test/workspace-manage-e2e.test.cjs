'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { pathToFileURL } = require('node:url')
const ts = require('typescript')
const { createCleanupStack } = require('./helpers/cleanup.cjs')
const { waitFor } = require('./helpers/wait.cjs')
const { fakePool, sameOrigin } = require('./helpers/client-routes-harness.cjs')
const { startGatewayAt, pairDevice, pairDesktop, stopAll, request: gwRequest, REMOTE_HEADERS } = require('./util.cjs')

const ROOT = path.resolve(__dirname, '..')
const SRC_ROOT = path.join(ROOT, 'src')

const SECRET_A = '1122334455667788'.repeat(4)
const SECRET_B = '8877665544332211'.repeat(4)
const SRV_A = 'aaaa1111'
const SRV_B = 'bbbb2222'
const SRV_OLD = 'cccc3333'

const loadHttp = () => import(pathToFileURL(path.join(ROOT, 'lib', 'http.js')).href)
const loadRemoteFs = () => import(pathToFileURL(path.join(ROOT, 'lib', 'remote-fs.js')).href)
const loadRelayWorkspace = () => import(pathToFileURL(path.join(ROOT, 'lib', 'relay-workspace.js')).href)
const loadRelayServer = () => import(pathToFileURL(path.join(ROOT, 'lib', 'relay-server.js')).href)
const loadRelayClient = () => import(pathToFileURL(path.join(ROOT, 'lib', 'relay-client.js')).href)
const loadClientRoutes = () => import(pathToFileURL(path.join(ROOT, 'lib', 'client-routes.js')).href)
const loadShareStore = () => import(pathToFileURL(path.join(ROOT, 'lib', 'share-store.js')).href)
const loadIntercept = () => import(pathToFileURL(path.join(ROOT, 'lib', 'intercept.js')).href)
const loadHistoryCache = () => import(pathToFileURL(path.join(ROOT, 'lib', 'session-history-cache.js')).href)
const loadVirtualId = () => import(pathToFileURL(path.join(ROOT, 'lib', 'virtual-id.js')).href)

const transpiledCache = new Map()

function getTranspiledFactory(fullPath) {
  let factory = transpiledCache.get(fullPath)
  if (factory !== undefined) return factory
  const source = fs.readFileSync(fullPath, 'utf8')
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
      if (!inst.slots[idx]) inst.slots[idx] = { kind: 'id', value: `zr-e2e-${idx}` }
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
    for (const effect of pending) {
      const prevCleanup = inst.cleanups.get(effect.idx)
      if (typeof prevCleanup === 'function') prevCleanup()
      const nextCleanup = effect.fn()
      inst.slots[effect.idx] = { kind: 'effect', deps: effect.deps }
      if (typeof nextCleanup === 'function') inst.cleanups.set(effect.idx, nextCleanup)
      else inst.cleanups.delete(effect.idx)
    }
  }

  function settle(id, fn) {
    let tree
    for (let i = 0; i < 6; i += 1) {
      tree = render(id, fn)
      if (getInstance(id).pendingEffects.length === 0) break
      flushEffects(id)
    }
    return tree
  }

  function unmount(id) {
    const inst = instances.get(id)
    if (!inst) return
    for (const cleanupFn of inst.cleanups.values()) {
      if (typeof cleanupFn === 'function') cleanupFn()
    }
    instances.delete(id)
  }

  return { fakeReact, fakeJsxRuntime, settle, unmount }
}

function findNodes(root, predicate, out = []) {
  if (root === null || root === undefined || typeof root !== 'object') return out
  if (Array.isArray(root)) {
    for (const item of root) findNodes(item, predicate, out)
    return out
  }
  if (predicate(root)) out.push(root)
  if (root.props && root.props.children !== undefined) {
    findNodes(root.props.children, predicate, out)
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
  return {
    getSnapshot() { return snapshot },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setSnapshot(next) {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function makeTranslator(lang = 'en') {
  const { zh, en } = createTsLoader()('client/locales.ts')
  const table = lang === 'zh' ? zh : en
  return (key, params) => {
    const tpl = table[key] ?? key
    if (!params) return tpl
    return String(tpl).replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? `{${k}}`))
  }
}

async function flushAsync(ticks = 12) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

function makeTempDir(cleanup, prefix = 'dsh-ws-e2e-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanup.rmTempDir(raw)
  return fs.realpathSync.native(raw)
}

async function startHttpServer(cleanup, handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String(err) } }))
      } else {
        res.end()
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  cleanup.add(() => new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    server.close(() => resolve())
  }))
  const port = server.address().port
  return { server, port, url: `http://127.0.0.1:${port}` }
}

async function startGatewayChild(cleanup, targetPort, extraEnv = {}) {
  const gwHome = makeTempDir(cleanup, 'dsh-ws-e2e-gw-')
  const gw = startGatewayAt(gwHome, 0, targetPort, extraEnv)
  cleanup.add(() => stopAll(null, gw.child, { keepHome: true }))
  const port = await gw.ready
  return { gw, port, url: `http://127.0.0.1:${port}`, home: gwHome }
}

function makeAsyncQueue() {
  const buffer = []
  const waiters = []
  let ended = false
  let failure
  let hasFailure = false
  return {
    push(value) {
      if (ended) return
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter.resolve({ done: false, value })
      else buffer.push(value)
    },
    fail(error) {
      if (ended) return
      ended = true
      failure = error
      hasFailure = true
      while (waiters.length > 0) waiters.shift().reject(error)
    },
    end() {
      if (ended) return
      ended = true
      while (waiters.length > 0) waiters.shift().resolve({ done: true, value: undefined })
    },
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (buffer.length > 0) return Promise.resolve({ done: false, value: buffer.shift() })
            if (hasFailure) {
              hasFailure = false
              const err = failure
              failure = undefined
              return Promise.reject(err)
            }
            if (ended) return Promise.resolve({ done: true, value: undefined })
            return new Promise((resolve, reject) => waiters.push({ resolve, reject }))
          },
          return() {
            ended = true
            while (waiters.length > 0) waiters.shift().resolve({ done: true, value: undefined })
            return Promise.resolve({ done: true, value: undefined })
          },
        }
      },
    },
  }
}

function makeDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function drainStream(iter, out) {
  void (async () => {
    try {
      while (true) {
        const step = await iter.next()
        if (step.done) break
        out.push(step.value)
      }
    } catch {
    }
  })()
}

function createHostController(opts = {}) {
  const prefix = opts.prefix ?? 'ws'
  const workspaces = new Map()
  const environments = new Map()
  const sessions = new Map()
  const activeSessions = new Set(opts.activeSessions ?? [])
  const wsSubscribers = new Set()
  const evSubscribers = new Set()
  const invokeLog = []
  let nextWs = 1
  let nextSess = 1
  let failNextUpdateEnv = false
  let holdRemoveFor = null
  let holdSessionFollow = null
  let sessionFollowGate = null

  const emitWs = (frame, { skipHeld = false } = {}) => {
    for (const sub of wsSubscribers) {
      if (skipHeld && sub.holdRemove && frame.type === 'remove' && frame.workspaceId === holdRemoveFor) {
        sub.held.push(frame)
        continue
      }
      sub.queue.push(frame)
    }
  }

  const releaseHeldRemoves = () => {
    for (const sub of wsSubscribers) {
      while (sub.held.length > 0) sub.queue.push(sub.held.shift())
    }
  }

  const emitEv = (frame) => {
    for (const q of evSubscribers) q.push(frame)
  }

  const seedWorkspace = ({ workspaceId, title, dirPath, envId, sessionIds = [] }) => {
    const resolvedEnvId = envId ?? `env-${workspaceId}`
    const ws = { workspaceId, title, path: dirPath, defaultEnvironmentId: resolvedEnvId, sessionIds: [...sessionIds] }
    workspaces.set(workspaceId, ws)
    environments.set(resolvedEnvId, { environmentId: resolvedEnvId, resources: [{ kind: 'dir', path: dirPath }] })
    for (const sid of sessionIds) {
      sessions.set(sid, { sessionId: sid, title: `Session ${sid}`, cwd: dirPath })
    }
    return ws
  }

  const gateway = {
    operatorPeer: () => ({ id: 'owner-peer' }),
    async invoke({ namespace, method, args }) {
      const req = args?.request ?? {}
      invokeLog.push({ namespace, method, req })
      if (namespace === 'workspace' && method === 'create') {
        const wsId = `${prefix}-${nextWs++}`
        const envId = `env-${wsId}`
        const ws = { workspaceId: wsId, title: path.basename(req.path), path: req.path, defaultEnvironmentId: envId, sessionIds: [] }
        workspaces.set(wsId, ws)
        environments.set(envId, { environmentId: envId, resources: [{ kind: 'dir', path: req.path }] })
        emitWs({ type: 'upsert', workspace: ws })
        return { created: true, workspace: ws }
      }
      if (namespace === 'workspace' && method === 'rename') {
        const ws = workspaces.get(req.workspaceId)
        if (!ws) {
          const err = new Error('missing workspace')
          err.code = 'workspace/not-found'
          throw err
        }
        const next = { ...ws, title: req.title }
        workspaces.set(req.workspaceId, next)
        emitWs({ type: 'upsert', workspace: next })
        return { workspace: next }
      }
      if (namespace === 'workspace' && method === 'updateEnvironment') {
        if (failNextUpdateEnv) {
          failNextUpdateEnv = false
          const err = new Error('host refused resources')
          err.code = 'workspace/environment-resources-invalid'
          throw err
        }
        if (!environments.has(req.environmentId)) {
          const err = new Error(`unknown env ${req.environmentId}`)
          err.code = 'workspace/not-found'
          throw err
        }
        const env = { environmentId: req.environmentId, resources: req.resources }
        environments.set(req.environmentId, env)
        for (const [id, ws] of workspaces) {
          if (ws.defaultEnvironmentId === req.environmentId && req.resources[0]?.path) {
            const next = { ...ws, path: req.resources[0].path }
            workspaces.set(id, next)
            emitWs({ type: 'upsert', workspace: next })
          }
        }
        return { environment: env }
      }
      if (namespace === 'workspace' && method === 'delete') {
        const ws = workspaces.get(req.workspaceId)
        if (!ws) {
          const err = new Error('missing workspace')
          err.code = 'workspace/not-found'
          throw err
        }
        workspaces.delete(req.workspaceId)
        if (ws.defaultEnvironmentId) environments.delete(ws.defaultEnvironmentId)
        emitWs({ type: 'remove', workspaceId: req.workspaceId }, { skipHeld: true })
        return { deleted: true }
      }
      if (namespace === 'session' && method === 'create') {
        const sid = `${prefix}-sess-${nextSess++}`
        const ws = workspaces.get(req.workspaceId)
        if (!ws) {
          const err = new Error('missing workspace')
          err.code = 'workspace/not-found'
          throw err
        }
        const nextWsRec = { ...ws, sessionIds: [...ws.sessionIds, sid] }
        workspaces.set(req.workspaceId, nextWsRec)
        sessions.set(sid, { sessionId: sid, title: 'Empty', cwd: ws.path })
        emitWs({ type: 'upsert', workspace: nextWsRec })
        return { sessionId: sid }
      }
      if (namespace === 'session' && method === 'list') {
        return {
          items: [...sessions.values()].map((s) => ({ ...s, running: activeSessions.has(s.sessionId), updatedAt: 10 })),
        }
      }
      if (namespace === 'session' && method === 'modelCatalog') {
        return { default: null, routableProviders: [], groups: [], failures: [] }
      }
      throw new Error(`unexpected invoke ${namespace}/${method}`)
    },
    async stream({ namespace, method, args }) {
      if (namespace === 'workspace' && method === 'follow') {
        const q = makeAsyncQueue()
        const sub = { queue: q, holdRemove: holdRemoveFor !== null && args?.__holdRemove === true, held: [] }
        wsSubscribers.add(sub)
        q.push({
          type: 'baseline',
          value: {
            items: [...workspaces.values()],
            environments: [...environments.values()],
            archivedSessionIds: [],
            pinnedSessionIds: [],
          },
        })
        return {
          [Symbol.asyncIterator]() {
            const inner = q.iterable[Symbol.asyncIterator]()
            return {
              next: () => inner.next(),
              return: () => {
                wsSubscribers.delete(sub)
                return inner.return()
              },
            }
          },
        }
      }
      if (namespace === 'session' && method === 'follow') {
        const sid = args?.request?.address?.sessionId
        const q = makeAsyncQueue()
        const rec = sessions.get(sid)
        if (holdSessionFollow !== null && sid === holdSessionFollow && sessionFollowGate !== null) {
          void sessionFollowGate.then(() => {
            q.push({ type: 'snapshot', header: { id: sid, cwd: rec?.cwd ?? '' }, cursor: 1, records: [], hasMore: false })
          })
        } else {
          q.push({ type: 'snapshot', header: { id: sid, cwd: rec?.cwd ?? '' }, cursor: 1, records: [], hasMore: false })
        }
        return q.iterable
      }
      return makeAsyncQueue().iterable
    },
    wireStream: {
      async open(endpoint, payload, _uplink, _peer, signal) {
        if (endpoint === 'workspace/follow') {
          const q = makeAsyncQueue()
          const sub = { queue: q, holdRemove: holdRemoveFor !== null, held: [] }
          wsSubscribers.add(sub)
          q.push({
            type: 'baseline',
            value: {
              items: [...workspaces.values()],
              environments: [...environments.values()],
              archivedSessionIds: [],
              pinnedSessionIds: [],
            },
          })
          signal?.addEventListener('abort', () => {
            wsSubscribers.delete(sub)
            q.end()
          }, { once: true })
          return {
            [Symbol.asyncIterator]() {
              const inner = q.iterable[Symbol.asyncIterator]()
              return {
                next: () => inner.next(),
                return: () => {
                  wsSubscribers.delete(sub)
                  return inner.return()
                },
              }
            },
          }
        }
        if (endpoint === '$events') {
          const q = makeAsyncQueue()
          evSubscribers.add(q)
          q.push({ type: 'ready', clientId: `${prefix}-events` })
          signal?.addEventListener('abort', () => {
            evSubscribers.delete(q)
            q.end()
          }, { once: true })
          return q.iterable
        }
        if (endpoint === 'session/follow') {
          return gateway.stream({ namespace: 'session', method: 'follow', args: payload })
        }
        return makeAsyncQueue().iterable
      },
    },
    async openWireStream(endpoint, payload, uplink, peer, signal) {
      return gateway.wireStream.open(endpoint, payload, uplink, peer, signal)
    },
    async dispatchRpc(endpoint, payload, signal, peer) {
      if (endpoint === 'session/list') {
        const res = await gateway.invoke({ namespace: 'session', method: 'list', args: payload, signal, peer })
        return { ok: true, value: res }
      }
      return { ok: true, value: undefined }
    },
  }

  return {
    workspaces,
    environments,
    sessions,
    activeSessions,
    invokeLog,
    gateway,
    wsSubscribers,
    seedWorkspace,
    emitWs,
    emitEv,
    setFailNextUpdateEnv: (v) => { failNextUpdateEnv = v },
    setHoldRemoveFor: (wsId) => { holdRemoveFor = wsId },
    releaseHeldRemoves,
    markFollowHoldersForNextStream: (wsId) => { holdRemoveFor = wsId },
    setSessionFollowHold: (sid, promise) => { holdSessionFollow = sid; sessionFollowGate = promise },
    closeAll() {
      for (const sub of [...wsSubscribers]) sub.queue.end()
      wsSubscribers.clear()
      for (const q of [...evSubscribers]) q.end()
      evSubscribers.clear()
    },
  }
}

async function startRelayAuthProxy(cleanup, targetHandler, secret, validTokens) {
  const proxy = await startHttpServer(cleanup, (req, res) => {
    const auth = req.headers.authorization ?? ''
    const match = /^Bearer\s+(.+)$/.exec(auth)
    const token = match?.[1]
    const deviceId = token !== undefined ? validTokens.get(token) : undefined
    if (deviceId === undefined) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, reason: 'device-revoked' }))
      return
    }
    const raw = String(req.url ?? '/').split('?')[0]
    let normalized
    try {
      normalized = new URL(raw, 'http://x').pathname
    } catch {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, reason: 'bad-path' }))
      return
    }
    if (normalized !== raw || !raw.startsWith('/_dsh/zen-remote/relay/')) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, reason: 'bad-path' }))
      return
    }
    req.headers['x-zen-remote-secret'] = secret
    req.headers['x-zen-remote-via'] = 'gateway'
    req.headers['x-zen-remote-role'] = 'desktop-client'
    req.headers['x-zen-remote-device'] = deviceId
    delete req.headers.authorization
    return targetHandler(req, res)
  })
  return proxy
}

async function postJson(baseUrl, reqPath, body, headers = {}) {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, headers: res.headers, text, json }
}

function typertBody(rpcId, args) {
  return { type: 'client-request', rpcId, payload: { args } }
}

function rawHttpRequest(port, method, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: rawPath,
      headers,
      agent: false,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
}

function sameHttpsOrigin(port) {
  return { origin: `https://127.0.0.1:${port}` }
}

function connectClient(cleanup, relayClientMod, url, token, extraOpts = {}) {
  const { extraHeaders, ...rest } = extraOpts
  const client = relayClientMod.createRelayClient({
    getServerUrl: () => url,
    getToken: () => token,
    ...(extraHeaders ? {
      fetchImpl: (reqUrl, init = {}) => fetch(reqUrl, {
        ...init,
        headers: { ...extraHeaders, ...(init.headers ?? {}) },
      }),
    } : {}),
    ...rest,
  })
  cleanup.add(() => client.stop())
  return client
}

test('E1 + A3 + A9: PWA via browse vs direct native coexistence, CSRF/spoof rejection, and live volatile flip', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createRemoteConnectionGuard } = await loadHttp()
  const { createRemoteFsLimiter } = await loadRemoteFs()
  const { createClientHandler } = await loadClientRoutes()
  const rootDir = makeTempDir(cleanup, 'dsh-e1-root-')
  const seededSub = path.join(rootDir, 'existing-repo')
  fs.mkdirSync(seededSub, { recursive: true })

  const policy = {
    allow: true,
    roots: [],
    homeDir: rootDir,
    platform: process.platform,
  }
  const hasDshCookie = (req) => String(req.headers.cookie ?? '').split(';').some((p) => p.trim() === 'dsh-auth-test=ok')
  const admit = (req) => (hasDshCookie(req) ? { ok: true, peer: { id: 'owner' } } : { ok: false, rejection: 'unauthenticated' })
  const guard = createRemoteConnectionGuard({
    admit,
    getWorkspaceManagePolicy: () => ({ ...policy }),
    fsLimiter: createRemoteFsLimiter(4),
  })
  const statusHandler = createClientHandler({
    admit: (req) => (hasDshCookie(req) ? { peer: { id: 'owner' } } : { rejection: 'unauthenticated' }),
    getRowConfig: () => ({ role: 'host' }),
    remoteStatusOnly: true,
    getAllowRemoteWorkspaceManage: () => policy.allow,
  })

  const upstreamHtml = '<!doctype html><html><head><title>DSH</title><script>globalThis["__DSH_DIRECTORY_PICKER_BACKEND__"] = {"kind":"native"}</script></head><body><div id="root"></div></body></html>'
  const upstream = await startHttpServer(cleanup, async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
    await guard(req, res, async () => {
      if (pathname === '/_dsh/zen-remote/client/remote-status') {
        await statusHandler(req, res)
        return
      }
      if (!hasDshCookie(req) && pathname !== '/') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: { code: 'unauthenticated' } }))
        return
      }
      if (pathname === '/api/directoryPicker/list' || pathname === '/api/directoryPicker/createDirectory') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'server-response', rpcId: 'direct', result: { ok: false, error: { code: 'directory-picker/unavailable' } } }))
        return
      }
      if (pathname === '/api/workspace/create') {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, reached: 'upstream-create', body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(upstreamHtml)
    })
  })

  const { port: gwPort, url: gwUrl } = await startGatewayChild(cleanup, upstream.port, { LAN_GATE_RELAY_SECRET: SECRET_A })
  const { cookie: webCookie } = await pairDevice(gwPort, 'e1-pwa-phone')
  const authedCookies = `${webCookie}; dsh-auth-test=ok`

  const directHtml = await (await fetch(`${upstream.url}/`)).text()
  assert.ok(directHtml.includes('{"kind":"native"}'))
  const directList = await postJson(upstream.url, '/api/directoryPicker/list', typertBody('r-direct', { path: rootDir }), { cookie: 'dsh-auth-test=ok' })
  assert.equal(directList.json.result.ok, false)
  assert.equal(directList.json.result.error.code, 'directory-picker/unavailable')

  const pwaRes = await fetch(`${gwUrl}/`, { headers: { ...REMOTE_HEADERS, cookie: authedCookies, accept: 'text/html' } })
  assert.equal(pwaRes.status, 200)
  const pwaHtml = await pwaRes.text()
  assert.ok(pwaHtml.includes('{"kind":"browse"}'))
  assert.equal(/allowRemoteWorkspaceManage|workspaceManage/.test(pwaHtml), false)

  const pickRes = await postJson(gwUrl, '/api/directoryPicker/pick', typertBody('r-pick', {}), {
    ...REMOTE_HEADERS,
    ...sameHttpsOrigin(gwPort),
    cookie: authedCookies,
  })
  assert.equal(pickRes.status, 200)
  assert.equal(pickRes.json.result.ok, false)
  assert.equal(pickRes.json.result.error.code, 'via-gateway')

  const listRes = await postJson(gwUrl, '/api/directoryPicker/list', typertBody('r-list', { path: rootDir }), {
    ...REMOTE_HEADERS,
    ...sameHttpsOrigin(gwPort),
    cookie: authedCookies,
  })
  assert.equal(listRes.status, 200)
  assert.equal(listRes.json.result.ok, true)
  assert.equal(listRes.json.result.value.path, rootDir)
  assert.ok(listRes.json.result.value.entries.some((e) => e.name === 'existing-repo'))

  const mkdirRes = await postJson(gwUrl, '/api/directoryPicker/createDirectory', typertBody('r-mkdir', { path: rootDir, name: 'pwa-created' }), {
    ...REMOTE_HEADERS,
    ...sameHttpsOrigin(gwPort),
    cookie: authedCookies,
  })
  assert.equal(mkdirRes.status, 200)
  assert.equal(mkdirRes.json.result.ok, true)
  const createdOnDisk = path.join(rootDir, 'pwa-created')
  assert.equal(fs.statSync(createdOnDisk).isDirectory(), true)
  assert.equal(mkdirRes.json.result.value, createdOnDisk)

  const spoofUnauth = await postJson(upstream.url, '/api/directoryPicker/list', typertBody('r-spoof', { path: rootDir }), {
    'x-zen-remote-via': 'gateway',
  })
  assert.equal(spoofUnauth.status, 401)

  const gwUnauth = await postJson(gwUrl, '/api/directoryPicker/list', typertBody('r-gw-unauth', { path: rootDir }), {
    ...REMOTE_HEADERS,
    'x-zen-remote-via': 'gateway',
    'x-zen-remote-secret': SECRET_A,
  })
  assert.equal(gwUnauth.status, 401)

  const csrfOrigin = await postJson(upstream.url, '/api/directoryPicker/createDirectory', typertBody('r-csrf-origin', { path: rootDir, name: 'evil-dir' }), {
    'x-zen-remote-via': 'gateway',
    cookie: 'dsh-auth-test=ok',
    origin: 'https://evil.example',
  })
  assert.equal(csrfOrigin.status, 403)
  assert.equal(csrfOrigin.json.error.code, 'via-gateway')
  assert.equal(fs.existsSync(path.join(rootDir, 'evil-dir')), false)

  const csrfFetchSite = await postJson(upstream.url, '/api/directoryPicker/list', typertBody('r-csrf-site', { path: rootDir }), {
    'x-zen-remote-via': 'gateway',
    cookie: 'dsh-auth-test=ok',
    'sec-fetch-site': 'cross-site',
  })
  assert.equal(csrfFetchSite.status, 403)
  assert.equal(csrfFetchSite.json.error.code, 'via-gateway')

  policy.allow = false
  const blockedList = await postJson(gwUrl, '/api/directoryPicker/list', typertBody('r-list-off', { path: rootDir }), {
    ...REMOTE_HEADERS,
    ...sameHttpsOrigin(gwPort),
    cookie: authedCookies,
  })
  assert.equal(blockedList.json.result.error.code, 'via-gateway')
  const blockedCreate = await postJson(gwUrl, '/api/workspace/create', typertBody('r-ws-off', { request: { path: createdOnDisk } }), {
    ...REMOTE_HEADERS,
    ...sameHttpsOrigin(gwPort),
    cookie: authedCookies,
  })
  assert.equal(blockedCreate.json.result.error.code, 'via-gateway')
  const statusOff = await fetch(`${gwUrl}/_dsh/zen-remote/client/remote-status`, {
    headers: { ...REMOTE_HEADERS, cookie: authedCookies },
  })
  const statusOffBody = await statusOff.json()
  assert.equal(statusOffBody.workspaceManage, false)
  assert.equal(statusOffBody.hostHome, undefined)

  policy.allow = true
  const statusOn = await fetch(`${gwUrl}/_dsh/zen-remote/client/remote-status`, {
    headers: { ...REMOTE_HEADERS, cookie: authedCookies },
  })
  const statusOnBody = await statusOn.json()
  assert.equal(statusOnBody.workspaceManage, true)
  assert.equal(statusOnBody.hostHome, fs.realpathSync.native(os.homedir()))
  assert.equal(statusOnBody.hostPlatform, process.platform)
  const restoredCreate = await postJson(gwUrl, '/api/workspace/create', typertBody('r-ws-on', { request: { path: createdOnDisk } }), {
    ...REMOTE_HEADERS,
    ...sameHttpsOrigin(gwPort),
    cookie: authedCookies,
  })
  assert.equal(restoredCreate.status, 200)
  assert.equal(restoredCreate.json.reached, 'upstream-create')
})

test('E2 + A1 + A5: 3-node Host A <-> Peer B <-> Peer C non-cascading, confused deputy, environmentId ignore, and 7-map purge', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createShareStore } = await loadShareStore()
  const { createRelayHandler } = await loadRelayServer()
  const relayClientMod = await loadRelayClient()
  const { createClientHandler } = await loadClientRoutes()
  const { createRemoteFsLimiter } = await loadRemoteFs()
  const { installIntercept, createLocalOnlyGateway } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { toVirtual } = await loadVirtualId()

  const rootA = makeTempDir(cleanup, 'dsh-e2-a-')
  const rootB = makeTempDir(cleanup, 'dsh-e2-b-')
  const dirAExtra = path.join(rootA, 'extra-a')
  const dirBLocal = path.join(rootB, 'local-b')
  fs.mkdirSync(dirAExtra)
  fs.mkdirSync(dirBLocal)

  let allowHostAManage = true
  let allowPeerBManage = true
  const hostA = createHostController({ prefix: 'wsA' })
  cleanup.add(() => hostA.closeAll())
  const storeA = createShareStore({ file: path.join(rootA, 'shares-a.json'), idleHours: 48 })
  const relayA = createRelayHandler({
    secret: SECRET_A,
    store: storeA,
    gateway: hostA.gateway,
    serverInfo: { serverId: SRV_A, serverName: () => 'Host A', dshVersion: '0.4.0-alpha.1' },
    getAllowRemoteWorkspaceManage: () => allowHostAManage,
    getRemoteWorkspaceRoots: () => [rootA],
    hasWorkspaceManageSupport: () => true,
    fsLimiter: createRemoteFsLimiter(4),
  })
  cleanup.add(() => relayA.closeAll('e2-stop'))
  const tokensA = new Map([['tok-b-to-a', 'dev-peer-b']])
  const proxyA = await startRelayAuthProxy(cleanup, relayA, SECRET_A, tokensA)

  const hostB = createHostController({ prefix: 'wsB' })
  cleanup.add(() => hostB.closeAll())
  hostB.seedWorkspace({ workspaceId: 'wsB-local', title: 'Peer B Local', dirPath: dirBLocal, sessionIds: ['sB-local'] })
  const storeB = createShareStore({ file: path.join(rootB, 'shares-b.json'), idleHours: 48 })
  storeB.share('sB-local')
  const rawGatewayB = {
    operatorPeer: () => hostB.gateway.operatorPeer(),
    invoke: async ({ namespace, method, args, signal, peer }) => {
      const res = await rawGatewayB.dispatchRpc(`${namespace}/${method}`, { args }, signal, peer)
      if (res && typeof res === 'object' && 'ok' in res) {
        if (!res.ok) {
          const err = new Error(res.error?.message ?? `rpc failed: ${namespace}/${method}`)
          if (res.error?.code) err.code = res.error.code
          throw err
        }
        return res.value
      }
      return res
    },
    stream: ({ namespace, method, args, uplink, peer, signal, uplinkWindow }) =>
      rawGatewayB.openWireStream(`${namespace}/${method}`, { args }, uplink, peer, signal, undefined, uplinkWindow),
    openWireStream: (...args) => hostB.gateway.wireStream.open(...args),
    dispatchRpc: async (endpoint, payload, signal, peer) => {
      if (endpoint === 'session/list') {
        return hostB.gateway.dispatchRpc(endpoint, payload, signal, peer)
      }
      const slash = endpoint.indexOf('/')
      if (slash > 0) {
        const namespace = endpoint.slice(0, slash)
        const method = endpoint.slice(slash + 1)
        const args = payload && typeof payload === 'object' && 'args' in payload ? payload.args : payload
        const value = await hostB.gateway.invoke({ namespace, method, args, signal, peer })
        return { ok: true, value }
      }
      return hostB.gateway.dispatchRpc(endpoint, payload, signal, peer)
    },
  }
  rawGatewayB.wireStream = {
    open: (...args) => rawGatewayB.openWireStream(...args),
  }
  const relayB = createRelayHandler({
    secret: SECRET_B,
    store: storeB,
    gateway: createLocalOnlyGateway(rawGatewayB),
    serverInfo: { serverId: SRV_B, serverName: () => 'Peer B', dshVersion: '0.4.0-alpha.1' },
    getAllowRemoteWorkspaceManage: () => true,
    getRemoteWorkspaceRoots: () => [rootB],
    hasWorkspaceManageSupport: () => true,
    fsLimiter: createRemoteFsLimiter(4),
  })
  cleanup.add(() => relayB.closeAll('e2-stop'))
  const tokensB = new Map([['tok-c-to-b', 'dev-peer-c']])
  const proxyB = await startRelayAuthProxy(cleanup, relayB, SECRET_B, tokensB)

  const clientBtoA = connectClient(cleanup, relayClientMod, proxyA.url, 'tok-b-to-a', { infoRefreshMs: 50 })
  await clientBtoA.connect()
  assert.equal(clientBtoA.state, 'online')
  assert.ok(clientBtoA.handshakeInfo.capabilities.includes('workspace/manage'))
  assert.ok(clientBtoA.handshakeInfo.capabilities.includes('directory-picker/browse'))
  assert.equal(clientBtoA.handshakeInfo.hostHome, fs.realpathSync.native(os.homedir()))

  const poolB = fakePool([
    { entryId: 'e-a', serverId: SRV_A, serverName: 'Host A', serverUrl: proxyA.url, client: clientBtoA, createdAt: 1 },
  ])
  const historyCacheB = createSessionHistoryCache()
  const interceptB = installIntercept({ raw: rawGatewayB, pool: poolB, historyCache: historyCacheB, prewarm: false })
  cleanup.add(() => interceptB.uninstall())

  const clientCtoB = connectClient(cleanup, relayClientMod, proxyB.url, 'tok-c-to-b')
  await clientCtoB.connect()
  assert.equal(clientCtoB.state, 'online')
  const poolC = fakePool([
    { entryId: 'e-b', serverId: SRV_B, serverName: 'Peer B', serverUrl: proxyB.url, client: clientCtoB, createdAt: 1 },
  ])
  const clientHttpC = await startHttpServer(cleanup, createClientHandler({
    admit: () => ({ peer: { id: 'owner-c' } }),
    getRowConfig: () => ({ role: 'client' }),
    pool: poolC,
  }))
  const cWsFrames = []
  const streamAcC = new AbortController()
  const cWsStream = (await clientCtoB.openStream('workspace', 'follow', {}, streamAcC.signal))[Symbol.asyncIterator]()
  const cBaseline = (await cWsStream.next()).value
  cWsFrames.push(cBaseline)
  drainStream(cWsStream, cWsFrames)
  cleanup.add(() => {
    streamAcC.abort()
    void cWsStream.return?.()
  })
  assert.deepEqual(cBaseline.value.items.map((w) => w.workspaceId), ['wsB-local'])

  const wsFramesB = []
  const evFramesB = []
  const streamAcB = new AbortController()
  const wsIterB = (await rawGatewayB.openWireStream('workspace/follow', { args: {} }, undefined, undefined, streamAcB.signal))[Symbol.asyncIterator]()
  const evIterB = (await rawGatewayB.openWireStream('$events', { args: {} }, undefined, undefined, streamAcB.signal))[Symbol.asyncIterator]()
  drainStream(wsIterB, wsFramesB)
  drainStream(evIterB, evFramesB)
  cleanup.add(() => {
    streamAcB.abort()
    void wsIterB.return?.()
    void evIterB.return?.()
  })

  const clientHttpB = await startHttpServer(cleanup, createClientHandler({
    admit: () => ({ peer: { id: 'owner-b' } }),
    getRowConfig: () => ({ role: 'peer' }),
    getAllowRemoteWorkspaceManage: () => allowPeerBManage,
    pool: poolB,
    virtualizeWorkspaceId: (sid, rawId) => interceptB.virtualizeWorkspaceId(sid, rawId),
  }))

  const listA = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/fs/list`, { path: rootA, includeHidden: true }, sameOrigin(clientHttpB.port))
  assert.equal(listA.status, 200)
  assert.ok(listA.json.listing.entries.some((e) => e.name === 'extra-a'))

  const mkdirA = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/fs/mkdir`, { path: rootA, name: 'app-alpha' }, sameOrigin(clientHttpB.port))
  assert.equal(mkdirA.status, 200)
  const appAlphaPath = path.join(rootA, 'app-alpha')
  assert.equal(fs.statSync(appAlphaPath).isDirectory(), true)

  const created = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/create`, { path: appAlphaPath, title: 'Alpha A' }, sameOrigin(clientHttpB.port))
  assert.equal(created.status, 200)
  assert.equal(created.json.ok, true)
  const rawWsIdA = created.json.workspace.workspaceId
  const rawSessIdA = created.json.sessionId
  const virtWsIdA = created.json.virtualWorkspaceId
  assert.equal(virtWsIdA, toVirtual(SRV_A, rawWsIdA))
  assert.equal(created.json.virtualSessionId, toVirtual(SRV_A, rawSessIdA))
  assert.equal(storeA.isShared(rawSessIdA), true)
  assert.equal(hostB.workspaces.size, 1)
  assert.equal(hostB.workspaces.get('wsB-local').title, 'Peer B Local')

  await waitFor(() => wsFramesB.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === virtWsIdA), { label: 'Peer B sees Host A workspace' })

  const ctrlFrames = []
  const ctrlAc = new AbortController()
  const ctrlStream = (await rawGatewayB.stream({
    namespace: 'workspace',
    method: 'follow',
    args: {},
    signal: ctrlAc.signal,
  }))[Symbol.asyncIterator]()
  drainStream(ctrlStream, ctrlFrames)
  try {
    await waitFor(
      () => ctrlFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === virtWsIdA),
      { label: 'control: unwrapped rawGatewayB.stream traverses installIntercept and exposes Host A virtual workspace' },
    )
  } finally {
    ctrlAc.abort()
    await ctrlStream.return?.()
  }

  const wsAFollow = await rawGatewayB.openWireStream('session/follow', { args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, rawSessIdA) } } } })
  const wsAFollowIter = wsAFollow[Symbol.asyncIterator]()
  await wsAFollowIter.next()
  await wsAFollowIter.return?.()
  assert.ok(historyCacheB.getSnapshot(SRV_A, rawSessIdA) !== undefined)

  hostA.setFailNextUpdateEnv(true)
  const partialEdit = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/edit`, {
    workspaceId: virtWsIdA,
    title: 'Alpha Renamed',
    environmentId: 'attacker-env-override',
    resources: [{ kind: 'dir', path: appAlphaPath }, { kind: 'dir', path: dirAExtra }],
  }, sameOrigin(clientHttpB.port))
  assert.equal(partialEdit.json.ok, false)
  assert.equal(partialEdit.json.renamed, true)
  assert.equal(partialEdit.json.foldersUpdated, false)
  assert.equal(hostA.workspaces.get(rawWsIdA).title, 'Alpha Renamed')
  assert.equal(hostA.invokeLog.some((e) => e.req.environmentId === 'attacker-env-override'), false)

  const renameCountBeforeRetry = hostA.invokeLog.filter((e) => e.method === 'rename').length
  const retryEdit = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/edit`, {
    workspaceId: virtWsIdA,
    environmentId: 'attacker-env-override-2',
    resources: [{ kind: 'dir', path: appAlphaPath }, { kind: 'dir', path: dirAExtra }],
  }, sameOrigin(clientHttpB.port))
  assert.equal(retryEdit.status, 200)
  assert.equal(retryEdit.json.ok, true)
  assert.equal(retryEdit.json.renamed, false)
  assert.equal(retryEdit.json.foldersUpdated, true)
  assert.equal(hostA.invokeLog.filter((e) => e.method === 'rename').length, renameCountBeforeRetry)
  const resolvedEnvA = hostA.environments.get(hostA.workspaces.get(rawWsIdA).defaultEnvironmentId)
  assert.equal(resolvedEnvA.resources.length, 2)

  const invokeCountBeforeA1 = hostA.invokeLog.length
  const confused = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/edit`, {
    workspaceId: toVirtual(SRV_B, 'wsB-local'),
    title: 'Hijacked',
  }, sameOrigin(clientHttpB.port))
  assert.equal(confused.status, 400)
  assert.equal(confused.json.error.code, 'remote-mismatch')
  const rawMismatch = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/delete`, {
    workspaceId: rawWsIdA,
  }, sameOrigin(clientHttpB.port))
  assert.equal(rawMismatch.status, 400)
  assert.equal(rawMismatch.json.error.code, 'remote-mismatch')
  assert.equal(hostA.invokeLog.length, invokeCountBeforeA1)

  const cCountBefore = hostA.invokeLog.length
  const cEditRawA = await postJson(clientHttpC.url, `/_dsh/zen-remote/client/servers/${SRV_B}/workspaces/edit`, {
    workspaceId: toVirtual(SRV_B, rawWsIdA),
    title: 'Cascaded',
  }, sameOrigin(clientHttpC.port))
  assert.equal(cEditRawA.status, 404)
  assert.equal(cEditRawA.json.error.code, 'workspace/not-found')

  const cRouteToA = await postJson(clientHttpC.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/delete`, {
    workspaceId: virtWsIdA,
  }, sameOrigin(clientHttpC.port))
  assert.equal(cRouteToA.status, 404)
  assert.equal(cRouteToA.json.error.code, 'server-not-found')

  const cListRootA = await postJson(clientHttpC.url, `/_dsh/zen-remote/client/servers/${SRV_B}/fs/list`, { path: rootA }, sameOrigin(clientHttpC.port))
  assert.equal(cListRootA.json.ok, false)
  assert.equal(hostA.invokeLog.length, cCountBefore)

  await hostB.gateway.invoke({
    namespace: 'workspace',
    method: 'rename',
    args: { request: { workspaceId: 'wsB-local', title: 'Peer B Local Updated' } },
  })
  await waitFor(
    () => cWsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === 'wsB-local' && f.workspace?.title === 'Peer B Local Updated'),
    { label: 'Peer C live stream receives Peer B local rename' },
  )

  // Peer B web PWA (x-zen-remote-via) can list/create/edit/delete mounted Host A workspaces
  // only when both Peer B and Host A have allowRemoteWorkspaceManage enabled.
  const viaHeadersB = { ...sameOrigin(clientHttpB.port), 'x-zen-remote-via': 'gateway' }
  const appViaPath = path.join(rootA, 'app-via')
  fs.mkdirSync(appViaPath)
  const viaList = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/fs/list`, { path: rootA, includeHidden: true }, viaHeadersB)
  assert.equal(viaList.status, 200)
  assert.ok(viaList.json.listing.entries.some((e) => e.name === 'app-via'))

  const viaCreated = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/create`, { path: appViaPath, title: 'Via Workspace' }, viaHeadersB)
  assert.equal(viaCreated.status, 200)
  assert.equal(viaCreated.json.ok, true)
  const viaRawWsId = viaCreated.json.workspace.workspaceId
  const viaVirtWsId = viaCreated.json.virtualWorkspaceId

  const viaEdited = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/edit`, { workspaceId: viaVirtWsId, title: 'Via Renamed' }, viaHeadersB)
  assert.equal(viaEdited.status, 200)
  assert.equal(viaEdited.json.ok, true)
  assert.equal(hostA.workspaces.get(viaRawWsId).title, 'Via Renamed')

  allowPeerBManage = false
  const peerBlocked = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/delete`, { workspaceId: viaVirtWsId }, viaHeadersB)
  assert.equal(peerBlocked.status, 403)
  assert.equal(peerBlocked.json.error.code, 'via-gateway')
  assert.equal(hostA.workspaces.has(viaRawWsId), true)

  allowPeerBManage = true
  allowHostAManage = false
  await waitFor(
    () => !clientBtoA.handshakeInfo.capabilities.includes('workspace/manage'),
    { label: 'Host A live capability drop via infoRefreshMs' },
  )
  const hostBlocked = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/delete`, { workspaceId: viaVirtWsId }, viaHeadersB)
  assert.equal(hostBlocked.status, 403)
  assert.equal(hostBlocked.json.error.code, 'remote-unsupported')
  assert.equal(hostA.workspaces.has(viaRawWsId), true)

  allowHostAManage = true
  await waitFor(
    () => clientBtoA.handshakeInfo.capabilities.includes('workspace/manage'),
    { label: 'Host A live capability restore via infoRefreshMs' },
  )
  const viaDeleted = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/delete`, { workspaceId: viaVirtWsId }, viaHeadersB)
  assert.equal(viaDeleted.status, 200)
  assert.equal(viaDeleted.json.deleted, true)
  assert.equal(hostA.workspaces.has(viaRawWsId), false)

  hostA.activeSessions.add(rawSessIdA)
  const blockedDelete = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/delete`, {
    workspaceId: virtWsIdA,
  }, sameOrigin(clientHttpB.port))
  assert.equal(blockedDelete.status, 409)
  assert.equal(blockedDelete.json.error.code, 'workspace/sessions-active')
  assert.equal(blockedDelete.json.error.activeSessions[0].id, rawSessIdA)
  assert.equal(hostA.workspaces.has(rawWsIdA), true)
  assert.equal(storeA.isShared(rawSessIdA), true)

  hostA.activeSessions.delete(rawSessIdA)
  const liveDelete = await postJson(clientHttpB.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/delete`, {
    workspaceId: virtWsIdA,
  }, sameOrigin(clientHttpB.port))
  assert.equal(liveDelete.status, 200)
  assert.equal(liveDelete.json.deleted, true)
  assert.equal(hostA.workspaces.has(rawWsIdA), false)
  assert.equal(storeA.isShared(rawSessIdA), false)
  assert.equal(hostB.workspaces.has('wsB-local'), true)

  await waitFor(() => wsFramesB.some((f) => f.type === 'remove' && f.workspaceId === virtWsIdA), { label: 'Peer B workspace remove' })
  await waitFor(() => evFramesB.some((f) => f.event === 'api-session/removed' && f.args?.[0] === toVirtual(SRV_A, rawSessIdA)), { label: 'Peer B session remove event' })
  await hostB.gateway.invoke({
    namespace: 'workspace',
    method: 'rename',
    args: { request: { workspaceId: 'wsB-local', title: 'Peer B Post-Delete Sync' } },
  })
  await waitFor(
    () => cWsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === 'wsB-local' && f.workspace?.title === 'Peer B Post-Delete Sync'),
    { label: 'Peer C live stream receives Peer B post-delete sync rename' },
  )
  assert.equal(
    cWsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === 'wsB-local' && f.workspace?.title === 'Peer B Local Updated'),
    true,
  )
  await flushAsync(10)
  for (const frame of cWsFrames) {
    const serialized = JSON.stringify(frame)
    assert.equal(serialized.includes(rawWsIdA), false, `Peer C leaked rawWsIdA: ${serialized}`)
    assert.equal(serialized.includes(virtWsIdA), false, `Peer C leaked virtWsIdA: ${serialized}`)
    assert.equal(serialized.includes(SRV_A), false, `Peer C leaked SRV_A: ${serialized}`)
    assert.equal(serialized.includes('Alpha A'), false, `Peer C leaked Alpha A: ${serialized}`)
    assert.equal(serialized.includes('Alpha Renamed'), false, `Peer C leaked Alpha Renamed: ${serialized}`)
    assert.equal(serialized.includes('Via Workspace'), false, `Peer C leaked Via Workspace: ${serialized}`)
    assert.equal(serialized.includes('Via Renamed'), false, `Peer C leaked Via Renamed: ${serialized}`)
  }
  assert.equal(historyCacheB.getSnapshot(SRV_A, rawSessIdA), undefined)
  assert.equal(interceptB.resolveRemoteFileScope(path.join(appAlphaPath, 'a.txt')), undefined)
  assert.equal(interceptB.diagnostics().closedSessions.some((c) => c.sessionId === toVirtual(SRV_A, rawSessIdA)), false)
  assert.equal(interceptB.virtualizeWorkspaceId(SRV_A, rawWsIdA), toVirtual(SRV_A, `#1~${rawWsIdA}`))
})

test('E3: cross-version matrix (0.4.0+ client <-> 0.3.x host, 0.3.x client fallback <-> 0.4.0+ host)', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createShareStore } = await loadShareStore()
  const { createRelayHandler } = await loadRelayServer()
  const relayClientMod = await loadRelayClient()
  const { createClientHandler } = await loadClientRoutes()
  const { createRemoteFsLimiter } = await loadRemoteFs()

  const rootOld = makeTempDir(cleanup, 'dsh-e3-old-')
  const rootNew = makeTempDir(cleanup, 'dsh-e3-new-')
  fs.mkdirSync(path.join(rootNew, 'seed-proj'))

  const oldHost = createHostController({ prefix: 'old' })
  cleanup.add(() => oldHost.closeAll())
  const oldStore = createShareStore({ file: path.join(rootOld, 'shares-old.json'), idleHours: 48 })
  const relayOld = createRelayHandler({
    secret: SECRET_A,
    store: oldStore,
    gateway: oldHost.gateway,
    serverInfo: { serverId: SRV_OLD, serverName: () => 'Legacy 0.3.x', dshVersion: '0.3.0-rc.5' },
    getAllowRemoteWorkspaceManage: () => true,
    getRemoteWorkspaceRoots: () => [rootOld],
    hasWorkspaceManageSupport: () => false,
    fsLimiter: createRemoteFsLimiter(4),
  })
  cleanup.add(() => relayOld.closeAll('e3-old-stop'))
  const proxyOld = await startRelayAuthProxy(cleanup, relayOld, SECRET_A, new Map([['tok-old', 'dev-1']]))
  const clientToOld = connectClient(cleanup, relayClientMod, proxyOld.url, 'tok-old')
  await clientToOld.connect()
  assert.equal(clientToOld.handshakeInfo.capabilities.includes('workspace/manage'), false)
  assert.equal(clientToOld.handshakeInfo.capabilities.includes('directory-picker/browse'), true)

  const poolOld = fakePool([
    { entryId: 'e-old', serverId: SRV_OLD, serverName: 'Legacy 0.3.x', serverUrl: proxyOld.url, client: clientToOld, createdAt: 1 },
  ])
  const clientHttpOld = await startHttpServer(cleanup, createClientHandler({
    admit: () => ({ peer: { id: 'owner' } }),
    getRowConfig: () => ({ role: 'client' }),
    pool: poolOld,
    getAllowRemoteWorkspaceManage: () => true,
  }))
  const statusOld = await (await fetch(`${clientHttpOld.url}/_dsh/zen-remote/client/remote-status`)).json()
  assert.equal(statusOld.workspaceManage, true)

  const loadData = createTsLoader()
  const { canManageRemoteServer, listManageableRemoteServers, createRemoteWorkspaceApi } = loadData('client-data/workspace-manage.ts')
  assert.equal(canManageRemoteServer(statusOld, SRV_OLD), false)
  assert.deepEqual(listManageableRemoteServers(statusOld), [])
  const oldCreate = await postJson(clientHttpOld.url, `/_dsh/zen-remote/client/servers/${SRV_OLD}/workspaces/create`, { path: rootOld }, sameOrigin(clientHttpOld.port))
  assert.equal(oldCreate.status, 403)
  assert.equal(oldCreate.json.error.code, 'remote-unsupported')
  assert.equal(oldHost.invokeLog.length, 0)

  const newHost = createHostController({ prefix: 'new' })
  cleanup.add(() => newHost.closeAll())
  const newStore = createShareStore({ file: path.join(rootNew, 'shares-new.json'), idleHours: 48 })
  const relayNew = createRelayHandler({
    secret: SECRET_B,
    store: newStore,
    gateway: newHost.gateway,
    serverInfo: { serverId: SRV_A, serverName: () => 'Host 0.4.0', dshVersion: '0.4.0-alpha.1' },
    getAllowRemoteWorkspaceManage: () => true,
    getRemoteWorkspaceRoots: () => [rootNew],
    hasWorkspaceManageSupport: () => true,
    fsLimiter: createRemoteFsLimiter(4),
  })
  cleanup.add(() => relayNew.closeAll('e3-new-stop'))
  const proxyNew = await startRelayAuthProxy(cleanup, relayNew, SECRET_B, new Map([['tok-new', 'dev-2']]))
  const clientToNew = connectClient(cleanup, relayClientMod, proxyNew.url, 'tok-new')
  await clientToNew.connect()
  const poolNew = fakePool([
    { entryId: 'e-new', serverId: SRV_A, serverName: 'Host 0.4.0', serverUrl: proxyNew.url, client: clientToNew, createdAt: 1 },
  ])
  const clientHttpNew = await startHttpServer(cleanup, createClientHandler({
    admit: () => ({ peer: { id: 'owner' } }),
    getRowConfig: () => ({ role: 'client' }),
    pool: poolNew,
  }))

  const api = createRemoteWorkspaceApi((url, init) => fetch(`${clientHttpNew.url}${url}`, {
    ...init,
    headers: { ...(init?.headers ?? {}), ...sameOrigin(clientHttpNew.port) },
  }))
  const harness = createReactHarness()
  const uiLoader = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { RemoteWorkspaceModals } = uiLoader('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const { CompactRemoteDirectoryBrowser } = uiLoader('client/workspace-manage/CompactRemoteDirectoryBrowser.tsx')
  const statusNew = await (await fetch(`${clientHttpNew.url}/_dsh/zen-remote/client/remote-status`)).json()
  const storeNewUi = createFakeStatusStore({ ready: true, view: { ...statusNew, hasServersMap: true, asOf: 1 } })
  const tFn = makeTranslator('en')

  const renderCreate = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: [] }),
    useEnvironments: (sel) => sel([]),
    openSession: () => {},
    statusStore: storeNewUi,
    api,
    t: tFn,
    renderFactorySlot: undefined,
    initialRequest: { mode: 'create', serverId: SRV_A },
  })
  cleanup.add(() => harness.unmount('e3-create'))

  let tree = harness.settle('e3-create', renderCreate)
  const browseBtn = findNodes(tree, (n) => n.type === 'button' && /Choose folder|Browse/.test(textOf(n)))[0]
  assert.ok(browseBtn)
  browseBtn.props.onClick()
  tree = harness.settle('e3-create', renderCreate)

  const compactNode = findNodes(tree, (n) => n.type === CompactRemoteDirectoryBrowser)[0]
  assert.ok(compactNode, 'renders CompactRemoteDirectoryBrowser fallback when renderFactorySlot is absent')

  const renderFallback = () => CompactRemoteDirectoryBrowser(compactNode.props)
  cleanup.add(() => harness.unmount('e3-browser'))
  let browserTree = harness.settle('e3-browser', renderFallback)
  await waitFor(() => {
    browserTree = harness.settle('e3-browser', renderFallback)
    return textOf(browserTree).includes('seed-proj')
  }, { label: 'fallback lists real remote dir' })

  const newFolderToggle = findNodes(browserTree, (n) => n.type === 'button' && /New folder/.test(textOf(n)))[0]
  assert.ok(newFolderToggle)
  newFolderToggle.props.onClick()
  browserTree = harness.settle('e3-browser', renderFallback)

  const mkdirInput = findNodes(browserTree, (n) => n.type === 'input' && n.props.type === 'text' && n.props.placeholder)[0]
  assert.ok(mkdirInput)
  mkdirInput.props.onChange({ target: { value: 'e3-sub' } })
  browserTree = harness.settle('e3-browser', renderFallback)

  const mkdirForm = findNodes(browserTree, (n) => n.type === 'form')[0]
  mkdirForm.props.onSubmit({ preventDefault() {} })
  await waitFor(() => {
    browserTree = harness.settle('e3-browser', renderFallback)
    return fs.existsSync(path.join(rootNew, 'e3-sub')) && textOf(browserTree).includes('e3-sub')
  }, { label: 'fallback mkdir creates real directory' })

  const selectSub = findNodes(browserTree, (n) => n.type === 'button' && textOf(n).includes('e3-sub'))[0]
  assert.ok(selectSub)
  selectSub.props.onClick()
  browserTree = harness.settle('e3-browser', renderFallback)
  const openBtn = findNodes(browserTree, (n) => n.type === 'button' && textOf(n).trim() === 'Open')[0]
  assert.ok(openBtn)
  openBtn.props.onClick()

  tree = harness.settle('e3-create', renderCreate)
  const submitBtn = findNodes(tree, (n) => n.type === 'button' && n.props['data-variant'] === 'primary' && n.props.type === 'submit')[0]
  assert.ok(submitBtn)
  const createForm = findNodes(tree, (n) => n.type === 'form')[0]
  createForm.props.onSubmit({ preventDefault() {} })

  await waitFor(() => newHost.workspaces.size === 1, { label: 'workspace created on 0.4.0+ host' })
  const createdWs = [...newHost.workspaces.values()][0]
  assert.equal(createdWs.path, path.join(rootNew, 'e3-sub'))
  assert.equal(newStore.list().length, 1)
})

test('E4: delete modal stays locked in awaiting-follow-remove until merge-streams removes the zr~ row', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createShareStore } = await loadShareStore()
  const { createRelayHandler } = await loadRelayServer()
  const relayClientMod = await loadRelayClient()
  const { createClientHandler } = await loadClientRoutes()
  const { createRemoteFsLimiter } = await loadRemoteFs()
  const { installIntercept, createLocalOnlyGateway } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { toVirtual } = await loadVirtualId()

  const rootA = makeTempDir(cleanup, 'dsh-e4-')
  const wsDir = path.join(rootA, 'del-me')
  fs.mkdirSync(wsDir)
  const hostA = createHostController({ prefix: 'e4' })
  cleanup.add(() => hostA.closeAll())
  hostA.seedWorkspace({ workspaceId: 'ws-del', title: 'Delete Me', dirPath: wsDir, sessionIds: ['s-del'] })
  const storeA = createShareStore({ file: path.join(rootA, 'shares.json'), idleHours: 48 })
  storeA.share('s-del')

  const relayA = createRelayHandler({
    secret: SECRET_A,
    store: storeA,
    gateway: hostA.gateway,
    serverInfo: { serverId: SRV_A, serverName: () => 'Host A', dshVersion: '0.4.0-alpha.1' },
    getAllowRemoteWorkspaceManage: () => true,
    getRemoteWorkspaceRoots: () => [rootA],
    hasWorkspaceManageSupport: () => true,
    fsLimiter: createRemoteFsLimiter(4),
  })
  cleanup.add(() => relayA.closeAll('e4-stop'))
  const proxyA = await startRelayAuthProxy(cleanup, relayA, SECRET_A, new Map([['tok-e4', 'dev-e4']]))
  const clientA = connectClient(cleanup, relayClientMod, proxyA.url, 'tok-e4')
  await clientA.connect()

  const pool = fakePool([
    { entryId: 'e-a', serverId: SRV_A, serverName: 'Host A', serverUrl: proxyA.url, client: clientA, createdAt: 1 },
  ])
  const hostLocal = createHostController({ prefix: 'local-e4' })
  cleanup.add(() => hostLocal.closeAll())
  const rawGateway = {
    openWireStream: (...args) => hostLocal.gateway.wireStream.open(...args),
    dispatchRpc: (...args) => hostLocal.gateway.dispatchRpc(...args),
  }
  const intercept = installIntercept({ raw: rawGateway, pool, historyCache: createSessionHistoryCache(), prewarm: false })
  cleanup.add(() => intercept.uninstall())

  const virtWsId = toVirtual(SRV_A, 'ws-del')
  let projected = []
  const streamAcE4 = new AbortController()
  const wsIter = (await rawGateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, streamAcE4.signal))[Symbol.asyncIterator]()
  cleanup.add(() => {
    streamAcE4.abort()
    void wsIter.return?.()
  })
  void (async () => {
    try {
      while (true) {
        const step = await wsIter.next()
        if (step.done) break
        const f = step.value
        if (f.type === 'baseline' && Array.isArray(f.value?.items)) {
          projected = f.value.items
        } else if (f.type === 'upsert' && f.workspace) {
          projected = [...projected.filter((w) => w.workspaceId !== f.workspace.workspaceId), f.workspace]
        } else if (f.type === 'remove') {
          projected = projected.filter((w) => w.workspaceId !== f.workspaceId)
        }
      }
    } catch {
    }
  })()

  await waitFor(() => projected.some((w) => w.workspaceId === virtWsId), { label: 'projected contains ws-del' })

  for (const sub of hostA.wsSubscribers) sub.holdRemove = true
  hostA.setHoldRemoveFor('ws-del')

  const clientHttp = await startHttpServer(cleanup, createClientHandler({
    admit: () => ({ peer: { id: 'owner' } }),
    getRowConfig: () => ({ role: 'client' }),
    pool,
    virtualizeWorkspaceId: (sid, rawId) => intercept.virtualizeWorkspaceId(sid, rawId),
  }))
  const status = await (await fetch(`${clientHttp.url}/_dsh/zen-remote/client/remote-status`)).json()
  const storeUi = createFakeStatusStore({ ready: true, view: { ...status, hasServersMap: true, asOf: 1 } })
  const harness = createReactHarness()
  const uiLoader = createTsLoader({
    react: harness.fakeReact,
    'react/jsx-runtime': harness.fakeJsxRuntime,
  })
  const { createRemoteWorkspaceApi } = uiLoader('client-data/workspace-manage.ts')
  const { RemoteWorkspaceModals } = uiLoader('client/workspace-manage/RemoteWorkspaceModals.tsx')
  const api = createRemoteWorkspaceApi((url, init) => fetch(`${clientHttp.url}${url}`, {
    ...init,
    headers: { ...(init?.headers ?? {}), ...sameOrigin(clientHttp.port) },
  }))
  const tFn = makeTranslator('en')
  const renderDelete = () => RemoteWorkspaceModals({
    useWorkspaces: (sel) => sel({ items: projected }),
    useEnvironments: (sel) => sel([]),
    openSession: () => {},
    statusStore: storeUi,
    api,
    t: tFn,
    deleteFollowTimeoutMs: 5000,
    initialRequest: { mode: 'delete', workspaceId: virtWsId, serverId: SRV_A },
  })
  cleanup.add(() => harness.unmount('e4-del'))

  let tree = harness.settle('e4-del', renderDelete)
  const confirmBtn = findNodes(tree, (n) => n.type === 'button' && n.props['data-variant'] === 'danger')[0]
  assert.ok(confirmBtn)
  confirmBtn.props.onClick()

  await waitFor(() => hostA.workspaces.has('ws-del') === false, { label: 'Host A deleted ws-del' })
  await flushAsync(20)

  tree = harness.settle('e4-del', renderDelete)
  assert.equal(projected.some((w) => w.workspaceId === virtWsId), true)
  const modalNode = findNodes(tree, (n) => n.props?.dialogProps?.['data-zen-remote'] === 'ws-manage-modal')[0]
  assert.ok(modalNode, 'modal must remain open while projected list still holds ghost row')
  assert.equal(modalNode.props.closeDisabled, true)
  assert.match(textOf(tree), /Syncing remote deletion/)

  hostA.releaseHeldRemoves()
  await waitFor(() => projected.some((w) => w.workspaceId === virtWsId) === false, { label: 'merge-streams removed ws-del' })
  tree = harness.settle('e4-del', renderDelete)
  assert.equal(tree, null)
})

test('E5: PWA NAV_CACHE >= v7, real Service Worker caches rewritten shell, hits NAV_CACHE, and live flip updates remote-status', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createClientHandler } = await loadClientRoutes()
  const swText = fs.readFileSync(path.join(ROOT, 'pwa', 'sw.js'), 'utf8')
  const match = /const NAV_CACHE = 'dsh-mobile-pwa-nav-v(\d+)'/.exec(swText)
  assert.ok(match && Number(match[1]) >= 7, `expected NAV_CACHE >= v7, got ${match?.[0]}`)
  const navCacheName = `dsh-mobile-pwa-nav-v${match[1]}`

  let allowManage = true
  const statusHandler = createClientHandler({
    admit: () => ({ peer: { id: 'owner' } }),
    getRowConfig: () => ({ role: 'host' }),
    remoteStatusOnly: true,
    getAllowRemoteWorkspaceManage: () => allowManage,
  })
  const bootGraph = {
    rev: 'rev-e5-1',
    entries: [{ id: 'dsh-zen-remote', rev: 'abc12345', url: '/plugins/??dsh-zen-remote/client.js&rev=abc12345' }],
    batches: [{ phase: 'boot', url: '/plugins/??dsh-zen-remote/client.js&rev=abc12345', rev: 'abc12345', entries: ['dsh-zen-remote'] }],
  }
  const upstreamHtml = `<!doctype html><html><head><script>globalThis["__DSH_DIRECTORY_PICKER_BACKEND__"] = {"kind":"native"}</script><script>globalThis["__DSH_BOOT__"] = ${JSON.stringify(bootGraph)}</script><script type="module" src="/assets/index-HashOne1.js"></script></head><body><div id="root"></div><div id="dsh-zen-boot"></div></body></html>`
  const upstream = await startHttpServer(cleanup, async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
    if (pathname === '/_dsh/zen-remote/client/remote-status') {
      await statusHandler(req, res)
      return
    }
    if (pathname === '/assets/index-HashOne1.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end('export default {}')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(upstreamHtml)
  })
  const { port: gwPort, url: gwUrl } = await startGatewayChild(cleanup, upstream.port, { LAN_GATE_RELAY_SECRET: SECRET_A })
  const { cookie } = await pairDevice(gwPort, 'e5-cache-phone')

  const swTimers = new Set()
  cleanup.add(() => {
    for (const handle of swTimers) clearTimeout(handle)
    swTimers.clear()
  })
  const cacheStores = new Map()
  const listeners = {}
  const navGatewayStatuses = []
  const keyOf = (reqOrKey) => (typeof reqOrKey === 'string' ? reqOrKey : reqOrKey.url)
  const caches = {
    open: async (name) => {
      if (!cacheStores.has(name)) cacheStores.set(name, new Map())
      const store = cacheStores.get(name)
      return {
        match: async (reqOrKey) => {
          const value = store.get(keyOf(reqOrKey))
          return value instanceof Response ? value.clone() : value
        },
        put: async (reqOrKey, res) => { store.set(keyOf(reqOrKey), res) },
        delete: async (reqOrKey) => store.delete(keyOf(reqOrKey)),
        keys: async () => Array.from(store.keys(), (u) => ({ url: u })),
        addAll: async () => {},
      }
    },
    keys: async () => Array.from(cacheStores.keys()),
    delete: async (name) => cacheStores.delete(name),
  }
  const swFetch = async (req) => {
    const reqUrl = typeof req === 'string' ? req : req.url
    const reqHeaders = req && typeof req === 'object' && req.headers ? Object.fromEntries(new Headers(req.headers).entries()) : {}
    const res = await fetch(reqUrl, {
      method: (req && typeof req === 'object' && req.method) || 'GET',
      headers: { ...reqHeaders, ...REMOTE_HEADERS, cookie },
    })
    if (new URL(reqUrl).pathname === '/') navGatewayStatuses.push(res.status)
    return res
  }
  const self = {
    location: { origin: gwUrl },
    skipWaiting() {},
    clients: { claim() {}, matchAll: async () => [] },
    addEventListener: (type, fn) => { listeners[type] = fn },
  }
  const context = vm.createContext({
    self,
    caches,
    fetch: swFetch,
    URL,
    Set,
    Headers,
    Response,
    Request,
    console,
    ReadableStream,
    TextEncoder,
    setTimeout: (fn, ms, ...args) => {
      const handle = setTimeout((...cbArgs) => {
        swTimers.delete(handle)
        return fn(...cbArgs)
      }, ms, ...args)
      swTimers.add(handle)
      return handle
    },
    clearTimeout: (handle) => {
      swTimers.delete(handle)
      clearTimeout(handle)
    },
  })
  vm.runInContext(swText, context, { filename: 'sw.js' })
  const dispatchSwFetch = async (req) => {
    let respondedWith
    const waitPromises = []
    listeners.fetch({
      request: req,
      respondWith: (p) => { respondedWith = Promise.resolve(p) },
      waitUntil: (p) => { waitPromises.push(Promise.resolve(p)) },
    })
    if (typeof listeners.message === 'function') {
      listeners.message({ data: { type: 'dsh-pwa-shell-ready' }, waitUntil: () => {} })
    }
    const res = await respondedWith
    await Promise.all(waitPromises)
    return res
  }

  const nav1 = await dispatchSwFetch({ method: 'GET', url: `${gwUrl}/`, mode: 'navigate' })
  assert.equal(nav1.status, 200)
  const nav1Html = await nav1.text()
  assert.ok(nav1Html.includes('{"kind":"browse"}'))
  assert.equal(/allowRemoteWorkspaceManage|workspaceManage/.test(nav1Html), false)
  const navStore = cacheStores.get(navCacheName)
  const cachedShell = navStore?.get('/__dsh_app_shell__')
  assert.ok(cachedShell, 'SW populated NAV_CACHE with rewritten shell')
  const cachedText = await cachedShell.clone().text()
  assert.ok(cachedText.includes('{"kind":"browse"}'))
  assert.equal(/allowRemoteWorkspaceManage|workspaceManage/.test(cachedText), false)
  const navCountAfterWarm = navGatewayStatuses.length
  assert.ok(navCountAfterWarm >= 1)

  const st1 = await (await dispatchSwFetch({ method: 'GET', url: `${gwUrl}/_dsh/zen-remote/client/remote-status`, mode: 'cors' })).json()
  assert.equal(st1.workspaceManage, true)

  allowManage = false
  const nav2 = await dispatchSwFetch({ method: 'GET', url: `${gwUrl}/`, mode: 'navigate' })
  assert.equal(nav2.headers.get('X-DSH-SW-Shell'), '1')
  assert.equal(nav2.headers.get('X-DSH-SW-Cache'), 'cached')
  assert.equal(navGatewayStatuses.at(-1), 304, 'gateway validated cached shell with 304 Not Modified')
  const nav2Html = await nav2.text()
  assert.ok(nav2Html.includes('{"kind":"browse"}'))
  assert.equal(/allowRemoteWorkspaceManage|workspaceManage/.test(nav2Html), false)
  const st2 = await (await dispatchSwFetch({ method: 'GET', url: `${gwUrl}/_dsh/zen-remote/client/remote-status`, mode: 'cors' })).json()
  assert.equal(st2.workspaceManage, false)
  assert.equal(cacheStores.get('dsh-mobile-pwa-runtime-v4')?.has(`${gwUrl}/_dsh/zen-remote/client/remote-status`) ?? false, false)

  allowManage = true
  const st3 = await (await dispatchSwFetch({ method: 'GET', url: `${gwUrl}/_dsh/zen-remote/client/remote-status`, mode: 'cors' })).json()
  assert.equal(st3.workspaceManage, true)
  const nav3 = await dispatchSwFetch({ method: 'GET', url: `${gwUrl}/`, mode: 'navigate' })
  assert.equal(nav3.headers.get('X-DSH-SW-Shell'), '1')
  assert.equal(nav3.headers.get('X-DSH-SW-Cache'), 'cached')
  assert.equal(navGatewayStatuses.at(-1), 304)
})

test('A2: real gateway rejects HTTP path-traversal smuggling on relay prefix before reaching upstream', async (t) => {
  const cleanup = createCleanupStack(t)
  let upstreamHits = 0
  const upstream = await startHttpServer(cleanup, (req, res) => {
    upstreamHits += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  const { port: gwPort } = await startGatewayChild(cleanup, upstream.port, { LAN_GATE_RELAY_SECRET: SECRET_A })
  const { token } = await pairDesktop(gwPort, 'a2-smuggler')

  for (const badPath of [
    '/_dsh/zen-remote/relay/../../api/directoryPicker/list',
    '/_dsh/zen-remote/relay/%2e%2e/%2e%2e/api/directoryPicker/list',
    '/_dsh/zen-remote/relay/v1/fs%2flist',
    '/_dsh/zen-remote/relay/v1/fs%00/list',
  ]) {
    const res = await rawHttpRequest(gwPort, 'POST', badPath, {
      ...REMOTE_HEADERS,
      authorization: `Bearer ${token}`,
    })
    assert.ok(res.status === 400 || res.status === 403, `expected 400/403 for ${badPath}, got ${res.status}`)
  }
  assert.equal(upstreamHits, 0)
})

test('A4: concurrency semaphore returns 429/unavailable under stalled dirs and abort releases without unhandled rejections', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createRemoteFsLimiter, listRemoteDirectory, RemoteFsError } = await loadRemoteFs()
  const { createRemoteConnectionGuard } = await loadHttp()
  const rootDir = makeTempDir(cleanup, 'dsh-a4-')
  const limiter = createRemoteFsLimiter(2)

  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  cleanup.add(() => process.off('unhandledRejection', onUnhandled))

  const closeStarted = makeDeferred()
  const stalledClose = makeDeferred()
  const opendirGate = makeDeferred()
  const stalledFs = {
    async opendir() {
      await opendirGate.promise
      return {
        async read() { return null },
        async close() {
          closeStarted.resolve()
          return stalledClose.promise
        },
      }
    },
    async stat() { return { isDirectory: () => true } },
    async lstat() { return { isDirectory: () => true, isSymbolicLink: () => false } },
    async realpath(p) { return p },
    async mkdir() {},
  }

  const ac1 = new AbortController()
  const ac2 = new AbortController()
  const p1 = listRemoteDirectory(rootDir, { allowedRoots: [], platform: process.platform, homeDir: rootDir, timeoutMs: 5000 }, { fs: stalledFs, limiter, signal: ac1.signal })
  const p2 = listRemoteDirectory(rootDir, { allowedRoots: [], platform: process.platform, homeDir: rootDir, timeoutMs: 5000 }, { fs: stalledFs, limiter, signal: ac2.signal })
  await waitFor(() => limiter.active === 2, { label: 'two active stalled ops' })

  await assert.rejects(
    listRemoteDirectory(rootDir, { allowedRoots: [], platform: process.platform, homeDir: rootDir, timeoutMs: 5000 }, { fs: stalledFs, limiter }),
    (err) => err instanceof RemoteFsError && err.code === 'too-many-invokes',
  )

  const guard = createRemoteConnectionGuard({
    admit: () => ({ ok: true }),
    getWorkspaceManagePolicy: () => ({ allow: true, roots: [], homeDir: rootDir, platform: process.platform }),
    fsLimiter: limiter,
  })
  const guardSrv = await startHttpServer(cleanup, (req, res) => guard(req, res, async () => {
    res.writeHead(404)
    res.end()
  }))
  const saturatedHttp = await postJson(guardSrv.url, '/api/directoryPicker/list', typertBody('r-sat', { path: rootDir }), {
    'x-zen-remote-via': 'gateway',
    ...sameOrigin(guardSrv.port),
  })
  assert.equal(saturatedHttp.status, 200)
  assert.equal(saturatedHttp.json.result.ok, false)
  assert.equal(saturatedHttp.json.result.error.code, 'directory-picker/unavailable')

  let tickFired = false
  setImmediate(() => { tickFired = true })
  await flushAsync(2)
  assert.equal(tickFired, true)

  ac1.abort()
  await assert.rejects(p1)
  opendirGate.resolve()
  await closeStarted.promise
  ac2.abort()
  await assert.rejects(p2)
  await waitFor(() => limiter.active === 0, { label: 'limiter drained after abort' })
  stalledClose.reject(new Error('late close failure'))
  await flushAsync(4)
  assert.equal(unhandled.length, 0)
})

test('A6: allowlist symlink escape filtered and rejected across fs/list, fs/mkdir, create, edit while legacy folder stays removable', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createShareStore } = await loadShareStore()
  const { createRelayHandler } = await loadRelayServer()
  const { createRemoteFsLimiter } = await loadRemoteFs()

  const base = makeTempDir(cleanup, 'dsh-a6-')
  const allowedRoot = path.join(base, 'allowed')
  const allowedSub = path.join(allowedRoot, 'safe-proj')
  const outsideDir = path.join(base, 'outside-secret')
  const legacyDir = path.join(base, 'legacy-outside')
  const escapeLink = path.join(allowedRoot, 'escape-link')
  fs.mkdirSync(allowedSub, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  fs.mkdirSync(legacyDir, { recursive: true })
  fs.symlinkSync(outsideDir, escapeLink, 'dir')

  const host = createHostController({ prefix: 'a6' })
  cleanup.add(() => host.closeAll())
  host.seedWorkspace({ workspaceId: 'ws-legacy', title: 'Legacy', dirPath: legacyDir, sessionIds: ['s-leg'] })
  const store = createShareStore({ file: path.join(base, 'shares.json'), idleHours: 48 })
  store.share('s-leg')

  const relay = createRelayHandler({
    secret: SECRET_A,
    store,
    gateway: host.gateway,
    serverInfo: { serverId: SRV_A, serverName: () => 'Host A6', dshVersion: '0.4.0-alpha.1' },
    getAllowRemoteWorkspaceManage: () => true,
    getRemoteWorkspaceRoots: () => [allowedRoot],
    hasWorkspaceManageSupport: () => true,
    fsLimiter: createRemoteFsLimiter(4),
  })
  cleanup.add(() => relay.closeAll('a6-stop'))
  const proxy = await startRelayAuthProxy(cleanup, relay, SECRET_A, new Map([['tok-a6', 'dev-a6']]))
  const headers = { authorization: 'Bearer tok-a6' }

  const listing = await postJson(proxy.url, '/_dsh/zen-remote/relay/v1/fs/list', { path: allowedRoot, includeHidden: true }, headers)
  assert.equal(listing.status, 200)
  const names = listing.json.listing.entries.map((e) => e.name)
  assert.equal(names.includes('safe-proj'), true)
  assert.equal(names.includes('escape-link'), false)

  const listEscape = await postJson(proxy.url, '/_dsh/zen-remote/relay/v1/fs/list', { path: escapeLink }, headers)
  assert.equal(listEscape.json.ok, false)
  assert.equal(listEscape.json.error.code, 'directory-picker/unreadable')

  const mkdirEscape = await postJson(proxy.url, '/_dsh/zen-remote/relay/v1/fs/mkdir', { path: escapeLink, name: 'pwn' }, headers)
  assert.equal(mkdirEscape.json.ok, false)
  assert.equal(fs.existsSync(path.join(outsideDir, 'pwn')), false)

  const createEscape = await postJson(proxy.url, '/_dsh/zen-remote/relay/v1/workspaces/create', { path: escapeLink }, headers)
  assert.equal(createEscape.json.ok, false)
  assert.equal(host.workspaces.size, 1)

  const editAddEscape = await postJson(proxy.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    workspaceId: 'ws-legacy',
    resources: [{ kind: 'dir', path: legacyDir }, { kind: 'dir', path: escapeLink }],
  }, headers)
  assert.equal(editAddEscape.json.ok, false)
  assert.equal(editAddEscape.json.foldersUpdated, false)

  const renameKeepLegacy = await postJson(proxy.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    workspaceId: 'ws-legacy',
    title: 'Legacy Renamed',
  }, headers)
  assert.equal(renameKeepLegacy.status, 200)
  assert.equal(renameKeepLegacy.json.renamed, true)

  const removeLegacy = await postJson(proxy.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    workspaceId: 'ws-legacy',
    resources: [{ kind: 'dir', path: allowedSub }],
  }, headers)
  assert.equal(removeLegacy.status, 200)
  assert.equal(removeLegacy.json.foldersUpdated, true)
  assert.equal(host.environments.get('env-ws-legacy').resources[0].path, allowedSub)
})

test('A7: real gateway device revocation and live capability drop abort access immediately', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createShareStore } = await loadShareStore()
  const { createRelayHandler } = await loadRelayServer()
  const relayClientMod = await loadRelayClient()
  const { createRemoteFsLimiter } = await loadRemoteFs()

  const rootDir = makeTempDir(cleanup, 'dsh-a7-')
  const host = createHostController({ prefix: 'a7' })
  cleanup.add(() => host.closeAll())
  const store = createShareStore({ file: path.join(rootDir, 'shares.json'), idleHours: 48 })
  let allowManage = true
  const relay = createRelayHandler({
    secret: SECRET_A,
    store,
    gateway: host.gateway,
    serverInfo: { serverId: SRV_A, serverName: () => 'Host A7', dshVersion: '0.4.0-alpha.1' },
    getAllowRemoteWorkspaceManage: () => allowManage,
    getRemoteWorkspaceRoots: () => [rootDir],
    hasWorkspaceManageSupport: () => true,
    fsLimiter: createRemoteFsLimiter(4),
  })
  cleanup.add(() => relay.closeAll('a7-stop'))
  const upstream = await startHttpServer(cleanup, relay)
  const { port: gwPort, url: gwUrl } = await startGatewayChild(cleanup, upstream.port, { LAN_GATE_RELAY_SECRET: SECRET_A })
  const paired = await pairDesktop(gwPort, 'a7-client')
  const client = connectClient(cleanup, relayClientMod, gwUrl, paired.token, {
    extraHeaders: REMOTE_HEADERS,
    infoRefreshMs: 50,
  })
  await client.connect()
  assert.ok(client.handshakeInfo.capabilities.includes('workspace/manage'))

  allowManage = false
  await waitFor(
    () => !client.handshakeInfo.capabilities.includes('workspace/manage')
      && !client.handshakeInfo.capabilities.includes('directory-picker/browse'),
    { label: 'live capability drop via infoRefreshMs' },
  )
  const blockedByFlip = await client.fsList({ path: rootDir })
  assert.equal(blockedByFlip.status, 403)
  assert.equal(blockedByFlip.body.error.code, 'forbidden-method')

  allowManage = true
  await waitFor(
    () => client.handshakeInfo.capabilities.includes('workspace/manage'),
    { label: 'live capability restore via infoRefreshMs' },
  )

  const followIter = (await client.openStream('workspace', 'follow', {}))[Symbol.asyncIterator]()
  const baseline = await followIter.next()
  assert.equal(baseline.done, false)

  const revokeRes = await gwRequest(gwPort, {
    method: 'POST',
    path: '/lan-gate/action',
    body: { action: 'revoke', id: paired.id },
  })
  assert.equal(revokeRes.status, 200)

  await assert.rejects(
    client.fsList({ path: rootDir }),
    (err) => err?.code === 'revoked' || err?.status === 401,
  )
  await followIter.return?.()
  const postRevoke = await postJson(gwUrl, '/_dsh/zen-remote/relay/v1/workspaces/create', { path: rootDir }, {
    ...REMOTE_HEADERS,
    authorization: `Bearer ${paired.token}`,
  })
  assert.equal(postRevoke.status, 401)
  assert.equal(host.workspaces.size, 0)
})

test('A8: relay-workspace truncates real directory listing at maxEntries with truncated=true', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createRelayWorkspaceHandler } = await loadRelayWorkspace()
  const { createShareStore } = await loadShareStore()
  const { createRemoteFsLimiter } = await loadRemoteFs()

  const rootDir = makeTempDir(cleanup, 'dsh-a8-')
  for (let i = 0; i < 120; i += 1) {
    fs.mkdirSync(path.join(rootDir, `dir-${String(i).padStart(3, '0')}`))
  }

  const host = createHostController({ prefix: 'a8' })
  cleanup.add(() => host.closeAll())
  const store = createShareStore({ file: path.join(rootDir, 'shares.json'), idleHours: 48 })
  const handleWs = createRelayWorkspaceHandler({
    prefix: '/_dsh/zen-remote/relay',
    gateway: host.gateway,
    store,
    getPolicy: () => ({ allow: true, allowedRoots: [rootDir], platform: process.platform, homeDir: rootDir, maxEntries: 50 }),
    fsLimiter: createRemoteFsLimiter(4),
    readBody: async (req) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    },
    sendJson: (res, status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    },
    acquireInvokeSlot: () => () => {},
  })
  const srv = await startHttpServer(cleanup, async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
    const handled = await handleWs(req, res, pathname)
    if (!handled) {
      res.writeHead(404)
      res.end()
    }
  })

  const res = await postJson(srv.url, '/_dsh/zen-remote/relay/v1/fs/list', { path: rootDir, includeHidden: true })
  assert.equal(res.status, 200)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.listing.entries.length, 50)
  assert.equal(res.json.listing.truncated, true)
})

test('A10: __proto__, constructor, prototype, and RTL bidi folder names round-trip without prototype pollution', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createShareStore } = await loadShareStore()
  const { createRelayHandler } = await loadRelayServer()
  const relayClientMod = await loadRelayClient()
  const { createClientHandler } = await loadClientRoutes()
  const { createRemoteFsLimiter } = await loadRemoteFs()

  const rootDir = makeTempDir(cleanup, 'dsh-a10-')
  const specialNames = ['__proto__', 'constructor', 'prototype', 'safe\u202etxt']
  const host = createHostController({ prefix: 'a10' })
  cleanup.add(() => host.closeAll())
  const store = createShareStore({ file: path.join(rootDir, 'shares.json'), idleHours: 48 })
  const relay = createRelayHandler({
    secret: SECRET_A,
    store,
    gateway: host.gateway,
    serverInfo: { serverId: SRV_A, serverName: () => 'Host A10', dshVersion: '0.4.0-alpha.1' },
    getAllowRemoteWorkspaceManage: () => true,
    getRemoteWorkspaceRoots: () => [rootDir],
    hasWorkspaceManageSupport: () => true,
    fsLimiter: createRemoteFsLimiter(4),
  })
  cleanup.add(() => relay.closeAll('a10-stop'))
  const proxy = await startRelayAuthProxy(cleanup, relay, SECRET_A, new Map([['tok-a10', 'dev-a10']]))
  const client = connectClient(cleanup, relayClientMod, proxy.url, 'tok-a10')
  await client.connect()
  const pool = fakePool([
    { entryId: 'e-a10', serverId: SRV_A, serverName: 'Host A10', serverUrl: proxy.url, client, createdAt: 1 },
  ])
  const clientHttp = await startHttpServer(cleanup, createClientHandler({
    admit: () => ({ peer: { id: 'owner' } }),
    getRowConfig: () => ({ role: 'client' }),
    pool,
  }))

  for (const name of specialNames) {
    const mk = await postJson(clientHttp.url, `/_dsh/zen-remote/client/servers/${SRV_A}/fs/mkdir`, { path: rootDir, name }, sameOrigin(clientHttp.port))
    assert.equal(mk.status, 200, `mkdir failed for ${JSON.stringify(name)}`)
    assert.equal(mk.json.path, path.join(rootDir, name))
  }

  const list = await postJson(clientHttp.url, `/_dsh/zen-remote/client/servers/${SRV_A}/fs/list`, { path: rootDir, includeHidden: true }, sameOrigin(clientHttp.port))
  assert.equal(list.status, 200)
  const listedNames = list.json.listing.entries.map((e) => e.name)
  for (const name of specialNames) {
    assert.equal(listedNames.includes(name), true, `missing ${JSON.stringify(name)}`)
  }
  for (const entry of list.json.listing.entries) {
    assert.equal(Object.getPrototypeOf(entry), Object.prototype)
  }
  assert.equal(({}).polluted, undefined)
  assert.equal(Object.prototype.polluted, undefined)

  const wsCreate = await postJson(clientHttp.url, `/_dsh/zen-remote/client/servers/${SRV_A}/workspaces/create`, {
    path: path.join(rootDir, '__proto__'),
    title: 'safe\u202etitle',
  }, sameOrigin(clientHttp.port))
  assert.equal(wsCreate.status, 200)
  assert.equal(wsCreate.json.workspace.title, 'safe\u202etitle')
  assert.equal(Object.getPrototypeOf(wsCreate.json.workspace), Object.prototype)

  if (process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0)) {
    const locked = path.join(rootDir, 'no-read')
    fs.mkdirSync(locked)
    fs.chmodSync(locked, 0o000)
    cleanup.add(() => {
      try { fs.chmodSync(locked, 0o755) } catch {}
    })
    const lockedList = await postJson(clientHttp.url, `/_dsh/zen-remote/client/servers/${SRV_A}/fs/list`, { path: locked }, sameOrigin(clientHttp.port))
    assert.equal(lockedList.json.ok, false)
    assert.equal(lockedList.json.error.code, 'directory-picker/unreadable')
  }
})
