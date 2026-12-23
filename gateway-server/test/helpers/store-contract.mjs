// Reusable dual-backend GatewayStore contract test suite run against both SqliteStore and PgStore.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { StoreError } from '../../dist/store/types.js';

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
 * @param {(seed?: Record<string, unknown>) => Promise<{ store: import('../../dist/store/types.js').GatewayStore, cleanup: () => Promise<void> }>} createFixture
 */
export function registerStoreContractSuite(label, createFixture) {
  describe(`GatewayStore dual-backend contract (${label})`, () => {
    test('mapMemberRow normalizes empty strings to null and formats timestamps as ISO-8601', async (t) => {
      const { store, cleanup } = await createFixture({ maxNetworksPerUser: 5, defaultMaxPeers: 8 });
      t.after(cleanup);

      const owner = await store.createUser({
        email: 'norm-owner@contract.test',
        passwordHash: 'hash',
        role: 'admin',
      });
      const net = await store.createNetwork({
        ownerId: owner.id,
        name: 'Normalization Net',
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
      assert.equal(joined.name, null, 'empty name must normalize to null');
      assert.equal(joined.note, null, 'empty note must normalize to null');
      assert.equal(joined.lastIp, null, 'unset lastIp must be null');
      assert.equal(joined.lastSeenAt, null, 'unset lastSeenAt must be null');
      assert.match(joined.createdAt, ISO_TIMESTAMP_RE, 'createdAt must be ISO-8601');

      const withEmptyProfile = await store.updateMemberProfile(net.id, '11223344', {
        name: '',
        note: '',
        pwaSubdomain: '',
      });
      assert.equal(withEmptyProfile.name, null);
      assert.equal(withEmptyProfile.note, null);
      assert.equal(withEmptyProfile.pwaSubdomain, null);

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
      assert.equal(afterEmptyIp.lastIp, null, 'empty lastIp must normalize to null');
      assert.equal(afterEmptyIp.cumulativeRelayBytes, 64);
      assert.equal(afterEmptyIp.lastSeenAt, '2026-10-15T12:34:56.789Z');

      const updated = await store.updateMemberProfile(net.id, '11223344', {
        name: 'Office Box',
        note: 'Primary host',
        pwaSubdomain: 'office-box',
      });
      assert.equal(updated.name, 'Office Box');
      assert.equal(updated.note, 'Primary host');
      assert.equal(updated.pwaSubdomain, 'office-box');

      const cleared = await store.updateMemberProfile(net.id, '11223344', {
        name: null,
        note: null,
        pwaSubdomain: null,
      });
      assert.equal(cleared.name, null);
      assert.equal(cleared.note, null);
      assert.equal(cleared.pwaSubdomain, null);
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
  });
}
