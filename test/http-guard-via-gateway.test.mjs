/* dsh-zen-remote · via-gateway host-operation wall (src/http.ts)
 *
 * A browser reaching DSH through the gateway must not trigger operations
 * that act on the machine running DSH: native open/reveal, application
 * catalog/launch/icons, better-sidebar external open, Typert desktop-file and
 * directory-picker RPCs, or settings document opening. Every guarded path is
 * exercised over a real HTTP socket, and non-matching requests must reach the
 * next handler with their request body still readable.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { closeServerGracefully } = require('./helpers/cleanup.cjs')

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { guardRemoteConnection, createRemoteConnectionGuard } = await import(pathToFileURL(join(root, 'lib', 'http.js')).href)
const { ADAPTERS } = await import(pathToFileURL(join(root, 'lib', 'adapters', 'index.js')).href)

const VIA = { 'x-zen-remote-via': 'gateway' }
const forwarded = []
let nextBody = ''

const server = createServer((req, res) => {
  guardRemoteConnection(req, res, async () => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    nextBody = Buffer.concat(chunks).toString('utf8')
    forwarded.push({ method: req.method, url: req.url, body: nextBody })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ forwarded: true, body: nextBody }))
  }).catch((error) => {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: String(error) }))
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
test.after(() => closeServerGracefully(server))

async function request({ method = 'GET', path, headers = {}, body }) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      ...headers,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  })
  const text = await response.text()
  let json
  try { json = JSON.parse(text) } catch { json = undefined }
  return { status: response.status, headers: response.headers, text, json }
}

function clearForwarded() {
  forwarded.length = 0
  nextBody = ''
}

test('local direct requests reach the next handler untouched with their body readable', async () => {
  clearForwarded()
  const body = '{"hello":"local"}'
  const res = await request({ method: 'POST', path: '/api/desktopFiles/canOpen', body })
  assert.equal(res.status, 200)
  assert.equal(res.json.forwarded, true)
  assert.equal(res.json.body, body, 'the request stream was not consumed by the guard')
  const present = await request({ method: 'POST', path: '/api/present.open', body })
  assert.equal(present.status, 200)
  assert.equal(present.json.forwarded, true)
})

test('non-matching via-gateway requests reach next with their body intact', async () => {
  clearForwarded()
  const body = '{"payload":"kept"}'
  for (const [method, path] of [
    ['GET', '/api/present.host'],
    ['GET', '/api/session/list'],
    ['POST', '/api/session/list'],
    ['POST', '/api/directoryPicker/list'],
    ['POST', '/api/directoryPicker/createDirectory'],
    ['POST', '/api/settings/describe'],
    ['POST', '/sidebar/api/fs.tree'],
    ['GET', '/open-in-app/icons'],
    ['POST', '/api/other/action'],
  ]) {
    const res = await request({ method, path, headers: VIA, body: method === 'POST' ? body : undefined })
    assert.equal(res.status, 200, `${method} ${path} must pass through`)
    assert.equal(res.json.forwarded, true, `${method} ${path}`)
    if (method === 'POST') assert.equal(res.json.body, body, `${method} ${path} consumed the request stream`)
  }
})

test('present.open and changes.open answer GET [] and refuse POST via-gateway without touching present.host', async () => {
  for (const path of ['/api/present.open', '/api/changes.open']) {
    clearForwarded()
    const get = await request({ path, headers: VIA })
    assert.equal(get.status, 200)
    assert.deepEqual(get.json, [])
    assert.equal(forwarded.length, 0)
    const post = await request({ method: 'POST', path, headers: VIA, body: { action: 'open' } })
    assert.equal(post.status, 403)
    assert.equal(post.json.error.code, 'via-gateway')
    assert.equal(forwarded.length, 0)
  }
  clearForwarded()
  const host = await request({ path: '/api/present.host', headers: VIA })
  assert.equal(host.status, 200)
  assert.equal(host.json.forwarded, true, '/api/present.host must remain reachable')
})

test('open-in-app apps/open/icon are walled with the documented statuses', async () => {
  clearForwarded()
  const apps = await request({ path: '/open-in-app/apps', headers: VIA })
  assert.equal(apps.status, 200)
  assert.deepEqual(apps.json, { apps: [] })
  const appsPost = await request({ method: 'POST', path: '/open-in-app/apps', headers: VIA, body: {} })
  assert.equal(appsPost.status, 403)
  assert.equal(appsPost.json.error.code, 'via-gateway')
  const open = await request({ method: 'POST', path: '/open-in-app/open', headers: VIA, body: { app: 'finder', path: '/tmp' } })
  assert.equal(open.status, 403)
  assert.equal(open.json.error.code, 'via-gateway')
  for (const path of ['/open-in-app/icon', '/open-in-app/icon/finder', '/open-in-app/icon/missing/extra']) {
    const icon = await request({ path, headers: VIA })
    assert.equal(icon.status, 404, path)
    assert.equal(icon.json.error.code, 'via-gateway', path)
  }
  assert.equal(forwarded.length, 0)
})

test('default guardRemoteConnection is plugin-agnostic and passes /sidebar/api/open.external through', async () => {
  clearForwarded()
  const res = await request({ method: 'POST', path: '/sidebar/api/open.external', headers: VIA, body: { sessionId: 's', url: 'https://x' } })
  assert.equal(res.status, 200)
  assert.equal(res.json.forwarded, true)
  assert.equal(forwarded.length, 1)
})

test('createRemoteConnectionGuard refuses adapter-declared viaGatewayRefusals with 403 via-gateway', async (t) => {
  const adapterRefusals = ADAPTERS.flatMap((adapter) => adapter.viaGatewayRefusals ?? [])
  assert.ok(adapterRefusals.length > 0, 'adapters declare at least one viaGatewayRefusal rule')

  const customForwarded = []
  const guard = createRemoteConnectionGuard({
    extraRefusals: [
      ...adapterRefusals,
      { path: '/plugin/prefix', match: 'prefix', methods: ['GET', 'POST'], status: 404 },
      { path: '/plugin/any-method' },
    ],
  })
  const customServer = createServer((req, res) => {
    guard(req, res, async () => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      customForwarded.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ forwarded: true }))
    }).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(error) }))
    })
  })
  await new Promise((resolve) => customServer.listen(0, '127.0.0.1', resolve))
  const customPort = customServer.address().port
  t.after(() => closeServerGracefully(customServer))

  const send = async ({ method = 'GET', path, headers = {}, body }) => {
    const response = await fetch(`http://127.0.0.1:${customPort}${path}`, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let json
    try { json = JSON.parse(text) } catch { json = undefined }
    return { status: response.status, json }
  }

  // Adapter-declared POST /sidebar/api/open.external is refused via-gateway.
  const openPost = await send({ method: 'POST', path: '/sidebar/api/open.external', headers: VIA, body: { sessionId: 's', url: 'https://x' } })
  assert.equal(openPost.status, 403)
  assert.equal(openPost.json.error.code, 'via-gateway')

  // Non-matching method on the same path passes through.
  const openGet = await send({ method: 'GET', path: '/sidebar/api/open.external', headers: VIA })
  assert.equal(openGet.status, 200)
  assert.equal(openGet.json.forwarded, true)

  // Local (non-via-gateway) request still passes through.
  const openLocal = await send({ method: 'POST', path: '/sidebar/api/open.external', body: { sessionId: 's', url: 'https://x' } })
  assert.equal(openLocal.status, 200)
  assert.equal(openLocal.json.forwarded, true)

  // Prefix rule with custom status 404 refuses exact path and subpaths, not sibling prefix.
  for (const path of ['/plugin/prefix', '/plugin/prefix/child']) {
    const res = await send({ method: 'GET', path, headers: VIA })
    assert.equal(res.status, 404, path)
    assert.equal(res.json.error.code, 'via-gateway', path)
  }
  const sibling = await send({ method: 'GET', path: '/plugin/prefix-other', headers: VIA })
  assert.equal(sibling.status, 200)
  assert.equal(sibling.json.forwarded, true)

  // Rule with omitted methods refuses any HTTP method with default 403.
  const anyMethod = await send({ method: 'DELETE', path: '/plugin/any-method', headers: VIA })
  assert.equal(anyMethod.status, 403)
  assert.equal(anyMethod.json.error.code, 'via-gateway')

  assert.equal(customForwarded.length, 3)
})

test('native GUARDED_RPCS paths take precedence over extraRefusals rules', async (t) => {
  const guard = createRemoteConnectionGuard({
    extraRefusals: [
      { path: '/api/desktopFiles/canOpen', methods: ['POST'], status: 404 },
      { path: '/api/desktopFiles', match: 'prefix', status: 404 },
    ],
  })
  const customForwarded = []
  const customServer = createServer((req, res) => {
    guard(req, res, async () => {
      customForwarded.push({ method: req.method, url: req.url })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ forwarded: true }))
    }).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(error) }))
    })
  })
  await new Promise((resolve) => customServer.listen(0, '127.0.0.1', resolve))
  const customPort = customServer.address().port
  t.after(() => closeServerGracefully(customServer))

  const send = async ({ method = 'GET', path, headers = {}, body }) => {
    const response = await fetch(`http://127.0.0.1:${customPort}${path}`, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let json
    try { json = JSON.parse(text) } catch { json = undefined }
    return { status: response.status, json }
  }

  // The overlapping adapter-style rules never shadow the native Typert envelope.
  const post = await send({
    method: 'POST', path: '/api/desktopFiles/canOpen', headers: VIA,
    body: { type: 'client-request', rpcId: 'rpc-native', method: 'desktopFiles/canOpen', payload: {} },
  })
  assert.equal(post.status, 200)
  assert.deepEqual(post.json, { type: 'server-response', rpcId: 'rpc-native', result: { ok: true, value: false } })

  // Native non-POST handling still answers 403 via-gateway, not the rule status.
  const get = await send({ method: 'GET', path: '/api/desktopFiles/canOpen', headers: VIA })
  assert.equal(get.status, 403)
  assert.equal(get.json.error.code, 'via-gateway')

  // The prefix rule still refuses non-native paths under its prefix.
  const other = await send({ method: 'POST', path: '/api/desktopFiles/future', headers: VIA, body: {} })
  assert.equal(other.status, 404)
  assert.equal(other.json.error.code, 'via-gateway')

  // Without a matching path the request reaches next.
  const pass = await send({ method: 'GET', path: '/api/session/list', headers: VIA })
  assert.equal(pass.status, 200)
  assert.equal(pass.json.forwarded, true)
  assert.equal(customForwarded.length, 1)
})

test('desktopFiles and settings host RPCs answer matched Typert envelopes with the caller rpcId', async () => {
  const cases = [
    ['/api/desktopFiles/canOpen', { type: 'server-response', rpcId: 'rpc-can-open', result: { ok: true, value: false } }],
    ['/api/desktopFiles/applications', { type: 'server-response', rpcId: 'rpc-apps', result: { ok: true, value: [] } }],
    ['/api/desktopFiles/open', {
      type: 'server-response', rpcId: 'rpc-open',
      result: { ok: false, error: { code: 'via-gateway', message: 'Host desktop file actions are unavailable over remote access', details: {} } },
    }],
    ['/api/directoryPicker/pick', {
      type: 'server-response', rpcId: 'rpc-pick',
      result: { ok: false, error: { code: 'via-gateway', message: 'Native host directory picker is unavailable over remote access', details: {} } },
    }],
    ['/api/settings/openSettingsDocument', {
      type: 'server-response', rpcId: 'rpc-settings',
      result: { ok: false, error: { code: 'via-gateway', message: 'Opening host configuration files is unavailable over remote access', details: {} } },
    }],
  ]
  for (const [path, expected] of cases) {
    clearForwarded()
    const res = await request({
      method: 'POST', path, headers: VIA,
      body: { type: 'client-request', rpcId: expected.rpcId, method: path.slice('/api/'.length), payload: {} },
    })
    assert.equal(res.status, 200, path)
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/, path)
    assert.deepEqual(res.json, expected, path)
    assert.equal(forwarded.length, 0, path)
  }
})

test('guarded RPC calls fall back to 403 via-gateway for non-POST or unusable rpcId', async () => {
  clearForwarded()
  const get = await request({ path: '/api/desktopFiles/canOpen', headers: VIA })
  assert.equal(get.status, 403)
  assert.equal(get.json.error.code, 'via-gateway')
  for (const body of [
    '{',
    JSON.stringify({ type: 'client-request', method: 'desktopFiles/canOpen' }),
    JSON.stringify({ type: 'client-request', rpcId: 42 }),
    JSON.stringify({ type: 'client-request', rpcId: '' }),
    JSON.stringify({ type: 'client-request', rpcId: null }),
    JSON.stringify({ type: 'client-request', rpcId: 'rpc', padding: 'x'.repeat(64 * 1024) }),
  ]) {
    const res = await request({ method: 'POST', path: '/api/desktopFiles/canOpen', headers: VIA, body })
    assert.equal(res.status, 403, `body=${body.slice(0, 40)}`)
    assert.equal(res.json.error.code, 'via-gateway')
  }
  assert.equal(forwarded.length, 0)
})
