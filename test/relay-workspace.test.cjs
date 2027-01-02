'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const { Readable } = require('node:stream')
const { pathToFileURL } = require('node:url')
const { createCleanupStack } = require('./helpers/cleanup.cjs')
const { waitFor } = require('./helpers/wait.cjs')
const { startGateway, pairDevice, pairDesktop, stopAll, REMOTE_HEADERS } = require('./util.cjs')

const ROOT = path.join(__dirname, '..')
const loadHttp = () => import(pathToFileURL(path.join(ROOT, 'lib', 'http.js')).href)
const loadRelay = () => import(pathToFileURL(path.join(ROOT, 'lib', 'relay-server.js')).href)
const loadShareStore = () => import(pathToFileURL(path.join(ROOT, 'lib', 'share-store.js')).href)
const loadRemoteFs = () => import(pathToFileURL(path.join(ROOT, 'lib', 'remote-fs.js')).href)
const loadClientRoutes = () => import(pathToFileURL(path.join(ROOT, 'lib', 'client-routes.js')).href)

const SECRET = 'a1b2c3d4'.repeat(8)
const RELAY_AUTH = {
  'x-zen-remote-secret': SECRET,
  'x-zen-remote-via': 'gateway',
  'x-zen-remote-role': 'desktop-client',
  'x-zen-remote-device': 'dev-test-1',
}
const VIA = { 'x-zen-remote-via': 'gateway' }

function makeTempDir(cleanup, prefix = 'dsh-relay-ws-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanup.rmTempDir(raw)
  return fs.realpathSync.native(raw)
}

async function startServer(cleanup, handler) {
  let activeHandlers = 0
  const server = http.createServer((req, res) => {
    activeHandlers += 1
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: String(err) }))
      } else {
        res.end()
      }
    }).finally(() => {
      activeHandlers -= 1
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
  return { server, port, url: `http://127.0.0.1:${port}`, getActiveHandlers: () => activeHandlers }
}

async function sendJson(url, reqPath, { method = 'POST', headers = {}, body } = {}) {
  const hasBody = body !== undefined
  const payload = hasBody ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
  const res = await fetch(`${url}${reqPath}`, {
    method,
    headers: {
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: payload,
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

function loadGatewayHtmlHelpers() {
  const source = fs.readFileSync(path.join(ROOT, 'lan-gate-server.cjs'), 'utf8')
  const start = source.indexOf('var DIRECTORY_PICKER_BACKEND_RE =')
  const end = source.indexOf('// ---- push ')
  const relayStart = source.indexOf('function relayPathOk(url)')
  const relayEnd = source.indexOf('const PAIR_CODE_TTL_MS =')
  const tagStart = source.indexOf('function findHtmlTagEnd(text, from)')
  const tagEnd = source.indexOf('const MANIFEST_LINK =')
  assert.ok(start > 0 && end > start, 'found rewriteDirectoryPickerBackend/injectHtml')
  assert.ok(relayStart > 0 && relayEnd > relayStart, 'found relayPathOk')
  assert.ok(tagStart > 0 && tagEnd > tagStart, 'found html tag helpers')

  const sandbox = {
    URL,
    String,
    RegExp,
    JSON,
    Buffer,
    RELAY_PREFIX: '/_dsh/zen-remote/relay/',
    SPA_ROOT_RE: /id=["']root["']/,
    UUID_POLYFILL: '',
    MANIFEST_LINK: '<link rel="manifest" href="/pwa/manifest.json">',
    FAVICON_LINK: '<link rel="icon" href="/pwa/icons/icon.svg" type="image/svg+xml">',
    THEME_META: '',
    APPLE_META: '',
    APPLE_TOUCH: '',
    rememberBootManifestFromHtml() {},
    injectDeviceAttr(html) { return html },
    coverViewport(html) { return html },
    injectBootShell(html) { return html },
    esc(v) { return String(v) },
    pwaBoot(lang, viaGateway) { return `<script>window.__DSH_PWA__={lang:${JSON.stringify(lang)},viaGateway:${viaGateway === true}}</script>` },
    hashText(text) { return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16) },
    RAW_TEXT_TAG: { script: true, style: true, title: true, textarea: true },
    FOREIGN_ROOT_TAG: { svg: true, math: true },
    readHtmlAttr(attrs, name) {
      const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(String(attrs || ''))
      return m ? (m[1] ?? m[2] ?? m[3] ?? '') : ''
    },
  }
  const snippet = [
    source.slice(relayStart, relayEnd),
    source.slice(tagStart, tagEnd),
    source.slice(start, end),
  ].join('\n')
  vm.runInNewContext(snippet, sandbox)
  const actualDigestLine = /function pwaBootDigest[\s\S]*?\n\}/.exec(source)
  assert.ok(actualDigestLine, 'found pwaBootDigest in lan-gate-server.cjs')
  vm.runInNewContext(actualDigestLine[0], sandbox)
  return sandbox
}

test('lan-gate injectHtml rewrites picker backend only for viaGateway=true, updates digest, and bumps NAV_CACHE to v7', () => {
  const helpers = loadGatewayHtmlHelpers()
  const baseHtml = (assignment) =>
    `<!doctype html><html><head><title>DSH</title><script>${assignment}</script></head><body><div id="root"></div></body></html>`

  const nativeDouble = 'globalThis["__DSH_DIRECTORY_PICKER_BACKEND__"] = {"kind":"native"}'
  const rewritten = helpers.injectHtml(baseHtml(nativeDouble), 'phone', 'en', '', '/', true)
  assert.ok(
    rewritten.includes('globalThis["__DSH_DIRECTORY_PICKER_BACKEND__"] = {"kind":"browse"}'),
    'viaGateway=true rewrites native to browse',
  )
  assert.ok(!rewritten.includes('"native"'))
  assert.ok(!rewritten.includes('allowRemoteWorkspaceManage'), 'volatile config never baked into HTML')
  assert.ok(!rewritten.includes('hostHome'), 'hostHome never baked into HTML')

  const direct = helpers.injectHtml(baseHtml(nativeDouble), 'phone', 'en', '', '/', false)
  assert.ok(direct.includes(nativeDouble), 'direct local request keeps native untouched')

  const singleQuoted = "globalThis['__DSH_DIRECTORY_PICKER_BACKEND__']  =  { 'kind' : 'native' }"
  const rewrittenSingle = helpers.injectHtml(baseHtml(singleQuoted), 'desktop', 'zh', '', '/', true)
  assert.ok(
    rewrittenSingle.includes("globalThis['__DSH_DIRECTORY_PICKER_BACKEND__']  =  { 'kind' : 'browse' }"),
    'tolerates whitespace and single quotes even for desktop kind via gateway',
  )

  const alreadyBrowse = 'globalThis["__DSH_DIRECTORY_PICKER_BACKEND__"] = {"kind":"browse"}'
  assert.equal(
    helpers.injectHtml(baseHtml(alreadyBrowse), 'phone', 'en', '', '/', true).includes(alreadyBrowse),
    true,
    'already browse stays unchanged',
  )

  const proseOnly = `<!doctype html><html><head></head><body><p>${nativeDouble}</p><script src="/app.js"></script><script>const x = 1</script></body></html>`
  const proseOut = helpers.injectHtml(proseOnly, 'phone', 'en', '', '/', true)
  assert.ok(proseOut.includes(`<p>${nativeDouble}</p>`), 'never corrupts non-script HTML prose')

  assert.notEqual(
    helpers.pwaBootDigest('en', true),
    helpers.pwaBootDigest('en', false),
    'pwaBootDigest distinguishes viaGateway=true vs false',
  )
  const swSource = fs.readFileSync(path.join(ROOT, 'pwa', 'sw.js'), 'utf8')
  assert.match(swSource, /const NAV_CACHE = 'dsh-mobile-pwa-nav-v7'/)
})

test('A2: real gateway proxy keeps direct upstream native, rewrites proxied HTML to browse, and rejects relay path traversal', async (t) => {
  const cleanup = createCleanupStack(t)
  const upstreamHtml = '<!doctype html><html><head><title>DSH</title><script>globalThis["__DSH_DIRECTORY_PICKER_BACKEND__"] = {"kind":"native"}</script></head><body><div id="root"></div></body></html>'
  const upstream = await startServer(cleanup, (req, res) => {
    if (req.url === '/api/directoryPicker/list') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ reached: 'upstream-api' }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(upstreamHtml)
  })
  const gw = startGateway(0, upstream.port, { LAN_GATE_RELAY_SECRET: SECRET })
  cleanup.add(() => stopAll(null, gw.child))
  const gwPort = await gw.ready

  const directRes = await fetch(`${upstream.url}/`)
  const directText = await directRes.text()
  assert.ok(directText.includes('{"kind":"native"}'), 'direct upstream stays native')

  const { cookie: webCookie } = await pairDevice(gwPort, 'web-picker-test')
  const proxiedRes = await fetch(`http://127.0.0.1:${gwPort}/`, {
    headers: { ...REMOTE_HEADERS, cookie: webCookie, accept: 'text/html' },
  })
  assert.equal(proxiedRes.status, 200)
  const proxiedHtml = await proxiedRes.text()
  assert.ok(proxiedHtml.includes('{"kind":"browse"}'), 'gateway proxy rewrites picker backend to browse')

  const helpers = loadGatewayHtmlHelpers()
  assert.equal(helpers.relayPathOk('/_dsh/zen-remote/relay/../../api/directoryPicker/list'), false)
  assert.equal(helpers.relayPathOk('/_dsh/zen-remote/relay/%2e%2e/%2e%2e/api/directoryPicker/list'), false)
  assert.equal(helpers.relayPathOk('/_dsh/zen-remote/relay/v1/fs/list'), true)

  const { token: desktopToken } = await pairDesktop(gwPort, 'desktop-traversal')
  for (const badPath of [
    '/_dsh/zen-remote/relay/../../api/directoryPicker/list',
    '/_dsh/zen-remote/relay/%2e%2e/%2e%2e/api/directoryPicker/list',
  ]) {
    const rawRes = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: gwPort,
        method: 'GET',
        path: badPath,
        headers: { ...REMOTE_HEADERS, authorization: `Bearer ${desktopToken}` },
      }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(rawRes.status, 403, `gateway rejects ${badPath}`)
  }
})

test('PWA via guard: auth wall, CSRF, pick permanently blocked, browse handler, volatile flip, allowlist exemption, and body replay', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createRemoteConnectionGuard } = await loadHttp()
  const { createRemoteFsLimiter } = await loadRemoteFs()
  const base = makeTempDir(cleanup, 'dsh-via-guard-')
  const allowedRoot = path.join(base, 'allowed')
  const insideDir = path.join(allowedRoot, 'proj')
  const hiddenDir = path.join(allowedRoot, '.secret')
  const outsideExisting = path.join(base, 'outside-real')
  const outsideMissing = path.join(base, 'outside-missing')
  const legacyStored = path.join(base, 'legacy-old')
  fs.mkdirSync(insideDir, { recursive: true })
  fs.mkdirSync(hiddenDir, { recursive: true })
  fs.mkdirSync(outsideExisting, { recursive: true })
  fs.mkdirSync(legacyStored, { recursive: true })

  let policy = {
    allow: true,
    roots: [],
    homeDir: base,
    platform: process.platform,
  }
  let authed = false
  let consumerMode = 'for-await'
  const upstreamCalls = []

  const guard = createRemoteConnectionGuard({
    admit: () => ({ ok: authed }),
    getWorkspaceManagePolicy: () => policy,
    getExistingWorkspacePaths: async (args) => {
      const request = args && typeof args.request === 'object' && args.request !== null ? args.request : args
      return request.environmentId === 'env-1' ? new Set([legacyStored]) : null
    },
    fsLimiter: createRemoteFsLimiter(4),
  })

  const srv = await startServer(cleanup, (req, res) => {
    guard(req, res, async () => {
      if (!authed && req.headers['x-zen-remote-via'] !== undefined) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: { code: 'unauthorized' } }))
        return
      }
      let rawBody = ''
      if (consumerMode === 'for-await') {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        rawBody = Buffer.concat(chunks).toString('utf8')
      } else if (consumerMode === 'events') {
        rawBody = await new Promise((resolve, reject) => {
          const chunks = []
          req.on('data', (c) => chunks.push(c))
          req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
          req.on('error', reject)
        })
      } else {
        rawBody = await new Response(Readable.toWeb(req)).text()
      }
      upstreamCalls.push({ path: req.url, body: rawBody })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ forwarded: true, body: rawBody }))
    })
  })

  // Unauthenticated via request to directoryPicker/list falls through to DSH 401 (A3).
  const unauthList = await sendJson(srv.url, '/api/directoryPicker/list', {
    headers: VIA,
    body: { type: 'client-request', rpcId: 'r-unauth', payload: { args: { path: allowedRoot } } },
  })
  assert.equal(unauthList.status, 401)

  // Authenticated cross-origin POST rejected 403 (A9).
  authed = true
  const csrf = await sendJson(srv.url, '/api/directoryPicker/list', {
    headers: { ...VIA, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    body: { type: 'client-request', rpcId: 'r-csrf', payload: { args: { path: allowedRoot } } },
  })
  assert.equal(csrf.status, 403)
  assert.equal(csrf.json.error.code, 'via-gateway')

  // /api/directoryPicker/pick remains permanently blocked.
  const pick = await sendJson(srv.url, '/api/directoryPicker/pick', {
    headers: VIA,
    body: { type: 'client-request', rpcId: 'r-pick', payload: { args: {} } },
  })
  assert.equal(pick.status, 200)
  assert.equal(pick.json.result.ok, false)
  assert.equal(pick.json.result.error.code, 'via-gateway')

  // Authenticated list returns hidden entries with hidden: true; createDirectory succeeds.
  const listed = await sendJson(srv.url, '/api/directoryPicker/list', {
    headers: VIA,
    body: { type: 'client-request', rpcId: 'r-list', payload: { args: { path: allowedRoot } } },
  })
  assert.equal(listed.status, 200)
  assert.equal(listed.json.result.ok, true)
  const names = listed.json.result.value.entries.map((e) => [e.name, e.hidden])
  assert.deepEqual(names, [['.secret', true], ['proj', false]])

  const created = await sendJson(srv.url, '/api/directoryPicker/createDirectory', {
    headers: VIA,
    body: { type: 'client-request', rpcId: 'r-mk', payload: { args: { path: allowedRoot, name: 'fresh' } } },
  })
  assert.equal(created.status, 200)
  assert.equal(created.json.result.ok, true)
  assert.equal(created.json.result.value, path.join(allowedRoot, 'fresh'))
  assert.ok(fs.statSync(path.join(allowedRoot, 'fresh')).isDirectory())

  // Default full-FS mode passes workspace/* directly through without consuming body.
  upstreamCalls.length = 0
  const wsBody = JSON.stringify({ type: 'client-request', rpcId: 'r-ws', payload: { args: { request: { path: outsideExisting } } } })
  const wsPass = await sendJson(srv.url, '/api/workspace/create', { headers: VIA, body: wsBody })
  assert.equal(wsPass.status, 200)
  assert.equal(wsPass.json.forwarded, true)
  assert.equal(wsPass.json.body, wsBody)

  // Allowlist active: out-of-root existing vs missing produce identical errors (no existence leak).
  policy = { ...policy, roots: [allowedRoot] }
  const outA = await sendJson(srv.url, '/api/workspace/create', {
    headers: VIA,
    body: { type: 'client-request', rpcId: 'r-oa', payload: { args: { request: { path: outsideExisting } } } },
  })
  const outB = await sendJson(srv.url, '/api/workspace/create', {
    headers: VIA,
    body: { type: 'client-request', rpcId: 'r-ob', payload: { args: { request: { path: outsideMissing } } } },
  })
  assert.equal(outA.json.result.ok, false)
  assert.equal(outA.json.result.error.code, 'workspace/invalid-path')
  assert.deepEqual(outA.json.result.error, outB.json.result.error)

  // Allowlist exemption on updateEnvironment (I5) + seamless body replay across 3 stream consumer modes.
  for (const mode of ['for-await', 'events', 'web']) {
    consumerMode = mode
    const validUpdate = JSON.stringify({
      type: 'client-request',
      rpcId: `r-upd-${mode}`,
      payload: {
        args: {
          request: {
            environmentId: 'env-1',
            resources: [{ kind: 'dir', path: legacyStored }, { kind: 'dir', path: insideDir }],
          },
        },
      },
    })
    const res = await sendJson(srv.url, '/api/workspace/updateEnvironment', { headers: VIA, body: validUpdate })
    assert.equal(res.status, 200, mode)
    assert.equal(res.json.forwarded, true, mode)
    assert.equal(res.json.body, validUpdate, `body replayed intact for ${mode}`)
  }

  const badUpdate = await sendJson(srv.url, '/api/workspace/updateEnvironment', {
    headers: VIA,
    body: {
      type: 'client-request',
      rpcId: 'r-upd-bad',
      payload: {
        args: {
          request: {
            environmentId: 'env-1',
            resources: [{ kind: 'dir', path: legacyStored }, { kind: 'dir', path: outsideExisting }],
          },
        },
      },
    },
  })
  assert.equal(badUpdate.json.result.ok, false)
  assert.equal(badUpdate.json.result.error.code, 'workspace/environment-resources-invalid')

  const badCheck = await sendJson(srv.url, '/api/workspace/checkResources', {
    headers: VIA,
    body: {
      type: 'client-request',
      rpcId: 'r-chk-bad',
      payload: { args: { request: { resources: [{ kind: 'dir', path: outsideExisting }] } } },
    },
  })
  assert.equal(badCheck.json.result.ok, false)
  assert.equal(badCheck.json.result.error.code, 'directory-picker/unreadable')

  // Live flip allow=false blocks both directoryPicker browse and workspace/* (I6).
  policy = { ...policy, allow: false }
  const blockedList = await sendJson(srv.url, '/api/directoryPicker/list', {
    headers: VIA,
    body: { type: 'client-request', rpcId: 'r-list-off', payload: { args: {} } },
  })
  assert.equal(blockedList.json.result.ok, false)
  assert.equal(blockedList.json.result.error.code, 'via-gateway')

  const blockedDelete = await sendJson(srv.url, '/api/workspace/delete', {
    headers: VIA,
    body: { type: 'client-request', rpcId: 'r-del-off', payload: { args: { request: { workspaceId: 'w1' } } } },
  })
  assert.equal(blockedDelete.json.result.ok, false)
  assert.equal(blockedDelete.json.result.error.code, 'via-gateway')
})

test('CLIENT_REMOTE_STATUS_ROUTE exposes live workspaceManage boolean', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createClientHandler, CLIENT_REMOTE_STATUS_ROUTE } = await loadClientRoutes()
  let allow = true
  const handler = createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({}),
    remoteStatusOnly: true,
    getAllowRemoteWorkspaceManage: () => allow,
  })
  const srv = await startServer(cleanup, handler)

  const on = await sendJson(srv.url, CLIENT_REMOTE_STATUS_ROUTE, { method: 'GET', headers: VIA })
  assert.equal(on.status, 200)
  assert.equal(on.json.workspaceManage, true)

  allow = false
  const off = await sendJson(srv.url, CLIENT_REMOTE_STATUS_ROUTE, { method: 'GET', headers: VIA })
  assert.equal(off.status, 200)
  assert.equal(off.json.workspaceManage, false)
})

function makeFollowStream(initialFrames, call, onSubscribe) {
  const queue = [...initialFrames]
  const waiters = []
  let done = false
  const push = (frame) => {
    if (done) return
    if (waiters.length > 0) waiters.shift()({ value: frame, done: false })
    else queue.push(frame)
  }
  const close = () => {
    if (done) return
    done = true
    while (waiters.length > 0) waiters.shift()({ value: undefined, done: true })
  }
  const sub = { push, close }
  const unsubscribe = onSubscribe ? onSubscribe(sub) : () => {}
  call.signal?.addEventListener('abort', () => {
    unsubscribe()
    close()
  }, { once: true })
  return {
    push,
    close,
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
            if (done) return Promise.resolve({ value: undefined, done: true })
            return new Promise((resolve) => waiters.push(resolve))
          },
          return: () => {
            unsubscribe()
            close()
            return Promise.resolve({ value: undefined, done: true })
          },
        }
      },
    },
  }
}

function makeRelayHarness(cleanup, base, initial = {}) {
  const followSubscribers = new Set()
  const state = {
    allow: initial.allow ?? true,
    roots: initial.roots ?? [],
    hasSupport: initial.hasSupport ?? true,
    workspaces: new Map(),
    environments: new Map(),
    sessions: new Map(),
    calls: [],
    invokeImpl: initial.invokeImpl,
    streamImpl: initial.streamImpl,
    checkSessionActivity: initial.checkSessionActivity,
    broadcastFollow(frame) {
      for (const sub of [...followSubscribers]) sub.push(frame)
    },
  }
  cleanup.add(() => {
    for (const sub of [...followSubscribers]) sub.close()
    followSubscribers.clear()
  })
  const storePromise = loadShareStore().then(({ createShareStore }) =>
    createShareStore({ file: path.join(base, `shares-${Math.random().toString(36).slice(2)}.json`), idleHours: 48 }),
  )
  const ready = (async () => {
    const { createRelayHandler, loadServerId } = await loadRelay()
    const { createRemoteFsLimiter } = await loadRemoteFs()
    const store = await storePromise
    const gateway = {
      invoke: async (call) => {
        state.calls.push(call)
        if (state.invokeImpl) {
          const override = await state.invokeImpl(call, state)
          if (override !== undefined) return override
        }
        if (call.namespace === 'workspace' && call.method === 'create') {
          const p = call.args.request.path
          const workspaceId = `ws-${state.workspaces.size + 1}`
          const defaultEnvironmentId = `env-${state.workspaces.size + 1}`
          const ws = {
            workspaceId,
            path: p,
            title: path.basename(p),
            sessionIds: [],
            defaultEnvironmentId,
          }
          state.workspaces.set(workspaceId, ws)
          state.environments.set(defaultEnvironmentId, {
            environmentId: defaultEnvironmentId,
            resources: [{ kind: 'dir', path: p }],
          })
          return { workspace: ws, created: true }
        }
        if (call.namespace === 'workspace' && call.method === 'rename') {
          const ws = state.workspaces.get(call.args.request.workspaceId)
          if (!ws) throw Object.assign(new Error('not found'), { code: 'workspace/not-found' })
          ws.title = call.args.request.title
          return { workspace: { ...ws } }
        }
        if (call.namespace === 'workspace' && call.method === 'updateEnvironment') {
          const env = state.environments.get(call.args.request.environmentId)
          if (!env) throw Object.assign(new Error('env not found'), { code: 'workspace/environment-not-found' })
          env.resources = call.args.request.resources
          return { environment: { ...env, resources: [...env.resources] } }
        }
        if (call.namespace === 'workspace' && call.method === 'delete') {
          const workspaceId = call.args.request.workspaceId
          state.workspaces.delete(workspaceId)
          state.broadcastFollow({ type: 'remove', workspaceId })
          return { deleted: true }
        }
        if (call.namespace === 'session' && call.method === 'create') {
          const wsId = call.args.request.workspaceId
          const sessionId = `sess-${state.sessions.size + 1}`
          state.sessions.set(sessionId, { sessionId, running: false, title: 'New' })
          const ws = state.workspaces.get(wsId)
          if (ws) ws.sessionIds.push(sessionId)
          return { sessionId }
        }
        if (call.namespace === 'session' && call.method === 'list') {
          return { items: [...state.sessions.values()] }
        }
        throw Object.assign(new Error(`unexpected ${call.namespace}/${call.method}`), { code: 'internal' })
      },
      stream: async (call) => {
        if (state.streamImpl) {
          const override = await state.streamImpl(call, state)
          if (override !== undefined) return override
        }
        if (call.namespace === 'workspace' && call.method === 'follow') {
          const baseline = {
            type: 'baseline',
            value: {
              items: [...state.workspaces.values()].map((w) => ({ ...w, sessionIds: [...w.sessionIds] })),
              environments: [...state.environments.values()].map((e) => ({ ...e, resources: [...e.resources] })),
              archivedSessionIds: [],
              pinnedSessionIds: [],
            },
          }
          return makeFollowStream([baseline], call, (sub) => {
            followSubscribers.add(sub)
            return () => followSubscribers.delete(sub)
          }).iterable
        }
        return (async function* () {})()
      },
    }
    const handler = createRelayHandler({
      secret: SECRET,
      store,
      gateway,
      serverInfo: {
        serverId: loadServerId(base),
        serverName: () => 'host-a',
        dshVersion: '0.4.0-alpha.1',
      },
      getAllowRemoteWorkspaceManage: () => state.allow,
      getRemoteWorkspaceRoots: () => state.roots,
      hasWorkspaceManageSupport: () => state.hasSupport,
      fsLimiter: initial.fsLimiter ?? createRemoteFsLimiter(4),
      checkSessionActivity: initial.checkSessionActivity,
    })
    cleanup.add(() => handler.closeAll('test-end'))
    const srv = await startServer(cleanup, handler)
    return { srv, store, state }
  })()
  return ready
}

test('I4 + I6 + A3: 0-share create auto-shares initial session, handshake/policy flip live, and missing/wrong secret returns 401', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-i4-')
  const projDir = path.join(base, 'proj-a')
  fs.mkdirSync(projDir, { recursive: true })
  const { srv, store, state } = await makeRelayHarness(cleanup, base)

  assert.equal(store.list().length, 0)

  // Missing/wrong secret refused 401 (A3).
  const noSecret = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/create', {
    headers: { ...RELAY_AUTH, 'x-zen-remote-secret': 'wrong' },
    body: { path: projDir },
  })
  assert.equal(noSecret.status, 401)
  assert.equal(noSecret.json.error.code, 'relay-unauthorized')

  // Handshake advertises capabilities and host metadata when enabled.
  const hsOn = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/handshake', { headers: RELAY_AUTH, body: {} })
  assert.equal(hsOn.status, 200)
  assert.deepEqual(hsOn.json.capabilities, ['models/catalog', 'plugin-bridge/v3', 'directory-picker/browse', 'workspace/manage'])
  assert.equal(hsOn.json.hostPlatform, process.platform)
  assert.equal(hsOn.json.hostHome, os.homedir())

  // 0.3.x host (hasSupport=false) omits workspace/manage but keeps directory-picker/browse.
  state.hasSupport = false
  const hs03 = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/handshake', { headers: RELAY_AUTH, body: {} })
  assert.deepEqual(hs03.json.capabilities, ['models/catalog', 'plugin-bridge/v3', 'directory-picker/browse'])
  state.hasSupport = true

  // 0-share remote create succeeds, renames to custom title, creates & shares empty session (I4).
  const created = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/create', {
    headers: RELAY_AUTH,
    body: { path: projDir, title: 'Custom Title' },
  })
  assert.equal(created.status, 200)
  assert.equal(created.json.ok, true)
  assert.equal(created.json.workspace.title, 'Custom Title')
  assert.equal(typeof created.json.sessionId, 'string')
  assert.equal(store.isShared(created.json.sessionId), true)

  // Session creation failure keeps workspace and reports initialSessionError.
  const projB = path.join(base, 'proj-b')
  fs.mkdirSync(projB, { recursive: true })
  state.invokeImpl = async (call) => {
    if (call.namespace === 'session' && call.method === 'create') {
      throw new Error('session-boom')
    }
    return undefined
  }
  const partial = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/create', {
    headers: RELAY_AUTH,
    body: { path: projB },
  })
  assert.equal(partial.status, 200)
  assert.equal(partial.json.ok, true)
  assert.equal(partial.json.sessionId, null)
  assert.match(partial.json.initialSessionError, /session-boom/)

  // Volatile flip allow=false blocks routes with 403 and drops handshake capabilities & host metadata (I6).
  state.allow = false
  for (const route of [
    '/_dsh/zen-remote/relay/v1/fs/list',
    '/_dsh/zen-remote/relay/v1/fs/mkdir',
    '/_dsh/zen-remote/relay/v1/workspaces/create',
    '/_dsh/zen-remote/relay/v1/workspaces/check-resources',
    '/_dsh/zen-remote/relay/v1/workspaces/edit',
    '/_dsh/zen-remote/relay/v1/workspaces/delete',
  ]) {
    const blocked = await sendJson(srv.url, route, { headers: RELAY_AUTH, body: {} })
    assert.equal(blocked.status, 403, route)
    assert.equal(blocked.json.error.code, 'forbidden-method', route)
  }
  const hsOff = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/handshake', { headers: RELAY_AUTH, body: {} })
  assert.deepEqual(hsOff.json.capabilities, ['models/catalog', 'plugin-bridge/v3'])
  assert.equal('hostPlatform' in hsOff.json, false)
  assert.equal('hostHome' in hsOff.json, false)
})

test('I1 + I5 + A5: two-phase edit partial failure & retry, allowlist exemption, ignores wire environmentId, and unknown check-resources 404', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-i1-')
  const allowedRoot = path.join(base, 'allowed')
  const validNew = path.join(allowedRoot, 'new-dir')
  const legacyOutside = path.join(base, 'legacy-outside')
  const badNewOutside = path.join(base, 'bad-new')
  fs.mkdirSync(validNew, { recursive: true })
  fs.mkdirSync(legacyOutside, { recursive: true })
  fs.mkdirSync(badNewOutside, { recursive: true })

  let failUpdateOnce = true
  const { srv, state } = await makeRelayHarness(cleanup, base, {
    roots: [allowedRoot],
    invokeImpl: async (call) => {
      if (call.namespace === 'workspace' && call.method === 'updateEnvironment' && failUpdateOnce) {
        failUpdateOnce = false
        throw Object.assign(new Error('disk error'), {
          code: 'workspace/environment-resources-invalid',
          details: { invalidPaths: [validNew] },
        })
      }
      return undefined
    },
  })

  state.workspaces.set('ws-1', {
    workspaceId: 'ws-1',
    path: legacyOutside,
    title: 'OldName',
    sessionIds: [],
    defaultEnvironmentId: 'env-host-owned',
  })
  state.environments.set('env-host-owned', {
    environmentId: 'env-host-owned',
    resources: [{ kind: 'dir', path: legacyOutside }],
  })
  state.environments.set('env-victim', {
    environmentId: 'env-victim',
    resources: [],
  })

  // Unknown workspaceId returns 404 without probing disk (A5).
  const missingCheck = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/check-resources', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-nope', resources: [{ kind: 'dir', path: badNewOutside }] },
  })
  assert.equal(missingCheck.status, 404)
  assert.equal(missingCheck.json.error.code, 'workspace/not-found')

  // check-resources exempts existing out-of-root path, flags newly added out-of-root path (I5).
  const check = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/check-resources', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-1',
      resources: [
        { kind: 'dir', path: legacyOutside },
        { kind: 'dir', path: validNew },
        { kind: 'dir', path: badNewOutside },
      ],
    },
  })
  assert.equal(check.status, 200)
  assert.deepEqual(check.json.unavailable, [badNewOutside])

  // Edit rejects newly added out-of-root path after rename (partial failure I1 + I5).
  const partialBad = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-1',
      environmentId: 'env-victim',
      title: 'RenamedOnce',
      resources: [{ kind: 'dir', path: legacyOutside }, { kind: 'dir', path: badNewOutside }],
    },
  })
  assert.equal(partialBad.status, 400)
  assert.equal(partialBad.json.renamed, true)
  assert.equal(partialBad.json.foldersUpdated, false)
  assert.deepEqual(partialBad.json.error.invalidPaths, [badNewOutside])

  // Retry with same title triggers NO duplicate rename, hits updateEnvironment error, returns invalidPaths (I1).
  const renameCountBefore = state.calls.filter((c) => c.namespace === 'workspace' && c.method === 'rename').length
  const rpcFail = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-1',
      environmentId: 'env-victim',
      title: 'RenamedOnce',
      resources: [{ kind: 'dir', path: legacyOutside }, { kind: 'dir', path: validNew }],
    },
  })
  assert.equal(rpcFail.status, 400)
  assert.equal(rpcFail.json.renamed, false)
  assert.equal(rpcFail.json.foldersUpdated, false)
  assert.deepEqual(rpcFail.json.error.invalidPaths, [validNew])
  assert.equal(
    state.calls.filter((c) => c.namespace === 'workspace' && c.method === 'rename').length,
    renameCountBefore,
    'retry with unchanged title never sends duplicate rename',
  )

  // Final retry succeeds and proves wire environmentId was ignored (A5).
  const ok = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-1',
      environmentId: 'env-victim',
      title: 'RenamedOnce',
      resources: [{ kind: 'dir', path: legacyOutside }, { kind: 'dir', path: validNew }],
    },
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.ok, true)
  assert.equal(ok.json.renamed, false)
  assert.equal(ok.json.foldersUpdated, true)
  const updateCalls = state.calls.filter((c) => c.namespace === 'workspace' && c.method === 'updateEnvironment')
  assert.ok(updateCalls.every((c) => c.args.request.environmentId === 'env-host-owned'), 'always uses host defaultEnvironmentId')
  assert.equal(ok.json.workspace.workspaceId, 'ws-1')
  assert.equal(ok.json.environment.environmentId, 'env-host-owned')
  assert.equal(state.environments.get('env-victim').resources.length, 0)
})

test('I2: delete atomically refuses active sessions with 409 (zero writes) and unshares workspace sessions once idle', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-i2-')
  const { srv, store, state } = await makeRelayHarness(cleanup, base)

  const sessionIds = []
  for (let i = 1; i <= 22; i += 1) {
    const id = `s-${i}`
    sessionIds.push(id)
    state.sessions.set(id, { sessionId: id, running: true, title: `Run ${i}` })
    store.share(id)
  }
  store.share('unrelated-session')
  state.workspaces.set('ws-del', {
    workspaceId: 'ws-del',
    path: base,
    title: 'Busy WS',
    sessionIds,
    defaultEnvironmentId: 'env-del',
  })

  const refused = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/delete', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-del' },
  })
  assert.equal(refused.status, 409)
  assert.equal(refused.json.error.code, 'workspace/sessions-active')
  assert.equal(refused.json.error.activeSessions.length, 20, 'capped at 20 active session summaries')
  assert.deepEqual(refused.json.error.activeSessions[0], { id: 's-1', title: 'Run 1' })
  assert.equal(state.calls.some((c) => c.namespace === 'workspace' && c.method === 'delete'), false)
  assert.equal(store.isShared('s-1'), true)

  for (const s of state.sessions.values()) s.running = false
  const deleted = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/delete', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-del' },
  })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.json.ok, true)
  assert.equal(deleted.json.deleted, true)
  assert.equal(deleted.json.unsharedSessionIds.length, 22)
  assert.equal(store.isShared('s-1'), false)
  assert.equal(store.isShared('unrelated-session'), true)
})

test('P1-01: checkSessionActivity supersedes session/state fallback (idle attached agent deletes cleanly when authoritative hook returns [])', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-p101-')
  const activityCalls = []
  let reportBackground = false
  const { srv, store, state } = await makeRelayHarness(cleanup, base, {
    checkSessionActivity: async (sessionId) => {
      activityCalls.push(sessionId)
      return reportBackground ? [{ kind: 'background-job' }] : []
    },
    invokeImpl: async (call) => {
      if (call.namespace === 'session' && call.method === 'state') {
        return { cursor: 1, active: true, running: false }
      }
      return undefined
    },
  })
  state.sessions.set('s-agent', { sessionId: 's-agent', running: false, agentAvailable: true, title: 'Agent Active' })
  state.workspaces.set('ws-a', {
    workspaceId: 'ws-a',
    path: base,
    title: 'WS A',
    sessionIds: ['s-agent'],
    defaultEnvironmentId: 'env-a',
  })
  store.share('s-agent')

  reportBackground = true
  const refusedBg = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/delete', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-a' },
  })
  assert.equal(refusedBg.status, 409)
  assert.equal(refusedBg.json.error.code, 'workspace/sessions-active')
  assert.ok(activityCalls.includes('s-agent'))
  assert.equal(state.calls.some((c) => c.namespace === 'workspace' && c.method === 'delete'), false)
  assert.equal(store.isShared('s-agent'), true)

  reportBackground = false
  const deleted = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/delete', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-a' },
  })
  assert.equal(deleted.status, 200)
  assert.equal(state.calls.some((c) => c.namespace === 'session' && c.method === 'state'), false)
  assert.equal(store.isShared('s-agent'), false)

  // Fallback path when checkSessionActivity is absent (0.3.x / unit host without hook).
  const fallbackBase = makeTempDir(cleanup, 'dsh-relay-p101-fb-')
  let stateActive = true
  const fallback = await makeRelayHarness(cleanup, fallbackBase, {
    invokeImpl: async (call) => {
      if (call.namespace === 'session' && call.method === 'state') {
        return { cursor: 1, active: stateActive, running: false }
      }
      return undefined
    },
  })
  fallback.state.sessions.set('s-agent', { sessionId: 's-agent', running: false, agentAvailable: true, title: 'Agent Active' })
  fallback.state.workspaces.set('ws-fb', {
    workspaceId: 'ws-fb',
    path: fallbackBase,
    title: 'WS FB',
    sessionIds: ['s-agent'],
    defaultEnvironmentId: 'env-fb',
  })
  fallback.store.share('s-agent')

  const refusedState = await sendJson(fallback.srv.url, '/_dsh/zen-remote/relay/v1/workspaces/delete', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-fb' },
  })
  assert.equal(refusedState.status, 409)
  assert.equal(refusedState.json.error.code, 'workspace/sessions-active')
  assert.equal(refusedState.json.error.activeSessions[0].id, 's-agent')
  assert.equal(fallback.state.calls.some((c) => c.namespace === 'workspace' && c.method === 'delete'), false)
  assert.equal(fallback.state.calls.some((c) => c.namespace === 'session' && c.method === 'state' && c.args.request.sessionId === 's-agent'), true)
  assert.equal(fallback.store.isShared('s-agent'), true)

  stateActive = false
  const deletedFb = await sendJson(fallback.srv.url, '/_dsh/zen-remote/relay/v1/workspaces/delete', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-fb' },
  })
  assert.equal(deletedFb.status, 200)
  assert.equal(fallback.store.isShared('s-agent'), false)
})

test('P1-02: delete live-follows workspace upsert mid-check (refuses active joiner, unshares idle joiner)', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-p102-')
  let pushFrame
  let listCount = 0
  let joinerRunning = true
  const { srv, store, state } = await makeRelayHarness(cleanup, base, {
    streamImpl: async (call) => {
      if (call.namespace !== 'workspace' || call.method !== 'follow') return undefined
      const queue = [{
        type: 'baseline',
        value: {
          items: [...state.workspaces.values()].map((w) => ({ ...w, sessionIds: [...w.sessionIds] })),
          environments: [],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
      }]
      const waiters = []
      let done = false
      pushFrame = (frame) => {
        if (done) return
        if (waiters.length > 0) waiters.shift()({ value: frame, done: false })
        else queue.push(frame)
      }
      call.signal?.addEventListener('abort', () => {
        done = true
        while (waiters.length > 0) waiters.shift()({ value: undefined, done: true })
      }, { once: true })
      return {
        [Symbol.asyncIterator]() {
          return {
            next: () => {
              if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
              if (done) return Promise.resolve({ value: undefined, done: true })
              return new Promise((resolve) => waiters.push(resolve))
            },
            return: () => {
              done = true
              while (waiters.length > 0) waiters.shift()({ value: undefined, done: true })
              return Promise.resolve({ value: undefined, done: true })
            },
          }
        },
      }
    },
    invokeImpl: async (call) => {
      if (call.namespace === 'session' && call.method === 'list') {
        listCount += 1
        if (listCount === 1 || listCount === 3) {
          state.sessions.set('s-joiner', { sessionId: 's-joiner', running: joinerRunning, title: 'Joiner' })
          pushFrame({
            type: 'upsert',
            workspace: {
              workspaceId: 'ws-live',
              path: base,
              title: 'Live WS',
              sessionIds: ['s-base', 's-joiner'],
              defaultEnvironmentId: 'env-live',
            },
          })
          await new Promise((resolve) => setImmediate(resolve))
        }
        return { items: [...state.sessions.values()] }
      }
      return undefined
    },
  })
  state.sessions.set('s-base', { sessionId: 's-base', running: false, title: 'Base' })
  state.workspaces.set('ws-live', {
    workspaceId: 'ws-live',
    path: base,
    title: 'Live WS',
    sessionIds: ['s-base'],
    defaultEnvironmentId: 'env-live',
  })
  store.share('s-base')
  store.share('s-joiner')

  const refused = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/delete', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-live' },
  })
  assert.equal(refused.status, 409)
  assert.equal(refused.json.error.activeSessions[0].id, 's-joiner')
  assert.equal(state.calls.some((c) => c.namespace === 'workspace' && c.method === 'delete'), false)
  assert.equal(store.isShared('s-base'), true)
  assert.equal(store.isShared('s-joiner'), true)

  joinerRunning = false
  listCount = 2
  const deleted = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/delete', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-live' },
  })
  assert.equal(deleted.status, 200)
  assert.equal(store.isShared('s-base'), false)
  assert.equal(store.isShared('s-joiner'), false)
  assert.deepEqual([...deleted.json.unsharedSessionIds].sort(), ['s-base', 's-joiner'])
})

test('P1-02: concurrent mutations on the same workspaceId are serialized', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-p102-lock-')
  let inFlight = 0
  let maxInFlight = 0
  let followCalls = 0
  let firstRenameFinished = false
  let sawSecondFollowBeforeFirstRenameDone = false
  let markFirstRename
  const firstRenameStarted = new Promise((resolve) => {
    markFirstRename = resolve
  })
  let releaseFirstRename
  const firstRenameGate = new Promise((resolve) => {
    releaseFirstRename = resolve
  })
  const { srv, state } = await makeRelayHarness(cleanup, base, {
    streamImpl: async (call) => {
      if (call.namespace === 'workspace' && call.method === 'follow') {
        followCalls += 1
        if (followCalls >= 2 && !firstRenameFinished) {
          sawSecondFollowBeforeFirstRenameDone = true
        }
      }
      return undefined
    },
    invokeImpl: async (call) => {
      if (call.namespace === 'workspace' && call.method === 'rename') {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        if (call.args.request.title === 'First') {
          markFirstRename()
          await firstRenameGate
          firstRenameFinished = true
        }
        inFlight -= 1
      }
      return undefined
    },
  })
  state.workspaces.set('ws-lock', {
    workspaceId: 'ws-lock',
    path: base,
    title: 'Initial',
    sessionIds: [],
    defaultEnvironmentId: 'env-lock',
  })

  let editBodiesRead = 0
  const onRequest = (req) => {
    if (req.url === '/_dsh/zen-remote/relay/v1/workspaces/edit') {
      req.once('end', () => { editBodiesRead += 1 })
    }
  }
  srv.server.on('request', onRequest)
  cleanup.add(() => srv.server.off('request', onRequest))

  let p1
  let p2
  try {
    p1 = sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
      headers: RELAY_AUTH,
      body: { workspaceId: 'ws-lock', title: 'First' },
    })
    p1.catch(() => {})
    await firstRenameStarted
    p2 = sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
      headers: RELAY_AUTH,
      body: { workspaceId: 'ws-lock', title: 'Second' },
    })
    p2.catch(() => {})
    await waitFor(() => editBodiesRead >= 2, { label: 'second edit request body read' })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(
      sawSecondFollowBeforeFirstRenameDone,
      false,
      'second edit must not open workspace/follow before first rename finishes',
    )
    assert.equal(maxInFlight, 1, 'second mutation on same workspaceId must wait for first')
    releaseFirstRename()
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.equal(followCalls, 2)
    assert.equal(sawSecondFollowBeforeFirstRenameDone, false)
    assert.equal(maxInFlight, 1)
    assert.equal(state.workspaces.get('ws-lock').title, 'Second')
  } finally {
    releaseFirstRename()
    await Promise.allSettled([p1, p2].filter(Boolean))
  }
})

test('P1-03: replayRequestBody cancels cleanly under Readable.toWeb(req).getReader().cancel() with zero uncaught errors', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createRemoteConnectionGuard } = await loadHttp()
  const base = makeTempDir(cleanup, 'dsh-relay-p103-')
  const allowedRoot = path.join(base, 'allowed')
  fs.mkdirSync(allowedRoot, { recursive: true })

  const uncaught = []
  const unhandled = []
  const onUncaught = (err) => uncaught.push(err)
  const onUnhandled = (err) => unhandled.push(err)
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUnhandled)
  cleanup.add(() => {
    process.off('uncaughtException', onUncaught)
    process.off('unhandledRejection', onUnhandled)
  })

  const guard = createRemoteConnectionGuard({
    admit: () => ({ ok: true }),
    getWorkspaceManagePolicy: () => ({ allow: true, roots: [allowedRoot], homeDir: base, platform: process.platform }),
  })
  const srv = await startServer(cleanup, (req, res) => {
    guard(req, res, async () => {
      const reader = Readable.toWeb(req).getReader()
      await reader.cancel('caller-cancel')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ cancelled: true }))
    })
  })

  const res = await sendJson(srv.url, '/api/workspace/create', {
    headers: VIA,
    body: { type: 'client-request', rpcId: 'r-cancel', payload: { args: { request: { path: allowedRoot } } } },
  })
  assert.equal(res.status, 200)
  assert.equal(res.json.cancelled, true)
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(uncaught, [], 'reader.cancel() must not raise uncaughtException')
  assert.deepEqual(unhandled, [], 'reader.cancel() must not raise unhandledRejection')
})

test('P1-04: client disconnect during rename prevents subsequent updateEnvironment call', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-p104-')
  const dirA = path.join(base, 'a')
  const dirB = path.join(base, 'b')
  fs.mkdirSync(dirA, { recursive: true })
  fs.mkdirSync(dirB, { recursive: true })

  let renameSignal
  let markRenameStarted
  const renameStarted = new Promise((resolve) => {
    markRenameStarted = resolve
  })
  let releaseRename
  const renameGate = new Promise((resolve) => {
    releaseRename = resolve
  })
  const { srv, state } = await makeRelayHarness(cleanup, base, {
    invokeImpl: async (call) => {
      if (call.namespace === 'workspace' && call.method === 'rename') {
        renameSignal = call.signal
        markRenameStarted()
        await renameGate
      }
      return undefined
    },
  })
  state.workspaces.set('ws-abort', {
    workspaceId: 'ws-abort',
    path: dirA,
    title: 'Old',
    sessionIds: [],
    defaultEnvironmentId: 'env-abort',
  })
  state.environments.set('env-abort', {
    environmentId: 'env-abort',
    resources: [{ kind: 'dir', path: dirA }, { kind: 'dir', path: dirB }],
  })
  cleanup.add(() => releaseRename())

  const payload = JSON.stringify({
    workspaceId: 'ws-abort',
    title: 'New',
    resources: [{ kind: 'dir', path: dirB }, { kind: 'dir', path: dirA }],
  })
  const req = http.request({
    host: '127.0.0.1',
    port: srv.port,
    method: 'POST',
    path: '/_dsh/zen-remote/relay/v1/workspaces/edit',
    headers: {
      ...RELAY_AUTH,
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    },
  })
  req.on('error', () => {})
  req.end(payload)

  await renameStarted
  assert.ok(renameSignal, 'workspace/rename must receive an AbortSignal')
  assert.equal(renameSignal.aborted, false, 'rename signal must not be aborted before client disconnect')
  req.destroy()
  await waitFor(() => renameSignal.aborted === true, { label: 'rename AbortSignal aborted on client disconnect' })
  releaseRename()
  await waitFor(() => srv.getActiveHandlers() === 0, { label: 'edit handler settled after disconnect' })
  assert.equal(
    state.calls.some((c) => c.namespace === 'workspace' && c.method === 'updateEnvironment'),
    false,
    'updateEnvironment must not run after client disconnect during rename',
  )
})

test('P1-05: create respects created=false idempotency and still creates/shares initial session if rename fails', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-p105-')
  const existingDir = path.join(base, 'existing')
  const freshDir = path.join(base, 'fresh')
  fs.mkdirSync(existingDir, { recursive: true })
  fs.mkdirSync(freshDir, { recursive: true })

  let mode = 'idempotent'
  const { srv, store, state } = await makeRelayHarness(cleanup, base, {
    invokeImpl: async (call) => {
      if (mode === 'idempotent' && call.namespace === 'workspace' && call.method === 'create') {
        return {
          created: false,
          workspace: { workspaceId: 'ws-old', path: existingDir, title: 'Original', sessionIds: [], defaultEnvironmentId: 'env-old' },
        }
      }
      if (mode === 'rename-fail' && call.namespace === 'workspace' && call.method === 'rename') {
        throw Object.assign(new Error('name taken'), { code: 'workspace/name-conflict' })
      }
      return undefined
    },
  })

  const idempotent = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/create', {
    headers: RELAY_AUTH,
    body: { path: existingDir, title: 'ShouldNotOverwrite' },
  })
  assert.equal(idempotent.status, 200)
  assert.equal(idempotent.json.ok, true)
  assert.equal(idempotent.json.created, false)
  assert.equal(idempotent.json.sessionId, null)
  assert.equal(idempotent.json.workspace.title, 'Original')
  assert.equal(state.calls.some((c) => c.namespace === 'workspace' && c.method === 'rename'), false)
  assert.equal(state.calls.some((c) => c.namespace === 'session' && c.method === 'create'), false)

  mode = 'rename-fail'
  const renamedFail = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/create', {
    headers: RELAY_AUTH,
    body: { path: freshDir, title: 'ConflictName' },
  })
  assert.equal(renamedFail.status, 200)
  assert.equal(renamedFail.json.ok, true)
  assert.equal(renamedFail.json.created, true)
  assert.equal(typeof renamedFail.json.sessionId, 'string')
  assert.equal(store.isShared(renamedFail.json.sessionId), true)
  assert.match(renamedFail.json.renameError, /name taken/)
})

test('P1-06: duplicate folders and Host details.resources failures report only actually invalid paths', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-p106-')
  const dirA = path.join(base, 'dir-a')
  const dirB = path.join(base, 'dir-b')
  const badB = path.join(base, 'bad-b')
  fs.mkdirSync(dirA, { recursive: true })
  fs.mkdirSync(dirB, { recursive: true })
  fs.mkdirSync(badB, { recursive: true })

  const { srv, state } = await makeRelayHarness(cleanup, base, {
    invokeImpl: async (call) => {
      if (call.namespace === 'workspace' && call.method === 'updateEnvironment') {
        throw Object.assign(new Error('invalid resources'), {
          code: 'workspace/environment-resources-invalid',
          details: { resources: call.args.request.resources },
        })
      }
      return undefined
    },
  })
  state.workspaces.set('ws-dup', {
    workspaceId: 'ws-dup',
    path: dirA,
    title: 'Dup WS',
    sessionIds: [],
    defaultEnvironmentId: 'env-dup',
  })
  state.environments.set('env-dup', {
    environmentId: 'env-dup',
    resources: [{ kind: 'dir', path: dirA }, { kind: 'dir', path: badB }],
  })

  const dup = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-dup',
      resources: [{ kind: 'dir', path: dirA }, { kind: 'dir', path: dirB }, { kind: 'dir', path: dirB }],
    },
  })
  assert.equal(dup.status, 400)
  assert.equal(dup.json.error.code, 'workspace/environment-resources-invalid')
  assert.deepEqual(dup.json.error.invalidPaths, [dirB])
  assert.equal(state.calls.some((c) => c.namespace === 'workspace' && c.method === 'updateEnvironment'), false)

  // Remove badB from disk so it stays exempt as stored path, then Host rejects with details.resources containing [dirA, badB].
  fs.rmdirSync(badB)
  const hostRejected = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-dup',
      resources: [{ kind: 'dir', path: dirA }, { kind: 'dir', path: badB }],
    },
  })
  assert.equal(hostRejected.status, 400)
  assert.equal(hostRejected.json.error.code, 'workspace/environment-resources-invalid')
  assert.deepEqual(hostRejected.json.error.invalidPaths, [badB])
})

test('P1-07: saturating shared fsLimiter returns 429 too-many-invokes for create, check-resources, and edit, and unavailable on HTTP guard', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createRemoteFsLimiter } = await loadRemoteFs()
  const { createRemoteConnectionGuard } = await loadHttp()
  const base = makeTempDir(cleanup, 'dsh-relay-p107-')
  const proj = path.join(base, 'proj')
  fs.mkdirSync(proj, { recursive: true })

  const fsLimiter = createRemoteFsLimiter(1)
  const { srv, state } = await makeRelayHarness(cleanup, base, { fsLimiter })
  state.workspaces.set('ws-lim', {
    workspaceId: 'ws-lim',
    path: proj,
    title: 'Lim WS',
    sessionIds: [],
    defaultEnvironmentId: 'env-lim',
  })
  state.environments.set('env-lim', {
    environmentId: 'env-lim',
    resources: [{ kind: 'dir', path: proj }],
  })

  const guard = createRemoteConnectionGuard({
    admit: () => ({ ok: true }),
    getWorkspaceManagePolicy: () => ({ allow: true, roots: [base], homeDir: base, platform: process.platform }),
    fsLimiter,
  })
  const guardSrv = await startServer(cleanup, (req, res) => {
    guard(req, res, async () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ forwarded: true }))
    })
  })

  let releaseHold
  const held = fsLimiter.run(() => new Promise((resolve) => { releaseHold = resolve }))
  try {
    const createRes = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/create', {
      headers: RELAY_AUTH,
      body: { path: proj },
    })
    assert.equal(createRes.status, 429)
    assert.equal(createRes.json.error.code, 'too-many-invokes')

    const checkRes = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/check-resources', {
      headers: RELAY_AUTH,
      body: { workspaceId: 'ws-lim', resources: [{ kind: 'dir', path: proj }] },
    })
    assert.equal(checkRes.status, 429)
    assert.equal(checkRes.json.error.code, 'too-many-invokes')

    const editRes = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
      headers: RELAY_AUTH,
      body: { workspaceId: 'ws-lim', resources: [{ kind: 'dir', path: proj }] },
    })
    assert.equal(editRes.status, 429)
    assert.equal(editRes.json.error.code, 'too-many-invokes')

    const guardRes = await sendJson(guardSrv.url, '/api/workspace/create', {
      headers: VIA,
      body: { type: 'client-request', rpcId: 'r-lim', payload: { args: { request: { path: proj } } } },
    })
    assert.equal(guardRes.status, 200)
    assert.equal(guardRes.json.result.ok, false)
    assert.equal(guardRes.json.result.error.code, 'directory-picker/unavailable')
  } finally {
    releaseHold()
    await held
  }
})

test('P2-08: HTTP guard resolves allowed roots lazily so reordering existing paths succeeds while roots are offline', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createRemoteConnectionGuard } = await loadHttp()
  const base = makeTempDir(cleanup, 'dsh-relay-p208-')
  const legacyA = path.join(base, 'legacy-a')
  const legacyB = path.join(base, 'legacy-b')
  const newPath = path.join(base, 'new-path')
  fs.mkdirSync(legacyA, { recursive: true })
  fs.mkdirSync(legacyB, { recursive: true })
  fs.mkdirSync(newPath, { recursive: true })

  const guard = createRemoteConnectionGuard({
    admit: () => ({ ok: true }),
    getWorkspaceManagePolicy: () => ({
      allow: true,
      roots: [path.join(base, 'offline-root')],
      homeDir: base,
      platform: process.platform,
    }),
    getExistingWorkspacePaths: async () => new Set([legacyA, legacyB]),
  })
  const srv = await startServer(cleanup, (req, res) => {
    guard(req, res, async () => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ forwarded: true, body: Buffer.concat(chunks).toString('utf8') }))
    })
  })

  const reorder = await sendJson(srv.url, '/api/workspace/updateEnvironment', {
    headers: VIA,
    body: {
      type: 'client-request',
      rpcId: 'r-reorder',
      payload: {
        args: {
          request: {
            environmentId: 'env-1',
            resources: [{ kind: 'dir', path: legacyB }, { kind: 'dir', path: legacyA }],
          },
        },
      },
    },
  })
  assert.equal(reorder.status, 200)
  assert.equal(reorder.json.forwarded, true)

  const addNew = await sendJson(srv.url, '/api/workspace/updateEnvironment', {
    headers: VIA,
    body: {
      type: 'client-request',
      rpcId: 'r-add',
      payload: {
        args: {
          request: {
            environmentId: 'env-1',
            resources: [{ kind: 'dir', path: legacyA }, { kind: 'dir', path: newPath }],
          },
        },
      },
    },
  })
  assert.equal(addNew.status, 200)
  assert.equal(addNew.json.result.ok, false)
  assert.equal(addNew.json.result.error.code, 'directory-picker/unavailable')
})

test('MF-01: concurrent delete waits for create follow-up session/create + share and unshares the new session', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-mf01-')
  const projDir = path.join(base, 'proj')
  fs.mkdirSync(projDir, { recursive: true })

  let markSessionCreateStarted
  const sessionCreateStarted = new Promise((resolve) => { markSessionCreateStarted = resolve })
  let releaseSessionCreate
  const sessionCreateGate = new Promise((resolve) => { releaseSessionCreate = resolve })
  let sessionCreateFinished = false
  let sawFollowBeforeCreateDone = false
  let sawDeleteBeforeCreateDone = false
  let sawStoreSharedAtDelete = false

  const { srv, store, state } = await makeRelayHarness(cleanup, base, {
    streamImpl: async (call) => {
      if (call.namespace === 'workspace' && call.method === 'follow' && !sessionCreateFinished) {
        sawFollowBeforeCreateDone = true
      }
      return undefined
    },
    invokeImpl: async (call) => {
      if (call.namespace === 'session' && call.method === 'create') {
        markSessionCreateStarted()
        await sessionCreateGate
        sessionCreateFinished = true
      }
      if (call.namespace === 'workspace' && call.method === 'delete') {
        if (!sessionCreateFinished) sawDeleteBeforeCreateDone = true
        sawStoreSharedAtDelete = store.list().length === 1
      }
      return undefined
    },
  })

  let markDeleteBodyRead
  const deleteBodyRead = new Promise((resolve) => { markDeleteBodyRead = resolve })
  const onRequest = (req) => {
    if (req.url === '/_dsh/zen-remote/relay/v1/workspaces/delete') {
      req.once('end', markDeleteBodyRead)
    }
  }
  srv.server.on('request', onRequest)
  cleanup.add(() => srv.server.off('request', onRequest))

  const createPromise = sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/create', {
    headers: RELAY_AUTH,
    body: { path: projDir, title: 'Race WS' },
  })
  await sessionCreateStarted

  const deletePromise = sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/delete', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-1' },
  })
  await deleteBodyRead
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sawFollowBeforeCreateDone, false, 'delete must not open follow stream before create finishes')
  assert.equal(sawDeleteBeforeCreateDone, false, 'delete must wait until create finishes session/create and share')

  releaseSessionCreate()
  const [createRes, deleteRes] = await Promise.all([createPromise, deletePromise])
  assert.equal(createRes.status, 200)
  assert.equal(typeof createRes.json.sessionId, 'string')
  assert.equal(deleteRes.status, 200)
  assert.equal(deleteRes.json.deleted, true)
  assert.equal(sawFollowBeforeCreateDone, false)
  assert.equal(sawDeleteBeforeCreateDone, false)
  assert.equal(sawStoreSharedAtDelete, true, 'create must share initial session before delete runs')
  assert.ok(deleteRes.json.unsharedSessionIds.includes(createRes.json.sessionId))
  assert.equal(store.isShared(createRes.json.sessionId), false)
})

test('MF-01: client disconnect while session/create is pending skips store.share even if host returns sess-late', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-mf01-abort-')
  const projDir = path.join(base, 'proj')
  fs.mkdirSync(projDir, { recursive: true })

  let sessionCreateSignal
  let markSessionCreateStarted
  const sessionCreateStarted = new Promise((resolve) => { markSessionCreateStarted = resolve })
  let releaseSessionCreate
  const sessionCreateGate = new Promise((resolve) => { releaseSessionCreate = resolve })

  const { srv, store } = await makeRelayHarness(cleanup, base, {
    invokeImpl: async (call) => {
      if (call.namespace === 'session' && call.method === 'create') {
        sessionCreateSignal = call.signal
        markSessionCreateStarted()
        await sessionCreateGate
        return { sessionId: 'sess-late' }
      }
      return undefined
    },
  })

  const payload = JSON.stringify({ path: projDir, title: 'Abort WS' })
  const req = http.request({
    host: '127.0.0.1',
    port: srv.port,
    method: 'POST',
    path: '/_dsh/zen-remote/relay/v1/workspaces/create',
    headers: {
      ...RELAY_AUTH,
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    },
  })
  req.on('error', () => {})
  req.end(payload)

  await sessionCreateStarted
  const aborted = new Promise((resolve) => {
    if (sessionCreateSignal.aborted) resolve()
    else sessionCreateSignal.addEventListener('abort', resolve, { once: true })
  })
  req.destroy()
  await aborted

  releaseSessionCreate()
  const lockDrain = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-1' },
  })
  assert.equal(lockDrain.status, 200)
  assert.equal(store.isShared('sess-late'), false)
  assert.equal(store.list().length, 0)
})

test('MF-02: delete fails with 500 without deleting when follow stream throws or ends early, and consumes delayed upsert before remove', async (t) => {
  const cleanup = createCleanupStack(t)

  // 1. Follow stream throws after baseline.
  const throwBase = makeTempDir(cleanup, 'dsh-relay-mf02-throw-')
  const throwHarness = await makeRelayHarness(cleanup, throwBase, {
    streamImpl: async (call) => {
      if (call.namespace !== 'workspace' || call.method !== 'follow') return undefined
      let yielded = false
      return {
        [Symbol.asyncIterator]() {
          return {
            next: async () => {
              if (!yielded) {
                yielded = true
                return {
                  done: false,
                  value: {
                    type: 'baseline',
                    value: {
                      items: [...throwHarness.state.workspaces.values()].map((w) => ({ ...w, sessionIds: [...w.sessionIds] })),
                      environments: [],
                      archivedSessionIds: [],
                      pinnedSessionIds: [],
                    },
                  },
                }
              }
              throw new Error('follow stream broken')
            },
            return: async () => ({ done: true, value: undefined }),
          }
        },
      }
    },
  })
  throwHarness.state.sessions.set('s-throw', { sessionId: 's-throw', running: false, title: 'Idle' })
  throwHarness.state.workspaces.set('ws-throw', {
    workspaceId: 'ws-throw',
    path: throwBase,
    title: 'Throw WS',
    sessionIds: ['s-throw'],
    defaultEnvironmentId: 'env-throw',
  })
  throwHarness.store.share('s-throw')
  const throwRes = await sendJson(throwHarness.srv.url, '/_dsh/zen-remote/relay/v1/workspaces/delete', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-throw' },
  })
  assert.equal(throwRes.status, 500)
  assert.equal(throwRes.json.error.code, 'internal')
  assert.equal(throwHarness.state.calls.some((c) => c.namespace === 'workspace' && c.method === 'delete'), false)
  assert.equal(throwHarness.store.isShared('s-throw'), true)

  // 2. Follow stream ends prematurely (done: true) after baseline.
  const eofBase = makeTempDir(cleanup, 'dsh-relay-mf02-eof-')
  const eofHarness = await makeRelayHarness(cleanup, eofBase, {
    streamImpl: async (call) => {
      if (call.namespace !== 'workspace' || call.method !== 'follow') return undefined
      return (async function* () {
        yield {
          type: 'baseline',
          value: {
            items: [...eofHarness.state.workspaces.values()].map((w) => ({ ...w, sessionIds: [...w.sessionIds] })),
            environments: [],
            archivedSessionIds: [],
            pinnedSessionIds: [],
          },
        }
      })()
    },
  })
  eofHarness.state.sessions.set('s-eof', { sessionId: 's-eof', running: false, title: 'Idle' })
  eofHarness.state.workspaces.set('ws-eof', {
    workspaceId: 'ws-eof',
    path: eofBase,
    title: 'EOF WS',
    sessionIds: ['s-eof'],
    defaultEnvironmentId: 'env-eof',
  })
  eofHarness.store.share('s-eof')
  const eofRes = await sendJson(eofHarness.srv.url, '/_dsh/zen-remote/relay/v1/workspaces/delete', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-eof' },
  })
  assert.equal(eofRes.status, 500)
  assert.equal(eofRes.json.error.code, 'internal')
  assert.equal(eofHarness.state.calls.some((c) => c.namespace === 'workspace' && c.method === 'delete'), false)
  assert.equal(eofHarness.store.isShared('s-eof'), true)

  // 3. Delayed member upsert arrives 2 event-loop turns after workspace/delete before remove.
  const delayedBase = makeTempDir(cleanup, 'dsh-relay-mf02-delayed-')
  const delayedHarness = await makeRelayHarness(cleanup, delayedBase, {
    invokeImpl: async (call, state) => {
      if (call.namespace === 'workspace' && call.method === 'delete') {
        const wsId = call.args.request.workspaceId
        state.workspaces.delete(wsId)
        setImmediate(() => {
          setImmediate(() => {
            state.broadcastFollow({
              type: 'upsert',
              workspace: {
                workspaceId: wsId,
                path: delayedBase,
                title: 'Delayed WS',
                sessionIds: ['s-base', 's-delayed'],
                defaultEnvironmentId: 'env-delayed',
              },
            })
            setImmediate(() => {
              state.broadcastFollow({ type: 'remove', workspaceId: wsId })
            })
          })
        })
        return { deleted: true }
      }
      return undefined
    },
  })
  delayedHarness.state.sessions.set('s-base', { sessionId: 's-base', running: false, title: 'Base' })
  delayedHarness.state.sessions.set('s-delayed', { sessionId: 's-delayed', running: false, title: 'Delayed' })
  delayedHarness.state.workspaces.set('ws-delayed', {
    workspaceId: 'ws-delayed',
    path: delayedBase,
    title: 'Delayed WS',
    sessionIds: ['s-base'],
    defaultEnvironmentId: 'env-delayed',
  })
  delayedHarness.store.share('s-base')
  delayedHarness.store.share('s-delayed')
  const delayedRes = await sendJson(delayedHarness.srv.url, '/_dsh/zen-remote/relay/v1/workspaces/delete', {
    headers: RELAY_AUTH,
    body: { workspaceId: 'ws-delayed' },
  })
  assert.equal(delayedRes.status, 200)
  assert.equal(delayedRes.json.deleted, true)
  assert.deepEqual([...delayedRes.json.unsharedSessionIds].sort(), ['s-base', 's-delayed'])
  assert.equal(delayedHarness.store.isShared('s-base'), false)
  assert.equal(delayedHarness.store.isShared('s-delayed'), false)
})

test('MF-02: pre-delete removal followed by EOF returns 500, and pre-delete removal with open stream returns 404, with zero workspace/delete calls', async (t) => {
  const cleanup = createCleanupStack(t)
  const cases = [
    { name: 'remove+eof', frame: { type: 'remove', workspaceId: 'ws-pre' }, sendEof: true, expectedStatus: 500, expectedCode: 'internal' },
    { name: 'replace-drop+eof', frame: { type: 'replace', value: { items: [] } }, sendEof: true, expectedStatus: 500, expectedCode: 'internal' },
    { name: 'remove+open', frame: { type: 'remove', workspaceId: 'ws-pre' }, sendEof: false, expectedStatus: 404, expectedCode: 'workspace/not-found' },
  ]

  for (const tc of cases) {
    for (const activityResult of [[], [{ kind: 'turn' }]]) {
      const label = `${tc.name}:${activityResult.length > 0 ? 'active' : 'idle'}`
      const base = makeTempDir(cleanup, `dsh-relay-mf02-${tc.name}-`)
    let pushFrame
    let closeStream
    let frameYielded = false
    let markEofDelivered
    const eofDelivered = new Promise((resolve) => { markEofDelivered = resolve })
    let markNextAfterFrame
    const nextAfterFrame = new Promise((resolve) => { markNextAfterFrame = resolve })

    const harness = await makeRelayHarness(cleanup, base, {
      streamImpl: async (call) => {
        if (call.namespace !== 'workspace' || call.method !== 'follow') return undefined
        const queue = [{
          type: 'baseline',
          value: {
            items: [...harness.state.workspaces.values()].map((w) => ({ ...w, sessionIds: [...w.sessionIds] })),
            environments: [],
            archivedSessionIds: [],
            pinnedSessionIds: [],
          },
        }]
        const waiters = []
        let done = false
        pushFrame = (frame) => {
          if (done) return
          if (waiters.length > 0) waiters.shift()({ value: frame, done: false })
          else queue.push(frame)
        }
        closeStream = () => {
          if (done) return
          done = true
          while (waiters.length > 0) waiters.shift()({ value: undefined, done: true })
        }
        call.signal?.addEventListener('abort', closeStream, { once: true })
        return {
          [Symbol.asyncIterator]() {
            return {
              next: async () => {
                if (frameYielded) markNextAfterFrame()
                let step
                if (queue.length > 0) step = { value: queue.shift(), done: false }
                else if (done) step = { value: undefined, done: true }
                else step = await new Promise((resolve) => waiters.push(resolve))
                if (step.done) markEofDelivered()
                else if (step.value?.type === tc.frame.type) frameYielded = true
                return step
              },
              return: async () => {
                closeStream()
                return { value: undefined, done: true }
              },
            }
          },
        }
      },
      checkSessionActivity: async () => {
        pushFrame(tc.frame)
        if (tc.sendEof) {
          closeStream()
          await eofDelivered
        } else {
          await nextAfterFrame
        }
        await new Promise((resolve) => setImmediate(resolve))
        return activityResult
      },
    })
    harness.state.sessions.set('s-pre', { sessionId: 's-pre', running: false, title: 'Idle' })
    harness.state.workspaces.set('ws-pre', {
      workspaceId: 'ws-pre',
      path: base,
      title: 'Pre-removed WS',
      sessionIds: ['s-pre'],
      defaultEnvironmentId: 'env-pre',
    })
    harness.store.share('s-pre')

    const res = await sendJson(harness.srv.url, '/_dsh/zen-remote/relay/v1/workspaces/delete', {
      headers: RELAY_AUTH,
      body: { workspaceId: 'ws-pre' },
    })
    assert.equal(res.status, tc.expectedStatus, label)
    assert.equal(res.json.error.code, tc.expectedCode, label)
    assert.equal(harness.state.calls.some((c) => c.namespace === 'workspace' && c.method === 'delete'), false, label)
    assert.equal(harness.store.isShared('s-pre'), true, label)
    }
  }
})

test('MF-03: physical duplicate detection rejects symlink alias before updateEnvironment without misreporting valid or offline paths', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-mf03-')
  const validA = path.join(base, 'valid-a')
  const realDir = path.join(base, 'real-dir')
  const aliasDir = path.join(base, 'alias-dir')
  const offlineLegacy = path.join(base, 'offline-legacy')
  fs.mkdirSync(validA, { recursive: true })
  fs.mkdirSync(realDir, { recursive: true })
  fs.symlinkSync(realDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir')

  const { srv, state } = await makeRelayHarness(cleanup, base)
  state.workspaces.set('ws-sym', {
    workspaceId: 'ws-sym',
    path: realDir,
    title: 'Symlink WS',
    sessionIds: [],
    defaultEnvironmentId: 'env-sym',
  })
  state.environments.set('env-sym', {
    environmentId: 'env-sym',
    resources: [{ kind: 'dir', path: realDir }, { kind: 'dir', path: offlineLegacy }],
  })

  const res = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-sym',
      resources: [
        { kind: 'dir', path: validA },
        { kind: 'dir', path: realDir },
        { kind: 'dir', path: aliasDir },
      ],
    },
  })
  assert.equal(res.status, 400)
  assert.equal(res.json.error.code, 'workspace/environment-resources-invalid')
  assert.deepEqual(res.json.error.invalidPaths, [aliasDir])
  assert.equal(state.calls.some((c) => c.namespace === 'workspace' && c.method === 'updateEnvironment'), false)

  const withOffline = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-sym',
      resources: [
        { kind: 'dir', path: offlineLegacy },
        { kind: 'dir', path: validA },
        { kind: 'dir', path: realDir },
        { kind: 'dir', path: aliasDir },
      ],
    },
  })
  assert.equal(withOffline.status, 400)
  assert.deepEqual(withOffline.json.error.invalidPaths, [aliasDir])
  assert.equal(state.calls.some((c) => c.namespace === 'workspace' && c.method === 'updateEnvironment'), false)
})

test('MF-03: newly added [realDir, aliasDir] reports aliasDir, and failure re-check reports only duplicate without offline legacy path', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-mf03-raw-')
  const storedDir = path.join(base, 'stored')
  const realDir = path.join(base, 'real-dir')
  const aliasDir = path.join(base, 'alias-dir')
  const toctouDir = path.join(base, 'toctou-dir')
  const offlineLegacy = path.join(base, 'offline-legacy')
  const symlinkType = process.platform === 'win32' ? 'junction' : 'dir'
  fs.mkdirSync(storedDir, { recursive: true })
  fs.mkdirSync(realDir, { recursive: true })
  fs.mkdirSync(toctouDir, { recursive: true })
  fs.symlinkSync(realDir, aliasDir, symlinkType)

  const { srv, state } = await makeRelayHarness(cleanup, base, {
    invokeImpl: async (call) => {
      if (call.namespace === 'workspace' && call.method === 'updateEnvironment') {
        fs.rmSync(toctouDir, { recursive: true, force: true })
        fs.symlinkSync(realDir, toctouDir, symlinkType)
        throw Object.assign(new Error('invalid resources'), {
          code: 'workspace/environment-resources-invalid',
          details: { resources: call.args.request.resources },
        })
      }
      return undefined
    },
  })
  state.workspaces.set('ws-new-dup', {
    workspaceId: 'ws-new-dup',
    path: storedDir,
    title: 'New Dup WS',
    sessionIds: [],
    defaultEnvironmentId: 'env-new-dup',
  })
  state.environments.set('env-new-dup', {
    environmentId: 'env-new-dup',
    resources: [{ kind: 'dir', path: storedDir }, { kind: 'dir', path: offlineLegacy }],
  })

  // 1. Pre-check with two newly added dirs [realDir, aliasDir] (neither previously stored).
  const precheck = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-new-dup',
      resources: [
        { kind: 'dir', path: storedDir },
        { kind: 'dir', path: realDir },
        { kind: 'dir', path: aliasDir },
      ],
    },
  })
  assert.equal(precheck.status, 400)
  assert.equal(precheck.json.error.code, 'workspace/environment-resources-invalid')
  assert.deepEqual(precheck.json.error.invalidPaths, [aliasDir])
  assert.equal(state.calls.some((c) => c.namespace === 'workspace' && c.method === 'updateEnvironment'), false)

  // 2. Failure re-check when updateEnvironment rejects with details.resources containing duplicate + offline legacy dir.
  const recheck = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-new-dup',
      resources: [
        { kind: 'dir', path: realDir },
        { kind: 'dir', path: offlineLegacy },
        { kind: 'dir', path: toctouDir },
      ],
    },
  })
  assert.equal(recheck.status, 400)
  assert.equal(recheck.json.error.code, 'workspace/environment-resources-invalid')
  assert.deepEqual(recheck.json.error.invalidPaths, [toctouDir])
  assert.equal(state.calls.filter((c) => c.namespace === 'workspace' && c.method === 'updateEnvironment').length, 1)
})

test('MF-04: edit failure re-check preserves 429 too-many-invokes when fsLimiter saturates during updateEnvironment', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createRemoteFsLimiter } = await loadRemoteFs()
  const base = makeTempDir(cleanup, 'dsh-relay-mf04-')
  const proj = path.join(base, 'proj')
  fs.mkdirSync(proj, { recursive: true })

  const fsLimiter = createRemoteFsLimiter(1)
  let releaseHold
  let heldPromise
  const { srv, state } = await makeRelayHarness(cleanup, base, {
    fsLimiter,
    invokeImpl: async (call) => {
      if (call.namespace === 'workspace' && call.method === 'updateEnvironment') {
        heldPromise = fsLimiter.run(() => new Promise((resolve) => { releaseHold = resolve }))
        throw Object.assign(new Error('invalid resources'), {
          code: 'workspace/environment-resources-invalid',
        })
      }
      return undefined
    },
  })
  state.workspaces.set('ws-recheck', {
    workspaceId: 'ws-recheck',
    path: proj,
    title: 'Recheck WS',
    sessionIds: [],
    defaultEnvironmentId: 'env-recheck',
  })
  state.environments.set('env-recheck', {
    environmentId: 'env-recheck',
    resources: [{ kind: 'dir', path: proj }],
  })

  try {
    const res = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
      headers: RELAY_AUTH,
      body: {
        workspaceId: 'ws-recheck',
        resources: [{ kind: 'dir', path: proj }],
      },
    })
    assert.equal(res.status, 429)
    assert.equal(res.json.ok, false)
    assert.equal(res.json.renamed, false)
    assert.equal(res.json.foldersUpdated, false)
    assert.equal(res.json.error.code, 'too-many-invokes')
  } finally {
    releaseHold?.()
    await heldPromise
  }
})

test('KMN-71 A2: /relay/v1/workspaces/edit rejects unreadable primary on folder update while allowing non-primary unavailable, primary removal, and rename-only', async (t) => {
  const cleanup = createCleanupStack(t)
  const base = makeTempDir(cleanup, 'dsh-relay-kmn71-a2-')
  const readableA = path.join(base, 'readable-a')
  const readableB = path.join(base, 'readable-b')
  const primaryMissing = path.join(base, 'primary-missing')
  const secondaryMissing = path.join(base, 'secondary-missing')
  const toctouPrimary = path.join(base, 'toctou-primary')
  fs.mkdirSync(readableA, { recursive: true })
  fs.mkdirSync(readableB, { recursive: true })
  fs.mkdirSync(toctouPrimary, { recursive: true })

  const { srv, state } = await makeRelayHarness(cleanup, base)
  state.workspaces.set('ws-sec', {
    workspaceId: 'ws-sec',
    path: readableA,
    title: 'Sec WS',
    sessionIds: [],
    defaultEnvironmentId: 'env-sec',
  })
  state.environments.set('env-sec', {
    environmentId: 'env-sec',
    resources: [{ kind: 'dir', path: readableA }, { kind: 'dir', path: secondaryMissing }],
  })

  state.workspaces.set('ws-prim', {
    workspaceId: 'ws-prim',
    path: primaryMissing,
    title: 'Prim WS',
    sessionIds: [],
    defaultEnvironmentId: 'env-prim',
  })
  state.environments.set('env-prim', {
    environmentId: 'env-prim',
    resources: [{ kind: 'dir', path: primaryMissing }, { kind: 'dir', path: readableA }],
  })

  state.workspaces.set('ws-toctou', {
    workspaceId: 'ws-toctou',
    path: toctouPrimary,
    title: 'Toctou WS',
    sessionIds: [],
    defaultEnvironmentId: 'env-toctou',
  })
  state.environments.set('env-toctou', {
    environmentId: 'env-toctou',
    resources: [{ kind: 'dir', path: toctouPrimary }, { kind: 'dir', path: readableA }],
  })

  const promoteBad = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-sec',
      resources: [
        { kind: 'dir', path: secondaryMissing },
        { kind: 'dir', path: readableA },
      ],
    },
  })
  assert.equal(promoteBad.status, 400)
  assert.equal(promoteBad.json.ok, false)
  assert.equal(promoteBad.json.renamed, false)
  assert.equal(promoteBad.json.foldersUpdated, false)
  assert.equal(promoteBad.json.error.code, 'workspace/environment-resources-invalid')
  assert.equal(promoteBad.json.error.message, 'Primary directory is unavailable')
  assert.deepEqual(promoteBad.json.error.invalidPaths, [secondaryMissing])
  assert.equal(state.calls.some((c) => c.namespace === 'workspace' && c.method === 'updateEnvironment'), false)

  const keepNonPrimary = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-sec',
      resources: [
        { kind: 'dir', path: readableA },
        { kind: 'dir', path: secondaryMissing },
        { kind: 'dir', path: readableB },
      ],
    },
  })
  assert.equal(keepNonPrimary.status, 200)
  assert.equal(keepNonPrimary.json.ok, true)
  assert.equal(keepNonPrimary.json.foldersUpdated, true)
  assert.deepEqual(
    state.environments.get('env-sec').resources.map((r) => r.path),
    [readableA, secondaryMissing, readableB],
  )

  const renameOnly = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-prim',
      title: 'Renamed Dead Primary',
    },
  })
  assert.equal(renameOnly.status, 200)
  assert.equal(renameOnly.json.ok, true)
  assert.equal(renameOnly.json.renamed, true)
  assert.equal(renameOnly.json.foldersUpdated, false)
  assert.equal(state.workspaces.get('ws-prim').title, 'Renamed Dead Primary')

  const updateCountBeforeKeepDead = state.calls.filter((c) => c.namespace === 'workspace' && c.method === 'updateEnvironment').length
  const keepDeadPrimary = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-prim',
      title: 'Renamed Before Reject',
      resources: [
        { kind: 'dir', path: primaryMissing },
        { kind: 'dir', path: readableA },
        { kind: 'dir', path: readableB },
      ],
    },
  })
  assert.equal(keepDeadPrimary.status, 400)
  assert.equal(keepDeadPrimary.json.ok, false)
  assert.equal(keepDeadPrimary.json.renamed, true)
  assert.equal(keepDeadPrimary.json.foldersUpdated, false)
  assert.equal(keepDeadPrimary.json.error.code, 'workspace/environment-resources-invalid')
  assert.equal(keepDeadPrimary.json.error.message, 'Primary directory is unavailable')
  assert.deepEqual(keepDeadPrimary.json.error.invalidPaths, [primaryMissing])
  assert.equal(
    state.calls.filter((c) => c.namespace === 'workspace' && c.method === 'updateEnvironment').length,
    updateCountBeforeKeepDead,
  )

  const removeDeadPrimary = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-prim',
      resources: [{ kind: 'dir', path: readableA }],
    },
  })
  assert.equal(removeDeadPrimary.status, 200)
  assert.equal(removeDeadPrimary.json.ok, true)
  assert.equal(removeDeadPrimary.json.foldersUpdated, true)
  assert.deepEqual(
    state.environments.get('env-prim').resources.map((r) => r.path),
    [readableA],
  )
  assert.equal(removeDeadPrimary.json.workspace.path, readableA)

  fs.rmdirSync(toctouPrimary)
  const updateCountBeforeToctou = state.calls.filter((c) => c.namespace === 'workspace' && c.method === 'updateEnvironment').length
  const toctouRes = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/workspaces/edit', {
    headers: RELAY_AUTH,
    body: {
      workspaceId: 'ws-toctou',
      resources: [
        { kind: 'dir', path: toctouPrimary },
        { kind: 'dir', path: readableB },
      ],
    },
  })
  assert.equal(toctouRes.status, 400)
  assert.equal(toctouRes.json.ok, false)
  assert.equal(toctouRes.json.error.code, 'workspace/environment-resources-invalid')
  assert.equal(toctouRes.json.error.message, 'Primary directory is unavailable')
  assert.deepEqual(toctouRes.json.error.invalidPaths, [toctouPrimary])
  assert.equal(
    state.calls.filter((c) => c.namespace === 'workspace' && c.method === 'updateEnvironment').length,
    updateCountBeforeToctou,
  )
})
