import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import test from 'node:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { buildRfc5389BindingResponse, UdpStunService } from '../dist/peer-hub/udp-stun.js';

function makeStunBindingRequest(txId) {
  const buf = Buffer.alloc(20);
  buf.writeUInt16BE(0x0001, 0);
  buf.writeUInt16BE(0x0000, 2);
  buf.writeUInt32BE(0x2112a442, 4);
  txId.copy(buf, 8);
  return buf;
}

function decodeXorMappedAddress(resp, txId) {
  assert.equal(resp.readUInt16BE(0), 0x0101);
  assert.equal(resp.readUInt32BE(4), 0x2112a442);
  assert.deepEqual(resp.subarray(8, 20), txId);
  assert.equal(resp.readUInt16BE(20), 0x0020);
  const attrLen = resp.readUInt16BE(22);
  const family = resp.readUInt8(25);
  const port = resp.readUInt16BE(26) ^ 0x2112;
  if (family === 0x01) {
    assert.equal(attrLen, 8);
    const cookie = Buffer.from([0x21, 0x12, 0xa4, 0x42]);
    const ip = Array.from({ length: 4 }, (_, i) => resp[28 + i] ^ cookie[i]).join('.');
    return { family: 4, port, ip };
  }
  assert.equal(family, 0x02);
  assert.equal(attrLen, 20);
  const mask = Buffer.concat([Buffer.from([0x21, 0x12, 0xa4, 0x42]), txId]);
  const bytes = Buffer.from(Array.from({ length: 16 }, (_, i) => resp[28 + i] ^ mask[i]));
  const hexGroups = Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2).toString(16));
  return { family: 6, port, ip: hexGroups.join(':') };
}

test('buildRfc5389BindingResponse encodes IPv4, IPv6, ::ffff: IPv4-mapped and drops malformed packets', () => {
  const txId = crypto.randomBytes(12);
  const req = makeStunBindingRequest(txId);

  const v4 = buildRfc5389BindingResponse(req, { address: '203.0.113.42', port: 54321 });
  assert.ok(v4);
  assert.deepEqual(decodeXorMappedAddress(v4, txId), { family: 4, port: 54321, ip: '203.0.113.42' });

  const mapped = buildRfc5389BindingResponse(req, { address: '::ffff:198.51.100.7', port: 12345 });
  assert.ok(mapped);
  assert.deepEqual(decodeXorMappedAddress(mapped, txId), { family: 4, port: 12345, ip: '198.51.100.7' });

  const v6 = buildRfc5389BindingResponse(req, { address: '2001:db8::1', port: 44444 });
  assert.ok(v6);
  const dec6 = decodeXorMappedAddress(v6, txId);
  assert.equal(dec6.family, 6);
  assert.equal(dec6.port, 44444);
  assert.equal(dec6.ip, '2001:db8:0:0:0:0:0:1');

  assert.equal(buildRfc5389BindingResponse(Buffer.from('{"type":"stun-probe"}'), { address: '127.0.0.1', port: 9999 }), null);
  assert.equal(buildRfc5389BindingResponse(req.subarray(0, 19), { address: '127.0.0.1', port: 9999 }), null);
  const badCookie = Buffer.from(req);
  badCookie.writeUInt32BE(0x11111111, 4);
  assert.equal(buildRfc5389BindingResponse(badCookie, { address: '127.0.0.1', port: 9999 }), null);
});

test('UdpStunService multiplexes RFC 5389 STUN and 0x7b JSON stun-probe on the same UDP socket', async () => {
  const observed = [];
  const svc = new UdpStunService({
    primaryPort: 0,
    altPort: null,
    host: '127.0.0.1',
    onNatDetected: (rec) => observed.push(rec),
  });
  const { primaryPort } = await svc.bind();
  const sock = dgram.createSocket('udp4');

  try {
    await new Promise((r) => sock.bind(0, '127.0.0.1', r));
    const localPort = sock.address().port;

    const txId = crypto.randomBytes(12);
    const stunReq = makeStunBindingRequest(txId);
    const stunReply = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('stun timeout')), 2000);
      sock.once('message', (msg) => { clearTimeout(t); resolve(msg); });
      sock.send(stunReq, primaryPort, '127.0.0.1');
    });
    assert.deepEqual(decodeXorMappedAddress(stunReply, txId), { family: 4, port: localPort, ip: '127.0.0.1' });
    assert.equal(observed.length, 0);

    // Now send 0x7b JSON stun-probe on the same port.
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubHex = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
    const nodeId = crypto.createHash('sha256').update(Buffer.from(pubHex, 'hex')).digest('hex').slice(0, 8);
    const networkId = '0123456789abcdef';
    const nonce = crypto.randomBytes(8).toString('hex');
    const timestamp = Date.now();
    const msg = Buffer.from(`zr-stun-probe-v1|${networkId}|${nodeId}|${nonce}|${timestamp}`, 'utf8');
    const signatureHex = sign(null, msg, privateKey).toString('hex');
    const jsonPacket = Buffer.from(JSON.stringify({
      type: 'stun-probe',
      networkId,
      nodeId,
      publicKeyHex: pubHex,
      nonce,
      timestamp,
      signatureHex,
    }));

    const jsonReply = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('json probe timeout')), 2000);
      sock.once('message', (m) => { clearTimeout(t); resolve(JSON.parse(m.toString('utf8'))); });
      sock.send(jsonPacket, primaryPort, '127.0.0.1');
    });
    assert.equal(jsonReply.type, 'stun-reply');
    assert.equal(jsonReply.reflexivePort, localPort);
    assert.equal(observed.length, 1);
    assert.equal(observed[0].nodeId, nodeId);
  } finally {
    sock.close();
    await svc.close();
  }
});
