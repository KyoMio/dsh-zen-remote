import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createCleanupStack } from './helpers/cleanup.cjs'
import {
  buildWindowsTaskkillArgs,
  buildNodeTestArgs,
  DEFAULT_TEST_TIMEOUT_MS,
  hasTestTimeoutArg,
  killProcessTree,
  LPT_PRIORITY_FILES,
  orderTestFiles,
  parseRunnerArgs,
  resolveConcurrency,
  resolveTestTimeoutMs,
  runTestFiles,
  selectRunnerFiles,
} from '../scripts/run-tests.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const runnerPath = join(repoRoot, 'scripts', 'run-tests.mjs')

function makeTempDir(tOrCleanup) {
  const dir = mkdtempSync(join(os.tmpdir(), 'zr-run-tests-'))
  if (typeof tOrCleanup?.rmTempDir === 'function') {
    tOrCleanup.rmTempDir(dir)
  } else {
    tOrCleanup.after(() => {
      rmSync(dir, { recursive: true, force: true })
    })
  }
  return dir
}

function writeFixture(dir, name, source) {
  writeFileSync(join(dir, name), source)
}

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))

async function waitForFile(path, attempts = 100, intervalMs = 50) {
  for (let i = 0; i < attempts; i += 1) {
    if (existsSync(path)) return true
    await delay(intervalMs)
  }
  return false
}

async function waitForProcessGone(pid, attempts = 100, intervalMs = 50) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error && error.code === 'ESRCH') return true
    }
    await delay(intervalMs)
  }
  return false
}

function runCli(args, { cwd = repoRoot } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [runnerPath, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdoutChunks = []
    const stderrChunks = []
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk))
    child.on('close', (code, signal) => {
      resolveRun({
        child,
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
  })
}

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
    'test/wizard-ui.test.mjs',
    'test/sw.test.cjs',
    'test/repo-path-references.test.mjs',
    'test/run-tests.test.mjs',
  ])
})

test('LPT_PRIORITY_FILES lists unique test/*.test.{cjs,mjs} entries', () => {
  assert.ok(LPT_PRIORITY_FILES.length > 0, 'LPT_PRIORITY_FILES must not be empty')
  assert.equal(new Set(LPT_PRIORITY_FILES).size, LPT_PRIORITY_FILES.length, 'LPT_PRIORITY_FILES must not contain duplicates')
  for (const file of LPT_PRIORITY_FILES) {
    assert.match(file, /^test\/[^/]+\.test\.(?:cjs|mjs)$/, `unexpected priority entry: ${file}`)
  }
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
  assert.equal(
    resolveConcurrency({ env: { CI: 'true', ZR_TEST_CONCURRENCY: '2147483647' }, platform: 'linux', availableParallelism: 8 }),
    2147483647,
  )
  assert.equal(
    resolveConcurrency({ env: { CI: 'true', ZR_TEST_CONCURRENCY: '2147483647.5' }, platform: 'linux', availableParallelism: 8 }),
    4,
  )
  assert.equal(
    resolveConcurrency({ env: { CI: 'true', ZR_TEST_CONCURRENCY: '2147483648' }, platform: 'linux', availableParallelism: 8 }),
    4,
  )
  assert.equal(
    resolveConcurrency({ env: { CI: 'true', ZR_TEST_CONCURRENCY: '1e80' }, platform: 'win32', availableParallelism: 8 }),
    2,
  )
})

test('resolveTestTimeoutMs supports default, custom overrides, explicit disable, and invalid fallback', () => {
  assert.equal(DEFAULT_TEST_TIMEOUT_MS, 300000)
  assert.equal(resolveTestTimeoutMs({}), 300000)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '' }), 300000)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '360000' }), 360000)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '45000.8' }), 45000)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '0.5' }), 300000)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '1' }), 1)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '2147483647' }), 2147483647)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '2147483648' }), 300000)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '0' }), null)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: 'false' }), null)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: 'OFF' }), null)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: '-10' }), 300000)
  assert.equal(resolveTestTimeoutMs({ ZR_TEST_TIMEOUT_MS: 'not-a-number' }), 300000)
})

test('buildNodeTestArgs injects default --test-timeout and skips it when provided via CLI or disabled', () => {
  assert.equal(hasTestTimeoutArg(['--test-timeout=60000']), true)
  assert.equal(hasTestTimeoutArg(['--test-timeout', '60000']), true)
  assert.equal(hasTestTimeoutArg(['--test-name-pattern=foo']), false)

  assert.deepEqual(
    buildNodeTestArgs({
      concurrency: 4,
      timeoutMs: 300000,
      extraArgs: ['--test-name-pattern=foo'],
      testFiles: ['test/run-tests.test.mjs'],
    }),
    ['--test', '--test-concurrency=4', '--test-timeout=300000', '--test-name-pattern=foo', 'test/run-tests.test.mjs'],
  )

  assert.deepEqual(
    buildNodeTestArgs({
      concurrency: 2,
      timeoutMs: 300000,
      extraArgs: ['--test-timeout=30000'],
      testFiles: ['test/run-tests.test.mjs'],
    }),
    ['--test', '--test-concurrency=2', '--test-timeout=30000', 'test/run-tests.test.mjs'],
  )

  assert.deepEqual(
    buildNodeTestArgs({
      concurrency: 2,
      timeoutMs: 300000,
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

test('runTestFiles launches files in the provided LPT order before Node can re-sort them', async (t) => {
  const dir = makeTempDir(t)
  const orderFile = join(dir, 'order.log')
  for (const name of ['z.test.cjs', 'a.test.cjs']) {
    writeFixture(dir, name, `
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
fs.appendFileSync(path.join(__dirname, 'order.log'), '${name}\\n')
test('${name}', () => {})
`)
  }

  const summary = await runTestFiles({
    files: ['z.test.cjs', 'a.test.cjs'],
    concurrency: 1,
    timeoutMs: 5000,
    extraArgs: [],
    cwd: dir,
  })

  assert.equal(summary.total, 2)
  assert.equal(summary.passed, 2)
  assert.equal(summary.failed, 0)
  assert.equal(summary.timedOut, 0)
  assert.equal(readFileSync(orderFile, 'utf8'), 'z.test.cjs\na.test.cjs\n')
})

test('runTestFiles enforces whole-file timeout across cumulative tests and kills open-handle hangs', async (t) => {
  const dir = makeTempDir(t)
  writeFixture(dir, 'slow.test.cjs', `
const { test } = require('node:test')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
test('first', async () => { await delay(150) })
test('second', async () => { await delay(150) })
`)
  writeFixture(dir, 'hang.test.cjs', `
const { test } = require('node:test')
test('ok', () => {})
setInterval(() => {}, 1000)
`)

  const slowTimedOut = await runTestFiles({
    files: ['slow.test.cjs'],
    concurrency: 1,
    timeoutMs: 250,
    extraArgs: [],
    cwd: dir,
    killGraceMs: 500,
  })
  assert.equal(slowTimedOut.total, 1)
  assert.equal(slowTimedOut.passed, 0)
  assert.equal(slowTimedOut.failed, 0)
  assert.equal(slowTimedOut.timedOut, 1)
  assert.equal(slowTimedOut.results[0].status, 'timedOut')
  assert.equal(slowTimedOut.results[0].timedOut, true)

  const hangTimedOut = await runTestFiles({
    files: ['hang.test.cjs'],
    concurrency: 1,
    timeoutMs: 250,
    extraArgs: [],
    cwd: dir,
    killGraceMs: 500,
  })
  assert.equal(hangTimedOut.total, 1)
  assert.equal(hangTimedOut.passed, 0)
  assert.equal(hangTimedOut.failed, 0)
  assert.equal(hangTimedOut.timedOut, 1)
  assert.equal(hangTimedOut.results[0].status, 'timedOut')

  const slowUnbounded = await runTestFiles({
    files: ['slow.test.cjs'],
    concurrency: 1,
    timeoutMs: null,
    extraArgs: [],
    cwd: dir,
  })
  assert.equal(slowUnbounded.total, 1)
  assert.equal(slowUnbounded.passed, 1)
  assert.equal(slowUnbounded.failed, 0)
  assert.equal(slowUnbounded.timedOut, 0)
  assert.equal(slowUnbounded.results[0].status, 'passed')
})

function createControlledTimers() {
  let now = 0
  let nextId = 1
  const timers = new Map()
  return {
    setTimeoutImpl(fn, ms = 0) {
      const id = nextId
      nextId += 1
      const entry = {
        id,
        fn,
        dueAt: now + Math.max(0, Number(ms) || 0),
        unref() {
          return this
        },
      }
      timers.set(id, entry)
      return entry
    },
    clearTimeoutImpl(timer) {
      if (timer !== null && typeof timer === 'object' && 'id' in timer) {
        timers.delete(timer.id)
      }
    },
    advance(ms) {
      now += ms
      while (true) {
        let next = null
        for (const entry of timers.values()) {
          if (
            entry.dueAt <= now
            && (next === null || entry.dueAt < next.dueAt || (entry.dueAt === next.dueAt && entry.id < next.id))
          ) {
            next = entry
          }
        }
        if (next === null) break
        timers.delete(next.id)
        next.fn()
      }
    },
    pendingCount() {
      return timers.size
    },
  }
}

test('runTestFiles kills surviving grandchildren when a file times out', async (t) => {
  const cleanup = createCleanupStack(t)
  const dir = makeTempDir(cleanup)
  writeFixture(dir, 'grandchild.cjs', `
process.on('SIGTERM', () => {})
setInterval(() => {}, 1000)
if (typeof process.send === 'function') process.send('ready')
`)
  writeFixture(dir, 'tree.test.cjs', `
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const grandchild = spawn(process.execPath, [path.join(__dirname, 'grandchild.cjs')], {
  stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
})
const ready = new Promise((resolve, reject) => {
  grandchild.once('message', (msg) => {
    if (msg === 'ready') resolve()
  })
  grandchild.once('error', reject)
  grandchild.once('exit', (code, signal) => reject(new Error(\`grandchild exited early: \${code}/\${signal}\`)))
})
test('leaves grandchild running', async () => {
  await ready
  const pidFile = path.join(__dirname, 'grandchild.pid')
  const tmpFile = \`\${pidFile}.tmp\`
  fs.writeFileSync(tmpFile, String(grandchild.pid))
  fs.renameSync(tmpFile, pidFile)
})
`)

  const timeoutMs = 400
  const killGraceMs = 200
  const timers = createControlledTimers()
  const pidFile = join(dir, 'grandchild.pid')
  let settledSummary = null

  const summaryPromise = runTestFiles({
    files: ['tree.test.cjs'],
    concurrency: 1,
    timeoutMs,
    extraArgs: [],
    cwd: dir,
    killGraceMs,
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
  })
  summaryPromise.then((res) => {
    settledSummary = res
  })
  cleanup.add(async () => {
    if (settledSummary === null) {
      timers.advance(timeoutMs)
      timers.advance(killGraceMs)
      await summaryPromise
    }
  })

  const startupBudgetMs = 15_000
  const startupStartedAt = performance.now()
  while (!existsSync(pidFile) && settledSummary === null && performance.now() - startupStartedAt < startupBudgetMs) {
    await delay(25)
  }

  if (!existsSync(pidFile)) {
    const elapsedMs = Math.round(performance.now() - startupStartedAt)
    if (settledSummary === null) {
      timers.advance(timeoutMs)
      timers.advance(killGraceMs)
      settledSummary = await summaryPromise
    }
    const result = settledSummary.results[0]
    assert.fail(
      `grandchild.pid was not published within ${elapsedMs}ms `
      + `(status=${result?.status}, exitCode=${result?.exitCode}, signal=${result?.signal})\n`
      + `stdout:\n${result?.stdout ?? ''}\nstderr:\n${result?.stderr ?? ''}`,
    )
  }

  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  assert.ok(Number.isInteger(pid) && pid > 0, `expected valid grandchild pid, got ${pid}`)
  cleanup.add(() => {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  })

  assert.equal(settledSummary, null, 'runner should not time out before controlled clock advances')
  assert.equal(timers.pendingCount(), 1, 'runner timeout timer should be armed before advancing clock')

  timers.advance(timeoutMs)
  timers.advance(killGraceMs)
  const summary = await summaryPromise

  assert.equal(summary.timedOut, 1)
  assert.equal(summary.results[0].status, 'timedOut')
  assert.equal(timers.pendingCount(), 0)
  assert.equal(await waitForProcessGone(pid), true, `grandchild ${pid} should be terminated with the process tree`)
})

test('parseRunnerArgs and selectRunnerFiles handle shard flags and explicit test files', () => {
  assert.deepEqual(parseRunnerArgs(['--test-shard=2/2', '--test-name-pattern=foo']), {
    extraArgs: ['--test-name-pattern=foo'],
    explicitFiles: [],
    shard: { index: 2, total: 2 },
  })
  assert.deepEqual(parseRunnerArgs(['--test-shard', '1/3', 'fixtures/a.test.cjs']), {
    extraArgs: [],
    explicitFiles: ['fixtures/a.test.cjs'],
    shard: { index: 1, total: 3 },
  })
  assert.throws(() => parseRunnerArgs(['--test-shard=3/2']), /--test-shard/)
  assert.throws(() => parseRunnerArgs(['--test-shard=0/2']), /--test-shard/)
  assert.throws(() => parseRunnerArgs(['--test-shard=abc']), /--test-shard/)
  assert.throws(() => parseRunnerArgs(['--test-shard=9007199254740993/9007199254740992']), /--test-shard/)
  assert.throws(
    () => parseRunnerArgs(['test/run-tests.test.mjs', '--test-reporter=spec', '--test-reporter-destination']),
    /缺少参数值/,
  )
  assert.throws(
    () => parseRunnerArgs(['test/run-tests.test.mjs', '--test_reporter_destination']),
    /缺少参数值/,
  )
  assert.throws(
    () => parseRunnerArgs(['test/run-tests.test.mjs', '--test-shard=2/2', '--test-reporter', '--test-reporter-destination']),
    /缺少参数值/,
  )
  assert.throws(
    () => parseRunnerArgs(['test/run-tests.test.mjs', '--test-shard=2/2', '--stack-trace-limit']),
    /缺少参数值/,
  )

  assert.deepEqual(parseRunnerArgs(['--test_shard=2/2', '--test-name-pattern=orderTestFiles']), {
    extraArgs: ['--test-name-pattern=orderTestFiles'],
    explicitFiles: [],
    shard: { index: 2, total: 2 },
  })
  assert.deepEqual(parseRunnerArgs(['--test_shard', '2/2', '--test_name_pattern', 'foo']), {
    extraArgs: ['--test_name_pattern', 'foo'],
    explicitFiles: [],
    shard: { index: 2, total: 2 },
  })
  assert.deepEqual(parseRunnerArgs(['--test-name-pattern', '-foo']), {
    extraArgs: ['--test-name-pattern', '-foo'],
    explicitFiles: [],
    shard: null,
  })

  assert.deepEqual(parseRunnerArgs(['--import', 'node:assert', '--conditions', 'development']), {
    extraArgs: ['--import', 'node:assert', '--conditions', 'development'],
    explicitFiles: [],
    shard: null,
  })
  assert.deepEqual(parseRunnerArgs(['--require', './setup.cjs', '-r', './other.cjs']), {
    extraArgs: ['--require', './setup.cjs', '-r', './other.cjs'],
    explicitFiles: [],
    shard: null,
  })
  assert.deepEqual(parseRunnerArgs(['--allow-fs-read', 'test/sw.test.cjs', 'test/run-tests.test.mjs']), {
    extraArgs: ['--allow-fs-read', 'test/sw.test.cjs'],
    explicitFiles: ['test/run-tests.test.mjs'],
    shard: null,
  })
  assert.deepEqual(
    parseRunnerArgs(['--experimental-test-tag-filter', 'slow', '--test-random-seed', '42', 'test/run-tests.test.mjs']),
    {
      extraArgs: ['--experimental-test-tag-filter', 'slow', '--test-random-seed', '42'],
      explicitFiles: ['test/run-tests.test.mjs'],
      shard: null,
    },
  )
  assert.deepEqual(parseRunnerArgs(['--unknown-flag', 'some-value', '--unknown-switch', 'fixtures/a.test.cjs']), {
    extraArgs: ['--unknown-flag', 'some-value', '--unknown-switch'],
    explicitFiles: ['fixtures/a.test.cjs'],
    shard: null,
  })
  assert.deepEqual(parseRunnerArgs(['--', '--test-shard=2/2', 'fixtures/a.test.cjs']), {
    extraArgs: [],
    explicitFiles: ['--test-shard=2/2', 'fixtures/a.test.cjs'],
    shard: null,
  })

  assert.deepEqual(
    selectRunnerFiles({ discoveredFiles: ['fixtures/a.test.cjs', 'fixtures/b.test.cjs'], shard: { index: 2, total: 2 } }),
    ['fixtures/b.test.cjs'],
  )
  assert.deepEqual(
    selectRunnerFiles({
      discoveredFiles: ['fixtures/unused.test.cjs'],
      explicitFiles: ['fixtures/b.test.cjs', 'fixtures/a.test.cjs', 'fixtures/b.test.cjs'],
    }),
    ['fixtures/a.test.cjs', 'fixtures/b.test.cjs'],
  )

  const absoluteRunTests = join(repoRoot, 'test', 'run-tests.test.mjs')
  assert.deepEqual(
    selectRunnerFiles({
      discoveredFiles: [],
      explicitFiles: ['test/run-tests.test.mjs', './test/run-tests.test.mjs', absoluteRunTests],
    }),
    ['test/run-tests.test.mjs'],
  )
  assert.deepEqual(
    selectRunnerFiles({
      discoveredFiles: [],
      explicitFiles: ['./test/run-tests.test.mjs', 'test/repo-path-references.test.mjs'],
      shard: { index: 1, total: 2 },
    }),
    ['test/repo-path-references.test.mjs'],
  )
})

test('killProcessTree uses taskkill /pid <pid> /T /F on win32 and falls back to child.kill', () => {
  assert.deepEqual(buildWindowsTaskkillArgs(4321), ['/pid', '4321', '/T', '/F'])

  const spawnCalls = []
  const fallbackCalls = []
  const child = {
    pid: 4321,
    kill: (...args) => {
      fallbackCalls.push(args)
      return true
    },
  }

  killProcessTree(child, 'SIGKILL', 'win32', {
    spawnSyncImpl: (command, args, options) => {
      spawnCalls.push({ command, args, options })
      return { status: 0 }
    },
  })
  assert.deepEqual(spawnCalls, [{
    command: 'taskkill',
    args: ['/pid', '4321', '/T', '/F'],
    options: { stdio: 'ignore', windowsHide: true },
  }])
  assert.deepEqual(fallbackCalls, [])

  killProcessTree(child, 'SIGKILL', 'win32', {
    spawnSyncImpl: () => ({ status: 1 }),
  })
  assert.deepEqual(fallbackCalls, [[]])

  killProcessTree(child, 'SIGKILL', 'win32', {
    spawnSyncImpl: () => {
      throw new Error('taskkill unavailable')
    },
  })
  assert.deepEqual(fallbackCalls, [[], []])
})

test('CLI --test-shard=2/2 runs only the selected shard files and invalid shard exits non-zero', async (t) => {
  const dir = makeTempDir(t)
  for (const name of ['a', 'b']) {
    writeFixture(dir, `${name}.test.cjs`, `
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
fs.appendFileSync(path.join(__dirname, 'runs.log'), '${name}\\n')
test('${name}', () => {})
`)
  }
  const files = ['a.test.cjs', 'b.test.cjs'].map((name) => join(dir, name))

  const sharded = await runCli([...files, '--test-shard=2/2'])
  assert.equal(sharded.code, 0, sharded.stderr)
  assert.match(sharded.stdout, /测试总览：1 个文件/)
  assert.equal(readFileSync(join(dir, 'runs.log'), 'utf8'), 'b\n')

  const invalid = await runCli(['--test-shard=3/2'])
  assert.notEqual(invalid.code, 0)
  assert.match(invalid.stderr, /--test-shard/)
})

test('CLI rejects VALUE_FLAGS without a value and keeps -- explicit file lookalikes as files', async () => {
  const missingValue = await runCli(['test/run-tests.test.mjs', '--test-reporter=spec', '--test-reporter-destination'])
  assert.notEqual(missingValue.code, 0)
  assert.match(missingValue.stderr, /缺少参数值/)

  const missingBeforeFlag = await runCli([
    'test/run-tests.test.mjs',
    '--test-shard=2/2',
    '--test-reporter',
    '--test-reporter-destination',
  ])
  assert.notEqual(missingBeforeFlag.code, 0)
  assert.match(missingBeforeFlag.stderr, /缺少参数值/)

  const missingStackLimit = await runCli(['test/run-tests.test.mjs', '--test-shard=2/2', '--stack-trace-limit'])
  assert.notEqual(missingStackLimit.code, 0)
  assert.match(missingStackLimit.stderr, /缺少参数值/)

  const optionLikeFile = await runCli(['--', '--version'])
  assert.notEqual(optionLikeFile.code, 0)
  assert.doesNotMatch(optionLikeFile.stdout, /^v\d+\.\d+\.\d+/m)
  assert.match(optionLikeFile.stderr, /Could not find '--version'/)
})

test('CLI runs an explicit file once and keeps child stderr separate from stdout', async (t) => {
  const dir = makeTempDir(t)
  const file = join(dir, 'single.test.cjs')
  writeFixture(dir, 'single.test.cjs', `
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
fs.appendFileSync(path.join(__dirname, 'runs.log'), 'run\\n')
test('writes to stderr', () => {
  process.stdout.write('STDOUT_MARK\\n')
  process.stderr.write('STDERR_MARK\\n')
})
`)

  const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number)
  const isolationArgs = nodeMajor >= 24
    ? ['--test-isolation=none']
    : (nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 8))
        ? ['--experimental-test-isolation=none']
        : []
  const result = await runCli([file, ...isolationArgs])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(readFileSync(join(dir, 'runs.log'), 'utf8'), 'run\n')
  assert.match(result.stdout, /STDOUT_MARK/)
  if (isolationArgs.length === 0) {
    assert.match(result.stdout + result.stderr, /STDERR_MARK/)
    return t.skip('separate stderr requires test isolation control on Node.js 22.8 or later')
  }
  assert.doesNotMatch(result.stdout, /STDERR_MARK/)
  assert.match(result.stderr, /STDERR_MARK/)
})

test('CLI SIGTERM cancels in-flight child process tree and exits with conventional code', {
  skip: process.platform === 'win32' ? 'Windows does not deliver SIGTERM to JS signal handlers' : false,
}, async (t) => {
  const cleanup = createCleanupStack(t)
  const dir = makeTempDir(cleanup)
  writeFixture(dir, 'cancel.test.cjs', `
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
fs.writeFileSync(path.join(__dirname, 'grandchild.pid'), String(grandchild.pid))
fs.writeFileSync(path.join(__dirname, 'ready.txt'), 'ready')
test('hangs until cancelled', () => {})
`)

  const child = spawn(process.execPath, [runnerPath, join(dir, 'cancel.test.cjs')], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const closed = new Promise((resolveClose) => {
    child.on('close', (code, signal) => resolveClose({ code, signal }))
  })
  cleanup.add(() => {
    try {
      child.kill('SIGKILL')
    } catch {}
  })

  assert.equal(await waitForFile(join(dir, 'ready.txt')), true, 'cancellation fixture should start')
  const pid = Number(readFileSync(join(dir, 'grandchild.pid'), 'utf8'))
  cleanup.add(() => {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  })

  process.kill(child.pid, 'SIGTERM')
  const { code } = await closed

  assert.equal(code, 143, `stdout=${stdout}\nstderr=${stderr}`)
  assert.equal(await waitForProcessGone(pid), true, `grandchild ${pid} should be terminated on SIGTERM`)
})
