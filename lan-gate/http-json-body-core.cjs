'use strict'

function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8')
  return Buffer.from(chunk)
}

function isNonNullPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readViaEvents(req, maxBytes, initialTooLarge, oversizeMode, pauseOnOversize) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let tooLarge = initialTooLarge
    let done = false

    const finish = (result) => {
      if (done) return
      done = true
      if (typeof req.off === 'function') {
        req.off('data', onData)
        req.off('end', onEnd)
        req.off('error', onError)
        req.off('close', onClose)
        req.off('aborted', onAborted)
      } else if (typeof req.removeListener === 'function') {
        req.removeListener('data', onData)
        req.removeListener('end', onEnd)
        req.removeListener('error', onError)
        req.removeListener('close', onClose)
        req.removeListener('aborted', onAborted)
      }
      resolve(result)
    }

    const onData = (chunk) => {
      if (done || tooLarge) return
      const bytes = toBuffer(chunk)
      size += bytes.length
      if (size > maxBytes) {
        tooLarge = true
        chunks.length = 0
        if (pauseOnOversize) {
          try { if (typeof req.pause === 'function') req.pause() } catch {}
        }
        if (oversizeMode === 'abort') {
          finish({ kind: 'too-large' })
        }
        return
      }
      chunks.push(bytes)
    }

    const onEnd = () => {
      if (tooLarge) {
        finish({ kind: 'too-large' })
        return
      }
      finish({ kind: 'chunks', chunks, size })
    }

    const onError = () => {
      finish({ kind: 'stream-error' })
    }

    const onAborted = () => {
      finish({ kind: 'stream-error' })
    }

    const onClose = () => {
      if (!req.complete) {
        finish({ kind: 'stream-error' })
      }
    }

    req.on('data', onData)
    req.once('end', onEnd)
    req.once('error', onError)
    req.once('aborted', onAborted)
    req.once('close', onClose)
  })
}

/**
 * Shared bounded streaming JSON body reader.
 *
 * Options:
 *   - maxBytes: hard byte limit
 *   - emptyBodyMode: 'zero-bytes' | 'trimmed-whitespace'
 *   - oversizeMode: 'drain' | 'abort'
 *   - allowArray (default false): when true, accepts JSON arrays in addition to plain objects
 *   - pauseOnOversize (default false): pause req stream on oversize abort
 *   - checkContentLength (default true): pre-check Content-Length header
 */
async function readJsonBodyCore(req, options) {
  const {
    maxBytes,
    emptyBodyMode,
    oversizeMode,
    allowArray = false,
    pauseOnOversize = false,
    checkContentLength = true,
  } = options

  let declaredTooLarge = false
  if (checkContentLength && req && req.headers) {
    const rawDeclared = req.headers['content-length']
    const declared = (Array.isArray(rawDeclared) ? rawDeclared[0] : rawDeclared)?.trim()
    const expected = declared !== undefined && /^\d+$/.test(declared) ? Number(declared) : undefined
    declaredTooLarge = expected !== undefined && expected > maxBytes
  }

  if (declaredTooLarge && oversizeMode === 'abort') {
    if (pauseOnOversize) {
      try { if (typeof req.pause === 'function') req.pause() } catch {}
    }
    return { kind: 'too-large' }
  }

  let chunks
  let size
  const isAsyncIterable = !pauseOnOversize
    && typeof req[Symbol.asyncIterator] === 'function'

  if (oversizeMode === 'abort' && isAsyncIterable) {
    chunks = []
    size = 0
    try {
      for await (const chunk of req) {
        const bytes = toBuffer(chunk)
        size += bytes.length
        if (size > maxBytes) {
          return { kind: 'too-large' }
        }
        chunks.push(bytes)
      }
    } catch {
      return { kind: 'invalid', reason: 'stream-error' }
    }
  } else {
    const read = await readViaEvents(req, maxBytes, declaredTooLarge, oversizeMode, pauseOnOversize)
    if (read.kind === 'too-large') return { kind: 'too-large' }
    if (read.kind === 'stream-error') return { kind: 'invalid', reason: 'stream-error' }
    chunks = read.chunks
    size = read.size
  }

  if (emptyBodyMode === 'zero-bytes' && size === 0) {
    return { kind: 'ok', body: {} }
  }

  const text = Buffer.concat(chunks).toString('utf8')
  if (emptyBodyMode === 'trimmed-whitespace' && text.trim() === '') {
    return { kind: 'ok', body: {} }
  }

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { kind: 'invalid', reason: 'syntax' }
  }

  const valid = allowArray
    ? (parsed !== null && typeof parsed === 'object')
    : isNonNullPlainObject(parsed)
  if (!valid) {
    return { kind: 'invalid', reason: 'not-object' }
  }

  return { kind: 'ok', body: parsed }
}

function readJsonObjectBody(req, options) {
  return readJsonBodyCore(req, {
    maxBytes: options.maxBytes,
    emptyBodyMode: options.emptyBodyMode,
    oversizeMode: options.oversizeMode,
    allowArray: false,
    pauseOnOversize: false,
    checkContentLength: true,
  })
}

/**
 * Callback-style bounded JSON body reader for lan-gate-server.cjs routes.
 * Accepts both JSON objects and arrays (e.g. plugin delta POST body).
 */
function readJsonBody(req, maxBytes, cb) {
  readJsonBodyCore(req, {
    maxBytes,
    emptyBodyMode: 'zero-bytes',
    oversizeMode: 'abort',
    allowArray: true,
    pauseOnOversize: true,
    checkContentLength: true,
  }).then((result) => {
    if (result.kind === 'ok') {
      cb(result.body)
    } else if (result.kind === 'too-large') {
      cb(null, 'oversized')
    } else {
      cb(null)
    }
  }, () => {
    cb(null)
  })
}

module.exports = {
  readJsonBodyCore,
  readJsonObjectBody,
  readJsonBody,
}
