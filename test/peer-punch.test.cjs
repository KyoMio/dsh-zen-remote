/* dsh-zen-remote · peer-gateway PG-7 (tasks/peer-gateway/PG-7.md)
 *
 * src/peer/punch.ts — UDP path establishment for the peer network:
 *   - collectLanEndpoints(): non-loopback IPv4 (RFC1918 + CGNAT 100.64/10)
 *     interfaces formatted as `ip:port` candidates;
 *   - probeStunNatType(): ONE local socket probes the gateway's primary
 *     and (optional) alternate UDP ports with a signed `zr-stun-probe`
 *     JSON packet; matching `stun-reply` reflexive ports classify as
 *     public/cone, differing ports as symmetric, missing replies as
 *     unknown;
 *   - PeerPunchManager: per-peer 1000ms priority hole punch — signed
 *     HELLO bursts every 100ms (≤10 rounds) to every candidate endpoint,
 *     X25519 + Ed25519 handshake into PeerSessionCiphers, LAN/P2P path
 *     classification with RTT, onPunchFallback at exactly 1000ms, silent
 *     60s reprobe that hot-upgrades to direct later, 5s encrypted
 *     PING/PONG keepalive with lost-direct detection 15s after the last
 *     authenticated receive (3 silent cycles, decoupled from the PING
 *     tick), payload-matched PONG sampling with unanswered-PING
 *     counting, a 5s/15s/60s silent-reprobe backoff, and close() that
 *     clears every timer and socket handle.
 *
 * Everything here drives the BUILT lib/peer/punch.js like every other
 * wiring test in this repo. The punch tests run REAL loopback UDP
 * sockets against each other; only the state-machine clocks are
 * injected so timing assertions stay deterministic.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const dgram = require('node:dgram')
const { EventEmitter } = require('node:events')
const { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } = require('node:crypto')
const { waitFor } = require('./helpers/wait.cjs')

const {
  probeStunNatType,
  PeerPunchManager,
  collectLanEndpoints,
  collectLocalIps,
  capDualStackEndpoints,
  MAX_LAN_ENDPOINTS,
  MIN_IPV6_LAN_ENDPOINTS,
  classifyPunchEndpoint,
  DELAYED_COORDINATE_HOLD_GRACE_MS,
} = require('../lib/peer/punch.js')
const { generatePeerIdentity, buildPeerHandshakeEnvelope, generateEphemeralX25519, derivePeerSessionCiphers } = require('../lib/peer/crypto.js')
const { PeerFrameType, decodeFrameHeader, packEncryptedFrame, unpackEncryptedFrame } = require('../lib/peer/wire.js')
const { PeerArqSession } = require('../lib/peer/arq.js')

const NET_ID = 'a1b2c3d4e5f60718'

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
    setNow(value) {
      now = value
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

async function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} within ${ms}ms`)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function openSocket(host = '127.0.0.1', port = 0) {
  const socket = dgram.createSocket('udp4')
  await new Promise((resolve, reject) => {
    let settled = false
    const onError = (err) => {
      if (settled) return
      settled = true
      try { socket.close() } catch {}
      reject(err)
    }
    socket.once('error', onError)
    try {
      socket.bind({ port, address: host }, () => {
        if (settled) return
        settled = true
        socket.removeListener('error', onError)
        resolve()
      })
    } catch (error) {
      onError(error)
    }
  })
  return socket
}

function waitClose(socket) {
  return new Promise((resolve) => socket.once('close', resolve))
}

function endpointOf(socket) {
  const address = socket.address()
  return `${address.address}:${address.port}`
}

function ed25519PublicFromRaw(publicKeyHex) {
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKeyHex, 'hex').toString('base64url') },
    format: 'jwk',
  })
}

function ed25519PrivateFromRaw(identity) {
  return createPrivateKey({
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: Buffer.from(identity.publicKeyHex, 'hex').toString('base64url'),
      d: Buffer.from(identity.privateKeyHex, 'hex').toString('base64url'),
    },
    format: 'jwk',
  })
}

function ed25519VerifyHex(message, publicKeyHex, sigHex) {
  return verify(null, message, ed25519PublicFromRaw(publicKeyHex), Buffer.from(sigHex, 'hex'))
}

function ed25519SignHex(message, identity) {
  return sign(null, message, ed25519PrivateFromRaw(identity)).toString('hex')
}

/** Manager on a real loopback UDP socket with an injected state-machine clock. */
async function makeManager(identity, clock, hooks = {}, port = 0) {
  const socket = await openSocket('127.0.0.1', port)
  const mgr = new PeerPunchManager({ networkId: NET_ID, identity, socket, clock, ...hooks })
  await mgr.ready()
  return { mgr, socket }
}

/**
 * Two managers punching each other over real loopback UDP. A initiates;
 * B answers passively. Returns both managers plus the recorded events.
 * `clockFactory` defaults to the manual clock; pass `() => undefined` to
 * exercise the production `realClock` timer path (PC-04 real-process tests).
 */
async function establishPair(hooksA = {}, hooksB = {}, clockFactory = manualClock) {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const clockA = clockFactory()
  const clockB = clockFactory()
  const events = { aReady: [], bReady: [], aFallback: 0, bFallback: 0, aLost: [], bLost: [] }
  const aReadyDefer = defer()
  const bReadyDefer = defer()
  const { mgr: mgrA, socket: sockA } = await makeManager(A, clockA, {
    onDirectReady: (id, info) => {
      events.aReady.push({ id, info, at: Date.now() })
      aReadyDefer.resolve({ id, info })
    },
    onPunchFallback: () => { events.aFallback += 1 },
    onDirectLost: (id) => { events.aLost.push({ id, at: Date.now() }) },
    ...hooksA,
  })
  const { mgr: mgrB, socket: sockB } = await makeManager(B, clockB, {
    onDirectReady: (id, info) => {
      events.bReady.push({ id, info, at: Date.now() })
      bReadyDefer.resolve({ id, info })
    },
    onPunchFallback: () => { events.bFallback += 1 },
    onDirectLost: (id) => { events.bLost.push({ id, at: Date.now() }) },
    ...hooksB,
  })
  mgrB.beginPunch({ peerNodeId: A.nodeId, peerPublicKeyHex: A.publicKeyHex, lanEndpoints: [] })
  mgrA.beginPunch({
    peerNodeId: B.nodeId,
    peerPublicKeyHex: B.publicKeyHex,
    lanEndpoints: [endpointOf(sockB)],
    reflexiveEndpoint: null,
  })
  const aReady = await withTimeout(aReadyDefer.promise, 1000, 'A onDirectReady')
  const bReady = await withTimeout(bReadyDefer.promise, 1000, 'B onDirectReady')
  return { A, B, clockA, clockB, mgrA, mgrB, sockA, sockB, events, aReady, bReady }
}

async function closeManager(pair) {
  const socket = pair.socket
  let socketOpen = false
  if (socket !== undefined) {
    try {
      socket.address()
      socketOpen = true
    } catch {
      socketOpen = false
    }
  }
  const closed = socketOpen ? waitClose(socket) : Promise.resolve()
  try {
    if (pair.mgr !== undefined) pair.mgr.close()
    else if (socketOpen) socket.close()
  } catch {}
  await closed
}

/**
 * A scripted STUN gateway speaking the REAL production STUN wire format
 * (peer-hub udp-stun): request
 * `{type:'stun-probe', …, signatureHex}` signed over
 * `zr-stun-probe-v1|<networkId>|<nodeId>|<nonce>|<timestamp>`, reply
 * `{type:'stun-reply', nonce, reflexiveIp, reflexivePort, serverPortRole}`.
 * The `legacy` flag flips the reply to the pre-PG-8 node shape
 * (`{kind:'zr-stun-reply', ip, port}`) so the node's dual-format reply
 * parsing stays pinned.
 */
async function startFakeStun({ legacy = false, role = 'primary' } = {}) {
  const socket = await openSocket('127.0.0.1')
  const seen = []
  let behavior = (_packet, rinfo) => ({ ip: rinfo.address, port: rinfo.port })
  socket.on('message', (buf, rinfo) => {
    let packet
    try {
      packet = JSON.parse(buf.toString('utf8'))
    } catch {
      return
    }
    let sigOk = false
    try {
      const message = Buffer.from(
        `zr-stun-probe-v1|${packet.networkId}|${packet.nodeId}|${packet.nonce}|${packet.timestamp}`,
        'utf8',
      )
      sigOk = ed25519VerifyHex(message, packet.publicKeyHex, packet.signatureHex)
    } catch {
      sigOk = false
    }
    seen.push({ packet, rinfo, sigOk })
    if (!sigOk) return
    const reply = behavior(packet, rinfo)
    if (!reply) return
    const nonce = reply.nonce ?? packet.nonce
    const out = legacy
      ? Buffer.from(JSON.stringify({ zr: 1, kind: 'zr-stun-reply', nonce, ip: reply.ip, port: reply.port }))
      : Buffer.from(JSON.stringify({
          type: 'stun-reply',
          nonce,
          reflexiveIp: reply.ip,
          reflexivePort: reply.port,
          serverPortRole: role,
        }))
    socket.send(out, rinfo.port, rinfo.address)
  })
  return {
    get port() { return socket.address().port },
    get seen() { return seen },
    set behavior(fn) { behavior = fn },
    async close() {
      socket.close()
      await waitClose(socket)
    },
  }
}

const PROBE_IDENTITY = generatePeerIdentity()

function probeBoth(primary, alt, timeoutMs = 400) {
  return probeStunNatType({
    primaryHost: '127.0.0.1',
    primaryPort: primary.port,
    altPort: alt.port,
    networkId: NET_ID,
    identity: PROBE_IDENTITY,
    timeoutMs,
  })
}

// -- 1. endpoint enumeration + classification --------------------------------------

test('collectLanEndpoints keeps non-loopback IPv4 (RFC1918 + CGNAT + public), drops the rest', () => {
  const interfaces = {
    lo0: [
      { address: '127.0.0.1', family: 'IPv4', internal: true },
      { address: '::1', family: 'IPv6', internal: true },
    ],
    en0: [
      { address: '192.168.1.10', family: 'IPv4', internal: false },
      { address: 'fe80::abc', family: 'IPv6', internal: false },
    ],
    utun3: [{ address: '100.64.2.5', family: 'IPv4', internal: false }],
    en1: [{ address: '169.254.9.9', family: 'IPv4', internal: false }],
    en2: [{ address: '203.0.113.5', family: 4, internal: false }],
  }
  assert.deepEqual(collectLanEndpoints(interfaces, 40000), [
    '192.168.1.10:40000',
    '100.64.2.5:40000',
    '203.0.113.5:40000',
  ])
  assert.deepEqual(collectLanEndpoints({
    ...interfaces,
    en3: [
      { address: '2409:8a1e::1', family: 'IPv6', internal: false },
      { address: 'fd00:1234::5', family: 6, internal: false },
      { address: 'fe80::1', family: 'IPv6', internal: false },
      { address: '::ffff:192.168.1.10', family: 'IPv6', internal: false },
      { address: '::', family: 'IPv6', internal: false },
    ],
  }, 40000, 40006), [
    '192.168.1.10:40000',
    '100.64.2.5:40000',
    '203.0.113.5:40000',
    '[2409:8a1e::1]:40006',
    '[fd00:1234::5]:40006',
  ])
})

test('classifyPunchEndpoint: LAN subnets + loopback + exact local ips → lan, everything else → p2p', () => {
  const localIps = ['192.168.1.10', '100.64.2.5']
  assert.equal(classifyPunchEndpoint('192.168.1.77:1234', localIps), 'lan', 'same /24 RFC1918')
  assert.equal(classifyPunchEndpoint('192.168.1.5:9', ['192.168.1.9']), 'lan', 'RFC1918 same /24 stays lan')
  assert.equal(classifyPunchEndpoint('192.168.9.77:1234', localIps), 'p2p', 'RFC1918 different subnet')
  assert.equal(classifyPunchEndpoint('10.0.0.5:1', ['10.0.0.5']), 'lan', 'exact 10/8 match')
  assert.equal(classifyPunchEndpoint('172.16.5.5:1', ['172.16.5.5']), 'lan', 'exact 172.16/12 match')
  assert.equal(classifyPunchEndpoint('100.64.2.99:1', localIps), 'p2p', 'CGNAT same /24 is still a tunnel (Tailscale) — never lan')
  assert.equal(classifyPunchEndpoint('100.64.0.3:41641', ['100.64.0.9']), 'p2p', 'the real-machine Tailscale pair from the incident stays p2p')
  assert.equal(classifyPunchEndpoint('100.64.2.5:1', localIps), 'lan', 'but our own tailnet IP verbatim still is')
  assert.equal(classifyPunchEndpoint('100.64.99.99:1', localIps), 'p2p', 'CGNAT different subnet')
  assert.equal(classifyPunchEndpoint('127.0.0.1:1', []), 'lan', 'loopback is the most LAN there is')
  assert.equal(classifyPunchEndpoint('8.8.8.8:53', localIps), 'p2p', 'public endpoint')
  assert.equal(classifyPunchEndpoint('203.0.113.9:443', ['203.0.113.9']), 'lan', 'public but exactly our own ip')
  assert.equal(classifyPunchEndpoint('not-an-endpoint', localIps), 'p2p', 'unparseable never classifies as lan')
  assert.equal(classifyPunchEndpoint('[::1]:1234', []), 'lan', 'IPv6 loopback is lan')
  assert.equal(classifyPunchEndpoint('[fd00:1234::9]:1234', ['fd00:1234::1']), 'lan', 'same /64 ULA is lan')
  assert.equal(classifyPunchEndpoint('[fd00:9999::9]:1234', ['fd00:1234::1']), 'p2p', 'different /64 ULA is p2p')
  assert.equal(classifyPunchEndpoint('[2409:8a1e::1]:1234', ['fd00:1234::1']), 'p2p', 'global unicast IPv6 is p2p')
  assert.equal(classifyPunchEndpoint('[2409:8a1e::1]:1234', ['2409:8a1e::1']), 'lan', 'exact local IPv6 match is lan')
})

test('virtual NIC filter: network-interfaces exports single source shared with direct-bridge and filters virtual NICs while preserving overlay VPNs', () => {
  const { isExcludedVirtualInterface } = require('../lib/network-interfaces.js')
  const directBridge = require('../lib/hosted-pwa/direct-bridge.js')
  assert.equal(
    directBridge.isExcludedVirtualInterface,
    isExcludedVirtualInterface,
    'direct-bridge must reuse the exact shared isExcludedVirtualInterface implementation',
  )

  const excludedNames = [
    'docker0',
    'br-1234567890ab',
    'br-abc123',
    'veth0a1b2c3',
    'cni0',
    'flannel.1',
    'virbr0',
    'cali987654',
    'awdl0',
    'llw0',
    'anpi0',
    'vEthernet (Default Switch)',
    'vEthernet (WSL)',
    'vEthernet (WSL (Hyper-V firewall))',
    'vEthernet (WSLCore)',
    'vEthernet (DockerNAT)',
    'vEthernet (Internal)',
    'vEthernet (Private Switch)',
    'WSL',
    'Loopback Pseudo-Interface 1',
  ]
  for (const name of excludedNames) {
    assert.equal(isExcludedVirtualInterface(name), true, `expected virtual NIC excluded: ${name}`)
  }

  const allowedNames = [
    'en0',
    'eth0',
    'wlan0',
    'br0',
    'br-lan',
    'br-wan',
    'br-eth0',
    'vEthernet (External)',
    'vEthernet (External Switch)',
    'vEthernet (Ethernet)',
    'tailscale0',
    'utun3',
    'wg0',
    'zt0',
    'zt123456',
  ]
  for (const name of allowedNames) {
    assert.equal(isExcludedVirtualInterface(name), false, `expected physical/LAN-bridge/VPN NIC allowed: ${name}`)
  }
})

test('collectLanEndpoints & collectLocalIps preserve br-lan and vEthernet (External) while still filtering container/virtual switches', () => {
  const brLanOnly = {
    'br-lan': [{ address: '192.168.50.10', family: 'IPv4', internal: false }],
  }
  assert.deepEqual(collectLanEndpoints(brLanOnly, 40000), ['192.168.50.10:40000'])
  const brLanIps = collectLocalIps(brLanOnly)
  assert.deepEqual(brLanIps, ['192.168.50.10'])
  assert.equal(classifyPunchEndpoint('192.168.50.99:40000', brLanIps), 'lan')

  const vEthernetExternalOnly = {
    'vEthernet (External)': [{ address: '192.168.60.10', family: 'IPv4', internal: false }],
  }
  assert.deepEqual(collectLanEndpoints(vEthernetExternalOnly, 40000), ['192.168.60.10:40000'])
  const vEthIps = collectLocalIps(vEthernetExternalOnly)
  assert.deepEqual(vEthIps, ['192.168.60.10'])
  assert.equal(classifyPunchEndpoint('192.168.60.99:40000', vEthIps), 'lan')

  const virtualOnly = {
    'br-1234567890ab': [{ address: '172.18.0.1', family: 'IPv4', internal: false }],
    'vEthernet (Default Switch)': [{ address: '172.24.0.1', family: 'IPv4', internal: false }],
    'vEthernet (WSL)': [{ address: '172.25.0.1', family: 'IPv4', internal: false }],
    'vEthernet (WSL (Hyper-V firewall))': [{ address: '172.26.0.1', family: 'IPv4', internal: false }],
    'vEthernet (DockerNAT)': [{ address: '10.0.75.1', family: 'IPv4', internal: false }],
  }
  assert.deepEqual(collectLanEndpoints(virtualOnly, 40000), [])
  assert.deepEqual(collectLocalIps(virtualOnly), [])
})

test('collectLanEndpoints excludes >16 virtual NICs and preserves physical IPv4, overlay VPNs, and routable IPv6', () => {
  const interfaces = {
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
    'br-abc123': [{ address: '172.18.0.1', family: 'IPv4', internal: false }],
    cni0: [{ address: '10.88.0.1', family: 'IPv4', internal: false }],
    'flannel.1': [{ address: '10.244.0.1', family: 'IPv4', internal: false }],
    virbr0: [{ address: '192.168.122.1', family: 'IPv4', internal: false }],
    cali001: [{ address: '10.244.1.1', family: 'IPv4', internal: false }],
    awdl0: [
      { address: '172.20.1.1', family: 'IPv4', internal: false },
      { address: 'fd00:awdl::1'.replace('awdl', '1111'), family: 'IPv6', internal: false },
    ],
    llw0: [{ address: '172.20.2.1', family: 'IPv4', internal: false }],
    anpi0: [{ address: '172.20.3.1', family: 'IPv4', internal: false }],
    'vEthernet (WSL)': [{ address: '172.25.0.1', family: 'IPv4', internal: false }],
    WSL: [{ address: '172.26.0.1', family: 'IPv4', internal: false }],
    'Loopback Pseudo-Interface 1': [{ address: '192.168.99.1', family: 'IPv4', internal: false }],
  }
  for (let i = 0; i < 10; i += 1) {
    interfaces[`veth${i}abcd`] = [{ address: `172.30.${i}.1`, family: 'IPv4', internal: false }]
  }
  // Real physical NIC + overlay VPNs placed AFTER >20 virtual interfaces
  interfaces.en0 = [
    { address: '192.168.1.10', family: 'IPv4', internal: false },
    { address: '2409:8a1e::10', family: 'IPv6', internal: false },
    { address: 'fd12:3456:789a::10', family: 'IPv6', internal: false },
  ]
  interfaces.tailscale0 = [{ address: '100.64.10.2', family: 'IPv4', internal: false }]
  interfaces.utun3 = [{ address: '100.64.10.3', family: 'IPv4', internal: false }]
  interfaces.wg0 = [{ address: '10.200.0.2', family: 'IPv4', internal: false }]
  interfaces.zt0 = [{ address: '10.147.17.5', family: 'IPv4', internal: false }]

  const endpoints = collectLanEndpoints(interfaces, 40000, 40006)
  assert.ok(endpoints.length <= MAX_LAN_ENDPOINTS, `capped to ${MAX_LAN_ENDPOINTS}`)
  assert.deepEqual(endpoints, [
    '192.168.1.10:40000',
    '100.64.10.2:40000',
    '100.64.10.3:40000',
    '10.200.0.2:40000',
    '10.147.17.5:40000',
    '[2409:8a1e::10]:40006',
    '[fd12:3456:789a::10]:40006',
  ])

  const localIps = collectLocalIps(interfaces)
  assert.deepEqual(localIps, [
    '192.168.1.10',
    '2409:8a1e::10',
    'fd12:3456:789a::10',
    '100.64.10.2',
    '100.64.10.3',
    '10.200.0.2',
    '10.147.17.5',
  ])
  assert.equal(
    classifyPunchEndpoint('172.17.0.55:40000', localIps),
    'p2p',
    'excluded docker0 subnet must not classify as lan',
  )
  assert.equal(
    classifyPunchEndpoint('192.168.122.99:40000', localIps),
    'p2p',
    'excluded virbr0 subnet must not classify as lan',
  )
  assert.equal(
    classifyPunchEndpoint('192.168.1.55:40000', localIps),
    'lan',
    'real physical en0 subnet still classifies as lan',
  )
})

test('collectLanEndpoints & capDualStackEndpoints reserve dual-stack IPv6 quota under the 16-endpoint cap', () => {
  const interfaces = {}
  for (let i = 1; i <= 18; i += 1) {
    interfaces[`eth${i}`] = [{ address: `192.168.${i}.10`, family: 'IPv4', internal: false }]
  }
  interfaces.en0 = [
    { address: '2409:8a1e::1', family: 'IPv6', internal: false },
    { address: '2409:8a1e::2', family: 'IPv6', internal: false },
    { address: 'fd00:1234::1', family: 'IPv6', internal: false },
    { address: 'fd00:1234::2', family: 'IPv6', internal: false },
    { address: '2001:db8::99', family: 'IPv6', internal: false },
  ]

  const endpoints = collectLanEndpoints(interfaces, 40000, 40006)
  assert.equal(endpoints.length, MAX_LAN_ENDPOINTS)
  const v6 = endpoints.filter((ep) => ep.startsWith('['))
  const v4 = endpoints.filter((ep) => !ep.startsWith('['))
  assert.equal(v6.length, MIN_IPV6_LAN_ENDPOINTS, 'reserves MIN_IPV6_LAN_ENDPOINTS slots for IPv6')
  assert.equal(v4.length, MAX_LAN_ENDPOINTS - MIN_IPV6_LAN_ENDPOINTS)
  assert.deepEqual(v6, [
    '[2409:8a1e::1]:40006',
    '[2409:8a1e::2]:40006',
    '[fd00:1234::1]:40006',
    '[fd00:1234::2]:40006',
  ])

  // When fewer IPv6 than quota exist, IPv4 fills remaining slots up to 16.
  const twoV6 = capDualStackEndpoints([
    ...Array.from({ length: 18 }, (_, idx) => `10.0.${idx}.1:40000`),
    '[2409:8a1e::1]:40006',
    '[fd00:1234::1]:40006',
  ])
  assert.equal(twoV6.length, MAX_LAN_ENDPOINTS)
  assert.equal(twoV6.filter((ep) => ep.startsWith('[')).length, 2)
  assert.equal(twoV6.filter((ep) => !ep.startsWith('[')).length, 14)

  // When fewer IPv4 exist, IPv6 can expand beyond the minimum quota up to 16.
  const twoV4 = capDualStackEndpoints([
    '192.168.1.10:40000',
    '192.168.2.10:40000',
    ...Array.from({ length: 18 }, (_, idx) => `[2409:8a1e::${idx + 1}]:40006`),
  ])
  assert.equal(twoV4.length, MAX_LAN_ENDPOINTS)
  assert.equal(twoV4.filter((ep) => !ep.startsWith('[')).length, 2)
  assert.equal(twoV4.filter((ep) => ep.startsWith('[')).length, 14)
})

test('PeerPunchManager.classifyEndpoint ignores excluded virtual NIC subnets', async (t) => {
  const sock = dgram.createSocket('udp4')
  await new Promise((resolve) => sock.bind(0, '127.0.0.1', resolve))
  const id = generatePeerIdentity()
  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: id,
    socket: sock,
    enableIpv6: false,
    clock: manualClock(),
    interfaces: () => ({
      docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
      'vEthernet (Default Switch)': [{ address: '172.24.0.1', family: 'IPv4', internal: false }],
      en0: [{ address: '192.168.10.2', family: 'IPv4', internal: false }],
    }),
  })
  t.after(async () => {
    await mgr.close()
    try { sock.close() } catch {}
  })

  assert.equal(mgr.classifyEndpoint('172.17.0.42:40000'), 'p2p', 'docker0 /24 must not classify as lan')
  assert.equal(mgr.classifyEndpoint('172.24.0.42:40000'), 'p2p', 'vEthernet /24 must not classify as lan')
  assert.equal(mgr.classifyEndpoint('192.168.10.42:40000'), 'lan', 'en0 /24 classifies as lan')
})

test('PeerPunchManager IPv4-only (socket6: null) does not evict IPv4 LAN/reflexive targets for unsendable IPv6 and enforces 16-candidate cap', async (t) => {
  const createMockSocket = (family, port) => {
    const sock = new EventEmitter()
    sock.sent = []
    sock.closed = false
    sock.address = () => ({ address: family === 6 ? '::' : '0.0.0.0', port, family: family === 6 ? 'IPv6' : 'IPv4' })
    sock.send = (_buf, remotePort, host) => {
      sock.sent.push(family === 6 ? `[${host}]:${remotePort}` : `${host}:${remotePort}`)
    }
    sock.close = () => { sock.closed = true }
    sock.unref = () => sock
    return sock
  }

  const sock4 = createMockSocket(4, 41000)
  const localId = generatePeerIdentity()
  const peerId1 = generatePeerIdentity()
  const peerId2 = generatePeerIdentity()
  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: localId,
    socket: sock4,
    socket6: null,
    clock: manualClock(),
    interfaces: () => ({}),
  })
  t.after(() => mgr.close())
  await mgr.ready()

  // 12 IPv4 LAN + 4 IPv6 LAN + 1 distinct IPv4 reflexive -> round 0 must send all 13 IPv4 HELLOs
  const lan12V4 = Array.from({ length: 12 }, (_, idx) => `10.1.0.${idx + 1}:40000`)
  const lan4V6 = Array.from({ length: 4 }, (_, idx) => `[2409:8a1e::${idx + 1}]:40006`)
  const reflexiveV4 = '203.0.113.10:45000'
  mgr.beginPunch({
    peerNodeId: peerId1.nodeId,
    peerPublicKeyHex: peerId1.publicKeyHex,
    lanEndpoints: [...lan12V4, ...lan4V6],
    reflexiveEndpoint: reflexiveV4,
  })
  assert.deepEqual(
    sock4.sent,
    [...lan12V4, reflexiveV4],
    'IPv4-only manager must send all 12 IPv4 LAN + 1 IPv4 reflexive HELLOs on round 0 without dropping the 12th IPv4 LAN',
  )

  // Exceeding 16 candidates on IPv4-only: 16 IPv4 LAN + 4 IPv6 LAN + 1 distinct IPv4 reflexive -> strictly capped at 16 IPv4 (15 LAN + reflexive)
  sock4.sent.length = 0
  const lan16V4 = Array.from({ length: 16 }, (_, idx) => `10.2.0.${idx + 1}:40000`)
  const reflexiveV4Two = '203.0.113.20:45000'
  mgr.beginPunch({
    peerNodeId: peerId2.nodeId,
    peerPublicKeyHex: peerId2.publicKeyHex,
    lanEndpoints: [...lan16V4, ...lan4V6],
    reflexiveEndpoint: reflexiveV4Two,
  })
  assert.equal(sock4.sent.length, MAX_LAN_ENDPOINTS, 'IPv4-only round 0 must respect 16-candidate cap')
  assert.deepEqual(
    sock4.sent,
    [...lan16V4.slice(0, 15), reflexiveV4Two],
    'IPv4-only manager must fill all 16 slots with 15 IPv4 LAN + reserved IPv4 reflexive',
  )
})

test('PeerPunchManager dual-stack sends IPv4 + reserved IPv6 HELLO targets within 16-candidate cap and preserves active/reflexive', async (t) => {
  const createMockSocket = (family, port) => {
    const sock = new EventEmitter()
    sock.sent = []
    sock.closed = false
    sock.address = () => ({ address: family === 6 ? '::' : '0.0.0.0', port, family: family === 6 ? 'IPv6' : 'IPv4' })
    sock.send = (_buf, remotePort, host) => {
      sock.sent.push(family === 6 ? `[${host}]:${remotePort}` : `${host}:${remotePort}`)
    }
    sock.close = () => { sock.closed = true }
    sock.unref = () => sock
    return sock
  }

  const sock4 = createMockSocket(4, 42000)
  const sock6 = createMockSocket(6, 42006)
  const localId = generatePeerIdentity()
  const peerId = generatePeerIdentity()
  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: localId,
    socket: sock4,
    socket6: sock6,
    clock: manualClock(),
    interfaces: () => ({}),
  })
  t.after(() => mgr.close())
  await mgr.ready()

  // 12 IPv4 LAN + 4 IPv6 LAN + 1 distinct IPv4 reflexive -> 16 total (11 IPv4 LAN + 1 IPv4 reflexive + 4 IPv6 LAN)
  const lan12V4 = Array.from({ length: 12 }, (_, idx) => `10.3.0.${idx + 1}:40000`)
  const lan4V6 = Array.from({ length: 4 }, (_, idx) => `[2409:8a1e::${idx + 1}]:40006`)
  const reflexiveV4 = '203.0.113.30:45000'
  mgr.beginPunch({
    peerNodeId: peerId.nodeId,
    peerPublicKeyHex: peerId.publicKeyHex,
    lanEndpoints: [...lan12V4, ...lan4V6],
    reflexiveEndpoint: reflexiveV4,
  })
  assert.equal(sock4.sent.length + sock6.sent.length, MAX_LAN_ENDPOINTS, 'dual-stack total round 0 targets capped at 16')
  assert.deepEqual(
    sock4.sent,
    [...lan12V4.slice(0, 11), reflexiveV4],
    'dual-stack round 0 preserves reflexive IPv4 and 11 IPv4 LAN targets',
  )
  assert.deepEqual(
    sock6.sent,
    lan4V6,
    'dual-stack round 0 reserves all 4 IPv6 targets',
  )
})

test('PeerPunchManager preserves dual-stack IPv6 candidate quota during temporary owned socket6 recovery', async (t) => {
  const clock = manualClock()
  const recovered = []
  const ipv6Sockets = []
  const bindPlan = ['ok', 'async-error', 'ok']
  let nextPort6 = 43001

  class ScriptedUdp6Socket extends EventEmitter {
    constructor(port) {
      super()
      this.assignedPort = port
      this.port = 0
      this.bound = false
      this.closed = false
      this.sent = []
    }
    unref() { return this }
    address() {
      if (!this.bound || this.closed) {
        throw Object.assign(new Error('not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
      }
      return { address: '::', port: this.port, family: 'IPv6' }
    }
    bind() {
      const outcome = bindPlan.shift() ?? 'ok'
      process.nextTick(() => {
        if (this.closed) return
        if (outcome === 'async-error') {
          this.emit('error', Object.assign(new Error('v6 bind failed'), { code: 'EADDRNOTAVAIL' }))
          return
        }
        this.bound = true
        this.port = this.assignedPort
        this.emit('listening')
      })
    }
    send(_buf, port, host) {
      this.sent.push(`[${host}]:${port}`)
    }
    close() {
      this.closed = true
      this.bound = false
    }
  }

  const origCreateSocket = dgram.createSocket.bind(dgram)
  t.mock.method(dgram, 'createSocket', (opts) => {
    if (opts && typeof opts === 'object' && opts.type === 'udp6') {
      const sock = new ScriptedUdp6Socket(nextPort6++)
      ipv6Sockets.push(sock)
      return sock
    }
    return origCreateSocket(opts)
  })

  const sock4 = new EventEmitter()
  sock4.sent = []
  sock4.address = () => ({ address: '0.0.0.0', port: 43000, family: 'IPv4' })
  sock4.send = (_buf, port, host) => { sock4.sent.push(`${host}:${port}`) }
  sock4.close = () => {}
  sock4.unref = () => sock4

  const localId = generatePeerIdentity()
  const peerId = generatePeerIdentity()
  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: localId,
    socket: sock4,
    enableIpv6: true,
    clock,
    interfaces: () => ({}),
    onSocketRecovered: (family) => recovered.push(family),
  })
  t.after(() => mgr.close())
  await mgr.ready()

  assert.equal(ipv6Sockets.length, 1)
  // Trigger transient IPv6 socket recovery (replacement #1 fails bind -> recoveringSocket6 stays true, socket6 === null)
  ipv6Sockets[0].emit('error', Object.assign(new Error('net unreachable'), { code: 'ENETUNREACH' }))
  await tick()
  assert.equal(ipv6Sockets.length, 2)
  assert.equal(recovered.length, 0)

  // Start punching while socket6 is temporarily null & recovering: IPv6 quota must still be reserved
  const lan14V4 = Array.from({ length: 14 }, (_, idx) => `10.4.0.${idx + 1}:40000`)
  const lan4V6 = Array.from({ length: 4 }, (_, idx) => `[2409:8a1e::${idx + 1}]:40006`)
  const reflexiveV4 = '203.0.113.40:45000'
  mgr.beginPunch({
    peerNodeId: peerId.nodeId,
    peerPublicKeyHex: peerId.publicKeyHex,
    lanEndpoints: [...lan14V4, ...lan4V6],
    reflexiveEndpoint: reflexiveV4,
  })
  assert.deepEqual(
    sock4.sent,
    [...lan14V4.slice(0, 11), reflexiveV4],
    'while socket6 is recovering, IPv4-only candidates still leave 4 slots reserved for IPv6',
  )

  // Advance clock so socket6 retry fires, then clear sock4.sent before nextTick bind completes so we measure only the reprobe round
  clock.advance(500)
  sock4.sent.length = 0
  await tick()
  assert.deepEqual(recovered, [6], 'owned socket6 recovered')
  const recovered6 = ipv6Sockets[2]
  assert.deepEqual(
    recovered6.sent,
    lan4V6,
    'after socket6 recovers, reprobe sends HELLOs to all 4 reserved IPv6 targets',
  )
  assert.deepEqual(
    sock4.sent,
    [...lan14V4.slice(0, 11), reflexiveV4],
    'after socket6 recovers, reprobe also preserves the 11 IPv4 LAN + 1 IPv4 reflexive targets',
  )
  assert.equal(
    sock4.sent.length + recovered6.sent.length,
    MAX_LAN_ENDPOINTS,
    'recovered reprobe respects 16-candidate cap across IPv4 + IPv6',
  )
})

test('PeerPunchManager dual-stack IPv6 direct handshake and encrypted delivery', async (t) => {
  const sock6A = dgram.createSocket({ type: 'udp6', ipv6Only: true })
  const sock6B = dgram.createSocket({ type: 'udp6', ipv6Only: true })
  const sock4A = dgram.createSocket('udp4')
  const sock4B = dgram.createSocket('udp4')
  try {
    await Promise.all([
      new Promise((res, rej) => { sock6A.once('error', rej); sock6A.bind(0, '::1', res) }),
      new Promise((res, rej) => { sock6B.once('error', rej); sock6B.bind(0, '::1', res) }),
      new Promise((res) => sock4A.bind(0, '127.0.0.1', res)),
      new Promise((res) => sock4B.bind(0, '127.0.0.1', res)),
    ])
  } catch {
    try { sock6A.close() } catch {}
    try { sock6B.close() } catch {}
    try { sock4A.close() } catch {}
    try { sock4B.close() } catch {}
    t.skip('IPv6 loopback unavailable in this environment')
    return
  }

  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const readyA = defer()
  const readyB = defer()
  const recvB = []
  let mgrA
  let mgrB
  t.after(() => {
    mgrA?.close()
    mgrB?.close()
    try { sock4A.close() } catch {}
    try { sock4B.close() } catch {}
    try { sock6A.close() } catch {}
    try { sock6B.close() } catch {}
  })
  mgrA = new PeerPunchManager({
    networkId: NET_ID,
    identity: A,
    socket: sock4A,
    socket6: sock6A,
    interfaces: () => ({
      en0: [
        { address: '192.168.1.10', family: 'IPv4', internal: false },
        { address: '2409:8a1e::1', family: 'IPv6', internal: false },
      ],
    }),
    onDirectReady: (_, info) => readyA.resolve(info),
  })
  mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: B,
    socket: sock4B,
    socket6: sock6B,
    onDirectReady: (_, info) => readyB.resolve(info),
    onEncryptedFrame: (header, plaintext) => recvB.push({ header, text: Buffer.from(plaintext).toString('utf8') }),
  })
  await Promise.all([mgrA.ready(), mgrB.ready()])
  assert.deepEqual(mgrA.lanEndpoints(), [
    `192.168.1.10:${sock4A.address().port}`,
    `[2409:8a1e::1]:${sock6A.address().port}`,
  ])
  mgrB.beginPunch({ peerNodeId: A.nodeId, peerPublicKeyHex: A.publicKeyHex, lanEndpoints: [] })
  mgrA.beginPunch({
    peerNodeId: B.nodeId,
    peerPublicKeyHex: B.publicKeyHex,
    lanEndpoints: [`[::1]:${sock6B.address().port}`],
  })
  const [infoA, infoB] = await Promise.all([
    withTimeout(readyA.promise, 1500, 'readyA'),
    withTimeout(readyB.promise, 1500, 'readyB'),
  ])
  assert.equal(infoA.endpoint, `[::1]:${sock6B.address().port}`)
  assert.equal(infoB.mode, 'lan')
  const sendA = mgrA.frameSenderFor(B.nodeId)
  sendA(PeerFrameType.DATA, 1, Buffer.from('v6-ok'), 0)
  for (let i = 0; i < 40 && !recvB.some((m) => m.text === 'v6-ok'); i++) {
    await sleep(10)
  }
  assert.equal(recvB.some((m) => m.text === 'v6-ok'), true)
})

test('manager lanEndpoints(): real interface enumeration carrying the bound port', async () => {
  const identity = generatePeerIdentity()
  const { mgr, socket } = await makeManager(identity, manualClock())
  try {
    const port = socket.address().port
    for (const endpoint of mgr.lanEndpoints()) {
      const match = /^([0-9.]+):(\d+)$/.exec(endpoint)
      assert.ok(match, `endpoint shaped ip:port — got ${endpoint}`)
      assert.ok(!match[1].startsWith('127.'), 'no loopback candidates')
      assert.equal(Number(match[2]), port, 'every candidate carries our bound port')
    }
  } finally {
    await closeManager({ mgr, socket })
  }
})

test('enableIpv6: false is honored even when PeerPunchManager owns its primary socket', async (t) => {
  const created = []
  const origCreateSocket = dgram.createSocket.bind(dgram)
  t.mock.method(dgram, 'createSocket', (opts) => {
    const type = typeof opts === 'string' ? opts : opts?.type
    const sock = origCreateSocket(opts)
    created.push({ type, sock })
    return sock
  })
  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: generatePeerIdentity(),
    bindHost: '127.0.0.1',
    enableIpv6: false,
    clock: manualClock(),
    interfaces: () => ({
      en0: [
        { address: '192.168.1.10', family: 'IPv4', internal: false },
        { address: 'fd00::10', family: 'IPv6', internal: false },
      ],
    }),
  })
  t.after(() => mgr.close())
  await mgr.ready()
  assert.deepEqual(created.map((entry) => entry.type), ['udp4'], 'explicit enableIpv6: false creates zero IPv6 sockets')
  assert.equal(mgr.getPrimarySocket(), created[0].sock)
  const endpoints = mgr.lanEndpoints()
  const port = created[0].sock.address().port
  assert.deepEqual(endpoints, [`192.168.1.10:${port}`], 'only IPv4 endpoints are advertised')
})

// -- 2. dual-port STUN self-check ---------------------------------------------------

test('probe: both gateway ports agree + reflexive ip is local → public', async () => {
  const primary = await startFakeStun()
  const alt = await startFakeStun()
  try {
    const result = await probeBoth(primary, alt)
    assert.equal(result.natType, 'public')
    assert.match(result.reflexiveEndpoint, /^127\.0\.0\.1:\d+$/)
    const srcPort = Number(result.reflexiveEndpoint.split(':')[1])
    assert.equal(primary.seen[0].rinfo.port, srcPort, 'primary saw the real source port')
    assert.equal(alt.seen[0].rinfo.port, srcPort, 'same socket → same mapping on the alt port')
    assert.equal(primary.seen[0].sigOk, true, 'probe carried a valid Ed25519 signature')
    assert.equal(primary.seen[0].packet.networkId, NET_ID)
    assert.equal(primary.seen[0].packet.nodeId, PROBE_IDENTITY.nodeId)
  } finally {
    await primary.close()
    await alt.close()
  }
})

test('probe: ports agree but reflexive ip is not local → cone', async () => {
  const primary = await startFakeStun()
  const alt = await startFakeStun()
  primary.behavior = (_packet, rinfo) => ({ ip: '203.0.113.7', port: rinfo.port })
  alt.behavior = (_packet, rinfo) => ({ ip: '203.0.113.7', port: rinfo.port })
  try {
    const result = await probeBoth(primary, alt)
    assert.equal(result.natType, 'cone')
    assert.match(result.reflexiveEndpoint, /^203\.0\.113\.7:\d+$/)
  } finally {
    await primary.close()
    await alt.close()
  }
})

test('probe: primary and alt report different reflexive ports → symmetric', async () => {
  const primary = await startFakeStun()
  const alt = await startFakeStun()
  primary.behavior = (_packet, rinfo) => ({ ip: '198.51.100.9', port: rinfo.port })
  alt.behavior = (_packet, rinfo) => ({ ip: '198.51.100.9', port: rinfo.port + 7 })
  try {
    const result = await probeBoth(primary, alt)
    assert.equal(result.natType, 'symmetric')
    assert.match(result.reflexiveEndpoint, /^198\.51\.100\.9:\d+$/)
    assert.notEqual(
      Number(result.reflexiveEndpoint.split(':')[1]),
      primary.seen[0].rinfo.port + 7,
      'the reported endpoint is the PRIMARY mapping',
    )
  } finally {
    await primary.close()
    await alt.close()
  }
})

test('probe: alt port never answers → unknown, endpoint from the primary', async () => {
  const primary = await startFakeStun()
  const alt = await startFakeStun()
  alt.behavior = () => null
  try {
    const result = await probeBoth(primary, alt, 150)
    assert.deepEqual(result, { reflexiveEndpoint: `127.0.0.1:${primary.seen[0].rinfo.port}`, natType: 'unknown' })
    assert.equal(primary.seen[0].sigOk, true)
  } finally {
    await primary.close()
    await alt.close()
  }
})

test('probe: alt replies with a foreign nonce → ignored, still unknown', async () => {
  const primary = await startFakeStun()
  const alt = await startFakeStun()
  alt.behavior = () => ({ ip: '127.0.0.1', port: 1, nonce: 'ffffffffffffffff' })
  try {
    const result = await probeBoth(primary, alt, 150)
    assert.equal(result.natType, 'unknown')
    assert.ok(result.reflexiveEndpoint.startsWith('127.0.0.1:'))
    assert.equal(alt.seen.length, 1, 'the rogue reply arrived but was not trusted')
  } finally {
    await primary.close()
    await alt.close()
  }
})

test('probe: primary port never answers → null endpoint + unknown', async () => {
  const primary = await startFakeStun()
  const alt = await startFakeStun()
  primary.behavior = () => null
  try {
    const started = Date.now()
    const result = await probeBoth(primary, alt, 200)
    const elapsed = Date.now() - started
    assert.deepEqual(result, { reflexiveEndpoint: null, natType: 'unknown' })
    assert.ok(elapsed >= 180, `waited for the primary timeout (took ${elapsed}ms)`)
    assert.ok(elapsed < 1500, `timeout did not hang (took ${elapsed}ms)`)
  } finally {
    await primary.close()
    await alt.close()
  }
})

test('probe: no altPort configured → primary-only answer classifies as unknown', async () => {
  const primary = await startFakeStun()
  try {
    const result = await probeStunNatType({
      primaryHost: '127.0.0.1',
      primaryPort: primary.port,
      networkId: NET_ID,
      identity: PROBE_IDENTITY,
      timeoutMs: 300,
    })
    assert.equal(result.natType, 'unknown')
    assert.match(result.reflexiveEndpoint, /^127\.0\.0\.1:\d+$/)
  } finally {
    await primary.close()
  }
})

test('probe: malformed arguments throw before any socket work', async () => {
  await assert.rejects(
    () => probeStunNatType({ primaryHost: '', primaryPort: 1, networkId: NET_ID, identity: PROBE_IDENTITY }),
    TypeError,
  )
  await assert.rejects(
    () => probeStunNatType({ primaryHost: '127.0.0.1', primaryPort: 0, networkId: NET_ID, identity: PROBE_IDENTITY }),
    RangeError,
  )
  await assert.rejects(
    () => probeStunNatType({ primaryHost: '127.0.0.1', primaryPort: 1, networkId: 'short', identity: PROBE_IDENTITY }),
    TypeError,
  )
  await assert.rejects(
    () => probeStunNatType({ primaryHost: '127.0.0.1', primaryPort: 1, networkId: NET_ID, identity: { publicKeyHex: 'zz' } }),
    TypeError,
  )
})

test('probe: a REUSED punch socket answers its own port and stays open', async () => {
  const primary = await startFakeStun()
  const socket = await openSocket('127.0.0.1')
  try {
    const result = await probeStunNatType({
      primaryHost: '127.0.0.1',
      primaryPort: primary.port,
      networkId: NET_ID,
      identity: PROBE_IDENTITY,
      socket,
      timeoutMs: 300,
    })
    assert.match(result.reflexiveEndpoint ?? '', new RegExp(`^127\\.0\\.0\\.1:${socket.address().port}$`),
      'the reflexive endpoint must be the REUSED socket\'s own bound port')
    // 单端口探测（无 altPort）本就判不出 NAT 类型：'unknown' 是单端口语义。
    assert.equal(result.natType, 'unknown', 'a single-port probe stays unknown (no alt mapping to compare)')
    // 复用不关闭：socket 仍可用于后续收发（打洞层继续持有）。
    const stillOpen = await new Promise((resolve, reject) => {
      const probe = Buffer.from(JSON.stringify({ ping: 1 }))
      socket.send(probe, primary.port, '127.0.0.1', (err) => resolve(err === null))
      setTimeout(() => resolve(false), 300).unref?.()
    })
    assert.equal(stillOpen, true, 'the reused socket stays open after the probe')
  } finally {
    socket.close()
    await waitClose(socket)
    await primary.close()
  }
})

test('probe: the packet speaks the real production STUN wire format', async () => {
  const primary = await startFakeStun()
  try {
    await probeBoth(primary, primary, 200)
    const packet = primary.seen[0].packet
    assert.equal(packet.type, 'stun-probe', "the request's type field is 'stun-probe'")
    assert.equal(typeof packet.signatureHex, 'string', 'the signature rides signatureHex (gateway field name)')
    assert.equal(packet.publicKeyHex, PROBE_IDENTITY.publicKeyHex)
    assert.match(packet.nonce, /^[0-9a-f]{16}$/, 'nonce is even-length hex (gateway validator accepts it)')
  } finally {
    await primary.close()
  }
})

test('probe: the legacy {kind:zr-stun-reply, ip, port} reply shape still parses', async () => {
  const primary = await startFakeStun({ legacy: true })
  const alt = await startFakeStun({ legacy: true })
  try {
    const result = await probeBoth(primary, alt)
    assert.equal(result.natType, 'public', 'legacy replies classify identically')
    assert.match(result.reflexiveEndpoint, /^127\.0\.0\.1:\d+$/)
  } finally {
    await primary.close()
    await alt.close()
  }
})

test('probe: serverPortRole fallback handles port-rewritten stun-reply sources', async () => {
  const dgram = require('node:dgram')
  const altSocket = dgram.createSocket('udp4')
  const responder = dgram.createSocket('udp4')
  await Promise.all([
    new Promise((resolve) => altSocket.bind(0, '127.0.0.1', resolve)),
    new Promise((resolve) => responder.bind(0, '127.0.0.1', resolve)),
  ])
  const { port: primaryPort } = altSocket.address()
  altSocket.on('message', (buf, rinfo) => {
    const parsed = JSON.parse(buf.toString('utf8'))
    const reply = Buffer.from(JSON.stringify({
      type: 'stun-reply',
      nonce: parsed.nonce,
      reflexiveIp: '127.0.0.1',
      reflexivePort: rinfo.port,
      serverPortRole: 'primary',
    }))
    responder.send(reply, rinfo.port, '127.0.0.1')
  })
  try {
    const result = await probeStunNatType({
      primaryHost: '127.0.0.1',
      primaryPort,
      networkId: NET_ID,
      identity: PROBE_IDENTITY,
      timeoutMs: 300,
    })
    assert.match(result.reflexiveEndpoint, /^127\.0\.0\.1:\d+$/)
    assert.equal(result.natType, 'unknown')
  } finally {
    await new Promise((resolve) => altSocket.close(resolve))
    await new Promise((resolve) => responder.close(resolve))
  }
})

class FakeStunSocket extends EventEmitter {
  constructor() {
    super()
    this.port = 41000
    this.sent = []
    this.closed = false
  }
  address() {
    if (this.closed) {
      throw Object.assign(new Error('not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
    }
    return { address: '127.0.0.1', port: this.port, family: 'IPv4' }
  }
  send(buf, port, host, callback) {
    if (this.closed) {
      throw Object.assign(new Error('Not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
    }
    this.sent.push({ port, host, bytes: Buffer.from(buf) })
    if (typeof callback === 'function') process.nextTick(() => callback(null))
  }
  close() {
    this.closed = true
  }
}

for (const trigger of ['close', 'error']) {
  test(`probeStunNatType settles null when the reused socket emits ${trigger} before the retry timer fires`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    t.after(() => t.mock.timers.reset())
    const socket = new FakeStunSocket()
    const probe = probeStunNatType({
      primaryHost: '127.0.0.1',
      primaryPort: 40000,
      altPort: 40001,
      networkId: NET_ID,
      identity: PROBE_IDENTITY,
      socket,
      timeoutMs: 1500,
    })
    assert.equal(socket.sent.length, 2, 'initial probes sent from the reused socket')
    if (trigger === 'close') socket.closed = true
    socket.emit(trigger, Object.assign(new Error('bad fd'), { code: 'EBADF' }))
    const result = await probe
    assert.deepEqual(result, { reflexiveEndpoint: null, natType: 'unknown', transportError: true })
    t.mock.timers.tick(5_000)
    await Promise.resolve()
    assert.equal(socket.sent.length, 2, 'aborted probe clears the retry timer and never resends')
    assert.equal(trigger === 'close' ? socket.closed : true, true)
  })
}

test('probeStunNatType ignores non-fatal socket errors on the reused socket and still completes NAT classification', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const socket = new FakeStunSocket()
  const probe = probeStunNatType({
    primaryHost: '127.0.0.1',
    primaryPort: 40000,
    altPort: 40001,
    networkId: NET_ID,
    identity: PROBE_IDENTITY,
    socket,
    timeoutMs: 1500,
  })
  assert.equal(socket.sent.length, 2)
  const nonce = JSON.parse(socket.sent[0].bytes.toString('utf8')).nonce

  // Routine ICMP errors from concurrent hole-punch probes on the shared socket
  // (plus errors without a code) must not abort the STUN probe.
  socket.emit('error', Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }))
  socket.emit('error', Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }))
  socket.emit('error', new Error('transient error without code'))

  socket.emit(
    'message',
    Buffer.from(JSON.stringify({
      type: 'stun-reply',
      nonce,
      reflexiveIp: '203.0.113.10',
      reflexivePort: 51234,
    })),
    { address: '127.0.0.1', port: 40000 },
  )
  socket.emit(
    'message',
    Buffer.from(JSON.stringify({
      type: 'stun-reply',
      nonce,
      reflexiveIp: '203.0.113.10',
      reflexivePort: 51234,
    })),
    { address: '127.0.0.1', port: 40001 },
  )

  const result = await probe
  assert.deepEqual(result, { reflexiveEndpoint: '203.0.113.10:51234', natType: 'cone' })
  assert.equal(socket.listenerCount('error'), 0, 'error listener detached after probe settles')
})

test('probeStunNatType aborts immediately on fatal ENETUNREACH socket error after ignoring non-fatal errors', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const socket = new FakeStunSocket()
  const probe = probeStunNatType({
    primaryHost: '127.0.0.1',
    primaryPort: 40000,
    altPort: 40001,
    networkId: NET_ID,
    identity: PROBE_IDENTITY,
    socket,
    timeoutMs: 1500,
  })
  assert.equal(socket.sent.length, 2)
  socket.emit('error', Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }))
  socket.emit('error', Object.assign(new Error('network unreachable'), { code: 'ENETUNREACH' }))

  const result = await probe
  assert.deepEqual(result, { reflexiveEndpoint: null, natType: 'unknown', transportError: true })
  t.mock.timers.tick(5_000)
  await Promise.resolve()
  assert.equal(socket.sent.length, 2, 'fatal error clears retry timer and never resends')
  assert.equal(socket.listenerCount('error'), 0, 'error listener detached after fatal abort')
})

test('probeStunNatType catches a dead-socket retry send instead of throwing from the timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const socket = new FakeStunSocket()
  const probe = probeStunNatType({
    primaryHost: '127.0.0.1',
    primaryPort: 40000,
    altPort: 40001,
    networkId: NET_ID,
    identity: PROBE_IDENTITY,
    socket,
    timeoutMs: 1500,
  })
  assert.equal(socket.sent.length, 2)
  socket.closed = true
  t.mock.timers.tick(400)
  const result = await probe
  assert.deepEqual(result, { reflexiveEndpoint: null, natType: 'unknown', transportError: true })
  assert.equal(socket.sent.length, 2, 'the failed retry never reached the wire')
})

test('MF-1: aborting probeStunNatType (pre-aborted and mid-flight) resolves unknown, detaches listeners, and suppresses the retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())

  const preAborted = new AbortController()
  preAborted.abort()
  const preSocket = new FakeStunSocket()
  const preResult = await probeStunNatType({
    primaryHost: '127.0.0.1',
    primaryPort: 40000,
    altPort: 40001,
    networkId: NET_ID,
    identity: PROBE_IDENTITY,
    socket: preSocket,
    timeoutMs: 1500,
    signal: preAborted.signal,
  })
  assert.deepEqual(preResult, { reflexiveEndpoint: null, natType: 'unknown' })
  assert.equal(preSocket.sent.length, 0, 'pre-aborted probe sends nothing')
  for (const event of ['message', 'close', 'error']) {
    assert.equal(preSocket.listenerCount(event), 0, `pre-aborted probe leaves no ${event} listener`)
  }

  const controller = new AbortController()
  const socket = new FakeStunSocket()
  const probe = probeStunNatType({
    primaryHost: '127.0.0.1',
    primaryPort: 40000,
    altPort: 40001,
    networkId: NET_ID,
    identity: PROBE_IDENTITY,
    socket,
    timeoutMs: 1500,
    signal: controller.signal,
  })
  assert.equal(socket.sent.length, 2, 'both slots probed before abort')
  assert.equal(socket.listenerCount('message'), 1, 'probe listener attached while in flight')
  controller.abort()
  const result = await probe
  assert.deepEqual(result, { reflexiveEndpoint: null, natType: 'unknown' })
  for (const event of ['message', 'close', 'error']) {
    assert.equal(socket.listenerCount(event), 0, `aborted probe detaches its ${event} listener`)
  }
  t.mock.timers.tick(5_000)
  await Promise.resolve()
  assert.equal(socket.sent.length, 2, 'aborted probe never fires the 400ms retry')
  assert.equal(socket.closed, false, 'the reused socket stays open')
})

test('two managers punch through real loopback UDP and derive interop E2EE ciphers < 200ms', async () => {
  const bReceived = defer()
  const pair = await establishPair({}, {
    onEncryptedFrame: (header, plaintext) => bReceived.resolve({ header, plaintext }),
  })
  try {
    const { A, B, mgrA, mgrB, sockB, events, aReady, bReady } = pair
    assert.equal(aReady.id, B.nodeId)
    assert.equal(bReady.id, A.nodeId)
    assert.equal(events.aFallback, 0, 'no fallback on success')
    assert.equal(events.bFallback, 0)
    assert.equal(aReady.info.mode, 'lan', 'loopback classifies as LAN')
    assert.equal(aReady.info.endpoint, endpointOf(sockB))
    assert.equal(typeof aReady.info.rttMs, 'number')
    assert.ok(aReady.info.rttMs >= 0)
    // Self-certifying handshake produced strictly direction-isolated keys.
    const aCiphers = mgrA.sessionCiphers(B.nodeId)
    const bCiphers = mgrB.sessionCiphers(A.nodeId)
    assert.ok(aCiphers, 'A derived session ciphers')
    assert.ok(bCiphers, 'B derived session ciphers (passive side too)')
    assert.equal(aCiphers.txKeyHex, bCiphers.rxKeyHex, 'A tx === B rx')
    assert.equal(aCiphers.rxKeyHex, bCiphers.txKeyHex, 'A rx === B tx')
    // The direct path carries sealed application frames end to end.
    const sender = mgrA.frameSenderFor(B.nodeId)
    sender(PeerFrameType.DATA, 7, Buffer.from('secret payload'), 0)
    const received = await withTimeout(bReceived.promise, 250, 'sealed frame on the direct path')
    assert.equal(Buffer.from(received.plaintext).toString(), 'secret payload')
    assert.equal(received.header.srcNodeId, A.nodeId)
    assert.equal(received.header.streamId, 7)
    // Success cancels the punch window: advancing far past 1000ms fires nothing.
    pair.clockA.advance(10_000)
    assert.equal(events.aFallback, 0, 'window timer was cleared on success')
  } finally {
    await closeManager({ mgr: pair.mgrA, socket: pair.sockA })
    await closeManager({ mgr: pair.mgrB, socket: pair.sockB })
  }
})

test('an ARQ stream rides the punched direct path end to end', async () => {
  let arqA = null
  let arqB = null
  const bParts = []
  const bDone = defer()
  const pair = await establishPair({
    onEncryptedFrame: (header, plaintext) => {
      if (arqA) arqA.handleFrame(header.frameType, header.streamId, plaintext, header.ack)
    },
  }, {
    onEncryptedFrame: (header, plaintext) => {
      if (!arqB) return
      arqB.handleFrame(header.frameType, header.streamId, plaintext, header.ack)
    },
  })
  const { A, B, mgrA, mgrB } = pair
  try {
    arqA = new PeerArqSession({
      sendFrame: mgrA.frameSenderFor(B.nodeId),
      onStreamData: () => {},
    })
    arqB = new PeerArqSession({
      sendFrame: mgrB.frameSenderFor(A.nodeId),
      onStreamData: (_streamId, chunk, final) => {
        bParts.push(Buffer.from(chunk))
        if (final) bDone.resolve(Buffer.concat(bParts))
      },
    })
    const payload = randomBytes(300 * 1024)
    const hash = createHash('sha256').update(payload).digest('hex')
    const send = (async () => {
      for (let offset = 0; offset < payload.length; offset += 16 * 1024) {
        const chunk = payload.subarray(offset, offset + 16 * 1024)
        while (!arqA.tryWrite(1, chunk)) await arqA.waitWritable(1, chunk.length)
      }
      await arqA.finish(1)
    })()
    const [out] = await withTimeout(Promise.all([bDone.promise, send]), 10_000, 'ARQ payload over the direct path')
    assert.equal(out.length, payload.length, 'zero bytes lost over UDP direct')
    assert.equal(createHash('sha256').update(out).digest('hex'), hash, 'SHA-256 identical over the direct path')
  } finally {
    arqA?.closeAll()
    arqB?.closeAll()
    await closeManager({ mgr: pair.mgrA, socket: pair.sockA })
    await closeManager({ mgr: pair.mgrB, socket: pair.sockB })
  }
})

test('punch establishment completes within 200ms wall clock', async () => {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const ready = defer()
  const { mgr: mgrA, socket: sockA } = await makeManager(A, manualClock(), {
    onDirectReady: (id, info) => ready.resolve({ id, info }),
  })
  const { mgr: mgrB, socket: sockB } = await makeManager(B, manualClock(), {})
  mgrB.beginPunch({ peerNodeId: A.nodeId, peerPublicKeyHex: A.publicKeyHex, lanEndpoints: [] })
  try {
    const t0 = Date.now()
    mgrA.beginPunch({
      peerNodeId: B.nodeId,
      peerPublicKeyHex: B.publicKeyHex,
      lanEndpoints: [endpointOf(sockB)],
      reflexiveEndpoint: null,
    })
    const info = await withTimeout(ready.promise, 200, 'onDirectReady within 200ms')
    assert.ok(Date.now() - t0 < 200, `established in ${Date.now() - t0}ms`)
    assert.equal(info.id, B.nodeId)
  } finally {
    await closeManager({ mgr: mgrA, socket: sockA })
    await closeManager({ mgr: mgrB, socket: sockB })
  }
})

test('beginPunch refuses an identity whose nodeId is not the hash of its key', async () => {
  const identity = generatePeerIdentity()
  const { mgr, socket } = await makeManager(identity, manualClock())
  try {
    const stranger = generatePeerIdentity()
    assert.throws(() => mgr.beginPunch({
      peerNodeId: 'deadbeef',
      peerPublicKeyHex: stranger.publicKeyHex,
      lanEndpoints: ['127.0.0.1:1'],
    }), TypeError, 'forged nodeId/publicKey binding rejected')
    assert.throws(() => mgr.beginPunch({
      peerNodeId: identity.nodeId,
      peerPublicKeyHex: identity.publicKeyHex,
      lanEndpoints: ['127.0.0.1:1'],
    }), TypeError, 'punching yourself rejected')
  } finally {
    await closeManager({ mgr, socket })
  }
})

test('handlePacket drops garbage and cross-network control packets without side effects', async () => {
  const identity = generatePeerIdentity()
  const { mgr, socket } = await makeManager(identity, manualClock())
  const stranger = generatePeerIdentity()
  try {
    mgr.handlePacket(Buffer.from('not json at all'), { address: '127.0.0.1', port: 1 })
    mgr.handlePacket(randomBytes(64), { address: '127.0.0.1', port: 1 })
    mgr.handlePacket(Buffer.from(JSON.stringify({ zr: 1, kind: 'zr-hello' })), { address: '127.0.0.1', port: 1 })
    mgr.handlePacket(buildPeerHandshakeEnvelope({
      kind: 'hello',
      networkId: '0000000000000000',
      identity: stranger,
      selfEphPubHex: randomBytes(32).toString('hex'),
      peerNodeId: identity.nodeId,
      peerEphPubHex: null,
      nonce: randomBytes(8).toString('hex'),
      timestamp: 12345,
    }), { address: '127.0.0.1', port: 1 })
    assert.equal(mgr.sessionCiphers(stranger.nodeId), null, 'no session materialized')
  } finally {
    await closeManager({ mgr, socket })
  }
})

test('fallback fires exactly once, at exactly 1000ms of virtual time', async () => {
  const identity = generatePeerIdentity()
  const peer = generatePeerIdentity()
  const blocker = await openSocket()
  const deadPort = blocker.address().port
  blocker.close()
  await waitClose(blocker)
  const clock = manualClock()
  const fallbacks = []
  const { mgr, socket } = await makeManager(identity, clock, {
    onPunchFallback: (id) => fallbacks.push(id),
  })
  try {
    mgr.beginPunch({
      peerNodeId: peer.nodeId,
      peerPublicKeyHex: peer.publicKeyHex,
      lanEndpoints: [`127.0.0.1:${deadPort}`],
      reflexiveEndpoint: null,
    })
    clock.advance(999)
    assert.deepEqual(fallbacks, [], 'no fallback before the window expires')
    clock.advance(1)
    assert.deepEqual(fallbacks, [peer.nodeId], 'fallback at exactly 1000ms')
    clock.advance(2000)
    assert.equal(fallbacks.length, 1, 'fallback fires exactly once per window')
    // The silent reprobe backs off 3s/8s/25s/60s/120s/300s: the first retry fires at
    // t=4000 and runs its OWN 1000ms window.
    clock.advance(1_000)
    assert.equal(fallbacks.length, 1, 'reprobe start is silent')
    clock.advance(999)
    assert.equal(fallbacks.length, 1)
    clock.advance(1)
    assert.equal(fallbacks.length, 2, 'the reprobe round has its own window')
    clock.advance(8_000)
    assert.equal(fallbacks.length, 2, 'second reprobe start is silent')
    clock.advance(1_000)
    assert.equal(fallbacks.length, 3, 'the second reprobe round fires fallback once')
    clock.advance(25_000)
    assert.equal(fallbacks.length, 3, 'third reprobe start is silent')
    clock.advance(1_000)
    assert.equal(fallbacks.length, 4, 'the third reprobe round fires fallback once')
  } finally {
    await closeManager({ mgr, socket })
  }
})

test('silent reprobe after fallback upgrades to direct once the endpoint comes alive', async () => {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const blocker = await openSocket()
  const deadPort = blocker.address().port
  blocker.close()
  await waitClose(blocker)

  const clockA = manualClock()
  const events = { ready: [], fallback: 0 }
  const readyDefer = defer()
  const { mgr: mgrA, socket: sockA } = await makeManager(A, clockA, {
    onDirectReady: (id, info) => {
      events.ready.push({ id, info })
      readyDefer.resolve({ id, info })
    },
    onPunchFallback: () => { events.fallback += 1 },
  })
  await mgrA.ready()
  mgrA.beginPunch({
    peerNodeId: B.nodeId,
    peerPublicKeyHex: B.publicKeyHex,
    lanEndpoints: [`127.0.0.1:${deadPort}`],
    reflexiveEndpoint: null,
  })
  clockA.advance(1000)
  assert.equal(events.fallback, 1, 'fallback fired for the blocked network')

  // "The network unblocks": B's real UDP socket now lives on that exact port.
  const bReady = defer()
  const { mgr: mgrB, socket: sockB } = await makeManager(B, manualClock(), {
    onDirectReady: (id, info) => bReady.resolve({ id, info }),
  }, deadPort)
  try {
    mgrB.beginPunch({ peerNodeId: A.nodeId, peerPublicKeyHex: A.publicKeyHex, lanEndpoints: [] })
    assert.equal(sockB.address().port, deadPort)

    // The first silent reprobe (3s tier) fires and the fresh HELLO reaches B.
    clockA.advance(3_000)
    const aInfo = await withTimeout(readyDefer.promise, 250, 'reprobe upgraded to direct')
    const bInfo = await withTimeout(bReady.promise, 250, 'B saw the reprobe too')
    assert.equal(events.fallback, 1, 'no extra fallback fired')
    assert.deepEqual(events.ready.map((entry) => entry.id), [B.nodeId])
    assert.equal(aInfo.info.endpoint, endpointOf(sockB))
    assert.equal(bInfo.id, A.nodeId)
    assert.equal(mgrA.sessionCiphers(B.nodeId).txKeyHex, mgrB.sessionCiphers(A.nodeId).rxKeyHex)
  } finally {
    await closeManager({ mgr: mgrA, socket: sockA })
    await closeManager({ mgr: mgrB, socket: sockB })
  }
})

test('keepalive: pings are answered; 3 unanswered cycles trigger onDirectLost; reprobe keeps flying', async () => {
  const pair = await establishPair()
  const { A, B, clockA, mgrA, mgrB, sockB, events } = pair
  try {
    const handshakeRtt = mgrA.sessionRttMs(B.nodeId)
    assert.ok(typeof handshakeRtt === 'number' && handshakeRtt >= 0, `handshake RTT recorded (got ${handshakeRtt})`)
    // Four ANSWERED keepalive cycles: if the PING/PONG loop were broken,
    // the 4th tick would see 15s of silence and declare the path lost.
    for (let cycle = 1; cycle <= 4; cycle++) {
      clockA.advance(5000)
      await sleep(10)
      assert.deepEqual(events.aLost, [], `answered cycle ${cycle} must not declare loss`)
    }
    assert.equal(events.aFallback, 0)

    // B goes silent (closed socket → no more PONGs). Exactly three
    // keepalive periods of silence (15s) declare the path lost.
    const bPort = sockB.address().port
    await closeManager({ mgr: mgrB, socket: sockB })
    clockA.advance(5000)
    await sleep(2)
    assert.deepEqual(events.aLost, [], 'one silent period is not enough')
    clockA.advance(5000)
    await sleep(2)
    assert.deepEqual(events.aLost, [], 'two silent periods is not enough')
    clockA.advance(5000)
    assert.deepEqual(events.aLost.map((entry) => entry.id), [B.nodeId], 'three silent periods (15s) declare the direct path lost')
    assert.equal(events.aFallback, 0, 'keepalive loss is not a punch fallback')

    // The background reprobe survives the lost event and keeps flying HELLOs (3s first tier).
    const raw = await openSocket('127.0.0.1', bPort)
    const helloDefer = defer()
    raw.once('message', (buf) => helloDefer.resolve(JSON.parse(buf.toString('utf8'))))
    clockA.advance(3_000)
    const hello = await withTimeout(helloDefer.promise, 250, 'reprobe HELLO after direct lost')
    assert.equal(hello.kind, 'zr-hello')
    assert.equal(hello.nodeId, A.nodeId)
    raw.close()
    await waitClose(raw)
  } finally {
    await closeManager({ mgr: mgrA, socket: pair.sockA })
  }
})

test('close() clears every timer handle, closes the socket, and is idempotent', async () => {
  const identity = generatePeerIdentity()
  const blocker = await openSocket()
  const deadPort = blocker.address().port
  blocker.close()
  await waitClose(blocker)
  const clock = manualClock()
  const events = { ready: 0, fallback: 0, lost: 0 }
  const { mgr, socket } = await makeManager(identity, clock, {
    onDirectReady: () => { events.ready += 1 },
    onPunchFallback: () => { events.fallback += 1 },
    onDirectLost: () => { events.lost += 1 },
  })
  const peer = generatePeerIdentity()
  mgr.beginPunch({
    peerNodeId: peer.nodeId,
    peerPublicKeyHex: peer.publicKeyHex,
    lanEndpoints: [`127.0.0.1:${deadPort}`],
    reflexiveEndpoint: null,
  })
  assert.ok(clock.pendingCount() > 0, 'punch timers are pending before close')
  const closed = waitClose(socket)
  mgr.close()
  await closed
  mgr.close()
  assert.equal(clock.pendingCount(), 0, 'zero timer handles after close')
  clock.advance(10 * 60_000)
  assert.deepEqual(events, { ready: 0, fallback: 0, lost: 0 }, 'no callbacks after close')
  mgr.handlePacket(Buffer.from('junk'), { address: '127.0.0.1', port: 1 })
  assert.equal(mgr.sessionCiphers(peer.nodeId), null, 'sessions are gone after close')
})

test('asymmetric one-way UDP (A -> B arrives, B -> A dropped) never puts B into a one-way direct blackhole', async () => {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const clockA = manualClock()
  const clockB = manualClock()
  const readyA = []
  const readyB = []
  const fallbackA = []
  const dataAtA = []

  const { mgr: mgrA, socket: sockA } = await makeManager(A, clockA, {
    onDirectReady: (id, info) => readyA.push({ id, info }),
    onPunchFallback: (id) => fallbackA.push(id),
    onEncryptedFrame: (header, plaintext) => dataAtA.push({ id: header.srcNodeId, text: Buffer.from(plaintext).toString('utf8') }),
  })
  const { mgr: mgrB, socket: sockB } = await makeManager(B, clockB, {
    onDirectReady: (id, info) => readyB.push({ id, info }),
    onPunchFallback: () => {},
  })
  let blockBtoA = true
  const realSendB = sockB.send.bind(sockB)
  sockB.send = (buf, port, address, cb) => {
    if (blockBtoA && port === sockA.address().port) {
      if (typeof cb === 'function') cb(null)
      return
    }
    return realSendB(buf, port, address, cb)
  }

  try {
    const portA = sockA.address().port
    const portB = sockB.address().port
    mgrB.beginPunch({
      peerNodeId: A.nodeId,
      peerPublicKeyHex: A.publicKeyHex,
      lanEndpoints: [`127.0.0.1:${portA}`],
      reflexiveEndpoint: null,
    })
    mgrA.beginPunch({
      peerNodeId: B.nodeId,
      peerPublicKeyHex: B.publicKeyHex,
      lanEndpoints: [`127.0.0.1:${portB}`],
      reflexiveEndpoint: null,
    })

    await sleep(30)
    clockA.advance(250)
    await sleep(30)
    clockA.advance(1000)
    await sleep(20)

    assert.deepEqual(fallbackA, [B.nodeId], 'A falls back after 1000ms punch window')
    assert.equal(readyA.length, 0, 'A never received B -> A packets, so A is not direct')
    assert.equal(
      readyB.length,
      0,
      'B MUST NOT enter direct on unconfirmed inbound zr-hello alone (otherwise B blackholes all outbound stream frames!)',
    )

    // Now unblock B -> A and trigger A's first-tier reprobe: 3-way confirmation completes on both sides!
    blockBtoA = false
    clockA.advance(5_000)
    await waitFor(
      () => readyA.length > 0 && readyB.length > 0,
      { timeoutMs: 500, intervalMs: 10, label: 'both A and B enter direct once B -> A UDP is reachable' },
    )
    assert.equal(readyA.length, 1)
    assert.equal(readyB.length, 1)

    mgrB.frameSenderFor(A.nodeId)(PeerFrameType.DATA, 7, Buffer.from('live-reply'), 0)
    await waitFor(
      () => dataAtA.length > 0,
      { timeoutMs: 250, intervalMs: 5, label: 'B -> A encrypted stream frame arrives after 3-way direct confirmation' },
    )
    assert.deepEqual(dataAtA, [{ id: B.nodeId, text: 'live-reply' }])
  } finally {
    await closeManager({ mgr: mgrA, socket: sockA })
    await closeManager({ mgr: mgrB, socket: sockB })
  }
})

test('beginPunch on an already-direct peer preserves live session ciphers without dropping frames', async () => {
  const receivedByA = []
  const pair = await establishPair({
    onEncryptedFrame: (_header, plaintext) => receivedByA.push(Buffer.from(plaintext).toString('utf8')),
  })
  try {
    pair.mgrB.beginPunch({
      peerNodeId: pair.A.nodeId,
      peerPublicKeyHex: pair.A.publicKeyHex,
      lanEndpoints: [`127.0.0.1:${pair.sockA.address().port}`],
      reflexiveEndpoint: `203.0.113.9:${pair.sockA.address().port}`,
    })
    assert.notEqual(pair.mgrB.sessionCiphers(pair.A.nodeId), null, 'live direct session ciphers must not be wiped')

    pair.mgrB.frameSenderFor(pair.A.nodeId)(PeerFrameType.DATA, 1, Buffer.from('still-connected'), 0)
    await waitFor(
      () => receivedByA.length > 0,
      { timeoutMs: 250, intervalMs: 5, label: 'frame delivered over preserved direct session' },
    )
    assert.deepEqual(receivedByA, ['still-connected'])
  } finally {
    await closeManager({ mgr: pair.mgrA, socket: pair.sockA })
    await closeManager({ mgr: pair.mgrB, socket: pair.sockB })
  }
})

test('keepalive loss fires at exactly lastSeen+15000 across receive phases, not at the next PING tick', async () => {
  // Phase 1: last valid receive at t=0 (silent from establishment) → loss at exactly 15000.
  {
    const pair = await establishPair()
    const { B, clockA, mgrA, mgrB, sockB, events } = pair
    try {
      await closeManager({ mgr: mgrB, socket: sockB })
      clockA.advance(14_999)
      assert.deepEqual(events.aLost, [], '14999ms after the last receive is not enough')
      clockA.advance(1)
      assert.deepEqual(events.aLost.map((entry) => entry.id), [B.nodeId], 'loss at exactly lastSeen+15000')
    } finally {
      await closeManager({ mgr: mgrA, socket: pair.sockA })
    }
  }
  // Phase 2: last valid receive at t=2000 (between PING ticks) → loss at exactly 17000.
  {
    const pair = await establishPair()
    const { B, clockA, mgrA, mgrB, sockB, events } = pair
    try {
      clockA.advance(2_000)
      mgrB.frameSenderFor(pair.A.nodeId)(PeerFrameType.DATA, 1, Buffer.from('late-frame'), 0)
      await waitFor(() => mgrA.peerState(B.nodeId)?.recentRxAgeMs === 0, { timeoutMs: 2000 })
      await closeManager({ mgr: mgrB, socket: sockB })
      clockA.advance(14_999)
      assert.deepEqual(events.aLost, [], 'not lost before lastSeen+15000 even across a PING tick')
      clockA.advance(1)
      assert.deepEqual(events.aLost.map((entry) => entry.id), [B.nodeId], 'loss at exactly lastReceived(2000)+15000, not the 20000 tick')
      clockA.advance(3_000)
      assert.equal(events.aLost.length, 1, 'no duplicate loss at the old 5s tick moment')
    } finally {
      await closeManager({ mgr: mgrA, socket: pair.sockA })
      await closeManager({ mgr: mgrB, socket: sockB })
    }
  }
  // Phase 3: last valid receive at t=5200 (just after a PING tick) → loss at exactly 20200.
  {
    const pair = await establishPair()
    const { B, clockA, mgrA, mgrB, sockB, events } = pair
    try {
      clockA.advance(5_200)
      await waitFor(() => mgrA.peerState(B.nodeId)?.recentRxAgeMs === 0, { timeoutMs: 2000 })
      await closeManager({ mgr: mgrB, socket: sockB })
      clockA.advance(14_999)
      assert.deepEqual(events.aLost, [], 'silent PING ticks before the deadline never declare loss')
      clockA.advance(1)
      assert.deepEqual(events.aLost.map((entry) => entry.id), [B.nodeId], 'loss at exactly lastReceived(5200)+15000')
    } finally {
      await closeManager({ mgr: mgrA, socket: pair.sockA })
      await closeManager({ mgr: mgrB, socket: sockB })
    }
  }
})

test('dropPeer during direct cancels the loss deadline: no late lost fires, no resurrection', async () => {
  const pair = await establishPair()
  const { B, clockA, mgrA, mgrB, sockB, sockA, events } = pair
  try {
    mgrA.dropPeer(B.nodeId)
    await closeManager({ mgr: mgrB, socket: sockB })
    clockA.advance(60_000)
    assert.deepEqual(events.aLost, [], 'dropped peer has no loss deadline left to fire')
    assert.equal(events.aReady.length, 1, 'a dropped session is never re-promoted to direct')
    assert.equal(events.aFallback, 0, 'no punch fallback without an active punch round')
  } finally {
    await closeManager({ mgr: mgrA, socket: sockA })
  }
})

test('a keepalive loss fires exactly once; the silent reprobe never re-enters direct on its own', async () => {
  const pair = await establishPair()
  const { B, clockA, mgrA, mgrB, sockB, sockA, events } = pair
  try {
    await closeManager({ mgr: mgrB, socket: sockB })
    clockA.advance(15_000)
    assert.deepEqual(events.aLost.map((entry) => entry.id), [B.nodeId], 'loss declared once at the deadline')
    clockA.advance(3_000)
    assert.equal(events.aLost.length, 1, 'loss never fires twice for one direct epoch')
    assert.equal(events.aReady.length, 1, 'no direct re-entry without a successful handshake')
    assert.equal(events.aFallback, 0, 'reprobe HELLOs alone stay silent (window not yet expired)')
  } finally {
    await closeManager({ mgr: mgrA, socket: sockA })
  }
})

/**
 * Real-clock pair (PC-04): both managers run the production `realClock`
 * timer path with shortened keepAliveMs=120 / keepAliveLostFrames=3 so the
 * real `setTimeout` re-arming path runs end-to-end in milliseconds (default
 * 15s arithmetic is pinned by the manualClock tests above).
 */
async function establishPairReal(hooksA = {}, hooksB = {}) {
  return establishPair(
    { keepAliveMs: 120, keepAliveLostFrames: 3, ...hooksA },
    { keepAliveMs: 120, keepAliveLostFrames: 3, ...hooksB },
    () => undefined,
  )
}

test('real-clock keepalive: healthy session runs past three cycles without a false loss; hard silence trips at lastSeen+360', async () => {
  const rxAt = []
  const pair = await establishPairReal({
    onEncryptedFrame: () => rxAt.push(Date.now()),
  })
  const { B, mgrA, mgrB, sockB, sockA, events } = pair
  try {
    await sleep(420)
    assert.deepEqual(events.aLost, [], 'a healthy session never false-loses past three keepalive cycles')
    mgrB.frameSenderFor(pair.A.nodeId)(PeerFrameType.DATA, 1, Buffer.from('last-frame'), 0)
    await waitFor(
      () => rxAt.length > 0,
      { timeoutMs: 2_000, intervalMs: 5, label: 'the last frame reaches A' },
    )
    const lastRx = rxAt[0]
    await closeManager({ mgr: mgrB, socket: sockB })
    await waitFor(
      () => events.aLost.length > 0,
      { timeoutMs: 3_000, intervalMs: 10, label: 'onDirectLost within 3s of hard silence' },
    )
    const delay = events.aLost[0].at - lastRx
    assert.equal(events.aLost[0].id, B.nodeId)
    assert.ok(delay >= 340, `loss no earlier than lastSeen+360ms (got ${delay}ms)`)
  } finally {
    await closeManager({ mgr: mgrA, socket: sockA })
  }
})

test('real-clock keepalive: a receive between PING ticks moves the loss to that receive+360, not the next tick', async () => {
  const rxAt = []
  const pair = await establishPairReal({
    onEncryptedFrame: () => rxAt.push(Date.now()),
  })
  const { mgrA, mgrB, sockB, sockA, events } = pair
  try {
    await sleep(160)
    mgrB.frameSenderFor(pair.A.nodeId)(PeerFrameType.DATA, 1, Buffer.from('last-frame'), 0)
    await waitFor(
      () => rxAt.length > 0,
      { timeoutMs: 2_000, intervalMs: 5, label: 'the last frame reaches A' },
    )
    const lastRx = rxAt[0]
    await closeManager({ mgr: mgrB, socket: sockB })
    await waitFor(
      () => events.aLost.length > 0,
      { timeoutMs: 3_000, intervalMs: 10, label: 'onDirectLost within 3s of hard silence' },
    )
    const delay = events.aLost[0].at - lastRx
    assert.ok(delay >= 340, `loss no earlier than lastReceive+360ms (got ${delay}ms)`)
  } finally {
    await closeManager({ mgr: mgrA, socket: sockA })
  }
})

test('PC-V1: incoming recovery handshake survives the local reprobe deadline', async () => {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const clockA = manualClock()
  const clockB = manualClock()
  const packets = []
  const sockets = new Map()
  const socketAt = (port) => {
    const socket = new EventEmitter()
    socket.address = () => ({ address: '127.0.0.1', port })
    socket.send = (bytes, targetPort) => packets.push({ bytes: Buffer.from(bytes), from: port, to: targetPort })
    socket.close = () => socket.removeAllListeners()
    sockets.set(port, socket)
    return socket
  }
  const deliver = () => {
    const packet = packets.shift()
    assert.ok(packet, 'a normal handshake packet is queued')
    sockets.get(packet.to)?.emit('message', packet.bytes, { address: '127.0.0.1', port: packet.from })
  }
  let readyA = 0
  let readyB = 0
  const a = new PeerPunchManager({ networkId: NET_ID, identity: A, clock: clockA, socket: socketAt(41001), onDirectReady: () => readyA++ })
  const b = new PeerPunchManager({ networkId: NET_ID, identity: B, clock: clockB, socket: socketAt(41002), onDirectReady: () => readyB++ })
  try {
    // A has no reachable advertised address for B; B can reach A and A can
    // reply to B's observed source. Both initial windows expire while offline.
    a.beginPunch({ peerNodeId: B.nodeId, peerPublicKeyHex: B.publicKeyHex, lanEndpoints: [] })
    b.beginPunch({ peerNodeId: A.nodeId, peerPublicKeyHex: A.publicKeyHex, lanEndpoints: ['127.0.0.1:41001'] })
    clockA.advance(1000)
    clockB.advance(1000)
    packets.length = 0
    clockA.advance(2_999)
    clockB.advance(3_000)
    deliver() // B's fresh HELLO reaches A just before A's scheduled reprobe.
    deliver() // A's ACK reaches B; B now has a confirmed path.
    assert.equal(readyB, 1)
    clockA.advance(1) // Cross A's old reprobe deadline before B's ACK arrives.
    for (let budget = 30; packets.length > 0; budget--) {
      assert.ok(budget > 0, 'normal handshake exchange is finite')
      deliver()
    }
    assert.equal(readyA, 1, 'A must finish the same exchange instead of discarding its pending challenge')
    assert.ok(a.sessionCiphers(B.nodeId))
    assert.ok(b.sessionCiphers(A.nodeId))
  } finally {
    a.close()
    b.close()
    assert.equal(clockA.pendingCount(), 0)
    assert.equal(clockB.pendingCount(), 0)
  }
})

/**
 * Crafted-frame harness: spies A's outbound PINGs, decrypts them under B's
 * session ciphers, and injects arbitrary B→A frames straight into
 * mgrA.handlePacket (bypassing the socket so timing stays deterministic).
 * Returns the pair plus a `frameOf` builder whose seq stays ahead of every
 * real B→A sequence number so the replay window always admits it.
 */
async function craftedPair(hooksA = {}) {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const clockA = manualClock()
  const clockB = manualClock()
  const aPings = []
  const sockA = await openSocket('127.0.0.1')
  const sockB = await openSocket('127.0.0.1')
  const origSend = sockA.send.bind(sockA)
  sockA.send = (buf, ...rest) => {
    const header = decodeFrameHeader(buf)
    if (header && header.frameType === PeerFrameType.PING) aPings.push(Buffer.from(buf))
    return origSend(buf, ...rest)
  }
  const readyA = defer()
  const readyB = defer()
  const mgrA = new PeerPunchManager({ networkId: NET_ID, identity: A, socket: sockA, clock: clockA, onDirectReady: readyA.resolve, ...hooksA })
  const mgrB = new PeerPunchManager({ networkId: NET_ID, identity: B, socket: sockB, clock: clockB, onDirectReady: readyB.resolve })
  await mgrA.ready(); await mgrB.ready()
  mgrB.beginPunch({ peerNodeId: A.nodeId, peerPublicKeyHex: A.publicKeyHex, lanEndpoints: [] })
  mgrA.beginPunch({ peerNodeId: B.nodeId, peerPublicKeyHex: B.publicKeyHex, lanEndpoints: [endpointOf(sockB)], reflexiveEndpoint: null })
  await withTimeout(readyA.promise, 1000, 'A ready')
  await withTimeout(readyB.promise, 1000, 'B ready')
  const bCiphers = mgrB.sessionCiphers(A.nodeId)
  assert.ok(bCiphers, 'B derived session ciphers for A')
  let seq = 10_000n
  const frameOf = (frameType, payload) => packEncryptedFrame(
    { frameType, srcNodeId: B.nodeId, dstNodeId: A.nodeId, streamId: 0, seq: seq++, ack: 0 },
    payload,
    bCiphers,
  )
  const rinfoB = { address: '127.0.0.1', port: 65534 } // unseen endpoint — also pins the re-anchor path
  const lastPingPayload = () => {
    const opened = unpackEncryptedFrame(aPings[aPings.length - 1], bCiphers)
    assert.ok(opened, 'A\'s keepalive PING decrypts under B\'s ciphers')
    return opened.plaintext
  }
  return { A, B, clockA, mgrA, mgrB, sockA, sockB, aPings, bCiphers, frameOf, rinfoB, lastPingPayload }
}

test('T1: a PONG only samples when it echoes the in-flight PING payload; stale and foreign PONGs are ignored', async () => {
  const samples = []
  const unanswered = []
  const env = await craftedPair({
    onRttSample: (_id, rtt) => samples.push(rtt),
    onPingUnanswered: (id) => unanswered.push(id),
  })
  const { B, clockA, mgrA, mgrB, sockB, aPings, frameOf, rinfoB, lastPingPayload } = env
  try {
    assert.ok(aPings.length >= 1, 'the immediate handshake PING was captured')
    // still be outstanding (or is ignored if already answered) — afterwards
    // no PING is in flight for sure.
    mgrA.handlePacket(frameOf(PeerFrameType.PONG, lastPingPayload()), rinfoB)
    await sleep(10)
    const baseline = samples.length

    // A forged PONG while nothing is in flight: ignored, no sample.
    mgrA.handlePacket(frameOf(PeerFrameType.PONG, randomBytes(8)), rinfoB)
    await sleep(10)
    assert.equal(samples.length, baseline, 'a PONG with nothing outstanding never samples')

    // B dies; the next tick sends PING#1, nothing answers it.
    await closeManager({ mgr: mgrB, socket: sockB })
    clockA.advance(5_000)
    assert.deepEqual(unanswered, [], 'no miss while the first PING is merely in flight')
    const payload1 = lastPingPayload()
    assert.equal(payload1.length, 8, 'the PING payload is the stored 8-byte random')

    // Wrong payload for the in-flight PING: ignored — PING#1 stays outstanding.
    mgrA.handlePacket(frameOf(PeerFrameType.PONG, randomBytes(8)), rinfoB)
    await sleep(10)
    assert.equal(samples.length, baseline, 'a wrong-payload PONG never produces a sample')
    clockA.advance(5_000)
    assert.deepEqual(unanswered, [B.nodeId], 'the uncleared PING counts as one unanswered tick')

    mgrA.handlePacket(frameOf(PeerFrameType.PONG, payload1), rinfoB)
    await sleep(10)
    assert.equal(samples.length, baseline, 'a stale PONG echoing a superseded PING is ignored')

    // The PONG echoing the current in-flight PING#2 finally samples.
    clockA.advance(4_000)
    mgrA.handlePacket(frameOf(PeerFrameType.PONG, lastPingPayload()), rinfoB)
    await sleep(10)
    assert.equal(samples.length, baseline + 1, 'only the matching PONG samples')
    assert.equal(samples[samples.length - 1], 4_000, 'RTT measured against the matching PING send time')
    clockA.advance(1_000)
    assert.equal(unanswered.length, 1, 'the answered PING cleared the outstanding marker')
  } finally {
    await closeManager({ mgr: mgrA, socket: env.sockA })
  }
})

test('T1: each silent keepalive tick reports onPingUnanswered; a matching PONG clears the outstanding PING', async () => {
  const samples = []
  const unanswered = []
  const env = await craftedPair({
    onRttSample: (_id, rtt) => samples.push(rtt),
    onPingUnanswered: (id) => unanswered.push(id),
  })
  const { B, clockA, mgrA, mgrB, sockB, frameOf, rinfoB, lastPingPayload } = env
  try {
    // Drain the immediate PING the same deterministic way, then kill B.
    mgrA.handlePacket(frameOf(PeerFrameType.PONG, lastPingPayload()), rinfoB)
    await closeManager({ mgr: mgrB, socket: sockB })

    clockA.advance(5_000)
    clockA.advance(5_000)
    // Any authenticated frame refreshes the loss clock without answering the
    // PING — a crafted peer PING keeps the session alive past the 15s loss
    // deadline so a second miss can be observed.
    mgrA.handlePacket(frameOf(PeerFrameType.PING, randomBytes(8)), rinfoB)
    clockA.advance(5_000)
    assert.deepEqual(unanswered, [B.nodeId, B.nodeId], 'one unanswered report per silent tick')

    // The matching PONG for PING#3 lands → the outstanding marker clears.
    mgrA.handlePacket(frameOf(PeerFrameType.PONG, lastPingPayload()), rinfoB)
    await sleep(10)
    clockA.advance(5_000)
    assert.equal(unanswered.length, 2, 'a matching PONG cleared the outstanding marker')
    // Refresh the loss clock again (any authenticated frame does it) so the
    // 15s deadline does not race the next tick.
    mgrA.handlePacket(frameOf(PeerFrameType.PING, randomBytes(8)), rinfoB)
    clockA.advance(5_000)
    assert.equal(unanswered.length, 3, 'the next silence reports as a new miss, not a reset-immune counter')
  } finally {
    await closeManager({ mgr: mgrA, socket: env.sockA })
  }
})

test('T4: the responder gets an immediate onRttSample; every keepalive PONG samples again; a throwing callback is swallowed', async () => {
  const aSamples = []
  const bSamples = []
  let aThrowOnce = true
  const pair = await establishPair(
    { onRttSample: (id, rtt) => {
        if (aThrowOnce) { aThrowOnce = false; throw new Error('listener exploded') }
        aSamples.push(rtt)
      } },
    { onRttSample: (id, rtt) => { bSamples.push(rtt) } },
  )
  try {
    // B's immediate completeDirect PING → A's PONG: a sample inside the
    // first RTT, no clock advance — the responder never had one before.
    await waitFor(() => bSamples.length > 0, { timeoutMs: 2000, intervalMs: 5, label: 'B first RTT sample' })
    assert.ok(bSamples[0] >= 0)
    // A's immediate PING can lose the race to B's cipher derivation
    // (B decrypts only after A's HELLO-ACK lands) — its sample then
    // arrives on a keepalive tick. The FIRST call to A's hook throws and
    // is consumed silently; wait for it, then the next tick must land a
    // real sample (state machine survived the listener bug). Two PINGs
    // in flight would yield only ONE sample — advance, observe, advance.
    pair.clockA.advance(5000)
    await waitFor(() => !aThrowOnce, { timeoutMs: 2000, intervalMs: 5, label: 'A first sample call arrived (and threw)' })
    pair.clockA.advance(5000)
    await waitFor(() => aSamples.length > 0, { timeoutMs: 2000, intervalMs: 5, label: 'A sample after a throwing listener' })
    pair.clockB.advance(5000)
    await waitFor(() => bSamples.length >= 2, { timeoutMs: 2000, intervalMs: 5, label: 'B second keepalive sample' })
    assert.ok(bSamples.every((rtt) => rtt >= 0))
  } finally {
    await closeManager({ mgr: pair.mgrA, socket: pair.sockA })
    await closeManager({ mgr: pair.mgrB, socket: pair.sockB })
  }
})

test('T4: one handshake sends exactly ONE immediate PING from each side', async () => {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const clockA = manualClock()
  const clockB = manualClock()
  const sockA = await openSocket('127.0.0.1')
  const sockB = await openSocket('127.0.0.1')
  const pingsSentByA = []
  const pingsSentByB = []
  const spy = (socket, sink) => {
    const orig = socket.send.bind(socket)
    socket.send = (buf, ...rest) => {
      const header = decodeFrameHeader(buf)
      if (header && header.frameType === PeerFrameType.PING) sink.push(buf)
      return orig(buf, ...rest)
    }
  }
  spy(sockA, pingsSentByA)
  spy(sockB, pingsSentByB)
  const readyA = defer()
  const readyB = defer()
  const mgrA = new PeerPunchManager({ networkId: NET_ID, identity: A, socket: sockA, clock: clockA, onDirectReady: readyA.resolve })
  const mgrB = new PeerPunchManager({ networkId: NET_ID, identity: B, socket: sockB, clock: clockB, onDirectReady: readyB.resolve })
  await mgrA.ready(); await mgrB.ready()
  try {
    mgrB.beginPunch({ peerNodeId: A.nodeId, peerPublicKeyHex: A.publicKeyHex, lanEndpoints: [] })
    mgrA.beginPunch({ peerNodeId: B.nodeId, peerPublicKeyHex: B.publicKeyHex, lanEndpoints: [endpointOf(sockB)], reflexiveEndpoint: null })
    await withTimeout(readyA.promise, 1000, 'A ready')
    await withTimeout(readyB.promise, 1000, 'B ready')
    await sleep(50)
    assert.equal(pingsSentByA.length, 1, `initiator sent exactly one immediate PING, got ${pingsSentByA.length}`)
    assert.equal(pingsSentByB.length, 1, `responder sent exactly one immediate PING, got ${pingsSentByB.length}`)
  } finally {
    await closeManager({ mgr: mgrA, socket: sockA })
    await closeManager({ mgr: mgrB, socket: sockB })
  }
})

test('T4: lanEndpoints() recomputes from live interfaces each call (injected interfaces)', async () => {
  let ifaces = { en0: [{ address: '10.0.0.5', family: 'IPv4', internal: false }] }
  const socket = await openSocket('127.0.0.1')
  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: generatePeerIdentity(),
    socket,
    clock: manualClock(),
    interfaces: () => ifaces,
  })
  await mgr.ready()
  try {
    const port = socket.address().port
    assert.deepEqual(mgr.lanEndpoints(), [`10.0.0.5:${port}`])
    ifaces = {
      en0: [{ address: '10.0.0.5', family: 'IPv4', internal: false }],
      en9: [{ address: '192.168.31.9', family: 'IPv4', internal: false }],
    }
    assert.deepEqual(mgr.lanEndpoints(), [`10.0.0.5:${port}`, `192.168.31.9:${port}`], 'a hot-plugged NIC shows up without re-creating the manager')
  } finally {
    await closeManager({ mgr, socket })
  }
})

test('T3: completeDirect immediate PING loss does not trigger onPingUnanswered; subsequent periodic misses count', async () => {
  const unanswered = []
  const env = await craftedPair({
    onPingUnanswered: (id) => unanswered.push(id),
  })
  const { B, clockA, mgrA, mgrB, sockB, frameOf, rinfoB, lastPingPayload } = env
  try {
    assert.ok(env.aPings.length >= 1)
    await closeManager({ mgr: mgrB, socket: sockB })

    // First keepalive tick (+5000): immediate PING was unanswered, MUST NOT count as a miss!
    clockA.advance(5_000)
    assert.deepEqual(unanswered, [], 'dropped immediate PING must not count toward missedPings')

    // Refresh loss clock so we stay within 15s deadline while testing two periodic misses.
    mgrA.handlePacket(frameOf(PeerFrameType.PING, randomBytes(8)), rinfoB)
    clockA.advance(5_000)
    assert.deepEqual(unanswered, [B.nodeId])
    mgrA.handlePacket(frameOf(PeerFrameType.PING, randomBytes(8)), rinfoB)
    clockA.advance(5_000)
    assert.deepEqual(unanswered, [B.nodeId, B.nodeId])

    assert.equal(lastPingPayload().length, 8)
  } finally {
    await closeManager({ mgr: mgrA, socket: env.sockA })
  }
})

test('T3: direct state onHello retries bounded challenge HELLOs when first reply HELLO drops', async () => {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const clockA = manualClock()
  const clockB = manualClock()
  const sockA = await openSocket('127.0.0.1')
  const sockB = await openSocket('127.0.0.1')
  let dropNextHelloFromB = false
  const origSendB = sockB.send.bind(sockB)
  sockB.send = (buf, ...rest) => {
    if (dropNextHelloFromB && buf[0] === 123) {
      try {
        const parsed = JSON.parse(buf.toString('utf8'))
        if (parsed.kind === 'zr-hello') {
          dropNextHelloFromB = false
          return
        }
      } catch {}
    }
    return origSendB(buf, ...rest)
  }
  const readyA = defer()
  const readyB = defer()
  const dataAtA = []
  const mgrA = new PeerPunchManager({
    networkId: NET_ID,
    identity: A,
    socket: sockA,
    clock: clockA,
    onDirectReady: () => readyA.resolve(),
    onEncryptedFrame: (_h, p) => dataAtA.push(Buffer.from(p).toString('utf8')),
  })
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: B,
    socket: sockB,
    clock: clockB,
    onDirectReady: () => readyB.resolve(),
  })
  await mgrA.ready()
  await mgrB.ready()
  try {
    mgrB.beginPunch({ peerNodeId: A.nodeId, peerPublicKeyHex: A.publicKeyHex, lanEndpoints: [] })
    mgrA.beginPunch({ peerNodeId: B.nodeId, peerPublicKeyHex: B.publicKeyHex, lanEndpoints: [endpointOf(sockB)], reflexiveEndpoint: null })
    await withTimeout(readyA.promise, 1000, 'A direct ready')
    await withTimeout(readyB.promise, 1000, 'B direct ready')

    const oldBCipherTx = mgrB.sessionCiphers(A.nodeId).txKeyHex
    const sockA2 = await openSocket('127.0.0.1')
    const mgrA2 = new PeerPunchManager({
      networkId: NET_ID,
      identity: A,
      socket: sockA2,
      clock: clockA,
      punchIntervalMs: 1000, // pause A2's own HELLO rounds long enough to test B's 100ms challenge retry
      punchRounds: 1,
      punchWindowMs: 2000,
      onEncryptedFrame: (_h, p) => dataAtA.push(Buffer.from(p).toString('utf8')),
    })
    await mgrA2.ready()
    try {
      // Drop the very first challenge HELLO B sends in direct state; B must retry at +100ms.
      dropNextHelloFromB = true
      mgrA2.beginPunch({ peerNodeId: B.nodeId, peerPublicKeyHex: B.publicKeyHex, lanEndpoints: [endpointOf(sockB)], reflexiveEndpoint: null })
      await sleep(30)
      clockB.advance(100) // B's bounded 100ms challenge retry fires!
      await waitFor(
        () => mgrB.sessionCiphers(A.nodeId)?.txKeyHex !== oldBCipherTx,
        { timeoutMs: 1000, intervalMs: 10, label: 'B rotated ciphers via direct-state HELLO retry' },
      )
      await sleep(30)
      mgrB.frameSenderFor(A.nodeId)(PeerFrameType.DATA, 9, Buffer.from('after-retry'), 0)
      await waitFor(
        () => dataAtA.includes('after-retry'),
        { timeoutMs: 1000, intervalMs: 10, label: 'A2 decrypted frame after key convergence' },
      )
    } finally {
      await closeManager({ mgr: mgrA2, socket: sockA2 })
    }
  } finally {
    await closeManager({ mgr: mgrA, socket: sockA })
    await closeManager({ mgr: mgrB, socket: sockB })
  }
})

test('T3: beginPunch while punching merges new candidates without rotating keys and peerState reports live state', async () => {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const clockA = manualClock()
  const sockA = await openSocket('127.0.0.1')
  const sockB = await openSocket('127.0.0.1')
  const sentHellos = []
  const origSendA = sockA.send.bind(sockA)
  sockA.send = (buf, port, host, ...rest) => {
    if (buf[0] === 123) {
      const parsed = JSON.parse(buf.toString('utf8'))
      if (parsed.kind === 'zr-hello') sentHellos.push({ port, nonce: parsed.nonce, eph: parsed.ephPubHex })
    }
    return origSendA(buf, port, host, ...rest)
  }
  const mgrA = new PeerPunchManager({ networkId: NET_ID, identity: A, socket: sockA, clock: clockA })
  await mgrA.ready()
  try {
    assert.equal(mgrA.peerState(B.nodeId), null)
    const deadSock = await openSocket('127.0.0.1')
    const deadPort = deadSock.address().port
    deadSock.close()
    await waitClose(deadSock)

    mgrA.beginPunch({ peerNodeId: B.nodeId, peerPublicKeyHex: B.publicKeyHex, lanEndpoints: [`127.0.0.1:${deadPort}`], reflexiveEndpoint: null })
    assert.equal(mgrA.peerState(B.nodeId)?.state, 'punching')
    const firstHello = sentHellos[0]
    assert.equal(firstHello.port, deadPort)

    // Additive STUN enrichment while punching: must keep same nonce/eph and immediately HELLO the added port.
    mgrA.beginPunch({
      peerNodeId: B.nodeId,
      peerPublicKeyHex: B.publicKeyHex,
      lanEndpoints: [`127.0.0.1:${deadPort}`],
      reflexiveEndpoint: endpointOf(sockB),
    })
    assert.equal(mgrA.peerState(B.nodeId)?.state, 'punching')
    const addedHello = sentHellos.find(h => h.port === sockB.address().port)
    assert.ok(addedHello, 'added candidate receives immediate HELLO')
    assert.equal(addedHello.nonce, firstHello.nonce, 'nonce preserved while punching')
    assert.equal(addedHello.eph, firstHello.eph, 'ephemeral key preserved while punching')
  } finally {
    await closeManager({ mgr: mgrA, socket: sockA })
    sockB.close()
    await waitClose(sockB)
  }
})

// -- security: unannounced peers, low-order DH, replay/rollback & revocation (from peer-security) --

const SEC_NET = '1234567890abcdef'
const secOrigin = { address: '127.0.0.1', port: 55556 }
const secClock = { now: () => 1000, setTimeout: () => 1, clearTimeout() {} }

class FakeDatagram extends EventEmitter {
  constructor() {
    super()
    this.sent = []
  }
  address() { return { address: '127.0.0.1', port: 55555 } }
  send(bytes) { this.sent.push(Buffer.from(bytes)) }
  close() {}
}

function secControl(identity, ephPubHex, peerNodeId, kind = 'hello', nonce = '0123456789abcdef', peerEphPubHex = null) {
  return buildPeerHandshakeEnvelope({
    kind,
    networkId: SEC_NET,
    identity,
    selfEphPubHex: ephPubHex,
    peerNodeId,
    peerEphPubHex: kind === 'hello' ? null : peerEphPubHex,
    nonce,
    timestamp: 1,
  })
}

function secLegacyV1Control(identity, ephPubHex, kind = 'hello', nonce = '0123456789abcdef') {
  const timestamp = 1
  const sigHex = ed25519SignHex(Buffer.from(`zr-punch-v1|${kind}|${SEC_NET}|${identity.nodeId}|${ephPubHex}|${nonce}|${timestamp}`), identity)
  return Buffer.from(JSON.stringify({ zr: 1, kind: kind === 'hello' ? 'zr-hello' : 'zr-hello-ack', networkId: SEC_NET, nodeId: identity.nodeId, publicKeyHex: identity.publicKeyHex, ephPubHex, nonce, timestamp, sigHex }))
}

function secPackets(socket, kind) {
  return socket.sent.filter((b) => b[0] === 123).map((b) => JSON.parse(b)).filter((p) => p.kind === kind)
}

function secFixture() {
  const local = generatePeerIdentity()
  const peer = generatePeerIdentity()
  const socket = new FakeDatagram()
  const accepted = []
  const manager = new PeerPunchManager({
    networkId: SEC_NET,
    identity: local,
    socket,
    clock: secClock,
    onEncryptedFrame: (_h, p) => accepted.push(Buffer.from(p).toString()),
  })
  const admit = () => manager.beginPunch({ peerNodeId: peer.nodeId, peerPublicKeyHex: peer.publicKeyHex, lanEndpoints: ['127.0.0.1:55556'] })
  const receive = (b) => socket.emit('message', b, secOrigin)
  const confirm = (eph) => {
    receive(secControl(peer, eph.publicKeyHex, local.nodeId))
    const challenge = secPackets(socket, 'zr-hello').at(-1)
    const ack = secControl(peer, eph.publicKeyHex, local.nodeId, 'ack', challenge.nonce, challenge.ephPubHex)
    receive(ack)
    return {
      ack,
      ciphers: derivePeerSessionCiphers({
        networkId: SEC_NET,
        myNodeId: peer.nodeId,
        peerNodeId: local.nodeId,
        myEphPrivateKeyHex: eph.privateKeyHex,
        myEphPublicKeyHex: eph.publicKeyHex,
        peerEphPublicKeyHex: challenge.ephPubHex,
      }),
    }
  }
  return { local, peer, socket, manager, admit, receive, confirm, accepted }
}

test('unannounced signed HELLO cannot create a UDP session or trigger an ACK', () => {
  const f = secFixture()
  try {
    f.receive(secControl(f.peer, generateEphemeralX25519().publicKeyHex, f.local.nodeId))
    assert.equal(f.socket.sent.length, 0)
    assert.equal(f.manager.sessionCiphers(f.peer.nodeId), null)
  } finally {
    f.manager.close()
  }
})

test('admitted low-order DH HELLO and ACK cannot escape the socket callback or poison a live session', () => {
  const f = secFixture()
  try {
    f.admit()
    f.confirm(generateEphemeralX25519())
    const live = f.manager.sessionCiphers(f.peer.nodeId)
    assert.doesNotThrow(() => f.receive(secControl(f.peer, '00'.repeat(32), f.local.nodeId)))
    assert.equal(secPackets(f.socket, 'zr-ack').length, 0)
    const lowOrder = '01' + '00'.repeat(31)
    assert.doesNotThrow(() => f.receive(secControl(f.peer, lowOrder, f.local.nodeId)))
    const challenge = secPackets(f.socket, 'zr-hello').at(-1)
    assert.doesNotThrow(() => f.receive(secControl(f.peer, '00'.repeat(32), f.local.nodeId, 'ack', challenge.nonce, challenge.ephPubHex)))
    assert.doesNotThrow(() => f.receive(secControl(f.peer, lowOrder, f.local.nodeId, 'ack', challenge.nonce, challenge.ephPubHex)))
    assert.equal(f.manager.sessionCiphers(f.peer.nodeId), live)
  } finally {
    f.manager.close()
  }
})

test('captured HELLO + ACK + DATA cannot roll back keys or replay window after peer restart', () => {
  const f = secFixture()
  const e1 = generateEphemeralX25519()
  const e2 = generateEphemeralX25519()
  try {
    f.admit()
    const first = f.confirm(e1)
    const frame = packEncryptedFrame({ frameType: PeerFrameType.DATA, srcNodeId: f.peer.nodeId, dstNodeId: f.local.nodeId, streamId: 1, seq: 7n, ack: 0 }, Buffer.from('once'), first.ciphers)
    f.receive(frame)
    f.receive(frame)
    assert.deepEqual(f.accepted, ['once'])
    const old = f.manager.sessionCiphers(f.peer.nodeId)
    f.receive(secControl(f.peer, e2.publicKeyHex, f.local.nodeId))
    assert.equal(f.manager.sessionCiphers(f.peer.nodeId), old, 'HELLO alone must preserve live keys')
    f.confirm(e2)
    const current = f.manager.sessionCiphers(f.peer.nodeId)
    assert.notEqual(current.txKeyHex, old.txKeyHex)
    f.receive(secControl(f.peer, e1.publicKeyHex, f.local.nodeId))
    f.receive(first.ack)
    f.receive(frame)
    assert.equal(f.manager.sessionCiphers(f.peer.nodeId), current)
    assert.deepEqual(f.accepted, ['once'])
  } finally {
    f.manager.close()
  }
})

test('duplicate and reordered HELLOs retain one challenge; lost ACK recovers without key rollback', () => {
  const f = secFixture()
  const e1 = generateEphemeralX25519()
  const e2 = generateEphemeralX25519()
  try {
    f.admit()
    const first = f.confirm(e1)
    f.receive(secControl(f.peer, e2.publicKeyHex, f.local.nodeId))
    const challenge = secPackets(f.socket, 'zr-hello').at(-1)
    for (const eph of [e2, e1, e2, e2]) f.receive(secControl(f.peer, eph.publicKeyHex, f.local.nodeId))
    assert.equal(secPackets(f.socket, 'zr-hello').at(-1).nonce, challenge.nonce)
    f.receive(first.ack)
    f.receive(secControl(f.peer, e2.publicKeyHex, f.local.nodeId, 'ack', challenge.nonce, challenge.ephPubHex))
    const live = f.manager.sessionCiphers(f.peer.nodeId)
    assert.ok(live)
    f.receive(first.ack)
    assert.equal(f.manager.sessionCiphers(f.peer.nodeId), live)
  } finally {
    f.manager.close()
  }
})

test('simultaneous handshakes and repeated single-end restarts converge with reordered datagrams', () => {
  const ids = [generatePeerIdentity(), generatePeerIdentity()]
  const sockets = [new FakeDatagram(), new FakeDatagram()]
  const queue = []
  const managers = []
  const received = [[], []]
  sockets.forEach((socket, i) => {
    socket.send = (bytes) => queue.push({ from: i, bytes: Buffer.from(bytes) })
  })
  function start(i) {
    managers[i] = new PeerPunchManager({
      networkId: SEC_NET,
      identity: ids[i],
      socket: sockets[i],
      clock: secClock,
      onEncryptedFrame: (_h, p) => received[i].push(Buffer.from(p).toString()),
    })
    managers[i].beginPunch({ peerNodeId: ids[1 - i].nodeId, peerPublicKeyHex: ids[1 - i].publicKeyHex, lanEndpoints: ['127.0.0.1:55556'] })
  }
  function drain(reverse = false) {
    let remaining = 100
    while (queue.length) {
      assert.ok(remaining--, 'handshake must converge without an endless HELLO exchange')
      const { from, bytes } = reverse && remaining % 2 === 0 ? queue.pop() : queue.shift()
      managers[1 - from].handlePacket(bytes, secOrigin)
    }
  }
  function exchange(label) {
    managers.forEach((m, i) => m.frameSenderFor(ids[1 - i].nodeId)(PeerFrameType.DATA, 1, Buffer.from(label), 0))
    drain()
    for (const frames of received) assert.equal(frames.at(-1), label)
  }
  start(0)
  start(1)
  try {
    drain()
    exchange('initial')
    for (const i of [0, 0, 1, 0, 1]) {
      managers[i].close()
      start(i)
      drain(true)
      exchange(`restart-${i}`)
    }
  } finally {
    managers.forEach((m) => m.close())
  }
})

test('legacy v1 packets without hs: 2 are rejected; v2 single-end restart converges cleanly', () => {
  const f = secFixture()
  try {
    f.admit()
    const sentBefore = f.socket.sent.length
    const legacyEph = generateEphemeralX25519()
    const initialChallenge = secPackets(f.socket, 'zr-hello').at(-1)
    f.receive(secLegacyV1Control(f.peer, legacyEph.publicKeyHex, 'hello'))
    assert.equal(secPackets(f.socket, 'zr-hello-ack').length, 0, 'legacy v1 HELLO triggers no ACK')
    f.receive(secLegacyV1Control(f.peer, legacyEph.publicKeyHex, 'ack', initialChallenge.nonce))
    assert.equal(f.manager.sessionCiphers(f.peer.nodeId), null, 'legacy v1 ACK derives no ciphers')
    assert.equal(f.socket.sent.length, sentBefore)

    for (const label of ['v2-initial', 'v2-restarted']) {
      const eph = generateEphemeralX25519()
      const { ciphers } = f.confirm(eph)
      f.receive(packEncryptedFrame({ frameType: PeerFrameType.DATA, srcNodeId: f.peer.nodeId, dstNodeId: f.local.nodeId, streamId: 1, seq: 1n, ack: 0 }, Buffer.from(label), ciphers))
      assert.equal(f.accepted.at(-1), label)
      f.manager.frameSenderFor(f.peer.nodeId)(PeerFrameType.DATA, 1, Buffer.from(label), 0)
      assert.equal(Buffer.from(unpackEncryptedFrame(f.socket.sent.at(-1), ciphers).plaintext).toString(), label)
    }
  } finally {
    f.manager.close()
  }
})

test('revoking a peer drops ciphers and prevents late handshake resurrection', () => {
  const f = secFixture()
  const eph = generateEphemeralX25519()
  try {
    f.admit()
    const old = f.confirm(eph)
    f.manager.dropPeer(f.peer.nodeId)
    f.receive(secControl(f.peer, eph.publicKeyHex, f.local.nodeId))
    f.receive(old.ack)
    assert.equal(f.manager.sessionCiphers(f.peer.nodeId), null)
  } finally {
    f.manager.close()
  }
})

test('T2: onHello from non-candidate mapped port adds bounded candidate and converges after first HELLO drop without 15s stall', () => {
  const clock = manualClock()
  const local = generatePeerIdentity()
  const peer = generatePeerIdentity()
  const sockA = new FakeDatagram()
  const sockB = new FakeDatagram()
  const aAddr = { address: '127.0.0.1', port: 55555 }
  const bNewAddr = { address: '127.0.0.1', port: 59999 }
  sockA.address = () => aAddr
  sockB.address = () => bNewAddr

  const aQueue = []
  const bQueue = []
  let dropFirstAToNewPort = true
  sockA.send = (bytes, port, host) => {
    const buf = Buffer.from(bytes)
    if (port === bNewAddr.port && buf[0] === 123) {
      const parsed = JSON.parse(buf.toString('utf8'))
      if (parsed.kind === 'zr-hello' && dropFirstAToNewPort) {
        dropFirstAToNewPort = false
        return
      }
    }
    aQueue.push({ bytes: buf, port, host })
  }
  sockB.send = (bytes, port, host) => {
    bQueue.push({ bytes: Buffer.from(bytes), port, host })
  }

  let aReady = 0
  let bReady = 0
  const mgrA = new PeerPunchManager({
    networkId: SEC_NET,
    identity: local,
    socket: sockA,
    clock,
    punchIntervalMs: 50,
    punchRounds: 10,
    punchWindowMs: 500,
    keepAliveMs: 5000,
    keepAliveLostFrames: 3,
    onDirectReady: () => { aReady += 1 },
  })
  const mgrB = new PeerPunchManager({
    networkId: SEC_NET,
    identity: peer,
    socket: sockB,
    clock,
    punchIntervalMs: 50,
    punchRounds: 10,
    punchWindowMs: 500,
    keepAliveMs: 5000,
    keepAliveLostFrames: 3,
    onDirectReady: () => { bReady += 1 },
  })

  try {
    mgrA.beginPunch({ peerNodeId: peer.nodeId, peerPublicKeyHex: peer.publicKeyHex, lanEndpoints: ['127.0.0.1:40000'] })
    mgrB.beginPunch({ peerNodeId: local.nodeId, peerPublicKeyHex: local.publicKeyHex, lanEndpoints: ['127.0.0.1:55555'] })

    const flush = () => {
      for (let guard = 0; guard < 100 && (aQueue.length || bQueue.length); guard++) {
        while (bQueue.length) {
          const pkt = bQueue.shift()
          if (pkt.port === aAddr.port) mgrA.handlePacket(pkt.bytes, bNewAddr)
        }
        while (aQueue.length) {
          const pkt = aQueue.shift()
          if (pkt.port === bNewAddr.port) mgrB.handlePacket(pkt.bytes, aAddr)
        }
      }
    }

    flush()
    for (let i = 0; i < 4 && (aReady === 0 || bReady === 0); i++) {
      clock.advance(50)
      flush()
    }
    assert.ok(aReady >= 1 && bReady >= 1, 'both peers must converge via newly learned port within retry window')
    assert.ok(mgrA.sessionCiphers(peer.nodeId))
    assert.ok(mgrB.sessionCiphers(local.nodeId))

    const eph = generateEphemeralX25519()
    for (let p = 60000; p < 60030; p++) {
      mgrA.handlePacket(secControl(peer, eph.publicKeyHex, local.nodeId), { address: '127.0.0.1', port: p })
    }
    const candidates = mgrA.sessions.get(peer.nodeId).candidates
    assert.ok(candidates.length <= 16, `candidates must stay bounded, got ${candidates.length}`)
  } finally {
    mgrA.close()
    mgrB.close()
  }
})

test('T2: direct-state peer re-handshakes cleanly on new ephemeral key from new port even if first HELLO & ACK drop', () => {
  const clock = manualClock()
  const local = generatePeerIdentity()
  const peer = generatePeerIdentity()
  const sockA = new FakeDatagram()
  const sockB = new FakeDatagram()
  const aAddr = { address: '127.0.0.1', port: 55555 }
  const bAddr1 = { address: '127.0.0.1', port: 55556 }
  const bAddr2 = { address: '127.0.0.1', port: 55577 }
  sockA.address = () => aAddr
  sockB.address = () => bAddr1

  const aQueue = []
  const bQueue = []
  let activeBPort = bAddr1.port
  let dropNextAHello = false
  let dropNextAAck = false

  sockA.send = (bytes, port, host) => {
    const buf = Buffer.from(bytes)
    if (buf[0] === 123 && port === bAddr2.port) {
      const parsed = JSON.parse(buf.toString('utf8'))
      if (parsed.kind === 'zr-hello' && dropNextAHello) {
        dropNextAHello = false
        return
      }
      if (parsed.kind === 'zr-hello-ack' && dropNextAAck) {
        dropNextAAck = false
        return
      }
    }
    aQueue.push({ bytes: buf, port, host })
  }
  sockB.send = (bytes, port, host) => {
    bQueue.push({ bytes: Buffer.from(bytes), port, host })
  }

  const mgrA = new PeerPunchManager({
    networkId: SEC_NET,
    identity: local,
    socket: sockA,
    clock,
    punchIntervalMs: 50,
    punchRounds: 10,
    punchWindowMs: 500,
  })
  let mgrB = new PeerPunchManager({
    networkId: SEC_NET,
    identity: peer,
    socket: sockB,
    clock,
    punchIntervalMs: 50,
    punchRounds: 10,
    punchWindowMs: 500,
  })

  const flush = () => {
    for (let guard = 0; guard < 100 && (aQueue.length || bQueue.length); guard++) {
      while (bQueue.length) {
        const pkt = bQueue.shift()
        if (pkt.port === aAddr.port) mgrA.handlePacket(pkt.bytes, { address: '127.0.0.1', port: activeBPort })
      }
      while (aQueue.length) {
        const pkt = aQueue.shift()
        if (pkt.port === activeBPort) mgrB.handlePacket(pkt.bytes, aAddr)
      }
    }
  }

  try {
    mgrA.beginPunch({ peerNodeId: peer.nodeId, peerPublicKeyHex: peer.publicKeyHex, lanEndpoints: [`127.0.0.1:${bAddr1.port}`] })
    mgrB.beginPunch({ peerNodeId: local.nodeId, peerPublicKeyHex: local.publicKeyHex, lanEndpoints: [`127.0.0.1:${aAddr.port}`] })
    flush()
    assert.equal(mgrA.peerState(peer.nodeId).state, 'direct')
    const oldTxKey = mgrA.sessionCiphers(peer.nodeId).txKeyHex

    mgrB.close()
    activeBPort = bAddr2.port
    sockB.address = () => bAddr2
    dropNextAHello = true
    dropNextAAck = true
    mgrB = new PeerPunchManager({
      networkId: SEC_NET,
      identity: peer,
      socket: sockB,
      clock,
      punchIntervalMs: 50,
      punchRounds: 10,
      punchWindowMs: 500,
    })
    mgrB.beginPunch({ peerNodeId: local.nodeId, peerPublicKeyHex: local.publicKeyHex, lanEndpoints: [`127.0.0.1:${aAddr.port}`] })
    flush()
    for (let i = 0; i < 5; i++) {
      clock.advance(50)
      flush()
    }
    const newA = mgrA.sessionCiphers(peer.nodeId)
    const newB = mgrB.sessionCiphers(local.nodeId)
    assert.ok(newA && newB, 'both sides must hold direct ciphers after re-handshake')
    assert.notEqual(newA.txKeyHex, oldTxKey, 'new epoch must derive fresh ciphers')
    assert.equal(newA.txKeyHex, newB.rxKeyHex, 'A and B keys must match without mismatch')
  } finally {
    mgrA.close()
    mgrB.close()
  }
})

function scriptedFakePair(hooksA = {}, hooksB = {}) {
  const clockA = manualClock()
  const clockB = manualClock()
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const sockA = new FakeDatagram()
  const sockB = new FakeDatagram()
  const aAddr = { address: '127.0.0.1', port: 55601 }
  const bAddr = { address: '127.0.0.1', port: 55602 }
  sockA.address = () => aAddr
  sockB.address = () => bAddr

  const aQueue = []
  const bQueue = []
  const aPings = []
  let dropBtoAEncrypted = false
  let bCiphers = null

  sockA.send = (bytes, port, host) => {
    const buf = Buffer.from(bytes)
    const header = decodeFrameHeader(buf)
    if (header && header.frameType === PeerFrameType.PING) aPings.push(buf)
    aQueue.push({ bytes: buf, port, host })
  }
  sockB.send = (bytes, port, host) => {
    const buf = Buffer.from(bytes)
    const header = decodeFrameHeader(buf)
    if (dropBtoAEncrypted && header) return
    bQueue.push({ bytes: buf, port, host })
  }

  const mgrA = new PeerPunchManager({
    networkId: SEC_NET,
    identity: A,
    socket: sockA,
    clock: clockA,
    ...hooksA,
  })
  const mgrB = new PeerPunchManager({
    networkId: SEC_NET,
    identity: B,
    socket: sockB,
    clock: clockB,
    ...hooksB,
  })

  const flush = () => {
    for (let guard = 0; guard < 100 && (aQueue.length || bQueue.length); guard++) {
      while (bQueue.length) {
        const pkt = bQueue.shift()
        if (pkt.port === aAddr.port) mgrA.handlePacket(pkt.bytes, bAddr)
      }
      while (aQueue.length) {
        const pkt = aQueue.shift()
        if (pkt.port === bAddr.port) mgrB.handlePacket(pkt.bytes, aAddr)
      }
    }
  }

  const establish = () => {
    mgrB.beginPunch({ peerNodeId: A.nodeId, peerPublicKeyHex: A.publicKeyHex, lanEndpoints: [] })
    mgrA.beginPunch({ peerNodeId: B.nodeId, peerPublicKeyHex: B.publicKeyHex, lanEndpoints: [`127.0.0.1:${bAddr.port}`] })
    flush()
    bCiphers = mgrB.sessionCiphers(A.nodeId)
    assert.ok(bCiphers, 'B derived session ciphers')
  }

  let seq = 10_000n
  const injectFromB = (frameType, payload) => {
    const frame = packEncryptedFrame(
      { frameType, srcNodeId: B.nodeId, dstNodeId: A.nodeId, streamId: 0, seq: seq++, ack: 0 },
      payload,
      bCiphers,
    )
    mgrA.handlePacket(frame, bAddr)
  }

  const pingPayloadAt = (index) => {
    const opened = unpackEncryptedFrame(aPings.at(index), bCiphers)
    assert.ok(opened, `PING at ${index} decrypts under B ciphers`)
    return opened.plaintext
  }

  return {
    A,
    B,
    clockA,
    clockB,
    mgrA,
    mgrB,
    aPings,
    flush,
    establish,
    injectFromB,
    pingPayloadAt,
    setDropBtoAEncrypted: (v) => { dropBtoAEncrypted = v },
  }
}

test('T1: fastConfirm +200ms retry keeps pendingPings[0] so 205ms first PONG samples rttMs=205 and sends follow-up', () => {
  const samples = []
  const unanswered = []
  const env = scriptedFakePair({
    fastConfirmDelayMs: 200,
    onRttSample: (_id, rtt) => samples.push(rtt),
    onPingUnanswered: (id) => unanswered.push(id),
  })
  try {
    env.setDropBtoAEncrypted(true)
    env.establish()
    assert.equal(env.aPings.length, 1, 'completeDirect sent immediate PING #1 at t=0')
    const ping1Payload = env.pingPayloadAt(0)

    env.clockA.advance(200)
    assert.equal(env.aPings.length, 2, '+200ms fastConfirm retry sent PING #2')

    env.clockA.advance(5)
    env.injectFromB(PeerFrameType.PONG, ping1Payload)
    assert.deepEqual(samples, [205], '205ms PONG for PING #1 must still match and measure rttMs=205')
    assert.equal(env.mgrA.sessionRttMs(env.B.nodeId), 205)

    env.clockA.advance(199)
    assert.equal(env.aPings.length, 2, 'follow-up PING waits full 200ms after PONG')
    env.clockA.advance(1)
    assert.equal(env.aPings.length, 3, 'follow-up PING fires at t=405ms')

    env.clockA.advance(15)
    env.injectFromB(PeerFrameType.PONG, env.pingPayloadAt(2))
    assert.deepEqual(samples, [205, 15])
    assert.deepEqual(unanswered, [], 'fastConfirm probes never count toward missedPings')
  } finally {
    env.mgrA.close()
    env.mgrB.close()
  }
})

test('T1: pingRetryDelayMs=1500 emits 2 fast misses (~3s) without tick duplicate or premature onDirectLost', () => {
  const unanswered = []
  const lost = []
  const env = scriptedFakePair({
    keepAliveMs: 5_000,
    keepAliveLostFrames: 3,
    pingRetryDelayMs: 1_500,
    onPingUnanswered: (id) => unanswered.push({ id, at: env.clockA.now() }),
    onDirectLost: (id) => lost.push({ id, at: env.clockA.now() }),
  })
  try {
    env.setDropBtoAEncrypted(true)
    env.establish()
    // Answer the immediate PING at t=0 so pendingPings starts clean and lastSeen=0.
    env.injectFromB(PeerFrameType.PONG, env.pingPayloadAt(0))
    const basePings = env.aPings.length

    env.clockA.advance(5_000)
    assert.equal(env.aPings.length, basePings + 1)
    assert.equal(unanswered.length, 0)
    assert.equal(lost.length, 0)

    env.clockA.advance(1_499)
    assert.equal(unanswered.length, 0)
    env.clockA.advance(1)
    assert.equal(unanswered.length, 1)
    assert.equal(unanswered[0].at, 6_500)
    assert.equal(env.aPings.length, basePings + 2)
    assert.equal(lost.length, 0)

    env.clockA.advance(1_499)
    assert.equal(unanswered.length, 1)
    env.clockA.advance(1)
    assert.equal(unanswered.length, 2)
    assert.equal(unanswered[1].at, 8_000)
    assert.equal(env.aPings.length, basePings + 2)
    assert.equal(lost.length, 0)

    env.clockA.advance(2_000)
    assert.equal(unanswered.length, 2, 'tick at t=10000 must not duplicate counted misses')
    assert.equal(env.aPings.length, basePings + 3, 'tick at t=10000 sends PING #3')
    assert.equal(lost.length, 0)

    env.clockA.advance(1_500)
    assert.equal(unanswered.length, 3)
    assert.equal(lost.length, 0, 'missedPings >= keepAliveLostFrames must never trigger onDirectLost early')

    env.clockA.advance(1_500)
    assert.equal(unanswered.length, 4)
    assert.equal(lost.length, 0)

    env.clockA.advance(1_999)
    assert.equal(lost.length, 0)
    env.clockA.advance(1)
    assert.deepEqual(lost, [{ id: env.B.nodeId, at: 15_000 }])
  } finally {
    env.mgrA.close()
    env.mgrB.close()
  }
})

test('T1: pingRetryDelayMs=1500 recovers on 1.6s delayed PONG for PING #1 and cancels second miss', () => {
  const samples = []
  const unanswered = []
  const env = scriptedFakePair({
    keepAliveMs: 5_000,
    keepAliveLostFrames: 3,
    pingRetryDelayMs: 1_500,
    onRttSample: (_id, rtt) => samples.push(rtt),
    onPingUnanswered: (id) => unanswered.push({ id, at: env.clockA.now() }),
  })
  try {
    env.setDropBtoAEncrypted(true)
    env.establish()
    env.injectFromB(PeerFrameType.PONG, env.pingPayloadAt(0))
    samples.length = 0

    env.clockA.advance(5_000)
    const ping1Payload = env.pingPayloadAt(-1)
    env.clockA.advance(1_500)
    assert.equal(unanswered.length, 1)

    env.clockA.advance(100)
    env.injectFromB(PeerFrameType.PONG, ping1Payload)
    assert.deepEqual(samples, [1_600], 'delayed PING #1 PONG matches slot 0 and reports 1600ms RTT')
    assert.equal(env.mgrA.sessionRttMs(env.B.nodeId), 1_600)

    env.clockA.advance(1_400)
    assert.equal(unanswered.length, 1)
    env.clockA.advance(2_000)
    assert.equal(unanswered.length, 1)

    env.clockA.advance(1_500)
    assert.equal(unanswered.length, 2)
  } finally {
    env.mgrA.close()
    env.mgrB.close()
  }
})

test('T1: triggerFastProbe enforces fastConfirmDelayMs > 0, pendingPings, and 5s cooldown (withFollowUp true/false)', () => {
  // Disabled when fastConfirmDelayMs is 0 / omitted.
  {
    const env = scriptedFakePair({ fastConfirmDelayMs: 0 })
    try {
      env.setDropBtoAEncrypted(true)
      env.establish()
      env.injectFromB(PeerFrameType.PONG, env.pingPayloadAt(0))
      assert.equal(env.mgrA.triggerFastProbe(env.B.nodeId), false)
    } finally {
      env.mgrA.close()
      env.mgrB.close()
    }
  }

  // Enabled with fastConfirmDelayMs = 200.
  {
    const samples = []
    const env = scriptedFakePair({
      fastConfirmDelayMs: 200,
      keepAliveMs: 10_000,
      onRttSample: (_id, rtt) => samples.push(rtt),
    })
    try {
      env.setDropBtoAEncrypted(true)
      env.establish()
      assert.equal(env.mgrA.triggerFastProbe(env.B.nodeId), false)
      env.injectFromB(PeerFrameType.PONG, env.pingPayloadAt(0))
      env.clockA.advance(200)
      env.injectFromB(PeerFrameType.PONG, env.pingPayloadAt(-1))
      samples.length = 0
      const pingsBefore = env.aPings.length

      assert.equal(env.mgrA.triggerFastProbe('00000000'), false)

      assert.equal(env.mgrA.triggerFastProbe(env.B.nodeId, true), true)
      assert.equal(env.aPings.length, pingsBefore + 1)
      assert.equal(env.mgrA.triggerFastProbe(env.B.nodeId, true), false)

      env.clockA.advance(10)
      env.injectFromB(PeerFrameType.PONG, env.pingPayloadAt(-1))
      assert.deepEqual(samples, [10])
      env.clockA.advance(200)
      assert.equal(env.aPings.length, pingsBefore + 2, 'withFollowUp=true sends 2nd frame at +fastDelay after PONG')
      env.clockA.advance(12)
      env.injectFromB(PeerFrameType.PONG, env.pingPayloadAt(-1))
      assert.deepEqual(samples, [10, 12])

      env.clockA.advance(5_199 - env.clockA.now())
      assert.equal(env.mgrA.triggerFastProbe(env.B.nodeId, false), false)

      env.clockA.advance(1)
      assert.equal(env.mgrA.triggerFastProbe(env.B.nodeId, false), true)
      assert.equal(env.aPings.length, pingsBefore + 2, 'withFollowUp=false does not send immediately')
      env.clockA.advance(199)
      assert.equal(env.aPings.length, pingsBefore + 2)
      env.clockA.advance(1)
      assert.equal(env.aPings.length, pingsBefore + 3, 'withFollowUp=false sends 1 frame at +fastDelay')

      env.clockA.advance(8)
      env.injectFromB(PeerFrameType.PONG, env.pingPayloadAt(-1))
      assert.deepEqual(samples, [10, 12, 8])
      env.clockA.advance(500)
      assert.equal(env.aPings.length, pingsBefore + 3)
    } finally {
      env.mgrA.close()
      env.mgrB.close()
    }
  }
})

test('T1: triggerFastProbe works at clock.now()===0 and pingRetryDelayMs validates & clamps below keepAliveMs/2', () => {
  assert.throws(
    () => new PeerPunchManager({
      networkId: SEC_NET,
      identity: generatePeerIdentity(),
      socket: new FakeDatagram(),
      clock: manualClock(),
      pingRetryDelayMs: -1,
    }),
    RangeError,
  )
  assert.throws(
    () => new PeerPunchManager({
      networkId: SEC_NET,
      identity: generatePeerIdentity(),
      socket: new FakeDatagram(),
      clock: manualClock(),
      pingRetryDelayMs: 1.5,
    }),
    RangeError,
  )

  // clock.now() === 0 must not falsely trip 5s cooldown against initial lastFastProbeAt=null.
  {
    const env = scriptedFakePair({ fastConfirmDelayMs: 200, keepAliveMs: 10_000 })
    try {
      env.setDropBtoAEncrypted(true)
      env.establish()
      assert.equal(env.clockA.now(), 0)
      env.injectFromB(PeerFrameType.PONG, env.pingPayloadAt(0))
      assert.equal(env.mgrA.triggerFastProbe(env.B.nodeId, true), true)
    } finally {
      env.mgrA.close()
      env.mgrB.close()
    }
  }

  // pingRetryDelayMs >= keepAliveMs / 2 clamps below keepAliveMs / 2 so both retries stay inside one cycle.
  {
    const unanswered = []
    const env = scriptedFakePair({
      keepAliveMs: 1_000,
      keepAliveLostFrames: 3,
      pingRetryDelayMs: 900,
      onPingUnanswered: () => unanswered.push(env.clockA.now()),
    })
    try {
      env.setDropBtoAEncrypted(true)
      env.establish()
      env.injectFromB(PeerFrameType.PONG, env.pingPayloadAt(0))
      env.clockA.advance(1_000)
      env.clockA.advance(999)
      assert.equal(unanswered.length, 2)
      assert.ok(unanswered[0] < 1_500 && unanswered[1] < 2_000)
      env.clockA.advance(1)
      assert.equal(unanswered.length, 2)
    } finally {
      env.mgrA.close()
      env.mgrB.close()
    }
  }
})

test('T1: fastConfirm retry timer ignores stale fastConfirmPending re-armed by triggerFastProbe; dropPeer inside onPingUnanswered leaks zero timers', () => {
  // 1. completeDirect's +fastDelay retry must stay bound to initialPing.
  {
    const env = scriptedFakePair({ fastConfirmDelayMs: 200, keepAliveMs: 10_000 })
    try {
      env.setDropBtoAEncrypted(true)
      env.establish()
      // Immediate PING answered at t=10 (< 200ms) -> consumes fastConfirmPending, schedules follow-up at t=210.
      env.clockA.advance(10)
      env.injectFromB(PeerFrameType.PONG, env.pingPayloadAt(0))
      // Now triggerFastProbe(true) at t=10 re-arms fastConfirmPending=true and sends probe PING #2.
      assert.equal(env.mgrA.triggerFastProbe(env.B.nodeId, true), true)
      assert.equal(env.aPings.length, 2)
      // At t=200, the stale completeDirect retry timer fires — must NOT emit an extra PING on probe #2.
      env.clockA.advance(190)
      assert.equal(env.aPings.length, 2, 'stale completeDirect retry timer must not fire when initialPing is gone')
    } finally {
      env.mgrA.close()
      env.mgrB.close()
    }
  }

  // 2. dropPeer() synchronously inside onPingUnanswered (from tick and from armPingRetry) leaks zero timers or extra PINGs.
  for (const pingRetryDelayMs of [0, 1_500]) {
    let mgrA
    const env = scriptedFakePair({
      keepAliveMs: 5_000,
      keepAliveLostFrames: 3,
      pingRetryDelayMs,
      onPingUnanswered: (id) => {
        mgrA.dropPeer(id)
      },
    })
    mgrA = env.mgrA
    try {
      env.setDropBtoAEncrypted(true)
      env.establish()
      env.injectFromB(PeerFrameType.PONG, env.pingPayloadAt(0))
      const basePings = env.aPings.length

      env.clockA.advance(5_000)
      assert.equal(env.aPings.length, basePings + 1)

      if (pingRetryDelayMs > 0) {
        env.clockA.advance(1_500)
      } else {
        env.clockA.advance(5_000)
      }
      assert.equal(env.aPings.length, basePings + 1, 'no PING sent after synchronous dropPeer in onPingUnanswered')
      assert.equal(env.clockA.pendingCount(), 0, 'zero leaked timers after synchronous dropPeer in onPingUnanswered')
    } finally {
      env.mgrA.close()
      env.mgrB.close()
    }
  }
})

test('Perf: probeStunNatType retries unanswered slots under packet loss when timeoutMs >= 600', async () => {
  const primary = await startFakeStun()
  const alt = await startFakeStun()
  primary.behavior = (_pkt, rinfo) => (primary.seen.length === 1 ? null : { ip: '203.0.113.7', port: rinfo.port })
  alt.behavior = (_pkt, rinfo) => (alt.seen.length === 1 ? null : { ip: '203.0.113.7', port: rinfo.port })
  try {
    const result = await probeStunNatType({
      primaryHost: '127.0.0.1',
      primaryPort: primary.port,
      altPort: alt.port,
      networkId: NET_ID,
      identity: PROBE_IDENTITY,
      timeoutMs: 1500,
    })
    assert.equal(result.natType, 'cone')
    assert.match(result.reflexiveEndpoint ?? '', /^203\.0\.113\.7:\d+$/)
    assert.ok(primary.seen.length >= 2 && alt.seen.length >= 2, 'retried both unanswered STUN slots')
  } finally {
    await primary.close()
    await alt.close()
  }
})

function transientNetworkError() {
  return Object.assign(
    new Error('A system error occurred: undefined returned undefined (undefined)'),
    { code: 'ERR_SYSTEM_ERROR' },
  )
}

test('safeNetworkInterfaces returns null on transient failure and preserves a real empty interface map', () => {
  const { safeNetworkInterfaces } = require('../lib/network-interfaces.js')
  assert.equal(safeNetworkInterfaces(() => { throw transientNetworkError() }), null)
  assert.equal(safeNetworkInterfaces(() => null), null)
  assert.equal(safeNetworkInterfaces(() => []), null)
  const empty = {}
  assert.equal(safeNetworkInterfaces(() => empty), empty)
  assert.deepEqual(safeNetworkInterfaces(() => ({})), {})
})

test('lanEndpoints() keeps last snapshot across transient networkInterfaces ERR_SYSTEM_ERROR and recovers live updates', async () => {
  const uncaught = []
  const onUncaught = (err) => { uncaught.push(err) }
  let socket
  let mgr
  let failing = false
  let ifaces = {
    en0: [{ address: '10.0.0.5', family: 'IPv4', internal: false }],
  }
  process.on('uncaughtException', onUncaught)
  try {
    socket = await openSocket('127.0.0.1')
    mgr = new PeerPunchManager({
      networkId: NET_ID,
      identity: generatePeerIdentity(),
      socket,
      clock: manualClock(),
      interfaces: () => {
        if (failing) throw transientNetworkError()
        return ifaces
      },
    })
    await mgr.ready()
    const port = socket.address().port
    assert.deepEqual(mgr.lanEndpoints(), [`10.0.0.5:${port}`])
    failing = true
    assert.doesNotThrow(() => mgr.lanEndpoints())
    assert.deepEqual(mgr.lanEndpoints(), [`10.0.0.5:${port}`], 'failed read preserves cached endpoints')
    failing = false
    ifaces = {
      en0: [{ address: '10.0.0.5', family: 'IPv4', internal: false }],
      en9: [{ address: '192.168.31.9', family: 'IPv4', internal: false }],
    }
    assert.deepEqual(
      mgr.lanEndpoints(),
      [`10.0.0.5:${port}`, `192.168.31.9:${port}`],
      'recovered read reflects the latest interfaces',
    )
    assert.deepEqual(uncaught, [])
  } finally {
    try {
      await closeManager({ mgr, socket })
    } finally {
      process.removeListener('uncaughtException', onUncaught)
    }
  }
  assert.deepEqual(uncaught, [])
})

test('constructor refreshLanEndpoints transient error resolves ready() and later recovers endpoints', async () => {
  const uncaught = []
  const onUncaught = (err) => { uncaught.push(err) }
  let socket
  let mgr
  let failing = true
  const ifaces = {
    en0: [{ address: '10.0.0.5', family: 'IPv4', internal: false }],
  }
  process.on('uncaughtException', onUncaught)
  try {
    socket = await openSocket('127.0.0.1')
    mgr = new PeerPunchManager({
      networkId: NET_ID,
      identity: generatePeerIdentity(),
      socket,
      clock: manualClock(),
      interfaces: () => {
        if (failing) throw transientNetworkError()
        return ifaces
      },
    })
    await mgr.ready()
    assert.deepEqual(mgr.lanEndpoints(), [])
    failing = false
    const port = socket.address().port
    assert.deepEqual(mgr.lanEndpoints(), [`10.0.0.5:${port}`])
    assert.deepEqual(uncaught, [])
  } finally {
    try {
      await closeManager({ mgr, socket })
    } finally {
      process.removeListener('uncaughtException', onUncaught)
    }
  }
  assert.deepEqual(uncaught, [])
})

test('completeDirect transient interface failure reuses cached local IPs for lan classification and degrades to p2p without cache', () => {
  const uncaught = []
  const onUncaught = (err) => { uncaught.push(err) }
  process.on('uncaughtException', onUncaught)
  try {
    const origin = { address: '192.168.1.77', port: 55556 }
    const completeDirectWith = (interfaces) => {
      const local = generatePeerIdentity()
      const peer = generatePeerIdentity()
      const socket = new FakeDatagram()
      const ready = []
      let mgr
      try {
        mgr = new PeerPunchManager({
          networkId: SEC_NET,
          identity: local,
          socket,
          clock: secClock,
          interfaces,
          onDirectReady: (_id, info) => ready.push(info),
        })
        mgr.beginPunch({
          peerNodeId: peer.nodeId,
          peerPublicKeyHex: peer.publicKeyHex,
          lanEndpoints: [`${origin.address}:${origin.port}`],
        })
        const eph = generateEphemeralX25519()
        socket.emit('message', secControl(peer, eph.publicKeyHex, local.nodeId), origin)
        const challenge = secPackets(socket, 'zr-hello').at(-1)
        const ack = secControl(peer, eph.publicKeyHex, local.nodeId, 'ack', challenge.nonce, challenge.ephPubHex)
        socket.emit('message', ack, origin)
        return { mgr, ready }
      } catch (error) {
        try { mgr?.close() } catch {}
        throw error
      }
    }
    let calls = 0
    const cached = completeDirectWith(() => {
      calls += 1
      if (calls === 1) return { en0: [{ address: '192.168.1.10', family: 'IPv4', internal: false }] }
      throw transientNetworkError()
    })
    try {
      assert.equal(cached.ready.length, 1)
      assert.equal(cached.ready[0].mode, 'lan', 'cached local IPs preserve lan classification during a transient failure')
      assert.ok(calls >= 2, 'completeDirect attempted a fresh interfaces read')
    } finally {
      cached.mgr.close()
    }

    const uncached = completeDirectWith(() => {
      throw transientNetworkError()
    })
    try {
      assert.equal(uncached.ready.length, 1)
      assert.equal(uncached.ready[0].mode, 'p2p', 'no cached local IPs safely degrades to p2p')
    } finally {
      uncached.mgr.close()
    }
    assert.deepEqual(uncaught, [])
  } finally {
    process.removeListener('uncaughtException', onUncaught)
  }
  assert.deepEqual(uncaught, [])
})

test('probeStunNatType resolves to cone when interfaces throws ERR_SYSTEM_ERROR', async () => {
  const uncaught = []
  const onUncaught = (err) => { uncaught.push(err) }
  let primary
  let alt
  process.on('uncaughtException', onUncaught)
  try {
    primary = await startFakeStun()
    alt = await startFakeStun()
    primary.behavior = (_packet, rinfo) => ({ ip: '192.168.1.10', port: rinfo.port })
    alt.behavior = (_packet, rinfo) => ({ ip: '192.168.1.10', port: rinfo.port })
    const result = await probeStunNatType({
      primaryHost: '127.0.0.1',
      primaryPort: primary.port,
      altPort: alt.port,
      networkId: NET_ID,
      identity: PROBE_IDENTITY,
      timeoutMs: 400,
      interfaces: () => { throw transientNetworkError() },
    })
    assert.equal(result.natType, 'cone')
    assert.match(result.reflexiveEndpoint ?? '', /^192\.168\.1\.10:\d+$/)

    primary.behavior = (_packet, rinfo) => ({ ip: '127.0.0.1', port: rinfo.port })
    alt.behavior = (_packet, rinfo) => ({ ip: '127.0.0.1', port: rinfo.port })
    let loopbackReads = 0
    const loopback = await probeStunNatType({
      primaryHost: '127.0.0.1',
      primaryPort: primary.port,
      altPort: alt.port,
      networkId: NET_ID,
      identity: PROBE_IDENTITY,
      timeoutMs: 400,
      interfaces: () => {
        loopbackReads += 1
        throw transientNetworkError()
      },
    })
    assert.equal(loopback.natType, 'public')
    assert.match(loopback.reflexiveEndpoint ?? '', /^127\.0\.0\.1:\d+$/)
    assert.equal(loopbackReads, 0, 'loopback reflexive IP never consults the interface table')
    assert.deepEqual(uncaught, [])
  } finally {
    try {
      try { if (primary !== undefined) await primary.close() } catch {}
      try { if (alt !== undefined) await alt.close() } catch {}
    } finally {
      process.removeListener('uncaughtException', onUncaught)
    }
  }
  assert.deepEqual(uncaught, [])
})

test('probe: primary.ip !== alt.ip classifies as symmetric without portDelta; same IP differing port returns portDelta', async () => {
  const primary = await startFakeStun()
  const alt = await startFakeStun()
  try {
    // IP-changing symmetric NAT (even with identical port) -> symmetric, no portDelta
    primary.behavior = () => ({ ip: '198.51.100.10', port: 41000 })
    alt.behavior = () => ({ ip: '198.51.100.11', port: 41000 })
    const ipChanged = await probeBoth(primary, alt)
    assert.equal(ipChanged.natType, 'symmetric')
    assert.equal(ipChanged.reflexiveEndpoint, '198.51.100.10:41000')
    assert.equal(ipChanged.portDelta, undefined)

    // Same IP, positive stride (+5) -> symmetric with portDelta = 5
    primary.behavior = () => ({ ip: '198.51.100.10', port: 41000 })
    alt.behavior = () => ({ ip: '198.51.100.10', port: 41005 })
    const posStride = await probeBoth(primary, alt)
    assert.equal(posStride.natType, 'symmetric')
    assert.equal(posStride.reflexiveEndpoint, '198.51.100.10:41000')
    assert.equal(posStride.portDelta, 5)

    // Same IP, negative stride (-3) -> symmetric with portDelta = -3
    primary.behavior = () => ({ ip: '198.51.100.10', port: 41000 })
    alt.behavior = () => ({ ip: '198.51.100.10', port: 40997 })
    const negStride = await probeBoth(primary, alt)
    assert.equal(negStride.natType, 'symmetric')
    assert.equal(negStride.reflexiveEndpoint, '198.51.100.10:41000')
    assert.equal(negStride.portDelta, -3)
  } finally {
    await primary.close()
    await alt.close()
  }
})

test('probe rejects STUN reflexive port 0 and never produces an impossible ±65535 portDelta', async () => {
  const primary = await startFakeStun()
  const alt = await startFakeStun()
  try {
    primary.behavior = () => ({ ip: '198.51.100.10', port: 0 })
    alt.behavior = () => ({ ip: '198.51.100.10', port: 65535 })
    const zeroPrimary = await probeBoth(primary, alt, 100)
    assert.equal(zeroPrimary.natType, 'unknown')
    assert.equal(zeroPrimary.reflexiveEndpoint, null)
    assert.equal(zeroPrimary.portDelta, undefined)

    primary.behavior = () => ({ ip: '198.51.100.10', port: 41000 })
    alt.behavior = () => ({ ip: '198.51.100.10', port: 0 })
    const zeroAlt = await probeBoth(primary, alt, 100)
    assert.equal(zeroAlt.natType, 'unknown')
    assert.equal(zeroAlt.reflexiveEndpoint, '198.51.100.10:41000')
    assert.equal(zeroAlt.portDelta, undefined)
  } finally {
    await primary.close()
    await alt.close()
  }
})

/**
 * In-process virtual UDP router simulating a port-restricted cone NAT and a
 * symmetric NAT middlebox (with configurable port allocation sequence) so
 * port-prediction hole-punch tests are 100% deterministic with zero OS port races.
 */
function createNatMiddleboxNetwork() {
  const routes = new Map()
  const sentLog = []

  function deliver(srcIp, srcPort, dstIp, dstPort, buf) {
    const handler = routes.get(`${dstIp}:${dstPort}`)
    if (!handler) return
    handler(Buffer.from(buf), { address: srcIp, port: srcPort })
  }

  function makeHostSocket(localIp, localPort, onOutbound) {
    const sock = new EventEmitter()
    let closed = false
    sock.address = () => ({ address: localIp, port: localPort, family: 'IPv4' })
    sock.bind = (_opts, cb) => { if (typeof cb === 'function') cb() }
    sock.setRecvBufferSize = () => {}
    sock.setSendBufferSize = () => {}
    sock.close = (cb) => {
      if (closed) return
      closed = true
      if (typeof cb === 'function') cb()
      sock.emit('close')
    }
    sock.send = (buf, port, host, cb) => {
      if (closed) {
        if (typeof cb === 'function') cb(new Error('socket closed'))
        return
      }
      sentLog.push({ from: `${localIp}:${localPort}`, to: `${host}:${port}` })
      onOutbound(Buffer.from(buf), host, port)
      if (typeof cb === 'function') cb(null)
    }
    return sock
  }

  function attachConePeer(localIp, localPort, extIp, extPort) {
    const allowedRemotes = new Set()
    const sock = makeHostSocket(localIp, localPort, (buf, dstIp, dstPort) => {
      allowedRemotes.add(`${dstIp}:${dstPort}`)
      queueMicrotask(() => deliver(extIp, extPort, dstIp, dstPort, buf))
    })
    routes.set(`${extIp}:${extPort}`, (buf, rinfo) => {
      if (!allowedRemotes.has(`${rinfo.address}:${rinfo.port}`)) return
      sock.emit('message', buf, rinfo)
    })
    return { sock, extEndpoint: `${extIp}:${extPort}`, extIp, extPort }
  }

  function attachSymmetricPeer(localIp, localPort, extIp, allocatePort) {
    const dstToExtPort = new Map()
    const sock = makeHostSocket(localIp, localPort, (buf, dstIp, dstPort) => {
      const dstKey = `${dstIp}:${dstPort}`
      let mappedPort = dstToExtPort.get(dstKey)
      if (mappedPort === undefined) {
        mappedPort = allocatePort(dstKey)
        dstToExtPort.set(dstKey, mappedPort)
        routes.set(`${extIp}:${mappedPort}`, (inBuf, rinfo) => {
          if (`${rinfo.address}:${rinfo.port}` !== dstKey) return
          sock.emit('message', inBuf, rinfo)
        })
      }
      queueMicrotask(() => deliver(extIp, mappedPort, dstIp, dstPort, buf))
    })
    return {
      sock,
      extIp,
      mappedPortFor: (dstEndpoint) => dstToExtPort.get(dstEndpoint),
    }
  }

  return { attachConePeer, attachSymmetricPeer, sentLog }
}

async function flushMicrotasks(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

function makePredictionManager(identity, clock, sent, options = {}) {
  const sock = new EventEmitter()
  sock.address = () => ({ address: '127.0.0.1', port: 55555, family: 'IPv4' })
  sock.bind = (_opts, cb) => { if (typeof cb === 'function') cb() }
  sock.setRecvBufferSize = () => {}
  sock.setSendBufferSize = () => {}
  sock.close = () => {}
  sock.send = (buf, port, host) => { sent.push({ at: clock.now(), host, port }) }
  return new PeerPunchManager({
    networkId: NET_ID,
    identity,
    socket: sock,
    socket6: null,
    clock,
    punchIntervalMs: options.punchIntervalMs ?? 1_000,
    punchRounds: options.punchRounds ?? 10,
    punchWindowMs: options.punchWindowMs ?? 5_000,
  })
}

test('symmetric NAT middlebox: cone peer establishes direct UDP session with sequential and fixed-stride symmetric peers', async () => {
  const cases = [
    { name: 'sequential (+1)', primaryPort: 40000, delta: 1, peerPort: 40002, passDelta: true },
    { name: 'fixed-stride (+3)', primaryPort: 42000, delta: 3, peerPort: 42006, passDelta: true },
    { name: 'negative-stride (-2)', primaryPort: 44000, delta: -2, peerPort: 43996, passDelta: true },
    { name: 'legacy missing portDelta on sequential NAT', primaryPort: 46000, delta: 1, peerPort: 46002, passDelta: false },
  ]

  for (const tc of cases) {
    const net = createNatMiddleboxNetwork()
    const coneId = generatePeerIdentity()
    const symId = generatePeerIdentity()
    const coneClock = manualClock()
    const symClock = manualClock()
    const coneHost = net.attachConePeer('10.0.0.2', 51000, '198.51.100.1', 51000)
    const symHost = net.attachSymmetricPeer('10.0.1.2', 52000, '203.0.113.5', () => tc.peerPort)

    const coneReady = []
    const symReady = []
    const coneMgr = new PeerPunchManager({
      networkId: NET_ID,
      identity: coneId,
      socket: coneHost.sock,
      socket6: null,
      clock: coneClock,
      onDirectReady: (_id, info) => coneReady.push(info),
    })
    const symMgr = new PeerPunchManager({
      networkId: NET_ID,
      identity: symId,
      socket: symHost.sock,
      socket6: null,
      clock: symClock,
      onDirectReady: (_id, info) => symReady.push(info),
    })

    try {
      // Symmetric peer punches cone peer first, opening its NAT mapping at tc.peerPort
      symMgr.beginPunch({
        peerNodeId: coneId.nodeId,
        peerPublicKeyHex: coneId.publicKeyHex,
        lanEndpoints: [],
        reflexiveEndpoint: coneHost.extEndpoint,
        localNatType: 'symmetric',
        peerNatType: 'cone',
      })
      await flushMicrotasks()
      assert.equal(symHost.mappedPortFor(coneHost.extEndpoint), tc.peerPort)

      // Cone peer begins punch with reflexiveEndpoint anchored at STUN primaryPort + stride
      coneMgr.beginPunch({
        peerNodeId: symId.nodeId,
        peerPublicKeyHex: symId.publicKeyHex,
        lanEndpoints: [],
        reflexiveEndpoint: `${symHost.extIp}:${tc.primaryPort}`,
        localNatType: 'cone',
        peerNatType: 'symmetric',
        ...(tc.passDelta ? { peerPortDelta: tc.delta } : {}),
      })
      await flushMicrotasks()

      assert.equal(coneReady.length, 1, `${tc.name}: cone peer must reach direct`)
      assert.equal(symReady.length, 1, `${tc.name}: symmetric peer must reach direct`)
      assert.equal(coneReady[0].endpoint, `${symHost.extIp}:${tc.peerPort}`, `${tc.name}: cone adopts exact mapped port`)
      assert.equal(symReady[0].endpoint, coneHost.extEndpoint, `${tc.name}: symmetric adopts cone endpoint`)
      assert.equal(coneReady[0].mode, 'p2p')
      assert.deepEqual(
        coneMgr.sessions.get(symId.nodeId).predictedTargets,
        [],
        `${tc.name}: completeDirect clears predictedTargets`,
      )

      // Verify predicted port spray stops immediately after direct handshake completes
      const sentBeforeAdvance = net.sentLog.filter((e) => e.from === '10.0.0.2:51000').length
      coneClock.advance(500)
      await flushMicrotasks()
      const sentAfterAdvance = net.sentLog.filter((e) => e.from === '10.0.0.2:51000').length
      assert.equal(sentAfterAdvance, sentBeforeAdvance, `${tc.name}: no further predicted spray after completeDirect`)
    } finally {
      coneMgr.close()
      symMgr.close()
    }
  }
})

test('symmetric NAT middlebox: symmetric-to-symmetric and random-port symmetric bound probe counts and fall back cleanly', async () => {
  // 1. Symmetric-to-symmetric: neither side sprays predicted ports
  {
    const net = createNatMiddleboxNetwork()
    const aId = generatePeerIdentity()
    const bId = generatePeerIdentity()
    const aClock = manualClock()
    const bClock = manualClock()
    const aHost = net.attachSymmetricPeer('10.0.2.1', 53000, '198.51.100.20', () => 60001)
    const bHost = net.attachSymmetricPeer('10.0.2.2', 53001, '203.0.113.20', () => 61001)
    const fallbacks = []
    const aMgr = new PeerPunchManager({
      networkId: NET_ID,
      identity: aId,
      socket: aHost.sock,
      socket6: null,
      clock: aClock,
      punchRounds: 4,
      punchIntervalMs: 100,
      punchWindowMs: 500,
      onPunchFallback: (id) => fallbacks.push(id),
    })
    const bMgr = new PeerPunchManager({
      networkId: NET_ID,
      identity: bId,
      socket: bHost.sock,
      socket6: null,
      clock: bClock,
      punchRounds: 4,
      punchIntervalMs: 100,
      punchWindowMs: 500,
      onPunchFallback: (id) => fallbacks.push(id),
    })
    try {
      aMgr.beginPunch({
        peerNodeId: bId.nodeId,
        peerPublicKeyHex: bId.publicKeyHex,
        lanEndpoints: [],
        reflexiveEndpoint: '203.0.113.20:61000',
        localNatType: 'symmetric',
        peerNatType: 'symmetric',
        peerPortDelta: 1,
      })
      bMgr.beginPunch({
        peerNodeId: aId.nodeId,
        peerPublicKeyHex: aId.publicKeyHex,
        lanEndpoints: [],
        reflexiveEndpoint: '198.51.100.20:60000',
        localNatType: 'symmetric',
        peerNatType: 'symmetric',
        peerPortDelta: 1,
      })
      aClock.advance(500)
      bClock.advance(500)
      await flushMicrotasks()

      const aSends = net.sentLog.filter((e) => e.from === '10.0.2.1:53000')
      const bSends = net.sentLog.filter((e) => e.from === '10.0.2.2:53001')
      assert.equal(aSends.length, 4, 'symmetric-to-symmetric sends only 1 exact reflexive probe per round (no spray)')
      assert.equal(bSends.length, 4, 'symmetric-to-symmetric sends only 1 exact reflexive probe per round (no spray)')
      assert.equal(fallbacks.length, 2, 'both symmetric peers fall back cleanly at punchWindowMs')
    } finally {
      aMgr.close()
      bMgr.close()
    }
  }

  // 2. Cone-to-random-port symmetric NAT: bounded probe count per round, clean fallback
  {
    const net = createNatMiddleboxNetwork()
    const coneId = generatePeerIdentity()
    const symId = generatePeerIdentity()
    const coneClock = manualClock()
    const coneHost = net.attachConePeer('10.0.3.1', 54000, '198.51.100.30', 54000)
    const symHost = net.attachSymmetricPeer('10.0.3.2', 54001, '203.0.113.30', () => 58765)
    const fallbacks = []
    const coneMgr = new PeerPunchManager({
      networkId: NET_ID,
      identity: coneId,
      socket: coneHost.sock,
      socket6: null,
      clock: coneClock,
      punchRounds: 3,
      punchIntervalMs: 100,
      punchWindowMs: 400,
      onPunchFallback: (id) => fallbacks.push(id),
    })
    try {
      // Base port near upper boundary (65530) with delta +2 also exercises port clamping to <= 65535
      coneMgr.beginPunch({
        peerNodeId: symId.nodeId,
        peerPublicKeyHex: symId.publicKeyHex,
        lanEndpoints: [],
        reflexiveEndpoint: `${symHost.extIp}:65530`,
        localNatType: 'cone',
        peerNatType: 'symmetric',
        peerPortDelta: 2,
      })
      const predicted = coneMgr.sessions.get(symId.nodeId).predictedTargets
      assert.deepEqual(predicted, [
        `${symHost.extIp}:65532`,
        `${symHost.extIp}:65534`,
        `${symHost.extIp}:65528`,
        `${symHost.extIp}:65526`,
        `${symHost.extIp}:65524`,
        `${symHost.extIp}:65522`,
      ], 'ports above 65535 are excluded from the upper-boundary spray')
      const round0Sends = net.sentLog.filter((e) => e.from === '10.0.3.1:54000')
      assert.ok(round0Sends.length > 1, 'cone-to-symmetric emits predicted probes')
      assert.equal(round0Sends.length, 1 + predicted.length, 'one reflexive probe plus the bounded predicted spray')
      assert.ok(round0Sends.length <= 25, `probes per round bounded to <= 1 reflexive + 24 predicted (got ${round0Sends.length})`)
      for (const entry of round0Sends) {
        const port = Number(entry.to.split(':')[1])
        assert.ok(port >= 1 && port <= 65535, `predicted port ${port} must stay within [1, 65535]`)
      }

      coneClock.advance(400)
      await flushMicrotasks()
      assert.deepEqual(fallbacks, [symId.nodeId], 'random-port symmetric NAT falls back cleanly after punchWindowMs')
      const totalSends = net.sentLog.filter((e) => e.from === '10.0.3.1:54000').length
      assert.equal(totalSends, round0Sends.length * 3, 'exact bounded probe budget across all 3 rounds')
    } finally {
      coneMgr.close()
    }
  }
})

test('port prediction skips stride spray when |portDelta| exceeds 256 and keeps the predictable budget bounded', () => {
  const local = generatePeerIdentity()
  const clock = manualClock()
  const sent = []
  const mgr = makePredictionManager(local, clock, sent)
  try {
    const skipped = [15_000, 257, -257, 0, Number.NaN, 2.5]
    for (const [index, delta] of skipped.entries()) {
      const peer = generatePeerIdentity()
      sent.length = 0
      mgr.beginPunch({
        peerNodeId: peer.nodeId,
        peerPublicKeyHex: peer.publicKeyHex,
        lanEndpoints: [],
        reflexiveEndpoint: `203.0.113.${10 + index}:41000`,
        localNatType: 'cone',
        peerNatType: 'symmetric',
        peerPortDelta: delta,
      })
      assert.deepEqual(mgr.sessions.get(peer.nodeId).predictedTargets, [], `stride ${String(delta)} must not spray`)
      assert.deepEqual(sent.map((entry) => entry.port), [41000], `stride ${String(delta)} probes only the exact endpoint`)
    }

    // The maximum predictable stride stays inside the 24-port spray budget and
    // never duplicates a candidate that arrived through the normal path.
    const boundaryPeer = generatePeerIdentity()
    mgr.beginPunch({
      peerNodeId: boundaryPeer.nodeId,
      peerPublicKeyHex: boundaryPeer.publicKeyHex,
      lanEndpoints: ['203.0.113.99:41256'],
      reflexiveEndpoint: '203.0.113.99:41000',
      localNatType: 'cone',
      peerNatType: 'symmetric',
      peerPortDelta: 256,
    })
    const predicted = mgr.sessions.get(boundaryPeer.nodeId).predictedTargets
    assert.equal(predicted.length, 23, 'one duplicate candidate is excluded while the rest stay inside the 24-port budget')
    assert.equal(predicted.includes('203.0.113.99:41256'), false, 'predicted targets never duplicate an existing candidate')
    assert.equal(new Set(predicted).size, predicted.length, 'predicted targets are unique')
    for (const endpoint of predicted) {
      const port = Number(endpoint.split(':')[1])
      assert.ok(port >= 1 && port <= 65535, `predicted port ${port} stays in 1..65535`)
    }
  } finally {
    mgr.close()
  }
})

test('predicted HELLOs stay within the 24-port budget in every punch round under alternating strides', () => {
  const local = generatePeerIdentity()
  const clock = manualClock()
  const sent = []
  const mgr = makePredictionManager(local, clock, sent, {
    punchIntervalMs: 100,
    punchRounds: 10,
    punchWindowMs: 1_000,
  })
  const peer = generatePeerIdentity()
  const base = '203.0.113.77:41000'
  const begin = (delta, extra = {}) => mgr.beginPunch({
    peerNodeId: peer.nodeId,
    peerPublicKeyHex: peer.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: base,
    localNatType: 'cone',
    peerNatType: 'symmetric',
    peerPortDelta: delta,
    ...extra,
  })
  try {
    for (let elapsed = 0; elapsed <= 240; elapsed += 20) {
      begin(
        elapsed % 40 === 0 ? 3 : 5,
        elapsed === 60 ? { lanEndpoints: ['203.0.113.77:41111'] } : {},
      )
      clock.advance(20)
    }

    const candidatePorts = new Set([41000, 41111])
    const predicted = sent.filter((entry) => !candidatePorts.has(entry.port))
    const buckets = new Map()
    for (const entry of predicted) {
      const round = Math.floor(entry.at / 100)
      buckets.set(round, (buckets.get(round) ?? 0) + 1)
    }
    assert.deepEqual([...buckets.keys()].sort((a, b) => a - b), [0, 1, 2])
    for (const [round, count] of buckets) {
      assert.ok(count <= 24, `round ${round} sent ${count} predicted HELLOs, above the 24-port budget`)
    }
    assert.equal(buckets.get(0), 24, 'the initial round still sprays the full budget')
    assert.equal(buckets.get(1), 24, 'the next scheduled round gets a fresh 24-port budget')
    assert.equal(buckets.get(2), 24, 'alternating strides cannot compound the per-round budget')
    assert.equal(predicted.length, 72, 'excess stride updates wait for the next scheduled round')
    assert.ok(
      sent.some((entry) => entry.at === 60 && entry.port === 41111),
      'ordinary candidate additions still send immediately while the predicted budget is exhausted',
    )
  } finally {
    mgr.close()
  }
})

test('port prediction clamps predicted ports to 1..65535 at both boundaries', () => {
  const local = generatePeerIdentity()
  const clock = manualClock()
  const sent = []
  const mgr = makePredictionManager(local, clock, sent)
  try {
    const upperPeer = generatePeerIdentity()
    mgr.beginPunch({
      peerNodeId: upperPeer.nodeId,
      peerPublicKeyHex: upperPeer.publicKeyHex,
      lanEndpoints: [],
      reflexiveEndpoint: '203.0.113.5:65530',
      localNatType: 'cone',
      peerNatType: 'symmetric',
      peerPortDelta: 2,
    })
    assert.deepEqual(mgr.sessions.get(upperPeer.nodeId).predictedTargets, [
      '203.0.113.5:65532',
      '203.0.113.5:65534',
      '203.0.113.5:65528',
      '203.0.113.5:65526',
      '203.0.113.5:65524',
      '203.0.113.5:65522',
    ], 'positive stride above 65535 is excluded')
    assert.deepEqual(sent.map((entry) => entry.port), [65530, 65532, 65534, 65528, 65526, 65524, 65522])
    assert.ok(sent.every((entry) => entry.port >= 1 && entry.port <= 65535))

    sent.length = 0
    const lowerPeer = generatePeerIdentity()
    mgr.beginPunch({
      peerNodeId: lowerPeer.nodeId,
      peerPublicKeyHex: lowerPeer.publicKeyHex,
      lanEndpoints: [],
      reflexiveEndpoint: '203.0.113.6:2',
      localNatType: 'cone',
      peerNatType: 'symmetric',
      peerPortDelta: -2,
    })
    assert.deepEqual(mgr.sessions.get(lowerPeer.nodeId).predictedTargets, [
      '203.0.113.6:4',
      '203.0.113.6:6',
      '203.0.113.6:8',
      '203.0.113.6:10',
    ], 'negative stride at or below 0 is excluded')
    assert.deepEqual(sent.map((entry) => entry.port), [2, 4, 6, 8, 10])
    assert.ok(sent.every((entry) => entry.port >= 1 && entry.port <= 65535))
  } finally {
    mgr.close()
  }
})

test('beginPunch clears stale predictedTargets when peer leaves symmetric or stride becomes null', () => {
  const local = generatePeerIdentity()
  const clock = manualClock()
  const sent = []
  const mgr = makePredictionManager(local, clock, sent)
  const peer = generatePeerIdentity()
  const info = (overrides = {}) => ({
    peerNodeId: peer.nodeId,
    peerPublicKeyHex: peer.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: '203.0.113.5:41000',
    localNatType: 'cone',
    peerNatType: 'symmetric',
    peerPortDelta: 3,
    ...overrides,
  })
  try {
    mgr.beginPunch(info())
    assert.ok(mgr.sessions.get(peer.nodeId).predictedTargets.length > 0)

    mgr.beginPunch(info({ peerNatType: 'cone', peerPortDelta: null }))
    assert.deepEqual(mgr.sessions.get(peer.nodeId).predictedTargets, [], 'peer leaving symmetric clears the spray')

    mgr.beginPunch(info())
    assert.ok(mgr.sessions.get(peer.nodeId).predictedTargets.length > 0)

    mgr.beginPunch(info({ peerPortDelta: null }))
    assert.deepEqual(mgr.sessions.get(peer.nodeId).predictedTargets, [], 'an explicit null stride clears the spray')

    mgr.beginPunch(info())
    assert.ok(mgr.sessions.get(peer.nodeId).predictedTargets.length > 0)

    mgr.beginPunch(info({ localNatType: 'symmetric' }))
    assert.deepEqual(mgr.sessions.get(peer.nodeId).predictedTargets, [], 'local NAT losing prediction eligibility clears the spray')

    mgr.beginPunch(info({ localNatType: 'public' }))
    assert.ok(mgr.sessions.get(peer.nodeId).predictedTargets.length > 0, 'public local NAT predicts again')

    clock.advance(5_000)
    assert.equal(mgr.peerState(peer.nodeId)?.state, 'idle')
    assert.deepEqual(mgr.sessions.get(peer.nodeId).predictedTargets, [], 'punch window expiry clears the spray before silent reprobe')
  } finally {
    mgr.close()
  }
})

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('PeerPunchManager recovers owned IPv4 socket with bounded bind retry backoff and send-path recovery', async (t) => {
  const clock = manualClock()
  const recovered = []
  const created = []
  const bindPlan = [
    'ok',
    'async-error',
    'sync-throw',
    'async-error',
    'async-error',
    'async-error',
    'ok',
    'ok',
    'ok',
    'async-error',
    'ok',
  ]
  let assignedPort = 54321

  class ScriptedUdp4Socket extends EventEmitter {
    constructor(port) {
      super()
      this.assignedPort = port
      this.port = 0
      this.bound = false
      this.closed = false
      this.closeCalls = 0
      this.bindCalls = []
      this.sent = []
      this.throwOnSend = null
    }
    unref() { return this }
    address() {
      if (!this.bound || this.closed) {
        throw Object.assign(new Error('not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
      }
      return { address: '127.0.0.1', port: this.port, family: 'IPv4' }
    }
    bind(opts) {
      this.bindCalls.push(opts)
      const outcome = bindPlan.shift() ?? 'ok'
      if (outcome === 'sync-throw') {
        throw Object.assign(new Error('bind threw'), { code: 'EADDRINUSE' })
      }
      process.nextTick(() => {
        if (this.closed) return
        if (outcome === 'async-error') {
          this.emit('error', Object.assign(new Error('bind failed'), { code: 'EADDRNOTAVAIL' }))
          return
        }
        this.bound = true
        this.port = this.assignedPort
        this.emit('listening')
      })
    }
    send(bytes, port, address, callback) {
      if (this.closed) {
        throw Object.assign(new Error('Not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
      }
      if (this.throwOnSend) throw this.throwOnSend
      this.sent.push({ bytes: Buffer.from(bytes), port, address })
      if (typeof callback === 'function') process.nextTick(() => callback(null))
    }
    close() {
      this.closeCalls += 1
      this.closed = true
      this.bound = false
    }
  }

  t.mock.method(dgram, 'createSocket', () => {
    const sock = new ScriptedUdp4Socket(assignedPort++)
    created.push(sock)
    return sock
  })

  const local = generatePeerIdentity()
  const peer = generatePeerIdentity()
  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: local,
    socket6: null,
    bindHost: '127.0.0.1',
    clock,
    onSocketRecovered: (family) => recovered.push(family),
  })
  t.after(() => mgr.close())
  await mgr.ready()

  const first = mgr.getPrimarySocket()
  assert.equal(first, created[0])
  assert.ok(first.address().port > 0)
  assert.equal(clock.pendingCount(), 0)

  first.emit('error', Object.assign(new Error('bad fd'), { code: 'EBADF' }))
  assert.equal(created.length, 2, 'first replacement is created immediately')
  assert.equal(first.closed, true)
  assert.equal(first.closeCalls, 1, 'faulted socket is closed exactly once')
  assert.equal(mgr.getPrimarySocket(), null, 'unbound replacement is not exposed')
  const failedAsync = created[1]
  assert.deepEqual(failedAsync.bindCalls, [{ port: 0, address: '127.0.0.1' }])
  await tick()
  assert.equal(failedAsync.closed, true, 'async bind failure closes the failed replacement')
  assert.equal(recovered.length, 0)
  assert.equal(clock.pendingCount(), 1, '500ms retry timer is armed')
  assert.equal(mgr.getPrimarySocket(), null)

  clock.advance(499)
  assert.equal(created.length, 2, 'retry does not fire early')
  clock.advance(1)
  assert.equal(created.length, 3, '500ms retry creates the next replacement')
  const failedSync = created[2]
  assert.equal(failedSync.closed, true, 'sync bind throw closes the failed replacement')
  assert.equal(clock.pendingCount(), 1, '1000ms retry timer is armed')
  assert.equal(mgr.getPrimarySocket(), null)
  assert.equal(recovered.length, 0)

  clock.advance(999)
  assert.equal(created.length, 3)
  clock.advance(1)
  assert.equal(created.length, 4, '1000ms retry creates the next replacement')
  const failedThird = created[3]
  await tick()
  assert.equal(failedThird.closed, true)
  assert.equal(clock.pendingCount(), 1)
  assert.equal(recovered.length, 0)

  clock.advance(1_999)
  assert.equal(created.length, 4)
  clock.advance(1)
  assert.equal(created.length, 5, '2000ms retry creates the next replacement')
  const failedFourth = created[4]
  await tick()
  assert.equal(failedFourth.closed, true)
  assert.equal(clock.pendingCount(), 1)

  clock.advance(4_999)
  assert.equal(created.length, 5)
  clock.advance(1)
  assert.equal(created.length, 6, '5000ms retry creates the next replacement')
  const failedFifth = created[5]
  await tick()
  assert.equal(failedFifth.closed, true)
  assert.equal(clock.pendingCount(), 1)

  clock.advance(4_999)
  assert.equal(created.length, 6)
  clock.advance(1)
  assert.equal(created.length, 7, 'retry backoff holds at the 5000ms cap')
  const recoveredSocket = created[6]
  await tick()
  assert.equal(recoveredSocket.bound, true)
  assert.equal(clock.pendingCount(), 0)
  assert.deepEqual(recovered, [4])
  assert.equal(mgr.getPrimarySocket(), recoveredSocket)

  mgr.beginPunch({
    peerNodeId: peer.nodeId,
    peerPublicKeyHex: peer.publicKeyHex,
    lanEndpoints: ['127.0.0.1:43210'],
  })
  const sentHello = recoveredSocket.sent.find((entry) => JSON.parse(entry.bytes.toString('utf8')).kind === 'zr-hello')
  assert.ok(sentHello, 'recovered socket sends HELLO')
  assert.equal(sentHello.port, 43210)

  const peerEph = generateEphemeralX25519()
  recoveredSocket.emit('message', buildPeerHandshakeEnvelope({
    kind: 'hello',
    networkId: NET_ID,
    identity: peer,
    selfEphPubHex: peerEph.publicKeyHex,
    peerNodeId: local.nodeId,
    peerEphPubHex: null,
    nonce: randomBytes(8).toString('hex'),
    timestamp: clock.now(),
  }), { address: '127.0.0.1', port: 43211 })
  const sentAck = recoveredSocket.sent.find((entry) => (
    entry.port === 43211 && JSON.parse(entry.bytes.toString('utf8')).kind === 'zr-hello-ack'
  ))
  assert.ok(sentAck, 'recovered socket receives HELLO and replies with ACK')
  mgr.dropPeer(peer.nodeId)
  assert.equal(clock.pendingCount(), 0)

  recoveredSocket.throwOnSend = Object.assign(new Error('Not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
  mgr.beginPunch({
    peerNodeId: peer.nodeId,
    peerPublicKeyHex: peer.publicKeyHex,
    lanEndpoints: ['127.0.0.1:43212'],
  })
  assert.equal(recoveredSocket.closed, true, 'send failure triggers bounded recovery')
  assert.equal(created.length, 8)
  const sendRecovered = created[7]
  assert.equal(mgr.getPrimarySocket(), null)
  assert.deepEqual(sendRecovered.bindCalls, [{ port: 0, address: '127.0.0.1' }])
  mgr.dropPeer(peer.nodeId)
  await tick()
  assert.equal(sendRecovered.bound, true)
  assert.equal(mgr.getPrimarySocket(), sendRecovered)
  assert.deepEqual(recovered, [4, 4])
  assert.equal(clock.pendingCount(), 0)

  clock.advance(500)
  sendRecovered.emit('error', Object.assign(new Error('bad fd'), { code: 'EBADF' }))
  assert.equal(created.length, 8, 'fatal error inside cooldown defers socket creation')
  assert.equal(sendRecovered.closed, true, 'faulted socket is invalidated immediately during cooldown')
  assert.equal(mgr.getPrimarySocket(), null, 'faulted socket is no longer exposed during cooldown')
  assert.equal(mgr.lanEndpoints().filter((ep) => !ep.startsWith('[')).length, 0, 'faulted IPv4 port is omitted during cooldown')
  assert.equal(clock.pendingCount(), 1, 'deferred replacement timer is scheduled for remaining cooldown')
  assert.deepEqual(recovered, [4, 4])

  clock.advance(500)
  assert.equal(created.length, 9, 'deferred replacement runs when cooldown expires')
  const cooldownRecovered = created[8]
  await tick()
  assert.equal(cooldownRecovered.bound, true)
  assert.equal(mgr.getPrimarySocket(), cooldownRecovered)
  assert.deepEqual(recovered, [4, 4, 4])

  clock.advance(1_000)
  cooldownRecovered.emit('error', Object.assign(new Error('bad fd'), { code: 'EBADF' }))
  assert.equal(created.length, 10)
  const retryPending = created[9]
  await tick()
  assert.equal(retryPending.closed, true)
  assert.equal(clock.pendingCount(), 1, 'failed replacement leaves a retry timer pending')
  assert.equal(mgr.getPrimarySocket(), null)

  mgr.close()
  assert.equal(clock.pendingCount(), 0, 'close clears the pending retry timer')
  assert.equal(mgr.getPrimarySocket(), null)
  for (const sock of created) {
    assert.equal(sock.closeCalls, 1, 'every created socket is dereferenced and closed exactly once')
  }
  clock.advance(10_000)
  await tick()
  assert.equal(created.length, 10, 'no retry runs after close')
  assert.equal(retryPending.closed, true)
  assert.deepEqual(recovered, [4, 4, 4])
})

test('PeerPunchManager recovers owned IPv6 socket6 with bounded bind retry backoff and clears timer on close', async (t) => {
  const clock = manualClock()
  const recovered = []
  const ipv6Sockets = []
  const bindPlan = ['ok', 'async-error', 'sync-throw', 'ok', 'ok', 'async-error', 'ok']
  let nextPort = 41001

  class ScriptedUdp6Socket extends EventEmitter {
    constructor(opts, port) {
      super()
      this.createOpts = opts
      this.assignedPort = port
      this.port = 0
      this.bound = false
      this.closed = false
      this.closeCalls = 0
      this.unreffed = false
      this.bindCalls = []
    }
    unref() {
      this.unreffed = true
      return this
    }
    address() {
      if (!this.bound || this.closed) {
        throw Object.assign(new Error('not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
      }
      return { address: '::', port: this.port, family: 'IPv6' }
    }
    bind(opts) {
      this.bindCalls.push(opts)
      const outcome = bindPlan.shift() ?? 'ok'
      if (outcome === 'sync-throw') {
        throw Object.assign(new Error('v6 bind threw'), { code: 'EADDRINUSE' })
      }
      process.nextTick(() => {
        if (this.closed) return
        if (outcome === 'async-error') {
          this.emit('error', Object.assign(new Error('v6 bind failed'), { code: 'EADDRNOTAVAIL' }))
          return
        }
        this.bound = true
        this.port = this.assignedPort
        this.emit('listening')
      })
    }
    send() {}
    close() {
      this.closeCalls += 1
      this.closed = true
      this.bound = false
    }
  }

  const origCreateSocket = dgram.createSocket.bind(dgram)
  t.mock.method(dgram, 'createSocket', (opts) => {
    if (opts && typeof opts === 'object' && opts.type === 'udp6') {
      const sock = new ScriptedUdp6Socket(opts, nextPort++)
      ipv6Sockets.push(sock)
      return sock
    }
    return origCreateSocket(opts)
  })

  const interfaces = () => ({
    en0: [
      { address: '192.168.1.10', family: 'IPv4', internal: false },
      { address: 'fd00::10', family: 'IPv6', internal: false },
    ],
  })

  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: generatePeerIdentity(),
    bindHost: '127.0.0.1',
    enableIpv6: true,
    clock,
    interfaces,
    onSocketRecovered: (family) => recovered.push(family),
  })
  t.after(() => mgr.close())
  await mgr.ready()

  assert.equal(ipv6Sockets.length, 1)
  const first6 = ipv6Sockets[0]
  assert.deepEqual(first6.createOpts, { type: 'udp6', ipv6Only: true })
  assert.equal(first6.unreffed, true)
  assert.deepEqual(first6.bindCalls, [{ port: 0, address: '::' }])
  assert.ok(mgr.lanEndpoints().includes('[fd00::10]:41001'))

  first6.emit('error', Object.assign(new Error('net unreachable'), { code: 'ENETUNREACH' }))
  assert.equal(first6.closed, true)
  assert.equal(ipv6Sockets.length, 2)
  const failedAsync6 = ipv6Sockets[1]
  assert.equal(failedAsync6.unreffed, true)
  assert.deepEqual(failedAsync6.bindCalls, [{ port: 0, address: '::' }])
  await tick()
  assert.equal(failedAsync6.closed, true)
  assert.equal(recovered.length, 0)
  assert.equal(clock.pendingCount(), 1, '500ms IPv6 retry timer is armed')

  clock.advance(499)
  assert.equal(ipv6Sockets.length, 2)
  clock.advance(1)
  assert.equal(ipv6Sockets.length, 3, '500ms retry creates IPv6 replacement')
  const failedSync6 = ipv6Sockets[2]
  assert.equal(failedSync6.closed, true)
  assert.equal(clock.pendingCount(), 1, '1000ms IPv6 retry timer is armed')
  assert.equal(recovered.length, 0)

  clock.advance(999)
  assert.equal(ipv6Sockets.length, 3)
  clock.advance(1)
  assert.equal(ipv6Sockets.length, 4, '1000ms retry creates IPv6 replacement')
  const recovered6 = ipv6Sockets[3]
  assert.deepEqual(recovered6.createOpts, { type: 'udp6', ipv6Only: true })
  assert.equal(recovered6.unreffed, true)
  assert.deepEqual(recovered6.bindCalls, [{ port: 0, address: '::' }])
  await tick()
  assert.equal(recovered6.bound, true)
  assert.equal(clock.pendingCount(), 0)
  assert.deepEqual(recovered, [6])
  assert.ok(mgr.lanEndpoints().includes('[fd00::10]:41004'))

  recovered6.emit('error', Object.assign(new Error('net unreachable'), { code: 'ENETUNREACH' }))
  assert.equal(recovered6.closed, true)
  assert.equal(ipv6Sockets.length, 5)
  const second6 = ipv6Sockets[4]
  await tick()
  assert.equal(second6.bound, true)
  assert.deepEqual(recovered, [6, 6])
  assert.ok(mgr.lanEndpoints().includes('[fd00::10]:41005'))

  clock.advance(500)
  second6.emit('error', Object.assign(new Error('bad fd'), { code: 'EBADF' }))
  assert.equal(ipv6Sockets.length, 5, 'fatal IPv6 error inside cooldown defers replacement')
  assert.equal(second6.closed, true, 'faulted IPv6 socket is invalidated immediately during cooldown')
  assert.equal(mgr.lanEndpoints().includes('[fd00::10]:41005'), false, 'faulted IPv6 port is omitted during cooldown')
  assert.equal(clock.pendingCount(), 1, 'deferred IPv6 replacement timer is armed for remaining cooldown')
  assert.deepEqual(recovered, [6, 6])

  clock.advance(500)
  assert.equal(ipv6Sockets.length, 6, 'deferred IPv6 replacement runs when cooldown expires')
  const retryPending6 = ipv6Sockets[5]
  await tick()
  assert.equal(retryPending6.closed, true)
  assert.equal(clock.pendingCount(), 1, 'failed IPv6 replacement leaves a retry timer pending')

  mgr.close()
  assert.equal(clock.pendingCount(), 0, 'close clears the IPv6 retry timer')
  for (const sock of ipv6Sockets) {
    assert.equal(sock.closeCalls, 1, 'every IPv6 socket is closed exactly once')
  }
  clock.advance(10_000)
  await tick()
  assert.equal(ipv6Sockets.length, 6, 'no IPv6 retry runs after close')
  assert.equal(retryPending6.closed, true)
  assert.deepEqual(recovered, [6, 6])
})

test('getPrimarySocket returns null while the replacement socket is unbound and never rebinds it', async (t) => {
  const clock = manualClock()
  const recovered = []
  const created = []
  let nextPort = 55001

  class DeferredBindUdp4Socket extends EventEmitter {
    constructor(port) {
      super()
      this.assignedPort = port
      this.port = 0
      this.bound = false
      this.closed = false
      this.bindCalls = []
      this.pendingBind = null
    }
    unref() { return this }
    address() {
      if (!this.bound || this.closed) {
        throw Object.assign(new Error('not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
      }
      return { address: '127.0.0.1', port: this.port, family: 'IPv4' }
    }
    bind(opts) {
      this.bindCalls.push(opts)
      if (this.bindCalls.length > 1) {
        throw Object.assign(new Error('bind already called'), { code: 'ERR_SOCKET_BIND_ALREADY_CALLED' })
      }
      this.pendingBind = () => {
        if (this.closed) return
        this.bound = true
        this.port = this.assignedPort
        this.emit('listening')
      }
    }
    send() {}
    close() {
      this.closed = true
      this.bound = false
    }
  }

  t.mock.method(dgram, 'createSocket', () => {
    const sock = new DeferredBindUdp4Socket(nextPort++)
    created.push(sock)
    return sock
  })

  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: generatePeerIdentity(),
    socket6: null,
    bindHost: '127.0.0.1',
    clock,
    onSocketRecovered: (family) => recovered.push(family),
  })
  t.after(() => mgr.close())
  created[0].pendingBind()
  await mgr.ready()

  const first = mgr.getPrimarySocket()
  assert.equal(first, created[0])
  assert.deepEqual(first.bindCalls, [{ port: 0, address: '127.0.0.1' }])

  first.emit('error', Object.assign(new Error('bad fd'), { code: 'EBADF' }))
  assert.equal(created.length, 2)
  const replacement = created[1]
  assert.equal(mgr.getPrimarySocket(), null, 'unbound replacement is never returned')
  assert.deepEqual(replacement.bindCalls, [{ port: 0, address: '127.0.0.1' }])
  assert.equal(mgr.getPrimarySocket(), null)
  assert.equal(replacement.bindCalls.length, 1, 'replacement bind(0) is called only once')
  assert.equal(recovered.length, 0)

  replacement.pendingBind()
  await tick()
  assert.equal(mgr.getPrimarySocket(), replacement)
  assert.equal(replacement.bindCalls.length, 1)
  assert.deepEqual(recovered, [4])
  assert.equal(clock.pendingCount(), 0)
})

test('PeerPunchManager ready() resolves when the initial owned socket bind fails and recovery retries on the virtual clock', async (t) => {
  const clock = manualClock()
  const recovered = []
  const created = []
  const outcomes = ['async-error', 'async-error', 'ok']
  let nextPort = 56001

  class BindFailUdp4Socket extends EventEmitter {
    constructor(port) {
      super()
      this.assignedPort = port
      this.port = 0
      this.bound = false
      this.closed = false
      this.bindCalls = []
    }
    unref() { return this }
    address() {
      if (!this.bound || this.closed) {
        throw Object.assign(new Error('not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
      }
      return { address: '127.0.0.1', port: this.port, family: 'IPv4' }
    }
    bind(opts) {
      this.bindCalls.push(opts)
      const outcome = outcomes.shift() ?? 'ok'
      process.nextTick(() => {
        if (this.closed) return
        if (outcome === 'async-error') {
          this.emit('error', Object.assign(new Error('bind failed'), { code: 'EADDRNOTAVAIL' }))
          return
        }
        this.bound = true
        this.port = this.assignedPort
        this.emit('listening')
      })
    }
    send() {}
    close() {
      this.closed = true
      this.bound = false
    }
  }

  t.mock.method(dgram, 'createSocket', () => {
    const sock = new BindFailUdp4Socket(nextPort++)
    created.push(sock)
    return sock
  })

  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: generatePeerIdentity(),
    socket6: null,
    bindHost: '127.0.0.1',
    clock,
    onSocketRecovered: (family) => recovered.push(family),
  })
  t.after(() => mgr.close())
  await mgr.ready()
  await tick()
  assert.equal(created.length, 2, 'initial async bind error starts an immediate replacement')
  assert.equal(created[0].closed, true)
  assert.equal(created[1].closed, true)
  assert.equal(mgr.getPrimarySocket(), null)
  assert.equal(clock.pendingCount(), 1, 'failed replacement arms the 500ms retry timer')
  assert.deepEqual(recovered, [])

  clock.advance(499)
  assert.equal(created.length, 2)
  clock.advance(1)
  assert.equal(created.length, 3, 'retry creates a bound replacement')
  await tick()
  assert.equal(created[2].bound, true)
  assert.equal(mgr.getPrimarySocket(), created[2])
  assert.deepEqual(recovered, [4])
  assert.equal(clock.pendingCount(), 0)
})

test('lanEndpoints() omits a family while its socket is faulted or in bind backoff and restores it on recovery', async (t) => {
  const clock = manualClock()
  const created = []
  const bindPlan = ['ok', 'ok', 'async-error', 'ok', 'async-error', 'ok']
  let nextPort = 43001

  class ScriptedLanSocket extends EventEmitter {
    constructor(type, port) {
      super()
      this.type = type
      this.assignedPort = port
      this.port = 0
      this.bound = false
      this.closed = false
      this.closeCalls = 0
      this.bindCalls = []
    }
    unref() { return this }
    address() {
      if (!this.bound || this.closed) {
        throw Object.assign(new Error('not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
      }
      return {
        address: this.type === 'udp6' ? '::' : '127.0.0.1',
        port: this.port,
        family: this.type === 'udp6' ? 'IPv6' : 'IPv4',
      }
    }
    bind(opts) {
      this.bindCalls.push(opts)
      const outcome = bindPlan.shift() ?? 'ok'
      process.nextTick(() => {
        if (this.closed) return
        if (outcome === 'async-error') {
          this.emit('error', Object.assign(new Error('bind failed'), { code: 'EADDRNOTAVAIL' }))
          return
        }
        this.bound = true
        this.port = this.assignedPort
        this.emit('listening')
      })
    }
    send() {}
    close() {
      this.closeCalls += 1
      this.closed = true
      this.bound = false
    }
  }

  t.mock.method(dgram, 'createSocket', (opts) => {
    const type = typeof opts === 'string' ? opts : opts?.type
    const sock = new ScriptedLanSocket(type, nextPort++)
    created.push(sock)
    return sock
  })

  let failInterfaces = false
  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: generatePeerIdentity(),
    bindHost: '127.0.0.1',
    enableIpv6: true,
    clock,
    interfaces: () => {
      if (failInterfaces) throw transientNetworkError()
      return {
        en0: [
          { address: '192.168.1.10', family: 'IPv4', internal: false },
          { address: 'fd00::10', family: 'IPv6', internal: false },
        ],
      }
    },
  })
  t.after(() => mgr.close())
  await mgr.ready()
  assert.equal(created.length, 2)
  const [sock4, sock6] = created
  assert.equal(sock4.type, 'udp4')
  assert.equal(sock6.type, 'udp6')
  assert.deepEqual(mgr.lanEndpoints(), ['192.168.1.10:43001', '[fd00::10]:43002'])

  sock4.emit('error', Object.assign(new Error('bad fd'), { code: 'EBADF' }))
  assert.equal(sock4.closeCalls, 1)
  assert.equal(created.length, 3, 'IPv4 replacement socket created')
  assert.deepEqual(mgr.lanEndpoints(), ['[fd00::10]:43002'], 'IPv4 endpoints omitted while recovering')
  failInterfaces = true
  assert.deepEqual(mgr.lanEndpoints(), ['[fd00::10]:43002'], 'failed interface read cannot resurrect a dead family port')
  failInterfaces = false
  await tick()
  assert.equal(created[2].closed, true)
  assert.equal(created[2].closeCalls, 1)
  assert.deepEqual(mgr.lanEndpoints(), ['[fd00::10]:43002'], 'IPv4 endpoints stay omitted during bind backoff')

  clock.advance(500)
  await tick()
  const recovered4 = created[3]
  assert.equal(recovered4.bound, true)
  assert.deepEqual(mgr.lanEndpoints(), ['192.168.1.10:43004', '[fd00::10]:43002'])

  sock6.emit('error', Object.assign(new Error('net unreachable'), { code: 'ENETUNREACH' }))
  assert.equal(sock6.closeCalls, 1)
  assert.equal(created.length, 5, 'IPv6 replacement socket created')
  assert.deepEqual(mgr.lanEndpoints(), ['192.168.1.10:43004'], 'IPv6 endpoints omitted while recovering')
  await tick()
  assert.equal(created[4].closed, true)
  assert.deepEqual(mgr.lanEndpoints(), ['192.168.1.10:43004'], 'IPv6 endpoints stay omitted during bind backoff')

  clock.advance(500)
  await tick()
  const recovered6 = created[5]
  assert.equal(recovered6.bound, true)
  assert.deepEqual(mgr.lanEndpoints(), ['192.168.1.10:43004', '[fd00::10]:43006'])
})

test('PeerPunchManager.close() immediately after a socket fault closes each socket exactly once', async (t) => {
  const clock = manualClock()
  const created = []
  let nextPort = 44001

  class CloseCountingSocket extends EventEmitter {
    constructor(port) {
      super()
      this.assignedPort = port
      this.port = 0
      this.bound = false
      this.closed = false
      this.closeCalls = 0
    }
    unref() { return this }
    address() {
      if (!this.bound || this.closed) {
        throw Object.assign(new Error('not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
      }
      return { address: '127.0.0.1', port: this.port, family: 'IPv4' }
    }
    bind() {
      process.nextTick(() => {
        if (this.closed) return
        this.bound = true
        this.port = this.assignedPort
        this.emit('listening')
      })
    }
    send() {}
    close() {
      this.closeCalls += 1
      if (this.closeCalls > 1) {
        throw Object.assign(new Error('already closed'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
      }
      this.closed = true
      this.bound = false
    }
  }

  t.mock.method(dgram, 'createSocket', () => {
    const sock = new CloseCountingSocket(nextPort++)
    created.push(sock)
    return sock
  })
  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: generatePeerIdentity(),
    socket6: null,
    bindHost: '127.0.0.1',
    clock,
  })
  t.after(() => mgr.close())
  await mgr.ready()
  const first = mgr.getPrimarySocket()
  assert.equal(first, created[0])

  first.emit('error', Object.assign(new Error('bad fd'), { code: 'EBADF' }))
  assert.equal(first.closeCalls, 1, 'faulted socket closed once')
  assert.equal(created.length, 2, 'replacement created synchronously')
  const replacement = created[1]
  assert.equal(mgr.getPrimarySocket(), null, 'replacement is not exposed before listening')
  assert.doesNotThrow(() => mgr.close())
  assert.equal(first.closeCalls, 1)
  assert.equal(replacement.closeCalls, 1, 'in-flight replacement dereferenced and closed once')
  assert.equal(clock.pendingCount(), 0)
  await tick()
  assert.equal(created.length, 2, 'no retry runs after close')
  assert.equal(replacement.closeCalls, 1)
  assert.equal(mgr.getPrimarySocket(), null)
})

test('owned socket recovery re-probes active punching and direct sessions without a keepalive tick', async (t) => {
  const clock = manualClock()
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const C = generatePeerIdentity()

  const raw = await openSocket('127.0.0.1')
  const helloPackets = []
  const helloWaiters = []
  raw.on('message', (buf, rinfo) => {
    let parsed = null
    try { parsed = JSON.parse(buf.toString('utf8')) } catch {}
    if (parsed?.kind !== 'zr-hello') return
    const packet = { parsed, rinfo }
    if (helloWaiters.length > 0) helloWaiters.shift()(packet)
    else helloPackets.push(packet)
  })
  const nextHello = () => (
    helloPackets.length > 0
      ? Promise.resolve(helloPackets.shift())
      : new Promise((resolve) => helloWaiters.push(resolve))
  )

  const sockB = await openSocket('127.0.0.1')
  const bSent = []
  const bSendWaiters = []
  const origBSend = sockB.send.bind(sockB)
  sockB.send = (buf, ...args) => {
    let header = null
    try { header = decodeFrameHeader(buf) } catch {}
    const entry = { header, port: args[0] }
    bSent.push(entry)
    for (let i = bSendWaiters.length - 1; i >= 0; i -= 1) {
      if (!bSendWaiters[i].predicate(entry)) continue
      const waiter = bSendWaiters[i]
      bSendWaiters.splice(i, 1)
      waiter.resolve(entry)
    }
    return origBSend(buf, ...args)
  }
  const waitBSendSince = (fromIndex, predicate) => {
    const existing = bSent.slice(fromIndex).find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve) => bSendWaiters.push({ predicate, resolve }))
  }

  const created = []
  const origCreateSocket = dgram.createSocket.bind(dgram)
  t.mock.method(dgram, 'createSocket', (opts) => {
    const sock = origCreateSocket(opts)
    const entry = { sock, listening: defer() }
    sock.once('listening', () => entry.listening.resolve())
    created.push(entry)
    return sock
  })

  const aReady = defer()
  const bReady = defer()
  const dataAfterRecovery = defer()
  const mgrA = new PeerPunchManager({
    networkId: NET_ID,
    identity: A,
    socket6: null,
    bindHost: '127.0.0.1',
    enableIpv6: false,
    clock,
    onDirectReady: () => aReady.resolve(),
    onEncryptedFrame: (_header, plaintext) => {
      if (Buffer.from(plaintext).toString('utf8') === 'after-recovery') dataAfterRecovery.resolve()
    },
  })
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: B,
    socket: sockB,
    socket6: null,
    enableIpv6: false,
    clock,
    onDirectReady: () => bReady.resolve(),
  })
  t.after(async () => {
    const waits = []
    for (const entry of created) {
      let open = false
      try { entry.sock.address(); open = true } catch {}
      if (open) waits.push(waitClose(entry.sock))
    }
    for (const sock of [sockB, raw]) {
      let open = false
      try { sock.address(); open = true } catch {}
      if (open) waits.push(waitClose(sock))
    }
    try { mgrA.close() } catch {}
    try { mgrB.close() } catch {}
    try { raw.close() } catch {}
    await Promise.all(waits)
  })

  await mgrA.ready()
  await mgrB.ready()
  const firstSock = mgrA.getPrimarySocket()
  assert.equal(firstSock, created[0].sock)
  const firstPort = firstSock.address().port

  mgrB.beginPunch({ peerNodeId: A.nodeId, peerPublicKeyHex: A.publicKeyHex, lanEndpoints: [] })
  mgrA.beginPunch({
    peerNodeId: B.nodeId,
    peerPublicKeyHex: B.publicKeyHex,
    lanEndpoints: [endpointOf(sockB)],
    reflexiveEndpoint: null,
  })
  await withTimeout(Promise.all([aReady.promise, bReady.promise]), 1000, 'pair direct ready')
  const ciphersBefore = mgrA.sessionCiphers(B.nodeId)
  assert.ok(ciphersBefore, 'direct session derived ciphers before the socket fault')

  const firstHelloWaiter = nextHello()
  mgrA.beginPunch({
    peerNodeId: C.nodeId,
    peerPublicKeyHex: C.publicKeyHex,
    lanEndpoints: [`127.0.0.1:${raw.address().port}`],
    reflexiveEndpoint: null,
  })
  const firstHello = await withTimeout(firstHelloWaiter, 1000, 'initial punching HELLO')
  assert.equal(firstHello.rinfo.port, firstPort)
  assert.equal(mgrA.peerState(C.nodeId)?.state, 'punching')

  const secondHelloWaiter = nextHello()
  const clockBefore = clock.now()
  const bSentBefore = bSent.length
  firstSock.emit('error', Object.assign(new Error('bad fd'), { code: 'EBADF' }))
  assert.equal(created.length, 2, 'replacement socket created immediately')
  const secondSock = created[1].sock
  assert.notEqual(secondSock, firstSock)
  await withTimeout(created[1].listening.promise, 1000, 'replacement socket bound')
  const secondPort = secondSock.address().port

  const secondHello = await withTimeout(secondHelloWaiter, 1000, 'punching HELLO after socket recovery')
  assert.equal(secondHello.rinfo.port, secondPort, 'fresh HELLO leaves the replacement socket')
  assert.notEqual(secondHello.parsed.nonce, firstHello.parsed.nonce, 'punching session restarted its handshake')
  await withTimeout(
    waitBSendSince(bSentBefore, (entry) => entry.header?.frameType === PeerFrameType.PONG && entry.port === secondPort),
    1000,
    'peer PONG for the direct recovery PING',
  )
  assert.equal(mgrA.peerState(B.nodeId)?.state, 'direct')
  assert.equal(mgrA.peerState(C.nodeId)?.state, 'punching')
  assert.equal(mgrA.sessionCiphers(B.nodeId), ciphersBefore, 'direct recovery keeps live ciphers')
  assert.equal(clock.now(), clockBefore, 'recovery re-probes without waiting for a keepalive tick')

  mgrB.frameSenderFor(A.nodeId)(PeerFrameType.DATA, 1, Buffer.from('after-recovery'), 0)
  await withTimeout(dataAfterRecovery.promise, 1000, 'B delivers DATA to A over the recovered endpoint')
})

test('repeated socket recovery preserves lastSeen so silent direct peers still trip onDirectLost on time', async (t) => {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const clock = manualClock(0)
  const sockB = dgram.createSocket('udp4')
  await new Promise((resolve) => sockB.bind(0, '127.0.0.1', resolve))
  t.after(() => { try { sockB.close() } catch {} })

  const created = []
  const origCreateSocket = dgram.createSocket.bind(dgram)
  t.mock.method(dgram, 'createSocket', (opts) => {
    const sock = origCreateSocket(opts)
    const listening = defer()
    sock.once('listening', () => listening.resolve())
    created.push({ sock, listening })
    return sock
  })

  const aReady = defer()
  const bReady = defer()
  const lostAt = []
  const mgrA = new PeerPunchManager({
    networkId: NET_ID,
    identity: A,
    socket6: null,
    bindHost: '127.0.0.1',
    enableIpv6: false,
    clock,
    keepAliveMs: 5_000,
    lossTimeoutMs: 15_000,
    onDirectReady: (id) => { if (id === B.nodeId) aReady.resolve() },
    onDirectLost: (id) => { if (id === B.nodeId) lostAt.push(clock.now()) },
  })
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: B,
    socket: sockB,
    socket6: null,
    enableIpv6: false,
    clock,
    keepAliveMs: 5_000,
    lossTimeoutMs: 15_000,
    onDirectReady: (id) => { if (id === A.nodeId) bReady.resolve() },
  })
  t.after(() => { mgrA.close(); mgrB.close() })

  await mgrA.ready()
  await mgrB.ready()
  mgrB.beginPunch({ peerNodeId: A.nodeId, peerPublicKeyHex: A.publicKeyHex, lanEndpoints: [] })
  mgrA.beginPunch({
    peerNodeId: B.nodeId,
    peerPublicKeyHex: B.publicKeyHex,
    lanEndpoints: [endpointOf(sockB)],
    reflexiveEndpoint: null,
  })
  await withTimeout(Promise.all([aReady.promise, bReady.promise]), 1000, 'pair direct ready')
  // Silence B completely so no authenticated packet arrives after t=0.
  mgrB.close()

  clock.advance(14_000)
  assert.deepEqual(lostAt, [], 'still before 15s loss deadline')
  const firstSock = mgrA.getPrimarySocket()
  firstSock.emit('error', Object.assign(new Error('bad fd'), { code: 'EBADF' }))
  await withTimeout(created[1].listening.promise, 1000, 'replacement socket bound at 14s')

  clock.advance(1_000)
  assert.deepEqual(lostAt, [15_000], 'recovery at 14s does not postpone onDirectLost beyond lastSeen + 15s')
})

test('probeStunNatType on a closed socket cleans up its bind error listener without leaking', async () => {
  const closedSock = dgram.createSocket('udp4')
  await new Promise((resolve) => closedSock.close(resolve))
  const before = closedSock.listenerCount('error')
  const identity = generatePeerIdentity()
  const r1 = await probeStunNatType({
    socket: closedSock,
    primaryHost: '127.0.0.1',
    primaryPort: 3478,
    networkId: NET_ID,
    identity,
    timeoutMs: 500,
  })
  const r2 = await probeStunNatType({
    socket: closedSock,
    primaryHost: '127.0.0.1',
    primaryPort: 3478,
    networkId: NET_ID,
    identity,
    timeoutMs: 500,
  })
  assert.deepEqual(r1, { reflexiveEndpoint: null, natType: 'unknown', transportError: true })
  assert.deepEqual(r2, { reflexiveEndpoint: null, natType: 'unknown', transportError: true })
  assert.equal(closedSock.listenerCount('error'), before, 'no error listeners leaked across repeated closed-socket probes')
})

function closeUdpOnAfter(t, socket) {
  t.after(async () => {
    const closed = new Promise((resolve) => socket.once('close', resolve))
    try {
      socket.close()
    } catch {
      return
    }
    await closed
  })
}

function collectJsonPackets(socket) {
  const packets = []
  socket.on('message', (buf) => {
    try { packets.push(JSON.parse(buf.toString('utf8'))) } catch {}
  })
  return packets
}

async function waitPacketCount(arr, expected, label) {
  const deadline = Date.now() + 2000
  while (arr.length < expected && Date.now() < deadline) await sleep(5)
  assert.equal(arr.length, expected, label)
}

test('beginPunch resetWindow=true resets the window once preserving key/nonce; a second distinct reflexive endpoint cannot reset again', async (t) => {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const clock = manualClock()
  let fallbacks = 0
  const { mgr, socket } = await makeManager(A, clock, {
    punchIntervalMs: 100,
    punchRounds: 10,
    punchWindowMs: 1000,
    onPunchFallback: () => { fallbacks += 1 },
  })
  t.after(async () => { await closeManager({ mgr, socket }) })
  const lanSink = await openSocket('127.0.0.1')
  const ref1Sink = await openSocket('127.0.0.1')
  const ref2Sink = await openSocket('127.0.0.1')
  closeUdpOnAfter(t, lanSink)
  closeUdpOnAfter(t, ref1Sink)
  closeUdpOnAfter(t, ref2Sink)
  const lanHellos = collectJsonPackets(lanSink)
  const ref1Hellos = collectJsonPackets(ref1Sink)
  const ref2Hellos = collectJsonPackets(ref2Sink)
  const lanEp = endpointOf(lanSink)
  const ref1Ep = endpointOf(ref1Sink)
  const ref2Ep = endpointOf(ref2Sink)

  // Round 0 fires immediately at t=0; advance 600ms -> rounds 0..6 (7 rounds), 400ms remaining.
  mgr.beginPunch({
    peerNodeId: B.nodeId,
    peerPublicKeyHex: B.publicKeyHex,
    lanEndpoints: [lanEp],
    reflexiveEndpoint: null,
  })
  clock.advance(600)
  await waitPacketCount(lanHellos, 7, '7 initial LAN HELLO rounds before reflexive arrival')
  const initialNonce = lanHellos[0].nonce
  const initialEph = lanHellos[0].ephPubHex

  // First reflexive endpoint with explicit resetWindow:true resets window and rounds without rotating key/nonce.
  mgr.beginPunch({
    peerNodeId: B.nodeId,
    peerPublicKeyHex: B.publicKeyHex,
    lanEndpoints: [lanEp],
    reflexiveEndpoint: ref1Ep,
    resetWindow: true,
  })
  await waitPacketCount(ref1Hellos, 1, 'immediate round-0 HELLO to first reflexive endpoint')
  await waitPacketCount(lanHellos, 8, 'active LAN candidate continues receiving HELLOs')
  assert.equal(ref1Hellos[0].nonce, initialNonce, 'reset preserves active handshake nonce')
  assert.equal(ref1Hellos[0].ephPubHex, initialEph, 'reset preserves active ephemeral X25519 key')

  // Advancing to t=1100 (past the original 1000ms deadline) must NOT trigger fallback.
  clock.advance(500)
  assert.equal(fallbacks, 0, 'original 1000ms window was replaced by fresh 1000ms window')
  await waitPacketCount(lanHellos, 13, 'active rounds through t=1100ms reach LAN candidate')
  await waitPacketCount(ref1Hellos, 6, 'active rounds through t=1100ms reach first reflexive endpoint')

  // A second, different reflexive endpoint with resetWindow:true must NOT extend the window again.
  const lanBeforeSecond = lanHellos.length
  mgr.beginPunch({
    peerNodeId: B.nodeId,
    peerPublicKeyHex: B.publicKeyHex,
    lanEndpoints: [lanEp],
    reflexiveEndpoint: ref2Ep,
    resetWindow: true,
  })
  await waitPacketCount(ref2Hellos, 1, 'second reflexive candidate receives only the added-candidate HELLO')
  assert.equal(lanHellos.length, lanBeforeSecond, 'second reset attempt must not restart rounds for existing candidates')
  assert.equal(ref2Hellos[0].nonce, initialNonce, 'second reflexive arrival keeps the original nonce')
  assert.equal(ref2Hellos[0].ephPubHex, initialEph, 'second reflexive arrival keeps the original ephemeral key')

  clock.advance(499)
  assert.equal(fallbacks, 0, 'fallback has not fired before the single reset window ends (t=1599ms)')
  clock.advance(1)
  assert.equal(fallbacks, 1, 'fallback fires at exactly t=1600ms (1000ms after first reflexive arrival)')
})

test('beginPunch honors resetWindow strictly: omitted and false only append candidates, true also resets when the reflexive endpoint is already a LAN candidate', async (t) => {
  const scenarios = [
    { label: 'omitted + new reflexive candidate', existingLan: false, includeReset: false, expectImmediateRefHello: true, expectFallbackAt: 1000 },
    { label: 'false + new reflexive candidate', existingLan: false, includeReset: true, reset: false, expectImmediateRefHello: true, expectFallbackAt: 1000 },
    { label: 'true + reflexive already a LAN candidate', existingLan: true, includeReset: true, reset: true, expectImmediateRefHello: false, expectFallbackAt: 1600 },
    { label: 'omitted + reflexive already a LAN candidate', existingLan: true, includeReset: false, expectImmediateRefHello: false, expectFallbackAt: 1000 },
    { label: 'false + reflexive already a LAN candidate', existingLan: true, includeReset: true, reset: false, expectImmediateRefHello: false, expectFallbackAt: 1000 },
  ]
  for (const scenario of scenarios) {
    const A = generatePeerIdentity()
    const B = generatePeerIdentity()
    const clock = manualClock()
    let fallbacks = 0
    const { mgr, socket } = await makeManager(A, clock, {
      punchIntervalMs: 100,
      punchRounds: 10,
      punchWindowMs: 1000,
      onPunchFallback: () => { fallbacks += 1 },
    })
    t.after(async () => { await closeManager({ mgr, socket }) })
    const lanSink = await openSocket('127.0.0.1')
    const refSink = await openSocket('127.0.0.1')
    closeUdpOnAfter(t, lanSink)
    closeUdpOnAfter(t, refSink)
    const lanHellos = collectJsonPackets(lanSink)
    const refHellos = collectJsonPackets(refSink)
    const lanEp = endpointOf(lanSink)
    const refEp = endpointOf(refSink)
    const initialEndpoints = scenario.existingLan ? [lanEp, refEp] : [lanEp]

    mgr.beginPunch({
      peerNodeId: B.nodeId,
      peerPublicKeyHex: B.publicKeyHex,
      lanEndpoints: initialEndpoints,
      reflexiveEndpoint: null,
    })
    clock.advance(600)
    await waitPacketCount(lanHellos, 7, `${scenario.label}: 7 initial LAN HELLOs`)
    if (scenario.existingLan) await waitPacketCount(refHellos, 7, `${scenario.label}: 7 initial LAN rounds target the reflexive candidate too`)
    const initial = lanHellos[0]

    mgr.beginPunch({
      peerNodeId: B.nodeId,
      peerPublicKeyHex: B.publicKeyHex,
      lanEndpoints: initialEndpoints,
      reflexiveEndpoint: refEp,
      ...(scenario.includeReset ? { resetWindow: scenario.reset } : {}),
    })
    if (scenario.expectImmediateRefHello) {
      await waitPacketCount(refHellos, 1, `${scenario.label}: added candidate receives immediate HELLO`)
      assert.equal(lanHellos.length, 7, `${scenario.label}: window was not reset, so existing candidates get no extra round`)
      assert.equal(refHellos[0].nonce, initial.nonce, `${scenario.label}: nonce preserved`)
      assert.equal(refHellos[0].ephPubHex, initial.ephPubHex, `${scenario.label}: ephemeral key preserved`)
    } else if (scenario.expectFallbackAt === 1600) {
      await waitPacketCount(lanHellos, 8, `${scenario.label}: explicit reset restarts round 0 for LAN candidates`)
      await waitPacketCount(refHellos, 8, `${scenario.label}: explicit reset restarts round 0 for the LAN-listed reflexive endpoint`)
      assert.equal(refHellos[7].nonce, initial.nonce, `${scenario.label}: nonce preserved across reset`)
      assert.equal(refHellos[7].ephPubHex, initial.ephPubHex, `${scenario.label}: ephemeral key preserved across reset`)
    } else {
      assert.equal(lanHellos.length, 7, `${scenario.label}: no extra HELLO sent when the reflexive endpoint adds no candidate`)
      assert.equal(refHellos.length, 7, `${scenario.label}: existing LAN candidates receive no extra HELLO`)
    }

    const untilFallback = scenario.expectFallbackAt - 600
    clock.advance(untilFallback - 1)
    assert.equal(fallbacks, 0, `${scenario.label}: no fallback before expected deadline`)
    clock.advance(1)
    assert.equal(fallbacks, 1, `${scenario.label}: fallback fires at t=${scenario.expectFallbackAt}ms`)
  }
})

test('WAN window reset proof: post-deadline WAN HELLO completes without fallback only when resetWindow re-arms the window', async (t) => {
  const LAN_A = 55555
  const LAN_B = 55556
  const WAN_A = 55655
  const WAN_B = 55656
  const runScenario = (resetWindow) => {
    const clock = manualClock()
    const A = generatePeerIdentity()
    const B = generatePeerIdentity()
    const makeBufferedSocket = (localWanPort) => {
      const sock = new EventEmitter()
      sock.sent = []
      sock.address = () => ({ address: '127.0.0.1', port: localWanPort })
      sock.close = () => {}
      sock.send = (bytes, destPort) => {
        sock.sent.push({ bytes: Buffer.from(bytes), port: destPort })
      }
      return sock
    }
    const sockA = makeBufferedSocket(WAN_A)
    const sockB = makeBufferedSocket(WAN_B)
    const readyA = []
    const readyB = []
    let fallbackA = 0
    let fallbackB = 0
    const mgrA = new PeerPunchManager({
      networkId: NET_ID,
      identity: A,
      socket: sockA,
      clock,
      punchIntervalMs: 100,
      punchRounds: 10,
      punchWindowMs: 1000,
      onDirectReady: () => { readyA.push(1) },
      onPunchFallback: () => { fallbackA += 1 },
    })
    const mgrB = new PeerPunchManager({
      networkId: NET_ID,
      identity: B,
      socket: sockB,
      clock,
      punchIntervalMs: 100,
      punchRounds: 10,
      punchWindowMs: 1000,
      onDirectReady: () => { readyB.push(1) },
      onPunchFallback: () => { fallbackB += 1 },
    })
    t.after(() => {
      mgrA.close()
      mgrB.close()
    })
    const deliverWanOnly = () => {
      let delivered = 0
      let dropped = 0
      for (let guard = 0; guard < 500 && (sockA.sent.length > 0 || sockB.sent.length > 0); guard += 1) {
        for (const packet of sockA.sent.splice(0)) {
          if (packet.port === WAN_B) {
            delivered += 1
            mgrB.handlePacket(packet.bytes, { address: '127.0.0.1', port: WAN_A })
          } else {
            dropped += 1
          }
        }
        for (const packet of sockB.sent.splice(0)) {
          if (packet.port === WAN_A) {
            delivered += 1
            mgrA.handlePacket(packet.bytes, { address: '127.0.0.1', port: WAN_B })
          } else {
            dropped += 1
          }
        }
      }
      return { delivered, dropped }
    }

    // Original LAN candidates are unreachable: every LAN packet is dropped.
    mgrA.beginPunch({
      peerNodeId: B.nodeId,
      peerPublicKeyHex: B.publicKeyHex,
      lanEndpoints: [`127.0.0.1:${LAN_B}`],
      reflexiveEndpoint: null,
    })
    mgrB.beginPunch({
      peerNodeId: A.nodeId,
      peerPublicKeyHex: A.publicKeyHex,
      lanEndpoints: [`127.0.0.1:${LAN_A}`],
      reflexiveEndpoint: null,
    })
    clock.advance(990)
    assert.equal(fallbackA, 0, 'not expired before the original 1000ms deadline')
    assert.equal(fallbackB, 0, 'not expired before the original 1000ms deadline')
    assert.ok(sockA.sent.length > 0 && sockB.sent.length > 0, 'initial LAN candidates emitted HELLOs that the network drops')
    sockA.sent.length = 0
    sockB.sent.length = 0

    // Independent WAN reflexive candidates arrive at 990ms; their HELLOs stay queued until after 1000ms.
    mgrA.beginPunch({
      peerNodeId: B.nodeId,
      peerPublicKeyHex: B.publicKeyHex,
      lanEndpoints: [`127.0.0.1:${LAN_B}`],
      reflexiveEndpoint: `127.0.0.1:${WAN_B}`,
      resetWindow,
    })
    mgrB.beginPunch({
      peerNodeId: A.nodeId,
      peerPublicKeyHex: A.publicKeyHex,
      lanEndpoints: [`127.0.0.1:${LAN_A}`],
      reflexiveEndpoint: `127.0.0.1:${WAN_A}`,
      resetWindow,
    })
    const queuedA = sockA.sent.filter((packet) => packet.port === WAN_B)
    const queuedB = sockB.sent.filter((packet) => packet.port === WAN_A)
    assert.ok(queuedA.length > 0, 'A emitted a real WAN reflexive HELLO before the original deadline')
    assert.ok(queuedB.length > 0, 'B emitted a real WAN reflexive HELLO before the original deadline')
    assert.equal(readyA.length, 0)
    assert.equal(readyB.length, 0)

    clock.advance(20)
    assert.equal(clock.now(), 1010)
    if (resetWindow) {
      assert.equal(fallbackA, 0, 'reset window survives the original deadline')
      assert.equal(fallbackB, 0, 'reset window survives the original deadline')
      assert.equal(mgrA.peerState(B.nodeId)?.state, 'punching')
      assert.equal(mgrB.peerState(A.nodeId)?.state, 'punching')
    } else {
      assert.equal(fallbackA, 1, 'without reset the original window expires at t=1000ms')
      assert.equal(fallbackB, 1, 'without reset the original window expires at t=1000ms')
      assert.equal(mgrA.peerState(B.nodeId)?.state, 'idle')
      assert.equal(mgrB.peerState(A.nodeId)?.state, 'idle')
      assert.equal(readyA.length, 0, 'no handshake completed before the post-deadline WAN HELLOs arrive')
      assert.equal(readyB.length, 0, 'no handshake completed before the post-deadline WAN HELLOs arrive')
    }

    const delivery = deliverWanOnly()
    assert.ok(delivery.delivered > 0, 'post-deadline WAN HELLOs were actually delivered')
    if (resetWindow) {
      assert.equal(readyA.length, 1, 'A reaches direct after the original deadline when the window reset')
      assert.equal(readyB.length, 1, 'B reaches direct after the original deadline when the window reset')
      assert.ok(mgrA.sessionCiphers(B.nodeId), 'A derived ciphers')
      assert.ok(mgrB.sessionCiphers(A.nodeId), 'B derived ciphers')
      assert.equal(fallbackA, 0)
      assert.equal(fallbackB, 0)
    } else {
      assert.equal(fallbackA, 1, 'late WAN delivery does not undo the already-fired fallback')
      assert.equal(fallbackB, 1, 'late WAN delivery does not undo the already-fired fallback')
    }
  }

  runScenario(false)
  runScenario(true)
})

test('delayed-coordinate hold survives the original deadline for one reset; an overdue unheld window refuses hold and reset', async (t) => {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const clock = manualClock()
  let fallbacks = 0
  const { mgr, socket } = await makeManager(A, clock, {
    punchIntervalMs: 100,
    punchRounds: 10,
    punchWindowMs: 1000,
    onPunchFallback: () => { fallbacks += 1 },
  })
  t.after(async () => { await closeManager({ mgr, socket }) })
  const lanSink = await openSocket('127.0.0.1')
  const refSink = await openSocket('127.0.0.1')
  closeUdpOnAfter(t, lanSink)
  closeUdpOnAfter(t, refSink)
  const lanHellos = collectJsonPackets(lanSink)
  const refHellos = collectJsonPackets(refSink)
  const lanEp = endpointOf(lanSink)
  const refEp = endpointOf(refSink)

  mgr.beginPunch({
    peerNodeId: B.nodeId,
    peerPublicKeyHex: B.publicKeyHex,
    lanEndpoints: [lanEp],
    reflexiveEndpoint: null,
  })
  await waitPacketCount(lanHellos, 1, 'initial LAN HELLO')
  const initial = lanHellos[0]
  clock.advance(990)
  assert.equal(mgr.holdPunchWindowForDelayedCoordinate(B.nodeId, B.publicKeyHex, refEp, 20, true), true)
  clock.setNow(1001)
  assert.equal(fallbacks, 0, 'hold acquired before the deadline is still live after it')
  mgr.beginPunch({
    peerNodeId: B.nodeId,
    peerPublicKeyHex: B.publicKeyHex,
    lanEndpoints: [lanEp],
    reflexiveEndpoint: refEp,
    resetWindow: true,
  })
  await waitPacketCount(refHellos, 1, 'held window executes its single reset')
  assert.equal(refHellos[0].nonce, initial.nonce, 'held reset preserves the session nonce')
  assert.equal(refHellos[0].ephPubHex, initial.ephPubHex, 'held reset preserves the ephemeral key')
  assert.equal(fallbacks, 0)
  assert.equal(mgr.holdPunchWindowForDelayedCoordinate(B.nodeId, B.publicKeyHex, refEp, 20, true), false, 'one reset budget refuses a second hold')
  clock.advance(999)
  assert.equal(fallbacks, 0, 'no fallback before the renewed window ends')
  clock.advance(1)
  assert.equal(fallbacks, 1, 'renewed window falls back at its own deadline')
  assert.equal(mgr.peerState(B.nodeId)?.state, 'idle')

  for (const attempt of ['hold', 'reset']) {
    const A2 = generatePeerIdentity()
    const B2 = generatePeerIdentity()
    const clock2 = manualClock()
    let fallbacks2 = 0
    const { mgr: mgr2, socket: socket2 } = await makeManager(A2, clock2, {
      punchIntervalMs: 100,
      punchRounds: 10,
      punchWindowMs: 1000,
      onPunchFallback: () => { fallbacks2 += 1 },
    })
    t.after(async () => { await closeManager({ mgr: mgr2, socket: socket2 }) })
    const lanSink2 = await openSocket('127.0.0.1')
    const refSink2 = await openSocket('127.0.0.1')
    closeUdpOnAfter(t, lanSink2)
    closeUdpOnAfter(t, refSink2)
    const lanHellos2 = collectJsonPackets(lanSink2)
    const refHellos2 = collectJsonPackets(refSink2)
    const lanEp2 = endpointOf(lanSink2)
    const refEp2 = endpointOf(refSink2)
    mgr2.beginPunch({
      peerNodeId: B2.nodeId,
      peerPublicKeyHex: B2.publicKeyHex,
      lanEndpoints: [lanEp2],
      reflexiveEndpoint: null,
    })
    await waitPacketCount(lanHellos2, 1, `${attempt}: initial LAN HELLO`)
    clock2.setNow(1001)
    if (attempt === 'hold') {
      assert.equal(mgr2.holdPunchWindowForDelayedCoordinate(B2.nodeId, B2.publicKeyHex, refEp2, 20, true), false)
    } else {
      mgr2.beginPunch({
        peerNodeId: B2.nodeId,
        peerPublicKeyHex: B2.publicKeyHex,
        lanEndpoints: [lanEp2],
        reflexiveEndpoint: refEp2,
        resetWindow: true,
      })
    }
    assert.equal(fallbacks2, 1, `${attempt}: overdue unheld window triggers fallback`)
    assert.equal(mgr2.peerState(B2.nodeId)?.state, 'idle', `${attempt}: overdue session leaves punching`)
    assert.equal(lanHellos2.length, 1, `${attempt}: expired window sends no HELLO`)
    assert.equal(refHellos2.length, 0, `${attempt}: expired window sends no reflexive HELLO`)
    clock2.advance(25)
    assert.equal(fallbacks2, 1, `${attempt}: fallback fires once`)
    assert.equal(mgr2.peerState(B2.nodeId)?.state, 'idle')
  }
})

test('delayed-coordinate hold absorbs timer jitter and preserves candidates on extreme lag expiry for silent reprobe', async (t) => {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const clock = manualClock()
  let fallbacks = 0
  const { mgr, socket } = await makeManager(A, clock, {
    punchIntervalMs: 100,
    punchRounds: 10,
    punchWindowMs: 1000,
    onPunchFallback: () => { fallbacks += 1 },
  })
  t.after(async () => { await closeManager({ mgr, socket }) })
  const lanSink = await openSocket('127.0.0.1')
  const refSink = await openSocket('127.0.0.1')
  closeUdpOnAfter(t, lanSink)
  closeUdpOnAfter(t, refSink)
  const lanHellos = collectJsonPackets(lanSink)
  const refHellos = collectJsonPackets(refSink)
  const lanEp = endpointOf(lanSink)
  const refEp = endpointOf(refSink)

  mgr.beginPunch({
    peerNodeId: B.nodeId,
    peerPublicKeyHex: B.publicKeyHex,
    lanEndpoints: [lanEp],
    reflexiveEndpoint: null,
  })
  await waitPacketCount(lanHellos, 1, 'initial LAN HELLO')
  const initial = lanHellos[0]

  clock.advance(990)
  assert.equal(mgr.holdPunchWindowForDelayedCoordinate(B.nodeId, B.publicKeyHex, refEp, 20, true), true)
  // Simulate 20ms timer jitter (callback due at 1010 fires at 1030, still within hold grace).
  clock.setNow(1030)
  mgr.beginPunch({
    peerNodeId: B.nodeId,
    peerPublicKeyHex: B.publicKeyHex,
    lanEndpoints: [lanEp],
    reflexiveEndpoint: refEp,
    resetWindow: true,
  })
  await waitPacketCount(refHellos, 1, 'jittered callback still reuses held session and resets window')
  assert.equal(refHellos[0].nonce, initial.nonce, 'jittered reset preserves the session nonce')
  assert.equal(refHellos[0].ephPubHex, initial.ephPubHex, 'jittered reset preserves the ephemeral key')
  assert.equal(fallbacks, 0, 'no fallback when callback lands within jitter grace')
  clock.advance(999)
  assert.equal(fallbacks, 0, 'renewed window stays live for full 1000ms after jittered reset')
  clock.advance(1)
  assert.equal(fallbacks, 1, 'renewed window falls back at its own deadline')
  assert.equal(mgr.peerState(B.nodeId)?.state, 'idle')

  // Extreme lag past holdUntil triggers fallback with no immediate HELLO,
  // but preserves new candidates and reflexiveEndpoint for silent reprobe.
  const A2 = generatePeerIdentity()
  const B2 = generatePeerIdentity()
  const clock2 = manualClock()
  let fallbacks2 = 0
  const { mgr: mgr2, socket: socket2 } = await makeManager(A2, clock2, {
    punchIntervalMs: 100,
    punchRounds: 10,
    punchWindowMs: 1000,
    reprobeInitialDelaysMs: [5000, 15000],
    onPunchFallback: () => { fallbacks2 += 1 },
  })
  t.after(async () => { await closeManager({ mgr: mgr2, socket: socket2 }) })
  const lanSink2 = await openSocket('127.0.0.1')
  const extraLanSink2 = await openSocket('127.0.0.1')
  const refSink2 = await openSocket('127.0.0.1')
  closeUdpOnAfter(t, lanSink2)
  closeUdpOnAfter(t, extraLanSink2)
  closeUdpOnAfter(t, refSink2)
  const lanHellos2 = collectJsonPackets(lanSink2)
  const extraLanHellos2 = collectJsonPackets(extraLanSink2)
  const refHellos2 = collectJsonPackets(refSink2)
  const lanEp2 = endpointOf(lanSink2)
  const extraLanEp2 = endpointOf(extraLanSink2)
  const refEp2 = endpointOf(refSink2)

  mgr2.beginPunch({
    peerNodeId: B2.nodeId,
    peerPublicKeyHex: B2.publicKeyHex,
    lanEndpoints: [lanEp2],
    reflexiveEndpoint: null,
  })
  await waitPacketCount(lanHellos2, 1, 'extreme lag: initial LAN HELLO')
  const initial2 = lanHellos2[0]
  clock2.advance(990)
  assert.equal(mgr2.holdPunchWindowForDelayedCoordinate(B2.nodeId, B2.publicKeyHex, refEp2, 20, true), true)
  const holdUntil = 1010 + DELAYED_COORDINATE_HOLD_GRACE_MS
  clock2.setNow(holdUntil + 10)
  const beforeLanCount = lanHellos2.length
  mgr2.beginPunch({
    peerNodeId: B2.nodeId,
    peerPublicKeyHex: B2.publicKeyHex,
    lanEndpoints: [lanEp2, extraLanEp2],
    reflexiveEndpoint: refEp2,
    resetWindow: true,
  })
  assert.equal(fallbacks2, 1, 'extreme lag past hold triggers fallback once')
  assert.equal(mgr2.peerState(B2.nodeId)?.state, 'idle', 'expired session enters idle')
  assert.equal(lanHellos2.length, beforeLanCount, 'expired branch sends no immediate LAN HELLO')
  assert.equal(extraLanHellos2.length, 0, 'expired branch sends no immediate extra LAN HELLO')
  assert.equal(refHellos2.length, 0, 'expired branch sends no immediate reflexive HELLO')

  clock2.advance(5000)
  await waitPacketCount(refHellos2, 1, 'silent reprobe probes preserved reflexive endpoint')
  await waitPacketCount(extraLanHellos2, 1, 'silent reprobe probes preserved extra LAN candidate')
  assert.notEqual(refHellos2[0].nonce, initial2.nonce, 'silent reprobe starts a fresh nonce')
  assert.notEqual(refHellos2[0].ephPubHex, initial2.ephPubHex, 'silent reprobe starts a fresh ephemeral key')
  assert.equal(fallbacks2, 1, 'fallback count remains unchanged when reprobe starts')
})

test('probeStunNatType detaches listeners synchronously on same-tick abort and cleans up pending bind on abort', async () => {
  const { EventEmitter } = require('node:events')
  const identity = generatePeerIdentity()

  // Part 1: 25 synchronous start+abort cycles in the same event-loop turn never accumulate listeners.
  const boundSock = new EventEmitter()
  boundSock.address = () => ({ address: '127.0.0.1', port: 54321, family: 'IPv4' })
  boundSock.send = () => {}
  const settled = []
  for (let i = 0; i < 25; i += 1) {
    const ac = new AbortController()
    settled.push(probeStunNatType({
      socket: boundSock,
      primaryHost: '127.0.0.1',
      primaryPort: 3478,
      networkId: NET_ID,
      identity,
      timeoutMs: 10_000,
      signal: ac.signal,
    }))
    assert.equal(boundSock.listenerCount('message'), 1, `cycle ${i}: exactly one message listener active`)
    ac.abort()
    assert.equal(boundSock.listenerCount('message'), 0, `cycle ${i}: message listener detached synchronously on abort`)
    assert.equal(boundSock.listenerCount('close'), 0, `cycle ${i}: close listener detached synchronously on abort`)
    assert.equal(boundSock.listenerCount('error'), 0, `cycle ${i}: error listener detached synchronously on abort`)
  }
  const results = await Promise.all(settled)
  for (const r of results) assert.deepEqual(r, { reflexiveEndpoint: null, natType: 'unknown' })

  // Part 2: aborting while bind() is pending resolves unknown and removes bind listeners cleanly.
  const unboundSock = new EventEmitter()
  unboundSock.address = () => { throw new Error('not bound') }
  unboundSock.bind = () => {}
  unboundSock.send = () => {}
  const ac2 = new AbortController()
  const p = probeStunNatType({
    socket: unboundSock,
    primaryHost: '127.0.0.1',
    primaryPort: 3478,
    networkId: NET_ID,
    identity,
    timeoutMs: 10_000,
    signal: ac2.signal,
  })
  assert.equal(unboundSock.listenerCount('error'), 1)
  assert.equal(unboundSock.listenerCount('listening'), 1)
  ac2.abort()
  assert.equal(unboundSock.listenerCount('error'), 0, 'bind error listener detached synchronously on abort')
  assert.equal(unboundSock.listenerCount('listening'), 0, 'bind listening listener detached synchronously on abort')
  assert.deepEqual(await p, { reflexiveEndpoint: null, natType: 'unknown' })
})

test('probeDirectPeer sends an encrypted PING without counting an outstanding keepalive PING as missed', async (t) => {
  const A = generatePeerIdentity()
  const B = generatePeerIdentity()
  const clock = manualClock()
  const aReady = defer()
  const bReady = defer()
  let unanswered = 0
  const { mgr: mgrA, socket: sockA } = await makeManager(A, clock, {
    keepAliveMs: 5_000,
    pingRetryDelayMs: 1_500,
    onDirectReady: (id) => { if (id === B.nodeId) aReady.resolve() },
    onPingUnanswered: () => { unanswered += 1 },
  })
  const { mgr: mgrB, socket: sockB } = await makeManager(B, clock, {
    keepAliveMs: 5_000,
    onDirectReady: (id) => { if (id === A.nodeId) bReady.resolve() },
  })
  t.after(async () => {
    await closeManager({ mgr: mgrA, socket: sockA })
    await closeManager({ mgr: mgrB, socket: sockB })
  })

  mgrB.beginPunch({ peerNodeId: A.nodeId, peerPublicKeyHex: A.publicKeyHex, lanEndpoints: [] })
  mgrA.beginPunch({
    peerNodeId: B.nodeId,
    peerPublicKeyHex: B.publicKeyHex,
    lanEndpoints: [endpointOf(sockB)],
    reflexiveEndpoint: null,
  })
  await withTimeout(Promise.all([aReady.promise, bReady.promise]), 1000, 'pair direct ready')

  // Drop inbound packets to A temporarily while keepalive PING is in flight.
  const origSend = sockA.send.bind(sockA)
  let sentPingFrames = 0
  sockA.send = (buf, ...rest) => {
    const hdr = decodeFrameHeader(buf)
    if (hdr?.frameType === PeerFrameType.PING) sentPingFrames += 1
    return origSend(buf, ...rest)
  }
  // Suppress B's PONG replies so A's keepalive PING stays pending.
  const origBSend = sockB.send.bind(sockB)
  sockB.send = () => {}

  // Advance to first periodic keepalive PING (t=5000).
  clock.advance(5_000)
  const pingsAtTick = sentPingFrames
  assert.ok(pingsAtTick >= 1, 'periodic keepalive PING sent')
  assert.equal(unanswered, 0)

  // 500ms into the 1500ms retry window, trigger probeDirectPeer (interface change).
  clock.advance(500)
  assert.equal(mgrA.probeDirectPeer(B.nodeId), true)
  assert.equal(sentPingFrames, pingsAtTick + 1, 'probeDirectPeer sent an immediate encrypted PING')
  assert.equal(unanswered, 0, 'probeDirectPeer must not count the in-flight keepalive PING as missed')
  sockB.send = origBSend
})

const { SimulatedNat } = require('./helpers/simulated-nat.cjs')

test('SimulatedNat: STUN classification distinguishes cone vs symmetric NAT', async () => {
  const primary = await startFakeStun()
  const alt = await startFakeStun()
  primary.behavior = (_packet, rinfo) => ({ ip: '198.51.100.10', port: rinfo.port })
  alt.behavior = (_packet, rinfo) => ({ ip: '198.51.100.10', port: rinfo.port })

  const nats = []
  const sockets = []
  try {
    for (const natKind of ['full-cone', 'address-restricted-cone', 'port-restricted-cone']) {
      const nat = new SimulatedNat({ type: natKind })
      nats.push(nat)
      const sock = await nat.createClientSocket(`client-${natKind}`)
      sockets.push(sock)
      const res = await probeStunNatType({
        primaryHost: '127.0.0.1',
        primaryPort: primary.port,
        altPort: alt.port,
        networkId: NET_ID,
        identity: PROBE_IDENTITY,
        timeoutMs: 500,
        socket: sock,
        interfaces: () => ({}),
      })
      assert.equal(res.natType, 'cone', `${natKind} should classify as cone`)
      assert.match(res.reflexiveEndpoint ?? '', /^198\.51\.100\.10:\d+$/)
      assert.equal(nat.externalEndpoints().length, 1, `${natKind} keeps a single external mapping`)
    }

    const symNat = new SimulatedNat({ type: 'symmetric' })
    nats.push(symNat)
    const symSock = await symNat.createClientSocket('client-symmetric')
    sockets.push(symSock)
    const symRes = await probeStunNatType({
      primaryHost: '127.0.0.1',
      primaryPort: primary.port,
      altPort: alt.port,
      networkId: NET_ID,
      identity: PROBE_IDENTITY,
      timeoutMs: 500,
      socket: symSock,
      interfaces: () => ({}),
    })
    assert.equal(symRes.natType, 'symmetric', 'symmetric NAT allocates distinct ports per destination')
    assert.equal(symNat.externalEndpoints().length, 2, 'symmetric NAT created 2 mappings for 2 STUN servers')
  } finally {
    for (const s of sockets) { try { s.close() } catch {} }
    for (const n of nats) { await n.close() }
    await primary.close()
    await alt.close()
  }
})

test('SimulatedNat: simultaneous UDP hole punch succeeds across Full Cone, Address-Restricted Cone, and Port-Restricted Cone', async () => {
  const stun = await startFakeStun()
  const pairs = [
    ['full-cone', 'full-cone'],
    ['address-restricted-cone', 'address-restricted-cone'],
    ['port-restricted-cone', 'port-restricted-cone'],
  ]
  try {
    for (const [typeA, typeB] of pairs) {
      const natA = new SimulatedNat({ type: typeA })
      const natB = new SimulatedNat({ type: typeB })
      const sockA = await natA.createClientSocket('node-a')
      const sockB = await natB.createClientSocket('node-b')
      const idA = generatePeerIdentity()
      const idB = generatePeerIdentity()
      const clockA = manualClock()
      const clockB = manualClock()
      let mgrA
      let mgrB
      try {
        const probeA = await probeStunNatType({
          primaryHost: '127.0.0.1',
          primaryPort: stun.port,
          networkId: NET_ID,
          identity: idA,
          timeoutMs: 500,
          socket: sockA,
        })
        const probeB = await probeStunNatType({
          primaryHost: '127.0.0.1',
          primaryPort: stun.port,
          networkId: NET_ID,
          identity: idB,
          timeoutMs: 500,
          socket: sockB,
        })
        assert.ok(probeA.reflexiveEndpoint, `${typeA} discovered reflexive endpoint`)
        assert.ok(probeB.reflexiveEndpoint, `${typeB} discovered reflexive endpoint`)

        const readyA = defer()
        const readyB = defer()
        const inboundAllowedABefore = natA.stats.inboundAllowed
        const inboundAllowedBBefore = natB.stats.inboundAllowed
        mgrA = new PeerPunchManager({
          networkId: NET_ID,
          identity: idA,
          socket: sockA,
          clock: clockA,
          interfaces: () => ({}),
          onDirectReady: (nodeId, info) => readyA.resolve({ nodeId, ...info }),
        })
        mgrB = new PeerPunchManager({
          networkId: NET_ID,
          identity: idB,
          socket: sockB,
          clock: clockB,
          interfaces: () => ({}),
          onDirectReady: (nodeId, info) => readyB.resolve({ nodeId, ...info }),
        })

        await mgrA.ready()
        await mgrB.ready()
        mgrA.beginPunch({
          peerNodeId: idB.nodeId,
          peerPublicKeyHex: idB.publicKeyHex,
          lanEndpoints: [],
          reflexiveEndpoint: probeB.reflexiveEndpoint,
        })
        mgrB.beginPunch({
          peerNodeId: idA.nodeId,
          peerPublicKeyHex: idA.publicKeyHex,
          lanEndpoints: [],
          reflexiveEndpoint: probeA.reflexiveEndpoint,
        })

        // Pump 100ms burst ticks until both sides complete the handshake.
        let done = false
        const both = Promise.all([readyA.promise, readyB.promise]).then((res) => { done = true; return res })
        for (let i = 0; i < 8 && !done; i++) {
          await sleep(20)
          clockA.advance(100)
          clockB.advance(100)
        }
        const [infoA, infoB] = await withTimeout(both, 1500, `${typeA}<->${typeB} punch`)
        assert.equal(infoA.nodeId, idB.nodeId)
        assert.equal(infoB.nodeId, idA.nodeId)
        // SimulatedNat external endpoints are loopback, which classifyPunchEndpoint maps to 'lan'.
        assert.equal(infoA.mode, 'lan', `${typeA}<->${typeB} punch must use the loopback-classified lan path`)
        assert.equal(infoB.mode, 'lan', `${typeB}<->${typeA} punch must use the loopback-classified lan path`)
        assert.ok(natA.stats.inboundAllowed > inboundAllowedABefore, `${typeA} forwarded inbound peer traffic`)
        assert.ok(natB.stats.inboundAllowed > inboundAllowedBBefore, `${typeB} forwarded inbound peer traffic`)
      } finally {
        mgrA?.close()
        mgrB?.close()
        try { sockA.close() } catch {}
        try { sockB.close() } catch {}
        await natA.close()
        await natB.close()
      }
    }
  } finally {
    await stun.close()
  }
})

test('SimulatedNat: fallback reasons distinguish zero-candidates, hello-timeout (Symmetric vs Port-Restricted), and ack-timeout', async () => {
  const stun = await startFakeStun()
  const natSym = new SimulatedNat({ type: 'symmetric' })
  const natCone = new SimulatedNat({ type: 'port-restricted-cone' })
  const sockSym = await natSym.createClientSocket('sym-node')
  const sockCone = await natCone.createClientSocket('cone-node')
  const idSym = generatePeerIdentity()
  const idCone = generatePeerIdentity()
  const clockSym = manualClock()
  const clockCone = manualClock()
  let mgrSym
  let mgrCone
  try {
    const probeSym = await probeStunNatType({
      primaryHost: '127.0.0.1',
      primaryPort: stun.port,
      networkId: NET_ID,
      identity: idSym,
      timeoutMs: 500,
      socket: sockSym,
    })
    const probeCone = await probeStunNatType({
      primaryHost: '127.0.0.1',
      primaryPort: stun.port,
      networkId: NET_ID,
      identity: idCone,
      timeoutMs: 500,
      socket: sockCone,
    })

    const fallbacksSym = []
    const fallbacksCone = []
    mgrSym = new PeerPunchManager({
      networkId: NET_ID,
      identity: idSym,
      socket: sockSym,
      clock: clockSym,
      interfaces: () => ({}),
      onPunchFallback: (peerNodeId, reason) => fallbacksSym.push({ peerNodeId, reason }),
    })
    mgrCone = new PeerPunchManager({
      networkId: NET_ID,
      identity: idCone,
      socket: sockCone,
      clock: clockCone,
      interfaces: () => ({}),
      onPunchFallback: (peerNodeId, reason) => fallbacksCone.push({ peerNodeId, reason }),
    })

    await mgrSym.ready()
    await mgrCone.ready()

    // 1. Zero candidates -> zero-candidates fallback when punch window expires
    const dummy = generatePeerIdentity()
    mgrSym.beginPunch({ peerNodeId: dummy.nodeId, peerPublicKeyHex: dummy.publicKeyHex, lanEndpoints: [] })
    clockSym.advance(1100)
    assert.deepEqual(fallbacksSym.splice(0), [{ peerNodeId: dummy.nodeId, reason: 'zero-candidates' }])

    // 2. Symmetric vs Port-Restricted Cone -> packets dropped by NAT -> hello-timeout
    mgrSym.beginPunch({
      peerNodeId: idCone.nodeId,
      peerPublicKeyHex: idCone.publicKeyHex,
      lanEndpoints: [],
      reflexiveEndpoint: probeCone.reflexiveEndpoint,
    })
    mgrCone.beginPunch({
      peerNodeId: idSym.nodeId,
      peerPublicKeyHex: idSym.publicKeyHex,
      lanEndpoints: [],
      reflexiveEndpoint: probeSym.reflexiveEndpoint,
    })
    const droppedBefore = natCone.stats.inboundDropped
    const deadline = Date.now() + 5000
    for (;;) {
      const bothReported = fallbacksSym.some((f) => f.peerNodeId === idCone.nodeId && f.reason === 'hello-timeout')
        && fallbacksCone.some((f) => f.peerNodeId === idSym.nodeId && f.reason === 'hello-timeout')
      if (bothReported && natCone.stats.inboundDropped > droppedBefore) break
      assert.ok(Date.now() < deadline, 'symmetric punch traffic observed and both windows expired')
      clockSym.advance(100)
      clockCone.advance(100)
      await sleep(5)
    }
    assert.ok(natCone.stats.inboundDropped > droppedBefore, 'port-restricted NAT dropped mismatched symmetric source port')
    assert.ok(
      fallbacksSym.some((f) => f.peerNodeId === idCone.nodeId && f.reason === 'hello-timeout'),
      'symmetric side reports hello-timeout',
    )
    assert.ok(
      fallbacksCone.some((f) => f.peerNodeId === idSym.nodeId && f.reason === 'hello-timeout'),
      'cone side reports hello-timeout',
    )
  } finally {
    mgrSym?.close()
    mgrCone?.close()
    try { sockSym.close() } catch {}
    try { sockCone.close() } catch {}
    await natSym.close()
    await natCone.close()
    await stun.close()
  }

  // 3. ack-timeout: peer sends a valid signed HELLO (so local marks receivedHello=true)
  //    but drops ACK packets so handshake never completes before the 1000ms window expires.
  const idLocal = generatePeerIdentity()
  const idRemote = generatePeerIdentity()
  const clockLocal = manualClock()
  const fallbacksLocal = []
  const remoteSock = dgram.createSocket('udp4')
  await new Promise((r) => remoteSock.bind(0, '127.0.0.1', r))
  const remotePort = remoteSock.address().port
  const localSock = dgram.createSocket('udp4')
  await new Promise((r) => localSock.bind(0, '127.0.0.1', r))
  const localPort = localSock.address().port
  let mgrLocal
  try {
    mgrLocal = new PeerPunchManager({
      networkId: NET_ID,
      identity: idLocal,
      socket: localSock,
      clock: clockLocal,
      interfaces: () => ({}),
      onPunchFallback: (peerNodeId, reason) => fallbacksLocal.push({ peerNodeId, reason }),
    })
    await mgrLocal.ready()
    const eph = generateEphemeralX25519()
    const hello = buildPeerHandshakeEnvelope({
      kind: 'hello',
      networkId: NET_ID,
      identity: idRemote,
      selfEphPubHex: eph.publicKeyHex,
      peerNodeId: idLocal.nodeId,
      peerEphPubHex: null,
      nonce: randomBytes(8).toString('hex'),
      timestamp: Date.now(),
    })
    mgrLocal.beginPunch({
      peerNodeId: idRemote.nodeId,
      peerPublicKeyHex: idRemote.publicKeyHex,
      lanEndpoints: [`127.0.0.1:${remotePort}`],
    })
    const acks = []
    remoteSock.on('message', (msg) => {
      try { if (JSON.parse(msg.toString('utf8')).kind === 'zr-hello-ack') acks.push(msg) } catch {}
    })
    remoteSock.send(hello, localPort, '127.0.0.1')
    const ackDeadline = Date.now() + 2000
    while (acks.length === 0 && Date.now() < ackDeadline) await sleep(5)
    assert.equal(acks.length, 1, 'local manager answered the inbound HELLO')
    clockLocal.advance(1100)
    assert.ok(
      fallbacksLocal.some((f) => f.peerNodeId === idRemote.nodeId && f.reason === 'ack-timeout'),
      'receiving HELLO without completing ACK reports ack-timeout',
    )
  } finally {
    mgrLocal?.close()
    try { localSock.close() } catch {}
    remoteSock.close()
  }
})

test('virtual clock: an inbound HELLO that revives an idle session keeps receivedHello, so the next expiry is ack-timeout not hello-timeout', async () => {
  const idLocal = generatePeerIdentity()
  const idRemote = generatePeerIdentity()
  const clock = manualClock()
  const fallbacks = []
  const localSock = await openSocket()
  const remoteSock = await openSocket()
  let mgr
  try {
    mgr = new PeerPunchManager({
      networkId: NET_ID,
      identity: idLocal,
      socket: localSock,
      clock,
      interfaces: () => ({}),
      // Only the inbound HELLO may revive this session; the silent reprobe stays far away.
      reprobeInitialDelaysMs: [60_000, 120_000],
      onPunchFallback: (peerNodeId, reason) => fallbacks.push({ peerNodeId, reason }),
    })
    await mgr.ready()
    mgr.beginPunch({
      peerNodeId: idRemote.nodeId,
      peerPublicKeyHex: idRemote.publicKeyHex,
      lanEndpoints: [endpointOf(remoteSock)],
    })
    clock.advance(1100)
    assert.deepEqual(
      fallbacks.splice(0),
      [{ peerNodeId: idRemote.nodeId, reason: 'hello-timeout' }],
      'a silent peer with candidates reports hello-timeout',
    )
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'idle', 'window expiry returns the session to idle')

    const acks = []
    remoteSock.on('message', (msg) => {
      try { if (JSON.parse(msg.toString('utf8')).kind === 'zr-hello-ack') acks.push(msg) } catch {}
    })
    const eph = generateEphemeralX25519()
    const hello = buildPeerHandshakeEnvelope({
      kind: 'hello',
      networkId: NET_ID,
      identity: idRemote,
      selfEphPubHex: eph.publicKeyHex,
      peerNodeId: idLocal.nodeId,
      peerEphPubHex: null,
      nonce: randomBytes(8).toString('hex'),
      timestamp: Date.now(),
    })
    remoteSock.send(hello, localSock.address().port, '127.0.0.1')
    const ackDeadline = Date.now() + 2000
    while (acks.length === 0 && Date.now() < ackDeadline) await sleep(5)
    assert.equal(acks.length, 1, 'the idle session answered the inbound HELLO')
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'punching', 'the HELLO revived the idle session')

    clock.advance(1100)
    assert.deepEqual(
      fallbacks.splice(0),
      [{ peerNodeId: idRemote.nodeId, reason: 'ack-timeout' }],
      'the revived window reports ack-timeout because the HELLO receipt is known',
    )
  } finally {
    mgr?.close()
    try { localSock.close() } catch {}
    try { remoteSock.close() } catch {}
  }
})

test('virtual clock: onPunchAttempt counts real punch cycles only (duplicate beginPunch once, reprobe and idle HELLO revival each add one)', async () => {
  const idLocal = generatePeerIdentity()
  const idRemote = generatePeerIdentity()
  const clock = manualClock()
  const attempts = []
  const fallbacks = []
  const localSock = await openSocket()
  const remoteSock = await openSocket()
  let mgr
  try {
    mgr = new PeerPunchManager({
      networkId: NET_ID,
      identity: idLocal,
      socket: localSock,
      clock,
      interfaces: () => ({}),
      reprobeInitialDelaysMs: [5000, 15000],
      onPunchAttempt: (peerNodeId) => attempts.push(peerNodeId),
      onPunchFallback: (peerNodeId, reason) => fallbacks.push({ peerNodeId, reason }),
    })
    await mgr.ready()
    const peerInfo = {
      peerNodeId: idRemote.nodeId,
      peerPublicKeyHex: idRemote.publicKeyHex,
      lanEndpoints: [endpointOf(remoteSock)],
    }
    mgr.beginPunch(peerInfo)
    mgr.beginPunch(peerInfo)
    assert.equal(attempts.length, 1, 'duplicate beginPunch on a live window starts no new attempt')
    assert.deepEqual(attempts, [idRemote.nodeId])

    clock.advance(1100)
    assert.equal(fallbacks.length, 1)
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'idle')

    // The scheduled reprobe (5s) starts the next cycle.
    clock.advance(5000)
    assert.equal(attempts.length, 2, 'reprobe starts one attempt')
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'punching')
    clock.advance(1100)
    assert.equal(fallbacks.length, 2)
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'idle')

    // An inbound HELLO revives the idle session and starts exactly one more cycle.
    const acks = []
    remoteSock.on('message', (msg) => {
      try { if (JSON.parse(msg.toString('utf8')).kind === 'zr-hello-ack') acks.push(msg) } catch {}
    })
    const eph = generateEphemeralX25519()
    const hello = buildPeerHandshakeEnvelope({
      kind: 'hello',
      networkId: NET_ID,
      identity: idRemote,
      selfEphPubHex: eph.publicKeyHex,
      peerNodeId: idLocal.nodeId,
      peerEphPubHex: null,
      nonce: randomBytes(8).toString('hex'),
      timestamp: Date.now(),
    })
    remoteSock.send(hello, localSock.address().port, '127.0.0.1')
    const ackDeadline = Date.now() + 2000
    while (acks.length === 0 && Date.now() < ackDeadline) await sleep(5)
    assert.equal(acks.length, 1, 'idle session answered the HELLO')
    assert.equal(attempts.length, 3, 'idle HELLO revival starts one attempt')
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'punching')
    clock.advance(1100)
    assert.equal(fallbacks.length, 3, 'every started cycle ends in exactly one fallback')
    assert.equal(attempts.length, 3, 'attempts match fallbacks once the window is idle again')
  } finally {
    mgr?.close()
    try { localSock.close() } catch {}
    try { remoteSock.close() } catch {}
  }
})

test('SimulatedNat: mid-session NAT mapping expiry with external port rebind triggers direct-lost and recovers via re-punch', async () => {
  const stun = await startFakeStun()
  const natA = new SimulatedNat({ type: 'port-restricted-cone' })
  const natB = new SimulatedNat({ type: 'port-restricted-cone' })
  const sockA = await natA.createClientSocket('rebind-a')
  const sockB = await natB.createClientSocket('rebind-b')
  const idA = generatePeerIdentity()
  const idB = generatePeerIdentity()
  const clockA = manualClock()
  const clockB = manualClock()
  let mgrA
  let mgrB
  try {
    const probeA1 = await probeStunNatType({
      primaryHost: '127.0.0.1',
      primaryPort: stun.port,
      networkId: NET_ID,
      identity: idA,
      timeoutMs: 500,
      socket: sockA,
    })
    const probeB1 = await probeStunNatType({
      primaryHost: '127.0.0.1',
      primaryPort: stun.port,
      networkId: NET_ID,
      identity: idB,
      timeoutMs: 500,
      socket: sockB,
    })

    let readyCountA = 0
    let readyCountB = 0
    let readyA = defer()
    let readyB = defer()
    const lostA = []
    const lostB = []
    const unansweredA = []

    mgrA = new PeerPunchManager({
      networkId: NET_ID,
      identity: idA,
      socket: sockA,
      clock: clockA,
      interfaces: () => ({}),
      onDirectReady: (info) => { readyCountA += 1; readyA.resolve(info) },
      onDirectLost: (peerId) => lostA.push(peerId),
      onPingUnanswered: (peerId, count) => unansweredA.push({ peerId, count }),
    })
    mgrB = new PeerPunchManager({
      networkId: NET_ID,
      identity: idB,
      socket: sockB,
      clock: clockB,
      interfaces: () => ({}),
      onDirectReady: (info) => { readyCountB += 1; readyB.resolve(info) },
      onDirectLost: (peerId) => lostB.push(peerId),
    })

    await mgrA.ready()
    await mgrB.ready()
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: [],
      reflexiveEndpoint: probeB1.reflexiveEndpoint,
    })
    mgrB.beginPunch({
      peerNodeId: idA.nodeId,
      peerPublicKeyHex: idA.publicKeyHex,
      lanEndpoints: [],
      reflexiveEndpoint: probeA1.reflexiveEndpoint,
    })
    let established = false
    const p1 = Promise.all([readyA.promise, readyB.promise]).then((r) => { established = true; return r })
    const establishDeadline = Date.now() + 5000
    while (!established && Date.now() < establishDeadline) {
      clockA.advance(100)
      clockB.advance(100)
      await sleep(5)
    }
    await withTimeout(p1, 1500, 'initial direct punch')

    // Expire NAT A's mapping mid-session -> old external port closes, new packets bind a fresh port
    // which NAT B (port-restricted-cone) drops because it only allowed A's old external port.
    await natA.expireMappings()
    assert.equal(natA.stats.rebinds, 1)

    const lostDeadline = Date.now() + 5000
    while (!(unansweredA.length >= 1 && lostA.includes(idB.nodeId) && lostB.includes(idA.nodeId))
      && Date.now() < lostDeadline) {
      clockA.advance(5000)
      clockB.advance(5000)
      await sleep(5)
    }
    assert.ok(unansweredA.length >= 1, 'unanswered keepalive pings observed after NAT rebind')
    assert.ok(lostA.includes(idB.nodeId), 'node A detected direct-lost after NAT mapping expiry')
    assert.ok(lostB.includes(idA.nodeId), 'node B detected direct-lost after NAT mapping expiry')

    // Re-probe STUN to learn A's new external port and re-punch
    const probeA2 = await probeStunNatType({
      primaryHost: '127.0.0.1',
      primaryPort: stun.port,
      networkId: NET_ID,
      identity: idA,
      timeoutMs: 500,
      socket: sockA,
    })
    assert.ok(probeA2.reflexiveEndpoint)
    assert.notEqual(probeA2.reflexiveEndpoint, probeA1.reflexiveEndpoint, 'NAT rebind allocated a new external port')

    readyA = defer()
    readyB = defer()
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: [],
      reflexiveEndpoint: probeB1.reflexiveEndpoint,
    })
    mgrB.beginPunch({
      peerNodeId: idA.nodeId,
      peerPublicKeyHex: idA.publicKeyHex,
      lanEndpoints: [],
      reflexiveEndpoint: probeA2.reflexiveEndpoint,
    })
    let recovered = false
    const p2 = Promise.all([readyA.promise, readyB.promise]).then((r) => { recovered = true; return r })
    const recoverDeadline = Date.now() + 5000
    while (!recovered && Date.now() < recoverDeadline) {
      clockA.advance(100)
      clockB.advance(100)
      await sleep(5)
    }
    await withTimeout(p2, 1500, 're-punch recovery after NAT rebind')
    assert.equal(readyCountA, 2)
    assert.equal(readyCountB, 2)
  } finally {
    mgrA?.close()
    mgrB?.close()
    try { sockA.close() } catch {}
    try { sockB.close() } catch {}
    await natA.close()
    await natB.close()
    await stun.close()
  }
})

test('peerState exposes activeEndpoint only in direct state and beginPunch syncs direct candidates and reflexiveEndpoint losslessly', async () => {
  const clockA = manualClock(10_000)
  const clockB = manualClock(10_000)
  const idA = generatePeerIdentity()
  const idB = generatePeerIdentity()
  const sockA = await openSocket()
  const sockB = await openSocket()
  let readyA = defer()
  let readyB = defer()
  const mgrA = new PeerPunchManager({
    networkId: NET_ID,
    identity: idA,
    socket: sockA,
    clock: clockA,
    keepAliveMs: 5000,
    keepAliveLostFrames: 3,
    reprobeIntervalMs: 800,
    onDirectReady: () => readyA.resolve(true),
  })
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: idB,
    socket: sockB,
    clock: clockB,
    keepAliveMs: 5000,
    keepAliveLostFrames: 3,
    reprobeIntervalMs: 800,
    onDirectReady: () => readyB.resolve(true),
  })
  try {
    await mgrA.ready()
    await mgrB.ready()

    assert.equal(mgrA.peerState(idB.nodeId), null)

    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: ['198.51.100.99:55555'],
      reflexiveEndpoint: '203.0.113.5:4000',
    })
    assert.deepEqual(mgrA.peerState(idB.nodeId), {
      state: 'punching',
      recentRxAgeMs: null,
      activeEndpoint: null,
    })

    clockA.advance(1200)
    assert.deepEqual(mgrA.peerState(idB.nodeId), {
      state: 'idle',
      recentRxAgeMs: null,
      activeEndpoint: null,
    })

    const epB = endpointOf(sockB)
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: [epB],
      reflexiveEndpoint: '203.0.113.5:4000',
    })
    mgrB.beginPunch({
      peerNodeId: idA.nodeId,
      peerPublicKeyHex: idA.publicKeyHex,
      lanEndpoints: [endpointOf(sockA)],
      reflexiveEndpoint: null,
    })
    await Promise.all([
      withTimeout(readyA.promise, 1500, 'A direct ready'),
      withTimeout(readyB.promise, 1500, 'B direct ready'),
    ])

    const directState = mgrA.peerState(idB.nodeId)
    assert.equal(directState?.state, 'direct')
    assert.equal(directState?.activeEndpoint, epB)
    assert.equal(typeof directState?.recentRxAgeMs, 'number')

    const ciphersBefore = mgrA.sessionCiphers(idB.nodeId)
    assert.ok(ciphersBefore)
    clockA.advance(5000)
    await sleep(30)
    const rttBefore = mgrA.sessionRttMs(idB.nodeId)
    assert.equal(typeof rttBefore, 'number')

    // Rotate reflexiveEndpoint while direct: replaces stale reflexive without dropping session/keys/RTT.
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: [epB],
      reflexiveEndpoint: '203.0.113.5:4001',
    })
    assert.equal(mgrA.sessionCiphers(idB.nodeId), ciphersBefore)
    assert.equal(mgrA.sessionRttMs(idB.nodeId), rttBefore)
    assert.equal(mgrA.peerState(idB.nodeId)?.activeEndpoint, epB)
    const sessionAfterRotate = mgrA.sessions.get(idB.nodeId)
    assert.equal(sessionAfterRotate.reflexiveEndpoint, '203.0.113.5:4001')
    assert.deepEqual(sessionAfterRotate.candidates, [epB, '203.0.113.5:4001'])

    // Explicit null clears reflexiveEndpoint while preserving active endpoint even when omitted from lanEndpoints.
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: [],
      reflexiveEndpoint: null,
    })
    assert.equal(mgrA.sessionCiphers(idB.nodeId), ciphersBefore)
    assert.equal(mgrA.sessionRttMs(idB.nodeId), rttBefore)
    assert.equal(mgrA.peerState(idB.nodeId)?.activeEndpoint, epB)
    assert.equal(sessionAfterRotate.reflexiveEndpoint, null)
    assert.deepEqual(sessionAfterRotate.candidates, [epB])
  } finally {
    mgrA.close()
    mgrB.close()
    try { sockA.close() } catch {}
    try { sockB.close() } catch {}
  }
})

test('beginPunch reserves candidate-cap slots for active endpoint and valid reflexiveEndpoint across punching and direct states', async () => {
  const clockA = manualClock(10_000)
  const clockB = manualClock(10_000)
  const idA = generatePeerIdentity()
  const idB = generatePeerIdentity()
  const sockA = await openSocket()
  const sockB = await openSocket()
  const readyA = defer()
  const readyB = defer()
  const mgrA = new PeerPunchManager({
    networkId: NET_ID,
    identity: idA,
    socket: sockA,
    clock: clockA,
    keepAliveMs: 5000,
    keepAliveLostFrames: 3,
    onDirectReady: () => readyA.resolve(true),
  })
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: idB,
    socket: sockB,
    clock: clockB,
    keepAliveMs: 5000,
    keepAliveLostFrames: 3,
    onDirectReady: () => readyB.resolve(true),
  })
  try {
    await mgrA.ready()
    await mgrB.ready()

    const lan16 = Array.from({ length: 16 }, (_, idx) => `198.51.100.${idx + 1}:41000`)
    const epB = endpointOf(sockB)

    // Initial punching session with 16 LAN endpoints + reflexiveEndpoint keeps reflexive inside the 16-slot cap.
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: lan16,
      reflexiveEndpoint: '203.0.113.10:5000',
    })
    const punchingSession = mgrA.sessions.get(idB.nodeId)
    assert.equal(punchingSession.state, 'punching')
    assert.equal(punchingSession.candidates.length, 16)
    assert.equal(punchingSession.reflexiveEndpoint, '203.0.113.10:5000')
    assert.ok(
      punchingSession.candidates.includes('203.0.113.10:5000'),
      'initial punching candidate cap must reserve space for reflexiveEndpoint',
    )

    // Establish direct session over epB (not in lan16).
    mgrA.dropPeer(idB.nodeId)
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: [epB],
      reflexiveEndpoint: '203.0.113.10:5000',
    })
    mgrB.beginPunch({
      peerNodeId: idA.nodeId,
      peerPublicKeyHex: idA.publicKeyHex,
      lanEndpoints: [endpointOf(sockA)],
      reflexiveEndpoint: null,
    })
    await Promise.all([
      withTimeout(readyA.promise, 1500, 'A direct ready'),
      withTimeout(readyB.promise, 1500, 'B direct ready'),
    ])

    // Direct sync with 16 unrelated LAN endpoints + new reflexiveEndpoint must keep BOTH active endpoint and new reflexiveEndpoint.
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: lan16,
      reflexiveEndpoint: '203.0.113.10:5001',
    })
    const directSession = mgrA.sessions.get(idB.nodeId)
    assert.equal(directSession.state, 'direct')
    assert.equal(directSession.candidates.length, 16)
    assert.equal(directSession.reflexiveEndpoint, '203.0.113.10:5001')
    assert.ok(directSession.candidates.includes(epB), 'active direct endpoint must be reserved in candidates')
    assert.ok(directSession.candidates.includes('203.0.113.10:5001'), 'new reflexiveEndpoint must be reserved in candidates')

    // Direct sync omitting reflexiveEndpoint (undefined) with 16 LAN endpoints still reserves existing reflexiveEndpoint + active endpoint.
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: lan16,
    })
    assert.equal(directSession.candidates.length, 16)
    assert.equal(directSession.reflexiveEndpoint, '203.0.113.10:5001')
    assert.ok(directSession.candidates.includes(epB), 'active direct endpoint stays reserved when reflexiveEndpoint omitted')
    assert.ok(directSession.candidates.includes('203.0.113.10:5001'), 'preserved reflexiveEndpoint stays reserved when omitted')

    // Direct sync when active endpoint is among the 16 LAN endpoints still reserves reflexiveEndpoint without duplicating active endpoint.
    const lan16WithActive = [epB, ...lan16.slice(0, 15)]
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: lan16WithActive,
      reflexiveEndpoint: '203.0.113.10:5002',
    })
    assert.equal(directSession.candidates.length, 16)
    assert.equal(directSession.reflexiveEndpoint, '203.0.113.10:5002')
    assert.ok(directSession.candidates.includes(epB), 'active endpoint in LAN list stays present')
    assert.ok(directSession.candidates.includes('203.0.113.10:5002'), 'new reflexiveEndpoint stays present with 16 LAN endpoints')
    assert.equal(new Set(directSession.candidates).size, 16, 'candidates remain deduplicated')
  } finally {
    mgrA.close()
    mgrB.close()
    try { sockA.close() } catch {}
    try { sockB.close() } catch {}
  }
})

test('beginPunch aligns explicit null reflexive clearing and replace vs merge candidateSyncMode across punching and direct states', async () => {
  const clockA = manualClock(10_000)
  const clockB = manualClock(10_000)
  const idA = generatePeerIdentity()
  const idB = generatePeerIdentity()
  const sockA = await openSocket()
  const sockB = await openSocket()
  const readyA = defer()
  const readyB = defer()
  const mgrA = new PeerPunchManager({
    networkId: NET_ID,
    identity: idA,
    socket: sockA,
    clock: clockA,
    keepAliveMs: 5000,
    keepAliveLostFrames: 3,
    onDirectReady: () => readyA.resolve(true),
  })
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: idB,
    socket: sockB,
    clock: clockB,
    keepAliveMs: 5000,
    keepAliveLostFrames: 3,
    onDirectReady: () => readyB.resolve(true),
  })
  try {
    await mgrA.ready()
    await mgrB.ready()

    // 1. Punching (live window): merge vs replace & explicit null clearing without rotating nonce/key.
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: ['198.51.100.1:41001'],
      reflexiveEndpoint: '203.0.113.20:6001',
      localNatType: 'cone',
      peerNatType: 'symmetric',
      peerPortDelta: 2,
    })
    const punching = mgrA.sessions.get(idB.nodeId)
    const initialNonce = punching.nonce
    const initialEph = punching.myEph.publicKeyHex
    assert.equal(punching.state, 'punching')
    assert.equal(punching.reflexiveEndpoint, '203.0.113.20:6001')
    assert.deepEqual(punching.candidates, ['198.51.100.1:41001', '203.0.113.20:6001'])
    assert.ok(punching.predictedTargets.length > 0)

    // Incremental merge with omitted reflexiveEndpoint preserves existing LAN + reflexiveEndpoint and adds new LAN.
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: ['198.51.100.2:41002'],
      candidateSyncMode: 'merge',
      localNatType: 'cone',
      peerNatType: 'symmetric',
      peerPortDelta: 2,
    })
    assert.equal(punching.nonce, initialNonce)
    assert.equal(punching.myEph.publicKeyHex, initialEph)
    assert.equal(punching.reflexiveEndpoint, '203.0.113.20:6001')
    assert.deepEqual(punching.candidates, [
      '198.51.100.1:41001',
      '203.0.113.20:6001',
      '198.51.100.2:41002',
    ])
    assert.ok(punching.predictedTargets.length > 0, 'omitted reflexiveEndpoint keeps predicted targets active')

    // Incremental merge with explicit reflexiveEndpoint: null clears stale reflexiveEndpoint & drops it from candidates while keeping LANs.
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: ['198.51.100.3:41003'],
      reflexiveEndpoint: null,
      candidateSyncMode: 'merge',
      localNatType: 'cone',
      peerNatType: 'symmetric',
      peerPortDelta: 2,
    })
    assert.equal(punching.nonce, initialNonce)
    assert.equal(punching.reflexiveEndpoint, null, 'explicit null clears stale reflexiveEndpoint while punching')
    assert.deepEqual(punching.candidates, [
      '198.51.100.1:41001',
      '198.51.100.2:41002',
      '198.51.100.3:41003',
    ])
    assert.deepEqual(punching.predictedTargets, [], 'explicit null clears predictedTargets while punching')

    // Full-snapshot replace while punching replaces candidates with the new snapshot.
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: ['198.51.100.9:41009'],
      reflexiveEndpoint: '203.0.113.20:6002',
      candidateSyncMode: 'replace',
    })
    assert.equal(punching.nonce, initialNonce)
    assert.equal(punching.reflexiveEndpoint, '203.0.113.20:6002')
    assert.deepEqual(punching.candidates, ['198.51.100.9:41009', '203.0.113.20:6002'])

    // 2. Punching (expired window): explicit null clear and snapshot replace apply before silent reprobe.
    clockA.setNow(clockA.now() + 1500)
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: ['198.51.100.10:41010'],
      reflexiveEndpoint: null,
      candidateSyncMode: 'replace',
    })
    assert.equal(punching.state, 'idle')
    assert.equal(punching.reflexiveEndpoint, null, 'expired punching branch clears stale reflexiveEndpoint on explicit null')
    assert.deepEqual(punching.candidates, ['198.51.100.10:41010'])

    // 3. Direct state: merge vs replace & explicit null clearing while preserving active endpoint.
    const epB = endpointOf(sockB)
    mgrA.dropPeer(idB.nodeId)
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: [epB, '198.51.100.20:42020'],
      reflexiveEndpoint: '203.0.113.30:7001',
    })
    mgrB.beginPunch({
      peerNodeId: idA.nodeId,
      peerPublicKeyHex: idA.publicKeyHex,
      lanEndpoints: [endpointOf(sockA)],
      reflexiveEndpoint: null,
    })
    await Promise.all([
      withTimeout(readyA.promise, 1500, 'A direct ready'),
      withTimeout(readyB.promise, 1500, 'B direct ready'),
    ])
    const direct = mgrA.sessions.get(idB.nodeId)
    assert.equal(direct.state, 'direct')

    // Merge mode while direct appends new LAN and clears explicit null reflexiveEndpoint without dropping existing LANs.
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: ['198.51.100.21:42021'],
      reflexiveEndpoint: null,
      candidateSyncMode: 'merge',
    })
    assert.equal(direct.reflexiveEndpoint, null)
    assert.deepEqual(direct.candidates, [epB, '198.51.100.20:42020', '198.51.100.21:42021'])

    // Replace mode while direct replaces LAN snapshot while still preserving active epB.
    mgrA.beginPunch({
      peerNodeId: idB.nodeId,
      peerPublicKeyHex: idB.publicKeyHex,
      lanEndpoints: ['198.51.100.22:42022'],
      reflexiveEndpoint: '203.0.113.30:7002',
      candidateSyncMode: 'replace',
    })
    assert.equal(direct.reflexiveEndpoint, '203.0.113.30:7002')
    assert.deepEqual(direct.candidates, ['198.51.100.22:42022', '203.0.113.30:7002', epB])
  } finally {
    mgrA.close()
    mgrB.close()
    try { sockA.close() } catch {}
    try { sockB.close() } catch {}
  }
})

test('preserveLearnedEndpoint, bounded predictedRetryBudget, clearPredictedRetries, and admitPassivePeer preserve invariants', () => {
  const local = generatePeerIdentity()
  const clock = manualClock()
  const sent = []
  const attempts = []
  const fallbacks = []
  const sock = new EventEmitter()
  sock.address = () => ({ address: '127.0.0.1', port: 55555, family: 'IPv4' })
  sock.bind = (_opts, cb) => { if (typeof cb === 'function') cb() }
  sock.setRecvBufferSize = () => {}
  sock.setSendBufferSize = () => {}
  sock.close = () => {}
  sock.send = (buf, port, host) => { sent.push({ at: clock.now(), host, port }) }
  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: local,
    socket: sock,
    socket6: null,
    clock,
    punchWindowMs: 1000,
    punchRounds: 2,
    punchIntervalMs: 200,
    reprobeInitialDelaysMs: [3_000, 8_000],
    reprobeIntervalMs: 25_000,
    onPunchAttempt: (id) => attempts.push(id),
    onPunchFallback: (id, reason) => fallbacks.push({ id, reason }),
  })
  const peer = generatePeerIdentity()
  const peer2 = generatePeerIdentity()
  const peer3 = generatePeerIdentity()
  const baseInfo = (id, overrides = {}) => ({
    peerNodeId: id.nodeId,
    peerPublicKeyHex: id.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: '203.0.113.5:41000',
    localNatType: 'cone',
    peerNatType: 'symmetric',
    peerPortDelta: 3,
    ...overrides,
  })
  try {
    // 1. Seed an idle session with a previously learned working symmetric endpoint 41003.
    mgr.beginPunch(baseInfo(peer))
    const initial = mgr.sessions.get(peer.nodeId)
    initial.endpoint = '203.0.113.5:41003'
    clock.advance(1_000)
    assert.equal(mgr.peerState(peer.nodeId)?.state, 'idle')

    // Rebuild with preserveLearnedEndpoint + predictedRetryBudget=2.
    sent.length = 0
    mgr.beginPunch(baseInfo(peer, { preserveLearnedEndpoint: true, predictedRetryBudget: 2 }))
    const rebuilt = mgr.sessions.get(peer.nodeId)
    assert.ok(rebuilt.candidates.includes('203.0.113.5:41003'), 'learned working endpoint preserved in candidates')
    assert.ok(rebuilt.candidates.includes('203.0.113.5:41000'), 'gateway reflexive endpoint retained in candidates')
    assert.ok(rebuilt.predictedTargets.length > 0, 'initial rebuild window arms predictedTargets')
    assert.equal(rebuilt.predictedTargets.includes('203.0.113.5:41003'), false, 'learned endpoint not duplicated in predictedTargets')

    // Window 0 expires -> idle invariant: predictedTargets must be [].
    clock.advance(1_000)
    assert.equal(rebuilt.state, 'idle')
    assert.deepEqual(rebuilt.predictedTargets, [], 'predictedTargets cleared while idle')

    // Quick reprobe #1 (+3s) re-arms predictedTargets (budget 2 -> 1).
    sent.length = 0
    clock.advance(3_000)
    assert.equal(rebuilt.state, 'punching')
    assert.ok(rebuilt.predictedTargets.length > 0, 'quick reprobe #1 re-arms predictedTargets')
    assert.ok(sent.some((e) => e.port === 41003), 'quick reprobe #1 still punches preserved learned endpoint')
    assert.ok(sent.some((e) => e.port === 41006), 'quick reprobe #1 sprays predicted port 41006')
    clock.advance(1_000)
    assert.equal(rebuilt.state, 'idle')
    assert.deepEqual(rebuilt.predictedTargets, [], 'predictedTargets cleared again after quick reprobe #1')

    // Quick reprobe #2 (+8s) re-arms predictedTargets (budget 1 -> 0).
    sent.length = 0
    clock.advance(8_000)
    assert.equal(rebuilt.state, 'punching')
    assert.ok(rebuilt.predictedTargets.length > 0, 'quick reprobe #2 re-arms predictedTargets')
    clock.advance(1_000)
    assert.equal(rebuilt.state, 'idle')
    assert.deepEqual(rebuilt.predictedTargets, [])

    // Steady-state reprobe #3 (+25s) must NOT spray predicted targets, but still punches preserved 41003 & 41000.
    sent.length = 0
    clock.advance(25_000)
    assert.equal(rebuilt.state, 'punching')
    assert.deepEqual(rebuilt.predictedTargets, [], 'steady-state reprobe never sprays predictedTargets after budget exhausted')
    assert.deepEqual(
      [...new Set(sent.map((e) => e.port))].sort((a, b) => a - b),
      [41000, 41003],
      'steady-state reprobe only punches gateway reflexive and preserved learned endpoint',
    )

    // 2. clearPredictedRetries clears pending retry budget while idle.
    mgr.beginPunch(baseInfo(peer2, { predictedRetryBudget: 2 }))
    clock.advance(1_000)
    assert.equal(mgr.peerState(peer2.nodeId)?.state, 'idle')
    mgr.clearPredictedRetries(peer2.nodeId)
    sent.length = 0
    clock.advance(3_000)
    assert.deepEqual(mgr.sessions.get(peer2.nodeId).predictedTargets, [], 'clearPredictedRetries suppresses future predicted spray')

    // 3. admitPassivePeer creates an idle admitted session without punch attempts or zero-candidates fallback.
    const attemptsBefore = attempts.length
    const fallbacksBefore = fallbacks.length
    mgr.admitPassivePeer(peer3.nodeId, peer3.publicKeyHex)
    assert.equal(mgr.peerState(peer3.nodeId)?.state, 'idle')
    assert.equal(attempts.length, attemptsBefore, 'admitPassivePeer does not emit punch attempts')
    assert.equal(fallbacks.length, fallbacksBefore, 'admitPassivePeer does not emit zero-candidates fallback')
  } finally {
    mgr.close()
  }
})

function makeStubPunchSocket(port, sent) {
  const sock = new EventEmitter()
  sock.address = () => ({ address: '127.0.0.1', port, family: 'IPv4' })
  sock.bind = (_opts, cb) => { if (typeof cb === 'function') cb() }
  sock.setRecvBufferSize = () => {}
  sock.setSendBufferSize = () => {}
  sock.close = () => {}
  sock.send = (buf, targetPort, host) => { sent.push({ buf: Buffer.from(buf), host, port: targetPort }) }
  return sock
}

test('onHello tail-window single extension prevents ack-timeout race without re-extending', async () => {
  const idLocal = generatePeerIdentity()
  const idRemote = generatePeerIdentity()
  const clock = manualClock(10_000)
  const fallbacks = []
  const readies = []
  const sent = []
  const sock = makeStubPunchSocket(50_100, sent)
  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: idLocal,
    socket: sock,
    socket6: null,
    clock,
    interfaces: () => ({}),
    onDirectReady: (id, info) => readies.push({ id, info }),
    onPunchFallback: (id, reason, meta) => fallbacks.push({ id, reason, meta }),
  })
  try {
    await mgr.ready()
    mgr.beginPunch({
      peerNodeId: idRemote.nodeId,
      peerPublicKeyHex: idRemote.publicKeyHex,
      lanEndpoints: ['203.0.113.50:40000'],
    })
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'punching')

    // Advance to t=850ms (150ms left in initial 1000ms window); remote HELLO arrives late.
    clock.advance(850)
    const eph = generateEphemeralX25519()
    const hello1 = buildPeerHandshakeEnvelope({
      kind: 'hello',
      networkId: NET_ID,
      identity: idRemote,
      selfEphPubHex: eph.publicKeyHex,
      peerNodeId: idLocal.nodeId,
      peerEphPubHex: null,
      nonce: randomBytes(8).toString('hex'),
      timestamp: clock.now(),
    })
    mgr.handlePacket(hello1, { address: '203.0.113.50', port: 40000 })

    // Crossing the original 1000ms deadline (now at 1200ms) must NOT trigger ack-timeout yet.
    clock.advance(350)
    assert.equal(fallbacks.length, 0, 'window extended to now+1000ms so 1200ms does not expire')
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'punching')

    // Deliver the remote's signed ACK to our latest HELLO at t=1200ms -> direct completes cleanly!
    const lastHelloPacket = [...sent]
      .reverse()
      .map((s) => {
        try { return JSON.parse(s.buf.toString('utf8')) } catch { return null }
      })
      .find((p) => p && p.kind === 'zr-hello')
    assert.ok(lastHelloPacket, 'expected outbound HELLO packet')
    const ack = buildPeerHandshakeEnvelope({
      kind: 'ack',
      networkId: NET_ID,
      identity: idRemote,
      selfEphPubHex: eph.publicKeyHex,
      peerNodeId: idLocal.nodeId,
      peerEphPubHex: lastHelloPacket.ephPubHex,
      nonce: lastHelloPacket.nonce,
      timestamp: clock.now(),
    })
    mgr.handlePacket(ack, { address: '203.0.113.50', port: 40000 })
    assert.equal(readies.length, 1, 'late HELLO+ACK completes direct without false ack-timeout')
    assert.equal(fallbacks.length, 0)

    // Second peer: verify extension happens at most ONCE (second HELLO at +500ms does not re-extend).
    const idRemote2 = generatePeerIdentity()
    mgr.beginPunch({
      peerNodeId: idRemote2.nodeId,
      peerPublicKeyHex: idRemote2.publicKeyHex,
      lanEndpoints: ['203.0.113.51:40001'],
    })
    clock.advance(800)
    const eph2 = generateEphemeralX25519()
    const makeHello2 = () => buildPeerHandshakeEnvelope({
      kind: 'hello',
      networkId: NET_ID,
      identity: idRemote2,
      selfEphPubHex: eph2.publicKeyHex,
      peerNodeId: idLocal.nodeId,
      peerEphPubHex: null,
      nonce: randomBytes(8).toString('hex'),
      timestamp: clock.now(),
    })
    mgr.handlePacket(makeHello2(), { address: '203.0.113.51', port: 40001 }) // extends deadline to t+1000
    clock.advance(500)
    mgr.handlePacket(makeHello2(), { address: '203.0.113.51', port: 40001 }) // must NOT extend again
    clock.advance(500) // reaches t+1000 from first HELLO
    assert.equal(fallbacks.length, 1)
    assert.deepEqual(fallbacks[0], {
      id: idRemote2.nodeId,
      reason: 'ack-timeout',
      meta: { isReprobe: false, isIdleRevival: false },
    })
  } finally {
    mgr.close()
  }
})

test('idle HELLO revival backs off [0, 5s, 15s, 60s, 300s] on consecutive ack-timeouts and stays silent during cooldown', async () => {
  const idLocal = generatePeerIdentity()
  const idRemote = generatePeerIdentity()
  const clock = manualClock(50_000)
  const fallbacks = []
  const attempts = []
  const sent = []
  const sock = makeStubPunchSocket(50_101, sent)
  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: idLocal,
    socket: sock,
    socket6: null,
    clock,
    interfaces: () => ({}),
    reprobeBackoffMs: [3_600_000],
    onPunchAttempt: (id) => attempts.push(id),
    onPunchFallback: (id, reason, meta) => fallbacks.push({ id, reason, meta }),
  })
  try {
    await mgr.ready()
    mgr.beginPunch({
      peerNodeId: idRemote.nodeId,
      peerPublicKeyHex: idRemote.publicKeyHex,
      lanEndpoints: ['203.0.113.60:40000'],
    })
    clock.advance(1_000)
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'idle')
    assert.deepEqual(fallbacks.splice(0), [{
      id: idRemote.nodeId,
      reason: 'hello-timeout',
      meta: { isReprobe: false, isIdleRevival: false },
    }])

    const eph = generateEphemeralX25519()
    const sendRemoteHello = () => {
      const hello = buildPeerHandshakeEnvelope({
        kind: 'hello',
        networkId: NET_ID,
        identity: idRemote,
        selfEphPubHex: eph.publicKeyHex,
        peerNodeId: idLocal.nodeId,
        peerEphPubHex: null,
        nonce: randomBytes(8).toString('hex'),
        timestamp: clock.now(),
      })
      mgr.handlePacket(hello, { address: '203.0.113.60', port: 40000 })
    }

    // 1st idle revival (cooldown=0) -> enters punching, expires with ack-timeout -> arms 5s cooldown
    sendRemoteHello()
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'punching')
    clock.advance(1_000)
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'idle')
    assert.deepEqual(fallbacks.splice(0), [{
      id: idRemote.nodeId,
      reason: 'ack-timeout',
      meta: { isReprobe: false, isIdleRevival: true },
    }])

    // During 5s cooldown: inbound HELLO is silently dropped (no HELLO-ACK while idle without ciphers, preventing one-sided fake direct!)
    const attemptsBeforeBlocked = attempts.length
    sent.length = 0
    clock.advance(2_000)
    sendRemoteHello()
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'idle', 'blocked revival stays idle')
    assert.equal(attempts.length, attemptsBeforeBlocked, 'blocked revival starts no punch rounds')
    const ackSent = sent.filter((s) => {
      try { return JSON.parse(s.buf.toString('utf8')).kind === 'zr-hello-ack' } catch { return false }
    })
    const helloSent = sent.filter((s) => {
      try { return JSON.parse(s.buf.toString('utf8')).kind === 'zr-hello' } catch { return false }
    })
    assert.equal(ackSent.length, 0, 'blocked revival must not send HELLO-ACK without establishing ciphers')
    assert.equal(helloSent.length, 0, 'blocked revival sends zero outbound HELLO rounds')

    // After remaining 3s (5s total): 2nd revival fires -> expires -> arms 15s cooldown
    clock.advance(3_000)
    sendRemoteHello()
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'punching')
    clock.advance(1_000)
    assert.equal(fallbacks.splice(0)[0].reason, 'ack-timeout')

    // Still blocked at +14s, allowed at +15s -> 3rd revival -> arms 60s cooldown
    clock.advance(14_000)
    sendRemoteHello()
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'idle', 'still within 15s cooldown')
    clock.advance(1_000)
    sendRemoteHello()
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'punching', '15s cooldown elapsed')
    clock.advance(1_000)
    assert.equal(fallbacks.splice(0)[0].reason, 'ack-timeout')

    // Still blocked at +59s, allowed at +60s -> 4th revival -> arms 300s cooldown
    clock.advance(59_000)
    sendRemoteHello()
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'idle', 'still within 60s cooldown')
    clock.advance(1_000)
    sendRemoteHello()
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'punching', '60s cooldown elapsed')
    clock.advance(1_000)
    assert.equal(fallbacks.splice(0)[0].reason, 'ack-timeout')

    // Blocked at +299s, reset immediately by fresh beginPunch
    clock.advance(299_000)
    sendRemoteHello()
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'idle', 'still within 300s cooldown')
    mgr.beginPunch({
      peerNodeId: idRemote.nodeId,
      peerPublicKeyHex: idRemote.publicKeyHex,
      lanEndpoints: ['203.0.113.60:40000'],
    })
    clock.advance(1_000)
    fallbacks.length = 0
    sendRemoteHello()
    assert.equal(mgr.peerState(idRemote.nodeId)?.state, 'punching', 'fresh beginPunch resets idle revival cooldown')
  } finally {
    mgr.close()
  }
})

test('PeerPunchManager defaults to [3s, 8s, 25s, 60s, 120s, 300s] reprobe backoff and bidirectional recovery after cooldown causes zero fake-direct drops', async () => {
  const idLocal = generatePeerIdentity()
  const idRemote = generatePeerIdentity()
  const clock = manualClock(0)
  const fallbacks = []
  const attemptTimes = []
  const sock = makeStubPunchSocket(50_102, [])
  const schedule = [3_000, 8_000, 25_000, 60_000, 120_000, 300_000]
  // No reprobeBackoffMs / reprobeInitialDelaysMs / reprobeIntervalMs passed: tests real defaults!
  const mgr = new PeerPunchManager({
    networkId: NET_ID,
    identity: idLocal,
    socket: sock,
    socket6: null,
    clock,
    interfaces: () => ({}),
    onPunchAttempt: () => attemptTimes.push(clock.now()),
    onPunchFallback: (id, reason, meta) => fallbacks.push({ at: clock.now(), id, reason, meta }),
  })
  try {
    await mgr.ready()
    mgr.beginPunch({
      peerNodeId: idRemote.nodeId,
      peerPublicKeyHex: idRemote.publicKeyHex,
      lanEndpoints: ['203.0.113.70:40000'],
    })
    assert.deepEqual(attemptTimes, [0])
    clock.advance(1_000)
    assert.deepEqual(fallbacks[0].meta, { isReprobe: false, isIdleRevival: false })

    const expectedGaps = [...schedule, 300_000]
    let lastFallbackAt = clock.now()
    for (let i = 0; i < expectedGaps.length; i += 1) {
      const gap = expectedGaps[i]
      clock.advance(gap - 1)
      assert.equal(attemptTimes.length, i + 1, `reprobe #${i + 1} must not fire before ${gap}ms`)
      clock.advance(1)
      assert.equal(attemptTimes.length, i + 2, `reprobe #${i + 1} fires at +${gap}ms`)
      assert.equal(attemptTimes[attemptTimes.length - 1] - lastFallbackAt, gap)
      clock.advance(1_000)
      lastFallbackAt = clock.now()
      assert.deepEqual(fallbacks[fallbacks.length - 1].meta, { isReprobe: true, isIdleRevival: false })
    }
  } finally {
    mgr.close()
  }

  // Two-peer simulation: A enters idle-revival cooldown under one-way UDP (B->A only),
  // then bidirectional UDP recovers while A is in cooldown. B must NEVER suffer fake-direct drops;
  // once A's cooldown expires, both reach real bidirectional direct cleanly.
  const idA = generatePeerIdentity()
  const idB = generatePeerIdentity()
  const simClock = manualClock(0)
  let allowAtoB = false
  let allowBtoA = true
  let bDirectLost = 0
  let aDirect = 0
  let bDirect = 0
  let mgrA
  let mgrB
  const sockA = {
    address: () => ({ address: '127.0.0.1', port: 51101, family: 'IPv4' }),
    on: () => {},
    off: () => {},
    removeListener: () => {},
    close: () => {},
    send(buf, _port, _host, cb) {
      if (allowAtoB) {
        const copy = Buffer.from(buf)
        mgrB.handlePacket(copy, { address: '127.0.0.1', port: 51101 })
      }
      if (typeof cb === 'function') cb(null)
    },
  }
  const sockB = {
    address: () => ({ address: '127.0.0.1', port: 51102, family: 'IPv4' }),
    on: () => {},
    off: () => {},
    removeListener: () => {},
    close: () => {},
    send(buf, _port, _host, cb) {
      if (allowBtoA) {
        const copy = Buffer.from(buf)
        mgrA.handlePacket(copy, { address: '127.0.0.1', port: 51102 })
      }
      if (typeof cb === 'function') cb(null)
    },
  }
  mgrA = new PeerPunchManager({
    networkId: NET_ID,
    identity: idA,
    socket: sockA,
    socket6: null,
    clock: simClock,
    interfaces: () => ({}),
    reprobeIntervalMs: 300_000,
    reprobeInitialDelaysMs: [300_000, 300_000],
    onDirectReady: () => { aDirect += 1 },
  })
  mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: idB,
    socket: sockB,
    socket6: null,
    clock: simClock,
    interfaces: () => ({}),
    reprobeIntervalMs: 5_000,
    reprobeInitialDelaysMs: [5_000, 5_000],
    onDirectReady: () => { bDirect += 1 },
    onDirectLost: () => { bDirectLost += 1 },
  })
  try {
    await mgrA.ready()
    await mgrB.ready()
    mgrA.beginPunch({ peerNodeId: idB.nodeId, peerPublicKeyHex: idB.publicKeyHex, lanEndpoints: ['127.0.0.1:51102'] })
    mgrB.beginPunch({ peerNodeId: idA.nodeId, peerPublicKeyHex: idA.publicKeyHex, lanEndpoints: ['127.0.0.1:51101'] })
    // Drive A into idle-revival 60s cooldown via repeated one-way B->A HELLOs
    for (let t = 0; t < 35_000; t += 1_000) simClock.advance(1_000)
    assert.equal(mgrA.peerState(idB.nodeId)?.state, 'idle')

    // Restore bidirectional UDP while A is still in cooldown; B probes repeatedly every 5s.
    allowAtoB = true
    for (let t = 0; t < 90_000; t += 1_000) {
      simClock.advance(1_000)
      if (aDirect > 0 && bDirect > 0) break
    }
    assert.equal(bDirectLost, 0, 'B must suffer ZERO fake-direct drops while A is in cooldown')
    assert.equal(mgrA.peerState(idB.nodeId)?.state, 'direct', 'A reaches real bidirectional direct after cooldown')
    assert.equal(mgrB.peerState(idA.nodeId)?.state, 'direct', 'B reaches real bidirectional direct after cooldown')
  } finally {
    mgrA.close()
    mgrB.close()
  }
})
