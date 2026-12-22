'use strict'

const { performance } = require('node:perf_hooks')
const monotonicNow = () => performance.now()

/**
 * Poll `predicate` until it returns a truthy value or `timeoutMs` elapses.
 * Resolves immediately with the truthy return value once satisfied, and throws
 * a diagnostic Error on timeout.
 *
 * Compatible with both CommonJS (`require('./helpers/wait.cjs')`) and ESM
 * (`import { waitFor } from './helpers/wait.cjs'`) test files.
 *
 * @template T
 * @param {() => T | Promise<T>} predicate
 * @param {{ timeoutMs?: number, intervalMs?: number, label?: string } | string} [options]
 * @returns {Promise<NonNullable<T>>}
 */
async function waitFor(predicate, options) {
  const opts = typeof options === 'string'
    ? { label: options }
    : (options && typeof options === 'object' ? options : {})
  const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs)
    ? Math.max(0, opts.timeoutMs)
    : 3000
  const intervalMs = typeof opts.intervalMs === 'number' && Number.isFinite(opts.intervalMs)
    ? Math.max(1, opts.intervalMs)
    : 10
  const label = typeof opts.label === 'string' && opts.label.length > 0 ? opts.label : 'condition'

  const startedAt = monotonicNow()
  const deadline = startedAt + timeoutMs
  let lastError

  while (true) {
    try {
      const value = await predicate()
      if (value) return value
      lastError = undefined
    } catch (error) {
      lastError = error
    }

    const remaining = deadline - monotonicNow()
    if (remaining <= 0) break

    const step = Math.min(intervalMs, remaining)
    await new Promise((resolve) => setTimeout(resolve, step))
  }

  try {
    const finalValue = await predicate()
    if (finalValue) return finalValue
  } catch (error) {
    lastError = error
  }

  const elapsed = Math.round(monotonicNow() - startedAt)
  const detail = lastError !== undefined
    ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`
    : ''
  throw new Error(`Timed out after ${elapsed}ms waiting for ${label}${detail}`)
}

module.exports = { waitFor }
