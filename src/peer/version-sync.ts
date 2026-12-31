export const PEER_WIRE_COMPAT_LEVEL = 1

/**
 * Fallback version assumed only when an already-welcomed gateway omitted the
 * `gatewayVersion` field (the initial `0.1.0` release before version handshake).
 */
export const INFERRED_LEGACY_GATEWAY_VERSION = '0.1.0'

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: readonly string[]
  normalized: string
}

export interface EvaluatePeerVersionSyncInput {
  pluginVersion: string
  recommendedGatewayVersion: string
  gatewayVersion: string | null
  recommendedPluginVersion?: string | null
  maxPeerPluginVersion?: string | null
  gatewayWireCompatLevel?: number | null
}

export interface PeerVersionSyncEvaluation {
  pluginVersion: string
  gatewayVersion: string | null
  recommendedGatewayVersion: string
  wireCompatLevel: number
  gatewayOutdated: boolean
  pluginOutdated: boolean
  newerPluginVersion: string | null
  inferredLegacyGateway: boolean
}

const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const DIGITS_RE = /^\d+$/

export function parseSemver(raw: unknown): ParsedSemver | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 64) return null
  const match = SEMVER_RE.exec(trimmed)
  if (!match) return null

  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }

  const preRaw = match[4]
  const prerelease: string[] = []
  if (preRaw !== undefined) {
    for (const part of preRaw.split('.')) {
      if (part.length === 0) return null
      if (DIGITS_RE.test(part) && part.length > 1 && part.startsWith('0')) return null
      prerelease.push(part)
    }
  }

  const base = `${major}.${minor}.${patch}`
  const normalized = prerelease.length > 0 ? `${base}-${prerelease.join('.')}` : base
  return { major, minor, patch, prerelease, normalized }
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1

  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.min(aPre.length, bPre.length)
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i]!
    const bi = bPre[i]!
    if (ai === bi) continue
    const aNum = DIGITS_RE.test(ai)
    const bNum = DIGITS_RE.test(bi)
    if (aNum && bNum) {
      const na = Number(ai)
      const nb = Number(bi)
      if (na !== nb) return na < nb ? -1 : 1
    } else if (aNum !== bNum) {
      // SemVer 2.0.0: numeric identifiers always have lower precedence than non-numeric
      return aNum ? -1 : 1
    } else {
      return ai < bi ? -1 : 1
    }
  }

  if (aPre.length === bPre.length) return 0
  return aPre.length < bPre.length ? -1 : 1
}

export function maxSemver(...candidates: ReadonlyArray<string | null | undefined>): string | null {
  let best: string | null = null
  for (const raw of candidates) {
    const parsed = parseSemver(raw)
    if (!parsed) continue
    if (best === null || compareSemver(parsed.normalized, best) > 0) {
      best = parsed.normalized
    }
  }
  return best
}

export function evaluatePeerVersionSync(input: EvaluatePeerVersionSyncInput): PeerVersionSyncEvaluation {
  const selfPlugin = parseSemver(input.pluginVersion)?.normalized ?? input.pluginVersion
  const recommendedGateway =
    parseSemver(input.recommendedGatewayVersion)?.normalized ?? input.recommendedGatewayVersion

  const inferredLegacyGateway = input.gatewayVersion === null
  const gatewayVersion = inferredLegacyGateway
    ? INFERRED_LEGACY_GATEWAY_VERSION
    : parseSemver(input.gatewayVersion)?.normalized ?? null

  const gatewayOutdated =
    gatewayVersion !== null &&
    parseSemver(recommendedGateway) !== null &&
    compareSemver(gatewayVersion, recommendedGateway) < 0

  const highestPlugin = maxSemver(input.recommendedPluginVersion, input.maxPeerPluginVersion)
  const selfParsed = parseSemver(selfPlugin)
  const pluginOutdated =
    selfParsed !== null && highestPlugin !== null && compareSemver(highestPlugin, selfParsed.normalized) > 0
  const newerPluginVersion = pluginOutdated ? highestPlugin : null

  const wireCompatLevel =
    typeof input.gatewayWireCompatLevel === 'number' && Number.isInteger(input.gatewayWireCompatLevel)
      ? input.gatewayWireCompatLevel
      : PEER_WIRE_COMPAT_LEVEL

  return {
    pluginVersion: selfPlugin,
    gatewayVersion,
    recommendedGatewayVersion: recommendedGateway,
    wireCompatLevel,
    gatewayOutdated,
    pluginOutdated,
    newerPluginVersion,
    inferredLegacyGateway,
  }
}

export function sanitizeConsoleOrigin(gatewayHttpOrigin: string): string | null {
  if (typeof gatewayHttpOrigin !== 'string') return null
  const trimmed = gatewayHttpOrigin.trim()
  if (trimmed.length === 0) return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (!url.hostname || url.origin === 'null') return null
    return url.origin
  } catch {
    return null
  }
}

export type RelayQuotaLevel = 'ok' | 'warning' | 'critical' | 'exhausted'

export interface RelayQuotaState {
  level: RelayQuotaLevel
  pct: number
  usedBytes: number
  baseQuotaBytes: number
  packRemainingBytes: number
  packTotalBytes?: number
  softThrottled: boolean
  hardStopped: boolean
  softThrottleRateKbps?: number
  actionUrl?: string
  actionKind?: 'topup' | 'upgrade'
}

const RELAY_QUOTA_LEVELS: readonly RelayQuotaLevel[] = ['ok', 'warning', 'critical', 'exhausted']
const MAX_QUOTA_ACTION_URL_LENGTH = 2048
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

function normalizeHttpActionUrl(actionUrl: unknown): string | null {
  if (typeof actionUrl !== 'string') return null
  const trimmed = actionUrl.trim()
  if (trimmed === '' || trimmed.length > MAX_QUOTA_ACTION_URL_LENGTH) return null
  if (CONTROL_CHARS_RE.test(trimmed)) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.hostname === '' || parsed.origin === 'null') return null
  if (parsed.username !== '' || parsed.password !== '') return null
  return parsed.href
}

export function safeQuotaActionHref(
  actionUrl: unknown,
  allowedOrigins: readonly (string | null | undefined)[] | null | undefined,
): string | null {
  const href = normalizeHttpActionUrl(actionUrl)
  if (href === null) return null
  const allowed = new Set<string>()
  for (const candidate of allowedOrigins ?? []) {
    if (typeof candidate !== 'string') continue
    const trimmed = candidate.trim()
    if (trimmed === '' || trimmed.length > MAX_QUOTA_ACTION_URL_LENGTH) continue
    if (CONTROL_CHARS_RE.test(trimmed)) continue
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
      if (parsed.hostname === '' || parsed.origin === 'null') continue
      allowed.add(parsed.origin)
    } catch {
    }
  }
  if (allowed.size === 0) return null
  const targetOrigin = new URL(href).origin
  return allowed.has(targetOrigin) ? href : null
}

export interface RelayQuotaClassification {
  readonly state: RelayQuotaState
  readonly level: RelayQuotaLevel
  readonly hardStop: boolean
  readonly softThrottle: boolean
}

export function classifyRelayQuotaState(
  state: RelayQuotaState,
  exhaustedFlag: boolean,
): RelayQuotaClassification {
  if (exhaustedFlag === true || state.hardStopped === true) {
    return {
      state: { ...state, level: 'exhausted', softThrottled: false, hardStopped: true },
      level: 'exhausted',
      hardStop: true,
      softThrottle: false,
    }
  }
  if (state.level === 'ok') {
    return {
      state: { ...state, softThrottled: false, hardStopped: false },
      level: 'ok',
      hardStop: false,
      softThrottle: false,
    }
  }
  if (state.softThrottled === true) {
    return {
      state: { ...state, level: 'exhausted', softThrottled: true, hardStopped: false },
      level: 'exhausted',
      hardStop: false,
      softThrottle: true,
    }
  }
  if (state.level === 'exhausted') {
    return {
      state: { ...state, level: 'exhausted', softThrottled: false, hardStopped: true },
      level: 'exhausted',
      hardStop: true,
      softThrottle: false,
    }
  }
  return {
    state: { ...state, softThrottled: false, hardStopped: false },
    level: state.level,
    hardStop: false,
    softThrottle: false,
  }
}

export function parseRelayQuotaState(
  raw: unknown,
  allowedOrigins?: readonly (string | null | undefined)[] | null,
): RelayQuotaState | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const level = record['level']
  if (typeof level !== 'string' || !(RELAY_QUOTA_LEVELS as readonly string[]).includes(level)) return null
  const pct = record['pct']
  const usedBytes = record['usedBytes']
  const baseQuotaBytes = record['baseQuotaBytes']
  const packRemainingBytes = record['packRemainingBytes']
  if (typeof pct !== 'number' || !Number.isSafeInteger(pct) || pct < 0) return null
  if (typeof usedBytes !== 'number' || !Number.isSafeInteger(usedBytes) || usedBytes < 0) return null
  if (typeof baseQuotaBytes !== 'number' || !Number.isSafeInteger(baseQuotaBytes) || baseQuotaBytes <= 0) return null
  if (typeof packRemainingBytes !== 'number' || !Number.isSafeInteger(packRemainingBytes) || packRemainingBytes < 0) return null
  const softThrottled = record['softThrottled']
  const hardStopped = record['hardStopped']
  if (typeof softThrottled !== 'boolean' || typeof hardStopped !== 'boolean') return null
  const rawPackTotal = record['packTotalBytes']
  const packTotalBytes =
    typeof rawPackTotal === 'number'
    && Number.isSafeInteger(rawPackTotal)
    && rawPackTotal > 0
    && rawPackTotal >= packRemainingBytes
    && packRemainingBytes > 0
      ? rawPackTotal
      : undefined
  const rawRate = record['softThrottleRateKbps']
  const softThrottleRateKbps =
    typeof rawRate === 'number' && Number.isFinite(rawRate) && rawRate > 0 && rawRate <= 1_000_000_000
      ? rawRate
      : undefined
  const rawKind = record['actionKind']
  const actionKind = rawKind === 'topup' || rawKind === 'upgrade' ? rawKind : undefined
  const rawAction = record['actionUrl']
  let actionUrl: string | undefined
  if (rawAction !== undefined && rawAction !== null) {
    if (allowedOrigins !== undefined) {
      const safe = safeQuotaActionHref(rawAction, allowedOrigins)
      if (safe !== null) actionUrl = safe
    } else {
      const normalized = normalizeHttpActionUrl(rawAction)
      if (normalized !== null) actionUrl = normalized
    }
  }
  const parsedState: RelayQuotaState = {
    level: level as RelayQuotaLevel,
    pct,
    usedBytes,
    baseQuotaBytes,
    packRemainingBytes,
    ...(packTotalBytes !== undefined ? { packTotalBytes } : {}),
    softThrottled,
    hardStopped,
    ...(softThrottleRateKbps !== undefined ? { softThrottleRateKbps } : {}),
    ...(actionUrl !== undefined ? { actionUrl } : {}),
    ...(actionKind !== undefined ? { actionKind } : {}),
  }
  return classifyRelayQuotaState(parsedState, false).state
}

export function versionDismissKey(
  kind: 'gateway' | 'plugin',
  consoleOrigin: string,
  targetVersion: string,
): string {
  const originPart = sanitizeConsoleOrigin(consoleOrigin) ?? 'global'
  const versionPart = parseSemver(targetVersion)?.normalized ?? targetVersion.trim()
  return `zr:version-dismiss:${kind}:${originPart}:${versionPart}`
}
