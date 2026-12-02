import type { CliExecutionContext } from './context.js';
import type { CliTranslator } from './i18n.js';
export type OfficialOAuthMode = 'browser' | 'device';
export interface OfficialNetwork {
    id: string;
    name: string;
    admissionMode: 'key' | 'manual' | 'both';
    frozen?: boolean;
}
export interface OfficialRelayDescriptor {
    relayId: string;
    origin: string;
    name?: string;
}
export interface RelayProbeSample {
    relayId: string;
    name?: string;
    rttMs: number | null;
}
export type OfficialPairingOutcome = {
    ok: true;
    networkId: string;
    networkName: string;
    preferredRelayId: string | null;
    account: string;
} | {
    ok: false;
    code: string;
    exitCode: number;
};
export declare function officialHostOf(origin?: string): string;
export declare function isHeadlessTerminal(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): boolean;
export declare function openBrowserUrlDefault(url: string, platform?: NodeJS.Platform): Promise<boolean>;
export declare function probeRelayEdges(relays: readonly OfficialRelayDescriptor[], fetchImpl?: typeof fetch, signal?: AbortSignal): Promise<RelayProbeSample[]>;
export declare function formatPairingError(t: CliTranslator, code: string): string;
export interface OfficialPairingOptions {
    mode?: OfficialOAuthMode | undefined;
    initialNetworkId?: string | undefined;
    forceFreshAuth?: boolean | undefined;
}
export declare function runOfficialPairingFlow(ctx: CliExecutionContext, human: {
    isTTY?: boolean;
    write(text: string): void;
}, options?: OfficialPairingOptions): Promise<OfficialPairingOutcome>;
//# sourceMappingURL=peer-oauth.d.ts.map