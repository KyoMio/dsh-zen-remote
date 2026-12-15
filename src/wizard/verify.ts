import type { ZenRemoteConfig } from '../config.js'
import { normalizeServerUrl } from '../client-pairing.js'
import { probeHostPath, type HostPathOutcome } from './probe.js'

export interface VerificationManagerOptions {
  gatewayBase: string | (() => string)
  getValues: () => ZenRemoteConfig
  probe?: (publicUrl: string) => Promise<HostPathOutcome>
  runtimeReady?: () => boolean | Promise<boolean>
  fetchImpl?: typeof fetch
  timeoutMs?: number
  now?: () => number
}

export type VerificationStartResult =
  | { ok: true; pairingCode: string; desktopPairingCode?: string; publicUrl: string; expiresAt: number; probeWarning?: unknown }
  | {
    ok: false
    reason: 'no-public-url' | 'bad-public-url' | 'runtime-not-ready' | 'gateway-unreachable' | 'probe-failed' | 'pair-refused'
    detail?: unknown
  }

export type VerificationCheckResult =
  | { result: 'not-started' }
  | { result: 'stale' }
  | { result: 'code-expired' }
  | { result: 'pending' }
  | { result: 'cookie-insecure'; deviceId: string }
  | { result: 'pass'; deviceId: string; at: number }

interface GatewayStatusView {
  deviceIds: string[]
  deviceRoles: Map<string, string>
  port: number | null
  lastWebClaim: { id: string; secure: boolean; at: number } | null
}

/**
 * The config fingerprint a session binds to: any drift between start and
 * check means the verified URL is no longer the deployed URL.
 */
export function verificationFingerprint(values: ZenRemoteConfig, gatewayPort: number | null): string {
  return JSON.stringify({
    ingressMode: values.ingressMode,
    ingressDomain: values.ingressDomain,
    ingressHttpsPort: values.ingressHttpsPort,
    ingressPublicUrl: values.ingressPublicUrl,
    gatewayPort,
    host: values.host,
    trustedProxies: values.trustedProxies,
  })
}

interface VerificationSession {
  publicUrl: string
  code: string
  expiresAt: number
  knownDeviceIds: ReadonlySet<string>
  fingerprint: string
}

export interface VerificationManager {
  start(input: { publicUrl: unknown; probeOnly?: boolean; allowUnprobed?: boolean }): Promise<VerificationStartResult>
  check(options?: { code?: string }): Promise<VerificationCheckResult>
  hasSession(): boolean
}

const TERMINAL_REPLAY_TTL_MS = 60_000

export function createVerificationManager(options: VerificationManagerOptions): VerificationManager {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 5000
  const now = options.now ?? Date.now
  let session: VerificationSession | null = null
  let lastTerminal: { code: string; result: VerificationCheckResult; at: number } | null = null

  const replayTerminal = (code?: string): VerificationCheckResult | null => {
    if (code === undefined || code === '' || lastTerminal === null || lastTerminal.code !== code) return null
    const elapsed = now() - lastTerminal.at
    return elapsed >= 0 && elapsed < TERMINAL_REPLAY_TTL_MS ? lastTerminal.result : null
  }

  const callGateway = async (method: 'GET' | 'POST', path: string, payload?: unknown): Promise<{ status: number; body: unknown } | null> => {
    try {
      const base = typeof options.gatewayBase === 'function' ? options.gatewayBase() : options.gatewayBase
      const response = await fetchImpl(`${base}${path}`, {
        method,
        headers: payload === undefined ? undefined : { 'Content-Type': 'application/json' },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const body: unknown = await response.json()
      return { status: response.status, body }
    } catch {
      return null
    }
  }

  const readStatus = async (): Promise<GatewayStatusView | null> => {
    const reply = await callGateway('GET', '/lan-gate/status')
    if (reply === null || reply.status < 200 || reply.status >= 300) return null
    const body = reply.body as { devices?: unknown; port?: unknown; lastWebClaim?: unknown }
    if (body === null || typeof body !== 'object') return null
    const deviceIds: string[] = []
    const deviceRoles = new Map<string, string>()
    if (Array.isArray(body.devices)) {
      for (const device of body.devices) {
        if (device === null || typeof device !== 'object') continue
        const id = (device as { id?: unknown }).id
        const role = (device as { role?: unknown }).role
        if (typeof id === 'string') {
          deviceIds.push(id)
          if (typeof role === 'string') deviceRoles.set(id, role)
        }
      }
    }
    const port = typeof body.port === 'number' ? body.port : null
    const claim = body.lastWebClaim
    const lastWebClaim = claim !== null && typeof claim === 'object'
      ? {
          id: typeof (claim as { id?: unknown }).id === 'string' ? (claim as { id: string }).id : '',
          secure: (claim as { secure?: unknown }).secure === true,
          at: typeof (claim as { at?: unknown }).at === 'number' ? (claim as { at: number }).at : 0,
        }
      : null
    return { deviceIds, deviceRoles, port, lastWebClaim }
  }

  return {
    async start({ publicUrl, probeOnly, allowUnprobed }) {
      if (typeof publicUrl !== 'string' || publicUrl.trim() === '') return { ok: false, reason: 'no-public-url' }
      const normalized = normalizeServerUrl(publicUrl)
      if (!normalized.ok) return { ok: false, reason: 'bad-public-url', detail: normalized.reason }

      if ((await options.runtimeReady?.()) === false) return { ok: false, reason: 'runtime-not-ready' }

      const statusBefore = await readStatus()
      if (statusBefore === null) return { ok: false, reason: 'gateway-unreachable' }

      const outcome = await (options.probe ?? probeHostPath)(normalized.url)
      const probeOk = outcome.kind === 'reached' && outcome.root === 'gateway-pairing-page' && outcome.admin === 'gateway-admin-403'
      if (!probeOk && allowUnprobed !== true) {
        return { ok: false, reason: 'probe-failed', detail: outcome }
      }

      if (probeOnly === true) {
        return { ok: true, pairingCode: '', publicUrl: normalized.url, expiresAt: 0 }
      }

      const pair = await callGateway('POST', '/lan-gate/pair', { role: 'web' })
      const pairBody = pair?.body as { ok?: unknown; code?: unknown; desktopCode?: unknown; expiresAt?: unknown } | undefined
      if (pair === null || pair.status < 200 || pair.status >= 300 || pairBody?.ok !== true || typeof pairBody.code !== 'string' || typeof pairBody.expiresAt !== 'number') {
        return { ok: false, reason: 'pair-refused', detail: pair === null ? null : pair.status }
      }

      lastTerminal = null
      session = {
        publicUrl: normalized.url,
        code: pairBody.code,
        expiresAt: pairBody.expiresAt,
        knownDeviceIds: new Set(statusBefore.deviceIds),
        fingerprint: verificationFingerprint(options.getValues(), statusBefore.port),
      }
      return {
        ok: true,
        pairingCode: session.code,
        ...(typeof pairBody.desktopCode === 'string' && pairBody.desktopCode !== '' ? { desktopPairingCode: pairBody.desktopCode } : {}),
        publicUrl: session.publicUrl,
        expiresAt: session.expiresAt,
        ...(probeOk ? {} : { probeWarning: outcome }),
      }
    },

    async check(checkOptions?: { code?: string }) {
      const current = session
      if (current === null) return replayTerminal(checkOptions?.code) ?? { result: 'not-started' }
      const finish = (outcome: VerificationCheckResult): VerificationCheckResult => {
        if (session === current) {
          lastTerminal = { code: current.code, result: outcome, at: now() }
          session = null
        }
        return outcome
      }
      const status = await readStatus()
      if (session !== current) return replayTerminal(checkOptions?.code) ?? { result: 'not-started' }
      if (status === null) return { result: 'pending' }
      // The verified URL must still BE the deployed URL: a config or
      // gateway-port drift discards the session outright.
      if (verificationFingerprint(options.getValues(), status.port) !== current.fingerprint) {
        return finish({ result: 'stale' })
      }
      // New devices first, expiry second: the claim itself proves the code
      // was still valid when it was redeemed, so a poll that lands moments
      // past the expiry must not swallow a pass.
      const newcomers = status.deviceIds.filter((id) => !current.knownDeviceIds.has(id))
      if (newcomers.length > 0) {
        const deviceId = newcomers[newcomers.length - 1]
        const claim = status.lastWebClaim
        if (claim !== null && claim.id === deviceId) {
          const isHttps = current.publicUrl.startsWith('https://')
          // Plain http:// LAN/Tailscale pairing does not sit behind a TLS
          // reverse proxy and intentionally issues a non-Secure cookie.
          if (isHttps && !claim.secure) return finish({ result: 'cookie-insecure', deviceId })
          return finish({ result: 'pass', deviceId, at: claim.at })
        }
        if (status.deviceRoles.get(deviceId) === 'desktop-client') {
          return finish({ result: 'pass', deviceId, at: now() })
        }
        // A claim record that has not surfaced (or names a different,
        // later claim): keep polling rather than bless an unverified cookie.
        return { result: 'pending' }
      }
      if (now() >= current.expiresAt) {
        return finish({ result: 'code-expired' })
      }
      return { result: 'pending' }
    },

    hasSession: () => session !== null,
  }
}
