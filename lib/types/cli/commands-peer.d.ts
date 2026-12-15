import type { CliExecutionContext } from './context.js';
export declare function switchToPeerRole(ctx: CliExecutionContext): Promise<boolean>;
/**
 * `peer join [inviteUri] [--invite <uri>] [--name <本机名>] [--yes]
 * [--no-wait] [--json]` — the full join flow: the role gate (with the
 * `--yes` / interactive switch that keeps the gateway channel alive), the
 * invite link, the optional display name, the join POST, and the bounded
 * wait for REAL readiness (PC-14b): only authorized + sync.ready exits 0
 * with the three lights green; revoked / paused / mismatch / an identity
 * block fail immediately; the budget ends non-zero with the last actual
 * state; `--no-wait` claims `submitted` only (JSON names `submitted` and
 * `ready` apart); Ctrl-C ends bounded with the 130 convention, keeping the
 * submitted request's progress — never a leave.
 *
 * Fix1 hardening: the cancel signal and the hard wall-clock deadline cut the
 * IN-FLIGHT status request itself (the socket idle timeout is not a wall
 * clock — a slow drip of legal bytes keeps resetting it), a ready answer
 * that lands past the deadline counts for nothing, the third light obeys
 * the same verdict the exit code will, and `--json` runs print exactly one
 * JSON document on stdout with every human line on stderr — failures
 * included (`ok:false` / `submitted` / `ready:false` / `reason`).
 */
export interface PeerJoinHooks {
    onPathPicked?: (path: 'official_oauth' | 'self_hosted_invite') => Promise<void> | void;
    officialPairingOrigin?: string | undefined;
    roleAlreadyConfirmed?: boolean | undefined;
    commitPeerRole?: (() => Promise<boolean>) | undefined;
}
export declare function checkOfficialTargetBlocked(ctx: CliExecutionContext, targetInput: string, officialOrigin: string, hooks?: Pick<PeerJoinHooks, 'onPathPicked'>): Promise<'not-official' | 'switch-oauth' | 'blocked'>;
export declare function runPeerJoinCommand(ctx: CliExecutionContext, hooks?: PeerJoinHooks): Promise<number>;
export declare function runPeerStatusCommand(ctx: CliExecutionContext): Promise<number>;
export declare function runPeerTrustCommand(ctx: CliExecutionContext): Promise<number>;
export declare function runPeerLeaveCommand(ctx: CliExecutionContext): Promise<number>;
//# sourceMappingURL=commands-peer.d.ts.map