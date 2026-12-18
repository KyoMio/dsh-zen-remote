export interface WizardRelayProbeTarget {
    relayId: string;
    origin: string;
    name?: string;
}
export interface WizardRelayProbeOutcome {
    relayId: string;
    name?: string;
    rttMs: number | null;
    p50Ms?: number;
    rttvarMs?: number;
    lossRate?: number;
    scoreMs?: number;
    egressTag?: string | null;
    identityVerified?: boolean;
}
/**
 * Parse the browser-supplied relay list at the route boundary. Each entry
 * must be a canonical public HTTPS origin with a valid relay id; anything
 * else rejects the whole request so the route can never act as an open proxy.
 */
export declare function parseWizardRelayProbeTargets(input: unknown): WizardRelayProbeTarget[] | null;
/**
 * Node-direct B2 probe for the wizard: cold warm-up + steady keep-alive RTTs
 * over each validated relay origin, never through a browser/system proxy.
 */
export declare function probeWizardRelayTargets(targets: readonly WizardRelayProbeTarget[], options?: {
    signal?: AbortSignal;
}): Promise<WizardRelayProbeOutcome[]>;
//# sourceMappingURL=relay-probe.d.ts.map