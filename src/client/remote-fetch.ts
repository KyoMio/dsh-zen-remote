/**
 * The sub-client's plain-HTTP relay and plugin block-rule wrapper, browser half
 * (T41b). The session page's changes / diff panel does not ride the typert
 * gateway — it GETs `/api/changes.summary` and `/api/changes.diff` with the
 * session id in the query (RT dsh-client-ui-deliverables/lib/client.js ~13-17,
 * 90-109, 208: plain call-time `fetch(url, { signal })`, document-relative
 * string URLs), so a remote session's virtual id would hit the LOCAL DSH and
 * 404. This module wraps `window.fetch` ONCE: a same-origin GET whose path is
 * exactly one of those two routes and whose `sessionId` parameter carries a
 * virtual id (`zr~` prefix, virtual-id.ts's skeleton — the strict parse happens
 * in the backend route) is rewritten to the sub-client relay route
 * `/_dsh/zen-remote/client/http/<route>?<original query>`, `init` (the abort
 * signal) passing through untouched.
 *
 * Callers may also pass generic {@link RemoteFetchBlockRule} entries (e.g.
 * workspace-keyed plugin routes registered by an adapter rule module) so
 * remote sessions fail closed before hitting the network and local sessions on
 * client/peer nodes carry the per-request panel-session header. Every other
 * request — and every request when `shouldAnnotateLocal` returns false (host
 * role) — reaches the original fetch unchanged.
 */

/** The two exact paths this wrapper may rewrite (the registry on the server
 * is src/relay-access.ts's RELAY_HTTP_ROUTES; the client side matches by
 * path because the URL is all it sees). */
const API_ROUTES: ReadonlySet<string> = new Set(['/api/changes.summary', '/api/changes.diff'])

/** Rule describing a same-origin fetch path class that remote sessions block
 * locally and local sessions may annotate with the panel-session header. */
export interface RemoteFetchBlockRule {
  matchPath(pathname: string): boolean
  refusalBody(): string
  status?: number | undefined
  annotateLocalHeader?: boolean | undefined
}

/** Localized placeholder copy injected into a CSS custom property when a
 * plugin is not bridged for the active remote session. */
export interface ClientAdapterUnbridgedNote {
  readonly cssVar: string
  readonly zh: string
  readonly en: string
}

/** Declarative client-side adapter rule bundle for one third-party plugin. */
export interface ClientAdapterRule {
  readonly plugin: string
  readonly fetchBlockRules?: readonly RemoteFetchBlockRule[] | undefined
  readonly wsMatchPath?: ((pathname: string) => boolean) | undefined
  readonly remoteSessionCss?: string | undefined
  readonly unbridgedNote?: ClientAdapterUnbridgedNote | undefined
}

/** The remote-session probe, overridable in tests: whether the CURRENT
 * session on screen is a remote one, read off the html attribute
 * remote-session.ts's guard writes and remote-session.css.ts's hiding keys
 * on. Reading the attribute rather than the backend's current-session report
 * avoids the up-to-1s report lag across session switches. */
export interface RemoteSessionProbe {
  (): boolean
}
const defaultRemoteProbe: RemoteSessionProbe = () => {
  const doc = (globalThis as { document?: { documentElement?: { hasAttribute?: (name: string) => boolean } } }).document
  return doc?.documentElement?.hasAttribute?.('data-zr-remote-session') === true
}
let remoteSessionProbe: RemoteSessionProbe = defaultRemoteProbe
/**
 * Test seam: swap the remote-session probe for tests. Not part of the public
 * runtime contract.
 * @param probe - override probe, or undefined to restore the default DOM probe.
 */
export function setRemoteSessionProbeForTests(probe: RemoteSessionProbe | undefined): void {
  remoteSessionProbe = probe ?? defaultRemoteProbe
}

/** Header sent on local-session requests matching an annotating rule so the
 * backend intercept reads the same-frame page state instead of a lagged poll. */
export const PANEL_SESSION_HEADER = 'x-zen-remote-panel-session'
const PANEL_SESSION_LOCAL = 'local'

/**
 * Resolve `input` against `baseHref` and return its pathname only when it is
 * same-origin with `baseHref`. Handles string, `URL`, and Request-like objects
 * carrying a string `url`.
 * @param input - fetch input argument.
 * @param baseHref - page location base URL.
 * @returns same-origin pathname, or undefined when unparseable or cross-origin.
 */
export function resolveSameOriginPathname(input: unknown, baseHref: string): string | undefined {
  const raw = typeof input === 'string' || input instanceof URL
    ? input
    : typeof input === 'object' && input !== null && typeof (input as { url?: unknown }).url === 'string'
      ? (input as { url: string }).url
      : undefined
  if (raw === undefined) return undefined
  let parsed: URL
  let base: URL
  try {
    parsed = new URL(raw, baseHref)
    base = new URL(baseHref)
  } catch {
    return undefined
  }
  if (parsed.origin !== base.origin) return undefined
  return parsed.pathname
}

/**
 * Find the first block rule whose `matchPath` accepts the same-origin pathname
 * of `input`.
 * @param input - fetch input argument.
 * @param baseHref - page location base URL.
 * @param rules - configured block rules.
 * @returns matching rule, or undefined.
 */
export function matchFetchBlockRule(
  input: unknown,
  baseHref: string,
  rules: readonly RemoteFetchBlockRule[],
): RemoteFetchBlockRule | undefined {
  if (rules.length === 0) return undefined
  const pathname = resolveSameOriginPathname(input, baseHref)
  if (pathname === undefined) return undefined
  for (const rule of rules) {
    if (rule.matchPath(pathname)) return rule
  }
  return undefined
}

/**
 * Pure block decision: whether one fetch call must be blocked locally before
 * reaching the network.
 * @param input - fetch input argument.
 * @param baseHref - page location base URL.
 * @param isRemote - whether the active session on screen is remote.
 * @param rules - configured block rules.
 * @returns true when `isRemote` is true and a rule matches `input`.
 */
export function shouldBlockFetchCall(
  input: unknown,
  baseHref: string,
  isRemote: boolean,
  rules: readonly RemoteFetchBlockRule[],
): boolean {
  if (!isRemote) return false
  return matchFetchBlockRule(input, baseHref, rules) !== undefined
}

function mergeHeadersLowercase(target: Record<string, string>, given: unknown): void {
  if (given === undefined || given === null) return
  if (Array.isArray(given)) {
    for (const entry of given) {
      if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
        target[entry[0].toLowerCase()] = entry[1]
      }
    }
    return
  }
  if (typeof (given as { forEach?: unknown }).forEach === 'function') {
    ;(given as { forEach: (cb: (value: string, key: string) => void) => void }).forEach((value, key) => {
      target[key.toLowerCase()] = value
    })
    return
  }
  if (typeof given === 'object') {
    for (const [key, value] of Object.entries(given as Record<string, unknown>)) {
      if (typeof value === 'string') target[key.toLowerCase()] = value
    }
  }
}

/**
 * Build a `RequestInit` carrying `x-zen-remote-panel-session: local` while
 * preserving headers from BOTH `input` (`Request` or Request-like `.headers`)
 * and `init?.headers` (plain record, tuple array, or `Headers`-like `.forEach`).
 * All header keys are normalized to lowercase so case variants cannot produce
 * duplicate headers and any prior value for the panel-session header is
 * replaced cleanly.
 * @param input - fetch input argument.
 * @param init - optional caller `RequestInit`.
 * @returns new `RequestInit` with normalized headers and the local annotation.
 */
export function annotatePanelHeader(input: unknown, init?: RequestInit): RequestInit {
  const base: Record<string, string> = {}
  const inputHeaders = (typeof Request !== 'undefined' && input instanceof Request)
    || (typeof input === 'object' && input !== null && !(input instanceof URL) && 'headers' in input)
    ? (input as { headers?: unknown }).headers
    : undefined
  mergeHeadersLowercase(base, inputHeaders)
  mergeHeadersLowercase(base, init?.headers)
  base[PANEL_SESSION_HEADER] = PANEL_SESSION_LOCAL
  return { ...(init ?? {}), headers: base }
}

/** Prefix of the sub-client backend route the rewritten calls land on. */
export const CLIENT_HTTP_ROUTE_PREFIX = '/_dsh/zen-remote/client/http/'

/** The fetch face this module wraps; injectable so tests drive a fake. */
export interface FetchHost {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  location: { href: string }
}

/** Options configuring plugin block rules and local header annotation. */
export interface InstallRemoteApiFetchOptions {
  blockRules?: readonly RemoteFetchBlockRule[] | undefined
  adapterRules?: readonly ClientAdapterRule[] | undefined
  getAdapterRules?: (() => readonly ClientAdapterRule[]) | undefined
  shouldAnnotateLocal?: (() => boolean) | undefined
}

/**
 * The rewrite decision, pure: the relay URL for one fetch call, or
 * `undefined` to pass through untouched. Only a GET, same-origin against
 * `baseHref`, on one of the two exact paths, with a `zr~`-prefixed
 * `sessionId` rewrites — every other shape of the world returns undefined.
 */
export function rewriteRemoteApiUrl(input: unknown, method: string, baseHref: string): string | undefined {
  if (method.toUpperCase() !== 'GET') return undefined
  if (typeof input !== 'string' && !(input instanceof URL)) return undefined
  let parsed: URL
  let base: URL
  try {
    parsed = new URL(input, baseHref)
    base = new URL(baseHref)
  } catch {
    return undefined
  }
  if (parsed.origin !== base.origin) return undefined
  if (!API_ROUTES.has(parsed.pathname)) return undefined
  const sessionId = parsed.searchParams.get('sessionId')
  if (sessionId === null || !sessionId.startsWith('zr~')) return undefined
  return `${CLIENT_HTTP_ROUTE_PREFIX}${parsed.pathname.slice('/api/'.length)}${parsed.search}`
}

/**
 * The layered install state. `active` is the wrapper's own liveness: after
 * an uninstall the wrapper function may STILL be reachable (an outer wrapper
 * installed over us keeps a reference and keeps calling us), so it degrades
 * to a plain passthrough instead of rewriting for a plugin that is gone.
 * `ownerToken` is the current install generation's ownership: every
 * installRemoteApiFetch call mints one, and only the call whose token is the
 * sitting one may actually unwrap.
 */
let originalFetch: FetchHost['fetch'] | undefined
let wrappedFetch: FetchHost['fetch'] | undefined
let active = false
let ownerToken: object | undefined
let activeBlockRules: readonly RemoteFetchBlockRule[] = []
let activeGetAdapterRules: (() => readonly ClientAdapterRule[]) | undefined
let activeShouldAnnotateLocal: (() => boolean) | undefined

function matchActiveFetchBlockRule(input: unknown, baseHref: string): RemoteFetchBlockRule | undefined {
  if (activeGetAdapterRules === undefined) {
    return matchFetchBlockRule(input, baseHref, activeBlockRules)
  }
  const dynamicAdapterRules = activeGetAdapterRules()
  if (activeBlockRules.length === 0 && dynamicAdapterRules.length === 0) return undefined
  const pathname = resolveSameOriginPathname(input, baseHref)
  if (pathname === undefined) return undefined
  for (const rule of activeBlockRules) {
    if (rule.matchPath(pathname)) return rule
  }
  for (const adapterRule of dynamicAdapterRules) {
    const blockRules = adapterRule.fetchBlockRules
    if (blockRules === undefined) continue
    for (const rule of blockRules) {
      if (rule.matchPath(pathname)) return rule
    }
  }
  return undefined
}

/**
 * Wrap the host's `fetch` exactly once and return the uninstaller. A call
 * while a wrap is already live adopts it (no second layer, exactly one hop),
 * updates the active options, and takes over its ownership. The wrapper reads
 * `location.href` per call, not at install time.
 * @param host - window-like object exposing `fetch` and `location.href`.
 * @param options - optional block rules and local-annotation gate.
 * @returns uninstaller function for this install generation.
 */
export function installRemoteApiFetch(host: FetchHost, options?: InstallRemoteApiFetchOptions): () => void {
  const token: object = {}
  const adapterBlockRules = (options?.adapterRules ?? []).flatMap((rule) => rule.fetchBlockRules ?? [])
  activeBlockRules = [...(options?.blockRules ?? []), ...adapterBlockRules]
  activeGetAdapterRules = options?.getAdapterRules
  activeShouldAnnotateLocal = options?.shouldAnnotateLocal
  if (!active) {
    originalFetch = host.fetch
    const original = host.fetch.bind(host)
    const wrapped: FetchHost['fetch'] = (input, init) => {
      // An uninstalled wrapper still referenced by an outer wrapper passes
      // through untouched — it no longer speaks for a live install.
      if (!active) return original(input, init)
      const isRemoteNow = remoteSessionProbe()
      const matchedRule = matchActiveFetchBlockRule(input, host.location.href)
      if (matchedRule !== undefined) {
        if (isRemoteNow) {
          return Promise.resolve(new Response(matchedRule.refusalBody(), {
            status: matchedRule.status ?? 503,
            headers: { 'content-type': 'application/json' },
          }))
        }
        if (matchedRule.annotateLocalHeader === true && (activeShouldAnnotateLocal?.() ?? false)) {
          return original(input, annotatePanelHeader(input, init))
        }
      }
      const method = init?.method ?? (typeof input === 'string' || input instanceof URL ? 'GET' : input.method)
      const rewritten = rewriteRemoteApiUrl(input, method, host.location.href)
      if (rewritten === undefined) return original(input, init)
      return original(rewritten, init)
    }
    wrappedFetch = wrapped
    host.fetch = wrapped
    active = true
  }
  ownerToken = token
  return () => {
    if (ownerToken !== token) return
    ownerToken = undefined
    active = false
    activeBlockRules = []
    activeGetAdapterRules = undefined
    activeShouldAnnotateLocal = undefined
    // Restore only if nothing wrapped over us in the meantime (a later
    // wrapper's closure keeps our function reachable; pulling the property
    // would silently drop ITS wrap — ours going inert via `active` would be
    // wrong for them too, so the guard simply leaves both in place).
    if (wrappedFetch !== undefined && host.fetch === wrappedFetch && originalFetch !== undefined) {
      host.fetch = originalFetch
    }
    originalFetch = undefined
    wrappedFetch = undefined
  }
}

export interface RemoteWebSocketRule {
  plugin: string
  matchPath: (pathname: string) => boolean
}

export interface RemoteWebSocketGuardState {
  isRemoteSession: boolean
  remoteStatusReady: boolean
  bridged?: boolean | undefined
  isPluginBridged?: ((plugin: string) => boolean) | undefined
  classifySession?: ((sessionId: string, plugin?: string) => { isRemote: boolean; bridged: boolean }) | undefined
}

export interface WebSocketHost {
  WebSocket: typeof WebSocket
  location: { href: string }
  document?: { baseURI?: string }
  __DSH_TRANSPORT__?: { streamBaseUrl?: string; apiBaseUrl?: string }
}

export interface InstallRemoteWebSocketGuardOptions {
  getState: () => RemoteWebSocketGuardState
  matchPath?: ((pathname: string) => boolean) | undefined
  rules?: readonly RemoteWebSocketRule[] | undefined
  getRules?: (() => readonly RemoteWebSocketRule[]) | undefined
}

export function resolveWebSocketBaseHref(host: Pick<WebSocketHost, 'location' | 'document' | '__DSH_TRANSPORT__'>): string {
  const streamBase = host.__DSH_TRANSPORT__?.streamBaseUrl?.trim()
  if (streamBase !== undefined && streamBase !== '') return streamBase
  const apiBase = host.__DSH_TRANSPORT__?.apiBaseUrl?.trim()
  if (apiBase !== undefined && apiBase !== '') return apiBase
  const docBase = host.document?.baseURI?.trim()
  if (docBase !== undefined && docBase !== '') return docBase
  return host.location.href
}

export function resolveSameOriginWebSocketTarget(
  url: unknown,
  baseHref: string,
): { pathname: string; searchParams: URLSearchParams } | undefined {
  if (typeof url !== 'string' && !(url instanceof URL)) return undefined
  let parsed: URL
  let base: URL
  try {
    parsed = new URL(url, baseHref)
    base = new URL(baseHref)
  } catch {
    return undefined
  }
  const protocolMatches =
    parsed.protocol === base.protocol
    || (base.protocol === 'http:' && parsed.protocol === 'ws:')
    || (base.protocol === 'https:' && parsed.protocol === 'wss:')
  if (!protocolMatches || parsed.host !== base.host) return undefined
  const basePrefix = base.pathname.endsWith('/') ? base.pathname.slice(0, -1) : base.pathname
  let pathname = parsed.pathname
  if (basePrefix !== '' && basePrefix !== '/') {
    if (pathname === basePrefix) {
      pathname = '/'
    } else if (pathname.startsWith(`${basePrefix}/`)) {
      pathname = pathname.slice(basePrefix.length)
    }
  }
  return { pathname, searchParams: parsed.searchParams }
}

/**
 * Resolve a WebSocket constructor argument against `baseHref` and return its
 * normalized pathname only when it targets the same host with matching HTTP/WS scheme.
 */
export function resolveSameOriginWebSocketPathname(url: unknown, baseHref: string): string | undefined {
  return resolveSameOriginWebSocketTarget(url, baseHref)?.pathname
}

/**
 * Circuit-breaker check: short-circuit same-origin WebSocket routes matched
 * by `matcher` (a single path predicate or per-plugin rule list) after remote
 * status has answered (`remoteStatusReady`), allowing explicit local-session
 * sockets even while an unbridged remote session is active.
 */
export function shouldBlockRemoteWebSocket(
  url: unknown,
  baseHref: string,
  state: RemoteWebSocketGuardState,
  matcher: ((pathname: string) => boolean) | readonly RemoteWebSocketRule[],
): boolean {
  if (!state.isRemoteSession || !state.remoteStatusReady) return false
  const target = resolveSameOriginWebSocketTarget(url, baseHref)
  if (target === undefined) return false
  let matchedPlugin: string | undefined
  if (typeof matcher === 'function') {
    if (!matcher(target.pathname)) return false
  } else {
    const matchedRule = matcher.find((rule) => rule.matchPath(target.pathname))
    if (matchedRule === undefined) return false
    matchedPlugin = matchedRule.plugin
  }
  const wsSessionId = target.searchParams.get('sessionId')
  if (wsSessionId !== null && wsSessionId !== '' && state.classifySession !== undefined) {
    const cls = state.classifySession(wsSessionId, matchedPlugin)
    if (!cls.isRemote) return false
    return !cls.bridged
  }
  if (matchedPlugin !== undefined && state.isPluginBridged !== undefined) {
    return !state.isPluginBridged(matchedPlugin)
  }
  return !(state.bridged ?? false)
}

function createBlockedWebSocket(resolvedUrl: string): WebSocket {
  const target = new EventTarget() as unknown as {
    readyState: number
    url: string
    protocol: string
    extensions: string
    bufferedAmount: number
    binaryType: BinaryType
    CONNECTING: number
    OPEN: number
    CLOSING: number
    CLOSED: number
    onopen: ((ev: Event) => unknown) | null
    onerror: ((ev: Event) => unknown) | null
    onclose: ((ev: CloseEvent) => unknown) | null
    onmessage: ((ev: MessageEvent) => unknown) | null
    send: () => void
    close: () => void
    addEventListener: EventTarget['addEventListener']
    removeEventListener: EventTarget['removeEventListener']
    dispatchEvent: EventTarget['dispatchEvent']
  }
  let closedByCaller = false
  target.readyState = 0
  target.url = resolvedUrl
  target.protocol = ''
  target.extensions = ''
  target.bufferedAmount = 0
  target.binaryType = 'blob'
  target.CONNECTING = 0
  target.OPEN = 1
  target.CLOSING = 2
  target.CLOSED = 3
  target.onopen = null
  target.onerror = null
  target.onclose = null
  target.onmessage = null
  target.send = () => {}
  target.close = () => {
    closedByCaller = true
    target.readyState = 3
  }
  queueMicrotask(() => {
    target.readyState = 3
    if (!closedByCaller) {
      const errorEvent = new Event('error')
      target.dispatchEvent(errorEvent)
      target.onerror?.call(target as unknown as WebSocket, errorEvent)
    }
    const closeEvent = typeof CloseEvent === 'function'
      ? new CloseEvent('close', { wasClean: false, code: 1006, reason: 'zr-plugin-unbridged' })
      : (new Event('close') as unknown as CloseEvent)
    target.dispatchEvent(closeEvent)
    target.onclose?.call(target as unknown as WebSocket, closeEvent)
  })
  return target as unknown as WebSocket
}

let originalWebSocket: typeof WebSocket | undefined
let wrappedWebSocket: typeof WebSocket | undefined
let wsActive = false
let wsOwnerToken: object | undefined
let activeWebSocketOptions: InstallRemoteWebSocketGuardOptions | undefined

/**
 * Wrap `host.WebSocket` so confirmed-unbridged remote plugin sockets matching
 * `options.matchPath` fail fast locally instead of spamming the host upgrade
 * route. Returns an ownership-checked uninstaller.
 */
export function installRemoteWebSocketGuard(
  host: WebSocketHost,
  options: InstallRemoteWebSocketGuardOptions,
): () => void {
  const token: object = {}
  activeWebSocketOptions = options
  if (!wsActive) {
    const Original = host.WebSocket
    originalWebSocket = Original
    const Wrapped = function WrappedWebSocket(
      this: unknown,
      url: string | URL,
      protocols?: string | string[],
    ): WebSocket {
      if (wsActive && activeWebSocketOptions !== undefined) {
        const matcher =
          activeWebSocketOptions.getRules?.()
          ?? activeWebSocketOptions.rules
          ?? activeWebSocketOptions.matchPath
        const wsBaseHref = resolveWebSocketBaseHref(host)
        if (
          matcher !== undefined
          && shouldBlockRemoteWebSocket(
            url,
            wsBaseHref,
            activeWebSocketOptions.getState(),
            matcher,
          )
        ) {
          let resolvedUrl = String(url)
          try {
            resolvedUrl = new URL(url, wsBaseHref).href
          } catch {
            // Keep string fallback if URL parsing rejects malformed input
          }
          return createBlockedWebSocket(resolvedUrl)
        }
      }
      return protocols === undefined ? new Original(url) : new Original(url, protocols)
    } as unknown as typeof WebSocket
    Wrapped.prototype = Original.prototype
    Object.defineProperties(Wrapped, {
      CONNECTING: { value: Original.CONNECTING ?? 0, enumerable: true },
      OPEN: { value: Original.OPEN ?? 1, enumerable: true },
      CLOSING: { value: Original.CLOSING ?? 2, enumerable: true },
      CLOSED: { value: Original.CLOSED ?? 3, enumerable: true },
    })
    wrappedWebSocket = Wrapped
    host.WebSocket = Wrapped
    wsActive = true
  }
  wsOwnerToken = token
  return () => {
    if (wsOwnerToken !== token) return
    wsOwnerToken = undefined
    wsActive = false
    activeWebSocketOptions = undefined
    if (wrappedWebSocket !== undefined && host.WebSocket === wrappedWebSocket && originalWebSocket !== undefined) {
      host.WebSocket = originalWebSocket
    }
    originalWebSocket = undefined
    wrappedWebSocket = undefined
  }
}
