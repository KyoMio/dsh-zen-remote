'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const queueModUrl = pathToFileURL(path.join(__dirname, '..', 'lib', 'chunked-byte-queue.js')).href
const parserModUrl = pathToFileURL(path.join(__dirname, '..', 'lib', 'rfc6455-frame-parser.js')).href

function buildWsFrame(opcode, fin, payloadBuf, masked, maskBytes = [0x12, 0x34, 0x56, 0x78]) {
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
  const maskBit = masked ? 0x80 : 0x00
  const len = payloadBuf.length
  let hdr
  if (len < 126) {
    hdr = Buffer.from([b0, maskBit | len])
  } else if (len < 65536) {
    hdr = Buffer.alloc(4)
    hdr[0] = b0
    hdr[1] = maskBit | 126
    hdr.writeUInt16BE(len, 2)
  } else {
    hdr = Buffer.alloc(10)
    hdr[0] = b0
    hdr[1] = maskBit | 127
    hdr.writeBigUInt64BE(BigInt(len), 2)
  }
  if (!masked) return Buffer.concat([hdr, payloadBuf])
  const mask = Buffer.from(maskBytes)
  const out = Buffer.from(payloadBuf)
  for (let i = 0; i < out.length; i += 1) out[i] ^= mask[i & 3]
  return Buffer.concat([hdr, mask, out])
}

function splitBuffer(buf, sizes) {
  const parts = []
  let offset = 0
  let idx = 0
  while (offset < buf.length) {
    const size = sizes[idx % sizes.length]
    parts.push(buf.subarray(offset, Math.min(buf.length, offset + size)))
    offset += size
    idx += 1
  }
  return parts
}

test('readNextRfc6455Frame: handles 2/4/10-byte headers split across chunk boundaries (masked & unmasked)', async () => {
  const { ChunkedByteQueue } = await import(queueModUrl)
  const { readNextRfc6455Frame } = await import(parserModUrl)

  const cases = [
    { name: '2-byte unmasked 1-byte chunks', opcode: 0x1, fin: true, payload: Buffer.from('hello world'), masked: false, splits: [1] },
    { name: '2-byte masked 1-byte chunks', opcode: 0x2, fin: true, payload: Buffer.from('masked-small'), masked: true, splits: [1] },
    { name: '4-byte header (len=126) split 1+1+1+1+2+2+64', opcode: 0x1, fin: false, payload: Buffer.alloc(300, 0x41), masked: true, splits: [1, 1, 1, 1, 2, 2, 64] },
    { name: '10-byte header (len=127) unmasked split 1-byte header', opcode: 0x2, fin: true, payload: Buffer.alloc(70_000, 0x5a), masked: false, splits: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 16_384] },
    { name: '10-byte header (len=127) masked split across header+mask', opcode: 0x2, fin: true, payload: Buffer.alloc(70_000, 0x33), masked: true, splits: [3, 4, 3, 2, 2, 8192] },
    { name: '0-length control frame', opcode: 0x9, fin: true, payload: Buffer.alloc(0), masked: false, splits: [1, 1] },
  ]

  for (const tc of cases) {
    const q = new ChunkedByteQueue()
    const wire = buildWsFrame(tc.opcode, tc.fin, tc.payload, tc.masked)
    const chunks = splitBuffer(wire, tc.splits)
    let got = null
    for (let i = 0; i < chunks.length; i += 1) {
      q.push(chunks[i])
      const res = readNextRfc6455Frame(q, { maxPayloadBytes: 1024 * 1024 })
      if (i < chunks.length - 1) {
        assert.equal(res.status, 'incomplete', `${tc.name}: expected incomplete at chunk ${i}`)
      } else {
        assert.equal(res.status, 'frame', `${tc.name}: expected frame on final chunk`)
        got = res.frame
      }
    }
    assert.equal(q.length, 0, tc.name)
    assert.equal(got.opcode, tc.opcode, tc.name)
    assert.equal(got.fin, tc.fin, tc.name)
    assert.equal('raw' in got, false, `${tc.name}: includeRaw defaults to false`)
    assert.deepEqual(got.payload, tc.payload, tc.name)
  }
})

test('readNextRfc6455Frame: zero-copy subarray for unmasked single-chunk frames and non-mutating unmask for masked frames', async () => {
  const { ChunkedByteQueue } = await import(queueModUrl)
  const { readNextRfc6455Frame } = await import(parserModUrl)

  // Unmasked single-chunk frame returns a zero-copy subarray when copyPayload is false
  const payload = Buffer.from('zero-copy-payload')
  const unmaskedWire = buildWsFrame(0x2, true, payload, false)
  const q1 = new ChunkedByteQueue()
  q1.push(unmaskedWire)
  const r1 = readNextRfc6455Frame(q1, { maxPayloadBytes: 1024 })
  assert.equal(r1.status, 'frame')
  assert.deepEqual(r1.frame.payload, payload)
  assert.equal(r1.frame.payload.buffer, unmaskedWire.buffer, 'unmasked payload must be zero-copy subarray')
  assert.equal(r1.frame.payload.byteOffset, unmaskedWire.byteOffset + 2)

  // copyPayload: true returns independent copies (mutating input or payload does not affect raw or payload)
  const unmaskedWireCopy = Buffer.from(unmaskedWire)
  const q2 = new ChunkedByteQueue()
  q2.push(unmaskedWireCopy)
  const r2 = readNextRfc6455Frame(q2, { maxPayloadBytes: 1024, includeRaw: true, copyPayload: true })
  assert.equal(r2.status, 'frame')
  unmaskedWireCopy.fill(0)
  assert.deepEqual(r2.frame.payload, payload, 'copyPayload must isolate payload from input buffer')
  assert.deepEqual(r2.frame.raw, unmaskedWire, 'copyPayload must isolate raw from input buffer')
  r2.frame.payload.fill(0)
  assert.deepEqual(r2.frame.raw, unmaskedWire, 'copyPayload must isolate payload from raw')

  // Masked frame allocates fresh Buffer and never mutates the underlying chunk or raw
  const maskedWire = buildWsFrame(0x1, true, payload, true)
  const maskedSnapshot = Buffer.from(maskedWire)
  const q3 = new ChunkedByteQueue()
  q3.push(maskedWire)
  const r3 = readNextRfc6455Frame(q3, { maxPayloadBytes: 1024, includeRaw: true })
  assert.equal(r3.status, 'frame')
  assert.deepEqual(r3.frame.payload, payload)
  assert.deepEqual(maskedWire, maskedSnapshot, 'masked unmasking must not mutate backing chunk')
  assert.deepEqual(r3.frame.raw, maskedSnapshot, 'masked unmasking must not mutate raw frame')
})

test('readNextRfc6455Frame: immediately rejects oversize 7-bit, 16-bit, and 64-bit declared lengths without waiting for payload', async () => {
  const { ChunkedByteQueue } = await import(queueModUrl)
  const { readNextRfc6455Frame } = await import(parserModUrl)

  // 7-bit header exceeding maxPayloadBytes
  {
    const q = new ChunkedByteQueue()
    q.push(Buffer.from([0x82, 50])) // 0 payload bytes queued
    const res = readNextRfc6455Frame(q, { maxPayloadBytes: 32 })
    assert.deepEqual(res, { status: 'oversize', declaredLength: 50n })
  }

  // 16-bit header (len=126) exceeding maxPayloadBytes
  {
    const q = new ChunkedByteQueue()
    const hdr4 = Buffer.alloc(4)
    hdr4[0] = 0x82
    hdr4[1] = 126
    hdr4.writeUInt16BE(2000, 2)
    q.push(hdr4.subarray(0, 3))
    assert.deepEqual(readNextRfc6455Frame(q, { maxPayloadBytes: 1024 }), { status: 'incomplete' })
    q.push(hdr4.subarray(3))
    assert.deepEqual(readNextRfc6455Frame(q, { maxPayloadBytes: 1024 }), { status: 'oversize', declaredLength: 2000n })
  }

  // 64-bit header (len=127) exceeding maxPayloadBytes (including > Number.MAX_SAFE_INTEGER)
  {
    const q = new ChunkedByteQueue()
    const hdr10 = Buffer.alloc(10)
    hdr10[0] = 0x82
    hdr10[1] = 127
    const huge = (1n << 62n) + 7n
    hdr10.writeBigUInt64BE(huge, 2)
    q.push(hdr10.subarray(0, 9))
    assert.deepEqual(readNextRfc6455Frame(q, { maxPayloadBytes: 64 * 1024 * 1024 }), { status: 'incomplete' })
    q.push(hdr10.subarray(9))
    assert.deepEqual(readNextRfc6455Frame(q, { maxPayloadBytes: 64 * 1024 * 1024 }), { status: 'oversize', declaredLength: huge })
  }
})

test('readNextRfc6455Frame & parseRfc6455FramesFromQueue: coalesced multi-frame chunks and stop-on-close', async () => {
  const { ChunkedByteQueue } = await import(queueModUrl)
  const { readNextRfc6455Frame, parseRfc6455FramesFromQueue } = await import(parserModUrl)

  const f1 = buildWsFrame(0x1, true, Buffer.from('first'), false)
  const fClose = buildWsFrame(0x8, true, Buffer.from([0x03, 0xe8]), false)
  const fTrailing = buildWsFrame(0x1, true, Buffer.from('should-not-read'), false)
  const sticky = Buffer.concat([f1, fClose, fTrailing])

  // Incremental loop stops on close frame and leaves trailing bytes unparsed until cleared
  const q = new ChunkedByteQueue()
  q.push(sticky)
  const seen = []
  for (;;) {
    const res = readNextRfc6455Frame(q, { maxPayloadBytes: 1024 })
    if (res.status !== 'frame') break
    seen.push(res.frame.opcode)
    if (res.frame.opcode === 0x8) {
      q.clear()
      break
    }
  }
  assert.deepEqual(seen, [0x1, 0x8])
  assert.equal(q.length, 0)

  // Batch wrapper drains all complete frames in one chunk
  const q2 = new ChunkedByteQueue()
  q2.push(sticky)
  const batch = parseRfc6455FramesFromQueue(q2, { maxPayloadBytes: 1024, includeRaw: true })
  assert.equal(batch.violated, false)
  assert.equal(batch.frames.length, 3)
  assert.deepEqual(batch.frames.map((f) => f.opcode), [0x1, 0x8, 0x1])
  assert.equal(q2.length, 0)
})
