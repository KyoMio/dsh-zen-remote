/* dsh-mobile-pwa · lan-gate-server.cjs
 *
 * Public-facing gateway for DeepSeek Harness (DSH), designed to sit BEHIND a
 * TLS-terminating reverse proxy (nginx/Caddy) owned by the user.
 *
 * Trust model (v2, rework/public-auth-push):
 *   - Device identity = pairing credential, NOT source IP. Web devices carry
 *     the `lg_device` cookie; desktop-client devices (another machine's DSH
 *     desktop app, driven by its zen-remote plugin) send
 *     `Authorization: Bearer <token>` instead.
 *   - Roles: `web` devices browse everything as before; `desktop-client`
 *     devices may only touch the relay prefix /_dsh/zen-remote/relay/ (HTTP
 *     and WebSocket) — DSH's relay routes decide what they serve. Device
 *     requests are marked for upstream with x-zen-remote-* headers.
 *   - New devices see a pairing page; they redeem a short-lived one-time code
 *     generated from the dsh-zen-remote settings page in DSH's Plugins page.
 *     Failed attempts are rate-limited and locked out.
 *   - The ONLY IP-based trust left: a loopback socket carrying no
 *     X-Forwarded-* headers is the local user (admin + pairing-code
 *     generation + push trigger). Proxied requests always carry forwarded
 *     headers, so they can never look local.
 *   - X-Forwarded-For / X-Forwarded-Proto are honored only when the socket
 *     peer is loopback (same-host proxy) or listed in
 *     LAN_GATE_TRUSTED_PROXIES.
 *
 * PWA features (manifest, service worker, push) require the HTTPS the proxy
 * provides. Push is real Web Push: VAPID + aes128gcm via the `web-push` dep
 * (the one runtime dependency; everything else is Node stdlib).
 */

const INITIAL_PPID = process.ppid
// CP4: a parent that dies without a SIGTERM (crash, kill -9) would leave this
// child holding the port forever as an orphan. Every 5s the parent must still
// exist — reparented to pid 1 or a subreaper (ppid changed from INITIAL_PPID),
// or un-signalable for any reason other than EPERM (which means "exists, not
// ours"), means it is gone: shut down. An invalid initial ppid (0/negative/NaN)
// is never probed and never reported as gone.
function checkParentGone(opts) {
  var o = opts || {}
  var initialPpid = o.initialPpid === undefined ? INITIAL_PPID : o.initialPpid
  var currentPpid = o.currentPpid === undefined ? process.ppid : o.currentPpid
  var kill = typeof o.kill === 'function' ? o.kill : function (pid, sig) { return process.kill(pid, sig) }
  if (!(initialPpid > 0)) return false
  if (currentPpid === 1 || currentPpid !== initialPpid) return true
  try { kill(initialPpid, 0); return false } catch (e) { return !e || e.code !== 'EPERM' }
}
if (require.main !== module) {
  module.exports = { checkParentGone: checkParentGone }
  return
}
const os = require('node:os')
const crypto = require('node:crypto')
const http = require('node:http')
const http2 = require('node:http2')
const https = require('node:https')
const zlib = require('node:zlib')
const net = require('node:net')
const dns = require('node:dns')
const tls = require('node:tls')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
let webpush = null
try {
  webpush = require('web-push')
} catch {
  const roots = [
    process.env.LAN_GATE_PROFILE_NODE_MODULES,
    path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'profiles', 'desktop', 'node_modules', 'package.json'),
    path.join(process.cwd(), 'node_modules', 'package.json'),
  ].filter(Boolean)
  for (const root of roots) {
    try {
      webpush = createRequire(root)('web-push')
      break
    } catch {}
  }
  if (!webpush) {
    console.warn('[lan-gate] optional web-push package not found; Web Push notifications disabled')
  }
}

// Optional config file: <DSH_HOME>/lan-gate.config.json — same keys as the
// cordis config ({port, host, targetPort, rateLimit, trustedProxies,
// vapidSubject, lang, pushEvents, pushDebounceMs, pushSummary}). Explicit env wins.
function configFile() {
  try {
    var home = process.env.DSH_HOME || require('node:path').join(require('node:os').homedir(), '.dsh')
    var raw = JSON.parse(require('node:fs').readFileSync(require('node:path').join(home, 'lan-gate.config.json'), 'utf8'))
    return raw !== null && typeof raw === 'object' ? raw : {}
  } catch (e) { return {} }
}
const FILE_CONFIG = configFile()
function cfg(envName, fileKey, fallback) {
  if (process.env[envName] !== undefined) return process.env[envName]
  if (FILE_CONFIG[fileKey] !== undefined && FILE_CONFIG[fileKey] !== null) return String(FILE_CONFIG[fileKey])
  return fallback
}

var PROXY_PORT = Number(cfg('LAN_GATE_PORT', 'port', 3088))
const LISTEN_HOST = cfg('LAN_GATE_HOST', 'host', '127.0.0.1')
const RATE_LIMIT_PER_MIN = Number(cfg('LAN_GATE_RATE_LIMIT', 'rateLimit', 120))
function unbracketHost(h) {
  var s = String(h || '').trim()
  return s.charAt(0) === '[' && s.charAt(s.length - 1) === ']' ? s.slice(1, -1) : s
}
function formatUrlHost(h) {
  var s = String(h || '')
  return s.indexOf(':') >= 0 && s.charAt(0) !== '[' ? '[' + s + ']' : s
}
function formatHostPort(host, port) {
  return formatUrlHost(host) + ':' + port
}
const TARGET_HOST = unbracketHost(cfg('LAN_GATE_TARGET_HOST', 'targetHost', '127.0.0.1')) || '127.0.0.1'
const TARGET_PORT = Number(cfg('LAN_GATE_TARGET_PORT', 'targetPort', 3080))
var TARGET_AUTHORITY = formatHostPort(TARGET_HOST, TARGET_PORT)
// 0.1.2 browser auth: the host half hands us a one-use token URL via env.
// ABSENT env = 0.1.1 mode — every auth-exchange branch below short-circuits
// and proxying behaves exactly as before. Only the token value is kept (and
// never written to any response, log, or state file).
var UPSTREAM_TOKEN = null
var TARGET_PROTOCOL = String(cfg('LAN_GATE_TARGET_PROTOCOL', 'targetProtocol', 'http:') || '').toLowerCase() === 'https:' ? 'https:' : 'http:'
;(function () {
  var url = process.env.LAN_GATE_UPSTREAM_TOKEN_URL
  if (!url) return
  try {
    var parsed = new URL(url)
    if (parsed.protocol === 'https:') TARGET_PROTOCOL = 'https:'
    UPSTREAM_TOKEN = parsed.searchParams.get('token') || null
  } catch (e) { UPSTREAM_TOKEN = null }
})()
var TARGET_URL_BASE = (function () {
  try { return new URL(TARGET_PROTOCOL + '//' + TARGET_AUTHORITY) } catch (e) { return null }
})()
function isLoopbackTrustedHost(h) {
  var host = unbracketHost(h).toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}
function upstreamRequest(opts, cb) {
  if (TARGET_PROTOCOL === 'https:') {
    var tlsOpts = { rejectUnauthorized: !isLoopbackTrustedHost(TARGET_HOST) }
    if (!net.isIP(TARGET_HOST)) tlsOpts.servername = TARGET_HOST
    for (var k in opts) tlsOpts[k] = opts[k]
    return https.request(tlsOpts, cb)
  }
  return http.request(opts, cb)
}
function upstreamConnect(port, host, cb) {
  if (TARGET_PROTOCOL === 'https:') {
    var tlsOpts = { port: port, host: host, rejectUnauthorized: !isLoopbackTrustedHost(host) }
    if (!net.isIP(host)) tlsOpts.servername = host
    return tls.connect(tlsOpts, cb)
  }
  return net.connect(port, host, cb)
}
const TRUSTED_PROXIES = String(cfg('LAN_GATE_TRUSTED_PROXIES', 'trustedProxies', '')).split(',').map(function (s) { return s.trim() }).filter(Boolean)
// UI language for the pages this file serves. "auto" (default) follows the
// requesting browser's Accept-Language, which is the only language signal a
// pairing visitor ever gives us; "zh"/"en" pin it. dsh-push.mjs reads the same
// `lang` key but cannot do "auto" — see its own note.
const LANG = String(cfg('LAN_GATE_LANG', 'lang', 'auto'))
function langOf(req) {
  if (LANG === 'zh' || LANG === 'en') return LANG
  var first = String((req && req.headers && req.headers['accept-language']) || '').split(',')[0].trim().toLowerCase()
  return !first || first.indexOf('zh') === 0 ? 'zh' : 'en'
}

const COOKIE_NAME = 'lg_device'
// The only paths a desktop-client device may request (HTTP + WS upgrade).
// Web devices and the local user are not gated on it — the relay routes
// inside DSH decide what they get served there.
const RELAY_PREFIX = '/_dsh/zen-remote/relay/'
// T22a: shared secret between the dsh-zen-remote host plugin and this gateway.
// The plugin mints a fresh one per apply and hands it over ONLY through
// LAN_GATE_RELAY_SECRET (lan-gate.mjs writes it, unconditionally overriding
// and otherwise deleting the variable — the value is never taken from user
// config). Non-empty: every device-authenticated forward carries
// x-zen-remote-secret so DSH's relay routes can tell gateway traffic from a
// local process forging the marking headers against 127.0.0.1. Empty: no
// header is ever added, and DSH's relay routes (which reject an empty secret
// on their side) refuse every relay request.
var RELAY_SECRET = String(process.env.LAN_GATE_RELAY_SECRET || '')
var HOSTED_SECRET = String(process.env.LAN_GATE_HOSTED_SECRET || '')
var HOSTED_PORT_CONFIGURED = process.env.LAN_GATE_HOSTED_PORT !== undefined
var HOSTED_PORT = HOSTED_PORT_CONFIGURED ? Number(process.env.LAN_GATE_HOSTED_PORT) : 0
var HOSTED_ENABLED = HOSTED_SECRET !== '' || HOSTED_PORT_CONFIGURED || String(process.env.LAN_GATE_HOSTED_ENABLED || '') === '1'
const HOSTED_MAX_CONNS = Math.max(1, Number(process.env.LAN_GATE_HOSTED_MAX_CONNS) || 32)
var HOSTED_NETWORK_ID = String(process.env.LAN_GATE_HOSTED_NETWORK_ID || '')
var HOSTED_ROUTE_ID = String(process.env.LAN_GATE_HOSTED_ROUTE_ID || '')
var HOSTED_FQDN = String(process.env.LAN_GATE_HOSTED_FQDN || '')
var HOSTED_MODE = String(process.env.LAN_GATE_HOSTED_MODE || 'tls-passthrough') === 'gateway-tls' ? 'gateway-tls' : 'tls-passthrough'
var HOSTED_PUBLIC_URL = String(process.env.LAN_GATE_HOSTED_PUBLIC_URL || '')
var HOSTED_STATUS_URL = String(process.env.LAN_GATE_HOSTED_STATUS_URL || '')
function isHostedReady() {
  return HOSTED_MODE === 'gateway-tls' ? Boolean(HOSTED_ROUTE_ID && HOSTED_FQDN) : (hostedSecureCtx !== null)
}
function hostedUrlBase() {
  if (HOSTED_PUBLIC_URL) return HOSTED_PUBLIC_URL.replace(/\/+$/, '')
  if (HOSTED_FQDN) return 'https://' + HOSTED_FQDN
  return null
}
var HOSTED_CERT_PATH = String(process.env.LAN_GATE_HOSTED_CERT_PATH || '')
var HOSTED_KEY_PATH = String(process.env.LAN_GATE_HOSTED_KEY_PATH || '')
var HOSTED_GRANT_VERIFY_URL = String(process.env.LAN_GATE_HOSTED_GRANT_VERIFY_URL || '')
var HOSTED_AUTO_APPROVE_SAME_ACCOUNT = cfg('LAN_GATE_HOSTED_AUTO_APPROVE_SAME_ACCOUNT', 'hostedAutoApproveSameAccount', 'false') === 'true'
var HOSTED_STUN_SERVERS = sanitizeHostedStunServers(String(process.env.LAN_GATE_HOSTED_STUN_SERVERS || '').split(','))
var HOSTED_ICE_SERVERS = []
// The relay gate admits a path only when its RAW form and its URL-normalized
// form are byte-identical: DSH routes on new URL(req.url).pathname, which
// resolves `..`, %-encoded dots and backslashes as "up one level", so a
// prefix check on the raw string alone would let /_dsh/zen-remote/relay/../../
// reach non-relay API routes. Exact equality means DSH's router sees exactly
// the bytes we admitted — nothing to reinterpret. Unparseable paths are
// refused (fail closed).
function relayPathOk(url) {
  var raw = String(url || '/').split('?')[0]
  var normalized
  try { normalized = new URL(raw, 'http://x').pathname } catch (e) { return false }
  if (normalized !== raw || raw.indexOf(RELAY_PREFIX) !== 0) return false
  var decoded
  try { decoded = decodeURIComponent(raw) } catch (e) { return false }
  return decoded === raw
}
const PAIR_CODE_TTL_MS = 10 * 60 * 1000
const PAIR_MAX_FAILS = 5
const PAIR_LOCK_MS = 15 * 60 * 1000
const MAX_PUSH_SUBSCRIPTIONS = 20
const HTML_BUFFER_MAX = 2 * 1024 * 1024

const PKG_ROOT = __dirname
const PWA_DIR = path.join(PKG_ROOT, 'pwa')

// ---- state (v2) -------------------------------------------------------------
// { version: 2,
//   devices: { <id>: { id, token, name, role, kind, createdAt, lastSeen, ua } },
//   vapid: { publicKey, privateKey },
//   pushSubscriptions: { <deviceId>: { endpoint, keys, at, ua } } }
// role is the access channel ('web' | 'desktop-client'); kind stays the
// display layout (auto/phone/desktop) — unrelated concerns on purpose.
// Pairing codes are memory-only on purpose: a restart voids outstanding codes.
function dshHome() { return process.env.DSH_HOME || path.join(os.homedir(), '.dsh') }
function stateFile() { return path.join(dshHome(), 'lan-gate-state.json') }

// ONE sanitizer for EVERY device-name write (pairing claim, admin
// rename, the device/name endpoint) and for names loaded from a state file.
// Trim first, then cap at 40 WHOLE characters — String#slice(0, 40) could cut
// an astral emoji in half (39 chars + emoji hits this for ordinary users),
// and a lone surrogate both makes encodeURIComponent THROW (a URIError that
// used to take the whole gateway down, on every request until the name was
// fixed) and survives JSON into the state file, crashing the next boot too.
// toWellFormed() (Node 20+) mops up any stray surrogate that remains; the
// manual walk replaces lone surrogates with U+FFFD on older runtimes.
function replaceLoneSurrogates(s) {
  var out = ''
  for (var i = 0; i < s.length; i++) {
    var code = s.charCodeAt(i)
    var isHigh = code >= 0xD800 && code <= 0xDBFF
    var isLow = code >= 0xDC00 && code <= 0xDFFF
    if (isHigh && i + 1 < s.length) {
      var next = s.charCodeAt(i + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) { out += s.charAt(i) + s.charAt(i + 1); i += 1; continue }
    }
    if (isHigh || isLow) { out += '\uFFFD' } else { out += s.charAt(i) }
  }
  return out
}
function sanitizeDeviceName(raw) {
  var s = String(raw == null ? '' : raw).trim()
  var chars = Array.from(s)
  if (chars.length > 40) s = chars.slice(0, 40).join('')
  if (typeof s.toWellFormed === 'function') return s.toWellFormed()
  return replaceLoneSurrogates(s)
}

function renameWithRetrySync(srcPath, destPath) {
  if (process.platform !== 'win32') { fs.renameSync(srcPath, destPath); return }
  var delayMs = 10
  for (var attempt = 0; ; attempt++) {
    try { fs.renameSync(srcPath, destPath); return }
    catch (err) {
      var code = err && err.code
      var transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
      if (attempt >= 5 || !transient) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs)
      delayMs *= 2
    }
  }
}

function runtimePortFile() { return path.join(dshHome(), 'lan-gate-runtime.json') }
var HOSTED_BOUND_PORT = null
function writeRuntimePort(port) {
  var tmp = null
  try {
    fs.mkdirSync(dshHome(), { recursive: true })
    tmp = runtimePortFile() + '.tmp.' + process.pid + '.' + Date.now()
    var payload = { pid: process.pid, port: port, host: LISTEN_HOST, updatedAt: Date.now() }
    if (HOSTED_BOUND_PORT !== null) payload.hostedPort = HOSTED_BOUND_PORT
    fs.writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
    try { fs.chmodSync(tmp, 0o600) } catch (e) {}
    renameWithRetrySync(tmp, runtimePortFile())
  } catch (e) {
    if (tmp) { try { fs.unlinkSync(tmp) } catch (e2) {} }
  }
}
function removeRuntimePort() {
  try {
    var cur = JSON.parse(fs.readFileSync(runtimePortFile(), 'utf8'))
    if (cur && cur.pid === process.pid) fs.unlinkSync(runtimePortFile())
  } catch (e) {}
}

function loadState() {
  var sf = stateFile()
  var content = null
  try { content = fs.readFileSync(sf, 'utf8') } catch (e) { content = null }
  var raw = null
  if (content !== null) {
    try {
      raw = JSON.parse(content)
    } catch (e) {
      var backup = sf + '.corrupt.' + Date.now()
      try { fs.renameSync(sf, backup); console.error('[lan-gate] corrupt state backed up to ' + backup) } catch (e2) {}
      raw = null
    }
  }
  if (raw && typeof raw === 'object' && raw.version === 2) {
    var devices = (raw.devices && typeof raw.devices === 'object') ? raw.devices : {}
    // Every device predating roles behaved as a web device — backfill 'web'
    // for missing/invalid values and rewrite the file once so the migration
    // survives restarts. version stays 2.
    var rolesPatched = false
    var namesSanitized = false
    for (var rid in devices) {
      var rd = devices[rid]
      if (rd && typeof rd === 'object') {
        if (rd.role !== 'web' && rd.role !== 'desktop-client') { rd.role = 'web'; rolesPatched = true }
        // Scrub a name an older build already poisoned (a half-cut
        // emoji survives JSON and would break every forward forever).
        var clean = sanitizeDeviceName(rd.name)
        if (clean !== rd.name) { rd.name = clean; namesSanitized = true }
      }
    }
    var cleanHandoffs = {}
    var handoffsPruned = false
    if (raw.installHandoffs !== undefined) {
      if (raw.installHandoffs && typeof raw.installHandoffs === 'object' && !Array.isArray(raw.installHandoffs)) {
        var nowMs = Date.now()
        for (var tok in raw.installHandoffs) {
          var rec = raw.installHandoffs[tok]
          var owner = rec && typeof rec === 'object' && typeof rec.deviceId === 'string' ? devices[rec.deviceId] : null
          if (tok && rec && typeof rec.expiresAt === 'number' && rec.expiresAt > nowMs && owner && owner.role !== 'desktop-client') {
            cleanHandoffs[tok] = { deviceId: rec.deviceId, expiresAt: rec.expiresAt }
          } else {
            handoffsPruned = true
          }
        }
      } else {
        handoffsPruned = true
      }
    }
    var loaded = {
      version: 2,
      devices: devices,
      vapid: (raw.vapid && raw.vapid.publicKey && raw.vapid.privateKey) ? raw.vapid : null,
      pushSubscriptions: (raw.pushSubscriptions && typeof raw.pushSubscriptions === 'object') ? raw.pushSubscriptions : {},
      installHandoffs: cleanHandoffs
    }
    if (rolesPatched || namesSanitized || handoffsPruned) saveState(loaded)
    return loaded
  }
  if (raw && typeof raw === 'object' && raw.decisions) {
    // v1 (per-IP approvals) is meaningless under the token model: archive it.
    try { fs.renameSync(sf, sf + '.v1.bak'); console.log('[lan-gate] archived v1 state to lan-gate-state.json.v1.bak') } catch (e) {}
  }
  return { version: 2, devices: {}, vapid: null, pushSubscriptions: {}, installHandoffs: {} }
}
function saveState(snapshot) {
  var tmp = null
  try {
    fs.mkdirSync(dshHome(), { recursive: true })
    var sf = stateFile()
    tmp = sf + '.tmp.' + process.pid + '.' + Date.now() + '.' + crypto.randomBytes(4).toString('hex')
    fs.writeFileSync(tmp, JSON.stringify(snapshot || state, null, 2), { encoding: 'utf8', mode: 0o600 })
    try { fs.chmodSync(tmp, 0o600) } catch (e) {}
    renameWithRetrySync(tmp, sf)
  } catch (e) {
    if (tmp) { try { fs.unlinkSync(tmp) } catch (e2) {} }
    console.error('[lan-gate] saveState failed:', e && e.message ? e.message : e)
  }
}

var state = loadState()
if (webpush && !state.vapid) { state.vapid = webpush.generateVAPIDKeys(); saveState() }
// Apple's push service (web.push.apple.com) rejects a VAPID subject that
// isn't a routable contact with 403 BadJwtToken. The built-in default is
// routable, and invalid explicit configs fall back to it for web-push.
const VAPID_DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/
const VAPID_MAILTO_LOCAL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/
const VAPID_NON_ROUTABLE_TLDS = { localhost: true, local: true, invalid: true, example: true }
function isRoutableVapidHost(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 253) return false
  var host = value.toLowerCase()
  if (host === 'localhost' || host.slice(-10) === '.localhost') return false
  var labels = host.split('.')
  if (labels.length < 2) return false
  for (var i = 0; i < labels.length; i++) {
    if (!VAPID_DOMAIN_LABEL.test(labels[i])) return false
  }
  var tld = labels[labels.length - 1]
  if (/^\d+$/.test(tld)) return false
  return VAPID_NON_ROUTABLE_TLDS[tld] !== true
}
function isRoutableVapidSubject(s) {
  if (typeof s !== 'string' || s === '') return false
  if (/[\s\u0000-\u001f\u007f]/.test(s)) return false
  if (s.slice(0, 7) === 'mailto:') {
    var address = s.slice(7)
    var at = address.indexOf('@')
    if (at <= 0 || at !== address.lastIndexOf('@') || at === address.length - 1) return false
    var local = address.slice(0, at)
    var host = address.slice(at + 1)
    if (!VAPID_MAILTO_LOCAL.test(local)) return false
    if (local.charAt(0) === '.' || local.charAt(local.length - 1) === '.' || local.indexOf('..') >= 0) return false
    return isRoutableVapidHost(host)
  }
  if (s.slice(0, 8) === 'https://') {
    var parsed
    try { parsed = new URL(s) } catch (e) { return false }
    if (parsed.protocol !== 'https:') return false
    if (parsed.username !== '' || parsed.password !== '') return false
    return isRoutableVapidHost(parsed.hostname)
  }
  return false
}
const DEFAULT_VAPID_SUBJECT = 'mailto:support@zen-remote.com'
const CONFIGURED_VAPID_SUBJECT = cfg('LAN_GATE_VAPID_SUBJECT', 'vapidSubject', DEFAULT_VAPID_SUBJECT)
function explicitUserVapidFromEnv() {
  var flag = process.env.LAN_GATE_VAPID_SUBJECT_EXPLICIT
  if (flag === '0') return false
  if (flag === '1') return true
  var envSubject = process.env.LAN_GATE_VAPID_SUBJECT
  if (typeof envSubject === 'string' && envSubject !== '') return true
  var fileSubject = FILE_CONFIG.vapidSubject
  return typeof fileSubject === 'string' && fileSubject.trim() !== ''
}
// True only when the user explicitly supplied a subject (env / row / file).
// The built-in default is routable but must stay overridable by OAuth auto-fill
// and the hosted fallback without restarting the child.
const EXPLICIT_USER_VAPID = explicitUserVapidFromEnv()
var HOSTED_VAPID_FALLBACK = String(process.env.LAN_GATE_HOSTED_VAPID_SUBJECT || '')
var OAUTH_VAPID_SUBJECT = ''
// Precedence: explicit routable user config > official OAuth account
// email auto-fill > hosted gateway fallback > explicit invalid (missing; safe
// default used for web-push) > unconfigured built-in default. The hot
// /lan-gate/vapid-subject endpoint updates the in-memory OAuth/fallback slot
// without restarting the child, so the host's restart watcher never sees a
// watched-field move and hosted TLS streams stay up.
function vapidSubjectStatusFor(oauth, hosted) {
  if (EXPLICIT_USER_VAPID && isRoutableVapidSubject(CONFIGURED_VAPID_SUBJECT)) return 'configured'
  if (isRoutableVapidSubject(oauth)) return 'oauth-auto'
  if (isRoutableVapidSubject(hosted)) return 'hosted-fallback'
  if (EXPLICIT_USER_VAPID && CONFIGURED_VAPID_SUBJECT !== '') return 'missing'
  return 'configured'
}
function effectiveVapidSubjectFor(oauth, hosted) {
  var status = vapidSubjectStatusFor(oauth, hosted)
  if (status === 'configured') {
    return EXPLICIT_USER_VAPID && isRoutableVapidSubject(CONFIGURED_VAPID_SUBJECT)
      ? CONFIGURED_VAPID_SUBJECT
      : DEFAULT_VAPID_SUBJECT
  }
  if (status === 'oauth-auto') return oauth
  if (status === 'hosted-fallback') return hosted
  return DEFAULT_VAPID_SUBJECT
}
function vapidSubjectStatus() { return vapidSubjectStatusFor(OAUTH_VAPID_SUBJECT, HOSTED_VAPID_FALLBACK) }
function effectiveVapidSubject() { return effectiveVapidSubjectFor(OAUTH_VAPID_SUBJECT, HOSTED_VAPID_FALLBACK) }
function commitVapidSubject(nextOAuth, nextHosted) {
  var nextSubject = effectiveVapidSubjectFor(nextOAuth, nextHosted)
  if (webpush && state.vapid) {
    try {
      webpush.setVapidDetails(nextSubject, state.vapid.publicKey, state.vapid.privateKey)
    } catch (e) {
      return { ok: false, changed: false }
    }
  }
  var changed = nextSubject !== VAPID_SUBJECT
  OAUTH_VAPID_SUBJECT = nextOAuth
  HOSTED_VAPID_FALLBACK = nextHosted
  VAPID_SUBJECT = nextSubject
  invalidateHtmlInjectCaches()
  return { ok: true, changed: changed }
}
function syncVapidDetails() {
  return commitVapidSubject(OAUTH_VAPID_SUBJECT, HOSTED_VAPID_FALLBACK)
}
var VAPID_SUBJECT = effectiveVapidSubjectFor(OAUTH_VAPID_SUBJECT, HOSTED_VAPID_FALLBACK)
function applyVapidSubject(nextSubject, source) {
  if (typeof nextSubject !== 'string') return { ok: true, changed: false }
  if (EXPLICIT_USER_VAPID && isRoutableVapidSubject(CONFIGURED_VAPID_SUBJECT)) return { ok: true, changed: false }
  if (!isRoutableVapidSubject(nextSubject)) return { ok: true, changed: false }
  if (source === 'oauth-auto') {
    if (nextSubject === OAUTH_VAPID_SUBJECT) return { ok: true, changed: false }
    return commitVapidSubject(nextSubject, HOSTED_VAPID_FALLBACK)
  }
  if (nextSubject === HOSTED_VAPID_FALLBACK) return { ok: true, changed: false }
  return commitVapidSubject(OAUTH_VAPID_SUBJECT, nextSubject)
}
function clearHostedVapidSubject() {
  if (HOSTED_VAPID_FALLBACK === '') return { ok: true, changed: false }
  return commitVapidSubject(OAUTH_VAPID_SUBJECT, '')
}
function resetOAuthVapidSubject() {
  if (EXPLICIT_USER_VAPID && isRoutableVapidSubject(CONFIGURED_VAPID_SUBJECT)) return { ok: true, changed: false }
  if (OAUTH_VAPID_SUBJECT === '') return { ok: true, changed: false }
  return commitVapidSubject('', HOSTED_VAPID_FALLBACK)
}
if (vapidSubjectStatus() === 'missing') {
  console.warn('[lan-gate] configured VAPID subject "' + CONFIGURED_VAPID_SUBJECT + '" is not a routable contact; using the built-in default "' + VAPID_SUBJECT + '" so iOS push keeps working. Fix "vapidSubject" to a real mailto: address or https:// URL, or clear it to restore the default.')
}
if (webpush && state.vapid) {
  var initialVapid = commitVapidSubject(OAUTH_VAPID_SUBJECT, HOSTED_VAPID_FALLBACK)
  if (!initialVapid.ok) {
    console.warn('[lan-gate] web-push VAPID initialization failed; push sending disabled until a valid VAPID subject is applied')
  }
}

var tokenIndex = new Map() // token -> device
for (var _id in state.devices) { var _d = state.devices[_id]; if (_d && _d.token) tokenIndex.set(_d.token, _d) }

var pairing = null            // { code, expiresAt, role }
var pairings = { web: null, 'desktop-client': null }
var pairFails = new Map()     // ip -> { count, lockedUntil }
var rateMap = new Map()       // ip -> { started, count }
var openSockets = new Map()   // device id -> Set<socket> — live WebSocket tunnels, killed on revoke/set-role
// GW-5 (wizard 来源 IP 自动检测): the socket peer of the last request that
// carried proxy headers from an IP we do NOT trust — almost always the
// operator's own reverse proxy whose address never entered
// LAN_GATE_TRUSTED_PROXIES. Runtime memory only, never persisted; the
// wizard's status projection reads it from /lan-gate/status and offers to
// trust the address.
var lastForwardedSource = null // { ip, at } | null
// GW-9 (wizard 最终验证 · cookie 安全检查): the last successful WEB claim —
// { id, secure, at } where `secure` is whether the claim rode
// X-Forwarded-Proto: https (i.e. the reverse proxy set it correctly and the
// issued cookie got its Secure flag). false means the proxy dropped the
// header; the wizard surfaces it instead of blessing the verification.
// Runtime memory only, never persisted.
var lastWebClaim = null // { id, secure, at } | null

var hostedTickets = new Map()          // ticket -> { createdAt, expiresAt, name }
var hostedPendingApprovals = new Map() // pendingId -> { id, routeId, name, ua, ip, createdAt, expiresAt, status, deviceId, deviceToken }
var hostedActiveConns = new Set()      // live TCP/TLS sockets from hosted loopback listener
var hostedSecureCtx = null
const HOSTED_TICKET_TTL_MS = 10 * 60 * 1000
const HOSTED_APPROVAL_TTL_MS = 5 * 60 * 1000

function setHostedCertPem(keyPem, certPem) {
  hostedSecureCtx = tls.createSecureContext({ key: keyPem, cert: certPem })
}
function loadInitialHostedCert() {
  if (!HOSTED_KEY_PATH || !HOSTED_CERT_PATH) return
  try {
    var k = fs.readFileSync(HOSTED_KEY_PATH, 'utf8')
    var c = fs.readFileSync(HOSTED_CERT_PATH, 'utf8')
    if (k && c) setHostedCertPem(k, c)
  } catch (e) {
    console.warn('[lan-gate] failed to load initial hosted cert: ' + String(e && e.message ? e.message : e))
  }
}
loadInitialHostedCert()

function getHostedMeta(req) {
  if (!req) return null
  var sock = (req.httpVersionMajor >= 2 && req.stream && req.stream.session)
    ? req.stream.session.socket
    : req.socket
  if (!sock) return null
  return sock.__zrHostedMeta || (sock._parent && sock._parent.__zrHostedMeta) || null
}

var HOSTED_RELAY_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/

function serverTimingForReq(req) {
  var meta = getHostedMeta(req)
  var parts = []
  if (meta) {
    if (meta.ingressRelayId) parts.push('zr-edge;desc="' + meta.ingressRelayId + '"')
    if (meta.homeRelayId) parts.push('zr-home;desc="' + meta.homeRelayId + '"')
    parts.push('zr-path;desc="hosted"')
  } else {
    parts.push('zr-path;desc="lan"')
  }
  return parts.join(', ')
}

function setServerTimingHeader(req, headers) {
  if (!req || !headers) return headers
  var timing = serverTimingForReq(req)
  var existingKey = null
  for (var k in headers) {
    if (Object.prototype.hasOwnProperty.call(headers, k) && String(k).toLowerCase() === 'server-timing') {
      existingKey = k
      break
    }
  }
  if (existingKey !== null) {
    var current = String(headers[existingKey] || '')
    if (current.indexOf('zr-path;') === -1) headers[existingKey] = current ? current + ', ' + timing : timing
  } else {
    headers['Server-Timing'] = timing
  }
  return headers
}

function bootPathContextFromReq(req) {
  var meta = getHostedMeta(req)
  return {
    path: meta ? 'hosted' : 'lan',
    edge: meta && meta.ingressRelayId ? meta.ingressRelayId : '',
    home: meta && meta.homeRelayId ? meta.homeRelayId : ''
  }
}

var HOSTED_ALLOWED_ADMIN_PATH = '/_dsh/zen-remote/admin/shares'
var HOSTED_FORBIDDEN_CHAR_RE = /[\u0000-\u001f\u007f\s\\]/
var HOSTED_DECODED_CTL_RE = /[\u0000-\u001f\u007f]/

function isHostedForbiddenPath(rawUrl, opts) {
  var full = typeof rawUrl === 'string' && rawUrl.length > 0 ? rawUrl : '/'
  if (full.charAt(0) !== '/' || full.indexOf('//') === 0 || HOSTED_FORBIDDEN_CHAR_RE.test(full)) return true
  var raw = full.split('?')[0] || '/'
  var norm, decoded, decodedNorm
  try {
    norm = new URL(raw, 'http://x').pathname
    decoded = decodeURIComponent(raw)
    if (HOSTED_DECODED_CTL_RE.test(decoded)) return true
    decodedNorm = new URL(decoded.replace(/[\\/]+/g, '/'), 'http://x').pathname
  } catch (e) {
    return true
  }
  var collapsedNorm = norm.replace(/\/+/g, '/')
  if (
    !(opts && opts.isUpgrade) &&
    raw === HOSTED_ALLOWED_ADMIN_PATH &&
    norm === HOSTED_ALLOWED_ADMIN_PATH &&
    collapsedNorm === HOSTED_ALLOWED_ADMIN_PATH &&
    decoded === HOSTED_ALLOWED_ADMIN_PATH &&
    decodedNorm === HOSTED_ALLOWED_ADMIN_PATH
  ) {
    return false
  }
  var check = function (p) {
    if (p === '/lan-gate/status' || p === '/lan-gate/action' || p === '/lan-gate/admin' ||
        p === '/lan-gate/pair' || p === '/lan-gate/pair/claim-desktop' ||
        p === '/lan-gate/vapid-subject' ||
        p === '/lan-gate/hosted/preapproved-ticket' || p === '/lan-gate/hosted/reload-cert' ||
        p === '/pwa/push/send') return true
    if (p === '/_dsh/zen-remote/admin' || p.indexOf('/_dsh/zen-remote/admin/') === 0) return true
    if (p === '/_dsh/zen-remote/wizard' || p.indexOf('/_dsh/zen-remote/wizard/') === 0) return true
    if (p === '/_dsh/zen-remote/hosted' || p.indexOf('/_dsh/zen-remote/hosted/') === 0) return true
    return false
  }
  var candidates = [raw, norm, collapsedNorm, decoded, decodedNorm]
  for (var i = 0; i < candidates.length; i++) {
    if (check(candidates[i]) || check(candidates[i].toLowerCase())) return true
  }
  return false
}

function sanitizeOutHeaders(req, headers) {
  if (!headers) return headers
  if (req && req.httpVersionMajor >= 2) {
    delete headers['connection']
    delete headers['keep-alive']
    delete headers['transfer-encoding']
    delete headers['upgrade']
    delete headers['proxy-connection']
  }
  setServerTimingHeader(req, headers)
  return headers
}

// ---- client identity --------------------------------------------------------
function normalizeIp(raw) { return String(raw || '').replace(/^::ffff:/, '') }
function isLoopbackIp(ip) { return ip === '127.0.0.1' || ip === '::1' }
function isPrivateOrLoopbackIp(ip) {
  if (isLoopbackIp(ip)) return true
  var m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (m4) {
    var a = Number(m4[1]), b = Number(m4[2]), c = Number(m4[3]), d = Number(m4[4])
    if (a > 255 || b > 255 || c > 255 || d > 255) return false
    if (a === 10 || a === 127) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT / Tailscale
    return false
  }
  var lower = String(ip || '').toLowerCase()
  return /^f[cd][0-9a-f]{2}:/.test(lower) || /^fe[89ab][0-9a-f]:/.test(lower)
}
function stripIpBrackets(host) {
  var s = String(host || '').trim()
  if (s.charAt(0) === '[' && s.charAt(s.length - 1) === ']') return s.slice(1, -1)
  return s
}
function parseIpv6Groups(ip) {
  var raw = String(ip || '').toLowerCase()
  if (!raw) return null
  var pct = raw.indexOf('%')
  if (pct >= 0) raw = raw.slice(0, pct)
  var dbl = raw.indexOf('::')
  if (dbl >= 0 && raw.indexOf('::', dbl + 2) >= 0) return null
  var leftStr = dbl >= 0 ? raw.slice(0, dbl) : raw
  var rightStr = dbl >= 0 ? raw.slice(dbl + 2) : ''
  var leftParts = leftStr ? leftStr.split(':') : []
  var rightParts = rightStr ? rightStr.split(':') : []
  function expandPart(part, isLast) {
    if (isLast && part.indexOf('.') >= 0) {
      var m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(part)
      if (!m4) return null
      var a = Number(m4[1]), b = Number(m4[2]), c = Number(m4[3]), d = Number(m4[4])
      if (a > 255 || b > 255 || c > 255 || d > 255) return null
      return [(a << 8) | b, (c << 8) | d]
    }
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
    return [parseInt(part, 16)]
  }
  var left = []
  for (var i = 0; i < leftParts.length; i++) {
    var expandedL = expandPart(leftParts[i], dbl < 0 && i === leftParts.length - 1)
    if (!expandedL) return null
    for (var li = 0; li < expandedL.length; li++) left.push(expandedL[li])
  }
  var right = []
  for (var j = 0; j < rightParts.length; j++) {
    var expandedR = expandPart(rightParts[j], j === rightParts.length - 1)
    if (!expandedR) return null
    for (var ri = 0; ri < expandedR.length; ri++) right.push(expandedR[ri])
  }
  if (dbl < 0) {
    return left.length === 8 ? left : null
  }
  var missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  var out = left.slice()
  for (var z = 0; z < missing; z++) out.push(0)
  for (var k = 0; k < right.length; k++) out.push(right[k])
  return out
}
function isNonPublicIpv4(ip) {
  var m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m4) return true
  var a = Number(m4[1]), b = Number(m4[2]), c = Number(m4[3]), d = Number(m4[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) return true
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10
  if (a === 127) return true // 127.0.0.0/8
  if (a === 169 && b === 254) return true // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a >= 224) return true // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false
}
function isNonPublicIp(rawIp) {
  var ip = stripIpBrackets(rawIp)
  if (!ip) return true
  var pct = ip.indexOf('%')
  if (pct >= 0) ip = ip.slice(0, pct)
  if (net.isIPv4(ip)) return isNonPublicIpv4(ip)
  if (net.isIPv6(ip)) {
    var g = parseIpv6Groups(ip)
    if (!g) return true
    var zeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0
    if (zeroPrefix && g[5] === 0) return true // ::, ::1, and ::/96
    if (zeroPrefix && g[5] === 0xffff) {
      var mappedV4 = ((g[6] >> 8) & 0xff) + '.' + (g[6] & 0xff) + '.' + ((g[7] >> 8) & 0xff) + '.' + (g[7] & 0xff)
      return isNonPublicIpv4(mappedV4) // ::ffff:0:0/96 IPv4-mapped
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      var nat64V4 = ((g[6] >> 8) & 0xff) + '.' + (g[6] & 0xff) + '.' + ((g[7] >> 8) & 0xff) + '.' + (g[7] & 0xff)
      return isNonPublicIpv4(nat64V4) // 64:ff9b::/96 NAT64 well-known prefix
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true // 64:ff9b:1::/48 local-use NAT64
    if ((g[0] & 0xfe00) === 0xfc00) return true // fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80) return true // fe80::/10
    if ((g[0] & 0xff00) === 0xff00) return true // ff00::/8
    return false
  }
  return true
}
function validatePushEndpointUrl(rawEndpoint) {
  if (typeof rawEndpoint !== 'string' || !rawEndpoint) return { ok: false, reason: 'bad-url' }
  var u
  try { u = new URL(rawEndpoint) } catch (e) { return { ok: false, reason: 'bad-url' } }
  if (u.username || u.password) return { ok: false, reason: 'credentials' }
  var host = stripIpBrackets(u.hostname).toLowerCase()
  if (!host) return { ok: false, reason: 'bad-host' }
  var allowHttpLoopback = process.env.LAN_GATE_ALLOW_HTTP_PUSH === '1' && u.protocol === 'http:' && host === '127.0.0.1'
  if (allowHttpLoopback) return { ok: true, url: u, host: host, allowHttpLoopback: true }
  if (u.protocol !== 'https:') return { ok: false, reason: 'bad-protocol' }
  var hostNoDot = host.replace(/\.+$/, '')
  if (!hostNoDot || hostNoDot === 'localhost' || hostNoDot.endsWith('.localhost') || hostNoDot.endsWith('.local') || hostNoDot.endsWith('.internal')) {
    return { ok: false, reason: 'non-public-host' }
  }
  if (net.isIP(host) && isNonPublicIp(host)) return { ok: false, reason: 'non-public-ip' }
  return { ok: true, url: u, host: host, allowHttpLoopback: false }
}
function resolvePublicPushHost(hostname, cb) {
  dns.lookup(hostname, { all: true }, function (err, addresses) {
    if (err) {
      // Unresolvable hostnames cannot be connected to; deliverPush enforces
      // fail-closed DNS-pinned validation before opening any socket.
      if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN' || err.code === 'ENODATA') {
        cb(null, [])
        return
      }
      cb(err)
      return
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      cb(null, [])
      return
    }
    for (var i = 0; i < addresses.length; i++) {
      if (!addresses[i] || isNonPublicIp(addresses[i].address)) {
        cb(new Error('push endpoint resolved to non-public IP'))
        return
      }
    }
    cb(null, addresses)
  })
}
function createPublicPushLookup() {
  return function publicPushLookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {} }
    var opts = options || {}
    var lookupOpts = { all: true }
    if (opts.family) lookupOpts.family = opts.family
    if (opts.hints) lookupOpts.hints = opts.hints
    if (opts.verbatim !== undefined) lookupOpts.verbatim = opts.verbatim
    dns.lookup(hostname, lookupOpts, function (err, addresses) {
      if (err) { callback(err); return }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        callback(new Error('push endpoint resolved no addresses'))
        return
      }
      for (var i = 0; i < addresses.length; i++) {
        if (!addresses[i] || isNonPublicIp(addresses[i].address)) {
          callback(new Error('push endpoint resolved to non-public IP'))
          return
        }
      }
      if (opts.all) callback(null, addresses)
      else callback(null, addresses[0].address, addresses[0].family)
    })
  }
}
function hasForwardHeaders(req) { return req.headers['x-forwarded-for'] !== undefined || req.headers['x-forwarded-proto'] !== undefined || req.headers['x-forwarded-host'] !== undefined }

// Resolve who is really talking to us. Forwarded headers are only trusted
// when the socket peer is the proxy (loopback or explicitly listed).
function resolveClient(req) {
  var hostedMeta = getHostedMeta(req)
  if (hostedMeta) {
    var hostedIp = (hostedMeta.clientIp && hostedMeta.clientIp !== '-') ? normalizeIp(hostedMeta.clientIp) : '0.0.0.0'
    return { ip: hostedIp, viaProxy: true, https: true, hosted: hostedMeta, trusted: false }
  }
  var sockIp = normalizeIp(req.socket && req.socket.remoteAddress)
  var proxyTrusted = isLoopbackIp(sockIp) || TRUSTED_PROXIES.indexOf(sockIp) >= 0
  var xff = req.headers['x-forwarded-for']
  if (proxyTrusted && typeof xff === 'string' && xff.trim() !== '') {
    var parts = xff.split(',').map(function (s) { return s.trim() }).filter(Boolean)
    var proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
    return { ip: normalizeIp(parts[parts.length - 1]) || sockIp, viaProxy: true, https: proto === 'https', trusted: true }
  }
  // GW-5: a proxy signature from a socket we do NOT trust. The request is
  // treated exactly as before (an ordinary untrusted client); the only new
  // effect is the advisory record for the wizard.
  if (!proxyTrusted && typeof xff === 'string' && xff.trim() !== '') {
    lastForwardedSource = { ip: sockIp, at: Date.now() }
  }
  return { ip: sockIp, viaProxy: false, https: false, trusted: proxyTrusted }
}
// CP4 (DNS rebinding): the loopback socket alone cannot vouch for the local
// user — a rebound domain resolves to 127.0.0.1, so an attacker page's
// requests arrive on a loopback socket with no forwarded headers, exactly
// like the operator's own. The Host must also name the loopback; anything
// else (including a missing Host, HTTP/1.0 style) fails closed. CP5: the
// port part must be digits or absent — 'localhost:evil' and
// 'localhost:1@evil' are not loopback authorities even though a loopback
// name hides before the colon, and leading/trailing whitespace is smuggled
// content, refused wholesale (llhttp trims outer whitespace before we ever
// see it; the check pins the function's own contract, not the parser's).
function hostNamesLoopback(raw) {
  var host = String(raw || '').toLowerCase()
  if (host === '' || host !== host.trim()) return false
  if (host.charAt(0) === '[') {
    var end = host.indexOf(']')
    if (end < 0) return false
    var after = host.slice(end + 1) // '' or ':port' — the port must be digits
    if (after !== '' && !/^:\d*$/.test(after)) return false
    return host.slice(0, end + 1) === '[::1]'
  }
  var colon = host.lastIndexOf(':')
  if (colon < 0) return host === '127.0.0.1' || host === 'localhost'
  return /^\d*$/.test(host.slice(colon + 1)) && (host.slice(0, colon) === '127.0.0.1' || host.slice(0, colon) === 'localhost')
}
// Local user at the keyboard: loopback socket, not proxied, loopback Host.
// Requests from the hosted loopback TLS listener are unconditionally non-local
// regardless of Host or X-Forwarded-* headers.
function isLocalDirect(req, client) {
  if (client && client.hosted) return false
  return !client.viaProxy && isLoopbackIp(client.ip) && !hasForwardHeaders(req) && hostNamesLoopback(req.headers.host)
}

var SAFE_HTTP_METHODS = { GET: 1, HEAD: 1, OPTIONS: 1 }

function expectedOriginForRequest(req, client) {
  var rawHost = req && req.headers
    ? (req.headers.host !== undefined ? req.headers.host : req.headers[':authority'])
    : undefined
  if (typeof rawHost !== 'string' || rawHost === '' || rawHost !== rawHost.trim() || /[\s/\\@#?]/.test(rawHost)) {
    return null
  }
  var xfp = (client && client.trusted && typeof req.headers['x-forwarded-proto'] === 'string')
    ? req.headers['x-forwarded-proto'].split(',')[0].trim().toLowerCase()
    : ''
  var proto = ((client && client.https === true) || xfp === 'https') ? 'https:' : 'http:'
  try {
    var parsed = new URL(proto + '//' + rawHost)
    if (parsed.protocol !== proto || parsed.origin === 'null') return null
    if (parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null
    return parsed.origin
  } catch (e) {
    return null
  }
}

function parseOriginHeader(rawOrigin) {
  if (typeof rawOrigin !== 'string' || rawOrigin === '' || rawOrigin !== rawOrigin.trim() || rawOrigin.toLowerCase() === 'null') {
    return null
  }
  var schemeEnd = rawOrigin.indexOf('://')
  if (schemeEnd < 0 || rawOrigin.indexOf('/', schemeEnd + 3) >= 0) return null
  try {
    var parsed = new URL(rawOrigin)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') return null
    if (parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null
    return parsed.origin
  } catch (e) {
    return null
  }
}

function isSameOriginHeader(rawOrigin, req, client) {
  var parsedOrigin = parseOriginHeader(rawOrigin)
  if (parsedOrigin === null) return false
  var expectedOrigin = expectedOriginForRequest(req, client)
  return expectedOrigin !== null && parsedOrigin === expectedOrigin
}

function isSameOriginReferer(rawReferer, req, client) {
  if (typeof rawReferer !== 'string' || rawReferer === '') return false
  var expectedOrigin = expectedOriginForRequest(req, client)
  if (expectedOrigin === null) return false
  try {
    var parsed = new URL(rawReferer)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') return false
    return parsed.origin === expectedOrigin
  } catch (e) {
    return false
  }
}

function isSameOriginRequest(req, client) {
  var rawFetchSite = req && req.headers ? req.headers['sec-fetch-site'] : undefined
  var fetchSite = typeof rawFetchSite === 'string'
    ? rawFetchSite.trim().toLowerCase()
    : (rawFetchSite === undefined ? '' : '__invalid__')
  if (fetchSite === 'cross-site' || fetchSite === 'same-site' || fetchSite === '__invalid__') return false
  var hasOrigin = Boolean(req && req.headers && req.headers.origin !== undefined)
  if (hasOrigin) {
    return isSameOriginHeader(req.headers.origin, req, client)
  }
  return fetchSite === '' || fetchSite === 'same-origin' || fetchSite === 'none'
}

// Each credential only ever matches its own role: a cookie is a web device,
// a Bearer token is a desktop-client device — presenting either one the
// "wrong" way authenticates nothing.
function deviceForReq(req) {
  var cookieTok = parseCookies(req)[COOKIE_NAME]
  if (cookieTok) {
    var cd = tokenIndex.get(cookieTok)
    if (cd && cd.role === 'web') return cd
  }
  var auth = String(req.headers.authorization || '')
  if (auth.slice(0, 7).toLowerCase() === 'bearer ') {
    var bd = tokenIndex.get(auth.slice(7).trim())
    if (bd && bd.role === 'desktop-client') return bd
  }
  return undefined
}

// ---- small helpers ----------------------------------------------------------
function parseCookies(req) { var out = {}, h = req.headers.cookie; if (typeof h !== 'string' || h === '') return out; var parts = h.split(';'); for (var i = 0; i < parts.length; i++) { var idx = parts[i].indexOf('='); if (idx < 0) continue; var key = parts[i].slice(0, idx).trim(), value = parts[i].slice(idx + 1).trim(); if (key !== '') out[key] = value } return out }
function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&#39;').replace(/"/g, '&quot;') }
// Responding while the request body is still in flight leaves stray bytes on
// the socket that get parsed as a bogus next request (connection poisoning,
// visible through a keep-alive reverse proxy). Drain to 'end' before replying.
function drainThen(req, res, send) {
  var fire = function () { if (res.writableEnded) return; try { send() } catch (e) {} }
  if (req.readableEnded) { fire(); return }
  // No method shortcut: even a GET can carry a body (Content-Length), and
  // replying before it drains poisons the connection.
  req.resume(); req.on('end', fire); req.on('close', fire); req.on('error', fire)
}
function json(req, res, code, value, extraHeaders) { drainThen(req, res, function () { var h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }; if (extraHeaders) { for (var k in extraHeaders) { if (Object.prototype.hasOwnProperty.call(extraHeaders, k)) h[k] = extraHeaders[k] } } res.writeHead(code, sanitizeOutHeaders(req, h)); res.end(JSON.stringify(value)) }) }
function sendHtml(req, res, code, html, extraHeaders) { drainThen(req, res, function () { var h = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' }; for (var k in (extraHeaders || {})) h[k] = extraHeaders[k]; res.writeHead(code, sanitizeOutHeaders(req, h)); res.end(html) }) }
function readJsonBody(req, maxBytes, cb) {
  var chunks = [], size = 0, settled = false
  function finish(body, errCode) {
    if (settled) return
    settled = true
    cb(body, errCode)
  }
  req.on('data', function (chunk) {
    if (settled) return
    if (size + chunk.length > maxBytes) {
      chunks = []
      try { req.pause() } catch (e) {}
      finish(null, 'oversized')
      return
    }
    size += chunk.length
    chunks.push(chunk)
  })
  req.on('end', function () {
    if (settled) return
    var body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch (e) { finish(null); return }
    finish(body && typeof body === 'object' ? body : null)
  })
  req.on('error', function () { finish(null) })
  req.on('aborted', function () { finish(null) })
}
function bodyErrorResponse(req, res, bodyErr) {
  if (bodyErr !== 'oversized') return false
  json(req, res, 413, { ok: false, reason: 'payload-too-large' })
  return true
}
function overRate(ip) { var now = Date.now(), rate = rateMap.get(ip); if (!rate || now - rate.started >= 60000) { rate = { started: now, count: 0 }; rateMap.set(ip, rate) } rate.count += 1; return rate.count > RATE_LIMIT_PER_MIN }

// ---- pairing ---------------------------------------------------------------
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789' // no 0/O/1/I/L
// Pairing codes are minted for one channel: a 'web' code is redeemed by the
// browser pairing page, a 'desktop-client' code by the remote desktop plugin.
function newPairingCode(role) {
  var bytes = crypto.randomBytes(8), code = ''
  for (var i = 0; i < 8; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
  var r = role === 'desktop-client' ? 'desktop-client' : 'web'
  var p = { code: code, expiresAt: Date.now() + PAIR_CODE_TTL_MS, role: r }
  pairings[r] = p
  pairing = p
  return p
}
function pairLock(ip) { var f = pairFails.get(ip); return (f && f.lockedUntil && f.lockedUntil > Date.now()) ? f.lockedUntil : 0 }
// `touched` feeds the sweep (CP4): an entry nobody has revisited for a full
// lock window is stale — old IPs and one-off probes would otherwise sit in
// the map forever.
function pairFail(ip) { var f = pairFails.get(ip) || { count: 0, lockedUntil: 0, touched: 0 }; f.count += 1; f.touched = Date.now(); if (f.count >= PAIR_MAX_FAILS) { f.lockedUntil = Date.now() + PAIR_LOCK_MS; f.count = 0 } pairFails.set(ip, f) }

function issueDeviceRecord(wantRole, rawName, ua, lang) {
  var id = crypto.randomBytes(6).toString('hex')
  var token = crypto.randomBytes(32).toString('hex')
  var name = sanitizeDeviceName(rawName) || (copyOf(lang || 'zh').deviceFallback + id.slice(0, 4))
  var device = { id: id, token: token, name: name, role: wantRole, kind: 'auto', createdAt: Date.now(), lastSeen: Date.now(), ua: String(ua || '').slice(0, 160) }
  state.devices[id] = device
  tokenIndex.set(token, device)
  saveState()
  return device
}

function setDeviceCookieHeader(res, device, httpsFlag) {
  var flags = 'Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000' + (httpsFlag ? '; Secure' : '')
  res.setHeader('Set-Cookie', COOKIE_NAME + '=' + device.token + '; ' + flags)
}

function verifyHostedGrantCallback(grant, routeId, cb) {
  if (!HOSTED_GRANT_VERIFY_URL) { cb(new Error('grant-verifier-unconfigured'), null); return }
  var parsed
  try { parsed = new URL(HOSTED_GRANT_VERIFY_URL) } catch (e) { cb(e, null); return }
  var transport = parsed.protocol === 'https:' ? https : http
  var payload = JSON.stringify({ grant: grant, routeId: routeId || HOSTED_ROUTE_ID || '' })
  var headers = {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(payload)),
    'x-zen-remote-hosted-secret': HOSTED_SECRET
  }
  if (RELAY_SECRET) headers['x-zen-remote-secret'] = RELAY_SECRET
  var reqOpts = { method: 'POST', headers: headers }
  if (parsed.protocol === 'https:') {
    var parsedHost = unbracketHost(parsed.hostname)
    reqOpts.rejectUnauthorized = !isLoopbackTrustedHost(parsedHost)
    if (!net.isIP(parsedHost)) reqOpts.servername = parsedHost
  }
  var vReq = transport.request(parsed, reqOpts, function (vRes) {
    var chunks = []
    vRes.on('data', function (c) { if (chunks.length < 16) chunks.push(c) })
    vRes.on('end', function () {
      try {
        var data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        if (vRes.statusCode >= 200 && vRes.statusCode < 300 && data && data.ok) cb(null, data)
        else cb(null, { ok: false, reason: (data && data.reason) || 'bad-grant' })
      } catch (e) { cb(e, null) }
    })
  })
  vReq.setTimeout(6000, function () { try { vReq.destroy(new Error('timeout')) } catch (e) {} })
  vReq.on('error', function (e) { cb(e, null) })
  vReq.end(payload)
}

function hostedWaitingPage(lang, pendingId) {
  var C = copyOf(lang)
  return gatePage(lang, C.hostedWaitH1 + ' · Zen Remote', logoHtml() + '<h1>' + C.hostedWaitH1 + '</h1><p class="sub" id="msg">' + C.hostedWaitBody + '</p>' +
    '<script>' + copyScript(lang) + 'var pid=' + JSON.stringify(pendingId) + ';function poll(){fetch("/lan-gate/hosted/redeem/poll?pendingId="+encodeURIComponent(pid)).then(function(r){return r.json().then(function(j){return{s:r.status,j:j}})}).then(function(r){if(r.j&&r.j.status==="approved"){location.replace("/");return}if(r.j&&(r.j.status==="rejected"||r.j.status==="expired")){document.getElementById("msg").textContent=r.j.status==="rejected"?C.hostedRejectedBody:C.hostedBadBody;return}setTimeout(poll,1500)}).catch(function(){setTimeout(poll,2500)})}setTimeout(poll,800);</script>')
}

function respondHostedRedeemResult(req, res, isGet, code, htmlTitle, htmlBody, jsonObj, redirectTarget) {
  var wantsJson = !isGet || prefersJsonResponse(req)
  if (redirectTarget && isGet && !wantsJson) {
    drainThen(req, res, function () {
      res.writeHead(303, sanitizeOutHeaders(req, { Location: redirectTarget, 'Cache-Control': 'no-store' }))
      res.end()
    })
    return
  }
  if (wantsJson) { json(req, res, code, jsonObj); return }
  var lang = langOf(req)
  var C = copyOf(lang)
  sendHtml(req, res, code, gatePage(lang, C[htmlTitle] + ' · DSH', logoHtml() + '<h1>' + C[htmlTitle] + '</h1><p class="sub">' + C[htmlBody] + '</p>'))
}

function hostedRedeemHandler(req, res, client) {
  var isGet = req.method === 'GET'
  if (!isGet && req.method !== 'POST') { json(req, res, 405, { ok: false, reason: 'method-not-allowed' }); return }
  var q = {}
  try {
    var parsed = new URL(req.url || '/lan-gate/hosted/redeem', 'http://x')
    q.ticket = parsed.searchParams.get('ticket') || ''
    q.grant = parsed.searchParams.get('grant') || ''
    q.name = parsed.searchParams.get('name') || ''
  } catch (e) {}
  if (isGet && (q.ticket || q.grant) && isInAppWebViewUA(req.headers['user-agent']) && !prefersJsonResponse(req)) {
    // Leave hostedTickets / the grant callback untouched: the same one-time
    // credential must still work when the user reopens the link in Safari/Chrome.
    sendWebViewEscapePage(req, res, client)
    return
  }
  var finish = function (ticket, grant, name) {
    var lang = langOf(req)
    var now = Date.now()
    if (ticket) {
      var rec = hostedTickets.get(ticket)
      hostedTickets.delete(ticket)
      if (!rec || rec.expiresAt <= now) {
        respondHostedRedeemResult(req, res, isGet, 403, 'hostedBadH1', 'hostedBadBody', { ok: false, reason: 'bad-ticket' })
        return
      }
      var dev = issueDeviceRecord('web', name || rec.name, req.headers['user-agent'], lang)
      lastWebClaim = { id: dev.id, secure: client.https === true, at: now }
      setDeviceCookieHeader(res, dev, client.https === true)
      respondHostedRedeemResult(req, res, isGet, 200, 'pairH1', 'pairSub', { ok: true, id: dev.id, name: dev.name }, '/')
      return
    }
    if (grant) {
      var routeId = (client.hosted && client.hosted.routeId) || HOSTED_ROUTE_ID
      verifyHostedGrantCallback(grant, routeId, function (err, vRes) {
        if (err || !vRes || !vRes.ok) {
          respondHostedRedeemResult(req, res, isGet, 403, 'hostedBadH1', 'hostedBadBody', { ok: false, reason: (vRes && vRes.reason) || 'bad-grant' })
          return
        }
        if (HOSTED_AUTO_APPROVE_SAME_ACCOUNT && vRes.sameAccount === true && vRes.autoApprove !== false) {
          var dev2 = issueDeviceRecord('web', name, req.headers['user-agent'], lang)
          lastWebClaim = { id: dev2.id, secure: client.https === true, at: Date.now() }
          setDeviceCookieHeader(res, dev2, client.https === true)
          respondHostedRedeemResult(req, res, isGet, 200, 'pairH1', 'pairSub', { ok: true, id: dev2.id, name: dev2.name, autoApproved: true }, '/')
          return
        }
        if (hostedPendingApprovals.size >= 50) {
          var oldestKey = hostedPendingApprovals.keys().next().value
          if (oldestKey) hostedPendingApprovals.delete(oldestKey)
        }
        var pendingId = crypto.randomBytes(16).toString('hex')
        hostedPendingApprovals.set(pendingId, {
          id: pendingId,
          routeId: routeId,
          name: sanitizeDeviceName(name) || '',
          ua: String(req.headers['user-agent'] || '').slice(0, 160),
          ip: client.ip,
          createdAt: Date.now(),
          expiresAt: Date.now() + HOSTED_APPROVAL_TTL_MS,
          status: 'pending',
          deviceId: null,
          deviceToken: null
        })
        if (!isGet || prefersJsonResponse(req)) {
          json(req, res, 202, { ok: true, status: 'pending', pendingId: pendingId })
          return
        }
        sendHtml(req, res, 200, hostedWaitingPage(lang, pendingId))
      })
      return
    }
    respondHostedRedeemResult(req, res, isGet, 400, 'hostedBadH1', 'hostedBadBody', { ok: false, reason: 'missing-credential' })
  }
  if (isGet) { finish(q.ticket, q.grant, q.name); return }
  readJsonBody(req, 4096, function (body, bodyErr) {
    if (bodyErrorResponse(req, res, bodyErr)) return
    if (!body) { json(req, res, 400, { ok: false }); return }
    finish(String(body.ticket || q.ticket || ''), String(body.grant || q.grant || ''), String(body.name || q.name || ''))
  })
}

function hostedRedeemPollHandler(req, res, client) {
  if (req.method !== 'GET') { json(req, res, 405, { ok: false, reason: 'get-only' }); return }
  var pendingId = ''
  try { pendingId = new URL(req.url || '/', 'http://x').searchParams.get('pendingId') || '' } catch (e) {}
  var entry = pendingId ? hostedPendingApprovals.get(pendingId) : null
  if (!entry || entry.expiresAt <= Date.now()) {
    if (pendingId) hostedPendingApprovals.delete(pendingId)
    json(req, res, 404, { ok: false, status: 'expired' })
    return
  }
  if (entry.status === 'rejected') {
    hostedPendingApprovals.delete(pendingId)
    json(req, res, 403, { ok: false, status: 'rejected' })
    return
  }
  if (entry.status !== 'approved' || !entry.deviceToken) {
    json(req, res, 200, { ok: true, status: 'pending' })
    return
  }
  var dev = tokenIndex.get(entry.deviceToken)
  hostedPendingApprovals.delete(pendingId)
  if (!dev) { json(req, res, 404, { ok: false, status: 'expired' }); return }
  lastWebClaim = { id: dev.id, secure: client.https === true, at: Date.now() }
  setDeviceCookieHeader(res, dev, client.https === true)
  json(req, res, 200, { ok: true, status: 'approved', id: dev.id, name: dev.name })
}

// One claim flow, two channels: wantRole 'web' is the browser pairing page
// (cookie issued), 'desktop-client' is /lan-gate/pair/claim-desktop (token in
// the JSON body, never a cookie). A correct code offered to the wrong channel
// is not a guess: it neither counts toward lockout nor consumes the code —
// the code stays live for its own channel.
function pairClaim(req, res, client, wantRole) {
  if (req.method !== 'POST') { json(req, res, 405, { ok: false, reason: 'post-only' }); return }
  if (wantRole === 'web' && isInAppWebViewUA(req.headers['user-agent'])) {
    // Reject web pairing inside an in-app WebView before the one-time code can
    // be consumed; the code stays live for the system browser.
    json(req, res, 403, { ok: false, reason: 'webview-blocked' })
    return
  }
  var locked = pairLock(client.ip)
  if (locked) { json(req, res, 429, { ok: false, reason: 'locked', retryAfterMs: locked - Date.now() }); return }
  readJsonBody(req, 4096, function (body, bodyErr) {
    if (bodyErrorResponse(req, res, bodyErr)) return
    if (!body) { json(req, res, 400, { ok: false }); return }
    var code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
    var now = Date.now()
    var own = pairings[wantRole]
    var otherRole = wantRole === 'web' ? 'desktop-client' : 'web'
    var other = pairings[otherRole]
    var matchOwn = own && own.expiresAt > now && code !== '' && code === own.code
    var matchOther = !matchOwn && other && other.expiresAt > now && code !== '' && code === other.code
    if (!matchOwn && !matchOther) { pairFail(client.ip); json(req, res, 403, { ok: false, reason: 'bad-code' }); return }
    if (matchOther) {
      var C = copyOf(langOf(req))
      json(req, res, 403, { ok: false, reason: 'role-mismatch', expected: other.role, message: wantRole === 'web' ? C.errRoleDesktop : C.errRoleWeb })
      return
    }
    pairings[wantRole] = null // one-time per role slot
    if (pairing && pairing.code === code) {
      pairing = (other && other.expiresAt > now) ? other : null
    }
    var device = issueDeviceRecord(wantRole, body.name, req.headers['user-agent'], langOf(req))
    var id = device.id, token = device.token, name = device.name
    if (wantRole === 'web') {
      lastWebClaim = { id: id, secure: client.https === true, at: Date.now() }
      setDeviceCookieHeader(res, device, client.https === true)
      json(req, res, 200, { ok: true, id: id, name: name })
    } else {
      json(req, res, 200, { ok: true, id: id, name: name, token: token })
    }
  })
}

// ---- copy ------------------------------------------------------------------
// The gateway is a standalone child process: no bundler, no access to DSH's
// locale service, so its dictionaries live right here. `{n}` is substituted at
// use. The app's own dictionaries are src/client/locales.ts; the browser-side
// PWA files carry their own (they are served raw and cannot require this).
const COPY = {
  zh: {
    pairH1: '设备配对',
    pairSub: '请在电脑端 DSH「插件」页的 Zen Remote 中生成配对码，或通过网关控制台的一次性二维码直接登录',
    pairCode: '配对码',
    pairName: '设备名（可选），如：我的手机',
    pairGo: '配对',
    pairLoadHint: '首次加载需耐心等待，后续加载将会更快',
    errRate: '尝试次数过多，请 15 分钟后再试',
    errCode: '配对码不正确或已过期',
    // Right code, wrong channel: shown by the pairing page from the 403 body.
    errRoleDesktop: '该配对码仅适用于桌面应用端，请在服务端重新生成 Web 应用端配对码。',
    errRoleWeb: '该配对码仅适用于 Web 应用端，请在服务端重新生成桌面应用端配对码。',
    errNet: '网络错误，请重试',
    rateH1: '请求过于频繁',
    rateBody: '已超过每分钟 {n} 次的限制，请稍候。',
    deviceFallback: '设备 ',
    adminTitle: 'Zen Remote · 管理',
    adminH1: '网关管理',
    adminMoved: '管理功能已移到 DSH「插件」页里 dsh-zen-remote 的设置页。',
    turnEnd: 'Zen Remote 任务完成',
    tapH1: '需要再点一次',
    tapBody: '从外部应用打开的链接还没登录这个浏览器。点下面的站内链接一次即可进入。',
    tapOpen: '打开 Zen Remote',
    hostedWaitH1: '等待桌面端确认',
    hostedWaitBody: '请在电脑端 DSH 设置里批准本次登录，本页面会自动跳转。',
    hostedRejectedH1: '登录已拒绝',
    hostedRejectedBody: '桌面端拒绝了本次访问请求。',
    hostedBadH1: '链接无效或已过期',
    hostedBadBody: '请重新生成二维码或访问链接后再试。',
    webviewEscH1: '请改用系统浏览器打开',
    webviewEscBody: '当前页面在应用内浏览器中打开，登录或安装可能无法完成。请点右上角「···」→「在默认浏览器中打开」（Safari / Chrome），或复制下方链接到系统浏览器打开。',
    webviewEscCopy: '复制链接',
    webviewEscCopied: '已复制',
    webviewEscCopyHint: '如果无法自动复制，请长按上方链接手动复制：'
  },
  en: {
    pairH1: 'Device Pairing',
    pairSub: 'Generate a pairing code in Zen Remote on the DSH Plugins page, or use a one-time QR login link from the gateway console',
    pairCode: 'Pairing code',
    pairName: 'Device name (optional), e.g. My phone',
    pairGo: 'Pair',
    pairLoadHint: 'First load may take a moment. Subsequent visits will be much faster.',
    errRate: 'Too many attempts, please try again in 15 minutes',
    errCode: 'Incorrect or expired pairing code',
    errRoleDesktop: 'This pairing code is reserved for desktop clients. Please generate a new web pairing code on the server.',
    errRoleWeb: 'This pairing code is reserved for the web app. Please generate a new desktop-client pairing code on the server.',
    errNet: 'Network error, please retry',
    rateH1: 'Too Many Requests',
    rateBody: 'Exceeded the limit of {n} requests per minute. Please slow down.',
    deviceFallback: 'Device ',
    adminTitle: 'Zen Remote · Admin',
    adminH1: 'Gateway Admin',
    adminMoved: 'Gateway administration has moved to the dsh-zen-remote settings page in the DSH Plugins page.',
    turnEnd: 'Zen Remote task finished',
    tapH1: 'Tap once to continue',
    tapBody: 'A link opened from another app has not logged this browser in yet. Tap the in-page link below once to enter.',
    tapOpen: 'Open Zen Remote',
    hostedWaitH1: 'Waiting for desktop approval',
    hostedWaitBody: 'Approve this sign-in in DSH on your computer. This page will continue automatically.',
    hostedRejectedH1: 'Sign-in rejected',
    hostedRejectedBody: 'The desktop host rejected this access request.',
    hostedBadH1: 'Invalid or expired link',
    hostedBadBody: 'Please generate a new QR code or link and try again.',
    webviewEscH1: 'Open in your system browser',
    webviewEscBody: 'This link opened inside an in-app browser, where sign-in or installation may not complete. Tap ··· at the top right and choose “Open in Browser” (Safari / Chrome), or copy the link below into your system browser.',
    webviewEscCopy: 'Copy link',
    webviewEscCopied: 'Copied',
    webviewEscCopyHint: 'If copying fails, long-press the link above to copy it manually:'
  }
}
function copyOf(lang) { return COPY[lang] || COPY.zh }
// Embeds a dictionary in an inline <script>; "<" is escaped so no value can
// close the tag early.
function copyScript(lang) { return 'var C=' + JSON.stringify(copyOf(lang)).replace(/</g, '\\u003c') + ';' }

// In-app WebViews (WeChat, QQ, Feishu, DingTalk, Xiaohongshu, Douyin, Weibo)
// cannot install the PWA and can burn a one-time login link before the user
// reaches a real browser. Detect them on the server so the credential stays
// untouched until a system browser opens the same URL.
var IN_APP_WEBVIEW_UA_RE = /MicroMessenger|QQ\/|Qzone|Lark|Feishu|DingTalk|Xiaohongshu|XiaoHongShu|xhslink|discover\/|\bxhs\b|FBAN|FBAV|Instagram|Line\/|BytedanceWebview|aweme|Douyin|Weibo|\bwv\b/i
function isInAppWebViewUA(ua) { return IN_APP_WEBVIEW_UA_RE.test(String(ua || '')) }

// A browser document navigation (sec-fetch-mode: navigate, or an Accept that
// offers text/html before JSON) is not an API call, even when the mixed Accept
// also lists application/json. Explicit JSON preference or JSON-first Accept is
// treated as an API request.
function prefersJsonResponse(req) {
  var mode = String((req && req.headers && req.headers['sec-fetch-mode']) || '').trim().toLowerCase()
  if (mode === 'navigate') return false
  var accept = String((req && req.headers && req.headers.accept) || '').trim().toLowerCase()
  if (accept === '') return false
  var first = accept.split(',')[0].split(';')[0].trim()
  if (first === 'application/json' || /\+json$/.test(first)) return true
  if (accept.indexOf('text/html') >= 0) return false
  return accept.indexOf('application/json') >= 0
}

function validAuthority(raw) {
  var host = String(raw || '').split(',')[0].trim()
  if (host === '' || host !== host.trim()) return ''
  if (host.charAt(0) === '[') {
    var end = host.indexOf(']')
    if (end < 0) return ''
    var after = host.slice(end + 1)
    if (after !== '' && !/^:\d{1,5}$/.test(after)) return ''
    var v6 = host.slice(1, end)
    if (!/^[0-9a-fA-F:.]+$/.test(v6)) return ''
    return host
  }
  var m = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(host)
  if (!m) return ''
  if (m[1].length > 253 || m[1].indexOf('..') >= 0) return ''
  if (m[2] !== undefined) {
    var port = Number(m[2])
    if (port < 1 || port > 65535) return ''
  }
  return host
}

function absoluteRequestUrl(req, client) {
  var trusted = Boolean(client && client.trusted)
  var host = ''
  var proto = ''
  if (trusted) {
    host = validAuthority(req.headers['x-forwarded-host'])
    var xfp = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
    if (xfp === 'https' || xfp === 'http') proto = xfp
  }
  if (!host) host = validAuthority(req.headers[':authority'] || req.headers.host)
  var reqUrl = String(req.url || '/')
  if (!host) {
    if (client && client.hosted) {
      var base = hostedUrlBase()
      if (base) {
        try {
          var u = new URL(base)
          if (reqUrl.charAt(0) !== '/') reqUrl = '/' + reqUrl
          return u.origin + reqUrl
        } catch (e) {}
      }
    }
    return reqUrl
  }
  if (!proto) {
    if ((client && (client.https === true || client.hosted)) || (req.socket && req.socket.encrypted)) proto = 'https'
    else proto = 'http'
  }
  return proto + '://' + host + reqUrl
}

function webViewEscapePage(lang, url) {
  var C = copyOf(lang)
  var script = copyScript(lang) +
    'var u=document.getElementById("esc-url"),b=document.getElementById("esc-copy");' +
    'try{var loc=window.location&&window.location.href;if(loc)u.value=loc}catch(e){}' +
    'function done(ok){b.textContent=ok?C.webviewEscCopied:C.webviewEscCopy;try{u.focus();u.select();u.setSelectionRange(0,u.value.length)}catch(e){}setTimeout(function(){b.textContent=C.webviewEscCopy},2000)}' +
    'function fallback(){try{u.focus();u.select();u.setSelectionRange(0,u.value.length);var ok=document.execCommand&&document.execCommand("copy");done(Boolean(ok))}catch(e){done(false)}}' +
    'b.addEventListener("click",function(){var v=u.value;if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(v).then(function(){done(true)}).catch(fallback)}else{fallback()}});'
  return gatePage(lang, C.webviewEscH1 + ' · Zen Remote',
    logoHtml() + '<h1>' + C.webviewEscH1 + '</h1><p class="sub">' + C.webviewEscBody + '</p>' +
    '<input id="esc-url" class="url" readonly value="' + esc(url) + '">' +
    '<button class="btn" id="esc-copy">' + C.webviewEscCopy + '</button>' +
    '<p class="hint">' + C.webviewEscCopyHint + '</p>' +
    '<script>' + script + '</script>')
}

var WEBVIEW_ESCAPE_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
function sendWebViewEscapePage(req, res, client) {
  sendHtml(req, res, 200, webViewEscapePage(langOf(req), absoluteRequestUrl(req, client)), {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': WEBVIEW_ESCAPE_CSP,
    'Referrer-Policy': 'no-referrer'
  })
}

// ---- pages -----------------------------------------------------------------
// T71: the gate pages wear DSH 0.2.0's official look, following the system
// light / dark appearance. The logo is DSH's own, proxied from the upstream
// (/lan-gate/logo.svg + /lan-gate/logo-dark.svg — see serveLogo); when the
// variant the browser picked cannot load, the <img> onerror falls back to a
// plain text mark.
var LOGO_ROUTE_LIGHT = '/lan-gate/logo.svg'
var LOGO_ROUTE_DARK = '/lan-gate/logo-dark.svg'
var ZEN_LOGO_SVG_LIGHT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256" role="img" aria-labelledby="title"><title id="title">Zen Remote</title><path fill="#1B2028" d="M74 35 H182 L236 128 L218 159 H127 L181 66 H56 Z"/><path fill="#3D5CFF" d="M182 221 H74 L20 128 L38 97 H129 L75 190 H200 Z"/></svg>'
var ZEN_LOGO_SVG_DARK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256" role="img" aria-labelledby="title"><title id="title">Zen Remote</title><path fill="#F0F4FA" d="M74 35 H182 L236 128 L218 159 H127 L181 66 H56 Z"/><path fill="#5C7BFF" d="M182 221 H74 L20 128 L38 97 H129 L75 190 H200 Z"/></svg>'
function logoHtml() {
  return '<picture class="logo"><source media="(prefers-color-scheme: dark)" srcset="' + LOGO_ROUTE_DARK + '"><img src="' + LOGO_ROUTE_LIGHT + '" alt="Zen Remote" width="52" height="52" onerror="this.parentNode.classList.add(\'logo-text\');this.remove()"></picture>'
}
function gatePage(lang, title, body) {
  var themeColors = '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f7f8fa"><meta name="theme-color" media="(prefers-color-scheme: dark)" content="#151517">'
  var css = '*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}'
    + 'html,body{margin:0;padding:0}'
    + ':root{--bg:#f7f8fa;--card:#ffffff;--cb:#0000000a;--t1:#0f1115;--t2:#61666b;--t3:#81858c;--btn:#0f1115;--btn-t:#ffffff;--btn-h:#43454a;--btn-d:#ebeef2;--ib:#0000001a;--fc:#4176e6;--fg:rgba(65,118,230,.16);--err:#ec1313;--sh:0 12px 40px rgba(15,17,21,.08)}'
    + '@media (prefers-color-scheme:dark){:root{--bg:#151517;--card:#2c2c2e;--cb:#ffffff0f;--t1:#f9fafb;--t2:#cfd3d6;--t3:#adb2b8;--btn:#f9fafb;--btn-t:#0f1115;--btn-h:#ebeef2;--btn-d:#43454a;--ib:#ffffff1f;--fc:#7aaaff;--fg:rgba(122,170,255,.14);--err:#f25a5a;--sh:none}}'
    + 'body{min-height:100dvh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,"system-ui","Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Helvetica Neue",Helvetica,Arial,sans-serif;background:var(--bg);color:var(--t1);padding:max(20px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(20px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));-webkit-text-size-adjust:100%;text-size-adjust:100%}'
    + '.card{width:100%;max-width:400px;margin:0 auto;padding:40px 28px 32px;border:1px solid var(--cb);border-radius:24px;background:var(--card);text-align:center;box-shadow:var(--sh)}'
    + '.logo{width:52px;height:52px;margin:0 auto 18px;display:flex;align-items:center;justify-content:center}'
    + '.logo img{width:52px;height:52px;display:block}'
    + '.logo-text::after{content:"Zen Remote";font-size:18px;font-weight:700;color:var(--t1);letter-spacing:.4px}'
    + 'h1{font-size:21px;font-weight:700;margin:0 0 8px}'
    + '.sub{font-size:14px;line-height:1.6;color:var(--t2);margin:0 0 20px}'
    + 'p{font-size:14px;line-height:1.8;color:var(--t2);margin:10px 0}'
    + 'input{width:100%;padding:13px 14px;margin:6px 0;font-size:16px;border:1px solid var(--ib);border-radius:12px;background:var(--card);color:var(--t1);text-align:center}'
    + 'input:focus{outline:none;border-color:var(--fc);box-shadow:0 0 0 3px var(--fg)}'
    + 'input#code{font-family:ui-monospace,Consolas,monospace;font-size:22px;letter-spacing:6px;text-transform:uppercase}'
    + 'input.url{font-family:ui-monospace,Consolas,monospace;font-size:12px;text-align:left;letter-spacing:0;text-transform:none;padding:10px 12px;word-break:break-all}'
    + '.btn{display:block;width:100%;margin-top:16px;padding:13px 30px;font-size:15px;font-weight:600;border:none;border-radius:12px;background:var(--btn);color:var(--btn-t);cursor:pointer;text-align:center;text-decoration:none;touch-action:manipulation;user-select:none}'
    + '.btn:hover{background:var(--btn-h)}'
    + '.btn:disabled{background:var(--btn-d);color:var(--t3);cursor:default}'
    + '.hint{font-size:12px;line-height:1.55;color:var(--t3);margin:8px 0 0}'
    + '.bad{color:var(--err);min-height:1.5em}'
  return '<!doctype html><html lang="' + (lang === 'zh' ? 'zh-CN' : 'en') + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/pwa/icons/icon.svg" type="image/svg+xml">' + themeColors + '<title>' + title + '</title><style>' + css + '</style></head><body><div class="card">' + body + '</div></body></html>'
}
function pairingPage(lang) {
  var C = copyOf(lang)
  return gatePage(lang, C.pairH1 + ' · Zen Remote', logoHtml() + '<h1>' + C.pairH1 + '</h1><p class="sub">' + C.pairSub + '</p>' +
    '<input id="code" maxlength="8" autocomplete="one-time-code" inputmode="text" autocapitalize="characters" spellcheck="false" placeholder="' + C.pairCode + '">' +
    '<input id="name" maxlength="40" placeholder="' + C.pairName + '">' +
    '<button class="btn" id="go">' + C.pairGo + '</button><p class="bad" id="err"></p><p class="hint" data-pwa-load-hint="1">' + C.pairLoadHint + '</p>' +
    '<script>' + copyScript(lang) + 'var ci=document.getElementById("code");ci.addEventListener("input",function(){var v=this.value.toUpperCase().replace(/[^ABCDEFGHJKMNPQRSTUVWXYZ23456789]/g,"").slice(0,8);if(this.value!==v)this.value=v;});document.getElementById("go").addEventListener("click",function(){var b=this;b.disabled=true;fetch("/lan-gate/pair/claim",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:document.getElementById("code").value,name:document.getElementById("name").value})}).then(function(r){return r.json().then(function(j){return{s:r.status,j:j}})}).then(function(r){if(r.j&&r.j.ok){location.replace("/");return}b.disabled=false;var e=document.getElementById("err");e.textContent=r.s===429?C.errRate:((r.j&&r.j.reason==="role-mismatch"&&r.j.message)?r.j.message:C.errCode)}).catch(function(){b.disabled=false;document.getElementById("err").textContent=C.errNet})});</script>')
}
function rateLimitPage(lang) {
  var C = copyOf(lang)
  return gatePage(lang, C.rateH1 + ' · Zen Remote', logoHtml() + '<h1>' + C.rateH1 + '</h1><p class="bad">' + C.rateBody.replace('{n}', RATE_LIMIT_PER_MIN) + '</p>')
}

// Strict-cookie guard: a cross-app top-level navigation never carries the
// SameSite=Strict cookie, so after one exchange round-trip the retry marker
// still 401s. Looping again would be an infinite redirect — instead serve a
// same-site page whose link, once tapped, IS same-site navigation and sends
// the cookie. href = the ORIGINAL path with the retry marker stripped.
function tapThroughPage(lang, target) {
  var C = copyOf(lang)
  return gatePage(lang, C.tapH1 + ' · Zen Remote', logoHtml() + '<h1>' + C.tapH1 + '</h1><p class="sub">' + C.tapBody + '</p><a class="btn" data-dsh-tap-through="1" href="' + esc(safeRedirectTarget(target)) + '">' + C.tapOpen + '</a>')
}

// The admin UI itself lives in DSH's Plugins page (the dsh-zen-remote
// settings row) — this local-only URL is just a signpost for anyone who
// bookmarked the old page.
function adminPage(lang) {
  var C = copyOf(lang)
  return gatePage(lang, C.adminTitle, logoHtml() + '<h1>' + C.adminH1 + '</h1><p class="sub">' + C.adminMoved + '</p>')
}

// Serve Zen Remote's own Hex Tunnel SVG directly on the two exact logo routes
// so unpaired pairing/waiting pages carry Zen Remote branding without leaking or
// proxying upstream third-party icons.
var LOGO_ROUTES = {}
LOGO_ROUTES[LOGO_ROUTE_LIGHT] = ZEN_LOGO_SVG_LIGHT
LOGO_ROUTES[LOGO_ROUTE_DARK] = ZEN_LOGO_SVG_DARK
function serveLogo(req, res, pathname) {
  var svg = Object.prototype.hasOwnProperty.call(LOGO_ROUTES, pathname) ? LOGO_ROUTES[pathname] : undefined
  if (svg === undefined) return false
  if (req.method !== 'GET' && req.method !== 'HEAD') { json(req, res, 405, { ok: false }); return true }
  var body = Buffer.from(svg, 'utf8')
  var headers = {
    'Content-Type': 'image/svg+xml',
    'Content-Length': String(body.length),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'public, max-age=300',
    'Content-Security-Policy': "default-src 'none'"
  }
  res.writeHead(200, sanitizeOutHeaders(req, headers))
  if (req.method === 'HEAD') res.end()
  else res.end(body)
  return true
}

// ---- admin api -------------------------------------------------------------
// Live tunnels are tracked per device so credential actions land instantly:
// revoke / revoke-all / set-role destroy every socket the device still holds
// open (the upgrade handler registers them; 'close' unregisters).
function registerDeviceSocket(id, socket) {
  var set = openSockets.get(id)
  if (!set) { set = new Set(); openSockets.set(id, set) }
  set.add(socket)
}
function killDeviceSockets(id) {
  var set = openSockets.get(id)
  if (!set) return
  openSockets.delete(id)
  set.forEach(function (s) { try { s.destroy() } catch (e) {} })
}
// CP4: ordinary device forwards belong in that kill set too — an NDJSON relay
// stream is an HTTP request, and before this a revoke left it pushing forever.
// A keep-alive socket serves one request after another (and pipelined ones can
// overlap), so the registration is reference-counted — and CP5 counts PER
// DEVICE: a pipelined socket carrying A's finished response next to B's live
// stream leaves A's kill set the moment A's response ends (it must not stay
// pinned there, nor die when A is revoked while B is mid-stream); B's own
// count is what keeps it registered under B.
var socketForwardRefs = new WeakMap() // socket -> Map<device id, live forwards riding it>
function registerDeviceForward(id, socket) {
  registerDeviceSocket(id, socket)
  var perDevice = socketForwardRefs.get(socket)
  if (!perDevice) { perDevice = new Map(); socketForwardRefs.set(socket, perDevice) }
  perDevice.set(id, (perDevice.get(id) || 0) + 1)
}
function unregisterDeviceForward(id, socket) {
  var perDevice = socketForwardRefs.get(socket)
  if (!perDevice) return
  var n = (perDevice.get(id) || 0) - 1
  if (n > 0) { perDevice.set(id, n); return }
  if (n < 0) return // not registered under this device — nothing to retract
  perDevice.delete(id)
  if (perDevice.size === 0) socketForwardRefs.delete(socket)
  var set = openSockets.get(id)
  if (set) { set.delete(socket); if (set.size === 0) openSockets.delete(id) }
}
var MAX_PWA_DIAG_ENTRIES = 60
var pwaDiagLog = []
function cleanDiagText(raw, maxLen) {
  return String(raw === undefined || raw === null ? '' : raw).replace(/[^\x20-\x7e]/g, '').slice(0, maxLen)
}
function pushPwaDiag(source, ev, detail, extra) {
  var item = {
    t: Date.now(),
    src: source === 'client' ? 'client' : 'server',
    ev: cleanDiagText(ev, 40) || 'unknown',
    detail: cleanDiagText(detail, 80)
  }
  if (extra && typeof extra === 'object') {
    if (typeof extra.mode === 'string' && extra.mode !== '') item.mode = cleanDiagText(extra.mode, 16)
    if (typeof extra.rootCount === 'number' && Number.isFinite(extra.rootCount)) item.rootCount = Math.trunc(extra.rootCount)
    if (typeof extra.hasHome === 'boolean') item.hasHome = extra.hasHome
    if (typeof extra.textLen === 'number' && Number.isFinite(extra.textLen)) item.textLen = Math.trunc(extra.textLen)
  }
  pwaDiagLog.push(item)
  if (pwaDiagLog.length > MAX_PWA_DIAG_ENTRIES) {
    pwaDiagLog.splice(0, pwaDiagLog.length - MAX_PWA_DIAG_ENTRIES)
  }
}

// A cached document can fail before its own diagnostic hooks run. Record only
// the launch stage and final status, never the request URL, revision or cookie.
function tracePwaLaunch(req, res, pathname) {
  if (req.method !== 'GET') return
  var stage
  if (pathname === '/lan-gate/pwa-handoff') stage = 'handoff'
  else if (pathname === '/pwa/sw.js') stage = 'worker'
  else if (pathname === '/') stage = req.headers['x-dsh-sw-revalidate'] === '1' ? 'revalidate' : 'document'
  else if (pathname === '/plugins/' && req.url.indexOf('/plugins/??') === 0) {
    stage = req.url.indexOf('/plugins/??@deepseek-ai/dsh-client-modules/client.js&') === 0 ? 'bootstrap' : 'batch'
  } else return
  res.once('close', function () {
    pushPwaDiag('server', 'launch-' + stage, res.writableFinished ? String(res.statusCode) : 'interrupted')
  })
}

function statusHandler(req, res) {
  var devices = []
  for (var id in state.devices) {
    var d = state.devices[id]
    devices.push({ id: d.id, name: d.name, role: d.role || 'web', kind: d.kind || 'auto', createdAt: d.createdAt, lastSeen: d.lastSeen, ua: d.ua, hasPush: !!state.pushSubscriptions[d.id], pushEnabled: d.pushEnabled !== false })
  }
  devices.sort(function (a, b) { return (b.lastSeen || 0) - (a.lastSeen || 0) })
  var pendingHosted = []
  hostedPendingApprovals.forEach(function (entry) {
    if (entry.status === 'pending' && entry.expiresAt > Date.now()) {
      pendingHosted.push({ id: entry.id, name: entry.name, ua: entry.ua, ip: entry.ip, createdAt: entry.createdAt, expiresAt: entry.expiresAt })
    }
  })
  json(req, res, 200, {
    state: 'running', host: LISTEN_HOST, port: PROXY_PORT, target: TARGET_AUTHORITY, pwa: true,
    // 0.1.2 浏览器鉴权模式：token 存在 = 自动交换；缺失 = 0.1.1 直连。只报有无。
    upstreamAuth: UPSTREAM_TOKEN === null ? 'none' : 'token',
    pairing: (pairing && pairing.expiresAt > Date.now()) ? pairing : null,
    devices: devices, pushSubscriptions: Object.keys(state.pushSubscriptions).length,
    vapidSubject: VAPID_SUBJECT,
    vapidSubjectStatus: vapidSubjectStatus(),
    hosted: {
      enabled: HOSTED_ENABLED,
      mode: HOSTED_MODE,
      port: HOSTED_BOUND_PORT,
      maxConns: HOSTED_MAX_CONNS,
      activeConns: hostedActiveConns.size,
      certLoaded: hostedSecureCtx !== null,
      ready: isHostedReady(),
      networkId: HOSTED_NETWORK_ID || null,
      routeId: HOSTED_ROUTE_ID || null,
      fqdn: HOSTED_FQDN || null,
      publicUrl: hostedUrlBase(),
      autoApproveSameAccount: HOSTED_AUTO_APPROVE_SAME_ACCOUNT,
      pendingApprovals: pendingHosted
    },
    lastForwardedSource: lastForwardedSource,
    lastWebClaim: lastWebClaim,
    pwaDiag: pwaDiagLog.slice(-MAX_PWA_DIAG_ENTRIES)
  })
}
var INSTALL_HANDOFF_TTL_MS = 7 * 24 * 60 * 60 * 1000
var INSTALL_HANDOFF_REUSE_MIN_MS = 24 * 60 * 60 * 1000
var MAX_INSTALL_HANDOFFS = 128

function handoffMap() {
  if (!state.installHandoffs || typeof state.installHandoffs !== 'object' || Array.isArray(state.installHandoffs)) {
    state.installHandoffs = {}
  }
  return state.installHandoffs
}

function pruneInstallHandoffs(now, persist) {
  var t = now || Date.now()
  var map = handoffMap()
  var changed = false
  for (var tok in map) {
    var rec = map[tok]
    var owner = rec && typeof rec === 'object' && typeof rec.deviceId === 'string' ? state.devices[rec.deviceId] : null
    if (!rec || typeof rec.expiresAt !== 'number' || rec.expiresAt <= t || !owner || owner.role === 'desktop-client') {
      delete map[tok]
      changed = true
    }
  }
  if (changed && persist) saveState()
  return changed
}

function revokeInstallHandoffsForDevice(deviceId, persist) {
  if (!deviceId) return false
  var map = handoffMap()
  var changed = false
  for (var tok in map) {
    var rec = map[tok]
    if (rec && rec.deviceId === deviceId) {
      delete map[tok]
      changed = true
    }
  }
  if (changed && persist) saveState()
  return changed
}

function issueInstallHandoff(device) {
  var now = Date.now()
  var pruned = pruneInstallHandoffs(now, false)
  var map = handoffMap()
  for (var tok in map) {
    var rec = map[tok]
    if (rec && rec.deviceId === device.id && (rec.expiresAt - now) > INSTALL_HANDOFF_REUSE_MIN_MS) {
      if (pruned) saveState()
      return tok
    }
  }
  var keys = Object.keys(map)
  if (keys.length >= MAX_INSTALL_HANDOFFS) {
    keys.sort(function (a, b) {
      return ((map[a] && map[a].expiresAt) || 0) - ((map[b] && map[b].expiresAt) || 0)
    })
    while (keys.length >= MAX_INSTALL_HANDOFFS) {
      var evict = keys.shift()
      if (evict) delete map[evict]
    }
  }
  var token = crypto.randomBytes(24).toString('base64url')
  map[token] = { deviceId: device.id, expiresAt: now + INSTALL_HANDOFF_TTL_MS }
  saveState()
  return token
}

function resolveInstallHandoff(token) {
  if (!token) return null
  var map = handoffMap()
  var rec = map[token]
  if (!rec) return null
  var dev = typeof rec.deviceId === 'string' ? state.devices[rec.deviceId] : null
  if (typeof rec.expiresAt !== 'number' || rec.expiresAt <= Date.now() || !dev || dev.role === 'desktop-client') {
    delete map[token]
    saveState()
    return null
  }
  return dev
}

function notifyHostedDirectRevoke(deviceId) {
  if (!HOSTED_SECRET || !Number.isInteger(TARGET_PORT) || TARGET_PORT < 1) return
  try {
    var payload = JSON.stringify(deviceId ? { deviceId: deviceId } : {})
    var headers = {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(payload)),
      'x-zen-remote-hosted-secret': HOSTED_SECRET,
      'x-zen-remote-via': 'gateway',
      'x-zen-remote-role': 'web'
    }
    var uReq = upstreamRequest({
      host: TARGET_HOST,
      port: TARGET_PORT,
      method: 'POST',
      path: '/_dsh/zen-remote/hosted/direct-revoke',
      headers: headers
    }, function (uRes) {
      uRes.resume()
    })
    uReq.setTimeout(2000, function () { try { uReq.destroy() } catch (e) {} })
    uReq.on('error', function () {})
    uReq.end(payload)
  } catch (e) {}
}

function revokeDevice(id) {
  var d = state.devices[id]
  if (!d) return
  tokenIndex.delete(d.token)
  delete state.devices[id]
  delete state.pushSubscriptions[id]
  revokeInstallHandoffsForDevice(id, false)
  killDeviceSockets(id) // revocation must reach already-open tunnels too
  notifyHostedDirectRevoke(id)
  saveState()
}
function actionHandler(req, res) {
  if (req.method !== 'POST') { json(req, res, 405, { ok: false, reason: 'post-only' }); return }
  readJsonBody(req, 16384, function (body, bodyErr) {
    if (bodyErrorResponse(req, res, bodyErr)) return
    if (!body) { json(req, res, 400, { ok: false }); return }
    var action = String(body.action || ''), id = String(body.id || '')
    if (action === 'new-code') { newPairingCode(body.role) }
    else if (action === 'set-kind') { var d = state.devices[id]; var kind = String(body.kind || ''); if (d && (kind === 'phone' || kind === 'desktop' || kind === 'auto')) { d.kind = kind; saveState() } }
    else if (action === 'set-role') {
      var role = body.role
      if (role !== 'web' && role !== 'desktop-client') { json(req, res, 400, { ok: false, reason: 'bad-role' }); return }
      var sr = state.devices[id]
      if (!sr) { json(req, res, 404, { ok: false, reason: 'no-device' }); return }
      var changed = sr.role !== role
      sr.role = role
      // Push is a web-device surface: a device demoted to a desktop client
      // loses its push subscription (a relay client can never re-register).
      if (role === 'desktop-client') {
        delete state.pushSubscriptions[id]
        revokeInstallHandoffsForDevice(id, false)
      }
      saveState()
      if (changed) killDeviceSockets(id)
    }
    else if (action === 'set-push') {
      if (typeof body.enabled !== 'boolean') { json(req, res, 400, { ok: false, reason: 'bad-enabled' }); return }
      var sp = state.devices[id]
      if (!sp) { json(req, res, 404, { ok: false, reason: 'no-device' }); return }
      sp.pushEnabled = body.enabled
      saveState()
    }
    else if (action === 'rename') { var d2 = state.devices[id]; var name = sanitizeDeviceName(body.name); if (d2 && name) { d2.name = name; saveState() } }
    else if (action === 'revoke') { revokeDevice(id) }
    else if (action === 'revoke-all') { for (var k in state.devices) revokeDevice(k) }
    else if (action === 'approve-hosted') {
      var pid = String(body.pendingId || id || '')
      var pend = hostedPendingApprovals.get(pid)
      if (!pend || pend.expiresAt <= Date.now() || pend.status !== 'pending') { json(req, res, 404, { ok: false, reason: 'no-pending-approval' }); return }
      var approvedDev = issueDeviceRecord('web', body.name || pend.name, pend.ua, langOf(req))
      pend.status = 'approved'
      pend.deviceId = approvedDev.id
      pend.deviceToken = approvedDev.token
      json(req, res, 200, { ok: true, deviceId: approvedDev.id })
      return
    }
    else if (action === 'reject-hosted') {
      var rpid = String(body.pendingId || id || '')
      var rpend = hostedPendingApprovals.get(rpid)
      if (!rpend || rpend.status !== 'pending') { json(req, res, 404, { ok: false, reason: 'no-pending-approval' }); return }
      rpend.status = 'rejected'
    }
    else if (action === 'set-hosted-auto-approve') {
      if (typeof body.enabled !== 'boolean') { json(req, res, 400, { ok: false, reason: 'bad-enabled' }); return }
      HOSTED_AUTO_APPROVE_SAME_ACCOUNT = body.enabled
    }
    else { json(req, res, 400, { ok: false }); return }
    json(req, res, 200, { ok: true })
  })
}

// Compress textual gateway responses (>=1 KiB) when the client accepts gzip.
const GZIPPABLE_PWA_EXTS = { '.js': 1, '.mjs': 1, '.css': 1, '.html': 1, '.svg': 1, '.json': 1 }
function acceptsGzip(req) {
  var ae = String((req && req.headers && req.headers['accept-encoding']) || '')
  return /\bgzip\b/i.test(ae)
}
function appendVaryAcceptEncoding(headers) {
  var varyKey = headers.Vary !== undefined ? 'Vary' : 'vary'
  var vary = headers[varyKey] ? String(headers[varyKey]) : ''
  if (!/\baccept-encoding\b/i.test(vary)) {
    headers[varyKey] = vary ? vary + ', Accept-Encoding' : 'Accept-Encoding'
  }
}
function maybeGzip(req, buf, headers, cb) {
  var compressible = buf.length >= 1024
  if (compressible) appendVaryAcceptEncoding(headers)
  if (compressible && acceptsGzip(req)) {
    zlib.gzip(buf, { level: 4 }, function (err, gz) {
      if (err || !gz) {
        headers['content-length'] = String(buf.length)
        cb(buf)
        return
      }
      headers['content-encoding'] = 'gzip'
      headers['content-length'] = String(gz.length)
      cb(gz)
    })
    return
  }
  headers['content-length'] = String(buf.length)
  cb(buf)
}

// ---- PWA asset serving ------------------------------------------------------
const PWA_FILE_TYPES = {
  '.json': 'application/json; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf'
}
const pwaAssetCache = new Map()
let pwaManifestBase = null
function loadPwaAssetCache() {
  pwaAssetCache.clear()
  pwaManifestBase = null
  let offlineText = ''
  try { offlineText = fs.readFileSync(path.join(PWA_DIR, 'offline.html'), 'utf8') } catch (e) {}
  const activeRealDirs = new Set()
  try { activeRealDirs.add(fs.realpathSync(PWA_DIR)) } catch (e) {}
  function walk(dir, prefix) {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { return }
    for (let i = 0; i < entries.length; i++) {
      const ent = entries[i]
      const abs = path.join(dir, ent.name)
      const rel = prefix ? prefix + '/' + ent.name : ent.name
      let isDir = ent.isDirectory()
      let isFile = ent.isFile()
      if (ent.isSymbolicLink()) {
        let target
        try { target = fs.statSync(abs) } catch (e) { continue }
        isDir = target.isDirectory()
        isFile = target.isFile()
      }
      if (isDir) {
        let real
        try { real = fs.realpathSync(abs) } catch (e) { continue }
        if (activeRealDirs.has(real)) continue
        activeRealDirs.add(real)
        try { walk(abs, rel) } finally { activeRealDirs.delete(real) }
        continue
      }
      if (!isFile) continue
      let body
      try { body = fs.readFileSync(abs) } catch (e) { continue }
      if (rel === 'sw.js') {
        // Keep the first offline navigation usable even if precaching failed.
        body = Buffer.from(body.toString('utf8').replace("const OFFLINE_TEMPLATE = ''", () =>
          'const OFFLINE_TEMPLATE = ' + JSON.stringify(offlineText)))
      }
      if (rel === 'manifest.json') {
        try {
          const parsed = JSON.parse(body.toString('utf8'))
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) pwaManifestBase = parsed
        } catch (e) {}
      }
      const ext = path.extname(ent.name).toLowerCase()
      const gzippable = Boolean(GZIPPABLE_PWA_EXTS[ext])
      const gzip = (gzippable && body.length >= 1024) ? zlib.gzipSync(body, { level: 4 }) : null
      pwaAssetCache.set(rel, {
        body: body,
        gzip: gzip,
        etag: weakEtagForSignature(body),
        contentType: PWA_FILE_TYPES[ext] || 'application/octet-stream',
        serviceWorkerAllowed: rel === 'sw.js'
      })
    }
  }
  walk(PWA_DIR, '')
}
loadPwaAssetCache()

function servePwaAsset(req, res) {
  const p = String(req.url || '').split('?')[0]
  if (p.indexOf('/pwa/') !== 0) return false
  const rel = p.slice('/pwa/'.length)
  if (!rel || rel.indexOf('..') !== -1 || rel.indexOf('\0') !== -1 || rel.indexOf('\\') !== -1) return false
  const normalized = path.posix.normalize(rel).replace(/^\/+/, '')
  if (!normalized || normalized.indexOf('..') === 0) return false
  const entry = pwaAssetCache.get(normalized)
  if (!entry) return false
  if ((req.method === 'GET' || req.method === 'HEAD') && ifNoneMatchMatches(req.headers['if-none-match'], entry.etag)) {
    const notModifiedHeaders = { 'Cache-Control': 'no-cache', 'ETag': entry.etag }
    // sw.js is served from /pwa/ but must control the whole app (scope "/",
    // matching start_url). This header is what lets a worker ask for a scope
    // wider than its own script directory — paired with { scope: '/' } on the
    // register() call in inject.js.
    if (entry.serviceWorkerAllowed) notModifiedHeaders['Service-Worker-Allowed'] = '/'
    if (entry.gzip) notModifiedHeaders['Vary'] = 'Accept-Encoding'
    res.writeHead(304, sanitizeOutHeaders(req, notModifiedHeaders))
    res.end()
    return true
  }
  const headers = { 'Content-Type': entry.contentType, 'Cache-Control': 'no-cache', 'ETag': entry.etag }
  if (entry.serviceWorkerAllowed) headers['Service-Worker-Allowed'] = '/'
  if (entry.gzip) appendVaryAcceptEncoding(headers)
  let out = entry.body
  if (entry.gzip && acceptsGzip(req)) {
    out = entry.gzip
    headers['content-encoding'] = 'gzip'
  }
  headers['content-length'] = String(out.length)
  res.writeHead(200, sanitizeOutHeaders(req, headers))
  res.end(req.method === 'HEAD' ? undefined : out)
  return true
}

function serveManifest(req, res) {
  var handoff = ''
  try {
    handoff = new URL(req.url || '/pwa/manifest.json', 'http://x').searchParams.get('handoff') || ''
  } catch (e) {}
  if (!handoff || !resolveInstallHandoff(handoff)) {
    return servePwaAsset(req, res)
  }
  if (!pwaManifestBase) {
    return pwaAssetCache.has('manifest.json') ? servePwaAsset(req, res) : false
  }
  var manifest = Object.assign({}, pwaManifestBase, {
    start_url: '/lan-gate/pwa-handoff?t=' + encodeURIComponent(handoff)
  })
  var payload = Buffer.from(JSON.stringify(manifest), 'utf8')
  res.writeHead(200, sanitizeOutHeaders(req, {
    'Content-Type': 'application/manifest+json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(payload.length)
  }))
  res.end(req.method === 'HEAD' ? undefined : payload)
  return true
}

function pwaHandoffHandler(req, res, client, local, device) {
  if (req.method !== 'GET') {
    json(req, res, 405, { ok: false, reason: 'method-not-allowed' })
    return
  }
  var tok = ''
  try {
    tok = new URL(req.url || '/lan-gate/pwa-handoff', 'http://x').searchParams.get('t') || ''
  } catch (e) {}
  if (tok && isInAppWebViewUA(req.headers['user-agent'])) {
    // Do not consume the install handoff token inside an in-app WebView.
    sendWebViewEscapePage(req, res, client)
    return
  }
  if (device && device.role === 'desktop-client') {
    json(req, res, 403, { ok: false, reason: 'desktop-client-forbidden' })
    return
  }
  if (!local && !device) {
    var srcDev = tok ? resolveInstallHandoff(tok) : null
    if (srcDev) {
      delete handoffMap()[tok]
      touchDevice(srcDev)
      saveState()
      setDeviceCookieHeader(res, srcDev, client.https === true)
    }
  }
  drainThen(req, res, function () {
    res.writeHead(303, sanitizeOutHeaders(req, { Location: '/', 'Cache-Control': 'no-store' }))
    res.end()
  })
}

// ---- HTML injection ---------------------------------------------------------
const UUID_POLYFILL = 'if(!window.crypto||!window.crypto.randomUUID){window.crypto.randomUUID=function(){' +
  'var b=new Uint8Array(16);window.crypto.getRandomValues(b);b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;' +
  'var h="";for(var i=0;i<16;i++){if(i===4||i===6||i===8||i===10)h+="-";var v=b[i].toString(16);h+=(v.length===1?"0":"")+v}' +
  'return h}}'

function injectDeviceAttr(html, kind) { if (!kind) return html; var m = html.match(/<html[^>]*/i); if (!m) return html; return html.slice(0, m.index) + m[0] + ' data-lan-device="' + kind + '"' + html.slice(m.index + m[0].length) }
function readPwaText(name) {
  var cached = pwaAssetCache.get(name)
  if (cached) return cached.body.toString('utf8')
  try { return fs.readFileSync(path.join(PWA_DIR, name), 'utf8') } catch (e) { return '' }
}
const INJECT_JS = readPwaText('inject.js')

// NOTE (2026-08-17): this used to be where an inline `DEVICE_CSS` <style>
// block lived, injected into every response ahead of pwa/app.css. It is GONE
// ON PURPOSE -- removed entirely, not trimmed, after auditing every rule it
// held against the app.css cleanup in commit 3ec8f38 and the gate fix in
// 19881fe:
//   - Every selector in it was rooted at the literal `[data-lan-device="phone"]`
//     value, which the gateway only ever stamps for an explicit admin
//     override. A real paired phone defaults to kind "auto" and never
//     carries that attribute at all (see injectDeviceAttr below), so on
//     every actual device in the field none of these rules ever fired --
//     they only activated when someone visited the admin page and manually
//     pinned a device to "phone" for testing. That literal-phone/no-op gap
//     is exactly what caused the "phone-mode buttons look stretched" report:
//     the `min-height:44px` touch-target rule only ever fired under manual
//     testing, never in normal use, so it went unnoticed for a long time.
//   - Font-size compression, composer pill compaction (incl. the hashed
//     `.Sh0Q9G_triggerLabel` selector), and the model-menu popover fixed
//     positioning are the same "mobile UI layout" that commit 3ec8f38 handed
//     off to @dsh-external/dsh-mobile-nav -- and the popover rule actively
//     conflicted with that plugin's own bottom sheet (fixed positioning vs.
//     the sheet's own layout).
//   - The `input`/`textarea` font-size:16px override duplicated a rule
//     app.css already carries under the broader `:not([data-lan-device=
//     "desktop"])` gate, so it added nothing once fixed to fire on real
//     phones.
//   - The trailing `@media (max-width:820px)` fallback block duplicated the
//     one commit 3ec8f38 already removed from app.css, for the same reason:
//     dsh-mobile-nav's own media queries aren't gated on data-lan-device, so
//     they cover that fallback on their own.
// Net effect: nothing here was both correct and not already covered
// elsewhere, so there is no replacement constant -- app.css (linked below)
// is now the single place mobile shell CSS lives in this repo.

// Normalize the viewport meta on non-desktop responses to standard auto fit
// (omitting viewport-fit=cover). On iOS 26/27 standalone PWAs, auto fit keeps
// _edgesWithinSafeArea active so WebKit's color-extension view fills the top
// safe area and hides _wk_topEdgeEffect instead of blurring the header bar.
// Desktop devices keep their original tag untouched.
const VIEWPORT_META = '<meta name="viewport" content="width=device-width, initial-scale=1">'
function coverViewport(html) {
  const re = /<meta\b[^>]*\bname\s*=\s*["']?viewport["']?[^>]*>/i
  if (re.test(html)) return html.replace(re, VIEWPORT_META)
  const headOpen = html.search(/<head[^>]*>/i)
  if (headOpen < 0) return html
  const at = html.indexOf('>', headOpen) + 1
  return html.slice(0, at) + VIEWPORT_META + html.slice(at)
}

// DSH itself already ships its own <link rel="manifest" href="/manifest.webmanifest">
// (generic name/icon, display:fullscreen). Left in place, it sits BEFORE our
// injected tag in <head> — and a document only ever honors the first
// rel="manifest" link it finds, so our mobile-tailored manifest.json (proper
// 192/512/maskable icons, "DeepSeek Harness Mobile" branding, the
// background_color the iOS dead-strip fix depends on) was silently shadowed
// and never took effect. Strip any pre-existing manifest link so ours is the
// only one and actually governs the install.
function findHtmlTagEnd(text, from) {
  var quote = ''
  for (var i = from; i < text.length; i++) {
    var ch = text.charAt(i)
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}
function skipHtmlComment(text, from) {
  var p = from + 4
  // HTML5 abruptly closed empty comments: `<!-->` and `<!--->`.
  if (text.charAt(p) === '>') return p + 1
  if (text.charAt(p) === '-' && text.charAt(p + 1) === '>') return p + 2
  var close = text.indexOf('-->', p)
  var bang = text.indexOf('--!>', p)
  if (close < 0 && bang < 0) return text.length
  if (bang >= 0 && (close < 0 || bang < close)) return bang + 4
  return close + 3
}
var RAW_TEXT_TAG = { script: true, style: true, title: true, textarea: true }
var FOREIGN_ROOT_TAG = { svg: true, math: true }
function isHtmlSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f'
}
function isSelfClosingTag(attrs) {
  var s = String(attrs || '')
  var i = 0
  while (i < s.length) {
    var start = i
    var ch = s.charAt(i)
    if (isHtmlSpace(ch)) {
      i++
    } else if (ch === '/') {
      if (i === s.length - 1) return true
      i++
    } else if (ch === '=') {
      i++
    } else {
      while (i < s.length && !isHtmlSpace(s.charAt(i)) && s.charAt(i) !== '/' && s.charAt(i) !== '=') i++
      while (i < s.length && isHtmlSpace(s.charAt(i))) i++
      if (s.charAt(i) === '=') {
        i++
        while (i < s.length && isHtmlSpace(s.charAt(i))) i++
        var quote = s.charAt(i)
        if (quote === '"' || quote === "'") {
          var closeQuote = s.indexOf(quote, i + 1)
          i = closeQuote < 0 ? s.length : closeQuote + 1
        } else {
          while (i < s.length && !isHtmlSpace(s.charAt(i))) i++
        }
      }
    }
    if (i <= start) i = start + 1
  }
  return false
}
function eachHtmlTag(html, fn, includeClosing) {
  var text = String(html || '')
  var len = text.length
  var i = 0
  var foreignDepth = 0
  while (i < len) {
    var lt = text.indexOf('<', i)
    if (lt < 0) break
    if (text.slice(lt, lt + 4) === '<!--') { i = skipHtmlComment(text, lt); continue }
    if (text.charAt(lt + 1) === '/') {
      var closeNameEnd = lt + 2
      while (closeNameEnd < len && !/[\t\n\f\r />]/.test(text.charAt(closeNameEnd))) closeNameEnd++
      var closeName = text.slice(lt + 2, closeNameEnd).toLowerCase()
      var closeEnd = findHtmlTagEnd(text, closeNameEnd)
      if (closeEnd < 0) { i = lt + 2; continue }
      if (FOREIGN_ROOT_TAG[closeName] === true && foreignDepth > 0) foreignDepth--
      if (includeClosing) {
        var closeAttrs = text.slice(closeNameEnd, closeEnd)
        fn(closeName, closeAttrs, { name: closeName, attrs: closeAttrs, start: lt, end: closeEnd + 1, closeStart: -1, closeEnd: -1, closing: true })
      }
      i = closeEnd + 1
      continue
    }
    if (!/[A-Za-z]/.test(text.charAt(lt + 1))) { i = lt + 1; continue }
    var nameEnd = lt + 1
    while (nameEnd < len && !/[\t\n\f\r /><]/.test(text.charAt(nameEnd))) nameEnd++
    var tagName = text.slice(lt + 1, nameEnd).toLowerCase()
    var openEnd = findHtmlTagEnd(text, nameEnd)
    if (openEnd < 0) break
    var attrs = text.slice(nameEnd, openEnd)
    var tag = { name: tagName, attrs: attrs, start: lt, end: openEnd + 1, closeStart: -1, closeEnd: -1, foreignDepth: foreignDepth }
    var htmlRawText = RAW_TEXT_TAG[tagName] === true &&
      (nameEnd === len || /[\t\n\f\r />]/.test(text.charAt(nameEnd)))
    var selfClosing = isSelfClosingTag(attrs)
    if (foreignDepth === 0 && htmlRawText) selfClosing = false
    var isRawText = !selfClosing && htmlRawText &&
      !(foreignDepth > 0 && tagName === 'title')
    if (isRawText) {
      var closeRe = new RegExp('</' + tagName + '[\\t\\n\\f\\r ]*>', 'gi')
      closeRe.lastIndex = openEnd + 1
      var close = closeRe.exec(text)
      if (close) {
        tag.closeStart = close.index
        tag.closeEnd = close.index + close[0].length
      }
    }
    fn(tagName, attrs, tag)
    if (!selfClosing && !isRawText && FOREIGN_ROOT_TAG[tagName] === true) foreignDepth++
    i = tag.closeEnd > 0 ? tag.closeEnd : (isRawText ? len : openEnd + 1)
  }
}
function rewriteHtmlTags(html, fn) {
  var text = String(html || '')
  var edits = []
  eachHtmlTag(text, function (tagName, attrs, tag) {
    var replacement = fn(tagName, attrs, tag)
    if (replacement !== null && replacement !== undefined) {
      edits.push({ start: tag.start, end: tag.end, text: String(replacement) })
    }
  })
  if (!edits.length) return text
  var out = ''
  var cursor = 0
  for (var i = 0; i < edits.length; i++) {
    if (edits[i].start < cursor) continue
    out += text.slice(cursor, edits[i].start) + edits[i].text
    cursor = edits[i].end
  }
  return out + text.slice(cursor)
}
function stripExistingManifestLink(html) {
  return rewriteHtmlTags(html, function (tagName, attrs) {
    if (tagName !== 'link') return null
    var rel = readHtmlAttr(attrs, 'rel').toLowerCase()
    return rel.split(/\s+/).indexOf('manifest') !== -1 ? '' : null
  })
}
function stripExistingIconLinks(html) {
  return rewriteHtmlTags(html, function (tagName, attrs) {
    if (tagName !== 'link') return null
    var rel = readHtmlAttr(attrs, 'rel').toLowerCase()
    return rel.split(/\s+/).indexOf('icon') !== -1 ? '' : null
  })
}
const APPLE_META_RE = /<meta\b[^>]*\bname\s*=\s*["']?(?:apple-mobile-web-app-(?:capable|status-bar-style|title)|mobile-web-app-capable)["']?[^>]*>\s*/gi
function stripExistingAppleMeta(html) {
  var withoutMeta = String(html).replace(APPLE_META_RE, '')
  return rewriteHtmlTags(withoutMeta, function (tagName, attrs) {
    if (tagName !== 'link') return null
    var rel = readHtmlAttr(attrs, 'rel').toLowerCase()
    return rel.split(/\s+/).indexOf('apple-touch-icon') !== -1 ? '' : null
  })
}
const MANIFEST_LINK = '<link rel="manifest" href="/pwa/manifest.json">'
const FAVICON_LINK = '<link rel="icon" href="/pwa/icons/icon.svg" type="image/svg+xml">'
// No theme-color injection here: DSH's own client already owns that meta and
// keeps it in step with the resolved theme (measured direct on :3080,
// 2026-08-20: two tags at rgb(21,21,23) under dark). Chrome honours the
// FIRST matching theme-color, so anything injected here silently outranks
// the app's correct value — the fixed '#0f1115' that used to live here did
// exactly that. Left empty on purpose.
const THEME_META = ''
const APPLE_META = '<meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Zen Remote">'
const APPLE_TOUCH = '<link rel="apple-touch-icon" href="/pwa/icons/icon-maskable-192.png">'

// ---- first-paint launch splash ----------------------------------------------
// Inlined into the first HTML response (and cached in NAV_CACHE for 0-RTT
// repeat Home Screen opens) so phones paint a branded launch screen immediately
// and can retry in place while the app is still loading.
// Desktop devices receive neither the markup nor the style; >=1024px hides it.
const BOOT_SHELL_CSS = [
  '#dsh-zen-boot{position:fixed;inset:0;z-index:2147483010;display:flex;flex-direction:column;align-items:center;gap:12px;padding:max(16px,env(safe-area-inset-top)) 24px max(16px,env(safe-area-inset-bottom));background:var(--dsh-boot-bg,var(--zb-bg));--zb-bg:#fff;color:#111318;font-family:-apple-system,system-ui,"Segoe UI","PingFang SC",sans-serif;text-align:center;overflow:auto;--zb-sub:#667085;--zb-track:rgba(15,17,21,.08);--zb-accent:#3D5CFF}',
  '@media (prefers-color-scheme:dark){#dsh-zen-boot{--zb-bg:#151517;color:#f4f5f7;--zb-sub:#9aa3b2;--zb-track:rgba(255,255,255,.12);--zb-accent:#8299ff}}',
  'body[data-ds-dark-theme] #dsh-zen-boot{--zb-bg:#151517;color:#f4f5f7;--zb-sub:#9aa3b2;--zb-track:rgba(255,255,255,.12);--zb-accent:#8299ff}',
  'html[data-ds-theme-source="light"] #dsh-zen-boot{--zb-bg:#fff;color:#111318;--zb-sub:#667085;--zb-track:rgba(15,17,21,.08);--zb-accent:#3D5CFF}',
  'html[data-ds-theme-source="dark"] #dsh-zen-boot{--zb-bg:#151517;color:#f4f5f7;--zb-sub:#9aa3b2;--zb-track:rgba(255,255,255,.12);--zb-accent:#8299ff}',
  '#dsh-zen-boot>*{flex:none}',
  '#dsh-zen-boot .zb-mark{width:52px;height:52px;display:block;margin-top:auto;color:var(--zb-accent)}',
  '#dsh-zen-boot .zb-title{font-size:18px;font-weight:600;letter-spacing:-.01em;line-height:1.25}',
  '#dsh-zen-boot .zb-track{width:176px;height:3px;border-radius:99px;background:var(--zb-track);overflow:hidden;margin:8px 0 4px}',
  '#dsh-zen-boot .zb-bar{width:38%;height:100%;border-radius:99px;background:var(--zb-accent);animation:dsh-zen-boot-slide 1.5s ease-in-out infinite}',
  '#dsh-zen-boot[data-state="slow"] .zb-bar{animation:none;width:100%;opacity:.45}',
  '#dsh-zen-boot .zb-msg{font-size:14px;line-height:1.5;max-width:320px;transition:opacity .25s ease}',
  '#dsh-zen-boot .zb-tip{font-size:13px;line-height:1.5;color:var(--zb-sub);max-width:300px}',
  '#dsh-zen-boot[data-state="issue"] .zb-tip,#dsh-zen-boot[data-state="retrying"] .zb-tip{visibility:hidden}',
  '#dsh-zen-boot .zb-actions{min-height:48px;margin:8px 0 auto;transition:opacity .25s ease}',
  '#dsh-zen-boot button{appearance:none;border:0;border-radius:999px;padding:0 24px;min-height:48px;background:var(--zb-accent);color:var(--zb-bg);font-family:inherit;font-size:14px;font-weight:600;line-height:1.4;cursor:pointer;touch-action:manipulation}',
  '#dsh-zen-boot button[hidden]{display:none}',
  '#dsh-zen-boot button[disabled]{opacity:.55;cursor:default}',
  '@keyframes dsh-zen-boot-slide{from{transform:translateX(-100%)}to{transform:translateX(265%)}}',
  '@media (prefers-reduced-motion:reduce){#dsh-zen-boot .zb-bar{animation:none;width:100%;opacity:.45}}',
  '@media (min-width:1024px){#dsh-zen-boot{display:none!important}}'
].join('')
const BOOT_SHELL_STYLE = '<style data-dsh-zen-boot>' + BOOT_SHELL_CSS + '</style>'
function normalizeBootPathContext(ctx) {
  var out = { path: ctx && ctx.path === 'hosted' ? 'hosted' : 'lan', edge: '', home: '' }
  if (ctx && typeof ctx.edge === 'string' && HOSTED_RELAY_ID_RE.test(ctx.edge)) out.edge = ctx.edge
  if (ctx && typeof ctx.home === 'string' && HOSTED_RELAY_ID_RE.test(ctx.home)) out.home = ctx.home
  return out
}
function bootShellPathAttrs(pathContext) {
  var ctx = normalizeBootPathContext(pathContext)
  var pathAttrs = ' data-zr-path="' + ctx.path + '" data-zr-cache="live"'
  if (ctx.edge) pathAttrs += ' data-zr-edge="' + ctx.edge + '"'
  if (ctx.home) pathAttrs += ' data-zr-home="' + ctx.home + '"'
  return pathAttrs
}
function bootShellMarkupParts(lang) {
  var initialMsg = lang === 'en' ? 'Starting…' : '正在启动…'
  var loadTip = copyOf(lang).pairLoadHint
  return {
    prefix: '<div id="dsh-zen-boot" data-state="starting" lang="' + (lang === 'en' ? 'en' : 'zh-CN') + '"',
    suffix: '>' +
      '<svg class="zb-mark" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">' +
      '<path d="M74 35 H182 L236 128 L224 149 H136 L181 71 H53 Z"/>' +
      '<path d="M182 221 H74 L20 128 L32 107 H120 L75 185 H203 Z"/>' +
      '</svg>' +
      '<div class="zb-title">Zen Remote</div>' +
      '<div class="zb-track" aria-hidden="true"><div class="zb-bar" id="dsh-zen-boot-bar"></div></div>' +
      '<div class="zb-msg" id="dsh-zen-boot-msg" role="status">' + initialMsg + '</div>' +
      '<div class="zb-tip">' + loadTip + '</div>' +
      '<div class="zb-actions"><button type="button" data-act="retry" hidden>' + (lang === 'en' ? 'Retry' : '重试') + '</button></div>' +
      '</div>'
  }
}
function bootShellMarkup(lang, pathContext) {
  var parts = bootShellMarkupParts(lang)
  return parts.prefix + bootShellPathAttrs(pathContext) + parts.suffix
}
function bootShellScript(lang) {
  // Start the clock as soon as the shell is parsed, even during a streamed
  // navigation. If the head script failed, still dismiss on a real render.
  var copy = lang === 'en' ? {
    starting: 'Starting…',
    slow: 'This is taking longer than usual. You can wait or retry.',
    retrying: 'Retrying…',
    stillUnreachable: 'Still unable to connect. Check your network and try again.',
    retry: 'Retry'
  } : {
    starting: '正在启动…',
    slow: '加载时间较长，可以继续等待或重试',
    retrying: '正在重试…',
    stillUnreachable: '仍无法连接，请检查网络后重试',
    retry: '重试'
  }
  var copyJson = JSON.stringify(copy).replace(/</g, '\\u003c')
  return '<script>(function(){' +
    'var el=document.getElementById("dsh-zen-boot");if(!el)return;' +
    'try{if(typeof location!=="undefined"&&location.pathname==="/lan-gate/pwa-handoff"&&typeof history!=="undefined"&&typeof history.replaceState==="function"){history.replaceState(null,"","/")}}catch(e){}' +
    'var pwa=typeof window!=="undefined"&&window.__DSH_PWA__;if(pwa&&pwa.startBootShell&&pwa.startBootShell(el))return;' +
    'var startedAt=typeof Date!=="undefined"&&typeof Date.now==="function"?Date.now():0;' +
    'try{el.__dshBootStartedAt=startedAt;var pws=typeof window!=="undefined"&&window.__DSH_PWA__;if(pws)pws.__bootShellStartedAt=startedAt}catch(e){}' +
    'var CO=' + copyJson + ';' +
    'var msg=document.getElementById("dsh-zen-boot-msg");' +
    'var btn=null;try{if(typeof el.querySelector==="function")btn=el.querySelector("[data-act=retry]")}catch(e){}' +
    'try{el.__dshBootMsg=msg;el.__dshBootAction=btn}catch(e){}' +
    'var state="starting",retrying=false,resetTimer=null,slowTimer=null,bootObserver=null,cleaned=false;' +
    'var STATES={starting:{text:null,action:false,disabled:false},slow:{text:CO.slow,action:true,disabled:false},retrying:{text:CO.retrying,action:true,disabled:true},issue:{text:null,action:true,disabled:false}};' +
    'function setAttr(n,v){try{if(typeof el.setAttribute==="function")el.setAttribute(n,v)}catch(e){}}' +
    'function apply(next){state=next;var def=STATES[next]||STATES.starting;var text=def.text;if(text&&msg&&typeof msg.textContent==="string"&&msg.textContent!==text)msg.textContent=text;if(typeof el.setAttribute==="function")el.setAttribute("data-state",next);if(btn){btn.hidden=!def.action;btn.disabled=Boolean(def.disabled);if(def.action&&typeof btn.textContent==="string"){var label=next==="retrying"?CO.retrying:CO.retry;if(btn.textContent!==label)btn.textContent=label}}}' +
    'function scheduleReset(){if(typeof setTimeout!=="function")return;resetTimer=setTimeout(function(){resetTimer=null;retrying=false;if(btn)btn.disabled=false;apply("slow");if(msg)msg.textContent=CO.stillUnreachable},6000)}' +
    'function retry(){if(retrying)return;retrying=true;apply("retrying");try{if(typeof location!=="undefined"&&typeof location.replace==="function")location.replace("/?__dsh_pwa_retry=1")}catch(e){}scheduleReset()}' +
    'function onSwMessage(ev){var d=ev&&ev.data;if(d&&d.type==="dsh-pwa-launch-meta")applyLaunchMeta(d)}' +
    'function cleanup(){if(cleaned)return;cleaned=true;' +
    'if(slowTimer!==null&&typeof clearTimeout==="function"){clearTimeout(slowTimer);slowTimer=null}' +
    'if(resetTimer!==null&&typeof clearTimeout==="function"){clearTimeout(resetTimer);resetTimer=null}' +
    'if(bootObserver){try{bootObserver.disconnect()}catch(e){}bootObserver=null}' +
    'if(typeof document.removeEventListener==="function"){try{document.removeEventListener("DOMContentLoaded",start)}catch(e){}}' +
    'if(btn&&typeof btn.removeEventListener==="function"){try{btn.removeEventListener("click",retry)}catch(e){}}' +
    'if(typeof navigator!=="undefined"&&navigator.serviceWorker&&typeof navigator.serviceWorker.removeEventListener==="function"){try{navigator.serviceWorker.removeEventListener("message",onSwMessage)}catch(e){}}' +
    'try{delete el.__dshBootCleanup}catch(e){el.__dshBootCleanup=null}' +
    'try{var pw=typeof window!=="undefined"&&window.__DSH_PWA__;if(pw&&pw.__bootShellFallbackCleanup===cleanup)pw.__bootShellFallbackCleanup=null}catch(e){}' +
    '}' +
    'el.__dshBootCleanup=cleanup;' +
    'try{var pw2=typeof window!=="undefined"&&window.__DSH_PWA__;if(pw2)pw2.__bootShellFallbackCleanup=cleanup}catch(e){}' +
    'if(btn&&typeof btn.addEventListener==="function")btn.addEventListener("click",retry);' +
    'if(typeof setTimeout==="function"){slowTimer=setTimeout(function(){if(state==="starting")apply("slow")},12000)}' +
    'function applyLaunchMeta(m){if(!m)return;if(m.cache)setAttr("data-zr-cache",String(m.cache));var t=m.serverTiming||m.server_timing||"";if(t)setAttr("data-zr-timing",String(t));if(m.edge!==undefined)setAttr("data-zr-edge",String(m.edge||""));if(m.home!==undefined)setAttr("data-zr-home",String(m.home||""));if(m.path)setAttr("data-zr-path",String(m.path))}' +
    'if(typeof navigator!=="undefined"&&navigator.serviceWorker&&typeof navigator.serviceWorker.addEventListener==="function"){navigator.serviceWorker.addEventListener("message",onSwMessage)}' +
    'function start(){var root=document.getElementById("root");' +
    'function check(){if(root&&(!root.childElementCount||(root.childElementCount===1&&root.firstElementChild&&root.firstElementChild.hasAttribute&&root.firstElementChild.hasAttribute("data-dsh-boot"))))return;' +
    'cleanup();if(el.parentNode)el.parentNode.removeChild(el)}' +
    'if(root&&typeof MutationObserver==="function"){bootObserver=new MutationObserver(check);bootObserver.observe(root,{childList:true,subtree:true,attributes:true})}check()}' +
    'if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start);else start()' +
    '})()</script>'
}

// The SPA root is the gate: DSH's index always carries <div id="root">, while
// plugin HTML previews/iframes and fragments do not and must stay untouched.
const SPA_ROOT_RE = /<div\b[^>]*\bid\s*=\s*["']root["'][^>]*>/i
function injectBootShell(html, lang, pathContext) {
  if (html.indexOf('id="dsh-zen-boot"') !== -1) return html
  if (!SPA_ROOT_RE.test(html)) return html
  const bodyOpen = html.search(/<body[^>]*>/i)
  if (bodyOpen < 0) return html
  const at = html.indexOf('>', bodyOpen) + 1
  // Style + markup + remover travel together so a page that misses the body
  // never receives the CSS on its own.
  return html.slice(0, at) + BOOT_SHELL_STYLE + bootShellMarkup(lang, pathContext) + bootShellScript(lang) + html.slice(at)
}

function parseHostedIceUrl(raw) {
  if (typeof raw !== 'string') return null
  var value = raw.trim()
  if (value === '' || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) return null
  var match = /^([a-z]+):([^\s]+)$/i.exec(value)
  if (!match) return null
  var scheme = match[1].toLowerCase()
  if (scheme !== 'stun' && scheme !== 'stuns' && scheme !== 'turn' && scheme !== 'turns') return null
  var rest = match[2]
  var queryAt = rest.indexOf('?')
  var authority = queryAt >= 0 ? rest.slice(0, queryAt) : rest
  var query = queryAt >= 0 ? rest.slice(queryAt + 1) : ''
  if (authority.indexOf('/') >= 0 || authority.indexOf('#') >= 0 || authority.indexOf('@') >= 0) return null
  if (query !== '') {
    if (scheme === 'stun' || scheme === 'stuns') return null
    var transportMatch = /^transport=(udp|tcp)$/.exec(query)
    if (!transportMatch) return null
  }
  var host
  var portText = null
  if (authority.charAt(0) === '[') {
    var close = authority.indexOf(']')
    if (close < 0) return null
    host = authority.slice(0, close + 1)
    var after = authority.slice(close + 1)
    if (after !== '') {
      if (after.charAt(0) !== ':') return null
      portText = after.slice(1)
    }
  } else {
    var colon = authority.indexOf(':')
    if (colon >= 0) {
      if (authority.lastIndexOf(':') !== colon) return null
      host = authority.slice(0, colon)
      portText = authority.slice(colon + 1)
    } else {
      host = authority
    }
  }
  if (!validHostedIceHost(host)) return null
  var port = (scheme === 'stuns' || scheme === 'turns') ? 5349 : 3478
  if (portText !== null) {
    if (!/^[1-9]\d{0,4}$/.test(portText)) return null
    port = Number(portText)
    if (port < 1 || port > 65535) return null
  }
  return { scheme: scheme, host: host, port: port }
}

function validHostedIceHost(host) {
  if (host.charAt(0) === '[' || host.charAt(host.length - 1) === ']') {
    if (host.charAt(0) !== '[' || host.charAt(host.length - 1) !== ']') return false
    var inner = host.slice(1, -1)
    return inner.indexOf('%') < 0 && net.isIPv6(inner)
  }
  if (host.indexOf(':') >= 0) return false
  if (net.isIPv4(host)) return true
  if (host.length === 0 || host.length > 253 || /^[0-9.]+$/.test(host)) return false
  var labels = host.split('.')
  for (var i = 0; i < labels.length; i++) {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(labels[i])) return false
  }
  return true
}

function sanitizeHostedIceServers(raw) {
  if (!Array.isArray(raw)) return []
  var out = []
  for (var i = 0; i < raw.length && out.length < 16; i++) {
    var item = raw[i]
    if (!item || typeof item !== 'object') continue
    var rawUrls = typeof item.urls === 'string' ? [item.urls] : (Array.isArray(item.urls) ? item.urls : [])
    if (rawUrls.length === 0 || rawUrls.length > 8) continue
    var urls = []
    var valid = true
    var hasTurn = false
    for (var j = 0; j < rawUrls.length; j++) {
      var parsed = parseHostedIceUrl(rawUrls[j])
      if (!parsed) { valid = false; break }
      if (parsed.scheme === 'turn' || parsed.scheme === 'turns') hasTurn = true
      urls.push(String(rawUrls[j]).trim())
    }
    if (!valid) continue
    var username = typeof item.username === 'string' && item.username !== '' ? item.username : undefined
    var credential = typeof item.credential === 'string' && item.credential !== '' ? item.credential : undefined
    if (hasTurn && (username === undefined || credential === undefined)) continue
    var entry = { urls: typeof item.urls === 'string' ? urls[0] : urls }
    if (hasTurn && username !== undefined) entry.username = username
    if (hasTurn && credential !== undefined) entry.credential = credential
    out.push(entry)
  }
  return out
}

function sanitizeHostedStunServers(raw) {
  if (!Array.isArray(raw)) return []
  var out = []
  for (var i = 0; i < raw.length && out.length < 16; i++) {
    var value = raw[i]
    if (typeof value !== 'string') continue
    var parsed = parseHostedIceUrl(value)
    if (!parsed || (parsed.scheme !== 'stun' && parsed.scheme !== 'stuns')) continue
    var trimmed = value.trim()
    if (out.indexOf(trimmed) < 0) out.push(trimmed)
  }
  return out
}

const PWA_BOOT_CACHE_MAX = 24
var pwaBootCache = new Map()
const HTML_INJECT_CACHE_MAX = 24
var htmlInjectCache = new Map()

function invalidateHtmlInjectCaches() {
  if (pwaBootCache) pwaBootCache.clear()
  if (htmlInjectCache) htmlInjectCache.clear()
}

function pwaBootCacheKey(lang, viaGateway) {
  var vapidPub = state.vapid && state.vapid.publicKey ? state.vapid.publicKey : ''
  return JSON.stringify([
    String(lang || ''),
    viaGateway === true,
    vapidPub,
    vapidSubjectStatus(),
    Boolean(HOSTED_ENABLED),
    HOSTED_ROUTE_ID,
    HOSTED_STATUS_URL,
    HOSTED_STUN_SERVERS,
    HOSTED_ICE_SERVERS.length > 0
  ])
}

function getPwaBootEntry(lang, viaGateway) {
  var key = pwaBootCacheKey(lang, viaGateway)
  var cached = pwaBootCache.get(key)
  if (cached) {
    pwaBootCache.delete(key)
    pwaBootCache.set(key, cached)
    return cached
  }
  var hostedPart = ''
  if (HOSTED_ENABLED || HOSTED_ROUTE_ID || HOSTED_STATUS_URL || HOSTED_STUN_SERVERS.length || HOSTED_ICE_SERVERS.length) {
    var hostedObj = {}
    if (HOSTED_ROUTE_ID) hostedObj.routeId = HOSTED_ROUTE_ID
    if (HOSTED_STATUS_URL) hostedObj.statusUrl = HOSTED_STATUS_URL
    if (HOSTED_STUN_SERVERS.length) hostedObj.stunServers = HOSTED_STUN_SERVERS
    if (HOSTED_ICE_SERVERS.length) hostedObj.hasIceServers = true
    hostedPart = ',hosted:' + JSON.stringify(hostedObj).replace(/</g, '\\u003c')
  }
  var vapidPub = state.vapid && state.vapid.publicKey ? state.vapid.publicKey : ''
  var body = 'window.__DSH_PWA__={vapid:"' + esc(vapidPub) + '",lang:"' + lang + '"' + hostedPart +
    '};window.__DSH_PWA__.vapidSubjectStatus="' + vapidSubjectStatus() + '"' +
    ';window.__DSH_PWA__.viaGateway=' + (viaGateway === true ? 'true' : 'false') + ';' + INJECT_JS
  var script = '<script>' + body + '</script>'
  var bootTag = '<script>' + UUID_POLYFILL + '</script>' + script
  var entry = {
    key: key,
    script: script,
    bodyHash: hashText(body),
    digest: hashText(script + (viaGateway === true ? '|picker:browse-v1' : '|picker:native')),
    bootTag: bootTag,
    hasBodyTag: /<body[^>]*>/i.test(bootTag)
  }
  if (pwaBootCache.size >= PWA_BOOT_CACHE_MAX) {
    var oldest = pwaBootCache.keys().next().value
    if (oldest !== undefined) pwaBootCache.delete(oldest)
  }
  pwaBootCache.set(key, entry)
  return entry
}

function pwaBoot(lang, viaGateway) {
  return getPwaBootEntry(lang, viaGateway).script
}

var DIRECTORY_PICKER_BACKEND_RE = /(globalThis\s*\[\s*(["'])__DSH_DIRECTORY_PICKER_BACKEND__\2\s*\]\s*=\s*\{\s*(?:(["'])kind\3|kind)\s*:\s*)(["'])native\4/
function rewriteDirectoryPickerBackend(html) {
  var text = String(html || '')
  var edits = []
  eachHtmlTag(text, function (tagName, attrs, tag) {
    if (tagName !== 'script' || tag.closeStart < 0 || readHtmlAttr(attrs, 'src')) return
    var body = text.slice(tag.end, tag.closeStart)
    if (!DIRECTORY_PICKER_BACKEND_RE.test(body)) return
    var next = body.replace(DIRECTORY_PICKER_BACKEND_RE, function (_, prefix, _keyQ, _kindQ, valQ) {
      return prefix + valQ + 'browse' + valQ
    })
    if (next !== body) edits.push({ start: tag.end, end: tag.closeStart, text: next })
  })
  if (!edits.length) return text
  var out = ''
  var cursor = 0
  for (var i = 0; i < edits.length; i++) {
    if (edits[i].start < cursor) continue
    out += text.slice(cursor, edits[i].start) + edits[i].text
    cursor = edits[i].end
  }
  return out + text.slice(cursor)
}

function scanUpstreamHtml(rawHtml, kind, viaGateway, collectSig) {
  var text = String(rawHtml || '')
  text = injectDeviceAttr(text, kind)
  if (kind !== 'desktop') text = coverViewport(text)
  APPLE_META_RE.lastIndex = 0
  if (APPLE_META_RE.test(text)) {
    text = rewriteHtmlTags(text, function (tagName, attrs) {
      if (tagName !== 'link') return null
      var relTokens = readHtmlAttr(attrs, 'rel').toLowerCase().split(/\s+/)
      return (relTokens.indexOf('manifest') !== -1 || relTokens.indexOf('icon') !== -1) ? '' : null
    })
    text = text.replace(APPLE_META_RE, '')
  }
  var edits = []
  var delta = 0
  var headInsert = -1
  var headClose = -1
  var firstAsset = -1
  var firstBodyStart = -1
  var firstBodyEnd = -1
  var identities = collectSig ? [] : null
  var shellHead = collectSig ? [] : null
  var inline = collectSig ? [] : null
  var hasEntryScript = false
  var scriptInvalid = false
  var emptyHash = collectSig ? (typeof EMPTY_STRING_HASH === 'string' ? EMPTY_STRING_HASH : hashText('')) : ''
  eachHtmlTag(text, function (tagName, attrs, tag) {
    if (tagName === 'head') {
      if (tag.closing) {
        if (headInsert >= 0 && headClose < 0) headClose = tag.start + delta
        return
      }
      if (headInsert < 0) headInsert = tag.end + delta
      return
    }
    if (tag.closing) return
    var cleanedPos = tag.start + delta
    if (tagName === 'body' && firstBodyStart < 0 && tag.foreignDepth === 0) {
      firstBodyStart = cleanedPos
      firstBodyEnd = tag.end + delta
      return
    }
    if (tagName === 'link') {
      var rel = readHtmlAttr(attrs, 'rel').toLowerCase()
      var relTokens = rel.split(/\s+/)
      if (relTokens.indexOf('manifest') !== -1 || relTokens.indexOf('icon') !== -1 || relTokens.indexOf('apple-touch-icon') !== -1) {
        edits.push({ start: tag.start, end: tag.end, text: '' })
        delta -= (tag.end - tag.start)
        return
      }
      if (headInsert >= 0 && headClose < 0 && firstAsset < 0 && /\b(?:preload|modulepreload|stylesheet)\b/.test(rel)) {
        firstAsset = cleanedPos
      }
      if (collectSig) {
        var as = readHtmlAttr(attrs, 'as').toLowerCase()
        var href = decodeHtmlAttr(readHtmlAttr(attrs, 'href'))
        if (href) {
          var isPreload = rel.indexOf('preload') !== -1 || rel.indexOf('modulepreload') !== -1
          var isStyle = rel.indexOf('stylesheet') !== -1 || as === 'style'
          if (isPreload || isStyle || as === 'script') {
            identities.push({ pos: cleanedPos, val: 'link:' + rel + ':' + as + ':' + normalizeRouteKey(href) })
          }
        }
      }
      return
    }
    if (tagName === 'meta') {
      if (collectSig) {
        var metaName = readHtmlAttr(attrs, 'name').toLowerCase()
        if (metaName === 'mobile-web-app-capable' || metaName === 'apple-mobile-web-app-title') {
          shellHead.push({ pos: cleanedPos, val: 'meta:' + metaName + ':' + decodeHtmlAttr(readHtmlAttr(attrs, 'content')) })
        }
      }
      return
    }
    if (tagName === 'script') {
      var rawSrc = readHtmlAttr(attrs, 'src')
      if (rawSrc) {
        if (headInsert >= 0 && headClose < 0 && firstAsset < 0) firstAsset = cleanedPos
        if (collectSig) {
          if (tag.closeStart < 0) {
            scriptInvalid = true
          } else {
            inline.push({ pos: cleanedPos, val: tag.end === tag.closeStart ? emptyHash : hashText(text.slice(tag.end, tag.closeStart)) })
            var src = decodeHtmlAttr(rawSrc)
            var type = readHtmlAttr(attrs, 'type').toLowerCase()
            var isEntry = type === 'module' && /^(?:\.\/|\/)?assets\/index-[\w-]+\.js$/.test(src)
            var isBootstrap = /^(?:\.\/|\/)?plugins\/\?\?@deepseek-ai\/dsh-client-modules\/client\.js&rev=[A-Za-z0-9._-]{1,128}$/i.test(src)
            if (!isEntry && !isBootstrap) scriptInvalid = true
            else if (isEntry) hasEntryScript = true
            identities.push({ pos: cleanedPos, val: 'script:' + normalizeRouteKey(src) })
          }
        }
        return
      }
      if (tag.closeStart < 0) {
        scriptInvalid = true
        return
      }
      var body = text.slice(tag.end, tag.closeStart)
      if (viaGateway === true && DIRECTORY_PICKER_BACKEND_RE.test(body)) {
        var nextBody = body.replace(DIRECTORY_PICKER_BACKEND_RE, function (_, prefix, _keyQ, _kindQ, valQ) {
          return prefix + valQ + 'browse' + valQ
        })
        if (nextBody !== body) {
          edits.push({ start: tag.end, end: tag.closeStart, text: nextBody })
          delta += nextBody.length - body.length
          body = nextBody
        }
      }
      if (collectSig) {
        inline.push({ pos: cleanedPos, val: body === '' ? emptyHash : hashText(body) })
      }
    }
  }, true)
  var cleaned = text
  if (edits.length) {
    var out = ''
    var cursor = 0
    for (var i = 0; i < edits.length; i++) {
      if (edits[i].start < cursor) continue
      out += text.slice(cursor, edits[i].start) + edits[i].text
      cursor = edits[i].end
    }
    cleaned = out + text.slice(cursor)
  }
  return {
    cleaned: cleaned,
    headInsert: headInsert,
    headClose: headClose,
    firstAsset: firstAsset,
    firstBodyStart: firstBodyStart,
    firstBodyEnd: firstBodyEnd,
    identities: identities,
    shellHead: shellHead,
    inline: inline,
    hasEntryScript: hasEntryScript,
    scriptInvalid: scriptInvalid
  }
}

function injectHtml(html, kind, lang, manifestHref, pathContext, viaGateway) {
  try { rememberBootManifestFromHtml(html) } catch (e) {}
  var scan = scanUpstreamHtml(html, kind, viaGateway, false)
  var cleaned = scan.cleaned
  if (scan.headInsert < 0) return cleaned
  var headTail = scan.headClose > scan.headInsert ? scan.headClose : cleaned.length
  var manifestTag = manifestHref ? ('<link rel="manifest" href="' + esc(manifestHref) + '">') : MANIFEST_LINK
  var useFirstAsset = kind !== 'desktop' && SPA_ROOT_RE.test(cleaned) && scan.firstAsset >= 0
  var boot = typeof getPwaBootEntry === 'function'
    ? getPwaBootEntry(lang, viaGateway).bootTag
    : ('<script>' + UUID_POLYFILL + '</script>' + pwaBoot(lang, viaGateway))
  var links = FAVICON_LINK + manifestTag + THEME_META + APPLE_META + APPLE_TOUCH +
    '<link rel="stylesheet" href="/pwa/app.css">'
  var out = useFirstAsset
    ? (cleaned.slice(0, scan.firstAsset) + boot + cleaned.slice(scan.firstAsset, headTail) + links + cleaned.slice(headTail))
    : (cleaned.slice(0, headTail) + links + boot + cleaned.slice(headTail))
  return kind === 'desktop' ? out : injectBootShell(out, lang, pathContext)
}
function firstLaunchAssetIndex(head) {
  var first = -1
  eachHtmlTag(head, function (tagName, attrs, tag) {
    if (first !== -1) return
    if (tagName === 'script' && readHtmlAttr(attrs, 'src')) {
      first = tag.start
      return
    }
    if (tagName === 'link') {
      var rel = readHtmlAttr(attrs, 'rel').toLowerCase()
      if (/\b(?:preload|modulepreload|stylesheet)\b/.test(rel)) first = tag.start
    }
  })
  return first
}

// ---- push ------------------------------------------------------------------
function pushSubscribeHandler(req, res, device) {
  if (req.method !== 'POST') { json(req, res, 405, { ok: false, reason: 'post-only' }); return }
  readJsonBody(req, 32768, function (body, bodyErr) {
    if (bodyErrorResponse(req, res, bodyErr)) return
    if (!body) { json(req, res, 400, { ok: false }); return }
    var sub = body.subscription
    var check = validatePushEndpointUrl(sub && sub.endpoint)
    if (!sub || !check.ok) { json(req, res, 400, { ok: false, reason: 'bad-subscription' }); return }
    var isNew = !state.pushSubscriptions[device.id]
    if (isNew && Object.keys(state.pushSubscriptions).length >= MAX_PUSH_SUBSCRIPTIONS) { json(req, res, 429, { ok: false, reason: 'too-many-subscriptions' }); return }
    function commitSubscription() {
      if (res.writableEnded || res.destroyed) return
      if (!state.devices[device.id] || state.devices[device.id] !== device) { json(req, res, 401, { ok: false, reason: 'unpaired' }); return }
      var stillNew = !state.pushSubscriptions[device.id]
      if (stillNew && Object.keys(state.pushSubscriptions).length >= MAX_PUSH_SUBSCRIPTIONS) { json(req, res, 429, { ok: false, reason: 'too-many-subscriptions' }); return }
      state.pushSubscriptions[device.id] = { endpoint: sub.endpoint, keys: sub.keys || {}, at: Date.now(), ua: String(req.headers['user-agent'] || '').slice(0, 160) }
      saveState()
      json(req, res, 200, { ok: true })
    }
    if (check.allowHttpLoopback || net.isIP(check.host)) {
      commitSubscription()
      return
    }
    resolvePublicPushHost(check.host, function (dnsErr) {
      if (res.writableEnded || res.destroyed) return
      if (dnsErr) { json(req, res, 400, { ok: false, reason: 'bad-subscription' }); return }
      commitSubscription()
    })
  })
}
function pushStatusHandler(req, res, device) {
  if (req.method !== 'GET') { json(req, res, 405, { ok: false, reason: 'get-only' }); return }
  json(req, res, 200, { ok: true, id: device.id, pushEnabled: device.pushEnabled !== false, hasPush: !!state.pushSubscriptions[device.id] })
}
function pushToggleHandler(req, res, device) {
  if (req.method !== 'POST') { json(req, res, 405, { ok: false, reason: 'post-only' }); return }
  readJsonBody(req, 4096, function (body, bodyErr) {
    if (bodyErrorResponse(req, res, bodyErr)) return
    if (!body || typeof body.enabled !== 'boolean') { json(req, res, 400, { ok: false, reason: 'bad-enabled' }); return }
    device.pushEnabled = body.enabled
    saveState()
    json(req, res, 200, { ok: true, pushEnabled: device.pushEnabled })
  })
}
// web-push does the hard part (aes128gcm encryption + VAPID JWT) via
// generateRequestDetails; we dispatch the HTTP call ourselves so the endpoint
// scheme is honored (real push services are https; tests use http loopback).
function deliverPush(subscription, payload, cb) {
  if (!webpush) { cb(new Error('web-push-unavailable')); return }
  var preCheck = validatePushEndpointUrl(subscription && subscription.endpoint)
  if (!preCheck.ok) { cb(new Error('push endpoint rejected: ' + preCheck.reason)); return }
  var details
  try { details = webpush.generateRequestDetails(subscription, payload, { TTL: 3600 }) } catch (e) { cb(e); return }
  var check = validatePushEndpointUrl(details.endpoint)
  if (!check.ok) { cb(new Error('push endpoint rejected: ' + check.reason)); return }
  var u = check.url
  var mod = check.allowHttpLoopback ? http : https
  var settled = false
  var done = function (err) { if (settled) return; settled = true; cb(err) }
  var reqOpts = { hostname: check.host, port: u.port, path: u.pathname + u.search, method: details.method, headers: details.headers }
  if (!check.allowHttpLoopback) reqOpts.lookup = createPublicPushLookup()
  var pReq = mod.request(reqOpts, function (pRes) {
    var chunks = []
    pRes.on('data', function (c) { if (chunks.length < 8) chunks.push(c) })
    pRes.on('error', function (e) { done(e) })
    pRes.on('end', function () {
      var code = pRes.statusCode
      if (code >= 200 && code < 300) { done(null); return }
      var err = new Error('push status ' + code)
      err.statusCode = code
      // The provider explains the refusal in the body (e.g. Apple's
      // {"reason":"BadJwtToken"}); swallowing it made failures unreadable.
      err.body = Buffer.concat(chunks).toString('utf8').slice(0, 200)
      done(err)
    })
  })
  pReq.setTimeout(10000, function () { try { pReq.destroy(new Error('push timeout')) } catch (e) {} })
  pReq.on('error', function (e) { done(e) })
  pReq.end(details.body)
}

function stripGatewayCookie(rawCookie) {
  if (!rawCookie) return ''
  var parts = String(rawCookie).split(';')
  var kept = []
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i].trim()
    if (part === '') continue
    var eq = part.indexOf('=')
    if (eq >= 0 && part.slice(0, eq).trim() === COOKIE_NAME) continue
    kept.push(part)
  }
  return kept.join('; ')
}

function normalizeUpstreamSetCookies(rawCookies, isHttps) {
  var list = Array.isArray(rawCookies) ? rawCookies : (rawCookies ? [rawCookies] : [])
  var out = []
  for (var i = 0; i < list.length; i++) {
    var c = String(list[i] || '').replace(/;\s*SameSite\s*=\s*Strict\b/gi, '; SameSite=Lax')
    if (isHttps && !/;\s*Secure\b/i.test(c)) c = c.replace(/;\s*$/, '') + '; Secure'
    if (c !== '') out.push(c)
  }
  return out
}

function extractUpstreamAuthCookiePair(rawCookies) {
  var list = Array.isArray(rawCookies) ? rawCookies : (rawCookies ? [rawCookies] : [])
  var fallback = null
  for (var i = 0; i < list.length; i++) {
    var pair = String(list[i] || '').split(';')[0].trim()
    var eq = pair.indexOf('=')
    if (eq <= 0) continue
    var name = pair.slice(0, eq).trim()
    if (/^dsh-auth-/i.test(name)) return { cookieName: name, cookiePair: pair }
    if (!fallback) fallback = { cookieName: name, cookiePair: pair }
  }
  return fallback
}

function hasFreshUpstreamAuthCookie(rawCookie) {
  var auth = cachedUpstreamAuth
  if (!rawCookie || !auth || auth.target !== TARGET_AUTHORITY) return false
  var parts = String(rawCookie).split(';')
  var found = false
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i].trim()
    if (part.indexOf(auth.cookieName + '=') !== 0) continue
    if (part !== auth.cookiePair) return false
    found = true
  }
  return found
}

function mergeFreshAuthCookie(rawCookie, freshPair) {
  var eq = String(freshPair || '').indexOf('=')
  var freshName = eq > 0 ? freshPair.slice(0, eq).trim() : ''
  var base = stripGatewayCookie(rawCookie)
  var kept = base ? base.split(';').map(function (part) { return part.trim() }).filter(function (part) {
    if (!part) return false
    if (/^dsh-auth-[^=]*=/i.test(part)) return false
    if (freshName && part.indexOf(freshName + '=') === 0) return false
    return true
  }) : []
  if (freshPair) kept.push(freshPair)
  return kept.join('; ')
}

function hasAnyDshAuthCookie(rawCookie) {
  if (!rawCookie) return false
  var parts = String(rawCookie).split(';')
  for (var i = 0; i < parts.length; i++) {
    if (/^dsh-auth-[^=]*=/i.test(parts[i].trim())) return true
  }
  return false
}

function appendSetCookies(outHeaders, extraSetCookies) {
  if (!extraSetCookies || !extraSetCookies.length) return
  var cur = outHeaders['set-cookie']
  var list = Array.isArray(cur) ? cur.slice() : (cur ? [cur] : [])
  for (var i = 0; i < extraSetCookies.length; i++) list.push(extraSetCookies[i])
  outHeaders['set-cookie'] = list
}

function resolveUpstreamAuth(client, rawCookie, forceFresh, cb) {
  if (UPSTREAM_TOKEN === null) { cb(null); return }
  var targetKey = TARGET_AUTHORITY
  if (!forceFresh && cachedUpstreamAuth !== null && cachedUpstreamAuth.target === targetKey) {
    if (hasFreshUpstreamAuthCookie(rawCookie)) {
      cb(null)
      return
    }
    cb(cachedUpstreamAuth)
    return
  }
  exchangeUpstreamAuth(client, cb)
}

var cachedUpstreamAuth = null
var inFlightUpstreamAuthCallbacks = null

function recordUpstreamAuthCookies(rawCookies) {
  var list = Array.isArray(rawCookies) ? rawCookies : (rawCookies ? [rawCookies] : [])
  var extracted = extractUpstreamAuthCookiePair(list)
  if (!extracted) return null
  cachedUpstreamAuth = {
    target: TARGET_AUTHORITY,
    cookieName: extracted.cookieName,
    cookiePair: extracted.cookiePair,
    setCookies: list.slice()
  }
  return cachedUpstreamAuth
}

function exchangeUpstreamAuth(client, cb) {
  if (UPSTREAM_TOKEN === null) { cb(null); return }
  if (inFlightUpstreamAuthCallbacks) {
    inFlightUpstreamAuthCallbacks.push(cb)
    return
  }
  inFlightUpstreamAuthCallbacks = [cb]
  var settled = false
  var finish = function (result) {
    if (settled) return
    settled = true
    var cbs = inFlightUpstreamAuthCallbacks || []
    inFlightUpstreamAuthCallbacks = null
    for (var i = 0; i < cbs.length; i++) {
      try { cbs[i](result) } catch (e) {}
    }
  }
  var exchangeHeaders = cleanHeaders({ headers: { accept: 'text/html' } }, client.ip)
  var exchange = upstreamRequest({
    host: TARGET_HOST, port: TARGET_PORT, method: 'GET',
    path: '/?token=' + encodeURIComponent(UPSTREAM_TOKEN),
    headers: exchangeHeaders
  }, function (xRes) {
    var xc = xRes.statusCode || 0
    var cookies = xRes.headers['set-cookie']
    try { xRes.resume() } catch (e) {}
    xRes.on('error', function () {})
    if (xc >= 300 && xc < 400 && cookies && cookies.length) {
      finish(recordUpstreamAuthCookies(cookies))
      return
    }
    finish(null)
  })
  exchange.setTimeout(5000, function () { try { exchange.destroy(new Error('timeout')) } catch (e) {} })
  exchange.on('error', function () { finish(null) })
  exchange.end()
}

function directIceHandler(req, res, device) {
  var headers = { 'Cache-Control': 'no-store, private' }
  if (req.method !== 'GET') { json(req, res, 405, { ok: false, reason: 'get-only' }, headers); return }
  if (device && device.role !== 'web') { json(req, res, 403, { ok: false, reason: 'web-device-only' }, headers); return }
  json(req, res, 200, { ok: true, iceServers: HOSTED_ICE_SERVERS, stunServers: HOSTED_STUN_SERVERS }, headers)
}

function directSignalHandler(req, res, client, device) {
  if (req.method !== 'POST') { json(req, res, 405, { ok: false, reason: 'post-only' }); return }
  if (device && device.role !== 'web') { json(req, res, 403, { ok: false, reason: 'web-device-only' }); return }
  var rawCookie = req.headers.cookie
  var authCookie = stripGatewayCookie(rawCookie)
  readJsonBody(req, 32768, function (body, bodyErr) {
    if (bodyErrorResponse(req, res, bodyErr)) return
    if (!body) { json(req, res, 400, { ok: false, reason: 'bad-request' }); return }
    var forwardSignal = function (finalAuthCookie, setCookieHeaders) {
      var sanitized = {}
      Object.keys(body).forEach(function (key) {
        if (key !== 'iceServers') sanitized[key] = body[key]
      })
      var fwdBody = Object.assign({}, sanitized, { deviceId: device ? device.id : 'local' })
      if (finalAuthCookie) fwdBody.authCookie = finalAuthCookie
      var payload = JSON.stringify(fwdBody)
      var headers = {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
        'x-zen-remote-hosted-secret': HOSTED_SECRET,
        'x-zen-remote-via': 'gateway',
        'x-zen-remote-role': 'web',
        'x-zen-remote-device': device ? device.id : 'local'
      }
      var uReq = upstreamRequest({ host: TARGET_HOST, port: TARGET_PORT, method: 'POST', path: '/_dsh/zen-remote/hosted/direct-signal', headers: headers }, function (uRes) {
        var chunks = []
        uRes.on('data', function (c) { chunks.push(c) })
        uRes.on('end', function () {
          var raw = Buffer.concat(chunks).toString('utf8')
          var statusCode = uRes.statusCode || 200
          var extraHeaders = (setCookieHeaders && setCookieHeaders.length && statusCode >= 200 && statusCode < 300)
            ? { 'set-cookie': setCookieHeaders }
            : undefined
          try {
            var parsed = JSON.parse(raw || '{}')
            json(req, res, statusCode, parsed, extraHeaders)
          } catch (e) {
            json(req, res, uRes.statusCode || 502, { ok: false, reason: 'upstream-invalid' })
          }
        })
      })
      uReq.setTimeout(10000, function () { try { uReq.destroy(new Error('timeout')) } catch (e) {} })
      uReq.on('error', function () { json(req, res, 502, { ok: false, reason: 'upstream-unreachable' }) })
      uReq.end(payload)
    }
    if (UPSTREAM_TOKEN === null || hasFreshUpstreamAuthCookie(authCookie)) {
      forwardSignal(authCookie, null)
      return
    }
    resolveUpstreamAuth(client, authCookie, false, function (fresh) {
      pushPwaDiag('server', 'direct-signal-refresh', fresh ? 'ok' : 'fail')
      if (fresh) {
        var mergedCookie = mergeFreshAuthCookie(rawCookie, fresh.cookiePair)
        var normalizedSetCookies = normalizeUpstreamSetCookies(fresh.setCookies, client.https === true)
        forwardSignal(mergedCookie, normalizedSetCookies)
        return
      }
      forwardSignal(authCookie, null)
    })
  })
}

function pwaDiagHandler(req, res, device) {
  if (req.method !== 'POST') { json(req, res, 405, { ok: false, reason: 'post-only' }); return }
  if (device && device.role === 'desktop-client') { json(req, res, 403, { ok: false, reason: 'desktop-client-forbidden' }); return }
  readJsonBody(req, 512, function (body, bodyErr) {
    if (bodyErrorResponse(req, res, bodyErr)) return
    if (!body || typeof body !== 'object' || Array.isArray(body)) { json(req, res, 400, { ok: false, reason: 'bad-request' }); return }
    pushPwaDiag('client', body.ev, body.detail, body)
    json(req, res, 200, { ok: true })
  })
}

function sanitizePushTargetUrl(raw) {
  if (typeof raw !== 'string') return '/'
  var trimmed = raw.trim()
  if (!trimmed || trimmed.charAt(0) !== '/' || trimmed.charAt(1) === '/' || trimmed.indexOf('\\') >= 0 || /[\r\n\0]/.test(trimmed)) {
    return '/'
  }
  return trimmed.slice(0, 256)
}

function sanitizePushMetaString(raw, maxLen) {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\r\n\0]/g, '').trim().slice(0, maxLen)
}

function pushSendHandler(req, res) {
  if (req.method !== 'POST') { json(req, res, 405, { ok: false, reason: 'post-only' }); return }
  readJsonBody(req, 16384, function (body, bodyErr) {
    if (bodyErrorResponse(req, res, bodyErr)) return
    if (!body) { json(req, res, 400, { ok: false }); return }
    // Deliberately no conversation content: title + optional session label, tag, and routing metadata only.
    var rawData = (body.data && typeof body.data === 'object' && !Array.isArray(body.data)) ? body.data : {}
    var safeTag = sanitizePushMetaString(body.tag, 128) || 'dsh-agent-done'
    var safeUrl = sanitizePushTargetUrl(typeof body.url === 'string' ? body.url : rawData.url)
    var safeSessionId = sanitizePushMetaString(typeof body.sessionId === 'string' ? body.sessionId : rawData.sessionId, 128)
    var pushData = { url: safeUrl }
    if (safeSessionId) pushData.sessionId = safeSessionId
    var payload = JSON.stringify({
      title: String(body.title || copyOf(langOf(req)).turnEnd).slice(0, 80),
      body: String(body.body || '').slice(0, 120),
      tag: safeTag,
      data: pushData
    })
    var ids = Object.keys(state.pushSubscriptions).filter(function (id) {
      var dev = state.devices[id]
      return dev && dev.pushEnabled !== false
    })
    if (!ids.length) { json(req, res, 200, { ok: true, sent: 0, failed: 0 }); return }
    var sent = 0, failed = 0, pending = ids.length, dirty = false
    ids.forEach(function (id) {
      var sub = state.pushSubscriptions[id]
      deliverPush({ endpoint: sub.endpoint, keys: sub.keys }, payload, function (err) {
        if (!err) sent++
        else {
          failed++
          var code = err.statusCode
          var host = ''
          try { host = new URL(sub.endpoint).host } catch (e2) { host = '?' }
          console.warn('[lan-gate] push to ' + host + ' failed: ' + (code || '-') + ' ' + String(err.body || err.message || '').replace(/\s+/g, ' '))
          if (code === 404 || code === 410) { delete state.pushSubscriptions[id]; dirty = true } // expired subscription
        }
        pending--
        if (pending === 0) { if (dirty) saveState(); json(req, res, 200, { ok: true, sent: sent, failed: failed }) }
      })
    })
  })
}

// ---- proxy -----------------------------------------------------------------
function cleanHeaders(req, clientIp, device, client) {
  var headers = req.headers
  var drop = { host: 1, origin: 1, referer: 1, connection: 1, 'proxy-connection': 1, 'keep-alive': 1, te: 1, trailer: 1, 'transfer-encoding': 1, upgrade: 1, 'proxy-authorization': 1, 'proxy-authenticate': 1 }
  // For HTML navigations we buffer + modify the body, so ask upstream for
  // identity encoding (otherwise we'd corrupt gzip).
  var wantsHtml = String(headers.accept || '').indexOf('text/html') >= 0
  var out = {}
  for (var k in headers) {
    var lk = String(k).toLowerCase()
    if (lk.charAt(0) === ':' || drop[lk]) continue
    // The x-zen-remote-* namespace belongs to the gateway: client-supplied
    // values (forged or stale) are dropped for EVERY request, local direct
    // included, before any gateway value is written below. This covers
    // x-zen-remote-secret (T22a) too — only the gateway's own value may
    // reach upstream, never one a client brought along.
    if (lk.indexOf('x-zen-remote-') === 0) continue
    if (wantsHtml && lk === 'accept-encoding') continue
    if (lk === 'cookie') {
      var strippedCookie = stripGatewayCookie(headers[k])
      if (strippedCookie) out['cookie'] = strippedCookie
      continue
    }
    out[k] = headers[k]
  }
  var targetOrigin = TARGET_URL_BASE ? TARGET_URL_BASE.origin : TARGET_PROTOCOL + '//' + TARGET_AUTHORITY
  var targetHostHeader = TARGET_URL_BASE ? TARGET_URL_BASE.host : TARGET_AUTHORITY
  // DSH's /api trust fence validates browser Origin/Referer against its own
  // origin; rewrite them to targetOrigin ONLY when the inbound header matches
  // the gateway's own Host and protocol. Cross-origin or malformed Origin and
  // Referer headers are dropped instead of being rewritten.
  if (headers.origin !== undefined && isSameOriginHeader(headers.origin, req, client)) {
    out['origin'] = targetOrigin
  }
  if (typeof headers.referer === 'string' && isSameOriginReferer(headers.referer, req, client)) {
    try { var refUrl = new URL(headers.referer); out['referer'] = targetOrigin + refUrl.pathname + refUrl.search } catch (e) { delete out['referer'] }
  }
  out['host'] = targetHostHeader
  out['x-forwarded-for'] = clientIp
  // Marking headers: only for requests that passed device auth. The local
  // user's requests stay unmarked — DSH sees them exactly as when it is
  // browsed directly on the box.
  if (device) {
    out['x-zen-remote-via'] = 'gateway'
    out['x-zen-remote-role'] = device.role
    out['x-zen-remote-device'] = device.id
    // Every write sanitizes, but a name loaded from an OLD state
    // file (before the sanitizer existed) could still carry a lone
    // surrogate — and encodeURIComponent THROWS on one, which used to take
    // the whole gateway down per request. A header we cannot encode is
    // skipped: the relay server simply learns no name this round.
    try { out['x-zen-remote-device-name'] = encodeURIComponent(device.name) } catch (e) {}
    // T22a: prove to DSH's relay routes that these marking headers were
    // written by THIS gateway and not forged by a local process hitting
    // 127.0.0.1 directly (client-supplied x-zen-remote-secret was already
    // dropped in the loop above, so this is always the gateway's own value).
    // The secret rides ONLY on desktop-client traffic that actually
    // qualifies for the relay (right role + normalization-clean relay path —
    // the same admission the request already passed) — a web device's
    // forwards have no business carrying it. Local direct requests stay
    // unmarked — no device, no secret.
    if (device.role === 'desktop-client' && RELAY_SECRET && relayPathOk(req.url)) out['x-zen-remote-secret'] = RELAY_SECRET
    // The Bearer token is the gateway credential, not a DSH one — upstream
    // identifies the device by x-zen-remote-device alone. Forwarding the
    // token would hand DSH (and anything it logs) the pairing secret.
    if (device.role === 'desktop-client') delete out['authorization']
  }
  return out
}

// --- 0.1.2 browser-auth exchange --------------------------------------------
// DSH 0.1.2 requires a signed cookie even for the homepage. The gateway
// "plays courier": when the upstream 401s an HTML navigation, it does one
// `GET /?token=…` on the client's behalf (Host still rewritten to loopback,
// so the authority the cookie binds to is the same one DSH validates) and
// hands the resulting set-cookie straight back with a 303 to the client's
// original path + a retry marker. The marker breaks the SameSite=Strict
// dead-loop: a marked request that STILL 401s (cross-app navigation) gets the
// tap-through page instead of another redirect.
var AUTH_RETRY_MARKER = 'dsh-auth-retry=1'
function safeRedirectTarget(rawUrl) {
  var s = String(rawUrl || '/')
  if (/[\x00-\x1f\x7f]/.test(s)) return '/'
  if (/^https?:\/\//i.test(s)) {
    try {
      var parsed = new URL(s)
      s = parsed.pathname + parsed.search
    } catch (e) {
      return '/'
    }
  }
  var normalized = s.replace(/^[/\\]+/, '/')
  return normalized.charAt(0) === '/' ? normalized : '/' + normalized
}
function hasAuthRetry(url) {
  var q = String(url || '').indexOf('?')
  if (q < 0) return false
  return String(url).slice(q + 1).split('&').indexOf(AUTH_RETRY_MARKER) >= 0
}
function addAuthRetry(url) {
  var safe = safeRedirectTarget(url)
  return safe + (safe.indexOf('?') >= 0 ? '&' : '?') + AUTH_RETRY_MARKER
}
function stripAuthRetry(url) {
  var u = safeRedirectTarget(url)
  var q = u.indexOf('?')
  if (q < 0) return u
  var rest = u.slice(q + 1).split('&').filter(function (p) { return p !== AUTH_RETRY_MARKER })
  return rest.length ? u.slice(0, q) + '?' + rest.join('&') : u.slice(0, q)
}
function isFileTransferPathname(pathname) {
  return pathname === '/_dsh/zen-remote/file-download' || pathname.indexOf('/_dsh/zen-remote/file-download/') === 0 ||
    pathname === '/_dsh/zen-remote/file-ticket' || pathname.indexOf('/_dsh/zen-remote/file-ticket/') === 0
}
function isHtmlNavigation(req) {
  var pathname = String(req.url || '').split('?')[0]
  return req.method === 'GET'
    && String(req.headers.accept || '').indexOf('text/html') >= 0
    && pathname.indexOf('/api/') !== 0
    && !isFileTransferPathname(pathname)
}
function serveTapThrough(req, res, rejectedUpRes) {
  try { if (rejectedUpRes) rejectedUpRes.resume() } catch (e) {}
  pushPwaDiag('server', 'tap-through', '')
  sendHtml(req, res, 200, tapThroughPage(langOf(req), stripAuthRetry(req.url || '/')))
}
function attemptAuthExchange(req, res, client, rejectedUpRes) {
  // Free the rejected 401 socket before making the follow-up request.
  try { rejectedUpRes.resume() } catch (e) {}
  var exchangeHeaders = cleanHeaders({ headers: { accept: 'text/html' } }, client.ip)
  var exchange = upstreamRequest({
    host: TARGET_HOST, port: TARGET_PORT, method: 'GET',
    path: '/?token=' + encodeURIComponent(UPSTREAM_TOKEN),
    headers: exchangeHeaders
  }, function (xRes) {
    var xc = xRes.statusCode || 0
    var cookies = xRes.headers['set-cookie']
    try { xRes.resume() } catch (e) {}
    xRes.on('error', function () {})
    if (xc >= 300 && xc < 400 && cookies && cookies.length) {
      recordUpstreamAuthCookies(cookies)
      // The token worked: normalize SameSite/Secure so standalone redirects
      // carry the cookie and send the client back to its original path once.
      var out = { location: addAuthRetry(req.url), 'set-cookie': normalizeUpstreamSetCookies(cookies, client.https === true) }
      try { res.writeHead(303, sanitizeOutHeaders(req, out)) } catch (e2) {}
      res.end()
      return
    }
    // Token exchange failed too: guard page, never another redirect.
    serveTapThrough(req, res)
  })
  exchange.on('error', function () {
    try {
      if (!res.headersSent) {
        res.writeHead(502, sanitizeOutHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }))
        res.end('Bad Gateway')
      } else {
        res.destroy()
      }
    } catch (e) {}
  })
  exchange.end()
}

// DSH's static server writes no cache headers for its Vite build output. Files
// whose name embeds a Vite content hash change URL when their bytes change, so
// a year of `immutable` can never serve stale code — it stops the ~1.7 MB app
// shell being re-downloaded on every phone cold start. The shape check is
// deliberately narrow: a filename that merely looks hash-shaped but has no
// digit and just one letter case (vendor-bootstrap.css, app-BOOTSTRAP.js) is
// rejected; a genuine all-lowercase hash would only miss the optimisation.
const HASHED_ASSET_RE = /^\/assets\/(?:[^/?#]+\/)*[^/?#]+-([A-Za-z0-9_-]{8,})\.(?:js|mjs|css|woff2?|ttf|otf|eot|svg|png|jpe?g|gif|webp|avif|ico)$/
function isContentAddressedAsset(pathname) {
  const m = HASHED_ASSET_RE.exec(pathname)
  if (m === null) return false
  const hash = m[1]
  return /[0-9]/.test(hash) || (/[a-z]/.test(hash) && /[A-Z]/.test(hash))
}

// The launch signature binds the weak ETag to the full launch identity: the
// ordered __DSH_BOOT__ graph, every script/stylesheet URL, inline script
// hashes (UUID polyfill / pwaBoot / boot shell), the pwaBoot config digest and
// the injected shell head tags (icon, apple-touch-icon, manifest, PWA meta) so
// an icon-link upgrade invalidates a stale 304. Unknown shell structures are
// never eligible for 304.
function hashText(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function extractBootGraphFromHtml(html) {
  try {
    var text = String(html || '')
    var marker = /globalThis\[\s*["']__DSH_BOOT__["']\s*\]\s*=\s*/.exec(text)
    if (!marker) return null
    var start = marker.index + marker[0].length
    var end = text.indexOf('</script>', start)
    if (end < 0) return null
    var raw = text.slice(start, end).trim()
    if (!raw || raw.charAt(0) !== '{') return null
    var graph = JSON.parse(raw)
    if (!graph || typeof graph !== 'object' || !Array.isArray(graph.entries) || !Array.isArray(graph.batches)) return null
    return graph
  } catch (e) { return null }
}
function bootGraphSignatureFromGraph(graph) {
  if (!graph) return null
  var entries = []
  for (var i = 0; i < graph.entries.length; i++) {
    var row = graph.entries[i]
    if (!row || typeof row.id !== 'string' || typeof row.rev !== 'string') return null
    entries.push([row.id, row.rev, typeof row.url === 'string' ? row.url : ''])
  }
  var batches = []
  for (var j = 0; j < graph.batches.length; j++) {
    var batch = graph.batches[j]
    if (!batch || typeof batch.url !== 'string' || typeof batch.rev !== 'string' || !Array.isArray(batch.entries)) return null
    var ids = []
    for (var k = 0; k < batch.entries.length; k++) {
      ids.push(typeof batch.entries[k] === 'string' ? batch.entries[k] : String(batch.entries[k]))
    }
    batches.push([typeof batch.phase === 'string' ? batch.phase : '', batch.url, batch.rev, ids])
  }
  var release = graph.release && typeof graph.release === 'object'
    ? [String(graph.release.version || ''), String(graph.release.commit || '')]
    : null
  return JSON.stringify({
    rev: typeof graph.rev === 'string' ? graph.rev : '',
    release: release,
    entries: entries,
    batches: batches
  })
}
function bootGraphSignatureFromHtml(html) {
  return bootGraphSignatureFromGraph(extractBootGraphFromHtml(html))
}
function pwaBootDigest(lang, viaGateway) {
  if (typeof getPwaBootEntry === 'function') return getPwaBootEntry(lang, viaGateway).digest
  return hashText(pwaBoot(lang, viaGateway) + (viaGateway === true ? '|picker:browse-v1' : '|picker:native'))
}
function readHtmlAttr(attrs, name) {
  var text = String(attrs || '')
  var re = /([^\s=<>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`<>]+))/g
  var m
  while ((m = re.exec(text))) {
    if (m[1].toLowerCase() === String(name || '').toLowerCase()) {
      if (m[2] !== undefined) return m[2]
      if (m[3] !== undefined) return m[3]
      return m[4]
    }
  }
  return ''
}
function decodeHtmlAttr(value) {
  return String(value || '').replace(/&amp;/g, '&')
}
function uniqueLaunchBodyCloseIndex(html) {
  var bodyRe = /<\/body\b/gi
  var htmlRe = /<\/html\b/gi
  var m
  var index = -1
  var count = 0
  while ((m = bodyRe.exec(html))) {
    count++
    if (count > 1) return -1
    index = m.index
  }
  if (count !== 1) return -1
  var htmlCount = 0
  var htmlIndex = -1
  while ((m = htmlRe.exec(html))) {
    htmlCount++
    if (htmlCount > 1) return -1
    htmlIndex = m.index
  }
  if (htmlCount === 1 && htmlIndex < index) return -1
  return index
}
function isValidLaunchSuffix(suffix) {
  var rest = String(suffix || '')
  var m = /^<\/body\s*>/i.exec(rest)
  if (!m) return false
  return /^\s*(?:<\/html\s*>\s*)?$/i.test(rest.slice(m[0].length))
}
function isLaunchStructureValid(html) {
  if (typeof html !== 'string' || html === '') return false
  if (html.indexOf('id="dsh-zen-boot"') === -1) return false
  var bodyEnd = uniqueLaunchBodyCloseIndex(html)
  if (bodyEnd < 0) return false
  var suffix = html.slice(bodyEnd)
  if (!isValidLaunchSuffix(suffix)) return false
  if (!SPA_ROOT_RE.test(html)) return false
  var hasEntry = false
  var invalid = false
  eachHtmlTag(html, function (tagName, attrs, tag) {
    if (invalid || tagName !== 'script') return
    if (tag.closeStart < 0) { invalid = true; return }
    var src = decodeHtmlAttr(readHtmlAttr(attrs, 'src'))
    if (!src) return
    var type = readHtmlAttr(attrs, 'type').toLowerCase()
    var isEntry = type === 'module' && /^(?:\.\/|\/)?assets\/index-[\w-]+\.js$/.test(src)
    var isBootstrap = /^(?:\.\/|\/)?plugins\/\?\?@deepseek-ai\/dsh-client-modules\/client\.js&rev=[A-Za-z0-9._-]{1,128}$/i.test(src)
    if (!isEntry && !isBootstrap) { invalid = true; return }
    if (isEntry) hasEntry = true
  })
  return !invalid && hasEntry
}
function launchSignatureFromHtml(html, bootSig, bootDigest) {
  var text = String(html || '')
  var identities = []
  var shellHead = []
  var inline = []
  eachHtmlTag(text, function (tag, attrs, meta) {
    if (tag === 'meta') {
      var metaName = readHtmlAttr(attrs, 'name').toLowerCase()
      if (metaName === 'mobile-web-app-capable' || metaName === 'apple-mobile-web-app-title') {
        shellHead.push('meta:' + metaName + ':' + decodeHtmlAttr(readHtmlAttr(attrs, 'content')))
      }
      return
    }
    if (tag === 'script') {
      if (meta.closeStart >= 0) inline.push(hashText(text.slice(meta.end, meta.closeStart)))
      var src = decodeHtmlAttr(readHtmlAttr(attrs, 'src'))
      if (src) identities.push('script:' + normalizeRouteKey(src))
      return
    }
    if (tag !== 'link') return
    var rel = readHtmlAttr(attrs, 'rel').toLowerCase()
    var as = readHtmlAttr(attrs, 'as').toLowerCase()
    var href = decodeHtmlAttr(readHtmlAttr(attrs, 'href'))
    if (!href) return
    var isPreload = rel.indexOf('preload') !== -1 || rel.indexOf('modulepreload') !== -1
    var isStyle = rel.indexOf('stylesheet') !== -1 || as === 'style'
    if (isPreload || isStyle || as === 'script') {
      identities.push('link:' + rel + ':' + as + ':' + normalizeRouteKey(href))
      return
    }
    var relTokens = rel.split(/\s+/)
    if (relTokens.indexOf('icon') !== -1 || relTokens.indexOf('apple-touch-icon') !== -1 || relTokens.indexOf('manifest') !== -1) {
      var type = decodeHtmlAttr(readHtmlAttr(attrs, 'type'))
      var sizes = decodeHtmlAttr(readHtmlAttr(attrs, 'sizes'))
      var shellHref = normalizeRouteKey(href)
      if (relTokens.indexOf('manifest') !== -1) shellHref = shellHref.split('?')[0]
      shellHead.push('link:' + rel + ':' + type + ':' + sizes + ':' + shellHref)
    }
  })
  return JSON.stringify({
    identities: identities,
    shellHead: shellHead,
    inline: inline,
    boot: bootSig,
    pwaBoot: bootDigest
  })
}
function weakEtagForSignature(signature) {
  var digest = crypto.createHash('sha256').update(Buffer.isBuffer(signature) ? signature : String(signature)).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').slice(0, 32)
  return 'W/"' + digest + '"'
}
function ifNoneMatchMatches(header, etag) {
  if (!header) return false
  var target = String(etag).replace(/^W\//, '')
  var parts = String(header).split(',')
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i].trim()
    if (part === '*') return true
    if (part.replace(/^W\//, '') === target) return true
  }
  return false
}

// Precomputed startup constants for single-pass HTML injection & ETag signing.
const UUID_POLYFILL_HASH = hashText(UUID_POLYFILL)
const EMPTY_STRING_HASH = hashText('')
const INJECTED_LINKS_SUFFIX = THEME_META + APPLE_META + APPLE_TOUCH + '<link rel="stylesheet" href="/pwa/app.css">'
const BOOT_SHELL_SCRIPT_BY_LANG = {
  en: bootShellScript('en'),
  zh: bootShellScript('zh')
}
const BOOT_SHELL_SCRIPT_HASH_BY_LANG = {
  en: hashText(BOOT_SHELL_SCRIPT_BY_LANG.en.slice('<script>'.length, -'</script>'.length)),
  zh: hashText(BOOT_SHELL_SCRIPT_BY_LANG.zh.slice('<script>'.length, -'</script>'.length))
}
const BOOT_SHELL_MARKUP_PARTS_BY_LANG = {
  en: bootShellMarkupParts('en'),
  zh: bootShellMarkupParts('zh')
}
const INJECTED_LINKS_SIG = (function () {
  var sample = FAVICON_LINK + MANIFEST_LINK + INJECTED_LINKS_SUFFIX
  var identities = []
  var shellHead = []
  eachHtmlTag(sample, function (tag, attrs) {
    if (tag === 'meta') {
      var metaName = readHtmlAttr(attrs, 'name').toLowerCase()
      if (metaName === 'mobile-web-app-capable' || metaName === 'apple-mobile-web-app-title') {
        shellHead.push('meta:' + metaName + ':' + decodeHtmlAttr(readHtmlAttr(attrs, 'content')))
      }
      return
    }
    if (tag !== 'link') return
    var rel = readHtmlAttr(attrs, 'rel').toLowerCase()
    var as = readHtmlAttr(attrs, 'as').toLowerCase()
    var href = decodeHtmlAttr(readHtmlAttr(attrs, 'href'))
    if (!href) return
    var isPreload = rel.indexOf('preload') !== -1 || rel.indexOf('modulepreload') !== -1
    var isStyle = rel.indexOf('stylesheet') !== -1 || as === 'style'
    if (isPreload || isStyle || as === 'script') {
      identities.push('link:' + rel + ':' + as + ':' + normalizeRouteKey(href))
      return
    }
    var relTokens = rel.split(/\s+/)
    if (relTokens.indexOf('icon') !== -1 || relTokens.indexOf('apple-touch-icon') !== -1 || relTokens.indexOf('manifest') !== -1) {
      var type = decodeHtmlAttr(readHtmlAttr(attrs, 'type'))
      var sizes = decodeHtmlAttr(readHtmlAttr(attrs, 'sizes'))
      var shellHref = normalizeRouteKey(href)
      if (relTokens.indexOf('manifest') !== -1) shellHref = shellHref.split('?')[0]
      shellHead.push('link:' + rel + ':' + type + ':' + sizes + ':' + shellHref)
    }
  })
  return { identities: identities, shellHead: shellHead }
})()

function mergeOrderedSigItems(items, insertions) {
  var out = []
  var insIdx = 0
  for (var i = 0; i < items.length; i++) {
    while (insIdx < insertions.length && insertions[insIdx].pos <= items[i].pos) {
      var vals = insertions[insIdx].values
      for (var v = 0; v < vals.length; v++) out.push(vals[v])
      insIdx++
    }
    out.push(items[i].val)
  }
  while (insIdx < insertions.length) {
    var rest = insertions[insIdx].values
    for (var r = 0; r < rest.length; r++) out.push(rest[r])
    insIdx++
  }
  return out
}

function isUpstreamHtmlCacheable(req, upRes) {
  if (!req || req.method !== 'GET') return false
  if (!upRes || (upRes.statusCode || 0) !== 200) return false
  var cc = String((upRes.headers && upRes.headers['cache-control']) || '')
  if (cc) {
    var directives = cc.split(',')
    for (var i = 0; i < directives.length; i++) {
      var name = directives[i].trim().split('=')[0].trim().toLowerCase()
      if (name === 'private' || name === 'no-store') return false
    }
  }
  return true
}

function evaluateInjectedHtml(html, pwaDigest) {
  var graph = extractBootGraphFromHtml(html)
  var bootSig = bootGraphSignatureFromGraph(graph)
  var parsedManifest = parseBootManifestFromGraph(graph)
  var structureValid = Boolean(bootSig) && Boolean(parsedManifest) && isLaunchStructureValid(html)
  var etag = structureValid
    ? weakEtagForSignature(launchSignatureFromHtml(html, bootSig, pwaDigest))
    : null
  return { structureValid: structureValid, etag: etag, bootManifest: parsedManifest }
}

function prepareHtmlInjection(upstreamBuf, kind, lang, viaGateway) {
  var upstreamHash = crypto.createHash('sha256').update(upstreamBuf).digest('base64')
  var pwaEntry = getPwaBootEntry(lang, viaGateway)
  var cacheKey = upstreamHash + '\u0000' + (kind || '') + '\u0000' + pwaEntry.key
  var cached = htmlInjectCache.get(cacheKey)
  if (cached) {
    htmlInjectCache.delete(cacheKey)
    htmlInjectCache.set(cacheKey, cached)
    if (cached.bootManifest) bootManifest = cached.bootManifest
    else if (cached.hasSpaRootRaw) bootManifest = null
    return cached
  }

  var rawHtml = upstreamBuf.toString('utf8')
  var hasSpaRootRaw = SPA_ROOT_RE.test(rawHtml)
  var scan = scanUpstreamHtml(rawHtml, kind, viaGateway, true)
  var cleaned = scan.cleaned
  var render
  var minInjectedBytes
  var structureValid = false
  var etag = null
  var parsedManifest = null
  var needsPostValidation = false
  var cacheable = false

  if (scan.headInsert < 0) {
    try { rememberBootManifestFromHtml(rawHtml) } catch (e) {}
    render = function () { return cleaned }
    minInjectedBytes = Buffer.byteLength(cleaned, 'utf8')
    var noHeadEval = evaluateInjectedHtml(cleaned, pwaEntry.digest)
    structureValid = noHeadEval.structureValid
    etag = noHeadEval.etag
    parsedManifest = noHeadEval.bootManifest
  } else {
    var headTail = scan.headClose > scan.headInsert ? scan.headClose : cleaned.length
    var hasSpaRoot = SPA_ROOT_RE.test(cleaned)
    var useFirstAsset = kind !== 'desktop' && hasSpaRoot && scan.firstAsset >= 0
    var alreadyHasBootShell = cleaned.indexOf('id="dsh-zen-boot"') !== -1
    var bodyOpen = (kind !== 'desktop' && hasSpaRoot && !alreadyHasBootShell) ? cleaned.search(/<body[^>]*>/i) : -1
    var bodyAt = bodyOpen >= 0 ? (cleaned.indexOf('>', bodyOpen) + 1) : -1
    var willInjectBootShell = bodyAt > 0
    var langKey = lang === 'en' ? 'en' : 'zh'
    var shellParts = BOOT_SHELL_MARKUP_PARTS_BY_LANG[langKey]
    var shellScript = BOOT_SHELL_SCRIPT_BY_LANG[langKey]
    var shellScriptHash = BOOT_SHELL_SCRIPT_HASH_BY_LANG[langKey]

    var part0 = useFirstAsset
      ? (cleaned.slice(0, scan.firstAsset) + pwaEntry.bootTag + cleaned.slice(scan.firstAsset, headTail) + FAVICON_LINK)
      : (cleaned.slice(0, headTail) + FAVICON_LINK)
    var afterManifestHead = useFirstAsset ? INJECTED_LINKS_SUFFIX : (INJECTED_LINKS_SUFFIX + pwaEntry.bootTag)

    if (willInjectBootShell && bodyAt >= headTail) {
      var part1 = afterManifestHead + cleaned.slice(headTail, bodyAt) + BOOT_SHELL_STYLE + shellParts.prefix
      var part2 = shellParts.suffix + shellScript + cleaned.slice(bodyAt)
      render = function (manifestHref, pathContext) {
        var manifestTag = manifestHref ? ('<link rel="manifest" href="' + esc(manifestHref) + '">') : MANIFEST_LINK
        return part0 + manifestTag + part1 + bootShellPathAttrs(pathContext) + part2
      }
      minInjectedBytes = Buffer.byteLength(part0, 'utf8') + Buffer.byteLength(MANIFEST_LINK, 'utf8') +
        Buffer.byteLength(part1, 'utf8') + Buffer.byteLength(' data-zr-path="lan" data-zr-cache="live"', 'utf8') +
        Buffer.byteLength(part2, 'utf8')
    } else if (willInjectBootShell) {
      var tailAll = afterManifestHead + cleaned.slice(headTail)
      render = function (manifestHref, pathContext) {
        var manifestTag = manifestHref ? ('<link rel="manifest" href="' + esc(manifestHref) + '">') : MANIFEST_LINK
        return injectBootShell(part0 + manifestTag + tailAll, lang, pathContext)
      }
      minInjectedBytes = 0
    } else {
      var part1NoShell = afterManifestHead + cleaned.slice(headTail)
      render = function (manifestHref) {
        var manifestTag = manifestHref ? ('<link rel="manifest" href="' + esc(manifestHref) + '">') : MANIFEST_LINK
        return part0 + manifestTag + part1NoShell
      }
      minInjectedBytes = Buffer.byteLength(part0, 'utf8') + Buffer.byteLength(MANIFEST_LINK, 'utf8') +
        Buffer.byteLength(part1NoShell, 'utf8')
    }

    var bootInsertPos = useFirstAsset ? scan.firstAsset : headTail
    var bodyBoundarySafe = !willInjectBootShell || (
      scan.firstBodyStart >= 0 &&
      bodyOpen === scan.firstBodyStart &&
      bodyAt === scan.firstBodyEnd &&
      bodyAt >= headTail &&
      !pwaEntry.hasBodyTag
    )
    var safeFastPath = scan.headClose > scan.headInsert && bodyBoundarySafe

    if (!safeFastPath) {
      try { rememberBootManifestFromHtml(rawHtml) } catch (e) {}
      needsPostValidation = true
    } else {
      var bootGraph = extractBootGraphFromHtml(cleaned)
      parsedManifest = parseBootManifestFromGraph(bootGraph)
      var bootSig = bootGraphSignatureFromGraph(bootGraph)
      if (parsedManifest) bootManifest = parsedManifest
      else if (hasSpaRootRaw) bootManifest = null

      if (Boolean(bootSig) && Boolean(parsedManifest) && hasSpaRoot &&
          (alreadyHasBootShell || willInjectBootShell) && !scan.scriptInvalid && scan.hasEntryScript) {
        var bodyEnd = uniqueLaunchBodyCloseIndex(cleaned)
        var suffixValid = bodyEnd >= 0 &&
          scan.headClose >= 0 && scan.headClose <= bodyEnd &&
          (!willInjectBootShell || bodyAt <= bodyEnd) &&
          isValidLaunchSuffix(cleaned.slice(bodyEnd))
        if (suffixValid) {
          structureValid = true
          var finalIdentities = mergeOrderedSigItems(scan.identities, [{ pos: headTail, values: INJECTED_LINKS_SIG.identities }])
          var finalShellHead = mergeOrderedSigItems(scan.shellHead, [{ pos: headTail, values: INJECTED_LINKS_SIG.shellHead }])
          var inlineInsertions = [{ pos: bootInsertPos, values: [UUID_POLYFILL_HASH, pwaEntry.bodyHash] }]
          if (willInjectBootShell) {
            if (bodyAt < bootInsertPos) inlineInsertions.unshift({ pos: bodyAt, values: [shellScriptHash] })
            else inlineInsertions.push({ pos: bodyAt, values: [shellScriptHash] })
          }
          var finalInline = mergeOrderedSigItems(scan.inline, inlineInsertions)
          var sigJson = JSON.stringify({
            identities: finalIdentities,
            shellHead: finalShellHead,
            inline: finalInline,
            boot: bootSig,
            pwaBoot: pwaEntry.digest
          })
          etag = weakEtagForSignature(sigJson)
          cacheable = true
        }
      }
    }
  }

  var entry = {
    bootManifest: parsedManifest,
    hasSpaRootRaw: hasSpaRootRaw,
    structureValid: structureValid,
    etag: etag,
    pwaDigest: pwaEntry.digest,
    needsPostValidation: needsPostValidation,
    minInjectedBytes: minInjectedBytes,
    render: render
  }
  if (cacheable) {
    if (htmlInjectCache.size >= HTML_INJECT_CACHE_MAX) {
      var oldestKey = htmlInjectCache.keys().next().value
      if (oldestKey !== undefined) htmlInjectCache.delete(oldestKey)
    }
    htmlInjectCache.set(cacheKey, entry)
  }
  return entry
}
// ---- plugin boot manifest + individual part cache ---------------------------
// DSH injects `globalThis["__DSH_BOOT__"] = {...}` into the index HTML. The
// gateway keeps the latest graph so combo batches can be rebuilt from
// per-plugin (id, rev) buffers, letting a restarted host reuse unchanged
// plugin bytes already cached on the phone.
var bootManifest = null
const PLUGIN_PART_CACHE_MAX_ENTRIES = 384
const PLUGIN_PART_CACHE_MAX_BYTES = 48 * 1024 * 1024
const PLUGIN_CONTENT_HASH_CACHE_MAX = 1024
const MAX_PLUGIN_BATCH_ENTRIES = 256
const MAX_PLUGIN_PART_BYTES = 8 * 1024 * 1024
const MAX_PLUGIN_AGGREGATE_BYTES = 24 * 1024 * 1024
const PLUGIN_PART_CONCURRENCY = 16
const PLUGIN_CHUNK_PATH_RE = /^\/plugins\/(@[^/]+\/[^/]+|[^@/][^/]*)\/(client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js)$/
const PLUGIN_QUERY_REV_RE = /[?&]rev=([0-9a-f]{8,})(?:&|$)/i
const pluginPartCache = new Map()
const pluginContentHashCache = new Map()
var pluginPartCacheBytes = 0

function isSafePluginId(id) {
  if (typeof id !== 'string' || id.length < 1 || id.length > 200) return false
  if (!/^[A-Za-z0-9@][A-Za-z0-9@._\/-]*$/.test(id)) return false
  return id.indexOf('..') === -1 && id.indexOf('//') === -1 && id.charAt(id.length - 1) !== '/'
}
function isSafePluginRev(rev) {
  return typeof rev === 'string' && /^[0-9a-f]{8,}$/i.test(rev)
}
function dedupePluginEntries(entries) {
  var out = []
  var seen = {}
  for (var i = 0; i < entries.length; i++) {
    var entry = entries[i]
    if (!entry || !isSafePluginId(entry.id) || !isSafePluginRev(entry.rev)) continue
    var key = entry.id + '\u0000' + entry.rev
    if (seen[key]) continue
    seen[key] = true
    out.push({ id: entry.id, rev: entry.rev })
  }
  return out
}
function normalizeRouteKey(rawUrl) {
  try {
    var parsed = new URL(String(rawUrl || ''), 'http://gateway.invalid/')
    return parsed.pathname + parsed.search
  } catch (e) { return '' }
}
function parseBootManifestFromGraph(graph) {
  if (!graph) return null
  var entries = new Map()
  for (var i = 0; i < graph.entries.length; i++) {
    var row = graph.entries[i]
    if (!row || typeof row.id !== 'string' || typeof row.rev !== 'string') continue
    if (!isSafePluginId(row.id) || !isSafePluginRev(row.rev)) continue
    entries.set(row.id, { id: row.id, rev: row.rev, url: typeof row.url === 'string' ? row.url : '' })
  }
  if (!entries.size) return null
  var batches = new Map()
  for (var j = 0; j < graph.batches.length; j++) {
    var batch = graph.batches[j]
    if (!batch || typeof batch.url !== 'string' || typeof batch.rev !== 'string' || !Array.isArray(batch.entries)) continue
    if (!isSafePluginRev(batch.rev)) continue
    var ids = []
    var valid = true
    for (var k = 0; k < batch.entries.length; k++) {
      var id = batch.entries[k]
      if (typeof id !== 'string' || !entries.has(id)) { valid = false; break }
      if (ids.indexOf(id) === -1) ids.push(id)
    }
    if (!valid || !ids.length) continue
    var constructedKey = normalizeRouteKey('/plugins/??' + ids.map(function (item) { return item + '/client.js' }).join(',') + '&rev=' + batch.rev)
    if (!constructedKey || constructedKey !== normalizeRouteKey(batch.url)) continue
    batches.set(constructedKey, { rev: batch.rev, entries: ids })
  }
  var singles = new Map()
  entries.forEach(function (entry) {
    var constructedKey = normalizeRouteKey('/plugins/??' + entry.id + '/client.js&rev=' + entry.rev)
    if (!constructedKey) return
    if (entry.url && normalizeRouteKey(entry.url) !== constructedKey) return
    singles.set(constructedKey, [entry.id])
  })
  return { rev: typeof graph.rev === 'string' ? graph.rev : '', entries: entries, batches: batches, singles: singles }
}
function parseBootManifestFromHtml(html) {
  return parseBootManifestFromGraph(extractBootGraphFromHtml(html))
}
function rememberBootManifestFromHtml(html) {
  var parsed = parseBootManifestFromHtml(html)
  if (parsed) bootManifest = parsed
  else if (SPA_ROOT_RE.test(String(html || ''))) bootManifest = null
  return parsed
}
function resolveComboEntriesForRequest(reqUrl) {
  if (!bootManifest) return null
  var key = normalizeRouteKey(reqUrl)
  if (!key || key.indexOf('/plugins/') !== 0) return null
  var batch = bootManifest.batches.get(key)
  var ids = batch ? batch.entries : (bootManifest.singles.get(key) || null)
  if (!ids || !ids.length) return null
  var rawEntries = []
  for (var i = 0; i < ids.length; i++) {
    var known = bootManifest.entries.get(ids[i])
    if (!known) return null
    rawEntries.push({ id: known.id, rev: known.rev })
  }
  var entries = dedupePluginEntries(rawEntries)
  if (!entries.length) return null
  if (entries.length > MAX_PLUGIN_BATCH_ENTRIES) return { error: 'too-many' }
  return { entries: entries }
}
function deviceStillAllowed(device) {
  if (!device) return true
  var current = state.devices[device.id]
  return Boolean(current && current === device && current.token === device.token && current.role === 'web')
}
function trackDeviceRequest(req, res, device) {
  var controller = typeof AbortController === 'function' ? new AbortController() : null
  var signal = controller ? controller.signal : undefined
  var registered = false
  var aborted = false
  var sock = req.socket || null
  function abort() {
    if (aborted) return
    aborted = true
    try { if (controller) controller.abort() } catch (e) {}
  }
  function removeListener(emitter, event, fn) {
    if (!emitter || typeof fn !== 'function') return
    try {
      if (typeof emitter.removeListener === 'function') emitter.removeListener(event, fn)
      else if (typeof emitter.off === 'function') emitter.off(event, fn)
    } catch (e) {}
  }
  function onFinish() { unregister() }
  function onClose() { abort(); unregister() }
  function onAborted() { abort(); unregister() }
  function onSockClose() { abort(); unregister() }
  function removeListeners() {
    removeListener(res, 'finish', onFinish)
    removeListener(res, 'close', onClose)
    removeListener(req, 'aborted', onAborted)
    if (sock) removeListener(sock, 'close', onSockClose)
  }
  function unregister() {
    removeListeners()
    if (!registered) return
    registered = false
    try { unregisterDeviceForward(device.id, sock) } catch (e) {}
  }
  res.once('finish', onFinish)
  res.once('close', onClose)
  req.once('aborted', onAborted)
  if (device && sock) {
    registerDeviceForward(device.id, sock)
    registered = true
    try { sock.once('close', onSockClose) } catch (e) {}
  }
  return { signal: signal, abort: abort, unregister: unregister }
}
function pluginPartCacheKey(id, rev) { return id + '\u0000' + rev }
function sliceWithoutTrailingSourceMap(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return Buffer.alloc(0)
  var tailStart = Math.max(0, buf.length - 1024)
  var tail = buf.subarray(tailStart).toString('utf8')
  var m = /(?:\r?\n)?\/\/#\s*sourceMappingURL=[^\r\n]*\r?\n?$/.exec(tail)
  if (!m) return buf
  var stripBytes = Buffer.byteLength(m[0], 'utf8')
  return buf.subarray(0, Math.max(0, buf.length - stripBytes))
}
function computePluginContentHash(id, buf) {
  return crypto.createHash('sha256')
    .update('zr-plugin-v1\0')
    .update(String(id || ''))
    .update('\0')
    .update(sliceWithoutTrailingSourceMap(buf))
    .digest('hex')
    .slice(0, 16)
}
function getPluginContentHash(id, rev) {
  var key = pluginPartCacheKey(id, rev)
  var hit = pluginContentHashCache.get(key)
  if (!hit) return null
  pluginContentHashCache.delete(key)
  pluginContentHashCache.set(key, hit)
  return hit
}
function putPluginContentHash(id, rev, hash) {
  if (typeof hash !== 'string' || !/^[0-9a-f]{16,64}$/i.test(hash)) return
  var key = pluginPartCacheKey(id, rev)
  if (pluginContentHashCache.has(key)) pluginContentHashCache.delete(key)
  pluginContentHashCache.set(key, hash.toLowerCase())
  while (pluginContentHashCache.size > PLUGIN_CONTENT_HASH_CACHE_MAX) {
    var oldest = pluginContentHashCache.keys().next().value
    if (oldest === undefined) break
    pluginContentHashCache.delete(oldest)
  }
}
function getPluginPart(id, rev) {
  var key = pluginPartCacheKey(id, rev)
  var hit = pluginPartCache.get(key)
  if (!hit) return null
  pluginPartCache.delete(key)
  pluginPartCache.set(key, hit)
  return hit
}
function putPluginPart(id, rev, buf) {
  if (!buf || !buf.length) return
  putPluginContentHash(id, rev, computePluginContentHash(id, buf))
  var key = pluginPartCacheKey(id, rev)
  var existing = pluginPartCache.get(key)
  if (existing) {
    pluginPartCache.delete(key)
    pluginPartCacheBytes -= existing.length
  }
  if (buf.length > PLUGIN_PART_CACHE_MAX_BYTES) return
  pluginPartCache.set(key, buf)
  pluginPartCacheBytes += buf.length
  while (pluginPartCache.size > PLUGIN_PART_CACHE_MAX_ENTRIES || pluginPartCacheBytes > PLUGIN_PART_CACHE_MAX_BYTES) {
    var oldest = pluginPartCache.keys().next().value
    if (oldest === undefined) break
    var evicted = pluginPartCache.get(oldest)
    pluginPartCache.delete(oldest)
    pluginPartCacheBytes -= evicted ? evicted.length : 0
  }
}
function buildPluginPartsPayload(parts, entries) {
  var sep = Buffer.from('\n;\n', 'utf8')
  var chunks = []
  var lengths = []
  var hashes = []
  for (var i = 0; i < parts.length; i++) {
    chunks.push(parts[i])
    lengths.push(parts[i].length)
    var hash = getPluginContentHash(entries[i].id, entries[i].rev)
    if (!hash) {
      hash = computePluginContentHash(entries[i].id, parts[i])
      putPluginContentHash(entries[i].id, entries[i].rev, hash)
    }
    hashes.push(hash)
    if (i < parts.length - 1) chunks.push(sep)
  }
  return {
    body: Buffer.concat(chunks),
    meta: JSON.stringify(entries.map(function (e) { return { id: e.id, rev: e.rev } })),
    lengths: lengths.join(','),
    hashes: hashes.join(',')
  }
}
function mediaTypeOf(ct) {
  return String(ct || '').split(';')[0].trim().toLowerCase()
}
function isJsContentType(ct) {
  var m = mediaTypeOf(ct)
  return m === 'text/javascript' || m === 'application/javascript' || m === 'application/x-javascript'
}
function isCssContentType(ct) {
  return mediaTypeOf(ct) === 'text/css'
}
function isImmutableAssetMimeOk(pathname, ct) {
  var p = String(pathname || '')
  var m = mediaTypeOf(ct)
  if (/\.(?:m?js)$/i.test(p)) return isJsContentType(ct)
  if (/\.css$/i.test(p)) return isCssContentType(ct)
  if (/\.(?:woff2?|ttf|otf|eot)$/i.test(p)) return m.indexOf('font/') === 0 || m === 'application/octet-stream'
  if (/\.(?:svg|png|jpe?g|gif|webp|avif|ico)$/i.test(p)) return m.indexOf('image/') === 0 || m === 'application/octet-stream'
  return false
}
function pluginPartError(code) {
  var err = new Error(code)
  err.code = code
  return err
}
function fetchPluginPartFromUpstream(id, rev, headers, signal, budget) {
  return new Promise(function (resolve) {
    var settled = false
    var up = null
    var onAbort = function () {
      try { if (up) up.destroy() } catch (e) {}
      done(pluginPartError('ABORTED'))
    }
    function done(value) {
      if (settled) return
      settled = true
      if (signal) {
        try { signal.removeEventListener('abort', onAbort) } catch (e) {}
      }
      resolve(value)
    }
    if (signal && signal.aborted) { done(pluginPartError('ABORTED')); return }
    var path = '/plugins/??' + id + '/client.js&rev=' + rev
    up = upstreamRequest({ host: TARGET_HOST, port: TARGET_PORT, method: 'GET', path: path, headers: headers }, function (upRes) {
      var code = upRes.statusCode || 0
      var ct = String(upRes.headers['content-type'] || '')
      if (code !== 200 || !isJsContentType(ct)) {
        try { upRes.resume() } catch (e) {}
        done(pluginPartError('UPSTREAM'))
        return
      }
      var chunks = []
      var partBytes = 0
      upRes.on('data', function (chunk) {
        if (settled) return
        partBytes += chunk.length
        if (partBytes > MAX_PLUGIN_PART_BYTES) {
          try { upRes.destroy() } catch (e) {}
          done(pluginPartError('TOO_LARGE'))
          if (budget && typeof budget.fail === 'function') budget.fail()
          return
        }
        if (budget && !budget.reserve(chunk.length)) {
          try { upRes.destroy() } catch (e) {}
          done(pluginPartError('TOO_LARGE'))
          return
        }
        chunks.push(chunk)
      })
      upRes.on('end', function () { done(Buffer.concat(chunks)) })
      upRes.on('error', function () { done(pluginPartError('UPSTREAM')) })
    })
    if (signal) {
      try { signal.addEventListener('abort', onAbort, { once: true }) } catch (e) {}
    }
    up.setTimeout(5000, function () { try { up.destroy() } catch (e) {} done(pluginPartError('UPSTREAM')) })
    up.on('error', function () { done(pluginPartError('UPSTREAM')) })
    up.end()
  })
}
function withLoopbackPartHeaders(req, client, device, signal, cb) {
  var headers = cleanHeaders(req, client.ip, device, client)
  headers['accept-encoding'] = 'identity'
  delete headers['if-none-match']
  delete headers['if-modified-since']
  delete headers['range']
  delete headers['x-dsh-want-parts']
  delete headers['x-dsh-sw-revalidate']
  delete headers['content-type']
  delete headers['content-length']
  if (headers['cookie'] !== undefined) {
    var stripped = stripGatewayCookie(headers['cookie'])
    if (stripped) headers['cookie'] = stripped
    else delete headers['cookie']
  }
  var rawCookie = req.headers.cookie
  if (UPSTREAM_TOKEN !== null && device && device.role === 'web' && !hasFreshUpstreamAuthCookie(rawCookie)) {
    resolveUpstreamAuth(client, rawCookie, false, function (fresh) {
      if (signal && signal.aborted) { cb(null, null); return }
      if (fresh) {
        var active = Object.assign({}, headers)
        var merged = stripGatewayCookie(mergeFreshAuthCookie(rawCookie, fresh.cookiePair))
        if (merged) active['cookie'] = merged
        else delete active['cookie']
        cb(active, normalizeUpstreamSetCookies(fresh.setCookies, client.https === true))
        return
      }
      cb(headers, null)
    })
    return
  }
  cb(headers, null)
}
function loadPluginParts(entries, req, client, device, signal, cb) {
  var results = new Array(entries.length)
  var missing = []
  var totalBytes = 0
  var settled = false
  function finish(parts, extraSetCookies, errCode) {
    if (settled) return
    settled = true
    cb(parts, extraSetCookies, errCode)
  }
  for (var i = 0; i < entries.length; i++) {
    var hit = getPluginPart(entries[i].id, entries[i].rev)
    if (hit) {
      totalBytes += hit.length
      if (totalBytes > MAX_PLUGIN_AGGREGATE_BYTES) { finish(null, null, 'too-large'); return }
      results[i] = hit
    } else {
      missing.push(i)
    }
  }
  if (!missing.length) { finish(results, null); return }
  if (signal && signal.aborted) { finish(null, null, 'aborted'); return }
  withLoopbackPartHeaders(req, client, device, signal, function (headers, extraSetCookies) {
    if (!headers) { finish(null, null, 'aborted'); return }
    if (signal && signal.aborted) { finish(null, null, 'aborted'); return }
    var cursor = 0
    var localAbort = false
    var budgetExceeded = false
    var remaining = MAX_PLUGIN_AGGREGATE_BYTES - totalBytes
    var localController = typeof AbortController === 'function' ? new AbortController() : null
    var budget = {
      reserve: function (n) {
        if (budgetExceeded) return false
        if (n > remaining) {
          budgetExceeded = true
          try { if (localController) localController.abort() } catch (e) {}
          return false
        }
        remaining -= n
        return true
      },
      fail: function () {
        budgetExceeded = true
        try { if (localController) localController.abort() } catch (e) {}
      }
    }
    function onOuterAbort() {
      localAbort = true
      try { if (localController) localController.abort() } catch (e) {}
    }
    if (signal) {
      if (signal.aborted) onOuterAbort()
      else {
        try { signal.addEventListener('abort', onOuterAbort, { once: true }) } catch (e) {}
      }
    }
    function cleanup() {
      if (!signal) return
      try { signal.removeEventListener('abort', onOuterAbort) } catch (e) {}
    }
    function fail(code) {
      cleanup()
      finish(null, extraSetCookies, code)
    }
    function nextBatch() {
      if (budgetExceeded) { fail('too-large'); return }
      if (localAbort || (signal && signal.aborted)) { fail('aborted'); return }
      if (cursor >= missing.length) {
        cleanup()
        finish(results, extraSetCookies)
        return
      }
      var batch = missing.slice(cursor, cursor + PLUGIN_PART_CONCURRENCY)
      cursor += batch.length
      var fetchSignal = localController ? localController.signal : signal
      Promise.all(batch.map(function (idx) {
        return fetchPluginPartFromUpstream(entries[idx].id, entries[idx].rev, headers, fetchSignal, budget)
      })).then(function (fetched) {
        var tooLarge = budgetExceeded
        var failed = false
        for (var j = 0; j < batch.length; j++) {
          var val = fetched[j]
          if (val instanceof Error) {
            if (val.code === 'TOO_LARGE') {
              tooLarge = true
              budgetExceeded = true
              try { if (localController) localController.abort() } catch (e) {}
            } else {
              failed = true
            }
            continue
          }
          if (!val) { failed = true; continue }
          results[batch[j]] = val
        }
        if (tooLarge) { fail('too-large'); return }
        if (failed) { fail(localAbort ? 'aborted' : 'upstream'); return }
        for (var k = 0; k < batch.length; k++) {
          var idx2 = batch[k]
          if (results[idx2]) putPluginPart(entries[idx2].id, entries[idx2].rev, results[idx2])
        }
        nextBatch()
      }).catch(function () { fail('upstream') })
    }
    nextBatch()
  })
}
const MAX_PLUGIN_PART_HEADERS_BYTES = 12288
function sendPluginPartsResponse(req, res, entries, parts, extraSetCookies, forceGzip) {
  var payload = buildPluginPartsPayload(parts, entries)
  var headers = {
    'Content-Type': 'text/javascript; charset=utf-8',
    'X-DSH-Part-Meta': payload.meta,
    'X-DSH-Part-Lengths': payload.lengths
  }
  if (payload.hashes &&
      Buffer.byteLength(payload.meta, 'utf8') + Buffer.byteLength(payload.lengths, 'utf8') + Buffer.byteLength(payload.hashes, 'utf8') <= MAX_PLUGIN_PART_HEADERS_BYTES) {
    headers['X-DSH-Part-Hashes'] = payload.hashes
  }
  appendSetCookies(headers, extraSetCookies)
  var body = payload.body
  function finish(outBody) {
    if (res.writableEnded || res.destroyed || res.headersSent) return
    try {
      res.writeHead(200, sanitizeOutHeaders(req, headers))
      res.end(req.method === 'HEAD' ? undefined : outBody)
    } catch (e) { try { res.end() } catch (e2) {} }
  }
  if (forceGzip) {
    zlib.gzip(body, { level: 4 }, function (err, gz) {
      if (res.writableEnded || res.destroyed || res.headersSent) return
      if (err || !gz) {
        json(req, res, 500, { ok: false, reason: 'compression-failed' })
        return
      }
      headers['Content-Encoding'] = 'gzip'
      headers['Content-Length'] = String(gz.length)
      headers['Vary'] = 'Accept-Encoding'
      finish(gz)
    })
  } else {
    maybeGzip(req, body, headers, finish)
  }
}
function handlePluginComboRequest(req, res, client, device, fallback, signal) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { fallback(); return }
  if (!deviceStillAllowed(device)) { json(req, res, 401, { ok: false, reason: 'device-revoked' }); return }
  var wantParts = String(req.headers['x-dsh-want-parts'] || '') === '1'
  var resolved = resolveComboEntriesForRequest(req.url)
  if (resolved && resolved.error === 'too-many') {
    json(req, res, 413, { ok: false, reason: 'payload-too-large' })
    return
  }
  if (!resolved || !resolved.entries) {
    if (wantParts) { json(req, res, 409, { ok: false, reason: 'manifest-mismatch' }); return }
    fallback()
    return
  }
  var entries = resolved.entries
  if (req.method === 'HEAD') { fallback(); return }
  if (!deviceStillAllowed(device)) { json(req, res, 401, { ok: false, reason: 'device-revoked' }); return }
  loadPluginParts(entries, req, client, device, signal, function (parts, extraSetCookies, errCode) {
    if (res.writableEnded || res.destroyed) return
    if (!deviceStillAllowed(device)) {
      json(req, res, 401, { ok: false, reason: 'device-revoked' })
      return
    }
    if (errCode === 'too-large') { json(req, res, 413, { ok: false, reason: 'payload-too-large' }); return }
    if (errCode === 'aborted') { json(req, res, 401, { ok: false, reason: 'aborted' }); return }
    if (!parts) {
      if (signal && signal.aborted) { json(req, res, 401, { ok: false, reason: 'aborted' }); return }
      fallback()
      return
    }
    sendPluginPartsResponse(req, res, entries, parts, extraSetCookies, false)
  })
}
function pluginDeltaHandler(req, res, client, device, signal) {
  if (req.method !== 'POST') { json(req, res, 405, { ok: false, reason: 'post-only' }); return }
  if (device && device.role === 'desktop-client') { json(req, res, 403, { ok: false, reason: 'web-device-only' }); return }
  if (!deviceStillAllowed(device)) { json(req, res, 401, { ok: false, reason: 'device-revoked' }); return }
  readJsonBody(req, 32768, function (body, bodyErr) {
    if (bodyErrorResponse(req, res, bodyErr)) return
    if (!Array.isArray(body) || body.length === 0) {
      json(req, res, 400, { ok: false, reason: 'bad-request' })
      return
    }
    if (!bootManifest) {
      json(req, res, 409, { ok: false, reason: 'manifest-unavailable' })
      return
    }
    var rawEntries = []
    for (var i = 0; i < body.length; i++) {
      var item = body[i]
      if (!item || typeof item.id !== 'string' || typeof item.rev !== 'string') {
        json(req, res, 400, { ok: false, reason: 'bad-request' })
        return
      }
      var known = bootManifest.entries.get(item.id)
      if (!known || known.rev !== item.rev) {
        json(req, res, 409, { ok: false, reason: 'not-in-manifest' })
        return
      }
      rawEntries.push({ id: known.id, rev: known.rev })
    }
    var entries = dedupePluginEntries(rawEntries)
    if (!entries.length) { json(req, res, 400, { ok: false, reason: 'bad-request' }); return }
    if (entries.length > MAX_PLUGIN_BATCH_ENTRIES) {
      json(req, res, 413, { ok: false, reason: 'payload-too-large' })
      return
    }
    if (!deviceStillAllowed(device)) { json(req, res, 401, { ok: false, reason: 'device-revoked' }); return }
    loadPluginParts(entries, req, client, device, signal, function (parts, extraSetCookies, errCode) {
      if (res.writableEnded || res.destroyed) return
      if (!deviceStillAllowed(device)) {
        json(req, res, 401, { ok: false, reason: 'device-revoked' })
        return
      }
      if (errCode === 'too-large') { json(req, res, 413, { ok: false, reason: 'payload-too-large' }); return }
      if (errCode === 'aborted') { json(req, res, 401, { ok: false, reason: 'aborted' }); return }
      if (!parts) { json(req, res, 502, { ok: false, reason: 'upstream-unavailable' }); return }
      sendPluginPartsResponse(req, res, entries, parts, extraSetCookies, true)
    })
  })
}
function pluginHashesHandler(req, res, client, device, signal) {
  if (req.method !== 'GET') { json(req, res, 405, { ok: false, reason: 'get-only' }); return }
  if (device && device.role === 'desktop-client') { json(req, res, 403, { ok: false, reason: 'web-device-only' }); return }
  if (!deviceStillAllowed(device)) { json(req, res, 401, { ok: false, reason: 'device-revoked' }); return }
  var manifest = bootManifest
  if (!manifest) { json(req, res, 409, { ok: false, reason: 'manifest-unavailable' }); return }
  var queryRev = ''
  try {
    queryRev = new URL(String(req.url || ''), 'http://gateway.invalid/').searchParams.get('rev') || ''
  } catch (e) {}
  if (queryRev && manifest.rev && queryRev !== manifest.rev) {
    json(req, res, 409, { ok: false, reason: 'manifest-mismatch' })
    return
  }
  var hashes = Object.create(null)
  var missing = []
  var count = 0
  manifest.entries.forEach(function (entry) {
    if (count >= MAX_PLUGIN_BATCH_ENTRIES) return
    count += 1
    var cachedHash = getPluginContentHash(entry.id, entry.rev)
    if (cachedHash) {
      hashes[entry.id] = cachedHash
      return
    }
    var cachedPart = getPluginPart(entry.id, entry.rev)
    if (cachedPart) {
      var computed = computePluginContentHash(entry.id, cachedPart)
      putPluginContentHash(entry.id, entry.rev, computed)
      hashes[entry.id] = computed
      return
    }
    missing.push({ id: entry.id, rev: entry.rev })
  })
  function sendHashes(extraSetCookies) {
    if (res.writableEnded || res.destroyed) return
    if (!deviceStillAllowed(device)) {
      json(req, res, 401, { ok: false, reason: 'device-revoked' })
      return
    }
    var headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
    appendSetCookies(headers, extraSetCookies)
    var payload = Buffer.from(JSON.stringify({ ok: true, rev: manifest.rev, hashes: hashes }), 'utf8')
    maybeGzip(req, payload, headers, function (body) {
      if (res.writableEnded || res.destroyed || res.headersSent) return
      try {
        res.writeHead(200, sanitizeOutHeaders(req, headers))
        res.end(body)
      } catch (e) { try { res.end() } catch (e2) {} }
    })
  }
  if (!missing.length) {
    sendHashes(null)
    return
  }
  if (signal && signal.aborted) { json(req, res, 401, { ok: false, reason: 'aborted' }); return }
  withLoopbackPartHeaders(req, client, device, signal, function (headers, extraSetCookies) {
    if (res.writableEnded || res.destroyed) return
    if (!headers || (signal && signal.aborted)) {
      json(req, res, 401, { ok: false, reason: 'aborted' })
      return
    }
    var cursor = 0
    function nextBatch() {
      if (res.writableEnded || res.destroyed) return
      if (!deviceStillAllowed(device)) {
        json(req, res, 401, { ok: false, reason: 'device-revoked' })
        return
      }
      if (signal && signal.aborted) {
        json(req, res, 401, { ok: false, reason: 'aborted' })
        return
      }
      if (cursor >= missing.length) {
        sendHashes(extraSetCookies)
        return
      }
      var batch = missing.slice(cursor, cursor + PLUGIN_PART_CONCURRENCY)
      cursor += batch.length
      Promise.all(batch.map(function (entry) {
        return fetchPluginPartFromUpstream(entry.id, entry.rev, headers, signal, null)
      })).then(function (fetched) {
        for (var i = 0; i < batch.length; i++) {
          var val = fetched[i]
          if (!Buffer.isBuffer(val) || !val.length) continue
          var entry = batch[i]
          putPluginPart(entry.id, entry.rev, val)
          var h = getPluginContentHash(entry.id, entry.rev)
          if (h) hashes[entry.id] = h
        }
        nextBatch()
      }).catch(function () { nextBatch() })
    }
    nextBatch()
  })
}

function sendUpstreamResponse(req, res, device, upRes, extraSetCookies) {
  var outHeaders = {}; for (var k in upRes.headers) outHeaders[k] = upRes.headers[k]
  // upRes is already de-chunked by the http client; forwarding hop-by-hop
  // framing headers would produce an invalid (or double-framed) response.
  delete outHeaders['transfer-encoding']; delete outHeaders['connection']; delete outHeaders['keep-alive']
  sanitizeOutHeaders(req, outHeaders)
  if (extraSetCookies && extraSetCookies.length && (upRes.statusCode || 0) >= 200 && (upRes.statusCode || 0) < 400) {
    appendSetCookies(outHeaders, extraSetCookies)
  }
  var ct = String(outHeaders['content-type'] || '')
  var enc = String(outHeaders['content-encoding'] || '')
  var assetPath = String(req.url || '/').split('?')[0]
  var isHtmlType = mediaTypeOf(ct) === 'text/html'
  var isAttachment = /^\s*attachment\b/i.test(String(outHeaders['content-disposition'] || ''))
  var bypassHtmlInjection = isFileTransferPathname(assetPath) || isAttachment || req.method === 'HEAD'
  var isHtml = isHtmlType && (enc === '' || enc === 'identity') && !bypassHtmlInjection
  // Only fill the gap: an explicit directive from upstream still wins. An
  // HTML response (even compressed — that path skips injection) is never an
  // asset, whatever its URL looks like.
  if (!isHtmlType && upRes.statusCode === 200 && (req.method === 'GET' || req.method === 'HEAD') &&
      outHeaders['cache-control'] === undefined && isContentAddressedAsset(assetPath) &&
      isImmutableAssetMimeOk(assetPath, ct)) {
    outHeaders['cache-control'] = 'public, max-age=31536000, immutable'
  }
  if (!isHtmlType && upRes.statusCode === 200 && (req.method === 'GET' || req.method === 'HEAD') &&
      bootManifest && isJsContentType(ct)) {
    var chunkMatch = PLUGIN_CHUNK_PATH_RE.exec(assetPath)
    var chunkRevMatch = chunkMatch ? PLUGIN_QUERY_REV_RE.exec(String(req.url || '')) : null
    if (chunkMatch && chunkRevMatch) {
      var ownerRow = bootManifest.entries.get(chunkMatch[1])
      if (ownerRow && ownerRow.rev === chunkRevMatch[1]) {
        var ownerHash = getPluginContentHash(ownerRow.id, ownerRow.rev)
        if (ownerHash) outHeaders['x-dsh-chunk-owner-hash'] = ownerHash
      }
    }
  }
  var kind = device && (device.kind === 'phone' || device.kind === 'desktop') ? device.kind : undefined
  var viaGateway = Boolean(device)
  if (isHtml) {
    var cacheableUpstream = isUpstreamHtmlCacheable(req, upRes)
    outHeaders['cache-control'] = 'no-store'
    delete outHeaders['etag']
    delete outHeaders['last-modified']
    var chunks = [], size = 0, done = false
    function finishRenderedHtml(statusCode, html, pwaDigest) {
      var evalRes = evaluateInjectedHtml(html, pwaDigest)
      var directEtag = evalRes.etag
      if (statusCode === 200 && directEtag) outHeaders['etag'] = directEtag
      if (directEtag && statusCode === 200 && (req.method === 'GET' || req.method === 'HEAD') &&
          String(req.headers['x-dsh-sw-revalidate'] || '') === '1' &&
          ifNoneMatchMatches(req.headers['if-none-match'], directEtag)) {
        delete outHeaders['content-length']
        delete outHeaders['content-encoding']
        var direct304Headers = sanitizeOutHeaders(req, { 'Cache-Control': 'no-store', 'ETag': directEtag })
        var directUpstreamVary = outHeaders.vary !== undefined ? outHeaders.vary : outHeaders.Vary
        if (directUpstreamVary !== undefined) direct304Headers['Vary'] = String(directUpstreamVary)
        appendSetCookies(direct304Headers, extraSetCookies)
        if (Buffer.byteLength(html, 'utf8') >= 1024) appendVaryAcceptEncoding(direct304Headers)
        res.writeHead(304, direct304Headers)
        res.end()
        return
      }
      delete outHeaders['content-length']
      var directBuf = Buffer.from(html, 'utf8')
      maybeGzip(req, directBuf, outHeaders, function (payload) {
        if (res.writableEnded || res.destroyed || res.headersSent) return
        try {
          res.writeHead(statusCode, outHeaders)
          res.end(payload)
        } catch (e) { try { res.end() } catch (e2) {} }
      })
    }
    upRes.on('data', function (chunk) {
      if (done) { return }
      size += chunk.length
      chunks.push(chunk)
      if (size > HTML_BUFFER_MAX) {
        // Too big to buffer: pass through untouched (no injection, no corruption).
        done = true
        try { res.writeHead(upRes.statusCode || 502, outHeaders); for (var i = 0; i < chunks.length; i++) res.write(chunks[i]) } catch (e) {}
        upRes.pipe(res)
      }
    })
    upRes.on('end', function () {
      if (done) return
      done = true
      try {
        var lang = langOf(req)
        var statusCode = upRes.statusCode || 502
        var pathContext = bootPathContextFromReq(req)
        var rawBufIn = Buffer.concat(chunks)
        if (!cacheableUpstream) {
          var directManifestHref = (device && device.role !== 'desktop-client' && kind !== 'desktop')
            ? ('/pwa/manifest.json?handoff=' + encodeURIComponent(issueInstallHandoff(device)))
            : ''
          var directHtml = injectHtml(rawBufIn.toString('utf8'), kind, lang, directManifestHref, pathContext, viaGateway)
          finishRenderedHtml(statusCode, directHtml, pwaBootDigest(lang, viaGateway))
          return
        }
        var prepared = prepareHtmlInjection(rawBufIn, kind, lang, viaGateway)
        if (prepared.needsPostValidation) {
          var fallbackManifestHref = (device && device.role !== 'desktop-client' && kind !== 'desktop')
            ? ('/pwa/manifest.json?handoff=' + encodeURIComponent(issueInstallHandoff(device)))
            : ''
          var fallbackHtml = prepared.render(fallbackManifestHref, pathContext)
          finishRenderedHtml(statusCode, fallbackHtml, prepared.pwaDigest)
          return
        }
        var etag = prepared.etag
        if (statusCode === 200 && etag) outHeaders['etag'] = etag
        if (etag && statusCode === 200 && (req.method === 'GET' || req.method === 'HEAD') &&
            String(req.headers['x-dsh-sw-revalidate'] || '') === '1' &&
            ifNoneMatchMatches(req.headers['if-none-match'], etag)) {
          delete outHeaders['content-length']
          delete outHeaders['content-encoding']
          var notModifiedHeaders = sanitizeOutHeaders(req, { 'Cache-Control': 'no-store', 'ETag': etag })
          var upstreamVary = outHeaders.vary !== undefined ? outHeaders.vary : outHeaders.Vary
          if (upstreamVary !== undefined) notModifiedHeaders['Vary'] = String(upstreamVary)
          appendSetCookies(notModifiedHeaders, extraSetCookies)
          var varyForGzip = prepared.minInjectedBytes >= 1024
          if (!varyForGzip) {
            var estBytes = Buffer.byteLength(prepared.render('', pathContext), 'utf8')
            if (device && device.role !== 'desktop-client' && kind !== 'desktop') estBytes += 41
            varyForGzip = estBytes >= 1024
          }
          if (varyForGzip) appendVaryAcceptEncoding(notModifiedHeaders)
          res.writeHead(304, notModifiedHeaders)
          res.end()
          return
        }
        var manifestHref = (device && device.role !== 'desktop-client' && kind !== 'desktop')
          ? ('/pwa/manifest.json?handoff=' + encodeURIComponent(issueInstallHandoff(device)))
          : ''
        var html = prepared.render(manifestHref, pathContext)
        delete outHeaders['content-length']
        var rawBuf = Buffer.from(html, 'utf8')
        maybeGzip(req, rawBuf, outHeaders, function (payload) {
          if (res.writableEnded || res.destroyed || res.headersSent) return
          try {
            res.writeHead(statusCode, outHeaders)
            res.end(payload)
          } catch (e) { try { res.end() } catch (e2) {} }
        })
      } catch (e) { try { res.end() } catch (e2) {} }
    })
    upRes.on('error', function () { if (!done) { done = true; try { res.end() } catch (e) {} } })
    return
  }
  try { res.writeHead(upRes.statusCode || 502, outHeaders) } catch (e) {}
  // Push the response headers out NOW, not with the first body
  // byte — an NDJSON relay stream answers 200 while its body may stay idle
  // for a whole heartbeat (default 15s), and a client whose header-phase
  // timeout is just as long would judge the link dead before the first
  // ping ever arrived.
  if (typeof res.flushHeaders === 'function') res.flushHeaders()
  upRes.on('error', function () {
    try {
      if (!res.headersSent) {
        res.writeHead(502, sanitizeOutHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }))
        res.end('Bad Gateway')
      } else {
        res.destroy()
      }
    } catch (e) {}
  })
  upRes.on('aborted', function () {
    try {
      if (!res.headersSent) {
        res.writeHead(502, sanitizeOutHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }))
        res.end('Bad Gateway')
      } else {
        res.destroy()
      }
    } catch (e) {}
  })
  upRes.on('close', function () {
    if (!upRes.complete && !res.writableEnded) {
      try { res.destroy() } catch (e) {}
    }
  })
  upRes.pipe(res)
}

// DSH retires old batch revisions on upgrade. A previously installed worker
// can still return HTML pointing at that synchronous script. Its inline error
// handler can then block the event loop before the worker finishes updating.
const BOOTSTRAP_PATH = /^\/plugins\/\?\?@deepseek-ai\/dsh-client-modules\/client\.js&rev=([a-f0-9]{8,64})$/i
function bootstrapRevisionFromHtml(html) {
  var revision = null
  eachHtmlTag(html, function (tagName, attrs) {
    if (revision !== null || tagName !== 'script') return
    var src = decodeHtmlAttr(readHtmlAttr(attrs, 'src'))
    var match = /^(?:\.?\/)?plugins\/\?\?@deepseek-ai\/dsh-client-modules\/client\.js&rev=([a-f0-9]{8,64})$/i.exec(src)
    if (match && match[1]) revision = match[1]
  })
  return revision
}
function checkBootstrapRevision(client, device, cookie, revision, done) {
  // Verify the currently published script before retiring anything. A real
  // 404 on the current build, auth failure or outage must stay visible.
  var headers = cleanHeaders({ headers: { accept: 'text/html' }, url: '/' }, client.ip, device)
  var authCookie = stripGatewayCookie(cookie)
  if (authCookie) headers.cookie = authCookie
  var settled = false
  function finish(changed) {
    if (settled) return
    settled = true
    done(changed)
  }
  var probe = upstreamRequest({ host: TARGET_HOST, port: TARGET_PORT, method: 'GET', path: '/', headers: headers }, function (page) {
    page.on('error', function () { finish(false) })
    if (page.statusCode !== 200 || !/^text\/html\b/i.test(page.headers['content-type'] || '')) {
      page.resume()
      finish(false)
      return
    }
    var chunks = [], size = 0
    page.on('data', function (chunk) {
      size += chunk.length
      if (size > HTML_BUFFER_MAX) { page.destroy(); finish(false); return }
      chunks.push(chunk)
    })
    page.on('end', function () {
      var html = Buffer.concat(chunks).toString('utf8')
      var currentRevision = bootstrapRevisionFromHtml(html)
      finish(Boolean(currentRevision && currentRevision !== revision && SPA_ROOT_RE.test(html)))
    })
  })
  probe.setTimeout(3000, function () { probe.destroy(); finish(false) })
  probe.on('error', function () { finish(false) })
  probe.end()
}

function forwardRequest(req, res, client, device) {
  // CP4: while this response is being served, the client socket counts as the
  // device's — a revoke / revoke-all / set-role mid-stream destroys it here.
  // Both end events carry the unregister; the flag keeps the second no-op.
  var tracked = trackDeviceRequest(req, res, device)
  var reqPathname = String(req.url || '/').split('?')[0]
  if ((req.method === 'GET' || req.method === 'HEAD') && reqPathname === '/plugins/' &&
      String(req.url || '').indexOf('/plugins/??') === 0) {
    handlePluginComboRequest(req, res, client, device, function () {
      forwardRequestUpstream(req, res, client, device)
    }, tracked.signal)
    return
  }
  forwardRequestUpstream(req, res, client, device)
}

function forwardRequestUpstream(req, res, client, device) {
  var headers = cleanHeaders(req, client.ip, device, client)
  var pathname = String(req.url || '/').split('?')[0]
  if (pathname === RELAY_PREFIX + 'v1/upload') {
    try { if (req.socket && typeof req.socket.setTimeout === 'function') req.socket.setTimeout(900000) } catch (e) {}
    try { if (typeof req.setTimeout === 'function') req.setTimeout(900000) } catch (e) {}
  }
  function attachUpstreamErrorAndClose(upReq) {
    req.on('error', function () { try { upReq.destroy() } catch (e) {} try { res.destroy() } catch (e) {} })
    upReq.on('error', function () {
      try {
        if (!res.headersSent) {
          res.writeHead(502, sanitizeOutHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }))
          res.end('Bad Gateway')
        } else {
          res.destroy()
        }
      } catch (e) {}
    })
    res.on('close', function () { try { upReq.destroy() } catch (e) {} })
  }
  function handleSwReval401(upRes) {
    try { upRes.resume() } catch (e) {}
    resolveUpstreamAuth(client, req.headers.cookie, true, function (fresh) {
      if (res.writableEnded || res.destroyed) return
      if (!fresh) {
        pushPwaDiag('server', 'sw-reval-exchange-fail', '')
        try {
          res.writeHead(503, sanitizeOutHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }))
          res.end('Service Unavailable')
        } catch (e) {}
        return
      }
      pushPwaDiag('server', 'sw-reval-exchange-ok', '')
      var retryHeaders = cleanHeaders(req, client.ip, device, client)
      retryHeaders['cookie'] = mergeFreshAuthCookie(req.headers.cookie, fresh.cookiePair)
      var retrySetCookies = normalizeUpstreamSetCookies(fresh.setCookies, client.https === true)
      var retryReq = upstreamRequest({ host: TARGET_HOST, port: TARGET_PORT, method: req.method, path: req.url, headers: retryHeaders }, function (upRes2) {
        var sc2 = upRes2.statusCode || 0
        if (sc2 < 200 || sc2 >= 300) {
          try { upRes2.resume() } catch (e) {}
          try {
            if (!res.headersSent) {
              res.writeHead(503, sanitizeOutHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }))
              res.end('Service Unavailable')
            }
          } catch (e) {}
          return
        }
        sendUpstreamResponse(req, res, device, upRes2, retrySetCookies)
      })
      attachUpstreamErrorAndClose(retryReq)
      retryReq.end()
    })
  }
  function openUpstream(activeHeaders, extraSetCookies) {
    var upstream = upstreamRequest({ host: TARGET_HOST, port: TARGET_PORT, method: req.method, path: req.url, headers: activeHeaders }, function (upRes) {
      var stale = upRes.statusCode === 404 && req.method === 'GET' && device && device.role === 'web' &&
        device.kind !== 'desktop' && BOOTSTRAP_PATH.exec(req.url)
      if (stale) {
        upRes.on('error', function () { if (!res.writableEnded) res.destroy() })
        checkBootstrapRevision(client, device, activeHeaders.cookie, stale[1], function (changed) {
          if (res.destroyed || res.writableEnded) { upRes.resume(); return }
          if (!changed) { sendUpstreamResponse(req, res, device, upRes, extraSetCookies); return }
          upRes.resume()
          pushPwaDiag('server', 'bootstrap-retired', '404')
          // Never serve a newer bundle under an older content URL. Vary: *
          // also prevents legacy cache-first workers from storing this signal.
          var out = { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'Vary': '*' }
          appendSetCookies(out, extraSetCookies)
          res.writeHead(200, sanitizeOutHeaders(req, out))
          res.end('(function(){var s=document.currentScript;if(!s||window.top!==window||new URL(s.src).origin!==location.origin)return;' +
            'if(location.pathname!=="/"&&location.pathname!=="/lan-gate/pwa-handoff")return;' +
            'if(new URLSearchParams(location.search).has("__dsh_pwa_retry")||matchMedia("(min-width: 1024px)").matches)return;' +
            'window.stop();location.replace("/?__dsh_pwa_retry=1")})()')
        })
        return
      }
      // 0.1.2 browser auth: an HTML navigation that upstream 401s is either
      // exchanged for a cookie (first try) or, when the retry marker says we
      // already tried, answered with the tap-through page — never a 401 body
      // handed to a phone that cannot act on it, and never a second redirect.
      // Desktop-client devices are excluded: the exchange mints a BROWSER
      // session cookie, which is exactly what the relay gate exists to keep
      // from a desktop client — its upstream 401s pass through untouched.
      if (UPSTREAM_TOKEN !== null && upRes.statusCode === 401 && isHtmlNavigation(req) && !(device && device.role === 'desktop-client')) {
        if (String(req.headers['x-dsh-sw-revalidate'] || '') === '1') {
          handleSwReval401(upRes)
          return
        }
        if (hasAuthRetry(req.url)) { serveTapThrough(req, res, upRes); return }
        attemptAuthExchange(req, res, client, upRes)
        return
      }
      sendUpstreamResponse(req, res, device, upRes, extraSetCookies)
    })
    attachUpstreamErrorAndClose(upstream)
    req.pipe(upstream)
  }
  var rawCookie = req.headers.cookie
  // A paired icon launch can carry the desktop cookie in the first HTML
  // response. Keep the normal redirect handshake for external links.
  var pairedHome = req.url === '/' && isHtmlNavigation(req) && device && device.kind !== 'desktop' &&
    !req.headers['x-dsh-sw-revalidate'] && !req.headers.origin &&
    (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'none' || req.headers['sec-fetch-site'] === 'same-origin')
  var shouldPreRefresh = UPSTREAM_TOKEN !== null && device && device.role === 'web' && !hasFreshUpstreamAuthCookie(rawCookie) &&
    (pairedHome || (!isHtmlNavigation(req) &&
      (hasAnyDshAuthCookie(rawCookie) || pathname.indexOf('/plugins/') === 0 || pathname.indexOf('/api/') === 0 ||
        isFileTransferPathname(pathname))))
  if (shouldPreRefresh) {
    if (typeof req.pause === 'function') req.pause()
    resolveUpstreamAuth(client, rawCookie, false, function (fresh) {
      if (res.writableEnded || res.destroyed) return
      var activeHeaders = headers
      var extraSetCookies = null
      if (fresh) {
        activeHeaders = Object.assign({}, headers)
        activeHeaders['cookie'] = mergeFreshAuthCookie(rawCookie, fresh.cookiePair)
        extraSetCookies = normalizeUpstreamSetCookies(fresh.setCookies, client.https === true)
        pushPwaDiag('server', 'roadb-http-refresh', pathname.slice(0, 40))
      }
      if (typeof req.resume === 'function') req.resume()
      openUpstream(activeHeaders, extraSetCookies)
    })
    return
  }
  openUpstream(headers, null)
}

// ---- server ----------------------------------------------------------------
var lastSeenDirty = false
function touchDevice(device) { device.lastSeen = Date.now(); lastSeenDirty = true } // persisted by sweep + shutdown

// CP4 (CSRF): loopback socket + loopback Host still admits whatever a WEBPAGE
// sends — a cross-site form/no-cors POST needs no preflight, and DNS
// rebinding aside, any site can reach http://127.0.0.1:<port>. The host
// plugin's own backend (admin-routes callGateway) and dsh-push.mjs talk to
// these paths with hand-built requests: no Origin, JSON bodies only. So the
// local-only surface refuses both browser tells: ANY Origin header (403 —
// even a same-origin-looking one; real local callers send none), and any
// body that is not application/json (415 — the text/plain simple-request
// shape). GETs without bodies and body-less POSTs are untouched.
function localOnlyBlocked(req, res) {
  if (req.headers.origin !== undefined) { json(req, res, 403, { ok: false }); return true }
  var cl = req.headers['content-length']
  var hasBody = (cl !== undefined && Number(cl) > 0) || req.headers['transfer-encoding'] !== undefined
  if (hasBody) {
    var media = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
    if (media !== 'application/json') { json(req, res, 415, { ok: false }); return true }
  }
  return false
}

function vapidRouteSecretOk(req) {
  if (!RELAY_SECRET) return true
  var supplied = String(req.headers['x-lan-gate-relay-secret'] || '')
  var expected = RELAY_SECRET
  var a = Buffer.from(supplied)
  var b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function handleHttpRequest(req, res) {
  var client = resolveClient(req)
  var isHostedIngress = Boolean(client.hosted)
  // Direct (non-proxied) connections from a public IP are refused outright:
  // plain HTTP on 0.0.0.0:3088 is for loopback, LAN (RFC1918), and Tailscale
  // (100.64.0.0/10) only — public internet traffic must enter through a
  // TLS-terminating reverse proxy or tunnel (which connects from loopback or
  // a configured trustedProxy).
  if (!client.viaProxy && !isPrivateOrLoopbackIp(client.ip)) {
    json(req, res, 403, { ok: false, reason: 'public-direct-forbidden' })
    return
  }
  var pathname = String(req.url || '/').split('?')[0]
  if (isHostedIngress && isHostedForbiddenPath(req.url)) {
    json(req, res, 403, { ok: false, reason: 'hosted-forbidden' })
    return
  }
  var local = isLocalDirect(req, client)
  var device = local ? undefined : deviceForReq(req)
  if (device && device.role === 'web') tracePwaLaunch(req, res, pathname)
  // Rate limiting protects the unauthenticated surface (pairing page/claim).
  // Local users and paired devices are exempt — the DSH SPA fires dozens of
  // requests per page load; their guardrail is the token + revocation.
  if (!local && !device && overRate(client.ip)) { sendHtml(req, res, 429, rateLimitPage(langOf(req)), { 'Retry-After': '60' }); return }

  // Local-only surface: admin UI, admin API, pairing-code generation, push trigger.
  // The localOnlyBlocked refusals answer themselves (403 Origin / 415 body).
  if (pathname === '/lan-gate/status') { if (!local) { json(req, res, 403, { ok: false }); return } if (localOnlyBlocked(req, res)) return; statusHandler(req, res); return }
  if (pathname === '/lan-gate/action') { if (!local) { json(req, res, 403, { ok: false }); return } if (localOnlyBlocked(req, res)) return; actionHandler(req, res); return }
  if (pathname === '/lan-gate/admin') { if (!local) { json(req, res, 403, { ok: false }); return } if (localOnlyBlocked(req, res)) return; sendHtml(req, res, 200, adminPage(langOf(req))); return }
  if (pathname === '/lan-gate/vapid-subject') {
    if (!local) { json(req, res, 403, { ok: false }); return }
    if (req.headers['x-zen-remote-via'] !== undefined) { json(req, res, 403, { ok: false, reason: 'via-gateway' }); return }
    if (localOnlyBlocked(req, res)) return
    if (!vapidRouteSecretOk(req)) { json(req, res, 403, { ok: false, reason: 'forbidden' }); return }
    if (req.method !== 'POST') { json(req, res, 405, { ok: false, reason: 'post-only' }); return }
    readJsonBody(req, 4096, function (body, bodyErr) {
      if (bodyErrorResponse(req, res, bodyErr)) return
      if (!body) { json(req, res, 400, { ok: false, reason: 'bad-request' }); return }
      var result
      if (body.clearOAuth === true) {
        result = resetOAuthVapidSubject()
      } else if (typeof body.vapidSubject === 'string') {
        result = applyVapidSubject(body.vapidSubject, body.source === 'oauth-auto' ? 'oauth-auto' : 'hosted-fallback')
      } else {
        json(req, res, 400, { ok: false, reason: 'bad-request' }); return
      }
      if (!result.ok) {
        json(req, res, 500, { ok: false, changed: false, reason: 'vapid-apply-failed', vapidSubject: VAPID_SUBJECT, vapidSubjectStatus: vapidSubjectStatus() })
        return
      }
      json(req, res, 200, { ok: true, changed: result.changed, vapidSubject: VAPID_SUBJECT, vapidSubjectStatus: vapidSubjectStatus() })
    })
    return
  }
  if (pathname === '/lan-gate/hosted/preapproved-ticket') {
    if (!local) { json(req, res, 403, { ok: false }); return }
    if (localOnlyBlocked(req, res)) return
    if (req.method !== 'POST') { json(req, res, 405, { ok: false, reason: 'post-only' }); return }
    readJsonBody(req, 4096, function (body, bodyErr) {
      if (bodyErrorResponse(req, res, bodyErr)) return
      if (body === null && Number(req.headers['content-length'] || 0) > 0) { json(req, res, 400, { ok: false }); return }
      var expectedNetworkId = body && typeof body.networkId === 'string' ? body.networkId.trim() : ''
      var expectedRouteId = body && typeof body.routeId === 'string' ? body.routeId.trim() : ''
      if (!isHostedReady()) {
        json(req, res, 409, { ok: false, reason: 'hosted-not-ready', networkId: HOSTED_NETWORK_ID || null, routeId: HOSTED_ROUTE_ID || null })
        return
      }
      if (expectedNetworkId && HOSTED_NETWORK_ID !== expectedNetworkId) {
        json(req, res, 409, { ok: false, reason: 'network-mismatch', networkId: HOSTED_NETWORK_ID || null, routeId: HOSTED_ROUTE_ID || null })
        return
      }
      if (expectedRouteId && HOSTED_ROUTE_ID !== expectedRouteId) {
        json(req, res, 409, { ok: false, reason: 'route-mismatch', networkId: HOSTED_NETWORK_ID || null, routeId: HOSTED_ROUTE_ID || null })
        return
      }
      var now = Date.now()
      hostedTickets.forEach(function (v, k) { if (v.expiresAt <= now) hostedTickets.delete(k) })
      if (hostedTickets.size >= 50) {
        var firstT = hostedTickets.keys().next().value
        if (firstT) hostedTickets.delete(firstT)
      }
      var ticket = crypto.randomBytes(24).toString('hex')
      var expiresAt = now + HOSTED_TICKET_TTL_MS
      hostedTickets.set(ticket, { createdAt: now, expiresAt: expiresAt, name: sanitizeDeviceName(body && body.name) || '' })
      var base = hostedUrlBase()
      var loginUrl = base ? (base + '/lan-gate/hosted/redeem?ticket=' + encodeURIComponent(ticket)) : null
      json(req, res, 200, {
        ok: true,
        ticket: ticket,
        expiresAt: expiresAt,
        networkId: HOSTED_NETWORK_ID || null,
        routeId: HOSTED_ROUTE_ID || null,
        fqdn: HOSTED_FQDN || null,
        publicUrl: base,
        loginUrl: loginUrl
      })
    })
    return
  }
  if (pathname === '/lan-gate/hosted/reload-cert') {
    if (!local) { json(req, res, 403, { ok: false }); return }
    if (localOnlyBlocked(req, res)) return
    if (req.method !== 'POST') { json(req, res, 405, { ok: false, reason: 'post-only' }); return }
    readJsonBody(req, 65536, function (body, bodyErr) {
      if (bodyErrorResponse(req, res, bodyErr)) return
      if (!body) { json(req, res, 400, { ok: false, reason: 'bad-request' }); return }
      if (body.clear === true) {
        var clearVapid = clearHostedVapidSubject()
        if (!clearVapid.ok) {
          json(req, res, 500, { ok: false, reason: 'vapid-apply-failed', vapidSubjectStatus: vapidSubjectStatus() })
          return
        }
        HOSTED_NETWORK_ID = ''
        HOSTED_ROUTE_ID = ''
        HOSTED_FQDN = ''
        HOSTED_PUBLIC_URL = ''
        HOSTED_STATUS_URL = ''
        HOSTED_STUN_SERVERS = []
        HOSTED_ICE_SERVERS = []
        hostedSecureCtx = null
        hostedTickets.clear()
        hostedPendingApprovals.clear()
        invalidateHtmlInjectCaches()
        json(req, res, 200, { ok: true, cleared: true, mode: HOSTED_MODE, certLoaded: false, ready: false, networkId: null, routeId: null, fqdn: null, publicUrl: null, vapidSubjectStatus: vapidSubjectStatus() })
        return
      }
      var prevNetworkId = HOSTED_NETWORK_ID
      var prevRouteId = HOSTED_ROUTE_ID
      var nextNetworkId = typeof body.networkId === 'string' ? body.networkId.trim() : ''
      var nextMode = body.mode === 'gateway-tls' ? 'gateway-tls' : 'tls-passthrough'
      var nextRouteId = HOSTED_ROUTE_ID
      var nextFqdn = HOSTED_FQDN
      var nextPublicUrl = HOSTED_PUBLIC_URL
      var nextSecureCtx = hostedSecureCtx
      if (nextMode === 'gateway-tls') {
        if (typeof body.routeId !== 'string' || !body.routeId || typeof body.fqdn !== 'string' || !body.fqdn) {
          json(req, res, 400, { ok: false, reason: 'missing-route-or-fqdn' }); return
        }
        nextSecureCtx = null
        nextRouteId = body.routeId
        nextFqdn = body.fqdn
        nextPublicUrl = typeof body.publicUrl === 'string' && body.publicUrl.trim() ? body.publicUrl.trim().replace(/\/+$/, '') : ('https://' + body.fqdn)
      } else {
        var keyPem = typeof body.keyPem === 'string' ? body.keyPem : ''
        var certPem = typeof body.certPem === 'string' ? body.certPem : ''
        if (!keyPem && typeof body.keyPath === 'string') { try { keyPem = fs.readFileSync(body.keyPath, 'utf8') } catch (e) {} }
        if (!certPem && typeof body.certPath === 'string') { try { certPem = fs.readFileSync(body.certPath, 'utf8') } catch (e) {} }
        if (!keyPem || !certPem) { json(req, res, 400, { ok: false, reason: 'missing-cert-or-key' }); return }
        try {
          nextSecureCtx = tls.createSecureContext({ key: keyPem, cert: certPem })
        } catch (e) {
          json(req, res, 400, { ok: false, reason: 'invalid-cert' })
          return
        }
        nextPublicUrl = typeof body.publicUrl === 'string' && body.publicUrl.trim() ? body.publicUrl.trim().replace(/\/+$/, '') : ''
        if (typeof body.routeId === 'string') nextRouteId = body.routeId
        if (typeof body.fqdn === 'string') nextFqdn = body.fqdn
      }
      var routeChanged = (prevNetworkId && prevNetworkId !== nextNetworkId) || (prevRouteId && prevRouteId !== nextRouteId)
      var nextHostedVapid = typeof body.vapidSubject === 'string' ? body.vapidSubject.trim() : ''
      var nextHostedVapidValue = nextHostedVapid !== '' && isRoutableVapidSubject(nextHostedVapid) ? nextHostedVapid : ''
      if (routeChanged || nextHostedVapidValue !== HOSTED_VAPID_FALLBACK) {
        var vapidCommit = commitVapidSubject(OAUTH_VAPID_SUBJECT, nextHostedVapidValue)
        if (!vapidCommit.ok) {
          json(req, res, 500, { ok: false, reason: 'vapid-apply-failed', vapidSubjectStatus: vapidSubjectStatus() })
          return
        }
      }
      HOSTED_MODE = nextMode
      hostedSecureCtx = nextSecureCtx
      HOSTED_ROUTE_ID = nextRouteId
      HOSTED_FQDN = nextFqdn
      HOSTED_PUBLIC_URL = nextPublicUrl
      HOSTED_NETWORK_ID = nextNetworkId
      if (routeChanged) hostedTickets.clear()
      if (typeof body.statusUrl === 'string') HOSTED_STATUS_URL = body.statusUrl
      if (Array.isArray(body.stunServers)) HOSTED_STUN_SERVERS = sanitizeHostedStunServers(body.stunServers)
      if (Array.isArray(body.iceServers)) HOSTED_ICE_SERVERS = sanitizeHostedIceServers(body.iceServers)
      if (typeof body.grantVerifyUrl === 'string') HOSTED_GRANT_VERIFY_URL = body.grantVerifyUrl
      if (typeof body.autoApproveSameAccount === 'boolean') HOSTED_AUTO_APPROVE_SAME_ACCOUNT = body.autoApproveSameAccount
      invalidateHtmlInjectCaches()
      var ready = isHostedReady()
      json(req, res, 200, { ok: true, mode: HOSTED_MODE, certLoaded: hostedSecureCtx !== null, ready: ready, networkId: HOSTED_NETWORK_ID || null, routeId: HOSTED_ROUTE_ID || null, fqdn: HOSTED_FQDN || null, publicUrl: hostedUrlBase(), vapidSubjectStatus: vapidSubjectStatus() })
    })
    return
  }
  if (pathname === '/lan-gate/pair') {
    if (!local) { json(req, res, 403, { ok: false }); return }
    if (localOnlyBlocked(req, res)) return
    if (req.method !== 'POST') { json(req, res, 405, { ok: false }); return }
    // Body {"role":"desktop-client"} mints a desktop code; absent/unparseable
    // body (or role) means the classic web code.
    readJsonBody(req, 4096, function (body, bodyErr) {
      if (bodyErrorResponse(req, res, bodyErr)) return
      var wantRole = body && body.role === 'desktop-client' ? 'desktop-client' : 'web'
      if (wantRole === 'desktop-client') {
        // Explicit desktop-client mint replaces any earlier web slot unless
        // paired together below, preserving single-mint role-mismatch semantics.
        pairings.web = null
        var dp = newPairingCode('desktop-client')
        json(req, res, 200, { ok: true, code: dp.code, expiresAt: dp.expiresAt, role: dp.role })
        return
      }
      var p = newPairingCode('web')
      var desk = newPairingCode('desktop-client')
      while (desk.code === p.code) desk = newPairingCode('desktop-client')
      pairing = p
      json(req, res, 200, { ok: true, code: p.code, desktopCode: desk.code, expiresAt: p.expiresAt, role: p.role })
    })
    return
  }

  if (pathname === '/lan-gate/hosted/redeem') { hostedRedeemHandler(req, res, client); return }
  if (pathname === '/lan-gate/hosted/redeem/poll') { hostedRedeemPollHandler(req, res, client); return }
  if (pathname === '/lan-gate/pwa-handoff') { pwaHandoffHandler(req, res, client, local, device); return }
  if (pathname === '/lan-gate/pair/claim') { pairClaim(req, res, client, 'web'); return } // browser pairing page, reachable by anyone, guarded by code + lockout
  if (pathname === '/lan-gate/pair/claim-desktop') { pairClaim(req, res, client, 'desktop-client'); return } // desktop client pairing, same guards, token in the body
  if (pathname === '/pwa/push/send') { if (!local) { json(req, res, 403, { ok: false }); return } if (localOnlyBlocked(req, res)) return; pushSendHandler(req, res); return }

  // The web-app manifest and its icons must be readable WITHOUT the device
  // cookie: browsers fetch the manifest (and every icon it lists)
  // credential-less by spec, so behind the pairing wall Chrome silently got
  // the 401 pairing page instead — no install prompt, and the install name
  // fell back to the upstream <title> ("DeepSeek Harness"). These files carry
  // no user data. Everything else under /pwa/ stays behind the wall.
  if (pathname === '/robots.txt' && (req.method === 'GET' || req.method === 'HEAD')) {
    drainThen(req, res, function () {
      var body = 'User-agent: *\nDisallow: /\n'
      res.writeHead(200, sanitizeOutHeaders(req, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(body)),
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        'X-Robots-Tag': 'noindex, nofollow'
      }))
      res.end(req.method === 'HEAD' ? undefined : body)
    })
    return
  }
  if (pathname === '/pwa/manifest.json') { if (serveManifest(req, res)) return }
  if (pathname.indexOf('/pwa/icons/') === 0) { if (servePwaAsset(req, res)) return }

  // T71: the gate pages' DSH logo, proxied from the upstream's own favicon
  // files — open to any visitor, BEFORE the pairing wall (the pairing page
  // needs it), and the fixed-path allowlist is all that ever reaches upstream.
  if (serveLogo(req, res, pathname)) return

  // T59: the device-name sync endpoint — THIS gateway answers it itself and
  // it is NEVER forwarded: a desktop-client device renames ITS OWN record
  // (the caller is the device, identified by its Bearer token; there is no
  // id in the body to forge). Everything else — web devices, the local user,
  // unpaired callers — is refused. A client-supplied name header was already
  // dropped by cleanHeaders, and this branch never reaches it anyway.
  if (pathname === RELAY_PREFIX + 'v1/device/name') {
    if (!device || device.role !== 'desktop-client') { json(req, res, 403, { ok: false, reason: 'desktop-client-only' }); return }
    if (req.method !== 'POST') { json(req, res, 405, { ok: false, reason: 'post-only' }); return }
    readJsonBody(req, 4096, function (body, bodyErr) {
      if (bodyErrorResponse(req, res, bodyErr)) return
      if (!body) { json(req, res, 400, { ok: false, reason: 'bad-request' }); return }
      // Sanitized (trimmed, 40 WHOLE characters, lone surrogates
      // replaced) — a raw "\ud800" no longer passes; empty after the trim
      // is a refusal.
      var name = sanitizeDeviceName(body.name)
      if (name === '') { json(req, res, 400, { ok: false, reason: 'bad-name' }); return }
      // An identical name is the sync's own echo — do not rewrite
      // the file for it; a real rename also counts as the device being seen.
      if (device.name !== name) { device.name = name; saveState() }
      touchDevice(device)
      json(req, res, 200, { ok: true, name: name })
    })
    return
  }

  if (pathname === '/lan-gate/plugin-delta') {
    if (!local && !device) { json(req, res, 401, { ok: false, reason: 'unpaired' }); return }
    var trackedDelta = trackDeviceRequest(req, res, device)
    pluginDeltaHandler(req, res, client, device, trackedDelta.signal)
    return
  }

  if (pathname === '/lan-gate/plugin-hashes') {
    if (!local && !device) { json(req, res, 401, { ok: false, reason: 'unpaired' }); return }
    var trackedHashes = trackDeviceRequest(req, res, device)
    pluginHashesHandler(req, res, client, device, trackedHashes.signal)
    return
  }

  if (local || device) {
    var reqMethod = String(req.method || 'GET').toUpperCase()
    var isPwaMutationPath = pathname === '/pwa/direct/signal' || pathname === '/pwa/push/subscribe' || pathname === '/pwa/push/toggle' || pathname === '/pwa/diag'
    if ((!SAFE_HTTP_METHODS[reqMethod] || isPwaMutationPath) && !isSameOriginRequest(req, client)) {
      json(req, res, 403, { ok: false, reason: 'cross-origin' })
      return
    }
    if (pathname === '/pwa/direct/ice') { directIceHandler(req, res, device); return }
    if (device) {
      touchDevice(device)
      // A desktop-client device is a relay client, not a browser: everything
      // outside the relay prefix is refused before any other branch (this
      // includes /pwa/push/subscribe — push is a web-device surface). The
      // gate is normalization-aware: dot segments, %-encoded dots and
      // backslashes may not smuggle a path past the prefix.
      if (device.role === 'desktop-client' && !relayPathOk(req.url)) { json(req, res, 403, { ok: false, reason: 'relay-only' }); return }
      if (pathname === '/pwa/direct/signal') { directSignalHandler(req, res, client, device); return }
      if (pathname === '/pwa/diag') { pwaDiagHandler(req, res, device); return }
      if (pathname === '/pwa/push/subscribe') { pushSubscribeHandler(req, res, device); return }
      if (pathname === '/pwa/push/status') { pushStatusHandler(req, res, device); return }
      if (pathname === '/pwa/push/toggle') { pushToggleHandler(req, res, device); return }
    } else if (pathname === '/pwa/diag') {
      pwaDiagHandler(req, res, null)
      return
    } else if (pathname === '/pwa/push/status' || pathname === '/pwa/push/toggle') {
      json(req, res, 401, { ok: false, reason: 'device-required' })
      return
    }
    if (pathname.indexOf('/pwa/') === 0 && pathname.indexOf('/pwa/push/') !== 0) { if (servePwaAsset(req, res)) return }
    forwardRequest(req, res, client, device)
    return
  }

  // Unpaired remote: everything funnels into the pairing page.
  if (pathname.indexOf('/api/') === 0 || prefersJsonResponse(req)) { json(req, res, 401, { ok: false, reason: 'unpaired' }); return }
  if (isInAppWebViewUA(req.headers['user-agent'])) {
    sendWebViewEscapePage(req, res, client)
    return
  }
  sendHtml(req, res, 401, pairingPage(langOf(req)))
}

function handleUpgradeRequest(req, socket, head) {
  var client = resolveClient(req)
  if (!client.viaProxy && !isPrivateOrLoopbackIp(client.ip)) {
    try { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n') } catch (e) {}
    return
  }
  if (client.hosted && isHostedForbiddenPath(req.url, { isUpgrade: true })) {
    try { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n') } catch (e) {}
    return
  }
  var local = isLocalDirect(req, client)
  var device = local ? undefined : deviceForReq(req)
  if (!local && !device && overRate(client.ip)) { try { socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n') } catch (e) {} return }
  var ok = local || device !== undefined
  if (!ok) { try { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n') } catch (e) {} return }
  if (!isSameOriginRequest(req, client)) { try { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n') } catch (e) {} return }
  if (device) {
    touchDevice(device)
    // Same admission rule as HTTP: a desktop-client device may only open the
    // relay prefix (normalization-aware — see relayPathOk).
    if (device.role === 'desktop-client' && !relayPathOk(req.url)) { try { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n') } catch (e) {} return }
  }
  var headers = cleanHeaders(req, client.ip, device, client)
  headers['upgrade'] = req.headers['upgrade'] || 'websocket'
  headers['connection'] = 'Upgrade'
  // Role as it stood at admission — the recheck in the connect callback
  // compares against this snapshot, so a set-role landing mid-connect is
  // caught even though the device record itself is mutated in place.
  var admittedRole = device && device.role
  var socketBroken = false
  var upstream = null
  var onEarlySocketErr = function () { socketBroken = true; if (upstream) try { upstream.destroy() } catch (e) {} }
  socket.on('error', onEarlySocketErr)
  req.on('error', onEarlySocketErr)
  function connectUpstream() {
    if (socketBroken || socket.destroyed) return
    upstream = upstreamConnect(TARGET_PORT, TARGET_HOST, function () {
      if (socketBroken) { try { upstream.destroy() } catch (e) {} return }
      socket.off('error', onEarlySocketErr)
      req.off('error', onEarlySocketErr)
      var raw = req.method + ' ' + req.url + ' HTTP/1.1\r\n'
      for (var k in headers) { var v = headers[k]; if (Array.isArray(v)) { for (var i = 0; i < v.length; i++) raw += k + ': ' + v[i] + '\r\n' } else { raw += k + ': ' + v + '\r\n' } }
      raw += '\r\n'
      var kill = function () { try { socket.destroy() } catch (e) {} try { upstream.destroy() } catch (e) {} }
      socket.on('error', kill); upstream.on('error', kill); socket.on('close', kill); upstream.on('close', kill)
      if (device) {
        // The gates ran when the upgrade ARRIVED; a revoke or set-role landing
        // while the upstream connection was still opening would miss the
        // not-yet-registered socket. Re-check before registering: the token
        // must still resolve to this device, and the role must not have moved
        // since admission — any drift tears both ends down immediately.
        var live = tokenIndex.get(device.token)
        if (live !== device || live.role !== admittedRole) { kill(); return }
        // Tunnel is up: register it so revoke/set-role can tear it down, and
        // drop the registration again as soon as it closes.
        registerDeviceSocket(device.id, socket)
        var unregister = function () { var set = openSockets.get(device.id); if (set) { set.delete(socket); if (set.size === 0) openSockets.delete(device.id) } }
        socket.on('close', unregister); socket.on('error', unregister)
      }
      try { upstream.write(raw) } catch (e) {}
      if (head && head.length > 0) { try { upstream.write(head) } catch (e) {} }
      socket.pipe(upstream); upstream.pipe(socket)
    })
    upstream.on('error', function () { try { socket.destroy() } catch (e) {} })
  }
  var rawWsCookie = req.headers.cookie
  var shouldRefreshWs = UPSTREAM_TOKEN !== null && !(device && device.role === 'desktop-client') && !hasFreshUpstreamAuthCookie(rawWsCookie) &&
    ((device && device.role === 'web') || hasAnyDshAuthCookie(rawWsCookie))
  if (shouldRefreshWs) {
    resolveUpstreamAuth(client, rawWsCookie, false, function (fresh) {
      if (socketBroken || socket.destroyed) return
      if (fresh) {
        headers['cookie'] = mergeFreshAuthCookie(rawWsCookie, fresh.cookiePair)
        pushPwaDiag('server', 'ws-upgrade-refresh', '')
      }
      connectUpstream()
    })
    return
  }
  connectUpstream()
}

var server = http.createServer(handleHttpRequest)
server.on('upgrade', handleUpgradeRequest)

function verifyHostedPrefaceLine(line) {
  if (!HOSTED_SECRET) return null
  var parts = String(line || '').split(' ')
  if ((parts.length !== 5 && parts.length !== 7) || (parts[0] !== 'ZRH1' && parts[0] !== 'ZRH1P')) return null
  var transport = parts[0] === 'ZRH1P' ? 'plain-http' : 'tls'
  if (transport === 'plain-http' && HOSTED_MODE !== 'gateway-tls') return null
  var routeId = parts[1], gen = parts[2], clientIp = parts[3]
  if (!/^[a-z0-9_-]{4,64}$/i.test(routeId) || !/^\d+$/.test(gen)) return null
  var ingressRelayId = null
  var homeRelayId = null
  var signed
  var sigHex
  if (parts.length === 7) {
    var ingressToken = parts[4]
    var homeToken = parts[5]
    sigHex = parts[6]
    if (ingressToken !== '-' && !HOSTED_RELAY_ID_RE.test(ingressToken)) return null
    if (homeToken !== '-' && !HOSTED_RELAY_ID_RE.test(homeToken)) return null
    ingressRelayId = ingressToken === '-' ? null : ingressToken
    homeRelayId = homeToken === '-' ? null : homeToken
    signed = routeId + '|' + gen + '|' + clientIp + '|' + ingressToken + '|' + homeToken
  } else {
    sigHex = parts[4]
    signed = routeId + '|' + gen + '|' + clientIp
  }
  if (!/^[a-f0-9]{64}$/i.test(sigHex)) return null
  if (HOSTED_ROUTE_ID && routeId !== HOSTED_ROUTE_ID) return null
  var expected = crypto.createHmac('sha256', HOSTED_SECRET).update(signed).digest()
  var provided = Buffer.from(sigHex, 'hex')
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) return null
  return {
    routeId: routeId,
    generation: Number(gen),
    clientIp: clientIp,
    ingress: 'hosted',
    transport: transport,
    ingressRelayId: ingressRelayId,
    homeRelayId: homeRelayId
  }
}

var hostedTlsServer = null
var hostedPlainHttpServer = null
var hostedTcpServer = null
if (HOSTED_ENABLED) {
  hostedTlsServer = http2.createSecureServer({
    allowHTTP1: true,
    SNICallback: function (_servername, cb) {
      if (!hostedSecureCtx) { cb(new Error('hosted-cert-not-ready')); return }
      cb(null, hostedSecureCtx)
    }
  }, handleHttpRequest)
  hostedTlsServer.requestTimeout = 960000
  hostedTlsServer.on('upgrade', handleUpgradeRequest)
  hostedTlsServer.on('secureConnection', function (tlsSock) {
    if (tlsSock && tlsSock._parent && tlsSock._parent.__zrHostedMeta) {
      tlsSock.__zrHostedMeta = tlsSock._parent.__zrHostedMeta
    }
  })
  hostedTlsServer.on('error', function () {})
  hostedTlsServer.on('tlsClientError', function () {})
  hostedTlsServer.on('sessionError', function () {})

  hostedPlainHttpServer = http.createServer(handleHttpRequest)
  hostedPlainHttpServer.requestTimeout = 960000
  hostedPlainHttpServer.on('upgrade', handleUpgradeRequest)
  hostedPlainHttpServer.on('error', function (err) {
    console.error('[lan-gate] hosted plain-http error: ' + String(err && err.message ? err.message : err))
  })

  hostedTcpServer = net.createServer(function (sock) {
    if (hostedActiveConns.size >= HOSTED_MAX_CONNS) {
      try { sock.destroy() } catch (e) {}
      return
    }
    hostedActiveConns.add(sock)
    sock.once('close', function () { hostedActiveConns.delete(sock) })
    var buf = Buffer.alloc(0)
    var settled = false
    var prefaceTimer = setTimeout(function () {
      if (!settled) { settled = true; sock.off('data', onPrefaceData); try { sock.destroy() } catch (e) {} }
    }, 5000)
    if (typeof prefaceTimer.unref === 'function') prefaceTimer.unref()
    function failPreface() {
      settled = true
      clearTimeout(prefaceTimer)
      sock.off('data', onPrefaceData)
      try { sock.destroy() } catch (e) {}
    }
    function onPrefaceData(chunk) {
      if (settled) return
      buf = Buffer.concat([buf, chunk])
      if (buf.length > 512 && buf.indexOf(0x0a) < 0) { failPreface(); return }
      var nl = buf.indexOf(0x0a)
      if (nl < 0) return
      var line = buf.subarray(0, nl).toString('utf8').replace(/\r$/, '')
      var meta = verifyHostedPrefaceLine(line)
      if (!meta) { failPreface(); return }
      settled = true
      clearTimeout(prefaceTimer)
      sock.off('data', onPrefaceData)
      sock.pause()
      sock.__zrHostedMeta = meta
      var rest = buf.subarray(nl + 1)
      if (meta.transport === 'plain-http') {
        // Attach http.Server listeners on 'connection' before unshifting leftover bytes (Node 25 parser stall).
        hostedPlainHttpServer.emit('connection', sock)
        if (rest.length > 0) sock.unshift(rest)
        sock.resume()
      } else {
        if (rest.length > 0) sock.unshift(rest)
        hostedTlsServer.emit('connection', sock)
      }
    }
    sock.on('data', onPrefaceData)
    sock.on('error', function () { failPreface() })
  })
  hostedTcpServer.on('error', function (err) {
    console.error('[lan-gate] hosted listener error: ' + String(err && err.message ? err.message : err))
  })
  hostedTcpServer.listen(HOSTED_PORT, '127.0.0.1', function () {
    var b = hostedTcpServer.address()
    if (b && typeof b.port === 'number') HOSTED_BOUND_PORT = b.port
    writeRuntimePort(PROXY_PORT)
    console.log('[lan-gate] hosted TLS/H2 loopback listening on 127.0.0.1:' + HOSTED_BOUND_PORT + ' (maxConns=' + HOSTED_MAX_CONNS + ')')
  })
}

server.requestTimeout = 960000
server.on('clientError', function (e, socket) { try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n') } catch (e2) {} })

var maxPort = PROXY_PORT + 20
// T17b: a row reload (settings save touching a restart-required field) tells
// the OLD gateway child to exit and starts the new one immediately, so the
// configured port can still be held by the dying process for a moment.
// Jumping straight to port+1 on the first EADDRINUSE stranded the new child
// on a port nothing else targets — the admin API and push leg kept pointing
// at the configured port and could not connect. So: retry the SAME port
// every 200ms, up to 15 times (~3s), and only then fall back to the
// original +1 walk. The final port is always printed by the listening log.
var SAME_PORT_RETRIES = 15
var SAME_PORT_RETRY_MS = 200
var samePortTries = 0
server.on('error', function (err) {
  if (err && err.code === 'EADDRINUSE') {
    if (samePortTries < SAME_PORT_RETRIES) {
      samePortTries += 1
      // The line the port-retry test (and anyone reading the log) keys on:
      // proof the gateway really entered the same-port retry instead of
      // binding straight away.
      console.warn('[lan-gate] port ' + PROXY_PORT + ' busy, retrying (' + samePortTries + '/' + SAME_PORT_RETRIES + ')')
      setTimeout(function () { try { server.listen(PROXY_PORT, LISTEN_HOST) } catch (e2) { console.error('[lan-gate] listen failed: ' + String(e2 && e2.message || e2)); process.exit(1) } }, SAME_PORT_RETRY_MS)
      return
    }
    if (PROXY_PORT < maxPort) {
      PROXY_PORT += 1
      console.warn('[lan-gate] port still busy after ' + SAME_PORT_RETRIES + ' same-port retries, falling back to port ' + PROXY_PORT)
      try { server.listen(PROXY_PORT, LISTEN_HOST) } catch (e2) { console.error('[lan-gate] listen failed: ' + String(e2 && e2.message || e2)); process.exit(1) }
      return
    }
  }
  console.error('[lan-gate] server error: ' + String(err && err.message ? err.message : err)); process.exit(1)
})
server.listen(PROXY_PORT, LISTEN_HOST, function () {
  var bound = server.address()
  if (bound && typeof bound.port === 'number') PROXY_PORT = bound.port
  writeRuntimePort(PROXY_PORT)
  console.log('[lan-gate] listening on ' + LISTEN_HOST + ':' + PROXY_PORT + ' -> ' + TARGET_AUTHORITY + ' (pwa=on, auth=pairing)')
})

var sweep = setInterval(function () {
  var now = Date.now()
  rateMap.forEach(function (rate, ip) { if (now - rate.started >= 120000) rateMap.delete(ip) })
  pairFails.forEach(function (f, ip) {
    var unlocked = !f.lockedUntil || f.lockedUntil < now
    if (unlocked && now - (f.touched || 0) >= PAIR_LOCK_MS) pairFails.delete(ip)
  })
  if (pairing && pairing.expiresAt < now) pairing = null
  if (pairings.web && pairings.web.expiresAt < now) pairings.web = null
  if (pairings['desktop-client'] && pairings['desktop-client'].expiresAt < now) pairings['desktop-client'] = null
  hostedTickets.forEach(function (v, k) { if (v.expiresAt <= now) hostedTickets.delete(k) })
  hostedPendingApprovals.forEach(function (v, k) { if (v.expiresAt <= now) hostedPendingApprovals.delete(k) })
  if (lastSeenDirty) { lastSeenDirty = false; saveState() }
}, 3000)
function shutdown() { clearInterval(sweep); if (lastSeenDirty) saveState(); removeRuntimePort(); try { server.close() } catch (e) {} try { if (hostedTcpServer) hostedTcpServer.close() } catch (e) {} try { if (hostedTlsServer) hostedTlsServer.close() } catch (e) {} process.exit(0) }
function parentGone() { return checkParentGone({}) }
var parentCheck = setInterval(function () { if (parentGone()) { console.log('[lan-gate] parent process is gone, exiting'); shutdown() } }, Number(process.env.LAN_GATE_ORPHAN_CHECK_MS) || 5000)
if (typeof parentCheck.unref === 'function') parentCheck.unref()
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
console.log('[lan-gate] gateway starting on port ' + PROXY_PORT)
