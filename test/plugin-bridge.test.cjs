/* dsh-zen-remote · plugin bridge registration & comparison (PB-1)
 *
 * Drives the BUILT lib/plugin-bridge.js (the lib-driving convention: src/
 * relative specifiers are what the tests must never have to map), covering
 * the three pure pieces the later bridge tasks stand on:
 *   - normalizeDeclaration: every validation rule (one rejection case each,
 *     per the task's rule list), the normalization defaults, route-order
 *     transparency of the digest, and digest sensitivity to every field.
 *   - createBridgeRegistry: the overwrite warn, the stale-dispose no-op, the
 *     live dispose, onChange counts, list() ordering.
 *   - compareBridges: one case per BridgeReason plus the consent nuance
 *     (session-only routes bridge without consent; an ABSENT consent field
 *     reads as not consented).
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const {
  normalizeDeclaration,
  createBridgeRegistry,
  compareBridges,
  routeMethodsOf,
  routeMaxBodyOf,
  routeUpgradesOf,
  routeLocatorOf,
  routePrefixOf,
  routeDeniesRemoteOf,
  routeRewritesIdsOf,
  routeRewriteFieldsOf,
  MAX_ROUTE_BODY_BYTES,
} = require('../lib/plugin-bridge.js')
const { MAX_UPLOAD_BYTES } = require('../lib/upload-limits.js')

/** One legal declaration everything else is patched from. */
const DECL = {
  plugin: 'task-panel',
  version: '1.2.3',
  routes: [
    { path: '/panel/tasks', scope: 'session' },
    { path: '/panel/teams', scope: 'server' },
  ],
}

const DIGEST_PATTERN = /^[0-9a-f]{16}$/

test('normalizeDeclaration rejects a declaration that is not a plain object', () => {
  for (const bad of [null, undefined, 42, 'x', [], true]) {
    assert.throws(() => normalizeDeclaration(bad), /declaration/, `input ${JSON.stringify(bad)} must be refused`)
  }
})

test('normalizeDeclaration rejects unknown top-level fields (typo guard)', () => {
  assert.throws(() => normalizeDeclaration({ ...DECL, plugun: 'oops' }), /plugun/)
})

test('normalizeDeclaration rejects an illegal plugin name', () => {
  for (const [bad, why] of [
    [undefined, 'missing'],
    ['', 'empty'],
    ['Task-Panel', 'uppercase'],
    ['has space', 'space'],
    ['a/b/c', 'stray slash'],
    ['-leading', 'leading dash'],
    ['.leading', 'leading dot'],
    ['@scope/', 'empty name half'],
    ['a'.repeat(215), 'over the 214 cap'],
  ]) {
    assert.throws(() => normalizeDeclaration({ ...DECL, plugin: bad }), /plugin/, `plugin ${why} must be refused`)
  }
})

test('normalizeDeclaration accepts npm-shaped names, scoped included', () => {
  for (const name of ['task-panel', 'task.panel', 'task_panel2', '@acme/panel-bridge', '@scope.un/sub_name']) {
    const normalized = normalizeDeclaration({ ...DECL, plugin: name })
    assert.equal(normalized.plugin, name)
  }
})

test('normalizeDeclaration rejects a missing, non-string or empty version', () => {
  for (const bad of [undefined, 123, '', '   ']) {
    assert.throws(() => normalizeDeclaration({ ...DECL, version: bad }), /version/)
  }
})

test('normalizeDeclaration rejects missing, empty and over-long route lists', () => {
  for (const bad of [undefined, 'x', {}, [], Array.from({ length: 65 }, (_, i) => ({ path: `/r${i}`, scope: 'session' }))]) {
    assert.throws(() => normalizeDeclaration({ ...DECL, routes: bad }), /routes/)
  }
  const full = normalizeDeclaration({
    ...DECL,
    routes: Array.from({ length: 64 }, (_, i) => ({ path: `/r${i}`, scope: 'session' })),
  })
  assert.equal(full.routes.length, 64)
})

test('normalizeDeclaration rejects route paths that are not plain, host-unowned absolute paths', () => {
  const cases = [
    ['tasks', 'no leading slash'],
    ['/panel?x=1', 'query mark'],
    ['/panel#top', 'fragment'],
    ['/panel/../admin', 'dot segment'],
    ['/panel tasks', 'whitespace'],
    ['/_dsh/zen-remote/relay', 'the plugin prefix'],
    ['/api/session.list', 'the host /api prefix'],
    ['/apifoo', 'the literal /api string prefix'],
    ['', 'empty'],
  ]
  for (const [bad, why] of cases) {
    assert.throws(
      () => normalizeDeclaration({ ...DECL, routes: [{ path: bad, scope: 'session' }] }),
      /path/,
      `path ${why} must be refused`,
    )
  }
  // Case-sensitive: the host prefix is lowercase /api, not /API.
  assert.doesNotThrow(() => normalizeDeclaration({ ...DECL, routes: [{ path: '/API/x', scope: 'session' }] }))
})

test('normalizeDeclaration rejects a scope that is not exactly session or server', () => {
  for (const bad of [undefined, 'Session', 'global', 'server-scope', 1]) {
    assert.throws(
      () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: bad }] }),
      /scope/,
      `scope ${JSON.stringify(bad)} must be refused`,
    )
  }
})

test('normalizeDeclaration rejects an illegal sessionParam and a non-boolean stream', () => {
  for (const bad of ['1abc', 'a-b', 'x'.repeat(65), '', 42, null]) {
    assert.throws(
      () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', sessionParam: bad }] }),
      /sessionParam/,
      `sessionParam ${JSON.stringify(bad)} must be refused`,
    )
  }
  for (const bad of ['true', 1, 0, null]) {
    assert.throws(
      () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', stream: bad }] }),
      /stream/,
      `stream ${JSON.stringify(bad)} must be refused`,
    )
  }
})

test('normalizeDeclaration rejects duplicate paths, non-object routes and unknown route fields', () => {
  assert.throws(
    () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session' }, { path: '/x', scope: 'server' }] }),
    /duplicate/,
  )
  for (const bad of ['x', null, 42, []]) {
    assert.throws(() => normalizeDeclaration({ ...DECL, routes: [bad] }), /routes\[0\]/)
  }
  assert.throws(
    () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', streams: true }] }),
    /streams/,
  )
})

test('normalizeDeclaration fills the defaults and normalizes the shape', () => {
  const normalized = normalizeDeclaration({
    plugin: '@acme/panel-bridge',
    version: '0.9.0',
    routes: [{ path: '/panel/zebra', scope: 'session', stream: true }, { path: '/panel/alpaca', scope: 'server', sessionParam: 'sid' }],
  })
  assert.deepEqual(normalized.routes, [
    { path: '/panel/alpaca', scope: 'server', sessionParam: 'sid', stream: false, methods: undefined, maxBody: undefined, upgrade: undefined },
    { path: '/panel/zebra', scope: 'session', sessionParam: 'sessionId', stream: true, methods: undefined, maxBody: undefined, upgrade: undefined },
  ])
  assert.match(normalized.digest, DIGEST_PATTERN)
})

test('the digest ignores route order and changes with any field value', () => {
  const a = normalizeDeclaration({
    plugin: 'p',
    version: '1',
    routes: [
      { path: '/one', scope: 'session' },
      { path: '/two', scope: 'server' },
    ],
  })
  const reordered = normalizeDeclaration({
    plugin: 'p',
    version: '1',
    routes: [
      { path: '/two', scope: 'server' },
      { path: '/one', scope: 'session' },
    ],
  })
  assert.equal(reordered.digest, a.digest, 'route order is not part of the digest')

  const variants = {
    plugin: { ...DECL, plugin: 'other-plugin' },
    version: { ...DECL, version: '1.2.4' },
    scope: { ...DECL, routes: [{ path: '/panel/tasks', scope: 'server' }, { path: '/panel/teams', scope: 'server' }] },
    stream: { ...DECL, routes: [{ path: '/panel/tasks', scope: 'session', stream: true }, { path: '/panel/teams', scope: 'server' }] },
    sessionParam: { ...DECL, routes: [{ path: '/panel/tasks', scope: 'session', sessionParam: 'sid' }, { path: '/panel/teams', scope: 'server' }] },
    path: { ...DECL, routes: [{ path: '/panel/other', scope: 'session' }, { path: '/panel/teams', scope: 'server' }] },
  }
  const base = normalizeDeclaration(DECL).digest
  for (const [what, variant] of Object.entries(variants)) {
    assert.notEqual(normalizeDeclaration(variant).digest, base, `changing ${what} must change the digest`)
  }
  assert.notEqual(normalizeDeclaration(variants.plugin).digest, normalizeDeclaration({ ...variants.plugin, version: '9' }).digest)
})

test('PB-10: upgrade must be true, cannot coexist with stream, and is GET-only', () => {
  // Only `true` is a legal value — this is a declaration, not a toggle.
  assert.throws(() => normalizeDeclaration({ ...DECL, routes: [{ path: '/ws', scope: 'session', upgrade: false }] }), /upgrade/)
  assert.throws(() => normalizeDeclaration({ ...DECL, routes: [{ path: '/ws', scope: 'session', upgrade: 'yes' }] }), /upgrade/)

  // One route is one thing: stream and upgrade cannot coexist.
  assert.throws(
    () => normalizeDeclaration({ ...DECL, routes: [{ path: '/ws', scope: 'session', stream: true, upgrade: true }] }),
    /cannot be combined with stream/,
  )

  // Upgrade routes are GET-only: an explicit methods list naming anything
  // else cannot declare an upgrade.
  assert.throws(
    () => normalizeDeclaration({ ...DECL, routes: [{ path: '/ws', scope: 'session', upgrade: true, methods: ['POST'] }] }),
    /GET-only/,
  )
  assert.throws(
    () => normalizeDeclaration({ ...DECL, routes: [{ path: '/ws', scope: 'session', upgrade: true, methods: ['GET', 'POST'] }] }),
    /GET-only/,
  )

  // Legal: bare upgrade, or upgrade with methods exactly ['GET'].
  const bare = normalizeDeclaration({ ...DECL, routes: [{ path: '/ws', scope: 'session', upgrade: true }] })
  assert.equal(bare.routes[0].upgrade, true)
  assert.equal(routeUpgradesOf(bare.routes[0]), true)
  const explicit = normalizeDeclaration({ ...DECL, routes: [{ path: '/ws', scope: 'session', upgrade: true, methods: ['GET'] }] })
  assert.equal(explicit.routes[0].upgrade, true)

  // Omitted reads as NOT an upgrade route.
  const omitted = normalizeDeclaration(DECL)
  assert.equal(omitted.routes[0].upgrade, undefined)
  assert.equal(routeUpgradesOf(omitted.routes[0]), false)
})

test('PB-10: an explicit upgrade enters the digest; a legacy declaration without it hashes unchanged', () => {
  // The PB-1 baseline is still pinned by the earlier test; here the
  // complement — an explicit upgrade: true MOVES the digest.
  const legacy = normalizeDeclaration(DECL).digest
  // `...DECL` carries the earlier assertions' `digest` key — strip it: the
  // input is the DECLARATION, not the normalized form.
  const { digest: _legacyDigest, ...declInput } = DECL
  const upgraded = normalizeDeclaration({
    ...declInput,
    routes: [...declInput.routes, { path: '/panel/ws', scope: 'session', upgrade: true }],
  })
  assert.notEqual(upgraded.digest, legacy)
  // And an upgrade declaration from another plugin differs by its plugin
  // name as always (digest sanity). Same strip: `upgraded` is normalized.
  assert.notEqual(
    normalizeDeclaration({ ...declInput, plugin: 'other', routes: [...declInput.routes, { path: '/panel/ws', scope: 'session', upgrade: true }] }).digest,
    upgraded.digest,
  )
})

test('PB-9: methods validates, uppercases nothing (strict), dedupes and sorts; defaults read through the accessors', () => {
  // The vocabulary is closed, and method names are case-sensitive on the
  // wire — a lowercase or unknown entry is exactly the typo the strictness
  // catches.
  for (const bad of ['get', 'Get', 'POSTS', 'CONNECT', 42, null]) {
    assert.throws(
      () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', methods: [bad] }] }),
      /methods/,
      `methods ${JSON.stringify(bad)} must be refused`,
    )
  }
  assert.throws(() => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', methods: [] }] }), /methods/)
  assert.throws(() => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', methods: 'POST' }] }), /methods/)

  // Deduplicated and dictionary-sorted; input order never reaches the digest.
  const normalized = normalizeDeclaration({
    ...DECL,
    routes: [{ path: '/x', scope: 'session', methods: ['DELETE', 'POST', 'GET', 'POST'] }],
  })
  assert.deepEqual(normalized.routes[0].methods, ['DELETE', 'GET', 'POST'])
  // Omitted reads as GET through the accessor, and stays undefined in the
  // normalized route (the digest's explicit-only rule).
  const omitted = normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session' }] })
  assert.equal(omitted.routes[0].methods, undefined)
  assert.deepEqual(routeMethodsOf(omitted.routes[0]), ['GET'])
  assert.deepEqual(routeMethodsOf(normalized.routes[0]), ['DELETE', 'GET', 'POST'])
})

test('PB-9: maxBody must be a positive integer up to the MAX_ROUTE_BODY_BYTES ceiling; omitted reads as 1 MiB', () => {
  // PB-20 aligned the ceiling with the upload limit (500 MiB); the
  // over-ceiling sample reads the constant so this test survives a future
  // raise (the exact boundary is pinned in plugin-bridge-v2.test.cjs).
  for (const bad of [0, -1, 1.5, 'x', true, MAX_ROUTE_BODY_BYTES + 1]) {
    assert.throws(
      () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', maxBody: bad }] }),
      /maxBody/,
      `maxBody ${JSON.stringify(bad)} must be refused`,
    )
  }
  const big = normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', maxBody: 64 * 1024 * 1024 }] })
  assert.equal(big.routes[0].maxBody, 64 * 1024 * 1024)
  const omitted = normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session' }] })
  assert.equal(omitted.routes[0].maxBody, undefined)
  assert.equal(routeMaxBodyOf(omitted.routes[0]), 1024 * 1024)
})

function digestOfCanonical(canonical) {
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16)
}

test('PB-9: a 2.1-era declaration hashes EXACTLY as it did before methods/maxBody existed and matches hand-written canonical JSON', () => {
  // The PB-1 baseline, computed in October 2026 against the pre-methods
  // implementation and pinned here: defaults never enter the canonical
  // form, so an old declaration keeps its digest across the upgrade —
  // otherwise every already-bridged pair would flip to declaration-mismatch
  // the moment one end updated.
  const legacy = {
    plugin: 'task-panel',
    version: '1.2.3',
    routes: [
      { path: '/panel/tasks', scope: 'session' },
      { path: '/panel/teams', scope: 'server' },
    ],
  }
  const canonical =
    '{"plugin":"task-panel","version":"1.2.3","routes":[' +
    '{"path":"/panel/tasks","scope":"session","sessionParam":"sessionId","stream":false},' +
    '{"path":"/panel/teams","scope":"server","sessionParam":"sessionId","stream":false}]}'
  assert.equal(digestOfCanonical(canonical), 'dc490b9ea6eed005', 'the hand-written canonical string agrees with the PB-1 pin')
  assert.equal(normalizeDeclaration(legacy).digest, 'dc490b9ea6eed005', 'the pinned PB-1 digest')

  // The complement: an EXPLICIT methods/maxBody does enter the digest, even
  // when it spells the default — explicitness is what the two ends compare.
  const withDefaults = {
    ...legacy,
    routes: [...legacy.routes, { path: '/panel/extra', scope: 'session', methods: ['GET'], maxBody: 1024 * 1024 }],
  }
  assert.notEqual(normalizeDeclaration(withDefaults).digest, 'dc490b9ea6eed005')
  const onlyMethods = {
    ...legacy,
    routes: [...legacy.routes, { path: '/panel/extra', scope: 'session', methods: ['GET'] }],
  }
  assert.notEqual(normalizeDeclaration(onlyMethods).digest, normalizeDeclaration(legacy).digest)
  // Method ORDER does not move the digest (sorted at normalization).
  const reordered = normalizeDeclaration({
    ...legacy,
    routes: [...legacy.routes, { path: '/panel/extra', scope: 'session', methods: ['POST', 'GET'] }],
  })
  const ordered = normalizeDeclaration({
    ...legacy,
    routes: [...legacy.routes, { path: '/panel/extra', scope: 'session', methods: ['GET', 'POST'] }],
  })
  assert.equal(reordered.digest, ordered.digest)
})

function registryWithWarnings() {
  const warnings = []
  const registry = createBridgeRegistry({ warn: (message) => warnings.push(message) })
  return { registry, warnings }
}

test('the registry registers, gets and lists sorted; an illegal declaration throws through and never registers', () => {
  const { registry } = registryWithWarnings()
  assert.deepEqual(registry.list(), [])
  assert.equal(registry.get('nope'), undefined)

  const disposeB = registry.register({ ...DECL, plugin: 'b-plugin' })
  const disposeA = registry.register({ ...DECL, plugin: 'a-plugin' })
  assert.equal(typeof disposeB, 'function')
  assert.deepEqual(registry.list().map((d) => d.plugin), ['a-plugin', 'b-plugin'], 'list() is sorted by plugin')
  assert.equal(registry.get('b-plugin').version, '1.2.3')

  assert.throws(() => registry.register({ ...DECL, plugin: 'UPPER' }), /plugin/, 'the normalize error passes through')
  assert.equal(registry.get('UPPER'), undefined, 'nothing was registered for the rejected declaration')
  assert.deepEqual(registry.list().map((d) => d.plugin), ['a-plugin', 'b-plugin'], 'the rejection changed nothing')

  disposeA()
  disposeB()
  assert.deepEqual(registry.list(), [])
})

test('a same-plugin registration replaces the earlier one, warns once, and the STALE dispose is a no-op', () => {
  const { registry, warnings } = registryWithWarnings()
  const changes = []
  const off = registry.onChange(() => changes.push('change'))

  const stale = registry.register({ ...DECL, version: '1.0.0' })
  const fresh = registry.register({ ...DECL, version: '2.0.0' })
  assert.equal(registry.get('task-panel').version, '2.0.0', 'the newer declaration is live')
  assert.deepEqual(warnings, ['plugin "task-panel" re-registered its bridge declaration; the earlier one was replaced'])

  assert.equal(changes.length, 2, 'register fired onChange on both registrations')

  stale() // must NOT remove the replacement
  assert.equal(registry.get('task-panel').version, '2.0.0', 'the stale dispose removed nothing')
  assert.equal(changes.length, 2, 'and fired no onChange')

  fresh()
  assert.equal(registry.get('task-panel'), undefined, 'the live dispose removed its own registration')
  assert.equal(changes.length, 3, 'and fired onChange once')
  off()
})

test('disposing is idempotent and per-plugin; onChange unsubscribe works; a throwing listener never breaks register', () => {
  const { registry, warnings } = registryWithWarnings()
  const changes = []
  const off = registry.onChange(() => changes.push(1))
  const dispose = registry.register(DECL)
  assert.equal(changes.length, 1, 'register fired onChange once')
  dispose()
  dispose()
  assert.equal(changes.length, 2, 'dispose fired onChange exactly once — the repeat fired nothing')

  const d1 = registry.register({ ...DECL, plugin: 'one' })
  const d2 = registry.register({ ...DECL, plugin: 'two' })
  d1()
  assert.deepEqual(registry.list().map((d) => d.plugin), ['two'], 'each dispose removes only its own plugin')
  d2()
  off()

  registry.onChange(() => { throw new Error('observer boom') })
  assert.doesNotThrow(() => registry.register(DECL), 'a throwing listener must not fail the register')
  assert.match(warnings[0], /observer boom/)
  assert.equal(registry.get('task-panel')?.plugin, 'task-panel', 'the failing observer did not stop the registration')
  const d = registry.register(DECL)
  assert.doesNotThrow(d, 'nor the removal')
})

/** A server table entry matching DECL exactly (its digest computed for real). */
function matchingEntry(overrides = {}) {
  return { version: DECL.version, digest: normalizeDeclaration(DECL).digest, serverScopeConsent: true, ...overrides }
}

test('compareBridges: offline wins over everything, and no serverVersion is reported', () => {
  const local = [normalizeDeclaration(DECL)]
  const statuses = compareBridges(local, { 'task-panel': matchingEntry() }, false)
  assert.deepEqual(statuses, [{ plugin: 'task-panel', bridged: false, reason: 'offline', localVersion: '1.2.3' }])
  assert.equal(statuses[0].serverVersion, undefined)
  // Even a server that predates everything stays "offline" while offline.
  assert.deepEqual(compareBridges(local, undefined, false)[0].reason, 'offline')
})

test('compareBridges: an undefined server table means a server too old for plugins', () => {
  const statuses = compareBridges([normalizeDeclaration(DECL)], undefined, true)
  assert.deepEqual(statuses, [{ plugin: 'task-panel', bridged: false, reason: 'server-too-old', localVersion: '1.2.3' }])
})

test('compareBridges: a plugin the server never heard of is not-on-server', () => {
  const statuses = compareBridges([normalizeDeclaration(DECL)], {}, true)
  assert.equal(statuses[0].reason, 'not-on-server')
  assert.equal(statuses[0].serverVersion, undefined)
})

test('compareBridges: a version difference is version-mismatch, with the server version reported', () => {
  const statuses = compareBridges([normalizeDeclaration(DECL)], { 'task-panel': matchingEntry({ version: '9.9.9' }) }, true)
  assert.deepEqual(statuses, [{
    plugin: 'task-panel', bridged: false, reason: 'version-mismatch', localVersion: '1.2.3', serverVersion: '9.9.9',
  }])
})

test('compareBridges: same version, different declaration is declaration-mismatch', () => {
  const local = normalizeDeclaration({ ...DECL, routes: [{ path: '/panel/tasks', scope: 'session' }, { path: '/panel/elsewhere', scope: 'server' }] })
  const statuses = compareBridges([local], { 'task-panel': matchingEntry() }, true)
  assert.equal(statuses[0].reason, 'declaration-mismatch')
  assert.equal(statuses[0].serverVersion, DECL.version, 'version agreed, so it rides along')
})

test('compareBridges: a server-scope route without consent stays home; absent consent reads as NO', () => {
  const local = normalizeDeclaration(DECL) // carries one scope:'server' route
  for (const consent of [false, undefined]) {
    const entry = matchingEntry()
    if (consent === undefined) delete entry.serverScopeConsent
    else entry.serverScopeConsent = consent
    const statuses = compareBridges([local], { 'task-panel': entry }, true)
    assert.equal(statuses[0].reason, 'consent-off', `serverScopeConsent ${JSON.stringify(consent)} means not consented`)
    assert.equal(statuses[0].bridged, false)
  }
})

test('compareBridges: session-only routes bridge WITHOUT consent; everything matching bridges', () => {
  const sessionOnly = normalizeDeclaration({ plugin: 'task-panel', version: '1.2.3', routes: [{ path: '/panel/tasks', scope: 'session' }] })
  const bridged = compareBridges([sessionOnly], { 'task-panel': matchingEntry({ digest: sessionOnly.digest, serverScopeConsent: false }) }, true)
  assert.deepEqual(bridged, [{
    plugin: 'task-panel', bridged: true, localVersion: '1.2.3', serverVersion: '1.2.3',
  }])
  assert.equal(bridged[0].reason, undefined, 'a bridged plugin carries no reason')

  const full = compareBridges([normalizeDeclaration(DECL)], { 'task-panel': matchingEntry() }, true)
  assert.equal(full[0].bridged, true)
  assert.equal(full[0].serverVersion, '1.2.3')
})

test('compareBridges: one status per local declaration, in order, each judged on its own', () => {
  const local = [
    normalizeDeclaration({ plugin: 'a-bridged', version: '1', routes: [{ path: '/a', scope: 'session' }] }),
    normalizeDeclaration({ plugin: 'b-stale', version: '1', routes: [{ path: '/b', scope: 'session' }] }),
    normalizeDeclaration({ plugin: 'c-unknown', version: '1', routes: [{ path: '/c', scope: 'session' }] }),
  ]
  const server = {
    'a-bridged': matchingEntry({ version: '1', digest: local[0].digest }),
    'b-stale': matchingEntry({ version: '0', digest: local[1].digest }),
  }
  const statuses = compareBridges(local, server, true)
  assert.deepEqual(
    statuses.map((s) => [s.plugin, s.reason ?? 'bridged']),
    [['a-bridged', 'bridged'], ['b-stale', 'version-mismatch'], ['c-unknown', 'not-on-server']],
  )
})

test('a 2.2-era declaration (methods/maxBody/upgrade) hashes EXACTLY as its hand-written canonical JSON says', () => {
  const era22 = {
    plugin: 'side-panel',
    version: '2.0.0',
    routes: [
      { path: '/side/notes', scope: 'session', methods: ['GET', 'POST'], maxBody: 2097152 },
      { path: '/side/ws', scope: 'session', upgrade: true },
    ],
  }
  const canonical =
    '{"plugin":"side-panel","version":"2.0.0","routes":[' +
    '{"path":"/side/notes","scope":"session","sessionParam":"sessionId","stream":false,"methods":["GET","POST"],"maxBody":2097152},' +
    '{"path":"/side/ws","scope":"session","sessionParam":"sessionId","stream":false,"upgrade":true}]}'
  assert.equal(normalizeDeclaration(era22).digest, digestOfCanonical(canonical))
})

test('a v2 declaration (all four new fields explicit) hashes EXACTLY as its hand-written canonical JSON says', () => {
  const v2 = {
    plugin: 'notes-bridge',
    version: '3.0.0',
    routes: [
      { path: '/notes/body', scope: 'server', deny: true, rewriteIds: true, locator: { in: 'json-body', fields: ['sessionId'] } },
      { path: '/notes/seg', scope: 'session', prefix: true, locator: { in: 'path-segment', index: 0 } },
    ],
  }
  const canonical =
    '{"plugin":"notes-bridge","version":"3.0.0","routes":[' +
    '{"path":"/notes/body","scope":"server","sessionParam":"sessionId","stream":false,"locator":{"in":"json-body","fields":["sessionId"]},"deny":true,"rewriteIds":true},' +
    '{"path":"/notes/seg","scope":"session","sessionParam":"sessionId","stream":false,"locator":{"in":"path-segment","index":0},"prefix":true}]}'
  assert.equal(normalizeDeclaration(v2).digest, digestOfCanonical(canonical))
})

test('locator accepts its three shapes and stores them verbatim', () => {
  const shapes = [
    { in: 'query', name: 'sid' },
    { in: 'path-segment', index: 0 },
    { in: 'json-body', fields: ['sessionId', 'teamId'] },
  ]
  for (const locator of shapes) {
    const normalized = normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', prefix: true, locator }] })
    assert.deepEqual(normalized.routes[0].locator, locator)
    assert.deepEqual(routeLocatorOf(normalized.routes[0]), locator)
  }
})

test('locator rejects illegal shapes, naming the field', () => {
  const cases = [
    ['not an object', 'x'],
    ['not an object', 42],
    ['unknown in', { in: 'header', name: 'sid' }],
    ['in missing', { name: 'sid' }],
    ['query without a name', { in: 'query' }],
    ['query with an illegal name', { in: 'query', name: '1abc' }],
    ['query with a non-string name', { in: 'query', name: 7 }],
    ['path-segment without an index', { in: 'path-segment' }],
    ['path-segment with a negative index', { in: 'path-segment', index: -1 }],
    ['path-segment with a fractional index', { in: 'path-segment', index: 1.5 }],
    ['json-body without fields', { in: 'json-body' }],
    ['json-body with empty fields', { in: 'json-body', fields: [] }],
    ['json-body with a non-string field', { in: 'json-body', fields: ['ok', 3] }],
    ['json-body with an empty-string field', { in: 'json-body', fields: [''] }],
  ]
  for (const [why, locator] of cases) {
    assert.throws(
      () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', locator }] }),
      /locator/,
      `locator: ${why} must be refused`,
    )
  }
})

test('prefix and deny accept only true; rewriteIds accepts true or { fields }, and refuse anything else, naming the field', () => {
  const fields = ['prefix', 'deny', 'rewriteIds']
  for (const field of fields) {
    const ok = normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', [field]: true }] })
    assert.equal(ok.routes[0][field], true, `${field}: true is kept`)
    for (const bad of [false, 'yes', 1, null]) {
      assert.throws(
        () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', [field]: bad }] }),
        new RegExp(field),
        `${field}: ${JSON.stringify(bad)} must be refused`,
      )
    }
  }
})

test('the typo guard still fires on misspelled new fields', () => {
  assert.throws(() => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', locater: { in: 'query', name: 'sid' } }] }), /locater/)
  assert.throws(() => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', prefixes: true }] }), /prefixes/)
  assert.throws(() => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', rewrite: true }] }), /rewrite/)
})

test('locator and sessionParam cannot coexist', () => {
  assert.throws(
    () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', sessionParam: 'sid', locator: { in: 'query', name: 'sid' } }] }),
    /locator.*sessionParam|sessionParam.*locator/,
  )
})

test('a path-segment locator requires prefix: true', () => {
  assert.throws(
    () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', locator: { in: 'path-segment', index: 0 } }] }),
    /locator.*prefix|prefix.*locator/,
  )
  const ok = normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', prefix: true, locator: { in: 'path-segment', index: 0 } }] })
  assert.equal(routePrefixOf(ok.routes[0]), true)
})

test('prefix and upgrade cannot combine — refused until a need shows up', () => {
  assert.throws(
    () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', upgrade: true, prefix: true }] }),
    /left for when a need shows up/,
  )
})

test('rewriteIds cannot ride a stream route', () => {
  assert.throws(
    () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', stream: true, rewriteIds: true }] }),
    /rewriteIds.*stream|stream.*rewriteIds/,
  )
  assert.doesNotThrow(() => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', stream: true }] }))
})

test('each v2 field, when explicit, changes the digest — and locator differs from its sessionParam twin', () => {
  const base = normalizeDeclaration(DECL).digest
  const variants = {
    locator: { ...DECL, routes: [{ path: '/panel/tasks', scope: 'session', locator: { in: 'query', name: 'sessionId' } }] },
    prefix: { ...DECL, routes: [{ path: '/panel/tasks', scope: 'session', prefix: true }] },
    deny: { ...DECL, routes: [{ path: '/panel/tasks', scope: 'session', deny: true }] },
    rewriteIds: { ...DECL, routes: [{ path: '/panel/tasks', scope: 'session', rewriteIds: true }] },
  }
  for (const [what, variant] of Object.entries(variants)) {
    assert.notEqual(normalizeDeclaration(variant).digest, base, `an explicit ${what} must enter the digest`)
  }
  const twin = normalizeDeclaration({ ...DECL, routes: [{ path: '/panel/tasks', scope: 'session', sessionParam: 'sessionId' }] })
  assert.deepEqual(routeLocatorOf(normalizeDeclaration(variants.locator).routes[0]), routeLocatorOf(twin.routes[0]))
  assert.notEqual(normalizeDeclaration(variants.locator).digest, twin.digest)
})

test('MAX_ROUTE_BODY_BYTES is the upload limit, re-exported under the bridge name', () => {
  assert.equal(MAX_ROUTE_BODY_BYTES, MAX_UPLOAD_BYTES)
  assert.equal(MAX_ROUTE_BODY_BYTES, 524288000)
})

test('maxBody admits just under and exactly at the ceiling, refuses one byte over', () => {
  const under = normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', maxBody: 499 * 1024 * 1024 }] })
  assert.equal(under.routes[0].maxBody, 499 * 1024 * 1024)
  const exact = normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', maxBody: 500 * 1024 * 1024 }] })
  assert.equal(exact.routes[0].maxBody, 500 * 1024 * 1024)
  assert.equal(routeMaxBodyOf(exact.routes[0]), 500 * 1024 * 1024)
  assert.throws(
    () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', maxBody: 500 * 1024 * 1024 + 1 }] }),
    /maxBody/,
  )
})

test('routeLocatorOf defaults to the query-parameter convention; the boolean readers default to false', () => {
  const bare = normalizeDeclaration(DECL).routes[0]
  assert.deepEqual(routeLocatorOf(bare), { in: 'query', name: 'sessionId' })
  assert.equal(routePrefixOf(bare), false)
  assert.equal(routeDeniesRemoteOf(bare), false)
  assert.equal(routeRewritesIdsOf(bare), false)
  assert.equal(bare.locator, undefined)
  assert.equal(bare.prefix, undefined)
  assert.equal(bare.deny, undefined)
  assert.equal(bare.rewriteIds, undefined)

  const custom = normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', sessionParam: 'sid' }] }).routes[0]
  assert.deepEqual(routeLocatorOf(custom), { in: 'query', name: 'sid' })
})

test('PB-25a: a rewriteIds fields declaration hashes EXACTLY as its hand-written canonical JSON says', () => {
  const decl = {
    plugin: 'creator',
    version: '4.0.0',
    routes: [
      { path: '/c/create', scope: 'session', rewriteIds: { fields: ['value.childId', 'meta.parentId'] } },
      { path: '/c/echo', scope: 'session', rewriteIds: true },
    ],
  }
  const canonical =
    '{"plugin":"creator","version":"4.0.0","routes":[' +
    '{"path":"/c/create","scope":"session","sessionParam":"sessionId","stream":false,"rewriteIds":{"fields":["value.childId","meta.parentId"]}},' +
    '{"path":"/c/echo","scope":"session","sessionParam":"sessionId","stream":false,"rewriteIds":true}]}'
  assert.equal(normalizeDeclaration(decl).digest, digestOfCanonical(canonical))
})

test('PB-25a: true and { fields } are different declarations — different digests, both enabling the reader', () => {
  const bool = normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', rewriteIds: true }] })
  const fields = normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', rewriteIds: { fields: ['value.childId'] } }] })
  assert.notEqual(bool.digest, fields.digest)
  assert.equal(routeRewritesIdsOf(bool.routes[0]), true)
  assert.equal(routeRewritesIdsOf(fields.routes[0]), true, 'both forms enable the rewrite')
})

test('PB-25a: the fields form — legal shapes stored verbatim, illegal shapes refused naming the field', () => {
  const ok = normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', rewriteIds: { fields: ['value.childId', 'top', 'a-b_C0'] } }] })
  assert.deepEqual(ok.routes[0].rewriteIds, { fields: ['value.childId', 'top', 'a-b_C0'] })
  assert.deepEqual([...routeRewriteFieldsOf(ok.routes[0])], ['value.childId', 'top', 'a-b_C0'])
  const bool = normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', rewriteIds: true }] }).routes[0]
  assert.equal(routeRewriteFieldsOf(bool), undefined)
  assert.equal(routeRewriteFieldsOf(normalizeDeclaration(DECL).routes[0]), undefined)

  const bad = [
    ['empty fields array', { fields: [] }],
    ['fields missing', {}],
    ['fields not an array', { fields: 'value.childId' }],
    ['non-string entry', { fields: ['ok', 3] }],
    ['empty entry', { fields: [''] }],
    ['empty middle segment', { fields: ['a..b'] }],
    ['leading dot', { fields: ['.a'] }],
    ['trailing dot', { fields: ['a.'] }],
    ['space in segment', { fields: ['value.child id'] }],
    ['wildcard segment', { fields: ['value.*'] }],
    ['bracket index syntax', { fields: ['items[0]'] }],
    ['numeric segment (array index)', { fields: ['items.0.id'] }],
    ['unknown object key', { fields: ['ok'], extra: 1 }],
  ]
  for (const [why, rewriteIds] of bad) {
    assert.throws(
      () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', rewriteIds }] }),
      /rewriteIds/,
      `rewriteIds fields: ${why} must be refused`,
    )
  }
})

test('PB-25a: the fields form cannot ride a stream route either', () => {
  assert.throws(
    () => normalizeDeclaration({ ...DECL, routes: [{ path: '/x', scope: 'session', stream: true, rewriteIds: { fields: ['a.b'] } }] }),
    /rewriteIds.*stream|stream.*rewriteIds/,
  )
})

test('Unit 1B: mapBridgeRefusalToTelemetryCode maps refusal strings to bounded telemetry error codes', () => {
  const { mapBridgeRefusalToTelemetryCode } = require('../lib/telemetry/bridge-refusal.js')
  const { ADAPTERS } = require('../lib/adapters/index.js')
  const coreCases = [
    ['not-consented', 'bridge_not_consented'],
    ['consent-denied', 'bridge_not_consented'],
    ['consent-off', 'bridge_not_consented'],
    ['disabled', 'bridge_not_consented'],
    ['version-mismatch', 'bridge_version_mismatch'],
    ['unlisted-version', 'bridge_version_mismatch'],
    ['surface-mismatch', 'bridge_version_mismatch'],
    ['declaration-mismatch', 'bridge_version_mismatch'],
    ['plugin-mismatch', 'bridge_version_mismatch'],
    ['incompatible', 'bridge_version_mismatch'],
    ['server-too-old', 'bridge_version_mismatch'],
    ['not-on-server', 'bridge_not_on_server'],
    ['not-installed', 'bridge_not_on_server'],
    ['plugin-absent', 'bridge_not_on_server'],
    ['plugin-unknown', 'bridge_not_on_server'],
    ['route-denied', 'bridge_route_denied'],
    ['method-not-bridged', 'bridge_route_denied'],
    ['route-undeclared', 'bridge_route_denied'],
    ['method-undeclared', 'bridge_route_denied'],
    ['adapter-method-unknown', 'bridge_route_denied'],
    ['offline', 'bridge_offline'],
    ['disconnected', 'bridge_offline'],
    ['aborted', 'bridge_offline'],
    ['remote-open-unsupported', 'bridge_refused'],
    ['remote-clues-unsupported', 'bridge_refused'],
    ['some-unknown-reason', 'bridge_refused'],
    ['toString', 'bridge_refused'],
  ]
  for (const [reason, expected] of coreCases) {
    assert.equal(mapBridgeRefusalToTelemetryCode(reason), expected, `core reason ${reason}`)
  }

  // Adapter-supplied refusalTelemetry mappings resolve adapter-specific reasons
  // while preserving core precedence, prototype-key safety, and unknown fallback.
  const adapterMappings = Object.assign(Object.create(null), ...ADAPTERS.map((a) => a.refusalTelemetry ?? {}))
  assert.equal(mapBridgeRefusalToTelemetryCode('remote-open-unsupported', adapterMappings), 'bridge_route_denied')
  assert.equal(mapBridgeRefusalToTelemetryCode('remote-clues-unsupported', adapterMappings), 'bridge_route_denied')
  assert.equal(mapBridgeRefusalToTelemetryCode('some-unknown-reason', adapterMappings), 'bridge_refused')
  assert.equal(mapBridgeRefusalToTelemetryCode('toString', { custom: 'bridge_route_denied' }), 'bridge_refused')
  assert.equal(mapBridgeRefusalToTelemetryCode('constructor', { custom: 'bridge_route_denied' }), 'bridge_refused')
  assert.equal(mapBridgeRefusalToTelemetryCode('offline', { offline: 'bridge_route_denied' }), 'bridge_offline', 'core rules win over extraMappings')
  assert.equal(mapBridgeRefusalToTelemetryCode('custom', { custom: 'not_a_real_code' }), 'bridge_refused', 'invalid extra code falls back to bridge_refused')
  const ownReserved = {
    ['__proto__']: 'bridge_route_denied',
    constructor: 'bridge_route_denied',
    prototype: 'bridge_route_denied',
  }
  for (const reason of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(mapBridgeRefusalToTelemetryCode(reason, ownReserved), 'bridge_refused', `own ${reason} falls back`)
    assert.equal(
      mapBridgeRefusalToTelemetryCode(reason, new Map([[reason, 'bridge_route_denied']])),
      'bridge_refused',
      `Map ${reason} falls back`,
    )
  }
})

test('Unit 1B: WS upgrade refusals throttle telemetry per (plugin, reason) while keeping 503 and diagnostics accurate', async (t) => {
  const net = require('node:net')
  const { installPluginRouteIntercept } = require('../lib/plugin-route-intercept.js')
  const { startFakeHost, startFakeRelay, fakeRelayClient } = require('./helpers/plugin-bridge-harness.cjs')

  const sendUpgrade = (port, pathWithQuery) =>
    new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1')
      const chunks = []
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error(`upgrade timed out for ${pathWithQuery}`))
      }, 3000)
      socket.on('connect', () => {
        socket.write(
          `GET ${pathWithQuery} HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${port}\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
            `Sec-WebSocket-Version: 13\r\n` +
            `\r\n`,
        )
      })
      socket.on('data', (chunk) => chunks.push(chunk))
      socket.on('close', () => {
        clearTimeout(timer)
        resolve(Buffer.concat(chunks).toString('utf8'))
      })
      socket.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })

  const host = await startFakeHost({ localWs: 0 }, (raw, hits) => {
    raw.upgrades.set('/sidebar/ws/fs-watch', {
      path: '/sidebar/ws/fs-watch',
      handler: () => { hits.localWs += 1 },
    })
    raw.upgrades.set('/other/ws/watch', {
      path: '/other/ws/watch',
      handler: () => { hits.localWs += 1 },
    })
  })
  host.registerLocalPlugin()
  const relay = await startFakeRelay()
  const registry = createBridgeRegistry()
  registry.register({
    plugin: 'dsh-better-sidebar',
    version: '1.0.0',
    routes: [{ path: '/sidebar/ws/fs-watch', scope: 'session', upgrade: true }],
  })
  registry.register({
    plugin: 'other-plugin',
    version: '1.0.0',
    routes: [{ path: '/other/ws/watch', scope: 'session', upgrade: true }],
  })

  let fakeNow = 10_000_000
  const telemetryReasons = []
  const handle = installPluginRouteIntercept({
    webServer: host.raw,
    registry,
    relay: fakeRelayClient(relay.__port),
    getServerId: () => 'abcd1234',
    getStatus: () => [
      { plugin: 'dsh-better-sidebar', bridged: false, reason: 'consent-off', localVersion: '1.0.0' },
      { plugin: 'other-plugin', bridged: false, reason: 'consent-off', localVersion: '1.0.0' },
    ],
    now: () => fakeNow,
    refusalTelemetryWindowMs: 5 * 60_000,
    onTelemetryRefusal: (reason) => telemetryReasons.push(reason),
  })
  t.after(async () => {
    handle.uninstall()
    await relay.stop()
    await host.stop()
  })

  const virtual = 'zr~abcd1234~session-1'
  for (let i = 0; i < 6; i += 1) {
    fakeNow += 1_000
    const raw = await sendUpgrade(host.port, `/sidebar/ws/fs-watch?sessionId=${encodeURIComponent(virtual)}`)
    assert.match(raw, /^HTTP\/1\.1 503 Service Unavailable/)
    assert.match(raw, /x-zen-remote: unbridged/i)
  }
  assert.equal(telemetryReasons.length, 1, 'repeated WS refusals throttle to 1 telemetry callback per window')
  assert.equal(handle.diagnostics().refused, 6, 'local diagnostics still count every refusal')
  assert.equal(handle.diagnostics().refusalsByReason['consent-off'], 6)
  assert.equal(handle.diagnostics().recentFailures.length, 6)

  // Different plugin with same reason uses its own (plugin, reason) bucket
  const otherRaw = await sendUpgrade(host.port, `/other/ws/watch?sessionId=${encodeURIComponent(virtual)}`)
  assert.match(otherRaw, /^HTTP\/1\.1 503 Service Unavailable/)
  assert.equal(telemetryReasons.length, 2, 'other plugin emits independently')

  // Advancing past 5-minute window permits next telemetry report for first plugin
  fakeNow += 5 * 60_000 + 1
  const afterWindow = await sendUpgrade(host.port, `/sidebar/ws/fs-watch?sessionId=${encodeURIComponent(virtual)}`)
  assert.match(afterWindow, /^HTTP\/1\.1 503 Service Unavailable/)
  assert.equal(telemetryReasons.length, 3)
  assert.equal(handle.diagnostics().refused, 8)
  assert.equal(host.hits.localWs, 0)
})

test('Unit 1B: confirmed-unbridged remote /sidebar/ws/* circuit-breaker skips network without breaking bridged or local WS', async () => {
  const { shouldBlockRemoteWebSocket, installRemoteWebSocketGuard } = await import(
    '../src/client/remote-fetch.ts?' + Math.random()
  )
  const { isSidebarWsPath } = await import('../src/client/adapter-rules/dsh-better-sidebar.ts')
  const baseHref = 'https://dsh.test/'

  assert.equal(
    shouldBlockRemoteWebSocket('/sidebar/ws/fs-watch?sessionId=zr~a~b', baseHref, {
      isRemoteSession: false,
      remoteStatusReady: true,
      bridged: false,
    }, isSidebarWsPath),
    false,
    'local sessions never short-circuit',
  )
  assert.equal(
    shouldBlockRemoteWebSocket('/sidebar/ws/fs-watch?sessionId=zr~a~b', baseHref, {
      isRemoteSession: true,
      remoteStatusReady: false,
      bridged: false,
    }, isSidebarWsPath),
    false,
    'startup race before remoteStatusReady never drops bridged WS',
  )
  assert.equal(
    shouldBlockRemoteWebSocket('/sidebar/ws/fs-watch?sessionId=zr~a~b', baseHref, {
      isRemoteSession: true,
      remoteStatusReady: true,
      bridged: true,
    }, isSidebarWsPath),
    false,
    'genuinely bridged remote sessions keep real WebSocket',
  )
  assert.equal(
    shouldBlockRemoteWebSocket('wss://dsh.test/panel/ws?sessionId=zr~a~b', baseHref, {
      isRemoteSession: true,
      remoteStatusReady: true,
      bridged: false,
    }, isSidebarWsPath),
    false,
    'non-sidebar WS routes are not intercepted',
  )
  assert.equal(
    shouldBlockRemoteWebSocket('wss://other.test/sidebar/ws/fs-watch', baseHref, {
      isRemoteSession: true,
      remoteStatusReady: true,
      bridged: false,
    }, isSidebarWsPath),
    false,
    'cross-origin URLs are not intercepted',
  )
  assert.equal(
    shouldBlockRemoteWebSocket('wss://dsh.test/sidebar/ws/fs-watch?sessionId=zr~a~b', baseHref, {
      isRemoteSession: true,
      remoteStatusReady: true,
      bridged: false,
    }, isSidebarWsPath),
    true,
    'confirmed-unbridged same-origin /sidebar/ws/* short-circuits',
  )

  const constructedUrls = []
  class FakeWebSocket extends EventTarget {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    constructor(url) {
      super()
      this.url = String(url)
      constructedUrls.push(this.url)
    }
  }
  let state = { isRemoteSession: true, remoteStatusReady: true, bridged: false }
  const host = {
    WebSocket: FakeWebSocket,
    location: { href: 'http://127.0.0.1:3080/' },
  }
  const uninstall = installRemoteWebSocketGuard(host, {
    matchPath: isSidebarWsPath,
    getState: () => state,
  })

  assert.equal(host.WebSocket.CONNECTING, 0)
  assert.equal(host.WebSocket.OPEN, 1)
  assert.equal(host.WebSocket.CLOSING, 2)
  assert.equal(host.WebSocket.CLOSED, 3)

  // Confirmed unbridged remote /sidebar/ws/* must short-circuit cleanly and fire error + close
  const blocked = new host.WebSocket('ws://127.0.0.1:3080/sidebar/ws/fs-watch?sessionId=zr~s~1')
  assert.equal(constructedUrls.length, 0, 'blocked WS must not open underlying socket')
  const events = []
  blocked.addEventListener('error', () => events.push('error-listener'))
  blocked.onerror = () => events.push('onerror')
  await new Promise((resolve) => {
    blocked.addEventListener('close', () => {
      events.push('close-listener')
    })
    blocked.onclose = () => {
      events.push('onclose')
      resolve()
    }
  })
  assert.equal(blocked.readyState, 3)
  assert.deepEqual(events, ['error-listener', 'onerror', 'close-listener', 'onclose'])

  // Switching to bridged allows real WebSocket construction
  state = { isRemoteSession: true, remoteStatusReady: true, bridged: true }
  const live = new host.WebSocket(new URL('ws://127.0.0.1:3080/sidebar/ws/agent-opens?sessionId=zr~s~1'))
  assert.equal(constructedUrls.length, 1)
  assert.equal(live instanceof FakeWebSocket, true)

  uninstall()
  assert.equal(host.WebSocket, FakeWebSocket)

  // A-P2-8: Electron streamBaseUrl, subpath reverse proxy, and explicit local session exemption
  assert.equal(
    shouldBlockRemoteWebSocket('wss://dsh.test/proxy/3080/sidebar/ws/fs-watch?sessionId=zr~a~b', 'https://dsh.test/proxy/3080/', {
      isRemoteSession: true,
      remoteStatusReady: true,
      bridged: false,
    }, isSidebarWsPath),
    true,
    'subpath reverse proxy prefix must strip cleanly before matching sidebar WS path',
  )
  assert.equal(
    shouldBlockRemoteWebSocket('ws://127.0.0.1:3080/sidebar/ws/fs-watch?sessionId=local-1', 'http://127.0.0.1:3080/', {
      isRemoteSession: true,
      remoteStatusReady: true,
      bridged: false,
      classifySession: (sid) => ({ isRemote: sid.startsWith('zr~'), bridged: false }),
    }, isSidebarWsPath),
    false,
    'explicit local sessionId must pass through even while active session is unbridged remote',
  )

  const electronConstructed = []
  class ElectronFakeWs extends FakeWebSocket {
    constructor(url) {
      super(url)
      electronConstructed.push(this.url)
    }
  }
  const electronHost = {
    WebSocket: ElectronFakeWs,
    location: { href: 'dsh-app://app/' },
    __DSH_TRANSPORT__: { streamBaseUrl: 'http://127.0.0.1:3080' },
  }
  const uninstallElectron = installRemoteWebSocketGuard(electronHost, {
    matchPath: isSidebarWsPath,
    getState: () => ({
      isRemoteSession: true,
      remoteStatusReady: true,
      bridged: false,
      classifySession: (sid) => ({ isRemote: sid.startsWith('zr~'), bridged: false }),
    }),
  })
  new electronHost.WebSocket('ws://127.0.0.1:3080/sidebar/ws/fs-watch?sessionId=zr~a~b')
  assert.equal(electronConstructed.length, 0, 'Electron streamBaseUrl blocks unbridged remote WS')
  new electronHost.WebSocket('ws://127.0.0.1:3080/sidebar/ws/fs-watch?sessionId=local-2')
  assert.equal(electronConstructed.length, 1, 'Electron streamBaseUrl allows explicit local session WS')
  uninstallElectron()
})

test('matchPluginIdentity & compareBridges: multi-digest patch-drift and backend-identical matching fail closed elsewhere', () => {
  const { matchPluginIdentity } = require('../lib/plugin-bridge.js')
  const ROUTE_A = '1111111111111111'
  const ROUTE_B = '2222222222222222'
  const SURF_34 = '7614a30a431915da'
  const SURF_36 = '2a00a0507b8e4e25'
  const SURF_30 = '394de9f588d37092'
  const BACK_34 = '21af913e2c25be70'
  const BACK_34_PATCH = 'aaaaaaaaaaaaaaaa'
  const BACK_30 = '6d11bd8f21cb60c0'
  const BACK_31 = '356b5012e7c4a4df'
  const BACK_36 = '4f3a0c489f227138'

  const makeAdaptedDecl = (version, { digest, routeTableDigest = ROUTE_A, surfaceDigest, backendDigest }) => ({
    plugin: 'dsh-better-sidebar',
    version,
    routes: [{ path: '/sidebar/api', scope: 'server', sessionParam: 'sessionId', stream: false, methods: ['POST'], maxBody: undefined, upgrade: undefined }],
    digest,
    adapterCompat: true,
    routeTableDigest,
    ...(surfaceDigest !== undefined ? { surfaceDigest } : {}),
    ...(backendDigest !== undefined ? { backendDigest } : {}),
  })

  const d0340 = makeAdaptedDecl('0.34.0', { digest: '0000000000000340', surfaceDigest: SURF_34, backendDigest: BACK_34 })
  const d0341DiffBack = makeAdaptedDecl('0.34.1', { digest: '0000000000000341', surfaceDigest: SURF_34, backendDigest: BACK_34_PATCH })
  const d0351 = makeAdaptedDecl('0.35.1', { digest: '0000000000000351', surfaceDigest: SURF_34, backendDigest: BACK_34 })
  const d0360 = makeAdaptedDecl('0.36.0', { digest: '0000000000000360', surfaceDigest: SURF_36, backendDigest: BACK_36 })
  const d0301 = makeAdaptedDecl('0.30.1', { digest: '0000000000000301', surfaceDigest: SURF_30, backendDigest: BACK_30 })
  const d0310 = makeAdaptedDecl('0.31.0', { digest: '0000000000000310', surfaceDigest: SURF_30, backendDigest: BACK_31 })

  // Cross-minor backend-identical (0.34.0 <-> 0.35.1) bridges with compatibility + olderSide.
  assert.deepEqual(matchPluginIdentity(d0340, d0351), { ok: true, compatibility: 'backend-identical' })
  const bridgedCrossMinor = compareBridges(
    [d0340],
    {
      'dsh-better-sidebar': {
        version: d0351.version,
        digest: d0351.digest,
        serverScopeConsent: true,
        adapterCompat: true,
        routeTableDigest: d0351.routeTableDigest,
        surfaceDigest: d0351.surfaceDigest,
        backendDigest: d0351.backendDigest,
      },
    },
    true,
  )
  assert.deepEqual(bridgedCrossMinor, [{
    plugin: 'dsh-better-sidebar',
    bridged: true,
    localVersion: '0.34.0',
    serverVersion: '0.35.1',
    compatibility: 'backend-identical',
    olderSide: 'local',
  }])

  // Reverse direction reports olderSide: 'server'.
  const bridgedReverse = compareBridges(
    [d0351],
    {
      'dsh-better-sidebar': {
        version: d0340.version,
        digest: d0340.digest,
        serverScopeConsent: true,
        adapterCompat: true,
        routeTableDigest: d0340.routeTableDigest,
        surfaceDigest: d0340.surfaceDigest,
        backendDigest: d0340.backendDigest,
      },
    },
    true,
  )
  assert.equal(bridgedReverse[0].olderSide, 'server')

  // Consent wall still applies to compatible drift.
  const unconsented = compareBridges(
    [d0340],
    {
      'dsh-better-sidebar': {
        version: d0351.version,
        digest: d0351.digest,
        serverScopeConsent: false,
        adapterCompat: true,
        routeTableDigest: d0351.routeTableDigest,
        surfaceDigest: d0351.surfaceDigest,
        backendDigest: d0351.backendDigest,
      },
    },
    true,
  )
  assert.equal(unconsented[0].bridged, false)
  assert.equal(unconsented[0].reason, 'consent-off')

  // Same major.minor patch-drift bridges even when backendDigest differs.
  assert.deepEqual(matchPluginIdentity(d0340, d0341DiffBack), { ok: true, compatibility: 'patch-drift' })
  const bridgedPatch = compareBridges(
    [d0340],
    {
      'dsh-better-sidebar': {
        version: d0341DiffBack.version,
        digest: d0341DiffBack.digest,
        serverScopeConsent: true,
        adapterCompat: true,
        routeTableDigest: d0341DiffBack.routeTableDigest,
        surfaceDigest: d0341DiffBack.surfaceDigest,
        backendDigest: d0341DiffBack.backendDigest,
      },
    },
    true,
  )
  assert.deepEqual(bridgedPatch, [{
    plugin: 'dsh-better-sidebar',
    bridged: true,
    localVersion: '0.34.0',
    serverVersion: '0.34.1',
    compatibility: 'patch-drift',
    olderSide: 'local',
  }])

  // Wire-changing minor jumps MUST fail closed.
  assert.deepEqual(matchPluginIdentity(d0301, d0310), { ok: false, reason: 'version-mismatch' })
  assert.deepEqual(matchPluginIdentity(d0351, d0360), { ok: false, reason: 'version-mismatch' })
  // Mismatched routeTableDigest fails closed even if backendDigest matches.
  assert.deepEqual(
    matchPluginIdentity(d0340, { ...d0351, routeTableDigest: ROUTE_B }),
    { ok: false, reason: 'version-mismatch' },
  )
  // Missing surfaceDigest on one side when the other defines it fails closed.
  assert.deepEqual(
    matchPluginIdentity(d0340, { ...d0351, surfaceDigest: undefined }),
    { ok: false, reason: 'version-mismatch' },
  )
  // Cooperative plugin (adapterCompat absent) strictly requires exact version + digest.
  const coopLocal = normalizeDeclaration({ ...DECL, version: '1.0.0' })
  const coopRemote = normalizeDeclaration({ ...DECL, version: '1.0.1' })
  assert.deepEqual(
    matchPluginIdentity(coopLocal, {
      ...coopRemote,
      adapterCompat: true,
      routeTableDigest: ROUTE_A,
      surfaceDigest: SURF_34,
      backendDigest: BACK_34,
    }),
    { ok: false, reason: 'version-mismatch' },
  )
  // Older peer (missing adapterCompat) fails closed on drift, keeps exact match shape on exact version.
  assert.deepEqual(
    matchPluginIdentity(d0340, { version: '0.35.1', digest: d0351.digest }),
    { ok: false, reason: 'version-mismatch' },
  )
  const exactOlderPeer = compareBridges(
    [d0340],
    { 'dsh-better-sidebar': { version: '0.34.0', digest: d0340.digest, serverScopeConsent: true } },
    true,
  )
  assert.deepEqual(exactOlderPeer, [{
    plugin: 'dsh-better-sidebar',
    bridged: true,
    localVersion: '0.34.0',
    serverVersion: '0.34.0',
  }])
})
