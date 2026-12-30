// Reusable dual-backend GatewayStore contract test suite run against both SqliteStore and PgStore.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { StoreError } from '../../dist/store/types.js';
import { deriveHostedRouteId } from '../../dist/pwa-tunnel/domain.js';

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function assertRejectsCode(promise, code) {
  return assert.rejects(promise, (err) => {
    assert.ok(err instanceof StoreError, `expected StoreError(${code}), got ${err?.constructor?.name}: ${err?.message}`);
    assert.equal(err.code, code);
    return true;
  });
}

/**
 * Registers shared GatewayStore contract tests for a backend factory.
 * @param {string} label
 * @param {(seed?: Record<string, unknown>) => Promise<{
 *   store: import('../../dist/store/types.js').GatewayStore,
 *   cleanup: () => Promise<void>,
 *   setRawMemberFields: (networkId: string, nodeId: string, fields: Record<string, string | null>) => Promise<void>,
 *   assertTransactionCleanedUp: () => Promise<void>,
 * }>} createFixture
 */
export function registerStoreContractSuite(label, createFixture) {
  describe(`GatewayStore dual-backend contract (${label})`, () => {
    test('member row mapping preserves empty strings and SQL NULL consistently across backends', async (t) => {
      const { store, cleanup, setRawMemberFields } = await createFixture({ maxNetworksPerUser: 5, defaultMaxPeers: 8 });
      t.after(cleanup);

      const owner = await store.createUser({
        email: 'norm-owner@contract.test',
        passwordHash: 'hash',
        role: 'admin',
      });
      const net = await store.createNetwork({
        ownerId: owner.id,
        name: 'Member Mapping Net',
        admissionMode: 'key',
        joinKeyEnc: 'enc-key',
        maxPeers: 8,
      });

      const joined = await store.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: '11223344',
        publicKeyHex: 'aa'.repeat(32),
        joinKeyMatched: true,
        verifiedJoinKeyEnc: net.joinKeyEnc,
        name: '',
        note: '',
      });
      assert.ok(joined);
      assert.equal(joined.name, '', 'empty name must be preserved as empty string on both backends');
      assert.equal(joined.note, '', 'empty note must be preserved as empty string on both backends');
      assert.equal(joined.pwaSubdomain, null, 'unset pwaSubdomain must be null');
      assert.equal(joined.candidatePublicKeyHex, null, 'unset candidatePublicKeyHex must be null');
      assert.equal(joined.deviceRole, 'member', 'key-joined member defaults deviceRole to member');
      assert.equal(joined.lastIp, null, 'unset lastIp must be null');
      assert.equal(joined.lastSeenAt, null, 'unset lastSeenAt must be null');
      assert.match(joined.createdAt, ISO_TIMESTAMP_RE, 'createdAt must be ISO-8601');

      const withEmptyProfile = await store.updateMemberProfile(net.id, '11223344', {
        name: '',
        note: '',
        pwaSubdomain: '',
      });
      assert.equal(withEmptyProfile.name, '', 'empty profile name must round-trip as empty string');
      assert.equal(withEmptyProfile.note, '', 'empty profile note must round-trip as empty string');
      assert.equal(withEmptyProfile.pwaSubdomain, null, 'empty pwaSubdomain must map to null on both backends');

      await store.flushMemberTelemetry([
        {
          networkId: net.id,
          nodeId: '11223344',
          relayBytesDelta: 64,
          lastIp: '',
          natType: 'cone',
          lastSeenAt: '2026-10-15T12:34:56.789Z',
        },
      ]);
      const [afterEmptyIp] = await store.listMembers(net.id);
      assert.equal(afterEmptyIp.lastIp, '', 'empty lastIp must be preserved as empty string');
      assert.equal(afterEmptyIp.natType, 'cone');
      assert.equal(afterEmptyIp.cumulativeRelayBytes, 64);
      assert.equal(afterEmptyIp.lastSeenAt, '2026-10-15T12:34:56.789Z');

      // Direct SQL empty strings across all nullable text columns
      await setRawMemberFields(net.id, '11223344', {
        name: '',
        note: '',
        pwa_subdomain: '',
        candidate_public_key_hex: '',
        last_ip: '',
      });
      const [fromRawEmpty] = await store.listMembers(net.id);
      assert.equal(fromRawEmpty.name, '', 'SQL empty name must map to empty string');
      assert.equal(fromRawEmpty.note, '', 'SQL empty note must map to empty string');
      assert.equal(fromRawEmpty.lastIp, '', 'SQL empty last_ip must map to empty string');
      assert.equal(fromRawEmpty.pwaSubdomain, null, 'SQL empty pwa_subdomain must map to null');
      assert.equal(fromRawEmpty.candidatePublicKeyHex, null, 'SQL empty candidate_public_key_hex must map to null');

      // Non-empty values round-trip cleanly
      const updated = await store.updateMemberProfile(net.id, '11223344', {
        name: 'Office Box',
        note: 'Primary host',
        pwaSubdomain: 'office-box',
      });
      assert.equal(updated.name, 'Office Box');
      assert.equal(updated.note, 'Primary host');
      assert.equal(updated.pwaSubdomain, 'office-box');

      await store.flushMemberTelemetry([
        {
          networkId: net.id,
          nodeId: '11223344',
          lastIp: '203.0.113.42',
        },
      ]);
      const [withNonEmptyIp] = await store.listMembers(net.id);
      assert.equal(withNonEmptyIp.lastIp, '203.0.113.42');

      // Explicit API nulls clear nullable profile fields
      const cleared = await store.updateMemberProfile(net.id, '11223344', {
        name: null,
        note: null,
        pwaSubdomain: null,
      });
      assert.equal(cleared.name, null);
      assert.equal(cleared.note, null);
      assert.equal(cleared.pwaSubdomain, null);

      // Direct SQL NULL across all nullable member columns must map to null on both backends
      await setRawMemberFields(net.id, '11223344', {
        name: null,
        note: null,
        pwa_subdomain: null,
        candidate_public_key_hex: null,
        device_role: null,
        last_ip: null,
        last_seen_at: null,
      });
      const [fromSqlNull] = await store.listMembers(net.id);
      assert.equal(fromSqlNull.name, null, 'SQL NULL name must map to null');
      assert.equal(fromSqlNull.note, null, 'SQL NULL note must map to null');
      assert.equal(fromSqlNull.pwaSubdomain, null, 'SQL NULL pwa_subdomain must map to null');
      assert.equal(fromSqlNull.candidatePublicKeyHex, null, 'SQL NULL candidate_public_key_hex must map to null');
      assert.equal(fromSqlNull.deviceRole, null, 'SQL NULL device_role must map to null');
      assert.equal(fromSqlNull.lastIp, null, 'SQL NULL last_ip must map to null');
      assert.equal(fromSqlNull.lastSeenAt, null, 'SQL NULL last_seen_at must map to null');
      assert.match(fromSqlNull.createdAt, ISO_TIMESTAMP_RE, 'createdAt must remain ISO-8601');
    });

    test('multi-row telemetry batch updates member and monthly accounting totals accurately', async (t) => {
      const { store, cleanup } = await createFixture({ maxNetworksPerUser: 5, defaultMaxPeers: 8 });
      t.after(cleanup);

      const ownerA = await store.createUser({ email: 'tel-a@contract.test', passwordHash: 'hash', role: 'user' });
      const ownerB = await store.createUser({ email: 'tel-b@contract.test', passwordHash: 'hash', role: 'user' });
      const netA = await store.createNetwork({
        ownerId: ownerA.id,
        name: 'Telemetry Net A',
        admissionMode: 'key',
        joinKeyEnc: 'key-a',
        maxPeers: 4,
      });
      const netB = await store.createNetwork({
        ownerId: ownerB.id,
        name: 'Telemetry Net B',
        admissionMode: 'key',
        joinKeyEnc: 'key-b',
        maxPeers: 4,
      });

      for (const [net, nodeId, keyByte] of [
        [netA, 'aa000001', '11'],
        [netA, 'aa000002', '22'],
        [netB, 'bb000001', '33'],
        [netB, 'bb000002', '44'],
      ]) {
        await store.upsertMemberJoinAttempt({
          networkId: net.id,
          nodeId,
          publicKeyHex: keyByte.repeat(32),
          joinKeyMatched: true,
          verifiedJoinKeyEnc: net.joinKeyEnc,
        });
      }

      await store.flushMemberTelemetry([
        {
          networkId: netA.id,
          nodeId: 'aa000001',
          relayBytesDelta: 100,
          lastIp: '198.51.100.1',
          natType: 'cone',
          lastSeenAt: '2026-11-05T10:00:00.000Z',
        },
        {
          networkId: netA.id,
          nodeId: 'aa000001',
          relayBytesDelta: 250,
          lastIp: '198.51.100.2',
          natType: 'symmetric',
          lastSeenAt: '2026-11-06T12:00:00.000Z',
        },
        {
          networkId: netA.id,
          nodeId: 'aa000002',
          relayBytesDelta: 400,
          lastIp: '198.51.100.3',
          natType: 'cone',
          lastSeenAt: '2026-11-10T08:00:00.000Z',
        },
        {
          networkId: netA.id,
          nodeId: 'aa000002',
          relayBytesDelta: 300,
          lastSeenAt: '2026-12-01T08:00:00.000Z',
        },
        {
          networkId: netB.id,
          nodeId: 'bb000001',
          relayBytesDelta: 500,
          relayBytesSettledSeparately: true,
          lastIp: '203.0.113.1',
          natType: 'cone',
          lastSeenAt: '2026-11-12T09:00:00.000Z',
        },
        {
          networkId: netB.id,
          nodeId: 'bb000002',
          relayBytesDelta: 0,
          lastIp: '203.0.113.2',
          natType: 'symmetric',
          lastSeenAt: '2026-11-12T09:30:00.000Z',
        },
        {
          networkId: netB.id,
          nodeId: 'bb000002',
          relayBytesDelta: 150,
          lastSeenAt: '2026-11-12T10:00:00.000Z',
        },
      ]);

      const membersA = await store.listMembers(netA.id);
      const a1 = membersA.find((m) => m.nodeId === 'aa000001');
      const a2 = membersA.find((m) => m.nodeId === 'aa000002');
      assert.equal(a1?.cumulativeRelayBytes, 350);
      assert.equal(a1?.lastIp, '198.51.100.2');
      assert.equal(a1?.natType, 'symmetric');
      assert.equal(a1?.lastSeenAt, '2026-11-06T12:00:00.000Z');
      assert.equal(a2?.cumulativeRelayBytes, 700);
      assert.equal(a2?.lastIp, '198.51.100.3');
      assert.equal(a2?.lastSeenAt, '2026-12-01T08:00:00.000Z');

      const membersB = await store.listMembers(netB.id);
      const b1 = membersB.find((m) => m.nodeId === 'bb000001');
      const b2 = membersB.find((m) => m.nodeId === 'bb000002');
      assert.equal(b1?.cumulativeRelayBytes, 500);
      assert.equal(b2?.cumulativeRelayBytes, 150);
      assert.equal(b2?.lastIp, '203.0.113.2');
      assert.equal(b2?.natType, 'symmetric');
      assert.equal(b2?.lastSeenAt, '2026-11-12T10:00:00.000Z');

      assert.equal(await store.getMonthlyRelayUsage(ownerA.id, '2026-11'), 750);
      assert.equal(await store.getMonthlyRelayUsage(ownerA.id, '2026-12'), 300);
      assert.equal(await store.getMonthlyRelayUsage(ownerB.id, '2026-11'), 150);

      const novUsage = await store.listMonthlyRelayUsage('2026-11');
      assert.equal(novUsage.get(ownerA.id), 750);
      assert.equal(novUsage.get(ownerB.id), 150);
      assert.equal(await store.sumCumulativeRelayBytes(), 1700);
    });

    test('failed transaction rolls back partial writes, cleans up resources, and allows next operation', async (t) => {
      const { store, cleanup, assertTransactionCleanedUp } = await createFixture({
        maxNetworksPerUser: 5,
        defaultMaxPeers: 8,
      });
      t.after(cleanup);

      const owner = await store.createUser({ email: 'tx-owner@contract.test', passwordHash: 'hash', role: 'admin' });
      const net = await store.createNetwork({
        ownerId: owner.id,
        name: 'Rollback Net',
        admissionMode: 'key',
        joinKeyEnc: 'tx-key',
        maxPeers: 4,
      });
      await store.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: 'tx000001',
        publicKeyHex: '55'.repeat(32),
        joinKeyMatched: true,
        verifiedJoinKeyEnc: net.joinKeyEnc,
      });
      await store.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: 'tx000002',
        publicKeyHex: '66'.repeat(32),
        joinKeyMatched: true,
        verifiedJoinKeyEnc: net.joinKeyEnc,
      });

      // Establish non-zero baseline
      await store.flushMemberTelemetry([
        {
          networkId: net.id,
          nodeId: 'tx000001',
          relayBytesDelta: 120,
          lastIp: '198.51.100.1',
          natType: 'cone',
          lastSeenAt: '2026-12-01T10:00:00.000Z',
        },
        {
          networkId: net.id,
          nodeId: 'tx000002',
          relayBytesDelta: 80,
          lastIp: '198.51.100.2',
          natType: 'symmetric',
          lastSeenAt: '2026-12-01T10:00:00.000Z',
        },
      ]);

      // Second row violates network_members.nat_type CHECK constraint mid-transaction
      await assert.rejects(
        store.flushMemberTelemetry([
          {
            networkId: net.id,
            nodeId: 'tx000001',
            relayBytesDelta: 999,
            lastIp: '198.51.100.99',
            natType: 'symmetric',
            lastSeenAt: '2026-12-02T10:00:00.000Z',
          },
          {
            networkId: net.id,
            nodeId: 'tx000002',
            relayBytesDelta: 555,
            lastIp: '198.51.100.88',
            natType: /** @type {any} */ ('invalid-nat-type'),
            lastSeenAt: '2026-12-02T10:00:00.000Z',
          },
        ]),
      );

      // Verify full rollback of row 1 and monthly usage
      const afterFail = await store.listMembers(net.id);
      const m1AfterFail = afterFail.find((m) => m.nodeId === 'tx000001');
      const m2AfterFail = afterFail.find((m) => m.nodeId === 'tx000002');
      assert.equal(m1AfterFail?.cumulativeRelayBytes, 120);
      assert.equal(m1AfterFail?.lastIp, '198.51.100.1');
      assert.equal(m1AfterFail?.natType, 'cone');
      assert.equal(m1AfterFail?.lastSeenAt, '2026-12-01T10:00:00.000Z');
      assert.equal(m2AfterFail?.cumulativeRelayBytes, 80);
      assert.equal(m2AfterFail?.lastIp, '198.51.100.2');
      assert.equal(m2AfterFail?.natType, 'symmetric');
      assert.equal(await store.getMonthlyRelayUsage(owner.id, '2026-12'), 200);
      assert.equal(await store.sumCumulativeRelayBytes(), 200);

      // Verify backend transaction/connection resources were cleanly released
      await assertTransactionCleanedUp();

      // Verify subsequent operations on the same store succeed
      await store.flushMemberTelemetry([
        {
          networkId: net.id,
          nodeId: 'tx000001',
          relayBytesDelta: 50,
          lastIp: '198.51.100.11',
          natType: 'cone',
          lastSeenAt: '2026-12-03T10:00:00.000Z',
        },
      ]);
      const updatedM2 = await store.updateMemberProfile(net.id, 'tx000002', { name: 'Recovered' });
      assert.equal(updatedM2.name, 'Recovered');

      const afterRecovery = await store.listMembers(net.id);
      const m1AfterRecovery = afterRecovery.find((m) => m.nodeId === 'tx000001');
      assert.equal(m1AfterRecovery?.cumulativeRelayBytes, 170);
      assert.equal(m1AfterRecovery?.lastIp, '198.51.100.11');
      assert.equal(m1AfterRecovery?.lastSeenAt, '2026-12-03T10:00:00.000Z');
      assert.equal(await store.getMonthlyRelayUsage(owner.id, '2026-12'), 250);
    });

    test('quota enforcement, group expiration fallback, and bidirectional default-group settings sync', async (t) => {
      const { store, cleanup } = await createFixture({
        maxNetworksPerUser: 1,
        defaultMaxPeers: 4,
        relayRateKbps: 1024,
      });
      t.after(cleanup);

      const admin = await store.createUser({
        email: 'quota-admin@contract.test',
        passwordHash: 'hash',
        role: 'admin',
      });
      const tenant = await store.createUser({
        email: 'quota-tenant@contract.test',
        passwordHash: 'hash',
        role: 'user',
      });

      const net1 = await store.createNetwork({
        ownerId: tenant.id,
        name: 'Tenant Net 1',
        admissionMode: 'manual',
        maxPeers: 4,
      });
      await assertRejectsCode(
        store.createNetwork({
          ownerId: tenant.id,
          name: 'Tenant Net 2',
          admissionMode: 'manual',
          maxPeers: 4,
        }),
        'quota-exceeded',
      );

      // Admin bypasses maxNetworks quota
      await store.createNetwork({ ownerId: admin.id, name: 'Admin Net 1', admissionMode: 'manual', maxPeers: 4 });
      await store.createNetwork({ ownerId: admin.id, name: 'Admin Net 2', admissionMode: 'manual', maxPeers: 4 });

      // Bidirectional sync: updating settings updates default group
      await store.updateSettings({ maxNetworksPerUser: 2, defaultMaxPeers: 6, relayRateKbps: 2048 });
      const defaultGroup = (await store.listUserGroups()).find((g) => g.isDefault);
      assert.ok(defaultGroup);
      assert.equal(defaultGroup.maxNetworks, 2);
      assert.equal(defaultGroup.maxPeersPerNetwork, 6);
      assert.equal(defaultGroup.relayRateKbps, 2048);

      // Creating a pro group and assigning it with expiration
      const pro = await store.createUserGroup({
        code: 'pro',
        name: 'Pro',
        maxNetworks: 10,
        maxPeersPerNetwork: 16,
        relayRateKbps: 8192,
        monthlyRelayQuotaBytes: 100_000,
      });
      await assertRejectsCode(
        store.createUserGroup({
          code: 'pro',
          name: 'Pro Dup',
          maxNetworks: 5,
          maxPeersPerNetwork: 8,
          relayRateKbps: 1024,
        }),
        'duplicate-group-code',
      );

      const expiresAt = '2026-11-10T00:00:00.000Z';
      await store.updateUserByAdmin(tenant.id, { groupId: pro.id, groupExpiresAt: expiresAt });

      const activeQuota = await store.resolveEffectiveUserQuota(tenant.id, Date.parse('2026-11-09T23:59:59.000Z'));
      assert.equal(activeQuota.group.id, pro.id);
      assert.equal(activeQuota.isExpiredFallback, false);

      const netQuota = await store.resolveNetworkEffectiveQuota(net1.id, Date.parse('2026-11-10T00:00:01.000Z'));
      assert.equal(netQuota.group.id, defaultGroup.id);
      assert.equal(netQuota.isExpiredFallback, true);

      await assertRejectsCode(store.deleteUserGroup(defaultGroup.id), 'cannot-delete-default-group');
      await assertRejectsCode(store.deleteUserGroup(pro.id), 'group-in-use');

      // Resetting tenant back to default group via groupId: null allows deleting pro
      const resetUser = await store.updateUserByAdmin(tenant.id, { groupId: null, groupExpiresAt: null });
      assert.equal(resetUser.groupId, defaultGroup.id);
      await store.deleteUserGroup(pro.id);
      assert.equal(await store.getUserGroup(pro.id), null);
    });

    test('resolveNetworkRelayRates and resolveNetworkOwnerQuotas match per-network semantics', async (t) => {
      const { store, cleanup } = await createFixture({ maxNetworksPerUser: 10, defaultMaxPeers: 8, relayRateKbps: 512 });
      t.after(cleanup);

      const defaultGroup = (await store.listUserGroups()).find((g) => g.isDefault);
      assert.ok(defaultGroup);
      await store.updateUserGroup(defaultGroup.id, { relayRateKbps: 512, monthlyRelayQuotaBytes: 50_000 });

      const paidGroup = await store.createUserGroup({
        code: 'paid_batch',
        name: 'Paid Batch',
        maxNetworks: 10,
        maxPeersPerNetwork: 16,
        relayRateKbps: 4096,
        monthlyRelayQuotaBytes: 250_000,
      });
      const vipGroup = await store.createUserGroup({
        code: 'vip_batch',
        name: 'VIP Batch',
        maxNetworks: 10,
        maxPeersPerNetwork: 16,
        relayRateKbps: 16384,
        monthlyRelayQuotaBytes: null,
      });

      const expiresIso = '2026-11-10T00:00:00.000Z';
      const octEnd = Date.parse('2026-10-31T23:59:59.999Z');
      const beforeExpiry = Date.parse('2026-11-09T23:59:59.000Z');
      const atExactExpiry = Date.parse(expiresIso);
      const afterExpiry = Date.parse('2026-11-10T00:00:01.000Z');
      const decStart = Date.parse('2026-12-01T00:00:00.000Z');
      const janEmpty = Date.parse('2027-01-15T00:00:00.000Z');

      const admin = await store.createUser({
        email: 'batch-admin@contract.test',
        passwordHash: 'hash',
        role: 'admin',
        groupId: paidGroup.id,
      });
      const paidUser = await store.createUser({
        email: 'batch-paid@contract.test',
        passwordHash: 'hash',
        role: 'user',
        groupId: paidGroup.id,
        groupExpiresAt: expiresIso,
      });
      const vipUser = await store.createUser({
        email: 'batch-vip@contract.test',
        passwordHash: 'hash',
        role: 'user',
        groupId: vipGroup.id,
      });

      const adminNet = await store.createNetwork({ ownerId: admin.id, name: 'Admin Net', admissionMode: 'key', maxPeers: 4 });
      const paidNet = await store.createNetwork({ ownerId: paidUser.id, name: 'Paid Net', admissionMode: 'key', maxPeers: 4 });
      const vipNet = await store.createNetwork({ ownerId: vipUser.id, name: 'VIP Net', admissionMode: 'key', maxPeers: 4 });

      // Record distinct monthly relay usage in adjacent UTC months for paidUser
      await store.upsertMemberJoinAttempt({
        networkId: paidNet.id,
        nodeId: 'b0000001',
        publicKeyHex: 'ab'.repeat(32),
        joinKeyMatched: true,
      });
      await store.flushMemberTelemetry([
        {
          networkId: paidNet.id,
          nodeId: 'b0000001',
          relayBytesDelta: 7_777,
          lastSeenAt: '2026-10-31T23:59:59.999Z',
        },
        {
          networkId: paidNet.id,
          nodeId: 'b0000001',
          relayBytesDelta: 12_345,
          lastSeenAt: '2026-11-09T12:00:00.000Z',
        },
        {
          networkId: paidNet.id,
          nodeId: 'b0000001',
          relayBytesDelta: 99_999,
          lastSeenAt: '2026-12-01T00:00:00.000Z',
        },
      ]);

      // Empty input returns empty Map
      assert.equal((await store.resolveNetworkRelayRates([], beforeExpiry)).size, 0);
      assert.equal((await store.resolveNetworkOwnerQuotas([], beforeExpiry)).size, 0);

      const queryIds = [adminNet.id, paidNet.id, vipNet.id, '0000000000000000', paidNet.id];

      // Before expiry: paidUser gets paidGroup, vipUser gets unlimited quota, admin gets isAdmin=true, missing omitted
      const ratesBefore = await store.resolveNetworkRelayRates(queryIds, beforeExpiry);
      const quotasBefore = await store.resolveNetworkOwnerQuotas(queryIds, beforeExpiry);
      assert.equal(ratesBefore.size, 3);
      assert.equal(quotasBefore.size, 3);
      assert.equal(ratesBefore.has('0000000000000000'), false);
      assert.equal(quotasBefore.has('0000000000000000'), false);

      assert.equal(ratesBefore.get(adminNet.id), 4096);
      assert.equal(ratesBefore.get(paidNet.id), 4096);
      assert.equal(ratesBefore.get(vipNet.id), 16384);

      assert.deepEqual(quotasBefore.get(adminNet.id), {
        ownerId: admin.id,
        isAdmin: true,
        relayRateKbps: 4096,
        monthlyRelayQuotaBytes: 250_000,
        dbUsedBytes: 0,
        yearMonth: '2026-11',
        groupExpiresAt: null,
        isExpiredFallback: false,
      });
      assert.deepEqual(quotasBefore.get(paidNet.id), {
        ownerId: paidUser.id,
        isAdmin: false,
        relayRateKbps: 4096,
        monthlyRelayQuotaBytes: 250_000,
        dbUsedBytes: 12_345,
        yearMonth: '2026-11',
        groupExpiresAt: expiresIso,
        isExpiredFallback: false,
      });
      assert.deepEqual(quotasBefore.get(vipNet.id), {
        ownerId: vipUser.id,
        isAdmin: false,
        relayRateKbps: 16384,
        monthlyRelayQuotaBytes: null,
        dbUsedBytes: 0,
        yearMonth: '2026-11',
        groupExpiresAt: null,
        isExpiredFallback: false,
      });

      // Exact expiry boundary (expiresAt === nowMs): must already fall back to default group
      const ratesAtExactExpiry = await store.resolveNetworkRelayRates(queryIds, atExactExpiry);
      const quotasAtExactExpiry = await store.resolveNetworkOwnerQuotas(queryIds, atExactExpiry);
      assert.equal(ratesAtExactExpiry.get(paidNet.id), 512);
      assert.deepEqual(quotasAtExactExpiry.get(paidNet.id), {
        ownerId: paidUser.id,
        isAdmin: false,
        relayRateKbps: 512,
        monthlyRelayQuotaBytes: 50_000,
        dbUsedBytes: 12_345,
        yearMonth: '2026-11',
        groupExpiresAt: expiresIso,
        isExpiredFallback: true,
      });

      // After expiry: paidUser falls back to active default group with isExpiredFallback=true
      const ratesAfter = await store.resolveNetworkRelayRates(queryIds, afterExpiry);
      const quotasAfter = await store.resolveNetworkOwnerQuotas(queryIds, afterExpiry);
      assert.equal(ratesAfter.get(paidNet.id), 512);
      assert.deepEqual(quotasAfter.get(paidNet.id), {
        ownerId: paidUser.id,
        isAdmin: false,
        relayRateKbps: 512,
        monthlyRelayQuotaBytes: 50_000,
        dbUsedBytes: 12_345,
        yearMonth: '2026-11',
        groupExpiresAt: expiresIso,
        isExpiredFallback: true,
      });

      // Adjacent UTC months (month end, next month midnight, zero-usage month) + exact parity with single query
      const monthCases = [
        { atMs: octEnd, expectedMonth: '2026-10', expectedPaidUsed: 7_777, expectedExpired: false },
        { atMs: beforeExpiry, expectedMonth: '2026-11', expectedPaidUsed: 12_345, expectedExpired: false },
        { atMs: atExactExpiry, expectedMonth: '2026-11', expectedPaidUsed: 12_345, expectedExpired: true },
        { atMs: afterExpiry, expectedMonth: '2026-11', expectedPaidUsed: 12_345, expectedExpired: true },
        { atMs: decStart, expectedMonth: '2026-12', expectedPaidUsed: 99_999, expectedExpired: true },
        { atMs: janEmpty, expectedMonth: '2027-01', expectedPaidUsed: 0, expectedExpired: true },
      ];
      for (const tc of monthCases) {
        const ratesAt = await store.resolveNetworkRelayRates(queryIds, tc.atMs);
        const quotasAt = await store.resolveNetworkOwnerQuotas(queryIds, tc.atMs);
        assert.equal(quotasAt.get(paidNet.id)?.yearMonth, tc.expectedMonth);
        assert.equal(quotasAt.get(paidNet.id)?.dbUsedBytes, tc.expectedPaidUsed);
        assert.equal(quotasAt.get(paidNet.id)?.isExpiredFallback, tc.expectedExpired);
        for (const netId of [adminNet.id, paidNet.id, vipNet.id]) {
          const single = await store.resolveNetworkEffectiveQuota(netId, tc.atMs);
          const batch = quotasAt.get(netId);
          assert.ok(batch);
          assert.equal(batch.relayRateKbps, single.group.relayRateKbps);
          assert.equal(batch.monthlyRelayQuotaBytes, single.group.monthlyRelayQuotaBytes);
          assert.equal(batch.dbUsedBytes, single.monthlyRelayUsedBytes);
          assert.equal(batch.yearMonth, single.yearMonth);
          assert.equal(batch.groupExpiresAt, single.groupExpiresAt);
          assert.equal(batch.isExpiredFallback, single.isExpiredFallback);
          assert.equal(ratesAt.get(netId), single.group.relayRateKbps);
        }
      }

      // Switching active default group to a non-grp_default group is honored on expired fallback
      const customDefault = await store.createUserGroup({
        code: 'custom_def_batch',
        name: 'Custom Default',
        maxNetworks: 10,
        maxPeersPerNetwork: 8,
        relayRateKbps: 768,
        monthlyRelayQuotaBytes: 88_000,
      });
      await store.updateUserGroup(customDefault.id, { isDefault: true });
      const ratesCustomDefault = await store.resolveNetworkRelayRates([paidNet.id], afterExpiry);
      const quotasCustomDefault = await store.resolveNetworkOwnerQuotas([paidNet.id], afterExpiry);
      assert.equal(ratesCustomDefault.get(paidNet.id), 768);
      assert.equal(quotasCustomDefault.get(paidNet.id)?.monthlyRelayQuotaBytes, 88_000);
      assert.equal(quotasCustomDefault.get(paidNet.id)?.isExpiredFallback, true);
    });

    test('member status transitions, mismatch repin, and maxPeersCap enforcement', async (t) => {
      const { store, cleanup } = await createFixture({ maxNetworksPerUser: 5, defaultMaxPeers: 8 });
      t.after(cleanup);

      const owner = await store.createUser({
        email: 'member-owner@contract.test',
        passwordHash: 'hash',
        role: 'admin',
      });
      const net = await store.createNetwork({
        ownerId: owner.id,
        name: 'State Machine Net',
        admissionMode: 'manual',
        joinKeyEnc: 'state-machine-key',
        maxPeers: 4,
      });

      const m1 = await store.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: 'aaaa0001',
        publicKeyHex: '11'.repeat(32),
        joinKeyMatched: false,
      });
      assert.equal(m1?.status, 'pending');

      const approved = await store.transitionMemberStatus(net.id, 'aaaa0001', 'approve', 1);
      assert.equal(approved.status, 'authorized');

      // Second pending member blocked by maxPeersCap = 1 even though network.maxPeers = 4
      await store.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: 'aaaa0002',
        publicKeyHex: '22'.repeat(32),
        joinKeyMatched: false,
      });
      await assertRejectsCode(store.transitionMemberStatus(net.id, 'aaaa0002', 'approve', 1), 'limit-reached');

      // Reject pending -> revoked
      const rejected = await store.transitionMemberStatus(net.id, 'aaaa0002', 'reject');
      assert.equal(rejected.status, 'revoked');

      // Pause -> resume
      const paused = await store.transitionMemberStatus(net.id, 'aaaa0001', 'pause');
      assert.equal(paused.status, 'paused');
      const resumed = await store.transitionMemberStatus(net.id, 'aaaa0001', 'resume');
      assert.equal(resumed.status, 'authorized');

      // Key mismatch -> repin promotes candidate key and clears candidatePublicKeyHex
      const mismatched = await store.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: 'aaaa0001',
        publicKeyHex: '33'.repeat(32),
        joinKeyMatched: true,
        verifiedJoinKeyEnc: net.joinKeyEnc,
      });
      assert.equal(mismatched?.status, 'mismatch');
      assert.equal(mismatched?.candidatePublicKeyHex, '33'.repeat(32));

      const repinned = await store.transitionMemberStatus(net.id, 'aaaa0001', 'repin');
      assert.equal(repinned.status, 'authorized');
      assert.equal(repinned.publicKeyHex, '33'.repeat(32));
      assert.equal(repinned.candidatePublicKeyHex, null);

      await assertRejectsCode(store.transitionMemberStatus(net.id, 'aaaa0001', 'repin'), 'invalid-transition');
      await assertRejectsCode(store.transitionMemberStatus(net.id, 'deadbeef', 'approve'), 'member-not-found');
    });

    test('email OTP commits failed attempts before throwing and enforces lockout', async (t) => {
      const { store, cleanup } = await createFixture();
      t.after(cleanup);

      const baseMs = Date.parse('2026-11-01T10:00:00.000Z');
      const issued = await store.issueEmailOtp({
        email: '  OTP-User@Contract.Test ',
        purpose: 'signup',
        codeHash: 'correct-hash',
        ttlMs: 300_000,
        cooldownMs: 60_000,
        nowMs: baseMs,
      });
      assert.equal(issued.email, 'otp-user@contract.test');

      // Cooldown prevents immediate re-issue
      await assertRejectsCode(
        store.issueEmailOtp({
          email: 'otp-user@contract.test',
          purpose: 'signup',
          codeHash: 'another-hash',
          ttlMs: 300_000,
          cooldownMs: 60_000,
          nowMs: baseMs + 10_000,
        }),
        'otp-cooldown',
      );

      // Wrong attempts must commit before throwing so attempt #3 locks out
      await assertRejectsCode(
        store.verifyAndConsumeEmailOtp({
          email: 'otp-user@contract.test',
          purpose: 'signup',
          codeHash: 'wrong-1',
          maxAttempts: 3,
          nowMs: baseMs + 15_000,
        }),
        'otp-invalid',
      );
      await assertRejectsCode(
        store.verifyAndConsumeEmailOtp({
          email: 'otp-user@contract.test',
          purpose: 'signup',
          codeHash: 'wrong-2',
          maxAttempts: 3,
          nowMs: baseMs + 20_000,
        }),
        'otp-invalid',
      );
      await assertRejectsCode(
        store.verifyAndConsumeEmailOtp({
          email: 'otp-user@contract.test',
          purpose: 'signup',
          codeHash: 'wrong-3',
          maxAttempts: 3,
          nowMs: baseMs + 25_000,
        }),
        'otp-locked',
      );

      // Even the correct code is rejected once locked
      await assertRejectsCode(
        store.verifyAndConsumeEmailOtp({
          email: 'otp-user@contract.test',
          purpose: 'signup',
          codeHash: 'correct-hash',
          maxAttempts: 3,
          nowMs: baseMs + 30_000,
        }),
        'otp-locked',
      );

      // clearEmailOtp removes unconsumed rows so a fresh OTP can be issued and consumed
      await store.clearEmailOtp('OTP-User@Contract.Test', 'signup');
      await store.issueEmailOtp({
        email: 'otp-user@contract.test',
        purpose: 'signup',
        codeHash: 'fresh-hash',
        ttlMs: 60_000,
        cooldownMs: 30_000,
        nowMs: baseMs + 35_000,
      });
      await store.verifyAndConsumeEmailOtp({
        email: 'otp-user@contract.test',
        purpose: 'signup',
        codeHash: 'fresh-hash',
        maxAttempts: 3,
        nowMs: baseMs + 40_000,
      });

      const pruned = await store.pruneExpiredOtps(baseMs + 400_000);
      assert.ok(pruned >= 1);
    });

    test('last-admin protection, duplicate email, and session revocation', async (t) => {
      const { store, cleanup } = await createFixture();
      t.after(cleanup);

      const admin = await store.createUser({
        email: 'only-admin@contract.test',
        passwordHash: 'hash-1',
        role: 'admin',
      });
      await assertRejectsCode(
        store.createUser({
          email: 'only-admin@contract.test',
          passwordHash: 'hash-2',
          role: 'user',
        }),
        'duplicate-email',
      );
      await assertRejectsCode(store.setUserActive(admin.id, false), 'last-admin');
      await assertRejectsCode(store.updateUserByAdmin(admin.id, { role: 'user' }), 'last-admin');
      await assertRejectsCode(store.deleteUser(admin.id), 'last-admin');

      const s1 = await store.createSession(admin.id, 60_000);
      const s2 = await store.createSession(admin.id, 60_000);
      assert.equal((await store.getSessionUser(s1.tokenHash, Date.now()))?.id, admin.id);
      const deletedCount = await store.deleteAllUserSessions(admin.id, s1.tokenHash);
      assert.equal(deletedCount, 1);
      assert.equal((await store.getSessionUser(s1.tokenHash, Date.now()))?.id, admin.id);
      assert.equal(await store.getSessionUser(s2.tokenHash, Date.now()), null);
    });

    test('countUsersByGroup and countUsersInGroup aggregate accurately and omit empty groups', async (t) => {
      const { store, cleanup } = await createFixture();
      t.after(cleanup);

      const emptyCounts = await store.countUsersByGroup();
      assert.equal(emptyCounts.size, 0);
      assert.equal(await store.countUsersInGroup('grp_default'), 0);
      assert.equal(await store.countUsersInGroup('grp_nonexistent'), 0);

      const teamA = await store.createUserGroup({
        code: 'team-a',
        name: 'Team A',
        maxNetworks: 4,
        maxPeersPerNetwork: 8,
        relayRateKbps: 2048,
      });
      const emptyGroup = await store.createUserGroup({
        code: 'empty-grp',
        name: 'Empty Group',
        maxNetworks: 2,
        maxPeersPerNetwork: 4,
        relayRateKbps: 1024,
      });

      const u1 = await store.createUser({ email: 'cnt-u1@contract.test', passwordHash: 'hash', role: 'admin' });
      const u2 = await store.createUser({ email: 'cnt-u2@contract.test', passwordHash: 'hash', role: 'user', groupId: teamA.id });
      const u3 = await store.createUser({ email: 'cnt-u3@contract.test', passwordHash: 'hash', role: 'user', groupId: teamA.id });

      const counts1 = await store.countUsersByGroup();
      assert.equal(counts1.size, 2);
      assert.equal(counts1.get('grp_default'), 1);
      assert.equal(counts1.get(teamA.id), 2);
      assert.equal(counts1.has(emptyGroup.id), false);

      assert.equal(await store.countUsersInGroup('grp_default'), 1);
      assert.equal(await store.countUsersInGroup(teamA.id), 2);
      assert.equal(await store.countUsersInGroup(emptyGroup.id), 0);
      assert.equal(await store.countUsersInGroup('grp_nonexistent'), 0);

      // Reassigning a user updates group counts immediately
      await store.updateUserByAdmin(u2.id, { groupId: emptyGroup.id });
      const counts2 = await store.countUsersByGroup();
      assert.equal(counts2.size, 3);
      assert.equal(counts2.get('grp_default'), 1);
      assert.equal(counts2.get(teamA.id), 1);
      assert.equal(counts2.get(emptyGroup.id), 1);
      assert.equal(await store.countUsersInGroup(teamA.id), 1);
      assert.equal(await store.countUsersInGroup(emptyGroup.id), 1);

      // Deleting the only user in teamA removes teamA from the aggregate Map
      await store.deleteUser(u3.id);
      const counts3 = await store.countUsersByGroup();
      assert.equal(counts3.size, 2);
      assert.equal(counts3.has(teamA.id), false);
      assert.equal(await store.countUsersInGroup(teamA.id), 0);
      assert.equal(u1.groupId, 'grp_default');
    });

    test('transitionMemberStatus distinguishes missing network from missing member', async (t) => {
      const { store, cleanup } = await createFixture({ maxNetworksPerUser: 5, defaultMaxPeers: 8 });
      t.after(cleanup);

      const owner = await store.createUser({
        email: 'missing-net-owner@contract.test',
        passwordHash: 'hash',
        role: 'user',
      });
      const net = await store.createNetwork({
        ownerId: owner.id,
        name: 'Existing Net',
        admissionMode: 'manual',
        joinKeyEnc: 'key-existing',
        maxPeers: 4,
      });

      await assertRejectsCode(
        store.transitionMemberStatus('0000000000000000', 'deadbeef', 'approve'),
        'network-not-found',
      );
      await assertRejectsCode(
        store.transitionMemberStatus(net.id, 'deadbeef', 'approve'),
        'member-not-found',
      );
    });

    test('flushMemberTelemetry validates calendar dates, rejects negative deltas, and coalesces duplicate keys', async (t) => {
      const { store, cleanup, assertTransactionCleanedUp } = await createFixture({
        maxNetworksPerUser: 5,
        defaultMaxPeers: 8,
      });
      t.after(cleanup);

      const owner = await store.createUser({
        email: 'tel-valid@contract.test',
        passwordHash: 'hash',
        role: 'user',
      });
      const net = await store.createNetwork({
        ownerId: owner.id,
        name: 'Telemetry Validation Net',
        admissionMode: 'key',
        joinKeyEnc: 'tel-valid-key',
        maxPeers: 4,
      });
      await store.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: 'cc000001',
        publicKeyHex: 'cc'.repeat(32),
        joinKeyMatched: true,
        verifiedJoinKeyEnc: net.joinKeyEnc,
      });

      // Invalid non-leap-year calendar date must fail before mutating either table
      await assert.rejects(
        store.flushMemberTelemetry([
          {
            networkId: net.id,
            nodeId: 'cc000001',
            relayBytesDelta: 120,
            lastIp: '198.51.100.10',
            lastSeenAt: '2026-02-29T00:00:00Z',
          },
          {
            networkId: net.id,
            nodeId: 'cc000001',
            relayBytesDelta: 80,
            lastSeenAt: '2026-10-05T00:00:00.000Z',
          },
        ]),
        (err) => err instanceof RangeError,
      );
      await assertTransactionCleanedUp();

      // Non-integer, negative, and unsafe relayBytesDelta must fail with RangeError before mutating either table
      for (const invalidDelta of [1.9, 0.75, -50, Number.MAX_SAFE_INTEGER + 1]) {
        await assert.rejects(
          store.flushMemberTelemetry([
            {
              networkId: net.id,
              nodeId: 'cc000001',
              relayBytesDelta: invalidDelta,
              lastSeenAt: '2026-10-05T00:00:00.000Z',
            },
          ]),
          (err) => err instanceof RangeError,
          `expected RangeError for invalid relayBytesDelta ${invalidDelta}`,
        );
        await assertTransactionCleanedUp();
      }

      // Verify zero side effects from rejected batches
      const [unchanged] = await store.listMembers(net.id);
      assert.equal(unchanged.cumulativeRelayBytes, 0);
      assert.equal(unchanged.lastIp, null);
      assert.equal(unchanged.lastSeenAt, null);
      assert.equal(await store.getMonthlyRelayUsage(owner.id, '2026-02'), 0);
      assert.equal(await store.getMonthlyRelayUsage(owner.id, '2026-03'), 0);
      assert.equal(await store.getMonthlyRelayUsage(owner.id, '2026-10'), 0);

      // Duplicate (networkId, nodeId) entries coalesce deltas, preserve latest non-null fields,
      // and split monthly accounting accurately across months without double-billing separately-settled rows
      const settledMonthBefore = new Date().toISOString().slice(0, 7);
      const settledMonthUsageBefore = await store.getMonthlyRelayUsage(owner.id, settledMonthBefore);
      await store.flushMemberTelemetry([
        {
          networkId: net.id,
          nodeId: 'cc000001',
          relayBytesDelta: 100,
          lastIp: '198.51.100.21',
          natType: 'cone',
          lastSeenAt: '2026-10-10T10:00:00.000Z',
        },
        {
          networkId: net.id,
          nodeId: 'cc000001',
          relayBytesDelta: 250,
          lastIp: null,
          natType: 'symmetric',
          lastSeenAt: '2026-11-10T11:00:00.000Z',
        },
        {
          networkId: net.id,
          nodeId: 'cc000001',
          relayBytesDelta: 50,
          relayBytesSettledSeparately: true,
          lastIp: '198.51.100.22',
        },
      ]);
      const settledMonthAfter = new Date().toISOString().slice(0, 7);

      const [coalesced] = await store.listMembers(net.id);
      assert.equal(coalesced.cumulativeRelayBytes, 400);
      assert.equal(coalesced.lastIp, '198.51.100.22');
      assert.equal(coalesced.natType, 'symmetric');
      assert.equal(coalesced.lastSeenAt, '2026-11-10T11:00:00.000Z');
      assert.equal(await store.getMonthlyRelayUsage(owner.id, '2026-10'), 100);
      assert.equal(await store.getMonthlyRelayUsage(owner.id, '2026-11'), 250);
      for (const ym of new Set([settledMonthBefore, settledMonthAfter])) {
        const expected = ym === '2026-10' ? 100 : ym === '2026-11' ? 250 : settledMonthUsageBefore;
        assert.equal(
          await store.getMonthlyRelayUsage(owner.id, ym),
          expected,
          `separately-settled update without lastSeenAt must not increment monthly_relay_usage for ${ym}`,
        );
      }

      // Valid positive/negative timezone offsets crossing UTC month boundaries must attribute by UTC month
      await store.flushMemberTelemetry([
        {
          networkId: net.id,
          nodeId: 'cc000001',
          relayBytesDelta: 21,
          lastSeenAt: '2026-03-01T00:30:00+02:00',
        },
        {
          networkId: net.id,
          nodeId: 'cc000001',
          relayBytesDelta: 22,
          lastSeenAt: '2026-02-28T23:30:00-02:00',
        },
      ]);
      const [afterTz] = await store.listMembers(net.id);
      assert.equal(afterTz.cumulativeRelayBytes, 443);
      assert.equal(await store.getMonthlyRelayUsage(owner.id, '2026-02'), 21);
      assert.equal(await store.getMonthlyRelayUsage(owner.id, '2026-03'), 22);

      // Earlier invalid natType on a duplicate key must not be masked by a later valid duplicate
      await assert.rejects(
        store.flushMemberTelemetry([
          {
            networkId: net.id,
            nodeId: 'cc000001',
            relayBytesDelta: 75,
            natType: /** @type {any} */ ('bogus'),
            lastSeenAt: '2026-11-12T00:00:00.000Z',
          },
          {
            networkId: net.id,
            nodeId: 'cc000001',
            relayBytesDelta: 25,
            natType: 'cone',
            lastSeenAt: '2026-11-13T00:00:00.000Z',
          },
        ]),
      );
      await assertTransactionCleanedUp();
      const [afterInvalidNat] = await store.listMembers(net.id);
      assert.equal(afterInvalidNat.cumulativeRelayBytes, 443);
      assert.equal(afterInvalidNat.natType, 'symmetric');
      assert.equal(await store.getMonthlyRelayUsage(owner.id, '2026-11'), 250);
    });

    test('settings, extended settings, and default-group sync behave identically across backends', async (t) => {
      const { store, cleanup } = await createFixture({
        allowSignup: false,
        maxNetworksPerUser: 2,
        defaultMaxPeers: 6,
        relayRateKbps: 1024,
      });
      t.after(cleanup);

      const base = await store.getSettings();
      assert.deepEqual(base, {
        allowSignup: false,
        maxNetworksPerUser: 2,
        defaultMaxPeers: 6,
        relayRateKbps: 1024,
      });
      assert.deepEqual(Object.keys(base).sort(), ['allowSignup', 'defaultMaxPeers', 'maxNetworksPerUser', 'relayRateKbps']);

      const initialExt = await store.getExtendedSettings();
      assert.equal(initialExt.requireEmailVerification, false);
      assert.equal(initialExt.publicUrl, null);
      assert.equal(initialExt.sessionTtlDays, 7);
      assert.equal(initialExt.tlsEnabled, null);
      assert.equal(initialExt.autoUpdateEnabled, true);
      assert.equal(initialExt.forceRelay, false);
      assert.equal(initialExt.pwaTunnelEnabled, false);
      assert.equal(initialExt.pwaBaseDomain, null);
      assert.equal(initialExt.pwaAllowUserSubdomain, true);

      const updatedExt = await store.updateExtendedSettings({
        requireEmailVerification: true,
        publicUrl: 'https://gw.example.test',
        sessionTtlDays: 120,
        tlsEnabled: true,
        forceRelay: true,
        pwaTunnelEnabled: true,
        pwaBaseDomain: 'pwa.example.test',
        pwaAllowUserSubdomain: false,
        relayRateKbps: 4096,
      });
      assert.equal(updatedExt.requireEmailVerification, true);
      assert.equal(updatedExt.publicUrl, 'https://gw.example.test');
      assert.equal(updatedExt.sessionTtlDays, 90, 'sessionTtlDays must clamp to 90');
      assert.equal(updatedExt.tlsEnabled, true);
      assert.equal(updatedExt.forceRelay, true);
      assert.equal(updatedExt.pwaTunnelEnabled, true);
      assert.equal(updatedExt.pwaBaseDomain, 'pwa.example.test');
      assert.equal(updatedExt.pwaAllowUserSubdomain, false);
      assert.equal(updatedExt.relayRateKbps, 4096);

      assert.equal((await store.getSettings()).relayRateKbps, 4096);
      const defaultGroup = await store.getUserGroupByCode('default');
      assert.ok(defaultGroup);
      assert.equal(defaultGroup.isDefault, true);
      assert.equal(defaultGroup.relayRateKbps, 4096);
      assert.equal(await store.getUserGroupByCode('nonexistent-group'), null);

      const clearedExt = await store.updateExtendedSettings({ publicUrl: null, tlsEnabled: false });
      assert.equal(clearedExt.publicUrl, null);
      assert.equal(clearedExt.tlsEnabled, false);
    });

    test('user bootstrap, lookup/listing, credential updates, and session pruning stay aligned', async (t) => {
      const { store, cleanup } = await createFixture();
      t.after(cleanup);

      const booted = await store.ensureBootstrapAdmin({ email: 'boot@contract.test' });
      assert.equal(booted.created, true);
      assert.equal(booted.email, 'boot@contract.test');
      assert.equal(booted.generatedPassword?.length, 16);

      const bootedAgain = await store.ensureBootstrapAdmin({ email: 'boot2@contract.test', password: 'ignored-password' });
      assert.deepEqual(bootedAgain, { created: false, email: 'boot2@contract.test' });

      const admin = await store.findUserByEmail('boot@contract.test');
      assert.ok(admin);
      assert.equal(admin.role, 'admin');
      assert.equal((await store.findUserById(admin.id))?.email, 'boot@contract.test');
      assert.equal(await store.findUserByEmail('missing@contract.test'), null);
      assert.equal(await store.findUserById('missing-user-id'), null);

      const u1 = await store.createUser({ email: 'u1@contract.test', passwordHash: 'hash-u1', role: 'user' });
      const u2 = await store.createUser({ email: 'u2@contract.test', passwordHash: 'hash-u2', role: 'user' });

      const allUsers = await store.listUsers();
      assert.deepEqual(
        allUsers.map((u) => u.email).sort(),
        ['boot@contract.test', 'u1@contract.test', 'u2@contract.test'],
      );

      // Single-session deletion and expiry pruning
      const sKeep = await store.createSession(u1.id, 600_000);
      const sDrop = await store.createSession(u1.id, 600_000);
      const sShort = await store.createSession(u1.id, 1_000);

      await store.deleteSession(sDrop.tokenHash);
      await store.deleteSession(sDrop.tokenHash);
      assert.equal(await store.getSessionUser(sDrop.tokenHash, Date.now()), null);
      assert.equal((await store.getSessionUser(sKeep.tokenHash, Date.now()))?.id, u1.id);

      const prunedCount = await store.pruneExpiredSessions(Date.now() + 60_000);
      assert.equal(prunedCount, 1);
      assert.equal(await store.getSessionUser(sShort.tokenHash, Date.now()), null);
      assert.equal((await store.getSessionUser(sKeep.tokenHash, Date.now()))?.id, u1.id);

      // Password update revokes other sessions while optionally preserving keepTokenHash
      const sOther = await store.createSession(u1.id, 600_000);
      await store.updateUserPassword(u1.id, 'hash-u1-next', sKeep.tokenHash);
      assert.equal((await store.findUserById(u1.id))?.passwordHash, 'hash-u1-next');
      assert.equal((await store.getSessionUser(sKeep.tokenHash, Date.now()))?.id, u1.id);
      assert.equal(await store.getSessionUser(sOther.tokenHash, Date.now()), null);

      await store.updateUserPassword(u1.id, 'hash-u1-final');
      assert.equal((await store.findUserById(u1.id))?.passwordHash, 'hash-u1-final');
      assert.equal(await store.getSessionUser(sKeep.tokenHash, Date.now()), null);
      await assertRejectsCode(store.updateUserPassword('missing-user-id', 'hash'), 'user-not-found');

      // Email update sets/clears verification timestamp and rejects collisions
      const verifiedAt = '2026-11-15T08:00:00.000Z';
      const renamed = await store.updateUserEmail(u1.id, 'u1-new@contract.test', verifiedAt);
      assert.equal(renamed.email, 'u1-new@contract.test');
      assert.equal(renamed.emailVerifiedAt, verifiedAt);
      assert.equal(await store.findUserByEmail('u1@contract.test'), null);
      assert.equal((await store.findUserByEmail('u1-new@contract.test'))?.id, u1.id);

      const unverified = await store.updateUserEmail(u1.id, 'u1-new@contract.test', null);
      assert.equal(unverified.emailVerifiedAt, null);

      await assertRejectsCode(store.updateUserEmail(u1.id, u2.email, verifiedAt), 'duplicate-email');
      await assertRejectsCode(store.updateUserEmail('missing-user-id', 'x@contract.test', null), 'user-not-found');
    });

    test('relay ledger lease reservation, idempotent settlement, and totals match across backends', async (t) => {
      const { store, cleanup } = await createFixture({ maxNetworksPerUser: 5, defaultMaxPeers: 8 });
      t.after(cleanup);

      const capped = await store.createUserGroup({
        code: 'ledger-cap',
        name: 'Ledger Cap',
        maxNetworks: 5,
        maxPeersPerNetwork: 8,
        relayRateKbps: 1024,
        monthlyRelayQuotaBytes: 1000,
      });
      const owner = await store.createUser({
        email: 'ledger-owner@contract.test',
        passwordHash: 'hash',
        role: 'user',
        groupId: capped.id,
      });
      const netA = await store.createNetwork({ ownerId: owner.id, name: 'Ledger A', admissionMode: 'key', maxPeers: 4 });
      const netB = await store.createNetwork({ ownerId: owner.id, name: 'Ledger B', admissionMode: 'key', maxPeers: 4 });

      const janNow = Date.parse('2030-01-31T23:59:59.000Z');
      const janEnd = Date.parse('2030-02-01T00:00:00.000Z');

      const lease1 = await store.reserveRelayLease(
        { leaseId: 'contract-lease-1', relayId: 'edge-1', networkId: netA.id, bytes: 600 },
        janNow,
      );
      assert.ok(lease1);
      assert.equal(lease1.bytes, 600);
      assert.equal(lease1.ownerId, owner.id);
      assert.equal(lease1.yearMonth, '2030-01');
      assert.equal(lease1.expiresAt, janEnd);

      // Idempotent replay returns identical lease
      assert.deepEqual(
        await store.reserveRelayLease(
          { leaseId: 'contract-lease-1', relayId: 'edge-1', networkId: netA.id, bytes: 600 },
          janNow,
        ),
        lease1,
      );

      // Remaining monthly quota caps second lease at 400 and exhausts budget
      const lease2 = await store.reserveRelayLease(
        { leaseId: 'contract-lease-2', relayId: 'edge-2', networkId: netB.id, bytes: 600 },
        janNow,
      );
      assert.equal(lease2?.bytes, 400);
      assert.equal(
        await store.reserveRelayLease(
          { leaseId: 'contract-lease-exhausted', relayId: 'edge-2', networkId: netB.id, bytes: 1 },
          janNow,
        ),
        null,
      );
      await assertRejectsCode(
        store.reserveRelayLease(
          { leaseId: 'contract-lease-missing', relayId: 'edge-1', networkId: '0000000000000000', bytes: 10 },
          janNow,
        ),
        'network-not-found',
      );
      assert.deepEqual(await store.getRelayLedgerTotals(owner.id, '2030-01'), {
        dataBytes: 0,
        controlBytes: 0,
        reservedBytes: 1000,
      });

      // Partial settlement + idempotent replay + conflict detection
      const batch1 = {
        relayId: 'edge-1',
        bootId: 'contract-boot-1',
        sequence: 1,
        leaseId: 'contract-lease-1',
        dataBytes: 250,
        controlBytes: 20,
        final: false,
      };
      assert.deepEqual(await store.settleRelayBatch(batch1), batch1);
      assert.deepEqual(await store.settleRelayBatch(batch1), batch1);
      await assertRejectsCode(store.settleRelayBatch({ ...batch1, controlBytes: 21 }), 'relay-ledger-conflict');
      assert.deepEqual(await store.getRelayLedgerTotals(owner.id, '2030-01'), {
        dataBytes: 250,
        controlBytes: 20,
        reservedBytes: 750,
      });

      // Final settlement releases unused lease capacity and credits monthly_relay_usage
      const batch2 = {
        relayId: 'edge-1',
        bootId: 'contract-boot-1',
        sequence: 2,
        leaseId: 'contract-lease-1',
        dataBytes: 50,
        controlBytes: 5,
        final: true,
        outboundBytes: 30,
        inboundBytes: 20,
      };
      assert.deepEqual(await store.settleRelayBatch(batch2), batch2);
      assert.equal(await store.getMonthlyRelayUsage(owner.id, '2030-01'), 300);
      assert.deepEqual(await store.getRelayLedgerTotals(owner.id, '2030-01'), {
        dataBytes: 300,
        controlBytes: 25,
        reservedBytes: 400,
      });

      // Released 300 bytes can now be leased again
      const lease3 = await store.reserveRelayLease(
        { leaseId: 'contract-lease-3', relayId: 'edge-2', networkId: netB.id, bytes: 500 },
        janNow,
      );
      assert.equal(lease3?.bytes, 300);

      // Inactive owners cannot reserve new leases
      await store.setUserActive(owner.id, false);
      assert.equal(
        await store.reserveRelayLease(
          { leaseId: 'contract-lease-inactive', relayId: 'edge-2', networkId: netB.id, bytes: 10 },
          janEnd,
        ),
        null,
      );
    });

    test('network CRUD, public discovery, member stats, PWA lookups, and member/network removal match across backends', async (t) => {
      const { store, cleanup } = await createFixture({ maxNetworksPerUser: 5, defaultMaxPeers: 8 });
      t.after(cleanup);

      const admin = await store.createUser({ email: 'net-admin@contract.test', passwordHash: 'hash', role: 'admin' });
      const ownerA = await store.createUser({ email: 'net-a@contract.test', passwordHash: 'hash', role: 'user' });
      const ownerB = await store.createUser({ email: 'net-b@contract.test', passwordHash: 'hash', role: 'user' });

      assert.equal((await store.countNetworksByOwner()).size, 0);
      assert.deepEqual(await store.listPublicNetworks(), []);

      const netA1 = await store.createNetwork({
        ownerId: ownerA.id,
        name: 'Alpha 1',
        admissionMode: 'key',
        joinKeyEnc: 'enc-a1',
        maxPeers: 4,
      });
      const netA2 = await store.createNetwork({
        ownerId: ownerA.id,
        name: 'Alpha 2',
        admissionMode: 'manual',
        maxPeers: 4,
      });
      const netB1 = await store.createNetwork({
        ownerId: ownerB.id,
        name: 'Beta 1',
        admissionMode: 'both',
        joinKeyEnc: 'enc-b1',
        maxPeers: 4,
      });

      assert.deepEqual(await store.getNetwork(netA1.id), netA1);
      assert.equal(await store.getNetwork('0000000000000000'), null);
      assert.deepEqual(
        (await store.listNetworksByOwner(ownerA.id)).map((n) => n.id).sort(),
        [netA1.id, netA2.id].sort(),
      );
      const ownerCounts = await store.countNetworksByOwner();
      assert.equal(ownerCounts.get(ownerA.id), 2);
      assert.equal(ownerCounts.get(ownerB.id), 1);
      assert.equal(ownerCounts.has(admin.id), false);

      // Public discovery omits joinKeyEnc/ownerId and hides networks of inactive owners
      const pubAll = await store.listPublicNetworks();
      assert.equal(pubAll.length, 3);
      for (const entry of pubAll) {
        assert.deepEqual(Object.keys(entry).sort(), ['admissionMode', 'id', 'name']);
      }
      await store.setUserActive(ownerB.id, false);
      assert.deepEqual(
        (await store.listPublicNetworks()).map((n) => n.id).sort(),
        [netA1.id, netA2.id].sort(),
      );
      await store.setUserActive(ownerB.id, true);

      // Network patch & join-key rotation
      const patched = await store.updateNetwork(netA1.id, {
        name: 'Alpha One',
        admissionMode: 'both',
        maxPeers: 6,
        peerDirectMaxRttMs: 450,
      });
      assert.equal(patched?.name, 'Alpha One');
      assert.equal(patched?.admissionMode, 'both');
      assert.equal(patched?.maxPeers, 6);
      assert.equal(patched?.peerDirectMaxRttMs, 450);
      assert.equal(await store.updateNetwork('0000000000000000', { name: 'Missing' }), null);

      await store.rotateNetworkJoinKey(netA1.id, 'enc-a1-rotated', { inviteTtlMinutes: 45, inviteMaxUses: 4 });
      const rotated = await store.getNetwork(netA1.id);
      assert.equal(rotated?.joinKeyEnc, 'enc-a1-rotated');
      assert.equal(rotated?.joinKeyMaxUses, 4);
      assert.equal(rotated?.joinKeyUses, 0);
      assert.match(rotated?.joinKeyExpiresAt ?? '', ISO_TIMESTAMP_RE);

      // Member stats across all 5 states + PWA label / hosted_route_id lookups
      await store.upsertMemberJoinAttempt({
        networkId: netA1.id,
        nodeId: 'aa000001',
        publicKeyHex: '11'.repeat(32),
        joinKeyMatched: true,
        verifiedJoinKeyEnc: 'enc-a1-rotated',
      });
      await store.upsertMemberJoinAttempt({
        networkId: netA1.id,
        nodeId: 'aa000002',
        publicKeyHex: '22'.repeat(32),
        joinKeyMatched: true,
        verifiedJoinKeyEnc: 'enc-a1-rotated',
      });
      await store.transitionMemberStatus(netA1.id, 'aa000002', 'pause');
      await store.upsertMemberJoinAttempt({
        networkId: netA1.id,
        nodeId: 'aa000003',
        publicKeyHex: '33'.repeat(32),
        joinKeyMatched: true,
        verifiedJoinKeyEnc: 'enc-a1-rotated',
      });
      await store.upsertMemberJoinAttempt({
        networkId: netA1.id,
        nodeId: 'aa000003',
        publicKeyHex: '34'.repeat(32),
        joinKeyMatched: true,
        verifiedJoinKeyEnc: 'enc-a1-rotated',
      });
      await store.upsertMemberJoinAttempt({
        networkId: netA1.id,
        nodeId: 'aa000004',
        publicKeyHex: '44'.repeat(32),
        joinKeyMatched: false,
      });
      await store.upsertMemberJoinAttempt({
        networkId: netA1.id,
        nodeId: 'aa000005',
        publicKeyHex: '55'.repeat(32),
        joinKeyMatched: false,
      });
      await store.transitionMemberStatus(netA1.id, 'aa000005', 'reject');

      assert.equal((await store.countNetworkMemberStats([])).size, 0);
      const stats = await store.countNetworkMemberStats([netA1.id, netA2.id, '0000000000000000']);
      assert.equal(stats.size, 1);
      assert.deepEqual(stats.get(netA1.id), { totalDevices: 3, pendingCount: 1 });

      const route1 = deriveHostedRouteId(netA1.id, 'aa000001');
      const routeRevoked = deriveHostedRouteId(netA1.id, 'aa000005');
      assert.equal((await store.findMemberByHostedRouteId(route1.toUpperCase()))?.nodeId, 'aa000001');
      assert.equal(await store.findMemberByHostedRouteId(routeRevoked), null);
      assert.equal(await store.findMemberByHostedRouteId('invalid-route'), null);

      assert.equal((await store.findMemberByPwaLabel(`d-${route1}`))?.nodeId, 'aa000001');
      await store.updateMemberProfile(netA1.id, 'aa000001', { pwaSubdomain: 'box-one' });
      assert.equal((await store.findMemberByPwaLabel('  BOX-ONE  '))?.nodeId, 'aa000001');
      assert.equal(await store.findMemberByPwaLabel(`d-${route1}`), null);
      await assertRejectsCode(
        store.updateMemberProfile(netA1.id, 'aa000002', { pwaSubdomain: 'box-one' }),
        'duplicate-pwa-subdomain',
      );

      // Member removal + reconnect refusal + idempotent repeat remove
      await store.removeMember(netA1.id, 'aa000002');
      await store.removeMember(netA1.id, 'aa000002');
      assert.equal((await store.listMembers(netA1.id)).some((m) => m.nodeId === 'aa000002'), false);
      assert.deepEqual((await store.countNetworkMemberStats([netA1.id])).get(netA1.id), {
        totalDevices: 2,
        pendingCount: 1,
      });
      await assertRejectsCode(
        store.upsertMemberJoinAttempt({
          networkId: netA1.id,
          nodeId: 'aa000002',
          publicKeyHex: '22'.repeat(32),
          joinKeyMatched: true,
          verifiedJoinKeyEnc: 'enc-a1-rotated',
          isReconnect: true,
        }),
        'member-removed',
      );

      // Network deletion cascades members
      await store.deleteNetwork(netA1.id);
      assert.equal(await store.getNetwork(netA1.id), null);
      assert.deepEqual(await store.listMembers(netA1.id), []);
      assert.equal((await store.countNetworksByOwner()).get(ownerA.id), 1);
    });
  });
}
