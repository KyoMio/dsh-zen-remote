'use strict'

const SHELL_CACHE = 'dsh-mobile-pwa-shell-v5'
const RUNTIME_CACHE = 'dsh-mobile-pwa-runtime-v4'
const META_CACHE = 'dsh-mobile-pwa-meta-v1'
const META_KEY = '/__dsh_pwa_meta.json'
const OFFLINE_PATH = '/pwa/offline.html'

const SHELL_PATHS = new Set([
  '/pwa/manifest.json',
  '/pwa/icons/badge-96.png',
  '/pwa/icons/icon-192.png',
  '/pwa/icons/icon-512.png',
  '/pwa/icons/icon-maskable-512.png',
  OFFLINE_PATH
])

// A Vite content hash in the filename (/assets/index-CN7NIWNw.js, hashed
// fonts, lazy language chunks): 8+ base64url characters after the last dash.
// A plain-word filename that happens to match the shape (vendor-bootstrap.css,
// app-BOOTSTRAP.js) has no digit and only one letter case and is rejected; a
// genuine all-lowercase hash would merely fall back to network-first.
const IMMUTABLE_ASSET_RE = /^\/assets\/(?:[^/]+\/)*[^/]+-([A-Za-z0-9_-]{8,})\.(?:js|mjs|css|woff2?|ttf|otf|eot|svg|png|jpe?g|gif|webp|avif|ico)$/
// DSH serves a whole plugin batch through /plugins/??<id>/client.js&rev=<hash>.
// DSH derives that revision as a 12-char sha1 hex slice over the plugin
// artifact's mtime/ctime/size (a build revision, not a content hash) and
// serves those URLs immutable itself; requiring hex rejects words like
// rev=default/latest.
const IMMUTABLE_PLUGIN_RE = /^\/plugins\//
const IMMUTABLE_REV_RE = /[?&]rev=([0-9a-f]{8,})(?:&|$)/i
function isContentAddressedAsset(pathname) {
  const m = IMMUTABLE_ASSET_RE.exec(pathname)
  if (m === null) return false
  const hash = m[1]
  return /[0-9]/.test(hash) || (/[a-z]/.test(hash) && /[A-Z]/.test(hash))
}
function isImmutableUrl(url) {
  return isContentAddressedAsset(url.pathname) ||
    (IMMUTABLE_PLUGIN_RE.test(url.pathname) && IMMUTABLE_REV_RE.test(url.search))
}
// cacheFirst only stores what the URL claims to be. A 200 HTML/SPA-fallback or
// error page served at an asset URL (deploy race, login wall, revoked device)
// must never become a permanent "asset" in CacheStorage.
function responseContentType(res) {
  try { return res && res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('content-type') || '') : '' } catch (e) { return '' }
}
function immutablePayloadOk(url, res) {
  const ct = responseContentType(res).toLowerCase()
  if (ct === '') return false
  if (url.pathname.indexOf('/plugins/') === 0) return ct.indexOf('javascript') !== -1 || ct.indexOf('ecmascript') !== -1
  if (/\.css$/.test(url.pathname)) return ct.indexOf('text/css') === 0
  if (/\.(?:m?js)$/.test(url.pathname)) return ct.indexOf('javascript') !== -1 || ct.indexOf('ecmascript') !== -1
  // DSH's static server treats fonts (and some images) as octet-stream — the
  // extension is still the payload's identity, and an HTML page never carries
  // that type.
  if (/\.(?:woff2?|ttf|otf|eot)$/.test(url.pathname)) return ct.indexOf('font/') === 0 || ct.indexOf('application/octet-stream') === 0
  return ct.indexOf('image/') === 0 || ct.indexOf('application/octet-stream') === 0
}

const T = (String((typeof navigator !== 'undefined' && navigator.language) || '').toLowerCase().indexOf('zh') === 0 ? {
  offlineTitle: '离线',
  offlineBody: '无法连接到 DSH 服务器，正在重试…<br>请确认你的网关与服务仍在运行。',
  pushTitle: 'DSH 任务完成',
  pushBody: '你的智能体已完成某一步。'
} : {
  offlineTitle: 'Offline',
  offlineBody: 'Cannot reach the DSH server, retrying…<br>Check that your gateway and DSH are still running.',
  pushTitle: 'DSH task finished',
  pushBody: 'Your agent finished a step.'
})

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll([...SHELL_PATHS]))
  )
  // Safe to activate immediately: this worker only decides how *future*
  // fetches are served (cache-first for the static shell and content-addressed
  // build output, network-first for everything else). A tab that's already
  // loaded keeps running the JS it already has in memory regardless of which
  // SW version is "active" — it only starts talking to the new worker on its
  // next fetch/navigation — so skipping the wait doesn't yank code out from
  // under a running page. What
  // it *does* fix: without it, an old SW can sit "waiting" indefinitely on a
  // phone that never fully closes the PWA, which is the same staleness bug
  // this rewrite targets, just at the SW-registration layer instead of the
  // cache layer.
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== SHELL_CACHE && k !== RUNTIME_CACHE && k !== META_CACHE)
          .map((k) => caches.delete(k))
      )
    )
  )
  self.clients.claim()
})

self.addEventListener('message', (event) => {
  const msg = event && event.data
  if (!msg || msg.type !== 'dsh-hosted-meta' || typeof msg.statusUrl !== 'string') return
  const save = caches.open(META_CACHE).then((cache) =>
    cache.put(META_KEY, new Response(JSON.stringify({ statusUrl: msg.statusUrl, lang: msg.lang || '' }), {
      headers: { 'Content-Type': 'application/json' }
    }))
  ).catch(() => {})
  if (typeof event.waitUntil === 'function') event.waitUntil(save)
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  const url = new URL(req.url)

  if (url.origin !== self.location.origin) return
  if ((url.pathname === '/pwa/manifest.json' && url.search !== '') || url.pathname === '/lan-gate/pwa-handoff') return

  if (req.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(req))
    return
  }

  if (req.method === 'GET' && SHELL_PATHS.has(url.pathname)) {
    event.respondWith(cacheFirst(req, SHELL_CACHE))
    return
  }

  if (req.method === 'GET' && isImmutableUrl(url)) {
    event.respondWith(cacheFirst(req, RUNTIME_CACHE, (res) => immutablePayloadOk(url, res)))
    return
  }

  if (req.method === 'GET') {
    event.respondWith(networkFirst(req, RUNTIME_CACHE))
    return
  }
})

// A response cannot be cloned/consumed to completion without blocking the
// caller, so NEVER await cache.put() on the response path: /plugins/events is
// an endless text/event-stream, and awaiting its clone would keep
// respondWith() pending forever (the stream would never open). Fire and
// forget; a rejected write (quota, Vary:*) must not break the fetch either.
function isEndlessResponse(res) {
  const ct = responseContentType(res).toLowerCase()
  return ct.indexOf('text/event-stream') !== -1 ||
    ct.indexOf('application/x-ndjson') !== -1 ||
    ct.indexOf('multipart/') === 0
}

async function cacheFirst(req, cacheName, accept) {
  const cache = await caches.open(cacheName)
  const cached = await cache.match(req)
  if (cached) return cached
  const res = await fetch(req)
  if (res && res.ok && !isEndlessResponse(res) && (!accept || accept(res))) {
    cache.put(req, res.clone()).catch(() => {})
  }
  return res
}

async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName)
  try {
    const res = await fetch(req)
    if (res && res.ok && req.method === 'GET' && !isEndlessResponse(res)) {
      cache.put(req, res.clone()).catch(() => {})
    }
    return res
  } catch (err) {
    const cached = await cache.match(req)
    if (cached) return cached
    throw err
  }
}

async function readHostedMeta() {
  try {
    const cache = await caches.open(META_CACHE)
    const hit = await cache.match(META_KEY)
    if (!hit || typeof hit.json !== 'function') return null
    const parsed = await hit.json()
    return parsed && typeof parsed.statusUrl === 'string' && parsed.statusUrl ? parsed : null
  } catch (e) {
    return null
  }
}

async function detectHostedOfflineReason() {
  const meta = await readHostedMeta()
  if (!meta) return ''
  let timer = null
  try {
    let signal
    if (typeof AbortController === 'function') {
      const ac = new AbortController()
      timer = setTimeout(() => { try { ac.abort() } catch (e) {} }, 2500)
      signal = ac.signal
    }
    const res = await fetch(meta.statusUrl, {
      mode: 'cors',
      cache: 'no-store',
      ...(signal ? { signal } : {})
    })
    if (!res || !res.ok || typeof res.json !== 'function') return 'edge_outage'
    const payload = await res.json()
    const raw = (payload && payload.data && payload.data.status) || (payload && payload.status) || ''
    if (raw === 'desktop_offline' || raw === 'not_found') return 'desktop_offline'
    if (raw === 'entitlement_paused') return 'entitlement_paused'
    return 'edge_outage'
  } catch (e) {
    return 'edge_outage'
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

async function buildOfflineFallbackResponse() {
  const reason = await detectHostedOfflineReason()
  const cached = await caches.open(SHELL_CACHE).then((cache) => cache.match(OFFLINE_PATH)).catch(() => undefined)
  if (cached) {
    if (!reason || typeof cached.text !== 'function') return cached
    try {
      const rawHtml = await cached.text()
      const injected = rawHtml.replace('</head>', '<script>window.__DSH_OFFLINE_REASON__=' + JSON.stringify(reason) + ';</script></head>')
      return new Response(injected, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    } catch (e) {
      return cached
    }
  }
  return new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' + T.offlineTitle + '</title><style>body{font-family:system-ui;background:#0f1115;color:#e6e8ec;display:grid;place-content:center;min-height:100vh;margin:0;padding:0 16px;text-align:center}p{max-width:24em;line-height:1.7}</style><script>setInterval(()=>location.reload(),4000)</script><h1>' + T.offlineTitle + '</h1><p>' + T.offlineBody + '</p>',
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  )
}

async function networkFirstNavigation(req) {
  try {
    const res = await fetch(req)
    if (res && res.status >= 502 && res.status <= 504) {
      const meta = await readHostedMeta()
      if (meta) return await buildOfflineFallbackResponse()
    }
    return res
  } catch (err) {
    return await buildOfflineFallbackResponse()
  }
}

self.addEventListener('push', (event) => {
  let data = {}
  try { data = event.data ? event.data.json() : {} } catch (e) {}
  const title = data.title || T.pushTitle
  const options = {
    body: data.body || T.pushBody,
    icon: '/pwa/icons/icon-192.png',
    badge: '/pwa/icons/badge-96.png',
    tag: data.tag || 'dsh-agent-done',
    renotify: true,
    data: data.data || {}
  }
  event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = (event.notification.data && event.notification.data.url) || '/'
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) { client.navigate(target); return client.focus() }
      }
      return self.clients.openWindow(target)
    })
  )
})
