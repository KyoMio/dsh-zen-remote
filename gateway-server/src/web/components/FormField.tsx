/**
 * Shared FormField wrapper for the gateway web console.
 * Generates stable id, hintId, and errorId values via useId() (with optional
 * explicit id override) and supplies id, aria-invalid, and merged
 * aria-describedby props to its child input or select.
 */

import { useId } from 'react';
import type { CSSProperties, ReactNode } from 'react';

export interface FormFieldControlProps {
  id: string;
  'aria-invalid': true | undefined;
  'aria-describedby': string | undefined;
}

export interface FormFieldProps {
  id?: string;
  label: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  className?: string;
  style?: CSSProperties;
  labelClassName?: string;
  hintClassName?: string;
  errorClassName?: string;
  describedBy?: string;
  children: (controlProps: FormFieldControlProps) => ReactNode;
}

export function FormField({
  id,
  label,
  hint,
  error,
  className = 'field',
  style,
  labelClassName = 'field-label',
  hintClassName = 'field-hint',
  errorClassName = 'form-error',
  describedBy,
  children,
}: FormFieldProps): ReactNode {
  const autoId = useId();
  const controlId = id ?? autoId;
  const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== '';
  const hasError = error !== undefined && error !== null && error !== '';
  const hintId = hasHint ? `${controlId}-hint` : undefined;
  const errorId = hasError ? `${controlId}-error` : undefined;
  const mergedDescribedBy = [describedBy, hintId, errorId].filter(Boolean).join(' ') || undefined;

  return (
    <div className={className} style={style}>
      <label className={labelClassName} htmlFor={controlId}>
        {label}
      </label>
      {children({
        id: controlId,
        'aria-invalid': hasError ? true : undefined,
        'aria-describedby': mergedDescribedBy,
      })}
      {hasHint && (
        <p id={hintId} className={hintClassName}>
          {hint}
        </p>
      )}
      <div id={errorId} role="alert" aria-atomic="true" className={hasError ? errorClassName : undefined}>
        {hasError ? error : null}
      </div>
    </div>
  );
}
