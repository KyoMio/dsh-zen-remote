/**
 * Config resolution for dsh-zen-remote: one flat key space, four layers.
 *
 * 2.0.0 moved the settings surface to the DSH plugin row (the loader-owned
 * `Config` schema below), while long-time users keep their
 * `<DSH_HOME>/lan-gate.config.json`. The agreed contract is resolve-time
 * fallback — nothing is ever written back — and per field the first LEGAL
 * value wins in this order:
 *
 *   1. environment variables (`LAN_GATE_*` / `DSH_PUSH_*`, historic names)
 *   2. the plugin row (what the loader hands `apply()`)
 *   3. `lan-gate.config.json`
 *   4. defaults
 *
 * A value that fails its field's check (type, range, enum) makes that layer
 * transparent, as if it had never been set — a hand-edited `port: "abc"` in
 * the row therefore surfaces the file's port, not an error. Legal ranges are
 * enforced HERE and nowhere else. The loader's `Config` schema below is
 * deliberately not a validator: every field is `z.any()` (secret/volatile
 * markers aside), because a schemastery type mismatch makes the loader reject
 * the WHOLE row and the plugin never loads at all — violating the T11 design
 * that a botched `role` degrades to host instead of breaking the plugin.
 * `Config` only tells the settings form WHICH fields exist, which one is a
 * secret, and which are volatile; `resolveConfig` owns every legality rule.
 *
 * Pure logic: no writes, no `process.env` mutation. The one deliberate read
 * is `os.hostname()` for the `serverName` default, which the DEFAULTS table
 * is specified to embed.
 */

import { readFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { isFullyQualifiedPath } from './client-data/remote-path.js'

/** Where a resolved field value came from, in resolution order. */
export type ConfigSource = 'env' | 'row' | 'file' | 'default'

/** Built-in VAPID contact used when the user configures none. A routable
 * address so iOS remote push works out of the box. */
export const DEFAULT_VAPID_SUBJECT = 'mailto:support@zen-remote.com'

/** Longest legal `serverName`, in characters. */
const SERVER_NAME_MAX = 40

/** The effective configuration one resolved value set, defaults included. */
export interface ZenRemoteConfig {
  /** Which half of the plugin runs in this DSH process. `'host'` serves the
   * gateway and never dials out; `'client'` dials one server and serves no
   * gateway; `'peer'` (MS Phase 2) does both. Anything the layers leave
   * unresolved means `'host'` (see {@link resolveRole}). */
  role: 'host' | 'client' | 'peer'
  /** Port the gateway child listens on. */
  port: number
  /** Bind address of the gateway child. */
  host: string
  /** Port of the local DSH Web UI the gateway forwards to; undefined means
   * "discover the host's real listening port at gateway start". */
  targetPort: number | undefined
  /** Remote requests per minute per pairing before 429. */
  rateLimit: number
  /** Comma-separated proxy IPs the gateway trusts for X-Forwarded-*. */
  trustedProxies: string
  /** VAPID subject (a `mailto:` or `https:` URL identifying the push sender). */
  vapidSubject: string
  /** Notification/UI language: `'auto'` defers to the requester's signal. */
  lang: 'auto' | 'zh' | 'en'
  /** Comma-separated session events the push leg treats as turn end. */
  pushEvents: string
  /** Minimum milliseconds between two pushes (approval/question legs exempt). */
  pushDebounceMs: number
  /** Include the turn's final text (or pending question) in push bodies. */
  pushSummary: boolean
  /** Push when a top-level turn ends (opt-in: finishing is not an alarm). */
  pushTurnEnd: boolean
  /** Register the model-facing `push_notify` tool. */
  pushTool: boolean
  /** Master switch for session notifications: when false, disables all push
   * listeners and does not register push_notify. */
  pushEnabled: boolean
  /** Include the source session name on the first line of push notification
   * bodies. */
  pushSessionName: boolean
  /** Server display name, at most {@link SERVER_NAME_MAX} characters. */
  serverName: string
  /** Idle-sleep window of a remote-enabled session: after this many hours
   * without new activity the remote connection closes on its own; running or
   * waiting sessions never count. (0, 8760]. */
  idleHours: number
  /** How many relay servers one sub-client may keep paired at once
   * integer [1, 64], default 8. Like idleHours this is a LIVE
   * field — the relay pool and the client routes read it per request, so a
   * change applies without reloading the row; deliberately NOT in
   * RESTART_FIELDS. In peer mode a network-reported
   * `maxPeersFromGateway` may lower the effective value further (see the
   * relay pool's `maxServers()`). */
  maxServers: number
  /** Auto-share every newly created session to the paired phone (T16). */
  autoShareNewSessions: boolean
  /** Per-plugin consent for bridging whole-machine data (plugin bridge,
   * PB-1): plugin name → whether the server owner lets that plugin's
   * `scope:'server'` routes be forwarded inside remote sessions. Absent or
   * false means NO — default `{}` keeps every plugin unconsented. Volatile:
   * read at compare time, deliberately NOT in RESTART_FIELDS. */
  pluginBridgeConsent: Record<string, boolean>
  /** Which public-ingress setup the gateway wizard (GW-1) manages.
   * `'off'` no public entry; `'caddy'` the plugin-managed Caddy reverse
   * proxy; `'external'` a user-operated reverse proxy; `'cloudflared'` a
   * Cloudflare Tunnel. Read live per request by the wizard routes; a mode
   * change must NOT reload the row (the ingress processes outlive it). */
  ingressMode: 'off' | 'caddy' | 'external' | 'cloudflared'
  /** Public ingress domain, bare host (e.g. `dsh.example.com`), no scheme,
   * no path. Empty means none yet. */
  ingressDomain: string
  /** Port the managed Caddy listens for HTTPS on. [1, 65535]. */
  ingressHttpsPort: number
  /** ACME account contact for certificate notices; empty means none. */
  ingressAcmeEmail: string
  /** The public origin the final verification reached (scheme + host +
   * optional port, root path only). Empty until verified. */
  ingressPublicUrl: string
  /** Logging threshold for BOTH the context logger path (createPluginLog)
   * and the diagnostic ring (peer-resilience T2): `'debug'` keeps
   * everything, `'info'` drops per-request detail lines, `'warn'` keeps
   * warnings only. Volatile — the log-ring getter resolves it per line, so
   * a flip applies without reloading the row; deliberately NOT in
   * RESTART_FIELDS. */
  logLevel: 'info' | 'debug' | 'warn'
  /** Hide remote workspaces (`zr~...`) that currently have no active
   * (non-archived, non-blank) shared sessions from the sidebar tree and
   * mobile workspace filter drawer, while keeping all workspaces available
   * in New Session workspace pickers. Volatile — read live per request,
   * deliberately NOT in RESTART_FIELDS. Default: true. */
  hideInactiveRemoteWorkspaces: boolean
  /** Auto-approve hosted mobile grants authenticated by the same Console account
   * without waiting for an interactive desktop click. Default: false. */
  hostedAutoApproveSameAccount: boolean
  /** Authorize paired remote clients to inspect and select this host's remote
   * execution environments (`environmentOption/*`). Default: false. */
  allowRemoteEnvironments: boolean
  /** Authorize PWA and paired remote clients to browse directories and manage
   * workspaces on this host. Volatile, read live per request. Default: true. */
  allowRemoteWorkspaceManage: boolean
  /** Optional allowlist of absolute directory roots for remote directory
   * browsing and workspace management. Empty means all directories readable by
   * the host account. Volatile, read live per request. Default: []. */
  remoteWorkspaceRoots: string[]
  /** Anonymous diagnostics default to on. ZR_TELEMETRY=0 and DO_NOT_TRACK=1 override this setting. */
  telemetryEnabled: boolean
}

function defaultServerName(): string {
  return hostname().replace(/\.local$/u, '').slice(0, SERVER_NAME_MAX)
}

/** Defaults, one per field — exactly what layer 4 hands back. */
export const DEFAULTS: ZenRemoteConfig = {
  role: 'host',
  port: 3088,
  host: '127.0.0.1',
  targetPort: undefined,
  rateLimit: 120,
  trustedProxies: '',
  vapidSubject: DEFAULT_VAPID_SUBJECT,
  lang: 'auto',
  pushEvents: 'agent/turn-stopping',
  pushDebounceMs: 15000,
  pushSummary: false,
  pushTurnEnd: false,
  pushTool: true,
  pushEnabled: true,
  pushSessionName: false,
  serverName: defaultServerName(),
  idleHours: 48,
  maxServers: 8,
  autoShareNewSessions: false,
  pluginBridgeConsent: {},
  ingressMode: 'off',
  ingressDomain: '',
  ingressHttpsPort: 443,
  ingressAcmeEmail: '',
  ingressPublicUrl: '',
  logLevel: 'info',
  hideInactiveRemoteWorkspaces: true,
  hostedAutoApproveSameAccount: true,
  allowRemoteEnvironments: false,
  allowRemoteWorkspaceManage: true,
  remoteWorkspaceRoots: [],
  telemetryEnabled: true,
}

/** Where the effective VAPID subject comes from, in precedence order. */
export type VapidSubjectStatus = 'configured' | 'oauth-auto' | 'hosted-fallback' | 'missing'

const VAPID_DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/
const VAPID_MAILTO_LOCAL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/
const VAPID_NON_ROUTABLE_TLDS = new Set(['localhost', 'local', 'invalid', 'example'])

function isRoutableVapidHost(value: string): boolean {
  if (value.length === 0 || value.length > 253) return false
  const host = value.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return false
  const labels = host.split('.')
  if (labels.length < 2) return false
  for (const label of labels) {
    if (!VAPID_DOMAIN_LABEL.test(label)) return false
  }
  const tld = labels[labels.length - 1] as string
  if (/^\d+$/.test(tld)) return false
  return !VAPID_NON_ROUTABLE_TLDS.has(tld)
}

/**
 * RFC 8292 contact check shared with the gateway child
 * (`lan-gate-server.cjs`): a `mailto:` local@host address or an `https:`
 * URL whose host is a routable multi-label public domain. Rejects empty or
 * whitespace/control values, single-label hosts, `localhost` / `*.localhost`,
 * `*.local`, `*.invalid`, `*.example`, IP literals and malformed URLs.
 * `localhost` is judged on the host segment only, so
 * `mailto:localhost-alert@example.com` stays valid.
 */
export function isRoutableVapidSubject(value: unknown): boolean {
  if (typeof value !== 'string' || value === '') return false
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return false
  if (value.startsWith('mailto:')) {
    const address = value.slice('mailto:'.length)
    const at = address.indexOf('@')
    if (at <= 0 || at !== address.lastIndexOf('@') || at === address.length - 1) return false
    const local = address.slice(0, at)
    const host = address.slice(at + 1)
    if (!VAPID_MAILTO_LOCAL.test(local)) return false
    if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false
    return isRoutableVapidHost(host)
  }
  if (value.startsWith('https://')) {
    let parsed: URL
    try {
      parsed = new URL(value)
    } catch {
      return false
    }
    if (parsed.protocol !== 'https:') return false
    if (parsed.username !== '' || parsed.password !== '') return false
    return isRoutableVapidHost(parsed.hostname)
  }
  return false
}

/**
 * Classify the effective VAPID subject by precedence: explicit user config
 * (env / row / file) wins when routable, then the official OAuth account
 * email auto-fill, then the hosted gateway fallback. An explicit but invalid
 * value is `missing` (never passed to web-push: the effective subject falls
 * back to {@link DEFAULT_VAPID_SUBJECT}), while an unconfigured host resolves
 * to the built-in routable default as `configured` so iOS push works without
 * any setup.
 */
export function classifyVapidSubject(input: {
  configured: unknown
  configuredSource?: ConfigSource
  oauthAuto?: unknown
  hostedFallback?: unknown
}): { status: VapidSubjectStatus; vapidSubject: string } {
  const configured = typeof input.configured === 'string' ? input.configured : ''
  const explicit = input.configuredSource === undefined
    ? configured !== '' && configured !== DEFAULT_VAPID_SUBJECT
    : input.configuredSource !== 'default'
  if (explicit && isRoutableVapidSubject(configured)) {
    return { status: 'configured', vapidSubject: configured }
  }
  if (typeof input.oauthAuto === 'string' && isRoutableVapidSubject(input.oauthAuto)) {
    return { status: 'oauth-auto', vapidSubject: input.oauthAuto }
  }
  if (typeof input.hostedFallback === 'string' && isRoutableVapidSubject(input.hostedFallback)) {
    return { status: 'hosted-fallback', vapidSubject: input.hostedFallback }
  }
  if (explicit && configured !== '') {
    return { status: 'missing', vapidSubject: DEFAULT_VAPID_SUBJECT }
  }
  return { status: 'configured', vapidSubject: DEFAULT_VAPID_SUBJECT }
}

// --- per-field validators -------------------------------------------------
// Each takes an unknown layer value and returns the normalized legal value,
// or undefined when the layer "was not set". Env strings go through the same
// validators after Number(), so one definition owns each field's range.

/**
 * Peel the loader's volatile wrapper off a row value. Schemastery hands
 * `.volatile()` fields to apply() as cosmokit `{ get() }` reference objects,
 * NOT as the value itself — a wrapper run through a validator unchecked would
 * fail every check and the row layer would silently never win for those
 * fields. Anything with a callable `get` is unwrapped; everything else passes
 * through (the same duck-typing the verifier plugin's settingsOf uses, so no
 * dependency on the wrapper's symbol protocol). Later tasks that read live
 * settings at operation time use this too.
 */
export function unwrapVolatile(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get: () => unknown }).get()
  }
  return value
}

/** Integer inside an inclusive band (ports, rate limit). */
function intIn(min: number, max: number): (value: unknown) => number | undefined {
  return (value) =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined
}

/** Non-negative integer (debounce windows). */
function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

/** Finite number in (min, max] — idleHours excludes zero but allows 8760. */
function inRange(min: number, max: number): (value: unknown) => number | undefined {
  return (value) =>
    typeof value === 'number' && Number.isFinite(value) && value > min && value <= max ? value : undefined
}

/** Non-blank string, returned verbatim. */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** One of the exact enum members — anything else makes the layer transparent. */
function oneOf<T extends string>(...allowed: readonly T[]): (value: unknown) => T | undefined {
  return (value) => (typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : undefined)
}

/** Boolean per the file-format convention: real booleans, plus the historic
 * `1` / `"1"` (true) and `0` / `"0"` (false). Anything else is unset. */
function boolLike(value: unknown): boolean | undefined {
  if (value === true || value === 1 || value === '1') return true
  if (value === false || value === 0 || value === '0') return false
  return undefined
}

/** Split an env/string root list on commas, semicolons, or newlines (never
 * colons, so Windows drive prefixes such as `C:\work` stay intact). */
function splitWorkspaceRoots(raw: string): string[] {
  return raw.split(/[,;\r\n]+/).map((item) => item.trim()).filter((item) => item.length > 0)
}

function isValidWorkspaceRootSyntax(entry: string): boolean {
  if (entry.startsWith('//')) return isFullyQualifiedPath(entry, 'win32')
  return isFullyQualifiedPath(entry, 'posix') || isFullyQualifiedPath(entry, 'win32')
}

function parseWorkspaceRoots(cleaned: string[]): string[] | undefined {
  if (cleaned.length === 0) return undefined
  return cleaned.every(isValidWorkspaceRootSyntax) ? cleaned : undefined
}

/** `remoteWorkspaceRoots`: an array of strings (trimmed, empty entries dropped)
 * or a comma/semicolon/newline-separated string. An explicit empty array `[]`
 * clears the allowlist; a non-empty array or string containing only blanks or
 * any syntactically invalid path stays transparent so a typo falls back to
 * the next layer instead of clobbering it. */
function workspaceRoots(value: unknown): string[] | undefined {
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    if (value.length === 0) return []
    const cleaned = value.map((item) => item.trim()).filter((item) => item.length > 0)
    return parseWorkspaceRoots(cleaned)
  }
  if (typeof value === 'string') {
    return parseWorkspaceRoots(splitWorkspaceRoots(value))
  }
  return undefined
}

function envWorkspaceRoots(name: string): (env: NodeJS.ProcessEnv) => string[] | undefined {
  return (env) => {
    const raw = env[name]
    if (raw === undefined) return undefined
    return parseWorkspaceRoots(splitWorkspaceRoots(raw))
  }
}

/** Comma-separated proxy list: a string verbatim, or an all-string array
 * joined with commas (the row's settings form stores arrays). */
function commaList(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value.join(',')
  return undefined
}

/** `serverName`: non-blank, truncated to the cap — over-long is a clip, not
 * a rejection, because the value is cosmetic and rejecting it would only
 * push users to YAML archaeology. */
function serverNameOf(value: unknown): string | undefined {
  const name = nonEmptyString(value)
  return name === undefined ? undefined : name.slice(0, SERVER_NAME_MAX)
}

/** `ingressAcmeEmail`: the pragmatic mail shape (local part, one `@`, dotted
 * domain, no whitespace) — enough to keep a typo out of the ACME account,
 * not a full RFC 5322 parser. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Build the `mailto:` VAPID subject for an OAuth account email, or undefined
 * when the address cannot serve as a routable RFC 8292 contact. */
export function vapidSubjectFromEmail(email: unknown): string | undefined {
  if (typeof email !== 'string') return undefined
  const trimmed = email.trim()
  if (!EMAIL_PATTERN.test(trimmed)) return undefined
  const subject = `mailto:${trimmed}`
  return isRoutableVapidSubject(subject) ? subject : undefined
}

function acmeEmail(value: unknown): string | undefined {
  return typeof value === 'string' && EMAIL_PATTERN.test(value) ? value : undefined
}

/**
 * `ingressDomain`: a BARE hostname and nothing else — letters,
 * digits, dots and inner hyphens, labels of at most 63 characters, 253 in
 * total, no scheme, no path, no port, no whitespace, no braces or newlines
 * (the value flows verbatim into generated Caddyfile / DNS material, where
 * any of those would either break the config or smuggle in an injection).
 * IP literals pass — a bare-IP LAN ingress is a legitimate shape. IDN names
 * must arrive punycoded. Exported for the wizard half, which validates the
 * same shape at its own edges (generated config, API payloads).
 */
const HOSTNAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/

const HOSTNAME_MAX = 253

export function hostOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= HOSTNAME_MAX && HOSTNAME_PATTERN.test(value) ? value : undefined
}

/** `ingressPublicUrl`: an http(s) ORIGIN and nothing else — the design keeps
 * path-based reverse proxying out of scope, so a URL with a path, query,
 * fragment or userinfo never counts as verified. Returned verbatim. */
function publicOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return undefined
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return undefined
  if ((parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search !== '' || parsed.hash !== '') return undefined
  if (parsed.username !== '' || parsed.password !== '') return undefined
  return value
}

/** `pluginBridgeConsent`: a plain object mapping plugin names to STRICT
 * booleans. Anything else — null, an array, a non-boolean value (`"yes"`,
 * `1`; unlike the scalar booleans there is no historic `1`/`"1"` convention
 * to honor, this map only ever came from the settings surface or a
 * hand-edited row/file) — makes the layer transparent, because a half-valid
 * consent map must never read as "consented". Object keys are strings by
 * construction in both JSON and YAML; the per-key string check stays as the
 * cheap belt over the iteration. */
function consentMap(value: unknown): Record<string, boolean> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof key !== 'string' || typeof entry !== 'boolean') return undefined
  }
  return value as Record<string, boolean>
}

/** Env validator applied to `Number(env[name])`, so `LAN_GATE_PORT='abc'`
 * lands in the same "unset" bucket as a bad row value. */
function envNumber(
  name: string,
  validate: (value: unknown) => number | undefined,
): (env: NodeJS.ProcessEnv) => number | undefined {
  return (env) => {
    const raw = env[name]
    return raw === undefined ? undefined : validate(Number(raw))
  }
}

function envString(name: string): (env: NodeJS.ProcessEnv) => string | undefined {
  return (env) => {
    const raw = env[name]
    return raw === undefined ? undefined : raw
  }
}

function envOneOf<T extends string>(
  name: string,
  ...allowed: readonly T[]
): (env: NodeJS.ProcessEnv) => T | undefined {
  const validate = oneOf(...allowed)
  return (env) => validate(env[name])
}

/** Env booleans keep their historic per-variable semantics: `'1'` means on
 * for the opt-in flags, while pushTool flips off only on exactly `'0'`. */
function envBool(name: string, isTrue: (raw: string) => boolean): (env: NodeJS.ProcessEnv) => boolean | undefined {
  return (env) => {
    const raw = env[name]
    return raw === undefined ? undefined : isTrue(raw)
  }
}

/** File-layer number leniency: `lan-gate.config.json` has no schema, and the
 * old `Number(...)` read path happily accepted digit strings, so a migrated
 * `"port": "4000"` must keep working. Only `/^\d+$/` qualifies — signs,
 * decimals and any other string stay illegal. Row values do NOT get this:
 * they arrive through the loader, where a wrong type is an editing mistake,
 * not a legacy artifact. */
function lenientFileNumber(validate: (value: unknown) => number | undefined): (value: unknown) => number | undefined {
  return (value) => (typeof value === 'string' && /^\d+$/.test(value) ? validate(Number(value)) : validate(value))
}

/** File-layer pushEvents leniency: an array of event names joins into the
 * comma-separated string the field stores. */
function filePushEvents(value: unknown): string | undefined {
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value.join(',')
  return nonEmptyString(value)
}

// --- the field table -------------------------------------------------------

/** How each field reads one layer. Every extractor takes the FIELD VALUE
 * (the caller does the property read); `env` is present only where a
 * variable exists and reads its own name. */
interface FieldResolver<T> {
  env?: (env: NodeJS.ProcessEnv) => T | undefined
  /** Row layer, on the volatile-unwrapped value. */
  row: (value: unknown) => T | undefined
  /** File layer. A field without one deliberately never reads
   * lan-gate.config.json — targetPort keeps its historic env/row-only shape,
   * because a `"targetPort": 3080` written for a 0.1.x setup would forward
   * the gateway to the WRONG port once the host moves behind a desktop
   * build's configurable Web UI port. */
  file?: (value: unknown) => T | undefined
}

const FIELDS: { [K in keyof ZenRemoteConfig]: FieldResolver<ZenRemoteConfig[K]> } = {
  role: { row: oneOf('host', 'client', 'peer'), file: oneOf('host', 'client', 'peer') },
  port: { env: envNumber('LAN_GATE_PORT', intIn(1, 65535)), row: intIn(1, 65535), file: lenientFileNumber(intIn(1, 65535)) },
  host: { env: envString('LAN_GATE_HOST'), row: nonEmptyString, file: nonEmptyString },
  targetPort: { env: envNumber('LAN_GATE_TARGET_PORT', intIn(1, 65535)), row: intIn(1, 65535) },
  rateLimit: { env: envNumber('LAN_GATE_RATE_LIMIT', intIn(1, Number.MAX_SAFE_INTEGER)), row: intIn(1, Number.MAX_SAFE_INTEGER), file: lenientFileNumber(intIn(1, Number.MAX_SAFE_INTEGER)) },
  trustedProxies: { env: envString('LAN_GATE_TRUSTED_PROXIES'), row: commaList, file: commaList },
  vapidSubject: { env: envString('LAN_GATE_VAPID_SUBJECT'), row: nonEmptyString, file: nonEmptyString },
  lang: { env: envOneOf('LAN_GATE_LANG', 'auto', 'zh', 'en'), row: oneOf('auto', 'zh', 'en'), file: oneOf('auto', 'zh', 'en') },
  pushEvents: { env: envString('DSH_PUSH_EVENTS'), row: nonEmptyString, file: filePushEvents },
  pushDebounceMs: { env: envNumber('DSH_PUSH_DEBOUNCE_MS', nonNegativeInt), row: nonNegativeInt, file: lenientFileNumber(nonNegativeInt) },
  pushSummary: { env: envBool('DSH_PUSH_SUMMARY', (raw) => raw === '1'), row: boolLike, file: boolLike },
  pushTurnEnd: { env: envBool('DSH_PUSH_TURN_END', (raw) => raw === '1'), row: boolLike, file: boolLike },
  pushTool: { env: envBool('DSH_PUSH_TOOL', (raw) => raw !== '0'), row: boolLike, file: boolLike },
  // The master switch copies pushTool's env shape (default on, only the exact
  // '0' flips it off); the session-name line copies pushSummary's (default
  // off, '1' turns it on). Both restart the push leg because apply() wires
  // its listeners from them (P55-1) — hence the RESTART_FIELDS entries.
  pushEnabled: { env: envBool('DSH_PUSH_ENABLED', (raw) => raw !== '0'), row: boolLike, file: boolLike },
  pushSessionName: { env: envBool('DSH_PUSH_SESSION_NAME', (raw) => raw === '1'), row: boolLike, file: boolLike },
  serverName: { row: serverNameOf, file: serverNameOf },
  idleHours: { row: inRange(0, 8760), file: inRange(0, 8760) },
  // LAN_GATE_MAX_SERVERS > row > file > default 8, integer [1, 64].
  // Like idleHours this is read live by the pool / client routes, so it is
  // deliberately NOT in RESTART_FIELDS.
  maxServers: { env: envNumber('LAN_GATE_MAX_SERVERS', intIn(1, 64)), row: intIn(1, 64), file: lenientFileNumber(intIn(1, 64)) },
  autoShareNewSessions: { row: boolLike, file: boolLike },
  // No env layer on purpose (PB-1): a per-plugin consent map has no historic
  // flat variable to stay compatible with, and a consent decision is a
  // settings-page action, not something set through the environment.
  pluginBridgeConsent: { row: consentMap, file: consentMap },
  // Gateway-wizard declared fields (GW-1), same no-env reasoning: they are
  // written by the wizard's own routes on this machine, never through the
  // environment, and none has a historic LAN_GATE_* name. Not in
  // RESTART_FIELDS — the ingress reads them live per request.
  ingressMode: { row: oneOf('off', 'caddy', 'external', 'cloudflared'), file: oneOf('off', 'caddy', 'external', 'cloudflared') },
  ingressDomain: { row: hostOf, file: hostOf },
  ingressHttpsPort: { row: intIn(1, 65535), file: lenientFileNumber(intIn(1, 65535)) },
  ingressAcmeEmail: { row: acmeEmail, file: acmeEmail },
  ingressPublicUrl: { row: publicOrigin, file: publicOrigin },
  // The log threshold (T2): all three layers, env name follows the
  // LAN_GATE_* convention. Live-read by the ring getter — not in
  // RESTART_FIELDS.
  logLevel: { env: envOneOf('LAN_GATE_LOG_LEVEL', 'info', 'debug', 'warn'), row: oneOf('info', 'debug', 'warn'), file: oneOf('info', 'debug', 'warn') },
  hideInactiveRemoteWorkspaces: { row: boolLike, file: boolLike },
  hostedAutoApproveSameAccount: { env: envBool('LAN_GATE_HOSTED_AUTO_APPROVE_SAME_ACCOUNT', (raw) => raw === 'true' || raw === '1'), row: boolLike, file: boolLike },
  allowRemoteEnvironments: { row: boolLike, file: boolLike },
  allowRemoteWorkspaceManage: { row: boolLike, file: boolLike },
  remoteWorkspaceRoots: { env: envWorkspaceRoots('LAN_GATE_REMOTE_WORKSPACE_ROOTS'), row: workspaceRoots, file: workspaceRoots },
  telemetryEnabled: {
    env: (env) => {
      const dnt = env.DO_NOT_TRACK?.trim().toLowerCase()
      if (dnt === '1' || dnt === 'true') return false
      const raw = env.ZR_TELEMETRY?.trim().toLowerCase()
      if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false
      return undefined
    },
    row: boolLike,
    file: boolLike,
  },
}

/**
 * Resolve one field through env → row → file → default, recording which layer
 * supplied the value. The first layer whose value passes the field's check
 * wins; earlier illegal values simply do not exist.
 */
function resolveField<K extends keyof ZenRemoteConfig>(
  key: K,
  row: Record<string, unknown>,
  file: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  sources: Record<keyof ZenRemoteConfig, ConfigSource>,
): ZenRemoteConfig[K] {
  const field: FieldResolver<ZenRemoteConfig[K]> = FIELDS[key]
  const fromEnv = field.env?.(env)
  if (fromEnv !== undefined) {
    sources[key] = 'env'
    return fromEnv
  }
  // The loader wraps volatile fields in { get() } references before apply()
  // ever sees the row — peel it, or those fields could never validate.
  const fromRow = field.row(unwrapVolatile(row[key]))
  if (fromRow !== undefined) {
    sources[key] = 'row'
    return fromRow
  }
  // No file extractor means the field intentionally skips the file layer.
  if (field.file !== undefined) {
    const fromFile = field.file(file[key])
    if (fromFile !== undefined) {
      sources[key] = 'file'
      return fromFile
    }
  }
  sources[key] = 'default'
  return DEFAULTS[key]
}

/** What one row-like object looks like to the field extractors. */
function asLayer(source: unknown): Record<string, unknown> {
  return source !== null && typeof source === 'object' && !Array.isArray(source)
    ? (source as Record<string, unknown>)
    : {}
}

/**
 * The effective configuration: every field resolved through the four layers.
 * @param row - the plugin row config as `apply()` received it (loosely typed
 *   because the loader's parsed shape and hand-edited YAML differ).
 * @param file - the parsed `lan-gate.config.json`, `{}` when absent.
 * @param env - environment carrying the optional `LAN_GATE_*` / `DSH_PUSH_*`
 *   variables.
 * @returns the merged values plus, per field, the layer it came from.
 */
export function resolveConfig(
  row: unknown,
  file: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): {
  values: ZenRemoteConfig
  sources: Record<keyof ZenRemoteConfig, ConfigSource>
} {
  const safeRow = asLayer(row)
  const safeFile = asLayer(file)
  const sources = {} as Record<keyof ZenRemoteConfig, ConfigSource>
  const values: ZenRemoteConfig = {
    role: resolveField('role', safeRow, safeFile, env, sources),
    port: resolveField('port', safeRow, safeFile, env, sources),
    host: resolveField('host', safeRow, safeFile, env, sources),
    targetPort: resolveField('targetPort', safeRow, safeFile, env, sources),
    rateLimit: resolveField('rateLimit', safeRow, safeFile, env, sources),
    trustedProxies: resolveField('trustedProxies', safeRow, safeFile, env, sources),
    vapidSubject: resolveField('vapidSubject', safeRow, safeFile, env, sources),
    lang: resolveField('lang', safeRow, safeFile, env, sources),
    pushEvents: resolveField('pushEvents', safeRow, safeFile, env, sources),
    pushDebounceMs: resolveField('pushDebounceMs', safeRow, safeFile, env, sources),
    pushSummary: resolveField('pushSummary', safeRow, safeFile, env, sources),
    pushTurnEnd: resolveField('pushTurnEnd', safeRow, safeFile, env, sources),
    pushTool: resolveField('pushTool', safeRow, safeFile, env, sources),
    pushEnabled: resolveField('pushEnabled', safeRow, safeFile, env, sources),
    pushSessionName: resolveField('pushSessionName', safeRow, safeFile, env, sources),
    serverName: resolveField('serverName', safeRow, safeFile, env, sources),
    idleHours: resolveField('idleHours', safeRow, safeFile, env, sources),
    maxServers: resolveField('maxServers', safeRow, safeFile, env, sources),
    autoShareNewSessions: resolveField('autoShareNewSessions', safeRow, safeFile, env, sources),
    pluginBridgeConsent: resolveField('pluginBridgeConsent', safeRow, safeFile, env, sources),
    ingressMode: resolveField('ingressMode', safeRow, safeFile, env, sources),
    ingressDomain: resolveField('ingressDomain', safeRow, safeFile, env, sources),
    ingressHttpsPort: resolveField('ingressHttpsPort', safeRow, safeFile, env, sources),
    ingressAcmeEmail: resolveField('ingressAcmeEmail', safeRow, safeFile, env, sources),
    ingressPublicUrl: resolveField('ingressPublicUrl', safeRow, safeFile, env, sources),
    logLevel: resolveField('logLevel', safeRow, safeFile, env, sources),
    hideInactiveRemoteWorkspaces: resolveField('hideInactiveRemoteWorkspaces', safeRow, safeFile, env, sources),
    hostedAutoApproveSameAccount: resolveField('hostedAutoApproveSameAccount', safeRow, safeFile, env, sources),
    allowRemoteEnvironments: resolveField('allowRemoteEnvironments', safeRow, safeFile, env, sources),
    allowRemoteWorkspaceManage: resolveField('allowRemoteWorkspaceManage', safeRow, safeFile, env, sources),
    remoteWorkspaceRoots: resolveField('remoteWorkspaceRoots', safeRow, safeFile, env, sources),
    telemetryEnabled: resolveField('telemetryEnabled', safeRow, safeFile, env, sources),
  }
  return { values, sources }
}

/**
 * Read `<DSH_HOME>/lan-gate.config.json` (DSH_HOME defaulting to `~/.dsh`).
 * Missing file, unparsable JSON, or a non-object root (arrays included) all
 * yield `{}` — a broken file must degrade to defaults, never take the host
 * process down. Never writes.
 * @param env - environment providing DSH_HOME; defaults to `process.env`.
 */
export function readFileConfig(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  try {
    const home = env.DSH_HOME ?? join(homedir(), '.dsh')
    const parsed: unknown = JSON.parse(readFileSync(join(home, 'lan-gate.config.json'), 'utf8'))
    return asLayer(parsed)
  } catch {
    return {}
  }
}

/**
 * The normalized role behind a row's `role` knob. Only the exact strings
 * `'client'` and `'peer'` mean those roles — everything else degrades to
 * host, so a typo runs the full plugin rather than silently dropping the
 * gateway and push halves. The value is read through {@link unwrapVolatile}
 * first: since T17 every row field arrives as a `{ get() }` live reference,
 * and comparing the wrapper itself against a role string would always answer
 * host (T17b). Resolution-order note: {@link resolveConfig} validates each
 * layer against the enum first, so an invalid row role can still be rescued
 * by the file layer; this function answers the final merged value. Kept on
 * the main entry's export surface for test/role-wiring.test.cjs.
 */
export function resolveRole(row: unknown): 'host' | 'client' | 'peer' {
  const value = unwrapVolatile((row as { role?: unknown } | null | undefined)?.role)
  if (value === 'client') return 'client'
  if (value === 'peer') return 'peer'
  return 'host'
}

/**
 * Whether the role serves remote access to OTHER machines: host and peer do
 * (the gateway, relay and push halves mount), a pure client does not. The
 * role-gate the wiring reads INSTEAD of a `=== 'host'` compare, so a peer
 * deploy gets the serving halves without every call site growing a third
 * branch (MS Phase 2 wires it through).
 */
export function servesRole(role: 'host' | 'client' | 'peer'): boolean {
  return role !== 'client'
}

/**
 * Whether the role dials OUT to paired servers: client and peer do (the
 * relay client / pool), a pure host has nothing to dial. {@link servesRole}'s
 * counterpart.
 */
export function connectsRole(role: 'host' | 'client' | 'peer'): boolean {
  return role !== 'host'
}

/**
 * The DSH loader's config schema for the plugin row: what the settings form
 * renders and what it hands `apply()`. Every field is `z.any()` on purpose —
 * legality is entirely {@link resolveConfig}'s job. A schemastery type
 * mismatch (`z.number()` meeting `port: "abc"`) makes the loader throw away
 * the whole row and the plugin never loads, which would break the T11
 * promise that a botched `role` degrades to host instead of killing the
 * plugin. So this schema only declares: WHICH fields exist (the form's
 * field list), WHICH one is a secret (`deviceToken`, redacted from every
 * settings wire surface), and that every field is volatile (live).
 *
 * No `.default()` anywhere: a schema default would be written into every row
 * at load and `lan-gate.config.json`'s fallback would never get a turn — the
 * real defaults live in {@link DEFAULTS}.
 *
 * EVERY field is volatile, and that is not an optimization: DSH 0.2.0's
 * settings service builds the form from volatile fields ONLY (its
 * `volatileForm` drops non-volatile ones, and a `mutate` outside the volatile
 * subtree is refused), so a non-volatile field is invisible in the settings
 * page and unsaveable from it — T12 made the restart-required fields
 * non-volatile and the whole settings surface went dark for them. The cost
 * is that the loader hands every volatile field to `apply()` as a `{ get() }`
 * wrapper instead of the value, so EVERY row read goes through
 * {@link unwrapVolatile} at use time (or through {@link resolveConfig},
 * which unwraps per field). "Changed value requires a restart" therefore
 * cannot ride the volatility flag: the fields in `RESTART_FIELDS`
 * (src/restart-fields.ts) are re-resolved the moment the loader announces a
 * volatile-only change (`loader/volatile-update`, T17b) and on a 2-second
 * poll besides, and reload the plugin row when their fingerprint moves — a
 * row reload re-runs `apply()`, which restarts the gateway child and the
 * push half.
 */
export const Config = z.object({
  role: z.any().volatile(),
  port: z.any().volatile(),
  host: z.any().volatile(),
  targetPort: z.any().volatile(),
  rateLimit: z.any().volatile(),
  trustedProxies: z.any().volatile(),
  vapidSubject: z.any().volatile(),
  lang: z.any().volatile(),
  pushEvents: z.any().volatile(),
  pushDebounceMs: z.any().volatile(),
  pushSummary: z.any().volatile(),
  pushTurnEnd: z.any().volatile(),
  pushTool: z.any().volatile(),
  // Push-leg master switch and session-name line (P55-1): apply() wires its
  // listeners and the push_notify tool from them, so both reload the row on
  // change (RESTART_FIELDS).
  pushEnabled: z.any().volatile(),
  pushSessionName: z.any().volatile(),
  serverName: z.any().volatile(),
  idleHours: z.any().volatile(),
  // The pairing cap: live-read by the relay pool / client routes per
  // request, so — like idleHours — deliberately NOT in RESTART_FIELDS.
  maxServers: z.any().volatile(),
  autoShareNewSessions: z.any().volatile(),
  // Plugin-bridge consent (PB-1): a name → boolean map, live-read at compare
  // time — a consent flip must apply without a row restart, so it is
  // deliberately NOT in RESTART_FIELDS.
  pluginBridgeConsent: z.any().volatile(),
  // Gateway-wizard declared fields (GW-1): the ingress mode/domain/port and
  // the ACME contact and verified origin, all live-read by the wizard routes
  // (never snapshotted) and deliberately NOT in RESTART_FIELDS.
  ingressMode: z.any().volatile(),
  ingressDomain: z.any().volatile(),
  ingressHttpsPort: z.any().volatile(),
  ingressAcmeEmail: z.any().volatile(),
  ingressPublicUrl: z.any().volatile(),
  // The log threshold (T2): read live by the ring's level getter — a flip
  // must apply to the next line without reloading the row.
  logLevel: z.any().volatile(),
  // Hide empty/inactive remote workspaces in the sidebar while keeping them
  // selectable in New Session workspace pickers (live-read, default true).
  hideInactiveRemoteWorkspaces: z.any().volatile(),
  hostedAutoApproveSameAccount: z.any().volatile(),
  allowRemoteEnvironments: z.any().volatile(),
  allowRemoteWorkspaceManage: z.any().volatile(),
  remoteWorkspaceRoots: z.any().volatile(),
  telemetryEnabled: z.any().volatile(),
  // Client-half knobs (T16): where the phone finds the gateway, and the
  // pairing token it presents. `role('secret')` keeps the token out of every
  // settings wire surface, like the verifier plugin's API key.
  serverUrl: z.any().volatile(),
  deviceToken: z.string().role('secret').volatile(),
  // Interface-half knobs, read live off the row by src/index.ts (unwrapped
  // per request, like every volatile field).
  turnFoldDesktop: z.any().volatile(),
  keyboardLiftRatio: z.any().volatile(),
  keyboardLiftMaxPx: z.any().volatile(),
  keyboardSafetyPadPx: z.any().volatile(),
  maxUploadBytes: z.any().volatile(),
})
