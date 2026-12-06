import { useMutation } from '@tanstack/react-query';
import { TokenResponseSchema, type TokenResponse } from '@repo/core';
import { api } from '@/auth/session';
import { useT } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { MfaCodeForm } from './mfa-code-form';

/** Second-factor challenge for this session: TOTP or recovery code → verified access token. */
export function MfaVerify({
  onVerified,
}: {
  onVerified: (token: TokenResponse) => void | Promise<void>;
}) {
  const t = useT();
  const verify = useMutation({
    retry: false,
    mutationFn: async (code: string) =>
      TokenResponseSchema.parse(await unwrap(api.POST('/v1/auth/mfa/verify', { body: { code } }))),
    onSuccess: (token) => onVerified(token),
  });
  return (
    <MfaCodeForm
      submitLabel={t('admin.mfa.verify')}
      pending={verify.isPending}
      error={verify.error}
      onSubmit={(code) => verify.mutate(code)}
    />
  );
}
