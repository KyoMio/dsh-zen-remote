'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  createTimerSlot,
  computeBackoffDelay,
  createAttemptMetricGuard,
} = require('../lib/timer-primitives.js')

function createFakeClock() {
  let nextId = 1
  const pending = new Map()
  return {
    pending,
    setTimeout(fn, ms) {
      const id = nextId++
      const handle = { id, fn, ms, unreffed: false, unref() { this.unreffed = true } }
      pending.set(id, handle)
      return handle
    },
    clearTimeout(handle) {
      if (handle && typeof handle.id === 'number') pending.delete(handle.id)
    },
    fireAll() {
      const entries = [...pending.values()]
      pending.clear()
      for (const entry of entries) entry.fn()
    },
  }
}

test('createTimerSlot binds single callback ownership and honors schedule, scheduleIfIdle, cancel, and dispose', () => {
  const clock = createFakeClock()
  let fires = 0
  const slot = createTimerSlot(() => { fires += 1 }, clock)

  assert.equal(slot.isScheduled(), false)
  slot.schedule(250, { unref: true })
  assert.equal(slot.isScheduled(), true)
  assert.equal(clock.pending.size, 1)
  const [firstHandle] = [...clock.pending.values()]
  assert.equal(firstHandle.ms, 250)
  assert.equal(firstHandle.unreffed, true)

  // scheduleIfIdle is a no-op while already armed
  assert.equal(slot.scheduleIfIdle(100), false)
  assert.equal(clock.pending.size, 1)
  assert.equal([...clock.pending.values()][0].id, firstHandle.id)

  // schedule replaces previous timer cleanly
  slot.schedule(500)
  assert.equal(clock.pending.size, 1)
  assert.notEqual([...clock.pending.values()][0].id, firstHandle.id)

  // firing clears scheduled state before invoking callback, allowing re-entry
  let reentered = false
  const reentrantSlot = createTimerSlot(() => {
    assert.equal(reentrantSlot.isScheduled(), false)
    if (!reentered) {
      reentered = true
      reentrantSlot.schedule(300)
    }
  }, clock)
  reentrantSlot.schedule(100)
  clock.fireAll()
  assert.equal(fires, 1)
  assert.equal(slot.isScheduled(), false)
  assert.equal(reentered, true)
  assert.equal(reentrantSlot.isScheduled(), true)

  // cancel disarms without firing
  reentrantSlot.cancel()
  assert.equal(reentrantSlot.isScheduled(), false)
  assert.equal(clock.pending.size, 0)

  // scheduleIfIdle arms when idle
  assert.equal(slot.scheduleIfIdle(400), true)
  assert.equal(slot.isScheduled(), true)

  // dispose cancels pending timer and blocks all future scheduling
  slot.dispose()
  assert.equal(slot.isScheduled(), false)
  assert.equal(clock.pending.size, 0)
  slot.schedule(100)
  assert.equal(slot.scheduleIfIdle(100), false)
  assert.equal(slot.isScheduled(), false)
  assert.equal(clock.pending.size, 0)
})

test('computeBackoffDelay guarantees upward-only jitter and never drops below base or minMs', () => {
  const clockSkewSteps = [60_000, 120_000, 300_000, 600_000]

  // Deterministic mode (jitter: 'none')
  assert.equal(computeBackoffDelay(clockSkewSteps, 1, { jitter: 'none' }), 60_000)
  assert.equal(computeBackoffDelay(clockSkewSteps, 2, { jitter: 'none' }), 120_000)
  assert.equal(computeBackoffDelay(clockSkewSteps, 3, { jitter: 'none' }), 300_000)
  assert.equal(computeBackoffDelay(clockSkewSteps, 4, { jitter: 'none' }), 600_000)
  assert.equal(computeBackoffDelay(clockSkewSteps, 99, { jitter: 'none' }), 600_000)
  assert.equal(computeBackoffDelay(clockSkewSteps, 0, { jitter: 'none' }), 60_000)

  // Upward-only jitter: never below base across extreme RNG samples (including adversarial out-of-range RNGs)
  const samples = [-10, -0.5, 0, 0.0001, 0.25, 0.5, 0.9999, 1, 5, Number.NaN, Number.POSITIVE_INFINITY]
  for (let streak = 1; streak <= 5; streak += 1) {
    const base = clockSkewSteps[Math.min(streak - 1, clockSkewSteps.length - 1)]
    for (const sample of samples) {
      const delay = computeBackoffDelay(clockSkewSteps, streak, {
        minMs: 60_000,
        jitter: 'upward',
        random: () => sample,
      })
      assert.ok(delay >= base, `streak=${streak} sample=${sample} produced delay ${delay} < base ${base}`)
      assert.ok(delay >= 60_000, `streak=${streak} sample=${sample} violated 60s floor: ${delay}`)
      assert.ok(delay <= Math.round(base * 1.2), `streak=${streak} sample=${sample} exceeded +20% upward ceiling: ${delay}`)
    }
  }

  // minMs lifts smaller step values before applying upward jitter
  assert.equal(
    computeBackoffDelay([1_000, 5_000], 1, { minMs: 15_000, jitter: 'none' }),
    15_000,
  )
  assert.equal(
    computeBackoffDelay([1_000, 5_000], 1, { minMs: 15_000, jitter: 'upward', random: () => 0.5 }),
    16_500,
  )
})

test('createAttemptMetricGuard enforces single-settlement accounting across early failures, throws, and resets', () => {
  const emitted = []
  const guard = createAttemptMetricGuard((outcome) => { emitted.push(outcome) })

  assert.equal(guard.hasSettled(), false)
  assert.equal(guard.emit('failed'), true)
  assert.equal(guard.hasSettled(), true)
  assert.equal(guard.emit('connected'), false, 'second emission must be dropped')
  assert.equal(guard.emit('failed'), false, 'duplicate failed emission must be dropped')
  assert.deepEqual(emitted, ['failed'])

  // Reset begins a fresh attempt
  guard.reset()
  assert.equal(guard.hasSettled(), false)
  assert.equal(guard.emit('connected'), true)
  assert.equal(guard.emit('failed'), false)
  assert.deepEqual(emitted, ['failed', 'connected'])

  // Throwing emitter still settles once and never throws into caller
  let attempts = 0
  const throwingGuard = createAttemptMetricGuard(() => {
    attempts += 1
    throw new Error('sink down')
  })
  assert.equal(throwingGuard.emit('failed'), true)
  assert.equal(throwingGuard.hasSettled(), true)
  assert.equal(throwingGuard.emit('failed'), false)
  assert.equal(attempts, 1)
})
