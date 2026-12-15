export declare function requireNetworkId(value: unknown, name: string): string;
export interface ParsedInviteUri {
    rawHost: string;
    hostname: string;
    port: number;
    wsUrl: string;
    httpOrigin: string;
    networkId: string;
    joinKey?: string | undefined;
    defaultTls: boolean;
}
export declare const PEER_INVITE_DEFAULT_PORT = 19393;
export declare function isLoopbackOrPrivateHostname(hostname: string): boolean;
export declare function parseInviteUri(input: string): ParsedInviteUri | null;
export declare function formatInviteUri(params: {
    host: string;
    networkId: string;
    joinKey?: string;
    tls?: boolean;
    scheme?: 'zr-net' | 'zr-nets' | 'zr-net+insecure';
}): string;
export type ParsedGatewayJoinInput = {
    kind: 'invite';
    inviteUri: string;
    parsed: ParsedInviteUri;
} | {
    kind: 'gateway';
    rawHost: string;
    hostname: string;
    port: number;
    schemeMode: 'http' | 'https' | 'auto';
    networkId?: string;
};
export declare function parseGatewayJoinInput(input: string): ParsedGatewayJoinInput | null;
export declare function buildKeylessInviteUri(params: {
    rawHost: string;
    hostname: string;
    port: number;
    tls: boolean;
    networkId: string;
}): string;
export type AssembleInviteErrorCode = 'bad-adv-gateway' | 'bad-adv-network-id' | 'bad-adv-join-key';
export declare function assembleInviteUri(input: {
    gatewayAddress: string;
    networkId: string;
    joinKey?: string;
}): {
    ok: true;
    inviteUri: string;
} | {
    ok: false;
    code: AssembleInviteErrorCode;
};
export declare function isOfficialGatewayHost(input: string | null | undefined, expectedOrigin: string | null | undefined): boolean;
//# sourceMappingURL=invite.d.ts.map