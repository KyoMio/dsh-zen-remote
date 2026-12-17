/**
 * S7 attachment plumbing: the string math plus the thumbnail registry.
 *
 * Kept free of React so `test/upload-endpoint.test.mjs` can import it
 * directly under Node's type stripping.
 *
 * The one idea worth stating up front: **the composer draft is the only state
 * this feature has.** Every attachment is an `@.dsh-uploads/name` token in the
 * draft text, and the chip row is a pure function of that text. Nothing to
 * keep in sync — the user deleting the token by hand, or the official send
 * clearing the draft, makes the chips disappear on their own.
 */

export const UPLOAD_ROUTE = '/_dsh/mobile-nav/upload'

export const UPLOAD_DIR = '.dsh-uploads'

/**
 * One attachment mention in the draft.
 *
 * `\S+` is safe as the terminator because {@link safeUploadName} (host side)
 * folds every whitespace run in a filename into `_` — a path with a space in
 * it would break the `@` mention for the agent too, not just for this regex.
 */
const MENTION = new RegExp(`@(${UPLOAD_DIR.replace('.', '\\.')}/\\S+)`, 'g')

type UploadResponseBody =
  | { ok: true; relPath: string }
  | { ok: false; error?: { code?: string; message?: string } }

export class UploadHttpError extends Error {
  readonly status: number
  readonly code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.status = status
    if (code !== undefined) this.code = code
  }
}

/** UI translation keys used by {@link uploadErrorSummary}. */
export type UploadErrorKey =
  | 'attachFailed'
  | 'attachFailedUnauthorized'
  | 'attachFailedForbidden'
  | 'attachFailedUnavailable'

/**
 * Format a concise localized label for mobile upload failures (including plain-text
 * 401/403/503 host rejections).
 * @param cause - thrown error from upload fetch/parsing.
 * @param t - component translation lookup.
 * @returns short user-visible status label.
 */
export function uploadErrorSummary(
  cause: unknown,
  t: (key: UploadErrorKey) => string,
): string {
  if (cause instanceof UploadHttpError) {
    if (cause.status === 401 || cause.code === 'unauthorized') return t('attachFailedUnauthorized')
    if (cause.status === 403 || cause.code === 'forbidden') return t('attachFailedForbidden')
    if (cause.status === 503 || cause.code === 'service-unavailable') return t('attachFailedUnavailable')
    if (cause.status >= 400) return `${t('attachFailed')} (HTTP ${cause.status})`
  }
  return t('attachFailed')
}

/**
 * Parse the upload endpoint's response, handling both JSON envelopes and
 * plain-text error pages (such as DSH 0.2.2+ WebServer 401/403/503 responses).
 * @param response - Fetch response (or minimal test double).
 * @returns the workspace-relative path on success.
 */
export async function parseUploadResponse(
  response: Pick<Response, 'ok' | 'status' | 'text'>,
): Promise<string> {
  const raw = await response.text()
  let body: UploadResponseBody | undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && 'ok' in parsed) {
      body = parsed as UploadResponseBody
    }
  } catch {
    // Plain-text 401/403/503 or non-JSON proxy error page.
    body = undefined
  }
  if (response.ok && body?.ok === true && typeof body.relPath === 'string') {
    return body.relPath
  }
  if (body?.ok === false) {
    const code = typeof body.error?.code === 'string' && body.error.code !== '' ? body.error.code : undefined
    const message = typeof body.error?.message === 'string' && body.error.message !== ''
      ? body.error.message
      : code ?? `HTTP ${response.status}`
    throw new UploadHttpError(message, response.status, code)
  }
  const snippet = raw.trim()
  const message = snippet !== '' ? `HTTP ${response.status}: ${snippet.slice(0, 120)}` : `HTTP ${response.status}`
  throw new UploadHttpError(message, response.status)
}

/**
 * The upload URL for one file. Root-relative on purpose: through the
 * gateway half the pairing cookie only rides along same-origin.
 * @param sessionId - target session (its workspace receives the file).
 * @param name - the browser filename; the host sanitizes it again.
 * @returns a root-relative URL.
 */
export function uploadUrl(sessionId: string, name: string): string {
  const query = new URLSearchParams({ session: sessionId, name })
  return `${UPLOAD_ROUTE}?${query.toString()}`
}

/**
 * Every attachment mentioned in a draft, in reading order, without repeats.
 * @param draft - the composer draft text.
 * @returns workspace-relative paths (no leading `@`).
 */
export function mentionsIn(draft: string): string[] {
  return [...new Set([...draft.matchAll(MENTION)].map((match) => match[1] as string))]
}

/**
 * Append one `@path` mention to the draft.
 *
 * Separated from whatever came before by a space (or a newline when the draft
 * already ends in one), and trailed by a space so the next mention does not
 * fuse onto this one — and so {@link draftWithoutMention} can lift it back out
 * without leaving a double space behind.
 * @param draft - the current draft text.
 * @param relPath - workspace-relative path returned by the upload route.
 * @returns the next draft.
 */
export function draftWithMention(draft: string, relPath: string): string {
  if (draft === '' || draft.endsWith('\n') || draft.endsWith(' ')) return `${draft}@${relPath} `
  return `${draft} @${relPath} `
}

/**
 * The two draft writers the attachment flow can use. `setDraft` replaces the
 * WHOLE draft with plain text (and, on DSH 0.2.1+, drops any inline reference
 * chips the user had in it); `appendDraft` adds text after the current draft
 * as new paragraphs and keeps its text and references. DSH 0.2.1-rc.3 grew
 * `appendDraft` on the composer editor runtime; it is optional here because
 * older hosts — and, as of rc.3, the public slot `inputActions` face itself —
 * do not carry it, so it is feature-detected at runtime, never assumed.
 */
export interface DraftWriter {
  setDraft(text: string): void
  appendDraft?: (text: string) => void
}

/**
 * The host's non-destructive append, when the running DSH exposes one.
 * @param actions - the slot's `inputActions` (or any object carrying them).
 * @returns a bound `appendDraft`, or undefined when the host has none.
 */
export function appendDraftOf(actions: object): ((text: string) => void) | undefined {
  const append = (actions as { appendDraft?: unknown }).appendDraft
  return typeof append === 'function' ? (append as (text: string) => void).bind(actions) : undefined
}

/**
 * Write one `@path` mention into the composer.
 *
 * Prefers `appendDraft` (no whole-draft rewrite, so nothing the user typed or
 * referenced meanwhile can be lost); falls back to `setDraft` with
 * {@link draftWithMention} over `base` on a host without it.
 * @param actions - the draft writers.
 * @param base - the draft to rebase onto for the `setDraft` fallback.
 * @param relPath - workspace-relative path returned by the upload route.
 * @returns the draft text the fallback wrote, or `base` unchanged when the
 *   host appended for us (the next render's `useInput` carries the result).
 */
export function writeMention(actions: DraftWriter, base: string, relPath: string): string {
  const append = appendDraftOf(actions)
  if (append !== undefined) {
    append(`@${relPath} `)
    return base
  }
  const next = draftWithMention(base, relPath)
  actions.setDraft(next)
  return next
}

/**
 * Remove one `@path` mention from the draft — what a chip's × does.
 *
 * The file itself stays on disk: it is a few KB in a directory the user can
 * clear whenever, and deleting it would need a second host route whose only
 * job is destruction.
 * @param draft - the current draft text.
 * @param relPath - the attachment to drop.
 * @returns the next draft; whitespace-only collapses to empty.
 */
export function draftWithoutMention(draft: string, relPath: string): string {
  const token = `@${relPath}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Right boundary only: a shorter mention must never truncate a longer one
  // (`file-b9a9` vs `file-b9a9-1`). Consume one trailing space when present so
  // existing draft spacing stays tidy.
  const next = draft.replace(new RegExp(`${token}(?=$|\\s) ?`, 'g'), '')
  return next.trim() === '' ? '' : next
}

export function leafOf(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf('/') + 1)
}

/**
 * Shorten a filename from the MIDDLE, so both the stem and the extension stay
 * readable (CSS `text-overflow` can only cut one end).
 * @param text - the filename.
 * @param max - budget in characters, including the ellipsis.
 * @returns the original when it fits, else head + `…` + tail.
 */
export function middleEllipsis(text: string, max = 18): string {
  if (text.length <= max) return text
  const head = Math.ceil((max - 1) / 2)
  return `${text.slice(0, head)}…${text.slice(text.length - (max - 1 - head))}`
}

/**
 * Preview URLs by attachment path.
 *
 * Module-level because the button that creates them and the chip row that
 * renders them are two different slot entries with no shared React ancestor.
 * Nothing persists it: after a reload the draft still carries the mentions
 * (it is persisted) but this map is empty, so those chips render as file
 * chips. That degradation is correct — the browser-owned blob is gone.
 */
const thumbnails = new Map<string, string>()

/**
 * Original browser filenames by attachment path.
 *
 * The draft mentions carry the host's compacted leaf (`@.dsh-uploads/quarterl-a1b2.pdf`),
 * so the chip row would otherwise show the short stored name. Keep the
 * browser's own label beside the previews and drop it in
 * {@link releaseThumbnailsExcept} when the mention leaves the draft.
 */
const originalNames = new Map<string, string>()

/**
 * Register a preview for an uploaded image.
 * @param relPath - workspace-relative path the file landed on.
 * @param blob - the browser-owned file.
 */
export function rememberThumbnail(relPath: string, blob: Blob): void {
  if (!blob.type.startsWith('image/')) return
  const previous = thumbnails.get(relPath)
  if (previous !== undefined) URL.revokeObjectURL(previous)
  thumbnails.set(relPath, URL.createObjectURL(blob))
}

/** The preview URL for one attachment, or undefined when there is none. */
export function thumbnailFor(relPath: string): string | undefined {
  return thumbnails.get(relPath)
}

/**
 * Remember the browser's filename for one uploaded attachment.
 * @param relPath - workspace-relative path the file landed on.
 * @param name - the original `File.name`.
 */
export function rememberOriginalName(relPath: string, name: string): void {
  if (name === '') return
  originalNames.set(relPath, name)
}

/** The original browser filename for one attachment, or undefined when none is cached. */
export function originalNameFor(relPath: string): string | undefined {
  return originalNames.get(relPath)
}

/**
 * Revoke and forget every preview and original filename whose attachment is no
 * longer in the draft. Called whenever the chip row re-renders, so a removed
 * chip frees its blob and its label.
 * @param keep - the attachments still mentioned.
 */
export function releaseThumbnailsExcept(keep: readonly string[]): void {
  const live = new Set(keep)
  for (const [relPath, url] of thumbnails) {
    if (live.has(relPath)) continue
    URL.revokeObjectURL(url)
    thumbnails.delete(relPath)
  }
  for (const relPath of originalNames.keys()) {
    if (!live.has(relPath)) originalNames.delete(relPath)
  }
}
