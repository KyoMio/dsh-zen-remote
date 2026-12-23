'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { pathToFileURL } = require('node:url')
const { rmTempDirSync } = require('./helpers/cleanup.cjs')

const INDEX_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'index.js')).href
const LAN_GATE_URL = pathToFileURL(path.join(__dirname, '..', 'lan-gate.mjs')).href
const CRYPTO_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'peer', 'crypto.js')).href
const STATE_STORE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'state-store.js')).href

function withTempHome(fn) {
  const prevHome = process.env.DSH_HOME
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-gate-gating-'))
  process.env.DSH_HOME = tempHome
  return Promise.resolve()
    .then(() => fn(tempHome))
    .finally(() => {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
      rmTempDirSync(tempHome)
    })
}

function makeApplyCtx() {
  const calls = []
  const effects = []
  const listeners = new Map()
  const ctx = {
    plugin: (module, config) => { calls.push({ module, config }) },
    on: (name, fn) => {
      const list = listeners.get(name) || []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    },
    effect: (fn) => { const stop = fn(); effects.push(typeof stop === 'function' ? stop : () => {}) },
    inject: () => {},
    get: () => undefined,
  }
  return { ctx, calls, effects, listeners }
}

test('Slice 2 gating: host role starts gateway immediately with hostedActive=false; self-hosted/unjoined peer defers 3088', async () => {
  const index = await import(INDEX_URL)
  const { writePeerNetwork } = await import(STATE_STORE_URL)

  await withTempHome(async () => {
    const hostApp = makeApplyCtx()
    index.apply(hostApp.ctx, { role: 'host' })
    const hostGw = hostApp.calls.find((c) => c.module.name === 'dsh-zen-remote-gateway')
    assert.ok(hostGw)
    assert.equal(hostGw.config.deferStart, false)
    assert.equal(hostGw.config.hostedActive, false)
    for (const stop of hostApp.effects) stop()
  })

  await withTempHome(async (home) => {
    writePeerNetwork(path.join(home, 'zen-remote-state.json'), {
      gatewayWsUrl: 'wss://self-hosted.example.com:19393/ws',
      gatewayHttpOrigin: 'https://self-hosted.example.com:19393',
      networkId: '1122334455667788',
      joinedAt: Date.now(),
    })
    const peerSelf = makeApplyCtx()
    index.apply(peerSelf.ctx, { role: 'peer' })
    const peerGw = peerSelf.calls.find((c) => c.module.name === 'dsh-zen-remote-gateway')
    assert.ok(peerGw)
    assert.equal(peerGw.config.deferStart, true, 'self-hosted peer must leave 3088 closed by default')
    assert.equal(peerGw.config.hostedActive, false)
    for (const stop of peerSelf.effects) stop()
  })

  await withTempHome(async (home) => {
    writePeerNetwork(path.join(home, 'zen-remote-state.json'), {
      gatewayWsUrl: 'wss://self-hosted.example.com:19393/ws',
      gatewayHttpOrigin: 'https://self-hosted.example.com:19393',
      networkId: '1122334455667788',
      joinedAt: Date.now(),
    })
    const peerLan = makeApplyCtx()
    index.apply(peerLan.ctx, { role: 'peer', ingressMode: 'external', ingressPublicUrl: 'https://my-host.example.com' })
    const lanGw = peerLan.calls.find((c) => c.module.name === 'dsh-zen-remote-gateway')
    assert.ok(lanGw)
    assert.equal(lanGw.config.deferStart, false, 'explicit local ingress starts 3088 even without official gateway')
    assert.equal(lanGw.config.hostedActive, false)
    for (const stop of peerLan.effects) stop()
  })

  await withTempHome(async (home) => {
    const { OFFICIAL_PAIRING_ORIGIN } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'official-pairing-origin.js')).href)
    if (!OFFICIAL_PAIRING_ORIGIN) return
    const wsUrl = OFFICIAL_PAIRING_ORIGIN.replace(/^http/, 'ws') + '/ws'
    writePeerNetwork(path.join(home, 'zen-remote-state.json'), {
      gatewayWsUrl: wsUrl,
      gatewayHttpOrigin: OFFICIAL_PAIRING_ORIGIN,
      networkId: '1122334455667788',
      joinedAt: Date.now(),
    })
    const peerOfficial = makeApplyCtx()
    index.apply(peerOfficial.ctx, { role: 'peer' })
    const offGw = peerOfficial.calls.find((c) => c.module.name === 'dsh-zen-remote-gateway')
    assert.ok(offGw)
    assert.equal(offGw.config.deferStart, false)
    assert.equal(offGw.config.hostedActive, true)
    for (const stop of peerOfficial.effects) stop()
  })
})

test('Slice 2 gating: lan-gate.mjs defers spawn when deferStart=true, spawns hosted on ensureStarted, and stops cleanly', async () => {
  const lanGate = await import(LAN_GATE_URL)
  const spawned = []
  let terminateCount = 0
  let ctrl = null
  const effects = []
  const ctx = {
    get: () => undefined,
    webServer: { port: 3080, host: '127.0.0.1', protocol: 'http:' },
    connection: {},
    subprocess: {
      resolveExecutable: async () => process.execPath,
      spawn: (opts) => {
        spawned.push(opts)
        return {
          done: new Promise(() => {}),
          terminate: () => { terminateCount += 1 },
        }
      },
    },
    effect: (fn) => { const stop = fn(); if (typeof stop === 'function') effects.push(stop) },
  }
  const cfg = { role: 'peer', port: 3088, host: '127.0.0.1', relaySecret: 'rsec' }
  Object.defineProperty(cfg, 'deferStart', { value: true, enumerable: false })
  Object.defineProperty(cfg, 'hostedActive', { value: false, enumerable: false })
  Object.defineProperty(cfg, 'hostedSecret', { value: 'hsec', enumerable: false })
  Object.defineProperty(cfg, 'onGatewayControl', { value: (c) => { ctrl = c }, enumerable: false })

  lanGate.apply(ctx, cfg)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(spawned.length, 0, 'deferred start does not spawn child process on apply')
  assert.equal(ctrl.isRunning(), false)

  ctrl.ensureStarted({ hosted: true })
  const deadline = Date.now() + 2000
  while (spawned.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].env.LAN_GATE_HOSTED_SECRET, 'hsec')
  assert.equal(ctrl.isRunning(), true)

  ctrl.stop()
  assert.equal(terminateCount, 1)
  assert.equal(ctrl.isRunning(), false)
  for (const stop of effects) stop()
})

test('Slice 2 gating: HostedPwaManager skips non-official gatewayOrigin when allowedGatewayOrigin is set', async () => {
  const { HostedPwaManager } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'manager.js')).href)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  await withTempHome(async (home) => {
    let fetched = 0
    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({
        gatewayOrigin: 'https://self-hosted.example.com',
        networkId: '1122334455667788aabbccddeeff0011',
        relayId: 'edge-1',
        generation: 1,
      }),
      getLocalGatewayPort: () => 3088,
      getHostedSecret: () => 'sec',
      allowedGatewayOrigin: 'https://official.example.test',
      fetchImpl: async () => {
        fetched += 1
        throw new Error('must not fetch self-hosted origin')
      },
    })
    const out = await mgr.syncOnce()
    assert.equal(out, null)
    assert.equal(fetched, 0)
  })
})
