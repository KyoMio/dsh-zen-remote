import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import * as desktopGuidance from '../lib/hosted-pwa/guidance.js'
import { hasTurnIceServer as bridgeHasTurnIceServer } from '../lib/hosted-pwa/direct-bridge.js'

const require = createRequire(import.meta.url)
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ICE_URL_UTILS_PATH = path.join(REPO_ROOT, 'pwa', 'ice-url-utils.cjs')
const ICE_URL_UTILS_SRC = fs.readFileSync(ICE_URL_UTILS_PATH, 'utf8')
const DIRECT_CLIENT_SRC = fs.readFileSync(path.join(REPO_ROOT, 'pwa', 'direct-client.js'), 'utf8')
const INJECT_SRC = fs.readFileSync(path.join(REPO_ROOT, 'pwa', 'inject.js'), 'utf8')
const SW_SRC = fs.readFileSync(path.join(REPO_ROOT, 'pwa', 'sw.js'), 'utf8')

const gatewayUtils = require(ICE_URL_UTILS_PATH)
const { startGateway } = require('./util.cjs')

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function loadBrowserUtilsInVm() {
  const fakeWindow = {}
  const ctx = vm.createContext({
    window: fakeWindow,
    URL,
  })
  vm.runInContext(ICE_URL_UTILS_SRC, ctx)
  assert.ok(fakeWindow.__DSH_ICE_URL_UTILS__, 'browser VM window.__DSH_ICE_URL_UTILS__ must be populated')
  assert.equal(ctx.__DSH_ICE_URL_UTILS__, fakeWindow.__DSH_ICE_URL_UTILS__)
  return fakeWindow.__DSH_ICE_URL_UTILS__
}

const URL_CASES = [
  ['stun:stun.example.com', { scheme: 'stun', host: 'stun.example.com', bracketedHost: 'stun.example.com', port: 3478, transport: 'udp' }],
  ['stuns:stun.example.com', { scheme: 'stuns', host: 'stun.example.com', bracketedHost: 'stun.example.com', port: 5349, transport: 'udp' }],
  ['turn:turn.example.com:3478', { scheme: 'turn', host: 'turn.example.com', bracketedHost: 'turn.example.com', port: 3478, transport: 'udp' }],
  ['turns:turn.example.com', { scheme: 'turns', host: 'turn.example.com', bracketedHost: 'turn.example.com', port: 5349, transport: 'udp' }],
  ['STUN:Stun.Example.COM:19302', { scheme: 'stun', host: 'Stun.Example.COM', bracketedHost: 'Stun.Example.COM', port: 19302, transport: 'udp' }],
  ['  stun:stun.example.com:3478  ', { scheme: 'stun', host: 'stun.example.com', bracketedHost: 'stun.example.com', port: 3478, transport: 'udp' }],
  ['stun:192.0.2.1:3478', { scheme: 'stun', host: '192.0.2.1', bracketedHost: '192.0.2.1', port: 3478, transport: 'udp' }],
  ['stun:0.0.0.0:3478', { scheme: 'stun', host: '0.0.0.0', bracketedHost: '0.0.0.0', port: 3478, transport: 'udp' }],
  ['stun:01.2.3.4:3478', null],
  ['stun:256.0.0.1:3478', null],
  ['stun:[2001:db8::1]:3478', { scheme: 'stun', host: '2001:db8::1', bracketedHost: '[2001:db8::1]', port: 3478, transport: 'udp' }],
  ['turn:[::1]:3478?transport=tcp', { scheme: 'turn', host: '::1', bracketedHost: '[::1]', port: 3478, transport: 'tcp' }],
  ['turns:[2001:db8::1]:5349?transport=tcp', { scheme: 'turns', host: '2001:db8::1', bracketedHost: '[2001:db8::1]', port: 5349, transport: 'tcp' }],
  ['stun:[fe80::1%eth0]:3478', null],
  ['stun:2001:db8::1:3478', null],
  ['stun:[:::]:3478', null],
  ['turn:turn.example.com?transport=udp', { scheme: 'turn', host: 'turn.example.com', bracketedHost: 'turn.example.com', port: 3478, transport: 'udp' }],
  ['turn:turn.example.com?transport=tcp', { scheme: 'turn', host: 'turn.example.com', bracketedHost: 'turn.example.com', port: 3478, transport: 'tcp' }],
  ['turn:turn.example.com?transport=udp&', null],
  ['turn:turn.example.com?&transport=udp', null],
  ['turn:turn.example.com?transport=%75dp', null],
  ['turn:turn.example.com?transport=udp&foo=bar', null],
  ['turn:turn.example.com?transport=sctp', null],
  ['stun:stun.example.com?transport=udp', null],
  ['stuns:stun.example.com?transport=tcp', null],
  ['http://evil.example.com:3478', null],
  ['stun:stun.example.com:0', null],
  ['stun:stun.example.com:03478', null],
  ['stun:stun.example.com:65536', null],
  ['stun:user@host.example.com:3478', null],
  ['stun:host.example.com/path', null],
  ['stun:host.example.com#frag', null],
  ['stun:host\r\n.example.com', null],
  ['stun:' + 'a'.repeat(512) + '.example.com', null],
  [null, null],
  [12345, null],
]

test('Desktop ESM, Gateway CJS, and Browser VM share identical constants and parseIceUrl results across all URL cases', () => {
  const browserUtils = loadBrowserUtilsInVm()
  const runtimes = [
    ['desktop', desktopGuidance],
    ['gateway', gatewayUtils],
    ['browser', browserUtils],
  ]

  for (const [name, rt] of runtimes) {
    assert.equal(rt.MAX_ICE_SERVERS, 16, `${name}: MAX_ICE_SERVERS`)
    assert.equal(rt.MAX_ICE_URLS_PER_SERVER, 8, `${name}: MAX_ICE_URLS_PER_SERVER`)
    assert.equal(rt.MAX_STUN_SERVERS, 16, `${name}: MAX_STUN_SERVERS`)
  }

  for (const [input, expected] of URL_CASES) {
    const desktopRes = desktopGuidance.parseIceUrl(input)
    const gatewayRes = gatewayUtils.parseIceUrl(input)
    const browserRes = browserUtils.parseIceUrl(input)
    assert.deepEqual(desktopRes, expected, `desktop parseIceUrl(${JSON.stringify(input)})`)
    assert.deepEqual(gatewayRes, desktopRes, `gateway vs desktop parseIceUrl(${JSON.stringify(input)})`)
    assert.deepEqual(plain(browserRes), desktopRes, `browser vs desktop parseIceUrl(${JSON.stringify(input)})`)
  }
})

test('Desktop, Gateway, and Browser VM retain all 16 STUN servers and handle { urls } object inputs identically', () => {
  const browserUtils = loadBrowserUtilsInVm()
  const twentyStuns = Array.from({ length: 20 }, (_, i) => `stun:s${i + 1}.example.com:3478`)
  const expected16 = twentyStuns.slice(0, 16)

  assert.deepEqual(desktopGuidance.normalizeStunServerList(twentyStuns), expected16)
  assert.deepEqual(gatewayUtils.normalizeStunServerList(twentyStuns), expected16)
  assert.deepEqual(plain(browserUtils.normalizeStunServerList(twentyStuns)), expected16)

  const objectInputs = [
    '  stun:s1.example.com:3478  ',
    { urls: 'stun:s2.example.com:3478' },
    { urls: ['stuns:s3.example.com', 'stun:s1.example.com:3478', 'turn:turn.example.com:3478'] },
    { urls: 'stun:[2001:db8::1]:3478' },
    { urls: 'stun:bad.example.com?transport=udp' },
  ]
  const expectedObjects = [
    'stun:s1.example.com:3478',
    'stun:s2.example.com:3478',
    'stuns:s3.example.com',
    'stun:[2001:db8::1]:3478',
  ]

  assert.deepEqual(desktopGuidance.normalizeStunServerList(objectInputs), expectedObjects)
  assert.deepEqual(gatewayUtils.normalizeStunServerList(objectInputs), expectedObjects)
  assert.deepEqual(plain(browserUtils.normalizeStunServerList(objectInputs)), expectedObjects)
})

test('Desktop, Gateway, and Browser VM sanitize ICE server lists and TURN credentials identically', () => {
  const browserUtils = loadBrowserUtilsInVm()
  const iceInputs = [
    { urls: 'stun:[2001:db8::1]:3478', username: 'should-strip', credential: 'should-strip' },
    { urls: 'turn:[::1]:3478?transport=tcp', username: 'u1', credential: 'p1' },
    { urls: 'turn:turn.example.com?transport=udp&', username: 'u2', credential: 'p2' },
    { urls: 'turn:turn.example.com?&transport=udp', username: 'u3', credential: 'p3' },
    { urls: 'turn:turn.example.com?transport=%75dp', username: 'u4', credential: 'p4' },
    { urls: 'turn:turn.example.com:3478', username: 'only-user' },
    { urls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349?transport=tcp'], username: 'u5', credential: 'p5' },
  ]
  const expected = [
    { urls: 'stun:[2001:db8::1]:3478' },
    { urls: 'turn:[::1]:3478?transport=tcp', username: 'u1', credential: 'p1' },
    { urls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349?transport=tcp'], username: 'u5', credential: 'p5' },
  ]

  assert.deepEqual(desktopGuidance.normalizeIceServerList(iceInputs), expected)
  assert.deepEqual(gatewayUtils.normalizeIceServerList(iceInputs), expected)
  assert.deepEqual(plain(browserUtils.normalizeIceServerList(iceInputs)), expected)
})

test('hasTurnIceServer distinguishes any-TURN vs UDP-only TURN semantics consistently', () => {
  const browserUtils = loadBrowserUtilsInVm()
  const tcpOnly = [{ urls: 'turn:turn.example.com:3478?transport=tcp', username: 'u', credential: 'p' }]
  const tlsOnly = [{ urls: 'turns:turn.example.com:5349', username: 'u', credential: 'p' }]
  const udpTurn = [{ urls: 'turn:turn.example.com:3478?transport=udp', username: 'u', credential: 'p' }]
  const stunOnly = [{ urls: 'stun:stun.example.com:3478' }]

  for (const rt of [gatewayUtils, browserUtils]) {
    assert.equal(rt.hasTurnIceServer(tcpOnly), true)
    assert.equal(rt.hasTurnIceServer(tlsOnly), true)
    assert.equal(rt.hasTurnIceServer(udpTurn), true)
    assert.equal(rt.hasTurnIceServer(stunOnly), false)

    assert.equal(rt.hasTurnIceServer(tcpOnly, { udpOnly: true }), false)
    assert.equal(rt.hasTurnIceServer(tlsOnly, { udpOnly: true }), false)
    assert.equal(rt.hasTurnIceServer(udpTurn, { udpOnly: true }), true)
  }

  assert.equal(bridgeHasTurnIceServer(['turn:turn.example.com:3478?transport=tcp']), false)
  assert.equal(bridgeHasTurnIceServer(['turns:turn.example.com:5349']), false)
  assert.equal(bridgeHasTurnIceServer(['turn:turn.example.com:3478?transport=udp']), true)
  assert.equal(bridgeHasTurnIceServer([{ hostname: 'turn.example.com', port: 3478, relayType: 'TurnUdp' }]), true)
})

test('pwa/direct-client.js bails out cleanly without __DSH_ICE_URL_UTILS__ and preserves all 16 STUN servers when loaded after it', async () => {
  // 1. Missing global dependency -> no RTCPeerConnection created
  let pcCountWithoutUtils = 0
  const bareWindow = {
    __DSH_PWA__: { hosted: { stunServers: ['stun:s1.example.com:3478'] } },
    RTCPeerConnection: function () { pcCountWithoutUtils += 1 },
    fetch: async () => new Response(JSON.stringify({ ok: true, iceServers: [], stunServers: [] }), { status: 200 }),
    WebSocket: function () {},
    addEventListener: () => {},
    dispatchEvent: () => {},
  }
  const bareCtx = vm.createContext({
    window: bareWindow,
    document: { visibilityState: 'visible', addEventListener: () => {} },
    URL,
  })
  vm.runInContext(DIRECT_CLIENT_SRC, bareCtx)
  assert.equal(pcCountWithoutUtils, 0, 'direct-client.js must exit cleanly if __DSH_ICE_URL_UTILS__ is missing')

  // 2. Loaded after ice-url-utils.cjs -> retains all 16 STUN servers
  const sixteenStuns = Array.from({ length: 16 }, (_, i) => `stun:s${i + 1}.example.com:3478`)
  const pcConfigs = []
  class FakePeerConnection {
    constructor(cfg) {
      pcConfigs.push(cfg)
      this.iceGatheringState = 'complete'
      this.connectionState = 'new'
      this.iceConnectionState = 'new'
    }
    createDataChannel() {
      return { readyState: 'connecting', bufferedAmount: 0, addEventListener: () => {}, close: () => {} }
    }
    createOffer() { return Promise.resolve({ type: 'offer', sdp: 'v=0\r\n' }) }
    setLocalDescription() { return Promise.resolve() }
    close() {}
  }
  const fakeWindow = {
    __DSH_PWA__: { hosted: { stunServers: sixteenStuns } },
    RTCPeerConnection: FakePeerConnection,
    fetch: async (url) => {
      if (String(url) === '/pwa/direct/ice') {
        return new Response(JSON.stringify({ ok: true, iceServers: [], stunServers: sixteenStuns }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: false, reason: 'direct-unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })
    },
    WebSocket: function () {},
    addEventListener: () => {},
    dispatchEvent: () => {},
    location: { origin: 'https://pwa.example.com', protocol: 'https:', host: 'pwa.example.com' },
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
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  })
  vm.runInContext(ICE_URL_UTILS_SRC, ctx)
  vm.runInContext(DIRECT_CLIENT_SRC, ctx)
  for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r))

  assert.equal(pcConfigs.length, 1, 'RTCPeerConnection initialized')
  assert.equal(pcConfigs[0].iceServers.length, 16, 'browser direct-client must retain all 16 STUN servers')
  assert.deepEqual(
    plain(pcConfigs[0].iceServers.map((s) => s.urls)),
    sixteenStuns,
  )
})

test('pwa/inject.js loads /pwa/ice-url-utils.js before /pwa/direct-client.js and pwa/sw.js precaches it in PWA_SWR_PATHS', () => {
  assert.ok(SW_SRC.includes("'/pwa/ice-url-utils.js'"), 'pwa/sw.js PWA_SWR_PATHS must include /pwa/ice-url-utils.js')
  const utilsIdx = INJECT_SRC.indexOf("'/pwa/ice-url-utils.js'")
  const directIdx = INJECT_SRC.indexOf("'/pwa/direct-client.js'")
  assert.ok(utilsIdx > 0, 'pwa/inject.js must reference /pwa/ice-url-utils.js')
  assert.ok(directIdx > 0, 'pwa/inject.js must reference /pwa/direct-client.js')
  assert.ok(INJECT_SRC.includes('u.onload = loadDirectClient'), 'pwa/inject.js must chain /pwa/direct-client.js after /pwa/ice-url-utils.js onload')
})

test('lan-gate-server.cjs serves pwa/ice-url-utils.cjs as /pwa/ice-url-utils.js with JS MIME and gzip', async (t) => {
  const gw = startGateway(0, 1)
  t.after(() => {
    try { gw.child.kill('SIGTERM') } catch {}
    try { fs.rmSync(gw.home, { recursive: true, force: true }) } catch {}
  })
  const port = await gw.ready

  const jsRes = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/pwa/ice-url-utils.js',
      headers: { 'accept-encoding': 'gzip' },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(jsRes.status, 200)
  assert.equal(jsRes.headers['content-type'], 'application/javascript; charset=utf-8')
  assert.equal(jsRes.headers['content-encoding'], 'gzip')

  const cjsRes = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/pwa/ice-url-utils.cjs' }, (res) => {
      res.resume()
      res.on('end', () => resolve({ status: res.statusCode }))
    })
    req.on('error', reject)
    req.end()
  })
  assert.notEqual(cjsRes.status, 200, '/pwa/ice-url-utils.cjs should not be served directly')
})
