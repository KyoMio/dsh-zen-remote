import { useId } from 'react';
import type { CSSProperties, ReactNode } from 'react';

export interface FormFieldControlProps {
  id: string;
  'aria-invalid'?: true;
  'aria-describedby'?: string;
}

export interface FormFieldProps {
  id?: string;
  label: ReactNode;
  labelStyle?: CSSProperties;
  hint?: ReactNode;
  hints?: readonly ReactNode[];
  error?: ReactNode;
  invalid?: boolean;
  describedBy?: string;
  className?: string;
  style?: CSSProperties;
  children: (controlProps: FormFieldControlProps) => ReactNode;
}

export function FormField(props: FormFieldProps) {
  const {
    id,
    label,
    labelStyle,
    hint,
    hints,
    error,
    invalid,
    describedBy,
    className = 'field',
    style,
    children,
  } = props;
  const generatedId = useId();
  const fieldId = id ?? generatedId;

  const activeHints: ReactNode[] = [];
  if (hint !== undefined && hint !== null && hint !== false && hint !== '') {
    activeHints.push(hint);
  }
  if (hints !== undefined) {
    for (const item of hints) {
      if (item !== undefined && item !== null && item !== false && item !== '') {
        activeHints.push(item);
      }
    }
  }

  const hasError = error !== undefined && error !== null && error !== false && error !== '';
  const isInvalid = Boolean(invalid) || hasError;
  const hintIds = activeHints.map((_, idx) => (idx === 0 ? `${fieldId}-hint` : `${fieldId}-hint-${idx}`));
  const errorId = hasError ? `${fieldId}-error` : undefined;

  const mergedDescribedBy = [
    ...hintIds,
    errorId,
    ...(describedBy ? describedBy.trim().split(/\s+/) : []),
  ]
    .filter((token): token is string => Boolean(token))
    .join(' ');

  const controlProps: FormFieldControlProps = {
    id: fieldId,
    ...(isInvalid ? { 'aria-invalid': true as const } : {}),
    ...(mergedDescribedBy !== '' ? { 'aria-describedby': mergedDescribedBy } : {}),
  };

  return (
    <div className={className} style={style}>
      <label className="field-label" htmlFor={fieldId} style={labelStyle}>
        {label}
      </label>
      {children(controlProps)}
      {activeHints.map((item, idx) => (
        <p key={hintIds[idx]} id={hintIds[idx]} className="field-hint">
          {item}
        </p>
      ))}
      {hasError && (
        <p id={errorId} className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
