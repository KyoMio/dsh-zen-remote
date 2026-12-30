import type { RelayClock } from '../relay-client.js'
import type { RelayCredentials, RelayState, RelayTransport } from './transport.js'

const PING_PATH = '/_dsh/zen-remote/relay/ping'
export const HEALTH_PROBE_TIMEOUT_CAP_MS = 8_000
export const NETWORK_HINT_MIN_GAP_MS = 3_000

/**
 * Encapsulates authenticated `GET /ping` health probing (with in-flight
 * deduplication and credential-epoch invalidation) and anti-storm throttling
 * for `networkRestored()` hints.
 */
export function createRelayHealthProbe(deps: {
  clock: RelayClock
  transport: Pick<RelayTransport, 'requestTimeoutMs' | 'fetchWithTimeout'>
  requireCredentials: () => RelayCredentials
  getState: () => RelayState
  isStopped: () => boolean
  cancelRetry: () => void
  triggerConnect: () => void
}) {
  const {
    clock,
    transport,
    requireCredentials,
    getState,
    isStopped,
    cancelRetry,
    triggerConnect,
  } = deps

  let healthProbeInFlight: Promise<boolean> | undefined
  let healthProbeEpoch = 0
  let lastNetworkHintAt = 0

  const invalidate = (): void => {
    healthProbeEpoch += 1
    healthProbeInFlight = undefined
  }

  async function probeHealth(): Promise<boolean> {
    if (healthProbeInFlight !== undefined) return healthProbeInFlight
    const epoch = healthProbeEpoch
    const pending = (async (): Promise<boolean> => {
      let creds: RelayCredentials
      try {
        creds = requireCredentials()
      } catch {
        return false
      }
      try {
        const response = await transport.fetchWithTimeout(
          `${creds.url}${PING_PATH}`,
          {
            method: 'GET',
            headers: {
              authorization: `Bearer ${creds.token}`,
              accept: 'application/json',
            },
            redirect: 'manual',
          },
          Math.min(transport.requestTimeoutMs, HEALTH_PROBE_TIMEOUT_CAP_MS),
        )
        return healthProbeEpoch === epoch && response.ok
      } catch {
        return false
      }
    })()
    healthProbeInFlight = pending
    try {
      return await pending
    } finally {
      if (healthProbeInFlight === pending) healthProbeInFlight = undefined
    }
  }

  function networkRestored(): boolean {
    if (isStopped() || getState() !== 'offline') return false
    const now = clock.now()
    if (now - lastNetworkHintAt < NETWORK_HINT_MIN_GAP_MS) return false
    lastNetworkHintAt = now
    cancelRetry()
    triggerConnect()
    return true
  }

  return {
    probeHealth,
    invalidate,
    networkRestored,
  }
}
