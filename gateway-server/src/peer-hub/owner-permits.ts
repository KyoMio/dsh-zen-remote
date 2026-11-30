import { createHash, randomBytes } from 'node:crypto';

export interface JoinPermitBinding {
  networkId: string;
  publicKeyHex: string;
}

export type VerifyJoinPermit = (value: string, binding: JoinPermitBinding) => Promise<string | null>;

const TTL_MS = 5 * 60_000;
const MAX_LIVE_PERMITS = 4096;

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class OwnerPermits {
  readonly #live = new Map<string, JoinPermitBinding & { ownerId: string; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(ownerId: string, publicKeyHex: string, networkIds: readonly string[]): Record<string, string> | null {
    const now = this.now();
    for (const [key, entry] of this.#live) {
      if (entry.expiresAt > now) break;
      this.#live.delete(key);
    }
    if (this.#live.size + networkIds.length > MAX_LIVE_PERMITS) return null;
    return Object.fromEntries(networkIds.map((networkId) => {
      const permit = randomBytes(32).toString('base64url');
      this.#live.set(digest(permit), { ownerId, publicKeyHex, networkId, expiresAt: now + TTL_MS });
      return [networkId, permit];
    }));
  }

  consume(value: string, { networkId, publicKeyHex }: JoinPermitBinding): string | null {
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
    const key = digest(value);
    const permit = this.#live.get(key);
    if (permit === undefined || permit.expiresAt <= this.now() ||
        permit.networkId !== networkId || permit.publicKeyHex !== publicKeyHex) return null;
    this.#live.delete(key);
    return permit.ownerId;
  }
}
