import { OUTBOX_EVENT_SCHEMAS } from '@repo/core';
import { toMoney } from '@repo/db';
import { formatMoney } from '@repo/i18n';
import { notifyUsers, userRecipient, vendorWalletPath } from '../notifications/order-notifications';
import { PermanentError } from '../outbox/errors';
import { defineHandler, type HandlerContext } from '../outbox/handler';

// In-app PAYOUT notifications for withdrawals (T11.1 G3 + T11.2 G6): the shop owner (the only role
// that may withdraw) is told when a withdrawal was paid or rejected / failed. DB writes through
// `ctx.tx`; `createHandlers` fans them out before the withdrawal emails.

async function notifyOwner(
  ctx: HandlerContext,
  event: { withdrawalId: string; vendorId: string },
  expected: 'PAID' | 'REJECTED',
): Promise<void> {
  const withdrawal = await ctx.tx.vendorWithdrawal.findUnique({
    where: { id: event.withdrawalId },
    select: {
      id: true,
      vendorId: true,
      status: true,
      amount: true,
      currency: true,
      vendor: { select: { displayName: true, ownerId: true } },
    },
  });
  if (!withdrawal || withdrawal.vendorId !== event.vendorId) {
    throw new PermanentError(`withdrawal ${event.withdrawalId} not found`);
  }
  // Same rule as the emails: an event whose withdrawal moved on (or not yet) notifies nobody.
  if (withdrawal.status !== expected) return;
  const owner = await userRecipient(ctx.tx, withdrawal.vendor.ownerId);
  if (!owner) return;
  const amount = toMoney(withdrawal.amount, withdrawal.currency);
  const paid = expected === 'PAID';
  await notifyUsers(ctx.tx, [owner], {
    type: 'PAYOUT',
    audience: 'VENDOR',
    vendorId: withdrawal.vendorId,
    linkPath: vendorWalletPath,
    data: {
      event: paid ? 'WITHDRAWAL_PAID' : 'WITHDRAWAL_REJECTED',
      withdrawalId: withdrawal.id,
    },
    render: (t, locale) => {
      const params = { amount: formatMoney(amount, locale), vendor: withdrawal.vendor.displayName };
      return paid
        ? {
            title: t('payoutNotification.withdrawalPaidTitle'),
            body: t('payoutNotification.withdrawalPaidBody', params),
          }
        : {
            title: t('payoutNotification.withdrawalRejectedTitle'),
            body: t('payoutNotification.withdrawalRejectedBody', params),
          };
    },
  });
}

/** In-app consumers (DB only) of the withdrawal events; fanned out with the emails. */
export const withdrawalNotifications = {
  'vendor.withdrawal.paid': defineHandler(
    OUTBOX_EVENT_SCHEMAS['vendor.withdrawal.paid'],
    (event, ctx) => notifyOwner(ctx, event, 'PAID'),
  ),
  'vendor.withdrawal.rejected': defineHandler(
    OUTBOX_EVENT_SCHEMAS['vendor.withdrawal.rejected'],
    (event, ctx) => notifyOwner(ctx, event, 'REJECTED'),
  ),
};
