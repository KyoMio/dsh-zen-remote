'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const importCompat = () => import(pathToFileURL(path.join(__dirname, '..', 'lib', 'compat-policy.js')).href)

test('compat-policy: policy constants match the Unit 2 governance contract', async () => {
  const { DSH_COMPAT_POLICY, BETTER_SIDEBAR_COMPAT_POLICY } = await importCompat()
  assert.deepEqual(DSH_COMPAT_POLICY, {
    minSupported: '0.2.1-alpha.2',
    sunsetBefore: '0.3.0',
    nextMinSupported: '0.3.0',
    nextMinTrigger: '0.4.0-rc',
  })
  assert.deepEqual(BETTER_SIDEBAR_COMPAT_POLICY, {
    plugin: 'dsh-better-sidebar',
    minSupported: '0.25.0',
    sunsetBefore: '0.34.0',
    nextMinSupported: '0.34.0',
    nextMinTrigger: '0.4.0-rc',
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

test('compat-policy: evaluateDshSupport and evaluateBetterSidebarSupport classify full lifecycle ranges', async () => {
  const { evaluateDshSupport, evaluateBetterSidebarSupport, compareVersionDirection } = await importCompat()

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

  assert.equal(evaluateBetterSidebarSupport('0.24.0'), 'unsupported')
  assert.equal(evaluateBetterSidebarSupport('0.25.0'), 'deprecated')
  assert.equal(evaluateBetterSidebarSupport('0.33.0'), 'deprecated')
  assert.equal(evaluateBetterSidebarSupport('0.34.0-alpha.4'), 'deprecated')
  assert.equal(evaluateBetterSidebarSupport('0.34.0'), 'supported')
  assert.equal(evaluateBetterSidebarSupport('0.35.1'), 'supported')
  assert.equal(evaluateBetterSidebarSupport('0.36.0'), 'supported')
  assert.equal(evaluateBetterSidebarSupport(''), 'unknown')
  assert.equal(evaluateBetterSidebarSupport(undefined), 'unknown')

  assert.equal(compareVersionDirection('0.34.0', '0.35.1'), 'local-older')
  assert.equal(compareVersionDirection('0.35.1', '0.34.0'), 'server-older')
  assert.equal(compareVersionDirection('0.34.0', '0.34.0'), 'equal')
  assert.equal(compareVersionDirection('unknown', '0.34.0'), 'unknown')
})
