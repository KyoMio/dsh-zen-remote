/* dsh-zen-remote · the plugin bridge's adapter framework (PB-11)
 *
 * Three layers, one file:
 *  1. the CORE pure logic (lib/plugin-adapter-core.js): route validation,
 *     the three locators' classify verdicts, the two-way rewrites, the
 *     digest, the registry-ownership (yield) check.
 *  2. the CLIENT half (lib/plugin-route-intercept.js over a fake host +
 *     fake relay): remote/local/mixed/no-locator per locator, the rewritten
 *     coordinates as the relay client received them, the client hooks, the
 *     8 MB response cap, local-true prefixes, the yield to a plugin's own
 *     declaration.
 *  3. the SERVER half (lib/relay-server.js's v1/plugin over a bare http
 *     server): the one re-location, EVERY id share-checked, the server
 *     hook's stripped body as the loopback received it, consent, stale
 *     coordinates.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { Readable, Transform } = require('node:stream')
const {
  startFakeHost: createFakeHost,
  createMemoryRelayClient,
} = require('./helpers/plugin-bridge-harness.cjs')

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-adapter-'))
process.on('exit', () => { try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {} })

const importLib = async (name) => import(pathToFileURL(path.join(__dirname, '..', 'lib', name)).href)

const SERVER_ID = 'abcd1234'
const virtual = (id) => `zr~${SERVER_ID}~${id}`

test('PB-11 core: the locator verdicts — remote, local, mixed, none', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const queryRoute = core.normalizeAdapter(
    { plugin: 'some-panel', versions: ['1.2.3'], routes: [{ path: '/some-panel/data', match: 'exact', locator: { in: 'query', name: 'sid' } }] },
    '1.2.3',
  )
  const route = queryRoute.routes[0]
  const q = (s) => new URLSearchParams(s)

  assert.equal(core.classifyAdapterRequest(route, '/some-panel/data', q('sid=' + encodeURIComponent(virtual('a'))), undefined).kind, 'remote')
  assert.equal(core.classifyAdapterRequest(route, '/some-panel/data', q('other=1'), undefined).kind, 'local')
  assert.equal(core.classifyAdapterRequest(route, '/some-panel/data', q('sid=session-local'), undefined).kind, 'local')
  assert.throws(() => core.classifyAdapterRequest(route, '/some-panel/data', q(`sid=${virtual('a')}&sid=${virtual('b')}`), undefined), core.AdapterMultiValueQueryError)
  assert.throws(() => core.classifyAdapterRequest(route, '/some-panel/data', q('sid=a&sid=b'), undefined), core.AdapterMultiValueQueryError)
  const mixedBodyRoute = core.normalizeAdapter(
    { plugin: 'some-panel', versions: ['1.2.3'], routes: [{ path: '/some-panel/mix', match: 'exact', locator: { in: 'json-body', fields: ['sessionId', 'sourceId'] } }] },
    '1.2.3',
  ).routes[0]
  assert.equal(core.classifyAdapterRequest(mixedBodyRoute, '/some-panel/mix', new URLSearchParams(), { sessionId: virtual('a'), sourceId: 'plain' }).kind, 'mixed')

  const prefixRoute = core.normalizeAdapter(
    { plugin: 'some-panel', versions: ['1.2.3'], routes: [{ path: '/some-panel/api', match: 'prefix', locator: { in: 'path-segment', index: 1 } }] },
    '1.2.3',
  ).routes[0]
  assert.equal(core.classifyAdapterRequest(prefixRoute, '/some-panel/api/open/' + virtual('a'), new URLSearchParams(), undefined).kind, 'remote')
  assert.equal(core.classifyAdapterRequest(prefixRoute, '/some-panel/api/open/plain-id', new URLSearchParams(), undefined).kind, 'local')
  // only the SECOND segment locates: a virtual id sitting there with a
  // plain second segment still classifies by what was FOUND
  assert.equal(core.classifyAdapterRequest(prefixRoute, '/some-panel/api/' + virtual('a') + '/plain', new URLSearchParams(), undefined).kind, 'local', 'a virtual id OUTSIDE the located segment is just a path')
  assert.equal(core.classifyAdapterRequest(prefixRoute, '/some-panel/api/open', new URLSearchParams(), undefined).kind, 'local', 'a missing segment locates nothing')

  const bodyRoute = core.normalizeAdapter(
    { plugin: 'some-panel', versions: ['1.2.3'], routes: [{ path: '/some-panel/write', match: 'exact', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId', 'sourceId'] } }] },
    '1.2.3',
  ).routes[0]
  assert.equal(core.classifyAdapterRequest(bodyRoute, '/some-panel/write', new URLSearchParams(), { sessionId: virtual('a'), sourceId: virtual('b') }).kind, 'remote')
  assert.equal(core.classifyAdapterRequest(bodyRoute, '/some-panel/write', new URLSearchParams(), { other: 1 }).kind, 'local', 'present-but-irrelevant fields locate nothing')
  assert.equal(core.classifyAdapterRequest(bodyRoute, '/some-panel/write', new URLSearchParams(), { sessionId: virtual('a'), sourceId: 'plain' }).kind, 'mixed')
  assert.equal(core.classifyAdapterRequest(bodyRoute, '/some-panel/write', new URLSearchParams(), { sessionId: 42 }).kind, 'local')
})

test('PB-11 core: the rewrite — query re-serialized, path segment re-encoded, JSON body re-serialized', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const realIdOf = (v) => core.fromVirtual(v).id
  const fromVirtual = core.fromVirtual

  const queryRoute = core.normalizeAdapter(
    { plugin: 'p', versions: ['1'], routes: [{ path: '/p/d', match: 'exact', locator: { in: 'query', name: 'sid' } }] }, '1',
  ).routes[0]
  const search = new URLSearchParams(`sid=${encodeURIComponent(virtual('session-a'))}&keep=1`)
  const verdict = core.classifyAdapterRequest(queryRoute, '/p/d', search, undefined)
  const rewrite = core.rewriteAdapterRequest(queryRoute, '/p/d', search, undefined, verdict.hits, realIdOf)
  assert.equal(rewrite.query.get('sid'), 'session-a', 'the query carries the REAL id')
  assert.equal(rewrite.query.get('keep'), '1')
  assert.equal(rewrite.bodyText, undefined)

  const prefixRoute = core.normalizeAdapter(
    { plugin: 'p', versions: ['1'], routes: [{ path: '/p/api', match: 'prefix', locator: { in: 'path-segment', index: 1 } }] }, '1',
  ).routes[0]
  const pathname = `/p/api/open/${encodeURIComponent(virtual('sess/x'))}`
  const pVerdict = core.classifyAdapterRequest(prefixRoute, pathname, new URLSearchParams(), undefined)
  const pRewrite = core.rewriteAdapterRequest(prefixRoute, pathname, new URLSearchParams(), undefined, pVerdict.hits, realIdOf)
  assert.equal(pRewrite.pathname, '/p/api/open/sess%2Fx', 'the segment is re-encoded once')
  assert.equal(pRewrite.pathname.split('/')[4], 'sess%2Fx', 'and decodes back to the real id')

  const bodyRoute = core.normalizeAdapter(
    { plugin: 'p', versions: ['1'], routes: [{ path: '/p/w', match: 'exact', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId', 'sourceId'] } }] }, '1',
  ).routes[0]
  const body = { sessionId: virtual('session-a'), sourceId: virtual('session-b'), keep: { x: 1 } }
  const bVerdict = core.classifyAdapterRequest(bodyRoute, '/p/w', new URLSearchParams(), body)
  const bRewrite = core.rewriteAdapterRequest(bodyRoute, '/p/w', new URLSearchParams(), body, bVerdict.hits, realIdOf)
  const rewritten = JSON.parse(bRewrite.bodyText)
  assert.equal(rewritten.sessionId, 'session-a')
  assert.equal(rewritten.sourceId, 'session-b', 'BOTH body fields rewritten (one copy, no lost field)')
  assert.deepEqual(rewritten.keep, { x: 1 }, 'untouched fields ride along')

  const coreMod = core
  const one = coreMod.normalizeAdapter({ plugin: 'p', versions: ['1'], routes: [{ path: '/p/d', match: 'exact', locator: { in: 'query', name: 'sid' } }] }, '1')
  const two = coreMod.normalizeAdapter({ plugin: 'p', versions: ['1'], routes: [{ path: '/p/d', match: 'exact', locator: { in: 'query', name: 'sid' } }] }, '1')
  const three = coreMod.normalizeAdapter({ plugin: 'p', versions: ['1'], routes: [{ path: '/p/d', match: 'exact', locator: { in: 'query', name: 'other' } }] }, '1')
  assert.equal(one.digest, two.digest)
  assert.notEqual(one.digest, three.digest)
  assert.equal(one.declaration.digest, one.digest)
  assert.equal(one.declaration.routes[0].scope, 'server', 'an adapter is whole-machine data by definition')

  void fromVirtual
})

test('PB-11 core: validation — versions gate, typo guard, local routes stay out of the declaration', async () => {
  const core = await importLib('plugin-adapter-core.js')
  assert.throws(() => core.normalizeAdapter({ plugin: 'p', versions: ['2.0.0'], routes: [{ path: '/p/d', match: 'exact', locator: { in: 'query', name: 'sid' } }] }, '1.0.0'), /versions/)
  assert.throws(() => core.normalizeAdapter({ plugin: 'p', versions: ['1'], routes: [{ path: '/api/x', match: 'exact', locator: { in: 'query', name: 'sid' } }] }, '1'), /host-owned/)
  assert.throws(() => core.normalizeAdapter({ plugin: 'p', versions: ['1'], locater: {}, routes: [{ path: '/p/d', match: 'exact', locator: { in: 'query', name: 'sid' } }] }, '1'), /unknown field/)
  assert.throws(() => core.normalizeAdapter({ plugin: 'p', versions: ['1'], routes: [{ path: '/p/d', match: 'exact', locator: { in: 'path-segment', index: 0 } }] }, '1'), /prefix/)

  assert.throws(() => core.normalizeAdapter({ plugin: 'p', versions: ['1'], defaultConsent: 'yes', routes: [{ path: '/p/d', match: 'exact', locator: { in: 'query', name: 'sid' } }] }, '1'), /defaultConsent/)
  const consentDefaulted = core.normalizeAdapter({ plugin: 'p', versions: ['1'], routes: [{ path: '/p/d', match: 'exact', locator: { in: 'query', name: 'sid' } }] }, '1')
  const consentTrue = core.normalizeAdapter({ plugin: 'p', versions: ['1'], defaultConsent: true, routes: [{ path: '/p/d', match: 'exact', locator: { in: 'query', name: 'sid' } }] }, '1')
  assert.equal(consentDefaulted.defaultConsent, false)
  assert.equal(consentTrue.defaultConsent, true)
  assert.equal(consentTrue.digest, consentDefaulted.digest, 'defaultConsent must not change the route-table digest')

  const mixed = core.normalizeAdapter(
    {
      plugin: 'p', versions: ['1'],
      routes: [
        { path: '/p/assets', match: 'prefix', locator: { in: 'query', name: 'sid' }, local: true },
        { path: '/p/data', match: 'exact', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId'] } },
      ],
    }, '1',
  )
  assert.equal(mixed.routes.length, 2, 'both routes live on the adapter')
  assert.equal(mixed.declaration.routes.length, 1, 'the local route never reaches the registry')
  assert.equal(mixed.declaration.routes[0].path, '/p/data')

  // surfaceExtractor validation and digest invariance
  const baseAdapter = { plugin: 'p', versions: ['1'], routes: [{ path: '/p/d', match: 'exact', locator: { in: 'query', name: 'sid' } }] }
  const withExtractor = core.normalizeAdapter(
    { ...baseAdapter, surfaceExtractor: { entryFile: 'lib/index.js', extract: () => ({ ok: true, digest: '0123456789abcdef' }) } },
    '1',
  )
  const withoutExtractor = core.normalizeAdapter(baseAdapter, '1')
  assert.equal(withExtractor.digest, withoutExtractor.digest, 'surfaceExtractor must not change the route-table digest')

  const invalidExtractors = [
    null,
    'lib/index.js',
    42,
    [],
    { entryFile: 'lib/index.js', extract: () => ({ ok: false, reason: 'x' }), extra: true },
    { entryFile: '', extract: () => ({ ok: false, reason: 'x' }) },
    { entryFile: 123, extract: () => ({ ok: false, reason: 'x' }) },
    { entryFile: '/lib/index.js', extract: () => ({ ok: false, reason: 'x' }) },
    { entryFile: '\\lib\\index.js', extract: () => ({ ok: false, reason: 'x' }) },
    { entryFile: 'C:/lib/index.js', extract: () => ({ ok: false, reason: 'x' }) },
    { entryFile: '../lib/index.js', extract: () => ({ ok: false, reason: 'x' }) },
    { entryFile: 'lib/../index.js', extract: () => ({ ok: false, reason: 'x' }) },
    { entryFile: 'lib/index.js\0', extract: () => ({ ok: false, reason: 'x' }) },
    { entryFile: 'lib/index.js' },
    { entryFile: 'lib/index.js', extract: 'not-a-fn' },
  ]
  for (const bad of invalidExtractors) {
    assert.throws(
      () => core.normalizeAdapter({ ...baseAdapter, surfaceExtractor: bad }, '1'),
      /surfaceExtractor/,
      `invalid surfaceExtractor rejected: ${JSON.stringify(bad)}`,
    )
  }
})

test('adapter core: viaGatewayRefusals and refusalTelemetry validate strictly and never alter route digests', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const base = {
    plugin: 'p',
    versions: ['1.0.0'],
    routes: [{ path: '/p/data', match: 'exact', locator: { in: 'query', name: 'sid' } }],
  }
  const plain = core.normalizeAdapter(base, '1.0.0')
  const decorated = core.normalizeAdapter({
    ...base,
    viaGatewayRefusals: [
      { path: '/p/open', methods: ['POST'] },
      { path: '/p/admin', match: 'prefix', methods: ['GET', 'POST'], status: 404 },
    ],
    refusalTelemetry: {
      'custom-unsupported': 'bridge_route_denied',
      'custom-offline': 'bridge_offline',
    },
  }, '1.0.0')
  assert.equal(decorated.digest, plain.digest, 'viaGatewayRefusals and refusalTelemetry must not change route-table digest')

  // Invalid viaGatewayRefusals shapes
  for (const [label, viaGatewayRefusals, pattern] of [
    ['not an array', {}, /viaGatewayRefusals/],
    ['rule not an object', ['bad'], /viaGatewayRefusals\[0\]/],
    ['unknown rule key', [{ path: '/p/x', extra: true }], /viaGatewayRefusals\[0\]\.extra/],
    ['relative path', [{ path: 'p/x' }], /viaGatewayRefusals\[0\]\.path/],
    ['host-owned /api path', [{ path: '/api/x' }], /host-owned/],
    ['host-owned /_dsh/ path', [{ path: '/_dsh/x' }], /host-owned/],
    ['invalid match', [{ path: '/p/x', match: 'glob' }], /viaGatewayRefusals\[0\]\.match/],
    ['empty methods', [{ path: '/p/x', methods: [] }], /viaGatewayRefusals\[0\]\.methods/],
    ['invalid method', [{ path: '/p/x', methods: ['CONNECT'] }], /viaGatewayRefusals\[0\]\.methods/],
    ['status out of range', [{ path: '/p/x', status: 200 }], /viaGatewayRefusals\[0\]\.status/],
    ['non-integer status', [{ path: '/p/x', status: 403.5 }], /viaGatewayRefusals\[0\]\.status/],
    ['rule is a Map', [new Map([['path', '/p/x']])], /viaGatewayRefusals\[0\]/],
    ['rule is a Date', [new Date()], /viaGatewayRefusals\[0\]/],
  ]) {
    assert.throws(
      () => core.normalizeAdapter({ ...base, viaGatewayRefusals }, '1.0.0'),
      pattern,
      `invalid viaGatewayRefusals (${label}) must throw`,
    )
  }

  // Invalid refusalTelemetry shapes
  for (const [label, refusalTelemetry, pattern] of [
    ['not an object', [], /refusalTelemetry/],
    ['empty reason key', { '': 'bridge_route_denied' }, /refusalTelemetry/],
    ['unknown telemetry code', { 'my-reason': 'unbounded_label' }, /refusalTelemetry\.my-reason/],
    ['non-string code', { 'my-reason': 42 }, /refusalTelemetry\.my-reason/],
    ['Map instance', new Map([['my-reason', 'bridge_route_denied']]), /refusalTelemetry/],
    ['Date instance', new Date(), /refusalTelemetry/],
  ]) {
    assert.throws(
      () => core.normalizeAdapter({ ...base, refusalTelemetry }, '1.0.0'),
      pattern,
      `invalid refusalTelemetry (${label}) must throw`,
    )
  }
})

test('adapter core: refusal collectors skip malformed entries while keeping valid rules', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const refusals = core.collectViaGatewayRefusals([
    {
      viaGatewayRefusals: [
        { path: '/p/open', methods: ['POST'], status: 404 },
        { path: '/p/bad-status', status: 200 },
        new Map([['path', '/p/map']]),
        { path: '/p/extra', status: 403, extra: true },
      ],
    },
    { viaGatewayRefusals: new Map([['path', '/p/not-an-array']]) },
    { viaGatewayRefusals: [{ path: '/p/admin', match: 'prefix', methods: ['GET', 'POST'] }] },
    { refusalTelemetry: { unrelated: 'bridge_route_denied' } },
  ])
  assert.deepEqual(refusals, [
    { path: '/p/open', methods: ['POST'], status: 404 },
    { path: '/p/admin', match: 'prefix', methods: ['GET', 'POST'] },
  ])

  const ownForbidden = Object.assign(Object.create(null), {
    'remote-open-unsupported': 'bridge_route_denied',
    constructor: 'bridge_offline',
    prototype: 'bridge_offline',
    ['__proto__']: 'bridge_offline',
  })
  const telemetry = core.collectRefusalTelemetry([
    { refusalTelemetry: ownForbidden },
    { refusalTelemetry: { 'bad-code': 'unbounded_label', '': 'bridge_offline' } },
    { refusalTelemetry: new Map([['mapped-reason', 'bridge_route_denied']]) },
    { refusalTelemetry: new Date() },
    { refusalTelemetry: { 'remote-clues-unsupported': 'bridge_route_denied' } },
  ])
  assert.equal(Object.getPrototypeOf(telemetry), null, 'collector returns a null-prototype map')
  assert.deepEqual(
    Object.keys(telemetry).sort(),
    ['remote-clues-unsupported', 'remote-open-unsupported'],
  )
  assert.equal(telemetry['remote-open-unsupported'], 'bridge_route_denied')
  assert.equal(telemetry['remote-clues-unsupported'], 'bridge_route_denied')
  for (const key of ['constructor', 'prototype', '__proto__', 'bad-code', '']) {
    assert.equal(Object.hasOwn(telemetry, key), false, `invalid/reserved key ${JSON.stringify(key)} was skipped`)
  }
})

test('PB-27 core: requiresSurface supports string and readonly string[], validates strictly, fails closed on non-whitelisted surface, and keeps digests byte-identical', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const gen1 = '0123456789abcdef'
  const gen2 = 'fedcba9876543210'
  const gen3 = 'aaaaaaaaaaaaaaaa'
  const baseRoute = { path: '/p/base', match: 'exact', locator: { in: 'query', name: 'sid' } }
  const extraRoute = { path: '/p/extra', match: 'exact', methods: ['POST'], locator: { in: 'query', name: 'sid' } }

  // String gate: match keeps, miss drops; digest matches the route table with/without the route.
  const withStringGate = {
    plugin: 'p',
    versions: ['1.0.0'],
    surfaces: { [gen1]: 'gen 1', [gen2]: 'gen 2' },
    routes: [baseRoute, { ...extraRoute, requiresSurface: gen2 }],
  }
  const normalizedGen1 = core.normalizeAdapter(withStringGate, '1.0.0', { surfaceDigest: gen1 })
  const normalizedGen2 = core.normalizeAdapter(withStringGate, '1.0.0', { surfaceDigest: gen2 })
  assert.deepEqual(normalizedGen1.routes.map((r) => r.path), ['/p/base'])
  assert.deepEqual(normalizedGen2.routes.map((r) => r.path), ['/p/base', '/p/extra'])
  assert.equal(normalizedGen2.routes.find((r) => r.path === '/p/extra').requiresSurface, gen2)

  // Digest byte-identity: requiresSurface never enters adapterDigestOf.
  const withoutGateBaseOnly = core.normalizeAdapter({ plugin: 'p', versions: ['1.0.0'], routes: [baseRoute] }, '1.0.0')
  const withoutGateBoth = core.normalizeAdapter({ plugin: 'p', versions: ['1.0.0'], routes: [baseRoute, extraRoute] }, '1.0.0')
  assert.equal(normalizedGen1.digest, withoutGateBaseOnly.digest, 'dropped gated route leaves pre-gate digest byte-identical')
  assert.equal(normalizedGen2.digest, withoutGateBoth.digest, 'matched gated route digest excludes requiresSurface')

  // Array gate: match on any entry keeps, miss drops.
  const withArrayGate = {
    plugin: 'p',
    versions: ['1.0.0'],
    surfaces: { [gen1]: 'gen 1', [gen2]: 'gen 2', [gen3]: 'gen 3' },
    routes: [baseRoute, { ...extraRoute, requiresSurface: [gen2, gen3] }],
  }
  const arrayMiss = core.normalizeAdapter(withArrayGate, '1.0.0', { surfaceDigest: gen1 })
  const arrayHit = core.normalizeAdapter(withArrayGate, '1.0.0', { surfaceDigest: gen3 })
  assert.deepEqual(arrayMiss.routes.map((r) => r.path), ['/p/base'])
  assert.deepEqual(arrayHit.routes.map((r) => r.path), ['/p/base', '/p/extra'])
  assert.deepEqual(arrayHit.routes.find((r) => r.path === '/p/extra').requiresSurface, [gen2, gen3])
  assert.equal(arrayMiss.digest, withoutGateBaseOnly.digest)
  assert.equal(arrayHit.digest, withoutGateBoth.digest)

  // Validation before drop check: bad string, non-string, empty array, bad item hex, duplicate entries.
  const invalidGates = [
    '',
    'not-hex',
    '0123456789abcde',
    '0123456789abcdef0',
    '0123456789ABCDEF',
    123,
    null,
    {},
    [],
    [gen1, 'bad'],
    [gen1, 42],
    [gen1, gen1],
  ]
  for (const bad of invalidGates) {
    assert.throws(
      () => core.normalizeAdapter({ plugin: 'p', versions: ['1.0.0'], routes: [baseRoute, { ...extraRoute, requiresSurface: bad }] }, '1.0.0', { surfaceDigest: gen2 }),
      /routes\[1\]\.requiresSurface/,
      `invalid requiresSurface rejected: ${JSON.stringify(bad)}`,
    )
  }

  // Fail-closed whitelist closure: listed version + hasGatedRoutes + surfaces present + non-whitelisted digest MUST throw.
  assert.throws(
    () => core.normalizeAdapter(withStringGate, '1.0.0', { surfaceDigest: 'deadbeefdeadbeef' }),
    /surfaces/,
    'listed version with drifted surface digest fails closed instead of silently dropping gated routes',
  )
  // Without a surfaces table, a valid gated adapter still normalizes by surfaceDigest.
  const noSurfacesTable = { plugin: 'p', versions: ['1.0.0'], routes: [baseRoute, { ...extraRoute, requiresSurface: gen2 }] }
  assert.deepEqual(core.normalizeAdapter(noSurfacesTable, '1.0.0', { surfaceDigest: gen1 }).routes.map((r) => r.path), ['/p/base'])
})

test('surface extraction wiring: strict extractor validation and file-read failures fail closed for listed gated and unlisted versions', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const index = await importLib('index.js')
  assert.equal(typeof index.resolveAdapterSurfaceDigest, 'function', 'host wiring exposes its surface resolution step')

  const gen = '0123456789abcdef'
  const listedVersion = '1.0.0'
  const unlistedVersion = '1.5.0'
  const gatedPath = '/some-panel/gated'
  const baseRoute = { path: '/some-panel/base', match: 'exact', locator: { in: 'query', name: 'sid' } }
  const gatedRoute = { path: gatedPath, match: 'exact', locator: { in: 'query', name: 'sid' }, requiresSurface: gen }
  const workDir = fs.mkdtempSync(path.join(ROOT, 'surface-wiring-'))
  const packageDir = path.join(workDir, 'package')
  fs.mkdirSync(path.join(packageDir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(packageDir, 'lib', 'index.js'), 'export const healthy = true\n')

  const makeAdapter = (extract, routes = [baseRoute, gatedRoute]) => ({
    plugin: 'some-panel',
    versions: [listedVersion],
    surfaces: { [gen]: 'the installed generation' },
    surfaceExtractor: { entryFile: 'lib/index.js', extract },
    routes,
  })
  const attempt = (adapter, version, found = { dir: packageDir }) => {
    const warns = []
    const digest = index.resolveAdapterSurfaceDigest(adapter, version, found, (text) => warns.push(text))
    let normalized
    let refusal
    try {
      normalized = core.normalizeAdapter(adapter, version, digest === undefined ? undefined : { surfaceDigest: digest })
    } catch (error) {
      refusal = error
    }
    return { digest, warns, normalized, refusal }
  }

  try {
    // Healthy extraction: a valid 16-hex digest registers both the listed
    // gated version and an unlisted surface-identical version with the
    // generation-gated route retained.
    for (const version of [listedVersion, unlistedVersion]) {
      const outcome = attempt(makeAdapter(() => ({ ok: true, digest: gen })), version)
      assert.equal(outcome.digest, gen, `${version}: valid 16-hex digest accepted`)
      assert.deepEqual(outcome.warns, [], `${version}: no warning on healthy extraction`)
      assert.equal(outcome.refusal, undefined, `${version}: normalizes cleanly`)
      assert.equal(outcome.normalized.declaration.version, version)
      assert.ok(outcome.normalized.routes.some((route) => route.path === gatedPath), `${version}: gated route retained`)
    }

    // A listed adapter without gated routes never needs or invokes extraction.
    let extractorCalls = 0
    const listedPlain = attempt(
      makeAdapter(() => {
        extractorCalls += 1
        return { ok: true, digest: gen }
      }, [baseRoute]),
      listedVersion,
    )
    assert.equal(extractorCalls, 0, 'listed non-gated version does not read or invoke the extractor')
    assert.equal(listedPlain.digest, undefined)
    assert.equal(listedPlain.normalized.plugin, 'some-panel')

    // Every malformed result, read failure and thrown extractor must be
    // refused: no non-string digest may reach normalizeAdapter, and both
    // the listed gated version and the unlisted version must fail closed
    // instead of registering with the gated route silently dropped.
    const failures = [
      { label: 'array digest', extract: () => ({ ok: true, digest: [gen] }), warn: /invalid digest/ },
      { label: 'String-object digest', extract: () => ({ ok: true, digest: new String(gen) }), warn: /invalid digest/ },
      { label: 'uppercase digest', extract: () => ({ ok: true, digest: gen.toUpperCase() }), warn: /invalid digest/ },
      { label: 'non-boolean ok "false"', extract: () => ({ ok: 'false', digest: gen }), warn: /invalid ok/ },
      { label: 'non-boolean ok 1', extract: () => ({ ok: 1, digest: gen }), warn: /invalid ok/ },
      { label: 'missing ok', extract: () => ({ digest: gen }), warn: /invalid ok/ },
      { label: 'null result', extract: () => null, warn: /result object/ },
      { label: 'non-object result', extract: () => gen, warn: /result object/ },
      { label: 'unhealthy result', extract: () => ({ ok: false, reason: 'lost dispatch table' }), warn: /lost dispatch table/ },
      { label: 'extractor throws', extract: () => { throw new Error('extractor exploded') }, warn: /extractor threw/ },
      {
        label: 'unreadable entry file',
        extract: () => ({ ok: true, digest: gen }),
        warn: /cannot read/,
        found: { dir: path.join(workDir, 'missing-package') },
      },
    ]
    for (const failure of failures) {
      for (const version of [listedVersion, unlistedVersion]) {
        const outcome = attempt(makeAdapter(failure.extract), version, failure.found)
        assert.equal(outcome.digest, undefined, `${failure.label} / ${version}: digest rejected`)
        assert.equal(outcome.warns.length, 1, `${failure.label} / ${version}: one warning logged`)
        assert.match(outcome.warns[0], failure.warn, `${failure.label} / ${version}: warning names the cause`)
        assert.equal(outcome.normalized, undefined, `${failure.label} / ${version}: adapter must not register`)
        assert.ok(outcome.refusal instanceof Error, `${failure.label} / ${version}: normalizeAdapter refuses`)
        assert.match(
          outcome.refusal.message,
          version === listedVersion ? /requiresSurface/ : /not among the adapter's versions/,
          `${failure.label} / ${version}: refusal fails closed instead of dropping gated routes`,
        )
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
})

test('PB-23b core: the prefix tail red line — the four illegal shapes refuse on the RAW tail, equality and non-matches stay false', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const prefix = core.normalizeAdapter(
    { plugin: 'p', versions: ['1'], routes: [{ path: '/p/api', match: 'prefix', locator: { in: 'path-segment', index: 0 } }] }, '1',
  ).routes[0]
  const exact = core.normalizeAdapter(
    { plugin: 'p', versions: ['1'], routes: [{ path: '/p/e', match: 'exact', locator: { in: 'query', name: 'sid' } }] }, '1',
  ).routes[0]

  // The four shapes the declaration red line carries, judged on the tail
  // the prefix match admits: `?`, `#`, `..` (raw and EVERY `%2e`/`%2E`
  // encoding — the mixed `.%2e.` decodes to dot-dot, so any encoded dot
  // refuses), whitespace.
  const violations = ['/p/api/a?x=1', '/p/api/a#f', '/p/api/../s', '/p/api/%2e%2e/s', '/p/api/%2E%2E/s', '/p/api/.%2e.', '/p/api/a b', '/p/api/a\tb']
  for (const pathname of violations) assert.equal(core.adapterTailShapeViolation(prefix, pathname), true, pathname)

  // The false-kill surface is INTENTIONAL (PB-23b review nit-2), pinned here
  // as a test fact: `config%2ejson` decodes to the harmless `config.json`
  // and `a..b` is a harmless file name — both refuse anyway, because the
  // byte-law rule cannot see decoded intent and stays strict on purpose.
  assert.equal(core.adapterTailShapeViolation(prefix, '/p/api/config%2ejson'), true, 'config%2ejson refuses by design')
  assert.equal(core.adapterTailShapeViolation(prefix, '/p/api/a..b'), true, 'a..b refuses by design')

  // Legal tails: plain segments, dots inside a name (only the `..` pair is
  // the red line), an encoded space — and the honest boundary of the raw
  // rule: `%252e%252e` (double-encoded) carries no raw `%2e`, so it passes;
  // it only becomes dot-dot past a SECOND decode, a host behavior this rule
  // deliberately does not speculate about (the verdict is byte-law, not
  // decoder-law).
  const legal = ['/p/api/open', '/p/api/readme.txt', '/p/api/a%20b', '/p/api/x%252ey', '/p/api', '/p/api/%252e%252e']
  for (const pathname of legal) assert.equal(core.adapterTailShapeViolation(prefix, pathname), false, pathname)

  // Equality hits and non-matches are not this function's verdict: no tail,
  // or the caller's routing refusal answers first.
  assert.equal(core.adapterTailShapeViolation(exact, '/p/e'), false)
  assert.equal(core.adapterTailShapeViolation(exact, '/p/e/..'), false, 'a non-matching pathname reads no violation')
  assert.equal(core.adapterTailShapeViolation(prefix, '/p/apix'), false, 'a near-miss reads no violation')
})

async function startFakeHost() {
  const host = await createFakeHost({ local: 0, lastBody: '' }, (raw, hits) => {
    raw.register({
      kind: 'exact', path: '/some-panel/data',
      handler: async (req, res) => {
        hits.local += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ local: true, query: new URL(req.url ?? '/', 'http://x').search }))
      },
    })
    raw.register({
      kind: 'prefix', path: '/some-panel/api',
      handler: async (req, res) => {
        hits.local += 1
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          hits.lastBody = Buffer.concat(chunks).toString('utf8')
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ local: true, path: new URL(req.url ?? '/', 'http://x').pathname, body: hits.lastBody }))
        })
      },
    })
    raw.register({
      kind: 'prefix', path: '/some-panel/assets',
      handler: async (req, res) => {
        hits.local += 1
        res.writeHead(200, { 'content-type': 'image/svg+xml' })
        res.end('<svg/>')
      },
    })
  })
  host.registerLocalPlugin()
  return host
}

const fakeRelayClient = () => createMemoryRelayClient({
  defaultAnswer: { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ remote: true, sessionId: 'session-a' }) },
})

/** The install with the standard test verdicts (online + bridged). */
async function installedIntercept(host, relay, adapters, registry) {
  const mod = await importLib('plugin-route-intercept.js')
  const bridgeMod = await importLib('plugin-bridge.js')
  return mod.installPluginRouteIntercept({
    webServer: host.raw,
    registry,
    relay,
    getServerId: () => SERVER_ID,
    getStatus: () => bridgeMod.compareBridges(registry.list(), { 'some-panel': { version: '1.2.3', digest: (adapters ?? [])[0]?.digest ?? 'x', serverScopeConsent: true } }, true),
    adapters,
  })
}

const QUERY_ADAPTER = {
  plugin: 'some-panel', versions: ['1.2.3'],
  routes: [{ path: '/some-panel/data', match: 'exact', locator: { in: 'query', name: 'sid' } }],
}

test('PB-11 client: a query-located remote request forwards with the REAL id; local and no-locator fall through', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const bridgeMod = await importLib('plugin-bridge.js')
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const registry = bridgeMod.createBridgeRegistry()
  const adapter = core.normalizeAdapter(QUERY_ADAPTER, '1.2.3')
  registry.registerNormalized(adapter.declaration)
  const handle = await installedIntercept(host, relay, [adapter], registry)
  try {
    const remote = await host.get(`/some-panel/data?sid=${encodeURIComponent(virtual('session-a'))}`)
    assert.equal(remote.status, 200)
    assert.deepEqual(await remote.json(), { remote: true, sessionId: 'session-a' }, 'the server answer travelled back')
    assert.equal(relay.forwarded.length, 1)
    assert.equal(relay.forwarded[0].query, 'sid=session-a', 'the REAL id left for the relay')
    assert.equal(relay.forwarded[0].version, '1.2.3', 'the adapter\'s registered coordinates')
    assert.equal(relay.forwarded[0].digest, adapter.digest)
    assert.equal(host.hits.local, 0, 'the local plugin NEVER ran')

    const local = await host.get('/some-panel/data?sid=session-local&x=1')
    assert.equal(local.status, 200)
    assert.deepEqual(await local.json(), { local: true, query: '?sid=session-local&x=1' })
    assert.equal(host.hits.local, 1)
    assert.equal(relay.forwarded.length, 1, 'nothing left for the relay')

    await host.get('/some-panel/data')
    assert.equal(host.hits.local, 2)

    const mixed = await host.get(`/some-panel/data?sid=${encodeURIComponent(virtual('a'))}&sid=plain`)
    assert.equal(mixed.status, 503)
    assert.equal(mixed.headers.get('x-zen-remote'), 'unbridged')
    assert.deepEqual(await mixed.json(), { ok: false, error: { code: 'zr-plugin-unbridged', reason: 'bad-query', plugin: 'some-panel' } })
    assert.equal(host.hits.local, 2, 'the mixed request never reached the local plugin')
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

test('PB-11 client: a path-segment locator rewrites the segment; a local-true prefix never forwards', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const bridgeMod = await importLib('plugin-bridge.js')
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const registry = bridgeMod.createBridgeRegistry()
  const adapter = core.normalizeAdapter(
    {
      plugin: 'some-panel', versions: ['1.2.3'],
      routes: [
        { path: '/some-panel/api', match: 'prefix', locator: { in: 'path-segment', index: 1 } },
        { path: '/some-panel/assets', match: 'prefix', locator: { in: 'path-segment', index: 0 }, local: true },
      ],
    }, '1.2.3',
  )
  registry.registerNormalized(adapter.declaration)
  const handle = await installedIntercept(host, relay, [adapter], registry)
  try {
    const remote = await host.get(`/some-panel/api/open/${encodeURIComponent(virtual('session-a'))}`)
    assert.equal(remote.status, 200)
    assert.equal(relay.forwarded.length, 1)
    assert.equal(relay.forwarded[0].path, '/some-panel/api/open/session-a', 'the segment carries the REAL id')

    const localHit = await host.get('/some-panel/api/open/plain-id')
    assert.equal(localHit.status, 200)
    assert.deepEqual(await localHit.json(), { local: true, path: '/some-panel/api/open/plain-id', body: '' })
    assert.equal(host.hits.local, 1)

    const assets = await host.get(`/some-panel/assets/logo.svg?sid=${encodeURIComponent(virtual('session-a'))}`)
    assert.equal(assets.status, 200)
    assert.equal(await assets.text(), '<svg/>')
    assert.equal(host.hits.local, 2, 'the local handler served the local-true route')
    assert.equal(relay.forwarded.length, 1, 'nothing extra left for the relay')
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

test('PB-11 client: the client.request hook refuses (503, the local plugin never runs) and can replace the body', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const bridgeMod = await importLib('plugin-bridge.js')
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const registry = bridgeMod.createBridgeRegistry()
  const adapter = core.normalizeAdapter(
    {
      plugin: 'some-panel', versions: ['1.2.3'],
      client: {
        request: (ctx) => {
          const body = ctx.body
          if (body !== undefined && body.openExternal === true) return { allow: false, reason: 'open-external-refused' }
          if (body !== undefined && body.inject === true) return { allow: true, body: { ...body, injected: 'by-adapter' } }
          return { allow: true }
        },
      },
      routes: [{ path: '/some-panel/api', match: 'prefix', methods: ['POST'], maxBody: 4096, locator: { in: 'json-body', fields: ['sessionId'] } }],
    }, '1.2.3',
  )
  registry.registerNormalized(adapter.declaration)
  const handle = await installedIntercept(host, relay, [adapter], registry)
  try {
    const refused = await host.get('/some-panel/api/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a'), openExternal: true }),
    })
    assert.equal(refused.status, 503)
    assert.deepEqual(await refused.json(), { ok: false, error: { code: 'zr-plugin-unbridged', reason: 'open-external-refused', plugin: 'some-panel' } })
    assert.equal(host.hits.local, 0)

    await host.get('/some-panel/api/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a'), inject: true }),
    })
    assert.equal(relay.forwarded.length, 1)
    const sent = JSON.parse(relay.forwarded[0].body)
    assert.equal(sent.sessionId, 'session-a', 'the id was rewritten first')
    assert.equal(sent.injected, 'by-adapter', 'the hook\'s body replacement travelled')

    const over = await host.get('/some-panel/api/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a'), pad: 'x'.repeat(5000) }),
    })
    assert.equal(over.status, 413)
    assert.deepEqual(await over.json(), { ok: false, error: { code: 'zr-plugin-body-too-large' } })
    assert.equal(relay.forwarded.length, 1)
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

test('PB-11 client: the client.response hook rewrites and fixes content-length; an over-8MB answer passes through untouched', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const bridgeMod = await importLib('plugin-bridge.js')
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const registry = bridgeMod.createBridgeRegistry()
  const adapter = core.normalizeAdapter(
    {
      plugin: 'some-panel', versions: ['1.2.3'],
      client: {
        response: (ctx) => ({ ...ctx.body, sessionId: ctx.virtualize(ctx.body.sessionId) }),
      },
      routes: [{ path: '/some-panel/data', match: 'exact', locator: { in: 'query', name: 'sid' } }],
    }, '1.2.3',
  )
  registry.registerNormalized(adapter.declaration)
  const handle = await installedIntercept(host, relay, [adapter], registry)
  try {
    relay.answer('/some-panel/data', { status: 200, headers: { 'content-type': 'application/json', 'content-length': '22' }, body: JSON.stringify({ remote: true, sessionId: 'session-a' }) })
    const answer = await host.get(`/some-panel/data?sid=${encodeURIComponent(virtual('session-a'))}`)
    assert.equal(answer.status, 200)
    const text = await answer.text()
    assert.deepEqual(JSON.parse(text), { remote: true, sessionId: virtual('session-a') }, 'the real id came back VIRTUAL')
    const length = Number(answer.headers.get('content-length'))
    assert.equal(length, Buffer.byteLength(text), 'the content-length matches the REWRITTEN body')
    assert.equal(relay.forwarded.length, 1)
    const diagnostics = handle.diagnostics()
    assert.equal(diagnostics.adapterResponseRewrites, 1)

    const huge = JSON.stringify({ sessionId: 'session-a', pad: 'x'.repeat(8 * 1024 * 1024) })
    relay.answer('/some-panel/data', { status: 200, headers: { 'content-type': 'application/json' }, body: huge })
    const big = await host.get(`/some-panel/data?sid=${encodeURIComponent(virtual('session-a'))}`)
    assert.equal(await big.text(), huge, 'the over-cap answer passed through byte for byte')
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

test('PB-11 client: a plugin that registers its OWN declaration silences the adapter (yield)', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const bridgeMod = await importLib('plugin-bridge.js')
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const registry = bridgeMod.createBridgeRegistry()
  const adapter = core.normalizeAdapter(QUERY_ADAPTER, '1.2.3')
  registry.registerNormalized(adapter.declaration)
  // The plugin registers its OWN declaration — the registry entry is no
  // longer the adapter's, and every adapter route goes inert.
  registry.register({ plugin: 'some-panel', version: '1.2.3', routes: [{ path: '/some-panel/data', scope: 'session' }] })
  const handle = await installedIntercept(host, relay, [adapter], registry)
  try {
    const response = await host.get(`/some-panel/data?sid=${encodeURIComponent(virtual('session-a'))}`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { local: true, query: `?sid=${encodeURIComponent(virtual('session-a'))}` }, 'the request stayed LOCAL')
    assert.equal(host.hits.local, 1)
    assert.equal(relay.forwarded.length, 0, 'the adapter forwarded nothing')
    assert.equal(core.adapterOwnsRegistryEntry(adapter, registry.get('some-panel')), false, 'the ownership check says yielded')
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

/** The bare relay: lib/relay-server.js's handler over a plain http server,
 * with the adapter wired in and the loopback pointed at a recording fake. */
async function startServerSide({ adapter, consent = true, shared = ['session-a'], loopbackHits }) {
  const relayServerMod = await importLib('relay-server.js')
  const shareStoreMod = await importLib('share-store.js')
  const store = shareStoreMod.createShareStore({ file: path.join(ROOT, `srv-${Math.random().toString(36).slice(2)}.json`), idleHours: 48 })
  for (const id of shared) store.share(id)
  const loopback = {
    cookieHeader: async () => 'dsh-auth=t',
    request: async (method, path, query, headers, body, signal) => {
      const chunks = []
      if (body !== undefined && body !== null) {
        await new Promise((resolve, reject) => {
          body.on('data', (c) => chunks.push(c))
          body.on('end', resolve)
          body.on('error', reject)
          signal?.addEventListener('abort', () => { try { body.destroy() } catch {} })
        })
      }
      loopbackHits.push({ method, path, query, headers, body: Buffer.concat(chunks).toString('utf8') })
      return { status: 200, contentType: 'application/json', contentLength: undefined, cacheControl: undefined, stream: Readable.from([JSON.stringify({ served: true })]) }
    },
  }
  const registryMod = await importLib('plugin-bridge.js')
  const registry = registryMod.createBridgeRegistry()
  if (adapter !== undefined) registry.registerNormalized(adapter.declaration)
  const handler = relayServerMod.createRelayHandler({
    secret: 's'.repeat(64),
    store,
    gateway: { invoke: async () => { throw Object.assign(new Error('no'), { code: 'test' }) }, stream: async () => { throw Object.assign(new Error('no'), { code: 'test' }) } },
    pluginBridge: {
      registry,
      getConsent: () => (consent ? { 'some-panel': true } : {}),
      loopback,
      adapters: adapter !== undefined ? [adapter] : [],
    },
  })
  const server = http.createServer((req, res) => { handler(req, res).catch(() => { try { res.destroy() } catch {} }) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    loopbackHits,
    pluginPost: (path, query, { method = 'POST', body, digest, version = '1.2.3' } = {}) =>
      fetch(`http://127.0.0.1:${port}/_dsh/zen-remote/relay/v1/plugin`, {
        method: 'POST',
        headers: {
          'x-zen-remote-secret': 's'.repeat(64),
          'x-zen-remote-via': 'gateway',
          'x-zen-remote-role': 'desktop-client',
          'x-zen-remote-device': 'dev-1',
          'x-zr-plugin': 'some-panel',
          'x-zr-plugin-version': version,
          'x-zr-plugin-digest': digest ?? adapter.digest,
          'x-zr-path': path,
          'x-zr-query': query ?? '',
          'x-zr-method': method,
          ...(body !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {}),
        },
        ...(body !== undefined ? { body } : {}),
      }),
    stop: () => new Promise((done) => { server.closeAllConnections(); server.close(done) }),
  }
}

test('PB-11 server: the relocated ids are ALL share-checked; the server hook strips before the loopback', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const loopbackHits = []
  const adapter = core.normalizeAdapter(
    {
      plugin: 'some-panel', versions: ['1.2.3'],
      server: {
        request: (ctx) => {
          if (ctx.body === undefined) return { allow: true }
          const copy = { ...ctx.body }
          delete copy.cwd
          return { allow: true, body: copy }
        },
      },
      routes: [{ path: '/some-panel/api', match: 'prefix', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId', 'sourceId'] } }],
    }, '1.2.3',
  )
  const server = await startServerSide({ adapter, loopbackHits })
  try {
    const ok = await server.pluginPost('/some-panel/api/open', '', {
      body: JSON.stringify({ sessionId: 'session-a', sourceId: 'session-a', cwd: '/home/me/secret' }),
    })
    assert.equal(ok.status, 200)
    assert.equal(loopbackHits.length, 1)
    const sent = JSON.parse(loopbackHits[0].body)
    assert.equal(sent.sessionId, 'session-a')
    assert.equal(sent.cwd, undefined, 'the server hook stripped the cwd before the loopback')
    assert.equal(sent.sourceId, 'session-a')

    const unshared = await server.pluginPost('/some-panel/api/open', '', {
      body: JSON.stringify({ sessionId: 'session-a', sourceId: 'session-secret' }),
    })
    assert.equal(unshared.status, 403)
    assert.deepEqual(await unshared.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(loopbackHits.length, 1, 'the unshared request never reached the loopback')

    const wrongMethod = await server.pluginPost('/some-panel/api/open', '', { method: 'DELETE', body: JSON.stringify({ sessionId: 'session-a' }) })
    assert.equal(wrongMethod.status, 405)
    assert.equal((await wrongMethod.json()).error.code, 'method-undeclared')
    assert.equal(loopbackHits.length, 1, 'the 405 never reached the loopback either')
  } finally {
    await server.stop()
  }
})

test('PB-11 server: consent off refuses 403; stale (yielded) coordinates refuse plugin-mismatch; a wrong method answers 405', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const loopbackHits = []
  const adapter = core.normalizeAdapter(
    {
      plugin: 'some-panel', versions: ['1.2.3'],
      routes: [{ path: '/some-panel/api', match: 'prefix', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId'] } }],
    }, '1.2.3',
  )
  const server = await startServerSide({ adapter, consent: false, loopbackHits })
  try {
    const off = await server.pluginPost('/some-panel/api/open', '', { body: JSON.stringify({ sessionId: 'session-a' }) })
    assert.equal(off.status, 403)
    assert.equal((await off.json()).error.code, 'consent-off')

    const stale = await server.pluginPost('/some-panel/api/open', '', { body: JSON.stringify({ sessionId: 'session-a' }), digest: 'deadbeefdeadbeef' })
    assert.equal(stale.status, 409)
    assert.equal((await stale.json()).error.code, 'plugin-mismatch')
    assert.equal(loopbackHits.length, 0, 'nothing reached the loopback')
  } finally {
    await server.stop()
  }
})

test('PB-23b server: an illegal prefix tail refuses 400 before the loopback; legal tails (plain, dotted, encoded) still forward verbatim', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const loopbackHits = []
  const adapter = core.normalizeAdapter(
    {
      plugin: 'some-panel', versions: ['1.2.3'],
      routes: [{ path: '/some-panel/api', match: 'prefix', methods: ['GET'], locator: { in: 'path-segment', index: 0 } }],
    }, '1.2.3',
  )
  const server = await startServerSide({ adapter, shared: ['session-a', 'a b', 'readme.txt'], loopbackHits })
  try {
    // The four illegal tail shapes — each answers 400 `bad-request` and the
    // recording loopback stays at zero: the tail never rides into a request
    const illegal = [
      '/some-panel/api/session-a?x=1',
      '/some-panel/api/session-a#frag',
      '/some-panel/api/../secret',
      '/some-panel/api/%2e%2e/secret',
      '/some-panel/api/a b',
    ]
    for (const path of illegal) {
      const res = await server.pluginPost(path, '')
      assert.equal(res.status, 400, `${path}: status`)
      assert.deepEqual(await res.json(), { ok: false, error: { code: 'bad-request' } }, `${path}: body`)
      assert.equal(res.headers.get('x-zen-remote-error'), 'bad-request', `${path}: marker header`)
      assert.equal(loopbackHits.length, 0, `${path}: the loopback saw nothing`)
    }

    const stale = await server.pluginPost('/some-panel/api/..%2fsecret', '', { digest: 'deadbeefdeadbeef' })
    assert.equal(stale.status, 409)
    assert.equal((await stale.json()).error.code, 'plugin-mismatch')

    // Legal tails keep forwarding VERBATIM (the loopback fake records the
    // path it received): a plain segment, dots inside a name, and an encoded
    // space — the encoding the red line does NOT refuse (no `%2e` inside).
    for (const [path, id] of [['/some-panel/api/session-a', 'session-a'], ['/some-panel/api/readme.txt', 'readme.txt'], ['/some-panel/api/a%20b', 'a b']]) {
      const ok = await server.pluginPost(path, '', { method: 'GET' })
      assert.equal(ok.status, 200, `${path}: status`)
      await ok.text()
      assert.equal(loopbackHits.at(-1).path, path, `${path}: the loopback received the tail verbatim`)
    }
    assert.equal(loopbackHits.length, 3, 'exactly the three legal requests moved')
  } finally {
    await server.stop()
  }
})

test('resolveAdapterBackendDigest: deterministic hashing, optional ENOENT skip, primary failure, and unsafe path rejection', async () => {
  const index = await importLib('index.js')
  const core = await importLib('plugin-adapter-core.js')
  const workDir = fs.mkdtempSync(path.join(ROOT, 'backend-digest-'))
  try {
    const pkgDir = path.join(workDir, 'pkg')
    fs.mkdirSync(path.join(pkgDir, 'lib'), { recursive: true })
    fs.writeFileSync(path.join(pkgDir, 'lib', 'index.js'), 'export const v = 1;\n')

    // Primary only (optional lib/clues.js absent -> ENOENT skipped cleanly)
    const warnsNoClues = []
    const digestWithoutClues = index.resolveAdapterBackendDigest(
      { plugin: 'some-panel', backendFiles: ['lib/index.js', 'lib/clues.js'] },
      { dir: pkgDir },
      (w) => warnsNoClues.push(w),
    )
    assert.match(digestWithoutClues, /^[0-9a-f]{16}$/)
    assert.deepEqual(warnsNoClues, [])

    // Adding lib/clues.js changes backendDigest deterministically
    fs.writeFileSync(path.join(pkgDir, 'lib', 'clues.js'), 'export const clues = 1;\n')
    const warnsWithClues = []
    const digestWithClues = index.resolveAdapterBackendDigest(
      { plugin: 'some-panel', backendFiles: ['lib/index.js', 'lib/clues.js'] },
      { dir: pkgDir },
      (w) => warnsWithClues.push(w),
    )
    assert.match(digestWithClues, /^[0-9a-f]{16}$/)
    assert.notEqual(digestWithClues, digestWithoutClues)
    assert.deepEqual(warnsWithClues, [])

    // Mutating lib/clues.js changes backendDigest
    fs.writeFileSync(path.join(pkgDir, 'lib', 'clues.js'), 'export const clues = 2;\n')
    const digestChangedClues = index.resolveAdapterBackendDigest(
      { plugin: 'some-panel', backendFiles: ['lib/index.js', 'lib/clues.js'] },
      { dir: pkgDir },
      () => {},
    )
    assert.notEqual(digestChangedClues, digestWithClues)

    // Non-ENOENT error on optional file (directory at lib/clues.js) warns and returns undefined
    fs.rmSync(path.join(pkgDir, 'lib', 'clues.js'))
    fs.mkdirSync(path.join(pkgDir, 'lib', 'clues.js'))
    const warnsDir = []
    const digestDirErr = index.resolveAdapterBackendDigest(
      { plugin: 'some-panel', backendFiles: ['lib/index.js', 'lib/clues.js'] },
      { dir: pkgDir },
      (w) => warnsDir.push(w),
    )
    assert.equal(digestDirErr, undefined)
    assert.equal(warnsDir.length, 1)

    // Missing primary entry file warns and returns undefined
    const missingDir = path.join(workDir, 'missing')
    fs.mkdirSync(missingDir, { recursive: true })
    const warnsMissing = []
    assert.equal(
      index.resolveAdapterBackendDigest(
        { plugin: 'some-panel', backendFiles: ['lib/index.js', 'lib/clues.js'] },
        { dir: missingDir },
        (w) => warnsMissing.push(w),
      ),
      undefined,
    )
    assert.equal(warnsMissing.length, 1)
    assert.match(warnsMissing[0], /primary backend file/)

    // Unsafe paths are rejected in both resolveAdapterBackendDigest and normalizeAdapter
    for (const badPath of ['../secret.js', '/etc/passwd', 'C:\\index.js']) {
      const warnsBad = []
      assert.equal(
        index.resolveAdapterBackendDigest({ plugin: 'some-panel', backendFiles: [badPath] }, { dir: pkgDir }, (w) => warnsBad.push(w)),
        undefined,
        `must reject unsafe path ${badPath}`,
      )
      assert.equal(warnsBad.length, 1)
      assert.throws(
        () => core.normalizeAdapter(
          {
            plugin: 'some-panel',
            versions: ['1.0.0'],
            backendFiles: [badPath],
            routes: [{ path: '/some-panel/api', match: 'exact', locator: { in: 'query', name: 'sid' } }],
          },
          '1.0.0',
        ),
        /backendFiles/,
      )
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
})

test('multi-digest HTTP relay end-to-end: 0.34.0<->0.35.1 and 0.34.0<->0.34.1 bridge; 0.30.1<->0.31.0, 0.35.1<->0.36.0, cooperative & older peers fail closed', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const bridgeMod = await importLib('plugin-bridge.js')
  const relayClientMod = await importLib('relay-client.js')
  const relayServerMod = await importLib('relay-server.js')
  const shareStoreMod = await importLib('share-store.js')
  const interceptMod = await importLib('plugin-route-intercept.js')

  const SURF_34 = '7614a30a431915da'
  const SURF_36 = '2a00a0507b8e4e25'
  const SURF_30 = '394de9f588d37092'
  const BACK_34 = '21af913e2c25be70'
  const BACK_34_PATCH = 'bbbbbbbbbbbbbbbb'
  const BACK_30 = '6d11bd8f21cb60c0'
  const BACK_31 = '356b5012e7c4a4df'
  const BACK_36 = '4f3a0c489f227138'

  const baseDef = {
    plugin: 'some-panel',
    versions: ['0.30.1', '0.31.0', '0.34.0', '0.34.1', '0.35.1', '0.36.0'],
    surfaces: { [SURF_30]: '0.30', [SURF_34]: '0.34-0.35', [SURF_36]: '0.36' },
    backendFiles: ['lib/index.js', 'lib/clues.js'],
    routes: [{ path: '/some-panel/api', match: 'prefix', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId'] } }],
  }

  const runPair = async ({ clientVersion, clientSurface, clientBackend, serverVersion, serverSurface, serverBackend, cooperativeServer = false, dropCompatHeaders = false }) => {
    const clientAdapter = core.normalizeAdapter(baseDef, clientVersion, { surfaceDigest: clientSurface, backendDigest: clientBackend })
    const serverAdapter = core.normalizeAdapter(baseDef, serverVersion, { surfaceDigest: serverSurface, backendDigest: serverBackend })
    const serverRegistry = bridgeMod.createBridgeRegistry()
    if (cooperativeServer) {
      serverRegistry.register({
        plugin: 'some-panel',
        version: serverVersion,
        routes: [{ path: '/some-panel/api', scope: 'server', methods: ['POST'], prefix: true, locator: { in: 'json-body', fields: ['sessionId'] } }],
      })
    } else {
      serverRegistry.registerNormalized(serverAdapter.declaration)
    }

    const loopbackHits = []
    const store = shareStoreMod.createShareStore({ file: path.join(ROOT, `md-http-${Math.random().toString(36).slice(2)}.json`), idleHours: 48 })
    store.share('session-a')
    const relayHandler = relayServerMod.createRelayHandler({
      secret: 's'.repeat(64),
      store,
      gateway: { invoke: async () => { throw new Error('unused') }, stream: async () => { throw new Error('unused') } },
      serverInfo: {
        serverId: SERVER_ID,
        serverName: () => 'srv',
        dshVersion: '0.3.0',
        plugins: () => {
          const table = {}
          for (const d of serverRegistry.list()) {
            table[d.plugin] = {
              version: d.version,
              digest: d.digest,
              serverScopeConsent: true,
              ...(d.adapterCompat === true ? { adapterCompat: true } : {}),
              ...(d.routeTableDigest !== undefined ? { routeTableDigest: d.routeTableDigest } : {}),
              ...(d.surfaceDigest !== undefined ? { surfaceDigest: d.surfaceDigest } : {}),
              ...(d.backendDigest !== undefined ? { backendDigest: d.backendDigest } : {}),
            }
          }
          return table
        },
      },
      pluginBridge: {
        registry: serverRegistry,
        getConsent: () => ({ 'some-panel': true }),
        loopback: {
          cookieHeader: async () => '',
          request: async (method, reqPath, query, headers, body) => {
            const chunks = []
            if (body) for await (const c of body) chunks.push(Buffer.from(c))
            loopbackHits.push({ method, path: reqPath, body: Buffer.concat(chunks).toString('utf8') })
            return { status: 200, contentType: 'application/json', stream: Readable.from([JSON.stringify({ ok: true })]) }
          },
        },
        adapters: cooperativeServer ? [] : [serverAdapter],
      },
    })
    const relayServer = http.createServer((req, res) => {
      req.headers['x-zen-remote-secret'] = 's'.repeat(64)
      req.headers['x-zen-remote-via'] = 'gateway'
      req.headers['x-zen-remote-role'] = 'desktop-client'
      req.headers['x-zen-remote-device'] = 'dev-1'
      relayHandler(req, res).catch(() => { try { res.destroy() } catch {} })
    })
    await new Promise((resolve) => relayServer.listen(0, '127.0.0.1', resolve))
    const relayUrl = `http://127.0.0.1:${relayServer.address().port}`
    let relayClient
    try {
      const clientRegistry = bridgeMod.createBridgeRegistry()
      clientRegistry.registerNormalized(clientAdapter.declaration)
      relayClient = relayClientMod.createRelayClient({
        getServerUrl: () => relayUrl,
        getToken: () => 'tok',
        infoRefreshMs: 0,
        fetchImpl: (url, init) => {
          if (dropCompatHeaders && init?.headers) {
            const headers = { ...init.headers }
            delete headers['x-zr-plugin-adapter-compat']
            delete headers['x-zr-plugin-route-digest']
            delete headers['x-zr-plugin-surface-digest']
            delete headers['x-zr-plugin-backend-digest']
            return fetch(url, { ...init, headers })
          }
          return fetch(url, init)
        },
      })
      await relayClient.connect()
      const statuses = bridgeMod.compareBridges(clientRegistry.list(), relayClient.handshakeInfo.plugins, true)

      const directRes = await relayClient.pluginRequest({
        plugin: 'some-panel',
        version: clientAdapter.declaration.version,
        digest: clientAdapter.digest,
        adapterCompat: clientAdapter.declaration.adapterCompat,
        routeTableDigest: clientAdapter.declaration.routeTableDigest,
        surfaceDigest: clientAdapter.declaration.surfaceDigest,
        backendDigest: clientAdapter.declaration.backendDigest,
        path: '/some-panel/api/test',
        query: '',
        method: 'POST',
        contentType: 'application/json',
        body: Readable.toWeb(Readable.from([Buffer.from(JSON.stringify({ sessionId: 'session-a' }))])),
      })
      const directJson = await directRes.json()

      let surrogateStatus = null
      if (statuses[0].bridged) {
        const host = await startFakeHost()
        let interceptHandle
        try {
          interceptHandle = interceptMod.installPluginRouteIntercept({
            webServer: host.raw,
            registry: clientRegistry,
            relay: relayClient,
            getServerId: () => SERVER_ID,
            getStatus: () => statuses,
            adapters: [clientAdapter],
          })
          const res = await fetch(`http://127.0.0.1:${host.port}/some-panel/api/test`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: virtual('session-a') }),
          })
          surrogateStatus = res.status
          await res.text()
        } finally {
          interceptHandle?.uninstall()
          await host.stop()
        }
      }

      return { status: statuses[0], directStatus: directRes.status, directJson, surrogateStatus, loopbackCount: loopbackHits.length }
    } finally {
      relayClient?.stop()
      await new Promise((done) => { relayServer.closeAllConnections(); relayServer.close(done) })
    }
  }

  // 1. 0.34.0 <-> 0.35.1 backend-identical bridges end-to-end through handshake, relay, and surrogate
  const crossMinor = await runPair({
    clientVersion: '0.34.0', clientSurface: SURF_34, clientBackend: BACK_34,
    serverVersion: '0.35.1', serverSurface: SURF_34, serverBackend: BACK_34,
  })
  assert.equal(crossMinor.status.bridged, true)
  assert.equal(crossMinor.status.compatibility, 'backend-identical')
  assert.equal(crossMinor.directStatus, 200)
  assert.equal(crossMinor.surrogateStatus, 200)
  assert.equal(crossMinor.loopbackCount, 2)

  // 2. 0.34.0 <-> 0.34.1 patch-drift (different backendDigest, same surfaceDigest) bridges end-to-end
  const patchDrift = await runPair({
    clientVersion: '0.34.0', clientSurface: SURF_34, clientBackend: BACK_34,
    serverVersion: '0.34.1', serverSurface: SURF_34, serverBackend: BACK_34_PATCH,
  })
  assert.equal(patchDrift.status.bridged, true)
  assert.equal(patchDrift.status.compatibility, 'patch-drift')
  assert.equal(patchDrift.directStatus, 200)
  assert.equal(patchDrift.surrogateStatus, 200)
  assert.equal(patchDrift.loopbackCount, 2)

  // 3. 0.30.1 <-> 0.31.0 (different minor, same surfaceDigest, different backendDigest) FAILS CLOSED
  const minorJump = await runPair({
    clientVersion: '0.30.1', clientSurface: SURF_30, clientBackend: BACK_30,
    serverVersion: '0.31.0', serverSurface: SURF_30, serverBackend: BACK_31,
  })
  assert.equal(minorJump.status.bridged, false)
  assert.equal(minorJump.status.reason, 'version-mismatch')
  assert.equal(minorJump.directStatus, 409)
  assert.equal(minorJump.directJson.error.code, 'plugin-mismatch')
  assert.equal(minorJump.loopbackCount, 0)

  // 4. 0.35.1 <-> 0.36.0 FAILS CLOSED
  const surfaceJump = await runPair({
    clientVersion: '0.35.1', clientSurface: SURF_34, clientBackend: BACK_34,
    serverVersion: '0.36.0', serverSurface: SURF_36, serverBackend: BACK_36,
  })
  assert.equal(surfaceJump.status.bridged, false)
  assert.equal(surfaceJump.status.reason, 'version-mismatch')
  assert.equal(surfaceJump.directStatus, 409)
  assert.equal(surfaceJump.directJson.error.code, 'plugin-mismatch')
  assert.equal(surfaceJump.loopbackCount, 0)

  // 5. Older client without compat headers against drifted server FAILS CLOSED
  const olderClient = await runPair({
    clientVersion: '0.34.0', clientSurface: SURF_34, clientBackend: BACK_34,
    serverVersion: '0.35.1', serverSurface: SURF_34, serverBackend: BACK_34,
    dropCompatHeaders: true,
  })
  assert.equal(olderClient.directStatus, 409)
  assert.equal(olderClient.directJson.error.code, 'plugin-mismatch')

  // 6. Cooperative server rejects forged compat headers on version drift
  const cooperative = await runPair({
    clientVersion: '0.34.0', clientSurface: SURF_34, clientBackend: BACK_34,
    serverVersion: '0.35.1', serverSurface: SURF_34, serverBackend: BACK_34,
    cooperativeServer: true,
  })
  assert.equal(cooperative.status.bridged, false)
  assert.equal(cooperative.status.reason, 'version-mismatch')
  assert.equal(cooperative.directStatus, 409)
  assert.equal(cooperative.directJson.error.code, 'plugin-mismatch')
  assert.equal(cooperative.loopbackCount, 0)
})
