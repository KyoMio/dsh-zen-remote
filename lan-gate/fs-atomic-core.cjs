'use strict'

const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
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
  const renameFn = opts.renameFn !== undefined ? opts.renameFn : fs.renameSync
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

function toBuffer(content) {
  if (typeof content === 'string') return Buffer.from(content, 'utf8')
  if (Buffer.isBuffer(content)) return content
  return Buffer.from(content.buffer, content.byteOffset, content.byteLength)
}

function writeAllSync(fd, buf) {
  let offset = 0
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset)
    if (typeof written !== 'number' || written <= 0) {
      const err = new Error(`Short write to temporary file: wrote ${offset} of ${buf.length} bytes`)
      err.code = 'EIO'
      throw err
    }
    offset += written
  }
}

function atomicWriteFileSync(filePath, content, options) {
  const opts = options || {}
  const mode = opts.mode !== undefined ? opts.mode : 0o600
  const platform = opts.platform !== undefined ? opts.platform : process.platform
  const strictChmod = opts.strictChmod === true
  const fallbackDirectWrite = opts.fallbackDirectWrite === true
  const buf = toBuffer(content)
  fs.mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`
  const fd = fs.openSync(tmpPath, 'w', mode)
  try {
    try {
      writeAllSync(fd, buf)
      if (opts.fsync === true) fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.chmodSync(tmpPath, mode)
    } catch (error) {
      if (strictChmod && platform !== 'win32') throw error
    }
    try {
      renameWithRetrySync(tmpPath, filePath, opts)
    } catch (error) {
      if (fallbackDirectWrite && platform === 'win32' && isTransientRenameError(error)) {
        fs.writeFileSync(filePath, content, typeof content === 'string' ? { encoding: 'utf8', mode } : { mode })
        try { fs.chmodSync(filePath, mode) } catch {}
        try { fs.unlinkSync(tmpPath) } catch {}
        return
      }
      throw error
    }
  } catch (error) {
    try { fs.unlinkSync(tmpPath) } catch {}
    throw error
  }
}

module.exports = {
  isTransientRenameError,
  renameWithRetrySync,
  atomicWriteFileSync,
}
