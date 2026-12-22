/**
 * Shared accessible modal dialog wrapper rendered in place (no react-dom portals).
 * Exposes role="dialog", aria-modal="true", and a required accessible name via
 * aria-labelledby or aria-label, paired with useFocusTrap for Tab containment,
 * Escape dismissal, and focus restoration.
 */

import { useRef } from 'react'
import type { CSSProperties, ReactNode, RefObject } from 'react'
import { useFocusTrap } from './useFocusTrap.ts'

interface ModalDialogBaseProps {
  children: ReactNode
  onClose: () => void
  /** When false, both backdrop clicks and Escape are blocked (e.g. during busy async work). */
  canClose?: boolean | undefined
  backdropClassName?: string | undefined
  backdropStyle?: CSSProperties | undefined
  backdropDataAttr?: Record<string, string | undefined> | undefined
  panelClassName?: string | undefined
  panelStyle?: CSSProperties | undefined
  panelDataAttr?: Record<string, string | undefined> | undefined
  initialFocusRef?: RefObject<HTMLElement | null> | undefined
  restoreFocusRef?: RefObject<HTMLElement | null> | undefined
}

export type ModalDialogProps =
  | (ModalDialogBaseProps & { ariaLabelledBy: string; ariaLabel?: undefined })
  | (ModalDialogBaseProps & { ariaLabel: string; ariaLabelledBy?: undefined })

export function ModalDialog({
  children,
  onClose,
  canClose = true,
  backdropClassName,
  backdropStyle,
  backdropDataAttr,
  panelClassName,
  panelStyle,
  panelDataAttr,
  initialFocusRef,
  restoreFocusRef,
  ariaLabelledBy,
  ariaLabel,
}: ModalDialogProps): ReactNode {
  const panelRef = useRef<HTMLDivElement>(null)

  useFocusTrap(panelRef, {
    active: true,
    onEscape: onClose,
    canEscape: canClose,
    initialFocusRef,
    restoreFocusRef,
  })

  return (
    <div
      className={backdropClassName}
      style={backdropStyle}
      {...backdropDataAttr}
      onClick={() => {
        if (canClose) onClose()
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={ariaLabelledBy}
        aria-label={ariaLabel}
        tabIndex={-1}
        className={panelClassName}
        style={panelStyle}
        {...panelDataAttr}
        onClick={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </div>
  )
}
