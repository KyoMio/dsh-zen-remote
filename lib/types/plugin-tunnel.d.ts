import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BridgeRegistry, NormalizedBridgeRoute, NormalizedDeclaration } from './plugin-bridge.js';
import type { PluginLoopback } from './plugin-loopback.js';
/** The shared validation verdict for the two plugin routes (PB-3, reused by
 * the tunnel open in PB-10): the whole chain from the coordinate headers to
 * the consent wall, minus each route's own extras (the method check for
 * `v1/plugin`, the upgrade mark here). First failure wins, in this order.
 * `bufferedBody` carries a json-body route's request bytes (PB-24: the share
 * check must read the located id, so the body is consumed by validating) —
 * the loopback sends THIS buffer, never a re-read of the request. */
export type PluginCallValidation = {
    ok: true;
    declaration: NormalizedDeclaration;
    route: NormalizedBridgeRoute;
    params: URLSearchParams;
    sessionId: string;
    normalizedQuery: string;
    bufferedBody?: Buffer;
} | {
    ok: false;
    status: number;
    code: string;
};
/** The json-body locator's body reader (PB-24): the caller owns the request
 * stream — `v1/plugin` buffers it bounded by the route's `maxBody` (413 past
 * the cap, mirroring the adapter half's discipline), the tunnel open omits
 * the reader entirely (an open request is empty-bodied by contract). Since
 * PB-26b that open-phase gap is fine for an `upgrade: true` route — its ids
 * ride the LATER WebSocket text frames and the send gate share-checks each
 * one — while a NON-upgrade json-body route still refuses at open: nothing
 * would ever own its ids. */
export type PluginCallBodyReader = (maxBody: number) => Promise<{
    kind: 'body';
    buffered: Buffer;
    parsed?: unknown;
} | {
    kind: 'over';
} | {
    kind: 'corrupt';
}>;
export declare function validatePluginCall(bridge: {
    registry: BridgeRegistry;
    getConsent: (device?: string) => Record<string, boolean>;
}, coords: {
    pluginName: string;
    pluginVersion: string;
    pluginDigest: string;
    routePath: string;
    rawQuery: string;
}, isAccessible: (sessionId: string) => boolean, readJsonBody?: PluginCallBodyReader, device?: string): Promise<PluginCallValidation>;
/** Largest single downstream data LINE (base64 will inflate by 4/3 — the cap
 * is on the RAW bytes carried, and the line stays well under typical proxy
 * line limits this way). */
export declare const TUNNEL_DOWN_CHUNK_BYTES: number;
/** Largest upstream send chunk (the wire body of one `send`). */
export declare const TUNNEL_UP_CHUNK_BYTES: number;
/** Concurrent tunnels per device. */
export declare const MAX_TUNNELS_PER_DEVICE = 8;
/** One RFC 6455 frame split off a byte stream. */
export interface Rfc6455Frame {
    opcode: number;
    fin: boolean;
    /** The payload with the client mask removed (both directions parse; the
     * mask belongs to client frames only and is undone here either way). */
    payload: Buffer;
    /** The frame's complete wire bytes, mask included — the verbatim form a
     * validated frame is forwarded in. */
    raw: Buffer;
}
/** The frame-size cap the gate parses (per frame, declared length): a
 * browser watch frame is a few KiB at most, and an unbounded declared
 * length would let a broken sender grow the parse buffer forever. */
export declare const MAX_GATE_FRAME_BYTES: number;
/** Split the COMPLETE frames at the front of `buffer` — client frames
 * (masked) and server frames (unmasked) alike. A partial frame at the tail
 * stays unconsumed for the next chunk; `violated` reports a frame whose
 * DECLARED length exceeds {@link MAX_GATE_FRAME_BYTES} (the caller refuses,
 * never waits for bytes that must not arrive). */
export declare function parseRfc6455Frames(buffer: Buffer): {
    frames: Rfc6455Frame[];
    consumed: number;
    violated: boolean;
};
/** Encode one RFC 6455 frame. `mask: true` produces the CLIENT side's
 * masked form (4 fresh random bytes, payload XORed) — the bytes the sub-
 * client forwards must look like the browser's own. `false` is the server
 * side's plain form (frames toward the browser). `fin` (default true) is
 * the frame's FIN bit — a fragmented frame keeps its fragmentation shape
 * when the gate re-frames it. */
export declare function encodeRfc6455Frame(opcode: number, payload: Buffer, mask: boolean, fin?: boolean): Buffer;
export interface CreatePluginTunnelOptions {
    bridge: {
        registry: BridgeRegistry;
        getConsent: (device?: string) => Record<string, boolean>;
        loopback: PluginLoopback;
    };
    /** The loopback web server bind, re-read per tunnel (same live discipline
     * as every target read in this plugin). */
    getTarget: () => {
        protocol: 'http:' | 'https:';
        port: number;
    };
    isAccessible: (sessionId: string) => boolean;
    /** Heartbeat interval for the open stream (the ping lines). */
    heartbeatMs: number;
    /** Per-apply in-memory loopback marker bypassing `installPluginRouteIntercept`
     * when both halves run on the same `webServer` (peer mode). */
    loopbackSecret?: string;
}
export interface PluginTunnelRoutes {
    /** `POST relay/v1/plugin-tunnel/open`. */
    open(req: IncomingMessage, res: ServerResponse): Promise<void>;
    /** `POST relay/v1/plugin-tunnel/send`. */
    send(req: IncomingMessage, res: ServerResponse): Promise<void>;
    /** `POST relay/v1/plugin-tunnel/close`. */
    close(req: IncomingMessage, res: ServerResponse): Promise<void>;
    /** Live tunnel count (the settings diagnostics). */
    tunnelCount(): number;
}
/** The tunnel table: id → the live entry. Every teardown path removes its
 * own entry exactly once. */
export declare function createPluginTunnel(options: CreatePluginTunnelOptions): PluginTunnelRoutes;
//# sourceMappingURL=plugin-tunnel.d.ts.map