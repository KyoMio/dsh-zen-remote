'use strict'

const fs = require('node:fs')

const DEFAULT_RM_RETRY_OPTIONS = Object.freeze({
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 50,
})

function rmTempDirSync(targetPath, options) {
  if (!targetPath) return
  fs.rmSync(targetPath, options ? { ...DEFAULT_RM_RETRY_OPTIONS, ...options } : DEFAULT_RM_RETRY_OPTIONS)
}

function createCleanupStack(t) {
  const callbacks = []

  function add(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('cleanup callback must be a function')
    }
    callbacks.push(fn)
    return fn
  }

  function rmTempDir(targetPath, options) {
    return add(() => rmTempDirSync(targetPath, options))
  }

  async function run() {
    const errors = []
    while (callbacks.length > 0) {
      const fn = callbacks.pop()
      try {
        await fn()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) {
      throw new AggregateError(errors, `cleanup failed with ${errors.length} errors`)
    }
  }

  if (t && typeof t.after === 'function') {
    t.after(() => run())
  }

  return {
    add,
    defer: add,
    rmTempDir,
    run,
  }
}

function patchGlobals(overrides, target = globalThis) {
  const entries = Object.entries(overrides)
  const saved = entries.map(([key]) => ({
    key,
    descriptor: Object.getOwnPropertyDescriptor(target, key),
  }))

  for (const [key, value] of entries) {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }

  let restored = false
  return function restore() {
    if (restored) return
    restored = true
    for (let i = saved.length - 1; i >= 0; i -= 1) {
      const { key, descriptor } = saved[i]
      if (descriptor === undefined) {
        delete target[key]
      } else {
        Object.defineProperty(target, key, descriptor)
      }
    }
  }
}

function withGlobalProps(overrides, fn, target = globalThis) {
  const restore = patchGlobals(overrides, target)
  let result
  try {
    result = fn()
  } catch (error) {
    restore()
    throw error
  }
  if (result && typeof result.then === 'function') {
    return result.finally(restore)
  }
  restore()
  return result
}

module.exports = {
  DEFAULT_RM_RETRY_OPTIONS,
  rmTempDirSync,
  createCleanupStack,
  patchGlobals,
  withGlobalProps,
}
