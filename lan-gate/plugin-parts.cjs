'use strict'

const crypto = require('node:crypto')
const zlib = require('node:zlib')

const PLUGIN_PART_CACHE_MAX_ENTRIES = 384
const PLUGIN_PART_CACHE_MAX_BYTES = 48 * 1024 * 1024
const PLUGIN_CONTENT_HASH_CACHE_MAX = 1024
const MAX_PLUGIN_BATCH_ENTRIES = 256
const MAX_PLUGIN_PART_BYTES = 8 * 1024 * 1024
const MAX_PLUGIN_AGGREGATE_BYTES = 24 * 1024 * 1024
const PLUGIN_PART_CONCURRENCY = 16
const MAX_PLUGIN_PART_HEADERS_BYTES = 12288
const PLUGIN_COMBO_CACHE_MAX_ENTRIES = 16
const PLUGIN_COMBO_CACHE_MAX_BYTES = 48 * 1024 * 1024
const PLUGIN_HASH_COMMIT_BUFFER_MAX_ENTRIES = 32
const PLUGIN_HASH_COMMIT_BUFFER_MAX_BYTES = 16 * 1024 * 1024
const PLUGIN_CHUNK_PATH_RE = /^\/plugins\/(@[^/]+\/[^/]+|[^@/][^/]*)\/(client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js)$/
const PLUGIN_QUERY_REV_RE = /[?&]rev=([0-9a-f]{8,})(?:&|$)/i

function isSafePluginId(id) {
  if (typeof id !== 'string' || id.length < 1 || id.length > 200) return false
  if (!/^[A-Za-z0-9@][A-Za-z0-9@._\/-]*$/.test(id)) return false
  return id.indexOf('..') === -1 && id.indexOf('//') === -1 && id.charAt(id.length - 1) !== '/'
}

function isSafePluginRev(rev) {
  return typeof rev === 'string' && /^[0-9a-f]{8,}$/i.test(rev)
}

function dedupePluginEntries(entries) {
  var out = []
  var seen = {}
  for (var i = 0; i < entries.length; i++) {
    var entry = entries[i]
    if (!entry || !isSafePluginId(entry.id) || !isSafePluginRev(entry.rev)) continue
    var key = entry.id + '\u0000' + entry.rev
    if (seen[key]) continue
    seen[key] = true
    out.push({ id: entry.id, rev: entry.rev })
  }
  return out
}

function normalizeRouteKey(rawUrl) {
  try {
    var parsed = new URL(String(rawUrl || ''), 'http://gateway.invalid/')
    return parsed.pathname + parsed.search
  } catch (e) { return '' }
}

function parseBootManifestFromGraph(graph) {
  if (!graph) return null
  var entries = new Map()
  for (var i = 0; i < graph.entries.length; i++) {
    var row = graph.entries[i]
    if (!row || typeof row.id !== 'string' || typeof row.rev !== 'string') continue
    if (!isSafePluginId(row.id) || !isSafePluginRev(row.rev)) continue
    entries.set(row.id, { id: row.id, rev: row.rev, url: typeof row.url === 'string' ? row.url : '' })
  }
  if (!entries.size) return null
  var batches = new Map()
  for (var j = 0; j < graph.batches.length; j++) {
    var batch = graph.batches[j]
    if (!batch || typeof batch.url !== 'string' || typeof batch.rev !== 'string' || !Array.isArray(batch.entries)) continue
    if (!isSafePluginRev(batch.rev)) continue
    var ids = []
    var valid = true
    for (var k = 0; k < batch.entries.length; k++) {
      var id = batch.entries[k]
      if (typeof id !== 'string' || !entries.has(id)) { valid = false; break }
      if (ids.indexOf(id) === -1) ids.push(id)
    }
    if (!valid || !ids.length) continue
    var constructedKey = normalizeRouteKey('/plugins/??' + ids.map(function (item) { return item + '/client.js' }).join(',') + '&rev=' + batch.rev)
    if (!constructedKey || constructedKey !== normalizeRouteKey(batch.url)) continue
    batches.set(constructedKey, { rev: batch.rev, entries: ids })
  }
  var singles = new Map()
  entries.forEach(function (entry) {
    var constructedKey = normalizeRouteKey('/plugins/??' + entry.id + '/client.js&rev=' + entry.rev)
    if (!constructedKey) return
    if (entry.url && normalizeRouteKey(entry.url) !== constructedKey) return
    singles.set(constructedKey, [entry.id])
  })
  return { rev: typeof graph.rev === 'string' ? graph.rev : '', entries: entries, batches: batches, singles: singles }
}

function pluginPartCacheKey(id, rev) {
  return id + '\u0000' + rev
}

function buildComboCacheKey(manifestRev, entries) {
  var parts = new Array(entries.length)
  for (var i = 0; i < entries.length; i++) {
    parts[i] = entries[i].id + '@' + entries[i].rev
  }
  return String(manifestRev || '') + '\u0001' + parts.join('\u0000')
}

function manifestSignature(manifest) {
  if (!manifest) return ''
  var pairs = []
  manifest.entries.forEach(function (entry) {
    pairs.push(entry.id + '@' + entry.rev)
  })
  return String(manifest.rev || '') + '|' + pairs.join(',')
}

function sliceWithoutTrailingSourceMap(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return Buffer.alloc(0)
  var tailStart = Math.max(0, buf.length - 1024)
  var tail = buf.subarray(tailStart).toString('utf8')
  var m = /(?:\r?\n)?\/\/#\s*sourceMappingURL=[^\r\n]*\r?\n?$/.exec(tail)
  if (!m) return buf
  var stripBytes = Buffer.byteLength(m[0], 'utf8')
  return buf.subarray(0, Math.max(0, buf.length - stripBytes))
}

function computePluginContentHash(id, buf) {
  return crypto.createHash('sha256')
    .update('zr-plugin-v1\0')
    .update(String(id || ''))
    .update('\0')
    .update(sliceWithoutTrailingSourceMap(buf))
    .digest('hex')
    .slice(0, 16)
}

function mediaTypeOf(ct) {
  return String(ct || '').split(';')[0].trim().toLowerCase()
}

function isJsContentType(ct) {
  var m = mediaTypeOf(ct)
  return m === 'text/javascript' || m === 'application/javascript' || m === 'application/x-javascript'
}

function isCssContentType(ct) {
  return mediaTypeOf(ct) === 'text/css'
}

function isImmutableAssetMimeOk(pathname, ct) {
  var p = String(pathname || '')
  var m = mediaTypeOf(ct)
  if (/\.(?:m?js)$/i.test(p)) return isJsContentType(ct)
  if (/\.css$/i.test(p)) return isCssContentType(ct)
  if (/\.(?:woff2?|ttf|otf|eot)$/i.test(p)) return m.indexOf('font/') === 0 || m === 'application/octet-stream'
  if (/\.(?:svg|png|jpe?g|gif|webp|avif|ico)$/i.test(p)) return m.indexOf('image/') === 0 || m === 'application/octet-stream'
  return false
}

function pluginPartError(code) {
  var err = new Error(code)
  err.code = code
  return err
}

/**
 * Bounded sliding concurrency pool.
 * Dispatches up to `concurrency` tasks immediately; as soon as any task settles,
 * immediately schedules the next queued item unless `shouldStop()` returns true.
 */
function runSlidingPool(items, concurrency, runItem, opts) {
  var options = opts || {}
  var shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : function () { return false }
  var onItemSettled = typeof options.onItemSettled === 'function' ? options.onItemSettled : null
  var onComplete = typeof options.onComplete === 'function' ? options.onComplete : function () {}

  var total = items.length
  if (total === 0) {
    onComplete()
    return
  }
  var limit = Math.max(1, Math.min(concurrency || PLUGIN_PART_CONCURRENCY, total))
  var cursor = 0
  var active = 0
  var done = false

  function finish() {
    if (done) return
    done = true
    try { onComplete() } catch (e) {}
  }

  function pump() {
    if (done) return
    if (shouldStop()) {
      if (active === 0) finish()
      return
    }
    while (active < limit && cursor < total && !done && !shouldStop()) {
      var itemIndex = cursor++
      var item = items[itemIndex]
      active += 1
      Promise.resolve().then(function (capturedItem, capturedIdx) {
        return runItem(capturedItem, capturedIdx)
      }.bind(null, item, itemIndex)).then(
        function (capturedItem, capturedIdx, value) {
          active -= 1
          try {
            if (!done && onItemSettled) onItemSettled(capturedItem, capturedIdx, value, null)
          } catch (e) {}
          if (done) return
          if (shouldStop()) {
            finish()
            return
          }
          if (cursor < total) pump()
          else if (active === 0) finish()
        }.bind(null, item, itemIndex),
        function (capturedItem, capturedIdx, err) {
          active -= 1
          try {
            if (!done && onItemSettled) onItemSettled(capturedItem, capturedIdx, null, err || new Error('worker-failed'))
          } catch (e) {}
          if (done) return
          if (shouldStop()) {
            finish()
            return
          }
          if (cursor < total) pump()
          else if (active === 0) finish()
        }.bind(null, item, itemIndex)
      ).catch(function () {})
    }
    if (active === 0 && (cursor >= total || shouldStop())) {
      finish()
    }
  }

  pump()
}

function createPluginParts(ctx) {
  var partCacheMaxEntries = ctx.partCacheMaxEntries || PLUGIN_PART_CACHE_MAX_ENTRIES
  var partCacheMaxBytes = ctx.partCacheMaxBytes || PLUGIN_PART_CACHE_MAX_BYTES
  var contentHashCacheMax = ctx.contentHashCacheMax || PLUGIN_CONTENT_HASH_CACHE_MAX
  var maxBatchEntries = ctx.maxBatchEntries || MAX_PLUGIN_BATCH_ENTRIES
  var maxPartBytes = ctx.maxPartBytes || MAX_PLUGIN_PART_BYTES
  var maxAggregateBytes = ctx.maxAggregateBytes || MAX_PLUGIN_AGGREGATE_BYTES
  var partConcurrency = ctx.partConcurrency || PLUGIN_PART_CONCURRENCY
  var comboCacheMaxEntries = ctx.comboCacheMaxEntries || PLUGIN_COMBO_CACHE_MAX_ENTRIES
  var comboCacheMaxBytes = ctx.comboCacheMaxBytes || PLUGIN_COMBO_CACHE_MAX_BYTES
  var hashCommitBufferMaxEntries = typeof ctx.hashCommitBufferMaxEntries === 'number' && ctx.hashCommitBufferMaxEntries >= 0
    ? ctx.hashCommitBufferMaxEntries
    : Math.min(partCacheMaxEntries, Math.max(partConcurrency * 2, PLUGIN_HASH_COMMIT_BUFFER_MAX_ENTRIES))
  var hashCommitBufferMaxBytes = typeof ctx.hashCommitBufferMaxBytes === 'number' && ctx.hashCommitBufferMaxBytes >= 0
    ? ctx.hashCommitBufferMaxBytes
    : Math.min(partCacheMaxBytes, PLUGIN_HASH_COMMIT_BUFFER_MAX_BYTES)
  var gzipFn = typeof ctx.gzipFn === 'function' ? ctx.gzipFn : function (buf, opts, cb) { zlib.gzip(buf, opts, cb) }

  var bootManifest = null
  var bootManifestSig = ''
  var bootManifestGeneration = 0
  var pluginPartCache = new Map()
  var pluginContentHashCache = new Map()
  var pluginPartCacheBytes = 0
  var pendingHashCommitBytes = 0
  var pendingHashCommitEntries = 0

  // Bounded LRU pre-compressed response cache for combo & delta bundles.
  // Entries NEVER store Set-Cookie or device-specific headers.
  var pluginComboCache = new Map()
  var pluginComboCacheBytes = 0
  var pluginComboGzipInflight = new Map()

  function clearPluginComboCache() {
    pluginComboCache.clear()
    pluginComboCacheBytes = 0
  }

  function getBootManifest() {
    return bootManifest
  }

  function setBootManifest(next) {
    var normalized = next || null
    var nextSig = manifestSignature(normalized)
    bootManifest = normalized
    if (nextSig !== bootManifestSig) {
      bootManifestSig = nextSig
      bootManifestGeneration += 1
      clearPluginComboCache()
      pluginContentHashCache.clear()
    }
  }

  function parseBootManifestFromHtml(html) {
    return parseBootManifestFromGraph(ctx.extractBootGraphFromHtml(html))
  }

  function rememberBootManifestFromHtml(html) {
    var parsed = parseBootManifestFromHtml(html)
    if (parsed) setBootManifest(parsed)
    else if (ctx.spaRootRe.test(String(html || ''))) setBootManifest(null)
    return parsed
  }

  function resolveComboEntriesForRequest(reqUrl) {
    if (!bootManifest) return null
    var key = normalizeRouteKey(reqUrl)
    if (!key || key.indexOf('/plugins/') !== 0) return null
    var batch = bootManifest.batches.get(key)
    var ids = batch ? batch.entries : (bootManifest.singles.get(key) || null)
    if (!ids || !ids.length) return null
    var rawEntries = []
    for (var i = 0; i < ids.length; i++) {
      var known = bootManifest.entries.get(ids[i])
      if (!known) return null
      rawEntries.push({ id: known.id, rev: known.rev })
    }
    var entries = dedupePluginEntries(rawEntries)
    if (!entries.length) return null
    if (entries.length > maxBatchEntries) return { error: 'too-many' }
    return { entries: entries }
  }

  function deviceStillAllowed(device) {
    if (!device) return true
    var current = ctx.state.devices[device.id]
    return Boolean(current && current === device && current.token === device.token && current.role === 'web')
  }

  function trackDeviceRequest(req, res, device) {
    var controller = typeof AbortController === 'function' ? new AbortController() : null
    var signal = controller ? controller.signal : undefined
    var registered = false
    var aborted = false
    var sock = req.socket || null
    function abort() {
      if (aborted) return
      aborted = true
      try { if (controller) controller.abort() } catch (e) {}
    }
    function removeListener(emitter, event, fn) {
      if (!emitter || typeof fn !== 'function') return
      try {
        if (typeof emitter.removeListener === 'function') emitter.removeListener(event, fn)
        else if (typeof emitter.off === 'function') emitter.off(event, fn)
      } catch (e) {}
    }
    function onFinish() { unregister() }
    function onClose() { abort(); unregister() }
    function onAborted() { abort(); unregister() }
    function onSockClose() { abort(); unregister() }
    function removeListeners() {
      removeListener(res, 'finish', onFinish)
      removeListener(res, 'close', onClose)
      removeListener(req, 'aborted', onAborted)
      if (sock) removeListener(sock, 'close', onSockClose)
    }
    function unregister() {
      removeListeners()
      if (!registered) return
      registered = false
      try { ctx.unregisterDeviceForward(device.id, sock) } catch (e) {}
    }
    res.once('finish', onFinish)
    res.once('close', onClose)
    req.once('aborted', onAborted)
    if (device && sock) {
      ctx.registerDeviceForward(device.id, sock)
      registered = true
      try { sock.once('close', onSockClose) } catch (e) {}
    }
    return { signal: signal, abort: abort, unregister: unregister }
  }

  function getPluginContentHash(id, rev, generation) {
    var expectedGen = typeof generation === 'number' ? generation : bootManifestGeneration
    if (expectedGen !== bootManifestGeneration) return null
    var key = pluginPartCacheKey(id, rev)
    var hit = pluginContentHashCache.get(key)
    if (!hit || hit.generation !== expectedGen) {
      if (hit) pluginContentHashCache.delete(key)
      return null
    }
    pluginContentHashCache.delete(key)
    pluginContentHashCache.set(key, hit)
    return hit.hash
  }

  function putPluginContentHash(id, rev, hash, generation) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{16,64}$/i.test(hash)) return
    var targetGen = typeof generation === 'number' ? generation : bootManifestGeneration
    if (targetGen !== bootManifestGeneration) return
    var key = pluginPartCacheKey(id, rev)
    if (pluginContentHashCache.has(key)) pluginContentHashCache.delete(key)
    pluginContentHashCache.set(key, { hash: hash.toLowerCase(), generation: targetGen })
    while (pluginContentHashCache.size > contentHashCacheMax) {
      var oldest = pluginContentHashCache.keys().next().value
      if (oldest === undefined) break
      pluginContentHashCache.delete(oldest)
    }
  }

  function getPluginPart(id, rev) {
    var key = pluginPartCacheKey(id, rev)
    var hit = pluginPartCache.get(key)
    if (!hit) return null
    pluginPartCache.delete(key)
    pluginPartCache.set(key, hit)
    return hit
  }

  function putPluginPart(id, rev, buf, precomputedHash) {
    if (!buf || !buf.length) return
    putPluginContentHash(id, rev, precomputedHash || computePluginContentHash(id, buf))
    var key = pluginPartCacheKey(id, rev)
    var existing = pluginPartCache.get(key)
    if (existing) {
      pluginPartCache.delete(key)
      pluginPartCacheBytes -= existing.length
    }
    if (buf.length > partCacheMaxBytes) return
    pluginPartCache.set(key, buf)
    pluginPartCacheBytes += buf.length
    while (pluginPartCache.size > partCacheMaxEntries || pluginPartCacheBytes > partCacheMaxBytes) {
      var oldest = pluginPartCache.keys().next().value
      if (oldest === undefined) break
      var evicted = pluginPartCache.get(oldest)
      pluginPartCache.delete(oldest)
      pluginPartCacheBytes -= evicted ? evicted.length : 0
    }
  }

  function getComboCacheEntry(key) {
    var hit = pluginComboCache.get(key)
    if (!hit) return null
    pluginComboCache.delete(key)
    pluginComboCache.set(key, hit)
    return hit
  }

  function putComboCacheEntry(entry) {
    if (entry.generation !== bootManifestGeneration) return false
    var key = entry.key
    var existing = pluginComboCache.get(key)
    if (existing) {
      pluginComboCache.delete(key)
      pluginComboCacheBytes -= existing.bytes
    }
    if (entry.bytes > comboCacheMaxBytes) return false
    pluginComboCache.set(key, entry)
    pluginComboCacheBytes += entry.bytes
    while (pluginComboCache.size > comboCacheMaxEntries || pluginComboCacheBytes > comboCacheMaxBytes) {
      var oldestKey = pluginComboCache.keys().next().value
      if (oldestKey === undefined) break
      var evicted = pluginComboCache.get(oldestKey)
      pluginComboCache.delete(oldestKey)
      pluginComboCacheBytes -= evicted ? evicted.bytes : 0
    }
    return true
  }

  function buildPluginPartsPayload(parts, entries, generation) {
    var sep = Buffer.from('\n;\n', 'utf8')
    var chunks = []
    var lengths = []
    var hashes = []
    for (var i = 0; i < parts.length; i++) {
      chunks.push(parts[i])
      lengths.push(parts[i].length)
      var hash = getPluginContentHash(entries[i].id, entries[i].rev, generation)
      if (!hash) {
        hash = computePluginContentHash(entries[i].id, parts[i])
        putPluginContentHash(entries[i].id, entries[i].rev, hash, generation)
      }
      hashes.push(hash)
      if (i < parts.length - 1) chunks.push(sep)
    }
    return {
      body: Buffer.concat(chunks),
      meta: JSON.stringify(entries.map(function (e) { return { id: e.id, rev: e.rev } })),
      lengths: lengths.join(','),
      hashes: hashes.join(',')
    }
  }

  function ensureComboRawEntry(entries, parts, cacheContext) {
    var generation = cacheContext && typeof cacheContext.generation === 'number'
      ? cacheContext.generation
      : bootManifestGeneration
    var manifestRev = cacheContext && typeof cacheContext.manifestRev === 'string'
      ? cacheContext.manifestRev
      : (bootManifest ? bootManifest.rev : '')
    var key = buildComboCacheKey(manifestRev, entries)
    if (generation === bootManifestGeneration) {
      var cached = getComboCacheEntry(key)
      if (cached) return cached
    }
    if (!parts) return null
    var payload = buildPluginPartsPayload(parts, entries, generation)
    var includeHashes = Boolean(
      payload.hashes &&
      Buffer.byteLength(payload.meta, 'utf8') +
      Buffer.byteLength(payload.lengths, 'utf8') +
      Buffer.byteLength(payload.hashes, 'utf8') <= MAX_PLUGIN_PART_HEADERS_BYTES
    )
    var entry = {
      key: key,
      generation: generation,
      manifestRev: manifestRev,
      rawBody: payload.body,
      gzipBody: null,
      meta: payload.meta,
      lengths: payload.lengths,
      hashes: payload.hashes,
      includeHashes: includeHashes,
      bytes: payload.body.length
    }
    if (generation === bootManifestGeneration) {
      putComboCacheEntry(entry)
    }
    return entry
  }

  function ensureComboGzip(entry, cb) {
    if (entry.gzipBody) {
      cb(null, entry.gzipBody)
      return
    }
    var inflightKey = entry.generation + '\u0002' + entry.key
    var waiters = pluginComboGzipInflight.get(inflightKey)
    if (waiters) {
      waiters.push(cb)
      return
    }
    waiters = [cb]
    pluginComboGzipInflight.set(inflightKey, waiters)
    var settled = false
    function settle(err, gz) {
      if (settled) return
      settled = true
      var list = pluginComboGzipInflight.get(inflightKey) || waiters
      if (pluginComboGzipInflight.get(inflightKey) === waiters) {
        pluginComboGzipInflight.delete(inflightKey)
      }
      if (err || !gz) {
        var failErr = err || new Error('compression-failed')
        for (var i = 0; i < list.length; i++) {
          try { list[i](failErr, null) } catch (e) {}
        }
        return
      }
      if (entry.generation === bootManifestGeneration) {
        var nextEntry = Object.assign({}, entry, {
          gzipBody: gz,
          bytes: entry.rawBody.length + gz.length
        })
        putComboCacheEntry(nextEntry)
      }
      for (var j = 0; j < list.length; j++) {
        try { list[j](null, gz) } catch (e) {}
      }
    }
    try {
      gzipFn(entry.rawBody, { level: 4 }, function (err, gz) {
        settle(err, gz)
      })
    } catch (syncErr) {
      settle(syncErr || new Error('compression-failed'), null)
    }
  }

  function writeComboEntryResponse(req, res, entry, extraSetCookies, forceGzip) {
    var headers = {
      'Content-Type': 'text/javascript; charset=utf-8',
      'X-DSH-Part-Meta': entry.meta,
      'X-DSH-Part-Lengths': entry.lengths
    }
    if (entry.includeHashes) {
      headers['X-DSH-Part-Hashes'] = entry.hashes
    }
    ctx.appendSetCookies(headers, extraSetCookies)

    function finish(outBody) {
      if (res.writableEnded || res.destroyed || res.headersSent) return
      try {
        res.writeHead(200, ctx.sanitizeOutHeaders(req, headers))
        res.end(req.method === 'HEAD' ? undefined : outBody)
      } catch (e) { try { res.end() } catch (e2) {} }
    }

    if (forceGzip) {
      ensureComboGzip(entry, function (err, gz) {
        if (res.writableEnded || res.destroyed || res.headersSent) return
        if (err || !gz) {
          ctx.json(req, res, 500, { ok: false, reason: 'compression-failed' })
          return
        }
        headers['Content-Encoding'] = 'gzip'
        headers['Content-Length'] = String(gz.length)
        headers['Vary'] = 'Accept-Encoding'
        finish(gz)
      })
      return
    }

    var compressible = entry.rawBody.length >= 1024
    if (compressible) ctx.appendVaryAcceptEncoding(headers)
    if (compressible && ctx.acceptsGzip(req)) {
      ensureComboGzip(entry, function (err, gz) {
        if (res.writableEnded || res.destroyed || res.headersSent) return
        if (err || !gz) {
          headers['content-length'] = String(entry.rawBody.length)
          finish(entry.rawBody)
          return
        }
        headers['content-encoding'] = 'gzip'
        headers['content-length'] = String(gz.length)
        finish(gz)
      })
      return
    }
    headers['content-length'] = String(entry.rawBody.length)
    finish(entry.rawBody)
  }

  function sendPluginPartsResponse(req, res, entries, parts, extraSetCookies, forceGzip, cacheContext) {
    var entry = ensureComboRawEntry(entries, parts, cacheContext)
    writeComboEntryResponse(req, res, entry, extraSetCookies, forceGzip)
  }

  function fetchPluginPartFromUpstream(id, rev, headers, signal, budget) {
    if (typeof ctx.fetchPartOverride === 'function') {
      return ctx.fetchPartOverride(id, rev, headers, signal, budget)
    }
    return new Promise(function (resolve) {
      var settled = false
      var up = null
      var onAbort = function () {
        try { if (up) up.destroy() } catch (e) {}
        done(pluginPartError('ABORTED'))
      }
      function done(value) {
        if (settled) return
        settled = true
        if (signal) {
          try { signal.removeEventListener('abort', onAbort) } catch (e) {}
        }
        resolve(value)
      }
      if (signal && signal.aborted) { done(pluginPartError('ABORTED')); return }
      var partPath = '/plugins/??' + id + '/client.js&rev=' + rev
      up = ctx.upstreamRequest({ host: ctx.targetHost, port: ctx.targetPort, method: 'GET', path: partPath, headers: headers }, function (upRes) {
        var code = upRes.statusCode || 0
        var ct = String(upRes.headers['content-type'] || '')
        if (code !== 200 || !isJsContentType(ct)) {
          try { upRes.resume() } catch (e) {}
          done(pluginPartError('UPSTREAM'))
          return
        }
        var chunks = []
        var partBytes = 0
        upRes.on('data', function (chunk) {
          if (settled) return
          partBytes += chunk.length
          if (partBytes > maxPartBytes) {
            try { upRes.destroy() } catch (e) {}
            done(pluginPartError('TOO_LARGE'))
            if (budget && typeof budget.fail === 'function') budget.fail()
            return
          }
          if (budget && !budget.reserve(chunk.length)) {
            try { upRes.destroy() } catch (e) {}
            done(pluginPartError('TOO_LARGE'))
            return
          }
          chunks.push(chunk)
        })
        upRes.on('end', function () { done(Buffer.concat(chunks)) })
        upRes.on('error', function () { done(pluginPartError('UPSTREAM')) })
      })
      if (signal) {
        try { signal.addEventListener('abort', onAbort, { once: true }) } catch (e) {}
      }
      up.setTimeout(5000, function () { try { up.destroy() } catch (e) {} done(pluginPartError('UPSTREAM')) })
      up.on('error', function () { done(pluginPartError('UPSTREAM')) })
      up.end()
    })
  }

  function withLoopbackPartHeaders(req, client, device, signal, cb) {
    if (typeof ctx.withLoopbackPartHeadersOverride === 'function') {
      ctx.withLoopbackPartHeadersOverride(req, client, device, signal, cb)
      return
    }
    var headers = ctx.cleanHeaders(req, client.ip, device, client)
    headers['accept-encoding'] = 'identity'
    delete headers['if-none-match']
    delete headers['if-modified-since']
    delete headers['range']
    delete headers['x-dsh-want-parts']
    delete headers['x-dsh-sw-revalidate']
    delete headers['content-type']
    delete headers['content-length']
    if (headers['cookie'] !== undefined) {
      var stripped = ctx.stripGatewayCookie(headers['cookie'])
      if (stripped) headers['cookie'] = stripped
      else delete headers['cookie']
    }
    var rawCookie = req.headers.cookie
    if (ctx.upstreamToken !== null && device && device.role === 'web' && !ctx.hasFreshUpstreamAuthCookie(rawCookie)) {
      ctx.resolveUpstreamAuth(client, rawCookie, false, function (fresh) {
        if (signal && signal.aborted) { cb(null, null); return }
        if (fresh) {
          var active = Object.assign({}, headers)
          var merged = ctx.stripGatewayCookie(ctx.mergeFreshAuthCookie(rawCookie, fresh.cookiePair))
          if (merged) active['cookie'] = merged
          else delete active['cookie']
          cb(active, ctx.normalizeUpstreamSetCookies(fresh.setCookies, client.https === true))
          return
        }
        cb(headers, null)
      })
      return
    }
    cb(headers, null)
  }

  function loadPluginParts(entries, req, client, device, signal, cb) {
    var results = new Array(entries.length)
    var missing = []
    var totalBytes = 0
    var settled = false
    function finish(parts, extraSetCookies, errCode) {
      if (settled) return
      settled = true
      cb(parts, extraSetCookies, errCode)
    }
    for (var i = 0; i < entries.length; i++) {
      var hit = getPluginPart(entries[i].id, entries[i].rev)
      if (hit) {
        totalBytes += hit.length
        if (totalBytes > maxAggregateBytes) { finish(null, null, 'too-large'); return }
        results[i] = hit
      } else {
        missing.push(i)
      }
    }
    if (!missing.length) { finish(results, null); return }
    if (signal && signal.aborted) { finish(null, null, 'aborted'); return }
    withLoopbackPartHeaders(req, client, device, signal, function (headers, extraSetCookies) {
      if (!headers) { finish(null, null, 'aborted'); return }
      if (signal && signal.aborted) { finish(null, null, 'aborted'); return }
      var localAbort = false
      var budgetExceeded = false
      var failed = false
      var remaining = maxAggregateBytes - totalBytes
      var localController = typeof AbortController === 'function' ? new AbortController() : null
      var fetchSignal = localController ? localController.signal : signal

      function abortLocal() {
        try { if (localController) localController.abort() } catch (e) {}
      }

      var budget = {
        reserve: function (n) {
          if (budgetExceeded) return false
          if (n > remaining) {
            budgetExceeded = true
            abortLocal()
            return false
          }
          remaining -= n
          return true
        },
        fail: function () {
          budgetExceeded = true
          abortLocal()
        }
      }

      function onOuterAbort() {
        localAbort = true
        abortLocal()
        fail('aborted')
      }
      if (signal) {
        if (signal.aborted) onOuterAbort()
        else {
          try { signal.addEventListener('abort', onOuterAbort, { once: true }) } catch (e) {}
        }
      }
      function cleanup() {
        if (!signal) return
        try { signal.removeEventListener('abort', onOuterAbort) } catch (e) {}
      }
      function fail(code) {
        cleanup()
        finish(null, extraSetCookies, code)
      }
      if (localAbort) return

      runSlidingPool(
        missing,
        partConcurrency,
        function (idx) {
          return fetchPluginPartFromUpstream(entries[idx].id, entries[idx].rev, headers, fetchSignal, budget)
        },
        {
          shouldStop: function () {
            return settled || budgetExceeded || failed || localAbort || Boolean(signal && signal.aborted)
          },
          onItemSettled: function (idx, _pos, val, err) {
            if (settled) return
            if (err) {
              failed = true
              abortLocal()
              fail(localAbort ? 'aborted' : 'upstream')
              return
            }
            if (val instanceof Error) {
              if (val.code === 'TOO_LARGE' || budgetExceeded) {
                budgetExceeded = true
                abortLocal()
                fail('too-large')
              } else {
                failed = true
                abortLocal()
                fail(localAbort ? 'aborted' : 'upstream')
              }
              return
            }
            if (!val) {
              failed = true
              abortLocal()
              fail(localAbort ? 'aborted' : 'upstream')
              return
            }
            results[idx] = val
          },
          onComplete: function () {
            if (settled) return
            if (budgetExceeded) { fail('too-large'); return }
            if (localAbort || (signal && signal.aborted)) { fail('aborted'); return }
            if (failed) { fail('upstream'); return }
            for (var k = 0; k < missing.length; k++) {
              var idx2 = missing[k]
              if (results[idx2]) putPluginPart(entries[idx2].id, entries[idx2].rev, results[idx2])
            }
            cleanup()
            finish(results, extraSetCookies)
          }
        }
      )
    })
  }

  function handlePluginComboRequest(req, res, client, device, fallback, signal) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { fallback(); return }
    if (!deviceStillAllowed(device)) { ctx.json(req, res, 401, { ok: false, reason: 'device-revoked' }); return }
    var wantParts = String(req.headers['x-dsh-want-parts'] || '') === '1'
    var resolved = resolveComboEntriesForRequest(req.url)
    if (resolved && resolved.error === 'too-many') {
      ctx.json(req, res, 413, { ok: false, reason: 'payload-too-large' })
      return
    }
    if (!resolved || !resolved.entries) {
      if (wantParts) { ctx.json(req, res, 409, { ok: false, reason: 'manifest-mismatch' }); return }
      fallback()
      return
    }
    var entries = resolved.entries
    if (req.method === 'HEAD') { fallback(); return }
    if (!deviceStillAllowed(device)) { ctx.json(req, res, 401, { ok: false, reason: 'device-revoked' }); return }

    var capturedContext = {
      generation: bootManifestGeneration,
      manifestRev: bootManifest ? bootManifest.rev : ''
    }
    var cachedEntry = getComboCacheEntry(buildComboCacheKey(capturedContext.manifestRev, entries))
    if (cachedEntry) {
      writeComboEntryResponse(req, res, cachedEntry, null, false)
      return
    }

    loadPluginParts(entries, req, client, device, signal, function (parts, extraSetCookies, errCode) {
      if (res.writableEnded || res.destroyed) return
      if (!deviceStillAllowed(device)) {
        ctx.json(req, res, 401, { ok: false, reason: 'device-revoked' })
        return
      }
      if (errCode === 'too-large') { ctx.json(req, res, 413, { ok: false, reason: 'payload-too-large' }); return }
      if (errCode === 'aborted') { ctx.json(req, res, 401, { ok: false, reason: 'aborted' }); return }
      if (!parts) {
        if (signal && signal.aborted) { ctx.json(req, res, 401, { ok: false, reason: 'aborted' }); return }
        fallback()
        return
      }
      sendPluginPartsResponse(req, res, entries, parts, extraSetCookies, false, capturedContext)
    })
  }

  function pluginDeltaHandler(req, res, client, device, signal) {
    if (req.method !== 'POST') { ctx.json(req, res, 405, { ok: false, reason: 'post-only' }); return }
    if (device && device.role === 'desktop-client') { ctx.json(req, res, 403, { ok: false, reason: 'web-device-only' }); return }
    if (!deviceStillAllowed(device)) { ctx.json(req, res, 401, { ok: false, reason: 'device-revoked' }); return }
    ctx.readJsonBody(req, 32768, function (body, bodyErr) {
      if (ctx.bodyErrorResponse(req, res, bodyErr)) return
      if (!Array.isArray(body) || body.length === 0) {
        ctx.json(req, res, 400, { ok: false, reason: 'bad-request' })
        return
      }
      if (!bootManifest) {
        ctx.json(req, res, 409, { ok: false, reason: 'manifest-unavailable' })
        return
      }
      var rawEntries = []
      for (var i = 0; i < body.length; i++) {
        var item = body[i]
        if (!item || typeof item.id !== 'string' || typeof item.rev !== 'string') {
          ctx.json(req, res, 400, { ok: false, reason: 'bad-request' })
          return
        }
        var known = bootManifest.entries.get(item.id)
        if (!known || known.rev !== item.rev) {
          ctx.json(req, res, 409, { ok: false, reason: 'not-in-manifest' })
          return
        }
        rawEntries.push({ id: known.id, rev: known.rev })
      }
      var entries = dedupePluginEntries(rawEntries)
      if (!entries.length) { ctx.json(req, res, 400, { ok: false, reason: 'bad-request' }); return }
      if (entries.length > maxBatchEntries) {
        ctx.json(req, res, 413, { ok: false, reason: 'payload-too-large' })
        return
      }
      if (!deviceStillAllowed(device)) { ctx.json(req, res, 401, { ok: false, reason: 'device-revoked' }); return }

      var capturedContext = {
        generation: bootManifestGeneration,
        manifestRev: bootManifest.rev
      }
      var cachedEntry = getComboCacheEntry(buildComboCacheKey(capturedContext.manifestRev, entries))
      if (cachedEntry) {
        writeComboEntryResponse(req, res, cachedEntry, null, true)
        return
      }

      loadPluginParts(entries, req, client, device, signal, function (parts, extraSetCookies, errCode) {
        if (res.writableEnded || res.destroyed) return
        if (!deviceStillAllowed(device)) {
          ctx.json(req, res, 401, { ok: false, reason: 'device-revoked' })
          return
        }
        if (errCode === 'too-large') { ctx.json(req, res, 413, { ok: false, reason: 'payload-too-large' }); return }
        if (errCode === 'aborted') { ctx.json(req, res, 401, { ok: false, reason: 'aborted' }); return }
        if (!parts) { ctx.json(req, res, 502, { ok: false, reason: 'upstream-unavailable' }); return }
        sendPluginPartsResponse(req, res, entries, parts, extraSetCookies, true, capturedContext)
      })
    })
  }

  function pluginHashesHandler(req, res, client, device, signal) {
    if (req.method !== 'GET') { ctx.json(req, res, 405, { ok: false, reason: 'get-only' }); return }
    if (device && device.role === 'desktop-client') { ctx.json(req, res, 403, { ok: false, reason: 'web-device-only' }); return }
    if (!deviceStillAllowed(device)) { ctx.json(req, res, 401, { ok: false, reason: 'device-revoked' }); return }
    var manifest = bootManifest
    if (!manifest) { ctx.json(req, res, 409, { ok: false, reason: 'manifest-unavailable' }); return }
    var capturedGeneration = bootManifestGeneration
    var queryRev = ''
    try {
      queryRev = new URL(String(req.url || ''), 'http://gateway.invalid/').searchParams.get('rev') || ''
    } catch (e) {}
    if (queryRev && manifest.rev && queryRev !== manifest.rev) {
      ctx.json(req, res, 409, { ok: false, reason: 'manifest-mismatch' })
      return
    }
    var hashes = Object.create(null)
    var missing = []
    var count = 0
    manifest.entries.forEach(function (entry) {
      if (count >= maxBatchEntries) return
      count += 1
      var cachedHash = getPluginContentHash(entry.id, entry.rev, capturedGeneration)
      if (cachedHash) {
        hashes[entry.id] = cachedHash
        return
      }
      var cachedPart = getPluginPart(entry.id, entry.rev)
      if (cachedPart) {
        var computed = computePluginContentHash(entry.id, cachedPart)
        putPluginContentHash(entry.id, entry.rev, computed, capturedGeneration)
        hashes[entry.id] = computed
        return
      }
      missing.push({ id: entry.id, rev: entry.rev })
    })
    function sendHashes(extraSetCookies) {
      if (res.writableEnded || res.destroyed) return
      if (!deviceStillAllowed(device)) {
        ctx.json(req, res, 401, { ok: false, reason: 'device-revoked' })
        return
      }
      var headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
      ctx.appendSetCookies(headers, extraSetCookies)
      var payload = Buffer.from(JSON.stringify({ ok: true, rev: manifest.rev, hashes: hashes }), 'utf8')
      ctx.maybeGzip(req, payload, headers, function (body) {
        if (res.writableEnded || res.destroyed || res.headersSent) return
        try {
          res.writeHead(200, ctx.sanitizeOutHeaders(req, headers))
          res.end(body)
        } catch (e) { try { res.end() } catch (e2) {} }
      })
    }
    if (!missing.length) {
      sendHashes(null)
      return
    }
    if (signal && signal.aborted) { ctx.json(req, res, 401, { ok: false, reason: 'aborted' }); return }
    withLoopbackPartHeaders(req, client, device, signal, function (headers, extraSetCookies) {
      if (res.writableEnded || res.destroyed) return
      if (!headers || (signal && signal.aborted)) {
        ctx.json(req, res, 401, { ok: false, reason: 'aborted' })
        return
      }
      var responseSent = false
      function checkAbortOrRevoked() {
        if (responseSent || res.writableEnded || res.destroyed) return true
        if (!deviceStillAllowed(device)) {
          responseSent = true
          ctx.json(req, res, 401, { ok: false, reason: 'device-revoked' })
          return true
        }
        if (signal && signal.aborted) {
          responseSent = true
          ctx.json(req, res, 401, { ok: false, reason: 'aborted' })
          return true
        }
        return false
      }
      var nextCommitIdx = 0
      var settledByIdx = new Map()
      function releasePendingRecord(idx) {
        var rec = settledByIdx.get(idx)
        if (rec && rec.buf) {
          pendingHashCommitBytes -= rec.buf.length
          pendingHashCommitEntries -= 1
          rec.buf = null
        }
      }
      function releaseAllPendingBufs() {
        settledByIdx.forEach(function (rec) {
          if (rec && rec.buf) {
            pendingHashCommitBytes -= rec.buf.length
            pendingHashCommitEntries -= 1
            rec.buf = null
          }
        })
      }
      function clearSettledBuffer() {
        releaseAllPendingBufs()
        settledByIdx.clear()
      }
      function onHashAbort() {
        clearSettledBuffer()
      }
      function detachHashAbort() {
        if (signal && typeof signal.removeEventListener === 'function') {
          try { signal.removeEventListener('abort', onHashAbort) } catch (e) {}
        }
      }
      if (signal && typeof signal.addEventListener === 'function') {
        try { signal.addEventListener('abort', onHashAbort, { once: true }) } catch (e) {}
      }
      function canFitPendingBuf(len) {
        return (
          len <= partCacheMaxBytes &&
          len <= hashCommitBufferMaxBytes &&
          hashCommitBufferMaxEntries > 0 &&
          pendingHashCommitEntries + 1 <= hashCommitBufferMaxEntries &&
          pendingHashCommitBytes + len <= hashCommitBufferMaxBytes
        )
      }
      function tryRetainPendingBuf(idx, entry, buf, computedHash) {
        if (!buf || !buf.length) {
          settledByIdx.set(idx, null)
          return false
        }
        if (buf.length > partCacheMaxBytes || buf.length > hashCommitBufferMaxBytes || hashCommitBufferMaxEntries <= 0) {
          settledByIdx.set(idx, null)
          return false
        }
        if (!canFitPendingBuf(buf.length)) {
          var lowerIdxs = []
          var reclaimableBytes = 0
          settledByIdx.forEach(function (rec, existingIdx) {
            if (existingIdx < idx && rec && rec.buf) {
              lowerIdxs.push(existingIdx)
              reclaimableBytes += rec.buf.length
            }
          })
          var canFitAfterEvict =
            lowerIdxs.length > 0 &&
            (pendingHashCommitEntries - lowerIdxs.length + 1) <= hashCommitBufferMaxEntries &&
            (pendingHashCommitBytes - reclaimableBytes + buf.length) <= hashCommitBufferMaxBytes
          if (!canFitAfterEvict) {
            settledByIdx.set(idx, null)
            return false
          }
          lowerIdxs.sort(function (a, b) { return a - b })
          for (var i = 0; i < lowerIdxs.length && !canFitPendingBuf(buf.length); i++) {
            releasePendingRecord(lowerIdxs[i])
          }
        }
        if (!canFitPendingBuf(buf.length)) {
          settledByIdx.set(idx, null)
          return false
        }
        settledByIdx.set(idx, { entry: entry, buf: buf, hash: computedHash })
        pendingHashCommitBytes += buf.length
        pendingHashCommitEntries += 1
        return true
      }
      function flushOrderedCommits() {
        while (settledByIdx.has(nextCommitIdx)) {
          var rec = settledByIdx.get(nextCommitIdx)
          settledByIdx.delete(nextCommitIdx)
          nextCommitIdx += 1
          if (rec && rec.buf) {
            var buf = rec.buf
            rec.buf = null
            pendingHashCommitBytes -= buf.length
            pendingHashCommitEntries -= 1
            if (capturedGeneration === bootManifestGeneration) {
              putPluginPart(rec.entry.id, rec.entry.rev, buf, rec.hash)
            }
          }
        }
      }
      runSlidingPool(
        missing,
        partConcurrency,
        function (entry) {
          var existingHash = getPluginContentHash(entry.id, entry.rev, capturedGeneration)
          if (existingHash) return Promise.resolve({ cachedHash: existingHash })
          var existingPart = getPluginPart(entry.id, entry.rev)
          if (existingPart) return Promise.resolve(existingPart)
          return fetchPluginPartFromUpstream(entry.id, entry.rev, headers, signal, null)
        },
        {
          shouldStop: function () {
            return checkAbortOrRevoked()
          },
          onItemSettled: function (entry, idx, val, err) {
            if (checkAbortOrRevoked()) {
              clearSettledBuffer()
              detachHashAbort()
              return
            }
            if (!err && Buffer.isBuffer(val) && val.length) {
              var computedHash = computePluginContentHash(entry.id, val)
              var isCurrentGeneration = capturedGeneration === bootManifestGeneration
              if (isCurrentGeneration) {
                putPluginContentHash(entry.id, entry.rev, computedHash, capturedGeneration)
              }
              hashes[entry.id] = computedHash
              if (idx === nextCommitIdx) {
                nextCommitIdx += 1
                if (isCurrentGeneration) {
                  putPluginPart(entry.id, entry.rev, val, computedHash)
                }
                flushOrderedCommits()
                return
              }
              if (isCurrentGeneration) {
                tryRetainPendingBuf(idx, entry, val, computedHash)
              } else {
                releaseAllPendingBufs()
                settledByIdx.set(idx, null)
              }
            } else if (!err && val && typeof val.cachedHash === 'string') {
              hashes[entry.id] = val.cachedHash
              settledByIdx.set(idx, null)
            } else {
              settledByIdx.set(idx, null)
            }
            flushOrderedCommits()
          },
          onComplete: function () {
            if (checkAbortOrRevoked()) {
              clearSettledBuffer()
              detachHashAbort()
              return
            }
            flushOrderedCommits()
            clearSettledBuffer()
            detachHashAbort()
            responseSent = true
            sendHashes(extraSetCookies)
          }
        }
      )
    })
  }

  function getComboCacheStats() {
    return {
      entries: pluginComboCache.size,
      bytes: pluginComboCacheBytes,
      inflightGzip: pluginComboGzipInflight.size,
      maxEntries: comboCacheMaxEntries,
      maxBytes: comboCacheMaxBytes,
    }
  }

  function getHashCommitBufferStats() {
    return {
      entries: pendingHashCommitEntries,
      bytes: pendingHashCommitBytes,
      maxEntries: hashCommitBufferMaxEntries,
      maxBytes: hashCommitBufferMaxBytes,
    }
  }

  return {
    getBootManifest,
    setBootManifest,
    parseBootManifestFromGraph,
    parseBootManifestFromHtml,
    rememberBootManifestFromHtml,
    resolveComboEntriesForRequest,
    deviceStillAllowed,
    trackDeviceRequest,
    getPluginContentHash,
    putPluginContentHash,
    getPluginPart,
    putPluginPart,
    buildPluginPartsPayload,
    sendPluginPartsResponse,
    loadPluginParts,
    handlePluginComboRequest,
    pluginDeltaHandler,
    pluginHashesHandler,
    clearPluginComboCache,
    getComboCacheStats,
    getHashCommitBufferStats,
  }
}

module.exports = {
  PLUGIN_PART_CACHE_MAX_ENTRIES,
  PLUGIN_PART_CACHE_MAX_BYTES,
  PLUGIN_CONTENT_HASH_CACHE_MAX,
  MAX_PLUGIN_BATCH_ENTRIES,
  MAX_PLUGIN_PART_BYTES,
  MAX_PLUGIN_AGGREGATE_BYTES,
  PLUGIN_PART_CONCURRENCY,
  MAX_PLUGIN_PART_HEADERS_BYTES,
  PLUGIN_COMBO_CACHE_MAX_ENTRIES,
  PLUGIN_COMBO_CACHE_MAX_BYTES,
  PLUGIN_HASH_COMMIT_BUFFER_MAX_ENTRIES,
  PLUGIN_HASH_COMMIT_BUFFER_MAX_BYTES,
  PLUGIN_CHUNK_PATH_RE,
  PLUGIN_QUERY_REV_RE,
  isSafePluginId,
  isSafePluginRev,
  dedupePluginEntries,
  normalizeRouteKey,
  parseBootManifestFromGraph,
  buildComboCacheKey,
  computePluginContentHash,
  mediaTypeOf,
  isJsContentType,
  isCssContentType,
  isImmutableAssetMimeOk,
  pluginPartError,
  runSlidingPool,
  createPluginParts,
}
