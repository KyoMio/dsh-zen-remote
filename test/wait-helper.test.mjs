import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import http from 'node:http'
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { waitFor } from './helpers/wait.cjs'
import { closeServerGracefully } from './helpers/cleanup.cjs'

const require = createRequire(import.meta.url)

test('wait.cjs supports both CJS require and ESM named imports', () => {
  const cjs = require('./helpers/wait.cjs')
  assert.equal(cjs.waitFor, waitFor)
})

test('waitFor resolves immediately with truthy value without scheduling timers', async (t) => {
  let scheduled = 0
  const origSetTimeout = globalThis.setTimeout
  const mockSetTimeout = t.mock.method(globalThis, 'setTimeout', (...args) => {
    scheduled += 1
    return origSetTimeout(...args)
  })
  try {
    const syncResult = await waitFor(() => 'ready-now', { timeoutMs: 200, intervalMs: 10, label: 'sync-ready' })
    const asyncResult = await waitFor(async () => 42, { timeoutMs: 200, intervalMs: 10, label: 'async-ready' })
    assert.equal(syncResult, 'ready-now')
    assert.equal(asyncResult, 42)
    assert.equal(scheduled, 0)
  } finally {
    mockSetTimeout.mock.restore()
  }
})

test('waitFor polls until predicate becomes truthy and returns its value', async () => {
  let count = 0
  const result = await waitFor(
    () => {
      count += 1
      return count >= 3 ? { ok: true, count } : false
    },
    { timeoutMs: 500, intervalMs: 5, label: 'third attempt' },
  )
  assert.deepEqual(result, { ok: true, count: 3 })
})

test('waitFor fails fast on timeout with label and elapsed diagnostics and leaks no timers', async () => {
  const start = performance.now()
  await assert.rejects(
    () => waitFor(() => false, { timeoutMs: 30, intervalMs: 5, label: 'never ready signal' }),
    (err) => {
      assert.ok(err instanceof Error)
      assert.match(err.message, /never ready signal/)
      assert.match(err.message, /timeout: 30ms/)
      return true
    },
  )
  const elapsed = performance.now() - start
  assert.ok(elapsed < 1000, `timeout should fail fast, took ${elapsed}ms`)

  // Verify in a fresh child process that a timed-out waitFor leaves zero active timers
  // blocking process exit.
  const helperPath = fileURLToPath(new URL('./helpers/wait.cjs', import.meta.url))
  const script = `
    const { waitFor } = require(${JSON.stringify(helperPath)});
    (async () => {
      try {
        await waitFor(() => false, { timeoutMs: 25, intervalMs: 5, label: 'child-timeout' });
        process.exit(2);
      } catch (err) {
        if (!/child-timeout/.test(err.message)) process.exit(3);
      }
    })();
  `
  const proc = spawnSync(process.execPath, ['-e', script], { timeout: 5000, encoding: 'utf8' })
  assert.equal(proc.status, 0, `child process should exit cleanly without leaked timers: ${proc.stderr}`)
})

test('waitFor uses performance.now() monotonic clock and ignores Date.now() freezes or jumps', async (t) => {
  let fakeDateNow = 1_700_000_000_000
  const mockDateNow = t.mock.method(Date, 'now', () => {
    fakeDateNow -= 10_000
    return fakeDateNow
  })
  try {
    await assert.rejects(
      () => waitFor(() => false, { timeoutMs: 30, intervalMs: 5, label: 'monotonic-clock-check' }),
      /monotonic-clock-check/,
    )
  } finally {
    mockDateNow.mock.restore()
  }
})

test('waitFor re-evaluates predicate at deadline boundary to avoid false negatives', async (t) => {
  let ticks = 0
  let fakeNow = 1000
  const origSetTimeout = globalThis.setTimeout
  const mockPerfNow = t.mock.method(performance, 'now', () => fakeNow)
  const mockSetTimeout = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    return origSetTimeout(() => {
      // Advance monotonic clock past deadline (1000 + 100 = 1100) during the yield
      // so the second evaluation happens strictly after the deadline has elapsed.
      fakeNow = 1150
      fn(...args)
    }, ms)
  })
  try {
    const value = await waitFor(
      () => {
        ticks += 1
        if (ticks === 1) {
          fakeNow = 1050
          return false
        }
        assert.ok(performance.now() >= 1100, 're-evaluation should run after deadline has elapsed')
        return 'arrived-at-deadline'
      },
      { timeoutMs: 100, intervalMs: 1, label: 'deadline-boundary' },
    )
    assert.equal(value, 'arrived-at-deadline')
    assert.equal(ticks, 2)
  } finally {
    mockSetTimeout.mock.restore()
    mockPerfNow.mock.restore()
  }
})

test('waitFor supports intervalMs: 0 microtask yielding bounded by maxIterations', async () => {
  let microtaskCount = 0
  const resolved = await waitFor(
    () => {
      microtaskCount += 1
      return microtaskCount >= 4
    },
    { timeoutMs: 500, intervalMs: 0, maxIterations: 20, label: 'microtask-ready' },
  )
  assert.equal(resolved, true)
  assert.equal(microtaskCount, 4)

  let attempts = 0
  await assert.rejects(
    () => waitFor(
      () => {
        attempts += 1
        return false
      },
      { timeoutMs: 5000, intervalMs: 0, maxIterations: 5, label: 'microtask-bounded' },
    ),
    /microtask-bounded.*maxIterations: 5/,
  )
  assert.equal(attempts, 5)

  let defaultAttempts = 0
  await assert.rejects(
    () => waitFor(
      () => {
        defaultAttempts += 1
        return false
      },
      { timeoutMs: 5000, intervalMs: 0, label: 'microtask-default-cap' },
    ),
    /microtask-default-cap.*maxIterations: 10000/,
  )
  assert.equal(defaultAttempts, 10_000)
})

test('waitFor propagates predicate errors and validates arguments', async () => {
  await assert.rejects(
    () => waitFor(() => {
      throw new Error('predicate boom')
    }, { timeoutMs: 100, intervalMs: 5, label: 'boom' }),
    /predicate boom/,
  )

  await assert.rejects(() => waitFor(null), TypeError)
  await assert.rejects(() => waitFor(() => true, { timeoutMs: -1 }), RangeError)
  await assert.rejects(() => waitFor(() => true, { timeoutMs: Number.NaN }), RangeError)
  await assert.rejects(() => waitFor(() => true, { intervalMs: -5 }), RangeError)
  await assert.rejects(() => waitFor(() => true, { maxIterations: 0 }), RangeError)
})

test('waitFor supports positional timeoutMs, intervalMs, and eager/lazy label shorthands', async () => {
  let n = 0
  assert.equal(await waitFor(() => (++n >= 2 ? 'ok' : false), 500, 5), 'ok')
  await assert.rejects(
    () => waitFor(() => false, 25, 'positional-label'),
    /positional-label.*timeout: 25ms/,
  )
  await assert.rejects(
    () => waitFor(() => false, () => 'lazy-label-fn', 25),
    /lazy-label-fn.*timeout: 25ms/,
  )
})

test('closeServerGracefully closes idle undici fetch keep-alive sockets without stalling teardown', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const res = await fetch(`http://127.0.0.1:${port}/ping`)
  assert.equal(await res.text(), 'ok')

  const start = performance.now()
  await closeServerGracefully(server, 500)
  const elapsed = performance.now() - start
  assert.ok(elapsed < 400, `expected closeServerGracefully to tear down idle keep-alive promptly, took ${Math.round(elapsed)}ms`)
})
