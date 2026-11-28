interface StorageLike {
    getItem(key: string): string | null;
}
export interface CurrentSessionReporterOptions {
    storage?: StorageLike;
    fetchImpl?: (url: string, init: RequestInit) => Promise<unknown>;
    probeRole?: () => Promise<'host' | 'client' | 'peer' | undefined>;
    route?: string;
    intervalMs?: number;
    resendIntervalMs?: number;
    getLang?: () => 'zh' | 'en' | undefined;
}
export declare function startCurrentSessionReporter(options?: CurrentSessionReporterOptions): () => void;
export declare function mountCurrentSessionReporter(ctx: {
    effect(fn: () => () => void, name: string): void;
}, options?: CurrentSessionReporterOptions): void;
export {};
//# sourceMappingURL=current-session-report.d.ts.map