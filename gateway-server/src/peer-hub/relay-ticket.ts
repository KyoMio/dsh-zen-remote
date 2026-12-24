import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { verifyEd25519, verifySelfCertifyingNodeId } from './peer-crypto.js';

export const RELAY_TICKET_TTL_MS = 120_000;
export const RELAY_AUTH_TTL_MS = 29_000;
export const RELAY_RESIDENCY_OVERLAP_MS = 10_000;
import { RELAY_ID_PATTERN } from '#shared-protocol/relay-frame';
export { RELAY_ID_PATTERN };
const VERSION_PATTERN = /^[a-f0-9]{32}$/;
const HEX_ID = /^[a-f0-9]{16}$/;
const SEGMENT = /^[A-Za-z0-9_-]+$/;

export interface RelayTicketClaims {
  networkId: string;
  nodeId: string;
  publicKeyHex: string;
  relayId: string;
  purpose: 'send' | 'receive';
  direction?: 'out' | 'in';
  memberVersion: string;
  generation: number;
  expiresAt: number;
}

export interface RelayVerificationKey {
  id: string;
  spki: string;
}

function publicSpki(key: KeyObject): string {
  const pub = key.type === 'public' ? key : createPublicKey(key);
  if (pub.asymmetricKeyType !== 'ed25519') throw new Error('relay keys must be Ed25519');
  return pub.export({ format: 'der', type: 'spki' }).toString('base64url');
}

export function relayVerificationKey(key: KeyObject): RelayVerificationKey {
  const spki = publicSpki(key);
  return { id: createHash('sha256').update(spki).digest('hex').slice(0, 32), spki };
}

export function relayPublicKey(input: RelayVerificationKey): KeyObject {
  const key = createPublicKey({ key: Buffer.from(input.spki, 'base64url'), type: 'spki', format: 'der' });
  const canonical = relayVerificationKey(key);
  if (canonical.id !== input.id || canonical.spki !== input.spki) throw new Error('invalid relay verification key');
  return key;
}

export function relayProofMessage(challengeHex: string, ticket: string): Buffer {
  return Buffer.from(`zr-edge-proof-v1|${challengeHex}|${createHash('sha256').update(ticket).digest('hex')}`, 'utf8');
}

export class RelayTicketSigner {
  #active: { key: KeyObject; verifier: RelayVerificationKey };
  readonly #published = new Map<string, RelayVerificationKey>();
  readonly #retiredAt = new Map<string, number>();

  constructor(active: KeyObject, retained: readonly KeyObject[] = []) {
    const verifier = relayVerificationKey(active);
    if (active.type !== 'private') throw new Error('relay signer requires a private key');
    this.#active = { key: active, verifier };
    this.#published.set(verifier.id, verifier);
    for (const key of retained) this.publish(key);
  }

  publish(key: KeyObject): string {
    const verifier = relayVerificationKey(key);
    this.#published.set(verifier.id, verifier);
    return verifier.id;
  }

  activate(key: KeyObject, now = Date.now()): void {
    const verifier = relayVerificationKey(key);
    if (key.type !== 'private' || !this.#published.has(verifier.id)) throw new Error('relay verifier must be published before activation');
    if (this.#active.verifier.id === verifier.id) return;
    this.#retiredAt.set(this.#active.verifier.id, now + RELAY_TICKET_TTL_MS);
    this.#retiredAt.delete(verifier.id);
    this.#active = { key, verifier };
  }

  verificationKeys(now = Date.now()): RelayVerificationKey[] {
    for (const [id, cutoff] of this.#retiredAt) {
      if (cutoff > now) continue;
      this.#published.delete(id);
      this.#retiredAt.delete(id);
    }
    return [...this.#published.values()];
  }

  sign(claims: Omit<RelayTicketClaims, 'expiresAt'>, now = Date.now()): string {
    const payload = Buffer.from(JSON.stringify({ ...claims, expiresAt: now + RELAY_TICKET_TTL_MS })).toString('base64url');
    const prefix = `zr1.${this.#active.verifier.id}.${payload}`;
    return `${prefix}.${sign(null, Buffer.from(prefix), this.#active.key).toString('base64url')}`;
  }
}

function parsedClaims(value: unknown, now: number, relayId: string): RelayTicketClaims | null {
  if (value === null || typeof value !== 'object') return null;
  const claims = value as Partial<RelayTicketClaims>;
  if (typeof claims.networkId !== 'string' || !HEX_ID.test(claims.networkId) ||
      typeof claims.nodeId !== 'string' || !/^[a-f0-9]{8}$/.test(claims.nodeId) ||
      typeof claims.publicKeyHex !== 'string' || !/^[a-f0-9]{64}$/.test(claims.publicKeyHex) ||
      !verifySelfCertifyingNodeId(claims.nodeId, claims.publicKeyHex) ||
      claims.relayId !== relayId || (claims.purpose !== 'send' && claims.purpose !== 'receive') ||
      (claims.direction !== undefined &&
        (claims.purpose !== 'send' || (claims.direction !== 'out' && claims.direction !== 'in'))) ||
      typeof claims.memberVersion !== 'string' || !VERSION_PATTERN.test(claims.memberVersion) ||
      typeof claims.generation !== 'number' || !Number.isSafeInteger(claims.generation) ||
      (claims.purpose === 'receive' ? claims.generation < 1 : claims.generation !== 0) ||
      typeof claims.expiresAt !== 'number' || !Number.isSafeInteger(claims.expiresAt) ||
      claims.expiresAt <= now || claims.expiresAt > now + RELAY_TICKET_TTL_MS + 5000) return null;
  return claims as RelayTicketClaims;
}

export function verifyRelayTicket(
  ticket: unknown, relayId: string, keys: ReadonlyMap<string, KeyObject>, now = Date.now(),
): RelayTicketClaims | null {
  if (typeof ticket !== 'string' || ticket.length > 2048) return null;
  const [version, id, payload, signature, extra] = ticket.split('.');
  if (version !== 'zr1' || id === undefined || payload === undefined || signature === undefined ||
      extra !== undefined || !SEGMENT.test(payload) || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return null;
  const key = keys.get(id);
  if (key === undefined) return null;
  try {
    if (!verify(null, Buffer.from(`${version}.${id}.${payload}`), key, Buffer.from(signature, 'base64url'))) return null;
    return parsedClaims(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')), now, relayId);
  } catch {
    return null;
  }
}

export function verifyRelayProof(claims: RelayTicketClaims, challengeHex: string, ticket: string, signature: unknown): boolean {
  return typeof signature === 'string' && verifyEd25519(relayProofMessage(challengeHex, ticket), claims.publicKeyHex, signature);
}
