import type { Readable, Writable } from 'node:stream';
import { discoverCliSockets } from './ipc-client.js';
import type { CliIpcClient, CliPingResponse } from './ipc-client.js';
import type { CliTranslator } from './i18n.js';
export interface CliMultiSelection {
    indices: number[];
    customNames: string[];
}
export interface CliPrompter {
    selectOne(question: string, choices: readonly string[], defaultIndex: number): Promise<number>;
    selectMulti(question: string, choices: readonly string[], defaultIndices: readonly number[], allowCustomInput?: boolean): Promise<CliMultiSelection>;
    inputText(question: string, defaultValue?: string, validate?: (value: string) => string | undefined): Promise<string>;
    inputSecret?(question: string): Promise<string>;
    confirm(question: string, defaultYes?: boolean): Promise<boolean>;
    setTranslator?(t: CliTranslator): void;
    close(): void;
}
/** Raised when a required value is missing in a run that must not prompt
 * (`!isTTY` or `--yes`). Carries the option name so the top level can render
 * one precise bilingual line instead of a stack trace. */
export declare class MissingRequiredOptionError extends Error {
    readonly optionName: string;
    constructor(optionName: string);
}
export declare function isInteractiveSession(args: {
    options: {
        yes: boolean;
    };
}, isTty: boolean): boolean;
export declare function promptOrFail<T>(params: {
    optionName: string;
    interactive: boolean;
    provided: T | undefined;
    ask: () => Promise<T>;
}): Promise<T>;
export declare function createReadlinePrompter(input?: Readable, output?: Writable, t?: CliTranslator, env?: NodeJS.ProcessEnv): CliPrompter;
export interface CandidateProfile {
    name: string;
    installed: boolean;
}
export declare function scanCandidateProfiles(dshHome: string): CandidateProfile[];
export declare function resolveCommandOnPath(command: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string | undefined;
export interface SpawnDshPluginAddOptions {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
}
export declare function spawnDshPluginAdd(command: string, args: readonly string[], options?: SpawnDshPluginAddOptions): Promise<number>;
export interface EnsurePluginInstalledOptions {
    dshHome: string;
    profileFlag?: readonly string[];
    interactive?: boolean;
    prompter?: CliPrompter;
    spawnCommand?: (command: string, args: readonly string[]) => Promise<number>;
    stdout?: {
        write(text: string): void;
    };
    t?: CliTranslator;
}
export interface EnsurePluginInstalledResult {
    ok: boolean;
    code: 'ok' | 'desktop-refused' | 'install-failed' | 'no-profiles';
    targets: string[];
    preferredProfile: string | undefined;
    installedNow: string[];
    selectedBy: 'flag' | 'prompt' | 'default' | 'already-installed';
    failedProfile?: string;
    manualCommand?: string;
}
/**
 * Make sure `dsh-zen-remote` is installed into at least one usable profile:
 * explicit `--profile` wins; otherwise an already-installed profile ends the
 * flow; otherwise an interactive TTY multi-selects from the candidate scan
 * (default-checked `web`, manual names welcome) and a non-interactive run
 * defaults to `web`. Each selected profile gets
 * `dsh plugin --profile <name> add dsh-zen-remote`; a failure prints the
 * verbatim manual command and reports `install-failed`. `desktop` is
 * refused everywhere — the DeepSeek Harness app owns that profile.
 */
export declare function ensurePluginInstalled(options: EnsurePluginInstalledOptions): Promise<EnsurePluginInstalledResult>;
export interface ExecProbeResult {
    code: number;
    stdout: string;
}
export type ExecProbe = (command: string, args: readonly string[]) => Promise<ExecProbeResult>;
export interface EnsureDshRunningOptions {
    dshHome: string;
    targetRole?: 'host' | 'client';
    preferredProfile?: string;
    waitSeconds?: number;
    explicitSocket?: string;
    platform?: NodeJS.Platform;
    uid?: number;
    execProbe?: ExecProbe;
    discover?: typeof discoverCliSockets;
    macosAppPath?: string;
    systemUnitDir?: string;
    stdout?: {
        write(text: string): void;
    };
    t?: CliTranslator;
}
export type EnsureDshRunningResult = {
    started: true;
    client: CliIpcClient;
    socketPath: string;
    ping: CliPingResponse;
} | {
    started: false;
    outcome: 'permission-denied' | 'no-daemon' | 'timeout';
    message: string;
};
export declare function execProbeReal(command: string, args: readonly string[]): Promise<ExecProbeResult>;
export declare function ensureDshRunning(options: EnsureDshRunningOptions): Promise<EnsureDshRunningResult>;
//# sourceMappingURL=bootstrap.d.ts.map