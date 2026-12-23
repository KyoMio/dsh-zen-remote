'use strict'

const SHELL_CACHE = 'dsh-mobile-pwa-shell-v8'
const RUNTIME_CACHE = 'dsh-mobile-pwa-runtime-v4'
const META_CACHE = 'dsh-mobile-pwa-meta-v1'
const PLUGIN_CACHE = 'dsh-mobile-pwa-plugins-v1'
// v3 pages can start a second session list from inline code before validation.
const NAV_CACHE = 'dsh-mobile-pwa-nav-v6'
const META_KEY = '/__dsh_pwa_meta.json'
const VAPID_KEY = '/__dsh_pwa_vapid.json'
const APP_SHELL_KEY = '/__dsh_app_shell__'
const BOOT_HASHES_KEY = '/__dsh_boot_hashes__'
const OFFLINE_PATH = '/pwa/offline.html'
const OFFLINE_TEMPLATE = ''
const LAUNCH_RACE_MS = 800
const WARM_READY_FALLBACK_MS = 10000
const PREWARM_MAX_URLS = 128
const PLUGIN_PARTIAL_MAX_ENTRIES = 256
const LEGACY_WHOLE_BATCH_MAX_ENTRIES = 160
const PLUGIN_DELTA_MAX_ENTRIES = 160
const PLUGIN_DELTA_MAX_BYTES = 8000
const PLUGIN_DIRECT_CONCURRENCY = 3
const PLUGIN_DELTA_CONCURRENCY = 2
const PREWARM_CONCURRENCY = 2
const PLUGIN_CACHE_CONCURRENCY = 8
const CHUNK_CLEANUP_COALESCE_MS = 16
const MAX_PART_ENTRIES = 256
const MAX_PART_BYTES = 16 * 1024 * 1024
const MAX_PLUGIN_BATCH_BYTES = 48 * 1024 * 1024
const MAX_PARTS_TOTAL_BYTES = MAX_PLUGIN_BATCH_BYTES
const MAX_SHARED_RESPONSE_BYTES = 32 * 1024 * 1024
const MAX_UNCACHEABLE_RESPONSE_BYTES = 1024 * 1024
let pairingEpoch = 0
let launchDocSeq = 0
let latestCommittedDocSeq = 0
let navCacheWriteTail = Promise.resolve()
const SW_INSTANCE_ID = Date.now().toString(36) + '-' + (Math.random().toString(36).slice(2, 10) || '0')
function staleAuthResponse() {
  return new Response('', { status: 401, headers: { 'Cache-Control': 'no-store' } })
}

const SHELL_PATHS = new Set([
  '/pwa/manifest.json',
  '/pwa/icons/badge.svg',
  '/pwa/icons/badge-96.png',
  '/pwa/icons/icon.svg',
  '/pwa/icons/icon-192.png',
  '/pwa/icons/icon-512.png',
  '/pwa/icons/icon-maskable.svg',
  '/pwa/icons/icon-maskable-192.png',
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
  const indexEntry = /^\/assets\/index-[\w-]+\.js$/.test(url.pathname)
  if (indexEntry) return mode === '2'
  return false
}
function reloadRequest(req) {
  if (typeof Request !== 'function') return req
  try { return new Request(req, { cache: 'reload' }) } catch (e) {}
  const url = typeof req === 'string' ? req : (req && req.url ? req.url : '')
  try { return new Request(url, { cache: 'reload' }) } catch (e) { return req }
}
// cacheFirst only stores what the URL claims to be. A 200 HTML/SPA-fallback or
// error page served at an asset URL (deploy race, login wall, revoked device)
// must never become a permanent "asset" in CacheStorage.
function responseContentType(res) {
  try { return res && res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('content-type') || '') : '' } catch (e) { return '' }
}
function mediaTypeOf(value) {
  return String(value || '').split(';')[0].trim().toLowerCase()
}
function isJsMimeType(value) {
  const m = mediaTypeOf(value)
  return m === 'text/javascript' || m === 'application/javascript' || m === 'application/x-javascript'
}
function isCssMimeType(value) {
  return mediaTypeOf(value) === 'text/css'
}
function responseMediaType(res) {
  return mediaTypeOf(responseContentType(res))
}
function responseCacheControl(res) {
  try { return res && res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('cache-control') || '').toLowerCase() : '' } catch (e) { return '' }
}
function isNoStoreOrPrivate(res) {
  const cc = responseCacheControl(res)
  return /\bno-store\b/.test(cc) || /\bprivate\b/.test(cc)
}
function responseIsCacheable(res) {
  return !isNoStoreOrPrivate(res)
}
function hasPartFramingHeaders(res) {
  return Boolean(responseHeader(res, 'x-dsh-part-meta') || responseHeader(res, 'x-dsh-part-lengths'))
}
function isCacheEntryEligible(url, res) {
  if (!url || !res || !res.ok) return false
  if (!responseIsCacheable(res)) return false
  if (hasPartFramingHeaders(res)) return false
  const pathname = String(url.pathname || '')
  if (pathname === '/pwa/direct/ice' ||
      pathname === '/_dsh/zen-remote/file-download' || pathname.indexOf('/_dsh/zen-remote/file-download/') === 0 ||
      pathname === '/_dsh/zen-remote/file-ticket' || pathname.indexOf('/_dsh/zen-remote/file-ticket/') === 0) return false
  const media = mediaTypeOf(responseContentType(res))
  if (media === '') return false
  if (pathname === OFFLINE_PATH) return media === 'text/html'
  if (/\.html?$/i.test(pathname)) return false
  if (/\.css$/i.test(pathname)) return isCssMimeType(media)
  if (/\.(?:m?js)$/i.test(pathname)) return isJsMimeType(media)
  if (pathname === '/pwa/manifest.json') return media === 'application/manifest+json' || media === 'application/json'
  if (/\.png$/i.test(pathname)) return media === 'image/png'
  if (/\.svg$/i.test(pathname)) return media === 'image/svg+xml'
  if (/\.ico$/i.test(pathname)) return media === 'image/x-icon' || media === 'image/vnd.microsoft.icon'
  if (/\.webp$/i.test(pathname)) return media === 'image/webp'
  if (/\.jpe?g$/i.test(pathname)) return media === 'image/jpeg'
  if (/\.gif$/i.test(pathname)) return media === 'image/gif'
  if (/\.avif$/i.test(pathname)) return media === 'image/avif'
  if (/\.(?:woff2?|ttf|otf|eot)$/i.test(pathname)) return media.indexOf('font/') === 0 || media === 'application/octet-stream'
  if (pathname.indexOf('/__dsh_plugin_hash__/') === 0 || pathname.indexOf('/__dsh_chunk_hash__/') === 0) return isJsMimeType(media)
  if (pathname.indexOf('/plugins/') === 0) return isJsMimeType(media)
  return isJsMimeType(media) || isCssMimeType(media) ||
    media === 'application/json' || media === 'text/plain' || media === 'application/octet-stream' ||
    media.indexOf('font/') === 0 || media.indexOf('image/') === 0
}
async function isExplicitDeviceRevocation(res) {
  if (!res) return false
  if (res.status === 401) return true
  if (res.status !== 403) return false
  try {
    if (typeof res.clone !== 'function') return false
    const copy = res.clone()
    if (!copy || typeof copy.json !== 'function') return false
    const body = await copy.json()
    if (!body || typeof body !== 'object') return false
    return body.reason === 'device-revoked' || body.reason === 'unpaired' || body.reason === 'device-required'
  } catch (e) { return false }
}
function weakEtagEquals(a, b) {
  const norm = (value) => String(value || '').trim().replace(/^W\//i, '')
  const left = norm(a)
  const right = norm(b)
  return left !== '' && left === right
}
function eachHtmlAttr(attrs, fn) {
  const text = String(attrs || '')
  const re = /([^\s=<>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`<>]+))/g
  let m
  while ((m = re.exec(text))) {
    let value = m[4]
    if (m[2] !== undefined) value = m[2]
    else if (m[3] !== undefined) value = m[3]
    fn(m[1].toLowerCase(), value)
  }
}
function readHtmlAttr(attrs, name) {
  const target = String(name || '').toLowerCase()
  let found = false
  let result = ''
  eachHtmlAttr(attrs, (key, value) => {
    if (!found && key === target) {
      found = true
      result = value
    }
  })
  return result
}
function findHtmlTagEnd(text, from) {
  let quote = ''
  for (let i = from; i < text.length; i += 1) {
    const ch = text.charAt(i)
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}
function skipHtmlComment(text, from) {
  const p = from + 4
  // HTML5 abruptly closed empty comments: `<!-->` and `<!--->`.
  if (text.charAt(p) === '>') return p + 1
  if (text.charAt(p) === '-' && text.charAt(p + 1) === '>') return p + 2
  const close = text.indexOf('-->', p)
  const bang = text.indexOf('--!>', p)
  if (close < 0 && bang < 0) return text.length
  if (bang >= 0 && (close < 0 || bang < close)) return bang + 4
  return close + 3
}
const RAW_TEXT_TAGS = new Set(['script', 'style', 'title', 'textarea'])
const FOREIGN_ROOT_TAGS = new Set(['svg', 'math'])
function isHtmlSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f'
}
function isSelfClosingTag(attrs) {
  const s = String(attrs || '')
  let i = 0
  while (i < s.length) {
    const start = i
    const ch = s.charAt(i)
    if (isHtmlSpace(ch)) {
      i += 1
    } else if (ch === '/') {
      if (i === s.length - 1) return true
      i += 1
    } else if (ch === '=') {
      i += 1
    } else {
      while (i < s.length && !isHtmlSpace(s.charAt(i)) && s.charAt(i) !== '/' && s.charAt(i) !== '=') i += 1
      while (i < s.length && isHtmlSpace(s.charAt(i))) i += 1
      if (s.charAt(i) === '=') {
        i += 1
        while (i < s.length && isHtmlSpace(s.charAt(i))) i += 1
        const quote = s.charAt(i)
        if (quote === '"' || quote === "'") {
          const closeQuote = s.indexOf(quote, i + 1)
          i = closeQuote < 0 ? s.length : closeQuote + 1
        } else {
          while (i < s.length && !isHtmlSpace(s.charAt(i))) i += 1
        }
      }
    }
    if (i <= start) i = start + 1
  }
  return false
}
function eachHtmlTag(html, fn, includeClosing) {
  const text = String(html || '')
  const len = text.length
  let i = 0
  let foreignDepth = 0
  while (i < len) {
    const lt = text.indexOf('<', i)
    if (lt < 0) break
    if (text.slice(lt, lt + 4) === '<!--') { i = skipHtmlComment(text, lt); continue }
    if (text.charAt(lt + 1) === '/') {
      let closeNameEnd = lt + 2
      while (closeNameEnd < len && !/[\t\n\f\r />]/.test(text.charAt(closeNameEnd))) closeNameEnd += 1
      const closeName = text.slice(lt + 2, closeNameEnd).toLowerCase()
      const closeEnd = findHtmlTagEnd(text, closeNameEnd)
      if (closeEnd < 0) { i = lt + 2; continue }
      if (FOREIGN_ROOT_TAGS.has(closeName) && foreignDepth > 0) foreignDepth -= 1
      if (includeClosing) {
        const closeAttrs = text.slice(closeNameEnd, closeEnd)
        fn(closeName, closeAttrs, { name: closeName, attrs: closeAttrs, start: lt, end: closeEnd + 1, closeStart: -1, closeEnd: -1, closing: true })
      }
      i = closeEnd + 1
      continue
    }
    if (!/[A-Za-z]/.test(text.charAt(lt + 1))) { i = lt + 1; continue }
    let nameEnd = lt + 1
    while (nameEnd < len && !/[\t\n\f\r /><]/.test(text.charAt(nameEnd))) nameEnd += 1
    const tagName = text.slice(lt + 1, nameEnd).toLowerCase()
    const openEnd = findHtmlTagEnd(text, nameEnd)
    if (openEnd < 0) break
    const attrs = text.slice(nameEnd, openEnd)
    const tag = { name: tagName, attrs, start: lt, end: openEnd + 1, closeStart: -1, closeEnd: -1 }
    const htmlRawText = RAW_TEXT_TAGS.has(tagName) &&
      (nameEnd === len || /[\t\n\f\r />]/.test(text.charAt(nameEnd)))
    let selfClosing = isSelfClosingTag(attrs)
    if (foreignDepth === 0 && htmlRawText) selfClosing = false
    const isRawText = !selfClosing && htmlRawText &&
      !(foreignDepth > 0 && tagName === 'title')
    if (isRawText) {
      const closeRe = new RegExp('</' + tagName + '[\\t\\n\\f\\r ]*>', 'gi')
      closeRe.lastIndex = openEnd + 1
      const close = closeRe.exec(text)
      if (close) {
        tag.closeStart = close.index
        tag.closeEnd = close.index + close[0].length
      }
    }
    fn(tagName, attrs, tag)
    if (!selfClosing && !isRawText && FOREIGN_ROOT_TAGS.has(tagName)) foreignDepth += 1
    i = tag.closeEnd > 0 ? tag.closeEnd : (isRawText ? len : openEnd + 1)
  }
}
function applyHtmlEdits(source, edits) {
  if (!edits.length) return source
  const sorted = edits.slice().sort((a, b) => a.start - b.start || (a.end - a.start) - (b.end - b.start))
  let out = ''
  let cursor = 0
  for (const edit of sorted) {
    if (edit.start < cursor) continue
    out += source.slice(cursor, edit.start) + edit.text
    cursor = edit.end
  }
  return out + source.slice(cursor)
}
function decodeHtmlAttr(value) {
  return String(value || '').replace(/&amp;/g, '&')
}
function immutablePayloadOk(url, res) {
  const ct = responseMediaType(res)
  if (ct === '') return false
  if (/\.css$/i.test(url.pathname)) return isCssMimeType(ct)
  if (/\.(?:m?js)$/i.test(url.pathname)) return isJsMimeType(ct)
  if (url.pathname.indexOf('/plugins/') === 0) return isJsMimeType(ct)
  // DSH's static server treats fonts (and some images) as octet-stream — the
  // extension is still the payload's identity, and an HTML page never carries
  // that type.
  if (/\.(?:woff2?|ttf|otf|eot)$/i.test(url.pathname)) return ct.indexOf('font/') === 0 || ct.indexOf('application/octet-stream') === 0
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
function isSafePluginId(id) {
  if (typeof id !== 'string' || id.length < 1 || id.length > 200) return false
  if (!/^[A-Za-z0-9@][A-Za-z0-9@._\/-]*$/.test(id)) return false
  return id.indexOf('..') === -1 && id.indexOf('//') === -1 && id.charAt(id.length - 1) !== '/'
}
function isHexRev(rev) {
  return typeof rev === 'string' && /^[0-9a-f]{8,}$/i.test(rev)
}
function bootSignatureOf(graph) {
  try {
    if (!graph || typeof graph !== 'object' || !Array.isArray(graph.entries) || !Array.isArray(graph.batches)) return ''
    const entries = graph.entries.map((row) => [
      String(row && row.id || ''),
      String(row && row.rev || ''),
      String(row && row.url || '')
    ])
    const batches = graph.batches.map((row) => [
      String(row && row.phase || ''),
      String(row && row.url || ''),
      String(row && row.rev || ''),
      Array.isArray(row && row.entries) ? row.entries.map((id) => String(id)) : []
    ])
    const release = graph.release && typeof graph.release === 'object'
      ? [String(graph.release.version || ''), String(graph.release.commit || '')]
      : null
    return JSON.stringify({
      rev: typeof graph.rev === 'string' ? graph.rev : '',
      release: release,
      entries: entries,
      batches: batches
    })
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
      if (!isSafePluginId(row.id) || !isHexRev(row.rev)) continue
      entries.set(row.id, { id: row.id, rev: row.rev, url: typeof row.url === 'string' ? row.url : '', hash: '' })
    }
    if (entries.size === 0) return null
    const batches = new Map()
    for (const batch of graph.batches) {
      if (!batch || typeof batch.url !== 'string' || typeof batch.rev !== 'string' || !Array.isArray(batch.entries)) continue
      if (!isHexRev(batch.rev)) continue
      const ids = []
      let valid = true
      for (const id of batch.entries) {
        if (typeof id !== 'string' || !entries.has(id)) { valid = false; break }
        if (ids.indexOf(id) === -1) ids.push(id)
      }
      if (!valid || ids.length === 0) continue
      const key = normalizeManifestRoute('/plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=' + batch.rev)
      if (!key || key.indexOf('/plugins/') !== 0) continue
      if (key !== normalizeManifestRoute(batch.url)) continue
      batches.set(key, ids)
    }
    const singles = new Map()
    entries.forEach((entry) => {
      const key = normalizeManifestRoute('/plugins/??' + entry.id + '/client.js&rev=' + entry.rev)
      if (!key) return
      if (entry.url && normalizeManifestRoute(entry.url) !== key) return
      singles.set(key, [entry.id])
    })
    const releaseKey = graph.release && typeof graph.release === 'object'
      ? (String(graph.release.version || '') + (graph.release.commit ? '@' + String(graph.release.commit) : ''))
      : ''
    return {
      rev: typeof graph.rev === 'string' ? graph.rev : '',
      releaseKey,
      hashesLoaded: false,
      entries,
      batches,
      singles,
      signature: bootSignatureOf(graph)
    }
  } catch (e) { return null }
}
let activeBoot = null
let activeBootInvalidated = false
let activeBootInvalidatedEpoch = -1
let bootInvalidationSeq = 0
const recentBoots = []
const knownBootHashes = new Map()
const knownOwnerRevHashes = new Map()
function recordKnownOwnerHash(id, rev, hash) {
  if (!isSafePluginId(id) || !isHexRev(rev) || !isContentHash(hash)) return
  const key = id + '\u0000' + rev
  if (knownOwnerRevHashes.has(key)) knownOwnerRevHashes.delete(key)
  knownOwnerRevHashes.set(key, hash.toLowerCase())
  while (knownOwnerRevHashes.size > 256) {
    const first = knownOwnerRevHashes.keys().next()
    if (first.done) break
    knownOwnerRevHashes.delete(first.value)
  }
}
function recordKnownBootHashes(bootRev, hashes) {
  if (!bootRev || !hashes || typeof hashes !== 'object') return
  if (knownBootHashes.has(bootRev)) knownBootHashes.delete(bootRev)
  knownBootHashes.set(bootRev, hashes)
  while (knownBootHashes.size > 4) {
    const first = knownBootHashes.keys().next()
    if (first.done) break
    knownBootHashes.delete(first.value)
  }
}
function applyHashesToBoot(boot, hashes) {
  if (!boot || !boot.entries || !hashes || typeof hashes !== 'object') return false
  let missing = 0
  boot.entries.forEach((row, id) => {
    const h = hashes[id]
    if (isContentHash(h)) {
      row.hash = h.toLowerCase()
      recordKnownOwnerHash(id, row.rev, row.hash)
    } else if (!isContentHash(row.hash)) {
      missing += 1
    }
  })
  if (missing === 0 && boot.entries.size > 0) boot.hashesLoaded = true
  return boot.hashesLoaded
}
async function persistBootHashes(boot, epoch) {
  if (epoch !== pairingEpoch || !boot || !boot.rev || !boot.entries || boot.entries.size === 0) return
  const hashes = {}
  let count = 0
  boot.entries.forEach((row, id) => {
    if (isContentHash(row.hash)) {
      hashes[id] = row.hash.toLowerCase()
      recordKnownOwnerHash(id, row.rev, row.hash)
      count += 1
    }
  })
  if (count === 0) return
  recordKnownBootHashes(boot.rev, hashes)
  try {
    const nav = await caches.open(NAV_CACHE)
    if (epoch !== pairingEpoch) return
    await nav.put(BOOT_HASHES_KEY, new Response(JSON.stringify({ rev: boot.rev, hashes }), {
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    }))
  } catch (e) {}
}
async function loadCachedBootHashes(boot, epoch) {
  if (epoch !== pairingEpoch || !boot || !boot.rev) return false
  const mem = knownBootHashes.get(boot.rev)
  if (mem && applyHashesToBoot(boot, mem)) return true
  try {
    const nav = await caches.open(NAV_CACHE)
    if (epoch !== pairingEpoch) return false
    const res = await nav.match(BOOT_HASHES_KEY)
    if (epoch !== pairingEpoch || !res || !res.ok || typeof res.json !== 'function') return false
    const body = await res.json()
    if (epoch !== pairingEpoch || !body || body.rev !== boot.rev || !body.hashes || typeof body.hashes !== 'object') return false
    recordKnownBootHashes(boot.rev, body.hashes)
    return applyHashesToBoot(boot, body.hashes)
  } catch (e) {}
  return false
}
function invalidateActiveBoot() {
  activeBoot = null
  recentBoots.length = 0
  activeBootInvalidated = true
  activeBootInvalidatedEpoch = pairingEpoch
  bootInvalidationSeq += 1
}
function rememberValidBoot(boot) {
  if (activeBoot && boot && activeBoot.signature !== boot.signature) {
    const idx = recentBoots.findIndex((b) => b.signature === activeBoot.signature)
    if (idx >= 0) recentBoots.splice(idx, 1)
    recentBoots.unshift(activeBoot)
    if (recentBoots.length > 2) recentBoots.length = 2
  }
  if (boot && boot.rev) {
    const mem = knownBootHashes.get(boot.rev)
    if (mem) applyHashesToBoot(boot, mem)
  }
  activeBoot = boot
  activeBootInvalidated = false
  activeBootInvalidatedEpoch = -1
}
function rememberActiveBoot(html, fresh) {
  const boot = extractBootManifest(html)
  if (boot) {
    if (fresh !== false || !activeBootInvalidated) rememberValidBoot(boot)
  } else if (String(html || '').indexOf('id="root"') !== -1) {
    invalidateActiveBoot()
  }
  return boot
}
async function getActiveBoot(expectedEpoch) {
  if (activeBoot) return activeBoot
  if (activeBootInvalidated) {
    if (activeBootInvalidatedEpoch === pairingEpoch) return null
    activeBootInvalidated = false
    activeBootInvalidatedEpoch = -1
  }
  const invalidations = bootInvalidationSeq
  const epoch = pairingEpoch
  const aborted = () => invalidations !== bootInvalidationSeq || epoch !== pairingEpoch || activeBootInvalidated ||
    (expectedEpoch !== undefined && expectedEpoch !== epoch)
  const resume = () => {
    if (aborted()) return { boot: null }
    if (activeBoot) return { boot: activeBoot }
    return null
  }
  try {
    const cache = await caches.open(NAV_CACHE)
    let hit = resume()
    if (hit) return hit.boot
    const cached = await cache.match(APP_SHELL_KEY)
    hit = resume()
    if (hit) return hit.boot
    if (cached && typeof cached.text === 'function') {
      const text = await cached.text()
      hit = resume()
      if (hit) return hit.boot
      const boot = extractBootManifest(text)
      if (boot) {
        hit = resume()
        if (hit) return hit.boot
        rememberValidBoot(boot)
        return boot
      }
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
  const seen = new Set()
  for (const id of ids) {
    const row = boot.entries.get(id)
    if (!row) return null
    const k = row.id + '\u0000' + row.rev
    if (seen.has(k)) continue
    seen.add(k)
    entries.push({ id: row.id, rev: row.rev, hash: row.hash || '' })
  }
  return entries.length ? entries : null
}
function isContentHash(value) {
  return typeof value === 'string' && /^[0-9a-f]{16,64}$/i.test(value)
}
function parsePartHashes(header, expectedLen) {
  if (typeof header !== 'string' || header === '') return null
  const pieces = header.split(',')
  if (pieces.length === 0 || pieces.length > MAX_PART_ENTRIES) return null
  if (typeof expectedLen === 'number' && pieces.length !== expectedLen) return null
  const out = []
  for (const piece of pieces) {
    const trimmed = piece.trim()
    if (!isContentHash(trimmed)) return null
    out.push(trimmed.toLowerCase())
  }
  return out
}
function pluginCacheUrl(id, rev) {
  return self.location.origin + '/plugins/??' + id + '/client.js&rev=' + rev
}
function pluginHashCacheUrl(id, hash) {
  return self.location.origin + '/__dsh_plugin_hash__/' + encodeURIComponent(id) + '?h=' + String(hash).toLowerCase()
}
const PLUGIN_CHUNK_PATH_RE = /^\/plugins\/(@[^/]+\/[^/]+|[^@/][^/]*)\/(client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js)$/
function parsePluginChunkUrl(url) {
  if (!url || typeof url.pathname !== 'string') return null
  const m = PLUGIN_CHUNK_PATH_RE.exec(url.pathname)
  if (!m || !isSafePluginId(m[1])) return null
  const revMatch = IMMUTABLE_REV_RE.exec(url.search || '')
  if (!revMatch || !isHexRev(revMatch[1])) return null
  return { ownerId: m[1], fileName: m[2], rev: revMatch[1] }
}
function pluginChunkHashCacheUrl(ownerId, fileName, ownerHash, releaseKey) {
  return self.location.origin + '/__dsh_chunk_hash__/' + encodeURIComponent(ownerId) + '/' + encodeURIComponent(fileName) +
    '?h=' + String(ownerHash).toLowerCase() +
    (releaseKey ? '&r=' + encodeURIComponent(releaseKey) : '')
}
let hasWrittenPluginHash = false
let hasWrittenChunkHash = false
const inFlightCacheProbes = new Map()
async function cacheHasPathPrefix(cache, prefix) {
  if (!cache || typeof cache.keys !== 'function') return false
  try {
    const keys = await cache.keys()
    for (const req of keys) {
      const raw = typeof req === 'string' ? req : (req && req.url ? req.url : '')
      try {
        if (new URL(raw, self.location.origin).pathname.indexOf(prefix) === 0) return true
      } catch (e) {}
    }
  } catch (e) {}
  return false
}
function hasCachedPluginHashes(cache, epoch) {
  const probeEpoch = typeof epoch === 'number' ? epoch : pairingEpoch
  if (probeEpoch !== pairingEpoch) return Promise.resolve(false)
  if (hasWrittenPluginHash) return Promise.resolve(true)
  return shareInFlight(inFlightCacheProbes, 'plugin-hashes', probeEpoch, async () => {
    if (probeEpoch !== pairingEpoch) return false
    if (hasWrittenPluginHash) return true
    const found = await cacheHasPathPrefix(cache, '/__dsh_plugin_hash__/')
    if (probeEpoch !== pairingEpoch) return false
    if (found) hasWrittenPluginHash = true
    return found
  })
}
function hasCachedChunkHashes(cache, epoch) {
  const probeEpoch = typeof epoch === 'number' ? epoch : pairingEpoch
  if (probeEpoch !== pairingEpoch) return Promise.resolve(false)
  if (hasWrittenChunkHash) return Promise.resolve(true)
  return shareInFlight(inFlightCacheProbes, 'chunk-hashes', probeEpoch, async () => {
    if (probeEpoch !== pairingEpoch) return false
    if (hasWrittenChunkHash) return true
    const found = await cacheHasPathPrefix(cache, '/__dsh_chunk_hash__/')
    if (probeEpoch !== pairingEpoch) return false
    if (found) hasWrittenChunkHash = true
    return found
  })
}
function isJsPayload(res) {
  return isJsMimeType(responseContentType(res))
}
function parsePartMeta(header) {
  if (typeof header !== 'string' || header === '') return null
  try {
    const meta = JSON.parse(header)
    if (!Array.isArray(meta) || meta.length === 0) return null
    if (meta.length > MAX_PART_ENTRIES) return null
    const out = []
    for (const item of meta) {
      if (!item || typeof item.id !== 'string' || typeof item.rev !== 'string') return null
      if (!isSafePluginId(item.id) || !isHexRev(item.rev)) return null
      out.push({ id: item.id, rev: item.rev })
    }
    return out
  } catch (e) { return null }
}
function parsePartLengths(header) {
  if (typeof header !== 'string' || header === '') return null
  const pieces = header.split(',')
  if (pieces.length === 0 || pieces.length > MAX_PART_ENTRIES) return null
  const out = []
  let total = 0
  for (const piece of pieces) {
    const trimmed = piece.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const value = Number(trimmed)
    if (!Number.isSafeInteger(value) || value > MAX_PART_BYTES) return null
    total += value
    if (!Number.isSafeInteger(total) || total > MAX_PARTS_TOTAL_BYTES) return null
    out.push(value)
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
async function storePluginParts(meta, parts, epoch, hashes) {
  if (epoch !== pairingEpoch) return
  if (!meta || !parts || meta.length !== parts.length) return
  for (let i = 0; i < meta.length; i += 1) {
    if (!isSafePluginId(meta[i].id) || !isHexRev(meta[i].rev)) return
  }
  let cache
  try { cache = await caches.open(PLUGIN_CACHE) } catch (e) { return }
  if (epoch !== pairingEpoch) return
  const writtenHashes = new Map()
  const shouldStop = () => epoch !== pairingEpoch
  await runBoundedPool(meta, PLUGIN_CACHE_CONCURRENCY, shouldStop, async (item, i) => {
    if (epoch !== pairingEpoch) return
    const rawHash = hashes && isContentHash(hashes[i]) ? hashes[i].toLowerCase() : (isContentHash(item.hash) ? item.hash.toLowerCase() : '')
    const targetUrl = rawHash ? pluginHashCacheUrl(item.id, rawHash) : pluginCacheUrl(item.id, item.rev)
    try {
      await cache.put(targetUrl, new Response(parts[i], {
        headers: { 'Content-Type': 'text/javascript; charset=utf-8' }
      }))
      if (epoch !== pairingEpoch) return
      if (rawHash) {
        hasWrittenPluginHash = true
        writtenHashes.set(item.id, targetUrl)
        recordKnownOwnerHash(item.id, item.rev, rawHash)
        if (activeBoot && activeBoot.entries) {
          const activeRow = activeBoot.entries.get(item.id)
          if (activeRow && activeRow.rev === item.rev) activeRow.hash = rawHash
        }
      }
    } catch (e) {}
  })
  if (epoch !== pairingEpoch) return
  if (writtenHashes.size > 0 && typeof cache.keys === 'function' && epoch === pairingEpoch) {
    try {
      const existingKeys = await cache.keys()
      if (epoch !== pairingEpoch) return
      const encodedIds = new Map()
      writtenHashes.forEach((keepUrl, id) => {
        encodedIds.set('/__dsh_plugin_hash__/' + encodeURIComponent(id), keepUrl)
      })
      const staleKeys = []
      for (const req of existingKeys) {
        const raw = typeof req === 'string' ? req : (req && req.url ? req.url : '')
        if (!raw) continue
        let parsed
        try { parsed = new URL(raw, self.location.origin) } catch (e) { continue }
        const keepUrl = encodedIds.get(parsed.pathname)
        if (keepUrl) {
          if (parsed.href !== keepUrl) staleKeys.push(req)
          continue
        }
        if (parsed.pathname === '/plugins/' && parsed.search.indexOf('??') === 0) {
          const suffixIdx = parsed.search.indexOf('/client.js&rev=')
          if (suffixIdx > 2) {
            const legacyId = parsed.search.slice(2, suffixIdx)
            if (writtenHashes.has(legacyId)) staleKeys.push(req)
          }
        }
      }
      if (staleKeys.length > 0 && epoch === pairingEpoch) {
        await runBoundedPool(staleKeys, PLUGIN_CACHE_CONCURRENCY, shouldStop, async (req) => {
          if (epoch !== pairingEpoch) return
          try { await cache.delete(req) } catch (e) {}
        })
      }
    } catch (e) {}
  }
  if (writtenHashes.size > 0 && activeBoot && activeBoot.rev && activeBoot.entries && activeBoot.entries.size > 0 && epoch === pairingEpoch) {
    let complete = true
    activeBoot.entries.forEach((row) => {
      if (!isContentHash(row.hash)) complete = false
    })
    if (complete) {
      activeBoot.hashesLoaded = true
      await persistBootHashes(activeBoot, epoch)
    }
  }
}
function partsMetaMatches(meta, expectedEntries) {
  if (!expectedEntries) return true
  if (!meta || meta.length !== expectedEntries.length) return false
  for (let i = 0; i < expectedEntries.length; i += 1) {
    if (!meta[i] || meta[i].id !== expectedEntries[i].id || meta[i].rev !== expectedEntries[i].rev) return false
  }
  return true
}
async function splitComboResponseIntoParts(res, epoch, expectedEntries) {
  if (epoch !== pairingEpoch) return null
  if (!isJsPayload(res)) return null
  const meta = parsePartMeta(responseHeader(res, 'x-dsh-part-meta'))
  const lengths = parsePartLengths(responseHeader(res, 'x-dsh-part-lengths'))
  if (!meta || !lengths || meta.length !== lengths.length) return null
  if (!partsMetaMatches(meta, expectedEntries)) return null
  if (typeof res.arrayBuffer !== 'function') return null
  const buf = await res.arrayBuffer()
  if (epoch !== pairingEpoch) return null
  const parts = splitPartsBuffer(buf, lengths)
  if (!parts) return null
  if (epoch !== pairingEpoch) return null
  await storePluginParts(meta, parts, epoch)
  if (epoch !== pairingEpoch) return null
  return { meta, parts }
}
function responseHeader(res, name) {
  try { return res && res.headers && typeof res.headers.get === 'function' ? res.headers.get(name) : null } catch (e) { return null }
}
function createPluginByteBudget(initialBytes) {
  let used = Math.max(0, Number(initialBytes) || 0)
  let exceeded = used > MAX_PLUGIN_BATCH_BYTES
  return {
    used() { return used },
    remaining() { return Math.max(0, MAX_PLUGIN_BATCH_BYTES - used) },
    exceeded() { return exceeded },
    add(bytes) {
      used += Math.max(0, Number(bytes) || 0)
      if (used > MAX_PLUGIN_BATCH_BYTES) exceeded = true
      return !exceeded
    }
  }
}
function pluginBatchTooLargeResponse() {
  return new Response('', { status: 502, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}
function concatPluginParts(parts) {
  const sep = new Uint8Array([10, 59, 10])
  let total = parts.length > 1 ? sep.length * (parts.length - 1) : 0
  for (const part of parts) {
    if (!part || typeof part.length !== 'number') throw new Error('invalid-plugin-part')
    total += part.length
  }
  if (!Number.isSafeInteger(total) || total > MAX_PLUGIN_BATCH_BYTES) throw new Error('plugin-batch-too-large')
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
function partsBufferByteLength(lengths) {
  if (!Array.isArray(lengths) || lengths.length === 0) return 0
  let total = 3 * (lengths.length - 1)
  for (const len of lengths) total += len
  return total
}
function assembleComboResponse(parts) {
  let bytes
  try {
    bytes = concatPluginParts(parts)
  } catch (e) {
    return pluginBatchTooLargeResponse()
  }
  return new Response(bytes, {
    status: 200,
    headers: { 'Content-Type': 'text/javascript; charset=utf-8' }
  })
}
async function readPluginParts(cache, entries, epoch, initialBytes) {
  const parts = new Array(entries.length)
  const missFlags = new Array(entries.length)
  let bytes = Math.max(0, Number(initialBytes) || 0)
  let stale = epoch !== pairingEpoch
  let overflow = bytes > MAX_PLUGIN_BATCH_BYTES
  const shouldStop = () => {
    if (epoch !== pairingEpoch) {
      stale = true
      return true
    }
    return stale || overflow
  }
  await runBoundedPool(entries, PLUGIN_CACHE_CONCURRENCY, shouldStop, async (entry, i) => {
    if (shouldStop()) return
    let hit = null
    let matchedUrl = ''
    if (entry.hash && isContentHash(entry.hash)) {
      const hashUrl = pluginHashCacheUrl(entry.id, entry.hash)
      try { hit = await cache.match(hashUrl) } catch (e) {}
      if (shouldStop()) return
      if (hit) matchedUrl = hashUrl
    }
    if (!hit) {
      const partUrl = pluginCacheUrl(entry.id, entry.rev)
      try { hit = await cache.match(partUrl) } catch (e) {}
      if (shouldStop()) return
      if (hit) matchedUrl = partUrl
    }
    if (hit) {
      if (hit.ok && isCacheEntryEligible(requestUrlObject(matchedUrl), hit)) {
        try {
          const part = await readResponseBytes(hit, MAX_PART_BYTES)
          if (shouldStop()) return
          bytes += part.length
          if (bytes > MAX_PLUGIN_BATCH_BYTES) {
            overflow = true
            return
          }
          parts[i] = part
          return
        } catch (e) {}
      }
      if (shouldStop()) return
      try { await cache.delete(matchedUrl) } catch (e) {}
      if (shouldStop()) return
    }
    missFlags[i] = entry
  })
  if (stale || epoch !== pairingEpoch) return { stale: true }
  const misses = []
  for (let i = 0; i < missFlags.length; i += 1) {
    if (missFlags[i]) misses.push({ index: i, entry: missFlags[i] })
  }
  if (overflow) return { parts, misses, bytes, overflow: true }
  return { parts, misses, bytes }
}
async function readMissingPluginParts(cache, entries, hits, epoch) {
  const prevMisses = hits.misses
  const missEntries = prevMisses.map((miss) => entries[miss.index] || miss.entry)
  const retryHits = await readPluginParts(cache, missEntries, epoch, hits.bytes)
  if (epoch !== pairingEpoch || retryHits.stale) return { stale: true }
  if (retryHits.overflow) return { parts: hits.parts, misses: prevMisses, bytes: retryHits.bytes, overflow: true }
  const parts = hits.parts
  const remainingMisses = []
  let retryMissPos = 0
  for (let j = 0; j < prevMisses.length; j += 1) {
    const origIndex = prevMisses[j].index
    const updatedEntry = missEntries[j]
    if (retryMissPos < retryHits.misses.length && retryHits.misses[retryMissPos].index === j) {
      remainingMisses.push({ index: origIndex, entry: updatedEntry })
      retryMissPos += 1
    } else {
      parts[origIndex] = retryHits.parts[j]
    }
  }
  return { parts, misses: remainingMisses, bytes: retryHits.bytes }
}
const inFlightPartFetches = new Map()
const inFlightDeltaFetches = new Map()
const inFlightComboFetches = new Map()
const inFlightHashFetches = new Map()
function shareInFlight(map, key, epoch, factory) {
  const existing = map.get(key)
  if (existing && existing.epoch === epoch) return existing.promise
  const promise = Promise.resolve().then(factory).finally(() => {
    const current = map.get(key)
    if (current && current.promise === promise) map.delete(key)
  })
  map.set(key, { epoch, promise })
  return promise
}
function clearInFlightFetches() {
  inFlightPartFetches.clear()
  inFlightDeltaFetches.clear()
  inFlightComboFetches.clear()
  inFlightHashFetches.clear()
  inFlightCacheProbes.clear()
}
async function runBoundedPool(items, concurrency, shouldStop, workerFn) {
  if (!Array.isArray(items) || items.length === 0) return
  const stop = typeof shouldStop === 'function' ? shouldStop : () => false
  const limit = Math.max(1, Math.min(Math.floor(Number(concurrency) || 1), items.length))
  let nextIndex = 0
  let halted = false
  let failed = false
  let firstError
  const recordError = (error) => {
    halted = true
    if (!failed) {
      failed = true
      firstError = error
    }
  }
  const shouldHalt = () => {
    if (halted) return true
    try {
      if (stop()) {
        halted = true
        return true
      }
    } catch (error) {
      recordError(error)
      return true
    }
    return false
  }
  async function runWorker() {
    while (true) {
      if (shouldHalt()) return
      const index = nextIndex
      if (index >= items.length) return
      nextIndex += 1
      try {
        await workerFn(items[index], index)
      } catch (error) {
        recordError(error)
        return
      }
    }
  }
  const workers = []
  for (let i = 0; i < limit; i += 1) workers.push(runWorker())
  await Promise.allSettled(workers)
  if (failed) throw firstError
}
function fetchBootPluginHashesShared(boot, epoch) {
  if (!boot) return Promise.resolve({ kind: 'unavailable' })
  if (boot.hashesLoaded) return Promise.resolve({ kind: 'ok' })
  const key = 'hashes:' + (boot.rev || boot.signature || '')
  return shareInFlight(inFlightHashFetches, key, epoch, async () => {
    if (epoch !== pairingEpoch) return { kind: 'stale' }
    if (boot.hashesLoaded) return { kind: 'ok' }
    const cachedLoaded = await loadCachedBootHashes(boot, epoch)
    if (epoch !== pairingEpoch) return { kind: 'stale' }
    if (cachedLoaded) return { kind: 'ok' }
    const url = self.location.origin + '/lan-gate/plugin-hashes' +
      (boot.rev ? '?rev=' + encodeURIComponent(boot.rev) : '')
    let res
    try {
      const request = typeof Request === 'function'
        ? new Request(url, { method: 'GET', credentials: 'same-origin', cache: 'no-store' })
        : { url, method: 'GET' }
      res = await fetch(request)
    } catch (e) {
      return epoch !== pairingEpoch ? { kind: 'stale' } : { kind: 'unavailable' }
    }
    if (epoch !== pairingEpoch) return { kind: 'stale' }
    if (res && await isExplicitDeviceRevocation(res)) {
      if (epoch === pairingEpoch) await notifyAuthLost()
      return { kind: 'stale' }
    }
    if (res && res.status === 409) return { kind: 'conflict' }
    if (!res || !res.ok || typeof res.json !== 'function') {
      boot.hashesLoaded = true
      return { kind: 'unavailable' }
    }
    let body
    try { body = await res.json() } catch (e) {
      boot.hashesLoaded = true
      return { kind: 'unavailable' }
    }
    if (epoch !== pairingEpoch) return { kind: 'stale' }
    if (!body || typeof body !== 'object' || !body.hashes || typeof body.hashes !== 'object') {
      boot.hashesLoaded = true
      return { kind: 'unavailable' }
    }
    applyHashesToBoot(boot, body.hashes)
    boot.hashesLoaded = true
    await persistBootHashes(boot, epoch)
    if (epoch !== pairingEpoch) return { kind: 'stale' }
    return { kind: 'ok' }
  })
}
function fetchSinglePartShared(entry, epoch) {
  const key = 'part:' + entry.id + '\u0000' + entry.rev
  return shareInFlight(inFlightPartFetches, key, epoch, async () => {
    if (epoch !== pairingEpoch) return { kind: 'stale' }
    const url = pluginCacheUrl(entry.id, entry.rev)
    let res
    try {
      const request = typeof Request === 'function' ? new Request(url, { credentials: 'same-origin' }) : url
      res = await fetch(request)
    } catch (e) {
      return epoch !== pairingEpoch ? { kind: 'stale' } : { kind: 'unavailable' }
    }
    if (epoch !== pairingEpoch) return { kind: 'stale' }
    if (res && await isExplicitDeviceRevocation(res)) {
      if (epoch === pairingEpoch) await notifyAuthLost()
      return { kind: 'stale' }
    }
    if (res && res.status === 409) return { kind: 'mismatch' }
    if (!res || !res.ok || !isJsPayload(res)) return { kind: 'unavailable' }
    const metaHeader = responseHeader(res, 'x-dsh-part-meta')
    const lengthsHeader = responseHeader(res, 'x-dsh-part-lengths')
    const hashesHeader = responseHeader(res, 'x-dsh-part-hashes')
    let lengths = null
    if (metaHeader || lengthsHeader) {
      const meta = parsePartMeta(metaHeader)
      lengths = parsePartLengths(lengthsHeader)
      if (!meta || !lengths || meta.length !== 1 || lengths.length !== 1 ||
          !partsMetaMatches(meta, [entry])) {
        return { kind: 'mismatch' }
      }
    }
    const hashes = parsePartHashes(hashesHeader, 1)
    let part
    try {
      part = await readResponseBytes(res, lengths ? lengths[0] : MAX_PART_BYTES)
    } catch (error) {
      return epoch !== pairingEpoch ? { kind: 'stale' } : { kind: 'network-error', error }
    }
    if (epoch !== pairingEpoch) return { kind: 'stale' }
    if (lengths && part.length !== lengths[0]) return { kind: 'mismatch' }
    let storePromise = null
    if (responseIsCacheable(res)) storePromise = storePluginParts([entry], [part], epoch, hashes)
    return { kind: 'ok', part, storePromise }
  })
}
async function fetchMissingDirect(misses, event, epoch, budget) {
  const fetched = new Map()
  const stores = []
  const bytesBudget = budget || createPluginByteBudget(0)
  let stale = false
  let mismatch = false
  let tooLarge = false
  async function flushStores() {
    if (stores.length > 0) {
      const pending = stores.slice()
      stores.length = 0
      await Promise.allSettled(pending)
    }
  }
  const shouldStop = () => stale || mismatch || tooLarge || epoch !== pairingEpoch
  try {
    await runBoundedPool(misses, PLUGIN_DIRECT_CONCURRENCY, shouldStop, async (miss) => {
      const result = await fetchSinglePartShared(miss.entry, epoch)
      if (result.kind === 'ok' && result.storePromise) {
        if (event && typeof event.waitUntil === 'function') event.waitUntil(result.storePromise)
        else stores.push(result.storePromise)
      }
      if (epoch !== pairingEpoch || result.kind === 'stale') {
        stale = true
        return
      }
      if (result.kind === 'mismatch') {
        mismatch = true
        return
      }
      if (result.kind !== 'ok') return
      if (stale || mismatch || tooLarge) return
      if (!bytesBudget.add(result.part.length)) {
        tooLarge = true
        return
      }
      fetched.set(miss.entry.id + '\u0000' + miss.entry.rev, result.part)
    })
  } finally {
    await flushStores()
  }
  if (epoch !== pairingEpoch || stale) return { stale: true }
  if (mismatch) return { mismatch: true }
  if (tooLarge) return { tooLarge: true }
  return fetched.size === misses.length ? { map: fetched } : null
}
function fetchMissingDeltaShared(misses, epoch) {
  const entries = misses.map((miss) => miss.entry)
  const key = 'delta:' + entries.map((entry) => entry.id + '\u0000' + entry.rev).join(',')
  return shareInFlight(inFlightDeltaFetches, key, epoch, async () => {
    try {
      if (epoch !== pairingEpoch) return { kind: 'stale' }
      const url = self.location.origin + '/lan-gate/plugin-delta'
      const body = JSON.stringify(entries.map((entry) => ({ id: entry.id, rev: entry.rev })))
      const init = {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body
      }
      const request = typeof Request === 'function' ? new Request(url, init) : { url, method: 'POST', headers: init.headers, body }
      const res = await fetch(request)
      if (epoch !== pairingEpoch) return { kind: 'stale' }
      if (res && await isExplicitDeviceRevocation(res)) {
        if (epoch === pairingEpoch) await notifyAuthLost()
        return { kind: 'stale' }
      }
      if (res && res.status === 409) return { kind: 'mismatch' }
      if (!res || !res.ok || !isJsPayload(res)) return { kind: 'unavailable' }
      const meta = parsePartMeta(responseHeader(res, 'x-dsh-part-meta'))
      const lengths = parsePartLengths(responseHeader(res, 'x-dsh-part-lengths'))
      const hashes = parsePartHashes(responseHeader(res, 'x-dsh-part-hashes'), entries.length)
      if (!meta || !lengths || meta.length !== lengths.length || meta.length !== entries.length) return { kind: 'mismatch' }
      if (!partsMetaMatches(meta, entries)) return { kind: 'mismatch' }
      const expectedBytes = partsBufferByteLength(lengths)
      let bytes
      try {
        bytes = await readResponseBytes(res, expectedBytes)
      } catch (error) {
        return epoch !== pairingEpoch ? { kind: 'stale' } : { kind: 'network-error', error }
      }
      if (epoch !== pairingEpoch) return { kind: 'stale' }
      const parts = splitPartsBuffer(bytes, lengths)
      if (!parts) return { kind: 'mismatch' }
      const map = new Map()
      for (let i = 0; i < meta.length; i += 1) {
        map.set(meta[i].id + '\u0000' + meta[i].rev, parts[i])
      }
      for (const entry of entries) {
        if (!map.has(entry.id + '\u0000' + entry.rev)) return { kind: 'unavailable' }
      }
      let storePromise = null
      if (responseIsCacheable(res)) storePromise = storePluginParts(meta, parts, epoch, hashes)
      return { kind: 'ok', map, storePromise }
    } catch (e) {
      return epoch !== pairingEpoch ? { kind: 'stale' } : { kind: 'unavailable' }
    }
  })
}
function relDeltaByteLength(value) {
  try {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(String(value)).length
  } catch (e) {}
  return String(value).length
}
function chunkDeltaMisses(misses) {
  const chunks = []
  let current = []
  for (const miss of misses) {
    const next = current.concat([miss])
    const body = JSON.stringify(next.map((item) => ({ id: item.entry.id, rev: item.entry.rev })))
    if (current.length > 0 && (next.length > PLUGIN_DELTA_MAX_ENTRIES || relDeltaByteLength(body) > PLUGIN_DELTA_MAX_BYTES)) {
      chunks.push(current)
      current = [miss]
    } else {
      current = next
    }
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}
async function fetchMissingDelta(misses, event, epoch, budget) {
  const chunks = chunkDeltaMisses(misses)
  const merged = new Map()
  const stores = []
  const bytesBudget = budget || createPluginByteBudget(0)
  let stale = false
  let mismatch = false
  let tooLarge = false
  let incomplete = false
  async function flushStores() {
    if (stores.length > 0) {
      const pending = stores.slice()
      stores.length = 0
      await Promise.allSettled(pending)
    }
  }
  const shouldStop = () => stale || mismatch || tooLarge || incomplete || epoch !== pairingEpoch
  try {
    await runBoundedPool(chunks, PLUGIN_DELTA_CONCURRENCY, shouldStop, async (chunk) => {
      const result = await fetchMissingDeltaShared(chunk, epoch)
      if (result.kind === 'ok' && result.storePromise) {
        if (event && typeof event.waitUntil === 'function') event.waitUntil(result.storePromise)
        else stores.push(result.storePromise)
      }
      if (epoch !== pairingEpoch || result.kind === 'stale') {
        stale = true
        return
      }
      if (result.kind === 'mismatch') {
        mismatch = true
        return
      }
      if (result.kind !== 'ok') {
        incomplete = true
        return
      }
      if (stale || mismatch || tooLarge) return
      for (const pair of result.map.entries()) {
        if (!bytesBudget.add(pair[1].length)) {
          tooLarge = true
          return
        }
        merged.set(pair[0], pair[1])
      }
    })
  } finally {
    await flushStores()
  }
  if (epoch !== pairingEpoch || stale) return { stale: true }
  if (mismatch) return { mismatch: true }
  if (tooLarge) return { tooLarge: true }
  if (incomplete) {
    if (merged.size > 0) return { map: merged, incomplete: true }
    return null
  }
  for (const miss of misses) {
    if (!merged.has(miss.entry.id + '\u0000' + miss.entry.rev)) return null
  }
  return { map: merged }
}
function canUsePartialPluginFetch(entries, misses) {
  if (entries.length > PLUGIN_PARTIAL_MAX_ENTRIES) return false
  if (entries.length > LEGACY_WHOLE_BATCH_MAX_ENTRIES) return true
  return misses.length * 100 <= entries.length * 40
}
function clientIdOfEvent(event) {
  if (!event || typeof event !== 'object') return ''
  if (typeof event.clientId === 'string' && event.clientId !== '') return event.clientId
  if (typeof event.resultingClientId === 'string' && event.resultingClientId !== '') return event.resultingClientId
  if (event.source && typeof event.source.id === 'string' && event.source.id !== '') return event.source.id
  return ''
}
function resolveLaunchBindingForEvent(event) {
  const directLaunchId = event && typeof event.launchId === 'string' ? event.launchId : ''
  const clientId = clientIdOfEvent(event)
  if (!clientId) return { launchId: directLaunchId, clientId: '' }
  const state = findLaunchStateByClient(clientId)
  return { launchId: directLaunchId || (state ? state.launchId : ''), clientId }
}
function resolveLaunchTargetId(launchId, clientId) {
  if (typeof launchId === 'string' && launchId !== '') {
    const state = launchStateForId(launchId)
    return state ? state.launchId : launchId
  }
  if (typeof clientId === 'string' && clientId !== '') {
    const state = findLaunchStateByClient(clientId)
    return state ? state.launchId : ('unknown:' + clientId)
  }
  return createAnonymousLaunchState()
}
async function triggerShellRecheck(event, epoch, conflictedBatchUrls, launchContext) {
  if (epoch !== pairingEpoch) return
  try {
    const binding = launchContext && (launchContext.launchId || launchContext.clientId)
      ? launchContext
      : resolveLaunchBindingForEvent(event)
    const targetLaunchId = resolveLaunchTargetId(binding && binding.launchId, binding && binding.clientId)
    const docSeq = ++launchDocSeq
    const current = await revalidateAppShell(null, null, { value: 'checking' }, docSeq)
    if (epoch !== pairingEpoch || !current) return
    if (current.status !== 'fresh' || !current.shell) return
    const committed = await cacheAppShell(current.shell, true, epoch, false, conflictedBatchUrls, current.serverTiming || '', docSeq, targetLaunchId)
    if (!committed || epoch !== pairingEpoch || !launchDocOrderOk(epoch, docSeq)) return
    const payload = Object.assign({ type: 'dsh-pwa-entry-changed' }, shellVersionFields(current.shell))
    if (event && event.source && typeof event.source.postMessage === 'function') {
      if (epoch === pairingEpoch && launchDocOrderOk(epoch, docSeq)) event.source.postMessage(payload)
    } else {
      await broadcastToClients(payload, () => epoch === pairingEpoch && launchDocOrderOk(epoch, docSeq))
    }
  } catch (e) {}
}
function mismatchResponse() {
  return new Response('', { status: 409, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}
const SHARED_RESPONSE_HEADER_SKIP = new Set([
  'set-cookie', 'set-cookie2', 'connection', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  'content-encoding', 'content-length', 'content-type'
])
function collectSafeResponseHeaders(res) {
  const out = {}
  const headers = res && res.headers
  if (!headers) return out
  const record = (key, value) => {
    const name = String(key || '')
    const lower = name.toLowerCase()
    if (!name || SHARED_RESPONSE_HEADER_SKIP.has(lower) || lower.indexOf('content-') === 0 || lower.indexOf('x-dsh-part-') === 0) return
    if (value === undefined || value === null) return
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return
    out[name] = String(value)
  }
  try {
    if (typeof headers.forEach === 'function') {
      headers.forEach((value, key) => record(key, value))
    } else if (typeof headers.entries === 'function') {
      for (const pair of headers.entries()) record(pair[0], pair[1])
    } else if (typeof headers === 'object') {
      for (const key of Object.keys(headers)) {
        const value = headers[key]
        if (Array.isArray(value)) {
          for (const item of value) record(key, item)
        } else {
          record(key, value)
        }
      }
    }
  } catch (e) {}
  return out
}
async function readResponseBytes(res, maxBytes) {
  if (!res) throw new Error('missing-response')
  if (isEndlessResponse(res)) {
    try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel() } catch (e) {}
    throw new Error('endless-response')
  }
  const limit = typeof maxBytes === 'number' && maxBytes >= 0 ? maxBytes : MAX_SHARED_RESPONSE_BYTES
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks = []
    let total = 0
    try {
      while (true) {
        const step = await reader.read()
        if (!step || step.done) break
        const value = step.value
        if (!value || typeof value.byteLength !== 'number' || value.byteLength === 0) continue
        total += value.byteLength
        if (total > limit) {
          try { await reader.cancel() } catch (e) {}
          throw new Error('response-too-large')
        }
        chunks.push(value instanceof Uint8Array ? value : new Uint8Array(value))
      }
    } catch (e) {
      try { await reader.cancel() } catch (e2) {}
      throw e
    }
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.length
    }
    return out
  }
  if (typeof res.arrayBuffer === 'function') {
    const buf = await res.arrayBuffer()
    if (!buf || typeof buf.byteLength !== 'number') throw new Error('unreadable-response')
    if (buf.byteLength > limit) throw new Error('response-too-large')
    return new Uint8Array(buf)
  }
  throw new Error('unreadable-response')
}
function responseFromShared(result) {
  const headers = Object.assign({}, result.headers || {})
  if (result.contentType) headers['Content-Type'] = result.contentType
  return new Response(result.bytes && result.bytes.length > 0 ? result.bytes : null, {
    status: result.status || 200,
    headers
  })
}
function fetchWholeComboShared(url, epoch, expectedEntries) {
  const entriesKey = Array.isArray(expectedEntries) ? expectedEntries.map((e) => e.id + '\u0000' + e.rev).join(',') : ''
  const key = 'combo:' + url.href + '|' + entriesKey
  return shareInFlight(inFlightComboFetches, key, epoch, async () => {
    if (epoch !== pairingEpoch) return { kind: 'stale' }
    const init = {
      method: 'GET',
      credentials: 'same-origin',
      headers: { 'X-DSH-Want-Parts': '1' }
    }
    const request = typeof Request === 'function' ? new Request(url.href, init) : url.href
    let res
    try {
      res = await fetch(request)
    } catch (e) {
      return epoch !== pairingEpoch ? { kind: 'stale' } : { kind: 'network-error', error: e }
    }
    if (epoch !== pairingEpoch) return { kind: 'stale' }
    if (res && await isExplicitDeviceRevocation(res)) {
      await notifyAuthLost()
      return { kind: 'stale' }
    }
    const contentType = responseContentType(res)
    const safeHeaders = collectSafeResponseHeaders(res)
    const cacheable = responseIsCacheable(res)
    const readLimit = cacheable ? MAX_SHARED_RESPONSE_BYTES : MAX_UNCACHEABLE_RESPONSE_BYTES
    if (res && res.status === 409) {
      let bytes
      try {
        bytes = await readResponseBytes(res, readLimit)
      } catch (error) {
        return epoch !== pairingEpoch ? { kind: 'stale' } : { kind: 'network-error', error }
      }
      if (epoch !== pairingEpoch) return { kind: 'stale' }
      return { kind: 'conflict', status: 409, contentType, headers: safeHeaders, bytes }
    }
    if (res && res.ok && !isEndlessResponse(res) && immutablePayloadOk(url, res) && isJsPayload(res)) {
      const metaHeader = responseHeader(res, 'x-dsh-part-meta')
      const lengthsHeader = responseHeader(res, 'x-dsh-part-lengths')
      const hashesHeader = responseHeader(res, 'x-dsh-part-hashes')
      if (metaHeader || lengthsHeader) {
        const meta = parsePartMeta(metaHeader)
        const lengths = parsePartLengths(lengthsHeader)
        if (!meta || !lengths || meta.length !== lengths.length || !partsMetaMatches(meta, expectedEntries)) {
          return { kind: 'mismatch' }
        }
        const hashes = parsePartHashes(hashesHeader, meta.length)
        const expectedBytes = partsBufferByteLength(lengths)
        let bytes
        try {
          bytes = await readResponseBytes(res, expectedBytes)
        } catch (error) {
          return epoch !== pairingEpoch ? { kind: 'stale' } : { kind: 'network-error', error }
        }
        if (epoch !== pairingEpoch) return { kind: 'stale' }
        const parts = splitPartsBuffer(bytes, lengths)
        if (!parts) return { kind: 'mismatch' }
        let freshBytes
        try {
          freshBytes = concatPluginParts(parts)
        } catch (e) {
          return { kind: 'too-large' }
        }
        let storePromise = null
        if (cacheable) storePromise = storePluginParts(meta, parts, epoch, hashes)
        return {
          kind: 'ok-parts',
          freshBytes,
          storePromise,
          headers: safeHeaders
        }
      }
    }
    let bytes
    try {
      bytes = await readResponseBytes(res, readLimit)
    } catch (error) {
      return epoch !== pairingEpoch ? { kind: 'stale' } : { kind: 'network-error', error }
    }
    if (epoch !== pairingEpoch) return { kind: 'stale' }
    const result = { kind: 'passthrough', status: (res && res.status) || 502, contentType, headers: safeHeaders, bytes }
    if (res && res.ok && cacheable && isCacheEntryEligible(url, res) && !hasPartFramingHeaders(res)) {
      try {
        const cache = await caches.open(RUNTIME_CACHE)
        if (epoch === pairingEpoch) {
          cache.put(url.href, responseFromShared(result)).catch(() => {})
        }
      } catch (e) {}
    }
    return result
  })
}
async function fetchComboWithParts(req, url, event, epoch, retry, expectedEntries) {
  if (epoch !== pairingEpoch) return staleAuthResponse()
  const result = await fetchWholeComboShared(url, epoch, expectedEntries)
  if (epoch !== pairingEpoch || result.kind === 'stale') return staleAuthResponse()
  if (result.kind === 'network-error') throw result.error || new Error('network-error')
  if (result.kind === 'too-large') return pluginBatchTooLargeResponse()
  if (result.kind === 'conflict') {
    if (event && typeof event.waitUntil === 'function') {
      event.waitUntil(triggerShellRecheck(event, epoch, new Set([url.href])))
    }
    return responseFromShared(result)
  }
  if (result.kind === 'mismatch') {
    if (event && typeof event.waitUntil === 'function') {
      event.waitUntil(triggerShellRecheck(event, epoch, new Set([url.href])))
    }
    return mismatchResponse()
  }
  if (result.kind === 'ok-parts') {
    if (result.storePromise) {
      if (event && typeof event.waitUntil === 'function') event.waitUntil(result.storePromise)
      else {
        try { await result.storePromise } catch (e) {}
        if (epoch !== pairingEpoch) return staleAuthResponse()
      }
    }
    return new Response(result.freshBytes, {
      status: 200,
      headers: Object.assign({}, result.headers || {}, { 'Content-Type': 'text/javascript; charset=utf-8' })
    })
  }
  return responseFromShared(result)
}
async function handleUnknownCombo(req, url, event, epoch, retry) {
  if (epoch !== pairingEpoch) return staleAuthResponse()
  if (!retry) {
    try {
      const cache = await caches.open(RUNTIME_CACHE)
      if (epoch !== pairingEpoch) return staleAuthResponse()
      const cached = await cache.match(req)
      if (epoch !== pairingEpoch) return staleAuthResponse()
      if (cached) {
        if (cached.ok && isCacheEntryEligible(url, cached) && immutablePayloadOk(url, cached)) return cached
        try { await cache.delete(url.href) } catch (e) {}
        if (epoch !== pairingEpoch) return staleAuthResponse()
      }
    } catch (e) {}
  }
  let res
  try {
    const request = retry ? reloadRequest(req) : req
    res = await fetch(request)
  } catch (err) {
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (req.destination !== 'script') throw err
    const request = retry ? reloadRequest(req) : req
    res = await fetch(request)
  }
  if (epoch !== pairingEpoch) return staleAuthResponse()
  if (res && await isExplicitDeviceRevocation(res)) {
    await notifyAuthLost()
    return staleAuthResponse()
  }
  if (res && res.status === 409) {
    if (event && typeof event.waitUntil === 'function') event.waitUntil(triggerShellRecheck(event, epoch, new Set([url.href])))
    return res
  }
  if (res && res.ok && !isEndlessResponse(res) && immutablePayloadOk(url, res) && isJsPayload(res)) {
    const metaHeader = responseHeader(res, 'x-dsh-part-meta')
    const lengthsHeader = responseHeader(res, 'x-dsh-part-lengths')
    if (metaHeader || lengthsHeader) {
      if (event && typeof event.waitUntil === 'function') event.waitUntil(triggerShellRecheck(event, epoch, new Set([url.href])))
      return mismatchResponse()
    }
    if (isCacheEntryEligible(url, res)) {
      try {
        const cache = await caches.open(RUNTIME_CACHE)
        if (epoch !== pairingEpoch) return staleAuthResponse()
        if (typeof res.clone === 'function') cache.put(req, res.clone()).catch(() => {})
      } catch (e) {}
    }
  }
  if (epoch !== pairingEpoch) return staleAuthResponse()
  return res
}
async function handlePluginComboRequest(req, url, event) {
  const epoch = pairingEpoch
  if (epoch !== pairingEpoch) return staleAuthResponse()
  const retry = shouldReloadImmutableRequest(req, url)
  const boot = await getActiveBoot(epoch)
  if (epoch !== pairingEpoch) return staleAuthResponse()
  let entries = boot ? resolveBootEntriesForCombo(boot, url) : null
  if (!entries) {
    if (!retry && recentBoots.length > 0) {
      for (const prevBoot of recentBoots) {
        const prevEntries = resolveBootEntriesForCombo(prevBoot, url)
        if (!prevEntries) continue
        if (!prevBoot.hashesLoaded) await loadCachedBootHashes(prevBoot, epoch)
        if (epoch !== pairingEpoch) return staleAuthResponse()
        const prevCache = await caches.open(PLUGIN_CACHE)
        if (epoch !== pairingEpoch) return staleAuthResponse()
        const resolvedPrev = resolveBootEntriesForCombo(prevBoot, url) || prevEntries
        const prevHits = await readPluginParts(prevCache, resolvedPrev, epoch)
        if (epoch !== pairingEpoch || prevHits.stale) return staleAuthResponse()
        if (!prevHits.overflow && prevHits.misses.length === 0) return assembleComboResponse(prevHits.parts)
      }
    }
    return handleUnknownCombo(req, url, event, epoch, retry)
  }
  const cache = await caches.open(PLUGIN_CACHE)
  if (epoch !== pairingEpoch) return staleAuthResponse()
  let hits = await readPluginParts(cache, entries, epoch)
  if (epoch !== pairingEpoch || hits.stale) return staleAuthResponse()
  if (hits.overflow) return pluginBatchTooLargeResponse()
  if (hits.misses.length > 0 && !boot.hashesLoaded && entries.some((e) => !e.hash)) {
    const hasHashed = await hasCachedPluginHashes(cache, epoch)
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (hasHashed) {
      const hashRes = await fetchBootPluginHashesShared(boot, epoch)
      if (epoch !== pairingEpoch || hashRes.kind === 'stale') return staleAuthResponse()
      if (hashRes.kind === 'conflict') {
        if (event && typeof event.waitUntil === 'function') event.waitUntil(triggerShellRecheck(event, epoch, new Set([url.href])))
        return mismatchResponse()
      }
      if (hashRes.kind === 'ok') {
        entries = resolveBootEntriesForCombo(boot, url) || entries
        hits = entries.length === hits.parts.length
          ? await readMissingPluginParts(cache, entries, hits, epoch)
          : await readPluginParts(cache, entries, epoch)
        if (epoch !== pairingEpoch || hits.stale) return staleAuthResponse()
        if (hits.overflow) return pluginBatchTooLargeResponse()
      }
    }
  }
  if (hits.misses.length === 0) return assembleComboResponse(hits.parts)
  try {
    const runtime = await caches.open(RUNTIME_CACHE)
    if (epoch !== pairingEpoch) return staleAuthResponse()
    const whole = await runtime.match(url.href)
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (whole) {
      if (whole.ok && isCacheEntryEligible(url, whole) && immutablePayloadOk(url, whole)) return whole
      try { await runtime.delete(url.href) } catch (e) {}
      if (epoch !== pairingEpoch) return staleAuthResponse()
    }
  } catch (e) {}
  const misses = hits.misses
  const budget = createPluginByteBudget(hits.bytes || 0)
  const canPartial = canUsePartialPluginFetch(entries, misses)
  if (canPartial) {
    const fetched = misses.length <= 2
      ? await fetchMissingDirect(misses, event, epoch, budget)
      : await fetchMissingDelta(misses, event, epoch, budget)
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (fetched && fetched.stale) return staleAuthResponse()
    if (fetched && fetched.tooLarge) return pluginBatchTooLargeResponse()
    if (fetched && fetched.mismatch) {
      if (event && typeof event.waitUntil === 'function') event.waitUntil(triggerShellRecheck(event, epoch, new Set([url.href])))
      return mismatchResponse()
    }
    const available = new Map()
    if (fetched && fetched.map) {
      for (const pair of fetched.map.entries()) available.set(pair[0], pair[1])
    }
    const remaining = misses.filter((miss) => !available.has(miss.entry.id + '\u0000' + miss.entry.rev))
    if (remaining.length > 0 && (misses.length > 2 || available.size > 0)) {
      const direct = await fetchMissingDirect(remaining, event, epoch, budget)
      if (epoch !== pairingEpoch) return staleAuthResponse()
      if (direct && direct.stale) return staleAuthResponse()
      if (direct && direct.tooLarge) return pluginBatchTooLargeResponse()
      if (direct && direct.mismatch) {
        if (event && typeof event.waitUntil === 'function') event.waitUntil(triggerShellRecheck(event, epoch, new Set([url.href])))
        return mismatchResponse()
      }
      if (direct && direct.map) {
        for (const pair of direct.map.entries()) available.set(pair[0], pair[1])
      }
    }
    if (available.size === misses.length) {
      const parts = hits.parts.slice()
      let complete = true
      for (const miss of misses) {
        const part = available.get(miss.entry.id + '\u0000' + miss.entry.rev)
        if (!part) {
          complete = false
          break
        }
        parts[miss.index] = part
      }
      if (complete) {
        if (epoch !== pairingEpoch) return staleAuthResponse()
        return assembleComboResponse(parts)
      }
    }
    if (entries.length > LEGACY_WHOLE_BATCH_MAX_ENTRIES) {
      return new Response('', { status: 502, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
    }
  }
  return fetchComboWithParts(req, url, event, epoch, retry, entries)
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

async function precacheShellPath(cache, path) {
  const url = new URL(path, self.location.origin)
  let existing
  try { existing = await cache.match(path) } catch (e) {}
  if (existing) {
    if (isCacheEntryEligible(url, existing)) return
    try { await cache.delete(path) } catch (e) {}
  }
  if (path === OFFLINE_PATH && OFFLINE_TEMPLATE) {
    const template = new Response(OFFLINE_TEMPLATE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (isCacheEntryEligible(url, template)) {
      try { await cache.put(path, template) } catch (e) {}
    }
    return
  }
  let res
  try { res = await fetch(url.href, { credentials: 'same-origin' }) } catch (e) { return }
  if (!res || !res.ok || !isCacheEntryEligible(url, res)) return
  try {
    await cache.put(path, typeof res.clone === 'function' ? res.clone() : res)
  } catch (e) {}
}

self.addEventListener('install', (event) => {
  // A failed icon request must not keep a broken worker active. Existing assets
  // in this shell version are reusable, and a missed path fills on first use.
  event.waitUntil(caches.open(SHELL_CACHE).then((cache) =>
    Promise.allSettled([...SHELL_PATHS].map((path) => precacheShellPath(cache, path)))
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
          .filter((k) => {
            if (k.indexOf('dsh-mobile-pwa-nav-') === 0 && k !== NAV_CACHE) return true
            return k !== SHELL_CACHE && k !== RUNTIME_CACHE && k !== META_CACHE && k !== NAV_CACHE && k !== PLUGIN_CACHE
          })
          .map((k) => caches.delete(k))
      )
    ).then(() => purgeDirectIceCacheEntries()).then(() => self.clients.claim())
  )
})

async function purgeDirectIceCacheEntries() {
  let names = []
  try { names = await caches.keys() } catch (e) { return }
  for (const name of names) {
    let cache
    try { cache = await caches.open(name) } catch (e) { continue }
    let removed = false
    if (typeof cache.keys === 'function') {
      try {
        const requests = await cache.keys()
        for (const req of requests) {
          const raw = typeof req === 'string' ? req : (req && req.url ? req.url : '')
          let pathname = ''
          try { pathname = new URL(raw, self.location.origin).pathname } catch (e) {}
          if (pathname === '/pwa/direct/ice') {
            await cache.delete(req)
            removed = true
          }
        }
      } catch (e) {}
    }
    if (!removed) {
      try { await cache.delete('/pwa/direct/ice') } catch (e) {}
      try { await cache.delete(self.location.origin + '/pwa/direct/ice') } catch (e) {}
    }
  }
}

let launchIdSeq = 0
let currentLaunchId = ''
const launchStates = new Map()

function nextLaunchId() {
  launchIdSeq += 1
  return SW_INSTANCE_ID + '-' + launchIdSeq
}
function settleLaunchWaiters(state, ok) {
  const waiters = state.waiters.splice(0)
  for (const waiter of waiters) {
    if (waiter.timer !== null) clearTimeout(waiter.timer)
    waiter.resolve(ok)
  }
}
function pruneLaunchStates() {
  if (launchStates.size <= 24) return
  for (const [key, state] of launchStates.entries()) {
    if (launchStates.size <= 24) break
    if (key === currentLaunchId) continue
    settleLaunchWaiters(state, false)
    launchStates.delete(key)
  }
}
function beginLaunchCycle(event) {
  const launchId = nextLaunchId()
  const sourceId = event && typeof event === 'object'
    ? String(event.resultingClientId || event.clientId || '')
    : ''
  const state = {
    launchId,
    epoch: pairingEpoch,
    clientId: sourceId,
    ready: false,
    observedAssets: new Set(),
    waiters: []
  }
  launchStates.set(launchId, state)
  currentLaunchId = launchId
  pruneLaunchStates()
  return launchId
}
function createImplicitLaunchState(clientId, ready) {
  const launchId = nextLaunchId()
  const state = {
    launchId,
    epoch: pairingEpoch,
    clientId: clientId ? String(clientId) : '',
    ready: ready !== false,
    observedAssets: new Set(),
    waiters: []
  }
  launchStates.set(launchId, state)
  if (!launchStateForId(currentLaunchId)) currentLaunchId = launchId
  pruneLaunchStates()
  return state
}
function createAnonymousLaunchState() {
  const launchId = nextLaunchId()
  const state = {
    launchId,
    epoch: pairingEpoch,
    clientId: '',
    ready: false,
    observedAssets: new Set(),
    waiters: []
  }
  launchStates.set(launchId, state)
  pruneLaunchStates()
  return launchId
}
function findLaunchStateByClient(clientId) {
  if (!clientId) return null
  let found = null
  for (const state of launchStates.values()) {
    if (state.epoch === pairingEpoch && state.clientId === clientId) found = state
  }
  return found
}
function launchStateForId(launchId) {
  const state = typeof launchId === 'string' && launchId !== '' ? launchStates.get(launchId) : null
  return state && state.epoch === pairingEpoch ? state : null
}
function launchStateFor(launchId, sourceId) {
  if (typeof launchId === 'string' && launchId !== '') return launchStateForId(launchId)
  if (typeof sourceId === 'string' && sourceId !== '') {
    const byClient = findLaunchStateByClient(sourceId)
    if (byClient) return byClient
    return null
  }
  return launchStateForId(currentLaunchId)
}
function launchIdForMessageEvent(event) {
  const msg = event && event.data
  const explicit = msg && typeof msg.launchId === 'string' ? msg.launchId : ''
  const sourceId = event && event.source && typeof event.source.id === 'string' ? event.source.id : ''
  if (explicit !== '') {
    const state = launchStateForId(explicit)
    if (state) {
      if (sourceId !== '') {
        if (state.clientId && state.clientId !== sourceId) return ''
        if (!state.clientId) state.clientId = sourceId
      }
      return state.launchId
    }
    if (explicit.startsWith(SW_INSTANCE_ID + '-')) return ''
    if (sourceId !== '') {
      const byClient = findLaunchStateByClient(sourceId)
      if (byClient) return byClient.launchId
      return createImplicitLaunchState(sourceId, true).launchId
    }
    if (launchStates.size > 0) return ''
    return createImplicitLaunchState('', true).launchId
  }
  if (sourceId !== '') {
    const byClient = findLaunchStateByClient(sourceId)
    if (byClient) return byClient.launchId
    if (msg && msg.type === 'dsh-pwa-shell-ready') {
      return createImplicitLaunchState(sourceId, true).launchId
    }
    if (launchStates.size > 0) return ''
  }
  const current = launchStateForId(currentLaunchId)
  if (current) return current.launchId
  if (launchStates.size > 0) return ''
  return createImplicitLaunchState(sourceId, true).launchId
}
function signalWarmReady(launchId, sourceId) {
  const state = launchId !== undefined ? launchStateFor(launchId, sourceId) : launchStateFor('', '')
  if (!state) return false
  if (state.ready) return true
  state.ready = true
  settleLaunchWaiters(state, true)
  return true
}
function cancelWarmWaiters() {
  for (const state of launchStates.values()) settleLaunchWaiters(state, false)
  launchStates.clear()
  currentLaunchId = ''
}
function waitForWarmReady(epoch, launchId) {
  const targetLaunchId = typeof launchId === 'string' && launchId !== '' ? launchId : currentLaunchId
  if (epoch !== pairingEpoch || !targetLaunchId) return Promise.resolve(false)
  const state = launchStates.get(targetLaunchId)
  if (!state || state.epoch !== epoch) return Promise.resolve(false)
  if (state.ready) return Promise.resolve(true)
  return new Promise((resolve) => {
    const waiter = { epoch, resolve, timer: null }
    waiter.timer = setTimeout(() => {
      const idx = state.waiters.indexOf(waiter)
      if (idx !== -1) state.waiters.splice(idx, 1)
      if (epoch !== pairingEpoch || state.epoch !== epoch || launchStates.get(targetLaunchId) !== state) {
        resolve(false)
        return
      }
      state.ready = true
      settleLaunchWaiters(state, true)
      resolve(true)
    }, WARM_READY_FALLBACK_MS)
    state.waiters.push(waiter)
  })
}
function rememberObservedAssets(list, epoch, launchId) {
  if (!Array.isArray(list) || epoch !== pairingEpoch) return
  const state = launchStateFor(launchId || '', '')
  if (!state || state.epoch !== epoch) return
  for (const raw of list) {
    if (state.observedAssets.size >= PREWARM_MAX_URLS) break
    if (typeof raw !== 'string' || raw === '') continue
    let parsed
    try { parsed = new URL(raw, self.location.origin) } catch (e) { continue }
    if (parsed.origin !== self.location.origin) continue
    if (!isImmutableUrl(parsed) && !PWA_SWR_PATHS.has(parsed.pathname)) continue
    state.observedAssets.add(parsed.href)
  }
}
function observedAssetsForEpoch(epoch, launchId) {
  const state = launchStateFor(launchId || '', '')
  if (!state || state.epoch !== epoch) return []
  return Array.from(state.observedAssets)
}

self.addEventListener('message', (event) => {
  const msg = event && event.data
  if (!msg) return
  if (msg.type === 'dsh-pwa-shell-ready') {
    const targetLaunchId = launchIdForMessageEvent(event)
    if (!targetLaunchId) return
    if (Array.isArray(msg.assets)) rememberObservedAssets(msg.assets, pairingEpoch, targetLaunchId)
    signalWarmReady(targetLaunchId)
    return
  }
  if (msg.type === 'dsh-warm-shell') {
    const targetLaunchId = launchIdForMessageEvent(event)
    if (!targetLaunchId) return
    if (Array.isArray(msg.assets)) rememberObservedAssets(msg.assets, pairingEpoch, targetLaunchId)
    refreshAppShell(event)
    return
  }
  if (msg.type === 'dsh-pwa-vapid') {
    const rawVapid = typeof msg.vapid === 'string' ? msg.vapid.trim() : ''
    if (!rawVapid) return
    const decodedVapid = decodeBase64Url(rawVapid)
    if (!decodedVapid || decodedVapid.length === 0) return
    const pageKeys = vapidPageKeys(msg, event)
    if (isRevokedVapidPage(pageKeys)) return
    if (pageKeys.length === 0 && authLostCleanupInFlight && rawVapid === lastRevokedVapidKey) return
    const isKnownPage = pageKeys.length === 0 || pageKeys.some((pageKey) => activeVapidPageIds.has(pageKey))
    if (!vapidClearedByAuthLost && rawVapid === cachedVapidKey) {
      for (const pageKey of pageKeys) activeVapidPageIds.add(pageKey)
      if (isKnownPage) {
        const saveVapid = persistVapidKey(rawVapid, vapidGeneration, pairingEpoch)
        if (typeof event.waitUntil === 'function') event.waitUntil(saveVapid)
        return
      }
      vapidGeneration += 1
      const saveVapid = persistVapidKey(rawVapid, vapidGeneration, pairingEpoch)
      if (typeof event.waitUntil === 'function') event.waitUntil(saveVapid)
      return
    }
    vapidGeneration += 1
    const gen = vapidGeneration
    const ep = pairingEpoch
    cachedVapidKey = rawVapid
    vapidClearedByAuthLost = false
    for (const pageKey of pageKeys) activeVapidPageIds.add(pageKey)
    const saveVapid = persistVapidKey(rawVapid, gen, ep)
    if (typeof event.waitUntil === 'function') event.waitUntil(saveVapid)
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

const latestChunkKeepUrls = new Map()
const inFlightChunkPutCounts = new Map()
let pendingChunkCleanup = null

function trackInFlightChunkPut(url, delta) {
  const next = (inFlightChunkPutCounts.get(url) || 0) + delta
  if (next <= 0) inFlightChunkPutCounts.delete(url)
  else inFlightChunkPutCounts.set(url, next)
}

function cancelPendingChunkCleanup() {
  if (!pendingChunkCleanup) return
  const batch = pendingChunkCleanup
  pendingChunkCleanup = null
  if (batch.timer !== null) {
    clearTimeout(batch.timer)
    batch.timer = null
  }
  batch.resolve()
}

async function flushChunkCacheCleanup(batch) {
  const { epoch, cache, targetKeepUrls, legacyPaths } = batch
  if (epoch !== pairingEpoch || !cache || typeof cache.keys !== 'function') return
  try {
    const keys = await cache.keys()
    if (epoch !== pairingEpoch) return
    const staleKeys = []
    for (const req of keys) {
      const raw = typeof req === 'string' ? req : (req && req.url ? req.url : '')
      if (!raw) continue
      let parsed
      try { parsed = new URL(raw, self.location.origin) } catch (e) { continue }
      const batchKeepUrl = targetKeepUrls.get(parsed.pathname)
      if (batchKeepUrl) {
        const latest = latestChunkKeepUrls.get(parsed.pathname)
        const activeKeepUrl = (latest && latest.epoch === epoch) ? latest.keepUrl : batchKeepUrl
        if (parsed.href !== activeKeepUrl && !inFlightChunkPutCounts.has(parsed.href)) {
          staleKeys.push({ req, targetPath: parsed.pathname, href: parsed.href })
        }
      } else if (legacyPaths.has(parsed.pathname)) {
        staleKeys.push({ req, targetPath: '', href: parsed.href })
      }
    }
    if (staleKeys.length > 0 && epoch === pairingEpoch) {
      const shouldStop = () => epoch !== pairingEpoch
      await runBoundedPool(staleKeys, PLUGIN_CACHE_CONCURRENCY, shouldStop, async (item) => {
        if (epoch !== pairingEpoch) return
        if (item.targetPath) {
          const latest = latestChunkKeepUrls.get(item.targetPath)
          if (latest && latest.epoch === epoch && latest.keepUrl === item.href) return
          if (inFlightChunkPutCounts.has(item.href)) return
        }
        try { await cache.delete(item.req) } catch (e) {}
      })
    }
  } catch (e) {}
}

function scheduleChunkCacheCleanup(cache, targetPath, legacyPath, keepUrl, epoch) {
  if (epoch !== pairingEpoch) return Promise.resolve()
  if (pendingChunkCleanup && pendingChunkCleanup.epoch !== epoch) {
    cancelPendingChunkCleanup()
  }
  if (!pendingChunkCleanup) {
    let resolveBatch
    const promise = new Promise((resolve) => { resolveBatch = resolve })
    const batch = {
      epoch,
      cache,
      targetKeepUrls: new Map(),
      legacyPaths: new Set(),
      promise,
      resolve: resolveBatch,
      timer: null
    }
    pendingChunkCleanup = batch
    const runFlush = () => {
      if (pendingChunkCleanup === batch) pendingChunkCleanup = null
      batch.timer = null
      flushChunkCacheCleanup(batch).finally(() => batch.resolve())
    }
    if (typeof setTimeout === 'function') {
      batch.timer = setTimeout(runFlush, CHUNK_CLEANUP_COALESCE_MS)
    } else {
      Promise.resolve().then(runFlush)
    }
  }
  pendingChunkCleanup.cache = cache
  pendingChunkCleanup.targetKeepUrls.set(targetPath, keepUrl)
  pendingChunkCleanup.legacyPaths.add(legacyPath)
  return pendingChunkCleanup.promise
}

async function storePluginChunkHashed(cache, chunk, ownerHash, releaseKey, res, epoch) {
  if (epoch !== pairingEpoch) return
  const keepUrl = pluginChunkHashCacheUrl(chunk.ownerId, chunk.fileName, ownerHash, releaseKey)
  const targetPath = '/__dsh_chunk_hash__/' + encodeURIComponent(chunk.ownerId) + '/' + encodeURIComponent(chunk.fileName)
  const legacyPath = '/plugins/' + chunk.ownerId + '/' + chunk.fileName
  trackInFlightChunkPut(keepUrl, 1)
  try {
    await cache.put(keepUrl, res)
    if (epoch !== pairingEpoch) return
    hasWrittenChunkHash = true
    latestChunkKeepUrls.set(targetPath, { epoch, keepUrl })
  } catch (e) {
    return
  } finally {
    trackInFlightChunkPut(keepUrl, -1)
  }
  if (epoch !== pairingEpoch || typeof cache.keys !== 'function') return
  return scheduleChunkCacheCleanup(cache, targetPath, legacyPath, keepUrl, epoch)
}
async function handlePluginChunkRequest(req, url, event, chunk) {
  const epoch = pairingEpoch
  if (epoch !== pairingEpoch) return staleAuthResponse()
  const reload = shouldReloadImmutableRequest(req, url)
  const cache = await caches.open(RUNTIME_CACHE)
  if (epoch !== pairingEpoch) return staleAuthResponse()
  const eligible = (res) => Boolean(res && res.ok && !hasPartFramingHeaders(res) && responseIsCacheable(res) &&
    isCacheEntryEligible(url, res) && immutablePayloadOk(url, res))
  const boot = await getActiveBoot(epoch)
  if (epoch !== pairingEpoch) return staleAuthResponse()
  let owner = boot && boot.entries ? boot.entries.get(chunk.ownerId) : null
  if (owner && owner.rev !== chunk.rev) owner = null
  if (!reload) {
    let resolvedHash = ''
    let resolvedRelease = boot ? (boot.releaseKey || '') : ''
    if (owner) {
      if (!owner.hash && !boot.hashesLoaded) {
        const hasHashed = await hasCachedChunkHashes(cache, epoch)
        if (epoch !== pairingEpoch) return staleAuthResponse()
        if (hasHashed) {
          const hashRes = await fetchBootPluginHashesShared(boot, epoch)
          if (epoch !== pairingEpoch || hashRes.kind === 'stale') return staleAuthResponse()
        }
      }
      if (owner.hash && isContentHash(owner.hash)) resolvedHash = owner.hash
    } else {
      for (const prevBoot of recentBoots) {
        const prevOwner = prevBoot && prevBoot.entries ? prevBoot.entries.get(chunk.ownerId) : null
        if (prevOwner && prevOwner.rev === chunk.rev) {
          if (!prevOwner.hash && !prevBoot.hashesLoaded) await loadCachedBootHashes(prevBoot, epoch)
          if (epoch !== pairingEpoch) return staleAuthResponse()
          if (prevOwner.hash && isContentHash(prevOwner.hash)) {
            resolvedHash = prevOwner.hash
            resolvedRelease = prevBoot.releaseKey || ''
            break
          }
        }
      }
      if (!resolvedHash) {
        const memOwnerHash = knownOwnerRevHashes.get(chunk.ownerId + '\u0000' + chunk.rev)
        if (memOwnerHash && isContentHash(memOwnerHash)) resolvedHash = memOwnerHash
      }
    }
    if (resolvedHash) {
      const hashUrl = pluginChunkHashCacheUrl(chunk.ownerId, chunk.fileName, resolvedHash, resolvedRelease)
      const cached = await cache.match(hashUrl)
      if (epoch !== pairingEpoch) return staleAuthResponse()
      if (eligible(cached)) return cached
      if (cached) {
        try { await cache.delete(hashUrl) } catch (e) {}
        if (epoch !== pairingEpoch) return staleAuthResponse()
      }
    }
  }
  if (!reload) {
    const legacy = await cache.match(req)
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (eligible(legacy)) return legacy
    if (legacy) {
      try { await cache.delete(req) } catch (e) {}
      if (epoch !== pairingEpoch) return staleAuthResponse()
    }
  }
  const request = reload ? reloadRequest(req) : req
  let res
  try {
    res = await fetch(request)
  } catch (err) {
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (req.destination !== 'script') throw err
    res = await fetch(request)
  }
  if (epoch !== pairingEpoch) return staleAuthResponse()
  if (res && await isExplicitDeviceRevocation(res)) {
    await notifyAuthLost()
    return staleAuthResponse()
  }
  if (res && res.ok && !isEndlessResponse(res) && eligible(res)) {
    const headerHash = responseHeader(res, 'x-dsh-chunk-owner-hash')
    const ownerHash = (owner && isContentHash(owner.hash) ? owner.hash : '') ||
      (isContentHash(headerHash) ? headerHash.toLowerCase() : '')
    if (ownerHash) {
      if (owner && !owner.hash) owner.hash = ownerHash
      recordKnownOwnerHash(chunk.ownerId, chunk.rev, ownerHash)
      const store = storePluginChunkHashed(cache, chunk, ownerHash, boot ? (boot.releaseKey || '') : '', res.clone(), epoch)
      if (event && typeof event.waitUntil === 'function') event.waitUntil(store)
      else store.catch(() => {})
    } else {
      cache.put(req, res.clone()).catch(() => {})
    }
  }
  if (epoch !== pairingEpoch) return staleAuthResponse()
  return res
}

function isAppShellNavigationUrl(url) {
  if (!url) return false
  if (url.pathname === '/lan-gate/pwa-handoff') return true
  if (url.pathname !== '/') return false
  if (url.search === '') return true
  if (!url.searchParams) return false
  for (const key of url.searchParams.keys()) {
    if (key !== 'session' && key !== '__dsh_pwa_retry') return false
  }
  return true
}

self.addEventListener('fetch', (event) => {
  const req = event.request
  const url = new URL(req.url)

  if (url.origin !== self.location.origin) return
  if (url.searchParams.has('zr_probe')) return
  if (url.pathname === '/pwa/manifest.json' && url.search !== '') return
  // TURN credentials are no-store/private and must never touch CacheStorage.
  if (url.pathname === '/pwa/direct/ice') return
  // Streaming downloads and ticket issuance bypass the cache for the same reason.
  if (url.pathname === '/_dsh/zen-remote/file-download' || url.pathname.indexOf('/_dsh/zen-remote/file-download/') === 0 ||
      url.pathname === '/_dsh/zen-remote/file-ticket' || url.pathname.indexOf('/_dsh/zen-remote/file-ticket/') === 0) return

  if (req.mode === 'navigate') {
    if (isAppShellNavigationUrl(url)) {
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

  if (req.method === 'GET') {
    const chunk = parsePluginChunkUrl(url)
    if (chunk) {
      event.respondWith(handlePluginChunkRequest(req, url, event, chunk))
      return
    }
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
  const ct = responseMediaType(res)
  return ct === 'text/event-stream' ||
    ct === 'application/x-ndjson' ||
    ct.indexOf('multipart/') === 0
}

function swrPayloadOk(url, res) {
  const ct = responseMediaType(res)
  if (ct === '') return false
  if (ct === 'text/html') return false
  if (/\.css$/.test(url.pathname)) return isCssMimeType(ct)
  if (/\.(?:m?js)$/.test(url.pathname)) return isJsMimeType(ct)
  return false
}

async function staleWhileRevalidate(req, cacheName, event, accept) {
  const epoch = pairingEpoch
  const cache = await caches.open(cacheName)
  if (epoch !== pairingEpoch) return staleAuthResponse()
  const url = requestUrlObject(req)
  const eligible = (res) => Boolean(res && res.ok && isCacheEntryEligible(url, res) && (!accept || accept(res)))
  let cached = await cache.match(req)
  if (epoch !== pairingEpoch) return staleAuthResponse()
  if (cached && !eligible(cached)) {
    try { await cache.delete(req) } catch (e) {}
    if (epoch !== pairingEpoch) return staleAuthResponse()
    cached = null
  }
  const net = fetch(req).then(async (res) => {
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (res && await isExplicitDeviceRevocation(res)) {
      await notifyAuthLost()
      return staleAuthResponse()
    }
    if (res && res.ok && !isEndlessResponse(res) && eligible(res)) {
      if (epoch !== pairingEpoch) return staleAuthResponse()
      cache.put(req, typeof res.clone === 'function' ? res.clone() : res).catch(() => {})
    }
    return res
  }).catch((err) => {
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (cached) return cached
    throw err
  })
  if (cached) {
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (event && typeof event.waitUntil === 'function') event.waitUntil(net)
    return cached
  }
  return net
}

async function cacheFirst(req, cacheName, accept, reload) {
  const epoch = pairingEpoch
  const cache = await caches.open(cacheName)
  if (epoch !== pairingEpoch) return staleAuthResponse()
  const url = requestUrlObject(req)
  const eligible = (res) => Boolean(res && res.ok && !hasPartFramingHeaders(res) && responseIsCacheable(res) &&
    isCacheEntryEligible(url, res) && (!accept || accept(res)))
  if (reload) {
    try { await cache.delete(req) } catch (e) {}
    if (epoch !== pairingEpoch) return staleAuthResponse()
  }
  if (!reload) {
    const cached = await cache.match(req)
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (eligible(cached)) return cached
    if (cached) {
      try { await cache.delete(req) } catch (e) {}
      if (epoch !== pairingEpoch) return staleAuthResponse()
    }
  }
  const request = reload ? reloadRequest(req) : req
  let res
  try {
    res = await fetch(request)
  } catch (err) {
    if (epoch !== pairingEpoch) return staleAuthResponse()
    // A dropped TLS connection during an immutable script fetch can stop
    // the loader before the page has a chance to display a retry button.
    if (!accept || req.destination !== 'script') throw err
    res = await fetch(request)
  }
  if (epoch !== pairingEpoch) return staleAuthResponse()
  if (res && await isExplicitDeviceRevocation(res)) {
    await notifyAuthLost()
    return staleAuthResponse()
  }
  if (res && res.ok && !isEndlessResponse(res) && eligible(res)) {
    if (epoch !== pairingEpoch) return staleAuthResponse()
    cache.put(req, res.clone()).catch(() => {})
  }
  if (epoch !== pairingEpoch) return staleAuthResponse()
  return res
}

async function networkFirst(req, cacheName) {
  const epoch = pairingEpoch
  const cache = await caches.open(cacheName)
  if (epoch !== pairingEpoch) return staleAuthResponse()
  const url = requestUrlObject(req)
  try {
    const res = await fetch(req)
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (res && res.ok && req.method === 'GET' && !isEndlessResponse(res) &&
        isCacheEntryEligible(url, res) && networkFirstPayloadOk(url, res)) {
      if (epoch !== pairingEpoch) return staleAuthResponse()
      cache.put(req, res.clone()).catch(() => {})
    }
    if (epoch !== pairingEpoch) return staleAuthResponse()
    return res
  } catch (err) {
    if (epoch !== pairingEpoch) return staleAuthResponse()
    const cached = await cache.match(req)
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (cached && isCacheEntryEligible(url, cached) && networkFirstPayloadOk(url, cached)) return cached
    if (cached) {
      try { await cache.delete(req) } catch (e) {}
      if (epoch !== pairingEpoch) return staleAuthResponse()
    }
    throw err
  }
}
function requestUrlObject(req) {
  try { return new URL(typeof req === 'string' ? req : (req && req.url ? req.url : ''), self.location.origin) } catch (e) { return null }
}
function networkFirstPayloadOk(url, res) {
  if (!url) return true
  if (url.pathname.indexOf('/assets/') === 0) return immutablePayloadOk(url, res)
  if (/\.css$/i.test(url.pathname)) return isCssMimeType(responseContentType(res))
  if (url.pathname.indexOf('/plugins/') === 0) return isJsPayload(res)
  if (/\.(?:m?js)$/i.test(url.pathname)) return isJsPayload(res)
  return true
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
  const lang = typeof meta.lang === 'string' ? meta.lang : ''
  const base = {
    reason: 'edge_outage',
    state: null,
    deviceName: null,
    lastSeenAt: null,
    checkedAt: null,
    statusUrl,
    lang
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
    return { reason, state, deviceName, lastSeenAt, checkedAt, statusUrl, lang }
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
  let cached
  if (OFFLINE_TEMPLATE) {
    cached = new Response(OFFLINE_TEMPLATE, { headers: offlineHeaders })
  } else {
    try {
      const cache = await caches.open(SHELL_CACHE)
      const hit = await cache.match(OFFLINE_PATH)
      if (hit) {
        if (isCacheEntryEligible(new URL(OFFLINE_PATH, self.location.origin), hit)) {
          cached = hit
        } else {
          try { await cache.delete(OFFLINE_PATH) } catch (e) {}
        }
      }
    } catch (e) {}
  }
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
    /<[a-z][^>]*\bid\s*=\s*["']?root(?:[\s"'>/])/i.test(text) &&
    /<[a-z][^>]*\bid\s*=\s*["']?dsh-zen-boot(?:[\s"'>/])/i.test(text)
  )
}

function sanitizeShellHtml(text) {
  let html = String(text)
  const edits = []
  let manifestReplaced = false
  let hasBase = false
  let headTag = null
  eachHtmlTag(html, (tagName, attrs, tag) => {
    if (tagName === 'link') {
      const rel = readHtmlAttr(attrs, 'rel').toLowerCase()
      if (rel.split(/\s+/).indexOf('manifest') === -1) return
      if (!manifestReplaced) {
        edits.push({ start: tag.start, end: tag.end, text: '<link rel="manifest" href="/pwa/manifest.json">' })
        manifestReplaced = true
      } else {
        edits.push({ start: tag.start, end: tag.end, text: '' })
      }
    } else if (tagName === 'base') {
      hasBase = true
      const href = readHtmlAttr(attrs, 'href')
      if (href === './' || href === '.') {
        edits.push({ start: tag.start, end: tag.end, text: '<base href="/">' })
      }
    } else if (tagName === 'head' && headTag === null) {
      headTag = tag
    }
  })
  if (headTag && !hasBase) {
    edits.push({ start: headTag.end, end: headTag.end, text: '<base href="/">' })
  }
  html = applyHtmlEdits(html, edits)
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
  eachHtmlTag(html, (tagName, attrs) => {
    eachHtmlAttr(attrs, (name, value) => {
      if (name === 'src' || name === 'href') add(value)
    })
  })
  return urls
}

async function prewarmComboUrl(url, epoch, allowRecheck, conflictedBatchUrls, launchContext) {
  const conflicts = conflictedBatchUrls || new Set()
  if (conflicts.has(url.href)) return true
  const boot = await getActiveBoot(epoch)
  if (epoch !== pairingEpoch) return true
  let entries = boot ? resolveBootEntriesForCombo(boot, url) : null
  if (!entries) return false
  const cache = await caches.open(PLUGIN_CACHE)
  if (epoch !== pairingEpoch) return true
  let hits = await readPluginParts(cache, entries, epoch)
  if (epoch !== pairingEpoch || hits.stale) return true
  if (hits.overflow) return true
  if (hits.misses.length > 0 && !boot.hashesLoaded && entries.some((e) => !e.hash)) {
    const hasHashed = await hasCachedPluginHashes(cache, epoch)
    if (epoch !== pairingEpoch) return true
    if (hasHashed) {
      const hashRes = await fetchBootPluginHashesShared(boot, epoch)
      if (epoch !== pairingEpoch || hashRes.kind === 'stale') return true
      if (hashRes.kind === 'conflict') {
        conflicts.add(url.href)
        if (allowRecheck !== false) await triggerShellRecheck(null, epoch, conflicts, launchContext)
        return true
      }
      if (hashRes.kind === 'ok') {
        entries = resolveBootEntriesForCombo(boot, url) || entries
        hits = entries.length === hits.parts.length
          ? await readMissingPluginParts(cache, entries, hits, epoch)
          : await readPluginParts(cache, entries, epoch)
        if (epoch !== pairingEpoch || hits.stale) return true
        if (hits.overflow) return true
      }
    }
  }
  if (hits.misses.length === 0) return true
  const misses = hits.misses
  const budget = createPluginByteBudget(hits.bytes || 0)
  const canPartial = canUsePartialPluginFetch(entries, misses)
  if (canPartial) {
    const fetched = misses.length <= 2
      ? await fetchMissingDirect(misses, null, epoch, budget)
      : await fetchMissingDelta(misses, null, epoch, budget)
    if (epoch !== pairingEpoch) return true
    if (fetched && fetched.stale) return true
    if (fetched && fetched.tooLarge) return true
    if (fetched && fetched.mismatch) {
      conflicts.add(url.href)
      if (allowRecheck !== false) await triggerShellRecheck(null, epoch, conflicts, launchContext)
      return true
    }
    const available = new Map()
    if (fetched && fetched.map) {
      for (const pair of fetched.map.entries()) available.set(pair[0], pair[1])
    }
    const remaining = misses.filter((miss) => !available.has(miss.entry.id + '\u0000' + miss.entry.rev))
    if (remaining.length > 0 && (misses.length > 2 || available.size > 0)) {
      const direct = await fetchMissingDirect(remaining, null, epoch, budget)
      if (epoch !== pairingEpoch) return true
      if (direct && direct.stale) return true
      if (direct && direct.tooLarge) return true
      if (direct && direct.mismatch) {
        conflicts.add(url.href)
        if (allowRecheck !== false) await triggerShellRecheck(null, epoch, conflicts, launchContext)
        return true
      }
      if (direct && direct.map) {
        for (const pair of direct.map.entries()) available.set(pair[0], pair[1])
      }
    }
    return true
  }
  const result = await fetchWholeComboShared(url, epoch, entries)
  if (epoch !== pairingEpoch || result.kind === 'stale') return true
  if (result.kind === 'conflict') {
    conflicts.add(url.href)
    if (allowRecheck !== false) await triggerShellRecheck(null, epoch, conflicts, launchContext)
    return true
  }
  if (result.kind === 'mismatch') {
    conflicts.add(url.href)
    if (allowRecheck !== false) await triggerShellRecheck(null, epoch, conflicts, launchContext)
    return true
  }
  if (result.kind === 'too-large') return true
  if (result.kind === 'ok-parts' && result.storePromise) {
    try { await result.storePromise } catch (e) {}
  }
  return true
}

async function prewarmImmutableUrls(urls, epoch, allowRecheck, conflictedBatchUrls, launchId, docSeq) {
  const conflicts = conflictedBatchUrls || new Set()
  const targetLaunchId = typeof launchId === 'string' && launchId !== '' ? launchId : currentLaunchId
  const state = launchStateForId(targetLaunchId)
  const launchContext = { launchId: targetLaunchId, clientId: state ? state.clientId : '' }
  try {
    const ready = await waitForWarmReady(epoch, targetLaunchId)
    if (!ready || epoch !== pairingEpoch) return
    if (typeof docSeq === 'number' && !launchDocOrderOk(epoch, docSeq)) return
    const seen = new Set()
    const assetUrls = []
    const swrUrls = []
    const otherUrls = []
    const comboUrls = []
    const pushRaw = (raw) => {
      if (typeof raw !== 'string' || raw === '') return
      let p
      try { p = new URL(raw, self.location.origin) } catch (e) { return }
      if (p.origin !== self.location.origin || seen.has(p.href)) return
      seen.add(p.href)
      if (isPluginComboUrl(p)) comboUrls.push(p.href)
      else if (PWA_SWR_PATHS.has(p.pathname)) swrUrls.push(p.href)
      else if (p.pathname.indexOf('/assets/') === 0) assetUrls.push(p.href)
      else otherUrls.push(p.href)
    }
    if (Array.isArray(urls)) {
      for (const raw of urls) pushRaw(raw)
    }
    for (const raw of observedAssetsForEpoch(epoch, targetLaunchId)) pushRaw(raw)
    for (const path of PWA_SWR_PATHS) pushRaw(self.location.origin + path)
    const all = assetUrls.concat(swrUrls, comboUrls, otherUrls).slice(0, PREWARM_MAX_URLS)
    const shouldStop = () => epoch !== pairingEpoch || (typeof docSeq === 'number' && !launchDocOrderOk(epoch, docSeq))
    const nonComboTargets = []
    const comboTargets = []
    for (let i = 0; i < all.length; i += 1) {
      try {
        const p = new URL(all[i])
        if (isPluginComboUrl(p)) comboTargets.push(p)
        else nonComboTargets.push({ targetUrl: all[i], parsed: p })
      } catch (e) {}
    }
    let shellCachePromise = null
    let runtimeCachePromise = null
    const openCacheOnce = (swrPath) => {
      if (swrPath) {
        if (!shellCachePromise) shellCachePromise = caches.open(SHELL_CACHE)
        return shellCachePromise
      }
      if (!runtimeCachePromise) runtimeCachePromise = caches.open(RUNTIME_CACHE)
      return runtimeCachePromise
    }
    await runBoundedPool(nonComboTargets, PREWARM_CONCURRENCY, shouldStop, async (item) => {
      const targetUrl = item.targetUrl
      const p = item.parsed
      try {
        const swrPath = PWA_SWR_PATHS.has(p.pathname)
        const c = await openCacheOnce(swrPath)
        if (shouldStop()) return
        const chunk = !swrPath ? parsePluginChunkUrl(p) : null
        const boot = chunk ? await getActiveBoot(epoch) : null
        if (shouldStop()) return
        let chunkOwner = chunk && boot && boot.entries ? boot.entries.get(chunk.ownerId) : null
        if (chunkOwner && chunkOwner.rev !== chunk.rev) chunkOwner = null
        if (chunk && chunkOwner && !chunkOwner.hash && !boot.hashesLoaded && await hasCachedChunkHashes(c, epoch)) {
          await fetchBootPluginHashesShared(boot, epoch)
          if (shouldStop()) return
        }
        const lookupUrl = (chunk && chunkOwner && isContentHash(chunkOwner.hash))
          ? pluginChunkHashCacheUrl(chunk.ownerId, chunk.fileName, chunkOwner.hash, boot.releaseKey || '')
          : targetUrl
        const hit = await c.match(lookupUrl)
        if (shouldStop()) return
        if (hit) {
          const hitOk = hit.ok && isCacheEntryEligible(p, hit) && (swrPath ? swrPayloadOk(p, hit) : immutablePayloadOk(p, hit))
          if (hitOk) return
          try { await c.delete(lookupUrl) } catch (e) {}
          if (shouldStop()) return
        }
        const res = await fetch(typeof Request === 'function' ? new Request(targetUrl, { credentials: 'same-origin' }) : { url: targetUrl, method: 'GET' })
        if (epoch !== pairingEpoch) return
        if (res && await isExplicitDeviceRevocation(res)) {
          if (epoch === pairingEpoch) await notifyAuthLost()
          return
        }
        if (shouldStop()) return
        const ok = swrPath ? swrPayloadOk(p, res) : immutablePayloadOk(p, res)
        if (res && res.ok && !isEndlessResponse(res) && ok && isCacheEntryEligible(p, res)) {
          if (shouldStop()) return
          const headerHash = chunk ? responseHeader(res, 'x-dsh-chunk-owner-hash') : null
          const ownerHash = chunk
            ? ((chunkOwner && isContentHash(chunkOwner.hash) ? chunkOwner.hash : '') ||
              (isContentHash(headerHash) ? headerHash.toLowerCase() : ''))
            : ''
          if (chunk && ownerHash) {
            await storePluginChunkHashed(c, chunk, ownerHash, boot ? (boot.releaseKey || '') : '', typeof res.clone === 'function' ? res.clone() : res, epoch)
          } else {
            await c.put(targetUrl, typeof res.clone === 'function' ? res.clone() : res)
          }
        }
      } catch (e) {}
    })
    for (let i = 0; i < comboTargets.length; i += 1) {
      if (shouldStop()) return
      try {
        await prewarmComboUrl(comboTargets[i], epoch, allowRecheck, conflicts, launchContext)
        if (epoch !== pairingEpoch) return
      } catch (e) {}
    }
  } catch (e) {}
}

function stylesheetSignature(html) {
  const hrefs = []
  eachHtmlTag(html, (tagName, attrs) => {
    if (tagName !== 'link') return
    const rel = readHtmlAttr(attrs, 'rel').toLowerCase()
    const as = readHtmlAttr(attrs, 'as').toLowerCase()
    if (!/\bstylesheet\b/i.test(rel) && as !== 'style') return
    const href = decodeHtmlAttr(readHtmlAttr(attrs, 'href'))
    if (href) hrefs.push(href)
  })
  return hrefs.join('|')
}

function describeAppShell(text, etag) {
  const html = sanitizeShellHtml(text)
  const urls = extractImmutableUrlsFromHtml(html)
  const boot = extractBootManifest(html)
  return {
    html,
    urls,
    signature: urls.join('|'),
    etag: etag || '',
    boot: boot,
    bootSig: boot ? boot.signature : '',
    styles: stylesheetSignature(html),
    parts: splitLaunchHtml(text)
  }
}
function resourceSignatureOfShell(shell) {
  const out = []
  const seen = new Set()
  const add = (raw) => {
    if (!raw) return
    let value = String(raw)
    try {
      const parsed = new URL(value, self.location.origin + '/')
      value = parsed.href
    } catch (e) {}
    if (!value || seen.has(value)) return
    seen.add(value)
    out.push(value)
  }
  if (shell && Array.isArray(shell.urls)) {
    for (const raw of shell.urls) add(raw)
  }
  const styles = shell && typeof shell.styles === 'string' ? shell.styles : ''
  if (styles) {
    for (const raw of styles.split('|')) add(raw)
  }
  if (out.length === 0 && shell && typeof shell.signature === 'string' && shell.signature) {
    for (const raw of shell.signature.split('|')) add(raw)
  }
  if (out.length === 0 && shell && typeof shell.assets === 'string' && shell.assets) {
    for (const raw of shell.assets.split('|')) add(raw)
  }
  return out.join('|')
}

function serializeNavCacheWrite(task) {
  const run = navCacheWriteTail.then(task, task)
  navCacheWriteTail = run.catch(() => {})
  return run
}
function launchDocOrderOk(epoch, docSeq) {
  if (epoch !== pairingEpoch) return false
  return typeof docSeq !== 'number' || docSeq >= latestCommittedDocSeq
}
function applyShellActiveBoot(shell, epoch, docSeq) {
  if (!launchDocOrderOk(epoch, docSeq)) return false
  if (shell && shell.boot) rememberValidBoot(shell.boot)
  else if (shell && shell.html && String(shell.html).indexOf('id="root"') !== -1) invalidateActiveBoot()
  return true
}
function entryUrlFromUrls(urls) {
  if (!Array.isArray(urls)) return ''
  for (const raw of urls) {
    let parsed
    try { parsed = new URL(String(raw), self.location.origin) } catch (e) { continue }
    if (/\/assets\/index-[\w-]+\.js$/.test(parsed.pathname)) return parsed.href
  }
  return ''
}
function shellVersionFields(shell) {
  return {
    assets: resourceSignatureOfShell(shell),
    bootSig: shell && shell.boot ? String(shell.boot.signature || '') : String(shell && shell.bootSig || ''),
    entry: entryUrlFromUrls(shell && shell.urls),
    etag: shell && shell.etag ? String(shell.etag) : ''
  }
}
function shellUpdatedMessage(shell) {
  return Object.assign({ type: 'dsh-pwa-shell-updated' }, shellVersionFields(shell))
}

// A navigation and a warm-up write exactly the same sanitized document.
// Writes are serialized and older document generations cannot overwrite newer ones.
function versionKeyFromParts(assets, bootSig, etag) {
  return JSON.stringify([String(assets || ''), String(bootSig || ''), String(etag || '')])
}
function shellVersionKey(shell) {
  const bootSig = shell && shell.boot ? shell.boot.signature : (shell && shell.bootSig ? shell.bootSig : '')
  return versionKeyFromParts(resourceSignatureOfShell(shell), bootSig, shell && shell.etag)
}
async function previousShellVersionKey(previous) {
  if (!previous) return ''
  const prevEtag = responseHeader(previous, 'etag') || ''
  const prevAssetsHeader = responseHeader(previous, 'x-dsh-sw-assets') || ''
  let prevText = ''
  try {
    const source = typeof previous.clone === 'function' ? previous.clone() : previous
    prevText = await source.text()
  } catch (e) {}
  if (prevText) {
    const prevShell = describeAppShell(prevText, prevEtag)
    return versionKeyFromParts(resourceSignatureOfShell(prevShell) || prevAssetsHeader, prevShell.bootSig, prevEtag)
  }
  return versionKeyFromParts(prevAssetsHeader, '', prevEtag)
}
async function cacheAppShell(shell, notify, epoch, allowRecheck, conflictedBatchUrls, serverTiming, docSeq, launchId) {
  const seq = typeof docSeq === 'number' ? docSeq : ++launchDocSeq
  const targetLaunchId = typeof launchId === 'string' && launchId !== '' ? launchId : currentLaunchId
  let committed = null
  try {
    committed = await serializeNavCacheWrite(async () => {
      if (!launchDocOrderOk(epoch, seq)) return null
      applyShellActiveBoot(shell, epoch, seq)
      let changed = false
      let wrote = false
      const newVersionKey = shellVersionKey(shell)
      try {
        const cache = await caches.open(NAV_CACHE)
        if (!launchDocOrderOk(epoch, seq)) return null
        if (notify) {
          const previous = await cache.match(APP_SHELL_KEY)
          if (!launchDocOrderOk(epoch, seq)) return null
          const previousKey = await previousShellVersionKey(previous)
          changed = Boolean(previous && previousKey !== newVersionKey)
        }
        if (!launchDocOrderOk(epoch, seq)) return null
        const shellAssets = resourceSignatureOfShell(shell)
        const shellBootSig = shell && shell.boot ? String(shell.boot.signature || '') : String(shell && shell.bootSig || '')
        const shellHeaders = {
          'Content-Type': 'text/html; charset=utf-8',
          'X-DSH-SW-Shell': '1',
          'X-DSH-SW-Assets': shellAssets,
          'X-DSH-SW-Boot': shellBootSig
        }
        if (shell.etag) shellHeaders['ETag'] = shell.etag
        const timing = serverTiming || shell.serverTiming || ''
        if (timing) shellHeaders['Server-Timing'] = timing
        await cache.put(APP_SHELL_KEY, new Response(shell.html, {
          headers: shellHeaders
        }))
        wrote = true
      } catch (e) { /* CacheStorage can be full or disabled. */ }
      if (!launchDocOrderOk(epoch, seq)) return null
      if (!wrote) return null
      latestCommittedDocSeq = seq
      if (changed && wrote) await broadcastToClients(shellUpdatedMessage(shell), () => launchDocOrderOk(epoch, seq))
      return { changed: changed && wrote }
    })
  } catch (e) {}
  if (!committed || !launchDocOrderOk(epoch, seq)) return false
  await prewarmImmutableUrls(shell.urls, epoch, allowRecheck, conflictedBatchUrls, targetLaunchId, seq)
  if (!launchDocOrderOk(epoch, seq)) return false
  return true
}

async function storeAppShellIfValid(res, docSeq, launchId) {
  const epoch = pairingEpoch
  const seq = typeof docSeq === 'number' ? docSeq : ++launchDocSeq
  const targetLaunchId = typeof launchId === 'string' && launchId !== '' ? launchId : currentLaunchId
  try {
    const text = await res.text()
    if (epoch !== pairingEpoch) return
    if (isSpaShellHtml(res, text)) {
      const etag = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null
      const timing = responseHeader(res, 'server-timing') || ''
      const shell = describeAppShell(text, etag)
      shell.serverTiming = timing
      await cacheAppShell(shell, true, epoch, undefined, undefined, timing, seq, targetLaunchId)
    }
  } catch (e) {}
}

async function broadcastToClients(payload, guard) {
  const allowed = () => typeof guard !== 'function' || Boolean(guard())
  try {
    if (!allowed()) return
    if (self.clients && typeof self.clients.matchAll === 'function') {
      const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      if (!allowed()) return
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
  cancelWarmWaiters()
  clearInFlightFetches()
  cancelPendingChunkCleanup()
  latestChunkKeepUrls.clear()
  inFlightChunkPutCounts.clear()
  hasWrittenPluginHash = false
  hasWrittenChunkHash = false
  knownBootHashes.clear()
  knownOwnerRevHashes.clear()
  recentBoots.length = 0
  activeBoot = null
  activeBootInvalidated = false
  activeBootInvalidatedEpoch = -1
  bootInvalidationSeq += 1
  vapidGeneration += 1
  const gen = vapidGeneration
  const ep = pairingEpoch
  lastRevokedVapidKey = cachedVapidKey
  vapidClearedByAuthLost = true
  authLostCleanupInFlight = true
  for (const pageKey of activeVapidPageIds) revokedVapidPageIds.add(pageKey)
  activeVapidPageIds.clear()
  cachedVapidKey = ''
  try {
    const vapidCleanup = serializeVapidCacheOp(async () => {
      if (vapidGeneration !== gen || pairingEpoch !== ep) return false
      const cache = await caches.open(META_CACHE)
      if (vapidGeneration !== gen || pairingEpoch !== ep) return false
      await cache.delete(VAPID_KEY)
      vapidPersistedKey = ''
      return true
    })
    await Promise.allSettled([
      caches.delete(NAV_CACHE),
      caches.delete(RUNTIME_CACHE),
      caches.delete(PLUGIN_CACHE),
      caches.delete(SHELL_CACHE),
      vapidCleanup
    ])
    if (vapidGeneration !== gen || pairingEpoch !== ep) return false
    await broadcastToClients({ type: 'dsh-pwa-auth-lost' }, () => vapidGeneration === gen && pairingEpoch === ep)
    return vapidGeneration === gen && pairingEpoch === ep
  } finally {
    authLostCleanupInFlight = false
  }
}

let activeRevalidation = null
let unreachable = false

function setLaunchState(state, value) {
  if (!state || state.value === value) return
  state.value = value
  if (Array.isArray(state.observers)) {
    for (const target of state.observers.slice()) setLaunchState(target, value)
  }
}
function linkLaunchState(target, source) {
  if (!target || !source || target === source) return
  if (!Array.isArray(source.observers)) source.observers = []
  if (source.observers.indexOf(target) === -1) source.observers.push(target)
  if (source.value && target.value !== source.value) setLaunchState(target, source.value)
}

function parseServerTimingMeta(raw) {
  const out = { path: '', edge: '', home: '', cache: '' }
  const re = /zr-(edge|home|path|cache)\s*;\s*desc="([^"]*)"/gi
  let m
  while ((m = re.exec(String(raw || '')))) {
    const key = m[1].toLowerCase()
    const value = m[2]
    if (key === 'edge' || key === 'home') {
      if (/^[a-z0-9][a-z0-9-]{0,47}$/.test(value)) out[key] = value
    } else if (key === 'path') {
      if (value === 'hosted' || value === 'lan') out.path = value
    } else if (key === 'cache') {
      if (value === 'cached' || value === 'live') out.cache = value
    }
  }
  return out
}
function appendCacheServerTiming(base, cache) {
  const text = String(base || '').trim()
  if (!text) return 'zr-cache;desc="' + cache + '"'
  if (/zr-cache\s*;\s*desc="[^"]*"/i.test(text)) {
    return text.replace(/zr-cache\s*;\s*desc="[^"]*"/i, 'zr-cache;desc="' + cache + '"')
  }
  return text + ', zr-cache;desc="' + cache + '"'
}
function escapeHtmlAttrValue(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}
function removeAttrOnOpeningTag(tag, name) {
  const re = new RegExp('\\s' + name + '\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s>]+)', 'i')
  return tag.replace(re, '')
}
function setAttrOnOpeningTag(tag, name, value) {
  const attr = ' ' + name + '="' + escapeHtmlAttrValue(value) + '"'
  const re = new RegExp('\\s' + name + '\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s>]+)', 'i')
  if (re.test(tag)) return tag.replace(re, attr)
  if (/\/>$/.test(tag)) return tag.slice(0, -2) + attr + '/>'
  return tag.slice(0, -1) + attr + '>'
}
function applyLaunchIdToHtml(html, launchId) {
  if (!launchId) return String(html || '')
  let out = String(html || '')
  const bootMatcher = /<div\b[^>]*\bid\s*=\s*["']dsh-zen-boot["'][^>]*>/i
  const bootMatch = bootMatcher.exec(out)
  if (bootMatch) {
    const tag = setAttrOnOpeningTag(bootMatch[0], 'data-zr-launch-id', launchId)
    out = out.slice(0, bootMatch.index) + tag + out.slice(bootMatch.index + bootMatch[0].length)
  }
  out = out.replace(/<meta\b[^>]*\bname\s*=\s*["']?dsh-pwa-launch-id["']?[^>]*>\s*/gi, '')
  const meta = '<meta name="dsh-pwa-launch-id" content="' + escapeHtmlAttrValue(launchId) + '">'
  const headMatch = /<head\b[^>]*>/i.exec(out)
  if (headMatch) {
    const at = headMatch.index + headMatch[0].length
    return out.slice(0, at) + meta + out.slice(at)
  }
  const htmlMatch = /<html\b[^>]*>/i.exec(out)
  if (htmlMatch) {
    const at = htmlMatch.index + htmlMatch[0].length
    return out.slice(0, at) + '<head>' + meta + '</head>' + out.slice(at)
  }
  return meta + out
}
function applyLaunchContextToHtml(html, info) {
  const source = String(html || '')
  const launchId = info && info.launchId ? String(info.launchId) : ''
  const m = /<div\b[^>]*\bid\s*=\s*["']dsh-zen-boot["'][^>]*>/i.exec(source)
  if (!m) return launchId ? applyLaunchIdToHtml(source, launchId) : source
  let tag = m[0]
  const attrsText = tag.slice(1, -1)
  const hasTiming = Boolean(info && info.serverTiming)
  const parsed = parseServerTimingMeta(info && info.serverTiming)
  const clearPathMeta = Boolean(info && info.clearPathMeta && !hasTiming)
  let path
  let edge
  let home
  if (hasTiming) {
    edge = parsed.edge || ''
    home = parsed.home || ''
    path = parsed.path || (edge || home ? 'hosted' : 'lan')
  } else if (clearPathMeta) {
    path = ''
    edge = ''
    home = ''
  } else {
    path = readHtmlAttr(attrsText, 'data-zr-path') || 'lan'
    edge = readHtmlAttr(attrsText, 'data-zr-edge') || ''
    home = readHtmlAttr(attrsText, 'data-zr-home') || ''
  }
  if (path !== '' && path !== 'hosted' && path !== 'lan') path = 'lan'
  if (edge && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(edge)) edge = ''
  if (home && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(home)) home = ''
  if (path === 'lan' || path === '') {
    edge = ''
    home = ''
  }
  const cache = info && info.cache === 'cached' ? 'cached' : 'live'
  const timing = info && info.serverTiming
    ? String(info.serverTiming)
    : (clearPathMeta ? '' : readHtmlAttr(attrsText, 'data-zr-timing'))
  const etag = info && Object.prototype.hasOwnProperty.call(info, 'etag')
    ? String(info.etag || '')
    : readHtmlAttr(attrsText, 'data-zr-etag')
  const assets = info && Object.prototype.hasOwnProperty.call(info, 'assets')
    ? String(info.assets || '')
    : readHtmlAttr(attrsText, 'data-zr-assets')
  const bootSig = info && Object.prototype.hasOwnProperty.call(info, 'bootSig')
    ? String(info.bootSig || '')
    : readHtmlAttr(attrsText, 'data-zr-boot-sig')
  if (path) tag = setAttrOnOpeningTag(tag, 'data-zr-path', path)
  else tag = removeAttrOnOpeningTag(tag, 'data-zr-path')
  tag = setAttrOnOpeningTag(tag, 'data-zr-cache', cache)
  if (edge) tag = setAttrOnOpeningTag(tag, 'data-zr-edge', edge)
  else tag = removeAttrOnOpeningTag(tag, 'data-zr-edge')
  if (home) tag = setAttrOnOpeningTag(tag, 'data-zr-home', home)
  else tag = removeAttrOnOpeningTag(tag, 'data-zr-home')
  if (timing) tag = setAttrOnOpeningTag(tag, 'data-zr-timing', timing)
  else tag = removeAttrOnOpeningTag(tag, 'data-zr-timing')
  if (etag) tag = setAttrOnOpeningTag(tag, 'data-zr-etag', etag)
  else tag = removeAttrOnOpeningTag(tag, 'data-zr-etag')
  if (assets) tag = setAttrOnOpeningTag(tag, 'data-zr-assets', assets)
  else tag = removeAttrOnOpeningTag(tag, 'data-zr-assets')
  if (bootSig) tag = setAttrOnOpeningTag(tag, 'data-zr-boot-sig', bootSig)
  else tag = removeAttrOnOpeningTag(tag, 'data-zr-boot-sig')
  if (launchId) tag = setAttrOnOpeningTag(tag, 'data-zr-launch-id', launchId)
  let out = source.slice(0, m.index) + tag + source.slice(m.index + m[0].length)
  if (launchId) out = applyLaunchIdToHtml(out, launchId)
  return out
}
function shellResponseHeaders(meta, info) {
  const cache = info && info.cache === 'cached' ? 'cached' : 'live'
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'X-DSH-SW-Shell': '1',
    'X-DSH-SW-Cache': cache,
    'Server-Timing': appendCacheServerTiming(info && info.serverTiming, cache)
  }
  if (meta && meta.etag) headers['ETag'] = meta.etag
  if (meta && meta.assets !== undefined && meta.assets !== null) headers['X-DSH-SW-Assets'] = meta.assets
  if (meta && meta.bootSig !== undefined && meta.bootSig !== null) headers['X-DSH-SW-Boot'] = meta.bootSig
  return headers
}
function launchMetaMessage(serverTiming, cache) {
  const hasTiming = Boolean(serverTiming)
  const parsed = parseServerTimingMeta(serverTiming)
  let path = parsed.path
  if (!path && hasTiming) path = parsed.edge || parsed.home ? 'hosted' : 'lan'
  return {
    type: 'dsh-pwa-launch-meta',
    cache: cache === 'cached' ? 'cached' : 'live',
    serverTiming: String(serverTiming || ''),
    path: path,
    edge: parsed.edge,
    home: parsed.home
  }
}

async function stampLaunchIdIntoResponse(res, launchId) {
  if (!launchId || !res || typeof res.clone !== 'function') return res
  let text
  try { text = await res.clone().text() } catch (e) { return res }
  if (!isSpaShellHtml(res, text)) return res
  const etag = responseHeader(res, 'etag') || ''
  const shell = describeAppShell(text, etag)
  const timing = responseHeader(res, 'server-timing') || ''
  const stamped = applyLaunchContextToHtml(text, {
    cache: 'live',
    serverTiming: timing,
    etag,
    assets: resourceSignatureOfShell(shell),
    bootSig: shell.bootSig,
    launchId
  })
  if (stamped === text) return res
  const headers = {}
  try {
    const sourceHeaders = res && res.headers
    if (sourceHeaders && typeof sourceHeaders.forEach === 'function') {
      sourceHeaders.forEach((value, key) => {
        const lower = String(key || '').toLowerCase()
        if (!lower || lower === 'content-encoding' || lower === 'content-length' ||
            lower === 'transfer-encoding' || lower === 'content-type') return
        if (value === undefined || value === null) return
        headers[key] = String(value)
      })
    }
  } catch (e) {}
  const contentType = responseContentType(res)
  if (contentType) headers['Content-Type'] = contentType
  const assets = resourceSignatureOfShell(shell)
  if (assets) headers['X-DSH-SW-Assets'] = assets
  if (shell.bootSig) headers['X-DSH-SW-Boot'] = shell.bootSig
  try {
    return new Response(stamped, { status: res.status, headers })
  } catch (e) {
    return res
  }
}

async function loadCachedLaunchContext(epoch) {
  try {
    const cache = await caches.open(NAV_CACHE)
    if (epoch !== pairingEpoch) return null
    const cached = await cache.match(APP_SHELL_KEY)
    if (epoch !== pairingEpoch) return null
    if (!cached) return { etag: null, urls: [], bootSig: '', serverTiming: '', styles: '', assets: '' }
    const etag = cached.headers && typeof cached.headers.get === 'function' ? cached.headers.get('etag') : null
    const serverTiming = responseHeader(cached, 'server-timing') || ''
    const text = await cached.text()
    if (epoch !== pairingEpoch) return null
    const info = describeAppShell(text, etag)
    return {
      etag: etag || null,
      urls: info.urls,
      bootSig: info.bootSig,
      serverTiming,
      styles: info.styles,
      assets: resourceSignatureOfShell(info)
    }
  } catch (e) { return { etag: null, urls: [], bootSig: '', serverTiming: '', styles: '', assets: '' } }
}

async function revalidateAppShell(handoff, cachedEtag, state, docSeq) {
  const epoch = pairingEpoch
  if (state) setLaunchState(state, 'checking')
  const rootUrl = self.location.origin + '/'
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
    if (epoch !== pairingEpoch) return null
    // The installed start_url keeps its one-use ticket. A paired phone
    // needs only the root check. Redeem only for a missing device cookie.
    if (handoff && res && res.status === 401) {
      if (state) setLaunchState(state, 'auth-recovering')
      try {
        await fetch(handoff)
        if (epoch !== pairingEpoch) return null
        res = await fetch(rootReq)
      } catch (e) { /* The original 401 remains authoritative. */ }
    }
    if (epoch !== pairingEpoch) return null
    if (!res) return { status: 'invalid' }
    if (res.status === 401 || res.status === 403) {
      if (state) setLaunchState(state, 'revoked')
      await notifyAuthLost()
      return { status: 'revoked' }
    }
    if (res.status >= 500 && res.status <= 599) {
      const reason = await detectHostedOfflineReason()
      if (epoch !== pairingEpoch || !launchDocOrderOk(epoch, docSeq)) return { status: 'stale' }
      unreachable = true
      await broadcastToClients({ type: 'dsh-pwa-revalidation-status', status: 'unreachable', reason }, () => epoch === pairingEpoch && launchDocOrderOk(epoch, docSeq))
      return { status: 'unreachable', reason }
    }
    if (res.status === 304) {
      if (!cachedEtag) return { status: 'invalid' }
      const responseEtag = res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null
      if (responseEtag && !weakEtagEquals(responseEtag, cachedEtag)) return { status: 'invalid' }
      return { status: 'unchanged', etag: cachedEtag, serverTiming: responseHeader(res, 'server-timing') || '' }
    }
    if (!res.ok || !isHtmlResponse(res) || typeof res.text !== 'function') return { status: 'invalid' }
    const text = await res.text()
    if (epoch !== pairingEpoch) return null
    if (isSpaShellHtml(res, text)) {
      const etag = res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null
      const shell = describeAppShell(text, etag)
      const serverTiming = responseHeader(res, 'server-timing') || ''
      shell.serverTiming = serverTiming
      return { status: 'fresh', shell, serverTiming }
    }
    if (text.indexOf('data-dsh-tap-through') === -1) {
      if (state) setLaunchState(state, 'revoked')
      await notifyAuthLost()
      return { status: 'revoked' }
    }
    return { status: 'invalid' }
  } catch (e) {
    if (epoch !== pairingEpoch) return null
    const reason = await detectHostedOfflineReason()
    if (epoch !== pairingEpoch || !launchDocOrderOk(epoch, docSeq)) return { status: 'stale' }
    unreachable = true
    await broadcastToClients({ type: 'dsh-pwa-revalidation-status', status: 'unreachable', reason }, () => epoch === pairingEpoch && launchDocOrderOk(epoch, docSeq))
    return { status: 'unreachable', reason }
  }
}

function notifyEntryMismatch(event, current, guard) {
  if (!event || !event.data || !current) return
  if (typeof guard === 'function' && !guard()) return
  const data = event.data
  const urls = Array.isArray(current.urls) ? current.urls : []
  let mismatch = false
  if (data.entry) {
    const hasIndex = urls.some((u) => /\/assets\/index-[\w-]+\.js$/.test(String(u)))
    if (hasIndex && urls.indexOf(data.entry) === -1) mismatch = true
  }
  if (data.bootSig && data.bootSig !== String(current.bootSig || '')) mismatch = true
  if (!mismatch) return
  const payload = {
    type: 'dsh-pwa-entry-changed',
    assets: String(current.assets || (Array.isArray(urls) ? urls.join('|') : '')),
    bootSig: String(current.bootSig || ''),
    entry: entryUrlFromUrls(urls),
    etag: String(current.etag || '')
  }
  if (event.source && typeof event.source.postMessage === 'function') {
    if (typeof guard !== 'function' || guard()) event.source.postMessage(payload)
  } else {
    broadcastToClients(payload, guard)
  }
}

async function refreshCachedLaunchMeta(epoch, current, docSeq) {
  const seq = typeof docSeq === 'number' ? docSeq : ++launchDocSeq
  const timing = current && current.serverTiming ? String(current.serverTiming) : ''
  try {
    await serializeNavCacheWrite(async () => {
      if (!launchDocOrderOk(epoch, seq)) return
      const cache = await caches.open(NAV_CACHE)
      if (!launchDocOrderOk(epoch, seq)) return
      const cached = await cache.match(APP_SHELL_KEY)
      if (epoch !== pairingEpoch || !cached || seq < latestCommittedDocSeq) return
      const cachedEtag = responseHeader(cached, 'etag')
      if (!current.etag || !cachedEtag || !weakEtagEquals(cachedEtag, current.etag)) return
      const oldTiming = responseHeader(cached, 'server-timing') || ''
      latestCommittedDocSeq = Math.max(latestCommittedDocSeq, seq)
      const text = await cached.text()
      if (epoch !== pairingEpoch) return
      const cachedShell = describeAppShell(text, current.etag)
      const cachedAssets = resourceSignatureOfShell(cachedShell)
      const cachedBootSig = cachedShell.bootSig
      const updated = applyLaunchContextToHtml(text, {
        cache: 'cached',
        serverTiming: timing,
        etag: current.etag,
        assets: cachedAssets,
        bootSig: cachedBootSig,
        clearPathMeta: !timing
      })
      const changed = oldTiming !== timing || updated !== text
      if (changed) {
        const headers = { 'Content-Type': 'text/html; charset=utf-8', 'X-DSH-SW-Shell': '1' }
        headers['X-DSH-SW-Assets'] = cachedAssets
        headers['X-DSH-SW-Boot'] = cachedBootSig
        headers['ETag'] = current.etag
        if (timing) headers['Server-Timing'] = timing
        try { await cache.put(APP_SHELL_KEY, new Response(updated, { headers })) } catch (e) {}
      }
      if (epoch !== pairingEpoch || !launchDocOrderOk(epoch, seq)) return
      if (changed) {
        await broadcastToClients(launchMetaMessage(timing, 'cached'), () => epoch === pairingEpoch && launchDocOrderOk(epoch, seq))
      }
    })
  } catch (e) {}
}

// Share only the live version check. The event keeps background work alive
// but a blocked cache or speculative fetch must not consume the launch deadline.
function refreshAppShell(event, handoff, launchContext) {
  const epoch = pairingEpoch
  const docSeq = launchContext && typeof launchContext.docSeq === 'number' ? launchContext.docSeq : ++launchDocSeq
  let launchId = currentLaunchId
  if (launchContext && typeof launchContext.launchId === 'string' && launchContext.launchId !== '') {
    launchId = launchContext.launchId
  } else if (event && event.data) {
    launchId = launchIdForMessageEvent(event) || currentLaunchId
  }
  const launchState = launchContext && launchContext.state ? launchContext.state : { value: 'checking' }
  const contextPromise = launchContext
    ? Promise.resolve({
        etag: launchContext.etag || null,
        urls: Array.isArray(launchContext.urls) ? launchContext.urls : [],
        bootSig: launchContext.bootSig || '',
        serverTiming: launchContext.serverTiming || '',
        styles: launchContext.styles || '',
        assets: launchContext.assets || ''
      })
    : loadCachedLaunchContext(epoch)
  let created = false
  const rawChecked = contextPromise.then((ctx) => {
    if (epoch !== pairingEpoch) return { current: null, ctx: ctx }
    const etag = ctx && ctx.etag ? ctx.etag : null
    let shared = activeRevalidation
    if (shared && (shared.etag !== etag || shared.epoch !== epoch)) shared = null
    if (!shared) {
      const promise = revalidateAppShell(handoff, etag, launchState, docSeq).catch(() => null).finally(() => {
        if (activeRevalidation && activeRevalidation.promise === promise) activeRevalidation = null
      })
      activeRevalidation = { etag: etag, epoch: epoch, promise: promise, state: launchState }
      shared = activeRevalidation
      created = true
    } else {
      linkLaunchState(launchState, shared.state)
    }
    return shared.promise.then((current) => ({ current: current, ctx: ctx }))
  })
  const checked = rawChecked.then(({ current, ctx }) => {
    if (!current) return current
    if (epoch !== pairingEpoch) return null
    let result = current
    if (current.status === 'unchanged') {
      if (!ctx || !ctx.etag || current.etag !== ctx.etag) result = { status: 'invalid' }
      else result = Object.assign({}, current, {
        urls: ctx.urls,
        bootSig: ctx.bootSig,
        serverTiming: current.serverTiming || '',
        styles: ctx.styles || '',
        assets: ctx.assets || (Array.isArray(ctx.urls) ? ctx.urls.join('|') : '')
      })
    }
    return Object.assign({}, result, { docSeq, launchId })
  })
  const background = checked.then(async (current) => {
    if (!current) return
    if (epoch !== pairingEpoch) return
    if (current.status === 'unchanged') {
      if (!launchDocOrderOk(epoch, docSeq)) return
      notifyEntryMismatch(event, {
        urls: current.urls,
        bootSig: current.bootSig,
        etag: current.etag,
        assets: current.assets
      }, () => epoch === pairingEpoch && launchDocOrderOk(epoch, docSeq))
      if (created && unreachable) {
        unreachable = false
        await broadcastToClients({ type: 'dsh-pwa-revalidation-status', status: 'reachable' }, () => epoch === pairingEpoch && launchDocOrderOk(epoch, docSeq))
        if (epoch !== pairingEpoch) return
      }
      await refreshCachedLaunchMeta(epoch, current, docSeq)
      if (epoch !== pairingEpoch) return
      if (!launchDocOrderOk(epoch, docSeq)) return
      await prewarmImmutableUrls(current.urls || [], epoch, undefined, undefined, launchId, docSeq)
      return
    }
    if (current.status !== 'fresh' || !current.shell) return
    const shell = current.shell
    if (!created) {
      if (epoch !== pairingEpoch) return
      await prewarmImmutableUrls(shell.urls, epoch, undefined, undefined, launchId, docSeq)
      return
    }
    if (unreachable) {
      unreachable = false
      await broadcastToClients({ type: 'dsh-pwa-revalidation-status', status: 'reachable' }, () => epoch === pairingEpoch && launchDocOrderOk(epoch, docSeq))
      if (epoch !== pairingEpoch) return
    }
    const committed = await cacheAppShell(shell, true, epoch, undefined, undefined, current.serverTiming || shell.serverTiming || '', docSeq, launchId)
    if (!committed || epoch !== pairingEpoch || !launchDocOrderOk(epoch, docSeq)) return
    notifyEntryMismatch(event, {
      urls: shell.urls,
      bootSig: shell.bootSig,
      etag: shell.etag,
      assets: resourceSignatureOfShell(shell)
    }, () => epoch === pairingEpoch && launchDocOrderOk(epoch, docSeq))
  })
  if (event && typeof event.waitUntil === 'function') event.waitUntil(background)
  return checked
}

// Validate the launch structure and separate a script-free static splash from
// the executable scripts. Timeout launches use the full cached HTML, while a
// revocation or malformed shell gets only this script-free splash plus retry.
function uniqueLaunchBodyCloseIndex(html) {
  const bodyRe = /<\/body\b/gi
  const htmlRe = /<\/html\b/gi
  let m
  let index = -1
  let count = 0
  while ((m = bodyRe.exec(html))) {
    count += 1
    if (count > 1) return -1
    index = m.index
  }
  if (count !== 1) return -1
  let htmlCount = 0
  let htmlIndex = -1
  while ((m = htmlRe.exec(html))) {
    htmlCount += 1
    if (htmlCount > 1) return -1
    htmlIndex = m.index
  }
  if (htmlCount === 1 && htmlIndex < index) return -1
  return index
}
function isValidLaunchSuffix(suffix) {
  const rest = String(suffix || '')
  const m = /^<\/body\s*>/i.exec(rest)
  if (!m) return false
  return /^\s*(?:<\/html\s*>\s*)?$/i.test(rest.slice(m[0].length))
}
function splitLaunchHtml(html) {
  const text = String(html || '')
  const end = uniqueLaunchBodyCloseIndex(text)
  if (end < 0 || !/id\s*=\s*["']?dsh-zen-boot\b/i.test(html)) return null
  const suffix = text.slice(end)
  if (!isValidLaunchSuffix(suffix)) return null
  const body = text.slice(0, end)
  const scripts = []
  const hints = []
  const edits = []
  let invalid = false
  let hasEntry = false
  eachHtmlTag(body, (tagName, attrs, tag) => {
    if (invalid) return
    if (tagName === 'script') {
      if (tag.closeStart < 0 || tag.closeEnd > body.length) {
        invalid = true
        return
      }
      scripts.push(body.slice(tag.start, tag.closeEnd))
      edits.push({ start: tag.start, end: tag.closeEnd, text: '' })
      const src = decodeHtmlAttr(readHtmlAttr(attrs, 'src'))
      if (!src) return
      const type = readHtmlAttr(attrs, 'type').toLowerCase()
      const isEntry = type === 'module' && /^(?:\.\/|\/)?assets\/index-[\w-]+\.js$/.test(src)
      const isBootstrap = /^(?:\.\/|\/)?plugins\/\?\?@deepseek-ai\/dsh-client-modules\/client\.js&rev=[A-Za-z0-9._-]{1,128}$/i.test(src)
      if (!isEntry && !isBootstrap) {
        invalid = true
        return
      }
      if (isEntry) hasEntry = true
      return
    }
    if (tagName !== 'link') return
    const rel = readHtmlAttr(attrs, 'rel').toLowerCase()
    const as = readHtmlAttr(attrs, 'as').toLowerCase()
    if (rel.indexOf('modulepreload') === -1 && as !== 'script') return
    hints.push(body.slice(tag.start, tag.end))
    edits.push({ start: tag.start, end: tag.end, text: '' })
  })
  if (invalid || !hasEntry) return null
  const splash = applyHtmlEdits(body, edits)
  let splashHasScript = false
  eachHtmlTag(splash, (tagName) => {
    if (tagName === 'script') splashHasScript = true
  })
  if (splashHasScript) return null
  return { splash, scripts: hints.join('') + scripts.join(''), suffix }
}

function insertShellCheckedMarker(html, marker) {
  let insertAt = -1
  eachHtmlTag(html, (tagName, attrs, tag) => {
    if (insertAt !== -1 || tagName !== 'script' || tag.closeEnd < 0) return
    const element = html.slice(tag.start, tag.closeEnd)
    const definesPwa = element.indexOf('window.__DSH_PWA__=') !== -1 || element.indexOf('window.__DSH_PWA__ =') !== -1
    if (definesPwa && element.indexOf('shellChecked') === -1) {
      insertAt = tag.closeEnd
    }
  })
  if (insertAt >= 0) return html.slice(0, insertAt) + marker + html.slice(insertAt)
  const bodyClose = html.search(/<\/body\s*>/i)
  if (bodyClose >= 0) return html.slice(0, bodyClose) + marker + html.slice(bodyClose)
  return html + marker
}

function raceLaunchCheck(promise, ms) {
  let timer = null
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true, value: null }), ms)
  })
  return Promise.race([
    promise.then((value) => ({ timedOut: false, value })),
    timeout
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer)
  })
}

function buildAppShellRetryUrl(url) {
  const retryUrl = new URL('/', self.location.origin)
  if (url && url.pathname === '/' && url.searchParams) {
    const session = url.searchParams.get('session')
    if (typeof session === 'string' && session !== '') {
      retryUrl.searchParams.set('session', session)
    }
  }
  retryUrl.searchParams.set('__dsh_pwa_retry', '1')
  return retryUrl.pathname + retryUrl.search
}

async function serveCachedLaunch(cached, handoff, event, docSeq, launchId, navUrl) {
  const epoch = pairingEpoch
  const seq = typeof docSeq === 'number' ? docSeq : ++launchDocSeq
  const targetLaunchId = typeof launchId === 'string' && launchId !== '' ? launchId : currentLaunchId
  const retryLiteral = JSON.stringify(buildAppShellRetryUrl(navUrl)).replace(/</g, '\\u003c')
  const retry = '<script>location.replace(' + retryLiteral + ')</script>'
  const verified = '<script>if(window.__DSH_PWA__)window.__DSH_PWA__.shellChecked=true</script>'
  const cachedEtag = responseHeader(cached, 'etag')
  const cachedAssets = responseHeader(cached, 'x-dsh-sw-assets')
  const cachedTiming = responseHeader(cached, 'server-timing') || ''
  const retryHeaders = { 'Content-Type': 'text/html; charset=utf-8', 'X-DSH-SW-Shell': '1' }
  if (cachedEtag) retryHeaders['ETag'] = cachedEtag
  if (cachedAssets !== null && cachedAssets !== undefined) retryHeaders['X-DSH-SW-Assets'] = cachedAssets
  let html
  try { html = await cached.text() } catch (e) { return staleAuthResponse() }
  if (epoch !== pairingEpoch) return new Response(retry, { headers: retryHeaders })
  const cachedInfo = describeAppShell(html, cachedEtag)
  const cachedResourceSig = resourceSignatureOfShell(cachedInfo)
  const cachedBootSig = cachedInfo.bootSig || ''
  if (cachedBootSig) retryHeaders['X-DSH-SW-Boot'] = cachedBootSig
  if (seq >= latestCommittedDocSeq) rememberActiveBoot(html, false)
  const parts = cachedInfo.parts
  const hasValidStructure = Boolean(parts)
  const retryBody = () => new Response(parts ? parts.splash + retry + parts.suffix : retry, { headers: retryHeaders })
  const launchState = { value: 'checking' }
  const checked = refreshAppShell(event, handoff, {
    etag: cachedEtag,
    urls: cachedInfo.urls,
    bootSig: cachedInfo.bootSig,
    serverTiming: cachedTiming,
    styles: cachedInfo.styles,
    assets: cachedResourceSig,
    docSeq: seq,
    launchId: targetLaunchId,
    state: launchState
  })
  const race = await raceLaunchCheck(checked, LAUNCH_RACE_MS)
  if (epoch !== pairingEpoch) return retryBody()
  let current = race.timedOut ? null : race.value
  let authRecoveringSeen = launchState.value === 'auth-recovering' || launchState.value === 'revoked'
  if (race.timedOut) {
    if (launchState.value === 'auth-recovering') {
      authRecoveringSeen = true
      current = await checked
      if (epoch !== pairingEpoch) return retryBody()
    } else if (launchState.value === 'revoked') {
      return retryBody()
    }
  }
  if (!current && launchState.value === 'auth-recovering') {
    authRecoveringSeen = true
    current = await checked
    if (epoch !== pairingEpoch) return retryBody()
  }
  if (launchState.value === 'auth-recovering' || launchState.value === 'revoked') authRecoveringSeen = true
  if (!current && launchState.value === 'revoked') return retryBody()
  if (current && current.status === 'revoked') return retryBody()
  if (current && current.status === 'invalid') return retryBody()
  if (current && current.status === 'fresh' && current.shell) {
    const timing = current.serverTiming || current.shell.serverTiming || ''
    const freshAssets = resourceSignatureOfShell(current.shell)
    const freshBootSig = current.shell.bootSig || ''
    applyShellActiveBoot(current.shell, epoch, seq)
    const freshHtml = applyLaunchContextToHtml(current.shell.html, {
      cache: 'live',
      serverTiming: timing,
      etag: current.shell.etag || '',
      assets: freshAssets,
      bootSig: freshBootSig,
      launchId: targetLaunchId
    })
    const body = insertShellCheckedMarker(freshHtml, verified)
    return new Response(body, {
      status: 200,
      headers: shellResponseHeaders({ etag: current.shell.etag, assets: freshAssets, bootSig: freshBootSig }, { cache: 'live', serverTiming: timing })
    })
  }
  if (current && current.status === 'unchanged') {
    if (!cachedEtag || current.etag !== cachedEtag || !hasValidStructure) return retryBody()
    const timing = current.serverTiming || ''
    const cachedHtml = applyLaunchContextToHtml(cachedInfo.html, {
      cache: 'cached',
      serverTiming: timing,
      etag: current.etag || cachedEtag || '',
      assets: cachedResourceSig,
      bootSig: cachedBootSig,
      clearPathMeta: !timing,
      launchId: targetLaunchId
    })
    const body = insertShellCheckedMarker(cachedHtml, verified)
    return new Response(body, {
      headers: shellResponseHeaders({ etag: cachedEtag, assets: cachedResourceSig, bootSig: cachedBootSig }, { cache: 'cached', serverTiming: timing })
    })
  }
  if (authRecoveringSeen) return retryBody()
  if (!hasValidStructure) return retryBody()
  const fallbackHtml = applyLaunchContextToHtml(cachedInfo.html, {
    cache: 'cached',
    serverTiming: cachedTiming,
    etag: cachedEtag || '',
    assets: cachedResourceSig,
    bootSig: cachedBootSig,
    launchId: targetLaunchId
  })
  return new Response(fallbackHtml, {
    headers: shellResponseHeaders({ etag: cachedEtag, assets: cachedResourceSig, bootSig: cachedBootSig }, { cache: 'cached', serverTiming: cachedTiming })
  })
}
async function handleAppShellNavigation(req, url, event) {
  const epoch = pairingEpoch
  const launchId = beginLaunchCycle(event)
  const docSeq = ++launchDocSeq
  const retryNavigation = Boolean(url.searchParams && url.searchParams.has('__dsh_pwa_retry'))
  if (!retryNavigation) {
    try {
      const cache = await caches.open(NAV_CACHE)
      if (epoch !== pairingEpoch) return staleAuthResponse()
      const cached = await cache.match(APP_SHELL_KEY)
      if (epoch !== pairingEpoch) return staleAuthResponse()
      if (cached) {
        const hasHandoffToken = url.pathname === '/lan-gate/pwa-handoff' && url.searchParams && url.searchParams.has('t')
        return await serveCachedLaunch(cached, hasHandoffToken ? req : null, event, docSeq, launchId, url)
      }
    } catch (e) {}
  }
  if (url.pathname === '/lan-gate/pwa-handoff') {
    const handoffRes = await networkFirstNavigation(req)
    if (retryNavigation && handoffRes && (handoffRes.status === 401 || handoffRes.status === 403)) {
      if (epoch === pairingEpoch) await notifyAuthLost()
    }
    return handoffRes
  }
  const res = await networkFirstNavigation(req)
  if (retryNavigation && res && (res.status === 401 || res.status === 403)) {
    if (epoch === pairingEpoch) await notifyAuthLost()
    return res
  }
  if (epoch !== pairingEpoch) return staleAuthResponse()
  let finalRes = res
  if (res && res.ok && isHtmlResponse(res) && typeof res.clone === 'function') {
    const p = storeAppShellIfValid(res.clone(), docSeq, launchId)
    if (event && typeof event.waitUntil === 'function') event.waitUntil(p)
    else p.catch(() => {})
    finalRes = await stampLaunchIdIntoResponse(res, launchId)
    if (epoch !== pairingEpoch) return staleAuthResponse()
  }
  return finalRes
}

async function networkFirstNavigation(req) {
  const epoch = pairingEpoch
  try {
    const res = await fetch(req)
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (res && res.status >= 502 && res.status <= 504) {
      const meta = await readHostedMeta()
      if (epoch !== pairingEpoch) return staleAuthResponse()
      if (meta) return await buildOfflineFallbackResponse(meta)
    }
    return res
  } catch (err) {
    if (epoch !== pairingEpoch) return staleAuthResponse()
    const res = await buildOfflineFallbackResponse()
    if (epoch !== pairingEpoch) return staleAuthResponse()
    return res
  }
}

let cachedVapidKey = ''
let vapidGeneration = 0
let vapidCacheQueue = Promise.resolve()
let vapidClearedByAuthLost = false
let activeVapidPageIds = new Set()
let revokedVapidPageIds = new Set()
let lastRevokedVapidKey = ''
let authLostCleanupInFlight = false
let vapidPersistedKey = ''

function vapidPageKeys(msg, event) {
  const keys = []
  if (msg && typeof msg.pageId === 'string' && msg.pageId.trim()) keys.push('page:' + msg.pageId.trim())
  const source = event && event.source
  if (source && typeof source.id === 'string' && source.id) keys.push('source:' + source.id)
  return keys
}

function isRevokedVapidPage(keys) {
  for (const key of keys) {
    if (revokedVapidPageIds.has(key)) return true
  }
  return false
}

function persistVapidKey(rawVapid, gen, ep) {
  return serializeVapidCacheOp(async () => {
    if (vapidGeneration !== gen || pairingEpoch !== ep) return
    if (vapidPersistedKey === rawVapid) return
    const cache = await caches.open(META_CACHE)
    if (vapidGeneration !== gen || pairingEpoch !== ep) return
    try {
      await cache.put(VAPID_KEY, new Response(JSON.stringify({ vapid: rawVapid }), {
        headers: { 'Content-Type': 'application/json' }
      }))
      vapidPersistedKey = rawVapid
    } catch (e) {
      vapidPersistedKey = ''
      try { await cache.delete(VAPID_KEY) } catch (_) {}
    }
  })
}

function serializeVapidCacheOp(fn) {
  const run = vapidCacheQueue.then(fn, fn).catch(() => {})
  vapidCacheQueue = run.then(() => {}, () => {})
  return run
}

function decodeBase64Url(input) {
  if (typeof input !== 'string') return null
  const normalized = input.trim().replace(/-/g, '+').replace(/_/g, '/')
  if (!normalized || /[^A-Za-z0-9+/=]/.test(normalized)) return null
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  if (typeof atob === 'function') {
    try {
      const raw = atob(padded)
      const out = new Uint8Array(raw.length)
      for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i)
      return out
    } catch (e) {
      return null
    }
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const bytes = []
  for (let i = 0; i < padded.length; i += 4) {
    const c0 = alphabet.indexOf(padded[i])
    const c1 = alphabet.indexOf(padded[i + 1])
    const c2 = padded[i + 2] === '=' ? -1 : alphabet.indexOf(padded[i + 2])
    const c3 = padded[i + 3] === '=' ? -1 : alphabet.indexOf(padded[i + 3])
    if (c0 < 0 || c1 < 0 || (padded[i + 2] !== '=' && c2 < 0) || (padded[i + 3] !== '=' && c3 < 0)) return null
    bytes.push((c0 << 2) | (c1 >> 4))
    if (c2 >= 0) bytes.push(((c1 & 15) << 4) | (c2 >> 2))
    if (c3 >= 0) bytes.push(((c2 & 3) << 6) | c3)
  }
  return new Uint8Array(bytes)
}

async function resolvePushApplicationServerKey(event) {
  const gen = vapidGeneration
  const ep = pairingEpoch
  let vapid = cachedVapidKey
  if (!vapid) {
    try {
      const loaded = await serializeVapidCacheOp(async () => {
        if (vapidGeneration !== gen || pairingEpoch !== ep) return null
        const cache = await caches.open(META_CACHE)
        if (vapidGeneration !== gen || pairingEpoch !== ep) return null
        const res = await cache.match(VAPID_KEY)
        if (vapidGeneration !== gen || pairingEpoch !== ep) return null
        if (res && typeof res.json === 'function') {
          const parsed = await res.json()
          if (vapidGeneration !== gen || pairingEpoch !== ep) return null
          if (parsed && typeof parsed.vapid === 'string' && parsed.vapid.trim()) {
            return parsed.vapid.trim()
          }
        }
        return null
      })
      if (vapidGeneration !== gen || pairingEpoch !== ep) return null
      if (loaded) {
        vapid = loaded
        cachedVapidKey = vapid
      }
    } catch (e) {}
  }
  if (vapidGeneration !== gen || pairingEpoch !== ep) return null
  if (vapid) {
    const decoded = decodeBase64Url(vapid)
    if (decoded && decoded.length > 0) return decoded
  }
  if (vapidClearedByAuthLost) return null
  const oldKey = event && event.oldSubscription && event.oldSubscription.options
    ? event.oldSubscription.options.applicationServerKey
    : null
  return oldKey || null
}

function sanitizeNotificationUrl(raw) {
  if (typeof raw !== 'string') return '/'
  const trimmed = raw.trim()
  if (!trimmed || trimmed.charAt(0) !== '/' || trimmed.charAt(1) === '/' || trimmed.indexOf('\\') >= 0 || /[\r\n\0]/.test(trimmed)) {
    return '/'
  }
  return trimmed
}

self.addEventListener('push', (event) => {
  let data = {}
  try { data = event.data ? event.data.json() : {} } catch (e) {}
  const title = data.title || T.pushTitle
  const rawData = (data.data && typeof data.data === 'object') ? data.data : {}
  const targetUrl = sanitizeNotificationUrl(rawData.url || data.url)
  const rawSessionId = typeof rawData.sessionId === 'string' && rawData.sessionId.trim()
    ? rawData.sessionId.trim()
    : (typeof data.sessionId === 'string' && data.sessionId.trim() ? data.sessionId.trim() : '')
  const notifData = { url: targetUrl }
  if (rawSessionId) notifData.sessionId = rawSessionId
  const options = {
    body: data.body || T.pushBody,
    icon: '/pwa/icons/icon-192.png',
    badge: '/pwa/icons/badge-96.png',
    tag: data.tag || 'dsh-agent-done',
    renotify: true,
    data: notifData
  }
  event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener('pushsubscriptionchange', (event) => {
  const work = (async () => {
    const gen = vapidGeneration
    const ep = pairingEpoch
    let sub = event && event.newSubscription ? event.newSubscription : null
    if (!sub && vapidClearedByAuthLost) return
    if (!sub && self.registration && self.registration.pushManager && typeof self.registration.pushManager.subscribe === 'function') {
      const key = await resolvePushApplicationServerKey(event)
      if (vapidGeneration !== gen || pairingEpoch !== ep) return
      if (!key) return
      sub = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key
      })
      if (vapidGeneration !== gen || pairingEpoch !== ep) return
    }
    if (vapidGeneration !== gen || pairingEpoch !== ep) return
    if (!sub) return
    const payload = typeof sub.toJSON === 'function' ? sub.toJSON() : sub
    if (!payload || !payload.endpoint) return
    const res = await fetch('/pwa/push/subscribe', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: payload })
    })
    if (vapidGeneration !== gen || pairingEpoch !== ep) return
    if (res && (await isExplicitDeviceRevocation(res) || res.status === 401 || res.status === 403)) {
      if (vapidGeneration !== gen || pairingEpoch !== ep) return
      const applied = await notifyAuthLost()
      if (applied === false) return
      try {
        if (typeof sub.unsubscribe === 'function') await sub.unsubscribe()
      } catch (e) {}
    }
  })().catch(() => {})
  if (event && typeof event.waitUntil === 'function') event.waitUntil(work)
})

function isAppShellWindowClient(client) {
  if (!client || typeof client.url !== 'string' || !client.url) return false
  try {
    const parsed = new URL(client.url)
    return parsed.origin === self.location.origin && parsed.pathname === '/'
  } catch (e) {
    return false
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const notifData = (event.notification && event.notification.data && typeof event.notification.data === 'object')
    ? event.notification.data
    : {}
  const target = sanitizeNotificationUrl(notifData.url)
  const sessionId = typeof notifData.sessionId === 'string' ? notifData.sessionId.trim() : ''
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (list) => {
      for (const client of list) {
        if (!isAppShellWindowClient(client) || typeof client.focus !== 'function') continue
        let focused
        try {
          focused = await client.focus()
        } catch (e) {
          continue
        }
        const receiver = focused && typeof focused.postMessage === 'function' ? focused : client
        if (receiver && typeof receiver.postMessage === 'function') {
          receiver.postMessage({
            type: 'dsh-pwa-notification-click',
            sessionId: sessionId || null,
            url: target
          })
        }
        return focused || client
      }
      if (self.clients && typeof self.clients.openWindow === 'function') {
        return self.clients.openWindow(target)
      }
      return undefined
    })
  )
})
