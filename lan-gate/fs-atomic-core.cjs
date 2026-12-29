'use strict'

const { randomBytes } = require('node:crypto')
const {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} = require('node:fs')
const { dirname } = require('node:path')

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const DEFAULT_MAX_RETRIES = 5
const DEFAULT_BASE_DELAY_MS = 10

function defaultSleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function isTransientRenameError(error) {
  if (error === null || typeof error !== 'object' || !('code' in error)) return false
  const code = error.code
  return typeof code === 'string' && TRANSIENT_RENAME_CODES.has(code)
}

function renameWithRetrySync(srcPath, destPath, options) {
  const opts = options || {}
  const platform = opts.platform !== undefined ? opts.platform : process.platform
  const renameFn = opts.renameFn !== undefined ? opts.renameFn : renameSync
  if (platform !== 'win32') {
    renameFn(srcPath, destPath)
    return
  }
  const maxRetries = opts.maxRetries !== undefined ? opts.maxRetries : DEFAULT_MAX_RETRIES
  const baseDelayMs = opts.baseDelayMs !== undefined ? opts.baseDelayMs : DEFAULT_BASE_DELAY_MS
  const sleepFn = opts.sleepFn !== undefined ? opts.sleepFn : defaultSleepSync
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameFn(srcPath, destPath)
      return
    } catch (error) {
      if (attempt >= maxRetries || !isTransientRenameError(error)) throw error
      sleepFn(baseDelayMs * (2 ** attempt))
    }
  }
}

function atomicWriteFileSync(filePath, content, options) {
  const opts = options || {}
  const mode = opts.mode !== undefined ? opts.mode : 0o600
  const platform = opts.platform !== undefined ? opts.platform : process.platform
  const strictChmod = opts.strictChmod === true
  const fallbackDirectWrite = opts.fallbackDirectWrite === true
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`
  const fd = openSync(tmpPath, 'w', mode)
  try {
    try {
      if (typeof content === 'string') {
        writeSync(fd, content, undefined, 'utf8')
      } else {
        writeSync(fd, content, 0, content.byteLength)
      }
      if (opts.fsync === true) fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    try {
      chmodSync(tmpPath, mode)
    } catch (error) {
      if (strictChmod && platform !== 'win32') throw error
    }
    try {
      renameWithRetrySync(tmpPath, filePath, opts)
    } catch (error) {
      if (fallbackDirectWrite && platform === 'win32' && isTransientRenameError(error)) {
        writeFileSync(filePath, content, typeof content === 'string' ? { encoding: 'utf8', mode } : { mode })
        try { chmodSync(filePath, mode) } catch {}
        try { unlinkSync(tmpPath) } catch {}
        return
      }
      throw error
    }
  } catch (error) {
    try { unlinkSync(tmpPath) } catch {}
    throw error
  }
}

module.exports = {
  isTransientRenameError,
  renameWithRetrySync,
  atomicWriteFileSync,
}
