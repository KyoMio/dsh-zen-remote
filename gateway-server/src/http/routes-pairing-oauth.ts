import { normalizeNetworkId, normalizePublicKeyHex } from '../peer-hub/peer-crypto.js';
import type { RelayAuthority } from '../peer-hub/relay-authority.js';
import type { NetworkRecord, UserRecord } from '../store/types.js';
import { ApiError, currentSessionTokenHash, readJsonObjectBody, requestClientIp, requireUser, sendOk, SlidingWindowRateLimiter } from './auth.js';
import type { RouteContext, RouteDef } from './auth.js';
import { PairingOAuthError } from './pairing-oauth.js';
import type { PairingOAuth, PairingScope } from './pairing-oauth.js';
import { createOwnedNetwork, loadOwnedNetwork, parseName } from './routes-networks.js';

function bearer(ctx: RouteContext): string {
  const value = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(ctx.req.headers.authorization ?? '')?.[1];
  if (value === undefined) throw new PairingOAuthError('invalid_token');
  return value;
}

function networkView(network: NetworkRecord) {
  return { id: network.id, name: network.name, admissionMode: network.admissionMode, maxPeers: network.maxPeers };
}

function readConsent(body: Record<string, unknown>): { flow: 'browser' | 'device'; id: string } {
  const flow = body['flow'];
  const id = body['id'];
  if ((flow !== 'browser' && flow !== 'device') || typeof id !== 'string' || id.length > 43) {
    throw new PairingOAuthError('invalid_request');
  }
  return { flow, id };
}

export function buildPairingOAuthRoutes(oauth: PairingOAuth, relayAuthority?: RelayAuthority): RouteDef[] {
  const starts = new SlidingWindowRateLimiter(60_000, 25);
  const deviceLookup = new SlidingWindowRateLimiter(60_000, 12);
  const route = (method: string, path: string, handler: RouteDef['handler']): RouteDef => ({
    method, path: '/api/v1/oauth' + path,
    async handler(ctx, params) {
      try {
        await handler(ctx, params);
      } catch (err) {
        if (!(err instanceof PairingOAuthError)) throw err;
        throw new ApiError(err.code === 'invalid_token' ? 401 : err.code === 'invalid_scope' ? 403 :
          err.code === 'temporarily_unavailable' ? 429 : 400, err.code, err.code);
      }
    },
  });
  const account = async (ctx: RouteContext, scope: PairingScope): Promise<UserRecord> => {
    const id = await oauth.authorize(bearer(ctx), scope);
    const user = await ctx.store.findUserById(id);
    if (user === null || !user.active) throw new PairingOAuthError('invalid_token');
    return user;
  };
  return [
    route('GET', '/capabilities', async (ctx) => sendOk(ctx.res, { browser: true, device: true })),
    route('POST', '/browser', async (ctx) => {
      if (!starts.tryConsume(requestClientIp(ctx.req))) throw new PairingOAuthError('temporarily_unavailable');
      const result = oauth.beginBrowser(await readJsonObjectBody(ctx.req));
      sendOk(ctx.res, { ...result, authorization_uri: `/pairing-authorization#${result.request_id}` });
    }),
    route('POST', '/device', async (ctx) => {
      if (!starts.tryConsume(requestClientIp(ctx.req))) throw new PairingOAuthError('temporarily_unavailable');
      sendOk(ctx.res, { ...oauth.beginDevice(await readJsonObjectBody(ctx.req)), verification_uri: '/pairing-authorization' });
    }),
    route('POST', '/consent', async (ctx) => {
      const user = await requireUser(ctx);
      const { flow, id } = readConsent(await readJsonObjectBody(ctx.req));
      if (flow === 'device' && !deviceLookup.tryConsume(user.id)) throw new PairingOAuthError('temporarily_unavailable');
      sendOk(ctx.res, { account: { id: user.id, email: user.email }, ...oauth.consentDetails(flow, id) });
    }),
    route('POST', '/decision', async (ctx) => {
      const user = await requireUser(ctx);
      const sessionHash = currentSessionTokenHash(ctx.req);
      const body = await readJsonObjectBody(ctx.req);
      const { flow, id } = readConsent(body);
      if (sessionHash === null || body['account_id'] !== user.id || typeof body['allow'] !== 'boolean') {
        throw new PairingOAuthError('invalid_request');
      }
      if (flow === 'device' && !deviceLookup.tryConsume(user.id)) throw new PairingOAuthError('temporarily_unavailable');
      const redirect_uri = oauth.decide(flow, id, { userId: user.id, sessionHash }, body['allow']);
      sendOk(ctx.res, { redirect_uri });
    }),
    route('POST', '/token', async (ctx) => sendOk(ctx.res, await oauth.exchange(await readJsonObjectBody(ctx.req)))),
    route('POST', '/cancel', async (ctx) => {
      const body = await readJsonObjectBody(ctx.req);
      if (typeof body['device_code'] === 'string') oauth.cancelDevice(body['device_code']);
      if (typeof body['request_id'] === 'string') oauth.cancelBrowser(body['request_id']);
      sendOk(ctx.res, null);
    }),
    route('POST', '/revoke', async (ctx) => {
      oauth.revoke(bearer(ctx));
      sendOk(ctx.res, null);
    }),
    route('GET', '/networks', async (ctx) => {
      const user = await account(ctx, 'networks:read');
      sendOk(ctx.res, (await ctx.store.listNetworksByOwner(user.id)).map(networkView));
    }),
    route('GET', '/profile', async (ctx) => {
      const user = await account(ctx, 'networks:read');
      sendOk(ctx.res, { email: user.email });
    }),
    route('GET', '/networks/:id/relays', async (ctx, params) => {
      const user = await account(ctx, 'networks:read');
      const network = await loadOwnedNetwork(ctx, user.id, params['id'] ?? '');
      sendOk(ctx.res, relayAuthority?.metersNetwork(network.id) ? relayAuthority.healthyRelays() : []);
    }),
    route('POST', '/networks', async (ctx) => {
      const user = await account(ctx, 'networks:write');
      const body = await readJsonObjectBody(ctx.req);
      sendOk(ctx.res, networkView(await createOwnedNetwork(ctx, user, { name: body['name'], admissionMode: body['admissionMode'] })), 201);
    }),
    route('PATCH', '/networks/:id', async (ctx, params) => {
      const user = await account(ctx, 'networks:write');
      const network = await loadOwnedNetwork(ctx, user.id, params['id'] ?? '');
      const body = await readJsonObjectBody(ctx.req);
      const name = parseName(body['name']);
      const updated = await ctx.store.updateNetwork(network.id, { name });
      if (updated === null) throw new ApiError(404, 'NOT_FOUND', 'network not found');
      sendOk(ctx.res, networkView(updated));
    }),
    route('POST', '/networks/:id/permit', async (ctx, params) => {
      const token = bearer(ctx);
      const ownerId = await oauth.authorize(token, 'devices:join');
      const body = await readJsonObjectBody(ctx.req);
      const networkId = normalizeNetworkId(params['id']);
      const publicKeyHex = normalizePublicKeyHex(body['public_key']);
      if (networkId === null || publicKeyHex === null) throw new PairingOAuthError('invalid_request');
      await loadOwnedNetwork(ctx, ownerId, networkId);
      sendOk(ctx.res, await oauth.issuePermit(token, { networkId, publicKeyHex }));
    }),
  ];
}
