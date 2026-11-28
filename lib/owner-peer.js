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
function isLive(peer) {
    if (peer === null || typeof peer !== 'object')
        return false;
    const signal = peer.signal;
    return !(signal instanceof AbortSignal) || !signal.aborted;
}
export function createOwnerPeerSource(getConnection) {
    let cached;
    return () => {
        let connection;
        try {
            const value = getConnection();
            connection = value !== null && typeof value === 'object' ? value : undefined;
        }
        catch {
            connection = undefined;
        }
        if (connection === undefined)
            return undefined;
        if (typeof connection.createPeer === 'function') {
            if (isLive(cached))
                return cached;
            cached = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' });
            return cached;
        }
        const browser = connection.browserPeer;
        return browser !== null && typeof browser === 'object' ? browser : undefined;
    };
}
export function withPeer(request, getPeer) {
    const peer = getPeer?.();
    return peer === undefined ? request : { ...request, peer };
}
export function createSharedApiFetchGetter(getConnection, getPeer = createOwnerPeerSource(getConnection)) {
    return () => {
        let connection;
        try {
            const value = getConnection();
            connection = value !== null && typeof value === 'object' ? value : undefined;
        }
        catch {
            connection = undefined;
        }
        const handler = connection?.createSharedFetchHandler?.('/api');
        const fetch = handler?.fetch;
        return typeof fetch === 'function' ? (request) => fetch.call(handler, request, getPeer()) : undefined;
    };
}
//# sourceMappingURL=owner-peer.js.map