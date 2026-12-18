export type HostedPwaTunnelMode = 'tls-passthrough' | 'gateway-tls'

export interface HostedIceServer {
  urls: string | string[]
  username?: string
  credential?: string
}

export interface ParsedIceUrl {
  scheme: 'stun' | 'stuns' | 'turn' | 'turns'
  host: string
  port: number
  transport: 'udp' | 'tcp'
}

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
  const add = (value: unknown): void => {
    if (out.length >= MAX_STUN_SERVERS) return
    const parsed = parseIceUrl(value)
    if (parsed === null || (parsed.scheme !== 'stun' && parsed.scheme !== 'stuns')) return
    const trimmed = (value as string).trim()
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  for (const item of raw) {
    if (out.length >= MAX_STUN_SERVERS) break
    if (typeof item === 'string') {
      add(item)
    } else if (item !== null && typeof item === 'object' && 'urls' in item) {
      const urls = (item as { urls?: unknown }).urls
      if (typeof urls === 'string') {
        add(urls)
      } else if (Array.isArray(urls)) {
        for (const u of urls) {
          if (out.length >= MAX_STUN_SERVERS) break
          add(u)
        }
      }
    }
  }
  return out
}

const ICE_URL_SCHEMES = new Set<ParsedIceUrl['scheme']>(['stun', 'stuns', 'turn', 'turns'])
const ICE_URL_RE = /^([a-z]+):([^\s]+)$/i
const ICE_CONTROL_RE = /[\u0000-\u001f\u007f]/
const HOST_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/
export const MAX_ICE_SERVERS = 16
export const MAX_ICE_URLS_PER_SERVER = 8
export const MAX_STUN_SERVERS = 16

function isIPv4Literal(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
}

function isIPv6Literal(inner: string): boolean {
  if (inner === '' || inner.includes('%')) return false
  try {
    new URL(`http://[${inner}]/`)
    return true
  } catch {
    return false
  }
}

function validIceHost(host: string): boolean {
  if (host.startsWith('[') || host.endsWith(']')) {
    if (!host.startsWith('[') || !host.endsWith(']')) return false
    const inner = host.slice(1, -1)
    return isIPv6Literal(inner)
  }
  if (host.includes(':')) return false
  if (isIPv4Literal(host)) return true
  if (host.length === 0 || host.length > 253 || /^[0-9.]+$/.test(host)) return false
  const labels = host.split('.')
  return labels.every((label) => HOST_LABEL_RE.test(label))
}

export function parseIceUrl(raw: unknown): ParsedIceUrl | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (value === '' || value.length > 512 || ICE_CONTROL_RE.test(value)) return null
  const match = ICE_URL_RE.exec(value)
  if (match === null) return null
  const scheme = match[1]!.toLowerCase()
  if (!ICE_URL_SCHEMES.has(scheme as ParsedIceUrl['scheme'])) return null
  const typedScheme = scheme as ParsedIceUrl['scheme']
  const rest = match[2]!
  const queryAt = rest.indexOf('?')
  const authority = queryAt >= 0 ? rest.slice(0, queryAt) : rest
  const query = queryAt >= 0 ? rest.slice(queryAt + 1) : ''
  if (authority.includes('/') || authority.includes('#') || authority.includes('@')) return null
  let transport: 'udp' | 'tcp' = 'udp'
  if (query !== '') {
    const params = new URLSearchParams(query)
    const keys = [...params.keys()]
    const transportValues = params.getAll('transport')
    const transportValue = params.get('transport')
    if (keys.some((key) => key !== 'transport') || transportValues.length !== 1 || (transportValue !== 'udp' && transportValue !== 'tcp')) return null
    if (typedScheme === 'stun' || typedScheme === 'stuns') return null
    transport = transportValue
  }
  let host: string
  let portText: string | null = null
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']')
    if (close < 0) return null
    host = authority.slice(0, close + 1)
    const after = authority.slice(close + 1)
    if (after !== '') {
      if (!after.startsWith(':')) return null
      portText = after.slice(1)
    }
  } else {
    const colon = authority.indexOf(':')
    if (colon >= 0) {
      if (authority.lastIndexOf(':') !== colon) return null
      host = authority.slice(0, colon)
      portText = authority.slice(colon + 1)
    } else {
      host = authority
    }
  }
  if (!validIceHost(host)) return null
  let port = typedScheme === 'stuns' || typedScheme === 'turns' ? 5349 : 3478
  if (portText !== null) {
    if (!/^[1-9]\d{0,4}$/.test(portText)) return null
    port = Number(portText)
    if (port < 1 || port > 65535) return null
  }
  return {
    scheme: typedScheme,
    host: host.startsWith('[') ? host.slice(1, -1) : host,
    port,
    transport,
  }
}

export function normalizeIceServerList(raw: unknown): HostedIceServer[] {
  if (!Array.isArray(raw)) return []
  const out: HostedIceServer[] = []
  for (const item of raw) {
    if (out.length >= MAX_ICE_SERVERS) break
    if (item === null || typeof item !== 'object') continue
    const row = item as { urls?: unknown; username?: unknown; credential?: unknown }
    const rawUrls = typeof row.urls === 'string'
      ? [row.urls]
      : Array.isArray(row.urls) ? row.urls : []
    if (rawUrls.length === 0 || rawUrls.length > MAX_ICE_URLS_PER_SERVER) continue
    const parsed: ParsedIceUrl[] = []
    let valid = true
    for (const candidate of rawUrls) {
      const url = parseIceUrl(candidate)
      if (url === null) {
        valid = false
        break
      }
      parsed.push(url)
    }
    if (!valid) continue
    const username = typeof row.username === 'string' && row.username !== '' ? row.username : undefined
    const credential = typeof row.credential === 'string' && row.credential !== '' ? row.credential : undefined
    const hasTurn = parsed.some((url) => url.scheme === 'turn' || url.scheme === 'turns')
    if (hasTurn && (username === undefined || credential === undefined)) continue
    const urls = typeof row.urls === 'string'
      ? rawUrls[0]!.trim()
      : rawUrls.map((url) => String(url).trim())
    out.push({
      urls,
      ...(hasTurn && username !== undefined ? { username } : {}),
      ...(hasTurn && credential !== undefined ? { credential } : {}),
    })
  }
  return out
}
