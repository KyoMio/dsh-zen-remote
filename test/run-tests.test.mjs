import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildNodeTestArgs,
  DEFAULT_TEST_TIMEOUT_MS,
  hasTestTimeoutArg,
  LPT_PRIORITY_FILES,
  orderTestFiles,
  resolveConcurrency,
  resolveTestTimeoutMs,
} from '../scripts/run-tests.mjs'

test('orderTestFiles dispatches LPT priority files first and sorts remaining files alphabetically', () => {
  const discovered = [
    'test/run-tests.test.mjs',
    'test/telemetry.test.cjs',
    'test/repo-path-references.test.mjs',
    'test/sw.test.cjs',
    'test/excuse-comments-guard.test.cjs',
    'test/wizard-ui.test.mjs',
  ]

  const ordered = orderTestFiles(discovered)

  assert.deepEqual(ordered, [
    'test/excuse-comments-guard.test.cjs',
    'test/wizard-ui.test.mjs',
    'test/sw.test.cjs',
    'test/telemetry.test.cjs',
    'test/repo-path-references.test.mjs',
    'test/run-tests.test.mjs',
  ])
})

test('orderTestFiles gracefully ignores missing priority entries and normalizes Windows separators', () => {
  const customPriority = [
    'fixtures/non-existent-heavy.test.mjs',
    'test/wizard-ui.test.mjs',
    'fixtures/also-missing.test.cjs',
    'test/sw.test.cjs',
  ]
  const discovered = [
    'test\\run-tests.test.mjs',
    'test\\sw.test.cjs',
    'test\\repo-path-references.test.mjs',
    'test\\wizard-ui.test.mjs',
  ]

  const ordered = orderTestFiles(discovered, customPriority)

  assert.deepEqual(ordered, [
    'test\\wizard-ui.test.mjs',
    'test\\sw.test.cjs',
    'test\\repo-path-references.test.mjs',
    'test\\run-tests.test.mjs',
  ])
  assert.equal(LPT_PRIORITY_FILES[0], 'test/excuse-comments-guard.test.cjs')
})

test('resolveConcurrency applies OS-aware CI defaults, local caps, and ZR_TEST_CONCURRENCY overrides', () => {
  assert.equal(resolveConcurrency({ env: { CI: 'true' }, platform: 'win32', availableParallelism: 8 }), 2)
  assert.equal(resolveConcurrency({ env: { CI: '1' }, platform: 'win32', availableParallelism: 1 }), 1)
  assert.equal(resolveConcurrency({ env: { CI: 'true' }, platform: 'linux', availableParallelism: 8 }), 4)
  assert.equal(resolveConcurrency({ env: { CI: 'true' }, platform: 'darwin', availableParallelism: 8 }), 4)
  assert.equal(resolveConcurrency({ env: {}, platform: 'win32', availableParallelism: 8 }), 6)
  assert.equal(resolveConcurrency({ env: { CI: 'false' }, platform: 'linux', availableParallelism: 8 }), 6)
  assert.equal(resolveConcurrency({ env: { CI: '0' }, platform: 'darwin', availableParallelism: 3 }), 3)

  assert.equal(
    resolveConcurrency({ env: { CI: 'true', ZR_TEST_CONCURRENCY: '5' }, platform: 'win32', availableParallelism: 2 }),
    5,
  )
  assert.equal(
    resolveConcurrency({ env: { ZR_TEST_CONCURRENCY: '3.9' }, platform: 'linux', availableParallelism: 8 }),
    3,
  )
  assert.equal(
    resolveConcurrency({ env: { CI: 'true', ZR_TEST_CONCURRENCY: '0' }, platform: 'win32', availableParallelism: 8 }),
    2,
  )
  assert.equal(
    resolveConcurrency({ env: { CI: 'true', ZR_TEST_CONCURRENCY: 'invalid' }, platform: 'linux', availableParallelism: 8 }),
    4,
  )
})

test('resolveTestTimeoutMs supports default, custom overrides, explicit disable, and invalid fallback', () => {
  assert.equal(DEFAULT_TEST_TIMEOUT_MS, 120000)
  assert.equal(resolveTestTimeoutMs({}), 120000)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '' }), 120000)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '180000' }), 180000)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '45000.8' }), 45000)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '0' }), null)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: 'false' }), null)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: 'OFF' }), null)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '-10' }), 120000)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: 'not-a-number' }), 120000)
})

test('buildNodeTestArgs injects default --test-timeout and skips it when provided via CLI or disabled', () => {
  assert.equal(hasTestTimeoutArg(['--test-timeout=60000']), true)
  assert.equal(hasTestTimeoutArg(['--test-timeout', '60000']), true)
  assert.equal(hasTestTimeoutArg(['--test-name-pattern=foo']), false)

  assert.deepEqual(
    buildNodeTestArgs({
      concurrency: 4,
      timeoutMs: 120000,
      extraArgs: ['--test-name-pattern=foo'],
      testFiles: ['test/run-tests.test.mjs'],
    }),
    ['--test', '--test-concurrency=4', '--test-timeout=120000', '--test-name-pattern=foo', 'test/run-tests.test.mjs'],
  )

  assert.deepEqual(
    buildNodeTestArgs({
      concurrency: 2,
      timeoutMs: 120000,
      extraArgs: ['--test-timeout=30000'],
      testFiles: ['test/run-tests.test.mjs'],
    }),
    ['--test', '--test-concurrency=2', '--test-timeout=30000', 'test/run-tests.test.mjs'],
  )

  assert.deepEqual(
    buildNodeTestArgs({
      concurrency: 2,
      timeoutMs: 120000,
      extraArgs: ['--test-timeout', '30000'],
      testFiles: ['test/run-tests.test.mjs'],
    }),
    ['--test', '--test-concurrency=2', '--test-timeout', '30000', 'test/run-tests.test.mjs'],
  )

  assert.deepEqual(
    buildNodeTestArgs({
      concurrency: 6,
      timeoutMs: null,
      extraArgs: [],
      testFiles: ['test/run-tests.test.mjs'],
    }),
    ['--test', '--test-concurrency=6', 'test/run-tests.test.mjs'],
  )
})
