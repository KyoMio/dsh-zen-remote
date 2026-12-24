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
  return fs.realpathSync(raw)
}

async function startServer(cleanup, handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: String(err) }))
      } else {
        res.end()
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  cleanup.add(() => new Promise((resolve) => server.close(() => resolve())))
  const port = server.address().port
  return { server, port, url: `http://127.0.0.1:${port}` }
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

function makeRelayHarness(cleanup, base, initial = {}) {
  const state = {
    allow: initial.allow ?? true,
    roots: initial.roots ?? [],
    hasSupport: initial.hasSupport ?? true,
    workspaces: new Map(),
    environments: new Map(),
    sessions: new Map(),
    calls: [],
    invokeImpl: initial.invokeImpl,
  }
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
          state.workspaces.delete(call.args.request.workspaceId)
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
        if (call.namespace === 'workspace' && call.method === 'follow') {
          return (async function* () {
            yield {
              type: 'baseline',
              value: {
                items: [...state.workspaces.values()].map((w) => ({ ...w, sessionIds: [...w.sessionIds] })),
                environments: [...state.environments.values()].map((e) => ({ ...e, resources: [...e.resources] })),
                archivedSessionIds: [],
                pinnedSessionIds: [],
              },
            }
          })()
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
      fsLimiter: createRemoteFsLimiter(4),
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
  assert.deepEqual(hsOn.json.capabilities, ['models/catalog', 'directory-picker/browse', 'workspace/manage'])
  assert.equal(hsOn.json.hostPlatform, process.platform)
  assert.equal(hsOn.json.hostHome, os.homedir())

  // 0.3.x host (hasSupport=false) omits workspace/manage but keeps directory-picker/browse.
  state.hasSupport = false
  const hs03 = await sendJson(srv.url, '/_dsh/zen-remote/relay/v1/handshake', { headers: RELAY_AUTH, body: {} })
  assert.deepEqual(hs03.json.capabilities, ['models/catalog', 'directory-picker/browse'])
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
  assert.deepEqual(hsOff.json.capabilities, ['models/catalog'])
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
