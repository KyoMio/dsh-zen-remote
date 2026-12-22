/**
 * Shared FormField wrapper for the client plugin bundle.
 * Generates stable id, hintId, and errorId values via useId() (with optional
 * explicit id override) and supplies id, aria-invalid, and merged
 * aria-describedby props to its child input or select.
 */

import type { ReactNode } from 'react'
import { useSafeId } from './a11y/useFocusTrap.ts'

export interface FormFieldControlProps {
  id: string
  'aria-invalid': true | undefined
  'aria-describedby': string | undefined
}

export interface FormFieldProps {
  id?: string | undefined
  label: ReactNode
  hint?: ReactNode | undefined
  error?: string | null | undefined
  className?: string | undefined
  labelClassName?: string | undefined
  hintClassName?: string | undefined
  errorClassName?: string | undefined
  describedBy?: string | undefined
  children: (controlProps: FormFieldControlProps) => ReactNode
}

export function FormField({
  id,
  label,
  hint,
  error,
  className,
  labelClassName,
  hintClassName,
  errorClassName,
  describedBy,
  children,
}: FormFieldProps): ReactNode {
  const autoId = useSafeId('zr-field')
  const controlId = id ?? autoId
  const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== ''
  const hasError = error !== undefined && error !== null && error !== ''
  const hintId = hasHint ? `${controlId}-hint` : undefined
  const errorId = hasError ? `${controlId}-error` : undefined
  const mergedDescribedBy = [describedBy, hintId, errorId].filter(Boolean).join(' ') || undefined

  return (
    <div className={className}>
      <label className={labelClassName} htmlFor={controlId}>
        {label}
      </label>
      {children({
        id: controlId,
        'aria-invalid': hasError ? true : undefined,
        'aria-describedby': mergedDescribedBy,
      })}
      {hasHint ? (
        <span id={hintId} className={hintClassName}>
          {hint}
        </span>
      ) : null}
      <div id={errorId} role="alert" aria-atomic="true" className={hasError ? errorClassName : undefined}>
        {hasError ? error : null}
      </div>
    </div>
  )
}
