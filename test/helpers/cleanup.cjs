'use strict'

const fs = require('node:fs')

const nativeSetTimeout = globalThis.setTimeout
const nativeClearTimeout = globalThis.clearTimeout

const DEFAULT_RM_RETRY_OPTIONS = Object.freeze({
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 50,
})

function closeServerGracefully(server, timeoutMs = 1000) {
  if (!server || typeof server.close !== 'function') return Promise.resolve()
  return new Promise((resolve, reject) => {
    let settled = false
    let settleTimer = null
    const finish = (err) => {
      if (settled) return
      settled = true
      nativeClearTimeout(timer)
      if (settleTimer !== null) nativeClearTimeout(settleTimer)
      if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') reject(err)
      else resolve()
    }
    const timer = nativeSetTimeout(() => {
      server.closeAllConnections?.()
      settleTimer = nativeSetTimeout(() => finish(), 100)
      settleTimer?.unref?.()
    }, timeoutMs)
    timer?.unref?.()
    try {
      server.close(finish)
      server.closeIdleConnections?.()
    } catch (err) {
      finish(err)
    }
  })
}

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
  const saved = []
  function restore() {
    while (saved.length > 0) {
      const { key, descriptor } = saved.pop()
      if (descriptor === undefined) {
        delete target[key]
      } else {
        Object.defineProperty(target, key, descriptor)
      }
    }
  }

  try {
    for (const [key, value] of Object.entries(overrides)) {
      const descriptor = Object.getOwnPropertyDescriptor(target, key)
      Object.defineProperty(target, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      })
      saved.push({ key, descriptor })
    }
  } catch (error) {
    restore()
    throw error
  }
  return restore
}

function withGlobalProps(overrides, fn, target = globalThis) {
  const restore = patchGlobals(overrides, target)
  let result
  try {
    result = fn()
    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).finally(restore)
    }
  } catch (error) {
    restore()
    throw error
  }
  restore()
  return result
}

module.exports = {
  DEFAULT_RM_RETRY_OPTIONS,
  rmTempDirSync,
  closeServerGracefully,
  createCleanupStack,
  patchGlobals,
  withGlobalProps,
}
