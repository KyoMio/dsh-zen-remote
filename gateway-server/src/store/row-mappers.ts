import { createHash, randomBytes } from 'node:crypto';

import {
  DEFAULT_GROUP_ID,
  PEER_DIRECT_MAX_RTT_MS_DEFAULT,
  SEAT_OCCUPYING_STATUSES,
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

/** Seat-occupying status SQL list derived from SEAT_OCCUPYING_STATUSES (compile-time constant). */
export const OCCUPYING_SQL = SEAT_OCCUPYING_STATUSES.map((status) => `'${status}'`).join(',');

export function nowIso(): string {
  return new Date().toISOString();
}

export function randomId16(): string {
  return randomBytes(8).toString('hex');
}

export function randomId24(): string {
  return randomBytes(12).toString('hex');
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function str(value: unknown): string {
  return typeof value === 'string' ? value : String(value);
}

export function toNum(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') return Number(value);
  return 0;
}

export function toBool(value: unknown): boolean {
  return value === true || value === 1;
}

/** Normalizes empty or non-string text values to null. */
export function optText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Normalizes Date (PostgreSQL timestamptz) or string timestamps to ISO-8601 strings. */
export function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return str(value);
}

/** Normalizes nullable/empty timestamps to ISO-8601 string or null. */
export function optIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.length === 0) return null;
  return toIso(value);
}

export function toTimestampMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  return Date.parse(str(value));
}

export function mapUserRow(row: Row): UserRecord {
  return {
    id: str(row.id),
    email: str(row.email),
    passwordHash: str(row.password_hash),
    role: str(row.role) === 'admin' ? 'admin' : 'user',
    active: toBool(row.active),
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
    isDefault: toBool(row.is_default),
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
    peerDirectMaxRttMs:
      row.peer_direct_max_rtt_ms === null || row.peer_direct_max_rtt_ms === undefined
        ? PEER_DIRECT_MAX_RTT_MS_DEFAULT
        : toNum(row.peer_direct_max_rtt_ms),
    createdAt: toIso(row.created_at),
  };
}

export function mapMemberRow(row: Row): MemberRecord {
  return {
    networkId: str(row.network_id),
    nodeId: str(row.node_id),
    name: optText(row.name),
    note: optText(row.note),
    pwaSubdomain: optText(row.pwa_subdomain),
    status: decodeMemberStatus(str(row.status)),
    publicKeyHex: str(row.public_key_hex),
    deviceRole: row.device_role === 'owner' || row.device_role === 'member' ? row.device_role : null,
    candidatePublicKeyHex: optText(row.candidate_public_key_hex),
    lastIp: optText(row.last_ip),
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
