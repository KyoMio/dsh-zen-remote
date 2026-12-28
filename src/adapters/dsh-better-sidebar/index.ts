/**
 * The dsh-better-sidebar adapter (PB-12), written against EXACTLY
 * versions 0.25.0, 0.26.0, 0.26.1, 0.28.0-alpha.0, 0.28.0, 0.28.1, 0.28.2,
 * 0.30.0, 0.30.1, 0.33.0, 0.34.0-alpha.0, 0.34.0-alpha.4, 0.34.0, 0.34.1,
 * 0.35.0, 0.35.1, 0.36.0 and 0.37.0 (PB-15 widened the list; 0.26.1 is a
 * perf-only patch with the same wire surface as 0.26.0; 0.26.0 is a JSON-api
 * superset of 0.25.0 — it grows fs.readPage and the sidechat dequeue/model/
 * models methods, and moves fs.write's content onto the new raw-text
 * /sidebar/write route; 0.30.1 is a wire-identical patch of 0.30.0). Everything the adapter knows about the plugin came
 * off `/tmp/bs-versions/{0.25.0,0.26.0}/lib/index.js`; the method table
 * lives in `methods.ts` beside this file, and the test suite re-extracts
 * the plugin's real method-name set (the two-version UNION) to catch a
 * silently drifted version.
 *
 * Product decisions (2026-10-10): reads AND writes both forward — a
 * bridged better-sidebar is whole-server disk access, git writes, and
 * model spend (commit-message generation), documented as such; NO path
 * fencing; `open.external` refuses for a remote session; `settings.*` and
 * `/sidebar/bundle` stay local; the adapter registers as whole-machine
 * data (defaultConsent ON for dsh-better-sidebar unless explicitly disabled;
 * other plugins remain default off). PB-15 left the 0.26.0 WebSocket
 * `/sidebar/ws/sidechat` undeclared; PB-26b bridges it — its ids ride the
 * post-handshake JSON frames (`{"op":"watch","threadIds":[...]}`), which
 * the json-body upgrade gate locates, classifies and rewrites frame by
 * frame on both halves.
 *
 * The `cwd` handling is the one subtle part: better-sidebar resolves a
 * request's working directory as the session's own `header.cwd` first and
 * only falls back to a `cwd` field the CLIENT supplied (0.25.0
 * lib/index.js:6295, 6075-6099; 0.26.0 resolves /sidebar/write's cwd the
 * same way, lib/index.js:7902). A remote panel must not steer the server
 * by path, so the server hook strips `cwd` — from the JSON body
 * (`/sidebar/api`) and from the query (`/sidebar/file`, `/sidebar/upload`,
 * `/sidebar/write`) — and lets the backend resolve from the (validated,
 * real) session id.
 */

import type { BridgeAdapter } from '../types.js'
import { isVirtual } from '../../virtual-id.js'
import { MAX_UPLOAD_BYTES } from '../../upload-limits.js'
import { SIDEBAR_METHODS, sidebarMethodNameOf } from './methods.js'
import { betterSidebarSurfaceDigest, extractBetterSidebarSurface, surfaceLooksHealthy } from './surface.js'

/** better-sidebar's own JSON body bound (lib/index.js:863
 * `MAX_BODY_BYTES = 1 << 20`) — the adapter forwards at most what the
 * backend would accept anyway. */
const SIDEBAR_MAX_BODY_BYTES = 1024 * 1024

/** 0.30.0: a `sidechat.prompt` carrying images reads its body under
 * `sidechatPromptBodyLimit` (lib/index.js:7004) — 1 MiB of metadata plus the
 * base64 of at most SIDECHAT_MAX_MESSAGE_IMAGE_BYTES = 20 MiB of images and
 * 4 bytes per image (≤ 8). Every other method keeps the plugin's own 1 MiB
 * (`readJsonBody`'s default), so the route cap only has to admit this one
 * ceiling; the backend still enforces the per-method limit itself. */
const SIDEBAR_IMAGE_PROMPT_MAX_BODY_BYTES =
  SIDEBAR_MAX_BODY_BYTES + 4 * Math.ceil((20 * 1024 * 1024) / 3) + 4 * 8

/** Surface generations that expose the four `/sidebar/clues/share/*` routes. */
const CLUES_SHARE_SURFACES = ['4988812a1d408484', '3a32d16ca2975659', '7614a30a431915da', '2a00a0507b8e4e25'] as const

/** Per-method relay header-wait overrides for `/sidebar/api` forwards, in
 * milliseconds. Each entry covers an upstream wait that outlives the relay's
 * plain 15 s response-header budget; methods not listed keep that plain
 * budget. A timeout is a per-call performance fact (a hook verdict field),
 * never part of the route-table digest. */
const SIDEBAR_HEADER_TIMEOUTS: Readonly<Record<string, number>> = {
  // selection.translate / selection.rewrite answer only when the model
  // finishes: the upstream budget is 90 s (TRANSLATION_TIMEOUT_MS /
  // REWRITE_TIMEOUT_MS in 0.34.0-alpha.0 / 0.36.0).
  'selection.translate': 120_000,
  'selection.rewrite': 120_000,
  // git.publish, git.push and git.pull wait on remote Git network commands
  // under the plugin's 30 s default runGit budget, and the running command is
  // not cancelled by a client disconnect; git.suggest-message waits up to 30 s
  // (SUGGEST_TIMEOUT_MS) for model commit-message generation. A plain 15 s
  // relay wait would answer 503 while the upstream operation may still
  // succeed. 60 s covers the 30 s upstream budget with margin.
  'git.publish': 60_000,
  'git.push': 60_000,
  'git.pull': 60_000,
  'git.suggest-message': 60_000,
}

/** The method name out of a `/sidebar/api/*` pathname, or `''`. */
const apiMethodOf = (pathname: string): string => sidebarMethodNameOf(pathname) ?? ''

export const dshBetterSidebarAdapter: BridgeAdapter = {
  plugin: 'dsh-better-sidebar',
  defaultConsent: true,
  backendFiles: ['lib/index.js', 'lib/clues.js'],
  viaGatewayRefusals: [
    { path: '/sidebar/api/open.external', methods: ['POST'] },
  ],
  refusalTelemetry: {
    'remote-open-unsupported': 'bridge_route_denied',
    'remote-clues-unsupported': 'bridge_route_denied',
  },
  // 0.26.1 (perf patch): JSON-api method set, routes and WebSocket paths
  // identical to 0.26.0's wire surface (verified against the npm build;
  // lib/index.js itself differs — a perf refactor, not byte-identical).
  // 0.28.0-alpha.0 (DSH 0.2.1-alpha.5+): same routes and WebSockets; the
  // JSON api grows `git.graph` (session-scoped read, no ids in the answer);
  // `changes.ops` gains a `wait: true` long-poll (parks up to 25 s), which
  // the server hook below strips — see there. Routes now admit through the
  // host's `ctx.connection.requestRejection` (Host fence + signed cookie),
  // which the loopback courier already satisfies (127.0.0.1 + cookie).
  // 0.28.0 (stable, DSH 0.2.1-rc.1+): lib/index.js byte-identical to
  // 0.28.0-alpha.0; the client bundles differ only in CSS-module map order
  // and the service version string. alpha.0 stays for DSH 0.2.1-alpha.5.
  // 0.28.1: same routes and WebSockets; the JSON api grows `git.history`
  // (paged git-log companion to git.graph — session-scoped read via
  // gitCwdOf, base64url cursor in / commits out, no session ids in the
  // answer; verified against the npm build's lib/index.js:8986).
  // 0.28.2 (cold-cwd OOM fix): same routes, WebSockets and JSON-api method
  // set as 0.28.1 (verified against the npm build's lib/index.js). Only the
  // backend's cwd resolution changed: a DETACHED session now roots at its
  // stored header cwd (`sessionPersistence.stat`, header-only) instead of a
  // full-log `sessionQuery.observeSession`, then the host defaultDirectory,
  // and only then a client `cwd` hint — so the server hook's cwd stripping
  // below stays correct (if anything, the client hint matters less).
  // 0.30.0 (DSH 0.2.2-rc.1+): same JSON-api method set and WebSockets; one
  // new EXACT GET route, `/sidebar/sidechat-image?childId&messageId&blockIndex`
  // (lib/index.js:9869-9896), which streams a saved side-chat image — bridged
  // below on its `childId`. `sidechat.prompt` grows an `images` array (base64,
  // up to ~27.7 MiB body) — the api route cap widens to that. GenUI, quote
  // chips and editor draft backup are client-only (no new host routes).
  // 0.30.1: a patch release whose wire surface is byte-for-byte the 0.30.0
  // generation's (digest `394de9f588d37092` — same JSON-api method set, same
  // routes and WebSockets), so it lists under the same surface digest.
  // 0.33.0 (DSH >=0.2.2-rc.3): the same digest again — identical routes,
  // WebSockets and JSON-api method set. Its admission rewrite does NOT
  // change the wire: routes now fence via `ctx.connection.requestRejection`
  // when present and fall back to `connection.admit` inside a
  // `ctx.inject(['connection.authentication'])` sub-fiber (0.33.0
  // lib/index.js:10100-10112); the relay's loopback courier (127.0.0.1 +
  // signed operator cookie) satisfies EITHER branch, so remote /sidebar/*
  // bridging works on hosts with or without requestRejection. The plugin
  // gates itself on engines.dsh >=0.2.2-rc.3 — older hosts simply stay on
  // the still-bridged 0.30.x line, so our engines.dsh floor does not move.
  // 0.34.0-alpha.0 (DSH >=0.2.3-alpha.2, the alpha line — rc hosts keep
  // 0.33.0 and its still-bridged surface): the JSON api grows
  // `selection.translate` (a session-scoped model-spend write, forwarded
  // like git.suggest-message) and the whole `clues.*` family — 48 methods
  // addressed by workspaceId, NOT sessionId. zen-remote's bridge locates,
  // authorizes and rewrites along SESSION ids; a workspace key has no
  // authorization unit to map to, so the clue surface refuses in remote
  // sessions wholesale (the route deny hooks below + the client-half
  // api guard), rather than silently leaking a LOCAL workspace's library
  // into a remote view. The four raw share routes
  // (/sidebar/clues/share/export[-preview]/import[-preview]) are the same
  // workspace-scoped face and deny the same way. The two agent loopback
  // routes /sidebar/agent/clues/read|commit are the host's own injection
  // channel for the AGENT process (POST, loopback-only literal-peer
  // fences), never a browser face — nothing to bridge, they ride the
  // surface digest as literals only. No wire exists for workspace-id
  // virtualization yet: when one lands, the clue family is the consumer.
  // 0.34.0-alpha.4 (DSH >=0.2.3-alpha.4): removes plugin-owned
  // `/sidebar/sidechat-image`, `/sidebar/ws/sidechat`, and the 9 `sidechat.*`
  // `/sidebar/api/*` methods in favor of the official
  // `@deepseek-ai/dsh-client-ui-sidechat` plugin (`sidechat/fork` and host
  // `sideConversations` projections, already relayed). Legacy sidechat routes
  // and `SIDEBAR_METHODS` entries remain registered so `0.25.0`–`0.34.0-alpha.0`
  // keep their identical route tables and digests while `0.34.0-alpha.4` stops
  // hitting them; `/sidebar/clues/share/*` stays gated on both 0.34 digests.
  versions: ['0.25.0', '0.26.0', '0.26.1', '0.28.0-alpha.0', '0.28.0', '0.28.1', '0.28.2', '0.30.0', '0.30.1', '0.33.0', '0.34.0-alpha.0', '0.34.0-alpha.4', '0.34.0', '0.34.1', '0.35.0', '0.35.1', '0.36.0', '0.37.0'],
  // PB-19 (ADR-0003): the wire-surface whitelist. Keys are digest16 over the
  // PB-18 extractor's reduction (`surface.ts` beside this file) of the npm
  // builds' lib/index.js, computed off /tmp/bs-versions/{version}/lib/index.js:
  //   d383e5af5b95e456 — the 0.25.0 generation
  //   96465143373a31a7 — the 0.26.0 generation (0.26.1 hashes identically)
  //   6ed29a896101e681 — the 0.28.0 generation (0.28.0-alpha.0 identically)
  //   65a0acaeb56f87d9 — the 0.28.1 generation (0.28.2 identically)
  //   394de9f588d37092 — the 0.30.0 generation (+ /sidebar/sidechat-image)
  // An installed version outside `versions` still registers when its build
  // hashes into one of these (a wire-identical patch release bridges without
  // a zen-remote release); anything else fails closed to the unlisted-version
  // refusal — including an upstream edit that touches only a path-mentioning
  // comment, which the extractor counts. NOT part of the route-table digest.
  surfaces: {
    d383e5af5b95e456: 'the 0.25.0 generation',
    '96465143373a31a7': 'the 0.26.0 generation (0.26.1 identical)',
    '6ed29a896101e681': 'the 0.28.0 generation (0.28.0-alpha.0 identical)',
    '65a0acaeb56f87d9': 'the 0.28.1 generation (0.28.2 identical)',
    '394de9f588d37092': 'the 0.30.0 generation',
    // 0.34.0-alpha.0: the extractor's namespace/method patterns widened for
    // the clues family (clues/selection namespaces, multi-dot keys) — every
    // older generation re-hashes to its listed digest byte-identically
    // (verified against /tmp/bs-versions/), only the 0.34 surface is new.
    '4988812a1d408484': 'the 0.34.0-alpha.0 generation (clues + selection.translate)',
    '3a32d16ca2975659': 'the 0.34.0-alpha.4 generation (official sidechat, clues + selection.translate)',
    // 0.34.0 (DSH >=0.3.0-rc.1, the rc line): the alpha line's wire surface
    // plus exactly two dispatch entries — `git.init` and `git.commit-info`
    // (verified 2026-12-13 by extracting every npm build 0.34.0/0.34.1/
    // 0.35.0/0.35.1: all four hash to this one digest, byte-identical wire;
    // the clue share routes stay, the method-only delta never touches a
    // `/sidebar/*` literal). v0.35.x is client-only UI work over the same
    // host surface. Both additions are session-scoped git methods forwarded
    // through the same `/sidebar/api` route as every other git call.
    '7614a30a431915da': 'the 0.34.0-rc generation (0.34.0–0.35.1 identical, + git.init/git.commit-info)',
    // 0.36.0 / 0.37.0: adds five session-scoped /sidebar/api/* methods (`media.list`,
    // `fs.realpath`, `git.repositories`, `git.publish`, `selection.rewrite`)
    // and the `media` namespace in surface.ts; no new HTTP routes or
    // WebSocket upgrades. 0.37.0 targets DSH >=0.4.0-rc.1 (colon service keys
    // and client-only viewer recommendation / standalone share-download / rect
    // measure work) with an identical wire surface. The four
    // `/sidebar/clues/share/*` routes remain.
    '2a00a0507b8e4e25': 'the 0.36.0 generation (0.36.0–0.37.0 identical, + media.list/fs.realpath/git.repositories/git.publish/selection.rewrite)',
  },
  surfaceExtractor: {
    entryFile: 'lib/index.js',
    extract: (source) => {
      const surface = extractBetterSidebarSurface(source)
      if (!surfaceLooksHealthy(surface)) {
        return { ok: false, reason: `surface extractor lost the dispatch table (${surface.methods.length} methods)` }
      }
      return { ok: true, digest: betterSidebarSurfaceDigest(surface) }
    },
  },
  routes: [
    {
      // The JSON API: the method name rides the path tail, the session
      // fields ride the body top level (sessionId / rootSessionId /
      // childId — the sidechat calls).
      path: '/sidebar/api',
      match: 'prefix',
      methods: ['POST'],
      maxBody: SIDEBAR_IMAGE_PROMPT_MAX_BODY_BYTES,
      locator: { in: 'json-body', fields: ['sessionId', 'rootSessionId', 'childId'] },
      deny: ({ pathname, currentSessionId, panelHint }) => {
        const name = apiMethodOf(pathname)
        if (name === '') return undefined
        // Opening apps/URLs on the HOST is a remote-panel no: refused when
        // the browser is currently looking at a REMOTE session (the
        // request body carries no session field of its own — client.js
        // 9383-9392 — so the classify step could never tell). A LOCAL
        // session's open.external never reaches here as a refusal and
        // stays on the local machine, exactly as without zen-remote.
        // (The sidechat methods left this hook in PB-13: their child
        // sessions inherit the parent's share through `meta.parentSession`,
        // so they forward like everything else.)
        if (name === 'open.external' && currentSessionId !== undefined && isVirtual(currentSessionId)) {
          return 'remote-open-unsupported'
        }
        // 0.34.0-alpha.0: every `clues.*` method is addressed by workspaceId,
        // never a session id the bridge could authorize on (the UI sends
        // `{ workspaceId, … }` payloads; sessionId is an optional side field
        // on clues.read at most). Without the refusal, a remote panel's clue
        // traffic classifies LOCAL — the sub-client's own plugin would answer
        // with the LOCAL machine's library inside a remote session's view,
        // or a not-found the user cannot place. Refuse up front whenever the
        // browser currently looks at a remote session; the client-half
        // request hook below additionally refuses EVERY clues forward, so no
        // clue request crosses the relay even in a mixed context.
        //
        // PB-27 finding 4 (known, accepted): `currentSessionId` is the
        // BACKEND's last report — shared process-wide, up to a second stale
        // across a session switch — so this hook can misjudge in BOTH
        // directions during the overlap. That is why the primary gate moved
        // to the browser: the clue entries are hidden and every clue fetch
        // is blocked inside the page (client/adapter-rules/dsh-better-sidebar.ts / remote-fetch.ts)
        // off the SAME html attribute the panels render from, with zero lag
        // in either direction. This hook stays as belt-and-braces for clue
        // calls no entry point can account for (a foreign automation, a
        // misloaded plugin state): while the html attribute says remote the
        // report cannot be MORE wrong than the page itself, and when both
        // lag together the server-half refusal — unconditional, per-request —
        // still bounds the damage to a refusal, never a leak.
        if (name.startsWith('clues.') && currentSessionId !== undefined && isVirtual(currentSessionId)) {
          // PB-27 r4: the clue surface alone may read the browser's
          // panel hint — a truthfully-local page's annotated clue call
          // passes even while the report lags remote (the r2 finding).
          // The exact value `local` only, and only the deny judgment:
          // the ids in the payload still classify on their own below.
          if (panelHint !== 'local') {
            return 'remote-clues-unsupported'
          }
        }
        return undefined
      },
    },
    // The media route: better-sidebar registers a PREFIX, the adapter only
    // claims the EXACT documented path — a sub-path (if a future version
    // grows one) stays local rather than being guessed at.
    { path: '/sidebar/file', match: 'exact', methods: ['GET'], locator: { in: 'query', name: 'sessionId' } },
    // 0.30.0: a saved side-chat image (lib/index.js:9869-9896) — the child
    // session id rides the query; the answer is raw image bytes with no ids.
    { path: '/sidebar/sidechat-image', match: 'exact', methods: ['GET'], locator: { in: 'query', name: 'childId' } },
    // The archive download (lib/index.js:6949-6985).
    { path: '/sidebar/archive', match: 'exact', methods: ['GET'], locator: { in: 'query', name: 'sessionId' } },
    // The raw upload (lib/index.js:6905-6948): binary bytes, capped by the
    // relay's own upload budget.
    { path: '/sidebar/upload', match: 'exact', methods: ['POST'], maxBody: MAX_UPLOAD_BYTES, locator: { in: 'query', name: 'sessionId' } },
    // The raw text write (0.26.0, lib/index.js:7875-7919): the document IS
    // the POST body (text/plain — no JSON escaping layer), the session id,
    // path and a client cwd ride the QUERY. The plugin caps the body at
    // WRITE_BODY_GUARD_BYTES = 8 MiB (lib/index.js:6854); the adapter takes
    // 10 MiB — headroom over the plugin's own guard, under the relay's
    // 500 MiB upload budget.
    { path: '/sidebar/write', match: 'exact', methods: ['POST'], maxBody: 10 * 1024 * 1024, locator: { in: 'query', name: 'sessionId' } },
    // The HTML preview (lib/index.js:7026+): the session id is the FIRST
    // path segment after the prefix; the rest of the segments are the
    // preview file's relative path. Same-prefix relative resources ride
    // along (they hit the same prefix route with the same segment layout).
    { path: '/sidebar/html', match: 'prefix', methods: ['GET'], locator: { in: 'path-segment', index: 0 } },
    // Lazy chunks: client code, session-independent, LOCAL forever.
    { path: '/sidebar/bundle', match: 'prefix', methods: ['GET'], locator: { in: 'query', name: 'sessionId' }, local: true },
    // The two WebSockets (PB-13, both `registerUpgrade` EXACT registrations
    // in lib/index.js:7066-7091): the agent-opens push feed and the
    // file-tree watch. Both carry the session id in the query; both ride
    // PB-10's byte tunnel untouched — neither side parses frames, and the
    // messages need no rewriting (agent-opens pushes carry the server-real
    // sessionId but the browser never reads it — client.js:23618-23640
    // uses its own connect-time id for the scope; fs-watch frames carry
    // file paths, not session ids).
    { path: '/sidebar/ws/agent-opens', match: 'exact', methods: ['GET'], upgrade: true, locator: { in: 'query', name: 'sessionId' } },
    { path: '/sidebar/ws/fs-watch', match: 'exact', methods: ['GET'], upgrade: true, locator: { in: 'query', name: 'sessionId' } },
    // The side-chat push feed (PB-26b; lib/index.js's third registerUpgrade):
    // the upgrade URL carries NO query — the browser's first frame after the
    // handshake is `{"op":"watch","threadIds":[...]}` and the plugin pushes
    // `{"threadId":"..."}` per event. The json-body locator rides the FRAME
    // gate: the client half classifies and rewrites every watch frame (an
    // empty list — unsubscribe-all — crosses untouched), the server's send
    // gate share-checks each frame before the plugin sees it, and the
    // client.response hook below virtualizes the pushed threadId so the
    // browser's `wantedRef.includes(frame.threadId)` comparison fires.
    { path: '/sidebar/ws/sidechat', match: 'exact', methods: ['GET'], upgrade: true, locator: { in: 'json-body', fields: ['threadIds'] } },
    // 0.34.0-alpha.0: the clue pack share surface (lib/index.js
    // CLUES_SHARE_ROUTE_PATHS) — four exact POST routes taking a workspaceId
    // in the JSON body / the query, NEVER a session id. Same refusal shape
    // as the clues API methods: a remote panel must not fall through to the
    // local plugin's share service. Declared (not just omitted) precisely so
    // the deny hook intercepts them — undeclared, the interceptor never sees
    // them and the local plugin answers with the local machine's workspace.
    // The locator is a never-present query field: no real request locates
    // anything, every LOCAL request passes through untouched, and a remote
    // context is refused by the hook before locating anyway.
    // `requiresSurface` (PB-27): these routes exist only in the 0.34 wire
    // generation. Gated on that generation's digest, they enter the route
    // table ONLY when the installed build hashes to it — the ten pre-0.34
    // generations keep byte-identical route tables and digests to what
    // zen-remote shipped before 0.34 existed, so upgrading ONE end never
    // strands the other's older sidebar in the hidden regime.
    {
      path: '/sidebar/clues/share/export-preview', match: 'exact', methods: ['POST'],
      locator: { in: 'query', name: 'sessionId' }, requiresSurface: CLUES_SHARE_SURFACES,
      deny: ({ currentSessionId, panelHint }) => (currentSessionId !== undefined && isVirtual(currentSessionId) && panelHint !== 'local' ? 'remote-clues-unsupported' : undefined),
    },
    {
      path: '/sidebar/clues/share/export', match: 'exact', methods: ['POST'],
      locator: { in: 'query', name: 'sessionId' }, requiresSurface: CLUES_SHARE_SURFACES,
      deny: ({ currentSessionId, panelHint }) => (currentSessionId !== undefined && isVirtual(currentSessionId) && panelHint !== 'local' ? 'remote-clues-unsupported' : undefined),
    },
    {
      path: '/sidebar/clues/share/import-preview', match: 'exact', methods: ['POST'],
      locator: { in: 'query', name: 'sessionId' }, requiresSurface: CLUES_SHARE_SURFACES,
      deny: ({ currentSessionId, panelHint }) => (currentSessionId !== undefined && isVirtual(currentSessionId) && panelHint !== 'local' ? 'remote-clues-unsupported' : undefined),
    },
    {
      path: '/sidebar/clues/share/import', match: 'exact', methods: ['POST'],
      locator: { in: 'query', name: 'sessionId' }, requiresSurface: CLUES_SHARE_SURFACES,
      deny: ({ currentSessionId, panelHint }) => (currentSessionId !== undefined && isVirtual(currentSessionId) && panelHint !== 'local' ? 'remote-clues-unsupported' : undefined),
    },
  ],
  client: {
    request: (ctx) => {
      const name = apiMethodOf(ctx.pathname)
      // Belt over the deny hook's suspenders: a refused method refuses
      // even if a future plugin version starts carrying session fields
      // on it (which would flip it into the remote branch).
      if (name === 'open.external') return { allow: false, reason: 'remote-open-unsupported' }
      // 0.34.0-alpha.0: NO clue call or share route crosses the relay, ever. The
      // clue surface is workspace-keyed — a forwarded call would land on the
      // SERVER's clue service with the sub-client's meaningless workspaceId
      // (at best a not-found) or, worse, a coincidentally valid one. The
      // route's deny hook already refuses the remote-panel shape before
      // locating; this is the forward-path wall behind it (symmetric with
      // server.request).
      if (
        name.startsWith('clues.')
        || ctx.pathname === '/sidebar/api/clues'
        || ctx.pathname.startsWith('/sidebar/clues/share/')
      ) {
        return { allow: false, reason: 'remote-clues-unsupported' }
      }
      // Unknown method: refuse — never guess what a drifted version means.
      if (name !== '' && SIDEBAR_METHODS[name] === undefined) return { allow: false, reason: 'adapter-method-unknown' }
      // Per-method header-wait overrides (SIDEBAR_HEADER_TIMEOUTS above);
      // cancellation keeps riding the request's own abort signal, and every
      // other method keeps the relay's plain budget.
      const headerTimeoutMs = SIDEBAR_HEADER_TIMEOUTS[name]
      if (headerTimeoutMs !== undefined) return { allow: true, headerTimeoutMs }
      return { allow: true }
    },
    response: (ctx) => {
      // PB-26b: the sidechat ws PUSH frames name their thread on the TOP
      // level — `{"threadId":"<real id>"}`. The browser compares
      // `wantedRef.current.includes(frame.threadId)` against the VIRTUAL ids
      // it watched, so a real id here would silently miss every push; the
      // virtualized form rides in its place. A frame with no usable tid (a
      // non-object, or an id that is already virtual) crosses untouched.
      if (ctx.pathname === '/sidebar/ws/sidechat') {
        if (ctx.body !== null && typeof ctx.body === 'object' && !Array.isArray(ctx.body)) {
          const record = ctx.body as Record<string, unknown>
          const tid = record.threadId
          if (typeof tid === 'string' && tid !== '' && !ctx.isVirtual(tid)) {
            return { ...record, threadId: ctx.virtualize(tid) }
          }
        }
        return ctx.body
      }
      const name = apiMethodOf(ctx.pathname)
      if (name === '') return ctx.body
      const spec = SIDEBAR_METHODS[name]
      if (spec === undefined || spec.rewrite === undefined) return ctx.body
      return spec.rewrite(ctx.body, ctx)
    },
  },
  server: {
    request: (ctx) => {
      // PB-27 (0.34.0-alpha.0): the clue surface is refused on the SERVER
      // half as the boundary of last resort. The relay's share check
      // authorizes SESSIONS; the clue service is workspace-keyed, so a
      // forwarded clue call reaching the plugin would read or write
      // workspaces the shared session never authorized. The sub-client's
      // own walls (the deny hook, the forward-path refusal) are the first
      // line; this one cannot be bypassed by a stale, compromised or
      // misfiring sub-client — no clues.* call and none of the four share
      // routes ever reach the loopback. Refusing here is unconditional:
      // the loopback exists ONLY for bridged remote calls, and a clue
      // call's correct remote answer is always "unsupported".
      if (ctx.pathname.startsWith('/sidebar/api/clues.') || ctx.pathname === '/sidebar/api/clues') {
        return { allow: false, reason: 'remote-clues-unsupported' }
      }
      if (ctx.pathname.startsWith('/sidebar/clues/share/')) {
        return { allow: false, reason: 'remote-clues-unsupported' }
      }
      // Strip the client-supplied cwd: the backend resolves the working
      // directory from the (already validated) session id's own header,
      // falling back to the persisted record — a remote panel never
      // steers the server by path.
      if (ctx.pathname === '/sidebar/file' || ctx.pathname === '/sidebar/upload' || ctx.pathname === '/sidebar/write') {
        if (ctx.query.get('cwd') !== null) {
          const stripped = new URLSearchParams(ctx.query)
          stripped.delete('cwd')
          return { allow: true, query: stripped }
        }
        return { allow: true }
      }
      if (ctx.route.path === '/sidebar/api' && ctx.body !== null && typeof ctx.body === 'object' && !Array.isArray(ctx.body)) {
        const record = ctx.body as Record<string, unknown>
        // 0.28.0-alpha.0: a primed `changes.ops` asks with `wait: true` and the
        // backend parks it up to 25 s — longer than the relay's 15 s header
        // wait, so every bridged long-poll would die as request-timeout. The
        // client polls on a fixed 2.5 s interval with an in-flight guard
        // either way, so dropping `wait` degrades a remote session to the
        // 0.26 cadence (same precedent as the unbridged ws/sidechat push).
        const stripWait = apiMethodOf(ctx.pathname) === 'changes.ops' && 'wait' in record
        if ('cwd' in record || stripWait) {
          const stripped = { ...record }
          delete stripped.cwd
          if (stripWait) delete stripped.wait
          return { allow: true, body: stripped }
        }
      }
      return { allow: true }
    },
  },
}
