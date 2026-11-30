import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CouponAdminPageSchema, CouponAdminSchema, CouponDetailSchema } from '@repo/core';
import { api, useCurrentUser } from '@/auth/session';
import { hasAnyRole, PLATFORM_ADMIN_ROLES } from '@/auth/roles';
import { CouponManager, type CouponApi } from '@/components/coupons/coupon-manager';
import { ErrorAlert } from '@/components/error-alert';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { compact } from '@/lib/compact';

const COUPONS_KEY = ['platform', 'coupons'] as const;

/** Platform-funded vouchers (`/v1/platform/coupons`): staff read, admins write (T11.3). */
export function PlatformCouponsPage() {
  const { t } = useLocale();
  const canEdit = hasAnyRole(useCurrentUser().roles, PLATFORM_ADMIN_ROLES);
  const settings = useQuery({
    queryKey: ['platform-settings', 'public'],
    queryFn: () => unwrap(api.GET('/v1/platform-settings/public')),
  });
  const couponApi = useMemo<CouponApi>(
    () => ({
      list: async (query) =>
        CouponAdminPageSchema.parse(
          await unwrap(
            api.GET('/v1/platform/coupons', {
              params: { query: compact({ ...query, limit: 20 }) },
            }),
          ),
        ),
      detail: async (id) =>
        CouponDetailSchema.parse(
          await unwrap(api.GET('/v1/platform/coupons/{id}', { params: { path: { id } } })),
        ),
      create: async (body, headers) =>
        CouponAdminSchema.parse(
          await unwrap(api.POST('/v1/platform/coupons', { params: { header: headers }, body })),
        ),
      update: async (id, body, headers) =>
        CouponAdminSchema.parse(
          await unwrap(
            api.PUT('/v1/platform/coupons/{id}', {
              params: { path: { id }, header: headers },
              body,
            }),
          ),
        ),
      setActive: async (id, isActive, headers) =>
        CouponAdminSchema.parse(
          await unwrap(
            isActive
              ? api.POST('/v1/platform/coupons/{id}/activate', {
                  params: { path: { id }, header: headers },
                })
              : api.POST('/v1/platform/coupons/{id}/deactivate', {
                  params: { path: { id }, header: headers },
                }),
          ),
        ),
    }),
    [],
  );
  return (
    <>
      <PageHeader
        title={t('admin.content.nav.coupons')}
        description={t('admin.content.coupons.platformDescription')}
      />
      {settings.error ? <ErrorAlert error={settings.error} /> : null}
      {settings.data ? (
        <CouponManager
          api={couponApi}
          queryKey={COUPONS_KEY}
          canEdit={canEdit}
          currencies={settings.data.supportedCurrencies}
          defaultCurrency={settings.data.defaultCurrency}
          readOnlyNote={t('admin.content.coupons.platformReadOnly')}
        />
      ) : null}
    </>
  );
}
