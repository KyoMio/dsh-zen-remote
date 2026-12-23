/**
 * Host-side streaming file handoff: short-lived workspace-scoped tickets and
 * the unguessable download route they unlock.
 *
 * A remote browser cannot stream a host workspace file through the relay's
 * JSON channels for large artifacts, so a ticket request proves which Session
 * and path the browser means, then the download route re-verifies the
 * workspace boundary and canonical target before streaming bytes with safe
 * response headers. Tickets are bound to one live or persisted Session, last
 * two minutes, and reuse one ticket for the same Session and canonical file
 * inside the same process.
 */

import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AdminAdmission } from './admin-routes.js'
import { admitRejectionCode } from './admin-routes.js'
import { responseJson, sameOriginPost } from './http.js'
import { buildAttachmentDisposition, mimeTypeForFileName, sanitizeFileName } from './mime-types.js'
import { isVirtual } from './virtual-id.js'

export const FILE_TICKET_ROUTE = '/_dsh/zen-remote/file-ticket'
export const FILE_DOWNLOAD_ROUTE = '/_dsh/zen-remote/file-download'
export const FILE_TICKET_TTL_MS = 120_000
export const FILE_TICKET_MAX_ENTRIES = 512
const MAX_TICKET_BODY_BYTES = 64 * 1024

class FileDownloadError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'FileDownloadError'
    this.status = status
    this.code = code
  }
}

interface SessionHeaderLike {
  readonly id?: unknown
  readonly cwd?: unknown
}

interface SessionLike {
  readonly header?: SessionHeaderLike
}

interface SessionsLike {
  get?(id: string): SessionLike | undefined
}

interface SessionPersistenceLike {
  stat?(id: string, options?: unknown): Promise<{ readonly header?: SessionHeaderLike } | undefined>
  list?(options?: unknown): Promise<readonly { readonly header?: SessionHeaderLike }[]>
}

interface SessionQueryLike {
  listSessions?(signal?: AbortSignal): Promise<readonly { readonly header?: SessionHeaderLike }[]>
}

interface SessionProjectionsLike {
  getProjectionsFromCache?(
    header: SessionHeaderLike,
    keys: readonly string[],
  ): { readonly values?: { readonly workingDirectory?: unknown } } | undefined
}

interface SandboxPolicyLike {
  readonly workspaceRoot?: unknown
  resolve?(request: { readonly session: SessionLike }): unknown
}

interface FsTargetLike {
  readonly targetKey?: unknown
  readonly displayPath?: unknown
}

interface FsInfoLike {
  readonly type?: unknown
  readonly size?: unknown
  readonly dev?: unknown
  readonly ino?: unknown
}

interface FsServiceLike {
  resolve(path: string, options?: { cwd?: string; signal?: AbortSignal }): Promise<FsTargetLike>
  contains(parent: FsTargetLike, child: FsTargetLike): boolean
  stat?(target: FsTargetLike, signal?: AbortSignal): Promise<FsInfoLike | undefined>
  processPath(target: FsTargetLike): string
}

interface ResolvedWorkspaceFile {
  readonly canonicalRoot: string
  readonly canonicalPath: string
  readonly size: number | undefined
  readonly fileName: string
  readonly identity?: FileIdentity
}

interface FileIdentity {
  readonly dev: bigint
  readonly ino: bigint
}

interface FileTicketRecord extends ResolvedWorkspaceFile {
  readonly ticket: string
  readonly sessionId: string
  readonly workspaceRoot: string
  readonly requestedPath: string
  readonly expiresAt: number
}

export interface FileDownloadOptions {
  readonly now?: () => number
  readonly maxEntries?: number
  readonly ttlMs?: number
  readonly createTicket?: () => string
  readonly beforeOpen?: (target: {
    readonly sessionId: string
    readonly ticket: string
    readonly canonicalPath: string
  }) => void | Promise<void>
  readonly onHandleOpened?: (handle: FileHandle) => void
}

export interface FileDownloadBackend {
  readonly handleTicket: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  readonly handleDownload: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  readonly dispose: () => void
}

function serviceOf<T>(ctx: Context, name: string): T | undefined {
  const holder = ctx as unknown as {
    get?: (serviceName: string) => unknown
    reflect?: { get(serviceName: string): unknown }
  }
  try {
    const direct = holder.get?.(name)
    if (direct !== undefined) return direct as T
  } catch {
    // Reflection below remains the fallback on contexts without this service.
  }
  try {
    return (holder.reflect?.get(name) ?? undefined) as T | undefined
  } catch {
    return undefined
  }
}

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && (error as { code?: unknown }).code === code
}

function isMissingError(error: unknown): boolean {
  return isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR') || isErrnoCode(error, 'ENAMETOOLONG')
}

function ensureInside(root: string, target: string): void {
  const rel = relative(root, target)
  if (rel === '' || rel === '.') return
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new FileDownloadError(400, 'path-escape', 'resolved file path escapes its workspace root')
  }
}

async function cwdFromSessionHeader(header: SessionHeaderLike | undefined): Promise<string | undefined> {
  return absoluteDirectory(header?.cwd)
}

function absoluteDirectory(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) return undefined
  return resolve(value)
}

// File IDs may occupy all 64 bits on Windows. Re-read lossy service values
// from the host and compare both sides using the same exact representation.
function exactFileId(value: unknown): bigint | undefined {
  if (typeof value === 'bigint') return value
  return typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : undefined
}

function identityFromInfo(info: FsInfoLike): FileIdentity | undefined {
  const dev = exactFileId(info.dev)
  const ino = exactFileId(info.ino)
  return dev !== undefined && ino !== undefined ? { dev, ino } : undefined
}

function fileSize(value: unknown): number | undefined {
  const size = typeof value === 'bigint' ? Number(value) : value
  return typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? size : undefined
}

async function liveWorkspaceRoot(ctx: Context, live: SessionLike): Promise<string | undefined> {
  const policy = serviceOf<SandboxPolicyLike>(ctx, 'sandboxPolicy')
  if (policy !== undefined && typeof policy.resolve === 'function') {
    let resolved: unknown
    try {
      resolved = await Promise.resolve(policy.resolve({ session: live }))
    } catch {
      throw new FileDownloadError(400, 'file-unavailable', 'Session workspace policy could not be resolved')
    }
    const root = absoluteDirectory((resolved as { workspaceRoot?: unknown } | undefined)?.workspaceRoot)
    if (root !== undefined) return root
  }
  return cwdFromSessionHeader(live.header)
}

async function projectedWorkspaceRoot(ctx: Context, header: SessionHeaderLike): Promise<string | undefined> {
  const projections = serviceOf<SessionProjectionsLike>(ctx, 'sessionProjections')
  if (projections === undefined || typeof projections.getProjectionsFromCache !== 'function') return undefined
  let cached: { readonly values?: { readonly workingDirectory?: unknown } } | undefined
  try {
    cached = await Promise.resolve(projections.getProjectionsFromCache(header, ['workingDirectory']))
  } catch {
    throw new FileDownloadError(400, 'file-unavailable', 'Session working directory projection could not be resolved')
  }
  return absoluteDirectory(cached?.values?.workingDirectory)
}

/**
 * Resolve a Session's workspace root, preferring a live Session and falling
 * back to sessionPersistence/sessionQuery headers for stored Sessions.
 * @param ctx - host context carrying the lazy Session services.
 * @param sessionId - Session identity received from the browser.
 * @returns the absolute workspace directory, or undefined when unknown.
 */
export async function resolveSessionWorkspaceRoot(ctx: Context, sessionId: string): Promise<string | undefined> {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const sessions = serviceOf<SessionsLike>(ctx, 'sessions')
  if (sessions !== undefined) {
    let live: SessionLike | undefined
    try {
      live = sessions.get?.(sessionId)
    } catch {
      // Persisted lookup below covers a Session whose live accessor is unavailable.
    }
    if (live !== undefined) return await liveWorkspaceRoot(ctx, live)
  }
  let storedHeader: SessionHeaderLike | undefined
  const persistence = serviceOf<SessionPersistenceLike>(ctx, 'sessionPersistence')
  if (persistence !== undefined) {
    try {
      if (typeof persistence.stat === 'function') {
        const stored = await persistence.stat(sessionId)
        if (stored?.header !== undefined) storedHeader = stored.header
      }
      if (storedHeader === undefined && typeof persistence.list === 'function') {
        const snapshots = await persistence.list()
        const found = snapshots.find((snapshot) => snapshot?.header?.id === sessionId)
        if (found?.header !== undefined) storedHeader = found.header
      }
    } catch {
      // Session query lookup below remains a last resort.
    }
  }
  if (storedHeader === undefined) {
    const sessionQuery = serviceOf<SessionQueryLike>(ctx, 'sessionQuery')
    if (typeof sessionQuery?.listSessions === 'function') {
      try {
        const records = await sessionQuery.listSessions()
        const found = records.find((record) => record?.header?.id === sessionId)
        if (found?.header !== undefined) storedHeader = found.header
      } catch {
        return undefined
      }
    }
  }
  if (storedHeader === undefined) return undefined
  const projected = await projectedWorkspaceRoot(ctx, storedHeader)
  if (projected !== undefined) return projected
  const headerCwd = await cwdFromSessionHeader(storedHeader)
  if (headerCwd !== undefined) return headerCwd
  const policy = serviceOf<SandboxPolicyLike>(ctx, 'sandboxPolicy')
  return absoluteDirectory(policy?.workspaceRoot)
}

function requestedFileName(requestedPath: string, canonicalPath: string): string {
  const slice = requestedPath.replace(/\\/gu, '/')
  const leaf = sanitizeFileName(slice.slice(slice.lastIndexOf('/') + 1))
  if (leaf !== '') return leaf
  const canonicalLeaf = sanitizeFileName(basename(canonicalPath))
  return canonicalLeaf === '' ? 'download' : canonicalLeaf
}

function fsUnavailable(error: unknown): FileDownloadError {
  if (error instanceof FileDownloadError) return error
  if (isMissingError(error)) return new FileDownloadError(404, 'file-not-found', 'Workspace file does not exist')
  return new FileDownloadError(400, 'file-unavailable', 'Workspace file could not be resolved')
}

async function resolveWithFs(
  fs: FsServiceLike,
  workspaceRoot: string,
  requestedPath: string,
): Promise<ResolvedWorkspaceFile> {
  try {
    const rootTarget = await fs.resolve(workspaceRoot)
    const fileTarget = await fs.resolve(requestedPath, { cwd: workspaceRoot })
    if (!fs.contains(rootTarget, fileTarget)) {
      throw new FileDownloadError(400, 'path-escape', 'resolved file path escapes its workspace root')
    }
    const canonicalRoot = fs.processPath(rootTarget)
    const canonicalPath = fs.processPath(fileTarget)
    if (typeof canonicalRoot !== 'string' || typeof canonicalPath !== 'string') {
      throw new FileDownloadError(400, 'file-unavailable', 'Workspace file has no host path')
    }
    let info: FsInfoLike | undefined
    if (typeof fs.stat === 'function') {
      info = await fs.stat(fileTarget)
      if (info === undefined) throw new FileDownloadError(404, 'file-not-found', 'Workspace file does not exist')
      if (info.type !== 'file') throw new FileDownloadError(400, 'not-regular-file', 'Workspace path is not a regular file')
    } else {
      const fallbackInfo = await stat(canonicalPath, { bigint: true })
      if (!fallbackInfo.isFile()) throw new FileDownloadError(400, 'not-regular-file', 'Workspace path is not a regular file')
      info = fallbackInfo
    }
    let identity = identityFromInfo(info)
    if (identity === undefined) {
      let hostInfo
      try {
        hostInfo = await stat(canonicalPath, { bigint: true })
      } catch {
        throw new FileDownloadError(400, 'file-unavailable', 'Workspace file identity could not be inspected')
      }
      identity = identityFromInfo(hostInfo)
      if (identity === undefined) {
        throw new FileDownloadError(400, 'file-unavailable', 'Workspace file identity is unavailable')
      }
    }
    return {
      canonicalRoot: resolve(canonicalRoot),
      canonicalPath: resolve(canonicalPath),
      size: fileSize(info.size),
      fileName: requestedFileName(requestedPath, canonicalPath),
      identity,
    }
  } catch (error) {
    throw fsUnavailable(error)
  }
}

async function resolveWithNodeFs(workspaceRoot: string, requestedPath: string): Promise<ResolvedWorkspaceFile> {
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(workspaceRoot)
  } catch (error) {
    if (isMissingError(error)) throw new FileDownloadError(404, 'session-not-found', 'Session workspace does not exist')
    throw new FileDownloadError(400, 'file-unavailable', 'Session workspace could not be resolved')
  }
  const candidate = resolve(canonicalRoot, requestedPath)
  let canonicalPath: string
  try {
    canonicalPath = await realpath(candidate)
  } catch (error) {
    if (isMissingError(error)) throw new FileDownloadError(404, 'file-not-found', 'Workspace file does not exist')
    throw new FileDownloadError(400, 'file-unavailable', 'Workspace file could not be resolved')
  }
  ensureInside(canonicalRoot, canonicalPath)
  let info
  try {
    info = await stat(canonicalPath, { bigint: true })
  } catch (error) {
    if (isMissingError(error)) throw new FileDownloadError(404, 'file-not-found', 'Workspace file does not exist')
    throw new FileDownloadError(400, 'file-unavailable', 'Workspace file could not be inspected')
  }
  if (!info.isFile()) throw new FileDownloadError(400, 'not-regular-file', 'Workspace path is not a regular file')
  const identity = identityFromInfo(info)
  if (identity === undefined) {
    throw new FileDownloadError(400, 'file-unavailable', 'Workspace file identity is unavailable')
  }
  return {
    canonicalRoot,
    canonicalPath,
    size: fileSize(info.size),
    fileName: requestedFileName(requestedPath, canonicalPath),
    identity,
  }
}

async function resolveWorkspaceFile(
  ctx: Context,
  workspaceRoot: string,
  requestedPath: string,
): Promise<ResolvedWorkspaceFile> {
  if (typeof requestedPath !== 'string' || requestedPath.trim() === '') {
    throw new FileDownloadError(400, 'bad-request', 'path is required')
  }
  const fs = serviceOf<FsServiceLike>(ctx, 'fs')
  if (
    fs !== undefined
    && typeof fs.resolve === 'function'
    && typeof fs.contains === 'function'
    && typeof fs.processPath === 'function'
  ) {
    return resolveWithFs(fs, workspaceRoot, requestedPath)
  }
  return resolveWithNodeFs(workspaceRoot, requestedPath)
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string | null> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = []
    let size = 0
    let overflow = false
    let settled = false
    const finish = (value: string | null): void => {
      if (settled) return
      settled = true
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onAbort)
      req.off('aborted', onAbort)
      resolveBody(value)
    }
    const onData = (chunk: Buffer | string): void => {
      if (overflow) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.byteLength
      if (size > maxBytes) {
        overflow = true
        chunks.length = 0
        return
      }
      chunks.push(buffer)
    }
    const onEnd = (): void => {
      finish(overflow ? null : Buffer.concat(chunks, size).toString('utf8'))
    }
    const onAbort = (): void => {
      finish(null)
    }
    if (req.readableEnded) {
      finish('')
      return
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onAbort)
    req.on('aborted', onAbort)
  })
}

function parseTicketRequest(text: string, query: URLSearchParams): { sessionId: string; path: string } {
  if (text.trim() === '') {
    const sessionId = query.get('sessionId') ?? query.get('session')
    const path = query.get('path')
    if (sessionId !== null && sessionId !== '' && path !== null && path.trim() !== '') {
      return { sessionId, path }
    }
    throw new FileDownloadError(400, 'bad-request', 'request body must be JSON')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new FileDownloadError(400, 'bad-request', 'request body must be JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new FileDownloadError(400, 'bad-request', 'request body must be a JSON object')
  }
  const record = parsed as { sessionId?: unknown; path?: unknown }
  if (typeof record.sessionId !== 'string' || record.sessionId === '') {
    throw new FileDownloadError(400, 'bad-request', 'sessionId is required')
  }
  if (typeof record.path !== 'string' || record.path.trim() === '') {
    throw new FileDownloadError(400, 'bad-request', 'path is required')
  }
  return { sessionId: record.sessionId, path: record.path }
}

function setSafeFileHeaders(res: ServerResponse, fileName: string): void {
  res.setHeader('Content-Type', mimeTypeForFileName(fileName))
  res.setHeader('Content-Disposition', buildAttachmentDisposition(fileName))
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cache-Control', 'no-store, private')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'")
  res.setHeader('Accept-Ranges', 'bytes')
}

interface ByteRange {
  readonly start: number
  readonly end: number
}

type RangeOutcome =
  | { readonly status: 200 }
  | { readonly status: 206; readonly range: ByteRange }
  | { readonly status: 416 }

function parseRangeHeader(header: string | string[] | undefined, size: number): RangeOutcome {
  if (header === undefined) return { status: 200 }
  const raw = Array.isArray(header) ? header.join(',') : header
  const match = /^bytes=(\d*)-(\d*)$/u.exec(raw.trim())
  if (match === null) return { status: 416 }
  const [, startText, endText] = match
  if (startText === '' && endText === '') return { status: 416 }
  if (size === 0) return { status: 416 }
  if (startText === '') {
    const suffix = Number(endText)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { status: 416 }
    return { status: 206, range: { start: Math.max(0, size - suffix), end: size - 1 } }
  }
  const start = Number(startText)
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return { status: 416 }
  if (endText === '') return { status: 206, range: { start, end: size - 1 } }
  const parsedEnd = Number(endText)
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) return { status: 416 }
  return { status: 206, range: { start, end: Math.min(parsedEnd, size - 1) } }
}

function respondFileError(res: ServerResponse, error: unknown): void {
  if (error instanceof FileDownloadError) {
    responseJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
    return
  }
  responseJson(res, 500, { ok: false, error: { code: 'internal', message: 'File transfer failed' } })
}

function isWithinCanonicalEvidence(current: ResolvedWorkspaceFile, record: FileTicketRecord): boolean {
  return current.canonicalRoot === record.canonicalRoot && current.canonicalPath === record.canonicalPath
}

/**
 * Create the ticket/download handlers bound to one host context and its
 * connection admission wrapper.
 * @param ctx - injected host context (webServer, sessions, connection, optional fs/persistence).
 * @param admit - connection admission enforcing owner access.
 * @param options - test seams for clock, ticket entropy, and bounds.
 * @returns the two route handlers and their ticket-map disposer.
 */
export function createFileDownloadBackend(
  ctx: Context,
  admit: (req: IncomingMessage) => AdminAdmission,
  options: FileDownloadOptions = {},
): FileDownloadBackend {
  const now = options.now ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? FILE_TICKET_TTL_MS
  const maxEntries = Math.max(1, options.maxEntries ?? FILE_TICKET_MAX_ENTRIES)
  const createTicket = options.createTicket ?? (() => randomBytes(24).toString('base64url'))
  const tickets = new Map<string, FileTicketRecord>()

  const pruneExpired = (): void => {
    const at = now()
    for (const [ticket, record] of tickets) {
      if (record.expiresAt <= at) tickets.delete(ticket)
    }
  }

  const findReusable = (sessionId: string, resolved: ResolvedWorkspaceFile, requestedPath: string): FileTicketRecord | undefined => {
    const at = now()
    for (const record of tickets.values()) {
      if (record.expiresAt <= at) continue
      if (record.sessionId !== sessionId) continue
      if (record.requestedPath !== requestedPath) continue
      if (record.canonicalRoot !== resolved.canonicalRoot) continue
      if (record.canonicalPath !== resolved.canonicalPath) continue
      if (record.fileName !== resolved.fileName) continue
      return record
    }
    return undefined
  }

  const handleTicket = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const admission = admit(req)
    if ('rejection' in admission) {
      responseJson(res, admission.rejection, { ok: false, error: { code: admitRejectionCode(admission.rejection) } })
      return
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
      return
    }
    if (!sameOriginPost(req)) {
      responseJson(res, 403, { ok: false, error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' } })
      return
    }
    try {
      const text = await readBoundedBody(req, MAX_TICKET_BODY_BYTES)
      if (text === null) throw new FileDownloadError(413, 'payload-too-large', 'Request body is too large')
      let ticketUrl: URL
      try {
        ticketUrl = new URL(req.url ?? FILE_TICKET_ROUTE, 'http://dsh.internal')
      } catch {
        throw new FileDownloadError(400, 'invalid-url', 'Invalid ticket URL')
      }
      const parsed = parseTicketRequest(text, ticketUrl.searchParams)
      if (isVirtual(parsed.sessionId)) {
        throw new FileDownloadError(400, 'virtual-session', 'Virtual remote Sessions cannot issue host file tickets')
      }
      const workspaceRoot = await resolveSessionWorkspaceRoot(ctx, parsed.sessionId)
      if (workspaceRoot === undefined) throw new FileDownloadError(404, 'session-not-found', 'Session workspace not found')
      const resolved = await resolveWorkspaceFile(ctx, workspaceRoot, parsed.path)
      pruneExpired()
      const reusable = findReusable(parsed.sessionId, resolved, parsed.path)
      if (reusable !== undefined) {
        const refreshed: FileTicketRecord = {
          ...reusable,
          ...resolved,
          ticket: reusable.ticket,
          sessionId: reusable.sessionId,
          workspaceRoot: reusable.workspaceRoot,
          requestedPath: reusable.requestedPath,
          expiresAt: reusable.expiresAt,
        }
        tickets.set(reusable.ticket, refreshed)
        responseJson(res, 200, {
          ok: true,
          ticket: refreshed.ticket,
          expiresAt: refreshed.expiresAt,
          fileName: refreshed.fileName,
          mimeType: mimeTypeForFileName(refreshed.fileName),
          ...(refreshed.size === undefined ? {} : { size: refreshed.size }),
        })
        return
      }
      while (tickets.size >= maxEntries) {
        const oldest = tickets.keys().next()
        if (oldest.done === true) break
        tickets.delete(oldest.value)
      }
      let ticket = createTicket()
      while (tickets.has(ticket)) ticket = createTicket()
      const record: FileTicketRecord = {
        ticket,
        sessionId: parsed.sessionId,
        workspaceRoot,
        requestedPath: parsed.path,
        ...resolved,
        expiresAt: now() + ttlMs,
      }
      tickets.set(ticket, record)
      responseJson(res, 200, {
        ok: true,
        ticket,
        expiresAt: record.expiresAt,
        fileName: record.fileName,
        mimeType: mimeTypeForFileName(record.fileName),
        ...(record.size === undefined ? {} : { size: record.size }),
      })
    } catch (error) {
      respondFileError(res, error)
    }
  }

  const openFlags = typeof fsConstants.O_NOFOLLOW === 'number'
    && fsConstants.O_NOFOLLOW > 0
    && process.platform !== 'win32'
    ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
    : 'r'

  const handleDownload = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const admission = admit(req)
    if ('rejection' in admission) {
      responseJson(res, admission.rejection, { ok: false, error: { code: admitRejectionCode(admission.rejection) } })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD')
      responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET or HEAD' } })
      return
    }
    let closed = res.destroyed === true || res.writableEnded === true || req.aborted === true
    const onEarlyClose = (): void => { closed = true }
    res.once('close', onEarlyClose)
    req.once('aborted', onEarlyClose)
    let handle: FileHandle | undefined
    let ticketKey: string | undefined
    const closeHandle = async (): Promise<void> => {
      if (handle === undefined) return
      const active = handle
      handle = undefined
      await active.close().catch(() => {})
    }
    const refusePathChanged = (ticket: string): FileDownloadError => {
      tickets.delete(ticket)
      return new FileDownloadError(409, 'path-changed', 'Workspace file changed since its ticket was issued')
    }
    try {
      if (closed) return
      let url: URL
      try {
        url = new URL(req.url ?? FILE_DOWNLOAD_ROUTE, 'http://dsh.internal')
      } catch {
        throw new FileDownloadError(400, 'invalid-url', 'Invalid download URL')
      }
      const values = url.searchParams.getAll('ticket')
      if (values.length !== 1 || values[0] === undefined || values[0] === '') {
        throw new FileDownloadError(404, 'ticket-not-found', 'Download ticket is missing')
      }
      const ticket = values[0]
      ticketKey = ticket
      const record = tickets.get(ticket)
      if (record === undefined) throw new FileDownloadError(404, 'ticket-not-found', 'Download ticket is invalid')
      if (record.expiresAt <= now()) {
        tickets.delete(ticket)
        throw new FileDownloadError(404, 'ticket-expired', 'Download ticket has expired')
      }
      if (isVirtual(record.sessionId)) {
        tickets.delete(ticket)
        throw new FileDownloadError(400, 'virtual-session', 'Virtual remote Sessions cannot download host files')
      }
      const workspaceRoot = await resolveSessionWorkspaceRoot(ctx, record.sessionId)
      if (closed) return
      if (workspaceRoot === undefined) {
        tickets.delete(ticket)
        throw new FileDownloadError(404, 'session-not-found', 'Session workspace not found')
      }
      const verified = await resolveWorkspaceFile(ctx, workspaceRoot, record.requestedPath)
      if (closed) return
      if (!isWithinCanonicalEvidence(verified, record)) throw refusePathChanged(ticket)
      const expectedIdentity = verified.identity
      if (expectedIdentity === undefined) {
        tickets.delete(ticket)
        throw new FileDownloadError(400, 'file-unavailable', 'Workspace file identity is unavailable')
      }
      if (closed) return
      await options.beforeOpen?.({ sessionId: record.sessionId, ticket, canonicalPath: record.canonicalPath })
      if (closed) return
      try {
        handle = await open(record.canonicalPath, openFlags)
      } catch (error) {
        if (isErrnoCode(error, 'ELOOP')) throw refusePathChanged(ticket)
        throw error
      }
      options.onHandleOpened?.(handle)
      if (closed) {
        await closeHandle()
        return
      }
      const info = await handle.stat({ bigint: true })
      if (closed) {
        await closeHandle()
        return
      }
      if (!info.isFile()) throw new FileDownloadError(400, 'not-regular-file', 'Workspace path is not a regular file')
      const openedIdentity = identityFromInfo(info)
      if (openedIdentity === undefined
        || openedIdentity.dev !== expectedIdentity.dev
        || openedIdentity.ino !== expectedIdentity.ino) {
        throw refusePathChanged(ticket)
      }
      const currentReal = await realpath(record.canonicalPath).catch(() => undefined)
      if (closed) {
        await closeHandle()
        return
      }
      if (currentReal === undefined || currentReal !== record.canonicalPath) throw refusePathChanged(ticket)
      try {
        ensureInside(record.canonicalRoot, currentReal)
      } catch {
        throw refusePathChanged(ticket)
      }
      const size = fileSize(info.size)
      if (size === undefined) throw new FileDownloadError(400, 'file-unavailable', 'Workspace file size is out of range')
      if (closed) {
        await closeHandle()
        return
      }
      setSafeFileHeaders(res, record.fileName)
      const outcome = parseRangeHeader(req.headers.range, size)
      if (outcome.status === 416) {
        res.setHeader('Content-Range', `bytes */${size}`)
        res.setHeader('Content-Length', '0')
        res.writeHead(416)
        res.end()
        await closeHandle()
        return
      }
      const start = outcome.status === 206 ? outcome.range.start : 0
      const end = outcome.status === 206 ? outcome.range.end : size - 1
      const length = size === 0 ? 0 : end - start + 1
      if (outcome.status === 206) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
      res.setHeader('Content-Length', String(length))
      if (closed || res.destroyed || res.writableEnded) {
        await closeHandle()
        return
      }
      res.writeHead(outcome.status)
      if (req.method === 'HEAD' || length === 0) {
        res.end()
        await closeHandle()
        return
      }
      const activeHandle = handle
      const stream = activeHandle.createReadStream({ start, end, autoClose: false })
      handle = undefined
      await new Promise<void>((resolveStream) => {
        let settled = false
        const settle = (): void => {
          if (settled) return
          settled = true
          res.off('close', onResClose)
          res.off('finish', onResFinish)
          stream.destroy()
          void activeHandle.close().catch(() => {}).finally(resolveStream)
        }
        const onResClose = (): void => { settle() }
        const onResFinish = (): void => { settle() }
        stream.once('error', (error) => {
          if (!res.headersSent) respondFileError(res, error)
          else if (!res.destroyed) res.destroy(error instanceof Error ? error : undefined)
          settle()
        })
        stream.once('close', settle)
        res.once('close', onResClose)
        res.once('finish', onResFinish)
        if (res.destroyed || res.writableEnded) {
          stream.destroy()
          settle()
          return
        }
        stream.pipe(res)
      })
    } catch (error) {
      if (error instanceof FileDownloadError && error.code === 'path-changed' && ticketKey !== undefined) {
        tickets.delete(ticketKey)
      }
      if (!closed) {
        if (!res.headersSent) respondFileError(res, error)
        else if (!res.destroyed) res.destroy()
      }
    } finally {
      res.off('close', onEarlyClose)
      req.off('aborted', onEarlyClose)
      await closeHandle()
    }
  }

  return {
    handleTicket,
    handleDownload,
    dispose: () => {
      tickets.clear()
    },
  }
}
