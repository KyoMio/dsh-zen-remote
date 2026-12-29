'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')

const { createCleanupStack, closeServerGracefully } = require('./helpers/cleanup.cjs')

const ROOT = path.resolve(__dirname, '..')
const fsAtomicCore = require(path.join(ROOT, 'lan-gate', 'fs-atomic-core.cjs'))
const ipv6Core = require(path.join(ROOT, 'lan-gate', 'ipv6-core.cjs'))
const httpJsonBodyCore = require(path.join(ROOT, 'lan-gate', 'http-json-body-core.cjs'))
const pluginPartsMod = require(path.join(ROOT, 'lan-gate', 'plugin-parts.cjs'))

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeMockRes() {
  const res = new EventEmitter()
  res.statusCode = 0
  res.headers = null
  res.chunks = []
  res.writableEnded = false
  res.destroyed = false
  const done = createDeferred()
  res.writeHead = (code, headers) => {
    res.statusCode = code
    res.headers = Object.assign({}, headers)
  }
  res.end = (chunk) => {
    if (chunk !== undefined && chunk !== null) {
      res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    res.writableEnded = true
    res.body = Buffer.concat(res.chunks)
    done.resolve(res)
  }
  res.done = done.promise
  return res
}

function makeMockReq(headers = {}) {
  const req = new EventEmitter()
  req.headers = Object.assign({}, headers)
  req.method = 'GET'
  req.url = '/'
  return req
}

function makeManifest(rev, entriesSpec) {
  const entries = new Map()
  const ids = []
  for (const spec of entriesSpec) {
    entries.set(spec.id, { id: spec.id, rev: spec.rev, url: '' })
    ids.push(spec.id)
  }
  const batchUrl = '/plugins/??' + ids.map((id) => id + '/client.js').join(',') + '&rev=' + rev
  const batches = new Map([[batchUrl, { rev, entries: ids }]])
  const singles = new Map()
  for (const spec of entriesSpec) {
    singles.set('/plugins/??' + spec.id + '/client.js&rev=' + spec.rev, [spec.id])
  }
  return { rev, entries, batches, singles }
}

function createFakeUpstream(handler) {
  return function upstreamRequest(opts, cb) {
    const uReq = new EventEmitter()
    uReq.destroyed = false
    uReq.aborted = false
    uReq.setTimeout = () => {}
    uReq.destroy = () => {
      if (uReq.destroyed) return
      uReq.destroyed = true
      uReq.aborted = true
      if (typeof uReq._onAbort === 'function') uReq._onAbort()
    }
    uReq.end = () => {
      handler(opts, uReq, cb)
    }
    return uReq
  }
}

function createTestPluginParts(overrides = {}) {
  const gzipCalls = []
  const trackedForwards = new Set()
  const upstreamFn = overrides.upstreamRequest || createFakeUpstream((opts, _uReq, cb) => {
    const uRes = new EventEmitter()
    uRes.statusCode = 200
    uRes.headers = { 'content-type': 'application/javascript; charset=utf-8' }
    uRes.resume = () => {}
    uRes.destroy = () => {}
    cb(uRes)
    setImmediate(() => {
      uRes.emit('data', Buffer.from(`/* ${opts.path} */\nconsole.log(${JSON.stringify(opts.path)});\n`))
      uRes.emit('end')
    })
  })

  const customGzip = overrides.gzipFn || ((buf, opts, cb) => {
    gzipCalls.push({ bytes: buf.length, opts })
    zlib.gzip(buf, opts, cb)
  })

  const instance = pluginPartsMod.createPluginParts(Object.assign({
    state: { devices: { devA: { id: 'devA', role: 'web' }, devB: { id: 'devB', role: 'web' } } },
    targetHost: '127.0.0.1',
    targetPort: 3080,
    upstreamToken: null,
    upstreamRequest: upstreamFn,
    cleanHeaders: (req) => Object.assign({}, req && req.headers ? req.headers : {}),
    stripGatewayCookie: (raw) => String(raw || ''),
    normalizeUpstreamSetCookies: (raw) => (Array.isArray(raw) ? raw : (raw ? [raw] : [])),
    hasFreshUpstreamAuthCookie: () => true,
    resolveUpstreamAuth: (_client, _rawCookie, _force, cb) => cb(null),
    mergeFreshAuthCookie: (a, b) => [a, b].filter(Boolean).join('; '),
    extractBootGraphFromHtml: () => null,
    sanitizeOutHeaders: (_req, h) => Object.assign({}, h),
    appendSetCookies: (headers, cookies) => {
      if (Array.isArray(cookies) && cookies.length) headers['set-cookie'] = cookies.slice()
    },
    appendVaryAcceptEncoding: (headers) => {
      headers['Vary'] = 'Accept-Encoding'
    },
    acceptsGzip: (req) => /\bgzip\b/i.test(String((req && req.headers && req.headers['accept-encoding']) || '')),
    isHttpsRequest: () => false,
    sendGzipAwareBuffer: (req, res, statusCode, headers, bodyBuf) => {
      const outHeaders = Object.assign({}, headers, { 'content-length': bodyBuf.length })
      res.writeHead(statusCode, outHeaders)
      res.end(bodyBuf)
    },
    maybeGzip: (_req, bodyBuf, headers, cb) => {
      headers['content-length'] = String(bodyBuf.length)
      cb(bodyBuf)
    },
    json: (_req, res, code, obj) => {
      const buf = Buffer.from(JSON.stringify(obj))
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': buf.length })
      res.end(buf)
    },
    readJsonBody: (_req, _max, cb) => cb(null, {}),
    bodyErrorResponse: (_req, res, err) => {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, reason: err.code || 'bad-body' }))
    },
    registerDeviceForward: (_id, abortFn) => {
      trackedForwards.add(abortFn)
      return abortFn
    },
    unregisterDeviceForward: (_id, abortFn) => {
      trackedForwards.delete(abortFn)
    },
    gzipFn: customGzip,
  }, overrides))

  return { instance, gzipCalls, trackedForwards }
}

// ---------------------------------------------------------------------------
// 1. Shared low-level utilities parity (single source of truth)
// ---------------------------------------------------------------------------

test('shared utilities: fs-atomic-core, ipv6-core, and http-json-body-core match lib/* delegates', async () => {
  const fsAtomicLib = await import(pathToFileURL(path.join(ROOT, 'lib', 'fs-atomic.js')).href)
  const httpJsonBodyLib = await import(pathToFileURL(path.join(ROOT, 'lib', 'http-json-body.js')).href)

  // fs-atomic-core parity
  for (const code of ['EPERM', 'EBUSY', 'EACCES', 'ENOENT', 'EINVAL']) {
    assert.equal(
      fsAtomicLib.isTransientRenameError({ code }),
      fsAtomicCore.isTransientRenameError({ code }),
      `isTransientRenameError mismatch for ${code}`,
    )
  }

  // ipv6-core edge cases
  assert.deepEqual(ipv6Core.parseIpv6Groups('::1'), [0, 0, 0, 0, 0, 0, 0, 1])
  assert.deepEqual(ipv6Core.parseIpv6Groups('::ffff:192.168.1.2'), [0, 0, 0, 0, 0, 0xffff, 0xc0a8, 0x0102])
  assert.deepEqual(ipv6Core.parseIpv6Groups('fe80::1%eth0', { allowZone: true }), [0xfe80, 0, 0, 0, 0, 0, 0, 1])
  assert.equal(ipv6Core.parseIpv6Groups('fe80::1%eth0', { allowZone: false }), null)
  assert.equal(ipv6Core.parseIpv6Groups('1::2::3'), null)
  assert.equal(ipv6Core.parseIpv6Groups('::ffff:999.0.0.1'), null)

  // http-json-body-core parity with lib/http-json-body.js
  const makeStreamReq = (payload, headers = {}) => {
    const stream = new PassThrough()
    stream.headers = headers
    process.nextTick(() => {
      if (payload !== null) stream.write(payload)
      stream.end()
    })
    return stream
  }

  const r1 = await httpJsonBodyLib.readJsonObjectBody(makeStreamReq('{"a":1}'), { maxBytes: 1024 })
  const r2 = await httpJsonBodyCore.readJsonObjectBody(makeStreamReq('{"a":1}'), { maxBytes: 1024 })
  assert.deepEqual(r1, { kind: 'ok', body: { a: 1 } })
  assert.deepEqual(r2, { kind: 'ok', body: { a: 1 } })

  const rBad1 = await httpJsonBodyLib.readJsonObjectBody(makeStreamReq('[1,2]'), { maxBytes: 1024 })
  const rBad2 = await httpJsonBodyCore.readJsonObjectBody(makeStreamReq('[1,2]'), { maxBytes: 1024 })
  assert.deepEqual(rBad1, { kind: 'invalid', reason: 'not-object' })
  assert.deepEqual(rBad2, { kind: 'invalid', reason: 'not-object' })

  const rBig = await httpJsonBodyCore.readJsonObjectBody(makeStreamReq('{"x":"' + 'a'.repeat(200) + '"}'), { maxBytes: 32 })
  assert.deepEqual(rBig, { kind: 'too-large' })

  const cbResult = await new Promise((resolve) => {
    httpJsonBodyCore.readJsonBody(makeStreamReq('{"k":"v"}'), 1024, (val, err) => resolve({ val, err }))
  })
  assert.equal(cbResult.err, undefined)
  assert.deepEqual(cbResult.val, { k: 'v' })
})

// ---------------------------------------------------------------------------
// 2. Combo & delta pre-compressed LRU cache + single-flight deduplication
// ---------------------------------------------------------------------------

test('plugin-parts combo cache: reuses raw + pre-compressed gzip across hits and deduplicates concurrent same-key gzip', async () => {
  const gzipDeferred = createDeferred()
  let gzipInvocations = 0
  const { instance } = createTestPluginParts({
    gzipFn: (buf, opts, cb) => {
      gzipInvocations += 1
      assert.equal(opts.level, 4)
      gzipDeferred.promise.then(() => {
        zlib.gzip(buf, opts, cb)
      })
    },
  })

  const entries = [
    { id: 'alpha', rev: 'aaaaaaaa' },
    { id: 'beta', rev: 'bbbbbbbb' },
  ]
  instance.setBootManifest(makeManifest('11111111', entries))
  const parts = [
    Buffer.from('window.__alpha = 1;\n'.repeat(200)),
    Buffer.from('window.__beta = 2;\n'.repeat(200)),
  ]

  // Launch 4 concurrent gzip-accepting requests for the exact same (manifestRev, entries)
  const responses = []
  for (let i = 0; i < 4; i++) {
    const req = makeMockReq({ 'accept-encoding': 'gzip, deflate' })
    const res = makeMockRes()
    instance.sendPluginPartsResponse(req, res, entries, parts, [], true)
    responses.push(res)
  }

  // Only ONE gzip compression should be in flight
  assert.equal(gzipInvocations, 1)
  assert.equal(instance.getComboCacheStats().inflightGzip, 1)

  // Release the single-flight gzip
  gzipDeferred.resolve()
  await Promise.all(responses.map((r) => r.done))

  assert.equal(gzipInvocations, 1)
  assert.equal(instance.getComboCacheStats().inflightGzip, 0)
  assert.equal(instance.getComboCacheStats().entries, 1)

  const expectedRaw = instance.buildPluginPartsPayload(parts, entries).body
  for (const res of responses) {
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['Content-Encoding'] || res.headers['content-encoding'], 'gzip')
    assert.equal(res.headers['Vary'] || res.headers['vary'], 'Accept-Encoding')
    assert.deepEqual(zlib.gunzipSync(res.body), expectedRaw)
    assert.equal(res.headers['X-DSH-Part-Meta'], responses[0].headers['X-DSH-Part-Meta'])
    assert.equal(res.headers['X-DSH-Part-Lengths'], responses[0].headers['X-DSH-Part-Lengths'])
    assert.equal(res.headers['X-DSH-Part-Hashes'], responses[0].headers['X-DSH-Part-Hashes'])
  }

  // Subsequent gzip cache hit: 0 additional gzip invocations
  const hitReq = makeMockReq({ 'accept-encoding': 'gzip' })
  const hitRes = makeMockRes()
  instance.sendPluginPartsResponse(hitReq, hitRes, entries, parts, [], true)
  await hitRes.done
  assert.equal(gzipInvocations, 1)
  assert.equal(hitRes.headers['Content-Encoding'] || hitRes.headers['content-encoding'], 'gzip')
  assert.deepEqual(hitRes.body, responses[0].body)

  // Subsequent non-gzip client: served raw buffer with Vary: Accept-Encoding, 0 gzip invocations
  const rawReq = makeMockReq({ 'accept-encoding': 'identity' })
  const rawRes = makeMockRes()
  instance.sendPluginPartsResponse(rawReq, rawRes, entries, parts, [], false)
  await rawRes.done
  assert.equal(gzipInvocations, 1)
  assert.equal(rawRes.headers['Content-Encoding'] || rawRes.headers['content-encoding'], undefined)
  assert.equal(rawRes.headers['Vary'] || rawRes.headers['vary'], 'Accept-Encoding')
  assert.deepEqual(rawRes.body, expectedRaw)
})

test('plugin-parts combo cache: never shares per-device Set-Cookie headers across devices', async () => {
  const { instance, gzipCalls } = createTestPluginParts()
  const entries = [{ id: 'alpha', rev: 'aaaaaaaa' }]
  instance.setBootManifest(makeManifest('22222222', entries))
  const parts = [Buffer.from('console.log("shared");\n'.repeat(100))]

  const resA = makeMockRes()
  instance.sendPluginPartsResponse(
    makeMockReq({ 'accept-encoding': 'gzip' }),
    resA,
    entries,
    parts,
    ['dsh_auth=secret-device-A; HttpOnly; SameSite=Lax'],
    true,
  )
  await resA.done

  const resB = makeMockRes()
  instance.sendPluginPartsResponse(
    makeMockReq({ 'accept-encoding': 'gzip' }),
    resB,
    entries,
    parts,
    [],
    true,
  )
  await resB.done

  const resC = makeMockRes()
  instance.sendPluginPartsResponse(
    makeMockReq({ 'accept-encoding': 'gzip' }),
    resC,
    entries,
    parts,
    ['dsh_auth=secret-device-C; HttpOnly; SameSite=Lax'],
    true,
  )
  await resC.done

  assert.equal(gzipCalls.length, 1, 'all 3 devices should share the single pre-compressed cache entry')
  assert.deepEqual(resA.headers['set-cookie'], ['dsh_auth=secret-device-A; HttpOnly; SameSite=Lax'])
  assert.equal(resB.headers['set-cookie'], undefined, 'device B must not receive device A Set-Cookie')
  assert.deepEqual(resC.headers['set-cookie'], ['dsh_auth=secret-device-C; HttpOnly; SameSite=Lax'])
})

test('plugin-parts combo cache: enforces entry-cap and byte-cap LRU eviction', async () => {
  const { instance } = createTestPluginParts({
    comboCacheMaxEntries: 2,
    comboCacheMaxBytes: 120 * 1024,
  })
  const entries = [
    { id: 'p1', rev: '11111111' },
    { id: 'p2', rev: '22222222' },
    { id: 'p3', rev: '33333333' },
  ]
  instance.setBootManifest(makeManifest('33333333', entries))

  for (const e of entries) {
    const res = makeMockRes()
    instance.sendPluginPartsResponse(
      makeMockReq({ 'accept-encoding': 'gzip' }),
      res,
      [e],
      [Buffer.from((e.id + ';').repeat(300))],
      [],
      true,
    )
    await res.done
  }

  const statsAfter3 = instance.getComboCacheStats()
  assert.equal(statsAfter3.entries, 2, 'entry cap must evict oldest entry')
  assert.ok(statsAfter3.bytes <= statsAfter3.maxBytes, 'bytes must stay within maxBytes')

  // Byte-cap eviction with a tight byte cap
  const tight = createTestPluginParts({
    comboCacheMaxEntries: 16,
    comboCacheMaxBytes: 6000,
  })
  tight.instance.setBootManifest(makeManifest('44444444', entries))
  for (const e of entries) {
    const res = makeMockRes()
    tight.instance.sendPluginPartsResponse(
      makeMockReq({ 'accept-encoding': 'identity' }),
      res,
      [e],
      [Buffer.alloc(4000, 0x61)],
      [],
      true,
    )
    await res.done
  }
  const tightStats = tight.instance.getComboCacheStats()
  assert.equal(tightStats.entries, 1, 'byte cap must evict prior entries')
  assert.ok(tightStats.bytes <= 6000)

  // M1: exact raw + gzip byte accounting with incompressible payloads under tight 6,000B cap
  function makeIncompressible(seed, len) {
    const buf = Buffer.alloc(len)
    let x = seed >>> 0
    for (let i = 0; i < len; i++) {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0
      buf[i] = (x >>> 24) & 0xff
    }
    return buf
  }

  const incomp = createTestPluginParts({
    comboCacheMaxEntries: 16,
    comboCacheMaxBytes: 6000,
  })
  incomp.instance.setBootManifest(makeManifest('55555555', entries))
  let lastRawLen = 0
  let lastGzLen = 0
  for (let i = 0; i < entries.length; i++) {
    const rawBuf = makeIncompressible(100 + i, 1600)
    const res = makeMockRes()
    incomp.instance.sendPluginPartsResponse(
      makeMockReq({ 'accept-encoding': 'gzip' }),
      res,
      [entries[i]],
      [rawBuf],
      [],
      true,
    )
    await res.done
    lastRawLen = rawBuf.length
    lastGzLen = res.body.length
    const curStats = incomp.instance.getComboCacheStats()
    assert.ok(curStats.bytes <= 6000, `bytes (${curStats.bytes}) must never exceed 6000B cap`)
    assert.ok(curStats.bytes >= 0, 'bytes must never go negative')
  }
  const incompStats = incomp.instance.getComboCacheStats()
  assert.equal(incompStats.entries, 1, '3 incompressible entries (~3223B each raw+gz) must evict to 1 under 6000B cap')
  assert.equal(incompStats.bytes, lastRawLen + lastGzLen, 'cached bytes must equal exact raw.length + gzip.length')

  // M1: single entry whose raw fits within cap, but raw + gzip exceeds cap must be evicted cleanly without negative byte count
  const singleOverflow = createTestPluginParts({
    comboCacheMaxEntries: 16,
    comboCacheMaxBytes: 5000,
  })
  singleOverflow.instance.setBootManifest(makeManifest('66666666', [entries[0]]))
  const bigIncomp = makeIncompressible(999, 4000)
  const overRes = makeMockRes()
  singleOverflow.instance.sendPluginPartsResponse(
    makeMockReq({ 'accept-encoding': 'gzip' }),
    overRes,
    [entries[0]],
    [bigIncomp],
    [],
    true,
  )
  await overRes.done
  assert.equal(overRes.statusCode, 200)
  assert.ok(bigIncomp.length + overRes.body.length > 5000)
  const overStats = singleOverflow.instance.getComboCacheStats()
  assert.equal(overStats.entries, 0, 'single entry exceeding cap after gzip must not remain in cache')
  assert.equal(overStats.bytes, 0, 'byte counter must return to 0 and never go negative')
})

test('plugin-parts combo cache: bootManifest change invalidates cache and ignores stale in-flight gzip', async () => {
  const staleGzipDeferred = createDeferred()
  let callIndex = 0
  const { instance } = createTestPluginParts({
    gzipFn: (buf, opts, cb) => {
      callIndex += 1
      if (callIndex === 1) {
        staleGzipDeferred.promise.then(() => zlib.gzip(buf, opts, cb))
      } else {
        zlib.gzip(buf, opts, cb)
      }
    },
  })

  const entriesV1 = [{ id: 'alpha', rev: 'aaaaaaaa' }]
  instance.setBootManifest(makeManifest('11111111', entriesV1))
  const partsV1 = [Buffer.from('v1();\n'.repeat(200))]

  const resV1 = makeMockRes()
  instance.sendPluginPartsResponse(makeMockReq({ 'accept-encoding': 'gzip' }), resV1, entriesV1, partsV1, [], true)
  assert.equal(instance.getComboCacheStats().entries, 1)
  assert.equal(instance.getComboCacheStats().inflightGzip, 1)

  // Host restarts with a new bootManifest while v1 gzip is still in flight
  const entriesV2 = [{ id: 'alpha', rev: 'bbbbbbbb' }]
  instance.setBootManifest(makeManifest('22222222', entriesV2))
  assert.equal(instance.getComboCacheStats().entries, 0, 'manifest change must clear combo cache')

  // Stale gzip finishes; v1 response still completes cleanly, but must NOT repopulate cache
  staleGzipDeferred.resolve()
  await resV1.done
  assert.equal(resV1.statusCode, 200)
  assert.equal(instance.getComboCacheStats().entries, 0, 'stale in-flight gzip must not repopulate cache')
  assert.equal(instance.getComboCacheStats().inflightGzip, 0, 'in-flight gzip map must drain after settle')
})

test('plugin-parts combo cache (M2): monotonic generation blocks A->B during upstream fetch and A->B->A stale gzip pollution', async () => {
  // Case 1: manifest A -> B while upstream fetch is in flight (combo & delta)
  const fetchDeferred = createDeferred()
  const fetchStarted = createDeferred()
  const entriesA = [{ id: 'alpha', rev: 'aaaaaaaa' }]
  const entriesB = [{ id: 'alpha', rev: 'bbbbbbbb' }]
  const manifestA = makeManifest('11111111', entriesA)
  const manifestB = makeManifest('22222222', entriesB)

  const { instance } = createTestPluginParts({
    upstreamRequest: createFakeUpstream((_opts, _uReq, cb) => {
      const uRes = new EventEmitter()
      uRes.statusCode = 200
      uRes.headers = { 'content-type': 'application/javascript; charset=utf-8' }
      uRes.resume = () => {}
      uRes.destroy = () => {}
      cb(uRes)
      fetchStarted.resolve()
      fetchDeferred.promise.then(() => {
        uRes.emit('data', Buffer.from('window.__alphaA = 1;\n'.repeat(100)))
        uRes.emit('end')
      })
    }),
  })
  instance.setBootManifest(manifestA)

  const reqA = makeMockReq({ 'accept-encoding': 'gzip' })
  reqA.url = '/plugins/??alpha/client.js&rev=aaaaaaaa'
  const resA = makeMockRes()
  let fallbackCalled = false
  instance.handlePluginComboRequest(reqA, resA, { ip: '127.0.0.1', https: false }, null, () => { fallbackCalled = true }, null)

  await fetchStarted.promise
  // Switch manifest from A to B while A is still fetching from upstream
  instance.setBootManifest(manifestB)
  assert.equal(instance.getComboCacheStats().entries, 0)

  fetchDeferred.resolve()
  await resA.done
  assert.equal(fallbackCalled, false)
  assert.equal(resA.statusCode, 200)
  assert.equal(instance.getComboCacheStats().entries, 0, 'in-flight fetch from manifest A must not populate cache after switching to B')
  assert.equal(instance.getComboCacheStats().bytes, 0)

  // Case 2: manifest A -> B -> A while gen-1 gzip is in flight
  const gzGen1 = createDeferred()
  const gzGen3 = createDeferred()
  let gzCall = 0
  const aba = createTestPluginParts({
    gzipFn: (buf, opts, cb) => {
      gzCall += 1
      const gate = gzCall === 1 ? gzGen1 : gzGen3
      gate.promise.then(() => zlib.gzip(buf, opts, cb))
    },
  })
  aba.instance.setBootManifest(manifestA) // gen 1
  const resGen1 = makeMockRes()
  aba.instance.sendPluginPartsResponse(
    makeMockReq({ 'accept-encoding': 'gzip' }),
    resGen1,
    entriesA,
    [Buffer.from('window.__gen1 = 1;\n'.repeat(100))],
    [],
    true,
  )
  assert.equal(aba.instance.getComboCacheStats().inflightGzip, 1)

  // Transition A -> B -> A (gen 2 -> gen 3)
  aba.instance.setBootManifest(manifestB)
  aba.instance.setBootManifest(manifestA)
  assert.equal(aba.instance.getComboCacheStats().entries, 0)

  // Start a fresh gen-3 request for the same key A while gen-1 gzip is still pending
  const resGen3 = makeMockRes()
  aba.instance.sendPluginPartsResponse(
    makeMockReq({ 'accept-encoding': 'gzip' }),
    resGen3,
    entriesA,
    [Buffer.from('window.__gen3 = 3;\n'.repeat(100))],
    [],
    true,
  )
  assert.equal(gzCall, 2, 'gen-3 must NOT coalesce with stale gen-1 in-flight gzip')
  assert.equal(aba.instance.getComboCacheStats().inflightGzip, 2)

  // Now gen-1 finishes: must complete resGen1 cleanly, must NOT pollute cache, and must NOT delete gen-3 in-flight slot
  gzGen1.resolve()
  await resGen1.done
  assert.equal(resGen1.statusCode, 200)
  assert.ok(zlib.gunzipSync(resGen1.body).toString('utf8').includes('__gen1'))
  assert.equal(aba.instance.getComboCacheStats().inflightGzip, 1, 'gen-1 cleanup must not delete gen-3 in-flight slot')

  // Now gen-3 finishes: populates cache with gen-3 entry and drains inflightGzip
  gzGen3.resolve()
  await resGen3.done
  assert.equal(resGen3.statusCode, 200)
  assert.ok(zlib.gunzipSync(resGen3.body).toString('utf8').includes('__gen3'))
  assert.equal(aba.instance.getComboCacheStats().entries, 1)
  assert.equal(aba.instance.getComboCacheStats().inflightGzip, 0)

  // Subsequent hit must return gen-3 payload (never gen-1)
  const resHit = makeMockRes()
  aba.instance.sendPluginPartsResponse(
    makeMockReq({ 'accept-encoding': 'gzip' }),
    resHit,
    entriesA,
    [Buffer.from('window.__gen3 = 3;\n'.repeat(100))],
    [],
    true,
  )
  await resHit.done
  assert.equal(gzCall, 2, 'subsequent hit must reuse cached gen-3 gzip')
  assert.ok(zlib.gunzipSync(resHit.body).toString('utf8').includes('__gen3'))
})

test('plugin-parts combo cache (M4): synchronous gzip throw cleans up inflight slot, emits no unhandledRejection, and allows retry', async (t) => {
  const unhandled = []
  const onUnhandled = (err) => { unhandled.push(err) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.removeListener('unhandledRejection', onUnhandled))

  let gzipAttempts = 0
  const entries = [{ id: 'alpha', rev: 'aaaaaaaa' }]
  const manifest = makeManifest('77777777', entries)
  const partBody = 'window.__alpha = "' + 'Z'.repeat(1500) + '";\n'

  const { instance } = createTestPluginParts({
    upstreamRequest: createFakeUpstream((_opts, _uReq, cb) => {
      const uRes = new EventEmitter()
      uRes.statusCode = 200
      uRes.headers = { 'content-type': 'application/javascript; charset=utf-8' }
      uRes.resume = () => {}
      uRes.destroy = () => {}
      cb(uRes)
      setImmediate(() => {
        uRes.emit('data', Buffer.from(partBody))
        uRes.emit('end')
      })
    }),
    gzipFn: (buf, opts, cb) => {
      gzipAttempts += 1
      if (gzipAttempts === 1) {
        throw new Error('sync-gzip-init-failure')
      }
      zlib.gzip(buf, opts, cb)
    },
  })
  instance.setBootManifest(manifest)

  // 1st request via handlePluginComboRequest (goes through sliding pool -> sendPluginPartsResponse -> ensureComboGzip)
  const req1 = makeMockReq({ 'accept-encoding': 'gzip' })
  req1.url = '/plugins/??alpha/client.js&rev=aaaaaaaa'
  const res1 = makeMockRes()
  instance.handlePluginComboRequest(req1, res1, { ip: '127.0.0.1', https: false }, null, () => {
    throw new Error('unexpected fallback')
  }, null)
  await res1.done
  assert.equal(res1.statusCode, 200, 'non-forced gzip falls back to raw response cleanly on sync throw')
  assert.equal(res1.headers['content-encoding'], undefined)
  assert.equal(res1.body.toString('utf8'), partBody)
  assert.equal(instance.getComboCacheStats().inflightGzip, 0, 'inflightGzip must be cleaned up after sync throw')

  // 2nd request retries gzip and succeeds with cached compressed payload
  const req2 = makeMockReq({ 'accept-encoding': 'gzip' })
  req2.url = '/plugins/??alpha/client.js&rev=aaaaaaaa'
  const res2 = makeMockRes()
  instance.handlePluginComboRequest(req2, res2, { ip: '127.0.0.1', https: false }, null, () => {
    throw new Error('unexpected fallback')
  }, null)
  await res2.done
  assert.equal(res2.statusCode, 200)
  assert.equal(res2.headers['content-encoding'], 'gzip')
  assert.equal(zlib.gunzipSync(res2.body).toString('utf8'), partBody)
  assert.equal(gzipAttempts, 2)
  assert.equal(instance.getComboCacheStats().inflightGzip, 0)

  // Also verify forceGzip=true returns 500 compression-failed on sync throw and cleans up inflightGzip
  let forceAttempts = 0
  const forced = createTestPluginParts({
    gzipFn: (buf, opts, cb) => {
      forceAttempts += 1
      if (forceAttempts === 1) throw new Error('sync-force-gzip-failure')
      zlib.gzip(buf, opts, cb)
    },
  })
  forced.instance.setBootManifest(manifest)
  const fRes1 = makeMockRes()
  forced.instance.sendPluginPartsResponse(makeMockReq({ 'accept-encoding': 'gzip' }), fRes1, entries, [Buffer.from(partBody)], [], true)
  await fRes1.done
  assert.equal(fRes1.statusCode, 500)
  assert.deepEqual(JSON.parse(fRes1.body.toString('utf8')), { ok: false, reason: 'compression-failed' })
  assert.equal(forced.instance.getComboCacheStats().inflightGzip, 0)

  const fRes2 = makeMockRes()
  forced.instance.sendPluginPartsResponse(makeMockReq({ 'accept-encoding': 'gzip' }), fRes2, entries, [Buffer.from(partBody)], [], true)
  await fRes2.done
  assert.equal(fRes2.statusCode, 200)
  assert.equal(fRes2.headers['Content-Encoding'], 'gzip')
  assert.equal(forceAttempts, 2)

  // Flush microtasks/timers and confirm zero unhandledRejections
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(unhandled, [], 'no unhandledRejection should be emitted on synchronous gzip throw')
})

// ---------------------------------------------------------------------------
// 3. Sliding concurrency fetch pool (C = 16)
// ---------------------------------------------------------------------------

test('runSlidingPool: caps concurrency at 16 and never blocks subsequent items behind a slow worker', async () => {
  const total = 48
  const items = Array.from({ length: total }, (_, i) => i)
  const slowSet = new Set([0, 1, 2])
  const slowDeferreds = new Map()
  for (const idx of slowSet) slowDeferreds.set(idx, createDeferred())

  let active = 0
  let maxActive = 0
  let fastCompletedBeforeSlowReleased = 0
  const started = []

  const done = createDeferred()
  pluginPartsMod.runSlidingPool(
    items,
    16,
    (item) => {
      active += 1
      if (active > maxActive) maxActive = active
      started.push(item)
      if (slowSet.has(item)) {
        return slowDeferreds.get(item).promise.then((val) => {
          active -= 1
          return val
        })
      }
      return Promise.resolve().then(() => {
        active -= 1
        fastCompletedBeforeSlowReleased += 1
        return item * 2
      })
    },
    {
      onComplete: () => done.resolve(),
    },
  )

  // Flush microtasks so all 45 fast items finish while the 3 slow items are still pending
  for (let i = 0; i < 60; i++) {
    await Promise.resolve()
  }

  assert.equal(maxActive, 16, 'concurrency must reach and never exceed 16')
  assert.equal(
    fastCompletedBeforeSlowReleased,
    45,
    'all 45 fast items must complete without waiting for the 3 slow items in the first 16',
  )
  assert.equal(started.length, total, 'all 48 items must have started while the 3 slow items are still pending')

  for (const [idx, d] of slowDeferreds.entries()) d.resolve(idx * 2)
  await done.promise
  assert.equal(active, 0)
})

test('loadPluginParts: sliding pool preserves deterministic putPluginPart order and aborts on 24 MiB budget overflow (413)', async () => {
  // Part A: deterministic order even when upstream genuinely completes in reverse order (p3 -> p2 -> p1 -> p0)
  const deferreds = new Map()
  const entries = [
    { id: 'p0', rev: '00000000' },
    { id: 'p1', rev: '11111111' },
    { id: 'p2', rev: '22222222' },
    { id: 'p3', rev: '33333333' },
  ]
  for (const e of entries) deferreds.set(e.id, createDeferred())
  let startedCount = 0
  const allStarted = createDeferred()
  const completionOrder = []

  const { instance } = createTestPluginParts({
    partCacheMaxEntries: 1,
    upstreamRequest: createFakeUpstream((opts, _uReq, cb) => {
      const m = /^\/plugins\/\?\?([^/]+)\/client\.js/.exec(opts.path)
      const id = m[1]
      const uRes = new EventEmitter()
      uRes.statusCode = 200
      uRes.headers = { 'content-type': 'application/javascript' }
      uRes.resume = () => {}
      uRes.destroy = () => {}
      cb(uRes)
      startedCount += 1
      if (startedCount === entries.length) allStarted.resolve()
      deferreds.get(id).promise.then((body) => {
        completionOrder.push(id)
        uRes.emit('data', Buffer.from(body))
        uRes.emit('end')
      })
    }),
  })

  const loadPromise = new Promise((resolve) => {
    instance.loadPluginParts(entries, makeMockReq(), { ip: '127.0.0.1', https: false }, null, null, (parts, _cookies, errCode) => {
      resolve({ parts, errCode })
    })
  })

  // Wait until all 4 workers have actually started before releasing in reverse order
  await allStarted.promise
  for (let i = entries.length - 1; i >= 0; i--) {
    deferreds.get(entries[i].id).resolve(`/* ${entries[i].id} */`)
    await new Promise((r) => setImmediate(r))
  }
  const { parts, errCode } = await loadPromise
  assert.equal(errCode, undefined)
  assert.deepEqual(completionOrder, ['p3', 'p2', 'p1', 'p0'], 'upstream fetches must actually complete in reverse order')
  assert.equal(parts.length, 4)
  assert.deepEqual(
    parts.map((buf) => buf.toString('utf8')),
    ['/* p0 */', '/* p1 */', '/* p2 */', '/* p3 */'],
    'output parts must preserve request order',
  )
  // With capacity=1, deterministic input-order putPluginPart (p0->p1->p2->p3) must retain ONLY p3
  assert.equal(instance.getPluginPart('p0', '00000000'), null, 'p0 must have been evicted')
  assert.equal(instance.getPluginPart('p1', '11111111'), null, 'p1 must have been evicted')
  assert.equal(instance.getPluginPart('p2', '22222222'), null, 'p2 must have been evicted')
  assert.ok(instance.getPluginPart('p3', '33333333'), 'p3 (last in input order) must be retained in capacity-1 cache')

  // Part B: exceeding 24 MiB aggregate budget immediately aborts in-flight siblings and returns too-large
  let abortedSiblings = 0
  const bigEntries = Array.from({ length: 6 }, (_, i) => ({
    id: `big${i}`,
    rev: `${i}`.repeat(8),
  }))
  const chunk6MiB = Buffer.alloc(6 * 1024 * 1024, 0x78)

  const big = createTestPluginParts({
    upstreamRequest: createFakeUpstream((opts, uReq, cb) => {
      const m = /^\/plugins\/\?\?([^/]+)\/client\.js/.exec(opts.path)
      const id = m[1]
      const uRes = new EventEmitter()
      uRes.statusCode = 200
      uRes.headers = { 'content-type': 'application/javascript' }
      uRes.resume = () => {}
      uRes.destroy = () => {}
      uReq._onAbort = () => { abortedSiblings += 1 }
      cb(uRes)
      if (id !== 'big5') {
        setImmediate(() => {
          if (!uReq.destroyed) {
            uRes.emit('data', chunk6MiB)
            uRes.emit('end')
          }
        })
      }
    }),
  })

  const overflowResult = await new Promise((resolve) => {
    big.instance.loadPluginParts(bigEntries, makeMockReq(), { ip: '127.0.0.1', https: false }, null, null, (p, _cookies, code) => {
      resolve({ parts: p, errCode: code })
    })
  })
  assert.equal(overflowResult.parts, null)
  assert.equal(overflowResult.errCode, 'too-large')
  assert.ok(abortedSiblings >= 1, 'in-flight sibling requests must be aborted on budget overflow')
  assert.equal(big.instance.getPluginPart('big0', '00000000'), null, 'failed batch must not write partial parts to cache')
})

test('loadPluginParts: outer AbortSignal cancels in-flight fetches and returns aborted', async () => {
  let abortedCount = 0
  const { instance } = createTestPluginParts({
    upstreamRequest: createFakeUpstream((_opts, uReq, cb) => {
      const uRes = new EventEmitter()
      uRes.statusCode = 200
      uRes.headers = { 'content-type': 'application/javascript' }
      uRes.resume = () => {}
      uRes.destroy = () => {}
      uReq._onAbort = () => { abortedCount += 1 }
      cb(uRes)
    }),
  })

  const ac = new AbortController()
  const entries = [
    { id: 'slowA', rev: 'aaaaaaaa' },
    { id: 'slowB', rev: 'bbbbbbbb' },
  ]
  const loadPromise = new Promise((resolve) => {
    instance.loadPluginParts(entries, makeMockReq(), { ip: '127.0.0.1', https: false }, null, ac.signal, (parts, _cookies, errCode) => {
      resolve({ parts, errCode })
    })
  })

  setImmediate(() => ac.abort())
  const { parts, errCode } = await loadPromise
  assert.equal(parts, null)
  assert.equal(errCode, 'aborted')
  assert.equal(abortedCount, 2)
})

test('pluginHashesHandler (M3): sliding pool commits putPluginPart in deterministic input order even when upstream completes in reverse', async () => {
  const entries = [
    { id: 'p0', rev: '00000000' },
    { id: 'p1', rev: '11111111' },
    { id: 'p2', rev: '22222222' },
    { id: 'p3', rev: '33333333' },
  ]
  const deferreds = new Map()
  for (const e of entries) deferreds.set(e.id, createDeferred())
  let startedCount = 0
  const allStarted = createDeferred()
  const completionOrder = []

  const { instance } = createTestPluginParts({
    partCacheMaxEntries: 1,
    upstreamRequest: createFakeUpstream((opts, _uReq, cb) => {
      const m = /^\/plugins\/\?\?([^/]+)\/client\.js/.exec(opts.path)
      const id = m[1]
      const uRes = new EventEmitter()
      uRes.statusCode = 200
      uRes.headers = { 'content-type': 'application/javascript' }
      uRes.resume = () => {}
      uRes.destroy = () => {}
      cb(uRes)
      startedCount += 1
      if (startedCount === entries.length) allStarted.resolve()
      deferreds.get(id).promise.then((body) => {
        completionOrder.push(id)
        uRes.emit('data', Buffer.from(body))
        uRes.emit('end')
      })
    }),
  })
  instance.setBootManifest(makeManifest('88888888', entries))

  const req = makeMockReq()
  req.url = '/lan-gate/plugin-hashes?rev=88888888'
  const res = makeMockRes()
  instance.pluginHashesHandler(req, res, { ip: '127.0.0.1', https: false }, null, null)

  await allStarted.promise
  for (let i = entries.length - 1; i >= 0; i--) {
    deferreds.get(entries[i].id).resolve(`/* hash-${entries[i].id} */`)
    await new Promise((r) => setImmediate(r))
  }
  await res.done
  assert.equal(res.statusCode, 200)
  assert.deepEqual(completionOrder, ['p3', 'p2', 'p1', 'p0'])
  const body = JSON.parse(res.body.toString('utf8'))
  assert.equal(body.ok, true)
  assert.deepEqual(Object.keys(body.hashes).sort(), ['p0', 'p1', 'p2', 'p3'])
  // Capacity=1 cache must retain ONLY p3 (last input index), proving deterministic input-order commits
  assert.equal(instance.getPluginPart('p0', '00000000'), null)
  assert.equal(instance.getPluginPart('p1', '11111111'), null)
  assert.equal(instance.getPluginPart('p2', '22222222'), null)
  assert.ok(instance.getPluginPart('p3', '33333333'))
})

test('pluginHashesHandler (R2-M1): slow head across multiple concurrency windows bounds pending buffers, publishes hashes immediately, and preserves deterministic tail commit', async () => {
  const total = 48
  const partSize = 64 * 1024
  const maxPendingBytes = 8 * partSize
  const entries = Array.from({ length: total }, (_, i) => ({
    id: `p${String(i).padStart(2, '0')}`,
    rev: i.toString(16).padStart(8, '0'),
  }))
  const headDeferred = createDeferred()
  let fastSettled = 0
  const allFastSettled = createDeferred()
  let peakPendingBytes = 0
  let peakPendingEntries = 0

  let instanceRef = null
  const { instance } = createTestPluginParts({
    partConcurrency: 16,
    partCacheMaxEntries: 8,
    partCacheMaxBytes: 32 * partSize,
    hashCommitBufferMaxBytes: maxPendingBytes,
    hashCommitBufferMaxEntries: 12,
    upstreamRequest: createFakeUpstream((opts, _uReq, cb) => {
      const m = /^\/plugins\/\?\?([^/]+)\/client\.js/.exec(opts.path)
      const id = m[1]
      const uRes = new EventEmitter()
      uRes.statusCode = 200
      uRes.headers = { 'content-type': 'application/javascript' }
      uRes.resume = () => {}
      uRes.destroy = () => {}
      cb(uRes)
      const payload = Buffer.alloc(partSize, id.charCodeAt(1) ^ id.charCodeAt(2))
      if (id === 'p00') {
        headDeferred.promise.then(() => {
          uRes.emit('data', payload)
          uRes.emit('end')
        })
      } else {
        setImmediate(() => {
          uRes.emit('data', payload)
          uRes.emit('end')
          setImmediate(() => {
            if (instanceRef) {
              const st = instanceRef.getHashCommitBufferStats()
              if (st.bytes > peakPendingBytes) peakPendingBytes = st.bytes
              if (st.entries > peakPendingEntries) peakPendingEntries = st.entries
            }
            fastSettled += 1
            if (fastSettled === total - 1) allFastSettled.resolve()
          })
        })
      }
    }),
  })
  instanceRef = instance
  instance.setBootManifest(makeManifest('99999999', entries))

  const req = makeMockReq()
  req.url = '/lan-gate/plugin-hashes?rev=99999999'
  const res = makeMockRes()
  instance.pluginHashesHandler(req, res, { ip: '127.0.0.1', https: false }, null, null)

  // All 47 fast parts across 3 concurrency windows must complete while p00 is still pending
  await allFastSettled.promise
  const midStats = instance.getHashCommitBufferStats()
  assert.ok(peakPendingBytes <= maxPendingBytes, `peak pending bytes (${peakPendingBytes}) must stay <= ${maxPendingBytes}`)
  assert.ok(midStats.bytes <= maxPendingBytes, `current pending bytes (${midStats.bytes}) must stay <= ${maxPendingBytes}`)
  assert.ok(peakPendingEntries <= 12, `peak pending entries (${peakPendingEntries}) must stay <= 12`)

  // Completed hashes must already be published in pluginContentHashCache before p00 finishes
  for (let i = 1; i < total; i++) {
    assert.ok(
      instance.getPluginContentHash(entries[i].id, entries[i].rev),
      `hash for completed ${entries[i].id} must be cached immediately while p00 is pending`,
    )
  }

  headDeferred.resolve()
  await res.done
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body.toString('utf8'))
  assert.equal(body.ok, true)
  assert.equal(Object.keys(body.hashes).length, total, 'response must include all 48 hashes')

  const afterStats = instance.getHashCommitBufferStats()
  assert.equal(afterStats.bytes, 0, 'pending commit buffer bytes must drain to 0 after completion')
  assert.equal(afterStats.entries, 0, 'pending commit buffer entries must drain to 0 after completion')

  // Deterministic tail commit: capacity-8 part cache must retain the last 8 entries (p40..p47)
  for (let i = 0; i < total - 8; i++) {
    assert.equal(instance.getPluginPart(entries[i].id, entries[i].rev), null, `${entries[i].id} should be evicted`)
  }
  for (let i = total - 8; i < total; i++) {
    assert.ok(instance.getPluginPart(entries[i].id, entries[i].rev), `${entries[i].id} (tail) must be retained`)
  }
})

test('pluginHashesHandler (R2-M1): overlapping requests reuse completed hashes, share pending buffer budget, and clean up on abort', async () => {
  const total = 32
  const partSize = 64 * 1024
  const entries = Array.from({ length: total }, (_, i) => ({
    id: `ov${String(i).padStart(2, '0')}`,
    rev: (0x1000 + i).toString(16).padStart(8, '0'),
  }))

  // Case A: staggered overlapping request arriving while p00 is still pending reuses all 31 completed hashes (33 fetches, not 64)
  let upstreamFetches = 0
  let fastCompleted = 0
  const allFastDone = createDeferred()
  const headDeferred = createDeferred()
  const staggered = createTestPluginParts({
    partConcurrency: 16,
    upstreamRequest: createFakeUpstream((opts, _uReq, cb) => {
      upstreamFetches += 1
      const m = /^\/plugins\/\?\?([^/]+)\/client\.js/.exec(opts.path)
      const id = m[1]
      const uRes = new EventEmitter()
      uRes.statusCode = 200
      uRes.headers = { 'content-type': 'application/javascript' }
      uRes.resume = () => {}
      uRes.destroy = () => {}
      cb(uRes)
      const payload = Buffer.alloc(partSize, id.charCodeAt(2) ^ id.charCodeAt(3))
      if (id === 'ov00') {
        headDeferred.promise.then(() => {
          uRes.emit('data', payload)
          uRes.emit('end')
        })
      } else {
        setImmediate(() => {
          uRes.emit('data', payload)
          uRes.emit('end')
          setImmediate(() => {
            fastCompleted += 1
            if (fastCompleted === total - 1) allFastDone.resolve()
          })
        })
      }
    }),
  })
  staggered.instance.setBootManifest(makeManifest('aaaa1111', entries))

  const req1 = makeMockReq()
  req1.url = '/lan-gate/plugin-hashes?rev=aaaa1111'
  const res1 = makeMockRes()
  staggered.instance.pluginHashesHandler(req1, res1, { ip: '127.0.0.1', https: false }, null, null)

  await allFastDone.promise
  assert.equal(upstreamFetches, total, 'first request fetches all 32 cold entries')

  // Second overlapping request arrives while ov00 is still pending
  const req2 = makeMockReq()
  req2.url = '/lan-gate/plugin-hashes?rev=aaaa1111'
  const res2 = makeMockRes()
  staggered.instance.pluginHashesHandler(req2, res2, { ip: '127.0.0.1', https: false }, null, null)

  // Give req2 a tick to dispatch its only missing entry (ov00)
  await new Promise((r) => setImmediate(r))
  headDeferred.resolve()

  await Promise.all([res1.done, res2.done])
  assert.equal(res1.statusCode, 200)
  assert.equal(res2.statusCode, 200)
  const body1 = JSON.parse(res1.body.toString('utf8'))
  const body2 = JSON.parse(res2.body.toString('utf8'))
  assert.deepEqual(body2.hashes, body1.hashes, 'overlapping requests must return identical hashes')
  assert.equal(Object.keys(body1.hashes).length, total)
  assert.equal(upstreamFetches, total + 1, 'second overlapping request must reuse 31 completed hashes and fetch only pending ov00 (33 total)')

  // Case B: 3 simultaneous cold requests share the global pending commit buffer budget
  const sharedCapBytes = 8 * partSize
  let peakSharedBytes = 0
  const sharedHeadDeferred = createDeferred()
  let sharedInstanceRef = null
  const concurrent = createTestPluginParts({
    partConcurrency: 16,
    hashCommitBufferMaxBytes: sharedCapBytes,
    hashCommitBufferMaxEntries: 16,
    upstreamRequest: createFakeUpstream((opts, _uReq, cb) => {
      const m = /^\/plugins\/\?\?([^/]+)\/client\.js/.exec(opts.path)
      const id = m[1]
      const uRes = new EventEmitter()
      uRes.statusCode = 200
      uRes.headers = { 'content-type': 'application/javascript' }
      uRes.resume = () => {}
      uRes.destroy = () => {}
      cb(uRes)
      const payload = Buffer.alloc(partSize, id.charCodeAt(2) ^ id.charCodeAt(3))
      if (id === 'ov00') {
        sharedHeadDeferred.promise.then(() => {
          uRes.emit('data', payload)
          uRes.emit('end')
        })
      } else {
        setImmediate(() => {
          uRes.emit('data', payload)
          uRes.emit('end')
          setImmediate(() => {
            if (sharedInstanceRef) {
              const b = sharedInstanceRef.getHashCommitBufferStats().bytes
              if (b > peakSharedBytes) peakSharedBytes = b
            }
          })
        })
      }
    }),
  })
  sharedInstanceRef = concurrent.instance
  concurrent.instance.setBootManifest(makeManifest('bbbb2222', entries))

  const concResponses = []
  for (let r = 0; r < 3; r++) {
    const req = makeMockReq()
    req.url = '/lan-gate/plugin-hashes?rev=bbbb2222'
    const res = makeMockRes()
    concurrent.instance.pluginHashesHandler(req, res, { ip: '127.0.0.1', https: false }, null, null)
    concResponses.push(res)
  }

  for (let tick = 0; tick < 10; tick++) {
    await new Promise((r) => setImmediate(r))
    const b = concurrent.instance.getHashCommitBufferStats().bytes
    if (b > peakSharedBytes) peakSharedBytes = b
  }
  assert.ok(peakSharedBytes <= sharedCapBytes, `3 concurrent requests must share pending buffer cap (${peakSharedBytes} <= ${sharedCapBytes})`)

  sharedHeadDeferred.resolve()
  await Promise.all(concResponses.map((r) => r.done))
  for (const r of concResponses) {
    assert.equal(r.statusCode, 200)
    assert.deepEqual(JSON.parse(r.body.toString('utf8')).hashes, body1.hashes)
  }
  assert.deepEqual(concurrent.instance.getHashCommitBufferStats(), {
    entries: 0,
    bytes: 0,
    maxEntries: 16,
    maxBytes: sharedCapBytes,
  })

  // Case C: aborting while pending buffers are held immediately releases pending bytes/entries
  const abortHead = createDeferred()
  let abortFastDoneCount = 0
  const abortFastReady = createDeferred()
  const abortCase = createTestPluginParts({
    partConcurrency: 16,
    hashCommitBufferMaxBytes: 16 * partSize,
    hashCommitBufferMaxEntries: 16,
    upstreamRequest: createFakeUpstream((opts, _uReq, cb) => {
      const m = /^\/plugins\/\?\?([^/]+)\/client\.js/.exec(opts.path)
      const id = m[1]
      const uRes = new EventEmitter()
      uRes.statusCode = 200
      uRes.headers = { 'content-type': 'application/javascript' }
      uRes.resume = () => {}
      uRes.destroy = () => {}
      cb(uRes)
      if (id === 'ov00') {
        abortHead.promise.then(() => {
          uRes.emit('data', Buffer.alloc(partSize, 1))
          uRes.emit('end')
        })
      } else {
        setImmediate(() => {
          uRes.emit('data', Buffer.alloc(partSize, 2))
          uRes.emit('end')
          setImmediate(() => {
            abortFastDoneCount += 1
            if (abortFastDoneCount === 8) abortFastReady.resolve()
          })
        })
      }
    }),
  })
  abortCase.instance.setBootManifest(makeManifest('cccc3333', entries.slice(0, 12)))
  const ac = new AbortController()
  const abortReq = makeMockReq()
  abortReq.url = '/lan-gate/plugin-hashes?rev=cccc3333'
  const abortRes = makeMockRes()
  abortCase.instance.pluginHashesHandler(abortReq, abortRes, { ip: '127.0.0.1', https: false }, null, ac.signal)

  await abortFastReady.promise
  assert.ok(abortCase.instance.getHashCommitBufferStats().bytes > 0)
  ac.abort()
  await abortRes.done
  assert.equal(abortCase.instance.getHashCommitBufferStats().bytes, 0, 'abort must release all pending buffer bytes')
  assert.equal(abortCase.instance.getHashCommitBufferStats().entries, 0, 'abort must release all pending buffer entries')
})

test('pluginHashesHandler (R3-M1): stale generation A->B->A cannot poison shared content hash or part cache across immediate publish, direct commit, and deferred commit', async () => {
  const entriesA = [
    { id: 'alpha', rev: 'aaaaaaaa' },
    { id: 'beta', rev: 'bbbbbbbb' },
  ]
  const entriesB = [
    { id: 'gamma', rev: 'cccccccc' },
  ]
  const manifestA = makeManifest('1111aaaa', entriesA)
  const manifestB = makeManifest('2222bbbb', entriesB)

  // Case 1: Exact A->B->A disconnect scenario (immediate publish guard)
  // Gen 1 blocks alpha and keeps beta in-flight; manifest switches A->B->A; Gen 3 caches new bodies;
  // Gen 1 beta returns old body and Gen 1 disconnects. Subsequent /plugin-hashes & combo must serve Gen 3 hash + body.
  {
    const oldAlpha = Buffer.from('/* old-alpha-gen1 */', 'utf8')
    const oldBeta = Buffer.from('/* old-beta-gen1 */', 'utf8')
    const newAlpha = Buffer.from('/* new-alpha-gen3-content */', 'utf8')
    const newBeta = Buffer.from('/* new-beta-gen3-content */', 'utf8')
    const oldBetaHash = pluginPartsMod.computePluginContentHash('beta', oldBeta)
    const newAlphaHash = pluginPartsMod.computePluginContentHash('alpha', newAlpha)
    const newBetaHash = pluginPartsMod.computePluginContentHash('beta', newBeta)
    assert.notEqual(oldBetaHash, newBetaHash)

    let phase = 'gen1'
    const gen1AlphaDeferred = createDeferred()
    const gen1BetaDeferred = createDeferred()
    let gen1Started = 0
    const gen1AllStarted = createDeferred()

    const { instance } = createTestPluginParts({
      upstreamRequest: createFakeUpstream((opts, _uReq, cb) => {
        const m = /^\/plugins\/\?\?([^/]+)\/client\.js/.exec(opts.path)
        const id = m[1]
        const uRes = new EventEmitter()
        uRes.statusCode = 200
        uRes.headers = { 'content-type': 'application/javascript' }
        uRes.resume = () => {}
        uRes.destroy = () => {}
        cb(uRes)
        if (phase === 'gen1') {
          gen1Started += 1
          if (gen1Started === 2) gen1AllStarted.resolve()
          const d = id === 'alpha' ? gen1AlphaDeferred : gen1BetaDeferred
          d.promise.then((buf) => {
            if (!buf) return
            uRes.emit('data', buf)
            uRes.emit('end')
          })
          return
        }
        const buf = id === 'alpha' ? newAlpha : newBeta
        setImmediate(() => {
          uRes.emit('data', buf)
          uRes.emit('end')
        })
      }),
    })

    instance.setBootManifest(manifestA) // Gen 1
    const ac1 = new AbortController()
    const req1 = makeMockReq()
    req1.url = '/lan-gate/plugin-hashes?rev=1111aaaa'
    const res1 = makeMockRes()
    instance.pluginHashesHandler(req1, res1, { ip: '127.0.0.1', https: false }, null, ac1.signal)
    await gen1AllStarted.promise

    // Switch A -> B -> A (Gen 2 -> Gen 3)
    phase = 'gen3'
    instance.setBootManifest(manifestB)
    instance.setBootManifest(manifestA)

    // Gen 3 completes and caches new bodies & hashes
    const req3 = makeMockReq()
    req3.url = '/lan-gate/plugin-hashes?rev=1111aaaa'
    const res3 = makeMockRes()
    instance.pluginHashesHandler(req3, res3, { ip: '127.0.0.1', https: false }, null, null)
    await res3.done
    assert.equal(res3.statusCode, 200)
    assert.deepEqual(JSON.parse(res3.body.toString('utf8')).hashes, {
      alpha: newAlphaHash,
      beta: newBetaHash,
    })

    // Gen 1's beta returns OLD body out-of-order while alpha is still blocked, then Gen 1 disconnects
    gen1BetaDeferred.resolve(oldBeta)
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    ac1.abort()
    gen1AlphaDeferred.resolve(null)
    await res1.done

    // Shared caches must NOT be overwritten by Gen 1's stale hash/body
    assert.equal(instance.getPluginContentHash('beta', 'bbbbbbbb'), newBetaHash, 'stale Gen 1 immediate publish must not overwrite Gen 3 hash')
    assert.equal(instance.getPluginPart('beta', 'bbbbbbbb').toString('utf8'), newBeta.toString('utf8'))
    assert.equal(instance.getHashCommitBufferStats().bytes, 0)
    assert.equal(instance.getHashCommitBufferStats().entries, 0)

    // Subsequent /plugin-hashes must return Gen 3 hashes
    const reqCheck = makeMockReq()
    reqCheck.url = '/lan-gate/plugin-hashes?rev=1111aaaa'
    const resCheck = makeMockRes()
    instance.pluginHashesHandler(reqCheck, resCheck, { ip: '127.0.0.1', https: false }, null, null)
    await resCheck.done
    assert.equal(resCheck.statusCode, 200)
    assert.deepEqual(JSON.parse(resCheck.body.toString('utf8')).hashes, {
      alpha: newAlphaHash,
      beta: newBetaHash,
    })

    // Subsequent combo response must have matching X-DSH-Part-Hashes and body for Gen 3
    const comboReq = makeMockReq({ headers: { 'accept-encoding': 'identity' } })
    comboReq.url = '/plugins/??alpha/client.js,beta/client.js&rev=1111aaaa'
    const comboRes = makeMockRes()
    instance.handlePluginComboRequest(comboReq, comboRes, { ip: '127.0.0.1', https: false }, null, () => {
      throw new Error('unexpected fallback')
    }, null)
    await comboRes.done
    assert.equal(comboRes.statusCode, 200)
    assert.equal(comboRes.headers['X-DSH-Part-Hashes'], `${newAlphaHash},${newBetaHash}`)
    assert.equal(comboRes.body.toString('utf8'), `${newAlpha.toString('utf8')}\n;\n${newBeta.toString('utf8')}`)
  }

  // Case 2: Direct commit (idx === nextCommitIdx) and Deferred commit (buffered before switch, flushed after switch)
  {
    const oldAlpha = Buffer.from('/* old-alpha-direct */', 'utf8')
    const oldBeta = Buffer.from('/* old-beta-deferred */', 'utf8')
    const newAlpha = Buffer.from('/* new-alpha-gen3 */', 'utf8')
    const newBeta = Buffer.from('/* new-beta-gen3 */', 'utf8')
    const oldAlphaHash = pluginPartsMod.computePluginContentHash('alpha', oldAlpha)
    const oldBetaHash = pluginPartsMod.computePluginContentHash('beta', oldBeta)
    const newAlphaHash = pluginPartsMod.computePluginContentHash('alpha', newAlpha)
    const newBetaHash = pluginPartsMod.computePluginContentHash('beta', newBeta)

    let phase = 'gen1'
    const gen1AlphaDeferred = createDeferred()
    const gen1BetaBuffered = createDeferred()

    const { instance } = createTestPluginParts({
      upstreamRequest: createFakeUpstream((opts, _uReq, cb) => {
        const m = /^\/plugins\/\?\?([^/]+)\/client\.js/.exec(opts.path)
        const id = m[1]
        const uRes = new EventEmitter()
        uRes.statusCode = 200
        uRes.headers = { 'content-type': 'application/javascript' }
        uRes.resume = () => {}
        uRes.destroy = () => {}
        cb(uRes)
        if (phase === 'gen1') {
          if (id === 'beta') {
            setImmediate(() => {
              uRes.emit('data', oldBeta)
              uRes.emit('end')
              setImmediate(() => gen1BetaBuffered.resolve())
            })
          } else {
            gen1AlphaDeferred.promise.then((buf) => {
              uRes.emit('data', buf)
              uRes.emit('end')
            })
          }
          return
        }
        const buf = id === 'alpha' ? newAlpha : newBeta
        setImmediate(() => {
          uRes.emit('data', buf)
          uRes.emit('end')
        })
      }),
    })

    instance.setBootManifest(manifestA) // Gen 1
    const req1 = makeMockReq()
    req1.url = '/lan-gate/plugin-hashes?rev=1111aaaa'
    const res1 = makeMockRes()
    instance.pluginHashesHandler(req1, res1, { ip: '127.0.0.1', https: false }, null, null)

    // Wait until Gen 1 beta settles and is buffered in settledByIdx BEFORE manifest switch
    await gen1BetaBuffered.promise
    assert.equal(instance.getHashCommitBufferStats().entries, 1)

    // Switch A -> B -> A (Gen 2 -> Gen 3), and populate Gen 3 caches directly via putPluginPart (simulating Gen 3 load)
    phase = 'gen3'
    instance.setBootManifest(manifestB)
    instance.setBootManifest(manifestA)
    instance.putPluginPart('alpha', 'aaaaaaaa', newAlpha, newAlphaHash)
    instance.putPluginPart('beta', 'bbbbbbbb', newBeta, newBetaHash)

    // Now Gen 1 alpha resolves (direct commit path idx===0) AND flushes buffered Gen 1 beta (deferred commit path)
    gen1AlphaDeferred.resolve(oldAlpha)
    await res1.done
    assert.equal(res1.statusCode, 200)
    assert.deepEqual(JSON.parse(res1.body.toString('utf8')).hashes, {
      alpha: oldAlphaHash,
      beta: oldBetaHash,
    }, 'stale Gen 1 request may complete its own response with its fetched hashes')

    // Neither direct commit (alpha) nor deferred flush (beta) may overwrite Gen 3's cached parts or hashes
    assert.equal(instance.getPluginContentHash('alpha', 'aaaaaaaa'), newAlphaHash, 'stale direct commit must not overwrite Gen 3 alpha hash')
    assert.equal(instance.getPluginPart('alpha', 'aaaaaaaa').toString('utf8'), newAlpha.toString('utf8'), 'stale direct commit must not overwrite Gen 3 alpha part')
    assert.equal(instance.getPluginContentHash('beta', 'bbbbbbbb'), newBetaHash, 'stale deferred commit must not overwrite Gen 3 beta hash')
    assert.equal(instance.getPluginPart('beta', 'bbbbbbbb').toString('utf8'), newBeta.toString('utf8'), 'stale deferred commit must not overwrite Gen 3 beta part')
    assert.equal(instance.getHashCommitBufferStats().bytes, 0)
    assert.equal(instance.getHashCommitBufferStats().entries, 0)
  }

  // Case 3: Pre-switch immediate hash publish (body buffered, not yet committed) -> A->B->A + Gen 1 disconnect
  // -> Gen 3 requests /lan-gate/plugin-hashes FIRST via real handler, THEN requests combo via real handler.
  // Gen 3 must NOT reuse Gen 1's uncommitted content hash across generation switch.
  {
    const oldBeta = Buffer.from('/* old-beta-pre-switch-uncommitted */', 'utf8')
    const newAlpha = Buffer.from('/* new-alpha-gen3-real-order */', 'utf8')
    const newBeta = Buffer.from('/* new-beta-gen3-real-order */', 'utf8')
    const oldBetaHash = pluginPartsMod.computePluginContentHash('beta', oldBeta)
    const newAlphaHash = pluginPartsMod.computePluginContentHash('alpha', newAlpha)
    const newBetaHash = pluginPartsMod.computePluginContentHash('beta', newBeta)
    assert.notEqual(oldBetaHash, newBetaHash)

    let phase = 'gen1'
    const gen1AlphaDeferred = createDeferred()
    const gen1BetaSettled = createDeferred()
    const gen3FetchedIds = []

    const { instance } = createTestPluginParts({
      upstreamRequest: createFakeUpstream((opts, _uReq, cb) => {
        const m = /^\/plugins\/\?\?([^/]+)\/client\.js/.exec(opts.path)
        const id = m[1]
        const uRes = new EventEmitter()
        uRes.statusCode = 200
        uRes.headers = { 'content-type': 'application/javascript' }
        uRes.resume = () => {}
        uRes.destroy = () => {}
        cb(uRes)
        if (phase === 'gen1') {
          if (id === 'beta') {
            setImmediate(() => {
              uRes.emit('data', oldBeta)
              uRes.emit('end')
              setImmediate(() => gen1BetaSettled.resolve())
            })
          } else {
            gen1AlphaDeferred.promise.then((buf) => {
              if (!buf) return
              uRes.emit('data', buf)
              uRes.emit('end')
            })
          }
          return
        }
        gen3FetchedIds.push(id)
        const buf = id === 'alpha' ? newAlpha : newBeta
        setImmediate(() => {
          uRes.emit('data', buf)
          uRes.emit('end')
        })
      }),
    })

    instance.setBootManifest(manifestA) // Gen 1
    const ac1 = new AbortController()
    const req1 = makeMockReq()
    req1.url = '/lan-gate/plugin-hashes?rev=1111aaaa'
    const res1 = makeMockRes()
    instance.pluginHashesHandler(req1, res1, { ip: '127.0.0.1', https: false }, null, ac1.signal)

    // Wait until Gen 1 beta completes and legitimately publishes oldBetaHash BEFORE manifest switch
    await gen1BetaSettled.promise
    assert.equal(instance.getPluginContentHash('beta', 'bbbbbbbb'), oldBetaHash, 'Gen 1 beta hash should be published before switch')
    assert.equal(instance.getPluginPart('beta', 'bbbbbbbb'), null, 'Gen 1 beta body must remain uncommitted while alpha is blocked')
    assert.equal(instance.getHashCommitBufferStats().entries, 1)

    // Switch A -> B -> A (Gen 2 -> Gen 3) and disconnect Gen 1
    phase = 'gen3'
    instance.setBootManifest(manifestB)
    instance.setBootManifest(manifestA)
    ac1.abort()
    gen1AlphaDeferred.resolve(null)
    await res1.done

    assert.equal(instance.getPluginContentHash('beta', 'bbbbbbbb'), null, 'Gen 1 uncommitted content hash must be invalidated across A->B->A switch')
    assert.equal(instance.getHashCommitBufferStats().bytes, 0)
    assert.equal(instance.getHashCommitBufferStats().entries, 0)

    // Gen 3 FIRST requests /lan-gate/plugin-hashes via real handler
    const req3Hashes = makeMockReq()
    req3Hashes.url = '/lan-gate/plugin-hashes?rev=1111aaaa'
    const res3Hashes = makeMockRes()
    instance.pluginHashesHandler(req3Hashes, res3Hashes, { ip: '127.0.0.1', https: false }, null, null)
    await res3Hashes.done
    assert.equal(res3Hashes.statusCode, 200)
    const hashesPayload = JSON.parse(res3Hashes.body.toString('utf8'))
    assert.deepEqual(hashesPayload.hashes, {
      alpha: newAlphaHash,
      beta: newBetaHash,
    }, 'Gen 3 /lan-gate/plugin-hashes must fetch fresh beta instead of reusing Gen 1 hash')
    assert.ok(gen3FetchedIds.includes('alpha') && gen3FetchedIds.includes('beta'), 'Gen 3 must fetch both alpha and beta from upstream')

    // Gen 3 THEN requests combo via real handler
    const comboReq = makeMockReq({ headers: { 'accept-encoding': 'identity' } })
    comboReq.url = '/plugins/??alpha/client.js,beta/client.js&rev=1111aaaa'
    const comboRes = makeMockRes()
    instance.handlePluginComboRequest(comboReq, comboRes, { ip: '127.0.0.1', https: false }, null, () => {
      throw new Error('unexpected fallback')
    }, null)
    await comboRes.done
    assert.equal(comboRes.statusCode, 200)
    assert.equal(comboRes.headers['X-DSH-Part-Hashes'], `${newAlphaHash},${newBetaHash}`)
    const bodyParts = comboRes.body.toString('utf8').split('\n;\n')
    assert.equal(bodyParts.length, 2)
    assert.equal(pluginPartsMod.computePluginContentHash('alpha', Buffer.from(bodyParts[0], 'utf8')), hashesPayload.hashes.alpha)
    assert.equal(pluginPartsMod.computePluginContentHash('beta', Buffer.from(bodyParts[1], 'utf8')), hashesPayload.hashes.beta)
  }
})

test('fs-atomic-core (M5): loops on short fs.writeSync and aborts safely without replacing target on zero-progress write', (t) => {
  const cleanup = createCleanupStack(t)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-fs-atomic-short-write-'))
  cleanup.rmTempDir(tmpDir)

  const origWriteSync = fs.writeSync
  cleanup.add(() => { fs.writeSync = origWriteSync })

  // 1. Short writes (3 bytes per call) for an 11-byte JSON string must loop until fully written
  const jsonFile = path.join(tmpDir, 'state.json')
  let jsonWriteCalls = 0
  fs.writeSync = (fd, buffer, offset = 0, length = buffer.length, position = null) => {
    jsonWriteCalls += 1
    const chunkLen = Math.min(3, length)
    return origWriteSync(fd, buffer, offset, chunkLen, position)
  }
  fsAtomicCore.atomicWriteFileSync(jsonFile, '{"a":12345}', { mode: 0o600 })
  assert.equal(jsonWriteCalls, 4, '11-byte payload at 3 bytes/call requires 4 writeSync calls')
  assert.equal(fs.readFileSync(jsonFile, 'utf8'), '{"a":12345}')

  // 2. Short writes (2 bytes per call) for a 6-byte Buffer must loop until fully written
  const binFile = path.join(tmpDir, 'key.bin')
  let binWriteCalls = 0
  fs.writeSync = (fd, buffer, offset = 0, length = buffer.length, position = null) => {
    binWriteCalls += 1
    const chunkLen = Math.min(2, length)
    return origWriteSync(fd, buffer, offset, chunkLen, position)
  }
  const binPayload = Buffer.from([10, 20, 30, 40, 50, 60])
  fsAtomicCore.atomicWriteFileSync(binFile, binPayload, { mode: 0o600 })
  assert.equal(binWriteCalls, 3)
  assert.deepEqual(fs.readFileSync(binFile), binPayload)

  // 3. Zero-progress write after partial progress must throw, remove temp file, and preserve original target
  fs.writeSync = origWriteSync
  fs.writeFileSync(jsonFile, '{"original":true}', 'utf8')
  let zeroCalls = 0
  fs.writeSync = (fd, buffer, offset = 0, length = buffer.length, position = null) => {
    zeroCalls += 1
    if (zeroCalls === 1) return origWriteSync(fd, buffer, offset, Math.min(3, length), position)
    return 0
  }
  assert.throws(
    () => fsAtomicCore.atomicWriteFileSync(jsonFile, '{"corrupted":false}', { mode: 0o600 }),
    { code: 'EIO' },
  )
  fs.writeSync = origWriteSync
  assert.equal(fs.readFileSync(jsonFile, 'utf8'), '{"original":true}', 'original file must remain untouched')
  const leftovers = fs.readdirSync(tmpDir).filter((name) => name.includes('.tmp.'))
  assert.deepEqual(leftovers, [], 'failed atomic write must clean up temporary file')
})

// ---------------------------------------------------------------------------
// 4. End-to-end live lan-gate-server.cjs HTTP test for combo & delta caching
// ---------------------------------------------------------------------------

function httpRequest(port, reqPath, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method: options.method || 'GET',
      headers: options.headers || {},
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }))
    })
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}

test('e2e lan-gate-server.cjs: /plugins/?? combo cache serves repeat requests with 0 upstream fetches and /pwa/plugin-delta returns pre-compressed gzip', async (t) => {
  const cleanup = createCleanupStack(t)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-combo-cache-e2e-'))
  cleanup.rmTempDir(tmpDir)

  const pluginPayloads = {
    'alpha': 'window.__alpha = "' + 'A'.repeat(2000) + '";\n',
    'beta': 'window.__beta = "' + 'B'.repeat(2000) + '";\n',
  }
  const bootGraph = {
    rev: 'deadbeef01',
    entries: [
      { id: 'alpha', rev: 'aaaaaaaa', url: '/plugins/??alpha/client.js&rev=aaaaaaaa' },
      { id: 'beta', rev: 'bbbbbbbb', url: '/plugins/??beta/client.js&rev=bbbbbbbb' },
    ],
    batches: [
      {
        rev: 'deadbeef01',
        url: '/plugins/??alpha/client.js,beta/client.js&rev=deadbeef01',
        entries: ['alpha', 'beta'],
      },
    ],
  }
  let upstreamPluginFetches = 0

  const upstream = http.createServer((req, res) => {
    if (req.url === '/') {
      const html = '<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(bootGraph) + '</script></head><body><div id="root"></div></body></html>'
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
      return
    }
    const m = /^\/plugins\/\?\?([^/]+)\/client\.js/.exec(req.url || '')
    if (m && pluginPayloads[m[1]]) {
      upstreamPluginFetches += 1
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end(pluginPayloads[m[1]])
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  upstream.keepAliveTimeout = 0
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstream.address().port
  cleanup.add(() => closeServerGracefully(upstream))

  const gzipLogPath = path.join(tmpDir, 'combo-gzip-log.jsonl')
  const preloadPath = path.join(tmpDir, 'gzip-spy-preload.cjs')
  fs.writeFileSync(preloadPath, [
    "'use strict'",
    "const fs = require('node:fs')",
    "const zlib = require('node:zlib')",
    "const logPath = process.env.ZR_TEST_GZIP_LOG",
    "const origGzip = zlib.gzip",
    "zlib.gzip = function wrappedGzip(buf, opts, cb) {",
    "  const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '')",
    "  if (logPath && text.includes('window.__alpha') && text.includes('window.__beta')) {",
    "    const level = opts && typeof opts === 'object' ? opts.level : null",
    "    fs.appendFileSync(logPath, JSON.stringify({ len: Buffer.byteLength(text, 'utf8'), level }) + '\\n')",
    "  }",
    "  return origGzip.apply(this, arguments)",
    "}",
  ].join('\n'), 'utf8')

  const readTargetGzipEvents = () => {
    if (!fs.existsSync(gzipLogPath)) return []
    return fs.readFileSync(gzipLogPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  }

  const child = spawn(process.execPath, ['-r', preloadPath, path.join(ROOT, 'lan-gate-server.cjs')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      DSH_HOME: tmpDir,
      LAN_GATE_PORT: '0',
      LAN_GATE_TARGET_PORT: String(upstreamPort),
      LAN_GATE_TARGET_HOST: '127.0.0.1',
      LAN_GATE_BIND: '127.0.0.1',
      ZR_TEST_GZIP_LOG: gzipLogPath,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  cleanup.add(() => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve()
    child.once('exit', () => resolve())
    child.kill('SIGTERM')
  }))

  const gwPort = await new Promise((resolve, reject) => {
    let buf = ''
    let errBuf = ''
    const onData = (chunk) => {
      buf += chunk.toString('utf8')
      const m = /listening on [^:\s]+:(\d+)/i.exec(buf)
      if (m) {
        child.stdout.off('data', onData)
        resolve(Number(m[1]))
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', (chunk) => { errBuf += chunk.toString('utf8') })
    child.once('exit', (code) => reject(new Error(`gateway exited early (${code}): ${buf} ${errBuf}`)))
  })

  // 1. Prime bootManifest by fetching /
  const indexRes = await httpRequest(gwPort, '/', { headers: { accept: 'text/html' } })
  assert.equal(indexRes.status, 200)

  // 2. First combo request: fetches alpha & beta once from upstream
  const comboUrl = '/plugins/??alpha/client.js,beta/client.js&rev=deadbeef01'
  const combo1 = await httpRequest(gwPort, comboUrl, { headers: { 'accept-encoding': 'gzip' } })
  assert.equal(combo1.status, 200)
  assert.equal(combo1.headers['content-encoding'], 'gzip')
  assert.equal(combo1.headers['vary'], 'Accept-Encoding')
  assert.equal(upstreamPluginFetches, 2)
  const rawCombo1 = zlib.gunzipSync(combo1.body).toString('utf8')
  assert.ok(rawCombo1.includes('window.__alpha'))
  assert.ok(rawCombo1.includes('window.__beta'))
  assert.equal(readTargetGzipEvents().length, 1, 'cold combo request must gzip the target bundle exactly once')
  assert.equal(readTargetGzipEvents()[0].level, 4)

  // 3. Second combo request: hits pre-compressed combo cache with 0 upstream fetches and 0 extra gzip calls
  const combo2 = await httpRequest(gwPort, comboUrl, { headers: { 'accept-encoding': 'gzip' } })
  assert.equal(combo2.status, 200)
  assert.equal(combo2.headers['content-encoding'], 'gzip')
  assert.equal(upstreamPluginFetches, 2, 'second combo request must hit cache without upstream fetches')
  assert.deepEqual(combo2.body, combo1.body)
  assert.equal(readTargetGzipEvents().length, 1, 'second GET combo request must reuse pre-compressed cache without calling zlib.gzip again')

  // 4. Delta request for ['alpha', 'beta'] reuses the same pre-compressed combo cache entry across routes
  const deltaRes = await httpRequest(gwPort, '/lan-gate/plugin-delta', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept-encoding': 'gzip',
      origin: `http://127.0.0.1:${gwPort}`,
    },
    body: JSON.stringify([
      { id: 'alpha', rev: 'aaaaaaaa' },
      { id: 'beta', rev: 'bbbbbbbb' },
    ]),
  })
  assert.equal(deltaRes.status, 200)
  assert.equal(deltaRes.headers['content-encoding'], 'gzip')
  assert.equal(deltaRes.headers['vary'], 'Accept-Encoding')
  assert.ok(deltaRes.headers['x-dsh-part-meta'])
  assert.ok(deltaRes.headers['x-dsh-part-lengths'])
  assert.ok(deltaRes.headers['x-dsh-part-hashes'])
  assert.equal(upstreamPluginFetches, 2)
  assert.deepEqual(deltaRes.body, combo1.body, 'delta route must return the exact pre-compressed cached buffer')
  assert.deepEqual(zlib.gunzipSync(deltaRes.body).toString('utf8'), rawCombo1)
  assert.equal(readTargetGzipEvents().length, 1, 'delta request must hit pre-compressed combo cache across routes with 0 extra gzip calls')
})
