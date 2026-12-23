import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_RM_RETRY_OPTIONS,
  createCleanupStack,
  patchGlobals,
  rmTempDirSync,
  withGlobalProps,
} from './helpers/cleanup.cjs'

const require = createRequire(import.meta.url)

test('cleanup.cjs supports both CJS require and ESM named imports', () => {
  const cjs = require('./helpers/cleanup.cjs')
  assert.equal(cjs.rmTempDirSync, rmTempDirSync)
  assert.equal(cjs.createCleanupStack, createCleanupStack)
  assert.equal(cjs.patchGlobals, patchGlobals)
  assert.equal(cjs.withGlobalProps, withGlobalProps)
  assert.deepEqual(DEFAULT_RM_RETRY_OPTIONS, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })
})

test('rmTempDirSync passes maxRetries and retryDelay and removes real temp directories', (t) => {
  const calls = []
  const mockRm = t.mock.method(fs, 'rmSync', (target, opts) => {
    calls.push({ target, opts })
  })
  rmTempDirSync('/tmp/fake-dir-a')
  rmTempDirSync('/tmp/fake-dir-b', { maxRetries: 9 })
  rmTempDirSync('')
  rmTempDirSync(null)
  mockRm.mock.restore()

  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], {
    target: '/tmp/fake-dir-a',
    opts: { recursive: true, force: true, maxRetries: 5, retryDelay: 50 },
  })
  assert.deepEqual(calls[1], {
    target: '/tmp/fake-dir-b',
    opts: { recursive: true, force: true, maxRetries: 9, retryDelay: 50 },
  })

  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-cleanup-helper-'))
  fs.writeFileSync(path.join(realDir, 'probe.txt'), 'ok', 'utf8')
  rmTempDirSync(realDir)
  assert.equal(fs.existsSync(realDir), false)
})

test('createCleanupStack executes sync and async callbacks in strict LIFO order', async () => {
  const registered = []
  const fakeT = { after: (fn) => registered.push(fn) }
  const order = []

  const cleanup = createCleanupStack(fakeT)
  assert.equal(registered.length, 1, 'should register a single t.after hook')

  cleanup.add(() => {
    order.push('first-rm-dir')
  })
  cleanup.add(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    order.push('second-close-server')
  })
  cleanup.defer(() => {
    order.push('third-stop-engine')
  })

  await registered[0]()
  assert.deepEqual(order, ['third-stop-engine', 'second-close-server', 'first-rm-dir'])
})

test('createCleanupStack runs remaining callbacks even when an earlier step throws', async () => {
  const order = []
  const cleanup = createCleanupStack()

  cleanup.add(() => {
    order.push('rm-dir')
  })
  cleanup.add(async () => {
    order.push('stop-2')
    throw new Error('stop-2 failed')
  })
  cleanup.add(() => {
    order.push('stop-1')
    throw new Error('stop-1 failed')
  })

  await assert.rejects(
    () => cleanup.run(),
    (err) => {
      assert.ok(err instanceof AggregateError)
      assert.equal(err.errors.length, 2)
      assert.equal(err.errors[0].message, 'stop-1 failed')
      assert.equal(err.errors[1].message, 'stop-2 failed')
      return true
    },
  )
  assert.deepEqual(order, ['stop-1', 'stop-2', 'rm-dir'])

  const singleCleanup = createCleanupStack()
  const singleOrder = []
  singleCleanup.add(() => {
    singleOrder.push('after-error')
  })
  singleCleanup.add(() => {
    singleOrder.push('boom')
    throw new Error('single failure')
  })
  await assert.rejects(() => singleCleanup.run(), /single failure/)
  assert.deepEqual(singleOrder, ['boom', 'after-error'])
})

test('patchGlobals and withGlobalProps delete absent keys without leaving undefined own properties', async () => {
  const ABSENT_KEY = '__zrTestAbsentGlobalProp__'
  const PRESENT_KEY = '__zrTestPresentGlobalProp__'

  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, ABSENT_KEY), false)
  globalThis[PRESENT_KEY] = 'original-value'
  try {
    const restore = patchGlobals({
      [ABSENT_KEY]: { mock: true },
      [PRESENT_KEY]: 'patched-value',
    })
    assert.deepEqual(globalThis[ABSENT_KEY], { mock: true })
    assert.equal(globalThis[PRESENT_KEY], 'patched-value')
    restore()
    assert.equal(Object.prototype.hasOwnProperty.call(globalThis, ABSENT_KEY), false)
    assert.equal(globalThis[PRESENT_KEY], 'original-value')

    const asyncVal = await withGlobalProps({ [ABSENT_KEY]: 42 }, async () => {
      assert.equal(globalThis[ABSENT_KEY], 42)
      return 'done'
    })
    assert.equal(asyncVal, 'done')
    assert.equal(Object.prototype.hasOwnProperty.call(globalThis, ABSENT_KEY), false)

    assert.throws(() => {
      withGlobalProps({ [ABSENT_KEY]: 'temp' }, () => {
        throw new Error('sync boom')
      })
    }, /sync boom/)
    assert.equal(Object.prototype.hasOwnProperty.call(globalThis, ABSENT_KEY), false)

    await assert.rejects(
      () => withGlobalProps({ [ABSENT_KEY]: 'temp-async' }, async () => {
        throw new Error('async boom')
      }),
      /async boom/,
    )
    assert.equal(Object.prototype.hasOwnProperty.call(globalThis, ABSENT_KEY), false)
  } finally {
    delete globalThis[ABSENT_KEY]
    delete globalThis[PRESENT_KEY]
  }
})

test('patchGlobals rolls back earlier changes when a later property cannot be replaced', () => {
  const target = {}
  Object.defineProperty(target, 'existing', { get: () => 'original', configurable: true })
  Object.defineProperty(target, 'locked', { value: 'unchanged' })
  const before = Object.getOwnPropertyDescriptors(target)
  assert.throws(() => patchGlobals({ existing: 1, added: 2, locked: 3 }, target), TypeError)
  assert.deepEqual(Object.getOwnPropertyDescriptors(target), before)
})
