// Shared quota/rate resolution and join/transition pre-calculation helpers for SqliteStore and PgStore.
import {
  StoreError,
  decideTransition,
  decodeMemberStatus,
  isUserGroupExpired,
} from './types.js';
import type {
  JoinAttemptInput,
  NetworkOwnerQuotaRecord,
  TransitionAction,
  TransitionOutcome,
} from './types.js';
import { optIso, optText, str, toNum } from './row-mappers.js';
import type { Row } from './row-mappers.js';

interface ResolvedOwnerQuotaParts {
  relayRateKbps: number;
  monthlyRelayQuotaBytes: number | null;
}

/**
 * Resolve effective relay rate from a joined network/owner/group row.
 * Returns null only when both the assigned group (or expired fallback) and default group are missing,
 * signaling the caller to fall back to a synthetic default group built from system_settings.
 */
export function resolveEffectiveRateFromRow(row: Row, nowMs: number): number | null {
  const groupExpiresAt = optIso(row.group_expires_at);
  const isExpiredFallback = isUserGroupExpired(groupExpiresAt, nowMs);
  const assignedExists = row.assigned_rate_kbps !== null && row.assigned_rate_kbps !== undefined;
  if (!isExpiredFallback && assignedExists) {
    return toNum(row.assigned_rate_kbps);
  }
  if (row.default_rate_kbps !== null && row.default_rate_kbps !== undefined) {
    return toNum(row.default_rate_kbps);
  }
  return null;
}

/**
 * Resolve effective relay rate and monthly quota from a joined network/owner/group row.
 * When `resolved` is null, both assigned (or expired) and default group rows are absent and
 * the caller should substitute values from a synthetic default group.
 */
export function resolveEffectiveQuotaFromRow(
  row: Row,
  nowMs: number,
): {
  groupExpiresAt: string | null;
  isExpiredFallback: boolean;
  resolved: ResolvedOwnerQuotaParts | null;
} {
  const groupExpiresAt = optIso(row.group_expires_at);
  const isExpiredFallback = isUserGroupExpired(groupExpiresAt, nowMs);
  const assignedExists = row.assigned_rate_kbps !== null && row.assigned_rate_kbps !== undefined;
  if (!isExpiredFallback && assignedExists) {
    return {
      groupExpiresAt,
      isExpiredFallback,
      resolved: {
        relayRateKbps: toNum(row.assigned_rate_kbps),
        monthlyRelayQuotaBytes:
          row.assigned_quota_bytes === null || row.assigned_quota_bytes === undefined
            ? null
            : toNum(row.assigned_quota_bytes),
      },
    };
  }
  if (row.default_rate_kbps !== null && row.default_rate_kbps !== undefined) {
    return {
      groupExpiresAt,
      isExpiredFallback,
      resolved: {
        relayRateKbps: toNum(row.default_rate_kbps),
        monthlyRelayQuotaBytes:
          row.default_quota_bytes === null || row.default_quota_bytes === undefined
            ? null
            : toNum(row.default_quota_bytes),
      },
    };
  }
  return { groupExpiresAt, isExpiredFallback, resolved: null };
}

export function buildNetworkOwnerQuotaRecord(
  row: Row,
  yearMonth: string,
  groupExpiresAt: string | null,
  isExpiredFallback: boolean,
  resolved: ResolvedOwnerQuotaParts,
): NetworkOwnerQuotaRecord {
  return {
    ownerId: str(row.owner_id),
    isAdmin: str(row.owner_role) === 'admin',
    relayRateKbps: resolved.relayRateKbps,
    monthlyRelayQuotaBytes: resolved.monthlyRelayQuotaBytes,
    dbUsedBytes: row.relay_bytes === null || row.relay_bytes === undefined ? 0 : toNum(row.relay_bytes),
    yearMonth,
    groupExpiresAt,
    isExpiredFallback,
  };
}

/** Cap a network's max_peers by an optional caller-supplied owner group seat limit. */
export function resolveEffectiveMaxPeers(networkMaxPeers: number, maxPeersCap?: number): number {
  return maxPeersCap !== undefined ? Math.min(networkMaxPeers, maxPeersCap) : networkMaxPeers;
}

/** Evaluate whether a network's invite link is currently usable and matches the verified join key. */
export function evaluateNetworkInvite(
  networkRow: Row,
  input: Pick<JoinAttemptInput, 'joinKeyMatched' | 'verifiedJoinKeyEnc'>,
  nowMs: number = Date.now(),
): { inviteUsable: boolean; inviteMatched: boolean } {
  const storedKeyEnc = str(networkRow.join_key_enc);
  const expiresAtRaw = optIso(networkRow.join_key_expires_at);
  const expiresAtMs = expiresAtRaw === null ? Number.NaN : Date.parse(expiresAtRaw);
  const inviteUsable =
    storedKeyEnc !== '' &&
    Number.isFinite(expiresAtMs) &&
    nowMs < expiresAtMs &&
    toNum(networkRow.join_key_uses) < toNum(networkRow.join_key_max_uses);
  const inviteMatched =
    input.joinKeyMatched && storedKeyEnc !== '' && input.verifiedJoinKeyEnc === storedKeyEnc;
  return { inviteUsable, inviteMatched };
}

/** Validate a member status transition and compute the next public key and device role. */
export function resolveTransitionPlan(
  row: Row,
  nodeId: string,
  action: TransitionAction,
): {
  outcome: TransitionOutcome;
  nextPublicKey: string;
  nextDeviceRole: string | null;
} {
  const status = decodeMemberStatus(str(row.status));
  const outcome = decideTransition(status, action);
  if (outcome === 'invalid') {
    throw new StoreError('invalid-transition', `action ${action} not allowed from status ${status}`);
  }
  // Require a non-empty stored candidate key before repin so corrupt rows never write null into public_key_hex.
  const candidateHex = optText(row.candidate_public_key_hex);
  if (outcome.requiresCandidate === true && candidateHex === null) {
    throw new StoreError('invalid-transition', `repin requires a stored candidate public key (member ${nodeId})`);
  }
  const nextPublicKey = outcome.promoteCandidate === true ? (candidateHex as string) : str(row.public_key_hex);
  const nextDeviceRole =
    outcome.promoteCandidate === true ? 'member' : (typeof row.device_role === 'string' ? row.device_role : null);
  return { outcome, nextPublicKey, nextDeviceRole };
}
