import type { UserStatus } from '@repo/core';
import { StatusPill, type StatusTone } from '@/components/status-badge';
import { useT } from '@/i18n/use-locale';

const TONES: Readonly<Record<UserStatus, StatusTone>> = {
  ACTIVE: 'success',
  BANNED: 'danger',
  DELETED: 'neutral',
};

/** Account status (decision G7) as a coloured, translated pill. */
export function UserStatusPill({ status }: { status: UserStatus }) {
  const t = useT();
  return (
    <StatusPill tone={TONES[status]}>{t(`admin.platform.users.statusLabel.${status}`)}</StatusPill>
  );
}
