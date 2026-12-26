import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  'iframe',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

interface TrapEntry {
  readonly id: number
  readonly containerRef: RefObject<HTMLElement | null>
}

let nextTrapId = 1
const activeTraps: TrapEntry[] = []

function isTopmostTrap(entry: TrapEntry): boolean {
  const top = activeTraps[activeTraps.length - 1]
  return top !== undefined && top.id === entry.id
}

function removeTrap(entry: TrapEntry): void {
  const index = activeTraps.findIndex((item) => item.id === entry.id)
  if (index !== -1) activeTraps.splice(index, 1)
}

/** Returns the current number of active focus traps (primarily for testing). */
export function getActiveFocusTrapCount(): number {
  return activeTraps.length
}

function isHiddenOrInert(element: HTMLElement, boundary: HTMLElement): boolean {
  let current: HTMLElement | null = element
  while (current !== null) {
    if (
      current.hasAttribute('hidden')
      || current.hasAttribute('inert')
      || current.getAttribute('aria-hidden') === 'true'
      || (current as HTMLElement & { inert?: boolean }).inert === true
    ) {
      return true
    }
    if (current.style?.display === 'none' || current.style?.visibility === 'hidden') {
      return true
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(current)
      if (style.display === 'none' || style.visibility === 'hidden') return true
    }
    if (current === boundary) break
    current = current.parentElement
  }
  return false
}

/**
 * Returns visible, enabled, tabbable elements inside `container` in DOM order.
 */
export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
  return nodes.filter((el) => {
    if (el.hasAttribute('disabled')) return false
    const tabIndexAttr = el.getAttribute('tabindex')
    if (tabIndexAttr !== null && Number(tabIndexAttr) < 0) return false
    return !isHiddenOrInert(el, container)
  })
}

function safeFocus(element: HTMLElement | null | undefined): void {
  if (element === null || element === undefined) return
  if (typeof element.focus === 'function') {
    element.focus()
  }
}

export interface UseFocusTrapOptions {
  /** Whether the trap is currently active. Defaults to true. */
  active?: boolean | undefined
  /** Called when Escape is pressed while this trap is the topmost active trap. */
  onEscape?: (() => void) | undefined
  /** When true, Escape does not invoke `onEscape` (e.g. during busy/saving locks). */
  escapeDisabled?: boolean | undefined
  /** Restore focus to the previously focused element on deactivation. Defaults to true. */
  restoreFocus?: boolean | undefined
  /** Optional explicit initial focus target inside the container. */
  initialFocusRef?: RefObject<HTMLElement | null> | undefined
}

/**
 * Stack-aware focus trap hook for modal dialogs and bottom sheets.
 * Only the topmost active trap on the stack handles Tab/Shift+Tab and Escape,
 * preventing parent modals from hijacking keyboard navigation from nested child modals.
 */
export function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  options: UseFocusTrapOptions = {},
): void {
  const {
    active = true,
    onEscape,
    escapeDisabled = false,
    restoreFocus = true,
    initialFocusRef,
  } = options

  const onEscapeRef = useRef(onEscape)

  const escapeDisabledRef = useRef(escapeDisabled)

  useEffect(() => {
    onEscapeRef.current = onEscape
    escapeDisabledRef.current = escapeDisabled
  }, [onEscape, escapeDisabled])

  useEffect(() => {
    if (!active || typeof document === 'undefined') return
    const container = containerRef.current

    const activeElOnMount = document.activeElement as HTMLElement | null | undefined
    const previousFocus =
      activeElOnMount !== null && activeElOnMount !== undefined && typeof activeElOnMount.focus === 'function'
        ? activeElOnMount
        : null

    const entry: TrapEntry = { id: nextTrapId++, containerRef }
    activeTraps.push(entry)

    if (container !== null) {
      const currentActive = document.activeElement as Node | null | undefined
      const alreadyInside = currentActive !== null && currentActive !== undefined && container.contains(currentActive)
      if (!alreadyInside) {
        const explicitTarget = initialFocusRef?.current ?? null
        if (explicitTarget !== null && container.contains(explicitTarget) && !isHiddenOrInert(explicitTarget, container)) {
          safeFocus(explicitTarget)
        } else {
          const focusables = getFocusableElements(container)
          const first = focusables[0]
          if (first !== undefined) {
            safeFocus(first)
          } else {
            if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1')
            safeFocus(container)
          }
        }
      }
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isTopmostTrap(entry)) return

      if (event.key === 'Escape') {
        if (!escapeDisabledRef.current && onEscapeRef.current !== undefined) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          onEscapeRef.current()
        }
        return
      }

      if (event.key !== 'Tab') return
      const activeContainer = containerRef.current
      if (activeContainer === null) return

      const focusables = getFocusableElements(activeContainer)
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      if (first === undefined || last === undefined) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (!activeContainer.hasAttribute('tabindex')) activeContainer.setAttribute('tabindex', '-1')
        safeFocus(activeContainer)
        return
      }

      const activeEl = document.activeElement as Node | null | undefined
      const inside = activeEl !== null && activeEl !== undefined && activeContainer.contains(activeEl)

      if (event.shiftKey) {
        if (!inside || activeEl === first || activeEl === activeContainer) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          safeFocus(last)
        }
      } else if (!inside || activeEl === last) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        safeFocus(first)
      }
    }

    if (typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', onKeyDown)
    }

    return () => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', onKeyDown)
      }
      const wasTopmost = isTopmostTrap(entry)
      removeTrap(entry)
      if (!wasTopmost || !restoreFocus) return
      if (
        previousFocus !== null
        && previousFocus.isConnected !== false
        && typeof document !== 'undefined'
        && !isHiddenOrInert(previousFocus, document.body)
      ) {
        safeFocus(previousFocus)
        return
      }
      const nextTop = activeTraps[activeTraps.length - 1]
      const nextContainer = nextTop?.containerRef.current ?? null
      if (nextContainer === null || nextContainer.isConnected === false) return
      const nextFocusables = getFocusableElements(nextContainer)
      const first = nextFocusables[0]
      if (first !== undefined) {
        safeFocus(first)
      } else {
        if (!nextContainer.hasAttribute('tabindex')) nextContainer.setAttribute('tabindex', '-1')
        safeFocus(nextContainer)
      }
    }
  }, [containerRef, active, restoreFocus, initialFocusRef])
}
