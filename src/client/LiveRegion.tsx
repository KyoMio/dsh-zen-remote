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
}

export interface StatusNoticeProps extends Omit<HTMLAttributes<HTMLElement>, 'children' | 'role'> {
  children?: ReactNode
  as?: LiveRegionElement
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
  ...rest
}: FormErrorProps): ReactElement {
  const Tag = as
  const visible = hasVisibleContent(children)
  return (
    <Tag
      {...(visible ? rest : {})}
      id={id}
      role="alert"
      aria-atomic="true"
      className={visible ? className : 'sr-only'}
      style={visible ? style : SR_ONLY_STYLE}
    >
      {visible ? children : null}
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
  ...rest
}: StatusNoticeProps): ReactElement {
  const Tag = as
  const visible = hasVisibleContent(children)
  return (
    <Tag
      {...(visible ? rest : {})}
      id={id}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={visible ? className : 'sr-only'}
      style={visible ? style : SR_ONLY_STYLE}
    >
      {visible ? children : null}
    </Tag>
  )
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
 * Visually hidden polite live-region announcer hook.
 * Returns a stable intrinsic `<span>` element (`announcer`) whose DOM node
 * identity stays fixed across `announce()` calls; repeated identical messages
 * clear text content first and re-insert on the next frame so screen readers
 * re-announce them reliably.
 */
export function useAnnouncer(options?: UseAnnouncerOptions): AnnouncerHandle {
  const politeness = options?.politeness ?? 'polite'
  const [message, setMessage] = useState('')
  const currentRef = useRef('')
  const cancelPendingRef = useRef<(() => void) | null>(null)

  const cancelPending = useCallback((): void => {
    if (cancelPendingRef.current !== null) {
      cancelPendingRef.current()
      cancelPendingRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      cancelPending()
    }
  }, [cancelPending])

  const clear = useCallback((): void => {
    cancelPending()
    currentRef.current = ''
    setMessage('')
  }, [cancelPending])

  const announce = useCallback(
    (raw: string): void => {
      cancelPending()
      const next = raw.trim()
      if (next === '') {
        currentRef.current = ''
        setMessage('')
        return
      }
      if (currentRef.current === next) {
        currentRef.current = ''
        setMessage('')
        cancelPendingRef.current = scheduleNextFrame(() => {
          cancelPendingRef.current = null
          currentRef.current = next
          setMessage(next)
        })
        return
      }
      currentRef.current = next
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
