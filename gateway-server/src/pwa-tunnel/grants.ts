import { createHash, randomBytes } from 'node:crypto';

export const DEFAULT_PWA_GRANT_TTL_MS = 5 * 60_000;
export const MAX_ACTIVE_PWA_GRANTS = 512;

export interface CreatePwaGrantInput {
  routeId: string;
  networkId: string;
  nodeId: string;
  ownerId: string;
  autoApprove?: boolean;
  deviceLabel?: string | null;
  ttlMs?: number;
  now?: number;
}

export interface CreatedPwaGrant {
  grantId: string;
  rawToken: string;
  autoApprove: boolean;
  expiresAt: string;
}

export interface RedeemedPwaGrant {
  grantId: string;
  routeId: string;
  autoApprove: boolean;
  deviceLabel: string | null;
  redeemedAt: string;
}

interface StoredPwaGrant {
  grantId: string;
  routeId: string;
  networkId: string;
  nodeId: string;
  ownerId: string;
  autoApprove: boolean;
  deviceLabel: string | null;
  expiresAtMs: number;
}

function hashGrantToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export class PwaGrantStore {
  readonly #byHash = new Map<string, StoredPwaGrant>();

  get size(): number {
    return this.#byHash.size;
  }

  #pruneExpired(nowMs: number): void {
    for (const [key, entry] of this.#byHash) {
      if (entry.expiresAtMs <= nowMs) {
        this.#byHash.delete(key);
      }
    }
  }

  createGrant(input: CreatePwaGrantInput): CreatedPwaGrant {
    const nowMs = input.now ?? Date.now();
    this.#pruneExpired(nowMs);
    while (this.#byHash.size >= MAX_ACTIVE_PWA_GRANTS) {
      const oldestKey = this.#byHash.keys().next().value;
      if (oldestKey === undefined) break;
      this.#byHash.delete(oldestKey);
    }

    const ttlMs = input.ttlMs !== undefined && Number.isFinite(input.ttlMs) && input.ttlMs > 0
      ? input.ttlMs
      : DEFAULT_PWA_GRANT_TTL_MS;
    const rawToken = randomBytes(24).toString('hex');
    const tokenHash = hashGrantToken(rawToken);
    const grantId = randomBytes(12).toString('hex');
    const expiresAtMs = nowMs + ttlMs;
    const autoApprove = input.autoApprove !== false;
    const label = typeof input.deviceLabel === 'string' && input.deviceLabel.trim().length > 0
      ? input.deviceLabel.trim().slice(0, 40)
      : null;

    this.#byHash.set(tokenHash, {
      grantId,
      routeId: input.routeId,
      networkId: input.networkId,
      nodeId: input.nodeId,
      ownerId: input.ownerId,
      autoApprove,
      deviceLabel: label,
      expiresAtMs,
    });

    return {
      grantId,
      rawToken,
      autoApprove,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  redeemGrant(routeId: string, rawToken: string, nowMs = Date.now()): RedeemedPwaGrant | null {
    if (typeof rawToken !== 'string' || rawToken.length < 16) {
      return null;
    }
    const tokenHash = hashGrantToken(rawToken);
    const entry = this.#byHash.get(tokenHash);
    if (entry === undefined) {
      return null;
    }
    if (entry.routeId !== routeId) {
      return null;
    }
    this.#byHash.delete(tokenHash);
    if (entry.expiresAtMs <= nowMs) {
      return null;
    }
    return {
      grantId: entry.grantId,
      routeId: entry.routeId,
      autoApprove: entry.autoApprove,
      deviceLabel: entry.deviceLabel,
      redeemedAt: new Date(nowMs).toISOString(),
    };
  }

  revokeMember(networkId: string, nodeId: string): void {
    for (const [key, entry] of this.#byHash) {
      if (entry.networkId === networkId && entry.nodeId === nodeId) {
        this.#byHash.delete(key);
      }
    }
  }

  revokeNetwork(networkId: string): void {
    for (const [key, entry] of this.#byHash) {
      if (entry.networkId === networkId) {
        this.#byHash.delete(key);
      }
    }
  }
}
