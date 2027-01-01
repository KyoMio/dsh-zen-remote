import { createRequire } from 'node:module'
import type { HostedPwaGuidance, HostedPwaTunnelMode } from './guidance-types.js'
export type { HostedPwaGuidance, HostedPwaTunnelMode } from './guidance-types.js'

export interface HostedIceServer {
  urls: string | string[]
  username?: string
  credential?: string
}

export interface ParsedIceUrl {
  scheme: 'stun' | 'stuns' | 'turn' | 'turns'
  host: string
  bracketedHost: string
  port: number
  transport: 'udp' | 'tcp'
}

export interface HasTurnIceServerOptions {
  udpOnly?: boolean
}

interface SharedIceUrlUtils {
  MAX_ICE_SERVERS: number
  MAX_ICE_URLS_PER_SERVER: number
  MAX_STUN_SERVERS: number
  parseIceUrl(raw: unknown): ParsedIceUrl | null
  normalizeStunServerList(raw: unknown): string[]
  normalizeIceServerList(raw: unknown): HostedIceServer[]
  hasTurnIceServer(servers: unknown, options?: HasTurnIceServerOptions): boolean
}

const loadCjs = createRequire(import.meta.url)
const iceUrlUtils = loadCjs('../../pwa/ice-url-utils.cjs') as SharedIceUrlUtils

export function parseNonNegativeSafeInt(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : null
}

export function sanitizeHostedPublicUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname) return null
    if (parsed.username !== '' || parsed.password !== '') return null
    if (parsed.search !== '' || parsed.hash !== '') return null
    return parsed.origin + parsed.pathname.replace(/\/+$/, '')
  } catch {
    return null
  }
}

export function parseHostedPwaGuidance(raw: unknown): HostedPwaGuidance | null {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj['status'] !== 'string') return null
  const networkId = typeof obj['networkId'] === 'string' && obj['networkId'].trim() !== ''
    ? obj['networkId'].trim()
    : null
  return {
    mode: obj['mode'] === 'gateway-tls' ? 'gateway-tls' : 'tls-passthrough',
    status: obj['status'],
    reason: typeof obj['reason'] === 'string' ? obj['reason'] : null,
    tlsMode: typeof obj['tlsMode'] === 'string' ? obj['tlsMode'] : null,
    baseDomain: typeof obj['baseDomain'] === 'string' ? obj['baseDomain'] : null,
    suggestedBaseDomain: typeof obj['suggestedBaseDomain'] === 'string' ? obj['suggestedBaseDomain'] : null,
    tutorialUrl: typeof obj['tutorialUrl'] === 'string' ? obj['tutorialUrl'] : null,
    networkId,
    fqdn: typeof obj['fqdn'] === 'string' ? obj['fqdn'] : null,
    publicUrl: sanitizeHostedPublicUrl(obj['publicUrl']),
    hostedRoutesUsed: parseNonNegativeSafeInt(obj['hostedRoutesUsed']),
    hostedRoutesLimit: parseNonNegativeSafeInt(obj['hostedRoutesLimit']),
    updatedAt: Date.now(),
  }
}

export const MAX_ICE_SERVERS: number = iceUrlUtils.MAX_ICE_SERVERS
export const MAX_ICE_URLS_PER_SERVER: number = iceUrlUtils.MAX_ICE_URLS_PER_SERVER
export const MAX_STUN_SERVERS: number = iceUrlUtils.MAX_STUN_SERVERS

export function normalizeStunServerList(raw: unknown): string[] {
  return iceUrlUtils.normalizeStunServerList(raw)
}

export function parseIceUrl(raw: unknown): ParsedIceUrl | null {
  return iceUrlUtils.parseIceUrl(raw)
}

export function normalizeIceServerList(raw: unknown): HostedIceServer[] {
  return iceUrlUtils.normalizeIceServerList(raw)
}

export function hasSharedTurnIceServer(servers: unknown, options?: HasTurnIceServerOptions): boolean {
  return iceUrlUtils.hasTurnIceServer(servers, options)
}
