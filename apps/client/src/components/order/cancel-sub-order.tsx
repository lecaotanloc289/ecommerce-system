'use client';

import * as React from 'react';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  RadioGroup,
  RadioGroupItem,
  Textarea,
  toast,
} from '@repo/ui';
import {
  CustomerCancelReasonSchema,
  SubOrderCancelSchema,
  type CustomerCancelReason,
  type Order,
  type SubOrder,
} from '@repo/core';
import { formatMoney, REFUND_REASON_KEYS } from '@repo/i18n';
import { useLocale } from '@/i18n/use-locale';
import { cancelSubOrder } from '@/lib/api/commerce';
import { describeError } from '@/lib/api/error-message';
import { newIdempotencyKey } from '@/lib/idempotency';
import { refundSource } from '@/lib/order-status';

/**
 * "Cancel these items" for a PAID sub-order the shop has not accepted yet (G5): reason (fixed
 * code; a note is required for "Other") → `POST …/sub-orders/:id/cancel`, full refund. One
 * Idempotency-Key per opened dialog, so a retry of the same submit replays.
 */
export function CancelSubOrder({
  order,
  subOrder,
  onUpdated,
}: {
  order: Order;
  subOrder: SubOrder;
  onUpdated: (order: Order) => void;
}) {
  const { locale, t } = useLocale();
  const [open, setOpen] = React.useState(false);
  const [reason, setReason] = React.useState<CustomerCancelReason>('CUSTOMER_CHANGED_MIND');
  const [note, setNote] = React.useState('');
  const [invalid, setInvalid] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [key, setKey] = React.useState(newIdempotencyKey);

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      setKey(newIdempotencyKey());
      setInvalid(false);
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = SubOrderCancelSchema.safeParse({ reason, note });
    setInvalid(!parsed.success);
    if (!parsed.success) return;
    setBusy(true);
    try {
      onUpdated(await cancelSubOrder(order.id, subOrder.id, parsed.data, key));
      setOpen(false);
      toast.success(t('orderLifecycle.storefront.cancelled'));
    } catch (e) {
      toast.error(t('orders.actionFailed'), { description: describeError(locale, e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button variant="secondary" onClick={() => onOpenChange(true)}>
        {t('orderLifecycle.storefront.cancel')}
      </Button>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent>
          <form onSubmit={(e) => void submit(e)} noValidate className="grid gap-4">
            <DialogHeader>
              <DialogTitle>{t('orderLifecycle.storefront.cancelTitle')}</DialogTitle>
              <DialogDescription>
                {t('orderLifecycle.storefront.cancelBody', {
                  amount: formatMoney(subOrder.total, locale),
                })}
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-2">
              <span id={`cancel-reason-${subOrder.id}`} className="text-body-m font-medium">
                {t('orderLifecycle.storefront.reasonLabel')}
              </span>
              <RadioGroup
                aria-labelledby={`cancel-reason-${subOrder.id}`}
                value={reason}
                disabled={busy}
                onValueChange={(value) => {
                  const parsed = CustomerCancelReasonSchema.safeParse(value);
                  if (parsed.success) setReason(parsed.data);
                }}
              >
                {CustomerCancelReasonSchema.options.map((option) => (
                  <div key={option} className="flex items-center gap-2">
                    <RadioGroupItem value={option} id={`cancel-${subOrder.id}-${option}`} />
                    <label
                      htmlFor={`cancel-${subOrder.id}-${option}`}
                      className="text-body-m text-text-body"
                    >
                      {t(REFUND_REASON_KEYS[option])}
                    </label>
                  </div>
                ))}
              </RadioGroup>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`cancel-note-${subOrder.id}`}>
                {t('orderLifecycle.storefront.noteLabel')}
              </Label>
              <Textarea
                id={`cancel-note-${subOrder.id}`}
                rows={3}
                maxLength={500}
                value={note}
                disabled={busy}
                onChange={(e) => setNote(e.target.value)}
              />
              {invalid ? (
                <p role="alert" className="text-body-s text-danger-fg">
                  {t('orderLifecycle.storefront.noteRequired')}
                </p>
              ) : null}
            </div>
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
                {t('orderLifecycle.storefront.cancelKeep')}
              </Button>
              <Button type="submit" variant="destructive" loading={busy}>
                {t('orderLifecycle.storefront.cancelConfirm')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Why a refunded sub-order ended (shop rejected / you cancelled / automatic), with the reason. */
export function RefundReasonNote({ subOrder }: { subOrder: SubOrder }) {
  const { t } = useLocale();
  const source = refundSource(subOrder.refundReason);
  if (subOrder.status !== 'REFUNDED' || source === null || subOrder.refundReason === null) {
    return null;
  }
  const who =
    source === 'shop'
      ? t('orderLifecycle.storefront.rejectedByShop')
      : source === 'you'
        ? t('orderLifecycle.storefront.cancelledByYou')
        : t('orderLifecycle.storefront.cancelledBySystem');
  const reason = t(REFUND_REASON_KEYS[subOrder.refundReason]);
  return (
    <p className="text-body-s text-text-muted">
      {who}{' '}
      {t('orderLifecycle.storefront.reason', {
        reason: subOrder.refundNote ? `${reason} — ${subOrder.refundNote}` : reason,
      })}
    </p>
  );
}
