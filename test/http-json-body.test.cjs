'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { readJsonObjectBody } = require('../lib/http-json-body.js')
const { readBodyOrRespond } = require('../lib/relay/http-helpers.js')

function makeStreamReq(chunks, headers = {}) {
  const stream = new PassThrough()
  stream.headers = headers
  queueMicrotask(() => {
    for (const chunk of chunks) {
      stream.write(chunk)
    }
    stream.end()
  })
  return stream
}

function makeFakeRes() {
  const headers = new Map()
  const bodyChunks = []
  return Object.assign(new EventEmitter(), {
    statusCode: 0,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(name, value) { headers.set(name.toLowerCase(), value) },
    getHeader(name) { return headers.get(name.toLowerCase()) },
    writeHead(code) { this.statusCode = code; this.headersSent = true; return this },
    end(chunk) {
      if (chunk !== undefined) bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      this.writableEnded = true
      this.emit('finish')
    },
    json() { return JSON.parse(Buffer.concat(bodyChunks).toString('utf8')) },
  })
}

test('readJsonObjectBody: 1 MiB zero-bytes drain mode parses valid objects and enforces empty/whitespace differences', async () => {
  const opts = { maxBytes: 1024 * 1024, emptyBodyMode: 'zero-bytes', oversizeMode: 'drain' }

  const valid = await readJsonObjectBody(makeStreamReq([Buffer.from('{"a":1}')]), opts)
  assert.deepEqual(valid, { kind: 'ok', body: { a: 1 } })

  const empty = await readJsonObjectBody(makeStreamReq([]), opts)
  assert.deepEqual(empty, { kind: 'ok', body: {} })

  const whitespace = await readJsonObjectBody(makeStreamReq([Buffer.from('  \n\t ')]), opts)
  assert.deepEqual(whitespace, { kind: 'invalid', reason: 'syntax' })

  const syntaxErr = await readJsonObjectBody(makeStreamReq([Buffer.from('{bad')]), opts)
  assert.deepEqual(syntaxErr, { kind: 'invalid', reason: 'syntax' })

  for (const raw of ['[]', 'null', '42', '"hello"', 'true']) {
    const res = await readJsonObjectBody(makeStreamReq([Buffer.from(raw)]), opts)
    assert.deepEqual(res, { kind: 'invalid', reason: 'not-object' }, `expected not-object for ${raw}`)
  }
})

test('readJsonObjectBody: drain mode drains stream on declared and chunked oversize before resolving too-large', async () => {
  const opts = { maxBytes: 16, emptyBodyMode: 'zero-bytes', oversizeMode: 'drain' }

  let declaredEnded = false
  const declaredReq = new PassThrough()
  declaredReq.headers = { 'content-length': '64' }
  declaredReq.on('end', () => { declaredEnded = true })
  const declaredPending = readJsonObjectBody(declaredReq, opts)
  declaredReq.write(Buffer.alloc(32, 0x61))
  declaredReq.write(Buffer.alloc(32, 0x62))
  declaredReq.end()
  const declaredRes = await declaredPending
  assert.deepEqual(declaredRes, { kind: 'too-large' })
  assert.equal(declaredEnded, true, 'drain mode must consume stream to end before resolving')

  let chunkedEnded = false
  const chunkedReq = new PassThrough()
  chunkedReq.headers = {}
  chunkedReq.on('end', () => { chunkedEnded = true })
  const chunkedPending = readJsonObjectBody(chunkedReq, opts)
  chunkedReq.write(Buffer.alloc(10, 0x61))
  chunkedReq.write(Buffer.alloc(10, 0x62))
  chunkedReq.write(Buffer.alloc(10, 0x63))
  chunkedReq.end()
  const chunkedRes = await chunkedPending
  assert.deepEqual(chunkedRes, { kind: 'too-large' })
  assert.equal(chunkedEnded, true, 'chunked drain mode must consume remaining chunks to end')
})

test('readJsonObjectBody: 16 KiB trimmed-whitespace abort mode accepts whitespace and aborts immediately on oversize', async () => {
  const opts = { maxBytes: 16 * 1024, emptyBodyMode: 'trimmed-whitespace', oversizeMode: 'abort' }

  const empty = await readJsonObjectBody(makeStreamReq([]), opts)
  assert.deepEqual(empty, { kind: 'ok', body: {} })

  const whitespace = await readJsonObjectBody(makeStreamReq([Buffer.from('  \n\t ')]), opts)
  assert.deepEqual(whitespace, { kind: 'ok', body: {} })

  // Declared oversize returns immediately without waiting for body bytes or end.
  const declaredReq = new PassThrough()
  declaredReq.headers = { 'content-length': String(16 * 1024 + 1) }
  const declaredRes = await readJsonObjectBody(declaredReq, opts)
  assert.deepEqual(declaredRes, { kind: 'too-large' })

  // Chunked oversize aborts immediately once cap is crossed without needing end.
  const chunkedReq = new PassThrough()
  chunkedReq.headers = {}
  const chunkedPending = readJsonObjectBody(chunkedReq, opts)
  chunkedReq.write(Buffer.alloc(10 * 1024, 0x61))
  chunkedReq.write(Buffer.alloc(10 * 1024, 0x62))
  const chunkedRes = await chunkedPending
  assert.deepEqual(chunkedRes, { kind: 'too-large' })
})

test('readJsonObjectBody: rejects oversized Content-Length beyond MAX_SAFE_INTEGER and reports stream errors/abrupt close', async () => {
  const opts = { maxBytes: 16, emptyBodyMode: 'trimmed-whitespace', oversizeMode: 'abort' }

  // Pure-digit Content-Length exceeding Number.MAX_SAFE_INTEGER must still trigger early too-large rejection.
  const hugeHeader = await readJsonObjectBody(
    makeStreamReq([Buffer.from('{"ok":true}')], { 'content-length': '10000000000000000' }),
    opts,
  )
  assert.deepEqual(hugeHeader, { kind: 'too-large' })

  const hugeHeaderDrain = await readJsonObjectBody(
    makeStreamReq([Buffer.from('{"ok":true}')], { 'content-length': '999999999999999999999999' }),
    { maxBytes: 16, emptyBodyMode: 'zero-bytes', oversizeMode: 'drain' },
  )
  assert.deepEqual(hugeHeaderDrain, { kind: 'too-large' })

  // Non-integer Content-Length falls through to streaming cap.
  const malformedHeader = await readJsonObjectBody(
    makeStreamReq([Buffer.from('{"ok":true}')], { 'content-length': 'not-a-number' }),
    opts,
  )
  assert.deepEqual(malformedHeader, { kind: 'ok', body: { ok: true } })

  // Stream error in abort mode.
  const errReqAbort = new PassThrough()
  errReqAbort.headers = {}
  const pendingAbort = readJsonObjectBody(errReqAbort, opts)
  errReqAbort.destroy(new Error('socket reset'))
  assert.deepEqual(await pendingAbort, { kind: 'invalid', reason: 'stream-error' })

  // Stream error in drain mode.
  const errReqDrain = new PassThrough()
  errReqDrain.headers = {}
  const pendingDrain = readJsonObjectBody(errReqDrain, {
    maxBytes: 16,
    emptyBodyMode: 'zero-bytes',
    oversizeMode: 'drain',
  })
  errReqDrain.destroy(new Error('socket reset'))
  assert.deepEqual(await pendingDrain, { kind: 'invalid', reason: 'stream-error' })

  // Abrupt destroy() without an error event in readViaEvents (drain mode) resolves via close fallback.
  const abruptCloseReq = new PassThrough()
  abruptCloseReq.headers = {}
  abruptCloseReq.complete = false
  const pendingClose = readJsonObjectBody(abruptCloseReq, {
    maxBytes: 16,
    emptyBodyMode: 'zero-bytes',
    oversizeMode: 'drain',
  })
  abruptCloseReq.destroy()
  assert.deepEqual(await pendingClose, { kind: 'invalid', reason: 'stream-error' })
})

test('readBodyOrRespond: maps too-large to 413 payload-too-large and invalid to 400 bad-request', async () => {
  const overRes = makeFakeRes()
  const overOut = await readBodyOrRespond(makeStreamReq([Buffer.from('{"a":"' + 'x'.repeat(64) + '"}')]), overRes, 32)
  assert.equal(overOut, undefined)
  assert.equal(overRes.statusCode, 413)
  assert.deepEqual(overRes.json(), { ok: false, error: { code: 'payload-too-large', details: {} } })

  const badRes = makeFakeRes()
  const badOut = await readBodyOrRespond(makeStreamReq([Buffer.from('   ')]), badRes, 32)
  assert.equal(badOut, undefined)
  assert.equal(badRes.statusCode, 400)
  assert.deepEqual(badRes.json(), { ok: false, error: { code: 'bad-request' } })
})
