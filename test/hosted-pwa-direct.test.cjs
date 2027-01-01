'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const dgram = require('node:dgram')
const fs = require('node:fs')
const http = require('node:http')
const http2 = require('node:http2')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const tls = require('node:tls')
const { pathToFileURL } = require('node:url')
const vm = require('node:vm')
const { request, startGateway } = require('./util.cjs')
const { createCleanupStack } = require('./helpers/cleanup.cjs')
const { waitFor } = require('./helpers/wait.cjs')

const DIRECT_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'direct-bridge.js')).href
const GUIDANCE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'guidance.js')).href
const ICE_URL_UTILS_JS = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'ice-url-utils.cjs'), 'utf8')
const DIRECT_CLIENT_JS = ICE_URL_UTILS_JS + ';\n' + fs.readFileSync(path.join(__dirname, '..', 'pwa', 'direct-client.js'), 'utf8')

function makeTestCert(dir, cn) {
  const keyPath = path.join(dir, 'leaf.key.pem')
  const certPath = path.join(dir, 'leaf.cert.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '2', '-nodes',
    '-subj', `/CN=${cn}`, '-addext', `subjectAltName=DNS:${cn}`
  ], { stdio: 'ignore' })
  return { keyPem: fs.readFileSync(keyPath, 'utf8'), certPem: fs.readFileSync(certPath, 'utf8') }
}

test('HostedDirectBridge: real node-datachannel P2P HTTP (>600KB), WS frames, and 403 security redlines with 0 relay bytes', async () => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const ndc = await import('node-datachannel')

  const bigPayload = 'Z'.repeat(620 * 1024)
  const seenUpstream = []
  let relayBytes = 0

  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      seenUpstream.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
      if (req.url === '/large') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(bigPayload)
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, echo: req.url, via: req.headers['x-zen-remote-via'] }))
    })
  })
  upstream.on('upgrade', (req, socket) => {
    socket.on('error', () => {})
    seenUpstream.push({ upgrade: true, url: req.url, headers: req.headers })
    const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    // Minimal unmasked server WS echo on incoming masked client frame.
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 6) {
        const len = buf[1] & 0x7f
        if (buf.length < 6 + len) break
        const mask = buf.subarray(2, 6)
        const data = Buffer.alloc(len)
        for (let i = 0; i < len; i++) data[i] = buf[6 + i] ^ mask[i % 4]
        buf = buf.subarray(6 + len)
        const replyPayload = Buffer.from('ws-echo:' + data.toString('utf8'))
        const frame = Buffer.concat([Buffer.from([0x81, replyPayload.length]), replyPayload])
        socket.write(frame)
      }
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  const bridge = new HostedDirectBridge({ getTargetPort: () => upstreamPort })
  assert.equal(await bridge.isAvailable(), true)

  // Client side PeerConnection (simulating mobile browser WebRTC stack).
  const clientPc = new ndc.PeerConnection('mobile-test', { iceServers: [] })
  const clientCands = []
  let offerSdp = null
  const dcMessages = []
  const waiters = []

  const waitMsg = (pred, timeoutMs = 4000) => new Promise((resolve, reject) => {
    const existing = dcMessages.findIndex(pred)
    if (existing >= 0) { resolve(dcMessages.splice(existing, 1)[0]); return }
    const timer = setTimeout(() => reject(new Error('datachannel msg timeout')), timeoutMs)
    waiters.push({
      pred,
      resolve: (m) => { clearTimeout(timer); resolve(m) }
    })
  })

  clientPc.onLocalCandidate((cand, mid) => clientCands.push({ candidate: cand, sdpMid: mid }))
  clientPc.onLocalDescription((sdp) => { offerSdp = sdp })

  const dc = clientPc.createDataChannel('dsh-direct')
  const dcOpenPromise = new Promise((r) => dc.onOpen(r))
  dc.onMessage((raw) => {
    const msg = JSON.parse(String(raw))
    const idx = waiters.findIndex((w) => w.pred(msg))
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1)
      w.resolve(msg)
    } else {
      dcMessages.push(msg)
    }
  })

  // Wait briefly for client offer & candidates.
  for (let i = 0; i < 30 && (!offerSdp || clientCands.length === 0); i++) {
    await new Promise((r) => setTimeout(r, 30))
  }
  assert.ok(offerSdp)

  try {
    const signalRes = await bridge.handleSignal({
      deviceId: 'dev-direct-1',
      offerSdp,
      candidates: clientCands,
      stunServers: [],
      authCookie: 'dsh-auth-test=signed-cookie-value'
    })
    assert.equal(signalRes.ok, true)
    assert.ok(signalRes.answerSdp)
    assert.ok(Array.isArray(signalRes.candidates))
    const hasSdpCandidate = /^a=candidate:/m.test(signalRes.answerSdp)
    assert.ok(
      signalRes.candidates.length > 0 || hasSdpCandidate,
      `expected ICE candidates (candidates=${signalRes.candidates.length}, hasSdpCandidate=${hasSdpCandidate}, clientCands=${clientCands.length}, desktopHostIps=${JSON.stringify(signalRes.desktopHostIps)})`,
    )

    clientPc.setRemoteDescription(signalRes.answerSdp, signalRes.answerType || 'answer')
    for (const c of signalRes.candidates) clientPc.addRemoteCandidate(c.candidate, c.mid || '0')
    await dcOpenPromise

    // 1. Ping/pong
    dc.sendMessage(JSON.stringify({ t: 'ping', ts: 12345 }))
    const pong = await waitMsg((m) => m.t === 'pong')
    assert.equal(pong.ts, 12345)

    // 2. Normal HTTP GET & POST + >600KB streamed response with 0 relay bytes.
    dc.sendMessage(JSON.stringify({ t: 'req', id: 'r1', method: 'GET', path: '/api/ping' }))
    const r1Head = await waitMsg((m) => m.t === 'res' && m.id === 'r1')
    assert.equal(r1Head.status, 200)
    const r1Chunk = await waitMsg((m) => m.t === 'resChunk' && m.id === 'r1')
    await waitMsg((m) => m.t === 'resEnd' && m.id === 'r1')
    const r1Json = JSON.parse(Buffer.from(r1Chunk.dataB64, 'base64').toString('utf8'))
    assert.equal(r1Json.via, 'gateway')
    const pingHit = seenUpstream.find((h) => h.url === '/api/ping')
    assert.equal(pingHit?.headers.cookie, 'dsh-auth-test=signed-cookie-value')

    dc.sendMessage(JSON.stringify({ t: 'req', id: 'rbig', method: 'GET', path: '/large' }))
    const bigHead = await waitMsg((m) => m.t === 'res' && m.id === 'rbig')
    assert.equal(bigHead.status, 200)
    const bigChunks = []
    while (true) {
      const m = await waitMsg((x) => (x.t === 'resChunk' || x.t === 'resEnd') && x.id === 'rbig')
      if (m.t === 'resEnd') break
      bigChunks.push(Buffer.from(m.dataB64, 'base64'))
    }
    assert.equal(Buffer.concat(bigChunks).toString('utf8'), bigPayload)
    assert.equal(relayBytes, 0)

    // 3. WebSocket bidirectional echo over DataChannel.
    dc.sendMessage(JSON.stringify({ t: 'wsOpen', id: 'ws1', path: '/ws/live' }))
    await waitMsg((m) => m.t === 'wsOpenAck' && m.id === 'ws1')
    const wsHit = seenUpstream.find((h) => h.upgrade && h.url === '/ws/live')
    assert.equal(wsHit?.headers.cookie, 'dsh-auth-test=signed-cookie-value')
    dc.sendMessage(JSON.stringify({ t: 'wsFrame', id: 'ws1', dataB64: Buffer.from('ping-dc').toString('base64'), binary: false }))
    const wsReply = await waitMsg((m) => m.t === 'wsFrame' && m.id === 'ws1')
    assert.equal(Buffer.from(wsReply.dataB64, 'base64').toString('utf8'), 'ws-echo:ping-dc')
    dc.sendMessage(JSON.stringify({ t: 'wsClose', id: 'ws1' }))

    // 4. Security redlines over DataChannel MUST return 403 and NEVER reach upstream.
    const seenCountBefore = seenUpstream.length
    for (const p of [
      '/lan-gate/status',
      '/lan-gate/action',
      '/lan-gate/admin',
      '/lan-gate/pair',
      '/pwa/push/send',
      '/_dsh/zen-remote/admin',
      '/_dsh/zen-remote/wizard',
      '/_dsh/zen-remote/hosted/direct-signal',
      '/x/../_dsh/zen-remote/admin'
    ]) {
      const id = 'sec-' + p
      dc.sendMessage(JSON.stringify({ t: 'req', id, method: 'POST', path: p }))
      const h = await waitMsg((m) => m.t === 'res' && m.id === id)
      assert.equal(h.status, 403, `Expected DataChannel 403 for ${p}, got ${h.status}`)
      await waitMsg((m) => m.t === 'resEnd' && m.id === id)
    }
    assert.equal(seenUpstream.length, seenCountBefore, 'forbidden DataChannel paths must never hit upstream')
    assert.ok(bridge.stats().blockedRequests >= 9)
  } finally {
    try { dc.close() } catch {}
    try { clientPc.close() } catch {}
    bridge.close()
    upstream.close()
    try { (ndc.cleanup || ndc.default?.cleanup)?.() } catch {}
  }
})

test('HostedDirectBridge + direct-client.js: negotiated bidirectional binary framing E2E over real node-datachannel and ~25% wire-byte reduction on 1 MiB HTTP download', async () => {
  const {
    HostedDirectBridge,
    BIN_MAGIC_0,
    BIN_MAGIC_1,
    BIN_FRAME_REQ_CHUNK,
    BIN_FRAME_RES_CHUNK,
    BIN_FRAME_WS_FRAME,
    BIN_FRAME_WS_FRAME_CHUNK,
    encodeBinaryDataFrame,
    decodeBinaryDataFrame,
  } = await import(DIRECT_URL)
  const ndc = await import('node-datachannel')

  const oneMiB = crypto.randomBytes(1024 * 1024)
  const uploadPayload = crypto.randomBytes(80 * 1024 + 321)
  const largeWsText = 'W'.repeat(70 * 1024 + 77)
  const largeWsBin = crypto.randomBytes(52 * 1024 + 19)
  let seenUploadBuf = null
  const upgradedSockets = new Set()

  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.url === '/download-1m') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(oneMiB)
        return
      }
      if (req.url === '/upload-bin') {
        seenUploadBuf = Buffer.concat(chunks)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, len: seenUploadBuf.length }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  upstream.on('upgrade', (req, socket) => {
    upgradedSockets.add(socket)
    socket.once('close', () => upgradedSockets.delete(socket))
    socket.on('error', () => {})
    const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    let buf = Buffer.alloc(0)
    const writeUnmasked = (opcode, data) => {
      let header
      if (data.length < 126) header = Buffer.from([0x80 | opcode, data.length])
      else if (data.length < 65536) {
        header = Buffer.alloc(4)
        header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(data.length, 2)
      } else {
        header = Buffer.alloc(10)
        header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(data.length), 2)
      }
      socket.write(Buffer.concat([header, data]))
    }
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) {
          if (buf.length < 4) break
          len = buf.readUInt16BE(2); off = 4
        } else if (len === 127) {
          if (buf.length < 10) break
          len = Number(buf.readBigUInt64BE(2)); off = 10
        }
        const maskLen = masked ? 4 : 0
        if (buf.length < off + maskLen + len) break
        const data = Buffer.allocUnsafe(len)
        if (masked) {
          const mask = buf.subarray(off, off + 4)
          off += 4
          for (let i = 0; i < len; i += 1) data[i] = buf[off + i] ^ mask[i % 4]
        } else {
          buf.copy(data, 0, off, off + len)
        }
        buf = buf.subarray(off + len)
        if (opcode === 0x1 || opcode === 0x2) writeUnmasked(opcode, data)
      }
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  const bridge = new HostedDirectBridge({ getTargetPort: () => upstreamPort })
  const clientPc = new ndc.PeerConnection('mobile-bin-e2e', { iceServers: [] })
  const clientCands = []
  let offerSdp = null
  const pendingToVm = []
  let dcMessagesToVm = null

  const wireStats = {
    rxBinTypes: { [BIN_FRAME_RES_CHUNK]: 0, [BIN_FRAME_WS_FRAME]: 0, [BIN_FRAME_WS_FRAME_CHUNK]: 0 },
    txBinTypes: { [BIN_FRAME_REQ_CHUNK]: 0, [BIN_FRAME_WS_FRAME]: 0, [BIN_FRAME_WS_FRAME_CHUNK]: 0 },
    rxJsonTypes: {},
    txJsonTypes: {},
    downloadWireBytes: 0,
    countingDownload: false,
  }

  clientPc.onLocalCandidate((cand, mid) => clientCands.push({ candidate: cand, sdpMid: mid }))
  clientPc.onLocalDescription((sdp) => { offerSdp = sdp })
  const realDc = clientPc.createDataChannel('dsh-direct')
  const dcOpen = new Promise((r) => realDc.onOpen(r))
  realDc.onMessage((raw) => {
    if (typeof raw === 'string') {
      const m = JSON.parse(raw)
      wireStats.rxJsonTypes[m.t] = (wireStats.rxJsonTypes[m.t] || 0) + 1
      if (wireStats.countingDownload) wireStats.downloadWireBytes += Buffer.byteLength(raw, 'utf8')
      const ev = { data: raw }
      if (dcMessagesToVm) dcMessagesToVm(ev)
      else pendingToVm.push(ev)
      return
    }
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    assert.equal(buf[0], BIN_MAGIC_0)
    assert.equal(buf[1], BIN_MAGIC_1)
    const parsed = decodeBinaryDataFrame(buf)
    assert.ok(parsed, 'server binary frame must decode cleanly')
    wireStats.rxBinTypes[parsed.type] = (wireStats.rxBinTypes[parsed.type] || 0) + 1
    if (wireStats.countingDownload) wireStats.downloadWireBytes += buf.byteLength
    const ev = { data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }
    if (dcMessagesToVm) dcMessagesToVm(ev)
    else pendingToVm.push(ev)
  })

  for (let i = 0; i < 30 && (!offerSdp || clientCands.length === 0); i += 1) {
    await new Promise((r) => setTimeout(r, 30))
  }
  assert.ok(offerSdp)

  const activeTimeouts = new Set()
  try {
    const sigRes = await bridge.handleSignal({ deviceId: 'dev-bin-1', offerSdp, candidates: clientCands, stunServers: [] })
    assert.equal(sigRes.ok, true)
    clientPc.setRemoteDescription(sigRes.answerSdp, sigRes.answerType || 'answer')
    for (const c of sigRes.candidates) clientPc.addRemoteCandidate(c.candidate, c.mid || '0')
    await dcOpen

    let fakeNow = 10000
    let intervalId = 0
    const intervals = new Map()
    const fakeDate = class extends Date { static now() { return fakeNow } }

    let dcAdapter = null
    class BinaryDcAdapter {
      constructor() { this.readyState = 'connecting'; this.binaryType = 'blob' }
      send(raw) {
        if (typeof raw === 'string') {
          const m = JSON.parse(raw)
          wireStats.txJsonTypes[m.t] = (wireStats.txJsonTypes[m.t] || 0) + 1
          realDc.sendMessage(raw)
          return
        }
        const bytes = raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        const parsed = decodeBinaryDataFrame(Buffer.from(bytes))
        assert.ok(parsed, 'client binary frame must decode cleanly')
        wireStats.txBinTypes[parsed.type] = (wireStats.txBinTypes[parsed.type] || 0) + 1
        realDc.sendMessageBinary(bytes)
      }
      close() { this.readyState = 'closed'; try { realDc.close() } catch {} }
    }
    class BinaryPcAdapter {
      constructor() {
        this.iceConnectionState = 'connected'
        this.iceGatheringState = 'complete'
        this.localDescription = { sdp: 'v=0', type: 'offer' }
      }
      createDataChannel() { dcAdapter = new BinaryDcAdapter(); return dcAdapter }
      createOffer() { return Promise.resolve({ sdp: 'v=0', type: 'offer' }) }
      setLocalDescription() { return Promise.resolve() }
      setRemoteDescription() {
        dcAdapter.readyState = 'open'
        dcAdapter.onopen?.()
        dcMessagesToVm = (ev) => dcAdapter.onmessage?.(ev)
        while (pendingToVm.length > 0) dcMessagesToVm(pendingToVm.shift())
        return Promise.resolve()
      }
      addIceCandidate() { return Promise.resolve() }
      close() { this.iceConnectionState = 'closed' }
    }

    const fakeWindow = {
      location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
      __DSH_PWA__: { hosted: { routeId: 'bin1', stunServers: [] } },
      RTCPeerConnection: BinaryPcAdapter,
      WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
      fetch: async (url) => {
        if (String(url).includes('/pwa/direct/ice')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: [] }) }
        }
        if (String(url).includes('/pwa/direct/signal')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 's-bin', answerSdp: 'v=0', answerType: 'answer', candidates: [] }) }
        }
        throw new Error('Unexpected Road B fallback')
      }
    }

    const ctx = vm.createContext({
      window: fakeWindow,
      document: { visibilityState: 'visible', addEventListener: () => {} },
      RTCPeerConnection: BinaryPcAdapter,
      Headers: globalThis.Headers,
      ReadableStream: globalThis.ReadableStream,
      Response: globalThis.Response,
      Blob: globalThis.Blob,
      URL,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      ArrayBuffer,
      Map,
      Date: fakeDate,
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      setInterval: (fn, ms) => { const id = ++intervalId; intervals.set(id, { fn, ms }); return id },
      clearInterval: (id) => intervals.delete(id),
      setTimeout: (fn, ms, ...args) => {
        const handle = globalThis.setTimeout((...cbArgs) => {
          activeTimeouts.delete(handle)
          return fn(...cbArgs)
        }, ms, ...args)
        activeTimeouts.add(handle)
        handle?.unref?.()
        return handle
      },
      clearTimeout: (handle) => {
        activeTimeouts.delete(handle)
        globalThis.clearTimeout(handle)
      }
    })
    vm.runInContext(DIRECT_CLIENT_JS, ctx)
    await waitFor(() => wireStats.txJsonTypes.helloAck >= 1, { timeoutMs: 3000, intervalMs: 10, label: 'hello/helloAck negotiation' })
    assert.equal(dcAdapter.binaryType, 'arraybuffer', 'client must configure binaryType = arraybuffer')
    assert.equal(wireStats.rxJsonTypes.hello, 1)
    assert.equal(wireStats.txJsonTypes.helloAck, 1)
    // Allow server to process helloAck before sending data requests.
    await new Promise((r) => setTimeout(r, 30))

    // 1. Incoming binary frame refreshes lastPongAt (watchdog stays alive without pong).
    const fakeBinResChunk = encodeBinaryDataFrame(BIN_FRAME_RES_CHUNK, 0, 'no-such-id', Buffer.from('abc'))
    dcAdapter.onmessage?.({ data: fakeBinResChunk.buffer.slice(fakeBinResChunk.byteOffset, fakeBinResChunk.byteOffset + fakeBinResChunk.byteLength) })
    fakeNow += 2400
    dcAdapter.onmessage?.({ data: fakeBinResChunk.buffer.slice(fakeBinResChunk.byteOffset, fakeBinResChunk.byteOffset + fakeBinResChunk.byteLength) })
    fakeNow += 2400
    for (const it of [...intervals.values()]) it.fn()
    assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct', 'incoming binary frames must refresh lastPongAt')

    // 2. Malformed/truncated binary frames must be ignored safely on both client and server.
    dcAdapter.onmessage?.({ data: new Uint8Array([0x00, 0x01, 0x02]).buffer })
    dcAdapter.onmessage?.({ data: new Uint8Array([BIN_MAGIC_0, BIN_MAGIC_1, 0x99, 0x00, 0x01, 0x61]).buffer })
    realDc.sendMessageBinary(Buffer.from([0x00, 0x01, 0x02]))
    realDc.sendMessageBinary(Buffer.from([BIN_MAGIC_0, BIN_MAGIC_1, BIN_FRAME_WS_FRAME_CHUNK, 0x00, 0x02, 0x77, 0x31, 0x00]))
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')

    // 3. 1 MiB HTTP download via binary resChunk -> lossless + ~25% wire reduction vs Base64+JSON.
    wireStats.countingDownload = true
    const dlRes = await fakeWindow.fetch('/download-1m')
    assert.equal(dlRes.status, 200)
    const dlBuf = Buffer.from(await dlRes.arrayBuffer())
    wireStats.countingDownload = false
    assert.equal(Buffer.compare(dlBuf, oneMiB), 0, '1 MiB binary HTTP download must match byte-for-byte')
    assert.ok(wireStats.rxBinTypes[BIN_FRAME_RES_CHUNK] >= 64, `expected >= 64 binary resChunk frames, got ${wireStats.rxBinTypes[BIN_FRAME_RES_CHUNK]}`)
    assert.equal(wireStats.rxJsonTypes.resChunk || 0, 0, 'expected 0 JSON resChunk frames in binary mode')

    // Compute exact Base64+JSON baseline wire bytes for 64 x 16 KiB chunks of 1 MiB.
    let b64JsonBaselineBytes = 0
    for (let off = 0; off < oneMiB.length; off += 16384) {
      const s = JSON.stringify({ t: 'resChunk', id: 'h1', dataB64: oneMiB.subarray(off, off + 16384).toString('base64') })
      b64JsonBaselineBytes += Buffer.byteLength(s, 'utf8')
    }
    const reductionRatio = (b64JsonBaselineBytes - wireStats.downloadWireBytes) / b64JsonBaselineBytes
    assert.ok(
      reductionRatio >= 0.24 && reductionRatio <= 0.27,
      `expected ~25% wire-byte reduction for 1 MiB download, got ${(reductionRatio * 100).toFixed(2)}% (bin=${wireStats.downloadWireBytes}, b64Json=${b64JsonBaselineBytes})`,
    )

    // 4. Multi-chunk HTTP upload (>16 KiB) via binary reqChunk -> lossless.
    const upRes = await fakeWindow.fetch('/upload-bin', { method: 'POST', body: uploadPayload })
    assert.equal(upRes.status, 200)
    const upJson = await upRes.json()
    assert.equal(upJson.ok, true)
    assert.equal(upJson.len, uploadPayload.length)
    assert.equal(Buffer.compare(seenUploadBuf, uploadPayload), 0, 'binary reqChunk upload must match byte-for-byte')
    assert.ok(wireStats.txBinTypes[BIN_FRAME_REQ_CHUNK] >= 6, `expected >= 6 binary reqChunk frames, got ${wireStats.txBinTypes[BIN_FRAME_REQ_CHUNK]}`)
    assert.equal(wireStats.txJsonTypes.reqChunk || 0, 0, 'expected 0 JSON reqChunk frames in binary mode')

    // 5. Bidirectional WebSocket: small text, empty text, large chunked text, and large chunked binary frames.
    const ws = new fakeWindow.WebSocket('wss://pwa.test/ws/bin-echo')
    ws.binaryType = 'arraybuffer'
    const wsReplies = []
    await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('ws binary echo timeout')), 6000)
      ws.onopen = () => {
        ws.send('hello-bin-ws')
        ws.send('')
        ws.send(largeWsText)
        ws.send(largeWsBin)
      }
      ws.onmessage = (ev) => {
        wsReplies.push(ev.data)
        if (wsReplies.length === 4) { clearTimeout(to); resolve() }
      }
      ws.onclose = (ev) => { clearTimeout(to); reject(new Error(`ws closed early: ${ev.code} ${ev.reason}`)) }
    })
    assert.equal(wsReplies[0], 'hello-bin-ws')
    assert.equal(wsReplies[1], '')
    assert.equal(wsReplies[2], largeWsText)
    assert.equal(Buffer.compare(Buffer.from(wsReplies[3]), largeWsBin), 0, 'chunked binary WS echo must match byte-for-byte')
    assert.ok(wireStats.txBinTypes[BIN_FRAME_WS_FRAME] >= 2)
    assert.ok(wireStats.rxBinTypes[BIN_FRAME_WS_FRAME] >= 2)
    assert.ok(wireStats.txBinTypes[BIN_FRAME_WS_FRAME_CHUNK] >= 8)
    assert.ok(wireStats.rxBinTypes[BIN_FRAME_WS_FRAME_CHUNK] >= 8)
    assert.equal(wireStats.txJsonTypes.wsFrame || 0, 0)
    assert.equal(wireStats.rxJsonTypes.wsFrame || 0, 0)
    assert.equal(wireStats.txJsonTypes.wsFrameChunk || 0, 0)
    assert.equal(wireStats.rxJsonTypes.wsFrameChunk || 0, 0)
    ws.close()
  } finally {
    for (const handle of activeTimeouts) clearTimeout(handle)
    activeTimeouts.clear()
    try { realDc.close() } catch {}
    try { clientPc.close() } catch {}
    bridge.close()
    for (const sock of upgradedSockets) {
      try { sock.destroy() } catch {}
    }
    upstream.closeAllConnections?.()
    upstream.close()
    try { (ndc.cleanup || ndc.default?.cleanup)?.() } catch {}
  }
})


const STUN_BINDING_REQUEST = 0x0001
const STUN_BINDING_RESPONSE = 0x0101
const STUN_MAGIC_COOKIE = 0x2112a442
const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020

async function startLocalRfc5389StunServer() {
  const socket = dgram.createSocket('udp4')
  let binaryStunReplied = 0
  let replySendErrors = 0
  let invalidRequests = 0
  let closed = false

  socket.on('message', (buf, rinfo) => {
    if (buf.length < 20) {
      invalidRequests += 1
      return
    }
    const msgType = buf.readUInt16BE(0)
    const msgLen = buf.readUInt16BE(2)
    if ((msgType & 0xc000) !== 0 || msgType !== STUN_BINDING_REQUEST || msgLen % 4 !== 0 || 20 + msgLen !== buf.length) {
      invalidRequests += 1
      return
    }
    if (buf.readUInt32BE(4) !== STUN_MAGIC_COOKIE) {
      invalidRequests += 1
      return
    }
    const octets = rinfo.address.replace(/^::ffff:/i, '').split('.').map((p) => Number(p))
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      invalidRequests += 1
      return
    }

    const resp = Buffer.allocUnsafe(32)
    resp.writeUInt16BE(STUN_BINDING_RESPONSE, 0)
    resp.writeUInt16BE(12, 2)
    resp.writeUInt32BE(STUN_MAGIC_COOKIE, 4)
    buf.copy(resp, 8, 8, 20)

    resp.writeUInt16BE(STUN_ATTR_XOR_MAPPED_ADDRESS, 20)
    resp.writeUInt16BE(8, 22)
    resp.writeUInt8(0x00, 24)
    resp.writeUInt8(0x01, 25)
    resp.writeUInt16BE((rinfo.port ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff, 26)
    for (let i = 0; i < 4; i += 1) {
      resp[28 + i] = octets[i] ^ buf[4 + i]
    }

    socket.send(resp, rinfo.port, rinfo.address, (err) => {
      if (err) replySendErrors += 1
      else binaryStunReplied += 1
    })
  })

  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err)
    socket.once('error', onError)
    socket.bind(0, '127.0.0.1', () => {
      socket.off('error', onError)
      resolve()
    })
  })

  const { port } = socket.address()
  return {
    port,
    stunUrl: `stun:127.0.0.1:${port}`,
    getStats: () => ({ binaryStunReplied, replySendErrors, invalidRequests }),
    close: () => new Promise((resolve) => {
      if (closed) {
        resolve()
        return
      }
      closed = true
      try {
        socket.close(() => resolve())
      } catch {
        resolve()
      }
    }),
  }
}

function stripHostCandidatesFromSdp(sdp) {
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n'
  return sdp
    .split(/\r?\n/)
    .filter((line) => !/^a=candidate:/i.test(line) || /\btyp\s+srflx\b/i.test(line))
    .join(eol)
}

function countSrflxCandidatesInSdp(sdp) {
  return sdp.split(/\r?\n/).filter((line) => /^a=candidate:/i.test(line) && /\btyp\s+srflx\b/i.test(line)).length
}

function filterSrflxCandidates(candidates) {
  return candidates.filter((c) => typeof c?.candidate === 'string' && /\btyp\s+srflx\b/i.test(c.candidate))
}

function extractSrflxEndpoints(sdp, candidates) {
  const endpoints = new Set()
  const lines = [
    ...sdp.split(/\r?\n/).filter((line) => /^a=candidate:/i.test(line)),
    ...candidates.map((c) => c?.candidate ?? ''),
  ]
  for (const line of lines) {
    const match = /\bUDP\s+\d+\s+(\S+)\s+(\d+)\s+typ\s+srflx\b/i.exec(line)
    if (match) endpoints.add(`${match[1]}:${match[2]}`)
  }
  return endpoints
}

test('HostedDirectBridge: real node-datachannel pure srflx E2E over local RFC 5389 STUN (HTTP GET 200 + WS echo)', async (t) => {
  const cleanup = createCleanupStack(t)
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const ndc = await import('node-datachannel')

  const seenUpstream = []
  const upgradedSockets = new Set()
  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      seenUpstream.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, echo: req.url, via: req.headers['x-zen-remote-via'] }))
    })
  })
  upstream.on('upgrade', (req, socket) => {
    upgradedSockets.add(socket)
    socket.once('close', () => upgradedSockets.delete(socket))
    socket.on('error', () => {})
    seenUpstream.push({ upgrade: true, url: req.url, headers: req.headers })
    const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 6) {
        const len = buf[1] & 0x7f
        if (buf.length < 6 + len) break
        const mask = buf.subarray(2, 6)
        const data = Buffer.alloc(len)
        for (let i = 0; i < len; i += 1) data[i] = buf[6 + i] ^ mask[i % 4]
        buf = buf.subarray(6 + len)
        const replyPayload = Buffer.from('ws-echo:' + data.toString('utf8'))
        const frame = Buffer.concat([Buffer.from([0x81, replyPayload.length]), replyPayload])
        socket.write(frame)
      }
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  cleanup.add(() => {
    const closePromise = new Promise((resolve) => upstream.close(() => resolve()))
    for (const socket of upgradedSockets) socket.destroy()
    upstream.closeAllConnections?.()
    return closePromise
  })
  const upstreamPort = upstream.address().port

  const stun = await startLocalRfc5389StunServer()
  cleanup.add(() => stun.close())

  cleanup.add(() => {
    try { (ndc.cleanup || ndc.default?.cleanup)?.() } catch {}
  })
  const bridge = new HostedDirectBridge({
    getTargetPort: () => upstreamPort,
    getIceServers: () => [{ urls: stun.stunUrl }],
    gatherTimeoutMs: 2500,
  })
  cleanup.add(() => bridge.close())
  assert.equal(await bridge.isAvailable(), true)

  const clientPc = new ndc.PeerConnection('mobile-srflx-test', { iceServers: [stun.stunUrl] })
  cleanup.add(() => {
    try { if (clientPc.state?.() !== 'closed') clientPc.close() } catch {}
  })
  const clientCands = []
  let offerSdp = null
  const dcMessages = []
  const waiters = []

  const waitMsg = (pred, timeoutMs = 4000) => new Promise((resolve, reject) => {
    const existing = dcMessages.findIndex(pred)
    if (existing >= 0) { resolve(dcMessages.splice(existing, 1)[0]); return }
    const timer = setTimeout(() => reject(new Error('datachannel msg timeout')), timeoutMs)
    waiters.push({
      pred,
      resolve: (m) => { clearTimeout(timer); resolve(m) },
    })
  })

  clientPc.onLocalCandidate((cand, mid) => clientCands.push({ candidate: cand, sdpMid: mid }))
  clientPc.onLocalDescription((sdp) => { offerSdp = sdp })

  const dc = clientPc.createDataChannel('dsh-direct')
  cleanup.add(() => {
    try { dc.close() } catch {}
  })
  const dcOpenPromise = new Promise((r) => dc.onOpen(r))
  dc.onMessage((raw) => {
    const msg = JSON.parse(String(raw))
    const idx = waiters.findIndex((w) => w.pred(msg))
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1)
      w.resolve(msg)
    } else {
      dcMessages.push(msg)
    }
  })

  await waitFor(
    () => Boolean(
      offerSdp &&
      (filterSrflxCandidates(clientCands).length > 0 ||
        countSrflxCandidatesInSdp(offerSdp) > 0),
    ),
    { timeoutMs: 5000, intervalMs: 20, label: 'client offer and srflx candidate' },
  )
  assert.ok(offerSdp)

  const srflxOfferSdp = stripHostCandidatesFromSdp(offerSdp)
  const clientSrflxCands = filterSrflxCandidates(clientCands)
  const clientSrflxEndpoints = extractSrflxEndpoints(srflxOfferSdp, clientSrflxCands)
  const clientSrflxTotal = countSrflxCandidatesInSdp(srflxOfferSdp) + clientSrflxCands.length
  assert.ok(clientSrflxCands.length >= 1, 'expected client to trickle at least one typ srflx candidate')
  assert.ok(clientSrflxTotal >= 1, `expected client typ srflx candidate, got ${clientSrflxTotal}`)
  assert.equal(/^a=candidate:.*\btyp\s+host\b/im.test(srflxOfferSdp), false, 'offerSdp must strip all typ host candidates')

  const signalRes = await bridge.handleSignal({
    deviceId: 'dev-direct-srflx-1',
    offerSdp: srflxOfferSdp,
    candidates: clientSrflxCands,
    authCookie: 'dsh-auth-srflx=signed-cookie-value',
  })
  assert.equal(signalRes.ok, true)
  assert.ok(signalRes.answerSdp)
  assert.ok(Array.isArray(signalRes.candidates))

  const srflxAnswerSdp = stripHostCandidatesFromSdp(signalRes.answerSdp)
  const serverSrflxCands = filterSrflxCandidates(signalRes.candidates)
  const serverSrflxEndpoints = extractSrflxEndpoints(srflxAnswerSdp, serverSrflxCands)
  const serverSrflxTotal = countSrflxCandidatesInSdp(srflxAnswerSdp) + serverSrflxCands.length
  assert.ok(serverSrflxCands.length >= 1, 'expected desktop to return at least one trickled typ srflx candidate')
  assert.ok(serverSrflxTotal >= 1, `expected desktop typ srflx candidate, got ${serverSrflxTotal}`)
  assert.equal(/^a=candidate:.*\btyp\s+host\b/im.test(srflxAnswerSdp), false, 'answerSdp must strip all typ host candidates')

  const stunStats = stun.getStats()
  assert.ok(stunStats.binaryStunReplied >= 2, `expected binaryStunReplied >= 2, got ${stunStats.binaryStunReplied}`)
  assert.equal(stunStats.replySendErrors, 0)
  assert.ok(bridge.stats().candidatesByType.srflx >= 1, `expected bridge srflx candidate count >= 1, got ${JSON.stringify(bridge.stats().candidatesByType)}`)
  assert.equal(bridge.stats().remoteCandidateErrors, 0)

  clientPc.setRemoteDescription(srflxAnswerSdp, signalRes.answerType || 'answer')
  for (const c of serverSrflxCands) clientPc.addRemoteCandidate(c.candidate, c.mid || '0')

  let dcOpenTimer = null
  await Promise.race([
    dcOpenPromise,
    new Promise((_, reject) => {
      dcOpenTimer = setTimeout(() => reject(new Error('pure srflx datachannel open timeout')), 5000)
    }),
  ]).finally(() => clearTimeout(dcOpenTimer))

  assert.equal(bridge.stats().remoteCandidateErrors, 0)
  const selectedPair = clientPc.getSelectedCandidatePair()
  assert.ok(selectedPair, 'expected selected candidate pair after DataChannel open')
  assert.equal(selectedPair.local?.type, 'srflx', `expected local selected candidate type srflx, got ${JSON.stringify(selectedPair)}`)
  assert.ok(
    selectedPair.remote?.type === 'srflx' || selectedPair.remote?.type === 'prflx',
    `expected remote selected candidate type srflx or prflx (never host), got ${JSON.stringify(selectedPair)}`,
  )
  const localEndpoint = `${selectedPair.local?.address}:${selectedPair.local?.port}`
  const remoteEndpoint = `${selectedPair.remote?.address}:${selectedPair.remote?.port}`
  assert.ok(
    clientSrflxEndpoints.has(localEndpoint),
    `expected local selected endpoint ${localEndpoint} in ${JSON.stringify([...clientSrflxEndpoints])}`,
  )
  assert.ok(
    serverSrflxEndpoints.has(remoteEndpoint),
    `expected remote selected endpoint ${remoteEndpoint} in ${JSON.stringify([...serverSrflxEndpoints])}`,
  )

  // 1. HTTP GET 200 over pure srflx DataChannel.
  dc.sendMessage(JSON.stringify({ t: 'req', id: 'srflx-r1', method: 'GET', path: '/api/srflx-ping' }))
  const r1Head = await waitMsg((m) => m.t === 'res' && m.id === 'srflx-r1')
  assert.equal(r1Head.status, 200)
  const r1Chunk = await waitMsg((m) => m.t === 'resChunk' && m.id === 'srflx-r1')
  await waitMsg((m) => m.t === 'resEnd' && m.id === 'srflx-r1')
  const r1Json = JSON.parse(Buffer.from(r1Chunk.dataB64, 'base64').toString('utf8'))
  assert.equal(r1Json.ok, true)
  assert.equal(r1Json.echo, '/api/srflx-ping')
  assert.equal(r1Json.via, 'gateway')
  const pingHit = seenUpstream.find((h) => h.url === '/api/srflx-ping')
  assert.equal(pingHit?.headers.cookie, 'dsh-auth-srflx=signed-cookie-value')
  assert.ok(bridge.stats().directRequests >= 1)

  // 2. WebSocket frame echo over pure srflx DataChannel.
  dc.sendMessage(JSON.stringify({ t: 'wsOpen', id: 'srflx-ws1', path: '/ws/srflx' }))
  await waitMsg((m) => m.t === 'wsOpenAck' && m.id === 'srflx-ws1')
  dc.sendMessage(JSON.stringify({ t: 'wsFrame', id: 'srflx-ws1', dataB64: Buffer.from('srflx-ping').toString('base64'), binary: false }))
  const wsReply = await waitMsg((m) => m.t === 'wsFrame' && m.id === 'srflx-ws1')
  assert.equal(Buffer.from(wsReply.dataB64, 'base64').toString('utf8'), 'ws-echo:srflx-ping')
  dc.sendMessage(JSON.stringify({ t: 'wsClose', id: 'srflx-ws1' }))
})

test('HostedDirectBridge: sanitizeDirectPath & isHostedForbiddenPath block CRLF, spaces, encoded admin paths, and double slashes', async () => {
  const { sanitizeDirectPath, isHostedForbiddenPath } = await import(DIRECT_URL)

  for (const allowed of ['/', '/api/ping', '/api/remote.mux?token=abc', '/api/files/my%20doc.txt?dl=1']) {
    assert.equal(sanitizeDirectPath(allowed), allowed, `Expected sanitizeDirectPath to allow ${allowed}`)
    assert.equal(isHostedForbiddenPath(allowed), false, `Expected isHostedForbiddenPath to allow ${allowed}`)
  }

  assert.equal(sanitizeDirectPath(''), null)
  assert.equal(isHostedForbiddenPath(''), false)

  for (const rejected of [
    'http://127.0.0.1:3080/_dsh/zen-remote/admin/pair',
    '//_dsh/zen-remote/admin/pair',
    '/x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\nPOST /_dsh/zen-remote/admin/pair HTTP/1.1\r\n\r\n',
    '/ws/live\nInjected: 1',
    '/ws/live\u0000',
    '/ws/live with space',
    '/_dsh\\zen-remote/admin/pair',
  ]) {
    assert.equal(sanitizeDirectPath(rejected), null, `Expected sanitizeDirectPath to reject ${JSON.stringify(rejected)}`)
    assert.equal(isHostedForbiddenPath(rejected), true, `Expected isHostedForbiddenPath to reject ${JSON.stringify(rejected)}`)
  }

  for (const encodedForbidden of [
    '/%5fdsh/zen-remote/admin/pair',
    '/_dsh/zen-remote/%61dmin/pair',
    '/_DSH/zen-remote/admin/pair',
    '/x/%2e%2e/_dsh/zen-remote/admin/pair',
    '/%5c_dsh/zen-remote/wizard/probe',
    '/ws/%0d%0a',
    '/%ZZ',
  ]) {
    assert.equal(isHostedForbiddenPath(encodedForbidden), true, `Expected isHostedForbiddenPath to block ${encodedForbidden}`)
  }
})

test('HostedDirectBridge: wsOpen CRLF smuggling and malformed req/reqStart never reach upstream or cause unhandledRejection', async () => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const ndc = await import('node-datachannel')

  let rawBytesReceived = 0
  let rawConnections = 0
  const rawServer = net.createServer((sock) => {
    rawConnections += 1
    sock.on('data', (chunk) => { rawBytesReceived += chunk.length })
    sock.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
  })
  await new Promise((r) => rawServer.listen(0, '127.0.0.1', r))
  const rawPort = rawServer.address().port

  const bridge = new HostedDirectBridge({ getTargetPort: () => rawPort })
  const clientPc = new ndc.PeerConnection('smuggle-test', { iceServers: [] })
  const clientCands = []
  let offerSdp = null
  const dcMessages = []
  const waiters = []
  const waitMsg = (pred, timeoutMs = 4000) => new Promise((resolve, reject) => {
    const existing = dcMessages.findIndex(pred)
    if (existing >= 0) { resolve(dcMessages.splice(existing, 1)[0]); return }
    const timer = setTimeout(() => reject(new Error('datachannel msg timeout')), timeoutMs)
    waiters.push({ pred, resolve: (m) => { clearTimeout(timer); resolve(m) } })
  })
  clientPc.onLocalCandidate((cand, mid) => clientCands.push({ candidate: cand, sdpMid: mid }))
  clientPc.onLocalDescription((sdp) => { offerSdp = sdp })
  const dc = clientPc.createDataChannel('dsh-direct')
  const dcOpenPromise = new Promise((r) => dc.onOpen(r))
  dc.onMessage((raw) => {
    const msg = JSON.parse(String(raw))
    const idx = waiters.findIndex((w) => w.pred(msg))
    if (idx >= 0) { const [w] = waiters.splice(idx, 1); w.resolve(msg) }
    else dcMessages.push(msg)
  })
  for (let i = 0; i < 30 && (!offerSdp || clientCands.length === 0); i++) {
    await new Promise((r) => setTimeout(r, 30))
  }
  assert.ok(offerSdp)

  const unhandled = []
  const onUnhandled = (err) => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)

  try {
    const signalRes = await bridge.handleSignal({
      deviceId: 'dev-smuggle-1',
      offerSdp,
      candidates: clientCands,
      stunServers: [],
      authCookie: 'dsh-auth-test=signed-cookie-value',
    })
    assert.equal(signalRes.ok, true)
    clientPc.setRemoteDescription(signalRes.answerSdp, signalRes.answerType || 'answer')
    for (const c of signalRes.candidates) clientPc.addRemoteCandidate(c.candidate, c.mid || '0')
    await dcOpenPromise

    // 1. wsOpen CRLF smuggling MUST close with 4403 and send 0 bytes to upstream.
    dc.sendMessage(JSON.stringify({
      t: 'wsOpen',
      id: 'ws-smuggle',
      path: '/x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\nPOST /_dsh/zen-remote/admin/pair HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\n\r\n{}',
    }))
    const wsRes = await waitMsg((m) => m.t === 'wsClose' && m.id === 'ws-smuggle')
    assert.equal(wsRes.code, 4403)
    assert.equal(wsRes.reason, 'hosted-forbidden')
    assert.equal(rawConnections, 0)
    assert.equal(rawBytesReceived, 0)

    // 2. req with CRLF path -> 403 hosted-forbidden, 0 bytes upstream.
    dc.sendMessage(JSON.stringify({ t: 'req', id: 'req-crlf', method: 'GET', path: '/api/ping\r\nEvil: 1' }))
    const crlfHead = await waitMsg((m) => m.t === 'res' && m.id === 'req-crlf')
    assert.equal(crlfHead.status, 403)
    await waitMsg((m) => m.t === 'resEnd' && m.id === 'req-crlf')
    assert.equal(rawBytesReceived, 0)

    // 3. reqStart with invalid method -> 400, 0 bytes upstream, no unhandledRejection.
    dc.sendMessage(JSON.stringify({ t: 'reqStart', id: 'req-bad-method', method: 'GET\r\nX', path: '/api/ping' }))
    const badMethodHead = await waitMsg((m) => m.t === 'res' && m.id === 'req-bad-method')
    assert.equal(badMethodHead.status, 400)
    await waitMsg((m) => m.t === 'resEnd' && m.id === 'req-bad-method')
    assert.equal(rawBytesReceived, 0)

    // 4. req with CRLF header value -> stripped cleanly, upstream still succeeds without crash.
    dc.sendMessage(JSON.stringify({
      t: 'req',
      id: 'req-bad-hdr',
      method: 'GET',
      path: '/api/ping',
      headers: { 'x-test': 'good\r\nInjected: 1', 'bad\r\nname': 'val' },
    }))
    const badHdrHead = await waitMsg((m) => m.t === 'res' && m.id === 'req-bad-hdr')
    assert.equal(badHdrHead.status, 200)
    await waitMsg((m) => m.t === 'resEnd' && m.id === 'req-bad-hdr')
    assert.equal(unhandled.length, 0)
  } finally {
    process.off('unhandledRejection', onUnhandled)
    try { dc.close() } catch {}
    try { clientPc.close() } catch {}
    bridge.close()
    rawServer.close()
    try { (ndc.cleanup || ndc.default?.cleanup)?.() } catch {}
  }
})

test('/pwa/direct/signal over lan-gate-server enforces web role auth and passes hosted secret upstream', async () => {
  const hostedSecret = crypto.randomBytes(32).toString('hex')
  const routeId = '1111222233334444'
  const fqdn = `d-${routeId}.example.test`
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-sig-'))
  const certInfo = makeTestCert(dir, fqdn)
  const upstreamHits = []
  const expectedStunServers = [
    'stun:edge.example.test:19393',
    ...Array.from({ length: 15 }, (_, i) => `stun:cap${i}.example.test:3478`),
  ]

  const upstream = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      upstreamHits.push({ url: req.url, headers: req.headers, body: JSON.parse(raw || '{}') })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, sessionId: 'sess-1', answerSdp: 'v=0', answerType: 'answer', candidates: [] }))
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  const gw = startGateway(0, upstreamPort, {
    LAN_GATE_HOSTED_SECRET: hostedSecret,
    LAN_GATE_HOSTED_PORT: '0',
    LAN_GATE_HOSTED_ROUTE_ID: routeId
  })

  try {
    await gw.ready
    let hostedPort = null
    for (let i = 0; i < 20; i++) {
      const s = await request(gw.port, { method: 'GET', path: '/lan-gate/status' })
      const p = JSON.parse(s.body)
      if (p.hosted && p.hosted.port) { hostedPort = p.hosted.port; break }
      await new Promise((r) => setTimeout(r, 40))
    }
    await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: {
        keyPem: certInfo.keyPem,
        certPem: certInfo.certPem,
        routeId,
        stunServers: [
          'stun:edge.example.test:19393',
          'stun:[:::]:3478',
          'stun:host..com:3478',
          'turns:evil.example.test:5349?transport=tcp',
          'http://evil.example.test:3478',
          ...Array.from({ length: 20 }, (_, i) => `stun:cap${i}.example.test:3478`),
        ],
        iceServers: [
          { urls: 'turns:relay.example.test:5349?transport=tcp', username: 'u1', credential: 'p1' },
          { urls: 'stun:stun.example.test:3478', username: 'leak-user', credential: 'leak-pass' },
        ],
      },
    })
    const ticket = JSON.parse((await request(gw.port, { method: 'POST', path: '/lan-gate/hosted/preapproved-ticket' })).body).ticket

    const sig = crypto.createHmac('sha256', hostedSecret).update(`${routeId}|1|198.51.100.3`).digest('hex')
    const h2Connect = async () => {
      const sock = net.connect(hostedPort, '127.0.0.1')
      await new Promise((r) => sock.once('connect', r))
      sock.write(`ZRH1 ${routeId} 1 198.51.100.3 ${sig}\n`)
      const tlsSock = tls.connect({ socket: sock, servername: fqdn, ca: certInfo.certPem, ALPNProtocols: ['h2'] })
      await new Promise((r, j) => { tlsSock.once('secureConnect', r); tlsSock.once('error', j) })
      return http2.connect(`https://${fqdn}`, { createConnection: () => tlsSock })
    }

    const c = await h2Connect()
    try {
      const h2Req = (headers, body) => new Promise((resolve, reject) => {
        const r = c.request(headers)
        let status = 0, hdrs = {}
        const chunks = []
        r.on('response', (h) => { status = h[':status']; hdrs = h })
        r.on('data', (d) => chunks.push(d))
        r.on('end', () => resolve({ status, headers: hdrs, body: Buffer.concat(chunks).toString('utf8') }))
        r.on('error', reject)
        if (body) r.end(body); else r.end()
      })
      // Unpaired must get 401.
      const unp = await h2Req({ ':method': 'POST', ':path': '/pwa/direct/signal', 'content-type': 'application/json' }, JSON.stringify({ offerSdp: 'x' }))
      assert.equal(unp.status, 401)
      const unpIce = await h2Req({ ':method': 'GET', ':path': '/pwa/direct/ice' })
      assert.equal(unpIce.status, 401)

      const red = await h2Req({ ':method': 'GET', ':path': `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticket)}` })
      const cookie = String(red.headers['set-cookie'][0]).split(';')[0]

      const iceRes = await h2Req({ ':method': 'GET', ':path': '/pwa/direct/ice', cookie })
      assert.equal(iceRes.status, 200)
      assert.match(String(iceRes.headers['cache-control'] || ''), /no-store/)
      assert.match(String(iceRes.headers['cache-control'] || ''), /private/)
      assert.deepEqual(JSON.parse(iceRes.body), {
        ok: true,
        iceServers: [
          { urls: 'turns:relay.example.test:5349?transport=tcp', username: 'u1', credential: 'p1' },
          { urls: 'stun:stun.example.test:3478' },
        ],
        stunServers: expectedStunServers,
      })

      const sigRes = await h2Req({
        ':method': 'POST',
        ':path': '/pwa/direct/signal',
        cookie: `${cookie}; dsh-auth-x=v2-tok; theme=dark`,
        'content-type': 'application/json',
      }, JSON.stringify({
        offerSdp: 'v=0',
        iceServers: [{ urls: 'turns:evil.example.test:5349?transport=tcp', username: 'evil', credential: 'secret' }],
        stunServers: ['stun:legacy.example.test:3478'],
      }))
      assert.equal(sigRes.status, 200)
      assert.equal(upstreamHits.length, 1)
      assert.equal(upstreamHits[0].url, '/_dsh/zen-remote/hosted/direct-signal')
      assert.equal(upstreamHits[0].headers['x-zen-remote-hosted-secret'], hostedSecret)
      assert.equal(upstreamHits[0].headers['x-zen-remote-via'], 'gateway')
      assert.equal(upstreamHits[0].body.authCookie, 'dsh-auth-x=v2-tok; theme=dark')
      assert.equal('iceServers' in upstreamHits[0].body, false, 'client iceServers must never be forwarded upstream')
      assert.ok(!JSON.stringify(upstreamHits[0].body).includes('evil'), 'client TURN credentials must not reach upstream')
      assert.deepEqual(upstreamHits[0].body.stunServers, ['stun:legacy.example.test:3478'])
    } finally {
      c.close()
    }
  } finally {
    try { gw.child.kill('SIGTERM') } catch {}
    await new Promise((r) => gw.child.exitCode !== null ? r() : gw.child.once('exit', r))
    upstream.close()
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(gw.home, { recursive: true, force: true })
  }
})

test('direct-client.js: upgrades fetch/WS to DataChannel, tolerates weak-network heartbeat jitter and short background, and releases/reconnects on long background', async () => {
  let fakeNow = 1000
  let intervalId = 0
  const intervals = new Map()
  const timeouts = new Map()
  const docListeners = new Map()
  let roadBCalls = 0
  let signalCalls = 0
  let pcCount = 0
  let latestDc = null
  let latestPc = null
  let suppressPong = false

  class FakeDc {
    constructor(label) { this.label = label; this.readyState = 'connecting'; this.sent = [] }
    send(raw) {
      this.sent.push(raw)
      const msg = JSON.parse(raw)
      if (msg.t === 'ping' && !suppressPong) {
        this.onmessage?.({ data: JSON.stringify({ t: 'pong', ts: msg.ts }) })
      } else if (msg.t === 'req') {
        this.onmessage?.({ data: JSON.stringify({ t: 'res', id: msg.id, status: 200, headers: { 'content-type': 'application/json' } }) })
        this.onmessage?.({ data: JSON.stringify({ t: 'resChunk', id: msg.id, dataB64: Buffer.from(JSON.stringify({ direct: true })).toString('base64') }) })
        this.onmessage?.({ data: JSON.stringify({ t: 'resEnd', id: msg.id }) })
      }
    }
    close() { this.readyState = 'closed' }
  }
  class FakePeerConnection {
    constructor() {
      pcCount += 1
      latestPc = this
      this.iceConnectionState = 'new'
      this.iceGatheringState = 'complete'
      this.localDescription = { sdp: 'v=0', type: 'offer' }
    }
    createDataChannel(label) { latestDc = new FakeDc(label); return latestDc }
    createOffer() { return Promise.resolve({ sdp: 'v=0', type: 'offer' }) }
    setLocalDescription() { return Promise.resolve() }
    setRemoteDescription() {
      this.iceConnectionState = 'connected'
      latestDc.readyState = 'open'
      latestDc.onopen?.()
      return Promise.resolve()
    }
    addIceCandidate() { return Promise.resolve() }
    close() { this.iceConnectionState = 'closed' }
  }

  const fakeWindow = {
    location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
    __DSH_PWA__: { hosted: { routeId: 'abcd', stunServers: ['stun:s.test:19393'] } },
    RTCPeerConnection: FakePeerConnection,
    WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
    fetch: async (url) => {
      if (String(url).includes('/pwa/direct/ice')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] }) }
      }
      if (String(url).includes('/pwa/direct/signal')) {
        signalCalls += 1
        return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 's' + signalCalls, answerSdp: 'v=0', answerType: 'answer', candidates: [] }) }
      }
      roadBCalls += 1
      return { ok: true, status: 200, json: async () => ({ roadB: true }) }
    }
  }
  const origDateNow = Date.now
  const fakeDate = class extends Date { static now() { return fakeNow } }
  const ctx = vm.createContext({
    window: fakeWindow,
    document: {
      visibilityState: 'visible',
      addEventListener: (ev, fn) => docListeners.set(ev, fn)
    },
    RTCPeerConnection: FakePeerConnection,
    Headers: globalThis.Headers,
    ReadableStream: globalThis.ReadableStream,
    Response: globalThis.Response,
    URL,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    Map,
    Date: fakeDate,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setInterval: (fn, ms) => { const id = ++intervalId; intervals.set(id, { fn, ms }); return id },
    clearInterval: (id) => intervals.delete(id),
    setTimeout: (fn, ms) => { const id = ++intervalId; timeouts.set(id, { fn, ms }); return id },
    clearTimeout: (id) => timeouts.delete(id)
  })
  vm.runInContext(DIRECT_CLIENT_JS, ctx)
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)) }
  const fireIntervals = () => { for (const it of [...intervals.values()]) it.fn() }
  const fireAllTimeouts = () => {
    for (const [id, timer] of [...timeouts.entries()]) { timeouts.delete(id); timer.fn() }
  }
  const timeoutByMs = (ms) => [...timeouts.entries()].find(([, timer]) => timer.ms === ms)

  assert.equal(pcCount, 1)
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')

  // Same-origin fetch goes through DataChannel, 0 Road B calls.
  const rDirect = await fakeWindow.fetch('/api/sessions')
  const jDirect = await rDirect.json()
  assert.equal(jDirect.direct, true)
  assert.equal(roadBCalls, 0)
  assert.equal(fakeWindow.__DSH_PWA__.directStats().directRequests, 1)

  // A 1.6s heartbeat silence is weak-network jitter, not a dead channel.
  suppressPong = true
  fakeNow += 1600
  fireIntervals()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.equal(fakeWindow.__DSH_PWA__.directStats().fallbacks, 0)
  // Sustained silence past the 4.5s watchdog window triggers Road B + ICE restart.
  fakeNow += 3000
  fireIntervals()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'road-b')
  assert.equal(fakeWindow.__DSH_PWA__.directStats().fallbacks, 1)
  assert.ok(fakeWindow.__DSH_PWA__.directStats().iceRestarts >= 1)
  const restartEntry = timeoutByMs(1000)
  assert.ok(restartEntry, 'heartbeat fallback schedules a 1s ICE restart')

  const rFallback = await fakeWindow.fetch('/api/sessions')
  const jFallback = await rFallback.json()
  assert.equal(jFallback.roadB, true)
  assert.equal(roadBCalls, 1)

  // Fire scheduled iceRestart -> recovers to direct.
  suppressPong = false
  fireAllTimeouts()
  await flush()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.equal(pcCount, 2)

  // Short background (< 5s): healthy DataChannel and WS bridge stay alive, no fallback,
  // and the resume liveness ping settles the probe without tearing the channel down.
  const pcBeforeShort = pcCount
  const fallbacksBeforeShort = fakeWindow.__DSH_PWA__.directStats().fallbacks
  ctx.document.visibilityState = 'hidden'
  docListeners.get('visibilitychange')()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.ok(timeoutByMs(5000), 'long-background release timer is armed while hidden')
  fakeNow += 1200
  ctx.document.visibilityState = 'visible'
  docListeners.get('visibilitychange')()
  await flush()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.equal(pcCount, pcBeforeShort, 'short background must not build a new PeerConnection')
  assert.equal(fakeWindow.__DSH_PWA__.directStats().fallbacks, fallbacksBeforeShort)
  assert.equal(timeoutByMs(2500), undefined, 'healthy resume pong settles the liveness probe')
  const rKept = await fakeWindow.fetch('/api/sessions')
  assert.equal((await rKept.json()).direct, true, 'fetch bridge remains on direct after a brief background')

  // Long background (>= 5s): the healthy direct channel is safely released while hidden
  // (no background reconnect), then foregrounding schedules an immediate ICE restart.
  ctx.document.visibilityState = 'hidden'
  docListeners.get('visibilitychange')()
  const releaseEntry = timeoutByMs(5000)
  assert.ok(releaseEntry, 'hidden release timer armed for the healthy direct channel')
  const restartsBeforeRelease = fakeWindow.__DSH_PWA__.directStats().iceRestarts
  timeouts.delete(releaseEntry[0])
  releaseEntry[1].fn()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'road-b')
  assert.equal(fakeWindow.__DSH_PWA__.directStats().fallbacks, fallbacksBeforeShort + 1)
  assert.equal(fakeWindow.__DSH_PWA__.directStats().iceRestarts, restartsBeforeRelease, 'no ICE restart is scheduled while hidden')
  assert.equal(timeoutByMs(0), undefined)
  ctx.document.visibilityState = 'visible'
  docListeners.get('visibilitychange')()
  const resumeRestart = timeoutByMs(0)
  assert.ok(resumeRestart, 'foregrounding after long background triggers a fast ICE restart')
  assert.ok(fakeWindow.__DSH_PWA__.directStats().iceRestarts > restartsBeforeRelease)
  timeouts.delete(resumeRestart[0])
  resumeRestart[1].fn()
  await flush()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.equal(pcCount, pcBeforeShort + 1)

  // Watchdog timers are paused while hidden; a long hidden interval whose release timer
  // was throttled still releases and reconnects fast when the page returns.
  suppressPong = true
  ctx.document.visibilityState = 'hidden'
  docListeners.get('visibilitychange')()
  fakeNow += 6000
  fireIntervals()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct', 'watchdog must not kill a channel while the page is hidden')
  ctx.document.visibilityState = 'visible'
  docListeners.get('visibilitychange')()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'road-b')
  const throttledRestart = timeoutByMs(0)
  assert.ok(throttledRestart, 'resume after a throttled long background reconnects immediately')
  suppressPong = false
  fireAllTimeouts()
  await flush()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.equal(pcCount, pcBeforeShort + 2)

  // Short background whose resume liveness probe fails triggers a fast ICE restart.
  suppressPong = true
  ctx.document.visibilityState = 'hidden'
  docListeners.get('visibilitychange')()
  ctx.document.visibilityState = 'visible'
  docListeners.get('visibilitychange')()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  const livenessEntry = timeoutByMs(2500)
  assert.ok(livenessEntry, 'resume probe arms its liveness timeout')
  fakeNow += 2500
  timeouts.delete(livenessEntry[0])
  livenessEntry[1].fn()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'road-b')
  assert.equal(fakeWindow.__DSH_PWA__.connectionState?.reason, 'visibility-liveness-timeout')
  const fastRestart = timeoutByMs(0)
  assert.ok(fastRestart, 'liveness timeout schedules an immediate ICE restart')
  suppressPong = false
  timeouts.delete(fastRestart[0])
  fastRestart[1].fn()
  await flush()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')

  // MF-15: a 2-5s hidden interval with transient ICE disconnected must not be
  // killed by the foreground 2s ICE disconnect timer; foregrounding probes
  // liveness and re-arms the ICE watchdog only after the page is visible.
  const directPc = latestPc
  const fallbacksBeforeHiddenIce = fakeWindow.__DSH_PWA__.directStats().fallbacks
  suppressPong = false
  ctx.document.visibilityState = 'hidden'
  docListeners.get('visibilitychange')()
  fakeNow += 2200
  directPc.iceConnectionState = 'disconnected'
  directPc.oniceconnectionstatechange?.()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct', 'hidden ICE disconnect must not tear down direct mode')
  assert.equal(timeoutByMs(2000), undefined, 'ICE disconnect timer is deferred while the page is hidden')
  fakeNow += 1800 // total hidden 4s, still inside the 5s short-background grace
  fireIntervals()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  ctx.document.visibilityState = 'visible'
  docListeners.get('visibilitychange')()
  await flush()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct', 'foreground liveness ping keeps the channel while ICE recovers')
  assert.equal(fakeWindow.__DSH_PWA__.directStats().fallbacks, fallbacksBeforeHiddenIce)
  const pausedIceTimer = timeoutByMs(2000)
  assert.ok(pausedIceTimer, 'ICE disconnect watchdog re-arms on foreground while ICE is still disconnected')
  directPc.iceConnectionState = 'connected'
  directPc.oniceconnectionstatechange?.()
  assert.equal(timeoutByMs(2000), undefined, 'ICE recovery cancels the re-armed disconnect timer')
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')

  assert.equal(Date.now, origDateNow)
})

test('direct-client.js: chunked/native base64 boundaries, UTF-8 non-leakage, and binary delivery modes', async () => {
  function bootDirectVm({ includeBlob = true, stubNativeB64 = false } = {}) {
    let latestDc = null
    const chunkedReqs = new Map()
    const receivedWsFrames = []
    const wsChunkAcc = new Map()

    class FakeDc {
      constructor(label) {
        this.label = label
        this.readyState = 'connecting'
        this.bufferedAmount = 0
        this.sent = []
      }
      send(raw) {
        this.sent.push(raw)
        const msg = JSON.parse(raw)
        if (msg.t === 'ping') {
          this.onmessage?.({ data: JSON.stringify({ t: 'pong', ts: msg.ts }) })
        } else if (msg.t === 'req') {
          this.onmessage?.({ data: JSON.stringify({ t: 'res', id: msg.id, status: 200, headers: {} }) })
          if (msg.bodyB64) this.onmessage?.({ data: JSON.stringify({ t: 'resChunk', id: msg.id, dataB64: msg.bodyB64 }) })
          this.onmessage?.({ data: JSON.stringify({ t: 'resEnd', id: msg.id }) })
        } else if (msg.t === 'reqStart') {
          chunkedReqs.set(msg.id, [])
        } else if (msg.t === 'reqChunk') {
          chunkedReqs.get(msg.id).push(msg.dataB64)
        } else if (msg.t === 'reqEnd') {
          const chunks = chunkedReqs.get(msg.id)
          chunkedReqs.delete(msg.id)
          this.onmessage?.({ data: JSON.stringify({ t: 'res', id: msg.id, status: 200, headers: {} }) })
          for (const c of chunks) this.onmessage?.({ data: JSON.stringify({ t: 'resChunk', id: msg.id, dataB64: c }) })
          this.onmessage?.({ data: JSON.stringify({ t: 'resEnd', id: msg.id }) })
        } else if (msg.t === 'wsOpen') {
          this.onmessage?.({ data: JSON.stringify({ t: 'wsOpenAck', id: msg.id }) })
        } else if (msg.t === 'wsFrame') {
          receivedWsFrames.push({ id: msg.id, binary: msg.binary, buf: Buffer.from(msg.dataB64, 'base64') })
        } else if (msg.t === 'wsFrameChunk') {
          let acc = wsChunkAcc.get(msg.id)
          if (!acc) {
            acc = { total: msg.total, binary: msg.binary, chunks: [] }
            wsChunkAcc.set(msg.id, acc)
          }
          acc.chunks.push(msg.dataB64)
          if (acc.chunks.length === acc.total) {
            wsChunkAcc.delete(msg.id)
            receivedWsFrames.push({
              id: msg.id,
              binary: acc.binary,
              buf: Buffer.concat(acc.chunks.map((c) => Buffer.from(c, 'base64')))
            })
          }
        }
      }
      close() { this.readyState = 'closed' }
    }

    class FakePeerConnection {
      constructor() {
        this.iceConnectionState = 'new'
        this.iceGatheringState = 'complete'
        this.localDescription = { sdp: 'v=0', type: 'offer' }
      }
      createDataChannel(label) { latestDc = new FakeDc(label); return latestDc }
      createOffer() { return Promise.resolve({ sdp: 'v=0', type: 'offer' }) }
      setLocalDescription() { return Promise.resolve() }
      setRemoteDescription() {
        this.iceConnectionState = 'connected'
        latestDc.readyState = 'open'
        latestDc.onopen?.()
        latestDc.onmessage?.({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
        latestDc.sent.length = 0
        return Promise.resolve()
      }
      addIceCandidate() { return Promise.resolve() }
      close() { this.iceConnectionState = 'closed' }
    }

    const fakeWindow = {
      location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
      __DSH_PWA__: { hosted: { routeId: 'abcd', stunServers: ['stun:s.test:19393'] } },
      RTCPeerConnection: FakePeerConnection,
      WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
      fetch: async (url) => {
        if (String(url).includes('/pwa/direct/ice')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] }) }
        }
        if (String(url).includes('/pwa/direct/signal')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 's-codec', answerSdp: 'v=0', answerType: 'answer', candidates: [] }) }
        }
        throw new Error('unexpected Road B fetch: ' + url)
      }
    }

    // Omit Uint8Array and ArrayBuffer so the VM uses its own realm's typed arrays
    // and never mutates the host process's globalThis.Uint8Array.
    const sandbox = {
      window: fakeWindow,
      document: { visibilityState: 'visible', addEventListener: () => {} },
      RTCPeerConnection: FakePeerConnection,
      Headers: globalThis.Headers,
      ReadableStream: globalThis.ReadableStream,
      Response: globalThis.Response,
      URL,
      TextEncoder,
      TextDecoder,
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {}
    }
    if (includeBlob) sandbox.Blob = globalThis.Blob

    const ctx = vm.createContext(sandbox)
    if (stubNativeB64) {
      Object.assign(ctx, {
        __bufToB64: (u8) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64'),
        __b64ToBuf: (s) => Buffer.from(s, 'base64')
      })
      vm.runInContext(`
        Object.defineProperty(Uint8Array.prototype, 'toBase64', {
          configurable: true,
          writable: true,
          enumerable: false,
          value: function () { return __bufToB64(this); }
        });
        Object.defineProperty(Uint8Array, 'fromBase64', {
          configurable: true,
          writable: true,
          enumerable: false,
          value: function (s) {
            var src = __b64ToBuf(s);
            var out = new Uint8Array(src.length);
            out.set(src);
            return out;
          }
        });
      `, ctx)
    } else {
      vm.runInContext('delete Uint8Array.prototype.toBase64; delete Uint8Array.fromBase64;', ctx)
    }

    vm.runInContext(DIRECT_CLIENT_JS, ctx)
    const VmUint8Array = vm.runInContext('Uint8Array', ctx)
    const VmArrayBuffer = vm.runInContext('ArrayBuffer', ctx)
    return {
      fakeWindow,
      VmUint8Array,
      VmArrayBuffer,
      getDc: () => latestDc,
      receivedWsFrames,
      makePatternBytes: (size) => {
        const out = new VmUint8Array(size)
        for (let i = 0; i < size; i += 1) out[i] = (i * 31 + 17) & 0xff
        return out
      },
      flush: async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)) }
    }
  }

  // 1. Fallback base64 path: boundary sizes, UTF-8 & invalid/truncated UTF-8 non-leakage, blob vs arraybuffer delivery.
  {
    const env = bootDirectVm({ includeBlob: true, stubNativeB64: false })
    await env.flush()
    assert.equal(env.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')

    for (const size of [0, 1, 8192, 16384, 70000]) {
      const payload = env.makePatternBytes(size)
      const res = await env.fakeWindow.fetch('/api/bin-' + size, { method: 'POST', body: payload })
      const echoed = new Uint8Array(await res.arrayBuffer())
      assert.ok(Buffer.from(echoed).equals(Buffer.from(payload)), `HTTP echo mismatch for ${size} B`)
    }

    for (const text of ['', 'hello', '你好，世界！', 'emoji 🚀🎉👨‍👩‍👧‍👦 end']) {
      const res = await env.fakeWindow.fetch('/api/txt', { method: 'POST', body: text })
      assert.equal(await res.text(), text)
    }

    const ws = new env.fakeWindow.WebSocket('wss://pwa.test/ws')
    const dc = env.getDc()
    const wsId = JSON.parse(dc.sent.find((s) => JSON.parse(s).t === 'wsOpen')).id
    const receivedMsgs = []
    ws.onmessage = (ev) => receivedMsgs.push(ev.data)

    ws.send('')
    ws.send('中文消息 🚀')
    const wsBigBin = env.makePatternBytes(70000)
    ws.send(wsBigBin)
    assert.equal(env.receivedWsFrames[0].buf.length, 0)
    assert.equal(env.receivedWsFrames[1].buf.toString('utf8'), '中文消息 🚀')
    assert.ok(env.receivedWsFrames[2].buf.equals(Buffer.from(wsBigBin)))

    // Multi-byte, invalid, and truncated UTF-8 frames must not leak decoder state into subsequent valid frames.
    dc.onmessage({ data: JSON.stringify({ t: 'wsFrame', id: wsId, binary: false, dataB64: Buffer.from('你好🚀', 'utf8').toString('base64') }) })
    dc.onmessage({ data: JSON.stringify({ t: 'wsFrame', id: wsId, binary: false, dataB64: Buffer.from([0xff, 0xfe, 0x41]).toString('base64') }) })
    dc.onmessage({ data: JSON.stringify({ t: 'wsFrame', id: wsId, binary: false, dataB64: Buffer.from([0xe4, 0xb8]).toString('base64') }) })
    dc.onmessage({ data: JSON.stringify({ t: 'wsFrame', id: wsId, binary: false, dataB64: Buffer.from('clean-恢复-🎉', 'utf8').toString('base64') }) })
    assert.equal(receivedMsgs[0], '你好🚀')
    assert.equal(receivedMsgs[1], '\uFFFD\uFFFDA')
    assert.equal(receivedMsgs[2], '\uFFFD')
    assert.equal(receivedMsgs[3], 'clean-恢复-🎉')

    // Binary delivery in default 'blob' mode.
    assert.equal(ws.binaryType, 'blob')
    const blobSrc = env.makePatternBytes(32)
    dc.onmessage({ data: JSON.stringify({ t: 'wsFrame', id: wsId, binary: true, dataB64: Buffer.from(blobSrc).toString('base64') }) })
    assert.ok(receivedMsgs[4] instanceof Blob, 'binaryType=blob must deliver a Blob')
    assert.ok(Buffer.from(await receivedMsgs[4].arrayBuffer()).equals(Buffer.from(blobSrc)))

    // Binary delivery in 'arraybuffer' mode: single frame (16 KiB) and multi-chunk (>64 KiB).
    ws.binaryType = 'arraybuffer'
    const singleBin = env.makePatternBytes(16384)
    dc.onmessage({ data: JSON.stringify({ t: 'wsFrame', id: wsId, binary: true, dataB64: Buffer.from(singleBin).toString('base64') }) })
    assert.ok(receivedMsgs[5] instanceof env.VmArrayBuffer)
    assert.ok(Buffer.from(new Uint8Array(receivedMsgs[5])).equals(Buffer.from(singleBin)))

    const multiBin = env.makePatternBytes(70000)
    const totalChunks = Math.ceil(multiBin.length / 16384)
    for (let seq = 0; seq < totalChunks; seq += 1) {
      const slice = multiBin.subarray(seq * 16384, Math.min(multiBin.length, (seq + 1) * 16384))
      dc.onmessage({ data: JSON.stringify({ t: 'wsFrameChunk', id: wsId, seq, total: totalChunks, binary: true, dataB64: Buffer.from(slice).toString('base64') }) })
    }
    assert.ok(receivedMsgs[6] instanceof env.VmArrayBuffer)
    assert.ok(Buffer.from(new Uint8Array(receivedMsgs[6])).equals(Buffer.from(multiBin)))
  }

  // 2. Environment without Blob falls back to ArrayBuffer even when binaryType === 'blob'.
  {
    const env = bootDirectVm({ includeBlob: false, stubNativeB64: false })
    await env.flush()
    const ws = new env.fakeWindow.WebSocket('wss://pwa.test/ws-noblob')
    const dc = env.getDc()
    const wsId = JSON.parse(dc.sent.find((s) => JSON.parse(s).t === 'wsOpen')).id
    const msgs = []
    ws.onmessage = (ev) => msgs.push(ev.data)
    const payload = env.makePatternBytes(16)
    dc.onmessage({ data: JSON.stringify({ t: 'wsFrame', id: wsId, binary: true, dataB64: Buffer.from(payload).toString('base64') }) })
    assert.ok(msgs[0] instanceof env.VmArrayBuffer)
    assert.ok(Buffer.from(new Uint8Array(msgs[0])).equals(Buffer.from(payload)))
  }

  // 3. Native Uint8Array.prototype.toBase64 / Uint8Array.fromBase64 path when available in VM realm.
  {
    const env = bootDirectVm({ includeBlob: true, stubNativeB64: true })
    await env.flush()
    for (const size of [0, 1, 8192, 16384, 70000]) {
      const payload = env.makePatternBytes(size)
      const res = await env.fakeWindow.fetch('/api/native-b64-' + size, { method: 'POST', body: payload })
      const echoed = new Uint8Array(await res.arrayBuffer())
      assert.ok(Buffer.from(echoed).equals(Buffer.from(payload)), `native base64 HTTP echo mismatch for ${size} B`)
    }
  }
})

function buildServerWsFrame(opcode, payload, fin = true) {
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
  let hdr
  if (payload.length < 126) {
    hdr = Buffer.from([b0, payload.length])
  } else if (payload.length < 65536) {
    hdr = Buffer.allocUnsafe(4)
    hdr[0] = b0
    hdr[1] = 126
    hdr.writeUInt16BE(payload.length, 2)
  } else {
    hdr = Buffer.allocUnsafe(10)
    hdr[0] = b0
    hdr[1] = 127
    hdr.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  return Buffer.concat([hdr, payload])
}

function readMaskedClientWsFrames(buf) {
  const frames = []
  let pos = 0
  while (pos + 2 <= buf.length) {
    const b0 = buf[pos]
    const b1 = buf[pos + 1]
    const fin = (b0 & 0x80) !== 0
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f
    let off = pos + 2
    if (len === 126) {
      if (off + 2 > buf.length) break
      len = buf.readUInt16BE(off)
      off += 2
    } else if (len === 127) {
      if (off + 8 > buf.length) break
      len = Number(buf.readBigUInt64BE(off))
      off += 8
    }
    if (masked) {
      if (off + 4 > buf.length) break
      off += 4
    }
    if (off + len > buf.length) break
    let data = buf.subarray(off, off + len)
    if (masked) {
      const mask = buf.subarray(off - 4, off)
      const out = Buffer.allocUnsafe(len)
      for (let i = 0; i < len; i++) out[i] = data[i] ^ mask[i % 4]
      data = out
    }
    frames.push({ fin, opcode, data })
    pos = off + len
  }
  return { frames, rest: buf.subarray(pos) }
}

test('HostedDirectBridge + direct-client.js: chunking 1.4MB WS frames, RFC 6455 fragments, large HTTP/WS uploads, and watchdog liveness', async () => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const ndc = await import('node-datachannel')

  const hugeReply = JSON.stringify({ type: 'opened', cursor: 999, blob: 'H'.repeat(1_400_000) })
  const hugeClientWs = JSON.stringify({ type: 'uplink', pad: 'U'.repeat(90_000) })
  const hugeHttpBody = JSON.stringify({ upload: 'P'.repeat(90_000) })
  let pingPongSeen = false
  let bigClientWsSeen = null
  let bigHttpPostSeen = null

  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.url === '/api/big-post') {
        bigHttpPostSeen = Buffer.concat(chunks).toString('utf8')
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, len: chunks.reduce((n, b) => n + b.length, 0) }))
    })
  })
  upstream.on('upgrade', (req, socket) => {
    socket.on('error', () => {})
    const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)

    // Send 1.4MB fragmented WS frame with an interleaved Ping frame.
    const raw = Buffer.from(hugeReply, 'utf8')
    const split = 700_000
    socket.write(buildServerWsFrame(0x1, raw.subarray(0, split), false))
    socket.write(buildServerWsFrame(0x9, Buffer.from('hb'), true))
    socket.write(buildServerWsFrame(0x0, raw.subarray(split), true))

    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const parsed = readMaskedClientWsFrames(buf)
      buf = parsed.rest
      for (const f of parsed.frames) {
        if (f.opcode === 0x0a && f.data.toString('utf8') === 'hb') pingPongSeen = true
        else if (f.opcode === 0x1) bigClientWsSeen = f.data.toString('utf8')
      }
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  const bridge = new HostedDirectBridge({ getTargetPort: () => upstreamPort })
  const clientPc = new ndc.PeerConnection('mobile-chunk-test', { iceServers: [] })
  const clientCands = []
  let offerSdp = null
  let realDc = null
  let maxDcWireBytes = 0
  let dcMessagesToVm = null

  clientPc.onLocalCandidate((cand, mid) => clientCands.push({ candidate: cand, sdpMid: mid }))
  clientPc.onLocalDescription((sdp) => { offerSdp = sdp })
  realDc = clientPc.createDataChannel('dsh-direct')
  const dcOpen = new Promise((r) => realDc.onOpen(r))
  realDc.onMessage((raw) => {
    if (typeof raw === 'string') {
      assert.ok(Buffer.byteLength(raw) < 65536, `DataChannel wire message exceeded 64KiB: ${Buffer.byteLength(raw)}`)
      maxDcWireBytes = Math.max(maxDcWireBytes, Buffer.byteLength(raw))
      dcMessagesToVm?.({ data: raw })
      return
    }
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    assert.ok(buf.byteLength < 65536, `DataChannel binary wire message exceeded 64KiB: ${buf.byteLength}`)
    maxDcWireBytes = Math.max(maxDcWireBytes, buf.byteLength)
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    dcMessagesToVm?.({ data: ab })
  })

  for (let i = 0; i < 30 && (!offerSdp || clientCands.length === 0); i++) {
    await new Promise((r) => setTimeout(r, 30))
  }
  assert.ok(offerSdp)

  const activeTimeouts = new Set()
  try {
    const sigRes = await bridge.handleSignal({ deviceId: 'dev-chunk-1', offerSdp, candidates: clientCands, stunServers: [] })
    assert.equal(sigRes.ok, true)
    clientPc.setRemoteDescription(sigRes.answerSdp, sigRes.answerType || 'answer')
    for (const c of sigRes.candidates) clientPc.addRemoteCandidate(c.candidate, c.mid || '0')
    await dcOpen

    // Bridge direct-client.js inside VM onto the real node-datachannel DataChannel.
    let fakeNow = 5000
    let intervalId = 0
    const intervals = new Map()
    const fakeDate = class extends Date { static now() { return fakeNow } }

    class RealDcAdapter {
      constructor() { this.readyState = 'connecting'; this.binaryType = 'blob' }
      send(raw) {
        if (typeof raw === 'string') {
          assert.ok(Buffer.byteLength(raw) < 65536, `Outbound DataChannel message exceeded 64KiB: ${Buffer.byteLength(raw)}`)
          maxDcWireBytes = Math.max(maxDcWireBytes, Buffer.byteLength(raw))
          realDc.sendMessage(raw)
          return
        }
        const bytes = raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        assert.ok(bytes.byteLength < 65536, `Outbound binary DataChannel message exceeded 64KiB: ${bytes.byteLength}`)
        maxDcWireBytes = Math.max(maxDcWireBytes, bytes.byteLength)
        realDc.sendMessageBinary(bytes)
      }
      close() { this.readyState = 'closed'; try { realDc.close() } catch {} }
    }
    let dcAdapter = null
    class RealPcAdapter {
      constructor() {
        this.iceConnectionState = 'connected'
        this.iceGatheringState = 'complete'
        this.localDescription = { sdp: 'v=0', type: 'offer' }
      }
      createDataChannel() { dcAdapter = new RealDcAdapter(); return dcAdapter }
      createOffer() { return Promise.resolve({ sdp: 'v=0', type: 'offer' }) }
      setLocalDescription() { return Promise.resolve() }
      setRemoteDescription() {
        dcAdapter.readyState = 'open'
        dcMessagesToVm = (ev) => dcAdapter.onmessage?.(ev)
        dcAdapter.onopen?.()
        return Promise.resolve()
      }
      addIceCandidate() { return Promise.resolve() }
      close() { this.iceConnectionState = 'closed' }
    }

    const fakeWindow = {
      location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
      __DSH_PWA__: { hosted: { routeId: 'chunk1', stunServers: [] } },
      RTCPeerConnection: RealPcAdapter,
      WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
      fetch: async (url) => {
        if (String(url).includes('/pwa/direct/ice')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: [] }) }
        }
        if (String(url).includes('/pwa/direct/signal')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 's-real', answerSdp: 'v=0', answerType: 'answer', candidates: [] }) }
        }
        throw new Error('Unexpected Road B fallback')
      }
    }

    const ctx = vm.createContext({
      window: fakeWindow,
      document: { visibilityState: 'visible', addEventListener: () => {} },
      RTCPeerConnection: RealPcAdapter,
      Headers: globalThis.Headers,
      ReadableStream: globalThis.ReadableStream,
      Response: globalThis.Response,
      Blob: globalThis.Blob,
      URL,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      ArrayBuffer,
      Map,
      Date: fakeDate,
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      setInterval: (fn, ms) => { const id = ++intervalId; intervals.set(id, { fn, ms }); return id },
      clearInterval: (id) => intervals.delete(id),
      setTimeout: (fn, ms, ...args) => {
        const handle = globalThis.setTimeout((...cbArgs) => {
          activeTimeouts.delete(handle)
          return fn(...cbArgs)
        }, ms, ...args)
        activeTimeouts.add(handle)
        handle?.unref?.()
        return handle
      },
      clearTimeout: (handle) => {
        activeTimeouts.delete(handle)
        globalThis.clearTimeout(handle)
      }
    })
    vm.runInContext(DIRECT_CLIENT_JS, ctx)
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
    assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
    assert.equal(fakeWindow.WebSocket.OPEN, 1)

    // Watchdog refresh check: advance past the 4.5s heartbeat window while chunks arrive (without pong).
    dcAdapter.onmessage?.({ data: JSON.stringify({ t: 'wsFrameChunk', id: 'no-such-ws', seq: 0, total: 1, binary: false, dataB64: '' }) })
    fakeNow += 2400
    dcAdapter.onmessage?.({ data: JSON.stringify({ t: 'resChunk', id: 'no-such-req', dataB64: '' }) })
    fakeNow += 2400
    for (const it of [...intervals.values()]) it.fn()
    assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct', 'incoming DataChannel frames should keep watchdog alive')

    // Open WebSocket over DirectAwareWebSocket -> receive 1.4MB fragmented reply + send 90KB uplink frame.
    const ws = new fakeWindow.WebSocket('wss://pwa.test/api/remote.mux')
    assert.equal(ws.OPEN, 1)
    let gotHuge = null
    await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('timeout waiting for 1.4MB WS reply')), 8000)
      ws.onopen = () => ws.send(hugeClientWs)
      ws.onmessage = (ev) => { gotHuge = ev.data; clearTimeout(to); resolve() }
      ws.onclose = (ev) => { clearTimeout(to); reject(new Error('ws closed prematurely: ' + ev.code + ' ' + ev.reason)) }
    })
    assert.equal(gotHuge, hugeReply)
    assert.ok(maxDcWireBytes < 65536)

    // Large >90KB HTTP POST upload via reqStart/reqChunk/reqEnd.
    const postRes = await fakeWindow.fetch('/api/big-post', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: hugeHttpBody })
    const postJson = await postRes.json()
    assert.equal(postJson.ok, true)
    assert.equal(postJson.len, Buffer.byteLength(hugeHttpBody))

    for (let i = 0; i < 30 && (!pingPongSeen || !bigClientWsSeen || !bigHttpPostSeen); i++) {
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.equal(pingPongSeen, true)
    assert.equal(bigClientWsSeen, hugeClientWs)
    assert.equal(bigHttpPostSeen, hugeHttpBody)
    ws.close()
  } finally {
    for (const handle of activeTimeouts) globalThis.clearTimeout(handle)
    activeTimeouts.clear()
    try { realDc.close() } catch {}
    try { clientPc.close() } catch {}
    bridge.close()
    upstream.close()
    try { (ndc.cleanup || ndc.default?.cleanup)?.() } catch {}
  }
})

test('direct-client.js: emits connection state, tolerates transient ICE disconnect, handles 204/Request bodies and WS once/error close', async () => {
  let intervalId = 0
  let timeoutId = 0
  const timeouts = new Map()
  const events = []
  const roadBFetches = []

  class FakeDc {
    constructor(label) { this.label = label; this.readyState = 'connecting'; this.sent = [] }
    send(raw) {
      this.sent.push(raw)
      const msg = JSON.parse(raw)
      if (msg.t === 'req' && msg.path === '/api/no-content') {
        this.onmessage?.({ data: JSON.stringify({ t: 'res', id: msg.id, status: 204, headers: {} }) })
        this.onmessage?.({ data: JSON.stringify({ t: 'resEnd', id: msg.id }) })
      }
    }
    close() { this.readyState = 'closed' }
  }

  let onVisibility
  let rejectOldSignal
  const oldSignal = new Promise((_, reject) => { rejectOldSignal = reject })
  let signals = 0
  let activePc = null
  let activeDc = null
  let autoOpenOnRemoteDesc = true

  class FakePeerConnection {
    constructor() {
      activePc = this
      this.iceConnectionState = 'new'
      this.iceGatheringState = 'complete'
      this.localDescription = { sdp: 'v=0', type: 'offer' }
    }
    createDataChannel(label) { activeDc = new FakeDc(label); return activeDc }
    createOffer() { return Promise.resolve({ sdp: 'v=0', type: 'offer' }) }
    setLocalDescription() { return Promise.resolve() }
    setRemoteDescription() {
      if (autoOpenOnRemoteDesc) {
        this.iceConnectionState = 'connected'
        activeDc.readyState = 'open'
        activeDc.onopen?.()
      } else {
        this.iceConnectionState = 'checking'
      }
      return Promise.resolve()
    }
    addIceCandidate() { return Promise.resolve() }
    close() { this.iceConnectionState = 'closed' }
  }

  const fakeWindow = {
    location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
    __DSH_PWA__: { hosted: { routeId: 'r1', stunServers: ['stun:s.test:19393'] } },
    RTCPeerConnection: FakePeerConnection,
    WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
    dispatchEvent: (ev) => { events.push({ type: ev.type, detail: ev.detail }); return true },
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (String(url).includes('/pwa/direct/ice')) {
        return new Response(JSON.stringify({ ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (String(url).includes('/pwa/direct/signal')) {
        if (++signals === 1) return oldSignal
        return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 's1', answerSdp: 'v=0', answerType: 'answer', candidates: [] }) }
      }
      const bodyText = input instanceof Request ? await input.text() : (init && init.body)
      roadBFetches.push({ url: String(url), body: bodyText })
      return new Response(JSON.stringify({ roadB: true, body: bodyText }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
  }

  const ctx = vm.createContext({
    window: fakeWindow,
    document: { visibilityState: 'visible', addEventListener: (_, cb) => { onVisibility = cb } },
    CustomEvent: globalThis.CustomEvent,
    RTCPeerConnection: FakePeerConnection,
    Headers: globalThis.Headers,
    ReadableStream: globalThis.ReadableStream,
    Response: globalThis.Response,
    Request: globalThis.Request,
    URL,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    Map,
    Date,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setInterval: (_fn, ms) => { const id = ++intervalId; return id },
    clearInterval: () => {},
    setTimeout: (fn, ms) => { const id = ++timeoutId; timeouts.set(id, { fn, ms }); return id },
    clearTimeout: (id) => timeouts.delete(id)
  })

  vm.runInContext(DIRECT_CLIENT_JS, ctx)
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))

  assert.equal(signals, 1)
  ctx.document.visibilityState = 'hidden'
  onVisibility()
  ctx.document.visibilityState = 'visible'
  onVisibility()
  for (const [id, timer] of [...timeouts]) { timeouts.delete(id); timer.fn() }
  await new Promise((r) => setImmediate(r))
  assert.equal(signals, 2)
  assert.equal(activeDc.readyState, 'open')
  rejectOldSignal(new Error('late signaling failure'))
  await new Promise((r) => setImmediate(r))
  assert.equal(activeDc.readyState, 'open', 'a stale offer cannot close the new channel')
  assert.equal(fakeWindow.__DSH_PWA__.connectionState?.phase, 'direct')
  assert.ok(events.some((e) => e.type === 'dsh-pwa:connection-state' && e.detail.phase === 'connecting'))
  assert.ok(events.some((e) => e.type === 'dsh-pwa:connection-state' && e.detail.phase === 'direct'))

  // Null-body 204 status over DataChannel must resolve cleanly instead of throwing RangeError/TypeError.
  const res204 = await fakeWindow.fetch('/api/no-content')
  assert.equal(res204.status, 204)

  // Request instance carrying a body must not have its body silently dropped over DataChannel.
  const reqObj = new Request('https://pwa.test/api/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"ping":1}' })
  const reqRes = await fakeWindow.fetch(reqObj)
  const reqJson = await reqRes.json()
  assert.equal(reqJson.body, '{"ping":1}', 'Request body must be preserved on fallback to NativeFetch')

  // Transient ICE 'disconnected' must wait for grace window and stay direct when ICE recovers.
  activePc.iceConnectionState = 'disconnected'
  activePc.oniceconnectionstatechange?.()
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct', 'transient ICE disconnect must not immediately drop open DataChannel')
  activePc.iceConnectionState = 'connected'
  activePc.oniceconnectionstatechange?.()
  assert.equal([...timeouts.values()].some((t) => t.ms === 2000), false, 'recovery cancels the disconnect grace timer')

  // Sustained ICE 'disconnected' falls back once grace timer fires, emitting error + non-clean close and { once: true }.
  const ws = new fakeWindow.WebSocket('wss://pwa.test/api/ws')
  let openCount = 0
  let errCount = 0
  let closeEv = null
  ws.addEventListener('open', () => { openCount += 1 }, { once: true })
  ws.addEventListener('error', () => { errCount += 1 })
  ws.addEventListener('close', (ev) => { closeEv = ev })
  activeDc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: JSON.parse(activeDc.sent[activeDc.sent.length - 1]).id }) })
  ws._openFromBridge()
  assert.equal(openCount, 1, '{ once: true } listener must fire only once even if duplicate event fires')

  activePc.iceConnectionState = 'disconnected'
  activePc.oniceconnectionstatechange?.()
  assert.equal([...timeouts.values()].filter((t) => t.ms === 2000).length, 1, 'grace timer scheduled for sustained ICE disconnect')
  for (const [id, t] of [...timeouts.entries()]) { timeouts.delete(id); t.fn() }
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'road-b')
  assert.equal(errCount, 1, '1006 abnormal fallback emits error before close')
  assert.equal(closeEv?.wasClean, false)
  assert.equal(closeEv?.code, 1006)
  assert.equal(fakeWindow.__DSH_PWA__.connectionState?.phase, 'road-b')

  // Off-LAN ICE connect timeout settles to road-b cleanly rather than staying wedged connecting.
  autoOpenOnRemoteDesc = false
  for (const [id, t] of [...timeouts.entries()]) { timeouts.delete(id); t.fn() }
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'road-b')
  const connectTimeoutEntry = [...timeouts.entries()].find(([, t]) => t.ms >= 5000)
  assert.ok(connectTimeoutEntry, 'stuck ICE connect must arm a connect timeout')
  timeouts.delete(connectTimeoutEntry[0])
  connectTimeoutEntry[1].fn()
  assert.ok(events.some((e) => e.detail.phase === 'road-b' && e.detail.reason === 'ice-connect-timeout'))
})

test('/pwa/direct/signal refreshes stale dsh-auth-* cookie via UPSTREAM_TOKEN before signaling HostedDirectBridge', async () => {
  const hostedSecret = crypto.randomBytes(32).toString('hex')
  const routeId = '5555666677778888'
  const fqdn = `d-${routeId}.example.test`
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-sig-auth-'))
  const certInfo = makeTestCert(dir, fqdn)
  const tokenHits = []
  const signalHits = []

  const upstream = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      if (String(req.url || '').startsWith('/?token=')) {
        tokenHits.push({ url: req.url, headers: req.headers })
        res.writeHead(303, {
          Location: '/',
          'Set-Cookie': 'dsh-auth-new=fresh; Path=/; HttpOnly; SameSite=Strict'
        })
        res.end()
        return
      }
      if (req.url === '/_dsh/zen-remote/hosted/direct-signal') {
        signalHits.push({ url: req.url, headers: req.headers, body: JSON.parse(raw || '{}') })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, sessionId: 'sess-fresh', answerSdp: 'v=0', answerType: 'answer', candidates: [] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  const gw = startGateway(0, upstreamPort, {
    LAN_GATE_HOSTED_SECRET: hostedSecret,
    LAN_GATE_HOSTED_PORT: '0',
    LAN_GATE_HOSTED_ROUTE_ID: routeId,
    LAN_GATE_UPSTREAM_TOKEN_URL: `http://127.0.0.1:${upstreamPort}/?token=FRESH_TOKEN`
  })

  try {
    await gw.ready
    let hostedPort = null
    for (let i = 0; i < 20; i++) {
      const s = await request(gw.port, { method: 'GET', path: '/lan-gate/status' })
      const p = JSON.parse(s.body)
      if (p.hosted && p.hosted.port) { hostedPort = p.hosted.port; break }
      await new Promise((r) => setTimeout(r, 40))
    }
    await request(gw.port, { method: 'POST', path: '/lan-gate/hosted/reload-cert', body: { keyPem: certInfo.keyPem, certPem: certInfo.certPem, routeId } })
    const ticket = JSON.parse((await request(gw.port, { method: 'POST', path: '/lan-gate/hosted/preapproved-ticket' })).body).ticket

    const sig = crypto.createHmac('sha256', hostedSecret).update(`${routeId}|1|198.51.100.3`).digest('hex')
    const sock = net.connect(hostedPort, '127.0.0.1')
    await new Promise((r) => sock.once('connect', r))
    sock.write(`ZRH1 ${routeId} 1 198.51.100.3 ${sig}\n`)
    const tlsSock = tls.connect({ socket: sock, servername: fqdn, ca: certInfo.certPem, ALPNProtocols: ['h2'] })
    await new Promise((r, j) => { tlsSock.once('secureConnect', r); tlsSock.once('error', j) })
    const c = http2.connect(`https://${fqdn}`, { createConnection: () => tlsSock })
    try {
      const h2Req = (headers, body) => new Promise((resolve, reject) => {
        const r = c.request(headers)
        let status = 0, hdrs = {}
        const chunks = []
        r.on('response', (h) => { status = h[':status']; hdrs = h })
        r.on('data', (d) => chunks.push(d))
        r.on('end', () => resolve({ status, headers: hdrs, body: Buffer.concat(chunks).toString('utf8') }))
        r.on('error', reject)
        if (body) r.end(body); else r.end()
      })
      const red = await h2Req({ ':method': 'GET', ':path': `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticket)}` })
      const cookie = String(red.headers['set-cookie'][0]).split(';')[0]

      const sigRes = await h2Req({
        ':method': 'POST',
        ':path': '/pwa/direct/signal',
        cookie: `${cookie}; dsh-auth-old=stale; theme=dark`,
        'content-type': 'application/json'
      }, JSON.stringify({ offerSdp: 'v=0' }))
      assert.equal(sigRes.status, 200)
      assert.equal(tokenHits.length, 1, 'gateway must exchange upstream token when stale auth cookie does not match current target')
      assert.equal(signalHits.length, 1)
      assert.equal(signalHits[0].body.authCookie, 'theme=dark; dsh-auth-new=fresh')
      const raced = await h2Req({
        ':method': 'POST',
        ':path': '/pwa/direct/signal',
        cookie: `${cookie}; dsh-auth-new=expired; theme=dark`,
        'content-type': 'application/json'
      }, JSON.stringify({ offerSdp: 'v=0' }))
      assert.equal(raced.status, 200)
      assert.equal(signalHits[1].body.authCookie, 'theme=dark; dsh-auth-new=fresh')
      assert.equal(tokenHits.length, 1, 'a concurrent stale request reuses the new cookie pair')
      const setCookies = Array.isArray(sigRes.headers['set-cookie'])
        ? sigRes.headers['set-cookie']
        : (sigRes.headers['set-cookie'] ? [sigRes.headers['set-cookie']] : [])
      assert.ok(
        setCookies.some((entry) => entry.includes('dsh-auth-new=fresh') && /;\s*SameSite=Lax\b/i.test(entry) && /;\s*Secure\b/i.test(entry)),
        `expected Set-Cookie with dsh-auth-new=fresh, SameSite=Lax, Secure, got ${JSON.stringify(setCookies)}`
      )
    } finally {
      c.close()
    }
  } finally {
    try { gw.child.kill('SIGTERM') } catch {}
    await new Promise((r) => gw.child.exitCode !== null ? r() : gw.child.once('exit', r))
    upstream.close()
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(gw.home, { recursive: true, force: true })
  }
})

test('direct-client.js: falls back to road-b and schedules ICE restart when DataChannel receives wsClose 1008 or /api/* 401', async () => {
  let intervalId = 0
  let timeoutId = 0
  const timeouts = new Map()
  const events = []

  class FakeDc {
    constructor(label) { this.label = label; this.readyState = 'connecting'; this.sent = [] }
    send(raw) { this.sent.push(raw) }
    close() { this.readyState = 'closed' }
  }

  let activeDc = null
  class FakePeerConnection {
    constructor() {
      this.iceConnectionState = 'new'
      this.iceGatheringState = 'complete'
      this.localDescription = { sdp: 'v=0', type: 'offer' }
    }
    createDataChannel(label) { activeDc = new FakeDc(label); return activeDc }
    createOffer() { return Promise.resolve({ sdp: 'v=0', type: 'offer' }) }
    setLocalDescription() { return Promise.resolve() }
    setRemoteDescription() {
      this.iceConnectionState = 'connected'
      activeDc.readyState = 'open'
      activeDc.onopen?.()
      return Promise.resolve()
    }
    addIceCandidate() { return Promise.resolve() }
    close() { this.iceConnectionState = 'closed' }
  }

  const fakeWindow = {
    location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
    __DSH_PWA__: { hosted: { routeId: 'r1', stunServers: ['stun:s.test:19393'] } },
    RTCPeerConnection: FakePeerConnection,
    WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
    dispatchEvent: (ev) => { events.push({ type: ev.type, detail: ev.detail }); return true },
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input.url
      if (String(url).includes('/pwa/direct/ice')) {
        return new Response(JSON.stringify({ ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (String(url).includes('/pwa/direct/signal')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 's1', answerSdp: 'v=0', answerType: 'answer', candidates: [] }) }
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
  }

  const ctx = vm.createContext({
    window: fakeWindow,
    document: { visibilityState: 'visible', addEventListener: () => {} },
    CustomEvent: globalThis.CustomEvent,
    RTCPeerConnection: FakePeerConnection,
    Headers: globalThis.Headers,
    ReadableStream: globalThis.ReadableStream,
    Response: globalThis.Response,
    Request: globalThis.Request,
    URL,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    Map,
    Date,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setInterval: () => ++intervalId,
    clearInterval: () => {},
    setTimeout: (fn, ms) => { const id = ++timeoutId; timeouts.set(id, { fn, ms }); return id },
    clearTimeout: (id) => timeouts.delete(id)
  })

  vm.runInContext(DIRECT_CLIENT_JS, ctx)
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')

  // Case 1: wsClose 1008 upgrade-failed triggers fallback to road-b + ICE restart
  const ws = new fakeWindow.WebSocket('wss://pwa.test/api/remote.mux')
  const wsOpenMsg = JSON.parse(activeDc.sent[activeDc.sent.length - 1])
  assert.equal(wsOpenMsg.t, 'wsOpen')
  let wsCloseEv = null
  ws.addEventListener('close', (ev) => { wsCloseEv = ev })
  activeDc.onmessage({ data: JSON.stringify({ t: 'wsClose', id: wsOpenMsg.id, code: 1008, reason: 'upgrade-failed' }) })
  assert.equal(wsCloseEv?.code, 1008)
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'road-b')
  assert.ok(fakeWindow.__DSH_PWA__.directStats().iceRestarts >= 1)
  assert.ok(events.some((e) => e.type === 'dsh-pwa:connection-state' && e.detail.phase === 'road-b' && e.detail.reason === 'direct-auth-rejected'))

  // Re-open DataChannel via scheduled ICE restart
  const restartsBefore = fakeWindow.__DSH_PWA__.directStats().iceRestarts
  events.length = 0
  for (const [id, t] of [...timeouts.entries()]) { timeouts.delete(id); t.fn() }
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct')

  // Case 2: HTTP 401 on /api/* over DataChannel resolves 401 then falls back to road-b + schedules ICE restart
  const fetchPromise = fakeWindow.fetch('/api/session/list', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  })
  for (let i = 0; i < 4 && activeDc.sent.length === 0; i++) await new Promise((r) => setImmediate(r))
  const reqMsg = JSON.parse(activeDc.sent[activeDc.sent.length - 1])
  assert.equal(reqMsg.t, 'req')
  activeDc.onmessage({ data: JSON.stringify({ t: 'res', id: reqMsg.id, status: 401, headers: { 'content-type': 'application/json' } }) })
  activeDc.onmessage({ data: JSON.stringify({ t: 'resEnd', id: reqMsg.id }) })
  const res = await fetchPromise
  assert.equal(res.status, 401)
  assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'road-b')
  assert.ok(fakeWindow.__DSH_PWA__.directStats().iceRestarts > restartsBefore)
  assert.ok(events.some((e) => e.type === 'dsh-pwa:connection-state' && e.detail.phase === 'road-b' && e.detail.reason === 'direct-auth-rejected'))

  // Case 3: HTTP 401 on the file download/ticket routes over DataChannel also
  // counts as direct-auth-rejected and falls back to road-b.
  for (const [path, init] of [
    ['/_dsh/zen-remote/file-download?ticket=abc', { method: 'GET' }],
    ['/_dsh/zen-remote/file-ticket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }],
  ]) {
    events.length = 0
    for (const [id, t] of [...timeouts.entries()]) { timeouts.delete(id); t.fn() }
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
    assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'direct', path)
    const restartsNow = fakeWindow.__DSH_PWA__.directStats().iceRestarts
    const promise = fakeWindow.fetch(path, init)
    for (let i = 0; i < 4 && activeDc.sent.length === 0; i++) await new Promise((r) => setImmediate(r))
    const message = JSON.parse(activeDc.sent[activeDc.sent.length - 1])
    assert.equal(message.t, 'req', path)
    activeDc.onmessage({ data: JSON.stringify({ t: 'res', id: message.id, status: 401, headers: { 'content-type': 'application/json' } }) })
    activeDc.onmessage({ data: JSON.stringify({ t: 'resEnd', id: message.id }) })
    const rejected = await promise
    assert.equal(rejected.status, 401, path)
    assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'road-b', path)
    assert.ok(fakeWindow.__DSH_PWA__.directStats().iceRestarts > restartsNow, path)
    assert.ok(events.some((e) => e.type === 'dsh-pwa:connection-state' && e.detail.phase === 'road-b' && e.detail.reason === 'direct-auth-rejected'), path)
  }
})

test('toNdcIceServers filters unsupported TURN-TLS/TCP and keeps TurnUdp and STUN for node-datachannel', async () => {
  const { toNdcIceServers } = await import(DIRECT_URL)
  const { normalizeIceServerList } = await import(GUIDANCE_URL)
  const ndc = await import('node-datachannel')
  const normalized = normalizeIceServerList([
    { urls: 'turns:relay.example.test:5349?transport=tcp', username: 'u1', credential: 'p1' },
    { urls: ['turns:relay-bare.example.test:5349', 'turns:relay-udp.example.test:5349?transport=udp'], username: 'u1b', credential: 'p1b' },
    { urls: ['stun:stun.example.test:3478', 'turn:relay.example.test:3478?transport=udp'], username: 'u2', credential: 'p2' },
    { urls: 'turn:relay.example.test:3478?transport=tcp', username: 'u3', credential: 'p3' },
    { urls: 'turn:relay-default.example.test:3478', username: 'u4', credential: 'p4' },
    { urls: ['stun:[2001:db8::1]:3478', 'stun:[2001:db8::2]', 'stuns:stun.example.test:5349'] },
    { urls: 'http://evil.example.test:3478', username: 'bad', credential: 'bad' },
  ])
  const diag = { unsupportedTurnDropped: 0 }
  const mapped = toNdcIceServers(normalized, diag)
  assert.equal(diag.unsupportedTurnDropped, 4)
  assert.deepEqual(mapped, [
    { hostname: 'stun.example.test', port: 3478 },
    { hostname: 'relay.example.test', port: 3478, username: 'u2', password: 'p2', relayType: 'TurnUdp' },
    { hostname: 'relay-default.example.test', port: 3478, username: 'u4', password: 'p4', relayType: 'TurnUdp' },
    { hostname: '2001:db8::1', port: 3478 },
    { hostname: '2001:db8::2', port: 3478 },
  ])
  const probePc = new ndc.PeerConnection('zr-ice-map', { iceServers: mapped })
  probePc.close()
})

test('HostedDirectBridge keeps desktop ICE authoritative and rejects client overrides', async () => {
  const { HostedDirectBridge, resolveHostedIceServers } = await import(DIRECT_URL)
  const { normalizeIceServerList } = await import(GUIDANCE_URL)
  const ndc = await import('node-datachannel')
  const servers = normalizeIceServerList([
    { urls: 'turns:127.0.0.1:1?transport=tcp', username: 'u', credential: 'p' },
    { urls: 'turn:127.0.0.1:1?transport=udp', username: 'u', credential: 'p' },
    { urls: 'stun:127.0.0.1:1' },
  ])
  const desktopDiag = { unsupportedTurnDropped: 0 }
  const desktopMapped = resolveHostedIceServers(
    servers,
    ['stun:127.0.0.1:1'],
    ['stun:client.example.test:3478', 'turns:evil.example.test:5349?transport=tcp'],
    desktopDiag,
  )
  assert.equal(desktopDiag.unsupportedTurnDropped, 1)
  assert.deepEqual(desktopMapped, [
    { hostname: '127.0.0.1', port: 1, username: 'u', password: 'p', relayType: 'TurnUdp' },
    { hostname: '127.0.0.1', port: 1 },
  ])
  const desktopIpv6Stun = resolveHostedIceServers(
    [],
    ['stun:desk.example.test', 'stun:desk.example.test:3478', 'stun:[2001:db8::1]:3478', 'stun:[2001:db8::1]', 'stuns:desk.example.test:5349'],
    ['stun:client.example.test:3478'],
  )
  assert.deepEqual(desktopIpv6Stun, [
    { hostname: 'desk.example.test', port: 3478 },
    { hostname: '2001:db8::1', port: 3478 },
  ])
  const ipv6StunPc = new ndc.PeerConnection('zr-ipv6-stun', { iceServers: desktopIpv6Stun })
  ipv6StunPc.close()
  assert.deepEqual(
    resolveHostedIceServers([], [
      'stun:[:::]:3478',
      'stun:host..com:3478',
      'turns:evil.example.test:5349?transport=tcp',
      'http://evil.example.test:3478',
      'stun:desk.example.test:3478',
      ...Array.from({ length: 20 }, (_, i) => `stun:d${i}.example.test:3478`),
    ], ['stun:client.example.test:3478']),
    [
      { hostname: 'desk.example.test', port: 3478 },
      ...Array.from({ length: 15 }, (_, i) => ({ hostname: `d${i}.example.test`, port: 3478 })),
    ],
  )
  assert.deepEqual(
    resolveHostedIceServers([], ['stun:[:::]:3478', 'turns:evil.example.test:5349?transport=tcp'], ['stun:client.example.test:3478']),
    [],
    'desktop STUN config that sanitizes to empty must not fall back to client input',
  )
  assert.deepEqual(
    resolveHostedIceServers([{ urls: 'stuns:desk.example.test:5349' }], ['stun:desk.example.test:3478'], ['stun:client.example.test:3478']),
    [],
    'desktop ICE config with only stuns: must not fall back to STUN or client input',
  )
  const tcpOnlyDiag = { unsupportedTurnDropped: 0 }
  assert.deepEqual(
    resolveHostedIceServers(
      [{ urls: ['turns:desk.example.test:5349?transport=tcp', 'turn:desk.example.test:3478?transport=tcp'], username: 'u', credential: 'p' }],
      ['stun:desk.example.test:3478'],
      ['stun:client.example.test:3478'],
      tcpOnlyDiag,
    ),
    [],
    'desktop ICE config with only TCP/TLS TURN must not fall back to STUN or client input',
  )
  assert.equal(tcpOnlyDiag.unsupportedTurnDropped, 2)
  assert.deepEqual(
    resolveHostedIceServers([], ['stuns:desk.example.test:5349'], ['stun:client.example.test:3478']),
    [],
    'desktop STUN config with only stuns: must not fall back to client input',
  )
  const legacyClientStun = resolveHostedIceServers([], [], [
    'stun:ok.example.test',
    'stun:ok.example.test:3478',
    'stun:[2001:db8::10]',
    'stun:[2001:db8::10]:3478',
    'stuns:ok2.example.test',
    'turns:evil.example.test:5349?transport=tcp',
    'turn:evil.example.test:3478',
    'stun:bad..host:3478',
    'stun:[:::]:3478',
    'stun:host:0',
    'http://evil.example.test',
    ...Array.from({ length: 12 }, (_, i) => `stun:cap${i}.example.test:3478`),
  ])
  assert.deepEqual(
    legacyClientStun,
    [
      { hostname: 'ok.example.test', port: 3478 },
      { hostname: '2001:db8::10', port: 3478 },
      { hostname: 'cap0.example.test', port: 3478 },
      { hostname: 'cap1.example.test', port: 3478 },
      { hostname: 'cap2.example.test', port: 3478 },
      { hostname: 'cap3.example.test', port: 3478 },
      { hostname: 'cap4.example.test', port: 3478 },
      { hostname: 'cap5.example.test', port: 3478 },
    ],
  )
  const legacyClientPc = new ndc.PeerConnection('zr-legacy-client-stun', { iceServers: legacyClientStun })
  legacyClientPc.close()
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 1,
    getIceServers: () => servers,
    getStunServers: () => ['stun:127.0.0.1:1'],
    gatherTimeoutMs: 150,
  })
  const clientPc = new ndc.PeerConnection('mobile-ice-test', { iceServers: [] })
  let offerSdp = null
  clientPc.onLocalDescription((sdp) => { offerSdp = sdp })
  clientPc.createDataChannel('dsh-direct')
  for (let i = 0; i < 30 && !offerSdp; i += 1) await new Promise((r) => setTimeout(r, 20))
  assert.ok(offerSdp)
  try {
    const viaInput = await bridge.handleSignal({
      deviceId: 'ice-input',
      offerSdp,
      stunServers: ['stun:client.example.test:3478', 'turn:evil.example.test:3478'],
      iceServers: [{ urls: 'turns:evil.example.test:5349?transport=tcp', username: 'evil', credential: 'secret' }],
    })
    assert.equal(viaInput.ok, true)
    const viaHost = await bridge.handleSignal({ deviceId: 'ice-host', offerSdp })
    assert.equal(viaHost.ok, true)
  } finally {
    clientPc.close()
    bridge.close()
  }
})

test('direct-client.js fetches /pwa/direct/ice, keeps TURN credentials out of signal, falls back, and handles pc-init-error', async () => {
  async function boot({ hosted = { routeId: 'abcd', stunServers: ['stun:fallback.example.test:19393'] }, iceFetch, failPc = 0, failDc = 0 } = {}) {
    const pcConfigs = []
    const signalBodies = []
    let latestDc = null
    let pcFailures = failPc
    let dcFailures = failDc
    class FakeDc {
      constructor(label) { this.label = label; this.readyState = 'connecting'; this.sent = [] }
      send(raw) {
        this.sent.push(raw)
        const msg = JSON.parse(raw)
        if (msg.t === 'ping') this.onmessage?.({ data: JSON.stringify({ t: 'pong', ts: msg.ts }) })
      }
      close() { this.readyState = 'closed' }
    }
    class FakePeerConnection {
      constructor(config) {
        if (pcFailures > 0) {
          pcFailures -= 1
          throw new Error('pc-boom')
        }
        pcConfigs.push(config)
        this.iceConnectionState = 'new'
        this.iceGatheringState = 'complete'
        this.localDescription = { sdp: 'v=0', type: 'offer' }
      }
      createDataChannel(label) {
        if (dcFailures > 0) {
          dcFailures -= 1
          throw new Error('dc-boom')
        }
        latestDc = new FakeDc(label)
        return latestDc
      }
      createOffer() { return Promise.resolve({ sdp: 'v=0', type: 'offer' }) }
      setLocalDescription() { return Promise.resolve() }
      setRemoteDescription() {
        this.iceConnectionState = 'connected'
        latestDc.readyState = 'open'
        latestDc.onopen?.()
        return Promise.resolve()
      }
      addIceCandidate() { return Promise.resolve() }
      close() { this.iceConnectionState = 'closed' }
    }
    const fakeWindow = {
      location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
      __DSH_PWA__: { hosted },
      RTCPeerConnection: FakePeerConnection,
      WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
      fetch: async (url, init) => {
        if (String(url).includes('/pwa/direct/ice')) {
          if (typeof iceFetch === 'function') return await iceFetch(url, init)
          return { ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: hosted.stunServers || [] }) }
        }
        if (String(url).includes('/pwa/direct/signal')) {
          signalBodies.push(JSON.parse(init.body))
          return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 's1', answerSdp: 'v=0', answerType: 'answer', candidates: [] }) }
        }
        return { ok: true, status: 200, json: async () => ({}) }
      },
    }
    let timerId = 0
    const intervals = new Map()
    const timeouts = new Map()
    const ctx = vm.createContext({
      window: fakeWindow,
      document: { visibilityState: 'visible', addEventListener: () => {} },
      RTCPeerConnection: FakePeerConnection,
      AbortController: globalThis.AbortController,
      Headers: globalThis.Headers,
      ReadableStream: globalThis.ReadableStream,
      Response: globalThis.Response,
      URL,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      ArrayBuffer,
      Map,
      Date,
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      setInterval: (fn, ms) => { const id = ++timerId; intervals.set(id, { fn, ms }); return id },
      clearInterval: (id) => intervals.delete(id),
      setTimeout: (fn, ms) => { const id = ++timerId; timeouts.set(id, { fn, ms }); return id },
      clearTimeout: (id) => timeouts.delete(id),
    })
    vm.runInContext(DIRECT_CLIENT_JS, ctx)
    const flush = async () => {
      for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r))
    }
    await flush()
    return {
      pcConfigs,
      signalBodies,
      state: () => fakeWindow.__DSH_PWA__,
      flush,
      runTimers: (onlyMs) => {
        for (const [id, timer] of [...timeouts.entries()]) {
          if (onlyMs !== undefined && timer.ms !== onlyMs) continue
          timeouts.delete(id)
          timer.fn()
        }
      },
    }
  }

  const icePayload = [
    { urls: 'turns:relay.example.test:5349?transport=tcp', username: 'u', credential: 'p' },
    { urls: 'stun:edge.example.test:19393', username: 'leak-u', credential: 'leak-p' },
    { urls: 'stun:[:::]:3478' },
    { urls: 'stun:host..com:3478' },
  ]
  const multi = await boot({
    iceFetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, iceServers: icePayload, stunServers: ['stun:edge.example.test:19393'] }),
    }),
  })
  assert.equal(multi.pcConfigs.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(multi.pcConfigs[0].iceServers)), [
    { urls: 'turns:relay.example.test:5349?transport=tcp', username: 'u', credential: 'p' },
    { urls: 'stun:edge.example.test:19393' },
  ])
  assert.equal(multi.signalBodies.length, 1)
  assert.equal('iceServers' in multi.signalBodies[0], false)
  const signalText = JSON.stringify(multi.signalBodies[0])
  assert.ok(!/turns?:|username|credential|leak-/.test(signalText))
  assert.deepEqual(multi.signalBodies[0].stunServers, ['stun:edge.example.test:19393'])

  const failedFetch = await boot({ iceFetch: async () => { throw new Error('offline') } })
  assert.equal(failedFetch.pcConfigs.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(failedFetch.pcConfigs[0].iceServers)), [{ urls: 'stun:fallback.example.test:19393' }])
  assert.equal('iceServers' in failedFetch.signalBodies[0], false)

  const timedOut = await boot({
    iceFetch: async (_url, init) => await new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }),
  })
  assert.equal(timedOut.pcConfigs.length, 0)
  timedOut.runTimers(3000)
  await timedOut.flush()
  assert.equal(timedOut.pcConfigs.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(timedOut.pcConfigs[0].iceServers)), [{ urls: 'stun:fallback.example.test:19393' }])

  for (const mode of ['pc', 'dc']) {
    const broken = await boot(mode === 'pc' ? { failPc: 1 } : { failDc: 1 })
    assert.equal(broken.pcConfigs.length, mode === 'pc' ? 0 : 1)
    assert.equal(broken.state().connectionState?.phase, 'road-b')
    assert.equal(broken.state().connectionState?.reason, 'pc-init-error')
    assert.ok(broken.state().directStats().iceRestarts >= 1)
    broken.runTimers(1000)
    await broken.flush()
    assert.equal(broken.pcConfigs.length, mode === 'pc' ? 1 : 2, `${mode} init failure must reset connecting for restart`)
    assert.equal(broken.state().directStats().mode, 'direct')
  }
})

test('KMN-41/M16 index wiring: HostedDirectBridge gets getIceServers and /pwa/direct/signal drops client iceServers', async (t) => {
  const index = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'index.js')).href)
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const { writePeerNetwork } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'state-store.js')).href)
  const originalHandleSignal = HostedDirectBridge.prototype.handleSignal
  const captured = []
  HostedDirectBridge.prototype.handleSignal = async function (input) {
    captured.push({
      input,
      getIceServers: typeof this.opts?.getIceServers === 'function' ? this.opts.getIceServers() : null,
    })
    if (input.offerSdp === 'session-cap-reached') {
      return { ok: false, reason: 'session-cap-reached' }
    }
    return { ok: true, sessionId: 'sess-ice-wiring', answerSdp: 'v=0', answerType: 'answer', candidates: [] }
  }
  const previousHome = process.env.DSH_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-direct-wiring-'))
  process.env.DSH_HOME = home
  const wsMagic = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
  const wsTextFrame = (obj) => {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8')
    const hdr = payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff])
    return Buffer.concat([hdr, payload])
  }
  let peerWsSocket = null
  const readyGw = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      ok: true,
      data: {
        enabled: true,
        mode: 'gateway-tls',
        status: 'ready',
        routeId: 'route-ice-wire',
        generation: 1,
        fqdn: 'ice-wire.example.test',
        publicUrl: 'https://ice-wire.example.test',
      },
    }))
  })
  readyGw.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}${wsMagic}`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    peerWsSocket = socket
    socket.write(wsTextFrame({ type: 'challenge', challengeHex: 'cc'.repeat(16) }))
    let sentWelcome = false
    socket.on('data', () => {
      if (sentWelcome) return
      sentWelcome = true
      socket.write(wsTextFrame({
        type: 'welcome',
        status: 'authorized',
        gatewayVersion: '0.2.14',
        wireCompatLevel: 2,
        peers: [],
        hostedPwa: { mode: 'gateway-tls', status: 'ready', reason: null, tlsMode: 'native' },
      }))
    })
  })
  await new Promise((resolve) => readyGw.listen(0, '127.0.0.1', resolve))
  const readyGwPort = readyGw.address().port
  const routes = []
  const effects = []
  const plugins = []
  const services = {
    logger: { warn() {}, info() {}, debug() {} },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    connection: { admit: () => ({ peer: {} }) },
  }
  const scoped = (deps, cb) => {
    if (!deps.every((dep) => services[dep] !== undefined)) return
    cb({
      get: (name) => services[name],
      reflect: { get: (name) => services[name] },
      inject: scoped,
      effect: (fn) => {
        const stop = fn()
        if (typeof stop === 'function') effects.push(stop)
        return stop
      },
      webServer: services.webServer,
      connection: services.connection,
    })
  }
  const ctx = {
    plugin: (module, config) => { plugins.push({ module, config }) },
    provide: () => () => {},
    on: () => () => {},
    inject: (deps, cb) => scoped(deps, cb),
    effect: (fn) => {
      const stop = fn()
      if (typeof stop === 'function') effects.push(stop)
    },
    get: (name) => services[name],
    reflect: { get: (name) => services[name] },
    logger: { warn() {}, info() {}, debug() {} },
  }
  t.after(async () => {
    HostedDirectBridge.prototype.handleSignal = originalHandleSignal
    for (const stop of effects) stop()
    if (peerWsSocket) peerWsSocket.destroy()
    readyGw.closeAllConnections?.()
    await new Promise((resolve) => readyGw.close(resolve))
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    fs.rmSync(home, { recursive: true, force: true })
  })
  writePeerNetwork(path.join(home, 'zen-remote-state.json'), {
    gatewayWsUrl: `ws://127.0.0.1:${readyGwPort}`,
    gatewayHttpOrigin: `http://127.0.0.1:${readyGwPort}`,
    networkId: 'aabb001122334455',
    joinKey: 'jk-wire',
    everAdmitted: true,
    joinedAt: Date.now(),
  })
  index.apply(ctx, { role: 'peer' })
  const route = routes.find((r) => r.path === '/_dsh/zen-remote/hosted')
  assert.ok(route, 'peer hosted control route mounted')
  const gateway = plugins.find((p) => p.module.name === 'dsh-zen-remote-gateway')
  assert.ok(gateway, 'gateway plugin recorded')
  const server = http.createServer((req, res) => { void route.handler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const iceServers = [{ urls: 'turns:relay.example.test:5349?transport=tcp', username: 'u', credential: 'p' }]
    let res
    await waitFor(async () => {
      res = await request(server.address().port, {
        method: 'POST',
        path: route.path + '/direct-signal',
        headers: { 'x-zen-remote-hosted-secret': gateway.config.hostedSecret },
        body: {
          deviceId: 'web',
          offerSdp: 'v=0',
          stunServers: ['stun:legacy.example.test:3478'],
          iceServers,
        },
      })
      return res.status === 200
    }, 'hosted direct bridge ready after welcome', 4000)
    assert.equal(res.status, 200)
    assert.equal(captured.length, 1)
    assert.equal('iceServers' in captured[0].input, false, 'client iceServers must not be forwarded to the bridge')
    assert.ok(!JSON.stringify(captured[0].input).includes('relay.example.test'))
    assert.deepEqual(captured[0].input.stunServers, ['stun:legacy.example.test:3478'])
    assert.deepEqual(captured[0].getIceServers, [], 'getIceServers is wired from the active hosted manager assignment')

    const capRes = await request(server.address().port, {
      method: 'POST',
      path: route.path + '/direct-signal',
      headers: { 'x-zen-remote-hosted-secret': gateway.config.hostedSecret },
      body: { deviceId: 'web', offerSdp: 'session-cap-reached' },
    })
    assert.equal(capRes.status, 503, 'session-cap-reached must be retryable HTTP 503')
    assert.deepEqual(JSON.parse(capRes.body), { ok: false, reason: 'session-cap-reached' })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('HostedDirectBridge diagnostics: one telemetry error per signaling failure, closed-enum signalFailures, late candidates, and dc/pc counters', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const { HOSTED_DIRECT_SIGNAL_FAILURE_REASONS } = await import(DIRECT_URL)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const telemetry = []
  const logs = []
  const harness = createMockNdcHarness()
  const BasePeerConnection = harness.ndc.PeerConnection
  harness.ndc.PeerConnection = class extends BasePeerConnection {
    setRemoteDescription(sdp) {
      if (sdp === 'BAD_SDP') throw new Error('invalid sdp: v=0 o=- 4611731400430051336 2 IN IP4 127.0.0.1')
      // Answer plus the host candidate only: gathering never reaches
      // 'complete', so the budget expiry is decided by the mocked clock and
      // never by a race between two real timers.
      queueMicrotask(() => {
        if (this.closed) return
        this._onLocalDescription?.('v=0\r\na=answer', 'answer')
        this._onLocalCandidate?.('candidate:1 1 udp 1 192.168.1.5 50000 typ host', '0')
      })
    }
  }

  const bridge = new HostedDirectBridge({
    getTargetPort: () => 8080,
    gatherTimeoutMs: 20,
    loadNdc: async () => harness.ndc,
    onLog: (m) => logs.push(m),
    onTelemetryError: (ev) => telemetry.push(ev.errorCode),
  })
  try {
    // 1. Missing offerSdp -> one failure event.
    const badOffer = await signalAndDrain(bridge, { deviceId: 'dev-1', offerSdp: '' }, t)
    assert.equal(badOffer.ok, false)
    assert.equal(badOffer.reason, 'missing-offer')
    assert.deepEqual(telemetry, ['webrtc_signal_failed'], 'a missing offer reports exactly one event')
    telemetry.length = 0

    // 2. An unparsable offer reports invalid-offer; the thrown message becomes
    //    neither the response reason nor a diagnostics key.
    const badSdp = await signalAndDrain(bridge, { deviceId: 'dev-1', offerSdp: 'BAD_SDP' }, t)
    assert.equal(badSdp.ok, false)
    assert.equal(badSdp.reason, 'invalid-offer')
    assert.deepEqual(telemetry, ['webrtc_signal_failed'], 'an unparsable offer reports exactly one event')
    telemetry.length = 0

    // 3. Gathering never completes inside the budget: the answer ships with
    //    the host candidate and stays silent while the session can still open.
    const res = await signalAndDrain(bridge, { deviceId: 'dev-2', offerSdp: 'v=0' }, t)
    assert.equal(res.ok, true)
    assert.equal(res.candidates.length, 1, 'the response carries only the candidate gathered before the cutoff')
    assert.deepEqual(telemetry, [], 'gathering timeout with answer does not eagerly emit webrtc_ice_timeout')

    // Late srflx/relay candidates are counted after settlement without
    // reopening the response or emitting anything.
    const pc = harness.peers[harness.peers.length - 1]
    pc._onLocalCandidate?.('candidate:2 1 udp 1686052607 203.0.113.10 50001 typ srflx raddr 192.168.1.5 rport 50000', '0')
    pc._onLocalCandidate?.('candidate:3 1 udp 41885439 198.51.100.20 50002 typ relay raddr 203.0.113.10 rport 50001', '0')
    pc._onGatheringStateChange?.('complete')
    assert.deepEqual(telemetry, [], 'late candidates emit nothing')

    // dc.onError reports once; dc.onClosed is a normal teardown (screen lock,
    // tab close, idle) and must only move the diagnostic counter.
    const dc = new harness.MockDc('zr-direct-v1', true)
    pc.emitDataChannel(dc)
    dc.emitError('sctp-reset')
    assert.deepEqual(telemetry, ['webrtc_dc_error'], 'a datachannel error reports exactly one event')
    telemetry.length = 0
    dc.emitClosed()
    assert.deepEqual(telemetry, [], 'a normal datachannel close reports nothing')
    pc.emitState('failed')
    assert.deepEqual(
      telemetry,
      [],
      'the session already reported its terminal datachannel error, so a following PC failure stays silent',
    )
    pc.emitState('closed')
    assert.deepEqual(telemetry, [], 'a closed peer connection reports nothing')

    const st = bridge.stats()
    assert.equal(st.signalAttempts, 3)
    assert.equal(st.signalSucceeded, 1)
    assert.deepEqual(st.signalFailures, { 'missing-offer': 1, 'invalid-offer': 1 })
    for (const key of Object.keys(st.signalFailures)) {
      assert.ok(HOSTED_DIRECT_SIGNAL_FAILURE_REASONS.includes(key), `signalFailures key ${key} must be in the closed enum`)
    }
    assert.ok(!JSON.stringify(st.signalFailures).includes('invalid sdp'), 'raw err.message never reaches diagnostics')
    assert.equal(st.gatherTimeouts, 1)
    assert.equal(st.candidatesByType.host, 1)
    assert.equal(st.candidatesByType.srflx, 1)
    assert.equal(st.candidatesByType.relay, 1)
    assert.equal(st.dcErrors, 1)
    assert.equal(st.dcClosed, 1)
    assert.equal(st.pcFailed, 1)
    assert.equal(st.pcClosed, 1)
    assert.ok(logs.some((l) => l.includes('dc error')))
    assert.ok(logs.some((l) => l.includes('dc closed')))
  } finally {
    bridge.close()
  }
})

test('HostedDirectBridge isolates remote candidate errors per candidate and records sanitized diagnostics', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const telemetry = []
  const logs = []
  const addedCandidates = []
  const harness = createMockNdcHarness()
  const BasePeerConnection = harness.ndc.PeerConnection
  harness.ndc.PeerConnection = class extends BasePeerConnection {
    setRemoteDescription(sdp, type) {
      if (sdp === 'BAD_SDP') throw new Error('invalid sdp payload')
      super.setRemoteDescription(sdp, type)
    }
    addRemoteCandidate(candidate, mid) {
      if (candidate.includes('malformed')) {
        throw new Error('libdatachannel error while adding remote candidate: Invalid candidate format 203.0.113.99')
      }
      addedCandidates.push({ candidate, mid })
    }
  }

  const bridge = new HostedDirectBridge({
    getTargetPort: () => 8080,
    gatherTimeoutMs: 150,
    loadNdc: async () => harness.ndc,
    onLog: (m) => logs.push(m),
    onTelemetryError: (ev) => telemetry.push(ev.errorCode),
  })
  try {
    // 1. Mixed malformed and valid candidates: valid candidates before and after
    //    the malformed ones are still added, and handshake succeeds.
    const validFirst = 'candidate:1 1 udp 2122260223 192.0.2.10 50000 typ host'
    const malformedFirst = 'candidate:malformed-1 203.0.113.99 garbage'
    const validSecond = 'candidate:2 1 udp 1686052607 198.51.100.20 50001 typ srflx'
    const malformedSecond = 'candidate:malformed-2 203.0.113.99 garbage'
    const validThird = 'candidate:3 1 udp 41885439 198.51.100.30 50002 typ relay'

    const mixedRes = await signalAndDrain(bridge, {
      deviceId: 'dev-mixed',
      offerSdp: 'v=0',
      candidates: [
        { candidate: validFirst, sdpMid: '0' },
        { candidate: malformedFirst, sdpMid: '0' },
        { candidate: validSecond, sdpMid: '1' },
        { candidate: malformedSecond },
        { candidate: validThird },
      ],
    }, t)
    assert.equal(mixedRes.ok, true, 'mixed candidate list must still complete handshake')
    assert.deepEqual(addedCandidates, [
      { candidate: validFirst, mid: '0' },
      { candidate: validSecond, mid: '1' },
      { candidate: validThird, mid: '0' },
    ], 'all valid candidates must still be added around malformed candidates')
    assert.equal(bridge.stats().remoteCandidateErrors, 2)
    assert.deepEqual(telemetry, [], 'remote candidate errors must not emit webrtc_signal_failed')

    // Diagnostics and logs must not leak raw error text, candidate strings, or IPs.
    const serializedStats = JSON.stringify(bridge.stats())
    const serializedLogs = JSON.stringify(logs)
    for (const secret of ['Invalid candidate format', 'libdatachannel', 'malformed', '203.0.113.99']) {
      assert.ok(!serializedStats.includes(secret), `stats must not leak ${secret}`)
      assert.ok(!serializedLogs.includes(secret), `logs must not leak ${secret}`)
    }
    assert.equal(
      logs.filter((l) => l.startsWith('remote candidate error session=')).length,
      2,
      'each remote candidate error emits a sanitized log with short session id and count',
    )

    // Subsequent real DC error on the same session still emits terminal telemetry,
    // confirming remote candidate errors left session.telemetryEmitted untouched.
    const mixedPc = harness.peers[harness.peers.length - 1]
    const dc = new harness.MockDc('zr-direct-v1', true)
    mixedPc.emitDataChannel(dc)
    dc.emitError('sctp-reset')
    assert.deepEqual(telemetry, ['webrtc_dc_error'], 'real terminal error after candidate errors still reports once')
    telemetry.length = 0

    // 2. All remote candidates fail: handshake still returns ok: true (not invalid-offer).
    const allBadRes = await signalAndDrain(bridge, {
      deviceId: 'dev-all-bad',
      offerSdp: 'v=0',
      candidates: [
        { candidate: 'candidate:malformed-a 203.0.113.99', sdpMid: '0' },
        { candidate: 'candidate:malformed-b 203.0.113.99', sdpMid: '0' },
      ],
    }, t)
    assert.equal(allBadRes.ok, true, 'all-malformed candidate list must not return invalid-offer')
    assert.equal(bridge.stats().remoteCandidateErrors, 4)
    assert.deepEqual(telemetry, [], 'all-malformed candidates must not emit webrtc_signal_failed')

    // 3. setRemoteDescription failure still returns invalid-offer and emits
    //    webrtc_signal_failed once without incrementing remoteCandidateErrors.
    const badOfferRes = await signalAndDrain(bridge, {
      deviceId: 'dev-bad-sdp',
      offerSdp: 'BAD_SDP',
      candidates: [{ candidate: validFirst, sdpMid: '0' }],
    }, t)
    assert.equal(badOfferRes.ok, false)
    assert.equal(badOfferRes.reason, 'invalid-offer')
    assert.deepEqual(telemetry, ['webrtc_signal_failed'])
    assert.equal(bridge.stats().remoteCandidateErrors, 4)
    assert.equal(bridge.stats().signalFailures['invalid-offer'], 1)
  } finally {
    bridge.close()
  }
})

test('HostedDirectBridge telemetry guards: gathering-phase failures emit once, clean DC close and late capacity callbacks emit nothing, constructor failure is normalized', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  cleanup.add(() => t.mock.timers.reset())
  const telemetry = []
  const harness = createMockNdcHarness()
  const BasePeerConnection = harness.ndc.PeerConnection
  let onRemote = null
  harness.ndc.PeerConnection = class extends BasePeerConnection {
    setRemoteDescription(sdp, type) {
      onRemote?.(this)
      return super.setRemoteDescription(sdp, type)
    }
  }

  const bridge = new HostedDirectBridge({
    getTargetPort: () => 8080,
    gatherTimeoutMs: 150,
    loadNdc: async () => harness.ndc,
    onTelemetryError: (ev) => telemetry.push(ev.errorCode),
  })
  cleanup.add(() => bridge.close())

  const runSignal = async (input) => {
    const pending = bridge.handleSignal(input)
    await flushMicrotasks()
    t.mock.timers.tick(50)
    return await pending
  }

  try {
    // (a) PC fails while ICE gathering is still pending: the terminal PC error
    // owns the session's single event; no trailing webrtc_signal_failed.
    onRemote = (pc) => pc.emitState('failed')
    const resA = await runSignal({ deviceId: 'dev-pc-fail', offerSdp: 'v=0' })
    assert.equal(resA.ok, false)
    assert.equal(resA.reason, 'session-closed')
    assert.deepEqual(telemetry, ['webrtc_ice_failed'], 'PC failure during gathering reports exactly one event')
    telemetry.length = 0

    // (b) DC errors while gathering: likewise strictly one event.
    onRemote = (pc) => {
      const dc = new harness.MockDc('zr-direct-v1', true)
      pc.emitDataChannel(dc)
      dc.emitError('sctp-reset')
    }
    const resB = await runSignal({ deviceId: 'dev-dc-error', offerSdp: 'v=0' })
    assert.equal(resB.ok, false)
    assert.equal(resB.reason, 'session-closed')
    assert.deepEqual(telemetry, ['webrtc_dc_error'], 'DC error during gathering reports exactly one event')
    telemetry.length = 0

    // (c) DC closes cleanly while gathering (screen lock, tab close, idle): no
    // error event at all.
    onRemote = (pc) => {
      const dc = new harness.MockDc('zr-direct-v1', true)
      pc.emitDataChannel(dc)
      dc.emitClosed()
    }
    const resC = await runSignal({ deviceId: 'dev-dc-close', offerSdp: 'v=0' })
    assert.equal(resC.ok, false)
    assert.equal(resC.reason, 'session-closed')
    assert.deepEqual(telemetry, [], 'a clean DC close during gathering reports nothing')
    assert.equal(bridge.stats().signalFailures['session-closed'], 3)

    // (d) Capacity-rejected session: later PC/DC callbacks on the discarded
    // session must not emit telemetry or move counters.
    onRemote = null
    const capHarness = createMockNdcHarness()
    const CapBase = capHarness.ndc.PeerConnection
    let latePc = null
    let capHook = null
    capHarness.ndc.PeerConnection = class extends CapBase {
      setRemoteDescription(sdp, type) {
        capHook?.(this)
        return super.setRemoteDescription(sdp, type)
      }
    }
    const capTelemetry = []
    const capBridge = new HostedDirectBridge({
      getTargetPort: () => 8080,
      gatherTimeoutMs: 150,
      maxSessions: 1,
      maxSessionsPerDevice: 2,
      loadNdc: async () => capHarness.ndc,
      onTelemetryError: (ev) => capTelemetry.push(ev.errorCode),
    })
    cleanup.add(() => capBridge.close())
    const firstPending = capBridge.handleSignal({ deviceId: 'dev-holder', offerSdp: 'v=0' })
    await flushMicrotasks()
    t.mock.timers.tick(50)
    const firstResult = await firstPending
    assert.equal(firstResult.ok, true)
    const holderPc = capHarness.peers[capHarness.peers.length - 1]
    const holderDc = new capHarness.MockDc('zr-direct-v1', true)
    holderPc.emitDataChannel(holderDc)

    capHook = (pc) => { latePc = pc }
    const capped = await capBridge.handleSignal({ deviceId: 'dev-over-cap', offerSdp: 'v=0' })
    assert.equal(capped.ok, false)
    assert.equal(capped.reason, 'session-cap-reached')
    assert.deepEqual(capTelemetry, [], 'no telemetry before the late callbacks')
    const before = capBridge.stats()
    // Discarded session: its registered pc callback must stay silent.
    latePc.emitDataChannel(new capHarness.MockDc('zr-direct-v1', true))
    latePc.emitState('failed')
    // Closed live session: its registered dc callbacks must stay silent too.
    assert.equal(capBridge.revokeDevice('dev-holder'), 1)
    holderDc.emitError('late-sctp-reset')
    holderDc.emitClosed()
    await flushMicrotasks()
    assert.deepEqual(capTelemetry, [], 'late callbacks on discarded or closed sessions emit nothing')
    assert.equal(capBridge.stats().pcFailed, before.pcFailed, 'late PC failure does not move counters')
    assert.equal(capBridge.stats().dcErrors, before.dcErrors, 'late DC error does not move counters')
    assert.equal(capBridge.stats().dcClosed, before.dcClosed, 'late DC close does not move counters')

    // (e) PeerConnection constructor throws: normalized closed-enum response,
    // recorded failure, exactly one telemetry error.
    const throwTelemetry = []
    const throwBridge = new HostedDirectBridge({
      getTargetPort: () => 8080,
      gatherTimeoutMs: 150,
      loadNdc: async () => ({
        PeerConnection: class {
          constructor() {
            throw new Error('ndc init exploded: 192.0.2.4:3300')
          }
        },
      }),
      onTelemetryError: (ev) => throwTelemetry.push(ev.errorCode),
    })
    cleanup.add(() => throwBridge.close())
    const resE = await throwBridge.handleSignal({ deviceId: 'dev-ctor', offerSdp: 'v=0' })
    assert.deepEqual(resE, { ok: false, reason: 'pc-init-failed' })
    assert.equal(throwBridge.stats().signalFailures['pc-init-failed'], 1)
    assert.deepEqual(throwTelemetry, ['webrtc_signal_failed'], 'constructor failure reports exactly one event')
    assert.ok(!JSON.stringify(throwBridge.stats()).includes('192.0.2.4'), 'raw constructor message never reaches diagnostics')
  } finally {
    bridge.close()
  }
})

test('HostedDirectBridge: arbitrary signaling errors collapse into bounded closed-enum keys, and session-cap rejection emits no telemetry', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const { HOSTED_DIRECT_SIGNAL_FAILURE_REASONS } = await import(DIRECT_URL)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const telemetry = []
  const harness = createMockNdcHarness()
  const BasePeerConnection = harness.ndc.PeerConnection
  let throwSeq = 0
  harness.ndc.PeerConnection = class extends BasePeerConnection {
    setRemoteDescription(sdp) {
      if (sdp.startsWith('THROW')) {
        throwSeq += 1
        // Every rejected offer carries a unique, unbounded message.
        throw new Error(`peer rejected sdp ${throwSeq} ${'x'.repeat(256)}`)
      }
      return super.setRemoteDescription(sdp)
    }
  }

  const bridge = new HostedDirectBridge({
    getTargetPort: () => 8080,
    gatherTimeoutMs: 20,
    maxSessions: 1,
    maxSessionsPerDevice: 2,
    loadNdc: async () => harness.ndc,
    onTelemetryError: (ev) => telemetry.push(ev.errorCode),
  })
  try {
    for (let i = 0; i < 40; i += 1) {
      const out = await bridge.handleSignal({ deviceId: 'dev-many', offerSdp: `THROW-${i}` })
      assert.equal(out.reason, 'invalid-offer')
    }
    const st = bridge.stats()
    assert.deepEqual(Object.keys(st.signalFailures), ['invalid-offer'], 'unique external messages cannot grow the map')
    for (const key of Object.keys(st.signalFailures)) {
      assert.ok(HOSTED_DIRECT_SIGNAL_FAILURE_REASONS.includes(key), `signalFailures key ${key} must be in the closed enum`)
    }
    assert.ok(telemetry.length > 0 && telemetry.every((code) => code === 'webrtc_signal_failed'))
    telemetry.length = 0

    // A healthy session fills the global cap; the next signal for another
    // device is an expected capacity rejection, not an error.
    const first = await signalAndDrain(bridge, { deviceId: 'dev-a', offerSdp: 'v=0' }, t)
    assert.equal(first.ok, true)
    const firstPc = harness.peers[harness.peers.length - 1]
    firstPc.emitDataChannel(new harness.MockDc('zr-direct-v1', true))
    telemetry.length = 0

    const capped = await signalAndDrain(bridge, { deviceId: 'dev-b', offerSdp: 'v=0' }, t)
    assert.equal(capped.ok, false)
    assert.equal(capped.reason, 'session-cap-reached')
    assert.deepEqual(telemetry, [], 'session-cap-reached is an expected rejection and emits nothing')
    assert.equal(bridge.stats().signalFailures['session-cap-reached'], undefined)
  } finally {
    bridge.close()
  }
})

test('pwa/direct-client.js diagnostics: failure reasons, ice-config-fallback, addIceCandidate error count, and getStats() selected candidate pair type', async () => {
  const diags = []
  let iceShouldFail = true
  let signalMode = 'http-502'

  class DiagFakePC {
    constructor(cfg) {
      this.cfg = cfg
      this.connectionState = 'new'
      this.iceConnectionState = 'new'
      this.iceGatheringState = 'new'
      this._dc = null
    }
    createDataChannel(label) {
      const dc = {
        label,
        readyState: 'connecting',
        bufferedAmount: 0,
        send: () => {},
        close: () => { dc.readyState = 'closed' },
      }
      this._dc = dc
      return dc
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
    async setLocalDescription(desc) {
      this.localDescription = desc
      this.iceGatheringState = 'complete'
      queueMicrotask(() => { this.onicegatheringstatechange?.() })
    }
    async setRemoteDescription(desc) { this.remoteDescription = desc }
    async addIceCandidate() {
      throw new Error('bad candidate')
    }
    async getStats() {
      return new Map([
        ['cp-1', {
          id: 'cp-1',
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          localCandidateId: 'lc-1',
          remoteCandidateId: 'rc-1',
        }],
        ['lc-1', { id: 'lc-1', type: 'local-candidate', candidateType: 'srflx' }],
        ['rc-1', { id: 'rc-1', type: 'remote-candidate', candidateType: 'relay' }],
      ])
    }
    close() { this.connectionState = 'closed' }
  }

  let latestPc = null
  const TrackedPC = class extends DiagFakePC {
    constructor(cfg) {
      super(cfg)
      latestPc = this
    }
  }

  let timerSeq = 0
  const timeouts = new Map()
  const intervals = new Map()
  const fakeWindow = {
    location: { origin: 'https://demo.zr.local', protocol: 'https:', host: 'demo.zr.local', hostname: 'demo.zr.local' },
    RTCPeerConnection: TrackedPC,
    __DSH_PWA_BOOT__: { hosted: true, direct: true },
    __DSH_PWA__: {
      hosted: true,
      diag: (ev, detail) => diags.push({ ev, detail }),
      connectionState: { mode: 'road-b' },
    },
    WebSocket: class FakeWS { constructor() {} },
    fetch: async (url) => {
      const u = String(url)
      if (u.includes('/pwa/direct/ice')) {
        if (iceShouldFail) return { ok: false, status: 503, json: async () => ({}) }
        return { ok: true, status: 200, json: async () => ({ ok: true, iceServers: [{ urls: 'stun:stun.example.test:3478' }] }) }
      }
      if (u.includes('/pwa/direct/signal')) {
        if (signalMode === 'http-502') {
          return { ok: false, status: 502, json: async () => ({ ok: false, reason: 'bad-gateway' }) }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            sessionId: 'sess-1',
            answerSdp: 'v=0\r\n',
            answerType: 'answer',
            candidates: [{ candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host', mid: '0' }],
          }),
        }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    },
    addEventListener: () => {},
  }
  const ctx = vm.createContext({
    window: fakeWindow,
    document: { visibilityState: 'visible', addEventListener: () => {} },
    RTCPeerConnection: TrackedPC,
    Headers: globalThis.Headers,
    ReadableStream: globalThis.ReadableStream,
    Response: globalThis.Response,
    URL,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    Map,
    Date,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setInterval: (fn, ms) => { const id = ++timerSeq; intervals.set(id, { fn, ms }); return id },
    clearInterval: (id) => intervals.delete(id),
    setTimeout: (fn, ms) => { const id = ++timerSeq; timeouts.set(id, { fn, ms }); return id },
    clearTimeout: (id) => timeouts.delete(id),
  })
  vm.runInContext(DIRECT_CLIENT_JS, ctx)
  const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)) }
  await flush()

  const st1 = fakeWindow.__DSH_PWA__.directStats()
  assert.ok(st1.iceConfigFallbacks >= 1, 'records ice-config-fallback when /pwa/direct/ice fails')
  assert.equal(st1.lastFailureReason, 'other', 'an unknown server reason folds into the closed vocabulary')
  assert.ok(st1.failureCounts['other'] >= 1)
  assert.ok(st1.failureCounts['ice-config-fallback'] >= 1)
  assert.ok(!JSON.stringify(st1).includes('bad-gateway'), 'raw server reason never reaches diagnostics')
  assert.ok(diags.some((d) => d.ev === 'rtc-ice-config-fallback'))

  // Now allow /pwa/direct/ice and /pwa/direct/signal to succeed, trigger dc.onopen -> inspect getStats()
  iceShouldFail = false
  signalMode = 'ok'
  for (const [id, t] of [...timeouts.entries()]) { timeouts.delete(id); t.fn() }
  await flush()
  assert.ok(latestPc && latestPc._dc, 'second RTCPeerConnection created')
  latestPc._dc.readyState = 'open'
  latestPc._dc.onopen?.()
  await flush()

  const st2 = fakeWindow.__DSH_PWA__.directStats()
  assert.equal(st2.mode, 'direct')
  assert.ok(st2.addIceCandidateErrors >= 1, 'counts addIceCandidate errors')
  assert.equal(st2.selectedCandidatePairType, 'srflx/relay')
  assert.equal(st2.localCandidateType, 'srflx')
  assert.equal(st2.remoteCandidateType, 'relay')
})

test('direct-client.js allowlists: arbitrary signaling reasons and getStats() candidate types fold into closed vocabularies', async () => {
  const diags = []
  const h = createDirectClientHarness({
    signalResponder: () => ({
      ok: false,
      status: 502,
      body: { ok: false, reason: 'server exploded 192.168.1.9 token=abc' },
    }),
  })
  h.fakeWindow.__DSH_PWA__.diag = (ev, detail) => diags.push({ ev, detail })
  await h.boot()
  const st = h.fakeWindow.__DSH_PWA__.directStats()
  assert.equal(st.lastFailureReason, 'other', 'unknown server reason maps to other')
  assert.deepEqual(JSON.parse(JSON.stringify(st.failureCounts)), { other: 1 })
  assert.equal(h.fakeWindow.__DSH_PWA__.connectionState.reason, 'other', 'connection state reason is sanitized too')
  assert.ok(!JSON.stringify(st).includes('exploded'), 'raw server reason never reaches directStats')
  assert.ok(!JSON.stringify(h.fakeWindow.__DSH_PWA__.connectionState).includes('exploded'))
  assert.ok(diags.some((d) => d.ev === 'rtc-road-b' && d.detail === 'other'))
  assert.ok(diags.some((d) => d.ev === 'rtc-connecting' && d.detail === 'boot'), 'internal phase hints stay allowlisted')
  assert.ok(diags.every((d) => !String(d.detail).includes('exploded')))

  const h2 = createDirectClientHarness({
    getStats: () => new Map([
      ['cp', { id: 'cp', type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'lc', remoteCandidateId: 'rc' }],
      ['lc', { id: 'lc', type: 'local-candidate', candidateType: 'host-<script>alert(1)</script>' }],
      ['rc', { id: 'rc', type: 'remote-candidate', candidateType: 'relay' }],
    ]),
  })
  await h2.boot()
  await h2.flush()
  const st2 = h2.fakeWindow.__DSH_PWA__.directStats()
  assert.equal(st2.localCandidateType, 'unknown', 'arbitrary getStats() candidate type maps to unknown')
  assert.equal(st2.remoteCandidateType, 'relay')
  assert.equal(st2.selectedCandidatePairType, 'unknown/relay')
  assert.ok(!JSON.stringify(st2).includes('script'), 'raw candidate type never reaches directStats')
})

test('direct-client.js failure accounting: settled timeout guard, aborted body read, reserved other slot, and lifecycle exclusions', async () => {
  // 1. Timeout aborting the ICE config fetch must count one fallback, not two.
  const h1 = createDirectClientHarness({
    iceResponder: (init) => new Promise((_, reject) => {
      const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      if (init?.signal?.aborted) { fail(); return }
      init?.signal?.addEventListener('abort', fail, { once: true })
    }),
  })
  await h1.boot()
  const iceTimer = h1.timeoutByMs(3000)
  assert.ok(iceTimer, 'ice config watchdog armed')
  h1.fireTimer(iceTimer)
  await h1.flush()
  const st1 = h1.fakeWindow.__DSH_PWA__.directStats()
  assert.equal(st1.iceConfigFallbacks, 1, 'aborted fetch and its timeout share one fallback count')
  assert.equal(st1.failureCounts['ice-config-fallback'], 1)

  // 2. An HTTP 200 body read aborted by the signal watchdog is a timeout, not
  //    a parse error.
  const h2 = createDirectClientHarness({
    signalResponder: () => ({ ok: true, status: 200, abortableBody: true, body: {} }),
  })
  await h2.boot()
  const signalTimer = h2.timeoutByMs(8000)
  assert.ok(signalTimer, 'signal watchdog armed')
  h2.fireTimer(signalTimer)
  await h2.flush()
  const st2 = h2.fakeWindow.__DSH_PWA__.directStats()
  assert.equal(st2.lastFailureReason, 'signal-timeout')
  assert.equal(st2.failureCounts['signal-timeout'], 1)
  assert.equal(st2.failureCounts['signal-parse-error'], undefined)

  // 3. Page visibility hide/resume are lifecycle transitions, not failures.
  const h3 = createDirectClientHarness()
  await h3.boot()
  h3.document.visibilityState = 'hidden'
  h3.docListeners.get('visibilitychange')()
  const release = h3.timeoutByMs(5000)
  assert.ok(release, 'hidden release timer armed')
  h3.fireTimer(release)
  await h3.flush()
  assert.equal(h3.fakeWindow.__DSH_PWA__.connectionState.reason, 'visibility-hidden')
  assert.equal(Object.keys(h3.fakeWindow.__DSH_PWA__.directStats().failureCounts).length, 0, 'visibility hide is not a failure')
  h3.document.visibilityState = 'visible'
  h3.docListeners.get('visibilitychange')()
  await h3.flush()
  const resumeReconnect = h3.timeoutByMs(0)
  if (resumeReconnect) {
    h3.fireTimer(resumeReconnect)
    await h3.flush()
  }
  assert.equal(Object.keys(h3.fakeWindow.__DSH_PWA__.directStats().failureCounts).length, 0, 'visibility resume is not a failure')

  // 4. A capacity rejection is expected; it never enters failureCounts.
  const h4 = createDirectClientHarness({
    signalResponder: () => ({ ok: false, status: 503, body: { ok: false, reason: 'session-cap-reached' } }),
  })
  await h4.boot()
  assert.equal(h4.fakeWindow.__DSH_PWA__.connectionState.reason, 'session-cap-reached')
  assert.equal(Object.keys(h4.fakeWindow.__DSH_PWA__.directStats().failureCounts).length, 0, 'capacity rejection is not a failure')
  assert.equal(h4.fakeWindow.__DSH_PWA__.directStats().lastFailureReason, null)

  // 5. Named keys stop at MAX_FAILURE_REASON_KEYS - 1 so the reserved 'other'
  //    slot keeps the total bounded at 16.
  const allowlisted = [
    'missing-offer', 'invalid-offer', 'pc-init-failed', 'bridge-closed', 'revoked', 'device-revoked',
    'session-closed', 'answer-timeout', 'no-answer', 'signal-error', 'sdp-offer-error', 'sdp-answer-error',
    'signal-timeout', 'signal-network-error', 'signal-parse-error', 'dc-error', 'dc-closed', 'pc-failed',
  ]
  let idx = 0
  const h5 = createDirectClientHarness({
    signalResponder: () => {
      const reason = allowlisted[Math.min(idx, allowlisted.length - 1)]
      idx += 1
      return { ok: false, status: 400, body: { ok: false, reason } }
    },
  })
  await h5.boot()
  for (let i = 1; i < allowlisted.length; i += 1) {
    const pending = [...h5.timeouts.entries()].sort((a, b) => a[1].ms - b[1].ms)
    assert.ok(pending.length > 0, `reconnect timer for cycle ${i}`)
    const [id, reconnect] = pending[0]
    h5.timeouts.delete(id)
    reconnect.fn()
    await h5.flush()
  }
  const st5 = h5.fakeWindow.__DSH_PWA__.directStats()
  const keys = Object.keys(st5.failureCounts)
  assert.ok(keys.length <= 16, `failureCounts keys bounded at 16, got ${keys.length}`)
  assert.ok(keys.filter((k) => k !== 'other').length <= 15, 'named keys bounded at 15')
  assert.ok(st5.failureCounts.other >= 1, 'overflow lands in the reserved other slot')
  assert.equal(st5.lastFailureReason, 'other')
})

test('pwa/inject.js diagnostics: sliding-window rate limit + ring buffer keep late rtc-* events visible after 30 general events', async () => {
  const INJECT_JS = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const posted = []
  let fakeNow = 1_700_000_000_000
  const FakeDate = class extends Date {
    constructor(...args) { super(...(args.length ? args : [fakeNow])) }
    static now() { return fakeNow }
  }

  const fakeEl = () => ({
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, contains() { return false } },
    setAttribute() {},
    getAttribute() { return null },
    appendChild() {},
    remove() {},
    addEventListener() {},
    querySelector() { return null },
    querySelectorAll() { return [] },
    getBoundingClientRect() { return { width: 390, height: 844 } },
    childElementCount: 1,
    innerText: 'Home',
  })

  const fakeWindow = {
    location: { origin: 'https://demo.zr.local', pathname: '/', search: '', hash: '', href: 'https://demo.zr.local/' },
    navigator: { userAgent: 'TestAgent', standalone: false },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    localStorage: { getItem() { return null }, setItem() {}, removeItem() {} },
    sessionStorage: { getItem() { return null }, setItem() {}, removeItem() {} },
    __DSH_PWA_BOOT__: { build: 'test', hosted: true },
    fetch: async (url, init) => {
      if (String(url) === '/pwa/diag' && init?.body) {
        posted.push(JSON.parse(init.body))
      }
      return { ok: true, status: 200, json: async () => ({}) }
    },
  }
  const fakeDoc = {
    readyState: 'complete',
    visibilityState: 'visible',
    head: fakeEl(),
    body: fakeEl(),
    documentElement: fakeEl(),
    createElement: () => fakeEl(),
    getElementById: () => fakeEl(),
    querySelector: () => fakeEl(),
    querySelectorAll: () => [],
    addEventListener() {},
  }
  const ctx = vm.createContext({
    window: fakeWindow,
    document: fakeDoc,
    navigator: fakeWindow.navigator,
    localStorage: fakeWindow.localStorage,
    sessionStorage: fakeWindow.sessionStorage,
    URL,
    Date: FakeDate,
    MutationObserver: class { observe() {} disconnect() {} },
    fetch: fakeWindow.fetch,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
  })
  vm.runInContext(INJECT_JS, ctx)

  assert.equal(typeof fakeWindow.__DSH_PWA__.diag, 'function')
  assert.equal(typeof fakeWindow.__DSH_PWA__.diagHistory, 'function')

  // Clear any boot diag posted during script init
  posted.length = 0

  // Emit 30 general events in the same window -> capped at 25 network posts
  for (let i = 0; i < 30; i++) {
    fakeWindow.__DSH_PWA__.diag('boot', 'interactive')
  }
  const generalPosted = posted.filter((p) => p.ev === 'boot' && p.detail === 'interactive')
  assert.ok(generalPosted.length <= 25, 'general events rate-limited to <=25 per 60s window')

  // Late rtc-* transitions MUST still be sent to /pwa/diag despite general bucket saturation
  const rtcEvents = ['rtc-connecting', 'rtc-direct', 'rtc-road-b', 'rtc-reconnecting', 'rtc-ice-config-fallback']
  const rtcDetails = ['boot', 'channel-open', 'visibility-hidden', 'ice-restart', 'timeout']
  rtcEvents.forEach((ev, i) => fakeWindow.__DSH_PWA__.diag(ev, rtcDetails[i]))
  const rtcPosted = posted.filter((p) => p.ev.startsWith('rtc-')).map((p) => p.ev)
  assert.deepEqual(rtcPosted, rtcEvents, 'all late rtc-* events remain visible after 30 general events')

  // Arbitrary events, details, and modes are mapped to the closed vocabulary.
  fakeWindow.__DSH_PWA__.diag('evil-event', '192.168.1.9 secret-token')
  const sanitized = fakeWindow.__DSH_PWA__.diagHistory().at(-1)
  assert.equal(sanitized.ev, 'other', 'unknown event names map to other')
  assert.equal(sanitized.detail, 'other', 'unknown details map to other')
  assert.ok(!JSON.stringify(fakeWindow.__DSH_PWA__.diagHistory()).includes('secret-token'))
  assert.ok(!JSON.stringify(posted).includes('192.168.1.9'))

  // Advance sliding window by 61s -> general events resume sending
  fakeNow += 61_000
  fakeWindow.__DSH_PWA__.diag('boot', 'retry')
  assert.ok(posted.some((p) => p.ev === 'boot' && p.detail === 'retry'), 'sliding window allows new general events after 60s')

  // Emit 60 more events -> diagHistory() stays bounded at 50 entries
  for (let i = 0; i < 60; i++) {
    fakeWindow.__DSH_PWA__.diag('boot', '')
  }
  const hist = fakeWindow.__DSH_PWA__.diagHistory()
  assert.equal(hist.length, 50, 'diagHistory() ring buffer bounded at 50 entries')
  assert.equal(hist[hist.length - 1].ev, 'boot')
  for (const entry of hist) {
    assert.ok(entry.ev === 'boot' || entry.ev === 'other', `diagHistory event ${entry.ev} must be allowlisted`)
  }

  // Once authLost is set, reportPwaDiag still records to local diagHistory() but skips network POST /pwa/diag.
  fakeNow += 61_000
  const postedBeforeAuthLost = posted.length
  fakeWindow.__DSH_PWA__.authLost = true
  fakeWindow.__DSH_PWA__.diag('rtc-road-b', 'visibility-hidden')
  assert.equal(posted.length, postedBeforeAuthLost, 'reportPwaDiag must not POST /pwa/diag after authLost')
  assert.equal(fakeWindow.__DSH_PWA__.diagHistory().at(-1).ev, 'rtc-road-b')
  assert.equal(fakeWindow.__DSH_PWA__.diagHistory().at(-1).detail, 'visibility-hidden')

  // Initial SW dsh-pwa-auth-lost message must set authLost before emitting sw-auth-lost diag (no network POST).
  const swPosted = []
  const swMsgListeners = []
  const swWin = {
    location: { origin: 'https://demo.zr.local', pathname: '/', search: '', hash: '', href: 'https://demo.zr.local/', replace() {} },
    navigator: {
      userAgent: 'TestAgent',
      standalone: false,
      serviceWorker: {
        addEventListener: (ev, fn) => { if (ev === 'message') swMsgListeners.push(fn) },
        register: () => Promise.resolve({ active: null, installing: null, waiting: null, addEventListener() {}, update() { return Promise.resolve() } }),
        ready: new Promise(() => {}),
      },
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    localStorage: { getItem() { return null }, setItem() {}, removeItem() {} },
    sessionStorage: { getItem() { return null }, setItem() {}, removeItem() {} },
    __DSH_PWA_BOOT__: { build: 'test', hosted: true },
    fetch: async (url, init) => {
      if (String(url) === '/pwa/diag' && init?.body) swPosted.push(JSON.parse(init.body))
      return { ok: true, status: 200, json: async () => ({}) }
    },
  }
  const swCtx = vm.createContext({
    window: swWin,
    document: fakeDoc,
    location: swWin.location,
    navigator: swWin.navigator,
    localStorage: swWin.localStorage,
    sessionStorage: swWin.sessionStorage,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    URL,
    Date: FakeDate,
    MutationObserver: class { observe() {} disconnect() {} },
    fetch: swWin.fetch,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
  })
  vm.runInContext(INJECT_JS, swCtx)
  swPosted.length = 0
  assert.ok(swMsgListeners.length > 0, 'inject.js must register SW message listener')
  for (const fn of swMsgListeners) fn({ data: { type: 'dsh-pwa-auth-lost' } })
  assert.equal(swWin.__DSH_PWA__.authLost, true)
  assert.equal(swPosted.length, 0, 'initial dsh-pwa-auth-lost must not fire network POST /pwa/diag for sw-auth-lost')
  assert.equal(swWin.__DSH_PWA__.diagHistory().at(-1).ev, 'sw-auth-lost', 'sw-auth-lost is still captured in local diagHistory()')
})

test('classifyIceCandidateType and isRemoteIceCandidateType classify host, srflx, prflx, relay, and mDNS candidates', async () => {
  const { classifyIceCandidateType, isRemoteIceCandidateType } = await import(DIRECT_URL)
  assert.equal(classifyIceCandidateType('candidate:1 1 UDP 2122252543 192.168.1.10 54321 typ host'), 'host')
  assert.equal(classifyIceCandidateType('candidate:1 1 UDP 2122252543 abcdef-1234.local 54321 typ host'), 'host')
  assert.equal(classifyIceCandidateType('candidate:1 1 UDP 2122252543 abcdef-1234.local 54321'), 'host')
  assert.equal(classifyIceCandidateType('candidate:2 1 UDP 1686052607 203.0.113.5 54321 typ srflx raddr 192.168.1.10 rport 54321'), 'srflx')
  assert.equal(classifyIceCandidateType('candidate:3 1 UDP 41885439 198.51.100.2 50000 typ relay raddr 203.0.113.5 rport 54321'), 'relay')
  assert.equal(classifyIceCandidateType('candidate:4 1 UDP 1853824767 203.0.113.5 54321 typ prflx raddr 192.168.1.10 rport 54321'), 'prflx')
  assert.equal(classifyIceCandidateType(''), null)

  assert.equal(isRemoteIceCandidateType('host'), false)
  assert.equal(isRemoteIceCandidateType(null), false)
  assert.equal(isRemoteIceCandidateType('srflx'), true)
  assert.equal(isRemoteIceCandidateType('relay'), true)
  assert.equal(isRemoteIceCandidateType('prflx'), true)
})

function createMockNdcModule() {
  const peers = []
  class MockNdcPeerConnection {
    constructor(name, config) {
      this.name = name
      this.config = config
      this.closed = false
      this._onLocalDescription = null
      this._onLocalCandidate = null
      this._onGatheringStateChange = null
      this._onStateChange = null
      this._onDataChannel = null
      peers.push(this)
    }
    onLocalDescription(cb) { this._onLocalDescription = cb }
    onLocalCandidate(cb) { this._onLocalCandidate = cb }
    onGatheringStateChange(cb) { this._onGatheringStateChange = cb }
    onStateChange(cb) { this._onStateChange = cb }
    onDataChannel(cb) { this._onDataChannel = cb }
    setRemoteDescription() {}
    addRemoteCandidate() {}
    close() { this.closed = true }
    emitDescription(sdp = 'v=0\r\na=answer', type = 'answer') { this._onLocalDescription?.(sdp, type) }
    emitCandidate(candidate, mid = '0') { this._onLocalCandidate?.(candidate, mid) }
    emitGatheringState(state) { this._onGatheringStateChange?.(state) }
  }
  return {
    peers,
    module: { PeerConnection: MockNdcPeerConnection },
  }
}

test('HostedDirectBridge.handleSignal: adaptive ICE gathering finishes fast on complete/remote and extends past 500ms for host-only', async (t) => {
  const {
    HostedDirectBridge,
    DEFAULT_ICE_GATHER_SETTLE_MS,
    DEFAULT_ICE_GATHER_MAX_MS,
    COMPLETE_DRAIN_DEBOUNCE_MS,
  } = await import(DIRECT_URL)

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
  }

  // 1. Fast LAN completion settles after the 40 ms post-complete drain window.
  {
    const { peers, module } = createMockNdcModule()
    const bridge = new HostedDirectBridge({ getTargetPort: () => 3080, loadNdc: async () => module })
    let resolved = null
    const p = bridge.handleSignal({ deviceId: 'dev-lan', offerSdp: 'v=0' }).then((r) => { resolved = r; return r })
    await flushMicrotasks()
    assert.equal(peers.length, 1)
    peers[0].emitDescription('v=0\r\nlan-answer', 'answer')
    peers[0].emitCandidate('candidate:1 1 UDP 2122252543 192.168.1.20 50000 typ host', '0')
    peers[0].emitGatheringState('complete')
    await flushMicrotasks()
    assert.equal(resolved, null, 'complete drain must hold for the trailing debounce window')
    t.mock.timers.tick(COMPLETE_DRAIN_DEBOUNCE_MS)
    await flushMicrotasks()
    assert.ok(resolved, 'must settle after the trailing window when complete fires with answerSdp and host candidate')
    assert.equal(resolved.ok, true)
    assert.equal(resolved.answerSdp, 'v=0\r\nlan-answer')
    assert.equal(resolved.candidates.length, 1)
    await p
    bridge.close()
  }

  // 2. Short settle window once srflx arrives, capturing relay within the window without waiting for max budget.
  {
    const { peers, module } = createMockNdcModule()
    const bridge = new HostedDirectBridge({ getTargetPort: () => 3080, loadNdc: async () => module })
    let resolved = null
    const p = bridge.handleSignal({ deviceId: 'dev-srflx', offerSdp: 'v=0' }).then((r) => { resolved = r; return r })
    await flushMicrotasks()
    peers[0].emitDescription('v=0\r\nsrflx-answer', 'answer')
    peers[0].emitCandidate('candidate:1 1 UDP 2122252543 192.168.1.20 50000 typ host', '0')
    t.mock.timers.tick(100)
    peers[0].emitCandidate('candidate:2 1 UDP 1686052607 203.0.113.9 50001 typ srflx raddr 192.168.1.20 rport 50000', '0')
    t.mock.timers.tick(DEFAULT_ICE_GATHER_SETTLE_MS - 100)
    peers[0].emitCandidate('candidate:3 1 UDP 41885439 198.51.100.7 50002 typ relay raddr 203.0.113.9 rport 50001', '0')
    await flushMicrotasks()
    assert.equal(resolved, null, 'must remain open during short settle window')
    t.mock.timers.tick(100)
    await flushMicrotasks()
    assert.ok(resolved, 'must resolve once short settle window elapses after srflx')
    assert.equal(resolved.ok, true)
    assert.equal(resolved.candidates.length, 3)
    assert.ok(resolved.candidates.some((c) => /\btyp srflx\b/.test(c.candidate)))
    assert.ok(resolved.candidates.some((c) => /\btyp relay\b/.test(c.candidate)))
    await p
    bridge.close()
  }

  // 3. Host-only waits past 500ms and includes late relay arriving at 900ms.
  {
    const { peers, module } = createMockNdcModule()
    const bridge = new HostedDirectBridge({ getTargetPort: () => 3080, loadNdc: async () => module })
    let resolved = null
    const p = bridge.handleSignal({ deviceId: 'dev-late-relay', offerSdp: 'v=0' }).then((r) => { resolved = r; return r })
    await flushMicrotasks()
    peers[0].emitDescription('v=0\r\nlate-answer', 'answer')
    peers[0].emitCandidate('candidate:1 1 UDP 2122252543 192.168.1.20 50000 typ host', '0')
    t.mock.timers.tick(500)
    await flushMicrotasks()
    assert.equal(resolved, null, 'must not cut off at 500ms when only host candidates exist')
    t.mock.timers.tick(400)
    peers[0].emitCandidate('candidate:3 1 UDP 41885439 198.51.100.7 50002 typ relay raddr 203.0.113.9 rport 50001', '0')
    t.mock.timers.tick(DEFAULT_ICE_GATHER_SETTLE_MS)
    await flushMicrotasks()
    assert.ok(resolved, 'must resolve after late relay settles')
    assert.equal(resolved.ok, true)
    assert.equal(resolved.candidates.length, 2)
    assert.ok(resolved.candidates.some((c) => /\btyp relay\b/.test(c.candidate)))
    await p
    bridge.close()
  }

  // 4. Host-only without remote candidates or complete resolves at DEFAULT_ICE_GATHER_MAX_MS.
  {
    const { peers, module } = createMockNdcModule()
    const bridge = new HostedDirectBridge({ getTargetPort: () => 3080, loadNdc: async () => module })
    let resolved = null
    const p = bridge.handleSignal({ deviceId: 'dev-host-max', offerSdp: 'v=0' }).then((r) => { resolved = r; return r })
    await flushMicrotasks()
    peers[0].emitDescription('v=0\r\nhost-only-answer', 'answer')
    peers[0].emitCandidate('candidate:1 1 UDP 2122252543 192.168.1.20 50000 typ host', '0')
    t.mock.timers.tick(DEFAULT_ICE_GATHER_MAX_MS - 1)
    await flushMicrotasks()
    assert.equal(resolved, null)
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.ok(resolved)
    assert.equal(resolved.ok, true)
    assert.equal(resolved.answerSdp, 'v=0\r\nhost-only-answer')
    assert.equal(resolved.candidates.length, 1)
    await p
    bridge.close()
  }
})

test('HostedDirectBridge.handleSignal: post-complete drain wins over an already-expired candidate budget', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  cleanup.add(() => t.mock.timers.reset())
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
  }

  // 1. Adaptive settle expires at 400 ms before answerSdp arrives, yet the
  //    40 ms post-complete window still captures a relay candidate at 410 ms.
  {
    const { peers, module } = createMockNdcModule()
    const bridge = new HostedDirectBridge({ getTargetPort: () => 3080, loadNdc: async () => module })
    cleanup.add(() => bridge.close())
    let resolved = null
    const p = bridge.handleSignal({ deviceId: 'dev-settle-before-answer', offerSdp: 'v=0' }).then((r) => { resolved = r; return r })
    await flushMicrotasks()
    peers[0].emitCandidate('candidate:2 1 UDP 1686052607 203.0.113.9 50001 typ srflx raddr 192.168.1.20 rport 50000', '0')
    t.mock.timers.tick(390)
    await flushMicrotasks()
    peers[0].emitGatheringState('complete')
    t.mock.timers.tick(10)
    await flushMicrotasks()
    assert.equal(resolved, null, 'settle expiry must not settle before answerSdp arrives')
    t.mock.timers.tick(5)
    await flushMicrotasks()
    peers[0].emitDescription('v=0\r\nsettle-before-answer', 'answer')
    await flushMicrotasks()
    assert.equal(resolved, null, 'must not settle at 405 ms when complete already fired')
    t.mock.timers.tick(5)
    await flushMicrotasks()
    peers[0].emitCandidate('candidate:3 1 UDP 41885439 198.51.100.7 50002 typ relay raddr 203.0.113.9 rport 50001', '0')
    await flushMicrotasks()
    t.mock.timers.tick(39)
    await flushMicrotasks()
    assert.equal(resolved, null, 'must wait the full trailing window after the relay candidate')
    t.mock.timers.tick(1)
    const res = await p
    assert.equal(res.ok, true)
    assert.deepEqual(res.candidates.map((c) => c.candidate), [
      'candidate:2 1 UDP 1686052607 203.0.113.9 50001 typ srflx raddr 192.168.1.20 rport 50000',
      'candidate:3 1 UDP 41885439 198.51.100.7 50002 typ relay raddr 203.0.113.9 rport 50001',
    ])
  }

  // 2. Max gather budget expires at 2200 ms before answerSdp arrives; the
  //    complete drain still waits for and returns the relay candidate at 2210 ms.
  {
    const { peers, module } = createMockNdcModule()
    const bridge = new HostedDirectBridge({ getTargetPort: () => 3080, loadNdc: async () => module })
    cleanup.add(() => bridge.close())
    let resolved = null
    const p = bridge.handleSignal({ deviceId: 'dev-max-before-answer', offerSdp: 'v=0' }).then((r) => { resolved = r; return r })
    await flushMicrotasks()
    t.mock.timers.tick(2190)
    await flushMicrotasks()
    peers[0].emitGatheringState('complete')
    t.mock.timers.tick(10)
    await flushMicrotasks()
    assert.equal(resolved, null, 'max gather expiry must not settle before answerSdp arrives')
    t.mock.timers.tick(5)
    await flushMicrotasks()
    peers[0].emitDescription('v=0\r\nmax-before-answer', 'answer')
    await flushMicrotasks()
    assert.equal(resolved, null, 'must not return empty candidates at 2205 ms when complete already fired')
    t.mock.timers.tick(5)
    await flushMicrotasks()
    peers[0].emitCandidate('candidate:3 1 UDP 41885439 198.51.100.7 50002 typ relay raddr 203.0.113.9 rport 50001', '0')
    await flushMicrotasks()
    t.mock.timers.tick(39)
    await flushMicrotasks()
    assert.equal(resolved, null, 'must wait the full trailing window after the relay candidate')
    t.mock.timers.tick(1)
    const res = await p
    assert.equal(res.ok, true)
    assert.deepEqual(res.candidates.map((c) => c.candidate), [
      'candidate:3 1 UDP 41885439 198.51.100.7 50002 typ relay raddr 203.0.113.9 rport 50001',
    ])
  }
})

test('HostedDirectBridge.handleSignal: decouples answerSdp readiness from candidate gathering timeout', async (t) => {
  const {
    HostedDirectBridge,
    DEFAULT_ICE_GATHER_MAX_MS,
    DEFAULT_ICE_ANSWER_TIMEOUT_MS,
  } = await import(DIRECT_URL)

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
  }

  // 1. answerSdp arrives AFTER candidate budget expires, before answerTimeoutMs -> returns ok: true.
  {
    const { peers, module } = createMockNdcModule()
    const bridge = new HostedDirectBridge({ getTargetPort: () => 3080, loadNdc: async () => module })
    let resolved = null
    const p = bridge.handleSignal({ deviceId: 'dev-late-answer', offerSdp: 'v=0' }).then((r) => { resolved = r; return r })
    await flushMicrotasks()
    peers[0].emitCandidate('candidate:1 1 UDP 2122252543 192.168.1.20 50000 typ host', '0')
    t.mock.timers.tick(DEFAULT_ICE_GATHER_MAX_MS)
    await flushMicrotasks()
    assert.equal(resolved, null, 'must wait for answerSdp up to separate answerTimeoutMs instead of aborting at candidate budget')
    t.mock.timers.tick(300)
    peers[0].emitDescription('v=0\r\ndelayed-answer', 'answer')
    await flushMicrotasks()
    assert.ok(resolved, 'must resolve immediately once answerSdp arrives after candidate budget expired')
    assert.equal(resolved.ok, true)
    assert.equal(resolved.answerSdp, 'v=0\r\ndelayed-answer')
    assert.equal(resolved.candidates.length, 1)
    await p
    bridge.close()
  }

  // 2. answerSdp never arrives -> aborts with answer-timeout only when DEFAULT_ICE_ANSWER_TIMEOUT_MS expires.
  {
    const { peers, module } = createMockNdcModule()
    const bridge = new HostedDirectBridge({ getTargetPort: () => 3080, loadNdc: async () => module })
    let resolved = null
    const p = bridge.handleSignal({ deviceId: 'dev-no-answer', offerSdp: 'v=0' }).then((r) => { resolved = r; return r })
    await flushMicrotasks()
    peers[0].emitCandidate('candidate:1 1 UDP 2122252543 192.168.1.20 50000 typ host', '0')
    t.mock.timers.tick(DEFAULT_ICE_GATHER_MAX_MS)
    await flushMicrotasks()
    assert.equal(resolved, null, 'must not return answer-timeout when only candidate budget expired')
    t.mock.timers.tick(DEFAULT_ICE_ANSWER_TIMEOUT_MS - DEFAULT_ICE_GATHER_MAX_MS - 1)
    await flushMicrotasks()
    assert.equal(resolved, null)
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.ok(resolved)
    assert.equal(resolved.ok, false)
    assert.equal(resolved.reason, 'answer-timeout')
    assert.equal(bridge.stats().activeSessions, 0)
    assert.equal(peers[0].closed, true)
    await p
    bridge.close()
  }
})

test('direct-client.js: extends ICE gathering past 400ms for host/.local candidates and posts promptly on srflx/relay settle or complete', async () => {
  async function bootClientGather() {
    let now = 0
    let nextTimerId = 0
    const timeouts = new Map()
    const intervals = new Map()
    const signalBodies = []
    let latestPc = null
    let latestDc = null

    class FakeDc {
      constructor(label) { this.label = label; this.readyState = 'connecting'; this.sent = [] }
      send() {}
      close() { this.readyState = 'closed' }
    }
    class FakePeerConnection {
      constructor() {
        latestPc = this
        this.iceConnectionState = 'new'
        this.iceGatheringState = 'gathering'
        this.localDescription = { sdp: 'v=0\r\noffer', type: 'offer' }
      }
      createDataChannel(label) { latestDc = new FakeDc(label); return latestDc }
      createOffer() { return Promise.resolve({ sdp: 'v=0\r\noffer', type: 'offer' }) }
      setLocalDescription() { return Promise.resolve() }
      setRemoteDescription() {
        this.iceConnectionState = 'connected'
        latestDc.readyState = 'open'
        latestDc.onopen?.()
        return Promise.resolve()
      }
      addIceCandidate() { return Promise.resolve() }
      close() { this.iceConnectionState = 'closed' }
    }

    const fakeWindow = {
      location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
      __DSH_PWA__: { hosted: { routeId: 'abcd', stunServers: ['stun:s.test:19393'] } },
      RTCPeerConnection: FakePeerConnection,
      WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
      fetch: async (url, init) => {
        if (String(url).includes('/pwa/direct/ice')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, iceServers: [{ urls: 'stun:s.test:19393' }], stunServers: ['stun:s.test:19393'] }) }
        }
        if (String(url).includes('/pwa/direct/signal')) {
          signalBodies.push(JSON.parse(init.body))
          return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 's1', answerSdp: 'v=0\r\nans', answerType: 'answer', candidates: [] }) }
        }
        return { ok: true, status: 200, json: async () => ({}) }
      },
    }

    const ctx = vm.createContext({
      window: fakeWindow,
      document: { visibilityState: 'visible', addEventListener: () => {} },
      RTCPeerConnection: FakePeerConnection,
      AbortController: globalThis.AbortController,
      Headers: globalThis.Headers,
      ReadableStream: globalThis.ReadableStream,
      Response: globalThis.Response,
      URL,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      ArrayBuffer,
      Map,
      Date,
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      setInterval: (fn, ms) => { const id = ++nextTimerId; intervals.set(id, { fn, ms }); return id },
      clearInterval: (id) => intervals.delete(id),
      setTimeout: (fn, ms) => { const id = ++nextTimerId; timeouts.set(id, { fn, due: now + ms, ms }); return id },
      clearTimeout: (id) => timeouts.delete(id),
    })

    const flush = async () => {
      for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r))
    }
    const advance = async (ms) => {
      const target = now + ms
      while (true) {
        let nextEntry = null
        for (const [id, timer] of timeouts.entries()) {
          if (timer.due <= target && (nextEntry === null || timer.due < nextEntry[1].due)) {
            nextEntry = [id, timer]
          }
        }
        if (nextEntry === null) break
        timeouts.delete(nextEntry[0])
        now = nextEntry[1].due
        nextEntry[1].fn()
        await flush()
      }
      now = target
      await flush()
    }

    vm.runInContext(DIRECT_CLIENT_JS, ctx)
    await flush()
    return {
      get pc() { return latestPc },
      signalBodies,
      advance,
      flush,
    }
  }

  // 1. Host + .local only extends past 400ms, captures late srflx at 900ms, and settles after 400ms.
  {
    const client = await bootClientGather()
    client.pc.onicecandidate({ candidate: null })
    client.pc.onicecandidate({ candidate: { candidate: '', sdpMid: '0' } })
    client.pc.onicecandidate({ candidate: { candidate: 'candidate:1 1 UDP 2122252543 192.168.1.10 50000 typ host', sdpMid: '0' } })
    client.pc.onicecandidate({ candidate: { candidate: 'candidate:2 1 UDP 2122252543 abcdef-1234.local 50001 typ host', sdpMid: '0' } })
    await client.advance(400)
    assert.equal(client.signalBodies.length, 0, 'must not post at 400ms when only host/.local candidates arrived')
    await client.advance(500)
    assert.equal(client.signalBodies.length, 0, 'must still wait at 900ms for remote candidates')
    client.pc.onicecandidate({ candidate: { candidate: 'candidate:3 1 UDP 1686052607 203.0.113.5 50002 typ srflx raddr 192.168.1.10 rport 50000', sdpMid: '0' } })
    await client.advance(399)
    assert.equal(client.signalBodies.length, 0, 'must wait for short settle window after srflx')
    await client.advance(1)
    assert.equal(client.signalBodies.length, 1, 'must post once srflx settle window completes')
    assert.equal(client.signalBodies[0].candidates.length, 3)
    assert.ok(client.signalBodies[0].candidates.every((c) => typeof c.candidate === 'string' && c.candidate.length > 0), 'empty candidate strings must be filtered out')
    assert.ok(client.signalBodies[0].candidates.some((c) => /\btyp srflx\b/.test(c.candidate)))
  }

  // 2. Host/.local only with no remote candidate and no complete posts at 2200ms max deadline.
  {
    const client = await bootClientGather()
    client.pc.onicecandidate({ candidate: { candidate: 'candidate:1 1 UDP 2122252543 abcdef-1234.local 50001 typ host', sdpMid: '0' } })
    await client.advance(2199)
    assert.equal(client.signalBodies.length, 0)
    await client.advance(1)
    assert.equal(client.signalBodies.length, 1)
    assert.equal(client.signalBodies[0].candidates.length, 1)
  }

  // 3. Fast relay candidate settles promptly at 400ms without waiting for 2200ms.
  {
    const client = await bootClientGather()
    await client.advance(50)
    client.pc.onicecandidate({ candidate: { candidate: 'candidate:3 1 UDP 41885439 198.51.100.2 50000 typ relay', sdpMid: '0', type: 'relay' } })
    await client.advance(400)
    assert.equal(client.signalBodies.length, 1)
    assert.ok(client.signalBodies[0].candidates.some((c) => /\btyp relay\b/.test(c.candidate)))
  }

  // 4. Fast LAN completion posts immediately when iceGatheringState reaches 'complete'.
  {
    const client = await bootClientGather()
    client.pc.onicecandidate({ candidate: { candidate: 'candidate:1 1 UDP 2122252543 192.168.1.10 50000 typ host', sdpMid: '0' } })
    client.pc.iceGatheringState = 'complete'
    client.pc.onicegatheringstatechange()
    await client.flush()
    assert.equal(client.signalBodies.length, 1, 'must post immediately when gathering completes')
    assert.equal(client.signalBodies[0].candidates.length, 1)
  }
})

function createMockNdcHarness() {
  const peers = []
  class MockDc {
    constructor(label = 'dsh-direct', initiallyOpen = true) {
      this.label = label
      this.open = initiallyOpen
      this.closed = false
      this.sent = []
      this._onOpen = null
      this._onClosed = null
      this._onError = null
      this._onMessage = null
    }
    getLabel() { return this.label }
    isOpen() { return this.open && !this.closed }
    onOpen(cb) { this._onOpen = cb }
    onClosed(cb) { this._onClosed = cb }
    onError(cb) { this._onError = cb }
    onMessage(cb) { this._onMessage = cb }
    sendMessage(msg) { this.sent.push(msg); return true }
    close() { this.closed = true; this.open = false }
    emitOpen() { this.open = true; this._onOpen?.() }
    emitMessage(msg) { this._onMessage?.(typeof msg === 'string' ? msg : JSON.stringify(msg)) }
    emitError(err) { this._onError?.(err) }
    emitClosed() { this.closed = true; this.open = false; this._onClosed?.() }
  }
  class MockPeerConnection {
    constructor(name, config) {
      this.name = name
      this.config = config
      this.closed = false
      this._onLocalDescription = null
      this._onLocalCandidate = null
      this._onGatheringStateChange = null
      this._onStateChange = null
      this._onIceStateChange = null
      this._onDataChannel = null
      peers.push(this)
    }
    onLocalDescription(cb) { this._onLocalDescription = cb }
    onLocalCandidate(cb) { this._onLocalCandidate = cb }
    onGatheringStateChange(cb) { this._onGatheringStateChange = cb }
    onStateChange(cb) { this._onStateChange = cb }
    onIceStateChange(cb) { this._onIceStateChange = cb }
    onDataChannel(cb) { this._onDataChannel = cb }
    setRemoteDescription() {
      queueMicrotask(() => {
        if (this.closed) return
        this._onLocalDescription?.('v=0\r\na=answer', 'answer')
        this._onLocalCandidate?.('candidate:1 1 udp 1 127.0.0.1 50000 typ host', '0')
        this._onGatheringStateChange?.('complete')
      })
    }
    addRemoteCandidate() {}
    close() { this.closed = true }
    emitState(state) { this._onStateChange?.(state) }
    emitIceState(state) { this._onIceStateChange?.(state) }
    emitDataChannel(dc) { this._onDataChannel?.(dc) }
  }
  return {
    peers,
    MockDc,
    ndc: { PeerConnection: MockPeerConnection },
  }
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

async function signalAndDrain(bridge, req, t) {
  const pending = bridge.handleSignal(req)
  await flushMicrotasks()
  t.mock.timers.tick(50)
  return await pending
}

test('HostedDirectBridge: handshake timeout closes unopened session and idle timeout refreshes on inbound activity', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 150,
    idleTimeoutMs: 220,
    loadNdc: async () => harness.ndc,
  })

  try {
    // Unopened session is closed after handshakeTimeoutMs.
    const r1 = await signalAndDrain(bridge, { deviceId: 'dev-hs', offerSdp: 'v=0' }, t)
    assert.equal(r1.ok, true)
    assert.equal(bridge.stats().activeSessions, 1)
    const pc1 = harness.peers[0]
    assert.equal(pc1.closed, false)

    t.mock.timers.tick(160)
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 0, 'unopened session must close after handshake timeout')
    assert.equal(pc1.closed, true)

    // Open session stays alive while receiving inbound activity and closes after idleTimeoutMs of silence.
    const r2 = await signalAndDrain(bridge, { deviceId: 'dev-idle', offerSdp: 'v=0' }, t)
    assert.equal(r2.ok, true)
    assert.equal(bridge.stats().activeSessions, 1)
    const pc2 = harness.peers[1]
    const dc2 = new harness.MockDc('dsh-direct', true)
    pc2.emitDataChannel(dc2)

    t.mock.timers.tick(120)
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 1)
    dc2.emitMessage({ t: 'ping', ts: 42 })
    await flushMicrotasks()

    t.mock.timers.tick(130)
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 1, 'inbound activity must refresh the idle timeout')
    assert.equal(dc2.closed, false)

    t.mock.timers.tick(120)
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 0, 'idle open session must close after idle timeout')
    assert.equal(dc2.closed, true)
    assert.equal(pc2.closed, true)
  } finally {
    bridge.close()
  }
})

test('HostedDirectBridge: enforces per-device and global session caps by evicting the oldest session', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    maxSessions: 3,
    maxSessionsPerDevice: 2,
    loadNdc: async () => harness.ndc,
  })

  try {
    await signalAndDrain(bridge, { deviceId: 'dev-a', offerSdp: 'v=0' }, t)
    await signalAndDrain(bridge, { deviceId: 'dev-a', offerSdp: 'v=0' }, t)
    assert.equal(bridge.stats().activeSessions, 2)
    assert.equal(harness.peers[0].closed, false)
    assert.equal(harness.peers[1].closed, false)

    // Third session for dev-a evicts oldest dev-a session (peers[0]).
    await signalAndDrain(bridge, { deviceId: 'dev-a', offerSdp: 'v=0' }, t)
    assert.equal(bridge.stats().activeSessions, 2)
    assert.equal(harness.peers[0].closed, true, 'oldest session for device must be evicted')
    assert.equal(harness.peers[1].closed, false)
    assert.equal(harness.peers[2].closed, false)

    // Device B fills the 3rd global slot.
    await signalAndDrain(bridge, { deviceId: 'dev-b', offerSdp: 'v=0' }, t)
    assert.equal(bridge.stats().activeSessions, 3)

    // Device C exceeds global cap (3) and evicts oldest remaining session (peers[1]).
    await signalAndDrain(bridge, { deviceId: 'dev-c', offerSdp: 'v=0' }, t)
    assert.equal(bridge.stats().activeSessions, 3)
    assert.equal(harness.peers[1].closed, true, 'oldest global session must be evicted')
    assert.equal(harness.peers[2].closed, false)
    assert.equal(harness.peers[3].closed, false)
    assert.equal(harness.peers[4].closed, false)
  } finally {
    bridge.close()
    assert.equal(bridge.stats().activeSessions, 0)
  }
})

test('HostedDirectBridge: pc disconnected grace timer closes stale session, clears on reconnect, and dc.onError logs and closes', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const logs = []
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    disconnectGraceMs: 160,
    loadNdc: async () => harness.ndc,
    onLog: (msg) => logs.push(msg),
  })

  try {
    // Transient disconnected -> connected clears grace timer and keeps session alive.
    await signalAndDrain(bridge, { deviceId: 'dev-disc', offerSdp: 'v=0' }, t)
    const pc1 = harness.peers[0]
    const dc1 = new harness.MockDc('dsh-direct', true)
    pc1.emitDataChannel(dc1)
    pc1.emitState('disconnected')
    await flushMicrotasks()
    t.mock.timers.tick(60)
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 1)
    pc1.emitState('connected')
    await flushMicrotasks()
    t.mock.timers.tick(180)
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 1, 'reconnecting before grace expires must cancel close')
    assert.equal(pc1.closed, false)

    // Sustained disconnected closes session after disconnectGraceMs.
    pc1.emitState('disconnected')
    await flushMicrotasks()
    t.mock.timers.tick(180)
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 0, 'sustained disconnected state must close session')
    assert.equal(pc1.closed, true)

    // dc.onError logs error and closes session.
    await signalAndDrain(bridge, { deviceId: 'dev-err', offerSdp: 'v=0' }, t)
    const pc2 = harness.peers[1]
    const dc2 = new harness.MockDc('dsh-direct', true)
    pc2.emitDataChannel(dc2)
    assert.equal(bridge.stats().activeSessions, 1)
    dc2.emitError('sctp-stream-reset')
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 0, 'dc.onError must close session')
    assert.equal(dc2.closed, true)
    assert.equal(pc2.closed, true)
    assert.ok(logs.some((line) => line.includes('dc error')), 'dc.onError must log the closed-enum event')
    assert.ok(!logs.some((line) => line.includes('sctp-stream-reset')), 'raw callback error text is not logged')
  } finally {
    bridge.close()
  }
})

test('lan-gate-server.cjs: directSignalHandler upstream timeout strictly exceeds 8000ms client abort timeout', () => {
  const gwSrc = fs.readFileSync(path.join(__dirname, '..', 'lan-gate-server.cjs'), 'utf8')
  const start = gwSrc.indexOf('function directSignalHandler(')
  assert.ok(start >= 0, 'directSignalHandler must exist')
  const slice = gwSrc.slice(start, start + 2600)
  const match = slice.match(/uReq\.setTimeout\(\s*(\d+)\s*,/)
  assert.ok(match, 'directSignalHandler must call uReq.setTimeout')
  const timeoutMs = Number(match[1])
  assert.ok(timeoutMs > 8000, `expected directSignalHandler upstream timeout > 8000ms, got ${timeoutMs}ms`)
})

test('direct-client.js: falls back immediately on pc.connectionState failed or closed without waiting for 8000ms iceConnectTimer', async () => {
  for (const terminalState of ['failed', 'closed']) {
    let timerId = 0
    const timeouts = new Map()
    const intervals = new Map()
    let latestPc = null

    class FakeDc {
      constructor(label) { this.label = label; this.readyState = 'connecting'; this.sent = [] }
      send(raw) { this.sent.push(raw) }
      close() { this.readyState = 'closed' }
    }
    class FakePeerConnection {
      constructor() {
        latestPc = this
        this.connectionState = 'connecting'
        this.iceConnectionState = 'connected'
        this.iceGatheringState = 'complete'
        this.localDescription = { sdp: 'v=0', type: 'offer' }
      }
      createDataChannel(label) { return new FakeDc(label) }
      createOffer() { return Promise.resolve({ sdp: 'v=0', type: 'offer' }) }
      setLocalDescription() { return Promise.resolve() }
      setRemoteDescription() { return Promise.resolve() }
      addIceCandidate() { return Promise.resolve() }
      close() { this.connectionState = 'closed'; this.iceConnectionState = 'closed' }
    }

    const fakeWindow = {
      location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
      __DSH_PWA__: { hosted: { routeId: 'abcd', stunServers: ['stun:s.test:19393'] } },
      RTCPeerConnection: FakePeerConnection,
      WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
      fetch: async (url) => {
        if (String(url).includes('/pwa/direct/ice')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] }) }
        }
        if (String(url).includes('/pwa/direct/signal')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 's1', answerSdp: 'v=0', answerType: 'answer', candidates: [] }) }
        }
        return { ok: true, status: 200, json: async () => ({}) }
      },
    }
    const ctx = vm.createContext({
      window: fakeWindow,
      document: { visibilityState: 'visible', addEventListener: () => {} },
      RTCPeerConnection: FakePeerConnection,
      Headers: globalThis.Headers,
      ReadableStream: globalThis.ReadableStream,
      Response: globalThis.Response,
      URL, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, Map, Date,
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      setInterval: (fn, ms) => { const id = ++timerId; intervals.set(id, { fn, ms }); return id },
      clearInterval: (id) => intervals.delete(id),
      setTimeout: (fn, ms) => { const id = ++timerId; timeouts.set(id, { fn, ms }); return id },
      clearTimeout: (id) => timeouts.delete(id),
    })
    vm.runInContext(DIRECT_CLIENT_JS, ctx)
    for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r))

    const timeoutByMs = (ms) => [...timeouts.entries()].find(([, t]) => t.ms === ms)
    assert.ok(timeoutByMs(8000), `${terminalState}: 8000ms iceConnectTimer must be armed while DC is unopened`)

    latestPc.connectionState = terminalState
    latestPc.onconnectionstatechange?.()
    assert.equal(fakeWindow.__DSH_PWA__.directStats().mode, 'road-b')
    assert.equal(fakeWindow.__DSH_PWA__.connectionState?.reason, 'pc-' + terminalState)
    assert.equal(timeoutByMs(8000), undefined, `${terminalState}: 8000ms iceConnectTimer must be cleared immediately`)
    assert.ok(timeoutByMs(1000), `${terminalState}: immediate fallback must schedule retry`)
  }
})

test('direct-client.js: permanently disables retries on explicit datachannel-unavailable and direct-unavailable reasons across visibilitychange, online, and network change', async () => {
  const cases = [
    { name: 'datachannel-unavailable', status: 400, ok: false, body: { ok: false, reason: 'datachannel-unavailable' } },
    { name: 'http-503', status: 503, ok: false, body: { ok: false, reason: 'direct-unavailable' } },
  ]
  for (const tc of cases) {
    let timerId = 0
    const timeouts = new Map()
    const intervals = new Map()
    const docListeners = new Map()
    const winListeners = new Map()
    const connListeners = new Map()
    let signalCalls = 0

    class FakeDc {
      constructor(label) { this.label = label; this.readyState = 'connecting' }
      send() {}
      close() { this.readyState = 'closed' }
    }
    class FakePeerConnection {
      constructor() {
        this.connectionState = 'new'
        this.iceConnectionState = 'new'
        this.iceGatheringState = 'complete'
        this.localDescription = { sdp: 'v=0', type: 'offer' }
      }
      createDataChannel(label) { return new FakeDc(label) }
      createOffer() { return Promise.resolve({ sdp: 'v=0', type: 'offer' }) }
      setLocalDescription() { return Promise.resolve() }
      setRemoteDescription() { return Promise.resolve() }
      addIceCandidate() { return Promise.resolve() }
      close() { this.connectionState = 'closed'; this.iceConnectionState = 'closed' }
    }

    const fakeWindow = {
      location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
      __DSH_PWA__: { hosted: { routeId: 'abcd', stunServers: ['stun:s.test:19393'] } },
      RTCPeerConnection: FakePeerConnection,
      WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
      addEventListener: (ev, fn) => winListeners.set(ev, fn),
      fetch: async (url) => {
        if (String(url).includes('/pwa/direct/ice')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] }) }
        }
        if (String(url).includes('/pwa/direct/signal')) {
          signalCalls += 1
          return { ok: tc.ok, status: tc.status, json: async () => tc.body }
        }
        return { ok: true, status: 200, json: async () => ({}) }
      },
    }
    const ctx = vm.createContext({
      window: fakeWindow,
      document: {
        visibilityState: 'visible',
        addEventListener: (ev, fn) => docListeners.set(ev, fn),
      },
      navigator: {
        connection: { addEventListener: (ev, fn) => connListeners.set(ev, fn) },
      },
      RTCPeerConnection: FakePeerConnection,
      Headers: globalThis.Headers,
      ReadableStream: globalThis.ReadableStream,
      Response: globalThis.Response,
      URL, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, Map, Date,
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      setInterval: (fn, ms) => { const id = ++timerId; intervals.set(id, { fn, ms }); return id },
      clearInterval: (id) => intervals.delete(id),
      setTimeout: (fn, ms) => { const id = ++timerId; timeouts.set(id, { fn, ms }); return id },
      clearTimeout: (id) => timeouts.delete(id),
    })
    vm.runInContext(DIRECT_CLIENT_JS, ctx)
    for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r))

    assert.equal(signalCalls, 1, tc.name)
    assert.equal(fakeWindow.__DSH_PWA__.directStats().iceRestarts, 0, `${tc.name}: must not schedule retries`)
    assert.equal(timeouts.size, 0, `${tc.name}: no retry timer should be pending`)

    // Trigger visibilitychange, window online, and navigator.connection change — must stay suppressed.
    ctx.document.visibilityState = 'hidden'
    docListeners.get('visibilitychange')()
    ctx.document.visibilityState = 'visible'
    docListeners.get('visibilitychange')()
    winListeners.get('online')()
    connListeners.get('change')()
    for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r))

    assert.equal(signalCalls, 1, `${tc.name}: must remain suppressed across visibilitychange/online/network-change`)
    assert.equal(fakeWindow.__DSH_PWA__.directStats().iceRestarts, 0, tc.name)
    assert.equal(timeouts.size, 0, tc.name)
  }
})

test('direct-client.js: resets restartAttempt backoff to 0 and reconnects immediately on online, network-change, and visibility-resume', async () => {
  let timerId = 0
  const timeouts = new Map()
  const intervals = new Map()
  const docListeners = new Map()
  const winListeners = new Map()
  const connListeners = new Map()
  let signalCalls = 0

  class FakeDc {
    constructor(label) { this.label = label; this.readyState = 'connecting' }
    send() {}
    close() { this.readyState = 'closed' }
  }
  class FakePeerConnection {
    constructor() {
      this.connectionState = 'new'
      this.iceConnectionState = 'new'
      this.iceGatheringState = 'complete'
      this.localDescription = { sdp: 'v=0', type: 'offer' }
    }
    createDataChannel(label) { return new FakeDc(label) }
    createOffer() { return Promise.resolve({ sdp: 'v=0', type: 'offer' }) }
    setLocalDescription() { return Promise.resolve() }
    setRemoteDescription() { return Promise.resolve() }
    addIceCandidate() { return Promise.resolve() }
    close() { this.connectionState = 'closed'; this.iceConnectionState = 'closed' }
  }

  const fakeWindow = {
    location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
    __DSH_PWA__: { hosted: { routeId: 'abcd', stunServers: ['stun:s.test:19393'] } },
    RTCPeerConnection: FakePeerConnection,
    WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
    addEventListener: (ev, fn) => winListeners.set(ev, fn),
    fetch: async (url) => {
      if (String(url).includes('/pwa/direct/ice')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] }) }
      }
      if (String(url).includes('/pwa/direct/signal')) {
        signalCalls += 1
        return { ok: false, status: 502, json: async () => ({ ok: false, reason: 'upstream-unreachable' }) }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    },
  }
  const ctx = vm.createContext({
    window: fakeWindow,
    document: {
      visibilityState: 'visible',
      addEventListener: (ev, fn) => docListeners.set(ev, fn),
    },
    navigator: {
      connection: { addEventListener: (ev, fn) => connListeners.set(ev, fn) },
    },
    RTCPeerConnection: FakePeerConnection,
    Headers: globalThis.Headers,
    ReadableStream: globalThis.ReadableStream,
    Response: globalThis.Response,
    URL, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, Map, Date,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setInterval: (fn, ms) => { const id = ++timerId; intervals.set(id, { fn, ms }); return id },
    clearInterval: (id) => intervals.delete(id),
    setTimeout: (fn, ms) => { const id = ++timerId; timeouts.set(id, { fn, ms }); return id },
    clearTimeout: (id) => timeouts.delete(id),
  })
  vm.runInContext(DIRECT_CLIENT_JS, ctx)
  const flush = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)) }
  const timeoutByMs = (ms) => [...timeouts.entries()].find(([, t]) => t.ms === ms)
  const fireTimer = (entry) => { timeouts.delete(entry[0]); entry[1].fn() }
  const climbToMaxBackoff = async () => {
    for (const expectedDelay of [1000, 2000, 4000, 8000]) {
      const entry = timeoutByMs(expectedDelay)
      assert.ok(entry, `expected ${expectedDelay}ms backoff timer`)
      fireTimer(entry)
      await flush()
    }
    assert.ok(timeoutByMs(16000), 'expected 16000ms max backoff timer')
  }

  await flush()
  await climbToMaxBackoff()

  // 1. window online clears 16000ms backoff, schedules immediate 0ms reconnect, and resets restartAttempt to 0.
  const callsBeforeOnline = signalCalls
  winListeners.get('online')()
  assert.equal(timeoutByMs(16000), undefined)
  const onlineTimer = timeoutByMs(0)
  assert.ok(onlineTimer, 'window online must trigger immediate 0ms reconnect')
  assert.equal(fakeWindow.__DSH_PWA__.connectionState?.reason, 'network-online')
  fireTimer(onlineTimer)
  await flush()
  assert.equal(signalCalls, callsBeforeOnline + 1)
  assert.ok(timeoutByMs(1000), 'backoff after online recovery must restart from 1000ms (attempt 0)')

  // 2. navigator.connection change is debounced, then resets backoff and triggers immediate reconnect.
  await climbToMaxBackoff()
  const callsBeforeConn = signalCalls
  connListeners.get('change')()
  const connDebounceTimer = timeoutByMs(300)
  assert.ok(connDebounceTimer, 'navigator.connection change must be debounced')
  assert.ok(timeoutByMs(16000), 'backoff must remain until the debounce settles')
  assert.equal(timeoutByMs(0), undefined, 'debounced network change must not reconnect synchronously')
  fireTimer(connDebounceTimer)
  assert.equal(timeoutByMs(16000), undefined)
  const connTimer = timeoutByMs(0)
  assert.ok(connTimer, 'debounced navigator.connection change must trigger immediate 0ms reconnect')
  assert.equal(fakeWindow.__DSH_PWA__.connectionState?.reason, 'network-change')
  fireTimer(connTimer)
  await flush()
  assert.equal(signalCalls, callsBeforeConn + 1)
  assert.ok(timeoutByMs(1000), 'backoff after network-change recovery must restart from 1000ms (attempt 0)')

  // 3. visibility-resume resets backoff and triggers immediate reconnect.
  await climbToMaxBackoff()
  const callsBeforeVis = signalCalls
  ctx.document.visibilityState = 'hidden'
  docListeners.get('visibilitychange')()
  ctx.document.visibilityState = 'visible'
  docListeners.get('visibilitychange')()
  const visTimer = timeoutByMs(0)
  assert.ok(visTimer, 'visibility-resume must trigger immediate 0ms reconnect')
  assert.equal(fakeWindow.__DSH_PWA__.connectionState?.reason, 'visibility-resume')
  fireTimer(visTimer)
  await flush()
  assert.equal(signalCalls, callsBeforeVis + 1)
  assert.ok(timeoutByMs(1000), 'backoff after visibility-resume must restart from 1000ms (attempt 0)')
})

test('HostedDirectBridge: debounces post-complete candidates up to the 150 ms cap', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  cleanup.add(() => t.mock.timers.reset())

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
  }

  const createFakeNdc = () => {
    const instances = []
    class FakePeerConnection {
      constructor() {
        this.closed = false
        this._onLocalDescription = null
        this._onLocalCandidate = null
        this._onGatheringStateChange = null
        this._onStateChange = null
        this._onDataChannel = null
        instances.push(this)
      }
      onLocalDescription(cb) { this._onLocalDescription = cb }
      onLocalCandidate(cb) { this._onLocalCandidate = cb }
      onGatheringStateChange(cb) { this._onGatheringStateChange = cb }
      onStateChange(cb) { this._onStateChange = cb }
      onDataChannel(cb) { this._onDataChannel = cb }
      setRemoteDescription() {}
      addRemoteCandidate() {}
      close() { this.closed = true }
      emitLocalDescription(sdp, type = 'answer') { this._onLocalDescription?.(sdp, type) }
      emitLocalCandidate(candidate, mid = '0') { this._onLocalCandidate?.(candidate, mid) }
      emitGatheringState(state) { this._onGatheringStateChange?.(state) }
    }
    return { instances, module: { PeerConnection: FakePeerConnection } }
  }

  // 1. Staggered host, srflx, and relay candidates arriving after 'complete' are all returned.
  {
    const fake = createFakeNdc()
    const bridge = new HostedDirectBridge({
      getTargetPort: () => 3080,
      gatherTimeoutMs: 500,
      loadNdc: async () => fake.module,
    })
    cleanup.add(() => bridge.close())

    let resolved = null
    const pending = bridge.handleSignal({ deviceId: 'win-staggered', offerSdp: 'v=0' }).then((res) => {
      resolved = res
      return res
    })
    await flushMicrotasks()
    const pc = fake.instances[0]
    assert.ok(pc)

    pc.emitLocalDescription('v=0\r\na=answer', 'answer')
    pc.emitGatheringState('complete')

    t.mock.timers.tick(10)
    pc.emitLocalCandidate('candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host', '0')
    await flushMicrotasks()
    assert.equal(resolved, null, 'must not settle immediately on the first drained candidate')

    t.mock.timers.tick(30)
    pc.emitLocalCandidate('candidate:2 1 udp 1686052607 198.51.100.10 50001 typ srflx', '0')
    await flushMicrotasks()
    assert.equal(resolved, null, 'debounce window resets after srflx candidate')

    t.mock.timers.tick(30)
    pc.emitLocalCandidate('candidate:3 1 udp 41885439 203.0.113.10 50002 typ relay', '0')
    await flushMicrotasks()
    assert.equal(resolved, null, 'debounce window resets after relay candidate')

    t.mock.timers.tick(39)
    await flushMicrotasks()
    assert.equal(resolved, null, 'must wait the full 40 ms trailing window after the last candidate')

    t.mock.timers.tick(1)
    const res = await pending
    assert.equal(res.ok, true)
    assert.deepEqual(
      res.candidates.map((c) => c.candidate),
      [
        'candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host',
        'candidate:2 1 udp 1686052607 198.51.100.10 50001 typ srflx',
        'candidate:3 1 udp 41885439 203.0.113.10 50002 typ relay',
      ],
    )
  }

  // 2. Continuous trickling after 'complete' is clamped to the 150 ms cap and does not stall until gatherTimeoutMs.
  {
    const fake = createFakeNdc()
    const bridge = new HostedDirectBridge({
      getTargetPort: () => 3080,
      gatherTimeoutMs: 500,
      loadNdc: async () => fake.module,
    })
    cleanup.add(() => bridge.close())

    let resolved = null
    const pending = bridge.handleSignal({ deviceId: 'win-trickle', offerSdp: 'v=0' }).then((res) => {
      resolved = res
      return res
    })
    await flushMicrotasks()
    const pc = fake.instances[0]

    pc.emitLocalDescription('v=0\r\na=answer', 'answer')
    pc.emitGatheringState('complete')

    for (const elapsed of [25, 50, 75, 100, 125]) {
      t.mock.timers.tick(25)
      pc.emitLocalCandidate(`candidate:${elapsed} 1 udp 1 198.51.100.1 ${50000 + elapsed} typ srflx`, '0')
      await flushMicrotasks()
      assert.equal(resolved, null, `still draining at ${elapsed} ms`)
    }

    t.mock.timers.tick(24)
    await flushMicrotasks()
    assert.equal(resolved, null, 'must not settle before the 150 ms cap')

    t.mock.timers.tick(1)
    const res = await pending
    assert.equal(res.ok, true)
    assert.equal(res.candidates.length, 5)

    // Late candidates arriving after settlement must not mutate the returned list.
    pc.emitLocalCandidate('candidate:late 1 udp 1 203.0.113.9 59999 typ relay', '0')
    assert.equal(res.candidates.length, 5)
  }

  // 3. Zero-candidate completion resolves at the 150 ms cap without waiting for gatherTimeoutMs.
  {
    const fake = createFakeNdc()
    const bridge = new HostedDirectBridge({
      getTargetPort: () => 3080,
      gatherTimeoutMs: 500,
      loadNdc: async () => fake.module,
    })
    cleanup.add(() => bridge.close())

    let resolved = null
    const pending = bridge.handleSignal({ deviceId: 'win-zero', offerSdp: 'v=0' }).then((res) => {
      resolved = res
      return res
    })
    await flushMicrotasks()
    const pc = fake.instances[0]

    pc.emitLocalDescription('v=0\r\na=answer', 'answer')
    pc.emitGatheringState('complete')

    t.mock.timers.tick(149)
    await flushMicrotasks()
    assert.equal(resolved, null)

    t.mock.timers.tick(1)
    const res = await pending
    assert.equal(res.ok, true)
    assert.deepEqual(res.candidates, [])
  }
})

function trackDirectMockTimers(t, cleanup) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  cleanup.add(() => t.mock.timers.reset())
  const mockSetTimeout = globalThis.setTimeout
  const mockClearTimeout = globalThis.clearTimeout
  const active = new Set()
  globalThis.setTimeout = (fn, ms, ...args) => {
    let handle
    handle = mockSetTimeout(() => {
      active.delete(handle)
      fn(...args)
    }, ms)
    active.add(handle)
    return handle
  }
  globalThis.clearTimeout = (handle) => {
    active.delete(handle)
    mockClearTimeout(handle)
  }
  return active
}

function createDirectTestNdc(remoteDescriptionError = null) {
  const instances = []
  class FakePeerConnection {
    constructor() {
      this.closed = false
      this.callbacks = {}
      instances.push(this)
    }
    onLocalDescription(cb) { this.callbacks.localDescription = cb }
    onLocalCandidate(cb) { this.callbacks.localCandidate = cb }
    onGatheringStateChange(cb) { this.callbacks.gatheringState = cb }
    onStateChange(cb) { this.callbacks.state = cb }
    onDataChannel(cb) { this.callbacks.dataChannel = cb }
    setRemoteDescription() {
      if (remoteDescriptionError !== null) throw remoteDescriptionError
    }
    addRemoteCandidate() {}
    close() { this.closed = true }
    emitLocalDescription(sdp, type = 'answer') { this.callbacks.localDescription?.(sdp, type) }
    emitLocalCandidate(candidate, mid = '0') { this.callbacks.localCandidate?.(candidate, mid) }
    emitGatheringState(state) { this.callbacks.gatheringState?.(state) }
    emitStateChange(state) { this.callbacks.state?.(state) }
  }
  return { instances, module: { PeerConnection: FakePeerConnection } }
}

const flushDirectMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

test('HostedDirectBridge: complete drain clears gatherTimeoutMs so debounced candidates survive past 500 ms', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const cleanup = createCleanupStack(t)
  const activeTimers = trackDirectMockTimers(t, cleanup)
  const fake = createDirectTestNdc()
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 500,
    loadNdc: async () => fake.module,
  })
  cleanup.add(() => bridge.close())

  let resolved = null
  const pending = bridge.handleSignal({ deviceId: 'dev-drain', offerSdp: 'v=0' }).then((res) => {
    resolved = res
    return res
  })
  await flushDirectMicrotasks()
  const pc = fake.instances[0]
  assert.ok(pc)

  pc.emitLocalDescription('v=0\r\na=answer', 'answer')
  t.mock.timers.tick(480)
  await flushDirectMicrotasks()
  pc.emitGatheringState('complete')
  await flushDirectMicrotasks()
  assert.equal(activeTimers.size, 1, 'complete drain owns the only pending timer')
  assert.equal(resolved, null)

  t.mock.timers.tick(10)
  pc.emitLocalCandidate('candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host', '0')
  await flushDirectMicrotasks()
  assert.equal(resolved, null)

  t.mock.timers.tick(10)
  await flushDirectMicrotasks()
  assert.equal(resolved, null, 'gatherTimeoutMs must not cut the trailing debounce at 500 ms')

  t.mock.timers.tick(10)
  pc.emitLocalCandidate('candidate:2 1 udp 1686052607 198.51.100.10 50001 typ srflx', '0')
  await flushDirectMicrotasks()
  assert.equal(resolved, null)

  t.mock.timers.tick(20)
  pc.emitLocalCandidate('candidate:3 1 udp 41885439 203.0.113.10 50002 typ relay', '0')
  await flushDirectMicrotasks()
  assert.equal(resolved, null)

  t.mock.timers.tick(39)
  await flushDirectMicrotasks()
  assert.equal(resolved, null, 'the 530 ms relay candidate extends the trailing window to 570 ms')

  t.mock.timers.tick(1)
  const res = await pending
  assert.equal(res.ok, true)
  assert.equal(res.answerSdp, 'v=0\r\na=answer')
  assert.deepEqual(res.candidates.map((c) => c.candidate), [
    'candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host',
    'candidate:2 1 udp 1686052607 198.51.100.10 50001 typ srflx',
    'candidate:3 1 udp 41885439 203.0.113.10 50002 typ relay',
  ])
  assert.equal(activeTimers.size, 1, 'only the post-signal handshake timeout remains active')
  bridge.close()
  assert.equal(activeTimers.size, 0, 'closing the bridge clears all timers')
})

test('HostedDirectBridge: session close during debounce or signal error clears timers and never returns ok', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const cleanup = createCleanupStack(t)
  const activeTimers = trackDirectMockTimers(t, cleanup)

  const expectClosed = async (bridge, pending, getResolved, reason) => {
    await flushDirectMicrotasks()
    assert.deepEqual(getResolved(), { ok: false, reason })
    assert.equal(bridge.stats().activeSessions, 0)
    assert.equal(activeTimers.size, 0, 'closing must clear every pending timer')
    t.mock.timers.tick(600)
    await flushDirectMicrotasks()
    assert.deepEqual(getResolved(), { ok: false, reason })
    assert.equal((await pending).ok, false)
  }

  for (const mode of ['failed', 'close', 'revoke']) {
    const fake = createDirectTestNdc()
    const bridge = new HostedDirectBridge({
      getTargetPort: () => 3080,
      gatherTimeoutMs: 500,
      loadNdc: async () => fake.module,
    })
    cleanup.add(() => bridge.close())
    let resolved = null
    const pending = bridge.handleSignal({ deviceId: 'dev-close', offerSdp: 'v=0' }).then((res) => {
      resolved = res
      return res
    })
    await flushDirectMicrotasks()
    const pc = fake.instances[0]
    assert.ok(pc)
    pc.emitLocalDescription('v=0\r\na=answer', 'answer')
    pc.emitGatheringState('complete')
    pc.emitLocalCandidate('candidate:host 1 udp 1 192.168.1.10 50000 typ host', '0')
    await flushDirectMicrotasks()
    assert.equal(activeTimers.size, 1, `${mode}: debounce timer is pending`)
    t.mock.timers.tick(10)
    await flushDirectMicrotasks()
    assert.equal(resolved, null, `${mode}: still inside the debounce window`)
    if (mode === 'failed') {
      pc.emitStateChange('failed')
    } else if (mode === 'close') {
      bridge.close()
    } else {
      assert.equal(bridge.revokeDevice('dev-close'), 1)
    }
    await expectClosed(bridge, pending, () => resolved, 'session-closed')
  }

  const fake = createDirectTestNdc(new Error('set-remote-failed'))
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 500,
    loadNdc: async () => fake.module,
  })
  cleanup.add(() => bridge.close())
  let resolved = null
  const pending = bridge.handleSignal({ deviceId: 'dev-remote-fail', offerSdp: 'v=0' }).then((res) => {
    resolved = res
    return res
  })
  // The response reason comes from the closed failure vocabulary, never from
  // the thrown message, so the offer failure reports `invalid-offer`.
  await expectClosed(bridge, pending, () => resolved, 'invalid-offer')
})

function createDirectClientHarness(options = {}) {
  let timerId = 0
  const timeouts = new Map()
  const intervals = new Map()
  const docListeners = new Map()
  const winListeners = new Map()
  const connListeners = new Map()
  const state = {
    signalCalls: 0,
    peers: [],
    dcs: [],
    getStats: options.getStats || null,
    iceResponder: options.iceResponder || (() => ({
      ok: true,
      status: 200,
      body: { ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] },
    })),
    signalResponder: options.signalResponder || (() => ({
      ok: true,
      status: 200,
      body: { ok: true, sessionId: 's1', answerSdp: 'v=0\r\nans', answerType: 'answer', candidates: [] },
    })),
    roadBResponder: options.roadBResponder || null,
  }

  class FakeDc {
    constructor(label) {
      this.label = label
      this.readyState = 'connecting'
      this.sent = []
    }
    send(raw) { this.sent.push(raw) }
    close() { this.readyState = 'closed' }
  }
  class FakePeerConnection {
    constructor() {
      this.closed = false
      this.connectionState = 'new'
      this.iceConnectionState = 'new'
      this.iceGatheringState = 'complete'
      this.localDescription = { sdp: 'v=0\r\noffer', type: 'offer' }
      state.peers.push(this)
    }
    createDataChannel(label) {
      const dc = new FakeDc(label)
      state.dcs.push(dc)
      this.dc = dc
      return dc
    }
    createOffer() { return Promise.resolve({ sdp: 'v=0\r\noffer', type: 'offer' }) }
    setLocalDescription() { return Promise.resolve() }
    setRemoteDescription() {
      if (this.dc) {
        this.iceConnectionState = 'connected'
        this.dc.readyState = 'open'
        this.dc.onopen?.()
      }
      return Promise.resolve()
    }
    addIceCandidate() { return Promise.resolve() }
    getStats() { return Promise.resolve(state.getStats ? state.getStats() : new Map()) }
    close() { this.closed = true; this.connectionState = 'closed'; this.iceConnectionState = 'closed' }
  }

  const fakeWindow = {
    location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
    __DSH_PWA__: { hosted: { routeId: 'abcd', stunServers: ['stun:s.test:19393'] } },
    RTCPeerConnection: FakePeerConnection,
    WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
    addEventListener: (ev, fn) => winListeners.set(ev, fn),
    fetch: async (url, init) => {
      if (String(url).includes('/pwa/direct/ice')) {
        const resp = await state.iceResponder(init)
        return {
          ok: Boolean(resp.ok),
          status: resp.status ?? 200,
          json: async () => {
            if (resp.abortableBody) {
              return await new Promise((_, reject) => {
                const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
                if (init?.signal?.aborted) { fail(); return }
                init?.signal?.addEventListener('abort', fail, { once: true })
              })
            }
            return resp.body
          },
        }
      }
      if (String(url).includes('/pwa/direct/signal')) {
        state.signalCalls += 1
        const resp = await state.signalResponder(state.signalCalls)
        return {
          ok: Boolean(resp.ok),
          status: resp.status,
          json: async () => {
            if (resp.abortableBody) {
              return await new Promise((_, reject) => {
                const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
                if (init?.signal?.aborted) { fail(); return }
                init?.signal?.addEventListener('abort', fail, { once: true })
              })
            }
            if (resp.nonJson) throw new Error('not-json')
            return resp.body
          },
        }
      }
      if (state.roadBResponder) {
        return await state.roadBResponder(url, init)
      }
      return { ok: true, status: 200, json: async () => ({}) }
    },
  }
  const fakeDocument = {
    visibilityState: 'visible',
    addEventListener: (ev, fn) => docListeners.set(ev, fn),
  }
  const ctx = vm.createContext({
    window: fakeWindow,
    document: fakeDocument,
    navigator: {
      connection: { addEventListener: (ev, fn) => connListeners.set(ev, fn) },
    },
    RTCPeerConnection: FakePeerConnection,
    AbortController: globalThis.AbortController,
    Headers: globalThis.Headers,
    ReadableStream: globalThis.ReadableStream,
    Response: globalThis.Response,
    URL, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, Map, Date,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setInterval: (fn, ms) => { const id = ++timerId; intervals.set(id, { fn, ms }); return id },
    clearInterval: (id) => intervals.delete(id),
    setTimeout: (fn, ms) => { const id = ++timerId; timeouts.set(id, { fn, ms }); return id },
    clearTimeout: (id) => timeouts.delete(id),
  })
  const flush = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)) }
  const timeoutEntries = (ms) => [...timeouts.entries()].filter(([, t]) => t.ms === ms)
  const timeoutByMs = (ms) => timeoutEntries(ms)[0]
  const fireTimer = (entry) => { timeouts.delete(entry[0]); entry[1].fn() }
  const boot = async () => {
    vm.runInContext(DIRECT_CLIENT_JS, ctx)
    await flush()
  }
  return {
    ctx,
    fakeWindow,
    document: fakeDocument,
    state,
    timeouts,
    intervals,
    docListeners,
    winListeners,
    connListeners,
    flush,
    timeoutEntries,
    timeoutByMs,
    fireTimer,
    boot,
  }
}

test('direct-client.js: online and debounced connection change probe a healthy direct session instead of tearing it down', async () => {
  const h = createDirectClientHarness()
  await h.boot()
  const dc = h.state.dcs[0]
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.equal(dc.readyState, 'open')
  assert.equal(h.state.signalCalls, 1)
  const pings = () => dc.sent.filter((raw) => JSON.parse(raw).t === 'ping')
  const pingsBefore = pings().length

  // window online must probe, not tear down.
  h.winListeners.get('online')()
  assert.equal(h.state.signalCalls, 1, 'online must not reconnect a healthy direct session')
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().fallbacks, 0)
  assert.equal(pings().length, pingsBefore + 1, 'online must send a liveness ping')
  assert.ok(h.timeoutByMs(2500), 'online probe must arm the liveness timeout')
  const probe = JSON.parse(pings()[pings().length - 1])
  dc.onmessage({ data: JSON.stringify({ t: 'pong', ts: probe.ts }) })
  await h.flush()
  assert.equal(h.timeoutByMs(2500), undefined, 'pong settles the probe')
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.equal(h.state.peers[0].closed, false)

  // Rapid navigator.connection change events coalesce into one probe after the debounce.
  h.connListeners.get('change')()
  h.connListeners.get('change')()
  h.connListeners.get('change')()
  assert.equal(h.timeoutEntries(300).length, 1, 'burst must keep only one debounce timer')
  assert.equal(pings().length, pingsBefore + 1, 'burst must not probe before debounce')
  h.fireTimer(h.timeoutByMs(300))
  assert.equal(pings().length, pingsBefore + 2, 'debounced change sends exactly one probe')
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.equal(h.state.signalCalls, 1)

  // No pong: the probe detects the broken path, then tears down and reconnects immediately.
  const probeTimeout = h.timeoutByMs(2500)
  assert.ok(probeTimeout, 'probe timeout must be armed')
  h.fireTimer(probeTimeout)
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'road-b')
  assert.equal(h.fakeWindow.__DSH_PWA__.connectionState?.reason, 'visibility-liveness-timeout')
  const reconnect = h.timeoutByMs(0)
  assert.ok(reconnect, 'failed probe must schedule immediate reconnect')
  h.fireTimer(reconnect)
  await h.flush()
  assert.equal(h.state.signalCalls, 2)
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
})

test('direct-client.js: online and connection change do not interrupt an in-flight connecting handshake', async () => {
  let resolveSignal = null
  const pendingSignal = new Promise((resolve) => { resolveSignal = resolve })
  const h = createDirectClientHarness({
    signalResponder: () => pendingSignal,
  })
  await h.boot()
  assert.equal(h.fakeWindow.__DSH_PWA__.connectionState?.phase, 'connecting')
  assert.equal(h.state.signalCalls, 1)
  assert.equal(h.state.peers.length, 1)
  assert.equal(h.state.peers[0].closed, false)
  assert.equal(h.state.dcs[0].readyState, 'connecting')

  h.winListeners.get('online')()
  h.connListeners.get('change')()
  h.connListeners.get('change')()
  await h.flush()
  assert.equal(h.state.signalCalls, 1, 'no extra attempt while handshake is in flight')
  assert.equal(h.state.peers[0].closed, false, 'peer connection must survive online/change')
  assert.equal(h.fakeWindow.__DSH_PWA__.connectionState?.phase, 'connecting')
  assert.equal(h.timeoutEntries(0).length, 0, 'online must not schedule immediate reconnect')
  assert.equal(h.timeoutEntries(300).length, 0, 'change during handshake must not arm a debounce')
  assert.equal(h.timeoutEntries(1000).length, 0)

  resolveSignal({
    ok: true,
    status: 200,
    body: { ok: true, sessionId: 's1', answerSdp: 'v=0\r\nans', answerType: 'answer', candidates: [] },
  })
  await h.flush()
  assert.equal(h.fakeWindow.__DSH_PWA__.connectionState?.phase, 'direct')
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.equal(h.state.signalCalls, 1)
})

test('direct-client.js: rapid navigator.connection change bursts coalesce into one reconnect when direct is down', async () => {
  const h = createDirectClientHarness({
    signalResponder: () => ({ ok: false, status: 502, body: { ok: false, reason: 'upstream-unreachable' } }),
  })
  await h.boot()
  assert.equal(h.state.signalCalls, 1)
  assert.ok(h.timeoutByMs(1000), 'initial failure schedules 1000ms backoff')

  for (let i = 0; i < 5; i += 1) h.connListeners.get('change')()
  assert.equal(h.timeoutEntries(300).length, 1, 'burst coalesces into one debounce timer')
  assert.ok(h.timeoutByMs(1000), 'debounce must not clear pending backoff early')
  h.fireTimer(h.timeoutByMs(300))
  assert.equal(h.timeoutByMs(1000), undefined, 'debounced change clears pending backoff')
  const immediate = h.timeoutByMs(0)
  assert.ok(immediate, 'burst schedules one immediate reconnect')
  h.fireTimer(immediate)
  await h.flush()
  assert.equal(h.state.signalCalls, 2, 'burst causes exactly one additional reconnect attempt')
  assert.ok(h.timeoutByMs(1000), 'failed reconnect returns to backoff')
})

test('direct-client.js: bare and non-JSON HTTP 503 stay retryable instead of setting directDisabled', async () => {
  const firstResponses = [
    { name: 'non-json-503', status: 503, ok: false, nonJson: true },
    { name: 'bare-json-503', status: 503, ok: false, body: { ok: false } },
  ]
  for (const first of firstResponses) {
    const h = createDirectClientHarness({
      signalResponder: (call) => {
        if (call === 1) return first
        return { ok: true, status: 200, body: { ok: true, sessionId: 's1', answerSdp: 'v=0\r\nans', answerType: 'answer', candidates: [] } }
      },
    })
    await h.boot()
    assert.equal(h.state.signalCalls, 1, first.name)
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'road-b', first.name)
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().iceRestarts, 1, `${first.name}: transient 503 schedules backoff`)
    const retry = h.timeoutByMs(1000)
    assert.ok(retry, `${first.name}: 1000ms retry timer must be pending`)
    h.fireTimer(retry)
    await h.flush()
    assert.equal(h.state.signalCalls, 2, `${first.name}: retry must be allowed`)
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct', `${first.name}: retry succeeds later`)
  }
})

test('HostedDirectBridge: dc.onError ignores stale DataChannel callbacks from closed or replaced channels', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const logs = []
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    loadNdc: async () => harness.ndc,
    onLog: (msg) => logs.push(msg),
  })
  try {
    await signalAndDrain(bridge, { deviceId: 'dev-stale', offerSdp: 'v=0' }, t)
    const pc = harness.peers[0]
    const dcOld = new harness.MockDc('dsh-direct', true)
    const dcLive = new harness.MockDc('dsh-direct', true)
    pc.emitDataChannel(dcOld)
    pc.emitDataChannel(dcLive)
    assert.equal(bridge.stats().activeSessions, 1)

    dcOld.emitError('stale-replaced-error')
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 1, 'stale error from a replaced dc must not close the live session')
    assert.equal(pc.closed, false)
    assert.equal(logs.length, 0, 'stale error must be ignored before logging')

    dcLive.emitError('live-dc-error')
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 0, 'error from the live dc still closes the session')
    assert.equal(pc.closed, true)
    assert.ok(logs.some((line) => line.includes('dc error')))
    assert.ok(!logs.some((line) => line.includes('live-dc-error')), 'raw callback error text is not logged')

    dcLive.emitError('after-close-error')
    await flushMicrotasks()
    assert.equal(logs.filter((line) => line.includes('dc error')).length, 1, 'late error after close is ignored')
  } finally {
    bridge.close()
  }
})

test('HostedDirectBridge: evicting a session mid-gather cancels gather timers and resolves handleSignal as session-closed', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const cleanup = createCleanupStack(t)
  const activeTimers = trackDirectMockTimers(t, cleanup)
  const fake = createDirectTestNdc()
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    maxSessionsPerDevice: 1,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    loadNdc: async () => fake.module,
  })
  cleanup.add(() => bridge.close())

  let resolvedA = null
  const pendingA = bridge.handleSignal({ deviceId: 'dev-evict', offerSdp: 'v=0' }).then((res) => {
    resolvedA = res
    return res
  })
  await flushDirectMicrotasks()
  const pcA = fake.instances[0]
  assert.ok(pcA)
  assert.equal(resolvedA, null, 'first session is still gathering')
  assert.equal(bridge.stats().activeSessions, 1)

  let resolvedB = null
  const pendingB = bridge.handleSignal({ deviceId: 'dev-evict', offerSdp: 'v=0' }).then((res) => {
    resolvedB = res
    return res
  })
  await flushDirectMicrotasks()
  const resA = await pendingA
  assert.deepEqual(resA, { ok: false, reason: 'session-closed' }, 'evicted session resolves promptly via cancelGather')
  assert.equal(pcA.closed, true, 'evicted session closes its peer connection')
  assert.equal(bridge.stats().activeSessions, 1, 'replacement session stays active')
  assert.equal(fake.instances.length, 2)
  const pcB = fake.instances[1]
  assert.equal(resolvedB, null, 'replacement session remains in gather')

  pcB.emitLocalDescription('v=0\r\na=answer', 'answer')
  pcB.emitLocalCandidate('candidate:1 1 udp 1 192.168.1.10 50000 typ host', '0')
  pcB.emitGatheringState('complete')
  t.mock.timers.tick(50)
  const resB = await pendingB
  assert.equal(resB.ok, true)
  assert.equal(bridge.stats().activeSessions, 1)
  bridge.close()
  assert.equal(activeTimers.size, 0, 'closing the bridge clears every remaining timer')
})

function createDirectClientMockTimerHarness(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const docListeners = new Map()
  const winListeners = new Map()
  const connListeners = new Map()
  const events = []
  const state = {
    signalCalls: 0,
    signalInits: [],
    peers: [],
    dcs: [],
    signalResponder: options.signalResponder || (() => ({
      ok: true,
      status: 200,
      body: { ok: true, sessionId: 's1', answerSdp: 'v=0\r\nans', answerType: 'answer', candidates: [] },
    })),
  }

  class FakeDc {
    constructor(label) {
      this.label = label
      this.readyState = 'connecting'
      this.sent = []
      this.onopen = null
      this.onmessage = null
      this.onclose = null
      this.onerror = null
    }
    send(raw) { this.sent.push(raw) }
    close() { this.readyState = 'closed' }
  }
  class FakePeerConnection {
    constructor() {
      this.closed = false
      this.connectionState = 'new'
      this.iceConnectionState = 'new'
      this.iceGatheringState = 'complete'
      this.localDescription = { sdp: 'v=0\r\noffer', type: 'offer' }
      state.peers.push(this)
    }
    createDataChannel(label) {
      const dc = new FakeDc(label)
      state.dcs.push(dc)
      this.dc = dc
      return dc
    }
    createOffer() { return Promise.resolve({ sdp: 'v=0\r\noffer', type: 'offer' }) }
    setLocalDescription() { return Promise.resolve() }
    setRemoteDescription() {
      if (this.dc) {
        this.iceConnectionState = 'connected'
        this.dc.readyState = 'open'
        this.dc.onopen?.()
      }
      return Promise.resolve()
    }
    addIceCandidate() { return Promise.resolve() }
    close() { this.closed = true; this.connectionState = 'closed'; this.iceConnectionState = 'closed' }
  }

  const fakeWindow = {
    location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
    __DSH_PWA__: { hosted: { routeId: 'abcd', stunServers: ['stun:s.test:19393'] } },
    RTCPeerConnection: FakePeerConnection,
    WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
    addEventListener: (ev, fn) => winListeners.set(ev, fn),
    dispatchEvent: (ev) => {
      events.push({ type: ev.type, detail: ev.detail, at: Date.now() })
      return true
    },
    fetch: async (url, init) => {
      if (String(url).includes('/pwa/direct/ice')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] }) }
      }
      if (String(url).includes('/pwa/direct/signal')) {
        state.signalCalls += 1
        state.signalInits.push(init)
        const resp = await state.signalResponder(state.signalCalls, init)
        return {
          ok: Boolean(resp.ok),
          status: resp.status,
          json: async () => {
            if (resp.nonJson) throw new Error('not-json')
            if (typeof resp.json === 'function') return resp.json()
            return resp.body
          },
        }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    },
  }
  class FakeCustomEvent {
    constructor(type, init) {
      this.type = type
      this.detail = init && init.detail
    }
  }
  const ctx = vm.createContext({
    window: fakeWindow,
    CustomEvent: FakeCustomEvent,
    document: {
      visibilityState: 'visible',
      addEventListener: (ev, fn) => docListeners.set(ev, fn),
    },
    navigator: {
      connection: { addEventListener: (ev, fn) => connListeners.set(ev, fn) },
    },
    RTCPeerConnection: FakePeerConnection,
    AbortController: globalThis.AbortController,
    Headers: globalThis.Headers,
    ReadableStream: globalThis.ReadableStream,
    Response: globalThis.Response,
    URL, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, Map, Date,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: (fn, ms, ...args) => globalThis.setTimeout(fn, ms, ...args),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  })
  const flush = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)) }
  const boot = async () => {
    vm.runInContext(DIRECT_CLIENT_JS, ctx)
    await flush()
  }
  return { ctx, fakeWindow, state, events, docListeners, winListeners, connListeners, flush, boot }
}

test('direct-client.js: stalled 503 response body keeps the 8s abort timer active and clears connecting', async (t) => {
  let aborted = false
  const h = createDirectClientMockTimerHarness(t, {
    signalResponder: (call, init) => {
      if (call === 1) {
        return {
          ok: false,
          status: 503,
          json: () => new Promise((_resolve, reject) => {
            const signal = init && init.signal
            const fail = () => {
              aborted = true
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
            }
            if (!signal) return
            if (signal.aborted) fail()
            else signal.addEventListener('abort', fail, { once: true })
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        body: { ok: true, sessionId: 's1', answerSdp: 'v=0\r\nans', answerType: 'answer', candidates: [] },
      }
    },
  })
  await h.boot()
  assert.equal(h.fakeWindow.__DSH_PWA__.connectionState?.phase, 'connecting')
  assert.equal(h.state.signalCalls, 1)

  t.mock.timers.tick(7999)
  await h.flush()
  assert.equal(aborted, false, 'abort must not fire before 8s')
  assert.equal(h.fakeWindow.__DSH_PWA__.connectionState?.phase, 'connecting', 'stalled body still connecting at 7999ms')

  t.mock.timers.tick(1)
  await h.flush()
  assert.equal(aborted, true, '8s abort timer must fire while body is unread')
  assert.equal(h.fakeWindow.__DSH_PWA__.connectionState?.phase, 'road-b')
  // The body read itself was aborted by the signal watchdog, so the truthful
  // failure reason is the timeout, not the HTTP status.
  assert.equal(h.fakeWindow.__DSH_PWA__.connectionState?.reason, 'signal-timeout')
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().iceRestarts, 1, 'transient 503 schedules retry after abort')

  t.mock.timers.tick(1000)
  await h.flush()
  assert.equal(h.state.signalCalls, 2, 'retry happens after abort cleared connecting')
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
})

test('direct-client.js: repeated connection changes can not extend an in-flight dead-channel probe', async (t) => {
  const h = createDirectClientMockTimerHarness(t)
  await h.boot()
  const dc = h.state.dcs[0]
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  const pings = () => dc.sent.filter((raw) => JSON.parse(raw).t === 'ping')

  h.connListeners.get('change')()
  t.mock.timers.tick(300)
  await h.flush()
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.equal(pings().length, 1, 'first connection change sends one probe ping')
  t.mock.timers.tick(700)
  await h.flush()

  h.connListeners.get('change')()
  t.mock.timers.tick(300)
  await h.flush()
  t.mock.timers.tick(700)
  await h.flush()
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct', 'still inside original probe deadline')
  assert.equal(pings().length, 1, 'in-flight probe is not reset or re-sent')

  h.connListeners.get('change')()
  t.mock.timers.tick(300)
  await h.flush()
  t.mock.timers.tick(500)
  await h.flush()
  const fallback = h.events.find((ev) => ev.detail?.phase === 'road-b' && ev.detail?.reason === 'visibility-liveness-timeout')
  assert.ok(fallback, 'silent channel must fall back when the original probe deadline expires')
  assert.equal(fallback.at, 2800, 'fallback occurs at first probe (300ms debounce + 2500ms deadline), not extended by later changes')
  assert.equal(pings().length, 1, 'no extra probe pings were sent during the burst')
  assert.ok(h.fakeWindow.__DSH_PWA__.directStats().fallbacks >= 1)
})

test('direct-client.js: quick eviction backs off until the channel stays open for the stability window', async (t) => {
  const h = createDirectClientMockTimerHarness(t)
  await h.boot()
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')

  // First quick eviction: restartAttempt started at 0, so the first retry uses 1s.
  h.state.dcs[0].onclose()
  await h.flush()
  t.mock.timers.tick(999)
  await h.flush()
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'road-b')
  assert.equal(h.state.signalCalls, 1)
  t.mock.timers.tick(1)
  await h.flush()
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.equal(h.state.signalCalls, 2)

  // Second quick eviction before 15s stable window: backoff grows to 2s.
  h.state.dcs[1].onclose()
  await h.flush()
  t.mock.timers.tick(1999)
  await h.flush()
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'road-b')
  assert.equal(h.state.signalCalls, 2, 'open must not reset restartAttempt before stability window')
  t.mock.timers.tick(1)
  await h.flush()
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  assert.equal(h.state.signalCalls, 3)

  // Third quick eviction: backoff grows to 4s.
  h.state.dcs[2].onclose()
  await h.flush()
  t.mock.timers.tick(3999)
  await h.flush()
  assert.equal(h.state.signalCalls, 3, 'backoff continues growing across quick evictions')
  t.mock.timers.tick(1)
  await h.flush()
  assert.equal(h.state.signalCalls, 4)
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')

  // Staying open for STABLE_DIRECT_MS resets restartAttempt back to 0.
  t.mock.timers.tick(15000)
  await h.flush()
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
  h.state.dcs[3].onclose()
  await h.flush()
  t.mock.timers.tick(999)
  await h.flush()
  assert.equal(h.state.signalCalls, 4, 'after stable open the next retry is 1s again')
  t.mock.timers.tick(1)
  await h.flush()
  assert.equal(h.state.signalCalls, 5)
})

test('HostedDirectBridge: three active clients on a 2-session device cap settle without evicting healthy sessions', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    maxSessionsPerDevice: 2,
    loadNdc: async () => harness.ndc,
  })
  try {
    const r1 = await signalAndDrain(bridge, { deviceId: 'dev-three', offerSdp: 'v=0' }, t)
    const dc1 = new harness.MockDc('dsh-direct', true)
    harness.peers[0].emitDataChannel(dc1)
    const r2 = await signalAndDrain(bridge, { deviceId: 'dev-three', offerSdp: 'v=0' }, t)
    const dc2 = new harness.MockDc('dsh-direct', true)
    harness.peers[1].emitDataChannel(dc2)
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal(bridge.stats().activeSessions, 2)

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await bridge.handleSignal({ deviceId: 'dev-three', offerSdp: 'v=0' })
      assert.deepEqual(res, { ok: false, reason: 'session-cap-reached' }, `attempt ${attempt}: retryable cap rejection`)
      assert.equal(bridge.stats().activeSessions, 2)
      assert.equal(harness.peers[0].closed, false, 'healthy client 1 must not be evicted')
      assert.equal(harness.peers[1].closed, false, 'healthy client 2 must not be evicted')
      assert.equal(dc1.closed, false)
      assert.equal(dc2.closed, false)
    }
  } finally {
    bridge.close()
  }
})

test('HostedDirectBridge: eviction prefers unopened or disconnected sessions over healthy open ones', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    maxSessionsPerDevice: 2,
    loadNdc: async () => harness.ndc,
  })
  try {
    await signalAndDrain(bridge, { deviceId: 'dev-pref', offerSdp: 'v=0' }, t)
    const dcA = new harness.MockDc('dsh-direct', true)
    harness.peers[0].emitDataChannel(dcA)
    await signalAndDrain(bridge, { deviceId: 'dev-pref', offerSdp: 'v=0' }, t)
    assert.equal(bridge.stats().activeSessions, 2)

    // Third session evicts the unopened session B instead of healthy open A.
    const rC = await signalAndDrain(bridge, { deviceId: 'dev-pref', offerSdp: 'v=0' }, t)
    assert.equal(rC.ok, true)
    assert.equal(harness.peers[0].closed, false, 'healthy open session must be preserved')
    assert.equal(dcA.closed, false)
    assert.equal(harness.peers[1].closed, true, 'older unopened session must be evicted first')
    assert.equal(bridge.stats().activeSessions, 2)

    // Mark A disconnected: a disconnected open session is eligible before healthy open C.
    const dcC = new harness.MockDc('dsh-direct', true)
    harness.peers[2].emitDataChannel(dcC)
    harness.peers[0].emitState('disconnected')
    const rD = await signalAndDrain(bridge, { deviceId: 'dev-pref', offerSdp: 'v=0' }, t)
    assert.equal(rD.ok, true)
    assert.equal(harness.peers[0].closed, true, 'disconnected session must be evicted before healthy open one')
    assert.equal(harness.peers[2].closed, false, 'healthy open session C must be preserved')
    assert.equal(bridge.stats().activeSessions, 2)
  } finally {
    bridge.close()
  }
})

test('HostedDirectBridge: a failed offer at full cap does not evict the healthy existing session', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  let failRemoteDescription = false
  const BasePeerConnection = harness.ndc.PeerConnection
  harness.ndc.PeerConnection = class extends BasePeerConnection {
    setRemoteDescription(sdp, type) {
      if (failRemoteDescription) throw new Error('set-remote-failed')
      return super.setRemoteDescription(sdp, type)
    }
  }
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    maxSessionsPerDevice: 1,
    loadNdc: async () => harness.ndc,
  })
  try {
    await signalAndDrain(bridge, { deviceId: 'dev-fail-offer', offerSdp: 'v=0' }, t)
    const pc = harness.peers[0]
    const dc = new harness.MockDc('dsh-direct', true)
    pc.emitDataChannel(dc)
    assert.equal(bridge.stats().activeSessions, 1)

    failRemoteDescription = true
    const res = await bridge.handleSignal({ deviceId: 'dev-fail-offer', offerSdp: 'v=0' })
    assert.deepEqual(res, { ok: false, reason: 'invalid-offer' })
    assert.equal(bridge.stats().activeSessions, 1, 'healthy session must remain active')
    assert.equal(pc.closed, false, 'healthy peer connection must stay open')
    assert.equal(dc.closed, false, 'healthy data channel must stay open')
  } finally {
    bridge.close()
  }
})

test('HostedDirectBridge: session close destroys paused upstream HTTP responses and ended requests', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const { EventEmitter } = require('node:events')
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  cleanup.add(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const originalRequest = http.request
  let resPaused = 0
  let resDestroyed = 0
  let reqDestroyed = 0
  let capturedRes = null
  class FakeUpstreamRes extends EventEmitter {
    constructor() {
      super()
      this.statusCode = 200
      this.headers = { 'content-type': 'text/plain' }
    }
    pause() { resPaused += 1 }
    resume() {}
    destroy() { resDestroyed += 1 }
  }
  class FakeUpstreamReq extends EventEmitter {
    constructor(onResponse) {
      super()
      this.onResponse = onResponse
    }
    end() {
      capturedRes = new FakeUpstreamRes()
      this.onResponse(capturedRes)
    }
    write() { return true }
    destroy() { reqDestroyed += 1 }
  }
  http.request = (_options, onResponse) => new FakeUpstreamReq(onResponse)
  cleanup.add(() => { http.request = originalRequest })
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    loadNdc: async () => harness.ndc,
  })
  cleanup.add(() => bridge.close())

  await signalAndDrain(bridge, { deviceId: 'dev-upstream', offerSdp: 'v=0' }, t)
  const pc = harness.peers[0]
  const dc = new harness.MockDc('dsh-direct', true)
  dc.bufferedAmount = () => 512 * 1024
  pc.emitDataChannel(dc)
  dc.emitMessage({ t: 'req', id: 'h1', method: 'GET', path: '/api/stream', headers: {} })
  await flushMicrotasks()
  assert.ok(capturedRes, 'upstream response received')

  capturedRes.emit('data', Buffer.alloc(80 * 16 * 1024, 1))
  await flushMicrotasks()
  assert.ok(resPaused > 0, 'backpressure must pause the upstream response')
  assert.equal(resDestroyed, 0)

  assert.equal(bridge.revokeDevice('dev-upstream'), 1)
  assert.ok(resDestroyed > 0, 'closing the session must destroy the paused upstream response')
  assert.ok(reqDestroyed > 0, 'closing the session must destroy the ended upstream request')
  assert.equal(bridge.stats().activeSessions, 0)
})

test('HostedDirectBridge: close and revocations during a pending loadNdc prevent session admission', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const cases = [
    { name: 'close', act: (bridge) => bridge.close(), reason: 'bridge-closed' },
    { name: 'revokeDevice', act: (bridge) => bridge.revokeDevice('dev-race'), reason: 'device-revoked' },
    { name: 'revokeAllDevices', act: (bridge) => bridge.revokeAllDevices(), reason: 'revoked' },
  ]
  for (const tc of cases) {
    let resolveLoad = null
    const deferred = new Promise((resolve) => { resolveLoad = resolve })
    const fake = createDirectTestNdc()
    const bridge = new HostedDirectBridge({
      getTargetPort: () => 3080,
      handshakeTimeoutMs: 5000,
      idleTimeoutMs: 5000,
      loadNdc: () => deferred,
    })
    const pending = bridge.handleSignal({ deviceId: 'dev-race', offerSdp: 'v=0' })
    await flushDirectMicrotasks()
    tc.act(bridge)
    resolveLoad(fake.module)
    const res = await pending
    assert.equal(res.ok, false, tc.name)
    assert.equal(res.reason, tc.reason, tc.name)
    assert.equal(bridge.stats().activeSessions, 0, `${tc.name}: no session admitted`)
    assert.equal(fake.instances.length, 0, `${tc.name}: no PeerConnection created`)
  }
})

test('HostedDirectBridge: post-answer channel that never opens closes at handshakeTimeoutMs', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 180,
    idleTimeoutMs: 5000,
    loadNdc: async () => harness.ndc,
  })
  try {
    const res = await signalAndDrain(bridge, { deviceId: 'dev-preopen', offerSdp: 'v=0' }, t)
    assert.equal(res.ok, true)
    const pc = harness.peers[0]
    const dc = new harness.MockDc('dsh-direct', false)
    pc.emitDataChannel(dc)
    assert.equal(bridge.stats().activeSessions, 1)
    t.mock.timers.tick(179)
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 1, 'pre-open session stays until handshake timeout')
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 0, 'pre-open channel must close at handshake timeout')
    assert.equal(dc.closed, true)
    assert.equal(pc.closed, true)
  } finally {
    bridge.close()
  }
})

test('HostedDirectBridge: dc.onClosed ignores stale DataChannel callbacks from closed or replaced channels', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    loadNdc: async () => harness.ndc,
  })
  try {
    await signalAndDrain(bridge, { deviceId: 'dev-stale-close', offerSdp: 'v=0' }, t)
    const pc = harness.peers[0]
    const dcOld = new harness.MockDc('dsh-direct', true)
    const dcLive = new harness.MockDc('dsh-direct', true)
    pc.emitDataChannel(dcOld)
    pc.emitDataChannel(dcLive)
    dcOld.emitClosed()
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 1, 'stale close from replaced dc must not close live session')
    assert.equal(pc.closed, false)
    assert.equal(dcLive.closed, false)
    dcLive.emitClosed()
    await flushMicrotasks()
    assert.equal(bridge.stats().activeSessions, 0, 'close event from live dc still closes session')
    assert.equal(pc.closed, true)
  } finally {
    bridge.close()
  }
})

test('HostedDirectBridge: replacing the DataChannel discards queued outbound frames', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    loadNdc: async () => harness.ndc,
  })
  try {
    await signalAndDrain(bridge, { deviceId: 'dev-replace-dc', offerSdp: 'v=0' }, t)
    const pc = harness.peers[0]
    const dcOld = new harness.MockDc('dsh-direct', true)
    dcOld.bufferedAmount = () => 512 * 1024
    pc.emitDataChannel(dcOld)
    dcOld.emitMessage({ t: 'ping', ts: 1 })
    dcOld.emitMessage({ t: 'ping', ts: 2 })
    await flushMicrotasks()
    assert.equal(dcOld.sent.length, 0, 'backpressure keeps old frames queued')

    const dcNew = new harness.MockDc('dsh-direct', true)
    pc.emitDataChannel(dcNew)
    assert.equal(dcNew.sent.length, 0, 'replacement channel must not receive old queued frames')
    dcNew.emitMessage({ t: 'ping', ts: 3 })
    await flushMicrotasks()
    assert.equal(dcNew.sent.length, 1)
    assert.equal(JSON.parse(dcNew.sent[0]).ts, 3, 'only the new ping is answered on the replacement channel')
    assert.equal(dcOld.sent.length, 0)
  } finally {
    bridge.close()
  }
})

test('HostedDirectBridge: outQueue backpressure pauses upstream at >= 64 frames and resumes at <= 16 frames', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const { EventEmitter } = require('node:events')
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  cleanup.add(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const originalRequest = http.request
  let resPaused = 0
  let resResumed = 0
  let capturedRes = null
  class FakeUpstreamRes extends EventEmitter {
    constructor() {
      super()
      this.statusCode = 200
      this.headers = { 'content-type': 'application/octet-stream' }
    }
    pause() { resPaused += 1 }
    resume() { resResumed += 1 }
    destroy() {}
  }
  class FakeUpstreamReq extends EventEmitter {
    constructor(onResponse) {
      super()
      this.onResponse = onResponse
    }
    end() {
      capturedRes = new FakeUpstreamRes()
      this.onResponse(capturedRes)
    }
    write() { return true }
    destroy() {}
  }
  http.request = (_options, onResponse) => new FakeUpstreamReq(onResponse)
  cleanup.add(() => { http.request = originalRequest })

  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    loadNdc: async () => harness.ndc,
  })
  cleanup.add(() => bridge.close())

  await signalAndDrain(bridge, { deviceId: 'dev-watermarks', offerSdp: 'v=0' }, t)
  const pc = harness.peers[0]
  const dc = new harness.MockDc('dsh-direct', true)
  let allowSends = 0
  dc.bufferedAmount = () => (allowSends > 0 ? 0 : 512 * 1024)
  const origSend = dc.sendMessage.bind(dc)
  dc.sendMessage = (msg) => {
    allowSends -= 1
    return origSend(msg)
  }
  pc.emitDataChannel(dc)
  dc.emitMessage({ t: 'req', id: 'wm1', method: 'GET', path: '/api/stream', headers: {} })
  await flushMicrotasks()
  assert.ok(capturedRes, 'upstream response received')
  assert.equal(dc.sent.length, 0, 'response header stays queued under backpressure')

  // 1 (res) + 62 (resChunk) = 63 frames -> below 64 high watermark.
  capturedRes.emit('data', Buffer.alloc(62 * 16 * 1024, 2))
  assert.equal(resPaused, 0, '63 queued frames must not pause upstream')

  // 64th frame reaches high watermark -> triggers pause().
  capturedRes.emit('data', Buffer.alloc(16 * 1024, 3))
  assert.ok(resPaused > 0, '64 queued frames must pause upstream')

  // Drain 47 frames -> 17 remaining (> 16 low watermark), must not resume yet.
  resResumed = 0
  allowSends = 47
  t.mock.timers.tick(15)
  await flushMicrotasks()
  assert.equal(dc.sent.length, 47)
  assert.equal(resResumed, 0, '17 queued frames must not resume upstream')

  // Drain 1 more frame -> 16 remaining (<= 16 low watermark), must resume.
  allowSends = 1
  t.mock.timers.tick(15)
  await flushMicrotasks()
  assert.equal(dc.sent.length, 48)
  assert.ok(resResumed > 0, '16 queued frames must resume upstream')

  // Drain remaining 16 frames cleanly.
  allowSends = 100
  t.mock.timers.tick(15)
  await flushMicrotasks()
  assert.equal(dc.sent.length, 64)
  assert.equal(JSON.parse(dc.sent[0]).t, 'res')
  assert.equal(JSON.parse(dc.sent[63]).t, 'resChunk')
})

test('HostedDirectBridge: outQueue prefix compaction preserves strict FIFO order across repeated partial drains', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  cleanup.add(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    loadNdc: async () => harness.ndc,
  })
  cleanup.add(() => bridge.close())

  await signalAndDrain(bridge, { deviceId: 'dev-compact', offerSdp: 'v=0' }, t)
  const pc = harness.peers[0]
  const dc = new harness.MockDc('dsh-direct', true)
  let allowSends = 0
  dc.bufferedAmount = () => (allowSends > 0 ? 0 : 512 * 1024)
  const origSend = dc.sendMessage.bind(dc)
  dc.sendMessage = (msg) => {
    allowSends -= 1
    return origSend(msg)
  }
  pc.emitDataChannel(dc)

  let nextSeq = 0
  const enqueueBatch = async (count) => {
    for (let i = 0; i < count; i += 1) {
      dc.emitMessage({ t: 'ping', ts: nextSeq++ })
    }
    await flushMicrotasks()
  }

  // Round 1: enqueue 300, drain 260 (head=260 >= 256 && 260*2 >= 300 -> compacts with 40 remaining).
  await enqueueBatch(300)
  assert.equal(dc.sent.length, 0)
  allowSends = 260
  t.mock.timers.tick(15)
  await flushMicrotasks()
  assert.equal(dc.sent.length, 260)

  // Round 2: enqueue 300 more (logical 340), drain 260 again (head=260 >= 256 && 260*2 >= 340 -> compacts with 80 remaining).
  await enqueueBatch(300)
  allowSends = 260
  t.mock.timers.tick(15)
  await flushMicrotasks()
  assert.equal(dc.sent.length, 520)

  // Round 3: enqueue 300 more (logical 380), then drain all remaining frames.
  await enqueueBatch(300)
  allowSends = 1000
  t.mock.timers.tick(15)
  await flushMicrotasks()
  assert.equal(dc.sent.length, 900)
  for (let i = 0; i < 900; i += 1) {
    assert.equal(JSON.parse(dc.sent[i]).ts, i, `frame ${i} out of FIFO order`)
  }
})

test('HostedDirectBridge: outQueue 4096 hard cap tracks logical queued count after partial drains and logs exact count', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  cleanup.add(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const logs = []
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    onLog: (line) => logs.push(line),
    loadNdc: async () => harness.ndc,
  })
  cleanup.add(() => bridge.close())

  await signalAndDrain(bridge, { deviceId: 'dev-cap', offerSdp: 'v=0' }, t)
  const pc = harness.peers[0]
  const dc = new harness.MockDc('dsh-direct', true)
  let allowSends = 0
  dc.bufferedAmount = () => (allowSends > 0 ? 0 : 512 * 1024)
  const origSend = dc.sendMessage.bind(dc)
  dc.sendMessage = (msg) => {
    allowSends -= 1
    return origSend(msg)
  }
  pc.emitDataChannel(dc)

  // Enqueue 300, partially drain 200 -> head=200 (< 256 compaction threshold), logical queued = 100.
  for (let i = 0; i < 300; i += 1) {
    dc.emitMessage({ t: 'ping', ts: i })
  }
  await flushMicrotasks()
  allowSends = 200
  t.mock.timers.tick(15)
  await flushMicrotasks()
  assert.equal(dc.sent.length, 200)

  // Enqueue 3996 more -> logical queued reaches exactly 4096 (raw backing length 4296); must stay open.
  for (let i = 0; i < 3996; i += 1) {
    dc.emitMessage({ t: 'ping', ts: 300 + i })
  }
  await flushMicrotasks()
  assert.equal(bridge.stats().activeSessions, 1, 'session must stay open at exactly 4096 logical queued frames')
  assert.equal(pc.closed, false)

  // One more frame exceeds 4096 -> must close session and log exact logical count 4096.
  dc.emitMessage({ t: 'ping', ts: 9999 })
  await flushMicrotasks()
  assert.equal(bridge.stats().activeSessions, 0, '4097th logical queued frame must close session')
  assert.equal(pc.closed, true)
  assert.ok(
    logs.some((line) => line.includes('datachannel outbound queue full (4096)')),
    `expected queue full log with count 4096, got: ${JSON.stringify(logs)}`,
  )
})

test('HostedDirectBridge: replacing DataChannel after partial drain resets outQueueHead to zero', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  cleanup.add(() => t.mock.timers.reset())
  const harness = createMockNdcHarness()
  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 5000,
    idleTimeoutMs: 5000,
    loadNdc: async () => harness.ndc,
  })
  cleanup.add(() => bridge.close())

  await signalAndDrain(bridge, { deviceId: 'dev-reset-head', offerSdp: 'v=0' }, t)
  const pc = harness.peers[0]
  const dcOld = new harness.MockDc('dsh-direct', true)
  let allowSends = 0
  dcOld.bufferedAmount = () => (allowSends > 0 ? 0 : 512 * 1024)
  const origSend = dcOld.sendMessage.bind(dcOld)
  dcOld.sendMessage = (msg) => {
    allowSends -= 1
    return origSend(msg)
  }
  pc.emitDataChannel(dcOld)

  for (let i = 0; i < 20; i += 1) {
    dcOld.emitMessage({ t: 'ping', ts: i })
  }
  await flushMicrotasks()
  allowSends = 10
  t.mock.timers.tick(15)
  await flushMicrotasks()
  assert.equal(dcOld.sent.length, 10, 'old channel partially drained so outQueueHead > 0')

  const dcNew = new harness.MockDc('dsh-direct', true)
  pc.emitDataChannel(dcNew)
  assert.equal(dcNew.sent.length, 0)
  dcNew.emitMessage({ t: 'ping', ts: 777 })
  await flushMicrotasks()
  assert.equal(dcNew.sent.length, 1, 'reset outQueueHead must allow immediate delivery on replacement channel')
  assert.equal(JSON.parse(dcNew.sent[0]).ts, 777)
})

test('direct-client.js: large HTTP fetch pauses at 256 KiB bufferedAmount and resumes on bufferedamountlow and fallback timer', async () => {
  const h = createDirectClientHarness()
  await h.boot()
  const dc = h.state.dcs[0]
  dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
  dc.sent.length = 0
  assert.equal(dc.bufferedAmountLowThreshold, 64 * 1024, 'bufferedAmountLowThreshold configured to 64 KiB')

  // Simulate SCTP send buffer filling up past 256 KiB after reqStart + 2 chunks.
  dc.bufferedAmount = 0
  const sentFrames = []
  dc.send = (raw) => {
    dc.sent.push(raw)
    const msg = JSON.parse(raw)
    sentFrames.push(msg)
    if (msg.t === 'reqChunk') {
      dc.bufferedAmount += 130 * 1024
    }
    if (msg.t === 'reqEnd') {
      dc.onmessage?.({ data: JSON.stringify({ t: 'res', id: msg.id, status: 200, headers: { 'content-type': 'application/json' } }) })
      dc.onmessage?.({ data: JSON.stringify({ t: 'resChunk', id: msg.id, dataB64: Buffer.from(JSON.stringify({ ok: true, chunks: sentFrames.filter((f) => f.t === 'reqChunk').length })).toString('base64') }) })
      dc.onmessage?.({ data: JSON.stringify({ t: 'resEnd', id: msg.id }) })
    }
  }

  // 5 chunks (80 KiB)
  const payload = 'A'.repeat(16384) + 'B'.repeat(16384) + 'C'.repeat(16384) + 'D'.repeat(16384) + 'E'.repeat(16384)
  const fetchPromise = h.fakeWindow.fetch('/api/upload', { method: 'POST', body: payload })
  await h.flush()

  // Should have sent reqStart + 2 reqChunks (2 * 130 KiB = 260 KiB >= 256 KiB) and paused.
  assert.equal(sentFrames[0].t, 'reqStart')
  assert.equal(sentFrames.filter((f) => f.t === 'reqChunk').length, 2, 'upload pauses once bufferedAmount >= 256 KiB')
  assert.equal(sentFrames.some((f) => f.t === 'reqEnd'), false, 'reqEnd must not be sent while paused')
  assert.ok(h.timeoutByMs(15), '15ms fallback drain timer armed while backpressured')

  // Drain buffer and fire onbufferedamountlow -> sends next 2 chunks and pauses again.
  dc.bufferedAmount = 0
  dc.onbufferedamountlow()
  await h.flush()
  assert.equal(sentFrames.filter((f) => f.t === 'reqChunk').length, 4, 'onbufferedamountlow resumes chunk pump')
  assert.equal(sentFrames.some((f) => f.t === 'reqEnd'), false)

  // Now simulate an environment where bufferedamountlow does not fire: rely on 15ms fallback timer.
  dc.bufferedAmount = 0
  const drainTimer = h.timeoutByMs(15)
  assert.ok(drainTimer, 'fallback drain timer re-armed for second backpressure pause')
  h.fireTimer(drainTimer)
  await h.flush()

  const res = await fetchPromise
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.chunks, 5)
  assert.equal(sentFrames[sentFrames.length - 1].t, 'reqEnd')
  const reconstructed = Buffer.concat(
    sentFrames.filter((f) => f.t === 'reqChunk').map((f) => Buffer.from(f.dataB64, 'base64'))
  ).toString('utf8')
  assert.equal(reconstructed, payload, 'reconstructed chunked upload matches original payload')
})

test('direct-client.js: non-idempotent fetch rejects without Road B replay after reqStart, while GET and pre-first-frame failures fall back', async () => {
  // 1. POST, PUT, DELETE failing mid-stream after reqStart must reject and never call NativeFetch.
  for (const method of ['POST', 'PUT', 'DELETE']) {
    let roadBCalls = 0
    const diags = []
    const h = createDirectClientHarness({
      roadBResponder: async () => {
        roadBCalls += 1
        return { ok: true, status: 200, json: async () => ({ via: 'road-b' }) }
      },
    })
    h.fakeWindow.__DSH_PWA__.diag = (ev, detail) => diags.push({ ev, detail })
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
    dc.sent.length = 0
    dc.send = (raw) => {
      const msg = JSON.parse(raw)
      if (msg.t === 'reqChunk') throw new Error('sctp-send-failed')
      dc.sent.push(raw)
    }

    await assert.rejects(
      () => h.fakeWindow.fetch('/api/mutate', { method, body: 'X'.repeat(40000) }),
      /direct-fallback-non-idempotent:req-send-err/,
      `${method} after reqStart must reject instead of replaying`,
    )
    assert.equal(roadBCalls, 0, `${method} must never invoke NativeFetch after reqStart`)
    const st = h.fakeWindow.__DSH_PWA__.directStats()
    assert.equal(st.mode, 'road-b')
    assert.equal(st.failureCounts['req-send-err'], 1, `${method} records req-send-err in failureCounts`)
    assert.equal(st.failureCounts.other, undefined, 'req-send-err must not fold into other')
    assert.equal(h.fakeWindow.__DSH_PWA__.connectionState.reason, 'req-send-err')
    assert.ok(diags.some((d) => d.ev === 'rtc-road-b' && d.detail === 'req-send-err'))
  }

  // 2. POST whose channel closes while waiting for drain AFTER reqStart must reject without Road B replay.
  {
    let roadBCalls = 0
    const h = createDirectClientHarness({
      roadBResponder: async () => {
        roadBCalls += 1
        return { ok: true, status: 200, json: async () => ({ via: 'road-b' }) }
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
    dc.sent.length = 0
    dc.bufferedAmount = 0
    dc.send = (raw) => {
      dc.sent.push(raw)
      const msg = JSON.parse(raw)
      if (msg.t === 'reqStart') dc.bufferedAmount = 300 * 1024
    }
    const reqP = h.fakeWindow.fetch('/api/mutate', { method: 'POST', body: 'Y'.repeat(40000) })
    await h.flush()
    assert.equal(dc.sent.length, 1, 'reqStart sent before pause')
    dc.onclose()
    await assert.rejects(() => reqP, /direct-fallback-non-idempotent:dc-closed/)
    assert.equal(roadBCalls, 0, 'closed channel after reqStart must not replay POST')
  }

  // 3. POST failing BEFORE first frame is sent (send throw on reqStart) safely falls back to Road B.
  {
    let roadBCalls = 0
    const h = createDirectClientHarness({
      roadBResponder: async () => {
        roadBCalls += 1
        return { ok: true, status: 200, json: async () => ({ via: 'road-b' }) }
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
    dc.sent.length = 0
    dc.send = () => { throw new Error('send-failed-before-first-frame') }
    const res = await h.fakeWindow.fetch('/api/mutate', { method: 'POST', body: 'Z'.repeat(40000) })
    assert.deepEqual(await res.json(), { via: 'road-b' })
    assert.equal(roadBCalls, 1, 'POST failing before reqStart is written may fall back to Road B')
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().failureCounts['req-send-err'], 1)
  }

  // 4. POST waiting for drain BEFORE reqStart is sent when channel closes safely falls back to Road B.
  {
    let roadBCalls = 0
    const h = createDirectClientHarness({
      roadBResponder: async () => {
        roadBCalls += 1
        return { ok: true, status: 200, json: async () => ({ via: 'road-b' }) }
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
    dc.sent.length = 0
    dc.bufferedAmount = 300 * 1024
    const reqP = h.fakeWindow.fetch('/api/mutate', { method: 'POST', body: 'W'.repeat(40000) })
    await h.flush()
    assert.equal(dc.sent.length, 0, 'reqStart has not been sent while backpressured')
    dc.onclose()
    const res = await reqP
    assert.deepEqual(await res.json(), { via: 'road-b' })
    assert.equal(roadBCalls, 1, 'POST closing before reqStart safely falls back to Road B')
  }

  // 5. Idempotent GET failing mid-stream still falls back to Road B.
  {
    let roadBCalls = 0
    const h = createDirectClientHarness({
      roadBResponder: async () => {
        roadBCalls += 1
        return { ok: true, status: 200, json: async () => ({ via: 'road-b' }) }
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
    dc.sent.length = 0
    dc.send = (raw) => {
      const msg = JSON.parse(raw)
      if (msg.t === 'reqChunk') throw new Error('get-mid-fail')
      dc.sent.push(raw)
    }
    const res = await h.fakeWindow.fetch('/api/query', { method: 'GET', body: 'Q'.repeat(40000) })
    assert.deepEqual(await res.json(), { via: 'road-b' })
    assert.equal(roadBCalls, 1, 'GET mid-stream failure still falls back to Road B')
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().failureCounts['req-send-err'], 1)
  }
})

test('direct-client.js: DirectAwareWebSocket throttles large text and binary frames, tracks bufferedAmount, keeps ping unblocked, and falls back on overflow or send error', async () => {
  // 1. Backpressure throttling for large text + binary frames, accurate bufferedAmount, and unblocked ping.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    dc.bufferedAmount = 0
    const sentMsgs = []
    dc.send = (raw) => {
      dc.sent.push(raw)
      const msg = JSON.parse(raw)
      sentMsgs.push(msg)
      if (msg.t === 'wsFrameChunk') {
        dc.bufferedAmount += 130 * 1024
      }
    }

    const ws = new h.fakeWindow.WebSocket('wss://pwa.test/ws/term')
    const openMsg = sentMsgs.find((m) => m.t === 'wsOpen')
    assert.ok(openMsg)
    dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: openMsg.id }) })
    assert.equal(ws.readyState, 1)

    const textPayload = 'T'.repeat(16384) + 'U'.repeat(16384) + 'V'.repeat(16384) + 'W'.repeat(500) // 4 chunks
    const binPayload = new Uint8Array(16384 * 2 + 123) // 3 chunks
    for (let i = 0; i < binPayload.length; i += 1) binPayload[i] = i & 0xff

    ws.send(textPayload)
    // First 2 chunks sent synchronously (2 * 130 KiB >= 256 KiB), remaining 2 chunks queued.
    const textBytes = Buffer.byteLength(textPayload, 'utf8')
    assert.equal(sentMsgs.filter((m) => m.t === 'wsFrameChunk').length, 2)
    assert.equal(ws.bufferedAmount, textBytes - 16384 * 2, 'ws.bufferedAmount reflects exact remaining text bytes')

    // Enqueue binary frame while still backpressured -> all 3 chunks stay queued behind text chunks.
    ws.send(binPayload)
    assert.equal(sentMsgs.filter((m) => m.t === 'wsFrameChunk').length, 2)
    assert.equal(ws.bufferedAmount, (textBytes - 16384 * 2) + binPayload.length, 'ws.bufferedAmount accumulates queued binary bytes')

    // Keepalive ping must bypass the backpressured outbound queue.
    const pingsBefore = sentMsgs.filter((m) => m.t === 'ping').length
    for (const it of [...h.intervals.values()]) it.fn()
    assert.equal(sentMsgs.filter((m) => m.t === 'ping').length, pingsBefore + 1, 'keepalive ping is not blocked by backpressured WS queue')

    // Drain in batches via onbufferedamountlow until complete.
    for (let step = 0; step < 5 && ws.bufferedAmount > 0; step += 1) {
      dc.bufferedAmount = 0
      dc.onbufferedamountlow()
    }
    assert.equal(ws.bufferedAmount, 0, 'ws.bufferedAmount returns to 0 once all chunks are sent')
    const chunks = sentMsgs.filter((m) => m.t === 'wsFrameChunk')
    assert.equal(chunks.length, 7, 'all 4 text + 3 binary chunks sent in FIFO order')
    assert.deepEqual(chunks.slice(0, 4).map((c) => [c.seq, c.total, c.binary]), [
      [0, 4, false], [1, 4, false], [2, 4, false], [3, 4, false],
    ])
    assert.deepEqual(chunks.slice(4, 7).map((c) => [c.seq, c.total, c.binary]), [
      [0, 3, true], [1, 3, true], [2, 3, true],
    ])
    const rebuiltText = Buffer.concat(chunks.slice(0, 4).map((c) => Buffer.from(c.dataB64, 'base64'))).toString('utf8')
    const rebuiltBin = Buffer.concat(chunks.slice(4, 7).map((c) => Buffer.from(c.dataB64, 'base64')))
    assert.equal(rebuiltText, textPayload)
    assert.deepEqual(new Uint8Array(rebuiltBin), binPayload)
  }

  // 2. Overflowing the outbound queue hard cap triggers fallbackToRoadB('dc-send-overflow', true) and cleans up stale state on reconnect.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc1 = h.state.dcs[0]
    const ws = new h.fakeWindow.WebSocket('wss://pwa.test/ws/term')
    const openMsg = JSON.parse(dc1.sent[0])
    dc1.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: openMsg.id }) })
    let closedEvent = null
    ws.onclose = (ev) => { closedEvent = ev }

    // Hold buffer above high-water so frames accumulate in dcOutQueue.
    dc1.bufferedAmount = 300 * 1024
    // Enqueue 4096 small frames (at hard item cap) -> still open.
    for (let i = 0; i < 4096; i += 1) {
      ws.send('a')
    }
    assert.equal(ws.readyState, 1, 'queue stays open at 4096 frames')
    assert.equal(ws.bufferedAmount, 4096)

    // 4097th frame exceeds cap -> safe fallback with dc-send-overflow.
    ws.send('b')
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'road-b')
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().failureCounts['dc-send-overflow'], 1)
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().failureCounts.other, undefined)
    assert.equal(ws.readyState, 3, 'WS closed on overflow')
    assert.equal(ws.bufferedAmount, 0, 'ws.bufferedAmount reset to 0 on overflow close')
    assert.equal(closedEvent?.code, 1006)
    assert.equal(closedEvent?.reason, 'dc-send-overflow')

    // Reconnect to a new DataChannel and verify old queued frames & stale callbacks never touch dc2.
    const restartTimer = h.timeoutByMs(1000)
    assert.ok(restartTimer)
    h.fireTimer(restartTimer)
    await h.flush()
    const dc2 = h.state.dcs[1]
    assert.ok(dc2)
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
    dc1.bufferedAmount = 0
    dc1.onbufferedamountlow()
    assert.equal(dc2.sent.length, 0, 'old channel drain callback must not leak queued frames onto new channel')
  }

  // 3. dc.send error during WS send triggers fallbackToRoadB('ws-send-err', true) and records ws-send-err.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    const ws = new h.fakeWindow.WebSocket('wss://pwa.test/ws/term')
    const openMsg = JSON.parse(dc.sent[0])
    dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: openMsg.id }) })
    dc.send = () => { throw new Error('ws-dc-broken') }
    ws.send('hello')
    const st = h.fakeWindow.__DSH_PWA__.directStats()
    assert.equal(st.mode, 'road-b')
    assert.equal(st.failureCounts['ws-send-err'], 1)
    assert.equal(st.failureCounts.other, undefined)
    assert.equal(ws.readyState, 3)
    assert.equal(ws.bufferedAmount, 0)
  }
})

test('direct-client.js: DirectAwareWebSocket graceful close drains backpressured frames before wsClose, handles chunked frames, drain timeout, and abnormal close', async () => {
  // 1. Backpressured single wsFrame + graceful ws.close() delivers wsOpen -> wsFrame -> wsClose without data loss.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    const ws = new h.fakeWindow.WebSocket('wss://pwa.test/ws/graceful')
    const openMsg = JSON.parse(dc.sent[0])
    dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: openMsg.id }) })

    let closeEv = null
    ws.onclose = (ev) => { closeEv = ev }

    dc.bufferedAmount = 300 * 1024
    ws.send('final-message')
    ws.close(1000, 'bye')

    assert.equal(ws.readyState, 2, 'WS stays CLOSING while accepted outbound frame drains')
    assert.equal(ws.bufferedAmount, Buffer.byteLength('final-message', 'utf8'))
    assert.equal(closeEv, null, 'onclose must not fire before queued frames and wsClose drain')
    assert.deepEqual(dc.sent.map((raw) => JSON.parse(raw).t), ['wsOpen'], 'wsClose must not overtake backpressured wsFrame')
    assert.ok(h.timeoutByMs(5000), 'drain timeout armed while graceful close is pending')

    dc.bufferedAmount = 0
    dc.onbufferedamountlow()

    const wire = dc.sent.map((raw) => JSON.parse(raw))
    assert.deepEqual(wire.map((m) => m.t), ['wsOpen', 'wsFrame', 'wsClose'])
    assert.equal(Buffer.from(wire[1].dataB64, 'base64').toString('utf8'), 'final-message')
    assert.equal(ws.readyState, 3)
    assert.equal(ws.bufferedAmount, 0)
    assert.equal(closeEv?.code, 1000)
    assert.equal(closeEv?.reason, 'bye')
    assert.equal(closeEv?.wasClean, true)
    assert.equal(h.timeoutByMs(5000), undefined, 'drain timeout cleared once wsClose is sent')
  }

  // 2. Backpressured chunked frames + graceful ws.close() drains all wsFrameChunks across multiple cycles before wsClose.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    dc.bufferedAmount = 0
    const sentMsgs = []
    dc.send = (raw) => {
      dc.sent.push(raw)
      const msg = JSON.parse(raw)
      sentMsgs.push(msg)
      if (msg.t === 'wsFrameChunk') {
        dc.bufferedAmount += 130 * 1024
      }
    }

    const ws = new h.fakeWindow.WebSocket('wss://pwa.test/ws/chunked-close')
    const openMsg = sentMsgs.find((m) => m.t === 'wsOpen')
    dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: openMsg.id }) })

    let closeEv = null
    ws.onclose = (ev) => { closeEv = ev }

    const largeText = 'A'.repeat(16384) + 'B'.repeat(16384) + 'C'.repeat(16384) + 'D'.repeat(256) // 4 chunks
    ws.send(largeText)
    assert.equal(sentMsgs.filter((m) => m.t === 'wsFrameChunk').length, 2, 'first 2 chunks sent before hitting 256 KiB')

    ws.close()
    assert.equal(ws.readyState, 2)
    assert.equal(sentMsgs.some((m) => m.t === 'wsClose'), false, 'wsClose queued behind remaining chunks')

    // First drain sends chunks 2 and 3 (bufferedAmount hits 260 KiB again), wsClose still queued.
    dc.bufferedAmount = 0
    dc.onbufferedamountlow()
    assert.equal(sentMsgs.filter((m) => m.t === 'wsFrameChunk').length, 4)
    assert.equal(ws.bufferedAmount, 0)
    assert.equal(sentMsgs.some((m) => m.t === 'wsClose'), false)
    assert.equal(ws.readyState, 2)

    // Second drain sends wsClose and completes clean closure.
    dc.bufferedAmount = 0
    dc.onbufferedamountlow()
    assert.deepEqual(
      sentMsgs.map((m) => (m.t === 'wsFrameChunk' ? `${m.t}:${m.seq}/${m.total}` : m.t)),
      ['wsOpen', 'wsFrameChunk:0/4', 'wsFrameChunk:1/4', 'wsFrameChunk:2/4', 'wsFrameChunk:3/4', 'wsClose'],
    )
    const rebuilt = Buffer.concat(
      sentMsgs.filter((m) => m.t === 'wsFrameChunk').map((m) => Buffer.from(m.dataB64, 'base64')),
    ).toString('utf8')
    assert.equal(rebuilt, largeText)
    assert.equal(ws.readyState, 3)
    assert.equal(closeEv?.code, 1000)
    assert.equal(closeEv?.wasClean, true)
  }

  // 3. Drain timeout fires when backpressure never clears, closing abnormally and cancelling stale queued frames.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    const ws = new h.fakeWindow.WebSocket('wss://pwa.test/ws/drain-timeout')
    const openMsg = JSON.parse(dc.sent[0])
    dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: openMsg.id }) })

    let errorEvents = 0
    let closeEv = null
    ws.onerror = () => { errorEvents += 1 }
    ws.onclose = (ev) => { closeEv = ev }

    dc.bufferedAmount = 300 * 1024
    ws.send('stuck-message')
    ws.close(1000, 'done')
    assert.equal(ws.readyState, 2)

    const drainTimeout = h.timeoutByMs(5000)
    assert.ok(drainTimeout, 'close drain timeout armed')
    h.fireTimer(drainTimeout)

    assert.equal(ws.readyState, 3)
    assert.equal(ws.bufferedAmount, 0)
    assert.equal(errorEvents, 1)
    assert.equal(closeEv?.code, 1006)
    assert.equal(closeEv?.reason, 'ws-close-drain-timeout')
    assert.equal(closeEv?.wasClean, false)
    assert.deepEqual(dc.sent.map((raw) => JSON.parse(raw).t), ['wsOpen', 'wsClose'])

    // Later drain must skip both the cancelled wsFrame and the cancelled queued wsClose.
    dc.bufferedAmount = 0
    dc.onbufferedamountlow()
    assert.deepEqual(dc.sent.map((raw) => JSON.parse(raw).t), ['wsOpen', 'wsClose'])
  }

  // 4. Abnormal close / error teardown cancels queued frames cleanly without affecting sibling sockets.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]

    // 4a. Peer-initiated abnormal wsClose cancels ws1's queued frame while ws2 still drains.
    const ws1 = new h.fakeWindow.WebSocket('wss://pwa.test/ws/peer-abort')
    const ws2 = new h.fakeWindow.WebSocket('wss://pwa.test/ws/sibling')
    const open1 = JSON.parse(dc.sent[0])
    const open2 = JSON.parse(dc.sent[1])
    dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: open1.id }) })
    dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: open2.id }) })

    let ws1Close = null
    ws1.onclose = (ev) => { ws1Close = ev }

    dc.bufferedAmount = 300 * 1024
    ws1.send('drop-me')
    ws2.send('keep-me')

    dc.onmessage({ data: JSON.stringify({ t: 'wsClose', id: open1.id, code: 1006, reason: 'upstream-error' }) })
    assert.equal(ws1.readyState, 3)
    assert.equal(ws1.bufferedAmount, 0)
    assert.equal(ws1Close?.code, 1006)

    dc.bufferedAmount = 0
    dc.onbufferedamountlow()
    const sentFrames = dc.sent.map((raw) => JSON.parse(raw)).filter((m) => m.t === 'wsFrame')
    assert.equal(sentFrames.length, 1, 'cancelled ws1 frame skipped; sibling ws2 frame delivered')
    assert.equal(sentFrames[0].id, open2.id)
    assert.equal(Buffer.from(sentFrames[0].dataB64, 'base64').toString('utf8'), 'keep-me')

    // 4b. Explicit abnormal ws.close(1006) cancels queued frames immediately.
    let ws2Close = null
    ws2.onclose = (ev) => { ws2Close = ev }
    dc.bufferedAmount = 300 * 1024
    ws2.send('abort-me')
    ws2.close(1006, 'client-abort')
    assert.equal(ws2.readyState, 3)
    assert.equal(ws2.bufferedAmount, 0)
    assert.equal(ws2Close?.code, 1006)
    assert.equal(ws2Close?.wasClean, false)

    const sentBeforeDrain = dc.sent.length
    dc.bufferedAmount = 0
    dc.onbufferedamountlow()
    assert.equal(dc.sent.length, sentBeforeDrain, 'abnormally closed WS must not transmit cancelled queued frames')
  }

  // 5. DataChannel teardown while WS is in CLOSING cancels drain timer and closes WS with 1006.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    const ws = new h.fakeWindow.WebSocket('wss://pwa.test/ws/dc-drop')
    const openMsg = JSON.parse(dc.sent[0])
    dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: openMsg.id }) })

    let closeEv = null
    ws.onclose = (ev) => { closeEv = ev }

    dc.bufferedAmount = 300 * 1024
    ws.send('pending-before-drop')
    ws.close()
    assert.equal(ws.readyState, 2)
    assert.ok(h.timeoutByMs(5000))

    dc.onclose()
    assert.equal(ws.readyState, 3)
    assert.equal(ws.bufferedAmount, 0)
    assert.equal(closeEv?.code, 1006)
    assert.equal(closeEv?.reason, 'dc-closed')
    assert.equal(h.timeoutByMs(5000), undefined, 'dc teardown clears pending close drain timeout')
  }
})

test('direct-client.js: binary HTTP upload copies mutable Uint8Array/ArrayBuffer on acceptance across backpressure pause and pre-first-frame fallback', async () => {
  // 1. Uint8Array mutated during backpressure pause after chunk 1 still transmits original bytes [65, 65, 65].
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
    dc.sent.length = 0
    const sentFrames = []
    let chunksSent = 0
    dc.send = (raw) => {
      dc.sent.push(raw)
      const msg = JSON.parse(raw)
      sentFrames.push(msg)
      if (msg.t === 'reqChunk') {
        chunksSent += 1
        if (chunksSent === 1) dc.bufferedAmount = 300 * 1024
      }
      if (msg.t === 'reqEnd') {
        dc.onmessage?.({ data: JSON.stringify({ t: 'res', id: msg.id, status: 200, headers: {} }) })
        dc.onmessage?.({ data: JSON.stringify({ t: 'resEnd', id: msg.id }) })
      }
    }

    const callerBuf = new Uint8Array(40 * 1024)
    callerBuf.fill(65)
    const reqP = h.fakeWindow.fetch('/api/upload-u8', { method: 'POST', body: callerBuf })
    await h.flush()

    assert.equal(chunksSent, 1, 'paused after chunk 1 under backpressure')
    callerBuf.fill(66)

    dc.bufferedAmount = 0
    dc.onbufferedamountlow()
    await h.flush()
    const res = await reqP
    assert.equal(res.status, 200)

    const chunkBufs = sentFrames
      .filter((f) => f.t === 'reqChunk')
      .map((f) => Buffer.from(f.dataB64, 'base64'))
    assert.equal(chunkBufs.length, 3, '40 KiB upload splits into 3 chunks')
    assert.deepEqual(chunkBufs.map((b) => b[0]), [65, 65, 65], 'every chunk preserves original byte 65')
    const combined = Buffer.concat(chunkBufs)
    assert.equal(combined.length, 40 * 1024)
    assert.equal(combined.every((b) => b === 65), true, 'byte-for-byte payload matches pre-mutation snapshot')
  }

  // 2. ArrayBuffer mutated during backpressure pause after chunk 1 still transmits original bytes.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
    dc.sent.length = 0
    const sentFrames = []
    let chunksSent = 0
    dc.send = (raw) => {
      dc.sent.push(raw)
      const msg = JSON.parse(raw)
      sentFrames.push(msg)
      if (msg.t === 'reqChunk') {
        chunksSent += 1
        if (chunksSent === 1) dc.bufferedAmount = 300 * 1024
      }
      if (msg.t === 'reqEnd') {
        dc.onmessage?.({ data: JSON.stringify({ t: 'res', id: msg.id, status: 200, headers: {} }) })
        dc.onmessage?.({ data: JSON.stringify({ t: 'resEnd', id: msg.id }) })
      }
    }

    const ab = new ArrayBuffer(40 * 1024)
    const view = new Uint8Array(ab)
    view.fill(77)
    const reqP = h.fakeWindow.fetch('/api/upload-ab', { method: 'POST', body: ab })
    await h.flush()

    assert.equal(chunksSent, 1)
    view.fill(88)

    dc.bufferedAmount = 0
    dc.onbufferedamountlow()
    await h.flush()
    const res = await reqP
    assert.equal(res.status, 200)

    const combined = Buffer.concat(
      sentFrames.filter((f) => f.t === 'reqChunk').map((f) => Buffer.from(f.dataB64, 'base64'))
    )
    assert.equal(combined.length, 40 * 1024)
    assert.equal(combined.every((b) => b === 77), true, 'ArrayBuffer snapshot is immune to caller mutation')
  }

  // 3. Pre-first-frame Road B fallback receives the immutable snapshot, not the mutated caller buffer.
  {
    const roadBBodies = []
    const h = createDirectClientHarness({
      roadBResponder: async (_url, init) => {
        const bytes = init.body instanceof ArrayBuffer ? new Uint8Array(init.body) : new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength)
        roadBBodies.push(Buffer.from(bytes))
        return { ok: true, status: 200, json: async () => ({ via: 'road-b' }) }
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    dc.bufferedAmount = 300 * 1024

    const u8 = new Uint8Array(128)
    u8.fill(90)
    const ab = new ArrayBuffer(128)
    const abView = new Uint8Array(ab)
    abView.fill(91)

    const p1 = h.fakeWindow.fetch('/api/fallback-u8', { method: 'POST', body: u8 })
    const p2 = h.fakeWindow.fetch('/api/fallback-ab', { method: 'POST', body: ab })
    // Mutate synchronously right after fetch() acceptance while paused before first frame.
    u8.fill(99)
    abView.fill(99)
    await h.flush()
    assert.equal(dc.sent.length, 0, 'no frames sent while backpressured')

    dc.onclose()
    await Promise.all([p1, p2])
    assert.equal(roadBBodies.length, 2)
    assert.equal(roadBBodies[0].every((b) => b === 90), true, 'Uint8Array pre-first-frame fallback uses immutable snapshot')
    assert.equal(roadBBodies[1].every((b) => b === 91), true, 'ArrayBuffer pre-first-frame fallback uses immutable snapshot')
  }
})

test('direct-client.js: closing or timing out a backpressured WebSocket immediately purges its cancelled frames from dcOutQueue without harming sibling WebSockets', async () => {
  // 1. WS A queues 4095 small frames + graceful close under 300 KiB backpressure and times out at 5000ms:
  //    cancelled frames are purged immediately, 15ms drain timer stops, and WS B can send without dc-send-overflow.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]

    const wsA = new h.fakeWindow.WebSocket('wss://pwa.test/ws/a')
    const wsB = new h.fakeWindow.WebSocket('wss://pwa.test/ws/b')
    const openA = JSON.parse(dc.sent[0])
    const openB = JSON.parse(dc.sent[1])
    dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: openA.id }) })
    dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: openB.id }) })

    let wsAClose = null
    wsA.onclose = (ev) => { wsAClose = ev }

    dc.bufferedAmount = 300 * 1024
    for (let i = 0; i < 4095; i += 1) {
      wsA.send('x')
    }
    wsA.close(1000, 'bye')
    assert.equal(wsA.readyState, 2)
    assert.ok(h.timeoutByMs(15), '15ms drain timer armed while WS A has queued frames')

    const drainTimeout = h.timeoutByMs(5000)
    assert.ok(drainTimeout, '5000ms close drain timeout armed')
    h.fireTimer(drainTimeout)

    assert.equal(wsA.readyState, 3)
    assert.equal(wsAClose?.code, 1006)
    assert.equal(wsAClose?.reason, 'ws-close-drain-timeout')
    assert.equal(h.timeoutByMs(15), undefined, '15ms drain timer stops once all cancelled frames are purged and no live work remains')
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')

    // WS B sending 1 byte while still backpressured must succeed without hitting dc-send-overflow.
    wsB.send('Z')
    assert.equal(wsB.readyState, 1, 'WS B stays open')
    assert.equal(wsB.bufferedAmount, 1)
    const st = h.fakeWindow.__DSH_PWA__.directStats()
    assert.equal(st.mode, 'direct', 'DataChannel is not torn down by dc-send-overflow')
    assert.equal(st.failureCounts['dc-send-overflow'], undefined)
    assert.ok(h.timeoutByMs(15), '15ms drain timer re-armed for live WS B frame')

    // Releasing backpressure delivers only WS B's frame and stops the drain timer.
    dc.bufferedAmount = 0
    dc.onbufferedamountlow()
    const wsFrames = dc.sent.map((raw) => JSON.parse(raw)).filter((m) => m.t === 'wsFrame')
    assert.equal(wsFrames.length, 1)
    assert.equal(wsFrames[0].id, openB.id)
    assert.equal(Buffer.from(wsFrames[0].dataB64, 'base64').toString('utf8'), 'Z')
    assert.equal(wsB.bufferedAmount, 0)
    assert.equal(h.timeoutByMs(15), undefined)
  }

  // 2. Interleaved sibling WS B frames preserve strict FIFO order when WS A aborts mid-queue.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]

    const wsA = new h.fakeWindow.WebSocket('wss://pwa.test/ws/order-a')
    const wsB = new h.fakeWindow.WebSocket('wss://pwa.test/ws/order-b')
    const openA = JSON.parse(dc.sent[0])
    const openB = JSON.parse(dc.sent[1])
    dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: openA.id }) })
    dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: openB.id }) })

    dc.bufferedAmount = 300 * 1024
    wsB.send('b1')
    for (let i = 0; i < 20; i += 1) wsA.send('a' + i)
    wsB.send('b2')

    wsA.close(1006, 'abort-a')
    assert.equal(wsA.readyState, 3)
    assert.ok(h.timeoutByMs(15), 'drain timer remains armed because WS B still has live frames')

    dc.bufferedAmount = 0
    dc.onbufferedamountlow()
    const wsFrames = dc.sent.map((raw) => JSON.parse(raw)).filter((m) => m.t === 'wsFrame')
    assert.deepEqual(
      wsFrames.map((f) => ({ id: f.id, text: Buffer.from(f.dataB64, 'base64').toString('utf8') })),
      [{ id: openB.id, text: 'b1' }, { id: openB.id, text: 'b2' }],
      'sibling WS B frames drain in exact FIFO order without WS A frames'
    )
    assert.equal(h.timeoutByMs(15), undefined)
  }
})

test('direct-client.js: AbortSignal aborting HTTP fetch before first frame cancels queued drain wait without sending or Road B fallback', async () => {
  // 1. Single-frame POST aborted while backpressured (0 frames sent) rejects with AbortError and never transmits or falls back.
  {
    let roadBCalls = 0
    const h = createDirectClientHarness({
      roadBResponder: async () => {
        roadBCalls += 1
        return { ok: true, status: 200, json: async () => ({ via: 'road-b' }) }
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    dc.bufferedAmount = 300 * 1024

    const ac = new AbortController()
    const reqP = h.fakeWindow.fetch('/api/write', {
      method: 'POST',
      body: JSON.stringify({ hello: 'world' }),
      signal: ac.signal,
    })
    await h.flush()
    assert.equal(dc.sent.length, 0, '0 frames sent while backpressured')
    assert.ok(h.timeoutByMs(15), 'drain timer armed while waiting')

    ac.abort()
    await assert.rejects(
      () => reqP,
      (err) => err && err.name === 'AbortError',
      'aborted pre-first-frame POST rejects with AbortError'
    )
    assert.equal(h.timeoutByMs(15), undefined, 'aborting sole drain waiter clears 15ms drain timer')

    // Releasing backpressure must NOT transmit the aborted request.
    dc.bufferedAmount = 0
    dc.onbufferedamountlow()
    await h.flush()
    assert.equal(dc.sent.length, 0, 'aborted POST must not transmit after backpressure clears')
    assert.equal(roadBCalls, 0, 'aborted POST must not fall back to Road B')
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct', 'aborting a fetch does not tear down DataChannel')
  }

  // 2. Chunked POST (> 16 KiB) aborted before reqStart rejects with AbortError without sending or falling back.
  {
    let roadBCalls = 0
    const h = createDirectClientHarness({
      roadBResponder: async () => {
        roadBCalls += 1
        return { ok: true, status: 200 }
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
    dc.sent.length = 0
    dc.bufferedAmount = 300 * 1024

    const ac = new AbortController()
    const reqP = h.fakeWindow.fetch('/api/write-large', {
      method: 'POST',
      body: new Uint8Array(40 * 1024),
      signal: ac.signal,
    })
    await h.flush()
    assert.equal(dc.sent.length, 0)

    ac.abort()
    await assert.rejects(() => reqP, (err) => err && err.name === 'AbortError')

    dc.bufferedAmount = 0
    dc.onbufferedamountlow()
    await h.flush()
    assert.equal(dc.sent.length, 0)
    assert.equal(roadBCalls, 0)
  }

  // 3. Already-aborted AbortSignal rejects immediately without sending or falling back.
  {
    let roadBCalls = 0
    const h = createDirectClientHarness({
      roadBResponder: async () => {
        roadBCalls += 1
        return { ok: true, status: 200 }
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]

    const ac = new AbortController()
    ac.abort()
    await assert.rejects(
      () => h.fakeWindow.fetch('/api/write-preaborted', { method: 'POST', body: 'x', signal: ac.signal }),
      (err) => err && err.name === 'AbortError'
    )
    assert.equal(dc.sent.length, 0)
    assert.equal(roadBCalls, 0)
  }

  // 4. Post-first-frame non-idempotent no-replay guard remains intact when signal was supplied.
  {
    let roadBCalls = 0
    const h = createDirectClientHarness({
      roadBResponder: async () => {
        roadBCalls += 1
        return { ok: true, status: 200 }
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
    dc.sent.length = 0
    dc.send = (raw) => {
      dc.sent.push(raw)
      const msg = JSON.parse(raw)
      if (msg.t === 'reqStart') dc.bufferedAmount = 300 * 1024
    }

    const ac = new AbortController()
    const reqP = h.fakeWindow.fetch('/api/write-post-first', {
      method: 'POST',
      body: 'Z'.repeat(40000),
      signal: ac.signal,
    })
    await h.flush()
    assert.equal(dc.sent.length, 1, 'reqStart sent')
    dc.onclose()
    await assert.rejects(() => reqP, /direct-fallback-non-idempotent:dc-closed/)
    assert.equal(roadBCalls, 0)
  }
})

test('direct-client.js diagnostics: preserves signal-<status>, upstream-invalid, upstream-unreachable, and req-send-err while keeping key cap', async () => {
  const responses = [
    { ok: false, status: 500, body: {} },
    { ok: false, status: 502, body: {} },
    { ok: false, status: 503, body: null, nonJson: true },
    { ok: false, status: 502, body: { ok: false, reason: 'upstream-invalid' } },
    { ok: false, status: 502, body: { ok: false, reason: 'upstream-unreachable' } },
    { ok: false, status: 502, body: { ok: false, reason: 'signal-5020' } },
    { ok: true, status: 200, body: { ok: true, sessionId: 's-ok', answerSdp: 'v=0\r\nans', answerType: 'answer', candidates: [] } },
  ]
  const expectedReasons = [
    'signal-500',
    'signal-502',
    'signal-503',
    'upstream-invalid',
    'upstream-unreachable',
    'other',
  ]
  let seq = 0
  const h = createDirectClientHarness({
    signalResponder: () => responses[Math.min(seq++, responses.length - 1)],
  })
  await h.boot()
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().lastFailureReason, expectedReasons[0])
  assert.equal(h.fakeWindow.__DSH_PWA__.connectionState.reason, expectedReasons[0])

  for (let i = 1; i < expectedReasons.length; i += 1) {
    const pending = [...h.timeouts.entries()].sort((a, b) => a[1].ms - b[1].ms)
    assert.ok(pending.length > 0, `reconnect timer for step ${i}`)
    h.fireTimer(pending[0])
    await h.flush()
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().lastFailureReason, expectedReasons[i])
    assert.equal(h.fakeWindow.__DSH_PWA__.connectionState.reason, expectedReasons[i])
  }

  // Next retry opens direct channel; force dc.send to throw during fetch -> req-send-err.
  const openTimer = [...h.timeouts.entries()].sort((a, b) => a[1].ms - b[1].ms)[0]
  assert.ok(openTimer, 'reconnect timer before direct open')
  h.fireTimer(openTimer)
  await h.flush()
  assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')

  const activeDc = h.state.dcs[h.state.dcs.length - 1]
  activeDc.send = () => { throw new Error('dc send exploded') }
  await h.fakeWindow.fetch('https://pwa.test/api/test')
  await h.flush()

  const st = h.fakeWindow.__DSH_PWA__.directStats()
  assert.equal(st.lastFailureReason, 'req-send-err')
  assert.equal(st.failureCounts['signal-500'], 1)
  assert.equal(st.failureCounts['signal-502'], 1)
  assert.equal(st.failureCounts['signal-503'], 1)
  assert.equal(st.failureCounts['upstream-invalid'], 1)
  assert.equal(st.failureCounts['upstream-unreachable'], 1)
  assert.equal(st.failureCounts['req-send-err'], 1)
  assert.equal(st.failureCounts['other'], 1)
  assert.equal(st.failureCounts['signal-5020'], undefined)

  // Auth failure (401) still preserves signal-401 in diagnostics, but stops without scheduling retries.
  const hAuth = createDirectClientHarness({
    signalResponder: () => ({ ok: false, status: 401, body: {} }),
  })
  await hAuth.boot()
  assert.equal(hAuth.fakeWindow.__DSH_PWA__.directStats().lastFailureReason, 'signal-401')
  assert.equal(hAuth.fakeWindow.__DSH_PWA__.connectionState.reason, 'signal-401')
  assert.equal(hAuth.fakeWindow.__DSH_PWA__.directStats().failureCounts['signal-401'], 1)
  assert.equal(hAuth.timeouts.size, 0)
})

test('direct-client.js diagnostics: retains local and remote candidate type distribution on ice-failed and ice-connect-timeout', async () => {
  const timeouts = new Map()
  const intervals = new Map()
  let timerSeq = 0
  const peers = []

  class CandidateTrackingPC {
    constructor() {
      this.connectionState = 'new'
      this.iceConnectionState = 'new'
      this.iceGatheringState = 'gathering'
      this.localDescription = { sdp: 'v=0\r\noffer', type: 'offer' }
      this.dc = null
      peers.push(this)
    }
    createDataChannel(label) {
      this.dc = { label, readyState: 'connecting', send() {}, close() { this.readyState = 'closed' } }
      return this.dc
    }
    createOffer() { return Promise.resolve({ sdp: 'v=0\r\noffer', type: 'offer' }) }
    setLocalDescription() {
      queueMicrotask(() => {
        this.onicecandidate?.({ candidate: { candidate: 'candidate:1 1 udp 1 192.168.1.10 50000 typ host', sdpMid: '0' } })
        this.onicecandidate?.({ candidate: { candidate: 'candidate:2 1 udp 1 203.0.113.10 50001 typ srflx raddr 192.168.1.10 rport 50000', sdpMid: '0' } })
        this.onicecandidate?.({ candidate: { candidate: 'candidate:3 1 udp 1 198.51.100.10 50002 typ prflx raddr 192.168.1.10 rport 50000', sdpMid: '0' } })
        this.onicecandidate?.({ candidate: { candidate: 'candidate:4 1 udp 1 198.51.100.20 50003 typ relay raddr 203.0.113.10 rport 50001', sdpMid: '0' } })
        this.onicecandidate?.({ candidate: { candidate: 'candidate:5 1 udp 1 198.51.100.30 50004 typ unknown', sdpMid: '0' } })
        this.iceGatheringState = 'complete'
        this.onicegatheringstatechange?.()
      })
      return Promise.resolve()
    }
    setRemoteDescription() { return Promise.resolve() }
    addIceCandidate() { return Promise.resolve() }
    close() { this.connectionState = 'closed'; this.iceConnectionState = 'closed' }
  }

  const fakeWindow = {
    location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
    __DSH_PWA__: { hosted: { routeId: 'abcd', stunServers: ['stun:s.test:19393'] } },
    RTCPeerConnection: CandidateTrackingPC,
    WebSocket: function FakeWs() {},
    addEventListener() {},
    fetch: async (url) => {
      if (String(url).includes('/pwa/direct/ice')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] }) }
      }
      if (String(url).includes('/pwa/direct/signal')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            sessionId: 'sess-cand',
            answerSdp: 'v=0\r\nans',
            answerType: 'answer',
            candidates: [
              { candidate: 'candidate:10 1 udp 1 10.0.0.2 51000 typ host', mid: '0' },
              { candidate: 'candidate:11 1 udp 1 10.0.0.3 51001 typ host', mid: '0' },
              { candidate: 'candidate:12 1 udp 1 203.0.113.20 51002 typ srflx', mid: '0' },
              { candidate: 'candidate:13 1 udp 1 198.51.100.40 51003 typ prflx', mid: '0' },
              { candidate: 'candidate:14 1 udp 1 198.51.100.50 51004 typ relay', mid: '0' },
              { candidate: 'candidate:15 1 udp 1 198.51.100.60 51005', mid: '0' },
            ],
          }),
        }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    },
  }
  const ctx = vm.createContext({
    window: fakeWindow,
    document: { visibilityState: 'visible', addEventListener() {} },
    RTCPeerConnection: CandidateTrackingPC,
    AbortController: globalThis.AbortController,
    Headers: globalThis.Headers,
    ReadableStream: globalThis.ReadableStream,
    Response: globalThis.Response,
    URL, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, Map, Date,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setInterval: (fn, ms) => { const id = ++timerSeq; intervals.set(id, { fn, ms }); return id },
    clearInterval: (id) => intervals.delete(id),
    setTimeout: (fn, ms) => { const id = ++timerSeq; timeouts.set(id, { fn, ms }); return id },
    clearTimeout: (id) => timeouts.delete(id),
  })
  vm.runInContext(DIRECT_CLIENT_JS, ctx)
  const flush = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)) }
  await flush()

  // 1. Trigger ice-failed and verify candidate type counts remain readable.
  const pc1 = peers[0]
  pc1.iceConnectionState = 'failed'
  pc1.oniceconnectionstatechange?.()
  await flush()
  const stFailed = fakeWindow.__DSH_PWA__.directStats()
  assert.equal(stFailed.lastFailureReason, 'ice-failed')
  assert.deepEqual(JSON.parse(JSON.stringify(stFailed.localCandidatesByType)), {
    host: 1, srflx: 1, prflx: 1, relay: 1, other: 1,
  })
  assert.deepEqual(JSON.parse(JSON.stringify(stFailed.remoteCandidatesByType)), {
    host: 2, srflx: 1, prflx: 1, relay: 1, other: 1,
  })
  // Mutating returned snapshot must not affect internal stats.
  stFailed.localCandidatesByType.host = 999
  assert.equal(fakeWindow.__DSH_PWA__.directStats().localCandidatesByType.host, 1)

  // 2. Retry and trigger ice-connect-timeout (8000ms timer).
  const retryEntry = [...timeouts.entries()].sort((a, b) => a[1].ms - b[1].ms)[0]
  assert.ok(retryEntry, 'retry timer armed after ice-failed')
  timeouts.delete(retryEntry[0])
  retryEntry[1].fn()
  await flush()

  const iceTimeoutEntry = [...timeouts.entries()].find(([, t]) => t.ms === 8000)
  assert.ok(iceTimeoutEntry, '8000ms iceConnectTimer armed')
  timeouts.delete(iceTimeoutEntry[0])
  iceTimeoutEntry[1].fn()
  await flush()

  const stTimeout = fakeWindow.__DSH_PWA__.directStats()
  assert.equal(stTimeout.lastFailureReason, 'ice-connect-timeout')
  assert.deepEqual(JSON.parse(JSON.stringify(stTimeout.localCandidatesByType)), {
    host: 1, srflx: 1, prflx: 1, relay: 1, other: 1,
  })
  assert.deepEqual(JSON.parse(JSON.stringify(stTimeout.remoteCandidatesByType)), {
    host: 2, srflx: 1, prflx: 1, relay: 1, other: 1,
  })
})

test('HostedDirectBridge observability: handshake/disconnect timeouts and onIceStateChange', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  cleanup.add(() => t.mock.timers.reset())
  const logs = []
  const telemetry = []
  const harness = createMockNdcHarness()

  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 150,
    handshakeTimeoutMs: 180,
    disconnectGraceMs: 160,
    idleTimeoutMs: 5000,
    loadNdc: async () => harness.ndc,
    onLog: (m) => logs.push(m),
    onTelemetryError: (ev) => telemetry.push(ev.errorCode),
  })
  cleanup.add(() => bridge.close())

  // 1. Handshake timeout increments handshakeTimeouts, logs, and emits one webrtc_ice_timeout.
  const res1 = await signalAndDrain(bridge, { deviceId: 'dev-obs-1', offerSdp: 'v=0' }, t)
  assert.equal(res1.ok, true)
  t.mock.timers.tick(190)
  await flushMicrotasks()
  assert.equal(bridge.stats().handshakeTimeouts, 1)
  assert.equal(bridge.stats().activeSessions, 0)
  assert.ok(logs.some((l) => l.includes('handshake timeout')))
  assert.deepEqual(telemetry, ['webrtc_ice_timeout'])
  telemetry.length = 0

  // 2. Disconnect grace timeout on an opened DC increments disconnectGraceTimeouts and emits webrtc_dc_disconnected.
  const res2 = await signalAndDrain(bridge, { deviceId: 'dev-obs-2', offerSdp: 'v=0' }, t)
  assert.equal(res2.ok, true)
  const pc2 = harness.peers[1]
  pc2.emitDataChannel(new harness.MockDc('dsh-direct', true))
  pc2.emitState('disconnected')
  await flushMicrotasks()
  t.mock.timers.tick(170)
  await flushMicrotasks()
  assert.equal(bridge.stats().disconnectGraceTimeouts, 1)
  assert.equal(bridge.stats().activeSessions, 0)
  assert.ok(logs.some((l) => l.includes('disconnect grace timeout')))
  assert.deepEqual(telemetry, ['webrtc_dc_disconnected'])
  telemetry.length = 0

  // 3. pc.onIceStateChange tracks ICE states (sanitizing unknown values), increments iceFailed,
  //    and deduplicates webrtc_ice_failed with pc.onStateChange('failed').
  const res3 = await signalAndDrain(bridge, { deviceId: 'dev-obs-3', offerSdp: 'v=0' }, t)
  assert.equal(res3.ok, true)
  const pc3 = harness.peers[2]
  pc3.emitIceState('checking')
  pc3.emitIceState('raw-untrusted-value')
  pc3.emitIceState('failed')
  pc3.emitState('failed')
  await flushMicrotasks()
  assert.equal(bridge.stats().iceFailed, 1)
  assert.equal(bridge.stats().pcFailed, 1)
  assert.ok(logs.some((l) => l.includes('ice state checking')))
  assert.ok(logs.some((l) => l.includes('ice state unknown')))
  assert.ok(logs.some((l) => l.includes('ice state failed')))
  assert.ok(logs.every((l) => !l.includes('raw-untrusted-value')), 'untrusted ICE state must be sanitized')
  assert.deepEqual(telemetry, ['webrtc_ice_failed'], 'ICE failed + PC failed must emit exactly one telemetry event')
})

test('HostedDirectBridge telemetry dedup: onIceStateChange(failed) before answer-timeout emits one terminal event while keeping counters', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  cleanup.add(() => t.mock.timers.reset())
  const telemetry = []
  const harness = createMockNdcHarness()
  const BasePeerConnection = harness.ndc.PeerConnection
  let failIceDuringOffer = false
  harness.ndc.PeerConnection = class extends BasePeerConnection {
    setRemoteDescription() {
      // Never produce a local answer so handleSignal hits answer-timeout.
      if (failIceDuringOffer) {
        queueMicrotask(() => {
          if (!this.closed) this.emitIceState('failed')
        })
      }
    }
  }

  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 120,
    answerTimeoutMs: 120,
    loadNdc: async () => harness.ndc,
    onTelemetryError: (ev) => telemetry.push(ev.errorCode),
  })
  cleanup.add(() => bridge.close())

  // 1. ICE fails before any answer is produced, then gather times out -> answer-timeout.
  //    Per-stage counters both increment, but only the first terminal telemetry event fires.
  failIceDuringOffer = true
  const pending1 = bridge.handleSignal({ deviceId: 'dev-ice-then-timeout', offerSdp: 'v=0' })
  await flushMicrotasks()
  t.mock.timers.tick(130)
  const res1 = await pending1
  assert.equal(res1.ok, false)
  assert.equal(res1.reason, 'answer-timeout')
  assert.equal(bridge.stats().iceFailed, 1)
  assert.equal(bridge.stats().gatherTimeouts, 1)
  assert.equal(bridge.stats().signalFailures['answer-timeout'], 1)
  assert.deepEqual(telemetry, ['webrtc_ice_failed'], 'onIceStateChange(failed) followed by answer-timeout must emit only one terminal telemetry event')
  telemetry.length = 0

  // 2. Normal answer-timeout without prior ICE failure still emits webrtc_ice_timeout.
  failIceDuringOffer = false
  const pending2 = bridge.handleSignal({ deviceId: 'dev-plain-timeout', offerSdp: 'v=0' })
  await flushMicrotasks()
  t.mock.timers.tick(130)
  const res2 = await pending2
  assert.equal(res2.ok, false)
  assert.equal(res2.reason, 'answer-timeout')
  assert.equal(bridge.stats().iceFailed, 1)
  assert.equal(bridge.stats().gatherTimeouts, 2)
  assert.equal(bridge.stats().signalFailures['answer-timeout'], 2)
  assert.deepEqual(telemetry, ['webrtc_ice_timeout'], 'standalone answer-timeout must still emit webrtc_ice_timeout')
})

test('hasTurnIceServer detects only libjuice-supported UDP TURN and desktop ICE budgets stay strictly below 8000ms client abort', async () => {
  const {
    hasTurnIceServer,
    resolveHostedIceServers,
    DEFAULT_ICE_GATHER_MAX_MS,
    DEFAULT_ICE_ANSWER_TIMEOUT_MS,
  } = await import(DIRECT_URL)

  assert.equal(hasTurnIceServer([]), false)
  assert.equal(hasTurnIceServer(['stun:stun.example.test:3478']), false)
  assert.equal(hasTurnIceServer([{ hostname: 'stun.example.test', port: 3478 }]), false)
  assert.equal(hasTurnIceServer(['turns:turn.example.test:5349?transport=tcp']), false)
  assert.equal(hasTurnIceServer(['turns:turn.example.test:5349']), false)
  assert.equal(hasTurnIceServer(['turns:turn.example.test:5349?transport=udp']), false)
  assert.equal(hasTurnIceServer(['turn:turn.example.test:3478?transport=tcp']), false)
  assert.equal(hasTurnIceServer([{ hostname: 'turn.example.test', port: 5349, relayType: 'TurnTls' }]), false)
  assert.equal(hasTurnIceServer([{ hostname: 'turn.example.test', port: 3478, relayType: 'TurnTcp' }]), false)
  assert.equal(hasTurnIceServer(['turn:turn.example.test:3478?transport=udp']), true)
  assert.equal(hasTurnIceServer(['turn:turn.example.test:3478']), true)
  assert.equal(hasTurnIceServer([{ hostname: 'turn.example.test', port: 3478, relayType: 'TurnUdp' }]), true)
  assert.equal(
    hasTurnIceServer(resolveHostedIceServers([{ urls: 'stun:stun.example.test:3478' }], undefined)),
    false,
  )
  assert.equal(
    hasTurnIceServer(
      resolveHostedIceServers(
        [
          { urls: 'stun:stun.example.test:3478' },
          { urls: 'turns:turn.example.test:5349?transport=tcp', username: 'u', credential: 'p' },
          { urls: 'turns:turn.example.test:5349', username: 'u', credential: 'p' },
          { urls: 'turns:turn.example.test:5349?transport=udp', username: 'u', credential: 'p' },
          { urls: 'turn:turn.example.test:3478?transport=tcp', username: 'u', credential: 'p' },
        ],
        undefined,
      ),
    ),
    false,
  )
  assert.equal(
    hasTurnIceServer(
      resolveHostedIceServers(
        [
          { urls: 'stun:stun.example.test:3478' },
          { urls: 'turn:turn.example.test:3478?transport=udp', username: 'u', credential: 'p' },
        ],
        undefined,
      ),
    ),
    true,
  )
  assert.ok(
    DEFAULT_ICE_GATHER_MAX_MS + DEFAULT_ICE_ANSWER_TIMEOUT_MS < 8000,
    `desktop gather (${DEFAULT_ICE_GATHER_MAX_MS}) + answer (${DEFAULT_ICE_ANSWER_TIMEOUT_MS}) must stay strictly below 8000ms client signal abort`,
  )
})

test('HostedDirectBridge.handleSignal: TURN-aware ICE gathering preserves late relay candidates and caps unreachable TURN at maxGatherMs', async (t) => {
  const {
    HostedDirectBridge,
    DEFAULT_ICE_GATHER_SETTLE_MS,
    DEFAULT_ICE_GATHER_MAX_MS,
  } = await import(DIRECT_URL)

  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  cleanup.add(() => t.mock.timers.reset())

  const turnIce = [
    { urls: 'stun:stun.example.test:3478' },
    { urls: 'turn:turn.example.test:3478?transport=udp', username: 'u', credential: 'p' },
  ]

  // 1. STUN-only keeps fast 400ms settle after first srflx.
  {
    const { peers, module } = createMockNdcModule()
    const bridge = new HostedDirectBridge({
      getTargetPort: () => 3080,
      getIceServers: () => [{ urls: 'stun:stun.example.test:3478' }],
      loadNdc: async () => module,
    })
    cleanup.add(() => bridge.close())
    let resolved = null
    const p = bridge.handleSignal({ deviceId: 'dev-stun-only', offerSdp: 'v=0' }).then((r) => { resolved = r; return r })
    await flushMicrotasks()
    peers[0].emitDescription('v=0\r\nstun-answer', 'answer')
    peers[0].emitCandidate('candidate:1 1 UDP 2122252543 192.168.1.20 50000 typ host', '0')
    t.mock.timers.tick(50)
    peers[0].emitCandidate('candidate:2 1 UDP 1686052607 203.0.113.9 50001 typ srflx raddr 192.168.1.20 rport 50000', '0')
    t.mock.timers.tick(DEFAULT_ICE_GATHER_SETTLE_MS - 1)
    await flushMicrotasks()
    assert.equal(resolved, null)
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.ok(resolved, 'STUN-only must settle 400ms after first srflx')
    assert.equal(resolved.ok, true)
    assert.equal(bridge.stats().lastGatherTurnConfigured, false)
    assert.equal(bridge.stats().lastGatherHasRelay, false)
    await p
  }

  // 2. TURN configured: srflx at 50ms must NOT cut off at 450ms; relay at 900ms is captured and settles after trailing window.
  {
    const { peers, module } = createMockNdcModule()
    const bridge = new HostedDirectBridge({
      getTargetPort: () => 3080,
      getIceServers: () => turnIce,
      loadNdc: async () => module,
    })
    cleanup.add(() => bridge.close())
    let resolved = null
    const p = bridge.handleSignal({ deviceId: 'dev-turn-late-relay', offerSdp: 'v=0' }).then((r) => { resolved = r; return r })
    await flushMicrotasks()
    peers[0].emitDescription('v=0\r\nturn-answer', 'answer')
    peers[0].emitCandidate('candidate:1 1 UDP 2122252543 192.168.1.20 50000 typ host', '0')
    t.mock.timers.tick(50)
    peers[0].emitCandidate('candidate:2 1 UDP 1686052607 203.0.113.9 50001 typ srflx raddr 192.168.1.20 rport 50000', '0')
    t.mock.timers.tick(DEFAULT_ICE_GATHER_SETTLE_MS)
    await flushMicrotasks()
    assert.equal(resolved, null, 'TURN-configured gather must not cut off at 450ms after srflx')
    t.mock.timers.tick(450)
    assert.equal(resolved, null, 'must still be waiting for relay at 900ms')
    peers[0].emitCandidate('candidate:3 1 TCP 41885439 198.51.100.7 50002 typ relay raddr 203.0.113.9 rport 50001', '0')
    t.mock.timers.tick(150)
    peers[0].emitCandidate('candidate:4 1 UDP 41885438 198.51.100.8 50003 typ relay raddr 203.0.113.9 rport 50001', '0')
    await flushMicrotasks()
    assert.equal(resolved, null, 'must keep trailing window open for additional relay candidates')
    t.mock.timers.tick(DEFAULT_ICE_GATHER_SETTLE_MS - 150)
    await flushMicrotasks()
    assert.ok(resolved, 'must settle once trailing window after first relay elapses')
    assert.equal(resolved.ok, true)
    assert.equal(resolved.candidates.filter((c) => /\btyp relay\b/.test(c.candidate)).length, 2)
    assert.equal(bridge.stats().lastGatherTurnConfigured, true)
    assert.equal(bridge.stats().lastGatherHasRelay, true)
    await p
  }

  // 3. TURN configured but unreachable: gracefully falls back at maxGatherMs without hanging.
  {
    const { peers, module } = createMockNdcModule()
    const logs = []
    const bridge = new HostedDirectBridge({
      getTargetPort: () => 3080,
      getIceServers: () => turnIce,
      loadNdc: async () => module,
      onLog: (msg) => logs.push(msg),
    })
    cleanup.add(() => bridge.close())
    let resolved = null
    const p = bridge.handleSignal({ deviceId: 'dev-turn-unreachable', offerSdp: 'v=0' }).then((r) => { resolved = r; return r })
    await flushMicrotasks()
    peers[0].emitDescription('v=0\r\nturn-timeout-answer', 'answer')
    peers[0].emitCandidate('candidate:1 1 UDP 2122252543 192.168.1.20 50000 typ host', '0')
    t.mock.timers.tick(50)
    peers[0].emitCandidate('candidate:2 1 UDP 1686052607 203.0.113.9 50001 typ srflx raddr 192.168.1.20 rport 50000', '0')
    t.mock.timers.tick(DEFAULT_ICE_GATHER_MAX_MS - 51)
    await flushMicrotasks()
    assert.equal(resolved, null, 'must wait until maxGatherMs when TURN is configured and no relay arrives')
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.ok(resolved, 'must return existing candidates at maxGatherMs when TURN is unreachable')
    assert.equal(resolved.ok, true)
    assert.equal(resolved.candidates.length, 2)
    assert.equal(bridge.stats().lastGatherTurnConfigured, true)
    assert.equal(bridge.stats().lastGatherHasRelay, false)
    assert.equal(bridge.stats().unsupportedTurnServersDropped, 0)
    assert.ok(logs.some((line) => line.includes('turn=true') && line.includes('relay=false')))
    await p
  }

  // 4. TCP/TLS-only TURN: filtered for libjuice, increments unsupportedTurnServersDropped,
  // logs a warning, marks lastGatherTurnConfigured=false, and lets srflx trigger 400ms settle.
  {
    const { peers, module } = createMockNdcModule()
    const logs = []
    const bridge = new HostedDirectBridge({
      getTargetPort: () => 3080,
      getIceServers: () => [
        { urls: 'stun:stun.example.test:3478' },
        { urls: 'turns:turn.example.test:5349?transport=tcp', username: 'u', credential: 'p' },
        { urls: 'turn:turn.example.test:3478?transport=tcp', username: 'u', credential: 'p' },
      ],
      loadNdc: async () => module,
      onLog: (msg) => logs.push(msg),
    })
    cleanup.add(() => bridge.close())
    let resolved = null
    const p = bridge.handleSignal({ deviceId: 'dev-turn-tcp-only', offerSdp: 'v=0' }).then((r) => { resolved = r; return r })
    await flushMicrotasks()
    assert.deepEqual(peers[0].config.iceServers, [{ hostname: 'stun.example.test', port: 3478 }])
    peers[0].emitDescription('v=0\r\ntcp-only-answer', 'answer')
    peers[0].emitCandidate('candidate:1 1 UDP 2122252543 192.168.1.20 50000 typ host', '0')
    t.mock.timers.tick(50)
    peers[0].emitCandidate('candidate:2 1 UDP 1686052607 203.0.113.9 50001 typ srflx raddr 192.168.1.20 rport 50000', '0')
    t.mock.timers.tick(DEFAULT_ICE_GATHER_SETTLE_MS - 1)
    await flushMicrotasks()
    assert.equal(resolved, null)
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.ok(resolved, 'TCP/TLS-only TURN must settle 400ms after first srflx instead of waiting 2200ms')
    assert.equal(resolved.ok, true)
    assert.equal(bridge.stats().lastGatherTurnConfigured, false)
    assert.equal(bridge.stats().lastGatherHasRelay, false)
    assert.equal(bridge.stats().unsupportedTurnServersDropped, 2)
    assert.ok(
      logs.some(
        (line) =>
          line.includes('dropped 2 unsupported TCP/TLS TURN URL(s) for libjuice') &&
          line.includes('(add turn:...?transport=udp for desktop relay)'),
      ),
    )
    await p

    // Second signal increments the cumulative unsupportedTurnServersDropped counter.
    const p2 = bridge.handleSignal({ deviceId: 'dev-turn-tcp-only-2', offerSdp: 'v=0' })
    await flushMicrotasks()
    peers[1].emitDescription('v=0\r\ntcp-only-answer-2', 'answer')
    peers[1].emitGatheringState('complete')
    t.mock.timers.tick(200)
    await p2
    assert.equal(bridge.stats().unsupportedTurnServersDropped, 4)
  }

  // 5. Dual-transport README shape (UDP TURN + TLS TURN): preserves TurnUdp, marks
  // lastGatherTurnConfigured=true, increments unsupportedTurnServersDropped, and logs
  // a neutral drop notice without the misleading add-UDP-TURN action hint.
  {
    const { peers, module } = createMockNdcModule()
    const logs = []
    const bridge = new HostedDirectBridge({
      getTargetPort: () => 3080,
      getIceServers: () => [
        { urls: 'stun:stun.example.test:3478' },
        {
          urls: [
            'turn:turn.example.com:3478?transport=udp',
            'turns:turn.example.com:5349?transport=tcp',
          ],
          username: 'u',
          credential: 'p',
        },
      ],
      loadNdc: async () => module,
      onLog: (msg) => logs.push(msg),
    })
    cleanup.add(() => bridge.close())
    const p = bridge.handleSignal({ deviceId: 'dev-turn-dual', offerSdp: 'v=0' })
    await flushMicrotasks()
    assert.deepEqual(peers[0].config.iceServers, [
      { hostname: 'stun.example.test', port: 3478 },
      { hostname: 'turn.example.com', port: 3478, username: 'u', password: 'p', relayType: 'TurnUdp' },
    ])
    peers[0].emitDescription('v=0\r\ndual-turn-answer', 'answer')
    peers[0].emitCandidate('candidate:1 1 UDP 41885438 198.51.100.8 50003 typ relay raddr 203.0.113.9 rport 50001', '0')
    peers[0].emitGatheringState('complete')
    t.mock.timers.tick(200)
    const res = await p
    assert.equal(res.ok, true)
    assert.equal(bridge.stats().lastGatherTurnConfigured, true)
    assert.equal(bridge.stats().lastGatherHasRelay, true)
    assert.equal(bridge.stats().unsupportedTurnServersDropped, 1)
    assert.ok(logs.some((line) => line.includes('dropped 1 unsupported TCP/TLS TURN URL(s) for libjuice')))
    assert.ok(
      !logs.some((line) => line.includes('add turn:...?transport=udp')),
      'must not emit add-UDP-TURN hint when UDP TURN is already configured',
    )
  }
})

test('direct-client.js: TURN-aware ICE gathering preserves late relay candidates and caps unreachable TURN at 2200ms', async () => {
  async function bootTurnGatherClient(iceServers) {
    let now = 0
    let nextTimerId = 0
    const timeouts = new Map()
    const intervals = new Map()
    const signalBodies = []
    const pcConfigs = []
    let latestPc = null
    let latestDc = null

    class FakeDc {
      constructor(label) { this.label = label; this.readyState = 'connecting' }
      send() {}
      close() { this.readyState = 'closed' }
    }
    class FakePeerConnection {
      constructor(config) {
        latestPc = this
        pcConfigs.push(config)
        this.iceConnectionState = 'new'
        this.iceGatheringState = 'gathering'
        this.localDescription = { sdp: 'v=0\r\noffer', type: 'offer' }
      }
      createDataChannel(label) { latestDc = new FakeDc(label); return latestDc }
      createOffer() { return Promise.resolve({ sdp: 'v=0\r\noffer', type: 'offer' }) }
      setLocalDescription() { return Promise.resolve() }
      setRemoteDescription() {
        this.iceConnectionState = 'connected'
        latestDc.readyState = 'open'
        latestDc.onopen?.()
        return Promise.resolve()
      }
      addIceCandidate() { return Promise.resolve() }
      close() { this.iceConnectionState = 'closed' }
    }

    const fakeWindow = {
      location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
      __DSH_PWA__: { hosted: { routeId: 'abcd', stunServers: ['stun:s.test:19393'] } },
      RTCPeerConnection: FakePeerConnection,
      WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
      fetch: async (url, init) => {
        if (String(url).includes('/pwa/direct/ice')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, iceServers, stunServers: ['stun:s.test:19393'] }) }
        }
        if (String(url).includes('/pwa/direct/signal')) {
          signalBodies.push(JSON.parse(init.body))
          return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 's1', answerSdp: 'v=0\r\nans', answerType: 'answer', candidates: [] }) }
        }
        return { ok: true, status: 200, json: async () => ({}) }
      },
    }

    const ctx = vm.createContext({
      window: fakeWindow,
      document: { visibilityState: 'visible', addEventListener: () => {} },
      RTCPeerConnection: FakePeerConnection,
      AbortController: globalThis.AbortController,
      Headers: globalThis.Headers,
      ReadableStream: globalThis.ReadableStream,
      Response: globalThis.Response,
      URL, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, Map, Date,
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      setInterval: (fn, ms) => { const id = ++nextTimerId; intervals.set(id, { fn, ms }); return id },
      clearInterval: (id) => intervals.delete(id),
      setTimeout: (fn, ms) => { const id = ++nextTimerId; timeouts.set(id, { fn, due: now + ms, ms }); return id },
      clearTimeout: (id) => timeouts.delete(id),
    })

    const flush = async () => {
      for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r))
    }
    const advance = async (ms) => {
      const target = now + ms
      while (true) {
        let nextEntry = null
        for (const [id, timer] of timeouts.entries()) {
          if (timer.due <= target && (nextEntry === null || timer.due < nextEntry[1].due)) {
            nextEntry = [id, timer]
          }
        }
        if (nextEntry === null) break
        timeouts.delete(nextEntry[0])
        now = nextEntry[1].due
        nextEntry[1].fn()
        await flush()
      }
      now = target
      await flush()
    }

    vm.runInContext(DIRECT_CLIENT_JS, ctx)
    await flush()
    return {
      get pc() { return latestPc },
      stats: () => fakeWindow.__DSH_PWA__.directStats(),
      pcConfigs,
      signalBodies,
      advance,
    }
  }

  const turnIce = [
    { urls: 'stun:s.test:19393' },
    { urls: 'turns:turn.example.test:5349?transport=tcp', username: 'u', credential: 'secret-turn-cred' },
  ]

  // 1. STUN-only still posts at 50 + 400 = 450ms.
  {
    const client = await bootTurnGatherClient([{ urls: 'stun:s.test:19393' }])
    await client.advance(50)
    client.pc.onicecandidate({ candidate: { candidate: 'candidate:2 1 UDP 1686052607 203.0.113.5 50002 typ srflx', sdpMid: '0' } })
    await client.advance(400)
    assert.equal(client.signalBodies.length, 1)
    assert.equal(client.stats().turnConfigured, false)
    assert.equal(client.stats().lastGatherHasRelay, false)
    assert.equal(client.pcConfigs[0].iceTransportPolicy, 'all')
  }

  // 2. TURN configured: srflx at 50ms does NOT cut off at 450ms; relay at 900ms is sent in /pwa/direct/signal.
  {
    const client = await bootTurnGatherClient(turnIce)
    await client.advance(50)
    client.pc.onicecandidate({ candidate: { candidate: 'candidate:2 1 UDP 1686052607 203.0.113.5 50002 typ srflx', sdpMid: '0' } })
    await client.advance(400)
    assert.equal(client.signalBodies.length, 0, 'TURN-configured client must not cut off at 450ms after srflx')
    await client.advance(450)
    assert.equal(client.signalBodies.length, 0, 'must still be gathering at 900ms waiting for relay')
    client.pc.onicecandidate({ candidate: { candidate: 'candidate:3 1 TCP 41885439 198.51.100.2 50000 typ relay', sdpMid: '0' } })
    await client.advance(399)
    assert.equal(client.signalBodies.length, 0, 'must wait trailing window after relay')
    await client.advance(1)
    assert.equal(client.signalBodies.length, 1)
    assert.ok(client.signalBodies[0].candidates.some((c) => /\btyp relay\b/.test(c.candidate)))
    assert.ok(!JSON.stringify(client.signalBodies[0]).includes('secret-turn-cred'), 'TURN credential must never enter signal body')
    assert.equal(client.stats().turnConfigured, true)
    assert.equal(client.stats().lastGatherHasRelay, true)
    assert.equal(client.stats().iceTransportPolicy, 'all')
  }

  // 3. TURN configured but unreachable: posts at 2200ms maxGatherMs with existing candidates.
  {
    const client = await bootTurnGatherClient(turnIce)
    await client.advance(50)
    client.pc.onicecandidate({ candidate: { candidate: 'candidate:2 1 UDP 1686052607 203.0.113.5 50002 typ srflx', sdpMid: '0' } })
    await client.advance(2149)
    assert.equal(client.signalBodies.length, 0)
    await client.advance(1)
    assert.equal(client.signalBodies.length, 1)
    assert.equal(client.signalBodies[0].candidates.length, 1)
    assert.equal(client.stats().turnConfigured, true)
    assert.equal(client.stats().lastGatherHasRelay, false)
  }
})

test('direct-client.js: switches to iceTransportPolicy relay after ICE failure when TURN is configured and resets after STABLE_DIRECT_MS or network change', async () => {
  async function bootReconnectClient(iceServers) {
    let now = 0
    let nextTimerId = 0
    const timeouts = new Map()
    const intervals = new Map()
    const winListeners = new Map()
    const connListeners = new Map()
    const peers = []
    const pcConfigs = []

    class FakeDc {
      constructor(label) { this.label = label; this.readyState = 'connecting' }
      send() {}
      close() { this.readyState = 'closed' }
    }
    class FakePeerConnection {
      constructor(config) {
        pcConfigs.push(config)
        this.connectionState = 'new'
        this.iceConnectionState = 'new'
        this.iceGatheringState = 'complete'
        this.localDescription = { sdp: 'v=0\r\noffer', type: 'offer' }
        this.dc = null
        peers.push(this)
      }
      createDataChannel(label) { this.dc = new FakeDc(label); return this.dc }
      createOffer() { return Promise.resolve({ sdp: 'v=0\r\noffer', type: 'offer' }) }
      setLocalDescription() { return Promise.resolve() }
      setRemoteDescription() { return Promise.resolve() }
      addIceCandidate() { return Promise.resolve() }
      close() { this.connectionState = 'closed'; this.iceConnectionState = 'closed' }
    }

    const fakeWindow = {
      location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
      __DSH_PWA__: { hosted: { routeId: 'abcd', stunServers: ['stun:s.test:19393'] } },
      RTCPeerConnection: FakePeerConnection,
      WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
      addEventListener: (ev, fn) => winListeners.set(ev, fn),
      fetch: async (url) => {
        if (String(url).includes('/pwa/direct/ice')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, iceServers, stunServers: ['stun:s.test:19393'] }) }
        }
        if (String(url).includes('/pwa/direct/signal')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: 's' + peers.length, answerSdp: 'v=0\r\nans', answerType: 'answer', candidates: [] }) }
        }
        return { ok: true, status: 200, json: async () => ({}) }
      },
    }

    const ctx = vm.createContext({
      window: fakeWindow,
      document: { visibilityState: 'visible', addEventListener: () => {} },
      navigator: { connection: { addEventListener: (ev, fn) => connListeners.set(ev, fn) } },
      RTCPeerConnection: FakePeerConnection,
      AbortController: globalThis.AbortController,
      Headers: globalThis.Headers,
      ReadableStream: globalThis.ReadableStream,
      Response: globalThis.Response,
      URL, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, Map, Date,
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      setInterval: (fn, ms) => { const id = ++nextTimerId; intervals.set(id, { fn, ms }); return id },
      clearInterval: (id) => intervals.delete(id),
      setTimeout: (fn, ms) => { const id = ++nextTimerId; timeouts.set(id, { fn, due: now + ms, ms }); return id },
      clearTimeout: (id) => timeouts.delete(id),
    })

    const flush = async () => {
      for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r))
    }
    const advance = async (ms) => {
      const target = now + ms
      while (true) {
        let nextEntry = null
        for (const [id, timer] of timeouts.entries()) {
          if (timer.due <= target && (nextEntry === null || timer.due < nextEntry[1].due)) {
            nextEntry = [id, timer]
          }
        }
        if (nextEntry === null) break
        timeouts.delete(nextEntry[0])
        now = nextEntry[1].due
        nextEntry[1].fn()
        await flush()
      }
      now = target
      await flush()
    }

    vm.runInContext(DIRECT_CLIENT_JS, ctx)
    await flush()
    return {
      peers,
      pcConfigs,
      winListeners,
      connListeners,
      stats: () => fakeWindow.__DSH_PWA__.directStats(),
      advance,
      flush,
    }
  }

  const turnIce = [
    { urls: 'stun:s.test:19393' },
    { urls: 'turns:turn.example.test:5349?transport=tcp', username: 'u', credential: 'p' },
  ]

  // 1. TURN configured + ice-failed -> 2nd attempt uses relay; after STABLE_DIRECT_MS -> restores 'all'.
  {
    const client = await bootReconnectClient(turnIce)
    assert.equal(client.pcConfigs.length, 1)
    assert.equal(client.pcConfigs[0].iceTransportPolicy, 'all')
    assert.equal(client.stats().iceTransportPolicy, 'all')

    client.peers[0].iceConnectionState = 'failed'
    client.peers[0].oniceconnectionstatechange()
    await client.advance(1000)
    assert.equal(client.pcConfigs.length, 2)
    assert.equal(client.pcConfigs[1].iceTransportPolicy, 'relay', '2nd attempt after ice-failed must use relay policy')
    assert.equal(client.stats().iceTransportPolicy, 'relay')

    // Open DataChannel on attempt 2 and verify stability reset at 15000ms.
    client.peers[1].dc.readyState = 'open'
    client.peers[1].dc.onopen()
    await client.advance(14999)
    assert.equal(client.stats().iceTransportPolicy, 'relay', 'policy stays relay before STABLE_DIRECT_MS')
    await client.advance(1)
    assert.equal(client.stats().iceTransportPolicy, 'all', 'policy resets to all after STABLE_DIRECT_MS')

    // Subsequent normal dc-closed reconnect uses default 'all' policy.
    client.peers[1].dc.onclose()
    await client.advance(1000)
    assert.equal(client.pcConfigs.length, 3)
    assert.equal(client.pcConfigs[2].iceTransportPolicy, 'all')
  }

  // 2. TURN configured + pc-failed -> relay fallback; network change resets policy back to 'all'.
  {
    const client = await bootReconnectClient(turnIce)
    client.peers[0].connectionState = 'failed'
    client.peers[0].onconnectionstatechange()
    await client.advance(1000)
    assert.equal(client.pcConfigs.length, 2)
    assert.equal(client.pcConfigs[1].iceTransportPolicy, 'relay', '2nd attempt after pc-failed must use relay policy')

    // Fail attempt 2 so handshake is no longer in flight (waiting on backoff), then trigger online network recovery.
    client.peers[1].connectionState = 'failed'
    client.peers[1].onconnectionstatechange()
    client.winListeners.get('online')()
    await client.advance(0)
    assert.equal(client.pcConfigs.length, 3)
    assert.equal(client.pcConfigs[2].iceTransportPolicy, 'all', 'network recovery must reset policy to all')
  }

  // 3. STUN-only never switches to relay even after ice-failed.
  {
    const client = await bootReconnectClient([{ urls: 'stun:s.test:19393' }])
    assert.equal(client.pcConfigs[0].iceTransportPolicy, 'all')
    client.peers[0].iceConnectionState = 'failed'
    client.peers[0].oniceconnectionstatechange()
    await client.advance(1000)
    assert.equal(client.pcConfigs.length, 2)
    assert.equal(client.pcConfigs[1].iceTransportPolicy, 'all', 'STUN-only must never switch to relay policy')
  }

  // 4. Repeated ICE failures bound consecutive relay-only attempts and periodically restore 'all'
  //    (all -> relay -> relay -> all -> relay -> relay -> all) so unreachable TURN cannot lock out direct/STUN recovery.
  {
    const client = await bootReconnectClient(turnIce)
    const expectedPolicies = ['all', 'relay', 'relay', 'all', 'relay', 'relay', 'all']
    const backoffDelays = [1000, 2000, 4000, 8000, 16000, 16000]

    for (let i = 0; i < expectedPolicies.length; i += 1) {
      assert.equal(client.pcConfigs.length, i + 1)
      assert.equal(
        client.pcConfigs[i].iceTransportPolicy,
        expectedPolicies[i],
        `attempt ${i + 1} must use iceTransportPolicy=${expectedPolicies[i]}`,
      )
      assert.equal(client.stats().iceTransportPolicy, expectedPolicies[i])

      if (i === expectedPolicies.length - 1) break
      if (i === 1) {
        // Trigger ice-connect-timeout (8000ms) on the first relay attempt.
        await client.advance(8000)
      } else if (i === 2) {
        client.peers[i].connectionState = 'failed'
        client.peers[i].onconnectionstatechange()
      } else {
        client.peers[i].iceConnectionState = 'failed'
        client.peers[i].oniceconnectionstatechange()
      }
      await client.advance(backoffDelays[i])
    }

    assert.deepEqual(
      client.pcConfigs.map((cfg) => cfg.iceTransportPolicy),
      expectedPolicies,
    )
  }

  // 5. Mixed failures: one ice-failed followed by repeated short-lived (< STABLE_DIRECT_MS)
  //    relay DataChannel disconnects must still consume the relay budget and restore 'all'
  //    after ICE_RELAY_MAX_CONSECUTIVE_ATTEMPTS (2), rather than staying pinned on 'relay'.
  {
    const client = await bootReconnectClient(turnIce)
    assert.equal(client.pcConfigs[0].iceTransportPolicy, 'all')
    assert.equal(client.stats().iceTransportPolicy, 'all')

    // Attempt 1 ('all') fails with ice-failed -> arms relay budget (2 attempts).
    client.peers[0].iceConnectionState = 'failed'
    client.peers[0].oniceconnectionstatechange()
    await client.advance(1000)

    // Attempt 2 ('relay') opens DataChannel, stays open 1s (< 15s), then closes with dc-closed.
    assert.equal(client.pcConfigs.length, 2)
    assert.equal(client.pcConfigs[1].iceTransportPolicy, 'relay')
    assert.equal(client.stats().iceTransportPolicy, 'relay')
    client.peers[1].dc.readyState = 'open'
    client.peers[1].dc.onopen()
    await client.advance(1000)
    client.peers[1].dc.onclose()
    await client.advance(2000)

    // Attempt 3 ('relay') opens DataChannel, stays open 1s (< 15s), then closes with dc-closed.
    assert.equal(client.pcConfigs.length, 3)
    assert.equal(client.pcConfigs[2].iceTransportPolicy, 'relay')
    assert.equal(client.stats().iceTransportPolicy, 'relay')
    client.peers[2].dc.readyState = 'open'
    client.peers[2].dc.onopen()
    await client.advance(1000)
    client.peers[2].dc.onclose()
    await client.advance(4000)

    // Attempt 4 must restore 'all' because the 2-attempt relay budget is exhausted.
    assert.equal(client.pcConfigs.length, 4)
    assert.equal(client.pcConfigs[3].iceTransportPolicy, 'all', '4th attempt must restore all after 2 short-lived relay disconnects')
    assert.equal(client.stats().iceTransportPolicy, 'all')

    // Another short-lived non-ICE disconnect on Attempt 4 ('all') must remain 'all'.
    client.peers[3].dc.readyState = 'open'
    client.peers[3].dc.onopen()
    await client.advance(1000)
    client.peers[3].dc.onclose()
    await client.advance(8000)
    assert.equal(client.pcConfigs.length, 5)
    assert.equal(client.pcConfigs[4].iceTransportPolicy, 'all', 'non-ICE disconnect on all must keep policy all')
    assert.equal(client.stats().iceTransportPolicy, 'all')

    // A subsequent ice-failed on Attempt 5 ('all') re-arms relay fallback for Attempt 6.
    client.peers[4].iceConnectionState = 'failed'
    client.peers[4].oniceconnectionstatechange()
    await client.advance(16000)
    assert.equal(client.pcConfigs.length, 6)
    assert.equal(client.pcConfigs[5].iceTransportPolicy, 'relay', 'new ice-failed on all must re-arm relay fallback')
    assert.equal(client.stats().iceTransportPolicy, 'relay')

    assert.deepEqual(
      client.pcConfigs.map((cfg) => cfg.iceTransportPolicy),
      ['all', 'relay', 'relay', 'all', 'all', 'relay'],
    )
  }
})

test('HostedDirectBridge: upstream WS streaming parser handles split headers, coalesced frames, oversize header rejection (1009), and stop-after-close', async () => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const { createHash } = require('node:crypto')

  function buildWsFrame(opcode, fin, payload, masked = false) {
    const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
    const maskBit = masked ? 0x80 : 0x00
    const len = payload.length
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
    if (!masked) return Buffer.concat([hdr, payload])
    const mask = Buffer.from([0x13, 0x37, 0x42, 0x99])
    const body = Buffer.from(payload)
    for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i & 3]
    return Buffer.concat([hdr, mask, body])
  }

  const upstreamSockets = new Map()
  const upstream = http.createServer()
  upstream.on('upgrade', (req, sock) => {
    const key = req.headers['sec-websocket-key'] || ''
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    sock.on('error', () => {})
    upstreamSockets.set(req.url, sock)
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  const { peers, module } = createMockNdcModule()
  const bridge = new HostedDirectBridge({ getTargetPort: () => upstreamPort, loadNdc: async () => module })
  const sent = []
  const waiters = []
  const waitMsg = (pred, timeoutMs = 4000) => new Promise((resolve, reject) => {
    const idx = sent.findIndex(pred)
    if (idx >= 0) { resolve(sent.splice(idx, 1)[0]); return }
    const timer = setTimeout(() => reject(new Error('mock dc msg timeout')), timeoutMs)
    waiters.push({ pred, resolve: (m) => { clearTimeout(timer); resolve(m) } })
  })
  let onDcMessage = null
  const mockDc = {
    getLabel: () => 'dsh-direct',
    isOpen: () => true,
    onOpen: () => {},
    onClosed: () => {},
    onError: () => {},
    onMessage: (cb) => { onDcMessage = cb },
    sendMessage: (raw) => {
      const msg = JSON.parse(String(raw))
      const idx = waiters.findIndex((w) => w.pred(msg))
      if (idx >= 0) { const [w] = waiters.splice(idx, 1); w.resolve(msg) }
      else sent.push(msg)
      return true
    },
    bufferedAmount: () => 0,
    close: () => {},
  }

  try {
    const sigPromise = bridge.handleSignal({ deviceId: 'dev-ws-parser', offerSdp: 'v=0', stunServers: [] })
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    peers[0].emitDescription('v=0\r\na=answer', 'answer')
    peers[0].emitCandidate('candidate:1 1 UDP 2122252543 127.0.0.1 50000 typ host', '0')
    peers[0].emitGatheringState('complete')
    const sig = await sigPromise
    assert.equal(sig.ok, true)
    peers[0]._onDataChannel(mockDc)

    // 1. Split 2/4/10-byte headers + masked/unmasked + coalesced frames + close stopping trailing frame
    onDcMessage(JSON.stringify({ t: 'wsOpen', id: 'ws-split', path: '/ws/split' }))
    await waitMsg((m) => m.t === 'wsOpenAck' && m.id === 'ws-split')
    const sock1 = upstreamSockets.get('/ws/split')
    assert.ok(sock1)

    const p1 = Buffer.from('small-unmasked')
    const p2 = Buffer.alloc(300, 0x6b)
    const p3 = Buffer.alloc(70_000, 0x55)
    const f1 = buildWsFrame(0x1, true, p1, false)
    const f2 = buildWsFrame(0x2, true, p2, true)
    const f3 = buildWsFrame(0x2, true, p3, false)
    const fClose = buildWsFrame(0x8, true, Buffer.alloc(0), false)
    const fTrailing = buildWsFrame(0x1, true, Buffer.from('trailing-must-not-deliver'), false)
    const stream = Buffer.concat([f1, f2, f3, fClose, fTrailing])

    const cuts = [1, 2, f1.length + 1, f1.length + 3, f1.length + 6, f1.length + f2.length + 1, f1.length + f2.length + 5, f1.length + f2.length + 10, f1.length + f2.length + 20_000]
    let off = 0
    for (const c of cuts) {
      sock1.write(stream.subarray(off, c))
      off = c
      await new Promise((r) => setTimeout(r, 2))
    }
    sock1.write(stream.subarray(off))

    const m1 = await waitMsg((m) => m.t === 'wsFrame' && m.id === 'ws-split')
    assert.equal(m1.binary, false)
    assert.deepEqual(Buffer.from(m1.dataB64, 'base64'), p1)

    const m2 = await waitMsg((m) => m.t === 'wsFrame' && m.id === 'ws-split')
    assert.equal(m2.binary, true)
    assert.deepEqual(Buffer.from(m2.dataB64, 'base64'), p2)

    // p3 (70,000 bytes) is chunked into wsFrameChunk messages of 16 KiB
    const p3Chunks = []
    let p3Total = null
    while (p3Total === null || p3Chunks.length < p3Total) {
      const ch = await waitMsg((m) => m.t === 'wsFrameChunk' && m.id === 'ws-split')
      p3Total = ch.total
      p3Chunks[ch.seq] = Buffer.from(ch.dataB64, 'base64')
    }
    assert.deepEqual(Buffer.concat(p3Chunks), p3)

    const wsClose1 = await waitMsg((m) => m.t === 'wsClose' && m.id === 'ws-split')
    assert.equal(wsClose1.code, 1000)
    assert.equal(sent.some((m) => m.id === 'ws-split' && (m.t === 'wsFrame' || m.t === 'wsFrameChunk')), false, 'trailing frame after close must not be delivered')

    // 2. Oversize declared header (> 64 MiB) immediately closes with 1009 message-too-big without payload
    onDcMessage(JSON.stringify({ t: 'wsOpen', id: 'ws-over', path: '/ws/over' }))
    await waitMsg((m) => m.t === 'wsOpenAck' && m.id === 'ws-over')
    const sock2 = upstreamSockets.get('/ws/over')
    assert.ok(sock2)

    const hdr10 = Buffer.alloc(10)
    hdr10[0] = 0x82
    hdr10[1] = 127
    hdr10.writeBigUInt64BE(BigInt(64 * 1024 * 1024 + 1), 2)
    sock2.write(hdr10.subarray(0, 4))
    await new Promise((r) => setTimeout(r, 5))
    sock2.write(hdr10.subarray(4))

    const wsClose2 = await waitMsg((m) => m.t === 'wsClose' && m.id === 'ws-over')
    assert.equal(wsClose2.code, 1009)
    assert.equal(wsClose2.reason, 'message-too-big')
  } finally {
    bridge.close()
    for (const s of upstreamSockets.values()) s.destroy()
    await new Promise((r) => upstream.close(r))
  }
})

test('direct-client.js: stops and cleans up on authLost, dsh-pwa:auth-lost, and 401/403 ICE or signal responses', async () => {
  async function bootAuthClient(options = {}) {
    let now = 1000
    let nextTimerId = 0
    const intervals = new Map()
    const timeouts = new Map()
    const winListeners = new Map()
    const docListeners = new Map()
    const connListeners = new Map()
    const peers = []
    const diagEvents = []
    const stateEvents = []
    let iceCalls = 0
    let signalCalls = 0

    class FakeDc {
      constructor(label) {
        this.label = label
        this.readyState = 'connecting'
        this.closedCount = 0
        this.bufferedAmount = 0
      }
      send() {}
      close() {
        this.readyState = 'closed'
        this.closedCount += 1
      }
    }
    class FakePeerConnection {
      constructor(config) {
        this.config = config
        this.connectionState = 'new'
        this.iceConnectionState = 'new'
        this.iceGatheringState = options.iceGatheringState || 'complete'
        this.localDescription = { sdp: 'v=0\r\noffer', type: 'offer' }
        this.dc = null
        this.closedCount = 0
        peers.push(this)
      }
      createDataChannel(label) { this.dc = new FakeDc(label); return this.dc }
      createOffer() { return Promise.resolve({ sdp: 'v=0\r\noffer', type: 'offer' }) }
      setLocalDescription(offer) {
        if (typeof options.onSetLocalDescription === 'function') {
          return options.onSetLocalDescription(this, offer)
        }
        return Promise.resolve()
      }
      setRemoteDescription() {
        this.connectionState = 'connected'
        this.iceConnectionState = 'connected'
        if (options.autoOpenDc !== false && this.dc) {
          this.dc.readyState = 'open'
          this.dc.onopen?.()
        }
        return Promise.resolve()
      }
      addIceCandidate() { return Promise.resolve() }
      close() {
        this.connectionState = 'closed'
        this.iceConnectionState = 'closed'
        this.closedCount += 1
      }
    }

    const pwaObj = {
      hosted: { routeId: 'abcd', stunServers: ['stun:s.test:19393'] },
      diag: (type, detail) => diagEvents.push({ type, detail }),
    }
    if (options.initialAuthLost === true) {
      pwaObj.authLost = true
    }

    const fakeWindow = {
      location: { origin: 'https://pwa.test', host: 'pwa.test', protocol: 'https:' },
      __DSH_PWA__: pwaObj,
      RTCPeerConnection: FakePeerConnection,
      WebSocket: function FakeNativeWs(url) { this.url = url; this.native = true },
      addEventListener: (ev, fn) => {
        if (!winListeners.has(ev)) winListeners.set(ev, [])
        winListeners.get(ev).push(fn)
      },
      dispatchEvent: (ev) => {
        if (ev && ev.type === 'dsh-pwa:connection-state') {
          stateEvents.push(ev.detail)
          if (typeof options.onConnectionStateEvent === 'function') {
            options.onConnectionStateEvent(ev.detail, {
              dispatchAuthLost: () => {
                pwaObj.authLost = true
                for (const fn of winListeners.get('dsh-pwa:auth-lost') || []) fn({ type: 'dsh-pwa:auth-lost' })
              },
            })
          }
        }
        for (const fn of winListeners.get(ev?.type) || []) fn(ev)
      },
      fetch: (url, init) => {
        if (String(url).includes('/pwa/direct/ice')) {
          iceCalls += 1
          if (typeof options.onIceFetch === 'function') {
            return Promise.resolve().then(() => options.onIceFetch(iceCalls, init))
          }
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] }) })
        }
        if (String(url).includes('/pwa/direct/signal')) {
          signalCalls += 1
          if (typeof options.onSignalFetch === 'function') {
            return Promise.resolve().then(() => options.onSignalFetch(signalCalls, init))
          }
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, sessionId: 's' + signalCalls, answerSdp: 'v=0\r\nans', answerType: 'answer', candidates: [] }) })
        }
        if (typeof options.onOtherFetch === 'function') {
          return options.onOtherFetch(url, init, {
            dispatchAuthLost: () => {
              pwaObj.authLost = true
              for (const fn of winListeners.get('dsh-pwa:auth-lost') || []) fn({ type: 'dsh-pwa:auth-lost' })
            },
          })
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({}) })
      },
    }

    const fakeDocument = {
      visibilityState: 'visible',
      addEventListener: (ev, fn) => docListeners.set(ev, fn),
    }

    const ctx = vm.createContext({
      window: fakeWindow,
      document: fakeDocument,
      navigator: { connection: { addEventListener: (ev, fn) => connListeners.set(ev, fn) } },
      RTCPeerConnection: FakePeerConnection,
      CustomEvent: class FakeCustomEvent {
        constructor(type, init) {
          this.type = type
          this.detail = init ? init.detail : undefined
        }
      },
      AbortController: globalThis.AbortController,
      Headers: globalThis.Headers,
      ReadableStream: globalThis.ReadableStream,
      Response: globalThis.Response,
      URL, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, Map, Date,
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      setInterval: (fn, ms) => { const id = ++nextTimerId; intervals.set(id, { fn, ms }); return id },
      clearInterval: (id) => intervals.delete(id),
      setTimeout: (fn, ms) => { const id = ++nextTimerId; timeouts.set(id, { fn, due: now + ms, ms }); return id },
      clearTimeout: (id) => timeouts.delete(id),
    })

    const flush = async () => {
      for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r))
    }
    const advance = async (ms) => {
      const target = now + ms
      while (true) {
        let nextEntry = null
        for (const [id, timer] of timeouts.entries()) {
          if (timer.due <= target && (nextEntry === null || timer.due < nextEntry[1].due)) {
            nextEntry = [id, timer]
          }
        }
        if (nextEntry === null) break
        timeouts.delete(nextEntry[0])
        now = nextEntry[1].due
        nextEntry[1].fn()
        await flush()
      }
      now = target
      await flush()
    }
    const triggerAllRecoveryEvents = async () => {
      const reasonBefore = pwaObj.connectionState?.reason
      const stateCountBefore = stateEvents.length
      const diagCountBefore = diagEvents.length
      fakeDocument.visibilityState = 'hidden'
      docListeners.get('visibilitychange')?.()
      fakeDocument.visibilityState = 'visible'
      docListeners.get('visibilitychange')?.()
      for (const fn of winListeners.get('online') || []) fn()
      connListeners.get('change')?.()
      await advance(30000)
      assert.equal(pwaObj.connectionState?.reason, reasonBefore, 'recovery events including visibility hidden must not overwrite connectionState.reason')
      assert.equal(stateEvents.length, stateCountBefore, 'recovery events including visibility hidden must not emit spurious connection-state events')
      assert.equal(diagEvents.length, diagCountBefore, 'recovery events including visibility hidden must not emit spurious diag events')
    }

    vm.runInContext(DIRECT_CLIENT_JS, ctx)
    await flush()

    return {
      peers,
      intervals,
      timeouts,
      diagEvents,
      stateEvents,
      pwa: pwaObj,
      window: fakeWindow,
      setVisibility: (state) => {
        fakeDocument.visibilityState = state
        docListeners.get('visibilitychange')?.()
      },
      dispatchAuthLost: () => {
        pwaObj.authLost = true
        for (const fn of winListeners.get('dsh-pwa:auth-lost') || []) fn({ type: 'dsh-pwa:auth-lost' })
      },
      triggerAllRecoveryEvents,
      iceCalls: () => iceCalls,
      signalCalls: () => signalCalls,
      stats: () => pwaObj.directStats(),
      advance,
      flush,
    }
  }

  // 1. Startup with window.__DSH_PWA__.authLost === true skips ICE/signal/PeerConnection and ignores recovery events.
  {
    const client = await bootAuthClient({ initialAuthLost: true })
    assert.equal(client.iceCalls(), 0)
    assert.equal(client.signalCalls(), 0)
    assert.equal(client.peers.length, 0)
    assert.equal(client.intervals.size, 0)
    assert.equal(client.timeouts.size, 0)
    await client.triggerAllRecoveryEvents()
    assert.equal(client.iceCalls(), 0)
    assert.equal(client.signalCalls(), 0)
    assert.equal(client.peers.length, 0)
  }

  // 2. Active direct session receiving dsh-pwa:auth-lost tears down pc/dc/pingTimer immediately, emits one road-b/auth-lost state event, is idempotent, and blocks recovery.
  {
    const client = await bootAuthClient()
    assert.equal(client.peers.length, 1)
    assert.equal(client.stats().mode, 'direct')
    assert.equal(client.intervals.size, 1, 'pingTimer interval is active while direct')
    const activePc = client.peers[0]
    const activeDc = activePc.dc
    const stateCountBeforeAuthLost = client.stateEvents.length
    const diagCountBeforeAuthLost = client.diagEvents.length

    client.dispatchAuthLost()
    assert.equal(client.stats().mode, 'road-b')
    assert.equal(activePc.closedCount, 1)
    assert.equal(activeDc.closedCount, 1)
    assert.equal(client.intervals.size, 0, 'pingTimer must be cleared on auth-lost')
    assert.equal(client.timeouts.size, 0, 'all pending timeouts must be cleared on auth-lost')
    assert.equal(client.pwa.connectionState?.reason, 'auth-lost')
    assert.equal(client.stateEvents.length, stateCountBeforeAuthLost + 1, 'first auth-lost transition must emit dsh-pwa:connection-state')
    assert.equal(client.stateEvents.at(-1).phase, 'road-b')
    assert.equal(client.stateEvents.at(-1).mode, 'road-b')
    assert.equal(client.stateEvents.at(-1).reason, 'auth-lost')
    assert.equal(client.stats().failureCounts['auth-lost'], undefined, 'auth-lost is a lifecycle reason, not a failureCount')
    assert.equal(client.diagEvents.length, diagCountBeforeAuthLost, 'stopForAuthLost must not emit pwa.diag after auth-lost')

    const stateCountAfterFirst = client.stateEvents.length
    const diagCountAfterFirst = client.diagEvents.length
    client.dispatchAuthLost()
    assert.equal(client.stateEvents.length, stateCountAfterFirst, 'duplicate dsh-pwa:auth-lost must be idempotent')
    assert.equal(client.diagEvents.length, diagCountAfterFirst, 'duplicate dsh-pwa:auth-lost must not duplicate diag')

    await client.triggerAllRecoveryEvents()
    assert.equal(client.iceCalls(), 1)
    assert.equal(client.signalCalls(), 1)
    assert.equal(client.peers.length, 1)
    assert.equal(client.intervals.size, 0)
  }

  // 3. /pwa/direct/ice returning 401 or 403 stops without fallbackStuns or PeerConnection, aborts stalled body via cancelIce(), sets pwa.authLost, and cancels the ICE timer.
  for (const status of [401, 403]) {
    let iceAbortSignal = null
    let jsonCalled = false
    const client = await bootAuthClient({
      onIceFetch: (_calls, init) => {
        iceAbortSignal = init?.signal || null
        return Promise.resolve({
          ok: false,
          status,
          json: () => {
            jsonCalled = true
            return new Promise(() => {})
          },
        })
      },
    })
    assert.equal(client.iceCalls(), 1)
    assert.equal(client.signalCalls(), 0)
    assert.equal(jsonCalled, false, `ICE ${status} must stop before awaiting stalled response body`)
    assert.equal(iceAbortSignal?.aborted, true, `ICE ${status} must abort controller via cancelIce() to cancel stalled body`)
    assert.equal(client.peers.length, 0, `ICE ${status} must not fall back to STUN or create RTCPeerConnection`)
    assert.equal(client.timeouts.size, 0, `ICE ${status} must clear the 3s ICE fetch timeout`)
    assert.equal(client.stats().iceConfigFallbacks, 0)
    assert.equal(client.stats().failureCounts['ice-config-fallback'], undefined)
    assert.equal(client.pwa.authLost, true, `ICE ${status} must set window.__DSH_PWA__.authLost to suppress further network diag`)
    assert.equal(client.pwa.connectionState?.reason, 'auth-lost')
    assert.equal(client.stateEvents.at(-1).phase, 'road-b')
    assert.equal(client.stateEvents.at(-1).reason, 'auth-lost')
    assert.ok(!client.diagEvents.some((e) => e.type === 'rtc-road-b'), `ICE ${status} must not emit rtc-road-b diag after auth-lost`)

    // Concurrent dsh-pwa:auth-lost after ICE 401/403 must not emit duplicate fallback/diag events.
    const stateCount = client.stateEvents.length
    const diagCount = client.diagEvents.length
    client.dispatchAuthLost()
    assert.equal(client.stateEvents.length, stateCount)
    assert.equal(client.diagEvents.length, diagCount)

    await client.triggerAllRecoveryEvents()
    assert.equal(client.iceCalls(), 1)
    assert.equal(client.peers.length, 0)
  }

  // 4. dsh-pwa:auth-lost arriving while /pwa/direct/ice is in-flight aborts the fetch, clears the 3s timer, and ignores late 200.
  {
    let resolveIce = null
    let iceSignal = null
    const client = await bootAuthClient({
      onIceFetch: (_calls, init) => {
        iceSignal = init?.signal || null
        return new Promise((resolve) => { resolveIce = resolve })
      },
    })
    assert.equal(client.iceCalls(), 1)
    assert.equal(client.peers.length, 0)
    assert.equal(client.timeouts.size, 1, '3s ICE fetch timer is armed while in-flight')
    assert.equal(iceSignal?.aborted, false)

    client.dispatchAuthLost()
    assert.equal(iceSignal?.aborted, true, 'auth-lost must abort in-flight /pwa/direct/ice AbortController')
    assert.equal(client.timeouts.size, 0, 'auth-lost must immediately clear the 3s ICE fetch timer')
    assert.ok(!client.diagEvents.some((e) => e.type === 'rtc-road-b'), 'in-flight ICE auth-lost must not emit rtc-road-b diag')

    resolveIce({ ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] }) })
    await client.flush()
    assert.equal(client.peers.length, 0, 'late ICE 200 after auth-lost must not create RTCPeerConnection')
    assert.equal(client.signalCalls(), 0)

    await client.triggerAllRecoveryEvents()
    assert.equal(client.iceCalls(), 1)
    assert.equal(client.peers.length, 0)
  }

  // 5. /pwa/direct/signal returning 401 or 403 stops immediately without scheduling backoff retries.
  for (const status of [401, 403]) {
    const client = await bootAuthClient({
      onSignalFetch: async () => ({ ok: false, status, json: async () => ({ ok: false }) }),
    })
    assert.equal(client.iceCalls(), 1)
    assert.equal(client.signalCalls(), 1)
    assert.equal(client.peers.length, 1)
    assert.equal(client.peers[0].closedCount, 1)
    assert.equal(client.peers[0].dc.closedCount, 1)
    assert.equal(client.stats().iceRestarts, 0, `signal ${status} must not schedule scheduleIceRestart`)
    assert.equal(client.timeouts.size, 0, `signal ${status} must not leave any retry timer armed`)
    assert.equal(client.pwa.authLost, true, `signal ${status} must set window.__DSH_PWA__.authLost`)
    assert.equal(client.pwa.connectionState?.reason, 'signal-' + status)
    assert.equal(client.stateEvents.at(-1).phase, 'road-b')
    assert.equal(client.stateEvents.at(-1).reason, 'signal-' + status)
    assert.ok(!client.diagEvents.some((e) => e.type === 'rtc-road-b'), `signal ${status} must not emit rtc-road-b diag after auth-lost`)

    await client.triggerAllRecoveryEvents()
    assert.equal(client.iceCalls(), 1)
    assert.equal(client.signalCalls(), 1)
    assert.equal(client.peers.length, 1)
  }

  // 6. dsh-pwa:auth-lost during ICE gathering or in-flight /pwa/direct/signal clears 2.2s/8s timers and aborts signal fetch.
  {
    const gatheringClient = await bootAuthClient({ iceGatheringState: 'gathering' })
    assert.equal(gatheringClient.peers.length, 1)
    assert.equal(gatheringClient.signalCalls(), 0)
    assert.equal(gatheringClient.timeouts.size, 1, '2.2s ICE gather maxTimer is armed during gathering')

    gatheringClient.dispatchAuthLost()
    await gatheringClient.flush()
    assert.equal(gatheringClient.timeouts.size, 0, 'auth-lost must clear the 2.2s ICE gather timer immediately')
    assert.equal(gatheringClient.signalCalls(), 0, 'auth-lost during gathering must not proceed to /pwa/direct/signal')
    assert.equal(gatheringClient.peers[0].closedCount, 1)
    await gatheringClient.triggerAllRecoveryEvents()
  }
  {
    let signalAbortSignal = null
    const signalClient = await bootAuthClient({
      onSignalFetch: (_calls, init) => {
        signalAbortSignal = init?.signal || null
        return new Promise(() => {})
      },
    })
    assert.equal(signalClient.signalCalls(), 1)
    assert.equal(signalClient.timeouts.size, 1, '8s signal timeout timer is armed while /pwa/direct/signal is in-flight')
    assert.equal(signalAbortSignal?.aborted, false)

    signalClient.dispatchAuthLost()
    await signalClient.flush()
    assert.equal(signalAbortSignal?.aborted, true, 'auth-lost must abort in-flight /pwa/direct/signal AbortController')
    assert.equal(signalClient.timeouts.size, 0, 'auth-lost must clear the 8s signal timeout timer immediately')
    assert.equal(signalClient.peers[0].closedCount, 1)
    assert.ok(!signalClient.diagEvents.some((e) => e.type === 'rtc-road-b'), 'in-flight signal auth-lost must not emit rtc-road-b diag')
    await signalClient.triggerAllRecoveryEvents()
  }

  // 7. Stale ICE 401 from an older handshake round must NOT kill or lock out a newer active direct connection.
  {
    let resolveFirstIce = null
    const client = await bootAuthClient({
      onIceFetch: (call) => {
        if (call === 1) {
          return new Promise((resolve) => { resolveFirstIce = resolve })
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] }) })
      },
    })
    assert.equal(client.iceCalls(), 1)
    assert.equal(client.peers.length, 0)

    // Hide and immediately show tab -> invalidates round 1 and starts round 2 which connects direct.
    client.setVisibility('hidden')
    client.setVisibility('visible')
    await client.advance(0)
    assert.equal(client.iceCalls(), 2)
    assert.equal(client.peers.length, 1)
    assert.equal(client.stats().mode, 'direct')
    assert.equal(client.intervals.size, 1)

    // Now round 1 resolves late with 401 -> must be ignored as stale.
    resolveFirstIce({ ok: false, status: 401, json: async () => ({ ok: false }) })
    await client.flush()
    assert.equal(client.stats().mode, 'direct', 'stale ICE 401 must not tear down newer direct connection')
    assert.equal(client.peers[0].closedCount, 0)
    assert.equal(client.peers[0].dc.closedCount, 0)
    assert.notEqual(client.pwa.authLost, true, 'stale ICE 401 must not lock out authLost')
    assert.equal(client.intervals.size, 1)
  }

  // 8. /pwa/direct/signal returning 401/403 headers with a stalled response body stops immediately without 8s signal-timeout retries.
  for (const status of [401, 403]) {
    let signalAbortSignal = null
    let jsonCalled = false
    const client = await bootAuthClient({
      onSignalFetch: (_calls, init) => {
        signalAbortSignal = init?.signal || null
        return Promise.resolve({
          ok: false,
          status,
          json: () => {
            jsonCalled = true
            return new Promise(() => {})
          },
        })
      },
    })
    assert.equal(client.signalCalls(), 1)
    assert.equal(jsonCalled, false, `signal ${status} must stop before awaiting stalled response body`)
    assert.equal(signalAbortSignal?.aborted, true, `signal ${status} must abort controller to cancel stalled body`)
    assert.equal(client.timeouts.size, 0, `signal ${status} with stalled body must clear 8s timeout immediately`)
    assert.equal(client.stats().iceRestarts, 0)
    assert.equal(client.stats().failureCounts['signal-timeout'], undefined, `stalled signal ${status} must not record signal-timeout`)
    assert.equal(client.pwa.connectionState?.reason, 'signal-' + status)
    assert.equal(client.pwa.authLost, true)
    assert.equal(client.peers[0].closedCount, 1)

    await client.advance(30000)
    assert.equal(client.signalCalls(), 1, `stalled signal ${status} must not schedule retries`)
    await client.triggerAllRecoveryEvents()
  }

  // 9. Overlapping hide/show handshakes cancel prior round's AbortController and timers (ICE fetch, gathering, and signal fetch).
  {
    const iceSignals = []
    const client = await bootAuthClient({
      onIceFetch: (call, init) => {
        iceSignals.push(init?.signal || null)
        if (call < 3) return new Promise(() => {})
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, iceServers: [], stunServers: ['stun:s.test:19393'] }) })
      },
    })
    assert.equal(iceSignals.length, 1)
    assert.equal(iceSignals[0]?.aborted, false)
    assert.equal(client.timeouts.size, 1)

    client.setVisibility('hidden')
    assert.equal(iceSignals[0]?.aborted, true, 'visibility hidden must abort in-flight ICE fetch')
    assert.equal(client.timeouts.size, 0, 'visibility hidden must clear in-flight 3s ICE timer')

    client.setVisibility('visible')
    await client.advance(0)
    assert.equal(iceSignals.length, 2)
    assert.equal(iceSignals[1]?.aborted, false)
    assert.equal(client.timeouts.size, 1)

    client.setVisibility('hidden')
    assert.equal(iceSignals[1]?.aborted, true, 'second hide must abort round 2 ICE fetch')
    assert.equal(client.timeouts.size, 0)

    client.setVisibility('visible')
    await client.advance(0)
    assert.equal(iceSignals.length, 3)
    assert.equal(client.stats().mode, 'direct')
  }
  {
    const signalAborts = []
    const client = await bootAuthClient({
      onSignalFetch: (_call, init) => {
        signalAborts.push(init?.signal || null)
        return new Promise(() => {})
      },
    })
    assert.equal(signalAborts.length, 1)
    assert.equal(signalAborts[0]?.aborted, false)
    assert.equal(client.timeouts.size, 1)

    client.setVisibility('hidden')
    assert.equal(signalAborts[0]?.aborted, true, 'visibility hidden must abort in-flight signal fetch')
    assert.equal(client.timeouts.size, 0, 'visibility hidden must clear in-flight 8s signal timer')

    client.setVisibility('visible')
    await client.advance(0)
    assert.equal(signalAborts.length, 2)
    assert.equal(signalAborts[1]?.aborted, false)
    assert.equal(client.timeouts.size, 1)

    client.dispatchAuthLost()
    await client.flush()
    assert.equal(signalAborts[1]?.aborted, true)
    assert.equal(client.timeouts.size, 0)
  }

  // 10. Async re-entry: auth-lost during setLocalDescription() or synchronous dsh-pwa:connection-state dispatch must not arm timers or watchdog.
  {
    let resolveSetLocal = null
    const client = await bootAuthClient({
      iceGatheringState: 'gathering',
      onSetLocalDescription: () => new Promise((resolve) => { resolveSetLocal = resolve }),
    })
    assert.equal(client.peers.length, 1)
    assert.equal(typeof resolveSetLocal, 'function')
    assert.equal(client.timeouts.size, 0)

    client.dispatchAuthLost()
    resolveSetLocal()
    await client.flush()
    assert.equal(client.timeouts.size, 0, 'late setLocalDescription resolution after auth-lost must not arm 2.2s gather timer')
    assert.equal(client.signalCalls(), 0)
  }
  {
    const client = await bootAuthClient({
      onConnectionStateEvent: (detail, controls) => {
        if (detail.phase === 'direct') controls.dispatchAuthLost()
      },
    })
    assert.equal(client.stats().mode, 'road-b')
    assert.equal(client.intervals.size, 0, 'auth-lost during channel.onopen state dispatch must not arm watchdog interval')
    assert.equal(client.timeouts.size, 0, 'auth-lost during channel.onopen state dispatch must not leave timers armed')
  }
  {
    const client = await bootAuthClient({
      onConnectionStateEvent: (detail, controls) => {
        if (detail.phase === 'connecting') controls.dispatchAuthLost()
      },
    })
    assert.equal(client.iceCalls(), 0, 'auth-lost during connectDirect state dispatch must not start ICE fetch')
    assert.equal(client.timeouts.size, 0)
  }

  // 11. Resilient WS teardown: throwing WebSocket error/close listeners must not abort pc.close()/dc.close() or pingTimer cleanup.
  {
    const client = await bootAuthClient()
    assert.equal(client.stats().mode, 'direct')
    assert.equal(client.intervals.size, 1)
    const ws = new client.window.WebSocket('wss://pwa.test/api/ws')
    let secondCloseCalled = false
    ws.onerror = () => { throw new Error('boom-onerror') }
    ws.onclose = () => { throw new Error('boom-onclose') }
    ws.addEventListener('close', () => { throw new Error('boom-listener-1') })
    ws.addEventListener('close', () => { secondCloseCalled = true })

    client.dispatchAuthLost()
    assert.equal(secondCloseCalled, true, 'subsequent WS close listener must still run when earlier listener throws')
    assert.equal(client.peers[0].closedCount, 1, 'pc.close() must still run when WS listener throws')
    assert.equal(client.peers[0].dc.closedCount, 1, 'dc.close() must still run when WS listener throws')
    assert.equal(client.intervals.size, 0, 'pingTimer must still be cleared when WS listener throws')
    assert.equal(client.stats().mode, 'road-b')
    assert.equal(client.pwa.connectionState?.reason, 'auth-lost')
  }

  // 12. fallbackToRoadB() detaches dc/pc before WS close callbacks and preserves 'auth-lost' if a WS callback synchronously triggers auth-lost during a normal dc-error fallback.
  {
    const client = await bootAuthClient()
    assert.equal(client.stats().mode, 'direct')
    const ws = new client.window.WebSocket('wss://pwa.test/api/ws')
    let wsCloseTriggeredAuthLost = false
    ws.onclose = () => {
      wsCloseTriggeredAuthLost = true
      client.dispatchAuthLost()
    }

    client.peers[0].dc.onerror()
    assert.equal(wsCloseTriggeredAuthLost, true)
    assert.equal(client.peers[0].closedCount, 1, 'pc must be detached before WS callbacks and closed exactly once')
    assert.equal(client.peers[0].dc.closedCount, 1, 'dc must be detached before WS callbacks and closed exactly once')
    assert.equal(client.stats().mode, 'road-b')
    assert.equal(client.pwa.authLost, true)
    assert.equal(client.pwa.connectionState?.reason, 'auth-lost', 'outer dc-error fallback must not overwrite auth-lost')
    assert.equal(client.stateEvents.at(-1).reason, 'auth-lost', 'last connection-state event must remain auth-lost')
    assert.equal(client.stats().iceRestarts, 0, 'no ICE restart should be scheduled after synchronous auth-lost')
    assert.equal(client.timeouts.size, 0)
    await client.triggerAllRecoveryEvents()
  }

  // 13. fallbackToRoadB() snapshots and clears pendingHttp before invoking fallback callbacks so synchronous auth-lost re-entry fires a non-idempotent POST fallback only once.
  {
    let postFallbackCalls = 0
    const client = await bootAuthClient({
      onOtherFetch: (url, init, controls) => {
        if (String(url).includes('/api/submit') && init?.method === 'POST') {
          postFallbackCalls += 1
          controls.dispatchAuthLost()
          return Promise.resolve({ ok: false, status: 401, json: async () => ({ ok: false }) })
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({}) })
      },
    })
    assert.equal(client.stats().mode, 'direct')
    // Force DC backpressure so the non-idempotent POST sits in pendingHttp with firstFrameSent === false.
    client.peers[0].dc.bufferedAmount = 1024 * 1024
    const postPromise = client.window.fetch('https://pwa.test/api/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'once' }),
    })
    await client.flush()
    assert.equal(postFallbackCalls, 0, 'POST should be queued in pendingHttp under DC backpressure before fallback')

    client.peers[0].dc.onerror()
    const res = await postPromise
    assert.equal(res.status, 401)
    assert.equal(postFallbackCalls, 1, 'non-idempotent POST fallback must fire only once on synchronous auth-lost re-entry')
    assert.equal(client.peers[0].closedCount, 1)
    assert.equal(client.peers[0].dc.closedCount, 1)
    assert.equal(client.pwa.connectionState?.reason, 'auth-lost', 'outer dc-error fallback must not overwrite auth-lost after POST fallback re-entry')
    assert.equal(client.stateEvents.at(-1).reason, 'auth-lost')
    assert.equal(client.stats().iceRestarts, 0)
    assert.equal(client.timeouts.size, 0)
    await client.triggerAllRecoveryEvents()
  }

  // 14. fallbackToRoadB() uses local authLost flag so even if window.__DSH_PWA__.authLost is already true on entry before the local dsh-pwa:auth-lost listener runs, outer dc-error cannot overwrite 'auth-lost'.
  {
    const client = await bootAuthClient()
    assert.equal(client.stats().mode, 'direct')
    const ws = new client.window.WebSocket('wss://pwa.test/api/ws')
    let wsCloseTriggeredAuthLost = false
    ws.onclose = () => {
      wsCloseTriggeredAuthLost = true
      client.dispatchAuthLost()
    }

    // Simulate window.__DSH_PWA__.authLost being set to true before direct-client.js's local dsh-pwa:auth-lost listener runs.
    client.pwa.authLost = true
    client.peers[0].dc.onerror()
    assert.equal(wsCloseTriggeredAuthLost, true)
    assert.equal(client.peers[0].closedCount, 1)
    assert.equal(client.peers[0].dc.closedCount, 1)
    assert.equal(client.stats().mode, 'road-b')
    assert.equal(client.pwa.connectionState?.reason, 'auth-lost', 'outer dc-error must not overwrite auth-lost when pwa.authLost was already true on entry')
    assert.equal(client.stateEvents.at(-1).reason, 'auth-lost', 'last connection-state event must remain auth-lost')
    assert.equal(client.stats().iceRestarts, 0)
    assert.equal(client.timeouts.size, 0)
    await client.triggerAllRecoveryEvents()
  }

  // 15. fallbackToRoadB() rejects entry when entry.fallback() throws synchronously while isolating subsequent pendingHttp entries.
  {
    let fallbackAttempt = 0
    const client = await bootAuthClient({
      onOtherFetch: (url) => {
        if (String(url).includes('/api/fail-sync')) {
          fallbackAttempt += 1
          throw new Error('sync-native-fetch-boom')
        }
        if (String(url).includes('/api/succeed-second')) {
          fallbackAttempt += 1
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) })
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({}) })
      },
    })
    assert.equal(client.stats().mode, 'direct')
    // Force DC backpressure so both requests sit in pendingHttp with firstFrameSent === false.
    client.peers[0].dc.bufferedAmount = 1024 * 1024
    const firstPromise = client.window.fetch('https://pwa.test/api/fail-sync', { method: 'GET' })
    const secondPromise = client.window.fetch('https://pwa.test/api/succeed-second', { method: 'GET' })
    await client.flush()
    assert.equal(fallbackAttempt, 0)

    client.peers[0].dc.onerror()
    await assert.rejects(firstPromise, /sync-native-fetch-boom/, 'first request must reject instead of hanging when NativeFetch throws synchronously')
    const secondRes = await secondPromise
    assert.equal(secondRes.status, 200, 'second request must still succeed when earlier entry.fallback() throws synchronously')
    assert.equal(fallbackAttempt, 2)
    assert.equal(client.peers[0].closedCount, 1)
    assert.equal(client.peers[0].dc.closedCount, 1)
  }

  // 16. External retryable HTTP 502 from /pwa/direct/signal carrying { reason: 'auth-lost' } must not spoof 'auth-lost' or skip failureCounts.
  {
    const client = await bootAuthClient({
      onSignalFetch: () => ({
        ok: false,
        status: 502,
        json: async () => ({ ok: false, reason: 'auth-lost' }),
      }),
    })
    assert.equal(client.stats().mode, 'road-b')
    assert.equal(client.pwa.authLost, undefined, 'retryable 502 with external reason auth-lost must not set authLost')
    assert.equal(client.pwa.connectionState?.reason, 'other', 'external signal reason auth-lost must fold to other')
    assert.equal(client.stateEvents.at(-1).reason, 'other', 'connection-state event must not emit spoofed auth-lost')
    assert.equal(client.stats().lastFailureReason, 'other', '502 carrying reason auth-lost must record failure reason other')
    assert.equal(client.stats().failureCounts.other, 1, '502 carrying reason auth-lost must increment failureCounts')
    assert.ok(client.diagEvents.some((d) => d.type === 'rtc-road-b' && d.detail === 'other'), 'diag event should fold spoofed auth-lost to other')
    assert.equal(client.stats().iceRestarts, 1, 'retryable 502 must still schedule ICE restart')
    assert.ok(client.timeouts.size > 0, 'retryable 502 must keep retry timer armed')
  }
})

test('inject.js clears and guards in-memory sessionListPrefetch on SW auth-lost and ICE 401', async () => {
  const INJECT_JS = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const flushMicrotasks = async () => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
  }
  const makeSessionListBody = (rpcId) => JSON.stringify({
    type: 'client-request',
    rpcId,
    method: 'session/list',
    payload: { args: { _request: {} } },
  })
  const makeCatalogRes = () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => ({
      type: 'server-response',
      rpcId: 'dsh-boot-prefetch-session-list',
      result: { ok: true, sessions: [{ id: 'stale-sess-1' }] },
    }),
  })
  const make401Res = () => new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  })

  const bootInjectPrefetch = ({ deferPrefetch = false } = {}) => {
    let resolvePrefetch = null
    let fetchCalls = 0
    const swMsgListeners = []
    const fakeDoc = {
      documentElement: { getAttribute: () => 'phone' },
      head: { appendChild() {} },
      body: { appendChild() {}, querySelector: () => null },
      visibilityState: 'visible',
      readyState: 'complete',
      addEventListener() {},
      removeEventListener() {},
      getElementById: () => null,
      createElement: () => ({ style: {}, setAttribute() {}, addEventListener() {}, appendChild() {} }),
    }
    const fakeWin = {
      location: { origin: 'https://demo.zr.local', pathname: '/', search: '', hash: '', href: 'https://demo.zr.local/', replace() {} },
      navigator: {
        userAgent: 'TestAgent',
        standalone: false,
        serviceWorker: {
          addEventListener: (ev, fn) => { if (ev === 'message') swMsgListeners.push(fn) },
          register: () => Promise.resolve({ active: null, installing: null, waiting: null, addEventListener() {}, update() { return Promise.resolve() } }),
          ready: new Promise(() => {}),
        },
      },
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      localStorage: { getItem() { return null }, setItem() {}, removeItem() {} },
      sessionStorage: { getItem() { return null }, setItem() {}, removeItem() {} },
      __DSH_PWA_BOOT__: { build: 'test', hosted: true },
      Response,
      fetch: (url) => {
        if (String(url) !== '/api/session/list') {
          return Promise.resolve({ ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({}) })
        }
        fetchCalls += 1
        if (fetchCalls === 1) {
          if (deferPrefetch) return new Promise((resolve) => { resolvePrefetch = resolve })
          return Promise.resolve(makeCatalogRes())
        }
        return Promise.resolve(make401Res())
      },
    }
    const ctx = vm.createContext({
      window: fakeWin,
      document: fakeDoc,
      location: fakeWin.location,
      navigator: fakeWin.navigator,
      localStorage: fakeWin.localStorage,
      sessionStorage: fakeWin.sessionStorage,
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
      URL,
      Response,
      Headers,
      MutationObserver: class { observe() {} disconnect() {} },
      fetch: fakeWin.fetch,
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      requestAnimationFrame: () => 1,
    })
    vm.runInContext(INJECT_JS, ctx)
    return {
      win: fakeWin,
      fetchCalls: () => fetchCalls,
      resolvePrefetch: () => resolvePrefetch && resolvePrefetch(makeCatalogRes()),
      triggerSwAuthLost: () => {
        for (const fn of swMsgListeners) fn({ data: { type: 'dsh-pwa-auth-lost' } })
      },
      triggerIce401AuthLost: () => {
        fakeWin.__DSH_PWA__.authLost = true
      },
    }
  }

  // 1. Completed prefetch cleared on SW dsh-pwa-auth-lost -> subsequent session/list hits origFetch (401), not stale 200.
  {
    const env = bootInjectPrefetch({ deferPrefetch: false })
    await flushMicrotasks()
    assert.equal(env.fetchCalls(), 1)
    env.triggerSwAuthLost()
    const res = await env.win.fetch('/api/session/list', { method: 'POST', body: makeSessionListBody('rpc-after-sw') })
    assert.equal(env.fetchCalls(), 2, 'post-SW-auth-lost session/list must bypass cleared prefetch')
    assert.equal(res.status, 401, 'post-SW-auth-lost session/list must not return stale 200 catalog')
  }

  // 2. Completed prefetch guarded when ICE 401 sets window.__DSH_PWA__.authLost = true -> subsequent session/list hits origFetch (401).
  {
    const env = bootInjectPrefetch({ deferPrefetch: false })
    await flushMicrotasks()
    assert.equal(env.fetchCalls(), 1)
    env.triggerIce401AuthLost()
    const res = await env.win.fetch('/api/session/list', { method: 'POST', body: makeSessionListBody('rpc-after-ice-401') })
    assert.equal(env.fetchCalls(), 2, 'post-ICE-401 session/list must bypass in-memory prefetch')
    assert.equal(res.status, 401, 'post-ICE-401 session/list must not return stale 200 catalog')
  }

  // 3. In-flight prefetch consumed before SW auth-lost resolves after auth-lost -> must fall through to origFetch (401), not stale 200.
  {
    const env = bootInjectPrefetch({ deferPrefetch: true })
    assert.equal(env.fetchCalls(), 1)
    const pendingRes = env.win.fetch('/api/session/list', { method: 'POST', body: makeSessionListBody('rpc-inflight-sw') })
    env.triggerSwAuthLost()
    env.resolvePrefetch()
    const res = await pendingRes
    assert.equal(env.fetchCalls(), 2, 'in-flight prefetch resolving after SW auth-lost must fall through to origFetch')
    assert.equal(res.status, 401, 'in-flight prefetch resolving after SW auth-lost must not synthesize 200 catalog')
  }

  // 4. In-flight prefetch consumed before ICE 401 resolves after window.__DSH_PWA__.authLost = true -> must fall through to origFetch (401).
  {
    const env = bootInjectPrefetch({ deferPrefetch: true })
    assert.equal(env.fetchCalls(), 1)
    const pendingRes = env.win.fetch('/api/session/list', { method: 'POST', body: makeSessionListBody('rpc-inflight-ice-401') })
    env.triggerIce401AuthLost()
    env.resolvePrefetch()
    const res = await pendingRes
    assert.equal(env.fetchCalls(), 2, 'in-flight prefetch resolving after ICE 401 must fall through to origFetch')
    assert.equal(res.status, 401, 'in-flight prefetch resolving after ICE 401 must not synthesize 200 catalog')
  }
})

test('HostedDirectBridge: mock DataChannel without sendMessageBinary rejects binary negotiation and falls back to Base64+JSON', async () => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const payloadText = 'B'.repeat(40 * 1024)
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end(payloadText)
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  class TextOnlyDc {
    constructor() {
      this.sent = []
      this._open = true
      this._onMessage = null
    }
    getLabel() { return 'dsh-direct' }
    isOpen() { return this._open }
    onOpen(cb) { this._onOpen = cb }
    onClosed(cb) { this._onClosed = cb }
    onError(cb) { this._onError = cb }
    onMessage(cb) { this._onMessage = cb }
    sendMessage(msg) { this.sent.push(msg); return true }
    close() { this._open = false }
    emitMessage(msg) { this._onMessage?.(typeof msg === 'string' ? msg : JSON.stringify(msg)) }
  }

  let serverDc = null
  const mockNdc = {
    PeerConnection: class {
      onLocalDescription(cb) { this._onDesc = cb }
      onLocalCandidate() {}
      onGatheringStateChange(cb) { this._onGather = cb }
      onStateChange() {}
      onDataChannel(cb) { this._onDc = cb }
      setRemoteDescription() {
        queueMicrotask(() => {
          this._onDesc?.('v=0', 'answer')
          this._onGather?.('complete')
          serverDc = new TextOnlyDc()
          this._onDc?.(serverDc)
        })
      }
      addRemoteCandidate() {}
      close() {}
    },
  }

  const bridge = new HostedDirectBridge({ getTargetPort: () => upstreamPort, ndcModule: mockNdc })
  try {
    const sig = await bridge.handleSignal({ deviceId: 'dev-nobin', offerSdp: 'v=0', candidates: [] })
    assert.equal(sig.ok, true)
    await waitFor(() => serverDc !== null, { timeoutMs: 2000, intervalMs: 5, label: 'serverDc attached' })

    // Server without sendMessageBinary must not proactively send hello.
    assert.equal(serverDc.sent.length, 0)

    // Client requests binary via hello -> server responds helloAck with binary: false.
    serverDc.emitMessage({ t: 'hello', v: 2, binary: true })
    await waitFor(() => serverDc.sent.length >= 1, { timeoutMs: 2000, intervalMs: 5, label: 'helloAck sent' })
    const ack = JSON.parse(serverDc.sent[0])
    assert.equal(ack.t, 'helloAck')
    assert.equal(ack.binary, false)

    // Subsequent HTTP response uses Base64+JSON text frames only.
    serverDc.emitMessage({ t: 'req', id: 'h-fallback', method: 'GET', path: '/data' })
    await waitFor(
      () => serverDc.sent.some((raw) => typeof raw === 'string' && JSON.parse(raw).t === 'resEnd'),
      { timeoutMs: 3000, intervalMs: 10, label: 'resEnd received' },
    )
    assert.ok(serverDc.sent.every((raw) => typeof raw === 'string'), 'all outbound frames must be JSON strings')
    const chunks = serverDc.sent
      .map((raw) => JSON.parse(raw))
      .filter((m) => m.t === 'resChunk' && m.id === 'h-fallback')
      .map((m) => Buffer.from(m.dataB64, 'base64'))
    assert.equal(Buffer.concat(chunks).toString('utf8'), payloadText)
  } finally {
    bridge.close()
    upstream.close()
  }
})

test('direct-client.js: binary negotiation enforces v===2, ignores unsolicited helloAck, requires ack send success, and gates incoming binary frames', async () => {
  const {
    BIN_FRAME_WS_FRAME,
    encodeBinaryDataFrame,
  } = await import(DIRECT_URL)
  const harness = createDirectClientHarness()
  await harness.boot()
  const { fakeWindow, state } = harness
  assert.equal(state.dcs.length, 1)
  const dc = state.dcs[0]
  assert.equal(dc.readyState, 'open')

  // Open a direct WebSocket so we can observe both RX binary gating and TX framing mode.
  const ws = new fakeWindow.WebSocket('wss://pwa.test/ws/m1')
  const wsMessages = []
  ws.addEventListener('message', (ev) => wsMessages.push(ev.data))
  const openMsg = JSON.parse(dc.sent.find((m) => typeof m === 'string' && JSON.parse(m).t === 'wsOpen'))
  const wsId = openMsg.id
  dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: wsId }) })
  assert.equal(ws.readyState, 1)

  const sendIncomingBinWs = (text) => {
    const frame = encodeBinaryDataFrame(BIN_FRAME_WS_FRAME, 0, wsId, Buffer.from(text, 'utf8'))
    const ab = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength)
    dc.onmessage({ data: ab })
  }

  // 1. Before negotiation completes, incoming binary frames must not reach business streams.
  sendIncomingBinWs('unnegotiated-rx')
  assert.deepEqual(wsMessages, [], 'binary frame before negotiation must be dropped')

  // 2. Unsolicited helloAck must be ignored (neither enables RX nor switches TX to binary).
  dc.onmessage({ data: JSON.stringify({ t: 'helloAck', v: 2, binary: true }) })
  sendIncomingBinWs('after-unsolicited-ack')
  assert.deepEqual(wsMessages, [], 'unsolicited helloAck must not enable binary RX')
  dc.sent.length = 0
  ws.send('still-json-1')
  assert.equal(typeof dc.sent[0], 'string', 'unsolicited helloAck must not enable binary TX')

  // 3. hello with wrong version (v=1) must reply binary: false and keep binary disabled.
  dc.sent.length = 0
  dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 1, binary: true }) })
  assert.equal(dc.sent.length, 1)
  assert.deepEqual(JSON.parse(dc.sent[0]), { t: 'helloAck', v: 2, binary: false })
  sendIncomingBinWs('after-v1-hello')
  assert.deepEqual(wsMessages, [], 'v=1 hello must not enable binary RX')
  dc.sent.length = 0
  ws.send('still-json-2')
  assert.equal(typeof dc.sent[0], 'string', 'v=1 hello must not enable binary TX')

  // 4. If sending helloAck throws, dcBinaryEnabled must stay false.
  const origSend = dc.send.bind(dc)
  let throwOnce = true
  dc.send = (raw) => {
    if (throwOnce) {
      throwOnce = false
      throw new Error('simulated-ack-send-failure')
    }
    return origSend(raw)
  }
  dc.sent.length = 0
  dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: true }) })
  assert.equal(dc.sent.length, 0, 'failed helloAck send must not record sent frame')
  sendIncomingBinWs('after-ack-throw')
  assert.deepEqual(wsMessages, [], 'failed helloAck send must not enable binary RX')
  ws.send('still-json-3')
  assert.equal(typeof dc.sent[0], 'string', 'failed helloAck send must not enable binary TX')

  // 5. Valid hello(v=2, binary=true) with successful ACK send enables bidirectional binary.
  dc.sent.length = 0
  dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: true }) })
  assert.equal(dc.sent.length, 1)
  assert.deepEqual(JSON.parse(dc.sent[0]), { t: 'helloAck', v: 2, binary: true })
  sendIncomingBinWs('negotiated-rx')
  assert.deepEqual(wsMessages, ['negotiated-rx'])
  dc.sent.length = 0
  ws.send('now-binary-tx')
  assert.ok(dc.sent[0] instanceof Uint8Array, 'negotiated channel must emit binary wsFrame')

  // 6. Subsequent negative hello(v=2, binary=false) disables binary RX/TX again.
  dc.sent.length = 0
  dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false }) })
  assert.deepEqual(JSON.parse(dc.sent[0]), { t: 'helloAck', v: 2, binary: false })
  sendIncomingBinWs('after-negative-hello')
  assert.deepEqual(wsMessages, ['negotiated-rx'], 'negative hello must re-gate binary RX')
  dc.sent.length = 0
  ws.send('back-to-json')
  assert.equal(typeof dc.sent[0], 'string', 'negative hello must revert TX to JSON')
})

test('HostedDirectBridge: binary negotiation validates protocol version, ignores unsolicited helloAck, and drops unnegotiated binary frames', async () => {
  const crypto = require('node:crypto')
  const {
    HostedDirectBridge,
    BIN_FRAME_REQ_CHUNK,
    BIN_FRAME_WS_FRAME,
    encodeBinaryDataFrame,
  } = await import(DIRECT_URL)
  const { encodeRfc6455Frame, readNextRfc6455Frame } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'rfc6455-frame-parser.js')).href)
  const { ChunkedByteQueue } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'chunked-byte-queue.js')).href)

  const receivedBodies = []
  const receivedWsTexts = []
  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      receivedBodies.push(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok-' + 'Z'.repeat(20 * 1024))
    })
  })
  upstream.on('upgrade', (req, sock) => {
    const key = req.headers['sec-websocket-key']
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const q = new ChunkedByteQueue()
    sock.on('data', (chunk) => {
      q.push(chunk)
      for (;;) {
        const parsed = readNextRfc6455Frame(q, { maxPayloadBytes: 1024 * 1024 })
        if (parsed.status !== 'frame') break
        if (parsed.frame.opcode === 0x1) {
          receivedWsTexts.push(parsed.frame.payload.toString('utf8'))
          sock.write(encodeRfc6455Frame(0x1, Buffer.from(`echo:${parsed.frame.payload.toString('utf8')}`), false))
        }
      }
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  class BinaryCapableDc {
    constructor(openInitially = true) {
      this.sentText = []
      this.sentBin = []
      this._open = openInitially
      this._onMessage = null
      this._onOpen = null
    }
    getLabel() { return 'dsh-direct' }
    isOpen() { return this._open }
    onOpen(cb) { this._onOpen = cb }
    onClosed(cb) { this._onClosed = cb }
    onError(cb) { this._onError = cb }
    onMessage(cb) { this._onMessage = cb }
    sendMessage(msg) { this.sentText.push(msg); return true }
    sendMessageBinary(buf) { this.sentBin.push(Buffer.from(buf)); return true }
    close() { this._open = false }
    emitMessage(msg) { this._onMessage?.(typeof msg === 'string' || Buffer.isBuffer(msg) ? msg : JSON.stringify(msg)) }
  }

  let serverDc = null
  let serverPc = null
  const mockNdc = {
    PeerConnection: class {
      constructor() { serverPc = this }
      onLocalDescription(cb) { this._onDesc = cb }
      onLocalCandidate() {}
      onGatheringStateChange(cb) { this._onGather = cb }
      onStateChange() {}
      onDataChannel(cb) { this._onDc = cb }
      emitDataChannel(dc) { this._onDc?.(dc) }
      setRemoteDescription() {
        queueMicrotask(() => {
          this._onDesc?.('v=0', 'answer')
          this._onGather?.('complete')
          serverDc = new BinaryCapableDc(true)
          this._onDc?.(serverDc)
        })
      }
      addRemoteCandidate() {}
      close() {}
    },
  }

  const bridge = new HostedDirectBridge({ getTargetPort: () => upstreamPort, ndcModule: mockNdc })
  try {
    const sig = await bridge.handleSignal({ deviceId: 'dev-m1-srv', offerSdp: 'v=0', candidates: [] })
    assert.equal(sig.ok, true)
    await waitFor(() => serverDc !== null && serverDc.sentText.length >= 1, { timeoutMs: 2000, intervalMs: 5, label: 'server hello sent' })
    assert.deepEqual(JSON.parse(serverDc.sentText[0]), { t: 'hello', v: 2, binary: true, reqCancel: true })

    // 1. Before helloAck, binary reqChunk and wsFrame must be dropped.
    serverDc.emitMessage({ t: 'reqStart', id: 'r-pre', method: 'POST', path: '/upload' })
    serverDc.emitMessage(encodeBinaryDataFrame(BIN_FRAME_REQ_CHUNK, 0, 'r-pre', Buffer.from('SHOULD-DROP')))
    serverDc.emitMessage({ t: 'reqEnd', id: 'r-pre' })
    await waitFor(
      () => serverDc.sentText.some((s) => JSON.parse(s).t === 'resEnd' && JSON.parse(s).id === 'r-pre'),
      { timeoutMs: 2000, intervalMs: 5, label: 'r-pre resEnd' },
    )
    assert.equal(receivedBodies[0], '', 'unnegotiated binary reqChunk must not be written to upstream HTTP')
    assert.equal(serverDc.sentBin.length, 0, 'server must not send binary resChunk before negotiation')

    serverDc.emitMessage({ t: 'wsOpen', id: 'w-pre', path: '/ws' })
    await waitFor(
      () => serverDc.sentText.some((s) => JSON.parse(s).t === 'wsOpenAck' && JSON.parse(s).id === 'w-pre'),
      { timeoutMs: 2000, intervalMs: 5, label: 'w-pre wsOpenAck' },
    )
    serverDc.emitMessage(encodeBinaryDataFrame(BIN_FRAME_WS_FRAME, 0, 'w-pre', Buffer.from('DROP-WS')))

    // 2. Missing v or wrong v in helloAck must NOT enable binary.
    serverDc.emitMessage({ t: 'helloAck', binary: true })
    serverDc.emitMessage({ t: 'helloAck', v: 1, binary: true })
    serverDc.emitMessage(encodeBinaryDataFrame(BIN_FRAME_WS_FRAME, 0, 'w-pre', Buffer.from('DROP-WS-V1')))
    serverDc.emitMessage({ t: 'req', id: 'r-badv', method: 'GET', path: '/get' })
    await waitFor(
      () => serverDc.sentText.some((s) => JSON.parse(s).t === 'resEnd' && JSON.parse(s).id === 'r-badv'),
      { timeoutMs: 2000, intervalMs: 5, label: 'r-badv resEnd' },
    )
    assert.equal(serverDc.sentBin.length, 0, 'missing/wrong v helloAck must not enable binary TX')
    assert.deepEqual(receivedWsTexts, [], 'missing/wrong v helloAck must not enable binary RX')

    // 3. Negative helloAck(binary: false) keeps binary disabled.
    serverDc.emitMessage({ t: 'helloAck', v: 2, binary: false })
    serverDc.emitMessage(encodeBinaryDataFrame(BIN_FRAME_WS_FRAME, 0, 'w-pre', Buffer.from('DROP-WS-NEG')))
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(receivedWsTexts, [], 'negative helloAck must keep binary RX disabled')

    // 4. Valid helloAck(v=2, binary=true) enables both binary TX and RX.
    serverDc.emitMessage({ t: 'helloAck', v: 2, binary: true })
    serverDc.emitMessage(encodeBinaryDataFrame(BIN_FRAME_WS_FRAME, 0, 'w-pre', Buffer.from('ALLOW-WS')))
    await waitFor(() => receivedWsTexts.length === 1, { timeoutMs: 2000, intervalMs: 5, label: 'ws binary received' })
    assert.deepEqual(receivedWsTexts, ['ALLOW-WS'])
    await waitFor(() => serverDc.sentBin.length >= 1, { timeoutMs: 2000, intervalMs: 5, label: 'server binary ws echo' })

    // 5. Unsolicited helloAck on a channel where server never sent hello must be ignored.
    const unopenDc = new BinaryCapableDc(false)
    serverPc.emitDataChannel(unopenDc)
    assert.equal(unopenDc.sentText.length, 0, 'unopened DC must not send hello yet')
    // Flip DC open without firing onOpen so server has not sent hello, then inject unsolicited helloAck.
    unopenDc._open = true
    unopenDc.emitMessage({ t: 'helloAck', v: 2, binary: true })
    unopenDc.emitMessage({ t: 'req', id: 'r-unsolicited', method: 'GET', path: '/get' })
    await waitFor(
      () => unopenDc.sentText.some((s) => JSON.parse(s).t === 'resEnd' && JSON.parse(s).id === 'r-unsolicited'),
      { timeoutMs: 2000, intervalMs: 5, label: 'r-unsolicited resEnd' },
    )
    assert.equal(unopenDc.sentBin.length, 0, 'unsolicited helloAck must not enable server binary TX')
  } finally {
    bridge.close()
    upstream.close()
  }
})

test('HostedDirectBridge: wsFrameChunk enforces MAX_WS_INBOUND_CHUNKS cap, rejects empty multi-chunk frames, and preserves zero-length single WS frames', async () => {
  const crypto = require('node:crypto')
  const {
    HostedDirectBridge,
    MAX_WS_INBOUND_CHUNKS,
    BIN_FRAME_WS_FRAME,
    BIN_FRAME_WS_FRAME_CHUNK,
    encodeBinaryDataFrame,
  } = await import(DIRECT_URL)
  const { readNextRfc6455Frame } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'rfc6455-frame-parser.js')).href)
  const { ChunkedByteQueue } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'chunked-byte-queue.js')).href)

  const receivedFrames = []
  const upstream = http.createServer()
  upstream.on('upgrade', (req, sock) => {
    const key = req.headers['sec-websocket-key']
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const q = new ChunkedByteQueue()
    sock.on('data', (chunk) => {
      q.push(chunk)
      for (;;) {
        const parsed = readNextRfc6455Frame(q, { maxPayloadBytes: 1024 * 1024 })
        if (parsed.status !== 'frame') break
        if (parsed.frame.opcode === 0x1 || parsed.frame.opcode === 0x2) {
          receivedFrames.push({ opcode: parsed.frame.opcode, len: parsed.frame.payload.length })
        }
      }
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  class MockBinDc {
    constructor() { this.sentText = []; this.sentBin = []; this._open = true }
    getLabel() { return 'dsh-direct' }
    isOpen() { return this._open }
    onOpen(cb) { this._onOpen = cb }
    onClosed(cb) { this._onClosed = cb }
    onError(cb) { this._onError = cb }
    onMessage(cb) { this._onMessage = cb }
    sendMessage(msg) { this.sentText.push(msg); return true }
    sendMessageBinary(buf) { this.sentBin.push(Buffer.from(buf)); return true }
    close() { this._open = false }
    emitMessage(msg) { this._onMessage?.(typeof msg === 'string' || Buffer.isBuffer(msg) ? msg : JSON.stringify(msg)) }
  }

  let serverDc = null
  const mockNdc = {
    PeerConnection: class {
      onLocalDescription(cb) { this._onDesc = cb }
      onLocalCandidate() {}
      onGatheringStateChange(cb) { this._onGather = cb }
      onStateChange() {}
      onDataChannel(cb) { this._onDc = cb }
      setRemoteDescription() {
        queueMicrotask(() => {
          this._onDesc?.('v=0', 'answer')
          this._onGather?.('complete')
          serverDc = new MockBinDc()
          this._onDc?.(serverDc)
        })
      }
      addRemoteCandidate() {}
      close() {}
    },
  }

  const bridge = new HostedDirectBridge({ getTargetPort: () => upstreamPort, ndcModule: mockNdc })
  try {
    const sig = await bridge.handleSignal({ deviceId: 'dev-m2', offerSdp: 'v=0', candidates: [] })
    assert.equal(sig.ok, true)
    await waitFor(() => serverDc !== null && serverDc.sentText.length >= 1, { timeoutMs: 2000, intervalMs: 5, label: 'hello sent' })
    serverDc.emitMessage({ t: 'helloAck', v: 2, binary: true })

    // 1. Valid zero-length single WS frames (both binary wsFrame and JSON wsFrame) are preserved.
    serverDc.emitMessage({ t: 'wsOpen', id: 'w-zero', path: '/ws' })
    await waitFor(
      () => serverDc.sentText.some((s) => JSON.parse(s).t === 'wsOpenAck' && JSON.parse(s).id === 'w-zero'),
      { timeoutMs: 2000, intervalMs: 5, label: 'w-zero ack' },
    )
    serverDc.emitMessage(encodeBinaryDataFrame(BIN_FRAME_WS_FRAME, 0, 'w-zero', Buffer.alloc(0)))
    serverDc.emitMessage({ t: 'wsFrame', id: 'w-zero', binary: true, dataB64: '' })
    await waitFor(() => receivedFrames.length === 2, { timeoutMs: 2000, intervalMs: 5, label: '2 zero-len frames' })
    assert.deepEqual(receivedFrames, [
      { opcode: 0x1, len: 0 },
      { opcode: 0x2, len: 0 },
    ])
    assert.equal(
      serverDc.sentText.some((s) => JSON.parse(s).t === 'wsClose' && JSON.parse(s).id === 'w-zero'),
      false,
      'zero-length single WS frames must not close socket',
    )

    // 2. Huge total (4294967295) + empty chunk rejected immediately with 1009.
    serverDc.emitMessage({ t: 'wsOpen', id: 'w-huge', path: '/ws' })
    await waitFor(
      () => serverDc.sentText.some((s) => JSON.parse(s).t === 'wsOpenAck' && JSON.parse(s).id === 'w-huge'),
      { timeoutMs: 2000, intervalMs: 5, label: 'w-huge ack' },
    )
    assert.ok(MAX_WS_INBOUND_CHUNKS >= 2048 && MAX_WS_INBOUND_CHUNKS <= 8192)
    serverDc.emitMessage(encodeBinaryDataFrame(BIN_FRAME_WS_FRAME_CHUNK, 0, 'w-huge', Buffer.alloc(0), 0, 4294967295))
    await waitFor(
      () => serverDc.sentText.some((s) => {
        const m = JSON.parse(s)
        return m.t === 'wsClose' && m.id === 'w-huge' && m.code === 1009
      }),
      { timeoutMs: 2000, intervalMs: 5, label: 'w-huge 1009 close' },
    )

    // 3. Multi-chunk empty chunk within total cap (e.g. total=10, empty payload) also rejected with 1009.
    serverDc.emitMessage({ t: 'wsOpen', id: 'w-empty-multi', path: '/ws' })
    await waitFor(
      () => serverDc.sentText.some((s) => JSON.parse(s).t === 'wsOpenAck' && JSON.parse(s).id === 'w-empty-multi'),
      { timeoutMs: 2000, intervalMs: 5, label: 'w-empty-multi ack' },
    )
    serverDc.emitMessage({ t: 'wsFrameChunk', id: 'w-empty-multi', seq: 0, total: 10, binary: false, dataB64: '' })
    await waitFor(
      () => serverDc.sentText.some((s) => {
        const m = JSON.parse(s)
        return m.t === 'wsClose' && m.id === 'w-empty-multi' && m.code === 1009
      }),
      { timeoutMs: 2000, intervalMs: 5, label: 'w-empty-multi 1009 close' },
    )
  } finally {
    bridge.close()
    upstream.close()
  }
})

test('HostedDirectBridge: replacing DataChannel cleans up in-flight HTTP/WS streams and wsInChunks and isolates reused stream IDs', async () => {
  const crypto = require('node:crypto')
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const { encodeRfc6455Frame, readNextRfc6455Frame } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'rfc6455-frame-parser.js')).href)
  const { ChunkedByteQueue } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'chunked-byte-queue.js')).href)

  const httpBodies = []
  const wsMessages = []
  let releaseDelayedUpgrade = null
  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      httpBodies.push(body)
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end(`got:${body}`)
    })
  })
  upstream.on('upgrade', (req, sock) => {
    const completeUpgrade = () => {
      if (sock.destroyed) return
      const key = req.headers['sec-websocket-key']
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      const q = new ChunkedByteQueue()
      sock.on('data', (chunk) => {
        q.push(chunk)
        for (;;) {
          const parsed = readNextRfc6455Frame(q, { maxPayloadBytes: 1024 * 1024 })
          if (parsed.status !== 'frame') break
          if (parsed.frame.opcode === 0x1) {
            const text = parsed.frame.payload.toString('utf8')
            wsMessages.push(text)
            sock.write(encodeRfc6455Frame(0x1, Buffer.from(`echo:${text}`), false))
          }
        }
      })
    }
    if (req.url === '/ws-slow') {
      releaseDelayedUpgrade = completeUpgrade
      return
    }
    completeUpgrade()
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  class MockDc {
    constructor() { this.sent = []; this._open = true }
    getLabel() { return 'dsh-direct' }
    isOpen() { return this._open }
    onOpen(cb) { this._onOpen = cb }
    onClosed(cb) { this._onClosed = cb }
    onError(cb) { this._onError = cb }
    onMessage(cb) { this._onMessage = cb }
    sendMessage(msg) { this.sent.push(msg); return true }
    close() { this._open = false }
    emitMessage(msg) { this._onMessage?.(typeof msg === 'string' ? msg : JSON.stringify(msg)) }
  }

  let pcRef = null
  const mockNdc = {
    PeerConnection: class {
      constructor() { pcRef = this }
      onLocalDescription(cb) { this._onDesc = cb }
      onLocalCandidate() {}
      onGatheringStateChange(cb) { this._onGather = cb }
      onStateChange() {}
      onDataChannel(cb) { this._onDc = cb }
      emitDataChannel(dc) { this._onDc?.(dc) }
      setRemoteDescription() {
        queueMicrotask(() => {
          this._onDesc?.('v=0', 'answer')
          this._onGather?.('complete')
        })
      }
      addRemoteCandidate() {}
      close() {}
    },
  }

  const bridge = new HostedDirectBridge({ getTargetPort: () => upstreamPort, ndcModule: mockNdc })
  try {
    const sig = await bridge.handleSignal({ deviceId: 'dev-m3', offerSdp: 'v=0', candidates: [] })
    assert.equal(sig.ok, true)

    const dc1 = new MockDc()
    pcRef.emitDataChannel(dc1)

    // In-flight HTTP upload on dc1 with id='r1' (writes 'A', never ends).
    dc1.emitMessage({ t: 'reqStart', id: 'r1', method: 'POST', path: '/upload' })
    dc1.emitMessage({ t: 'reqChunk', id: 'r1', dataB64: Buffer.from('A').toString('base64') })

    // In-flight WS with partial wsInChunks on dc1 with id='w1'.
    dc1.emitMessage({ t: 'wsOpen', id: 'w1', path: '/ws' })
    await waitFor(
      () => dc1.sent.some((s) => JSON.parse(s).t === 'wsOpenAck' && JSON.parse(s).id === 'w1'),
      { timeoutMs: 2000, intervalMs: 5, label: 'dc1 w1 ack' },
    )
    dc1.emitMessage({ t: 'wsFrameChunk', id: 'w1', seq: 0, total: 2, binary: false, dataB64: Buffer.from('OLD-').toString('base64') })

    // In-flight pending WS upgrade on dc1 with id='w-pending'.
    dc1.emitMessage({ t: 'wsOpen', id: 'w-pending', path: '/ws-slow' })
    await waitFor(() => typeof releaseDelayedUpgrade === 'function', { timeoutMs: 2000, intervalMs: 5, label: 'slow upgrade arrived' })

    // Replace dc1 with dc2 on the SAME PeerConnection.
    const dc2 = new MockDc()
    pcRef.emitDataChannel(dc2)

    // Reuse id='r1' on dc2 -> must send 'B' only, never 'AB'.
    dc2.emitMessage({ t: 'reqStart', id: 'r1', method: 'POST', path: '/upload' })
    dc2.emitMessage({ t: 'reqChunk', id: 'r1', dataB64: Buffer.from('B').toString('base64') })
    dc2.emitMessage({ t: 'reqEnd', id: 'r1' })
    await waitFor(
      () => dc2.sent.some((s) => JSON.parse(s).t === 'resEnd' && JSON.parse(s).id === 'r1'),
      { timeoutMs: 2000, intervalMs: 5, label: 'dc2 r1 resEnd' },
    )
    const r1Body = dc2.sent
      .map((s) => JSON.parse(s))
      .filter((m) => m.t === 'resChunk' && m.id === 'r1')
      .map((m) => Buffer.from(m.dataB64, 'base64').toString('utf8'))
      .join('')
    assert.equal(r1Body, 'got:B', 'dc2 HTTP upload must not splice stale dc1 chunk A')
    assert.ok(!httpBodies.includes('AB'), 'upstream must never receive spliced AB body')

    // Reuse id='w1' on dc2 -> must reassemble 'NEW-1-NEW-2' cleanly with no 1009 close.
    dc2.emitMessage({ t: 'wsOpen', id: 'w1', path: '/ws' })
    await waitFor(
      () => dc2.sent.some((s) => JSON.parse(s).t === 'wsOpenAck' && JSON.parse(s).id === 'w1'),
      { timeoutMs: 2000, intervalMs: 5, label: 'dc2 w1 ack' },
    )
    dc2.emitMessage({ t: 'wsFrameChunk', id: 'w1', seq: 0, total: 2, binary: false, dataB64: Buffer.from('NEW-1-').toString('base64') })
    dc2.emitMessage({ t: 'wsFrameChunk', id: 'w1', seq: 1, total: 2, binary: false, dataB64: Buffer.from('NEW-2').toString('base64') })
    await waitFor(
      () => dc2.sent.some((s) => JSON.parse(s).t === 'wsFrame' && JSON.parse(s).id === 'w1'),
      { timeoutMs: 2000, intervalMs: 5, label: 'dc2 w1 echo' },
    )
    const w1Echo = Buffer.from(
      dc2.sent.map((s) => JSON.parse(s)).find((m) => m.t === 'wsFrame' && m.id === 'w1').dataB64,
      'base64',
    ).toString('utf8')
    assert.equal(w1Echo, 'echo:NEW-1-NEW-2')
    assert.equal(
      dc2.sent.some((s) => JSON.parse(s).t === 'wsClose' && JSON.parse(s).id === 'w1'),
      false,
      'dc2 w1 must not receive spurious wsClose from dc1',
    )

    // Reuse id='w-pending' on dc2 and fire dc1's delayed upgrade callback -> must not overwrite/delete dc2's WS.
    dc2.emitMessage({ t: 'wsOpen', id: 'w-pending', path: '/ws' })
    await waitFor(
      () => dc2.sent.some((s) => JSON.parse(s).t === 'wsOpenAck' && JSON.parse(s).id === 'w-pending'),
      { timeoutMs: 2000, intervalMs: 5, label: 'dc2 w-pending ack' },
    )
    releaseDelayedUpgrade()
    dc2.emitMessage({ t: 'wsFrame', id: 'w-pending', binary: false, dataB64: Buffer.from('PING-NEW').toString('base64') })
    await waitFor(
      () => dc2.sent.some((s) => JSON.parse(s).t === 'wsFrame' && JSON.parse(s).id === 'w-pending'),
      { timeoutMs: 2000, intervalMs: 5, label: 'dc2 w-pending echo' },
    )
    const wpEcho = Buffer.from(
      dc2.sent.map((s) => JSON.parse(s)).find((m) => m.t === 'wsFrame' && m.id === 'w-pending').dataB64,
      'base64',
    ).toString('utf8')
    assert.equal(wpEcho, 'echo:PING-NEW')
    assert.deepEqual(wsMessages, ['NEW-1-NEW-2', 'PING-NEW'])
  } finally {
    bridge.close()
    upstream.close()
  }
})

test('direct-client.js: AbortSignal after first frame, during chunked drain, and after response headers rejects with AbortError and sends reqCancel without Road B fallback', async () => {
  // 1. Single-frame request aborted after first frame sent.
  {
    let roadBCalls = 0
    const h = createDirectClientHarness({
      roadBResponder: async () => {
        roadBCalls += 1
        return { ok: true, status: 200 }
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    const ac = new AbortController()
    const reqP = h.fakeWindow.fetch('/api/slow-poll', { signal: ac.signal })
    await h.flush()
    assert.equal(dc.sent.length, 1, 'single-frame req sent')
    const reqMsg = JSON.parse(dc.sent[0])
    assert.equal(reqMsg.t, 'req')

    ac.abort()
    await assert.rejects(
      () => reqP,
      (err) => err && err.name === 'AbortError',
      'aborted post-first-frame request immediately rejects with AbortError',
    )
    const cancelFrames = dc.sent.map((raw) => JSON.parse(raw)).filter((m) => m.t === 'reqCancel')
    assert.deepEqual(cancelFrames, [{ t: 'reqCancel', id: reqMsg.id }], 'sends reqCancel for aborted in-flight request')
    assert.equal(roadBCalls, 0, 'aborting post-first-frame request must not fall back to Road B')
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct', 'stays in direct mode')

    // Late response frames for the aborted id must be silently ignored without throwing.
    assert.doesNotThrow(() => {
      dc.onmessage({ data: JSON.stringify({ t: 'res', id: reqMsg.id, status: 200, headers: {} }) })
      dc.onmessage({ data: JSON.stringify({ t: 'resChunk', id: reqMsg.id, dataB64: Buffer.from('late').toString('base64') }) })
      dc.onmessage({ data: JSON.stringify({ t: 'resEnd', id: reqMsg.id }) })
    })
  }

  // 2. Chunked upload (> 16 KiB) aborted during waitForDcDrain backpressure wait after reqStart.
  {
    let roadBCalls = 0
    const h = createDirectClientHarness({
      roadBResponder: async () => {
        roadBCalls += 1
        return { ok: true, status: 200 }
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
    dc.sent.length = 0
    dc.send = (raw) => {
      dc.sent.push(raw)
      const msg = JSON.parse(raw)
      if (msg.t === 'reqStart') dc.bufferedAmount = 300 * 1024
    }

    const ac = new AbortController()
    const reqP = h.fakeWindow.fetch('/api/upload-large', {
      method: 'POST',
      body: new Uint8Array(40 * 1024),
      signal: ac.signal,
    })
    await h.flush()
    assert.equal(dc.sent.length, 1, 'reqStart sent before backpressure')
    const startMsg = JSON.parse(dc.sent[0])
    assert.equal(startMsg.t, 'reqStart')
    assert.ok(h.timeoutByMs(15), 'drain timer armed while waiting for chunk drain')

    ac.abort()
    await assert.rejects(
      () => reqP,
      (err) => err && err.name === 'AbortError',
      'chunked upload aborted during drain rejects with AbortError',
    )
    await h.flush()
    const sentTypes = dc.sent.map((raw) => JSON.parse(raw).t)
    assert.deepEqual(sentTypes, ['reqStart', 'reqCancel'], 'sends reqCancel and no further chunks')
    assert.equal(JSON.parse(dc.sent[1]).id, startMsg.id)
    assert.equal(roadBCalls, 0, 'chunked drain abort must not fall back to Road B')
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct', 'chunked drain abort must not trigger fallbackToRoadB')
    assert.equal(h.timeoutByMs(15), undefined, 'drain timer cleared after abort')

    // Clearing backpressure afterwards must not transmit any remaining chunks or reqEnd.
    dc.bufferedAmount = 0
    dc.onbufferedamountlow()
    await h.flush()
    assert.equal(dc.sent.length, 2, 'no late chunks or reqEnd sent after abort')
  }

  // 3. Abort after response headers arrive errors the active ReadableStream with AbortError and sends reqCancel.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    const ac = new AbortController()
    const reqP = h.fakeWindow.fetch('/api/stream', { signal: ac.signal })
    await h.flush()
    const reqMsg = JSON.parse(dc.sent[0])

    dc.onmessage({ data: JSON.stringify({ t: 'res', id: reqMsg.id, status: 200, headers: { 'content-type': 'text/plain' } }) })
    const res = await reqP
    const reader = res.body.getReader()
    dc.onmessage({ data: JSON.stringify({ t: 'resChunk', id: reqMsg.id, dataB64: Buffer.from('part1').toString('base64') }) })
    const first = await reader.read()
    assert.equal(Buffer.from(first.value).toString('utf8'), 'part1')

    const nextReadP = reader.read()
    ac.abort()
    await assert.rejects(
      () => nextReadP,
      (err) => err && err.name === 'AbortError',
      'stream reader rejects with AbortError when signal aborts after headers',
    )
    const cancelFrames = dc.sent.map((raw) => JSON.parse(raw)).filter((m) => m.t === 'reqCancel')
    assert.deepEqual(cancelFrames, [{ t: 'reqCancel', id: reqMsg.id }])
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')

    assert.doesNotThrow(() => {
      dc.onmessage({ data: JSON.stringify({ t: 'resChunk', id: reqMsg.id, dataB64: Buffer.from('part2').toString('base64') }) })
      dc.onmessage({ data: JSON.stringify({ t: 'resEnd', id: reqMsg.id }) })
    })
  }
})

test('direct-client.js: ReadableStream.cancel() guards late chunks/resEnd, sends reqCancel, and preserves 401 direct-auth-rejected fallback', async () => {
  // 1. Cancelling a normal 200 response stream sends reqCancel and ignores late resChunk/resEnd without TypeError.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    const reqP = h.fakeWindow.fetch('/api/stream-cancel')
    await h.flush()
    const reqMsg = JSON.parse(dc.sent[0])

    dc.onmessage({ data: JSON.stringify({ t: 'res', id: reqMsg.id, status: 200, headers: { 'content-type': 'text/plain' } }) })
    const res = await reqP
    const reader = res.body.getReader()
    dc.onmessage({ data: JSON.stringify({ t: 'resChunk', id: reqMsg.id, dataB64: Buffer.from('chunk-a').toString('base64') }) })
    const first = await reader.read()
    assert.equal(Buffer.from(first.value).toString('utf8'), 'chunk-a')

    await reader.cancel('consumer-done')
    const cancelFrames = dc.sent.map((raw) => JSON.parse(raw)).filter((m) => m.t === 'reqCancel')
    assert.deepEqual(cancelFrames, [{ t: 'reqCancel', id: reqMsg.id }])
    assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')

    assert.doesNotThrow(() => {
      dc.onmessage({ data: JSON.stringify({ t: 'resChunk', id: reqMsg.id, dataB64: Buffer.from('chunk-b').toString('base64') }) })
      dc.onmessage({ data: JSON.stringify({ t: 'resEnd', id: reqMsg.id }) })
    }, 'late resChunk and resEnd after reader.cancel() must not throw TypeError')
  }

  // 2. Cancelling a 401 protected endpoint stream before resEnd still triggers direct-auth-rejected fallback.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    const reqP = h.fakeWindow.fetch('/api/sessions')
    await h.flush()
    const reqMsg = JSON.parse(dc.sent[0])

    dc.onmessage({ data: JSON.stringify({ t: 'res', id: reqMsg.id, status: 401, headers: { 'content-type': 'application/json' } }) })
    const res = await reqP
    assert.equal(res.status, 401)

    await res.body.cancel()
    const cancelFrames = dc.sent.map((raw) => JSON.parse(raw)).filter((m) => m.t === 'reqCancel')
    assert.deepEqual(cancelFrames, [{ t: 'reqCancel', id: reqMsg.id }])
    const st = h.fakeWindow.__DSH_PWA__.directStats()
    assert.equal(st.mode, 'road-b', '401 stream cancel triggers fallbackToRoadB')
    assert.equal(st.lastFailureReason, 'direct-auth-rejected')
  }
})

test('HostedDirectBridge: reqCancel destroys upstream proxyReq, reqInStreams, and proxyRes without 502/upstream-error, rejects non-string ids, and keeps concurrent healthy requests intact', async () => {
  const { HostedDirectBridge } = await import(DIRECT_URL)

  let slowReqReceived = false
  let slowReqClosed = false
  let uploadReqReceived = false
  let uploadReqClosed = false
  let streamResClosed = false
  let streamInterval = null
  let streamChunksSentByUpstream = 0
  let healthyReqReceived = false
  let healthyReqClosedEarly = false
  let releaseHealthyRes = null

  const upstream = http.createServer((req, res) => {
    if (req.url === '/slow-headers') {
      slowReqReceived = true
      req.on('close', () => { slowReqClosed = true })
      res.on('close', () => { slowReqClosed = true })
      return
    }
    if (req.url === '/chunked-upload') {
      uploadReqReceived = true
      req.on('data', () => {})
      req.on('close', () => { uploadReqClosed = true })
      res.on('close', () => { uploadReqClosed = true })
      return
    }
    if (req.url === '/stream-body') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.write('chunk-0\n')
      streamChunksSentByUpstream += 1
      streamInterval = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(streamInterval)
          streamInterval = null
          return
        }
        streamChunksSentByUpstream += 1
        res.write(`chunk-${streamChunksSentByUpstream}\n`)
      }, 15)
      res.on('close', () => {
        streamResClosed = true
        if (streamInterval) {
          clearInterval(streamInterval)
          streamInterval = null
        }
      })
      return
    }
    if (req.url === '/healthy-hold') {
      healthyReqReceived = true
      res.on('close', () => {
        if (!res.writableEnded) healthyReqClosedEarly = true
      })
      releaseHealthyRes = () => {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('ok-healthy')
      }
      return
    }
    res.writeHead(404)
    res.end('not-found')
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  class MockDc {
    constructor() { this.sent = []; this._open = true; this._buf = 0 }
    getLabel() { return 'dsh-direct' }
    isOpen() { return this._open }
    bufferedAmount() { return this._buf }
    onOpen(cb) { this._onOpen = cb }
    onClosed(cb) { this._onClosed = cb }
    onError(cb) { this._onError = cb }
    onMessage(cb) { this._onMessage = cb }
    sendMessage(msg) { this.sent.push(msg); return true }
    close() { this._open = false }
    emitMessage(msg) { this._onMessage?.(typeof msg === 'string' ? msg : JSON.stringify(msg)) }
  }

  let pcRef = null
  const mockNdc = {
    PeerConnection: class {
      constructor() { pcRef = this }
      onLocalDescription(cb) { this._onDesc = cb }
      onLocalCandidate() {}
      onGatheringStateChange(cb) { this._onGather = cb }
      onStateChange() {}
      onDataChannel(cb) { this._onDc = cb }
      emitDataChannel(dc) { this._onDc?.(dc) }
      setRemoteDescription() {
        queueMicrotask(() => {
          this._onDesc?.('v=0', 'answer')
          this._onGather?.('complete')
        })
      }
      addRemoteCandidate() {}
      close() {}
    },
  }

  const bridge = new HostedDirectBridge({ getTargetPort: () => upstreamPort, ndcModule: mockNdc })
  try {
    const sig = await bridge.handleSignal({ deviceId: 'dev-cancel', offerSdp: 'v=0', candidates: [] })
    assert.equal(sig.ok, true)
    const dc = new MockDc()
    pcRef.emitDataChannel(dc)

    // 0. Start a concurrent healthy request BEFORE any cancellations and keep it in-flight throughout.
    dc.emitMessage({ t: 'req', id: 'h-ok', method: 'GET', path: '/healthy-hold', headers: {} })
    await waitFor(() => healthyReqReceived && typeof releaseHealthyRes === 'function', {
      timeoutMs: 2000,
      intervalMs: 5,
      label: 'concurrent healthy request arrived at upstream',
    })

    // 1. Cancel single-frame request before response headers arrive -> upstream destroyed, no 502 / resEnd.
    dc.emitMessage({ t: 'req', id: 'h-slow', method: 'GET', path: '/slow-headers', headers: {} })
    await waitFor(() => slowReqReceived, { timeoutMs: 2000, intervalMs: 5, label: 'slow request arrived at upstream' })
    dc.emitMessage({ t: 'reqCancel', id: 'h-slow' })
    await waitFor(() => slowReqClosed, { timeoutMs: 2000, intervalMs: 5, label: 'slow upstream req destroyed' })

    // 2. Cancel chunked upload mid-stream -> reqInStreams destroyed, late chunks ignored, no 502 / resEnd.
    dc.emitMessage({ t: 'reqStart', id: 'h-up', method: 'POST', path: '/chunked-upload', headers: {} })
    dc.emitMessage({ t: 'reqChunk', id: 'h-up', dataB64: Buffer.from('part-1').toString('base64') })
    await waitFor(() => uploadReqReceived, { timeoutMs: 2000, intervalMs: 5, label: 'chunked upload arrived at upstream' })
    dc.emitMessage({ t: 'reqCancel', id: 'h-up' })
    await waitFor(() => uploadReqClosed, { timeoutMs: 2000, intervalMs: 5, label: 'upload upstream req destroyed' })
    dc.emitMessage({ t: 'reqChunk', id: 'h-up', dataB64: Buffer.from('part-2').toString('base64') })
    dc.emitMessage({ t: 'reqEnd', id: 'h-up' })

    // 3. Cancel active streaming response -> record exact frame boundary before cancel, assert zero new frames after cancel.
    dc.emitMessage({ t: 'req', id: 'h-stream', method: 'GET', path: '/stream-body', headers: {} })
    await waitFor(
      () => dc.sent.some((raw) => {
        const m = JSON.parse(raw)
        return m.t === 'resChunk' && m.id === 'h-stream'
      }),
      { timeoutMs: 2000, intervalMs: 5, label: 'first stream chunk received' },
    )
    const streamFramesBeforeCancel = dc.sent.filter((raw) => JSON.parse(raw).id === 'h-stream').length
    dc.emitMessage({ t: 'reqCancel', id: 'h-stream' })
    await waitFor(() => streamResClosed, { timeoutMs: 2000, intervalMs: 5, label: 'stream upstream res destroyed' })
    // Allow any late stream events or drain timers to run and assert zero new h-stream frames.
    await new Promise((r) => setTimeout(r, 40))
    const streamFramesAfterCancel = dc.sent.filter((raw) => JSON.parse(raw).id === 'h-stream').length
    assert.equal(
      streamFramesAfterCancel,
      streamFramesBeforeCancel,
      'cancelled streaming response must not emit any additional frames after reqCancel',
    )

    // 4. Duplicate, unknown, and illegal non-string reqCancel ids (M4) must not cancel concurrent active h-ok.
    dc.emitMessage({ t: 'reqCancel', id: 'h-stream' })
    dc.emitMessage({ t: 'reqCancel', id: 'h-does-not-exist' })
    dc.emitMessage({ t: 'reqCancel', id: ['h-ok'] })
    dc.emitMessage({ t: 'reqCancel', id: { id: 'h-ok' } })
    dc.emitMessage({ t: 'reqCancel', id: 123 })
    dc.emitMessage({ t: 'reqCancel', id: '' })
    dc.emitMessage({ t: 'reqCancel' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(healthyReqClosedEarly, false, 'concurrent healthy request must survive all sibling and invalid cancellations')

    // Release the in-flight healthy request and assert it completes with full body.
    releaseHealthyRes()
    await waitFor(
      () => dc.sent.some((raw) => {
        const m = JSON.parse(raw)
        return m.t === 'resEnd' && m.id === 'h-ok'
      }),
      { timeoutMs: 2000, intervalMs: 5, label: 'concurrent healthy request completes' },
    )

    const parsed = dc.sent.map((raw) => JSON.parse(raw))
    assert.equal(
      parsed.some((m) => m.id === 'h-slow'),
      false,
      'cancelled pre-header request must not emit 502 or resEnd',
    )
    assert.equal(
      parsed.some((m) => m.id === 'h-up'),
      false,
      'cancelled chunked upload must not emit 502 or resEnd',
    )
    assert.equal(
      parsed.some((m) => m.id === 'h-stream' && m.t === 'resEnd'),
      false,
      'cancelled streaming response must not emit upstream-error or resEnd',
    )
    const healthyBody = parsed
      .filter((m) => m.id === 'h-ok' && m.t === 'resChunk')
      .map((m) => Buffer.from(m.dataB64, 'base64').toString('utf8'))
      .join('')
    assert.equal(healthyBody, 'ok-healthy')
  } finally {
    if (streamInterval) clearInterval(streamInterval)
    bridge.close()
    upstream.close()
  }
})

test('direct-client.js (M1): early 413 response with reader.cancel(), normal resEnd, or error resEnd cleans up chunked upload drain waiter listeners and 15ms timer without affecting concurrent requests', async () => {
  function trackAbortListeners(ac) {
    const active = new Set()
    const origAdd = ac.signal.addEventListener.bind(ac.signal)
    const origRemove = ac.signal.removeEventListener.bind(ac.signal)
    ac.signal.addEventListener = (type, fn, opts) => {
      if (type === 'abort') active.add(fn)
      return origAdd(type, fn, opts)
    }
    ac.signal.removeEventListener = (type, fn, opts) => {
      if (type === 'abort') active.delete(fn)
      return origRemove(type, fn, opts)
    }
    return () => active.size
  }

  for (const mode of ['reader-cancel', 'resEnd-ok', 'resEnd-error']) {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
    dc.sent.length = 0
    dc.send = (raw) => {
      dc.sent.push(raw)
      const msg = JSON.parse(raw)
      if (msg.t === 'reqStart') dc.bufferedAmount = 300 * 1024
    }

    const ac = new AbortController()
    const listenerCount = trackAbortListeners(ac)
    const reqP = h.fakeWindow.fetch('/api/upload-413', {
      method: 'POST',
      body: new Uint8Array(40 * 1024),
      signal: ac.signal,
    })
    await h.flush()
    const startMsg = JSON.parse(dc.sent[0])
    assert.equal(startMsg.t, 'reqStart')
    assert.equal(listenerCount(), 2, `${mode}: main + drain abort listeners attached while backpressured`)
    assert.ok(h.timeoutByMs(15), `${mode}: 15ms drain polling timer armed`)

    // Upstream returns early 413 headers while upload is still waiting for drain.
    dc.onmessage({ data: JSON.stringify({ t: 'res', id: startMsg.id, status: 413, headers: {} }) })
    const res = await reqP
    assert.equal(res.status, 413)

    if (mode === 'reader-cancel') {
      await res.body.getReader().cancel()
    } else if (mode === 'resEnd-ok') {
      dc.onmessage({ data: JSON.stringify({ t: 'resEnd', id: startMsg.id }) })
    } else {
      dc.onmessage({ data: JSON.stringify({ t: 'resEnd', id: startMsg.id, error: 'upstream-error' }) })
      await assert.rejects(() => res.body.getReader().read(), /upstream-error/)
    }

    assert.equal(listenerCount(), 0, `${mode}: all AbortSignal listeners (main + drain waiter) must be removed synchronously`)
    assert.equal(h.timeoutByMs(15), undefined, `${mode}: 15ms drain polling timer must be stopped when no waiters remain`)
  }

  // Concurrent backpressured request must keep its own drain waiter and 15ms timer alive when sibling ends early.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
    dc.sent.length = 0
    dc.send = (raw) => {
      dc.sent.push(raw)
      const msg = JSON.parse(raw)
      if (msg.t === 'reqStart') dc.bufferedAmount = 300 * 1024
    }

    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const count1 = trackAbortListeners(ac1)
    const count2 = trackAbortListeners(ac2)

    const req1P = h.fakeWindow.fetch('/api/upload-1', { method: 'POST', body: new Uint8Array(40 * 1024), signal: ac1.signal })
    const req2P = h.fakeWindow.fetch('/api/upload-2', { method: 'POST', body: new Uint8Array(40 * 1024), signal: ac2.signal })
    await h.flush()
    const req1Id = JSON.parse(dc.sent[0]).id
    assert.equal(count1(), 2)
    assert.equal(count2(), 2)
    assert.ok(h.timeoutByMs(15))

    dc.onmessage({ data: JSON.stringify({ t: 'res', id: req1Id, status: 413, headers: {} }) })
    dc.onmessage({ data: JSON.stringify({ t: 'resEnd', id: req1Id }) })
    await req1P

    assert.equal(count1(), 0, 'finished upload releases all its listeners')
    assert.equal(count2(), 2, 'concurrent backpressured upload keeps both listeners')
    assert.ok(h.timeoutByMs(15), '15ms drain timer remains active for concurrent waiter')

    // Drain backpressure -> req2 finishes sending and completes cleanly.
    dc.bufferedAmount = 0
    dc.onbufferedamountlow()
    await h.flush()
    const req2Start = dc.sent.map((s) => JSON.parse(s)).find((m) => m.t === 'reqStart' && m.path === '/api/upload-2')
    assert.ok(req2Start, 'concurrent upload reqStart sent after drain')
    dc.onmessage({ data: JSON.stringify({ t: 'res', id: req2Start.id, status: 200, headers: {} }) })
    dc.onmessage({ data: JSON.stringify({ t: 'resEnd', id: req2Start.id }) })
    const res2 = await req2P
    assert.equal(res2.status, 200)
    assert.equal(count2(), 0)
  }
})

test('HostedDirectBridge (M2/M8): reqCancel purges queued outbound HTTP frames of an already-completed small response (JSON & binary, including resEnd) while preserving sibling FIFO', async () => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const completedSockets = new Set()

  const upstream = http.createServer((req, res) => {
    const tag = req.url || ''
    req.socket.on('close', () => completedSockets.add(tag))
    if (req.url === '/small-cancel') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', Connection: 'close' })
      // Small 24 KiB payload (2 resChunk frames + res + resEnd = 4 frames << 64 pause threshold)
      // so proxyRes finishes and leaves activeHttp before reqCancel arrives.
      res.end(Buffer.alloc(24 * 1024, 0x41))
      return
    }
    if (req.url === '/keep-1') {
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' })
      res.end('keep-one')
      return
    }
    if (req.url === '/keep-2') {
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' })
      res.end('keep-two')
      return
    }
    res.writeHead(404, { Connection: 'close' })
    res.end()
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  for (const useBinary of [false, true]) {
    completedSockets.clear()
    class BackpressureDc {
      constructor() {
        this.sentText = []
        this.sentBin = []
        this._open = true
        this._buf = 0
      }
      getLabel() { return 'dsh-direct' }
      isOpen() { return this._open }
      bufferedAmount() { return this._buf }
      onOpen(cb) { this._onOpen = cb }
      onClosed(cb) { this._onClosed = cb }
      onError(cb) { this._onError = cb }
      onMessage(cb) { this._onMessage = cb }
      sendMessage(msg) { this.sentText.push(msg); return true }
      sendMessageBinary(buf) { this.sentBin.push(Buffer.from(buf)); return true }
      close() { this._open = false }
      emitMessage(msg) { this._onMessage?.(typeof msg === 'string' ? msg : JSON.stringify(msg)) }
    }

    let pcRef = null
    const mockNdc = {
      PeerConnection: class {
        constructor() { pcRef = this }
        onLocalDescription(cb) { this._onDesc = cb }
        onLocalCandidate() {}
        onGatheringStateChange(cb) { this._onGather = cb }
        onStateChange() {}
        onDataChannel(cb) { this._onDc = cb }
        emitDataChannel(dc) { this._onDc?.(dc) }
        setRemoteDescription() {
          queueMicrotask(() => {
            this._onDesc?.('v=0', 'answer')
            this._onGather?.('complete')
          })
        }
        addRemoteCandidate() {}
        close() {}
      },
    }

    const bridge = new HostedDirectBridge({ getTargetPort: () => upstreamPort, ndcModule: mockNdc })
    try {
      const sig = await bridge.handleSignal({ deviceId: `dev-m2a-${useBinary ? 'bin' : 'json'}`, offerSdp: 'v=0', candidates: [] })
      assert.equal(sig.ok, true)
      const dc = new BackpressureDc()
      pcRef.emitDataChannel(dc)
      if (useBinary) {
        await waitFor(() => dc.sentText.length >= 1, { timeoutMs: 2000, intervalMs: 5, label: 'hello sent' })
        dc.emitMessage({ t: 'helloAck', v: 2, binary: true })
      }
      dc.sentText.length = 0
      dc.sentBin.length = 0

      // Engage outbound backpressure BEFORE requests respond so all res/resChunk/resEnd frames queue in outQueue.
      dc._buf = 300 * 1024
      dc.emitMessage({ t: 'req', id: 'h-cancel', method: 'GET', path: '/small-cancel', headers: {} })
      dc.emitMessage({ t: 'req', id: 'h-k1', method: 'GET', path: '/keep-1', headers: {} })
      dc.emitMessage({ t: 'req', id: 'h-k2', method: 'GET', path: '/keep-2', headers: {} })

      // Deterministically wait for all three small responses to complete and close their upstream sockets
      // so h-cancel has already left activeHttp and its resEnd is queued in outQueue.
      await waitFor(
        () => completedSockets.has('/small-cancel') && completedSockets.has('/keep-1') && completedSockets.has('/keep-2'),
        { timeoutMs: 2000, intervalMs: 5, label: 'all three small upstream responses finished' },
      )
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(dc.sentText.length, 0, 'nothing sent while backpressured')
      assert.equal(dc.sentBin.length, 0, 'no binary sent while backpressured')

      // Cancel h-cancel AFTER it has already completed and been removed from activeHttp.
      dc.emitMessage({ t: 'reqCancel', id: 'h-cancel' })

      // Release backpressure -> pumpOutQueue drains remaining frames.
      dc._buf = 0
      await waitFor(
        () => dc.sentText.some((s) => JSON.parse(s).t === 'resEnd' && JSON.parse(s).id === 'h-k2'),
        { timeoutMs: 2000, intervalMs: 5, label: 'sibling responses drained' },
      )

      const textMsgs = dc.sentText.map((s) => JSON.parse(s))
      assert.equal(
        textMsgs.some((m) => m.id === 'h-cancel'),
        false,
        `binary=${useBinary}: zero queued JSON frames (including resEnd) for completed h-cancel may be emitted`,
      )
      for (const bin of dc.sentBin) {
        const idLen = bin[4]
        const frameId = bin.subarray(5, 5 + idLen).toString('utf8')
        assert.notEqual(frameId, 'h-cancel', 'zero queued binary frames for completed h-cancel may be emitted')
      }

      const endIds = textMsgs.filter((m) => m.t === 'resEnd').map((m) => m.id)
      assert.deepEqual(endIds, ['h-k1', 'h-k2'], 'sibling responses remain intact in FIFO order')
    } finally {
      bridge.close()
    }
  }
  upstream.close()
})

test('HostedDirectBridge (M2/M8): reqCancel purge resumes a paused healthy stream at the exact 17 -> 16 low-water-mark while DataChannel remains backpressured', async () => {
  const { HostedDirectBridge } = await import(DIRECT_URL)

  for (const useBinary of [false, true]) {
    let healthyRes = null
    let tipBRes = null
    let tipCRes = null
    const seenPaths = new Set()

    const upstream = http.createServer((req, res) => {
      seenPaths.add(req.url)
      if (req.url === '/healthy-stream') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.flushHeaders()
        healthyRes = res
        return
      }
      if (req.url && req.url.startsWith('/pad-')) {
        res.writeHead(200, { 'Content-Length': '0' })
        res.end()
        return
      }
      if (req.url === '/tip-a') {
        res.writeHead(200, { 'Content-Length': '0' })
        res.end()
        return
      }
      if (req.url === '/tip-b') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.flushHeaders()
        tipBRes = res
        return
      }
      if (req.url === '/tip-c') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.flushHeaders()
        tipCRes = res
        return
      }
      if (req.url === '/bulk-cancel') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(Buffer.alloc(70 * 16 * 1024, 0x42))
        return
      }
      if (req.url === '/probe-17' || req.url === '/after-resume') {
        res.writeHead(200, { 'Content-Length': '0' })
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
    const upstreamPort = upstream.address().port

    class BackpressureDc {
      constructor() {
        this.sentText = []
        this.sentBin = []
        this._open = true
        this._buf = 0
        this.bufChecks = 0
      }
      getLabel() { return 'dsh-direct' }
      isOpen() { return this._open }
      bufferedAmount() { this.bufChecks += 1; return this._buf }
      onOpen(cb) { this._onOpen = cb }
      onClosed(cb) { this._onClosed = cb }
      onError(cb) { this._onError = cb }
      onMessage(cb) { this._onMessage = cb }
      sendMessage(msg) { this.sentText.push(msg); return true }
      sendMessageBinary(buf) { this.sentBin.push(Buffer.from(buf)); return true }
      close() { this._open = false }
      emitMessage(msg) { this._onMessage?.(typeof msg === 'string' ? msg : JSON.stringify(msg)) }
    }

    let pcRef = null
    const mockNdc = {
      PeerConnection: class {
        constructor() { pcRef = this }
        onLocalDescription(cb) { this._onDesc = cb }
        onLocalCandidate() {}
        onGatheringStateChange(cb) { this._onGather = cb }
        onStateChange() {}
        onDataChannel(cb) { this._onDc = cb }
        emitDataChannel(dc) { this._onDc?.(dc) }
        setRemoteDescription() {
          queueMicrotask(() => {
            this._onDesc?.('v=0', 'answer')
            this._onGather?.('complete')
          })
        }
        addRemoteCandidate() {}
        close() {}
      },
    }

    const bridge = new HostedDirectBridge({ getTargetPort: () => upstreamPort, ndcModule: mockNdc })
    try {
      const sig = await bridge.handleSignal({ deviceId: `dev-m2b-${useBinary ? 'bin' : 'json'}`, offerSdp: 'v=0', candidates: [] })
      assert.equal(sig.ok, true)
      const dc = new BackpressureDc()
      pcRef.emitDataChannel(dc)
      if (useBinary) {
        await waitFor(() => dc.sentText.length >= 1, { timeoutMs: 2000, intervalMs: 5, label: 'hello sent' })
        dc.emitMessage({ t: 'helloAck', v: 2, binary: true })
      }
      dc.sentText.length = 0
      dc.sentBin.length = 0

      // Keep DataChannel backpressured throughout steps 1-7 so pumpOutQueue cannot drain or resume pauseTargets.
      dc._buf = 300 * 1024

      // Exact 17 frames in outQueue:
      // h-healthy (1 res) + 6*pad (12: res+resEnd) + h-tip-a (2: res+resEnd) + h-tip-b (1 res) + h-tip-c (1 res) = 17.
      dc.emitMessage({ t: 'req', id: 'h-healthy', method: 'GET', path: '/healthy-stream', headers: {} })
      for (let i = 1; i <= 6; i += 1) {
        dc.emitMessage({ t: 'req', id: `h-pad-${i}`, method: 'GET', path: `/pad-${i}`, headers: {} })
      }
      dc.emitMessage({ t: 'req', id: 'h-tip-a', method: 'GET', path: '/tip-a', headers: {} })
      dc.emitMessage({ t: 'req', id: 'h-tip-b', method: 'GET', path: '/tip-b', headers: {} })
      dc.emitMessage({ t: 'req', id: 'h-tip-c', method: 'GET', path: '/tip-c', headers: {} })

      await waitFor(
        () => healthyRes !== null && tipBRes !== null && tipCRes !== null && seenPaths.has('/tip-a') && seenPaths.has('/pad-6'),
        { timeoutMs: 2000, intervalMs: 5, label: 'initial 17 frames queued' },
      )
      await new Promise((r) => setTimeout(r, 25))

      // Push outQueueCount >= 64 with h-bulk so h-healthy's proxyRes is paused.
      dc.emitMessage({ t: 'req', id: 'h-bulk', method: 'GET', path: '/bulk-cancel', headers: {} })
      await waitFor(() => seenPaths.has('/bulk-cancel'), { timeoutMs: 2000, intervalMs: 5, label: 'h-bulk started' })
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(dc.sentText.length, 0)
      assert.equal(dc.sentBin.length, 0)

      // Purge h-bulk -> outQueueCount drops to 17 (> 16), so h-healthy MUST remain paused.
      dc.emitMessage({ t: 'reqCancel', id: 'h-bulk' })
      healthyRes.end('after-resume')
      await new Promise((r) => setTimeout(r, 25))

      // Queue h-probe-17 (+2 frames -> 19) while h-healthy is still paused at 17 frames.
      dc.emitMessage({ t: 'req', id: 'h-probe-17', method: 'GET', path: '/probe-17', headers: {} })
      await waitFor(() => seenPaths.has('/probe-17'), { timeoutMs: 2000, intervalMs: 5, label: 'h-probe-17 responded' })
      await new Promise((r) => setTimeout(r, 20))

      // Purge h-tip-a (-2 frames: 19 -> 17, still > 16) then wait for a fresh 15ms drainTimer tick
      // so the next 15ms window is clear; then purge h-tip-b (-1 frame: 17 -> 16 <= 16).
      // At 17 -> 16, #purgeOutboundHttp must immediately resume h-healthy while dc._buf is STILL 300 KiB.
      dc.emitMessage({ t: 'reqCancel', id: 'h-tip-a' })
      const checksBeforeTick = dc.bufChecks
      await waitFor(() => dc.bufChecks > checksBeforeTick, { timeoutMs: 2000, intervalMs: 2, label: 'fresh drainTimer window' })
      dc.emitMessage({ t: 'reqCancel', id: 'h-tip-b' })
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))

      // Queue h-after (+2 frames) inside the same fresh 15ms window AFTER h-healthy has resumed.
      dc.emitMessage({ t: 'req', id: 'h-after', method: 'GET', path: '/after-resume', headers: {} })
      await waitFor(() => seenPaths.has('/after-resume'), { timeoutMs: 2000, intervalMs: 2, label: 'h-after responded' })
      await new Promise((r) => setTimeout(r, 20))
      dc.emitMessage({ t: 'reqCancel', id: 'h-tip-c' })

      // Now release backpressure and verify exact FIFO ordering proves resume happened at 17 -> 16 BEFORE drain.
      dc._buf = 0
      await waitFor(
        () => dc.sentText.some((s) => JSON.parse(s).t === 'resEnd' && JSON.parse(s).id === 'h-after') &&
              dc.sentText.some((s) => JSON.parse(s).t === 'resEnd' && JSON.parse(s).id === 'h-healthy'),
        { timeoutMs: 2000, intervalMs: 5, label: 'h-healthy and h-after drained' },
      )

      const textMsgs = dc.sentText.map((s) => JSON.parse(s))
      const cancelledIds = new Set(['h-bulk', 'h-tip-a', 'h-tip-b', 'h-tip-c'])
      assert.equal(
        textMsgs.some((m) => cancelledIds.has(m.id)),
        false,
        `binary=${useBinary}: zero queued JSON frames for cancelled streams may be emitted`,
      )
      for (const bin of dc.sentBin) {
        const idLen = bin[4]
        const frameId = bin.subarray(5, 5 + idLen).toString('utf8')
        assert.equal(cancelledIds.has(frameId), false, 'zero queued binary frames for cancelled streams may be emitted')
      }

      const orderedEnds = textMsgs
        .filter((m) => m.t === 'resEnd' && (m.id === 'h-probe-17' || m.id === 'h-healthy' || m.id === 'h-after'))
        .map((m) => m.id)
      assert.deepEqual(
        orderedEnds,
        ['h-probe-17', 'h-healthy', 'h-after'],
        `binary=${useBinary}: h-healthy must stay paused at 17 frames (after h-probe-17) and resume at 17 -> 16 (before h-after) while still backpressured`,
      )

      const healthyChunks = useBinary
        ? dc.sentBin
            .filter((b) => b.subarray(5, 5 + b[4]).toString('utf8') === 'h-healthy')
            .map((b) => b.subarray(5 + b[4]))
        : textMsgs
            .filter((m) => m.t === 'resChunk' && m.id === 'h-healthy')
            .map((m) => Buffer.from(m.dataB64, 'base64'))
      assert.equal(Buffer.concat(healthyChunks).toString('utf8'), 'after-resume')
    } finally {
      try { tipBRes?.destroy() } catch { /* ignore */ }
      try { tipCRes?.destroy() } catch { /* ignore */ }
      bridge.close()
      upstream.close()
    }
  }
})

test('direct-client.js (M3): shared AbortSignal with 401 protected response preserves AbortError for sibling stream/POST/GET without replaying aborted GET', async () => {
  let roadBCalls = 0
  const roadBUrls = []
  const h = createDirectClientHarness({
    roadBResponder: async (url) => {
      roadBCalls += 1
      roadBUrls.push(String(url))
      return { ok: true, status: 200, text: async () => 'road-b-ok' }
    },
  })
  await h.boot()
  const dc = h.state.dcs[0]
  dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: false, reqCancel: true }) })
  dc.sent.length = 0

  const sharedAc = new AbortController()
  const otherAc = new AbortController()

  // 1. First-registered request receives 401 on protected endpoint (remains open before resEnd).
  const req401P = h.fakeWindow.fetch('/api/sessions', { signal: sharedAc.signal })
  // 2. Sibling 200 streaming response sharing the same AbortController.
  const req200P = h.fakeWindow.fetch('/api/stream-200', { signal: sharedAc.signal })
  // 3. Sibling in-flight POST sharing the same AbortController.
  const reqPostP = h.fakeWindow.fetch('/api/submit', { method: 'POST', body: 'hi', signal: sharedAc.signal })
  await h.flush()

  const sentMsgs = dc.sent.map((s) => JSON.parse(s))
  const id401 = sentMsgs.find((m) => m.path === '/api/sessions').id
  const id200 = sentMsgs.find((m) => m.path === '/api/stream-200').id

  dc.onmessage({ data: JSON.stringify({ t: 'res', id: id401, status: 401, headers: {} }) })
  dc.onmessage({ data: JSON.stringify({ t: 'res', id: id200, status: 200, headers: {} }) })
  const res401 = await req401P
  const res200 = await req200P
  assert.equal(res401.status, 401)
  const reader200 = res200.body.getReader()
  const read200P = reader200.read()

  // 4. Waiting GET (not yet sent due to backpressure) sharing the same AbortController.
  dc.bufferedAmount = 300 * 1024
  const reqGetWaitingP = h.fakeWindow.fetch('/api/waiting-get', { signal: sharedAc.signal })
  // 5. Unrelated waiting GET with a DIFFERENT non-aborted signal -> should still replay via Road B.
  const reqUnrelatedP = h.fakeWindow.fetch('/api/unrelated-get', { signal: otherAc.signal })
  await h.flush()

  sharedAc.abort()

  await assert.rejects(
    () => read200P,
    (err) => err && err.name === 'AbortError',
    'sibling 200 stream must reject with AbortError, not direct-fallback:direct-auth-rejected',
  )
  await assert.rejects(
    () => reqPostP,
    (err) => err && err.name === 'AbortError',
    'sibling in-flight POST must reject with AbortError, not direct-fallback-non-idempotent',
  )
  await assert.rejects(
    () => reqGetWaitingP,
    (err) => err && err.name === 'AbortError',
    'sibling waiting GET must reject with AbortError, not replay via NativeFetch',
  )
  const unrelatedRes = await reqUnrelatedP
  assert.equal(unrelatedRes.status, 200)
  assert.deepEqual(roadBUrls, ['/api/unrelated-get'], 'only non-aborted unrelated GET replays via Road B')
  assert.equal(roadBCalls, 1)

  const st = h.fakeWindow.__DSH_PWA__.directStats()
  assert.equal(st.mode, 'road-b')
  assert.equal(st.fallbacks, 1, 'auth fallback must execute exactly once')
  assert.equal(st.lastFailureReason, 'direct-auth-rejected')
})

test('direct-client.js (M5/R2-M1): chunked upload capability gating preserves concurrent POST/reader/WS/DataChannel across old bridge, delayed hello, and negotiated new bridge', async () => {
  async function setupConcurrentTraffic(h, dc) {
    // 1. Open an unrelated WebSocket on Direct.
    const ws = new h.fakeWindow.WebSocket('wss://pwa.test/ws/concurrent')
    let wsClosed = false
    ws.addEventListener('close', () => { wsClosed = true })
    const wsOpenMsg = dc.sent
      .filter((x) => typeof x === 'string')
      .map((s) => JSON.parse(s))
      .find((m) => m.t === 'wsOpen')
    assert.ok(wsOpenMsg, 'concurrent WS sent wsOpen')
    dc.onmessage({ data: JSON.stringify({ t: 'wsOpenAck', id: wsOpenMsg.id }) })
    assert.equal(ws.readyState, 1, 'concurrent WS is open')

    // 2. Start an unrelated in-flight non-idempotent POST (single-frame) on Direct.
    const postP = h.fakeWindow.fetch('/api/unrelated-post', { method: 'POST', body: '{"keep":true}' })
    await h.flush()
    const postMsg = dc.sent
      .filter((x) => typeof x === 'string')
      .map((s) => JSON.parse(s))
      .find((m) => m.t === 'req' && m.path === '/api/unrelated-post')
    assert.ok(postMsg, 'unrelated POST sent over Direct')

    // 3. Start an unrelated active streaming GET reader on Direct.
    const streamP = h.fakeWindow.fetch('/api/unrelated-stream')
    await h.flush()
    const streamMsg = dc.sent
      .filter((x) => typeof x === 'string')
      .map((s) => JSON.parse(s))
      .find((m) => m.t === 'req' && m.path === '/api/unrelated-stream')
    assert.ok(streamMsg, 'unrelated stream GET sent over Direct')
    dc.onmessage({ data: JSON.stringify({ t: 'res', id: streamMsg.id, status: 200, headers: { 'content-type': 'text/plain' } }) })
    const streamRes = await streamP
    const reader = streamRes.body.getReader()
    dc.onmessage({ data: JSON.stringify({ t: 'resChunk', id: streamMsg.id, dataB64: Buffer.from('part-1:').toString('base64') }) })
    const firstChunk = await reader.read()
    assert.equal(Buffer.from(firstChunk.value).toString('utf8'), 'part-1:')

    return {
      ws,
      isWsClosed: () => wsClosed,
      completeAndVerifyAlive: async () => {
        assert.equal(wsClosed, false, 'concurrent WS must NOT close')
        assert.equal(ws.readyState, 1, 'concurrent WS must stay OPEN')
        assert.equal(dc.readyState, 'open', 'DataChannel must stay open')
        assert.equal(h.fakeWindow.__DSH_PWA__.directStats().mode, 'direct')
        assert.equal(h.fakeWindow.__DSH_PWA__.directStats().fallbacks, 0)

        // Complete unrelated POST over Direct.
        dc.onmessage({ data: JSON.stringify({ t: 'res', id: postMsg.id, status: 200, headers: { 'content-type': 'text/plain' } }) })
        dc.onmessage({ data: JSON.stringify({ t: 'resChunk', id: postMsg.id, dataB64: Buffer.from('post-ok').toString('base64') }) })
        dc.onmessage({ data: JSON.stringify({ t: 'resEnd', id: postMsg.id }) })
        const postRes = await postP
        assert.equal(await postRes.text(), 'post-ok')

        // Complete unrelated active reader over Direct.
        dc.onmessage({ data: JSON.stringify({ t: 'resChunk', id: streamMsg.id, dataB64: Buffer.from('part-2').toString('base64') }) })
        dc.onmessage({ data: JSON.stringify({ t: 'resEnd', id: streamMsg.id }) })
        const secondChunk = await reader.read()
        assert.equal(Buffer.from(secondChunk.value).toString('utf8'), 'part-2')
        const endChunk = await reader.read()
        assert.equal(endChunk.done, true)
      },
    }
  }

  // Case 1: Old bridge (hello without reqCancel: true) -> chunked upload routes directly to Road B
  // preserving original AbortSignal, never sends reqStart, and never disrupts concurrent Direct traffic.
  {
    const roadBRequests = []
    const h = createDirectClientHarness({
      roadBResponder: (url, init) => {
        roadBRequests.push({ url: String(url), signal: init?.signal || null })
        return new Promise((_resolve, reject) => {
          const fail = () => reject(Object.assign(new Error('road-b-aborted'), { name: 'AbortError' }))
          if (init?.signal?.aborted) { fail(); return }
          init?.signal?.addEventListener('abort', fail, { once: true })
        })
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: true }) })
    dc.sent.length = 0

    const concurrent = await setupConcurrentTraffic(h, dc)
    dc.sent.length = 0

    const ac = new AbortController()
    const uploadP = h.fakeWindow.fetch('/api/upload-old-bridge', {
      method: 'POST',
      body: new Uint8Array(40 * 1024),
      signal: ac.signal,
    })
    await h.flush()
    assert.equal(roadBRequests.length, 1, 'old bridge chunked upload must go directly to Road B')
    assert.equal(roadBRequests[0].signal, ac.signal, 'Road B fallback must preserve original AbortSignal')
    assert.equal(
      dc.sent.filter((x) => typeof x === 'string').some((s) => JSON.parse(s).t === 'reqStart'),
      false,
      'must NOT send reqStart to old bridge',
    )

    ac.abort()
    await assert.rejects(() => uploadP, (err) => err && err.name === 'AbortError')
    await concurrent.completeAndVerifyAlive()
  }

  // Case 2: Delayed hello (hello not yet received) -> first chunked upload goes to Road B with original
  // AbortSignal and proactively sends client hello (dcHelloSent=true); after bridge replies helloAck with
  // reqCancel: true, subsequent chunked upload uses Direct reqStart and aborts cleanly via reqCancel.
  {
    const roadBRequests = []
    const h = createDirectClientHarness({
      roadBResponder: (url, init) => {
        roadBRequests.push({ url: String(url), signal: init?.signal || null })
        return new Promise((_resolve, reject) => {
          const fail = () => reject(Object.assign(new Error('road-b-aborted'), { name: 'AbortError' }))
          if (init?.signal?.aborted) { fail(); return }
          init?.signal?.addEventListener('abort', fail, { once: true })
        })
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    // Intentionally do NOT deliver bridge hello yet.
    const concurrent = await setupConcurrentTraffic(h, dc)
    dc.sent.length = 0

    const ac1 = new AbortController()
    const uploadBeforeHelloP = h.fakeWindow.fetch('/api/upload-before-hello', {
      method: 'POST',
      body: new Uint8Array(40 * 1024),
      signal: ac1.signal,
    })
    await h.flush()
    assert.equal(roadBRequests.length, 1, 'chunked upload before hello must go directly to Road B')
    assert.equal(roadBRequests[0].signal, ac1.signal, 'pre-hello Road B upload preserves original AbortSignal')
    const sentBeforeHello = dc.sent.filter((x) => typeof x === 'string').map((s) => JSON.parse(s))
    assert.equal(sentBeforeHello.some((m) => m.t === 'reqStart'), false, 'must NOT send reqStart before hello')
    assert.equal(sentBeforeHello.some((m) => m.t === 'hello' && m.reqCancel === true), true, 'client proactively sends hello to complete negotiation')

    ac1.abort()
    await assert.rejects(() => uploadBeforeHelloP, (err) => err && err.name === 'AbortError')

    // Bridge replies helloAck (e.g. text-only bridge without sendMessageBinary) -> completes negotiation via dcHelloSent!
    dc.onmessage({ data: JSON.stringify({ t: 'helloAck', v: 2, binary: false, reqCancel: true }) })
    dc.sent.length = 0
    const origSend = dc.send.bind(dc)
    dc.send = (raw) => {
      origSend(raw)
      if (typeof raw === 'string' && JSON.parse(raw).t === 'reqStart') {
        dc.bufferedAmount = 300 * 1024
      }
    }

    const ac2 = new AbortController()
    const uploadAfterAckP = h.fakeWindow.fetch('/api/upload-after-helloack', {
      method: 'POST',
      body: new Uint8Array(40 * 1024),
      signal: ac2.signal,
    })
    await h.flush()
    const startMsg = dc.sent.filter((x) => typeof x === 'string').map((s) => JSON.parse(s)).find((m) => m.t === 'reqStart')
    assert.ok(startMsg, 'after helloAck with reqCancel: true, chunked upload uses Direct reqStart')
    assert.equal(roadBRequests.length, 1, 'no additional Road B call after negotiation')

    ac2.abort()
    await assert.rejects(() => uploadAfterAckP, (err) => err && err.name === 'AbortError')
    const cancelMsg = dc.sent.filter((x) => typeof x === 'string').map((s) => JSON.parse(s)).find((m) => m.t === 'reqCancel' && m.id === startMsg.id)
    assert.ok(cancelMsg, 'aborted negotiated chunked upload sends reqCancel')
    dc.bufferedAmount = 0
    await concurrent.completeAndVerifyAlive()
  }

  // Case 3: Negotiated new bridge (hello with reqCancel: true received) -> aborting chunked upload and
  // cancelling early response reader send reqCancel without affecting concurrent POST/reader/WS/DataChannel.
  {
    let roadBCalls = 0
    const h = createDirectClientHarness({
      roadBResponder: async () => {
        roadBCalls += 1
        return { ok: true, status: 200 }
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: true, reqCancel: true }) })
    dc.sent.length = 0

    const concurrent = await setupConcurrentTraffic(h, dc)
    dc.sent.length = 0
    const origSend = dc.send.bind(dc)
    dc.send = (raw) => {
      origSend(raw)
      if (typeof raw === 'string' && JSON.parse(raw).t === 'reqStart') {
        dc.bufferedAmount = 300 * 1024
      }
    }

    // Subcase 3a: Abort during chunked upload drain wait.
    const ac = new AbortController()
    const uploadP = h.fakeWindow.fetch('/api/upload-new-bridge', {
      method: 'POST',
      body: new Uint8Array(40 * 1024),
      signal: ac.signal,
    })
    await h.flush()
    const start1 = dc.sent.filter((x) => typeof x === 'string').map((s) => JSON.parse(s)).find((m) => m.t === 'reqStart')
    assert.ok(start1, 'negotiated new bridge sends reqStart')
    ac.abort()
    await assert.rejects(() => uploadP, (err) => err && err.name === 'AbortError')
    assert.ok(
      dc.sent.filter((x) => typeof x === 'string').map((s) => JSON.parse(s)).some((m) => m.t === 'reqCancel' && m.id === start1.id),
      'sends reqCancel for aborted chunked upload',
    )

    // Subcase 3b: Early 413 response during chunked upload + reader.cancel().
    dc.bufferedAmount = 0
    dc.sent.length = 0
    const upload2P = h.fakeWindow.fetch('/api/upload-new-bridge-413', {
      method: 'POST',
      body: new Uint8Array(40 * 1024),
    })
    await h.flush()
    const start2 = dc.sent.filter((x) => typeof x === 'string').map((s) => JSON.parse(s)).find((m) => m.t === 'reqStart')
    assert.ok(start2)
    dc.onmessage({ data: JSON.stringify({ t: 'res', id: start2.id, status: 413, headers: { 'content-type': 'text/plain' } }) })
    const res413 = await upload2P
    await res413.body.getReader().cancel()
    assert.ok(
      dc.sent.filter((x) => typeof x === 'string').map((s) => JSON.parse(s)).some((m) => m.t === 'reqCancel' && m.id === start2.id),
      'reader.cancel() sends reqCancel for open chunked upload',
    )

    assert.equal(roadBCalls, 0)
    dc.bufferedAmount = 0
    await concurrent.completeAndVerifyAlive()
  }
})

test('direct-client.js (R3-M1): reusing RequestInit across concurrent string chunked uploads routed to Road B preserves per-request body, signal, method, and headers', async () => {
  for (const scenario of ['old-bridge', 'delayed-hello']) {
    const roadBRequests = []
    const resolvers = new Map()
    const h = createDirectClientHarness({
      roadBResponder: (url, init) => {
        const entry = {
          url: String(url),
          method: init?.method || null,
          body: init?.body,
          signal: init?.signal || null,
          headers: init?.headers ? { ...init.headers } : null,
        }
        roadBRequests.push(entry)
        return new Promise((resolve, reject) => {
          const fail = () => reject(Object.assign(new Error(`road-b-aborted:${entry.url}`), { name: 'AbortError' }))
          if (init?.signal?.aborted) { fail(); return }
          init?.signal?.addEventListener('abort', fail, { once: true })
          resolvers.set(entry.url, () => {
            init?.signal?.removeEventListener('abort', fail)
            resolve({ ok: true, status: 200, text: async () => `ok:${entry.url}` })
          })
        })
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    if (scenario === 'old-bridge') {
      dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: true }) })
    }
    dc.sent.length = 0

    const acA = new AbortController()
    const acB = new AbortController()
    const bodyA = 'A'.repeat(20000)
    const bodyB = 'B'.repeat(20000)
    const sharedHeaders = { 'x-req': 'A' }
    const init = {
      method: 'POST',
      body: bodyA,
      signal: acA.signal,
      headers: sharedHeaders,
    }

    // Same synchronous turn: reuse and mutate init + init.headers for the second chunked POST.
    const firstP = h.fakeWindow.fetch('/api/A', init)
    init.method = 'PUT'
    init.body = bodyB
    init.signal = acB.signal
    sharedHeaders['x-req'] = 'B'
    const secondP = h.fakeWindow.fetch('/api/B', init)

    await h.flush()
    assert.equal(roadBRequests.length, 2, `${scenario}: both chunked string uploads must route to Road B`)
    assert.equal(
      dc.sent.filter((x) => typeof x === 'string').some((s) => JSON.parse(s).t === 'reqStart'),
      false,
      `${scenario}: must NOT send reqStart over Direct`,
    )
    if (scenario === 'delayed-hello') {
      const helloMsgs = dc.sent
        .filter((x) => typeof x === 'string')
        .map((s) => JSON.parse(s))
        .filter((m) => m.t === 'hello' && m.reqCancel === true)
      assert.equal(helloMsgs.length, 1, 'delayed-hello: client sends proactive hello once')
    }

    const reqA = roadBRequests.find((r) => r.url === '/api/A')
    const reqB = roadBRequests.find((r) => r.url === '/api/B')
    assert.ok(reqA && reqB)
    assert.equal(reqA.method, 'POST', `${scenario}: /api/A keeps original method`)
    assert.equal(reqA.body, bodyA, `${scenario}: /api/A must send body A, not mutated body B`)
    assert.equal(reqA.signal, acA.signal, `${scenario}: /api/A must keep signal A, not mutated signal B`)
    assert.deepEqual(reqA.headers, { 'x-req': 'A' }, `${scenario}: /api/A keeps snapshotted headers`)

    assert.equal(reqB.method, 'PUT', `${scenario}: /api/B uses updated method`)
    assert.equal(reqB.body, bodyB, `${scenario}: /api/B sends body B`)
    assert.equal(reqB.signal, acB.signal, `${scenario}: /api/B uses signal B`)
    assert.deepEqual(reqB.headers, { 'x-req': 'B' }, `${scenario}: /api/B uses updated headers`)

    // Aborting B must ONLY abort /api/B; /api/A must stay alive and resolve cleanly.
    acB.abort()
    await assert.rejects(() => secondP, (err) => err && err.name === 'AbortError', `${scenario}: /api/B aborts on b.abort()`)
    resolvers.get('/api/A')()
    const resA = await firstP
    assert.equal(await resA.text(), 'ok:/api/A', `${scenario}: /api/A must not be aborted by b.abort()`)
  }
})

test('direct-client.js (R4-M1): Road B RequestInit snapshot preserves prototype-inherited, non-enumerable, and getter credentials across old-bridge and delayed-hello', async () => {
  class GetterCredentialsInit {
    constructor(body, state) {
      this.method = 'POST'
      this.body = body
      this._state = state
    }
    get credentials() {
      return this._state.value
    }
  }

  for (const scenario of ['old-bridge', 'delayed-hello']) {
    const observed = new Map()
    const h = createDirectClientHarness({
      roadBResponder: (url, init) => {
        const req = new Request(`https://example.test${String(url)}`, init)
        observed.set(String(url), {
          rawCredentials: init ? init.credentials : undefined,
          resolvedCredentials: req.credentials,
          method: req.method,
        })
        return Promise.resolve({ ok: true, status: 200, text: async () => `ok:${String(url)}` })
      },
    })
    await h.boot()
    const dc = h.state.dcs[0]
    if (scenario === 'old-bridge') {
      dc.onmessage({ data: JSON.stringify({ t: 'hello', v: 2, binary: true }) })
    }
    dc.sent.length = 0

    // 1. Prototype-inherited credentials
    const protoInit = Object.assign(Object.create({ credentials: 'omit' }), {
      method: 'POST',
      body: 'P'.repeat(20000),
    })

    // 2. Non-enumerable own property credentials
    const nonEnumInit = {
      method: 'POST',
      body: 'N'.repeat(20000),
    }
    Object.defineProperty(nonEnumInit, 'credentials', {
      value: 'omit',
      enumerable: false,
      configurable: true,
    })

    // 3. Class prototype getter credentials (mutated after synchronous fetch call)
    const getterState = { value: 'omit' }
    const getterInit = new GetterCredentialsInit('G'.repeat(20000), getterState)

    const pProto = h.fakeWindow.fetch('/api/cred-proto', protoInit)
    const pNonEnum = h.fakeWindow.fetch('/api/cred-non-enum', nonEnumInit)
    const pGetter = h.fakeWindow.fetch('/api/cred-getter', getterInit)
    getterState.value = 'include'

    const [resProto, resNonEnum, resGetter] = await Promise.all([pProto, pNonEnum, pGetter])
    assert.equal(await resProto.text(), 'ok:/api/cred-proto')
    assert.equal(await resNonEnum.text(), 'ok:/api/cred-non-enum')
    assert.equal(await resGetter.text(), 'ok:/api/cred-getter')

    assert.equal(
      dc.sent.filter((x) => typeof x === 'string').some((s) => JSON.parse(s).t === 'reqStart'),
      false,
      `${scenario}: chunked uploads must route to Road B without sending reqStart`,
    )

    for (const [path, label] of [
      ['/api/cred-proto', 'prototype-inherited'],
      ['/api/cred-non-enum', 'non-enumerable own'],
      ['/api/cred-getter', 'class prototype getter'],
    ]) {
      const entry = observed.get(path)
      assert.ok(entry, `${scenario}: ${label} request must reach Road B`)
      assert.equal(entry.rawCredentials, 'omit', `${scenario}: ${label} init.credentials must remain omit`)
      assert.equal(
        entry.resolvedCredentials,
        'omit',
        `${scenario}: ${label} new Request(url, init).credentials must remain omit`,
      )
      assert.equal(entry.method, 'POST', `${scenario}: ${label} method preserved`)
    }
  }
})

test('HostedDirectBridge (M6): early 413 response cleans up unfinished reqInStreams, destroys proxyReq, ignores late reqChunk, and allows clean ID reuse', async () => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const received413Chunks = []
  const receivedEchoBodies = []
  let req413Closed = false

  const upstream = http.createServer((req, res) => {
    if (req.url === '/early-413') {
      req.on('data', (c) => received413Chunks.push(c.toString('utf8')))
      req.on('close', () => { req413Closed = true })
      req.socket.on('close', () => { req413Closed = true })
      res.writeHead(413, { 'Content-Type': 'text/plain', Connection: 'keep-alive' })
      res.end('too-large')
      return
    }
    if (req.url === '/echo') {
      const parts = []
      req.on('data', (c) => parts.push(c))
      req.on('end', () => {
        const body = Buffer.concat(parts).toString('utf8')
        receivedEchoBodies.push(body)
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end(`echo:${body}`)
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  class MockDc {
    constructor() { this.sent = []; this._open = true }
    getLabel() { return 'dsh-direct' }
    isOpen() { return this._open }
    onOpen(cb) { this._onOpen = cb }
    onClosed(cb) { this._onClosed = cb }
    onError(cb) { this._onError = cb }
    onMessage(cb) { this._onMessage = cb }
    sendMessage(msg) { this.sent.push(msg); return true }
    close() { this._open = false }
    emitMessage(msg) { this._onMessage?.(typeof msg === 'string' ? msg : JSON.stringify(msg)) }
  }

  let pcRef = null
  const mockNdc = {
    PeerConnection: class {
      constructor() { pcRef = this }
      onLocalDescription(cb) { this._onDesc = cb }
      onLocalCandidate() {}
      onGatheringStateChange(cb) { this._onGather = cb }
      onStateChange() {}
      onDataChannel(cb) { this._onDc = cb }
      emitDataChannel(dc) { this._onDc?.(dc) }
      setRemoteDescription() {
        queueMicrotask(() => {
          this._onDesc?.('v=0', 'answer')
          this._onGather?.('complete')
        })
      }
      addRemoteCandidate() {}
      close() {}
    },
  }

  const bridge = new HostedDirectBridge({ getTargetPort: () => upstreamPort, ndcModule: mockNdc })
  try {
    const sig = await bridge.handleSignal({ deviceId: 'dev-m6', offerSdp: 'v=0', candidates: [] })
    assert.equal(sig.ok, true)
    const dc = new MockDc()
    pcRef.emitDataChannel(dc)

    dc.emitMessage({ t: 'reqStart', id: 'u1', method: 'POST', path: '/early-413', headers: {} })
    dc.emitMessage({ t: 'reqChunk', id: 'u1', dataB64: Buffer.from('part-1').toString('base64') })
    await waitFor(
      () => dc.sent.some((s) => JSON.parse(s).t === 'resEnd' && JSON.parse(s).id === 'u1'),
      { timeoutMs: 2000, intervalMs: 5, label: 'early 413 resEnd received' },
    )
    await waitFor(() => req413Closed, { timeoutMs: 2000, intervalMs: 5, label: 'unfinished 413 upload closed' })

    // Late reqChunk for u1 must NOT be written to the old upstream request.
    dc.emitMessage({ t: 'reqChunk', id: 'u1', dataB64: Buffer.from('LATE-CHUNK').toString('base64') })
    dc.emitMessage({ t: 'reqEnd', id: 'u1' })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(received413Chunks.join('').includes('LATE-CHUNK'), false, 'late reqChunk must not reach old upstream request')

    // Reusing id='u1' for a new upload must succeed cleanly without interference.
    dc.sent.length = 0
    dc.emitMessage({ t: 'reqStart', id: 'u1', method: 'POST', path: '/echo', headers: {} })
    dc.emitMessage({ t: 'reqChunk', id: 'u1', dataB64: Buffer.from('fresh-body').toString('base64') })
    dc.emitMessage({ t: 'reqEnd', id: 'u1' })
    await waitFor(
      () => dc.sent.some((s) => JSON.parse(s).t === 'resEnd' && JSON.parse(s).id === 'u1'),
      { timeoutMs: 2000, intervalMs: 5, label: 'reused id u1 completed' },
    )
    const echoBody = dc.sent
      .map((s) => JSON.parse(s))
      .filter((m) => m.t === 'resChunk' && m.id === 'u1')
      .map((m) => Buffer.from(m.dataB64, 'base64').toString('utf8'))
      .join('')
    assert.equal(echoBody, 'echo:fresh-body')
    assert.deepEqual(receivedEchoBodies, ['fresh-body'])
  } finally {
    bridge.close()
    upstream.close()
  }
})

test('HostedDirectBridge + direct-client.js (M7): post-header upstream ECONNRESET emits single res + single resEnd(upstream-error) without 502, and client ignores duplicate res', async () => {
  const { HostedDirectBridge } = await import(DIRECT_URL)

  // 1. Bridge side: upstream writes 200 headers + partial chunk then abruptly resets socket.
  const upstream = http.createServer((req, res) => {
    if (req.url === '/reset-mid-stream') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' })
      res.write('partial-data')
      setTimeout(() => {
        req.socket.destroy(new Error('ECONNRESET'))
      }, 20)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  class MockDc {
    constructor() { this.sent = []; this._open = true }
    getLabel() { return 'dsh-direct' }
    isOpen() { return this._open }
    onOpen(cb) { this._onOpen = cb }
    onClosed(cb) { this._onClosed = cb }
    onError(cb) { this._onError = cb }
    onMessage(cb) { this._onMessage = cb }
    sendMessage(msg) { this.sent.push(msg); return true }
    close() { this._open = false }
    emitMessage(msg) { this._onMessage?.(typeof msg === 'string' ? msg : JSON.stringify(msg)) }
  }

  let pcRef = null
  const mockNdc = {
    PeerConnection: class {
      constructor() { pcRef = this }
      onLocalDescription(cb) { this._onDesc = cb }
      onLocalCandidate() {}
      onGatheringStateChange(cb) { this._onGather = cb }
      onStateChange() {}
      onDataChannel(cb) { this._onDc = cb }
      emitDataChannel(dc) { this._onDc?.(dc) }
      setRemoteDescription() {
        queueMicrotask(() => {
          this._onDesc?.('v=0', 'answer')
          this._onGather?.('complete')
        })
      }
      addRemoteCandidate() {}
      close() {}
    },
  }

  const bridge = new HostedDirectBridge({ getTargetPort: () => upstreamPort, ndcModule: mockNdc })
  try {
    const sig = await bridge.handleSignal({ deviceId: 'dev-m7', offerSdp: 'v=0', candidates: [] })
    assert.equal(sig.ok, true)
    const dc = new MockDc()
    pcRef.emitDataChannel(dc)

    dc.emitMessage({ t: 'req', id: 'r-reset', method: 'GET', path: '/reset-mid-stream', headers: {} })
    await waitFor(
      () => dc.sent.some((s) => JSON.parse(s).t === 'resEnd' && JSON.parse(s).id === 'r-reset'),
      { timeoutMs: 2000, intervalMs: 5, label: 'reset-mid-stream resEnd received' },
    )
    // Wait extra time to verify no duplicate res(502) or duplicate resEnd arrives.
    await new Promise((r) => setTimeout(r, 40))

    const msgs = dc.sent.map((s) => JSON.parse(s)).filter((m) => m.id === 'r-reset')
    const resFrames = msgs.filter((m) => m.t === 'res')
    const resEndFrames = msgs.filter((m) => m.t === 'resEnd')
    assert.equal(resFrames.length, 1, 'must emit at most one res header frame')
    assert.equal(resFrames[0].status, 200, 'original 200 header preserved, no duplicate 502')
    assert.equal(resEndFrames.length, 1, 'must emit at most one resEnd terminal frame')
    assert.equal(resEndFrames[0].error, 'upstream-error')
  } finally {
    bridge.close()
    upstream.close()
  }

  // 2. Client side: duplicate res(502) after res(200) must be ignored so original reader still terminates cleanly.
  {
    const h = createDirectClientHarness()
    await h.boot()
    const dc = h.state.dcs[0]
    const ac = new AbortController()
    const reqP = h.fakeWindow.fetch('/api/dup-res', { signal: ac.signal })
    await h.flush()
    const reqId = JSON.parse(dc.sent[0]).id

    dc.onmessage({ data: JSON.stringify({ t: 'res', id: reqId, status: 200, headers: {} }) })
    const res = await reqP
    const reader = res.body.getReader()
    dc.onmessage({ data: JSON.stringify({ t: 'resChunk', id: reqId, dataB64: Buffer.from('ok-part').toString('base64') }) })
    const first = await reader.read()
    assert.equal(Buffer.from(first.value).toString('utf8'), 'ok-part')

    // Inject synthetic duplicate res(502) followed by resEnd(upstream-error).
    dc.onmessage({ data: JSON.stringify({ t: 'res', id: reqId, status: 502, headers: {} }) })
    const nextReadP = reader.read()
    dc.onmessage({ data: JSON.stringify({ t: 'resEnd', id: reqId, error: 'upstream-error' }) })
    await assert.rejects(
      () => nextReadP,
      /upstream-error/,
      'original reader must receive resEnd error instead of hanging after duplicate res(502)',
    )
  }
})

test('HostedDirectBridge telemetry overhaul: slow STUN + open DC stays silent, post-open disconnect emits webrtc_dc_disconnected, and hosted_webrtc metrics cover connected/failed', async (t) => {
  const { HostedDirectBridge } = await import(DIRECT_URL)
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  cleanup.add(() => t.mock.timers.reset())

  const errors = []
  const metrics = []
  const harness = createMockNdcHarness()
  const BasePeerConnection = harness.ndc.PeerConnection
  harness.ndc.PeerConnection = class extends BasePeerConnection {
    setRemoteDescription(sdp, type) {
      this.remoteDescription = { sdp, type }
      queueMicrotask(() => {
        if (this.closed) return
        this._onLocalDescription?.('v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n', 'answer')
        this._onLocalCandidate?.('candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host', '0')
        // Never emit gathering 'complete' so gatherTimedOut=true with answerSdp !== null.
      })
    }
  }

  const bridge = new HostedDirectBridge({
    getTargetPort: () => 3080,
    gatherTimeoutMs: 40,
    handshakeTimeoutMs: 200,
    disconnectGraceMs: 120,
    loadNdc: async () => harness.ndc,
    onTelemetryError: (ev) => errors.push(ev.errorCode),
    onTelemetryMetric: (ev) => metrics.push(ev),
  })
  cleanup.add(() => bridge.close())

  // 1. Slow STUN (gatherTimedOut) followed by DataChannel open -> ZERO errors, metric=connected.
  //    Then post-open disconnect grace timeout -> webrtc_dc_disconnected (NOT webrtc_ice_timeout), no failed metric.
  const res1 = await signalAndDrain(bridge, { deviceId: 'dev-slow-ok', offerSdp: 'v=0' }, t)
  assert.equal(res1.ok, true)
  assert.deepEqual(errors, [], 'gatherTimedOut with answer must not emit webrtc_ice_timeout prematurely')
  const pc1 = harness.peers[0]
  pc1.emitDataChannel(new harness.MockDc('dsh-direct', true))
  await flushMicrotasks()
  assert.deepEqual(errors, [])
  assert.deepEqual(metrics, [{ metricKey: 'hosted_webrtc', dimension: 'connected' }])

  pc1.emitState('disconnected')
  await flushMicrotasks()
  t.mock.timers.tick(130)
  await flushMicrotasks()
  assert.deepEqual(errors, ['webrtc_dc_disconnected'])
  assert.deepEqual(metrics, [{ metricKey: 'hosted_webrtc', dimension: 'connected' }], 'opened session never flips metric to failed')
  errors.length = 0
  metrics.length = 0

  // 2. Slow STUN (gatherTimedOut) where DC NEVER opens and handshake times out -> webrtc_ice_timeout + metric=failed.
  const res2 = await signalAndDrain(bridge, { deviceId: 'dev-slow-fail', offerSdp: 'v=0' }, t)
  assert.equal(res2.ok, true)
  t.mock.timers.tick(210)
  await flushMicrotasks()
  assert.deepEqual(errors, ['webrtc_ice_timeout'])
  assert.deepEqual(metrics, [{ metricKey: 'hosted_webrtc', dimension: 'failed' }])
  errors.length = 0
  metrics.length = 0

  // 3. Disconnect grace timeout BEFORE DC ever opened -> webrtc_ice_timeout + metric=failed.
  const res3 = await signalAndDrain(bridge, { deviceId: 'dev-preopen-disc', offerSdp: 'v=0' }, t)
  assert.equal(res3.ok, true)
  const pc3 = harness.peers[2]
  pc3.emitState('disconnected')
  await flushMicrotasks()
  t.mock.timers.tick(130)
  await flushMicrotasks()
  assert.deepEqual(errors, ['webrtc_ice_timeout'])
  assert.deepEqual(metrics, [{ metricKey: 'hosted_webrtc', dimension: 'failed' }])
  errors.length = 0
  metrics.length = 0

  // 4. DataChannel onError BEFORE DC ever opened -> webrtc_dc_error + metric=failed.
  const res4 = await signalAndDrain(bridge, { deviceId: 'dev-preopen-dcerr', offerSdp: 'v=0' }, t)
  assert.equal(res4.ok, true)
  const pc4 = harness.peers[3]
  const dc4 = new harness.MockDc('dsh-direct', false)
  pc4.emitDataChannel(dc4)
  dc4.emitError('sctp-reset')
  await flushMicrotasks()
  assert.deepEqual(errors, ['webrtc_dc_error'])
  assert.deepEqual(metrics, [{ metricKey: 'hosted_webrtc', dimension: 'failed' }])
})
