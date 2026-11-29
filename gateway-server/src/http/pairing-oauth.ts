import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export const PAIRING_OAUTH_CLIENT_ID = 'zen-remote-pairing';
export const PAIRING_CALLBACK_PATH = '/oauth/callback';
export const PAIRING_SCOPES = ['networks:read', 'networks:write', 'devices:join'] as const;
export type PairingScope = typeof PAIRING_SCOPES[number];

const BROWSER_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 60_000;
const TOKEN_TTL_MS = 10 * 60_000;
const PERMIT_TTL_MS = 2 * 60_000;
const POLL_INTERVAL = 5;
const MAX_PENDING = 4096;
const SHORT_CODE_ALPHABET = 'BCDFGHJKMNPQRSTVWXYZ23456789';
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export type OAuthErrorCode = 'invalid_request' | 'invalid_grant' | 'invalid_scope' | 'invalid_token' |
  'access_denied' | 'authorization_pending' | 'slow_down' | 'expired_token' | 'temporarily_unavailable';

export class PairingOAuthError extends Error {
  constructor(readonly code: OAuthErrorCode) {
    super(code);
  }
}

function hash(input: string): string {
  return createHash('sha256').update(input).digest('base64url');
}

function secret(): string {
  return randomBytes(32).toString('base64url');
}

export function parsePairingRedirect(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})\/oauth\/callback$/.exec(value);
  return match !== null && Number(match[1]) <= 65535 ? value : null;
}

function requiredText(input: unknown, pattern: RegExp): string {
  if (typeof input !== 'string' || !pattern.test(input)) throw new PairingOAuthError('invalid_request');
  return input;
}

interface AuthorizationRequest {
  scopes: PairingScope[];
  deviceName: string;
  expiresAt: number;
}

interface BrowserRequest extends AuthorizationRequest {
  redirectUri: string;
  challenge: string;
  state: string;
}

export interface PairingSession {
  userId: string;
  sessionHash: string;
}

interface Entitlement extends PairingSession {
  scopes: PairingScope[];
  expiresAt: number;
}

interface AuthorizationCode extends Entitlement {
  redirectUri: string;
  challenge: string;
}

interface DeviceRequest extends AuthorizationRequest {
  userCode: string;
  interval: number;
  nextPoll: number;
  decision?: PairingSession | 'denied';
}

export interface PairingPermitBinding {
  networkId: string;
  publicKeyHex: string;
}

interface Permit extends PairingPermitBinding {
  tokenHash: string;
  expiresAt: number;
}

export class PairingOAuth {
  readonly #browser = new Map<string, BrowserRequest>();
  readonly #codes = new Map<string, AuthorizationCode>();
  readonly #tokens = new Map<string, Entitlement>();
  readonly #devices = new Map<string, DeviceRequest>();
  readonly #permits = new Map<string, Permit>();

  constructor(
    private readonly sessionOwner: (sessionHash: string, now: number) => Promise<string | null>,
    private readonly now: () => number = Date.now,
  ) {}

  #add<T extends { expiresAt: number }>(entries: Map<string, T>, key: string, entry: T): void {
    if (entries.size >= MAX_PENDING) {
      const now = this.now();
      for (const [id, value] of entries) if (value.expiresAt <= now) entries.delete(id);
      if (entries.size >= MAX_PENDING) throw new PairingOAuthError('temporarily_unavailable');
    }
    entries.set(key, entry);
  }

  #request(body: Record<string, unknown>): AuthorizationRequest {
    if (body['client_id'] !== PAIRING_OAUTH_CLIENT_ID) throw new PairingOAuthError('invalid_request');
    const scopes = typeof body['scope'] === 'string'
      ? [...new Set(body['scope'].split(' ').map((scope) => scope === 'networks:join' ? 'devices:join' : scope))] : [];
    if (scopes.length === 0 || scopes.some((scope) => !PAIRING_SCOPES.includes(scope as PairingScope))) {
      throw new PairingOAuthError('invalid_scope');
    }
    const name = typeof body['device_name'] === 'string' ? body['device_name'].trim() : '';
    return {
      scopes: scopes as PairingScope[],
      deviceName: requiredText(name, /^[^\u0000-\u001f\u007f]{1,80}$/u),
      expiresAt: this.now() + BROWSER_TTL_MS,
    };
  }

  beginBrowser(body: Record<string, unknown>): { request_id: string; expires_in: number } {
    const base = this.#request(body);
    const redirectUri = parsePairingRedirect(body['redirect_uri']);
    if (redirectUri === null || body['code_challenge_method'] !== 'S256') throw new PairingOAuthError('invalid_request');
    const challenge = requiredText(body['code_challenge'], OPAQUE);
    const state = requiredText(body['state'], /^[A-Za-z0-9_-]{22,128}$/);
    const id = secret();
    this.#add(this.#browser, hash(id), { ...base, redirectUri, challenge, state });
    return { request_id: id, expires_in: BROWSER_TTL_MS / 1000 };
  }

  beginDevice(body: Record<string, unknown>): { device_code: string; user_code: string; expires_in: number; interval: number } {
    const base = this.#request(body);
    let userCode: string;
    do {
      userCode = Array.from({ length: 8 }, () => SHORT_CODE_ALPHABET[randomInt(SHORT_CODE_ALPHABET.length)]).join('');
    } while (this.#deviceByUserCode(userCode) !== undefined);
    const deviceCode = secret();
    this.#add(this.#devices, hash(deviceCode), { ...base, userCode, interval: POLL_INTERVAL, nextPoll: this.now() + POLL_INTERVAL * 1000 });
    return {
      device_code: deviceCode,
      user_code: `${userCode.slice(0, 4)}-${userCode.slice(4)}`,
      expires_in: BROWSER_TTL_MS / 1000,
      interval: POLL_INTERVAL,
    };
  }

  #deviceByUserCode(userCode: string): DeviceRequest | undefined {
    const now = this.now();
    for (const device of this.#devices.values()) {
      if (device.userCode === userCode && device.expiresAt > now) return device;
    }
    return undefined;
  }

  #findConsent(flow: 'browser' | 'device', id: string): BrowserRequest | DeviceRequest {
    const request = flow === 'browser' ? this.#browser.get(hash(requiredText(id, OPAQUE))) :
      this.#deviceByUserCode(requiredText(id.toUpperCase(), /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/).replace('-', ''));
    if (request === undefined || request.expiresAt <= this.now() || ('decision' in request && request.decision !== undefined)) {
      throw new PairingOAuthError('expired_token');
    }
    return request;
  }

  consentDetails(flow: 'browser' | 'device', id: string): { scopes: PairingScope[]; deviceName: string } {
    const request = this.#findConsent(flow, id);
    return { scopes: [...request.scopes], deviceName: request.deviceName };
  }

  decide(flow: 'browser' | 'device', id: string, session: PairingSession, allow: boolean): string | null {
    const request = this.#findConsent(flow, id);
    if (!('redirectUri' in request)) {
      request.decision = allow ? session : 'denied';
      return null;
    }
    const target = new URL(request.redirectUri);
    target.searchParams.set('state', request.state);
    if (allow) {
      const code = secret();
      this.#add(this.#codes, hash(code), {
        ...session, scopes: request.scopes, redirectUri: request.redirectUri, challenge: request.challenge,
        expiresAt: this.now() + CODE_TTL_MS,
      });
      target.searchParams.set('code', code);
    } else {
      target.searchParams.set('error', 'access_denied');
    }
    this.#browser.delete(hash(id));
    return target.href;
  }

  async #hasSession(session: PairingSession): Promise<boolean> {
    return await this.sessionOwner(session.sessionHash, this.now()) === session.userId;
  }

  async exchange(body: Record<string, unknown>): Promise<{ access_token: string; token_type: 'Bearer'; expires_in: number; scope: string }> {
    if (body['client_id'] !== PAIRING_OAUTH_CLIENT_ID) throw new PairingOAuthError('invalid_request');
    let session: PairingSession;
    let scopes: PairingScope[];
    if (body['grant_type'] === 'authorization_code') {
      const key = hash(requiredText(body['code'], OPAQUE));
      const code = this.#codes.get(key);
      const verifier = requiredText(body['code_verifier'], VERIFIER);
      if (code === undefined || code.expiresAt <= this.now() || code.redirectUri !== body['redirect_uri'] ||
          !timingSafeEqual(Buffer.from(code.challenge), Buffer.from(hash(verifier)))) {
        throw new PairingOAuthError('invalid_grant');
      }
      this.#codes.delete(key);
      session = code;
      scopes = code.scopes;
    } else if (body['grant_type'] === 'urn:ietf:params:oauth:grant-type:device_code') {
      const key = hash(requiredText(body['device_code'], OPAQUE));
      const device = this.#devices.get(key);
      const now = this.now();
      if (device === undefined || device.expiresAt <= now) throw new PairingOAuthError('expired_token');
      if (now < device.nextPoll) {
        device.interval += POLL_INTERVAL;
        device.nextPoll = now + 1000 * device.interval;
        throw new PairingOAuthError('slow_down');
      }
      device.nextPoll = now + 1000 * device.interval;
      if (device.decision === undefined) throw new PairingOAuthError('authorization_pending');
      this.#devices.delete(key);
      if (device.decision === 'denied') throw new PairingOAuthError('access_denied');
      session = device.decision;
      scopes = device.scopes;
    } else {
      throw new PairingOAuthError('invalid_request');
    }
    if (!await this.#hasSession(session)) throw new PairingOAuthError('invalid_grant');
    const token = secret();
    this.#add(this.#tokens, hash(token), {
      userId: session.userId, sessionHash: session.sessionHash, scopes, expiresAt: this.now() + TOKEN_TTL_MS,
    });
    return { access_token: token, token_type: 'Bearer', expires_in: TOKEN_TTL_MS / 1000, scope: scopes.join(' ') };
  }

  async authorize(token: string, scope: PairingScope): Promise<string> {
    const key = hash(token);
    const entry = this.#tokens.get(key);
    if (entry === undefined || entry.expiresAt <= this.now() || !await this.#hasSession(entry) ||
        this.#tokens.get(key) !== entry || entry.expiresAt <= this.now()) throw new PairingOAuthError('invalid_token');
    if (!entry.scopes.includes(scope)) throw new PairingOAuthError('invalid_scope');
    return entry.userId;
  }

  revoke(token: string): void {
    this.#tokens.delete(hash(token));
  }

  cancelDevice(deviceCode: string): void {
    this.#devices.delete(hash(deviceCode));
  }

  cancelBrowser(requestId: string): void {
    this.#browser.delete(hash(requestId));
  }

  async issuePermit(token: string, binding: PairingPermitBinding): Promise<{ permit: string; expires_in: number }> {
    await this.authorize(token, 'devices:join');
    const permit = secret();
    this.#add(this.#permits, hash(permit), { ...binding, tokenHash: hash(token), expiresAt: this.now() + PERMIT_TTL_MS });
    return { permit, expires_in: PERMIT_TTL_MS / 1000 };
  }

  async consumePermit(value: string, binding: PairingPermitBinding): Promise<string | null> {
    if (!OPAQUE.test(value)) return null;
    const key = hash(value);
    const permit = this.#permits.get(key);
    if (permit === undefined || permit.networkId !== binding.networkId || permit.publicKeyHex !== binding.publicKeyHex ||
        permit.expiresAt <= this.now()) return null;
    const token = this.#tokens.get(permit.tokenHash);
    if (token === undefined || token.expiresAt <= this.now() || !await this.#hasSession(token) ||
        this.#permits.get(key) !== permit || permit.expiresAt <= this.now() || this.#tokens.get(permit.tokenHash) !== token ||
        token.expiresAt <= this.now()) return null;
    this.#permits.delete(key);
    return token.userId;
  }
}
