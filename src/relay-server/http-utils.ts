import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isPlainObject } from '../plain-object.js'
import { SESSION_REFERENCE_URI, collectReferenceTexts, decodeSessionReferenceUri } from '../session-reference.js'

export const RELAY_PROTOCOL = 1
export const MAX_BODY_BYTES = 1024 * 1024
export const ZR_GZIP_MIN_BYTES = 1024
export const DRAIN_SLACK_BYTES = 8 * 1024 * 1024
export const DRAIN_DEADLINE_MS = 10_000

const MAX_MESSAGE_CHARS = 500
const DSH_ERROR_CODE = /^[a-z][a-zA-Z-]*\/[a-zA-Z-]+$/

export const gzipAsync = promisify(gzip)

export const PAYLOAD_TOO_LARGE = Object.freeze({ ok: false, error: { code: 'payload-too-large', details: {} } })

export function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' ? value : undefined
}

export function deviceNameHeaderOf(req: IncomingMessage): string | undefined {
  const raw = headerValue(req, 'x-zen-remote-device-name')
  if (raw === undefined || raw === '') return undefined
  try {
    const decoded = decodeURIComponent(raw)
    return decoded === '' ? undefined : decoded
  } catch {
    return undefined
  }
}

export function responseJsonBytes(res: ServerResponse, status: number, bytes: Buffer): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', String(bytes.length))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
  res.writeHead(status)
  res.end(bytes)
}

export function responseJson(res: ServerResponse, status: number, body: unknown): void {
  responseJsonBytes(res, status, Buffer.from(JSON.stringify(body)))
}

export function relayPluginError(res: ServerResponse, status: number, code: string): void {
  res.setHeader('x-zen-remote-error', code)
  responseJson(res, status, { ok: false, error: { code } })
}

/** Whether the client opted into negotiated `x-zr-content-encoding: gzip`. */
export function acceptsZrGzip(req: IncomingMessage): boolean {
  const raw = req.headers['x-zr-accept-encoding']
  const text = Array.isArray(raw) ? raw.join(',') : raw
  if (typeof text !== 'string' || text === '') return false
  return text.split(',').some((part) => {
    const [encoding, ...params] = part.split(';')
    if (encoding?.trim().toLowerCase() !== 'gzip') return false
    return !params.some((p) => /^q=0(?:\.0+)?$/i.test(p.trim()))
  })
}

export async function responseCompressedJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  payload: unknown,
): Promise<void> {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8')
  if (status !== 200 || !acceptsZrGzip(req) || raw.byteLength < ZR_GZIP_MIN_BYTES) {
    responseJsonBytes(res, status, raw)
    return
  }
  let compressed: Buffer
  try {
    compressed = await gzipAsync(raw, { level: 1 })
  } catch {
    if (!res.writableEnded && !res.destroyed && !res.headersSent) responseJsonBytes(res, status, raw)
    return
  }
  if (res.writableEnded || res.destroyed || res.headersSent) return
  if (compressed.byteLength >= raw.byteLength) {
    responseJsonBytes(res, status, raw)
    return
  }
  res.setHeader('Content-Type', 'application/octet-stream')
  res.setHeader('Content-Length', String(compressed.byteLength))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
  res.setHeader('x-zr-content-encoding', 'gzip')
  res.writeHead(status)
  res.end(compressed)
}

export type JsonBody =
  | { kind: 'ok'; body: Record<string, unknown> }
  | { kind: 'invalid' }
  | { kind: 'too-large' }

export async function readJsonObject(req: IncomingMessage, cap = MAX_BODY_BYTES): Promise<JsonBody> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let tooLarge = Number(req.headers['content-length']) > cap
    let size = 0
    let done = false
    const finish = (value: JsonBody): void => {
      if (done) return
      done = true
      resolve(value)
    }
    req.on('data', (chunk: Buffer) => {
      if (done || tooLarge) return
      size += chunk.length
      if (size > cap) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      if (tooLarge) {
        finish({ kind: 'too-large' })
        return
      }
      if (size === 0) {
        finish({ kind: 'ok', body: {} })
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        finish({ kind: 'invalid' })
        return
      }
      finish(
        parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? { kind: 'ok', body: parsed as Record<string, unknown> }
          : { kind: 'invalid' },
      )
    })
    req.on('error', () => finish({ kind: 'invalid' }))
  })
}

export async function readBodyOrRespond(
  req: IncomingMessage,
  res: ServerResponse,
  cap = MAX_BODY_BYTES,
): Promise<Record<string, unknown> | undefined> {
  const read = await readJsonObject(req, cap)
  if (read.kind === 'too-large') {
    responseJson(res, 413, PAYLOAD_TOO_LARGE)
    return undefined
  }
  if (read.kind === 'invalid') {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
    return undefined
  }
  return read.body
}

export function drainUpload(
  req: IncomingMessage,
  fromBytes: number,
  deadlineMs: number,
  slackBytes = DRAIN_SLACK_BYTES,
): Promise<void> {
  return new Promise((resolve) => {
    let size = fromBytes
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      req.off('data', onData)
      req.off('end', finish)
      req.off('error', finish)
      req.off('close', finish)
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      req.destroy()
      finish()
    }, deadlineMs)
    if (typeof timer.unref === 'function') timer.unref()
    const onData = (chunk: Buffer): void => {
      size += chunk.byteLength
      if (size - fromBytes > slackBytes) {
        req.destroy()
        finish()
      }
    }
    req.on('data', onData)
    req.once('end', finish)
    req.once('error', finish)
    req.once('close', finish)
    req.resume()
  })
}

export function errorOf(error: unknown): { code: string; message?: string; details?: Record<string, unknown> } {
  const code =
    error !== null && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : ''
  if (!DSH_ERROR_CODE.test(code)) return { code: 'internal' }
  if (code.endsWith('/internal')) return { code }
  const text = error instanceof Error ? error.message : String(error)
  const raw = (error as { details?: unknown }).details
  const details: Record<string, unknown> = {}
  if (isPlainObject(raw)) {
    for (const [key, value] of Object.entries(raw).slice(0, 16)) {
      if (typeof value === 'string') details[key] = value.slice(0, MAX_MESSAGE_CHARS)
      else if (typeof value === 'number' || typeof value === 'boolean' || value === null) details[key] = value
    }
  }
  const out: { code: string; message?: string; details?: Record<string, unknown> } = {
    code,
    message: text.slice(0, MAX_MESSAGE_CHARS),
  }
  if (Object.keys(details).length > 0) out.details = details
  return out
}

export function errorEnvelopeOf(error: unknown): { ok: false; error: Record<string, unknown> } {
  const { code, message, details } = errorOf(error)
  const inner: Record<string, unknown> = message === undefined ? { code } : { code, message }
  if (details !== undefined) inner.details = details
  return { ok: false, error: inner }
}

export function hangUpOf(res: ServerResponse): AbortSignal {
  const controller = new AbortController()
  res.once('close', () => {
    if (!res.writableEnded) controller.abort()
  })
  return controller.signal
}

export type KnownCursorEvalResult =
  | { mode: 'full'; snapshot: Record<string, unknown> }
  | {
      mode: 'unchanged'
      cursor: number
      header?: unknown
      hasMore: boolean
      projections?: unknown
      assistantStream?: unknown
    }
  | {
      mode: 'delta'
      baseCursor: number
      cursor: number
      header?: unknown
      records: unknown[]
      hasMore: boolean
      projections?: unknown
      assistantStream?: unknown
    }

export function isValidKnownCursor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= -1
}

function unwrapSnapshotRecordSeq(record: unknown): number | undefined {
  if (!isPlainObject(record)) return undefined
  const ev = record.type === 'event' && isPlainObject(record.event) ? record.event : record
  return typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) ? ev.seq : undefined
}

function collectContiguousDelta(records: unknown[], knownCursor: number, cursor: number): unknown[] | null {
  let expectedSeq = knownCursor + 1
  const deltaRecords: unknown[] = []
  for (const rec of records) {
    const seq = unwrapSnapshotRecordSeq(rec)
    if (seq === undefined) return null
    if (seq <= knownCursor) continue
    if (seq !== expectedSeq || seq > cursor) return null
    deltaRecords.push(rec)
    expectedSeq += 1
  }
  return expectedSeq === cursor + 1 ? deltaRecords : null
}

/**
 * Shared pure evaluator for `knownCursor` incremental snapshot negotiation
 * across `/v1/session-snapshot` and `/v1/stream` (`session/follow`).
 */
export function evaluateKnownCursor(frame: unknown, knownCursor: unknown): KnownCursorEvalResult {
  if (!isPlainObject(frame) || frame.type !== 'snapshot') {
    return { mode: 'full', snapshot: isPlainObject(frame) ? frame : {} }
  }
  const cursor = frame.cursor
  const records = frame.records
  const hasActiveAttempt = isPlainObject(frame.assistantStream) && frame.assistantStream.activeAttempt !== undefined
  if (!isValidKnownCursor(knownCursor) || !isValidKnownCursor(cursor) || !Array.isArray(records) || hasActiveAttempt) {
    return { mode: 'full', snapshot: frame }
  }
  if (cursor === knownCursor) {
    return {
      mode: 'unchanged',
      cursor,
      ...(frame.header !== undefined ? { header: frame.header } : {}),
      hasMore: Boolean(frame.hasMore),
      ...(frame.projections !== undefined ? { projections: frame.projections } : {}),
      ...(frame.assistantStream !== undefined ? { assistantStream: frame.assistantStream } : {}),
    }
  }
  if (cursor > knownCursor) {
    const deltaRecords = collectContiguousDelta(records, knownCursor, cursor)
    if (deltaRecords !== null) {
      return {
        mode: 'delta',
        baseCursor: knownCursor,
        cursor,
        ...(frame.header !== undefined ? { header: frame.header } : {}),
        records: deltaRecords,
        hasMore: Boolean(frame.hasMore),
        ...(frame.projections !== undefined ? { projections: frame.projections } : {}),
        ...(frame.assistantStream !== undefined ? { assistantStream: frame.assistantStream } : {}),
      }
    }
  }
  return { mode: 'full', snapshot: frame }
}

export function ownerSessionIdOf(args: unknown): string {
  const request = isPlainObject(args) ? args.request : undefined
  return isPlainObject(request) && typeof request.sessionId === 'string' ? request.sessionId : ''
}

export function referencedSessionIds(namespace: string, method: string, args: unknown): string[] {
  const ids: string[] = []
  for (const text of collectReferenceTexts(namespace, method, args)) {
    for (const match of text.matchAll(SESSION_REFERENCE_URI)) {
      const id = decodeSessionReferenceUri(match[1] ?? match[2])
      if (id !== undefined) ids.push(id)
    }
  }
  return ids
}

export function filterAccessibleCandidateRows(value: unknown, isAccessible: (sessionId: string) => boolean): unknown {
  if (!Array.isArray(value)) return []
  return value.filter((row) => isPlainObject(row) && typeof row.sessionId === 'string' && isAccessible(row.sessionId))
}
