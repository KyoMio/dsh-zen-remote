/**
 * Saving and sharing one workspace file onto THIS machine.
 *
 * DSH has no download surface at all: a produced file's card only PREVIEWS it
 * through the document preview (`workspaceFiles/readBytes`), and the
 * native-open controls (`present.open`, `changes.open`, `open-in-app`) act on
 * the machine the DSH process runs on. This module is the client half of the
 * file handoff:
 *
 * - bytes come from the relayed `workspaceFiles/readBytes` the preview
 *   already uses (ranged windows because the host caps a full read), and are
 *   saved through a Blob with the exact MIME type for the file name;
 * - when the page is a DSH session opened through the Zen Remote gateway, a
 *   non-virtual Session downloads through a short-lived host file ticket plus
 *   a hidden `<a download rel="noopener">`; a missing ticket route on an
 *   older host falls back to the relayed Blob;
 * - a browser with the Web Share files API can hand small platform-allowed
 *   files to the OS share sheet instead (32 MiB ceiling), falling back to the
 *   streaming download when the platform, size or `canShare` check refuses.
 *   A `NotAllowedError` caches the prepared File for 60 seconds so the next
 *   click can call `navigator.share()` synchronously inside the gesture.
 *
 * The pure half (`collectRemoteFile`, `downloadFileNameOf`, platform helpers)
 * is driven directly by test/remote-file-save.test.cjs.
 */
import type { ClientContext, SessionId } from './compat/types.ts'
import { getCompatService } from '../cordis-service.ts'
import { isVirtual } from '../virtual-id.ts'
import {
  isPwaGatewayContext,
  isStandaloneDisplayMode,
  isViaGatewayContext,
  type PwaContextDocument,
  type StandaloneCheckWindow,
} from './pwa-install-guide.ts'
import { mimeTypeForFileName, sanitizeFileName, shareMimeTypeForFileName } from '../mime-types.ts'
import { isPlainObject as isRecord } from '../plain-object.ts'
import { isIosUserAgent } from './ios-user-agent.ts'
export { isIosUserAgent }

export { shareMimeTypeForFileName } from '../mime-types.ts'

/** The byte window one relayed read asks for. Matches the host default
 * (`Config.maxBytes` 2 MiB) exactly: one round trip per window, and a host
 * configured smaller self-corrects through the too-large branch below. */
export const DOWNLOAD_CHUNK_BYTES = 2 * 1024 * 1024

/** Largest file offered to the Web Share sheet; bigger files stream instead. */
export const WEB_SHARE_MAX_BYTES = 32 * 1024 * 1024

/** How long a prepared File stays ready after a NotAllowedError. */
export const WEB_SHARE_NOT_ALLOWED_TTL_MS = 60_000

const WEB_SHARE_READY_CACHE_MAX = 8

interface ReadyShareEntry {
  readonly file: File
  readonly expiresAt: number
  timer: ReturnType<typeof setTimeout>
}

export const FILE_TICKET_ROUTE = '/_dsh/zen-remote/file-ticket'
export const FILE_DOWNLOAD_ROUTE = '/_dsh/zen-remote/file-download'

/** Blink's permitted Web Share extensions on Android Chromium (`FILE_TYPES.md`). */
const BLINK_SHARE_EXTENSIONS: ReadonlySet<string> = new Set([
  'avif', 'bmp', 'css', 'csv', 'ehtml', 'flac', 'gif', 'htm', 'html', 'ico',
  'jfif', 'jpeg', 'jpg', 'm4a', 'm4v', 'mp3', 'mp4', 'mpeg', 'mpg', 'oga',
  'ogg', 'ogm', 'ogv', 'opus', 'pdf', 'pjp', 'pjpeg', 'png', 'shtm', 'shtml',
  'svg', 'svgz', 'text', 'tif', 'tiff', 'txt', 'wav', 'weba', 'webm', 'webp',
  'xbm',
])

/** A hard ceiling on windows per file (4 GiB at the default size) — the
 * guard against a reader that never advances (a host ignoring `range` and
 * answering the same bytes forever) hanging the button in `busy`. */
const MAX_DOWNLOAD_CHUNKS = 2048

type RemoteByteChunk = Uint8Array | Blob

export type RemoteByteWindow =
  | {
      ok: true
      value: {
        data: RemoteByteChunk
        eof: boolean
        version?: string
        bytes?: number
        offset?: number
      }
    }
  | { ok: false; error: { code?: string; details?: { limit?: number } } }

export type RemoteByteRead = (range: { offset: number; length: number }) => Promise<RemoteByteWindow>

interface CollectedRemoteFileParts {
  readonly parts: readonly RemoteByteChunk[]
  readonly totalBytes: number
  readonly version: string | undefined
  readonly expectedBytes: number | undefined
}

export interface ShareNavigatorLike {
  readonly userAgent?: string
  readonly maxTouchPoints?: number
  readonly standalone?: boolean
  readonly share?: (data: { readonly files: readonly File[] }) => Promise<void>
  readonly canShare?: (data: { readonly files: readonly File[] }) => boolean
}

export interface RemoteFileActionEnv {
  readonly window?: Window | undefined
  readonly document?: Document | undefined
  readonly navigator?: ShareNavigatorLike | undefined
  readonly fetch?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined
  readonly createObjectURL?: ((blob: Blob) => string) | undefined
  readonly revokeObjectURL?: ((url: string) => void) | undefined
  readonly now?: (() => number) | undefined
  readonly shareReadyTtlMs?: number | undefined
}

export class RemoteFileTooLargeError extends Error {
  readonly code = 'workspace-file/too-large'
  readonly limit: number

  constructor(limit: number) {
    super('workspace-file/too-large')
    this.name = 'RemoteFileTooLargeError'
    this.limit = limit
  }
}

export type FileActionOutcome = 'shared' | 'downloaded' | 'ready' | 'aborted'

/**
 * The last path segment as the browser download name. Slash- and
 * backslash-separated paths both occur (the host may be Windows); the name
 * runs through the shared sanitizer and an empty tail falls back to a fixed
 * name so `download` is never blank.
 * @param path - the file's absolute or workspace-relative path.
 * @returns the name to save under.
 */
export function downloadFileNameOf(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const name = sanitizeFileName(cut === -1 ? path : path.slice(cut + 1))
  return name === '' ? 'download' : name
}

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  return dot < 0 || dot === fileName.length - 1 ? '' : fileName.slice(dot + 1).toLowerCase()
}

/** Whether the extension is in Blink's Android Web Share allowlist. */
export function isBlinkShareAllowedFileName(fileName: string): boolean {
  const extension = extensionOf(sanitizeFileName(fileName))
  return extension !== '' && BLINK_SHARE_EXTENSIONS.has(extension)
}


/**
 * Detect an installed iOS or iPadOS standalone PWA where top-level anchor
 * downloads replace the webview instead of invoking a background download manager.
 */
export function isIosStandalonePwa(
  win?: StandaloneCheckWindow,
  doc?: PwaContextDocument,
  nav?: ShareNavigatorLike,
): boolean {
  const standalone = nav?.standalone === true || isStandaloneDisplayMode(win, doc)
  if (!standalone) return false
  if (nav?.standalone === true || win?.navigator?.standalone === true) return true
  const userAgent = typeof nav?.userAgent === 'string'
    ? nav.userAgent
    : typeof win?.navigator?.userAgent === 'string'
      ? win.navigator.userAgent
      : ''
  const maxTouchPoints = typeof nav?.maxTouchPoints === 'number'
    ? nav.maxTouchPoints
    : typeof win?.navigator?.maxTouchPoints === 'number'
      ? win.navigator.maxTouchPoints
      : 0
  return isIosUserAgent(userAgent, maxTouchPoints)
}

export type DocumentActionLayout = 'download' | 'share-save' | 'share-and-download'

/**
 * Choose the action button layout for document preview headers and unpreviewable
 * empty states. On iOS standalone PWAs, share-eligible files collapse to one
 * in-place Share / Save action so the user saves through the native sheet
 * without navigating away from or reloading the PWA; oversized files still fall
 * back to Download.
 */
export function documentActionLayoutFor(
  canShare: boolean,
  win?: StandaloneCheckWindow,
  doc?: PwaContextDocument,
  nav?: ShareNavigatorLike,
): DocumentActionLayout {
  if (!canShare) return 'download'
  if (isIosStandalonePwa(win, doc, nav)) return 'share-save'
  return 'share-and-download'
}

/**
 * Platform-aware pre-filter: iOS (including iPadOS desktop-mode touch) shares
 * every format; Android Chromium and other platforms follow Blink's list.
 */
export function isShareFileAllowedOnPlatform(fileName: string, userAgent: string, maxTouchPoints = 0): boolean {
  if (isIosUserAgent(userAgent, maxTouchPoints)) return true
  return isBlinkShareAllowedFileName(fileName)
}

/**
 * Whether this browser can offer Web Share for the named file right now.
 * Uses `navigator.share`/`canShare` when present and the platform allowlist;
 * a missing `canShare` leaves the platform answer to `navigator.share`.
 */
export function canWebShareFileName(fileName: string, nav: ShareNavigatorLike | undefined): boolean {
  if (nav === undefined || typeof nav.share !== 'function') return false
  const userAgent = typeof nav.userAgent === 'string' ? nav.userAgent : ''
  if (!isShareFileAllowedOnPlatform(fileName, userAgent, typeof nav.maxTouchPoints === 'number' ? nav.maxTouchPoints : 0)) return false
  if (typeof nav.canShare === 'function' && typeof File === 'function') {
    try {
      const probe = new File([new Uint8Array(0)], downloadFileNameOf(fileName), { type: shareMimeTypeForFileName(fileName) })
      return nav.canShare({ files: [probe] }) !== false
    } catch {
      return false
    }
  }
  return true
}

export interface DownloadCardNode {
  closest(selector: string): DownloadCardNode | null
  querySelector(selector: string): DownloadCardNode | null
  getAttribute(name: string): string | null
}

/**
 * The file path a produced-file card carries, read off the host's own
 * rendered contract: the card root is `[data-presented-file]`, and its
 * preview button's `title` is the resolved workspace path (RT
 * dsh-client-ui-deliverables PresentedFileCard: `title:
 * resolveWorkspacePath(cwd, file.path)`). The action button mounts inside
 * that card, so `closest` picks THIS card, never a neighbouring one.
 * @param button - the action's own DOM node.
 * @returns the path, or undefined when the card shape is not there (a future
 * host): the caller then reports failure instead of guessing a path.
 */
export function downloadPathFromCard(button: DownloadCardNode | null): string | undefined {
  const card = button?.closest('[data-presented-file]')
  if (card === null || card === undefined) return undefined
  let preview: DownloadCardNode | null = null
  try {
    preview = card.querySelector(':scope > button[title]')
  } catch {
    preview = null
  }
  preview ??= card.querySelector('button[title]')
  const title = preview?.getAttribute('title')?.trim()
  return title === undefined || title === '' ? undefined : title
}

function measureByteChunk(chunk: unknown): { readonly part: RemoteByteChunk; readonly byteLength: number } {
  if (chunk instanceof Uint8Array && Number.isSafeInteger(chunk.byteLength) && chunk.byteLength >= 0) {
    return { part: chunk, byteLength: chunk.byteLength }
  }
  if (typeof Blob === 'function' && chunk instanceof Blob && Number.isSafeInteger(chunk.size) && chunk.size >= 0) {
    return { part: chunk, byteLength: chunk.size }
  }
  throw new Error('workspace-file/invalid-chunk')
}

async function collectRemoteFileParts(
  read: RemoteByteRead,
  chunkBytes = DOWNLOAD_CHUNK_BYTES,
  maxBytes?: number,
): Promise<CollectedRemoteFileParts> {
  const limit = typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes >= 0
    ? Math.floor(maxBytes)
    : undefined
  const parts: RemoteByteChunk[] = []
  let offset = 0
  let size = Math.max(1, Math.floor(chunkBytes))
  let hasChunk = false
  let expectedVersion: string | undefined
  let expectedBytes: number | undefined
  for (;;) {
    if (parts.length >= MAX_DOWNLOAD_CHUNKS) throw new Error('workspace-file/too-many-chunks')
    let length = size
    if (limit !== undefined) {
      const remaining = limit - offset
      if (remaining <= 0) {
        if (!hasChunk && limit === 0) {
          length = 1
        } else {
          throw new RemoteFileTooLargeError(limit)
        }
      } else {
        length = Math.min(size, remaining)
      }
    }
    const result = await read({ offset, length })
    if (!result.ok) {
      const hostLimit = result.error.details?.limit
      if (
        result.error.code === 'workspace-file/too-large' &&
        typeof hostLimit === 'number' &&
        Number.isSafeInteger(hostLimit) &&
        hostLimit > 0 &&
        hostLimit < length
      ) {
        size = hostLimit
        continue
      }
      throw new Error(result.error.code === undefined ? 'workspace-file/read-failed' : result.error.code)
    }
    const {
      data,
      eof,
      version: windowVersion,
      bytes: windowBytes,
      offset: windowOffset,
    } = result.value
    if (windowOffset !== undefined && (typeof windowOffset !== 'number' || !Number.isSafeInteger(windowOffset) || windowOffset !== offset)) {
      throw new Error('workspace-file/changed')
    }
    if (windowVersion !== undefined && (typeof windowVersion !== 'string' || windowVersion === '')) {
      throw new Error('workspace-file/changed')
    }
    if (windowBytes !== undefined && (typeof windowBytes !== 'number' || !Number.isSafeInteger(windowBytes) || windowBytes < 0)) {
      throw new Error('workspace-file/changed')
    }
    if (!hasChunk) {
      expectedVersion = windowVersion
      expectedBytes = windowBytes
    } else {
      if ((expectedVersion !== undefined || windowVersion !== undefined) && windowVersion !== expectedVersion) {
        throw new Error('workspace-file/changed')
      }
      if ((expectedBytes !== undefined || windowBytes !== undefined) && windowBytes !== expectedBytes) {
        throw new Error('workspace-file/changed')
      }
    }
    if (limit !== undefined && expectedBytes !== undefined && expectedBytes > limit) {
      throw new RemoteFileTooLargeError(limit)
    }
    const { part, byteLength } = measureByteChunk(data)
    if (limit !== undefined && offset + byteLength > limit) throw new RemoteFileTooLargeError(limit)
    if (expectedBytes !== undefined && offset + byteLength > expectedBytes) {
      throw new Error('workspace-file/changed')
    }
    if (byteLength > 0) parts.push(part)
    offset += byteLength
    hasChunk = true
    if (eof) {
      if (expectedBytes !== undefined && offset !== expectedBytes) {
        throw new Error('workspace-file/changed')
      }
      break
    }
    if (byteLength === 0) {
      if (expectedBytes !== undefined && offset === expectedBytes) break
      throw new Error('workspace-file/changed')
    }
    if (limit !== undefined && offset >= limit) throw new RemoteFileTooLargeError(limit)
  }
  return { parts, totalBytes: offset, version: expectedVersion, expectedBytes }
}

/**
 * Read one file window by window and return its complete bytes.
 *
 * The window starts at `chunkBytes` and adapts DOWN when the host refuses a
 * window as too large (`workspace-file/too-large` + `details.limit`), so a
 * host configured below the default still completes. The loop ends at the
 * host's own `eof` flag, or on an empty window (never spin on a server that
 * reports neither).
 * @param read - one ranged read, already bound to the session and path.
 * @param chunkBytes - the first window size; tests inject a small one.
 * @returns the complete file bytes, in one buffer.
 * @throws when a read is refused (the code rides the message) or the reader
 * keeps advancing past {@link MAX_DOWNLOAD_CHUNKS} windows.
 */
export async function collectRemoteFile(
  read: RemoteByteRead,
  chunkBytes = DOWNLOAD_CHUNK_BYTES,
  maxBytes?: number,
): Promise<Uint8Array> {
  const { parts, totalBytes } = await collectRemoteFileParts(read, chunkBytes, maxBytes)
  const out = new Uint8Array(totalBytes)
  let at = 0
  for (const part of parts) {
    const bytes = part instanceof Uint8Array
      ? part
      : new Uint8Array(await part.arrayBuffer())
    out.set(bytes, at)
    at += bytes.byteLength
  }
  return out
}

/** Whether a path is absolute in POSIX or Windows spelling. */
export function isAbsoluteWorkspacePathLike(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith('\\\\')
}

/**
 * Resolve a changed-file path against the directory its turn started in,
 * keeping absolute paths untouched and falling back to the raw relative path
 * when no turn directory is known.
 */
export function resolveReviewFilePath(rawPath: string, turnCwd: string | undefined): string {
  const trimmed = rawPath.trim()
  if (trimmed === '' || isAbsoluteWorkspacePathLike(trimmed)) return trimmed === '' ? rawPath : trimmed
  if (turnCwd === undefined || turnCwd.trim() === '') return trimmed
  const base = turnCwd.replace(/[/\\]+$/u, '')
  const rel = trimmed.replace(/^(?:\.?[/\\])+/u, '')
  const separator = /^[A-Za-z]:\\/u.test(base) || base.startsWith('\\\\') ? '\\' : '/'
  return `${base}${separator}${rel}`
}

/**
 * Derive the changes-summary URL for a review action URL.
 * @param actionUrl - host `api/changes.open?...` owner action URL.
 * @returns the summary route URL, or undefined when the coordinates are absent.
 */
export function reviewSummaryUrlForAction(actionUrl: string | undefined): string | undefined {
  if (typeof actionUrl !== 'string' || actionUrl.trim() === '') return undefined
  let parsed: URL
  try {
    parsed = new URL(actionUrl, 'http://dsh.internal')
  } catch {
    return undefined
  }
  if (parsed.pathname !== '/api/changes.open') return undefined
  const sessionId = parsed.searchParams.get('sessionId')
  const seq = parsed.searchParams.get('seq')
  if (sessionId === null || sessionId === '' || seq === null || !/^\d+$/u.test(seq)) return undefined
  return `/api/changes.summary?${new URLSearchParams({ sessionId, seq }).toString()}`
}

/** Raised when a review file path is relative and its turn directory cannot be confirmed. */
export class ReviewTurnCwdUnavailableError extends Error {
  readonly code = 'review-turn-cwd-unavailable'

  constructor() {
    super('review-turn-cwd-unavailable')
    this.name = 'ReviewTurnCwdUnavailableError'
  }
}

/** Fetch the turn directory recorded by the changes summary for a review action URL. */
export async function fetchReviewTurnCwd(
  actionUrl: string | undefined,
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>,
): Promise<string | undefined> {
  const summaryUrl = reviewSummaryUrlForAction(actionUrl)
  if (summaryUrl === undefined) return undefined
  const doFetch = fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init))
  let response: Response
  try {
    response = await doFetch(summaryUrl, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
  } catch {
    throw new ReviewTurnCwdUnavailableError()
  }
  if (!response.ok) throw new ReviewTurnCwdUnavailableError()
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new ReviewTurnCwdUnavailableError()
  }
  if (!isRecord(body) || typeof body.cwd !== 'string' || body.cwd.trim() === '') {
    throw new ReviewTurnCwdUnavailableError()
  }
  return body.cwd
}

export interface ReviewPathResolver {
  sync: () => string | undefined
  prefetch: () => Promise<string | undefined>
  resolve: () => Promise<string | undefined>
}

/**
 * Resolve the review tab's currently selected file path from its DOM button
 * plus the turn directory served by the actions summary. Results are cached
 * for the same raw path and action URL so a synchronous retry can reuse the
 * resolved absolute path.
 */
export function createReviewPathResolver(input: {
  readonly readRawPath: () => string | undefined
  readonly readActionUrl: () => string | undefined
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>
}): ReviewPathResolver {
  let cached: { readonly rawPath: string; readonly actionUrl: string; readonly path: string } | undefined
  let turnCwdCache: { readonly url: string; readonly cwd: string } | undefined
  let pending: { readonly url: string; readonly promise: Promise<string | undefined> } | undefined
  const current = (): { rawPath: string; actionUrl: string } | undefined => {
    const raw = input.readRawPath()?.trim()
    if (raw === undefined || raw === '') return undefined
    return { rawPath: raw, actionUrl: input.readActionUrl() ?? '' }
  }
  const sync = (): string | undefined => {
    const active = current()
    if (active === undefined) return undefined
    if (isAbsoluteWorkspacePathLike(active.rawPath)) return active.rawPath
    if (cached !== undefined && cached.rawPath === active.rawPath && cached.actionUrl === active.actionUrl) return cached.path
    return undefined
  }
  const load = async (): Promise<string | undefined> => {
    const active = current()
    if (active === undefined) return undefined
    if (isAbsoluteWorkspacePathLike(active.rawPath)) {
      cached = { ...active, path: active.rawPath }
      return active.rawPath
    }
    const summaryUrl = reviewSummaryUrlForAction(active.actionUrl)
    let turnCwd: string | undefined
    if (summaryUrl !== undefined) {
      if (turnCwdCache !== undefined && turnCwdCache.url === summaryUrl) {
        turnCwd = turnCwdCache.cwd
      } else {
        let promise: Promise<string | undefined>
        if (pending !== undefined && pending.url === summaryUrl) {
          promise = pending.promise
        } else {
          promise = fetchReviewTurnCwd(active.actionUrl, input.fetchImpl)
          pending = { url: summaryUrl, promise }
        }
        try {
          const resolved = await promise
          if (resolved === undefined) throw new ReviewTurnCwdUnavailableError()
          turnCwd = resolved
          turnCwdCache = { url: summaryUrl, cwd: resolved }
        } finally {
          if (pending !== undefined && pending.url === summaryUrl && pending.promise === promise) {
            pending = undefined
          }
        }
      }
    }
    const path = resolveReviewFilePath(active.rawPath, turnCwd)
    cached = { ...active, path }
    return path
  }
  return { sync, prefetch: load, resolve: async () => sync() ?? await load() }
}

export type WorkspaceFileLocation = { readonly path: string; readonly hostId?: string }
export type WorkspaceFilesWireStyle = 'path' | 'location'

type WorkspaceFileTarget = string | WorkspaceFileLocation

export type SaveRemoteFile = (sessionId: SessionId, path: string, hostId?: string) => Promise<void>

interface RemoteFilesFace {
  stat?(sessionId: SessionId, target: WorkspaceFileTarget, signal?: AbortSignal): Promise<RemoteStatWindow>
  readBytes(
    sessionId: SessionId,
    target: WorkspaceFileTarget,
    options: { range?: { offset: number; length: number } },
    signal?: AbortSignal,
  ): Promise<RemoteByteWindow>
}

interface SessionBindingHostFaceLike {
  readonly session?: {
    readonly projections?: {
      faceOf?(key: string): { getSnapshot?(): unknown } | undefined
    }
  }
}

interface SessionsHostLookupLike {
  binding?(sessionId: SessionId): SessionBindingHostFaceLike | undefined
}

interface TypertDescriptorLike {
  readonly endpoint?: unknown
  readonly namespace?: unknown
  readonly method?: unknown
  readonly parameters?: readonly { readonly wire?: unknown; readonly name?: unknown }[]
}

interface TypertRegistryViewLike {
  get?(endpoint: string): TypertDescriptorLike | undefined
  list?(): readonly TypertDescriptorLike[] | Iterable<TypertDescriptorLike>
}

interface TypertLookupLike {
  readonly remotes?: TypertRegistryViewLike
  readonly local?: TypertRegistryViewLike
}

type RemoteStatWindow =
  | { ok: true; value: { absolutePath?: string; version?: string; byteLength?: number; bytes?: number; size?: number } }
  | { ok: false; error: { code?: string } }

export interface RemoteFileActions {
  readonly download: (sessionId: SessionId, path: string, hostId?: string) => Promise<FileActionOutcome>
  readonly share: (sessionId: SessionId, path: string, hostId?: string) => Promise<FileActionOutcome>
  readonly smart: (sessionId: SessionId, path: string, hostId?: string) => Promise<FileActionOutcome>
  readonly statSize?: (sessionId: SessionId, path: string, hostId?: string) => Promise<number | undefined>
  readonly dispose: () => void
}

function globalWindowOf(env: RemoteFileActionEnv): Window | undefined {
  if (env.window !== undefined) return env.window
  return typeof window === 'undefined' ? undefined : window
}

function globalDocumentOf(env: RemoteFileActionEnv): Document | undefined {
  if (env.document !== undefined) return env.document
  return typeof document === 'undefined' ? undefined : document
}

function globalNavigatorOf(env: RemoteFileActionEnv): ShareNavigatorLike | undefined {
  if (env.navigator !== undefined) return env.navigator
  return typeof navigator === 'undefined' ? undefined : navigator as unknown as ShareNavigatorLike
}

function anchorInto(doc: Document | undefined, href: string, fileName: string): void {
  const anchor = doc?.createElement('a')
  if (anchor === undefined) throw new Error('download-unavailable')
  anchor.href = href
  anchor.download = fileName
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  const body = doc?.body
  if (body !== undefined && body !== null) {
    if (typeof body.append === 'function') body.append(anchor)
    else if (typeof body.appendChild === 'function') body.appendChild(anchor)
  }
  if (typeof anchor.click === 'function') anchor.click()
  if (typeof anchor.remove === 'function') anchor.remove()
}

function saveBlob(parts: readonly RemoteByteChunk[], path: string, doc: Document | undefined, env: RemoteFileActionEnv): void {
  const fileName = downloadFileNameOf(path)
  const blob = new Blob(parts as unknown as BlobPart[], { type: mimeTypeForFileName(fileName) })
  const createUrl = env.createObjectURL ?? ((value: Blob) => URL.createObjectURL(value))
  const revokeUrl = env.revokeObjectURL ?? ((value: string) => URL.revokeObjectURL(value))
  const url = createUrl(blob)
  try {
    anchorInto(doc, url, fileName)
  } finally {
    const revokeTimer = setTimeout(() => {
      try {
        revokeUrl(url)
      } catch {
        // Revocation failure does not affect the completed download.
      }
    }, 60_000)
    const unref = (revokeTimer as unknown as { unref?: () => void }).unref
    if (typeof unref === 'function') unref.call(revokeTimer)
  }
}

function errorNameOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = (error as { name?: unknown }).name
    if (typeof name === 'string') return name
  }
  return ''
}

const workspaceFilesWireStyle = new WeakMap<object, WorkspaceFilesWireStyle>()

function resolveFilesFace(ctx: ClientContext): RemoteFilesFace | undefined {
  const direct = getCompatService<RemoteFilesFace>(ctx, 'remote:workspaceFiles')
  if (direct !== undefined) return direct
  const remote = ctx.get('remote') as { workspaceFiles?: RemoteFilesFace } | undefined
  return remote?.workspaceFiles
}

function resolveSessionHostId(ctx: ClientContext, sessionId: SessionId): string | undefined {
  try {
    const sessions = ctx.get('sessions') as SessionsHostLookupLike | undefined
    const snap = sessions?.binding?.(sessionId)?.session?.projections?.faceOf?.('workingDirectoryHost')?.getSnapshot?.()
    if (isRecord(snap) && typeof snap.id === 'string' && snap.id !== '') {
      return snap.id
    }
  } catch {
  }
  return undefined
}

function explicitHostIdOf(hostId: string | undefined): string | undefined {
  return typeof hostId === 'string' && hostId !== '' ? hostId : undefined
}

function resolveEffectiveHostId(
  ctx: ClientContext,
  files: RemoteFilesFace | undefined,
  sessionId: SessionId,
  hostId: string | undefined,
): string | undefined {
  const explicit = explicitHostIdOf(hostId)
  if (explicit !== undefined) return explicit
  const style = files !== undefined ? resolveWorkspaceFilesWireStyle(ctx, files) : detectWorkspaceFilesWireStyle(ctx)
  if (style !== 'location') return undefined
  return resolveSessionHostId(ctx, sessionId)
}

function isArgumentsInvalidCode(code: unknown): boolean {
  return code === 'gateway/arguments-invalid' || code === 'arguments-invalid'
}

function isArgumentsInvalidError(error: unknown): boolean {
  return isRecord(error) && isArgumentsInvalidCode(error.code)
}

function descriptorUsesLocation(desc: unknown): boolean {
  if (!isRecord(desc)) return false
  const second = Array.isArray(desc.parameters) ? desc.parameters[1] : undefined
  return isRecord(second) && (second.wire === 'location' || second.name === 'location')
}

function registryUsesLocation(registry: TypertRegistryViewLike | undefined): boolean {
  if (registry === undefined || registry === null) return false
  if (typeof registry.get === 'function') {
    if (descriptorUsesLocation(registry.get('workspaceFiles/readBytes'))) return true
    if (descriptorUsesLocation(registry.get('workspaceFiles/stat'))) return true
  }
  const list = registry.list?.()
  if (list === undefined || list === null) return false
  for (const desc of list) {
    if (!isRecord(desc)) continue
    const isTarget = desc.endpoint === 'workspaceFiles/readBytes'
      || desc.endpoint === 'workspaceFiles/stat'
      || (desc.namespace === 'workspaceFiles' && (desc.method === 'readBytes' || desc.method === 'stat'))
    if (isTarget && descriptorUsesLocation(desc)) return true
  }
  return false
}

function detectWorkspaceFilesWireStyle(ctx: ClientContext): WorkspaceFilesWireStyle {
  try {
    const typert = ctx.get('typert') as TypertLookupLike | undefined
    if (registryUsesLocation(typert?.remotes) || registryUsesLocation(typert?.local)) {
      return 'location'
    }
  } catch {
  }
  return 'path'
}

function resolveWorkspaceFilesWireStyle(ctx: ClientContext, files: RemoteFilesFace): WorkspaceFilesWireStyle {
  const cached = workspaceFilesWireStyle.get(files)
  if (cached !== undefined) return cached
  const detected = detectWorkspaceFilesWireStyle(ctx)
  workspaceFilesWireStyle.set(files, detected)
  return detected
}

function workspaceFileTargetFor(
  style: WorkspaceFilesWireStyle,
  path: string,
  hostId: string | undefined,
): WorkspaceFileTarget {
  if (hostId !== undefined) return { path, hostId }
  return style === 'location' ? { path } : path
}

async function invokeWorkspaceFile<T extends { readonly ok: boolean; readonly error?: { readonly code?: string } }>(
  ctx: ClientContext,
  files: RemoteFilesFace,
  sessionId: SessionId,
  path: string,
  hostId: string | undefined,
  call: (target: WorkspaceFileTarget) => Promise<T>,
): Promise<T> {
  if (hostId !== undefined) {
    // Never strip hostId on arguments-invalid: falling back would target the wrong host.
    return call({ path, hostId })
  }
  const style = resolveWorkspaceFilesWireStyle(ctx, files)
  const nextStyle: WorkspaceFilesWireStyle = style === 'location' ? 'path' : 'location'
  const retryTarget = (): WorkspaceFileTarget => {
    const inferredHostId = nextStyle === 'location' ? resolveSessionHostId(ctx, sessionId) : undefined
    return workspaceFileTargetFor(nextStyle, path, inferredHostId)
  }
  try {
    const result = await call(workspaceFileTargetFor(style, path, undefined))
    if (!result.ok && isRecord(result.error) && isArgumentsInvalidCode(result.error.code)) {
      workspaceFilesWireStyle.set(files, nextStyle)
      return await call(retryTarget())
    }
    return result
  } catch (error) {
    if (!isArgumentsInvalidError(error)) throw error
    workspaceFilesWireStyle.set(files, nextStyle)
    return await call(retryTarget())
  }
}

function statRemoteFile(
  ctx: ClientContext,
  files: RemoteFilesFace,
  sessionId: SessionId,
  path: string,
  hostId: string | undefined,
): Promise<RemoteStatWindow> | undefined {
  const statMethod = files.stat
  if (typeof statMethod !== 'function') return undefined
  return invokeWorkspaceFile(ctx, files, sessionId, path, hostId, (target) => statMethod.call(files, sessionId, target, undefined))
}

function isStatMethodUnavailableCode(code: unknown): boolean {
  return code === 'gateway/method-not-found'
    || code === 'method-not-found'
    || code === 'gateway/invocation-unavailable'
}

async function verifyCollectedFileStat(
  ctx: ClientContext,
  files: RemoteFilesFace,
  sessionId: SessionId,
  path: string,
  hostId: string | undefined,
  collected: CollectedRemoteFileParts,
): Promise<void> {
  if (collected.version === undefined && collected.expectedBytes === undefined) return
  const effectiveHostId = resolveEffectiveHostId(ctx, files, sessionId, hostId)
  const pendingStat = statRemoteFile(ctx, files, sessionId, path, effectiveHostId)
  if (pendingStat === undefined) return
  const stated = await pendingStat
  if (!stated.ok) {
    if (isStatMethodUnavailableCode(stated.error.code)) return
    throw new Error('workspace-file/changed')
  }
  if (!isRecord(stated.value)) throw new Error('workspace-file/changed')
  if (collected.version !== undefined) {
    if (typeof stated.value.version !== 'string' || stated.value.version !== collected.version) {
      throw new Error('workspace-file/changed')
    }
  }
  const postSize = stated.value.bytes ?? stated.value.byteLength ?? stated.value.size
  if (postSize !== undefined) {
    if (typeof postSize !== 'number' || !Number.isSafeInteger(postSize) || postSize < 0) {
      throw new Error('workspace-file/changed')
    }
    if (postSize !== collected.totalBytes) throw new Error('workspace-file/changed')
    if (collected.expectedBytes !== undefined && postSize !== collected.expectedBytes) {
      throw new Error('workspace-file/changed')
    }
  }
}

async function readWholeRemoteFileParts(
  ctx: ClientContext,
  files: RemoteFilesFace,
  sessionId: SessionId,
  path: string,
  hostId: string | undefined,
  maxBytes?: number,
): Promise<CollectedRemoteFileParts> {
  const collected = await collectRemoteFileParts(
    (range) => invokeWorkspaceFile(ctx, files, sessionId, path, hostId, (target) => files.readBytes(sessionId, target, { range }, undefined)),
    DOWNLOAD_CHUNK_BYTES,
    maxBytes,
  )
  await verifyCollectedFileStat(ctx, files, sessionId, path, hostId, collected)
  return collected
}

/**
 * Decide whether a document header's Share button is usable for one file.
 * Performs one lightweight stat when the injected actions expose one, and
 * hides Share when the file is confirmed larger than the Web Share ceiling.
 */
export async function documentHeaderShareAvailable(
  actions: Pick<RemoteFileActions, 'statSize'>,
  sessionId: SessionId,
  path: string,
  nav: ShareNavigatorLike | undefined,
  hostId?: string,
): Promise<boolean> {
  if (path === '' || !canWebShareFileName(downloadFileNameOf(path), nav)) return false
  if (typeof actions.statSize !== 'function') return true
  const statPromise = hostId !== undefined
    ? actions.statSize(sessionId, path, hostId)
    : actions.statSize(sessionId, path)
  const size = await statPromise.catch(() => undefined)
  return !(typeof size === 'number' && Number.isFinite(size) && size > WEB_SHARE_MAX_BYTES)
}

function shareFileKey(sessionId: SessionId, path: string, hostId?: string): string {
  return `${sessionId}\0${hostId ?? ''}\0${path}`
}

/**
 * Bind the file handoff capabilities shared by all four file-action slots.
 * @param ctx - client root context; services are looked up lazily on click.
 * @param env - optional platform seams for tests.
 * @returns download/share/smart operations plus cache cleanup.
 */
export function createRemoteFileActions(ctx: ClientContext, env: RemoteFileActionEnv = {}): RemoteFileActions {
  const readyCache = new Map<string, ReadyShareEntry>()
  let disposed = false
  const now = env.now ?? (() => Date.now())
  const doFetch = env.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
  const readyTtlMs = Math.max(1, Math.floor(env.shareReadyTtlMs ?? WEB_SHARE_NOT_ALLOWED_TTL_MS))

  const deleteReadyEntry = (key: string): void => {
    const entry = readyCache.get(key)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    readyCache.delete(key)
  }

  const clearReadyCache = (): void => {
    for (const entry of readyCache.values()) clearTimeout(entry.timer)
    readyCache.clear()
  }

  const setReadyEntry = (key: string, file: File): void => {
    deleteReadyEntry(key)
    const entry = {
      file,
      expiresAt: now() + readyTtlMs,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
    }
    const timer = setTimeout(() => {
      const current = readyCache.get(key)
      if (current === entry) readyCache.delete(key)
    }, readyTtlMs)
    const unref = (timer as unknown as { unref?: () => void }).unref
    if (typeof unref === 'function') unref.call(timer)
    entry.timer = timer
    readyCache.set(key, entry)
  }

  const trimReadyCache = (): void => {
    while (readyCache.size > WEB_SHARE_READY_CACHE_MAX) {
      const oldest = readyCache.keys().next()
      if (oldest.done === true) break
      deleteReadyEntry(oldest.value)
    }
  }

  const statSize = async (sessionId: SessionId, path: string, hostId?: string): Promise<number | undefined> => {
    const files = resolveFilesFace(ctx)
    if (files === undefined) return undefined
    const effectiveHostId = resolveEffectiveHostId(ctx, files, sessionId, hostId)
    const pending = statRemoteFile(ctx, files, sessionId, path, effectiveHostId)
    if (pending === undefined) return undefined
    try {
      const stated = await pending
      if (!stated.ok) return undefined
      const size = stated.value.bytes ?? stated.value.byteLength ?? stated.value.size
      return typeof size === 'number' && Number.isFinite(size) ? size : undefined
    } catch {
      return undefined
    }
  }

  const download = async (sessionId: SessionId, path: string, hostId?: string): Promise<FileActionOutcome> => {
    const files = resolveFilesFace(ctx)
    const effectiveHostId = resolveEffectiveHostId(ctx, files, sessionId, hostId)
    const doc = globalDocumentOf(env)
    const win = globalWindowOf(env)
    const viaGateway = win !== undefined && doc !== undefined
      && isPwaGatewayContext(win, doc) && isViaGatewayContext(win, doc)
    if (!isVirtual(sessionId) && viaGateway && effectiveHostId === undefined) {
      const response = await doFetch(FILE_TICKET_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId, path }),
      })
      const payload: unknown = await response.json().catch(() => undefined)
      const errorCode = isRecord(payload) && payload.ok === false && isRecord(payload.error) && typeof payload.error.code === 'string'
        ? payload.error.code
        : undefined
      const structuredError = errorCode !== undefined
      if (response.status === 404 && !structuredError) {
        // Older hosts do not mount the ticket route; fall back to the relayed Blob below.
      } else {
        const ticket = isRecord(payload) && payload.ok === true && typeof payload.ticket === 'string'
          ? payload.ticket
          : undefined
        if (!response.ok || ticket === undefined || ticket === '') {
          throw new Error(errorCode ?? `file-ticket-failed:${response.status}`)
        }
        const url = `${FILE_DOWNLOAD_ROUTE}?ticket=${encodeURIComponent(ticket)}`
        anchorInto(doc, url, downloadFileNameOf(path))
        return 'downloaded'
      }
    }
    if (files === undefined) throw new Error('remote-unavailable')
    const collected = await readWholeRemoteFileParts(ctx, files, sessionId, path, effectiveHostId)
    saveBlob(collected.parts, path, doc, env)
    return 'downloaded'
  }

  const performShare = async (nav: ShareNavigatorLike | undefined, file: File): Promise<FileActionOutcome> => {
    if (nav === undefined || typeof nav.share !== 'function') throw new Error('share-unavailable')
    try {
      await nav.share({ files: [file] })
      return 'shared'
    } catch (error) {
      const name = errorNameOf(error)
      if (name === 'AbortError') return 'aborted'
      if (name === 'NotAllowedError') return 'ready'
      throw error
    }
  }

  const share = async (sessionId: SessionId, path: string, hostId?: string): Promise<FileActionOutcome> => {
    if (disposed) return 'aborted'
    const files = resolveFilesFace(ctx)
    const effectiveHostId = resolveEffectiveHostId(ctx, files, sessionId, hostId)
    const key = shareFileKey(sessionId, path, effectiveHostId)
    const nav = globalNavigatorOf(env)
    const cached = readyCache.get(key)
    const at = now()
    if (cached !== undefined && cached.expiresAt > at) {
      let outcome: FileActionOutcome
      try {
        outcome = await performShare(nav, cached.file)
      } finally {
        deleteReadyEntry(key)
      }
      if (outcome === 'ready') {
        if (disposed) return 'aborted'
        return await download(sessionId, path, hostId)
      }
      return outcome
    }
    if (cached !== undefined) deleteReadyEntry(key)
    const fileName = downloadFileNameOf(path)
    if (!canWebShareFileName(fileName, nav)) return download(sessionId, path, hostId)
    if (files === undefined) throw new Error('remote-unavailable')
    const pendingStat = statRemoteFile(ctx, files, sessionId, path, effectiveHostId)
    if (pendingStat !== undefined) {
      const stated = await pendingStat
      if (!stated.ok) throw new Error(stated.error.code ?? 'workspace-file/stat-failed')
      const size = stated.value.bytes ?? stated.value.byteLength ?? stated.value.size
      if (typeof size !== 'number' || !Number.isFinite(size) || size > WEB_SHARE_MAX_BYTES) {
        return download(sessionId, path, hostId)
      }
    }
    let collected: CollectedRemoteFileParts
    try {
      const currentHostId = resolveEffectiveHostId(ctx, files, sessionId, hostId)
      collected = await readWholeRemoteFileParts(ctx, files, sessionId, path, currentHostId, WEB_SHARE_MAX_BYTES)
    } catch (error) {
      if (error instanceof RemoteFileTooLargeError
        || (error instanceof Error && error.message === 'workspace-file/too-large')) {
        return download(sessionId, path, hostId)
      }
      throw error
    }
    if (collected.totalBytes > WEB_SHARE_MAX_BYTES) return download(sessionId, path, hostId)
    const file = new File(collected.parts as unknown as BlobPart[], fileName, { type: shareMimeTypeForFileName(fileName) })
    if (nav !== undefined && typeof nav.canShare === 'function') {
      let allowed = false
      try {
        allowed = nav.canShare({ files: [file] }) !== false
      } catch {
        allowed = false
      }
      if (!allowed) return download(sessionId, path, hostId)
    }
    const outcome = await performShare(nav, file)
    if (outcome === 'ready') {
      if (disposed) return 'aborted'
      const readyKey = shareFileKey(sessionId, path, resolveEffectiveHostId(ctx, files, sessionId, hostId))
      setReadyEntry(readyKey, file)
      trimReadyCache()
    }
    return outcome
  }

  return {
    download,
    share,
    statSize,
    smart: async (sessionId, path, hostId) => {
      const files = resolveFilesFace(ctx)
      const effectiveHostId = resolveEffectiveHostId(ctx, files, sessionId, hostId)
      const key = shareFileKey(sessionId, path, effectiveHostId)
      const nav = globalNavigatorOf(env)
      const cached = readyCache.get(key)
      if (cached !== undefined && cached.expiresAt <= now()) deleteReadyEntry(key)
      if ((cached !== undefined && cached.expiresAt > now()) || canWebShareFileName(downloadFileNameOf(path), nav)) {
        return share(sessionId, path, hostId)
      }
      return download(sessionId, path, hostId)
    },
    dispose: () => {
      disposed = true
      clearReadyCache()
    },
  }
}

/**
 * Legacy save binding: download-only wrapper over the shared actions, kept for
 * callers that only need the Blob/ticket save operation.
 */
export function createSaveRemoteFile(ctx: ClientContext, env: RemoteFileActionEnv = {}): SaveRemoteFile {
  const actions = createRemoteFileActions(ctx, env)
  return async (sessionId, path, hostId) => {
    try {
      await actions.download(sessionId, path, hostId)
    } catch (error) {
      throw new Error(`save: ${describeError(error)}`, { cause: error })
    }
  }
}

/** A short, user-visible reason: an error's message (the relay's failures
 * carry their code as the message), else the thrown value's text. Kept short
 * because it is rendered INSIDE the card's button. */
function describeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  const trimmed = text.trim()
  return trimmed.length > 40 ? `${trimmed.slice(0, 40)}…` : trimmed === '' ? 'unknown' : trimmed
}
