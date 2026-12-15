import { type TelemetryBatch, type TelemetryDailyCounters, type TelemetryDurationBucket, type TelemetryErrorCode, type TelemetryGatewayKind, type TelemetryHeartbeatBuckets, type TelemetryHeartbeatFlags, type TelemetryIngressMode, type TelemetryPlatform, type TelemetryRole, type TelemetrySetupOutcome, type TelemetrySetupPath, type TelemetrySetupStage, type TelemetrySubsystem, type TelemetrySurface, type TelemetryArch } from './schema.js';
export interface TelemetryGatewayDevice {
    id: string;
    role?: 'web' | 'desktop-client';
    kind?: 'phone' | 'desktop' | 'auto';
    lastSeen?: number;
}
export interface TelemetrySnapshot {
    pluginVersion: string;
    dshMinor: string;
    platform: TelemetryPlatform;
    arch: TelemetryArch;
    role: TelemetryRole;
    gatewayKind: TelemetryGatewayKind;
    ingressMode: TelemetryIngressMode;
    flags: TelemetryHeartbeatFlags;
    buckets: TelemetryHeartbeatBuckets;
}
export interface TelemetryClock {
    now: () => number;
    setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
    setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
    clearInterval: (handle: ReturnType<typeof setInterval>) => void;
}
export type TelemetryPayloadOutcome = 'ok' | 'http_error' | 'network_error';
export interface TelemetryPreviewPayloadEntry {
    sentAt: number;
    endpoint: string;
    outcome: TelemetryPayloadOutcome;
    httpStatus?: number;
    batch: TelemetryBatch;
}
export interface TelemetryAckResult extends TelemetryPreviewResult {
    persisted: boolean;
    applied: boolean;
}
export type TelemetryHardDisableReason = 'ZR_TELEMETRY' | 'DO_NOT_TRACK' | 'ZR_OFFICIAL_PAIRING_ORIGIN' | 'no_official_origin';
export interface TelemetryPreviewResult {
    ok: true;
    enabled: boolean;
    effectiveEnabled: boolean;
    optedOut: boolean;
    prompted: boolean;
    envDisabled: boolean;
    envDisabledReason?: TelemetryHardDisableReason;
    endpoint: string | null;
    installHashPreview?: string;
    recentPayloads: TelemetryPreviewPayloadEntry[];
    pendingCount: number;
    nextSampleBatch: TelemetryBatch | null;
}
export interface TelemetrySetupStepInput {
    flowId: string;
    surface: TelemetrySurface;
    role?: TelemetryRole;
    path: TelemetrySetupPath;
    stage: TelemetrySetupStage;
    outcome: TelemetrySetupOutcome;
    errorCode?: TelemetryErrorCode;
    durationBucket?: TelemetryDurationBucket;
}
export interface TelemetryErrorInput {
    subsystem: TelemetrySubsystem;
    errorCode: TelemetryErrorCode;
    httpStatus?: number;
}
export interface CreateTelemetryClientOptions {
    stateFile: string;
    env?: NodeJS.ProcessEnv;
    officialOrigin?: string;
    getEnabled: () => boolean;
    setEnabled?: (enabled: boolean) => Promise<boolean> | boolean;
    getSnapshot: () => TelemetrySnapshot;
    refreshGatewayDevices?: () => Promise<readonly TelemetryGatewayDevice[] | undefined>;
    fetchImpl?: typeof fetch;
    clock?: TelemetryClock;
    initialHeartbeatDelayMs?: number;
    flushIntervalMs?: number;
    heartbeatCheckIntervalMs?: number;
    counterPersistDelayMs?: number;
    transitionDebounceMs?: number;
    fetchTimeoutMs?: number;
}
export interface TelemetryClient {
    start: () => void;
    stop: () => void;
    refreshConfig: () => void;
    notifyStateChanged: () => void;
    flush: (options?: {
        forceHeartbeatCheck?: boolean;
    }) => Promise<void>;
    preview: () => TelemetryPreviewResult;
    ack: (input: {
        enabled: boolean;
        persist?: boolean;
        disclosed?: boolean;
    }) => Promise<TelemetryAckResult>;
    recordSetupStep: (input: TelemetrySetupStepInput) => void;
    recordError: (input: TelemetryErrorInput) => void;
    incrementCounter: (key: keyof TelemetryDailyCounters, delta?: number) => void;
    observeGatewayDevices: (devices: readonly TelemetryGatewayDevice[]) => void;
}
export declare function createTelemetryClient(options: CreateTelemetryClientOptions): TelemetryClient;
//# sourceMappingURL=client.d.ts.map