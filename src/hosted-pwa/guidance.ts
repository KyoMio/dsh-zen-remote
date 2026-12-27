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

export function parseHostedPwaGuidance(raw: unknown): HostedPwaGuidance | null {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj['status'] !== 'string') return null
  return {
    mode: obj['mode'] === 'gateway-tls' ? 'gateway-tls' : 'tls-passthrough',
    status: obj['status'],
    reason: typeof obj['reason'] === 'string' ? obj['reason'] : null,
    tlsMode: typeof obj['tlsMode'] === 'string' ? obj['tlsMode'] : null,
    baseDomain: typeof obj['baseDomain'] === 'string' ? obj['baseDomain'] : null,
    suggestedBaseDomain: typeof obj['suggestedBaseDomain'] === 'string' ? obj['suggestedBaseDomain'] : null,
    tutorialUrl: typeof obj['tutorialUrl'] === 'string' ? obj['tutorialUrl'] : null,
    fqdn: typeof obj['fqdn'] === 'string' ? obj['fqdn'] : null,
    publicUrl: typeof obj['publicUrl'] === 'string' ? obj['publicUrl'] : null,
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
