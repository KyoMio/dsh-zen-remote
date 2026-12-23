/**
 * CU-2: the debug report's redactor (SPEC 方案 C). Pure functions — no DSH
 * imports, no I/O — that turn free text and addresses into shapes an issue
 * report can carry: absolute paths lose everything but their leaf, home
 * paths fold to `~`, virtual session ids keep only the server id and the
 * first 8 characters of the session id, long secret-shaped runs become
 * `<token>`, and URL hostnames degrade to their address class. The report
 * assembler (debug-report.ts) runs every string it emits through
 * {@link redactText}; the check script pins the truth table, including the
 * "an injected path/hostname/token can never be recovered from the output"
 * assertion.
 *
 * The passes are ordered so they cannot un-do each other: URLs are lifted
 * out first (pass 0, a sentinel in their place) and restored last in
 * degraded form, so no text-wide pass can merge a URL's port and path into
 * a token run; then virtual ids (a ≥32-char id would otherwise die as a
 * token run), the home fold BEFORE the token pass (a long home path is
 * itself a ≥32 run), the token pass, and the path passes (UNC, drive
 * letter, Unix). Path leaves never contain whitespace, and Unix paths must
 * start at a boundary (string start, whitespace, `(`, `~`) so relative
 * paths and `a/b`-style words stay untouched.
 *
 * Deliberately ZERO relative imports: the check script imports this file
 * straight off src/ under Node's strip-only type stripping (the same seam
 * test/remote-drop.test.mjs uses for client-data/remote-drop.ts), and a
 * `.js` specifier cannot resolve there. The address-class predicate below
 * therefore restates the pairing normalizer's private-network ranges; the
 * two are pinned against each other by a lib-level test in
 * test/client-routes.test.cjs so they cannot drift apart silently.
 */
/** The address classes {@link serverUrlShape} reports. Deliberately coarse:
 * enough to triage "can the two machines even see each other", never the
 * hostname itself. */
export type ServerUrlClass = 'loopback' | 'lan-ip' | 'public-ip' | 'domain'

const TOKEN_PLACEHOLDER = '<token>'

function isLanAddress(host: string): boolean {
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4 !== null) {
    const a = Number(ipv4[1])
    const b = Number(ipv4[2])
    if (a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  const firstGroup = /^([0-9a-fA-F]{1,4}):/u.exec(host)
  if (firstGroup !== null) {
    const first = parseInt(firstGroup[1], 16)
    return (first >= 0xfc00 && first <= 0xfdff) || (first >= 0xfe80 && first <= 0xfebf)
  }
  return false
}

/** Which class one hostname belongs to. Loopback first (it is also in the
 * private ranges — order matters), then the remaining private ranges as
 * `lan-ip`, then numeric literals as public addresses, everything else as
 * `domain` (the "cannot tell" bucket, per SPEC). IPv6 brackets are
 * stripped first — classification is bracket-free. */
function classifyHost(bracketed: string): ServerUrlClass {
  const host = bracketed.startsWith('[') && bracketed.endsWith(']') ? bracketed.slice(1, -1) : bracketed
  if (host === 'localhost' || host === '::1' || host.startsWith('127.')) return 'loopback'
  if (host.endsWith('.local')) return 'domain'
  if (isLanAddress(host)) return 'lan-ip'
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return 'public-ip'
  if (host.includes(':')) return 'public-ip'
  return 'domain'
}

export function serverUrlShape(url: unknown): string {
  if (typeof url !== 'string' || url.trim() === '') return 'unset'
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch {
    return 'invalid'
  }
  const scheme = parsed.protocol === 'https:' ? 'https' : parsed.protocol === 'http:' ? 'http' : parsed.protocol.replace(/:$/u, '')
  const port = parsed.port
  const defaultPort = (scheme === 'https' && port === '443') || (scheme === 'http' && port === '80')
  return `${scheme}://${classifyHost(parsed.hostname)}${port !== '' && !defaultPort ? `:${port}` : ''}`
}

export function bindHostShape(host: unknown): string {
  if (typeof host !== 'string' || host.trim() === '') return 'unset'
  const value = host.trim()
  if (value === '0.0.0.0' || value === '::' || value === '[::]') return 'wildcard'
  return classifyHost(value)
}

/** The token pass: any run of ≥32 base64/base64url-ish characters (hex
 * secrets, base64 keys, JWT segments — `-` and `_` included so a base64url
 * signature dies whole instead of leaving a half) — long enough that real
 * prose never trips it, short enough to catch every credential shape this
 * plugin handles. */
const TOKEN_RUN = /[A-Za-z0-9+/=_-]{32,}/gu

const HAS_TOKEN_RUN = /[A-Za-z0-9+/=_-]{32,}/u

const HAS_TOKEN_SEGMENT = /[A-Za-z0-9+=_-]{32,}/u

const URL_CANDIDATE = /(?:https?|wss?|ftp|zr-net\+insecure|zr-nets?):\/\/[^\s"'<>\u0000]+/gu

const URL_TRAILING = /[.,;:!?)}'"]+$/u

/** The in-text stand-in for one extracted URL. NUL never survives into the
 * text (pass 0 replaces any NUL the input carried), so a sentinel can only
 * be one this function placed; nothing in it trips a later pass (no `zr~`,
 * no slash, no 32-run, no drive-letter shape). */
const URL_SENTINEL = /\u0000zr-url:(\d+)\u0000/gu

function redactUrlPath(path: string): string {
  return path
    .replace(VIRTUAL_ID, (_match: string, serverId: string, id: string) => `zr~${serverId}~${id.replace(/^session-/, '').slice(0, 8)}`)
    .split('/')
    .map((segment) => (HAS_TOKEN_SEGMENT.test(segment) ? TOKEN_PLACEHOLDER : segment))
    .join('/')
}

function redactUrlQuery(tail: string): string {
  return tail.replace(/([?&#;])([^?&#;]*)/gu, (_match: string, separator: string, pair: string) => {
    const truncated = pair.replace(VIRTUAL_ID, (_m: string, serverId: string, id: string) => `zr~${serverId}~${id.replace(/^session-/, '').slice(0, 8)}`)
    const eq = truncated.indexOf('=')
    if (eq === -1) return `${separator}${HAS_TOKEN_RUN.test(truncated) ? TOKEN_PLACEHOLDER : truncated}`
    const value = truncated.slice(eq + 1)
    return `${separator}${truncated.slice(0, eq)}=${HAS_TOKEN_RUN.test(value) ? TOKEN_PLACEHOLDER : value}`
  })
}

/** One URL's query + fragment (`?…` / `#…`), redacted per parameter: the key
 * is kept, a value carrying a secret-shaped run becomes `<token>` (a bare
 * parameter without `=` likewise). Virtual ids truncate first, so a
 * `sessionId=zr~…` value stays recognisable. This is the URL's only secret
 * pass — the URL was extracted before the text-wide token pass ran.
 *
 * EXCEPT on a peer invite (`zr-net://` and friends, PG-2; GC-1a adds the
 * unified `?tls=0|1` query): there the fragment IS the join key — a
 * credential by definition, and often too short to trip the token-run
 * threshold — so any non-empty `#…` dies to `<token>` unconditionally, and
 * the query part before it still goes through the normal per-parameter
 * pass (`?tls=0` survives, a secret-shaped query value does not). The
 * scheme, address class, port and network id survive, exactly like an
 * http(s)/ws(s) URL's shape. The `#` is FOUND, not matched at position 0 —
 * a `?tls=0#key` tail starts at the `?`, and the old startsWith check let
 * the key leak verbatim. */
function redactUrlTail(scheme: string, tail: string): string {
  if (scheme.toLowerCase().startsWith('zr-net')) {
    const hashAt = tail.indexOf('#')
    if (hashAt !== -1) {
      const query = redactUrlQuery(tail.slice(0, hashAt))
      const fragment = tail.slice(hashAt)
      return `${query}${fragment.length > 1 ? `#${TOKEN_PLACEHOLDER}` : fragment}`
    }
  }
  return redactUrlQuery(tail)
}

/**
 * One extracted URL in its reportable form: userinfo dropped whole to
 * `<token>@`, host degraded to its address class, port and path KEPT (the
 * SPEC's "端口与 path 保留"), path segments and query values carrying a
 * secret-shaped run replaced by `<token>` — and an invite URI's fragment
 * folded whole ({@link redactUrlTail}).
 *
 * The userinfo boundary is the LAST `@` before the first `?`/`#` (RFC 3986:
 * the authority cannot run past them), so a password holding `/`
 * (`bob:ab/cd@host`) is still userinfo. The cost — a path that itself holds
 * `@` loses everything before it to `<token>@` — is over-redaction, the
 * safe direction.
 */
function degradeUrl(raw: string): string {
  const schemeEnd = raw.indexOf('://')
  const scheme = raw.slice(0, schemeEnd)
  const rest = raw.slice(schemeEnd + 3)
  const queryAt = rest.search(/[?#]/u)
  const head = queryAt === -1 ? rest : rest.slice(0, queryAt)
  const tail = queryAt === -1 ? '' : rest.slice(queryAt)
  const at = head.lastIndexOf('@')
  const afterUser = at === -1 ? head : head.slice(at + 1)
  const hostPort = /^(\[[^\]]*\]|[^/:]*)(:\d+)?/u.exec(afterUser)
  const host = hostPort?.[1] ?? ''
  const port = hostPort?.[2] ?? ''
  const path = afterUser.slice(hostPort?.[0].length ?? 0)
  return `${scheme}://${at === -1 ? '' : `${TOKEN_PLACEHOLDER}@`}${classifyHost(host)}${port}${redactUrlPath(path)}${redactUrlTail(scheme, tail)}`
}

const UNC_PATH = /(?<![\w\\])\\\\[^\\/:*?"<>|\s]+\\[^\\/:*?"<>|\r\n]+(?:\\[^\\/:*?"<>|\r\n]+)*\\([^\\/:*?"<>|\s]+)/gu

const UNC_ROOT = /(?<![\w\\])\\\\[^\\/:*?"<>|\s]+\\[^\\/:*?"<>|\s]+/gu

/** The virtual-id pass: `zr~<serverId>~<id>` keeps the server id and the
 * session id's first 8 characters (the debug report needs "same server?
 * same session?" — not the full id). */
const VIRTUAL_ID = /zr~([^~\s]{1,80})~([^~\s]{1,80})/gu

/** The Windows absolute-path pass: drive letter, colon, separator, then path
 * segments — reduced to `<路径:leaf>`. The drive letter must not follow a
 * word character (`https:/` is not a drive); inner segments may hold spaces
 * (`Program Files`), the leaf may not — so `D:\x\plan.txt failed` keeps
 * `failed` outside the placeholder. */
const WINDOWS_PATH = /(?<!\w)([A-Za-z]:[\\/](?:[^\\/:*?"<>|\r\n]+[\\/])*)([^\\/:*?"<>|\s]+)/gu

/** The Unix absolute-path pass, same reduction. The boundary lookbehind
 * (string start, whitespace, `(`, `~`, `>`) keeps relative paths, URL path
 * segments and `a/b` words out; `~` is excluded so a home-folded path
 * (`~/work/x.txt`) is never re-matched. */
const UNIX_PATH = /(?<![\w:/.\\~])(\/(?:[^/\s]+\/)*)([^/\s]+)/gu

/** ICE candidate lines (with or without the SDP `a=` attribute prefix) and
 * their bare form: everything after `candidate:` describes the transport
 * address and fingerprints, so the whole run folds to one placeholder. */
const ICE_CANDIDATE = /(?:a=)?candidate:\S+\s+\d+\s+(?:udp|tcp)\b[^\r\n]*/giu

/** SDP/ICE credentials: `a=ice-ufrag:…`, `ice-pwd=…`, `"ice-pwd":"…"`. The
 * value often fits under the token-run threshold, so it needs its own pass. */
const ICE_CREDENTIAL = /(\b(?:a=)?ice-(?:ufrag|pwd)["']?\s*[:=]\s*["']?)[^\s"',;]+/giu

const IPV6_BRACKET = /\[(?:(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}|(?:[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4})*)?::(?:(?:[0-9A-Fa-f]{1,4}:)*(?:\d{1,3}\.){3}\d{1,3}|[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4})*)?)\](?::\d{1,5})?/gu

const IPV6_MAPPED_IPV4 = /(?<![0-9A-Fa-f])::ffff:(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?!\d|\.\d)/giu

const IPV6_BARE = /(?<![0-9A-Fa-f])(?:(?:[0-9A-Fa-f]{1,4}:)+:(?:[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4})*)?|::[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4})*|(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4})(?![0-9A-Fa-f:])/gu

const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?!\d|\.\d)/gu

function redactAddressRun(match: string): string {
  const portAt = match.lastIndexOf(':')
  if (portAt === -1) return '<ip>'
  const port = match.slice(portAt)
  // Bracketed IPv6 carries its port after `]`; bare IPv4 after the octets.
  return `<ip>${/^:\d{1,5}$/u.test(port) ? port : ''}`
}

export function redactText(text: string, context: { home?: string }): string {
  if (typeof text !== 'string' || text === '') return text
  const urls: string[] = []
  let out = text.replaceAll('\u0000', '\uFFFD').replace(URL_CANDIDATE, (match: string) => {
    const trailing = URL_TRAILING.exec(match)?.[0] ?? ''
    urls.push(match.slice(0, match.length - trailing.length))
    return `\u0000zr-url:${urls.length - 1}\u0000${trailing}`
  })
  // 1. virtual ids: a ≥32-char id would otherwise die as a token run. The
  // id's `session-` label is stripped before the cut — the ids are all
  // `session-<uuid>`, so the head 8 of the label would carry nothing.
  out = out.replace(VIRTUAL_ID, (_match: string, serverId: string, id: string) => `zr~${serverId}~${id.replace(/^session-/, '').slice(0, 8)}`)
  // 2. the home directory folds to `~` BEFORE the token pass — a long home
  // path is itself a ≥32 run and would otherwise die whole, losing the
  // `~/Downloads/x.bin` shape the SPEC promises (folding only removes
  // information, so running it early is safe). Guarded: never fold the
  // filesystem root; a separator the fold leaves behind is normalized, so a
  // Windows home path reads `~/doc.txt` like its Unix counterpart.
  const home = context.home
  if (typeof home === 'string' && home.length > 1) {
    if (/^[A-Za-z]:[\\/]|^\\\\/u.test(home)) {
      const escaped = home.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
      out = out.replace(new RegExp(escaped, 'giu'), '~')
    } else {
      out = out.split(home).join('~')
    }
    out = out.replaceAll('~\\', '~/')
  }
  out = out.replace(TOKEN_RUN, () => TOKEN_PLACEHOLDER)
  out = out.replace(UNC_PATH, (_match: string, leaf: string) => `<路径:${leaf}>`)
  out = out.replace(UNC_ROOT, () => '<路径>')
  out = out.replace(WINDOWS_PATH, (_match: string, _prefix: string, leaf: string) => `<路径:${leaf}>`)
  out = out.replace(UNIX_PATH, (_match: string, _prefix: string, leaf: string) => `<路径:${leaf}>`)
  out = out.replace(ICE_CANDIDATE, () => '<ice-candidate>')
  out = out.replace(ICE_CREDENTIAL, (_match: string, prefix: string) => `${prefix}<token>`)
  out = out.replace(IPV6_BRACKET, (match: string) => {
    const close = match.indexOf(']')
    return `<ip>${match.slice(close + 1)}`
  })
  out = out.replace(IPV6_MAPPED_IPV4, (match: string) => redactAddressRun(match))
  out = out.replace(IPV6_BARE, () => '<ip>')
  out = out.replace(IPV4, (match: string) => redactAddressRun(match))
  return out.replace(URL_SENTINEL, (_match: string, index: string) => degradeUrl(urls[Number(index)] ?? ''))
}

export function redactValue(value: unknown, context: { home?: string }): unknown {
  if (typeof value === 'string') return redactText(value, context)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, context))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(item, context)
    }
    return out
  }
  return value
}
