const NETWORK_ID_PATTERN = /^[0-9a-fA-F]{16}$/

export function requireNetworkId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !NETWORK_ID_PATTERN.test(value)) {
    throw new TypeError(`${name} must be 16 hex characters`)
  }
  return value.toLowerCase()
}

export interface ParsedInviteUri {
  rawHost: string
  hostname: string
  port: number
  wsUrl: string
  httpOrigin: string
  networkId: string
  joinKey?: string | undefined
  defaultTls: boolean
}

export const PEER_INVITE_DEFAULT_PORT = 19393

const INVITE_SCHEME_PATTERN = /^(zr-net\+insecure|zr-nets|zr-net):\/\//i
const HOSTNAME_PATTERN = /^[A-Za-z0-9._\-]+$/
const BRACKETED_IPV6_PATTERN = /^\[[0-9A-Fa-f:.]+\]$/
const PORT_PATTERN = /^\d+$/

function parseIpv6Hextets(addr: string): number[] | null {
  if (!addr.includes(':')) return null
  const dbl = addr.indexOf('::')
  if (dbl >= 0 && addr.indexOf('::', dbl + 2) >= 0) return null
  const leftStr = dbl >= 0 ? addr.slice(0, dbl) : addr
  const rightStr = dbl >= 0 ? addr.slice(dbl + 2) : ''
  const leftParts = leftStr === '' ? [] : leftStr.split(':')
  const rightParts = rightStr === '' ? [] : rightStr.split(':')

  const expand = (parts: string[], allowEmbeddedIpv4OnLast: boolean): number[] | null => {
    const out: number[] = []
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]
      if (part === undefined) return null
      if (allowEmbeddedIpv4OnLast && i === parts.length - 1 && part.includes('.')) {
        const m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(part)
        if (!m4) return null
        const a = Number(m4[1])
        const b = Number(m4[2])
        const c = Number(m4[3])
        const d = Number(m4[4])
        if (a > 255 || b > 255 || c > 255 || d > 255) return null
        out.push((a << 8) | b, (c << 8) | d)
        continue
      }
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null
      out.push(Number.parseInt(part, 16))
    }
    return out
  }

  const left = expand(leftParts, dbl < 0)
  if (left === null) return null
  const right = expand(rightParts, dbl >= 0)
  if (right === null) return null

  if (dbl < 0) {
    return left.length === 8 ? left : null
  }
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function normalizeHostname(hostname: string): string {
  // URL.hostname 形式的 IPv6 字面量带方括号（如 [::1]），先去掉再判定，与 gateway-server/src/http/hostname.ts 对齐。
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1).toLowerCase() : hostname.toLowerCase()
}

function classifyNonIpv6PrivateHostname(h: string): boolean | null {
  if (h === 'localhost') return true
  if (h.endsWith('.local') || h.endsWith('.lan')) return true // mDNS names / home-router suffixes
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (v4) {
    const a = Number(v4[1])
    const b = Number(v4[2])
    if (a > 255 || b > 255) return false // other octets checked by shape only — inference, not routing
    if (a === 127 || a === 10) return true // loopback, RFC1918 10/8
    if (a === 192 && b === 168) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 169 && b === 254) return true // link-local
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64.0.0/10 (Tailscale)
    return false
  }
  return null
}

export function isLoopbackOrPrivateHostname(hostname: string): boolean {
  const h = normalizeHostname(hostname)
  const nonV6 = classifyNonIpv6PrivateHostname(h)
  if (nonV6 !== null) return nonV6
  const v6 = parseIpv6Hextets(h)
  if (v6 !== null) {
    if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0 && v6[6] === 0 && v6[7] === 1) {
      return true // IPv6 loopback ::1
    }
    const first = v6[0]
    if (first !== undefined && (first & 0xfe00) === 0xfc00) return true // IPv6 ULA fc00::/7
    if (first !== undefined && (first & 0xffc0) === 0xfe80) return true // IPv6 link-local fe80::/10
  }
  return false
}

function isLegacyLoopbackOrPrivateHostname(hostname: string): boolean {
  const h = normalizeHostname(hostname)
  const nonV6 = classifyNonIpv6PrivateHostname(h)
  if (nonV6 !== null) return nonV6
  return h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')
}

function formatInviteTlsQuery(hostname: string, isTls: boolean): '' | '?tls=0' | '?tls=1' {
  const inferredTls = !isLoopbackOrPrivateHostname(hostname)
  const legacyInferredTls = !isLegacyLoopbackOrPrivateHostname(hostname)
  if (isTls === inferredTls && isTls === legacyInferredTls) {
    return ''
  }
  return isTls ? '?tls=1' : '?tls=0'
}

function parseInviteAuthority(authority: string, defaultPort: number = PEER_INVITE_DEFAULT_PORT): { rawHost: string; hostname: string; port: number } | null {
  let rawHost: string
  let portPart: string | undefined
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']')
    if (close === -1) return null
    rawHost = authority.slice(0, close + 1)
    const rest = authority.slice(close + 1)
    if (rest !== '') {
      if (!rest.startsWith(':')) return null
      portPart = rest.slice(1)
    }
    const inner = rawHost.slice(1, -1)
    if (inner.length === 0 || !BRACKETED_IPV6_PATTERN.test(rawHost)) return null
    return { rawHost, hostname: inner.toLowerCase(), port: parsePortOr(portPart, defaultPort) }
  }
  const colons = authority.split(':').length - 1
  if (colons > 1) return null // unbracketed IPv6 — ambiguous, reject
  if (colons === 1) {
    const colon = authority.indexOf(':')
    rawHost = authority.slice(0, colon)
    portPart = authority.slice(colon + 1)
  } else {
    rawHost = authority
  }
  if (rawHost.length === 0 || !HOSTNAME_PATTERN.test(rawHost)) return null
  return { rawHost, hostname: rawHost.toLowerCase(), port: parsePortOr(portPart, defaultPort) }
}

function parsePortOr(portPart: string | undefined, defaultPort: number = PEER_INVITE_DEFAULT_PORT): number {
  // Only a fully ABSENT `:port` falls back to the default; an explicit
  // empty port (`host:/id`) is malformed, never guessed.
  if (portPart === undefined) return defaultPort
  if (!PORT_PATTERN.test(portPart)) return -1
  return Number(portPart)
}

export function parseInviteUri(input: string): ParsedInviteUri | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  const schemeMatch = INVITE_SCHEME_PATTERN.exec(trimmed)
  if (!schemeMatch) return null
  const scheme = (schemeMatch[1] ?? '').toLowerCase()
  const rest = trimmed.slice(schemeMatch[0].length)
  const slash = rest.indexOf('/')
  if (slash === -1) return null
  const authority = rest.slice(0, slash)
  const tail = rest.slice(slash + 1)
  if (authority.length === 0) return null
  const address = parseInviteAuthority(authority)
  if (!address || address.port < 1 || address.port > 65535) return null
  const hash = tail.indexOf('#')
  const beforeHash = hash === -1 ? tail : tail.slice(0, hash)
  const joinKeyPart = hash === -1 ? undefined : tail.slice(hash + 1)
  const queryAt = beforeHash.indexOf('?')
  const networkIdPart = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt)
  const queryPart = queryAt === -1 ? undefined : beforeHash.slice(queryAt + 1)
  if (!NETWORK_ID_PATTERN.test(networkIdPart)) return null
  const networkId = networkIdPart.toLowerCase()
  let explicitTls: boolean | undefined
  if (queryPart !== undefined) {
    // The ONLY legal query: exactly `tls=0` / `tls=1`, and only on plain
    // zr-net — the legacy prefixes carry their transport in the scheme, so
    // mixing them with a query is malformed, never guessed.
    if (scheme !== 'zr-net' || (queryPart !== 'tls=0' && queryPart !== 'tls=1')) return null
    explicitTls = queryPart === 'tls=1'
  }
  let joinKey: string | undefined
  if (joinKeyPart !== undefined && joinKeyPart !== '') {
    try {
      joinKey = decodeURIComponent(joinKeyPart)
    } catch {
      joinKey = joinKeyPart // keep the raw string; never lose a key to a stray '%'
    }
  }
  const defaultTls = scheme === 'zr-nets'
    ? true
    : scheme === 'zr-net+insecure'
      ? false
      : explicitTls !== undefined
        ? explicitTls
        : !isLoopbackOrPrivateHostname(address.hostname)
  const portSuffix = (defaultTls && address.port === 443) || (!defaultTls && address.port === 80)
    ? ''
    : `:${address.port}`
  return {
    rawHost: address.rawHost,
    hostname: address.hostname,
    port: address.port,
    networkId,
    joinKey,
    defaultTls,
    wsUrl: `${defaultTls ? 'wss' : 'ws'}://${address.rawHost}${portSuffix}`,
    httpOrigin: `${defaultTls ? 'https' : 'http'}://${address.rawHost}${portSuffix}`,
  }
}

export function formatInviteUri(params: {
  host: string
  networkId: string
  joinKey?: string
  tls?: boolean
  scheme?: 'zr-net' | 'zr-nets' | 'zr-net+insecure'
}): string {
  const scheme = params.scheme ?? 'zr-net'
  if (scheme !== 'zr-net' && scheme !== 'zr-nets' && scheme !== 'zr-net+insecure') {
    throw new TypeError(`unknown invite scheme: ${String(params.scheme)}`)
  }
  const address = typeof params.host === 'string' ? parseInviteAuthority(params.host) : null
  if (!address || address.port < 1 || address.port > 65535) {
    throw new TypeError('host must be a plain hostname, optionally with a :port, or a bracketed IPv6 address')
  }
  const networkId = requireNetworkId(params.networkId, 'networkId')
  const fragment = params.joinKey === undefined || params.joinKey === '' ? '' : `#${encodeURIComponent(params.joinKey)}`
  const inferredTls = !isLoopbackOrPrivateHostname(address.hostname)
  const desiredTls = params.tls !== undefined
    ? Boolean(params.tls)
    : scheme === 'zr-nets'
      ? true
      : scheme === 'zr-net+insecure'
        ? false
        : inferredTls
  const query = formatInviteTlsQuery(address.hostname, desiredTls)
  return `zr-net://${params.host}/${networkId}${query}${fragment}`
}

export type ParsedGatewayJoinInput =
  | { kind: 'invite'; inviteUri: string; parsed: ParsedInviteUri }
  | {
      kind: 'gateway'
      rawHost: string
      hostname: string
      port: number
      schemeMode: 'http' | 'https' | 'auto'
      networkId?: string
    }

const GATEWAY_URL_SCHEME_PATTERN = /^(https?|wss?):\/\//i

export function parseGatewayJoinInput(input: string): ParsedGatewayJoinInput | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  if (trimmed === '') return null

  const asInvite = parseInviteUri(trimmed)
  if (asInvite !== null) {
    return { kind: 'invite', inviteUri: trimmed, parsed: asInvite }
  }

  const schemeMatch = GATEWAY_URL_SCHEME_PATTERN.exec(trimmed)
  if (!schemeMatch && /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
    return null
  }

  let schemeMode: 'http' | 'https' | 'auto' = 'auto'
  let defaultPort = PEER_INVITE_DEFAULT_PORT
  let rest = trimmed
  if (schemeMatch) {
    const proto = (schemeMatch[1] ?? '').toLowerCase()
    const isTls = proto === 'https' || proto === 'wss'
    schemeMode = isTls ? 'https' : 'http'
    defaultPort = isTls ? 443 : 80
    rest = trimmed.slice(schemeMatch[0].length)
  }

  if (rest.includes('?')) return null
  const hashIdx = rest.indexOf('#')
  if (hashIdx !== -1) {
    if (rest.slice(hashIdx + 1).trim() !== '') return null
    rest = rest.slice(0, hashIdx)
  }

  const slashIdx = rest.indexOf('/')
  const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx)
  let pathPart = slashIdx === -1 ? '' : rest.slice(slashIdx + 1)
  if (authority === '') return null

  const address = parseInviteAuthority(authority, defaultPort)
  if (!address || address.port < 1 || address.port > 65535) return null

  pathPart = pathPart.replace(/\/+$/u, '')
  if (pathPart.toLowerCase() === 'peer/v1/ws') {
    pathPart = ''
  }
  let networkId: string | undefined
  if (pathPart !== '') {
    if (!NETWORK_ID_PATTERN.test(pathPart)) return null
    networkId = pathPart.toLowerCase()
  }

  return {
    kind: 'gateway',
    rawHost: address.rawHost,
    hostname: address.hostname,
    port: address.port,
    schemeMode,
    ...(networkId !== undefined ? { networkId } : {}),
  }
}

export function buildKeylessInviteUri(params: {
  rawHost: string
  hostname: string
  port: number
  tls: boolean
  networkId: string
}): string {
  const networkId = requireNetworkId(params.networkId, 'networkId')
  const query = formatInviteTlsQuery(params.hostname, params.tls)
  return `zr-net://${params.rawHost}:${params.port}/${networkId}${query}`
}

export type AssembleInviteErrorCode = 'bad-adv-gateway' | 'bad-adv-network-id' | 'bad-adv-join-key'

export function assembleInviteUri(input: {
  gatewayAddress: string
  networkId: string
  joinKey?: string
}): { ok: true; inviteUri: string } | { ok: false; code: AssembleInviteErrorCode } {
  if (typeof input.gatewayAddress !== 'string') {
    return { ok: false, code: 'bad-adv-gateway' }
  }
  const parsed = parseGatewayJoinInput(input.gatewayAddress)
  if (parsed === null || parsed.kind !== 'gateway' || parsed.networkId !== undefined) {
    return { ok: false, code: 'bad-adv-gateway' }
  }
  try {
    // Reject grammar-valid authorities that still fail real URL construction (e.g. [aa], 999.168.1.10).
    new URL(`http://${parsed.rawHost}:${parsed.port}/`)
  } catch {
    return { ok: false, code: 'bad-adv-gateway' }
  }

  const networkId = typeof input.networkId === 'string' ? input.networkId.trim().toLowerCase() : ''
  if (!/^[0-9a-f]{16}$/.test(networkId)) {
    return { ok: false, code: 'bad-adv-network-id' }
  }

  if (input.joinKey !== undefined && typeof input.joinKey !== 'string') {
    return { ok: false, code: 'bad-adv-join-key' }
  }
  const key = input.joinKey ?? ''
  let fragment: string
  try {
    fragment = key === '' ? '' : `#${encodeURIComponent(key)}`
  } catch {
    return { ok: false, code: 'bad-adv-join-key' }
  }

  const defaultTls = !isLoopbackOrPrivateHostname(parsed.hostname)
  const tls = parsed.schemeMode === 'https'
    ? true
    : parsed.schemeMode === 'http'
      ? false
      : defaultTls
  const query = formatInviteTlsQuery(parsed.hostname, tls)
  return { ok: true, inviteUri: `zr-net://${parsed.rawHost}:${parsed.port}/${networkId}${query}${fragment}` }
}

const OFFICIAL_HOST_PREFIXES: ReadonlySet<string> = new Set(['console', 'app', 'gateway'])
const ANY_SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//

function extractGatewayHostname(input: string): string | null {
  const trimmed = input.trim()
  if (trimmed === '') return null

  const asInvite = parseInviteUri(trimmed)
  if (asInvite !== null) {
    return asInvite.hostname.toLowerCase().replace(/\.$/u, '')
  }

  let candidate: string
  if (INVITE_SCHEME_PATTERN.test(trimmed)) {
    candidate = trimmed.replace(INVITE_SCHEME_PATTERN, 'http://')
  } else if (ANY_SCHEME_PREFIX.test(trimmed)) {
    if (!/^(https?|wss?):\/\//i.test(trimmed)) return null
    candidate = trimmed
  } else {
    candidate = `http://${trimmed}`
  }

  try {
    const parsed = new URL(candidate)
    const rawHost = parsed.hostname.toLowerCase().replace(/\.$/u, '')
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
    return host === '' ? null : host
  } catch {
    return null
  }
}

export function isOfficialGatewayHost(
  input: string | null | undefined,
  expectedOrigin: string | null | undefined,
): boolean {
  if (typeof input !== 'string' || typeof expectedOrigin !== 'string') return false
  const expectedTrimmed = expectedOrigin.trim()
  if (expectedTrimmed === '') return false
  let officialHost: string
  try {
    officialHost = new URL(expectedTrimmed).hostname.toLowerCase().replace(/\.$/u, '')
  } catch {
    return false
  }
  if (officialHost === '') return false
  const labels = officialHost.split('.')
  const apex = labels.length >= 3 && OFFICIAL_HOST_PREFIXES.has(labels[0] ?? '')
    ? labels.slice(1).join('.')
    : undefined

  const host = extractGatewayHostname(input)
  if (host === null) return false
  if (host === officialHost) return true
  return apex !== undefined && (host === apex || host === `relay.${apex}`)
}
