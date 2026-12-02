import type { CliLang } from './i18n.js';
/** Raised when the user cancels an interactive TTY prompt via Ctrl-C. */
export declare class PromptAbortedError extends Error {
    constructor();
}
export interface CliTheme {
    readonly enabled: boolean;
    bold(text: string): string;
    dim(text: string): string;
    cyan(text: string): string;
    green(text: string): string;
    yellow(text: string): string;
    red(text: string): string;
    underline(text: string): string;
    inverse(text: string): string;
}
export declare function shouldUseColor(out: {
    isTTY?: boolean;
} | undefined, env?: NodeJS.ProcessEnv): boolean;
export declare function createCliTheme(out?: {
    isTTY?: boolean;
    write(text: string): void;
}, env?: NodeJS.ProcessEnv): CliTheme;
export declare function stripAnsi(text: string): string;
export declare function displayWidth(text: string): number;
export type BoxTone = 'brand' | 'ok' | 'warn' | 'err';
export declare function renderBox(theme: CliTheme, title: string | undefined, lines: readonly string[], tone?: BoxTone): string;
export declare function renderBanner(theme: CliTheme, name: string, version: string, subtitle: string): string;
export declare function renderStepHeader(theme: CliTheme, title: string): string;
export declare function formatLatency(theme: CliTheme, rttMs: number | null, unavailableLabel: string): string;
export interface CliSpinner {
    update(text: string): void;
    succeed(text: string): void;
    fail(text: string): void;
    stop(clear?: boolean): void;
}
export declare function createSpinner(out: {
    isTTY?: boolean;
    write(text: string): void;
}, theme: CliTheme, initialText: string): CliSpinner;
export declare function isExplicitLangOption(langFlag: string | undefined, env?: NodeJS.ProcessEnv): boolean;
export declare function langLabel(lang: CliLang): string;
//# sourceMappingURL=ui.d.ts.map