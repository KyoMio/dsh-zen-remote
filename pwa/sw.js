'use strict'

const SHELL_CACHE = 'dsh-mobile-pwa-shell-v7'
const RUNTIME_CACHE = 'dsh-mobile-pwa-runtime-v4'
const META_CACHE = 'dsh-mobile-pwa-meta-v1'
const PLUGIN_CACHE = 'dsh-mobile-pwa-plugins-v1'
// v3 pages can start a second session list from inline code before validation.
const NAV_CACHE = 'dsh-mobile-pwa-nav-v4'
const META_KEY = '/__dsh_pwa_meta.json'
const APP_SHELL_KEY = '/__dsh_app_shell__'
const OFFLINE_PATH = '/pwa/offline.html'
const OFFLINE_TEMPLATE = ''

const SHELL_PATHS = new Set([
  '/pwa/manifest.json',
  '/pwa/icons/badge.svg',
  '/pwa/icons/badge-96.png',
  '/pwa/icons/icon.svg',
  '/pwa/icons/icon-192.png',
  '/pwa/icons/icon-512.png',
  '/pwa/icons/icon-maskable.svg',
  '/pwa/icons/icon-maskable-512.png',
  OFFLINE_PATH
])
const PWA_SWR_PATHS = new Set([
  '/pwa/app.css',
  '/pwa/touch-gestures.js',
  '/pwa/direct-client.js'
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
function isPluginComboUrl(url) {
  return url.pathname === '/plugins/' && url.search.indexOf('??') === 0 && IMMUTABLE_REV_RE.test(url.search)
}
function retryModeOf(req) {
  try {
    if (!req || !req.referrer || !String(req.referrer).startsWith(self.location.origin + '/?')) return ''
    return new URL(req.referrer).searchParams.get('__dsh_pwa_retry') || ''
  } catch (e) { return '' }
}
function shouldReloadImmutableRequest(req, url) {
  const mode = retryModeOf(req)
  if (mode === '') return false
  const bootstrap = url.pathname === '/plugins/' && url.search.indexOf('??@deepseek-ai/dsh-client-modules/client.js&') === 0
  const indexEntry = /^\/assets\/index-[\w-]+\.js$/.test(url.pathname)
  if (bootstrap) return mode === '1' || mode === '2'
  if (indexEntry) return mode === '2'
  return false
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

// ---- per-plugin boot cache --------------------------------------------------
// DSH ships its boot graph as `globalThis["__DSH_BOOT__"] = {...}` in the
// index HTML. Each plugin entry has an (id, rev) identity; the combo batch URL
// only carries a combined revision. Splitting batches into per-entry cache
// records lets a restarted host reuse unchanged plugin bytes even when its
// batch order or combined revision changed.
function normalizeManifestRoute(raw) {
  try {
    const parsed = new URL(String(raw || ''), self.location.origin + '/')
    return parsed.pathname + parsed.search
  } catch (e) { return '' }
}
function extractBootManifest(html) {
  try {
    const text = String(html || '')
    const marker = /globalThis\[\s*["']__DSH_BOOT__["']\s*\]\s*=\s*/.exec(text)
    if (!marker) return null
    const start = marker.index + marker[0].length
    const end = text.indexOf('</script>', start)
    if (end < 0) return null
    const raw = text.slice(start, end).trim()
    if (!raw || raw.charAt(0) !== '{') return null
    const graph = JSON.parse(raw)
    if (!graph || typeof graph !== 'object' || !Array.isArray(graph.entries) || !Array.isArray(graph.batches)) return null
    const entries = new Map()
    for (const row of graph.entries) {
      if (!row || typeof row.id !== 'string' || typeof row.rev !== 'string') continue
      entries.set(row.id, { id: row.id, rev: row.rev, url: typeof row.url === 'string' ? row.url : '' })
    }
    if (entries.size === 0) return null
    const batches = new Map()
    for (const batch of graph.batches) {
      if (!batch || typeof batch.url !== 'string' || !Array.isArray(batch.entries)) continue
      const key = normalizeManifestRoute(batch.url)
      if (!key || key.indexOf('/plugins/') !== 0) continue
      const ids = []
      let valid = true
      for (const id of batch.entries) {
        if (typeof id !== 'string' || !entries.has(id)) { valid = false; break }
        ids.push(id)
      }
      if (!valid || ids.length === 0) continue
      batches.set(key, ids)
    }
    const singles = new Map()
    entries.forEach((entry) => {
      const rawUrl = entry.url || ('plugins/??' + entry.id + '/client.js&rev=' + entry.rev)
      const key = normalizeManifestRoute(rawUrl)
      if (key) singles.set(key, [entry.id])
    })
    return { rev: typeof graph.rev === 'string' ? graph.rev : '', entries, batches, singles }
  } catch (e) { return null }
}
let activeBoot = null
function rememberActiveBoot(html) {
  const boot = extractBootManifest(html)
  if (boot) activeBoot = boot
  return boot
}
async function getActiveBoot() {
  if (activeBoot) return activeBoot
  try {
    const cache = await caches.open(NAV_CACHE)
    const cached = await cache.match(APP_SHELL_KEY)
    if (cached && typeof cached.text === 'function') {
      const boot = extractBootManifest(await cached.text())
      if (boot) { activeBoot = boot; return boot }
    }
  } catch (e) {}
  return null
}
function resolveBootEntriesForCombo(boot, url) {
  if (!boot) return null
  const key = url.pathname + url.search
  const ids = boot.batches.get(key) || boot.singles.get(key) || null
  if (!ids) return null
  const entries = []
  for (const id of ids) {
    const row = boot.entries.get(id)
    if (!row) return null
    entries.push({ id: row.id, rev: row.rev })
  }
  return entries
}
function pluginCacheUrl(id, rev) {
  return self.location.origin + '/plugins/??' + id + '/client.js&rev=' + rev
}
function isJsPayload(res) {
  const ct = responseContentType(res).toLowerCase()
  return ct.indexOf('javascript') !== -1 || ct.indexOf('ecmascript') !== -1
}
function parsePartMeta(header) {
  if (typeof header !== 'string' || header === '') return null
  try {
    const meta = JSON.parse(header)
    if (!Array.isArray(meta) || meta.length === 0) return null
    const out = []
    for (const item of meta) {
      if (!item || typeof item.id !== 'string' || typeof item.rev !== 'string') return null
      if (item.id === '' || item.rev === '') return null
      out.push({ id: item.id, rev: item.rev })
    }
    return out
  } catch (e) { return null }
}
function parsePartLengths(header) {
  if (typeof header !== 'string' || header === '') return null
  const pieces = header.split(',')
  const out = []
  for (const piece of pieces) {
    const trimmed = piece.trim()
    if (!/^\d+$/.test(trimmed)) return null
    out.push(Number(trimmed))
  }
  return out.length ? out : null
}
function splitPartsBuffer(buffer, lengths) {
  if (!lengths || !lengths.length) return null
  const bytes = new Uint8Array(buffer)
  const sepLen = 3
  let expected = sepLen * (lengths.length - 1)
  for (const len of lengths) expected += len
  if (bytes.length !== expected) return null
  const parts = []
  let offset = 0
  for (let i = 0; i < lengths.length; i += 1) {
    parts.push(bytes.slice(offset, offset + lengths[i]))
    offset += lengths[i]
    if (i < lengths.length - 1) {
      if (bytes[offset] !== 10 || bytes[offset + 1] !== 59 || bytes[offset + 2] !== 10) return null
      offset += sepLen
    }
  }
  return parts
}
async function storePluginParts(meta, parts, epoch) {
  if (epoch !== pairingEpoch) return
  if (!meta || !parts || meta.length !== parts.length) return
  let cache
  try { cache = await caches.open(PLUGIN_CACHE) } catch (e) { return }
  for (let i = 0; i < meta.length; i += 1) {
    if (epoch !== pairingEpoch) return
    try {
      await cache.put(pluginCacheUrl(meta[i].id, meta[i].rev), new Response(parts[i], {
        headers: { 'Content-Type': 'text/javascript; charset=utf-8' }
      }))
    } catch (e) {}
  }
}
async function splitComboResponseIntoParts(res, epoch) {
  const meta = parsePartMeta(responseHeader(res, 'x-dsh-part-meta'))
  const lengths = parsePartLengths(responseHeader(res, 'x-dsh-part-lengths'))
  if (!meta || !lengths || meta.length !== lengths.length) return null
  if (typeof res.arrayBuffer !== 'function') return null
  const buf = await res.arrayBuffer()
  const parts = splitPartsBuffer(buf, lengths)
  if (!parts) return null
  await storePluginParts(meta, parts, epoch)
  return { meta, parts }
}
function responseHeader(res, name) {
  try { return res && res.headers && typeof res.headers.get === 'function' ? res.headers.get(name) : null } catch (e) { return null }
}
function concatPluginParts(parts) {
  const sep = new Uint8Array([10, 59, 10])
  let total = parts.length > 1 ? sep.length * (parts.length - 1) : 0
  for (const part of parts) total += part.length
  const out = new Uint8Array(total)
  let offset = 0
  for (let i = 0; i < parts.length; i += 1) {
    out.set(parts[i], offset)
    offset += parts[i].length
    if (i < parts.length - 1) {
      out.set(sep, offset)
      offset += sep.length
    }
  }
  return out
}
function assembleComboResponse(parts) {
  return new Response(concatPluginParts(parts), {
    status: 200,
    headers: { 'Content-Type': 'text/javascript; charset=utf-8' }
  })
}
async function readPluginParts(cache, entries) {
  const parts = new Array(entries.length)
  const misses = []
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    let hit = null
    try { hit = await cache.match(pluginCacheUrl(entry.id, entry.rev)) } catch (e) {}
    if (hit && hit.ok && isJsPayload(hit) && typeof hit.arrayBuffer === 'function') {
      try {
        parts[i] = new Uint8Array(await hit.arrayBuffer())
        continue
      } catch (e) {}
    }
    misses.push({ index: i, entry })
  }
  return { parts, misses }
}
async function fetchMissingDirect(misses, event, epoch) {
  const fetched = new Map()
  for (const miss of misses) {
    try {
      const url = pluginCacheUrl(miss.entry.id, miss.entry.rev)
      const request = typeof Request === 'function' ? new Request(url, { credentials: 'same-origin' }) : url
      const res = await fetch(request)
      if (!res || !res.ok || !isJsPayload(res) || typeof res.arrayBuffer !== 'function') continue
      const part = new Uint8Array(await res.arrayBuffer())
      fetched.set(miss.entry.id + '\u0000' + miss.entry.rev, part)
      if (event && typeof event.waitUntil === 'function') {
        event.waitUntil(storePluginParts([miss.entry], [part], epoch))
      }
    } catch (e) {}
  }
  return fetched.size === misses.length ? fetched : null
}
async function fetchMissingDelta(misses, event, epoch) {
  try {
    const url = self.location.origin + '/lan-gate/plugin-delta'
    const body = JSON.stringify(misses.map((miss) => ({ id: miss.entry.id, rev: miss.entry.rev })))
    const init = {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body
    }
    const request = typeof Request === 'function' ? new Request(url, init) : { url, method: 'POST', headers: init.headers, body }
    const res = await fetch(request)
    if (!res || !res.ok || typeof res.arrayBuffer !== 'function') return null
    const meta = parsePartMeta(responseHeader(res, 'x-dsh-part-meta'))
    const lengths = parsePartLengths(responseHeader(res, 'x-dsh-part-lengths'))
    if (!meta || !lengths || meta.length !== lengths.length || meta.length !== misses.length) return null
    const parts = splitPartsBuffer(await res.arrayBuffer(), lengths)
    if (!parts) return null
    const map = new Map()
    for (let i = 0; i < meta.length; i += 1) {
      map.set(meta[i].id + '\u0000' + meta[i].rev, parts[i])
    }
    for (const miss of misses) {
      if (!map.has(miss.entry.id + '\u0000' + miss.entry.rev)) return null
    }
    if (event && typeof event.waitUntil === 'function') {
      event.waitUntil(storePluginParts(meta, parts, epoch))
    }
    return map
  } catch (e) { return null }
}
async function fetchComboWithParts(req, url, event, epoch, retry) {
  const init = {
    method: 'GET',
    credentials: 'same-origin',
    headers: { 'X-DSH-Want-Parts': '1' }
  }
  if (retry) init.cache = 'reload'
  const request = typeof Request === 'function' ? new Request(url.href, init) : url.href
  let res
  try { res = await fetch(request) } catch (e) { throw e }
  if (res && res.ok && !isEndlessResponse(res) && immutablePayloadOk(url, res)) {
    const metaHeader = responseHeader(res, 'x-dsh-part-meta')
    const lengthsHeader = responseHeader(res, 'x-dsh-part-lengths')
    if (metaHeader && lengthsHeader) {
      const clone = typeof res.clone === 'function' ? res.clone() : res
      const split = splitComboResponseIntoParts(clone, epoch).catch(() => null)
      if (event && typeof event.waitUntil === 'function') event.waitUntil(split)
    } else {
      try {
        const cache = await caches.open(RUNTIME_CACHE)
        cache.put(url.href, typeof res.clone === 'function' ? res.clone() : res).catch(() => {})
      } catch (e) {}
    }
  }
  return res
}
async function handlePluginComboRequest(req, url, event) {
  const retry = shouldReloadImmutableRequest(req, url)
  const boot = await getActiveBoot()
  const entries = boot ? resolveBootEntriesForCombo(boot, url) : null
  if (!entries) {
    const epoch = pairingEpoch
    return cacheFirst(req, RUNTIME_CACHE, (res) => immutablePayloadOk(url, res), retry, (res) => {
      const metaHeader = responseHeader(res, 'x-dsh-part-meta')
      const lengthsHeader = responseHeader(res, 'x-dsh-part-lengths')
      if (metaHeader && lengthsHeader && typeof res.clone === 'function') {
        const split = splitComboResponseIntoParts(res.clone(), epoch).catch(() => null)
        if (event && typeof event.waitUntil === 'function') event.waitUntil(split)
      }
    })
  }
  const epoch = pairingEpoch
  const cache = await caches.open(PLUGIN_CACHE)
  const hits = await readPluginParts(cache, entries)
  if (hits.misses.length === 0) return assembleComboResponse(hits.parts)
  try {
    const runtime = await caches.open(RUNTIME_CACHE)
    const whole = await runtime.match(url.href)
    if (whole && whole.ok && immutablePayloadOk(url, whole)) return whole
  } catch (e) {}
  const misses = hits.misses
  const canPartial = entries.length <= 40 && misses.length * 100 <= entries.length * 40
  if (canPartial) {
    const fetched = misses.length <= 2
      ? await fetchMissingDirect(misses, event, epoch)
      : await fetchMissingDelta(misses, event, epoch)
    if (fetched) {
      const parts = hits.parts.slice()
      for (const miss of misses) {
        const key = miss.entry.id + '\u0000' + miss.entry.rev
        const part = fetched.get(key)
        if (!part) return fetchComboWithParts(req, url, event, epoch, retry)
        parts[miss.index] = part
      }
      return assembleComboResponse(parts)
    }
  }
  return fetchComboWithParts(req, url, event, epoch, retry)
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
  // A failed icon request must not keep a broken worker active. Existing assets
  // in this shell version are reusable, and a missed path fills on first use.
  event.waitUntil(caches.open(SHELL_CACHE).then((cache) =>
    Promise.allSettled([...SHELL_PATHS].map(async (path) => {
      if (path === OFFLINE_PATH && OFFLINE_TEMPLATE) {
        await cache.put(path, new Response(OFFLINE_TEMPLATE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }))
      } else if (!await cache.match(path)) await cache.addAll([path])
    }))
  ))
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
          .filter((k) => k !== SHELL_CACHE && k !== RUNTIME_CACHE && k !== META_CACHE && k !== NAV_CACHE && k !== PLUGIN_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  )
})

self.addEventListener('message', (event) => {
  const msg = event && event.data
  if (!msg) return
  if (msg.type === 'dsh-warm-shell') {
    refreshAppShell(event)
    return
  }
  if (msg.type !== 'dsh-hosted-meta') return
  const statusUrl = sanitizeStatusUrl(msg.statusUrl)
  if (!statusUrl) return
  const save = caches.open(META_CACHE).then((cache) =>
    cache.put(META_KEY, new Response(JSON.stringify({ statusUrl, lang: msg.lang || '' }), {
      headers: { 'Content-Type': 'application/json' }
    }))
  ).catch(() => {})
  if (typeof event.waitUntil === 'function') event.waitUntil(save)
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  const url = new URL(req.url)

  if (url.origin !== self.location.origin) return
  if (url.searchParams.has('zr_probe')) return
  if (url.pathname === '/pwa/manifest.json' && url.search !== '') return

  if (req.mode === 'navigate') {
    if (url.pathname === '/lan-gate/pwa-handoff' || (url.pathname === '/' && url.search === '')) {
      event.respondWith(handleAppShellNavigation(req, url, event))
      return
    }
    event.respondWith(networkFirstNavigation(req))
    return
  }

  if (req.method === 'GET' && SHELL_PATHS.has(url.pathname)) {
    event.respondWith(cacheFirst(req, SHELL_CACHE))
    return
  }

  if (req.method === 'GET' && PWA_SWR_PATHS.has(url.pathname)) {
    event.respondWith(staleWhileRevalidate(req, SHELL_CACHE, event, (res) => swrPayloadOk(url, res)))
    return
  }

  if (req.method === 'GET' && isPluginComboUrl(url)) {
    event.respondWith(handlePluginComboRequest(req, url, event))
    return
  }

  if (req.method === 'GET' && isImmutableUrl(url)) {
    // A network retry of the HTML alone can replay the same broken bootstrap
    // from CacheStorage or the browser's immutable HTTP cache.
    // Leave already validated chunks alone on a congested tunnel.
    const retry = shouldReloadImmutableRequest(req, url)
    event.respondWith(cacheFirst(req, RUNTIME_CACHE, (res) => immutablePayloadOk(url, res), retry))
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

function swrPayloadOk(url, res) {
  const ct = responseContentType(res).toLowerCase()
  if (ct === '') return true
  if (ct.indexOf('text/html') !== -1) return false
  if (/\.css$/.test(url.pathname)) return ct.indexOf('text/css') === 0
  if (/\.(?:m?js)$/.test(url.pathname)) return ct.indexOf('javascript') !== -1 || ct.indexOf('ecmascript') !== -1
  return true
}

async function staleWhileRevalidate(req, cacheName, event, accept) {
  const cache = await caches.open(cacheName)
  const cached = await cache.match(req)
  const net = fetch(req).then((res) => {
    if (res && res.ok && !isEndlessResponse(res) && (!accept || accept(res))) {
      cache.put(req, typeof res.clone === 'function' ? res.clone() : res).catch(() => {})
    }
    return res
  }).catch(() => cached)
  if (cached) {
    if (event && typeof event.waitUntil === 'function') event.waitUntil(net)
    return cached
  }
  return net
}

async function cacheFirst(req, cacheName, accept, reload, onResponse) {
  const cache = await caches.open(cacheName)
  if (!reload) {
    const cached = await cache.match(req)
    if (cached && cached.ok && (!accept || accept(cached))) return cached
  }
  const request = reload ? new Request(req, { cache: 'reload' }) : req
  let res
  try {
    res = await fetch(request)
  } catch (err) {
    // A dropped TLS connection during an immutable script fetch can stop
    // the loader before the page has a chance to display a retry button.
    if (!accept || req.destination !== 'script') throw err
    res = await fetch(request)
  }
  if (res && res.ok && !isEndlessResponse(res) && (!accept || accept(res))) {
    if (onResponse) {
      try { onResponse(res) } catch (e) {}
    }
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

const KNOWN_HOSTED_STATES = new Set(['desktop_offline', 'ready', 'entitlement_paused', 'not_found'])

function sanitizeStatusUrl(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.href
  } catch (e) {
    return null
  }
}

function sanitizeDeviceName(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? trimmed.slice(0, 64) : null
}

function sanitizeIsoDate(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64) return null
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) return null
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : null
}

function classifyHostedState(raw) {
  if (raw === 'desktop_offline' || raw === 'not_found') return 'desktop_offline'
  if (raw === 'entitlement_paused') return 'entitlement_paused'
  return 'edge_outage'
}

function safeJsonForScript(value) {
  return JSON.stringify(value === undefined ? null : value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

async function readHostedMeta() {
  try {
    const cache = await caches.open(META_CACHE)
    const hit = await cache.match(META_KEY)
    if (!hit || typeof hit.json !== 'function') return null
    const parsed = await hit.json()
    const statusUrl = parsed && sanitizeStatusUrl(parsed.statusUrl)
    return statusUrl ? { ...parsed, statusUrl } : null
  } catch (e) {
    return null
  }
}

async function detectHostedOfflineMeta(preloadedMeta) {
  const meta = preloadedMeta || await readHostedMeta()
  if (!meta) return null
  const statusUrl = sanitizeStatusUrl(meta.statusUrl)
  if (!statusUrl) return null
  const base = {
    reason: 'edge_outage',
    state: null,
    deviceName: null,
    lastSeenAt: null,
    checkedAt: null,
    statusUrl
  }
  let timer = null
  try {
    let signal
    if (typeof AbortController === 'function') {
      const ac = new AbortController()
      timer = setTimeout(() => { try { ac.abort() } catch (e) {} }, 2500)
      signal = ac.signal
    }
    const res = await fetch(statusUrl, {
      mode: 'cors',
      cache: 'no-store',
      ...(signal ? { signal } : {})
    })
    if (!res || !res.ok || typeof res.json !== 'function') return base
    const payload = await res.json()
    const data = payload && payload.data && typeof payload.data === 'object' ? payload.data : null
    const root = payload && typeof payload === 'object' ? payload : null
    const rawState = (data && (data.state || data.status)) || (root && (root.state || root.status)) || ''
    const state = typeof rawState === 'string' && KNOWN_HOSTED_STATES.has(rawState) ? rawState : null
    const reason = classifyHostedState(rawState)
    const deviceName = sanitizeDeviceName(data && data.deviceName !== undefined ? data.deviceName : root && root.deviceName)
    const lastSeenAt = sanitizeIsoDate(data && data.lastSeenAt !== undefined ? data.lastSeenAt : root && root.lastSeenAt)
    const checkedAt = sanitizeIsoDate(data && data.checkedAt !== undefined ? data.checkedAt : root && root.checkedAt)
    return { reason, state, deviceName, lastSeenAt, checkedAt, statusUrl }
  } catch (e) {
    return base
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

async function detectHostedOfflineReason() {
  const info = await detectHostedOfflineMeta()
  return info ? info.reason : ''
}

async function buildOfflineFallbackResponse(preloadedMeta) {
  const offlineMeta = await detectHostedOfflineMeta(preloadedMeta)
  const offlineHeaders = {
    'Content-Type': 'text/html; charset=utf-8',
    'X-Zen-Remote-Offline': '1'
  }
  const cached = OFFLINE_TEMPLATE
    ? new Response(OFFLINE_TEMPLATE, { headers: offlineHeaders })
    : await caches.open(SHELL_CACHE).then((cache) => cache.match(OFFLINE_PATH)).catch(() => undefined)
  if (cached) {
    if (!offlineMeta || typeof cached.text !== 'function') {
      if (typeof cached.text === 'function') {
        try {
          return new Response(await cached.text(), { headers: offlineHeaders })
        } catch (e) {}
      }
      return cached
    }
    try {
      const rawHtml = await cached.text()
      const injected = rawHtml.replace(
        '</head>',
        () => '<script>window.__DSH_OFFLINE_REASON__=' + safeJsonForScript(offlineMeta.reason) +
          ';window.__DSH_OFFLINE_META__=' + safeJsonForScript(offlineMeta) + ';</script></head>'
      )
      return new Response(injected, { headers: offlineHeaders })
    } catch (e) {
      return cached
    }
  }
  return new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' + T.offlineTitle + '</title><style>body{font-family:system-ui;background:#0f1115;color:#e6e8ec;display:grid;place-content:center;min-height:100vh;margin:0;padding:0 16px;text-align:center}p{max-width:24em;line-height:1.7}</style><script>setInterval(()=>location.reload(),4000)</script><h1>' + T.offlineTitle + '</h1><p>' + T.offlineBody + '</p>',
    { headers: offlineHeaders }
  )
}

function isHtmlResponse(res) {
  return responseContentType(res).toLowerCase().indexOf('text/html') !== -1
}

function isSpaShellHtml(res, text) {
  return Boolean(
    res && res.ok && isHtmlResponse(res) &&
    typeof text === 'string' &&
    text.indexOf('id="root"') !== -1 &&
    text.indexOf('id="dsh-zen-boot"') !== -1
  )
}

function sanitizeShellHtml(text) {
  let html = String(text).replace(
    /<link\b([^>]*)\brel\s*=\s*["']?manifest["']?([^>]*)>/gi,
    '<link rel="manifest" href="/pwa/manifest.json">'
  )
  if (/<base\b/i.test(html)) {
    html = html.replace(
      /<base\b[^>]*\bhref\s*=\s*["']?\.\/?["']?[^>]*>/gi,
      '<base href="/">'
    )
  } else {
    html = html.replace(/<head\b([^>]*)>/i, '<head$1><base href="/">')
  }
  return html
}

function extractImmutableUrlsFromHtml(html) {
  const urls = []
  const seen = new Set()
  const add = (raw) => {
    if (!raw) return
    const unescaped = raw.replace(/&amp;/g, '&')
    if (/^(?:https?:|data:|blob:|mailto:|#)/i.test(unescaped)) return
    let parsed
    try { parsed = new URL(unescaped, self.location.origin + '/') } catch (e) { return }
    if (parsed.origin !== self.location.origin || (!isImmutableUrl(parsed) && !PWA_SWR_PATHS.has(parsed.pathname))) return
    const full = parsed.href
    if (!seen.has(full)) {
      seen.add(full)
      urls.push(full)
    }
  }
  const attrRe = /(?:src|href)\s*=\s*["']([^"']+)["']/gi
  let m
  while ((m = attrRe.exec(html))) add(m[1])
  return urls
}

let pairingEpoch = 0

async function prewarmImmutableUrls(urls, epoch) {
  try {
    const swrFull = Array.from(PWA_SWR_PATHS).map((p) => self.location.origin + p)
    // Limit speculative requests, never the version comparison.
    const all = Array.isArray(urls) ? urls.slice(0, 24) : []
    for (let j = 0; j < swrFull.length; j += 1) {
      if (all.indexOf(swrFull[j]) === -1) all.push(swrFull[j])
    }
    for (let i = 0; i < all.length; i += 1) {
      if (epoch !== pairingEpoch) return
      const targetUrl = all[i]
      try {
        const p = new URL(targetUrl)
        const c = await caches.open(PWA_SWR_PATHS.has(p.pathname) ? SHELL_CACHE : RUNTIME_CACHE)
        const hit = await c.match(targetUrl)
        if (epoch !== pairingEpoch) return
        if (hit) continue
        const res = await fetch(typeof Request === 'function' ? new Request(targetUrl, { credentials: 'same-origin' }) : { url: targetUrl, method: 'GET' })
        const ok = PWA_SWR_PATHS.has(p.pathname) || immutablePayloadOk(p, res)
        if (res && res.ok && !isEndlessResponse(res) && ok) {
          await c.put(targetUrl, typeof res.clone === 'function' ? res.clone() : res)
        }
      } catch (e) {}
    }
  } catch (e) {}
}

function stylesheetSignature(html) {
  const hrefs = []
  const re = /<link\b[^>]*>/gi
  let m
  while ((m = re.exec(String(html || '')))) {
    const tag = m[0]
    if (!/\brel\s*=\s*["']?stylesheet\b/i.test(tag) && !/\bas\s*=\s*["']?style\b/i.test(tag)) continue
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)
    if (href) hrefs.push(href[1].replace(/&amp;/g, '&'))
  }
  return hrefs.join('|')
}

function describeAppShell(text, etag) {
  const html = sanitizeShellHtml(text)
  const urls = extractImmutableUrlsFromHtml(html)
  return {
    html,
    urls,
    signature: urls.join('|'),
    etag: etag || '',
    boot: extractBootManifest(html),
    styles: stylesheetSignature(html),
    parts: splitLaunchHtml(text)
  }
}

// A navigation and a warm-up write exactly the same sanitized document.
// A write failure cannot undo a successful version check.
async function cacheAppShell(shell, notify, epoch) {
  if (epoch !== pairingEpoch) return
  if (shell && shell.boot) activeBoot = shell.boot
  let changed = false
  try {
    const cache = await caches.open(NAV_CACHE)
    if (notify) {
      const previous = await cache.match(APP_SHELL_KEY)
      const signature = previous && previous.headers.get('X-DSH-SW-Assets')
      changed = Boolean(signature && signature !== shell.signature)
    }
    if (epoch !== pairingEpoch) return
    const shellHeaders = {
      'Content-Type': 'text/html; charset=utf-8',
      'X-DSH-SW-Shell': '1',
      'X-DSH-SW-Assets': shell.signature
    }
    if (shell.etag) shellHeaders['ETag'] = shell.etag
    await cache.put(APP_SHELL_KEY, new Response(shell.html, {
      headers: shellHeaders
    }))
  } catch (e) { /* CacheStorage can be full or disabled. */ }
  if (epoch !== pairingEpoch) return
  if (changed) await broadcastToClients({ type: 'dsh-pwa-shell-updated' })
  await prewarmImmutableUrls(shell.urls, epoch)
}

async function storeAppShellIfValid(res) {
  const epoch = pairingEpoch
  try {
    const text = await res.text()
    if (isSpaShellHtml(res, text)) {
      const etag = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null
      await cacheAppShell(describeAppShell(text, etag), false, epoch)
    }
  } catch (e) {}
}

async function broadcastToClients(payload) {
  try {
    if (self.clients && typeof self.clients.matchAll === 'function') {
      const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      for (const client of list) {
        if (client && typeof client.postMessage === 'function') {
          client.postMessage(payload)
        }
      }
    }
  } catch (e) {}
}

async function notifyAuthLost() {
  // Drop the cache handles themselves. An already issued put can still
  // finish on the old handle, but the next device will not see its result.
  pairingEpoch++
  await Promise.allSettled([caches.delete(NAV_CACHE), caches.delete(RUNTIME_CACHE), caches.delete(PLUGIN_CACHE)])
  await broadcastToClients({ type: 'dsh-pwa-auth-lost' })
}

let activeRevalidation = null
let unreachable = false

async function revalidateAppShell(handoff) {
  const rootUrl = self.location.origin + '/'
  const cachedShell = await caches.open(NAV_CACHE).then((cache) => cache.match(APP_SHELL_KEY)).catch(() => null)
  const cachedEtag = cachedShell && cachedShell.headers && typeof cachedShell.headers.get === 'function'
    ? cachedShell.headers.get('etag')
    : null
  const rootReq = typeof Request === 'function'
    ? new Request(rootUrl, { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'text/html' } })
    : { url: rootUrl, method: 'GET', mode: 'navigate', headers: { accept: 'text/html' } }
  if (rootReq.headers && typeof rootReq.headers.set === 'function') {
    rootReq.headers.set('x-dsh-sw-revalidate', '1')
    if (cachedEtag) rootReq.headers.set('if-none-match', cachedEtag)
  } else if (rootReq.headers) {
    rootReq.headers['x-dsh-sw-revalidate'] = '1'
    if (cachedEtag) rootReq.headers['if-none-match'] = cachedEtag
  }
  try {
    let res = await fetch(rootReq)
    // The installed start_url keeps its one-use ticket. A paired phone
    // needs only the root check. Redeem only for a missing device cookie.
    if (handoff && res && res.status === 401) {
      try {
        await fetch(handoff)
        res = await fetch(rootReq)
      } catch (e) { /* The original 401 remains authoritative. */ }
    }
    if (!res) return null
    if (res.status === 401 || res.status === 403) {
      await notifyAuthLost()
      return null
    }
    if (res.status >= 500 && res.status <= 599) {
      const reason = await detectHostedOfflineReason()
      unreachable = true
      await broadcastToClients({ type: 'dsh-pwa-revalidation-status', status: 'unreachable', reason })
      return null
    }
    if (res.status === 304) {
      if (!cachedEtag) return null
      return { unchanged: true, etag: cachedEtag, urls: [], signature: '', styles: '', parts: null }
    }
    if (!res.ok || !isHtmlResponse(res) || typeof res.text !== 'function') return null
    const text = await res.text()
    if (isSpaShellHtml(res, text)) {
      const etag = res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null
      return describeAppShell(text, etag)
    }
    if (text.indexOf('data-dsh-tap-through') === -1) await notifyAuthLost()
    return null
  } catch (e) {
    const reason = await detectHostedOfflineReason()
    unreachable = true
    await broadcastToClients({ type: 'dsh-pwa-revalidation-status', status: 'unreachable', reason })
  }
}

// Share only the live version check. The event keeps background work alive
// but a blocked cache or speculative fetch must not consume the launch deadline.
function refreshAppShell(event, handoff) {
  const epoch = pairingEpoch
  const shared = activeRevalidation
  if (!shared) {
    activeRevalidation = revalidateAppShell(handoff).catch(() => null).finally(() => {
      activeRevalidation = null
    })
  }
  const checked = shared || activeRevalidation
  const background = checked.then(async (current) => {
    if (!current) return
    if (current.unchanged) {
      if (!shared && unreachable) {
        unreachable = false
        await broadcastToClients({ type: 'dsh-pwa-revalidation-status', status: 'reachable' })
      }
      return
    }
    // A warm tab can miss the broadcast while its inline script is still parsing.
    const entry = event.data && event.data.entry
    if (entry && event.source && !current.urls.includes(entry) &&
        current.urls.some((url) => url.startsWith(self.location.origin + '/assets/index-') && url.endsWith('.js'))) {
      event.source.postMessage({ type: 'dsh-pwa-entry-changed' })
    }
    if (shared) return
    if (unreachable) {
      unreachable = false
      await broadcastToClients({ type: 'dsh-pwa-revalidation-status', status: 'reachable' })
    }
    await cacheAppShell(current, true, epoch)
  })
  if (typeof event.waitUntil === 'function') event.waitUntil(background)
  return checked
}

// A host restart may change only the layout batch. Until the complete graph
// matches, the only safe part to stream is the shell without external scripts.
function splitLaunchHtml(html) {
  const end = html.lastIndexOf('</body>')
  if (end < 0 || !html.includes('id="dsh-zen-boot"')) return null
  const body = html.slice(0, end)
  let shellBody = body
  let bootScript = ''
  const bootMatch = /<script\b[^>]*>\s*globalThis\[\s*["']__DSH_BOOT__["']\s*\]\s*=[\s\S]*?<\/script>/i.exec(shellBody)
  if (bootMatch) {
    bootScript = bootMatch[0]
    shellBody = shellBody.replace(bootMatch[0], '')
  }
  const entry = /<script\b(?=[^>]*\stype\s*=\s*["']module["'])[^>]*\ssrc\s*=\s*["'](?:\.\/|\/)?assets\/index-[\w-]+\.js["'][^>]*>\s*<\/script>/i.exec(shellBody)
  if (!entry) return null
  const bootstrap = /<script\b[^>]*\ssrc\s*=\s*["'](?:\.\/|\/)?plugins\/\?\?@deepseek-ai\/dsh-client-modules\/client\.js&(?:amp;)?rev=[a-f0-9]+["'][^>]*>\s*<\/script>/i.exec(shellBody)
  const shell = (bootstrap ? shellBody.replace(bootstrap[0], '') : shellBody).replace(entry[0], '')
  if (/<script\b[^>]*\ssrc\s*=/i.test(shell)) return null
  // WebKit's preload scanner fetches retired batches as soon as it sees
  // the link, even when the corresponding script has not been released.
  const hints = []
  const splash = shell.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/\srel\s*=\s*["']?modulepreload\b/i.test(tag) && !/\sas\s*=\s*["']?script\b/i.test(tag)) return tag
    hints.push(tag)
    return ''
  })
  return { splash, scripts: bootScript + hints.join('') + (bootstrap ? bootstrap[0] : '') + entry[0], suffix: html.slice(end) }
}

async function serveCachedLaunch(cached, handoff, event) {
  const checked = refreshAppShell(event, handoff)
  const html = await cached.text()
  rememberActiveBoot(html)
  const parts = splitLaunchHtml(html)
  const cachedStyles = stylesheetSignature(sanitizeShellHtml(html))
  const retry = '<script>location.replace("/?__dsh_pwa_retry=1")</script>'
  // Streaming changes only when the splash paints. Both paths use the same
  // launch decision, including on a timeout while the HMR socket is live.
  async function finish() {
    let timer
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), 8000) })
    const current = await Promise.race([checked, timeout]).finally(() => clearTimeout(timer))
    if (current === null) return retry + (parts ? parts.suffix : '')
    if (!current) return parts ? parts.scripts + parts.suffix : html
    if (!parts) {
      if (current.unchanged) return html
      return current && current.html ? current.html : html
    }
    const verified = '<script>if(window.__DSH_PWA__)window.__DSH_PWA__.shellChecked=true</script>'
    if (current.unchanged) return verified + parts.scripts + parts.suffix
    if (current.boot) activeBoot = current.boot
    else if (current.html) rememberActiveBoot(current.html)
    // Unchanged stylesheets keep the first-frame CSS valid, so the fresh boot
    // manifest and script tail can replace the cached ones in the same stream.
    if (current.styles !== cachedStyles) return retry + parts.suffix
    const freshParts = current.parts || splitLaunchHtml(current.html)
    if (!freshParts) return retry + parts.suffix
    return verified + freshParts.scripts + parts.suffix
  }
  if (!parts || typeof ReadableStream !== 'function' || typeof TextEncoder !== 'function') {
    return new Response((parts ? parts.splash : '') + await finish(), { headers: cached.headers })
  }
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode(parts.splash))
      const tail = await finish()
      if (controller.desiredSize === null) return
      controller.enqueue(encoder.encode(tail))
      controller.close()
    },
  })
  return new Response(stream, { headers: cached.headers })
}

async function handleAppShellNavigation(req, url, event) {
  try {
    const cache = await caches.open(NAV_CACHE)
    const cached = await cache.match(APP_SHELL_KEY)
    if (cached) {
      const hasHandoffToken = url.pathname === '/lan-gate/pwa-handoff' && url.searchParams && url.searchParams.has('t')
      return await serveCachedLaunch(cached, hasHandoffToken ? req : null, event)
    }
  } catch (e) {}
  if (url.pathname === '/lan-gate/pwa-handoff') {
    return networkFirstNavigation(req)
  }
  const res = await networkFirstNavigation(req)
  if (res && res.ok && isHtmlResponse(res) && typeof res.clone === 'function') {
    const p = storeAppShellIfValid(res.clone())
    if (event && typeof event.waitUntil === 'function') event.waitUntil(p)
  }
  return res
}

async function networkFirstNavigation(req) {
  try {
    const res = await fetch(req)
    if (res && res.status >= 502 && res.status <= 504) {
      const meta = await readHostedMeta()
      if (meta) return await buildOfflineFallbackResponse(meta)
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
