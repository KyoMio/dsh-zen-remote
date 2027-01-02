/* dsh-zen-remote · peer-gateway PG-7 (tasks/peer-gateway/PG-7.md)
 *
 * src/peer/arq.ts — the sliding-window ARQ that turns the ≤1200B sealed
 * frames of src/peer/wire.ts into a reliable ordered byte stream:
 *   - stream subheader [flags:1B, streamSeq:4B] + data chunk ≤ 1100B,
 *     so every ARQ payload fits the 1156B plaintext budget and every
 *     sealed frame stays ≤ 1200B;
 *   - per-stream send window (default 64 unacked fragments) with
 *     backpressure Promises on write();
 *   - cumulative ack (header `ack` = next expected streamSeq) plus a
 *     64-bit selective bitmap (8B payload, bit i = cumAck + i seen);
 *   - per-fragment RTO timers (default 120ms, ×2 backoff, 1000ms cap);
 *   - FIN half-close riding on the last fragment, RST abort, and
 *     closeAll() that clears every timer and rejects pending writes;
 *   - the physical send function is read at every (re)transmit, so
 *     swapping it mid-flight (gateway WS ↔ UDP direct) retransmits
 *     unacked fragments over the new path with zero byte loss.
 *
 * Everything here drives the BUILT lib/peer/arq.js like every other
 * wiring test in this repo.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash, randomBytes } = require('node:crypto')

const {
  PeerArqSession,
  STREAM_HEADER_BYTES,
  STREAM_FLAG_FIN,
  ARQ_CHUNK_MAX_BYTES,
  ARQ_WS_CHUNK_MAX_BYTES,
  ARQ_DEFAULT_CHUNK_BYTES,
  ARQ_DEFAULT_WINDOW,
  ARQ_MAX_WINDOW,
  ARQ_DEFAULT_RTO_MS,
  ARQ_DEFAULT_RTO_MAX_MS,
} = require('../lib/peer/arq.js')
const {
  PeerFrameType,
  packEncryptedFrame,
  unpackEncryptedFrame,
  PEER_MAX_PLAINTEXT_BYTES,
  PEER_MAX_FRAME_BYTES,
  PEER_HEADER_BYTES,
  PEER_AEAD_TAG_BYTES,
} = require('../lib/peer/wire.js')
const {
  generatePeerIdentity,
  generateEphemeralX25519,
  derivePeerSessionCiphers,
} = require('../lib/peer/crypto.js')

/** Deterministic virtual clock: timers fire only when advance() is called. */
function manualClock() {
  let now = 0
  let nextId = 1
  const timers = new Map()
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++
      timers.set(id, { at: now + ms, fn })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    advance(ms) {
      const target = now + ms
      for (;;) {
        let best = null
        for (const [id, t] of timers) {
          if (t.at > target) continue
          if (!best || t.at < best.t.at || (t.at === best.t.at && id < best.id)) best = { id, t }
        }
        if (!best) break
        now = Math.max(now, best.t.at)
        timers.delete(best.id)
        best.t.fn()
      }
      now = target
    },
    pendingCount: () => timers.size,
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function defer() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** A session whose outgoing frames land in a captured list (virtual clock). */
function makeSession(overrides = {}, clock = manualClock()) {
  const sent = []
  const session = new PeerArqSession({
    sendFrame: (frameType, streamId, payload, ack) => {
      sent.push({ frameType, streamId, payload: Buffer.from(payload), ack, at: clock.now() })
    },
    clock,
    ...overrides,
  })
  return { session, sent, clock }
}

/** Decode one ARQ stream subheader: [flags:1B][streamSeq:4B BE][data...]. */
function subheaderOf(payload) {
  return {
    flags: payload[0],
    seq: payload.readUInt32BE(1),
    data: payload.subarray(STREAM_HEADER_BYTES),
  }
}

function emptyBitmap() {
  return Buffer.alloc(8)
}

/** Per-stream assembler collecting ordered onStreamData chunks. */
function makeAssembler() {
  const streams = new Map()
  const finals = new Map()
  return {
    onStreamData(streamId, chunk, final) {
      let entry = streams.get(streamId)
      if (!entry) {
        entry = []
        streams.set(streamId, entry)
      }
      if (chunk.byteLength > 0) entry.push(Buffer.from(chunk))
      if (final) finals.set(streamId, true)
    },
    bytesOf(streamId) {
      return Buffer.concat(streams.get(streamId) ?? [])
    },
    finalOf(streamId) {
      return finals.get(streamId) === true
    },
    chunkCount(streamId) {
      return (streams.get(streamId) ?? []).length
    },
  }
}

function mulberry32(seed) {
  let a = seed >>> 0
  return function nextRandom() {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A complete two-node AEAD session for frame-budget interop checks. */
function freshPeerSession(networkId = 'abcdef0123456789') {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const aEph = generateEphemeralX25519()
  const bEph = generateEphemeralX25519()
  const ciphersA = derivePeerSessionCiphers({
    networkId, myNodeId: A.nodeId, peerNodeId: B.nodeId,
    myEphPrivateKeyHex: aEph.privateKeyHex, myEphPublicKeyHex: aEph.publicKeyHex, peerEphPublicKeyHex: bEph.publicKeyHex,
  })
  const ciphersB = derivePeerSessionCiphers({
    networkId, myNodeId: B.nodeId, peerNodeId: A.nodeId,
    myEphPrivateKeyHex: bEph.privateKeyHex, myEphPublicKeyHex: bEph.publicKeyHex, peerEphPublicKeyHex: aEph.publicKeyHex,
  })
  return { A, B, ciphersA, ciphersB }
}

/** Wire two sessions over an in-memory link: 'perfect' or a lossy RNG path. */
function wireSessions(sessionA, sessionB, rng = null) {
  const link = {
    impl: 'lossy',
    swapped: false,
    forwarded: 0,
    dropped: 0,
    swapAfter: Number.POSITIVE_INFINITY,
  }
  const forward = (to, frameType, streamId, payload, ack) => {
    link.forwarded += 1
    if (link.impl === 'lossy' && link.forwarded > link.swapAfter) {
      link.impl = 'perfect'
      link.swapped = true
    }
    if (link.impl === 'perfect') {
      setImmediate(() => to.handleFrame(frameType, streamId, Buffer.from(payload), ack))
      return
    }
    if (rng && rng() < 0.2) {
      link.dropped += 1
      return
    }
    const delay = rng ? Math.floor(rng() * 4) : 0
    setTimeout(() => to.handleFrame(frameType, streamId, Buffer.from(payload), ack), delay)
  }
  sessionA.sendFrame = (frameType, streamId, payload, ack) => forward(sessionB, frameType, streamId, payload, ack)
  sessionB.sendFrame = (frameType, streamId, payload, ack) => forward(sessionA, frameType, streamId, payload, ack)
  return link
}

test('arq constants pin the stream subheader and frame budget math', () => {
  assert.equal(STREAM_HEADER_BYTES, 5)
  assert.equal(STREAM_FLAG_FIN, 0x01)
  assert.equal(ARQ_CHUNK_MAX_BYTES, PEER_MAX_PLAINTEXT_BYTES - 5)
  assert.equal(ARQ_DEFAULT_CHUNK_BYTES, 1100)
  assert.equal(ARQ_DEFAULT_WINDOW, 64)
  assert.equal(ARQ_DEFAULT_RTO_MS, 120)
  assert.equal(ARQ_DEFAULT_RTO_MAX_MS, 1000)
  // Max-chunk frame: 28 header + 5 subheader + 1151 data + 16 tag = 1200.
  assert.equal(PEER_HEADER_BYTES + STREAM_HEADER_BYTES + ARQ_CHUNK_MAX_BYTES + PEER_AEAD_TAG_BYTES, PEER_MAX_FRAME_BYTES)
  // Default-chunk frame fits with room to spare.
  assert.ok(PEER_HEADER_BYTES + STREAM_HEADER_BYTES + ARQ_DEFAULT_CHUNK_BYTES + PEER_AEAD_TAG_BYTES <= PEER_MAX_FRAME_BYTES)
})

test('constructor validates options; malformed streamIds and chunk sizes throw', () => {
  const sendFrame = () => {}
  assert.throws(() => new PeerArqSession({ sendFrame: 'nope' }), TypeError)
  assert.throws(() => new PeerArqSession({ sendFrame, chunkSize: 0 }), RangeError)
  assert.throws(() => new PeerArqSession({ sendFrame, chunkSize: ARQ_CHUNK_MAX_BYTES + 1 }), RangeError)
  assert.throws(() => new PeerArqSession({ sendFrame, windowSize: 0 }), RangeError)
  assert.throws(() => new PeerArqSession({ sendFrame, windowSize: 1.5 }), RangeError)
  assert.throws(() => new PeerArqSession({ sendFrame, rtoMs: 0 }), RangeError)
  assert.throws(() => new PeerArqSession({ sendFrame, rtoMs: 300, rtoMaxMs: 200 }), RangeError)
  // chunkSize exactly at the ceiling is legal (frame = 1200 exactly).
  assert.doesNotThrow(() => new PeerArqSession({ sendFrame, chunkSize: ARQ_CHUNK_MAX_BYTES }))
})

test('write fragments under the chunk budget with sequential streamSeqs', async () => {
  const { session, sent } = makeSession()
  const bytes = Buffer.alloc(2501, 0xab)
  const write = session.write(1, bytes)
  // Synchronous pump: 1100 + 1100 + 301 under the default 1100B chunk.
  assert.equal(sent.length, 3)
  assert.deepEqual(sent.map((f) => f.frameType), [PeerFrameType.DATA, PeerFrameType.DATA, PeerFrameType.DATA])
  assert.deepEqual(sent.map((f) => f.streamId), [1, 1, 1])
  const frags = sent.map((f) => subheaderOf(f.payload))
  assert.deepEqual(frags.map((f) => f.seq), [0, 1, 2])
  assert.deepEqual(frags.map((f) => f.flags), [0, 0, 0])
  assert.deepEqual(frags.map((f) => f.data.length), [1100, 1100, 301])
  assert.ok(frags[2].data.equals(bytes.subarray(2200)))
  let resolved = false
  write.then(() => { resolved = true })
  await sleep(5)
  assert.equal(resolved, false, 'write pending before acks')
  session.handleFrame(PeerFrameType.SACK, 1, emptyBitmap(), 3)
  await write
  await sleep(5)
  assert.equal(resolved, true)
  assert.equal(session.inflightTotal(), 0)
  assert.equal(session.queuedTotal(), 0)
})

test('every emitted ARQ payload seals into a ≤1200B frame and reopens intact', () => {
  const { session, sent } = makeSession()
  session.write(9, Buffer.alloc(2501, 0xcd))
  const { A, B, ciphersA, ciphersB } = freshPeerSession()
  sent.forEach((frame, i) => {
    const sealed = packEncryptedFrame(
      {
        frameType: frame.frameType,
        srcNodeId: A.nodeId,
        dstNodeId: B.nodeId,
        streamId: frame.streamId,
        seq: BigInt(i),
        ack: frame.ack,
      },
      frame.payload,
      ciphersA,
    )
    assert.ok(sealed.length <= PEER_MAX_FRAME_BYTES, `frame ${i} fits 1200B budget`)
    const opened = unpackEncryptedFrame(sealed, ciphersB)
    assert.ok(opened, `frame ${i} reopens`)
    assert.ok(Buffer.from(opened.plaintext).equals(frame.payload))
    assert.equal(opened.header.streamId, 9)
  })
})

test('send window caps unacked fragments and write backpressure resolves only when drained', async () => {
  const { session, sent, clock } = makeSession({ windowSize: 3, chunkSize: 100 })
  let maxInflight = 0
  const write = session.write(1, Buffer.alloc(1000, 0x11)) // 10 fragments
  assert.equal(sent.length, 3, 'only window-size fragments sent initially')
  assert.equal(session.queuedTotal(), 7)
  let resolved = false
  write.then(() => { resolved = true })
  maxInflight = Math.max(maxInflight, session.inflightTotal())
  // Walk the window: each cumulative ack frees exactly one slot.
  for (let ack = 1; ack <= 9; ack++) {
    session.handleFrame(PeerFrameType.SACK, 1, emptyBitmap(), ack)
    maxInflight = Math.max(maxInflight, session.inflightTotal())
    if (ack < 10) {
      await sleep(5)
      assert.equal(resolved, false, `write still pending at ack=${ack}`)
    }
  }
  assert.ok(maxInflight <= 3, `inflight never exceeded the window (max ${maxInflight})`)
  assert.equal(resolved, false, 'not resolved before the final ack')
  clock.advance(0) // no-op; keeps the harness honest about timer cleanliness
  session.handleFrame(PeerFrameType.SACK, 1, emptyBitmap(), 10)
  await write
  await sleep(5)
  assert.equal(resolved, true)
  assert.equal(session.inflightTotal(), 0)
  assert.equal(session.queuedTotal(), 0)
})

test('piggybacked ack: outgoing DATA frames carry the receiver-side cumulative progress', () => {
  const { session, sent } = makeSession()
  // Receive four fragments first so the rx side advances to expected=4.
  for (let seq = 0; seq < 4; seq++) {
    const payload = Buffer.alloc(STREAM_HEADER_BYTES + 10)
    payload[0] = 0
    payload.writeUInt32BE(seq, 1)
    session.handleFrame(PeerFrameType.DATA, 5, payload, 0)
  }
  const sackCount = sent.filter((f) => f.frameType === PeerFrameType.SACK).length
  assert.equal(sackCount, 4, 'one SACK per received DATA frame')
  assert.ok(sent.every((f) => f.ack <= 4))
  // Now send on the same bidirectional stream: every DATA piggybacks ack=4.
  sent.length = 0
  session.write(5, Buffer.alloc(100, 0x22))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].ack, 4, 'DATA carries the reverse-direction cumulative ack')
})

test('out-of-order fragments buffer, deliver in order, and report a selective bitmap', () => {
  const assembler = makeAssembler()
  const { session, sent } = makeSession({ onStreamData: assembler.onStreamData })
  const frameFor = (seq, byte) => {
    const payload = Buffer.alloc(STREAM_HEADER_BYTES + 3, byte)
    payload.writeUInt32BE(seq, 1)
    return payload
  }
  session.handleFrame(PeerFrameType.DATA, 2, frameFor(0, 0xa0), 0)
  assert.equal(assembler.chunkCount(2), 1, 'seq 0 delivered immediately')
  assert.ok(sent.at(-1).frameType === PeerFrameType.SACK)
  assert.equal(sent.at(-1).ack, 1)
  assert.equal(sent.at(-1).payload[0], 0, 'no gaps yet')

  session.handleFrame(PeerFrameType.DATA, 2, frameFor(2, 0xa2), 0)
  assert.equal(assembler.chunkCount(2), 1, 'seq 2 buffered, not delivered')
  const sack = sent.at(-1)
  assert.equal(sack.ack, 1)
  assert.equal(sack.payload[0], 0b10, 'bitmap bit 1 (seq2 − cumAck1) set, LSB-first')
  assert.equal(sack.payload.length, 8)

  session.handleFrame(PeerFrameType.DATA, 2, frameFor(1, 0xa4), 0)
  assert.equal(assembler.chunkCount(2), 3, 'gap fill flushes 1 and 2')
  assert.deepEqual(assembler.bytesOf(2), Buffer.concat([frameFor(0, 0xa0).subarray(5), frameFor(1, 0xa4).subarray(5), frameFor(2, 0xa2).subarray(5)]))
  const finalSack = sent.at(-1)
  assert.equal(finalSack.ack, 3)
  assert.equal(finalSack.payload[0], 0)
})

test('duplicate and pre-window DATA frames re-ack without double delivery', () => {
  const assembler = makeAssembler()
  const { session, sent } = makeSession({ onStreamData: assembler.onStreamData })
  const frameFor = (seq, byte) => {
    const payload = Buffer.alloc(STREAM_HEADER_BYTES + 3, byte)
    payload.writeUInt32BE(seq, 1)
    return payload
  }
  session.handleFrame(PeerFrameType.DATA, 3, frameFor(0, 0xb0), 0)
  session.handleFrame(PeerFrameType.DATA, 3, frameFor(0, 0xb0), 0) // duplicate
  session.handleFrame(PeerFrameType.DATA, 3, frameFor(0, 0xb0), 0) // duplicate again
  assert.equal(assembler.chunkCount(3), 1, 'delivered exactly once')
  assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 3, 're-acked each time')
})

test('cumulative ack settles covered fragments; selective bitmap spares sacked ones', async () => {
  const assembler = makeAssembler()
  const { session: sender, sent, clock } = makeSession({ chunkSize: 100 })
  const { session: receiver, sent: receiverSent } = makeSession({ onStreamData: assembler.onStreamData })
  const write = sender.write(1, Buffer.alloc(500, 0x33)) // 5 fragments: seq 0..4
  assert.equal(sent.length, 5)

  // Fragments 0 and 1 arrive; 2 and 3 are "lost"; 4 arrives out of order.
  for (const i of [0, 1, 4]) {
    receiver.handleFrame(PeerFrameType.DATA, 1, sent[i].payload, 0)
  }
  assert.equal(assembler.chunkCount(1), 2, 'only the contiguous prefix delivered')
  const selective = receiverSent.at(-1)
  assert.equal(selective.ack, 2)
  assert.equal(selective.payload[0], 0b100, 'bit 2 marks seq 4')
  sender.handleFrame(PeerFrameType.SACK, 1, selective.payload, selective.ack)
  assert.equal(sender.inflightTotal(), 2, 'seq 2 and 3 stay inflight; 0/1/4 settled')

  // RTO fires for the two genuinely missing fragments only — seq 4's timer was cleared.
  sent.length = 0
  clock.advance(120)
  assert.deepEqual(
    sent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq),
    [2, 3],
    'exactly the two missing fragments retransmit',
  )

  // Retransmitted 2 arrives; receiver flushes it, keeps 4 buffered, acks 3 + bit for 4.
  receiver.handleFrame(PeerFrameType.DATA, 1, sent[0].payload, 0)
  const ack3 = receiverSent.at(-1)
  assert.equal(ack3.ack, 3)
  assert.equal(ack3.payload[0], 0b10, 'bit 1 marks buffered seq 4')
  sender.handleFrame(PeerFrameType.SACK, 1, ack3.payload, ack3.ack)
  assert.equal(sender.inflightTotal(), 1, 'only seq 3 remains')

  // Retransmitted 3 completes the stream: receiver acks 5, sender drains.
  receiver.handleFrame(PeerFrameType.DATA, 1, sent[1].payload, 0)
  const ack5 = receiverSent.at(-1)
  assert.equal(ack5.ack, 5)
  sender.handleFrame(PeerFrameType.SACK, 1, ack5.payload, ack5.ack)
  assert.equal(sender.inflightTotal(), 0)
  await write
  clock.advance(10000)
  assert.equal(sent.length, 2, 'no stray retransmissions after completion')
  assert.equal(clock.pendingCount(), 0)
})

test('RTO retransmits with exponential backoff capped at rtoMaxMs (virtual clock)', () => {
  const { session, sent, clock } = makeSession({ chunkSize: 1000 })
  session.write(1, Buffer.alloc(2500, 0x44)) // 3 fragments
  const frag0Times = () => sent.filter((f) => subheaderOf(f.payload).seq === 0 && f.streamId === 1).map((f) => f.at)
  assert.deepEqual(frag0Times(), [0])
  clock.advance(120)
  assert.deepEqual(frag0Times(), [0, 120], 'first RTO at 120ms')
  clock.advance(240)
  assert.deepEqual(frag0Times(), [0, 120, 360], 'backoff ×2')
  clock.advance(480)
  assert.deepEqual(frag0Times(), [0, 120, 360, 840])
  clock.advance(960)
  assert.deepEqual(frag0Times(), [0, 120, 360, 840, 1800])
  clock.advance(1000)
  assert.deepEqual(frag0Times(), [0, 120, 360, 840, 1800, 2800], 'cap reached')
  clock.advance(1000)
  assert.deepEqual(frag0Times().at(-1), 3800, 'steady 1000ms cadence under the cap')
  // Custom knobs are honored: rto 50, cap 200.
  const custom = makeSession({ chunkSize: 1000, rtoMs: 50, rtoMaxMs: 200 })
  custom.session.write(1, Buffer.alloc(500, 0x55))
  const times = () => custom.sent.map((f) => f.at)
  custom.clock.advance(50)
  custom.clock.advance(100)
  custom.clock.advance(200)
  custom.clock.advance(200)
  assert.deepEqual(times(), [0, 50, 150, 350, 550])
  // Acked fragments stop retransmitting entirely.
  session.handleFrame(PeerFrameType.SACK, 1, emptyBitmap(), 3)
  const before = sent.length
  clock.advance(10000)
  assert.equal(sent.length, before, 'no timers left after full ack')
  assert.equal(clock.pendingCount(), 0)
})

test('sacked fragments are never retransmitted; their timers are cleared', () => {
  const { session, sent, clock } = makeSession({ chunkSize: 100 })
  session.write(1, Buffer.alloc(300, 0x66)) // fragments 0,1,2
  // Receiver got 0 and 2 (1 lost): cumulative ack=1, bitmap bit1.
  const bitmap = Buffer.alloc(8)
  bitmap[0] = 0b10
  session.handleFrame(PeerFrameType.SACK, 1, bitmap, 1)
  assert.equal(session.inflightTotal(), 1, 'only seq 1 remains inflight')
  sent.length = 0
  clock.advance(120)
  assert.equal(sent.length, 1, 'only the unsacked fragment retransmits')
  assert.equal(subheaderOf(sent[0].payload).seq, 1)
})

test('FIN as its own fragment after the queue drained; receiver sees final=true', async () => {
  const receiverAssembler = makeAssembler()
  const { session, sent } = makeSession()
  const { session: receiver } = makeSession({ onStreamData: receiverAssembler.onStreamData })
  const write = session.write(1, Buffer.alloc(2501, 0x77))
  const finish = session.finish(1)
  // The default window (64) already carried all 3 data fragments, so FIN
  // goes out as a dedicated zero-length fragment consuming seq 3.
  assert.equal(sent.length, 4)
  const fin = subheaderOf(sent[3].payload)
  assert.ok((fin.flags & STREAM_FLAG_FIN) !== 0, 'FIN flag set on the dedicated fragment')
  assert.equal(fin.seq, 3)
  assert.equal(fin.data.length, 0)
  for (const frame of sent) receiver.handleFrame(frame.frameType, frame.streamId, frame.payload, frame.ack)
  assert.equal(receiverAssembler.bytesOf(1).length, 2501)
  assert.equal(receiverAssembler.finalOf(1), true, 'receiver observed the half-close')
  session.handleFrame(PeerFrameType.SACK, 1, emptyBitmap(), 4)
  await Promise.all([write, finish])
  await assert.rejects(() => session.write(1, Buffer.alloc(10)), /finished/)
})

test('FIN merges onto the last queued fragment when writes overflow the window', async () => {
  const receiverAssembler = makeAssembler()
  const { session, sent } = makeSession({ windowSize: 2, chunkSize: 100 })
  const { session: receiver } = makeSession({ onStreamData: receiverAssembler.onStreamData })
  const write = session.write(1, Buffer.alloc(300, 0x11)) // frags 0,1 inflight; frag 2 queued
  const finish = session.finish(1)
  assert.equal(sent.length, 2, 'window full — frag 2 still queued')
  assert.equal(session.queuedTotal(), 1)
  assert.ok((subheaderOf(sent[0].payload).flags & STREAM_FLAG_FIN) === 0)
  assert.ok((subheaderOf(sent[1].payload).flags & STREAM_FLAG_FIN) === 0)
  // Freeing a slot pumps frag 2 with the FIN flag already merged in.
  session.handleFrame(PeerFrameType.SACK, 1, emptyBitmap(), 1)
  assert.equal(sent.length, 3)
  const last = subheaderOf(sent[2].payload)
  assert.equal(last.seq, 2)
  assert.ok((last.flags & STREAM_FLAG_FIN) !== 0, 'FIN merged onto the last queued fragment')
  assert.equal(last.data.length, 100, 'the merged FIN still carries its data chunk')
  for (const frame of sent) receiver.handleFrame(frame.frameType, frame.streamId, frame.payload, frame.ack)
  assert.equal(receiverAssembler.bytesOf(1).length, 300)
  assert.equal(receiverAssembler.finalOf(1), true, 'final=true delivered on the merged fragment')
  session.handleFrame(PeerFrameType.SACK, 1, emptyBitmap(), 3)
  await Promise.all([write, finish])
})

test('standalone FIN (empty stream) delivers a final empty chunk', async () => {
  const assembler = makeAssembler()
  const { session, sent } = makeSession({ onStreamData: assembler.onStreamData })
  const finish = session.finish(2)
  assert.equal(sent.length, 1)
  const fin = subheaderOf(sent[0].payload)
  assert.ok((fin.flags & STREAM_FLAG_FIN) !== 0)
  assert.equal(fin.data.length, 0)
  assert.equal(fin.seq, 0)
  const receiverAssembler = makeAssembler()
  const { session: receiver } = makeSession({ onStreamData: receiverAssembler.onStreamData })
  receiver.handleFrame(PeerFrameType.DATA, 2, sent[0].payload, 0)
  assert.equal(receiverAssembler.finalOf(2), true)
  assert.equal(receiverAssembler.bytesOf(2).length, 0)
  session.handleFrame(PeerFrameType.SACK, 2, emptyBitmap(), 1)
  await finish
  // Idempotent second finish resolves instead of rejecting.
  await session.finish(2)
})

test('reset() aborts the send side, rejects pending writes, and the receiver drops state', async () => {
  const assembler = makeAssembler()
  const { session, sent, clock } = makeSession()
  const receiverAssembler = makeAssembler()
  let receiverResetWith = null
  const { session: receiver } = makeSession({
    onStreamData: receiverAssembler.onStreamData,
    onStreamReset: (streamId) => { receiverResetWith = streamId },
  })
  const write = session.write(1, Buffer.alloc(100, 0x88))
  // Receiver holds an out-of-order fragment: seq 1 lands while expected is still 0.
  const gapPayload = Buffer.alloc(STREAM_HEADER_BYTES + 4, 0x98)
  gapPayload.writeUInt32BE(1, 1)
  receiver.handleFrame(PeerFrameType.DATA, 1, gapPayload, 0)
  assert.equal(receiverAssembler.chunkCount(1), 0, 'seq 1 buffered out of order')

  let rejected = false
  write.catch(() => { rejected = true })
  session.reset(1)
  await sleep(5)
  assert.equal(rejected, true, 'pending write rejected by reset')
  const rst = sent.at(-1)
  assert.equal(rst.frameType, PeerFrameType.RST)
  assert.equal(rst.streamId, 1)
  clock.advance(1000)
  assert.ok(sent.length > 2, 'RST retries until acknowledged')
  assert.equal(sent.filter(f => f.frameType === PeerFrameType.DATA).length, 1, 'DATA timers stop on reset')
  session.handleFrame(PeerFrameType.RST, 1, Buffer.from([2]), 0)
  assert.equal(clock.pendingCount(), 0)
  // Receiver tears down: reset callback fired, stale buffered fragment dropped.
  receiver.handleFrame(PeerFrameType.RST, 1, Buffer.alloc(0), 0)
  assert.equal(receiverResetWith, 1)
  assert.equal(receiverAssembler.chunkCount(1), 0, 'buffered fragment discarded by the reset')
  receiver.handleFrame(PeerFrameType.DATA, 1, sent[0].payload, 0)
  assert.equal(receiverAssembler.chunkCount(1), 0, 'retired IDs never resurrect')
  session.closeAll(); receiver.closeAll()
})

test('closeAll clears every timer and rejects pending writes', async () => {
  const assembler = makeAssembler()
  const { session, sent, clock } = makeSession({ onStreamData: assembler.onStreamData })
  const writeA = session.write(1, Buffer.alloc(3000, 0xaa)) // 3 fragments, all sent
  const writeB = session.write(2, Buffer.alloc(500, 0xbb))
  let rejected = 0
  writeA.catch(() => { rejected += 1 })
  writeB.catch(() => { rejected += 1 })
  session.closeAll()
  await assert.rejects(() => writeA, /closed/)
  await assert.rejects(() => writeB, /closed/)
  assert.equal(rejected, 2)
  assert.equal(clock.pendingCount(), 0, 'all retransmit timers cleared')
  const before = sent.length
  clock.advance(60000)
  assert.equal(sent.length, before, 'no retransmissions after close')
  // Frames arriving after close are ignored.
  const payload = Buffer.alloc(STREAM_HEADER_BYTES + 3, 0xcc)
  payload.writeUInt32BE(0, 1)
  session.handleFrame(PeerFrameType.DATA, 7, payload, 0)
  assert.equal(sent.length, before, 'no SACK emitted after close')
  assert.equal(assembler.chunkCount(7), 0, 'no delivery after close')
  await assert.rejects(() => session.write(3, Buffer.alloc(1)), /closed/)
})

test('handleFrame ignores foreign frame types, streamId 0, and malformed subheaders', () => {
  const assembler = makeAssembler()
  const { session, sent } = makeSession({ onStreamData: assembler.onStreamData })
  session.handleFrame(PeerFrameType.HELLO, 1, Buffer.from('x'), 0)
  session.handleFrame(PeerFrameType.PING, 1, Buffer.from('x'), 0)
  session.handleFrame(PeerFrameType.PONG, 1, Buffer.from('x'), 0)
  session.handleFrame(PeerFrameType.DATA, 0, Buffer.alloc(10), 0) // keepalive slot
  session.handleFrame(PeerFrameType.DATA, 1, Buffer.alloc(3), 0) // shorter than the subheader
  session.handleFrame(PeerFrameType.SACK, 1, Buffer.alloc(3), 4) // short bitmap is tolerated
  assert.equal(sent.length, 0, 'nothing emitted for any of those')
  assert.equal(assembler.chunkCount(1), 0)
})

test('write validates streamId shape', () => {
  const { session } = makeSession()
  assert.throws(() => session.write(0, Buffer.alloc(4)), RangeError)
  assert.throws(() => session.write(1.5, Buffer.alloc(4)), RangeError)
  assert.throws(() => session.write(2 ** 32, Buffer.alloc(4)), RangeError)
  assert.throws(() => session.write(1, 'not bytes'), TypeError)
})

test('concurrent duplex streams transfer both directions intact over a perfect link', async () => {
  const assemblerB = makeAssembler()
  const assemblerA = makeAssembler()
  const sessionA = new PeerArqSession({ onStreamData: assemblerB.onStreamData, sendFrame: () => {} })
  const sessionB = new PeerArqSession({ onStreamData: assemblerA.onStreamData, sendFrame: () => {} })
  const link = wireSessions(sessionA, sessionB)
  link.impl = 'perfect'

  const size = 200 * 1024
  const bufA = randomBytes(size)
  const bufB = randomBytes(size)
  const hashA = createHash('sha256').update(bufA).digest('hex')
  const hashB = createHash('sha256').update(bufB).digest('hex')

  const results = await Promise.all([
    sessionA.write(1, bufA),
    sessionA.finish(1),
    sessionB.write(1, bufB),
    sessionB.finish(1),
    (async () => {
      for (;;) {
        if (assemblerB.finalOf(1) && assemblerA.finalOf(1)) return
        await sleep(20)
      }
    })(),
  ])
  void results
  assert.equal(assemblerB.bytesOf(1).length, size)
  assert.equal(createHash('sha256').update(assemblerB.bytesOf(1)).digest('hex'), hashB, 'A received B’s bytes intact')
  assert.equal(assemblerA.bytesOf(1).length, size)
  assert.equal(createHash('sha256').update(assemblerA.bytesOf(1)).digest('hex'), hashA, 'B received A’s bytes intact')
  sessionA.closeAll()
  sessionB.closeAll()
})

test('1 MiB across two concurrent streams survives 20% loss + reorder and a mid-flight path swap', { skip: false }, async () => {
  const assembler = makeAssembler()
  const sessionA = new PeerArqSession({ rtoMs: 25, rtoMaxMs: 120, sendFrame: () => {} })
  const sessionB = new PeerArqSession({ rtoMs: 25, rtoMaxMs: 120, onStreamData: assembler.onStreamData, sendFrame: () => {} })
  const rng = mulberry32(20261110)
  // Swap the physical path after ~800 forwarded frames — comfortably
  // mid-transfer (~40% of the ~1,900 data+ack frames), with fragments that
  // are still unacked at swap time retransmitting over the new path.
  const link = wireSessions(sessionA, sessionB, rng)
  link.swapAfter = 800

  const SIZE = 512 * 1024
  const buf1 = randomBytes(SIZE)
  const buf2 = randomBytes(SIZE)
  const hash1 = createHash('sha256').update(buf1).digest('hex')
  const hash2 = createHash('sha256').update(buf2).digest('hex')

  const finalBoth = (async () => {
    for (;;) {
      if (assembler.finalOf(1) && assembler.finalOf(2)) return
      await sleep(10)
    }
  })()
  async function sendLarge(id, bytes) {
    for (let offset = 0; offset < bytes.length; offset += 16384) {
      const part = bytes.subarray(offset, offset + 16384)
      while (!sessionA.tryWrite(id, part)) await sessionA.waitWritable(id, part.length)
      assert.ok(sessionA.bufferedSendBytes() <= 4 * 1024 * 1024)
    }
    await sessionA.finish(id)
  }
  await Promise.all([sendLarge(1, buf1), sendLarge(2, buf2), finalBoth])

  assert.ok(link.dropped > 0, `loss actually injected (dropped ${link.dropped})`)
  assert.ok(link.forwarded > 800, `transfer crossed the swap point (${link.forwarded} forwards)`)
  assert.equal(link.swapped, true, 'physical path swapped mid-flight')
  assert.equal(assembler.bytesOf(1).length, SIZE)
  assert.equal(assembler.bytesOf(2).length, SIZE)
  assert.equal(createHash('sha256').update(assembler.bytesOf(1)).digest('hex'), hash1, 'stream 1 SHA-256 identical — zero bytes lost')
  assert.equal(createHash('sha256').update(assembler.bytesOf(2)).digest('hex'), hash2, 'stream 2 SHA-256 identical — zero bytes lost')
  sessionA.closeAll()
  sessionB.closeAll()
})

test('survives throwing sendFrame while path is none, flushes immediately on flushInflight, coalesces queued small writes, and honors SACK bitmap at ack=0', async () => {
  const assembler = makeAssembler()
  let pathReady = false
  const wire = []
  let sessionB
  const sessionA = new PeerArqSession({
    windowSize: 2,
    chunkSize: 200,
    rtoMs: 500, // deliberately large so flushInflight() proves instant delivery (<80ms)
    sendFrame: (frameType, streamId, payload, ack) => {
      if (!pathReady) throw new Error('no physical path for peer')
      const copy = Buffer.from(payload)
      wire.push({ frameType, streamId, payload: copy, ack })
      queueMicrotask(() => sessionB.handleFrame(frameType, streamId, copy, ack))
    },
  })
  sessionB = new PeerArqSession({
    windowSize: 2,
    chunkSize: 200,
    onStreamData: assembler.onStreamData,
    sendFrame: (frameType, streamId, payload, ack) => {
      if (!pathReady) throw new Error('no physical path for peer')
      const copy = Buffer.from(payload)
      queueMicrotask(() => sessionA.handleFrame(frameType, streamId, copy, ack))
    },
  })

  try {
    // Enqueue 6 small writes while pathReady === false (sendFrame throws!):
    // First 2 enter inflight (seq 0, seq 1); next 4 queue behind windowSize=2 and coalesce!
    const writes = [
      sessionA.write(1, Buffer.from('token-0\n')),
      sessionA.write(1, Buffer.from('token-1\n')),
      sessionA.write(1, Buffer.from('token-2\n')),
      sessionA.write(1, Buffer.from('token-3\n')),
      sessionA.write(1, Buffer.from('token-4\n')),
      sessionA.write(1, Buffer.from('token-5\n')),
      sessionA.finish(1),
    ]

    const t0 = Date.now()
    pathReady = true
    sessionA.flushInflight()
    await Promise.all(writes)
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 200, `flushInflight delivered in ${elapsed}ms without waiting 500ms RTO`)
    assert.equal(
      assembler.bytesOf(1).toString('utf8'),
      'token-0\ntoken-1\ntoken-2\ntoken-3\ntoken-4\ntoken-5\n',
    )
    assert.equal(assembler.finalOf(1), true)
    const dataFrames = wire.filter((f) => f.frameType === PeerFrameType.DATA)
    assert.equal(dataFrames.length, 3, `expected 3 coalesced DATA frames, got ${dataFrames.length}`)

    // Verify SACK bitmap when ack === 0 (seq 0 dropped, seq 1 & 2 received):
    const sentSeqs = []
    const sackSender = new PeerArqSession({
      windowSize: 8,
      chunkSize: 50,
      rtoMs: 60,
      sendFrame: (frameType, _streamId, payload) => {
        if (frameType === PeerFrameType.DATA) sentSeqs.push(subheaderOf(payload).seq)
      },
    })
    const p0 = sackSender.write(9, Buffer.from('frag-0'))
    const p1 = sackSender.write(9, Buffer.from('frag-1'))
    const p2 = sackSender.write(9, Buffer.from('frag-2'))
    assert.deepEqual(sentSeqs, [0, 1, 2])
    // Peer lost seq=0 so cumulative ack=0; bitmap bit1 (seq 1) + bit2 (seq 2) = (1 << 1) | (1 << 2) = 0b110 = 6
    const bitmap = Buffer.alloc(16)
    bitmap[0] = (1 << 1) | (1 << 2)
    sackSender.handleFrame(PeerFrameType.SACK, 9, bitmap, 0)
    await Promise.all([p1, p2]) // p1 & p2 MUST settle immediately from the ack=0 SACK bitmap!
    await sleep(80) // Let RTO fire once: ONLY seq 0 should retransmit, NOT seq 1 or 2!
    assert.deepEqual(sentSeqs, [0, 1, 2, 0], 'only lost seq 0 retransmitted; seq 1 & 2 were selectively ACKed at ack=0')
    sackSender.handleFrame(PeerFrameType.SACK, 9, Buffer.alloc(16), 3)
    await p0
    sackSender.closeAll()
  } finally {
    sessionA.closeAll()
    sessionB.closeAll()
  }
})

test('T4: setTransportProfile dynamically bounds inflight window and initial RTO', async () => {
  // 1. Defaults preserve 64 window and 120ms RTO.
  {
    const { session, sent, clock } = makeSession({ chunkSize: 100 })
    const p = session.write(1, Buffer.alloc(64 * 100, 0xaa))
    p.catch(() => {})
    assert.equal(session.inflightTotal(), 64, 'default windowSize allows 64 fragments inflight')
    assert.equal(sent.length, 64)
    clock.advance(119)
    assert.equal(sent.length, 64, 'no retransmit before default 120ms RTO')
    clock.advance(1)
    assert.equal(sent.length, 128, 'retransmits at default 120ms RTO')
    session.closeAll()
  }

  // 2. Switching to { windowSize: 16, rtoMs: 320 } caps inflight at 16 and delays first RTO to 320ms.
  {
    const { session, sent, clock } = makeSession({ chunkSize: 100 })
    session.setTransportProfile({ windowSize: 16, rtoMs: 320 })
    const p = session.write(1, Buffer.alloc(64 * 100, 0xbb))
    p.catch(() => {})
    assert.equal(session.inflightTotal(), 16, 'at most 16 fragments inflight under p2p profile')
    assert.equal(session.queuedTotal(), 48)
    assert.equal(sent.length, 16)

    clock.advance(200)
    assert.equal(sent.length, 16, '200ms must not trigger premature retransmission under 320ms RTO')

    clock.advance(150) // total 350ms >= 320ms
    assert.equal(sent.length, 32, 'all 16 inflight fragments retransmit once after 320ms RTO')

    assert.throws(() => session.setTransportProfile({ windowSize: 1.5 }), RangeError)
    assert.throws(() => session.setTransportProfile({ rtoMs: NaN }), RangeError)
    session.setTransportProfile({ windowSize: 200, rtoMs: 2500 })
    assert.equal(session.inflightTotal(), 64, 'widening window back to 64 immediately pumps queued fragments')
    assert.equal(session.queuedTotal(), 0)
    session.closeAll()
  }
})

function lifecycleFrame(seq, text = '', fin = false) {
  const b = Buffer.alloc(5 + Buffer.byteLength(text))
  b[0] = +fin
  b.writeUInt32BE(seq, 1)
  b.write(text, 5)
  return b
}

function lifecycleSession(options = {}) {
  const c = manualClock()
  const sent = []
  const arq = new PeerArqSession({ clock: c, sendFrame: (...f) => sent.push(f), ...options })
  return { arq, c, sent }
}

test('blocked expected DATA and out-of-order FIN are never selectively acknowledged', () => {
  const { arq, sent } = lifecycleSession({ onStreamData: () => false })
  arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(0, 'a'), 0)
  arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(1, '', true), 0)
  assert.equal(sent.at(-1)[3], 0)
  assert.equal(sent.at(-1)[2][0], 0, 'neither unaccepted expected data nor undelivered FIN is SACKed')
  arq.closeAll()
})

test('FIN promise requires cumulative ACK even when peer SACK bitmap includes FIN', async () => {
  const { arq } = lifecycleSession()
  let finished = false
  const p = arq.finish(1).then(() => { finished = true })
  arq.handleFrame(PeerFrameType.SACK, 1, Buffer.from([1]), 0)
  await Promise.resolve()
  assert.equal(finished, false)
  arq.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 1)
  await p
  arq.closeAll()
})

test('lost RST and RST ACK retry without loops, then release all timers', () => {
  const a = lifecycleSession({ retryTimeoutMs: 1000 })
  const b = lifecycleSession()
  let resets = 0
  b.arq.onStreamReset = () => resets++
  a.arq.reset(1) // drop first RST
  a.c.advance(120)
  assert.equal(a.sent.filter((f) => f[0] === PeerFrameType.RST).length, 2)
  let req = a.sent.at(-1)
  assert.equal(req[2][0], 1)
  b.arq.handleFrame(...req) // drop first ACK
  a.c.advance(240)
  req = a.sent.at(-1)
  b.arq.handleFrame(...req)
  assert.equal(b.sent.at(-1)[2][0], 2)
  a.arq.handleFrame(...b.sent.at(-1))
  const count = a.sent.length
  a.c.advance(10000)
  assert.equal(a.sent.length, count)
  assert.equal(a.c.pendingCount(), 0)
  assert.equal(resets, 1)
  a.arq.closeAll()
  b.arq.closeAll()
})

test('retired stream never resurrects after final ACK cache expiry or many later streams', () => {
  let delivered = 0
  const { arq, c } = lifecycleSession({ onStreamData: () => { delivered++ } })
  arq.reset(1)
  for (let id = 3; id < 2200; id += 2) arq.reset(id)
  c.advance(120000)
  arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(0, 'late legacy retry'), 0)
  assert.equal(delivered, 0)
  arq.closeAll()
})

test('DATA no-progress expires but idle live stream does not', async () => {
  const closed = []
  const { arq, c } = lifecycleSession({ retryTimeoutMs: 1000, onStreamClosed: (...args) => closed.push(args) })
  const p = arq.write(1, Buffer.from('lost'))
  c.advance(1100)
  assert.equal(closed.length, 1)
  await assert.rejects(p, /progress|timeout/)
  const q = arq.write(2, Buffer.from('ok'))
  arq.handleFrame(PeerFrameType.ACK, 2, Buffer.alloc(0), 1)
  await q
  c.advance(120000)
  assert.equal(closed.length, 1)
  arq.closeAll()
})

test('lost final ACK is recovered from terminal cache after receiver released live state', async () => {
  const a = lifecycleSession()
  const b = lifecycleSession()
  const pa = a.arq.finish(1)
  const pb = b.arq.finish(1)
  b.arq.handleFrame(...a.sent[0])
  a.arq.handleFrame(...b.sent[0])
  // Deliver ACK only to B. B is now closed and A must retransmit its FIN.
  b.arq.handleFrame(...a.sent.at(-1))
  await pb
  assert.equal(b.arq.active.size, 0)
  a.c.advance(120)
  b.arq.handleFrame(...a.sent.at(-1))
  a.arq.handleFrame(...b.sent.at(-1))
  await pa
  assert.equal(a.arq.active.size, 0)
  a.arq.closeAll()
  b.arq.closeAll()
})

test('progressing transfers outlive retry timeout while fresh writes cannot extend a blackhole', async () => {
  const { arq, c } = lifecycleSession({ retryTimeoutMs: 1000 })
  for (let seq = 0; seq < 100; seq++) {
    const p = arq.write(1, Buffer.alloc(1))
    c.advance(900)
    arq.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), seq + 1)
    await p
  }
  assert.ok(arq.active.has(1), '90 second active stream is healthy')
  const lost = arq.write(2, Buffer.from('lost'))
  for (let i = 0; i < 11; i++) { void arq.write(2, Buffer.alloc(1)).catch(() => {}); c.advance(100) }
  await assert.rejects(lost, /no-progress/)
  arq.closeAll()
})

test('terminal capacity reserves active streams and never evicts fresh ACK or retired ranges', async () => {
  const { arq, c } = lifecycleSession({ maxTerminalRecords: 2, maxRetiredRanges: 3, terminalTtlMs: 1000, retryTimeoutMs: 500 })
  const a = arq.write(1, Buffer.alloc(1))
  const b = arq.write(5, Buffer.alloc(1))
  await assert.rejects(arq.write(9, Buffer.alloc(1)), /capacity/)
  arq.reset(1)
  arq.reset(5)
  await assert.rejects(a)
  await assert.rejects(b)
  await assert.rejects(arq.write(9, Buffer.alloc(1)), /capacity/)
  c.advance(1100)
  arq.reset(9)
  c.advance(1100)
  for (let id = 13; id < 1000; id += 4) arq.handleFrame(PeerFrameType.DATA, id, lifecycleFrame(0, 'rejected'), 0)
  assert.equal(arq.retired[1].length, 3)
  assert.equal(arq.active.size, 0)
  arq.closeAll()
})

for (const cancel of [true, false]) {
  test(`capacity-${cancel ? 'cancelled' : 'rejected'} ID stays retired after capacity recovers`, () => {
    const received = []
    const { arq, sent } = lifecycleSession({ maxStreams: 1, onStreamData: (id) => { received.push(id) } })
    arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(0, 'active'), 0)
    arq.handleFrame(cancel ? PeerFrameType.RST : PeerFrameType.DATA, 3, cancel ? Buffer.from([1]) : lifecycleFrame(0, 'refused'), 0)
    assert.equal(sent.at(-1)[0], PeerFrameType.RST)
    arq.reset(1)
    arq.handleFrame(PeerFrameType.DATA, 3, lifecycleFrame(0, 'late'), 0)
    assert.deepEqual(received, [1])
    arq.closeAll()
  })
}

test('exhausted retirement history permanently rejects new IDs while active stream can finish', async () => {
  const received = []
  const errors = []
  const { arq, c, sent } = lifecycleSession({
    maxStreams: 1,
    maxRetiredRanges: 2,
    onStreamData: (id) => { received.push(id) },
    onAdmissionClosed: (error) => errors.push(error.message),
  })
  arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(0, 'head'), 0)
  arq.handleFrame(PeerFrameType.RST, 5, Buffer.from([1]), 0)
  arq.handleFrame(PeerFrameType.RST, 9, Buffer.from([1]), 0)
  assert.equal(errors.length, 1)
  assert.match(errors[0], /rejoin/)
  arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(1, 'still active'), 0)
  const finish = arq.finish(1)
  arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(2, '', true), 1)
  await finish
  assert.equal(arq.active.size, 0)
  arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(2, '', true), 1)
  assert.equal(sent.at(-1)[0], PeerFrameType.SACK, 'existing stream final ACK recovery survives closed admission')
  assert.equal(sent.at(-1)[3], 3)
  c.advance(120000)
  for (let id = 5; id < 4000; id += 4) arq.handleFrame(PeerFrameType.DATA, id, lifecycleFrame(0, 'late'), 0)
  assert.deepEqual(received, [1, 1, 1])
  await assert.rejects(arq.write(4001, Buffer.alloc(1)), /rejoin/)
  assert.throws(() => arq.tryWrite(4001, Buffer.alloc(1)), /rejoin/)
  assert.ok(arq.retired[0].length + arq.retired[1].length <= 2)
  assert.equal(errors.length, 1)
  arq.closeAll()
})

test('synchronous resume during delivery never delivers the same frame twice', () => {
  let calls = 0
  const { arq } = lifecycleSession({ onStreamData: (id) => { calls++; if (calls < 3) arq.resume(id) } })
  arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(0, 'x'), 0)
  assert.equal(calls, 1)
  arq.closeAll()
})

test('out-of-order traffic cannot consume space reserved for the missing expected frame', () => {
  const received = []
  const { arq } = lifecycleSession({ maxSessionBytes: 32, maxStreams: 2, onStreamData: (id, bytes) => received.push([id, bytes.length]) })
  arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(1, 'x'.repeat(16)), 0)
  arq.handleFrame(PeerFrameType.DATA, 2, lifecycleFrame(1, 'y'.repeat(16)), 0)
  arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(0, 'head'), 0)
  arq.handleFrame(PeerFrameType.DATA, 2, lifecycleFrame(0, 'head'), 0)
  assert.ok(received.some(([id]) => id === 1) && received.some(([id]) => id === 2), 'both missing heads can make progress')
  assert.ok(arq.bufferedReceiveBytes() <= 32)
  arq.closeAll()
})

test('1000 graceful duplex closes release live state and late FIN is re-ACKed', async () => {
  const closed = []
  const { arq, sent } = lifecycleSession({ onStreamClosed: (id) => closed.push(id) })
  for (let id = 1; id <= 1000; id++) {
    const p = arq.finish(id)
    arq.handleFrame(PeerFrameType.DATA, id, lifecycleFrame(0, '', true), 1)
    await p
  }
  assert.equal(closed.length, 1000)
  assert.equal(arq.txStreams.size, 0)
  assert.equal(arq.rxStreams.size, 0)
  arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(0, '', true), 0)
  assert.equal(sent.at(-1)[0], PeerFrameType.SACK)
  assert.equal(sent.at(-1)[3], 1)
  arq.closeAll()
})

test('isRxComplete tracks whether inbound FIN has been delivered', () => {
  let blocked = true
  const { arq } = lifecycleSession({ onStreamData: () => !blocked })
  assert.equal(arq.isRxComplete(1), false)
  arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(0, 'head'), 0)
  assert.equal(arq.isRxComplete(1), false)
  arq.handleFrame(PeerFrameType.DATA, 1, lifecycleFrame(1, '', true), 0)
  assert.equal(arq.isRxComplete(1), false, 'blocked delivery must not mark rx complete')
  blocked = false
  arq.resume(1)
  assert.equal(arq.isRxComplete(1), true)
  arq.closeAll()
})

test('backpressure SACKs keep inflight stream alive past retryTimeoutMs up to 3x cap, while blackhole still times out at 1x', async () => {
  // 1. Backpressure keeps stream alive past retryTimeoutMs=100ms, then completes on progress.
  {
    const { session, clock } = makeSession({ retryTimeoutMs: 100, chunkSize: 100, windowSize: 4 })
    const p = session.write(1, Buffer.alloc(400, 0xab))
    assert.equal(session.inflightTotal(), 4)
    clock.advance(60)
    session.handleFrame(PeerFrameType.SACK, 1, Buffer.alloc(8), 0)
    clock.advance(60) // t=120 > retryTimeoutMs(100)
    assert.equal(session.inflightTotal(), 4, 'stream must survive past 1x retryTimeoutMs while peer sends SACK')
    session.handleFrame(PeerFrameType.SACK, 1, Buffer.alloc(8), 0)
    clock.advance(60) // t=180
    session.handleFrame(PeerFrameType.SACK, 1, Buffer.alloc(8), 4)
    await p
    session.closeAll()
  }

  // 2. Permanent stall with non-advancing SACKs still caps at 3 * retryTimeoutMs.
  {
    const { session, clock } = makeSession({ retryTimeoutMs: 100, chunkSize: 100 })
    const p = session.write(1, Buffer.alloc(100, 0xcd))
    for (let t = 50; t < 300; t += 50) {
      clock.advance(50)
      session.handleFrame(PeerFrameType.SACK, 1, Buffer.alloc(8), 0)
    }
    clock.advance(50) // t=300 === 3 * retryTimeoutMs
    await assert.rejects(p, /no-progress timeout/)
    session.closeAll()
  }

  // 3. True blackhole with zero SACKs still expires at 1 * retryTimeoutMs.
  {
    const { session, clock } = makeSession({ retryTimeoutMs: 100, chunkSize: 100 })
    const p = session.write(1, Buffer.alloc(100, 0xef))
    clock.advance(100)
    await assert.rejects(p, /no-progress timeout/)
    session.closeAll()
  }
})

test('T2.1: zero-SACK stall triggers onStallSuspected exactly once on first RTO >= stallSuspectMs without storming', async () => {
  assert.throws(() => new PeerArqSession({ sendFrame: () => {}, stallSuspectMs: -1 }), RangeError)
  assert.throws(() => new PeerArqSession({ sendFrame: () => {}, stallSuspectMs: 1.5 }), RangeError)

  const stalled = []
  const { session, sent, clock } = makeSession({
    chunkSize: 100,
    stallSuspectMs: 1_000,
    onStallSuspected: (streamId) => stalled.push({ streamId, at: clock.now() }),
  })
  const p = session.write(7, Buffer.alloc(200, 0x11)) // 2 fragments
  p.catch(() => {})
  assert.equal(sent.length, 2)

  // RTO schedule: 120, +240=360, +480=840 (< 1000ms) -> 0 stall reports
  clock.advance(840)
  assert.deepEqual(stalled, [], 'no stall report before stallSuspectMs')

  // Next RTO at 840 + 960 = 1800ms >= 1000ms -> exactly 1 report across both fragments
  clock.advance(960)
  assert.deepEqual(stalled, [{ streamId: 7, at: 1800 }], 'exactly one stall report on first RTO past stallSuspectMs')

  // Subsequent RTOs at 2800, 3800, 4800 must not storm
  clock.advance(3_000)
  assert.equal(stalled.length, 1, 'no repeat stall storm on subsequent RTOs')

  // stallSuspectMs: 0 disables stall detection
  const disabledStalled = []
  const disabled = makeSession({
    chunkSize: 100,
    stallSuspectMs: 0,
    onStallSuspected: (streamId) => disabledStalled.push(streamId),
  })
  disabled.session.write(1, Buffer.alloc(100, 0x22)).catch(() => {})
  disabled.clock.advance(10_000)
  assert.deepEqual(disabledStalled, [], 'stallSuspectMs=0 disables stall detection')

  session.closeAll()
  disabled.session.closeAll()
  assert.equal(clock.pendingCount(), 0)
  assert.equal(disabled.clock.pendingCount(), 0)
})

test('T2.2: idle stream for 10s after draining inflight does not false-trigger on next write RTO', async () => {
  const stalled = []
  const { session, clock } = makeSession({
    chunkSize: 100,
    stallSuspectMs: 3_500,
    onStallSuspected: (streamId) => stalled.push({ streamId, at: clock.now() }),
  })
  const p1 = session.write(3, Buffer.alloc(50, 0xaa))
  session.handleFrame(PeerFrameType.ACK, 3, Buffer.alloc(0), 1)
  await p1
  assert.equal(session.inflightTotal(), 0)

  // Keep stream open and idle for 10s
  clock.advance(10_000)
  assert.deepEqual(stalled, [])

  // Second write drops once and hits 120ms RTO -> must NOT false-report due to old stream timestamps
  const p2 = session.write(3, Buffer.alloc(50, 0xbb))
  p2.catch(() => {})
  clock.advance(120)
  assert.deepEqual(stalled, [], '120ms RTO after 10s idle must not false-report stall')

  // Only after the second write itself stalls >= 3500ms does it report (at 10000 + 3800 = 13800)
  clock.advance(3_680)
  assert.deepEqual(stalled, [{ streamId: 3, at: 13_800 }])

  session.handleFrame(PeerFrameType.ACK, 3, Buffer.alloc(0), 2)
  await p2
  session.closeAll()
  assert.equal(clock.pendingCount(), 0)
})

test('T2.3: receiver backpressure zero-advancing SACKs prevent false stall detection past 5s', async () => {
  const stalled = []
  const { session, clock } = makeSession({
    chunkSize: 100,
    onStallSuspected: (streamId) => stalled.push({ streamId, at: clock.now() }),
  })
  const p = session.write(5, Buffer.alloc(200, 0xcc))
  assert.equal(session.inflightTotal(), 2)

  // Peer repeatedly sends zero-advancing SACK (ack === tx.cumulative === 0) for 5s
  for (let t = 0; t < 5_000; t += 500) {
    clock.advance(500)
    session.handleFrame(PeerFrameType.SACK, 5, emptyBitmap(), 0)
  }
  assert.deepEqual(stalled, [], 'zero-advancing backpressure SACK at ack=0 prevents stall report')

  // Advance cumulative to 1, then send zero-advancing SACK at ack=1 for another 5s
  session.handleFrame(PeerFrameType.SACK, 5, emptyBitmap(), 1)
  for (let t = 0; t < 5_000; t += 500) {
    clock.advance(500)
    session.handleFrame(PeerFrameType.SACK, 5, emptyBitmap(), 1)
  }
  assert.deepEqual(stalled, [], 'zero-advancing SACK at ack=1 prevents stall report')

  // Once SACKs stop arriving for >= 3500ms, the next RTO reports stall
  clock.advance(4_000)
  assert.equal(stalled.length, 1)
  assert.equal(stalled[0].streamId, 5)

  session.handleFrame(PeerFrameType.ACK, 5, Buffer.alloc(0), 2)
  await p
  session.closeAll()
  assert.equal(clock.pendingCount(), 0)
})

test('T2.4: synchronous flushInflight() inside onStallSuspected neither double-sends DATA nor leaks timers', async () => {
  const stalled = []
  let sentDuringCallback = 0
  let sentAfterStallRto = 0
  let sessionRef
  const { session, sent, clock } = makeSession({
    chunkSize: 100,
    stallSuspectMs: 1_000,
    onStallSuspected: (streamId) => {
      stalled.push({ streamId, at: clock.now() })
      const before = sent.length
      sessionRef.flushInflight()
      sentDuringCallback = sent.length - before
    },
  })
  sessionRef = session

  const p = session.write(9, Buffer.alloc(200, 0xdd)) // 2 fragments: seq 0, 1
  // Advance up to t=1799 (RTOs at 120, 360, 840 already happened: 2 initial + 3*2 retransmits = 8 frames)
  clock.advance(1_799)
  assert.equal(stalled.length, 0)
  const sentBeforeStallTick = sent.length

  // Advance 1ms to t=1800: frag 0 onRto triggers onStallSuspected -> flushInflight() sends seq 0 and seq 1 once each.
  // Re-entry guard must return early so frag 0 does NOT send a second DATA or overwrite frag.timer.
  // frag 1's timer was cleared & re-armed to +120ms by flushInflight(), so frag 1 does NOT fire at t=1800 either.
  clock.advance(1)
  sentAfterStallRto = sent.length - sentBeforeStallTick
  assert.equal(stalled.length, 1)
  assert.equal(sentDuringCallback, 2, 'flushInflight sent each inflight fragment once')
  assert.equal(sentAfterStallRto, 2, 'onRto did not double-send DATA after synchronous flushInflight')

  // Verify frag.rto was reset to 120ms and no leaked timer remains from old backoff:
  // Nothing fires before t = 1800 + 120 = 1920
  clock.advance(119)
  assert.equal(sent.length, sentBeforeStallTick + 2, 'no stray timer before reset 120ms RTO')
  clock.advance(1)
  assert.equal(sent.length, sentBeforeStallTick + 4, 'reset 120ms RTO fires cleanly for both fragments')

  // Complete stream and confirm zero pending timers
  session.handleFrame(PeerFrameType.ACK, 9, Buffer.alloc(0), 2)
  await p
  assert.equal(clock.pendingCount(), 0, 'zero pending timers after stream completion')

  // Also test synchronous reset() inside onStallSuspected and throwing listener safety
  const resetStalled = []
  let resetRef
  const r = makeSession({
    chunkSize: 100,
    stallSuspectMs: 1_000,
    onStallSuspected: (streamId) => {
      resetStalled.push(streamId)
      resetRef.reset(streamId)
    },
  })
  resetRef = r.session
  const rp = r.session.write(1, Buffer.alloc(100, 0xee))
  rp.catch(() => {})
  r.clock.advance(1_800)
  assert.deepEqual(resetStalled, [1])
  assert.equal(r.session.inflightTotal(), 0)
  r.session.handleFrame(PeerFrameType.RST, 1, Buffer.from([2]), 0)
  assert.equal(r.clock.pendingCount(), 0, 'zero pending timers after synchronous reset in callback')

  const throwing = makeSession({
    chunkSize: 100,
    stallSuspectMs: 1_000,
    onStallSuspected: () => { throw new Error('boom') },
  })
  const tp = throwing.session.write(1, Buffer.alloc(100, 0xff))
  throwing.clock.advance(1_800)
  assert.ok(throwing.sent.length > 4, 'listener error does not break ARQ retransmission')
  throwing.session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 1)
  await tp
  assert.equal(throwing.clock.pendingCount(), 0)

  session.closeAll()
  r.session.closeAll()
  throwing.session.closeAll()
})

test('Task 4: resume() omits duplicate SACK on no-op flush, Karn SRTT adapts initial RTO, and window scales to ARQ_MAX_WINDOW=160', async () => {
  // 1. resume() omits SACK when rx.expected and rx.buffered.size do not change
  {
    let allowDeliver = false
    const { session, sent } = makeSession({
      chunkSize: 100,
      onStreamData: () => allowDeliver,
    })
    // Deliver seq 0 while consumer rejects -> buffered at seq 0, 1 SACK emitted by onData
    const h0 = Buffer.alloc(5 + 10)
    h0.writeUInt32BE(0, 1)
    session.handleFrame(PeerFrameType.DATA, 1, h0, 0)
    assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 1)

    // Calling resume() while consumer still refuses must NOT emit a duplicate SACK
    session.resume(1)
    session.resume(1)
    assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 1, 'no-op resume() must not emit duplicate SACK')

    // Once consumer accepts, resume() advances rx.expected and emits 1 SACK
    allowDeliver = true
    session.resume(1)
    assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 2)
    session.closeAll()
  }

  // 2. Karn SRTT adapts initial RTO at 350ms RTT, ignores retransmitted samples, and resets on setTransportProfile
  {
    const { session, sent, clock } = makeSession({ chunkSize: 100, rtoMs: 120, rtoMaxMs: 1000 })
    const p1 = session.write(1, Buffer.alloc(100, 0x11))
    assert.equal(sent.length, 1)

    // First transmission retransmits at 120ms and 120+240=360ms (retransmitted = true)
    clock.advance(120)
    assert.equal(sent.length, 2)
    // ACK arrives at 350ms for retransmitted frag -> Karn's rule ignores RTT sample, srttMs stays null
    clock.advance(230)
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 1)
    await p1

    // Verify Karn's rule: srttMs stayed null, so a fresh fragment at rtoMs=120 still retransmits at 120ms
    const beforeKarnCheck = sent.length
    const pCheck = session.write(1, Buffer.alloc(100, 0x1a))
    clock.advance(119)
    assert.equal(sent.length, beforeKarnCheck + 1)
    clock.advance(1)
    assert.equal(sent.length, beforeKarnCheck + 2, 'Karn rule: retransmitted ACK must not inflate srttMs')
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 2)
    await pCheck

    // Sample clean 350ms first-tx RTT with rtoMs: 400 -> RFC 6298 srtt=350, rttvar=87.5 -> RTO=700ms
    session.setTransportProfile({ rtoMs: 400 })
    const beforeP2 = sent.length
    const p2 = session.write(1, Buffer.alloc(100, 0x22))
    clock.advance(350) // < 400ms, so NOT retransmitted
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 3)
    await p2

    // Now srttMs = 350ms -> adapted RTO = 350 + 4 * 87.5 = 700ms
    const p3 = session.write(1, Buffer.alloc(100, 0x33))
    p3.catch(() => {})
    assert.equal(sent.length, beforeP2 + 2) // 1 for p2, 1 for p3
    clock.advance(699)
    assert.equal(sent.length, beforeP2 + 2, 'adapted 700ms RTO must not retransmit at 699ms')
    clock.advance(1)
    assert.equal(sent.length, beforeP2 + 3, 'retransmits at adapted 700ms RTO')

    // setTransportProfile resets srttMs -> next fragment uses profile rtoMs=120 again
    session.setTransportProfile({ windowSize: 160, rtoMs: 120 })
    const p4 = session.write(3, Buffer.alloc(160 * 100, 0x44))
    p4.catch(() => {})
    assert.equal(session.inflightTotal(), 161, '160 fragments on stream 3 + 1 on stream 1')
    const sentBefore120 = sent.length
    clock.advance(120)
    assert.ok(sent.length > sentBefore120, 'setTransportProfile resets srttMs so 120ms RTO applies immediately')
    session.closeAll()
  }
})

test('Slice 1: expanded limits (ARQ_MAX_WINDOW=2048, 4MiB stream / 16MiB session) and AIMD cwnd ramp/backoff', async () => {
  // 1. Constants & expanded stream/session admission budgets
  assert.equal(ARQ_MAX_WINDOW, 2048)
  {
    const { session, clock } = makeSession({ chunkSize: 1000 })
    // 4 MiB fits on a single stream; > 4 MiB overflows single stream
    assert.equal(session.tryWrite(1, Buffer.alloc(4 * 1024 * 1024, 0x11)), true, '4 MiB fits default maxStreamBytes')
    assert.equal(session.tryWrite(1, Buffer.alloc(1, 0x11)), false, 'exceeding 4 MiB on one stream is rejected')
    // Subsequent streams can reach up to 16 MiB session budget
    for (const sid of [3, 5, 7]) {
      assert.equal(session.tryWrite(sid, Buffer.alloc(4 * 1024 * 1024, 0x22)), true, `stream ${sid} admitted within 16 MiB session cap`)
    }
    assert.equal(session.tryWrite(9, Buffer.alloc(1, 0x22)), false, 'exceeding 16 MiB session cap is rejected')
    session.closeAll()
    assert.equal(clock.pendingCount(), 0)
  }

  // 2. Window accepts up to ARQ_MAX_WINDOW=2048 (clamped above 2048)
  {
    const { session } = makeSession({ chunkSize: 100 })
    session.setTransportProfile({ windowSize: 2500, rtoMs: 120 })
    const p = session.write(1, Buffer.alloc(2100 * 100, 0x33))
    p.catch(() => {})
    assert.equal(session.inflightTotal(), 2048, 'windowSize clamps at ARQ_MAX_WINDOW=2048')
    assert.equal(session.queuedTotal(), 52)
    session.closeAll()
  }

  // 3. Fixed-window mode (no initialWindowSize) preserves fixed window even after RTO loss
  {
    const { session, sent, clock } = makeSession({ chunkSize: 100 })
    session.setTransportProfile({ windowSize: 160, rtoMs: 120 })
    const p = session.write(1, Buffer.alloc(200 * 100, 0x44))
    p.catch(() => {})
    assert.equal(session.inflightTotal(), 160)
    clock.advance(120) // RTO loss triggers, must NOT shrink fixed window
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 10)
    assert.equal(session.inflightTotal(), 160, 'fixed window stays 160 after loss when initialWindowSize is omitted')
    session.closeAll()
  }

  // 4. AIMD mode: slow-start ramp 32 -> 160 on clean ACKs, RTO halves once per RTT down to minWindowSize=16
  {
    const { session, sent, clock } = makeSession({ chunkSize: 100, rtoMs: 120, rtoMaxMs: 1000 })
    session.setTransportProfile({ windowSize: 160, initialWindowSize: 32, minWindowSize: 16, rtoMs: 120 })
    assert.throws(() => session.setTransportProfile({ initialWindowSize: 0 }), RangeError)
    assert.throws(() => session.setTransportProfile({ minWindowSize: 0 }), RangeError)

    const p = session.write(1, Buffer.alloc(300 * 100, 0x55))
    p.catch(() => {})
    assert.equal(session.inflightTotal(), 32, 'AIMD starts inflight at initialWindowSize=32')

    // Ack 32 clean fragments one by one at t=20ms -> slow start doubles cwnd to 64
    clock.advance(20)
    for (let ack = 1; ack <= 32; ack++) {
      session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), ack)
    }
    assert.equal(session.inflightTotal(), 64, 'slow start grows cwnd 32 -> 64 after 32 clean ACKs')

    // Ack another 64 clean fragments (32..95) -> cwnd grows 64 -> 128 (nextSeq=224)
    clock.advance(20)
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 96)
    assert.equal(session.inflightTotal(), 128, 'slow start grows cwnd 64 -> 128')

    // Ack another 32 clean fragments (96..127) -> cwnd reaches windowSize=160 (inflight 128..287)
    clock.advance(20)
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 128)
    assert.equal(session.inflightTotal(), 160, 'slow start caps cwnd at windowSize=160')

    // Induce a single RTO loss episode across all 160 inflight packets at t+120ms:
    // cwnd must halve ONCE (160 -> 80), NOT once per fragment!
    const sentBeforeLoss = sent.length
    clock.advance(120)
    assert.equal(sent.length, sentBeforeLoss + 160, 'all 160 inflight fragments hit single RTO')
    // Acknowledge 100 packets (128..227) -> remaining 60 + 12 queued (288..299) = 72 <= cwnd=80 pump immediately
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 228)
    assert.equal(session.inflightTotal(), 72, 'only 72 fragments remain (228..299) <= cwnd=80 after single-RTT halving')
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 300)
    await p

    // Verify minWindow floor: repeated losses floor cwnd at minWindowSize=16
    // cwnd is currently 80, so write 100 fragments (80 inflight 0..79, 20 queued 80..99).
    const p2 = session.write(3, Buffer.alloc(100 * 100, 0x66))
    p2.catch(() => {})
    for (let round = 0; round < 5; round++) {
      clock.advance(1000)
    }
    session.handleFrame(PeerFrameType.ACK, 3, Buffer.alloc(0), 80)
    // Out of the 20 queued fragments (80..99), only minWindowSize=16 pump into inflight
    assert.equal(session.inflightTotal(), 16, 'AIMD floors cwnd at minWindowSize=16')
    assert.equal(session.queuedTotal(), 4)
    session.closeAll()
  }
})

test('Slice 1: coalesced in-order SACK coalesces up to N frames, flushes on timer/FIN/OOO/duplicate/backpressure/resume, zero leaks', async () => {
  const dataFrame = (seq, size = 10, fin = false) => {
    const b = Buffer.alloc(5 + size, 0x77)
    b[0] = fin ? STREAM_FLAG_FIN : 0
    b.writeUInt32BE(seq, 1)
    return b
  }

  // 1. Coalesces 5 in-order frames, emits 1 SACK on 6th, and flushes tail after sackCoalesceMs=2
  {
    const delivered = []
    const { session, sent, clock } = makeSession({
      sackCoalesceFrames: 6,
      sackCoalesceMs: 2,
      onStreamData: (_sid, chunk, fin) => { delivered.push({ len: chunk.length, fin }); return true },
    })
    for (let seq = 0; seq < 5; seq++) {
      session.handleFrame(PeerFrameType.DATA, 1, dataFrame(seq), 0)
    }
    assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 0, 'first 5 in-order frames coalesce SACK')
    assert.equal(clock.pendingCount(), 1, 'coalesce timer armed')

    // 6th frame hits sackCoalesceFrames=6 -> immediate SACK, timer cleared
    session.handleFrame(PeerFrameType.DATA, 1, dataFrame(5), 0)
    const sacksAfter6 = sent.filter((f) => f.frameType === PeerFrameType.SACK)
    assert.equal(sacksAfter6.length, 1, '6th frame emits coalesced SACK')
    assert.equal(sacksAfter6[0].ack, 6)
    assert.equal(clock.pendingCount(), 0, 'coalesce timer cleared after frame-threshold flush')

    // 2 more frames -> timer fires at +2ms
    session.handleFrame(PeerFrameType.DATA, 1, dataFrame(6), 0)
    session.handleFrame(PeerFrameType.DATA, 1, dataFrame(7), 0)
    assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 1)
    clock.advance(1)
    assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 1)
    clock.advance(1)
    const sacksAfterTimer = sent.filter((f) => f.frameType === PeerFrameType.SACK)
    assert.equal(sacksAfterTimer.length, 2, 'tail timer emits SACK after 2ms')
    assert.equal(sacksAfterTimer[1].ack, 8)
    assert.equal(clock.pendingCount(), 0)

    // FIN flushes pending coalesced SACK immediately
    session.handleFrame(PeerFrameType.DATA, 1, dataFrame(8), 0)
    assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 2)
    session.handleFrame(PeerFrameType.DATA, 1, dataFrame(9, 0, true), 0)
    const sacksAfterFin = sent.filter((f) => f.frameType === PeerFrameType.SACK)
    assert.equal(sacksAfterFin.length, 3, 'FIN flushes SACK immediately')
    assert.equal(sacksAfterFin[2].ack, 10)
    assert.equal(clock.pendingCount(), 0)
    session.closeAll()
  }

  // 2. Out-of-order, duplicate, backpressure, and resume() flush immediately
  {
    let allowDeliver = true
    const { session, sent, clock } = makeSession({
      sackCoalesceFrames: 6,
      sackCoalesceMs: 2,
      onStreamData: () => allowDeliver,
    })
    session.handleFrame(PeerFrameType.DATA, 1, dataFrame(0), 0)
    assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 0)

    // OOO seq 2 -> immediate SACK with bitmap
    session.handleFrame(PeerFrameType.DATA, 1, dataFrame(2), 0)
    assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 1, 'OOO triggers immediate SACK')
    assert.equal(clock.pendingCount(), 0)

    // Duplicate seq 0 -> immediate SACK
    session.handleFrame(PeerFrameType.DATA, 1, dataFrame(0), 0)
    assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 2, 'duplicate triggers immediate SACK')

    // Fill gap seq 1 while backpressured -> immediate SACK
    allowDeliver = false
    session.handleFrame(PeerFrameType.DATA, 1, dataFrame(1), 0)
    assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 3, 'backpressure triggers immediate SACK')

    // resume() progresses -> immediate SACK
    allowDeliver = true
    session.resume(1)
    assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 4, 'resume() progress triggers immediate SACK')
    assert.equal(clock.pendingCount(), 0)

    // Verify zero timer leak when stream reset/closed with pending coalesced SACK
    session.handleFrame(PeerFrameType.DATA, 1, dataFrame(3), 0)
    assert.equal(clock.pendingCount(), 1)
    session.closeAll()
    assert.equal(clock.pendingCount(), 0, 'closeAll() clears pending coalesce SACK timer')
  }
})

test('Slice 4: setTransportProfile live updates sackCoalesceFrames (flushing pending SACK on <=1) and stallSuspectMs', () => {
  const dataFrame = (seq, size = 10, fin = false) => {
    const b = Buffer.alloc(5 + size, 0x77)
    b[0] = fin ? STREAM_FLAG_FIN : 0
    b.writeUInt32BE(seq, 1)
    return b
  }
  // 1. Live disable coalescing flushes pending SACK timer immediately and sends immediate SACKs thereafter
  let stalls = 0
  const { session, sent, clock } = makeSession({
    sackCoalesceFrames: 6,
    sackCoalesceMs: 2,
    stallSuspectMs: 3500,
    onStallSuspected: () => { stalls += 1 },
  })
  session.handleFrame(PeerFrameType.DATA, 1, dataFrame(0), 0)
  assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 0)
  assert.equal(clock.pendingCount(), 1)

  session.setTransportProfile({ sackCoalesceFrames: 1, stallSuspectMs: 1500 })
  assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 1, 'pending coalesced SACK flushed immediately')
  assert.equal(clock.pendingCount(), 0, 'pending coalesce timer cleared')

  session.handleFrame(PeerFrameType.DATA, 1, dataFrame(1), 0)
  assert.equal(sent.filter((f) => f.frameType === PeerFrameType.SACK).length, 2, 'subsequent frame emits immediate SACK')

  // 2. Updated stallSuspectMs=1500 triggers stall suspicion on first RTO >= 1500ms (t=1800ms) instead of 3500ms
  const p = session.write(2, Buffer.from('stall-check'))
  p.catch(() => {})
  clock.advance(1799)
  assert.equal(stalls, 0)
  clock.advance(1)
  assert.equal(stalls, 1)

  session.closeAll()
})

test('Perf: Karn lockout breaks via 2-episode backoff and Eifel recovers srttMs and cwnd after spurious RTO', async () => {
  const { session, sent, clock } = makeSession({ chunkSize: 100, rtoMs: 120, rtoMaxMs: 1000 })
  session.setTransportProfile({ windowSize: 256, initialWindowSize: 160, minWindowSize: 32, rtoMs: 120 })
  const p = session.write(1, Buffer.alloc(160 * 100, 0x11))
  p.catch(() => {})
  assert.equal(session.inflightTotal(), 160)

  // Spurious RTO fires at t=120 while 160ms RTT is still in flight; cwnd halves 160 -> 80
  clock.advance(120)
  assert.equal(session.srttMs, null)

  // Original transmission ACKs at t=160 (40ms after spurious RTO < 0.4 * 240ms = 96ms) -> Eifel triggers!
  clock.advance(40)
  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 160)
  await p
  assert.equal(session.srttMs, 160, 'Eifel restores RTT sample from spurious RTO episode')
  assert.ok(session.cwnd >= 160, `Eifel restores cwnd (${session.cwnd}) instead of staying halved`)

  // Next write inherits adapted RTO (> 160ms), avoiding a second 120ms RTO storm
  const before = sent.length
  const p2 = session.write(1, Buffer.alloc(100, 0x22))
  clock.advance(160)
  assert.equal(sent.length, before + 1, 'no premature RTO at 160ms once Eifel learned RTT')
  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 161)
  await p2

  // Verify 2-episode backoff when srttMs remains null (e.g. genuine 600ms RTT with rtoMs=120)
  const lockout = makeSession({ chunkSize: 100, rtoMs: 120, rtoMaxMs: 1000 })
  const lp1 = lockout.session.write(1, Buffer.alloc(100, 0x33))
  lp1.catch(() => {})
  lockout.clock.advance(120) // episode 1
  lockout.clock.advance(240) // episode 2 -> rtoBackoffFactor becomes 2
  const lp2 = lockout.session.write(3, Buffer.alloc(100, 0x44))
  lp2.catch(() => {})
  const sentBefore2 = lockout.sent.length
  lockout.clock.advance(120)
  assert.equal(lockout.sent.length, sentBefore2, 'backed-off initial RTO skips 120ms after 2 consecutive RTO episodes')
  lockout.clock.advance(120)
  assert.equal(lockout.sent.length, sentBefore2 + 1, 'retransmits at 240ms')

  session.closeAll()
  lockout.session.closeAll()
})

test('Perf: SACK fast retransmit (dupthresh=3) recovers loss before RTO and CUBIC scales cwnd by 0.8x on UDP', async () => {
  const { session, sent, clock } = makeSession({ chunkSize: 100, rtoMs: 500, rtoMaxMs: 1000 })
  session.setTransportProfile({ windowSize: 512, initialWindowSize: 100, minWindowSize: 16, rtoMs: 500 })
  const p = session.write(1, Buffer.alloc(10 * 100, 0x55))
  p.catch(() => {})
  assert.equal(sent.length, 10)

  // Drop seq 0; seq 1, 2, 3 arrive at t=20ms -> 3 packets SACKed above seq 0
  clock.advance(20)
  const bitmap = Buffer.alloc(8)
  bitmap[0] = 0b1110 // bits 1, 2, 3 (seqs 1, 2, 3)
  sent.length = 0
  session.handleFrame(PeerFrameType.SACK, 1, bitmap, 0)

  // Seq 0 must fast-retransmit immediately at t=20ms (well before 500ms RTO); 3 SACKs grow cwnd 100->103 then scale by 0.8x -> 82
  const fastData = sent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq)
  assert.deepEqual(fastData, [0], 'seq 0 fast-retransmits immediately when 3 higher packets are SACKed')
  assert.equal(Math.floor(session.cwnd), 82, 'CUBIC scales UDP cwnd by beta=0.8 on fast retransmit')

  // Subsequent duplicate SACK within cooldown does NOT re-send seq 0 or re-cut cwnd
  sent.length = 0
  bitmap[0] |= 0b10000 // seq 4 arrives
  session.handleFrame(PeerFrameType.SACK, 1, bitmap, 0)
  assert.equal(sent.filter((f) => f.frameType === PeerFrameType.DATA).length, 0)
  assert.equal(Math.floor(session.cwnd), 82)

  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 10)
  await p
  session.closeAll()
})

test('Perf: dynamic SACK bitmap (>64 OOO packets, <=192B) settles seqs 64..200 without RTO', () => {
  const receiverAssembler = makeAssembler()
  const { session: sender, sent, clock } = makeSession({ chunkSize: 100, rtoMs: 120 })
  const { session: receiver, sent: receiverSent } = makeSession({ onStreamData: receiverAssembler.onStreamData })
  sender.setTransportProfile({ windowSize: 256, rtoMs: 120 })
  const p = sender.write(1, Buffer.alloc(201 * 100, 0x66))
  p.catch(() => {})
  assert.equal(sent.length, 201)

  // Deliver seqs 1..200 (seq 0 dropped) -> receiver buffers 200 OOO frames and expands SACK bitmap
  for (let i = 1; i <= 200; i++) {
    receiver.handleFrame(PeerFrameType.DATA, 1, sent[i].payload, 0)
  }
  const latestSack = receiverSent.at(-1)
  assert.equal(latestSack.ack, 0)
  assert.ok(latestSack.payload.byteLength > 8 && latestSack.payload.byteLength <= 192, `expected dynamic SACK bitmap in (8, 192], got ${latestSack.payload.byteLength}`)

  // Feeding this single SACK settles seqs 1..200, leaving only seq 0 inflight!
  sender.handleFrame(PeerFrameType.SACK, 1, latestSack.payload, latestSack.ack)
  assert.equal(sender.inflightTotal(), 1, 'only missing seq 0 remains inflight after dynamic SACK')
  sender.closeAll()
  receiver.closeAll()
  assert.equal(clock.pendingCount(), 0)
})

test('Perf: seedRtt sets initial RTO immediately and smooth pacer spreads bursts cleanly with zero leaked timers', async () => {
  const { session, sent, clock } = makeSession({ chunkSize: 100, rtoMs: 120, rtoMaxMs: 1000, pacing: true })
  session.seedRtt(240)
  session.setTransportProfile({ windowSize: 128, initialWindowSize: 128, minWindowSize: 32, rtoMs: 120, rtoMaxMs: 1000, pacing: true })
  session.seedRtt(240)

  const p = session.write(1, Buffer.alloc(64 * 100, 0x77))
  p.catch(() => {})
  // Smooth pacer emits <= 2ms slice initially instead of blasting all 64 frames in one spike
  assert.ok(sent.length >= 1 && sent.length < 16, `expected initial smooth slice in [1, 16), got ${sent.length}`)
  assert.equal(session.inflightTotal(), sent.length)

  // Advancing ~130ms (across smooth 2ms-4ms slices at cwnd=128, rtt=240ms) drains all 64 frames
  for (let i = 0; i < 40; i++) clock.advance(4)
  assert.equal(sent.length, 64, 'all 64 frames emitted smoothly across pacing intervals')
  assert.equal(session.inflightTotal(), 64)

  // Verify seeded RTT (240ms) raised initial RTO above 120ms (at t=280ms total, no spurious RTO!)
  clock.advance(120)
  assert.equal(sent.length, 64, 'seeded 240ms RTT prevents premature 120ms RTO')

  session.closeAll()
  assert.equal(clock.pendingCount(), 0, 'closeAll clears all pacing and RTO timers')
})

test('Perf: reliableTransport raises RTO ceiling, enables dupthresh=1 fast retransmit, and tolerates WAN RTT jitter', async () => {
  // 1. High RTO ceiling prevents premature RTO at 2999ms
  const rtoCase = makeSession({ chunkSize: 100, rtoMs: 120, rtoMaxMs: 1000 })
  rtoCase.session.setTransportProfile({
    windowSize: 1024,
    initialWindowSize: 256,
    minWindowSize: 64,
    rtoMs: 3000,
    rtoMaxMs: 8000,
    pacing: false,
    reliableTransport: true,
  })
  const p1 = rtoCase.session.write(1, Buffer.alloc(2 * 100, 0x11))
  p1.catch(() => {})
  assert.equal(rtoCase.sent.length, 2)
  rtoCase.clock.advance(2999)
  assert.equal(rtoCase.sent.length, 2, 'must not fire RTO before 3000ms on reliableTransport')
  rtoCase.clock.advance(1)
  assert.equal(rtoCase.sent.length, 4, 'fires RTO at 3000ms')
  rtoCase.session.closeAll()

  // 2. Ordered TCP stream uses dupthresh=1 fast retransmit and beta=0.7
  const fastCase = makeSession({ chunkSize: 100, rtoMs: 500, rtoMaxMs: 8000 })
  fastCase.session.setTransportProfile({
    windowSize: 512,
    initialWindowSize: 100,
    minWindowSize: 16,
    rtoMs: 3000,
    rtoMaxMs: 8000,
    reliableTransport: true,
  })
  const p2 = fastCase.session.write(1, Buffer.alloc(5 * 100, 0x22))
  p2.catch(() => {})
  fastCase.clock.advance(20)
  const bitmap = Buffer.alloc(8)
  bitmap[0] = 0b10 // bit 1 = seq 1 only (single higher SACKed packet)
  fastCase.sent.length = 0
  fastCase.session.handleFrame(PeerFrameType.SACK, 1, bitmap, 0)
  const fastSeqs = fastCase.sent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq)
  assert.deepEqual(fastSeqs, [0], 'reliableTransport fast-retransmits seq 0 with just 1 higher SACKed packet')
  assert.equal(Math.floor(fastCase.session.cwnd), 70, 'reliableTransport fast retransmit cuts cwnd by beta=0.7')
  fastCase.session.closeAll()

  // 3. Transient WAN RTT jitter does NOT shrink cwnd below initialWindowSize on reliableTransport
  const jitterCase = makeSession({ chunkSize: 100, rtoMs: 3000, rtoMaxMs: 8000 })
  jitterCase.session.setTransportProfile({
    windowSize: 1024,
    initialWindowSize: 256,
    minWindowSize: 64,
    rtoMs: 3000,
    rtoMaxMs: 8000,
    reliableTransport: true,
  })
  jitterCase.session.seedRtt(225)
  const p3 = jitterCase.session.write(1, Buffer.alloc(30 * 100, 0x33))
  p3.catch(() => {})
  for (let round = 0; round < 6; round++) {
    jitterCase.clock.advance(400)
    const ackTo = Math.min(30, (round + 1) * 5)
    jitterCase.session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), ackTo)
  }
  assert.ok(jitterCase.session.cwnd >= 256, `expected reliableTransport cwnd >= 256 under 400ms WAN jitter, got ${jitterCase.session.cwnd}`)
  jitterCase.session.closeAll()
  assert.equal(jitterCase.clock.pendingCount(), 0)
})

test('setChunkSize scales up to 16 KiB on WS and re-splits queued jumbo fragments cleanly on shrink', async () => {
  const clock = manualClock()
  const sent = []
  const session = new PeerArqSession({
    sendFrame: (frameType, streamId, payload, ack) => sent.push({ frameType, streamId, payload: Buffer.from(payload), ack }),
    clock,
    chunkSize: ARQ_CHUNK_MAX_BYTES,
    maxChunkSize: ARQ_WS_CHUNK_MAX_BYTES,
    windowSize: 2,
    rtoMs: 200,
    rtoMaxMs: 800,
  })
  session.setChunkSize(ARQ_WS_CHUNK_MAX_BYTES)
  // Write 50 KiB -> window=2 sends 2 jumbo chunks (~32 KiB) and queues 2 jumbo chunks (~18 KiB)
  const data = randomBytes(50 * 1024)
  const writeDone = session.write(1, data)
  const finDone = session.finish(1)
  assert.equal(sent.length, 2)
  assert.equal(sent[0].payload.length, STREAM_HEADER_BYTES + ARQ_WS_CHUNK_MAX_BYTES)

  // Shrink back to UDP 1151B while tail remains in tx.queue
  session.setChunkSize(ARQ_CHUNK_MAX_BYTES)
  sent.length = 0
  // ACK the 2 inflight jumbo chunks -> queued frames re-split to <= 1151B + 5B header
  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 2)
  assert.ok(sent.length > 0)
  for (const f of sent) {
    assert.ok(f.payload.length <= STREAM_HEADER_BYTES + ARQ_CHUNK_MAX_BYTES, `shrunk fragment ${f.payload.length} fits UDP MTU`)
  }
  const ackTarget = sent[sent.length - 1]
  // Drain remaining by acknowledging cumulatively
  let totalAcked = 2 + sent.length
  while (session.inflightTotal() > 0 || session.queuedTotal() > 0) {
    sent.length = 0
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), totalAcked)
    totalAcked += sent.length
    assert.ok(ackTarget)
  }
  await writeDone
  await finDone
  assert.equal(clock.pendingCount(), 0)
  session.closeAll()
})

test('Perf: tx.queue cursor drains with lazy compaction, handles setChunkSize with non-zero head, and tears down cleanly', async () => {
  const { session, sent, clock } = makeSession({ windowSize: 8, chunkSize: 100 })
  const writeDone = session.write(1, Buffer.alloc(600 * 100, 0x2a))
  const finDone = session.finish(1)
  const tx = session.txStreams.get(1)
  assert.equal(sent.length, 8)
  assert.equal(session.queuedTotal(), 592)
  assert.equal(tx.queueHead, 8)
  assert.equal(tx.queue.length, 600)

  // Dequeue 192 more fragments (queueHead=200 < 256): cursor advances without compacting, consumed slots cleared.
  for (let ack = 8; ack <= 192; ack += 8) {
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), ack)
  }
  assert.equal(tx.queueHead, 200)
  assert.equal(tx.queue.length, 600)
  assert.equal(tx.queue[0], undefined)
  assert.equal(session.queuedTotal(), 400)

  // Dequeue 100 more fragments to hit queueHead=300 (>= 256 and 300 * 2 >= 600): lazy compaction runs.
  for (let ack = 200; ack <= 288; ack += 8) {
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), ack)
  }
  assert.equal(tx.queueHead, 296, 'not compacted before half of queue length is consumed')
  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 292)
  assert.equal(tx.queueHead, 0, 'queue compacted once queueHead >= 256 and >= half length')
  assert.equal(tx.queue.length, 300)
  assert.equal(session.queuedTotal(), 300)

  // Advance cursor to 48 then shrink chunkSize to 50B while queueHead > 0.
  for (let ack = 300; ack <= 340; ack += 8) {
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), ack)
  }
  assert.equal(tx.queueHead, 48)
  assert.equal(session.queuedTotal(), 252)
  session.setChunkSize(50)
  assert.equal(tx.queueHead, 0, 'setChunkSize resets queueHead after splitting queued fragments')
  assert.equal(session.queuedTotal(), 504)

  // Drain remaining fragments and FIN to completion.
  let ack = 340
  while (session.inflightTotal() > 0 || session.queuedTotal() > 0) {
    ack += session.inflightTotal()
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), ack)
  }
  await Promise.all([writeDone, finDone])
  assert.equal(session.queuedTotal(), 0)
  assert.equal(tx.queueHead, 0)
  assert.equal(tx.queue.length, 0)

  // Reset while queueHead > 0 rejects remaining queued writes and clears queue cursor.
  const resetWrite = session.write(3, Buffer.alloc(20 * 100, 0x3b)) // chunkSize=50 -> 40 fragments (8 inflight, 32 queued)
  session.handleFrame(PeerFrameType.ACK, 3, Buffer.alloc(0), 8)
  const tx3 = session.txStreams.get(3)
  assert.equal(tx3.queueHead, 16)
  session.reset(3)
  await assert.rejects(resetWrite, /reset/)
  assert.equal(session.queuedTotal(), 0)
  session.handleFrame(PeerFrameType.RST, 3, Buffer.from([2]), 0)
  assert.equal(clock.pendingCount(), 0)
  session.closeAll()
})

test('Perf: txTelemetry circular ring wraps past 4096 entries, preserves retransmit refs, and supports forgetTelemetry(line)', async () => {
  const clock = manualClock()
  let frameIndex = 0
  const session = new PeerArqSession({
    clock,
    windowSize: 64,
    chunkSize: 100,
    rtoMs: 120,
    telemetryWindowMs: 4000,
    sendFrame: () => {
      const line = frameIndex % 2 === 0 ? 'udp' : 'ws'
      frameIndex += 1
      return line
    },
  })

  // Send 4,500 frames across alternating lines within telemetryWindowMs to force ring wrap-around.
  let nextAck = 0
  for (let batch = 0; batch < 75; batch++) {
    const p = session.write(1, Buffer.alloc(60 * 100, 0x4c))
    clock.advance(10)
    nextAck += 60
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), nextAck)
    await p
  }
  assert.equal(session.telemetry().sentFrames, 4096, 'ring caps at TELEMETRY_MAX_ENTRIES=4096 after wrap-around')
  assert.equal(session.telemetry('udp').sentFrames, 2048)
  assert.equal(session.telemetry('ws').sentFrames, 2048)

  // Trigger an RTO on an unacked frame (frameIndex=4500 is even -> 'udp') and confirm noteRetransmit mutates ring entry.
  const rtoWrite = session.write(1, Buffer.alloc(100, 0x5d))
  clock.advance(120)
  const udpStats = session.telemetry('udp')
  const wsStats = session.telemetry('ws')
  assert.equal(udpStats.lostFrames, 1, 'RTO marks frag.telemetry.lost on active ring entry')
  assert.equal(udpStats.retransmits, 1)
  assert.equal(wsStats.lostFrames, 0)

  // Selective forgetTelemetry('ws') drops only 'ws' entries while preserving wrapped 'udp' entries and loss counts.
  session.forgetTelemetry('ws')
  assert.equal(session.telemetry('ws').sentFrames, 0)
  assert.equal(session.telemetry('udp').sentFrames, udpStats.sentFrames)
  assert.equal(session.telemetry('udp').lostFrames, 1)
  assert.equal(session.telemetry().sentFrames, udpStats.sentFrames)

  // Time-window pruning evicts expired entries from the wrapped ring.
  nextAck += 1
  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), nextAck)
  await rtoWrite
  clock.advance(5000)
  assert.equal(session.telemetry().sentFrames, 0)

  // Full forgetTelemetry() and closeAll() clear active telemetry cleanly.
  const p2 = session.write(1, Buffer.alloc(200, 0x6e))
  assert.equal(session.telemetry().sentFrames, 2)
  session.forgetTelemetry()
  assert.equal(session.telemetry().sentFrames, 0)
  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), nextAck + 2)
  await p2

  const p3 = session.write(1, Buffer.alloc(100, 0x7f))
  p3.catch(() => {})
  assert.equal(session.telemetry().sentFrames, 1)
  session.closeAll()
  assert.equal(session.telemetry().sentFrames, 0)
})

test('Perf: batched onSack invokes pump() once per multi-bit SACK frame, applyCumulative exits early, and RTO expiry is unchanged', async () => {
  const { session, sent, clock } = makeSession({ chunkSize: 100, rtoMs: 120, rtoMaxMs: 1000 })
  session.setTransportProfile({ windowSize: 512, initialWindowSize: 256, minWindowSize: 32, rtoMs: 120 })

  const p = session.write(1, Buffer.alloc(400 * 100, 0x8a))
  p.catch(() => {})
  assert.equal(session.inflightTotal(), 256)
  assert.equal(session.queuedTotal(), 144)

  // Instrument pump() to verify batched SACK calls it once rather than once per set bit.
  let pumpCalls = 0
  const origPump = session.pump.bind(session)
  session.pump = (...args) => {
    pumpCalls += 1
    return origPump(...args)
  }

  // SACK bits 1..200 with ack=0 (200 fragments selectively acknowledged in one frame).
  const bitmap = Buffer.alloc(32)
  for (let bit = 1; bit <= 200; bit++) {
    bitmap[bit >> 3] |= 1 << (bit & 7)
  }
  clock.advance(20)
  sent.length = 0
  session.handleFrame(PeerFrameType.SACK, 1, bitmap, 0)
  assert.equal(pumpCalls, 1, 'onSack() invokes pump() once per multi-bit SACK frame')
  assert.equal(session.queuedTotal(), 0, 'single pump() drains all 144 queued fragments after cwnd growth')
  const tx = session.txStreams.get(1)
  assert.equal(tx.inflight.has(0), true, 'missing seq 0 remains inflight')
  assert.equal(tx.inflight.has(1), false, 'SACKed seq 1 settled')
  assert.equal(tx.inflight.has(200), false, 'SACKed seq 200 settled')
  assert.equal(tx.inflight.has(201), true, 'unsacked seq 201 remains inflight')

  // Early-exit applyCumulative(ack=205) settles seqs < 205 and leaves >= 205 untouched.
  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 205)
  assert.equal(tx.inflight.has(0), false)
  assert.equal(tx.inflight.has(204), false)
  assert.equal(tx.inflight.has(205), true)
  assert.equal(session.inflightTotal(), 400 - 205)

  // Verify RTO expiry fires at the original deadline (t=120ms for seqs 205..255 sent at t=0, not delayed by t=20ms pushes).
  sent.length = 0
  clock.advance(99) // t=119
  assert.equal(sent.length, 0, 'no premature RTO before t=120ms')
  clock.advance(1) // t=120
  const rtoSeqs = sent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq)
  assert.equal(rtoSeqs[0], 205, 'earliest remaining inflight seq 205 retransmits at t=120ms')
  assert.equal(rtoSeqs[rtoSeqs.length - 1], 255, 'all t=0 inflight seqs 205..255 expire at t=120ms')
  assert.equal(rtoSeqs.length, 51)

  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 400)
  await p
  assert.equal(clock.pendingCount(), 0)
  session.closeAll()
})

test('Fix MF-125-1: fast retransmit shortens deadline and subsequent write keeps the t=340 RTO', async () => {
  const { session, sent, clock } = makeSession({ chunkSize: 100, windowSize: 16, rtoMs: 120, rtoMaxMs: 1000 })
  const write = session.write(1, Buffer.alloc(400, 0xab))
  assert.equal(sent.filter((f) => f.frameType === PeerFrameType.DATA).length, 4)

  clock.advance(120)
  assert.equal(sent.filter((f) => f.frameType === PeerFrameType.DATA && f.at === 120).length, 4)

  clock.advance(100)
  sent.length = 0
  const bitmap = Buffer.alloc(8)
  bitmap[0] = 0b1110
  session.handleFrame(PeerFrameType.SACK, 1, bitmap, 0)
  assert.deepEqual(
    sent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq),
    [0],
    'seq 0 fast-retransmits at t=220',
  )

  clock.advance(30)
  sent.length = 0
  const write2 = session.write(1, Buffer.alloc(100, 0xcd))
  assert.deepEqual(
    sent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq),
    [4],
    'write at t=250 sends seq 4 with a later deadline (t=370)',
  )

  sent.length = 0
  clock.advance(89)
  assert.equal(sent.filter((f) => f.frameType === PeerFrameType.DATA).length, 0, 'no retransmit before t=339')
  sent.length = 0
  clock.advance(1)
  assert.deepEqual(
    sent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq),
    [0],
    'seq 0 retransmits at shortened deadline t=340',
  )

  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 5)
  await Promise.all([write, write2])
  session.closeAll()
  assert.equal(clock.pendingCount(), 0)
})

test('Fix MF-125-1: dual-stream dynamic RTT keeps fast-retransmit deadline across a later armRto fast path', async () => {
  const { session, sent, clock } = makeSession({ chunkSize: 100, windowSize: 16, rtoMs: 120, rtoMaxMs: 1000 })
  const probe = session.write(3, Buffer.alloc(100, 0x11))
  clock.advance(80)
  session.handleFrame(PeerFrameType.ACK, 3, Buffer.alloc(0), 1)
  await probe

  const transfer = session.write(1, Buffer.alloc(400, 0x22))
  assert.equal(sent.filter((f) => f.streamId === 1 && f.frameType === PeerFrameType.DATA).length, 4)

  clock.advance(180)
  assert.equal(sent.filter((f) => f.streamId === 1 && f.frameType === PeerFrameType.DATA && f.at === 260).length, 4)

  clock.advance(70)
  sent.length = 0
  const bitmap = Buffer.alloc(8)
  bitmap[0] = 0b1110
  session.handleFrame(PeerFrameType.SACK, 1, bitmap, 0)
  assert.deepEqual(
    sent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq),
    [0],
    'seq 0 fast-retransmits at t=330 with adapted RTO deadline t=510',
  )

  clock.advance(120)
  sent.length = 0
  const extra = session.write(1, Buffer.alloc(100, 0x33))
  assert.deepEqual(
    sent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq),
    [4],
    'stream 3 RTT sample and later write keep stream 1 timer at the earlier deadline',
  )

  sent.length = 0
  clock.advance(59)
  assert.equal(sent.filter((f) => f.frameType === PeerFrameType.DATA).length, 0, 'no retransmit before t=509')
  sent.length = 0
  clock.advance(1)
  assert.deepEqual(
    sent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq),
    [0],
    'seq 0 retransmits at t=510 instead of the stale t=620 timer',
  )

  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 5)
  await Promise.all([transfer, extra])
  session.closeAll()
  assert.equal(clock.pendingCount(), 0)
})

test('Fix MF-125-2: cumulative ACK plus SACK bitmap on one frame invokes pump() once and preserves frame order', async () => {
  const { session, sent, clock } = makeSession({ chunkSize: 100, windowSize: 16, rtoMs: 120, rtoMaxMs: 1000 })
  session.setTransportProfile({ windowSize: 16, initialWindowSize: 8, minWindowSize: 4, rtoMs: 120 })
  const write = session.write(1, Buffer.alloc(20 * 100, 0x8a))
  assert.equal(session.inflightTotal(), 8)
  assert.equal(session.queuedTotal(), 12)

  let pumpCalls = 0
  const origPump = session.pump.bind(session)
  session.pump = (...args) => {
    pumpCalls += 1
    return origPump(...args)
  }

  const bitmap = Buffer.alloc(8)
  bitmap[0] = 0b1110
  clock.advance(20)
  sent.length = 0
  session.handleFrame(PeerFrameType.SACK, 1, bitmap, 1)

  assert.equal(pumpCalls, 1, 'single frame with cumulative ACK and SACK bitmap calls pump() once')
  assert.deepEqual(
    sent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq),
    [8, 9, 10, 11, 12, 1],
    'queued fragments emit in order before the fast retransmit of missing seq 1',
  )
  const tx = session.txStreams.get(1)
  assert.equal(tx.cumulative, 1)
  assert.equal(tx.inflight.has(0), false)
  assert.equal(tx.inflight.has(2), false)
  assert.equal(tx.inflight.has(4), false)
  assert.equal(tx.inflight.has(1), true)

  for (;;) {
    const nextSeq = tx.nextSeq
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), nextSeq)
    if (tx.inflight.size === 0 && tx.queueHead >= tx.queue.length) break
  }
  await write
  session.closeAll()
  assert.equal(clock.pendingCount(), 0)
})

test('Perf: lazy progress timer registers once across 100 cumulative ACKs, auto-extends, caps at 3x on non-advancing SACKs, and rearms after drain', async () => {
  const baseClock = manualClock()
  const progressDelays = []
  const clock = {
    now: () => baseClock.now(),
    setTimeout(fn, ms) {
      assert.ok(Number.isFinite(ms) && ms >= 0, `timer delay must be finite non-negative, got ${ms}`)
      if (ms >= 1000 && ms !== ARQ_DEFAULT_RTO_MAX_MS) {
        progressDelays.push({ at: baseClock.now(), ms })
      }
      return baseClock.setTimeout(fn, ms)
    },
    clearTimeout: (id) => baseClock.clearTimeout(id),
    advance: (ms) => baseClock.advance(ms),
    pendingCount: () => baseClock.pendingCount(),
  }

  const { session, sent } = makeSession({ chunkSize: 100, windowSize: 16, rtoMs: 120, rtoMaxMs: 1000, retryTimeoutMs: 30_000 }, clock)
  // Write 101 fragments: 100 will be cumulatively ACKed one by one, leaving seq 100 inflight.
  const write1 = session.write(1, Buffer.alloc(101 * 100, 0x41))
  assert.equal(progressDelays.length, 1, 'initial send registers exactly 1 progress timer')
  assert.equal(progressDelays[0].ms, 30_000)

  for (let ack = 1; ack <= 100; ack++) {
    clock.advance(15)
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), ack)
  }
  // Last cumulative progress was at t = 1_500ms -> deadline is t = 31_500ms.
  assert.equal(progressDelays.length, 1, '100 sequential cumulative ACKs reuse the single lazy progress timer')

  // Advance to t = 30_000ms: initial timer fires and auto-extends by remaining 1_500ms to t = 31_500ms.
  clock.advance(28_500)
  assert.equal(progressDelays.length, 2, 'timer re-arms once at t=30_000ms for remaining deadline')
  assert.deepEqual(progressDelays[1], { at: 30_000, ms: 1_500 })
  assert.equal(sent.some((f) => f.frameType === PeerFrameType.RST), false, 'stream stays alive before extended deadline')

  // Advance 1_499ms (t = 31_499ms): still alive; 1ms later (t = 31_500ms): times out and sends RST.
  clock.advance(1_499)
  assert.equal(sent.some((f) => f.frameType === PeerFrameType.RST), false)
  clock.advance(1)
  await assert.rejects(write1, /DATA no-progress timeout/)
  assert.equal(sent.some((f) => f.streamId === 1 && f.frameType === PeerFrameType.RST), true, 'timeout sends RST')
  session.closeAll()
  assert.equal(clock.pendingCount(), 0)

  // Non-advancing SACKs extend up to 3x retryTimeoutMs (90_000ms) cap and expire at exact cap.
  const capClock = manualClock()
  const { session: capSession, sent: capSent } = makeSession(
    { chunkSize: 100, windowSize: 8, rtoMs: 120, rtoMaxMs: 1000, retryTimeoutMs: 30_000 },
    capClock,
  )
  const capWrite = capSession.write(3, Buffer.alloc(100, 0x42))
  for (let step = 1; step <= 8; step++) {
    capClock.advance(10_000)
    capSession.handleFrame(PeerFrameType.SACK, 3, emptyBitmap(), 0)
  }
  // Now at t = 80_000ms, still alive; advance to t = 89_999ms still alive, t = 90_000ms times out.
  capClock.advance(9_999)
  assert.equal(capSent.some((f) => f.frameType === PeerFrameType.RST), false)
  capClock.advance(1)
  await assert.rejects(capWrite, /DATA no-progress timeout/)
  assert.equal(capSent.some((f) => f.streamId === 3 && f.frameType === PeerFrameType.RST), true)
  capSession.closeAll()
  assert.equal(capClock.pendingCount(), 0)

  // Queue + inflight drain clears progress timer and next write re-arms cleanly.
  const drainClock = manualClock()
  const { session: drainSession, sent: drainSent } = makeSession(
    { chunkSize: 100, windowSize: 8, retryTimeoutMs: 30_000 },
    drainClock,
  )
  const first = drainSession.write(5, Buffer.alloc(100, 0x43))
  drainClock.advance(50)
  drainSession.handleFrame(PeerFrameType.ACK, 5, Buffer.alloc(0), 1)
  await first
  assert.equal(drainClock.pendingCount(), 0, 'all timers cleared after drain')

  drainClock.advance(100_000)
  const second = drainSession.write(5, Buffer.alloc(100, 0x44))
  drainClock.advance(29_999)
  assert.equal(drainSent.some((f) => f.frameType === PeerFrameType.RST), false)
  drainClock.advance(1)
  await assert.rejects(second, /DATA no-progress timeout/)
  drainSession.closeAll()
  assert.equal(drainClock.pendingCount(), 0)
})

test('Perf: single-copy header-reserved TX queue handles tail coalescing, standalone empty FIN, and setChunkSize shrink', async () => {
  const { session, sent, clock } = makeSession({ chunkSize: 20, windowSize: 1, maxChunkSize: 64 })
  // Fill window with seq 0 so subsequent writes sit in tx.queue.
  const w0 = session.write(1, Buffer.from('01234567890123456789'))
  assert.equal(sent.length, 1)
  assert.deepEqual(subheaderOf(sent[0].payload).data, Buffer.from('01234567890123456789'))

  // Two small writes merge onto the same queued tail fragment (6 + 5 = 11 <= 20).
  const w1 = session.write(1, Buffer.from('hello '))
  const w2 = session.write(1, Buffer.from('world'))
  assert.equal(session.queuedTotal(), 1, 'small writes coalesce onto tail')

  // ACK seq 0 -> merged seq 1 sends with valid 5-byte header + exact concatenated payload.
  sent.length = 0
  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 1)
  await w0
  assert.equal(sent.length, 1)
  const mergedSub = subheaderOf(sent[0].payload)
  assert.equal(mergedSub.seq, 1)
  assert.equal(mergedSub.flags, 0)
  assert.deepEqual(mergedSub.data, Buffer.from('hello world'))

  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 2)
  await Promise.all([w1, w2])

  // Standalone empty finish() when queue is empty emits a 5-byte FIN-only frame.
  sent.length = 0
  const finP = session.finish(1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].payload.byteLength, STREAM_HEADER_BYTES)
  const finSub = subheaderOf(sent[0].payload)
  assert.equal(finSub.seq, 2)
  assert.equal(finSub.flags, STREAM_FLAG_FIN)
  assert.equal(finSub.data.byteLength, 0)
  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 3)
  await finP

  // setChunkSize() shrinks queued jumbo fragment + attached FIN and tracks waiter remaining count.
  session.setChunkSize(64)
  const j0 = session.write(3, Buffer.alloc(64, 0xaa))
  const jumboData = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')
  const j1 = session.write(3, jumboData)
  const jFin = session.finish(3)
  assert.equal(session.queuedTotal(), 1)

  session.setChunkSize(10)
  assert.equal(session.queuedTotal(), 4, '36-byte queued fragment splits into 10+10+10+6')

  sent.length = 0
  session.handleFrame(PeerFrameType.ACK, 3, Buffer.alloc(0), 1)
  await j0
  const receivedParts = []
  let resolvedJ1 = false
  let resolvedJFin = false
  j1.then(() => { resolvedJ1 = true })
  jFin.then(() => { resolvedJFin = true })

  for (let seq = 1; seq <= 4; seq++) {
    const frame = sent.find((f) => f.streamId === 3 && subheaderOf(f.payload).seq === seq)
    assert.ok(frame, `seq ${seq} emitted`)
    const sub = subheaderOf(frame.payload)
    receivedParts.push(sub.data)
    assert.equal(sub.flags, seq === 4 ? STREAM_FLAG_FIN : 0, `only final split seq carries FIN`)
    session.handleFrame(PeerFrameType.ACK, 3, Buffer.alloc(0), seq + 1)
    await Promise.resolve()
    if (seq < 4) {
      assert.equal(resolvedJ1, false, 'write waiter must not resolve before last split fragment is ACKed')
      assert.equal(resolvedJFin, false, 'fin waiter must not resolve before last split fragment is ACKed')
    }
  }
  await Promise.all([j1, jFin])
  assert.deepEqual(Buffer.concat(receivedParts), jumboData)

  // Non-zero byteOffset Uint8Array view + post-write() caller mutation must not corrupt queued/coalesced payloads.
  session.setChunkSize(20)
  const backing = new ArrayBuffer(32)
  const fullView = new Uint8Array(backing)
  fullView.set(Buffer.from('XXXXfirst-partYYsecondZZ____1234'))
  const viewA = new Uint8Array(backing, 4, 10) // 'first-part'
  const viewB = new Uint8Array(backing, 16, 6) // 'second'
  const fillWin = session.write(5, Buffer.alloc(20, 0xbb))
  const m1 = session.write(5, viewA)
  const m2 = session.write(5, viewB)
  // Mutate caller's backing ArrayBuffer immediately after write() returns.
  fullView.fill(0x21)
  sent.length = 0
  session.handleFrame(PeerFrameType.ACK, 5, Buffer.alloc(0), 1)
  await fillWin
  assert.equal(sent.length, 1)
  assert.deepEqual(subheaderOf(sent[0].payload).data, Buffer.from('first-partsecond'))
  session.handleFrame(PeerFrameType.ACK, 5, Buffer.alloc(0), 2)
  await Promise.all([m1, m2])

  session.closeAll()
  assert.equal(clock.pendingCount(), 0)
})

test('Perf: receiver onData preserves maxSessionBytes cap, re-entrant duplicate seq, and unified reset/closeAll SACK guard', () => {
  const mkDataFrame = (seq, text, fin = false) => {
    const data = Buffer.from(text)
    const buf = Buffer.allocUnsafe(STREAM_HEADER_BYTES + data.byteLength)
    buf[0] = fin ? STREAM_FLAG_FIN : 0
    buf.writeUInt32BE(seq, 1)
    data.copy(buf, STREAM_HEADER_BYTES)
    return buf
  }

  // 1) Direct in-order delivery + backpressure fallback to rx.buffered + resume() recovery.
  const delivered = []
  let pauseNext = false
  const { session: rxSession, sent: rxSent } = makeSession({
    onStreamData: (_sid, chunk, fin) => {
      if (pauseNext) {
        pauseNext = false
        return false
      }
      delivered.push({ text: chunk.toString(), fin })
    },
  })

  rxSession.handleFrame(PeerFrameType.DATA, 1, mkDataFrame(0, 'aaa'), 0)
  assert.deepEqual(delivered, [{ text: 'aaa', fin: false }])
  assert.equal(rxSession.bufferedReceiveBytes(), 0)
  assert.equal(rxSent.at(-1).ack, 1)

  pauseNext = true
  rxSession.handleFrame(PeerFrameType.DATA, 1, mkDataFrame(1, 'bbbb'), 0)
  assert.deepEqual(delivered, [{ text: 'aaa', fin: false }], 'backpressured frame is not delivered yet')
  assert.equal(rxSession.bufferedReceiveBytes(), 4, 'backpressured frame accounted in receiveBytes')
  assert.equal(rxSent.at(-1).ack, 1, 'ack does not advance while backpressured')

  rxSession.resume(1)
  assert.deepEqual(delivered, [{ text: 'aaa', fin: false }, { text: 'bbbb', fin: false }])
  assert.equal(rxSession.bufferedReceiveBytes(), 0, 'receiveBytes released after resume')
  assert.equal(rxSent.at(-1).ack, 2, 'resume sends updated SACK')
  rxSession.closeAll()

  // 2) Synchronous reset() inside onStreamData aborts without sending a stale SACK (in-order and gap-fill flush).
  for (const mode of ['in-order', 'gap-fill']) {
    const resetSends = []
    const resetSession = new PeerArqSession({
      clock: manualClock(),
      sendFrame: (ft, sid, payload, ack) => {
        resetSends.push({ ft, sid, payload: Buffer.from(payload), ack })
      },
      onStreamData: (sid, chunk) => {
        if (mode === 'in-order' || chunk.toString() === 'second') {
          resetSession.reset(sid)
        }
      },
    })
    if (mode === 'gap-fill') {
      resetSession.handleFrame(PeerFrameType.DATA, 7, mkDataFrame(1, 'second'), 0)
      resetSends.length = 0
    }
    resetSession.handleFrame(PeerFrameType.DATA, 7, mkDataFrame(0, 'boom'), 0)
    assert.equal(resetSends.some((f) => f.ft === PeerFrameType.RST && f.sid === 7), true, `${mode}: RST emitted`)
    assert.equal(resetSends.some((f) => f.ft === PeerFrameType.SACK && f.sid === 7), false, `${mode}: no stale SACK after synchronous reset`)
    resetSession.closeAll()
  }

  // 3) Synchronous closeAll() inside onStreamData aborts cleanly with no SACK (in-order and gap-fill flush).
  for (const mode of ['in-order', 'gap-fill']) {
    const closeSends = []
    const closeSession = new PeerArqSession({
      clock: manualClock(),
      sendFrame: (ft, sid, payload, ack) => {
        closeSends.push({ ft, sid, payload: Buffer.from(payload), ack })
      },
      onStreamData: (_sid, chunk) => {
        if (mode === 'in-order' || chunk.toString() === 'second') {
          closeSession.closeAll()
        }
      },
    })
    if (mode === 'gap-fill') {
      closeSession.handleFrame(PeerFrameType.DATA, 9, mkDataFrame(1, 'second'), 0)
      closeSends.length = 0
    }
    closeSession.handleFrame(PeerFrameType.DATA, 9, mkDataFrame(0, 'bye'), 0)
    assert.equal(closeSends.length, 0, `${mode}: no frames emitted after closeAll inside onStreamData`)
  }

  // 4) Re-entrant handleFrame inside onStreamData delivers subsequent frames in order with zero receiveBytes leak.
  const reentrantDelivered = []
  let injected = false
  const reentrantSession = new PeerArqSession({
    clock: manualClock(),
    sendFrame: () => {},
    onStreamData: (sid, chunk, fin) => {
      reentrantDelivered.push({ text: chunk.toString(), fin })
      if (!injected) {
        injected = true
        // Inject both a duplicate of seq 0 and the next frame seq 1 + FIN while seq 0 is flushing.
        reentrantSession.handleFrame(PeerFrameType.DATA, sid, mkDataFrame(0, 'first'), 0)
        reentrantSession.handleFrame(PeerFrameType.DATA, sid, mkDataFrame(1, 'second', true), 0)
      }
    },
  })
  reentrantSession.handleFrame(PeerFrameType.DATA, 11, mkDataFrame(0, 'first'), 0)
  assert.deepEqual(reentrantDelivered, [
    { text: 'first', fin: false },
    { text: 'second', fin: true },
  ])
  assert.equal(reentrantSession.isRxComplete(11), true)
  assert.equal(reentrantSession.bufferedReceiveBytes(), 0)
  reentrantSession.closeAll()

  // 5) maxSessionBytes hard cap holds under re-entrant handleFrame + backpressure across streams.
  let capReentrantDone = false
  const capSession = new PeerArqSession({
    clock: manualClock(),
    sendFrame: () => {},
    maxSessionBytes: 100,
    onStreamData: (sid) => {
      if (sid === 1 && !capReentrantDone) {
        capReentrantDone = true
        capSession.handleFrame(PeerFrameType.DATA, 3, mkDataFrame(0, 'b'.repeat(60)), 0)
      }
      return false
    },
  })
  capSession.handleFrame(PeerFrameType.DATA, 1, mkDataFrame(0, 'a'.repeat(60)), 0)
  assert.equal(capSession.bufferedReceiveBytes(), 60, 're-entrant frame exceeding maxSessionBytes is rejected')
  capSession.closeAll()

  // 6) Re-entrant duplicate seq cannot overwrite original backpressured payload or FIN flag.
  const dupDelivered = []
  let dupInjected = false
  let dupBackpressure = true
  const dupSession = new PeerArqSession({
    clock: manualClock(),
    sendFrame: () => {},
    onStreamData: (sid, chunk, fin) => {
      if (!dupInjected) {
        dupInjected = true
        dupSession.handleFrame(PeerFrameType.DATA, sid, mkDataFrame(0, 'SPOOF', true), 0)
      }
      if (dupBackpressure) {
        dupBackpressure = false
        return false
      }
      dupDelivered.push({ text: chunk.toString(), fin })
    },
  })
  dupSession.handleFrame(PeerFrameType.DATA, 1, mkDataFrame(0, 'ORIG', false), 0)
  assert.deepEqual(dupDelivered, [])
  dupSession.resume(1)
  assert.deepEqual(dupDelivered, [{ text: 'ORIG', fin: false }], 'original backpressured payload and FIN are preserved')
  dupSession.closeAll()
})

test('Perf: in-order SACK reuses static EMPTY_SACK_BITMAP and onSack skips inflight scan without holes while preserving fast retransmit', async () => {
  // Verify EMPTY_SACK_BITMAP buffer identity reuse across sequential in-order SACKs.
  const rawSackPayloads = []
  const rxSession = new PeerArqSession({
    clock: manualClock(),
    sendFrame: (ft, _sid, payload) => {
      if (ft === PeerFrameType.SACK) rawSackPayloads.push(payload)
    },
    onStreamData: () => {},
  })
  for (let seq = 0; seq < 5; seq++) {
    const frame = Buffer.alloc(STREAM_HEADER_BYTES + 4)
    frame.writeUInt32BE(seq, 1)
    rxSession.handleFrame(PeerFrameType.DATA, 1, frame, 0)
  }
  assert.equal(rawSackPayloads.length, 5)
  for (const buf of rawSackPayloads) {
    assert.equal(buf, rawSackPayloads[0], 'all empty in-order SACKs reuse the same static zero bitmap')
    assert.deepEqual(buf, emptyBitmap())
  }
  rxSession.closeAll()

  // Verify onSack skips tx.inflight.keys() when there is no hole, yet still fast-retransmits when a hole exists.
  const { session: txSession, sent, clock } = makeSession({ chunkSize: 100, windowSize: 16 })
  const write = txSession.write(1, Buffer.alloc(10 * 100, 0x55))
  const tx = txSession.txStreams.get(1)
  let keysCalls = 0
  const origKeys = tx.inflight.keys.bind(tx.inflight)
  tx.inflight.keys = () => {
    keysCalls += 1
    return origKeys()
  }

  // Sequential in-order SACKs advancing cumulative past dupThresh (3) must NOT scan tx.inflight.keys().
  for (let ack = 1; ack <= 5; ack++) {
    txSession.handleFrame(PeerFrameType.SACK, 1, emptyBitmap(), ack)
  }
  assert.equal(keysCalls, 0, 'in-order SACKs with no hole skip tx.inflight.keys() scan')

  // Introduce a hole at seq 5 by SACKing seqs 6, 7, 8 -> fast retransmit of seq 5 triggers.
  sent.length = 0
  const bitmap = Buffer.alloc(8)
  bitmap[0] = 0b1110 // bits 1, 2, 3 relative to ack=5 -> seqs 6, 7, 8
  txSession.handleFrame(PeerFrameType.SACK, 1, bitmap, 5)
  assert.ok(keysCalls >= 1, 'out-of-order hole enters fast-retransmit scan')
  assert.deepEqual(
    sent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq),
    [5],
    'missing seq 5 fast-retransmits on 3 SACKed packets above it',
  )

  txSession.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 10)
  await write
  txSession.closeAll()
  assert.equal(clock.pendingCount(), 0)
})

test('Fix: window filled with SACKed fragments arms progressTimer for queued write/finish (timeout and recovery)', async () => {
  // 1) Queued finish() blocked by window full of SACKed fragments times out instead of hanging forever.
  const { session, sent, clock } = makeSession({ chunkSize: 10, windowSize: 2, rtoMs: 120, retryTimeoutMs: 30_000 })
  const w0 = session.write(1, Buffer.alloc(10, 0x01))
  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 1)
  await w0

  // Fill window=2 with seq 1 and seq 2, then SACK both while cumulative ACK stays at 1.
  const w12 = session.write(1, Buffer.alloc(20, 0x02))
  const sackBoth = Buffer.alloc(8)
  sackBoth[0] = 0b11 // ack=1 -> seq 1 (bit 0) and seq 2 (bit 1)
  session.handleFrame(PeerFrameType.SACK, 1, sackBoth, 1)
  await w12
  assert.equal(session.inflightTotal(), 0)
  assert.equal(session.queuedTotal(), 0)

  // Reverse DATA carrying piggyAck=1 enters applyCumulative() with inflight=0, queue=0 -> clears progressTimer.
  const revData = Buffer.alloc(STREAM_HEADER_BYTES + 1)
  revData.writeUInt32BE(0, 1)
  session.handleFrame(PeerFrameType.DATA, 1, revData, 1)
  assert.equal(clock.pendingCount(), 0, 'idle stream after piggyAck has no timers')

  // Queue finish() while nextSeq - cumulative === windowSize (3 - 1 === 2): pump() cannot send yet, must arm progressTimer.
  sent.length = 0
  const finP = session.finish(1)
  assert.equal(session.inflightTotal(), 0)
  assert.equal(session.queuedTotal(), 1)
  assert.equal(clock.pendingCount(), 1, 'progressTimer armed even when window blocks sending')

  clock.advance(29_999)
  assert.equal(sent.some((f) => f.frameType === PeerFrameType.RST), false)
  clock.advance(1)
  await assert.rejects(finP, /DATA no-progress timeout/)
  assert.equal(sent.some((f) => f.streamId === 1 && f.frameType === PeerFrameType.RST), true)
  session.closeAll()
  assert.equal(clock.pendingCount(), 0)

  // 2) Queued write() blocked by window full of SACKed fragments recovers when cumulative ACK arrives before timeout.
  const { session: recSession, sent: recSent, clock: recClock } = makeSession({
    chunkSize: 10,
    windowSize: 2,
    rtoMs: 120,
    retryTimeoutMs: 30_000,
  })
  const rw0 = recSession.write(3, Buffer.alloc(10, 0x11))
  recSession.handleFrame(PeerFrameType.ACK, 3, Buffer.alloc(0), 1)
  await rw0
  const rw12 = recSession.write(3, Buffer.alloc(20, 0x22))
  recSession.handleFrame(PeerFrameType.SACK, 3, sackBoth, 1)
  await rw12

  recSent.length = 0
  const rw3 = recSession.write(3, Buffer.alloc(10, 0x33))
  assert.equal(recSession.inflightTotal(), 0)
  assert.equal(recSession.queuedTotal(), 1)
  assert.equal(recClock.pendingCount(), 1)

  recClock.advance(10_000)
  recSession.handleFrame(PeerFrameType.ACK, 3, Buffer.alloc(0), 3)
  assert.deepEqual(
    recSent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq),
    [3],
    'queued seq 3 transmits once cumulative ACK frees window',
  )
  recSession.handleFrame(PeerFrameType.ACK, 3, Buffer.alloc(0), 4)
  await rw3
  assert.equal(recClock.pendingCount(), 0)
  recSession.closeAll()
})

test('Fix: SACK bitmap draining the last inflight fragment clears progressTimer and does not RST idle stream', async () => {
  const { session, sent, clock } = makeSession({ chunkSize: 10, windowSize: 8, rtoMs: 120, retryTimeoutMs: 30_000 })
  const w = session.write(1, Buffer.alloc(20, 0x5a))
  assert.equal(session.inflightTotal(), 2)

  // Cumulative ACK settles seq 0 and SACK bitmap settles the final inflight seq 1 in onSack().
  const bitmap = Buffer.alloc(8)
  bitmap[0] = 0b01 // ack=1 + bit 0 -> seq 1
  session.handleFrame(PeerFrameType.SACK, 1, bitmap, 1)
  await w

  assert.equal(session.inflightTotal(), 0)
  assert.equal(session.queuedTotal(), 0)
  assert.equal(clock.pendingCount(), 0, 'progressTimer and rtoTimer are both cleared after bitmap drain')

  // Advance well past retryTimeoutMs: idle stream must stay open with no RST.
  sent.length = 0
  clock.advance(60_000)
  assert.equal(sent.some((f) => f.frameType === PeerFrameType.RST), false, 'idle stream must not be RST')

  // Stream remains usable for subsequent writes.
  const w2 = session.write(1, Buffer.alloc(10, 0x5b))
  assert.deepEqual(
    sent.filter((f) => f.frameType === PeerFrameType.DATA).map((f) => subheaderOf(f.payload).seq),
    [2],
  )
  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 3)
  await w2
  assert.equal(clock.pendingCount(), 0)
  session.closeAll()
})

test('Fix: resume() suppresses stale SACK after reset/closeAll/peer RST inside onStreamData while preserving normal FIN SACK', async () => {
  const mkDataFrame = (seq, text, fin = false) => {
    const data = Buffer.from(text)
    const buf = Buffer.allocUnsafe(STREAM_HEADER_BYTES + data.byteLength)
    buf[0] = fin ? STREAM_FLAG_FIN : 0
    buf.writeUInt32BE(seq, 1)
    data.copy(buf, STREAM_HEADER_BYTES)
    return buf
  }

  for (const termination of ['reset', 'closeAll', 'peerRst']) {
    const sent = []
    let backpressure = true
    const session = new PeerArqSession({
      clock: manualClock(),
      sendFrame: (ft, sid, payload, ack) => {
        sent.push({ ft, sid, payload: Buffer.from(payload), ack })
      },
      onStreamData: (sid, chunk) => {
        if (backpressure) return false
        if (chunk.toString() === 'second') {
          if (termination === 'reset') {
            session.reset(sid)
          } else if (termination === 'closeAll') {
            session.closeAll()
          } else {
            session.handleFrame(PeerFrameType.RST, sid, Buffer.from([1]), 0)
          }
        }
      },
    })

    // Buffer seq 0 and seq 1 under backpressure.
    session.handleFrame(PeerFrameType.DATA, 5, mkDataFrame(0, 'first'), 0)
    session.handleFrame(PeerFrameType.DATA, 5, mkDataFrame(1, 'second'), 0)
    sent.length = 0

    // Resume: seq 0 is accepted (advancing rx.expected to 1), then seq 1 terminates the stream/session.
    backpressure = false
    session.resume(5)

    assert.equal(
      sent.some((f) => f.ft === PeerFrameType.SACK && f.sid === 5),
      false,
      `${termination}: resume() must not emit a stale SACK after termination during flush()`,
    )
    if (termination === 'reset') {
      assert.equal(sent.some((f) => f.ft === PeerFrameType.RST && f.sid === 5), true, 'reset emits RST')
    } else if (termination === 'closeAll') {
      assert.equal(sent.length, 0, 'closeAll emits no frames')
    } else {
      assert.equal(
        sent.some((f) => f.ft === PeerFrameType.RST && f.sid === 5 && f.payload[0] === 2),
        true,
        'peer RST(1) still emits RST(2) ack',
      )
    }
    session.closeAll()
  }

  // Normal FIN delivered during resume() must still emit the final SACK (both half-open and full close/retire).
  for (const fullClose of [false, true]) {
    const sent = []
    const delivered = []
    let backpressure = true
    const session = new PeerArqSession({
      clock: manualClock(),
      sendFrame: (ft, sid, payload, ack) => {
        sent.push({ ft, sid, payload: Buffer.from(payload), ack })
      },
      onStreamData: (_sid, chunk, fin) => {
        if (backpressure) return false
        delivered.push({ text: chunk.toString(), fin })
      },
    })

    if (fullClose) {
      const finP = session.finish(7)
      session.handleFrame(PeerFrameType.ACK, 7, Buffer.alloc(0), 1)
      await finP
    }

    session.handleFrame(PeerFrameType.DATA, 7, mkDataFrame(0, 'first', false), 0)
    session.handleFrame(PeerFrameType.DATA, 7, mkDataFrame(1, 'last', true), 0)
    sent.length = 0

    backpressure = false
    session.resume(7)

    assert.deepEqual(delivered, [
      { text: 'first', fin: false },
      { text: 'last', fin: true },
    ])
    const sacks = sent.filter((f) => f.ft === PeerFrameType.SACK && f.sid === 7)
    assert.equal(sacks.length, 1, `fullClose=${fullClose}: resume() emits final SACK on FIN`)
    assert.equal(sacks[0].ack, 2, `fullClose=${fullClose}: final SACK acks both seq 0 and seq 1 FIN`)
    session.closeAll()
  }
})

test('Fix: setChunkSize expansion coalesces queued small fragments, preserves byte order/waiters/FIN, handles non-zero queueHead, and skips no-op allocation', async () => {
  // 1) Expand from UDP ARQ_CHUNK_MAX_BYTES to ARQ_WS_CHUNK_MAX_BYTES:
  //    multi-fragment write + subsequent writes + trailing FIN coalesce into jumbo WS frames.
  {
    const clock = manualClock()
    const sent = []
    const session = new PeerArqSession({
      sendFrame: (frameType, streamId, payload, ack) => {
        sent.push({ frameType, streamId, payload: Buffer.from(payload), ack, at: clock.now() })
      },
      clock,
      chunkSize: ARQ_CHUNK_MAX_BYTES,
      maxChunkSize: ARQ_WS_CHUNK_MAX_BYTES,
      windowSize: 4,
      rtoMs: 120,
      rtoMaxMs: 1000,
    })
    const assembler = makeAssembler()
    const receiver = new PeerArqSession({
      sendFrame: () => {},
      onStreamData: assembler.onStreamData,
      maxChunkSize: ARQ_WS_CHUNK_MAX_BYTES,
      clock,
    })

    const part1 = randomBytes(24 * ARQ_CHUNK_MAX_BYTES) // 4 inflight + 20 queued
    const part2 = randomBytes(15 * ARQ_CHUNK_MAX_BYTES) // 15 queued
    const part3 = randomBytes(500) // tail fragment
    const w1 = session.write(1, part1)
    const w2 = session.write(1, part2)
    const w3 = session.write(1, part3)
    const finP = session.finish(1)

    let w1Resolved = false
    let w2Resolved = false
    let w3Resolved = false
    let finResolved = false
    w1.then(() => { w1Resolved = true })
    w2.then(() => { w2Resolved = true })
    w3.then(() => { w3Resolved = true })
    finP.then(() => { finResolved = true })

    assert.equal(session.inflightTotal(), 4)
    assert.equal(session.queuedTotal(), 36)

    // Deliver the 4 initial UDP inflight frames to receiver before switching.
    for (const f of sent) receiver.handleFrame(f.frameType, f.streamId, f.payload, f.ack)
    sent.length = 0

    // Expand to WS jumbo chunk size: 36 queued fragments (~40.8 KiB) coalesce into 3 frames.
    session.setChunkSize(ARQ_WS_CHUNK_MAX_BYTES)
    const tx = session.txStreams.get(1)
    assert.equal(tx.queueHead, 0, 'queueHead reset to 0 after coalescing')
    assert.equal(session.queuedTotal(), 3, '36 small UDP fragments coalesce into 3 jumbo WS fragments')

    // ACK the 4 initial UDP inflight frames -> pumps all 3 coalesced jumbo frames.
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 4)
    await Promise.resolve()
    assert.equal(w1Resolved, false, 'w1 must stay pending until its coalesced queued fragments are ACKed')
    assert.equal(sent.length, 3, 'all 3 coalesced frames pumped into window')
    for (let i = 0; i < sent.length; i++) {
      const sub = subheaderOf(sent[i].payload)
      assert.ok(sub.data.byteLength <= ARQ_WS_CHUNK_MAX_BYTES, `coalesced frame ${i} fits ARQ_WS_CHUNK_MAX_BYTES`)
      assert.equal(sub.flags, i === 2 ? STREAM_FLAG_FIN : 0, 'only final coalesced frame carries FIN')
      receiver.handleFrame(sent[i].frameType, sent[i].streamId, sent[i].payload, sent[i].ack)
    }

    // ACK seq 4 (first coalesced frame: 14 * 1151B of w1) -> w1 still has 6 * 1151B in seq 5.
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 5)
    await Promise.resolve()
    assert.equal(w1Resolved, false, 'w1 must not resolve before its second coalesced frame is ACKed')
    assert.equal(w2Resolved, false)

    // ACK seq 5 (second coalesced frame: rest of w1 + part of w2) -> w1 resolves, w2/w3/fin still pending.
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 6)
    await Promise.resolve()
    assert.equal(w1Resolved, true, 'w1 resolves exactly when its last coalesced fragment is ACKed')
    assert.equal(w2Resolved, false, 'w2 still has tail bytes in final coalesced frame')
    assert.equal(w3Resolved, false)
    assert.equal(finResolved, false)

    // ACK seq 6 (final coalesced frame with w2 tail + w3 + FIN) -> w2, w3, fin all resolve.
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 7)
    await Promise.all([w1, w2, w3, finP])
    assert.equal(w2Resolved, true)
    assert.equal(w3Resolved, true)
    assert.equal(finResolved, true)

    const expected = Buffer.concat([part1, part2, part3])
    assert.equal(assembler.bytesOf(1).byteLength, expected.byteLength)
    assert.equal(
      createHash('sha256').update(assembler.bytesOf(1)).digest('hex'),
      createHash('sha256').update(expected).digest('hex'),
      'coalesced stream preserves exact byte-order integrity',
    )
    assert.equal(assembler.finalOf(1), true)
    assert.equal(clock.pendingCount(), 0)
    session.closeAll()
    receiver.closeAll()
  }

  // 2) Non-zero queueHead coalesces remaining queued entries and resets queueHead to 0.
  {
    const { session, sent, clock } = makeSession({ windowSize: 2, chunkSize: 100, maxChunkSize: 500 })
    const assembler = makeAssembler()
    const receiver = new PeerArqSession({
      sendFrame: () => {},
      onStreamData: assembler.onStreamData,
      chunkSize: 500,
      maxChunkSize: 500,
      clock,
    })
    const payload = randomBytes(1200) // 12 fragments of 100B
    const w = session.write(1, payload)
    const fin = session.finish(1)
    // Deliver & ACK seq 0..3 so queueHead advances to 6 (2 initial + 4 pumped).
    for (let ack = 2; ack <= 4; ack += 2) {
      for (const f of sent) receiver.handleFrame(f.frameType, f.streamId, f.payload, f.ack)
      sent.length = 0
      session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), ack)
    }
    const tx = session.txStreams.get(1)
    assert.equal(tx.queueHead, 6)
    assert.equal(session.queuedTotal(), 6)

    session.setChunkSize(500)
    assert.equal(tx.queueHead, 0, 'non-zero queueHead resets to 0 after expansion merge')
    assert.equal(session.queuedTotal(), 2, '6 remaining 100B fragments merge into 500B + 100B+FIN')

    let ack = 4
    while (session.inflightTotal() > 0 || session.queuedTotal() > 0) {
      const batch = sent.splice(0)
      for (const f of batch) receiver.handleFrame(f.frameType, f.streamId, f.payload, f.ack)
      ack += session.inflightTotal()
      session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), ack)
    }
    await Promise.all([w, fin])
    assert.deepEqual(assembler.bytesOf(1), payload)
    assert.equal(assembler.finalOf(1), true)
    assert.equal(clock.pendingCount(), 0)
    session.closeAll()
    receiver.closeAll()
  }

  // 3) No-op guard: when queue is empty or adjacent fragments cannot fit together, tx.queue array identity is preserved.
  {
    const { session } = makeSession({ windowSize: 1, chunkSize: 30, maxChunkSize: 100 })
    const w0 = session.write(1, Buffer.alloc(30, 0x01))
    const w1 = session.write(1, Buffer.alloc(30, 0x02))
    const w2 = session.write(1, Buffer.alloc(30, 0x03))
    const fin = session.finish(1)
    const tx = session.txStreams.get(1)
    const queueBefore = tx.queue
    // Expanding from 30 -> 50 cannot merge two 30B fragments (30 + 30 > 50).
    session.setChunkSize(50)
    assert.equal(tx.queue, queueBefore, 'tx.queue is not replaced when no fragments can merge')
    assert.equal(session.queuedTotal(), 2)
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 1)
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 2)
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 3)
    await Promise.all([w0, w1, w2, fin])
    session.closeAll()
  }
})

test('Fix: flushInflight unconditionally resets rtoBackoffFactor and consecutiveRtoEpisodes even when srttMs is non-null', async () => {
  const { session, sent, clock } = makeSession({ chunkSize: 100, windowSize: 4, rtoMs: 120, rtoMaxMs: 1000 })
  const w = session.write(1, Buffer.alloc(100, 0xab))
  assert.equal(sent.length, 1)

  // Trigger 2 RTO episodes while srttMs === null so consecutiveRtoEpisodes=2 and rtoBackoffFactor=2.
  clock.advance(120) // episode 1
  clock.advance(240) // episode 2 -> rtoBackoffFactor=2
  assert.equal(session.consecutiveRtoEpisodes, 2)
  assert.equal(session.rtoBackoffFactor, 2)

  // Simulate a session that already sampled RTT (srttMs !== null) while retaining elevated backoff state.
  session.srttMs = 40
  session.rttvarMs = 15
  session.rtoBackoffFactor = 4
  session.consecutiveRtoEpisodes = 3

  sent.length = 0
  session.flushInflight()
  assert.equal(session.rtoBackoffFactor, 1, 'flushInflight resets rtoBackoffFactor even when srttMs !== null')
  assert.equal(session.consecutiveRtoEpisodes, 0, 'flushInflight resets consecutiveRtoEpisodes even when srttMs !== null')
  assert.equal(sent.length, 1, 'flushInflight immediately retransmits inflight fragment')

  session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 1)
  await w
  assert.equal(clock.pendingCount(), 0)
  session.closeAll()
})

test('Fix: setChunkSize expand then shrink preserves per-waiter byte spans across partial ACK, cross-stream waitWritable, and RST', async () => {
  // 1) W0/W1/W2 (each 1151B) + waitWritable: 1151 -> 16335 -> 1151 -> cumAck confirming W0 & W1 -> RST rejects only W2.
  {
    const { session, sent, clock } = makeSession({
      windowSize: 1,
      chunkSize: ARQ_CHUNK_MAX_BYTES,
      maxChunkSize: ARQ_WS_CHUNK_MAX_BYTES,
      maxStreamBytes: 4 * ARQ_CHUNK_MAX_BYTES,
      maxSessionBytes: 4 * ARQ_CHUNK_MAX_BYTES,
    })

    const fillBuf = Buffer.alloc(ARQ_CHUNK_MAX_BYTES, 0x10)
    const w0Buf = Buffer.alloc(ARQ_CHUNK_MAX_BYTES, 0x20)
    const w1Buf = Buffer.alloc(ARQ_CHUNK_MAX_BYTES, 0x30)
    const w2Buf = Buffer.alloc(ARQ_CHUNK_MAX_BYTES, 0x40)

    const pFill = session.write(1, fillBuf) // seq 0 (inflight)
    const pW0 = session.write(1, w0Buf)
    const pW1 = session.write(1, w1Buf)
    const pW2 = session.write(1, w2Buf)

    assert.equal(session.inflightTotal(), 1)
    assert.equal(session.queuedTotal(), 3)
    assert.equal(session.bufferedSendBytes(), 4 * ARQ_CHUNK_MAX_BYTES)

    let crossWritableResolved = false
    const pCrossWritable = session.waitWritable(3, ARQ_CHUNK_MAX_BYTES).then(() => {
      crossWritableResolved = true
    })

    const track = (p) => {
      const state = { status: 'pending', error: null }
      p.then(
        () => { state.status = 'resolved' },
        (err) => { state.status = 'rejected'; state.error = err },
      )
      return state
    }
    const sFill = track(pFill)
    const sW0 = track(pW0)
    const sW1 = track(pW1)
    const sW2 = track(pW2)

    // Expand 1151 -> 16335: W0/W1/W2 coalesce into a single queued fragment.
    session.setChunkSize(ARQ_WS_CHUNK_MAX_BYTES)
    assert.equal(session.queuedTotal(), 1)

    // Shrink back 16335 -> 1151: re-splits into 3 queued fragments with isolated waiter ownership.
    session.setChunkSize(ARQ_CHUNK_MAX_BYTES)
    assert.equal(session.queuedTotal(), 3)

    // Open window so W0 (seq 1), W1 (seq 2), W2 (seq 3) are all pumped into inflight.
    session.setTransportProfile({ windowSize: 4 })
    assert.equal(session.inflightTotal(), 4)
    assert.equal(session.queuedTotal(), 0)

    // Cumulative ACK 3 confirms seq 0 (fill), seq 1 (W0), seq 2 (W1); seq 3 (W2) remains unacked.
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 3)
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(sFill.status, 'resolved', 'fill must resolve on cumAck 3')
    assert.equal(sW0.status, 'resolved', 'W0 must resolve on cumAck 3')
    assert.equal(sW1.status, 'resolved', 'W1 must resolve on cumAck 3 without waiting for W2')
    assert.equal(sW2.status, 'pending', 'W2 must remain pending until seq 3 is ACKed')
    assert.equal(session.bufferedSendBytes(), ARQ_CHUNK_MAX_BYTES, 'only W2 bytes remain buffered')
    await pCrossWritable
    assert.equal(crossWritableResolved, true, 'cross-stream waitWritable must unblock once W0/W1 release budget')

    // Peer RST arrives while W2 is still unacked: only W2 is rejected; W0 and W1 stay resolved.
    session.handleFrame(PeerFrameType.RST, 1, Buffer.from([1]), 0)
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(sW0.status, 'resolved')
    assert.equal(sW1.status, 'resolved')
    assert.equal(sW2.status, 'rejected', 'unacked W2 must be rejected by peer RST')
    assert.match(sW2.error.message, /reset by peer/)
    assert.equal(session.bufferedSendBytes(), 0)

    // Verify exact byte payloads of seq 1..3.
    const seqData = new Map(sent
      .filter((f) => f.frameType === PeerFrameType.DATA)
      .map((f) => {
        const sub = subheaderOf(f.payload)
        return [sub.seq, sub.data]
      }))
    assert.deepEqual(seqData.get(1), w0Buf)
    assert.deepEqual(seqData.get(2), w1Buf)
    assert.deepEqual(seqData.get(3), w2Buf)

    session.closeAll()
    assert.equal(clock.pendingCount(), 0)
  }

  // 2) Partial-overlap spans (write tail-coalesce + expand + shrink): a write spanning two slices settles on its own last slice.
  {
    const { session, clock } = makeSession({
      windowSize: 1,
      chunkSize: ARQ_CHUNK_MAX_BYTES,
      maxChunkSize: ARQ_WS_CHUNK_MAX_BYTES,
    })
    const pFill = session.write(1, Buffer.alloc(ARQ_CHUNK_MAX_BYTES, 0x01))
    const pA = session.write(1, Buffer.alloc(600, 0x0a))
    const pB = session.write(1, Buffer.alloc(1000, 0x0b)) // spans [600, 1600) across slice 0 and slice 1
    const pC = session.write(1, Buffer.alloc(702, 0x0c))  // [1600, 2302) strictly in slice 1

    let aDone = false
    let bDone = false
    let cDone = false
    pA.then(() => { aDone = true })
    pB.then(() => { bDone = true })
    pC.then(() => { cDone = true })

    session.setChunkSize(ARQ_WS_CHUNK_MAX_BYTES)
    assert.equal(session.queuedTotal(), 1)
    session.setChunkSize(ARQ_CHUNK_MAX_BYTES)
    assert.equal(session.queuedTotal(), 2)

    session.setTransportProfile({ windowSize: 4 })
    // ACK seq 0 (fill) and seq 1 (slice 0: bytes [0, 1151) covering all of A and first 551B of B).
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 2)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(aDone, true, 'A must resolve once slice 0 is ACKed')
    assert.equal(bDone, false, 'B must stay pending until slice 1 is ACKed')
    assert.equal(cDone, false, 'C must stay pending until slice 1 is ACKed')

    // ACK seq 2 (slice 1: remaining 449B of B + all 702B of C).
    session.handleFrame(PeerFrameType.ACK, 1, Buffer.alloc(0), 3)
    await Promise.all([pFill, pA, pB, pC])
    assert.equal(bDone, true)
    assert.equal(cDone, true)
    assert.equal(session.bufferedSendBytes(), 0)
    session.closeAll()
    assert.equal(clock.pendingCount(), 0)
  }
})

