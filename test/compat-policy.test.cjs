'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const importCompat = () => import(pathToFileURL(path.join(__dirname, '..', 'lib', 'compat-policy.js')).href)

test('compat-policy: policy constants and adapter env key builder match the generic adapters contract', async () => {
  const {
    DEFAULT_COMPAT_POLICY,
    DSH_COMPAT_POLICY,
    COMPAT_WINDOW_ENV_KEYS,
    adapterCompatEnvKeys,
    getAdapterCompatPolicy,
  } = await importCompat()
  assert.deepEqual(DSH_COMPAT_POLICY, {
    minSupported: '0.2.1-alpha.2',
    sunsetBefore: '0.3.0',
    nextMinSupported: '0.3.0',
    nextMinTrigger: '0.5.0-rc',
  })
  const compatManifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'compat-window.json'), 'utf8'))
  const expectedManifestAdapters = Object.fromEntries(
    Object.entries(compatManifest.adapters).map(([plugin, entry]) => [plugin, { plugin, ...entry }]),
  )
  assert.deepEqual(DEFAULT_COMPAT_POLICY, {
    dsh: DSH_COMPAT_POLICY,
    adapters: expectedManifestAdapters,
  })
  assert.deepEqual(getAdapterCompatPolicy(DEFAULT_COMPAT_POLICY, 'dsh-better-sidebar'), {
    plugin: 'dsh-better-sidebar',
    minSupported: '0.25.0',
    sunsetBefore: '0.34.0',
    nextMinSupported: '0.34.0',
    nextMinTrigger: '0.5.0-rc',
  })
  assert.equal(getAdapterCompatPolicy(DEFAULT_COMPAT_POLICY, 'unknown-plugin'), undefined)
  assert.equal(getAdapterCompatPolicy(DEFAULT_COMPAT_POLICY, 'toString'), undefined)
  assert.equal(getAdapterCompatPolicy(undefined, 'dsh-better-sidebar'), undefined)
  assert.deepEqual(COMPAT_WINDOW_ENV_KEYS, {
    dshMinSupported: 'ZR_COMPAT_DSH_MIN',
    dshSunsetBefore: 'ZR_COMPAT_DSH_SUNSET',
    dshNextMinSupported: 'ZR_COMPAT_DSH_NEXT_MIN',
    nextMinTrigger: 'ZR_COMPAT_NEXT_TRIGGER',
    dshNextMinTrigger: 'ZR_COMPAT_DSH_NEXT_TRIGGER',
  })
  assert.deepEqual(adapterCompatEnvKeys('dsh-better-sidebar'), {
    minSupported: 'ZR_COMPAT_ADAPTER_DSH_BETTER_SIDEBAR_MIN',
    sunsetBefore: 'ZR_COMPAT_ADAPTER_DSH_BETTER_SIDEBAR_SUNSET',
    nextMinSupported: 'ZR_COMPAT_ADAPTER_DSH_BETTER_SIDEBAR_NEXT_MIN',
    nextMinTrigger: 'ZR_COMPAT_ADAPTER_DSH_BETTER_SIDEBAR_NEXT_TRIGGER',
  })
  assert.deepEqual(adapterCompatEnvKeys('@acme/my-widget.v2'), {
    minSupported: 'ZR_COMPAT_ADAPTER_ACME_MY_WIDGET_V2_MIN',
    sunsetBefore: 'ZR_COMPAT_ADAPTER_ACME_MY_WIDGET_V2_SUNSET',
    nextMinSupported: 'ZR_COMPAT_ADAPTER_ACME_MY_WIDGET_V2_NEXT_MIN',
    nextMinTrigger: 'ZR_COMPAT_ADAPTER_ACME_MY_WIDGET_V2_NEXT_TRIGGER',
  })
})

test('compat-policy: resolveCompatPolicy validates canonical and dsh-prefix short-name env overrides across multiple adapters', async () => {
  const { DEFAULT_COMPAT_POLICY, resolveCompatPolicy } = await importCompat()

  assert.deepEqual(resolveCompatPolicy(undefined), DEFAULT_COMPAT_POLICY)
  assert.deepEqual(resolveCompatPolicy({}), DEFAULT_COMPAT_POLICY)

  const sharedOnly = resolveCompatPolicy({
    ZR_COMPAT_DSH_MIN: ' 0.3.0 ',
    ZR_COMPAT_DSH_SUNSET: '0.4.0',
    ZR_COMPAT_DSH_NEXT_MIN: '0.4.0',
    ZR_COMPAT_NEXT_TRIGGER: ' 0.6.0-rc ',
    ZR_COMPAT_BETTER_SIDEBAR_MIN: '0.34.0',
    ZR_COMPAT_BETTER_SIDEBAR_SUNSET: '0.36.0',
    ZR_COMPAT_BETTER_SIDEBAR_NEXT_MIN: '0.36.0',
  })
  assert.deepEqual(sharedOnly.dsh, {
    minSupported: '0.3.0',
    sunsetBefore: '0.4.0',
    nextMinSupported: '0.4.0',
    nextMinTrigger: '0.6.0-rc',
  })
  assert.deepEqual(sharedOnly.adapters['dsh-better-sidebar'], {
    plugin: 'dsh-better-sidebar',
    minSupported: '0.34.0',
    sunsetBefore: '0.36.0',
    nextMinSupported: '0.36.0',
    nextMinTrigger: '0.6.0-rc',
  })
  assert.deepEqual(
    Object.keys(sharedOnly.adapters).sort(),
    Object.keys(DEFAULT_COMPAT_POLICY.adapters).sort(),
  )
  for (const [plugin, fallbackPolicy] of Object.entries(DEFAULT_COMPAT_POLICY.adapters)) {
    if (plugin === 'dsh-better-sidebar') continue
    assert.deepEqual(sharedOnly.adapters[plugin], {
      ...fallbackPolicy,
      nextMinTrigger: '0.6.0-rc',
    })
  }

  const canonicalOverridesLegacy = resolveCompatPolicy({
    ZR_COMPAT_BETTER_SIDEBAR_MIN: '0.30.0',
    ZR_COMPAT_ADAPTER_DSH_BETTER_SIDEBAR_MIN: '0.34.0',
    ZR_COMPAT_BETTER_SIDEBAR_NEXT_TRIGGER: '0.6.1-rc',
    ZR_COMPAT_ADAPTER_DSH_BETTER_SIDEBAR_NEXT_TRIGGER: '0.6.9-rc',
  })
  assert.equal(canonicalOverridesLegacy.adapters['dsh-better-sidebar'].minSupported, '0.34.0')
  assert.equal(canonicalOverridesLegacy.adapters['dsh-better-sidebar'].nextMinTrigger, '0.6.9-rc')

  const perTarget = resolveCompatPolicy({
    ZR_COMPAT_NEXT_TRIGGER: '0.6.0-rc',
    ZR_COMPAT_DSH_NEXT_TRIGGER: '0.7.0-rc',
    ZR_COMPAT_BETTER_SIDEBAR_NEXT_TRIGGER: '0.6.5-rc',
  })
  assert.equal(perTarget.dsh.nextMinTrigger, '0.7.0-rc')
  assert.equal(perTarget.adapters['dsh-better-sidebar'].nextMinTrigger, '0.6.5-rc')

  const invalidPerTargetFallsBackToShared = resolveCompatPolicy({
    ZR_COMPAT_NEXT_TRIGGER: '0.6.0-rc',
    ZR_COMPAT_DSH_NEXT_TRIGGER: 'has space',
    ZR_COMPAT_BETTER_SIDEBAR_NEXT_TRIGGER: 'x'.repeat(33),
  })
  assert.equal(invalidPerTargetFallsBackToShared.dsh.nextMinTrigger, '0.6.0-rc')
  assert.equal(invalidPerTargetFallsBackToShared.adapters['dsh-better-sidebar'].nextMinTrigger, '0.6.0-rc')

  const allInvalid = resolveCompatPolicy({
    ZR_COMPAT_DSH_MIN: 'not-semver',
    ZR_COMPAT_DSH_SUNSET: '01.2.3',
    ZR_COMPAT_DSH_NEXT_MIN: '',
    ZR_COMPAT_NEXT_TRIGGER: 'bad trigger',
    ZR_COMPAT_DSH_NEXT_TRIGGER: '0.6.0\u0007',
    ZR_COMPAT_BETTER_SIDEBAR_MIN: '1.2',
    ZR_COMPAT_BETTER_SIDEBAR_SUNSET: '   ',
    ZR_COMPAT_BETTER_SIDEBAR_NEXT_MIN: 'unknown',
    ZR_COMPAT_BETTER_SIDEBAR_NEXT_TRIGGER: '中文触发',
  })
  assert.deepEqual(allInvalid, DEFAULT_COMPAT_POLICY)

  const multiAdapterBase = {
    ...DEFAULT_COMPAT_POLICY,
    adapters: {
      ...DEFAULT_COMPAT_POLICY.adapters,
      'dsh-acme-notes': {
        plugin: 'dsh-acme-notes',
        minSupported: '1.0.0',
        sunsetBefore: '1.2.0',
        nextMinSupported: '1.2.0',
        nextMinTrigger: '0.5.0-rc',
      },
      'third-party-tools': {
        plugin: 'third-party-tools',
        minSupported: '2.0.0',
        sunsetBefore: '2.1.0',
        nextMinSupported: '2.1.0',
        nextMinTrigger: '0.5.0-rc',
      },
    },
  }
  const resolvedMulti = resolveCompatPolicy({
    ZR_COMPAT_ACME_NOTES_MIN: '1.1.0',
    ZR_COMPAT_ADAPTER_THIRD_PARTY_TOOLS_SUNSET: '2.3.0',
    ZR_COMPAT_ADAPTER_THIRD_PARTY_TOOLS_NEXT_TRIGGER: '0.8.0-rc',
    ZR_COMPAT_NEXT_TRIGGER: '0.7.0-rc',
  }, multiAdapterBase)
  assert.deepEqual(resolvedMulti.adapters['dsh-acme-notes'], {
    plugin: 'dsh-acme-notes',
    minSupported: '1.1.0',
    sunsetBefore: '1.2.0',
    nextMinSupported: '1.2.0',
    nextMinTrigger: '0.7.0-rc',
  })
  assert.deepEqual(resolvedMulti.adapters['third-party-tools'], {
    plugin: 'third-party-tools',
    minSupported: '2.0.0',
    sunsetBefore: '2.3.0',
    nextMinSupported: '2.3.0',
    nextMinTrigger: '0.8.0-rc',
  })
})

test('compat-policy: parseCompatPolicyBundle and compatPolicyEquals tolerate malformed wire shapes and support extra adapters', async () => {
  const { DEFAULT_COMPAT_POLICY, parseCompatPolicyBundle, compatPolicyEquals } = await importCompat()

  for (const garbage of [undefined, null, 42, 'bad', [], { dsh: 'bad', adapters: [] }]) {
    assert.deepEqual(parseCompatPolicyBundle(garbage), DEFAULT_COMPAT_POLICY)
  }

  const fixedFallback = {
    dsh: DEFAULT_COMPAT_POLICY.dsh,
    adapters: {
      'dsh-better-sidebar': DEFAULT_COMPAT_POLICY.adapters['dsh-better-sidebar'],
    },
  }
  const parsed = parseCompatPolicyBundle({
    dsh: {
      minSupported: '0.3.0',
      sunsetBefore: 'invalid',
      nextMinSupported: '0.4.0',
      nextMinTrigger: '0.7.0-rc',
    },
    adapters: {
      'dsh-better-sidebar': {
        plugin: 'spoofed-plugin',
        minSupported: '0.34.0',
        sunsetBefore: '0.36.0',
        nextMinSupported: '',
        nextMinTrigger: 'bad value',
      },
      'virtual-second-adapter': {
        plugin: 'virtual-second-adapter',
        minSupported: '1.2.0',
        sunsetBefore: '1.1.0',
        nextMinSupported: '1.0.0',
        nextMinTrigger: '0.7.5-rc',
      },
      'broken-extra-adapter': {
        minSupported: 'not-semver',
        sunsetBefore: '1.0.0',
        nextMinSupported: '1.0.0',
      },
    },
  }, fixedFallback)
  assert.deepEqual(parsed, {
    dsh: {
      minSupported: '0.3.0',
      sunsetBefore: DEFAULT_COMPAT_POLICY.dsh.sunsetBefore,
      nextMinSupported: '0.4.0',
      nextMinTrigger: '0.7.0-rc',
    },
    adapters: {
      'dsh-better-sidebar': {
        plugin: 'dsh-better-sidebar',
        minSupported: '0.34.0',
        sunsetBefore: '0.36.0',
        nextMinSupported: '0.36.0',
        nextMinTrigger: DEFAULT_COMPAT_POLICY.adapters['dsh-better-sidebar'].nextMinTrigger,
      },
      'virtual-second-adapter': {
        plugin: 'virtual-second-adapter',
        minSupported: '1.2.0',
        sunsetBefore: '1.2.0',
        nextMinSupported: '1.2.0',
        nextMinTrigger: '0.7.5-rc',
      },
    },
  })

  // Bidirectional mixed-version wire compatibility (M1):
  // 1) New host serializes both `adapters` and declared legacy wire keys (`betterSidebar`) so old pages still read overrides.
  const { resolveCompatPolicy, serializeCompatPolicyBundle } = await importCompat()
  const overridden = resolveCompatPolicy({ ZR_COMPAT_BETTER_SIDEBAR_MIN: '0.34.1' })
  const wireFromNewHost = serializeCompatPolicyBundle(overridden)
  assert.equal(wireFromNewHost.adapters['dsh-better-sidebar'].minSupported, '0.34.1')
  assert.equal(wireFromNewHost.betterSidebar.minSupported, '0.34.1')
  assert.equal(wireFromNewHost.betterSidebar.plugin, 'dsh-better-sidebar')
  assert.equal(Object.prototype.hasOwnProperty.call(overridden, 'betterSidebar'), false, 'in-memory bundle stays generic without legacy wire keys')

  // 2) Old host emits `{ dsh, betterSidebar }` without `adapters`; new parser reads the legacy key into `adapters['dsh-better-sidebar']`.
  const wireFromOldHost = {
    dsh: overridden.dsh,
    betterSidebar: {
      plugin: 'dsh-better-sidebar',
      minSupported: '0.34.1',
      sunsetBefore: '0.34.1',
      nextMinSupported: '0.34.1',
      nextMinTrigger: '0.5.0-rc',
    },
  }
  const parsedFromOldHost = parseCompatPolicyBundle(wireFromOldHost)
  assert.equal(parsedFromOldHost.adapters['dsh-better-sidebar'].minSupported, '0.34.1')
  assert.equal(parsedFromOldHost.adapters['dsh-better-sidebar'].sunsetBefore, '0.34.1')
  assert.equal(Object.prototype.hasOwnProperty.call(parsedFromOldHost, 'betterSidebar'), false)

  // 3) When both `adapters` and legacy wire key are present, canonical `adapters` wins.
  const parsedCanonicalWins = parseCompatPolicyBundle({
    dsh: overridden.dsh,
    adapters: {
      'dsh-better-sidebar': {
        plugin: 'dsh-better-sidebar',
        minSupported: '0.35.0',
        sunsetBefore: '0.36.0',
        nextMinSupported: '0.36.0',
        nextMinTrigger: '0.6.0-rc',
      },
    },
    betterSidebar: {
      plugin: 'dsh-better-sidebar',
      minSupported: '0.34.1',
      sunsetBefore: '0.34.1',
      nextMinSupported: '0.34.1',
      nextMinTrigger: '0.5.0-rc',
    },
  })
  assert.equal(parsedCanonicalWins.adapters['dsh-better-sidebar'].minSupported, '0.35.0')
  assert.equal(parsedCanonicalWins.adapters['dsh-better-sidebar'].nextMinTrigger, '0.6.0-rc')

  assert.equal(compatPolicyEquals(undefined, undefined), true)
  assert.equal(compatPolicyEquals(DEFAULT_COMPAT_POLICY, undefined), false)
  assert.equal(compatPolicyEquals(undefined, DEFAULT_COMPAT_POLICY), false)
  assert.equal(compatPolicyEquals(DEFAULT_COMPAT_POLICY, parseCompatPolicyBundle({})), true)
  assert.equal(compatPolicyEquals(DEFAULT_COMPAT_POLICY, parsed), false)
  assert.equal(
    compatPolicyEquals(
      DEFAULT_COMPAT_POLICY,
      parseCompatPolicyBundle({ dsh: { nextMinTrigger: '0.6.0-rc' } }),
    ),
    false,
  )
  assert.equal(
    compatPolicyEquals(
      DEFAULT_COMPAT_POLICY,
      parseCompatPolicyBundle({ adapters: { 'dsh-better-sidebar': { sunsetBefore: '0.36.0' } } }),
    ),
    false,
  )
})

test('compat-policy: monotonic window normalization prevents contradictory single-field overrides', async () => {
  const { resolveCompatPolicy, parseCompatPolicyBundle, evaluateDshSupport, evaluateAdapterSupport } = await importCompat()

  const raisedDshSunset = resolveCompatPolicy({ ZR_COMPAT_DSH_SUNSET: '0.4.0' })
  assert.deepEqual(raisedDshSunset.dsh, {
    minSupported: '0.2.1-alpha.2',
    sunsetBefore: '0.4.0',
    nextMinSupported: '0.4.0',
    nextMinTrigger: '0.5.0-rc',
  })
  assert.equal(evaluateDshSupport('0.3.0', raisedDshSunset.dsh), 'deprecated')

  const raisedBsSunset = resolveCompatPolicy({ ZR_COMPAT_BETTER_SIDEBAR_SUNSET: '0.36.0' })
  assert.deepEqual(raisedBsSunset.adapters['dsh-better-sidebar'], {
    plugin: 'dsh-better-sidebar',
    minSupported: '0.25.0',
    sunsetBefore: '0.36.0',
    nextMinSupported: '0.36.0',
    nextMinTrigger: '0.5.0-rc',
  })
  assert.equal(evaluateAdapterSupport('0.35.0', raisedBsSunset.adapters['dsh-better-sidebar']), 'deprecated')

  const raisedMinOnly = resolveCompatPolicy({ ZR_COMPAT_DSH_MIN: '0.4.0' })
  assert.deepEqual(raisedMinOnly.dsh, {
    minSupported: '0.4.0',
    sunsetBefore: '0.4.0',
    nextMinSupported: '0.4.0',
    nextMinTrigger: '0.5.0-rc',
  })
  assert.equal(evaluateDshSupport('0.3.9', raisedMinOnly.dsh), 'unsupported')
  assert.equal(evaluateDshSupport('0.4.0', raisedMinOnly.dsh), 'supported')

  const loweredNextOnly = resolveCompatPolicy({ ZR_COMPAT_DSH_NEXT_MIN: '0.2.0' })
  assert.equal(loweredNextOnly.dsh.nextMinSupported, '0.3.0')

  const invertedWire = parseCompatPolicyBundle({
    dsh: { minSupported: '0.4.0', sunsetBefore: '0.3.0', nextMinSupported: '0.2.5', nextMinTrigger: '0.6.0-rc' },
    adapters: {
      'dsh-better-sidebar': { minSupported: '0.35.0', sunsetBefore: '0.34.0', nextMinSupported: '0.33.0', nextMinTrigger: '0.6.0-rc' },
    },
  })
  assert.deepEqual(invertedWire.dsh, {
    minSupported: '0.4.0',
    sunsetBefore: '0.4.0',
    nextMinSupported: '0.4.0',
    nextMinTrigger: '0.6.0-rc',
  })
  assert.deepEqual(invertedWire.adapters['dsh-better-sidebar'], {
    plugin: 'dsh-better-sidebar',
    minSupported: '0.35.0',
    sunsetBefore: '0.35.0',
    nextMinSupported: '0.35.0',
    nextMinTrigger: '0.6.0-rc',
  })
})

test('compat-policy: parseSemver parses valid SemVer 2.0 strings and rejects malformed inputs', async () => {
  const { parseSemver } = await importCompat()
  assert.deepEqual(parseSemver('0.34.1'), { major: 0, minor: 34, patch: 1, prerelease: [] })
  assert.deepEqual(parseSemver('v1.2.3+build.42'), { major: 1, minor: 2, patch: 3, prerelease: [] })
  assert.deepEqual(parseSemver('  0.2.1-alpha.2+sha.abc  '), { major: 0, minor: 2, patch: 1, prerelease: ['alpha', 2] })
  assert.deepEqual(parseSemver('0.4.0-0.rc.1'), { major: 0, minor: 4, patch: 0, prerelease: [0, 'rc', 1] })

  for (const bad of [undefined, '', '   ', 'unknown', '1.2', '01.2.3', '1.2.3-alpha.01', '1.2.3-', 'a'.repeat(65)]) {
    assert.equal(parseSemver(bad), null, `expected null for ${JSON.stringify(bad)}`)
  }
})

test('compat-policy: compareSemver enforces SemVer 2.0 precedence and returns null on unparseable inputs', async () => {
  const { compareSemver } = await importCompat()
  assert.equal(compareSemver('0.2.0', '0.2.1-alpha.2'), -1)
  assert.equal(compareSemver('0.2.1-alpha.1', '0.2.1-alpha.2'), -1)
  assert.equal(compareSemver('0.2.1-alpha.2', '0.2.1-alpha.10'), -1)
  assert.equal(compareSemver('0.2.1-alpha.2', '0.2.1-rc.1'), -1)
  assert.equal(compareSemver('0.34.0-alpha.4', '0.34.0'), -1)
  assert.equal(compareSemver('0.34.0-1', '0.34.0-alpha'), -1)
  assert.equal(compareSemver('0.34.0-alpha', '0.34.0-alpha.1'), -1)
  assert.equal(compareSemver('0.34.0+build1', 'v0.34.0+build2'), 0)
  assert.equal(compareSemver('0.36.0', '0.35.1'), 1)
  assert.equal(compareSemver('unknown', '0.3.0'), null)
  assert.equal(compareSemver('0.3.0', undefined), null)
})

test('compat-policy: sameMajorMinorTrack groups same-minor releases and same-tag prereleases only', async () => {
  const { sameMajorMinorTrack } = await importCompat()
  assert.equal(sameMajorMinorTrack('0.34.0', '0.34.1'), true)
  assert.equal(sameMajorMinorTrack('0.34.0', '0.34.9'), true)
  assert.equal(sameMajorMinorTrack('0.34.0-alpha.0', '0.34.0-alpha.4'), true)
  assert.equal(sameMajorMinorTrack('0.34.0-alpha.4', '0.34.0'), false)
  assert.equal(sameMajorMinorTrack('0.34.0-alpha.4', '0.34.0-rc.1'), false)
  assert.equal(sameMajorMinorTrack('0.34.0', '0.35.0'), false)
  assert.equal(sameMajorMinorTrack('0.30.1', '0.31.0'), false)
  assert.equal(sameMajorMinorTrack('0.35.1', '0.36.0'), false)
  assert.equal(sameMajorMinorTrack('unknown', '0.34.0'), false)
})

test('compat-policy: evaluateDshSupport and evaluateAdapterSupport classify default and custom policy ranges', async () => {
  const { DEFAULT_COMPAT_POLICY, evaluateDshSupport, evaluateAdapterSupport, compareVersionDirection } = await importCompat()
  const bsDefault = DEFAULT_COMPAT_POLICY.adapters['dsh-better-sidebar']

  assert.equal(evaluateDshSupport('0.1.7'), 'unsupported')
  assert.equal(evaluateDshSupport('0.2.0'), 'unsupported')
  assert.equal(evaluateDshSupport('0.2.1-alpha.1'), 'unsupported')
  assert.equal(evaluateDshSupport('0.2.1-alpha.2'), 'deprecated')
  assert.equal(evaluateDshSupport('0.2.3'), 'deprecated')
  assert.equal(evaluateDshSupport('0.3.0-rc.5'), 'deprecated')
  assert.equal(evaluateDshSupport('0.3.0'), 'supported')
  assert.equal(evaluateDshSupport('0.4.0-alpha.2'), 'supported')
  assert.equal(evaluateDshSupport('unknown'), 'unknown')
  assert.equal(evaluateDshSupport(undefined), 'unknown')

  assert.equal(evaluateDshSupport('0.2.3', { minSupported: '0.3.0', sunsetBefore: '0.4.0' }), 'unsupported')
  assert.equal(evaluateDshSupport('0.3.0', { minSupported: '0.3.0', sunsetBefore: '0.4.0' }), 'deprecated')
  assert.equal(evaluateDshSupport('0.4.0', { minSupported: '0.3.0', sunsetBefore: '0.4.0' }), 'supported')

  assert.equal(evaluateAdapterSupport('0.24.0', bsDefault), 'unsupported')
  assert.equal(evaluateAdapterSupport('0.25.0', bsDefault), 'deprecated')
  assert.equal(evaluateAdapterSupport('0.33.0', bsDefault), 'deprecated')
  assert.equal(evaluateAdapterSupport('0.34.0-alpha.4', bsDefault), 'deprecated')
  assert.equal(evaluateAdapterSupport('0.34.0', bsDefault), 'supported')
  assert.equal(evaluateAdapterSupport('0.35.1', bsDefault), 'supported')
  assert.equal(evaluateAdapterSupport('0.36.0', bsDefault), 'supported')
  assert.equal(evaluateAdapterSupport('', bsDefault), 'unknown')
  assert.equal(evaluateAdapterSupport(undefined, bsDefault), 'unknown')

  assert.equal(evaluateAdapterSupport('0.33.0', { minSupported: '0.34.0', sunsetBefore: '0.36.0' }), 'unsupported')
  assert.equal(evaluateAdapterSupport('0.35.0', { minSupported: '0.34.0', sunsetBefore: '0.36.0' }), 'deprecated')
  assert.equal(evaluateAdapterSupport('0.36.0', { minSupported: '0.34.0', sunsetBefore: '0.36.0' }), 'supported')

  assert.equal(compareVersionDirection('0.34.0', '0.35.1'), 'local-older')
  assert.equal(compareVersionDirection('0.35.1', '0.34.0'), 'server-older')
  assert.equal(compareVersionDirection('0.34.0', '0.34.0'), 'equal')
  assert.equal(compareVersionDirection('unknown', '0.34.0'), 'unknown')
})
