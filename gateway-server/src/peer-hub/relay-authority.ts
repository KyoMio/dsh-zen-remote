import { createPrivateKey, createPublicKey, randomBytes, timingSafeEqual } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  RELAY_AUTH_TTL_MS, RELAY_RESIDENCY_OVERLAP_MS, RELAY_ID_PATTERN, RelayTicketSigner, relayPublicKey, verifyRelayTicket,
} from './relay-ticket.js';
import type { RelayTicketClaims, RelayVerificationKey } from './relay-ticket.js';

export interface RelayEndpoint {
  relayId: string;
  origin: string;
}

export interface RelayRegistration extends RelayEndpoint {
  credential: string;
}

export interface RelayMember {
  networkId: string;
  nodeId: string;
  publicKeyHex: string;
}

export interface RelayAdmission extends RelayMember {
  memberVersion: string;
}

export interface RelayResidence extends RelayAdmission {
  relayId: string;
  generation: number;
  expiresAt: number;
}

export interface RelaySnapshot {
  expiresAt: number;
  keys: RelayVerificationKey[];
  members: RelayAdmission[];
  residences: RelayResidence[];
  draining: boolean;
  rates?: Record<string, number>;
}

interface RelayState {
  endpoint: RelayEndpoint;
  credential: Buffer;
  seenAt: number;
  draining: boolean;
}

interface MemberState {
  admission: RelayAdmission;
  current: RelayResidence | null;
  overlap: RelayResidence | null;
}

const memberKey = (networkId: string, nodeId: string): string => `${networkId}:${nodeId}`;
const HEALTH_TTL_MS = 15_000;

export function loadRelayAuthority(file: string, announce: (residence: RelayResidence | null, member: RelayAdmission) => void): RelayAuthority {
  const value = JSON.parse(readFileSync(file, 'utf8')) as {
    signingKeyFile?: unknown; retainedPublicKeyFiles?: unknown; networks?: unknown; relays?: unknown;
  } | null;
  if (typeof value?.signingKeyFile !== 'string' || !Array.isArray(value.networks) ||
      !value.networks.every((id) => typeof id === 'string' && /^[a-f0-9]{16}$/.test(id)) ||
      !Array.isArray(value.relays) || value.relays.length > 32 ||
      !value.relays.every((relay) => relay !== null && typeof relay === 'object' &&
        typeof relay.relayId === 'string' && typeof relay.origin === 'string' && typeof relay.credential === 'string') ||
      (value.retainedPublicKeyFiles !== undefined && (!Array.isArray(value.retainedPublicKeyFiles) ||
        !value.retainedPublicKeyFiles.every((name) => typeof name === 'string')))) {
    throw new Error('invalid relay authority configuration');
  }
  const active = createPrivateKey(readFileSync(value.signingKeyFile));
  const retained = (value.retainedPublicKeyFiles ?? []).map((name: string) => createPublicKey(readFileSync(name)));
  return new RelayAuthority(new RelayTicketSigner(active, retained), value.relays, new Set(value.networks), announce);
}

export class RelayAuthority {
  readonly #members = new Map<string, MemberState>();
  readonly #relays = new Map<string, RelayState>();
  #generation = 0;

  constructor(
    private readonly signer: RelayTicketSigner,
    relays: readonly RelayRegistration[],
    private readonly enabledNetworks: ReadonlySet<string>,
    private readonly announce: (residence: RelayResidence | null, member: RelayAdmission) => void,
    private readonly now: () => number = Date.now,
  ) {
    for (const { relayId, origin, credential } of relays) {
      const url = new URL(origin);
      const loopbackHttp = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
      if (!RELAY_ID_PATTERN.test(relayId) || relayId === 'primary' || this.#relays.has(relayId) || origin !== url.origin ||
          (url.protocol !== 'https:' && !loopbackHttp) || !/^[A-Za-z0-9_-]{43,96}$/.test(credential)) {
        throw new Error('invalid relay registration');
      }
      this.#relays.set(relayId, { endpoint: { relayId, origin }, credential: Buffer.from(credential), seenAt: -Infinity, draining: false });
    }
  }

  register(member: RelayMember): RelayAdmission | null {
    if (!this.enabledNetworks.has(member.networkId)) return null;
    const admission = { ...member, memberVersion: randomBytes(16).toString('hex') };
    this.#members.set(memberKey(member.networkId, member.nodeId), { admission, current: null, overlap: null });
    return admission;
  }

  remove(admission: RelayAdmission): void {
    if (!this.isCurrent(admission)) return;
    this.#members.delete(memberKey(admission.networkId, admission.nodeId));
    this.announce(null, admission);
  }

  isCurrent(admission: RelayAdmission): boolean {
    const found = this.#members.get(memberKey(admission.networkId, admission.nodeId))?.admission;
    return found?.memberVersion === admission.memberVersion && found.publicKeyHex === admission.publicKeyHex;
  }

  authenticates(relayId: string, credential: string): boolean {
    const expected = this.#relays.get(relayId)?.credential;
    const presented = Buffer.from(credential);
    return expected !== undefined && expected.length === presented.length && timingSafeEqual(expected, presented);
  }

  metersNetwork(networkId: string): boolean {
    return this.enabledNetworks.has(networkId);
  }

  rateShare(rateKbps: number): number {
    return rateKbps / (this.#relays.size + 1);
  }

  currentResidence(networkId: string, nodeId: string): RelayResidence | null {
    const current = this.#members.get(memberKey(networkId, nodeId))?.current;
    return current !== undefined && current !== null && current.expiresAt > this.now() ? current : null;
  }

  catalog(admission: RelayAdmission): RelayEndpoint[] {
    if (!this.isCurrent(admission)) return [];
    return this.healthyRelays();
  }

  healthyRelays(): RelayEndpoint[] {
    const now = this.now();
    return [...this.#relays.values()]
      .filter((relay) => !relay.draining && now - relay.seenAt < HEALTH_TTL_MS)
      .map((relay) => relay.endpoint);
  }

  residences(admission: RelayAdmission): RelayResidence[] {
    if (!this.isCurrent(admission)) return [];
    const now = this.now();
    return [...this.#members.values()].flatMap(({ current }) =>
      current !== null && current.networkId === admission.networkId && current.expiresAt > now ? [current] : []);
  }

  issue(admission: RelayAdmission, relayId: string, purpose: 'send' | 'receive', direction?: RelayTicketClaims['direction']): string | null {
    if (!this.isCurrent(admission)) return null;
    const relay = this.#relays.get(relayId);
    const now = this.now();
    if (relay === undefined || relay.draining || now - relay.seenAt >= HEALTH_TTL_MS) return null;
    const generation = purpose === 'receive' ? ++this.#generation : 0;
    return this.signer.sign({
      ...admission, relayId, purpose, generation,
      ...(purpose === 'send' && direction !== undefined ? { direction } : {}),
    }, now);
  }

  adopt(relayId: string, ticket: unknown): RelayResidence | null {
    const now = this.now();
    const relay = this.#relays.get(relayId);
    if (relay === undefined || relay.draining || now - relay.seenAt >= HEALTH_TTL_MS) return null;
    const keys = new Map<string, KeyObject>(this.signer.verificationKeys(now).map((key) => [key.id, relayPublicKey(key)]));
    const claims = verifyRelayTicket(ticket, relayId, keys, now);
    if (claims === null || claims.purpose !== 'receive' || !this.isCurrent(claims)) return null;
    return this.#adoptCurrent(claims, now);
  }

  #adoptCurrent(claims: RelayTicketClaims, now: number): RelayResidence | null {
    const entry = this.#members.get(memberKey(claims.networkId, claims.nodeId));
    if (entry === undefined) return null;
    if (entry.current !== null && claims.generation <= entry.current.generation) return null;
    const current = {
      ...entry.admission, relayId: claims.relayId, generation: claims.generation,
      expiresAt: now + RELAY_AUTH_TTL_MS,
    };
    entry.overlap = entry.current === null ? null : {
      ...entry.current, expiresAt: Math.min(entry.current.expiresAt, now + RELAY_RESIDENCY_OVERLAP_MS),
    };
    entry.current = current;
    this.announce(current, entry.admission);
    return current;
  }

  heartbeat(relayId: string, draining: boolean, live: readonly { networkId: string; nodeId: string; generation: number }[]): RelaySnapshot | null {
    const relay = this.#relays.get(relayId);
    if (relay === undefined) return null;
    const now = this.now();
    relay.seenAt = now;
    relay.draining = draining;
    for (const report of live) {
      const entry = this.#members.get(memberKey(report.networkId, report.nodeId));
      const current = entry?.current;
      if (entry === undefined || current === undefined || current === null || current.relayId !== relayId ||
          current.generation !== report.generation || current.expiresAt <= now) continue;
      current.expiresAt = now + RELAY_AUTH_TTL_MS;
      this.announce(current, entry.admission);
    }
    const residences = [...this.#members.values()].flatMap(({ current, overlap }) =>
      [current, overlap].filter((item): item is RelayResidence => item !== null && item.relayId === relayId && item.expiresAt > now));
    return {
      expiresAt: now + RELAY_AUTH_TTL_MS, keys: this.signer.verificationKeys(now),
      members: [...this.#members.values()].map(({ admission }) => admission), residences, draining,
    };
  }
}
