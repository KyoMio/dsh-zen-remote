import { isIP } from 'node:net';
import type { RelayAuthority } from '../peer-hub/relay-authority.js';
import type { NatObservation } from '../peer-hub/udp-stun.js';
import { StoreError } from '../store/types.js';
import type { RelayUsageBatch } from '../store/types.js';
import { requestIsHttps } from '../shared/trusted-proxy.js';
import { ApiError, readJsonObjectBody, sendOk } from './primitives.js';
import type { RouteDef } from './primitives.js';

export function buildRelayControlRoutes(authority: RelayAuthority, onNat?: (record: NatObservation) => void): RouteDef[] {
  const route = (path: string, handler: RouteDef['handler']): RouteDef => ({
    method: 'POST', path: '/api/v1/relay-control/:relayId/' + path,
    async handler(ctx, params) {
      const peer = ctx.req.socket.remoteAddress;
      const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
      const header = /^Bearer ([A-Za-z0-9_-]{43,96})$/.exec(ctx.req.headers.authorization ?? '');
      if ((!loopback && !requestIsHttps(ctx.req)) || header === null ||
          !authority.authenticates(params.relayId ?? '', header[1] ?? '')) {
        throw new ApiError(401, 'RELAY_UNAUTHORIZED', 'relay authentication required');
      }
      ctx.res.setHeader('Cache-Control', 'no-store');
      await handler(ctx, params);
    },
  });
  return [
    route('heartbeat', async (ctx, params) => {
      const body = await readJsonObjectBody(ctx.req);
      const live = body['live'];
      if (typeof body['draining'] !== 'boolean' || !Array.isArray(live) || live.length > 2048 ||
          !live.every((item) => item !== null && typeof item === 'object' &&
            typeof item.networkId === 'string' && /^[a-f0-9]{16}$/.test(item.networkId) &&
            typeof item.nodeId === 'string' && /^[a-f0-9]{8}$/.test(item.nodeId) &&
            Number.isSafeInteger(item.generation) && item.generation > 0)) {
        throw new ApiError(400, 'INVALID_RELAY_REPORT', 'invalid relay heartbeat');
      }
      const snapshot = authority.heartbeat(params.relayId ?? '', body['draining'], live);
      if (snapshot === null) throw new ApiError(404, 'RELAY_NOT_FOUND', 'relay not found');
      const networkIds = [...new Set(snapshot.members.map(({ networkId }) => networkId))];
      let resolvedRates: Map<string, number>;
      try {
        resolvedRates = networkIds.length > 0 ? await ctx.store.resolveNetworkRelayRates(networkIds) : new Map();
      } catch {
        throw new ApiError(503, 'RELAY_RATE_UNAVAILABLE', 'failed to resolve relay rates');
      }
      const rates: Record<string, number> = {};
      for (const id of networkIds) {
        const rateKbps = resolvedRates.get(id);
        rates[id] = rateKbps === undefined ? 0 : authority.rateShare(rateKbps);
      }
      sendOk(ctx.res, { ...snapshot, rates });
    }),
    route('residence', async (ctx, params) => {
      const body = await readJsonObjectBody(ctx.req, 4096);
      const result = authority.adopt(params.relayId ?? '', body['ticket']);
      if (result === null) throw new ApiError(409, 'INVALID_RELAY_RESIDENCE', 'residence could not be established');
      sendOk(ctx.res, result);
    }),
    route('stun', async (ctx, params) => {
      const body = await readJsonObjectBody(ctx.req, 4096);
      const { networkId, nodeId, generation, natType, reflexiveIp, reflexivePort, serverPortRole, portDelta } = body;
      if (typeof networkId !== 'string' || typeof nodeId !== 'string' ||
          typeof generation !== 'number' || !Number.isSafeInteger(generation) ||
          (natType !== 'cone' && natType !== 'symmetric' && natType !== 'public' && natType !== 'unknown') ||
          typeof reflexiveIp !== 'string' || isIP(reflexiveIp) === 0 ||
          typeof reflexivePort !== 'number' || !Number.isSafeInteger(reflexivePort) || reflexivePort < 1 || reflexivePort > 65535 ||
          (serverPortRole !== 'primary' && serverPortRole !== 'alt') ||
          (portDelta !== undefined && (
            natType !== 'symmetric' ||
            typeof portDelta !== 'number' ||
            !Number.isSafeInteger(portDelta) ||
            portDelta === 0 ||
            Math.abs(portDelta) > 65534
          ))) {
        throw new ApiError(400, 'INVALID_RELAY_STUN', 'invalid relay STUN observation');
      }
      const live = authority.currentResidence(networkId, nodeId);
      if (live?.relayId !== params.relayId || live?.generation !== generation) {
        throw new ApiError(409, 'STALE_RELAY_STUN', 'relay residence changed');
      }
      onNat?.({
        networkId,
        nodeId,
        generation,
        natType,
        reflexiveIp,
        reflexivePort,
        serverPortRole,
        ...(portDelta === undefined ? {} : { portDelta }),
      });
      sendOk(ctx.res, null);
    }),
    route('lease', async (ctx, params) => {
      const body = await readJsonObjectBody(ctx.req, 4096);
      if (typeof body['leaseId'] !== 'string' || typeof body['networkId'] !== 'string' ||
          typeof body['bytes'] !== 'number' || !authority.metersNetwork(body['networkId'])) {
        throw new ApiError(400, 'INVALID_RELAY_LEASE', 'invalid relay lease request');
      }
      try {
        sendOk(ctx.res, await ctx.store.reserveRelayLease({
          leaseId: body['leaseId'], relayId: params.relayId ?? '', networkId: body['networkId'], bytes: body['bytes'],
        }));
      } catch (error) {
        if (error instanceof StoreError && ['network-not-found', 'user-not-found'].includes(error.code)) {
          sendOk(ctx.res, null);
          return;
        }
        if (error instanceof StoreError && error.code === 'relay-ledger-conflict') {
          throw new ApiError(409, 'RELAY_LEDGER_CONFLICT', 'relay lease does not match');
        }
        throw error;
      }
    }),
    route('usage', async (ctx, params) => {
      const body = await readJsonObjectBody(ctx.req, 4096);
      const outboundBytes = body['outboundBytes'];
      const inboundBytes = body['inboundBytes'];
      if (typeof body['bootId'] !== 'string' || typeof body['leaseId'] !== 'string' ||
          typeof body['sequence'] !== 'number' || typeof body['dataBytes'] !== 'number' ||
          typeof body['controlBytes'] !== 'number' || typeof body['final'] !== 'boolean' ||
          ((outboundBytes !== undefined || inboundBytes !== undefined) &&
            (typeof outboundBytes !== 'number' || typeof inboundBytes !== 'number'))) {
        throw new ApiError(400, 'INVALID_RELAY_BATCH', 'invalid relay usage batch');
      }
      const batch: RelayUsageBatch = {
        relayId: params.relayId ?? '', bootId: body['bootId'], leaseId: body['leaseId'],
        sequence: body['sequence'], dataBytes: body['dataBytes'], controlBytes: body['controlBytes'], final: body['final'],
        ...(typeof outboundBytes === 'number' && typeof inboundBytes === 'number'
          ? { outboundBytes, inboundBytes } : {}),
      };
      try { sendOk(ctx.res, await ctx.store.settleRelayBatch(batch)); }
      catch (error) {
        if (error instanceof StoreError && error.code === 'relay-ledger-conflict') {
          throw new ApiError(409, 'RELAY_LEDGER_CONFLICT', 'relay batch does not match');
        }
        throw error;
      }
    }),
  ];
}
