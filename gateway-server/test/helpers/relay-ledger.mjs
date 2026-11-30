import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { TENANT_HASH } from './fixtures.mjs';

export async function exerciseRelayLedger(store, readDirections, migrateArchivedDirection) {
  const id = randomUUID();
  const group = await store.createUserGroup({
    code: `cap${id.slice(0, 8)}`, name: 'Relay ledger test',
    maxNetworks: 3, maxPeersPerNetwork: 8, relayRateKbps: 128, monthlyRelayQuotaBytes: 1000,
  });
  const owner = await store.createUser({ email: `${id}@example.com`, role: 'user', passwordHash: TENANT_HASH, groupId: group.id });
    const makeNetwork = (name) => store.createNetwork({
      ownerId: owner.id, name, admissionMode: 'key', joinKeyEnc: 'encrypted', maxPeers: 8,
    });
    const [a, b] = await Promise.all([makeNetwork('Network A'), makeNetwork('Network B')]);
    const january = '2030-01';
    const february = '2030-02';
    const janEnd = Date.parse('2030-02-01T00:00:00.000Z');
    const now = janEnd - 1000;
    const grant = (relayId, networkId, bytes = 600, at = now, leaseId = randomUUID()) =>
      store.reserveRelayLease({ leaseId, relayId, networkId, bytes }, at);
    const [edge, main] = await Promise.all([grant('edge-a', a.id), grant('primary', b.id)]);
    assert.equal(edge.bytes + main.bytes, 1000);
    assert.equal(edge.expiresAt, janEnd);
    assert.deepEqual(await grant('edge-a', a.id, 600, now, edge.leaseId), edge);
    assert.equal(await grant('edge-b', b.id, 1), null);
    assert.deepEqual(await store.getRelayLedgerTotals(owner.id, january), { dataBytes: 0, controlBytes: 0, reservedBytes: 1000 });

    const batch = { relayId: 'edge-a', bootId: id, sequence: 1, leaseId: edge.leaseId, dataBytes: 200, controlBytes: 15, final: false };
    const accept = (payload) => store.settleRelayBatch(payload);
    assert.deepEqual(await Promise.all([accept(batch), accept(batch)]), [batch, batch]);
    await assert.rejects(accept({ ...batch, controlBytes: 16 }), { code: 'relay-ledger-conflict' });
    await assert.rejects(accept({ ...batch, relayId: 'edge-b' }), { code: 'relay-ledger-conflict' });
    await assert.rejects(accept({ ...batch, sequence: 2, dataBytes: edge.bytes }), { code: 'relay-ledger-conflict' });
    assert.equal(await grant('edge-b', b.id, 1), null);
    const controls = await grant('edge-b', b.id, 0);
    await accept({ ...batch, relayId: 'edge-b', leaseId: controls.leaseId, dataBytes: 0, controlBytes: 5, final: true });

    const next = await grant('edge-c', a.id, 1000, janEnd);
    assert.equal(next.bytes, 1000);
    assert.deepEqual(await store.getRelayLedgerTotals(owner.id, february), { dataBytes: 0, controlBytes: 0, reservedBytes: 1000 });
    assert.deepEqual(await store.getRelayLedgerTotals(owner.id, january), { dataBytes: 200, controlBytes: 20, reservedBytes: 800 });

    const replayAfterRestart = { ...batch, sequence: 2, dataBytes: 50, controlBytes: 0, final: true, outboundBytes: 30, inboundBytes: 20 };
    assert.deepEqual(await accept(replayAfterRestart), replayAfterRestart);
    assert.deepEqual(await accept(replayAfterRestart), replayAfterRestart);
    await assert.rejects(accept({ ...replayAfterRestart, outboundBytes: 20, inboundBytes: 30 }), { code: 'relay-ledger-conflict' });
    await assert.rejects(accept({ ...batch, outboundBytes: 200, inboundBytes: 0 }), { code: 'relay-ledger-conflict' });
    await assert.rejects(accept({ ...batch, sequence: 3, outboundBytes: 216, inboundBytes: 0 }), { code: 'relay-ledger-conflict' });
    const directions = async () => (await readDirections(id)).map((row) => ({
      ...row, outbound_bytes: Number(row.outbound_bytes), inbound_bytes: Number(row.inbound_bytes),
    }));
    assert.deepEqual(await directions(), [
      { owner_id: owner.id, network_id: a.id, day: '2030-01-31', year_month: january, outbound_bytes: 30, inbound_bytes: 20 },
    ]);
    await assert.rejects(accept({ ...batch, sequence: 3, dataBytes: 1 }), { code: 'relay-ledger-conflict' });
    assert.equal(await store.getMonthlyRelayUsage(owner.id, january), 250);
    assert.deepEqual(await store.getRelayLedgerTotals(owner.id, january), { dataBytes: 250, controlBytes: 20, reservedBytes: main.bytes });
    assert.equal((await grant('edge-b', b.id, 1000)).bytes, edge.bytes - 250);

    const other = await store.createUser({ email: `other-${id}@example.com`, role: 'user', passwordHash: TENANT_HASH, groupId: group.id });
    const otherNetwork = await store.createNetwork({
      ownerId: other.id, name: 'Other owner', admissionMode: 'key', joinKeyEnc: 'encrypted', maxPeers: 8,
    });
    const otherLease = await grant('edge-c', otherNetwork.id, 100, janEnd);
    const deletedTail = { ...batch, relayId: 'edge-c', leaseId: next.leaseId, dataBytes: 37, final: true, outboundBytes: 0, inboundBytes: 37 };
    const otherBatch = { ...deletedTail, sequence: 2, leaseId: otherLease.leaseId, dataBytes: 73, inboundBytes: 73 };
    await store.deleteUser(owner.id);
    const unlinked = { owner_id: null, network_id: null, day: '2030-01-31', year_month: january, outbound_bytes: 30, inbound_bytes: 20 };
    assert.deepEqual(await directions(), [unlinked]);
    await migrateArchivedDirection(id, owner.id, a.id);
    assert.deepEqual(await directions(), [unlinked]);
    assert.deepEqual(await accept(replayAfterRestart), replayAfterRestart);
    await assert.rejects(accept({ ...replayAfterRestart, outboundBytes: 29, inboundBytes: 21 }), { code: 'relay-ledger-conflict' });
    assert.deepEqual(await Promise.all([accept(deletedTail), accept(deletedTail)]), [deletedTail, deletedTail]);
    await assert.rejects(accept({ ...deletedTail, dataBytes: 38 }), { code: 'relay-ledger-conflict' });
    await assert.rejects(accept({ ...otherBatch, sequence: deletedTail.sequence }), { code: 'relay-ledger-conflict' });
    assert.deepEqual(await accept(otherBatch), otherBatch);
    assert.equal(await store.getMonthlyRelayUsage(owner.id, february), 0);
    assert.equal(await store.getMonthlyRelayUsage(other.id, february), 73);
}
