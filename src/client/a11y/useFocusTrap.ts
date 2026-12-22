/**
 * Shared React focus-trap hook for in-place modals, bottom sheets, and overlays.
 * Saves document.activeElement on activation, moves initial focus into the
 * container, traps Tab / Shift+Tab among visible enabled focusable controls,
 * handles Escape via a stable ref callback, and restores focus on cleanup.
 */

import * as React from 'react'
import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'

let fallbackIdCounter = 0

export function useSafeId(prefix = 'zr-a11y'): string {
  const reactUseId = (React as { useId?: () => string }).useId
  if (typeof reactUseId === 'function') {
    return reactUseId()
  }
  const ref = useRef<string | null>(null)
  if (ref.current === null) {
    fallbackIdCounter += 1
    ref.current = `${prefix}-${fallbackIdCounter}`
  }
  return ref.current
}

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

function isElementVisible(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false
  if (el.closest('[hidden], [inert]') !== null) return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  return true
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
  return nodes.filter((el) => isElementVisible(el) && el.tabIndex >= 0)
}

export interface UseFocusTrapOptions {
  /** Whether the trap is active (defaults to true). */
  active?: boolean | undefined
  /** Invoked when Escape is pressed and canEscape is true. */
  onEscape?: (() => void) | undefined
  /** When false, Escape is suppressed (e.g. during busy async operations). Defaults to true. */
  canEscape?: boolean | undefined
  /** Optional ref to focus on initial activation instead of the first focusable control. */
  initialFocusRef?: RefObject<HTMLElement | null> | undefined
  /** Optional ref to restore focus to on cleanup instead of the previously active element. */
  restoreFocusRef?: RefObject<HTMLElement | null> | undefined
  /** Whether to trap Tab/Shift+Tab inside the container (defaults to true; set false for non-modal popovers). */
  trapTab?: boolean | undefined
}

export function useFocusTrap<T extends HTMLElement = HTMLDivElement>(
  containerRef: RefObject<T | null>,
  options: UseFocusTrapOptions = {},
): void {
  const {
    active = true,
    onEscape,
    canEscape = true,
    initialFocusRef,
    restoreFocusRef,
    trapTab = true,
  } = options

  const onEscapeRef = useRef(onEscape)
  onEscapeRef.current = onEscape
  const canEscapeRef = useRef(canEscape)
  canEscapeRef.current = canEscape
  const restoreFocusRefLatest = useRef(restoreFocusRef)
  restoreFocusRefLatest.current = restoreFocusRef
  const initialFocusRefLatest = useRef(initialFocusRef)
  initialFocusRefLatest.current = initialFocusRef

  useEffect(() => {
    if (!active) return
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
    const container = containerRef.current

    const previousActive = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null

    // Move focus into container only if focus is not already inside it (preserves child autoFocus).
    if (container !== null && !container.contains(document.activeElement)) {
      const explicitTarget = initialFocusRefLatest.current?.current ?? null
      if (explicitTarget !== null && container.contains(explicitTarget)) {
        explicitTarget.focus()
      } else {
        const focusables = getFocusableElements(container)
        const first = focusables[0]
        if (first !== undefined) {
          first.focus()
        } else {
          if (!container.hasAttribute('tabindex')) {
            container.setAttribute('tabindex', '-1')
          }
          container.focus()
        }
      }
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (canEscapeRef.current && onEscapeRef.current !== undefined) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          onEscapeRef.current()
        }
        return
      }

      if (!trapTab || event.key !== 'Tab') return
      const activeContainer = containerRef.current
      if (activeContainer === null) return

      const focusables = getFocusableElements(activeContainer)
      if (focusables.length === 0) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (!activeContainer.hasAttribute('tabindex')) {
          activeContainer.setAttribute('tabindex', '-1')
        }
        activeContainer.focus()
        return
      }

      const first = focusables[0]!
      const last = focusables[focusables.length - 1]!
      const current = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null

      if (event.shiftKey) {
        if (current === null || current === first || !activeContainer.contains(current)) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          last.focus()
        }
      } else {
        if (current === null || current === last || !activeContainer.contains(current)) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          first.focus()
        }
      }
    }

    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      const restoreTarget = restoreFocusRefLatest.current?.current ?? previousActive
      if (restoreTarget !== null && restoreTarget.isConnected) {
        restoreTarget.focus()
      }
    }
  }, [active, containerRef, trapTab])
}
