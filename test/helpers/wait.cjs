'use strict'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function normalizeWaitOptions(optionsOrTimeout, stepOrLabel) {
  if (typeof optionsOrTimeout === 'number') {
    return {
      timeoutMs: optionsOrTimeout,
      intervalMs: typeof stepOrLabel === 'number' ? stepOrLabel : 15,
      label: typeof stepOrLabel === 'string' && stepOrLabel.length > 0 ? stepOrLabel : 'condition',
    }
  }
  const opts = optionsOrTimeout && typeof optionsOrTimeout === 'object' ? optionsOrTimeout : {}
  return {
    timeoutMs: typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 3000,
    intervalMs: typeof opts.intervalMs === 'number' ? opts.intervalMs : 15,
    label: typeof opts.label === 'string' && opts.label.length > 0 ? opts.label : 'condition',
  }
}

async function waitUntil(predicate, optionsOrTimeout = {}, stepOrLabel) {
  const { timeoutMs, intervalMs } = normalizeWaitOptions(optionsOrTimeout, stepOrLabel)
  const deadline = Date.now() + timeoutMs
  while (true) {
    try {
      const value = await predicate()
      if (value) return true
    } catch { /* retry until deadline */ }
    if (Date.now() >= deadline) return false
    await sleep(intervalMs)
  }
}

async function waitFor(predicate, optionsOrTimeout = {}, stepOrLabel) {
  const { timeoutMs, intervalMs, label } = normalizeWaitOptions(optionsOrTimeout, stepOrLabel)
  const deadline = Date.now() + timeoutMs
  let lastError
  while (true) {
    try {
      const value = await predicate()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    if (Date.now() >= deadline) {
      const suffix = lastError === undefined ? '' : ` (last error: ${lastError})`
      throw new Error(`waitFor timed out after ${timeoutMs}ms: ${label}${suffix}`)
    }
    await sleep(intervalMs)
  }
}

module.exports = {
  sleep,
  waitFor,
  waitUntil,
}
