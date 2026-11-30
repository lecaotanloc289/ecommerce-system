import { useQuery } from '@tanstack/react-query';
import { CouponAdminPageSchema } from '@repo/core';
import { formatDate } from '@repo/i18n';
import { cn, inputVariants } from '@repo/ui';
import { api } from '@/auth/session';
import { useDiscountLabel } from '@/components/coupons/coupon-manager';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { VENDOR_COUPONS_KEY } from '../coupons-page';

/**
 * Picks one of the shop's own vouchers for a CRM automation / campaign (plan 2026-11-30 T11.3),
 * instead of typing its ULID. Lists the ACTIVE coupons among the newest 100; a value that is
 * no longer listed (expired, switched off) stays selectable so an existing draft is not changed
 * silently — the API still checks it (`crm.error.coupon-invalid`).
 */
export function VoucherSelect({
  id,
  value,
  onChange,
  disabled,
}: {
  id: string;
  /** Coupon id or `''` (none). */
  value: string;
  onChange: (couponId: string) => void;
  disabled?: boolean;
}) {
  const { t, locale } = useLocale();
  const discountLabel = useDiscountLabel();
  const coupons = useQuery({
    queryKey: [...VENDOR_COUPONS_KEY, 'picker'],
    queryFn: async () =>
      CouponAdminPageSchema.parse(
        await unwrap(api.GET('/v1/vendor/coupons', { params: { query: { limit: 100 } } })),
      ).items,
  });
  // Only running vouchers: the API accepts a CRM coupon only while `startsAt ≤ now < endsAt`
  // (`assertCrmCoupon`), so a scheduled one would be refused on save.
  const usable = (coupons.data ?? []).filter((c) => c.status === 'ACTIVE');
  const missing = value !== '' && !usable.some((c) => c.id === value);
  return (
    <select
      id={id}
      className={cn(inputVariants({ size: 'md' }))}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">{t('admin.content.voucher.none')}</option>
      {usable.map((c) => (
        <option key={c.id} value={c.id}>
          {t('admin.content.voucher.option', {
            code: c.code,
            discount: discountLabel(c),
            until: formatDate(c.endsAt, locale),
          })}
        </option>
      ))}
      {missing ? (
        <option value={value}>
          {t('admin.content.voucher.unavailable', {
            code: coupons.data?.find((c) => c.id === value)?.code ?? value,
          })}
        </option>
      ) : null}
    </select>
  );
}
