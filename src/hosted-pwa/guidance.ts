export type HostedPwaTunnelMode = 'tls-passthrough' | 'gateway-tls'

export interface HostedPwaGuidance {
  mode: HostedPwaTunnelMode
  status: 'ready' | 'unconfigured_external' | 'disabled' | 'misconfigured' | string
  reason: string | null
  tlsMode: 'native' | 'external' | string | null
  baseDomain: string | null
  suggestedBaseDomain: string | null
  tutorialUrl: string | null
  gatewayConsoleUrl?: string | null
  fqdn?: string | null
  publicUrl?: string | null
  updatedAt?: number
}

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

export function normalizeStunServerList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const s = item.trim()
      if (s !== '') out.push(s)
    } else if (item !== null && typeof item === 'object' && 'urls' in item) {
      const urls = (item as { urls?: unknown }).urls
      if (typeof urls === 'string') {
        const s = urls.trim()
        if (s !== '') out.push(s)
      } else if (Array.isArray(urls)) {
        for (const u of urls) {
          if (typeof u === 'string' && u.trim() !== '') out.push(u.trim())
        }
      }
    }
  }
  return out
}
