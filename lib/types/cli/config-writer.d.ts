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
/**
 * Remove `keys` from EVERY `- id: dsh-zen-remote` (or bare `id:`) entry's
 * `config:` block, purely textually: a key line and its deeper-indented
 * children disappear, every other line — comments, other plugins' blocks,
 * formatting — survives byte for byte. A block emptied by the removal keeps
 * a `config: {}` line (an entry with no config key at all changes loader
 * semantics). No match, no change: the same string comes back.
 */
export declare function unshadowPatchYml(text: string, keys: readonly string[]): string;
export declare function writeCliConfig(options: WriteCliConfigOptions): WriteCliConfigResult;
//# sourceMappingURL=config-writer.d.ts.map