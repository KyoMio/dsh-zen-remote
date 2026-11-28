/**
 * CLI-3: the execution context every command function receives. One bag with
 * everything a command needs but never constructs itself — the parsed
 * grammar, the live IPC client, the translator, and the interactivity
 * verdict — plus the seams tests inject (a clock, a poll interval, an
 * alternate working directory). Pure types: the real builder is CLI-5's
 * main.ts; the tests assemble the object literal directly.
 */
import type { ParsedCliArgs } from './args.js';
import type { CliIpcClient } from './ipc-client.js';
import type { CliTranslator } from './i18n.js';
import type { CliPrompter } from './bootstrap.js';
export interface CliExecutionContext {
    args: ParsedCliArgs;
    ipc: CliIpcClient;
    t: CliTranslator;
    interactive: boolean;
    prompter?: CliPrompter;
    stdout: {
        write(text: string): void;
    };
    stderr?: {
        write(text: string): void;
    };
    now?: () => Date;
    cwd?: string;
    pollIntervalMs?: number;
    abortSignal?: AbortSignal;
}
//# sourceMappingURL=context.d.ts.map