import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import * as plugin from '../lib/hosted-pwa/protocol.js'
import * as versions from '../lib/peer/version-sync.js'

// Use the checked-out gateway source so the root suite also works without a gateway build.
async function gatewayModule(file) {
  const source = readFileSync(new URL('../gateway-server/src/' + file, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  })
  return import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'))
}

test('hosted PWA peers agree on framing and exchange an OPEN with initial data', async () => {
  const gateway = await gatewayModule('pwa-tunnel/protocol.ts')
  assert.deepEqual(gateway.HostedFrameType, plugin.HostedFrameType)
  for (const key of [
    'HOSTED_MAGIC', 'HOSTED_VERSION', 'HOSTED_HEADER_BYTES', 'HOSTED_MAX_PAYLOAD_BYTES',
    'HOSTED_DEFAULT_WINDOW_BYTES', 'HOSTED_MAX_WINDOW_BYTES', 'HOSTED_CREDIT_THRESHOLD_RATIO',
    'HOSTED_MAX_CONNS_PER_DEVICE',
  ]) assert.equal(gateway[key], plugin[key], key)

  const meta = {
    v: 1, routeId: '0123456789abcdef0123456789abcdef', generation: 3,
    connId: 'conn-12345678', sni: 'd-0123456789abcdef.pwa.example.com',
    clientIp: '203.0.113.10', transport: 'plain-http',
  }
  const initialBytes = Buffer.from('GET / HTTP/1.1\r\nHost: example.com\r\n\r\n')
  const payload = plugin.encodeOpenPayload(meta, initialBytes)
  assert.deepEqual(gateway.encodeOpenPayload(meta, initialBytes), payload)
  for (const [sender, receiver] of [[gateway, plugin], [plugin, gateway]]) {
    const type = sender.HostedFrameType.OPEN
    const frame = sender.encodeHostedFrame(type, 0x12345678, 7, payload)
    const decoded = receiver.decodeHostedFrame(frame)
    assert.equal(decoded.type, type)
    assert.equal(decoded.connHash, 0x12345678)
    assert.equal(decoded.streamSeq, 7)
    assert.deepEqual(receiver.parseOpenPayload(decoded.payload), { meta, initialBytes })
  }

  // The plugin also reads legacy unprefixed metadata and optional relay identifiers.
  const extended = { ...meta, ingressRelayId: 'edge-us-west-1', homeRelayId: 'home-eu-central-2' }
  const legacy = Buffer.from(JSON.stringify(extended))
  assert.deepEqual(plugin.parseOpenPayload(legacy), { meta: extended, initialBytes: Buffer.alloc(0) })
  const padded = plugin.encodeOpenPayload({ ...extended, extra: 'x'.repeat(4096) })
  assert.ok(plugin.parseOpenPayload(padded))
  assert.equal(gateway.parseOpenPayload(padded), null)
})

test('plugin and gateway agree on version parsing, ordering and update selection', async () => {
  const gateway = await gatewayModule('update/version.ts')
  const inputs = [
    '0.1.0', '0.2.0', 'v1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-1',
    '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0', '2.5.1+build.9', '2.5.1', 'not-a-version',
  ]
  for (const a of inputs) {
    assert.deepEqual(versions.parseSemver(a), gateway.parseSemver(a), a)
    for (const b of inputs) {
      assert.equal(versions.compareSemver(a, b), gateway.compareSemver(a, b), a + ' vs ' + b)
      assert.equal(versions.maxSemver(a, b), gateway.maxSemver(a, b), a + ' vs ' + b)
    }
  }
})
