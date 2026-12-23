/**
 * dsh-mobile-nav, node half.
 *
 * Was an empty apply (pure client UI plugin) until S7. It now owns ONE host
 * route: the phone composer's attachment upload. The official file picker
 * opens on the machine running DSH, which is useless from a phone, and the
 * public client API has no upload verb at all — the only public browser->host
 * byte channel is `session.prompt([{type:'image',…}])`, which is images only
 * and lands as a sent message rather than a file on disk. So a non-image
 * attachment needs a route of its own, and that route belongs here rather
 * than in the gateway half of this plugin: the gateway authenticates and forwards
 * verbatim, it does not know what a session or a workspace is.
 *
 * The browser half still ships via exports["./client"], discovered through
 * the package.json dsh.client declaration.
 */

import { readFileSync } from 'node:fs'
import { lstat, mkdir, open, realpath, rm, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-session'

// The loader's volatile-only config announcement: committed volatile changes
// ride `loader/volatile-update` on the row context with the changed field
// paths. The loader package is not a dependency here, so its Events
// augmentation is restated locally to keep the ctx.on call typed.
declare module '@deepseek-ai/cordis' {
  interface Events {
    'loader/volatile-update'(paths: string[][]): void
  }
}
import { readFileConfig, resolveConfig, unwrapVolatile, servesRole, connectsRole, classifyVapidSubject, isRoutableVapidSubject, vapidSubjectFromEmail } from './config.js'
import { admitRejectionCode } from './admin-routes.js'
import type { AdminAdmission } from './admin-routes.js'
import { responseJson, sameOriginPost } from './http.js'
import { clearPairingOAuthIfMatches, readPairingOAuth, writePairingOAuth } from './state-store.js'
import type { RelayPool } from './relay-pool.js'
import type { PeerEngine } from './peer/engine.js'
import { PairingOAuthClient } from './peer/pairing-oauth.js'
import type { PairingOAuthStorage } from './peer/pairing-oauth.js'
import { volatileUpdateTouchesServerName } from './relay-client.js'
import type { RelayClient } from './relay-client.js'
import type { InterceptHandle } from './intercept.js'
import { validateSurfaceExtractor } from './plugin-adapter-core.js'
import { ADAPTERS } from './adapters/index.js'
import { compareSemver, parseSemver } from './peer/version-sync.js'
import type { BridgeDeclaration, BridgeRegistry, ZenRemoteService } from './plugin-bridge.js'
import { DEFAULT_MAX_UPLOAD_BYTES } from './upload-limits.js'
import { initRuntimeContext } from './wiring/runtime-context.js'
import { initServingNetworkAndVapid } from './wiring/network-vapid.js'
import { initPeerRelayAndHosted } from './wiring/peer-relay-hosted.js'
import {
  wireClientInterceptorsAndRoutes,
  wireFileDownloadAndShareExportRoutes,
  wireHostRoutes,
  wireRestartWatcherAndCliIpc,
} from './wiring/routes-interceptors.js'

// The plugin bridge's public types (PB-1), re-exported so another plugin's
// author can `import type { … } from 'dsh-zen-remote'` without reaching into
// lib/types. Type-only: no runtime code, no Context augmentation.
export type { BridgeDeclaration, ZenRemoteService } from './plugin-bridge.js'

// The loader's config schema (settings form) and the role normalizer live in
// src/config.ts next to the resolution they describe; re-exported so the
// plugin row's public surface stays on the main entry. The same-origin gate
// moved to src/http.ts next to the response envelope (T14) but its export
// stays here for test/upload-endpoint.test.mjs.
export { Config, resolveRole, servesRole, connectsRole, isRoutableVapidSubject, classifyVapidSubject, vapidSubjectFromEmail } from './config.js'
export { sameOriginPost } from './http.js'

// The two sub-plugin entries the host role loads. They ship as plain .mjs at
// the package root, and `..` resolves there both from this file (via the
// hand-written lan-gate.d.mts / dsh-push.d.mts declarations) and from the
// built lib/index.js (via the real files).
import * as gateway from '../lan-gate.mjs'
import * as push from '../dsh-push.mjs'

/** Exact route the phone composer POSTs one file body to. */
export const UPLOAD_ROUTE = '/_dsh/mobile-nav/upload'

/**
 * This package's own version, read once off the package root (`../package.json`
 * resolves there both from src/ under the type-stripping scripts and from the
 * built lib/ in production). The debug report's `_meta` plate carries it —
 * issue triage starts at "which build is this" — and the row-apply log line
 * stamps it. Unreadable file degrades to `'unknown'`, never throws.
 */
let pluginVersion = 'unknown'
let recommendedGatewayVersion = ''
try {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version?: unknown
    gatewayVersion?: unknown
  }
  if (typeof pkg?.version === 'string' && pkg.version !== '') pluginVersion = pkg.version
  if (typeof pkg?.gatewayVersion === 'string' && pkg.gatewayVersion !== '') recommendedGatewayVersion = pkg.gatewayVersion
} catch { /* keep defaults */ }

/**
 * The one piece of cordis the typert interception needs at RUNTIME: the
 * registered symbol under which every cordis proxy answers with its raw
 * instance (`symbols.original` in @deepseek-ai/cordis is
 * `Symbol.for('cordis.original')`). Bound LOCALLY instead of imported —
 * a runtime import would make the built lib depend on @deepseek-ai/cordis,
 * whose dev copy in this package's node_modules would shadow the host's
 * (a runtime import of @deepseek-ai/cordis would do exactly that). Registered
 * symbols are shared across module copies by design, so the lookup is
 * identity-exact; if cordis ever renames the key the lookup yields
 * undefined and the interception reports a refused install instead of
 * misbehaving.
 */
const symbols = { original: Symbol.for('cordis.original') } as const

/** Exact route the browser GETs the plugin row's client-facing knobs from.
 * The client bundle ships statically and never sees the row config, so the
 * host republishes the client-relevant subset here (issue #2). */
export const CLIENT_CONFIG_ROUTE = '/_dsh/mobile-nav/client-config'

/** Workspace-relative directory uploads land in (also the `@` prefix the composer inserts). */
export const UPLOAD_DIR = '.dsh-uploads'

// The phone composer's default body cap lives in upload-limits.ts with the
// plugin's other upload numbers (the comment there spells out why this must
// stay phone-only and never size the relay); re-exported so the main entry's
// public surface keeps the name.
export { DEFAULT_MAX_UPLOAD_BYTES }

/** Longest filename, in bytes, that survives sanitization (ext4/APFS leaf limit is 255). */
const MAX_NAME_BYTES = 180

/** Longest leaf name, in UTF-8 bytes, that the phone composer keeps un-compacted. */
const COMPACT_NAME_BYTES = 16

/** Distinct leaf names tried before a collision is given up on. */
const MAX_COLLISION_TRIES = 100

/**
 * The client role's relay client (T23a), created inside apply() and kept on
 * the module so other halves of the plugin can reach it without reaching
 * into a context. T23b's request interception reads it through
 * {@link getRelayClient}; it stays undefined on the host role (and in
 * compositions that never ran this module's apply).
 */
let clientRelayClient: RelayClient | undefined

/** The live client-role relay client, if one was built. MS-5: the wiring no
 * longer builds one — the relay POOL below replaced it — so this stays
 * undefined in production compositions; the getter (and the client-routes
 * option of the same shape) remain for the single-client contract's old
 * consumers and tests. */
export function getRelayClient(): RelayClient | undefined {
  return clientRelayClient
}

/**
 * The client role's relay pool (MS-5), created inside apply() and kept on
 * the module so the debug-report wiring or a later half can reach it without
 * reaching into a context. Undefined on a pure host role (and in
 * compositions that never ran this module's apply), and — identity-guarded
 * in the disposal effect — after the row that owned a pool was unloaded or
 * reloaded (the same identity-guard discipline the relay client's slot follows).
 */
let clientRelayPool: RelayPool | undefined

/** The live client-role relay pool, if one was built. */
export function getRelayPool(): RelayPool | undefined {
  return clientRelayPool
}

/**
 * The peer-role engine, created inside apply() when the row's role is
 * `'peer'`: gateway WS control link, local TOFU anchoring, punch/mux paths
 * and the pool's virtual mounts all live behind it. Same slot discipline as
 * the pool — identity-guarded in the disposal effect, so a reloaded row
 * never leaves a stale engine here. Undefined on every other role.
 */
let livePeerEngine: PeerEngine | undefined

/** The live peer-role engine, if one was built. */
export function getPeerEngine(): PeerEngine | undefined {
  return livePeerEngine
}

/**
 * The plugin bridge's declaration registry (PB-1), created inside apply() on
 * BOTH roles and kept on the module so later tasks (the handshake's plugins
 * table, the client-side rewrite) can reach it without reaching into a
 * context. Undefined in compositions that never ran this module's apply, and
 * — identity-guarded below — after the row that owned a registry was
 * unloaded or reloaded, so a reloaded row never leaves a stale table where
 * the getter can hand it out (the same identity-guard discipline).
 */
let bridgeRegistry: BridgeRegistry | undefined

/** The live bridge registry, if a plugin row is currently applied. */
export function getBridgeRegistry(): BridgeRegistry | undefined {
  return bridgeRegistry
}

interface SharedPairingClientEntry {
  client: PairingOAuthClient
  refs: number
}
const sharedPairingClients = new Map<string, SharedPairingClientEntry>()

/** Overlapping apply() rows (hot reload) share ONE credential manager
 * per normalized state file; the client is disposed only when the last row
 * generation releases it. */
function acquireSharedPairingClient(
  stateFile: string,
  storage: PairingOAuthStorage,
): { client: PairingOAuthClient; release: () => void } {
  let entry = sharedPairingClients.get(stateFile)
  if (entry === undefined) {
    entry = { client: new PairingOAuthClient((url, init) => fetch(url, init), storage), refs: 0 }
    sharedPairingClients.set(stateFile, entry)
  }
  entry.refs += 1
  const owned = entry
  let released = false
  return {
    client: owned.client,
    release: () => {
      if (released) return
      released = true
      const current = sharedPairingClients.get(stateFile)
      if (current !== owned) return
      owned.refs -= 1
      if (owned.refs > 0) return
      sharedPairingClients.delete(stateFile)
      owned.client.dispose()
    },
  }
}

/** Host half config. Every field below arrives through the loader as a
 * volatile live reference — a `{ get() }` wrapper over the stored value, not
 * the value itself (src/config.ts explains why every field is volatile) — so
 * the types name the value each field RESOLVES to, and every read goes
 * through `unwrapVolatile` at use time (this file's route handlers) or
 * through `resolveConfig`, which unwraps per field (T17b). */
export interface MobileNavConfig {
  /** Which parts of the plugin run in this DSH process. `'host'` — the
   * default, and the fallback for any value that is not exactly `'client'` —
   * additionally loads the gateway and push sub-plugins; `'client'` mounts
   * only the three host routes, for setups where another DSH process owns
   * the channel. Volatile: resolved per use, never snapshotted. */
  role?: unknown
  /** Max upload body in bytes; larger bodies get 413. Default {@link DEFAULT_MAX_UPLOAD_BYTES}.
   * Volatile: re-read per request through `unwrapVolatile`. */
  maxUploadBytes?: unknown
  /** Fold each turn's process at every viewport width, not just below the
   * phone breakpoint. Default false (phone-only). A browser can still opt
   * itself in via `?mobile-nav-turn-fold=1` when this is off. Volatile:
   * re-read per request through `unwrapVolatile`. */
  turnFoldDesktop?: unknown
  /** Hide remote workspaces with no active sessions from the sidebar tree and
   * mobile workspace filter drawer while keeping New Session pickers complete.
   * Default true. Volatile: re-read per request. */
  hideInactiveRemoteWorkspaces?: unknown
  /** Calibration for the composer lift used when a phone's keyboard is
   * invisible to the browser (src/client/effects/keyboard-avoid.ts). Leave
   * every one of these unset to keep the shipped estimate — the route omits
   * what the row never set, and the client half owns the defaults, so there
   * is one place each default is written.
   *
   * Share of the layout viewport the estimated lift starts from (shipped
   * 0.42). Clamped to 0-1. Volatile: re-read per request. */
  keyboardLiftRatio?: unknown
  /** Ceiling on that estimate in CSS pixels (shipped 400). Clamped to 0-2000.
   * Volatile: re-read per request. */
  keyboardLiftMaxPx?: unknown
  /** Extra clearance above a keyboard the browser DID react to, Android only
   * (shipped 15). Clamped to 0-200. Volatile: re-read per request. */
  keyboardSafetyPadPx?: unknown
}

/**
 * One configured number on its way to the browser, clamped into a band that
 * cannot break the composer — a ratio of 5 or a 9000px lift would push the
 * input clean off the screen with no way back except editing the YAML again.
 * Absent from the result when the row left it unset or wrote something that
 * is not a finite number, which leaves the client on its shipped default.
 *
 * Exported for test/mobile-viewport-compat.test.mjs — this is the trust boundary
 * between a hand-edited YAML row and the browser, so it is asserted directly.
 */
export function clamped(key: string, value: number | undefined, min: number, max: number): Record<string, number> {
  if (typeof value !== 'number' || !Number.isFinite(value)) return {}
  return { [key]: Math.min(Math.max(value, min), max) }
}

/**
 * One rejection carrying the status the client should see.
 *
 * Fields are assigned in the body rather than declared as constructor
 * parameter properties: `test/upload-endpoint.test.mjs` imports this
 * module through Node's strip-only type stripping, which rejects that syntax.
 */
class UploadError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'UploadError'
    this.status = status
    this.code = code
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && (error as { code?: unknown }).code === code
}

/**
 * Reject a resolved path that is not rooted below the expected directory.
 * @param root - the directory the target must stay inside.
 * @param target - the resolved candidate path.
 * @throws when the target escapes the root.
 */
export function ensurePathInside(root: string, target: string): void {
  const rel = relative(root, target)
  if (rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) {
    throw new UploadError(400, 'path-escape', `resolved upload path escapes its workspace root: ${target}`)
  }
}

/**
 * Convert an untrusted browser label into one portable leaf filename.
 *
 * Everything that could steer the write out of the upload directory is gone
 * after this: only the basename survives (so `../../etc/passwd` becomes
 * `passwd`), separators and control characters become `_`, leading dots are
 * dropped, and the Windows reserved device names are prefixed. Whitespace
 * folds to `_` rather than being kept: the client appends the result to the
 * composer draft as an `@path` mention, and a mention with a space in it is
 * broken for the agent reading it, not just for the chip parser. Length is
 * capped in BYTES because the label arrives as UTF-8.
 * @param raw - browser-supplied filename.
 * @returns a single safe leaf name, never empty.
 */
export function safeUploadName(raw: string): string {
  const leaf = basename(raw.replaceAll('\\', '/')).normalize('NFC')
  let cleaned = leaf
    .replace(/[<>:"|?*\u0000-\u001f/\\]/gu, '_')
    .replace(/\s+/gu, '_')
    .replace(/^\.+/u, '')
    .trim()
    .replace(/[. ]+$/u, '')
  if (/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(cleaned)) cleaned = `_${cleaned}`
  const candidate = cleaned === '' ? 'upload.bin' : cleaned
  if (Buffer.byteLength(candidate) <= MAX_NAME_BYTES) return candidate
  const extension = extname(candidate).slice(0, 20)
  const budget = Math.max(1, MAX_NAME_BYTES - Buffer.byteLength(extension))
  let stem = candidate.slice(0, Math.max(1, candidate.length - extension.length))
  while (Buffer.byteLength(stem) > budget) stem = stem.slice(0, -1)
  return `${stem}${extension}`
}

/**
 * Compact a sanitized leaf filename into a short, predictable ASCII leaf.
 *
 * Names at or under 16 UTF-8 bytes pass through untouched so the common case
 * (`notes.txt`, `照片_(1).png`) keeps the browser's own label. Longer names
 * collapse to `prefix-hash4.ext`: a short ASCII stem prefix, a 4-hex sha256
 * digest of the full safe name (two different long names cannot share a leaf),
 * and the original extension when it fits cleanly. `openUnique` still appends
 * `-1`, `-2`, ... when the same long name is uploaded twice.
 * @param safeName - output of {@link safeUploadName}.
 * @returns the leaf name to write, at most 16 UTF-8 bytes before collision suffixes.
 */
export function compactUploadName(safeName: string): string {
  if (Buffer.byteLength(safeName) <= COMPACT_NAME_BYTES) return safeName
  const digest = createHash('sha256').update(safeName).digest('hex').slice(0, 4)
  const rawExtension = extname(safeName)
  const extensionFits = rawExtension !== ''
    && rawExtension.startsWith('.')
    && Buffer.byteLength(rawExtension) <= COMPACT_NAME_BYTES - 5 - 1
  const extension = extensionFits ? rawExtension : ''
  const stem = rawExtension === '' ? safeName : safeName.slice(0, safeName.length - rawExtension.length)
  const budget = COMPACT_NAME_BYTES - 5 - Buffer.byteLength(extension)
  let prefix = ''
  for (const ch of stem) {
    if (!/[A-Za-z0-9_-]/.test(ch)) continue
    prefix += ch
    if (prefix.length >= budget) break
  }
  prefix = prefix.slice(0, budget)
  if (prefix === '') prefix = budget >= 4 ? 'file' : 'f'
  return `${prefix}-${digest}${extension}`
}

function singleQuery(url: URL, key: string): string {
  const values = url.searchParams.getAll(key)
  const value = values[0]
  if (values.length !== 1 || value === undefined || value === '') {
    throw new UploadError(400, 'bad-request', `${key} is required exactly once`)
  }
  return value
}

/** Create the directory if absent, then prove it is a real directory inside the workspace. */
async function ensureManagedDirectory(workspace: string, path: string): Promise<string> {
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (error) {
    if (!isErrnoCode(error, 'EEXIST')) throw error
  }
  const entry = await lstat(path)
  // A symlink here would be the one way a prior workspace write could still
  // redirect the bytes elsewhere — realpath alone would happily follow it.
  if (entry.isSymbolicLink()) {
    throw new UploadError(400, 'path-escape', `upload directory is a symbolic link: ${path}`)
  }
  if (!entry.isDirectory()) throw new UploadError(400, 'path-escape', `upload path is not a directory: ${path}`)
  const canonical = await realpath(path)
  ensurePathInside(workspace, canonical)
  await ensureSelfIgnoring(canonical)
  return canonical
}

/**
 * Drop a self-ignoring `.gitignore` (`*` + `!.gitignore`) next to the
 * upload directory's creation, so dropped files never surface as untracked
 * entries in the session workspace — an agent's `git add -A` would
 * otherwise commit the user's uploads. `wx` keeps a pre-existing
 * (user-customized) file untouched; in a non-git workspace the file is an
 * inert no-op. Best-effort only: a read-only directory still receives the
 * upload route's own error, never a new one from here.
 */
async function ensureSelfIgnoring(directory: string): Promise<void> {
  try {
    await writeFile(join(directory, '.gitignore'), '*\n!.gitignore\n', { flag: 'wx', mode: 0o644 })
  } catch (error) {
    if (!isErrnoCode(error, 'EEXIST') && !isErrnoCode(error, 'EROFS') && !isErrnoCode(error, 'EACCES') && !isErrnoCode(error, 'EPERM')) throw error
  }
}

interface UploadRoot {
  /** Canonical directory the bytes are written into. */
  writeRoot: string
  /** The same directory as the user sees it (pre-realpath), for the returned relative path. */
  visibleRoot: string
}

/**
 * Resolve (and create) the upload directory of one live session.
 * @param ctx - host context carrying the sessions service.
 * @param sessionId - the session whose workspace receives the file.
 * @returns the canonical and visible upload directories.
 * @throws 404 when no live session has that id.
 */
async function sessionUploadRoot(ctx: Context, sessionId: string): Promise<UploadRoot> {
  const session = ctx.sessions.get(sessionId as never)
  if (session === undefined) throw new UploadError(404, 'session-not-found', `live Session not found: ${sessionId}`)
  const cwd = session.header.cwd
  if (cwd === undefined || !isAbsolute(cwd)) {
    throw new UploadError(404, 'session-not-found', `Session has no absolute workspace: ${sessionId}`)
  }
  const visibleWorkspace = resolve(cwd)
  const workspace = await realpath(visibleWorkspace)
  const visibleRoot = join(visibleWorkspace, UPLOAD_DIR)
  const writeRoot = await ensureManagedDirectory(workspace, visibleRoot)
  return { writeRoot, visibleRoot }
}

/**
 * Claim one not-yet-existing leaf name, suffixing `-1`, `-2`, … on collision.
 * `wx` makes the claim atomic, so two concurrent uploads of the same name
 * cannot both win the same path.
 */
async function openUnique(
  directory: string,
  filename: string,
  maxLeafBytes?: number,
): Promise<{ handle: FileHandle; path: string }> {
  const extension = extname(filename)
  const stem = filename.slice(0, filename.length - extension.length) || 'upload'
  for (let n = 0; n < MAX_COLLISION_TRIES; n += 1) {
    const candidate = n === 0
      ? `${stem}${extension}`
      : maxLeafBytes === undefined
        ? `${stem}-${n}${extension}`
        : duplicateCompactedName(stem, extension, n, maxLeafBytes)
    const path = join(directory, candidate)
    ensurePathInside(directory, path)
    try {
      return { handle: await open(path, 'wx', 0o600), path }
    } catch (error) {
      if (!isErrnoCode(error, 'EEXIST')) throw error
    }
  }
  throw new UploadError(409, 'name-taken', `too many files named like ${filename}`)
}

/**
 * Add the `-n` duplicate suffix to a compacted leaf while staying inside the
 * compact byte budget: trim trailing characters from the ASCII prefix before
 * `-hash4`, keeping `-hash4`, `-n`, and the extension intact. When even a
 * one-character prefix cannot coexist with hash, suffix, and extension, drop
 * the extension rather than exceed the budget.
 */
function duplicateCompactedName(stem: string, extension: string, n: number, maxLeafBytes: number): string {
  const match = /^(.*)-([0-9a-f]{4})$/u.exec(stem)
  const prefix = match?.[1]
  const hash = match?.[2]
  if (prefix === undefined || hash === undefined) return `${stem}-${n}${extension}`
  const suffix = `-${n}`
  const fixed = `-${hash}${suffix}${extension}`
  const budget = maxLeafBytes - Buffer.byteLength(fixed)
  if (budget >= 1) {
    let trimmed = prefix
    while (trimmed.length > 1 && Buffer.byteLength(trimmed) > budget) trimmed = trimmed.slice(0, -1)
    if (Buffer.byteLength(trimmed) <= budget) return `${trimmed}${fixed}`
  }
  const noExtensionFixed = `-${hash}${suffix}`
  const noExtensionBudget = maxLeafBytes - Buffer.byteLength(noExtensionFixed)
  let trimmed = prefix
  while (trimmed.length > 1 && Buffer.byteLength(trimmed) > noExtensionBudget) trimmed = trimmed.slice(0, -1)
  if (trimmed !== '' && Buffer.byteLength(trimmed) <= noExtensionBudget) return `${trimmed}${noExtensionFixed}`
  const fallback = /[A-Za-z0-9_-]/.test(prefix[0] ?? '') ? (prefix[0] as string) : 'f'
  return `${fallback}${noExtensionFixed}`
}

/**
 * Stream the request body onto disk under a running byte cap.
 * @param req - the request whose body is the file.
 * @param directory - canonical upload directory.
 * @param filename - sanitized leaf name.
 * @param maxBytes - hard cap; exceeding it aborts and unlinks.
 * @param maxLeafBytes - compacted leaf budget; when set, duplicate suffixes
 *   trim the prefix instead of growing past it.
 * @returns the absolute path written and its byte count.
 */
async function writeUpload(
  req: IncomingMessage,
  directory: string,
  filename: string,
  maxBytes: number,
  maxLeafBytes?: number,
): Promise<{ path: string; bytes: number }> {
  const declared = req.headers['content-length']
  const expected = declared === undefined ? undefined : Number(declared)
  if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0)) {
    throw new UploadError(400, 'bad-request', 'Content-Length is not a byte count')
  }
  // Reject the oversized upload before a single byte is read, so the phone
  // gets its 413 without spending the whole body on the radio.
  if (expected !== undefined && expected > maxBytes) {
    throw new UploadError(413, 'too-large', `upload exceeds the ${maxBytes}-byte limit`)
  }

  const { handle, path } = await openUnique(directory, filename, maxLeafBytes)
  let received = 0
  try {
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
      received += bytes.length
      // Chunked bodies declare no length, so the cap must also hold here.
      if (received > maxBytes) throw new UploadError(413, 'too-large', `upload exceeds the ${maxBytes}-byte limit`)
      await handle.write(bytes)
    }
    if (expected !== undefined && received !== expected) {
      throw new UploadError(400, 'truncated', `upload body size mismatch: expected ${expected}, received ${received}`)
    }
    await handle.close()
    return { path, bytes: received }
  } catch (error) {
    await handle.close().catch(() => {})
    await rm(path, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Handle one `POST {@link UPLOAD_ROUTE}?session=<id>&name=<file>` request.
 *
 * Exported so an integration check can drive it with a plain node:http server
 * and a fake sessions service instead of booting a harness.
 * @param ctx - host context carrying the sessions service and logger.
 * @param maxBytes - body cap.
 * @param req - inbound request; its body is the raw file.
 * @param res - the response this call owns end to end.
 * @param admit - DSH's connection-service admission, passed by the apply()
 *   wiring (T17): webServer routes skip DSH's /api authentication, so every
 *   request must ask the connection service itself, its refusal relayed
 *   verbatim — same first wall as the admin and client routes. Optional only
 *   for the direct-drive check scripts; production always passes it.
 * @param warn - where the rejection line goes. apply() passes its double-
 *   writer (context logger + the CU-1 log ring), so a rejected upload — the
 *   very path issue #49 is triaged on — shows up in the debug report. The
 *   ring is per-apply on purpose (a row reload clears it), which is why it
 *   arrives as a parameter instead of a module singleton. Defaults to the
 *   context logger for the direct-drive check scripts.
 */
export async function handleUpload(
  ctx: Context,
  maxBytes: number,
  req: IncomingMessage,
  res: ServerResponse,
  admit?: (req: IncomingMessage) => AdminAdmission,
  warn?: (format: string, ...args: unknown[]) => void,
): Promise<void> {
  if (admit !== undefined) {
    const admission = admit(req)
    if ('rejection' in admission) {
      responseJson(res, admission.rejection, {
        ok: false,
        error: { code: admitRejectionCode(admission.rejection) },
      })
      return
    }
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
    return
  }
  if (!sameOriginPost(req)) {
    const error = { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' }
    responseJson(res, 403, { ok: false, error })
    return
  }
  try {
    const url = new URL(req.url ?? UPLOAD_ROUTE, 'http://dsh.internal')
    const sessionId = singleQuery(url, 'session')
    const safeName = safeUploadName(singleQuery(url, 'name'))
    const filename = compactUploadName(safeName)
    const maxLeafBytes = Buffer.byteLength(safeName) > COMPACT_NAME_BYTES ? COMPACT_NAME_BYTES : undefined
    const root = await sessionUploadRoot(ctx, sessionId)
    const written = await writeUpload(req, root.writeRoot, filename, maxBytes, maxLeafBytes)
    const leaf = basename(written.path)
    responseJson(res, 201, {
      ok: true,
      relPath: `${UPLOAD_DIR}/${leaf}`,
      absolutePath: join(root.visibleRoot, leaf),
      filename: leaf,
      bytes: written.bytes,
    })
  } catch (error) {
    const status = error instanceof UploadError ? error.status : 400
    const code = error instanceof UploadError ? error.code : 'upload-rejected'
    if (warn !== undefined) warn('dsh-mobile-nav upload rejected: %s', message(error))
    else ctx.logger.warn('dsh-mobile-nav upload rejected: %s', message(error))
    responseJson(res, status, { ok: false, error: { code, message: message(error) } })
  }
}

/** WebRoute extended with DSH 0.2.2-rc.2+ `auth` policy (ignored on older hosts). */
type WebRouteWithAuth = Parameters<Context['webServer']['register']>[0] & {
  auth?: 'anonymous' | 'required' | 'deny'
}

/**
 * Wrap `connection.admit(req)` in an optional `connection.authentication` sub-fiber
 * so Cordis 4.2 permits nested service reads on DSH >=0.2.2-rc.2 without blocking
 * route registration on DSH 0.2.1–0.2.2-rc.1 hosts, and enforce `owner` principal
 * when `peer.principal` is present.
 * @param routeCtx - inject context that already declared `connection`.
 * @returns admission wrapper relaying rejections and enforcing `owner` principal.
 */
export function createAdmitFn(routeCtx: Context): (req: IncomingMessage) => AdminAdmission {
  let subFiberAdmit: ((req: IncomingMessage) => AdminAdmission) | undefined
  routeCtx.inject(['connection.authentication'], (authCtx) => {
    subFiberAdmit = (req) => authCtx.connection.admit(req)
    authCtx.effect(() => () => { subFiberAdmit = undefined })
  })
  return (req) => {
    const admission = subFiberAdmit ? subFiberAdmit(req) : routeCtx.connection.admit(req)
    if ('rejection' in admission) return admission
    const principal = (admission.peer as { principal?: { kind?: unknown } } | null | undefined)?.principal
    if (principal !== undefined && principal.kind !== 'owner') return { rejection: 403 }
    return admission
  }
}

export const REMOTE_ENVIRONMENTS_MIN_DSH_VERSION = '0.2.3-alpha.4'

export function detectRemoteEnvironmentsSupported(
  dshVersion: string,
  reflect: () => { get(name: string): unknown } | undefined,
): boolean | undefined {
  if (parseSemver(dshVersion) !== null && compareSemver(dshVersion, REMOTE_ENVIRONMENTS_MIN_DSH_VERSION) < 0) {
    return false
  }
  try {
    const typert = reflect()?.get('typert') as { local?: { list?: () => unknown } } | undefined
    const list = typert?.local?.list
    if (typeof list !== 'function') return undefined
    const descriptors = list.call(typert?.local)
    if (!Array.isArray(descriptors) || descriptors.length === 0) return undefined
    return descriptors.some(
      (d) =>
        typeof d === 'object'
        && d !== null
        && ((d as { namespace?: unknown }).namespace === 'environmentOption'
          || (d as { namespace?: unknown }).namespace === 'execHostOption'
          || (d as { service?: unknown }).service === 'environmentOption'
          || (d as { service?: unknown }).service === 'execHostOption'
          || (typeof (d as { id?: unknown }).id === 'string'
            && ((d as { id: string }).id.startsWith('@deepseek-ai/dsh-client-ui-environment#')
              || (d as { id: string }).id.startsWith('@deepseek-ai/dsh-experimental-client-ui-environment#')
              || (d as { id: string }).id.startsWith('@deepseek-ai/dsh-client-ui-exec-host#')
              || (d as { id: string }).id.startsWith('@deepseek-ai/dsh-experimental-client-ui-exec-host#')))),
    )
  } catch {
    return undefined
  }
}

/** Resolve the wire-surface digest an adapter must offer for the installed
 * version: unlisted versions and adapters declaring generation-gated
 * (`requiresSurface`) routes need one, while a listed adapter without gated
 * routes needs none. The extractor is pure over the entry file's source;
 * reading the file and validating the result stays here so every failure
 * warns and yields no digest, which leaves normalizeAdapter to refuse closed
 * rather than bridging a partial route table. A valid result is strictly
 * `{ ok: true, digest: string }` with a 16-hex digest — no implicit
 * conversion of array/String-object digests or truthy non-boolean `ok`. */
export function resolveAdapterSurfaceDigest(
  adapter: {
    plugin: string
    versions: readonly string[]
    routes: readonly { requiresSurface?: unknown }[]
    surfaceExtractor?: unknown
  },
  installedVersion: string,
  found: { dir?: unknown } | undefined,
  warn: (text: string) => void,
): string | undefined {
  const unlisted = !adapter.versions.includes(installedVersion)
  const needsSurface = unlisted || adapter.routes.some((route) => route.requiresSurface !== undefined)
  if (!needsSurface) return undefined
  const extractor = validateSurfaceExtractor(adapter.surfaceExtractor)
  if (extractor === undefined) {
    warn(`${adapter.plugin}: version ${installedVersion} ${unlisted ? 'is unlisted' : 'declares requiresSurface routes'} and has no surface extractor`)
    return undefined
  }
  const dir = typeof found?.dir === 'string' && found.dir !== '' ? found.dir : undefined
  if (dir === undefined) {
    warn(`${adapter.plugin}: version ${installedVersion} is ${unlisted ? 'unlisted' : 'listed'} and packageOf gave no dir; no surface digest to offer`)
    return undefined
  }
  const entryPath = join(dir, extractor.entryFile)
  let source: string
  try {
    source = readFileSync(entryPath, 'utf8')
  } catch (error) {
    warn(`${adapter.plugin}: cannot read ${entryPath} for a surface digest: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  let result: unknown
  try {
    result = extractor.extract(source)
  } catch (error) {
    warn(`${adapter.plugin}: surface extractor threw on ${entryPath}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  if (result === null || typeof result !== 'object') {
    warn(`${adapter.plugin}: surface extractor returned ${result === null ? 'null' : typeof result} instead of a result object — treating as unknown surface`)
    return undefined
  }
  const record = result as { ok?: unknown; digest?: unknown; reason?: unknown }
  const ok = record.ok
  if (ok === false) {
    const reason = typeof record.reason === 'string' && record.reason !== '' ? record.reason : 'unhealthy surface'
    warn(`${adapter.plugin}: ${reason} — treating as unknown surface`)
    return undefined
  }
  if (ok !== true) {
    const shownOk = typeof ok === 'string' ? JSON.stringify(ok) : `(type ${typeof ok})`
    warn(`${adapter.plugin}: surface extractor returned invalid ok ${shownOk} — treating as unknown surface`)
    return undefined
  }
  const digest = record.digest
  if (typeof digest !== 'string' || !/^[0-9a-f]{16}$/u.test(digest)) {
    const shownDigest = typeof digest === 'string' ? JSON.stringify(digest) : `(type ${typeof digest})`
    warn(`${adapter.plugin}: surface extractor returned invalid digest ${shownDigest} — treating as unknown surface`)
    return undefined
  }
  return digest
}

/**
 * Host half: mount the upload route wherever a webServer and live sessions
 * exist. Both are injected INSIDE apply rather than declared as a top-level
 * `inject`, so the plugin row still loads (and the browser half still ships)
 * in a composition without them — Electron carries no webServer.
 *
 * On the host role (the default) this row also loads the gateway and push
 * sub-plugins, each with the RESOLVED config — every field merged from env >
 * row > lan-gate.config.json > defaults (src/config.ts) — not the raw row,
 * so the halves see the same effective values the row does. Cordis honors a
 * sub-plugin's own `inject` before calling its apply and routes fiber
 * failures into the context logger, so a fire-and-forget call is the whole
 * contract. The route tests' fake contexts carry a no-op `plugin` for it.
 * @param ctx - host plugin context.
 * @param config - the plugin row config as the loader handed it over (see
 *   {@link MobileNavConfig}): every field is a volatile live reference
 *   (`{ get() }` wrapper, T17), so nothing here is snapshotted —
 *   `resolveConfig` merges the row with `lan-gate.config.json` and the
 *   environment per read, and the route handlers unwrap their knobs per
 *   request.
 */
export function apply(ctx: Context, config: MobileNavConfig = {}): void {
  // Stage 1: runtime environment, log ring, dynamic volatile config, telemetry,
  // and plugin bridge registry / adapter registration.
  const rt = initRuntimeContext(ctx, config as Record<string, unknown>, {
    pluginVersion,
    recommendedGatewayVersion,
    rawAdapters: ADAPTERS,
    resolveAdapterSurfaceDigest,
    setBridgeRegistry: (next) => { bridgeRegistry = next },
    getBridgeRegistry: () => bridgeRegistry,
    getLivePeerEngine: () => livePeerEngine,
    getClientRelayPool: () => clientRelayPool,
  })
  const { effective, getConfig, logWarn, telemetryClient } = rt

  // One shared renewable OAuth credential manager for this row generation:
  // the serving half's VAPID auto-fill, the web client routes and the CLI IPC
  // delegate all coordinate through the same single-flight refresh lock and
  // atomic state-file writer.
  const sharedPairingStateFile = rt.sharedPairingStateFile
  const sharedPairingLease = acquireSharedPairingClient(sharedPairingStateFile, {
    load: () => readPairingOAuth(sharedPairingStateFile),
    save: (record) => { writePairingOAuth(sharedPairingStateFile, record) },
    clear: () => { writePairingOAuth(sharedPairingStateFile, undefined) },
    clearIfMatches: (expected) => { clearPairingOAuthIfMatches(sharedPairingStateFile, expected) },
  })
  const sharedPairingClient = sharedPairingLease.client

  // Stage 2 (serving role): LAN/Tailscale probing, VAPID sync, gateway & push
  // sub-plugins, share-store / activity hooks, and managed ingress managers.
  if (servesRole(effective.values.role)) {
    const oauthVapidClient = sharedPairingClient
    const vapidConfigBlocksOAuth = (): boolean => {
      const resolved = resolveConfig(config, readFileConfig(), process.env)
      return resolved.sources.vapidSubject !== 'default' && isRoutableVapidSubject(resolved.values.vapidSubject)
    }
    const vapidStatusConfig = () => {
      const resolved = resolveConfig(config, readFileConfig(), process.env)
      return {
        configured: resolved.values.vapidSubject,
        configuredSource: resolved.sources.vapidSubject,
      }
    }
    const getVapidSubjectExplicit = () => getConfig().sources.vapidSubject !== 'default'
    const serving = initServingNetworkAndVapid(rt, {
      gatewayPlugin: gateway,
      pushPlugin: push,
      oauthClient: oauthVapidClient,
      getVapidSubjectExplicit,
      vapidConfigBlocksOAuth,
      buildOAuthVapidPayload: (vapidSubject) => ({ vapidSubject, source: 'oauth-auto' }),
      detectRemoteEnvironmentsSupported,
      clearStaleClientSlots: () => {
        clientRelayClient = undefined
        clientRelayPool = undefined
      },
    })
    const { verification, vapidSync } = serving
    const { getVapidSubjectStatus } = {
      getVapidSubjectStatus: () => classifyVapidSubject({
        ...vapidStatusConfig(),
        oauthAuto: vapidSync.getOAuthVapidSubject(),
        hostedFallback: rt.servingHostedVapidSubject?.(),
      }),
    }
    const { check: verifyCheck }: { check: typeof verification.check } = {
      check: (options) => verification.check(options),
    }

    // Stage 4a (serving role): admin, hosted-internal, wizard, idle sweeper,
    // relay, and host-only client routes.
    wireHostRoutes(rt, serving, {
      createAdmitFn,
      getVapidSubjectStatus,
      verifyCheck,
    })
  }

  // Stage 3 (connects role): Relay pool, Peer engine, Hosted PWA binding, and
  // session inventory tracking; followed by Stage 4b interceptors & routes.
  if (connectsRole(effective.values.role)) {
    const row = config as Record<string, unknown>
    let interceptHandle: InterceptHandle | undefined
    const peerStage = initPeerRelayAndHosted(rt, {
      getInterceptHandle: () => interceptHandle,
      setClientRelayPool: (pool) => { clientRelayPool = pool },
      getClientRelayPool: () => clientRelayPool,
      setLivePeerEngine: (engine) => { livePeerEngine = engine },
      getLivePeerEngine: () => livePeerEngine,
      createGetIceServers: (activeHostedManager) => ({
        getIceServers: () => activeHostedManager()?.assignment?.iceServers ?? [],
      }).getIceServers,
    })
    const { relayPool, peerEngine, syncPeerGatewayControl } = peerStage

    ctx.effect(() => {
      try {
        const off = ctx.on('loader/volatile-update', (paths) => {
          peerEngine?.refreshMounts()
          syncPeerGatewayControl()
          if (!volatileUpdateTouchesServerName(paths)) return
          const name = unwrapVolatile(row.serverName)
          if (typeof name === 'string' && name.trim() !== '') {
            relayPool.queueDeviceNameAll(name)
            peerEngine?.announceSelfName(name)
          }
        })
        return () => {
          off()
        }
      } catch (error) {
        logWarn('dsh-zen-remote: cannot listen on "loader/volatile-update" for relay credentials: %s', message(error))
        return () => {}
      }
    }, 'dsh-zen-remote: relay credentials watcher')

    // Stage 4b (connects role): three interceptors (typertGateway, fetch-route,
    // plugin-route) and client HTTP routes.
    wireClientInterceptorsAndRoutes(rt, peerStage, {
      createAdmitFn,
      getInterceptHandle: () => interceptHandle,
      setInterceptHandle: (handle) => { interceptHandle = handle },
      extraClientOptions: {
        pairingClient: sharedPairingClient,
      },
    })
  }

  // Stage 4c: OAuth renewal, restart watcher, CLI IPC server, and unified dispose.
  ctx.effect(() => {
    sharedPairingClient.startBackgroundRenewal()
    return () => {
      sharedPairingLease.release()
    }
  }, 'dsh-zen-remote: oauth background renewal')

  wireRestartWatcherAndCliIpc(rt, {
    getExtra: () => ({ vapidSubjectExplicit: getConfig().sources.vapidSubject !== 'default' }),
  })

  // Stage 4d: shared upload, file-download, client-config, and share-export routes.
  ctx.inject(['webServer', 'sessions', 'connection'], (webCtx) => {
    const admit = createAdmitFn(webCtx)
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: UPLOAD_ROUTE,
      handler: (req, res) => {
        const rawMax: unknown = unwrapVolatile(config.maxUploadBytes)
        const maxBytes = typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax > 0
          ? rawMax
          : DEFAULT_MAX_UPLOAD_BYTES
        res.once('finish', () => {
          if (res.statusCode >= 500) {
            telemetryClient.recordError({ subsystem: 'share_export', errorCode: 'upload_failed', httpStatus: res.statusCode })
          }
        })
        return handleUpload(
          webCtx,
          maxBytes,
          req,
          res,
          (admitReq) => admit(admitReq),
          logWarn,
        )
      },
    }), 'dsh-mobile-nav: upload route')
  })

  wireFileDownloadAndShareExportRoutes(rt, createAdmitFn)

  ctx.inject(['webServer'], (webCtx) => {
    const configRoute: WebRouteWithAuth = {
      kind: 'exact',
      path: CLIENT_CONFIG_ROUTE,
      auth: 'required',
      handler: (req, res) => {
        if (req.method !== 'GET') {
          res.setHeader('Allow', 'GET')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } })
          return
        }
        const resolved = resolveConfig(config, readFileConfig(), process.env)
        responseJson(res, 200, {
          role: resolved.values.role,
          hideInactiveRemoteWorkspaces: resolved.values.hideInactiveRemoteWorkspaces,
          turnFoldDesktop: unwrapVolatile(config.turnFoldDesktop) === true,
          ...clamped('keyboardLiftRatio', unwrapVolatile(config.keyboardLiftRatio) as number | undefined, 0, 1),
          ...clamped('keyboardLiftMaxPx', unwrapVolatile(config.keyboardLiftMaxPx) as number | undefined, 0, 2000),
          ...clamped('keyboardSafetyPadPx', unwrapVolatile(config.keyboardSafetyPadPx) as number | undefined, 0, 200),
        })
      },
    }
    webCtx.effect(() => webCtx.webServer.register(configRoute), 'dsh-mobile-nav: client config route')
  })
}
