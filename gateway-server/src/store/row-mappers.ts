// Shared SQL row-to-domain mappers and scalar normalizers for SqliteStore and PgStore.
import {
  DEFAULT_GROUP_ID,
  PEER_DIRECT_MAX_RTT_MS_DEFAULT,
  decodeMemberStatus,
} from './types.js';
import type {
  AdmissionMode,
  MemberRecord,
  NatType,
  NetworkRecord,
  PwaMemberLookup,
  UserGroupRecord,
  UserRecord,
} from './types.js';

export type Row = Record<string, unknown>;

export function str(value: unknown): string {
  return typeof value === 'string' ? value : String(value);
}

export function toNum(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') return Number(value);
  return 0;
}

/** Normalize Date (pg timestamptz) or string timestamps to ISO-8601 text. */
export function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return str(value);
}

/** Normalize nullable Date/string timestamps to ISO-8601 text or null. */
export function optIso(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  return toIso(value);
}

/** Non-empty string or null (maps SQL NULL and empty string to null). */
export function optText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function mapUserRow(row: Row): UserRecord {
  return {
    id: str(row.id),
    email: str(row.email),
    passwordHash: str(row.password_hash),
    role: str(row.role) === 'admin' ? 'admin' : 'user',
    active: row.active === true || row.active === 1,
    groupId: optText(row.group_id) ?? DEFAULT_GROUP_ID,
    groupExpiresAt: optIso(row.group_expires_at),
    emailVerifiedAt: optIso(row.email_verified_at),
    createdAt: toIso(row.created_at),
  };
}

export function mapGroupRow(row: Row): UserGroupRecord {
  const quota = row.monthly_relay_quota_bytes;
  return {
    id: str(row.id),
    code: str(row.code),
    name: str(row.name),
    description: typeof row.description === 'string' ? row.description : '',
    isDefault: row.is_default === true || row.is_default === 1,
    maxNetworks: toNum(row.max_networks),
    maxPeersPerNetwork: toNum(row.max_peers_per_network),
    relayRateKbps: toNum(row.relay_rate_kbps),
    monthlyRelayQuotaBytes: quota === null || quota === undefined ? null : toNum(quota),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function mapNetworkRow(row: Row): NetworkRecord {
  return {
    id: str(row.id),
    ownerId: str(row.owner_id),
    name: str(row.name),
    admissionMode: str(row.admission_mode) as AdmissionMode,
    joinKeyEnc: str(row.join_key_enc),
    joinKeyExpiresAt: optIso(row.join_key_expires_at),
    joinKeyMaxUses: toNum(row.join_key_max_uses),
    joinKeyUses: toNum(row.join_key_uses),
    maxPeers: toNum(row.max_peers),
    peerDirectMaxRttMs: row.peer_direct_max_rtt_ms === null || row.peer_direct_max_rtt_ms === undefined
      ? PEER_DIRECT_MAX_RTT_MS_DEFAULT
      : toNum(row.peer_direct_max_rtt_ms),
    createdAt: toIso(row.created_at),
  };
}

export function mapMemberRow(row: Row): MemberRecord {
  return {
    networkId: str(row.network_id),
    nodeId: str(row.node_id),
    // Preserve empty strings written by profile/telemetry APIs so read and write contracts match on both backends.
    name: typeof row.name === 'string' ? row.name : null,
    note: typeof row.note === 'string' ? row.note : null,
    pwaSubdomain: optText(row.pwa_subdomain),
    status: decodeMemberStatus(str(row.status)),
    publicKeyHex: str(row.public_key_hex),
    deviceRole: row.device_role === 'owner' || row.device_role === 'member' ? row.device_role : null,
    candidatePublicKeyHex: optText(row.candidate_public_key_hex),
    lastIp: typeof row.last_ip === 'string' ? row.last_ip : null,
    natType: str(row.nat_type) as NatType,
    cumulativeRelayBytes: toNum(row.cumulative_relay_bytes),
    lastSeenAt: optIso(row.last_seen_at),
    createdAt: toIso(row.created_at),
  };
}

export function mapPwaLookup(row: Row): PwaMemberLookup {
  return {
    networkId: str(row.network_id),
    nodeId: str(row.node_id),
    status: decodeMemberStatus(str(row.status)),
    name: optText(row.name),
    pwaSubdomain: optText(row.pwa_subdomain),
  };
}
