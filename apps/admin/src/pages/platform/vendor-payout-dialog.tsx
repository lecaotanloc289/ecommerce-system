import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PlatformVendorBankAccountResponseSchema,
  type TaxpayerType,
  TaxpayerTypeSchema,
} from '@repo/core';
import { formatDateTime } from '@repo/i18n';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  toast,
} from '@repo/ui';
import { api } from '@/auth/session';
import { ErrorAlert } from '@/components/error-alert';
import { FilterSelect } from '@/components/filter-bar';
import { StatusPill } from '@/components/status-badge';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';

export interface PayoutVendor {
  id: string;
  displayName: string;
  taxpayerType: TaxpayerType | null;
}

/**
 * Platform admin: a shop's payout settings (T11.1) — the full bank account (fetched on open,
 * never cached: `gcTime: 0`) with "Verify" (sends the `updatedAt` shown, so details changed
 * meanwhile are refused) and the taxpayer type (G2).
 */
export function VendorPayoutDialog({
  vendor,
  onClose,
  onChanged,
}: {
  vendor: PayoutVendor | null;
  onClose: () => void;
  onChanged: () => Promise<unknown>;
}) {
  return (
    <Dialog open={vendor !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        {vendor ? <PayoutSettings vendor={vendor} onClose={onClose} onChanged={onChanged} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function PayoutSettings({
  vendor,
  onClose,
  onChanged,
}: {
  vendor: PayoutVendor;
  onClose: () => void;
  onChanged: () => Promise<unknown>;
}) {
  const { t, locale } = useLocale();
  const queryClient = useQueryClient();
  const [taxpayerType, setTaxpayerType] = useState<TaxpayerType | null>(vendor.taxpayerType);
  const bankKey = ['platform', 'vendor-bank-account', vendor.id];
  const bank = useQuery({
    queryKey: bankKey,
    gcTime: 0,
    queryFn: () =>
      unwrap(
        api.GET('/v1/platform/vendors/{id}/bank-account', { params: { path: { id: vendor.id } } }),
      ).then((data) => PlatformVendorBankAccountResponseSchema.parse(data)),
  });

  const verify = useApiMutation(
    (updatedAt: string, headers) =>
      unwrap(
        api.POST('/v1/platform/vendors/{id}/bank-account/verify', {
          params: { path: { id: vendor.id }, header: headers },
          body: { updatedAt },
        }),
      ),
    {
      onSuccess: async (data) => {
        queryClient.setQueryData(bankKey, PlatformVendorBankAccountResponseSchema.parse(data));
        await onChanged();
        toast.success(t('admin.payouts.vendor.verified'));
      },
      // A changed account: show the new details to check again.
      onError: () => void bank.refetch(),
    },
  );
  const saveType = useApiMutation(
    (value: TaxpayerType, headers) =>
      unwrap(
        api.PUT('/v1/platform/vendors/{id}/taxpayer-type', {
          params: { path: { id: vendor.id }, header: headers },
          body: { taxpayerType: value },
        }),
      ),
    {
      onSuccess: async () => {
        await onChanged();
        toast.success(t('admin.payouts.vendor.taxpayerSaved'));
      },
    },
  );

  const account = bank.data?.bankAccount ?? null;
  return (
    <div className="grid gap-5">
      <DialogHeader>
        <DialogTitle>{t('admin.payouts.vendor.title', { shop: vendor.displayName })}</DialogTitle>
        <DialogDescription>{t('admin.payouts.vendor.description')}</DialogDescription>
      </DialogHeader>

      <section className="grid gap-2" aria-label={t('admin.payouts.bank.heading')}>
        <h3 className="text-body-m font-medium">{t('admin.payouts.bank.heading')}</h3>
        {bank.error ? <ErrorAlert error={bank.error} /> : null}
        {bank.data && !account ? (
          <p className="text-body-s text-text-muted">{t('admin.payouts.vendor.noBank')}</p>
        ) : null}
        {account ? (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-body-m">
            <dt className="text-text-muted">{t('admin.payouts.bank.bankName')}</dt>
            <dd>{account.bankName}</dd>
            <dt className="text-text-muted">{t('admin.payouts.bank.accountNumber')}</dt>
            <dd className="font-mono">{account.accountNumber}</dd>
            <dt className="text-text-muted">{t('admin.payouts.bank.accountHolder')}</dt>
            <dd>{account.accountHolder}</dd>
            <dt className="text-text-muted">{t('admin.payouts.common.status')}</dt>
            <dd>
              {account.verifiedAt ? (
                <StatusPill tone="success">
                  {t('admin.payouts.vendor.verifiedAt', {
                    date: formatDateTime(account.verifiedAt, locale),
                  })}
                </StatusPill>
              ) : (
                <StatusPill tone="warning">{t('admin.payouts.bankStatus.UNVERIFIED')}</StatusPill>
              )}
            </dd>
          </dl>
        ) : null}
        {account && !account.verifiedAt ? (
          <div className="flex flex-col gap-2">
            <p className="text-body-s text-text-muted">{t('admin.payouts.vendor.verifyHint')}</p>
            <div>
              <Button loading={verify.isPending} onClick={() => verify.mutate(account.updatedAt)}>
                {t('admin.payouts.vendor.verify')}
              </Button>
            </div>
          </div>
        ) : null}
        {verify.isError ? <ErrorAlert error={verify.error} /> : null}
      </section>

      <section className="grid gap-2">
        <FilterSelect
          label={t('admin.payouts.vendor.taxpayerLabel')}
          value={taxpayerType ?? ''}
          onChange={(e) => {
            const parsed = TaxpayerTypeSchema.safeParse(e.target.value);
            if (parsed.success) setTaxpayerType(parsed.data);
          }}
        >
          {taxpayerType === null ? (
            <option value="" disabled>
              {t('admin.payouts.vendor.taxpayerChoose')}
            </option>
          ) : null}
          {TaxpayerTypeSchema.options.map((value) => (
            <option key={value} value={value}>
              {t(`admin.payouts.taxpayer.${value}`)}
            </option>
          ))}
        </FilterSelect>
        {vendor.taxpayerType === null ? (
          <p className="text-body-s text-warning-fg">
            {t('admin.payouts.vendor.taxpayerUnsetHint')}
          </p>
        ) : null}
        <p className="text-body-s text-text-muted">{t('admin.payouts.vendor.taxpayerHint')}</p>
        {saveType.isError ? <ErrorAlert error={saveType.error} /> : null}
      </section>

      <DialogFooter>
        <Button type="button" variant="secondary" onClick={onClose}>
          {t('admin.platform.common.close')}
        </Button>
        <Button
          disabled={taxpayerType === null || taxpayerType === vendor.taxpayerType}
          loading={saveType.isPending}
          onClick={() => taxpayerType && saveType.mutate(taxpayerType)}
        >
          {t('admin.payouts.vendor.saveTaxpayer')}
        </Button>
      </DialogFooter>
    </div>
  );
}
