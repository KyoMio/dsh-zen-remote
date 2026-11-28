import http from 'node:http'
import https from 'node:https'
import { normalizeServerUrl } from '../client-pairing.js'

export type RootClassification =
  | 'gateway-pairing-page'
  | 'unexpected-401'
  | 'unexpected-200'
  | 'redirect'
  | 'unexpected'

export type AdminClassification =
  | 'gateway-admin-403'
  | 'admin-exposed'
  | 'proxy-403'
  | 'unexpected'

/**
 * `GET /`: the ONE right answer is the gateway's pairing page — 401,
 * text/html, carrying the claim-endpoint marker the page's own script
 * posts to. A 200 means the URL belongs to something else entirely.
 */
export function classifyRootResponse(status: number, contentType: string, body: string): RootClassification {
  if (status === 401) {
    if (contentType.includes('text/html') && body.includes('/lan-gate/pair/claim')) return 'gateway-pairing-page'
    return 'unexpected-401'
  }
  if (status >= 200 && status < 300) return 'unexpected-200'
  if (status >= 300 && status < 400) return 'redirect'
  return 'unexpected'
}

/**
 * `GET /lan-gate/admin`: right is the gateway's own 403 JSON — a public
 * visitor must not get in. 200 + HTML is the DANGEROUS shape: something
 * answered with a page, meaning the proxy forwarded without the
 * forwarded headers and the gateway's local-only wall never saw a
 * proxied request (the admin page leaked). 403 + HTML smells like
 * Cloudflare Access interposing its own login.
 */
export function classifyAdminResponse(status: number, contentType: string, body: string): AdminClassification {
  const isHtml = contentType.includes('text/html')
  if (status === 403) {
    if (isHtml) return 'proxy-403'
    if (contentType.includes('application/json')) {
      try {
        const parsed: unknown = JSON.parse(body)
        if (parsed !== null && typeof parsed === 'object' && (parsed as { ok?: unknown }).ok === false) {
          return 'gateway-admin-403'
        }
      } catch {
      }
    }
    return 'unexpected'
  }
  if (status >= 200 && status < 300 && isHtml) return 'admin-exposed'
  return 'unexpected'
}

export interface HostPathReached {
  kind: 'reached'
  root: RootClassification
  admin: AdminClassification
  ms: number
}

export interface HostPathUnreachable {
  kind: 'unreachable'
  reason: 'invalid-url' | 'insecure-http' | 'timeout' | 'network'
  detail?: string
  ms: number
}

export type HostPathOutcome = HostPathReached | HostPathUnreachable

export interface ProbeOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
  now?: () => number
}

/** One manual-redirect GET, classified. Sends a browser-shaped `Accept:
 * text/html` (never `application/json`, which tells `lan-gate-server.cjs`
 * the caller is an XHR/API client and makes `GET /` answer 401 JSON
 * `{"ok":false,"reason":"unpaired"}` instead of the HTML pairing page;
 * `/lan-gate/admin` answers 403 JSON regardless of `Accept`). */
async function probeOnceDirect(
  url: string,
  timeoutMs: number,
): Promise<{ status: number; contentType: string; body: string }> {
  const parsed = new URL(url)
  const mod = parsed.protocol === 'https:' ? https : http
  return await new Promise((resolve, reject) => {
    const req = mod.request(
      parsed,
      {
        method: 'GET',
        headers: { Accept: 'text/html' },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer | Uint8Array) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        res.on('end', () => {
          clearTimeout(timer)
          resolve({
            status: res.statusCode ?? 0,
            contentType: String(res.headers['content-type'] ?? ''),
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
        res.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
      },
    )
    const timer = setTimeout(() => {
      const timeoutError = new Error('The operation was aborted due to timeout')
      timeoutError.name = 'TimeoutError'
      req.destroy(timeoutError)
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    req.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    req.end()
  })
}

async function probeOnce(
  fetchImpl: typeof fetch | undefined,
  url: string,
  timeoutMs: number,
): Promise<{ status: number; contentType: string; body: string }> {
  if (fetchImpl === undefined) {
    return await probeOnceDirect(url, timeoutMs)
  }
  const response = await fetchImpl(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'text/html' },
  })
  const body = await response.text()
  return { status: response.status, contentType: String(response.headers.get('content-type') ?? ''), body }
}

/**
 * Probe the machine's public URL from here: both the root path and the
 * admin surface, never following a redirect. The two requests run
 * concurrently; the answer carries both classifications and the elapsed
 * time. Every failure mode is a VALUE (`kind: 'unreachable'`), never a
 * throw — the wizard routes render whichever verdict arrived.
 */
export async function probeHostPath(publicUrl: unknown, options: ProbeOptions = {}): Promise<HostPathOutcome> {
  const started = (options.now ?? Date.now)()
  const elapsed = () => (options.now ?? Date.now)() - started
  const normalized = normalizeServerUrl(typeof publicUrl === 'string' ? publicUrl : '')
  if (!normalized.ok) {
    return { kind: 'unreachable', reason: normalized.reason === 'insecure-http' ? 'insecure-http' : 'invalid-url', ms: 0 }
  }
  const fetchImpl = options.fetchImpl
  const timeoutMs = options.timeoutMs ?? 10_000
  try {
    const [root, admin] = await Promise.all([
      probeOnce(fetchImpl, `${normalized.url}/`, timeoutMs),
      probeOnce(fetchImpl, `${normalized.url}/lan-gate/admin`, timeoutMs),
    ])
    return {
      kind: 'reached',
      root: classifyRootResponse(root.status, root.contentType, root.body),
      admin: classifyAdminResponse(admin.status, admin.contentType, admin.body),
      ms: elapsed(),
    }
  } catch (error) {
    const name = (error as Error)?.name
    return {
      kind: 'unreachable',
      reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network',
      detail: String((error as Error)?.message ?? error),
      ms: elapsed(),
    }
  }
}
