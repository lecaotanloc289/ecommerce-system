import { useId, useState } from 'react';
import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import type { Money } from '@repo/core';
import { formatDateTime, formatMoney } from '@repo/i18n';
import { Button, toast } from '@repo/ui';
import { api, useCurrentUser } from '@/auth/session';
import { ConfirmReasonDialog } from '@/components/confirm-reason-dialog';
import { CursorTable, type Column } from '@/components/cursor-table';
import { MoneyText } from '@/components/money-text';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { compact } from '@/lib/compact';
import { useApiMutation } from '@/lib/use-api-mutation';
import { useCursorList } from '@/lib/use-cursor-list';

type DuplicateRow = {
  id: string;
  orderId: string;
  attemptNo: number;
  provider: string;
  amount: Money;
  providerTxnId: string | null;
  confirmedAt: string;
};

/**
 * "Duplicate payments" block of `/platform/refunds`: CONFIRMED payments for an order that was
 * already paid, whose money the platform holds until it is given back
 * (`GET /v1/platform/payments/duplicates`). **PLATFORM_ADMIN only:** "Refund payment" asks for a
 * reason and calls `POST /v1/platform/payments/:id/refund-duplicate` — an order-level refund of
 * the whole payment; the row then moves to the refunds list below.
 */
export function DuplicatePaymentsSection() {
  const { t, locale } = useLocale();
  const user = useCurrentUser();
  const isAdmin = user.roles.includes('PLATFORM_ADMIN');
  const queryClient = useQueryClient();
  const headingId = useId();
  const [target, setTarget] = useState<DuplicateRow | null>(null);

  const list = useCursorList<DuplicateRow>(['platform', 'refunds', 'duplicates'], (cursor) =>
    unwrap(
      api.GET('/v1/platform/payments/duplicates', {
        params: { query: compact({ cursor, limit: 20 }) },
      }),
    ),
  );

  const refund = useApiMutation(
    (v: { paymentId: string; reason: string }, headers) =>
      unwrap(
        api.POST('/v1/platform/payments/{id}/refund-duplicate', {
          params: { path: { id: v.paymentId }, header: headers },
          body: { reason: v.reason },
        }),
      ),
    {
      onSuccess: async () => {
        toast.success(t('admin.platform.refunds.duplicateRefunded'));
        setTarget(null);
        await queryClient.invalidateQueries({ queryKey: ['platform', 'refunds'] });
        await queryClient.invalidateQueries({ queryKey: ['platform', 'orders'] });
      },
    },
  );

  const columns: Column<DuplicateRow>[] = [
    {
      header: t('admin.platform.common.order'),
      cell: (p) => (
        <Link
          className="font-mono text-body-s text-brand-text underline"
          to={`/platform/orders?id=${encodeURIComponent(p.orderId)}`}
        >
          {p.orderId}
        </Link>
      ),
    },
    {
      header: t('admin.platform.orders.provider'),
      cell: (p) => `${p.provider} · ${t('admin.platform.orders.attempt', { no: p.attemptNo })}`,
    },
    { header: t('admin.platform.refunds.amount'), cell: (p) => <MoneyText money={p.amount} /> },
    {
      header: t('admin.platform.orders.providerTxn'),
      cell: (p) => p.providerTxnId ?? t('admin.platform.common.none'),
    },
    {
      header: t('admin.platform.refunds.confirmedAt'),
      cell: (p) => formatDateTime(p.confirmedAt, locale),
    },
    ...(isAdmin
      ? [
          {
            header: t('admin.platform.refunds.actions'),
            cell: (p: DuplicateRow) => (
              <Button size="sm" variant="secondary" onClick={() => setTarget(p)}>
                {t('admin.platform.refunds.refundDuplicate')}
              </Button>
            ),
          },
        ]
      : []),
  ];

  const isEmpty = list.isSuccess && list.items.length === 0;

  return (
    <section aria-labelledby={headingId} className="mb-8 flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 id={headingId} className="font-heading text-body-l font-semibold text-text-primary">
          {t('admin.platform.refunds.duplicatesTitle')}
        </h2>
        <p className="text-body-s text-text-muted">
          {t('admin.platform.refunds.duplicatesDescription')}
        </p>
      </div>
      {isEmpty ? (
        <p className="text-body-s text-text-muted">{t('admin.platform.refunds.noDuplicates')}</p>
      ) : (
        <CursorTable
          list={list}
          columns={columns}
          rowKey={(p) => p.id}
          caption={t('admin.platform.refunds.duplicatesTitle')}
        />
      )}
      <ConfirmReasonDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) {
            setTarget(null);
            refund.reset();
            refund.resetAction();
          }
        }}
        title={t('admin.platform.refunds.refundDuplicateTitle')}
        description={
          target
            ? t('admin.platform.refunds.refundDuplicateDescription', {
                amount: formatMoney(target.amount, locale),
              })
            : undefined
        }
        confirmLabel={t('admin.platform.refunds.refundDuplicate')}
        destructive
        pending={refund.isPending}
        error={refund.error}
        onConfirm={(reason) => target && refund.mutate({ paymentId: target.id, reason })}
      />
    </section>
  );
}
