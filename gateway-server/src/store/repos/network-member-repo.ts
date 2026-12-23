import { deriveHostedRouteId } from '../../pwa-tunnel/domain.js';
import {
  DEFAULT_GROUP_ID,
  DEFAULT_INVITE_MAX_USES,
  PEER_DIRECT_MAX_RTT_MS_DEFAULT,
  StoreError,
  decideJoinAttempt,
  decideTransition,
  decodeMemberStatus,
  resolveInviteTtlMs,
} from '../types.js';
import type {
  AdmissionMode,
  CreateNetworkInput,
  InviteLinkOptions,
  JoinAttemptInput,
  MemberProfilePatch,
  MemberRecord,
  MemberStatus,
  NetworkMemberStats,
  NetworkPatch,
  NetworkRecord,
  PublicNetworkSummary,
  PwaMemberLookup,
  TransitionAction,
} from '../types.js';
import {
  OCCUPYING_SQL,
  mapMemberRow,
  mapNetworkRow,
  mapPwaLookup,
  optIso,
  optText,
  randomId16,
  str,
  toNum,
} from '../row-mappers.js';
import type { SqlExecutor } from '../sql-dialect.js';
import { resolveEffectiveGroupOn } from './group-quota-repo.js';

export async function createNetwork(executor: SqlExecutor, input: CreateNetworkInput): Promise<NetworkRecord> {
  const { dialect } = executor;
  return executor.inTransaction(async (tx) => {
    const owner = await tx.queryOne(
      `SELECT role, group_id, group_expires_at FROM users WHERE id = $1${dialect.forUpdate}`,
      [input.ownerId],
    );
    if (owner === undefined) {
      throw new StoreError('user-not-found', `owner ${input.ownerId} does not exist`);
    }
    const nowMs = Date.now();
    if (str(owner.role) !== 'admin') {
      const assignedGroupId = optText(owner.group_id) ?? DEFAULT_GROUP_ID;
      const groupExpiresAt = optIso(owner.group_expires_at);
      const { group } = await resolveEffectiveGroupOn(tx, dialect, assignedGroupId, groupExpiresAt, nowMs);
      const counted = await tx.queryOne('SELECT COUNT(*) AS count FROM networks WHERE owner_id = $1', [input.ownerId]);
      if (toNum(counted?.count) >= group.maxNetworks) {
        throw new StoreError('quota-exceeded', `network quota exhausted (limit ${group.maxNetworks})`);
      }
    }
    const id = randomId16();
    const joinKeyEnc = input.joinKeyEnc ?? '';
    const hasInvite = joinKeyEnc !== '';
    const inserted = await tx.queryOne(
      `INSERT INTO networks
         (id, owner_id, name, admission_mode, join_key_enc, max_peers, peer_direct_max_rtt_ms, created_at, join_key_expires_at, join_key_max_uses)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        id,
        input.ownerId,
        input.name,
        input.admissionMode,
        joinKeyEnc,
        input.maxPeers,
        input.peerDirectMaxRttMs ?? PEER_DIRECT_MAX_RTT_MS_DEFAULT,
        dialect.encodeTimestamp(new Date(nowMs)),
        hasInvite ? dialect.encodeTimestamp(new Date(nowMs + resolveInviteTtlMs(input))) : null,
        hasInvite ? (input.inviteMaxUses ?? DEFAULT_INVITE_MAX_USES) : 0,
      ],
    );
    if (inserted === undefined) {
      throw new StoreError('network-not-found', 'created network disappeared');
    }
    return mapNetworkRow(inserted);
  });
}

export async function listNetworksByOwner(executor: SqlExecutor, ownerId: string): Promise<NetworkRecord[]> {
  const { rows } = await executor.query('SELECT * FROM networks WHERE owner_id = $1 ORDER BY created_at, id', [
    ownerId,
  ]);
  return rows.map(mapNetworkRow);
}

export async function countNetworksByOwner(executor: SqlExecutor): Promise<Map<string, number>> {
  const { rows } = await executor.query('SELECT owner_id, COUNT(*) AS count FROM networks GROUP BY owner_id');
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(str(row.owner_id), toNum(row.count));
  }
  return counts;
}

export async function listPublicNetworks(executor: SqlExecutor): Promise<PublicNetworkSummary[]> {
  const { dialect } = executor;
  const { rows } = await executor.query(
    `SELECT n.id, n.name, n.admission_mode FROM networks n JOIN users u ON u.id = n.owner_id WHERE u.active = ${dialect.boolTrue} ORDER BY n.created_at, n.id`,
  );
  return rows.map((row) => ({
    id: str(row.id),
    name: str(row.name),
    admissionMode: str(row.admission_mode) as AdmissionMode,
  }));
}

export async function getNetwork(executor: SqlExecutor, id: string): Promise<NetworkRecord | null> {
  const row = await executor.queryOne('SELECT * FROM networks WHERE id = $1', [id]);
  return row === undefined ? null : mapNetworkRow(row);
}

export async function updateNetwork(
  executor: SqlExecutor,
  id: string,
  patch: NetworkPatch,
): Promise<NetworkRecord | null> {
  const assignments: string[] = [];
  const values: unknown[] = [id];
  for (const [column, value] of [
    ['name', patch.name],
    ['admission_mode', patch.admissionMode],
    ['max_peers', patch.maxPeers],
    ['peer_direct_max_rtt_ms', patch.peerDirectMaxRttMs],
  ] as const) {
    if (value !== undefined) {
      values.push(value);
      assignments.push(`${column} = $${values.length}`);
    }
  }
  if (assignments.length > 0) {
    await executor.execute(`UPDATE networks SET ${assignments.join(', ')} WHERE id = $1`, values);
  }
  return getNetwork(executor, id);
}

export async function rotateNetworkJoinKey(
  executor: SqlExecutor,
  id: string,
  newJoinKeyEnc: string,
  options: InviteLinkOptions = {},
): Promise<void> {
  const { dialect } = executor;
  await executor.execute(
    'UPDATE networks SET join_key_enc = $2, join_key_expires_at = $3, join_key_max_uses = $4, join_key_uses = 0 WHERE id = $1',
    [
      id,
      newJoinKeyEnc,
      dialect.encodeTimestamp(new Date(Date.now() + resolveInviteTtlMs(options))),
      options.inviteMaxUses ?? DEFAULT_INVITE_MAX_USES,
    ],
  );
}

export async function deleteNetwork(executor: SqlExecutor, id: string): Promise<void> {
  await executor.execute('DELETE FROM networks WHERE id = $1', [id]);
}

export async function upsertMemberJoinAttempt(
  executor: SqlExecutor,
  input: JoinAttemptInput,
): Promise<MemberRecord | null> {
  const { dialect } = executor;
  return executor.inTransaction(async (tx) => {
    const networkRow = await tx.queryOne(`SELECT * FROM networks WHERE id = $1${dialect.forUpdate}`, [
      input.networkId,
    ]);
    if (networkRow === undefined) {
      throw new StoreError('network-not-found', `network ${input.networkId} does not exist`);
    }

    const existingRow = await tx.queryOne('SELECT * FROM network_members WHERE network_id = $1 AND node_id = $2', [
      input.networkId,
      input.nodeId,
    ]);
    const decisionExisting: { status: MemberStatus; publicKeyHex: string } | null =
      existingRow === undefined
        ? null
        : { status: decodeMemberStatus(str(existingRow.status)), publicKeyHex: str(existingRow.public_key_hex) };

    let capacityUsed = 0;
    if (decisionExisting === null || decisionExisting.status === 'revoked' || decisionExisting.status === 'pending') {
      const counted = await tx.queryOne(
        `SELECT COUNT(*) AS count FROM network_members WHERE network_id = $1 AND status IN (${OCCUPYING_SQL})`,
        [input.networkId],
      );
      capacityUsed = toNum(counted?.count);
    }

    const effectiveMax =
      input.maxPeersCap !== undefined
        ? Math.min(toNum(networkRow.max_peers), input.maxPeersCap)
        : toNum(networkRow.max_peers);
    const storedKeyEnc = str(networkRow.join_key_enc);
    const expiresAtRaw = optIso(networkRow.join_key_expires_at);
    const expiresAtMs = expiresAtRaw === null ? Number.NaN : Date.parse(expiresAtRaw);
    const inviteUsable =
      storedKeyEnc !== '' &&
      Number.isFinite(expiresAtMs) &&
      Date.now() < expiresAtMs &&
      toNum(networkRow.join_key_uses) < toNum(networkRow.join_key_max_uses);
    const inviteMatched = input.joinKeyMatched && storedKeyEnc !== '' && input.verifiedJoinKeyEnc === storedKeyEnc;
    const pairing = input.pairingOwnerId !== undefined;
    if (pairing && input.pairingOwnerId !== str(networkRow.owner_id)) return null;

    const decision = decideJoinAttempt({
      admissionMode: str(networkRow.admission_mode) as AdmissionMode,
      maxPeers: effectiveMax,
      existing: decisionExisting,
      incomingPublicKeyHex: input.publicKeyHex,
      joinKeyMatched: pairing || (inviteMatched && inviteUsable),
      capacityUsed,
      isReconnect: input.isReconnect,
    });

    if (decision === 'removed') {
      throw new StoreError('member-removed', `member ${input.nodeId} was removed from network ${input.networkId}`);
    }
    if (decision === 'reject') {
      if (inviteMatched && !inviteUsable) {
        throw new StoreError('invite-expired', 'invite link expired or exhausted');
      }
      return null;
    }
    if (decision === 'limit-reached') {
      throw new StoreError('limit-reached', `network ${input.networkId} is at max peers (${effectiveMax})`);
    }

    const deviceRole = pairing ? 'owner' : 'member';
    if (decision === 'keep' && existingRow !== undefined) {
      if (!pairing || existingRow.device_role === deviceRole) return mapMemberRow(existingRow);
      const updated = await tx.queryOne(
        'UPDATE network_members SET device_role = $3 WHERE network_id = $1 AND node_id = $2 RETURNING *',
        [input.networkId, input.nodeId, deviceRole],
      );
      if (updated === undefined) {
        throw new StoreError('member-not-found', 'member row disappeared during join attempt');
      }
      return mapMemberRow(updated);
    }

    if (decision === 'authorize' && !pairing) {
      await tx.execute('UPDATE networks SET join_key_uses = join_key_uses + 1 WHERE id = $1', [input.networkId]);
    }

    if (decision === 'mismatch' && existingRow !== undefined) {
      const updated = await tx.queryOne(
        'UPDATE network_members SET status = $3, candidate_public_key_hex = $4 WHERE network_id = $1 AND node_id = $2 RETURNING *',
        [input.networkId, input.nodeId, 'mismatch', input.publicKeyHex],
      );
      if (updated === undefined) {
        throw new StoreError('member-not-found', 'member row disappeared during join attempt');
      }
      return mapMemberRow(updated);
    }

    if (decision === 'authorize' || decision === 'pending') {
      const nextStatus: MemberStatus = decision === 'authorize' ? 'authorized' : 'pending';
      const now = dialect.encodeTimestamp(new Date());
      if (existingRow !== undefined) {
        const updated = await tx.queryOne(
          'UPDATE network_members SET status = $3, public_key_hex = $4, candidate_public_key_hex = NULL, created_at = $5, device_role = $6 WHERE network_id = $1 AND node_id = $2 RETURNING *',
          [input.networkId, input.nodeId, nextStatus, input.publicKeyHex, now, deviceRole],
        );
        if (updated === undefined) {
          throw new StoreError('member-not-found', 'member row disappeared during join attempt');
        }
        return mapMemberRow(updated);
      }
      const hostedRouteId = deriveHostedRouteId(input.networkId, input.nodeId);
      const inserted = await tx.queryOne(
        'INSERT INTO network_members (network_id, node_id, name, note, hosted_route_id, status, public_key_hex, candidate_public_key_hex, nat_type, created_at, device_role) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $9, $10) RETURNING *',
        [
          input.networkId,
          input.nodeId,
          input.name ?? null,
          input.note ?? null,
          hostedRouteId,
          nextStatus,
          input.publicKeyHex,
          'unknown',
          now,
          deviceRole,
        ],
      );
      if (inserted === undefined) {
        throw new StoreError('member-not-found', 'member row disappeared during join attempt');
      }
      return mapMemberRow(inserted);
    }

    throw new StoreError('member-not-found', 'member row disappeared during join attempt');
  });
}

export async function transitionMemberStatus(
  executor: SqlExecutor,
  networkId: string,
  nodeId: string,
  action: TransitionAction,
  maxPeersCap?: number,
): Promise<MemberRecord> {
  const { dialect } = executor;
  return executor.inTransaction(async (tx) => {
    const network = await tx.queryOne(`SELECT id, max_peers FROM networks WHERE id = $1${dialect.forUpdate}`, [
      networkId,
    ]);
    if (network === undefined) {
      throw new StoreError('network-not-found', `network ${networkId} does not exist`);
    }
    const maxPeers = toNum(network.max_peers);

    const row = await tx.queryOne('SELECT * FROM network_members WHERE network_id = $1 AND node_id = $2', [
      networkId,
      nodeId,
    ]);
    if (row === undefined) {
      throw new StoreError('member-not-found', `member ${nodeId} does not exist in network ${networkId}`);
    }
    const status = decodeMemberStatus(str(row.status));
    const outcome = decideTransition(status, action);
    if (outcome === 'invalid') {
      throw new StoreError('invalid-transition', `action ${action} not allowed from status ${status}`);
    }
    const candidateHex = optText(row.candidate_public_key_hex);
    if (outcome.requiresCandidate === true && candidateHex === null) {
      throw new StoreError('invalid-transition', `repin requires a stored candidate public key (member ${nodeId})`);
    }
    if (outcome.needsCapacityCheck === true) {
      const effectiveMax = maxPeersCap !== undefined ? Math.min(maxPeers, maxPeersCap) : maxPeers;
      const counted = await tx.queryOne(
        `SELECT COUNT(*) AS count FROM network_members WHERE network_id = $1 AND status IN (${OCCUPYING_SQL})`,
        [networkId],
      );
      if (toNum(counted?.count) >= effectiveMax) {
        throw new StoreError('limit-reached', `network ${networkId} is at max peers (${effectiveMax})`);
      }
    }
    const nextPublicKey = outcome.promoteCandidate === true ? (candidateHex as string) : str(row.public_key_hex);
    const updated = await tx.queryOne(
      'UPDATE network_members SET status = $3, public_key_hex = $4, candidate_public_key_hex = NULL, device_role = $5 WHERE network_id = $1 AND node_id = $2 RETURNING *',
      [networkId, nodeId, outcome.next, nextPublicKey, outcome.promoteCandidate === true ? 'member' : row.device_role],
    );
    if (updated === undefined) {
      throw new StoreError('member-not-found', 'member disappeared after transition');
    }
    return mapMemberRow(updated);
  });
}

export async function updateMemberProfile(
  executor: SqlExecutor,
  networkId: string,
  nodeId: string,
  patch: MemberProfilePatch,
): Promise<MemberRecord> {
  const { dialect } = executor;
  try {
    return await executor.inTransaction(async (tx) => {
      const row = await tx.queryOne('SELECT * FROM network_members WHERE network_id = $1 AND node_id = $2', [
        networkId,
        nodeId,
      ]);
      if (row === undefined) {
        throw new StoreError('member-not-found', `member ${nodeId} does not exist in network ${networkId}`);
      }
      const nextName = 'name' in patch ? (patch.name ?? null) : optText(row.name);
      const nextNote = 'note' in patch ? (patch.note ?? null) : optText(row.note);
      const nextPwaSubdomain = 'pwaSubdomain' in patch ? optText(patch.pwaSubdomain) : optText(row.pwa_subdomain);
      if (nextPwaSubdomain !== null) {
        const conflict = await tx.queryOne(
          'SELECT network_id, node_id FROM network_members WHERE pwa_subdomain = $1 AND NOT (network_id = $2 AND node_id = $3) LIMIT 1',
          [nextPwaSubdomain, networkId, nodeId],
        );
        if (conflict !== undefined) {
          throw new StoreError('duplicate-pwa-subdomain', `pwa subdomain ${nextPwaSubdomain} is already in use`);
        }
      }
      const updated = await tx.queryOne(
        'UPDATE network_members SET name = $3, note = $4, pwa_subdomain = $5 WHERE network_id = $1 AND node_id = $2 RETURNING *',
        [networkId, nodeId, nextName, nextNote, nextPwaSubdomain],
      );
      if (updated === undefined) {
        throw new StoreError('member-not-found', 'member disappeared after profile update');
      }
      return mapMemberRow(updated);
    });
  } catch (error) {
    if (dialect.isUniqueViolation(error, 'pwa_subdomain')) {
      throw new StoreError('duplicate-pwa-subdomain', 'pwa subdomain is already in use');
    }
    throw error;
  }
}

export async function removeMember(executor: SqlExecutor, networkId: string, nodeId: string): Promise<void> {
  await executor.execute('DELETE FROM network_members WHERE network_id = $1 AND node_id = $2', [networkId, nodeId]);
}

export async function listMembers(executor: SqlExecutor, networkId: string): Promise<MemberRecord[]> {
  const { rows } = await executor.query(
    'SELECT * FROM network_members WHERE network_id = $1 ORDER BY created_at, node_id',
    [networkId],
  );
  return rows.map(mapMemberRow);
}

export async function sumCumulativeRelayBytes(executor: SqlExecutor): Promise<number> {
  const { dialect } = executor;
  const row = await executor.queryOne(
    `SELECT ${dialect.castBigIntAsText('COALESCE(SUM(cumulative_relay_bytes), 0)')} AS total FROM network_members`,
  );
  return row === undefined ? 0 : toNum(row.total);
}

export async function countNetworkMemberStats(
  executor: SqlExecutor,
  networkIds: ReadonlyArray<string>,
): Promise<Map<string, NetworkMemberStats>> {
  const stats = new Map<string, NetworkMemberStats>();
  if (networkIds.length === 0) return stats;
  const uniqueIds = [...new Set(networkIds)];
  for (const chunk of executor.dialect.buildTextInChunks('network_id', uniqueIds)) {
    const { rows } = await executor.query(
      `SELECT network_id,
         COALESCE(SUM(CASE WHEN status IN (${OCCUPYING_SQL}) THEN 1 ELSE 0 END), 0) AS total_devices,
         COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count
       FROM network_members
       WHERE ${chunk.clause}
       GROUP BY network_id`,
      chunk.params,
    );
    for (const row of rows) {
      stats.set(str(row.network_id), {
        totalDevices: toNum(row.total_devices),
        pendingCount: toNum(row.pending_count),
      });
    }
  }
  return stats;
}

export async function findMemberByPwaLabel(
  executor: SqlExecutor,
  label: string,
): Promise<PwaMemberLookup | null> {
  const normalized = label.trim().toLowerCase();
  if (normalized.length === 0) return null;
  const direct = await executor.queryOne(
    "SELECT network_id, node_id, status, name, pwa_subdomain FROM network_members WHERE pwa_subdomain = $1 AND status <> 'revoked' LIMIT 1",
    [normalized],
  );
  if (direct !== undefined) {
    return mapPwaLookup(direct);
  }
  const autoMatch = /^d-([a-f0-9]{16})$/.exec(normalized);
  if (autoMatch === null) return null;
  const fallback = await executor.queryOne(
    "SELECT network_id, node_id, status, name, pwa_subdomain FROM network_members WHERE hosted_route_id = $1 AND status <> 'revoked' AND pwa_subdomain IS NULL LIMIT 1",
    [autoMatch[1] as string],
  );
  return fallback !== undefined ? mapPwaLookup(fallback) : null;
}

export async function findMemberByHostedRouteId(
  executor: SqlExecutor,
  routeId: string,
): Promise<PwaMemberLookup | null> {
  const normalized = routeId.trim().toLowerCase();
  if (!/^[a-f0-9]{16}$/.test(normalized)) return null;
  const row = await executor.queryOne(
    "SELECT network_id, node_id, status, name, pwa_subdomain FROM network_members WHERE hosted_route_id = $1 AND status <> 'revoked' LIMIT 1",
    [normalized],
  );
  return row !== undefined ? mapPwaLookup(row) : null;
}
