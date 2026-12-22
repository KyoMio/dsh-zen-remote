import { TELEMETRY_ERROR_CODES, type TelemetryErrorCode } from './schema.js'

const VALID_TELEMETRY_ERROR_CODES: ReadonlySet<string> = new Set<string>(TELEMETRY_ERROR_CODES)
const FORBIDDEN_EXTRA_REASON_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

const BRIDGE_REFUSAL_TELEMETRY_MAP: ReadonlyMap<string, TelemetryErrorCode> = new Map<string, TelemetryErrorCode>([
  ['not-consented', 'bridge_not_consented'],
  ['consent-denied', 'bridge_not_consented'],
  ['consent-off', 'bridge_not_consented'],
  ['disabled', 'bridge_not_consented'],

  ['version-mismatch', 'bridge_version_mismatch'],
  ['unlisted-version', 'bridge_version_mismatch'],
  ['surface-mismatch', 'bridge_version_mismatch'],
  ['declaration-mismatch', 'bridge_version_mismatch'],
  ['plugin-mismatch', 'bridge_version_mismatch'],
  ['incompatible', 'bridge_version_mismatch'],
  ['server-too-old', 'bridge_version_mismatch'],

  ['not-on-server', 'bridge_not_on_server'],
  ['not-installed', 'bridge_not_on_server'],
  ['plugin-absent', 'bridge_not_on_server'],
  ['plugin-unknown', 'bridge_not_on_server'],

  ['route-denied', 'bridge_route_denied'],
  ['method-not-bridged', 'bridge_route_denied'],
  ['route-undeclared', 'bridge_route_denied'],
  ['method-undeclared', 'bridge_route_denied'],
  ['adapter-method-unknown', 'bridge_route_denied'],

  ['offline', 'bridge_offline'],
  ['disconnected', 'bridge_offline'],
  ['aborted', 'bridge_offline'],
])

/**
 * Map a plugin-bridge refusal reason string into the bounded telemetry error
 * code enum, preserving coarse root-cause buckets for aggregate health charts.
 * Core rules take precedence over caller-supplied `extraMappings`.
 */
export function mapBridgeRefusalToTelemetryCode(
  reason: string,
  extraMappings?: Readonly<Record<string, TelemetryErrorCode>> | ReadonlyMap<string, TelemetryErrorCode>,
): TelemetryErrorCode {
  const core = BRIDGE_REFUSAL_TELEMETRY_MAP.get(reason)
  if (core !== undefined) return core
  if (extraMappings !== undefined && !FORBIDDEN_EXTRA_REASON_KEYS.has(reason)) {
    let candidate: TelemetryErrorCode | undefined
    if (extraMappings instanceof Map) {
      candidate = extraMappings.get(reason)
    } else if (Object.prototype.hasOwnProperty.call(extraMappings, reason)) {
      candidate = (extraMappings as Readonly<Record<string, TelemetryErrorCode | undefined>>)[reason]
    }
    if (typeof candidate === 'string' && VALID_TELEMETRY_ERROR_CODES.has(candidate)) {
      return candidate
    }
  }
  return 'bridge_refused'
}
