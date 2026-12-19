import type { ZenRemoteConfig } from '../config.js';
export declare const ENV_VAR_BY_FIELD: Readonly<Partial<Record<keyof ZenRemoteConfig, string>>>;
export interface WriteCliConfigOptions {
    dshHome: string;
    profileName?: string | undefined;
    row?: Record<string, unknown> | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    set?: Record<string, unknown> | undefined;
    unset?: readonly string[] | undefined;
    onAfterWrite?: (() => void) | undefined;
}
export type WriteCliConfigResult = {
    ok: true;
    values: ZenRemoteConfig;
} | {
    ok: false;
    code: 'env-shadowed';
    field: string;
    envVar: string;
};
export declare function applyUnshadowedRowKeys(dshHome: string, row: Record<string, unknown> | undefined): void;
export declare function clearUnshadowedRowKeys(dshHome: string, keys: readonly string[]): void;
export declare function unshadowPatchYml(text: string, keys: readonly string[]): string;
export declare function writeCliConfig(options: WriteCliConfigOptions): WriteCliConfigResult;
//# sourceMappingURL=config-writer.d.ts.map