import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  HOSTED_OPEN_META_MAX_BYTES,
  HostedFrameType,
  decodeHostedFrame,
  encodeHostedFrame,
  encodeOpenPayload,
  isHostedRelayId,
  parseOpenPayload,
} from '../dist/pwa-tunnel/protocol.js';

describe('gateway shared HostedOpenMeta protocol contract', () => {
  const baseMeta = {
    v: 1,
    routeId: '0123456789abcdef0123456789abcdef',
    generation: 2,
    connId: 'conn-abcdef01',
    sni: 'd-0123456789abcdef.pwa.example.com',
    clientIp: '198.51.100.24',
    transport: 'tls',
  };

  test('preserves valid ingressRelayId and homeRelayId through encodeOpenPayload/parseOpenPayload', () => {
    const meta = {
      ...baseMeta,
      ingressRelayId: 'edge-sg-1',
      homeRelayId: 'home-us-east-2',
    };
    const initial = Buffer.from('hello-initial-bytes', 'utf8');
    const encoded = encodeOpenPayload(meta, initial);
    const frame = encodeHostedFrame(HostedFrameType.OPEN, 42, 1, encoded);
    const decodedFrame = decodeHostedFrame(frame);
    assert.ok(decodedFrame !== null);

    const parsed = parseOpenPayload(decodedFrame.payload);
    assert.ok(parsed !== null);
    assert.deepEqual(parsed.meta, meta);
    assert.equal(parsed.initialBytes.toString('utf8'), 'hello-initial-bytes');
  });

  test('omits ingressRelayId and homeRelayId when absent', () => {
    const parsed = parseOpenPayload(encodeOpenPayload(baseMeta));
    assert.ok(parsed !== null);
    assert.equal('ingressRelayId' in parsed.meta, false);
    assert.equal('homeRelayId' in parsed.meta, false);
    assert.deepEqual(parsed.meta, baseMeta);
  });

  test('rejects invalid ingressRelayId and homeRelayId values', () => {
    assert.equal(isHostedRelayId('relay-1'), true);
    assert.equal(isHostedRelayId('a'), true);
    assert.equal(isHostedRelayId(''), false);
    assert.equal(isHostedRelayId('Relay-Upper'), false);
    assert.equal(isHostedRelayId('-leading-dash'), false);
    assert.equal(isHostedRelayId('a'.repeat(49)), false);
    assert.equal(isHostedRelayId(123), false);

    for (const bad of ['', 'BAD_ID', '-bad', 'bad/path', 'a'.repeat(49)]) {
      const badIngress = encodeOpenPayload({ ...baseMeta, ingressRelayId: bad });
      assert.equal(parseOpenPayload(badIngress), null);

      const badHome = encodeOpenPayload({ ...baseMeta, homeRelayId: bad });
      assert.equal(parseOpenPayload(badHome), null);
    }
  });

  test('accepts legacy unprefixed JSON and enforces jsonLen <= 4096 boundary', () => {
    const legacy = Buffer.from(
      JSON.stringify({ ...baseMeta, ingressRelayId: 'edge-1', homeRelayId: 'home-1' }),
      'utf8',
    );
    const parsedLegacy = parseOpenPayload(legacy);
    assert.ok(parsedLegacy !== null);
    assert.equal(parsedLegacy.meta.ingressRelayId, 'edge-1');
    assert.equal(parsedLegacy.meta.homeRelayId, 'home-1');
    assert.equal(parsedLegacy.initialBytes.length, 0);

    const hugeJson = Buffer.from(
      JSON.stringify({ ...baseMeta, pad: 'x'.repeat(HOSTED_OPEN_META_MAX_BYTES) }),
      'utf8',
    );
    assert.ok(hugeJson.length > HOSTED_OPEN_META_MAX_BYTES);
    assert.equal(parseOpenPayload(hugeJson), null);

    const hugePrefixed = Buffer.alloc(2 + hugeJson.length);
    hugePrefixed.writeUInt16BE(hugeJson.length, 0);
    hugeJson.copy(hugePrefixed, 2);
    assert.equal(parseOpenPayload(hugePrefixed), null);
  });
});
