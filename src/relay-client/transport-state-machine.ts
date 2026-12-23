import { compareFingerprints, type RelayCompatVerdict } from '../fingerprint.js'
import type { ServerPluginEntry } from '../plugin-bridge.js'
import { PreviewCache } from '../preview-cache.js'
import { isPlainObject as isRecord } from '../plain-object.js'
import {
  INFO_REFRESH_MS,
  NETWORK_HINT_MIN_GAP_MS,
  RELAY_PROTOCOL,
  RETRY_JITTER,
  RETRY_STEPS_MS,
  RelayError,
  canonicalJson,
  defaultClock,
  infoString,
  relayCredentialsDigest,
  sanitizeCode,
  type RelayClock,
  type RelayCredentials,
  type RelayHandshake,
  type RelayState,
} from './types.js'

export interface TransportStateMachineHooks {
  performHandshake(creds: RelayCredentials): Promise<Record<string, unknown>>
  performPushDeviceName(creds: RelayCredentials, name: string): Promise<unknown>
  performRefreshHandshake(creds: RelayCredentials): Promise<unknown>
}

export interface TransportStateMachineOptions {
  getServerUrl: () => string | undefined
  getToken: () => string | undefined
  clock?: RelayClock
  infoRefreshMs?: number
  computeOwnFingerprints?: () => Promise<Record<string, string>> | Record<string, string>
  hooks?: TransportStateMachineHooks
}

/**
 * Explicit transport connection state machine managing `RelayState`
 * transitions, exponential backoff scheduling, credentials digest tracking,
 * periodic info refresh, and offline device name synchronization.
 */
export interface RelayTransportStateMachine {
  readonly state: RelayState
  readonly handshakeInfo: RelayHandshake | undefined
  readonly lastHandshakeDigest: string | undefined
  readonly nextRetryAt: number | null
  readonly lastError: string | undefined
  readonly compat: RelayCompatVerdict | undefined
  readonly deviceNameSyncing: boolean
  readonly stopped: boolean
  readonly credentialsDigest: string | undefined
  snapshotUnsupported: boolean
  readonly previewCache: PreviewCache
  readonly healthProbeEpoch: number
  healthProbeInFlight: Promise<boolean> | undefined
  setHooks(hooks: TransportStateMachineHooks): void
  subscribe(listener: (state: RelayState) => void): () => void
  setState(next: RelayState): void
  noteFailure(code: string): void
  clearLastError(): void
  noteServerRestart(error: RelayError): void
  currentCredentials(): RelayCredentials | undefined
  requireCredentials(): RelayCredentials
  applyInfoDelta(serverName: string | undefined, deviceName: string | undefined): void
  queueDeviceName(name: string): void
  connect(): Promise<RelayHandshake>
  reconnect(): boolean
  networkRestored(): boolean
  credentialsChanged(): void
  stop(): void
}

function buildHandshakeFromPayload(payload: Record<string, unknown>): RelayHandshake {
  const deviceName = infoString(payload.deviceName)
  return {
    relayProtocol: RELAY_PROTOCOL,
    serverId: typeof payload.serverId === 'string' ? payload.serverId : '',
    serverName: typeof payload.serverName === 'string' ? payload.serverName : '',
    dshVersion: typeof payload.dshVersion === 'string' ? payload.dshVersion : '',
    fingerprints: isRecord(payload.fingerprints) ? (payload.fingerprints as Record<string, string>) : {},
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(isRecord(payload.plugins) ? { plugins: payload.plugins as Record<string, ServerPluginEntry> } : {}),
    ...(Array.isArray(payload.capabilities)
      ? { capabilities: payload.capabilities.filter((item): item is string => typeof item === 'string') }
      : {}),
  }
}

export function createRelayTransportStateMachine(
  options: TransportStateMachineOptions,
): RelayTransportStateMachine {
  const clock: RelayClock = options.clock ?? defaultClock
  const infoRefreshDelayMs = options.infoRefreshMs ?? INFO_REFRESH_MS
  let hooks: TransportStateMachineHooks | undefined = options.hooks

  let state: RelayState = 'unpaired'
  let handshakeInfo: RelayHandshake | undefined
  let compat: RelayCompatVerdict | undefined
  let lastHandshakeDigest: string | undefined
  let connectInFlight: Promise<RelayHandshake> | undefined
  let snapshotUnsupported = false
  const previewCache = new PreviewCache()

  let retryTimer: unknown | undefined
  let retryAttempt = 0
  let nextRetryAt: number | null = null
  let lastError: string | undefined
  let stopped = false

  const listeners = new Set<(state: RelayState) => void>()

  let deviceNameAuthoritative = false
  let pendingDeviceName: string | undefined
  let deviceNamePushBusy = false
  let deviceNamePushSeq = 0
  let infoTimer: unknown | undefined
  let healthProbeInFlight: Promise<boolean> | undefined
  let healthProbeEpoch = 0
  let lastNetworkHintAt = 0

  function currentCredentials(): RelayCredentials | undefined {
    const url = options.getServerUrl()
    const token = options.getToken()
    if (url === undefined || url.trim() === '' || token === undefined || token === '') return undefined
    return { url: url.trim().replace(/\/+$/u, ''), token }
  }

  const initialCredentials = currentCredentials()
  let credentialsDigest: string | undefined =
    initialCredentials === undefined ? undefined : relayCredentialsDigest(initialCredentials.url, initialCredentials.token)

  function notify(): void {
    for (const listener of [...listeners]) {
      try {
        listener(state)
      } catch {
      }
    }
  }

  function cancelRetry(): void {
    if (retryTimer !== undefined) {
      clock.clearTimeout(retryTimer)
      retryTimer = undefined
    }
    retryAttempt = 0
    nextRetryAt = null
  }

  function resetRetry(): void {
    cancelRetry()
    lastError = undefined
  }

  function fireRetry(): void {
    retryTimer = undefined
    nextRetryAt = null
    if (stopped || state !== 'offline') return
    void connect().catch(() => {})
  }

  function scheduleRetry(): void {
    if (stopped || retryTimer !== undefined) return
    const base = RETRY_STEPS_MS[Math.min(retryAttempt, RETRY_STEPS_MS.length - 1)]
    const delay = Math.round(base * (1 + clock.random() * RETRY_JITTER))
    retryAttempt += 1
    nextRetryAt = clock.now() + delay
    retryTimer = clock.setTimeout(fireRetry, delay)
  }

  function invalidateHealthProbe(): void {
    healthProbeEpoch += 1
    healthProbeInFlight = undefined
  }

  function setState(next: RelayState): void {
    if (state === next) return
    state = next
    if (next === 'offline') {
      scheduleRetry()
    } else if (next === 'online') {
      resetRetry()
      deviceNameAuthoritative = false
      armInfoRefresh()
      flushPendingDeviceName()
    } else if (next === 'unpaired' || next === 'revoked' || next === 'incompatible') {
      cancelRetry()
    }
    if (next === 'unpaired' || next === 'revoked') {
      compat = undefined
      previewCache.clear()
    }
    notify()
  }

  function requireCredentials(): RelayCredentials {
    const creds = currentCredentials()
    if (creds === undefined) {
      setState('unpaired')
      throw new RelayError('unpaired', 'no server address or pairing token is configured')
    }
    const nextDigest = relayCredentialsDigest(creds.url, creds.token)
    if (credentialsDigest !== undefined && credentialsDigest !== nextDigest) {
      previewCache.clear()
    }
    credentialsDigest = nextDigest
    return creds
  }

  function noteFailure(code: string): void {
    lastError = sanitizeCode(code)
  }

  function clearLastError(): void {
    lastError = undefined
  }

  function noteServerRestart(error: RelayError): void {
    if (error.code !== 'server-restart') return
    noteFailure('offline')
    setState('offline')
  }

  function applyInfoDelta(serverName: string | undefined, deviceName: string | undefined): void {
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
    handshakeInfo = next
    notify()
  }

  async function pushDeviceName(name: string): Promise<boolean> {
    const creds = currentCredentials()
    if (creds === undefined || hooks === undefined) {
      pendingDeviceName = name
      return false
    }
    const digestAtStart = credentialsDigest
    deviceNamePushBusy = true
    deviceNamePushSeq += 1
    let payload: unknown
    try {
      payload = await hooks.performPushDeviceName(creds, name)
    } catch {
      payload = undefined
    }
    deviceNamePushBusy = false
    deviceNamePushSeq += 1
    if (stopped || credentialsDigest !== digestAtStart) return false
    if (state !== 'online') {
      pendingDeviceName = name
      return false
    }
    const confirmed = isRecord(payload) && payload.ok === true && infoString(payload.name) === name
    if (!confirmed) {
      pendingDeviceName = name
      return false
    }
    if (handshakeInfo !== undefined && handshakeInfo.deviceName !== name) {
      handshakeInfo = { ...handshakeInfo, deviceName: name }
    }
    deviceNameAuthoritative = true
    pendingDeviceName = undefined
    return true
  }

  function flushPendingDeviceName(): void {
    if (pendingDeviceName === undefined) return
    const name = pendingDeviceName
    pendingDeviceName = undefined
    if (handshakeInfo === undefined) {
      pendingDeviceName = name
      return
    }
    if (name === (handshakeInfo.deviceName ?? '')) return
    void pushDeviceName(name)
  }

  function queueDeviceName(name: string): void {
    const trimmed = name.trim()
    if (trimmed === '') return
    if (state !== 'online' || handshakeInfo === undefined) {
      pendingDeviceName = trimmed
      return
    }
    if (trimmed === (handshakeInfo.deviceName ?? '')) {
      pendingDeviceName = undefined
      return
    }
    void pushDeviceName(trimmed)
  }

  async function refreshInfo(): Promise<void> {
    if (stopped || state !== 'online' || connectInFlight !== undefined || hooks === undefined) return
    const creds = currentCredentials()
    if (creds === undefined) return
    const digestAtStart = credentialsDigest
    const pushSeqAtStart = deviceNamePushSeq
    let payload: unknown
    try {
      payload = await hooks.performRefreshHandshake(creds)
    } catch {
      return
    }
    if (stopped || state !== 'online' || credentialsDigest !== digestAtStart) return
    if (!isRecord(payload) || payload.ok !== true || payload.relayProtocol !== RELAY_PROTOCOL) return
    const previous = handshakeInfo
    if (previous === undefined) return
    const serverName = typeof payload.serverName === 'string' ? payload.serverName : previous.serverName
    const serverDeviceName = infoString(payload.deviceName)
    const pushedDuringRefresh =
      deviceNamePushSeq !== pushSeqAtStart || deviceNamePushBusy || pendingDeviceName !== undefined
    const deviceName = pushedDuringRefresh ? undefined : serverDeviceName
    if (deviceName !== undefined) deviceNameAuthoritative = false
    let plugins = previous.plugins
    if (isRecord(payload.plugins)) {
      const incoming = payload.plugins as Record<string, ServerPluginEntry>
      if (canonicalJson(incoming) !== canonicalJson(previous.plugins ?? {})) plugins = incoming
    }
    const changed =
      previous.serverName !== serverName ||
      (deviceName !== undefined && deviceName !== previous.deviceName) ||
      plugins !== previous.plugins
    if (!changed) return
    handshakeInfo = {
      ...previous,
      serverName,
      ...(deviceName !== undefined ? { deviceName } : {}),
      ...(plugins !== previous.plugins ? { plugins } : {}),
    }
    notify()
  }

  function armInfoRefresh(): void {
    if (infoRefreshDelayMs <= 0 || infoTimer !== undefined || stopped) return
    infoTimer = clock.setTimeout(() => {
      infoTimer = undefined
      if (stopped || state !== 'online') return
      flushPendingDeviceName()
      void refreshInfo().then(() => {
        if (state === 'online' && !stopped) armInfoRefresh()
      })
    }, infoRefreshDelayMs)
  }

  function connect(): Promise<RelayHandshake> {
    if (connectInFlight !== undefined) return connectInFlight
    const attempt = (async (): Promise<RelayHandshake> => {
      const creds = requireCredentials()
      if (hooks === undefined) throw new RelayError('internal', 'transport hooks not configured')
      const previous = state
      setState('connecting')
      let payload: Record<string, unknown>
      try {
        payload = await hooks.performHandshake(creds)
      } catch (error) {
        if (state === 'connecting') setState(previous === 'unpaired' ? 'offline' : previous)
        if (error instanceof RelayError) lastError = sanitizeCode(error.code)
        throw error
      }
      if (payload.relayProtocol !== RELAY_PROTOCOL) {
        setState('incompatible')
        lastError = 'incompatible'
        throw new RelayError(
          'incompatible',
          `the server speaks relay protocol ${String(payload.relayProtocol)}, this client speaks ${RELAY_PROTOCOL}`,
        )
      }
      handshakeInfo = buildHandshakeFromPayload(payload)
      if (options.computeOwnFingerprints !== undefined) {
        let own: Record<string, string> = {}
        try {
          own = (await options.computeOwnFingerprints()) ?? {}
        } catch {
        }
        compat = compareFingerprints(handshakeInfo.fingerprints, own)
      }
      lastHandshakeDigest = relayCredentialsDigest(creds.url, creds.token)
      snapshotUnsupported = false
      setState('online')
      return handshakeInfo
    })()

    connectInFlight = attempt
    const clear = (): void => {
      if (connectInFlight !== attempt) return
      connectInFlight = undefined
      if (state === 'offline') scheduleRetry()
    }
    attempt.then(clear, clear)
    return attempt
  }

  function reconnect(): boolean {
    if (stopped || state !== 'offline') return false
    cancelRetry()
    void connect().catch(() => {})
    return true
  }

  function networkRestored(): boolean {
    if (stopped || state !== 'offline') return false
    const now = clock.now()
    if (now - lastNetworkHintAt < NETWORK_HINT_MIN_GAP_MS) return false
    lastNetworkHintAt = now
    cancelRetry()
    void connect().catch(() => {})
    return true
  }

  function credentialsChanged(): void {
    const creds = currentCredentials()
    const digest = creds === undefined ? undefined : relayCredentialsDigest(creds.url, creds.token)
    if (digest === credentialsDigest) return
    credentialsDigest = digest
    invalidateHealthProbe()
    snapshotUnsupported = false
    previewCache.clear()
    compat = undefined
    cancelRetry()
    if (stopped) return
    if (creds === undefined) {
      setState('unpaired')
      return
    }
    const inFlight = connectInFlight
    if (inFlight === undefined) {
      void connect().catch(() => {})
      return
    }
    void inFlight.catch(() => {}).then(() => {
      if (stopped) return
      const latest = currentCredentials()
      if (latest === undefined || relayCredentialsDigest(latest.url, latest.token) !== digest) return
      void connect().catch(() => {})
    })
  }

  function stop(): void {
    stopped = true
    invalidateHealthProbe()
    previewCache.clear()
    cancelRetry()
    if (infoTimer !== undefined) {
      clock.clearTimeout(infoTimer)
      infoTimer = undefined
    }
  }

  return {
    get state(): RelayState {
      return state
    },
    get handshakeInfo(): RelayHandshake | undefined {
      return handshakeInfo
    },
    get lastHandshakeDigest(): string | undefined {
      return lastHandshakeDigest
    },
    get nextRetryAt(): number | null {
      return nextRetryAt
    },
    get lastError(): string | undefined {
      return lastError
    },
    get compat(): RelayCompatVerdict | undefined {
      return compat
    },
    get deviceNameSyncing(): boolean {
      return deviceNamePushBusy || pendingDeviceName !== undefined
    },
    get stopped(): boolean {
      return stopped
    },
    get credentialsDigest(): string | undefined {
      return credentialsDigest
    },
    get snapshotUnsupported(): boolean {
      return snapshotUnsupported
    },
    set snapshotUnsupported(value: boolean) {
      snapshotUnsupported = value
    },
    previewCache,
    get healthProbeEpoch(): number {
      return healthProbeEpoch
    },
    get healthProbeInFlight(): Promise<boolean> | undefined {
      return healthProbeInFlight
    },
    set healthProbeInFlight(value: Promise<boolean> | undefined) {
      healthProbeInFlight = value
    },
    setHooks(nextHooks: TransportStateMachineHooks): void {
      hooks = nextHooks
    },
    subscribe(listener: (s: RelayState) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setState,
    noteFailure,
    clearLastError,
    noteServerRestart,
    currentCredentials,
    requireCredentials,
    applyInfoDelta,
    queueDeviceName,
    connect,
    reconnect,
    networkRestored,
    credentialsChanged,
    stop,
  }
}
