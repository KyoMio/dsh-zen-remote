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
  // Part A: deterministic order even when upstream completes in reverse order
  const deferreds = new Map()
  const entries = [
    { id: 'p0', rev: '00000000' },
    { id: 'p1', rev: '11111111' },
    { id: 'p2', rev: '22222222' },
    { id: 'p3', rev: '33333333' },
  ]
  for (const e of entries) deferreds.set(e.id, createDeferred())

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
      deferreds.get(id).promise.then((body) => {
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

  // Resolve in reverse order: p3, p2, p1, p0
  for (let i = entries.length - 1; i >= 0; i--) {
    deferreds.get(entries[i].id).resolve(`/* ${entries[i].id} */`)
  }
  const { parts, errCode } = await loadPromise
  assert.equal(errCode, undefined)
  assert.equal(parts.length, 4)
  assert.deepEqual(
    parts.map((buf) => buf.toString('utf8')),
    ['/* p0 */', '/* p1 */', '/* p2 */', '/* p3 */'],
    'output parts must preserve request order',
  )
  for (const e of entries) {
    assert.ok(instance.getPluginPart(e.id, e.rev), `part ${e.id} must be cached`)
  }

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

  const child = spawn(process.execPath, [path.join(ROOT, 'lan-gate-server.cjs')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      DSH_HOME: tmpDir,
      LAN_GATE_PORT: '0',
      LAN_GATE_TARGET_PORT: String(upstreamPort),
      LAN_GATE_TARGET_HOST: '127.0.0.1',
      LAN_GATE_BIND: '127.0.0.1',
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

  // 3. Second combo request: hits pre-compressed combo cache with 0 upstream fetches
  const combo2 = await httpRequest(gwPort, comboUrl, { headers: { 'accept-encoding': 'gzip' } })
  assert.equal(combo2.status, 200)
  assert.equal(combo2.headers['content-encoding'], 'gzip')
  assert.equal(upstreamPluginFetches, 2, 'second combo request must hit cache without upstream fetches')
  assert.deepEqual(combo2.body, combo1.body)

  // 4. Delta request for ['alpha', 'beta'] reuses cached parts and returns gzipped bundle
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
  assert.deepEqual(zlib.gunzipSync(deltaRes.body).toString('utf8'), rawCombo1)
})
