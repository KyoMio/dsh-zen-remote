/**
 * Shared live-region primitives and polite announcer hook for the client bundle.
 * Keeps containers mounted in the DOM so assistive technologies (VoiceOver,
 * NVDA, JAWS) reliably announce dynamic text insertions and repeated messages.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'

export interface FormErrorProps {
  message?: string | null | undefined
  id?: string | undefined
  className?: string | undefined
  style?: CSSProperties | undefined
  dataAttr?: Record<string, string | undefined> | undefined
}

export function FormError({ message, id, className, style, dataAttr }: FormErrorProps): ReactNode {
  const hasMessage = message !== undefined && message !== null && message !== ''
  return (
    <div
      id={id}
      role="alert"
      aria-atomic="true"
      className={hasMessage ? className : undefined}
      style={hasMessage ? style : undefined}
      {...(hasMessage ? dataAttr : undefined)}
    >
      {hasMessage ? message : null}
    </div>
  )
}

export interface StatusNoticeProps {
  message?: string | null | undefined
  id?: string | undefined
  className?: string | undefined
  style?: CSSProperties | undefined
  dataAttr?: Record<string, string | undefined> | undefined
}

export function StatusNotice({ message, id, className, style, dataAttr }: StatusNoticeProps): ReactNode {
  const hasMessage = message !== undefined && message !== null && message !== ''
  return (
    <div
      id={id}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={hasMessage ? className : undefined}
      style={hasMessage ? style : undefined}
      {...(hasMessage ? dataAttr : undefined)}
    >
      {hasMessage ? message : null}
    </div>
  )
}

export interface UseAnnouncerResult {
  announce: (message: string) => void
  AnnouncerRegion: () => ReactNode
}

export function useAnnouncer(): UseAnnouncerResult {
  const [text, setText] = useState('')
  const rafRef = useRef<number | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafRef.current)
    }
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
    }
  }, [])

  const announce = useCallback((message: string) => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setText('')
    if (typeof requestAnimationFrame === 'function') {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null
        setText(message)
      })
    } else {
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        setText(message)
      }, 0)
    }
  }, [])

  const AnnouncerRegion = useCallback((): ReactNode => (
    <span className="zr-sr-only" role="status" aria-live="polite" aria-atomic="true">
      {text}
    </span>
  ), [text])

  return { announce, AnnouncerRegion }
}
