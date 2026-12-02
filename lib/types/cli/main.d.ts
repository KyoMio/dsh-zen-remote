import type { CliPrompter, ExecProbe } from './bootstrap.js';
import { discoverCliSockets } from './ipc-client.js';
import type { CliTheme } from './ui.js';
export interface CliRuntimeDeps {
    env?: NodeJS.ProcessEnv;
    dshHome?: string;
    isTty?: boolean;
    stdout?: {
        isTTY?: boolean;
        write(text: string): void;
    };
    prompter?: CliPrompter;
    packageVersion?: string;
    platform?: NodeJS.Platform;
    uid?: number;
    macosAppPath?: string;
    systemUnitDir?: string;
    discover?: typeof discoverCliSockets;
    spawnCommand?: (command: string, args: readonly string[]) => Promise<number>;
    execProbe?: ExecProbe;
    now?: () => Date;
    cwd?: string;
    pollIntervalMs?: number;
    abortSignal?: AbortSignal;
    fetchImpl?: typeof fetch;
    openBrowser?: (url: string) => Promise<boolean>;
    theme?: CliTheme;
}
export declare function runCli(argv: readonly string[], deps?: CliRuntimeDeps): Promise<number>;
//# sourceMappingURL=main.d.ts.map