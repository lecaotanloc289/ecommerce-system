import type { ReactNode } from 'react';
import { Outlet } from 'react-router';
import { CenteredCard } from '@/components/centered-card';
import { MfaEnrolment } from '@/components/mfa/mfa-enrolment';
import { MfaVerify } from '@/components/mfa/mfa-verify';
import { SignOutButton } from '@/components/sign-out-button';
import { useT } from '@/i18n/use-locale';
import { accessTokenMfaState, useApplyVerifiedToken } from './mfa';
import { portalsFor } from './roles';
import { useAuth, useCurrentUser } from './session';

/**
 * Layout route under `RequireAuth` (decision G9): when the session's access token says the second
 * factor is still owed (`mfa` claim `enroll` → enrolment screen, `pending` → code screen), a user
 * with a portal role sees that screen instead of the console. Passing it stores the verified
 * token the API returns, which reopens the console. UX only — the API refuses such sessions on
 * every route reached through a vendor / platform role, `/me/sessions` included (403
 * `auth.error.mfa-required`).
 */
export function RequireMfa({ children }: { children?: ReactNode }) {
  const t = useT();
  const user = useCurrentUser();
  const state = accessTokenMfaState(useAuth((s) => s.accessToken));
  const apply = useApplyVerifiedToken();
  const owed = portalsFor(user.roles).length > 0 && (state === 'enroll' || state === 'pending');

  if (!owed) return children ?? <Outlet />;
  return state === 'pending' ? (
    <CenteredCard title={t('admin.mfa.verifyTitle')} description={t('admin.mfa.verifyDescription')}>
      <MfaVerify onVerified={apply} />
      <SignOutButton variant="link" className="self-center" />
    </CenteredCard>
  ) : (
    <CenteredCard title={t('admin.mfa.enrolTitle')}>
      <MfaEnrolment description={t('admin.mfa.enrolRequired')} onDone={apply} />
      <SignOutButton variant="link" className="self-center" />
    </CenteredCard>
  );
}
