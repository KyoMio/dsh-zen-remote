/* dsh-mobile-pwa · service worker caching-strategy test
 *
 * pwa/sw.js only runs inside a real ServiceWorkerGlobalScope, so this loads
 * its source into a node:vm sandbox with fake `self`/`caches`/`fetch`
 * globals and drives its 'fetch' listener directly — exercising the actual
 * strategy code, not just grepping the source text.
 *
 * This is the regression guard for the "new DOM + old CSS" bug: v2 served
 * ALL JS/CSS (including the DSH client bundle and plugin client bundles)
 * stale-first, so a phone that had the PWA open across a deploy kept
 * showing yesterday's cached CSS under today's freshly network-fetched HTML.
 * The worker only cache-firsts the true static shell (manifest/icons/offline
 * fallback) plus content-addressed URLs (Vite filename hash, DSH's
 * ?rev=<content hash> plugin batches); everything else stays network-first.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const SW_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'sw.js'), 'utf8')
const OFFLINE_PAGE = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'offline.html'), 'utf8')
const ORIGIN = 'https://x.test'

function loadSw(fetchImpl, opts) {
  const o = opts || {}
  const listeners = {}
  const cacheStores = new Map()
  const keyOf = (reqOrKey) => (typeof reqOrKey === 'string' ? reqOrKey : reqOrKey.url)
  const putCalls = []
  const caches = {
    open: async (name) => {
      if (!cacheStores.has(name)) cacheStores.set(name, new Map())
      const store = cacheStores.get(name)
      return {
        match: async (reqOrKey) => store.get(keyOf(reqOrKey)),
        put: async (reqOrKey, res) => {
          putCalls.push(keyOf(reqOrKey))
          if (o.putHangs) return new Promise(() => {})
          store.set(keyOf(reqOrKey), res)
        },
        delete: async (reqOrKey) => store.delete(keyOf(reqOrKey)),
        addAll: async (urls) => {
          for (const u of urls) store.set(u, u === '/pwa/offline.html' ? new Response(OFFLINE_PAGE) : { ok: true })
        }
      }
    },
    keys: async () => Array.from(cacheStores.keys())
  }
  const fetchCalls = []
  const clientMessages = []
  // Real Response objects are clone()-able; our plain test-double responses
  // need the same so sw.js's `res.clone()` (done before caching, so the
  // cached copy and the returned copy don't share one read body) doesn't throw.
  const fetchFn = async (req) => {
    fetchCalls.push(typeof req === 'string' ? req : req.url)
    const res = await fetchImpl(req)
    if (res && typeof res.clone !== 'function') res.clone = () => res
    return res
  }
  const self = {
    location: { origin: ORIGIN },
    skipWaiting() {},
    clients: {
      claim() {},
      matchAll: async () => [{ postMessage: (m) => clientMessages.push(m) }]
    },
    addEventListener: (type, fn) => { listeners[type] = fn }
  }
  const context = vm.createContext({ self, caches, fetch: fetchFn, URL, Set, Response, Request, console })
  vm.runInContext(SW_SOURCE, context, { filename: 'sw.js' })
  return { listeners, caches, fetchCalls, putCalls, clientMessages, cacheStores }
}

// Drives the captured 'fetch' listener the way the real dispatcher would:
// event.respondWith(promise) synchronously stashes the promise to await.
function dispatchFetch(sw, req) {
  let respondedWith
  const waitPromises = []
  sw.listeners.fetch({
    request: req,
    respondWith: (p) => { respondedWith = Promise.resolve(p) },
    waitUntil: (p) => { waitPromises.push(Promise.resolve(p)) }
  })
  return Object.assign(Promise.resolve(respondedWith), {
    waitUntilDone: async () => {
      const r = await respondedWith
      await Promise.all(waitPromises)
      return r
    }
  })
}

// A cached marker plus the Content-Type the real response would carry;
// cacheFirst refuses to store anything that is not the payload its URL claims.
function typed(marker, contentType) {
  return {
    ok: true,
    marker,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : null) }
  }
}

test('sw: true static shell (icons/manifest) is cache-first — cached copy served without a second network hit', async () => {
  let networkCalls = 0
  const sw = loadSw(async () => { networkCalls++; return { ok: true, marker: 'shell-v1' } })
  const req = { method: 'GET', url: ORIGIN + '/pwa/icons/icon-192.png', mode: 'no-cors' }

  const res1 = await dispatchFetch(sw, req)
  assert.strictEqual(res1.marker, 'shell-v1')
  assert.strictEqual(networkCalls, 1, 'first request populates the cache')

  const res2 = await dispatchFetch(sw, req)
  assert.strictEqual(res2.marker, 'shell-v1', 'served from cache')
  assert.strictEqual(networkCalls, 1, 'no second network call for a cached shell asset')

  // Verify install precaches SVG icons including badge.svg and icon.svg in SHELL_CACHE v7
  let installed
  sw.listeners.install({ waitUntil: (p) => { installed = p } })
  await installed
  const shellStore = sw.cacheStores.get('dsh-mobile-pwa-shell-v7')
  assert.ok(shellStore, 'SHELL_CACHE v7 exists')
  for (const iconPath of ['/pwa/icons/badge.svg', '/pwa/icons/icon.svg', '/pwa/icons/icon-maskable.svg']) {
    assert.ok(shellStore.has(iconPath), `${iconPath} precached on install`)
  }
})

test('sw: content-hashed /assets/ is cache-first — a repeat cold start never re-crosses the proxy', async () => {
  let networkCalls = 0
  const sw = loadSw(async () => { networkCalls++; return typed('hashed-v1', 'text/javascript; charset=utf-8') })
  // A real Vite output name: 8-char content hash before the extension.
  const req = { method: 'GET', url: ORIGIN + '/assets/index-CN7NIWNw.js', mode: 'cors' }

  const res1 = await dispatchFetch(sw, req)
  assert.strictEqual(res1.marker, 'hashed-v1')
  assert.strictEqual(networkCalls, 1, 'first request populates the cache')

  const res2 = await dispatchFetch(sw, req)
  assert.strictEqual(res2.marker, 'hashed-v1', 'served from cache')
  assert.strictEqual(networkCalls, 1, 'the hashed URL is its own freshness proof — no second network hit')
})

test('sw: hashed fonts under /assets/fonts/ are cache-first too (DSH serves them as octet-stream)', async () => {
  let networkCalls = 0
  const sw = loadSw(async () => { networkCalls++; return typed('font-v1', 'application/octet-stream') })
  const req = { method: 'GET', url: ORIGIN + '/assets/fonts/montserrat-light-Cvd2VjE_.woff2', mode: 'no-cors' }

  await dispatchFetch(sw, req)
  const res2 = await dispatchFetch(sw, req)
  assert.strictEqual(res2.marker, 'font-v1')
  assert.strictEqual(networkCalls, 1, 'font cache hit')
})

test('sw: DSH plugin batches carrying ?rev=<content hash> are cache-first', async () => {
  let networkCalls = 0
  const sw = loadSw(async () => { networkCalls++; return typed('plugins-v1', 'text/javascript; charset=utf-8') })
  // Shape DSH actually emits: /plugins/??<id>/client.js&rev=<content hash>.
  const req = { method: 'GET', url: ORIGIN + '/plugins/??@deepseek-ai/dsh-client-ui-layout/client.js&rev=9d22877bc8d0', mode: 'cors' }

  await dispatchFetch(sw, req)
  const res2 = await dispatchFetch(sw, req)
  assert.strictEqual(res2.marker, 'plugins-v1')
  assert.strictEqual(networkCalls, 1, 'the whole plugin graph is served from CacheStorage on the second boot')
})

test('sw: a 200 HTML page at an immutable URL is never stored as an asset', async () => {
  let networkCalls = 0
  const sw = loadSw(async () => {
    networkCalls++
    // Deploy race / login wall: the asset URL answers 200 with HTML.
    return networkCalls === 1 ? typed('login-page', 'text/html; charset=utf-8') : typed('asset-v2', 'text/javascript')
  })
  const req = { method: 'GET', url: ORIGIN + '/assets/index-CN7NIWNw.js', mode: 'cors' }

  const first = await dispatchFetch(sw, req)
  assert.strictEqual(first.marker, 'login-page')
  const second = await dispatchFetch(sw, req)
  assert.strictEqual(second.marker, 'asset-v2', 'the HTML page was not served from the asset cache')
  assert.strictEqual(networkCalls, 2, 'network consulted again instead of trusting the poisoned entry')
})

test('sw: a response without a usable Content-Type is not stored under an immutable URL', async () => {
  let networkCalls = 0
  const sw = loadSw(async () => { networkCalls++; return { ok: true, marker: 'opaque-' + networkCalls } })
  const req = { method: 'GET', url: ORIGIN + '/assets/langs/cpp-DddhVWhK.js', mode: 'cors' }

  await dispatchFetch(sw, req)
  const second = await dispatchFetch(sw, req)
  assert.strictEqual(second.marker, 'opaque-2')
  assert.strictEqual(networkCalls, 2)
})

test('sw: hash-shaped plain words are NOT immutable — regression guard for the shape heuristic', async () => {
  for (const [path, ct] of [['/assets/vendor-bootstrap.css', 'text/css'], ['/assets/app-BOOTSTRAP.js', 'text/javascript']]) {
    let networkCalls = 0
    const responses = [typed('v1', ct), typed('v2', ct)]
    const sw = loadSw(async () => { const r = responses[Math.min(networkCalls, responses.length - 1)]; networkCalls++; return r })
    const req = { method: 'GET', url: ORIGIN + path, mode: 'cors' }
    await dispatchFetch(sw, req)
    const res2 = await dispatchFetch(sw, req)
    assert.strictEqual(res2.marker, 'v2', path + ' is not content-addressed')
    assert.strictEqual(networkCalls, 2, path + ' stays network-first')
  }
})

test('sw: a plugin rev that is not a content hash (rev=default) stays network-first', async () => {
  let networkCalls = 0
  const responses = [typed('p1', 'text/javascript'), typed('p2', 'text/javascript')]
  const sw = loadSw(async () => { const r = responses[Math.min(networkCalls, responses.length - 1)]; networkCalls++; return r })
  const req = { method: 'GET', url: ORIGIN + '/plugins/??@deepseek-ai/dsh-client-ui-layout/client.js&rev=default', mode: 'cors' }

  await dispatchFetch(sw, req)
  const res2 = await dispatchFetch(sw, req)
  assert.strictEqual(res2.marker, 'p2', 'a non-hash rev must not be trusted as immutable')
  assert.strictEqual(networkCalls, 2)
})

test('sw: a plugin chunk carrying ?rev=<hex> is cache-first too', async () => {
  let networkCalls = 0
  const sw = loadSw(async () => { networkCalls++; return typed('chunk-v1', 'text/javascript; charset=utf-8') })
  const req = { method: 'GET', url: ORIGIN + '/plugins/@deepseek-ai/dsh-client-ui-layout/client.abc12345.js?rev=9d22877bc8d0', mode: 'cors' }

  await dispatchFetch(sw, req)
  const res2 = await dispatchFetch(sw, req)
  assert.strictEqual(res2.marker, 'chunk-v1')
  assert.strictEqual(networkCalls, 1, 'plugin chunks are content-addressed through ?rev')
})

test('sw: an endless event stream (HMR /plugins/events) is never cached and never blocks', async () => {
  let networkCalls = 0
  const sw = loadSw(async () => { networkCalls++; return typed('stream', 'text/event-stream') }, { putHangs: true })
  const req = { method: 'GET', url: ORIGIN + '/plugins/events', mode: 'cors' }

  const res = await dispatchFetch(sw, req)
  assert.strictEqual(res.marker, 'stream')
  assert.strictEqual(networkCalls, 1)
  assert.strictEqual(sw.putCalls.length, 0, 'event streams must not be cloned into CacheStorage')
})

test('sw: a hanging cache write does not hold the response (no await on the write path)', async () => {
  const sw = loadSw(async () => typed('file-v1', 'application/octet-stream'), { putHangs: true })
  const req = { method: 'GET', url: ORIGIN + '/api/download', mode: 'cors' }

  let timer
  const res = await Promise.race([
    dispatchFetch(sw, req),
    new Promise((resolve) => { timer = setTimeout(() => resolve({ marker: 'timed-out' }), 1000) })
  ]).finally(() => clearTimeout(timer))
  assert.strictEqual(res.marker, 'file-v1', 'respondWith settles without waiting for cache.put')
  assert.strictEqual(sw.putCalls.length, 1)
})

test('sw: a plugin URL WITHOUT rev stays network-first — no rev means no freshness proof', async () => {
  let networkCalls = 0
  const responses = [{ ok: true, marker: 'p1' }, { ok: true, marker: 'p2' }]
  const sw = loadSw(async () => { const r = responses[Math.min(networkCalls, responses.length - 1)]; networkCalls++; return r })
  const req = { method: 'GET', url: ORIGIN + '/plugins/??@deepseek-ai/dsh-client-ui-layout/client.js', mode: 'cors' }

  await dispatchFetch(sw, req)
  const res2 = await dispatchFetch(sw, req)
  assert.strictEqual(res2.marker, 'p2', 'network response wins')
  assert.strictEqual(networkCalls, 2, 'network consulted on every request')
})

test('sw: unhashed DSH client bundle JS/CSS is network-first — regression guard for "new DOM + old CSS"', async () => {
  let networkCalls = 0
  const responses = [{ ok: true, marker: 'bundle-v1' }, { ok: true, marker: 'bundle-v2-deployed' }]
  const sw = loadSw(async () => { const r = responses[Math.min(networkCalls, responses.length - 1)]; networkCalls++; return r })
  const req = { method: 'GET', url: ORIGIN + '/assets/app.css', mode: 'cors' }

  const res1 = await dispatchFetch(sw, req)
  assert.strictEqual(res1.marker, 'bundle-v1')
  assert.strictEqual(networkCalls, 1)

  // Simulates a fresh deploy landing under the same URL: network-first must
  // ask again instead of serving the response cached a moment ago.
  const res2 = await dispatchFetch(sw, req)
  assert.strictEqual(res2.marker, 'bundle-v2-deployed', 'fresh network response wins over the stale cache')
  assert.strictEqual(networkCalls, 2, 'network is consulted on every request, not just the first')
})

test('sw: DSH bundle asset falls back to the cache only when the network is actually unreachable', async () => {
  let networkCalls = 0
  const sw = loadSw(async () => {
    networkCalls++
    if (networkCalls === 1) return { ok: true, marker: 'bundle-v1' }
    throw new Error('offline')
  })
  const req = { method: 'GET', url: ORIGIN + '/assets/app.js', mode: 'cors' }

  await dispatchFetch(sw, req)
  const res2 = await dispatchFetch(sw, req)
  assert.strictEqual(res2.marker, 'bundle-v1', 'offline fallback uses the last-known-good cached copy')
  assert.strictEqual(networkCalls, 2, 'network was retried, not skipped')
})

test('sw: warm navigation serves the precached offline page and recovers at the same URL', async () => {
  let online = true
  const sw = loadSw(async () => {
    if (!online) throw new Error('offline')
    return new Response('<h1>Session page</h1>')
  })
  let installed
  sw.listeners.install({ waitUntil: (p) => { installed = p } })
  await installed
  const req = { method: 'GET', url: ORIGIN + '/sessions/one', mode: 'navigate' }
  assert.strictEqual(await (await dispatchFetch(sw, req)).text(), '<h1>Session page</h1>')
  assert.deepStrictEqual(sw.putCalls, [], 'live navigation HTML must not be cached')

  online = false
  const offline = await (await dispatchFetch(sw, req)).text()
  assert.strictEqual(offline, OFFLINE_PAGE)
  assert.match(offline, /<h1>Offline<\/h1>/)

  online = true
  assert.strictEqual(await (await dispatchFetch(sw, req)).text(), '<h1>Session page</h1>')
  assert.ok(sw.fetchCalls.every((url) => url === req.url), 'fallback does not redirect the original route')
})

test('sw: HTML navigation falls back to the built-in offline hint when nothing is cached yet', async () => {
  const sw = loadSw(async () => { throw new Error('offline') })
  const req = { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }

  const res = await dispatchFetch(sw, req)
  const text = await res.text()
  assert.match(text, /<h1>Offline<\/h1>/, 'built-in fallback renders an explicit offline heading')
  assert.match(text, /location\.reload/, 'built-in offline hint served, and it retries on its own')
})

test('sw: cross-origin requests are left alone (event.respondWith never called)', async () => {
  const sw = loadSw(async () => ({ ok: true }))
  let called = false
  sw.listeners.fetch({
    request: { method: 'GET', url: 'https://other-origin.example/x.js', mode: 'cors' },
    respondWith: () => { called = true }
  })
  assert.strictEqual(called, false)
})

test('sw: push notification uses monochrome badge-96.png for badge and icon-192.png for icon', async () => {
  const calls = []
  const listeners = {}
  const context = vm.createContext({
    self: {
      location: { origin: ORIGIN },
      registration: { showNotification: async (title, options) => { calls.push({ title, options }) } },
      addEventListener: (type, fn) => { listeners[type] = fn }
    },
    caches: { open: async () => ({ match: async () => undefined, put: async () => {}, addAll: async () => {} }), keys: async () => [] },
    fetch: async () => ({ ok: true }),
    URL,
    Set,
    Response,
    console
  })
  vm.runInContext(SW_SOURCE, context, { filename: 'sw.js' })
  let shown
  listeners.push({
    data: { json: () => ({ title: 'T', body: 'B' }) },
    waitUntil: (p) => { shown = p }
  })
  await shown
  assert.strictEqual(calls.length, 1)
  assert.strictEqual(calls[0].options.icon, '/pwa/icons/icon-192.png')
  assert.strictEqual(calls[0].options.badge, '/pwa/icons/badge-96.png')
})

test('sw: bypasses dynamic install-handoff manifest, passes through cold pwa-handoff, and serves 0-RTT app-shell cache on repeat launches', async () => {
  const spaHtml = [
    '<!doctype html><html><head><base href="./">',
    '<link rel="manifest" href="/pwa/manifest.json?handoff=secret7day">',
    '<link rel="preload" as="script" href="plugins/??a/client.js&amp;rev=deadbeef01">',
    '<script type="module" src="./assets/index-Abc12345.js"></script>',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  ].join('')

  let authOk = true
  let networkCount = 0
  const sw = loadSw(async (req) => {
    networkCount += 1
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/lan-gate/pwa-handoff')) {
      return { status: 303, headers: { get: () => null }, marker: 'handoff-redirect' }
    }
    if (u.includes('/plugins/') || u.includes('/assets/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    if (!authOk) {
      return new Response('<html><body>unpaired</body></html>', { status: 401, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    return new Response(spaHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
  })

  // Dynamic ?handoff= manifest must bypass SW interception cleanly
  let manifestCalled = false
  sw.listeners.fetch({
    request: { method: 'GET', url: ORIGIN + '/pwa/manifest.json?handoff=tok123', mode: 'cors' },
    respondWith: () => { manifestCalled = true }
  })
  assert.strictEqual(manifestCalled, false, '/pwa/manifest.json?handoff= must bypass SW fetch interception')

  // Launch #1 on pwa-handoff with empty NAV_CACHE passes through directly (preserves Set-Cookie + 303 /)
  const coldHandoff = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/lan-gate/pwa-handoff?t=tok123', mode: 'navigate' }).waitUntilDone()
  assert.strictEqual(coldHandoff.marker, 'handoff-redirect')
  assert.strictEqual(sw.putCalls.length, 0)

  // First / fetch populates sanitized NAV_CACHE and prewarms immutable JS/plugin URLs
  const warmRoot = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  assert.strictEqual(warmRoot.status, 200)
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v1')
  const cachedShell = await navCache.match('/__dsh_app_shell__')
  assert.ok(cachedShell, 'NAV_CACHE stores sanitized SPA shell')
  const cachedHtml = await cachedShell.text()
  assert.ok(cachedHtml.includes('<base href="/">'), 'relative ./ base rewritten to root / for pwa-handoff 0-RTT cache')
  assert.ok(!cachedHtml.includes('<base href="./">'), 'relative ./ base removed from cached shell')
  assert.ok(cachedHtml.includes('href="/pwa/manifest.json"'), 'handoff token stripped from cached manifest link')
  assert.ok(!cachedHtml.includes('secret7day'), 'handoff secret not retained in cached HTML')
  const runtimeCache = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  assert.ok(await runtimeCache.match(ORIGIN + '/plugins/??a/client.js&rev=deadbeef01'), 'prewarmed plugin combo batch')
  assert.ok(await runtimeCache.match(ORIGIN + '/assets/index-Abc12345.js'), 'prewarmed hashed app bundle')

  // Launch #2 on pwa-handoff serves cached shell immediately (before slow/background revalidation)
  const callsBefore = networkCount
  const waitPromises = []
  let respondedWith
  sw.listeners.fetch({
    request: { method: 'GET', url: ORIGIN + '/lan-gate/pwa-handoff?t=tok123', mode: 'navigate' },
    respondWith: (p) => { respondedWith = Promise.resolve(p) },
    waitUntil: (p) => { waitPromises.push(Promise.resolve(p)) }
  })
  const repeatHandoff = await respondedWith
  assert.strictEqual(repeatHandoff.headers.get('X-DSH-SW-Shell'), '1', 'served 0-RTT from NAV_CACHE')
  await Promise.all(waitPromises)
  assert.ok(networkCount > callsBefore, 'background revalidation fetched /')

  // Background 401 purges NAV_CACHE and notifies open clients to reload to pairing wall
  authOk = false
  let warmDone
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { warmDone = p } })
  await warmDone
  assert.strictEqual(await navCache.match('/__dsh_app_shell__'), undefined, 'NAV_CACHE purged on 401')
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sw.clientMessages)), [{ type: 'dsh-pwa-auth-lost' }], 'auth-lost message broadcast')
})
