export declare function isTransientRenameError(error: unknown): boolean;
export interface RenameRetryOptions {
    platform?: NodeJS.Platform;
    maxRetries?: number;
    baseDelayMs?: number;
    sleepFn?: (ms: number) => void;
    renameFn?: (srcPath: string, destPath: string) => void;
}
export declare function renameWithRetrySync(srcPath: string, destPath: string, options?: RenameRetryOptions): void;
export interface AtomicWriteOptions extends RenameRetryOptions {
    mode?: number;
    fsync?: boolean;
    strictChmod?: boolean;
    fallbackDirectWrite?: boolean;
}
export declare function atomicWriteFileSync(filePath: string, content: string | Uint8Array, options?: AtomicWriteOptions): void;
//# sourceMappingURL=fs-atomic.d.ts.map