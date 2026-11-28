import type { ClientContext } from '../compat/types.ts';
export interface RemoteDropEntryCounts {
    drop: number;
    picker: number;
    paste: number;
}
export interface RemoteDropDiagnostics {
    installed: boolean;
    notInstalledReason: string | undefined;
    intercepted: number;
    redispatched: number;
    blockedDirectories: number;
    passthrough: number;
    rewrapFailed: number;
    interceptedBy: RemoteDropEntryCounts;
    redirectedBy: RemoteDropEntryCounts;
    blockedBy: RemoteDropEntryCounts;
    passthroughBy: RemoteDropEntryCounts;
}
export declare function remoteDropDiagnostics(): RemoteDropDiagnostics;
export declare function mountRemoteDropGuard(ctx: ClientContext): void;
//# sourceMappingURL=remote-drop.d.ts.map