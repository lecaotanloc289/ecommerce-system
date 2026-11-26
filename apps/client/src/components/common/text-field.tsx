'use client';

import * as React from 'react';
import { Input, Label } from '@repo/ui';
import type { FieldErrorKey } from '@/lib/form-errors';
import { useT } from '@/i18n/use-locale';
import { cn } from '@/lib/utils';

/**
 * Label + input + translated error, wired with `aria-invalid` / `aria-describedby`. `hint` is
 * already-translated help text shown under the input while there is no error.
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
  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        name={name}
        invalid={error !== undefined}
        aria-describedby={error ? errorId : hint ? hintId : undefined}
        {...inputProps}
      />
      {error ? (
        <p id={errorId} className="text-body-s text-danger-fg">
          {t(error)}
        </p>
      ) : hint ? (
        <p id={hintId} className="text-body-s text-text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
