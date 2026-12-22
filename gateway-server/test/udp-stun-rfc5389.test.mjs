import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import {
  buildRfc5389BindingResponse,
  normalizePeerAddress,
  UdpStunService,
} from '../dist/peer-hub/udp-stun.js';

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

test('normalizePeerAddress strips ::ffff: from IPv4-mapped IPv6 addresses only', () => {
  assert.equal(normalizePeerAddress('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizePeerAddress('::FFFF:198.51.100.7'), '198.51.100.7');
  assert.equal(normalizePeerAddress('127.0.0.1'), '127.0.0.1');
  assert.equal(normalizePeerAddress('2001:db8::1'), '2001:db8::1');
  assert.equal(normalizePeerAddress('::1'), '::1');
});

test('UdpStunService binds dual-stack by default, answers IPv4 and IPv6 RFC 5389 requests, and normalizes ::ffff: NAT probes', async (t) => {
  const observed = [];
  let lanEndpoints = [];
  const svc = new UdpStunService({
    primaryPort: 0,
    altPort: 0,
    lanEndpointsLookup: () => lanEndpoints,
    onNatDetected: (rec) => observed.push(rec),
  });
  const { primaryPort, altPort } = await svc.bind();
  t.after(async () => {
    try { await svc.close(); } catch {}
  });
  assert.ok(primaryPort > 0);
  assert.ok(altPort !== null && altPort > 0);

  const v4Sock = dgram.createSocket('udp4');
  t.after(() => {
    try { v4Sock.close(); } catch {}
  });
  let v6Sock = null;
  try {
    await new Promise((r) => v4Sock.bind(0, '127.0.0.1', r));
    const v4Port = v4Sock.address().port;
    lanEndpoints = [`127.0.0.1:${v4Port}`];

    // 1. IPv4 RFC 5389 Binding Request against dual-stack socket
    const tx4 = crypto.randomBytes(12);
    const reply4 = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ipv4 stun timeout')), 2000);
      v4Sock.once('message', (msg) => { clearTimeout(timer); resolve(msg); });
      v4Sock.send(makeStunBindingRequest(tx4), primaryPort, '127.0.0.1');
    });
    assert.deepEqual(decodeXorMappedAddress(reply4, tx4), { family: 4, port: v4Port, ip: '127.0.0.1' });

    // 2. IPv4 JSON stun-probe on primary + alt preserves normalized IPv4 and 'public' NAT classification
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubHex = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
    const nodeId = crypto.createHash('sha256').update(Buffer.from(pubHex, 'hex')).digest('hex').slice(0, 8);
    const networkId = '0123456789abcdef';
    const sendJsonProbe = async (destPort) => {
      const nonce = crypto.randomBytes(8).toString('hex');
      const timestamp = Date.now();
      const msg = Buffer.from(`zr-stun-probe-v1|${networkId}|${nodeId}|${nonce}|${timestamp}`, 'utf8');
      const signatureHex = sign(null, msg, privateKey).toString('hex');
      const pkt = Buffer.from(JSON.stringify({
        type: 'stun-probe',
        networkId,
        nodeId,
        publicKeyHex: pubHex,
        nonce,
        timestamp,
        signatureHex,
      }));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('json probe timeout')), 2000);
        v4Sock.once('message', (m) => { clearTimeout(timer); resolve(JSON.parse(m.toString('utf8'))); });
        v4Sock.send(pkt, destPort, '127.0.0.1');
      });
    };

    const primaryReply = await sendJsonProbe(primaryPort);
    assert.equal(primaryReply.reflexiveIp, '127.0.0.1');
    assert.equal(primaryReply.reflexivePort, v4Port);
    const altReply = await sendJsonProbe(altPort);
    assert.equal(altReply.reflexiveIp, '127.0.0.1');
    assert.equal(altReply.reflexivePort, v4Port);
    assert.equal(observed.at(-1)?.reflexiveIp, '127.0.0.1');
    assert.equal(observed.at(-1)?.natType, 'public');

    // 3. IPv6 RFC 5389 Binding Request against dual-stack socket (when IPv6 loopback is available)
    let ipv6LoopbackOk = false;
    try {
      const candidate = dgram.createSocket('udp6');
      v6Sock = candidate;
      t.after(() => {
        try { candidate.close(); } catch {}
      });
      await new Promise((resolve, reject) => {
        candidate.once('error', reject);
        candidate.bind(0, '::1', () => {
          candidate.removeListener('error', reject);
          resolve();
        });
      });
      ipv6LoopbackOk = true;
    } catch {
      if (v6Sock !== null) {
        try { v6Sock.close(); } catch {}
      }
      v6Sock = null;
    }
    if (ipv6LoopbackOk && v6Sock !== null) {
      const v6Port = v6Sock.address().port;
      const tx6 = crypto.randomBytes(12);
      const reply6 = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('ipv6 stun timeout')), 2000);
        v6Sock.once('message', (msg) => { clearTimeout(timer); resolve(msg); });
        v6Sock.send(makeStunBindingRequest(tx6), primaryPort, '::1');
      });
      assert.deepEqual(decodeXorMappedAddress(reply6, tx6), {
        family: 6,
        port: v6Port,
        ip: '0:0:0:0:0:0:0:1',
      });
    } else {
      t.diagnostic('IPv6 loopback unavailable in test host; skipping live ::1 probe');
    }
  } finally {
    try { v4Sock.close(); } catch {}
    if (v6Sock !== null) {
      try { v6Sock.close(); } catch {}
    }
  }
});

test('UdpStunService falls back to udp4 on 0.0.0.0 when IPv6 is unavailable and respects explicit IPv4 hosts', async () => {
  const attempts = [];
  const svc = new UdpStunService({
    primaryPort: 0,
    altPort: 0,
    onNatDetected: () => {},
    createSocket: (opts) => {
      const type = typeof opts === 'string' ? opts : opts.type;
      attempts.push(opts);
      if (type === 'udp6') {
        const fake = new EventEmitter();
        fake.bind = () => {
          queueMicrotask(() => {
            const err = new Error('Address family not supported');
            err.code = 'EAFNOSUPPORT';
            fake.emit('error', err);
          });
        };
        fake.close = () => {};
        return fake;
      }
      return dgram.createSocket(opts);
    },
  });
  try {
    const ports = await svc.bind();
    assert.ok(ports.primaryPort > 0);
    assert.ok(ports.altPort !== null && ports.altPort > 0);
    assert.deepEqual(attempts, [
      { type: 'udp6', ipv6Only: false },
      { type: 'udp4' },
      { type: 'udp4' },
    ]);
  } finally {
    await svc.close();
  }

  // Non-IPv6 error (EADDRINUSE) must NOT silently fall back
  const failSvc = new UdpStunService({
    primaryPort: 0,
    altPort: null,
    onNatDetected: () => {},
    createSocket: () => {
      const fake = new EventEmitter();
      fake.bind = () => {
        queueMicrotask(() => {
          const err = new Error('Address in use');
          err.code = 'EADDRINUSE';
          fake.emit('error', err);
        });
      };
      fake.close = () => {};
      return fake;
    },
  });
  await assert.rejects(() => failSvc.bind(), { code: 'EADDRINUSE' });

  // Explicit IPv4 host binds udp4 directly without trying udp6
  const explicitAttempts = [];
  const v4Svc = new UdpStunService({
    primaryPort: 0,
    altPort: null,
    host: '127.0.0.1',
    onNatDetected: () => {},
    createSocket: (opts) => {
      explicitAttempts.push(opts);
      return dgram.createSocket(opts);
    },
  });
  try {
    const ports = await v4Svc.bind();
    assert.ok(ports.primaryPort > 0);
    assert.deepEqual(explicitAttempts, [{ type: 'udp4' }]);
  } finally {
    await v4Svc.close();
  }
});
