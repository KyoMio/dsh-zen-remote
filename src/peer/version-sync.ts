import { compareSemver, maxSemver, parseSemver } from '#shared-protocol/semver'
import type { ParsedSemver } from '#shared-protocol/semver'

export { compareSemver, maxSemver, parseSemver }
export type { ParsedSemver }

export const PEER_WIRE_COMPAT_LEVEL = 1

/**
 * Fallback version assumed only when an already-welcomed gateway omitted the
 * `gatewayVersion` field (the initial `0.1.0` release before version handshake).
 */
export const INFERRED_LEGACY_GATEWAY_VERSION = '0.1.0'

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

export function versionDismissKey(
  kind: 'gateway' | 'plugin',
  consoleOrigin: string,
  targetVersion: string,
): string {
  const originPart = sanitizeConsoleOrigin(consoleOrigin) ?? 'global'
  const versionPart = parseSemver(targetVersion)?.normalized ?? targetVersion.trim()
  return `zr:version-dismiss:${kind}:${originPart}:${versionPart}`
}
