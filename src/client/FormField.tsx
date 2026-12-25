import { useId } from 'react'
import type { CSSProperties, ReactNode } from 'react'

export interface FormFieldControlProps {
  id: string
  'aria-invalid'?: true
  'aria-describedby'?: string
}

export interface FormFieldProps {
  id?: string | undefined
  label: ReactNode
  labelClassName?: string | undefined
  headClassName?: string | undefined
  headExtra?: ReactNode
  className?: string | undefined
  style?: CSSProperties | undefined
  hint?: ReactNode
  hintClassName?: string | undefined
  hintAs?: 'p' | 'span' | undefined
  error?: ReactNode
  errorClassName?: string | undefined
  invalid?: boolean | undefined
  describedBy?: string | undefined
  children: (controlProps: FormFieldControlProps) => ReactNode
}

export function FormField({
  id,
  label,
  labelClassName,
  headClassName,
  headExtra,
  className,
  style,
  hint,
  hintClassName = 'zr-settings-hint',
  hintAs = 'p',
  error,
  errorClassName = 'zr-wizard-advError',
  invalid,
  describedBy,
  children,
}: FormFieldProps) {
  const generatedId = useId()
  const fieldId = id ?? generatedId
  const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== ''
  const hasError = error !== undefined && error !== null && error !== false && error !== ''
  const isInvalid = Boolean(invalid) || hasError
  const hintId = hasHint ? `${fieldId}-hint` : undefined
  const errorId = hasError ? `${fieldId}-error` : undefined
  const mergedDescribedBy = [
    errorId,
    hintId,
    ...(describedBy ? describedBy.trim().split(/\s+/) : []),
  ]
    .filter((token): token is string => Boolean(token))
    .join(' ')

  const controlProps: FormFieldControlProps = {
    id: fieldId,
    ...(isInvalid ? { 'aria-invalid': true as const } : {}),
    ...(mergedDescribedBy !== '' ? { 'aria-describedby': mergedDescribedBy } : {}),
  }

  const labelNode = (
    <label htmlFor={fieldId} className={labelClassName}>
      {label}
    </label>
  )

  return (
    <div className={className} style={style}>
      {headClassName !== undefined ? (
        <div className={headClassName}>
          {labelNode}
          {headExtra}
        </div>
      ) : (
        labelNode
      )}
      {children(controlProps)}
      {hasError ? (
        <p id={errorId} className={errorClassName} data-invalid="true" role="alert">
          {error}
        </p>
      ) : null}
      {hasHint ? (
        hintAs === 'span' ? (
          <span id={hintId} className={hintClassName}>
            {hint}
          </span>
        ) : (
          <p id={hintId} className={hintClassName}>
            {hint}
          </p>
        )
      ) : null}
    </div>
  )
}
