/**
 * CLI-2 command-line parsing: the whole `dsh-zen-remote` grammar in one pure
 * function. It answers WHAT the user asked for — command routing, option
 * values, targets — and deliberately does not VALIDATE cross-field rules
 * (role gates, required targets): the command layer renders those verdicts
 * through the i18n dictionary. Two things the parser does decide on its own:
 * an unknown `--role` value is flagged `roleIssue` (`host` / `client` /
 * `peer` are all legal since PG-10), and `--debug`'s optional path argument
 * is consumed only when it does not look like another flag.
 *
 * Global flags may appear before or after the command word; the leading
 * positional tokens ARE the command (`host device revoke dev-7` → three
 * command words + one target), everything flag-like is an option.
 */
export declare class BadOptionValueError extends Error {
    readonly optionName: string;
    readonly value: string;
    constructor(optionName: string, value: string);
}
export type CliCommand = 'help' | 'version' | 'unknown' | 'setup' | 'status' | 'telemetry.on' | 'telemetry.off' | 'telemetry.status' | 'telemetry.preview' | 'host.device.pair' | 'host.device.list' | 'host.device.revoke' | 'host.ingress.start' | 'host.ingress.stop' | 'host.ingress.verify' | 'host.ingress.snippet' | 'client.pair' | 'client.unpair' | 'client.list' | 'peer.join' | 'peer.status' | 'peer.trust' | 'peer.leave';
/** Why a `--role` value cannot be used as-is. `invalid` covers everything
 * the vocabulary does not know. Absent when the value is `host`, `client`
 * or `peer` — all three are legal since PG-10. */
export type CliRoleIssue = 'invalid';
export interface CliOptions {
    lang?: string;
    json: boolean;
    yes: boolean;
    noWait: boolean;
    /** Explicit IPC socket path; discovery probes only this when present. */
    socket?: string;
    wait: number;
    debug: boolean;
    debugPath?: string;
    role?: string;
    roleIssue?: CliRoleIssue;
    profile?: string[];
    ingress?: string;
    /** `--mode` — a synonym of `--ingress`, kept separately for callers that
     * want to know which spelling the user used. */
    mode?: string;
    domain?: string;
    cfToken?: string;
    email?: string;
    password?: string;
    network?: string;
    httpsPort?: number;
    publicUrl?: string;
    tunnelId?: string;
    proxy?: string;
    deviceRole?: string;
    hostUrl?: string;
    code?: string;
    name?: string;
    /** `--invite <uri>` — the `zr-net(s)://` invite link of the virtual
     * network a peer node joins. */
    invite?: string;
    oauth?: boolean;
    oauthBrowser?: boolean;
    oauthDevice?: boolean;
    telemetry?: 'on' | 'off';
    telemetryPreview?: boolean;
    relay?: string;
    all: boolean;
    /** Unrecognized `--flags`, collected instead of crashing — the command
     * layer decides whether to warn. */
    unknownFlags: string[];
}
export interface ParsedCliArgs {
    command: CliCommand;
    options: CliOptions;
    /** The positional argument after the command words (a device id, a host
     * URL, an entry id). `--all` as the revoke/unpair target becomes
     * `options.all` instead. */
    target?: string;
    unknownCommand?: string;
}
/**
 * Parse `argv` (without the node binary and script path) into a structured
 * command. `--help` / `-h` anywhere wins over everything, then `--version` /
 * `-v`; flags with no command still route to `help` (running the binary bare
 * must not fall into the interactive wizard).
 */
export declare function parseCliArgs(argv: readonly string[]): ParsedCliArgs;
//# sourceMappingURL=args.d.ts.map