import type { ReactNode } from 'react';
import { Label } from '@repo/ui';

/**
 * Label + control + optional hint / error line. `htmlFor` must match the control's id. The hint and
 * the error carry `fieldHintId(id)` / `fieldErrorId(id)`: point the control's `aria-describedby` at
 * them (`fieldDescribedBy`) so screen readers announce them with the field.
 */
export function FormField({
  id,
  label,
  error,
  hint,
  children,
}: {
  id: string;
  label: string;
  error?: string | undefined;
  hint?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && !error ? (
        <p id={fieldHintId(id)} className="text-caption text-text-muted">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={fieldErrorId(id)} role="alert" className="text-caption text-danger-fg">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export const fieldHintId = (id: string) => `${id}-hint`;
export const fieldErrorId = (id: string) => `${id}-error`;

/** `aria-describedby` for a control in a `FormField`: its error when shown, else its hint. */
export function fieldDescribedBy(id: string, shown: { error?: unknown; hint?: unknown }) {
  if (shown.error) return fieldErrorId(id);
  return shown.hint ? fieldHintId(id) : undefined;
}
