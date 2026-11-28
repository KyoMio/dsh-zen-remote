/**
 * The owner Peer this plugin speaks as when it calls the typert gateway on
 * its own behalf (relay routes, admin projections, the intercept
 * self-check, the `$events` relay subscription).
 *
 * DSH 0.2.1-alpha.3 removed the gateway's implicit operator fallback
 * (`gateway.operatorPeer()`, `connection.operator` and the `OperatorPeer`
 * export are gone): every gateway call — `invoke`, `stream`,
 * `openWireStream`, `dispatchRpc` — now asserts a live Peer, and `$events` /
 * `$events/result` additionally demand `principal.kind === 'owner'` and
 * `interactions === 'answer'`, with the result answered by the SAME Peer that
 * opened the stream. The sanctioned in-process door is
 * `connection.createPeer({ principal: { kind: 'owner' }, interactions:
 * 'answer' })` (docs/upgrade-guide/v0.2.1-alpha.2/operator-connect), whose
 * Peer is disposed with the Context that read `connection`.
 *
 * Resolution order: a cached `createPeer` Peer (recreated once its scope is
 * disposed), else `connection.browserPeer` (also an owner/answer Peer),
 * else `undefined` — the pre-alpha.3 behavior, where the gateway itself
 * defaulted a missing Peer to its operator.
 */
export interface PeerLike {
    readonly signal?: AbortSignal;
}
export interface PeerConnectionLike {
    createPeer?: (options: {
        principal: {
            kind: 'owner';
        };
        interactions?: 'answer' | 'none';
    }) => unknown;
    browserPeer?: unknown;
}
export declare function createOwnerPeerSource(getConnection: () => unknown): () => unknown;
export declare function withPeer<T extends object>(request: T, getPeer: (() => unknown) | undefined): T & {
    peer?: unknown;
};
export declare function createSharedApiFetchGetter(getConnection: () => unknown, getPeer?: () => unknown): () => ((request: Request) => Promise<Response>) | undefined;
//# sourceMappingURL=owner-peer.d.ts.map