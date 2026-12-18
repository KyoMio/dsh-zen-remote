import type { IncomingMessage, ServerResponse } from 'node:http'
import { admitRejectionCode } from '../admin-routes.js'
import type { AdminAdmission, AdminConfigSnapshot } from '../admin-routes.js'
import type { ConfigSource } from '../config.js'
import { responseJson, sameOriginPost } from '../http.js'
import { hostOf } from '../config.js'
import { normalizeTrustedIp, mergeProxyList, parseProxyList } from './source-detect.js'
import type { CaddyStartResult } from './caddy-process.js'
import type { TunnelCheckResult, TunnelSetupResult } from './tunnel-orchestrator.js'
import { projectWizardStatus, type WizardRuntimeInput } from './status.js'
import type { VerificationCheckResult, VerificationStartResult } from './verify.js'
import { parseWizardRelayProbeTargets, probeWizardRelayTargets } from './relay-probe.js'
import type { WizardRelayProbeOutcome, WizardRelayProbeTarget } from './relay-probe.js'

/** Prefix all wizard routes live under (one webServer prefix registration;
 * the host web server matches longest-prefix-first, so these win over the
 * plain admin prefix registration). */
export const WIZARD_ROUTE_PREFIX = '/_dsh/zen-remote/admin/wizard'

/** GET: the sanitized wizard status projection. */
export const WIZARD_STATUS_ROUTE = `${WIZARD_ROUTE_PREFIX}/status`

/** POST `{ip}`: merge one detected reverse-proxy IP into the persisted
 * trustedProxies (GW-5). */
export const WIZARD_TRUST_PROXY_ROUTE = `${WIZARD_ROUTE_PREFIX}/trust-proxy`

/** POST `{publicUrl}`: start the final verification — mint the web pairing
 * code (GW-9). GET: poll its status. */
export const WIZARD_VERIFY_ROUTE = `${WIZARD_ROUTE_PREFIX}/verify`

/** POST `{token}`: store the Cloudflare API token 0600 on this machine;
 * DELETE: stop the consumers and remove it (GW-13a). */
export const WIZARD_CF_TOKEN_ROUTE = `${WIZARD_ROUTE_PREFIX}/cf-token`

/** POST `{token}`: store the cloudflared connector token (GW-13a). */
export const WIZARD_TUNNEL_TOKEN_ROUTE = `${WIZARD_ROUTE_PREFIX}/tunnel-token`

/** POST `{relays}`: Node-direct B2 latency probe for the peer wizard edge
 * selector. Only canonical public HTTPS origins are accepted; no browser or
 * system proxy sits in front of the measurements. */
export const WIZARD_RELAY_PROBE_ROUTE = `${WIZARD_ROUTE_PREFIX}/relay-probe`

/** POST: start the managed Caddy from the saved row config; POST (stop)
 * terminates it; GET answers its three-state (GW-13a). */
export const WIZARD_CADDY_START_ROUTE = `${WIZARD_ROUTE_PREFIX}/caddy/start`
export const WIZARD_CADDY_STOP_ROUTE = `${WIZARD_ROUTE_PREFIX}/caddy/stop`
export const WIZARD_CADDY_STATUS_ROUTE = `${WIZARD_ROUTE_PREFIX}/caddy/status`

/** POST `{domain}`: the zone/account probe the migration card re-checks;
 * POST `{domain, tunnelId?}`: the full tunnel setup; POST (stop) and GET
 * (three-state) mirror the Caddy pair (GW-13b). */
export const WIZARD_TUNNEL_CHECK_ROUTE = `${WIZARD_ROUTE_PREFIX}/tunnel/check-domain`
export const WIZARD_TUNNEL_SETUP_ROUTE = `${WIZARD_ROUTE_PREFIX}/tunnel/setup`
export const WIZARD_TUNNEL_STOP_ROUTE = `${WIZARD_ROUTE_PREFIX}/tunnel/stop`
export const WIZARD_TUNNEL_STATUS_ROUTE = `${WIZARD_ROUTE_PREFIX}/tunnel/status`

/** The managed Caddy's three-state. `stopped` means a start happened and
 * the process has since exited (degraded); `never-started` precedes that. */
export type CaddyProcessState = 'running' | 'stopped' | 'never-started'

const MAX_BODY_BYTES = 16 * 1024

export interface WizardHandlerOptions {
  /** The connection service's admit, injected by apply(); tests fake it. */
  admit: (req: IncomingMessage) => AdminAdmission
  /** Fresh resolveConfig() per call — the ingress fields are volatile row
   * fields and must not go stale. */
  getConfig: () => AdminConfigSnapshot
  /** The live wizard runtime facts (token presence as booleans, process
   * liveness, the gateway's actual port, probe memories, the untrusted-
   * proxy detection), read PER REQUEST. MAY be async (the GW-5 wiring
   * rounds-trips the gateway's own status). MUST be read-only — GET
   * /status calls it, and a GET never changes state. Absent means
   * "nothing configured, nothing running"; a throw is degraded to the
   * same. Later tasks inject the real probe. */
  getRuntime?: () => WizardRuntimeInput | Promise<WizardRuntimeInput>
  /** The trust-proxy persistence (GW-5, GW-fix-2/L2), injected by apply():
   * the CURRENTLY resolved trustedProxies with its layer, and the atomic
   * persister for a merged list. `write` re-checks the persisted surface
   * against `expected` (the value `resolved` answered moments earlier) —
   * answering false when another writer moved it in between, which the
   * route turns into a 409 instead of a silent clobber. Absent — a wiring
   * that predates GW-5 — and the route answers 501 like the other
   * placeholders. */
  trustProxy?: {
    resolved: () => { value: string; source: ConfigSource }
    write: (expected: string, list: string) => boolean | Promise<boolean>
  }
  /** The Cloudflare token store (GW-13a), injected by apply(): 0600 files
   * under the ingress directory. `deleteCfToken` is called AFTER the
   * callers have stopped the consuming processes. Absent — a wiring that
   * predates GW-13 — and the routes answer 501. */
  tokenStore?: {
    writeCfToken: (token: string) => void
    deleteCfToken: () => void
    cfTokenConfigured: () => boolean
    writeTunnelToken: (token: string) => void
  }
  /** The managed Caddy (GW-13a), injected by apply(). `start` receives the
   * SAVED row values and the gateway's actual port; the Cloudflare token
   * comes from the token store inside the wiring (never through routes). */
  caddy?: {
    start: (input: { domain: string; httpsPort: number; gatewayPort: number }) => Promise<CaddyStartResult>
    stop: () => void
    status: () => CaddyProcessState
  }
  /** The Cloudflare Tunnel orchestration (GW-13b), injected by apply().
   * `setup` receives the SAVED domain and (when the user adopted an
   * existing tunnel) its id; the Cloudflare token comes from the token
   * store inside the wiring. Absent — unwired — and the routes 501. */
  tunnel?: {
    checkDomain: (domain: string) => Promise<TunnelCheckResult>
    setup: (input: { domain: string; tunnelId?: string }) => Promise<TunnelSetupResult>
    stop: () => void
    status: () => CaddyProcessState
  }
  /** The final-verification orchestration (GW-9), injected by apply():
   * POST mints the pairing code, GET polls the session. Absent — a wiring
   * that predates GW-9 — and both answer 501 like the placeholders. */
  verify?: {
    start: (input: { publicUrl: unknown; probeOnly?: boolean; allowUnprobed?: boolean }) => Promise<VerificationStartResult>
    check: (options?: { code?: string }) => Promise<VerificationCheckResult>
  }
  /** The Node-direct edge probe (B2), injected for tests. Defaults to the
   * shared probeEdgeSampleResult over strictly validated public HTTPS
   * origins. */
  probeRelays?: (
    targets: readonly WizardRelayProbeTarget[],
    options: { signal: AbortSignal },
  ) => Promise<WizardRelayProbeOutcome[]>
}

export type WizardHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

/**
 * Read the whole body under the cap and demand one JSON object. An empty
 * body counts as `{}`. Answers null for anything malformed — the route
 * maps that to 400.
 */
async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const declared = req.headers['content-length']
  const expected = declared === undefined ? undefined : Number(declared)
  if (expected !== undefined && Number.isSafeInteger(expected) && expected > MAX_BODY_BYTES) return null
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += bytes.length
    if (size > MAX_BODY_BYTES) return null
    chunks.push(bytes)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * Build the wizard route handler for one plugin row. The returned handler
 * owns the full response lifecycle of every request under
 * {@link WIZARD_ROUTE_PREFIX} and never throws.
 */
export function createWizardHandler(options: WizardHandlerOptions): WizardHandler {
  return async (req, res) => {
    try {
      const admission = options.admit(req)
      if ('rejection' in admission) {
        responseJson(res, admission.rejection, {
          ok: false,
          error: { code: admitRejectionCode(admission.rejection) },
        })
        return
      }
      const url = new URL(req.url ?? '/', 'http://dsh.internal')
      const route = url.pathname
      const method = req.method ?? 'GET'
      if (req.headers['x-zen-remote-via'] !== undefined) {
        const isEn = options.getConfig().values.lang === 'en'
        responseJson(res, 403, {
          ok: false,
          error: {
            code: 'via-gateway',
            message: isEn ? 'Setup wizard is only available on the server machine' : '配置引导只能在服务端本机操作',
          },
        })
        return
      }
      if (route === WIZARD_STATUS_ROUTE && method === 'GET') {
        let runtime: WizardRuntimeInput = {}
        try {
          runtime = (await options.getRuntime?.()) ?? {}
        } catch {
          runtime = {}
        }
        responseJson(res, 200, projectWizardStatus(options.getConfig().values, runtime))
        return
      }
      if (route === WIZARD_TRUST_PROXY_ROUTE && method === 'POST') {
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const trust = options.trustProxy
        if (trust === undefined) {
          responseJson(res, 501, { ok: false, error: { code: 'not-implemented', message: 'This wizard step is not wired up yet' } })
          return
        }
        const body = await readJsonObject(req)
        if (body === null) {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'request body must be a JSON object' } })
          return
        }
        const ip = normalizeTrustedIp(body.ip)
        if (ip === undefined) {
          responseJson(res, 400, { ok: false, error: { code: 'bad-ip', message: 'ip must be an IPv4 or IPv6 literal' } })
          return
        }
        let resolved: { value: string; source: ConfigSource }
        try {
          resolved = trust.resolved()
        } catch {
          resolved = { value: '', source: 'default' }
        }
        if (resolved.source === 'env' || resolved.source === 'row') {
          const isEn = options.getConfig().values.lang === 'en'
          responseJson(res, 409, {
            ok: false,
            error: {
              code: 'proxy-list-shadowed',
              message: isEn
                ? `trustedProxies is currently provided by ${resolved.source === 'env' ? 'environment variables' : 'plugin row config'} — clear that value first`
                : `trustedProxies 目前由${resolved.source === 'env' ? '环境变量' : '插件行配置'}提供，请先清掉那边的值再自动信任`,
            },
          })
          return
        }
        if (parseProxyList(resolved.value).includes(ip)) {
          responseJson(res, 200, { ok: true, added: false })
          return
        }
        const merged = mergeProxyList(resolved.value, ip)
        const landed = await trust.write(resolved.value, merged)
        if (landed === false) {
          const isEn = options.getConfig().values.lang === 'en'
          responseJson(res, 409, {
            ok: false,
            error: {
              code: 'trust-list-changed',
              message: isEn ? 'Trusted proxy list was just modified — refresh and retry' : '信任列表刚被其他操作修改，请刷新后重试',
            },
          })
          return
        }
        responseJson(res, 200, { ok: true, added: true })
        return
      }
      if (route === WIZARD_CF_TOKEN_ROUTE && (method === 'POST' || method === 'DELETE')) {
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const store = options.tokenStore
        if (store === undefined) {
          responseJson(res, 501, { ok: false, error: { code: 'not-implemented', message: 'This wizard step is not wired up yet' } })
          return
        }
        if (method === 'DELETE') {
          store.deleteCfToken()
          responseJson(res, 200, { ok: true, configured: false })
          return
        }
        const body = await readJsonObject(req)
        const token = typeof body?.token === 'string' ? body.token.trim() : ''
        if (token === '') {
          responseJson(res, 400, { ok: false, error: { code: 'bad-token', message: 'token must be a non-empty string' } })
          return
        }
        store.writeCfToken(token)
        responseJson(res, 200, { ok: true, configured: true })
        return
      }
      if (route === WIZARD_TUNNEL_TOKEN_ROUTE && method === 'POST') {
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const store = options.tokenStore
        if (store === undefined) {
          responseJson(res, 501, { ok: false, error: { code: 'not-implemented', message: 'This wizard step is not wired up yet' } })
          return
        }
        const body = await readJsonObject(req)
        const token = typeof body?.token === 'string' ? body.token.trim() : ''
        if (token === '') {
          responseJson(res, 400, { ok: false, error: { code: 'bad-token', message: 'token must be a non-empty string' } })
          return
        }
        store.writeTunnelToken(token)
        responseJson(res, 200, { ok: true, configured: true })
        return
      }
      if (route === WIZARD_RELAY_PROBE_ROUTE) {
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
          return
        }
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const body = await readJsonObject(req)
        if (body === null) {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'request body must be a JSON object' } })
          return
        }
        const targets = parseWizardRelayProbeTargets(body.relays)
        if (targets === null) {
          const isEn = options.getConfig().values.lang === 'en'
          responseJson(res, 400, {
            ok: false,
            error: {
              code: 'bad-relays',
              message: isEn
                ? 'relays must list canonical public HTTPS origins with valid relay ids'
                : 'relays 必须列出规范的公网 HTTPS 边缘地址与合法 relayId',
            },
          })
          return
        }
        if (targets.length === 0) {
          responseJson(res, 200, { ok: true, probes: [] })
          return
        }
        const abort = new AbortController()
        const onClose = (): void => { if (!res.writableEnded) abort.abort() }
        res.once('close', onClose)
        try {
          const probes = options.probeRelays === undefined
            ? await probeWizardRelayTargets(targets, { signal: abort.signal })
            : await options.probeRelays(targets, { signal: abort.signal })
          if (!abort.signal.aborted) responseJson(res, 200, { ok: true, probes })
        } finally {
          res.removeListener('close', onClose)
        }
        return
      }
      if (route.startsWith(`${WIZARD_ROUTE_PREFIX}/caddy/`)) {
        if (method === 'POST' && !sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        if (method !== 'GET' && method !== 'POST') {
          res.setHeader('Allow', 'GET, POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET or POST' } })
          return
        }
        const caddy = options.caddy
        if (caddy === undefined) {
          responseJson(res, 501, { ok: false, error: { code: 'not-implemented', message: 'This wizard step is not wired up yet' } })
          return
        }
        if (route === WIZARD_CADDY_STATUS_ROUTE && method === 'GET') {
          responseJson(res, 200, { ok: true, state: caddy.status() })
          return
        }
        if (route === WIZARD_CADDY_STOP_ROUTE && method !== 'POST') {
          res.setHeader('Allow', 'GET, POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST to stop' } })
          return
        }
        if (route === WIZARD_CADDY_STOP_ROUTE) {
          caddy.stop()
          responseJson(res, 200, { ok: true, state: caddy.status() })
          return
        }
        if (route === WIZARD_CADDY_START_ROUTE && method === 'POST') {
          const body = await readJsonObject(req)
          const values = options.getConfig().values
          const rawDomain = typeof body?.domain === 'string' && body.domain.trim() !== ''
            ? body.domain.trim()
            : values.ingressDomain
          const domain = hostOf(rawDomain)
          if (domain === undefined) {
            const isEn = values.lang === 'en'
            responseJson(res, 400, {
              ok: false,
              error: {
                code: 'no-domain',
                message: isEn ? 'Save a valid public domain before starting' : '保存一个有效的公开域名后再启动',
              },
            })
            return
          }
          const rawPort = typeof body?.httpsPort === 'number' && Number.isSafeInteger(body.httpsPort) && body.httpsPort >= 1 && body.httpsPort <= 65535
            ? body.httpsPort
            : values.ingressHttpsPort
          let runtime: WizardRuntimeInput = {}
          try {
            runtime = (await options.getRuntime?.()) ?? {}
          } catch {
            runtime = {}
          }
          const gatewayPort = typeof runtime.gatewayActualPort === 'number' ? runtime.gatewayActualPort : values.port
          const result = await caddy.start({ domain, httpsPort: rawPort, gatewayPort })
          responseJson(res, 200, { ok: result.ok, ...(result.ok ? { caddyfile: result.caddyfile } : { error: result.error, detail: result.detail, installUrl: result.installUrl }) })
          return
        }
        responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown wizard route' } })
        return
      }
      if (route.startsWith(`${WIZARD_ROUTE_PREFIX}/tunnel/`)) {
        if (method === 'POST' && !sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        if (method !== 'GET' && method !== 'POST') {
          res.setHeader('Allow', 'GET, POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET or POST' } })
          return
        }
        const tunnel = options.tunnel
        if (tunnel === undefined) {
          responseJson(res, 501, { ok: false, error: { code: 'not-implemented', message: 'This wizard step is not wired up yet' } })
          return
        }
        if (route === WIZARD_TUNNEL_STATUS_ROUTE && method === 'GET') {
          responseJson(res, 200, { ok: true, state: tunnel.status() })
          return
        }
        if (method !== 'POST') {
          res.setHeader('Allow', 'GET, POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET or POST' } })
          return
        }
        const body = await readJsonObject(req)
        const domain = typeof body?.domain === 'string' ? body.domain : ''
        if (route === WIZARD_TUNNEL_CHECK_ROUTE) {
          const result = await tunnel.checkDomain(domain)
          responseJson(res, 200, { ok: result.ok, ...(result.ok ? { onCloudflare: result.onCloudflare, zoneId: result.zoneId } : { reason: result.reason, detail: result.detail }) })
          return
        }
        if (route === WIZARD_TUNNEL_STOP_ROUTE && method !== 'POST') {
          res.setHeader('Allow', 'GET, POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST to stop' } })
          return
        }
        if (route === WIZARD_TUNNEL_STOP_ROUTE) {
          tunnel.stop()
          responseJson(res, 200, { ok: true, state: tunnel.status() })
          return
        }
        if (route === WIZARD_TUNNEL_SETUP_ROUTE) {
          const tunnelId = typeof body?.tunnelId === 'string' && body.tunnelId !== '' ? body.tunnelId : undefined
          const result = await tunnel.setup({ domain, tunnelId })
          if (result.ok) {
            responseJson(res, 200, { ok: true, tunnelId: result.tunnelId, publicUrl: result.publicUrl })
          } else {
            responseJson(res, 200, {
              ok: false,
              reason: result.reason,
              ...(result.detail !== undefined ? { detail: result.detail } : {}),
              ...(result.existing !== undefined ? { existing: result.existing } : {}),
              ...(result.installUrl !== undefined ? { installUrl: result.installUrl } : {}),
            })
          }
          return
        }
        responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown wizard route' } })
        return
      }
      if (route === WIZARD_VERIFY_ROUTE && (method === 'POST' || method === 'GET')) {
        if (method === 'POST' && !sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const verify = options.verify
        if (verify === undefined) {
          responseJson(res, 501, { ok: false, error: { code: 'not-implemented', message: 'This wizard step is not wired up yet' } })
          return
        }
        if (method === 'GET') {
          const code = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('code') ?? undefined
          responseJson(res, 200, await verify.check(code ? { code } : undefined))
          return
        }
        const body = await readJsonObject(req)
        if (body === null) {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'request body must be a JSON object' } })
          return
        }
        responseJson(res, 200, await verify.start({
          publicUrl: body.publicUrl,
          ...(body.probeOnly === true ? { probeOnly: true } : {}),
          ...(body.allowUnprobed === true ? { allowUnprobed: true } : {}),
        }))
        return
      }
      if (route.startsWith(`${WIZARD_ROUTE_PREFIX}/`)) {
        if (method === 'POST') {
          if (!sameOriginPost(req)) {
            responseJson(res, 403, {
              ok: false,
              error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
            })
            return
          }
          responseJson(res, 501, {
            ok: false,
            error: { code: 'not-implemented', message: 'This wizard step is not wired up yet' },
          })
          return
        }
        if (method === 'GET') {
          responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown wizard route' } })
          return
        }
        res.setHeader('Allow', 'GET, POST')
        responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET or POST' } })
        return
      }
      responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown wizard route' } })
    } catch {
      if (!res.headersSent) {
        responseJson(res, 500, { ok: false, error: { code: 'internal', message: 'The wizard route failed' } })
      } else {
        res.destroy()
      }
    }
  }
}
