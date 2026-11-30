import { useMemo } from 'react';
import { CouponAdminPageSchema, CouponAdminSchema, CouponDetailSchema } from '@repo/core';
import { api } from '@/auth/session';
import { CouponManager, type CouponApi } from '@/components/coupons/coupon-manager';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { compact } from '@/lib/compact';
import { useIsVendorOwner } from './crm/crm-common';
import { currencyOptions, useVendorCurrency } from './vendor-currency';

export const VENDOR_COUPONS_KEY = ['vendor', 'coupons'] as const;

/**
 * The shop's own vouchers (`/v1/vendor/coupons`, T11.3): owner creates / edits / switches them
 * (discount comes out of the shop revenue), staff read. Currency = the shop wallet currency.
 */
export function VendorCouponsPage() {
  const { t } = useLocale();
  const isOwner = useIsVendorOwner();
  const { currency, isPending } = useVendorCurrency();
  const couponApi = useMemo<CouponApi>(
    () => ({
      list: async (query) =>
        CouponAdminPageSchema.parse(
          await unwrap(
            api.GET('/v1/vendor/coupons', { params: { query: compact({ ...query, limit: 20 }) } }),
          ),
        ),
      detail: async (id) =>
        CouponDetailSchema.parse(
          await unwrap(api.GET('/v1/vendor/coupons/{id}', { params: { path: { id } } })),
        ),
      create: async (body, headers) =>
        CouponAdminSchema.parse(
          await unwrap(api.POST('/v1/vendor/coupons', { params: { header: headers }, body })),
        ),
      update: async (id, body, headers) =>
        CouponAdminSchema.parse(
          await unwrap(
            api.PUT('/v1/vendor/coupons/{id}', { params: { path: { id }, header: headers }, body }),
          ),
        ),
      setActive: async (id, isActive, headers) =>
        CouponAdminSchema.parse(
          await unwrap(
            isActive
              ? api.POST('/v1/vendor/coupons/{id}/activate', {
                  params: { path: { id }, header: headers },
                })
              : api.POST('/v1/vendor/coupons/{id}/deactivate', {
                  params: { path: { id }, header: headers },
                }),
          ),
        ),
    }),
    [],
  );
  const currencies = currencyOptions(currency);
  const [first] = currencies;
  return (
    <>
      <PageHeader
        title={t('admin.content.nav.coupons')}
        description={t('admin.content.coupons.vendorDescription')}
      />
      {/* Owners wait for the wallet: the form must start in the shop currency. */}
      {first && !isPending ? (
        <CouponManager
          api={couponApi}
          queryKey={VENDOR_COUPONS_KEY}
          canEdit={isOwner}
          currencies={currencies}
          defaultCurrency={currency ?? first}
          readOnlyNote={t('admin.content.coupons.vendorReadOnly')}
        />
      ) : null}
    </>
  );
}
