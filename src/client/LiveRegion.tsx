import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, HTMLAttributes, ReactElement, ReactNode } from 'react'

type LiveRegionElement = 'p' | 'div' | 'span'

export const SR_ONLY_STYLE: CSSProperties = {
  position: 'absolute',
  top: 0,
  left: 0,
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: 0,
}

export interface FormErrorProps extends Omit<HTMLAttributes<HTMLElement>, 'children' | 'role'> {
  children?: ReactNode
  as?: LiveRegionElement
  /** Monotonic counter: advancing it replays unchanged text for screen readers. */
  announceSeq?: number
}

export interface StatusNoticeProps extends Omit<HTMLAttributes<HTMLElement>, 'children' | 'role'> {
  children?: ReactNode
  as?: LiveRegionElement
  /** Monotonic counter: advancing it replays unchanged text for screen readers. */
  announceSeq?: number
}

export interface UseAnnouncerOptions {
  politeness?: 'polite' | 'assertive'
}

export interface AnnouncerHandle {
  announce: (message: string) => void
  clear: () => void
  announcer: ReactElement
}

function hasVisibleContent(children: ReactNode): boolean {
  if (children === null || children === undefined || children === false || children === true) return false
  if (typeof children === 'string') return children.trim().length > 0
  return true
}

/**
 * The exact text a live region would commit for these children, or null when
 * the content has no textual signature (empty, or an opaque element tree).
 * Two consecutive commits with the same non-null signature are indistinguishable
 * to a screen reader, so replaying them needs the explicit clear + restore.
 */
export function extractTextSignature(children: ReactNode): string | null {
  if (typeof children === 'string') {
    const trimmed = children.trim()
    return trimmed === '' ? null : trimmed
  }
  if (typeof children === 'number') return String(children)
  if (Array.isArray(children)) {
    let signature = ''
    for (const child of children) {
      const part = extractTextSignature(child)
      if (part !== null) signature += part
    }
    return signature === '' ? null : signature
  }
  return null
}

function scheduleNextFrame(cb: () => void): () => void {
  if (typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function') {
    const id = requestAnimationFrame(cb)
    return () => cancelAnimationFrame(id)
  }
  const id = setTimeout(cb, 0)
  return () => clearTimeout(id)
}

/**
 * Keeps a live region empty for exactly one commit when `announceSeq` advances
 * over otherwise unchanged text, then restores the text on the next frame.
 * The empty text must commit before the restore is scheduled: scheduling both
 * from one event lets React merge them into zero DOM text changes, which
 * screen readers never announce.
 */
function useReplayedClear(announceSeq: number | undefined, textKey: string | null): boolean {
  const [cleared, setCleared] = useState(false)
  // Bumped on every replay so a repeat that arrives while the restore frame is
  // still pending cancels the stale frame and schedules a fresh one.
  const [replayEpoch, setReplayEpoch] = useState(0)
  const lastSeqRef = useRef<number | undefined>(announceSeq)
  const lastTextRef = useRef<string | null>(textKey)

  useEffect(() => {
    const previousSeq = lastSeqRef.current
    const previousText = lastTextRef.current
    lastSeqRef.current = announceSeq
    lastTextRef.current = textKey
    if (textKey !== previousText) {
      // New copy must never get hidden by a clear requested for the old one.
      setCleared(false)
      return
    }
    if (announceSeq === undefined || previousSeq === undefined || announceSeq <= previousSeq) return
    if (textKey === null || previousText === null) return
    setCleared(true)
    setReplayEpoch((epoch) => epoch + 1)
  }, [announceSeq, textKey])

  useEffect(() => {
    if (!cleared) return
    const cancel = scheduleNextFrame(() => { setCleared(false) })
    return cancel
  }, [cleared, replayEpoch])

  return cleared
}

/**
 * Persistent ARIA alert container for dynamic form and action errors.
 * Keeps the `role="alert"` node mounted in the accessibility tree before text
 * insertion, using inline visually-hidden styling while empty so desktop
 * pages incur no global stylesheet side effects.
 */
export function FormError({
  children,
  className,
  id,
  style,
  as = 'p',
  announceSeq,
  ...rest
}: FormErrorProps): ReactElement {
  const Tag = as
  const visible = hasVisibleContent(children)
  const replaying = useReplayedClear(announceSeq, extractTextSignature(children))
  const shown = visible && !replaying
  return (
    <Tag
      {...(shown ? rest : {})}
      id={id}
      role="alert"
      aria-atomic="true"
      className={shown ? className : 'sr-only'}
      style={shown ? style : SR_ONLY_STYLE}
    >
      {shown ? children : null}
    </Tag>
  )
}

/**
 * Persistent ARIA polite status container for non-blocking confirmations,
 * pairing poll outcomes, export notes, and connection status lines.
 */
export function StatusNotice({
  children,
  className,
  id,
  style,
  as = 'p',
  announceSeq,
  ...rest
}: StatusNoticeProps): ReactElement {
  const Tag = as
  const visible = hasVisibleContent(children)
  const replaying = useReplayedClear(announceSeq, extractTextSignature(children))
  const shown = visible && !replaying
  return (
    <Tag
      {...(shown ? rest : {})}
      id={id}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={shown ? className : 'sr-only'}
      style={shown ? style : SR_ONLY_STYLE}
    >
      {shown ? children : null}
    </Tag>
  )
}

/**
 * Visually hidden polite live-region announcer hook.
 * Returns a stable intrinsic `<span>` element (`announcer`) whose DOM node
 * identity stays fixed across `announce()` calls. Repeating the same message
 * commits empty text first and restores it only after that commit lands, so a
 * batched clear plus restore cannot collapse into a zero-change render and a
 * frame that runs before the commit cannot swallow the replay.
 */
export function useAnnouncer(options?: UseAnnouncerOptions): AnnouncerHandle {
  const politeness = options?.politeness ?? 'polite'
  const [message, setMessage] = useState('')
  // Advances on every replay so the empty commit lands even when the rendered
  // text is already empty; the restore effect keys off both values.
  const [clearEpoch, setClearEpoch] = useState(0)
  // Only ever mirrors the text actually committed to the DOM.
  const committedRef = useRef('')
  const pendingRestoreRef = useRef<string | null>(null)
  const cancelPendingRef = useRef<(() => void) | null>(null)

  const cancelPending = useCallback((): void => {
    if (cancelPendingRef.current !== null) {
      cancelPendingRef.current()
      cancelPendingRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      pendingRestoreRef.current = null
      cancelPending()
    }
  }, [cancelPending])

  // Runs after a commit: only an already-committed empty text may schedule the
  // restore, so the replay always produces a real text change.
  useEffect(() => {
    committedRef.current = message
    if (message !== '' || pendingRestoreRef.current === null) return
    const restore = pendingRestoreRef.current
    cancelPendingRef.current = scheduleNextFrame(() => {
      cancelPendingRef.current = null
      pendingRestoreRef.current = null
      setMessage(restore)
    })
    return () => { cancelPending() }
  }, [message, clearEpoch, cancelPending])

  const clear = useCallback((): void => {
    cancelPending()
    pendingRestoreRef.current = null
    setMessage('')
  }, [cancelPending])

  const announce = useCallback(
    (raw: string): void => {
      const next = raw.trim()
      if (next === '') {
        cancelPending()
        pendingRestoreRef.current = null
        setMessage('')
        return
      }
      // Same text as the visible region or as a restore already in flight:
      // commit empty text now and replay only after that commit lands, so two
      // identical calls inside one batch still produce a real text change.
      if (committedRef.current === next || pendingRestoreRef.current === next) {
        cancelPending()
        pendingRestoreRef.current = next
        setMessage('')
        setClearEpoch((epoch) => epoch + 1)
        return
      }
      cancelPending()
      pendingRestoreRef.current = null
      setMessage(next)
    },
    [cancelPending],
  )

  const announcer = (
    <span className="sr-only" style={SR_ONLY_STYLE} role="status" aria-live={politeness} aria-atomic="true">
      {message}
    </span>
  )

  return { announce, clear, announcer }
}
