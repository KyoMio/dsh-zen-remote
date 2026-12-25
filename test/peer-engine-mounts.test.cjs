'use strict'

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { createPeerMountLifecycle } = require('../lib/peer/engine-mounts.js')
const { generatePeerIdentity } = require('../lib/peer/crypto.js')
const { writePeerNetwork, verifyOrPinPeerKey } = require('../lib/state-store.js')

function makeTempStateFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-mounts-test-'))
  return {
    dir,
    stateFile: path.join(dir, 'state.json'),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    },
  }
}

function makeFakeRelayPool(maxServersCap = 4) {
  const mounted = new Map()
  const unmountCalls = []
  const renameCalls = []
  return {
    mounted,
    unmountCalls,
    renameCalls,
    maxServers: () => maxServersCap,
    mountVirtual(entry) {
      mounted.set(entry.entryId, entry)
      return {
        entryId: entry.entryId,
        serverId: entry.serverId,
        displayName: entry.serverName,
      }
    },
    unmountVirtual(entryId, opts) {
      mounted.delete(entryId)
      unmountCalls.push({ entryId, opts })
    },
    updateVirtualName(entryId, name) {
      renameCalls.push({ entryId, name })
      const existing = mounted.get(entryId)
      if (existing) existing.serverName = name
    },
  }
}

describe('createPeerMountLifecycle', () => {
  test('mounts eligible peers up to relayPool.maxServers() and skips ineligible or null-fetch peers', () => {
    const tmp = makeTempStateFile()
    try {
      const pool = makeFakeRelayPool(2)
      const members = new Map([
        ['aaaa0001', { nodeId: 'aaaa0001', name: 'Alpha', state: 'eligible', mounted: false }],
        ['aaaa0002', { nodeId: 'aaaa0002', name: 'Mismatch', state: 'identity-mismatch', mounted: false }],
        ['aaaa0003', { nodeId: 'aaaa0003', name: 'Disabled', state: 'disabled', mounted: false }],
        ['aaaa0004', { nodeId: 'aaaa0004', name: 'Beta', state: 'eligible', mounted: false }],
        ['aaaa0005', { nodeId: 'aaaa0005', name: 'Gamma', state: 'eligible', mounted: false }],
      ])
      const logs = []
      const lifecycle = createPeerMountLifecycle({
        stateFile: tmp.stateFile,
        selfNodeId: '00000000',
        relayPool: pool,
        getMembers: () => members,
        createFetchForPeer: (nodeId) => (nodeId === 'aaaa0004' ? null : async () => new Response('ok')),
        isStopped: () => false,
        getGatewayState: () => 'authorized',
        log: (line) => logs.push(line),
      })

      lifecycle.refreshMounts()
      assert.equal(lifecycle.mountCount(), 2)
      assert.equal(members.get('aaaa0001').mounted, true)
      assert.equal(members.get('aaaa0002').mounted, false)
      assert.equal(members.get('aaaa0003').mounted, false)
      assert.equal(members.get('aaaa0004').mounted, false)
      assert.equal(members.get('aaaa0005').mounted, true)

      // Adding another eligible peer beyond the cap should stay unmounted
      const extra = { nodeId: 'aaaa0006', name: 'Delta', state: 'eligible', mounted: false }
      members.set(extra.nodeId, extra)
      lifecycle.mountPeer(extra)
      assert.equal(extra.mounted, false)
      assert.equal(lifecycle.mountCount(), 2)
      assert.ok(logs.some((l) => l.includes('mount cap 2 reached')))
    } finally {
      tmp.cleanup()
    }
  })

  test('refreshMounts is a no-op when stopped or gateway is not authorized', () => {
    const tmp = makeTempStateFile()
    try {
      const pool = makeFakeRelayPool(4)
      const members = new Map([
        ['bbbb0001', { nodeId: 'bbbb0001', name: 'Peer1', state: 'eligible', mounted: false }],
      ])
      let stopped = false
      let gwState = 'connecting'
      const lifecycle = createPeerMountLifecycle({
        stateFile: tmp.stateFile,
        selfNodeId: '00000000',
        relayPool: pool,
        getMembers: () => members,
        createFetchForPeer: () => async () => new Response('ok'),
        isStopped: () => stopped,
        getGatewayState: () => gwState,
        log: () => {},
      })

      lifecycle.refreshMounts()
      assert.equal(lifecycle.mountCount(), 0)

      gwState = 'authorized'
      stopped = true
      lifecycle.refreshMounts()
      assert.equal(lifecycle.mountCount(), 0)

      stopped = false
      lifecycle.refreshMounts()
      assert.equal(lifecycle.mountCount(), 1)
    } finally {
      tmp.cleanup()
    }
  })

  test('transient unmount preserves offline name up to 64-entry FIFO cap; permanent unmount and clearOfflinePeers clean up', () => {
    const tmp = makeTempStateFile()
    try {
      const pool = makeFakeRelayPool(100)
      const members = new Map()
      const lifecycle = createPeerMountLifecycle({
        stateFile: tmp.stateFile,
        selfNodeId: '00000000',
        relayPool: pool,
        getMembers: () => members,
        createFetchForPeer: () => async () => new Response('ok'),
        isStopped: () => false,
        getGatewayState: () => 'authorized',
        log: () => {},
      })

      const peerA = { nodeId: 'cccc0001', name: 'Peer A', state: 'eligible', mounted: false }
      members.set(peerA.nodeId, peerA)
      lifecycle.mountPeer(peerA)
      lifecycle.updateMountedName(peerA.nodeId, 'Peer A Renamed')
      assert.deepEqual(pool.renameCalls, [{ entryId: 'cccc0001', name: 'Peer A Renamed' }])

      // Transient unmount removes from members map on caller side and records offline peer
      lifecycle.unmountPeer(peerA, true)
      members.delete(peerA.nodeId)
      assert.equal(peerA.mounted, false)
      assert.deepEqual(pool.unmountCalls[0], { entryId: 'cccc0001', opts: { transient: true } })
      assert.deepEqual(lifecycle.offlinePeers(), [{ nodeId: 'cccc0001', name: 'Peer A' }])

      // Permanent unmount of an already-unmounted transient peer still calls unmountVirtual without transient flag
      lifecycle.unmountPeer(peerA, false)
      assert.deepEqual(pool.unmountCalls[1], { entryId: 'cccc0001', opts: undefined })
      assert.deepEqual(lifecycle.offlinePeers(), [])

      // Verify 64-entry FIFO cap on offlinePeerNames
      for (let i = 0; i < 66; i += 1) {
        const nodeId = `dd${String(i).padStart(6, '0')}`
        const m = { nodeId, name: `Node ${i}`, state: 'eligible', mounted: false }
        lifecycle.unmountPeer(m, true)
      }
      const offline = lifecycle.offlinePeers()
      assert.equal(offline.length, 64)
      assert.equal(offline[0].nodeId, 'dd000002')
      assert.equal(offline[63].nodeId, 'dd000065')

      // clearOfflinePeers(true) unmounts all tracked offline peers from relayPool
      const beforeCount = pool.unmountCalls.length
      lifecycle.clearOfflinePeers(true)
      assert.equal(pool.unmountCalls.length - beforeCount, 64)
      assert.deepEqual(lifecycle.offlinePeers(), [])
    } finally {
      tmp.cleanup()
    }
  })

  test('offlinePeers merges pinned peers from stateFile while excluding self, online, disabled, and revoked states', () => {
    const tmp = makeTempStateFile()
    try {
      const selfId = generatePeerIdentity()
      const onlineId = generatePeerIdentity()
      const disabledId = generatePeerIdentity()
      const pinnedOfflineId = generatePeerIdentity()
      const transientOfflineId = generatePeerIdentity()

      writePeerNetwork(tmp.stateFile, {
        networkId: '0123456789abcdef',
        gatewayWsUrl: 'wss://gw.example.com/peer/v1/ws',
        gatewayHttpOrigin: 'https://gw.example.com',
        joinedAt: 1_700_000_000_000,
        disabledNodes: [disabledId.nodeId],
      })
      assert.equal(verifyOrPinPeerKey(tmp.stateFile, selfId.nodeId, selfId.publicKeyHex).ok, true)
      assert.equal(verifyOrPinPeerKey(tmp.stateFile, onlineId.nodeId, onlineId.publicKeyHex).ok, true)
      assert.equal(verifyOrPinPeerKey(tmp.stateFile, disabledId.nodeId, disabledId.publicKeyHex).ok, true)
      assert.equal(verifyOrPinPeerKey(tmp.stateFile, pinnedOfflineId.nodeId, pinnedOfflineId.publicKeyHex).ok, true)
      assert.equal(verifyOrPinPeerKey(tmp.stateFile, transientOfflineId.nodeId, transientOfflineId.publicKeyHex).ok, true)

      const pool = makeFakeRelayPool(4)
      const members = new Map([
        [onlineId.nodeId, { nodeId: onlineId.nodeId, name: 'Online', state: 'eligible', mounted: true }],
      ])
      let gwState = 'authorized'
      const lifecycle = createPeerMountLifecycle({
        stateFile: tmp.stateFile,
        selfNodeId: selfId.nodeId,
        relayPool: pool,
        getMembers: () => members,
        createFetchForPeer: () => async () => new Response('ok'),
        isStopped: () => false,
        getGatewayState: () => gwState,
        log: () => {},
      })

      lifecycle.unmountPeer({ nodeId: transientOfflineId.nodeId, name: 'Transient Name', state: 'eligible', mounted: true }, true)

      const offline = lifecycle.offlinePeers()
      assert.deepEqual(offline, [
        { nodeId: transientOfflineId.nodeId, name: 'Transient Name' },
        { nodeId: pinnedOfflineId.nodeId, name: '' },
      ])

      gwState = 'revoked'
      assert.deepEqual(lifecycle.offlinePeers(), [])
    } finally {
      tmp.cleanup()
    }
  })
})
