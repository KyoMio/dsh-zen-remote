import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_TEST_TIMEOUT_MS,
  buildNodeTestArgs,
  orderTestFiles,
  resolveConcurrency,
  resolveTimeoutMs,
} from '../scripts/run-tests.mjs'

test('orderTestFiles schedules known heavy suites first, ignores missing entries, and sorts remaining alphabetically', () => {
  const discovered = [
    'zeta.test.cjs',
    'alpha.test.mjs',
    'gateway.test.cjs',
    'middle.test.cjs',
    'wizard-ui.test.mjs',
  ]
  const priority = ['missing.test.cjs', 'gateway.test.cjs', 'wizard-ui.test.mjs', 'also-missing.test.cjs']
  assert.deepEqual(orderTestFiles(discovered, priority), [
    'gateway.test.cjs',
    'wizard-ui.test.mjs',
    'alpha.test.mjs',
    'middle.test.cjs',
    'zeta.test.cjs',
  ])
})

test('resolveConcurrency uses OS-aware defaults (Windows CI=2, Linux/macOS CI=4, local=6) and respects ZR_TEST_CONCURRENCY', () => {
  assert.equal(resolveConcurrency({ env: { CI: 'true' }, platform: 'win32', parallelism: 8 }), 2)
  assert.equal(resolveConcurrency({ env: { CI: 'true' }, platform: 'linux', parallelism: 8 }), 4)
  assert.equal(resolveConcurrency({ env: { CI: '1' }, platform: 'darwin', parallelism: 8 }), 4)
  assert.equal(resolveConcurrency({ env: {}, platform: 'win32', parallelism: 8 }), 6)
  assert.equal(resolveConcurrency({ env: { CI: 'false' }, platform: 'linux', parallelism: 8 }), 6)
  assert.equal(resolveConcurrency({ env: {}, platform: 'linux', parallelism: 2 }), 2)
  assert.equal(
    resolveConcurrency({ env: { CI: 'true', ZR_TEST_CONCURRENCY: '5' }, platform: 'win32', parallelism: 2 }),
    5,
  )
})

test('resolveTimeoutMs and buildNodeTestArgs forward default --test-timeout=120000 and avoid duplicate flags', () => {
  assert.equal(resolveTimeoutMs({}), DEFAULT_TEST_TIMEOUT_MS)
  assert.equal(resolveTimeoutMs({ ZR_TEST_TIMEOUT_MS: '45000' }), 45_000)
  assert.equal(resolveTimeoutMs({ ZR_TEST_TIMEOUT_MS: '0' }), 0)

  assert.deepEqual(
    buildNodeTestArgs({ concurrency: 4, testFiles: ['test/run-tests.test.mjs'] }),
    ['--test', '--test-concurrency=4', '--test-timeout=120000', 'test/run-tests.test.mjs'],
  )
  assert.deepEqual(
    buildNodeTestArgs({ concurrency: 2, timeoutMs: 0, testFiles: ['test/run-tests.test.mjs'] }),
    ['--test', '--test-concurrency=2', 'test/run-tests.test.mjs'],
  )
  assert.deepEqual(
    buildNodeTestArgs({
      concurrency: 4,
      extraArgs: ['--test-timeout=30000'],
      testFiles: ['test/run-tests.test.mjs'],
    }),
    ['--test', '--test-concurrency=4', '--test-timeout=30000', 'test/run-tests.test.mjs'],
  )
  assert.deepEqual(
    buildNodeTestArgs({
      concurrency: 4,
      extraArgs: ['--test-timeout', '30000'],
      testFiles: ['test/run-tests.test.mjs'],
    }),
    ['--test', '--test-concurrency=4', '--test-timeout', '30000', 'test/run-tests.test.mjs'],
  )
})
