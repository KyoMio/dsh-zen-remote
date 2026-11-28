/**
 * Tunnel orchestration (GW-13b, 路 C's autopilot): one call drives the
 * whole Cloudflare-side setup the design promises — zone/account lookup
 * (through the ancestor-chain check), tunnel create-or-adopt, ingress
 * configuration against the gateway's ACTUAL port, the proxied CNAME,
 * and the cloudflared child.
 *
 * Rules the review and the design pin down:
 *
 *   - **已有同名隧道**：the first setup pass answers `tunnel-conflict`
 *     with the same-name list; the UI lets the user pick one and re-runs
 *     with `tunnelId`, which adopts the existing tunnel through the token
 *     endpoint instead of creating anything.
 *   - **模式切换**：starting the tunnel stops the managed Caddy first
 *     (`stopCaddy`) — never two ingress processes at once.
 *   - The connector token travels from the Cloudflare answer into the
 *     0600 token file and the child's `--token-file`; it never reaches a
 *     response or a log.
 *   - Every failure is a VALUE with a stable `reason` the UI maps to
 *     locale copy; CloudflareError codes map losslessly (`cf-*` → the
 *     orchestration's own reasons), unknown ones degrade to `api`.
 */

import { hostOf } from '../config.js'
import { createCloudflareApi, type CloudflareApi, type CloudflareTunnelSummary } from './cloudflare.js'
import { writeTunnelTokenFile } from './cloudflared.js'

export const TUNNEL_NAME = 'dsh-zen-remote'

export interface TunnelOrchestratorOptions {
  dshHome: string
  readToken: () => string | undefined
  gatewayPort: () => number | Promise<number>
  apiFactory?: (token: string) => CloudflareApi
  cloudflared: {
    start: (input: { tunnelToken: string }) => Promise<{ ok: true } | { ok: false; error: string }>
    stopCaddy: () => void
  }
  fetchImpl?: typeof fetch
}

export interface TunnelSetupInput {
  domain: string
  tunnelId?: string
}

export type TunnelSetupResult =
  | { ok: true; tunnelId: string; publicUrl: string; tokenFile: string }
  | {
    ok: false
    reason: 'no-token' | 'bad-domain' | 'zone-not-found' | 'tunnel-conflict' | 'dns-conflict' | 'auth' | 'network' | 'api' | 'spawn-failed'
    detail?: string
    existing?: CloudflareTunnelSummary[]
    installUrl?: string
  }

function mapCloudflareError(error: unknown): TunnelSetupResult & { ok: false } {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    const detail = (error as { message?: unknown }).message
    if (code === 'cf-auth-failed') return { ok: false, reason: 'auth', detail: String(detail ?? '') }
    if (code === 'cf-network') return { ok: false, reason: 'network', detail: String(detail ?? '') }
    if (code === 'cf-zone-not-found') return { ok: false, reason: 'zone-not-found' }
  }
  return { ok: false, reason: 'api', detail: String((error as Error)?.message ?? error) }
}

export async function setupTunnel(options: TunnelOrchestratorOptions, input: TunnelSetupInput): Promise<TunnelSetupResult> {
  const token = options.readToken()
  if (token === undefined || token.trim() === '') return { ok: false, reason: 'no-token' }
  const host = hostOf(input.domain)
  if (host === undefined) return { ok: false, reason: 'bad-domain' }

  const api: CloudflareApi = options.apiFactory !== undefined
    ? options.apiFactory(token)
    : createCloudflareApi({ token, fetchImpl: options.fetchImpl })

  let zoneId: string
  let accountId: string
  try {
    const check = await api.checkDomainOnCloudflare(host)
    if (!check.onCloudflare || check.zoneId === null || check.accountId === null) {
      return { ok: false, reason: 'zone-not-found' }
    }
    zoneId = check.zoneId
    accountId = check.accountId
  } catch (error) {
    return mapCloudflareError(error)
  }

  let tunnelId: string
  let tunnelToken: string
  try {
    if (input.tunnelId !== undefined && input.tunnelId !== '') {
      tunnelId = input.tunnelId
      tunnelToken = await api.getTunnelToken(accountId, tunnelId)
    } else {
      const existing = await api.listTunnels(accountId)
      const sameName = existing.filter((tunnel) => tunnel.name === TUNNEL_NAME)
      if (sameName.length > 0) return { ok: false, reason: 'tunnel-conflict', existing: sameName }
      const created = await api.createTunnel(accountId, TUNNEL_NAME)
      tunnelId = created.id
      tunnelToken = created.token
    }
  } catch (error) {
    return mapCloudflareError(error)
  }

  const gatewayPort = await options.gatewayPort()

  try {
    await api.configureIngress(accountId, tunnelId, host, `http://127.0.0.1:${gatewayPort}`)
  } catch (error) {
    return mapCloudflareError(error)
  }

  try {
    const existing = await api.listDnsRecords(zoneId, host)
    const prior = existing.find((record) => record.name === host)
    if (prior !== undefined) {
      const expected = `${tunnelId}.cfargotunnel.com`
      if (prior.content !== expected) {
        return { ok: false, reason: 'dns-conflict', detail: prior.content }
      }
    } else {
      await api.createDnsRecord(zoneId, host, `${tunnelId}.cfargotunnel.com`)
    }
  } catch (error) {
    return mapCloudflareError(error)
  }

  options.cloudflared.stopCaddy()

  let tokenFile: string
  try {
    tokenFile = writeTunnelTokenFile(options.dshHome, tunnelToken)
  } catch (error) {
    return { ok: false, reason: 'spawn-failed', detail: String((error as Error)?.message ?? error) }
  }
  const started = await options.cloudflared.start({ tunnelToken })
  if (!started.ok) {
    return { ok: false, reason: 'spawn-failed', detail: started.error }
  }
  return { ok: true, tunnelId, publicUrl: `https://${host}`, tokenFile }
}

export type TunnelCheckResult =
  | { ok: true; onCloudflare: boolean; zoneId: string | null; accountId: string | null }
  | { ok: false; reason: 'no-token' | 'bad-domain' | 'auth' | 'network' | 'api'; detail?: string }

export async function checkDomainOnCloudflare(options: Pick<TunnelOrchestratorOptions, 'readToken' | 'fetchImpl' | 'apiFactory'>, domain: string): Promise<TunnelCheckResult> {
  const token = options.readToken()
  if (token === undefined || token.trim() === '') return { ok: false, reason: 'no-token' }
  const host = hostOf(domain)
  if (host === undefined) return { ok: false, reason: 'bad-domain' }
  const api: CloudflareApi = options.apiFactory !== undefined
    ? options.apiFactory(token)
    : createCloudflareApi({ token, fetchImpl: options.fetchImpl })
  try {
    const check = await api.checkDomainOnCloudflare(host)
    return { ok: true, onCloudflare: check.onCloudflare, zoneId: check.zoneId, accountId: check.accountId }
  } catch (error) {
    const mapped = mapCloudflareError(error)
    return { ok: false, reason: mapped.reason === 'auth' ? 'auth' : mapped.reason === 'network' ? 'network' : 'api', detail: mapped.detail }
  }
}
