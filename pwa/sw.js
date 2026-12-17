'use strict'

const SHELL_CACHE = 'dsh-mobile-pwa-shell-v7'
const RUNTIME_CACHE = 'dsh-mobile-pwa-runtime-v4'
const META_CACHE = 'dsh-mobile-pwa-meta-v1'
const PLUGIN_CACHE = 'dsh-mobile-pwa-plugins-v1'
// v3 pages can start a second session list from inline code before validation.
const NAV_CACHE = 'dsh-mobile-pwa-nav-v5'
const META_KEY = '/__dsh_pwa_meta.json'
const APP_SHELL_KEY = '/__dsh_app_shell__'
const OFFLINE_PATH = '/pwa/offline.html'
const OFFLINE_TEMPLATE = ''
let pairingEpoch = 0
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
  const isPluginCombo = url.pathname === '/plugins/' && url.search.indexOf('??') === 0
  const indexEntry = /^\/assets\/index-[\w-]+\.js$/.test(url.pathname)
  if (isPluginCombo) return mode === '1'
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
      entries.set(row.id, { id: row.id, rev: row.rev, url: typeof row.url === 'string' ? row.url : '' })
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
    return { rev: typeof graph.rev === 'string' ? graph.rev : '', entries, batches, singles, signature: bootSignatureOf(graph) }
  } catch (e) { return null }
}
let activeBoot = null
let activeBootInvalidated = false
let activeBootInvalidatedEpoch = -1
let bootInvalidationSeq = 0
function invalidateActiveBoot() {
  activeBoot = null
  activeBootInvalidated = true
  activeBootInvalidatedEpoch = pairingEpoch
  bootInvalidationSeq += 1
}
function rememberValidBoot(boot) {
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
    entries.push({ id: row.id, rev: row.rev })
  }
  return entries.length ? entries : null
}
function pluginCacheUrl(id, rev) {
  return self.location.origin + '/plugins/??' + id + '/client.js&rev=' + rev
}
function isJsPayload(res) {
  return isJsMimeType(responseContentType(res))
}
function parsePartMeta(header) {
  if (typeof header !== 'string' || header === '') return null
  try {
    const meta = JSON.parse(header)
    if (!Array.isArray(meta) || meta.length === 0) return null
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
  for (let i = 0; i < meta.length; i += 1) {
    if (!isSafePluginId(meta[i].id) || !isHexRev(meta[i].rev)) return
  }
  let cache
  try { cache = await caches.open(PLUGIN_CACHE) } catch (e) { return }
  if (epoch !== pairingEpoch) return
  for (let i = 0; i < meta.length; i += 1) {
    if (epoch !== pairingEpoch) return
    try {
      await cache.put(pluginCacheUrl(meta[i].id, meta[i].rev), new Response(parts[i], {
        headers: { 'Content-Type': 'text/javascript; charset=utf-8' }
      }))
    } catch (e) {}
    if (epoch !== pairingEpoch) return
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
async function readPluginParts(cache, entries, epoch) {
  const parts = new Array(entries.length)
  const misses = []
  for (let i = 0; i < entries.length; i += 1) {
    if (epoch !== pairingEpoch) return { stale: true }
    const entry = entries[i]
    let hit = null
    const partUrl = pluginCacheUrl(entry.id, entry.rev)
    try { hit = await cache.match(partUrl) } catch (e) {}
    if (epoch !== pairingEpoch) return { stale: true }
    if (hit) {
      if (hit.ok && isCacheEntryEligible(requestUrlObject(partUrl), hit) && typeof hit.arrayBuffer === 'function') {
        try {
          const buf = await hit.arrayBuffer()
          if (epoch !== pairingEpoch) return { stale: true }
          parts[i] = new Uint8Array(buf)
          continue
        } catch (e) {}
      }
      try { await cache.delete(partUrl) } catch (e) {}
      if (epoch !== pairingEpoch) return { stale: true }
    }
    misses.push({ index: i, entry })
  }
  return { parts, misses }
}
async function fetchMissingDirect(misses, event, epoch) {
  const fetched = new Map()
  for (const miss of misses) {
    if (epoch !== pairingEpoch) return { stale: true }
    try {
      const url = pluginCacheUrl(miss.entry.id, miss.entry.rev)
      const request = typeof Request === 'function' ? new Request(url, { credentials: 'same-origin' }) : url
      const res = await fetch(request)
      if (epoch !== pairingEpoch) return { stale: true }
      if (res && await isExplicitDeviceRevocation(res)) {
        await notifyAuthLost()
        return { stale: true }
      }
      if (res && res.status === 409) return { mismatch: true }
      if (!res || !res.ok || !isJsPayload(res) || typeof res.arrayBuffer !== 'function') continue
      const buf = await res.arrayBuffer()
      if (epoch !== pairingEpoch) return { stale: true }
      const part = new Uint8Array(buf)
      const metaHeader = responseHeader(res, 'x-dsh-part-meta')
      const lengthsHeader = responseHeader(res, 'x-dsh-part-lengths')
      if (metaHeader || lengthsHeader) {
        const meta = parsePartMeta(metaHeader)
        const lengths = parsePartLengths(lengthsHeader)
        if (!meta || !lengths || meta.length !== 1 || lengths.length !== 1 ||
            !partsMetaMatches(meta, [miss.entry]) || lengths[0] !== part.length) {
          return { mismatch: true }
        }
      }
      fetched.set(miss.entry.id + '\u0000' + miss.entry.rev, part)
      if (responseIsCacheable(res)) {
        if (event && typeof event.waitUntil === 'function') {
          event.waitUntil(storePluginParts([miss.entry], [part], epoch))
        } else {
          await storePluginParts([miss.entry], [part], epoch)
          if (epoch !== pairingEpoch) return { stale: true }
        }
      }
    } catch (e) {
      if (epoch !== pairingEpoch) return { stale: true }
    }
  }
  return fetched.size === misses.length ? { map: fetched } : null
}
async function fetchMissingDelta(misses, event, epoch) {
  try {
    if (epoch !== pairingEpoch) return { stale: true }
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
    if (epoch !== pairingEpoch) return { stale: true }
    if (res && await isExplicitDeviceRevocation(res)) {
      await notifyAuthLost()
      return { stale: true }
    }
    if (res && res.status === 409) return { mismatch: true }
    if (!res || !res.ok || !isJsPayload(res) || typeof res.arrayBuffer !== 'function') return null
    const meta = parsePartMeta(responseHeader(res, 'x-dsh-part-meta'))
    const lengths = parsePartLengths(responseHeader(res, 'x-dsh-part-lengths'))
    if (!meta || !lengths || meta.length !== lengths.length || meta.length !== misses.length) return { mismatch: true }
    if (!partsMetaMatches(meta, misses.map((miss) => miss.entry))) return { mismatch: true }
    const buf = await res.arrayBuffer()
    if (epoch !== pairingEpoch) return { stale: true }
    const parts = splitPartsBuffer(buf, lengths)
    if (!parts) return { mismatch: true }
    const map = new Map()
    for (let i = 0; i < meta.length; i += 1) {
      map.set(meta[i].id + '\u0000' + meta[i].rev, parts[i])
    }
    for (const miss of misses) {
      if (!map.has(miss.entry.id + '\u0000' + miss.entry.rev)) return null
    }
    if (responseIsCacheable(res)) {
      if (event && typeof event.waitUntil === 'function') {
        event.waitUntil(storePluginParts(meta, parts, epoch))
      } else {
        await storePluginParts(meta, parts, epoch)
        if (epoch !== pairingEpoch) return { stale: true }
      }
    }
    return { map }
  } catch (e) { return epoch !== pairingEpoch ? { stale: true } : null }
}
async function triggerShellRecheck(event, epoch, conflictedBatchUrls) {
  if (epoch !== pairingEpoch) return
  try {
    const current = await revalidateAppShell(null, null)
    if (epoch !== pairingEpoch || !current) return
    if (current.unchanged) return
    await cacheAppShell(current, true, epoch, false, conflictedBatchUrls)
    const payload = { type: 'dsh-pwa-entry-changed' }
    if (event && event.source && typeof event.source.postMessage === 'function') event.source.postMessage(payload)
    else await broadcastToClients(payload)
  } catch (e) {}
}
function mismatchResponse() {
  return new Response('', { status: 409, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}
async function fetchComboWithParts(req, url, event, epoch, retry, expectedEntries) {
  if (epoch !== pairingEpoch) return staleAuthResponse()
  const init = {
    method: 'GET',
    credentials: 'same-origin',
    headers: { 'X-DSH-Want-Parts': '1' }
  }
  if (retry) init.cache = 'reload'
  const request = typeof Request === 'function' ? new Request(url.href, init) : url.href
  let res
  try { res = await fetch(request) } catch (e) {
    if (epoch !== pairingEpoch) return staleAuthResponse()
    throw e
  }
  if (epoch !== pairingEpoch) return staleAuthResponse()
  if (res && await isExplicitDeviceRevocation(res)) {
    await notifyAuthLost()
    return staleAuthResponse()
  }
  if (res && res.status === 409) {
    const conflicts = new Set([url.href])
    if (event && typeof event.waitUntil === 'function') event.waitUntil(triggerShellRecheck(event, epoch, conflicts))
    return res
  }
  if (res && res.ok && !isEndlessResponse(res) && immutablePayloadOk(url, res) && isJsPayload(res)) {
    const metaHeader = responseHeader(res, 'x-dsh-part-meta')
    const lengthsHeader = responseHeader(res, 'x-dsh-part-lengths')
    if (metaHeader || lengthsHeader) {
      const meta = parsePartMeta(metaHeader)
      const lengths = parsePartLengths(lengthsHeader)
      if (!meta || !lengths || meta.length !== lengths.length || !partsMetaMatches(meta, expectedEntries) || typeof res.arrayBuffer !== 'function') {
        if (event && typeof event.waitUntil === 'function') event.waitUntil(triggerShellRecheck(event, epoch, new Set([url.href])))
        return mismatchResponse()
      }
      const buf = await res.arrayBuffer()
      if (epoch !== pairingEpoch) return staleAuthResponse()
      const parts = splitPartsBuffer(buf, lengths)
      if (!parts) {
        if (event && typeof event.waitUntil === 'function') event.waitUntil(triggerShellRecheck(event, epoch, new Set([url.href])))
        return mismatchResponse()
      }
      const cacheable = responseIsCacheable(res)
      if (cacheable) {
        if (event && typeof event.waitUntil === 'function') event.waitUntil(storePluginParts(meta, parts, epoch))
        else await storePluginParts(meta, parts, epoch)
        if (epoch !== pairingEpoch) return staleAuthResponse()
      }
      const freshBytes = concatPluginParts(parts)
      if (cacheable) {
        try {
          const runtime = await caches.open(RUNTIME_CACHE)
          if (epoch !== pairingEpoch) return staleAuthResponse()
          await runtime.put(req, new Response(freshBytes, {
            headers: { 'Content-Type': 'text/javascript; charset=utf-8' }
          }))
        } catch (e) {}
      }
      if (epoch !== pairingEpoch) return staleAuthResponse()
      return new Response(freshBytes, {
        status: 200,
        headers: { 'Content-Type': 'text/javascript; charset=utf-8' }
      })
    }
    if (isCacheEntryEligible(url, res)) {
      try {
        const cache = await caches.open(RUNTIME_CACHE)
        if (epoch !== pairingEpoch) return staleAuthResponse()
        if (typeof res.clone === 'function') cache.put(url.href, res.clone()).catch(() => {})
      } catch (e) {}
    }
  }
  if (epoch !== pairingEpoch) return staleAuthResponse()
  return res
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
  const entries = boot ? resolveBootEntriesForCombo(boot, url) : null
  if (!entries) return handleUnknownCombo(req, url, event, epoch, retry)
  if (retry) return fetchComboWithParts(req, url, event, epoch, true, entries)
  const cache = await caches.open(PLUGIN_CACHE)
  if (epoch !== pairingEpoch) return staleAuthResponse()
  const hits = await readPluginParts(cache, entries, epoch)
  if (epoch !== pairingEpoch || hits.stale) return staleAuthResponse()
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
  const canPartial = entries.length <= 40 && misses.length * 100 <= entries.length * 40
  if (canPartial) {
    const fetched = misses.length <= 2
      ? await fetchMissingDirect(misses, event, epoch)
      : await fetchMissingDelta(misses, event, epoch)
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (fetched && fetched.stale) return staleAuthResponse()
    if (fetched && fetched.mismatch) {
      if (event && typeof event.waitUntil === 'function') event.waitUntil(triggerShellRecheck(event, epoch, new Set([url.href])))
      return mismatchResponse()
    }
    if (fetched && fetched.map) {
      const parts = hits.parts.slice()
      for (const miss of misses) {
        const key = miss.entry.id + '\u0000' + miss.entry.rev
        const part = fetched.map.get(key)
        if (!part) return fetchComboWithParts(req, url, event, epoch, retry, entries)
        parts[miss.index] = part
      }
      if (epoch !== pairingEpoch) return staleAuthResponse()
      return assembleComboResponse(parts)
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
  // TURN credentials are no-store/private and must never touch CacheStorage.
  if (url.pathname === '/pwa/direct/ice') return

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
    text.indexOf('id="root"') !== -1 &&
    text.indexOf('id="dsh-zen-boot"') !== -1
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

async function prewarmComboUrl(url, epoch, allowRecheck, conflictedBatchUrls) {
  const conflicts = conflictedBatchUrls || new Set()
  if (conflicts.has(url.href)) return true
  const boot = await getActiveBoot(epoch)
  if (epoch !== pairingEpoch) return true
  const entries = boot ? resolveBootEntriesForCombo(boot, url) : null
  if (!entries) return false
  const cache = await caches.open(PLUGIN_CACHE)
  if (epoch !== pairingEpoch) return true
  const hits = await readPluginParts(cache, entries, epoch)
  if (epoch !== pairingEpoch || hits.stale) return true
  if (hits.misses.length === 0) return true
  const misses = hits.misses
  const canPartial = entries.length <= 40 && misses.length * 100 <= entries.length * 40
  if (canPartial) {
    const fetched = misses.length <= 2
      ? await fetchMissingDirect(misses, null, epoch)
      : await fetchMissingDelta(misses, null, epoch)
    if (epoch !== pairingEpoch) return true
    if (fetched && fetched.stale) return true
    if (fetched && fetched.mismatch) {
      conflicts.add(url.href)
      if (allowRecheck !== false) await triggerShellRecheck(null, epoch, conflicts)
      return true
    }
    if (fetched && fetched.map) return true
    return true
  }
  let res
  try {
    const request = typeof Request === 'function'
      ? new Request(url.href, { method: 'GET', credentials: 'same-origin', headers: { 'X-DSH-Want-Parts': '1' } })
      : url.href
    res = await fetch(request)
  } catch (e) { return true }
  if (epoch !== pairingEpoch) return true
  if (res && await isExplicitDeviceRevocation(res)) {
    await notifyAuthLost()
    return true
  }
  if (res && res.status === 409) {
    conflicts.add(url.href)
    if (allowRecheck !== false) await triggerShellRecheck(null, epoch, conflicts)
    return true
  }
  if (res && res.ok && !isEndlessResponse(res) && immutablePayloadOk(url, res) && isJsPayload(res)) {
    const metaHeader = responseHeader(res, 'x-dsh-part-meta')
    const lengthsHeader = responseHeader(res, 'x-dsh-part-lengths')
    if (metaHeader || lengthsHeader) {
      const meta = parsePartMeta(metaHeader)
      const lengths = parsePartLengths(lengthsHeader)
      if (!meta || !lengths || meta.length !== lengths.length || !partsMetaMatches(meta, entries) || typeof res.arrayBuffer !== 'function') {
        conflicts.add(url.href)
        if (allowRecheck !== false) await triggerShellRecheck(null, epoch, conflicts)
        return true
      }
      if (responseIsCacheable(res)) {
        const buf = await res.arrayBuffer()
        if (epoch !== pairingEpoch) return true
        const parts = splitPartsBuffer(buf, lengths)
        if (!parts) {
          conflicts.add(url.href)
          if (allowRecheck !== false) await triggerShellRecheck(null, epoch, conflicts)
          return true
        }
        await storePluginParts(meta, parts, epoch)
      }
    } else if (isCacheEntryEligible(url, res)) {
      try {
        const rc = await caches.open(RUNTIME_CACHE)
        if (epoch !== pairingEpoch) return true
        if (typeof res.clone === 'function') await rc.put(url.href, res.clone())
      } catch (e) {}
    }
  }
  return true
}

async function prewarmImmutableUrls(urls, epoch, allowRecheck, conflictedBatchUrls) {
  const conflicts = conflictedBatchUrls || new Set()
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
        if (isPluginComboUrl(p)) {
          await prewarmComboUrl(p, epoch, allowRecheck, conflicts)
          if (epoch !== pairingEpoch) return
          continue
        }
        const swrPath = PWA_SWR_PATHS.has(p.pathname)
        const c = await caches.open(swrPath ? SHELL_CACHE : RUNTIME_CACHE)
        if (epoch !== pairingEpoch) return
        const hit = await c.match(targetUrl)
        if (epoch !== pairingEpoch) return
        if (hit) {
          const hitOk = hit.ok && isCacheEntryEligible(p, hit) && (swrPath ? swrPayloadOk(p, hit) : immutablePayloadOk(p, hit))
          if (hitOk) continue
          try { await c.delete(targetUrl) } catch (e) {}
          if (epoch !== pairingEpoch) return
        }
        const res = await fetch(typeof Request === 'function' ? new Request(targetUrl, { credentials: 'same-origin' }) : { url: targetUrl, method: 'GET' })
        if (epoch !== pairingEpoch) return
        if (res && await isExplicitDeviceRevocation(res)) {
          await notifyAuthLost()
          return
        }
        const ok = swrPath ? swrPayloadOk(p, res) : immutablePayloadOk(p, res)
        if (res && res.ok && !isEndlessResponse(res) && ok && isCacheEntryEligible(p, res)) {
          if (epoch !== pairingEpoch) return
          await c.put(targetUrl, typeof res.clone === 'function' ? res.clone() : res)
        }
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

// A navigation and a warm-up write exactly the same sanitized document.
// A write failure cannot undo a successful version check.
async function cacheAppShell(shell, notify, epoch, allowRecheck, conflictedBatchUrls) {
  if (epoch !== pairingEpoch) return
  if (shell && shell.boot) rememberValidBoot(shell.boot)
  else if (shell && shell.html && String(shell.html).indexOf('id="root"') !== -1) invalidateActiveBoot()
  let changed = false
  try {
    const cache = await caches.open(NAV_CACHE)
    if (epoch !== pairingEpoch) return
    if (notify) {
      const previous = await cache.match(APP_SHELL_KEY)
      if (epoch !== pairingEpoch) return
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
    if (epoch !== pairingEpoch) return
  } catch (e) { /* CacheStorage can be full or disabled. */ }
  if (epoch !== pairingEpoch) return
  if (changed) await broadcastToClients({ type: 'dsh-pwa-shell-updated' })
  if (epoch !== pairingEpoch) return
  await prewarmImmutableUrls(shell.urls, epoch, allowRecheck, conflictedBatchUrls)
}

async function storeAppShellIfValid(res) {
  const epoch = pairingEpoch
  try {
    const text = await res.text()
    if (epoch !== pairingEpoch) return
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
  activeBoot = null
  activeBootInvalidated = false
  activeBootInvalidatedEpoch = -1
  bootInvalidationSeq += 1
  await Promise.allSettled([caches.delete(NAV_CACHE), caches.delete(RUNTIME_CACHE), caches.delete(PLUGIN_CACHE), caches.delete(SHELL_CACHE)])
  await broadcastToClients({ type: 'dsh-pwa-auth-lost' })
}

let activeRevalidation = null
let unreachable = false

async function loadCachedLaunchContext(epoch) {
  try {
    const cache = await caches.open(NAV_CACHE)
    if (epoch !== pairingEpoch) return null
    const cached = await cache.match(APP_SHELL_KEY)
    if (epoch !== pairingEpoch) return null
    if (!cached) return { etag: null, urls: [], bootSig: '' }
    const etag = cached.headers && typeof cached.headers.get === 'function' ? cached.headers.get('etag') : null
    const text = await cached.text()
    if (epoch !== pairingEpoch) return null
    const info = describeAppShell(text, etag)
    return { etag: etag || null, urls: info.urls, bootSig: info.bootSig }
  } catch (e) { return { etag: null, urls: [], bootSig: '' } }
}

async function revalidateAppShell(handoff, cachedEtag) {
  const epoch = pairingEpoch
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
      try {
        await fetch(handoff)
        if (epoch !== pairingEpoch) return null
        res = await fetch(rootReq)
      } catch (e) { /* The original 401 remains authoritative. */ }
    }
    if (epoch !== pairingEpoch) return null
    if (!res) return null
    if (res.status === 401 || res.status === 403) {
      await notifyAuthLost()
      return null
    }
    if (res.status >= 500 && res.status <= 599) {
      const reason = await detectHostedOfflineReason()
      if (epoch !== pairingEpoch) return null
      unreachable = true
      await broadcastToClients({ type: 'dsh-pwa-revalidation-status', status: 'unreachable', reason })
      return null
    }
    if (res.status === 304) {
      if (!cachedEtag) return null
      const responseEtag = res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null
      if (responseEtag && !weakEtagEquals(responseEtag, cachedEtag)) return null
      return { unchanged: true, etag: cachedEtag }
    }
    if (!res.ok || !isHtmlResponse(res) || typeof res.text !== 'function') return null
    const text = await res.text()
    if (epoch !== pairingEpoch) return null
    if (isSpaShellHtml(res, text)) {
      const etag = res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null
      return describeAppShell(text, etag)
    }
    if (text.indexOf('data-dsh-tap-through') === -1) await notifyAuthLost()
    return null
  } catch (e) {
    if (epoch !== pairingEpoch) return null
    const reason = await detectHostedOfflineReason()
    if (epoch !== pairingEpoch) return null
    unreachable = true
    await broadcastToClients({ type: 'dsh-pwa-revalidation-status', status: 'unreachable', reason })
  }
}

function notifyEntryMismatch(event, current) {
  if (!event || !event.data || !current) return
  const data = event.data
  const urls = Array.isArray(current.urls) ? current.urls : []
  let mismatch = false
  if (data.entry) {
    const hasIndex = urls.some((u) => /\/assets\/index-[\w-]+\.js$/.test(String(u)))
    if (hasIndex && urls.indexOf(data.entry) === -1) mismatch = true
  }
  if (data.bootSig && data.bootSig !== String(current.bootSig || '')) mismatch = true
  if (!mismatch) return
  const payload = { type: 'dsh-pwa-entry-changed' }
  if (event.source && typeof event.source.postMessage === 'function') event.source.postMessage(payload)
  else broadcastToClients(payload)
}

// Share only the live version check. The event keeps background work alive
// but a blocked cache or speculative fetch must not consume the launch deadline.
function refreshAppShell(event, handoff, launchContext) {
  const epoch = pairingEpoch
  const contextPromise = launchContext
    ? Promise.resolve({
        etag: launchContext.etag || null,
        urls: Array.isArray(launchContext.urls) ? launchContext.urls : [],
        bootSig: launchContext.bootSig || ''
      })
    : loadCachedLaunchContext(epoch)
  let created = false
  const rawChecked = contextPromise.then((ctx) => {
    if (epoch !== pairingEpoch) return { current: null, ctx: ctx }
    const etag = ctx && ctx.etag ? ctx.etag : null
    let shared = activeRevalidation
    if (shared && (shared.etag !== etag || shared.epoch !== epoch)) shared = null
    if (!shared) {
      const promise = revalidateAppShell(handoff, etag).catch(() => null).finally(() => {
        if (activeRevalidation && activeRevalidation.promise === promise) activeRevalidation = null
      })
      activeRevalidation = { etag: etag, epoch: epoch, promise: promise }
      shared = activeRevalidation
      created = true
    }
    return shared.promise.then((current) => ({ current: current, ctx: ctx }))
  })
  const checked = rawChecked.then(({ current, ctx }) => {
    if (!current) return current
    if (epoch !== pairingEpoch) return null
    if (current.unchanged) {
      if (!ctx || !ctx.etag || current.etag !== ctx.etag) return null
      return Object.assign({}, current, { urls: ctx.urls, bootSig: ctx.bootSig })
    }
    return current
  })
  const background = checked.then(async (current) => {
    if (!current) return
    if (epoch !== pairingEpoch) return
    notifyEntryMismatch(event, current)
    if (current.unchanged) {
      if (created && unreachable) {
        unreachable = false
        await broadcastToClients({ type: 'dsh-pwa-revalidation-status', status: 'reachable' })
      }
      return
    }
    if (!created) return
    if (unreachable) {
      unreachable = false
      await broadcastToClients({ type: 'dsh-pwa-revalidation-status', status: 'reachable' })
      if (epoch !== pairingEpoch) return
    }
    await cacheAppShell(current, true, epoch)
  })
  if (typeof event.waitUntil === 'function') event.waitUntil(background)
  return checked
}

// Hold every executable script (UUID polyfill, pwaBoot/INJECT_JS, boot graph,
// preloads, bootstrap, entry, boot shell) until the live version check passes.
// The first streamed chunk is a script-free static splash.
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

function insertShellCheckedMarker(scripts, marker) {
  let insertAt = -1
  eachHtmlTag(scripts, (tagName, attrs, tag) => {
    if (insertAt !== -1 || tagName !== 'script' || tag.closeEnd < 0) return
    const element = scripts.slice(tag.start, tag.closeEnd)
    const definesPwa = element.indexOf('window.__DSH_PWA__=') !== -1 || element.indexOf('window.__DSH_PWA__ =') !== -1
    if (definesPwa && element.indexOf('shellChecked') === -1) {
      insertAt = tag.closeEnd
    }
  })
  if (insertAt >= 0) return scripts.slice(0, insertAt) + marker + scripts.slice(insertAt)
  return scripts + marker
}

async function serveCachedLaunch(cached, handoff, event) {
  const epoch = pairingEpoch
  const retry = '<script>location.replace("/?__dsh_pwa_retry=1")</script>'
  const cachedEtag = cached && cached.headers && typeof cached.headers.get === 'function' ? cached.headers.get('etag') : null
  let html
  try { html = await cached.text() } catch (e) { return staleAuthResponse() }
  if (epoch !== pairingEpoch) return new Response(retry, { headers: cached.headers })
  const cachedInfo = describeAppShell(html, cachedEtag)
  rememberActiveBoot(html, false)
  const parts = cachedInfo.parts
  const cachedStyles = cachedInfo.styles
  const checked = refreshAppShell(event, handoff, { etag: cachedEtag, urls: cachedInfo.urls, bootSig: cachedInfo.bootSig })
  // Streaming changes only when the splash paints. Both paths use the same
  // launch decision, including on a timeout while the HMR socket is live.
  async function finish() {
    let timer
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), 8000) })
    const current = await Promise.race([checked, timeout]).finally(() => clearTimeout(timer))
    if (epoch !== pairingEpoch) return retry + (parts ? parts.suffix : '')
    if (current === null) return retry + (parts ? parts.suffix : '')
    if (!current) return parts ? parts.scripts + parts.suffix : retry
    if (!parts) {
      if (current.unchanged) return retry
      return current && current.html ? current.html : html
    }
    const verified = '<script>if(window.__DSH_PWA__)window.__DSH_PWA__.shellChecked=true</script>'
    if (current.unchanged) {
      if (!cachedEtag || current.etag !== cachedEtag) return retry + parts.suffix
      return insertShellCheckedMarker(parts.scripts, verified) + parts.suffix
    }
    if (current.boot) rememberValidBoot(current.boot)
    else if (current.html) rememberActiveBoot(current.html, true)
    // Unchanged stylesheets keep the first-frame CSS valid, so the fresh boot
    // manifest and script tail can replace the cached ones in the same stream.
    if (current.styles !== cachedStyles) return retry + parts.suffix
    const freshParts = current.parts || splitLaunchHtml(current.html)
    if (!freshParts) return retry + parts.suffix
    return insertShellCheckedMarker(freshParts.scripts, verified) + parts.suffix
  }
  if (!parts || typeof ReadableStream !== 'function' || typeof TextEncoder !== 'function') {
    const tail = await finish()
    const safeTail = epoch === pairingEpoch ? tail : retry + (parts ? parts.suffix : '')
    return new Response((parts ? parts.splash : '') + safeTail, { headers: cached.headers })
  }
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode(parts.splash))
      const tail = await finish()
      if (controller.desiredSize === null) return
      const safeTail = epoch === pairingEpoch ? tail : retry + (parts ? parts.suffix : '')
      controller.enqueue(encoder.encode(safeTail))
      controller.close()
    },
  })
  return new Response(stream, { headers: cached.headers })
}
async function handleAppShellNavigation(req, url, event) {
  const epoch = pairingEpoch
  try {
    const cache = await caches.open(NAV_CACHE)
    if (epoch !== pairingEpoch) return staleAuthResponse()
    const cached = await cache.match(APP_SHELL_KEY)
    if (epoch !== pairingEpoch) return staleAuthResponse()
    if (cached) {
      const hasHandoffToken = url.pathname === '/lan-gate/pwa-handoff' && url.searchParams && url.searchParams.has('t')
      return await serveCachedLaunch(cached, hasHandoffToken ? req : null, event)
    }
  } catch (e) {}
  if (url.pathname === '/lan-gate/pwa-handoff') {
    return networkFirstNavigation(req)
  }
  const res = await networkFirstNavigation(req)
  if (epoch !== pairingEpoch) return staleAuthResponse()
  if (res && res.ok && isHtmlResponse(res) && typeof res.clone === 'function') {
    const p = storeAppShellIfValid(res.clone())
    if (event && typeof event.waitUntil === 'function') event.waitUntil(p)
  }
  return res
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
