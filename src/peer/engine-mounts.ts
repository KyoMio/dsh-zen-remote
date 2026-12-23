import type { RelayPool, RelayPoolEntryView } from '../relay-pool.js'
import { readPeerNetwork, readPinnedPeers } from '../state-store.js'

export type EngineMountMemberState = 'eligible' | 'identity-mismatch' | 'disabled'

export interface EngineMountMember {
  nodeId: string
  name: string
  state: EngineMountMemberState
  mounted: boolean
}

export interface PeerOfflineRecord {
  nodeId: string
  name: string
}

export interface PeerMountLifecycleDeps {
  stateFile: string
  selfNodeId: string
  relayPool: RelayPool
  getMembers: () => ReadonlyMap<string, EngineMountMember>
  createFetchForPeer: (nodeId: string) => typeof fetch | null
  isStopped: () => boolean
  getGatewayState: () => string
  log: (line: string) => void
}

export interface PeerMountLifecycle {
  mountCount(): number
  mountPeer(member: EngineMountMember): void
  refreshMounts(): void
  unmountPeer(member: EngineMountMember, transient?: boolean): void
  deleteOfflinePeer(nodeId: string): boolean
  clearOfflinePeers(unmountFromPool: boolean): void
  updateMountedName(nodeId: string, name: string): void
  offlinePeers(): readonly PeerOfflineRecord[]
}

const MAX_OFFLINE_PEER_NAMES = 64

export function createPeerMountLifecycle(deps: PeerMountLifecycleDeps): PeerMountLifecycle {
  const offlinePeerNames = new Map<string, string>()

  const mountCount = (): number => {
    let count = 0
    for (const member of deps.getMembers().values()) {
      if (member.mounted) count += 1
    }
    return count
  }

  const mountPeer = (member: EngineMountMember): void => {
    if (member.mounted) return
    const fetchFn = deps.createFetchForPeer(member.nodeId)
    if (fetchFn === null) return
    const cap = deps.relayPool.maxServers()
    if (mountCount() >= cap) {
      deps.log(`peer engine: mount cap ${cap} reached, ${member.nodeId} stays unmounted`)
      return
    }
    const entry: RelayPoolEntryView = deps.relayPool.mountVirtual({
      entryId: member.nodeId,
      serverId: member.nodeId,
      serverName: member.name,
      fetchImpl: (fetchFn as unknown) as typeof fetch,
    })
    member.mounted = true
    deps.log(`peer engine: mounted virtual server for ${member.nodeId} (${entry.displayName})`)
  }

  const refreshMounts = (): void => {
    if (deps.isStopped() || deps.getGatewayState() !== 'authorized') return
    for (const member of deps.getMembers().values()) {
      if (mountCount() >= deps.relayPool.maxServers()) break
      if (member.state === 'eligible') mountPeer(member)
    }
  }

  const unmountPeer = (member: EngineMountMember, transient = false): void => {
    const hadOffline = !transient && offlinePeerNames.delete(member.nodeId)
    if (member.mounted || hadOffline) {
      member.mounted = false
      deps.relayPool.unmountVirtual(member.nodeId, transient ? { transient: true } : undefined)
    }
    if (transient) {
      offlinePeerNames.delete(member.nodeId)
      offlinePeerNames.set(member.nodeId, member.name)
      if (offlinePeerNames.size > MAX_OFFLINE_PEER_NAMES) {
        const oldest = offlinePeerNames.keys().next()
        if (oldest.done !== true) offlinePeerNames.delete(oldest.value)
      }
    }
  }

  const deleteOfflinePeer = (nodeId: string): boolean => offlinePeerNames.delete(nodeId)

  const clearOfflinePeers = (unmountFromPool: boolean): void => {
    if (unmountFromPool) {
      for (const id of [...offlinePeerNames.keys()]) {
        deps.relayPool.unmountVirtual(id)
      }
    }
    offlinePeerNames.clear()
  }

  const updateMountedName = (nodeId: string, name: string): void => {
    deps.relayPool.updateVirtualName(nodeId, name)
  }

  const offlinePeers = (): readonly PeerOfflineRecord[] => {
    const gwState = deps.getGatewayState()
    if (deps.isStopped() || gwState === 'unconfigured' || gwState === 'revoked') return []
    const members = deps.getMembers()
    const result: PeerOfflineRecord[] = []
    const seen = new Set<string>()
    for (const [nodeId, name] of offlinePeerNames) {
      if (members.has(nodeId)) continue
      seen.add(nodeId)
      result.push({ nodeId, name })
    }
    const net = readPeerNetwork(deps.stateFile)
    const disabled = new Set(net?.disabledNodes ?? [])
    const pinned = readPinnedPeers(deps.stateFile)
    for (const nodeId of Object.keys(pinned)) {
      if (nodeId === deps.selfNodeId || members.has(nodeId) || disabled.has(nodeId) || seen.has(nodeId)) continue
      seen.add(nodeId)
      result.push({ nodeId, name: '' })
    }
    return result
  }

  return {
    mountCount,
    mountPeer,
    refreshMounts,
    unmountPeer,
    deleteOfflinePeer,
    clearOfflinePeers,
    updateMountedName,
    offlinePeers,
  }
}
