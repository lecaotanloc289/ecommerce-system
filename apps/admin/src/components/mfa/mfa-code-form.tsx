import { useId, useState, type FormEvent } from 'react';
import { Button, Input } from '@repo/ui';
import { isTotpCode } from '@repo/core';
import { isChallengeCode } from '@/auth/mfa';
import { ErrorAlert } from '@/components/error-alert';
import { FormField } from '@/components/form-field';
import { useT } from '@/i18n/use-locale';

/**
 * One-field form for a second-factor code. `totpOnly` (enrolment confirmation) accepts 6 digits;
 * otherwise a recovery code (`ABCDE-FGHJK`) is accepted too. The format is checked before sending.
 */
export function MfaCodeForm({
  submitLabel,
  totpOnly = false,
  pending,
  error,
  onSubmit,
}: {
  submitLabel: string;
  totpOnly?: boolean;
  pending: boolean;
  error: unknown;
  onSubmit: (code: string) => void;
}) {
  const t = useT();
  const id = useId();
  const [code, setCode] = useState('');
  const [touched, setTouched] = useState(false);
  const valid = totpOnly ? isTotpCode(code) : isChallengeCode(code);

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (valid) onSubmit(code.trim());
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3" noValidate>
      <FormField
        id={id}
        label={totpOnly ? t('admin.mfa.codeLabel') : t('admin.mfa.challengeLabel')}
        error={touched && !valid ? t('admin.mfa.codeInvalidFormat') : undefined}
      >
        <Input
          id={id}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          autoComplete="one-time-code"
          inputMode={totpOnly ? 'numeric' : 'text'}
          maxLength={32}
          autoFocus
        />
      </FormField>
      {error ? <ErrorAlert error={error} /> : null}
      <Button type="submit" fullWidth loading={pending}>
        {submitLabel}
      </Button>
    </form>
  );
}
