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
const { pairDevice, request, startGateway } = require('./util.cjs')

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

test('HostedSpliceClient: relay path uses the signed 7-segment preface and rejects invalid relay ids', async () => {
  const proto = await import(PROTO_URL)
  const { HostedSpliceClient } = await import(SPLICE_URL)
  const secret = crypto.randomBytes(32).toString('hex')
  const routeId = '0123456789abcdef'
  const connId = 'conn-12345678'
  const base = {
    v: 1,
    routeId,
    generation: 2,
    connId,
    sni: `d-${routeId}.example.test`,
    clientIp: '198.51.100.27'
  }
  const parsed = proto.parseOpenPayload(proto.encodeOpenPayload({
    ...base,
    ingressRelayId: 'tw-1',
    homeRelayId: 'sj-1'
  }))
  assert.equal(parsed?.meta?.ingressRelayId, 'tw-1')
  assert.equal(parsed?.meta?.homeRelayId, 'sj-1')
  for (const len of [1, 32, 33, 48]) {
    const id = 'r'.repeat(len - 1) + '1'
    const valid = proto.parseOpenPayload(proto.encodeOpenPayload({
      ...base,
      ingressRelayId: id,
      homeRelayId: id
    }))
    assert.equal(valid?.meta?.ingressRelayId, id, `relay id length ${len} must be valid`)
    assert.equal(valid?.meta?.homeRelayId, id, `home relay id length ${len} must be valid`)
  }
  for (const bad of ['', '-tw', 'tw_1', '../x', 'a'.repeat(49), 'TW', 'ABC123', 'Tw-1', 'tw-1 ', 'TW 1']) {
    assert.equal(
      proto.parseOpenPayload(proto.encodeOpenPayload({ ...base, ingressRelayId: bad })),
      null,
      `invalid ingress relay id must be rejected: ${JSON.stringify(bad)}`
    )
    assert.equal(
      proto.parseOpenPayload(proto.encodeOpenPayload({ ...base, homeRelayId: bad })),
      null,
      `invalid home relay id must be rejected: ${JSON.stringify(bad)}`
    )
  }

  async function capturePreface(meta) {
    let resolveLine
    const linePromise = new Promise((resolve) => { resolveLine = resolve })
    const server = net.createServer((sock) => {
      let buf = ''
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        const nl = buf.indexOf('\n')
        if (nl >= 0) {
          resolveLine(buf.slice(0, nl))
          sock.destroy()
        }
      })
      sock.on('error', () => {})
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const splice = new HostedSpliceClient({
      getHostedPort: () => port,
      getHostedSecret: () => secret,
      sendFrame: () => true
    })
    const connHash = proto.fnv1a32(connId)
    splice.handleFrame(proto.encodeHostedFrame(
      proto.HostedFrameType.OPEN,
      connHash,
      proto.HOSTED_DEFAULT_WINDOW_BYTES,
      proto.encodeOpenPayload(meta)
    ))
    const timeout = new Promise((resolve) => setTimeout(() => resolve(''), 1500))
    const line = await Promise.race([linePromise, timeout])
    splice.reset()
    await new Promise((resolve) => server.close(resolve))
    return line
  }

  const both = await capturePreface({ ...base, ingressRelayId: 'tw-1', homeRelayId: 'sj-1' })
  const bothSig = crypto.createHmac('sha256', secret)
    .update(`${routeId}|2|198.51.100.27|tw-1|sj-1`).digest('hex')
  assert.equal(both, `ZRH1 ${routeId} 2 198.51.100.27 tw-1 sj-1 ${bothSig}`)

  const ingressOnly = await capturePreface({ ...base, ingressRelayId: 'tw-1' })
  const ingressSig = crypto.createHmac('sha256', secret)
    .update(`${routeId}|2|198.51.100.27|tw-1|-`).digest('hex')
  assert.equal(ingressOnly, `ZRH1 ${routeId} 2 198.51.100.27 tw-1 - ${ingressSig}`)

  const plain = await capturePreface({ ...base, transport: 'plain-http', homeRelayId: 'sj-1' })
  const plainSig = crypto.createHmac('sha256', secret)
    .update(`${routeId}|2|198.51.100.27|-|sj-1`).digest('hex')
  assert.equal(plain, `ZRH1P ${routeId} 2 198.51.100.27 - sj-1 ${plainSig}`)

  const legacy = await capturePreface({ ...base })
  const legacySig = crypto.createHmac('sha256', secret)
    .update(`${routeId}|2|198.51.100.27`).digest('hex')
  assert.equal(legacy, `ZRH1 ${routeId} 2 198.51.100.27 ${legacySig}`)
})

test('hosted relay meta: 7-segment ZRH1 preface attaches relay path on H1/H2, keeps 5-segment compat, and emits Server-Timing + boot debug context', async () => {
  const hostedSecret = crypto.randomBytes(32).toString('hex')
  const routeId = 'fedcba9876543210'
  const fqdn = `d-${routeId}.example.test`
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-relay-path-'))
  const certInfo = makeTestCert(tempDir, fqdn)
  const page = '<!doctype html><html><head><base href="/"><script type="module" src="/assets/index-Abc12345.js"></script></head><body><div id="root"></div></body></html>'
  const upstream = http.createServer((req, res) => {
    if (req.url === '/assets/index-Abc12345.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
      res.end('console.log(1)')
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(page)
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstream.address().port
  const gw = startGateway(0, upstreamPort, {
    LAN_GATE_HOSTED_SECRET: hostedSecret,
    LAN_GATE_HOSTED_PORT: '0',
    LAN_GATE_HOSTED_ROUTE_ID: routeId
  })
  function preface(tag, ingress, home, generation, ip, secret, signedOverride) {
    const signed = signedOverride || `${routeId}|${generation}|${ip}|${ingress}|${home}`
    const sig = crypto.createHmac('sha256', secret).update(signed).digest('hex')
    return `${tag} ${routeId} ${generation} ${ip} ${ingress} ${home} ${sig}\n`
  }
  function preface5(tag, generation, ip) {
    const sig = crypto.createHmac('sha256', hostedSecret).update(`${routeId}|${generation}|${ip}`).digest('hex')
    return `${tag} ${routeId} ${generation} ${ip} ${sig}\n`
  }
  async function openTls(hostedPort, line, alpn) {
    const raw = await new Promise((resolve, reject) => {
      const sock = net.connect(hostedPort, '127.0.0.1', () => { sock.write(line); resolve(sock) })
      sock.once('error', reject)
    })
    const tlsSock = tls.connect({ socket: raw, servername: fqdn, ca: certInfo.certPem, ALPNProtocols: [alpn] })
    await new Promise((resolve, reject) => {
      tlsSock.once('secureConnect', resolve)
      tlsSock.once('error', reject)
    })
    return tlsSock
  }
  function waitClose(sock, timeoutMs = 2000) {
    return new Promise((resolve) => {
      let done = false
      const finish = (closed) => { if (done) return; done = true; clearTimeout(timer); resolve(closed) }
      const timer = setTimeout(() => finish(false), timeoutMs)
      sock.once('close', () => finish(true))
      sock.once('end', () => finish(true))
      sock.once('error', () => finish(true))
    })
  }
  function h1Request(hostedPort, line, cookie) {
    return openTls(hostedPort, line, 'http/1.1').then((sock) => new Promise((resolve, reject) => {
      const chunks = []
      sock.on('data', (chunk) => chunks.push(chunk))
      sock.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const split = raw.indexOf('\r\n\r\n')
        const head = raw.slice(0, split).split('\r\n')
        const headers = {}
        for (let i = 1; i < head.length; i++) {
          const idx = head[i].indexOf(':')
          if (idx > 0) headers[head[i].slice(0, idx).trim().toLowerCase()] = head[i].slice(idx + 1).trim()
        }
        resolve({ status: Number((head[0] || '').split(' ')[1] || 0), headers, body: raw.slice(split + 4) })
      })
      sock.on('error', reject)
      sock.write(`GET / HTTP/1.1\r\nHost: ${fqdn}\r\nCookie: ${cookie}\r\nAccept: text/html\r\nAccept-Language: zh-CN\r\nConnection: close\r\n\r\n`)
    }))
  }
  function h2Request(hostedPort, line, cookie, lang) {
    return openTls(hostedPort, line, 'h2').then(async (tlsSock) => {
      const client = http2.connect(`https://${fqdn}`, { createConnection: () => tlsSock })
      try {
        return await new Promise((resolve, reject) => {
          const req = client.request({ ':method': 'GET', ':path': '/', cookie, accept: 'text/html', 'accept-language': lang })
          let headers = {}
          const chunks = []
          req.on('response', (h) => { headers = h })
          req.on('data', (c) => chunks.push(c))
          req.on('end', () => resolve({ status: headers[':status'], headers, body: Buffer.concat(chunks).toString('utf8') }))
          req.on('error', reject)
          req.end()
        })
      } finally {
        client.close()
      }
    })
  }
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
    const paired = await pairDevice(gw.port, 'RelayPhone')
    const cookie = paired.cookie
    const line7 = preface('ZRH1', 'tw-1', 'sj-1', 1, '198.51.100.44', hostedSecret)

    const viaH1 = await h1Request(hostedPort, line7, cookie)
    assert.equal(viaH1.status, 200)
    assert.equal(viaH1.headers['server-timing'], 'zr-edge;desc="tw-1", zr-home;desc="sj-1", zr-path;desc="hosted"')
    assert.match(viaH1.body, /data-zr-path="hosted"/)
    assert.match(viaH1.body, /data-zr-edge="tw-1"/)
    assert.match(viaH1.body, /data-zr-home="sj-1"/)
    assert.doesNotMatch(viaH1.body, /id="dsh-zen-boot-debug"/)

    const viaH2 = await h2Request(hostedPort, line7, cookie, 'en')
    assert.equal(viaH2.status, 200)
    assert.ok(String(viaH2.headers['server-timing']).includes('zr-edge;desc="tw-1", zr-home;desc="sj-1", zr-path;desc="hosted"'))
    assert.match(viaH2.body, /data-zr-edge="tw-1"/)
    assert.doesNotMatch(viaH2.body, /id="dsh-zen-boot-debug"/)

    const legacyH2 = await h2Request(hostedPort, preface5('ZRH1', 1, '198.51.100.44'), cookie, 'en')
    assert.equal(legacyH2.status, 200)
    assert.equal(legacyH2.headers['server-timing'], 'zr-path;desc="hosted"')
    const legacyBootTag = (legacyH2.body.match(/<div id="dsh-zen-boot"[^>]*>/) || [''])[0]
    assert.match(legacyBootTag, /data-zr-path="hosted"/)
    assert.doesNotMatch(legacyBootTag, /data-zr-edge|data-zr-home/)
    assert.doesNotMatch(legacyH2.body, /id="dsh-zen-boot-debug"/)

    const lan = await request(gw.port, { path: '/', headers: { accept: 'text/html', 'accept-language': 'en' } })
    assert.equal(lan.status, 200)
    assert.equal(lan.headers['server-timing'], 'zr-path;desc="lan"')
    assert.match(lan.body, /data-zr-path="lan"/)
    assert.doesNotMatch(lan.body, /id="dsh-zen-boot-debug"/)

    const badRole = preface('ZRH1', 'tw_1', 'sj-1', 1, '198.51.100.44', hostedSecret, `${routeId}|1|198.51.100.44|tw_1|sj-1`)
    const badRoleSock = await new Promise((resolve, reject) => {
      const s = net.connect(hostedPort, '127.0.0.1', () => { s.write(badRole); resolve(s) })
      s.once('error', reject)
    })
    assert.equal(await waitClose(badRoleSock), true, 'an invalid relay id prefix is rejected')
    const badSig = preface('ZRH1', 'tw-1', 'sj-1', 1, '198.51.100.44', hostedSecret, `${routeId}|1|198.51.100.44|tw-1|other`)
    const badSigSock = await new Promise((resolve, reject) => {
      const s = net.connect(hostedPort, '127.0.0.1', () => { s.write(badSig); resolve(s) })
      s.once('error', reject)
    })
    assert.equal(await waitClose(badSigSock), true, 'a signature over different relay ids is rejected')
  } finally {
    try { gw.child.kill('SIGTERM') } catch {}
    await new Promise((r) => gw.child.exitCode !== null ? r() : gw.child.once('exit', r))
    upstream.closeAllConnections?.()
    upstream.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
    fs.rmSync(gw.home, { recursive: true, force: true })
  }
})

test('HostedSpliceClient telemetry: emits hosted_splice_failed on loopback socket error and stays silent on 5m idle timeout', async () => {
  const proto = await import(PROTO_URL)
  const { HostedSpliceClient } = await import(SPLICE_URL)
  const secret = crypto.randomBytes(32).toString('hex')
  const openMeta = {
    v: 1,
    routeId: '0123456789abcdef',
    generation: 1,
    connId: 'conn-tele-1',
    sni: 'd-0123456789abcdef.example.test',
    clientIp: '198.51.100.30',
  }

  // 1. Loopback socket error (connecting to a closed port) -> emits hosted_splice_failed.
  const closedServer = net.createServer()
  await new Promise((r) => closedServer.listen(0, '127.0.0.1', r))
  const deadPort = closedServer.address().port
  await new Promise((r) => closedServer.close(r))

  const telemetryErrors = []
  const spliceErr = new HostedSpliceClient({
    getHostedPort: () => deadPort,
    getHostedSecret: () => secret,
    sendFrame: () => true,
    onTelemetryError: (ev) => telemetryErrors.push(ev),
  })
  spliceErr.handleFrame(proto.encodeHostedFrame(
    proto.HostedFrameType.OPEN,
    proto.fnv1a32('conn-err'),
    proto.HOSTED_DEFAULT_WINDOW_BYTES,
    proto.encodeOpenPayload(openMeta),
  ))
  const deadline = Date.now() + 2000
  while (telemetryErrors.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.deepEqual(telemetryErrors, [{ subsystem: 'hosted_pwa', errorCode: 'hosted_splice_failed' }])
  spliceErr.reset()

  // 2. Normal 5-minute loopback idle timeout -> closes stream with log, emits ZERO telemetry errors.
  const idleErrors = []
  const idleLogs = []
  const liveSockets = []
  const liveServer = net.createServer((sock) => {
    liveSockets.push(sock)
    sock.resume()
  })
  await new Promise((r) => liveServer.listen(0, '127.0.0.1', r))
  const livePort = liveServer.address().port
  const origSetTimeout = net.Socket.prototype.setTimeout
  let capturedIdleCallback = null
  net.Socket.prototype.setTimeout = function patchedSetTimeout(msecs, cb) {
    if (msecs === 5 * 60_000 && typeof cb === 'function') {
      capturedIdleCallback = cb
      return this
    }
    return origSetTimeout.call(this, msecs, cb)
  }
  try {
    const spliceIdle = new HostedSpliceClient({
      getHostedPort: () => livePort,
      getHostedSecret: () => secret,
      sendFrame: () => true,
      onLog: (m) => idleLogs.push(m),
      onTelemetryError: (ev) => idleErrors.push(ev),
    })
    spliceIdle.handleFrame(proto.encodeHostedFrame(
      proto.HostedFrameType.OPEN,
      proto.fnv1a32('conn-idle'),
      proto.HOSTED_DEFAULT_WINDOW_BYTES,
      proto.encodeOpenPayload(openMeta),
    ))
    const waitConn = Date.now() + 2000
    while (capturedIdleCallback === null && Date.now() < waitConn) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.ok(typeof capturedIdleCallback === 'function', 'expected 5m idle timeout handler')
    capturedIdleCallback()
    assert.ok(idleLogs.some((l) => l.includes('idle timeout')))
    assert.deepEqual(idleErrors, [], 'normal loopback idle timeout must not emit hosted_splice_failed')
    spliceIdle.reset()
  } finally {
    net.Socket.prototype.setTimeout = origSetTimeout
    for (const s of liveSockets) s.destroy()
    await new Promise((r) => liveServer.close(r))
  }
})
