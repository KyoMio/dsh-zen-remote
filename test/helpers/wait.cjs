'use strict'

const assert = require('node:assert/strict')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Polls `predicate` until it returns a truthy value or `timeoutMs` elapses.
 * Throws on timeout. Uses a CI-safe default polling interval (20ms).
 *
 * Signature supports both:
 *   waitFor(predicate, timeoutMs, message)
 *   waitFor(predicate, timeoutMs, { stepMs, message, swallowErrors })
 */
async function waitFor(predicate, timeoutMs = 2500, messageOrOptions = 'waitFor timed out') {
  let effectiveTimeoutMs = timeoutMs
  let effectiveMessageOrOptions = messageOrOptions
  if (typeof timeoutMs === 'string') {
    effectiveMessageOrOptions = timeoutMs
    effectiveTimeoutMs = 2500
  }
  let message = 'waitFor timed out'
  let stepMs = 20
  let swallowErrors = true
  if (typeof effectiveMessageOrOptions === 'string') {
    if (effectiveMessageOrOptions !== '') message = effectiveMessageOrOptions
  } else if (effectiveMessageOrOptions && typeof effectiveMessageOrOptions === 'object') {
    if (typeof effectiveMessageOrOptions.message === 'string' && effectiveMessageOrOptions.message !== '') {
      message = effectiveMessageOrOptions.message
    }
    if (typeof effectiveMessageOrOptions.stepMs === 'number' && effectiveMessageOrOptions.stepMs > 0) {
      stepMs = effectiveMessageOrOptions.stepMs
    }
    if (typeof effectiveMessageOrOptions.swallowErrors === 'boolean') {
      swallowErrors = effectiveMessageOrOptions.swallowErrors
    }
  }

  const deadline = Date.now() + effectiveTimeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await predicate()
      if (value) return value
    } catch (error) {
      if (!swallowErrors) throw error
      lastError = error
    }
    await sleep(stepMs)
  }

  let finalValue = false
  try {
    finalValue = await predicate()
  } catch (error) {
    if (!swallowErrors) throw error
    lastError = error
  }
  if (finalValue) return finalValue
  const suffix = lastError === undefined ? '' : ` (last error: ${lastError})`
  assert.fail(`${message}${suffix}`)
}

/**
 * Polls `predicate` until it returns a truthy value or `timeoutMs` elapses.
 * Returns a boolean (does not throw on timeout).
 */
async function waitUntil(predicate, timeoutMs = 2500, stepMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(stepMs)
  }
  return Boolean(await predicate())
}

module.exports = {
  sleep,
  waitFor,
  waitUntil,
}
