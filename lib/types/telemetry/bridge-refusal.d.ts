import type { TelemetryErrorCode } from './schema.js';
/**
 * Map a plugin-bridge refusal reason string into the bounded telemetry error
 * code enum, preserving coarse root-cause buckets for aggregate health charts.
 */
export declare function mapBridgeRefusalToTelemetryCode(reason: string): TelemetryErrorCode;
//# sourceMappingURL=bridge-refusal.d.ts.map