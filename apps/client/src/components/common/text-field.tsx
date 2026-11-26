'use client';

import * as React from 'react';
import { Input, Label } from '@repo/ui';
import type { FieldErrorKey } from '@/lib/form-errors';
import { useT } from '@/i18n/use-locale';
import { cn } from '@/lib/utils';

/**
 * Label + input + translated error, wired with `aria-invalid` / `aria-describedby`. `hint` is
 * already-translated help text under the input; it stays visible next to an error, since it is
 * what explains the expected format.
 */
export function TextField({
  name,
  label,
  error,
  hint,
  className,
  ...inputProps
}: Omit<React.ComponentProps<typeof Input>, 'name' | 'invalid'> & {
  name: string;
  label: string;
  error?: FieldErrorKey | undefined;
  hint?: string;
}) {
  const t = useT();
  const id = React.useId();
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const describedBy = [error ? errorId : null, hint ? hintId : null].filter(Boolean).join(' ');
  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        name={name}
        invalid={error !== undefined}
        aria-describedby={describedBy || undefined}
        {...inputProps}
      />
      {error ? (
        <p id={errorId} className="text-body-s text-danger-fg">
          {t(error)}
        </p>
      ) : null}
      {hint ? (
        <p id={hintId} className="text-body-s text-text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
