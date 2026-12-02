/**
 * Managed-Caddy process lifecycle (GW-3). The Caddyfile's content is
 * caddy.ts's job; this module owns everything with a heartbeat:
 *
 *   start: ensureBinary (GW-2, cached after the first download) →
 *          generateCaddyfile (typed refusals) → write the Caddyfile as a
 *          `.part` sibling → `caddy validate --config <part> --adapter
 *          caddyfile` → only on a clean validate rename it to the real
 *          path → `caddy run --config <Caddyfile>`. The ticket's "validate
 *          before write" is honored as validate-before-PUBLISH: the final
 *          Caddyfile on disk only ever holds bytes Caddy accepted, and a
 *          failed validate leaves neither a start nor a published file.
 *
 *   The Cloudflare API token travels in the child's ENVIRONMENT
 *   (`CF_API_TOKEN`, what the generated `{env.CF_API_TOKEN}` placeholder
 *   reads) — never in argv, which other processes on the machine can see.
 *
 *   Idempotency: start with a live process refuses (`already-running`) —
 *   switching configuration stops first (design: 切换路时先停旧进程再启新的).
 *   stop is idempotent; an exited child clears its own slot so a later
 *   start works. The host wiring hands stop to ctx.effect, so the row's
 *   disposal kills Caddy too.
 *
 * The subprocess service is structural (the tests feed a recorder), and
 * `fetch` is injectable for the ensureBinary step.
 */
import { type DownloadProgress } from './binary-io.js';
import { caddyDataDir, caddyfilePath, ingressDir, type BinaryPlatform } from './binary.js';
import { type CaddyfileInput } from './caddy.js';
/** The slice of DSH's subprocess service the manager drives (structural so
 * tests record instead of exec). */
export interface SubprocessHandleLike {
    terminate(): unknown;
    done: Promise<{
        exitCode?: number | null;
        signal?: string | null;
    }>;
}
export interface SubprocessServiceLike {
    spawn(options: {
        argv: string[];
        cwd?: string;
        env?: NodeJS.ProcessEnv;
        stdio?: unknown;
        graceMs?: number;
    }): SubprocessHandleLike;
}
export interface CaddyManagerOptions {
    subprocess: SubprocessServiceLike;
    dshHome: string;
    fetchImpl?: typeof fetch;
    platform?: BinaryPlatform;
    onProgress?: DownloadProgress;
    maxLogBytes?: number;
    autoRestart?: boolean;
    onCrashLoop?: (detail: string) => void;
}
export type CaddyStartResult = {
    ok: true;
    binaryPath: string;
    caddyfile: string;
    alreadyRunning: false;
} | {
    ok: false;
    error: 'already-running' | 'missing-token' | 'bad-config' | 'download-failed' | 'validate-failed' | 'spawn-failed';
    detail?: string;
    installUrl?: string;
};
export interface CaddyManager {
    start(input: Omit<CaddyfileInput, 'storageDir'> & {
        cfToken: unknown;
    }): Promise<CaddyStartResult>;
    stop(): void;
    isRunning(): boolean;
    runningCaddyfile(): string | undefined;
    hasStarted(): boolean;
}
export declare function createCaddyManager(options: CaddyManagerOptions): CaddyManager;
export { caddyDataDir, caddyfilePath, ingressDir };
//# sourceMappingURL=caddy-process.d.ts.map