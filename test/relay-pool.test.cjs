/* dsh-zen-remote · relay-pool (src/relay-pool.ts → lib/relay-pool.js)
 *
 * MS-2: up to 8 RelayClient instances over the paired-servers list in the
 * state file, plus the display-name numbering for the merged sidebar. The
 * tests drive the BUILT lib/relay-pool.js with an INJECTED client factory
 (`createClient`), so no socket ever opens: the fakes answer handshakes from
 * a table the test controls, and the pool's real disk behavior (handshake
 * persistence, dedupe removal, unpair) is asserted against a real state file
 * under os.tmpdir().
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createCleanupStack } = require('./helpers/cleanup.cjs')

const MODULE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'relay-pool.js')).href

let mod
test.before(async () => {
  mod = await import(MODULE_URL)
})

function tempStateFile(tOrCleanup) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-relay-pool-'))
  if (typeof tOrCleanup?.rmTempDir === 'function') {
    tOrCleanup.rmTempDir(dir)
  } else {
    tOrCleanup.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  }
  return path.join(dir, 'zen-remote-state.json')
}

/** Let the pool's fire-and-forget connect() promises settle. */
async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

/**
 * A fake createRelayClient: credentials are read through the same getters the
 * real client uses; the handshake answers from `env` keyed `url|token` (a
 * miss means transport failure → offline). Every created client is recorded.
 */
function makeFakeClientFactory(env) {
  const created = []
  const factory = (options) => {
    const client = {
      options,
      state: 'unpaired',
      handshakeInfo: undefined,
      lastError: undefined,
      nextRetryAt: null,
      compat: undefined,
      deviceNameSyncing: false,
      stopped: false,
      credentialsChangedCalls: 0,
      deviceNames: [],
      listeners: new Set(),
      subscribe(listener) {
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
      },
      notify() {
        for (const listener of [...this.listeners]) listener(this.state)
      },
      async connect() {
        if (this.stopped) throw new Error('stopped')
        const url = this.options.getServerUrl()
        const token = this.options.getToken()
        const answer = env.get(`${url}|${token}`)
        if (answer === undefined) {
          this.state = 'offline'
          this.lastError = 'offline'
          this.notify()
          throw new Error('offline')
        }
        this.handshakeInfo = {
          relayProtocol: 1,
          serverId: answer.serverId,
          serverName: answer.serverName,
          dshVersion: 'test',
          fingerprints: {},
        }
        this.state = 'online'
        this.notify()
        return this.handshakeInfo
      },
      reconnect() {
        if (this.state !== 'offline' || this.stopped) return false
        void this.connect().catch(() => {})
        return true
      },
      async probeHealth() {
        return env.has(`${this.options.getServerUrl()}|${this.options.getToken()}`)
      },
      networkRestored() {
        if (this.state !== 'offline' || this.stopped) return false
        void this.connect().catch(() => {})
        return true
      },
      credentialsChanged() {
        this.credentialsChangedCalls += 1
        void this.connect().catch(() => {})
      },
      queueDeviceName(name) {
        this.deviceNames.push(name)
      },
      stop() {
        this.stopped = true
      },
    }
    created.push(client)
    return client
  }
  return { created, factory }
}

function baseOptions(stateFile, overrides = {}) {
  return {
    stateFile,
    computeOwnFingerprints: () => ({}),
    ...overrides,
  }
}

test('deriveDisplayServerNames: unique names stay bare; duplicates get -1/-2/-3 in entry order', async () => {
  const { deriveDisplayServerNames } = mod

  const unique = deriveDisplayServerNames([
    { entryId: 'a', serverName: 'home', serverUrl: 'http://10.0.0.1:3088' },
    { entryId: 'b', serverName: 'office', serverUrl: 'http://10.0.0.2:3088' },
    { entryId: 'c', serverName: '', serverUrl: 'http://10.0.0.3:3088' },
  ])
  assert.deepEqual(
    [...unique.entries()],
    [
      ['a', 'home'],
      ['b', 'office'],
      ['c', 'http://10.0.0.3:3088'],
    ],
    'an empty name falls back to the URL as its base',
  )

  const duplicated = deriveDisplayServerNames([
    { entryId: 'a', serverName: 'home', serverUrl: 'http://10.0.0.1:3088' },
    { entryId: 'b', serverName: ' home ', serverUrl: 'http://10.0.0.2:3088' },
    { entryId: 'c', serverName: 'home', serverUrl: 'http://10.0.0.3:3088' },
    { entryId: 'd', serverName: 'other', serverUrl: 'http://10.0.0.4:3088' },
  ])
  assert.deepEqual(
    [...duplicated.entries()],
    [
      ['a', 'home-1'],
      ['b', 'home-2'],
      ['c', 'home-3'],
      ['d', 'other'],
    ],
    'trimmed-equal bases count as duplicates, numbered in pairing order',
  )
})

test('deriveDisplayServerNames: fixing a duplicate removes the suffix', async () => {
  const { deriveDisplayServerNames } = mod
  const renamed = deriveDisplayServerNames([
    { entryId: 'a', serverName: 'home', serverUrl: 'http://10.0.0.1:3088' },
    { entryId: 'b', serverName: 'renamed', serverUrl: 'http://10.0.0.2:3088' },
  ])
  assert.deepEqual(
    [...renamed.entries()],
    [
      ['a', 'home'],
      ['b', 'renamed'],
    ],
    'no duplicate, no suffix',
  )
})

test('the pool migrates the legacy row client at startup and handshakes persist into the state file', async (t) => {
  const stateFile = tempStateFile(t)
  const env = new Map([['http://10.0.0.1:3088|tok-1', { serverId: 'aaa11111', serverName: 'home' }]])
  const { factory } = makeFakeClientFactory(env)
  const stateChanges = []
  const pool = mod.createRelayPool(
    baseOptions(stateFile, {
      legacySource: () => ({ serverUrl: 'http://10.0.0.1:3088', deviceToken: 'tok-1' }),
      createClient: factory,
      onStateChange: (event) => stateChanges.push(event),
    }),
  )

  await settle()
  const entries = pool.entries()
  assert.equal(entries.length, 1, 'the legacy row client became exactly one entry')
  assert.equal(entries[0].serverUrl, 'http://10.0.0.1:3088')
  assert.equal(entries[0].serverId, 'aaa11111', 'the handshake id is visible on the view')
  assert.equal(entries[0].serverName, 'home')
  assert.equal(entries[0].displayName, 'home')
  assert.equal(entries[0].client.state, 'online')
  assert.equal(typeof entries[0].createdAt, 'number')

  const onDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(onDisk.servers[0].serverId, 'aaa11111', 'the handshake was persisted')
  assert.equal(onDisk.servers[0].serverName, 'home')
  assert.ok(
    stateChanges.some((event) => event.entryId === entries[0].entryId && event.state === 'online' && event.serverId === 'aaa11111'),
    'state changes carry the entry id and server id',
  )
  pool.stop()
})

test('pair adds an entry, re-pairing the same URL reuses the entry and calls credentialsChanged', async (t) => {
  const stateFile = tempStateFile(t)
  const env = new Map([
    ['http://10.0.0.1:3088|tok-1', { serverId: 'aaa11111', serverName: 'home' }],
    ['http://10.0.0.1:3088|tok-2', { serverId: 'aaa11111', serverName: 'home' }],
    // The new address IS the same server — its handshake reports the SAME
    // serverId, which is what fires the dedupe below.
    ['https://dsh.example.com|tok-3', { serverId: 'aaa11111', serverName: 'home' }],
  ])
  const { created, factory } = makeFakeClientFactory(env)
  const removed = []
  const pool = mod.createRelayPool(
    baseOptions(stateFile, {
      createClient: factory,
      onServerRemoved: (event) => removed.push(event),
    }),
  )
  await settle()

  const first = await pool.pair({ serverUrl: 'http://10.0.0.1:3088', token: 'tok-1', deviceId: 'dev-1', deviceName: 'phone' })
  assert.equal(first.ok, true)
  assert.equal(first.replaced, false)
  await settle()
  assert.equal(pool.entries().length, 1)
  assert.equal(created.length, 1, 'one client for one entry')

  // Same URL, fresh token: the SAME client is re-credentialed, not replaced.
  const repair = await pool.pair({ serverUrl: 'http://10.0.0.1:3088/', token: 'tok-2' })
  assert.equal(repair.ok, true)
  assert.equal(repair.replaced, true)
  assert.equal(repair.entry.entryId, first.entry.entryId, 'the entry id is stable across a re-pair')
  assert.equal(created.length, 1, 'no second client was created')
  assert.equal(created[0].credentialsChangedCalls, 1, 'credentialsChanged triggered the reconnect')
  await settle()
  assert.equal(created[0].state, 'online', 'the re-paired client is online again under the new token')
  assert.equal(pool.entries().length, 1)

  // A different URL at the same server id: once ITS handshake lands, the old
  // entry loses the dedupe and is removed everywhere.
  const moved = await pool.pair({ serverUrl: 'https://dsh.example.com', token: 'tok-3' })
  assert.equal(moved.ok, true)
  assert.equal(moved.replaced, false)
  await settle()
  const entries = pool.entries()
  assert.equal(entries.length, 1, 'the stale same-server entry was removed')
  assert.equal(entries[0].entryId, moved.entry.entryId, 'the new entry survived')
  assert.equal(entries[0].serverId, 'aaa11111')
  assert.equal(created[0].stopped, true, 'the deduped client was stopped')
  assert.equal(fs.existsSync(stateFile), true)
  const onDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(onDisk.servers.length, 1, 'and gone from the state file')
  assert.deepEqual(
    removed,
    [{ entryId: first.entry.entryId, serverId: 'aaa11111', reason: 'dedupe' }],
    'the dedupe removal was announced',
  )
  pool.stop()
})

test('pair refuses an invalid URL and the limit-reached cap; getByEntryId/getByServerId locate entries', async (t) => {
  const stateFile = tempStateFile(t)
  const env = new Map()
  for (let i = 1; i <= 8; i += 1) {
    env.set(`http://10.0.0.${i}:3088|t${i}`, { serverId: String(i).repeat(8), serverName: `s${i}` })
  }
  const { factory } = makeFakeClientFactory(env)
  const pool = mod.createRelayPool(baseOptions(stateFile, { createClient: factory }))

  assert.deepEqual(await pool.pair({ serverUrl: 'nope', token: 't' }), { ok: false, code: 'invalid-url' })
  for (let i = 1; i <= 8; i += 1) {
    const result = await pool.pair({ serverUrl: `http://10.0.0.${i}:3088`, token: `t${i}` })
    assert.equal(result.ok, true)
  }
  await settle()
  assert.deepEqual(
    await pool.pair({ serverUrl: 'http://10.0.1.1:3088', token: 't9' }),
    { ok: false, code: 'limit-reached' },
  )
  assert.equal(pool.entries().length, 8)

  const target = pool.entries()[2]
  assert.equal(pool.getByEntryId(target.entryId).entryId, target.entryId)
  assert.equal(pool.getByEntryId('nonesuch'), undefined)
  const record = JSON.parse(fs.readFileSync(stateFile, 'utf8')).servers[2]
  assert.equal(record.serverId, '33333333', 'the handshake id was persisted on the record')
  assert.equal(pool.getByServerId(record.serverId).entryId, target.entryId, 'the persisted handshake id locates the entry')
  assert.equal(pool.getByServerId('ffffffff'), undefined)
  pool.stop()
})

test('unpair stops and removes one entry; unpairAll empties everything and announces each removal', async (t) => {
  const stateFile = tempStateFile(t)
  const env = new Map([
    ['http://10.0.0.1:3088|t1', { serverId: 'aaa11111', serverName: 'home' }],
    ['http://10.0.0.2:3088|t2', { serverId: 'bbb22222', serverName: 'office' }],
  ])
  const { created, factory } = makeFakeClientFactory(env)
  const removed = []
  const pool = mod.createRelayPool(
    baseOptions(stateFile, {
      legacySource: () => ({ serverUrl: 'http://10.0.0.1:3088', deviceToken: 't1' }),
      createClient: factory,
      onServerRemoved: (event) => removed.push(event),
    }),
  )
  await settle()
  await pool.pair({ serverUrl: 'http://10.0.0.2:3088', token: 't2' })
  await settle()
  assert.equal(pool.entries().length, 2)

  const officeId = pool.getByServerId('bbb22222').entryId
  assert.equal(pool.unpair(officeId), true)
  assert.equal(pool.unpair(officeId), false, 'a second unpair of the same id answers false')
  assert.equal(pool.entries().length, 1)
  assert.equal(created[1].stopped, true, 'the unpaired client was stopped')
  assert.deepEqual(
    removed,
    [{ entryId: officeId, serverId: 'bbb22222', reason: 'unpair' }],
  )
  const onDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(onDisk.servers.length, 1, 'the unpaired record is gone from disk')

  const count = pool.unpairAll()
  assert.equal(count, 1, 'the number of cleared records')
  assert.deepEqual(pool.entries(), [], 'the pool is empty')
  assert.equal(created[0].stopped, true, 'every remaining client was stopped')
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).servers.length, 0, 'the state file list is empty')
  assert.equal(removed.length, 2, 'every removal was announced')
  assert.equal(removed[1].reason, 'unpair')
  pool.stop()
})

test('queueDeviceNameAll broadcasts; reconnect and probeAndRestoreAll target offline clients', async (t) => {
  const stateFile = tempStateFile(t)
  const env = new Map([
    ['http://10.0.0.1:3088|t1', { serverId: 'aaa11111', serverName: 'home' }],
  ])
  const { created, factory } = makeFakeClientFactory(env)
  const pool = mod.createRelayPool(
    baseOptions(stateFile, {
      legacySource: () => ({ serverUrl: 'http://10.0.0.1:3088', deviceToken: 't1' }),
      createClient: factory,
    }),
  )
  await settle()
  await pool.pair({ serverUrl: 'http://10.0.0.2:3088', token: 't2' })
  await settle()

  pool.queueDeviceNameAll('desk')
  assert.deepEqual(created.map((client) => client.deviceNames), [['desk'], ['desk']], 'every client got the name')

  const offline = created.find((client) => client.state === 'offline')
  assert.ok(offline, 'the unreachable server is offline')
  const reconnected = await pool.reconnect()
  assert.equal(reconnected, true, 'an offline client accepted the reconnect')
  await settle()
  assert.equal(offline.state, 'offline', 'the fake still cannot reach it — but an attempt ran')

  const probe = await pool.probeAndRestoreAll()
  assert.deepEqual(probe, { reachable: false, reconnected: false }, 'nothing is reachable while the server is down')
  env.set('http://10.0.0.2:3088|t2', { serverId: 'bbb22222', serverName: 'office' })
  const restored = await pool.probeAndRestoreAll()
  assert.deepEqual(restored, { reachable: true, reconnected: true }, 'the probe confirms and networkRestored dials')
  await settle()
  assert.equal(offline.state, 'online')

  // reconnect(entryId) targets ONE client; an unknown id answers false.
  const onlineId = pool.entries()[0].entryId
  assert.equal(await pool.reconnect(onlineId), false, 'an online client has nothing to reconnect')
  offline.state = 'offline'
  assert.equal(await pool.reconnect(pool.entries()[1].entryId), true)
  assert.equal(await pool.reconnect('nonesuch'), false)
  pool.stop()
  assert.equal(created.every((client) => client.stopped), true, 'stop() tears every client down')
})

test('pool.maxServers(): default 8, the live getter wins, and pair() forwards the dynamic cap', async (t) => {
  const stateFile = tempStateFile(t)
  const env = new Map()
  const { factory } = makeFakeClientFactory(env)
  let configured = 8
  const pool = mod.createRelayPool(baseOptions(stateFile, {
    createClient: factory,
    getMaxServers: () => configured,
  }))

  assert.equal(pool.maxServers(), 8, 'the getter starts at the default 8')
  assert.equal(mod.MAX_PAIRED_SERVERS, 8, 'the re-exported constant stays 8')

  // Fill to 8/8 through pair() — the cap the getter reports is the cap pair
  // enforces.
  for (let i = 1; i <= 8; i += 1) {
    const url = `http://10.0.0.${i}:3088`
    env.set(`${url}|t${i}`, { serverId: String(i).padStart(8, '0'), serverName: `s${i}` })
    const result = await pool.pair({ serverUrl: url, token: `t${i}` })
    assert.equal(result.ok, true, `server ${i} fits`)
  }
  await settle()
  assert.deepEqual(
    await pool.pair({ serverUrl: 'http://10.0.1.1:3088', token: 't9' }),
    { ok: false, code: 'limit-reached' },
    'the ninth is refused at 8/8',
  )

  // The getter is LIVE (the volatile-field discipline): raising it to 16
  // without any reload lets the ninth through immediately.
  configured = 16
  assert.equal(pool.maxServers(), 16)
  env.set('http://10.0.1.1:3088|t9', { serverId: '99999999', serverName: 's9' })
  const ninth = await pool.pair({ serverUrl: 'http://10.0.1.1:3088', token: 't9' })
  assert.equal(ninth.ok, true, 'the raised cap admits the ninth server without a reload')
  await settle()
  assert.equal(pool.entries().length, 9)

  // Lowering it again re-tightens the cap for the NEXT new address.
  configured = 9
  assert.deepEqual(
    await pool.pair({ serverUrl: 'http://10.0.1.2:3088', token: 't10' }),
    { ok: false, code: 'limit-reached' },
  )
  // A re-pair of an existing address still works over the cap.
  const repair = await pool.pair({ serverUrl: 'http://10.0.0.1:3088', token: 't1' })
  assert.equal(repair.ok, true)
  assert.equal(repair.replaced, true)
  pool.stop()
})

test('pool.maxServers(): no getters at all answers the module default', async (t) => {
  const stateFile = tempStateFile(t)
  const { factory } = makeFakeClientFactory(new Map())
  const pool = mod.createRelayPool(baseOptions(stateFile, { createClient: factory }))
  assert.equal(pool.maxServers(), 8, 'the plain pool keeps the historic 8')
  pool.stop()
})

test('pool.maxServers(): the gateway cap applies only in peer mode, per the config source (PG-2)', async (t) => {
  const stateFile = tempStateFile(t)
  const { factory } = makeFakeClientFactory(new Map())
  const mk = (overrides) => {
    const pool = mod.createRelayPool(baseOptions(stateFile, { createClient: factory, ...overrides }))
    const value = pool.maxServers()
    pool.stop()
    return value
  }

  // No network cap known: the configured value answers.
  assert.equal(mk({ getMaxServers: () => 16 }), 16)

  // The gateway count includes this node; the pool reports remote capacity.
  assert.equal(mk({ getMaxServers: () => 8, getPeerNetworkCap: () => 12 }), 11, 'source default → maxPeersFromGateway - self')
  // The source getter missing behaves like default (the peer wiring always
  // passes it; the omission is a test-only composition).
  assert.equal(mk({ getPeerNetworkCap: () => 12 }), 11)

  // A user-configured cap (env/row/file): the TIGHTER of the two wins.
  assert.equal(mk({ getMaxServers: () => 16, getPeerNetworkCap: () => 12, getMaxServersSource: () => 'env' }), 11, 'configured 16 under gateway 12 → 11 remotes')
  assert.equal(mk({ getMaxServers: () => 10, getPeerNetworkCap: () => 12, getMaxServersSource: () => 'row' }), 10, 'configured 10 under gateway 12 → 10')
  assert.equal(mk({ getMaxServers: () => 20, getPeerNetworkCap: () => 4, getMaxServersSource: () => 'file' }), 3)
  assert.equal(mk({ getMaxServers: () => 8, getPeerNetworkCap: () => 1 }), 8, 'invalid network count ignored')

  // No gateway cap (peerNetwork absent → undefined): configured wins even in
  // peer mode.
  assert.equal(mk({ getMaxServers: () => 16, getPeerNetworkCap: () => undefined, getMaxServersSource: () => 'default' }), 16)

  // The cap getter is consulted per call, never snapshotted at construction.
  let configured = 8
  let gatewayCap
  const pool = mod.createRelayPool(baseOptions(stateFile, {
    createClient: factory,
    getMaxServers: () => configured,
    getPeerNetworkCap: () => gatewayCap,
    getMaxServersSource: () => 'default',
  }))
  assert.equal(pool.maxServers(), 8)
  gatewayCap = 12
  assert.equal(pool.maxServers(), 11, 'the network record arriving later changes the answer')
  configured = 5
  gatewayCap = undefined
  assert.equal(pool.maxServers(), 5, 'and falling back moves with the live getter too')
  pool.stop()
})

test('pool.pair() forwards the pool.maxServers() cap to the state store (PG-2)', async (t) => {
  const stateFile = tempStateFile(t)
  const env = new Map()
  const { factory } = makeFakeClientFactory(env)
  const pool = mod.createRelayPool(baseOptions(stateFile, {
    createClient: factory,
    getMaxServers: () => 2,
  }))
  for (let i = 1; i <= 2; i += 1) {
    env.set(`http://10.4.0.${i}:3088|t${i}`, { serverId: String(i).padStart(8, '0'), serverName: `s${i}` })
    assert.equal((await pool.pair({ serverUrl: `http://10.4.0.${i}:3088`, token: `t${i}` })).ok, true)
  }
  await settle()
  assert.deepEqual(
    await pool.pair({ serverUrl: 'http://10.4.0.3:3088', token: 't3' }),
    { ok: false, code: 'limit-reached' },
    'pair enforces the configured cap, not the constant',
  )
  const onDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(onDisk.servers.length, 2)
  pool.stop()
})

test('unmountVirtual separates transient virtual-offline from permanent virtual and unpairAll flushes', async (t) => {
  const stateFile = tempStateFile(t)
  const { factory } = makeFakeClientFactory(new Map())
  const removed = []
  const pool = mod.createRelayPool(
    baseOptions(stateFile, {
      skipPersistedServers: true,
      createClient: factory,
      onServerRemoved: (event) => removed.push(event),
    }),
  )
  pool.mountVirtual({ entryId: 'node-a', serverId: 'aaa11111', serverName: 'A', fetchImpl: globalThis.fetch })
  pool.mountVirtual({ entryId: 'node-b', serverId: 'bbb22222', serverName: 'B', fetchImpl: globalThis.fetch })
  pool.mountVirtual({ entryId: 'node-c', serverId: 'ccc33333', serverName: 'C', fetchImpl: globalThis.fetch })
  assert.equal(pool.entries().length, 3)

  assert.equal(pool.unmountVirtual('node-a', { transient: true }), true)
  assert.equal(pool.entries().some((e) => e.entryId === 'node-a'), false, 'transient unmount frees pool slot')
  assert.deepEqual(removed.at(-1), { entryId: 'node-a', serverId: 'aaa11111', reason: 'virtual-offline' })

  // Permanently retiring an already-transiently-offline virtual entry emits 'virtual'.
  assert.equal(pool.unmountVirtual('node-a'), true)
  assert.equal(pool.unmountVirtual('node-a'), false, 'second permanent unmount is false')
  assert.deepEqual(removed.at(-1), { entryId: 'node-a', serverId: 'aaa11111', reason: 'virtual' })

  // Permanent unmount directly on a live entry skips transient tracking.
  assert.equal(pool.unmountVirtual('node-b'), true)
  assert.deepEqual(removed.at(-1), { entryId: 'node-b', serverId: 'bbb22222', reason: 'virtual' })

  // Transient unmount followed by unpairAll flushes with reason 'unpair'.
  assert.equal(pool.unmountVirtual('node-c', { transient: true }), true)
  assert.deepEqual(removed.at(-1), { entryId: 'node-c', serverId: 'ccc33333', reason: 'virtual-offline' })
  pool.unpairAll()
  assert.deepEqual(removed.at(-1), { entryId: 'node-c', serverId: 'ccc33333', reason: 'unpair' })
  pool.stop()
})

test('probeAndRestoreAll probes offline clients in parallel and calls networkRestored before slow probes finish', async (t) => {
  const stateFile = tempStateFile(t)
  const env = new Map([
    ['http://10.5.0.1:3088|t1', { serverId: 'aaa11111', serverName: 'online-host' }],
  ])
  const { created, factory } = makeFakeClientFactory(env)
  const pool = mod.createRelayPool(
    baseOptions(stateFile, {
      legacySource: () => ({ serverUrl: 'http://10.5.0.1:3088', deviceToken: 't1' }),
      createClient: factory,
    }),
  )
  await settle()
  await pool.pair({ serverUrl: 'http://10.5.0.2:3088', token: 't2' })
  await pool.pair({ serverUrl: 'http://10.5.0.3:3088', token: 't3' })
  await settle()

  const [onlineClient, slowClient, fastClient] = created
  assert.equal(onlineClient.state, 'online')
  assert.equal(slowClient.state, 'offline')
  assert.equal(fastClient.state, 'offline')

  let onlineProbeCalls = 0
  onlineClient.probeHealth = async () => {
    onlineProbeCalls += 1
    return true
  }

  let slowProbeStarted = false
  let resolveSlowProbe
  let slowRestoredCalls = 0
  slowClient.probeHealth = () => {
    slowProbeStarted = true
    return new Promise((resolve) => {
      resolveSlowProbe = resolve
    })
  }
  slowClient.networkRestored = () => {
    slowRestoredCalls += 1
    return true
  }

  let fastProbeStarted = false
  let resolveFastProbe
  let fastRestoredCalls = 0
  fastClient.probeHealth = () => {
    fastProbeStarted = true
    return new Promise((resolve) => {
      resolveFastProbe = resolve
    })
  }
  fastClient.networkRestored = () => {
    fastRestoredCalls += 1
    return true
  }

  let sweepSettled = false
  const sweep = pool.probeAndRestoreAll().then((result) => {
    sweepSettled = true
    return result
  })
  await settle()

  assert.equal(onlineProbeCalls, 0, 'online entries are skipped at snapshot time')
  assert.equal(slowProbeStarted, true, 'first offline entry probe started')
  assert.equal(fastProbeStarted, true, 'second offline entry probe started concurrently before first resolved')

  resolveFastProbe(true)
  await settle()

  assert.equal(fastRestoredCalls, 1, 'healthy entry calls networkRestored immediately without waiting for slow probe')
  assert.equal(slowRestoredCalls, 0, 'slow unreachable entry has not called networkRestored')
  assert.equal(sweepSettled, false, 'probeAndRestoreAll waits for all in-flight probes to finish')

  resolveSlowProbe(false)
  const outcome = await sweep
  assert.deepEqual(outcome, { reachable: true, reconnected: true })
  assert.equal(slowRestoredCalls, 0)
  assert.equal(fastRestoredCalls, 1)
  pool.stop()
})

test('probeAndRestoreAll caps concurrent probes at 8 and tolerates concurrent unmount mid-probe', async (t) => {
  const stateFile = tempStateFile(t)
  const { created, factory } = makeFakeClientFactory(new Map())
  const pool = mod.createRelayPool(
    baseOptions(stateFile, {
      skipPersistedServers: true,
      createClient: factory,
    }),
  )

  const totalEntries = 12
  for (let i = 0; i < totalEntries; i += 1) {
    pool.mountVirtual({
      entryId: `peer-${i}`,
      serverId: String(i).padStart(8, '0'),
      serverName: `peer-${i}`,
      fetchImpl: globalThis.fetch,
    })
  }
  await settle()
  assert.equal(created.length, totalEntries)
  assert.equal(created.every((client) => client.state === 'offline'), true)

  let inFlight = 0
  let maxInFlight = 0
  const started = []
  const resolvers = new Map()
  const restored = []

  created.forEach((client, index) => {
    const id = `peer-${index}`
    client.probeHealth = () => {
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      started.push(id)
      return new Promise((resolve) => {
        resolvers.set(id, (ok) => {
          inFlight -= 1
          resolve(ok)
        })
      })
    }
    const baseRestore = client.networkRestored.bind(client)
    client.networkRestored = () => {
      const ok = baseRestore()
      if (ok) restored.push(id)
      return ok
    }
  })

  const sweep = pool.probeAndRestoreAll()
  await settle()

  assert.equal(inFlight, 8, 'initial wave fills the 8-worker concurrency limit')
  assert.equal(maxInFlight, 8, 'in-flight probes never exceed 8')
  assert.equal(started.length, 8)

  // Unmount one in-flight entry mid-probe; stop() marks it stopped so networkRestored() returns false.
  assert.equal(pool.unmountVirtual('peer-2'), true)

  // Resolve the first wave of 8 probes: even indices reachable, odd indices unreachable.
  for (let i = 0; i < 8; i += 1) {
    resolvers.get(`peer-${i}`)(i % 2 === 0)
  }
  await settle()

  assert.equal(maxInFlight, 8, 'second wave stays within the 8-worker concurrency limit')
  assert.equal(inFlight, 4, 'remaining 4 entries are now in flight')
  assert.equal(started.length, totalEntries, 'all 12 offline entries have been dispatched')
  assert.deepEqual(
    restored.slice().sort(),
    ['peer-0', 'peer-4', 'peer-6'],
    'reachable wave-1 entries restored immediately while stopped peer-2 was ignored',
  )

  for (let i = 8; i < totalEntries; i += 1) {
    resolvers.get(`peer-${i}`)(i % 2 === 0)
  }
  const outcome = await sweep
  assert.equal(inFlight, 0)
  assert.equal(maxInFlight, 8)
  assert.deepEqual(outcome, { reachable: true, reconnected: true })
  assert.deepEqual(
    restored.slice().sort(),
    ['peer-0', 'peer-10', 'peer-4', 'peer-6', 'peer-8'],
    'every non-stopped reachable entry called networkRestored',
  )
  pool.stop()
})

async function makeOfflinePairedPool(t, count) {
  const stateFile = tempStateFile(t)
  const env = new Map()
  const { created, factory } = makeFakeClientFactory(env)
  const pool = mod.createRelayPool(
    baseOptions(stateFile, {
      createClient: factory,
      getMaxServers: () => count,
    }),
  )
  for (let i = 1; i <= count; i += 1) {
    const result = await pool.pair({ serverUrl: `http://10.6.0.${i}:3088`, token: `t${i}` })
    assert.equal(result.ok, true, `server ${i} paired`)
  }
  await settle()
  assert.equal(pool.entries().length, count)
  assert.equal(created.length, count)
  assert.equal(created.every((client) => client.state === 'offline'), true)
  return { pool, created, env }
}

function installWaveOneDeferredProbes(clients) {
  const calls = clients.map(() => 0)
  const restoreCalls = clients.map(() => 0)
  const resolvers = new Map()
  clients.forEach((client, index) => {
    const baseRestore = client.networkRestored.bind(client)
    client.networkRestored = () => {
      restoreCalls[index] += 1
      return baseRestore()
    }
    if (index < 8) {
      client.probeHealth = () => {
        calls[index] += 1
        return new Promise((resolve) => {
          resolvers.set(index, (ok) => resolve(ok))
        })
      }
    } else {
      client.probeHealth = () => {
        calls[index] += 1
        return Promise.resolve(false)
      }
    }
  })
  const resolve = (index, ok) => {
    const resolver = resolvers.get(index)
    assert.ok(resolver, `wave-1 probe ${index} is in flight`)
    resolvers.delete(index)
    resolver(ok)
  }
  return { calls, restoreCalls, resolve }
}

test('probeAndRestoreAll skips a queued wave-2 entry that is unpaired before its turn', async (t) => {
  const { pool, created } = await makeOfflinePairedPool(t, 9)
  const probes = installWaveOneDeferredProbes(created)

  const sweep = pool.probeAndRestoreAll()
  await settle()
  assert.deepEqual(probes.calls.slice(0, 8), [1, 1, 1, 1, 1, 1, 1, 1], 'wave 1 fills the 8 workers')
  assert.equal(probes.calls[8], 0, 'the ninth entry waits behind the 8-worker cap')

  const queued = pool.entries()[8]
  assert.equal(pool.unpair(queued.entryId), true)
  for (let i = 0; i < 8; i += 1) probes.resolve(i, false)

  const outcome = await sweep
  assert.deepEqual(outcome, { reachable: false, reconnected: false })
  assert.equal(probes.calls[8], 0, 'a wave-2 entry removed while queued is never probed')
  assert.equal(created[8].stopped, true)
  pool.stop()
})

test('probeAndRestoreAll skips a queued wave-2 entry that recovered to online before its turn', async (t) => {
  const { pool, created, env } = await makeOfflinePairedPool(t, 9)
  const probes = installWaveOneDeferredProbes(created)

  const sweep = pool.probeAndRestoreAll()
  await settle()
  assert.deepEqual(probes.calls.slice(0, 8), [1, 1, 1, 1, 1, 1, 1, 1], 'wave 1 fills the 8 workers')
  assert.equal(probes.calls[8], 0, 'the ninth entry waits behind the 8-worker cap')

  env.set('http://10.6.0.9:3088|t9', { serverId: '99999999', serverName: 's9' })
  await created[8].connect()
  assert.equal(created[8].state, 'online')
  for (let i = 0; i < 8; i += 1) probes.resolve(i, false)

  const outcome = await sweep
  assert.deepEqual(outcome, { reachable: false, reconnected: false })
  assert.equal(probes.calls[8], 0, 'a wave-2 entry already online when its turn comes is never probed')
  pool.stop()
})

test('probeAndRestoreAll ignores a wave-1 entry removed mid-probe even when its probe resolves true', async (t) => {
  const { pool, created } = await makeOfflinePairedPool(t, 9)
  const probes = installWaveOneDeferredProbes(created)

  const sweep = pool.probeAndRestoreAll()
  await settle()
  assert.deepEqual(probes.calls.slice(0, 8), [1, 1, 1, 1, 1, 1, 1, 1], 'wave 1 fills the 8 workers')
  assert.equal(probes.calls[8], 0, 'the ninth entry waits behind the 8-worker cap')

  const removed = pool.entries()[0]
  assert.equal(pool.unpair(removed.entryId), true)
  probes.resolve(0, true)
  for (let i = 1; i < 8; i += 1) probes.resolve(i, false)

  const outcome = await sweep
  assert.deepEqual(outcome, { reachable: false, reconnected: false }, 'the removed entry must not mark reachable')
  assert.equal(probes.calls[0], 1)
  assert.equal(probes.calls[8], 1, 'the queued wave-2 entry was still probed and failed')
  assert.equal(probes.restoreCalls[0], 0, 'the removed entry never calls networkRestored')
  assert.equal(probes.restoreCalls.slice(1).every((count) => count === 0), true)
  pool.stop()
})

test('probeAndRestoreAll ignores a probe whose entry recovered online mid-probe', async (t) => {
  const { pool, created, env } = await makeOfflinePairedPool(t, 1)
  const client = created[0]
  let probeCalls = 0
  let resolveProbe
  client.probeHealth = () => {
    probeCalls += 1
    return new Promise((resolve) => {
      resolveProbe = resolve
    })
  }
  let restoreCalls = 0
  client.networkRestored = () => {
    restoreCalls += 1
    return true
  }

  const sweep = pool.probeAndRestoreAll()
  await settle()
  assert.equal(probeCalls, 1)

  env.set('http://10.6.0.1:3088|t1', { serverId: '11111111', serverName: 's1' })
  await client.connect()
  assert.equal(client.state, 'online')
  resolveProbe(true)

  assert.deepEqual(await sweep, { reachable: false, reconnected: false })
  assert.equal(restoreCalls, 0, 'an entry already online when its probe resolves is not restored again')
  pool.stop()
})

test('probeAndRestoreAll ignores a stale probe after a same-URL re-pair with new credentials', async (t) => {
  const { pool, created } = await makeOfflinePairedPool(t, 1)
  const client = created[0]
  let resolveProbe
  client.probeHealth = () =>
    new Promise((resolve) => {
      resolveProbe = resolve
    })
  let restoreCalls = 0
  client.networkRestored = () => {
    restoreCalls += 1
    return true
  }

  const sweep = pool.probeAndRestoreAll()
  await settle()
  const repair = await pool.pair({ serverUrl: 'http://10.6.0.1:3088', token: 't-new' })
  assert.equal(repair.ok, true)
  assert.equal(repair.replaced, true)
  assert.equal(created.length, 1, 'same-URL re-pair reuses the entry and its client')
  await settle()
  assert.equal(client.state, 'offline', 'the new credentials still cannot reach the server')

  resolveProbe(true)
  assert.deepEqual(await sweep, { reachable: false, reconnected: false }, 'the old-credential probe must not mark reachable')
  assert.equal(restoreCalls, 0, 'the old-credential probe must not restore the new credentials')
  pool.stop()
})

test('overlapping probeAndRestoreAll calls share one pool-wide 8-probe concurrency cap', async (t) => {
  const { pool, created } = await makeOfflinePairedPool(t, 16)
  let inFlight = 0
  let maxInFlight = 0
  let totalCalls = 0
  const pending = []
  created.forEach((client) => {
    client.probeHealth = () => {
      inFlight += 1
      totalCalls += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      return new Promise((resolve) => {
        pending.push((ok) => {
          inFlight -= 1
          resolve(ok)
        })
      })
    }
  })

  const first = pool.probeAndRestoreAll()
  const second = pool.probeAndRestoreAll()
  await settle()

  for (let wave = 0; wave < 4; wave += 1) {
    assert.equal(totalCalls, 8 * (wave + 1))
    assert.equal(inFlight, 8, 'both sweeps together keep exactly 8 probes in flight')
    assert.equal(maxInFlight, 8, 'global in-flight probes never exceed 8')
    const batch = pending.splice(0)
    assert.equal(batch.length, 8)
    for (const resolve of batch) resolve(false)
    await settle()
  }

  assert.equal(totalCalls, 32, 'both sweeps probed all 16 offline entries')
  assert.equal(maxInFlight, 8)
  const outcomes = await Promise.all([first, second])
  assert.deepEqual(outcomes, [
    { reachable: false, reconnected: false },
    { reachable: false, reconnected: false },
  ])
  pool.stop()
})

test('pool.stop() wakes queued probe waiters before in-flight probes settle', async (t) => {
  const { pool, created } = await makeOfflinePairedPool(t, 9)
  const probes = installWaveOneDeferredProbes(created)

  const first = pool.probeAndRestoreAll()
  await settle()
  assert.deepEqual(probes.calls.slice(0, 8), [1, 1, 1, 1, 1, 1, 1, 1], 'the first sweep occupies all 8 slots')
  assert.equal(probes.calls[8], 0)

  let secondSettled = false
  const second = pool.probeAndRestoreAll().then((result) => {
    secondSettled = true
    return result
  })
  await settle()
  assert.equal(secondSettled, false, 'the second sweep waits behind the occupied slots')
  assert.equal(probes.calls[8], 0, 'no queued entry was probed while waiting')

  pool.stop()
  await settle()
  assert.equal(secondSettled, true, 'stop() resolves queued waiters before the in-flight probes settle')
  assert.deepEqual(await second, { reachable: false, reconnected: false })

  for (let i = 0; i < 8; i += 1) probes.resolve(i, true)
  const firstOutcome = await first
  assert.deepEqual(firstOutcome, { reachable: false, reconnected: false }, 'stopped in-flight entries never mark reachable')
  assert.equal(probes.restoreCalls.every((count) => count === 0), true, 'no networkRestored() is called after stop()')
})

test('probeAndRestoreAll re-probes with new credentials after a same-URL re-pair', async (t) => {
  const cleanup = createCleanupStack(t)
  const stateFile = tempStateFile(cleanup)
  const requests = []
  const pendingPings = []
  const fetchImpl = async (url, init) => {
    const pathname = new URL(String(url)).pathname
    const token = init?.headers?.authorization?.replace(/^Bearer /, '')
    requests.push({ pathname, token })
    if (pathname.endsWith('/v1/handshake')) throw new TypeError('offline')
    if (pathname.endsWith('/ping')) {
      return new Promise((resolve) => {
        pendingPings.push({ token, resolve })
      })
    }
    throw new Error(`unexpected request ${pathname}`)
  }
  const pool = mod.createRelayPool({
    stateFile,
    computeOwnFingerprints: () => ({}),
    fetchImpl,
    requestTimeoutMs: 5_000,
    infoRefreshMs: 0,
  })
  cleanup.add(() => pool.stop())

  const paired = await pool.pair({ serverUrl: 'http://10.7.0.1:3088', token: 'tok-old' })
  assert.equal(paired.ok, true)
  await settle()
  assert.equal(pool.entries()[0].client.state, 'offline')

  const firstSweep = pool.probeAndRestoreAll()
  await settle()
  assert.deepEqual(
    requests.filter((entry) => entry.pathname.endsWith('/ping')).map((entry) => entry.token),
    ['tok-old'],
    'the first sweep sends one /ping with the old credentials',
  )
  const staleProbe = pool.entries()[0].client.probeHealth()

  const repair = await pool.pair({ serverUrl: 'http://10.7.0.1:3088', token: 'tok-new' })
  assert.equal(repair.ok, true)
  assert.equal(repair.replaced, true)
  await settle()
  assert.equal(pool.entries().length, 1)
  assert.equal(pool.entries()[0].client.state, 'offline', 'the new credentials still fail their handshake')

  const secondSweep = pool.probeAndRestoreAll()
  await settle()
  const pings = requests.filter((entry) => entry.pathname.endsWith('/ping'))
  const oldPing = pendingPings.find((entry) => entry.token === 'tok-old')
  const newPing = pendingPings.find((entry) => entry.token === 'tok-new')

  if (oldPing !== undefined) oldPing.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))
  if (newPing !== undefined) newPing.resolve(new Response(JSON.stringify({ ok: false }), { status: 503 }))
  const [firstOutcome, secondOutcome] = await Promise.all([firstSweep, secondSweep])

  assert.deepEqual(
    pings.map((entry) => entry.token),
    ['tok-old', 'tok-new'],
    'the new credentials send their own /ping instead of reusing the old in-flight probe',
  )
  assert.ok(oldPing, 'the old /ping was in flight')
  assert.ok(newPing, 'the new /ping was in flight')
  assert.deepEqual(firstOutcome, { reachable: false, reconnected: false }, 'the stale old-credential probe is ignored')
  assert.deepEqual(secondOutcome, { reachable: false, reconnected: false }, 'the failing new-credential probe is not reachable')
  assert.equal(await staleProbe, false, 'an old-epoch /ping resolves false even when its response was successful')
})
