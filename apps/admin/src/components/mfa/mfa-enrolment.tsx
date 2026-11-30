import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import {
  MfaEnrollmentResultSchema,
  MfaEnrollmentSchema,
  type MfaEnrollment,
  type MfaEnrollmentResult,
  type TokenResponse,
} from '@repo/core';
import { Button } from '@repo/ui';
import { api } from '@/auth/session';
import { ErrorAlert } from '@/components/error-alert';
import { QrCode } from '@/components/qr-code';
import { useT } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { MfaCodeForm } from './mfa-code-form';
import { RecoveryCodes } from './recovery-codes';

/**
 * TOTP enrolment: start (new pending secret) → QR + manual key → confirm with a code → recovery
 * codes → `onDone(token)` with the session's verified access token. No automatic retries: the
 * endpoints are not idempotent by design (they return secrets) and a 429 lock is definite.
 */
export function MfaEnrolment({
  description,
  onDone,
}: {
  description: string;
  onDone: (token: TokenResponse) => void | Promise<void>;
}) {
  const t = useT();
  const [enrollment, setEnrollment] = useState<MfaEnrollment | null>(null);
  const [result, setResult] = useState<MfaEnrollmentResult | null>(null);

  const start = useMutation({
    retry: false,
    mutationFn: async () =>
      MfaEnrollmentSchema.parse(await unwrap(api.POST('/v1/auth/mfa/enrollment'))),
    onSuccess: setEnrollment,
  });
  const confirm = useMutation({
    retry: false,
    mutationFn: async (code: string) =>
      MfaEnrollmentResultSchema.parse(
        await unwrap(api.POST('/v1/auth/mfa/enrollment/confirm', { body: { code } })),
      ),
    onSuccess: setResult,
  });

  if (result) {
    return <RecoveryCodes codes={result.recoveryCodes} onDone={() => void onDone(result.token)} />;
  }
  if (!enrollment) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-body-s text-text-muted">{description}</p>
        {start.isError ? <ErrorAlert error={start.error} /> : null}
        <Button fullWidth loading={start.isPending} onClick={() => start.mutate()}>
          {t('admin.mfa.start')}
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-body-s text-text-muted">{description}</p>
      <QrCode value={enrollment.otpauthUri} label={t('admin.mfa.qrAlt')} />
      <p className="text-body-s text-text-muted">{t('admin.mfa.manualKey')}</p>
      <code className="break-all rounded-md bg-bg-muted px-3 py-2 text-center font-mono text-body-s">
        {enrollment.secret}
      </code>
      <MfaCodeForm
        totpOnly
        submitLabel={t('admin.mfa.confirm')}
        pending={confirm.isPending}
        error={confirm.error}
        onSubmit={(code) => confirm.mutate(code)}
      />
    </div>
  );
}
