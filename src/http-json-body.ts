import type { IncomingMessage } from 'node:http'
import { createRequire } from 'node:module'

export interface ReadJsonObjectBodyOptions {
  readonly maxBytes: number
  readonly emptyBodyMode: 'zero-bytes' | 'trimmed-whitespace'
  readonly oversizeMode: 'drain' | 'abort'
}

export type JsonObjectBodyResult =
  | { kind: 'ok'; body: Record<string, unknown> }
  | { kind: 'too-large' }
  | { kind: 'invalid'; reason: 'syntax' | 'not-object' | 'stream-error' }

interface HttpJsonBodyCore {
  readJsonObjectBody(
    req: IncomingMessage,
    options: ReadJsonObjectBodyOptions,
  ): Promise<JsonObjectBodyResult>
}

const loadCjs = createRequire(import.meta.url)
const httpJsonBodyCore = loadCjs('../lan-gate/http-json-body-core.cjs') as HttpJsonBodyCore

/**
 * Read an HTTP request body under a byte cap and parse it as a single JSON
 * object. Callers select empty-body handling (`zero-bytes` vs
 * `trimmed-whitespace`) and oversize behavior (`drain` vs `abort`) explicitly
 * so every server route preserves its exact HTTP contract while sharing one
 * Content-Length pre-check, streaming cap, and error-handling implementation.
 */
export function readJsonObjectBody(
  req: IncomingMessage,
  options: ReadJsonObjectBodyOptions,
): Promise<JsonObjectBodyResult> {
  return httpJsonBodyCore.readJsonObjectBody(req, options)
}
