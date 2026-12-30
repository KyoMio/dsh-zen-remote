import { useRef } from 'react'
import type { CSSProperties, HTMLAttributes, MouseEvent, ReactNode, Ref, RefObject } from 'react'
import { useFocusTrap } from './useFocusTrap.ts'

export type DataAttributes = {
  [key: `data-${string}`]: string | boolean | undefined
}

type AccessibleNameProps =
  | { 'aria-label': string; 'aria-labelledby'?: string | undefined }
  | { 'aria-labelledby': string; 'aria-label'?: string | undefined }

export type ModalDialogProps = AccessibleNameProps & {
  children: ReactNode
  /** Called on Escape or backdrop click unless `closeDisabled` is true. */
  onClose?: (() => void) | undefined
  /** Disables Escape and backdrop-click dismissal (e.g. during busy/saving locks). */
  closeDisabled?: boolean | undefined
  /** Whether clicking the backdrop invokes `onClose`. Defaults to true. */
  backdropClose?: boolean | undefined
  /** Optional Escape handler override (defaults to `onClose`). */
  onEscape?: (() => void) | undefined
  /** Whether focus trapping is active. Defaults to true. */
  active?: boolean | undefined
  /** Whether to restore focus to the invoking control on unmount. Defaults to true. */
  restoreFocus?: boolean | undefined
  /** Optional initial focus target inside the dialog. */
  initialFocusRef?: RefObject<HTMLElement | null> | undefined
  backdropClassName?: string | undefined
  backdropStyle?: CSSProperties | undefined
  backdropRef?: Ref<HTMLDivElement> | undefined
  backdropProps?: (HTMLAttributes<HTMLDivElement> & DataAttributes) | undefined
  dialogClassName?: string | undefined
  dialogStyle?: CSSProperties | undefined
  dialogProps?: (HTMLAttributes<HTMLDivElement> & DataAttributes) | undefined
}

/**
 * Shared in-place modal dialog wrapper (no react-dom portal).
 * Renders a backdrop and a `role="dialog" aria-modal="true"` container with
 * stack-aware focus trapping, Escape dismissal, and focus restoration.
 */
export function ModalDialog({
  children,
  onClose,
  closeDisabled = false,
  backdropClose = true,
  onEscape,
  active = true,
  restoreFocus = true,
  initialFocusRef,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  backdropClassName,
  backdropStyle,
  backdropRef,
  backdropProps,
  dialogClassName,
  dialogStyle,
  dialogProps,
}: ModalDialogProps): ReactNode {
  const dialogRef = useRef<HTMLDivElement>(null)

  useFocusTrap(dialogRef, {
    active,
    onEscape: onEscape ?? onClose,
    escapeDisabled: closeDisabled,
    restoreFocus,
    initialFocusRef,
  })

  const handleBackdropClick = (event: MouseEvent<HTMLDivElement>): void => {
    backdropProps?.onClick?.(event)
    if (event.defaultPrevented) return
    if (backdropClose && !closeDisabled && event.target === event.currentTarget) {
      onClose?.()
    }
  }

  const handleDialogClick = (event: MouseEvent<HTMLDivElement>): void => {
    event.stopPropagation()
    dialogProps?.onClick?.(event)
  }

  const mergedBackdropClass = [backdropClassName, backdropProps?.className].filter(Boolean).join(' ') || undefined
  const mergedDialogClass = [dialogClassName, dialogProps?.className].filter(Boolean).join(' ') || undefined
  const ariaBusy = closeDisabled ? 'true' : dialogProps?.['aria-busy']

  return (
    <div
      {...backdropProps}
      ref={backdropRef}
      className={mergedBackdropClass}
      style={backdropStyle ?? backdropProps?.style}
      onClick={handleBackdropClick}
    >
      <div
        {...dialogProps}
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-busy={ariaBusy}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        tabIndex={dialogProps?.tabIndex ?? -1}
        className={mergedDialogClass}
        style={dialogStyle ?? dialogProps?.style}
        onClick={handleDialogClick}
      >
        {children}
      </div>
    </div>
  )
}
