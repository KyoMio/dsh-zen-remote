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
  ['stun:stun.example.com?', null],
  ['stuns:stun.example.com?', null],
  ['turn:turn.example.com?', null],
  ['turns:turn.example.com?', null],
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
    { urls: 'stun:bad.example.com?' },
    { urls: 'stuns:bad.example.com?' },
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
    { urls: 'stun:stun.example.com?' },
    { urls: 'stuns:stun.example.com?' },
    { urls: 'turn:turn.example.com?', username: 'u4b', credential: 'p4b' },
    { urls: 'turns:turn.example.com?', username: 'u4c', credential: 'p4c' },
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
  const bareQueryTurn = [{ urls: 'turn:turn.example.com?', username: 'u', credential: 'p' }]
  const bareQueryTurns = [{ urls: 'turns:turn.example.com?', username: 'u', credential: 'p' }]

  for (const rt of [gatewayUtils, browserUtils]) {
    assert.equal(rt.hasTurnIceServer(tcpOnly), true)
    assert.equal(rt.hasTurnIceServer(tlsOnly), true)
    assert.equal(rt.hasTurnIceServer(udpTurn), true)
    assert.equal(rt.hasTurnIceServer(stunOnly), false)
    assert.equal(rt.hasTurnIceServer(bareQueryTurn), false)
    assert.equal(rt.hasTurnIceServer(bareQueryTurns), false)

    assert.equal(rt.hasTurnIceServer(tcpOnly, { udpOnly: true }), false)
    assert.equal(rt.hasTurnIceServer(tlsOnly, { udpOnly: true }), false)
    assert.equal(rt.hasTurnIceServer(udpTurn, { udpOnly: true }), true)
    assert.equal(rt.hasTurnIceServer(bareQueryTurn, { udpOnly: true }), false)
    assert.equal(rt.hasTurnIceServer(bareQueryTurns, { udpOnly: true }), false)
  }

  assert.equal(bridgeHasTurnIceServer(['turn:turn.example.com?']), false)
  assert.equal(bridgeHasTurnIceServer(['turns:turn.example.com?']), false)
  assert.equal(bridgeHasTurnIceServer(['turn:turn.example.com:3478?transport=tcp']), false)
  assert.equal(bridgeHasTurnIceServer(['turns:turn.example.com:5349']), false)
  assert.equal(bridgeHasTurnIceServer(['turn:turn.example.com:3478?transport=udp']), true)
  assert.equal(bridgeHasTurnIceServer([{ hostname: 'turn.example.com', port: 3478, relayType: 'TurnUdp' }]), true)
})

function createSimulatedPwaHarness({
  stunServers = Array.from({ length: 16 }, (_, i) => `stun:s${i + 1}.example.com:3478`),
  withDom = true,
  authLost = false,
} = {}) {
  const appendedScripts = []
  const headChildren = []
  const pcConfigs = []
  const iceFetchUrls = []
  const winListeners = {}
  const docListeners = {}
  const pendingTimers = new Map()
  let nextTimerId = 1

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

  const fakeFetch = async (url) => {
    const u = String(url)
    if (u === '/pwa/direct/ice') {
      iceFetchUrls.push(u)
      return new Response(JSON.stringify({ ok: true, iceServers: [], stunServers }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ ok: false, reason: 'direct-unavailable' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const head = {
    appendChild(el) {
      el.parentNode = head
      headChildren.push(el)
      if (el.tagName === 'SCRIPT') appendedScripts.push(el)
      return el
    },
    removeChild(el) {
      const idx = headChildren.indexOf(el)
      if (idx >= 0) headChildren.splice(idx, 1)
      el.parentNode = null
      return el
    },
  }

  const fakeDocument = withDom
    ? {
        readyState: 'complete',
        visibilityState: 'visible',
        hidden: false,
        documentElement: { getAttribute: () => 'desktop' },
        head,
        body: { appendChild: () => {}, removeChild: () => {} },
        createElement(tag) {
          return {
            tagName: String(tag).toUpperCase(),
            src: '',
            async: true,
            onload: null,
            onerror: null,
            parentNode: null,
            style: {},
            setAttribute: () => {},
            appendChild: () => {},
          }
        },
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn) },
      }
    : {
        visibilityState: 'visible',
        addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn) },
      }

  const fakeWindow = {
    __DSH_PWA__: { hosted: { stunServers }, authLost },
    RTCPeerConnection: FakePeerConnection,
    fetch: fakeFetch,
    WebSocket: function () {},
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    Notification: { permission: 'default' },
    navigator: { language: 'en-US', onLine: true },
    document: fakeDocument,
    location: { origin: 'https://pwa.example.com', protocol: 'https:', host: 'pwa.example.com', href: 'https://pwa.example.com/', pathname: '/', search: '', replace: () => {}, reload: () => {} },
    addEventListener(type, fn) {
      (winListeners[type] ||= []).push(fn)
    },
    removeEventListener(type, fn) {
      const list = winListeners[type]
      if (!list) return
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    },
    dispatchEvent(ev) {
      const type = typeof ev === 'string' ? ev : ev.type
      for (const fn of [...(winListeners[type] || [])]) fn(ev)
      return true
    },
  }

  function fakeSetTimeout(fn, delay) {
    const id = nextTimerId++
    pendingTimers.set(id, { id, fn, delay })
    return id
  }

  function fakeClearTimeout(id) {
    pendingTimers.delete(id)
  }

  const ctx = vm.createContext({
    window: fakeWindow,
    location: fakeWindow.location,
    document: fakeDocument,
    navigator: fakeWindow.navigator,
    localStorage: fakeWindow.localStorage,
    sessionStorage: fakeWindow.sessionStorage,
    RTCPeerConnection: FakePeerConnection,
    CustomEvent: globalThis.CustomEvent,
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
    Math,
    Object,
    JSON,
    Promise,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    console,
  })

  async function flushAsync() {
    for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r))
  }

  function runNextTimer() {
    const first = pendingTimers.values().next().value
    if (!first) return false
    pendingTimers.delete(first.id)
    first.fn()
    return true
  }

  function runAllTimers() {
    let count = 0
    while (pendingTimers.size > 0 && count < 20) {
      runNextTimer()
      count += 1
    }
    return count
  }

  return {
    ctx,
    window: fakeWindow,
    document: fakeDocument,
    fakeFetch,
    appendedScripts,
    headChildren,
    pcConfigs,
    iceFetchUrls,
    pendingTimers,
    flushAsync,
    runNextTimer,
    runAllTimers,
  }
}

test('pwa/direct-client.js exits cleanly without DOM when __DSH_ICE_URL_UTILS__ is missing, and retains all 16 STUN servers when loaded after it', async () => {
  // 1. Missing global dependency AND no DOM head -> no RTCPeerConnection or /pwa/direct/ice fetch even after async settle
  const bare = createSimulatedPwaHarness({ withDom: false })
  vm.runInContext(DIRECT_CLIENT_SRC, bare.ctx)
  await bare.flushAsync()
  bare.runAllTimers()
  await bare.flushAsync()
  assert.equal(bare.pcConfigs.length, 0, 'direct-client.js must not initialize RTCPeerConnection when __DSH_ICE_URL_UTILS__ and DOM are unavailable')
  assert.equal(bare.iceFetchUrls.length, 0, 'direct-client.js must not fetch /pwa/direct/ice when dependency is unavailable')

  // 2. Loaded after ice-url-utils.cjs -> retains all 16 STUN servers
  const sixteenStuns = Array.from({ length: 16 }, (_, i) => `stun:s${i + 1}.example.com:3478`)
  const ready = createSimulatedPwaHarness({ stunServers: sixteenStuns })
  vm.runInContext(ICE_URL_UTILS_SRC, ready.ctx)
  vm.runInContext(DIRECT_CLIENT_SRC, ready.ctx)
  await ready.flushAsync()

  assert.equal(ready.pcConfigs.length, 1, 'RTCPeerConnection initialized once')
  assert.equal(ready.pcConfigs[0].iceServers.length, 16, 'browser direct-client must retain all 16 STUN servers')
  assert.deepEqual(
    plain(ready.pcConfigs[0].iceServers.map((s) => s.urls)),
    sixteenStuns,
  )
})

test('pwa/inject.js loads /pwa/ice-url-utils.js strictly before /pwa/direct-client.js in simulated DOM and prevents duplicate init', async () => {
  const h = createSimulatedPwaHarness()
  vm.runInContext(INJECT_SRC, h.ctx, { filename: 'pwa/inject.js' })

  // Immediately after inject.js runs, ONLY /pwa/ice-url-utils.js must be appended.
  assert.deepEqual(
    h.appendedScripts.map((s) => ({ src: s.src, async: s.async })),
    [{ src: '/pwa/ice-url-utils.js', async: false }],
    'inject.js must append /pwa/ice-url-utils.js first and wait for onload before /pwa/direct-client.js',
  )
  assert.equal(h.pcConfigs.length, 0)

  // Simulate /pwa/ice-url-utils.js finishing execution and firing onload.
  vm.runInContext(ICE_URL_UTILS_SRC, h.ctx, { filename: 'pwa/ice-url-utils.cjs' })
  h.appendedScripts[0].onload()

  assert.deepEqual(
    h.appendedScripts.map((s) => ({ src: s.src, async: s.async })),
    [
      { src: '/pwa/ice-url-utils.js', async: false },
      { src: '/pwa/direct-client.js', async: false },
    ],
    'inject.js must append /pwa/direct-client.js after /pwa/ice-url-utils.js onload',
  )

  // Simulate /pwa/direct-client.js executing and firing onload.
  vm.runInContext(DIRECT_CLIENT_SRC, h.ctx, { filename: 'pwa/direct-client.js' })
  h.appendedScripts[1].onload()
  await h.flushAsync()

  assert.equal(h.pcConfigs.length, 1, 'RTCPeerConnection initialized exactly once')
  assert.equal(h.pcConfigs[0].iceServers.length, 16)

  // Subsequent online events must not append duplicate scripts.
  h.window.dispatchEvent({ type: 'online' })
  assert.equal(h.appendedScripts.length, 2, 'online event after load must not re-append direct scripts')
})

test('pwa/inject.js recovers from transient /pwa/ice-url-utils.js errors via bounded retries and online event, and stops on auth-lost', async () => {
  // 1. Exhaust bounded retries, then recover on online event
  const h = createSimulatedPwaHarness()
  vm.runInContext(INJECT_SRC, h.ctx, { filename: 'pwa/inject.js' })
  assert.equal(h.appendedScripts.length, 1)
  assert.equal(h.appendedScripts[0].src, '/pwa/ice-url-utils.js')

  // Initial load + 3 bounded retries all fail
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = h.appendedScripts[h.appendedScripts.length - 1]
    assert.equal(current.src, '/pwa/ice-url-utils.js')
    current.onerror()
    assert.equal(h.appendedScripts.some((s) => s.src === '/pwa/direct-client.js'), false)
    if (attempt < 3) {
      assert.equal(h.pendingTimers.size, 1, `retry #${attempt + 1} timer must be scheduled`)
      assert.equal(h.runNextTimer(), true)
    } else {
      assert.equal(h.pendingTimers.size, 0, 'retries must be bounded after exhausting backoff schedule')
    }
  }
  assert.equal(h.appendedScripts.length, 4)
  assert.equal(h.window.fetch, h.fakeFetch, 'gateway Road B fetch remains untouched while direct scripts fail')

  // Network recovers -> online triggers fresh load -> both scripts succeed -> WebRTC initializes
  h.window.dispatchEvent({ type: 'online' })
  assert.equal(h.appendedScripts.length, 5)
  assert.equal(h.appendedScripts[4].src, '/pwa/ice-url-utils.js')
  vm.runInContext(ICE_URL_UTILS_SRC, h.ctx, { filename: 'pwa/ice-url-utils.cjs' })
  h.appendedScripts[4].onload()
  assert.equal(h.appendedScripts.length, 6)
  assert.equal(h.appendedScripts[5].src, '/pwa/direct-client.js')
  vm.runInContext(DIRECT_CLIENT_SRC, h.ctx, { filename: 'pwa/direct-client.js' })
  h.appendedScripts[5].onload()
  await h.flushAsync()
  assert.equal(h.pcConfigs.length, 1, 'direct mode initializes once after online recovery')

  // 2. Device revocation (dsh-pwa:auth-lost) cancels pending retry and blocks online restart
  const revoked = createSimulatedPwaHarness()
  vm.runInContext(INJECT_SRC, revoked.ctx, { filename: 'pwa/inject.js' })
  assert.equal(revoked.appendedScripts.length, 1)
  revoked.appendedScripts[0].onerror()
  assert.equal(revoked.pendingTimers.size, 1)

  revoked.window.__DSH_PWA__.authLost = true
  revoked.window.dispatchEvent({ type: 'dsh-pwa:auth-lost' })
  assert.equal(revoked.pendingTimers.size, 0, 'auth-lost must cancel pending script retry timer')

  revoked.runAllTimers()
  revoked.window.dispatchEvent({ type: 'online' })
  await revoked.flushAsync()
  assert.equal(revoked.appendedScripts.length, 1, 'revoked device must not retry or reload direct scripts on online')
  assert.equal(revoked.pcConfigs.length, 0)
})

test('SWR cross-version compatibility: old inject.js + new direct-client.js self-loads /pwa/ice-url-utils.js with retry/auth-lost guards, and sw.js SWR-caches it', async () => {
  assert.ok(SW_SRC.includes("'/pwa/ice-url-utils.js'"), 'pwa/sw.js PWA_SWR_PATHS must include /pwa/ice-url-utils.js')
  assert.ok(SW_SRC.includes("'/pwa/direct-client.js'"), 'pwa/sw.js PWA_SWR_PATHS must include /pwa/direct-client.js')

  // 1. Old cached inject.js only loaded /pwa/direct-client.js without /pwa/ice-url-utils.js
  const h = createSimulatedPwaHarness()
  vm.runInContext(DIRECT_CLIENT_SRC, h.ctx, { filename: 'pwa/direct-client.js' })

  assert.deepEqual(
    h.appendedScripts.map((s) => ({ src: s.src, async: s.async })),
    [{ src: '/pwa/ice-url-utils.js', async: false }],
    'new direct-client.js must self-load /pwa/ice-url-utils.js when old inject.js did not load it',
  )
  assert.equal(h.pcConfigs.length, 0)
  assert.equal(h.window.fetch, h.fakeFetch, 'gateway Road B fetch remains unpatched until utils load')

  // Simulate transient error then retry success
  h.appendedScripts[0].onerror()
  assert.equal(h.pendingTimers.size, 1, 'self-loader must schedule bounded retry on error')
  assert.equal(h.runNextTimer(), true)
  assert.equal(h.appendedScripts.length, 2)
  assert.equal(h.appendedScripts[1].src, '/pwa/ice-url-utils.js')

  vm.runInContext(ICE_URL_UTILS_SRC, h.ctx, { filename: 'pwa/ice-url-utils.cjs' })
  h.appendedScripts[1].onload()
  await h.flushAsync()

  assert.equal(h.iceFetchUrls.length, 1, 'direct-client must fetch /pwa/direct/ice after self-loading utils')
  assert.equal(h.pcConfigs.length, 1, 'RTCPeerConnection must initialize once after self-loading utils')
  assert.equal(h.pcConfigs[0].iceServers.length, 16)

  // 2. Auth-lost during self-load retry must permanently stop loading and never initialize direct mode
  const revoked = createSimulatedPwaHarness()
  vm.runInContext(DIRECT_CLIENT_SRC, revoked.ctx, { filename: 'pwa/direct-client.js' })
  assert.equal(revoked.appendedScripts.length, 1)
  revoked.appendedScripts[0].onerror()
  assert.equal(revoked.pendingTimers.size, 1)

  revoked.window.__DSH_PWA__.authLost = true
  revoked.window.dispatchEvent({ type: 'dsh-pwa:auth-lost' })
  assert.equal(revoked.pendingTimers.size, 0, 'auth-lost must cancel self-load retry timer')

  revoked.runAllTimers()
  revoked.window.dispatchEvent({ type: 'online' })
  await revoked.flushAsync()
  assert.equal(revoked.appendedScripts.length, 1, 'revoked device must not restart self-load on online')
  assert.equal(revoked.pcConfigs.length, 0)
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
