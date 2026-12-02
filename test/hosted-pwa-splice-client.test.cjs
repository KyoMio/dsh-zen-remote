'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const http2 = require('node:http2')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const tls = require('node:tls')
const { pathToFileURL } = require('node:url')
const { freePort, request, startGateway } = require('./util.cjs')

const PROTO_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'protocol.js')).href
const SPLICE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'splice-client.js')).href

function makeTestCert(dir, cn) {
  const keyPath = path.join(dir, 'leaf.key.pem')
  const certPath = path.join(dir, 'leaf.cert.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '2', '-nodes',
    '-subj', `/CN=${cn}`, '-addext', `subjectAltName=DNS:${cn}`
  ], { stdio: 'ignore' })
  return {
    keyPem: fs.readFileSync(keyPath, 'utf8'),
    certPem: fs.readFileSync(certPath, 'utf8')
  }
}

test('HostedSpliceClient: 0x5A48 sliding window, 1.2 MiB H2 payload with <=32 KiB frames, and 32-stream RST cap', async () => {
  const proto = await import(PROTO_URL)
  const { HostedSpliceClient } = await import(SPLICE_URL)

  const upstreamPort = await freePort()
  const proxyPort = await freePort()
  const hostedSecret = crypto.randomBytes(32).toString('hex')
  const routeId = 'fedcba9876543210'
  const fqdn = `d-${routeId}.example.test`
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-splice-cli-'))
  const certInfo = makeTestCert(tempDir, fqdn)
  const bigBody = crypto.randomBytes(1200 * 1024).toString('base64') // ~1.6 MB

  const upstream = http.createServer((req, res) => {
    if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(bigBody)
      return
    }
    if (req.url === '/echo' && req.method === 'POST') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ received: Buffer.concat(chunks).length }))
      })
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<!doctype html><html><body>ok</body></html>')
  })
  await new Promise((r) => upstream.listen(upstreamPort, '127.0.0.1', r))

  const gw = startGateway(proxyPort, upstreamPort, {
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
    assert.ok(hostedPort > 0)

    const reload = await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: { keyPem: certInfo.keyPem, certPem: certInfo.certPem, routeId }
    })
    assert.equal(reload.status, 200)

    const tRes = await request(gw.port, { method: 'POST', path: '/lan-gate/hosted/preapproved-ticket', body: { name: 'SplicePhone' } })
    const { ticket } = JSON.parse(tRes.body)

    const frameStats = { maxBytes: 0, creditsFromDesktop: 0, creditsFromEdge: 0, rsts: 0, openOks: 0 }
    const edgeSockets = new Map() // connHash -> { socket, unackedRecv, openAcked, sendCredit, pendingOut }

    const splice = new HostedSpliceClient({
      getHostedPort: () => hostedPort,
      getHostedSecret: () => hostedSecret,
      sendFrame: (frame) => {
        frameStats.maxBytes = Math.max(frameStats.maxBytes, frame.length)
        const f = proto.decodeHostedFrame(frame)
        assert.ok(f, 'outbound 0x5A48 frame must decode cleanly')
        const st = edgeSockets.get(f.connHash)
        if (f.type === proto.HostedFrameType.RST) {
          frameStats.rsts += 1
          if (st) { edgeSockets.delete(f.connHash); st.socket.destroy() }
          return true
        }
        if (!st) return true
        if (f.type === proto.HostedFrameType.OPEN_OK) {
          frameStats.openOks += 1
          st.openAcked = true
          st.sendCredit = f.streamSeq
          flushEdgeOut(st)
        } else if (f.type === proto.HostedFrameType.CREDIT) {
          frameStats.creditsFromDesktop += 1
          st.sendCredit += f.streamSeq
          flushEdgeOut(st)
        } else if (f.type === proto.HostedFrameType.DATA) {
          st.socket.write(f.payload)
          st.unackedRecv += f.payload.length
          if (st.unackedRecv >= 256 * 1024) {
            const delta = st.unackedRecv
            st.unackedRecv = 0
            frameStats.creditsFromEdge += 1
            splice.handleFrame(proto.encodeHostedFrame(proto.HostedFrameType.CREDIT, f.connHash, delta))
          }
        } else if (f.type === proto.HostedFrameType.FIN) {
          st.socket.end()
        }
        return true
      }
    })

    function flushEdgeOut(st) {
      if (!st.openAcked) return
      while (st.pendingOut.length > 0 && st.sendCredit > 0) {
        const head = st.pendingOut[0]
        const n = Math.min(head.length, proto.HOSTED_MAX_PAYLOAD_BYTES, st.sendCredit)
        const slice = head.subarray(0, n)
        if (n === head.length) st.pendingOut.shift()
        else st.pendingOut[0] = head.subarray(n)
        st.sendCredit -= slice.length
        const df = proto.encodeHostedFrame(proto.HostedFrameType.DATA, st.connHash, st.seq++, slice)
        frameStats.maxBytes = Math.max(frameStats.maxBytes, df.length)
        splice.handleFrame(df)
      }
    }

    // Bridge local TCP acceptor acting like edge-splice turning raw TLS into 0x5A48 frames.
    const edgeProxy = net.createServer((sock) => {
      const connId = crypto.randomUUID()
      const connHash = proto.fnv1a32(connId)
      const st = { connHash, socket: sock, openAcked: false, sendCredit: 0, pendingOut: [], unackedRecv: 0, seq: 1 }
      edgeSockets.set(connHash, st)
      const openPayload = proto.encodeOpenPayload({
        v: 1,
        routeId,
        generation: 1,
        connId,
        sni: fqdn,
        clientIp: '198.51.100.22'
      })
      splice.handleFrame(proto.encodeHostedFrame(proto.HostedFrameType.OPEN, connHash, proto.HOSTED_DEFAULT_WINDOW_BYTES, openPayload))
      sock.on('data', (chunk) => {
        st.pendingOut.push(chunk)
        flushEdgeOut(st)
      })
      sock.on('end', () => {
        splice.handleFrame(proto.encodeHostedFrame(proto.HostedFrameType.FIN, connHash, st.seq++))
      })
      sock.on('close', () => edgeSockets.delete(connHash))
    })
    await new Promise((r) => edgeProxy.listen(0, '127.0.0.1', r))
    const edgePort = edgeProxy.address().port

    try {
      const h2Client = http2.connect(`https://${fqdn}`, {
        createConnection: () => tls.connect({ host: '127.0.0.1', port: edgePort, servername: fqdn, ca: certInfo.certPem, ALPNProtocols: ['h2'] })
      })
      try {
        const redeem = await new Promise((resolve, reject) => {
          const r = h2Client.request({ ':method': 'GET', ':path': `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticket)}` })
          let hdrs = {}
          r.on('response', (h) => { hdrs = h })
          r.resume()
          r.on('end', () => resolve(hdrs))
          r.on('error', reject)
        })
        assert.equal(redeem[':status'], 303)
        const cookie = String(redeem['set-cookie'][0]).split(';')[0]

        const bigRes = await new Promise((resolve, reject) => {
          const r = h2Client.request({ ':method': 'GET', ':path': '/big', cookie })
          const chunks = []
          let status = 0
          r.on('response', (h) => { status = h[':status'] })
          r.on('data', (c) => chunks.push(c))
          r.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }))
          r.on('error', reject)
        })
        assert.equal(bigRes.status, 200)
        assert.equal(bigRes.body, bigBody)

        // Upload >700 KiB POST body to exercise desktop->edge CREDIT replenishment as well.
        const postPayload = crypto.randomBytes(700 * 1024)
        const postRes = await new Promise((resolve, reject) => {
          const r = h2Client.request({
            ':method': 'POST',
            ':path': '/echo',
            'content-type': 'application/octet-stream',
            cookie
          })
          const chunks = []
          let status = 0
          r.on('response', (h) => { status = h[':status'] })
          r.on('data', (c) => chunks.push(c))
          r.on('end', () => resolve({ status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
          r.on('error', reject)
          r.end(postPayload)
        })
        assert.equal(postRes.status, 200)
        assert.equal(postRes.body.received, postPayload.length)

        assert.ok(frameStats.maxBytes <= 32784, `Frame exceeded 32784 limit: ${frameStats.maxBytes}`)
        assert.ok(frameStats.openOks >= 1)
        assert.ok(frameStats.creditsFromDesktop >= 1, `Expected desktop->edge CREDIT frames on 700KB upload, got ${frameStats.creditsFromDesktop}`)
        assert.ok(frameStats.creditsFromEdge >= 2, `Expected edge->desktop CREDIT frames on 1.6MB download, got ${frameStats.creditsFromEdge}`)
      } finally {
        h2Client.close()
      }

      // Test 32-stream limit -> 33rd OPEN receives RST immediately.
      splice.reset()
      edgeSockets.clear()
      frameStats.rsts = 0
      const openPayload = proto.encodeOpenPayload({
        v: 1,
        routeId,
        generation: 1,
        connId: crypto.randomUUID(),
        sni: fqdn,
        clientIp: '198.51.100.22'
      })
      for (let i = 1; i <= 32; i++) {
        splice.handleFrame(proto.encodeHostedFrame(proto.HostedFrameType.OPEN, 1000 + i, proto.HOSTED_DEFAULT_WINDOW_BYTES, openPayload))
      }
      assert.equal(splice.activeStreamCount, 32)
      splice.handleFrame(proto.encodeHostedFrame(proto.HostedFrameType.OPEN, 9999, proto.HOSTED_DEFAULT_WINDOW_BYTES, openPayload))
      assert.equal(frameStats.rsts, 1)
      splice.reset()
      assert.equal(splice.activeStreamCount, 0)
    } finally {
      edgeProxy.close()
    }
  } finally {
    try { gw.child.kill('SIGTERM') } catch {}
    await new Promise((r) => gw.child.exitCode !== null ? r() : gw.child.once('exit', r))
    upstream.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
    fs.rmSync(gw.home, { recursive: true, force: true })
  }
})
