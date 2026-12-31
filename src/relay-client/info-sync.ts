import type { ServerPluginEntry } from '../plugin-bridge.js'
import { isPlainObject as isRecord } from '../plain-object.js'
import { canonicalJson } from '../preview-cache.js'
import type { RelayClock, RelayHandshake } from '../relay-client.js'
import { infoString, requestInit } from './transport.js'
import type { RelayCredentials, RelayState, RelayTransport } from './transport.js'

const HANDSHAKE_PATH = '/_dsh/zen-remote/relay/v1/handshake'
const DEVICE_NAME_PATH = '/_dsh/zen-remote/relay/v1/device/name'

/**
 * Owns device-name rename queueing/pushing and periodic handshake info refresh
 * so name authority and refresh timers stay isolated from the core state machine.
 */
export function createRelayInfoSync(deps: {
  clock: RelayClock
  infoRefreshMs: number
  relayProtocol: number
  transport: Pick<RelayTransport, 'requestTimeoutMs' | 'fetchJsonWithTimeout'>
  currentCredentials: () => RelayCredentials | undefined
  getCredentialsDigest: () => string | undefined
  getState: () => RelayState
  isStopped: () => boolean
  isConnectInFlight: () => boolean
  getHandshakeInfo: () => RelayHandshake | undefined
  setHandshakeInfo: (next: RelayHandshake) => void
  notify: () => void
}) {
  const {
    clock,
    infoRefreshMs,
    relayProtocol,
    transport,
    currentCredentials,
    getCredentialsDigest,
    getState,
    isStopped,
    isConnectInFlight,
    getHandshakeInfo,
    setHandshakeInfo,
    notify,
  } = deps

  let deviceNameAuthoritative = false
  let deviceNameServerUncertain = false
  let pendingDeviceName: string | undefined
  let deviceNamePushBusy = false
  let deviceNamePushSeq = 0
  let infoTimer: unknown | undefined
  let infoRefreshSeq = 0

  function deviceNameSyncing(): boolean {
    return deviceNamePushBusy || pendingDeviceName !== undefined
  }

  function applyInfoDelta(serverName: string | undefined, deviceName: string | undefined): void {
    const handshakeInfo = getHandshakeInfo()
    if (handshakeInfo === undefined) return
    const next = { ...handshakeInfo }
    let changed = false
    if (serverName !== undefined && serverName !== next.serverName) {
      next.serverName = serverName
      changed = true
    }
    if (deviceName !== undefined && deviceName !== next.deviceName && !deviceNameAuthoritative && !deviceNamePushBusy) {
      next.deviceName = deviceName
      changed = true
    }
    if (!changed) return
    setHandshakeInfo(next)
    notify()
  }

  async function pushDeviceName(initialName: string): Promise<boolean> {
    if (currentCredentials() === undefined || deviceNamePushBusy) {
      pendingDeviceName = initialName
      return false
    }
    deviceNamePushBusy = true
    let name: string | undefined = initialName
    let lastConfirmed = false
    try {
      while (name !== undefined) {
        const creds = currentCredentials()
        if (creds === undefined) {
          if (pendingDeviceName === undefined) pendingDeviceName = name
          return false
        }
        const digestAtStart = getCredentialsDigest()
        deviceNamePushSeq += 1
        deviceNameServerUncertain = true
        let payload: unknown
        try {
          const result = await transport.fetchJsonWithTimeout(
            `${creds.url}${DEVICE_NAME_PATH}`,
            requestInit(creds.token, JSON.stringify({ name })),
            transport.requestTimeoutMs,
          )
          if (result.ok) payload = result.payload
        } catch {
          payload = undefined
        }
        deviceNamePushSeq += 1
        if (isStopped() || getCredentialsDigest() !== digestAtStart) return false
        if (getState() !== 'online') {
          if (pendingDeviceName === undefined) pendingDeviceName = name
          return false
        }
        const confirmed = isRecord(payload) && payload.ok === true && infoString(payload.name) === name
        if (confirmed) {
          const currentInfo = getHandshakeInfo()
          if (currentInfo !== undefined && currentInfo.deviceName !== name) {
            setHandshakeInfo({ ...currentInfo, deviceName: name })
          }
          deviceNameAuthoritative = true
          deviceNameServerUncertain = false
          lastConfirmed = true
          if (pendingDeviceName === undefined) return true
          const next = pendingDeviceName
          pendingDeviceName = undefined
          if (next === name) return true
          name = next
          continue
        }
        lastConfirmed = false
        if (pendingDeviceName === undefined || pendingDeviceName === name) {
          pendingDeviceName = name
          return false
        }
        name = pendingDeviceName
        pendingDeviceName = undefined
      }
      return lastConfirmed
    } finally {
      deviceNamePushBusy = false
    }
  }

  function flushPendingDeviceName(): void {
    if (deviceNamePushBusy || pendingDeviceName === undefined) return
    const name = pendingDeviceName
    pendingDeviceName = undefined
    const handshakeInfo = getHandshakeInfo()
    if (handshakeInfo === undefined) {
      pendingDeviceName = name
      return
    }
    if (!deviceNameServerUncertain && name === (handshakeInfo.deviceName ?? '')) return
    void pushDeviceName(name)
  }

  function queueDeviceName(name: string): void {
    const trimmed = name.trim()
    if (trimmed === '') return
    const handshakeInfo = getHandshakeInfo()
    if (getState() !== 'online' || handshakeInfo === undefined) {
      pendingDeviceName = trimmed
      return
    }
    if (deviceNamePushBusy) {
      pendingDeviceName = trimmed
      return
    }
    if (!deviceNameServerUncertain && trimmed === (handshakeInfo.deviceName ?? '')) {
      pendingDeviceName = undefined
      return
    }
    pendingDeviceName = undefined
    void pushDeviceName(trimmed)
  }

  async function refreshInfo(): Promise<void> {
    if (isStopped() || getState() !== 'online' || isConnectInFlight()) return
    const creds = currentCredentials()
    if (creds === undefined) return
    const refreshSeq = ++infoRefreshSeq
    const digestAtStart = getCredentialsDigest()
    const pushSeqAtStart = deviceNamePushSeq
    let payload: unknown
    try {
      const result = await transport.fetchJsonWithTimeout(
        `${creds.url}${HANDSHAKE_PATH}`,
        requestInit(creds.token, '{}'),
        transport.requestTimeoutMs,
      )
      if (!result.ok) return
      payload = result.payload
    } catch {
      return
    }
    if (isStopped() || getState() !== 'online' || getCredentialsDigest() !== digestAtStart || refreshSeq !== infoRefreshSeq) return
    if (!isRecord(payload) || payload.ok !== true || payload.relayProtocol !== relayProtocol) return
    const previous = getHandshakeInfo()
    if (previous === undefined) return
    const serverName = typeof payload.serverName === 'string' ? payload.serverName : previous.serverName
    const serverDeviceName = infoString(payload.deviceName)
    const pushedDuringRefresh = deviceNamePushSeq !== pushSeqAtStart || deviceNamePushBusy || pendingDeviceName !== undefined
    const deviceName = pushedDuringRefresh ? undefined : serverDeviceName
    if (deviceName !== undefined) {
      deviceNameAuthoritative = false
      deviceNameServerUncertain = false
    }
    let plugins = previous.plugins
    if (isRecord(payload.plugins)) {
      const incoming = payload.plugins as Record<string, ServerPluginEntry>
      if (canonicalJson(incoming) !== canonicalJson(previous.plugins ?? {})) plugins = incoming
    }
    const hasCapsArray = Array.isArray(payload.capabilities)
    let capabilities = previous.capabilities
    if (hasCapsArray) {
      const incomingCaps = (payload.capabilities as unknown[]).filter((item): item is string => typeof item === 'string')
      if (previous.capabilities === undefined || canonicalJson(incomingCaps) !== canonicalJson(previous.capabilities)) {
        capabilities = incomingCaps
      }
    }
    const incomingHostPlatform = infoString(payload.hostPlatform)
    const nextHostPlatform = incomingHostPlatform !== undefined
      ? incomingHostPlatform
      : hasCapsArray
        ? undefined
        : previous.hostPlatform
    const incomingHostHome = infoString(payload.hostHome)
    const nextHostHome = incomingHostHome !== undefined
      ? incomingHostHome
      : hasCapsArray
        ? undefined
        : previous.hostHome
    let changed = previous.serverName !== serverName
    if (deviceName !== undefined && deviceName !== previous.deviceName) changed = true
    if (plugins !== previous.plugins) changed = true
    if (capabilities !== previous.capabilities) changed = true
    if (nextHostPlatform !== previous.hostPlatform) changed = true
    if (nextHostHome !== previous.hostHome) changed = true
    if (!changed) return
    const { hostPlatform: _prevHostPlatform, hostHome: _prevHostHome, ...basePrevious } = previous
    setHandshakeInfo({
      ...basePrevious,
      serverName,
      ...(deviceName !== undefined ? { deviceName } : {}),
      ...(plugins !== previous.plugins ? { plugins } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(nextHostPlatform !== undefined ? { hostPlatform: nextHostPlatform } : {}),
      ...(nextHostHome !== undefined ? { hostHome: nextHostHome } : {}),
    })
    notify()
  }

  function refreshInfoNow(): void {
    if (isStopped() || getState() !== 'online') return
    void refreshInfo()
  }

  function armInfoRefresh(): void {
    if (infoRefreshMs <= 0 || infoTimer !== undefined || isStopped()) return
    infoTimer = clock.setTimeout(() => {
      infoTimer = undefined
      if (isStopped() || getState() !== 'online') return
      flushPendingDeviceName()
      void refreshInfo().then(() => {
        if (getState() === 'online' && !isStopped()) armInfoRefresh()
      })
    }, infoRefreshMs)
  }

  function beginHandshake(): number {
    return deviceNamePushSeq
  }

  function confirmHandshake(pushSeqAtStart: number): void {
    if (!deviceNamePushBusy && deviceNamePushSeq === pushSeqAtStart) {
      deviceNameServerUncertain = false
    }
  }

  function onOnline(): void {
    deviceNameAuthoritative = false
    armInfoRefresh()
    flushPendingDeviceName()
  }

  function stop(): void {
    if (infoTimer !== undefined) {
      clock.clearTimeout(infoTimer)
      infoTimer = undefined
    }
  }

  return {
    get deviceNameSyncing(): boolean {
      return deviceNameSyncing()
    },
    queueDeviceName,
    flushPendingDeviceName,
    applyInfoDelta,
    refreshInfo,
    refreshInfoNow,
    beginHandshake,
    confirmHandshake,
    onOnline,
    stop,
  }
}
