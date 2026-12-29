'use strict'

const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const PWA_FILE_TYPES = {
  '.json': 'application/json; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf'
}

function createPwaAssets(ctx) {
  const pwaAssetCache = new Map()
  let pwaManifestBase = null

  function loadPwaAssetCache() {
    pwaAssetCache.clear()
    pwaManifestBase = null
    let offlineText = ''
    try { offlineText = fs.readFileSync(path.join(ctx.pwaDir, 'offline.html'), 'utf8') } catch (e) {}
    const activeRealDirs = new Set()
    try { activeRealDirs.add(fs.realpathSync(ctx.pwaDir)) } catch (e) {}
    function walk(dir, prefix) {
      let entries
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { return }
      for (let i = 0; i < entries.length; i++) {
        const ent = entries[i]
        const abs = path.join(dir, ent.name)
        const rel = prefix ? prefix + '/' + ent.name : ent.name
        let isDir = ent.isDirectory()
        let isFile = ent.isFile()
        if (ent.isSymbolicLink()) {
          let target
          try { target = fs.statSync(abs) } catch (e) { continue }
          isDir = target.isDirectory()
          isFile = target.isFile()
        }
        if (isDir) {
          let real
          try { real = fs.realpathSync(abs) } catch (e) { continue }
          if (activeRealDirs.has(real)) continue
          activeRealDirs.add(real)
          try { walk(abs, rel) } finally { activeRealDirs.delete(real) }
          continue
        }
        if (!isFile) continue
        let body
        try { body = fs.readFileSync(abs) } catch (e) { continue }
        if (rel === 'sw.js') {
          body = Buffer.from(body.toString('utf8').replace("const OFFLINE_TEMPLATE = ''", () =>
            'const OFFLINE_TEMPLATE = ' + JSON.stringify(offlineText)))
        }
        if (rel === 'manifest.json') {
          try {
            const parsed = JSON.parse(body.toString('utf8'))
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) pwaManifestBase = parsed
          } catch (e) {}
        }
        const cacheRel = rel === 'ice-url-utils.cjs' ? 'ice-url-utils.js' : rel
        const ext = path.extname(cacheRel).toLowerCase()
        const gzippable = Boolean(ctx.gzippableExts[ext])
        const gzip = (gzippable && body.length >= 1024) ? zlib.gzipSync(body, { level: 4 }) : null
        pwaAssetCache.set(cacheRel, {
          body: body,
          gzip: gzip,
          etag: ctx.weakEtagForSignature(body),
          contentType: PWA_FILE_TYPES[ext] || 'application/octet-stream',
          serviceWorkerAllowed: cacheRel === 'sw.js'
        })
      }
    }
    walk(ctx.pwaDir, '')
  }

  function servePwaAsset(req, res) {
    const p = String(req.url || '').split('?')[0]
    if (p.indexOf('/pwa/') !== 0) return false
    const rel = p.slice('/pwa/'.length)
    if (!rel || rel.indexOf('..') !== -1 || rel.indexOf('\0') !== -1 || rel.indexOf('\\') !== -1) return false
    const normalized = path.posix.normalize(rel).replace(/^\/+/, '')
    if (!normalized || normalized.indexOf('..') === 0) return false
    const entry = pwaAssetCache.get(normalized)
    if (!entry) return false
    if ((req.method === 'GET' || req.method === 'HEAD') && ctx.ifNoneMatchMatches(req.headers['if-none-match'], entry.etag)) {
      const notModifiedHeaders = { 'Cache-Control': 'no-cache', 'ETag': entry.etag }
      if (entry.serviceWorkerAllowed) notModifiedHeaders['Service-Worker-Allowed'] = '/'
      if (entry.gzip) notModifiedHeaders['Vary'] = 'Accept-Encoding'
      res.writeHead(304, ctx.sanitizeOutHeaders(req, notModifiedHeaders))
      res.end()
      return true
    }
    const headers = { 'Content-Type': entry.contentType, 'Cache-Control': 'no-cache', 'ETag': entry.etag }
    if (entry.serviceWorkerAllowed) headers['Service-Worker-Allowed'] = '/'
    if (entry.gzip) ctx.appendVaryAcceptEncoding(headers)
    let out = entry.body
    if (entry.gzip && ctx.acceptsGzip(req)) {
      out = entry.gzip
      headers['content-encoding'] = 'gzip'
    }
    headers['content-length'] = String(out.length)
    res.writeHead(200, ctx.sanitizeOutHeaders(req, headers))
    res.end(req.method === 'HEAD' ? undefined : out)
    return true
  }

  function serveManifest(req, res) {
    var handoff = ''
    try {
      handoff = new URL(req.url || '/pwa/manifest.json', 'http://x').searchParams.get('handoff') || ''
    } catch (e) {}
    if (!handoff || !ctx.resolveInstallHandoff(handoff)) {
      return servePwaAsset(req, res)
    }
    if (!pwaManifestBase) {
      return pwaAssetCache.has('manifest.json') ? servePwaAsset(req, res) : false
    }
    var manifest = Object.assign({}, pwaManifestBase, {
      start_url: '/lan-gate/pwa-handoff?t=' + encodeURIComponent(handoff)
    })
    var payload = Buffer.from(JSON.stringify(manifest), 'utf8')
    res.writeHead(200, ctx.sanitizeOutHeaders(req, {
      'Content-Type': 'application/manifest+json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': String(payload.length)
    }))
    res.end(req.method === 'HEAD' ? undefined : payload)
    return true
  }

  function pwaHandoffHandler(req, res, client, local, device) {
    if (req.method !== 'GET') {
      ctx.json(req, res, 405, { ok: false, reason: 'method-not-allowed' })
      return
    }
    var tok = ''
    try {
      tok = new URL(req.url || '/lan-gate/pwa-handoff', 'http://x').searchParams.get('t') || ''
    } catch (e) {}
    if (tok && ctx.isInAppWebViewUA(req.headers['user-agent'])) {
      ctx.sendWebViewEscapePage(req, res, client)
      return
    }
    if (device && device.role === 'desktop-client') {
      ctx.json(req, res, 403, { ok: false, reason: 'desktop-client-forbidden' })
      return
    }
    if (!local && !device) {
      var srcDev = tok ? ctx.resolveInstallHandoff(tok) : null
      if (srcDev) {
        delete ctx.handoffMap()[tok]
        ctx.touchDevice(srcDev)
        ctx.saveState()
        ctx.setDeviceCookieHeader(res, srcDev, client.https === true)
      }
    }
    ctx.drainThen(req, res, function () {
      res.writeHead(303, ctx.sanitizeOutHeaders(req, { Location: '/', 'Cache-Control': 'no-store' }))
      res.end()
    })
  }

  loadPwaAssetCache()

  return {
    pwaAssetCache,
    loadPwaAssetCache,
    servePwaAsset,
    serveManifest,
    pwaHandoffHandler,
  }
}

module.exports = {
  PWA_FILE_TYPES,
  createPwaAssets,
}
