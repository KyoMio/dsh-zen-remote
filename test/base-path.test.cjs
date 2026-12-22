'use strict'

const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const vm = require('node:vm')
const { startGateway, request, stopAll, pairDevice, REMOTE_HEADERS } = require('./util.cjs')

const ROOT = path.resolve(__dirname, '..')
const SW_SOURCE = fs.readFileSync(path.join(ROOT, 'pwa', 'sw.js'), 'utf8')
const INJECT_SOURCE = fs.readFileSync(path.join(ROOT, 'pwa', 'inject.js'), 'utf8')
const OFFLINE_HTML = fs.readFileSync(path.join(ROOT, 'pwa', 'offline.html'), 'utf8')
const DIRECT_CLIENT_SOURCE = fs.readFileSync(path.join(ROOT, 'pwa', 'direct-client.js'), 'utf8')

function createMockUpstream() {
  const seen = []
  const page = [
    '<!doctype html><html lang="en"><head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    '<link rel="manifest" href="/manifest.webmanifest" />',
    '<script src="/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=0123456789ab"></script>',
    '</head><body><div id="root"></div></body></html>',
  ].join('\n')
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url })
    if (req.url === '/api/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, upstreamUrl: req.url }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(page)
  })
  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen }))
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

function makeFakeCaches() {
  const stores = new Map()
  function openStore(name) {
    if (!stores.has(name)) stores.set(name, new Map())
    const map = stores.get(name)
    const keyOf = (req) => (typeof req === 'string' ? req : (req && req.url ? req.url : String(req)))
    return {
      async match(req) {
        const k = keyOf(req)
        if (map.has(k)) return map.get(k)
        try {
          const u = new URL(k, 'https://example.test')
          if (map.has(u.pathname + u.search)) return map.get(u.pathname + u.search)
          if (map.has(u.href)) return map.get(u.href)
        } catch {}
        return undefined
      },
      async put(req, res) { map.set(keyOf(req), res) },
      async delete(req) { return map.delete(keyOf(req)) },
      async keys() { return Array.from(map.keys()).map((u) => ({ url: u })) },
      _map: map,
    }
  }
  return {
    stores,
    open: async (name) => openStore(name),
    keys: async () => Array.from(stores.keys()),
    delete: async (name) => stores.delete(name),
  }
}

function loadSwVm({ basePath = '', fetchImpl }) {
  const listeners = new Map()
  const caches = makeFakeCaches()
  const shownNotifications = []
  const openedWindows = []
  const source = basePath
    ? SW_SOURCE.replace("const BASE_PATH = ''", () => 'const BASE_PATH = ' + JSON.stringify(basePath))
    : SW_SOURCE
  const sandbox = {
    URL,
    URLSearchParams,
    Headers,
    Request,
    Response,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Map,
    Set,
    Promise,
    Date,
    Math,
    JSON,
    RegExp,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Error,
    setTimeout,
    clearTimeout,
    console,
    caches,
    fetch: fetchImpl || (async () => new Response('ok', { status: 200 })),
    self: null,
  }
  sandbox.self = {
    location: { origin: 'https://example.test', href: 'https://example.test' + (basePath ? basePath + '/pwa/sw.js' : '/pwa/sw.js') },
    addEventListener(type, fn) { listeners.set(type, fn) },
    skipWaiting() {},
    clients: {
      claim: async () => {},
      matchAll: async () => [],
      openWindow: async (u) => { openedWindows.push(u) },
    },
    registration: {
      showNotification: async (title, opts) => { shownNotifications.push({ title, opts }) },
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'pwa/sw.js' })
  return { sandbox, listeners, caches, shownNotifications, openedWindows }
}

test('lan-gate-server: default root mode serves root manifest, SW scope "/", and root redirects', async () => {
  const upstream = await createMockUpstream()
  const gw = startGateway(0, upstream.port, {})
  const port = await gw.ready
  try {
    const manifest = await request(port, { path: '/pwa/manifest.json' })
    assert.strictEqual(manifest.status, 200)
    const parsed = JSON.parse(manifest.body)
    assert.strictEqual(parsed.id, '/')
    assert.strictEqual(parsed.start_url, '/')
    assert.strictEqual(parsed.scope, '/')
    assert.strictEqual(parsed.shortcuts[0].url, '/')
    assert.strictEqual(parsed.shortcuts[0].icons[0].src, '/pwa/icons/icon.svg')
    assert.strictEqual(parsed.icons[0].src, '/pwa/icons/icon-192.png')

    const sw = await request(port, { path: '/pwa/sw.js' })
    assert.strictEqual(sw.status, 200)
    assert.strictEqual(sw.headers['service-worker-allowed'], '/')
    assert.ok(sw.body.includes("const BASE_PATH = ''"))

    const handoff = await request(port, { path: '/lan-gate/pwa-handoff' })
    assert.strictEqual(handoff.status, 303)
    assert.strictEqual(handoff.headers.location, '/')

    const page = await request(port, { path: '/', headers: { accept: 'text/html' } })
    assert.strictEqual(page.status, 200)
    assert.ok(page.body.includes('<link rel="manifest" href="/pwa/manifest.json">'))
    assert.ok(page.body.includes('<link rel="stylesheet" href="/pwa/app.css">'))
    assert.ok(!page.body.includes('basePath:"/'))

    // Spoofed X-Forwarded-Prefix must be ignored when LAN_GATE_TRUST_FORWARDED_PREFIX is not enabled
    const spoofed = await request(port, {
      path: '/pwa/manifest.json',
      headers: { ...REMOTE_HEADERS, 'x-forwarded-prefix': '/evil' },
    })
    assert.strictEqual(spoofed.status, 200)
    const spoofedJson = JSON.parse(spoofed.body)
    assert.strictEqual(spoofedJson.scope, '/')
    assert.strictEqual(spoofedJson.start_url, '/')
  } finally {
    await stopAll({ close: (done) => closeServer(upstream.server).then(done) }, gw.child)
  }
})

test('lan-gate-server: explicit LAN_GATE_BASE_PATH=/zen/ prefixes manifest, SW, HTML links, redirects, and upstream routes', async () => {
  const upstream = await createMockUpstream()
  const gw = startGateway(0, upstream.port, { LAN_GATE_BASE_PATH: '/zen/' })
  const port = await gw.ready
  try {
    const { cookie } = await pairDevice(port, 'subpath-phone')

    const manifest = await request(port, { path: '/zen/pwa/manifest.json' })
    assert.strictEqual(manifest.status, 200)
    const parsed = JSON.parse(manifest.body)
    assert.strictEqual(parsed.id, '/zen/')
    assert.strictEqual(parsed.start_url, '/zen/')
    assert.strictEqual(parsed.scope, '/zen/')
    assert.strictEqual(parsed.shortcuts[0].url, '/zen/')
    assert.strictEqual(parsed.shortcuts[0].icons[0].src, '/zen/pwa/icons/icon.svg')
    for (const icon of parsed.icons) {
      assert.ok(icon.src.startsWith('/zen/pwa/icons/'), `expected prefixed icon src, got ${icon.src}`)
    }

    const sw = await request(port, { path: '/zen/pwa/sw.js', headers: { ...REMOTE_HEADERS, cookie } })
    assert.strictEqual(sw.status, 200)
    assert.strictEqual(sw.headers['service-worker-allowed'], '/zen/')
    assert.ok(sw.body.includes('const BASE_PATH = "/zen"'))
    assert.ok(sw.body.includes('var BASE_PATH = \\"/zen\\"'), 'embedded OFFLINE_TEMPLATE carries BASE_PATH')

    const offline = await request(port, { path: '/zen/pwa/offline.html', headers: { ...REMOTE_HEADERS, cookie } })
    assert.strictEqual(offline.status, 200)
    assert.ok(offline.body.includes('var BASE_PATH = "/zen"'))

    const handoff = await request(port, { path: '/zen/lan-gate/pwa-handoff', headers: { ...REMOTE_HEADERS, cookie } })
    assert.strictEqual(handoff.status, 303)
    assert.strictEqual(handoff.headers.location, '/zen/')

    const page = await request(port, {
      path: '/zen/',
      headers: { ...REMOTE_HEADERS, cookie, accept: 'text/html' },
    })
    assert.strictEqual(page.status, 200)
    assert.ok(page.body.includes('href="/zen/pwa/icons/icon.svg"'))
    assert.ok(page.body.includes('href="/zen/pwa/manifest.json?handoff='))
    assert.ok(page.body.includes('href="/zen/pwa/icons/icon-192.png"'))
    assert.ok(page.body.includes('href="/zen/pwa/app.css"'))
    assert.ok(page.body.includes('basePath:"/zen"'))
    assert.ok(page.body.includes('location.pathname==="/zen/lan-gate/pwa-handoff"'))
    assert.ok(page.body.includes('history.replaceState(null,"","/zen/")'))
    assert.ok(page.body.includes('location.replace("/zen/?__dsh_pwa_retry=1")'))

    // Handoff manifest keeps /zen prefix on start_url
    const handoffMatch = /href="(\/zen\/pwa\/manifest\.json\?handoff=[^"]+)"/.exec(page.body)
    assert.ok(handoffMatch, 'handoff manifest link present')
    const handoffManifest = await request(port, { path: handoffMatch[1] })
    assert.strictEqual(handoffManifest.status, 200)
    const handoffJson = JSON.parse(handoffManifest.body)
    assert.ok(handoffJson.start_url.startsWith('/zen/lan-gate/pwa-handoff?t='))
    assert.strictEqual(handoffJson.scope, '/zen/')

    // Prefix-preserving proxy request strips /zen before forwarding to upstream
    const api = await request(port, { path: '/zen/api/ping', headers: { ...REMOTE_HEADERS, cookie } })
    assert.strictEqual(api.status, 200)
    assert.deepStrictEqual(JSON.parse(api.body), { ok: true, upstreamUrl: '/api/ping' })
  } finally {
    await stopAll({ close: (done) => closeServer(upstream.server).then(done) }, gw.child)
  }
})

test('lan-gate-server: trusted X-Forwarded-Prefix works when opted in and rejects open-redirect prefixes', async () => {
  const upstream = await createMockUpstream()
  const gw = startGateway(0, upstream.port, { LAN_GATE_TRUST_FORWARDED_PREFIX: '1' })
  const port = await gw.ready
  try {
    const manifest = await request(port, {
      path: '/pwa/manifest.json',
      headers: { ...REMOTE_HEADERS, 'x-forwarded-prefix': '/zen/' },
    })
    assert.strictEqual(manifest.status, 200)
    const parsed = JSON.parse(manifest.body)
    assert.strictEqual(parsed.id, '/zen/')
    assert.strictEqual(parsed.scope, '/zen/')
    assert.strictEqual(parsed.start_url, '/zen/')

    const handoff = await request(port, {
      path: '/lan-gate/pwa-handoff',
      headers: { ...REMOTE_HEADERS, 'x-forwarded-prefix': '/zen/' },
    })
    assert.strictEqual(handoff.status, 303)
    assert.strictEqual(handoff.headers.location, '/zen/')

    // Malformed / open-redirect prefixes must fall back to root "/"
    for (const badPrefix of ['//evil.com', '/zen/../etc', 'https://evil.com', '/zen?x=1', '/zen#frag', '/zen\\bad']) {
      const badHandoff = await request(port, {
        path: '/lan-gate/pwa-handoff',
        headers: { ...REMOTE_HEADERS, 'x-forwarded-prefix': badPrefix },
      })
      assert.strictEqual(badHandoff.status, 303)
      assert.strictEqual(badHandoff.headers.location, '/', `expected root fallback for bad prefix ${badPrefix}`)
    }
  } finally {
    await stopAll({ close: (done) => closeServer(upstream.server).then(done) }, gw.child)
  }
})

test('pwa/sw.js: precaches, rewrites shell HTML, matches assets, revalidates, and fires push icons under /zen and root', async () => {
  for (const basePath of ['', '/zen']) {
    const prefix = basePath ? basePath : ''
    const rootSlash = basePath ? `${basePath}/` : '/'
    const fetchedUrls = []
    const { sandbox, listeners, caches, shownNotifications, openedWindows } = loadSwVm({
      basePath,
      fetchImpl: async (req) => {
        const u = typeof req === 'string' ? req : req.url
        fetchedUrls.push(u)
        if (u.endsWith('/pwa/manifest.json')) {
          return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } })
        }
        if (u.endsWith('/pwa/offline.html')) {
          return new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
        }
        if (u.endsWith('.svg')) return new Response('<svg/>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
        if (u.endsWith('.png')) return new Response('png', { status: 200, headers: { 'Content-Type': 'image/png' } })
        return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'application/javascript' } })
      },
    })

    // 1. Install precaches under active prefix
    let installPromise
    listeners.get('install')({ waitUntil(p) { installPromise = p } })
    await installPromise
    assert.ok(fetchedUrls.includes(`https://example.test${prefix}/pwa/manifest.json`))
    assert.ok(fetchedUrls.includes(`https://example.test${prefix}/pwa/icons/icon-192.png`))
    assert.ok(fetchedUrls.includes(`https://example.test${prefix}/pwa/offline.html`))

    // 2. sanitizeShellHtml rewrites manifest link and <base href>
    const sanitized = sandbox.sanitizeShellHtml(
      '<html><head><base href="./"><link rel="manifest" href="' + prefix + '/pwa/manifest.json?handoff=tok"></head><body></body></html>',
    )
    assert.ok(sanitized.includes(`<link rel="manifest" href="${prefix}/pwa/manifest.json">`))
    assert.ok(sanitized.includes(`<base href="${rootSlash}">`))

    // 3. Asset & plugin matchers recognize prefixed URLs
    assert.strictEqual(sandbox.isContentAddressedAsset(`${prefix}/assets/index-AbCd1234.js`), true)
    assert.strictEqual(
      sandbox.isPluginComboUrl(new URL(`https://example.test${prefix}/plugins/??foo/client.js&rev=0123456789ab`)),
      true,
    )
    assert.ok(
      sandbox.parsePluginChunkUrl(new URL(`https://example.test${prefix}/plugins/foo/client.chunk.js?rev=0123456789ab`)),
    )
    if (basePath) {
      assert.strictEqual(sandbox.isContentAddressedAsset('/assets/index-AbCd1234.js'), false)
    }

    // 4. revalidateAppShell hits active root URL
    fetchedUrls.length = 0
    await sandbox.revalidateAppShell(null, null, null, 1)
    assert.strictEqual(fetchedUrls[0], `https://example.test${rootSlash}`)

    // 5. Push notification & notificationclick use active prefix
    let pushPromise
    listeners.get('push')({ data: { json: () => ({ title: 'Done', body: 'ok' }) }, waitUntil(p) { pushPromise = p } })
    await pushPromise
    assert.strictEqual(shownNotifications[0].opts.icon, `${prefix}/pwa/icons/icon-192.png`)
    assert.strictEqual(shownNotifications[0].opts.badge, `${prefix}/pwa/icons/badge-96.png`)

    let clickPromise
    listeners.get('notificationclick')({ notification: { close() {}, data: {} }, waitUntil(p) { clickPromise = p } })
    await clickPromise
    assert.strictEqual(openedWindows[0], rootSlash)
  }
})

test('pwa/inject.js: registers SW, prefetches session/list, and loads scripts under /zen and root', () => {
  for (const basePath of ['', '/zen']) {
    const prefix = basePath || ''
    const rootSlash = basePath ? `${basePath}/` : '/'
    const registered = []
    const fetched = []
    const appendedScripts = []
    const swListeners = {}
    const replaced = []
    const scheduledTimers = []
    const windowObj = {
      __DSH_PWA__: { lang: 'en', basePath, hosted: { routeId: 'r1' } },
      location: { origin: 'https://example.test', pathname: rootSlash, search: '', replace(u) { replaced.push(u) } },
      addEventListener() {},
      dispatchEvent() {},
      matchMedia: () => ({ matches: false }),
      fetch: async (url) => {
        fetched.push(url)
        return new Response(JSON.stringify({ type: 'server-response', result: { ok: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      },
      Response,
      URL,
      URLSearchParams,
      CustomEvent: class CustomEvent { constructor(t, d) { this.type = t; this.detail = d && d.detail } },
      navigator: {
        language: 'en',
        serviceWorker: {
          register: async (scriptUrl, opts) => {
            registered.push({ scriptUrl, opts })
            return { active: { postMessage() {} } }
          },
          ready: Promise.resolve({ active: { postMessage() {} } }),
          addEventListener(type, fn) { swListeners[type] = fn },
        },
      },
      document: {
        readyState: 'complete',
        documentElement: { getAttribute: () => null },
        head: { appendChild(el) { appendedScripts.push(el.src) } },
        createElement: () => ({ src: '', async: false }),
        getElementById: () => null,
        querySelector: () => null,
        addEventListener() {},
      },
      localStorage: { removeItem() {}, getItem: () => null, setItem() {} },
      setTimeout: (fn, ms) => { const id = setTimeout(fn, ms); scheduledTimers.push(id); return id },
      clearTimeout,
      console,
    }
    windowObj.window = windowObj
    windowObj.self = windowObj
    try {
      vm.runInNewContext(INJECT_SOURCE, windowObj, { filename: 'pwa/inject.js' })

      assert.strictEqual(registered.length, 1)
      assert.strictEqual(registered[0].scriptUrl, `${prefix}/pwa/sw.js`)
      assert.strictEqual(registered[0].opts.scope, rootSlash)
      assert.ok(appendedScripts.includes(`${prefix}/pwa/touch-gestures.js`))
      assert.ok(appendedScripts.includes(`${prefix}/pwa/direct-client.js`))
      assert.ok(fetched.includes(`${prefix}/api/session/list`))

      swListeners.message({ data: { type: 'dsh-pwa-auth-lost' } })
      assert.strictEqual(replaced[0], rootSlash)
    } finally {
      for (const id of scheduledTimers) clearTimeout(id)
    }
  }
})

test('pwa/offline.html: probes ?zr_probe= under active BASE_PATH (/zen and root)', async () => {
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(OFFLINE_HTML)
  assert.ok(scriptMatch, 'offline.html inline script found')
  for (const basePath of ['', '/zen']) {
    const rootSlash = basePath ? `${basePath}/` : '/'
    const script = basePath
      ? scriptMatch[1].replace("var BASE_PATH = ''", () => 'var BASE_PATH = ' + JSON.stringify(basePath))
      : scriptMatch[1]
    const probed = []
    let nextPollCallback = null
    const retryBtn = { textContent: '', disabled: false, onclick: null }
    const doc = {
      documentElement: { lang: '' },
      title: '',
      hidden: false,
      querySelector(sel) {
        if (sel === 'button') return retryBtn
        return { textContent: '', innerHTML: '', hidden: false }
      },
      addEventListener() {},
    }
    const win = {
      __DSH_OFFLINE_META__: { statusUrl: 'https://console.example.test/api/v1/hosted-pwa/status/route1' },
      location: { search: '', href: `https://example.test${rootSlash}`, replace() {}, reload() {} },
      navigator: { language: 'en' },
      document: doc,
      URLSearchParams,
      URL,
      AbortController,
      Promise,
      Date,
      Math,
      JSON,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Error,
      isFinite,
      setTimeout: (fn, ms) => {
        if (ms !== 5000) nextPollCallback = fn
        return 1
      },
      clearTimeout() {},
      fetch: async (u) => {
        probed.push(u)
        if (String(u).includes('/hosted-pwa/status/')) {
          throw new Error('status_unreachable')
        }
        return new Response('<html><div id="root"></div></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
      },
      addEventListener() {},
    }
    win.window = win
    vm.runInNewContext(script, win, { filename: 'pwa/offline.html' })
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(typeof nextPollCallback, 'function', `expected poll callback on attempt ${i + 1}`)
      const fn = nextPollCallback
      nextPollCallback = null
      fn()
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))
    }
    assert.ok(probed.some((u) => u.startsWith(`${rootSlash}?zr_probe=`)), `expected probe at ${rootSlash}?zr_probe=, got ${JSON.stringify(probed)}`)
  }
})

test('pwa/direct-client.js: resolves ICE/signal endpoints and Road-B path exclusions under /zen and root', async () => {
  for (const basePath of ['', '/zen']) {
    const prefix = basePath || ''
    const fetched = []
    class FakePeerConnection {
      constructor() { this.iceGatheringState = 'complete'; this.localDescription = { sdp: 'v=0' } }
      createDataChannel() { return { readyState: 'connecting', addEventListener() {} } }
      async createOffer() { return { type: 'offer', sdp: 'v=0' } }
      async setLocalDescription() {}
      close() {}
    }
    const scheduledTimers = []
    const win = {
      __DSH_PWA__: { hosted: { routeId: 'r1', hasIceServers: true }, basePath },
      RTCPeerConnection: FakePeerConnection,
      WebSocket: function FakeWs() {},
      location: { origin: 'https://example.test', protocol: 'https:', host: 'example.test' },
      document: { hidden: false, addEventListener() {} },
      addEventListener() {},
      dispatchEvent() {},
      CustomEvent: class CustomEvent { constructor(t, d) { this.type = t; this.detail = d && d.detail } },
      Headers,
      Response,
      ReadableStream,
      URL,
      AbortController,
      Map,
      Set,
      Promise,
      Date,
      Math,
      JSON,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Error,
      setTimeout: (fn, ms) => { const id = setTimeout(fn, ms); scheduledTimers.push(id); return id },
      clearTimeout,
      fetch: async (url) => {
        fetched.push(url)
        if (String(url).endsWith('/pwa/direct/ice')) {
          return new Response(JSON.stringify({ ok: true, iceServers: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        return new Response(JSON.stringify({ ok: false }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      },
    }
    win.window = win
    try {
      vm.runInNewContext(DIRECT_CLIENT_SOURCE, win, { filename: 'pwa/direct-client.js' })
      await new Promise((r) => setTimeout(r, 30))
      assert.ok(fetched.includes(`${prefix}/pwa/direct/ice`), `expected ${prefix}/pwa/direct/ice in ${JSON.stringify(fetched)}`)
      assert.ok(fetched.includes(`${prefix}/pwa/direct/signal`), `expected ${prefix}/pwa/direct/signal in ${JSON.stringify(fetched)}`)

      // Road-B only paths bypass direct channel
      const beforeRoadB = win.__DSH_PWA__.directStats().roadBRequests
      await win.fetch(`${prefix}/pwa/diag`, { method: 'POST' })
      await win.fetch(`${prefix}/lan-gate/plugin-hashes`, { method: 'GET' })
      assert.strictEqual(win.__DSH_PWA__.directStats().roadBRequests, beforeRoadB + 2)
    } finally {
      for (const id of scheduledTimers) clearTimeout(id)
    }
  }
})
