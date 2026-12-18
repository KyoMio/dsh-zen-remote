export declare const HOSTED_MAGIC = 23112;
export declare const HOSTED_VERSION = 1;
export declare const HOSTED_HEADER_BYTES = 16;
export declare const HOSTED_MAX_PAYLOAD_BYTES = 32768;
export declare const HOSTED_DEFAULT_WINDOW_BYTES: number;
export declare const HOSTED_MAX_WINDOW_BYTES: number;
export declare const HOSTED_CREDIT_THRESHOLD_RATIO = 0.5;
export declare const HOSTED_MAX_CONNS_PER_DEVICE = 32;
export declare const HOSTED_RELAY_ID_RE: RegExp;
export declare const HostedFrameType: {
    readonly OPEN: 1;
    readonly OPEN_OK: 2;
    readonly DATA: 3;
    readonly CREDIT: 4;
    readonly FIN: 5;
    readonly RST: 6;
};
export type HostedFrameTypeCode = (typeof HostedFrameType)[keyof typeof HostedFrameType];
export interface HostedFrameHeader {
    magic: number;
    version: number;
    type: HostedFrameTypeCode;
    connHash: number;
    streamSeq: number;
    payloadLen: number;
}
export interface HostedFrame {
    type: HostedFrameTypeCode;
    connHash: number;
    streamSeq: number;
    payload: Buffer;
}
export type HostedTransportMode = 'tls' | 'plain-http';
export interface HostedOpenMeta {
    v: 1;
    routeId: string;
    generation: number;
    connId: string;
    sni: string;
    clientIp: string;
    transport?: HostedTransportMode;
    ingressRelayId?: string;
    homeRelayId?: string;
}
export declare function isHostedRelayId(value: unknown): value is string;
export declare function fnv1a32(input: string): number;
export declare function isHostedFrameBuffer(buf: Uint8Array): boolean;
export declare function decodeHostedHeader(buf: Buffer): HostedFrameHeader | null;
export declare function decodeHostedFrame(buf: Buffer): HostedFrame | null;
export declare function encodeHostedFrame(type: HostedFrameTypeCode, connHash: number, streamSeq: number, payload?: Buffer): Buffer;
export declare function encodeOpenPayload(meta: HostedOpenMeta, initialBytes?: Buffer): Buffer;
export declare function parseOpenPayload(payload: Buffer): {
    meta: HostedOpenMeta;
    initialBytes: Buffer;
} | null;
//# sourceMappingURL=protocol.d.ts.map