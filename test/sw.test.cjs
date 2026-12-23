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
  const cacheStores = o.cacheStores || new Map()
  const keyOf = (reqOrKey) => (typeof reqOrKey === 'string' ? reqOrKey : reqOrKey.url)
  const putCalls = []
  const caches = {
    open: async (name) => {
      if (o.openHook) await o.openHook(name)
      if (!cacheStores.has(name)) cacheStores.set(name, new Map())
      const store = cacheStores.get(name)
      return {
        match: async (reqOrKey) => {
          if (o.matchHook) {
            const hooked = await o.matchHook(name, keyOf(reqOrKey), store)
            if (hooked !== undefined) return hooked
          }
          // Cache.match gives each navigation its own readable response body.
          const value = store.get(keyOf(reqOrKey))
          return value instanceof Response ? value.clone() : value
        },
        put: async (reqOrKey, res) => {
          putCalls.push(keyOf(reqOrKey))
          if (o.putHook) await o.putHook(name, keyOf(reqOrKey), res)
          if (o.failNavWrite && keyOf(reqOrKey) === '/__dsh_app_shell__') throw new Error('quota')
          if (o.beforeNavWrite && keyOf(reqOrKey) === '/__dsh_app_shell__') await o.beforeNavWrite()
          if (o.putHangs) return new Promise(() => {})
          store.set(keyOf(reqOrKey), res)
        },
        delete: async (reqOrKey) => store.delete(keyOf(reqOrKey)),
        keys: async () => Array.from(store.keys(), (u) => ({ url: u })),
        addAll: async (urls) => {
          if (o.failPrecache && urls.includes(o.failPrecache)) throw new TypeError('connection lost')
          for (const u of urls) store.set(u, u === '/pwa/offline.html' ? new Response(OFFLINE_PAGE) : { ok: true })
        }
      }
    },
    keys: async () => Array.from(cacheStores.keys()),
    delete: async (name) => cacheStores.delete(name)
  }
  const fetchCalls = []
  const clientMessages = []
  // Real Response objects are clone()-able; our plain test-double responses
  // need the same so sw.js's `res.clone()` (done before caching, so the
  // cached copy and the returned copy don't share one read body) doesn't throw.
  const fetchFn = async (req) => {
    const requestUrl = typeof req === 'string' ? req : req.url
    fetchCalls.push(requestUrl)
    if (o.failPrecache && requestUrl.endsWith(o.failPrecache)) throw new TypeError('connection lost')
    const res = await fetchImpl(req)
    if (res && typeof res.clone !== 'function') res.clone = () => res
    return res
  }
  const self = {
    location: { origin: ORIGIN },
    skipWaiting() {},
    clients: {
      claim() {},
      matchAll: async () => {
        if (typeof o.matchAllHook === 'function') return await o.matchAllHook()
        return [{ postMessage: (m) => clientMessages.push(m) }]
      }
    },
    addEventListener: (type, fn) => { listeners[type] = fn }
  }
  const context = vm.createContext({ self, caches, fetch: fetchFn, URL, Set, Response, Request, console,
    ReadableStream: o.noStreams ? undefined : ReadableStream, TextEncoder, setTimeout: o.setTimeout || setTimeout, clearTimeout: o.clearTimeout || clearTimeout })
  vm.runInContext(SW_SOURCE, context, { filename: 'sw.js' })
  const rawMessage = listeners.message
  const signalWarmReady = () => {
    if (typeof rawMessage === 'function') rawMessage({ data: { type: 'dsh-pwa-shell-ready' }, waitUntil: () => {} })
  }
  listeners.message = (event) => {
    if (o.autoWarmReady !== false && event && event.data && event.data.type === 'dsh-warm-shell') signalWarmReady()
    return rawMessage(event)
  }
  const rawFetch = listeners.fetch
  listeners.fetch = (event) => {
    const result = rawFetch(event)
    if (o.autoWarmReady !== false) signalWarmReady()
    return result
  }
  return { listeners, caches, fetchCalls, putCalls, clientMessages, cacheStores, context, autoWarmReady: o.autoWarmReady !== false, signalWarmReady }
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
function dispatchFetchEvent(sw, req, extra) {
  let respondedWith
  const waitPromises = []
  sw.listeners.fetch(Object.assign({
    request: req,
    respondWith: (p) => { respondedWith = Promise.resolve(p) },
    waitUntil: (p) => { waitPromises.push(Promise.resolve(p)) }
  }, extra || {}))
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
  const sw = loadSw(async (req) => {
    networkCalls++
    const u = typeof req === 'string' ? req : req.url
    if (u.endsWith('.png')) return typed('shell-v1', 'image/png')
    if (u.endsWith('.svg')) return typed('shell-v1', 'image/svg+xml')
    if (u.endsWith('/pwa/manifest.json')) return typed('shell-v1', 'application/manifest+json')
    if (u.endsWith('/pwa/offline.html')) return typed('shell-v1', 'text/html; charset=utf-8')
    return typed('shell-v1', 'text/javascript; charset=utf-8')
  })
  const req = { method: 'GET', url: ORIGIN + '/pwa/icons/icon-192.png', mode: 'no-cors' }

  const res1 = await dispatchFetch(sw, req)
  assert.strictEqual(res1.marker, 'shell-v1')
  assert.strictEqual(networkCalls, 1, 'first request populates the cache')

  const res2 = await dispatchFetch(sw, req)
  assert.strictEqual(res2.marker, 'shell-v1', 'served from cache')
  assert.strictEqual(networkCalls, 1, 'no second network call for a cached shell asset')

  // Verify install precaches SVG icons including badge.svg and icon.svg in SHELL_CACHE v8
  let installed
  sw.listeners.install({ waitUntil: (p) => { installed = p } })
  await installed
  const shellStore = sw.cacheStores.get('dsh-mobile-pwa-shell-v8')
  assert.ok(shellStore, 'SHELL_CACHE v8 exists')
  for (const iconPath of ['/pwa/icons/badge.svg', '/pwa/icons/icon.svg', '/pwa/icons/icon-maskable.svg']) {
    assert.ok(shellStore.has(iconPath), `${iconPath} precached on install`)
  }
})

test('sw: upgrading from SHELL_CACHE v7 retires the stale manifest and precaches the new maskable-192/PNG-shortcut manifest', async () => {
  const freshManifest = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'manifest.json'), 'utf8')
  const legacyManifest = JSON.stringify({
    name: 'Zen Remote',
    icons: [
      { src: '/pwa/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
      { src: '/pwa/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }
    ],
    shortcuts: [
      { name: 'New conversation', short_name: 'New chat', url: '/', icons: [{ src: '/pwa/icons/icon.svg', sizes: 'any', type: 'image/svg+xml' }] }
    ]
  })
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.endsWith('/pwa/manifest.json')) return new Response(freshManifest, { status: 200, headers: { 'Content-Type': 'application/manifest+json' } })
    if (u.endsWith('/pwa/offline.html')) return new Response(OFFLINE_PAGE, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u.endsWith('.svg')) return new Response('<svg/>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
    if (u.endsWith('.png')) return new Response('png', { status: 200, headers: { 'Content-Type': 'image/png' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  const legacyShell = await sw.caches.open('dsh-mobile-pwa-shell-v7')
  await legacyShell.put('/pwa/manifest.json', new Response(legacyManifest, { status: 200, headers: { 'Content-Type': 'application/manifest+json' } }))
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  await navCache.put('/__dsh_app_shell__', new Response('current launch'))
  for (const step of ['install', 'activate']) {
    const work = []
    sw.listeners[step]({ waitUntil: (p) => work.push(p) })
    await Promise.all(work)
  }
  assert.equal(sw.cacheStores.has('dsh-mobile-pwa-shell-v7'), false, 'the obsolete v7 shell cache is deleted on activation')
  assert.ok(await (await sw.caches.open('dsh-mobile-pwa-nav-v6')).match('/__dsh_app_shell__'), 'NAV_CACHE v6 survives activation')
  const shell = await sw.caches.open('dsh-mobile-pwa-shell-v8')
  const stored = await shell.match('/pwa/manifest.json')
  assert.ok(stored, 'the upgraded worker precaches the manifest into the v8 shell cache')
  const storedText = await stored.text()
  assert.strictEqual(storedText, freshManifest, 'the stale v7 manifest is replaced by the current manifest')
  const storedManifest = JSON.parse(storedText)
  assert.ok(
    storedManifest.icons.some((icon) => icon.src === '/pwa/icons/icon-maskable-192.png' && icon.sizes === '192x192' && icon.type === 'image/png' && icon.purpose === 'maskable'),
    'the fresh manifest declares a standalone 192x192 maskable PNG icon'
  )
  assert.ok(!storedManifest.icons.some((icon) => /\bany\b/.test(icon.purpose || '') && /\bmaskable\b/.test(icon.purpose || '')), 'no combined any maskable entry survives')
  assert.ok(
    storedManifest.shortcuts[0].icons.some((icon) => icon.src === '/pwa/icons/icon-192.png' && icon.type === 'image/png'),
    'shortcut icons use PNG instead of SVG'
  )
  assert.ok(!storedText.includes('icon.svg'), 'the legacy SVG shortcut icon is gone')
  assert.ok(await shell.match('/pwa/icons/icon-maskable-192.png'), 'the new maskable 192 icon is precached on install')
  const res = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/pwa/manifest.json', mode: 'cors' }).waitUntilDone()
  const servedManifest = JSON.parse(await res.text())
  assert.ok(
    servedManifest.icons.some((icon) => icon.src === '/pwa/icons/icon-maskable-192.png' && icon.purpose === 'maskable'),
    'a manifest request after upgrade returns the current manifest'
  )
  assert.ok(!servedManifest.icons.some((icon) => icon.purpose === 'any maskable'), 'the old combined-purpose manifest is never served')
})

test('sw: losing one icon during an upgrade still retires pre-check and preview HTML', async () => {
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.endsWith('/pwa/offline.html')) return new Response(OFFLINE_PAGE, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u.endsWith('/pwa/manifest.json')) return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } })
    if (u.endsWith('.svg')) return new Response('<svg/>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
    if (u.endsWith('.png')) return new Response('png', { status: 200, headers: { 'Content-Type': 'image/png' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  }, { failPrecache: '/pwa/icons/icon.svg' })
  const retired = ['dsh-mobile-pwa-nav-v2', 'dsh-mobile-pwa-nav-v3', 'dsh-mobile-pwa-nav-v5']
  for (const old of retired) await (await sw.caches.open(old)).put('/__dsh_app_shell__', new Response('stale launch'))
  await (await sw.caches.open('dsh-mobile-pwa-nav-v6')).put('/__dsh_app_shell__', new Response('current launch'))
  for (const step of ['install', 'activate']) {
    const work = []
    sw.listeners[step]({ waitUntil: (p) => work.push(p) })
    await Promise.all(work)
  }
  for (const old of retired) assert.equal(sw.cacheStores.has(old), false, old + ' must not run obsolete inline boot code')
  assert.ok(await (await sw.caches.open('dsh-mobile-pwa-nav-v6')).match('/__dsh_app_shell__'), 'NAV_CACHE v6 survives activation')
  const shell = await sw.caches.open('dsh-mobile-pwa-shell-v8')
  assert.ok(await shell.match('/pwa/offline.html'))
  assert.ok(await shell.match('/pwa/icons/badge.svg'))
  assert.equal(await shell.match('/pwa/icons/icon.svg'), undefined)
})

test('sw: bootstrap recovery replaces stale plugin bytes and normal retry reuses valid cached scripts', async () => {
  const req = { method: 'GET', url: ORIGIN + '/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=abc12345', mode: 'no-cors' }
  const sw = loadSw(async (r) => typed(r.cache === 'reload' ? 'reloaded' : 'fresh', 'text/javascript'))
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  await runtime.put(req, typed('old error page', 'text/html'))
  assert.equal((await dispatchFetch(sw, req)).marker, 'fresh')
  await runtime.put(req, typed('old script', 'text/javascript'))
  assert.equal((await dispatchFetch(sw, req)).marker, 'old script')
  const retry = new Request(req.url, { referrer: ORIGIN + '/?__dsh_pwa_retry=1' })
  assert.equal((await dispatchFetch(sw, retry)).marker, 'old script', 'normal retry reuses a validated plugin cache entry')
  await runtime.put(req, typed('old error page', 'text/html'))
  assert.equal((await dispatchFetch(sw, req)).marker, 'fresh', 'a cached HTML page at a script URL is evicted and refetched')
})

test('sw: retry keeps valid plugin chunks and retries a missing script once on connection loss', async () => {
  let attempts = 0
  const sw = loadSw(async () => {
    if (++attempts === 1) throw new TypeError('connection closed')
    return typed('chunk', 'text/javascript')
  })
  const req = { method: 'GET', destination: 'script', url: ORIGIN + '/plugins/ui/client.react-dom.js?rev=12345678' }
  assert.equal((await dispatchFetch(sw, req)).marker, 'chunk')
  assert.equal((await dispatchFetch(sw, { ...req, referrer: ORIGIN + '/?__dsh_pwa_retry=1' })).marker, 'chunk')
  assert.equal(attempts, 2)
  const offline = loadSw(async () => { throw new TypeError('offline') })
  await assert.rejects(dispatchFetch(offline, req), /offline/)
  assert.equal(offline.fetchCalls.length, 2)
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
    if (networkCalls === 1) return typed('bundle-v1', 'text/javascript; charset=utf-8')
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
  const sw = loadSw(async (req) => {
    if (!online) throw new Error('offline')
    const u = typeof req === 'string' ? req : req.url
    if (u.endsWith('/pwa/offline.html')) return new Response(OFFLINE_PAGE, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u.endsWith('/pwa/manifest.json')) return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } })
    if (u.endsWith('.svg')) return new Response('<svg/>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
    if (u.endsWith('.png')) return new Response('png', { status: 200, headers: { 'Content-Type': 'image/png' } })
    return new Response('<h1>Session page</h1>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
  })
  let installed
  sw.listeners.install({ waitUntil: (p) => { installed = p } })
  await installed
  sw.fetchCalls.length = 0
  sw.putCalls.length = 0
  const req = { method: 'GET', url: ORIGIN + '/sessions/one', mode: 'navigate' }
  assert.strictEqual(await (await dispatchFetch(sw, req)).text(), '<h1>Session page</h1>')
  assert.deepStrictEqual(sw.putCalls, [], 'live navigation HTML must not be cached')

  online = false
  const offline = await (await dispatchFetch(sw, req)).text()
  assert.strictEqual(offline, OFFLINE_PAGE)
  assert.match(offline, /<h1 role="status">Offline<\/h1>/)
  assert.match(offline, /data-act="retry"/)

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
      if (u.endsWith('?t=new')) authOk = true
      return { status: 303, headers: { get: () => null }, marker: 'handoff-redirect' }
    }
    if (u.endsWith('/pwa/app.css')) {
      return new Response('body{}', { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } })
    }
    if (u.includes('/pwa/touch-gestures.js') || u.includes('/pwa/direct-client.js')) {
      return new Response('//js', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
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

  // First / fetch populates sanitized NAV_CACHE and prewarms immutable JS assets
  const warmRoot = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  assert.strictEqual(warmRoot.status, 200)
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  const cachedShell = await navCache.match('/__dsh_app_shell__')
  assert.ok(cachedShell, 'NAV_CACHE stores sanitized SPA shell')
  const cachedHtml = await cachedShell.text()
  assert.ok(cachedHtml.includes('<base href="/">'), 'relative ./ base rewritten to root / for pwa-handoff 0-RTT cache')
  assert.ok(!cachedHtml.includes('<base href="./">'), 'relative ./ base removed from cached shell')
  assert.ok(cachedHtml.includes('href="/pwa/manifest.json"'), 'handoff token stripped from cached manifest link')
  assert.ok(!cachedHtml.includes('secret7day'), 'handoff secret not retained in cached HTML')
  const runtimeCache = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  assert.equal(await runtimeCache.match(ORIGIN + '/plugins/??a/client.js&rev=deadbeef01'), undefined, 'unknown plugin combo is not prewarmed through the generic cache')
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
  assert.match(await repeatHandoff.text(), /index-Abc12345\.js/, 'the installed icon receives a usable document even after a previous cache read')
  await Promise.all(waitPromises)
  assert.deepEqual(sw.fetchCalls.slice(callsBefore), [ORIGIN + '/'], 'paired icon launch checks the desktop once without redeeming a used handoff')

  authOk = false
  const beforeRecovery = networkCount
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/lan-gate/pwa-handoff?t=new', mode: 'navigate' }).waitUntilDone()
  assert.deepEqual(sw.fetchCalls.slice(beforeRecovery), [ORIGIN + '/', ORIGIN + '/lan-gate/pwa-handoff?t=new', ORIGIN + '/'])
  assert.equal(sw.clientMessages.length, 0, 'a fresh standalone cookie jar can still complete handoff')

  // Background 401 purges NAV_CACHE and notifies open clients to reload to pairing wall
  authOk = false
  let warmDone
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { warmDone = p } })
  await warmDone
  assert.strictEqual(await (await sw.caches.open('dsh-mobile-pwa-nav-v6')).match('/__dsh_app_shell__'), undefined, 'NAV_CACHE purged on 401')
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sw.clientMessages)), [{ type: 'dsh-pwa-auth-lost' }], 'auth-lost message broadcast')
})

test('sw: revalidateAppShell broadcasts unreachable status and shell asset updates without spamming unchanged refreshes', async () => {
  const htmlV1 = [
    '<!doctype html><html><head><base href="/">',
    '<script type="module" src="/assets/index-HashOne1.js"></script>',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  ].join('')
  const htmlV2 = [
    '<!doctype html><html><head><base href="/">',
    '<script type="module" src="/assets/index-HashTwo2.js"></script>',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  ].join('')

  let prewarmStarted
  const prewarming = new Promise((resolve) => { prewarmStarted = resolve })
  let release
  const stalled = new Promise((resolve) => { release = resolve })
  let nextRoot = () => new Response(htmlV1, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === 'https://status.example/state') {
      return new Response(JSON.stringify({ data: { state: 'desktop_offline' } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (u.includes('index-HashTwo2.js')) {
      prewarmStarted()
      await stalled
    }
    if (u.includes('/assets/') || u.includes('/pwa/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    return nextRoot()
  })

  // Seed hosted metadata and warm initial shell v1.
  let metaDone
  sw.listeners.message({ data: { type: 'dsh-hosted-meta', statusUrl: 'https://status.example/state', lang: 'zh' }, waitUntil: (p) => { metaDone = p } })
  await metaDone
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()

  // Unchanged revalidation sends no spurious update message.
  let warmSame
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { warmSame = p } })
  await warmSame
  assert.strictEqual(sw.clientMessages.length, 0, 'identical immutable shell assets emit no shell-updated broadcast')

  // Outage (503) during background revalidation broadcasts unreachable + hosted offline reason.
  nextRoot = () => new Response('down', { status: 503, headers: { 'Content-Type': 'text/plain' } })
  let warmOutage
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { warmOutage = p } })
  await warmOutage
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sw.clientMessages)), [
    { type: 'dsh-pwa-revalidation-status', status: 'unreachable', reason: 'desktop_offline' }
  ])
  sw.clientMessages.length = 0

  // Updated desktop build (new /assets/ hash) broadcasts dsh-pwa-shell-updated so stale boot tabs reload.
  nextRoot = () => new Response(htmlV2, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
  let warmUpdated
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { warmUpdated = p } })
  await prewarming
  try {
    assert.strictEqual(sw.clientMessages.length, 2)
    assert.deepStrictEqual(JSON.parse(JSON.stringify(sw.clientMessages[0])), {
      type: 'dsh-pwa-revalidation-status', status: 'reachable'
    })
    const updatedMsg = sw.clientMessages[1]
    assert.strictEqual(updatedMsg.type, 'dsh-pwa-shell-updated')
    assert.strictEqual(updatedMsg.entry, ORIGIN + '/assets/index-HashTwo2.js')
    assert.strictEqual(updatedMsg.bootSig, '')
    assert.strictEqual(updatedMsg.etag, '')
  } finally {
    release()
    await warmUpdated
  }
})

test('sw: proto2 cached launch serves complete cached HTML after the 800ms race while the background update still notifies', async () => {
  const entry = '<script type="module" crossorigin src="./assets/index-HashOne1.js"></script>'
  const bootstrap = '<script src="plugins/??@deepseek-ai/dsh-client-modules/client.js&amp;rev=aabbccdd"></script>'
  const extra = Array.from({ length: 24 }, (_, i) => '<link href="/assets/part-' + (11223344 + i) + '.css">').join('')
  const chunk = '<link href="./assets/chunk-HashOne1.js" rel="modulepreload">'
  const style = '<link rel="preload" as="style" href="./assets/home-HashOne1.css">'
  const layout = (rev) => '<link rel="preload" as="script" href="plugins/??layout/client.js&amp;rev=' + rev + '">'
  const html = (rev) => '<html><head>' + extra + style + bootstrap + layout(rev) + chunk + entry +
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  const request = { method: 'GET', mode: 'navigate', url: ORIGIN + '/' }
  const response = (rev) => new Response(html(rev), { headers: { 'Content-Type': 'text/html' } })
  const pending = Promise.withResolvers()
  let nextRoot = () => response('11223344')
  const timers = []
  const sw = loadSw(async (req) => {
    if (req.url === ORIGIN + '/') return nextRoot()
    return new Response('ok', { headers: { 'Content-Type': 'text/javascript' } })
  }, { setTimeout: (fn) => { timers.push(fn); return timers.length } })
  await dispatchFetch(sw, request).waitUntilDone()
  nextRoot = () => pending.promise
  const opening = dispatchFetch(sw, { ...request, url: ORIGIN + '/lan-gate/pwa-handoff?t=expired' })
  await new Promise((resolve) => setImmediate(resolve))
  const raceTimer = timers.shift()
  assert.strictEqual(typeof raceTimer, 'function', 'the launch race arms its short deadline')
  raceTimer()
  const openingRes = await opening
  const fallback = await openingRes.text()
  assert.ok(fallback.includes('id="dsh-zen-boot"'))
  assert.ok(fallback.includes(layout('11223344')) && fallback.includes(entry) && fallback.includes(bootstrap),
    'a timeout delivers the complete cached document with every script in place')
  assert.doesNotMatch(fallback, /__dsh_pwa_retry=1/, 'a timeout never forces a retry navigation')
  assert.doesNotMatch(fallback, /location\.replace/)
  assert.strictEqual(openingRes.headers.get('X-DSH-SW-Cache'), 'cached')
  pending.resolve(response('55667788'))
  await opening.waitUntilDone()
  assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-shell-updated'),
    'a background rev change still notifies the running page')
  nextRoot = () => response('55667788')
  const second = await dispatchFetch(sw, request).waitUntilDone()
  const current = await second.text()
  assert.ok(current.includes(layout('55667788')) && current.includes(chunk) && current.includes(entry))
  assert.ok(current.includes(bootstrap) && current.indexOf(bootstrap) < current.indexOf(entry))
  assert.ok(current.includes('shellChecked=true'), 'the client need not check the same shell again')
  assert.ok(!current.includes('__dsh_pwa_retry=1'))
})

test('sw: proto2 cached launch delivers a fresh 200 document inside the race and refreshes NAV_CACHE', async () => {
  const entry = '<script type="module" crossorigin src="./assets/index-HashOne1.js"></script>'
  const bootstrap = '<script src="plugins/??@deepseek-ai/dsh-client-modules/client.js&amp;rev=aabbccdd"></script>'
  const layout = (rev) => '<link rel="preload" as="script" href="plugins/??layout/client.js&amp;rev=' + rev + '">'
  const manifest = {
    rev: 'g-fast',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = (rev, entryName) => '<html><head>' +
    '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(manifest) + '</script>' + bootstrap + layout(rev) +
    '<script type="module" src="./assets/' + entryName + '"></script>' +
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  const request = { method: 'GET', mode: 'navigate', url: ORIGIN + '/' }
  const response = (rev, entryName) => new Response(html(rev, entryName), {
    headers: {
      'Content-Type': 'text/html',
      'Server-Timing': 'zr-edge;desc="tw-1", zr-path;desc="hosted"',
      ETag: 'W/"fresh-' + rev + '"'
    }
  })
  let nextRoot = () => response('11223344', 'index-HashOne1.js')
  const options = {}
  const sw = loadSw(async (req) => {
    if (req.url === ORIGIN + '/') return nextRoot()
    return new Response('ok', { headers: { 'Content-Type': 'text/javascript' } })
  }, options)
  await dispatchFetch(sw, request).waitUntilDone()
  nextRoot = () => response('55667788', 'index-HashTwo2.js')
  const fresh = await dispatchFetch(sw, request).waitUntilDone()
  const text = await fresh.text()
  assert.match(text, /rev=55667788/, 'a fresh document within the race wins')
  assert.match(text, /index-HashTwo2\.js/)
  assert.doesNotMatch(text, /11223344|index-HashOne1/)
  assert.doesNotMatch(text, /__dsh_pwa_retry=1/)
  assert.strictEqual(fresh.headers.get('X-DSH-SW-Cache'), 'live')
  assert.match(fresh.headers.get('Server-Timing') || '', /zr-edge;desc="tw-1"/)
  assert.match(text, /data-zr-edge="tw-1"/)
  assert.match(text, /data-zr-cache="live"/)
  assert.match(text, /data-zr-etag="W\/&quot;fresh-55667788&quot;"/)
  const shellUpdated = sw.clientMessages.find((m) => m.type === 'dsh-pwa-shell-updated')
  assert.ok(shellUpdated, 'the delayed background cache write still broadcasts shell-updated')
  assert.ok(String(shellUpdated.bootSig).includes('g-fast'))
  assert.strictEqual(shellUpdated.entry, ORIGIN + '/assets/index-HashTwo2.js')
  assert.strictEqual(shellUpdated.etag, 'W/"fresh-55667788"')
  const nav = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  const cached = await nav.match('/__dsh_app_shell__')
  assert.ok(cached)
  const cachedText = await cached.text()
  assert.match(cachedText, /rev=55667788/)
  assert.match(cached.headers.get('Server-Timing') || '', /zr-edge;desc="tw-1"/)
})

test('sw: the first icon launch checks both boot modules even without streaming or with different script markup', async () => {
  const entry = '<script type="module" src="./assets/index-DhwETCdw.js"></script>'
  const bootstrap = '<script src="plugins/??@deepseek-ai/dsh-client-modules/client.js&amp;rev=abc12345"></script>'
  const root = { method: 'GET', mode: 'navigate', url: ORIGIN + '/' }
  const icon = { ...root, url: ORIGIN + '/lan-gate/pwa-handoff?t=used' }
  for (const [scenario, scripts, noStreams] of [
    ['buffered', bootstrap + entry, true],
    ['module first', entry + bootstrap, false],
    ['attribute spacing', bootstrap + entry.replace('src=', 'src = '), false],
  ]) {
    const html = (rev) => new Response('<html><head>' + scripts.replace('abc12345', rev) +
      '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>', { headers: { 'Content-Type': 'text/html' } })
    let current = 'abc12345'
    const sw = loadSw(async (req) => req.url === root.url ? html(current) : typed('asset', 'text/javascript'), { noStreams })
    await dispatchFetch(sw, root).waitUntilDone()
    current = 'def67890'
    const first = await (await dispatchFetch(sw, icon).waitUntilDone()).text()
    assert.doesNotMatch(first, /abc12345/, scenario + ': never boot the previous graph on the first connection')
    assert.match(first, /def67890/, scenario + ': the verified fresh tail streams in the same launch')
    assert.doesNotMatch(first, /__dsh_pwa_retry=1/)
    const next = await (await dispatchFetch(sw, icon).waitUntilDone()).text()
    assert.match(next, /def67890/)
    assert.match(next, /index-DhwETCdw\.js/)
    assert.doesNotMatch(next, /__dsh_pwa_retry=1/)
  }
})

test('sw: unfamiliar entry markup uses the verified live document, never stale executable HTML', async () => {
  const root = { method: 'GET', mode: 'navigate', url: ORIGIN + '/' }
  const page = (name) => new Response('<html><head><script src="/' + name + '.js"></script></head>' +
    '<body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>', { headers: { 'Content-Type': 'text/html' } })
  let response = () => page('retired')
  const sw = loadSw(async (req) => req.url === root.url ? response() : typed('asset', 'text/javascript'))
  await dispatchFetch(sw, root).waitUntilDone()
  response = () => page('updated')
  const next = await (await dispatchFetch(sw, root).waitUntilDone()).text()
  assert.match(next, /updated\.js/)
  assert.doesNotMatch(next, /retired\.js/)
  response = () => Response.json({ error: 'unexpected' })
  const invalid = await (await dispatchFetch(sw, root).waitUntilDone()).text()
  assert.doesNotMatch(invalid, /updated\.js/)
  assert.match(invalid, /__dsh_pwa_retry=1/)
})

test('sw: verified navigation completes while CacheStorage is still writing the next launch', { timeout: 3000 }, async () => {
  const root = { method: 'GET', mode: 'navigate', url: ORIGIN + '/' }
  const entry = '<script type="module" src="/assets/index-DhwETCdw.js"></script>'
  const page = '<html><head>' + entry + '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  const writing = Promise.withResolvers()
  const writable = Promise.withResolvers()
  let expire
  let paired = true
  const options = { setTimeout(fn) { expire = fn } }
  const sw = loadSw(async (req) => {
    if (!paired) return new Response(null, { status: 401 })
    if (req.url !== root.url) return typed('asset', 'text/javascript')
    return new Response(page, { headers: { 'Content-Type': 'text/html' } })
  }, options)
  await dispatchFetch(sw, root).waitUntilDone()
  options.beforeNavWrite = () => { writing.resolve(); return writable.promise }
  const launch = dispatchFetch(sw, root)
  try {
    const body = (await launch).text()
    await writing.promise
    // Advance the host deadline with only the local write outstanding.
    await new Promise((resolve) => setImmediate(resolve))
    expire()
    const html = await body
    assert.ok(html.includes(entry), 'do not wait for cache.put or asset prewarming to release the verified entry')
    assert.doesNotMatch(html, /location\.replace/)
    paired = false
    await new Promise((resolve) => sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: resolve }))
  } finally {
    writable.resolve()
    await launch.waitUntilDone()
  }
  const nav = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  assert.equal(await nav.match('/__dsh_app_shell__'), undefined, 'finishing a previous write cannot undo revocation')
  assert.equal(sw.cacheStores.has('dsh-mobile-pwa-runtime-v4'), false, 'a retired launch cannot restart prewarming')
})

test('sw: a slow host still delivers the complete cached launch after the short race and keeps checking in background', async () => {
  const entry = '<script type="module" src="/assets/index-HashOne1.js"></script>'
  const html = '<html><head>' + entry + '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  const sw = loadSw(() => new Promise(() => {}), { setTimeout: (fn) => { queueMicrotask(fn); return 1 } })
  const nav = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  await nav.put('/__dsh_app_shell__', new Response(html))
  const res = await dispatchFetch(sw, { method: 'GET', mode: 'navigate', url: ORIGIN + '/' })
  const text = await res.text()
  assert.ok(text.includes(entry), 'the full cached document with executable scripts is delivered on timeout')
  assert.doesNotMatch(text, /__dsh_pwa_retry=1/, 'timeout never reloads or redirects the launch')
  assert.doesNotMatch(text, /shellChecked=true/, 'an unverified launch still allows a later warm check')
})

test('sw: manual retry bypasses a stale shell and warm-up detects an already replaced entry module', async () => {
  const entry = ORIGIN + '/assets/index-NewHash1.js'
  const html = '<script type="module" src="/assets/index-NewHash1.js"></script><div id="dsh-zen-boot"></div><div id="root"></div>'
  const sw = loadSw(async (req) => {
    const url = typeof req === 'string' ? req : req.url
    if (url.startsWith(ORIGIN + '/?')) return new Response('network retry')
    return new Response(html, { headers: { 'content-type': 'text/html' } })
  })
  const messages = []
  const warm = (clientEntry) => new Promise((resolve) => {
    sw.listeners.message({
      data: { type: 'dsh-warm-shell', entry: clientEntry },
      source: { postMessage: (msg) => messages.push(msg.type) },
      waitUntil: resolve,
    })
  })
  await warm(entry)
  assert.deepEqual(messages, [])
  const response = await dispatchFetch(sw, { method: 'GET', mode: 'navigate', url: ORIGIN + '/?__dsh_pwa_retry=1' })
  assert.equal(await response.text(), 'network retry')
  await warm(ORIGIN + '/assets/index-OldHash2.js')
  assert.deepEqual(messages, ['dsh-pwa-entry-changed'])
})

test('sw: concurrent revalidateAppShell calls share a single in-flight fetch', async () => {
  const spaHtml = [
    '<!doctype html><html><head><base href="/">',
    '<script type="module" src="/assets/index-Dedupe11.js"></script>',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  ].join('')

  const resolvers = []
  let rootFetchCount = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    if (rootFetchCount === 0) {
      rootFetchCount += 1
      return new Response(spaHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    rootFetchCount += 1
    return await new Promise((resolve) => {
      resolvers.push(() => resolve(new Response(spaHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })))
    })
  })

  // Seed NAV_CACHE so launch #2 triggers background revalidation.
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  assert.strictEqual(rootFetchCount, 1)

  const navWait = []
  let navRes
  sw.listeners.fetch({
    request: { method: 'GET', url: ORIGIN + '/', mode: 'navigate' },
    respondWith: (p) => { navRes = Promise.resolve(p) },
    waitUntil: (p) => { navWait.push(Promise.resolve(p)) }
  })
  await navRes

  let warmDone
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { warmDone = p } })
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r))

  try {
    assert.strictEqual(rootFetchCount, 2, 'concurrent navigation revalidation and dsh-warm-shell share one in-flight root fetch')
  } finally {
    while (resolvers.length > 0) resolvers.shift()()
    await Promise.all([...navWait, warmDone])
  }
})

test('sw: revalidateAppShell sends x-dsh-sw-revalidate header and does not fire dsh-pwa-auth-lost on tap-through 200 page', async () => {
  const spaHtml = [
    '<!doctype html><html><head><base href="/">',
    '<script type="module" src="/assets/index-Reval111.js"></script>',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  ].join('')
  const tapThroughHtml = '<!doctype html><html><body data-dsh-tap-through="1"><a href="/">Continue</a></body></html>'

  let mode = 'spa'
  const seenHeaders = []
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    const hdrObj = {}
    if (req && req.headers) {
      if (typeof req.headers.forEach === 'function') req.headers.forEach((v, k) => { hdrObj[k.toLowerCase()] = v })
      else Object.entries(req.headers).forEach(([k, v]) => { hdrObj[k.toLowerCase()] = String(v) })
    }
    seenHeaders.push(hdrObj)
    if (mode === 'tap-through') {
      return new Response(tapThroughHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    if (mode === 'unauthorized') {
      return new Response('Unauthorized', { status: 401, headers: { 'Content-Type': 'text/plain' } })
    }
    return new Response(spaHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
  })

  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  assert.ok(await navCache.match('/__dsh_app_shell__'))

  mode = 'tap-through'
  let tapDone
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { tapDone = p } })
  await tapDone
  assert.ok(seenHeaders.length >= 2)
  const revalHdr = seenHeaders[seenHeaders.length - 1]
  assert.strictEqual(revalHdr.accept, 'text/html')
  assert.strictEqual(revalHdr['x-dsh-sw-revalidate'], '1', 'revalidateAppShell sends x-dsh-sw-revalidate: 1')
  assert.ok(await navCache.match('/__dsh_app_shell__'), 'tap-through 200 page preserves cached shell')
  assert.strictEqual(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), false, 'tap-through 200 page must not trigger dsh-pwa-auth-lost')

  mode = 'unauthorized'
  let unauthDone
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { unauthDone = p } })
  await unauthDone
  assert.strictEqual(await (await sw.caches.open('dsh-mobile-pwa-nav-v6')).match('/__dsh_app_shell__'), undefined, 'real 401 still purges NAV_CACHE')
  assert.strictEqual(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), true, 'real 401 still broadcasts dsh-pwa-auth-lost')
})

test('sw: hosted 503 navigation injects __DSH_OFFLINE_META__ while preserving unmodified offline fallback without hosted meta', async () => {
  const statusUrl = 'https://status.example/hosted-status?routeId=r1'
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === statusUrl) {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          state: 'desktop_offline',
          deviceName: 'Studio-Mac',
          lastSeenAt: '2026-12-15T14:00:00.000Z',
          checkedAt: '2026-12-15T14:05:00.000Z'
        }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (u.endsWith('/pwa/offline.html')) return new Response(OFFLINE_PAGE, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u.endsWith('/pwa/manifest.json')) return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } })
    if (u.endsWith('.svg')) return new Response('<svg/>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
    if (u.endsWith('.png')) return new Response('png', { status: 200, headers: { 'Content-Type': 'image/png' } })
    return new Response('unavailable', { status: 503, headers: { 'Content-Type': 'text/plain' } })
  })
  let installed
  sw.listeners.install({ waitUntil: (p) => { installed = p } })
  await installed
  let metaDone
  sw.listeners.message({ data: { type: 'dsh-hosted-meta', statusUrl, lang: 'zh' }, waitUntil: (p) => { metaDone = p } })
  await metaDone

  const res = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  const html = await res.text()
  assert.match(html, /window\.__DSH_OFFLINE_REASON__="desktop_offline"/)
  assert.match(html, /window\.__DSH_OFFLINE_META__=\{/)
  assert.match(html, /"deviceName":"Studio-Mac"/)
  assert.match(html, /"statusUrl":"https:\/\/status\.example\/hosted-status\?routeId=r1"/)
})

function manifestHtml(manifest, extraHead) {
  return [
    '<!doctype html><html><head><base href="/">',
    '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(manifest) + '</script>',
    extraHead || '',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div>',
    '<script type="module" src="./assets/index-HashOne1.js"></script>',
    '</body></html>'
  ].join('')
}

function partsResponse(entries, parts) {
  const sep = '\n;\n'
  const body = parts.join(sep)
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/javascript; charset=utf-8',
      'X-DSH-Part-Meta': JSON.stringify(entries.map((e) => ({ id: e.id, rev: e.rev }))),
      'X-DSH-Part-Lengths': parts.map((p) => Buffer.byteLength(p)).join(',')
    }
  })
}

test('sw: revalidateAppShell sends If-None-Match from the cached shell ETag and accepts 304 as verified', async () => {
  const html = manifestHtml({
    rev: 'etag-graph',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  })
  const seen = []
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    const headers = {}
    if (req && req.headers && typeof req.headers.forEach === 'function') req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
    seen.push({ url: u, headers })
    rootCalls += 1
    if (rootCalls === 1) {
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"etag-one"' } })
    }
    return new Response(null, { status: 304, headers: { ETag: 'W/"etag-one"' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const launch = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await launch.text()
  const reval = seen[seen.length - 1]
  assert.strictEqual(reval.headers['if-none-match'], 'W/"etag-one"', 'revalidation carries the cached ETag')
  assert.strictEqual(reval.headers['x-dsh-sw-revalidate'], '1')
  assert.ok(text.includes('index-HashOne1.js'), '304 releases the verified cached tail')
  assert.ok(text.includes('shellChecked=true'))
  assert.doesNotMatch(text, /location\.replace/)
  assert.strictEqual(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), false)
})

test('sw: shuffled restart reuses per-plugin cache with zero plugin network bytes and no location.replace', async () => {
  const entries = [
    { id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' },
    { id: 'pkg-b', rev: 'bbbb2222', url: 'plugins/??pkg-b/client.js&rev=bbbb2222' },
    { id: 'pkg-c', rev: 'cccc3333', url: 'plugins/??pkg-c/client.js&rev=cccc3333' }
  ]
  const manifestV1 = {
    rev: 'g1',
    entries,
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js,pkg-b/client.js,pkg-c/client.js&rev=d0d0e0e0', rev: 'd0d0e0e0', entries: ['pkg-a', 'pkg-b', 'pkg-c'] }]
  }
  const manifestV2 = {
    rev: 'g2',
    entries,
    batches: [{ phase: 'application', url: 'plugins/??pkg-c/client.js,pkg-a/client.js,pkg-b/client.js&rev=e0e0f0f0', rev: 'e0e0f0f0', entries: ['pkg-c', 'pkg-a', 'pkg-b'] }]
  }
  const parts = { 'pkg-a': '/*A*/', 'pkg-b': '/*B*/', 'pkg-c': '/*C*/' }
  let currentHtml = manifestHtml(manifestV1)
  const comboV1 = ORIGIN + '/plugins/??pkg-a/client.js,pkg-b/client.js,pkg-c/client.js&rev=d0d0e0e0'
  const comboV2 = ORIGIN + '/plugins/??pkg-c/client.js,pkg-a/client.js,pkg-b/client.js&rev=e0e0f0f0'
  let comboRequests = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(currentHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u === comboV1) {
      comboRequests += 1
      assert.strictEqual(req.headers.get('x-dsh-want-parts'), '1', 'miss batch asks the gateway for parts')
      return partsResponse(entries, [parts['pkg-a'], parts['pkg-b'], parts['pkg-c']])
    }
    if (u === comboV2) throw new Error('shuffled restart must not refetch the plugin batch')
    if (u.includes('/plugins/')) throw new Error('unexpected plugin fetch: ' + u)
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const firstBatch = await dispatchFetch(sw, { method: 'GET', url: comboV1, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await firstBatch.text(), parts['pkg-a'] + '\n;\n' + parts['pkg-b'] + '\n;\n' + parts['pkg-c'])
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of entries) {
    assert.ok(await pluginCache.match(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev), entry.id + ' split into PLUGIN_CACHE')
  }

  currentHtml = manifestHtml(manifestV2, '<link rel="preload" as="script" href="plugins/??pkg-c/client.js,pkg-a/client.js,pkg-b/client.js&rev=e0e0f0f0">')
  const launchCallsBefore = sw.fetchCalls.length
  const launch = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const launchText = await launch.text()
  assert.doesNotMatch(launchText, /location\.replace/, 'shuffled restart streams fresh tail instead of reloading')
  assert.ok(launchText.includes('e0e0f0f0'), 'fresh boot manifest streams into the cached shell')
  assert.ok(!launchText.includes('d0d0e0e0'), 'retired boot manifest is held back')
  assert.ok(sw.fetchCalls.slice(launchCallsBefore).every((u) => !u.includes('/plugins/')), 'preloaded shuffled batch reuses PLUGIN_CACHE with zero network bytes')

  const callsBefore = sw.fetchCalls.length
  const secondBatch = await dispatchFetch(sw, { method: 'GET', url: comboV2, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await secondBatch.text(), parts['pkg-c'] + '\n;\n' + parts['pkg-a'] + '\n;\n' + parts['pkg-b'])
  assert.strictEqual(sw.fetchCalls.length, callsBefore, 'all entries hit PLUGIN_CACHE with zero network bytes')
  assert.strictEqual(comboRequests, 1)
})

test('sw: a single missing plugin in a small batch is fetched directly and assembled locally', async () => {
  const ids = ['pkg-a', 'pkg-b', 'pkg-c', 'pkg-d', 'pkg-e']
  const entries = ids.map((id, i) => ({ id, rev: String(i + 1).repeat(8), url: 'plugins/??' + id + '/client.js&rev=' + String(i + 1).repeat(8) }))
  const manifest = {
    rev: 'g-direct',
    entries,
    batches: [{ phase: 'application', url: 'plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=f0f0f0f0', rev: 'f0f0f0f0', entries: ids }]
  }
  const parts = Object.fromEntries(ids.map((id) => [id, '/*' + id + '*/']))
  const comboUrl = ORIGIN + '/plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=f0f0f0f0'
  let comboRequested = false
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u === comboUrl) { comboRequested = true; throw new Error('should fetch only the missing entry') }
    const single = /^\/plugins\/\?\?(pkg-[a-e])\/client\.js&rev=[0-9]+$/.exec(new URL(u).pathname + new URL(u).search)
    if (single) {
      return new Response(parts[single[1]], { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of entries.slice(0, 4)) {
    await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev, new Response(parts[entry.id], { headers: { 'Content-Type': 'text/javascript' } }))
  }
  sw.fetchCalls.length = 0
  const res = await dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await res.text(), ids.map((id) => parts[id]).join('\n;\n'))
  assert.strictEqual(comboRequested, false)
  assert.deepStrictEqual(sw.fetchCalls, [ORIGIN + '/plugins/??pkg-e/client.js&rev=' + entries[4].rev])
  assert.ok(await pluginCache.match(ORIGIN + '/plugins/??pkg-e/client.js&rev=' + entries[4].rev), 'missing entry cached')
})

test('sw: more than two missing plugins in a small batch use the gzipped plugin-delta endpoint', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => 'pkg-' + i)
  const entries = ids.map((id, i) => ({ id, rev: String(i + 1).repeat(8), url: 'plugins/??' + id + '/client.js&rev=' + String(i + 1).repeat(8) }))
  const manifest = {
    rev: 'g-delta',
    entries,
    batches: [{ phase: 'application', url: 'plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=a0a0b0b0', rev: 'a0a0b0b0', entries: ids }]
  }
  const parts = Object.fromEntries(ids.map((id) => [id, '/*' + id + '*/']))
  const comboUrl = ORIGIN + '/plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=a0a0b0b0'
  let deltaBody = null
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u === ORIGIN + '/lan-gate/plugin-delta') {
      assert.strictEqual(req.method, 'POST')
      deltaBody = JSON.parse(await req.text())
      const requested = deltaBody
      return partsResponse(requested, requested.map((e) => parts[e.id]))
    }
    if (u.includes('/plugins/')) throw new Error('delta path must not fetch plugins directly: ' + u)
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of entries.slice(0, 7)) {
    await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev, new Response(parts[entry.id], { headers: { 'Content-Type': 'text/javascript' } }))
  }
  sw.fetchCalls.length = 0
  const res = await dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await res.text(), ids.map((id) => parts[id]).join('\n;\n'))
  assert.deepStrictEqual(deltaBody, entries.slice(7).map((e) => ({ id: e.id, rev: e.rev })))
  assert.deepStrictEqual(sw.fetchCalls, [ORIGIN + '/lan-gate/plugin-delta'])
  for (const entry of entries.slice(7)) {
    assert.ok(await pluginCache.match(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev), entry.id + ' cached from delta')
  }
})

test('sw: normal retry reuses /assets/index-*.js while script-error retry bypasses the cache', async () => {
  const sw = loadSw(async (req) => typed(req && req.cache === 'reload' ? 'reloaded' : 'fresh', 'text/javascript'))
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  const url = ORIGIN + '/assets/index-Abc12345.js'
  await runtime.put(url, typed('cached-index', 'text/javascript'))
  const normalRetry = new Request(url, { referrer: ORIGIN + '/?__dsh_pwa_retry=1' })
  const normal = await dispatchFetch(sw, normalRetry)
  assert.strictEqual(normal.marker, 'cached-index', 'normal retry does not force reload on the content-addressed entry')
  assert.strictEqual(sw.fetchCalls.length, 0)
  const scriptRetry = new Request(url, { referrer: ORIGIN + '/?__dsh_pwa_retry=2' })
  const reloaded = await dispatchFetch(sw, scriptRetry)
  assert.strictEqual(reloaded.marker, 'reloaded', 'script-error retry bypasses the cached entry')
  assert.strictEqual(sw.fetchCalls.length, 1)
})

test('sw: a changed boot graph answers 200 with the fresh tail while 304 stays bound to the launched cached document', async () => {
  const graph1 = {
    rev: 'g1',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const graph2 = {
    rev: 'g2',
    entries: [
      { id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' },
      { id: 'pkg-b', rev: 'bbbb2222', url: 'plugins/??pkg-b/client.js&rev=bbbb2222' }
    ],
    batches: [{ phase: 'application', url: 'plugins/??pkg-b/client.js,pkg-a/client.js&rev=e0e0f0f0', rev: 'e0e0f0f0', entries: ['pkg-b', 'pkg-a'] }]
  }
  const seen = []
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    const headers = {}
    if (req && req.headers && typeof req.headers.forEach === 'function') req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
    seen.push({ u, headers })
    rootCalls += 1
    if (rootCalls === 1) return new Response(manifestHtml(graph1), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"e1"' } })
    if (rootCalls === 2) return new Response(manifestHtml(graph2), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"e2"' } })
    return new Response(null, { status: 304, headers: { ETag: 'W/"e2"' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const changed = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const changedText = await changed.text()
  assert.strictEqual(seen[1].headers['if-none-match'], 'W/"e1"', 'revalidation sends the launched cached ETag')
  assert.ok(changedText.includes('e0e0f0f0') && changedText.includes('"rev":"g2"'), 'graph change delivers the fresh tail')
  assert.ok(!changedText.includes('location.replace'))
  const same = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const sameText = await same.text()
  assert.strictEqual(seen[2].headers['if-none-match'], 'W/"e2"')
  assert.ok(sameText.includes('e0e0f0f0'))
  assert.doesNotMatch(sameText, /location\.replace/)
})

test('sw: 304 binds to the launched cached document even if CacheStorage is replaced mid-flight', async () => {
  const graphA = {
    rev: 'gA',
    entries: [{ id: 'pkg-a', rev: 'aaaa0001', url: 'plugins/??pkg-a/client.js&rev=aaaa0001' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa0001', rev: 'aaaa0001', entries: ['pkg-a'] }]
  }
  const graphB = {
    rev: 'gB',
    entries: [{ id: 'pkg-b', rev: 'bbbb0002', url: 'plugins/??pkg-b/client.js&rev=bbbb0002' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-b/client.js&rev=bbbb0002', rev: 'bbbb0002', entries: ['pkg-b'] }]
  }
  let resolveRoot
  const rootPending = new Promise((resolve) => { resolveRoot = resolve })
  const seen = []
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    const headers = {}
    if (req && req.headers && typeof req.headers.forEach === 'function') req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
    seen.push(headers)
    return rootPending
  })
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  await navCache.put('/__dsh_app_shell__', new Response(manifestHtml(graphA), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-DSH-SW-Shell': '1',
      'X-DSH-SW-Assets': '',
      ETag: 'W/"EA"',
      'Server-Timing': 'zr-edge;desc="tw-1", zr-path;desc="hosted"'
    }
  }))
  const launch = dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.strictEqual(seen[0]['if-none-match'], 'W/"EA"', 'revalidation uses the launched document ETag, not the replaced cache')
  await navCache.put('/__dsh_app_shell__', new Response(manifestHtml(graphB), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-DSH-SW-Shell': '1',
      'X-DSH-SW-Assets': '',
      ETag: 'W/"EB"',
      'Server-Timing': 'zr-path;desc="hosted"'
    }
  }))
  resolveRoot(new Response(null, { status: 304, headers: { ETag: 'W/"EA"', 'Server-Timing': 'zr-path;desc="lan"' } }))
  const body = await (await launch).text()
  assert.ok(body.includes('aaaa0001'), '304 releases the launched cached document')
  assert.ok(!body.includes('bbbb0002'), 'a concurrently replaced cache cannot leak into the 304 response')
  assert.ok(body.includes('shellChecked=true'))
  await launch.waitUntilDone()
  const after = await navCache.match('/__dsh_app_shell__')
  assert.strictEqual(after.headers.get('etag'), 'W/"EB"', '304 metadata writeback refuses to overwrite a cache whose ETag changed')
  assert.ok((await after.text()).includes('bbbb0002'), 'the concurrently replaced cached document stays intact')
})

test('sw: 401 cached launch strips every script, while a fresh 200 delivers the new pwaBoot and boot graph', async () => {
  const graph1 = {
    rev: 'g1',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const graph2 = {
    rev: 'g2',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }],
    release: { version: '2.0.0' }
  }
  const page = (pwa, graph) => [
    '<!doctype html><html><head><base href="/">',
    '<script>UUID_POLYFILL_MARKER</script>',
    '<script>window.__DSH_PWA__=' + pwa + ';/*' + pwa + '_INJECT*/</script>',
    '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>',
    '<link rel="preload" as="script" href="plugins/??pkg-a/client.js&rev=aaaa1111">',
    '<script src="plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=abcd1234"></script>',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div>',
    '<script type="module" src="./assets/index-HashOne1.js"></script>',
    '<script>BOOT_SHELL_MARKER</script>',
    '</body></html>'
  ].join('')
  let mode = '401'
  let rootCalls = 0
  let resolveRoot
  const rootPending = new Promise((resolve) => { resolveRoot = resolve })
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    if (u.includes('/plugins/')) {
      return new Response('/*plugin*/', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    rootCalls += 1
    if (rootCalls === 1) return new Response(page('old-config', graph1), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"old"' } })
    if (mode === 'warm') return new Response(page('old-config', graph1), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"old"' } })
    if (mode === 'pending') return rootPending
    if (mode === '401') return new Response('unauthorized', { status: 401, headers: { 'Content-Type': 'text/plain' } })
    return new Response(page('new-config', graph2), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"new"' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const denied = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const deniedText = await denied.text()
  assert.ok(deniedText.includes('id="dsh-zen-boot"'))
  assert.match(deniedText, /__dsh_pwa_retry=1/)
  assert.ok(!deniedText.includes('window.__DSH_PWA__'), '401 never executes cached pwaBoot')
  assert.ok(!deniedText.includes('old-config') && !deniedText.includes('UUID_POLYFILL_MARKER') && !deniedText.includes('BOOT_SHELL_MARKER'), '401 splash has no cached script/config')
  assert.strictEqual((deniedText.match(/<script/gi) || []).length, 1, '401 carries only the retry redirect script')

  // Fresh 200: the whole new document replaces the cached launch.
  mode = 'warm'
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  mode = 'pending'
  const opening = dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  await new Promise((resolve) => setImmediate(resolve))
  mode = '200'
  resolveRoot(new Response(page('new-config', graph2), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"new"' } }))
  const freshText = await (await opening).text()
  assert.ok(freshText.includes('id="dsh-zen-boot"'))
  assert.ok(freshText.includes('new-config') && freshText.includes('2.0.0'), 'fresh pwaBoot and g2 boot graph replace the cached launch')
  assert.ok(freshText.includes('window.__DSH_PWA__'), 'the fresh document carries its own bootstrap')
  assert.ok(!freshText.includes('old-config'), 'old cached config is never mixed with the fresh graph')
  assert.ok(!freshText.includes('"rev":"g1"'), 'old cached boot graph is replaced')
  assert.ok(freshText.includes('shellChecked=true'))
  await opening.waitUntilDone()
})

test('sw: mismatched part metadata triggers a shell recheck and never delivers the wrong script', async () => {
  const entries = [
    { id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' },
    { id: 'pkg-b', rev: 'bbbb2222', url: 'plugins/??pkg-b/client.js&rev=bbbb2222' }
  ]
  const manifest = {
    rev: 'g-mismatch',
    entries,
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js,pkg-b/client.js&rev=d0d0e0e0', rev: 'd0d0e0e0', entries: ['pkg-a', 'pkg-b'] }]
  }
  const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js,pkg-b/client.js&rev=d0d0e0e0'
  const seenRoots = []
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      const headers = {}
      if (req && req.headers && typeof req.headers.forEach === 'function') req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
      seenRoots.push(headers)
      rootCalls += 1
      return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"m1"' } })
    }
    if (u === comboUrl) {
      assert.strictEqual(req.headers.get('x-dsh-want-parts'), '1')
      return new Response('/*WRONG-A*/\n;\n/*WRONG-B*/', {
        status: 200,
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'X-DSH-Part-Meta': JSON.stringify([{ id: 'pkg-b', rev: 'bbbb2222' }, { id: 'pkg-a', rev: 'aaaa1111' }]),
          'X-DSH-Part-Lengths': [Buffer.byteLength('/*WRONG-A*/'), Buffer.byteLength('/*WRONG-B*/')].join(',')
        }
      })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const res = await dispatchFetchEvent(sw, { method: 'GET', url: comboUrl, mode: 'cors' }, { clientId: 'client-mismatch' }).waitUntilDone()
  assert.strictEqual(res.status, 409, 'mismatched meta is rejected before delivery')
  assert.ok(!(await res.text()).includes('WRONG'), 'no wrong script bytes are delivered')
  assert.ok(seenRoots.some((h) => h['x-dsh-sw-revalidate'] === '1'), 'mismatch triggers a shell recheck')
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  assert.equal(await pluginCache.match(ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'), undefined, 'mismatched parts are not cached')
})

test('sw: non-JS MIME is rejected by plugin caches and PWA_SWR prewarm', async () => {
  const entries = [{ id: 'mime-a', rev: 'abcdef12', url: 'plugins/??mime-a/client.js&rev=abcdef12' }]
  const manifest = {
    rev: 'g-mime',
    entries,
    batches: [{ phase: 'application', url: 'plugins/??mime-a/client.js&rev=abcdef12', rev: 'abcdef12', entries: ['mime-a'] }]
  }
  const comboUrl = ORIGIN + '/plugins/??mime-a/client.js&rev=abcdef12'
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u === comboUrl) {
      return new Response('{"not":"javascript"}', {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-DSH-Part-Meta': JSON.stringify(entries),
          'X-DSH-Part-Lengths': String(Buffer.byteLength('{"not":"javascript"}'))
        }
      })
    }
    if (u.endsWith('/pwa/app.css') || u.endsWith('/pwa/touch-gestures.js') || u.endsWith('/pwa/direct-client.js')) {
      return new Response('<html>login</html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const res = await dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' }).waitUntilDone()
  assert.match(res.headers.get('content-type') || '', /application\/json/, 'non-JS response is passed through untouched')
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  assert.equal(await pluginCache.match(ORIGIN + '/plugins/??mime-a/client.js&rev=abcdef12'), undefined, 'non-JS bytes never enter PLUGIN_CACHE')
  const shellCache = await sw.caches.open('dsh-mobile-pwa-shell-v8')
  assert.equal(await shellCache.match(ORIGIN + '/pwa/app.css'), undefined, 'HTML login page never enters SWR shell cache')
  assert.equal(await shellCache.match(ORIGIN + '/pwa/touch-gestures.js'), undefined)
})

test('sw: retry=1 reuses plugin and runtime caches, while retry=2 evicts only the failing index entry', async () => {
  const entries = [{ id: '@deepseek-ai/dsh-client-modules', rev: 'abcd1234', url: 'plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=abcd1234' }]
  const manifest = {
    rev: 'g-retry',
    entries,
    batches: [{ phase: 'bootstrap', url: 'plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=abcd1234', rev: 'abcd1234', entries: ['@deepseek-ai/dsh-client-modules'] }]
  }
  const html = [
    '<!doctype html><html><head><base href="/">',
    '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(manifest) + '</script>',
    '<script src="plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=abcd1234"></script>',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div>',
    '<script type="module" src="./assets/index-HashOne1.js"></script>',
    '</body></html>'
  ].join('')
  const comboUrl = ORIGIN + '/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=abcd1234'
  const indexUrl = ORIGIN + '/assets/index-HashOne1.js'
  const chunkUrl = ORIGIN + '/assets/chunk-HashOne1.js'
  let comboFetch = null
  const rootHeaders = []
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/' || u === ORIGIN + '/?__dsh_pwa_retry=1' || u === ORIGIN + '/?__dsh_pwa_retry=2') {
      const headers = {}
      if (req && req.headers && typeof req.headers.forEach === 'function') req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
      rootHeaders.push(headers)
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"retry-nav"' } })
    }
    if (u === comboUrl) {
      comboFetch = req
      return partsResponse(entries, ['/*fresh-bootstrap*/'])
    }
    if (u === indexUrl) {
      return new Response('/*fresh-index*/', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    if (u === chunkUrl) {
      return new Response('/*fresh-chunk*/', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  await pluginCache.put(ORIGIN + '/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=abcd1234', new Response('/*stale-part*/', { headers: { 'Content-Type': 'text/javascript' } }))
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  await runtime.put(comboUrl, new Response('/*stale-whole*/', { headers: { 'Content-Type': 'text/javascript' } }))
  await runtime.put(indexUrl, new Response('/*cached-index*/', { headers: { 'Content-Type': 'text/javascript' } }))
  await runtime.put(chunkUrl, new Response('/*cached-chunk*/', { headers: { 'Content-Type': 'text/javascript' } }))
  sw.fetchCalls.length = 0
  comboFetch = null
  const retryReq = new Request(comboUrl, { referrer: ORIGIN + '/?__dsh_pwa_retry=1' })
  const res = await dispatchFetch(sw, retryReq).waitUntilDone()
  assert.strictEqual(await res.text(), '/*stale-part*/', 'retry=1 reuses PLUGIN_CACHE instead of redownloading the plugin batch')
  assert.strictEqual(comboFetch, null, 'retry=1 never forces a plugin batch reload')
  const indexRetry1 = new Request(indexUrl, { referrer: ORIGIN + '/?__dsh_pwa_retry=1' })
  const cachedIndex = await dispatchFetch(sw, indexRetry1).waitUntilDone()
  assert.strictEqual(await cachedIndex.text(), '/*cached-index*/', 'retry=1 reuses the validated runtime asset')
  const indexRetry2 = new Request(indexUrl, { referrer: ORIGIN + '/?__dsh_pwa_retry=2' })
  const reloadedIndex = await dispatchFetch(sw, indexRetry2).waitUntilDone()
  assert.strictEqual(await reloadedIndex.text(), '/*fresh-index*/', 'retry=2 evicts and refetches the failed entry')
  const cachedChunk = await runtime.match(chunkUrl)
  assert.strictEqual(await cachedChunk.text(), '/*cached-chunk*/', 'retry=2 leaves unrelated cached chunks untouched')
  const navRetry = await dispatchFetch(sw, { method: 'GET', mode: 'navigate', url: ORIGIN + '/?__dsh_pwa_retry=1' }).waitUntilDone()
  assert.strictEqual(navRetry.status, 200)
  assert.ok(rootHeaders.length >= 2, 'a normal retry still checks the network for HTML')
  const nav = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  assert.ok(await nav.match('/__dsh_app_shell__'), 'a successful retry navigation writes the shell back to NAV_CACHE')
})

test('sw: 304 revalidation reports a running page whose entry or boot signature changed', async () => {
  const manifest = {
    rev: 'g304',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = manifestHtml(manifest)
  const seen = []
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    const headers = {}
    if (req && req.headers && typeof req.headers.forEach === 'function') req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
    seen.push(headers)
    rootCalls += 1
    if (rootCalls === 1) return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"e304"' } })
    return new Response(null, { status: 304, headers: { ETag: 'W/"e304"' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const messages = []
  let done
  sw.listeners.message({
    data: { type: 'dsh-warm-shell', entry: ORIGIN + '/assets/index-OldEntry1.js' },
    source: { postMessage: (m) => messages.push(m) },
    waitUntil: (p) => { done = p }
  })
  await done
  assert.strictEqual(seen[seen.length - 1]['if-none-match'], 'W/"e304"')
  assert.strictEqual(messages.length, 1, '304 still compares the running entry against the authoritative shell')
  assert.strictEqual(messages[0].type, 'dsh-pwa-entry-changed')
  assert.strictEqual(messages[0].entry, ORIGIN + '/assets/index-HashOne1.js')
  assert.ok(messages[0].bootSig.includes('g304'))
  assert.strictEqual(messages[0].etag, 'W/"e304"')
  messages.length = 0
  let done2
  sw.listeners.message({
    data: { type: 'dsh-warm-shell', entry: ORIGIN + '/assets/index-HashOne1.js', bootSig: 'different-boot-sig' },
    source: { postMessage: (m) => messages.push(m) },
    waitUntil: (p) => { done2 = p }
  })
  await done2
  assert.strictEqual(messages.length, 1, '304 still compares the running boot signature')
  assert.strictEqual(messages[0].type, 'dsh-pwa-entry-changed')
  assert.strictEqual(messages[0].entry, ORIGIN + '/assets/index-HashOne1.js')
  assert.ok(messages[0].bootSig.includes('g304'))
  assert.strictEqual(messages[0].etag, 'W/"e304"')
})

test('sw: inject.js entry script failure navigates with __dsh_pwa_retry=2 once', async () => {
  const vm = require('node:vm')
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const winListeners = {}
  const docListeners = {}
  const navigations = []
  const makeEl = (tag) => ({
    tagName: String(tag || 'DIV').toUpperCase(),
    id: '',
    textContent: '',
    style: { cssText: '' },
    children: [],
    parentNode: null,
    attributes: {},
    appendChild(child) { child.parentNode = this; this.children.push(child); return child },
    remove() {},
    setAttribute(k, v) { this.attributes[k] = String(v) },
    getAttribute(k) { return this.attributes[k] ?? null },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) },
    addEventListener() {},
    querySelector() { return null }
  })
  const body = makeEl('body')
  const root = makeEl('div'); root.id = 'root'
  body.appendChild(root)
  const scriptEl = { tagName: 'SCRIPT', type: 'module', src: 'https://d.example/assets/index-HashOne1.js' }
  const doc = {
    readyState: 'loading',
    documentElement: { getAttribute: () => null },
    head: makeEl('head'),
    body,
    createElement: (tag) => makeEl(tag),
    addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn) },
    getElementById: (id) => (id === 'root' ? root : null),
    querySelector: (sel) => (sel === 'script[type="module"][src]' ? scriptEl : null)
  }
  const win = {
    location: { origin: 'https://d.example', pathname: '/', search: '', replace: (u) => navigations.push(u) },
    matchMedia: () => ({ matches: false }),
    fetch: async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    Response,
    URL,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    Notification: { permission: 'default' },
    navigator: {
      language: 'zh-CN',
      serviceWorker: { addEventListener: () => {}, register: async () => ({}), ready: Promise.resolve({}) }
    },
    document: doc,
    addEventListener: (t, fn) => { (winListeners[t] ||= []).push(fn) },
    dispatchEvent: () => true
  }
  const sandbox = {
    window: win,
    location: win.location,
    document: doc,
    navigator: win.navigator,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    MutationObserver: function (cb) { this.cb = cb; this.observe = () => {}; this.disconnect = () => {} },
    Response,
    URL,
    Date,
    Math,
    Object,
    JSON,
    Promise,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console
  }
  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
  doc.readyState = 'interactive'
  for (const fn of docListeners.readystatechange || []) fn()
  for (const fn of winListeners.error || []) fn({ target: scriptEl })
  assert.deepStrictEqual(navigations, ['/?__dsh_pwa_retry=2'], 'entry script failure requests retry=2')
  for (const fn of winListeners.error || []) fn({ target: scriptEl })
  assert.strictEqual(navigations.length, 1, 'one-shot retry guard prevents loops')
})

test('sw: /pwa/direct/ice and Cache-Control no-store/private responses never enter CacheStorage', async () => {
  let online = true
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (!online) throw new Error('offline')
    if (u.endsWith('/pwa/direct/ice')) {
      return new Response(JSON.stringify({ urls: ['turn:secret'] }), {
        status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store, private' }
      })
    }
    if (u.endsWith('/api/no-store')) return new Response('{"secret":1}', { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })
    if (u.endsWith('/api/private')) return new Response('{"p":1}', { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=60' } })
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  let intercepted = false
  sw.listeners.fetch({
    request: { method: 'GET', url: ORIGIN + '/pwa/direct/ice', mode: 'cors' },
    respondWith: () => { intercepted = true },
    waitUntil: () => {}
  })
  assert.strictEqual(intercepted, false, '/pwa/direct/ice bypasses SW caching entirely')
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/api/no-store', mode: 'cors' }).waitUntilDone()
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/api/private', mode: 'cors' }).waitUntilDone()
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  assert.equal(await runtime.match(ORIGIN + '/api/no-store'), undefined)
  assert.equal(await runtime.match(ORIGIN + '/api/private'), undefined)
  online = false
  await assert.rejects(dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/api/no-store', mode: 'cors' }), 'no-store response cannot be read back offline')
  online = true
  await runtime.put(ORIGIN + '/pwa/direct/ice', new Response('{"turn":"old"}', { headers: { 'Content-Type': 'application/json' } }))
  let done
  sw.listeners.activate({ waitUntil: (p) => { done = p } })
  await done
  assert.equal(await runtime.match(ORIGIN + '/pwa/direct/ice'), undefined, 'activate purges legacy /pwa/direct/ice cache entries')
})

test('sw: file-download and file-ticket bypass the fetch handler and never become cache-eligible', async () => {
  const sw = loadSw(async () => new Response('{}', {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store, private' },
  }))
  const paths = [
    '/_dsh/zen-remote/file-download?ticket=abc',
    '/_dsh/zen-remote/file-download/',
    '/_dsh/zen-remote/file-ticket',
    '/_dsh/zen-remote/file-ticket/',
  ]
  for (const path of paths) {
    let intercepted = false
    sw.listeners.fetch({
      request: { method: path.includes('ticket') && !path.includes('download') ? 'POST' : 'GET', url: ORIGIN + path, mode: 'cors' },
      respondWith: () => { intercepted = true },
      waitUntil: () => {},
    })
    assert.strictEqual(intercepted, false, `${path} bypasses SW caching entirely`)
  }
  const cacheable = new Response('bytes', { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
  assert.strictEqual(typeof sw.context.isCacheEntryEligible, 'function', 'isCacheEntryEligible is reachable in the worker script scope')
  for (const path of [
    '/_dsh/zen-remote/file-download',
    '/_dsh/zen-remote/file-download/',
    '/_dsh/zen-remote/file-download/nested/file.bin',
    '/_dsh/zen-remote/file-ticket',
    '/_dsh/zen-remote/file-ticket/',
    '/pwa/direct/ice',
  ]) {
    assert.strictEqual(
      sw.context.isCacheEntryEligible(new URL(ORIGIN + path), cacheable),
      false,
      `${path} must never satisfy isCacheEntryEligible`,
    )
  }
  assert.strictEqual(sw.fetchCalls.length, 0, 'bypassed requests never touch the worker fetch pipeline')
})

test('sw: plugin manifest conflict 409 triggers recheck without auth loss', async () => {
  const entries = [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }]
  const manifest = {
    rev: 'g409',
    entries,
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  const seenRoots = []
  let pluginCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      const headers = {}
      if (req && req.headers && typeof req.headers.forEach === 'function') req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
      seenRoots.push(headers)
      return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"g409"' } })
    }
    if (u === comboUrl || u.includes('/plugins/')) {
      pluginCalls += 1
      return new Response(JSON.stringify({ ok: false, reason: 'not-in-manifest' }), { status: 409, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const res = await dispatchFetchEvent(sw, { method: 'GET', url: comboUrl, mode: 'cors' }, { clientId: 'client-409' }).waitUntilDone()
  assert.strictEqual(res.status, 409)
  assert.strictEqual(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), false, 'manifest conflict never triggers auth loss')
  assert.ok(seenRoots.some((h) => h['x-dsh-sw-revalidate'] === '1'), '409 triggers a shell recheck')
  assert.strictEqual(pluginCalls, 1, '409 never falls back to another whole-batch request')
  assert.ok(sw.cacheStores.has('dsh-mobile-pwa-nav-v6'), 'caches stay intact on manifest conflict')
})

test('sw: unmanaged prewarm 401 triggers auth-loss cleanup', async () => {
  const manifest = {
    rev: 'g-pre401',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = manifestHtml(manifest, '<link rel="preload" as="script" href="/assets/lazy-Abc12345.js">')
  let unknownCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u === ORIGIN + '/assets/lazy-Abc12345.js') {
      unknownCalls += 1
      return new Response('unauthorized', { status: 401, headers: { 'Content-Type': 'text/plain' } })
    }
    if (u.includes('/assets/') || u.includes('/pwa/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    }
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  assert.strictEqual(unknownCalls, 1)
  assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), 'prewarm 401 broadcasts auth-lost')
  assert.strictEqual(sw.cacheStores.has('dsh-mobile-pwa-nav-v6'), false, 'prewarm 401 clears NAV_CACHE')
})

test('sw: 304 with a mismatched response ETag is not treated as verified', async () => {
  const manifest = {
    rev: 'g-etag304',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = manifestHtml(manifest)
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    rootCalls += 1
    if (rootCalls === 1) return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"good"' } })
    return new Response(null, { status: 304, headers: { ETag: 'W/"other"' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const launch = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await launch.text()
  assert.match(text, /__dsh_pwa_retry=1/, 'mismatched 304 ETag is treated as unverified')
  assert.ok(!text.includes('index-HashOne1.js'), 'unverified 304 never releases cached scripts')

  let rootCalls2 = 0
  const sw2 = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    rootCalls2 += 1
    if (rootCalls2 === 1) return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"weak-eq"' } })
    return new Response(null, { status: 304, headers: { ETag: '"weak-eq"' } })
  })
  await dispatchFetch(sw2, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const launch2 = await dispatchFetch(sw2, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text2 = await launch2.text()
  assert.ok(text2.includes('index-HashOne1.js'), 'weak-equivalent 304 ETag is accepted')
  assert.doesNotMatch(text2, /location\.replace/)
})

test('sw: splitLaunchHtml rejects scripts after </body> and shellChecked runs after pwaBoot', async () => {
  const manifest = {
    rev: 'g-suffix',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const suffixHtml = manifestHtml(manifest).replace('</body></html>', '</body><script>EVIL_SUFFIX()</script></html>')
  let rootCalls = 0
  const swSuffix = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    rootCalls += 1
    if (rootCalls === 1) return new Response(suffixHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"suffix"' } })
    return new Response(null, { status: 304, headers: { ETag: 'W/"suffix"' } })
  })
  await dispatchFetch(swSuffix, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const suffixRes = await dispatchFetch(swSuffix, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const suffixText = await suffixRes.text()
  assert.doesNotMatch(suffixText, /EVIL_SUFFIX/, 'script after </body> is never streamed back')
  assert.match(suffixText, /__dsh_pwa_retry=1/, 'suffix-script shell falls back to a retry redirect')

  const html = manifestHtml(manifest, '<script>window.__DSH_PWA__={vapid:"x",lang:"zh"};</script>')
  let calls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    calls += 1
    if (calls === 1) return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"marker"' } })
    return new Response(null, { status: 304, headers: { ETag: 'W/"marker"' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const launch = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await launch.text()
  assert.ok(text.indexOf('window.__DSH_PWA__') < text.indexOf('shellChecked=true'), 'marker follows pwaBoot')
  const inline = [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .filter((m) => !/\bsrc\s*=/.test(m[0]))
    .map((m) => m[1])
  const sandbox = { window: {}, console }
  sandbox.globalThis = sandbox
  vm.runInNewContext(inline.join('\n'), sandbox)
  assert.strictEqual(sandbox.window.__DSH_PWA__.shellChecked, true, 'shellChecked is actually set after pwaBoot initializes __DSH_PWA__')
})

test('sw: unknown combo with part framing is rejected and never cached under another identity', async () => {
  const manifest = {
    rev: 'g-unknown',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const unknownUrl = ORIGIN + '/plugins/??pkg-x/client.js&rev=deadbeef'
  const seenRoots = []
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      const headers = {}
      if (req && req.headers && typeof req.headers.forEach === 'function') req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
      seenRoots.push(headers)
      return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"u1"' } })
    }
    if (u === unknownUrl) {
      return new Response('/*Y-SCRIPT*/', {
        status: 200,
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'X-DSH-Part-Meta': JSON.stringify([{ id: 'pkg-y', rev: 'bbbb2222' }]),
          'X-DSH-Part-Lengths': String(Buffer.byteLength('/*Y-SCRIPT*/'))
        }
      })
    }
    if (u.includes('/plugins/')) throw new Error('unexpected plugin fetch: ' + u)
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const res = await dispatchFetchEvent(sw, { method: 'GET', url: unknownUrl, mode: 'cors' }, { clientId: 'client-unknown' }).waitUntilDone()
  assert.strictEqual(res.status, 409)
  assert.ok(!(await res.text()).includes('Y-SCRIPT'), 'foreign part bytes are never delivered')
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  assert.equal(await pluginCache.match(ORIGIN + '/plugins/??pkg-y/client.js&rev=bbbb2222'), undefined, 'foreign part identity is never stored')
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  assert.equal(await runtime.match(unknownUrl), undefined, 'part-framed unknown response is not cached')
  assert.ok(seenRoots.some((h) => h['x-dsh-sw-revalidate'] === '1'), 'unknown part framing triggers a shell recheck')
})

test('sw: generic GET rejects wrong MIME for asset paths and strict MIME rejects parameter spoofs', async () => {
  let offline = false
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (offline) throw new Error('offline')
    if (u === ORIGIN + '/assets/app.js') return new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u === ORIGIN + '/assets/spoof.js') return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'application/json; x=text/javascript' } })
    if (u === ORIGIN + '/assets/app2.js') return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/assets/app.js', mode: 'cors' })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/assets/spoof.js', mode: 'cors' })
  offline = true
  await assert.rejects(dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/assets/app.js', mode: 'cors' }), 'HTML at an asset path is never cached or replayed')
  await assert.rejects(dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/assets/spoof.js', mode: 'cors' }), 'parameter-spoofed MIME is never cached')
  offline = false
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/assets/app2.js', mode: 'cors' })
  offline = true
  const cached = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/assets/app2.js', mode: 'cors' })
  assert.strictEqual(await cached.text(), 'console.log(1)', 'valid JS asset still falls back offline')
})

test('sw: prewarm stores a missing part without an event and page load then needs zero network', async () => {
  const entries = [
    { id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' },
    { id: 'pkg-b', rev: 'bbbb2222', url: 'plugins/??pkg-b/client.js&rev=bbbb2222' },
    { id: 'pkg-c', rev: 'cccc3333', url: 'plugins/??pkg-c/client.js&rev=cccc3333' }
  ]
  const manifest = {
    rev: 'g-prewarm',
    entries,
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js,pkg-b/client.js,pkg-c/client.js&rev=d0d0e0e0', rev: 'd0d0e0e0', entries: ['pkg-a', 'pkg-b', 'pkg-c'] }]
  }
  const parts = { 'pkg-a': '/*A*/', 'pkg-b': '/*B*/', 'pkg-c': '/*C*/' }
  const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js,pkg-b/client.js,pkg-c/client.js&rev=d0d0e0e0'
  const html = manifestHtml(manifest, '<link rel="preload" as="script" href="plugins/??pkg-a/client.js,pkg-b/client.js,pkg-c/client.js&rev=d0d0e0e0">')
  let singleCalls = 0
  let comboFetch = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u === comboUrl) {
      comboFetch += 1
      return partsResponse(entries, [parts['pkg-a'], parts['pkg-b'], parts['pkg-c']])
    }
    if (u === ORIGIN + '/plugins/??pkg-c/client.js&rev=cccc3333') {
      singleCalls += 1
      return new Response(parts['pkg-c'], { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    if (u.includes('/plugins/')) throw new Error('unexpected plugin fetch: ' + u)
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  await pluginCache.put(ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111', new Response(parts['pkg-a'], { headers: { 'Content-Type': 'text/javascript' } }))
  await pluginCache.put(ORIGIN + '/plugins/??pkg-b/client.js&rev=bbbb2222', new Response(parts['pkg-b'], { headers: { 'Content-Type': 'text/javascript' } }))
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  assert.strictEqual(singleCalls, 1, 'prewarm fetches only the missing part')
  assert.strictEqual(comboFetch, 0, 'prewarm never downloads the whole batch when partial missing is allowed')
  assert.ok(await pluginCache.match(ORIGIN + '/plugins/??pkg-c/client.js&rev=cccc3333'), 'prewarm awaited storing the missing part')
  sw.fetchCalls.length = 0
  const res = await dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await res.text(), [parts['pkg-a'], parts['pkg-b'], parts['pkg-c']].join('\n;\n'))
  assert.deepStrictEqual(sw.fetchCalls, [], 'page load hits PLUGIN_CACHE with zero network requests')
})

test('sw: ordinary GET business 403/401 passes through without auth loss or cache cleanup', async () => {
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/api/settings') {
      return new Response('{"error":"hosted-forbidden"}', { status: 403, headers: { 'Content-Type': 'application/json' } })
    }
    if (u === ORIGIN + '/_dsh/zen-remote/telemetry/preview') {
      return new Response('{"ok":false,"reason":"via-gateway"}', { status: 403, headers: { 'Content-Type': 'application/json' } })
    }
    if (u === ORIGIN + '/api/unauthorized') {
      return new Response('{"ok":false,"reason":"unpaired"}', { status: 401, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  })
  const nav = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  await nav.put('/__dsh_app_shell__', new Response('shell-cache'))
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  await runtime.put(ORIGIN + '/api/keep', new Response('keep'))
  const plugin = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  await plugin.put(ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111', new Response('part'))
  const shell = await sw.caches.open('dsh-mobile-pwa-shell-v8')
  await shell.put('/pwa/manifest.json', new Response('manifest'))

  const api403 = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/api/settings', mode: 'cors' }).waitUntilDone()
  assert.strictEqual(api403.status, 403)
  assert.strictEqual(await api403.text(), '{"error":"hosted-forbidden"}')
  const dsh403 = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/_dsh/zen-remote/telemetry/preview', mode: 'cors' }).waitUntilDone()
  assert.strictEqual(dsh403.status, 403)
  assert.strictEqual(await dsh403.text(), '{"ok":false,"reason":"via-gateway"}')
  const api401 = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/api/unauthorized', mode: 'cors' }).waitUntilDone()
  assert.strictEqual(api401.status, 401)
  assert.strictEqual(await api401.text(), '{"ok":false,"reason":"unpaired"}')

  assert.strictEqual(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), false, 'business 403/401 never broadcasts auth-lost')
  assert.ok(await nav.match('/__dsh_app_shell__'), 'NAV_CACHE stays intact')
  assert.ok(await runtime.match(ORIGIN + '/api/keep'), 'RUNTIME_CACHE stays intact')
  assert.ok(await plugin.match(ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'), 'PLUGIN_CACHE stays intact')
  assert.ok(await shell.match('/pwa/manifest.json'), 'SHELL_CACHE stays intact')
})

test('sw: unquoted stylesheet href participates in shell style identity and prevents mixing old CSS with new scripts', async () => {
  const pageFor = (cssRev, entry) => [
    '<!doctype html><html><head><base href="/">',
    '<link rel=stylesheet href=/assets/style-Abc12345.css?rev=' + cssRev + '>',
    '<script type="module" src="./assets/' + entry + '"></script>',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  ].join('')
  let page = pageFor('aaaa1111', 'index-HashOne1.js')
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(page, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"style-v1"' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  page = pageFor('bbbb2222', 'index-HashTwo2.js')
  const launch = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await launch.text()
  assert.doesNotMatch(text, /__dsh_pwa_retry=1/, 'a fresh document is used directly, without a retry reload')
  assert.ok(text.includes('index-HashTwo2.js') && text.includes('rev=bbbb2222'), 'the fresh document carries its new stylesheet and scripts together')
  assert.doesNotMatch(text, /index-HashOne1\.js|rev=aaaa1111/, 'old cached CSS and scripts are never mixed into the fresh document')
})

test('sw: unquoted, single-quoted and quoted preload hrefs are all extracted and prewarmed', async () => {
  const entries = [
    { id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' },
    { id: 'pkg-b', rev: 'bbbb2222', url: 'plugins/??pkg-b/client.js&rev=bbbb2222' },
    { id: 'pkg-c', rev: 'cccc3333', url: 'plugins/??pkg-c/client.js&rev=cccc3333' }
  ]
  const manifest = {
    rev: 'g-quotes',
    entries,
    batches: entries.map((entry) => ({ phase: 'application', url: entry.url, rev: entry.rev, entries: [entry.id] }))
  }
  const html = [
    '<!doctype html><html><head><base href="/">',
    '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(manifest) + '</script>',
    '<link rel=preload as=script href=plugins/??pkg-a/client.js&rev=aaaa1111>',
    "<link rel='preload' as='script' href='plugins/??pkg-b/client.js&rev=bbbb2222'>",
    '<link rel="preload" as="script" href="plugins/??pkg-c/client.js&rev=cccc3333">',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div>',
    '<script type=module src=./assets/index-HashOne1.js></script>',
    '</body></html>'
  ].join('')
  const parts = { 'pkg-a': '/*A*/', 'pkg-b': '/*B*/', 'pkg-c': '/*C*/' }
  const comboUrls = entries.map((e) => ORIGIN + '/plugins/??' + e.id + '/client.js&rev=' + e.rev)
  const fetchedCombos = []
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    const idx = comboUrls.indexOf(u)
    if (idx !== -1) {
      fetchedCombos.push(u)
      return partsResponse([entries[idx]], [parts[entries[idx].id]])
    }
    if (u.includes('/plugins/')) throw new Error('unexpected plugin fetch: ' + u)
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  assert.deepStrictEqual(fetchedCombos.slice().sort(), comboUrls.slice().sort(), 'all three quote styles are prewarmed')
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of entries) {
    const hit = await pluginCache.match(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev)
    assert.ok(hit, entry.id + ' part cached')
    assert.strictEqual(await hit.text(), parts[entry.id])
  }
})

test('sw: launch suffix strict whitelist rejects an attribute value containing > and onerror', async () => {
  const manifest = {
    rev: 'g-suffix2',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const evil = manifestHtml(manifest).replace('</body></html>', '</body><img alt="A > B" onerror="x"></html>')
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    rootCalls += 1
    if (rootCalls === 1) return new Response(evil, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"evil"' } })
    return new Response(null, { status: 304, headers: { ETag: 'W/"evil"' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const launch = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await launch.text()
  assert.doesNotMatch(text, /onerror/, 'suffix with an attribute value containing > is never streamed back')
  assert.match(text, /__dsh_pwa_retry=1/, 'malformed suffix falls back to a retry redirect')
})

test('sw: prewarm delta 409 stops the batch and revalidates instead of requesting the whole combo', async () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
  const entries = ids.map((id, i) => ({
    id: 'pkg-' + id,
    rev: (i + 1).toString(16).padStart(8, '0'),
    url: 'plugins/??pkg-' + id + '/client.js&rev=' + (i + 1).toString(16).padStart(8, '0')
  }))
  const comboPath = '/plugins/??' + entries.map((e) => e.id + '/client.js').join(',') + '&rev=d0d0e0e0'
  const comboUrl = ORIGIN + comboPath
  const manifest = {
    rev: 'g-prewarm409',
    entries,
    batches: [{ phase: 'application', url: comboPath, rev: 'd0d0e0e0', entries: entries.map((e) => e.id) }]
  }
  const html = manifestHtml(manifest, '<link rel="preload" as="script" href="' + comboPath + '">')
  const seenRoots = []
  let deltaCalls = 0
  let wholeComboCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      const headers = {}
      if (req && req.headers && typeof req.headers.forEach === 'function') req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
      seenRoots.push(headers)
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"p409"' } })
    }
    if (u === ORIGIN + '/lan-gate/plugin-delta') {
      deltaCalls += 1
      return new Response(JSON.stringify({ ok: false, reason: 'not-in-manifest' }), { status: 409, headers: { 'Content-Type': 'application/json' } })
    }
    if (u === comboUrl) {
      wholeComboCalls += 1
      return partsResponse(entries, entries.map((e) => '/*' + e.id + '*/'))
    }
    if (u.includes('/plugins/')) throw new Error('unexpected plugin fetch: ' + u)
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of entries.slice(0, 5)) {
    await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev, new Response('/*' + entry.id + '*/', { headers: { 'Content-Type': 'text/javascript' } }))
  }
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  assert.strictEqual(deltaCalls, 1, 'prewarm used the plugin delta endpoint once and skipped the conflicted batch after recheck')
  assert.strictEqual(wholeComboCalls, 0, 'delta 409 never falls back to the whole combo batch')
  assert.ok(seenRoots.some((h) => h['x-dsh-sw-revalidate'] === '1'), 'delta 409 triggers a shell revalidation')
})

test('sw: prewarm whole-batch 409 triggers shell revalidation and writes no cache entry', async () => {
  const entry = { id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }
  const comboPath = '/plugins/??pkg-a/client.js&rev=aaaa1111'
  const manifest = {
    rev: 'g-prewarm409-whole',
    entries: [entry],
    batches: [{ phase: 'application', url: comboPath, rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = manifestHtml(manifest, '<link rel="preload" as="script" href="' + comboPath + '">')
  const seenRoots = []
  let wholeCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      const headers = {}
      if (req && req.headers && typeof req.headers.forEach === 'function') req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
      seenRoots.push(headers)
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"p409w"' } })
    }
    if (u === ORIGIN + comboPath) {
      wholeCalls += 1
      return new Response(JSON.stringify({ ok: false, reason: 'manifest-mismatch' }), { status: 409, headers: { 'Content-Type': 'application/json' } })
    }
    if (u.includes('/plugins/')) throw new Error('unexpected plugin fetch: ' + u)
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  assert.strictEqual(wholeCalls, 1, 'same-manifest whole-batch 409 is prewarmed only once')
  assert.ok(seenRoots.some((h) => h['x-dsh-sw-revalidate'] === '1'), 'whole-batch 409 triggers a shell revalidation')
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  assert.equal(await pluginCache.match(ORIGIN + comboPath), undefined, '409 never writes PLUGIN_CACHE parts')
  assert.equal(await runtime.match(ORIGIN + comboPath), undefined, '409 never writes RUNTIME_CACHE')
})

test('sw: prewarm skips unknown combos and generic writes reject part-framed responses', async () => {
  const manifest = {
    rev: 'g-unknown-prewarm',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const unknownUrl = ORIGIN + '/plugins/??pkg-x/client.js&rev=deadbeef'
  const framedAsset = ORIGIN + '/assets/lazy-Abc12345.js'
  const framedApi = ORIGIN + '/api/framed'
  const html = manifestHtml(manifest, '<link rel="preload" as="script" href="' + unknownUrl.slice(ORIGIN.length) + '"><link rel="preload" as="script" href="/assets/lazy-Abc12345.js">')
  const framedResponse = (body, meta) => new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/javascript; charset=utf-8',
      'X-DSH-Part-Meta': JSON.stringify(meta),
      'X-DSH-Part-Lengths': String(Buffer.byteLength(body))
    }
  })
  let unknownCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"u1"' } })
    if (u === unknownUrl) {
      unknownCalls += 1
      return framedResponse('/*Y-SCRIPT*/', [{ id: 'pkg-y', rev: 'bbbb2222' }])
    }
    if (u === framedAsset) return framedResponse('/*FRAMED-ASSET*/', [{ id: 'pkg-z', rev: 'cccc3333' }])
    if (u === framedApi) return framedResponse('/*FRAMED-API*/', [{ id: 'pkg-a', rev: 'aaaa1111' }])
    if (u.includes('/plugins/')) throw new Error('unexpected plugin fetch: ' + u)
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  assert.strictEqual(unknownCalls, 0, 'prewarm skips unknown plugin combos entirely')
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  assert.equal(await runtime.match(framedAsset), undefined, 'framed asset is never stored by generic prewarm')
  const res = await dispatchFetchEvent(sw, { method: 'GET', url: unknownUrl, mode: 'cors' }, { clientId: 'client-unknown-2' }).waitUntilDone()
  assert.strictEqual(res.status, 409)
  assert.ok(!(await res.text()).includes('Y-SCRIPT'), 'framed unknown combo bytes are never delivered')
  assert.equal(await runtime.match(unknownUrl), undefined, 'unknown combo is never cached under its own URL')
  await dispatchFetch(sw, { method: 'GET', url: framedApi, mode: 'cors' }).waitUntilDone()
  assert.equal(await runtime.match(framedApi), undefined, 'generic GET write rejects part-framed responses')
})

test('sw: invalid new boot graph with failed NAV cache write never re-reads the old cached manifest', async () => {
  const oldManifest = {
    rev: 'g-valid-old',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const newManifest = {
    rev: 'g-valid-new',
    entries: [{ id: 'pkg-b', rev: 'bbbb2222', url: 'plugins/??pkg-b/client.js&rev=bbbb2222' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-b/client.js&rev=bbbb2222', rev: 'bbbb2222', entries: ['pkg-b'] }]
  }
  const htmlOld = manifestHtml(oldManifest)
  const htmlRecovered = manifestHtml(newManifest)
  const htmlInvalid = '<!doctype html><html><head><base href="/"><script>globalThis["__DSH_BOOT__"] = {"broken":</script></head><body><div id="dsh-zen-boot"></div><div id="root"></div><script type="module" src="./assets/index-HashOne1.js"></script></body></html>'
  const oldCombo = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  const newCombo = ORIGIN + '/plugins/??pkg-b/client.js&rev=bbbb2222'
  let rootMode = 'old'
  let newComboCalls = 0
  const options = {}
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      const body = rootMode === 'old' ? htmlOld : rootMode === 'recovered' ? htmlRecovered : htmlInvalid
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"boot-' + rootMode + '"' } })
    }
    if (u === oldCombo) return new Response('fresh-network', { status: 500, headers: { 'Content-Type': 'text/plain' } })
    if (u === newCombo) {
      newComboCalls += 1
      return new Response('network-pkg-b', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    }
    if (u.includes('/plugins/')) throw new Error('unexpected plugin fetch: ' + u)
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, options)
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  await pluginCache.put(oldCombo, new Response('/*old-part*/', { headers: { 'Content-Type': 'text/javascript' } }))
  await pluginCache.put(newCombo, new Response('/*new-part*/', { headers: { 'Content-Type': 'text/javascript' } }))
  rootMode = 'invalid'
  options.failNavWrite = true
  let warmDone
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { warmDone = p } })
  await warmDone
  const oldRes = await dispatchFetch(sw, { method: 'GET', url: oldCombo, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(oldRes.status, 500, 'old cached manifest must not resolve the combo after boot parse failure')
  assert.strictEqual(await oldRes.text(), 'fresh-network')

  rootMode = 'recovered'
  options.failNavWrite = false
  let recoverDone
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { recoverDone = p } })
  await recoverDone
  const newRes = await dispatchFetch(sw, { method: 'GET', url: newCombo, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await newRes.text(), '/*new-part*/', 'a valid new boot graph resets the invalidation')
  assert.strictEqual(newComboCalls, 0, 'valid recovered manifest serves cached part without network')
})

test('sw: PLUGIN_CACHE part read rejects no-store entry and treats it as miss', async () => {
  const manifest = {
    rev: 'g-part-nostore',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u === comboUrl) return new Response('network-failed', { status: 503, headers: { 'Content-Type': 'text/plain' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  await pluginCache.put(comboUrl, new Response('/*old-no-store*/', { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' } }))
  const res = await dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(res.status, 503)
  assert.strictEqual(await res.text(), 'network-failed')
  assert.equal(await pluginCache.match(comboUrl), undefined, 'no-store part is deleted after read rejection')
})

test('sw: known combo whole-batch read rejects private entry and treats it as miss', async () => {
  const manifest = {
    rev: 'g-whole-private',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u === comboUrl) return new Response('network-failed', { status: 503, headers: { 'Content-Type': 'text/plain' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  await runtime.put(comboUrl, new Response('/*old-private*/', { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'private, max-age=60' } }))
  const res = await dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(res.status, 503)
  assert.strictEqual(await res.text(), 'network-failed')
  assert.equal(await runtime.match(comboUrl), undefined, 'private whole-batch entry is deleted after read rejection')
})

test('sw: SWR network-failure fallback rejects and removes an ineligible cached response', async () => {
  const sw = loadSw(async () => { throw new Error('offline') })
  const shell = await sw.caches.open('dsh-mobile-pwa-shell-v8')
  const cssUrl = ORIGIN + '/pwa/app.css'
  await shell.put(cssUrl, new Response('<html>login</html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }))
  await assert.rejects(dispatchFetch(sw, { method: 'GET', url: cssUrl, mode: 'cors' }), /offline/)
  assert.equal(await shell.match(cssUrl), undefined, 'ineligible SWR fallback entry is deleted')
  await shell.put(cssUrl, new Response('body{}', { headers: { 'Content-Type': 'text/css; charset=utf-8' } }))
  const cached = await dispatchFetch(sw, { method: 'GET', url: cssUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await cached.text(), 'body{}', 'eligible CSS still falls back offline')
})

test('sw: generic GET cache read rejects ineligible old entries and treats them as miss', async () => {
  const sw = loadSw(async () => { throw new Error('offline') })
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  await runtime.put(ORIGIN + '/api/html-report', new Response('<html>bad</html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }))
  await runtime.put(ORIGIN + '/api/private-report', new Response('{"secret":1}', { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private' } }))
  await assert.rejects(dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/api/html-report', mode: 'cors' }), /offline/)
  await assert.rejects(dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/api/private-report', mode: 'cors' }), /offline/)
  assert.equal(await runtime.match(ORIGIN + '/api/html-report'), undefined, 'HTML generic GET cache entry is deleted')
  assert.equal(await runtime.match(ORIGIN + '/api/private-report'), undefined, 'private generic GET cache entry is deleted')
})

test('sw: ordinary GET HTML at .html/.htm URLs never enters RUNTIME_CACHE or replays offline', async () => {
  let online = true
  const sw = loadSw(async (req) => {
    if (!online) throw new Error('offline')
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/api/report.html') return new Response('<html>login</html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u === ORIGIN + '/index.htm') return new Response('<html>login</html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  })
  const reportUrl = ORIGIN + '/api/report.html'
  const indexUrl = ORIGIN + '/index.htm'
  const report = await dispatchFetch(sw, { method: 'GET', url: reportUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await report.text(), '<html>login</html>', 'the network report still reaches the caller')
  const index = await dispatchFetch(sw, { method: 'GET', url: indexUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await index.text(), '<html>login</html>', 'the network htm page still reaches the caller')
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  assert.equal(await runtime.match(reportUrl), undefined, '/api/report.html HTML is never cached')
  assert.equal(await runtime.match(indexUrl), undefined, '/index.htm HTML is never cached')
  online = false
  await assert.rejects(dispatchFetch(sw, { method: 'GET', url: reportUrl, mode: 'cors' }), /offline/, '/api/report.html HTML is not replayed offline')
  await assert.rejects(dispatchFetch(sw, { method: 'GET', url: indexUrl, mode: 'cors' }), /offline/, '/index.htm HTML is not replayed offline')
})

test('sw: non-HTML MIME at .html/.htm URLs never enters RUNTIME_CACHE and stale entries are deleted', async () => {
  let online = true
  const sw = loadSw(async (req) => {
    if (!online) throw new Error('offline')
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/api/report.html') return new Response('plain report', { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
    if (u === ORIGIN + '/index.htm') return new Response('{"secret":1}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  })
  const reportUrl = ORIGIN + '/api/report.html'
  const indexUrl = ORIGIN + '/index.htm'
  const report = await dispatchFetch(sw, { method: 'GET', url: reportUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await report.text(), 'plain report', 'the network text/plain response reaches the caller')
  const index = await dispatchFetch(sw, { method: 'GET', url: indexUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await index.text(), '{"secret":1}', 'the network JSON response reaches the caller')
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  assert.equal(await runtime.match(reportUrl), undefined, 'text/plain at .html is never cached')
  assert.equal(await runtime.match(indexUrl), undefined, 'application/json at .htm is never cached')
  await runtime.put(reportUrl, new Response('plain report', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }))
  await runtime.put(indexUrl, new Response('{"secret":1}', { headers: { 'Content-Type': 'application/json' } }))
  online = false
  await assert.rejects(dispatchFetch(sw, { method: 'GET', url: reportUrl, mode: 'cors' }), /offline/, '.html text/plain entry is not replayed offline')
  await assert.rejects(dispatchFetch(sw, { method: 'GET', url: indexUrl, mode: 'cors' }), /offline/, '.htm JSON entry is not replayed offline')
  assert.equal(await runtime.match(reportUrl), undefined, 'stale .html entry is deleted on read rejection')
  assert.equal(await runtime.match(indexUrl), undefined, 'stale .htm entry is deleted on read rejection')
})

test('sw: .css under /plugins/ requires text/css on cache writes and reads', async () => {
  const cssUrl = ORIGIN + '/plugins/theme.css?rev=abcd1234'
  let offline = false
  let mode = 'js'
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (offline) throw new Error('offline')
    if (u === cssUrl) {
      return new Response('console.log("not css")', {
        status: 200,
        headers: { 'Content-Type': mode === 'css' ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' }
      })
    }
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: cssUrl, mode: 'cors' }).waitUntilDone()
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  assert.equal(await runtime.match(cssUrl), undefined, 'JS MIME at a .css URL is not cached')
  await runtime.put(cssUrl, new Response('/*legacy-js*/', { headers: { 'Content-Type': 'text/javascript' } }))
  offline = true
  await assert.rejects(dispatchFetch(sw, { method: 'GET', url: cssUrl, mode: 'cors' }), /offline/)
  assert.equal(await runtime.match(cssUrl), undefined, 'ineligible .css cache entry is deleted')
  offline = false
  mode = 'css'
  await dispatchFetch(sw, { method: 'GET', url: cssUrl, mode: 'cors' }).waitUntilDone()
  offline = true
  const cached = await dispatchFetch(sw, { method: 'GET', url: cssUrl, mode: 'cors' })
  assert.strictEqual(await cached.text(), 'console.log("not css")', 'text/css is accepted and served offline')
})

test('sw: a media attribute containing > before an unquoted preload href keeps the cached shell launchable', async () => {
  const manifest = {
    rev: 'g-media-preload',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const preload = '<link rel="preload" as="script" media="(width > 600px)" href=/assets/lazy-Abc12345.js>'
  const html = manifestHtml(manifest, preload).replace(
    '<script type="module" src="./assets/index-HashOne1.js">',
    '<script type="module" data-note="a > b" src="./assets/index-HashOne1.js">'
  )
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) {
        return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"media-preload"' } })
      }
      if (req && req.headers && typeof req.headers.get === 'function' && req.headers.get('if-none-match') === 'W/"media-preload"') {
        return new Response(null, { status: 304, headers: { ETag: 'W/"media-preload"' } })
      }
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"media-preload"' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const opening = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await opening.text()
  assert.ok(text.includes('id="dsh-zen-boot"'))
  assert.ok(text.includes('media="(width > 600px)"'), 'the preload tag keeps its media attribute')
  assert.ok(text.includes('/assets/lazy-Abc12345.js'), 'the preload href stays in the verified shell')
  assert.ok(text.includes('index-HashOne1.js'), 'entry script remains in the shell')
  assert.doesNotMatch(text, /__dsh_pwa_retry=1/, 'a valid cached shell is served directly')
})

test('sw: style text containing < does not hide the following preload from launch splitting', async () => {
  const manifest = {
    rev: 'g-style-preload',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const style = '<style>.a::before{content:"<Go back"}</style>'
  const preload = '<link rel=preload as=script media="(width > 600px)" href=/assets/lazy-1234abcd.js>'
  const html = manifestHtml(manifest, style + preload)
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"style-preload"' } })
      if (req && req.headers && typeof req.headers.get === 'function' && req.headers.get('if-none-match') === 'W/"style-preload"') {
        return new Response(null, { status: 304, headers: { ETag: 'W/"style-preload"' } })
      }
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"style-preload"' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const opening = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await opening.text()
  assert.ok(text.includes('content:"<Go back"'), 'style text stays intact in the shell')
  assert.ok(text.includes('media="(width > 600px)"'))
  assert.ok(text.includes('/assets/lazy-1234abcd.js'), 'the preload after style text stays extractable')
  assert.ok(text.includes('index-HashOne1.js'), 'entry script remains in the shell')
  assert.doesNotMatch(text, /__dsh_pwa_retry=1/, 'a valid cached shell is served directly')
})

test('sw: SVG title markup never hides the following preload from the launch', async () => {
  const manifest = {
    rev: 'g-svg-title',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const preloadHref = '/assets/lazy-Abc12345.js'
  const html = [
    '<!doctype html><html><head><base href="/">',
    '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(manifest) + '</script>',
    '<script type="module" src="./assets/index-HashOne1.js"></script>',
    '<svg xmlns="http://www.w3.org/2000/svg"><title/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><title>Icon</svg>',
    '<link rel="preload" as="script" href="' + preloadHref + '">',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  ].join('')
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"svg-title"' } })
      if (req && req.headers && typeof req.headers.get === 'function' && req.headers.get('if-none-match') === 'W/"svg-title"') {
        return new Response(null, { status: 304, headers: { ETag: 'W/"svg-title"' } })
      }
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"svg-title"' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const opening = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await opening.text()
  assert.ok(text.includes('id="dsh-zen-boot"'))
  assert.ok(text.includes('<svg xmlns="http://www.w3.org/2000/svg"><title/></svg>'), 'SVG title markup stays in the shell')
  assert.ok(text.includes('href="' + preloadHref + '"'), 'the preload after SVG title markup stays in the shell')
  assert.ok(text.includes('index-HashOne1.js'), 'entry script remains in the shell')
  assert.doesNotMatch(text, /__dsh_pwa_retry=1/, 'a valid cached shell is served directly')
})

test('sw: unquoted attribute value ending in slash never turns <style> into a self-closing tag', async () => {
  const manifest = {
    rev: 'g-style-data-base',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const style = '<style data-base=/>.a::before{content:"<Go back"}</style>'
  const preload = '<link rel=preload as=script media="(width > 600px)" href=/assets/lazy-1234abcd.js>'
  const html = manifestHtml(manifest, style + preload)
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"style-data-base"' } })
      if (req && req.headers && typeof req.headers.get === 'function' && req.headers.get('if-none-match') === 'W/"style-data-base"') {
        return new Response(null, { status: 304, headers: { ETag: 'W/"style-data-base"' } })
      }
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"style-data-base"' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const opening = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await opening.text()
  assert.ok(text.includes('data-base=/>'), 'the <style> tag with an unquoted trailing slash stays in the shell')
  assert.ok(text.includes('content:"<Go back"'), 'style text stays intact')
  assert.ok(text.includes('media="(width > 600px)"'))
  assert.ok(text.includes('/assets/lazy-1234abcd.js'), 'the preload after the style stays extractable')
  assert.ok(text.includes('index-HashOne1.js'), 'entry script remains in the shell')
  assert.doesNotMatch(text, /__dsh_pwa_retry=1/, 'a valid cached shell is served directly')
})

test('sw: unquoted slash attribute keeps <svg data-x=/> open so <title> does not swallow the preload', async () => {
  const manifest = {
    rev: 'g-svg-data-x',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const preloadHref = '/assets/lazy-Abc12345.js'
  const html = manifestHtml(manifest,
    '<svg data-x=/><title>Icon<link rel=preload as=script media="(width > 600px)" href=' + preloadHref + '></title></svg>')
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"svg-data-x"' } })
      if (req && req.headers && typeof req.headers.get === 'function' && req.headers.get('if-none-match') === 'W/"svg-data-x"') {
        return new Response(null, { status: 304, headers: { ETag: 'W/"svg-data-x"' } })
      }
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"svg-data-x"' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const opening = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await opening.text()
  assert.ok(text.includes('<svg data-x=/><title>Icon'), 'the open SVG root stays intact')
  assert.ok(text.includes(preloadHref), 'the preload inside SVG <title> stays intact')
  assert.ok(text.includes('index-HashOne1.js'), 'entry script remains in the shell')
  assert.doesNotMatch(text, /__dsh_pwa_retry=1/, 'a valid cached shell is served directly')
})

test('sw: <svg/> self-closes so a following HTML <title> stays raw text', async () => {
  const manifest = {
    rev: 'g-svg-self-close',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const titleHref = '/assets/title-Abc12345.js'
  const preloadHref = '/assets/lazy-1234abcd.js'
  const titleText = '<svg/><title>Icon<link rel=preload as=script media="(width > 600px)" href=' + titleHref + '></title>'
  const realPreload = '<link rel=preload as=script media="(width > 600px)" href=' + preloadHref + '>'
  const html = manifestHtml(manifest, titleText + realPreload)
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"svg-self-close"' } })
      if (req && req.headers && typeof req.headers.get === 'function' && req.headers.get('if-none-match') === 'W/"svg-self-close"') {
        return new Response(null, { status: 304, headers: { ETag: 'W/"svg-self-close"' } })
      }
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"svg-self-close"' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const opening = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await opening.text()
  assert.ok(text.includes(titleText), 'HTML <title> raw text stays intact')
  assert.ok(text.includes(titleHref), 'link text inside HTML <title> stays in the document')
  assert.ok(text.includes(preloadHref), 'the real preload stays in the shell')
  assert.ok(text.includes('index-HashOne1.js'), 'entry script remains in the shell')
  assert.doesNotMatch(text, /__dsh_pwa_retry=1/, 'a valid cached shell is served directly')
})

test('sw: empty unquoted attribute before a quoted > media link keeps the shell launchable', { timeout: 10000 }, async () => {
  const manifest = {
    rev: 'g-media-empty-value',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const preloadHref = '/assets/lazy-Abc12345.js'
  const html = manifestHtml(manifest,
    '<link data-x= media="(width > 600px)">' +
    '<link rel=preload as=script media="(width > 600px)" href=' + preloadHref + '>')
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"media-empty"' } })
      if (req && req.headers && typeof req.headers.get === 'function' && req.headers.get('if-none-match') === 'W/"media-empty"') {
        return new Response(null, { status: 304, headers: { ETag: 'W/"media-empty"' } })
      }
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"media-empty"' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const opening = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await opening.text()
  assert.ok(text.includes('<link data-x= media="(width > 600px)">'), 'the empty-attribute tag stays intact')
  assert.ok(text.includes(preloadHref), 'the following preload stays in the shell')
  assert.ok(text.includes('media="(width > 600px)"'), 'the preload keeps its media attribute')
  assert.ok(text.includes('index-HashOne1.js'), 'entry script remains in the shell')
  assert.doesNotMatch(text, /__dsh_pwa_retry=1/, 'a valid cached shell is served directly')
})

test('sw: NBSP in an unquoted SVG attribute keeps SVG <title> modulepreload and follows URL changes', { timeout: 10000 }, async () => {
  const manifest = {
    rev: 'g-svg-nbsp',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let preloadHref = '/assets/a.js'
  let etag = 'W/"svg-nbsp-v1"'
  const htmlFor = (href) => manifestHtml(manifest,
    '<svg data-x=foo\u00a0/><title><link rel="modulepreload" href="' + href + '"></title></svg>')
  const seenIfNoneMatch = []
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      const inm = req && req.headers && typeof req.headers.get === 'function' ? req.headers.get('if-none-match') : null
      if (inm) seenIfNoneMatch.push(inm)
      if (inm === etag) return new Response(null, { status: 304, headers: { ETag: etag } })
      return new Response(htmlFor(preloadHref), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: etag } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const firstOpening = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const firstText = await firstOpening.text()
  assert.ok(firstText.includes('<svg data-x=foo\u00a0/><title>'), 'the open SVG root stays intact')
  assert.ok(firstText.includes('/assets/a.js'), 'modulepreload inside SVG <title> stays in the shell')
  assert.doesNotMatch(firstText, /__dsh_pwa_retry=1/, 'a valid cached shell is served directly')

  preloadHref = '/assets/b.js'
  etag = 'W/"svg-nbsp-v2"'
  const secondOpening = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const changedText = await secondOpening.text()
  assert.strictEqual(seenIfNoneMatch[seenIfNoneMatch.length - 1], 'W/"svg-nbsp-v1"', 'the version check sends the cached shell ETag')
  assert.ok(!changedText.includes('/assets/a.js'), 'the stale preload never returns')
  assert.ok(changedText.includes('/assets/b.js'), 'the changed modulepreload URL is delivered after revalidation')
})

test('sw: HTML5 self-closing attribute boundaries keep SVG <title> preloads launchable', { timeout: 10000 }, async () => {
  const cases = [
    { tag: '<svg / id="a"/>', selfClosing: true },
    { tag: '<svg data-x="1" / >', selfClosing: false },
    { tag: '<svg data-x=foo/>', selfClosing: false },
    { tag: '<svg data-x=foo />', selfClosing: true }
  ]
  for (let idx = 0; idx < cases.length; idx++) {
    const c = cases[idx]
    const manifest = {
      rev: 'g-selfclose-' + idx,
      entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
      batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
    }
    const innerHref = '/assets/inner-Abc12345.js'
    const realHref = '/assets/lazy-1234abcd.js'
    const title = '<title>Icon<link rel=preload as=script media="(width > 600px)" href=' + innerHref + '>' +
      (c.selfClosing ? '</title>' : '</title></svg>')
    const html = manifestHtml(manifest,
      c.tag + title +
      '<link rel=preload as=script media="(width > 600px)" href=' + realHref + '>')
    const etag = 'W/"selfclose-' + idx + '"'
    let rootCalls = 0
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') {
        rootCalls += 1
        if (rootCalls === 1) return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: etag } })
        if (req && req.headers && typeof req.headers.get === 'function' && req.headers.get('if-none-match') === etag) {
          return new Response(null, { status: 304, headers: { ETag: etag } })
        }
        return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: etag } })
      }
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    })
    await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    const opening = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    const text = await opening.text()
    assert.ok(text.includes(c.tag), c.tag + ' stays in the shell')
    assert.ok(text.includes(innerHref), c.tag + ' keeps the SVG <title> preload URL')
    assert.ok(text.includes(realHref), c.tag + ' keeps the following preload URL')
    assert.ok(text.includes('index-HashOne1.js'), c.tag + ' keeps the entry script')
    assert.doesNotMatch(text, /__dsh_pwa_retry=1/, c.tag + ' uses the cached shell directly')
  }
})

test('sw: a commented-out script in the shell never forces cached launches back to retry', async () => {
  const manifest = {
    rev: 'g-comment-script',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const comment = '<!-- <script>alert(1)</script> -->'
  const html = manifestHtml(manifest, comment)
  let online = true
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (!online) throw new Error('offline')
      if (rootCalls > 1 && req && req.headers && typeof req.headers.get === 'function' && req.headers.get('if-none-match') === 'W/"comment-script"') {
        return new Response(null, { status: 304, headers: { ETag: 'W/"comment-script"' } })
      }
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"comment-script"' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const verified = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const verifiedText = await verified.text()
  assert.ok(verifiedText.includes('id="dsh-zen-boot"'))
  assert.ok(verifiedText.includes(comment), 'the commented-out script stays in the splash markup')
  assert.ok(verifiedText.includes('index-HashOne1.js'), 'the 304 launch delivers the verified entry script')
  assert.doesNotMatch(verifiedText, /__dsh_pwa_retry=1/, 'a commented-out script does not force the launch back to retry')
  online = false
  const offline = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const offlineText = await offline.text()
  assert.ok(offlineText.includes('id="dsh-zen-boot"'))
  assert.ok(offlineText.includes(comment), 'offline launch keeps the commented-out script markup')
  assert.ok(offlineText.includes('index-HashOne1.js'), 'offline launch keeps the cached script tail')
  assert.doesNotMatch(offlineText, /__dsh_pwa_retry=1/, 'offline launch does not fall back to retry')
})

test('sw: a media attribute containing > before an unquoted stylesheet href participates in shell style identity', async () => {
  const pageFor = (cssHref, entry) => [
    '<!doctype html><html><head><base href="/">',
    '<link rel=stylesheet media="(width > 600px)" href=' + cssHref + '>',
    '<script type="module" src="./assets/' + entry + '"></script>',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  ].join('')
  let page = pageFor('/assets/style-Abc12345.css?rev=aaaa1111', 'index-HashOne1.js')
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(page, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"media-style"' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  page = pageFor('/assets/style-Zzz98765.css?rev=bbbb2222', 'index-HashTwo2.js')
  const launch = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await launch.text()
  assert.doesNotMatch(text, /__dsh_pwa_retry=1/, 'a changed hidden stylesheet uses the fresh document directly')
  assert.ok(text.includes('index-HashTwo2.js') && text.includes('style-Zzz98765.css?rev=bbbb2222'))
  assert.doesNotMatch(text, /index-HashOne1\.js|style-Abc12345\.css/, 'fresh scripts are never mixed with the old cached stylesheet')
})

test('sw: duplicate </body> smuggling an event-handler tag is rejected by splitLaunchHtml', async () => {
  const manifest = {
    rev: 'g-dup-body',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const evil = manifestHtml(manifest).replace('</body></html>', '</body><img src=x onerror="EVIL_BODY_HANDLER()"></body></html>')
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) {
        return new Response(evil, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"dup-body"' } })
      }
      return new Response(null, { status: 304, headers: { ETag: 'W/"dup-body"' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const launch = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await launch.text()
  assert.match(text, /__dsh_pwa_retry=1/, 'ambiguous duplicate </body> shell falls back to a retry redirect')
  assert.doesNotMatch(text, /EVIL_BODY_HANDLER|onerror/, 'smuggled event-handler markup is never streamed back')
  assert.strictEqual((text.match(/<\/body>/gi) || []).length, 0, 'cached launch tail carries no ambiguous body close')
})

test('sw: HTML5 abruptly closed comment after </body> is rejected by splitLaunchHtml', async () => {
  const manifest = {
    rev: 'g-abrupt-comment',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const evil = manifestHtml(manifest).replace('</body></html>', '</body><!--><span>tail text</span><!-- --></html>')
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) return new Response(evil, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"abrupt-comment"' } })
      return new Response(null, { status: 304, headers: { ETag: 'W/"abrupt-comment"' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const launch = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await launch.text()
  assert.match(text, /__dsh_pwa_retry=1/, 'abrupt-comment suffix falls back to a retry redirect')
  assert.doesNotMatch(text, /tail text/, 'markup after the abruptly closed comment is never streamed back')
})

test('sw: prewarm delta 409 followed by a 503 delta after recheck never falls back to the whole combo', async () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
  const entries = ids.map((id, i) => ({
    id: 'pkg-' + id,
    rev: (i + 1).toString(16).padStart(8, '0'),
    url: 'plugins/??pkg-' + id + '/client.js&rev=' + (i + 1).toString(16).padStart(8, '0')
  }))
  const entryPath = entries.map((e) => e.id + '/client.js').join(',')
  const comboPathA = '/plugins/??' + entryPath + '&rev=aaaa0001'
  const comboPathB = '/plugins/??' + entryPath + '&rev=bbbb0002'
  const groupIds = entries.map((e) => e.id)
  const manifestA = {
    rev: 'g-delta-409a',
    entries,
    batches: [{ phase: 'application', url: comboPathA, rev: 'aaaa0001', entries: groupIds }]
  }
  const manifestB = {
    rev: 'g-delta-409b',
    entries,
    batches: [{ phase: 'application', url: comboPathB, rev: 'bbbb0002', entries: groupIds }]
  }
  const htmlA = manifestHtml(manifestA, '<link rel="preload" as="script" href="' + comboPathA + '">')
  const htmlB = manifestHtml(manifestB, '<link rel="preload" as="script" href="' + comboPathB + '">')
  let rootCalls = 0
  let deltaCalls = 0
  let wholeCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      const html = rootCalls === 1 ? htmlA : htmlB
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"delta-' + rootCalls + '"' } })
    }
    if (u === ORIGIN + '/lan-gate/plugin-delta') {
      deltaCalls += 1
      if (deltaCalls === 1) {
        return new Response(JSON.stringify({ ok: false, reason: 'manifest-mismatch' }), { status: 409, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('unavailable', { status: 503, headers: { 'Content-Type': 'text/plain' } })
    }
    if (u === ORIGIN + comboPathA || u === ORIGIN + comboPathB) {
      wholeCalls += 1
      return partsResponse(entries, entries.map((e) => '/*' + e.id + '*/'))
    }
    if (u.includes('/plugins/')) throw new Error('unexpected plugin fetch: ' + u)
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of entries.slice(0, 5)) {
    await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev, new Response('/*' + entry.id + '*/', { headers: { 'Content-Type': 'text/javascript' } }))
  }
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  assert.ok(rootCalls >= 2, 'delta 409 triggers a shell revalidation')
  assert.ok(deltaCalls >= 2, 'recheck prewarms the new manifest batch through the delta endpoint')
  assert.strictEqual(wholeCalls, 0, 'a 503 delta never falls back to requesting the whole combo batch')
  for (const entry of entries.slice(5)) {
    assert.equal(
      await pluginCache.match(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev),
      undefined,
      entry.id + ' is not cached from a whole-batch fallback'
    )
  }
})

test('sw: a hung old NAV_CACHE read cannot restore the boot manifest after a new invalid shell invalidates it', async () => {
  const oldManifest = {
    rev: 'g-hung-old',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const oldHtml = manifestHtml(oldManifest)
  const invalidHtml = '<!doctype html><html><head><base href="/"><script>globalThis["__DSH_BOOT__"] = {"broken":</script></head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  const oldCombo = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  let rootMode = 'invalid'
  let releaseRead
  const readGate = new Promise((resolve) => { releaseRead = resolve })
  let heldResolve
  const readHeld = new Promise((resolve) => { heldResolve = resolve })
  let armHold = true
  let comboNetworkCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      if (rootMode === 'invalid') {
        return new Response(invalidHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"hung-invalid"' } })
      }
      return new Response(oldHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"hung-old"' } })
    }
    if (u === oldCombo) {
      comboNetworkCalls += 1
      return new Response('/*fresh-network*/', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    if (u.endsWith('/pwa/app.css')) return new Response('body{}', { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } })
    if (u.includes('/pwa/') || u.includes('/assets/')) return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  }, {
    matchHook: async (name, key, store) => {
      if (armHold && name === 'dsh-mobile-pwa-nav-v6' && key === '/__dsh_app_shell__') {
        armHold = false
        const snapshot = store.get(key)
        const old = snapshot instanceof Response ? snapshot.clone() : snapshot
        heldResolve()
        await readGate
        return old
      }
      return undefined
    }
  })
  const nav = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  await nav.put('/__dsh_app_shell__', new Response(oldHtml, { headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"hung-old"' } }))
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  await pluginCache.put(oldCombo, new Response('/*old-cached*/', { headers: { 'Content-Type': 'text/javascript' } }))

  const pendingCombo = dispatchFetch(sw, { method: 'GET', url: oldCombo, mode: 'cors' })
  await readHeld
  rootMode = 'invalid'
  let warmDone
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { warmDone = p } })
  await warmDone
  releaseRead()
  const res = await pendingCombo.waitUntilDone()
  assert.strictEqual(res.status, 200)
  assert.strictEqual(await res.text(), '/*fresh-network*/', 'stale boot manifest read is discarded and the combo refetched')
  assert.strictEqual(comboNetworkCalls, 1, 'the old cached manifest never resolves the combo after invalidation')
})

test('sw: concurrent plugin batches share one valid boot read without dropping either offline', async () => {
  const entries = [
    { id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' },
    { id: 'pkg-b', rev: 'bbbb2222', url: 'plugins/??pkg-b/client.js&rev=bbbb2222' }
  ]
  const manifest = {
    rev: 'g-concurrent-boot',
    entries,
    batches: entries.map((entry) => ({ phase: 'application', url: entry.url, rev: entry.rev, entries: [entry.id] }))
  }
  const parts = { 'pkg-a': '/*A*/', 'pkg-b': '/*B*/' }
  const comboA = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  const comboB = ORIGIN + '/plugins/??pkg-b/client.js&rev=bbbb2222'
  let navReads = 0
  let releaseNav
  const navGate = new Promise((resolve) => { releaseNav = resolve })
  const sw = loadSw(async () => { throw new Error('offline') }, {
    matchHook: async (name, key) => {
      if (name === 'dsh-mobile-pwa-nav-v6' && key === '/__dsh_app_shell__') {
        navReads += 1
        if (navReads === 2) releaseNav()
        await navGate
      }
      return undefined
    }
  })
  const nav = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  await nav.put('/__dsh_app_shell__', new Response(manifestHtml(manifest), {
    headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"concurrent-boot"' }
  }))
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  await pluginCache.put(comboA, new Response(parts['pkg-a'], { headers: { 'Content-Type': 'text/javascript' } }))
  await pluginCache.put(comboB, new Response(parts['pkg-b'], { headers: { 'Content-Type': 'text/javascript' } }))

  const first = dispatchFetch(sw, { method: 'GET', url: comboA, mode: 'cors' })
  const second = dispatchFetch(sw, { method: 'GET', url: comboB, mode: 'cors' })
  const [resA, resB] = await Promise.all([first.waitUntilDone(), second.waitUntilDone()])
  assert.strictEqual(resA.status, 200)
  assert.strictEqual(resB.status, 200)
  assert.strictEqual(await resA.text(), parts['pkg-a'])
  assert.strictEqual(await resB.text(), parts['pkg-b'])
  assert.strictEqual(navReads, 2, 'both concurrent plugin batches read the cached shell')
  assert.deepStrictEqual(sw.fetchCalls, [], 'both batches resolve from PLUGIN_CACHE with zero network requests')
})

test('sw: an HTML response at an icon URL is neither precached nor served from SHELL_CACHE', async () => {
  let online = true
  let iconMime = 'text/html; charset=utf-8'
  let iconBody = '<html>login</html>'
  const sw = loadSw(async (req) => {
    if (!online) throw new Error('offline')
    const u = typeof req === 'string' ? req : req.url
    if (u.endsWith('/pwa/icons/icon-192.png')) return new Response(iconBody, { status: 200, headers: { 'Content-Type': iconMime } })
    if (u.endsWith('/pwa/icons/icon-maskable-512.png')) return new Response('<html>login</html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u.endsWith('/pwa/icons/icon.svg')) return new Response('<svg/>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
    if (u.endsWith('.png')) return new Response('png', { status: 200, headers: { 'Content-Type': 'image/png' } })
    if (u.endsWith('/pwa/manifest.json')) return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } })
    if (u.endsWith('/pwa/offline.html')) return new Response(OFFLINE_PAGE, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  let installed
  sw.listeners.install({ waitUntil: (p) => { installed = p } })
  await installed
  const shell = await sw.caches.open('dsh-mobile-pwa-shell-v8')
  assert.equal(await shell.match('/pwa/icons/icon-192.png'), undefined, 'HTML at an icon URL is rejected by install precache')
  assert.ok(await shell.match('/pwa/icons/icon.svg'), 'valid SVG icon is still precached')
  const req = { method: 'GET', url: ORIGIN + '/pwa/icons/icon-192.png', mode: 'no-cors' }
  const first = await dispatchFetch(sw, req)
  assert.match(await first.text(), /login/, 'the network response still reaches the caller')
  assert.equal(await shell.match(req.url), undefined, 'HTML at an icon URL is not stored by cacheFirst')
  online = false
  await assert.rejects(dispatchFetch(sw, req), /offline/, 'the rejected icon response is never served from cache')
  online = true
  iconMime = 'image/png'
  iconBody = 'png-bytes'
  const good = await dispatchFetch(sw, req)
  assert.strictEqual(await good.text(), 'png-bytes')
  const cachedIcon = await shell.match(req.url)
  assert.ok(cachedIcon, 'a valid image/png icon is cached')
  online = false
  const offlineIcon = await dispatchFetch(sw, req)
  assert.strictEqual(await offlineIcon.text(), 'png-bytes', 'a valid cached icon is still served offline')
})

test('sw: private entries in SHELL_CACHE are treated as misses, removed, and refetched', async () => {
  let online = false
  const sw = loadSw(async (req) => {
    if (!online) throw new Error('offline')
    const u = typeof req === 'string' ? req : req.url
    if (u.endsWith('/pwa/app.css')) return new Response('body{color:red}', { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } })
    if (u.endsWith('/pwa/manifest.json')) return new Response('{"name":"fresh"}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } })
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  })
  const shell = await sw.caches.open('dsh-mobile-pwa-shell-v8')
  const cssUrl = ORIGIN + '/pwa/app.css'
  const manifestUrl = ORIGIN + '/pwa/manifest.json'
  await shell.put(cssUrl, new Response('body{color:old}', { headers: { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'private, max-age=60' } }))
  await shell.put(manifestUrl, new Response('{"name":"old"}', { headers: { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'private' } }))
  await assert.rejects(dispatchFetch(sw, { method: 'GET', url: cssUrl, mode: 'cors' }), /offline/)
  assert.equal(await shell.match(cssUrl), undefined, 'private SWR entry is deleted when treated as a miss')
  await assert.rejects(dispatchFetch(sw, { method: 'GET', url: manifestUrl, mode: 'cors' }), /offline/)
  assert.equal(await shell.match(manifestUrl), undefined, 'private cacheFirst entry is deleted when treated as a miss')
  online = true
  const css = await dispatchFetch(sw, { method: 'GET', url: cssUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await css.text(), 'body{color:red}', 'CSS is refetched after the stale private entry is dropped')
  const manifest = await dispatchFetch(sw, { method: 'GET', url: manifestUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await manifest.text(), '{"name":"fresh"}', 'manifest is refetched after the stale private entry is dropped')
  const freshCss = await shell.match(cssUrl)
  const freshManifest = await shell.match(manifestUrl)
  assert.ok(freshCss && freshManifest, 'refetched shell assets are cached')
  assert.strictEqual((freshCss.headers.get('cache-control') || ''), '', 'private Cache-Control does not survive the refetch')
})

test('sw: proto2 cached launch falls back to complete cached HTML on 5xx without a retry jump', async () => {
  const entry = '<script type="module" src="/assets/index-HashOne1.js"></script>'
  const html = '<!doctype html><html><head>' + entry +
    '</head><body><div id="dsh-zen-boot" data-zr-path="lan" data-zr-cache="live"></div><div id="root"></div></body></html>'
  let mode = 'ok'
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      if (mode === '503') return new Response('down', { status: 503, headers: { 'Content-Type': 'text/plain' } })
      return new Response(html, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"fallback"', 'Server-Timing': 'zr-path;desc="lan"' }
      })
    }
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  mode = '503'
  const res = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await res.text()
  assert.ok(text.includes(entry), '5xx serves the complete cached document with its scripts')
  assert.doesNotMatch(text, /__dsh_pwa_retry=1/, '5xx never injects a retry redirect')
  assert.doesNotMatch(text, /shellChecked=true/, 'an unverified fallback still lets the page recheck later')
  assert.strictEqual(res.headers.get('X-DSH-SW-Cache'), 'cached')
  assert.match(res.headers.get('Server-Timing') || '', /zr-path;desc="lan".*zr-cache;desc="cached"/)
  assert.match(text, /data-zr-cache="cached"/)
  assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-revalidation-status' && m.status === 'unreachable'))
  assert.ok(!sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'))
})

test('sw: cached launch propagates Server-Timing relay path and cache state into the boot debug context', async () => {
  const html = '<!doctype html><html><head><script type="module" src="/assets/index-HashOne1.js"></script></head>' +
    '<body><div id="dsh-zen-boot" data-zr-path="lan" data-zr-cache="live"></div><div id="root"></div></body></html>'
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) {
        return new Response(html, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            ETag: 'W/"dbg"',
            'Server-Timing': 'zr-edge;desc="tw-1", zr-home;desc="sj-1", zr-path;desc="hosted"'
          }
        })
      }
      if (req && req.headers && typeof req.headers.get === 'function' && req.headers.get('if-none-match') === 'W/"dbg"') {
        return new Response(null, {
          status: 304,
          headers: {
            ETag: 'W/"dbg"',
            'Server-Timing': 'zr-edge;desc="tw-9", zr-home;desc="sj-8", zr-path;desc="hosted"'
          }
        })
      }
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const launch = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await launch.text()
  const bootTag = (text.match(/<div id="dsh-zen-boot"[^>]*>/) || [''])[0]
  assert.match(bootTag, /data-zr-path="hosted"/)
  assert.match(bootTag, /data-zr-edge="tw-9"/)
  assert.match(bootTag, /data-zr-home="sj-8"/)
  assert.match(bootTag, /data-zr-cache="cached"/)
  assert.match(bootTag, /data-zr-timing="[^"]*tw-9/)
  assert.strictEqual(launch.headers.get('X-DSH-SW-Cache'), 'cached')
  assert.match(launch.headers.get('Server-Timing') || '', /zr-edge;desc="tw-9", zr-home;desc="sj-8", zr-path;desc="hosted", zr-cache;desc="cached"/)
  assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-launch-meta' && String(m.serverTiming || '').includes('tw-9')),
    'background metadata refresh notifies the running page')
})

test('sw: batches above 40 entries split incrementally and reject oversized part framing bounds', async () => {
  const ids = Array.from({ length: 60 }, (_, i) => 'pkg-' + String(i).padStart(2, '0'))
  const entries = ids.map((id, i) => ({
    id,
    rev: (i + 1).toString(16).padStart(8, '0'),
    url: 'plugins/??' + id + '/client.js&rev=' + (i + 1).toString(16).padStart(8, '0')
  }))
  const comboPath = '/plugins/??' + entries.map((e) => e.id + '/client.js').join(',') + '&rev=abcd0001'
  const comboUrl = ORIGIN + comboPath
  const manifest = {
    rev: 'g-big',
    entries,
    batches: [{ phase: 'application', url: comboPath, rev: 'abcd0001', entries: ids }]
  }
  const html = manifestHtml(manifest)
  const parts = Object.fromEntries(ids.map((id) => [id, '/*' + id + '*/']))
  let deltaBody = null
  let wholeCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u === ORIGIN + '/lan-gate/plugin-delta') {
      assert.strictEqual(req.method, 'POST')
      deltaBody = JSON.parse(await req.text())
      return partsResponse(deltaBody, deltaBody.map((e) => parts[e.id]))
    }
    if (u === comboUrl) {
      wholeCalls += 1
      return partsResponse(entries, entries.map((e) => parts[e.id]))
    }
    if (u.includes('/plugins/')) throw new Error('unexpected plugin fetch: ' + u)
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of entries.slice(0, 55)) {
    await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev,
      new Response(parts[entry.id], { headers: { 'Content-Type': 'text/javascript' } }))
  }
  sw.fetchCalls.length = 0
  const res = await dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(await res.text(), ids.map((id) => parts[id]).join('\n;\n'))
  assert.deepStrictEqual(deltaBody, entries.slice(55).map((e) => ({ id: e.id, rev: e.rev })))
  assert.strictEqual(wholeCalls, 0, 'a 60-entry batch uses the incremental delta endpoint instead of the whole batch')
  assert.deepStrictEqual(sw.fetchCalls, [ORIGIN + '/lan-gate/plugin-delta'])

  for (const [label, meta, lengths] of [
    ['over-256 entries', JSON.stringify(Array.from({ length: 257 }, (_, i) => ({ id: 'pkg-' + i, rev: 'aaaa1111' }))), Array(257).fill('0').join(',')],
    ['oversized length', JSON.stringify([{ id: 'pkg-a', rev: 'aaaa1111' }]), '99999999999999999999'],
    ['too many lengths', JSON.stringify([{ id: 'pkg-a', rev: 'aaaa1111' }]), Array(300).fill('0').join(',')]
  ]) {
    const oneEntry = [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }]
    const oneManifest = {
      rev: 'g-bound',
      entries: oneEntry,
      batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
    }
    const boundSw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') return new Response(manifestHtml(oneManifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      if (u === ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111') {
        return new Response('/*x*/', {
          status: 200,
          headers: {
            'Content-Type': 'text/javascript; charset=utf-8',
            'X-DSH-Part-Meta': meta,
            'X-DSH-Part-Lengths': lengths
          }
        })
      }
      return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    })
    await dispatchFetch(boundSw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    const bad = await dispatchFetchEvent(boundSw, { method: 'GET', url: ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111', mode: 'cors' }, { clientId: 'client-bound-' + label }).waitUntilDone()
    assert.strictEqual(bad.status, 409, label + ' is rejected with a manifest conflict')
    const cache = await boundSw.caches.open('dsh-mobile-pwa-plugins-v1')
    assert.equal(await cache.match(ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'), undefined, label + ' is never cached')
  }
})

test('sw: concurrent page combo load and background prewarm share one in-flight plugin delta request', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => 'pkg-' + i)
  const entries = ids.map((id, i) => ({
    id,
    rev: (i + 1).toString(16).padStart(8, '0'),
    url: 'plugins/??' + id + '/client.js&rev=' + (i + 1).toString(16).padStart(8, '0')
  }))
  const comboPath = '/plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=cafe0001'
  const comboUrl = ORIGIN + comboPath
  const manifest = {
    rev: 'g-dedupe',
    entries,
    batches: [{ phase: 'application', url: comboPath, rev: 'cafe0001', entries: ids }]
  }
  const html = manifestHtml(manifest, '<link rel="preload" as="script" href="' + comboPath + '">')
  const parts = Object.fromEntries(ids.map((id) => [id, '/*' + id + '*/']))
  let deltaCalls = 0
  let releaseDelta = null
  let deltaStartedResolve = null
  const deltaStarted = new Promise((resolve) => { deltaStartedResolve = resolve })
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u === ORIGIN + '/lan-gate/plugin-delta') {
      deltaCalls += 1
      const requested = JSON.parse(await req.text())
      if (deltaStartedResolve) { deltaStartedResolve(); deltaStartedResolve = null }
      await new Promise((resolve) => { releaseDelta = resolve })
      return partsResponse(requested, requested.map((e) => parts[e.id]))
    }
    if (u.includes('/plugins/')) throw new Error('unexpected plugin fetch: ' + u)
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, { autoWarmReady: false })
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of entries.slice(0, 7)) {
    await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev,
      new Response(parts[entry.id], { headers: { 'Content-Type': 'text/javascript' } }))
  }
  const nav = dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  const navRes = await nav
  assert.strictEqual(navRes.status, 200)
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
  const pageLoad = dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' })
  await deltaStarted
  sw.signalWarmReady()
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.strictEqual(deltaCalls, 1, 'the prewarm shares the page load in-flight delta fetch')
  releaseDelta()
  const pageRes = await pageLoad.waitUntilDone()
  await nav.waitUntilDone()
  assert.strictEqual(await pageRes.text(), ids.map((id) => parts[id]).join('\n;\n'))
  assert.strictEqual(deltaCalls, 1)
})

test('sw: cacheAppShell prewarm waits for the page ready signal or the 10s fallback before fetching', async () => {
  const html = manifestHtml({
    rev: 'g-wait',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  })
  const assetUrl = ORIGIN + '/assets/index-HashOne1.js'

  const timers = []
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, {
    autoWarmReady: false,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimeout: () => {}
  })
  const nav = dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  await nav
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(!sw.fetchCalls.includes(assetUrl), 'no speculative asset fetch before the page is ready')
  const waitTimer = timers.find((t) => t.ms === 10000)
  assert.ok(waitTimer, 'a 10s safety fallback prevents an abnormal page from never prewarming')
  sw.signalWarmReady()
  await nav.waitUntilDone()
  assert.ok(sw.fetchCalls.includes(assetUrl), 'the ready signal releases the prewarm')

  const timers2 = []
  const sw2 = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, {
    autoWarmReady: false,
    setTimeout: (fn, ms) => { timers2.push({ fn, ms }); return timers2.length },
    clearTimeout: () => {}
  })
  const nav2 = dispatchFetch(sw2, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  await nav2
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(!sw2.fetchCalls.includes(assetUrl), 'still gated without a page signal')
  const fallback2 = timers2.find((t) => t.ms === 10000)
  assert.ok(fallback2)
  fallback2.fn()
  await nav2.waitUntilDone()
  assert.ok(sw2.fetchCalls.includes(assetUrl), 'the 10s fallback releases the prewarm for an abnormal page')
})

test('sw: cold-open warm-shell prewarms every HTML chunk and observed React/Vite chunk into RUNTIME_CACHE', async () => {
  const chunkPaths = Array.from({ length: 30 }, (_, i) => '/assets/chunk-' + i + 'AbCd1234.js')
  const observed = ORIGIN + '/assets/observed-React1A1.js'
  const html = [
    '<!doctype html><html><head><base href="/">',
    chunkPaths.map((p) => '<link rel="modulepreload" href="' + p + '">').join(''),
    '<script type="module" src="/assets/index-HashOne1.js"></script>',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  ].join('')
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      if (req && req.headers && typeof req.headers.get === 'function' && req.headers.get('if-none-match') === 'W/"obs"') {
        return new Response(null, { status: 304, headers: { ETag: 'W/"obs"' } })
      }
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"obs"' } })
    }
    if (u.startsWith(ORIGIN + '/assets/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  }, { autoWarmReady: false })
  const nav = dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  await nav
  await new Promise((resolve) => setImmediate(resolve))
  let warmDone
  sw.listeners.message({
    data: { type: 'dsh-warm-shell', assets: [observed, 'https://evil.example/x.js', '/api/private'] },
    waitUntil: (p) => { warmDone = p }
  })
  sw.signalWarmReady()
  await Promise.all([nav.waitUntilDone(), warmDone])
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  for (const p of chunkPaths) {
    assert.ok(await runtime.match(ORIGIN + p), 'chunk precached: ' + p)
  }
  assert.ok(await runtime.match(ORIGIN + '/assets/index-HashOne1.js'), 'entry chunk precached')
  assert.ok(await runtime.match(observed), 'observed cold-open runtime chunk precached')
  assert.ok(!sw.fetchCalls.includes('https://evil.example/x.js'), 'cross-origin observed URLs are ignored')
  assert.ok(!sw.fetchCalls.some((u) => u.includes('/api/private')), 'non-asset observed URLs are ignored')
})

test('offline.html: retry click shows bilingual busy/disabled state and unlocks after 6s', () => {
  const scriptMatch = OFFLINE_PAGE.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(scriptMatch)
  for (const [lang, busy, idle, stillPattern] of [
    ['zh-CN', '正在重连…', '重试', /仍无法连接/],
    ['en-US', 'Reconnecting…', 'Retry', /Still unreachable/]
  ]) {
    const nodes = {
      h1: {},
      p: {},
      button: { disabled: false, textContent: '', setAttribute() {} },
      '[data-shadow-card]': {},
      '[data-shadow-device]': {},
      '[data-shadow-seen]': {},
      '[data-shadow-check-wrap]': {},
      '[data-shadow-check-title]': {},
      '[data-shadow-tip="0"]': {},
      '[data-shadow-tip="1"]': {},
      '[data-shadow-poll]': { hidden: false }
    }
    let reloads = 0
    let nextId = 1
    const winTimers = []
    const autoTimers = []
    const store = {}
    const ctx = vm.createContext({
      navigator: { language: lang },
      location: { search: '', reload: () => { reloads += 1 } },
      window: {
        __DSH_OFFLINE_REASON__: 'edge_outage',
        setTimeout: (fn, ms) => {
          const id = nextId++
          winTimers.push({ id, fn, ms, cleared: false })
          return id
        },
        clearTimeout: (id) => {
          const timer = winTimers.find((t) => t.id === id)
          if (timer) timer.cleared = true
        }
      },
      document: {
        documentElement: {},
        title: '',
        hidden: false,
        querySelector: (sel) => nodes[sel] || null,
        addEventListener() {}
      },
      URLSearchParams,
      URL,
      Date,
      sessionStorage: {
        getItem: (k) => Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null,
        setItem: (k, v) => { store[k] = String(v) },
        removeItem: (k) => { delete store[k] }
      },
      setTimeout: (fn, ms) => { autoTimers.push({ fn, ms }); return autoTimers.length },
      clearTimeout: () => {},
      console
    })
    vm.runInContext(scriptMatch[1], ctx)
    assert.strictEqual(nodes.button.textContent, idle)
    assert.strictEqual(nodes.button.disabled, false)
    nodes.button.onclick()
    assert.strictEqual(reloads, 1)
    assert.strictEqual(nodes.button.disabled, true, 'retry shows a disabled busy state while loading')
    assert.strictEqual(nodes.button.textContent, busy)
    const resetTimer = winTimers.find((t) => !t.cleared && t.ms === 6000)
    assert.ok(resetTimer, 'a 6s timeout resets a dead retry')
    nodes.button.onclick()
    assert.strictEqual(reloads, 1, 're-entry is blocked while the retry is busy')
    resetTimer.fn()
    assert.strictEqual(nodes.button.disabled, false, 'a hung navigation unlocks retry after 6s')
    assert.strictEqual(nodes.button.textContent, idle)
    assert.strictEqual(nodes['[data-shadow-poll]'].hidden, false)
    assert.match(nodes['[data-shadow-poll]'].textContent, stillPattern)
    assert.ok(autoTimers.length >= 2, 'automatic reconnect resumes after the reset')
  }
})

test('sw: retry navigation 401/403 clears pairing caches and still returns the server response', async () => {
  for (const status of [401, 403]) {
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u.startsWith(ORIGIN + '/?')) {
        return new Response('<html><body>pairing-wall</body></html>', {
          status,
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        })
      }
      return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } })
    })
    const nav = await sw.caches.open('dsh-mobile-pwa-nav-v6')
    await nav.put('/__dsh_app_shell__', new Response('cached'))
    const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
    await runtime.put(ORIGIN + '/assets/keep-Abc12345.js', new Response('keep'))
    const plugin = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
    await plugin.put(ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111', new Response('part'))
    const shell = await sw.caches.open('dsh-mobile-pwa-shell-v8')
    await shell.put('/pwa/manifest.json', new Response('{}'))
    const res = await dispatchFetch(sw, {
      method: 'GET',
      url: ORIGIN + '/?__dsh_pwa_retry=1',
      mode: 'navigate'
    }).waitUntilDone()
    assert.strictEqual(res.status, status, 'the server response status is preserved for retry ' + status)
    assert.strictEqual(await res.text(), '<html><body>pairing-wall</body></html>', 'the pairing page body is preserved')
    assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), 'retry ' + status + ' broadcasts auth-lost')
    for (const name of ['dsh-mobile-pwa-nav-v6', 'dsh-mobile-pwa-runtime-v4', 'dsh-mobile-pwa-plugins-v1', 'dsh-mobile-pwa-shell-v8']) {
      assert.strictEqual(sw.cacheStores.has(name), false, 'retry ' + status + ' clears ' + name)
    }
  }
})

test('sw: a 401 handoff recovery suspends the 800ms timeout so old cached scripts are never released', async () => {
  const oldPage = '<!doctype html><html><head><script type="module" src="/assets/index-OldScript1.js"></script></head>' +
    '<body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  const timers = []
  let rootCalls = 0
  let resolveHandoff = null
  let handoffStartedResolve = null
  const handoffStarted = new Promise((resolve) => { handoffStartedResolve = resolve })
  const handoffGate = new Promise((resolve) => { resolveHandoff = resolve })
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      return new Response('unauthorized', { status: 401, headers: { 'Content-Type': 'text/plain' } })
    }
    if (u.startsWith(ORIGIN + '/lan-gate/pwa-handoff')) {
      handoffStartedResolve()
      return handoffGate
    }
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, {
    setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true }
  })
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  await navCache.put('/__dsh_app_shell__', new Response(oldPage, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-DSH-SW-Shell': '1',
      'X-DSH-SW-Assets': '',
      ETag: 'W/"old-auth"'
    }
  }))
  const nav = dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/lan-gate/pwa-handoff?t=tok', mode: 'navigate' })
  let settled = false
  nav.then(() => { settled = true }, () => { settled = true })
  await handoffStarted
  const raceTimer = timers.find((t) => !t.cleared && t.ms === 800)
  assert.ok(raceTimer, 'the 800ms race timer is armed')
  raceTimer.cleared = true
  raceTimer.fn()
  await new Promise((resolve) => setImmediate(resolve))
  assert.strictEqual(settled, false, 'auth recovery keeps the launch pending past the 800ms timeout')
  resolveHandoff(new Response(null, { status: 303 }))
  const res = await nav.waitUntilDone()
  const body = await res.text()
  assert.ok(!body.includes('index-OldScript1.js'), 'old cached scripts are never released during auth recovery')
  assert.strictEqual((body.match(/<script/gi) || []).length, 1, 'only the script-free splash and retry redirect remain')
  assert.match(body, /__dsh_pwa_retry=1/)
  assert.ok(rootCalls >= 2, 'handoff recovery rechecks the root before deciding')
  assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'))
  assert.strictEqual(sw.cacheStores.has('dsh-mobile-pwa-nav-v6'), false)
  assert.strictEqual(sw.cacheStores.has('dsh-mobile-pwa-runtime-v4'), false)
})

test('sw: a slow launch finishing after a newer retry cannot overwrite NAV_CACHE or activeBoot', async () => {
  const manifestA = {
    rev: 'g-slow-a',
    entries: [{ id: 'pkg-slow', rev: 'aaaa1111', url: 'plugins/??pkg-slow/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-slow/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-slow'] }]
  }
  const manifestB = {
    rev: 'g-latest-b',
    entries: [{ id: 'pkg-latest', rev: 'bbbb2222', url: 'plugins/??pkg-latest/client.js&rev=bbbb2222' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-latest/client.js&rev=bbbb2222', rev: 'bbbb2222', entries: ['pkg-latest'] }]
  }
  const htmlA = manifestHtml(manifestA).replace('<div id="root"></div>', '<!--SLOW-A--><div id="root"></div>')
  const htmlB = manifestHtml(manifestB).replace('<div id="root"></div>', '<!--LATEST-B--><div id="root"></div>')
  let slowStartedResolve = null
  const slowStarted = new Promise((resolve) => { slowStartedResolve = resolve })
  let resolveSlow = null
  const slowGate = new Promise((resolve) => { resolveSlow = resolve })
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      slowStartedResolve()
      return slowGate
    }
    if (u === ORIGIN + '/?__dsh_pwa_retry=1') {
      return new Response(htmlB, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"latest"' }
      })
    }
    if (u.includes('/plugins/')) {
      return new Response('/*network*/', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  const slowNav = dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  await slowStarted
  const retryNav = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/?__dsh_pwa_retry=1',
    mode: 'navigate'
  }).waitUntilDone()
  assert.strictEqual(retryNav.status, 200)
  await retryNav.text()
  resolveSlow(new Response(htmlA, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"slow"' }
  }))
  const slowRes = await slowNav.waitUntilDone()
  assert.strictEqual(slowRes.status, 200)
  const nav = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  const cached = await nav.match('/__dsh_app_shell__')
  assert.ok(cached)
  assert.strictEqual(cached.headers.get('etag'), 'W/"latest"', 'the newer retry shell keeps NAV_CACHE')
  const cachedText = await cached.text()
  assert.ok(cachedText.includes('LATEST-B') && !cachedText.includes('SLOW-A'), 'the older shell never overwrites the cached document')
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  await pluginCache.put(ORIGIN + '/plugins/??pkg-latest/client.js&rev=bbbb2222',
    new Response('/*B-part*/', { headers: { 'Content-Type': 'text/javascript' } }))
  sw.fetchCalls.length = 0
  const combo = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/plugins/??pkg-latest/client.js&rev=bbbb2222',
    mode: 'cors'
  }).waitUntilDone()
  assert.strictEqual(await combo.text(), '/*B-part*/', 'activeBoot still resolves the newer manifest')
  assert.deepStrictEqual(sw.fetchCalls, [], 'the newer manifest resolves from PLUGIN_CACHE')
})

test('sw: an interrupted shared plugin response rejects every consumer and never caches a partial 200', async () => {
  const entry = { id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }
  const manifest = {
    rev: 'g-stream-fail',
    entries: [entry],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  let comboCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    if (u === comboUrl) {
      comboCalls += 1
      if (comboCalls === 1) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('/*partial*/'))
            controller.error(new Error('connection-reset'))
          }
        })
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=31536000, immutable',
            ETag: 'W/"broken"'
          }
        })
      }
      return new Response('/*complete*/', {
        status: 200,
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'public, max-age=31536000, immutable',
          ETag: 'W/"ok"'
        }
      })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const req = { method: 'GET', url: comboUrl, mode: 'cors' }
  const first = dispatchFetch(sw, req)
  const second = dispatchFetch(sw, req)
  await assert.rejects(first)
  await assert.rejects(second)
  assert.strictEqual(comboCalls, 1, 'both concurrent consumers shared the failed in-flight request')
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  const runtime = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  assert.equal(await pluginCache.match(comboUrl), undefined)
  assert.equal(await runtime.match(comboUrl), undefined, 'the interrupted response is never cached')
  const ok = await dispatchFetch(sw, req).waitUntilDone()
  assert.strictEqual(ok.status, 200)
  assert.strictEqual(await ok.text(), '/*complete*/')
  assert.strictEqual(ok.headers.get('cache-control'), 'public, max-age=31536000, immutable', 'safe response headers survive buffering')
  assert.strictEqual(ok.headers.get('etag'), 'W/"ok"')
  assert.strictEqual(comboCalls, 2, 'a later retry fetches fresh and succeeds')
})

test('sw: 160/161/256-entry cold batches and incremental failure fallback recover without a 413', async () => {
  async function runScenario(count, mode) {
    const ids = Array.from({ length: count }, (_, i) => 'pkg-' + i)
    const entries = ids.map((id, i) => ({
      id,
      rev: (i + 1).toString(16).padStart(8, '0'),
      url: 'plugins/??' + id + '/client.js&rev=' + (i + 1).toString(16).padStart(8, '0')
    }))
    const comboPath = '/plugins/??' + entries.map((e) => e.id + '/client.js').join(',') + '&rev=abcd1234'
    const comboUrl = ORIGIN + comboPath
    const manifest = {
      rev: 'g-multi-' + count,
      entries,
      batches: [{ phase: 'application', url: comboPath, rev: 'abcd1234', entries: ids }]
    }
    const html = manifestHtml(manifest)
    const parts = Object.fromEntries(ids.map((id) => [id, '/*' + id + '*/']))
    const byId = new Map(entries.map((e) => [e.id, e]))
    let comboGets = 0
    let deltaCalls = 0
    let singleCalls = 0
    const deltaSizes = []
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') {
        return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }
      if (u === ORIGIN + '/lan-gate/plugin-delta') {
        assert.strictEqual(req.method, 'POST')
        const raw = await req.text()
        const requested = JSON.parse(raw)
        deltaCalls += 1
        deltaSizes.push({ count: requested.length, bytes: raw.length })
        if (requested.length > 160 || raw.length > 8192) {
          return new Response('{"ok":false,"reason":"payload-too-large"}', {
            status: 413,
            headers: { 'Content-Type': 'application/json' }
          })
        }
        if (mode === 'delta-fail') {
          return new Response('unavailable', { status: 503, headers: { 'Content-Type': 'text/plain' } })
        }
        if (mode === 'delta-partial-fail' && deltaCalls === 2) {
          return new Response('unavailable', { status: 503, headers: { 'Content-Type': 'text/plain' } })
        }
        return partsResponse(requested, requested.map((e) => parts[e.id]))
      }
      if (u.startsWith(ORIGIN + '/plugins/??')) {
        const rest = u.slice(ORIGIN.length + '/plugins/??'.length)
        const revMatch = /&rev=([0-9a-f]+)$/i.exec(rest)
        const content = revMatch ? rest.slice(0, revMatch.index) : rest
        if (revMatch && revMatch[1].toLowerCase() === 'abcd1234') {
          comboGets += 1
          const pathIds = content.split(',').map((p) => p.replace(/\/client\.js$/, ''))
          if (pathIds.length > 160) {
            return new Response('{"ok":false,"reason":"payload-too-large"}', {
              status: 413,
              headers: { 'Content-Type': 'application/json' }
            })
          }
          const reqEntries = pathIds.map((id) => byId.get(id))
          return partsResponse(reqEntries, reqEntries.map((e) => parts[e.id]))
        }
        singleCalls += 1
        const id = content.replace(/\/client\.js$/, '')
        return new Response(parts[id], { status: 200, headers: { 'Content-Type': 'text/javascript' } })
      }
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    })
    await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
    if (mode === 'delta-fail') {
      for (const entry of entries.slice(0, 200)) {
        await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev,
          new Response(parts[entry.id], { headers: { 'Content-Type': 'text/javascript' } }))
      }
    }
    const res = await dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' }).waitUntilDone()
    assert.strictEqual(res.status, 200, count + ' ' + mode + ' must recover without a 413')
    assert.strictEqual(await res.text(), ids.map((id) => parts[id]).join('\n;\n'), count + ' ' + mode + ' preserves manifest order')
    return { comboGets, deltaCalls, singleCalls, deltaSizes }
  }
  const cold160 = await runScenario(160, 'cold')
  assert.strictEqual(cold160.comboGets, 1)
  assert.strictEqual(cold160.deltaCalls, 0)
  const cold161 = await runScenario(161, 'cold')
  assert.strictEqual(cold161.comboGets, 0, '161 entries avoid the legacy 160 whole-batch cap')
  assert.ok(cold161.deltaCalls >= 2, '161 entries split into legacy-safe delta chunks')
  assert.ok(cold161.deltaSizes.every((s) => s.count <= 160 && s.bytes <= 8192))
  const cold256 = await runScenario(256, 'cold')
  assert.strictEqual(cold256.comboGets, 0)
  assert.ok(cold256.deltaCalls >= 2)
  assert.ok(cold256.deltaSizes.every((s) => s.count <= 160 && s.bytes <= 8192))
  const fallback256 = await runScenario(256, 'delta-fail')
  assert.strictEqual(fallback256.comboGets, 0)
  assert.strictEqual(fallback256.deltaCalls, 1)
  assert.strictEqual(fallback256.singleCalls, 56, 'the failed delta falls back to direct parts for the remaining misses')
  const partial256 = await runScenario(256, 'delta-partial-fail')
  assert.strictEqual(partial256.comboGets, 0, 'the fallback never sends an oversized whole-combo request')
  assert.strictEqual(partial256.deltaCalls, 2)
  assert.strictEqual(partial256.singleCalls, 96, 'only the failed 96-entry chunk is fetched directly')
  assert.ok(partial256.deltaSizes.every((s) => s.count <= 160 && s.bytes <= 8192))
})

test('sw: a cold-start 304 cached launch waits for WS ready before prewarming, with a 10s fallback', async () => {
  const entry = { id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }
  const manifest = {
    rev: 'g-cold-304',
    entries: [entry],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = manifestHtml(manifest)
  async function makeColdSw() {
    const timers = []
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') {
        const inm = req && req.headers && typeof req.headers.get === 'function' ? req.headers.get('if-none-match') : null
        if (inm === 'W/"cold304"') return new Response(null, { status: 304, headers: { ETag: 'W/"cold304"' } })
        return new Response(html, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"cold304"' }
        })
      }
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    }, {
      autoWarmReady: false,
      setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length },
      clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true }
    })
    const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
    await navCache.put('/__dsh_app_shell__', new Response(html, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'X-DSH-SW-Shell': '1',
        'X-DSH-SW-Assets': '',
        ETag: 'W/"cold304"'
      }
    }))
    return { sw, timers }
  }
  const ready = await makeColdSw()
  const navReady = dispatchFetch(ready.sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  const resReady = await navReady
  assert.strictEqual(resReady.status, 200)
  await resReady.text()
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(!ready.sw.fetchCalls.includes(ORIGIN + '/assets/index-HashOne1.js'), '304 cold launch does not prewarm before ready')
  const waitTimer = ready.timers.find((t) => !t.cleared && t.ms === 10000)
  assert.ok(waitTimer, 'the delayed prewarm task registers its 10s fallback timer')
  ready.sw.signalWarmReady()
  await navReady.waitUntilDone()
  assert.ok(ready.sw.fetchCalls.includes(ORIGIN + '/assets/index-HashOne1.js'), 'the ready signal releases the 304 cold-start prewarm')

  const fallback = await makeColdSw()
  const navFallback = dispatchFetch(fallback.sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  const resFallback = await navFallback
  assert.strictEqual(resFallback.status, 200)
  await resFallback.text()
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(!fallback.sw.fetchCalls.includes(ORIGIN + '/assets/index-HashOne1.js'))
  const fb = fallback.timers.find((t) => !t.cleared && t.ms === 10000)
  assert.ok(fb)
  fb.cleared = true
  fb.fn()
  await navFallback.waitUntilDone()
  assert.ok(fallback.sw.fetchCalls.includes(ORIGIN + '/assets/index-HashOne1.js'), 'the 10s fallback releases the warm task')
})

test('sw: LAN or missing relay timing replaces and clears stale hosted path metadata', async () => {
  const htmlOld = '<!doctype html><html><head><script type="module" src="/assets/index-HashOne1.js"></script></head>' +
    '<body><div id="dsh-zen-boot" data-zr-path="hosted" data-zr-edge="tw-1" data-zr-home="sj-1" data-zr-cache="live"></div>' +
    '<div id="root"></div></body></html>'
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) {
        return new Response(htmlOld, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            ETag: 'W/"path-meta"',
            'Server-Timing': 'zr-edge;desc="tw-1", zr-home;desc="sj-1", zr-path;desc="hosted"'
          }
        })
      }
      const inm = req && req.headers && typeof req.headers.get === 'function' ? req.headers.get('if-none-match') : null
      if (inm === 'W/"path-meta"') {
        return new Response(null, {
          status: 304,
          headers: { ETag: 'W/"path-meta"', 'Server-Timing': 'zr-path;desc="lan"' }
        })
      }
      return new Response(htmlOld, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const launch = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await launch.text()
  const bootTag = (text.match(/<div id="dsh-zen-boot"[^>]*>/) || [''])[0]
  assert.match(bootTag, /data-zr-path="lan"/)
  assert.doesNotMatch(bootTag, /data-zr-edge|data-zr-home/, 'LAN timing clears old hosted relay ids')
  assert.match(launch.headers.get('Server-Timing') || '', /zr-path;desc="lan".*zr-cache;desc="cached"/)
  const cached = await (await sw.caches.open('dsh-mobile-pwa-nav-v6')).match('/__dsh_app_shell__')
  assert.ok(cached)
  const cachedTag = ((await cached.text()).match(/<div id="dsh-zen-boot"[^>]*>/) || [''])[0]
  assert.doesNotMatch(cachedTag, /data-zr-edge|data-zr-home/, 'background 304 metadata refresh also clears stale relay attrs')
})

test('offline.html: consecutive auto retries keep backoff and synchronous navigation throws restore the button', () => {
  function runOffline(opts) {
    const nodes = {
      h1: {},
      p: {},
      button: { disabled: false, textContent: '', setAttribute() {} },
      '[data-shadow-card]': {},
      '[data-shadow-device]': {},
      '[data-shadow-seen]': {},
      '[data-shadow-check-wrap]': {},
      '[data-shadow-check-title]': {},
      '[data-shadow-tip="0"]': {},
      '[data-shadow-tip="1"]': {},
      '[data-shadow-poll]': { hidden: false }
    }
    let reloads = 0
    let nextId = 1
    const winTimers = []
    const autoTimers = []
    const store = {}
    const loc = { search: '' }
    if (opts.reloadImpl) loc.reload = opts.reloadImpl
    else if (!opts.replaceImpl) loc.reload = () => { reloads += 1 }
    if (opts.replaceImpl) loc.replace = opts.replaceImpl
    const ctx = vm.createContext({
      navigator: { language: opts.lang || 'zh-CN' },
      location: loc,
      window: {
        __DSH_OFFLINE_REASON__: 'edge_outage',
        setTimeout: (fn, ms) => {
          const id = nextId++
          winTimers.push({ id, fn, ms, cleared: false })
          return id
        },
        clearTimeout: (id) => {
          const timer = winTimers.find((t) => t.id === id)
          if (timer) timer.cleared = true
        }
      },
      document: {
        documentElement: {},
        title: '',
        hidden: false,
        querySelector: (sel) => nodes[sel] || null,
        addEventListener() {}
      },
      URLSearchParams,
      URL,
      Date,
      sessionStorage: {
        getItem: (k) => Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null,
        setItem: (k, v) => { store[k] = String(v) },
        removeItem: (k) => { delete store[k] }
      },
      setTimeout: (fn, ms) => { autoTimers.push({ fn, ms, cleared: false }); return autoTimers.length },
      clearTimeout: (id) => { if (autoTimers[id - 1]) autoTimers[id - 1].cleared = true },
      console
    })
    const scriptMatch = OFFLINE_PAGE.match(/<script>([\s\S]*?)<\/script>/)
    assert.ok(scriptMatch)
    vm.runInContext(scriptMatch[1], ctx)
    return { nodes, winTimers, autoTimers, store, get reloads() { return reloads } }
  }
  const sim = runOffline({})
  assert.strictEqual(sim.store.dsh_offline_retry, '1')
  const firstAuto = sim.autoTimers.find((t) => !t.cleared)
  assert.ok(firstAuto && firstAuto.ms >= 4000 && firstAuto.ms <= 6000)
  firstAuto.cleared = true
  firstAuto.fn()
  assert.strictEqual(sim.reloads, 1)
  assert.strictEqual(sim.nodes.button.disabled, true)
  const reset = sim.winTimers.find((t) => !t.cleared && t.ms === 6000)
  assert.ok(reset)
  reset.cleared = true
  reset.fn()
  assert.strictEqual(sim.nodes.button.disabled, false)
  assert.strictEqual(sim.store.dsh_offline_retry, '2', 'auto retry failures keep incrementing the backoff counter')
  const pendingAuto = sim.autoTimers.filter((t) => !t.cleared)
  assert.strictEqual(pendingAuto.length, 1, 'only one auto retry timer stays scheduled')
  assert.ok(pendingAuto[0].ms >= 8000 && pendingAuto[0].ms <= 12000, 'the next auto retry backs off')

  const thrown = runOffline({
    replaceImpl: () => { throw new Error('synchronous navigation failure') }
  })
  thrown.nodes.button.onclick()
  assert.strictEqual(thrown.nodes.button.disabled, false, 'a synchronous replace throw re-enables retry')
  assert.strictEqual(thrown.nodes.button.textContent, '重试')
  assert.strictEqual(thrown.nodes['[data-shadow-poll]'].hidden, false)
  assert.match(thrown.nodes['[data-shadow-poll]'].textContent, /仍无法连接/)
  assert.ok(thrown.winTimers.every((t) => t.cleared), 'the pending retry timeout is cleared on synchronous throw')
  assert.ok(thrown.autoTimers.some((t) => !t.cleared), 'automatic reconnect reschedules after the throw')
})

test('sw: a late stale retry or handoff 401 cannot clear caches created after re-pairing', async () => {
  for (const path of ['/?__dsh_pwa_retry=1', '/lan-gate/pwa-handoff?t=old&__dsh_pwa_retry=1']) {
    let resolvePending = null
    const pendingFetch = new Promise((resolve) => { resolvePending = resolve })
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u.startsWith(ORIGIN + '/?') || u.startsWith(ORIGIN + '/lan-gate/pwa-handoff')) return pendingFetch
      if (u === ORIGIN + '/') {
        return new Response('unauthorized', { status: 401, headers: { 'Content-Type': 'text/plain' } })
      }
      return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } })
    })
    const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
    await navCache.put('/__dsh_app_shell__', new Response(
      '<!doctype html><html><head></head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>',
      { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-DSH-SW-Shell': '1', 'X-DSH-SW-Assets': '', ETag: 'W/"old-pair"' } }
    ))
    const oldNav = dispatchFetch(sw, { method: 'GET', url: ORIGIN + path, mode: 'navigate' })
    await new Promise((resolve) => setImmediate(resolve))
    let warmDone
    sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { warmDone = p } })
    await warmDone
    assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), 'revalidation 401 performs auth loss')
    const authLostCount = sw.clientMessages.filter((m) => m.type === 'dsh-pwa-auth-lost').length
    const newCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
    await newCache.put('/__dsh_app_shell__', new Response('new-pair-shell', {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-DSH-SW-Shell': '1', 'X-DSH-SW-Assets': '' }
    }))
    resolvePending(new Response('late-server-401', { status: 401, headers: { 'Content-Type': 'text/plain' } }))
    const lateRes = await oldNav
    assert.strictEqual(lateRes.status, 401)
    assert.strictEqual(await lateRes.text(), '', 'the orphaned navigation gets the internal stale response')
    assert.strictEqual(
      sw.clientMessages.filter((m) => m.type === 'dsh-pwa-auth-lost').length,
      authLostCount,
      'late stale 401 does not broadcast a second auth-lost for ' + path
    )
    const kept = await (await sw.caches.open('dsh-mobile-pwa-nav-v6')).match('/__dsh_app_shell__')
    assert.ok(kept, 'the new pairing NAV_CACHE stays for ' + path)
    assert.strictEqual(await kept.text(), 'new-pair-shell')
  }
})

test('sw: a handoff 303 followed by a fast 503 during auth recovery never releases cached scripts', async () => {
  const oldPage = '<!doctype html><html><head><script type="module" src="/assets/index-OldScript1.js"></script></head>' +
    '<body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) return new Response('unauthorized', { status: 401, headers: { 'Content-Type': 'text/plain' } })
      return new Response('down', { status: 503, headers: { 'Content-Type': 'text/plain' } })
    }
    if (u.startsWith(ORIGIN + '/lan-gate/pwa-handoff')) return new Response(null, { status: 303 })
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  await navCache.put('/__dsh_app_shell__', new Response(oldPage, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-DSH-SW-Shell': '1',
      'X-DSH-SW-Assets': '',
      ETag: 'W/"auth-fast-fail"'
    }
  }))
  const res = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/lan-gate/pwa-handoff?t=tok',
    mode: 'navigate'
  }).waitUntilDone()
  const body = await res.text()
  assert.ok(!body.includes('index-OldScript1.js'), 'a fast 503 after handoff recovery never releases old scripts')
  assert.strictEqual((body.match(/<script/gi) || []).length, 1, 'only the retry redirect script remains')
  assert.match(body, /__dsh_pwa_retry=1/)
  assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-revalidation-status' && m.status === 'unreachable'))
  assert.ok(!sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'))
  assert.ok(rootCalls >= 2, 'handoff recovery rechecked the root')
})

test('sw: a changing or timing-less 304 advances the launch generation so older writes cannot overwrite NAV_CACHE', async () => {
  const cachedShell = '<!doctype html><html><head><script type="module" src="/assets/index-HashOne1.js"></script></head>' +
    '<body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  const retryShell = '<!doctype html><html><head><script type="module" src="/assets/index-OldRetry1.js"></script></head>' +
    '<body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  let resolveRetry = null
  let retryStartedResolve = null
  const retryStarted = new Promise((resolve) => { retryStartedResolve = resolve })
  const retryPending = new Promise((resolve) => { resolveRetry = resolve })
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/?__dsh_pwa_retry=1') {
      retryStartedResolve()
      return retryPending
    }
    if (u === ORIGIN + '/') {
      const inm = req && req.headers && typeof req.headers.get === 'function' ? req.headers.get('if-none-match') : null
      if (inm === 'W/"seq304"') return new Response(null, { status: 304, headers: { ETag: 'W/"seq304"' } })
      return new Response(cachedShell, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"seq304"' }
      })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  await navCache.put('/__dsh_app_shell__', new Response(cachedShell, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-DSH-SW-Shell': '1',
      'X-DSH-SW-Assets': '',
      ETag: 'W/"seq304"'
    }
  }))
  const oldRetry = dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/?__dsh_pwa_retry=1',
    mode: 'navigate'
  })
  await retryStarted
  const launch = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  assert.strictEqual(launch.status, 200)
  await launch.text()
  resolveRetry(new Response(retryShell, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"old-retry"' }
  }))
  const retryRes = await oldRetry.waitUntilDone()
  assert.strictEqual(retryRes.status, 200)
  await retryRes.text()
  const kept = await navCache.match('/__dsh_app_shell__')
  assert.ok(kept)
  assert.strictEqual(kept.headers.get('etag'), 'W/"seq304"', 'the timing-less 304 advanced the committed generation')
  assert.ok((await kept.text()).includes('index-HashOne1.js'), 'the older retry launch cannot overwrite the newer 304 shell')
})

test('sw: a failed conflict-recheck commit suppresses entry-changed and shell-updated broadcasts', async () => {
  const entry = { id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }
  const manifest = {
    rev: 'g-conflict-fail',
    entries: [entry],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  let rootCalls = 0
  const options = {}
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      return new Response(manifestHtml(manifest), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"conflict-' + rootCalls + '"' }
      })
    }
    if (u === comboUrl) {
      return new Response('{"ok":false,"reason":"manifest-mismatch"}', {
        status: 409,
        headers: { 'Content-Type': 'application/json' }
      })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, options)
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  sw.clientMessages.length = 0
  options.failNavWrite = true
  const res = await dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(res.status, 409)
  assert.ok(rootCalls >= 2, 'the 409 conflict triggered a shell recheck')
  assert.ok(!sw.clientMessages.some((m) => m.type === 'dsh-pwa-entry-changed'), 'a failed commit must not emit entry-changed')
  assert.ok(!sw.clientMessages.some((m) => m.type === 'dsh-pwa-shell-updated'), 'a failed commit must not emit shell-updated')
})

test('sw: ok-parts keeps safe headers and stream caps abort oversized responses early', async () => {
  const entry = { id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }
  const manifest = {
    rev: 'g-headers',
    entries: [entry],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  const partBody = '/*part-a*/'
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    if (u === comboUrl) {
      return new Response(partBody, {
        status: 200,
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
          'X-DSH-Part-Meta': JSON.stringify([{ id: entry.id, rev: entry.rev }]),
          'X-DSH-Part-Lengths': String(Buffer.byteLength(partBody))
        }
      })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const headersRes = await dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(headersRes.status, 200)
  assert.strictEqual(await headersRes.text(), partBody)
  assert.strictEqual(headersRes.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  assert.strictEqual(headersRes.headers.get('x-content-type-options'), 'nosniff')
  assert.strictEqual(headersRes.headers.get('x-dsh-part-meta'), null)
  assert.strictEqual(headersRes.headers.get('x-dsh-part-lengths'), null)

  // Single-part stream cap: declared length is 4 bytes, stream emits 16 bytes and must be cancelled early.
  const entries = Array.from({ length: 5 }, (_, i) => ({
    id: 'pkg-' + i,
    rev: (i + 1).toString(16).padStart(8, '0'),
    url: 'plugins/??pkg-' + i + '/client.js&rev=' + (i + 1).toString(16).padStart(8, '0')
  }))
  const batchPath = '/plugins/??' + entries.map((e) => e.id + '/client.js').join(',') + '&rev=ca000001'
  const batchUrl = ORIGIN + batchPath
  const multiManifest = {
    rev: 'g-cap',
    entries,
    batches: [{ phase: 'application', url: batchPath, rev: 'ca000001', entries: entries.map((e) => e.id) }]
  }
  let singleCanceled = false
  const swSingle = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      return new Response(manifestHtml(multiManifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    if (u === batchUrl) {
      return new Response('unavailable', { status: 500, headers: { 'Content-Type': 'text/plain' } })
    }
    if (u.includes('pkg-4/client.js')) {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('12345678'))
          controller.enqueue(new TextEncoder().encode('abcdefgh'))
        },
        cancel() { singleCanceled = true }
      })
      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'X-DSH-Part-Meta': JSON.stringify([{ id: entries[4].id, rev: entries[4].rev }]),
          'X-DSH-Part-Lengths': '4'
        }
      })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(swSingle, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const pluginCache = await swSingle.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of entries.slice(0, 4)) {
    await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev,
      new Response('/*' + entry.id + '*/', { headers: { 'Content-Type': 'text/javascript' } }))
  }
  const capped = await dispatchFetch(swSingle, { method: 'GET', url: batchUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(capped.status, 500, 'the oversized single part is rejected and not served as an empty 200')
  await capped.text()
  assert.strictEqual(singleCanceled, true, 'single-part streaming cap cancels the response before reading it all')

  // Delta stream cap: declared lengths total 9 bytes, stream emits 64 bytes and must be cancelled early.
  const deltaEntries = Array.from({ length: 8 }, (_, i) => ({
    id: 'dpkg-' + i,
    rev: (i + 1).toString(16).padStart(8, '0'),
    url: 'plugins/??dpkg-' + i + '/client.js&rev=' + (i + 1).toString(16).padStart(8, '0')
  }))
  const missingDeltaEntries = deltaEntries.slice(5)
  const deltaBatchPath = '/plugins/??' + deltaEntries.map((e) => e.id + '/client.js').join(',') + '&rev=ca000002'
  const deltaUrl = ORIGIN + deltaBatchPath
  const deltaManifest = {
    rev: 'g-delta-cap',
    entries: deltaEntries,
    batches: [{ phase: 'application', url: deltaBatchPath, rev: 'ca000002', entries: deltaEntries.map((e) => e.id) }]
  }
  let deltaCanceled = false
  let deltaSingleCalls = 0
  const swDelta = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      return new Response(manifestHtml(deltaManifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    if (u === ORIGIN + '/lan-gate/plugin-delta') {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(64).fill(65))
          controller.enqueue(new Uint8Array(64).fill(66))
        },
        cancel() { deltaCanceled = true }
      })
      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'X-DSH-Part-Meta': JSON.stringify(missingDeltaEntries.map((e) => ({ id: e.id, rev: e.rev }))),
          'X-DSH-Part-Lengths': '1,1,1'
        }
      })
    }
    if (u.startsWith(ORIGIN + '/plugins/??')) {
      deltaSingleCalls += 1
      const rest = u.slice(ORIGIN.length + '/plugins/??'.length)
      const id = rest.split('/client.js')[0]
      return new Response('/*' + id + '*/', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(swDelta, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const deltaCache = await swDelta.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of deltaEntries.slice(0, 5)) {
    await deltaCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev,
      new Response('/*' + entry.id + '*/', { headers: { 'Content-Type': 'text/javascript' } }))
  }
  const deltaRes = await dispatchFetch(swDelta, { method: 'GET', url: deltaUrl, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(deltaRes.status, 200, 'a capped delta falls back to direct parts and still recovers')
  assert.strictEqual(await deltaRes.text(), deltaEntries.map((e) => '/*' + e.id + '*/').join('\n;\n'))
  assert.strictEqual(deltaCanceled, true, 'delta streaming cap cancels the oversized stream early')
  assert.strictEqual(deltaSingleCalls, 3, 'only the three missing entries are fetched directly')
})

test('sw: full launch version identity (URLs + bootSig + etag) drives shell-updated on validation and retry writes', async () => {
  const makeManifest = (rev) => ({
    rev,
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  })
  const htmlFor = (rev) => manifestHtml(makeManifest(rev))
  let current = { html: htmlFor('g1'), etag: 'W/"E1"' }
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/' || u === ORIGIN + '/?__dsh_pwa_retry=1') {
      return new Response(current.html, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: current.etag }
      })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  sw.clientMessages.length = 0
  current = { html: htmlFor('g2'), etag: 'W/"E1"' }
  let warmDone
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { warmDone = p } })
  await warmDone
  const bootOnly = sw.clientMessages.find((m) => m.type === 'dsh-pwa-shell-updated')
  assert.ok(bootOnly, 'a bootSig-only change with identical asset URLs still broadcasts shell-updated')
  assert.ok(String(bootOnly.bootSig).includes('g2'))
  assert.strictEqual(bootOnly.entry, ORIGIN + '/assets/index-HashOne1.js')
  sw.clientMessages.length = 0
  current = { html: htmlFor('g2'), etag: 'W/"E2"' }
  let warmDone2
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { warmDone2 = p } })
  await warmDone2
  const etagOnly = sw.clientMessages.find((m) => m.type === 'dsh-pwa-shell-updated')
  assert.ok(etagOnly, 'an ETag-only change with identical URLs and bootSig still broadcasts shell-updated')
  assert.strictEqual(etagOnly.etag, 'W/"E2"')
  sw.clientMessages.length = 0
  current = { html: htmlFor('g3'), etag: 'W/"E3"' }
  const retry = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/?__dsh_pwa_retry=1',
    mode: 'navigate'
  }).waitUntilDone()
  assert.strictEqual(retry.status, 200)
  await retry.text()
  const retryMsg = sw.clientMessages.find((m) => m.type === 'dsh-pwa-shell-updated')
  assert.ok(retryMsg, 'a forced retry write also broadcasts shell-updated when the version changes')
  assert.ok(String(retryMsg.bootSig).includes('g3'))
  assert.strictEqual(retryMsg.etag, 'W/"E3"')
})

test('sw: launchId isolates ready and observed assets between launches, and shared validation still registers new-cycle prewarm', async () => {
  const page = (asset) => '<!doctype html><html><head><base href="/"><script type="module" src="' + asset + '"></script></head>' +
    '<body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>'
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) {
        return new Response(page('/assets/index-HashA111.js'), {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"A"' }
        })
      }
      return new Response(page('/assets/index-HashB222.js'), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"B"' }
      })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, { autoWarmReady: false })
  const navA = dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  const htmlA = await (await navA).text()
  const launchA = (htmlA.match(/<meta name="dsh-pwa-launch-id" content="([^"]+)"/) || [])[1]
  assert.ok(launchA, 'launch HTML carries a launchId meta tag')
  const nav = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  for (let i = 0; i < 20 && !(await nav.match('/__dsh_app_shell__')); i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  const navB = dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  const htmlB = await (await navB).text()
  const launchB = (htmlB.match(/<meta name="dsh-pwa-launch-id" content="([^"]+)"/) || [])[1]
  assert.ok(launchB && launchB !== launchA, 'each launch gets a distinct launchId')
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
  sw.fetchCalls.length = 0
  sw.listeners.message({ data: { type: 'dsh-pwa-shell-ready', launchId: launchA, assets: [] }, waitUntil: () => {} })
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(!sw.fetchCalls.includes(ORIGIN + '/assets/index-HashB222.js'), 'old launch ready never releases the new launch prewarm')
  sw.listeners.message({ data: { type: 'dsh-pwa-shell-ready', launchId: launchB, assets: [] }, waitUntil: () => {} })
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(sw.fetchCalls.includes(ORIGIN + '/assets/index-HashB222.js'), 'the new launch prewarm waits for its own launchId ready')
  await navA.waitUntilDone()
  await navB.waitUntilDone()

  const sharedHtml = page('/assets/index-Shared11.js')
  let sharedRootCalls = 0
  let resolveShared = null
  const sharedPending = new Promise((resolve) => { resolveShared = resolve })
  const sharedSw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      sharedRootCalls += 1
      return sharedPending
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, { autoWarmReady: false })
  const sharedCache = await sharedSw.caches.open('dsh-mobile-pwa-nav-v6')
  await sharedCache.put('/__dsh_app_shell__', new Response(sharedHtml, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-DSH-SW-Shell': '1',
      'X-DSH-SW-Assets': '',
      ETag: 'W/"shared"'
    }
  }))
  const sharedA = dispatchFetch(sharedSw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  await new Promise((resolve) => setImmediate(resolve))
  const sharedB = dispatchFetch(sharedSw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.strictEqual(sharedRootCalls, 1, 'both cached launches share one in-flight root validation')
  resolveShared(new Response(sharedHtml, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"shared-2"' }
  }))
  const [resA, resB] = await Promise.all([sharedA, sharedB])
  const launchIdA = ((await resA.text()).match(/<meta name="dsh-pwa-launch-id" content="([^"]+)"/) || [])[1]
  const launchIdB = ((await resB.text()).match(/<meta name="dsh-pwa-launch-id" content="([^"]+)"/) || [])[1]
  assert.ok(launchIdA && launchIdB && launchIdA !== launchIdB)
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
  sharedSw.fetchCalls.length = 0
  sharedSw.listeners.message({ data: { type: 'dsh-pwa-shell-ready', launchId: launchIdB, assets: [] }, waitUntil: () => {} })
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(sharedSw.fetchCalls.includes(ORIGIN + '/assets/index-Shared11.js'), 'the shared-validation new cycle still registers its own gated prewarm')
  sharedSw.listeners.message({ data: { type: 'dsh-pwa-shell-ready', launchId: launchIdA, assets: [] }, waitUntil: () => {} })
  await sharedA.waitUntilDone()
  await sharedB.waitUntilDone()
})

test('sw: a 304 without Server-Timing clears old relay path metadata in delivery, cache and launch-meta', async () => {
  const oldHtml = '<!doctype html><html><head><script type="module" src="/assets/index-HashOne1.js"></script></head>' +
    '<body><div id="dsh-zen-boot" data-zr-path="hosted" data-zr-edge="tw-1" data-zr-home="sj-1" data-zr-cache="live" data-zr-timing="zr-edge;desc=&quot;tw-1&quot;, zr-path;desc=&quot;hosted&quot;"></div>' +
    '<div id="root"></div></body></html>'
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) {
        return new Response(oldHtml, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            ETag: 'W/"notiming"',
            'Server-Timing': 'zr-edge;desc="tw-1", zr-path;desc="hosted"'
          }
        })
      }
      const inm = req && req.headers && typeof req.headers.get === 'function' ? req.headers.get('if-none-match') : null
      if (inm === 'W/"notiming"') return new Response(null, { status: 304, headers: { ETag: 'W/"notiming"' } })
      return new Response(oldHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const launch = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const text = await launch.text()
  const bootTag = (text.match(/<div id="dsh-zen-boot"[^>]*>/) || [''])[0]
  assert.doesNotMatch(bootTag, /data-zr-path|data-zr-edge|data-zr-home|data-zr-timing/, 'delivery clears every old path field')
  assert.match(bootTag, /data-zr-cache="cached"/)
  const cached = await (await sw.caches.open('dsh-mobile-pwa-nav-v6')).match('/__dsh_app_shell__')
  assert.ok(cached)
  const cachedTag = ((await cached.text()).match(/<div id="dsh-zen-boot"[^>]*>/) || [''])[0]
  assert.doesNotMatch(cachedTag, /data-zr-path|data-zr-edge|data-zr-home|data-zr-timing/, 'persistent cached HTML clears every old path field')
  assert.strictEqual(cached.headers.get('server-timing'), null, 'the cached response drops the old Server-Timing header')
  const meta = sw.clientMessages.find((m) => m.type === 'dsh-pwa-launch-meta')
  assert.ok(meta)
  assert.strictEqual(meta.serverTiming, '')
  assert.strictEqual(meta.path, '')
  assert.strictEqual(meta.edge, '')
  assert.strictEqual(meta.home, '')
})

test('offline.html: hosted auto-redirect failures inherit persistent 5/10/20/30s backoff and manual retry clears it', async () => {
  const scriptMatch = OFFLINE_PAGE.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(scriptMatch)
  function buildPage(store) {
    const nodes = {
      h1: {}, p: {},
      button: { disabled: false, textContent: '', setAttribute() {} },
      '[data-shadow-card]': {}, '[data-shadow-device]': {}, '[data-shadow-seen]': {},
      '[data-shadow-check-wrap]': {}, '[data-shadow-check-title]': {},
      '[data-shadow-tip="0"]': {}, '[data-shadow-tip="1"]': {}, '[data-shadow-poll]': {}
    }
    let nextId = 1
    const autoTimers = []
    const winTimers = []
    const ctx = vm.createContext({
      navigator: { language: 'zh-CN' },
      location: { search: '', reload: () => { throw new Error('blocked') } },
      window: {
        __DSH_OFFLINE_REASON__: 'desktop_offline',
        __DSH_OFFLINE_META__: { statusUrl: 'https://status.example.test/status?routeId=x' },
        setTimeout: (fn, ms) => {
          const id = nextId++
          winTimers.push({ id, fn, ms, cleared: false })
          return id
        },
        clearTimeout: (id) => {
          const timer = winTimers.find((t) => t.id === id)
          if (timer) timer.cleared = true
        }
      },
      document: {
        documentElement: { lang: '' },
        title: '',
        hidden: false,
        querySelector: (sel) => nodes[sel] || null,
        addEventListener() {}
      },
      URLSearchParams, URL, Date,
      fetch: async () => new Response(JSON.stringify({ ok: true, data: { state: 'ready' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      }),
      sessionStorage: {
        getItem: (k) => Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null,
        setItem: (k, v) => { store[k] = String(v) },
        removeItem: (k) => { delete store[k] }
      },
      setTimeout: (fn, ms) => {
        const id = autoTimers.length + 1
        autoTimers.push({ id, fn, ms, cleared: false })
        return id
      },
      clearTimeout: (id) => {
        const timer = autoTimers.find((t) => t.id === id)
        if (timer) timer.cleared = true
      },
      console
    })
    vm.runInContext(scriptMatch[1], ctx)
    return { nodes, autoTimers, winTimers }
  }
  const store = {}
  const page = buildPage(store)
  const delays = []
  for (let i = 0; i < 4; i += 1) {
    const pending = page.autoTimers.filter((t) => !t.cleared)
    assert.strictEqual(pending.length, 1, 'one hosted status poll timer stays pending')
    delays.push(pending[0].ms)
    pending[0].cleared = true
    pending[0].fn()
    for (let j = 0; j < 12; j += 1) await new Promise((resolve) => setImmediate(resolve))
  }
  const ranges = [[4000, 6000], [8000, 12000], [16000, 24000], [24000, 36000]]
  delays.forEach((ms, i) => {
    assert.ok(ms >= ranges[i][0] && ms <= ranges[i][1], `failed hosted redirect ${i + 1} backs off (got ${ms}ms)`)
  })
  assert.strictEqual(store.dsh_offline_retry, '3', 'consecutive failures hit the 30s cap without resetting')
  assert.strictEqual(page.nodes.button.disabled, false, 'sync reload errors restore the button')
  const pendingBeforeManual = page.autoTimers.filter((t) => !t.cleared)
  for (const t of pendingBeforeManual) t.cleared = true
  page.nodes.button.onclick()
  assert.ok(!Object.prototype.hasOwnProperty.call(store, 'dsh_offline_retry'), 'explicit manual retry clears the persistent backoff')
  const inheritedStore = { dsh_offline_retry: '1' }
  const inherited = buildPage(inheritedStore)
  const inheritedPending = inherited.autoTimers.filter((t) => !t.cleared)
  assert.strictEqual(inheritedPending.length, 1)
  assert.ok(inheritedPending[0].ms >= 8000 && inheritedPending[0].ms <= 12000, 'a reloaded offline page inherits the persisted backoff step')
})

test('sw: first-visit ready/warm messages without launchId recover the real clientId and populate NAV_CACHE', async () => {
  const manifest = {
    rev: 'g-first-visit',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = manifestHtml(manifest)
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      return new Response(html, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"first-visit"' }
      })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, { autoWarmReady: false })
  sw.listeners.message({
    data: { type: 'dsh-pwa-shell-ready', assets: [] },
    source: { id: 'client-first' },
    waitUntil: () => {}
  })
  assert.strictEqual(rootCalls, 0)
  sw.listeners.message({
    data: { type: 'dsh-warm-shell', entry: ORIGIN + '/assets/index-HashOne1.js', bootSig: '' },
    source: { id: 'client-other' },
    waitUntil: () => {}
  })
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.strictEqual(rootCalls, 0, 'a different clientId cannot bind to the first-visit ready state')
  let warmDone
  sw.listeners.message({
    data: { type: 'dsh-warm-shell', entry: ORIGIN + '/assets/index-HashOne1.js', bootSig: '' },
    source: { id: 'client-first' },
    waitUntil: (p) => { warmDone = p }
  })
  await warmDone
  assert.ok(rootCalls >= 1, 'the matching clientId recovers the implicit launch state and revalidates the root')
  const cached = await (await sw.caches.open('dsh-mobile-pwa-nav-v6')).match('/__dsh_app_shell__')
  assert.ok(cached, 'first-visit warm-shell writes the verified shell to NAV_CACHE')
  assert.strictEqual(cached.headers.get('etag'), 'W/"first-visit"')
})

test('sw: launchIds carry a per-worker random prefix and never collide across a SW restart', async () => {
  const manifest = {
    rev: 'g-restart',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = manifestHtml(manifest)
  const makeWorker = () => loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"restart"' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, { autoWarmReady: false })
  const swOne = makeWorker()
  const one = await dispatchFetch(swOne, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  const oneId = ((await one.text()).match(/<meta name="dsh-pwa-launch-id" content="([^"]+)"/) || [])[1]
  const swTwo = makeWorker()
  const two = await dispatchFetch(swTwo, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  const twoId = ((await two.text()).match(/<meta name="dsh-pwa-launch-id" content="([^"]+)"/) || [])[1]
  assert.ok(oneId && twoId)
  assert.notStrictEqual(oneId, twoId, 'a restarted SW instance never reuses a previous launchId')
  assert.ok(oneId.indexOf('-') > 0 && twoId.indexOf('-') > 0, 'launchId includes the per-instance prefix')
  assert.ok(oneId.split('-').slice(0, -1).join('-') !== twoId.split('-').slice(0, -1).join('-'))
})

test('sw: page A conflict recheck waits for A ready and is not released by newer page B ready', async () => {
  const entry = { id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }
  const manifest = {
    rev: 'g-conflict-bind',
    entries: [entry],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = manifestHtml(manifest)
  const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      const inm = req && req.headers && typeof req.headers.get === 'function' ? req.headers.get('if-none-match') : null
      if (inm === 'W/"conf-a"') return new Response(null, { status: 304, headers: { ETag: 'W/"conf-a"' } })
      return new Response(html, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"conf-b-' + rootCalls + '"' }
      })
    }
    if (u === comboUrl) return new Response('conflict', { status: 409, headers: { 'Content-Type': 'application/json' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, { autoWarmReady: false })
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  await navCache.put('/__dsh_app_shell__', new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-DSH-SW-Shell': '1',
      'X-DSH-SW-Assets': '',
      ETag: 'W/"conf-a"'
    }
  }))
  const launchA = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'client-a' })
  const textA = await (await launchA).text()
  const idA = (textA.match(/<meta name="dsh-pwa-launch-id" content="([^"]+)"/) || [])[1]
  const launchB = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'client-b' })
  const textB = await (await launchB).text()
  const idB = (textB.match(/<meta name="dsh-pwa-launch-id" content="([^"]+)"/) || [])[1]
  assert.ok(idA && idB && idA !== idB)
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
  const combo = dispatchFetchEvent(sw, { method: 'GET', url: comboUrl, mode: 'cors' }, { clientId: 'client-a' })
  const comboRes = await combo
  assert.strictEqual(comboRes.status, 409)
  await comboRes.text()
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(rootCalls >= 3, 'the conflict recheck fetched a fresh shell')
  sw.listeners.message({
    data: { type: 'dsh-pwa-shell-ready', assets: [] },
    source: { id: 'client-b' },
    waitUntil: () => {}
  })
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(!sw.clientMessages.some((m) => m.type === 'dsh-pwa-entry-changed'),
    'page B ready must not release page A conflict recheck')
  sw.listeners.message({
    data: { type: 'dsh-pwa-shell-ready', assets: [] },
    source: { id: 'client-a' },
    waitUntil: () => {}
  })
  await combo.waitUntilDone()
  assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-entry-changed'),
    'page A ready releases page A conflict recheck')
  await launchA.waitUntilDone()
  await launchB.waitUntilDone()
})

test('sw: a conflict recheck superseded by a forced retry while prewarming keeps C and suppresses B entry-changed', async () => {
  const manifestA = {
    rev: 'g-retry-a',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const manifestB = Object.assign({}, manifestA, { rev: 'g-retry-b' })
  const manifestC = Object.assign({}, manifestA, { rev: 'g-retry-c' })
  const htmlA = manifestHtml(manifestA)
  const htmlB = manifestHtml(manifestB)
  const htmlC = manifestHtml(manifestC)
  const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/?__dsh_pwa_retry=1') {
      return new Response(htmlC, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"retry-c"' }
      })
    }
    if (u === ORIGIN + '/') {
      rootCalls += 1
      const inm = req && req.headers && typeof req.headers.get === 'function' ? req.headers.get('if-none-match') : null
      if (inm === 'W/"retry-a"') return new Response(null, { status: 304, headers: { ETag: 'W/"retry-a"' } })
      return new Response(htmlB, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"retry-b"' }
      })
    }
    if (u === comboUrl) return new Response('conflict', { status: 409, headers: { 'Content-Type': 'application/json' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, { autoWarmReady: false })
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  await navCache.put('/__dsh_app_shell__', new Response(htmlA, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-DSH-SW-Shell': '1',
      'X-DSH-SW-Assets': '',
      ETag: 'W/"retry-a"'
    }
  }))
  const launchA = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'client-a' })
  const textA = await (await launchA).text()
  const idA = (textA.match(/<meta name="dsh-pwa-launch-id" content="([^"]+)"/) || [])[1]
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
  const combo = dispatchFetchEvent(sw, { method: 'GET', url: comboUrl, mode: 'cors' }, { clientId: 'client-a' })
  const comboRes = await combo
  assert.strictEqual(comboRes.status, 409)
  await comboRes.text()
  for (let i = 0; i < 20; i += 1) {
    const cachedB = await navCache.match('/__dsh_app_shell__')
    if (cachedB && cachedB.headers.get('etag') === 'W/"retry-b"') break
    await new Promise((resolve) => setImmediate(resolve))
  }
  const committedB = await navCache.match('/__dsh_app_shell__')
  assert.strictEqual(committedB.headers.get('etag'), 'W/"retry-b"', 'conflict recheck B committed while prewarm waits for A')
  const retry = dispatchFetchEvent(sw, {
    method: 'GET',
    url: ORIGIN + '/?__dsh_pwa_retry=1',
    mode: 'navigate'
  }, { clientId: 'client-c' })
  const retryRes = await retry
  const retryText = await retryRes.text()
  const idC = (retryText.match(/<meta name="dsh-pwa-launch-id" content="([^"]+)"/) || [])[1]
  assert.ok(idC)
  sw.listeners.message({
    data: { type: 'dsh-pwa-shell-ready', assets: [] },
    source: { id: 'client-c' },
    waitUntil: () => {}
  })
  await retry.waitUntilDone()
  const committedC = await navCache.match('/__dsh_app_shell__')
  assert.strictEqual(committedC.headers.get('etag'), 'W/"retry-c"', 'forced retry C overwrote B')
  sw.listeners.message({
    data: { type: 'dsh-pwa-shell-ready', assets: [] },
    source: { id: 'client-a' },
    waitUntil: () => {}
  })
  await combo.waitUntilDone()
  const finalCached = await navCache.match('/__dsh_app_shell__')
  assert.strictEqual(finalCached.headers.get('etag'), 'W/"retry-c"', 'releasing stale B prewarm keeps C in NAV_CACHE')
  assert.ok((await finalCached.text()).includes('g-retry-c'))
  assert.ok(!sw.clientMessages.some((m) => m.type === 'dsh-pwa-entry-changed'),
    'superseded B never broadcasts entry-changed')
})

test('sw: plugin batch byte budget is shared across cached hits, delta chunks and direct fallback, and concat guards allocation', async () => {
  function fakeCachedPart(buffer) {
    const headers = {
      get: (name) => String(name).toLowerCase() === 'content-type' ? 'text/javascript; charset=utf-8' : null
    }
    return { ok: true, status: 200, headers, body: null, async arrayBuffer() { return buffer } }
  }
  const huge = new ArrayBuffer(16 * 1024 * 1024)
  const entries4 = Array.from({ length: 4 }, (_, i) => ({
    id: 'pkg-' + i,
    rev: (i + 1).toString(16).padStart(8, '0'),
    url: 'plugins/??pkg-' + i + '/client.js&rev=' + (i + 1).toString(16).padStart(8, '0')
  }))
  const batch4Path = '/plugins/??' + entries4.map((e) => e.id + '/client.js').join(',') + '&rev=abc00001'
  const batch4Url = ORIGIN + batch4Path
  const manifest4 = {
    rev: 'g-budget-direct',
    entries: entries4,
    batches: [{ phase: 'application', url: batch4Path, rev: 'abc00001', entries: entries4.map((e) => e.id) }]
  }
  const swDirect = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      return new Response(manifestHtml(manifest4), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    return new Response('/*tiny*/', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(swDirect, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const pluginCache = await swDirect.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of entries4.slice(0, 3)) {
    await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev, fakeCachedPart(huge))
  }
  const directRes = await dispatchFetch(swDirect, { method: 'GET', url: batch4Url, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(directRes.status, 502, 'cached hits at the 48 MiB budget reject a direct missing part')
  await directRes.text()

  // Three cached 16 MiB parts have no misses; the final concat guard still rejects 48 MiB + separators.
  const entries3 = entries4.slice(0, 3)
  const batch3Path = '/plugins/??' + entries3.map((e) => e.id + '/client.js').join(',') + '&rev=abc00002'
  const manifest3 = {
    rev: 'g-budget-concat',
    entries: entries3,
    batches: [{ phase: 'application', url: batch3Path, rev: 'abc00002', entries: entries3.map((e) => e.id) }]
  }
  const swConcat = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      return new Response(manifestHtml(manifest3), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(swConcat, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const concatCache = await swConcat.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of entries3) {
    await concatCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev, fakeCachedPart(huge))
  }
  const concatRes = await dispatchFetch(swConcat, { method: 'GET', url: ORIGIN + batch3Path, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(concatRes.status, 502, 'concat guard rejects a final buffer over the 48 MiB limit before allocation')
  await concatRes.text()

  // Five cached 9 MiB parts + a successful delta chunk share the same batch budget (45 + 2 + 2 MiB > 48 MiB).
  const medium = new ArrayBuffer(9 * 1024 * 1024)
  const entries8 = Array.from({ length: 8 }, (_, i) => ({
    id: 'batch-' + i,
    rev: (i + 1).toString(16).padStart(8, '0'),
    url: 'plugins/??batch-' + i + '/client.js&rev=' + (i + 1).toString(16).padStart(8, '0')
  }))
  const batch8Path = '/plugins/??' + entries8.map((e) => e.id + '/client.js').join(',') + '&rev=abc00003'
  const batch8Url = ORIGIN + batch8Path
  const manifest8 = {
    rev: 'g-budget-delta',
    entries: entries8,
    batches: [{ phase: 'application', url: batch8Path, rev: 'abc00003', entries: entries8.map((e) => e.id) }]
  }
  const missing3 = entries8.slice(5)
  const partLen = 2 * 1024 * 1024
  const deltaBody = new Uint8Array(partLen * 3 + 6)
  deltaBody[partLen] = 10
  deltaBody[partLen + 1] = 59
  deltaBody[partLen + 2] = 10
  deltaBody[partLen * 2 + 3] = 10
  deltaBody[partLen * 2 + 4] = 59
  deltaBody[partLen * 2 + 5] = 10
  let deltaCalls = 0
  let comboGets = 0
  const swDelta = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      return new Response(manifestHtml(manifest8), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    if (u === ORIGIN + '/lan-gate/plugin-delta') {
      deltaCalls += 1
      return new Response(deltaBody, {
        status: 200,
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'X-DSH-Part-Meta': JSON.stringify(missing3.map((e) => ({ id: e.id, rev: e.rev }))),
          'X-DSH-Part-Lengths': [partLen, partLen, partLen].join(',')
        }
      })
    }
    if (u === batch8Url) {
      comboGets += 1
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(swDelta, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const deltaCache = await swDelta.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of entries8.slice(0, 5)) {
    await deltaCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev, fakeCachedPart(medium))
  }
  const deltaRes = await dispatchFetch(swDelta, { method: 'GET', url: batch8Url, mode: 'cors' }).waitUntilDone()
  assert.strictEqual(deltaRes.status, 502, 'cached hits plus a successful delta chunk over budget fail')
  await deltaRes.text()
  assert.strictEqual(deltaCalls, 1)
  assert.strictEqual(comboGets, 0, 'no oversized whole-combo fallback is issued')
})

test('sw: network and cached deliveries inject full launch version identity and style-only changes broadcast without ETag', async () => {
  const manifest = {
    rev: 'g-style-identity',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let styleUrl = '/assets/style-Abc12345.css'
  const page = () => manifestHtml(manifest, '<link rel="stylesheet" href="' + styleUrl + '">')
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      return new Response(page(), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      })
    }
    if (u.endsWith('.css')) {
      return new Response('body{}', { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  const first = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const firstHtml = await first.text()
  assert.match(firstHtml, /<div id="dsh-zen-boot"[^>]*data-zr-assets="[^"]*style-Abc12345\.css/)
  assert.match(firstHtml, /<div id="dsh-zen-boot"[^>]*data-zr-boot-sig="[^"]*g-style-identity/)
  assert.doesNotMatch(firstHtml, /data-zr-etag=/)
  assert.ok(String(first.headers.get('x-dsh-sw-assets') || '').includes('style-Abc12345.css'))
  sw.clientMessages.length = 0
  styleUrl = '/assets/style-Zzz98765.css'
  let warmDone
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { warmDone = p } })
  await warmDone
  const updated = sw.clientMessages.find((m) => m.type === 'dsh-pwa-shell-updated')
  assert.ok(updated, 'a style URL change without ETag broadcasts shell-updated')
  assert.strictEqual(updated.etag, '')
  assert.ok(String(updated.assets).includes('style-Zzz98765.css'))
  assert.ok(String(updated.entry).includes('index-HashOne1.js'))
  const second = await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const secondHtml = await second.text()
  assert.match(secondHtml, /<div id="dsh-zen-boot"[^>]*data-zr-assets="[^"]*style-Zzz98765\.css/)
  assert.match(secondHtml, /<div id="dsh-zen-boot"[^>]*data-zr-boot-sig="[^"]*g-style-identity/)
  assert.doesNotMatch(secondHtml, /data-zr-etag=/)
})

test('sw: delayed clients.matchAll never delivers entry-changed after a newer retry commit', async () => {
  const manifest = {
    rev: 'g-matchall-a',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = manifestHtml(manifest)
  const htmlC = manifestHtml(Object.assign({}, manifest, { rev: 'g-matchall-c' }))
  const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  let deferBroadcasts = false
  let deferStarted = false
  let releaseDeferred
  const deferred = new Promise((resolve) => { releaseDeferred = resolve })
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  const delivered = []
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/?__dsh_pwa_retry=1') {
      return new Response(htmlC, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"matchall-c"' } })
    }
    if (u === ORIGIN + '/') {
      const inm = req && req.headers && typeof req.headers.get === 'function' ? req.headers.get('if-none-match') : null
      if (inm === 'W/"matchall-a"') return new Response(null, { status: 304, headers: { ETag: 'W/"matchall-a"' } })
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"matchall-a"' } })
    }
    if (u === comboUrl) return new Response('conflict', { status: 409, headers: { 'Content-Type': 'application/json' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, {
    matchAllHook: async () => {
      if (deferBroadcasts && !deferStarted) {
        deferStarted = true
        startedResolve()
        await deferred
      }
      return [{ postMessage: (m) => delivered.push(m) }]
    }
  })
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  await navCache.put('/__dsh_app_shell__', new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-DSH-SW-Shell': '1',
      'X-DSH-SW-Assets': '',
      ETag: 'W/"matchall-a"'
    }
  }))
  const launchA = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'client-a' })
  await launchA.waitUntilDone()
  delivered.length = 0
  deferBroadcasts = true
  const combo = dispatchFetchEvent(sw, { method: 'GET', url: comboUrl, mode: 'cors' }, { clientId: 'client-a' })
  const comboRes = await combo
  assert.strictEqual(comboRes.status, 409)
  await comboRes.text()
  await started
  const retry = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/?__dsh_pwa_retry=1',
    mode: 'navigate'
  }).waitUntilDone()
  assert.strictEqual(retry.status, 200)
  await retry.text()
  releaseDeferred()
  await combo.waitUntilDone()
  assert.ok(!delivered.some((m) => m.type === 'dsh-pwa-entry-changed'),
    'delayed matchAll drops the stale entry-changed after newer commit C')
  const cached = await navCache.match('/__dsh_app_shell__')
  assert.strictEqual(cached.headers.get('etag'), 'W/"matchall-c"')
})

test('sw: delayed clients.matchAll never delivers shell-updated after auth loss', async () => {
  const manifest = {
    rev: 'g-matchall-v1',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const htmlV1 = manifestHtml(manifest)
  const htmlV2 = manifestHtml(Object.assign({}, manifest, { rev: 'g-matchall-v2' }))
  let deferBroadcasts = false
  let deferStarted = false
  let releaseDeferred
  const deferred = new Promise((resolve) => { releaseDeferred = resolve })
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  const delivered = []
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/?__dsh_pwa_retry=1') {
      return new Response('unauthorized', { status: 401, headers: { 'Content-Type': 'text/plain' } })
    }
    if (u === ORIGIN + '/') {
      rootCalls += 1
      const html = rootCalls === 1 ? htmlV1 : htmlV2
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, {
    matchAllHook: async () => {
      if (deferBroadcasts && !deferStarted) {
        deferStarted = true
        startedResolve()
        await deferred
      }
      return [{ postMessage: (m) => delivered.push(m) }]
    }
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  delivered.length = 0
  deferBroadcasts = true
  let warmDone
  sw.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { warmDone = p } })
  await started
  const retry = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/?__dsh_pwa_retry=1',
    mode: 'navigate'
  })
  assert.strictEqual(retry.status, 401)
  await retry.text()
  assert.ok(delivered.some((m) => m.type === 'dsh-pwa-auth-lost'), 'auth loss notification is delivered')
  releaseDeferred()
  await warmDone
  assert.ok(!delivered.some((m) => m.type === 'dsh-pwa-shell-updated'),
    'delayed matchAll drops shell-updated after auth loss advanced the epoch')
})

test('sw: an unsourced conflict recheck uses an isolated anonymous context, not page B ready or observed assets', async () => {
  const manifest = {
    rev: 'g-anon-conflict',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = manifestHtml(manifest)
  const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  const bUnique = '/assets/b-unique-Abcd1234.js'
  const timers = []
  const fakeSetTimeout = (fn, ms) => {
    const id = timers.length + 1
    timers.push({ id, fn, ms, cleared: false })
    return id
  }
  const fakeClearTimeout = (id) => {
    const timer = timers.find((t) => t.id === id)
    if (timer) timer.cleared = true
  }
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      const inm = req && req.headers && typeof req.headers.get === 'function' ? req.headers.get('if-none-match') : null
      if (inm === 'W/"anon-a"') return new Response(null, { status: 304, headers: { ETag: 'W/"anon-a"' } })
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"anon-b"' } })
    }
    if (u === comboUrl) return new Response('conflict', { status: 409, headers: { 'Content-Type': 'application/json' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, { autoWarmReady: false, setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout })
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  await navCache.put('/__dsh_app_shell__', new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-DSH-SW-Shell': '1',
      'X-DSH-SW-Assets': '',
      ETag: 'W/"anon-a"'
    }
  }))
  const launchB = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'client-b' })
  const bText = await (await launchB).text()
  const idB = (bText.match(/<meta name="dsh-pwa-launch-id" content="([^"]+)"/) || [])[1]
  assert.ok(idB)
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
  sw.listeners.message({
    data: { type: 'dsh-pwa-shell-ready', assets: [] },
    source: { id: 'client-b' },
    waitUntil: () => {}
  })
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
  await launchB.waitUntilDone()
  sw.listeners.message({
    data: { type: 'dsh-pwa-shell-ready', assets: [ORIGIN + bUnique] },
    source: { id: 'client-b' },
    waitUntil: () => {}
  })
  sw.fetchCalls.length = 0
  sw.clientMessages.length = 0
  const combo = dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' })
  const comboRes = await combo
  assert.strictEqual(comboRes.status, 409)
  await comboRes.text()
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve))
  const anonymousTimer = timers.find((t) => !t.cleared && t.ms === 10000)
  assert.ok(anonymousTimer, 'the unsourced recheck waits on an isolated anonymous fallback, not page B')
  sw.listeners.message({
    data: { type: 'dsh-pwa-shell-ready', assets: [] },
    source: { id: 'client-b' },
    waitUntil: () => {}
  })
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(!sw.clientMessages.some((m) => m.type === 'dsh-pwa-entry-changed'),
    'page B ready does not release the anonymous conflict recheck')
  assert.ok(!sw.fetchCalls.includes(ORIGIN + bUnique),
    'the anonymous recheck never prewarms page B observed assets')
  anonymousTimer.fn()
  await combo.waitUntilDone()
  assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-entry-changed'),
    'the anonymous fallback releases its own recheck')
  assert.ok(!sw.fetchCalls.includes(ORIGIN + bUnique),
    'releasing the anonymous recheck still does not touch page B observed assets')
})

test('sw: delayed unreachable broadcasts are dropped after newer C commits and broadcasts reachable', async () => {
  for (const failureMode of ['http-503', 'network-error']) {
    const manifest = {
      rev: 'g-r5-a',
      entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
      batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
    }
    const htmlA = manifestHtml(manifest)
    const htmlC = manifestHtml(Object.assign({}, manifest, { rev: 'g-r5-c' }))
    const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
    let phase = 'initial'
    let defer = false
    let deferStarted = false
    let releaseDeferred
    const deferred = new Promise((resolve) => { releaseDeferred = resolve })
    let startedResolve
    const started = new Promise((resolve) => { startedResolve = resolve })
    const delivered = []
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') {
        if (phase === 'initial') {
          return new Response(htmlA, {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"r5-a"' }
          })
        }
        if (phase === 'old') {
          if (failureMode === 'http-503') {
            return new Response('down', { status: 503, headers: { 'Content-Type': 'text/plain' } })
          }
          throw new Error('network down')
        }
        return new Response(htmlC, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"r5-c"' }
        })
      }
      if (u === comboUrl) return new Response('conflict', { status: 409, headers: { 'Content-Type': 'application/json' } })
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    }, {
      matchAllHook: async () => {
        if (defer && !deferStarted) {
          deferStarted = true
          startedResolve()
          await deferred
        }
        return [{ postMessage: (m) => delivered.push(m) }]
      }
    })
    const launchA = dispatchFetchEvent(sw, {
      method: 'GET',
      url: ORIGIN + '/',
      mode: 'navigate'
    }, { clientId: 'client-r5-a' })
    await launchA.waitUntilDone()
    phase = 'old'
    defer = true
    delivered.length = 0
    const combo = dispatchFetchEvent(sw, {
      method: 'GET',
      url: comboUrl,
      mode: 'cors'
    }, { clientId: 'client-r5-a' })
    const comboRes = await combo
    assert.strictEqual(comboRes.status, 409)
    await comboRes.text()
    await started
    phase = 'new'
    const launchC = dispatchFetchEvent(sw, {
      method: 'GET',
      url: ORIGIN + '/',
      mode: 'navigate'
    }, { clientId: 'client-r5-c' })
    const launchCRes = await launchC
    assert.strictEqual(launchCRes.status, 200)
    await launchCRes.text()
    await launchC.waitUntilDone()
    assert.ok(delivered.some((m) => m.type === 'dsh-pwa-revalidation-status' && m.status === 'reachable'),
      failureMode + ': newer C clears the outage and broadcasts reachable')
    releaseDeferred()
    await combo.waitUntilDone()
    assert.ok(!delivered.some((m) => m.type === 'dsh-pwa-revalidation-status' && m.status === 'unreachable'),
      failureMode + ': delayed old unreachable broadcast is dropped')
    const cached = await (await sw.caches.open('dsh-mobile-pwa-nav-v6')).match('/__dsh_app_shell__')
    assert.strictEqual(cached.headers.get('etag'), 'W/"r5-c"')
  }
})

test('sw: content-hash cache reuses unchanged plugins and package chunks across DSH restarts with zero re-downloads and constant cache size', async () => {
  const hashA1 = 'aaaaaaaaaaaaaaaa'
  const hashA2 = 'caaaaaaaaaaaaaaa'
  const hashB = 'dddddddddddddddd'
  const hashReact = 'bbbbbbbbbbbbbbbb'
  const manifestFor = (rev, revA, revB, revR, batchRev) => ({
    rev,
    release: { version: '0.3.0', commit: 'abc1234' },
    entries: [
      { id: 'pkg-a', rev: revA, url: `plugins/??pkg-a/client.js&rev=${revA}` },
      { id: 'pkg-b', rev: revB, url: `plugins/??pkg-b/client.js&rev=${revB}` },
      { id: '@deepseek-ai/dsh-client-ui-react', rev: revR, url: `plugins/??@deepseek-ai/dsh-client-ui-react/client.js&rev=${revR}` }
    ],
    batches: [{
      phase: 'application',
      url: `plugins/??pkg-a/client.js,pkg-b/client.js,@deepseek-ai/dsh-client-ui-react/client.js&rev=${batchRev}`,
      rev: batchRev,
      entries: ['pkg-a', 'pkg-b', '@deepseek-ai/dsh-client-ui-react']
    }]
  })
  const m1 = manifestFor('g-restart-1', '11111111', '12121212', '22222222', 'aaaa1111')
  const m2 = manifestFor('g-restart-2', '33333333', '34343434', '44444444', 'bbbb2222')
  const m3 = manifestFor('g-restart-3', '55555555', '56565656', '66666666', 'cccc3333')
  const bodyA1 = '/*pkg-a-v1*/'
  const bodyA2 = '/*pkg-a-v2*/'
  const bodyB = '/*pkg-b-v1*/'
  const bodyReact = '/*react-owner*/'
  const bodyChunk = '/*react-chunk*/'

  let gen = 1
  const counts = { hashes: 0, combos: 0, singles: 0, chunks: 0 }
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    const parsed = new URL(u)
    const active = gen === 1 ? m1 : gen === 2 ? m2 : m3
    if (parsed.pathname === '/') {
      const inm = req && req.headers && typeof req.headers.get === 'function' ? req.headers.get('if-none-match') : null
      const etag = `W/"gen-${gen}"`
      if (inm === etag) return new Response(null, { status: 304, headers: { ETag: etag } })
      return new Response(manifestHtml(active), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: etag }
      })
    }
    if (parsed.pathname === '/lan-gate/plugin-hashes') {
      counts.hashes += 1
      return new Response(JSON.stringify({
        ok: true,
        rev: active.rev,
        hashes: {
          'pkg-a': gen === 3 ? hashA2 : hashA1,
          'pkg-b': hashB,
          '@deepseek-ai/dsh-client-ui-react': hashReact
        }
      }), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } })
    }
    if (parsed.pathname === '/plugins/' && parsed.search.startsWith('??pkg-a/client.js,pkg-b/client.js,@deepseek-ai/dsh-client-ui-react/client.js')) {
      counts.combos += 1
      const a = gen === 3 ? bodyA2 : bodyA1
      const joined = `${a}\n;\n${bodyB}\n;\n${bodyReact}`
      return new Response(joined, {
        status: 200,
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'X-DSH-Part-Meta': JSON.stringify([
            { id: 'pkg-a', rev: active.entries[0].rev },
            { id: 'pkg-b', rev: active.entries[1].rev },
            { id: '@deepseek-ai/dsh-client-ui-react', rev: active.entries[2].rev }
          ]),
          'X-DSH-Part-Lengths': `${Buffer.byteLength(a)},${Buffer.byteLength(bodyB)},${Buffer.byteLength(bodyReact)}`,
          'X-DSH-Part-Hashes': `${gen === 3 ? hashA2 : hashA1},${hashB},${hashReact}`
        }
      })
    }
    if (parsed.pathname === '/plugins/' && parsed.search.startsWith('??pkg-a/client.js&rev=')) {
      counts.singles += 1
      const a = gen === 3 ? bodyA2 : bodyA1
      return new Response(a, {
        status: 200,
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'X-DSH-Part-Meta': JSON.stringify([{ id: 'pkg-a', rev: active.entries[0].rev }]),
          'X-DSH-Part-Lengths': String(Buffer.byteLength(a)),
          'X-DSH-Part-Hashes': gen === 3 ? hashA2 : hashA1
        }
      })
    }
    if (parsed.pathname === '/plugins/@deepseek-ai/dsh-client-ui-react/client.react.js') {
      counts.chunks += 1
      return new Response(bodyChunk, {
        status: 200,
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-DSH-Chunk-Owner-Hash': hashReact
        }
      })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })

  // Visit 1 (Gen 1): cold load populates content-hashed PLUGIN_CACHE, chunk RUNTIME_CACHE, and __dsh_boot_hashes__
  await dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'c1' }).waitUntilDone()
  const c1Combo = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/' + m1.batches[0].url, mode: 'cors' }, { clientId: 'c1' })
  assert.strictEqual(await (await c1Combo).text(), `${bodyA1}\n;\n${bodyB}\n;\n${bodyReact}`)
  await c1Combo.waitUntilDone()
  const c1Chunk = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/plugins/@deepseek-ai/dsh-client-ui-react/client.react.js?rev=' + m1.entries[2].rev, mode: 'cors' }, { clientId: 'c1' })
  assert.strictEqual(await (await c1Chunk).text(), bodyChunk)
  await c1Chunk.waitUntilDone()
  assert.strictEqual(counts.combos, 1)
  assert.strictEqual(counts.chunks, 1)
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  const runtimeCache = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  assert.strictEqual((await pluginCache.keys()).length, 3, 'PLUGIN_CACHE holds 3 content-hashed plugins')
  assert.ok(await navCache.match('/__dsh_boot_hashes__'), 'NAV_CACHE persists boot hashes for same-gen & offline reuse')

  // Visit 2 (same Gen 1, 304): zero network fetches for hashes, plugins, or chunks
  counts.hashes = counts.combos = counts.singles = counts.chunks = 0
  await dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'c2' }).waitUntilDone()
  const c2Combo = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/' + m1.batches[0].url, mode: 'cors' }, { clientId: 'c2' })
  assert.strictEqual(await (await c2Combo).text(), `${bodyA1}\n;\n${bodyB}\n;\n${bodyReact}`)
  const c2Chunk = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/plugins/@deepseek-ai/dsh-client-ui-react/client.react.js?rev=' + m1.entries[2].rev, mode: 'cors' }, { clientId: 'c2' })
  assert.strictEqual(await (await c2Chunk).text(), bodyChunk)
  assert.deepStrictEqual(counts, { hashes: 0, combos: 0, singles: 0, chunks: 0 }, 'same-gen warm reload triggers zero plugin/chunk/hash network requests')

  // Visit 3 (Gen 2 DSH restart: ALL revs randomized, identical content): 1 hash fetch, 0 plugin/chunk downloads, constant cache counts
  gen = 2
  counts.hashes = counts.combos = counts.singles = counts.chunks = 0
  await dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'c3' }).waitUntilDone()
  const [c3Combo, c3Chunk] = [
    dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/' + m2.batches[0].url, mode: 'cors' }, { clientId: 'c3' }),
    dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/plugins/@deepseek-ai/dsh-client-ui-react/client.react.js?rev=' + m2.entries[2].rev, mode: 'cors' }, { clientId: 'c3' })
  ]
  assert.strictEqual(await (await c3Combo).text(), `${bodyA1}\n;\n${bodyB}\n;\n${bodyReact}`)
  assert.strictEqual(await (await c3Chunk).text(), bodyChunk)
  await Promise.all([c3Combo.waitUntilDone(), c3Chunk.waitUntilDone()])
  assert.deepStrictEqual(counts, { hashes: 1, combos: 0, singles: 0, chunks: 0 }, 'DSH restart reuses all plugins and chunks via 1 coalesced hash fetch')
  assert.strictEqual((await pluginCache.keys()).length, 3, 'PLUGIN_CACHE count stays constant across DSH restart')
  assert.strictEqual((await runtimeCache.keys()).filter((k) => k.url.includes('/__dsh_chunk_hash__/')).length, 1, 'RUNTIME_CACHE chunk count stays constant')

  // Visit 4 (Gen 3: only pkg-a changed — 1/3 <= 40% partial threshold): fetches only pkg-a single part, reuses pkg-b/react/chunk, prunes old pkg-a hash
  gen = 3
  counts.hashes = counts.combos = counts.singles = counts.chunks = 0
  await dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'c4' }).waitUntilDone()
  const c4Combo = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/' + m3.batches[0].url, mode: 'cors' }, { clientId: 'c4' })
  assert.strictEqual(await (await c4Combo).text(), `${bodyA2}\n;\n${bodyB}\n;\n${bodyReact}`)
  await c4Combo.waitUntilDone()
  const c4Chunk = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/plugins/@deepseek-ai/dsh-client-ui-react/client.react.js?rev=' + m3.entries[2].rev, mode: 'cors' }, { clientId: 'c4' })
  assert.strictEqual(await (await c4Chunk).text(), bodyChunk)
  assert.deepStrictEqual(counts, { hashes: 1, combos: 0, singles: 1, chunks: 0 }, 'only the single changed plugin is fetched')
  const finalPluginKeys = (await pluginCache.keys()).map((k) => k.url)
  assert.strictEqual(finalPluginKeys.length, 3, 'old pkg-a hash entry is pruned on update')
  assert.ok(finalPluginKeys.some((u) => u.includes('h=' + hashA2)) && !finalPluginKeys.some((u) => u.includes('h=' + hashA1)))

  // 409 from /lan-gate/plugin-hashes triggers shell recheck without auth loss
  const m4 = manifestFor('g-restart-4', '77777777', '78787878', '88888888', 'dddd4444')
  let conflictRevalSeen = false
  const swConflict = loadSw(async (req) => {
    const parsed = new URL(typeof req === 'string' ? req : req.url)
    if (parsed.pathname === '/') {
      if (req && req.headers && typeof req.headers.get === 'function' && req.headers.get('x-dsh-sw-revalidate') === '1') {
        conflictRevalSeen = true
      }
      return new Response(manifestHtml(m4), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"gen-4c"' } })
    }
    if (parsed.pathname === '/lan-gate/plugin-hashes') {
      return new Response(JSON.stringify({ ok: false, reason: 'manifest-mismatch' }), { status: 409, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  const cPluginCache = await swConflict.caches.open('dsh-mobile-pwa-plugins-v1')
  await cPluginCache.put(ORIGIN + '/__dsh_plugin_hash__/pkg-a?h=' + hashA1, new Response(bodyA1, { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }))
  await dispatchFetchEvent(swConflict, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'c4c' }).waitUntilDone()
  const conflictCombo = await dispatchFetchEvent(swConflict, { method: 'GET', url: ORIGIN + '/' + m4.batches[0].url, mode: 'cors' }, { clientId: 'c4c' }).waitUntilDone()
  assert.strictEqual(conflictCombo.status, 409)
  assert.strictEqual(conflictRevalSeen, true, '409 on /lan-gate/plugin-hashes triggers a shell recheck')
  assert.strictEqual(swConflict.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), false, '409 on /lan-gate/plugin-hashes never causes auth loss')

  // Explicit 401 auth loss on /lan-gate/plugin-hashes wipes caches and resets boot hash state
  const swAuth = loadSw(async (req) => {
    const parsed = new URL(typeof req === 'string' ? req : req.url)
    if (parsed.pathname === '/') return new Response(manifestHtml(m4), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"gen-4"' } })
    if (parsed.pathname === '/lan-gate/plugin-hashes') return new Response('revoked', { status: 401, headers: { 'X-DSH-Auth-Lost': '1' } })
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })
  const authPluginCache = await swAuth.caches.open('dsh-mobile-pwa-plugins-v1')
  await authPluginCache.put(ORIGIN + '/__dsh_plugin_hash__/pkg-a?h=' + hashA1, new Response(bodyA1, { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }))
  await dispatchFetchEvent(swAuth, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'c5' }).waitUntilDone()
  const revokedCombo = await dispatchFetchEvent(swAuth, { method: 'GET', url: ORIGIN + '/' + m4.batches[0].url, mode: 'cors' }, { clientId: 'c5' }).waitUntilDone()
  assert.strictEqual(revokedCombo.status, 401)
  assert.ok(swAuth.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), 'explicit 401 on /lan-gate/plugin-hashes broadcasts auth-lost')
  assert.strictEqual(swAuth.cacheStores.has('dsh-mobile-pwa-plugins-v1'), false, 'explicit 401 purges PLUGIN_CACHE')
})

test('pushsubscriptionchange re-subscribes with current applicationServerKey and posts to /pwa/push/subscribe', async () => {
  const posted = []
  const subscribeCalls = []
  const sw = loadSw(async (req) => {
    const url = typeof req === 'string' ? req : req.url
    if (url === '/pwa/push/subscribe') {
      return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('', { status: 404 })
  })
  const origFetch = sw.context.fetch
  sw.context.fetch = async (url, init) => {
    posted.push({ url, method: init && init.method, body: init && init.body ? JSON.parse(init.body) : null })
    return origFetch(url, init)
  }
  sw.context.self.registration = {
    pushManager: {
      subscribe: async (opts) => {
        subscribeCalls.push(opts)
        return {
          toJSON: () => ({ endpoint: 'https://push.example.test/renewed-1', keys: { p256dh: 'p1', auth: 'a1' } })
        }
      }
    }
  }

  // Case 1: falls back to oldSubscription.options.applicationServerKey when no cached VAPID key exists
  const oldKey = new Uint8Array([1, 2, 3, 4]).buffer
  const waits1 = []
  sw.listeners.pushsubscriptionchange({
    oldSubscription: { options: { applicationServerKey: oldKey } },
    waitUntil: (p) => waits1.push(p)
  })
  await Promise.all(waits1)
  assert.strictEqual(subscribeCalls.length, 1)
  assert.strictEqual(subscribeCalls[0].userVisibleOnly, true)
  assert.strictEqual(subscribeCalls[0].applicationServerKey, oldKey)
  assert.strictEqual(posted.length, 1)
  assert.strictEqual(posted[0].url, '/pwa/push/subscribe')
  assert.strictEqual(posted[0].method, 'POST')
  assert.strictEqual(posted[0].body.subscription.endpoint, 'https://push.example.test/renewed-1')

  // Case 2: uses current VAPID key pushed from client even when oldSubscription is absent
  const msgWaits = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA' },
    waitUntil: (p) => msgWaits.push(p)
  })
  await Promise.all(msgWaits)
  const waits2 = []
  sw.listeners.pushsubscriptionchange({
    oldSubscription: null,
    waitUntil: (p) => waits2.push(p)
  })
  await Promise.all(waits2)
  assert.strictEqual(subscribeCalls.length, 2)
  assert.deepStrictEqual(Array.from(subscribeCalls[1].applicationServerKey), [1, 2, 3, 4])
  assert.strictEqual(posted.length, 2)
  assert.strictEqual(posted[1].url, '/pwa/push/subscribe')
})

test('push and notificationclick preserve sessionId/url, focus + postMessage without client.navigate, and sanitize open redirects', async () => {
  const shown = []
  const opened = []
  let navigateCalls = 0
  let focusCalls = 0
  const postedToClient = []
  let activeClients = [{
    url: ORIGIN + '/',
    focus: async () => { focusCalls += 1 },
    navigate: () => { navigateCalls += 1 },
    postMessage: (m) => { postedToClient.push(m) }
  }]

  const sw = loadSw(async () => new Response('', { status: 200 }), {
    matchAllHook: async () => activeClients
  })
  sw.context.self.registration = {
    showNotification: async (title, options) => { shown.push({ title, options }) }
  }
  sw.context.self.clients.openWindow = async (url) => { opened.push(url); return {} }

  // push event preserves tag, sessionId, and relative same-origin url
  const pushWaits = []
  sw.listeners.push({
    data: {
      json: () => ({
        title: 'DSH needs approval',
        body: 'bash needs approval',
        tag: 'dsh-approval-sess-42',
        data: { sessionId: 'sess-42', url: '/?session=sess-42' }
      })
    },
    waitUntil: (p) => pushWaits.push(p)
  })
  await Promise.all(pushWaits)
  assert.strictEqual(shown.length, 1)
  assert.strictEqual(shown[0].options.tag, 'dsh-approval-sess-42')
  assert.deepStrictEqual({ ...shown[0].options.data }, { url: '/?session=sess-42', sessionId: 'sess-42' })

  // notificationclick with an open window focuses + postMessages without calling client.navigate
  let closed = false
  const clickWaits1 = []
  sw.listeners.notificationclick({
    notification: {
      close: () => { closed = true },
      data: shown[0].options.data
    },
    waitUntil: (p) => clickWaits1.push(p)
  })
  await Promise.all(clickWaits1)
  assert.strictEqual(closed, true)
  assert.strictEqual(focusCalls, 1)
  assert.strictEqual(navigateCalls, 0, 'notificationclick must not call client.navigate on open windows')
  assert.strictEqual(opened.length, 0, 'notificationclick must not call openWindow when a window is open')
  assert.deepStrictEqual(postedToClient.map((m) => ({ ...m })), [{
    type: 'dsh-pwa-notification-click',
    sessionId: 'sess-42',
    url: '/?session=sess-42'
  }])

  // notificationclick with no open window falls back to openWindow and blocks open redirects
  activeClients = []
  const clickWaits2 = []
  sw.listeners.notificationclick({
    notification: {
      close: () => {},
      data: { sessionId: 'sess-99', url: '/?session=sess-99' }
    },
    waitUntil: (p) => clickWaits2.push(p)
  })
  await Promise.all(clickWaits2)
  assert.deepStrictEqual(opened, ['/?session=sess-99'])

  const clickWaits3 = []
  sw.listeners.notificationclick({
    notification: {
      close: () => {},
      data: { url: 'https://evil.example/phish' }
    },
    waitUntil: (p) => clickWaits3.push(p)
  })
  await Promise.all(clickWaits3)
  assert.deepStrictEqual(opened, ['/?session=sess-99', '/'])

  const clickWaits4 = []
  sw.listeners.notificationclick({
    notification: {
      close: () => {},
      data: { url: '//evil.example/phish' }
    },
    waitUntil: (p) => clickWaits4.push(p)
  })
  await Promise.all(clickWaits4)
  assert.deepStrictEqual(opened, ['/?session=sess-99', '/', '/'])
})

test('pushsubscriptionchange skips subscribe without a VAPID key, and 401/403 triggers auth-lost + unsubscribe', async () => {
  const subscribeCalls = []
  let unsubscribeCalls = 0
  const posted = []
  let status = 200
  const sw = loadSw(async (req) => {
    const url = typeof req === 'string' ? req : req.url
    if (url === '/pwa/push/subscribe') {
      return new Response(JSON.stringify({ ok: false, reason: 'device-revoked' }), {
        status,
        headers: { 'Content-Type': 'application/json' }
      })
    }
    return new Response('', { status: 404 })
  })
  const origFetch = sw.context.fetch
  sw.context.fetch = async (url, init) => {
    posted.push({ url, method: init && init.method })
    return origFetch(url, init)
  }
  sw.context.self.registration = {
    pushManager: {
      subscribe: async (opts) => {
        subscribeCalls.push(opts)
        return {
          toJSON: () => ({ endpoint: 'https://push.example.test/renewed-2', keys: { p256dh: 'p2', auth: 'a2' } }),
          unsubscribe: async () => { unsubscribeCalls += 1; return true }
        }
      }
    }
  }

  // No cached VAPID key and no oldSubscription key => no subscribe attempt
  const waits1 = []
  sw.listeners.pushsubscriptionchange({
    oldSubscription: null,
    waitUntil: (p) => waits1.push(p)
  })
  await Promise.all(waits1)
  assert.strictEqual(subscribeCalls.length, 0, 'empty VAPID key must skip subscribe')
  assert.strictEqual(posted.length, 0)

  // Subscribe then 401 => notifyAuthLost + unsubscribe, cached VAPID cleared
  const msgWaits = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA' },
    waitUntil: (p) => msgWaits.push(p)
  })
  await Promise.all(msgWaits)
  status = 401
  const waits2 = []
  sw.listeners.pushsubscriptionchange({
    oldSubscription: null,
    waitUntil: (p) => waits2.push(p)
  })
  await Promise.all(waits2)
  assert.strictEqual(subscribeCalls.length, 1)
  assert.strictEqual(unsubscribeCalls, 1, 'revoked subscription unsubscribes')
  assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), '401 broadcasts auth-lost')
  assert.strictEqual(sw.cacheStores.has('dsh-mobile-pwa-meta-v1') ? (await sw.cacheStores.get('dsh-mobile-pwa-meta-v1').has('/__dsh_pwa_vapid.json')) : false, false, 'VAPID key removed from META_CACHE')

  // 403 device-revoked also triggers auth-lost
  const authLostBefore = sw.clientMessages.filter((m) => m.type === 'dsh-pwa-auth-lost').length
  sw.context.self.registration.pushManager.subscribe = async (opts) => {
    subscribeCalls.push(opts)
    return {
      toJSON: () => ({ endpoint: 'https://push.example.test/renewed-3', keys: { p256dh: 'p3', auth: 'a3' } }),
      unsubscribe: async () => { unsubscribeCalls += 1; return true }
    }
  }
  status = 403
  const msgWaits2 = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA' },
    waitUntil: (p) => msgWaits2.push(p)
  })
  await Promise.all(msgWaits2)
  const waits3 = []
  sw.listeners.pushsubscriptionchange({
    oldSubscription: null,
    waitUntil: (p) => waits3.push(p)
  })
  await Promise.all(waits3)
  assert.ok(
    sw.clientMessages.filter((m) => m.type === 'dsh-pwa-auth-lost').length > authLostBefore,
    '403 device-revoked broadcasts auth-lost'
  )
  assert.strictEqual(unsubscribeCalls, 2, '403 revoked subscription unsubscribes')
})

test('notifyAuthLost clears cached VAPID key and META_CACHE VAPID_KEY but keeps META_KEY', async () => {
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/?__dsh_pwa_retry=1') {
      return new Response('unauthorized', { status: 401, headers: { 'Content-Type': 'text/plain' } })
    }
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  })
  const meta = await sw.caches.open('dsh-mobile-pwa-meta-v1')
  await meta.put('/__dsh_pwa_vapid.json', new Response(JSON.stringify({ vapid: 'AQIDBA' }), { headers: { 'Content-Type': 'application/json' } }))
  await meta.put('/__dsh_pwa_meta.json', new Response(JSON.stringify({ statusUrl: 'https://s.example/x' }), { headers: { 'Content-Type': 'application/json' } }))
  const msgWaits = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA' },
    waitUntil: (p) => msgWaits.push(p)
  })
  await Promise.all(msgWaits)
  const metaStore = sw.cacheStores.get('dsh-mobile-pwa-meta-v1')
  assert.ok(metaStore.has('/__dsh_pwa_vapid.json'))
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/?__dsh_pwa_retry=1', mode: 'navigate' }).waitUntilDone()
  assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'))
  assert.strictEqual(metaStore.has('/__dsh_pwa_vapid.json'), false, 'VAPID_KEY deleted from META_CACHE')
  assert.strictEqual(metaStore.has('/__dsh_pwa_meta.json'), true, 'META_KEY retained')
})

test('MF-3a: blocked old VAPID put, auth loss and new key B leave B persisted and in memory', async () => {
  let releasePutA
  let putAStartedResolve
  const putAStarted = new Promise((resolve) => { putAStartedResolve = resolve })
  const putAGate = new Promise((resolve) => { releasePutA = resolve })
  const sw = loadSw(async () => new Response('', { status: 404 }), {
    putHook: async (name, key, res) => {
      if (name === 'dsh-mobile-pwa-meta-v1' && key === '/__dsh_pwa_vapid.json') {
        const body = await res.clone().json().catch(() => ({}))
        if (body.vapid === 'AQIDBA') {
          putAStartedResolve()
          await putAGate
        }
      }
    }
  })
  const metaBefore = await sw.caches.open('dsh-mobile-pwa-meta-v1')
  await metaBefore.put('/__dsh_pwa_meta.json', new Response(JSON.stringify({ statusUrl: 'https://old.example/x' }), { headers: { 'Content-Type': 'application/json' } }))
  const waitsA = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA' },
    waitUntil: (p) => waitsA.push(p)
  })
  await putAStarted
  const authPromise = sw.context.notifyAuthLost()
  await new Promise((resolve) => setImmediate(resolve))
  const waitsB = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'BAUGBw' },
    waitUntil: (p) => waitsB.push(p)
  })
  releasePutA()
  await Promise.all([authPromise, ...waitsA, ...waitsB])
  const metaStore = sw.cacheStores.get('dsh-mobile-pwa-meta-v1')
  const stored = metaStore.get('/__dsh_pwa_vapid.json')
  assert.ok(stored, 'new key B is present after blocked old write A finishes')
  assert.strictEqual((await stored.clone().json()).vapid, 'BAUGBw', 'persisted cache holds B, not A')
  assert.strictEqual(metaStore.has('/__dsh_pwa_meta.json'), true, 'META_KEY survives')
  assert.strictEqual(sw.clientMessages.filter((m) => m.type === 'dsh-pwa-auth-lost').length, 0, 'stale auth-lost does not broadcast after B write')
  const swRenew = loadSw(async (req) => {
    const url = typeof req === 'string' ? req : req.url
    if (url === '/pwa/push/subscribe') return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    return new Response('', { status: 404 })
  })
  const renewStore = await swRenew.caches.open('dsh-mobile-pwa-meta-v1')
  await renewStore.put('/__dsh_pwa_vapid.json', new Response(JSON.stringify({ vapid: 'BAUGBw' }), { headers: { 'Content-Type': 'application/json' } }))
  const subscribed = []
  swRenew.context.self.registration = {
    pushManager: {
      subscribe: async (opts) => {
        subscribed.push(Array.from(opts.applicationServerKey))
        return { toJSON: () => ({ endpoint: 'https://push.example.test/renewed-b', keys: { p256dh: 'p', auth: 'a' } }) }
      }
    }
  }
  const origRenewFetch = swRenew.context.fetch
  swRenew.context.fetch = async (url, init) => {
    if (String(url).includes('/pwa/push/subscribe')) return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    return origRenewFetch(url, init)
  }
  const waitsRenew = []
  swRenew.listeners.pushsubscriptionchange({ oldSubscription: null, until: (p) => waitsRenew.push(p), waitUntil: (p) => waitsRenew.push(p) })
  await Promise.all(waitsRenew)
  assert.deepStrictEqual(subscribed, [[4, 5, 6, 7]], 'renewal after race uses key B bytes')
})

test('MF-3b: openHook blocked delete and matchHook blocked old read cannot revive VAPID A', async () => {
  let releaseDelete
  let deleteStartedResolve
  const deleteStarted = new Promise((resolve) => { deleteStartedResolve = resolve })
  const deleteGate = new Promise((resolve) => { releaseDelete = resolve })
  let blockOpen = false
  const swOpen = loadSw(async () => new Response('', { status: 404 }), {
    openHook: async (name) => {
      if (name === 'dsh-mobile-pwa-meta-v1' && blockOpen) {
        blockOpen = false
        deleteStartedResolve()
        await deleteGate
      }
    }
  })
  const seededA = await swOpen.caches.open('dsh-mobile-pwa-meta-v1')
  await seededA.put('/__dsh_pwa_vapid.json', new Response(JSON.stringify({ vapid: 'AQIDBA' }), { headers: { 'Content-Type': 'application/json' } }))
  blockOpen = true
  const authLostWork = swOpen.context.notifyAuthLost()
  await deleteStarted
  let openSubCalls = 0
  swOpen.context.self.registration = {
    pushManager: { subscribe: async () => { openSubCalls += 1; return { toJSON: () => ({ endpoint: 'https://push.example.test/open-stale' }) } } }
  }
  const openWaits = []
  swOpen.listeners.pushsubscriptionchange({ oldSubscription: null, waitUntil: (p) => openWaits.push(p) })
  await new Promise((resolve) => setImmediate(resolve))
  assert.strictEqual(openSubCalls, 0, 'openHook blocked destroy prevents subscribe from reading old key')
  releaseDelete()
  await authLostWork
  await Promise.all(openWaits)
  assert.strictEqual(openSubCalls, 0, 'old key remains unavailable after delete completes')
  assert.strictEqual(swOpen.cacheStores.get('dsh-mobile-pwa-meta-v1').has('/__dsh_pwa_vapid.json'), false)

  let releaseMatch
  let matchStartedResolve
  const matchStarted = new Promise((resolve) => { matchStartedResolve = resolve })
  const matchGate = new Promise((resolve) => { releaseMatch = resolve })
  const swRead = loadSw(async () => new Response('', { status: 404 }), {
    matchHook: async (name, key, store) => {
      if (name === 'dsh-mobile-pwa-meta-v1' && key === '/__dsh_pwa_vapid.json') {
        const stored = store.get(key)
        matchStartedResolve()
        await matchGate
        return stored instanceof Response ? stored.clone() : stored
      }
    }
  })
  const seededRead = await swRead.caches.open('dsh-mobile-pwa-meta-v1')
  await seededRead.put('/__dsh_pwa_vapid.json', new Response(JSON.stringify({ vapid: 'AQIDBA' }), { headers: { 'Content-Type': 'application/json' } }))
  let readSubCalls = 0
  swRead.context.self.registration = {
    pushManager: { subscribe: async () => { readSubCalls += 1; return { toJSON: () => ({ endpoint: 'https://push.example.test/read-stale' }) } } }
  }
  const readWaits = []
  swRead.listeners.pushsubscriptionchange({ oldSubscription: null, waitUntil: (p) => readWaits.push(p) })
  await matchStarted
  const msgWaits = []
  swRead.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'BAUGBw' },
    waitUntil: (p) => msgWaits.push(p)
  })
  await new Promise((resolve) => setImmediate(resolve))
  releaseMatch()
  await Promise.all([...readWaits, ...msgWaits])
  assert.strictEqual(readSubCalls, 0, 'blocked old read returns null after generation changes to B')
  const readStore = swRead.cacheStores.get('dsh-mobile-pwa-meta-v1')
  assert.strictEqual((await readStore.get('/__dsh_pwa_vapid.json').clone().json()).vapid, 'BAUGBw', 'new key B stays in cache')
})

test('MF-3c: delayed 401 from old VAPID generation and blocked auth-loss cleanup never damage new key B', async () => {
  let releaseFirstFetch
  let firstFetchStartedResolve
  const firstFetchStarted = new Promise((resolve) => { firstFetchStartedResolve = resolve })
  const firstFetchGate = new Promise((resolve) => { releaseFirstFetch = resolve })
  let postCalls = 0
  const sw = loadSw(async (req) => {
    const url = typeof req === 'string' ? req : req.url
    if (url === '/pwa/push/subscribe') {
      postCalls += 1
      if (postCalls === 1) {
        firstFetchStartedResolve()
        await firstFetchGate
        return new Response('stale-unauthorized', { status: 401 })
      }
      return new Response('revoked', { status: 401 })
    }
    return new Response('', { status: 404 })
  })
  let firstUnsubscribed = 0
  const subA = {
    toJSON: () => ({ endpoint: 'https://push.example.test/old-gen', keys: { p256dh: 'old', auth: 'old' } }),
    unsubscribe: async () => { firstUnsubscribed += 1; return true }
  }
  const waitsA = []
  sw.listeners.pushsubscriptionchange({ newSubscription: subA, waitUntil: (p) => waitsA.push(p) })
  await firstFetchStarted
  const msgWaits = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'BAUGBw' },
    waitUntil: (p) => msgWaits.push(p)
  })
  await Promise.all(msgWaits)
  const metaStore = sw.cacheStores.get('dsh-mobile-pwa-meta-v1')
  assert.strictEqual((await metaStore.get('/__dsh_pwa_vapid.json').clone().json()).vapid, 'BAUGBw')
  const authBefore = sw.clientMessages.filter((m) => m.type === 'dsh-pwa-auth-lost').length
  releaseFirstFetch()
  await Promise.all(waitsA)
  assert.strictEqual(sw.clientMessages.filter((m) => m.type === 'dsh-pwa-auth-lost').length, authBefore, 'new key write suppresses old 401 auth-lost')
  assert.strictEqual(firstUnsubscribed, 0, 'old 401 does not unsubscribe after new key B')
  assert.strictEqual((await metaStore.get('/__dsh_pwa_vapid.json').clone().json()).vapid, 'BAUGBw', 'key B is not deleted by old 401')

  // Block notifyAuthLost's META_CACHE open while new key B is written.
  let releaseCleanupOpen
  let cleanupOpenStartedResolve
  const cleanupOpenStarted = new Promise((resolve) => { cleanupOpenStartedResolve = resolve })
  const cleanupOpenGate = new Promise((resolve) => { releaseCleanupOpen = resolve })
  let blockCleanupOpen = false
  const swCleanup = loadSw(async () => new Response('', { status: 404 }), {
    openHook: async (name) => {
      if (name === 'dsh-mobile-pwa-meta-v1' && blockCleanupOpen) {
        blockCleanupOpen = false
        cleanupOpenStartedResolve()
        await cleanupOpenGate
      }
    }
  })
  const seedCleanup = await swCleanup.caches.open('dsh-mobile-pwa-meta-v1')
  await seedCleanup.put('/__dsh_pwa_vapid.json', new Response(JSON.stringify({ vapid: 'AQIDBA' }), { headers: { 'Content-Type': 'application/json' } }))
  blockCleanupOpen = true
  const cleanupPromise = swCleanup.context.notifyAuthLost()
  await cleanupOpenStarted
  const cleanupMsg = []
  swCleanup.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'BAUGBw' },
    waitUntil: (p) => cleanupMsg.push(p)
  })
  releaseCleanupOpen()
  await Promise.all([cleanupPromise, ...cleanupMsg])
  const cleanStore = swCleanup.cacheStores.get('dsh-mobile-pwa-meta-v1')
  assert.strictEqual((await cleanStore.get('/__dsh_pwa_vapid.json').clone().json()).vapid, 'BAUGBw', 'new key B survives blocked old cleanup')
  assert.strictEqual(swCleanup.clientMessages.filter((m) => m.type === 'dsh-pwa-auth-lost').length, 0, 'stale cleanup does not broadcast auth-lost after new key B')
})

test('SW notificationclick: failed focus falls back to next window then openWindow', async () => {
  const posted = []
  let focus1 = 0
  let focus2 = 0
  const opened = []
  const clients = [
    {
      url: ORIGIN + '/',
      focus: async () => { focus1 += 1; throw new Error('focus failed') },
      postMessage: (m) => posted.push({ target: 1, m })
    },
    {
      url: ORIGIN + '/',
      focus: async () => { focus2 += 1 },
      postMessage: (m) => posted.push({ target: 2, m })
    }
  ]
  let activeClients = clients
  const sw = loadSw(async () => new Response('', { status: 200 }), {
    matchAllHook: async () => activeClients
  })
  sw.context.self.registration = { showNotification: async () => {} }
  sw.context.self.clients.openWindow = async (url) => { opened.push(url); return {} }
  const waits = []
  sw.listeners.notificationclick({
    notification: { close: () => {}, data: { sessionId: 'sess-2', url: '/?session=sess-2' } },
    waitUntil: (p) => waits.push(p)
  })
  await Promise.all(waits)
  assert.strictEqual(focus1, 1, 'first window focus attempted')
  assert.strictEqual(focus2, 1, 'second window focus attempted after first rejects')
  assert.deepStrictEqual(posted.map((p) => ({ target: p.target, type: p.m.type, sessionId: p.m.sessionId })), [
    { target: 2, type: 'dsh-pwa-notification-click', sessionId: 'sess-2' }
  ])
  assert.deepStrictEqual(opened, [], 'no openWindow when a later window focuses')

  let failA = 0
  let failB = 0
  activeClients = [
    { url: ORIGIN + '/', focus: async () => { failA += 1; throw new Error('a') }, postMessage: () => { throw new Error('must not post') } },
    { url: ORIGIN + '/', focus: async () => { failB += 1; throw new Error('b') }, postMessage: () => { throw new Error('must not post') } }
  ]
  const waits2 = []
  sw.listeners.notificationclick({
    notification: { close: () => {}, data: { sessionId: 'sess-3', url: '/?session=sess-3' } },
    waitUntil: (p) => waits2.push(p)
  })
  await Promise.all(waits2)
  assert.strictEqual(failA, 1)
  assert.strictEqual(failB, 1)
  assert.deepStrictEqual(opened, ['/?session=sess-3'], 'all focus failures fall back to openWindow')
})

test('MF-3b-1: oldSubscription key fallback cannot revive A while auth-lost cleanup is blocked', async () => {
  let releaseOpen
  let openStartedResolve
  const openStarted = new Promise((resolve) => { openStartedResolve = resolve })
  const openGate = new Promise((resolve) => { releaseOpen = resolve })
  let blockOpen = false
  const sw = loadSw(async () => new Response('', { status: 404 }), {
    openHook: async (name) => {
      if (name === 'dsh-mobile-pwa-meta-v1' && blockOpen) {
        blockOpen = false
        openStartedResolve()
        await openGate
      }
    }
  })
  const seeded = await sw.caches.open('dsh-mobile-pwa-meta-v1')
  await seeded.put('/__dsh_pwa_vapid.json', new Response(JSON.stringify({ vapid: 'AQIDBA' }), { headers: { 'Content-Type': 'application/json' } }))
  blockOpen = true
  const authLost = sw.context.notifyAuthLost()
  await openStarted
  let subscribeCalls = 0
  sw.context.self.registration = {
    pushManager: { subscribe: async () => { subscribeCalls += 1; return { toJSON: () => ({ endpoint: 'https://push.example.test/stale-old-sub' }) } } }
  }
  const waits = []
  sw.listeners.pushsubscriptionchange({
    oldSubscription: { options: { applicationServerKey: new Uint8Array([1, 2, 3, 4]).buffer } },
    waitUntil: (p) => waits.push(p)
  })
  await Promise.all(waits)
  assert.strictEqual(subscribeCalls, 0, 'oldSubscription fallback is blocked after auth-loss clear')
  releaseOpen()
  await authLost
  assert.strictEqual(subscribeCalls, 0)
  assert.strictEqual(sw.cacheStores.get('dsh-mobile-pwa-meta-v1').has('/__dsh_pwa_vapid.json'), false)
})

test('MF-3b-2: same revoked page ready re-sending key A during blocked 401 cleanup does not cancel cleanup', async () => {
  let releaseOpen
  let openStartedResolve
  const openStarted = new Promise((resolve) => { openStartedResolve = resolve })
  const openGate = new Promise((resolve) => { releaseOpen = resolve })
  let blockOpen = false
  const sw = loadSw(async (req) => {
    const url = typeof req === 'string' ? req : req.url
    if (url === '/pwa/push/subscribe') return new Response('revoked', { status: 401 })
    return new Response('', { status: 404 })
  }, {
    openHook: async (name) => {
      if (name === 'dsh-mobile-pwa-meta-v1' && blockOpen) {
        blockOpen = false
        openStartedResolve()
        await openGate
      }
    }
  })
  const firstWaits = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA', pageId: 'page-same' },
    waitUntil: (p) => firstWaits.push(p)
  })
  await Promise.all(firstWaits)
  const metaStore = sw.cacheStores.get('dsh-mobile-pwa-meta-v1')
  assert.ok(metaStore.has('/__dsh_pwa_vapid.json'))
  let unsubscribed = 0
  const subA = {
    toJSON: () => ({ endpoint: 'https://push.example.test/same-page', keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: async () => { unsubscribed += 1; return true }
  }
  blockOpen = true
  const waits = []
  sw.listeners.pushsubscriptionchange({ newSubscription: subA, waitUntil: (p) => waits.push(p) })
  await openStarted
  const resendWaits = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA', pageId: 'page-same' },
    waitUntil: (p) => resendWaits.push(p)
  })
  assert.strictEqual(resendWaits.length, 0, 'revoked page resend skipped synchronously')
  releaseOpen()
  await Promise.all(waits)
  assert.strictEqual(sw.clientMessages.filter((m) => m.type === 'dsh-pwa-auth-lost').length, 1, 'auth-lost broadcasts once')
  assert.strictEqual(unsubscribed, 1, '401 cleanup still unsubscribes')
  assert.strictEqual(metaStore.has('/__dsh_pwa_vapid.json'), false, 'persistent VAPID key cleared')
  assert.strictEqual(vm.runInContext('cachedVapidKey', sw.context), '', 'in-memory VAPID key cleared')
})

test('MF-3c: new key B written while blocked broadcast preserves B, suppresses auth-lost and unsubscribe', async () => {
  let releaseMatchAll
  let matchAllStartedResolve
  const matchAllStarted = new Promise((resolve) => { matchAllStartedResolve = resolve })
  const matchAllGate = new Promise((resolve) => { releaseMatchAll = resolve })
  let blockMatchAll = false
  const sw = loadSw(async (req) => {
    const url = typeof req === 'string' ? req : req.url
    if (url === '/pwa/push/subscribe') return new Response('revoked', { status: 401 })
    return new Response('', { status: 404 })
  }, {
    matchAllHook: async () => {
      if (blockMatchAll) {
        blockMatchAll = false
        matchAllStartedResolve()
        await matchAllGate
      }
      return [{ postMessage: (m) => sw.clientMessages.push(m) }]
    }
  })
  let unsubscribed = 0
  const subC = {
    toJSON: () => ({ endpoint: 'https://push.example.test/broadcast-race', keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: async () => { unsubscribed += 1; return true }
  }
  blockMatchAll = true
  const waits = []
  sw.listeners.pushsubscriptionchange({ newSubscription: subC, waitUntil: (p) => waits.push(p) })
  await matchAllStarted
  const msgWaits = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'BAUGBw', pageId: 'page-new' },
    waitUntil: (p) => msgWaits.push(p)
  })
  await new Promise((resolve) => setImmediate(resolve))
  releaseMatchAll()
  await Promise.all([...waits, ...msgWaits])
  assert.strictEqual(sw.clientMessages.filter((m) => m.type === 'dsh-pwa-auth-lost').length, 0, 'stale auth-lost not broadcast after B')
  assert.strictEqual(unsubscribed, 0, 'stale 401 cleanup does not unsubscribe after B')
  const stored = sw.cacheStores.get('dsh-mobile-pwa-meta-v1').get('/__dsh_pwa_vapid.json')
  assert.ok(stored, 'new key B remains persisted')
  assert.strictEqual((await stored.clone().json()).vapid, 'BAUGBw')
})

test('MF-v4-a: undecodable VAPID message cannot clear auth-lost protection', async () => {
  let releaseOpen
  let openStartedResolve
  const openStarted = new Promise((resolve) => { openStartedResolve = resolve })
  const openGate = new Promise((resolve) => { releaseOpen = resolve })
  let blockOpen = false
  const sw = loadSw(async () => new Response('', { status: 404 }), {
    openHook: async (name) => {
      if (name === 'dsh-mobile-pwa-meta-v1' && blockOpen) {
        blockOpen = false
        openStartedResolve()
        await openGate
      }
    }
  })
  const seeded = await sw.caches.open('dsh-mobile-pwa-meta-v1')
  await seeded.put('/__dsh_pwa_vapid.json', new Response(JSON.stringify({ vapid: 'AQIDBA' }), { headers: { 'Content-Type': 'application/json' } }))
  blockOpen = true
  const authLost = sw.context.notifyAuthLost()
  await openStarted
  const generationBefore = vm.runInContext('vapidGeneration', sw.context)
  const invalidWaits = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'invalid!' },
    waitUntil: (p) => invalidWaits.push(p)
  })
  assert.strictEqual(invalidWaits.length, 0, 'undecodable key is ignored before waitUntil')
  assert.strictEqual(vm.runInContext('vapidGeneration', sw.context), generationBefore, 'invalid key does not bump generation')
  assert.strictEqual(vm.runInContext('vapidClearedByAuthLost', sw.context), true, 'invalid key does not clear auth-lost protection')
  let subscribeCalls = 0
  sw.context.self.registration = {
    pushManager: { subscribe: async () => { subscribeCalls += 1; return { toJSON: () => ({ endpoint: 'https://push.example.test/invalid-old' }) } } }
  }
  const waits = []
  sw.listeners.pushsubscriptionchange({
    oldSubscription: { options: { applicationServerKey: new Uint8Array([1, 2, 3, 4]).buffer } },
    waitUntil: (p) => waits.push(p)
  })
  await Promise.all(waits)
  assert.strictEqual(subscribeCalls, 0, 'oldSubscription A is not revived by invalid message')
  releaseOpen()
  await authLost
  assert.strictEqual(sw.cacheStores.get('dsh-mobile-pwa-meta-v1').has('/__dsh_pwa_vapid.json'), false)
})

test('MF-v4-b: failed B put clears old A and a later page retry persists B for cold-start renewal', async () => {
  let failBOnce = true
  const sw = loadSw(async (req) => {
    const url = typeof req === 'string' ? req : req.url
    if (url === '/pwa/push/subscribe') return new Response('revoked', { status: 401 })
    return new Response('', { status: 404 })
  }, {
    putHook: async (name, key, res) => {
      if (name !== 'dsh-mobile-pwa-meta-v1' || key !== '/__dsh_pwa_vapid.json') return
      const body = await res.clone().json().catch(() => ({}))
      if (body.vapid === 'BAUGBw' && failBOnce) {
        failBOnce = false
        throw new Error('QuotaExceededError')
      }
    }
  })
  const waitsA = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA', pageId: 'page-a' },
    waitUntil: (p) => waitsA.push(p)
  })
  await Promise.all(waitsA)
  const metaStore = sw.cacheStores.get('dsh-mobile-pwa-meta-v1')
  assert.strictEqual((await metaStore.get('/__dsh_pwa_vapid.json').clone().json()).vapid, 'AQIDBA')
  let releaseOpen
  let openStartedResolve
  const openStarted = new Promise((resolve) => { openStartedResolve = resolve })
  const openGate = new Promise((resolve) => { releaseOpen = resolve })
  let blockOpen = false
  const swBlocked = loadSw(async (req) => {
    const url = typeof req === 'string' ? req : req.url
    if (url === '/pwa/push/subscribe') return new Response('revoked', { status: 401 })
    return new Response('', { status: 404 })
  }, {
    openHook: async (name) => {
      if (name === 'dsh-mobile-pwa-meta-v1' && blockOpen) {
        blockOpen = false
        openStartedResolve()
        await openGate
      }
    },
    putHook: async (name, key, res) => {
      if (name !== 'dsh-mobile-pwa-meta-v1' || key !== '/__dsh_pwa_vapid.json') return
      const body = await res.clone().json().catch(() => ({}))
      if (body.vapid === 'BAUGBw' && failBOnce) {
        failBOnce = false
        throw new Error('QuotaExceededError')
      }
    }
  })
  const blockedStore = await swBlocked.caches.open('dsh-mobile-pwa-meta-v1')
  await blockedStore.put('/__dsh_pwa_vapid.json', new Response(JSON.stringify({ vapid: 'AQIDBA' }), { headers: { 'Content-Type': 'application/json' } }))
  const blockedMetaStore = swBlocked.cacheStores.get('dsh-mobile-pwa-meta-v1')
  blockOpen = true
  const subA = { toJSON: () => ({ endpoint: 'https://push.example.test/quota-old', keys: { p256dh: 'p', auth: 'a' } }) }
  const waits401 = []
  swBlocked.listeners.pushsubscriptionchange({ newSubscription: subA, waitUntil: (p) => waits401.push(p) })
  await openStarted
  const waitsB1 = []
  swBlocked.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'BAUGBw', pageId: 'page-b1' },
    waitUntil: (p) => waitsB1.push(p)
  })
  releaseOpen()
  await Promise.all([...waits401, ...waitsB1])
  assert.strictEqual(blockedMetaStore.has('/__dsh_pwa_vapid.json'), false, 'failed B put deletes residual old A')
  const waitsB2 = []
  swBlocked.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'BAUGBw', pageId: 'page-b2' },
    waitUntil: (p) => waitsB2.push(p)
  })
  await Promise.all(waitsB2)
  const persistedB = blockedMetaStore.get('/__dsh_pwa_vapid.json')
  assert.ok(persistedB, 'later page retry persists B')
  assert.strictEqual((await persistedB.clone().json()).vapid, 'BAUGBw')

  const swRestart = loadSw(async (req) => {
    const url = typeof req === 'string' ? req : req.url
    if (url === '/pwa/push/subscribe') return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    return new Response('', { status: 404 })
  }, {
    cacheStores: swBlocked.cacheStores
  })
  const subscribed = []
  swRestart.context.self.registration = {
    pushManager: { subscribe: async (opts) => { subscribed.push(Array.from(opts.applicationServerKey)); return { toJSON: () => ({ endpoint: 'https://push.example.test/restart-b', keys: { p256dh: 'p', auth: 'a' } }) } } }
  }
  const restartWaits = []
  swRestart.listeners.pushsubscriptionchange({ oldSubscription: null, waitUntil: (p) => restartWaits.push(p) })
  await Promise.all(restartWaits)
  assert.deepStrictEqual(subscribed, [[4, 5, 6, 7]], 'cold-start renewal uses B, never A')
})

test('MF-v4-c: new pairing page sending the same VAPID key invalidates an old page delayed 401', async () => {
  let releaseFetch
  let fetchStartedResolve
  const fetchStarted = new Promise((resolve) => { fetchStartedResolve = resolve })
  const fetchGate = new Promise((resolve) => { releaseFetch = resolve })
  let postCalls = 0
  const sw = loadSw(async (req) => {
    const url = typeof req === 'string' ? req : req.url
    if (url === '/pwa/push/subscribe') {
      postCalls += 1
      if (postCalls === 1) {
        fetchStartedResolve()
        await fetchGate
        return new Response('stale', { status: 401 })
      }
      return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('', { status: 404 })
  })
  const waitsOld = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA', pageId: 'old' },
    source: { id: 'c1' },
    waitUntil: (p) => waitsOld.push(p)
  })
  await Promise.all(waitsOld)
  let unsubscribed = 0
  const oldSub = {
    toJSON: () => ({ endpoint: 'https://push.example.test/old-page', keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: async () => { unsubscribed += 1; return true }
  }
  const waits401 = []
  sw.listeners.pushsubscriptionchange({ newSubscription: oldSub, waitUntil: (p) => waits401.push(p) })
  await fetchStarted
  const genBefore = vm.runInContext('vapidGeneration', sw.context)
  const waitsNew = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA', pageId: 'new' },
    source: { id: 'c2' },
    waitUntil: (p) => waitsNew.push(p)
  })
  assert.strictEqual(waitsNew.length, 1, 'same persisted key queues a no-op disk write')
  assert.ok(vm.runInContext('vapidGeneration', sw.context) > genBefore, 'new pairing page bumps the VAPID generation')
  releaseFetch()
  await Promise.all([...waits401, ...waitsNew])
  assert.strictEqual(sw.clientMessages.filter((m) => m.type === 'dsh-pwa-auth-lost').length, 0, 'stale old-page 401 does not broadcast auth-lost')
  assert.strictEqual(unsubscribed, 0, 'stale old-page 401 does not unsubscribe')
  const stored = sw.cacheStores.get('dsh-mobile-pwa-meta-v1').get('/__dsh_pwa_vapid.json')
  assert.ok(stored, 'same A key remains persisted')
  assert.strictEqual((await stored.clone().json()).vapid, 'AQIDBA')
})

for (const failB of [false, true]) {
  test(`MF-v5-b(${failB ? 'quota-failure' : 'success'}): blocked B write, two new pages send A, persisted key tracks disk then A recovers`, async () => {
    let releaseB
    let bStartedResolve
    const bStarted = new Promise((resolve) => { bStartedResolve = resolve })
    const bGate = new Promise((resolve) => { releaseB = resolve })
    let blockB = false
    const sw = loadSw(async () => new Response('', { status: 404 }), {
      putHook: async (name, key, res) => {
        if (name !== 'dsh-mobile-pwa-meta-v1' || key !== '/__dsh_pwa_vapid.json') return
        if (!blockB) return
        const body = await res.clone().json().catch(() => ({}))
        if (body.vapid !== 'BAUGBw') return
        blockB = false
        bStartedResolve()
        await bGate
        if (failB) throw new Error('QuotaExceededError')
      }
    })
    const waitsA0 = []
    sw.listeners.message({
      data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA', pageId: 'page-a0' },
      waitUntil: (p) => waitsA0.push(p)
    })
    await Promise.all(waitsA0)
    const metaStore = sw.cacheStores.get('dsh-mobile-pwa-meta-v1')
    assert.strictEqual((await metaStore.get('/__dsh_pwa_vapid.json').clone().json()).vapid, 'AQIDBA')
    blockB = true
    const waitsB = []
    sw.listeners.message({
      data: { type: 'dsh-pwa-vapid', vapid: 'BAUGBw', pageId: 'page-b' },
      waitUntil: (p) => waitsB.push(p)
    })
    await bStarted
    const waitsA2 = []
    sw.listeners.message({
      data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA', pageId: 'page-a2' },
      waitUntil: (p) => waitsA2.push(p)
    })
    const waitsA3 = []
    sw.listeners.message({
      data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA', pageId: 'page-a3' },
      waitUntil: (p) => waitsA3.push(p)
    })
    assert.strictEqual(waitsA3.length, 1, 'second new page queues the A write that follows B in FIFO')
    releaseB()
    await Promise.all([...waitsB, ...waitsA2, ...waitsA3])
    const recovered = metaStore.get('/__dsh_pwa_vapid.json')
    assert.ok(recovered, 'queued A write recovers disk after B success or failure')
    assert.strictEqual((await recovered.clone().json()).vapid, 'AQIDBA')
    assert.strictEqual(vm.runInContext('vapidPersistedKey', sw.context), 'AQIDBA', 'persisted key tracks recovered A')

    const swRestart = loadSw(async (req) => {
      const url = typeof req === 'string' ? req : req.url
      if (url === '/pwa/push/subscribe') return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
      return new Response('', { status: 404 })
    }, {
      cacheStores: sw.cacheStores
    })
    const subscribed = []
    swRestart.context.self.registration = {
      pushManager: {
        subscribe: async (opts) => {
          subscribed.push(Array.from(opts.applicationServerKey))
          return { toJSON: () => ({ endpoint: 'https://push.example.test/v5-restart-a', keys: { p256dh: 'p', auth: 'a' } }) }
        }
      }
    }
    const restartWaits = []
    swRestart.listeners.pushsubscriptionchange({ oldSubscription: null, waitUntil: (p) => restartWaits.push(p) })
    await Promise.all(restartWaits)
    assert.deepStrictEqual(subscribed, [[1, 2, 3, 4]], 'cold-start renewal uses automatically recovered A')
  })
}

test('MF-v5-c: known page resend after failed first write does not bump generation and valid 401 still cleans up', async () => {
  let failFirstA = true
  let releaseFetch
  let fetchStartedResolve
  const fetchStarted = new Promise((resolve) => { fetchStartedResolve = resolve })
  const fetchGate = new Promise((resolve) => { releaseFetch = resolve })
  let postCalls = 0
  const sw = loadSw(async (req) => {
    const url = typeof req === 'string' ? req : req.url
    if (url === '/pwa/push/subscribe') {
      postCalls += 1
      if (postCalls === 1) {
        fetchStartedResolve()
        await fetchGate
        return new Response('stale', { status: 401 })
      }
      return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('', { status: 404 })
  }, {
    putHook: async (name, key, res) => {
      if (name !== 'dsh-mobile-pwa-meta-v1' || key !== '/__dsh_pwa_vapid.json') return
      const body = await res.clone().json().catch(() => ({}))
      if (body.vapid !== 'AQIDBA' || !failFirstA) return
      failFirstA = false
      throw new Error('QuotaExceededError')
    }
  })
  const firstWaits = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA', pageId: 'same' },
    source: { id: 'c1' },
    waitUntil: (p) => firstWaits.push(p)
  })
  await Promise.all(firstWaits)
  const metaStore = sw.cacheStores.get('dsh-mobile-pwa-meta-v1')
  assert.strictEqual(metaStore.has('/__dsh_pwa_vapid.json'), false, 'failed first A write leaves no disk key')
  const generationAfterFirst = vm.runInContext('vapidGeneration', sw.context)
  let unsubscribed = 0
  const oldSub = {
    toJSON: () => ({ endpoint: 'https://push.example.test/same-page-resend', keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: async () => { unsubscribed += 1; return true }
  }
  const waits401 = []
  sw.listeners.pushsubscriptionchange({ newSubscription: oldSub, waitUntil: (p) => waits401.push(p) })
  await fetchStarted
  const resendWaits = []
  sw.listeners.message({
    data: { type: 'dsh-pwa-vapid', vapid: 'AQIDBA', pageId: 'same' },
    source: { id: 'c1' },
    waitUntil: (p) => resendWaits.push(p)
  })
  await Promise.all(resendWaits)
  assert.strictEqual(vm.runInContext('vapidGeneration', sw.context), generationAfterFirst, 'same known page resend never bumps generation')
  assert.strictEqual((await metaStore.get('/__dsh_pwa_vapid.json').clone().json()).vapid, 'AQIDBA', 'same-page retry restores disk A')
  releaseFetch()
  await Promise.all(waits401)
  assert.strictEqual(metaStore.has('/__dsh_pwa_vapid.json'), false, 'valid 401 clears the retried disk key')
  assert.strictEqual(sw.clientMessages.filter((m) => m.type === 'dsh-pwa-auth-lost').length, 1, 'valid 401 still broadcasts auth-lost once')
  assert.strictEqual(unsubscribed, 1, 'valid 401 still unsubscribes once')
})

function makeDeferredGate() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}
async function settleEventLoop(turns) {
  for (let i = 0; i < (turns || 1); i += 1) await new Promise((resolve) => setImmediate(resolve))
}

test('sw: bounded fetch pools enforce exact concurrency caps for fetchMissingDirect, fetchMissingDelta, and prewarmImmutableUrls', async () => {
  // 1. fetchMissingDirect: 12 missing parts (30 total, 18 cached, delta unavailable -> direct fallback), cap 3
  {
    const ids = Array.from({ length: 30 }, (_, i) => 'direct-pkg-' + String(i).padStart(2, '0'))
    const entries = ids.map((id, i) => {
      const rev = (i + 1).toString(16).padStart(8, '0')
      return { id, rev, url: 'plugins/??' + id + '/client.js&rev=' + rev }
    })
    const comboPath = '/plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=d1d1e2e2'
    const comboUrl = ORIGIN + comboPath
    const manifest = {
      rev: 'g-bench-direct',
      entries,
      batches: [{ phase: 'application', url: comboPath, rev: 'd1d1e2e2', entries: ids }]
    }
    const parts = Object.fromEntries(ids.map((id) => [id, '/*' + id + '*/']))
    const gate = makeDeferredGate()
    let inFlight = 0
    let maxInFlight = 0
    let directCalls = 0
    let markReached
    const reachedCap = new Promise((resolve) => { markReached = resolve })
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      if (u === ORIGIN + '/lan-gate/plugin-delta') return new Response('unavailable', { status: 503 })
      const m = u.match(/\/plugins\/\?\?([^/]+)\/client\.js&rev=([0-9a-f]{8})$/)
      if (m) {
        directCalls += 1
        inFlight += 1
        if (inFlight > maxInFlight) maxInFlight = inFlight
        if (inFlight === 3) markReached()
        try {
          await gate.promise
          return new Response(parts[m[1]], { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
        } finally {
          inFlight -= 1
        }
      }
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    })
    await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
    for (const entry of entries.slice(0, 18)) {
      await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev, new Response(parts[entry.id], { headers: { 'Content-Type': 'text/javascript' } }))
    }
    const pending = dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' })
    await reachedCap
    await settleEventLoop(2)
    assert.strictEqual(directCalls, 3, 'fetchMissingDirect starts exactly cap 3 fetches before releasing the gate')
    assert.strictEqual(inFlight, 3, 'fetchMissingDirect keeps exactly cap 3 fetches in flight')
    assert.strictEqual(maxInFlight, 3, 'fetchMissingDirect peak concurrency stays within cap 3 (maxInFlight=' + maxInFlight + ')')
    gate.resolve()
    const res = await pending.waitUntilDone()
    assert.strictEqual(await res.text(), ids.map((id) => parts[id]).join('\n;\n'))
    assert.strictEqual(directCalls, 12, 'all 12 missing parts fetched directly')
    assert.strictEqual(maxInFlight, 3, 'fetchMissingDirect peak concurrency remains exactly cap 3 after release')
    for (const entry of entries) {
      const cached = await pluginCache.match(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev)
      assert.ok(cached, entry.id + ' is cached after fetchMissingDirect completes')
      assert.strictEqual(await cached.text(), parts[entry.id], entry.id + ' cached bytes match fetched part')
    }
  }

  // 2. fetchMissingDelta: 16 delta chunks (256 entries with <=200-char IDs and long hex revs exceeding 8KB per chunk), cap 2
  {
    const pad = 'x'.repeat(184)
    const revPad = 'a'.repeat(248)
    const ids = Array.from({ length: 256 }, (_, i) => '@scope/' + pad + '-' + String(i).padStart(3, '0'))
    const entries = ids.map((id, i) => {
      const rev = revPad + (i + 1).toString(16).padStart(8, '0')
      return { id, rev, url: 'plugins/??' + id + '/client.js&rev=' + rev }
    })
    const comboPath = '/plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=f1f2f3f4'
    const comboUrl = ORIGIN + comboPath
    const manifest = {
      rev: 'g-bench-delta',
      entries,
      batches: [{ phase: 'application', url: comboPath, rev: 'f1f2f3f4', entries: ids }]
    }
    const parts = Object.fromEntries(ids.map((id, i) => [id, '/*d' + i + '*/']))
    const gate = makeDeferredGate()
    let inFlight = 0
    let maxInFlight = 0
    let deltaCalls = 0
    let markReached
    const reachedCap = new Promise((resolve) => { markReached = resolve })
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      if (u === ORIGIN + '/lan-gate/plugin-delta') {
        deltaCalls += 1
        inFlight += 1
        if (inFlight > maxInFlight) maxInFlight = inFlight
        if (inFlight === 2) markReached()
        try {
          const requested = JSON.parse(await req.text())
          await gate.promise
          return partsResponse(requested, requested.map((e) => parts[e.id]))
        } finally {
          inFlight -= 1
        }
      }
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    })
    await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    const pending = dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' })
    await reachedCap
    await settleEventLoop(2)
    assert.strictEqual(deltaCalls, 2, 'fetchMissingDelta starts exactly cap 2 delta chunks before releasing the gate')
    assert.strictEqual(inFlight, 2, 'fetchMissingDelta keeps exactly cap 2 delta chunks in flight')
    assert.strictEqual(maxInFlight, 2, 'fetchMissingDelta peak concurrency stays within cap 2 (maxInFlight=' + maxInFlight + ')')
    gate.resolve()
    const res = await pending.waitUntilDone()
    assert.strictEqual(await res.text(), ids.map((id) => parts[id]).join('\n;\n'))
    assert.ok(deltaCalls >= 12, 'expected >= 12 delta chunks, got ' + deltaCalls)
    assert.strictEqual(maxInFlight, 2, 'fetchMissingDelta peak concurrency remains exactly cap 2 after release')
    const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
    for (const entry of entries) {
      const cached = await pluginCache.match(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev)
      assert.ok(cached, entry.id + ' delta part is cached')
      assert.strictEqual(await cached.text(), parts[entry.id], entry.id + ' delta part bytes match')
    }
  }

  // 3. prewarmImmutableUrls: 18 non-combo assets + 3 SWR paths, cap 2
  {
    const assetPaths = Array.from({ length: 18 }, (_, i) => '/assets/chunk-' + String(i).padStart(2, '0') + '-Abc12345.js')
    const links = assetPaths.map((p) => '<link rel="preload" as="script" href="' + p + '">').join('')
    const manifest = {
      rev: 'g-bench-prewarm',
      entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
      batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
    }
    const html = manifestHtml(manifest, links)
    const gate = makeDeferredGate()
    let inFlight = 0
    let maxInFlight = 0
    let prewarmCalls = 0
    let markReached
    const reachedCap = new Promise((resolve) => { markReached = resolve })
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      prewarmCalls += 1
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      if (inFlight === 2) markReached()
      try {
        await gate.promise
        const ct = u.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8'
        return new Response('/*ok*/', { status: 200, headers: { 'Content-Type': ct } })
      } finally {
        inFlight -= 1
      }
    })
    const pending = dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
    await reachedCap
    await settleEventLoop(2)
    assert.strictEqual(prewarmCalls, 2, 'prewarmImmutableUrls starts exactly cap 2 fetches before releasing the gate')
    assert.strictEqual(inFlight, 2, 'prewarmImmutableUrls keeps exactly cap 2 fetches in flight')
    assert.strictEqual(maxInFlight, 2, 'prewarmImmutableUrls peak concurrency stays within cap 2 (maxInFlight=' + maxInFlight + ')')
    gate.resolve()
    await pending.waitUntilDone()
    assert.ok(prewarmCalls >= 18, 'expected >= 18 prewarm asset fetches, got ' + prewarmCalls)
    assert.strictEqual(maxInFlight, 2, 'prewarmImmutableUrls peak concurrency remains exactly cap 2 after release')
    const runtimeCache = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
    for (const p of assetPaths) {
      assert.ok(await runtimeCache.match(ORIGIN + p), p + ' cached by prewarm')
    }
    const shellCache = await sw.caches.open('dsh-mobile-pwa-shell-v8')
    for (const p of ['/pwa/app.css', '/pwa/touch-gestures.js', '/pwa/direct-client.js']) {
      assert.ok(await shellCache.match(ORIGIN + p), p + ' SWR path cached by prewarm')
    }
  }
})

test('sw: prewarmImmutableUrls opens SHELL_CACHE and RUNTIME_CACHE at most once per run', async () => {
  const assetPaths = Array.from({ length: 12 }, (_, i) => `/assets/mod-${String(i).padStart(2, '0')}-Abc12345.js`)
  const links = assetPaths.map((p) => `<link rel="preload" as="script" href="${p}">`).join('')
  const manifest = {
    rev: 'g-hoist-open',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = manifestHtml(manifest, links)
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    const ct = u.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8'
    return new Response('/*asset*/', { status: 200, headers: { 'Content-Type': ct } })
  })
  const openCounts = {}
  const origOpen = sw.caches.open
  sw.caches.open = async (name) => {
    openCounts[name] = (openCounts[name] || 0) + 1
    return origOpen(name)
  }
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  assert.strictEqual(openCounts['dsh-mobile-pwa-runtime-v4'], 1, 'RUNTIME_CACHE opened exactly once across 12 assets')
  assert.strictEqual(openCounts['dsh-mobile-pwa-shell-v8'], 1, 'SHELL_CACHE opened exactly once across 3 SWR assets')
})

test('sw: bounded pools halt remaining queued items on pairingEpoch change, 409 mismatch, 401 revocation, and MAX_PLUGIN_BATCH_BYTES overflow', async () => {
  // 1. pairingEpoch change mid-batch in fetchMissingDirect halts remaining items and avoids partial cache leaks
  {
    const ids = Array.from({ length: 18 }, (_, i) => 'epoch-pkg-' + String(i).padStart(2, '0'))
    const entries = ids.map((id, i) => {
      const rev = (i + 1).toString(16).padStart(8, '0')
      return { id, rev, url: 'plugins/??' + id + '/client.js&rev=' + rev }
    })
    const comboPath = '/plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=e1e2e3e4'
    const comboUrl = ORIGIN + comboPath
    const manifest = {
      rev: 'g-edge-epoch',
      entries,
      batches: [{ phase: 'application', url: comboPath, rev: 'e1e2e3e4', entries: ids }]
    }
    const gate = makeDeferredGate()
    let inFlight = 0
    let partCalls = 0
    let markReached
    const reachedCap = new Promise((resolve) => { markReached = resolve })
    let sw
    sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      if (u === ORIGIN + '/lan-gate/plugin-delta') return new Response('unavailable', { status: 503 })
      if (u.includes('/plugins/??epoch-pkg-')) {
        partCalls += 1
        inFlight += 1
        if (inFlight === 3) markReached()
        try {
          await gate.promise
          return new Response('/*part*/', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
        } finally {
          inFlight -= 1
        }
      }
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    })
    await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
    for (const entry of entries.slice(0, 10)) {
      await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev, new Response('/*cached*/', { headers: { 'Content-Type': 'text/javascript' } }))
    }
    // 8 missing > 40% of 18? Use 11 cached so 7 missing (7/18 = 38.8% <= 40%) -> partial direct fallback
    await pluginCache.put(ORIGIN + '/plugins/??' + entries[10].id + '/client.js&rev=' + entries[10].rev, new Response('/*cached*/', { headers: { 'Content-Type': 'text/javascript' } }))
    const pending = dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' })
    await reachedCap
    await settleEventLoop(2)
    assert.strictEqual(partCalls, 3, 'fetchMissingDirect starts exactly cap 3 fetches before revocation')
    await sw.context.notifyAuthLost()
    gate.resolve()
    const res = await pending.waitUntilDone()
    assert.strictEqual(res.status, 401, 'stale pairingEpoch returns 401 staleAuthResponse')
    assert.ok(partCalls <= 3, 'remaining queued parts halted after pairingEpoch change (partCalls=' + partCalls + ')')
    assert.strictEqual(sw.cacheStores.has('dsh-mobile-pwa-plugins-v1'), false, 'no partial cache writes leaked after epoch change')
  }

  // 2. Concurrent 409 mismatches in fetchMissingDelta halt queued chunks and trigger shell recheck once
  {
    const pad = 'm'.repeat(184)
    const revPad = 'b'.repeat(248)
    const ids = Array.from({ length: 180 }, (_, i) => '@scope/' + pad + '-' + String(i).padStart(3, '0'))
    const entries = ids.map((id, i) => {
      const rev = revPad + (i + 1).toString(16).padStart(8, '0')
      return { id, rev, url: 'plugins/??' + id + '/client.js&rev=' + rev }
    })
    const comboPath = '/plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=40904090'
    const comboUrl = ORIGIN + comboPath
    const manifest = {
      rev: 'g-edge-409',
      entries,
      batches: [{ phase: 'application', url: comboPath, rev: '40904090', entries: ids }]
    }
    const gate = makeDeferredGate()
    let deltaCalls = 0
    let inFlight = 0
    let markReached
    const reachedCap = new Promise((resolve) => { markReached = resolve })
    let revalCalls = 0
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') {
        if (req && req.headers && typeof req.headers.get === 'function' && req.headers.get('x-dsh-sw-revalidate') === '1') {
          revalCalls += 1
          return new Response(null, { status: 304, headers: { ETag: 'W/"409"' } })
        }
        return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"409"' } })
      }
      if (u === ORIGIN + '/lan-gate/plugin-delta') {
        deltaCalls += 1
        inFlight += 1
        if (inFlight === 2) markReached()
        try {
          await gate.promise
          return new Response(JSON.stringify({ ok: false, reason: 'not-in-manifest' }), { status: 409, headers: { 'Content-Type': 'application/json' } })
        } finally {
          inFlight -= 1
        }
      }
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    })
    await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    revalCalls = 0
    deltaCalls = 0
    const pending = dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' })
    await reachedCap
    await settleEventLoop(2)
    assert.strictEqual(deltaCalls, 2, 'fetchMissingDelta starts exactly cap 2 chunks before 409')
    gate.resolve()
    const res = await pending.waitUntilDone()
    assert.strictEqual(res.status, 409, '409 mismatch returns 409')
    assert.ok(deltaCalls <= 2, 'queued delta chunks halted on 409 (deltaCalls=' + deltaCalls + ')')
    assert.strictEqual(revalCalls, 1, 'concurrent 409s trigger triggerShellRecheck at most once')
    assert.strictEqual(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), false, '409 never triggers auth loss')
  }

  // 3. Concurrent 401 revocations in prewarmImmutableUrls halt queued URLs and broadcast auth-lost once
  {
    const assetPaths = Array.from({ length: 18 }, (_, i) => `/assets/revoked-${String(i).padStart(2, '0')}-Abc12345.js`)
    const links = assetPaths.map((p) => `<link rel="preload" as="script" href="${p}">`).join('')
    const manifest = {
      rev: 'g-edge-401',
      entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
      batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
    }
    const html = manifestHtml(manifest, links)
    const gate = makeDeferredGate()
    let assetCalls = 0
    let inFlight = 0
    let markReached
    const reachedCap = new Promise((resolve) => { markReached = resolve })
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      assetCalls += 1
      inFlight += 1
      if (inFlight === 2) markReached()
      try {
        await gate.promise
        return new Response('revoked', { status: 401, headers: { 'X-DSH-Auth-Lost': '1' } })
      } finally {
        inFlight -= 1
      }
    })
    const pending = dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
    await reachedCap
    await settleEventLoop(2)
    assert.strictEqual(assetCalls, 2, 'prewarmImmutableUrls starts exactly cap 2 fetches before 401')
    gate.resolve()
    await pending.waitUntilDone()
    const authLostMsgs = sw.clientMessages.filter((m) => m.type === 'dsh-pwa-auth-lost')
    assert.strictEqual(authLostMsgs.length, 1, 'concurrent 401s trigger notifyAuthLost exactly once')
    assert.ok(assetCalls <= 2, 'remaining queued prewarm assets halted on 401 (assetCalls=' + assetCalls + ')')
    assert.strictEqual(sw.cacheStores.has('dsh-mobile-pwa-runtime-v4'), false, 'RUNTIME_CACHE cleared on auth loss')
  }

  // 4. MAX_PLUGIN_BATCH_BYTES overflow in fetchMissingDirect halts remaining queued items and returns 502
  {
    const ids = Array.from({ length: 30 }, (_, i) => 'big-pkg-' + String(i).padStart(2, '0'))
    const entries = ids.map((id, i) => {
      const rev = (i + 1).toString(16).padStart(8, '0')
      return { id, rev, url: 'plugins/??' + id + '/client.js&rev=' + rev }
    })
    const comboPath = '/plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=b1b2b3b4'
    const comboUrl = ORIGIN + comboPath
    const manifest = {
      rev: 'g-edge-big',
      entries,
      batches: [{ phase: 'application', url: comboPath, rev: 'b1b2b3b4', entries: ids }]
    }
    function fakeCachedPart(buffer) {
      const headers = {
        get: (name) => String(name).toLowerCase() === 'content-type' ? 'text/javascript; charset=utf-8' : null
      }
      return { ok: true, status: 200, headers, body: null, async arrayBuffer() { return buffer } }
    }
    const nearBudget = new ArrayBuffer(15 * 1024 * 1024)
    const emptyPart = new ArrayBuffer(0)
    const bigPayload = new Uint8Array(10 * 1024 * 1024)
    bigPayload.fill(32)
    const gate = makeDeferredGate()
    let inFlight = 0
    let partCalls = 0
    let markReached
    const reachedCap = new Promise((resolve) => { markReached = resolve })
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      if (u === ORIGIN + '/lan-gate/plugin-delta') return new Response('unavailable', { status: 503 })
      if (u.includes('/plugins/??big-pkg-')) {
        partCalls += 1
        inFlight += 1
        if (inFlight === 3) markReached()
        try {
          await gate.promise
          return new Response(bigPayload, { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' } })
        } finally {
          inFlight -= 1
        }
      }
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    })
    await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
    for (let i = 0; i < 18; i += 1) {
      const entry = entries[i]
      const buffer = i < 3 ? nearBudget : emptyPart
      await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev, fakeCachedPart(buffer))
    }
    const pending = dispatchFetch(sw, { method: 'GET', url: comboUrl, mode: 'cors' })
    await reachedCap
    await settleEventLoop(2)
    assert.strictEqual(partCalls, 3, 'fetchMissingDirect starts exactly cap 3 fetches before byte overflow')
    gate.resolve()
    const res = await pending.waitUntilDone()
    assert.strictEqual(res.status, 502, 'MAX_PLUGIN_BATCH_BYTES overflow returns 502')
    assert.ok(partCalls <= 3, 'remaining queued parts halted on byte budget overflow (partCalls=' + partCalls + ')')
    const runtimeCache = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
    assert.strictEqual(await runtimeCache.match(comboUrl), undefined, 'oversized combo is not cached')
  }
})

test('sw: early stale and mismatch exits converge started plugin stores without event.waitUntil', async () => {
  // 1. stale revocation: gated storePromise must settle before stale exit, and revocation leaves no PLUGIN_CACHE writeback
  {
    const ids = Array.from({ length: 30 }, (_, i) => 'store-pkg-' + String(i).padStart(2, '0'))
    const entries = ids.map((id, i) => {
      const rev = (i + 1).toString(16).padStart(8, '0')
      return { id, rev, url: 'plugins/??' + id + '/client.js&rev=' + rev }
    })
    const comboPath = '/plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=57a1e001'
    const comboUrl = ORIGIN + comboPath
    const manifest = {
      rev: 'g-converge-stale',
      entries,
      batches: [{ phase: 'application', url: comboPath, rev: '57a1e001', entries: ids }]
    }
    const parts = Object.fromEntries(ids.map((id) => [id, '/*' + id + '*/']))
    const revocationGate = makeDeferredGate()
    const storeGate = makeDeferredGate()
    let markStorePutStarted
    const storePutStarted = new Promise((resolve) => { markStorePutStarted = resolve })
    const putState = { finished: 0 }
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      if (u === ORIGIN + '/lan-gate/plugin-delta') return new Response('unavailable', { status: 503 })
      const m = u.match(/\/plugins\/\?\?(store-pkg-\d{2})\/client\.js&rev=[0-9a-f]{8}$/)
      if (m) {
        if (m[1] === 'store-pkg-18') return new Response(parts[m[1]], { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
        await revocationGate.promise
        if (m[1] === 'store-pkg-19') {
          return new Response('revoked', { status: 401, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } })
        }
        return new Response('unavailable', { status: 503, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } })
      }
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    })
    await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
    for (const entry of entries.slice(0, 18)) {
      await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev, new Response(parts[entry.id], { headers: { 'Content-Type': 'text/javascript' } }))
    }
    const origOpen = sw.caches.open
    sw.caches.open = async (name) => {
      const cache = await origOpen(name)
      if (name !== 'dsh-mobile-pwa-plugins-v1') return cache
      return {
        match: (...args) => cache.match(...args),
        put: async (key, res) => {
          const k = typeof key === 'string' ? key : key.url
          if (k.includes('/plugins/??store-pkg-')) {
            if (putState.finished === 0) markStorePutStarted()
            await storeGate.promise
            const out = await cache.put(key, res)
            putState.finished += 1
            return out
          }
          return cache.put(key, res)
        },
        delete: (...args) => cache.delete(...args),
        keys: (...args) => cache.keys(...args),
        addAll: (...args) => cache.addAll(...args)
      }
    }
    let settled = false
    const pending = dispatchFetchEvent(sw, { method: 'GET', url: comboUrl, mode: 'cors' }, { waitUntil: undefined })
    pending.then(() => { settled = true }, () => { settled = true })
    await storePutStarted
    revocationGate.resolve()
    let sawAuthLost = false
    for (let i = 0; i < 50; i += 1) {
      if (sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost')) {
        sawAuthLost = true
        break
      }
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.ok(sawAuthLost, '401 revocation broadcasts auth-lost')
    await settleEventLoop(4)
    assert.strictEqual(settled, false, 'stale exit waits for the gated storePromise before returning')
    assert.strictEqual(putState.finished, 0, 'PLUGIN_CACHE write is still gated')
    assert.strictEqual(sw.cacheStores.has('dsh-mobile-pwa-plugins-v1'), false, 'revocation cleared PLUGIN_CACHE')
    storeGate.resolve()
    const res = await pending
    assert.strictEqual(res.status, 401, 'stale pairingEpoch returns 401')
    await res.text()
    assert.strictEqual(putState.finished, 1, 'started storePromise converged before stale return')
    assert.strictEqual(sw.cacheStores.has('dsh-mobile-pwa-plugins-v1'), false, 'stale revocation leaves no PLUGIN_CACHE writeback after convergence')
  }

  // 2. mismatch: gated storePromise must settle before mismatch exit
  {
    const ids = Array.from({ length: 30 }, (_, i) => 'store-pkg-' + String(i).padStart(2, '0'))
    const entries = ids.map((id, i) => {
      const rev = (i + 1).toString(16).padStart(8, '0')
      return { id, rev, url: 'plugins/??' + id + '/client.js&rev=' + rev }
    })
    const comboPath = '/plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=57a1e002'
    const comboUrl = ORIGIN + comboPath
    const manifest = {
      rev: 'g-converge-mismatch',
      entries,
      batches: [{ phase: 'application', url: comboPath, rev: '57a1e002', entries: ids }]
    }
    const parts = Object.fromEntries(ids.map((id) => [id, '/*' + id + '*/']))
    const mismatchGate = makeDeferredGate()
    const storeGate = makeDeferredGate()
    let markStorePutStarted
    const storePutStarted = new Promise((resolve) => { markStorePutStarted = resolve })
    let markBlocked
    const blockedReady = new Promise((resolve) => { markBlocked = resolve })
    let markReturned
    const allReturned = new Promise((resolve) => { markReturned = resolve })
    const putState = { finished: 0 }
    let inFlight = 0
    let maxInFlight = 0
    let missingCalls = 0
    let blockSignaled = false
    let returnSignaled = false
    const noteState = () => {
      if (!blockSignaled && missingCalls >= 4 && inFlight === 3) {
        blockSignaled = true
        markBlocked()
      }
      if (!returnSignaled && missingCalls >= 4 && inFlight === 0) {
        returnSignaled = true
        markReturned()
      }
    }
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      if (u === ORIGIN + '/lan-gate/plugin-delta') return new Response('unavailable', { status: 503 })
      const m = u.match(/\/plugins\/\?\?(store-pkg-\d{2})\/client\.js&rev=[0-9a-f]{8}$/)
      if (m) {
        missingCalls += 1
        inFlight += 1
        if (inFlight > maxInFlight) maxInFlight = inFlight
        noteState()
        try {
          if (m[1] === 'store-pkg-18') {
            return new Response(parts[m[1]], { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
          }
          await mismatchGate.promise
          return new Response(JSON.stringify({ ok: false, reason: 'manifest-mismatch' }), { status: 409, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })
        } finally {
          inFlight -= 1
          noteState()
        }
      }
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    })
    await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
    for (const entry of entries.slice(0, 18)) {
      await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev, new Response(parts[entry.id], { headers: { 'Content-Type': 'text/javascript' } }))
    }
    const origOpen = sw.caches.open
    sw.caches.open = async (name) => {
      const cache = await origOpen(name)
      if (name !== 'dsh-mobile-pwa-plugins-v1') return cache
      return {
        match: (...args) => cache.match(...args),
        put: async (key, res) => {
          const k = typeof key === 'string' ? key : key.url
          if (k.includes('/plugins/??store-pkg-')) {
            if (putState.finished === 0) markStorePutStarted()
            await storeGate.promise
            const out = await cache.put(key, res)
            putState.finished += 1
            return out
          }
          return cache.put(key, res)
        },
        delete: (...args) => cache.delete(...args),
        keys: (...args) => cache.keys(...args),
        addAll: (...args) => cache.addAll(...args)
      }
    }
    let settled = false
    const pending = dispatchFetchEvent(sw, { method: 'GET', url: comboUrl, mode: 'cors' }, { waitUntil: undefined })
    pending.then(() => { settled = true }, () => { settled = true })
    await Promise.all([storePutStarted, blockedReady])
    assert.strictEqual(inFlight, 3, 'mismatch test holds cap 3 fetches in flight')
    assert.strictEqual(maxInFlight, 3, 'mismatch test peak stays within cap 3')
    assert.strictEqual(missingCalls, 4, 'one worker starts one queued part while peers stay blocked')
    mismatchGate.resolve()
    await allReturned
    await settleEventLoop(4)
    assert.strictEqual(missingCalls, 4, 'no further parts start after mismatch')
    assert.strictEqual(settled, false, 'mismatch exit waits for the gated storePromise before returning')
    assert.strictEqual(putState.finished, 0, 'PLUGIN_CACHE write is still gated')
    storeGate.resolve()
    const res = await pending
    assert.strictEqual(res.status, 409, 'mismatch returns 409')
    await res.text()
    assert.strictEqual(putState.finished, 1, 'started storePromise converged before mismatch return')
    const cached = await pluginCache.match(ORIGIN + '/plugins/??' + entries[18].id + '/client.js&rev=' + entries[18].rev)
    assert.ok(cached, 'converged mismatch-path store wrote the valid part')
    assert.strictEqual(await cached.text(), parts[entries[18].id], 'stored part bytes match')
  }
})

test('sw: delta byte-budget overflow converges its started storePromise without event.waitUntil', async () => {
  function fakeCachedPart(buffer) {
    const headers = {
      get: (name) => String(name).toLowerCase() === 'content-type' ? 'text/javascript; charset=utf-8' : null
    }
    return { ok: true, status: 200, headers, body: null, async arrayBuffer() { return buffer } }
  }
  const medium = new ArrayBuffer(9 * 1024 * 1024)
  const entries = Array.from({ length: 8 }, (_, i) => ({
    id: 'batch-' + i,
    rev: (i + 1).toString(16).padStart(8, '0'),
    url: 'plugins/??batch-' + i + '/client.js&rev=' + (i + 1).toString(16).padStart(8, '0')
  }))
  const comboPath = '/plugins/??' + entries.map((e) => e.id + '/client.js').join(',') + '&rev=abc00003'
  const comboUrl = ORIGIN + comboPath
  const manifest = {
    rev: 'g-converge-delta-budget',
    entries,
    batches: [{ phase: 'application', url: comboPath, rev: 'abc00003', entries: entries.map((e) => e.id) }]
  }
  const missing3 = entries.slice(5)
  const partLen = 2 * 1024 * 1024
  const deltaBody = new Uint8Array(partLen * 3 + 6)
  deltaBody[partLen] = 10
  deltaBody[partLen + 1] = 59
  deltaBody[partLen + 2] = 10
  deltaBody[partLen * 2 + 3] = 10
  deltaBody[partLen * 2 + 4] = 59
  deltaBody[partLen * 2 + 5] = 10
  let deltaCalls = 0
  let comboGets = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (u === ORIGIN + '/lan-gate/plugin-delta') {
      deltaCalls += 1
      return new Response(deltaBody, {
        status: 200,
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'X-DSH-Part-Meta': JSON.stringify(missing3.map((e) => ({ id: e.id, rev: e.rev }))),
          'X-DSH-Part-Lengths': [partLen, partLen, partLen].join(',')
        }
      })
    }
    if (u === comboUrl) {
      comboGets += 1
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  })
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  for (const entry of entries.slice(0, 5)) {
    await pluginCache.put(ORIGIN + '/plugins/??' + entry.id + '/client.js&rev=' + entry.rev, fakeCachedPart(medium))
  }
  const storeGate = makeDeferredGate()
  let markStorePutStarted
  const storePutStarted = new Promise((resolve) => { markStorePutStarted = resolve })
  const putState = { calls: 0, finished: 0 }
  const origOpen = sw.caches.open
  sw.caches.open = async (name) => {
    const cache = await origOpen(name)
    if (name !== 'dsh-mobile-pwa-plugins-v1') return cache
    return {
      match: (...args) => cache.match(...args),
      put: async (key, res) => {
        const k = typeof key === 'string' ? key : key.url
        if (k.includes('/plugins/??batch-')) {
          putState.calls += 1
          if (putState.calls === 1) markStorePutStarted()
          await storeGate.promise
          const out = await cache.put(key, res)
          putState.finished += 1
          return out
        }
        return cache.put(key, res)
      },
      delete: (...args) => cache.delete(...args),
      keys: (...args) => cache.keys(...args),
      addAll: (...args) => cache.addAll(...args)
    }
  }
  let settled = false
  const pending = dispatchFetchEvent(sw, { method: 'GET', url: comboUrl, mode: 'cors' }, { waitUntil: undefined })
  pending.then(() => { settled = true }, () => { settled = true })
  await storePutStarted
  await settleEventLoop(6)
  assert.strictEqual(deltaCalls, 1, 'one delta chunk is requested')
  assert.strictEqual(settled, false, 'delta tooLarge exit waits for its gated storePromise before returning')
  assert.strictEqual(putState.finished, 0, 'delta chunk writes are still gated')
  storeGate.resolve()
  const res = await pending
  assert.strictEqual(res.status, 502, 'delta byte-budget overflow returns 502')
  await res.text()
  assert.strictEqual(putState.calls, 3, 'all delta chunk parts reach the cache put path')
  assert.strictEqual(putState.finished, 3, 'delta storePromise fully converged before overflow return')
  assert.strictEqual(comboGets, 0, 'no oversized whole-combo fallback is issued')
})

test('sw: an in-flight prewarm 401 in the same pairing epoch still triggers auth-loss after a newer document commits', async () => {
  const manifestA = {
    rev: 'g-prewarm-epoch-a',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const manifestC = Object.assign({}, manifestA, { rev: 'g-prewarm-epoch-c' })
  const revokedAsset = '/assets/late-revoked-Abcd1234.js'
  const htmlA = manifestHtml(manifestA, '<link rel="preload" as="script" href="' + revokedAsset + '">')
  const htmlC = manifestHtml(manifestC)
  const revokedUrl = ORIGIN + revokedAsset
  const releaseGate = makeDeferredGate()
  let markPrewarmStarted
  const prewarmStarted = new Promise((resolve) => { markPrewarmStarted = resolve })
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/?__dsh_pwa_retry=1') {
      return new Response(htmlC, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"prewarm-epoch-c"' } })
    }
    if (u === ORIGIN + '/') {
      return new Response(htmlA, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"prewarm-epoch-a"' } })
    }
    if (u === revokedUrl) {
      markPrewarmStarted()
      await releaseGate.promise
      return new Response('unauthorized', { status: 401, headers: { 'Content-Type': 'text/plain' } })
    }
    if (u.includes('/plugins/') || u.startsWith(ORIGIN + '/assets/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }
    return new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  }, { autoWarmReady: false })
  const navA = dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  const navARes = await navA
  assert.strictEqual(navARes.status, 200)
  await navARes.text()
  await settleEventLoop(6)
  sw.signalWarmReady()
  await prewarmStarted
  const retryPending = dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/?__dsh_pwa_retry=1', mode: 'navigate' })
  const retry = await retryPending
  assert.strictEqual(retry.status, 200)
  await retry.text()
  sw.signalWarmReady()
  await retryPending.waitUntilDone()
  await settleEventLoop(6)
  const navCache = await sw.caches.open('dsh-mobile-pwa-nav-v6')
  const committedC = await navCache.match('/__dsh_app_shell__')
  assert.ok(committedC, 'the newer retry document committed in the same pairing epoch')
  assert.strictEqual(committedC.headers.get('etag'), 'W/"prewarm-epoch-c"')
  assert.ok(sw.cacheStores.has('dsh-mobile-pwa-runtime-v4'), 'caches are intact before the stale prewarm 401 arrives')
  releaseGate.resolve()
  await navA.waitUntilDone()
  assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), 'the in-flight prewarm 401 still broadcasts auth-lost')
  assert.strictEqual(sw.cacheStores.has('dsh-mobile-pwa-nav-v6'), false, 'the in-flight prewarm 401 still clears NAV_CACHE')
  assert.strictEqual(sw.cacheStores.has('dsh-mobile-pwa-runtime-v4'), false, 'the in-flight prewarm 401 still clears RUNTIME_CACHE')
  assert.strictEqual(sw.cacheStores.has('dsh-mobile-pwa-shell-v8'), false, 'the in-flight prewarm 401 still clears SHELL_CACHE')
})

test('sw: bounded pool records the first worker error, halts new items, and waits for in-flight workers to settle', async () => {
  const sw = loadSw(async () => new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } }))
  const releaseWorkerA = makeDeferredGate()
  let markAStarted
  const aStarted = new Promise((resolve) => { markAStarted = resolve })
  const started = []
  let unhandledRejection
  const recordRejection = (reason) => { unhandledRejection = reason }
  process.on('unhandledRejection', recordRejection)
  try {
    const poolPromise = sw.context.runBoundedPool([0, 1, 2, 3, 4, 5], 3, () => false, async (item) => {
      started.push(item)
      if (item === 0) {
        markAStarted()
        await releaseWorkerA.promise
        return
      }
      if (item === 1) throw new Error('worker-b-failed')
    })
    let poolSettled = false
    poolPromise.then(() => { poolSettled = true }, () => { poolSettled = true })
    await aStarted
    await settleEventLoop(6)
    assert.deepStrictEqual(started.slice(0, 3).sort(), [0, 1, 2], 'only the initial worker wave starts before the failure')
    assert.strictEqual(poolSettled, false, 'the pool does not reject while worker A is still running')
    assert.ok(started.indexOf(3) === -1, 'worker C does not start item 3 after worker B failed')
    assert.strictEqual(unhandledRejection, undefined, 'failure rejection is not unhandled while worker A runs')
    releaseWorkerA.resolve()
    await assert.rejects(poolPromise, /worker-b-failed/)
    assert.strictEqual(poolSettled, true, 'the pool settles after worker A completes')
    assert.deepStrictEqual(started.slice(0, 3).sort(), [0, 1, 2], 'no queued item starts after the pool halts')
    assert.strictEqual(unhandledRejection, undefined, 'the first error is reported through the pool rejection')
  } finally {
    process.removeListener('unhandledRejection', recordRejection)
  }
})

test('sw: a stop-predicate error halts the bounded pool and waits for running workers before rejecting', async () => {
  const sw = loadSw(async () => new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } }))
  const releaseWorker = makeDeferredGate()
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  const workerItems = []
  let stopCalls = 0
  const poolPromise = sw.context.runBoundedPool([0, 1, 2, 3, 4], 2, () => {
    stopCalls += 1
    if (stopCalls === 3) throw new Error('stop-predicate-failed')
    return false
  }, async (item) => {
    workerItems.push(item)
    if (item === 0) {
      markStarted()
      await releaseWorker.promise
    }
  })
  let poolSettled = false
  poolPromise.then(() => { poolSettled = true }, () => { poolSettled = true })
  await started
  await settleEventLoop(6)
  assert.deepStrictEqual(workerItems.slice().sort(), [0, 1], 'the stop-predicate error prevents any queued item from starting')
  assert.strictEqual(poolSettled, false, 'the pool waits for the in-flight worker before rejecting')
  releaseWorker.resolve()
  await assert.rejects(poolPromise, /stop-predicate-failed/)
  assert.deepStrictEqual(workerItems.slice().sort(), [0, 1], 'no queued item starts after the stop predicate threw')
})

test('sw: a shared fetch rejection still converges queued plugin storePromise writes before propagating', async () => {
  // 1. fetchMissingDirect: worker A wrote a store, worker B's shared part fetch rejects
  {
    const entryA = { id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }
    const entryB = { id: 'pkg-b', rev: 'bbbb2222', url: 'plugins/??pkg-b/client.js&rev=bbbb2222' }
    const entryC = { id: 'pkg-c', rev: 'cccc3333', url: 'plugins/??pkg-c/client.js&rev=cccc3333' }
    const manifest = {
      rev: 'g-throw-direct',
      entries: [entryA, entryB, entryC],
      batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js,pkg-b/client.js,pkg-c/client.js&rev=d0d0e0e0', rev: 'd0d0e0e0', entries: ['pkg-a', 'pkg-b', 'pkg-c'] }]
    }
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      if (u === ORIGIN + '/lan-gate/plugin-delta') return new Response('unavailable', { status: 503 })
      if (u.startsWith(ORIGIN + '/plugins/??pkg-')) return new Response('/*part*/', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }, { autoWarmReady: false })
    const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
    const epoch = vm.runInContext('pairingEpoch', sw.context)
    await sw.context.storePluginParts([entryA], [new TextEncoder().encode('/*A*/')], epoch)
    assert.ok(await pluginCache.match(ORIGIN + '/plugins/??pkg-a/client.js&rev=' + entryA.rev))
    const storeGate = makeDeferredGate()
    const putCounts = { total: 0, finished: 0 }
    const origOpen = sw.caches.open
    sw.caches.open = async (name) => {
      const cache = await origOpen(name)
      if (name !== 'dsh-mobile-pwa-plugins-v1') return cache
      return {
        match: (...args) => cache.match(...args),
        put: async (key, res) => {
          const k = typeof key === 'string' ? key : key.url
          if (k.includes('/plugins/??pkg-b') || k.includes('/plugins/??pkg-c')) {
            putCounts.total += 1
            await storeGate.promise
            const out = await cache.put(key, res)
            putCounts.finished += 1
            return out
          }
          return cache.put(key, res)
        },
        delete: (...args) => cache.delete(...args),
        keys: (...args) => cache.keys(...args),
        addAll: (...args) => cache.addAll(...args)
      }
    }
    const realFetchSinglePartShared = sw.context.fetchSinglePartShared
    sw.context.fetchSinglePartShared = async (entry, epoch) => {
      if (entry.id === 'pkg-c') throw new Error('shared-fetch-rejected')
      if (entry.id === 'pkg-b') {
        return {
          kind: 'ok',
          part: new TextEncoder().encode('/*B*/'),
          storePromise: sw.context.storePluginParts([entry], [new TextEncoder().encode('/*B*/')], epoch)
        }
      }
      return realFetchSinglePartShared(entry, epoch)
    }
    const directPromise = sw.context.fetchMissingDirect([{ entry: entryB }, { entry: entryC }], null, epoch, sw.context.createPluginByteBudget(0))
    let settled = false
    directPromise.then(() => { settled = true }, () => { settled = true })
    await settleEventLoop(6)
    assert.strictEqual(settled, false, 'fetchMissingDirect does not propagate while its gated store is pending')
    storeGate.resolve()
    await assert.rejects(directPromise, /shared-fetch-rejected/)
    assert.strictEqual(putCounts.finished, 1, 'the started storePromise converged before the rejection propagated')
  }

  // 2. fetchMissingDelta: one chunk stored, the second chunk's shared fetch rejects
  {
    const pad = 'z'.repeat(170)
    const revPad = 'c'.repeat(250)
    const entries = Array.from({ length: 20 }, (_, i) => ({
      id: 'chunk-' + pad + '-' + String(i).padStart(2, '0'),
      rev: revPad + (i + 1).toString(16).padStart(8, '0'),
      url: 'plugins/??chunk-' + pad + '-' + String(i).padStart(2, '0') + '/client.js&rev=' + revPad + (i + 1).toString(16).padStart(8, '0')
    }))
    const manifest = {
      rev: 'g-throw-delta',
      entries,
      batches: [{ phase: 'application', url: 'plugins/??' + entries.map((e) => e.id + '/client.js').join(',') + '&rev=de1ta001', rev: 'de1ta001', entries: entries.map((e) => e.id) }]
    }
    const sw = loadSw(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') return new Response(manifestHtml(manifest), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      if (u === ORIGIN + '/lan-gate/plugin-delta') return new Response('unavailable', { status: 503 })
      if (u.startsWith(ORIGIN + '/plugins/??chunk-pkg-')) return new Response('/*part*/', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    }, { autoWarmReady: false })
    const storeGate = makeDeferredGate()
    let markStoreStarted
    const storeStarted = new Promise((resolve) => { markStoreStarted = resolve })
    const putState = { started: 0, finished: 0 }
    const origOpen = sw.caches.open
    sw.caches.open = async (name) => {
      const cache = await origOpen(name)
      if (name !== 'dsh-mobile-pwa-plugins-v1') return cache
      return {
        match: (...args) => cache.match(...args),
        put: async (key, res) => {
          const k = typeof key === 'string' ? key : key.url
          if (k.includes('/plugins/??chunk-')) {
            putState.started += 1
            markStoreStarted()
            await storeGate.promise
            const out = await cache.put(key, res)
            putState.finished += 1
            return out
          }
          return cache.put(key, res)
        },
        delete: (...args) => cache.delete(...args),
        keys: (...args) => cache.keys(...args),
        addAll: (...args) => cache.addAll(...args)
      }
    }
    const realFetchMissingDeltaShared = sw.context.fetchMissingDeltaShared
    let deltaCall = 0
    sw.context.fetchMissingDeltaShared = async (chunk, deltaEpoch) => {
      deltaCall += 1
      if (deltaCall === 1) {
        const part = new TextEncoder().encode('/*D*/')
        return {
          kind: 'ok',
          map: new Map([[chunk[0].entry.id + '\u0000' + chunk[0].entry.rev, part]]),
          storePromise: sw.context.storePluginParts([chunk[0].entry], [part], deltaEpoch)
        }
      }
      throw new Error('delta-shared-fetch-rejected')
    }
    const deltaEpoch = vm.runInContext('pairingEpoch', sw.context)
    const deltaPromise = sw.context.fetchMissingDelta(
      entries.map((entry) => ({ entry })),
      null,
      deltaEpoch,
      sw.context.createPluginByteBudget(0)
    )
    let settled = false
    deltaPromise.then(() => { settled = true }, () => { settled = true })
    await storeStarted
    await settleEventLoop(6)
    assert.strictEqual(settled, false, 'fetchMissingDelta does not propagate while its gated store is pending')
    storeGate.resolve()
    await assert.rejects(deltaPromise, /delta-shared-fetch-rejected/)
    assert.strictEqual(putState.started, 1, 'one delta chunk store was started')
    assert.strictEqual(putState.finished, 1, 'the started delta storePromise converged before the rejection propagated')
    assert.strictEqual(typeof realFetchMissingDeltaShared, 'function')
  }
})

test('sw: stale launchId after worker takeover adopts claimed client via source.id without hijacking other clients', async () => {
  const manifest = {
    rev: 'g-takeover-new',
    entries: [{ id: 'pkg-a', rev: 'aaaa2222', url: 'plugins/??pkg-a/client.js&rev=aaaa2222' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa2222', rev: 'aaaa2222', entries: ['pkg-a'] }]
  }
  const newHtml = manifestHtml(manifest).replace('/assets/index-HashOne1.js', '/assets/index-NewTakeover2.js')
  const observedAsset = ORIGIN + '/assets/chunk-Claimed1.js'
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/') {
      rootCalls += 1
      return new Response(newHtml, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"takeover-v2"' }
      })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  }, { autoWarmReady: false })

  // A claimed tab left open from a previous worker posts ready + warm-shell with a stale launchId.
  sw.listeners.message({
    data: { type: 'dsh-pwa-shell-ready', launchId: 'old-worker-1', assets: [observedAsset] },
    source: { id: 'client-claimed' },
    waitUntil: () => {}
  })
  assert.strictEqual(rootCalls, 0, 'dsh-pwa-shell-ready only adopts and marks ready without fetching root')

  let warmDone
  sw.listeners.message({
    data: {
      type: 'dsh-warm-shell',
      launchId: 'old-worker-1',
      entry: ORIGIN + '/assets/index-OldTakeover1.js',
      bootSig: 'old-boot-sig',
      assets: [observedAsset]
    },
    source: { id: 'client-claimed' },
    waitUntil: (p) => { warmDone = p }
  })
  assert.ok(warmDone, 'dsh-warm-shell with stale launchId adopts client and schedules refreshAppShell')
  await warmDone
  assert.ok(rootCalls >= 1, 'refreshAppShell revalidated root for the adopted tab')
  assert.ok(
    sw.clientMessages.some((m) => m.type === 'dsh-pwa-entry-changed' || m.type === 'dsh-pwa-shell-updated'),
    'adopted tab receives shell update notification after worker takeover'
  )
  const runtimeCache = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  assert.ok(await runtimeCache.match(observedAsset), 'observed assets from adopted tab are prewarmed')

  // A second tab navigates on the new worker and gets its own launchId bound to client-active.
  const navActive = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'client-active' })
  const activeHtml = await (await navActive).text()
  const activeLaunchId = (activeHtml.match(/<meta name="dsh-pwa-launch-id" content="([^"]+)"/) || [])[1]
  assert.ok(activeLaunchId)

  // client-claimed cannot hijack client-active's launch state by spoofing activeLaunchId.
  const callsBeforeSpoof = rootCalls
  let spoofWarmDone = null
  sw.listeners.message({
    data: {
      type: 'dsh-warm-shell',
      launchId: activeLaunchId,
      entry: ORIGIN + '/assets/index-OldTakeover1.js',
      bootSig: 'old-boot-sig',
      assets: []
    },
    source: { id: 'client-claimed' },
    waitUntil: (p) => { spoofWarmDone = p }
  })
  assert.strictEqual(spoofWarmDone, null, 'mismatched source.id cannot hijack another client launch state')
  assert.strictEqual(rootCalls, callsBeforeSpoof)

  // Posting with client-claimed's own stale launchId still succeeds via its adopted client state.
  let secondWarmDone = null
  sw.listeners.message({
    data: {
      type: 'dsh-warm-shell',
      launchId: 'old-worker-1',
      entry: ORIGIN + '/assets/index-NewTakeover2.js',
      bootSig: '',
      assets: []
    },
    source: { id: 'client-claimed' },
    waitUntil: (p) => { secondWarmDone = p }
  })
  assert.ok(secondWarmDone, 'client-claimed keeps using its adopted launch state alongside newer tabs')
  await secondWarmDone
  sw.listeners.message({
    data: { type: 'dsh-pwa-shell-ready', launchId: activeLaunchId, assets: [] },
    source: { id: 'client-active' },
    waitUntil: () => {}
  })
  await navActive.waitUntilDone()
})

test('sw: notifyAuthLost rejects messages carrying a launchId issued by the current worker', async () => {
  const manifest = {
    rev: 'g-revoked-launch',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === ORIGIN + '/?__dsh_pwa_retry=1') {
      return new Response('unauthorized', { status: 401, headers: { 'Content-Type': 'text/plain' } })
    }
    if (u === ORIGIN + '/') {
      rootCalls += 1
      return new Response(manifestHtml(manifest), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"revoked-1"' }
      })
    }
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
  }, { autoWarmReady: false })

  const nav = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'client-revoked' })
  const html = await (await nav).text()
  const launchId = (html.match(/<meta name="dsh-pwa-launch-id" content="([^"]+)"/) || [])[1]
  assert.ok(launchId, 'navigation launch carries a current-worker launchId')
  assert.ok(launchId.indexOf('-') > 0)
  sw.listeners.message({
    data: { type: 'dsh-pwa-shell-ready', launchId, assets: [] },
    source: { id: 'client-revoked' },
    waitUntil: () => {}
  })
  await nav.waitUntilDone()
  const rootCallsBefore = rootCalls
  sw.clientMessages.length = 0

  // A 401 retry navigation performs auth loss, clearing launchStates and advancing pairingEpoch.
  const retry = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/?__dsh_pwa_retry=1',
    mode: 'navigate'
  }).waitUntilDone()
  assert.strictEqual(retry.status, 401)
  await retry.text()
  assert.ok(sw.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'))
  sw.clientMessages.length = 0

  // Replaying the same current-worker launchId from the original client must be rejected.
  sw.listeners.message({
    data: { type: 'dsh-pwa-shell-ready', launchId, assets: [ORIGIN + '/assets/revoked-chunk-Abcd1234.js'] },
    source: { id: 'client-revoked' },
    waitUntil: () => {}
  })
  let warmDone = null
  sw.listeners.message({
    data: {
      type: 'dsh-warm-shell',
      launchId,
      entry: ORIGIN + '/assets/index-HashOne1.js',
      bootSig: '',
      assets: []
    },
    source: { id: 'client-revoked' },
    waitUntil: (p) => { warmDone = p }
  })
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.strictEqual(warmDone, null, 'revoked current-worker launchId must not trigger refreshAppShell')
  assert.strictEqual(rootCalls, rootCallsBefore, 'revoked launchId must not revalidate root')
  assert.ok(
    !sw.clientMessages.some((m) => m.type === 'dsh-pwa-entry-changed' || m.type === 'dsh-pwa-shell-updated'),
    'revoked launchId must not notify clients of shell updates'
  )
  assert.ok(
    !sw.fetchCalls.includes(ORIGIN + '/assets/revoked-chunk-Abcd1234.js'),
    'revoked launchId must not prewarm observed assets'
  )
  const runtimeCache = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  assert.strictEqual(await runtimeCache.match(ORIGIN + '/assets/revoked-chunk-Abcd1234.js'), undefined)
})

test('sw: readPluginParts runs with bounded concurrency, preserves order, and halts on pairingEpoch change or MAX_PLUGIN_BATCH_BYTES overflow', async () => {
  // 1. Bounded concurrency cap (8) + index-aligned parts & ordered misses even under out-of-order completion.
  {
    const sw = loadSw(async () => new Response('ok', { status: 200 }))
    const epoch = vm.runInContext('pairingEpoch', sw.context)
    const entries = Array.from({ length: 20 }, (_, i) => ({
      id: `pkg-${String(i).padStart(2, '0')}`,
      rev: `${(0x10000000 + i).toString(16)}`,
      hash: ''
    }))
    const missSet = new Set([1, 5, 11, 17])
    const gates = entries.map(() => makeDeferredGate())
    let inFlight = 0
    let maxInFlight = 0
    let waveReleased = false
    const fakeCache = {
      match: async (url) => {
        const idx = entries.findIndex((e) => url.includes(`??${e.id}/client.js&rev=${e.rev}`))
        assert.ok(idx >= 0, 'unexpected match url: ' + url)
        inFlight += 1
        if (inFlight > maxInFlight) maxInFlight = inFlight
        if (inFlight === 8 && !waveReleased) {
          waveReleased = true
          // Resolve the first wave in reverse order to verify ordering preservation.
          for (let k = 7; k >= 0; k -= 1) gates[k].resolve()
        }
        if (idx >= 8) gates[idx].resolve()
        await gates[idx].promise
        inFlight -= 1
        if (missSet.has(idx)) return undefined
        return new Response(`/*part-${idx}*/`, {
          status: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8' }
        })
      },
      delete: async () => true
    }
    const res = await sw.context.readPluginParts(fakeCache, entries, epoch)
    assert.strictEqual(maxInFlight, 8, 'readPluginParts should run with exact bounded concurrency 8')
    assert.strictEqual(res.stale, undefined)
    assert.strictEqual(res.overflow, undefined)
    assert.deepStrictEqual(Array.from(res.misses, (m) => m.index), [1, 5, 11, 17], 'misses must remain sorted by original index')
    const decoder = new TextDecoder()
    for (let i = 0; i < entries.length; i += 1) {
      if (missSet.has(i)) assert.strictEqual(res.parts[i], undefined)
      else assert.strictEqual(decoder.decode(res.parts[i]), `/*part-${i}*/`)
    }
  }

  // 2. pairingEpoch change halts queued items immediately.
  {
    const sw = loadSw(async () => new Response('ok', { status: 200 }))
    const epoch = vm.runInContext('pairingEpoch', sw.context)
    const entries = Array.from({ length: 16 }, (_, i) => ({
      id: `ep-${i}`,
      rev: `${(0x20000000 + i).toString(16)}`,
      hash: ''
    }))
    const gate = makeDeferredGate()
    let started = 0
    const fakeCache = {
      match: async () => {
        started += 1
        if (started === 8) {
          vm.runInContext('pairingEpoch += 1', sw.context)
          gate.resolve()
        }
        await gate.promise
        return new Response('/*ok*/', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
      },
      delete: async () => true
    }
    const res = await sw.context.readPluginParts(fakeCache, entries, epoch)
    assert.strictEqual(res.stale, true)
    assert.strictEqual(started, 8, 'queued entries must not start after pairingEpoch advances')
  }

  // 3. MAX_PLUGIN_BATCH_BYTES overflow halts queued items immediately.
  {
    const sw = loadSw(async () => new Response('ok', { status: 200 }))
    const epoch = vm.runInContext('pairingEpoch', sw.context)
    const entries = Array.from({ length: 16 }, (_, i) => ({
      id: `ov-${i}`,
      rev: `${(0x30000000 + i).toString(16)}`,
      hash: ''
    }))
    const bigPart = new Uint8Array(13 * 1024 * 1024)
    const gate = makeDeferredGate()
    let started = 0
    const fakeCache = {
      match: async () => {
        started += 1
        if (started === 8) gate.resolve()
        await gate.promise
        return new Response(bigPart, { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
      },
      delete: async () => true
    }
    const res = await sw.context.readPluginParts(fakeCache, entries, epoch)
    assert.strictEqual(res.overflow, true)
    assert.strictEqual(started, 8, 'queued entries must not start after MAX_PLUGIN_BATCH_BYTES overflow')
  }
})

test('sw: handlePluginComboRequest cold-hash path only re-reads previously missed parts', async () => {
  const hashes = {
    'pkg-0': 'aaaaaaaaaaaaaaaa',
    'pkg-1': 'bbbbbbbbbbbbbbbb',
    'pkg-2': 'cccccccccccccccc',
    'pkg-3': 'dddddddddddddddd'
  }
  const manifest = {
    rev: 'g-cold-inc',
    entries: [
      { id: 'pkg-0', rev: '11111111', url: 'plugins/??pkg-0/client.js&rev=11111111' },
      { id: 'pkg-1', rev: '22222222', url: 'plugins/??pkg-1/client.js&rev=22222222' },
      { id: 'pkg-2', rev: '33333333', url: 'plugins/??pkg-2/client.js&rev=33333333' },
      { id: 'pkg-3', rev: '44444444', url: 'plugins/??pkg-3/client.js&rev=44444444' }
    ],
    batches: [{
      phase: 'application',
      url: 'plugins/??pkg-0/client.js,pkg-1/client.js,pkg-2/client.js,pkg-3/client.js&rev=99999999',
      rev: '99999999',
      entries: ['pkg-0', 'pkg-1', 'pkg-2', 'pkg-3']
    }]
  }
  let hashFetches = 0
  let pluginNetFetches = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    const parsed = new URL(u)
    if (parsed.pathname === '/') {
      return new Response(manifestHtml(manifest), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"inc-1"' }
      })
    }
    if (parsed.pathname === '/lan-gate/plugin-hashes') {
      hashFetches += 1
      return new Response(JSON.stringify({ ok: true, rev: manifest.rev, hashes }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
      })
    }
    if (parsed.pathname.startsWith('/plugins/')) pluginNetFetches += 1
    return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
  })

  // Seed PLUGIN_CACHE: pkg-0 & pkg-2 at rev URLs (hit in pass 1), pkg-1 & pkg-3 at hash URLs (hit in pass 2).
  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  await pluginCache.put(ORIGIN + '/plugins/??pkg-0/client.js&rev=11111111', new Response('/*p0*/', { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }))
  await pluginCache.put(ORIGIN + '/__dsh_plugin_hash__/pkg-1?h=' + hashes['pkg-1'], new Response('/*p1*/', { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }))
  await pluginCache.put(ORIGIN + '/plugins/??pkg-2/client.js&rev=33333333', new Response('/*p2*/', { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }))
  await pluginCache.put(ORIGIN + '/__dsh_plugin_hash__/pkg-3?h=' + hashes['pkg-3'], new Response('/*p3*/', { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }))

  // Load manifest via navigation so activeBoot is populated without hashesLoaded.
  await dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'c-inc' }).waitUntilDone()

  // Instrument PLUGIN_CACHE.match to verify already-hit entries are never re-read.
  const matchUrls = []
  const origOpen = sw.caches.open
  sw.caches.open = async (name) => {
    const cache = await origOpen(name)
    if (name !== 'dsh-mobile-pwa-plugins-v1') return cache
    return {
      match: async (k) => {
        matchUrls.push(typeof k === 'string' ? k : k.url)
        return cache.match(k)
      },
      put: (...args) => cache.put(...args),
      delete: (...args) => cache.delete(...args),
      keys: (...args) => cache.keys(...args),
      addAll: (...args) => cache.addAll(...args)
    }
  }

  const combo = dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/' + manifest.batches[0].url, mode: 'cors' }, { clientId: 'c-inc' })
  const text = await (await combo).text()
  await combo.waitUntilDone()

  assert.strictEqual(text, '/*p0*/\n;\n/*p1*/\n;\n/*p2*/\n;\n/*p3*/')
  assert.strictEqual(hashFetches, 1)
  assert.strictEqual(pluginNetFetches, 0)
  assert.strictEqual(matchUrls.filter((u) => u.includes('pkg-0')).length, 1, 'pkg-0 hit in pass 1 must not be re-read in pass 2')
  assert.strictEqual(matchUrls.filter((u) => u.includes('pkg-2')).length, 1, 'pkg-2 hit in pass 1 must not be re-read in pass 2')
  assert.ok(matchUrls.includes(ORIGIN + '/__dsh_plugin_hash__/pkg-1?h=' + hashes['pkg-1']))
  assert.ok(matchUrls.includes(ORIGIN + '/__dsh_plugin_hash__/pkg-3?h=' + hashes['pkg-3']))
})

test('sw: storePluginParts runs cache.put and stale key cache.delete with bounded concurrency and halts on pairingEpoch change', async () => {
  const sw = loadSw(async () => new Response('ok', { status: 200 }))
  const epoch = vm.runInContext('pairingEpoch', sw.context)
  const count = 16
  const meta = Array.from({ length: count }, (_, i) => ({
    id: `sp-${String(i).padStart(2, '0')}`,
    rev: `${(0x40000000 + i).toString(16)}`
  }))
  const oldHashes = meta.map((_, i) => `111111111111${String(i).padStart(4, '0')}`)
  const newHashes = meta.map((_, i) => `222222222222${String(i).padStart(4, '0')}`)
  const parts = meta.map((_, i) => new TextEncoder().encode(`/*new-${i}*/`))

  const pluginCache = await sw.caches.open('dsh-mobile-pwa-plugins-v1')
  for (let i = 0; i < count; i += 1) {
    await pluginCache.put(ORIGIN + `/__dsh_plugin_hash__/${meta[i].id}?h=${oldHashes[i]}`, new Response('/*old*/'))
    await pluginCache.put(ORIGIN + `/plugins/??${meta[i].id}/client.js&rev=00000001`, new Response('/*legacy*/'))
  }

  let putInFlight = 0
  let maxPutInFlight = 0
  let delInFlight = 0
  let maxDelInFlight = 0
  let keysCalls = 0
  const putGate = makeDeferredGate()
  const delGate = makeDeferredGate()
  let putWaveReleased = false
  let delWaveReleased = false

  const origOpen = sw.caches.open
  sw.caches.open = async (name) => {
    const cache = await origOpen(name)
    if (name !== 'dsh-mobile-pwa-plugins-v1') return cache
    return {
      match: (...args) => cache.match(...args),
      put: async (k, v) => {
        putInFlight += 1
        if (putInFlight > maxPutInFlight) maxPutInFlight = putInFlight
        if (putInFlight === 8 && !putWaveReleased) {
          putWaveReleased = true
          putGate.resolve()
        }
        await putGate.promise
        const out = await cache.put(k, v)
        putInFlight -= 1
        return out
      },
      delete: async (k) => {
        delInFlight += 1
        if (delInFlight > maxDelInFlight) maxDelInFlight = delInFlight
        if (delInFlight === 8 && !delWaveReleased) {
          delWaveReleased = true
          delGate.resolve()
        }
        await delGate.promise
        const out = await cache.delete(k)
        delInFlight -= 1
        return out
      },
      keys: async () => {
        keysCalls += 1
        return cache.keys()
      },
      addAll: (...args) => cache.addAll(...args)
    }
  }

  await sw.context.storePluginParts(meta, parts, epoch, newHashes)
  assert.strictEqual(maxPutInFlight, 8, 'storePluginParts puts should run with bounded concurrency 8')
  assert.strictEqual(maxDelInFlight, 8, 'storePluginParts deletes should run with bounded concurrency 8')
  assert.strictEqual(keysCalls, 1, 'storePluginParts should scan cache.keys() once')

  const remainingKeys = (await pluginCache.keys()).map((r) => r.url).sort()
  const expectedKeys = meta.map((m, i) => ORIGIN + `/__dsh_plugin_hash__/${m.id}?h=${newHashes[i]}`).sort()
  assert.deepStrictEqual(remainingKeys, expectedKeys, 'only the new hashed plugin entries should remain')

  // Verify pairingEpoch change halts queued puts and skips cleanup.
  const staleGate = makeDeferredGate()
  let stalePutStarted = 0
  let staleKeysCalls = 0
  sw.caches.open = async (name) => {
    const cache = await origOpen(name)
    if (name !== 'dsh-mobile-pwa-plugins-v1') return cache
    return {
      match: (...args) => cache.match(...args),
      put: async (k, v) => {
        stalePutStarted += 1
        if (stalePutStarted === 8) {
          vm.runInContext('pairingEpoch += 1', sw.context)
          staleGate.resolve()
        }
        await staleGate.promise
        return cache.put(k, v)
      },
      delete: (...args) => cache.delete(...args),
      keys: async () => {
        staleKeysCalls += 1
        return cache.keys()
      },
      addAll: (...args) => cache.addAll(...args)
    }
  }
  const epoch2 = vm.runInContext('pairingEpoch', sw.context)
  await sw.context.storePluginParts(meta, parts, epoch2, newHashes)
  assert.strictEqual(stalePutStarted, 8, 'queued puts must not start after pairingEpoch advances')
  assert.strictEqual(staleKeysCalls, 0, 'cleanup scan must be skipped after pairingEpoch advances')
})

test('sw: hasCachedChunkHashes and hasCachedPluginHashes single-flight concurrent cold-start probes and clear on auth loss', async () => {
  const ownerHash = 'eeeeeeeeeeeeeeee'
  const manifest = {
    rev: 'g-sf-chunks',
    entries: [{ id: 'pkg-ui', rev: 'aaaaaaaa', url: 'plugins/??pkg-ui/client.js&rev=aaaaaaaa' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-ui/client.js&rev=aaaaaaaa', rev: 'aaaaaaaa', entries: ['pkg-ui'] }]
  }
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    const parsed = new URL(u)
    if (parsed.pathname === '/') {
      return new Response(manifestHtml(manifest), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"sf-1"' }
      })
    }
    if (parsed.pathname === '/lan-gate/plugin-hashes') {
      return new Response(JSON.stringify({ ok: true, rev: manifest.rev, hashes: { 'pkg-ui': ownerHash } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
      })
    }
    return new Response('/*chunk*/', {
      status: 200,
      headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'X-DSH-Chunk-Owner-Hash': ownerHash }
    })
  })

  // Seed cached hashed chunks so cold-start chunk requests hit hasCachedChunkHashes -> fetchBootPluginHashesShared.
  const runtimeCache = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  const chunkCount = 12
  for (let i = 0; i < chunkCount; i += 1) {
    await runtimeCache.put(
      ORIGIN + `/__dsh_chunk_hash__/pkg-ui/client.chunk-${i}.js?h=${ownerHash}`,
      new Response(`/*cached-chunk-${i}*/`, { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    )
  }

  await dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'c-sf' }).waitUntilDone()

  let runtimeKeysCalls = 0
  const keysGate = makeDeferredGate()
  const origOpen = sw.caches.open
  sw.caches.open = async (name) => {
    const cache = await origOpen(name)
    if (name !== 'dsh-mobile-pwa-runtime-v4') return cache
    return {
      match: (...args) => cache.match(...args),
      put: (...args) => cache.put(...args),
      delete: (...args) => cache.delete(...args),
      keys: async () => {
        runtimeKeysCalls += 1
        await keysGate.promise
        return cache.keys()
      },
      addAll: (...args) => cache.addAll(...args)
    }
  }

  // Launch 12 concurrent chunk requests while hasWrittenChunkHash is still false.
  const pending = Array.from({ length: chunkCount }, (_, i) =>
    dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + `/plugins/pkg-ui/client.chunk-${i}.js?rev=aaaaaaaa`, mode: 'cors' }, { clientId: 'c-sf' })
  )
  await settleEventLoop(6)
  assert.strictEqual(runtimeKeysCalls, 1, '12 concurrent chunk requests must share a single hasCachedChunkHashes cache.keys() scan')
  keysGate.resolve()
  const bodies = await Promise.all(pending.map(async (p) => (await p.waitUntilDone()).text()))
  for (let i = 0; i < chunkCount; i += 1) {
    assert.strictEqual(bodies[i], `/*cached-chunk-${i}*/`)
  }
  assert.strictEqual(runtimeKeysCalls, 1)

  // Verify hasCachedPluginHashes also single-flights concurrent calls and notifyAuthLost clears in-flight probes.
  let pluginKeysCalls = 0
  const pluginKeysGate = makeDeferredGate()
  const fakePluginCache = {
    keys: async () => {
      pluginKeysCalls += 1
      await pluginKeysGate.promise
      return [{ url: ORIGIN + '/__dsh_plugin_hash__/pkg-ui?h=' + ownerHash }]
    }
  }
  const ep = vm.runInContext('pairingEpoch', sw.context)
  const pCalls = Array.from({ length: 6 }, () => sw.context.hasCachedPluginHashes(fakePluginCache, ep))
  await settleEventLoop(4)
  assert.strictEqual(pluginKeysCalls, 1, 'concurrent hasCachedPluginHashes calls must trigger only 1 cache.keys() scan')
  await sw.context.notifyAuthLost()
  pluginKeysGate.resolve()
  const results = await Promise.all(pCalls)
  assert.deepStrictEqual(results, new Array(6).fill(false), 'probe invalidated by notifyAuthLost must return false')
  assert.strictEqual(vm.runInContext('hasWrittenPluginHash', sw.context), false, 'stale probe must not flip hasWrittenPluginHash')
})

test('sw: storePluginChunkHashed coalesces burst cleanup into one cache.keys scan, deletes stale keys in parallel, and preserves latest keepUrl on rapid same-path updates', async () => {
  const oldHash = '1111111111111111'
  const newHash = '2222222222222222'
  const manifest = {
    rev: 'g-coalesce',
    entries: [{ id: 'pkg-c', rev: 'cccccccc', url: 'plugins/??pkg-c/client.js&rev=cccccccc' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-c/client.js&rev=cccccccc', rev: 'cccccccc', entries: ['pkg-c'] }]
  }
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    const parsed = new URL(u)
    if (parsed.pathname === '/') {
      return new Response(manifestHtml(manifest), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"coal-1"' }
      })
    }
    return new Response(`/*fresh-${parsed.pathname}*/`, {
      status: 200,
      headers: {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-DSH-Chunk-Owner-Hash': newHash
      }
    })
  })

  await dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }, { clientId: 'c-coal' }).waitUntilDone()

  const runtimeCache = await sw.caches.open('dsh-mobile-pwa-runtime-v4')
  const chunkCount = 12
  for (let i = 0; i < chunkCount; i += 1) {
    await runtimeCache.put(ORIGIN + `/__dsh_chunk_hash__/pkg-c/client.c${i}.js?h=${oldHash}`, new Response('/*old*/'))
    await runtimeCache.put(ORIGIN + `/plugins/pkg-c/client.c${i}.js?rev=00000001`, new Response('/*legacy*/'))
  }
  await runtimeCache.put(ORIGIN + '/assets/keep-AbCd1234.js', new Response('/*unrelated*/'))
  // Mark hasWrittenChunkHash so handlePluginChunkRequest skips cold-start probe and isolates cleanup cache.keys().
  vm.runInContext('hasWrittenChunkHash = true', sw.context)

  let keysCalls = 0
  let delInFlight = 0
  let maxDelInFlight = 0
  const delGate = makeDeferredGate()
  let delWaveReleased = false
  const origOpen = sw.caches.open
  sw.caches.open = async (name) => {
    const cache = await origOpen(name)
    if (name !== 'dsh-mobile-pwa-runtime-v4') return cache
    return {
      match: (...args) => cache.match(...args),
      put: (...args) => cache.put(...args),
      delete: async (k) => {
        delInFlight += 1
        if (delInFlight > maxDelInFlight) maxDelInFlight = delInFlight
        if (delInFlight === 8 && !delWaveReleased) {
          delWaveReleased = true
          delGate.resolve()
        }
        await delGate.promise
        const out = await cache.delete(k)
        delInFlight -= 1
        return out
      },
      keys: async () => {
        keysCalls += 1
        return cache.keys()
      },
      addAll: (...args) => cache.addAll(...args)
    }
  }

  const fetches = Array.from({ length: chunkCount }, (_, i) =>
    dispatchFetchEvent(sw, { method: 'GET', url: ORIGIN + `/plugins/pkg-c/client.c${i}.js?rev=cccccccc`, mode: 'cors' }, { clientId: 'c-coal' })
  )
  await Promise.all(fetches.map((f) => f.waitUntilDone()))

  assert.strictEqual(keysCalls, 1, '12 concurrent chunk writes must coalesce into 1 cache.keys() scan')
  assert.strictEqual(maxDelInFlight, 8, 'coalesced stale chunk deletes must run with bounded concurrency 8')
  const remaining = (await runtimeCache.keys()).map((r) => r.url).sort()
  assert.ok(remaining.includes(ORIGIN + '/assets/keep-AbCd1234.js'), 'unrelated runtime assets must stay intact')
  for (let i = 0; i < chunkCount; i += 1) {
    assert.ok(remaining.includes(ORIGIN + `/__dsh_chunk_hash__/pkg-c/client.c${i}.js?h=${newHash}`), `new chunk ${i} must be kept`)
    assert.ok(!remaining.includes(ORIGIN + `/__dsh_chunk_hash__/pkg-c/client.c${i}.js?h=${oldHash}`), `old chunk ${i} must be deleted`)
    assert.ok(!remaining.includes(ORIGIN + `/plugins/pkg-c/client.c${i}.js?rev=00000001`), `legacy chunk ${i} must be deleted`)
  }

  // Rapid consecutive updates to the SAME chunk path (including one landing mid-flush) must always keep the latest keepUrl.
  sw.caches.open = origOpen
  const epoch = vm.runInContext('pairingEpoch', sw.context)
  const chunk = { ownerId: 'pkg-c', fileName: 'rapid.js', rev: 'cccccccc' }
  const h1 = 'aaaa000000000001'
  const h2 = 'aaaa000000000002'
  const h3 = 'aaaa000000000003'
  const h4 = 'aaaa000000000004'
  await runtimeCache.put(ORIGIN + '/plugins/pkg-c/rapid.js?rev=00000001', new Response('/*legacy*/'))

  // Phase A: h1 -> h2 -> h3 within the same coalescing window.
  const p1 = sw.context.storePluginChunkHashed(runtimeCache, chunk, h1, '', new Response('/*h1*/'), epoch)
  const p2 = sw.context.storePluginChunkHashed(runtimeCache, chunk, h2, '', new Response('/*h2*/'), epoch)
  const p3 = sw.context.storePluginChunkHashed(runtimeCache, chunk, h3, '', new Response('/*h3*/'), epoch)
  await Promise.all([p1, p2, p3])
  const afterA = (await runtimeCache.keys()).map((r) => r.url).filter((u) => u.includes('rapid.js'))
  assert.deepStrictEqual(afterA, [ORIGIN + `/__dsh_chunk_hash__/pkg-c/rapid.js?h=${h3}`], 'same-window updates must retain only the latest keepUrl (h3)')

  // Phase B: h4 arrives while h3's flush is blocked mid-cache.keys() — h3's flush must not delete h4.
  const flushKeysGate = makeDeferredGate()
  let flushKeysEntered
  const onFlushKeysEntered = new Promise((resolve) => { flushKeysEntered = resolve })
  let blockFirstKeys = true
  const wrappedCache = {
    match: (...args) => runtimeCache.match(...args),
    put: (...args) => runtimeCache.put(...args),
    delete: (...args) => runtimeCache.delete(...args),
    keys: async () => {
      if (blockFirstKeys) {
        blockFirstKeys = false
        flushKeysEntered()
        await flushKeysGate.promise
      }
      return runtimeCache.keys()
    }
  }
  const p3Again = sw.context.storePluginChunkHashed(wrappedCache, chunk, h3, '', new Response('/*h3-again*/'), epoch)
  await onFlushKeysEntered
  const p4 = sw.context.storePluginChunkHashed(wrappedCache, chunk, h4, '', new Response('/*h4*/'), epoch)
  // Let h4's cache.put land before h3's blocked cache.keys() resumes.
  await settleEventLoop(4)
  flushKeysGate.resolve()
  await Promise.all([p3Again, p4])
  const afterB = (await runtimeCache.keys()).map((r) => r.url).filter((u) => u.includes('rapid.js'))
  assert.deepStrictEqual(afterB, [ORIGIN + `/__dsh_chunk_hash__/pkg-c/rapid.js?h=${h4}`], 'in-flight older flush must never delete a newer keepUrl (h4)')
})

test('sw: benchmark regression — bounded cache pool and coalesced cleanup reduce combo IPC rounds and cache.keys() scans', async () => {
  const sw = loadSw(async () => new Response('ok', { status: 200 }))
  const epoch = vm.runInContext('pairingEpoch', sw.context)
  const entryCount = 24
  let ipcRounds = 0
  let pendingWave = []
  let waveScheduled = false
  const flushWave = () => {
    waveScheduled = false
    const resolvers = pendingWave
    pendingWave = []
    ipcRounds += 1
    for (const resolve of resolvers) resolve()
  }
  const delay = () => new Promise((resolve) => {
    pendingWave.push(resolve)
    if (!waveScheduled) {
      waveScheduled = true
      setImmediate(flushWave)
    }
  })

  const meta = Array.from({ length: entryCount }, (_, i) => ({
    id: `bench-${String(i).padStart(2, '0')}`,
    rev: `${(0x50000000 + i).toString(16)}`,
    hash: `555555555555${String(i).padStart(4, '0')}`
  }))
  const parts = meta.map((_, i) => new TextEncoder().encode(`/*bench-part-${i}*/`))
  const hashes = meta.map((m) => m.hash)

  const store = new Map()
  let storeKeysCalls = 0
  let putInFlight = 0
  let maxPutInFlight = 0
  let matchInFlight = 0
  let maxMatchInFlight = 0
  const slowPluginCache = {
    match: async (k) => {
      matchInFlight += 1
      if (matchInFlight > maxMatchInFlight) maxMatchInFlight = matchInFlight
      try {
        await delay()
        const v = store.get(typeof k === 'string' ? k : k.url)
        return v instanceof Response ? v.clone() : v
      } finally {
        matchInFlight -= 1
      }
    },
    put: async (k, v) => {
      putInFlight += 1
      if (putInFlight > maxPutInFlight) maxPutInFlight = putInFlight
      try {
        await delay()
        store.set(typeof k === 'string' ? k : k.url, v)
      } finally {
        putInFlight -= 1
      }
    },
    delete: async (k) => {
      await delay()
      return store.delete(typeof k === 'string' ? k : k.url)
    },
    keys: async () => {
      storeKeysCalls += 1
      await delay()
      return Array.from(store.keys(), (u) => ({ url: u }))
    }
  }
  sw.caches.open = async () => slowPluginCache

  // Serial execution of 24 puts/matches takes >= 24 IPC rounds; bounded concurrency (8) collapses this to ~3-4 rounds.
  const writeRoundsStart = ipcRounds
  await sw.context.storePluginParts(meta, parts, epoch, hashes)
  const writeRounds = ipcRounds - writeRoundsStart

  const readRoundsStart = ipcRounds
  const readRes = await sw.context.readPluginParts(slowPluginCache, meta, epoch)
  const readRounds = ipcRounds - readRoundsStart

  assert.strictEqual(readRes.misses.length, 0)
  assert.strictEqual(storeKeysCalls, 1, 'storePluginParts should scan keys once')
  assert.strictEqual(maxPutInFlight, 8, 'storePluginParts should saturate bounded concurrency 8')
  assert.strictEqual(maxMatchInFlight, 8, 'readPluginParts should saturate bounded concurrency 8')
  assert.ok(writeRounds <= Math.ceil(entryCount / 8) + 2, `bounded storePluginParts (${writeRounds} IPC rounds) should significantly beat serial baseline (${entryCount} rounds)`)
  assert.ok(readRounds <= Math.ceil(entryCount / 8) + 2, `bounded readPluginParts (${readRounds} IPC rounds) should significantly beat serial baseline (${entryCount} rounds)`)

  // Verify C=12 concurrent chunk probes + writes collapse cache.keys() from 2*C=24 down to 2 (1 probe + 1 coalesced cleanup).
  let chunkKeysCalls = 0
  const chunkStore = new Map()
  chunkStore.set(ORIGIN + '/__dsh_chunk_hash__/bench-owner/init.js?h=aaaaaaaaaaaaaaaa', new Response('/*seed*/'))
  const chunkCache = {
    put: async (k, v) => { chunkStore.set(typeof k === 'string' ? k : k.url, v) },
    delete: async (k) => chunkStore.delete(typeof k === 'string' ? k : k.url),
    keys: async () => {
      chunkKeysCalls += 1
      await delay()
      return Array.from(chunkStore.keys(), (u) => ({ url: u }))
    }
  }
  const chunkCount = 12
  await Promise.all(Array.from({ length: chunkCount }, () => sw.context.hasCachedChunkHashes(chunkCache, epoch)))
  assert.strictEqual(chunkKeysCalls, 1, '12 concurrent hasCachedChunkHashes calls must trigger only 1 cache.keys() scan')
  await Promise.all(Array.from({ length: chunkCount }, (_, i) =>
    sw.context.storePluginChunkHashed(
      chunkCache,
      { ownerId: 'bench-owner', fileName: `b${i}.js`, rev: '66666666' },
      'bbbbbbbbbbbbbbbb',
      '',
      new Response(`/*b-${i}*/`),
      epoch
    )
  ))
  assert.strictEqual(chunkKeysCalls, 2, '12 concurrent storePluginChunkHashed writes must coalesce into 1 additional cache.keys() scan')
})

test('sw: cold-start /?session=<id> hits cached app shell while unknown query params stay network-first', async () => {
  const manifest = {
    rev: 'g-deeplink',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = manifestHtml(manifest)
  let rootCalls = 0
  let unknownCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    }
    if (u === ORIGIN + '/') {
      rootCalls += 1
      if (rootCalls === 1) {
        return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"dl-1"' } })
      }
      return new Response(null, { status: 304, headers: { ETag: 'W/"dl-1"' } })
    }
    if (u.includes('foo=bar')) {
      unknownCalls += 1
      return new Response('<html><body>unknown-network-first</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      })
    }
    throw new Error('unexpected direct navigation fetch: ' + u)
  })

  // Seed NAV_CACHE via initial root navigation.
  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
  assert.strictEqual(rootCalls, 1)

  // Cold-start notification deep-link /?session=<id> must serve the cached app shell and revalidate '/'.
  const deepRes = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/?session=sess-42',
    mode: 'navigate'
  }).waitUntilDone()
  const deepText = await deepRes.text()
  assert.strictEqual(deepRes.headers.get('X-DSH-SW-Shell'), '1', '/?session=<id> hits cached app shell')
  assert.ok(deepText.includes('index-HashOne1.js'), 'cached app shell body is returned')
  assert.doesNotMatch(deepText, /__dsh_pwa_retry=1/)
  assert.strictEqual(rootCalls, 2, 'revalidation fetched / instead of falling back to networkFirstNavigation')

  // Unknown query params on / must stay on networkFirstNavigation.
  const unknownRes1 = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/?foo=bar',
    mode: 'navigate'
  }).waitUntilDone()
  assert.strictEqual(await unknownRes1.text(), '<html><body>unknown-network-first</body></html>')
  assert.strictEqual(unknownRes1.headers.get('X-DSH-SW-Shell'), null)

  const unknownRes2 = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/?session=sess-42&foo=bar',
    mode: 'navigate'
  }).waitUntilDone()
  assert.strictEqual(await unknownRes2.text(), '<html><body>unknown-network-first</body></html>')
  assert.strictEqual(unknownRes2.headers.get('X-DSH-SW-Shell'), null)
  assert.strictEqual(unknownCalls, 2)
})

test('sw: serveCachedLaunch retry preserves session parameter and safely encodes special characters', async () => {
  const manifest = {
    rev: 'g-retry-session',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = manifestHtml(manifest)
  let rootCalls = 0
  const sw = loadSw(async (req) => {
    const u = typeof req === 'string' ? req : req.url
    if (u.includes('/assets/') || u.includes('/pwa/')) {
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    }
    rootCalls += 1
    if (rootCalls === 1) {
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"good"' } })
    }
    return new Response(null, { status: 304, headers: { ETag: 'W/"mismatch"' } })
  })

  await dispatchFetch(sw, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()

  // Normal session parameter is preserved on retry.
  const retryWithSession = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/?session=sess-42',
    mode: 'navigate'
  }).waitUntilDone()
  const retryText = await retryWithSession.text()
  assert.ok(
    retryText.includes('<script>location.replace("/?session=sess-42&__dsh_pwa_retry=1")</script>'),
    'retry script preserves session parameter: ' + retryText
  )

  // Special characters in session parameter are URL-encoded and safely escaped in the script literal.
  const tricky = 'a"</script>/b\'<img'
  const retryTricky = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/?session=' + encodeURIComponent(tricky),
    mode: 'navigate'
  }).waitUntilDone()
  const trickyText = await retryTricky.text()
  const match = trickyText.match(/<script>location\.replace\(("(?:[^"\\]|\\.)*")\)<\/script>/)
  assert.ok(match, 'retry script contains a valid JSON string literal')
  assert.doesNotMatch(match[1], /</, 'serialized retry literal must escape < characters')
  const parsedTarget = new URL(JSON.parse(match[1]), ORIGIN)
  assert.strictEqual(parsedTarget.pathname, '/')
  assert.strictEqual(parsedTarget.searchParams.get('session'), tricky)
  assert.strictEqual(parsedTarget.searchParams.get('__dsh_pwa_retry'), '1')

  // Empty session parameter or bare '/' keeps the canonical /?__dsh_pwa_retry=1 retry URL.
  const retryEmpty = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/?session=',
    mode: 'navigate'
  }).waitUntilDone()
  assert.ok(
    (await retryEmpty.text()).includes('<script>location.replace("/?__dsh_pwa_retry=1")</script>'),
    'empty session parameter falls back to /?__dsh_pwa_retry=1'
  )

  const retryRoot = await dispatchFetch(sw, {
    method: 'GET',
    url: ORIGIN + '/',
    mode: 'navigate'
  }).waitUntilDone()
  assert.ok(
    (await retryRoot.text()).includes('<script>location.replace("/?__dsh_pwa_retry=1")</script>'),
    'root navigation without session keeps /?__dsh_pwa_retry=1'
  )
})

test('sw: notificationclick skips non-app-shell windows, focuses app-shell window, and falls back to openWindow when none exist', async () => {
  const focusedUrls = []
  const posted = []
  const opened = []
  let navigateCalls = 0

  const makeClient = (url) => ({
    url,
    focus: async () => { focusedUrls.push(url) },
    navigate: () => { navigateCalls += 1 },
    postMessage: (m) => { posted.push({ url, m }) }
  })

  let activeClients = [
    makeClient(ORIGIN + '/lan-gate/pair'),
    makeClient(ORIGIN + '/lan-gate/pair/claim'),
    makeClient(ORIGIN + '/lan-gate/pwa-handoff?t=abc'),
    makeClient(ORIGIN + '/pwa/offline.html'),
    makeClient('https://other.test/'),
    makeClient(''),
    { focus: async () => { focusedUrls.push('missing-url') }, postMessage: (m) => posted.push({ url: 'missing-url', m }) },
    makeClient('not a valid url'),
    makeClient(ORIGIN + '/?session=prev-1')
  ]

  const sw = loadSw(async () => new Response('', { status: 200 }), {
    matchAllHook: async () => activeClients
  })
  sw.context.self.registration = { showNotification: async () => {} }
  sw.context.self.clients.openWindow = async (url) => { opened.push(url); return {} }

  const waits1 = []
  sw.listeners.notificationclick({
    notification: { close: () => {}, data: { sessionId: 'sess-77', url: '/?session=sess-77' } },
    waitUntil: (p) => waits1.push(p)
  })
  await Promise.all(waits1)

  assert.deepStrictEqual(focusedUrls, [ORIGIN + '/?session=prev-1'], 'only app-shell root window is focused')
  assert.strictEqual(navigateCalls, 0, 'notificationclick must never call client.navigate')
  assert.deepStrictEqual(opened, [], 'openWindow is not called when an app-shell window is focused')
  assert.deepStrictEqual(posted.map((p) => ({ url: p.url, m: { ...p.m } })), [{
    url: ORIGIN + '/?session=prev-1',
    m: {
      type: 'dsh-pwa-notification-click',
      sessionId: 'sess-77',
      url: '/?session=sess-77'
    }
  }])

  // When only non-app-shell windows are open, fall back to openWindow(target).
  focusedUrls.length = 0
  posted.length = 0
  activeClients = [
    makeClient(ORIGIN + '/lan-gate/pair'),
    makeClient(ORIGIN + '/lan-gate/pair/claim'),
    makeClient(ORIGIN + '/lan-gate/pwa-handoff'),
    makeClient(ORIGIN + '/pwa/offline.html'),
    makeClient('https://other.test/'),
    makeClient('')
  ]

  const waits2 = []
  sw.listeners.notificationclick({
    notification: { close: () => {}, data: { sessionId: 'sess-88', url: '/?session=sess-88' } },
    waitUntil: (p) => waits2.push(p)
  })
  await Promise.all(waits2)

  assert.deepStrictEqual(focusedUrls, [], 'non-app-shell windows are never focused')
  assert.deepStrictEqual(posted, [], 'non-app-shell windows never receive dsh-pwa-notification-click')
  assert.strictEqual(navigateCalls, 0)
  assert.deepStrictEqual(opened, ['/?session=sess-88'], 'falls back to openWindow(target) when no app-shell window exists')
})
