'use strict'

const { performance } = require('node:perf_hooks')

const DEFAULT_MICROTASK_MAX_ITERATIONS = 10_000

function validateNonNegativeFinite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`waitFor ${name} must be a non-negative finite number, got ${value}`)
  }
}

function validateMaxIterations(value) {
  if (value === Infinity) return
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`waitFor maxIterations must be a positive integer or Infinity, got ${value}`)
  }
}

function normalizeWaitForOptions(optionsOrTimeout, arg3, arg4) {
  if (optionsOrTimeout === undefined || optionsOrTimeout === null) {
    return {}
  }
  if (typeof optionsOrTimeout === 'object') {
    return optionsOrTimeout
  }
  if (typeof optionsOrTimeout === 'number') {
    const out = { timeoutMs: optionsOrTimeout }
    if (typeof arg3 === 'string' || typeof arg3 === 'function') {
      out.label = arg3
      if (typeof arg4 === 'number') out.intervalMs = arg4
    } else if (typeof arg3 === 'number') {
      out.intervalMs = arg3
    }
    return out
  }
  if (typeof optionsOrTimeout === 'string' || typeof optionsOrTimeout === 'function') {
    const out = { label: optionsOrTimeout }
    if (typeof arg3 === 'number') out.timeoutMs = arg3
    if (typeof arg4 === 'number') out.intervalMs = arg4
    return out
  }
  throw new TypeError(`waitFor options must be an object, timeout number, or label string/function, got ${typeof optionsOrTimeout}`)
}

async function waitFor(predicate, options, arg3, arg4) {
  if (typeof predicate !== 'function') {
    throw new TypeError('waitFor predicate must be a function')
  }

  const opts = normalizeWaitForOptions(options, arg3, arg4)
  const timeoutMs = opts.timeoutMs ?? 2000
  const intervalMs = opts.intervalMs ?? 5
  const labelOpt = opts.label ?? 'condition'
  const maxIterations = opts.maxIterations ?? (intervalMs === 0 ? DEFAULT_MICROTASK_MAX_ITERATIONS : Infinity)

  validateNonNegativeFinite(timeoutMs, 'timeoutMs')
  validateNonNegativeFinite(intervalMs, 'intervalMs')
  validateMaxIterations(maxIterations)

  const start = performance.now()
  const deadline = start + timeoutMs
  let iterations = 0

  while (true) {
    const result = await predicate()
    if (result) return result

    iterations += 1
    const now = performance.now()
    if (now >= deadline || iterations >= maxIterations) {
      const elapsedMs = Math.max(0, Math.round(now - start))
      const resolvedLabel = typeof labelOpt === 'function' ? String(labelOpt()) : String(labelOpt)
      const limitNote = iterations >= maxIterations && now < deadline
        ? `maxIterations: ${maxIterations}`
        : `timeout: ${timeoutMs}ms`
      throw new Error(`Timed out waiting for ${resolvedLabel} after ${elapsedMs}ms (${limitNote})`)
    }

    if (intervalMs === 0) {
      await Promise.resolve()
    } else {
      const sleepMs = Math.min(intervalMs, Math.max(0, deadline - now))
      await new Promise((resolve) => {
        setTimeout(resolve, sleepMs)
      })
    }
  }
}

module.exports = {
  waitFor,
}
