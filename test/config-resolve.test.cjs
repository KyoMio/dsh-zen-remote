/* dsh-zen-remote · config resolution (src/config.ts → lib/config.js)
 *
 * The four-layer merge contract — env > plugin row > lan-gate.config.json >
 * defaults — with per-layer validation: an illegal value makes its layer
 * transparent instead of erroring, which is what lets a hand-edited row
 * coexist with an old config file. Drives the BUILT lib/config.js, same
 * reason as the other lib-driving tests: src/ uses relative specifiers that
 * Node's strip-only type stripping cannot map. Nothing here touches the real
 * ~/.dsh — readFileConfig is always handed an explicit env object whose
 * DSH_HOME points at a throwaway directory.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const CONFIG_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'config.js')).href
const WRITER_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'cli', 'config-writer.js')).href
const RESTART_FIELDS_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'restart-fields.js')).href
const load = () => import(CONFIG_URL)
const loadWriter = () => import(WRITER_URL)

// T12-fix test isolation: any LAN_GATE_* / DSH_PUSH_* variable exported in
// the developer's shell would leak into every resolveConfig call that reads
// process.env and flip these expectations machine-dependently. Save them all
// and clear before any test runs; restore afterwards (node --test runs this
// file in its own child process, so nothing leaks sideways either).
const SAVED_ENV = {}
test.before(() => {
  for (const key of Object.keys(process.env)) {
    if (/^(?:LAN_GATE|DSH_PUSH)_/.test(key)) {
      SAVED_ENV[key] = process.env[key]
      delete process.env[key]
    }
  }
})
test.after(() => {
  for (const [key, value] of Object.entries(SAVED_ENV)) process.env[key] = value
})

/** One throwaway DSH_HOME passed to readFileConfig explicitly; removed after. */
async function withTempHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-config-'))
  try { return await fn({ DSH_HOME: home }) } finally { fs.rmSync(home, { recursive: true, force: true }) }
}

/** Set one env variable for the duration of `fn`, restoring afterwards. */
async function withEnvVar(name, value, fn) {
  const original = process.env[name]
  process.env[name] = value
  try { return await fn() } finally {
    if (original === undefined) delete process.env[name]
    else process.env[name] = original
  }
}

test('one field set on all four layers resolves env > row > file > default, sources tracked', async () => {
  const { resolveConfig } = await load()
  const row = { port: 4001 }
  const file = { port: 4002 }
  const env = { LAN_GATE_PORT: '4003' }

  assert.equal(resolveConfig(row, file, env).values.port, 4003)
  assert.equal(resolveConfig(row, file, env).sources.port, 'env')
  assert.equal(resolveConfig(row, file, {}).values.port, 4001)
  assert.equal(resolveConfig(row, file, {}).sources.port, 'row')
  assert.equal(resolveConfig({}, file, {}).values.port, 4002)
  assert.equal(resolveConfig({}, file, {}).sources.port, 'file')
  assert.equal(resolveConfig({}, {}, {}).values.port, 3088)
  assert.equal(resolveConfig({}, {}, {}).sources.port, 'default')
})

test('the same precedence holds for a push field with its DSH_PUSH_* variable', async () => {
  const { resolveConfig } = await load()
  assert.equal(resolveConfig({ pushDebounceMs: 5 }, { pushDebounceMs: 6 }, { DSH_PUSH_DEBOUNCE_MS: '7' }).values.pushDebounceMs, 7)
  assert.equal(resolveConfig({ pushDebounceMs: 5 }, { pushDebounceMs: 6 }, {}).values.pushDebounceMs, 5)
  assert.equal(resolveConfig({}, { pushDebounceMs: 6 }, {}).values.pushDebounceMs, 6)
  assert.equal(resolveConfig({}, {}, {}).values.pushDebounceMs, 15000)
})

test('every resolved field carries a source, and the shape covers all keys', async () => {
  const { resolveConfig, DEFAULTS } = await load()
  const { values, sources } = resolveConfig({}, {}, {})
  for (const key of Object.keys(DEFAULTS)) {
    assert.ok(key in values, `values must carry ${key}`)
    assert.ok(sources[key] in { env: 1, row: 1, file: 1, default: 1 }, `sources.${key} must be a layer name`)
  }
})

test('an illegal row value falls through to the file layer', async () => {
  const { resolveConfig } = await load()
  const rescued = resolveConfig({ port: 'abc' }, { port: 4000 }, {})
  assert.equal(rescued.values.port, 4000)
  assert.equal(rescued.sources.port, 'file')

  assert.equal(resolveConfig({ port: 70000 }, { port: 4002 }, {}).values.port, 4002, 'out of band is skipped, not clamped')
  assert.equal(resolveConfig({ port: 4001.5 }, { port: 4002 }, {}).values.port, 4002, 'non-integers are not ports')
  assert.equal(resolveConfig({ port: true }, { port: 4002 }, {}).values.port, 4002, 'booleans are not ports either')
  assert.equal(resolveConfig({ port: 'abc' }, {}, {}).values.port, 3088, 'nothing legal anywhere means default')
  assert.equal(resolveConfig({}, {}, { LAN_GATE_PORT: 'abc' }).values.port, 3088, 'a bad env var behaves the same')
  assert.equal(resolveConfig({}, {}, { LAN_GATE_PORT: '' }).values.port, 3088, 'an empty env var is not a port')
})

test('idleHours accepts only (0, 8760]', async () => {
  const { resolveConfig } = await load()
  assert.equal(resolveConfig({ idleHours: 24 }, {}, {}).values.idleHours, 24)
  assert.equal(resolveConfig({ idleHours: 8760 }, {}, {}).values.idleHours, 8760, 'the upper bound is inclusive')
  for (const bad of [0, -1, 8761, '48', Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(resolveConfig({ idleHours: bad }, {}, {}).values.idleHours, 48, `idleHours ${String(bad)} must fall to default`)
  }
})

test('lang and role only accept their enum members', async () => {
  const { resolveConfig } = await load()
  assert.equal(resolveConfig({ lang: 'fr' }, { lang: 'en' }, {}).values.lang, 'en')
  assert.equal(resolveConfig({ lang: 'fr' }, {}, {}).values.lang, 'auto')
  assert.equal(resolveConfig({ lang: 'zh' }, {}, {}).values.lang, 'zh')
  assert.equal(resolveConfig({}, {}, { LAN_GATE_LANG: 'fr' }).values.lang, 'auto')

  assert.equal(resolveConfig({ role: 'server' }, { role: 'client' }, {}).values.role, 'client', 'an invalid row role can be rescued by the file')
  assert.equal(resolveConfig({ role: 'server' }, {}, {}).values.role, 'host')
  assert.equal(resolveConfig({ role: 'client' }, {}, {}).values.role, 'client')
  assert.equal(resolveConfig({ role: 'peer' }, {}, {}).values.role, 'peer', 'the MS three-value enum accepts peer')
  assert.equal(resolveConfig({ role: 'Peer' }, {}, {}).values.role, 'host', 'peer is exact-match like the others')
  assert.equal(resolveConfig({}, { role: 'peer' }, {}).values.role, 'peer', 'the file layer carries peer too')
})

test('logLevel defaults to info, accepts only its enum members, and reads every layer (peer-resilience T2)', async () => {
  const { resolveConfig } = await load()
  assert.equal(resolveConfig({}, {}, {}).values.logLevel, 'info')
  assert.equal(resolveConfig({}, {}, {}).sources.logLevel, 'default')
  assert.equal(resolveConfig({}, {}, { LAN_GATE_LOG_LEVEL: 'debug' }).values.logLevel, 'debug')
  assert.equal(resolveConfig({}, {}, { LAN_GATE_LOG_LEVEL: 'debug' }).sources.logLevel, 'env')
  assert.equal(resolveConfig({}, {}, { LAN_GATE_LOG_LEVEL: 'trace' }).values.logLevel, 'info', 'an off-enum env falls to default')
  assert.equal(resolveConfig({ logLevel: 'warn' }, {}, {}).values.logLevel, 'warn')
  assert.equal(resolveConfig({ logLevel: 'warn' }, {}, {}).sources.logLevel, 'row')
  assert.equal(resolveConfig({ logLevel: 'verbose' }, { logLevel: 'debug' }, {}).values.logLevel, 'debug', 'an invalid row value is rescued by the file')
  assert.equal(resolveConfig({}, { logLevel: 'warn' }, {}).values.logLevel, 'warn', 'the file layer carries it too')
  assert.equal(resolveConfig({ logLevel: 'trace' }, {}, { LAN_GATE_LOG_LEVEL: 'warn' }).values.logLevel, 'warn', 'env beats a bad row value')
})

test('the T4 removal: no peerDirectMaxRttMs field exists in the resolved surface', async () => {
  const { resolveConfig, DEFAULTS } = await load()
  assert.equal('peerDirectMaxRttMs' in DEFAULTS, false, 'T4 deleted the field — the gateway owns the RTT cap')
  const resolved = resolveConfig({ peerDirectMaxRttMs: 100 }, { peerDirectMaxRttMs: 100 }, { LAN_GATE_PEER_DIRECT_MAX_RTT_MS: '100' })
  assert.equal('peerDirectMaxRttMs' in resolved.values, false, 'stale row/file/env values resolve to nothing')
})

test('servesRole / connectsRole answer the role truth table', async () => {
  const { servesRole, connectsRole } = await load()
  // Serving = the gateway/relay/push halves mount. Dialing = the relay
  // client/pool runs. A peer does BOTH; that is the whole point of the role.
  for (const [role, serves, connects] of [
    ['host', true, false],
    ['client', false, true],
    ['peer', true, true],
  ]) {
    assert.equal(servesRole(role), serves, `servesRole('${role}')`)
    assert.equal(connectsRole(role), connects, `connectsRole('${role}')`)
  }
})

test('non-numeric pushDebounceMs and rateLimit fall to their defaults', async () => {
  const { resolveConfig } = await load()
  assert.equal(resolveConfig({ pushDebounceMs: -1 }, {}, {}).values.pushDebounceMs, 15000)
  assert.equal(resolveConfig({ pushDebounceMs: 'fast' }, {}, {}).values.pushDebounceMs, 15000)
  assert.equal(resolveConfig({ pushDebounceMs: 0 }, {}, {}).values.pushDebounceMs, 0, 'zero is a legal debounce')
  assert.equal(resolveConfig({ rateLimit: 0 }, {}, {}).values.rateLimit, 120, 'rateLimit must be positive')
  assert.equal(resolveConfig({ rateLimit: 30 }, {}, {}).values.rateLimit, 30)
})

test('host and vapidSubject must be non-blank; pushEvents must not be empty', async () => {
  const { resolveConfig } = await load()
  assert.equal(resolveConfig({ host: '' }, {}, {}).values.host, '127.0.0.1')
  assert.equal(resolveConfig({ host: '0.0.0.0' }, {}, {}).values.host, '0.0.0.0')
  assert.equal(resolveConfig({ vapidSubject: '   ' }, {}, {}).values.vapidSubject, 'mailto:support@zen-remote.com')
  assert.equal(resolveConfig({ pushEvents: 'a/b,c/d' }, {}, {}).values.pushEvents, 'a/b,c/d')
  assert.equal(resolveConfig({ pushEvents: '' }, {}, {}).values.pushEvents, 'agent/turn-stopping')
})

test('KMN-39: built-in VAPID subject defaults to a routable support contact', async () => {
  const { DEFAULT_VAPID_SUBJECT, resolveConfig, isRoutableVapidSubject } = await load()
  assert.equal(DEFAULT_VAPID_SUBJECT, 'mailto:support@zen-remote.com')
  assert.equal(isRoutableVapidSubject(DEFAULT_VAPID_SUBJECT), true)
  const fallback = resolveConfig({}, {}, {})
  assert.equal(fallback.values.vapidSubject, DEFAULT_VAPID_SUBJECT)
  assert.equal(fallback.sources.vapidSubject, 'default')
  const explicit = resolveConfig({ vapidSubject: 'mailto:owner@example.com' }, {}, {})
  assert.equal(explicit.values.vapidSubject, 'mailto:owner@example.com')
  assert.equal(explicit.sources.vapidSubject, 'row')
})

test('KMN-39: classifyVapidSubject separates explicit user config from the built-in default', async () => {
  const { classifyVapidSubject, DEFAULT_VAPID_SUBJECT } = await load()
  assert.deepEqual(classifyVapidSubject({
    configured: 'mailto:owner@example.com',
    configuredSource: 'row',
    oauthAuto: 'mailto:oauth@example.com',
    hostedFallback: 'mailto:hosted@example.com',
  }), { status: 'configured', vapidSubject: 'mailto:owner@example.com' })
  assert.deepEqual(classifyVapidSubject({
    configured: DEFAULT_VAPID_SUBJECT,
    configuredSource: 'env',
    oauthAuto: 'mailto:oauth@example.com',
  }), { status: 'configured', vapidSubject: DEFAULT_VAPID_SUBJECT }, 'explicitly setting the default value still beats OAuth')
  assert.deepEqual(classifyVapidSubject({
    configured: DEFAULT_VAPID_SUBJECT,
    configuredSource: 'default',
    oauthAuto: 'mailto:oauth@example.com',
    hostedFallback: 'mailto:hosted@example.com',
  }), { status: 'oauth-auto', vapidSubject: 'mailto:oauth@example.com' })
  assert.deepEqual(classifyVapidSubject({
    configured: DEFAULT_VAPID_SUBJECT,
    configuredSource: 'default',
    hostedFallback: 'mailto:hosted@example.com',
  }), { status: 'hosted-fallback', vapidSubject: 'mailto:hosted@example.com' })
  assert.deepEqual(classifyVapidSubject({
    configured: DEFAULT_VAPID_SUBJECT,
    configuredSource: 'default',
  }), { status: 'configured', vapidSubject: DEFAULT_VAPID_SUBJECT })
  assert.deepEqual(classifyVapidSubject({
    configured: 'mailto:admin@localhost',
    configuredSource: 'row',
  }), { status: 'missing', vapidSubject: DEFAULT_VAPID_SUBJECT })
  assert.deepEqual(classifyVapidSubject({
    configured: 'mailto:admin@localhost',
    configuredSource: 'row',
    oauthAuto: 'mailto:oauth@example.com',
  }), { status: 'oauth-auto', vapidSubject: 'mailto:oauth@example.com' })
  assert.deepEqual(classifyVapidSubject({
    configured: 'mailto:admin@localhost',
    configuredSource: 'row',
    hostedFallback: 'mailto:hosted@example.com',
  }), { status: 'hosted-fallback', vapidSubject: 'mailto:hosted@example.com' })
})

test('boolean fields read true/false plus the historic 1/"1"/0/"0" from row and file', async () => {
  const { resolveConfig } = await load()
  for (const [raw, expected] of [[true, true], [false, false], [1, true], ['1', true], [0, false], ['0', false]]) {
    const viaFile = resolveConfig({}, { pushSummary: raw }, {})
    assert.equal(viaFile.values.pushSummary, expected, `file pushSummary ${JSON.stringify(raw)} must mean ${expected}`)
    assert.equal(viaFile.sources.pushSummary, 'file')
    const viaRow = resolveConfig({ pushTurnEnd: raw }, {}, {})
    assert.equal(viaRow.values.pushTurnEnd, expected, `row pushTurnEnd ${JSON.stringify(raw)} must mean ${expected}`)
  }
  assert.equal(resolveConfig({}, { pushSummary: 'yes' }, {}).values.pushSummary, false, 'anything else falls to default')
  assert.equal(resolveConfig({ autoShareNewSessions: 'false' }, {}, {}).values.autoShareNewSessions, false, 'the string "false" is not a boolean')
  assert.equal(resolveConfig({}, {}, {}).values.pushTool, true, 'pushTool defaults to on')
})

test('pluginBridgeConsent: default {}, a legal name→boolean map passes through row and file', async () => {
  const { resolveConfig } = await load()
  const fallback = resolveConfig({}, {}, {})
  assert.deepEqual(fallback.values.pluginBridgeConsent, {}, 'the default consents to nothing')
  assert.equal(fallback.sources.pluginBridgeConsent, 'default')

  const legal = { '@acme/panel': true, 'other-thing': false }
  const viaRow = resolveConfig({ pluginBridgeConsent: legal }, {}, {})
  assert.deepEqual(viaRow.values.pluginBridgeConsent, legal)
  assert.equal(viaRow.sources.pluginBridgeConsent, 'row')
  const viaFile = resolveConfig({}, { pluginBridgeConsent: legal }, {})
  assert.deepEqual(viaFile.values.pluginBridgeConsent, legal)
  assert.equal(viaFile.sources.pluginBridgeConsent, 'file')
  assert.equal(resolveConfig({ pluginBridgeConsent: legal }, { pluginBridgeConsent: { x: true } }, {}).values.pluginBridgeConsent['@acme/panel'], true, 'row beats file')
})

test('pluginBridgeConsent: an illegal value makes its layer transparent, unlike the scalar booleans there is no 1/"1" leniency', async () => {
  const { resolveConfig } = await load()
  const illegal = ['yes', 42, null, [], { '@acme/panel': 'yes' }, { '@acme/panel': 1 }, { '@acme/panel': null }]
  for (const bad of illegal) {
    const r = resolveConfig({ pluginBridgeConsent: bad }, {}, {})
    assert.deepEqual(r.values.pluginBridgeConsent, {}, `row ${JSON.stringify(bad)} must fall to the default`)
    assert.equal(r.sources.pluginBridgeConsent, 'default')
    assert.equal(resolveConfig({}, { pluginBridgeConsent: bad }, {}).sources.pluginBridgeConsent, 'default', `file ${JSON.stringify(bad)} is just as illegal`)
  }
  // A legal file value still answers when the row wrote junk — the usual
  // per-layer transparency, not a whole-config failure.
  const rescued = resolveConfig({ pluginBridgeConsent: 'nope' }, { pluginBridgeConsent: { '@acme/panel': true } }, {})
  assert.deepEqual(rescued.values.pluginBridgeConsent, { '@acme/panel': true })
  assert.equal(rescued.sources.pluginBridgeConsent, 'file')
})

test('pluginBridgeConsent unwraps the volatile loader reference like every row field', async () => {
  const { resolveConfig, Config } = await load()
  const row = Config({ pluginBridgeConsent: { '@acme/panel': true } })
  const resolved = resolveConfig(row, {}, {})
  assert.deepEqual(resolved.values.pluginBridgeConsent, { '@acme/panel': true })
  assert.equal(resolved.sources.pluginBridgeConsent, 'row')
})

test('env boolean semantics: DSH_PUSH_SUMMARY/TURN_END are 1-gated, DSH_PUSH_TOOL flips off only on 0', async () => {
  const { resolveConfig } = await load()
  await withEnvVar('DSH_PUSH_SUMMARY', '1', async () => {
    const r = resolveConfig({}, {}, process.env)
    assert.equal(r.values.pushSummary, true)
    assert.equal(r.sources.pushSummary, 'env')
  })
  await withEnvVar('DSH_PUSH_SUMMARY', '0', async () => {
    assert.equal(resolveConfig({}, {}, process.env).values.pushSummary, false, 'anything but "1" is off')
  })
  await withEnvVar('DSH_PUSH_TOOL', '0', async () => {
    assert.equal(resolveConfig({}, {}, process.env).values.pushTool, false)
  })
  await withEnvVar('DSH_PUSH_TOOL', '1', async () => {
    assert.equal(resolveConfig({}, {}, process.env).values.pushTool, true)
  })
  await withEnvVar('DSH_PUSH_TURN_END', '1', async () => {
    assert.equal(resolveConfig({}, {}, process.env).values.pushTurnEnd, true)
  })
  // Env beats an opposing file value — that is the whole point of layer 1.
  await withEnvVar('DSH_PUSH_TOOL', '0', async () => {
    assert.equal(resolveConfig({}, { pushTool: true }, process.env).values.pushTool, false)
  })
})

test('pushEnabled defaults on and only DSH_PUSH_ENABLED=0 turns it off; pushSessionName defaults off and only DSH_PUSH_SESSION_NAME=1 turns it on (P55-1)', async () => {
  const { resolveConfig } = await load()
  assert.equal(resolveConfig({}, {}, {}).values.pushEnabled, true, 'the master switch defaults to on')
  assert.equal(resolveConfig({}, {}, {}).sources.pushEnabled, 'default')
  assert.equal(resolveConfig({}, {}, {}).values.pushSessionName, false, 'the session-name line defaults to off')
  assert.equal(resolveConfig({}, {}, {}).sources.pushSessionName, 'default')

  // pushEnabled copies pushTool's env shape: on by default, '0' flips it off.
  await withEnvVar('DSH_PUSH_ENABLED', '0', async () => {
    const r = resolveConfig({}, {}, process.env)
    assert.equal(r.values.pushEnabled, false)
    assert.equal(r.sources.pushEnabled, 'env')
  })
  await withEnvVar('DSH_PUSH_ENABLED', '1', async () => {
    assert.equal(resolveConfig({}, {}, process.env).values.pushEnabled, true)
  })
  await withEnvVar('DSH_PUSH_ENABLED', 'yes', async () => {
    assert.equal(resolveConfig({}, {}, process.env).values.pushEnabled, true, 'like pushTool, anything but exactly "0" keeps it on')
  })

  // pushSessionName copies pushSummary's env shape: off by default, '1' turns it on.
  await withEnvVar('DSH_PUSH_SESSION_NAME', '1', async () => {
    const r = resolveConfig({}, {}, process.env)
    assert.equal(r.values.pushSessionName, true)
    assert.equal(r.sources.pushSessionName, 'env')
  })
  await withEnvVar('DSH_PUSH_SESSION_NAME', '0', async () => {
    assert.equal(resolveConfig({}, {}, process.env).values.pushSessionName, false, 'anything but "1" stays off')
  })

  // Env beats an opposing row/file value.
  await withEnvVar('DSH_PUSH_ENABLED', '0', async () => {
    assert.equal(resolveConfig({ pushEnabled: true }, { pushEnabled: true }, process.env).values.pushEnabled, false)
  })

  // Row and file layers go through the same boolLike as the other booleans.
  assert.equal(resolveConfig({ pushEnabled: false }, {}, {}).values.pushEnabled, false)
  assert.equal(resolveConfig({ pushEnabled: 'nope' }, {}, {}).values.pushEnabled, true, 'an illegal row value falls through to the default')
  assert.equal(resolveConfig({}, { pushSessionName: 1 }, {}).values.pushSessionName, true)
  assert.equal(resolveConfig({}, { pushSessionName: 'yes' }, {}).values.pushSessionName, false, 'the string "yes" is not a boolean')
})

test('trustedProxies normalizes an array into a comma-separated string', async () => {
  const { resolveConfig } = await load()
  const array = resolveConfig({ trustedProxies: ['10.0.0.1', '10.0.0.2'] }, {}, {})
  assert.equal(array.values.trustedProxies, '10.0.0.1,10.0.0.2')
  assert.equal(array.sources.trustedProxies, 'row')
  assert.equal(resolveConfig({ trustedProxies: '10.0.0.1, 10.0.0.2' }, {}, {}).values.trustedProxies, '10.0.0.1, 10.0.0.2', 'strings pass through verbatim')
  assert.equal(resolveConfig({ trustedProxies: [1, 'x'] }, {}, {}).values.trustedProxies, '', 'a mixed array is not a proxy list')
  assert.equal(resolveConfig({ trustedProxies: ['a'] }, { trustedProxies: 'b' }, {}).values.trustedProxies, 'a', 'row still beats file after normalization')
  assert.equal(resolveConfig({}, {}, { LAN_GATE_TRUSTED_PROXIES: 'c' }).values.trustedProxies, 'c')
})

test('serverName: default strips .local, over-long values are truncated, blank is unset', async () => {
  const { resolveConfig } = await load()
  const fallback = resolveConfig({}, {}, {})
  assert.equal(fallback.values.serverName, os.hostname().replace(/\.local$/u, '').slice(0, 40))
  assert.equal(fallback.sources.serverName, 'default')
  assert.ok(!fallback.values.serverName.endsWith('.local'), 'the default never carries the .local suffix')

  const long = resolveConfig({ serverName: 'x'.repeat(50) }, {}, {})
  assert.equal(long.values.serverName, 'x'.repeat(40))
  assert.equal(long.sources.serverName, 'row')

  assert.equal(resolveConfig({ serverName: '' }, {}, {}).values.serverName, fallback.values.serverName, 'blank means unset')
  assert.equal(resolveConfig({ serverName: 'box.local' }, {}, {}).values.serverName, 'box.local', 'provided names are kept verbatim')
})

test('targetPort is undefined unless env or the row supplies a legal port — never the file', async () => {
  const { resolveConfig } = await load()
  assert.equal(resolveConfig({}, {}, {}).values.targetPort, undefined)
  assert.equal(resolveConfig({}, {}, {}).sources.targetPort, 'default')
  assert.equal(resolveConfig({ targetPort: 3080 }, {}, {}).values.targetPort, 3080)
  assert.equal(resolveConfig({}, {}, { LAN_GATE_TARGET_PORT: '4000' }).values.targetPort, 4000)
  assert.equal(resolveConfig({ targetPort: 70000 }, {}, {}).values.targetPort, undefined, 'out of band means unset, not clamped')
  // T12-fix: the file layer is deliberately out of the targetPort path. A
  // "targetPort" written for an old setup would forward the gateway to the
  // wrong port once the host's Web UI port changes (desktop builds pick
  // their own); falling to default keeps the host-port discovery alive.
  const viaFile = resolveConfig({}, { targetPort: 3080 }, {})
  assert.equal(viaFile.values.targetPort, undefined)
  assert.equal(viaFile.sources.targetPort, 'default')
})

test('volatile row fields are unwrapped from the loader references before validation', async () => {
  const { resolveConfig, Config } = await load()
  // Config's output is EXACTLY what the loader hands apply(): since T17 every
  // field is volatile, so every field arrives as a { get() } reference.
  const row = Config({ serverName: 'MyBox', idleHours: 12, autoShareNewSessions: true, port: 4000 })
  const resolved = resolveConfig(row, {}, {})
  assert.equal(resolved.values.serverName, 'MyBox')
  assert.equal(resolved.sources.serverName, 'row')
  assert.equal(resolved.values.idleHours, 12)
  assert.equal(resolved.sources.idleHours, 'row')
  assert.equal(resolved.values.autoShareNewSessions, true)
  assert.equal(resolved.values.port, 4000, 'the row port unwraps through the same reference path')

  // The references are live: a changed get() must change the next resolution
  // — that is the whole point of volatile (edit without restarting the row).
  const updated = resolveConfig({ ...row, serverName: { get: () => 'Reboxed' } }, {}, {})
  assert.equal(updated.values.serverName, 'Reboxed')
  assert.equal(updated.sources.serverName, 'row')
})

test('the file layer accepts digit-string numbers and array pushEvents; the row layer stays strict', async () => {
  const { resolveConfig } = await load()
  // Hand-edited files historically wrote numbers as strings and the old
  // Number() read path accepted them — the fallback contract says they keep
  // working, but only at the file layer.
  const lenient = resolveConfig({}, { port: '4002', rateLimit: '30', pushDebounceMs: '0', pushEvents: ['a/b', 'c/d'] }, {})
  assert.equal(lenient.values.port, 4002)
  assert.equal(lenient.sources.port, 'file')
  assert.equal(lenient.values.rateLimit, 30)
  assert.equal(lenient.values.pushDebounceMs, 0, '"0" is a legal zero debounce, not off-by-parse')
  assert.equal(lenient.values.pushEvents, 'a/b,c/d')

  assert.equal(resolveConfig({}, { port: '-5' }, {}).values.port, 3088, 'a sign is not a digit string')
  assert.equal(resolveConfig({}, { port: '4000.5' }, {}).values.port, 3088, 'decimals stay illegal')
  assert.equal(resolveConfig({}, { pushDebounceMs: '-1' }, {}).values.pushDebounceMs, 15000)
  assert.equal(resolveConfig({}, { pushEvents: [1, 'x'] }, {}).values.pushEvents, 'agent/turn-stopping', 'a mixed array is not an event list')

  // The row layer gets NO such leniency: its values come through the loader,
  // where a wrong type is an editing mistake.
  assert.equal(resolveConfig({ port: '4000' }, {}, {}).values.port, 3088)
  assert.equal(resolveConfig({ pushEvents: ['a/b'] }, {}, {}).values.pushEvents, 'agent/turn-stopping')
})

test('Config stays permissive: junk-typed row fields parse through for resolveConfig to judge', async () => {
  const { Config, resolveConfig } = await load()
  // Any of these used to make the LOADER reject the whole row (plugin dead);
  // every one must now parse and land on the value the resolver decides.
  const junkRows = [{ port: 'abc' }, { lang: 'zh-CN' }, { pushSummary: 1 }, { role: 'Client' }]
  for (const junk of junkRows) {
    let parsed
    assert.doesNotThrow(() => { parsed = Config(junk) }, `Config(${JSON.stringify(junk)}) must not throw`)
    const r = resolveConfig(parsed, {}, {})
    if ('port' in junk) assert.equal(r.values.port, 3088, 'an illegal row port falls to default')
    if ('lang' in junk) assert.equal(r.values.lang, 'auto', 'an off-enum lang falls to default')
    if ('pushSummary' in junk) assert.equal(r.values.pushSummary, true, 'numeric 1 stays a legal row-level true')
    if ('role' in junk) assert.equal(r.values.role, 'host', 'a botched role degrades to host, not a dead plugin')
  }
  // Still no schema defaults leaking into an empty row.
  const empty = JSON.stringify(Config({}))
  assert.ok(!empty.includes('3088') && !empty.includes('48') && !empty.includes('15000'))
})

test('readFileConfig: missing file, bad JSON, null and array roots all yield {}', async () => {
  const { readFileConfig } = await load()
  await withTempHome(async (env) => {
    assert.deepEqual(readFileConfig(env), {}, 'no file at all')
    fs.writeFileSync(path.join(env.DSH_HOME, 'lan-gate.config.json'), '{not json')
    assert.deepEqual(readFileConfig(env), {}, 'unparsable JSON')
    fs.writeFileSync(path.join(env.DSH_HOME, 'lan-gate.config.json'), 'null')
    assert.deepEqual(readFileConfig(env), {}, 'a null root is not an object')
    fs.writeFileSync(path.join(env.DSH_HOME, 'lan-gate.config.json'), '[1,2]')
    assert.deepEqual(readFileConfig(env), {}, 'an array root is not a config object')
    fs.writeFileSync(path.join(env.DSH_HOME, 'lan-gate.config.json'), '{"port":4002}')
    assert.deepEqual(readFileConfig(env), { port: 4002 })
  })
})

test('Config parses a fully populated row and leaves an empty row free of defaults', async () => {
  const { Config } = await load()
  const full = {
    role: 'client', port: 4000, host: '0.0.0.0', targetPort: 3080, rateLimit: 60,
    trustedProxies: ['10.0.0.1'], vapidSubject: 'mailto:x@y.z', lang: 'zh',
    pushEvents: 'a/b', pushDebounceMs: 1000, pushSummary: true, pushTurnEnd: true, pushTool: false,
    pushEnabled: false, pushSessionName: true,
    serverName: 'phone', idleHours: 24, maxServers: 16, autoShareNewSessions: true,
    pluginBridgeConsent: { '@acme/panel': true },
    ingressMode: 'caddy', ingressDomain: 'dsh.example.com', ingressHttpsPort: 8443,
    ingressAcmeEmail: 'acme@example.com', ingressPublicUrl: 'https://dsh.example.com:8443',
    serverUrl: 'https://gw.example', deviceToken: 'tok',
    turnFoldDesktop: true, keyboardLiftRatio: 0.5, keyboardLiftMaxPx: 300, keyboardSafetyPadPx: 10, maxUploadBytes: 1024,
  }
  const parsed = Config(full)
  // EVERY field is volatile (T17): each arrives as a live reference, stored
  // value behind get().
  assert.equal(parsed.role.get(), 'client')
  assert.equal(parsed.port.get(), 4000)
  assert.deepEqual(parsed.trustedProxies.get(), ['10.0.0.1'])
  assert.equal(parsed.maxUploadBytes.get(), 1024)
  assert.equal(parsed.deviceToken.get(), 'tok')

  const empty = Config({})
  const json = JSON.stringify(empty)
  assert.ok(!json.includes('3088'), 'no default port may leak into a parsed empty row')
  assert.ok(!json.includes('48'), 'no default idleHours may leak')
  assert.ok(!json.includes('15000'), 'no default debounce may leak')
  // Every field materializes as a live reference object whose get() answers
  // undefined — present in shape, unset in value.
  for (const [name, schema] of Object.entries(Config.dict)) {
    const value = empty[name]
    assert.ok(
      value !== null && typeof value === 'object' && typeof value.get === 'function',
      `${name} must materialize as a live reference on an empty row`,
    )
    assert.equal(value.get(), undefined, `${name} stays unset on an empty row`)
    // Schemastery schema nodes are callable (typeof 'function') but carry
    // their meta as properties — that access is what the marker test needs.
    assert.ok(schema !== null && typeof schema.meta === 'object', `${name} exposes its meta`)
  }
})

test('every Config field carries the volatile marker; deviceToken keeps its secret role', async () => {
  const { Config, DEFAULTS } = await load()
  // The settings surface exists ONLY for volatile fields (dsh-settings'
  // volatileForm drops the rest), so a single non-volatile field would go
  // dark in the settings page — assert the whole dict.
  const expected = [...Object.keys(DEFAULTS), 'serverUrl', 'deviceToken', 'turnFoldDesktop', 'keyboardLiftRatio', 'keyboardLiftMaxPx', 'keyboardSafetyPadPx', 'maxUploadBytes']
  assert.deepEqual(Object.keys(Config.dict).sort(), expected.sort(), 'the schema declares exactly the known fields')
  for (const [name, schema] of Object.entries(Config.dict)) {
    assert.equal(schema.meta?.volatile, true, `Config.${name} must be volatile`)
  }
  assert.equal(Config.dict.deviceToken.meta.role, 'secret', 'the pairing token stays redacted from every wire surface')
})

test('a fully populated Config row resolves with EVERY source = row (T17)', async () => {
  const { Config, resolveConfig, DEFAULTS } = await load()
  const full = {
    role: 'client', port: 4000, host: '0.0.0.0', targetPort: 3080, rateLimit: 60,
    trustedProxies: ['10.0.0.1'], vapidSubject: 'mailto:x@y.z', lang: 'zh',
    pushEvents: 'a/b', pushDebounceMs: 1000, pushSummary: true, pushTurnEnd: true, pushTool: false,
    pushEnabled: false, pushSessionName: true,
    serverName: 'phone', idleHours: 24, maxServers: 16, autoShareNewSessions: true,
    pluginBridgeConsent: { '@acme/panel': true },
    ingressMode: 'caddy', ingressDomain: 'dsh.example.com', ingressHttpsPort: 8443,
    ingressAcmeEmail: 'acme@example.com', ingressPublicUrl: 'https://dsh.example.com:8443',
    logLevel: 'debug',
    hideInactiveRemoteWorkspaces: false,
    hostedAutoApproveSameAccount: false,
    allowRemoteEnvironments: true,
    allowRemoteWorkspaceManage: false,
    remoteWorkspaceRoots: ['/work'],
    telemetryEnabled: false,
    serverUrl: 'https://gw.example', deviceToken: 'tok',
    turnFoldDesktop: true, keyboardLiftRatio: 0.5, keyboardLiftMaxPx: 300, keyboardSafetyPadPx: 10, maxUploadBytes: 1024,
  }
  const resolved = resolveConfig(Config(full), {}, {})
  for (const key of Object.keys(DEFAULTS)) {
    assert.equal(resolved.sources[key], 'row', `${key} must come from the row layer`)
  }
  assert.equal(resolved.values.role, 'client')
  assert.equal(resolved.values.port, 4000)
  assert.equal(resolved.values.trustedProxies, '10.0.0.1')
  assert.equal(resolved.values.pushSummary, true)
  assert.equal(resolved.values.serverName, 'phone')
})

test('maxServers: default 8, sources tracked through all four layers', async () => {
  const { resolveConfig, DEFAULTS } = await load()
  assert.equal(DEFAULTS.maxServers, 8, 'the default cap is 8')
  assert.equal(resolveConfig({}, {}, {}).values.maxServers, 8)
  assert.equal(resolveConfig({}, {}, {}).sources.maxServers, 'default')

  assert.equal(resolveConfig({ maxServers: 16 }, {}, {}).values.maxServers, 16)
  assert.equal(resolveConfig({ maxServers: 16 }, {}, {}).sources.maxServers, 'row')
  assert.equal(resolveConfig({}, { maxServers: 12 }, {}).values.maxServers, 12)
  assert.equal(resolveConfig({}, { maxServers: 12 }, {}).sources.maxServers, 'file')
  assert.equal(resolveConfig({}, {}, { LAN_GATE_MAX_SERVERS: '16' }).values.maxServers, 16)
  assert.equal(resolveConfig({}, {}, { LAN_GATE_MAX_SERVERS: '16' }).sources.maxServers, 'env')

  const all = resolveConfig({ maxServers: 4 }, { maxServers: 12 }, { LAN_GATE_MAX_SERVERS: '16' })
  assert.equal(all.values.maxServers, 16)
  assert.equal(resolveConfig({ maxServers: 4 }, { maxServers: 12 }, {}).values.maxServers, 4, 'row beats file')
})

test('maxServers: the legal band is integer 1..64 inclusive; anything else is transparent', async () => {
  const { resolveConfig } = await load()
  assert.equal(resolveConfig({ maxServers: 1 }, {}, {}).values.maxServers, 1, 'the lower bound is inclusive')
  assert.equal(resolveConfig({ maxServers: 64 }, {}, {}).values.maxServers, 64, 'the upper bound is inclusive')

  for (const bad of [0, -1, 65, 8.5, Number.NaN, Number.POSITIVE_INFINITY, '16', true, null]) {
    assert.equal(
      resolveConfig({ maxServers: bad }, {}, {}).values.maxServers,
      8,
      `row maxServers ${String(bad)} must fall to the default`,
    )
  }
  const rescued = resolveConfig({ maxServers: 0 }, { maxServers: 12 }, {})
  assert.equal(rescued.values.maxServers, 12)
  assert.equal(rescued.sources.maxServers, 'file')

  assert.equal(resolveConfig({}, {}, { LAN_GATE_MAX_SERVERS: '0' }).values.maxServers, 8, 'env 0 is illegal')
  assert.equal(resolveConfig({}, {}, { LAN_GATE_MAX_SERVERS: '65' }).values.maxServers, 8, 'env 65 is illegal')
  assert.equal(resolveConfig({}, {}, { LAN_GATE_MAX_SERVERS: 'abc' }).values.maxServers, 8, 'env garbage is illegal')
  assert.equal(resolveConfig({}, {}, { LAN_GATE_MAX_SERVERS: '' }).values.maxServers, 8, 'an empty env var is unset')
  assert.equal(resolveConfig({}, {}, { LAN_GATE_MAX_SERVERS: '64' }).values.maxServers, 64, 'env 64 is legal')
})

test('maxServers: the file layer keeps the digit-string leniency, the row layer stays strict', async () => {
  const { resolveConfig } = await load()
  const lenient = resolveConfig({}, { maxServers: '16' }, {})
  assert.equal(lenient.values.maxServers, 16, 'a hand-edited "16" string keeps working at the file layer')
  assert.equal(lenient.sources.maxServers, 'file')
  assert.equal(resolveConfig({}, { maxServers: '0' }, {}).values.maxServers, 8, 'an out-of-band digit string is still illegal')
  assert.equal(resolveConfig({}, { maxServers: '-5' }, {}).values.maxServers, 8, 'a sign is not a digit string')
  assert.equal(resolveConfig({ maxServers: '16' }, {}, {}).values.maxServers, 8, 'the row layer gets NO such leniency')
})

test('maxServers is NOT a restart field (PG-2): the pool reads it live', async () => {
  const { RESTART_FIELDS } = await import(RESTART_FIELDS_URL)
  assert.ok(!RESTART_FIELDS.includes('maxServers'), 'maxServers must not reload the row')
})

test('Config carries maxServers as a volatile field', async () => {
  const { Config } = await load()
  assert.ok('maxServers' in Config.dict, 'the schema declares the field (the settings form renders it)')
  assert.equal(Config.dict.maxServers.meta?.volatile, true, 'maxServers must be volatile like every field')
  const empty = Config({})
  assert.equal(empty.maxServers.get(), undefined, 'no schema default leaks into an empty row')
})

test('ENV_VAR_BY_FIELD registers maxServers: LAN_GATE_MAX_SERVERS', async () => {
  const { ENV_VAR_BY_FIELD } = await loadWriter()
  assert.equal(ENV_VAR_BY_FIELD.maxServers, 'LAN_GATE_MAX_SERVERS')
})

test('writeCliConfig writes maxServers to the file layer and refuses under the env variable', async () => {
  const { writeCliConfig } = await loadWriter()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-config-maxservers-'))
  try {
    const written = writeCliConfig({ dshHome: home, env: {}, set: { maxServers: 12 } })
    assert.equal(written.ok, true)
    assert.equal(written.values.maxServers, 12)
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'lan-gate.config.json'), 'utf8')).maxServers, 12)

    const refused = writeCliConfig({ dshHome: home, env: { LAN_GATE_MAX_SERVERS: '16' }, set: { maxServers: 20 } })
    assert.deepEqual(refused, { ok: false, code: 'env-shadowed', field: 'maxServers', envVar: 'LAN_GATE_MAX_SERVERS' })
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'lan-gate.config.json'), 'utf8')).maxServers, 12, 'the refusal wrote nothing')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('hideInactiveRemoteWorkspaces: default true, volatile, not a restart field', async () => {
  const { resolveConfig, DEFAULTS, Config } = await load()
  const { RESTART_FIELDS } = await import(RESTART_FIELDS_URL)
  assert.equal(DEFAULTS.hideInactiveRemoteWorkspaces, true)
  assert.equal(resolveConfig({}, {}, {}).values.hideInactiveRemoteWorkspaces, true)
  assert.equal(resolveConfig({ hideInactiveRemoteWorkspaces: false }, {}, {}).values.hideInactiveRemoteWorkspaces, false)
  assert.equal(resolveConfig({}, { hideInactiveRemoteWorkspaces: false }, {}).values.hideInactiveRemoteWorkspaces, false)
  assert.equal(resolveConfig({ hideInactiveRemoteWorkspaces: 'bad' }, {}, {}).values.hideInactiveRemoteWorkspaces, true)
  assert.ok(!RESTART_FIELDS.includes('hideInactiveRemoteWorkspaces'))
  assert.equal(Config.dict.hideInactiveRemoteWorkspaces.meta?.volatile, true)
})

test('allowRemoteEnvironments: default false, volatile, not a restart field', async () => {
  const { resolveConfig, DEFAULTS, Config } = await load()
  const { RESTART_FIELDS } = await import(RESTART_FIELDS_URL)
  assert.equal(DEFAULTS.allowRemoteEnvironments, false)
  assert.equal(resolveConfig({}, {}, {}).values.allowRemoteEnvironments, false)
  assert.equal(resolveConfig({ allowRemoteEnvironments: true }, {}, {}).values.allowRemoteEnvironments, true)
  assert.equal(resolveConfig({}, { allowRemoteEnvironments: true }, {}).values.allowRemoteEnvironments, true)
  assert.equal(resolveConfig({ allowRemoteEnvironments: 'bad' }, {}, {}).values.allowRemoteEnvironments, false)
  assert.ok(!RESTART_FIELDS.includes('allowRemoteEnvironments'))
  assert.equal(Config.dict.allowRemoteEnvironments.meta?.volatile, true)
})

test('allowRemoteWorkspaceManage: default true, volatile, not a restart field (U10)', async () => {
  const { resolveConfig, DEFAULTS, Config } = await load()
  const { RESTART_FIELDS } = await import(RESTART_FIELDS_URL)
  assert.equal(DEFAULTS.allowRemoteWorkspaceManage, true)
  assert.equal(resolveConfig({}, {}, {}).values.allowRemoteWorkspaceManage, true)
  assert.equal(resolveConfig({}, {}, {}).sources.allowRemoteWorkspaceManage, 'default')
  assert.equal(resolveConfig({ allowRemoteWorkspaceManage: false }, {}, {}).values.allowRemoteWorkspaceManage, false)
  assert.equal(resolveConfig({ allowRemoteWorkspaceManage: false }, {}, {}).sources.allowRemoteWorkspaceManage, 'row')
  assert.equal(resolveConfig({}, { allowRemoteWorkspaceManage: false }, {}).values.allowRemoteWorkspaceManage, false)
  assert.equal(resolveConfig({}, { allowRemoteWorkspaceManage: 0 }, {}).values.allowRemoteWorkspaceManage, false)
  assert.equal(resolveConfig({ allowRemoteWorkspaceManage: 'bad' }, { allowRemoteWorkspaceManage: false }, {}).values.allowRemoteWorkspaceManage, false)
  assert.equal(resolveConfig({ allowRemoteWorkspaceManage: 'bad' }, {}, {}).values.allowRemoteWorkspaceManage, true)
  assert.ok(!RESTART_FIELDS.includes('allowRemoteWorkspaceManage'))
  assert.equal(Config.dict.allowRemoteWorkspaceManage.meta?.volatile, true)
})

test('remoteWorkspaceRoots: default [], parses arrays and env/string lists without splitting Windows colons, volatile, not a restart field (U10)', async () => {
  const { resolveConfig, DEFAULTS, Config } = await load()
  const { RESTART_FIELDS } = await import(RESTART_FIELDS_URL)
  assert.deepEqual(DEFAULTS.remoteWorkspaceRoots, [])
  assert.deepEqual(resolveConfig({}, {}, {}).values.remoteWorkspaceRoots, [])
  assert.equal(resolveConfig({}, {}, {}).sources.remoteWorkspaceRoots, 'default')

  const fromRow = resolveConfig({ remoteWorkspaceRoots: [' /work ', '', '  ', '/repos'] }, {}, {})
  assert.deepEqual(fromRow.values.remoteWorkspaceRoots, ['/work', '/repos'])
  assert.equal(fromRow.sources.remoteWorkspaceRoots, 'row')

  const explicitEmpty = resolveConfig({ remoteWorkspaceRoots: [] }, { remoteWorkspaceRoots: ['/file-root'] }, {})
  assert.deepEqual(explicitEmpty.values.remoteWorkspaceRoots, [])
  assert.equal(explicitEmpty.sources.remoteWorkspaceRoots, 'row')

  const fromEnvWin = resolveConfig(
    { remoteWorkspaceRoots: ['/row-root'] },
    { remoteWorkspaceRoots: ['/file-root'] },
    { LAN_GATE_REMOTE_WORKSPACE_ROOTS: 'C:\\work; D:\\repos, E:\\code\nF:\\apps' },
  )
  assert.deepEqual(fromEnvWin.values.remoteWorkspaceRoots, ['C:\\work', 'D:\\repos', 'E:\\code', 'F:\\apps'])
  assert.equal(fromEnvWin.sources.remoteWorkspaceRoots, 'env')

  const fromFile = resolveConfig({}, { remoteWorkspaceRoots: 'C:\\a;D:\\b' }, {})
  assert.deepEqual(fromFile.values.remoteWorkspaceRoots, ['C:\\a', 'D:\\b'])
  assert.equal(fromFile.sources.remoteWorkspaceRoots, 'file')

  const blankEnvDoesNotWiden = resolveConfig({ remoteWorkspaceRoots: ['/safe'] }, {}, { LAN_GATE_REMOTE_WORKSPACE_ROOTS: '   ' })
  assert.deepEqual(blankEnvDoesNotWiden.values.remoteWorkspaceRoots, ['/safe'])
  assert.equal(blankEnvDoesNotWiden.sources.remoteWorkspaceRoots, 'row')

  for (const bad of [42, true, null, ['/a', 1], ['   '], ['relative'], ['./foo'], ['~/foo'], ['/a\0b'], ['\\\\server'], ['\\\\.\\pipe\\x'], ['//./pipe/x'], ['//?/C:/foo'], ['//server'], ['/a', 'relative']]) {
    const rescued = resolveConfig({ remoteWorkspaceRoots: bad }, { remoteWorkspaceRoots: ['/fallback'] }, {})
    assert.deepEqual(rescued.values.remoteWorkspaceRoots, ['/fallback'], `invalid row ${JSON.stringify(bad)} must stay transparent`)
    assert.equal(rescued.sources.remoteWorkspaceRoots, 'file')
  }

  for (const badSlashPath of ['//./pipe/x', '//?/C:/foo', '//server']) {
    const envToRow = resolveConfig(
      { remoteWorkspaceRoots: ['/row-root'] },
      { remoteWorkspaceRoots: ['/file-root'] },
      { LAN_GATE_REMOTE_WORKSPACE_ROOTS: badSlashPath },
    )
    assert.deepEqual(envToRow.values.remoteWorkspaceRoots, ['/row-root'], `${badSlashPath} env falls back to row`)
    assert.equal(envToRow.sources.remoteWorkspaceRoots, 'row')

    const rowToFile = resolveConfig(
      { remoteWorkspaceRoots: [badSlashPath] },
      { remoteWorkspaceRoots: ['/file-root'] },
      {},
    )
    assert.deepEqual(rowToFile.values.remoteWorkspaceRoots, ['/file-root'], `${badSlashPath} row falls back to file`)
    assert.equal(rowToFile.sources.remoteWorkspaceRoots, 'file')

    const fileToDefaultArray = resolveConfig({}, { remoteWorkspaceRoots: [badSlashPath] }, {})
    assert.deepEqual(fileToDefaultArray.values.remoteWorkspaceRoots, [], `${badSlashPath} file array falls back to default`)
    assert.equal(fileToDefaultArray.sources.remoteWorkspaceRoots, 'default')

    const fileToDefaultString = resolveConfig({}, { remoteWorkspaceRoots: badSlashPath }, {})
    assert.deepEqual(fileToDefaultString.values.remoteWorkspaceRoots, [], `${badSlashPath} file string falls back to default`)
    assert.equal(fileToDefaultString.sources.remoteWorkspaceRoots, 'default')
  }

  const validUncAndPosix = resolveConfig({ remoteWorkspaceRoots: ['//server/share/dir', '/a/b'] }, {}, {})
  assert.deepEqual(validUncAndPosix.values.remoteWorkspaceRoots, ['//server/share/dir', '/a/b'])
  assert.equal(validUncAndPosix.sources.remoteWorkspaceRoots, 'row')

  for (const badEnv of ['relative', './foo', '~/foo', '\\\\server', '\\\\.\\pipe\\x', '//./pipe/x', '//?/C:/foo', '//server', '/a,relative', '/a\0b']) {
    const rescuedEnv = resolveConfig(
      { remoteWorkspaceRoots: ['/a'] },
      { remoteWorkspaceRoots: ['/fallback'] },
      { LAN_GATE_REMOTE_WORKSPACE_ROOTS: badEnv },
    )
    assert.deepEqual(rescuedEnv.values.remoteWorkspaceRoots, ['/a'], `invalid env ${JSON.stringify(badEnv)} must fall back to row`)
    assert.equal(rescuedEnv.sources.remoteWorkspaceRoots, 'row')
  }

  const nonexistentFq = resolveConfig(
    { remoteWorkspaceRoots: ['/a'] },
    {},
    { LAN_GATE_REMOTE_WORKSPACE_ROOTS: '/nonexistent/workspace-root' },
  )
  assert.deepEqual(nonexistentFq.values.remoteWorkspaceRoots, ['/nonexistent/workspace-root'])
  assert.equal(nonexistentFq.sources.remoteWorkspaceRoots, 'env')
  const { resolveAllowedRoots, RemoteFsError } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'remote-fs.js')).href)
  await assert.rejects(
    () => resolveAllowedRoots(nonexistentFq.values.remoteWorkspaceRoots, { platform: 'posix' }),
    (err) => err instanceof RemoteFsError && err.code === 'directory-picker/unavailable',
  )

  assert.ok(!RESTART_FIELDS.includes('remoteWorkspaceRoots'))
  assert.equal(Config.dict.remoteWorkspaceRoots.meta?.volatile, true)
})

test('telemetryEnabled: default true, volatile, not a restart field, env only hard-disables and never overrides opt-out', async () => {
  const { resolveConfig, DEFAULTS, Config } = await load()
  const { RESTART_FIELDS } = await import(RESTART_FIELDS_URL)
  assert.equal(DEFAULTS.telemetryEnabled, true)
  assert.equal(resolveConfig({}, {}, {}).values.telemetryEnabled, true)
  assert.equal(resolveConfig({ telemetryEnabled: false }, {}, {}).values.telemetryEnabled, false)
  assert.equal(resolveConfig({}, { telemetryEnabled: false }, {}).values.telemetryEnabled, false)
  assert.equal(resolveConfig({ telemetryEnabled: true }, {}, { ZR_TELEMETRY: '0' }).values.telemetryEnabled, false)
  assert.equal(resolveConfig({ telemetryEnabled: true }, {}, { DO_NOT_TRACK: '1' }).values.telemetryEnabled, false)
  for (const onVal of ['1', 'true', 'on', 'yes']) {
    const rowOptOut = resolveConfig({ telemetryEnabled: false }, {}, { ZR_TELEMETRY: onVal })
    assert.equal(rowOptOut.values.telemetryEnabled, false, `ZR_TELEMETRY=${onVal} must not override row opt-out`)
    assert.equal(rowOptOut.sources.telemetryEnabled, 'row')
    const fileOptOut = resolveConfig({}, { telemetryEnabled: false }, { ZR_TELEMETRY: onVal })
    assert.equal(fileOptOut.values.telemetryEnabled, false, `ZR_TELEMETRY=${onVal} must not override file opt-out`)
    assert.equal(fileOptOut.sources.telemetryEnabled, 'file')
  }
  assert.equal(resolveConfig({ telemetryEnabled: 'bad' }, {}, {}).values.telemetryEnabled, true)
  assert.ok(!RESTART_FIELDS.includes('telemetryEnabled'))
  assert.equal(Config.dict.telemetryEnabled.meta?.volatile, true)
})
