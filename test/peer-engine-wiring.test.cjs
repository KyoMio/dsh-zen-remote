'use strict'

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const dgram = require('node:dgram')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const { createPeerEngine } = require('../lib/peer/engine.js')
const { generatePeerIdentity } = require('../lib/peer/crypto.js')
const { WsClient } = require('../lib/peer/ws-client.js')
const { writePeerNetwork } = require('../lib/state-store.js')

function makeTempStateFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-wiring-test-'))
  return {
    stateFile: path.join(dir, 'state.json'),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    },
  }
}

function makeFakeClock(initialNow = 10_000) {
  let now = initialNow
  let nextId = 1
  const timers = new Map()
  const hooks = { onClear: null }
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++
      timers.set(id, { fn, ms, due: now + ms })
      return id
    },
    clearTimeout(id) {
      const entry = timers.get(id)
      if (entry !== undefined) {
        timers.delete(id)
        hooks.onClear?.(id, entry)
      }
    },
    pendingCount: () => timers.size,
    advance(ms) {
      now += ms
      while (true) {
        let nextKey = null
        let nextEntry = null
        for (const [k, v] of timers.entries()) {
          if (v.due <= now && (nextEntry === null || v.due < nextEntry.due)) {
            nextKey = k
            nextEntry = v
          }
        }
        if (nextKey === null) break
        timers.delete(nextKey)
        nextEntry.fn()
      }
    },
    setOnClear(fn) { hooks.onClear = fn },
  }
}

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
  }
  const hdr = Buffer.alloc(4)
  hdr[0] = 0x81
  hdr[1] = 126
  hdr.writeUInt16BE(payload.length, 2)
  return Buffer.concat([hdr, payload])
}

function decodeWsClientFrames(buf, onText) {
  let off = 0
  while (off + 2 <= buf.length) {
    const b0 = buf[off]
    const b1 = buf[off + 1]
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f
    let hdrLen = 2
    if (len === 126) {
      if (off + 4 > buf.length) break
      len = buf.readUInt16BE(off + 2)
      hdrLen = 4
    } else if (len === 127) {
      if (off + 10 > buf.length) break
      len = Number(buf.readBigUInt64BE(off + 2))
      hdrLen = 10
    }
    const maskLen = masked ? 4 : 0
    if (off + hdrLen + maskLen + len > buf.length) break
    const payload = Buffer.from(buf.subarray(off + hdrLen + maskLen, off + hdrLen + maskLen + len))
    if (masked) {
      const mask = buf.subarray(off + hdrLen, off + hdrLen + 4)
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
    }
    off += hdrLen + maskLen + len
    if (opcode === 0x1) onText(payload.toString('utf8'))
  }
  return buf.subarray(off)
}

async function startMockGateway() {
  const sockets = new Set()
  const received = []
  let activeSocket = null
  const waiters = []

  const notify = () => {
    while (waiters.length > 0) {
      const { pred, resolve } = waiters[0]
      if (!pred()) break
      waiters.shift()
      resolve()
    }
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    sockets.add(socket)
    activeSocket = socket
    let pending = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      pending = decodeWsClientFrames(Buffer.concat([pending, chunk]), (text) => {
        try {
          received.push(JSON.parse(text))
          notify()
        } catch {}
      })
    })
    socket.on('close', () => { sockets.delete(socket) })
    socket.on('error', () => {})
    notify()
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    port,
    wsUrl: `ws://127.0.0.1:${port}`,
    httpOrigin: `http://127.0.0.1:${port}`,
    received,
    sendJson(obj) {
      if (activeSocket && !activeSocket.destroyed) {
        activeSocket.write(encodeWsTextFrame(JSON.stringify(obj)))
      }
    },
    waitFor(pred, timeoutMs = 3_000) {
      if (pred()) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('mock gateway waitFor timed out')), timeoutMs)
        waiters.push({
          pred,
          resolve: () => {
            clearTimeout(timer)
            resolve()
          },
        })
      })
    },
    hasConnection: () => activeSocket !== null && !activeSocket.destroyed,
    async close() {
      for (const s of sockets) {
        try { s.destroy() } catch {}
      }
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

function makeRelayPool(overrides = {}) {
  const mounted = new Map()
  return {
    mounted,
    maxServers() { return 16 },
    mountVirtual(entry) {
      const rec = { ...entry, displayName: entry.name }
      mounted.set(entry.serverId, rec)
      return rec
    },
    unmountVirtual(id) { mounted.delete(id) },
    updateVirtualName(id, name) {
      const e = mounted.get(id)
      if (e) e.name = name
    },
    listVirtual() { return [...mounted.values()] },
    ...overrides,
  }
}

async function waitForCondition(pred, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitForCondition timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function createBoundUdpSocket() {
  const sock = dgram.createSocket('udp4')
  await new Promise((resolve) => sock.bind(0, '127.0.0.1', resolve))
  return sock
}

describe('PeerEngine DI callback binding & cross-controller teardown ordering', () => {
  test('M2: preserves options receiver (this) and live property lookup across subcontrollers', async () => {
    const tmp = makeTempStateFile()
    const gw = await startMockGateway()
    const udpSocket = await createBoundUdpSocket()
    let engine = null
    try {
      const identity = generatePeerIdentity()
      const clock = makeFakeClock(10_000)
      const events = []
      const networkId = '0123456789abcdef'

      writePeerNetwork(tmp.stateFile, {
        networkId,
        gatewayWsUrl: gw.wsUrl,
        gatewayHttpOrigin: gw.httpOrigin,
        joinedAt: 1_700_000_000_000,
      })

      const opts = {
        tag: 'initial-receiver',
        stateFile: tmp.stateFile,
        identity,
        relayPool: makeRelayPool(),
        relayHandler: () => undefined,
        relaySecret: () => 'secret',
        udpSocket,
        clock,
        edgeRelayOrigin: null,
        serverName() {
          assert.equal(this, opts)
          return `name:${this.tag}`
        },
        pluginVersion() {
          assert.equal(this, opts)
          return '3.1.0'
        },
        recommendedGatewayVersion() {
          assert.equal(this, opts)
          return '0.2.0'
        },
        onHostedGuidance(g) {
          assert.equal(this, opts)
          events.push(['guidance-old', this.tag, g])
        },
        onHostedUpdated() {
          assert.equal(this, opts)
          events.push(['updated-old', this.tag])
        },
        onTelemetryError(ev) {
          assert.equal(this, opts)
          events.push(['err-old', this.tag, ev.errorCode])
        },
        onTelemetryMetric(ev) {
          assert.equal(this, opts)
          events.push(['metric-old', this.tag, ev.metricKey, ev.dimension])
        },
        log() {},
      }

      engine = createPeerEngine(opts)

      // Mutate callbacks on options AFTER engine creation — subcontrollers must read live functions with `this === opts`
      opts.tag = 'live-receiver'
      opts.serverName = function () {
        assert.equal(this, opts)
        return `live:${this.tag}`
      }
      opts.pluginVersion = function () {
        assert.equal(this, opts)
        return '3.2.5'
      }
      opts.recommendedGatewayVersion = function () {
        assert.equal(this, opts)
        return '0.2.15'
      }
      opts.onHostedGuidance = function (g) {
        assert.equal(this, opts)
        events.push(['guidance-live', this.tag, g])
      }
      opts.onHostedUpdated = function () {
        assert.equal(this, opts)
        events.push(['updated-live', this.tag])
      }
      opts.onTelemetryError = function (ev) {
        assert.equal(this, opts)
        events.push(['err-live', this.tag, ev.errorCode])
      }
      opts.onTelemetryMetric = function (ev) {
        assert.equal(this, opts)
        events.push(['metric-live', this.tag, ev.metricKey, ev.dimension])
      }

      assert.equal(engine.pairingIdentity().deviceName, 'live:live-receiver')
      assert.equal(engine.resumeFromState(), true)
      await gw.waitFor(() => gw.hasConnection())

      gw.sendJson({ type: 'challenge', challengeHex: '0102030405060708', peerReconnectVersion: 1 })
      await gw.waitFor(() => gw.received.some((m) => m.type === 'auth'))
      const auth = gw.received.find((m) => m.type === 'auth')
      assert.equal(auth.name, 'live:live-receiver')
      assert.equal(auth.pluginVersion, '3.2.5')
      assert.equal(auth.recommendedGatewayVersion, '0.2.15')

      gw.sendJson({
        type: 'welcome',
        status: 'authorized',
        continuityId: 'c'.repeat(32),
        peers: [],
        hostedPwa: { origin: 'https://pwa.example.com', version: '1.0.0' },
      })
      await waitForCondition(() => events.some(([k]) => k === 'guidance-live'))
      gw.sendJson({ type: 'hosted-pwa-updated' })
      await waitForCondition(() => events.some(([k]) => k === 'updated-live'))
      gw.sendJson({ type: 'denied', reason: 'timestamp out of range' })
      await waitForCondition(() => events.some(([k]) => k === 'err-live'))

      assert.ok(events.some(([k, tag, mk, dim]) => k === 'metric-live' && tag === 'live-receiver' && mk === 'peer_ws' && dim === 'connected'))
      assert.ok(events.some(([k, tag]) => k === 'guidance-live' && tag === 'live-receiver'))
      assert.ok(events.some(([k, tag]) => k === 'updated-live' && tag === 'live-receiver'))
      assert.ok(events.some(([k, tag, code]) => k === 'err-live' && tag === 'live-receiver' && code === 'ws_clock_skew'))
      assert.equal(events.some(([k]) => k.endsWith('-old')), false)
    } finally {
      try { engine?.stop() } catch {}
      try { udpSocket.close() } catch {}
      await gw.close()
      tmp.cleanup()
    }
  })

  test('M3: leaveNetwork() and stop() preserve original cross-controller teardown order and handle unmount errors safely', async () => {
    const runTeardownScenario = async (mode) => {
      const tmp = makeTempStateFile()
      const gw = await startMockGateway()
      const udpSocket = await createBoundUdpSocket()
      const stunSink = await createBoundUdpSocket()
      const stunPort = stunSink.address().port
      const order = []
      const origWsClose = WsClient.prototype.close
      let engine = null

      try {
        const identity = generatePeerIdentity()
        const peer = generatePeerIdentity()
        const clock = makeFakeClock(10_000)
        clock.setOnClear((_id, entry) => {
          if (entry.ms === 500) order.push('cancel-address-watch')
        })

        WsClient.prototype.close = function (...args) {
          order.push('close-ws')
          return origWsClose.apply(this, args)
        }

        const origUdpClose = udpSocket.close.bind(udpSocket)
        udpSocket.close = (...args) => {
          order.push('close-udp')
          return origUdpClose(...args)
        }

        const origRemoveListener = udpSocket.removeListener.bind(udpSocket)
        let stunDetached = false
        udpSocket.removeListener = (event, fn) => {
          if (event === 'message' && !stunDetached) {
            // STUN probe removes its message listener when aborted
            stunDetached = true
            order.push('detach-stun')
          }
          return origRemoveListener(event, fn)
        }
        const origOff = udpSocket.off.bind(udpSocket)
        udpSocket.off = (event, fn) => {
          if (event === 'message' && !stunDetached) {
            stunDetached = true
            order.push('detach-stun')
          }
          return origOff(event, fn)
        }

        const relayPool = makeRelayPool(
          mode === 'stop-unmount-throws'
            ? {
                unmountVirtual(id) {
                  order.push(`unmount-throw:${id}`)
                  throw new Error('unmount boom')
                },
              }
            : {},
        )

        writePeerNetwork(tmp.stateFile, {
          networkId: '0123456789abcdef',
          gatewayWsUrl: gw.wsUrl,
          gatewayHttpOrigin: gw.httpOrigin,
          joinedAt: 1_700_000_000_000,
        })

        engine = createPeerEngine({
          stateFile: tmp.stateFile,
          identity,
          relayPool,
          relayHandler: () => undefined,
          relaySecret: () => 'secret',
          serverName: () => 'TeardownHost',
          udpSocket,
          clock,
          edgeRelayOrigin: null,
          networkInterfaces: () => ({ lo0: [{ address: '127.0.0.1' }] }),
          fetchImpl: async () => ({ ok: true }),
          log: () => {},
        })

        assert.equal(engine.resumeFromState(), true)
        await gw.waitFor(() => gw.hasConnection())
        gw.sendJson({ type: 'challenge', challengeHex: '0102030405060708', peerReconnectVersion: 1 })
        await gw.waitFor(() => gw.received.some((m) => m.type === 'auth'))

        // Authorized welcome with continuityId (arms 500ms addressWatch) + stun port (starts in-flight STUN listener on udpSocket) + 1 peer (mounted)
        gw.sendJson({
          type: 'welcome',
          status: 'authorized',
          continuityId: 'd'.repeat(32),
          stun: { primaryPort: stunPort, altPort: null },
          peers: [
            { nodeId: peer.nodeId, publicKeyHex: peer.publicKeyHex, name: 'Peer 1', lanEndpoints: [] },
          ],
        })
        await waitForCondition(() => engine.status().gatewayState === 'authorized')
        // Allow async STUN probe startup microtask to attach message listener on udpSocket
        await new Promise((r) => setImmediate(r))
        order.length = 0
        stunDetached = false

        if (mode === 'leave') {
          await engine.leaveNetwork()
        } else if (mode === 'stop') {
          engine.stop()
        } else {
          assert.throws(() => engine.stop(), /unmount boom/)
          // Even after synchronous unmount throw, zero timers may remain scheduled
          assert.equal(clock.pendingCount(), 0)
          clock.advance(60_000)
          assert.equal(clock.pendingCount(), 0)
        }

        return [...order]
      } finally {
        WsClient.prototype.close = origWsClose
        try { engine?.stop() } catch {}
        try { udpSocket.close() } catch {}
        try { stunSink.close() } catch {}
        await gw.close()
        tmp.cleanup()
      }
    }

    const leaveOrder = await runTeardownScenario('leave')
    assert.deepEqual(
      leaveOrder.filter((e) => ['cancel-address-watch', 'close-ws', 'close-udp', 'detach-stun'].includes(e)),
      ['cancel-address-watch', 'close-ws', 'close-udp', 'detach-stun'],
    )

    const stopOrder = await runTeardownScenario('stop')
    assert.deepEqual(
      stopOrder.filter((e) => ['cancel-address-watch', 'detach-stun', 'close-ws', 'close-udp'].includes(e)),
      ['cancel-address-watch', 'detach-stun', 'close-ws', 'close-udp'],
    )

    const throwOrder = await runTeardownScenario('stop-unmount-throws')
    const idxWatch = throwOrder.indexOf('cancel-address-watch')
    const idxThrow = throwOrder.findIndex((e) => e.startsWith('unmount-throw:'))
    const idxStun = throwOrder.indexOf('detach-stun')
    const idxWs = throwOrder.indexOf('close-ws')
    const idxUdp = throwOrder.indexOf('close-udp')
    assert.ok(idxWatch >= 0 && idxThrow > idxWatch, `expected cancel-address-watch before unmount throw, got ${JSON.stringify(throwOrder)}`)
    assert.ok(idxStun > idxThrow && idxWs > idxStun && idxUdp > idxWs, `expected finally teardown order detach-stun -> close-ws -> close-udp, got ${JSON.stringify(throwOrder)}`)
  })
})
