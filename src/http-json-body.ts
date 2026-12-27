import type { IncomingMessage } from 'node:http'
import { isPlainObject } from './plain-object.js'

export interface ReadJsonObjectBodyOptions {
  readonly maxBytes: number
  readonly emptyBodyMode: 'zero-bytes' | 'trimmed-whitespace'
  readonly oversizeMode: 'drain' | 'abort'
}

export type JsonObjectBodyResult =
  | { kind: 'ok'; body: Record<string, unknown> }
  | { kind: 'too-large' }
  | { kind: 'invalid'; reason: 'syntax' | 'not-object' | 'stream-error' }

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8')
  return Buffer.from(chunk as Uint8Array)
}

function readViaEvents(
  req: IncomingMessage,
  maxBytes: number,
  initialTooLarge: boolean,
  oversizeMode: 'drain' | 'abort',
): Promise<{ kind: 'chunks'; chunks: Buffer[]; size: number } | { kind: 'too-large' } | { kind: 'stream-error' }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = initialTooLarge
    let done = false

    const finish = (
      result: { kind: 'chunks'; chunks: Buffer[]; size: number } | { kind: 'too-large' } | { kind: 'stream-error' },
    ): void => {
      if (done) return
      done = true
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('close', onClose)
      resolve(result)
    }

    const onData = (chunk: unknown): void => {
      if (done || tooLarge) return
      const bytes = toBuffer(chunk)
      size += bytes.length
      if (size > maxBytes) {
        tooLarge = true
        chunks.length = 0
        if (oversizeMode === 'abort') {
          finish({ kind: 'too-large' })
        }
        return
      }
      chunks.push(bytes)
    }

    const onEnd = (): void => {
      if (tooLarge) {
        finish({ kind: 'too-large' })
        return
      }
      finish({ kind: 'chunks', chunks, size })
    }

    const onError = (): void => {
      finish({ kind: 'stream-error' })
    }

    const onClose = (): void => {
      if (!req.complete) {
        finish({ kind: 'stream-error' })
      }
    }

    req.on('data', onData)
    req.once('end', onEnd)
    req.once('error', onError)
    req.once('close', onClose)
  })
}

/**
 * Read an HTTP request body under a byte cap and parse it as a single JSON
 * object. Callers select empty-body handling (`zero-bytes` vs
 * `trimmed-whitespace`) and oversize behavior (`drain` vs `abort`) explicitly
 * so every server route preserves its exact HTTP contract while sharing one
 * Content-Length pre-check, streaming cap, and error-handling implementation.
 */
export async function readJsonObjectBody(
  req: IncomingMessage,
  options: ReadJsonObjectBodyOptions,
): Promise<JsonObjectBodyResult> {
  const { maxBytes, emptyBodyMode, oversizeMode } = options
  const rawDeclared = req.headers['content-length']
  const declared = (Array.isArray(rawDeclared) ? rawDeclared[0] : rawDeclared)?.trim()
  const expected = declared !== undefined && /^\d+$/.test(declared) ? Number(declared) : undefined
  const declaredTooLarge = expected !== undefined && expected > maxBytes

  if (declaredTooLarge && oversizeMode === 'abort') {
    return { kind: 'too-large' }
  }

  let chunks: Buffer[]
  let size: number
  const isAsyncIterable = typeof (req as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'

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
    const read = await readViaEvents(req, maxBytes, declaredTooLarge, oversizeMode)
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

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { kind: 'invalid', reason: 'syntax' }
  }

  if (!isPlainObject(parsed)) {
    return { kind: 'invalid', reason: 'not-object' }
  }

  return { kind: 'ok', body: parsed }
}
